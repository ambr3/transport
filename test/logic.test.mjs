/* Tests for the pure logic and static invariants in the Public Transport PWA.
   Zero dependencies: run with `node --test test/`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");
const jsDir = join(appRoot, "static", "js");

function load(file, extra = {}) {
  const source = readFileSync(join(jsDir, file), "utf8");
  const win = { ...extra };
  new Function("window", source)(win);
  return win;
}

/* ------------------------------------------------------------------ theme */

const { Theme } = load("theme.js", {
  Store: { getTheme: () => "system", setTheme: () => {} },
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  document: {
    documentElement: { getAttribute: () => null, setAttribute() {} },
    querySelectorAll: () => [],
  },
});

test("explicit theme modes resolve to themselves", () => {
  assert.equal(Theme.resolve("light"), "light");
  assert.equal(Theme.resolve("dark"), "dark");
});

test("system theme follows the OS preference", () => {
  assert.equal(Theme.resolve("system"), "dark");
});

/* ------------------------------------------------------------------ store */

test("store falls back cleanly when localStorage is blocked", () => {
  const { Store } = load("store.js", { localStorage: null });
  Store.setRecents([{ id: "a", label: "London", usedAt: 1000 }]);
  assert.equal(Store.getRecents().length, 1);
  assert.deepEqual(Store.getRecents()[0].label, "London");
});

test("corrupt JSON is dropped instead of crashing", () => {
  const storage = {
    _v: {},
    getItem(k) { return k in this._v ? this._v[k] : null; },
    setItem(k, v) { this._v[k] = String(v); },
    removeItem(k) { delete this._v[k]; },
  };
  const { Store } = load("store.js", { localStorage: storage });
  storage.setItem("seclusa.transport.recents", "[broken");
  assert.deepEqual(Store.getRecents(), []);
});

test("settings migrate once from legacy seclusa.settings without deleting it", () => {
  const storage = {
    _v: {
      "seclusa.settings": JSON.stringify({ theme: "dark", background: "blue", bgCustom: "#112233", otherApp: 1 }),
    },
    getItem(k) { return k in this._v ? this._v[k] : null; },
    setItem(k, v) { this._v[k] = String(v); },
    removeItem(k) { delete this._v[k]; },
  };
  const { Store } = load("store.js", { localStorage: storage });
  assert.deepEqual(Store.getSettings(), {
    theme: "dark",
    background: "blue",
    bgCustom: "#112233",
  });
  assert.ok(storage.getItem("seclusa.transport.settings"));
  assert.equal(JSON.parse(storage.getItem("seclusa.settings")).otherApp, 1);
});

test("clearAll removes only this app's keys and preserves foreign keys", async () => {
  const deletedCaches = [];
  const storage = {
    _v: {
      "seclusa.transport.data": "{}",
      "seclusa.transport.recents": "[]",
      "seclusa.transport.passphrase": "family-secret",
      "seclusa.transport.view": "{\"lat\":51.5,\"lon\":-0.12,\"zoom\":11}",
      "seclusa.transport.settings": "{}",
      "seclusa.settings": "{}",
      "somebody.elses.key": "keep me",
    },
    getItem(k) { return k in this._v ? this._v[k] : null; },
    setItem(k, v) { this._v[k] = String(v); },
    removeItem(k) { delete this._v[k]; },
  };
  const cacheMock = {
    keys: async () => ["seclusa-transport-v0.3.2", "seclusaweather-v0.9.18"],
    delete: async (k) => { deletedCaches.push(k); return true; },
  };
  const { Store } = load("store.js", { localStorage: storage, caches: cacheMock });
  assert.equal(Store.getPassphrase(), "family-secret");
  Store.setPassphrase("  next-pass  ");
  assert.equal(Store.getPassphrase(), "next-pass");
  Store.clearAll();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(storage.getItem("seclusa.transport.data"), null);
  assert.equal(storage.getItem("seclusa.transport.recents"), null);
  assert.equal(storage.getItem("seclusa.transport.passphrase"), null);
  assert.equal(storage.getItem("seclusa.transport.view"), null);
  assert.equal(storage.getItem("seclusa.transport.settings"), null);
  assert.equal(storage.getItem("seclusa.settings"), "{}");
  assert.equal(storage.getItem("somebody.elses.key"), "keep me");
  assert.deepEqual(deletedCaches, ["seclusa-transport-v0.3.2"]);
});

test("map view is remembered and junk is ignored", () => {
  const storage = {
    _v: {},
    getItem(k) { return k in this._v ? this._v[k] : null; },
    setItem(k, v) { this._v[k] = String(v); },
    removeItem(k) { delete this._v[k]; },
  };
  const { Store } = load("store.js", { localStorage: storage });
  assert.equal(Store.getMapView(), null);
  assert.deepEqual(Store.setMapView({ lat: 51.50741, lon: -0.127812, zoom: 11.2 }), {
    lat: 51.50741,
    lon: -0.12781,
    zoom: 11.2,
  });
  assert.deepEqual(Store.getMapView(), { lat: 51.50741, lon: -0.12781, zoom: 11.2 });
  storage.setItem("seclusa.transport.view", "{\"lat\":99,\"lon\":0,\"zoom\":6}");
  assert.equal(Store.getMapView(), null);
  assert.equal(storage.getItem("seclusa.transport.view"), null);
  assert.equal(Store.setMapView({ lat: 10, lon: 10, zoom: 2 }), null);
});

/* --------------------------------------------------------- config & feeds */

const { TransportConfig, TRANSPORT_CONFIG } = load("config.js");
const { TransportFeeds } = load("feeds.js");

test("runtime mode switches cleanly between loopback local proxy and GitHub Pages remote", () => {
  assert.equal(TransportConfig.detectRuntimeMode("127.0.0.1", {}), "local");
  assert.equal(TransportConfig.detectRuntimeMode("localhost", {}), "local");
  assert.equal(TransportConfig.detectRuntimeMode("::1", {}), "local");
  assert.equal(TransportConfig.detectRuntimeMode("127.0.0.1", { forceRemote: true }), "remote");
  assert.equal(TransportConfig.detectRuntimeMode("example.github.io", {}), "remote");

  assert.equal(
    TransportConfig.normalizeWorkerUrl("https://proxy.example.workers.dev/"),
    "https://proxy.example.workers.dev"
  );
  assert.equal(TransportConfig.normalizeWorkerUrl("http://insecure.example.com"), "");
  assert.equal(TransportConfig.normalizeWorkerUrl(""), "");
});

test("client-side feed parsers normalize adsb.lol, railinfo.uk, and bustimes.org payloads", () => {
  const planes = TransportFeeds.parseReadsbPayload({
    now: 1700000000000,
    ac: [
      {
        hex: "40093b",
        flight: "BAW1442 ",
        r: "G-EUUU",
        t: "A320",
        lat: 51.47,
        lon: -0.45,
        alt_baro: 12000,
        gs: 320.4,
        track: 270.12,
        baro_rate: 1500,
        squawk: "1234",
      },
      { hex: "bad", lat: 999, lon: 0 },
    ],
  });
  assert.equal(planes.length, 1);
  assert.equal(planes[0].id, "plane-40093b");
  assert.equal(planes[0].title, "BAW1442");
  assert.equal(planes[0].fields.altitudeFt, 12000);
  assert.equal(planes[0].fields.groundSpeedKt, 320);

  const trains = TransportFeeds.parseRailinfoPayload({
    generated_at: "2026-11-24T21:00:00Z",
    trains: [
      {
        id: "t1",
        lat: 51.53,
        lon: -0.12,
        origin: "London King's Cross",
        destination: "Edinburgh",
        operator: "LNER",
        link_crs: "KGX",
        link_dep: "1800",
        status: "delayed",
        delay_min: 4,
        last: { name: "Stevenage", crs: "SVG", time: "18:22" },
        next: { name: "Peterborough", crs: "PBO", est: "18:54" },
      },
    ],
  });
  assert.equal(trains.length, 1);
  assert.equal(trains[0].id, "train-t1");
  assert.equal(trains[0].positionType, "estimate");
  assert.equal(trains[0].fields.status, "4 min late");
  assert.equal(trains[0].fields.delayMinutes, 4);

  const nowMs = Date.parse("2026-11-24T21:10:00Z");
  const buses = TransportFeeds.parseBustimesPayload(
    [
      {
        id: 101,
        coordinates: [-0.1278, 51.5074],
        heading: 90,
        datetime: "2026-11-24T21:08:00Z",
        destination: "Victoria",
        service: { line_name: "38" },
        vehicle: { name: "Arriva London", reg: "LTZ1234" },
        delay: 180,
      },
      {
        id: 102,
        coordinates: [-0.12, 51.5],
        datetime: "2026-11-24T20:00:00Z", // stale (>15 min)
        service: { line_name: "9" },
      },
    ],
    { nowMs }
  );
  assert.equal(buses.length, 1);
  assert.equal(buses[0].id, "bus-bt-101");
  assert.equal(buses[0].title, "Bus 38 → Victoria");
  assert.equal(buses[0].fields.status, "3 min late");
  assert.equal(buses[0].fields.delayMinutes, 3);

  const filtered = TransportFeeds.filterAndCapVehicles(
    [planes[0], trains[0], buses[0]],
    { south: 51.4, west: -0.5, north: 51.6, east: 0.0 },
    2
  );
  assert.equal(filtered.totalInBbox, 3);
  assert.equal(filtered.truncated, true);
  assert.equal(filtered.vehicles.length, 2);
  const pinned = TransportFeeds.filterAndCapVehicles(
    [planes[0], trains[0], buses[0]],
    { south: 51.4, west: -0.5, north: 51.6, east: 0.0 },
    1,
    buses[0].id
  );
  assert.equal(pinned.vehicles[pinned.vehicles.length - 1].id, buses[0].id);
});

/* ------------------------------------------------------------------ boards */

const { TransportBoards } = load("boards.js");
const { TransportPaths } = load("paths.js");
const { TransportPlaces } = load("places.js");

test("board normalizers parse railinfo stations/boards and bustimes stops/times", () => {
  const stations = TransportBoards.normalizeStations([
    { crs: "uck", description: "Uckfield", kind: "rail" },
    { crs: "UCK", description: "Uckfield dup" },
  ]);
  assert.equal(stations.length, 1);
  assert.equal(stations[0].crs, "UCK");
  assert.equal(stations[0].name, "Uckfield");

  const board = TransportBoards.normalizeBoard({
    crs: "UCK",
    name: "Uckfield",
    departures: [
      {
        public_dep: "1233",
        destination: "London Bridge",
        live_platform: "1",
        operator: "Southern",
        cancelled: false,
        variation_status: "ON_TIME",
        variation_min: 0,
        live_train_id: "T1",
      },
      {
        public_dep: "1333",
        destination: "Central",
        cancelled: true,
        status: "cancelled",
        live_train_id: "T2",
      },
    ],
  }, "departures");
  assert.equal(board.rows.length, 2);
  assert.equal(board.rows[0].time, "12:33");
  assert.equal(TransportBoards.validateAtco("1400XX1"), "1400XX1");
  assert.equal(TransportBoards.validateAtco("bad/id"), null);
  assert.equal(TransportBoards.validateAtco("../escape"), null);

  assert.equal(board.rows[0].platform, "1");
  assert.equal(board.rows[0].statusText, "On time");
  assert.equal(board.rows[1].cancelled, true);

  const stops = TransportBoards.normalizeBusStops({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [-0.1, 51.0] },
        properties: { name: "Uckfield, High Street", url: "/stops/1400XX1", services: ["31"] },
      },
    ],
  });
  assert.equal(stops[0].atco, "1400XX1");
  assert.equal(stops[0].lat, 51.0);

  const wrapped = TransportBoards.normalizeBusStops({
    source: "bustimes.org",
    stops: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0.09, 50.97] },
          properties: { name: "Uckfield, Bus Station", url: "/stops/1400XX2", services: ["31A"] },
        },
      ],
    },
  });
  assert.equal(wrapped[0].atco, "1400XX2");
  assert.equal(wrapped[0].name, "Uckfield, Bus Station");

  const times = TransportBoards.normalizeBusTimes({
    times: [
      {
        id: 1,
        service: { line_name: "31", operators: [{ name: "Compass" }] },
        destination: { name: "Haywards Heath" },
        aimed_departure_time: "2026-12-10T12:45:00Z",
      },
    ],
  }, "1400XX1", "Uckfield, High Street");
  assert.equal(times.kind, "bus");
  assert.equal(times.rows[0].line, "31");
  assert.equal(times.rows[0].time, "12:45");
});

test("path normalizer and zoom gate accept PRoW and cycle features", () => {
  const features = TransportPaths.normalizeFeatures({
    features: [
      {
        id: "way-1",
        kind: "bridleway",
        name: "Lane",
        coords: [[50.97, 0.09], [50.98, 0.1]],
      },
      {
        id: "rel-1",
        kind: "cycle_route",
        network: "ncn",
        name: "NCN 21",
        coords: [[50.96, 0.09], [50.961, 0.091]],
      },
      { id: "bad", kind: "mystery", coords: [[1, 2], [3, 4]] },
    ],
  });
  assert.equal(features.length, 2);
  assert.equal(features[0].kind, "bridleway");
  assert.equal(features[1].network, "ncn");
  assert.equal(
    TransportPaths.canFetch(10, { south: 50.95, west: 0.08, north: 51.0, east: 0.12 }),
    false
  );
  assert.equal(
    TransportPaths.canFetch(11, { south: 50.95, west: 0.08, north: 51.0, east: 0.12 }),
    true
  );
  assert.equal(
    TransportPaths.canFetch(13, { south: 50.95, west: 0.08, north: 51.0, east: 0.12 }),
    true
  );
});

test("place normalizer and zoom gate accept named OSM POIs", () => {
  const features = TransportPlaces.normalizeFeatures({
    features: [
      {
        id: "node-1",
        kind: "restaurant",
        name: "The Pantry",
        lat: 50.97,
        lon: 0.09,
        cuisine: "italian",
        phone: "+44 1",
        website: "https://example.invalid",
      },
      {
        id: "node-2",
        kind: "park",
        name: "Town Park",
        lat: 50.971,
        lon: 0.091,
      },
      { id: "bad", kind: "shop", name: "Nope", lat: 1, lon: 2 },
      { id: "noname", kind: "cafe", name: "", lat: 1, lon: 2 },
    ],
  });
  assert.equal(features.length, 2);
  assert.equal(features[0].kind, "restaurant");
  assert.equal(features[0].cuisine, "italian");
  assert.equal(features[1].kind, "park");
  assert.equal(
    TransportPlaces.canFetch(11, { south: 50.95, west: 0.08, north: 51.0, east: 0.12 }),
    false
  );
  assert.equal(
    TransportPlaces.canFetch(12, { south: 50.95, west: 0.08, north: 51.0, east: 0.12 }),
    true
  );
});

/* -------------------------------------------------------------------- geo */

const { Geo } = load("geo.js");

test("Web Mercator lat/lon <-> world pixel round-trip is accurate", () => {
  const samples = [
    { lat: 51.5074, lon: -0.1278, zoom: 11 },
    { lat: 55.9533, lon: -3.1883, zoom: 6 },
    { lat: 54.5973, lon: -5.9301, zoom: 14 },
  ];
  for (const s of samples) {
    const world = Geo.latLonToWorld(s.lat, s.lon, s.zoom);
    const back = Geo.worldToLatLon(world.x, world.y, s.zoom);
    assert.ok(Math.abs(back.lat - s.lat) < 1e-6);
    assert.ok(Math.abs(back.lon - s.lon) < 1e-6);
  }
});

test("screen <-> geo projection and viewportBbox behave consistently", () => {
  const view = { lat: 51.5074, lon: -0.1278, zoom: 10 };
  const screen = Geo.latLonToScreen(51.5074, -0.1278, view, 800, 600);
  assert.ok(Math.abs(screen.x - 400) < 1e-6);
  assert.ok(Math.abs(screen.y - 300) < 1e-6);

  const bbox = Geo.viewportBbox(view, 800, 600);
  assert.ok(bbox.south < view.lat && view.lat < bbox.north);
  assert.ok(bbox.west < view.lon && view.lon < bbox.east);
});

test("visibleTiles produces valid integer slippy tile coordinates", () => {
  const plan = Geo.visibleTiles(Geo.UK_VIEW, 1024, 768);
  assert.equal(plan.tileZoom, 6);
  assert.ok(plan.tiles.length > 0);
  const limit = 1 << plan.tileZoom;
  for (const t of plan.tiles) {
    assert.equal(t.z, 6);
    assert.ok(Number.isInteger(t.x) && t.x >= 0 && t.x < limit);
    assert.ok(Number.isInteger(t.y) && t.y >= 0 && t.y < limit);
  }
});

test("zoomAroundPoint keeps the geographic coordinate under the anchor fixed", () => {
  const view = { lat: 53.4808, lon: -2.2426, zoom: 8 };
  const anchorX = 620;
  const anchorY = 210;
  const before = Geo.screenToLatLon(anchorX, anchorY, view, 1000, 700);
  const nextView = Geo.zoomAroundPoint(view, 1000, 700, 11, anchorX, anchorY);
  const after = Geo.screenToLatLon(anchorX, anchorY, nextView, 1000, 700);
  assert.ok(Math.abs(before.lat - after.lat) < 1e-5);
  assert.ok(Math.abs(before.lon - after.lon) < 1e-5);
});

test("clusterVehicles merges a crowded cell and keeps markers separate when zoomed in", () => {
  assert.deepEqual(Geo.clusterVehicles([], Geo.UK_VIEW, 800, 600), []);
  assert.deepEqual(Geo.clusterVehicles(null, Geo.UK_VIEW, 800, 600), []);

  const one = Geo.clusterVehicles(
    [{ id: "solo", type: "plane", lat: 51.5, lon: -0.12 }],
    { lat: 54.35, lon: -2.4, zoom: 6 },
    800,
    600
  );
  assert.equal(one.length, 1);
  assert.equal(one[0].kind, "vehicle");
  assert.equal(one[0].vehicle.id, "solo");

  const pair = [
    { id: "a", type: "plane", lat: 51.5, lon: -0.12 },
    { id: "b", type: "bus", lat: 51.52, lon: -0.1 },
  ];
  const zoomedOut = Geo.clusterVehicles(pair, { lat: 54.35, lon: -2.4, zoom: 6 }, 800, 600);
  assert.equal(zoomedOut.length, 1);
  assert.equal(zoomedOut[0].kind, "cluster");
  assert.equal(zoomedOut[0].count, 2);
  assert.equal(zoomedOut[0].modes.plane, 1);
  assert.equal(zoomedOut[0].modes.bus, 1);

  const zoomedIn = Geo.clusterVehicles(pair, { lat: 51.51, lon: -0.11, zoom: 12 }, 800, 600);
  assert.equal(zoomedIn.length, 2);
  assert.ok(zoomedIn.every((item) => item.kind === "vehicle"));

  const bubble = Geo.hitScreenItem(zoomedOut, zoomedOut[0].x, zoomedOut[0].y);
  assert.equal(bubble && bubble.kind, "cluster");
  assert.equal(Geo.hitScreenItem(zoomedOut, 0, 0), null);
});

test("findVehicleAtPoint picks the closest marker inside hit radius", () => {
  const view = { lat: 51.5074, lon: -0.1278, zoom: 11 };
  const vehicles = [
    { id: "v1", lat: 51.5074, lon: -0.1278 },
    { id: "v2", lat: 51.55, lon: -0.1 },
  ];
  const hit = Geo.findVehicleAtPoint(vehicles, view, 800, 600, 405, 296, 22);
  assert.equal(hit && hit.id, "v1");
  const miss = Geo.findVehicleAtPoint(vehicles, view, 800, 600, 50, 50, 22);
  assert.equal(miss, null);
});

test("distanceKm and formatCoord return sensible UK values", () => {
  const km = Geo.distanceKm(51.5074, -0.1278, 55.9533, -3.1883);
  assert.ok(km > 520 && km < 550);
  assert.equal(Geo.formatCoord(51.5074, -0.1278), "51.5074° N, 0.1278° W");
});

/* ---------------------------------------------------------- modes & search */

const { TransportSearch } = load("search.js");

test("modes start idle on launch and toggle individually or via All", () => {
  let m = TransportSearch.createModeState();
  assert.deepEqual(TransportSearch.activeModesList(m), []);
  assert.equal(TransportSearch.isAllActive(m), false);

  m = TransportSearch.toggleMode(m, "plane");
  assert.deepEqual(TransportSearch.activeModesList(m), ["plane"]);
  assert.equal(TransportSearch.isAllActive(m), false);

  m = TransportSearch.toggleMode(m, "all");
  assert.deepEqual(TransportSearch.activeModesList(m), ["plane", "bus", "train"]);
  assert.equal(TransportSearch.isAllActive(m), true);

  m = TransportSearch.toggleMode(m, "all");
  assert.deepEqual(TransportSearch.activeModesList(m), []);
});

test("unified search matches active vehicles and local UK places", () => {
  const sampleVehicles = [
    {
      id: "plane-baw1442",
      type: "plane",
      label: "BAW1442",
      title: "BAW1442",
      subtitle: "LHR → EDI",
      lat: 53.2,
      lon: -1.8,
      fields: { callsign: "BAW1442", registration: "G-EUUU", route: "Heathrow → Edinburgh" },
    },
    {
      id: "bus-lon-38",
      type: "bus",
      label: "38",
      title: "Bus 38 → Victoria",
      subtitle: "London · Arriva London",
      lat: 51.51,
      lon: -0.13,
      fields: { route: "38", destination: "Victoria Station", operator: "Arriva London" },
    },
  ];

  const byCallsign = TransportSearch.searchAll("BAW1442", sampleVehicles);
  assert.equal(byCallsign[0].kind, "vehicle");
  assert.equal(byCallsign[0].id, "plane-baw1442");

  const byPlace = TransportSearch.searchAll("LHR", sampleVehicles);
  assert.ok(byPlace.some((r) => r.kind === "place" && r.id === "place-lhr"));

  const london = TransportSearch.searchAll("London", sampleVehicles);
  assert.ok(london.length > 0);
  assert.equal(london[0].kind, "place");

  assert.equal(TransportSearch.stationLookupQuery("Edinburgh Waverley"), "EDB");
  assert.equal(TransportSearch.stationLookupQuery("London Paddington"), "PAD");
  assert.equal(TransportSearch.stationLookupQuery("Edinburgh"), "Edinburgh");
});

test("recent searches automatically expire after 3 days", () => {
  const now = 1_700_000_000_000;
  const threeDays = TransportSearch.RECENT_TTL_MS;
  const list = [
    { id: "old", kind: "place", label: "Old search", usedAt: now - threeDays - 1000 },
    { id: "fresh", kind: "place", label: "Edinburgh", usedAt: now - 60_000 },
  ];
  const pruned = TransportSearch.pruneRecents(list, now);
  assert.equal(pruned.length, 1);
  assert.equal(pruned[0].id, "fresh");

  const updated = TransportSearch.recordRecent(pruned, {
    id: "place-lhr",
    kind: "place",
    label: "London Heathrow Airport",
    lat: 51.47,
    lon: -0.4543,
  }, now);
  assert.equal(updated.length, 2);
  assert.equal(updated[0].id, "place-lhr");
});

/* ------------------------------------------------------- static invariants */

test("seclusa-base.css matches the canonical shared copy", () => {
  const canonical = join(appRoot, "..", "..", "shared", "theme", "seclusa-base.css");
  if (!existsSync(canonical)) return;
  const appCopy = readFileSync(join(appRoot, "static", "css", "seclusa-base.css"), "utf8");
  const sharedCopy = readFileSync(canonical, "utf8");
  assert.equal(appCopy, sharedCopy);
});

test("HTML has no inline styles or inline scripts and SW uses app-specific prefix", () => {
  const html = readFileSync(join(appRoot, "index.html"), "utf8");
  assert.equal(/\sstyle="/i.test(html), false, "index.html must not contain inline style attributes");
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, "index.html must not contain inline scripts");
  assert.ok(html.includes("OpenStreetMap"), "index.html must name OpenStreetMap");

  const sw = readFileSync(join(appRoot, "sw.js"), "utf8");
  assert.equal(sw.includes("seclusa-myapp-"), false, "sw.js must not leave the template CACHE_PREFIX");
  assert.ok(sw.includes("seclusa-transport-"));
  assert.ok(sw.includes("inScope"), "sw.js must gate fetch on registration scope");
});

test("PWA manifest, service worker precache, and home screen icons are complete", () => {
  const manifest = JSON.parse(readFileSync(join(appRoot, "manifest.json"), "utf8"));
  assert.equal(manifest.name, "Seclusa Transport");
  assert.equal(manifest.display, "standalone");
  // Absolute paths so sibling apps on ambr3.github.io (e.g. Weather) do not capture Transport.
  assert.equal(manifest.id, "/transport/");
  assert.equal(manifest.start_url, "/transport/");
  assert.equal(manifest.scope, "/transport/");
  assert.equal(manifest.background_color, "#0a0a0a");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4);

  const purposes = new Set(manifest.icons.map((i) => i.purpose));
  assert.ok(purposes.has("any"), "manifest must declare an 'any' purpose icon");
  assert.ok(purposes.has("maskable"), "manifest must declare a 'maskable' purpose icon");

  for (const icon of manifest.icons) {
    const filePath = join(appRoot, icon.src);
    assert.ok(existsSync(filePath), `missing manifest icon: ${icon.src}`);
    const bytes = readFileSync(filePath);
    assert.ok(bytes.length > 200, `icon looks empty: ${icon.src}`);
    if (icon.type === "image/png") {
      assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      const [wantW, wantH] = icon.sizes.split("x").map(Number);
      const gotW = bytes.readUInt32BE(16);
      const gotH = bytes.readUInt32BE(20);
      assert.equal(gotW, wantW, `PNG width mismatch for ${icon.src}`);
      assert.equal(gotH, wantH, `PNG height mismatch for ${icon.src}`);
    } else if (icon.type === "image/svg+xml") {
      const svg = bytes.toString("utf8");
      assert.equal(svg.includes("REPLACE ME"), false, "icon.svg must not contain template placeholder");
      assert.ok(svg.includes("#ffffff") && svg.includes("#0a0a0a"));
    }
  }

  const extraPngs = [
    ["static/icons/icon-16.png", 16],
    ["static/icons/icon-32.png", 32],
    ["static/icons/apple-touch-icon.png", 180],
  ];
  for (const [rel, size] of extraPngs) {
    const filePath = join(appRoot, rel);
    assert.ok(existsSync(filePath), `missing icon: ${rel}`);
    const bytes = readFileSync(filePath);
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(bytes.readUInt32BE(16), size, `width mismatch for ${rel}`);
    assert.equal(bytes.readUInt32BE(20), size, `height mismatch for ${rel}`);
  }

  const icoPath = join(appRoot, "favicon.ico");
  assert.ok(existsSync(icoPath), "favicon.ico must exist");
  const icoBytes = readFileSync(icoPath);
  assert.deepEqual([...icoBytes.subarray(0, 4)], [0, 0, 1, 0], "favicon.ico must have valid ICO header");

  // Every entry in sw.js PRECACHE must exist on disk.
  const swSrc = readFileSync(join(appRoot, "sw.js"), "utf8");
  const precacheBlock = swSrc.match(/const PRECACHE = \[([\s\S]*?)\];/);
  assert.ok(precacheBlock, "sw.js must define PRECACHE");
  const urls = [...precacheBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(urls.length >= 15);
  for (const rel of urls) {
    if (rel === "./") continue;
    const p = join(appRoot, rel.replace(/^\.\//, ""));
    assert.ok(existsSync(p), `missing SW precache asset: ${rel}`);
  }

  // Version strings stay aligned across manifest, SW, index, and offline pages.
  const indexHtml = readFileSync(join(appRoot, "index.html"), "utf8");
  const offlineHtml = readFileSync(join(appRoot, "offline.html"), "utf8");
  assert.ok(swSrc.includes(`const VERSION = "${manifest.version}";`));
  assert.ok(indexHtml.includes(`<meta name="version" content="${manifest.version}">`));
  assert.ok(indexHtml.includes(`>v${manifest.version}<`));
  assert.ok(offlineHtml.includes(`>v${manifest.version}<`));

  // Configured workerUrl must be allowed by index.html CSP connect-src.
  const workerOrigin = TransportConfig.normalizeWorkerUrl(TRANSPORT_CONFIG.workerUrl);
  if (workerOrigin) {
    assert.ok(indexHtml.includes(workerOrigin), `index.html CSP missing workerUrl ${workerOrigin}`);
  }
});

/* ------------------------------------------------------- path length / time */

test("path length sums great-circle segments", () => {
  // 0.01 degrees of latitude is about 1.112 km
  const km = Geo.pathLengthKm([[51.0, 0.0], [51.01, 0.0], [51.02, 0.0]]);
  assert.ok(km > 2.2 && km < 2.25, String(km));
  assert.equal(Geo.pathLengthKm([]), 0);
  assert.equal(Geo.pathLengthKm(null), 0);
});

test("path estimate walks footpaths and rides cycle routes", () => {
  assert.deepEqual(TransportPaths.estimate("footpath", 2.5), { ride: false, minutes: 31 });
  assert.deepEqual(TransportPaths.estimate("cycleway", 5), { ride: true, minutes: 21 });
  assert.equal(TransportPaths.estimate("footpath", 0.001).minutes, 1);
  assert.equal(TransportPaths.formatMiles(0.05), "55 yd");
  assert.equal(TransportPaths.formatMiles(3.24), "2.01 mi");
  assert.equal(TransportPaths.formatMinutes(45), "45 min");
  assert.equal(TransportPaths.formatMinutes(125), "2 h 5 min");
});

test("distToSegment measures to the nearest point on the segment", () => {
  assert.equal(Geo.distToSegment(5, 3, 0, 0, 10, 0), 3);
  assert.equal(Geo.distToSegment(-4, 3, 0, 0, 10, 0), 5);
  assert.equal(Geo.distToSegment(1, 1, 2, 2, 2, 2), Math.hypot(1, 1));
});

/* ------------------------------------------------------------- share links */

const { TransportShare } = load("share.js");

test("share links round-trip and carry only type, id and position", () => {
  const url = TransportShare.build(
    { kind: "place", id: "node/123,x", lat: 51.5074123, lon: -0.1278456 },
    14.04,
    "https://ambr3.github.io/transport/?a=1#old"
  );
  assert.equal(url, "https://ambr3.github.io/transport/?a=1#v=place,node%2F123%2Cx,51.50741,-0.12785,14");
  const back = TransportShare.parse(url.slice(url.indexOf("#")));
  assert.deepEqual(back, { kind: "place", id: "node/123,x", lat: 51.50741, lon: -0.12785, zoom: 14 });
});

test("share parser rejects malformed or out-of-range hashes", () => {
  for (const bad of [
    "", "#", "#v=", "#v=boat,1,51,0,10", "#v=bus,1,51,0", "#v=bus,,51,0,10",
    "#v=bus,1,abc,0,10", "#v=bus,1,95,0,10", "#v=bus,1,51,200,10", "#v=bus,%E0%A4%A,51,0,10",
    "#x=bus,1,51,0,10", "#v=bus,1,51,0,10&evil=1",
  ]) {
    assert.equal(TransportShare.parse(bad), null, bad);
  }
  assert.equal(TransportShare.parse("#v=bus,1,51,0,99").zoom, 18);
  assert.equal(TransportShare.parse("#v=bus,1,51,0,-3").zoom, 3);
  assert.equal(TransportShare.build({ kind: "nope", id: "1", lat: 1, lon: 1 }, 10, "x"), null);
});

/* ----------------------------------------------------- bus trip: next stops */

test("bus trip stops unwrap past midnight and keep live times", () => {
  const trip = TransportBoards.normalizeBusTrip({
    headsign: "Leicester",
    times: [
      { name: "A", atco: "1", aimed_departure_time: "23:40", expected_departure_time: "23:45" },
      { name: "B", atco: "2", aimed_arrival_time: "23:55", expected_arrival_time: null },
      { name: "C", atco: "3", aimed_arrival_time: "00:10", aimed_departure_time: "00:12" },
      { name: "skip", atco: "4" },
    ],
  });
  assert.equal(trip.headsign, "Leicester");
  assert.deepEqual(trip.stops.map((s) => s.when), [1425, 1435, 1450]);
  assert.equal(trip.stops[0].live, true);
  assert.equal(trip.stops[1].live, false);
});

test("upcomingStops lists only stops still ahead, in London time", () => {
  const trip = TransportBoards.normalizeBusTrip({
    times: [
      { name: "Past", atco: "1", aimed_departure_time: "09:50" },
      { name: "Soon", atco: "2", aimed_arrival_time: "10:03", expected_arrival_time: "10:05" },
      { name: "Later", atco: "3", aimed_arrival_time: "10:20" },
    ],
  });
  // 2026-07-01 10:00 in London (BST) is 09:00 UTC
  const nowMs = Date.UTC(2026, 6, 1, 9, 0, 0);
  const rows = TransportBoards.upcomingStops(trip, "2026-07-01", nowMs, 4);
  assert.deepEqual(rows.map((r) => r.name), ["Soon", "Later"]);
  assert.equal(rows[0].inMin, 5);
  assert.equal(rows[0].time, "10:05");
  assert.equal(rows[0].late, 2);
  assert.equal(rows[1].live, false);
  // A journey that began yesterday: 00:30 today is 24h30m after its service day began
  const night = TransportBoards.normalizeBusTrip({ times: [{ name: "X", atco: "9", aimed_arrival_time: "00:45" }] });
  const rows2 = TransportBoards.upcomingStops(night, "2026-06-30", Date.UTC(2026, 5, 30, 23, 30, 0), 4);
  assert.equal(rows2.length, 0); // 00:45 on 30 June is long gone by 00:30 on 1 July
});

test("bustimes parser keeps trip id and journey date only when well formed", () => {
  const { TransportFeeds } = load("feeds.js");
  const base = {
    id: 1, journey_id: 5, coordinates: [-2.2, 53.4], datetime: "2026-12-16T21:19:06+00:00",
    destination: "Town", service: { line_name: "31" }, vehicle: { name: "Bus 1" },
  };
  const [good] = TransportFeeds.parseBustimesPayload([{ ...base, trip_id: 628432471, date: "2026-12-16" }], { nowMs: Date.parse("2026-12-16T21:19:30+00:00") });
  assert.equal(good.fields.tripId, "628432471");
  assert.equal(good.fields.journeyDate, "2026-12-16");
  const [bad] = TransportFeeds.parseBustimesPayload([{ ...base, trip_id: "../x", date: "tomorrow" }], { nowMs: Date.parse("2026-12-16T21:19:30+00:00") });
  assert.equal(bad.fields.tripId, null);
  assert.equal(bad.fields.journeyDate, null);
});

test("bus trip keeps one day when live times step back a little, wraps past midnight", () => {
  const { TransportBoards } = load("boards.js");
  const trip = TransportBoards.normalizeBusTrip({ times: [
    { name: "A", expected_arrival_time: "10:05", aimed_arrival_time: "10:00" },
    { name: "B", expected_arrival_time: "10:04", aimed_arrival_time: "10:06" },
  ] });
  assert.equal(trip.stops[1].when, 10 * 60 + 4);
  const night = TransportBoards.normalizeBusTrip({ times: [
    { name: "A", aimed_arrival_time: "23:50" },
    { name: "B", aimed_arrival_time: "00:10" },
  ] });
  assert.equal(night.stops[1].when, 24 * 60 + 10);
});

test("share links reject empty numbers and prototype kinds", () => {
  const { TransportShare } = load("share.js");
  assert.equal(TransportShare.parse("#v=plane,abc,,,"), null);
  assert.equal(TransportShare.parse("#v=constructor,abc,51.5,-0.1,12"), null);
});
