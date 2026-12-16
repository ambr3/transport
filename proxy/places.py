"""Named places of interest from OpenStreetMap (Overpass).

Opt-in only: restaurants, cafes, pubs, museums, parks, and similar tags for the
map bbox when Places is on and zoomed in. Overpass sees the requested bbox
(and the proxy/Worker IP), never GPS. Same privacy shape as Paths.
"""

from __future__ import annotations

import json
import threading
import time
import urllib.parse
from typing import Any, Callable

from .upstream import UpstreamError, validate_upstream_url

OVERPASS_URLS = (
    "https://overpass-api.de/api/interpreter",
    "https://lz4.overpass-api.de/api/interpreter",
    "https://overpass.openstreetmap.fr/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
)
DEFAULT_USER_AGENT = "SeclusaTransport/0.3 (local-only PWA; OSM Overpass places; ODbL)"
MAX_JSON_BYTES = 3 * 1024 * 1024
MAX_FEATURES = 250
MAX_BBOX_AREA = 0.12
CACHE_TTL_SEC = 90.0

KIND_LABELS = {
    "restaurant": "Restaurant",
    "cafe": "Cafe",
    "fast_food": "Fast food",
    "pub": "Pub",
    "bar": "Bar",
    "museum": "Museum",
    "attraction": "Attraction",
    "gallery": "Gallery",
    "viewpoint": "Viewpoint",
    "park": "Park",
}

_lock = threading.Lock()
_cache: dict[str, tuple[float, dict[str, Any]]] = {}


def validate_places_bbox(
    south: float, west: float, north: float, east: float
) -> tuple[float, float, float, float]:
    if not all(isinstance(v, (int, float)) for v in (south, west, north, east)):
        raise ValueError("Invalid bbox")
    if not (-90.0 <= south < north <= 90.0 and -180.0 <= west < east <= 180.0):
        raise ValueError("Invalid bbox range")
    area = (north - south) * (east - west)
    if area <= 0 or area > MAX_BBOX_AREA:
        raise ValueError("Zoom in closer to load places")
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
        raise UpstreamError(f"Overpass HTTP {exc.code}" + (f": {detail[:100]}" if detail else "")) from exc
    if len(data) > MAX_JSON_BYTES:
        raise UpstreamError("Overpass payload exceeded size limit")
    return data


def _bbox_clause(south: float, west: float, north: float, east: float) -> str:
    return f"{south:.5f},{west:.5f},{north:.5f},{east:.5f}"


def _places_query(south: float, west: float, north: float, east: float) -> str:
    bbox = _bbox_clause(south, west, north, east)
    return f"""
[out:json][timeout:25];
(
  node["amenity"~"^(restaurant|cafe|fast_food|pub|bar)$"]["name"]({bbox});
  node["tourism"~"^(museum|attraction|gallery|viewpoint)$"]["name"]({bbox});
  node["leisure"="park"]["name"]({bbox});
  way["amenity"~"^(restaurant|cafe|fast_food|pub|bar)$"]["name"]({bbox});
  way["tourism"~"^(museum|attraction|gallery|viewpoint)$"]["name"]({bbox});
  way["leisure"="park"]["name"]({bbox});
);
out center tags;
""".strip()


def _kind_from_tags(tags: dict[str, Any]) -> str | None:
    amenity = str(tags.get("amenity") or "").strip().lower()
    if amenity in KIND_LABELS:
        return amenity
    tourism = str(tags.get("tourism") or "").strip().lower()
    if tourism in KIND_LABELS:
        return tourism
    leisure = str(tags.get("leisure") or "").strip().lower()
    if leisure == "park":
        return "park"
    return None


def _lat_lon(el: dict[str, Any]) -> tuple[float, float] | None:
    if isinstance(el.get("lat"), (int, float)) and isinstance(el.get("lon"), (int, float)):
        return float(el["lat"]), float(el["lon"])
    center = el.get("center") if isinstance(el.get("center"), dict) else None
    if center and isinstance(center.get("lat"), (int, float)) and isinstance(center.get("lon"), (int, float)):
        return float(center["lat"]), float(center["lon"])
    return None


def normalize_overpass_places(payload: Any) -> list[dict[str, Any]]:
    data = payload if isinstance(payload, dict) else {}
    elements = data.get("elements") if isinstance(data.get("elements"), list) else []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for el in elements:
        if not isinstance(el, dict):
            continue
        tags = el.get("tags") if isinstance(el.get("tags"), dict) else {}
        kind = _kind_from_tags(tags)
        if not kind:
            continue
        name = str(tags.get("name") or "").strip()
        if not name:
            continue
        ll = _lat_lon(el)
        if not ll:
            continue
        lat, lon = ll
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            continue
        etype = str(el.get("type") or "node")
        eid = el.get("id")
        fid = f"{etype}-{eid}"
        if fid in seen:
            continue
        seen.add(fid)
        cuisine = str(tags.get("cuisine") or "").strip().replace(";", ", ") or None
        phone = str(tags.get("phone") or tags.get("contact:phone") or "").strip() or None
        website = str(tags.get("website") or tags.get("contact:website") or "").strip() or None
        out.append(
            {
                "id": fid,
                "kind": kind,
                "name": name[:120],
                "lat": lat,
                "lon": lon,
                "cuisine": cuisine[:80] if cuisine else None,
                "phone": phone[:60] if phone else None,
                "website": website[:200] if website else None,
            }
        )
        if len(out) >= MAX_FEATURES:
            break
    return out[:MAX_FEATURES]


def fetch_places(
    south: float,
    west: float,
    north: float,
    east: float,
    *,
    user_agent: str = DEFAULT_USER_AGENT,
    timeout: float = 50.0,
    fetcher: Callable[..., bytes] | None = None,
) -> dict[str, Any]:
    bbox = validate_places_bbox(south, west, north, east)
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
    body = urllib.parse.urlencode({"data": _places_query(*bbox)}).encode("utf-8")
    last_err: Exception | None = None
    parsed = None
    for base in OVERPASS_URLS:
        try:
            if fetcher:
                raw = fetcher(base, user_agent, timeout, body)
            else:
                raw = _post_overpass(base, headers=headers, body=body, timeout=timeout)
            text = raw.decode("utf-8")
            trimmed = text.lstrip("\ufeff \t\r\n")
            if not trimmed.startswith("{"):
                last_err = UpstreamError("Places are busy. Try again in a moment.")
                continue
            candidate = json.loads(text)
            if not isinstance(candidate, dict) or not isinstance(candidate.get("elements"), list):
                last_err = UpstreamError("Places are busy. Try again in a moment.")
                continue
            parsed = candidate
            break
        except Exception as exc:
            last_err = exc
            continue
    if parsed is None:
        raise UpstreamError(str(last_err) if last_err else "Overpass unavailable")

    features = normalize_overpass_places(parsed)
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
