"""Generic readsb / ADS-B Exchange v2 flight tracker provider.

Works out of the box with any readsb / ADSBx-v2 JSON source by changing one URL:
  - adsb.lol (default, ODbL 1.0, no key):
      https://api.adsb.lol/v2/point/{lat}/{lon}/{dist}
  - adsb.fi (personal/non-commercial, no key):
      https://opendata.adsb.fi/api/v3/lat/{lat}/lon/{lon}/dist/{dist}
  - Local readsb / tar1090 USB SDR receiver (100% on-device, zero internet):
      http://127.0.0.1:8080/data/aircraft.json

Privacy & rate limits:
  - For remote circle endpoints, the proxy asks adsb.lol for up to 250 NM around
    the map centre (derived from the viewport bbox), caches that circle briefly,
    and filters markers to the on-screen bbox. Upstream sees the circle centre
    and radius, not a town name or a clicked aircraft.
  - Respects HTTP 429 / Retry-After backoff cleanly.
"""

from __future__ import annotations

import json
import math
import threading
import time
import urllib.error
import urllib.parse
from datetime import datetime, timezone
from typing import Any, Callable

from .base import VehicleProvider, in_bbox
from ..upstream import read_url

ADSB_LOL_URL = "https://api.adsb.lol/v2/point/{lat}/{lon}/{dist}"
DEFAULT_UK_CENTER = (54.0, -2.2, 250)  # Fallback when no bbox is given
DEFAULT_USER_AGENT = "SeclusaTransport/0.1 (local-only PWA)"
DEFAULT_CACHE_TTL_SEC = 35.0
MAX_JSON_BYTES = 8 * 1024 * 1024
ADSB_MAX_NM = 250


def infer_adsb_source_name(url: str) -> str:
    """Derive an honest, human-readable provider attribution from the configured URL."""
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    if host == "api.adsb.lol" or host.endswith(".adsb.lol"):
        return "adsb.lol (ODbL 1.0)"
    if host == "opendata.adsb.fi" or host.endswith(".adsb.fi"):
        return "adsb.fi (personal use)"
    if host in ("127.0.0.1", "localhost", "::1"):
        return "Local readsb receiver (on-device)"
    if host:
        return f"readsb / ADS-B ({host})"
    return "readsb / ADS-B"


def circle_from_bbox(
    bbox: tuple[float, float, float, float] | None,
    *,
    fallback: tuple[float, float, int] = DEFAULT_UK_CENTER,
) -> tuple[float, float, int]:
    """Map viewport → adsb.lol point query (centre + NM radius, capped at 250)."""
    if bbox is None:
        return (float(fallback[0]), float(fallback[1]), int(fallback[2]))
    south, west, north, east = bbox
    lat = (south + north) / 2.0
    lon = (west + east) / 2.0
    half_lat = abs(north - south) / 2.0
    half_lon = abs(east - west) / 2.0
    nm_lat = half_lat * 60.0
    nm_lon = half_lon * 60.0 * max(0.2, math.cos(math.radians(lat)))
    dist = int(math.ceil(math.sqrt(nm_lat * nm_lat + nm_lon * nm_lon) * 1.2))
    if dist < 30:
        dist = 30
    if dist > ADSB_MAX_NM:
        dist = ADSB_MAX_NM
    return (round(lat, 4), round(lon, 4), dist)


def _num(val: Any) -> float | None:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val)
    return None


def parse_readsb_payload(
    payload: dict[str, Any],
    *,
    source_name: str,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """Parse ADSBx-v2 ('ac') or local readsb ('aircraft') JSON into normalized planes."""
    ts = time.time() if now is None else float(now)
    raw_now = payload.get("now")
    if isinstance(raw_now, (int, float)) and raw_now > 1_000_000_000:
        # adsb.lol uses epoch ms; local readsb aircraft.json uses epoch seconds.
        snap_ts = raw_now / 1000.0 if raw_now > 1e12 else float(raw_now)
    else:
        snap_ts = ts
    iso = datetime.fromtimestamp(snap_ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    raw_list = payload.get("ac")
    if not isinstance(raw_list, list):
        raw_list = payload.get("aircraft")
    if not isinstance(raw_list, list):
        return []

    vehicles: list[dict[str, Any]] = []
    seen: set[str] = set()

    for item in raw_list:
        if not isinstance(item, dict):
            continue
        lat = _num(item.get("lat"))
        lon = _num(item.get("lon"))
        if lat is None or lon is None:
            continue
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            continue

        hex_code = str(item.get("hex") or "").strip().lower()
        if not hex_code:
            continue
        vid = f"plane-{hex_code}"
        if vid in seen:
            continue
        seen.add(vid)

        callsign = str(item.get("flight") or "").strip()
        reg = str(item.get("r") or "").strip()
        ac_type = str(item.get("t") or "").strip()
        ac_desc = str(item.get("desc") or "").strip()
        squawk = str(item.get("squawk") or "").strip()

        alt_raw = item.get("alt_baro")
        alt_display: int | str | None
        if isinstance(alt_raw, str) and alt_raw.strip().lower() == "ground":
            alt_display = "ground"
        else:
            alt_num = _num(alt_raw)
            if alt_num is None:
                alt_num = _num(item.get("alt_geom"))
            alt_display = int(round(alt_num)) if alt_num is not None else None

        gs = _num(item.get("gs"))
        speed_kt = int(round(gs)) if gs is not None else None

        track = _num(item.get("track"))
        if track is None:
            track = _num(item.get("true_heading"))
        if track is None:
            track = _num(item.get("mag_heading"))
        heading = round(track % 360.0, 1) if track is not None else None

        vrate_num = _num(item.get("baro_rate"))
        if vrate_num is None:
            vrate_num = _num(item.get("geom_rate"))
        vrate = int(round(vrate_num)) if vrate_num is not None else None

        label = callsign or reg or hex_code.upper()
        title = callsign or reg or f"ICAO {hex_code.upper()}"

        sub_parts = []
        if ac_desc:
            sub_parts.append(ac_desc)
        elif ac_type:
            sub_parts.append(ac_type)
        if reg and reg != title:
            sub_parts.append(reg)
        if alt_display == "ground":
            sub_parts.append("On ground")
        elif isinstance(alt_display, int):
            sub_parts.append(f"{alt_display:,} ft")

        vehicles.append(
            {
                "id": vid,
                "type": "plane",
                "label": label[:9],
                "title": title,
                "subtitle": " · ".join(sub_parts),
                "lat": round(lat, 5),
                "lon": round(lon, 5),
                "heading": heading,
                "speed": speed_kt,
                "speedUnit": "kt",
                "positionType": "adsb",
                "positionNote": "",
                "isStandIn": False,
                "source": source_name,
                "updatedAt": iso,
                "fields": {
                    "callsign": callsign or None,
                    "registration": reg or None,
                    "hex": hex_code,
                    "aircraftType": ac_desc or ac_type or None,
                    "altitudeFt": alt_display,
                    "groundSpeedKt": speed_kt,
                    "headingDeg": heading,
                    "verticalRateFpm": vrate,
                    "squawk": squawk or None,
                },
            }
        )

    return vehicles


def _default_adsb_fetcher(url: str, user_agent: str, timeout: float) -> dict[str, Any]:
    raw = read_url(
        url,
        headers={"User-Agent": user_agent, "Accept": "application/json"},
        timeout=timeout,
        max_bytes=MAX_JSON_BYTES,
    )
    parsed = json.loads(raw.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("Unexpected ADS-B JSON payload shape")
    return parsed


class ReadsbProvider(VehicleProvider):
    """Generic readsb / ADSBx-v2 live plane provider; circle follows the map viewport."""

    live = True
    is_stand_in = False

    def __init__(
        self,
        *,
        url_template: str = ADSB_LOL_URL,
        center_lat: float = DEFAULT_UK_CENTER[0],
        center_lon: float = DEFAULT_UK_CENTER[1],
        radius_nm: int = DEFAULT_UK_CENTER[2],
        cache_ttl_seconds: float = DEFAULT_CACHE_TTL_SEC,
        user_agent: str = DEFAULT_USER_AGENT,
        timeout: float = 15.0,
        source_name: str | None = None,
        fetcher: Callable[[str, str, float], dict[str, Any]] | None = None,
    ) -> None:
        self.url_template = url_template
        self.fallback_lat = float(center_lat)
        self.fallback_lon = float(center_lon)
        self.fallback_radius_nm = max(10, min(ADSB_MAX_NM, int(radius_nm)))
        self.cache_ttl_seconds = max(10.0, float(cache_ttl_seconds))
        self.user_agent = user_agent
        self.timeout = float(timeout)
        self.name = source_name or infer_adsb_source_name(url_template)
        self._fetcher = fetcher or _default_adsb_fetcher
        self._lock = threading.Lock()
        self._cached_vehicles: list[dict[str, Any]] = []
        self._cached_at: float = 0.0
        self._cached_iso: str | None = None
        self._cached_key: str = ""
        self._backoff_until: float = 0.0

    def resolved_url(self, lat: float, lon: float, dist: int) -> str:
        if "{lat}" in self.url_template or "{lon}" in self.url_template or "{dist}" in self.url_template:
            return self.url_template.format(lat=lat, lon=lon, dist=dist)
        return self.url_template

    def _circle_key(self, lat: float, lon: float, dist: int) -> str:
        return f"{lat:.1f},{lon:.1f},{dist}"

    def _refresh_if_needed(
        self, ts: float, lat: float, lon: float, dist: int
    ) -> tuple[list[dict[str, Any]], str | None, str | None, bool]:
        key = self._circle_key(lat, lon, dist)
        if (
            self._cached_iso is not None
            and self._cached_key == key
            and (ts - self._cached_at) < self.cache_ttl_seconds
        ):
            return (self._cached_vehicles, self._cached_iso, None, False)

        with self._lock:
            if (
                self._cached_iso is not None
                and self._cached_key == key
                and (ts - self._cached_at) < self.cache_ttl_seconds
            ):
                return (self._cached_vehicles, self._cached_iso, None, False)

            if ts < self._backoff_until:
                wait_s = max(1, int(self._backoff_until - ts))
                msg = f"Rate-limited by upstream; retrying in {wait_s}s"
                # Reuse last circle even after a pan — better than wiping the map.
                if self._cached_iso is not None and (ts - self._cached_at) < 300.0:
                    return (self._cached_vehicles, self._cached_iso, msg, True)
                return ([], None, msg, False)

            try:
                payload = self._fetcher(
                    self.resolved_url(lat, lon, dist), self.user_agent, self.timeout
                )
                parsed = parse_readsb_payload(payload, source_name=self.name, now=ts)
                iso = datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                self._cached_vehicles = parsed
                self._cached_at = ts
                self._cached_iso = iso
                self._cached_key = key
                return (parsed, iso, None, False)
            except urllib.error.HTTPError as exc:
                if exc.code == 429:
                    retry_hdr = exc.headers.get("Retry-After") if exc.headers else None
                    try:
                        retry_sec = max(30.0, float(retry_hdr)) if retry_hdr else 60.0
                    except ValueError:
                        retry_sec = 60.0
                    self._backoff_until = ts + min(retry_sec, 600.0)
                if self._cached_iso is not None and (ts - self._cached_at) < 300.0:
                    return (self._cached_vehicles, self._cached_iso, f"Using cached snapshot: HTTP {exc.code}", True)
                return ([], None, f"HTTP {exc.code}", False)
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
        if "plane" not in modes:
            return {"fetchedAt": None, "sources": {}, "vehicles": []}

        ts = time.time() if now is None else float(now)
        lat, lon, dist = circle_from_bbox(
            bbox,
            fallback=(self.fallback_lat, self.fallback_lon, self.fallback_radius_nm),
        )
        all_planes, iso, err, stale = self._refresh_if_needed(ts, lat, lon, dist)
        matched = [v for v in all_planes if in_bbox(v["lat"], v["lon"], bbox)]

        is_remote_circle = "{lat}" in self.url_template
        source_info: dict[str, Any] = {
            "name": self.name,
            "live": True,
            "standIn": False,
            "coverage": (
                f"Up to {dist} NM around the map centre" if is_remote_circle else "Local receiver"
            ),
        }
        if err:
            source_info["error"] = err
        if stale:
            source_info["stale"] = True

        return {
            "fetchedAt": iso,
            "sources": {"plane": source_info},
            "vehicles": matched,
        }
