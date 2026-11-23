"""OpenStreetMap slippy-tile proxy with strict validation and local disk cache.

Tiles are fetched strictly by this local proxy (never directly by the browser)
so the PWA stays single-origin on 127.0.0.1, sends no browser cookies or
referrer to OpenStreetMap, respects OSM tile caching rules, and keeps visited
areas available offline.
"""

from __future__ import annotations

import os
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable

MIN_ZOOM = 0
MAX_ZOOM = 18
DEFAULT_TTL_SECONDS = 14 * 24 * 60 * 60  # 14 days
DEFAULT_MAX_TILES = 4000
DEFAULT_UPSTREAM = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
DEFAULT_USER_AGENT = "SeclusaTransport/0.1 (local-only PWA)"
MAX_TILE_BYTES = 512 * 1024  # 512 KiB safety ceiling per tile PNG
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


class TileValidationError(ValueError):
    """Raised when tile coordinates are invalid or out of range."""


def validate_tile_coords(z: int, x: int, y: int) -> tuple[int, int, int]:
    """Validate integer slippy-map tile coordinates."""
    if not (isinstance(z, int) and isinstance(x, int) and isinstance(y, int)):
        raise TileValidationError("Tile coordinates must be integers")
    if isinstance(z, bool) or isinstance(x, bool) or isinstance(y, bool):
        raise TileValidationError("Tile coordinates must be integers")
    if z < MIN_ZOOM or z > MAX_ZOOM:
        raise TileValidationError(f"Zoom {z} out of bounds [{MIN_ZOOM}, {MAX_ZOOM}]")
    limit = 1 << z
    if x < 0 or x >= limit or y < 0 or y >= limit:
        raise TileValidationError(f"Tile ({z}, {x}, {y}) out of range for zoom {z}")
    return (z, x, y)


def _default_fetcher(url: str, user_agent: str, timeout: float) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": user_agent,
            "Accept": "image/png",
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise urllib.error.HTTPError(url, resp.status, "Upstream error", resp.headers, None)
        data = resp.read(MAX_TILE_BYTES + 1)
    if len(data) > MAX_TILE_BYTES or not data.startswith(PNG_SIGNATURE):
        raise ValueError("Upstream response is not a valid PNG tile")
    return data


class TileCacheProxy:
    """Disk-cached, concurrency-limited OpenStreetMap tile fetcher."""

    def __init__(
        self,
        cache_dir: Path,
        *,
        ttl_seconds: int = DEFAULT_TTL_SECONDS,
        max_tiles: int = DEFAULT_MAX_TILES,
        upstream_template: str = DEFAULT_UPSTREAM,
        user_agent: str = DEFAULT_USER_AGENT,
        timeout: float = 8.0,
        offline_only: bool = False,
        fetcher: Callable[[str, str, float], bytes] | None = None,
    ) -> None:
        self.cache_dir = Path(cache_dir).resolve()
        self.ttl_seconds = max(60, int(ttl_seconds))
        self.max_tiles = max(50, int(max_tiles))
        self.upstream_template = upstream_template
        self.user_agent = user_agent
        self.timeout = float(timeout)
        self.offline_only = bool(offline_only)
        self._fetcher = fetcher or _default_fetcher
        self._sem = threading.Semaphore(4)
        self._inflight_lock = threading.Lock()
        self._tile_locks: dict[tuple[int, int, int], threading.Lock] = {}
        self._writes_since_prune = 0

    def tile_path(self, z: int, x: int, y: int) -> Path:
        z, x, y = validate_tile_coords(z, x, y)
        candidate = (self.cache_dir / str(z) / str(x) / f"{y}.png").resolve()
        if not candidate.is_relative_to(self.cache_dir):
            raise TileValidationError("Tile path escaped cache root")
        return candidate

    def _lock_for(self, key: tuple[int, int, int]) -> threading.Lock:
        with self._inflight_lock:
            lock = self._tile_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._tile_locks[key] = lock
            return lock

    def _release_lock_entry(self, key: tuple[int, int, int], lock: threading.Lock) -> None:
        with self._inflight_lock:
            if self._tile_locks.get(key) is lock and not lock.locked():
                self._tile_locks.pop(key, None)

    def _read_cached(self, path: Path, now: float) -> tuple[bytes | None, bool]:
        if not path.is_file():
            return (None, False)
        try:
            st = path.stat()
            data = path.read_bytes()
        except OSError:
            return (None, False)
        if not data.startswith(PNG_SIGNATURE):
            return (None, False)
        is_fresh = (now - st.st_mtime) < self.ttl_seconds
        return (data, is_fresh)

    def _write_cached(self, path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            tmp.write_bytes(data)
            os.replace(tmp, path)
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass
        self._writes_since_prune += 1
        if self._writes_since_prune >= 100:
            self._writes_since_prune = 0
            self.prune_if_needed()

    def prune_if_needed(self) -> int:
        """Evict oldest cached tiles if count exceeds max_tiles."""
        if not self.cache_dir.exists():
            return 0
        files: list[tuple[float, Path]] = []
        for p in self.cache_dir.rglob("*.png"):
            try:
                files.append((p.stat().st_mtime, p))
            except OSError:
                continue
        if len(files) <= self.max_tiles:
            return 0
        files.sort(key=lambda item: item[0])
        to_remove = len(files) - int(self.max_tiles * 0.85)
        removed = 0
        for _, p in files[:to_remove]:
            try:
                p.unlink()
                removed += 1
            except OSError:
                pass
        return removed

    def get_tile(self, z: int, x: int, y: int, *, now: float | None = None) -> tuple[bytes | None, str]:
        """Return (png_bytes, status) where status is 'hit', 'miss', 'stale', or 'unavailable'."""
        z, x, y = validate_tile_coords(z, x, y)
        ts = time.time() if now is None else float(now)
        path = self.tile_path(z, x, y)

        cached, fresh = self._read_cached(path, ts)
        if cached is not None and (fresh or self.offline_only):
            return (cached, "hit" if fresh else "stale")

        if self.offline_only:
            return (None, "unavailable")

        key = (z, x, y)
        tile_lock = self._lock_for(key)
        try:
            with tile_lock:
                # Re-check in case another concurrent request just populated the cache.
                cached2, fresh2 = self._read_cached(path, ts)
                if cached2 is not None and fresh2:
                    return (cached2, "hit")

                url = self.upstream_template.format(z=z, x=x, y=y)
                try:
                    with self._sem:
                        data = self._fetcher(url, self.user_agent, self.timeout)
                except Exception:
                    if cached2 is not None:
                        return (cached2, "stale")
                    return (None, "unavailable")

                try:
                    self._write_cached(path, data)
                except OSError:
                    pass
                return (data, "miss")
        finally:
            self._release_lock_entry(key, tile_lock)
