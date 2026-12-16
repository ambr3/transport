/**
 * Seclusa Transport — Cloudflare Worker passphrase-gated caching proxy.
 *
 * Purpose:
 *   - Enforces a shared passphrase (X-Access-Key header) server-side before
 *     making any upstream request to adsb.lol or railinfo.uk.
 *   - Adds strict CORS headers only for origins listed in ALLOWED_ORIGINS.
 *   - Caches plane circles (map centre, up to 250 NM) and one whole-GB train
 *     snapshot across friends and family so upstream fair-use limits are respected.
 *   - Optional ADSB_API_KEY secret sends x-api-key to adsb.lol so your quota is
 *     independent of shared Cloudflare egress IPs.
 *
 * Secrets (set via `wrangler secret put` or Cloudflare Dashboard — never commit):
 *   - ACCESS_PASSPHRASE   (required) Shared friends-and-family passphrase
 *   - ADSB_API_KEY        (optional) Free key from https://www.adsb.lol/mmb
 *
 * Non-secret vars (wrangler.toml or Dashboard):
 *   - ALLOWED_ORIGINS     (required) Comma-separated GitHub Pages / app origins
 *   - PLANE_CACHE_TTL_SEC (optional, default 60, clamped 30..600)
 *   - TRAIN_CACHE_TTL_SEC (optional, default 30, clamped 20..300)
 *   - PLANE_DAILY_MAX     (optional, default 450 keyless / 900 with ADSB_API_KEY)
 */

const ADSB_POINT_URL = "https://api.adsb.lol/v2/point";
const ADSB_MAX_NM = 250;
const RAILINFO_GB_URL = "https://api.railinfo.uk/map/trains";
const RAILINFO_STATIONS_URL = "https://api.railinfo.uk/stations";
const RAILINFO_BOARD_URL = "https://api.railinfo.uk/boards";
const BUSTIMES_VEHICLES_URL = "https://bustimes.org/vehicles.json";
const BUSTIMES_STOPS_URL = "https://bustimes.org/stops.json";
const BUSTIMES_TIMES_URL = "https://bustimes.org/stops";
const BUSTIMES_TRIP_URL = "https://bustimes.org/api/trips";
const OVERPASS_URLS = [
  "https://overpass-api.de/api/interpreter",
  "https://lz4.overpass-api.de/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const WORKER_USER_AGENT = "SeclusaTransport-Worker/0.1 (+https://github.com/ambr3/transport)";
const STALE_MAX_MS = 5 * 60 * 1000;
const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;
const MAX_BOARD_BYTES = 1 * 1024 * 1024;
const MAX_PATHS_BYTES = 4 * 1024 * 1024;
const MAX_PATH_FEATURES = 800;
const MAX_PATH_COORDS = 400;
const MAX_PATHS_BBOX_AREA = 0.18;
const MAX_PLACES_BYTES = 3 * 1024 * 1024;
const MAX_PLACE_FEATURES = 250;
const MAX_PLACES_BBOX_AREA = 0.12;
const MAX_GEOCODE_BYTES = 512 * 1024;
const MAX_GEOCODE_RESULTS = 8;
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const PHOTON_URL = "https://photon.komoot.io/api/";
const PLACE_KIND_SET = new Set([
  "restaurant",
  "cafe",
  "fast_food",
  "pub",
  "bar",
  "museum",
  "attraction",
  "gallery",
  "viewpoint",
  "park",
]);
const CACHE_ORIGIN = "https://seclusa-transport-cache.internal";
const CRS_RE = /^[A-Za-z]{3}$/;
const ATCO_RE = /^[A-Za-z0-9:_-]{1,64}$/;
const TRIP_ID_RE = /^[0-9]{1,12}$/;
const MAX_BUS_BBOX_AREA = 0.15;

const LOOKUP_WINDOW_MS = 60 * 1000;
const LOOKUP_MAX_PER_WINDOW = 45;

const encoder = new TextEncoder();

export function formatBoardHhmm(raw) {
  if (raw == null) return "";
  const s = String(raw).trim();
  if (s.length === 4 && /^\d{4}$/.test(s)) return `${s.slice(0, 2)}:${s.slice(2)}`;
  if (s.includes("T") && s.length >= 16) return s.slice(11, 16);
  return s;
}

export function boardStatusPlain(row) {
  const cancelled = !!(
    row &&
    (row.cancelled || String(row.status || "").toLowerCase() === "cancelled")
  );
  if (cancelled || String(row.variation_status || "").toUpperCase() === "CANCELLED") {
    return { text: "Cancelled", cancelled: true, lateMin: null };
  }
  let delayVal = null;
  if (typeof row.variation_min === "number" && Number.isFinite(row.variation_min)) {
    delayVal = Math.round(row.variation_min);
  }
  const varSt = String(row.variation_status || "").toUpperCase();
  if (varSt === "ON_TIME" || delayVal === 0) {
    return { text: "On time", cancelled: false, lateMin: 0 };
  }
  if (delayVal != null && delayVal > 0) {
    return { text: `${delayVal} min late`, cancelled: false, lateMin: delayVal };
  }
  if (delayVal != null && delayVal < 0) {
    return { text: `${Math.abs(delayVal)} min early`, cancelled: false, lateMin: delayVal };
  }
  const st = String(row.status || "").trim().replace(/_/g, " ");
  if (st) {
    return {
      text: st.charAt(0).toUpperCase() + st.slice(1),
      cancelled: false,
      lateMin: delayVal,
    };
  }
  return { text: "Scheduled", cancelled: false, lateMin: delayVal };
}

export function normalizeBoardPayload(payload, fallbackKind) {
  if (payload && Array.isArray(payload.rows)) {
    const kind =
      payload.kind === "arrivals" ? "arrivals" : payload.kind === "bus" ? "bus" : "departures";
    return {
      crs: String(payload.crs || "").toUpperCase(),
      name: String(payload.name || payload.crs || "").trim(),
      kind,
      date: String(payload.date || ""),
      rows: payload.rows.slice(0, 40),
      source: String(payload.source || "railinfo.uk"),
    };
  }
  const data = payload && typeof payload === "object" ? payload : {};
  const kind = fallbackKind === "arrivals" ? "arrivals" : "departures";
  const raw = Array.isArray(data.departures)
    ? data.departures
    : Array.isArray(data[kind])
      ? data[kind]
      : [];
  const rows = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const st = boardStatusPlain(item);
    let platform = item.live_platform;
    if (platform == null || String(platform).trim() === "") platform = item.sched_platform;
    const platformS =
      platform != null && String(platform).trim() !== "" ? String(platform).trim() : null;
    const timeS = formatBoardHhmm(item.public_dep || item.etd || item.eta);
    rows.push({
      id: String(
        item.live_train_id || item.signalling_id || `${timeS}-${item.destination || ""}`
      ),
      time: timeS,
      expected: formatBoardHhmm(item.etd || item.eta) || null,
      platform: platformS,
      destination: String(item.destination || "").trim() || null,
      origin: String(item.origin || "").trim() || null,
      operator: String(item.operator || "").trim() || null,
      statusText: st.text,
      cancelled: st.cancelled,
      lateMin: st.lateMin,
    });
    if (rows.length >= 40) break;
  }
  return {
    crs: String(data.crs || "").toUpperCase(),
    name: String(data.name || data.crs || "").trim(),
    kind,
    date: String(data.date || ""),
    rows,
    source: "railinfo.uk",
  };
}

const PATH_DESIGNATION_KIND = {
  public_footpath: "footpath",
  public_bridleway: "bridleway",
  restricted_byway: "restricted_byway",
  byway_open_to_all_traffic: "boat",
};

function pathCoordsFromGeometry(geom) {
  if (!Array.isArray(geom)) return [];
  const out = [];
  for (const pt of geom) {
    if (!pt || typeof pt !== "object") continue;
    if (typeof pt.lat === "number" && typeof pt.lon === "number") {
      out.push([pt.lat, pt.lon]);
    }
    if (out.length >= MAX_PATH_COORDS) break;
  }
  return out;
}

/** Keep only the headsign and each stop with its four time strings. */
export function normalizeBusTrip(payload) {
  const data = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const times = Array.isArray(data.times) ? data.times.slice(0, 300) : [];
  const keys = ["aimed_arrival_time", "aimed_departure_time", "expected_arrival_time", "expected_departure_time"];
  const out = [];
  for (const item of times) {
    if (!item || typeof item !== "object") continue;
    const stop = item.stop && typeof item.stop === "object" ? item.stop : {};
    const row = {
      name: String(stop.name || "").slice(0, 120),
      atco: String(stop.atco_code || "").slice(0, 64),
    };
    for (const key of keys) {
      const val = item[key];
      row[key] = typeof val === "string" && val.length <= 16 ? val : null;
    }
    out.push(row);
  }
  return {
    id: Number.isInteger(data.id) ? data.id : null,
    headsign: String(data.headsign || "").slice(0, 120),
    times: out,
    source: "bustimes.org",
  };
}

export function normalizeOverpassPaths(payload) {
  const data = payload && typeof payload === "object" ? payload : {};
  const elements = Array.isArray(data.elements) ? data.elements : [];
  const out = [];
  const seen = new Set();
  const wayCoords = new Map();
  for (const el of elements) {
    if (!el || el.type !== "way" || el.id == null) continue;
    const coords = pathCoordsFromGeometry(el.geometry);
    if (coords.length >= 2) wayCoords.set(el.id, coords);
  }
  for (const el of elements) {
    if (!el || typeof el !== "object") continue;
    const etype = String(el.type || "");
    const tags = el.tags && typeof el.tags === "object" ? el.tags : {};
    if (etype === "way") {
      const des = String(tags.designation || "").trim().toLowerCase();
      let kind = PATH_DESIGNATION_KIND[des] || null;
      if (!kind) {
        const hwy = String(tags.highway || "").trim().toLowerCase();
        if (hwy === "cycleway") kind = "cycleway";
        else if (hwy === "bridleway") kind = "bridleway";
        else if (hwy === "footway" || hwy === "path") kind = "footpath";
      }
      if (!kind) continue;
      const coords = pathCoordsFromGeometry(el.geometry);
      if (coords.length < 2) continue;
      const fid = `way-${el.id}`;
      if (seen.has(fid)) continue;
      seen.add(fid);
      const name = String(tags.name || tags.ref || tags.prow_ref || "").trim();
      out.push({
        id: fid,
        kind,
        name: name || null,
        network: null,
        coords,
      });
    } else if (etype === "relation") {
      const network = String(tags.network || "").trim().toLowerCase();
      if (!["icn", "ncn", "rcn", "lcn"].includes(network)) continue;
      const members = Array.isArray(el.members) ? el.members : [];
      const name = String(tags.name || tags.ref || network.toUpperCase()).trim();
      members.forEach((mem, mi) => {
        if (!mem || mem.type !== "way") return;
        let coords = pathCoordsFromGeometry(mem.geometry);
        if (coords.length < 2 && mem.ref != null && wayCoords.has(mem.ref)) {
          coords = wayCoords.get(mem.ref);
        }
        if (coords.length < 2) return;
        const fid = `rel-${el.id}-way-${mem.ref != null ? mem.ref : mi}`;
        if (seen.has(fid)) return;
        seen.add(fid);
        out.push({
          id: fid,
          kind: "cycle_route",
          name: name || null,
          network,
          coords,
        });
      });
    }
    if (out.length >= MAX_PATH_FEATURES) break;
  }
  return out.slice(0, MAX_PATH_FEATURES);
}

function overpassBbox(south, west, north, east) {
  return `${south.toFixed(5)},${west.toFixed(5)},${north.toFixed(5)},${east.toFixed(5)}`;
}

function buildOverpassWaysQuery(south, west, north, east) {
  const bbox = overpassBbox(south, west, north, east);
  return `
[out:json][timeout:25];
(
  way["designation"="public_footpath"](${bbox});
  way["designation"="public_bridleway"](${bbox});
  way["designation"="restricted_byway"](${bbox});
  way["designation"="byway_open_to_all_traffic"](${bbox});
  way["highway"="footway"](${bbox});
  way["highway"="path"](${bbox});
  way["highway"="bridleway"](${bbox});
  way["highway"="cycleway"](${bbox});
);
out geom;
`.trim();
}

function buildOverpassCycleRoutesQuery(south, west, north, east) {
  const bbox = overpassBbox(south, west, north, east);
  return `
[out:json][timeout:25];
relation["type"="route"]["route"="bicycle"]["network"~"^(icn|ncn|rcn|lcn)$"](${bbox});
out geom(${bbox});
`.trim();
}

function buildOverpassPathsQuery(south, west, north, east) {
  const bbox = overpassBbox(south, west, north, east);
  return `
[out:json][timeout:25];
(
  way["designation"="public_footpath"](${bbox});
  way["designation"="public_bridleway"](${bbox});
  way["designation"="restricted_byway"](${bbox});
  way["designation"="byway_open_to_all_traffic"](${bbox});
  way["highway"="footway"](${bbox});
  way["highway"="path"](${bbox});
  way["highway"="bridleway"](${bbox});
  way["highway"="cycleway"](${bbox});
);
out geom;
relation["type"="route"]["route"="bicycle"]["network"~"^(icn|ncn|rcn|lcn)$"](${bbox});
out geom(${bbox});
`.trim();
}

function buildOverpassPlacesQuery(south, west, north, east) {
  const bbox = overpassBbox(south, west, north, east);
  return `
[out:json][timeout:25];
(
  node["amenity"~"^(restaurant|cafe|fast_food|pub|bar)$"]["name"](${bbox});
  node["tourism"~"^(museum|attraction|gallery|viewpoint)$"]["name"](${bbox});
  node["leisure"="park"]["name"](${bbox});
  way["amenity"~"^(restaurant|cafe|fast_food|pub|bar)$"]["name"](${bbox});
  way["tourism"~"^(museum|attraction|gallery|viewpoint)$"]["name"](${bbox});
  way["leisure"="park"]["name"](${bbox});
);
out center tags;
`.trim();
}

function placeKindFromTags(tags) {
  const amenity = String(tags.amenity || "").trim().toLowerCase();
  if (PLACE_KIND_SET.has(amenity)) return amenity;
  const tourism = String(tags.tourism || "").trim().toLowerCase();
  if (PLACE_KIND_SET.has(tourism)) return tourism;
  const leisure = String(tags.leisure || "").trim().toLowerCase();
  if (leisure === "park") return "park";
  return null;
}

function placeLatLon(el) {
  if (typeof el.lat === "number" && typeof el.lon === "number") {
    return { lat: el.lat, lon: el.lon };
  }
  if (el.center && typeof el.center.lat === "number" && typeof el.center.lon === "number") {
    return { lat: el.center.lat, lon: el.center.lon };
  }
  return null;
}

export function normalizeOverpassPlaces(payload) {
  const data = payload && typeof payload === "object" ? payload : {};
  const elements = Array.isArray(data.elements) ? data.elements : [];
  const out = [];
  const seen = new Set();
  for (const el of elements) {
    if (!el || typeof el !== "object") continue;
    const tags = el.tags && typeof el.tags === "object" ? el.tags : {};
    const kind = placeKindFromTags(tags);
    if (!kind) continue;
    const name = String(tags.name || "").trim();
    if (!name) continue;
    const ll = placeLatLon(el);
    if (!ll) continue;
    if (ll.lat < -90 || ll.lat > 90 || ll.lon < -180 || ll.lon > 180) continue;
    const etype = String(el.type || "node");
    const fid = `${etype}-${el.id}`;
    if (seen.has(fid)) continue;
    seen.add(fid);
    const cuisine = String(tags.cuisine || "").trim().replace(/;/g, ", ") || null;
    const phone = String(tags.phone || tags["contact:phone"] || "").trim() || null;
    const website = String(tags.website || tags["contact:website"] || "").trim() || null;
    out.push({
      id: fid,
      kind,
      name: name.slice(0, 120),
      lat: ll.lat,
      lon: ll.lon,
      cuisine: cuisine ? cuisine.slice(0, 80) : null,
      phone: phone ? phone.slice(0, 60) : null,
      website: website ? website.slice(0, 200) : null,
    });
    if (out.length >= MAX_PLACE_FEATURES) break;
  }
  return out.slice(0, MAX_PLACE_FEATURES);
}

function geocodeZoomForType(kind, osmType) {
  const k = String(kind || "").toLowerCase();
  if (["country", "state", "region"].includes(k)) return 6;
  if (["county", "province"].includes(k)) return 8;
  if (["city", "town", "municipality", "borough"].includes(k)) return 11;
  if (["village", "suburb", "neighbourhood", "quarter", "hamlet"].includes(k)) return 13;
  if (osmType === "way" || osmType === "relation") return 12;
  return 12;
}

export function normalizeNominatimResults(payload) {
  const rows = Array.isArray(payload) ? payload : [];
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object") continue;
    const lat = Number(row.lat);
    const lon = Number(row.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    const label = String(row.display_name || "").trim();
    if (!label) continue;
    const osmType = String(row.osm_type || "").trim().toLowerCase() || null;
    const kind = String(row.type || row.class || "place").trim() || "place";
    out.push({
      id: `nom-${osmType || "x"}-${row.osm_id != null ? row.osm_id : i}`,
      label: label.slice(0, 160),
      lat,
      lon,
      zoom: geocodeZoomForType(kind, osmType),
      kind: kind.slice(0, 40),
    });
    if (out.length >= MAX_GEOCODE_RESULTS) break;
  }
  return out;
}

export function normalizePhotonResults(payload) {
  const data = payload && typeof payload === "object" ? payload : {};
  const features = Array.isArray(data.features) ? data.features : [];
  const out = [];
  for (let i = 0; i < features.length; i++) {
    const feat = features[i];
    if (!feat || typeof feat !== "object") continue;
    const geom = feat.geometry && typeof feat.geometry === "object" ? feat.geometry : {};
    const coords = Array.isArray(geom.coordinates) ? geom.coordinates : [];
    if (coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    const props = feat.properties && typeof feat.properties === "object" ? feat.properties : {};
    const name = String(props.name || "").trim();
    const city = String(props.city || props.town || props.village || "").trim();
    const state = String(props.state || "").trim();
    const country = String(props.country || "").trim();
    const parts = [name, city, state, country].filter(Boolean);
    if (!parts.length) continue;
    const osmType = String(props.osm_type || "").trim().toLowerCase() || null;
    const kind = String(props.type || props.osm_value || "place").trim() || "place";
    out.push({
      id: `pho-${osmType || "x"}-${props.osm_id != null ? props.osm_id : i}`,
      label: parts.join(", ").slice(0, 160),
      lat,
      lon,
      zoom: geocodeZoomForType(kind, osmType),
      kind: kind.slice(0, 40),
    });
    if (out.length >= MAX_GEOCODE_RESULTS) break;
  }
  return out;
}

function parsePlaneCircle(url) {
  const latRaw = url.searchParams.get("lat");
  const lonRaw = url.searchParams.get("lon");
  const distRaw = url.searchParams.get("dist");
  // Number(null) === 0, so missing params must stay nullish — not a Gulf of Guinea circle.
  if (latRaw == null || lonRaw == null || latRaw === "" || lonRaw === "") {
    return { lat: 54.0, lon: -2.2, dist: ADSB_MAX_NM };
  }
  const lat = Number(latRaw);
  const lon = Number(lonRaw);
  let dist = distRaw == null || distRaw === "" ? ADSB_MAX_NM : Number(distRaw);
  if (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  ) {
    if (!Number.isFinite(dist)) dist = ADSB_MAX_NM;
    dist = Math.max(10, Math.min(ADSB_MAX_NM, Math.round(dist)));
    return { lat, lon, dist };
  }
  // Tests and old clients: fixed UK circle.
  return { lat: 54.0, lon: -2.2, dist: ADSB_MAX_NM };
}

function planeFeedKey(circle) {
  return (
    "planes:" +
    circle.lat.toFixed(1) +
    ":" +
    circle.lon.toFixed(1) +
    ":" +
    String(circle.dist)
  );
}

function ensureFeedSlot(mem, feedKey) {
  if (!mem[feedKey]) {
    mem[feedKey] = { body: null, fetchedAt: 0, backoffUntil: 0, dayKey: "", dayCount: 0 };
  }
  // Never evict the slot we just handed out (a new slot has fetchedAt 0 and would sort first).
  const keys = Object.keys(mem).filter((k) => k.startsWith("planes:") && k !== feedKey);
  if (keys.length > 23) {
    keys
      .sort((a, b) => (mem[a].fetchedAt || 0) - (mem[b].fetchedAt || 0))
      .slice(0, keys.length - 23)
      .forEach((k) => {
        delete mem[k];
      });
  }
  return mem[feedKey];
}

export function parseAllowedOrigins(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter((s) => /^https?:\/\/[^/\s]+$/i.test(s));
}

/** Number from a query parameter; a missing or empty value is NaN (Number(null) would be 0). */
function numParam(url, name) {
  const raw = url.searchParams.get(name);
  if (raw == null || String(raw).trim() === "") return NaN;
  return Number(raw);
}

function safeDecode(raw) {
  try {
    return decodeURIComponent(raw || "");
  } catch (err) {
    return "";
  }
}

export function clampInt(raw, fallback, min, max) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Constant-time string comparison via SHA-256 digests so input length or prefix
 * timing cannot leak information about the passphrase.
 */
export async function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) return false;
  const [da, db] = await Promise.all([
    subtle.digest("SHA-256", encoder.encode(a)),
    subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

export function buildCorsHeaders(origin, allowedOrigins) {
  const headers = {
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  };
  if (origin && allowedOrigins.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "X-Access-Key";
    headers["Access-Control-Expose-Headers"] =
      "X-Seclusa-Stale, X-Seclusa-Notice, X-Seclusa-Cached-At, Retry-After";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

function headerSafe(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").slice(0, 180);
}

function jsonResponse(payload, status, extraHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function parseRetryAfterMs(headerVal, fallbackMs) {
  if (!headerVal) return fallbackMs;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(600_000, Math.max(30_000, Math.round(seconds * 1000)));
  }
  return fallbackMs;
}

function endpointKey(urlString) {
  const u = new URL(urlString);
  if (u.username || u.password) throw new Error("Upstream URL rejected");
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Upstream URL rejected");
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return `${u.protocol}//${u.hostname}:${port}`;
}

export async function fetchChecked(fetchImpl, url, headers, options = {}) {
  const originKey = endpointKey(url);
  let current = url;
  const method = options.method === "POST" ? "POST" : "GET";
  const body = method === "POST" ? options.body || null : null;
  for (let hop = 0; hop < 4; hop += 1) {
    const upstream = await fetchImpl(current, {
      method,
      headers,
      body,
      redirect: "manual",
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      const loc = upstream.headers.get("Location");
      if (!loc) throw new Error("Upstream redirect rejected");
      const next = new URL(loc, current);
      if (endpointKey(next.toString()) !== originKey) throw new Error("Upstream redirect rejected");
      current = next.toString();
      continue;
    }
    return upstream;
  }
  throw new Error("Upstream redirect rejected");
}

export function createWorkerHandler(deps = {}) {
  const fetchImpl = deps.fetchImpl || ((...args) => globalThis.fetch(...args));
  const nowFn = deps.nowFn || (() => Date.now());
  const getCache =
    deps.getCache ||
    (() => (typeof caches !== "undefined" && caches && caches.default ? caches.default : null));

  const mem = {
    planes: { body: null, fetchedAt: 0, backoffUntil: 0, dayKey: "", dayCount: 0 },
    trains: { body: null, fetchedAt: 0, backoffUntil: 0, dayKey: "", dayCount: 0 },
  };
  let lastNominatimAt = 0;
  const inflight = {
    planes: null,
    trains: null,
  };

  async function readEdgeCache(feedKey, ttlMs, nowMs) {
    const cache = getCache();
    if (!cache) return null;
    try {
      const cached = await cache.match(new Request(`${CACHE_ORIGIN}/v1/${feedKey}`));
      if (!cached) return null;
      const ts = Number(cached.headers.get("X-Cached-At") || "0");
      if (!Number.isFinite(ts) || ts <= 0) return null;
      const age = nowMs - ts;
      if (age >= 0 && age < ttlMs) {
        const body = await cached.text();
        return { body, fetchedAt: ts };
      }
    } catch {
      /* Ignore edge cache read failures; fall through to upstream. */
    }
    return null;
  }

  async function writeEdgeCache(feedKey, body, fetchedAt, ttlSec) {
    const cache = getCache();
    if (!cache) return;
    try {
      const resp = new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${ttlSec}`,
          "X-Cached-At": String(fetchedAt),
        },
      });
      await cache.put(new Request(`${CACHE_ORIGIN}/v1/${feedKey}`), resp);
    } catch {
      /* Edge cache writes are best-effort. */
    }
  }

  async function fetchCachedFeed({ feedKey, url, ttlSec, dailyMax, extraUpstreamHeaders, daySlotKey }) {
    const nowMs = nowFn();
    const ttlMs = ttlSec * 1000;
    const slot = ensureFeedSlot(mem, feedKey);
    const daySlot = daySlotKey ? ensureFeedSlot(mem, daySlotKey) : slot;

    // 1. Fresh in-memory isolate cache
    if (slot.body && nowMs - slot.fetchedAt < ttlMs) {
      return { status: 200, body: slot.body, fetchedAt: slot.fetchedAt, stale: false, notice: "" };
    }

    // 2. Fresh Cloudflare edge cache (shared across isolates in same PoP)
    const edgeHit = await readEdgeCache(feedKey, ttlMs, nowMs);
    if (edgeHit) {
      slot.body = edgeHit.body;
      slot.fetchedAt = edgeHit.fetchedAt;
      return { status: 200, body: edgeHit.body, fetchedAt: edgeHit.fetchedAt, stale: false, notice: "" };
    }

    // 3. Respect upstream 429 backoff
    if (nowMs < slot.backoffUntil) {
      const waitSec = Math.max(1, Math.ceil((slot.backoffUntil - nowMs) / 1000));
      const msg = `Rate-limited by upstream; retrying in ${waitSec}s`;
      if (slot.body && nowMs - slot.fetchedAt < STALE_MAX_MS) {
        return { status: 200, body: slot.body, fetchedAt: slot.fetchedAt, stale: true, notice: msg };
      }
      return { status: 429, error: msg, retryAfter: waitSec };
    }

    // 4. Soft daily upstream cap seatbelt (UTC day) — shared for all plane circles
    const today = utcDayKey(nowMs);
    if (daySlot.dayKey !== today) {
      daySlot.dayKey = today;
      daySlot.dayCount = 0;
    }
    if (dailyMax > 0 && daySlot.dayCount >= dailyMax) {
      const msg = "Daily upstream budget reached for today";
      if (slot.body && nowMs - slot.fetchedAt < STALE_MAX_MS) {
        return { status: 200, body: slot.body, fetchedAt: slot.fetchedAt, stale: true, notice: msg };
      }
      return { status: 429, error: msg, retryAfter: 300 };
    }

    // 5. Coalesce concurrent upstream fetches
    if (!inflight[feedKey]) {
      inflight[feedKey] = (async () => {
        try {
          const reqHeaders = {
            "User-Agent": WORKER_USER_AGENT,
            "Accept": "application/json",
            ...extraUpstreamHeaders,
          };
          const upstream = await fetchChecked(fetchImpl, url, reqHeaders);
          if (upstream.status === 429) {
            const backoffMs = parseRetryAfterMs(upstream.headers.get("Retry-After"), 60_000);
            slot.backoffUntil = nowFn() + backoffMs;
            const waitSec = Math.max(1, Math.ceil(backoffMs / 1000));
            const msg = `Rate-limited by upstream; retrying in ${waitSec}s`;
            if (slot.body && nowFn() - slot.fetchedAt < STALE_MAX_MS) {
              return { status: 200, body: slot.body, fetchedAt: slot.fetchedAt, stale: true, notice: msg };
            }
            return { status: 429, error: msg, retryAfter: waitSec };
          }
          if (!upstream.ok) {
            const msg = `Upstream returned HTTP ${upstream.status}`;
            if (slot.body && nowFn() - slot.fetchedAt < STALE_MAX_MS) {
              return { status: 200, body: slot.body, fetchedAt: slot.fetchedAt, stale: true, notice: `Cached snapshot (${msg})` };
            }
            return { status: 502, error: msg };
          }

          const body = await upstream.text();
          if (body.length > MAX_UPSTREAM_BYTES) {
            return { status: 502, error: "Upstream payload exceeded size limit" };
          }
          // Sanity-check JSON object structure before caching
          const trimmed = body.trimStart();
          if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
            return { status: 502, error: "Unexpected upstream payload" };
          }

          const fetchedAt = nowFn();
          slot.body = body;
          slot.fetchedAt = fetchedAt;
          slot.backoffUntil = 0;
          if (dailyMax > 0) daySlot.dayCount += 1;
          await writeEdgeCache(feedKey, body, fetchedAt, ttlSec);
          return { status: 200, body, fetchedAt, stale: false, notice: "" };
        } catch (err) {
          const msg = err && err.message ? err.message : "Upstream fetch failed";
          if (slot.body && nowFn() - slot.fetchedAt < STALE_MAX_MS) {
            return { status: 200, body: slot.body, fetchedAt: slot.fetchedAt, stale: true, notice: `Cached snapshot (${msg})` };
          }
          return { status: 502, error: msg };
        } finally {
          inflight[feedKey] = null;
        }
      })();
    }

    return inflight[feedKey];
  }

  const AUTH_WINDOW_MS = 10 * 60 * 1000;
  const AUTH_MAX_FAILS = 30;
  const authFails = new Map();
  const lookupHits = new Map();

  function pruneHitMap(map, key, nowMs, windowMs) {
    const recent = (map.get(key) || []).filter((t) => nowMs - t < windowMs);
    if (recent.length) map.set(key, recent);
    else map.delete(key);
    return recent;
  }

  function lookupBlocked(key, nowMs) {
    const recent = pruneHitMap(lookupHits, key, nowMs, LOOKUP_WINDOW_MS);
    return recent.length >= LOOKUP_MAX_PER_WINDOW;
  }

  function noteLookup(key, nowMs) {
    if (lookupHits.size > 500) {
      for (const [k] of lookupHits) pruneHitMap(lookupHits, k, nowMs, LOOKUP_WINDOW_MS);
    }
    const recent = pruneHitMap(lookupHits, key, nowMs, LOOKUP_WINDOW_MS);
    recent.push(nowMs);
    lookupHits.set(key, recent);
  }

  function clientKey(request) {
    return (request.headers.get("CF-Connecting-IP") || "unknown").slice(0, 64);
  }

  function authBlocked(key, nowMs) {
    const recent = (authFails.get(key) || []).filter((t) => nowMs - t < AUTH_WINDOW_MS);
    if (recent.length) {
      authFails.set(key, recent);
    } else {
      authFails.delete(key);
    }
    return recent.length >= AUTH_MAX_FAILS;
  }

  function noteAuthFail(key, nowMs) {
    if (authFails.size > 500) {
      for (const [k, times] of authFails) {
        const kept = times.filter((t) => nowMs - t < AUTH_WINDOW_MS);
        if (kept.length) authFails.set(k, kept);
        else authFails.delete(k);
      }
    }
    const recent = (authFails.get(key) || []).filter((t) => nowMs - t < AUTH_WINDOW_MS);
    recent.push(nowMs);
    authFails.set(key, recent);
  }

  async function handleRequestInner(request, env = {}) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS || "");
    const cors = buildCorsHeaders(origin, allowedOrigins);

    // Block cross-origin requests from unlisted origins before doing anything else.
    if (!origin || !allowedOrigins.includes(origin)) {
      return jsonResponse({ ok: false, error: "Origin not allowed" }, 403, cors);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method !== "GET") {
      return jsonResponse({ ok: false, error: "Method not allowed" }, 405, cors);
    }

    // Fail closed if passphrase secret has not been set in Cloudflare.
    const expectedPassphrase = typeof env.ACCESS_PASSPHRASE === "string" ? env.ACCESS_PASSPHRASE.trim() : "";
    if (!expectedPassphrase) {
      return jsonResponse({ ok: false, error: "Proxy passphrase not configured" }, 503, cors);
    }

    // Require passphrase header on every API route (never read from URL query string).
    const provided = (request.headers.get("X-Access-Key") || "").trim();
    const who = clientKey(request);
    if (authBlocked(who, nowFn())) {
      return jsonResponse({ ok: false, error: "Too many attempts" }, 429, { ...cors, "Retry-After": "60" });
    }
    const valid = provided.length > 0 && (await constantTimeEqual(provided, expectedPassphrase));
    if (!valid) {
      noteAuthFail(who, nowFn());
      return jsonResponse({ ok: false, error: "Invalid passphrase" }, 401, cors);
    }

    if (url.pathname === "/api/auth") {
      return jsonResponse({ ok: true, modes: ["plane", "bus", "train"] }, 200, cors);
    }

    if (url.pathname === "/api/planes") {
      const circle = parsePlaneCircle(url);
      const ttlSec = clampInt(env.PLANE_CACHE_TTL_SEC, 60, 30, 600);
      const apiKey = typeof env.ADSB_API_KEY === "string" ? env.ADSB_API_KEY.trim() : "";
      const defaultDailyMax = apiKey ? 900 : 450;
      const dailyMax = clampInt(env.PLANE_DAILY_MAX, defaultDailyMax, 0, 50000);
      const extraUpstreamHeaders = apiKey ? { "x-api-key": apiKey } : {};
      const upstreamUrl =
        ADSB_POINT_URL +
        "/" +
        circle.lat.toFixed(4) +
        "/" +
        circle.lon.toFixed(4) +
        "/" +
        String(circle.dist);
      const result = await fetchCachedFeed({
        feedKey: planeFeedKey(circle),
        url: upstreamUrl,
        ttlSec,
        dailyMax,
        extraUpstreamHeaders,
        daySlotKey: "planes",
      });
      if (result.status !== 200) {
        const extra = result.retryAfter ? { "Retry-After": String(result.retryAfter) } : {};
        return jsonResponse({ ok: false, error: result.error }, result.status, { ...cors, ...extra });
      }
      const respHeaders = {
        "Content-Type": "application/json; charset=utf-8",
        "X-Seclusa-Cached-At": new Date(result.fetchedAt).toISOString(),
        ...cors,
      };
      if (result.stale) respHeaders["X-Seclusa-Stale"] = "1";
      if (result.notice) respHeaders["X-Seclusa-Notice"] = headerSafe(result.notice);
      return new Response(result.body, { status: 200, headers: respHeaders });
    }

    if (url.pathname === "/api/trains") {
      const ttlSec = clampInt(env.TRAIN_CACHE_TTL_SEC, 30, 20, 300);
      const result = await fetchCachedFeed({
        feedKey: "trains",
        url: RAILINFO_GB_URL,
        ttlSec,
        dailyMax: 0,
        extraUpstreamHeaders: {},
      });
      if (result.status !== 200) {
        const extra = result.retryAfter ? { "Retry-After": String(result.retryAfter) } : {};
        return jsonResponse({ ok: false, error: result.error }, result.status, { ...cors, ...extra });
      }
      const respHeaders = {
        "Content-Type": "application/json; charset=utf-8",
        "X-Seclusa-Cached-At": new Date(result.fetchedAt).toISOString(),
        ...cors,
      };
      if (result.stale) respHeaders["X-Seclusa-Stale"] = "1";
      if (result.notice) respHeaders["X-Seclusa-Notice"] = headerSafe(result.notice);
      return new Response(result.body, { status: 200, headers: respHeaders });
    }

    const lookupPath =
      url.pathname === "/api/stations" ||
      url.pathname === "/api/paths" ||
      url.pathname === "/api/places" ||
      url.pathname === "/api/geocode" ||
      url.pathname === "/api/buses" ||
      url.pathname === "/api/bus-stops" ||
      /^\/api\/bus-stop\/[^/]+\/times$/.test(url.pathname) ||
      /^\/api\/bus-trip\/[^/]+$/.test(url.pathname) ||
      /^\/api\/boards\/[A-Za-z]{3}\/(departures|arrivals)$/.test(url.pathname);
    if (lookupPath) {
      const lk = clientKey(request);
      if (lookupBlocked(lk, nowFn())) {
        return jsonResponse(
          { ok: false, error: "Too many requests" },
          429,
          { ...cors, "Retry-After": "1" }
        );
      }
      noteLookup(lk, nowFn());
    }

    if (url.pathname === "/api/stations") {
      const q = (url.searchParams.get("q") || "").trim();
      if (q.length < 2) return jsonResponse({ stations: [] }, 200, cors);
      if (q.length > 80) return jsonResponse({ ok: false, error: "Query too long" }, 400, cors);
      try {
        const upstream = await fetchChecked(
          fetchImpl,
          `${RAILINFO_STATIONS_URL}?q=${encodeURIComponent(q)}`,
          { "User-Agent": WORKER_USER_AGENT, Accept: "application/json" }
        );
        if (!upstream.ok) {
          return jsonResponse({ ok: false, error: `Upstream returned HTTP ${upstream.status}` }, 502, cors);
        }
        const body = await upstream.text();
        if (body.length > MAX_BOARD_BYTES) {
          return jsonResponse({ ok: false, error: "Upstream payload exceeded size limit" }, 502, cors);
        }
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch (err) {
          return jsonResponse({ ok: false, error: "Unexpected upstream payload" }, 502, cors);
        }
        const rows = Array.isArray(parsed) ? parsed : [];
        const stations = [];
        const seen = new Set();
        for (const item of rows) {
          if (!item || typeof item !== "object") continue;
          const crs = String(item.crs || "").trim().toUpperCase();
          if (!CRS_RE.test(crs) || seen.has(crs)) continue;
          seen.add(crs);
          stations.push({
            crs,
            name: String(item.description || item.name || crs).trim(),
            kind: String(item.kind || "rail"),
            tiploc: item.tiploc ? String(item.tiploc) : null,
          });
          if (stations.length >= 20) break;
        }
        return jsonResponse({ stations }, 200, cors);
      } catch (err) {
        const msg = err && err.message ? err.message : "Station search failed";
        return jsonResponse({ ok: false, error: msg }, 502, cors);
      }
    }

    const boardMatch = url.pathname.match(/^\/api\/boards\/([A-Za-z]{3})\/(departures|arrivals)$/);
    if (boardMatch) {
      const crs = boardMatch[1].toUpperCase();
      const kind = boardMatch[2];
      const limit = clampInt(url.searchParams.get("limit"), 20, 1, 40);
      try {
        const upstream = await fetchChecked(
          fetchImpl,
          `${RAILINFO_BOARD_URL}/${crs}/${kind}?limit=${limit}`,
          { "User-Agent": WORKER_USER_AGENT, Accept: "application/json" }
        );
        if (!upstream.ok) {
          return jsonResponse({ ok: false, error: `Upstream returned HTTP ${upstream.status}` }, 502, cors);
        }
        const body = await upstream.text();
        if (body.length > MAX_BOARD_BYTES) {
          return jsonResponse({ ok: false, error: "Upstream payload exceeded size limit" }, 502, cors);
        }
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          return jsonResponse({ ok: false, error: "Unexpected upstream payload" }, 502, cors);
        }
        const board = normalizeBoardPayload(parsed, kind);
        return jsonResponse(board, 200, cors);
      } catch (err) {
        const msg = err && err.message ? err.message : "Board lookup failed";
        return jsonResponse({ ok: false, error: msg }, 502, cors);
      }
    }

    if (url.pathname === "/api/buses") {
      const xmin = numParam(url, "xmin");
      const ymin = numParam(url, "ymin");
      const xmax = numParam(url, "xmax");
      const ymax = numParam(url, "ymax");
      if (
        ![xmin, ymin, xmax, ymax].every((n) => Number.isFinite(n)) ||
        !(ymin < ymax && xmin < xmax) ||
        ymin < -90 ||
        ymax > 90 ||
        xmin < -180 ||
        xmax > 180
      ) {
        return jsonResponse({ ok: false, error: "Invalid bbox" }, 400, cors);
      }
      const area = (ymax - ymin) * (xmax - xmin);
      if (area <= 0 || area > MAX_BUS_BBOX_AREA) {
        return jsonResponse({ ok: false, error: "Zoom in to view live buses" }, 400, cors);
      }
      try {
        const upstreamUrl =
          `${BUSTIMES_VEHICLES_URL}?xmin=${xmin.toFixed(4)}&ymin=${ymin.toFixed(4)}` +
          `&xmax=${xmax.toFixed(4)}&ymax=${ymax.toFixed(4)}`;
        const upstream = await fetchChecked(
          fetchImpl,
          upstreamUrl,
          { "User-Agent": WORKER_USER_AGENT, Accept: "application/json" }
        );
        if (!upstream.ok) {
          return jsonResponse({ ok: false, error: `Upstream returned HTTP ${upstream.status}` }, 502, cors);
        }
        const body = await upstream.text();
        if (body.length > MAX_BOARD_BYTES) {
          return jsonResponse({ ok: false, error: "Upstream payload exceeded size limit" }, 502, cors);
        }
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          return jsonResponse({ ok: false, error: "Unexpected upstream payload" }, 502, cors);
        }
        const vehicles = Array.isArray(parsed) ? parsed : [];
        return jsonResponse({ vehicles, source: "bustimes.org", count: vehicles.length }, 200, cors);
      } catch (err) {
        const msg = err && err.message ? err.message : "Bus lookup failed";
        return jsonResponse({ ok: false, error: msg }, 502, cors);
      }
    }

    if (url.pathname === "/api/bus-stops") {
      const west = numParam(url, "west");
      const south = numParam(url, "south");
      const east = numParam(url, "east");
      const north = numParam(url, "north");
      if (
        ![west, south, east, north].every((n) => Number.isFinite(n)) ||
        !(south < north && west < east) ||
        south < -90 ||
        north > 90 ||
        west < -180 ||
        east > 180
      ) {
        return jsonResponse({ ok: false, error: "Invalid bbox" }, 400, cors);
      }
      const area = (north - south) * (east - west);
      if (area <= 0 || area > MAX_BUS_BBOX_AREA) {
        return jsonResponse({ ok: false, error: "Bus stop search area is too large — zoom in" }, 400, cors);
      }
      try {
        const upstreamUrl =
          `${BUSTIMES_STOPS_URL}?xmin=${west.toFixed(5)}&ymin=${south.toFixed(5)}` +
          `&xmax=${east.toFixed(5)}&ymax=${north.toFixed(5)}`;
        const upstream = await fetchChecked(
          fetchImpl,
          upstreamUrl,
          { "User-Agent": WORKER_USER_AGENT, Accept: "application/json" }
        );
        if (!upstream.ok) {
          return jsonResponse({ ok: false, error: `Upstream returned HTTP ${upstream.status}` }, 502, cors);
        }
        const body = await upstream.text();
        if (body.length > MAX_BOARD_BYTES) {
          return jsonResponse({ ok: false, error: "Upstream payload exceeded size limit" }, 502, cors);
        }
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          return jsonResponse({ ok: false, error: "Unexpected upstream payload" }, 502, cors);
        }
        return jsonResponse({ stops: parsed, source: "bustimes.org" }, 200, cors);
      } catch (err) {
        const msg = err && err.message ? err.message : "Bus stop search failed";
        return jsonResponse({ ok: false, error: msg }, 502, cors);
      }
    }

    const busTimesMatch = url.pathname.match(/^\/api\/bus-stop\/([^/]+)\/times$/);
    if (busTimesMatch) {
      const atco = safeDecode(busTimesMatch[1]).trim();
      if (!ATCO_RE.test(atco) || atco.includes("..") || atco.includes("/")) {
        return jsonResponse({ ok: false, error: "Invalid bus stop code" }, 400, cors);
      }
      try {
        const upstream = await fetchChecked(
          fetchImpl,
          `${BUSTIMES_TIMES_URL}/${encodeURIComponent(atco)}/times.json`,
          { "User-Agent": WORKER_USER_AGENT, Accept: "application/json" }
        );
        if (!upstream.ok) {
          return jsonResponse({ ok: false, error: `Upstream returned HTTP ${upstream.status}` }, 502, cors);
        }
        const body = await upstream.text();
        if (body.length > MAX_BOARD_BYTES) {
          return jsonResponse({ ok: false, error: "Upstream payload exceeded size limit" }, 502, cors);
        }
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          return jsonResponse({ ok: false, error: "Unexpected upstream payload" }, 502, cors);
        }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const name = (url.searchParams.get("name") || "").trim();
          if (name && name.length <= 120 && !parsed.name) parsed.name = name;
        }
        return jsonResponse(parsed, 200, cors);
      } catch (err) {
        const msg = err && err.message ? err.message : "Bus times lookup failed";
        return jsonResponse({ ok: false, error: msg }, 502, cors);
      }
    }

    const busTripMatch = url.pathname.match(/^\/api\/bus-trip\/([^/]+)$/);
    if (busTripMatch) {
      const trip = safeDecode(busTripMatch[1]).trim();
      if (!TRIP_ID_RE.test(trip)) {
        return jsonResponse({ ok: false, error: "Invalid bus trip id" }, 400, cors);
      }
      try {
        const upstream = await fetchChecked(
          fetchImpl,
          `${BUSTIMES_TRIP_URL}/${trip}/`,
          { "User-Agent": WORKER_USER_AGENT, Accept: "application/json" }
        );
        if (!upstream.ok) {
          return jsonResponse({ ok: false, error: `Upstream returned HTTP ${upstream.status}` }, 502, cors);
        }
        const body = await upstream.text();
        if (body.length > MAX_BOARD_BYTES) {
          return jsonResponse({ ok: false, error: "Upstream payload exceeded size limit" }, 502, cors);
        }
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          return jsonResponse({ ok: false, error: "Unexpected upstream payload" }, 502, cors);
        }
        return jsonResponse(normalizeBusTrip(parsed), 200, cors);
      } catch (err) {
        const msg = err && err.message ? err.message : "Bus trip lookup failed";
        return jsonResponse({ ok: false, error: msg }, 502, cors);
      }
    }

    if (url.pathname === "/api/paths") {
      const south = numParam(url, "south");
      const west = numParam(url, "west");
      const north = numParam(url, "north");
      const east = numParam(url, "east");
      if (
        ![south, west, north, east].every((n) => Number.isFinite(n)) ||
        !(south < north && west < east) ||
        south < -90 ||
        north > 90 ||
        west < -180 ||
        east > 180
      ) {
        return jsonResponse({ ok: false, error: "Invalid bbox" }, 400, cors);
      }
      const area = (north - south) * (east - west);
      if (area <= 0 || area > MAX_PATHS_BBOX_AREA) {
        return jsonResponse({ ok: false, error: "Zoom in closer to load paths" }, 400, cors);
      }
      try {
        const loadOverpass = async (query) => {
          let parsed = null;
          let lastStatus = 0;
          let lastFail = "Overpass unavailable";
          const formBody = `data=${encodeURIComponent(query)}`;
          for (const base of OVERPASS_URLS) {
            try {
              const upstream = await fetchChecked(
                fetchImpl,
                base,
                {
                  "User-Agent": WORKER_USER_AGENT,
                  Accept: "application/json",
                  "Content-Type": "application/x-www-form-urlencoded",
                },
                { method: "POST", body: formBody }
              );
              lastStatus = upstream.status;
              if (!upstream.ok) {
                lastFail = `Upstream returned HTTP ${lastStatus}`;
                continue;
              }
              const text = await upstream.text();
              if (text.length > MAX_PATHS_BYTES) {
                lastFail = "Upstream payload exceeded size limit";
                continue;
              }
              const trimmed = String(text || "").trim();
              // Some Overpass mirrors answer HTTP 200 with an HTML error page.
            if (!trimmed.startsWith("{")) {
              lastFail = "Paths are busy. Try again in a moment.";
              continue;
            }
            try {
              parsed = JSON.parse(trimmed);
            } catch {
              lastFail = "Paths are busy. Try again in a moment.";
              continue;
            }
            if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.elements)) {
              lastFail = "Paths are busy. Try again in a moment.";
                parsed = null;
                continue;
              }
              return { parsed, lastStatus, lastFail };
            } catch {
              lastFail = "Overpass unavailable";
              continue;
            }
          }
          return { parsed, lastStatus, lastFail };
        };
        let loaded = await loadOverpass(buildOverpassWaysQuery(south, west, north, east));
        if (loaded.parsed == null) {
          loaded = await loadOverpass(buildOverpassPathsQuery(south, west, north, east));
        } else {
          const routes = await loadOverpass(buildOverpassCycleRoutesQuery(south, west, north, east));
          if (routes.parsed && Array.isArray(routes.parsed.elements)) {
            loaded = {
              parsed: {
                elements: loaded.parsed.elements.concat(routes.parsed.elements),
              },
              lastStatus: loaded.lastStatus,
              lastFail: loaded.lastFail,
            };
          }
        }
        const parsed = loaded.parsed;
        const lastStatus = loaded.lastStatus;
        const lastFail = loaded.lastFail;
        if (parsed == null) {
          return jsonResponse(
            { ok: false, error: lastStatus && lastFail === "Overpass unavailable" ? `Upstream returned HTTP ${lastStatus}` : lastFail },
            502,
            cors
          );
        }
        const features = normalizeOverpassPaths(parsed);
        return jsonResponse(
          {
            features,
            source: "OpenStreetMap via Overpass",
            licence: "ODbL 1.0",
            count: features.length,
          },
          200,
          cors
        );
      } catch (err) {
        const msg = err && err.message ? err.message : "Paths lookup failed";
        return jsonResponse({ ok: false, error: msg }, 502, cors);
      }
    }

    if (url.pathname === "/api/places") {
      const south = numParam(url, "south");
      const west = numParam(url, "west");
      const north = numParam(url, "north");
      const east = numParam(url, "east");
      if (
        ![south, west, north, east].every((n) => Number.isFinite(n)) ||
        !(south < north && west < east) ||
        south < -90 ||
        north > 90 ||
        west < -180 ||
        east > 180
      ) {
        return jsonResponse({ ok: false, error: "Invalid bbox" }, 400, cors);
      }
      const area = (north - south) * (east - west);
      if (area <= 0 || area > MAX_PLACES_BBOX_AREA) {
        return jsonResponse({ ok: false, error: "Zoom in closer to load places" }, 400, cors);
      }
      try {
        let parsed = null;
        let lastStatus = 0;
        let lastFail = "Overpass unavailable";
        const formBody = `data=${encodeURIComponent(buildOverpassPlacesQuery(south, west, north, east))}`;
        for (const base of OVERPASS_URLS) {
          try {
            const upstream = await fetchChecked(
              fetchImpl,
              base,
              {
                "User-Agent": WORKER_USER_AGENT,
                Accept: "application/json",
                "Content-Type": "application/x-www-form-urlencoded",
              },
              { method: "POST", body: formBody }
            );
            lastStatus = upstream.status;
            if (!upstream.ok) {
              lastFail = `Upstream returned HTTP ${lastStatus}`;
              continue;
            }
            const text = await upstream.text();
            if (text.length > MAX_PLACES_BYTES) {
              lastFail = "Upstream payload exceeded size limit";
              continue;
            }
            const trimmed = String(text || "").trim();
            if (!trimmed.startsWith("{")) {
              lastFail = "Places are busy. Try again in a moment.";
              continue;
            }
            try {
              parsed = JSON.parse(trimmed);
            } catch {
              lastFail = "Places are busy. Try again in a moment.";
              continue;
            }
            if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.elements)) {
              lastFail = "Places are busy. Try again in a moment.";
              parsed = null;
              continue;
            }
            break;
          } catch {
            lastFail = "Overpass unavailable";
            continue;
          }
        }
        if (parsed == null) {
          return jsonResponse(
            {
              ok: false,
              error:
                lastStatus && lastFail === "Overpass unavailable"
                  ? `Upstream returned HTTP ${lastStatus}`
                  : lastFail,
            },
            502,
            cors
          );
        }
        const features = normalizeOverpassPlaces(parsed);
        return jsonResponse(
          {
            features,
            source: "OpenStreetMap via Overpass",
            licence: "ODbL 1.0",
            count: features.length,
          },
          200,
          cors
        );
      } catch (err) {
        const msg = err && err.message ? err.message : "Places lookup failed";
        return jsonResponse({ ok: false, error: msg }, 502, cors);
      }
    }

    if (url.pathname === "/api/geocode") {
      const q = (url.searchParams.get("q") || "").trim().replace(/\s+/g, " ");
      if (q.length < 2) return jsonResponse({ ok: false, error: "Type at least 2 characters" }, 400, cors);
      if (q.length > 80) return jsonResponse({ ok: false, error: "Query too long" }, 400, cors);
      try {
        // Nominatim asks for at most one request per second.
        const gap = 1100 - (Date.now() - lastNominatimAt);
        if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
        lastNominatimAt = Date.now();
        let results = [];
        let source = "Nominatim";
        let lastFail = null;
        let anyOk = false;
        const nomUrl =
          NOMINATIM_URL +
          "?" +
          new URLSearchParams({
            q,
            format: "json",
            limit: String(MAX_GEOCODE_RESULTS),
            addressdetails: "0",
          }).toString();
        try {
          const upstream = await fetchChecked(
            fetchImpl,
            nomUrl,
            { "User-Agent": WORKER_USER_AGENT, Accept: "application/json" },
            { method: "GET" }
          );
          if (upstream.ok) {
            const text = await upstream.text();
            if (text.length <= MAX_GEOCODE_BYTES) {
              const trimmed = String(text || "").trim();
              if (trimmed.startsWith("[")) {
                results = normalizeNominatimResults(JSON.parse(trimmed));
                anyOk = true;
              } else {
                lastFail = "Unexpected geocode payload";
              }
            } else {
              lastFail = "Upstream payload exceeded size limit";
            }
          } else {
            lastFail = `Upstream returned HTTP ${upstream.status}`;
          }
        } catch {
          lastFail = "Nominatim unavailable";
        }
        if (!results.length) {
          const phoUrl =
            PHOTON_URL + "?" + new URLSearchParams({ q, limit: String(MAX_GEOCODE_RESULTS) }).toString();
          try {
            const upstream = await fetchChecked(
              fetchImpl,
              phoUrl,
              { "User-Agent": WORKER_USER_AGENT, Accept: "application/json" },
              { method: "GET" }
            );
            if (!upstream.ok) {
              lastFail = `Upstream returned HTTP ${upstream.status}`;
            } else {
              const text = await upstream.text();
              if (text.length > MAX_GEOCODE_BYTES) {
                lastFail = "Upstream payload exceeded size limit";
              } else {
                const trimmed = String(text || "").trim();
                if (trimmed.startsWith("{")) {
                  results = normalizePhotonResults(JSON.parse(trimmed));
                  source = "Photon";
                  anyOk = true;
                } else {
                  lastFail = "Unexpected geocode payload";
                }
              }
            }
          } catch {
            lastFail = "Place lookup failed";
          }
        }
        if (!anyOk && !results.length) {
          return jsonResponse({ ok: false, error: lastFail || "Place lookup failed" }, 502, cors);
        }
        return jsonResponse(
          {
            results,
            source,
            licence: "ODbL 1.0",
            count: results.length,
          },
          200,
          cors
        );
      } catch (err) {
        const msg = err && err.message ? err.message : "Place lookup failed";
        return jsonResponse({ ok: false, error: msg }, 502, cors);
      }
    }

    return jsonResponse({ ok: false, error: "Not found" }, 404, cors);
  }

  // Short shared cache for the lookups that call OpenStreetMap, Overpass and bustimes.org,
  // so repeat views of the same area or stop do not hit those free services again.
  const LOOKUP_TTL_SEC = [
    [/^\/api\/paths$/, 300],
    [/^\/api\/places$/, 300],
    [/^\/api\/bus-stops$/, 120],
    [/^\/api\/geocode$/, 3600],
    [/^\/api\/bus-stop\/[^/]+\/times$/, 30],
    [/^\/api\/bus-trip\/[^/]+$/, 30],
  ];

  function lookupTtl(pathname) {
    for (const [re, ttl] of LOOKUP_TTL_SEC) if (re.test(pathname)) return ttl;
    return 0;
  }

  function lookupCacheRequest(url) {
    const params = [...url.searchParams.entries()]
      .map(([k, v]) => [k, url.pathname === "/api/geocode" ? v.trim().replace(/\s+/g, " ").toLowerCase() : v])
      .sort((a, b) => (a[0] + "=" + a[1]).localeCompare(b[0] + "=" + b[1]))
      .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v))
      .join("&");
    return new Request(`${CACHE_ORIGIN}/v1/lookup${url.pathname}?${params}`);
  }

  return async function handleRequest(request, env = {}) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return handleRequestInner(request, env);
    }
    const ttl = request.method === "GET" ? lookupTtl(url.pathname) : 0;
    const cache = ttl ? getCache() : null;
    if (!cache) return handleRequestInner(request, env);

    const origin = request.headers.get("Origin") || "";
    const allowed = parseAllowedOrigins(env.ALLOWED_ORIGINS || "");
    const expected = typeof env.ACCESS_PASSPHRASE === "string" ? env.ACCESS_PASSPHRASE.trim() : "";
    const provided = (request.headers.get("X-Access-Key") || "").trim();
    const cacheReq = lookupCacheRequest(url);
    // Only answer from the cache when the caller would pass the normal origin and passphrase checks.
    if (origin && allowed.includes(origin) && expected && provided && (await constantTimeEqual(provided, expected))) {
      try {
        const hit = await cache.match(cacheReq);
        if (hit) {
          return new Response(await hit.text(), {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8", "X-Seclusa-Cache": "hit", ...buildCorsHeaders(origin, allowed) },
          });
        }
      } catch {
        /* fall through to the real lookup */
      }
    }
    const resp = await handleRequestInner(request, env);
    if (resp.status === 200) {
      try {
        const body = await resp.clone().text();
        await cache.put(
          cacheReq,
          new Response(body, { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${ttl}` } })
        );
      } catch {
        /* caching is best-effort */
      }
    }
    return resp;
  };
}

const defaultHandler = createWorkerHandler();

export default {
  fetch(request, env) {
    return defaultHandler(request, env);
  },
};
