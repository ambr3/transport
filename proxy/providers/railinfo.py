"""Live Great Britain train positions from railinfo.uk.

Uses the single whole-GB estimated-positions endpoint (no account, no key):
  https://api.railinfo.uk/map/trains

Data derives from Network Rail and National Rail (Darwin) open feeds.
Positions are estimated between timing points (not GPS) and explicitly
labelled as such on every train record.

Privacy: The proxy fetches the whole-GB snapshot at most once every 30s and
filters to the map viewport on this laptop, so railinfo.uk never sees which
station, line, or train you zoomed into.
"""

from __future__ import annotations

import json
import threading
import time
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable

from .base import VehicleProvider, in_bbox

RAILINFO_MAP_URL = "https://api.railinfo.uk/map/trains"
RAILINFO_SOURCE_NAME = "railinfo.uk (Network Rail & National Rail Darwin)"
DEFAULT_USER_AGENT = "SeclusaTransport/0.1 (local-only PWA)"
DEFAULT_CACHE_TTL_SEC = 30.0
MAX_JSON_BYTES = 8 * 1024 * 1024  # 8 MiB safety ceiling


def _format_dep_time(raw: str | None) -> str:
    if not raw:
        return ""
    s = str(raw).strip()
    if len(s) == 4 and s.isdigit():
        return s[:2] + ":" + s[2:]
    return s


def _format_status(status: str | None, delay_min: Any) -> tuple[str, int | None]:
    delay_val: int | None = None
    if isinstance(delay_min, (int, float)):
        delay_val = int(round(delay_min))

    st = (status or "").strip().lower()
    if st == "cancelled":
        return ("Cancelled", delay_val if delay_val is not None else 99)
    if delay_val is not None:
        if delay_val > 0:
            return (f"{delay_val} min late", delay_val)
        if delay_val < 0:
            return (f"{abs(delay_val)} min early", 0)
        return ("On time", 0)
    if st in ("on_time", "ontime", "early"):
        return ("On time", 0)
    if st:
        return (st.replace("_", " ").capitalize(), delay_val)
    return ("Running", delay_val)


def _format_point(point: Any, *, is_next: bool) -> str | None:
    if not isinstance(point, dict):
        return None
    name = (point.get("name") or "").strip()
    if not name:
        return None
    crs = (point.get("crs") or "").strip()
    t = (point.get("est") if is_next else point.get("time")) or ""
    t = str(t).strip()
    suffix_parts = []
    if crs:
        suffix_parts.append(crs)
    if t:
        suffix_parts.append(f"est {t}" if is_next else t)
    if suffix_parts:
        return f"{name} ({', '.join(suffix_parts)})"
    return name


def parse_railinfo_payload(payload: dict[str, Any], *, now: float | None = None) -> list[dict[str, Any]]:
    """Convert railinfo.uk /map/trains JSON into normalized vehicle dicts."""
    ts = time.time() if now is None else float(now)
    generated_at = payload.get("generated_at") or datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    raw_trains = payload.get("trains")
    if not isinstance(raw_trains, list):
        return []

    vehicles: list[dict[str, Any]] = []
    seen: set[str] = set()

    for item in raw_trains:
        if not isinstance(item, dict):
            continue
        lat = item.get("lat")
        lon = item.get("lon")
        if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
            continue
        if not (49.0 <= float(lat) <= 61.5 and -9.0 <= float(lon) <= 2.5):
            continue

        raw_id = str(item.get("id") or "").strip()
        if not raw_id:
            continue
        vid = f"train-{raw_id}"
        if vid in seen:
            continue
        seen.add(vid)

        origin = str(item.get("origin") or "").strip()
        destination = str(item.get("destination") or "").strip()
        operator = str(item.get("operator") or "").strip()
        link_crs = str(item.get("link_crs") or "").strip()
        link_dep = _format_dep_time(item.get("link_dep"))

        status_text, delay_norm = _format_status(item.get("status"), item.get("delay_min"))
        last_pt = _format_point(item.get("last"), is_next=False)
        next_pt = _format_point(item.get("next"), is_next=True)

        if link_dep and link_crs:
            short_label = f"{link_dep.replace(':', '')} {link_crs}"
        elif link_crs:
            short_label = link_crs
        else:
            short_label = raw_id[-4:]

        if origin and destination:
            title = f"{origin} → {destination}"
        elif destination:
            title = f"Train to {destination}"
        else:
            title = f"Train {short_label}"

        subtitle_parts = []
        if operator:
            subtitle_parts.append(operator)
        if link_dep:
            subtitle_parts.append(f"dep {link_dep}")
        if status_text:
            subtitle_parts.append(status_text)

        vehicles.append(
            {
                "id": vid,
                "type": "train",
                "label": short_label[:10],
                "title": title,
                "subtitle": " · ".join(subtitle_parts),
                "lat": round(float(lat), 5),
                "lon": round(float(lon), 5),
                "heading": None,
                "speed": None,
                "speedUnit": "mph",
                "positionType": "estimate",
                "positionNote": "Estimated between last timing report and next forecast — not GPS",
                "isStandIn": False,
                "source": RAILINFO_SOURCE_NAME,
                "updatedAt": generated_at,
                "fields": {
                    "service": f"{link_dep} {origin} → {destination}".strip() if (origin or destination) else short_label,
                    "origin": origin or None,
                    "destination": destination or None,
                    "operator": operator or None,
                    "status": status_text,
                    "delayMinutes": delay_norm,
                    "lastTimingPoint": last_pt,
                    "nextTimingPoint": next_pt,
                    "serviceId": raw_id,
                },
            }
        )

    return vehicles


def _default_json_fetcher(url: str, user_agent: str, timeout: float) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": user_agent,
            "Accept": "application/json",
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read(MAX_JSON_BYTES + 1)
    if len(raw) > MAX_JSON_BYTES:
        raise ValueError("railinfo response exceeded size safety limit")
    parsed = json.loads(raw.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("Unexpected railinfo payload shape")
    return parsed


class RailInfoProvider(VehicleProvider):
    """Live GB train provider backed by railinfo.uk's whole-GB /map/trains feed."""

    name = RAILINFO_SOURCE_NAME
    live = True
    is_stand_in = False

    def __init__(
        self,
        *,
        url: str = RAILINFO_MAP_URL,
        cache_ttl_seconds: float = DEFAULT_CACHE_TTL_SEC,
        user_agent: str = DEFAULT_USER_AGENT,
        timeout: float = 15.0,
        fetcher: Callable[[str, str, float], dict[str, Any]] | None = None,
    ) -> None:
        self.url = url
        self.cache_ttl_seconds = max(15.0, float(cache_ttl_seconds))
        self.user_agent = user_agent
        self.timeout = float(timeout)
        self._fetcher = fetcher or _default_json_fetcher
        self._lock = threading.Lock()
        self._cached_vehicles: list[dict[str, Any]] = []
        self._cached_at: float = 0.0
        self._cached_iso: str | None = None

    def _refresh_if_needed(self, ts: float) -> tuple[list[dict[str, Any]], str | None, str | None, bool]:
        if self._cached_iso is not None and (ts - self._cached_at) < self.cache_ttl_seconds:
            return (self._cached_vehicles, self._cached_iso, None, False)

        with self._lock:
            if self._cached_iso is not None and (ts - self._cached_at) < self.cache_ttl_seconds:
                return (self._cached_vehicles, self._cached_iso, None, False)

            try:
                payload = self._fetcher(self.url, self.user_agent, self.timeout)
                parsed = parse_railinfo_payload(payload, now=ts)
                iso = payload.get("generated_at") or datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                self._cached_vehicles = parsed
                self._cached_at = ts
                self._cached_iso = iso
                return (parsed, iso, None, False)
            except Exception as exc:
                if self._cached_iso is not None and (ts - self._cached_at) < 300.0:
                    return (self._cached_vehicles, self._cached_iso, f"Using cached snapshot: {exc}", True)
                return ([], None, str(exc), False)

    def fetch_vehicles(
        self,
        modes: list[str],
        bbox: tuple[float, float, float, float] | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        if "train" not in modes:
            return {"fetchedAt": None, "sources": {}, "vehicles": []}

        ts = time.time() if now is None else float(now)
        all_trains, iso, err, stale = self._refresh_if_needed(ts)
        matched = [v for v in all_trains if in_bbox(v["lat"], v["lon"], bbox)]

        source_info: dict[str, Any] = {
            "name": self.name,
            "live": True,
            "standIn": False,
            "coverage": "Great Britain",
        }
        if err:
            source_info["error"] = err
        if stale:
            source_info["stale"] = True

        return {
            "fetchedAt": iso,
            "sources": {"train": source_info},
            "vehicles": matched,
        }
