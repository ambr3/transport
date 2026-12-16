/* Unit tests for worker/worker.js (Cloudflare Worker passphrase-gated proxy).
   Zero dependencies: run with `node --test test/*.test.mjs`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkerHandler, constantTimeEqual, parseAllowedOrigins } from "../worker/worker.js";

const ORIGIN = "https://example.github.io";
const ENV = {
  ACCESS_PASSPHRASE: "correct-horse-battery-staple",
  ALLOWED_ORIGINS: `${ORIGIN}, https://transport.example.uk/`,
  PLANE_CACHE_TTL_SEC: "60",
  TRAIN_CACHE_TTL_SEC: "30",
};

test("parseAllowedOrigins trims trailing slashes and rejects non-origin strings", () => {
  assert.deepEqual(
    parseAllowedOrigins("https://a.github.io/, https://b.example.uk , invalid, javascript:alert(1)"),
    ["https://a.github.io", "https://b.example.uk"]
  );
});

test("constantTimeEqual matches identical passphrases and rejects mismatches", async () => {
  assert.equal(await constantTimeEqual("alpha-123", "alpha-123"), true);
  assert.equal(await constantTimeEqual("alpha-123", "alpha-124"), false);
  assert.equal(await constantTimeEqual("short", "much-longer-value"), false);
});

test("worker fails closed (503) when ACCESS_PASSPHRASE is not configured", async () => {
  let upstreamCalls = 0;
  const handler = createWorkerHandler({
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response("{}", { status: 200 });
    },
  });

  const req = new Request("https://worker.example.workers.dev/api/planes", {
    headers: { Origin: ORIGIN, "X-Access-Key": "anything" },
  });
  const resp = await handler(req, { ALLOWED_ORIGINS: ORIGIN });
  assert.equal(resp.status, 503);
  assert.equal(upstreamCalls, 0);
});

test("worker rejects wrong or missing passphrase with 401 and makes zero upstream calls", async () => {
  let upstreamCalls = 0;
  const handler = createWorkerHandler({
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response("{}", { status: 200 });
    },
  });

  const missing = await handler(
    new Request("https://worker.example.workers.dev/api/planes", {
      headers: { Origin: ORIGIN },
    }),
    ENV
  );
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal(missing.headers.get("Cache-Control"), "no-store");

  const wrong = await handler(
    new Request("https://worker.example.workers.dev/api/trains", {
      headers: { Origin: ORIGIN, "X-Access-Key": "wrong-passphrase" },
    }),
    ENV
  );
  assert.equal(wrong.status, 401);
  assert.equal(upstreamCalls, 0);
});

test("worker blocks disallowed origins on preflight and GET without echoing CORS", async () => {
  let upstreamCalls = 0;
  const handler = createWorkerHandler({
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response("{}", { status: 200 });
    },
  });

  const preflightBad = await handler(
    new Request("https://worker.example.workers.dev/api/planes", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    }),
    ENV
  );
  assert.equal(preflightBad.status, 403);
  assert.equal(preflightBad.headers.get("Access-Control-Allow-Origin"), null);

  const preflightGood = await handler(
    new Request("https://worker.example.workers.dev/api/planes", {
      method: "OPTIONS",
      headers: { Origin: ORIGIN },
    }),
    ENV
  );
  assert.equal(preflightGood.status, 204);
  assert.equal(preflightGood.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal(preflightGood.headers.get("Access-Control-Allow-Headers"), "X-Access-Key");

  const getBadOrigin = await handler(
    new Request("https://worker.example.workers.dev/api/planes", {
      headers: { Origin: "https://evil.example", "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(getBadOrigin.status, 403);
  assert.equal(upstreamCalls, 0);
});

test("/api/paths requires passphrase and returns normalized Overpass features", async () => {
  const { normalizeOverpassPaths } = await import("../worker/worker.js");
  const features = normalizeOverpassPaths({
    elements: [
      {
        type: "way",
        id: 1,
        tags: { designation: "public_footpath" },
        geometry: [{ lat: 50.97, lon: 0.09 }, { lat: 50.98, lon: 0.1 }],
      },
      {
        type: "way",
        id: 11,
        tags: { highway: "path" },
        geometry: [{ lat: 48.85, lon: 2.3 }, { lat: 48.851, lon: 2.301 }],
      },
    ],
  });
  assert.equal(features[0].kind, "footpath");
  assert.equal(features[1].kind, "footpath");

  let calls = 0;
  const handler = createWorkerHandler({
    fetchImpl: async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          elements: [
            {
              type: "way",
              id: 2,
              tags: { highway: "cycleway" },
              geometry: [{ lat: 50.97, lon: 0.09 }, { lat: 50.971, lon: 0.091 }],
            },
          ],
        }),
        { status: 200 }
      );
    },
  });

  const denied = await handler(
    new Request("https://worker.example.workers.dev/api/paths?south=50.95&west=0.08&north=51&east=0.12", {
      headers: { Origin: ORIGIN, "X-Access-Key": "wrong" },
    }),
    ENV
  );
  assert.equal(denied.status, 401);
  assert.equal(calls, 0);

  const ok = await handler(
    new Request("https://worker.example.workers.dev/api/paths?south=50.95&west=0.08&north=51&east=0.12", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.features[0].kind, "cycleway");
  assert.equal(calls, 2);
});

test("/api/buses requires passphrase and returns bustimes vehicles", async () => {
  let calls = 0;
  const handler = createWorkerHandler({
    fetchImpl: async (url) => {
      calls += 1;
      assert.match(String(url), /bustimes\.org\/vehicles\.json/);
      return new Response(
        JSON.stringify([
          {
            id: 1,
            coordinates: [0.1, 50.97],
            datetime: "2026-12-10T12:00:00+00:00",
            destination: "Town",
            service: { line_name: "31" },
            vehicle: { name: "Bus 1" },
          },
        ]),
        { status: 200 }
      );
    },
  });

  const denied = await handler(
    new Request("https://worker.example.workers.dev/api/buses?xmin=0.08&ymin=50.95&xmax=0.15&ymax=51", {
      headers: { Origin: ORIGIN, "X-Access-Key": "wrong" },
    }),
    ENV
  );
  assert.equal(denied.status, 401);
  assert.equal(calls, 0);

  const ok = await handler(
    new Request("https://worker.example.workers.dev/api/buses?xmin=0.08&ymin=50.95&xmax=0.15&ymax=51", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.vehicles[0].destination, "Town");
  assert.equal(calls, 1);
});

test("/api/paths skips HTML Overpass replies and tries the next mirror", async () => {
  const calls = [];
  const handler = createWorkerHandler({
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (calls.length === 1) {
        return new Response('<?xml version="1.0"?><html><body>busy</body></html>', {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response(
        JSON.stringify({
          elements: [
            {
              type: "way",
              id: 9,
              tags: { designation: "public_bridleway" },
              geometry: [{ lat: 50.97, lon: 0.09 }, { lat: 50.972, lon: 0.092 }],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  });

  const resp = await handler(
    new Request("https://worker.example.workers.dev/api/paths?south=50.95&west=0.08&north=51&east=0.12", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.features[0].kind, "bridleway");
  assert.equal(calls.length, 3);
});

test("/api/paths falls back to ways when the cycle-route query has no elements", async () => {
  const { normalizeOverpassPaths } = await import("../worker/worker.js");
  const joined = normalizeOverpassPaths({
    elements: [
      {
        type: "way",
        id: 3,
        tags: { highway: "residential" },
        geometry: [{ lat: 50.96, lon: 0.09 }, { lat: 50.961, lon: 0.091 }],
      },
      {
        type: "relation",
        id: 9,
        tags: { type: "route", route: "bicycle", network: "ncn", ref: "21" },
        members: [{ type: "way", ref: 3 }],
      },
    ],
  });
  assert.equal(joined[0].kind, "cycle_route");
  assert.equal(joined[0].network, "ncn");

  let calls = 0;
  const handler = createWorkerHandler({
    fetchImpl: async (_url, init) => {
      calls += 1;
      const body = init && init.body ? String(init.body) : "";
      if (!decodeURIComponent(body).includes("relation[")) {
        return new Response(JSON.stringify({ remark: "runtime error" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          elements: [
            {
              type: "way",
              id: 7,
              tags: { designation: "public_footpath" },
              geometry: [{ lat: 50.91, lon: 0.02 }, { lat: 50.92, lon: 0.03 }],
            },
          ],
        }),
        { status: 200 }
      );
    },
  });

  const resp = await handler(
    new Request("https://worker.example.workers.dev/api/paths?south=50.9&west=0.01&north=50.93&east=0.04", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.features[0].kind, "footpath");
  assert.ok(calls > 1);
});

test("/api/places requires passphrase and returns normalized Overpass POIs", async () => {
  const { normalizeOverpassPlaces } = await import("../worker/worker.js");
  const features = normalizeOverpassPlaces({
    elements: [
      {
        type: "node",
        id: 9,
        lat: 50.97,
        lon: 0.09,
        tags: { amenity: "cafe", name: "Bean", cuisine: "coffee_shop" },
      },
      {
        type: "way",
        id: 3,
        center: { lat: 50.971, lon: 0.091 },
        tags: { leisure: "park", name: "Green" },
      },
    ],
  });
  assert.equal(features[0].kind, "cafe");
  assert.equal(features[1].kind, "park");

  let calls = 0;
  const handler = createWorkerHandler({
    fetchImpl: async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          elements: [
            {
              type: "node",
              id: 11,
              lat: 50.97,
              lon: 0.09,
              tags: { amenity: "restaurant", name: "Noodles" },
            },
          ],
        }),
        { status: 200 }
      );
    },
  });

  const denied = await handler(
    new Request("https://worker.example.workers.dev/api/places?south=50.95&west=0.08&north=51&east=0.12", {
      headers: { Origin: ORIGIN, "X-Access-Key": "wrong" },
    }),
    ENV
  );
  assert.equal(denied.status, 401);
  assert.equal(calls, 0);

  const ok = await handler(
    new Request("https://worker.example.workers.dev/api/places?south=50.95&west=0.08&north=51&east=0.12", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.features[0].kind, "restaurant");
  assert.equal(calls, 1);
});

test("/api/geocode uses Nominatim then Photon fallback", async () => {
  const { normalizeNominatimResults, normalizePhotonResults } = await import("../worker/worker.js");
  const nom = normalizeNominatimResults([
    { display_name: "Paris, France", lat: "48.8566", lon: "2.3522", osm_type: "relation", osm_id: 1, type: "city" },
  ]);
  assert.equal(nom[0].label, "Paris, France");
  assert.equal(nom[0].zoom, 11);

  const pho = normalizePhotonResults({
    features: [
      {
        geometry: { type: "Point", coordinates: [2.35, 48.85] },
        properties: { name: "Paris", country: "France", osm_type: "N", osm_id: 2, type: "city" },
      },
    ],
  });
  assert.ok(pho[0].label.includes("Paris"));

  let calls = [];
  const handler = createWorkerHandler({
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).includes("nominatim")) {
        return new Response("oops", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          features: [
            {
              geometry: { type: "Point", coordinates: [139.69, 35.68] },
              properties: { name: "Tokyo", country: "Japan", type: "city", osm_id: 5 },
            },
          ],
        }),
        { status: 200 }
      );
    },
  });

  const denied = await handler(
    new Request("https://worker.example.workers.dev/api/geocode?q=Tokyo", {
      headers: { Origin: ORIGIN, "X-Access-Key": "wrong" },
    }),
    ENV
  );
  assert.equal(denied.status, 401);

  const ok = await handler(
    new Request("https://worker.example.workers.dev/api/geocode?q=Tokyo", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.source, "Photon");
  assert.ok(body.results[0].label.includes("Tokyo"));
  assert.equal(calls.length, 2);
});

test("/api/stations and boards require passphrase and forward to railinfo", async () => {
  const calls = [];
  const handler = createWorkerHandler({
    fetchImpl: async (url) => {
      calls.push(url);
      if (String(url).includes("/stations")) {
        return new Response(JSON.stringify([{ crs: "UCK", description: "Uckfield", kind: "rail" }]), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          crs: "UCK",
          name: "Uckfield",
          departures: [{ public_dep: "1233", destination: "London Bridge", cancelled: false }],
        }),
        { status: 200 }
      );
    },
  });

  const denied = await handler(
    new Request("https://worker.example.workers.dev/api/stations?q=uckfield", {
      headers: { Origin: ORIGIN, "X-Access-Key": "wrong" },
    }),
    ENV
  );
  assert.equal(denied.status, 401);
  assert.equal(calls.length, 0);

  const stations = await handler(
    new Request("https://worker.example.workers.dev/api/stations?q=uckfield", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(stations.status, 200);
  const stationBody = await stations.json();
  assert.equal(stationBody.stations[0].crs, "UCK");

  const board = await handler(
    new Request("https://worker.example.workers.dev/api/boards/UCK/departures?limit=5", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(board.status, 200);
  const boardBody = await board.json();
  assert.ok(Array.isArray(boardBody.rows));
  assert.equal(boardBody.rows[0].destination, "London Bridge");
  assert.ok(calls.some((u) => String(u).includes("/boards/UCK/departures")));
});

test("/api/auth verifies passphrase with zero upstream fetches", async () => {
  let upstreamCalls = 0;
  const handler = createWorkerHandler({
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response("{}", { status: 200 });
    },
  });

  const resp = await handler(
    new Request("https://worker.example.workers.dev/api/auth", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.ok, true);
  assert.equal(upstreamCalls, 0);
});

test("/api/planes follows map centre query params worldwide (fallback UK without them)", async () => {
  const calls = [];
  const handler = createWorkerHandler({
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ now: 1, ac: [] }), { status: 200 });
    },
  });

  const fallback = await handler(
    new Request("https://worker.example.workers.dev/api/planes", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(fallback.status, 200);
  assert.match(calls[0], /\/v2\/point\/54\.0000\/-2\.2000\/250$/);

  const worldwide = await handler(
    new Request(
      "https://worker.example.workers.dev/api/planes?lat=40.7128&lon=-74.0060&dist=80",
      { headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE } }
    ),
    ENV
  );
  assert.equal(worldwide.status, 200);
  assert.match(calls[1], /\/v2\/point\/40\.7128\/-74\.0060\/80$/);
});

test("/api/planes caches responses, passes ADSB_API_KEY, and serves stale on 429 backoff", async () => {
  let now = 1_760_000_000_000;
  const calls = [];
  let mode = "ok";

  const handler = createWorkerHandler({
    nowFn: () => now,
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers });
      if (mode === "429") {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "90" },
        });
      }
      return new Response(JSON.stringify({ now, ac: [{ hex: "40093b", lat: 51.5, lon: -0.1 }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const envWithKey = { ...ENV, ADSB_API_KEY: "secret-adsb-key" };
  const makeReq = () =>
    new Request("https://worker.example.workers.dev/api/planes", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    });

  // First call hits upstream with x-api-key
  const r1 = await handler(makeReq(), envWithKey);
  assert.equal(r1.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["x-api-key"], "secret-adsb-key");
  assert.equal(calls[0].headers["X-Access-Key"], undefined);

  // Second call within 60s TTL serves cache with zero extra upstream calls
  now += 20_000;
  const r2 = await handler(makeReq(), envWithKey);
  assert.equal(r2.status, 200);
  assert.equal(calls.length, 1);

  // After TTL expires, upstream returns 429 -> Worker backs off and returns recent stale snapshot
  now += 50_000;
  mode = "429";
  const r3 = await handler(makeReq(), envWithKey);
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("X-Seclusa-Stale"), "1");
  assert.match(r3.headers.get("X-Seclusa-Notice") || "", /Rate-limited/);
  assert.equal(calls.length, 2);

  // Call during backoff window does not touch upstream again
  now += 15_000;
  const r4 = await handler(makeReq(), envWithKey);
  assert.equal(r4.status, 200);
  assert.equal(r4.headers.get("X-Seclusa-Stale"), "1");
  assert.equal(calls.length, 2);
});

test("/api/trains caches whole-GB snapshot across requests", async () => {
  let now = 1_760_000_000_000;
  let calls = 0;
  const handler = createWorkerHandler({
    nowFn: () => now,
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ generated_at: "2026-11-24T21:00:00Z", trains: [] }), {
        status: 200,
      });
    },
  });

  const makeReq = () =>
    new Request("https://worker.example.workers.dev/api/trains", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    });

  const r1 = await handler(makeReq(), ENV);
  assert.equal(r1.status, 200);
  assert.equal(calls, 1);

  now += 10_000;
  const r2 = await handler(makeReq(), ENV);
  assert.equal(r2.status, 200);
  assert.equal(calls, 1);

  now += 25_000;
  const r3 = await handler(makeReq(), ENV);
  assert.equal(r3.status, 200);
  assert.equal(calls, 2);
});

test("worker follows a same-host redirect and rejects a redirect to another host", async () => {
  let step = 0;
  const handler = createWorkerHandler({
    fetchImpl: async (url) => {
      step += 1;
      if (step === 1) {
        const here = new URL(url);
        return new Response(null, {
          status: 302,
          headers: { Location: `${here.origin}/v2/ok` },
        });
      }
      return new Response(JSON.stringify({ now: 1, ac: [] }), { status: 200 });
    },
  });
  const ok = await handler(
    new Request("https://worker.example.workers.dev/api/planes", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(ok.status, 200);
  assert.equal(step, 2);

  const evil = createWorkerHandler({
    fetchImpl: async () =>
      new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } }),
  });
  const blocked = await evil(
    new Request("https://worker.example.workers.dev/api/planes", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(blocked.status, 502);

  const noOrigin = await handler(
    new Request("https://worker.example.workers.dev/api/auth", {
      headers: { "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(noOrigin.status, 403);
});

test("daily plane cap seatbelt blocks further upstream calls once reached", async () => {
  let now = 1_760_000_000_000;
  let calls = 0;
  const handler = createWorkerHandler({
    nowFn: () => now,
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ now, ac: [] }), { status: 200 });
    },
  });

  const tightEnv = { ...ENV, PLANE_CACHE_TTL_SEC: "30", PLANE_DAILY_MAX: "1" };
  const makeReq = () =>
    new Request("https://worker.example.workers.dev/api/planes", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    });

  const r1 = await handler(makeReq(), tightEnv);
  assert.equal(r1.status, 200);
  assert.equal(calls, 1);

  // Expire both TTL and stale window so daily budget cap triggers 429
  now += 400_000;
  const r2 = await handler(makeReq(), tightEnv);
  assert.equal(r2.status, 429);
  assert.equal(calls, 1);
});

test("worker throttles repeated wrong passphrases and does not burn daily cap on upstream failures", async () => {
  let now = 1_760_000_000_000;
  let calls = 0;
  const handler = createWorkerHandler({
    nowFn: () => now,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response("bad gateway", { status: 502 });
      return new Response(JSON.stringify({ now, ac: [] }), { status: 200 });
    },
  });

  // Upstream 502 does not spend the 1-per-day budget, so recovery succeeds.
  const tightEnv = { ...ENV, PLANE_CACHE_TTL_SEC: "30", PLANE_DAILY_MAX: "1" };
  const planeReq = () =>
    new Request("https://worker.example.workers.dev/api/planes", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE, "CF-Connecting-IP": "198.51.100.1" },
    });
  assert.equal((await handler(planeReq(), tightEnv)).status, 502);
  assert.equal((await handler(planeReq(), tightEnv)).status, 200);
  assert.equal(calls, 2);

  // 30 wrong passphrase tries from one IP trigger 429 on try 31.
  const badReq = () =>
    new Request("https://worker.example.workers.dev/api/auth", {
      headers: { Origin: ORIGIN, "X-Access-Key": "wrong", "CF-Connecting-IP": "198.51.100.9" },
    });
  for (let i = 0; i < 30; i += 1) {
    assert.equal((await handler(badReq(), ENV)).status, 401);
  }
  const blocked = await handler(badReq(), ENV);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("Retry-After"), "60");
});

test("/api/bus-trip requires passphrase, validates the id and strips tracks", async () => {
  let calls = 0;
  const handler = createWorkerHandler({
    fetchImpl: async (url) => {
      calls += 1;
      assert.equal(String(url), "https://bustimes.org/api/trips/628432471/");
      return new Response(
        JSON.stringify({
          id: 628432471,
          headsign: "Leicester",
          times: [
            {
              stop: { atco_code: "1800SHIC0G1", name: "Shudehill", location: [1, 2] },
              aimed_departure_time: "21:30",
              expected_departure_time: "22:00",
              track: [[1, 2]],
            },
          ],
        }),
        { status: 200 }
      );
    },
  });
  const url = "https://worker.example.workers.dev/api/bus-trip/628432471";

  const denied = await handler(new Request(url, { headers: { Origin: ORIGIN, "X-Access-Key": "wrong" } }), ENV);
  assert.equal(denied.status, 401);
  assert.equal(calls, 0);

  const badId = await handler(
    new Request("https://worker.example.workers.dev/api/bus-trip/12ab", {
      headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE },
    }),
    ENV
  );
  assert.equal(badId.status, 400);
  assert.equal(calls, 0);

  const ok = await handler(new Request(url, { headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE } }), ENV);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.headsign, "Leicester");
  assert.equal(body.times[0].name, "Shudehill");
  assert.equal(body.times[0].expected_departure_time, "22:00");
  assert.equal("track" in body.times[0], false);
  assert.equal(calls, 1);
});

test("lookup answers are cached for repeat requests, and only for callers with the passphrase", async () => {
  const store = new Map();
  const fakeCache = {
    async match(req) {
      const hit = store.get(req.url);
      return hit ? new Response(hit, { status: 200 }) : undefined;
    },
    async put(req, resp) {
      store.set(req.url, await resp.text());
    },
  };
  let calls = 0;
  const handler = createWorkerHandler({
    getCache: () => fakeCache,
    fetchImpl: async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ id: 1, headsign: "Leicester", times: [] }),
        { status: 200 }
      );
    },
  });
  const url = "https://worker.example.workers.dev/api/bus-trip/628432471";
  const good = () => new Request(url, { headers: { Origin: ORIGIN, "X-Access-Key": ENV.ACCESS_PASSPHRASE } });
  assert.equal((await handler(good(), ENV)).status, 200);
  const second = await handler(good(), ENV);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("X-Seclusa-Cache"), "hit");
  assert.equal(calls, 1);
  const denied = await handler(new Request(url, { headers: { Origin: ORIGIN, "X-Access-Key": "wrong" } }), ENV);
  assert.equal(denied.status, 401);
});
