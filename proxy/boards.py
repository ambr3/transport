"""Live train station boards and bus stop times (opt-in named lookups).

Train boards: railinfo.uk stations search + departures/arrivals.
Bus stops: bustimes.org nearby stops + times.json.

These endpoints name the station or stop to the upstream provider. Call them
only after the user opts in from search.
"""

from __future__ import annotations

import json
import math
import re
import threading
import time
import urllib.parse
from typing import Any, Callable

from .upstream import read_url

RAILINFO_STATIONS_URL = "https://api.railinfo.uk/stations"
RAILINFO_BOARD_URL = "https://api.railinfo.uk/boards/{crs}/{kind}"
BUSTIMES_STOPS_URL = "https://bustimes.org/stops.json"
BUSTIMES_TIMES_URL = "https://bustimes.org/stops/{atco}/times.json"
BUSTIMES_TRIP_URL = "https://bustimes.org/api/trips/{trip}/"
DEFAULT_USER_AGENT = "SeclusaTransport/0.1 (local-only PWA)"
MAX_JSON_BYTES = 2 * 1024 * 1024
CRS_RE = re.compile(r"^[A-Za-z]{3}$")
ATCO_RE = re.compile(r"^[A-Za-z0-9:_-]{1,64}$")
TRIP_RE = re.compile(r"^[0-9]{1,12}$")
MAX_STOP_NAME_LEN = 120
_STATION_CACHE_TTL = 120.0
_BOARD_CACHE_TTL = 45.0
_STOPS_CACHE_TTL = 300.0
_TIMES_CACHE_TTL = 45.0
_TRIP_CACHE_TTL = 30.0

_lock = threading.Lock()
_station_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_board_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_stops_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_times_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_trip_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_CACHE_LIMIT = 200


def _remember(cache: dict, key: str, value: Any) -> None:
    """Store a cache entry; drop the oldest entries so a cache never grows without limit."""
    cache[key] = value
    if len(cache) > _CACHE_LIMIT:
        for old in sorted(cache, key=lambda k: cache[k][0])[: len(cache) - _CACHE_LIMIT + 20]:
            cache.pop(old, None)


def validate_crs(crs: str) -> str:
    clean = (crs or "").strip().upper()
    if not CRS_RE.match(clean):
        raise ValueError("Station code must be three letters")
    return clean


def validate_atco(atco: str) -> str:
    clean = (atco or "").strip()
    if not ATCO_RE.match(clean) or ".." in clean or "/" in clean:
        raise ValueError("Invalid bus stop code")
    return clean


def validate_trip_id(trip: str) -> str:
    clean = (trip or "").strip()
    if not TRIP_RE.match(clean):
        raise ValueError("Invalid bus trip id")
    return clean


def bound_stop_name(name: str) -> str:
    clean = (name or "").strip()
    if len(clean) > MAX_STOP_NAME_LEN:
        raise ValueError("Stop name too long")
    return clean


def _format_hhmm(raw: Any) -> str:
    if raw is None:
        return ""
    s = str(raw).strip()
    if len(s) == 4 and s.isdigit():
        return s[:2] + ":" + s[2:]
    if "T" in s and len(s) >= 16:
        return s[11:16]
    return s


def _status_plain(row: dict[str, Any]) -> tuple[str, bool, int | None]:
    cancelled = bool(row.get("cancelled")) or str(row.get("status") or "").lower() == "cancelled"
    if cancelled or str(row.get("variation_status") or "").upper() == "CANCELLED":
        return ("Cancelled", True, None)
    delay = row.get("variation_min")
    delay_val: int | None = None
    if isinstance(delay, (int, float)):
        delay_val = int(round(delay))
    var = str(row.get("variation_status") or "").upper()
    if var == "ON_TIME" or delay_val == 0:
        return ("On time", False, 0)
    if delay_val is not None and delay_val > 0:
        return (f"{delay_val} min late", False, delay_val)
    if delay_val is not None and delay_val < 0:
        return (f"{abs(delay_val)} min early", False, delay_val)
    st = str(row.get("status") or "").strip().replace("_", " ")
    if st:
        return (st[:1].upper() + st[1:], False, delay_val)
    return ("Scheduled", False, delay_val)


def normalize_stations(payload: Any) -> list[dict[str, Any]]:
    rows = payload if isinstance(payload, list) else []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in rows:
        if not isinstance(item, dict):
            continue
        try:
            crs = validate_crs(str(item.get("crs") or ""))
        except ValueError:
            continue
        if crs in seen:
            continue
        seen.add(crs)
        name = str(item.get("description") or item.get("name") or crs).strip()
        out.append({
            "crs": crs,
            "name": name,
            "kind": str(item.get("kind") or "rail"),
            "tiploc": str(item.get("tiploc") or "") or None,
        })
        if len(out) >= 20:
            break
    return out


def normalize_board(payload: Any, *, kind: str) -> dict[str, Any]:
    data = payload if isinstance(payload, dict) else {}
    crs = str(data.get("crs") or "").upper()
    name = str(data.get("name") or crs).strip()
    rows_raw = data.get("departures")
    if not isinstance(rows_raw, list):
        rows_raw = data.get(kind) if isinstance(data.get(kind), list) else []
    rows: list[dict[str, Any]] = []
    for item in rows_raw:
        if not isinstance(item, dict):
            continue
        status_text, cancelled, late_min = _status_plain(item)
        platform = item.get("live_platform")
        if platform is None or platform == "":
            platform = item.get("sched_platform")
        platform_s = str(platform).strip() if platform is not None and str(platform).strip() else None
        time_s = _format_hhmm(item.get("public_dep") or item.get("etd") or item.get("eta"))
        expected = _format_hhmm(item.get("etd") or item.get("eta")) or None
        dest = str(item.get("destination") or "").strip() or None
        origin = str(item.get("origin") or "").strip() or None
        operator = str(item.get("operator") or "").strip() or None
        rows.append({
            "id": str(item.get("live_train_id") or item.get("signalling_id") or f"{time_s}-{dest}"),
            "time": time_s,
            "expected": expected,
            "platform": platform_s,
            "destination": dest,
            "origin": origin,
            "operator": operator,
            "statusText": status_text,
            "cancelled": cancelled,
            "lateMin": late_min,
        })
        if len(rows) >= 40:
            break
    return {
        "crs": crs,
        "name": name,
        "kind": kind,
        "date": str(data.get("date") or ""),
        "rows": rows,
        "source": "railinfo.uk",
    }


def normalize_bus_stops(payload: Any) -> list[dict[str, Any]]:
    data = payload if isinstance(payload, dict) else {}
    features = data.get("features") if isinstance(data.get("features"), list) else []
    out: list[dict[str, Any]] = []
    for feat in features:
        if not isinstance(feat, dict):
            continue
        props = feat.get("properties") if isinstance(feat.get("properties"), dict) else {}
        geom = feat.get("geometry") if isinstance(feat.get("geometry"), dict) else {}
        coords = geom.get("coordinates") if isinstance(geom.get("coordinates"), list) else []
        url = str(props.get("url") or "")
        atco = url.rsplit("/", 1)[-1] if url else str(props.get("atco_code") or "")
        try:
            atco = validate_atco(atco)
        except ValueError:
            continue
        lon = float(coords[0]) if len(coords) >= 2 and isinstance(coords[0], (int, float)) else None
        lat = float(coords[1]) if len(coords) >= 2 and isinstance(coords[1], (int, float)) else None
        name = str(props.get("name") or atco).strip()
        services = props.get("services") if isinstance(props.get("services"), list) else []
        out.append({
            "atco": atco,
            "name": name,
            "indicator": str(props.get("indicator") or "") or None,
            "lat": lat,
            "lon": lon,
            "services": [str(s) for s in services[:12]],
        })
        if len(out) >= 40:
            break
    return out


def normalize_bus_times(payload: Any, *, atco: str, stop_name: str = "") -> dict[str, Any]:
    data = payload if isinstance(payload, dict) else {}
    times = data.get("times") if isinstance(data.get("times"), list) else []
    rows: list[dict[str, Any]] = []
    for item in times:
        if not isinstance(item, dict):
            continue
        service = item.get("service") if isinstance(item.get("service"), dict) else {}
        dest = item.get("destination") if isinstance(item.get("destination"), dict) else {}
        operators = service.get("operators") if isinstance(service.get("operators"), list) else []
        op_name = None
        if operators and isinstance(operators[0], dict):
            op_name = str(operators[0].get("name") or "").strip() or None
        line = str(service.get("line_name") or "").strip() or "?"
        destination = str(dest.get("name") or "").strip() or None
        aimed = _format_hhmm(item.get("aimed_departure_time") or item.get("aimed_arrival_time"))
        expected = _format_hhmm(item.get("expected_departure_time") or item.get("expected_arrival_time")) or None
        rows.append({
            "id": str(item.get("id") or item.get("trip_id") or f"{line}-{aimed}"),
            "time": aimed,
            "expected": expected,
            "platform": None,
            "line": line,
            "destination": destination,
            "origin": None,
            "operator": op_name,
            "statusText": "Expected" if expected else "Scheduled",
            "cancelled": False,
            "lateMin": None,
        })
        if len(rows) >= 40:
            break
    return {
        "atco": atco,
        "name": stop_name or atco,
        "kind": "bus",
        "rows": rows,
        "source": "bustimes.org",
    }


def _fetch_json(url: str, user_agent: str, timeout: float, fetcher: Callable[..., bytes] | None) -> Any:
    if fetcher:
        raw = fetcher(url, user_agent, timeout)
    else:
        raw = read_url(
            url,
            headers={"User-Agent": user_agent, "Accept": "application/json"},
            timeout=timeout,
            max_bytes=MAX_JSON_BYTES,
        )
    return json.loads(raw.decode("utf-8"))


def search_stations(
    q: str,
    *,
    user_agent: str = DEFAULT_USER_AGENT,
    timeout: float = 12.0,
    fetcher: Callable[..., bytes] | None = None,
) -> list[dict[str, Any]]:
    query = (q or "").strip()
    if len(query) < 2:
        return []
    if len(query) > 80:
        raise ValueError("Query too long")
    key = query.lower()
    now = time.monotonic()
    with _lock:
        hit = _station_cache.get(key)
        if hit and now - hit[0] < _STATION_CACHE_TTL:
            return hit[1]
    url = RAILINFO_STATIONS_URL + "?q=" + urllib.parse.quote(query)
    parsed = _fetch_json(url, user_agent, timeout, fetcher)
    stations = normalize_stations(parsed)
    with _lock:
        _remember(_station_cache, key, (now, stations))
    return stations


def fetch_board(
    crs: str,
    kind: str,
    *,
    limit: int = 20,
    user_agent: str = DEFAULT_USER_AGENT,
    timeout: float = 12.0,
    fetcher: Callable[..., bytes] | None = None,
) -> dict[str, Any]:
    clean = validate_crs(crs)
    board_kind = "arrivals" if kind == "arrivals" else "departures"
    lim = max(1, min(40, int(limit)))
    cache_key = f"{clean}:{board_kind}:{lim}"
    now = time.monotonic()
    with _lock:
        hit = _board_cache.get(cache_key)
        if hit and now - hit[0] < _BOARD_CACHE_TTL:
            return hit[1]
    url = RAILINFO_BOARD_URL.format(crs=clean, kind=board_kind) + f"?limit={lim}"
    parsed = _fetch_json(url, user_agent, timeout, fetcher)
    board = normalize_board(parsed, kind=board_kind)
    with _lock:
        _remember(_board_cache, cache_key, (now, board))
    return board


def fetch_bus_stops(
    west: float,
    south: float,
    east: float,
    north: float,
    *,
    user_agent: str = DEFAULT_USER_AGENT,
    timeout: float = 12.0,
    fetcher: Callable[..., bytes] | None = None,
) -> list[dict[str, Any]]:
    if not all(math.isfinite(v) for v in (west, south, east, north)):
        raise ValueError("Invalid bbox")
    area = abs(east - west) * abs(north - south)
    if area <= 0 or area > 0.15:
        raise ValueError("Bus stop search area is too large — zoom in")
    key = f"{west:.4f},{south:.4f},{east:.4f},{north:.4f}"
    now = time.monotonic()
    with _lock:
        hit = _stops_cache.get(key)
        if hit and now - hit[0] < _STOPS_CACHE_TTL:
            return hit[1]
    url = (
        BUSTIMES_STOPS_URL
        + f"?xmin={west:.5f}&ymin={south:.5f}&xmax={east:.5f}&ymax={north:.5f}"
    )
    parsed = _fetch_json(url, user_agent, timeout, fetcher)
    stops = normalize_bus_stops(parsed)
    with _lock:
        _remember(_stops_cache, key, (now, stops))
    return stops


def normalize_bus_trip(payload: Any) -> dict[str, Any]:
    """Keep only what the card needs: headsign plus each stop and its times."""
    data = payload if isinstance(payload, dict) else {}
    times = data.get("times") if isinstance(data.get("times"), list) else []
    keep = (
        "aimed_arrival_time",
        "aimed_departure_time",
        "expected_arrival_time",
        "expected_departure_time",
    )
    out: list[dict[str, Any]] = []
    for item in times[:300]:
        if not isinstance(item, dict):
            continue
        stop = item.get("stop") if isinstance(item.get("stop"), dict) else {}
        row: dict[str, Any] = {
            "name": str(stop.get("name") or "")[:MAX_STOP_NAME_LEN],
            "atco": str(stop.get("atco_code") or "")[:64],
        }
        for key in keep:
            val = item.get(key)
            row[key] = val if isinstance(val, str) and len(val) <= 16 else None
        out.append(row)
    return {
        "id": data.get("id") if isinstance(data.get("id"), int) else None,
        "headsign": str(data.get("headsign") or "")[:MAX_STOP_NAME_LEN],
        "times": out,
        "source": "bustimes.org",
    }


def fetch_bus_trip(
    trip: str,
    *,
    user_agent: str = DEFAULT_USER_AGENT,
    timeout: float = 12.0,
    fetcher: Callable[..., bytes] | None = None,
) -> dict[str, Any]:
    clean = validate_trip_id(trip)
    now = time.monotonic()
    with _lock:
        hit = _trip_cache.get(clean)
        if hit and now - hit[0] < _TRIP_CACHE_TTL:
            return hit[1]
    url = BUSTIMES_TRIP_URL.format(trip=clean)
    parsed = _fetch_json(url, user_agent, timeout, fetcher)
    result = normalize_bus_trip(parsed)
    with _lock:
        _remember(_trip_cache, clean, (now, result))
    return result


def fetch_bus_times(
    atco: str,
    *,
    stop_name: str = "",
    user_agent: str = DEFAULT_USER_AGENT,
    timeout: float = 12.0,
    fetcher: Callable[..., bytes] | None = None,
) -> dict[str, Any]:
    clean = validate_atco(atco)
    stop_name = bound_stop_name(stop_name)
    now = time.monotonic()
    with _lock:
        hit = _times_cache.get(clean)
        if hit and now - hit[0] < _TIMES_CACHE_TTL:
            return hit[1]
    url = BUSTIMES_TIMES_URL.format(atco=urllib.parse.quote(clean, safe=":_-"))
    parsed = _fetch_json(url, user_agent, timeout, fetcher)
    board = normalize_bus_times(parsed, atco=clean, stop_name=stop_name)
    with _lock:
        _remember(_times_cache, clean, (now, board))
    return board
