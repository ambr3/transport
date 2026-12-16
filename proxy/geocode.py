"""Town / place name search via OpenStreetMap Nominatim, with Photon fallback.

Worldwide typed lookup only — no GPS. Rate-limit to ~1 req/s and send a clear
User-Agent. Used when the local UK places list has no hit and the user picks
Lookup place.
"""

from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

from .upstream import UpstreamError, validate_upstream_url

NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
PHOTON_URL = "https://photon.komoot.io/api/"
DEFAULT_USER_AGENT = "SeclusaTransport/0.3 (local-only PWA; OSM Nominatim/Photon; ODbL)"
MAX_JSON_BYTES = 512 * 1024
MAX_RESULTS = 8
MIN_QUERY_LEN = 2
MAX_QUERY_LEN = 80
CACHE_TTL_SEC = 300.0
MIN_INTERVAL_SEC = 1.05

_lock = threading.Lock()
_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_last_upstream_at = 0.0


def _clamp_query(raw: str) -> str:
    q = " ".join(str(raw or "").split())
    if len(q) < MIN_QUERY_LEN:
        raise ValueError("Type at least 2 characters")
    if len(q) > MAX_QUERY_LEN:
        raise ValueError("Query too long")
    return q


def _get_json(
    url: str,
    *,
    headers: dict[str, str],
    timeout: float,
) -> Any:
    validate_upstream_url(url)

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    opener = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with opener.open(req, timeout=timeout) as resp:
            data = resp.read(MAX_JSON_BYTES + 1)
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = (exc.read(200) or b"").decode("utf-8", "replace")
        except Exception:
            detail = ""
        raise UpstreamError(f"Geocode HTTP {exc.code}" + (f": {detail[:100]}" if detail else "")) from exc
    if len(data) > MAX_JSON_BYTES:
        raise UpstreamError("Geocode payload exceeded size limit")
    text = data.decode("utf-8")
    trimmed = text.lstrip("\ufeff \t\r\n")
    if not trimmed.startswith("{") and not trimmed.startswith("["):
        raise UpstreamError("Unexpected geocode payload")
    return json.loads(text)


def _zoom_for_type(kind: str | None, osm_type: str | None) -> int:
    k = (kind or "").lower()
    if k in ("country", "state", "region"):
        return 6
    if k in ("county", "province"):
        return 8
    if k in ("city", "town", "municipality", "borough"):
        return 11
    if k in ("village", "suburb", "neighbourhood", "quarter", "hamlet"):
        return 13
    if osm_type == "way" or osm_type == "relation":
        return 12
    return 12


def normalize_nominatim(payload: Any) -> list[dict[str, Any]]:
    rows = payload if isinstance(payload, list) else []
    out: list[dict[str, Any]] = []
    for i, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        try:
            lat = float(row.get("lat"))
            lon = float(row.get("lon"))
        except (TypeError, ValueError):
            continue
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            continue
        label = str(row.get("display_name") or "").strip()
        if not label:
            continue
        osm_type = str(row.get("osm_type") or "").strip().lower() or None
        osm_id = row.get("osm_id")
        kind = str(row.get("type") or row.get("class") or "place").strip() or "place"
        fid = f"nom-{osm_type or 'x'}-{osm_id if osm_id is not None else i}"
        out.append(
            {
                "id": fid,
                "label": label[:160],
                "lat": lat,
                "lon": lon,
                "zoom": _zoom_for_type(kind, osm_type),
                "kind": kind[:40],
            }
        )
        if len(out) >= MAX_RESULTS:
            break
    return out


def normalize_photon(payload: Any) -> list[dict[str, Any]]:
    data = payload if isinstance(payload, dict) else {}
    features = data.get("features") if isinstance(data.get("features"), list) else []
    out: list[dict[str, Any]] = []
    for i, feat in enumerate(features):
        if not isinstance(feat, dict):
            continue
        geom = feat.get("geometry") if isinstance(feat.get("geometry"), dict) else {}
        coords = geom.get("coordinates") if isinstance(geom.get("coordinates"), list) else []
        if len(coords) < 2:
            continue
        try:
            lon = float(coords[0])
            lat = float(coords[1])
        except (TypeError, ValueError):
            continue
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            continue
        props = feat.get("properties") if isinstance(feat.get("properties"), dict) else {}
        name = str(props.get("name") or "").strip()
        city = str(props.get("city") or props.get("town") or props.get("village") or "").strip()
        state = str(props.get("state") or "").strip()
        country = str(props.get("country") or "").strip()
        parts = [p for p in (name, city, state, country) if p]
        label = ", ".join(parts) if parts else ""
        if not label:
            continue
        osm_type = str(props.get("osm_type") or "").strip().lower() or None
        osm_id = props.get("osm_id")
        kind = str(props.get("type") or props.get("osm_value") or "place").strip() or "place"
        fid = f"pho-{osm_type or 'x'}-{osm_id if osm_id is not None else i}"
        out.append(
            {
                "id": fid,
                "label": label[:160],
                "lat": lat,
                "lon": lon,
                "zoom": _zoom_for_type(kind, osm_type),
                "kind": kind[:40],
            }
        )
        if len(out) >= MAX_RESULTS:
            break
    return out


def fetch_geocode(
    query: str,
    *,
    user_agent: str = DEFAULT_USER_AGENT,
    timeout: float = 12.0,
    fetcher: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    global _last_upstream_at
    q = _clamp_query(query)
    key = q.lower()
    now = time.time()
    with _lock:
        hit = _cache.get(key)
        if hit and (now - hit[0]) < CACHE_TTL_SEC:
            return hit[1]

    headers = {
        "User-Agent": user_agent,
        "Accept": "application/json",
    }

    def _pace() -> None:
        global _last_upstream_at
        # Reserve the next slot under the lock, then wait outside it.
        with _lock:
            now = time.time()
            start = max(now, _last_upstream_at + MIN_INTERVAL_SEC)
            _last_upstream_at = start
        wait = start - now
        if wait > 0:
            time.sleep(wait)

    results: list[dict[str, Any]] = []
    source = "Nominatim"
    last_err: Exception | None = None

    try:
        _pace()
        nom_url = (
            NOMINATIM_URL
            + "?"
            + urllib.parse.urlencode(
                {
                    "q": q,
                    "format": "json",
                    "limit": str(MAX_RESULTS),
                    "addressdetails": "0",
                }
            )
        )
        if fetcher:
            raw = fetcher(nom_url, user_agent, timeout)
            parsed = raw if not isinstance(raw, (bytes, bytearray)) else json.loads(raw.decode("utf-8"))
        else:
            parsed = _get_json(nom_url, headers=headers, timeout=timeout)
        results = normalize_nominatim(parsed)
    except Exception as exc:
        last_err = exc
        results = []

    if not results:
        try:
            _pace()
            pho_url = PHOTON_URL + "?" + urllib.parse.urlencode({"q": q, "limit": str(MAX_RESULTS)})
            if fetcher:
                raw = fetcher(pho_url, user_agent, timeout)
                parsed = raw if not isinstance(raw, (bytes, bytearray)) else json.loads(raw.decode("utf-8"))
            else:
                parsed = _get_json(pho_url, headers=headers, timeout=timeout)
            results = normalize_photon(parsed)
            source = "Photon"
        except Exception as exc:
            last_err = exc
            results = []

    if not results and last_err:
        raise UpstreamError(str(last_err) or "Place lookup failed")

    payload = {
        "results": results,
        "source": source,
        "licence": "ODbL 1.0",
        "count": len(results),
    }
    with _lock:
        _cache[key] = (time.time(), payload)
        if len(_cache) > 80:
            oldest = sorted(_cache.items(), key=lambda kv: kv[1][0])[:20]
            for k, _ in oldest:
                _cache.pop(k, None)
    return payload
