"""Base interface and input parsers for transport providers."""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

VALID_MODES = ("plane", "bus", "train")


def parse_modes(raw: str | None) -> list[str]:
    """Parse a comma-separated mode string into deduplicated valid modes."""
    if not raw:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for part in raw.split(","):
        mode = part.strip().lower()
        if mode == "all":
            for m in VALID_MODES:
                if m not in seen:
                    seen.add(m)
                    out.append(m)
        elif mode in VALID_MODES and mode not in seen:
            seen.add(mode)
            out.append(mode)
    return out


def parse_bbox(raw: str | None) -> tuple[float, float, float, float] | None:
    """Parse 'south,west,north,east' into validated geographic bounds."""
    if not raw:
        return None
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 4:
        raise ValueError("bbox must have 4 comma-separated numbers: south,west,north,east")
    try:
        south, west, north, east = (float(p) for p in parts)
    except ValueError as exc:
        raise ValueError("bbox values must be numeric") from exc
    if not (-90.0 <= south <= 90.0 and -90.0 <= north <= 90.0):
        raise ValueError("bbox latitude out of range")
    if not (-180.0 <= west <= 180.0 and -180.0 <= east <= 180.0):
        raise ValueError("bbox longitude out of range")
    if south > north:
        raise ValueError("bbox south cannot exceed north")
    return (south, west, north, east)


def in_bbox(lat: float, lon: float, bbox: tuple[float, float, float, float] | None) -> bool:
    """Return True if (lat, lon) lies inside bbox (handles antimeridian wrap too)."""
    if bbox is None:
        return True
    south, west, north, east = bbox
    if not (south <= lat <= north):
        return False
    if west <= east:
        return west <= lon <= east
    return lon >= west or lon <= east


class VehicleProvider(ABC):
    """Interface implemented by demo and future real transport providers."""

    name: str = "Unknown"
    live: bool = False
    is_stand_in: bool = True

    @abstractmethod
    def fetch_vehicles(
        self,
        modes: list[str],
        bbox: tuple[float, float, float, float] | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        """Return {'sources': {...}, 'vehicles': [...]} for the requested modes."""
        raise NotImplementedError
