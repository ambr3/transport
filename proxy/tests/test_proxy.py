"""Unit and local HTTP integration tests for proxy/server.py and proxy/tiles.py."""

from __future__ import annotations

import io
import json
import shutil
import threading
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

from proxy.providers import (
    BodsProvider,
    CompositeProvider,
    DemoProvider,
    RailInfoProvider,
    ReadsbProvider,
    infer_adsb_source_name,
    parse_bbox,
    parse_modes,
)
from proxy.providers.adsb import parse_readsb_payload
from proxy.providers.bods import parse_siri_vm_zip
from proxy.providers.base import VehicleProvider
from proxy.providers.railinfo import parse_railinfo_payload
from proxy.server import (
    ApiRateLimiter,
    create_server,
    resolve_static_path,
    validate_bind_host,
    validate_upstream_url,
)
from proxy.tiles import PNG_SIGNATURE, TileCacheProxy, TileValidationError

APP_ROOT = Path(__file__).resolve().parent.parent.parent
TEST_TMP = APP_ROOT / ".cache" / "_test_tmp"

# Minimal valid PNG header + payload bytes for cache/proxy tests (no network needed).
FAKE_PNG = PNG_SIGNATURE + b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"


class BindAndPathSecurityTests(unittest.TestCase):
    def test_upstream_url_allows_https_and_loopback_http_only(self) -> None:
        self.assertEqual(
            validate_upstream_url("https://tile.openstreetmap.org/{z}/{x}/{y}.png"),
            "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
        )
        self.assertEqual(
            validate_upstream_url("http://127.0.0.1:8080/data/aircraft.json"),
            "http://127.0.0.1:8080/data/aircraft.json",
        )
        with self.assertRaises(ValueError):
            validate_upstream_url("http://192.168.1.20/tiles/{z}/{x}/{y}.png")
        with self.assertRaises(ValueError):
            validate_upstream_url("file:///etc/passwd")
        with self.assertRaises(ValueError):
            validate_upstream_url("https://user:secret@api.adsb.lol/v2/point/1/2/3")

    def test_api_rate_limiter_blocks_after_the_cap(self) -> None:
        limiter = ApiRateLimiter(2, 10.0)
        self.assertTrue(limiter.allow("/api/vehicles", now=1.0))
        self.assertTrue(limiter.allow("/api/vehicles", now=1.1))
        self.assertFalse(limiter.allow("/api/vehicles", now=1.2))
        self.assertTrue(limiter.allow("/api/search", now=1.2))
        self.assertTrue(limiter.allow("/api/vehicles", now=12.0))

    def test_bind_host_allows_loopback_only(self) -> None:
        self.assertEqual(validate_bind_host("127.0.0.1"), "127.0.0.1")
        self.assertEqual(validate_bind_host("localhost"), "localhost")
        self.assertEqual(validate_bind_host("::1"), "::1")
        for forbidden in ("0.0.0.0", "192.168.1.20", "10.0.0.5", "example.com", ""):
            with self.assertRaises(ValueError):
                validate_bind_host(forbidden)

    def test_static_path_allowlist_blocks_sensitive_paths(self) -> None:
        self.assertEqual(resolve_static_path(APP_ROOT, "/"), (APP_ROOT / "index.html").resolve())
        self.assertEqual(
            resolve_static_path(APP_ROOT, "/static/js/app.js"),
            (APP_ROOT / "static" / "js" / "app.js").resolve(),
        )
        blocked = [
            "/proxy/server.py",
            "/PLAN.md",
            "/README.md",
            "/.gitignore",
            "/.cache/tiles/6/31/20.png",
            "/../README.md",
            "/static/../PLAN.md",
            "/static/../../AGENTS.md",
            "/config.local.json",
        ]
        for bad in blocked:
            self.assertIsNone(resolve_static_path(APP_ROOT, bad), f"Should block {bad}")

    def test_parsers(self) -> None:
        self.assertEqual(parse_modes("plane,bus"), ["plane", "bus"])
        self.assertEqual(parse_modes("all"), ["plane", "bus", "train"])
        self.assertEqual(parse_modes("invalid,plane,plane"), ["plane"])
        self.assertEqual(parse_bbox("50.0,-6.0,58.5,2.0"), (50.0, -6.0, 58.5, 2.0))
        with self.assertRaises(ValueError):
            parse_bbox("60.0,-2.0,50.0,2.0")
        with self.assertRaises(ValueError):
            parse_bbox("not-a-bbox")


class TileCacheTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = TEST_TMP / self._testMethodName
        if self.tmp_dir.exists():
            shutil.rmtree(self.tmp_dir)
        self.tmp_dir.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        if self.tmp_dir.exists():
            shutil.rmtree(self.tmp_dir)
        if TEST_TMP.exists() and not any(TEST_TMP.iterdir()):
            TEST_TMP.rmdir()

    def test_invalid_coordinates_rejected(self) -> None:
        proxy = TileCacheProxy(self.tmp_dir, offline_only=True)
        for bad in ((-1, 0, 0), (19, 0, 0), (6, 64, 0), (6, 0, -1), (0, 1, 0)):
            with self.assertRaises(TileValidationError):
                proxy.get_tile(*bad)

    def test_miss_caches_then_hits_without_refetching(self) -> None:
        calls: list[str] = []

        def fake_fetch(url: str, ua: str, timeout: float) -> bytes:
            calls.append(url)
            self.assertIn("Seclusa", ua)
            return FAKE_PNG

        proxy = TileCacheProxy(self.tmp_dir, fetcher=fake_fetch)
        data1, status1 = proxy.get_tile(6, 31, 20, now=1000.0)
        self.assertEqual(status1, "miss")
        self.assertEqual(data1, FAKE_PNG)
        self.assertEqual(len(calls), 1)

        data2, status2 = proxy.get_tile(6, 31, 20, now=1010.0)
        self.assertEqual(status2, "hit")
        self.assertEqual(data2, FAKE_PNG)
        self.assertEqual(len(calls), 1)

    def test_offline_uses_cached_and_returns_unavailable_on_uncached(self) -> None:
        proxy_online = TileCacheProxy(self.tmp_dir, fetcher=lambda u, ua, t: FAKE_PNG)
        proxy_online.get_tile(6, 31, 20, now=1000.0)

        proxy_offline = TileCacheProxy(self.tmp_dir, offline_only=True)
        data, status = proxy_offline.get_tile(6, 31, 20, now=1005.0)
        self.assertEqual(data, FAKE_PNG)
        self.assertIn(status, ("hit", "stale"))

        missing, miss_status = proxy_offline.get_tile(6, 30, 20, now=1005.0)
        self.assertIsNone(missing)
        self.assertEqual(miss_status, "unavailable")

    def test_stale_fallback_when_upstream_fails(self) -> None:
        proxy_seed = TileCacheProxy(self.tmp_dir, ttl_seconds=60, fetcher=lambda u, ua, t: FAKE_PNG)
        proxy_seed.get_tile(6, 31, 20, now=1000.0)

        def fail_fetch(url: str, ua: str, timeout: float) -> bytes:
            raise urllib.error.URLError("offline")

        proxy_fail = TileCacheProxy(self.tmp_dir, ttl_seconds=60, fetcher=fail_fetch)
        # Far future forces TTL expiration, then upstream fails -> stale fallback.
        data, status = proxy_fail.get_tile(6, 31, 20, now=9_999_999_999.0)
        self.assertEqual(data, FAKE_PNG)
        self.assertEqual(status, "stale")


class LocalServerHTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tile_dir = TEST_TMP / "http-server-tiles"
        if cls.tile_dir.exists():
            shutil.rmtree(cls.tile_dir)
        cls.tile_dir.mkdir(parents=True, exist_ok=True)
        cls.tile_fetches = 0

        def fake_fetch(url: str, ua: str, timeout: float) -> bytes:
            cls.tile_fetches += 1
            return FAKE_PNG

        tile_proxy = TileCacheProxy(cls.tile_dir, fetcher=fake_fetch)
        cls.server = create_server(
            "127.0.0.1",
            0,
            app_root=APP_ROOT,
            tile_proxy=tile_proxy,
            provider=DemoProvider(),
        )
        cls.server.quiet = True  # type: ignore[attr-defined]
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=3)
        if cls.tile_dir.exists():
            shutil.rmtree(cls.tile_dir)

    def _get(self, path: str) -> tuple[int, dict[str, str], bytes]:
        url = f"http://127.0.0.1:{self.port}{path}"
        try:
            with urllib.request.urlopen(url, timeout=5) as resp:
                return (resp.status, dict(resp.headers.items()), resp.read())
        except urllib.error.HTTPError as err:
            with err:
                return (err.code, dict(err.headers.items()), err.read())

    def test_security_headers_on_index(self) -> None:
        status, headers, body = self._get("/")
        self.assertEqual(status, 200)
        self.assertIn(b"Seclusa Transport", body)
        csp = headers.get("Content-Security-Policy", "")
        self.assertIn("connect-src 'self'", csp)
        self.assertIn("img-src 'self' data:", csp)
        self.assertIn("frame-ancestors 'none'", csp)
        self.assertIn("geolocation=(self)", headers.get("Permissions-Policy", ""))
        self.assertEqual(headers.get("Referrer-Policy"), "no-referrer")
        self.assertEqual(headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(headers.get("Cross-Origin-Opener-Policy"), "same-origin")
        self.assertEqual(headers.get("X-Frame-Options"), "DENY")

        lic_status, lic_headers, lic_body = self._get("/LICENSE.txt")
        self.assertEqual(lic_status, 200)
        self.assertIn("text/plain", lic_headers.get("Content-Type", ""))
        self.assertIn(b"GNU GENERAL PUBLIC LICENSE", lic_body)

        man_status, man_headers, man_body = self._get("/manifest.json")
        self.assertEqual(man_status, 200)
        self.assertIn("application/manifest+json", man_headers.get("Content-Type", ""))
        self.assertIn(b"Seclusa Transport", man_body)

        ico_status, ico_headers, ico_body = self._get("/static/icons/apple-touch-icon.png")
        self.assertEqual(ico_status, 200)
        self.assertEqual(ico_headers.get("Content-Type"), "image/png")
        self.assertTrue(ico_body.startswith(b"\x89PNG\r\n\x1a\n"))

        fav_status, fav_headers, fav_body = self._get("/favicon.ico")
        self.assertEqual(fav_status, 200)
        self.assertEqual(fav_headers.get("Content-Type"), "image/x-icon")
        self.assertTrue(fav_body.startswith(b"\x00\x00\x01\x00"))

        # DNS-rebinding guard: non-loopback Host is rejected with 403
        bad_req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/api/health",
            headers={"Host": "evil.example"},
        )
        with self.assertRaises(urllib.error.HTTPError) as bad_ctx:
            urllib.request.urlopen(bad_req, timeout=5)
        self.assertEqual(bad_ctx.exception.code, 403)
        bad_ctx.exception.close()

        self.server.api_limiter = ApiRateLimiter(2, 60.0)
        try:
            self.assertEqual(self._get("/api/search?q=a&modes=plane")[0], 200)
            self.assertEqual(self._get("/api/search?q=b&modes=plane")[0], 200)
            limited_status, limited_headers, _ = self._get("/api/search?q=c&modes=plane")
            self.assertEqual(limited_status, 429)
            self.assertEqual(limited_headers.get("Retry-After"), "1")
        finally:
            self.server.api_limiter = ApiRateLimiter(120, 10.0)

    def test_health_and_idle_vehicles(self) -> None:
        status, _, body = self._get("/api/health")
        self.assertEqual(status, 200)
        health = json.loads(body.decode("utf-8"))
        self.assertTrue(health["ok"])
        self.assertEqual(health["bind"], "127.0.0.1")
        self.assertTrue(health["provider"]["standIn"])

        status, _, body = self._get("/api/vehicles")
        self.assertEqual(status, 200)
        idle = json.loads(body.decode("utf-8"))
        self.assertEqual(idle["vehicles"], [])

    def test_vehicles_mode_and_bbox_filtering(self) -> None:
        status, headers, body = self._get("/api/vehicles?modes=plane")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        data = json.loads(body.decode("utf-8"))
        self.assertGreater(len(data["vehicles"]), 0)
        for v in data["vehicles"]:
            self.assertEqual(v["type"], "plane")
            self.assertTrue(v["isStandIn"])
            self.assertIn("Stand-in", v["source"])

        status, _, body = self._get("/api/vehicles?modes=all&bbox=51.3,-0.3,51.7,0.1")
        self.assertEqual(status, 200)
        london = json.loads(body.decode("utf-8"))
        for v in london["vehicles"]:
            self.assertGreaterEqual(v["lat"], 51.3)
            self.assertLessEqual(v["lat"], 51.7)

        status, _, _ = self._get("/api/vehicles?modes=bus&bbox=bad")
        self.assertEqual(status, 400)

    def test_search_endpoint_finds_standin_vehicle(self) -> None:
        status, _, body = self._get("/api/search?q=BAW1442&modes=plane,bus,train")
        self.assertEqual(status, 200)
        data = json.loads(body.decode("utf-8"))
        ids = [v["id"] for v in data["vehicles"]]
        self.assertIn("plane-baw1442", ids)

    def test_tile_proxy_caches_and_rejects_bad_coords(self) -> None:
        status1, h1, b1 = self._get("/tiles/6/31/20.png")
        self.assertEqual(status1, 200)
        self.assertEqual(h1.get("X-Tile-Cache"), "miss")
        self.assertEqual(b1, FAKE_PNG)

        status2, h2, b2 = self._get("/tiles/6/31/20.png")
        self.assertEqual(status2, 200)
        self.assertEqual(h2.get("X-Tile-Cache"), "hit")
        self.assertEqual(b2, FAKE_PNG)

        status_bad, _, _ = self._get("/tiles/6/999/20.png")
        self.assertEqual(status_bad, 400)

        status_hidden, _, _ = self._get("/proxy/server.py")
        self.assertEqual(status_hidden, 404)


class LiveProviderParserTests(unittest.TestCase):
    def _make_bods_zip(self, xml_body: str) -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("siri.xml", xml_body.encode("utf-8"))
        return buf.getvalue()

    def test_bods_parses_active_bus_and_drops_stale_bus(self) -> None:
        xml = """<?xml version="1.0" encoding="utf-8"?>
        <Siri xmlns="http://www.siri.org.uk/siri">
          <ServiceDelivery>
            <VehicleMonitoringDelivery>
              <VehicleActivity>
                <RecordedAtTime>2026-11-23T21:25:00+00:00</RecordedAtTime>
                <ItemIdentifier>fresh-1</ItemIdentifier>
                <MonitoredVehicleJourney>
                  <PublishedLineName>38</PublishedLineName>
                  <DirectionRef>outbound</DirectionRef>
                  <OperatorRef>TFLO</OperatorRef>
                  <OriginName>Clapton_Pond</OriginName>
                  <DestinationName>Victoria_Station</DestinationName>
                  <VehicleLocation>
                    <Longitude>-0.1278</Longitude>
                    <Latitude>51.5074</Latitude>
                  </VehicleLocation>
                  <Bearing>215</Bearing>
                  <VehicleRef>LTZ1428</VehicleRef>
                </MonitoredVehicleJourney>
              </VehicleActivity>
              <VehicleActivity>
                <RecordedAtTime>2026-11-23T17:00:00+00:00</RecordedAtTime>
                <ItemIdentifier>stale-1</ItemIdentifier>
                <MonitoredVehicleJourney>
                  <PublishedLineName>99</PublishedLineName>
                  <OperatorRef>OLD</OperatorRef>
                  <VehicleLocation>
                    <Longitude>-0.1200</Longitude>
                    <Latitude>51.5100</Latitude>
                  </VehicleLocation>
                </MonitoredVehicleJourney>
              </VehicleActivity>
            </VehicleMonitoringDelivery>
          </ServiceDelivery>
        </Siri>"""
        zbytes = self._make_bods_zip(xml)
        # 2026-11-23T21:30:00Z
        now_ts = 1795469400.0
        buses = parse_siri_vm_zip(zbytes, now=now_ts, max_age_seconds=900)
        self.assertEqual(len(buses), 1)
        b = buses[0]
        self.assertEqual(b["type"], "bus")
        self.assertEqual(b["label"], "38")
        self.assertEqual(b["fields"]["destination"], "Victoria Station")
        self.assertEqual(b["fields"]["origin"], "Clapton Pond")
        self.assertEqual(b["heading"], 215.0)
        self.assertFalse(b["isStandIn"])
        self.assertIn("OGL v3.0", b["source"])

        calls = 0

        def fake_fetch(url: str, ua: str, timeout: float) -> bytes:
            nonlocal calls
            calls += 1
            return zbytes

        prov = BodsProvider(cache_ttl_seconds=35, fetcher=fake_fetch)
        res1 = prov.fetch_vehicles(["bus"], bbox=(51.0, -1.0, 52.0, 1.0), now=now_ts)
        res2 = prov.fetch_vehicles(["bus"], bbox=(51.0, -1.0, 52.0, 1.0), now=now_ts + 10)
        self.assertEqual(len(res1["vehicles"]), 1)
        self.assertEqual(len(res2["vehicles"]), 1)
        self.assertEqual(calls, 1)

    def test_railinfo_parses_trains_with_estimate_notice(self) -> None:
        sample = {
            "generated_at": "2026-11-23T21:28:25+00:00",
            "count": 2,
            "trains": [
                {
                    "id": "202611236700195",
                    "lat": 53.49306,
                    "lon": -1.08613,
                    "status": "delayed",
                    "delay_min": 4,
                    "origin": "London Kings Cross",
                    "destination": "Bradford Interchange",
                    "operator": "Grand Central",
                    "last": {"crs": None, "name": "Loversall Carr Jn", "time": "21:27", "stop": False},
                    "next": {"crs": "DON", "name": "Doncaster", "est": "21:32", "stop": True},
                    "link_crs": "KGX",
                    "link_dep": "2000",
                }
            ],
        }
        trains = parse_railinfo_payload(sample)
        self.assertEqual(len(trains), 1)
        t = trains[0]
        self.assertEqual(t["type"], "train")
        self.assertEqual(t["positionType"], "estimate")
        self.assertIn("not GPS", t["positionNote"])
        self.assertFalse(t["isStandIn"])
        self.assertEqual(t["fields"]["status"], "4 min late")
        self.assertIn("Doncaster (DON, est 21:32)", t["fields"]["nextTimingPoint"])

        calls = 0

        def fake_fetch(url: str, ua: str, timeout: float) -> dict:
            nonlocal calls
            calls += 1
            return sample

        prov = RailInfoProvider(cache_ttl_seconds=30, fetcher=fake_fetch)
        r1 = prov.fetch_vehicles(["train"], bbox=(53.0, -2.0, 54.0, 0.0), now=1000.0)
        r2 = prov.fetch_vehicles(["train"], bbox=(53.0, -2.0, 54.0, 0.0), now=1010.0)
        self.assertEqual(len(r1["vehicles"]), 1)
        self.assertEqual(len(r2["vehicles"]), 1)
        self.assertEqual(calls, 1)

    def test_composite_routes_modes_and_bounds_large_snapshots(self) -> None:
        zbuf = io.BytesIO()
        items = []
        for i in range(12):
            items.append(
                f"""<VehicleActivity>
                  <RecordedAtTime>2026-11-23T21:25:00+00:00</RecordedAtTime>
                  <ItemIdentifier>id-{i}</ItemIdentifier>
                  <MonitoredVehicleJourney>
                    <PublishedLineName>{i}</PublishedLineName>
                    <OperatorRef>OP</OperatorRef>
                    <VehicleRef>V{i}</VehicleRef>
                    <VehicleLocation>
                      <Longitude>{-0.15 + i * 0.01:.4f}</Longitude>
                      <Latitude>{51.50 + i * 0.005:.4f}</Latitude>
                    </VehicleLocation>
                  </MonitoredVehicleJourney>
                </VehicleActivity>"""
            )
        xml = f'<Siri xmlns="http://www.siri.org.uk/siri">{"".join(items)}</Siri>'
        with zipfile.ZipFile(zbuf, "w") as zf:
            zf.writestr("siri.xml", xml.encode("utf-8"))
        bods = BodsProvider(fetcher=lambda u, ua, t: zbuf.getvalue())
        comp = CompositeProvider({"plane": DemoProvider(), "bus": bods}, max_per_mode=5)
        res = comp.fetch_vehicles(["bus"], bbox=(51.0, -1.0, 52.0, 1.0), now=1795469400.0)
        self.assertEqual(len(res["vehicles"]), 5)
        self.assertTrue(res["meta"]["truncated"])
        self.assertEqual(res["meta"]["totalInBbox"], 12)
        self.assertIsInstance(res["fetchedAt"], str)

    def test_composite_omits_fetched_at_when_every_feed_fails(self) -> None:
        class DownProvider(VehicleProvider):
            name = "down"
            live = True
            is_stand_in = False

            def fetch_vehicles(self, modes, bbox=None, now=None):
                raise RuntimeError("upstream down")

        comp = CompositeProvider({"plane": DownProvider()})
        res = comp.fetch_vehicles(["plane"], bbox=(51.0, -1.0, 52.0, 1.0), now=1000.0)
        self.assertIsNone(res["fetchedAt"])
        self.assertEqual(res["vehicles"], [])
        self.assertIn("upstream down", res["sources"]["plane"]["error"])

    def test_circle_from_bbox_follows_viewport(self) -> None:
        from proxy.providers.adsb import circle_from_bbox

        lat, lon, dist = circle_from_bbox((48.8, 2.2, 48.95, 2.45))
        self.assertAlmostEqual(lat, 48.875, places=3)
        self.assertAlmostEqual(lon, 2.325, places=3)
        self.assertGreaterEqual(dist, 30)
        self.assertLessEqual(dist, 250)
        # No bbox → UK fallback
        flat, flon, fdist = circle_from_bbox(None)
        self.assertEqual((flat, flon, fdist), (54.0, -2.2, 250))

    def test_readsb_parses_adsb_lol_and_local_aircraft_json(self) -> None:
        self.assertEqual(
            infer_adsb_source_name("https://api.adsb.lol/v2/point/{lat}/{lon}/{dist}"),
            "adsb.lol (ODbL 1.0)",
        )
        self.assertEqual(
            infer_adsb_source_name("https://opendata.adsb.fi/api/v3/lat/{lat}/lon/{lon}/dist/{dist}"),
            "adsb.fi (personal use)",
        )
        self.assertEqual(
            infer_adsb_source_name("http://127.0.0.1:8080/data/aircraft.json"),
            "Local readsb receiver (on-device)",
        )

        # ADSBx-v2 ("ac") payload with both airborne and "ground" aircraft
        payload_lol = {
            "now": 1795469400000,
            "ac": [
                {
                    "hex": "40815b",
                    "flight": "EZY61XQ ",
                    "r": "G-UZED",
                    "t": "A20N",
                    "alt_baro": 39000,
                    "gs": 479.1,
                    "track": 22.07,
                    "baro_rate": -512,
                    "squawk": "7757",
                    "lat": 51.8898,
                    "lon": -1.5370,
                },
                {
                    "hex": "4009c8",
                    "flight": "BAW1442 ",
                    "r": "G-EUUU",
                    "t": "A320",
                    "alt_baro": "ground",
                    "gs": 14.0,
                    "track": 90.0,
                    "lat": 51.4700,
                    "lon": -0.4543,
                },
            ],
        }
        planes = parse_readsb_payload(payload_lol, source_name="adsb.lol (ODbL 1.0)")
        self.assertEqual(len(planes), 2)
        self.assertEqual(planes[0]["label"], "EZY61XQ")
        self.assertEqual(planes[0]["fields"]["altitudeFt"], 39000)
        self.assertEqual(planes[0]["fields"]["squawk"], "7757")
        self.assertEqual(planes[1]["fields"]["altitudeFt"], "ground")

        # Local readsb ("aircraft") payload without placeholders
        payload_local = {
            "now": 1795469400.5,
            "aircraft": [
                {"hex": "4ca811", "flight": "RYR661", "lat": 53.35, "lon": -2.27, "alt_baro": 18000}
            ],
        }
        calls = 0

        def fake_fetch(url: str, ua: str, timeout: float) -> dict:
            nonlocal calls
            calls += 1
            self.assertEqual(url, "http://127.0.0.1:8080/data/aircraft.json")
            return payload_local

        local_prov = ReadsbProvider(
            url_template="http://127.0.0.1:8080/data/aircraft.json",
            cache_ttl_seconds=35,
            fetcher=fake_fetch,
        )
        r1 = local_prov.fetch_vehicles(["plane"], bbox=(53.0, -3.0, 54.0, -1.0), now=1000.0)
        r2 = local_prov.fetch_vehicles(["plane"], bbox=(53.0, -3.0, 54.0, -1.0), now=1010.0)
        self.assertEqual(len(r1["vehicles"]), 1)
        self.assertEqual(len(r2["vehicles"]), 1)
        self.assertEqual(r1["sources"]["plane"]["name"], "Local readsb receiver (on-device)")
        self.assertEqual(calls, 1)

        # Empty snapshot still respects TTL instead of hammering upstream
        empty_calls = 0

        def fake_empty(url: str, ua: str, timeout: float) -> dict:
            nonlocal empty_calls
            empty_calls += 1
            return {"now": 1795469400.5, "aircraft": []}

        empty_prov = ReadsbProvider(
            url_template="http://127.0.0.1:8080/data/aircraft.json",
            cache_ttl_seconds=35,
            fetcher=fake_empty,
        )
        empty_prov.fetch_vehicles(["plane"], bbox=(53.0, -3.0, 54.0, -1.0), now=2000.0)
        empty_prov.fetch_vehicles(["plane"], bbox=(53.0, -3.0, 54.0, -1.0), now=2010.0)
        self.assertEqual(empty_calls, 1)

        # Remote circle URL follows the viewport centre (worldwide), not a fixed UK point.
        remote_urls: list[str] = []

        def fake_remote(url: str, ua: str, timeout: float) -> dict:
            remote_urls.append(url)
            return {"now": 1795469400000, "ac": []}

        remote_prov = ReadsbProvider(
            url_template="https://api.adsb.lol/v2/point/{lat}/{lon}/{dist}",
            cache_ttl_seconds=35,
            fetcher=fake_remote,
        )
        remote_prov.fetch_vehicles(["plane"], bbox=(40.7, -74.05, 40.85, -73.9), now=3000.0)
        self.assertEqual(len(remote_urls), 1)
        self.assertIn("/40.775/-73.975/", remote_urls[0])
        self.assertIn("map centre", remote_prov.fetch_vehicles(["plane"], bbox=(40.7, -74.05, 40.85, -73.9), now=3010.0)["sources"]["plane"]["coverage"])


class BoardNormalizerTests(unittest.TestCase):
    def test_station_and_board_normalizers(self) -> None:
        from proxy.boards import (
            bound_stop_name,
            normalize_board,
            normalize_bus_stops,
            normalize_bus_times,
            normalize_stations,
            validate_crs,
        )

        self.assertEqual(validate_crs("uck"), "UCK")
        with self.assertRaises(ValueError):
            validate_crs("12")
        stations = normalize_stations([{"crs": "UCK", "description": "Uckfield"}])
        self.assertEqual(stations[0]["name"], "Uckfield")
        board = normalize_board(
            {
                "crs": "UCK",
                "name": "Uckfield",
                "departures": [
                    {
                        "public_dep": "1233",
                        "destination": "London Bridge",
                        "live_platform": "1",
                        "variation_status": "ON_TIME",
                        "variation_min": 0,
                        "cancelled": False,
                        "live_train_id": "T1",
                    }
                ],
            },
            kind="departures",
        )
        self.assertEqual(board["rows"][0]["time"], "12:33")
        self.assertEqual(board["rows"][0]["platform"], "1")
        self.assertEqual(bound_stop_name("  Stop A  "), "Stop A")
        with self.assertRaises(ValueError):
            bound_stop_name("x" * 121)
        stops = normalize_bus_stops(
            {
                "features": [
                    {
                        "geometry": {"coordinates": [-0.1, 51.0]},
                        "properties": {"name": "Stop A", "url": "/stops/1400XX1", "services": ["31"]},
                    }
                ]
            }
        )
        self.assertEqual(stops[0]["atco"], "1400XX1")
        times = normalize_bus_times(
            {
                "times": [
                    {
                        "id": 1,
                        "service": {"line_name": "31", "operators": [{"name": "Compass"}]},
                        "destination": {"name": "Town"},
                        "aimed_departure_time": "2026-12-10T12:45:00Z",
                    }
                ]
            },
            atco="1400XX1",
            stop_name="Stop A",
        )
        self.assertEqual(times["rows"][0]["line"], "31")
        self.assertEqual(times["rows"][0]["time"], "12:45")


class BusTripTests(unittest.TestCase):
    def test_trip_id_validation_and_normalizer_drops_tracks(self) -> None:
        from proxy.boards import fetch_bus_trip, normalize_bus_trip, validate_trip_id

        self.assertEqual(validate_trip_id(" 628432471 "), "628432471")
        for bad in ("", "12ab", "../1", "1" * 13, "1/2"):
            with self.assertRaises(ValueError):
                validate_trip_id(bad)
        raw = {
            "id": 7,
            "headsign": "Leicester",
            "times": [
                {
                    "stop": {"atco_code": "1800SHIC0G1", "name": "Shudehill", "location": [1, 2]},
                    "aimed_departure_time": "21:30",
                    "expected_departure_time": "22:00",
                    "track": [[1, 2], [3, 4]],
                },
                "junk",
            ],
        }
        trip = normalize_bus_trip(raw)
        self.assertEqual(trip["headsign"], "Leicester")
        self.assertEqual(len(trip["times"]), 1)
        row = trip["times"][0]
        self.assertEqual(row["name"], "Shudehill")
        self.assertEqual(row["expected_departure_time"], "22:00")
        self.assertIsNone(row["aimed_arrival_time"])
        self.assertNotIn("track", row)
        calls: list[str] = []

        def fake(url: str, ua: str, timeout: float) -> bytes:
            calls.append(url)
            return json.dumps(raw).encode()

        first = fetch_bus_trip("9990001", fetcher=fake)
        second = fetch_bus_trip("9990001", fetcher=fake)
        self.assertEqual(first, second)
        self.assertEqual(calls, ["https://bustimes.org/api/trips/9990001/"])


class PathsNormalizerTests(unittest.TestCase):
    def test_overpass_paths_and_bbox_gate(self) -> None:
        from proxy.paths import normalize_overpass, validate_paths_bbox

        with self.assertRaises(ValueError):
            validate_paths_bbox(50.0, 0.0, 51.5, 1.5)
        south, west, north, east = validate_paths_bbox(50.95, 0.08, 51.00, 0.12)
        self.assertAlmostEqual(south, 50.95)
        features = normalize_overpass(
            {
                "elements": [
                    {
                        "type": "way",
                        "id": 1,
                        "tags": {"designation": "public_bridleway", "name": "Lane"},
                        "geometry": [{"lat": 50.97, "lon": 0.09}, {"lat": 50.98, "lon": 0.10}],
                    },
                    {
                        "type": "way",
                        "id": 2,
                        "tags": {"highway": "cycleway"},
                        "geometry": [{"lat": 50.97, "lon": 0.091}, {"lat": 50.971, "lon": 0.092}],
                    },
                    {
                        "type": "way",
                        "id": 4,
                        "tags": {"highway": "footway"},
                        "geometry": [{"lat": 50.972, "lon": 0.093}, {"lat": 50.973, "lon": 0.094}],
                    },
                    {
                        "type": "relation",
                        "id": 9,
                        "tags": {"type": "route", "route": "bicycle", "network": "icn", "ref": "EV1"},
                        "members": [
                            {
                                "type": "way",
                                "ref": 3,
                                "geometry": [{"lat": 50.96, "lon": 0.09}, {"lat": 50.961, "lon": 0.091}],
                            }
                        ],
                    },
                ]
            }
        )
        kinds = {f["kind"] for f in features}
        self.assertIn("bridleway", kinds)
        self.assertIn("cycleway", kinds)
        self.assertIn("footpath", kinds)
        self.assertIn("cycle_route", kinds)
        self.assertEqual(
            next(f for f in features if f["kind"] == "cycle_route")["network"],
            "icn",
        )

    def test_cycle_route_joins_way_geometry(self) -> None:
        from proxy.paths import normalize_overpass

        features = normalize_overpass(
            {
                "elements": [
                    {
                        "type": "way",
                        "id": 3,
                        "tags": {"highway": "residential"},
                        "geometry": [{"lat": 50.96, "lon": 0.09}, {"lat": 50.961, "lon": 0.091}],
                    },
                    {
                        "type": "relation",
                        "id": 9,
                        "tags": {"type": "route", "route": "bicycle", "network": "ncn", "ref": "21"},
                        "members": [{"type": "way", "ref": 3}],
                    },
                ]
            }
        )
        self.assertEqual(len(features), 1)
        self.assertEqual(features[0]["kind"], "cycle_route")
        self.assertEqual(features[0]["network"], "ncn")

    def test_paths_fall_back_when_cycle_query_has_no_elements(self) -> None:
        import json

        from proxy.paths import fetch_paths

        def fetcher(base, user_agent, timeout, body):
            del base, user_agent, timeout
            if b"relation%5B" not in body and b"relation[" not in body:
                return b'{"remark":"runtime error"}'
            return json.dumps(
                {
                    "elements": [
                        {
                            "type": "way",
                            "id": 7,
                            "tags": {"designation": "public_footpath"},
                            "geometry": [
                                {"lat": 50.91, "lon": 0.02},
                                {"lat": 50.92, "lon": 0.03},
                            ],
                        }
                    ]
                }
            ).encode("utf-8")

        result = fetch_paths(50.90, 0.01, 50.93, 0.04, timeout=5, fetcher=fetcher)
        self.assertEqual(result["features"][0]["kind"], "footpath")

    def test_paths_keep_footpaths_and_add_cycle_routes(self) -> None:
        import json

        from proxy.paths import fetch_paths

        def fetcher(base, user_agent, timeout, body):
            del base, user_agent, timeout
            query = body.decode("utf-8")
            if "relation" not in query:
                return json.dumps(
                    {
                        "elements": [
                            {
                                "type": "way",
                                "id": 1,
                                "tags": {"designation": "public_footpath"},
                                "geometry": [
                                    {"lat": 50.91, "lon": 0.02},
                                    {"lat": 50.92, "lon": 0.03},
                                ],
                            }
                        ]
                    }
                ).encode("utf-8")
            return json.dumps(
                {
                    "elements": [
                        {
                            "type": "relation",
                            "id": 9,
                            "tags": {"type": "route", "route": "bicycle", "network": "ncn", "ref": "21"},
                            "members": [
                                {
                                    "type": "way",
                                    "ref": 3,
                                    "geometry": [
                                        {"lat": 50.91, "lon": 0.02},
                                        {"lat": 50.915, "lon": 0.025},
                                    ],
                                }
                            ],
                        }
                    ]
                }
            ).encode("utf-8")

        result = fetch_paths(51.10, 0.11, 51.13, 0.14, timeout=5, fetcher=fetcher)
        kinds = {f["kind"] for f in result["features"]}
        self.assertIn("footpath", kinds)
        self.assertIn("cycle_route", kinds)


class PlacesNormalizerTests(unittest.TestCase):
    def test_overpass_places_and_bbox_gate(self) -> None:
        from proxy.places import normalize_overpass_places, validate_places_bbox

        with self.assertRaises(ValueError):
            validate_places_bbox(50.0, 0.0, 51.5, 1.5)
        south, west, north, east = validate_places_bbox(50.95, 0.08, 51.00, 0.12)
        self.assertAlmostEqual(south, 50.95)
        features = normalize_overpass_places(
            {
                "elements": [
                    {
                        "type": "node",
                        "id": 1,
                        "lat": 50.97,
                        "lon": 0.09,
                        "tags": {"amenity": "pub", "name": "Red Lion", "phone": "+44"},
                    },
                    {
                        "type": "way",
                        "id": 2,
                        "center": {"lat": 50.971, "lon": 0.091},
                        "tags": {"tourism": "museum", "name": "Local Museum"},
                    },
                    {
                        "type": "node",
                        "id": 3,
                        "lat": 50.972,
                        "lon": 0.092,
                        "tags": {"amenity": "restaurant"},
                    },
                ]
            }
        )
        kinds = {f["kind"] for f in features}
        self.assertIn("pub", kinds)
        self.assertIn("museum", kinds)
        self.assertEqual(len(features), 2)
        self.assertEqual(next(f for f in features if f["kind"] == "pub")["phone"], "+44")


class GeocodeNormalizerTests(unittest.TestCase):
    def test_nominatim_and_photon_normalizers(self) -> None:
        from proxy.geocode import normalize_nominatim, normalize_photon

        nom = normalize_nominatim(
            [
                {
                    "display_name": "Uckfield, East Sussex, England",
                    "lat": "50.9681",
                    "lon": "0.0963",
                    "osm_type": "relation",
                    "osm_id": 1,
                    "type": "town",
                }
            ]
        )
        self.assertEqual(nom[0]["zoom"], 11)
        self.assertIn("Uckfield", nom[0]["label"])

        pho = normalize_photon(
            {
                "features": [
                    {
                        "geometry": {"type": "Point", "coordinates": [0.0963, 50.9681]},
                        "properties": {
                            "name": "Uckfield",
                            "state": "England",
                            "country": "United Kingdom",
                            "type": "city",
                            "osm_id": 2,
                        },
                    }
                ]
            }
        )
        self.assertTrue(pho[0]["label"].startswith("Uckfield"))


class UpstreamRedirectTests(unittest.TestCase):
    def test_redirect_must_stay_on_the_same_host(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from proxy.upstream import UpstreamError, read_url

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path == "/jump":
                    self.send_response(302)
                    self.send_header("Location", f"http://127.0.0.1:{self.server.server_address[1]}/ok")
                    self.end_headers()
                    return
                if self.path == "/to-localhost":
                    self.send_response(302)
                    self.send_header(
                        "Location",
                        f"http://localhost:{self.server.server_address[1]}/ok",
                    )
                    self.end_headers()
                    return
                if self.path == "/away":
                    self.send_response(302)
                    self.send_header("Location", "https://evil.example/steal")
                    self.end_headers()
                    return
                body = b"ok-tile"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, fmt: str, *args) -> None:
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        try:
            data = read_url(
                f"http://127.0.0.1:{port}/jump",
                headers={"User-Agent": "test"},
                timeout=5,
                max_bytes=1000,
            )
            self.assertEqual(data, b"ok-tile")
            with self.assertRaises(UpstreamError):
                read_url(
                    f"http://127.0.0.1:{port}/away",
                    headers={"User-Agent": "test"},
                    timeout=5,
                    max_bytes=1000,
                )
            # Sibling hostname (127.0.0.1 → localhost) needs an explicit allow-list.
            with self.assertRaises(UpstreamError):
                read_url(
                    f"http://127.0.0.1:{port}/to-localhost",
                    headers={"User-Agent": "test"},
                    timeout=5,
                    max_bytes=1000,
                )
            data = read_url(
                f"http://127.0.0.1:{port}/to-localhost",
                headers={"User-Agent": "test"},
                timeout=5,
                max_bytes=1000,
                allowed_redirect_hosts={"localhost"},
            )
            self.assertEqual(data, b"ok-tile")
        finally:
            server.shutdown()
            server.server_close()


class CycleRouteQueryTests(unittest.TestCase):
    def test_cycle_routes_ask_for_member_geometry(self) -> None:
        from proxy.paths import _cycle_routes_query, _overpass_query

        for query in (_cycle_routes_query(51.5, -0.14, 51.52, -0.1), _overpass_query(51.5, -0.14, 51.52, -0.1)):
            # "out tags" would return relations with no members, so no route could ever be drawn.
            self.assertNotIn("out tags", query)
            self.assertIn("out geom(51.50000,-0.14000,51.52000,-0.10000);", query)


if __name__ == "__main__":
    unittest.main()
