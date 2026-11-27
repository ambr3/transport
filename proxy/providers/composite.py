"""Composite provider dispatching each transport mode to its configured source.

Runs requested mode fetches concurrently, keeps response payloads bounded so
the browser stays 60fps when zoomed out to all of Great Britain, and supports
full-dataset search across active modes without truncating search results.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import time
from typing import Any

from .base import VehicleProvider

DEFAULT_MAX_PER_MODE = 450


def _sample_vehicles(
    vehicles: list[dict[str, Any]],
    limit: int,
    bbox: tuple[float, float, float, float] | None,
) -> tuple[list[dict[str, Any]], bool]:
    """Bound vehicle count smoothly without clumping in one corner of the map."""
    if limit <= 0 or len(vehicles) <= limit:
        return (vehicles, False)
    if bbox is not None:
        # Prioritize vehicles nearest the viewport centre, then spread evenly.
        south, west, north, east = bbox
        clat = (south + north) * 0.5
        clon = (west + east) * 0.5
        ordered = sorted(
            vehicles,
            key=lambda v: ((v["lat"] - clat) ** 2 + (v["lon"] - clon) ** 2),
        )
        # Keep the closest half around viewport centre + evenly strided remainder for UK overview.
        near_count = limit // 2
        near = ordered[:near_count]
        rest = ordered[near_count:]
        rem_slots = limit - len(near)
        if rem_slots > 0 and rest:
            step = max(1, len(rest) // rem_slots)
            spread = rest[::step][:rem_slots]
            return (near + spread, True)
        return (near, True)

    step = max(1, len(vehicles) // limit)
    return (vehicles[::step][:limit], True)


class CompositeProvider(VehicleProvider):
    """Routes plane, bus, and train requests to independent per-mode providers."""

    def __init__(
        self,
        providers_by_mode: dict[str, VehicleProvider],
        *,
        max_per_mode: int = DEFAULT_MAX_PER_MODE,
    ) -> None:
        self._providers = dict(providers_by_mode)
        self.max_per_mode = int(max_per_mode)

    @property
    def name(self) -> str:
        names = []
        for mode in ("plane", "bus", "train"):
            prov = self._providers.get(mode)
            if prov and prov.name not in names:
                names.append(prov.name)
        return " · ".join(names) if names else "None"

    @property
    def live(self) -> bool:
        return any(p.live for p in self._providers.values())

    @property
    def is_stand_in(self) -> bool:
        return all(p.is_stand_in for p in self._providers.values())

    def describe(self) -> dict[str, dict[str, Any]]:
        return {
            mode: {
                "name": prov.name,
                "live": prov.live,
                "standIn": prov.is_stand_in,
            }
            for mode, prov in self._providers.items()
        }

    def fetch_vehicles(
        self,
        modes: list[str],
        bbox: tuple[float, float, float, float] | None = None,
        now: float | None = None,
        *,
        apply_limit: bool = True,
    ) -> dict[str, Any]:
        ts = time.time() if now is None else float(now)

        active_pairs = [(m, self._providers[m]) for m in modes if m in self._providers]
        if not active_pairs:
            return {"fetchedAt": None, "sources": {}, "vehicles": [], "meta": {"totalInBbox": 0, "truncated": False}}

        def _run(mode: str, prov: VehicleProvider) -> dict[str, Any]:
            try:
                return prov.fetch_vehicles([mode], bbox=bbox, now=ts)
            except Exception as exc:
                return {
                    "fetchedAt": None,
                    "sources": {
                        mode: {
                            "name": prov.name,
                            "live": prov.live,
                            "standIn": prov.is_stand_in,
                            "error": str(exc),
                        }
                    },
                    "vehicles": [],
                }

        results: dict[str, dict[str, Any]] = {}
        if len(active_pairs) == 1:
            mode, prov = active_pairs[0]
            results[mode] = _run(mode, prov)
        else:
            with ThreadPoolExecutor(max_workers=len(active_pairs)) as pool:
                futures = {
                    mode: pool.submit(_run, mode, prov)
                    for mode, prov in active_pairs
                }
                for mode, fut in futures.items():
                    results[mode] = fut.result()

        combined_sources: dict[str, Any] = {}
        combined_vehicles: list[dict[str, Any]] = []
        total_in_bbox = 0
        any_truncated = False
        latest_iso: str | None = None

        for mode, _ in active_pairs:
            res = results.get(mode, {})
            fetched = res.get("fetchedAt")
            if fetched and (latest_iso is None or fetched > latest_iso):
                latest_iso = fetched
            for k, v in (res.get("sources") or {}).items():
                combined_sources[k] = v
            mode_list = res.get("vehicles") or []
            total_in_bbox += len(mode_list)
            if apply_limit:
                bounded, truncated = _sample_vehicles(mode_list, self.max_per_mode, bbox)
                if truncated:
                    any_truncated = True
                    if mode in combined_sources:
                        combined_sources[mode] = dict(
                            combined_sources[mode],
                            totalInBbox=len(mode_list),
                            shown=len(bounded),
                            truncated=True,
                        )
                combined_vehicles.extend(bounded)
            else:
                combined_vehicles.extend(mode_list)

        return {
            "fetchedAt": latest_iso,
            "sources": combined_sources,
            "vehicles": combined_vehicles,
            "meta": {
                "totalInBbox": total_in_bbox,
                "shown": len(combined_vehicles),
                "truncated": any_truncated,
            },
        }
