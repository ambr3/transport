"""Public paths and cycle routes from OpenStreetMap (Overpass).

Worldwide highway tags (footway, path, bridleway, cycleway) plus UK designation
tags and signed cycle networks (icn/ncn/rcn/lcn). Opt-in only: call when the
Paths mode chip is on and the map is zoomed in. Overpass sees the requested
bbox (and the proxy/Worker IP), never GPS.
"""

from __future__ import annotations

import json
import threading
import time
import urllib.parse
from typing import Any, Callable

from .upstream import validate_upstream_url

OVERPASS_URLS = (
    "https://overpass-api.de/api/interpreter",
    "https://lz4.overpass-api.de/api/interpreter",
    "https://overpass.openstreetmap.fr/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
)
DEFAULT_USER_AGENT = "SeclusaTransport/0.2 (local-only PWA; OSM Overpass; ODbL)"
MAX_JSON_BYTES = 4 * 1024 * 1024
MAX_FEATURES = 800
MAX_COORDS_PER_WAY = 400
MIN_ZOOM_HINT = 12
MAX_BBOX_AREA = 0.18  # ~deg² — town and nearby villages, not a whole county
CACHE_TTL_SEC = 90.0

KIND_FOOTPATH = "footpath"
KIND_BRIDLEWAY = "bridleway"
KIND_RESTRICTED_BYWAY = "restricted_byway"
KIND_BOAT = "boat"
KIND_CYCLE_ROUTE = "cycle_route"
KIND_CYCLEWAY = "cycleway"

_DESIGNATION_KIND = {
    "public_footpath": KIND_FOOTPATH,
    "public_bridleway": KIND_BRIDLEWAY,
    "restricted_byway": KIND_RESTRICTED_BYWAY,
    "byway_open_to_all_traffic": KIND_BOAT,
}

_lock = threading.Lock()
_cache: dict[str, tuple[float, dict[str, Any]]] = {}


def validate_paths_bbox(
    south: float, west: float, north: float, east: float
) -> tuple[float, float, float, float]:
    if not all(isinstance(v, (int, float)) for v in (south, west, north, east)):
        raise ValueError("Invalid bbox")
    if not (-90.0 <= south < north <= 90.0 and -180.0 <= west < east <= 180.0):
        raise ValueError("Invalid bbox range")
    area = (north - south) * (east - west)
    if area <= 0 or area > MAX_BBOX_AREA:
        raise ValueError("Zoom in closer to load paths")
    return (float(south), float(west), float(north), float(east))


def _post_overpass(
    url: str,
    *,
    headers: dict[str, str],
    body: bytes,
    timeout: float,
) -> bytes:
    import urllib.error
    import urllib.request

    validate_upstream_url(url)

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    opener = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with opener.open(req, timeout=timeout) as resp:
            data = resp.read(MAX_JSON_BYTES + 1)
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = (exc.read(200) or b"").decode("utf-8", "replace")
        except Exception:
            detail = ""
        raise ValueError(f"Overpass HTTP {exc.code}" + (f": {detail[:100]}" if detail else "")) from exc
    if len(data) > MAX_JSON_BYTES:
        raise ValueError("Overpass payload exceeded size limit")
    return data


def _bbox_clause(south: float, west: float, north: float, east: float) -> str:
    return f"{south:.5f},{west:.5f},{north:.5f},{east:.5f}"


def _ways_query(south: float, west: float, north: float, east: float) -> str:
    bbox = _bbox_clause(south, west, north, east)
    return f"""
[out:json][timeout:25];
(
  way["designation"="public_footpath"]({bbox});
  way["designation"="public_bridleway"]({bbox});
  way["designation"="restricted_byway"]({bbox});
  way["designation"="byway_open_to_all_traffic"]({bbox});
  way["highway"="footway"]({bbox});
  way["highway"="path"]({bbox});
  way["highway"="bridleway"]({bbox});
  way["highway"="cycleway"]({bbox});
);
out geom;
""".strip()


def _cycle_routes_query(south: float, west: float, north: float, east: float) -> str:
    """Signed ICN/NCN/RCN/LCN routes. Kept separate so a failure cannot drop footpaths."""
    bbox = _bbox_clause(south, west, north, east)
    return f"""
[out:json][timeout:25];
relation["type"="route"]["route"="bicycle"]["network"~"^(icn|ncn|rcn|lcn)$"]({bbox})->.routes;
way(r.routes)({bbox});
out geom;
.routes out tags;
""".strip()


def _overpass_query(south: float, west: float, north: float, east: float) -> str:
    """Paths plus cycle-route ways clipped to the map. Full route geometry is not requested."""
    bbox = _bbox_clause(south, west, north, east)
    return f"""
[out:json][timeout:25];
(
  way["designation"="public_footpath"]({bbox});
  way["designation"="public_bridleway"]({bbox});
  way["designation"="restricted_byway"]({bbox});
  way["designation"="byway_open_to_all_traffic"]({bbox});
  way["highway"="footway"]({bbox});
  way["highway"="path"]({bbox});
  way["highway"="bridleway"]({bbox});
  way["highway"="cycleway"]({bbox});
);
out geom;
relation["type"="route"]["route"="bicycle"]["network"~"^(icn|ncn|rcn|lcn)$"]({bbox})->.routes;
way(r.routes)({bbox});
out geom;
.routes out tags;
""".strip()


def _coords_from_geometry(geom: Any) -> list[list[float]]:
    if not isinstance(geom, list):
        return []
    out: list[list[float]] = []
    for pt in geom:
        if not isinstance(pt, dict):
            continue
        lat = pt.get("lat")
        lon = pt.get("lon")
        if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
            out.append([float(lat), float(lon)])
        if len(out) >= MAX_COORDS_PER_WAY:
            break
    return out


def _kind_from_way_tags(tags: dict[str, Any]) -> str | None:
    des = str(tags.get("designation") or "").strip().lower()
    if des in _DESIGNATION_KIND:
        return _DESIGNATION_KIND[des]
    hwy = str(tags.get("highway") or "").strip().lower()
    if hwy == "cycleway":
        return KIND_CYCLEWAY
    if hwy == "bridleway":
        return KIND_BRIDLEWAY
    if hwy in ("footway", "path"):
        return KIND_FOOTPATH
    return None


def normalize_overpass(payload: Any) -> list[dict[str, Any]]:
    data = payload if isinstance(payload, dict) else {}
    elements = data.get("elements") if isinstance(data.get("elements"), list) else []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    way_coords: dict[Any, list[list[float]]] = {}
    for el in elements:
        if not isinstance(el, dict) or str(el.get("type") or "") != "way":
            continue
        coords = _coords_from_geometry(el.get("geometry"))
        if len(coords) >= 2 and el.get("id") is not None:
            way_coords[el.get("id")] = coords

    for el in elements:
        if not isinstance(el, dict):
            continue
        etype = str(el.get("type") or "")
        eid = el.get("id")
        tags = el.get("tags") if isinstance(el.get("tags"), dict) else {}
        if etype == "way":
            kind = _kind_from_way_tags(tags)
            if not kind:
                continue
            coords = _coords_from_geometry(el.get("geometry"))
            if len(coords) < 2:
                continue
            fid = f"way-{eid}"
            if fid in seen:
                continue
            seen.add(fid)
            name = str(tags.get("name") or tags.get("ref") or tags.get("prow_ref") or "").strip()
            out.append(
                {
                    "id": fid,
                    "kind": kind,
                    "name": name or None,
                    "network": None,
                    "coords": coords,
                }
            )
        elif etype == "relation":
            network = str(tags.get("network") or "").strip().lower()
            if network not in ("icn", "ncn", "rcn", "lcn"):
                continue
            # Prefer member ways with geometry when Overpass returns them inline.
            members = el.get("members") if isinstance(el.get("members"), list) else []
            name = str(tags.get("name") or tags.get("ref") or network.upper()).strip()
            for mi, mem in enumerate(members):
                if not isinstance(mem, dict) or mem.get("type") != "way":
                    continue
                coords = _coords_from_geometry(mem.get("geometry"))
                if len(coords) < 2:
                    coords = way_coords.get(mem.get("ref")) or []
                if len(coords) < 2:
                    continue
                mid = mem.get("ref")
                fid = f"rel-{eid}-way-{mid if mid is not None else mi}"
                if fid in seen:
                    continue
                seen.add(fid)
                out.append(
                    {
                        "id": fid,
                        "kind": KIND_CYCLE_ROUTE,
                        "name": name or None,
                        "network": network,
                        "coords": coords,
                    }
                )
        if len(out) >= MAX_FEATURES:
            break

    return out[:MAX_FEATURES]


def fetch_paths(
    south: float,
    west: float,
    north: float,
    east: float,
    *,
    user_agent: str = DEFAULT_USER_AGENT,
    timeout: float = 50.0,
    fetcher: Callable[..., bytes] | None = None,
) -> dict[str, Any]:
    bbox = validate_paths_bbox(south, west, north, east)
    key = ",".join(f"{v:.4f}" for v in bbox)
    now = time.time()
    with _lock:
        hit = _cache.get(key)
        if hit and (now - hit[0]) < CACHE_TTL_SEC:
            return hit[1]

    headers = {
        "User-Agent": user_agent,
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
    }

    def _load_query(query: str) -> Any | None:
        body = urllib.parse.urlencode({"data": query}).encode("utf-8")
        last_err: Exception | None = None
        for base in OVERPASS_URLS:
            try:
                if fetcher:
                    raw = fetcher(base, user_agent, timeout, body)
                else:
                    raw = _post_overpass(base, headers=headers, body=body, timeout=timeout)
                text = raw.decode("utf-8")
                trimmed = text.lstrip("\ufeff \t\r\n")
                # Some Overpass mirrors answer HTTP 200 with an HTML error page.
                if not trimmed.startswith("{"):
                    last_err = ValueError("Paths are busy. Try again in a moment.")
                    continue
                candidate = json.loads(text)
                if not isinstance(candidate, dict) or not isinstance(candidate.get("elements"), list):
                    last_err = ValueError("Paths are busy. Try again in a moment.")
                    continue
                return candidate
            except Exception as exc:
                last_err = exc
                continue
        if last_err:
            raise last_err
        return None

    try:
        # Footpaths first. A failed cycle-route query must not hide them.
        parsed = _load_query(_ways_query(*bbox))
    except Exception:
        parsed = None
    if parsed is not None:
        try:
            routes = _load_query(_cycle_routes_query(*bbox))
        except Exception:
            routes = None
        if routes is not None and isinstance(routes.get("elements"), list):
            parsed = {"elements": list(parsed.get("elements") or []) + routes["elements"]}
    else:
        try:
            parsed = _load_query(_overpass_query(*bbox))
        except Exception:
            parsed = None
    if parsed is None:
        raise ValueError("Overpass unavailable")

    features = normalize_overpass(parsed)
    result = {
        "features": features,
        "source": "OpenStreetMap via Overpass",
        "licence": "ODbL 1.0",
        "count": len(features),
    }
    with _lock:
        _cache[key] = (now, result)
        if len(_cache) > 40:
            oldest = sorted(_cache.items(), key=lambda kv: kv[1][0])[:10]
            for k, _ in oldest:
                _cache.pop(k, None)
    return result
