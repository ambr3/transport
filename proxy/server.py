#!/usr/bin/env python3
"""Local 127.0.0.1 server and caching proxy for the Public Transport PWA.

Standard library only — no third-party packages. Binds strictly to loopback
(127.0.0.1 by default; non-loopback addresses are refused).
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import posixpath
import re
import sys
import threading
import time
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

# Allow running both as `python3 proxy/server.py` and as a module (`proxy.server`).
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from proxy.providers import (
        ADSB_LOL_URL,
        BodsProvider,
        CompositeProvider,
        DemoProvider,
        RailInfoProvider,
        ReadsbProvider,
        VehicleProvider,
        parse_bbox,
        parse_modes,
    )
    from proxy.boards import fetch_board, fetch_bus_stops, fetch_bus_times, fetch_bus_trip, search_stations
    from proxy.geocode import fetch_geocode
    from proxy.paths import fetch_paths
    from proxy.places import fetch_places
    from proxy.tiles import DEFAULT_UPSTREAM, TileCacheProxy, TileValidationError
    from proxy.upstream import validate_upstream_url
else:
    from .providers import (
        ADSB_LOL_URL,
        BodsProvider,
        CompositeProvider,
        DemoProvider,
        RailInfoProvider,
        ReadsbProvider,
        VehicleProvider,
        parse_bbox,
        parse_modes,
    )
    from .boards import fetch_board, fetch_bus_stops, fetch_bus_times, fetch_bus_trip, search_stations
    from .geocode import fetch_geocode
    from .paths import fetch_paths
    from .places import fetch_places
    from .tiles import DEFAULT_UPSTREAM, TileCacheProxy, TileValidationError
    from .upstream import validate_upstream_url

ALLOWED_HOSTS = {"127.0.0.1", "localhost", "::1"}
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765

# Only these top-level paths/directories inside the project root may be served statically.
ALLOWED_STATIC_ROOT_FILES = {
    "index.html",
    "offline.html",
    "manifest.json",
    "sw.js",
    "LICENSE.txt",
    "favicon.ico",
}
ALLOWED_STATIC_DIRS = {"static"}

TILE_PATH_RE = re.compile(r"^/tiles/(\d{1,2})/(\d{1,7})/(\d{1,7})\.png$")
BOARD_PATH_RE = re.compile(r"^/api/boards/([A-Za-z]{3})/(departures|arrivals)$")
BUS_TIMES_PATH_RE = re.compile(r"^/api/bus-stop/([A-Za-z0-9:_-]{1,64})/times$")
BUS_TRIP_PATH_RE = re.compile(r"^/api/bus-trip/([0-9]{1,12})$")

CSP_HEADER = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self'; "
    "img-src 'self' data:; "
    "font-src 'none'; "
    "connect-src 'self'; "
    "media-src 'self'; "
    "object-src 'none'; "
    "base-uri 'none'; "
    "form-action 'none'; "
    "frame-src 'none'; "
    "child-src 'none'; "
    "manifest-src 'self'; "
    "worker-src 'self'; "
    "frame-ancestors 'none'"
)

PERMISSIONS_POLICY = (
    "camera=(), microphone=(), geolocation=(self), payment=(), usb=(), "
    "interest-cohort=(), browsing-topics=()"
)

EXTRA_MIME_TYPES = {
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


class ApiRateLimiter:
    """Small in-process cap so a tight local loop cannot hammer the vehicle API."""

    def __init__(self, max_calls: int, window_seconds: float) -> None:
        self.max_calls = max(1, int(max_calls))
        self.window_seconds = max(0.1, float(window_seconds))
        self._lock = threading.Lock()
        self._hits: dict[str, list[float]] = {}

    def allow(self, key: str, now: float | None = None) -> bool:
        ts = time.monotonic() if now is None else float(now)
        with self._lock:
            recent = [t for t in self._hits.get(key, []) if ts - t < self.window_seconds]
            if len(recent) >= self.max_calls:
                self._hits[key] = recent
                return False
            recent.append(ts)
            self._hits[key] = recent
            return True


def validate_bind_host(host: str) -> str:
    """Refuse any bind host that is not loopback."""
    clean = host.strip()
    if clean not in ALLOWED_HOSTS:
        raise ValueError(
            f"Refusing to bind to {host!r}: this proxy is local-only and binds to 127.0.0.1 only."
        )
    return clean


def resolve_static_path(app_root: Path, url_path: str) -> Path | None:
    """Resolve a URL path to an allowed static file strictly inside app_root."""
    raw = urllib.parse.unquote(url_path)
    if "\x00" in raw or "\\" in raw:
        return None
    if raw == "/" or raw == "":
        rel = "index.html"
    else:
        normalized = posixpath.normpath(raw)
        if not normalized.startswith("/") or normalized.startswith("//"):
            return None
        rel = normalized.lstrip("/")

    parts = [p for p in rel.split("/") if p]
    if not parts or any(p in (".", "..") or p.startswith(".") for p in parts):
        return None

    if len(parts) == 1:
        if parts[0] not in ALLOWED_STATIC_ROOT_FILES:
            return None
    elif parts[0] not in ALLOWED_STATIC_DIRS:
        return None

    root_resolved = app_root.resolve()
    target = (root_resolved / Path(*parts)).resolve()
    if not target.is_relative_to(root_resolved) or not target.is_file():
        return None
    return target


def guess_content_type(path: Path) -> str:
    if path.name == "manifest.json":
        return "application/manifest+json; charset=utf-8"
    ext = path.suffix.lower()
    if ext in EXTRA_MIME_TYPES:
        return EXTRA_MIME_TYPES[ext]
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


class TransportHTTPServer(ThreadingHTTPServer):
    """Threading HTTP server holding shared app root, tile proxy, and provider."""

    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        *,
        app_root: Path,
        tile_proxy: TileCacheProxy,
        provider: VehicleProvider,
    ) -> None:
        validate_bind_host(server_address[0])
        self.app_root = Path(app_root).resolve()
        self.tile_proxy = tile_proxy
        self.provider = provider
        self.api_limiter = ApiRateLimiter(120, 10.0)
        super().__init__(server_address, TransportRequestHandler)


class TransportRequestHandler(BaseHTTPRequestHandler):
    """Handles static PWA assets, cached OSM tiles, and the vehicle API seam."""

    server: TransportHTTPServer
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Keep terminal output quiet and avoid logging search queries.
        if getattr(self.server, "quiet", False):
            return
        safe_path = urllib.parse.urlsplit(getattr(self, "path", "") or "").path
        sys.stderr.write(f"[transport-proxy] {self.command} {safe_path} -> {args[1] if len(args) > 1 else ''}\n")

    def _send_security_headers(self) -> None:
        self.send_header("Content-Security-Policy", CSP_HEADER)
        self.send_header("Permissions-Policy", PERMISSIONS_POLICY)
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        *,
        extra_headers: dict[str, str] | None = None,
        head_only: bool = False,
    ) -> None:
        self.send_response(status)
        self._send_security_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def _send_json(
        self,
        status: int,
        payload: dict[str, Any],
        *,
        head_only: bool = False,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        headers = {"Cache-Control": "no-store"}
        if extra_headers:
            headers.update(extra_headers)
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self._send_bytes(
            status,
            raw,
            "application/json; charset=utf-8",
            extra_headers=headers,
            head_only=head_only,
        )

    def do_HEAD(self) -> None:
        self._dispatch(head_only=True)

    def do_GET(self) -> None:
        self._dispatch(head_only=False)

    def _reject_untrusted_client(self, *, head_only: bool) -> bool:
        """Refuse DNS-rebinding: Host and Origin must be this machine."""
        raw_host = (self.headers.get("Host") or "").strip()
        if raw_host.startswith("["):
            end = raw_host.find("]")
            hostname = raw_host[1:end].lower() if end > 1 else ""
        else:
            hostname = raw_host.split(":", 1)[0].lower()
        if hostname not in ALLOWED_HOSTS:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Host not allowed"}, head_only=head_only)
            return True
        origin = (self.headers.get("Origin") or "").strip()
        if origin:
            parts = urllib.parse.urlsplit(origin)
            origin_host = (parts.hostname or "").lower()
            if parts.scheme != "http" or origin_host not in ALLOWED_HOSTS:
                self._send_json(
                    HTTPStatus.FORBIDDEN,
                    {"error": "Origin not allowed"},
                    head_only=head_only,
                )
                return True
        return False

    def _dispatch(self, *, head_only: bool) -> None:
        if self._reject_untrusted_client(head_only=head_only):
            return
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == "/api/health":
            self._handle_health(head_only=head_only)
            return
        board_match = BOARD_PATH_RE.match(path)
        bus_times_match = BUS_TIMES_PATH_RE.match(path)
        bus_trip_match = BUS_TRIP_PATH_RE.match(path)
        limited_paths = (
            "/api/vehicles",
            "/api/search",
            "/api/stations",
            "/api/bus-stops",
            "/api/paths",
            "/api/places",
            "/api/geocode",
        )
        rate_key = path
        if board_match:
            rate_key = "/api/boards"
        elif bus_times_match:
            rate_key = "/api/bus-stop/times"
        elif bus_trip_match:
            rate_key = "/api/bus-trip"
        if (path in limited_paths or board_match or bus_times_match or bus_trip_match) and not self.server.api_limiter.allow(rate_key):
            self._send_json(
                HTTPStatus.TOO_MANY_REQUESTS,
                {"error": "Too many requests"},
                extra_headers={"Retry-After": "1"},
                head_only=head_only,
            )
            return
        if path == "/api/vehicles":
            self._handle_vehicles(parsed.query, head_only=head_only)
            return
        if path == "/api/search":
            self._handle_search(parsed.query, head_only=head_only)
            return
        if path == "/api/stations":
            self._handle_stations(parsed.query, head_only=head_only)
            return
        if board_match:
            self._handle_board(board_match.group(1), board_match.group(2), parsed.query, head_only=head_only)
            return
        if path == "/api/bus-stops":
            self._handle_bus_stops(parsed.query, head_only=head_only)
            return
        if bus_times_match:
            self._handle_bus_times(bus_times_match.group(1), parsed.query, head_only=head_only)
            return
        if bus_trip_match:
            self._handle_bus_trip(bus_trip_match.group(1), head_only=head_only)
            return
        if path == "/api/paths":
            self._handle_paths(parsed.query, head_only=head_only)
            return
        if path == "/api/places":
            self._handle_places(parsed.query, head_only=head_only)
            return
        if path == "/api/geocode":
            self._handle_geocode(parsed.query, head_only=head_only)
            return
        if path.startswith("/tiles/"):
            self._handle_tile(path, head_only=head_only)
            return
        self._handle_static(path, head_only=head_only)

    def _handle_health(self, *, head_only: bool) -> None:
        prov = self.server.provider
        mode_map = prov.describe() if isinstance(prov, CompositeProvider) else {
            m: {"name": prov.name, "live": prov.live, "standIn": prov.is_stand_in}
            for m in ("plane", "bus", "train")
        }
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "bind": self.server.server_address[0],
                "provider": {
                    "name": prov.name,
                    "live": prov.live,
                    "standIn": prov.is_stand_in,
                },
                "providers": mode_map,
                "tiles": {
                    "provider": "OpenStreetMap",
                    "offlineOnly": self.server.tile_proxy.offline_only,
                },
            },
            head_only=head_only,
        )

    def _handle_vehicles(self, query: str, *, head_only: bool) -> None:
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        raw_modes = params.get("modes", [""])[0]
        modes = parse_modes(raw_modes)

        raw_bbox = params.get("bbox", [None])[0]
        try:
            bbox = parse_bbox(raw_bbox)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, head_only=head_only)
            return

        if not modes:
            self._send_json(
                HTTPStatus.OK,
                {"fetchedAt": None, "sources": {}, "vehicles": []},
                head_only=head_only,
            )
            return

        payload = self.server.provider.fetch_vehicles(modes, bbox=bbox)
        self._send_json(HTTPStatus.OK, payload, head_only=head_only)

    def _handle_search(self, query: str, *, head_only: bool) -> None:
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        q = params.get("q", [""])[0].strip().lower()
        modes = parse_modes(params.get("modes", [""])[0])
        if len(q) > 120:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Query too long"}, head_only=head_only)
            return
        if not q or not modes:
            self._send_json(
                HTTPStatus.OK,
                {"fetchedAt": None, "sources": {}, "vehicles": []},
                head_only=head_only,
            )
            return
        if isinstance(self.server.provider, CompositeProvider):
            payload = self.server.provider.fetch_vehicles(modes, bbox=None, apply_limit=False)
        else:
            payload = self.server.provider.fetch_vehicles(modes, bbox=None)
        matched = []
        for v in payload.get("vehicles", []):
            fields = v.get("fields", {})
            haystack = " ".join(
                str(x)
                for x in (
                    v.get("label"),
                    v.get("title"),
                    v.get("subtitle"),
                    v.get("id"),
                    fields.get("callsign"),
                    fields.get("registration"),
                    fields.get("headcode"),
                    fields.get("service"),
                    fields.get("serviceId"),
                    fields.get("route"),
                    fields.get("destination"),
                    fields.get("origin"),
                    fields.get("operator"),
                    fields.get("lastTimingPoint"),
                    fields.get("nextTimingPoint"),
                    fields.get("vehicleRef"),
                )
                if x
            ).lower()
            if q in haystack:
                matched.append(v)

        def rank(vehicle: dict[str, Any]) -> int:
            label = str(vehicle.get("label") or "").lower()
            title = str(vehicle.get("title") or "").lower()
            if label == q or title == q:
                return 100
            if label.startswith(q) or title.startswith(q):
                return 80
            if f" {q}" in f" {label}" or f" {q}" in f" {title}":
                return 60
            return 40

        matched.sort(key=rank, reverse=True)
        self._send_json(
            HTTPStatus.OK,
            {
                "fetchedAt": payload.get("fetchedAt"),
                "sources": payload.get("sources", {}),
                "vehicles": matched[:20],
            },
            head_only=head_only,
        )

    def _handle_stations(self, query: str, *, head_only: bool) -> None:
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        q = params.get("q", [""])[0].strip()
        try:
            stations = search_stations(q)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, head_only=head_only)
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_GATEWAY,
                {"error": str(exc) or "Station search failed"},
                head_only=head_only,
            )
            return
        self._send_json(HTTPStatus.OK, {"stations": stations}, head_only=head_only)

    def _handle_board(self, crs: str, kind: str, query: str, *, head_only: bool) -> None:
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        try:
            limit = int(params.get("limit", ["20"])[0])
        except ValueError:
            limit = 20
        try:
            board = fetch_board(crs, kind, limit=limit)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, head_only=head_only)
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_GATEWAY,
                {"error": str(exc) or "Board lookup failed"},
                head_only=head_only,
            )
            return
        self._send_json(HTTPStatus.OK, board, head_only=head_only)

    def _handle_bus_stops(self, query: str, *, head_only: bool) -> None:
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        try:
            west = float(params.get("west", [""])[0])
            south = float(params.get("south", [""])[0])
            east = float(params.get("east", [""])[0])
            north = float(params.get("north", [""])[0])
            stops = fetch_bus_stops(west, south, east, north)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, head_only=head_only)
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_GATEWAY,
                {"error": str(exc) or "Bus stop lookup failed"},
                head_only=head_only,
            )
            return
        self._send_json(HTTPStatus.OK, {"stops": stops}, head_only=head_only)

    def _handle_bus_times(self, atco: str, query: str, *, head_only: bool) -> None:
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        stop_name = params.get("name", [""])[0].strip()
        if len(stop_name) > 120:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Stop name too long"}, head_only=head_only)
            return
        try:
            board = fetch_bus_times(atco, stop_name=stop_name)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, head_only=head_only)
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_GATEWAY,
                {"error": str(exc) or "Bus times lookup failed"},
                head_only=head_only,
            )
            return
        self._send_json(HTTPStatus.OK, board, head_only=head_only)

    def _handle_bus_trip(self, trip: str, *, head_only: bool) -> None:
        try:
            payload = fetch_bus_trip(trip)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, head_only=head_only)
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_GATEWAY,
                {"error": str(exc) or "Bus trip lookup failed"},
                head_only=head_only,
            )
            return
        self._send_json(HTTPStatus.OK, payload, head_only=head_only)

    def _handle_paths(self, query: str, *, head_only: bool) -> None:
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        try:
            south = float(params.get("south", [""])[0])
            west = float(params.get("west", [""])[0])
            north = float(params.get("north", [""])[0])
            east = float(params.get("east", [""])[0])
            payload = fetch_paths(south, west, north, east)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, head_only=head_only)
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_GATEWAY,
                {"error": str(exc) or "Paths lookup failed"},
                head_only=head_only,
            )
            return
        self._send_json(HTTPStatus.OK, payload, head_only=head_only)

    def _handle_places(self, query: str, *, head_only: bool) -> None:
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        try:
            south = float(params.get("south", [""])[0])
            west = float(params.get("west", [""])[0])
            north = float(params.get("north", [""])[0])
            east = float(params.get("east", [""])[0])
            payload = fetch_places(south, west, north, east)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, head_only=head_only)
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_GATEWAY,
                {"error": str(exc) or "Places lookup failed"},
                head_only=head_only,
            )
            return
        self._send_json(HTTPStatus.OK, payload, head_only=head_only)

    def _handle_geocode(self, query: str, *, head_only: bool) -> None:
        params = urllib.parse.parse_qs(query, keep_blank_values=False)
        q = params.get("q", [""])[0]
        try:
            payload = fetch_geocode(q)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)}, head_only=head_only)
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_GATEWAY,
                {"error": str(exc) or "Place lookup failed"},
                head_only=head_only,
            )
            return
        self._send_json(HTTPStatus.OK, payload, head_only=head_only)

    def _handle_tile(self, path: str, *, head_only: bool) -> None:
        match = TILE_PATH_RE.match(path)
        if not match:
            self._send_bytes(
                HTTPStatus.BAD_REQUEST,
                b"Invalid tile path",
                "text/plain; charset=utf-8",
                extra_headers={"Cache-Control": "no-store"},
                head_only=head_only,
            )
            return
        z, x, y = (int(match.group(1)), int(match.group(2)), int(match.group(3)))
        try:
            data, cache_status = self.server.tile_proxy.get_tile(z, x, y)
        except TileValidationError as exc:
            self._send_bytes(
                HTTPStatus.BAD_REQUEST,
                str(exc).encode("utf-8"),
                "text/plain; charset=utf-8",
                extra_headers={"Cache-Control": "no-store"},
                head_only=head_only,
            )
            return

        if data is None:
            self._send_bytes(
                HTTPStatus.SERVICE_UNAVAILABLE,
                b"Tile unavailable",
                "text/plain; charset=utf-8",
                extra_headers={"Cache-Control": "no-store", "X-Tile-Cache": cache_status},
                head_only=head_only,
            )
            return

        self._send_bytes(
            HTTPStatus.OK,
            data,
            "image/png",
            extra_headers={
                "Cache-Control": "public, max-age=86400",
                "X-Tile-Cache": cache_status,
            },
            head_only=head_only,
        )

    def _handle_static(self, path: str, *, head_only: bool) -> None:
        target = resolve_static_path(self.server.app_root, path)
        if target is None:
            self._send_bytes(
                HTTPStatus.NOT_FOUND,
                b"Not found",
                "text/plain; charset=utf-8",
                extra_headers={"Cache-Control": "no-store"},
                head_only=head_only,
            )
            return
        try:
            data = target.read_bytes()
        except OSError:
            self._send_bytes(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                b"Read error",
                "text/plain; charset=utf-8",
                extra_headers={"Cache-Control": "no-store"},
                head_only=head_only,
            )
            return

        cache_control = (
            "no-cache"
            if target.suffix.lower() in (".html", ".css", ".js", ".json")
            else "public, max-age=300"
        )
        self._send_bytes(
            HTTPStatus.OK,
            data,
            guess_content_type(target),
            extra_headers={"Cache-Control": cache_control},
            head_only=head_only,
        )


def default_live_provider(*, plane_url: str = ADSB_LOL_URL) -> CompositeProvider:
    """Live planes (readsb/ADSBx-v2) + live England buses (BODS) + live GB trains (railinfo.uk)."""
    return CompositeProvider(
        {
            "plane": ReadsbProvider(url_template=plane_url),
            "bus": BodsProvider(),
            "train": RailInfoProvider(),
        }
    )


def create_server(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    *,
    app_root: Path | None = None,
    cache_dir: Path | None = None,
    offline_tiles: bool = False,
    demo_only: bool = False,
    tile_url: str = DEFAULT_UPSTREAM,
    plane_url: str = ADSB_LOL_URL,
    provider: VehicleProvider | None = None,
    tile_proxy: TileCacheProxy | None = None,
) -> TransportHTTPServer:
    bind_host = validate_bind_host(host)
    validate_upstream_url(tile_url)
    validate_upstream_url(plane_url)
    root = (app_root or Path(__file__).resolve().parent.parent).resolve()
    tiles = tile_proxy or TileCacheProxy(
        cache_dir or (root / ".cache" / "tiles"),
        offline_only=offline_tiles,
        upstream_template=tile_url,
    )
    if provider is not None:
        prov = provider
    elif demo_only:
        prov = DemoProvider()
    else:
        prov = default_live_provider(plane_url=plane_url)
    return TransportHTTPServer((bind_host, int(port)), app_root=root, tile_proxy=tiles, provider=prov)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Local 127.0.0.1 server & OSM tile caching proxy for Public Transport PWA."
    )
    parser.add_argument("--host", default=DEFAULT_HOST, help="Loopback bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Port to listen on (default: 8765)")
    parser.add_argument(
        "--offline-tiles",
        action="store_true",
        help="Serve only locally cached OSM tiles without fetching upstream",
    )
    parser.add_argument(
        "--demo",
        action="store_true",
        help="Use local UK stand-in vehicles for all modes instead of live feeds",
    )
    parser.add_argument(
        "--tile-url",
        default=DEFAULT_UPSTREAM,
        help="Custom XYZ PNG tile URL template (default: OpenStreetMap)",
    )
    parser.add_argument(
        "--plane-url",
        default=ADSB_LOL_URL,
        help="readsb / ADSBx-v2 JSON URL (default: adsb.lol; also works with adsb.fi or local readsb aircraft.json)",
    )
    args = parser.parse_args(argv)

    try:
        server = create_server(
            args.host,
            args.port,
            offline_tiles=args.offline_tiles,
            demo_only=args.demo,
            tile_url=args.tile_url,
            plane_url=args.plane_url,
        )
    except ValueError as exc:
        sys.stderr.write(f"Error: {exc}\n")
        return 2

    host, port = server.server_address
    sys.stderr.write(f"Transport PWA local server listening on http://{host}:{port}/\n")
    if args.demo:
        sys.stderr.write("Mode: local stand-in demo data for all modes.\n")
    else:
        plane_name = server.provider.describe()["plane"]["name"] if isinstance(server.provider, CompositeProvider) else server.provider.name
        sys.stderr.write(
            f"Sources: Plane = {plane_name} | Bus = DfT BODS (live, OGL v3.0) | Train = railinfo.uk (live).\n"
        )
    sys.stderr.write("Press Ctrl+C to stop.\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.stderr.write("\nStopping local server.\n")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
