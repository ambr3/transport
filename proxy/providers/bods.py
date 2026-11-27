"""Live England bus positions from the UK Bus Open Data Service (BODS).

Uses the public Department for Transport national SIRI-VM ZIP snapshot:
  https://data.bus-data.dft.gov.uk/avl/download/bulk_archive

Licence: Open Government Licence v3.0 (Department for Transport).
Privacy: The proxy fetches the whole-England snapshot on a gentle interval
(default 35s) and filters to the map viewport on this laptop, so DfT never
sees which town, route, or bus you are viewing.
"""

from __future__ import annotations

import io
import threading
import time
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone
from typing import Any, Callable

from .base import VehicleProvider, in_bbox

BODS_BULK_URL = "https://data.bus-data.dft.gov.uk/avl/download/bulk_archive"
BODS_SOURCE_NAME = "Bus Open Data Service (DfT, OGL v3.0)"
DEFAULT_USER_AGENT = "SeclusaTransport/0.1 (local-only PWA)"
DEFAULT_CACHE_TTL_SEC = 35.0
DEFAULT_MAX_STALE_BUS_SEC = 15 * 60  # Ignore buses that haven't reported in 15 min
MAX_ZIP_BYTES = 20 * 1024 * 1024  # 20 MiB safety cap


def _parse_iso_timestamp(raw: str | None) -> float | None:
    if not raw:
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _clean_place(raw: str | None) -> str:
    if not raw:
        return ""
    return " ".join(raw.replace("_", " ").strip().split())


def _child_text(elem: ET.Element, local_name: str) -> str:
    for child in elem:
        if child.tag.split("}")[-1] == local_name:
            return (child.text or "").strip()
    return ""


def _find_descendant(elem: ET.Element, local_name: str) -> ET.Element | None:
    for node in elem.iter():
        if node.tag.split("}")[-1] == local_name:
            return node
    return None


def parse_siri_vm_xml(
    xml_stream: io.BufferedIOBase | io.RawIOBase | io.BytesIO,
    *,
    now: float | None = None,
    max_age_seconds: float = DEFAULT_MAX_STALE_BUS_SEC,
) -> list[dict[str, Any]]:
    """Stream-parse SIRI-VM XML into normalized live bus vehicle dictionaries."""
    ts = time.time() if now is None else float(now)
    vehicles: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for _, elem in ET.iterparse(xml_stream, events=("end",)):
        if elem.tag.split("}")[-1] != "VehicleActivity":
            continue
        try:
            recorded_raw = _child_text(elem, "RecordedAtTime")
            recorded_ts = _parse_iso_timestamp(recorded_raw)
            if recorded_ts is not None and max_age_seconds > 0:
                if (ts - recorded_ts) > max_age_seconds:
                    continue

            mvj = _find_descendant(elem, "MonitoredVehicleJourney")
            if mvj is None:
                continue

            loc = _find_descendant(mvj, "VehicleLocation")
            if loc is None:
                continue
            lat_raw = _child_text(loc, "Latitude")
            lon_raw = _child_text(loc, "Longitude")
            if not lat_raw or not lon_raw:
                continue
            try:
                lat = float(lat_raw)
                lon = float(lon_raw)
            except ValueError:
                continue

            # Sanity-check coordinates to plausible UK/GB bounds.
            if not (49.0 <= lat <= 61.5 and -9.0 <= lon <= 2.5):
                continue

            line = _child_text(mvj, "PublishedLineName") or _child_text(mvj, "LineRef") or "Bus"
            operator = _child_text(mvj, "OperatorRef")
            veh_ref = _child_text(mvj, "VehicleRef")
            item_id = _child_text(elem, "ItemIdentifier")
            origin = _clean_place(_child_text(mvj, "OriginName"))
            destination = _clean_place(_child_text(mvj, "DestinationName"))
            direction = _child_text(mvj, "DirectionRef")

            bearing_raw = _child_text(mvj, "Bearing")
            heading: float | None = None
            if bearing_raw:
                try:
                    b = float(bearing_raw)
                    if 0.0 <= b <= 360.0:
                        heading = round(b % 360.0, 1)
                except ValueError:
                    heading = None

            raw_key = f"{operator}-{veh_ref}-{line}" if (operator or veh_ref) else (item_id or f"{lat:.4f}-{lon:.4f}")
            vid = "bus-" + raw_key.lower().replace(" ", "-")
            if vid in seen_ids:
                continue
            seen_ids.add(vid)

            title = f"Bus {line} → {destination}" if destination else f"Bus {line}"
            subtitle_parts = []
            if operator:
                subtitle_parts.append(f"Operator {operator}")
            if origin and destination:
                subtitle_parts.append(f"{origin} → {destination}")
            elif direction:
                subtitle_parts.append(direction)

            vehicles.append(
                {
                    "id": vid,
                    "type": "bus",
                    "label": line[:6],
                    "title": title,
                    "subtitle": " · ".join(subtitle_parts),
                    "lat": round(lat, 5),
                    "lon": round(lon, 5),
                    "heading": heading,
                    "speed": None,
                    "speedUnit": "mph",
                    "positionType": "gps",
                    "positionNote": "",
                    "isStandIn": False,
                    "source": BODS_SOURCE_NAME,
                    "updatedAt": recorded_raw or datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "fields": {
                        "route": line,
                        "origin": origin or None,
                        "destination": destination or None,
                        "direction": direction or None,
                        "operator": operator or None,
                        "vehicleRef": veh_ref or None,
                        "headingDeg": heading,
                    },
                }
            )
        finally:
            elem.clear()

    return vehicles


def parse_siri_vm_zip(
    zip_bytes: bytes,
    *,
    now: float | None = None,
    max_age_seconds: float = DEFAULT_MAX_STALE_BUS_SEC,
) -> list[dict[str, Any]]:
    """Extract the SIRI-VM XML from a BODS bulk ZIP and parse active buses."""
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        xml_names = [n for n in zf.namelist() if n.lower().endswith(".xml") and ".." not in n and not n.startswith("/")]
        if not xml_names:
            raise ValueError("BODS archive contained no XML file")
        info = zf.getinfo(xml_names[0])
        if info.file_size > 80 * 1024 * 1024:
            raise ValueError("BODS XML member is too large")
        with zf.open(xml_names[0]) as xml_stream:
            return parse_siri_vm_xml(xml_stream, now=now, max_age_seconds=max_age_seconds)


def _default_zip_fetcher(url: str, user_agent: str, timeout: float) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": user_agent,
            "Accept": "application/zip, */*",
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = resp.read(MAX_ZIP_BYTES + 1)
    if len(data) > MAX_ZIP_BYTES:
        raise ValueError("BODS archive exceeded size safety limit")
    return data


class BodsProvider(VehicleProvider):
    """Live England bus provider backed by DfT's national SIRI-VM ZIP snapshot."""

    name = BODS_SOURCE_NAME
    live = True
    is_stand_in = False

    def __init__(
        self,
        *,
        url: str = BODS_BULK_URL,
        cache_ttl_seconds: float = DEFAULT_CACHE_TTL_SEC,
        max_stale_bus_seconds: float = DEFAULT_MAX_STALE_BUS_SEC,
        user_agent: str = DEFAULT_USER_AGENT,
        timeout: float = 25.0,
        fetcher: Callable[[str, str, float], bytes] | None = None,
    ) -> None:
        self.url = url
        self.cache_ttl_seconds = max(10.0, float(cache_ttl_seconds))
        self.max_stale_bus_seconds = float(max_stale_bus_seconds)
        self.user_agent = user_agent
        self.timeout = float(timeout)
        self._fetcher = fetcher or _default_zip_fetcher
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
                zbytes = self._fetcher(self.url, self.user_agent, self.timeout)
                parsed = parse_siri_vm_zip(
                    zbytes,
                    now=ts,
                    max_age_seconds=self.max_stale_bus_seconds,
                )
                iso = datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                self._cached_vehicles = parsed
                self._cached_at = ts
                self._cached_iso = iso
                return (parsed, iso, None, False)
            except Exception as exc:
                # If a recent snapshot exists (<5 min old), return it marked stale rather than empty.
                if self._cached_iso is not None and (ts - self._cached_at) < 300.0:
                    return (self._cached_vehicles, self._cached_iso, f"Using cached snapshot: {exc}", True)
                return ([], None, str(exc), False)

    def fetch_vehicles(
        self,
        modes: list[str],
        bbox: tuple[float, float, float, float] | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        if "bus" not in modes:
            return {"fetchedAt": None, "sources": {}, "vehicles": []}

        ts = time.time() if now is None else float(now)
        all_buses, iso, err, stale = self._refresh_if_needed(ts)
        matched = [v for v in all_buses if in_bbox(v["lat"], v["lon"], bbox)]

        source_info: dict[str, Any] = {
            "name": self.name,
            "live": True,
            "standIn": False,
            "licence": "OGL v3.0",
            "coverage": "England",
        }
        if err:
            source_info["error"] = err
        if stale:
            source_info["stale"] = True

        return {
            "fetchedAt": iso,
            "sources": {"bus": source_info},
            "vehicles": matched,
        }
