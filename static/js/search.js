/*
 * Pure mode-state logic, local UK places gazetteer (typed search, zero GPS),
 * unified transport + place search, and 3-day local recent-search expiry.
 */
(function (root) {
  "use strict";

  var MODES = ["plane", "bus", "train"];
  var RECENT_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days, matching PLAN.md & Weather
  var MAX_RECENTS = 10;
  var ATCO_RE = /^[A-Za-z0-9:_-]{1,64}$/;

  function trimAtco(raw) {
    if (typeof raw !== "string") return null;
    var clean = raw.trim();
    if (!ATCO_RE.test(clean) || clean.indexOf("..") !== -1 || clean.indexOf("/") !== -1) return null;
    return clean;
  }

  // Local UK places, stations, and airports so typed place search works on-device
  // with zero external geocoding calls and zero GPS permission.
  var UK_PLACES = [
    { id: "place-london", name: "London", kind: "City", region: "Greater London", code: "LON", lat: 51.5074, lon: -0.1278, zoom: 11 },
    { id: "place-lhr", name: "London Heathrow Airport", kind: "Airport", region: "London", code: "LHR", lat: 51.4700, lon: -0.4543, zoom: 11 },
    { id: "place-lgw", name: "London Gatwick Airport", kind: "Airport", region: "West Sussex", code: "LGW", lat: 51.1537, lon: -0.1821, zoom: 11 },
    { id: "place-stn", name: "London Stansted Airport", kind: "Airport", region: "Essex", code: "STN", lat: 51.8850, lon: 0.2350, zoom: 11 },
    { id: "place-ltn", name: "London Luton Airport", kind: "Airport", region: "Bedfordshire", code: "LTN", lat: 51.8747, lon: -0.3683, zoom: 11 },
    { id: "place-eus", name: "London Euston", kind: "Station", region: "London", code: "EUS", lat: 51.5282, lon: -0.1337, zoom: 13 },
    { id: "place-kgx", name: "London King's Cross", kind: "Station", region: "London", code: "KGX", lat: 51.5308, lon: -0.1238, zoom: 13 },
    { id: "place-pad", name: "London Paddington", kind: "Station", region: "London", code: "PAD", lat: 51.5154, lon: -0.1755, zoom: 13 },
    { id: "place-wat", name: "London Waterloo", kind: "Station", region: "London", code: "WAT", lat: 51.5031, lon: -0.1132, zoom: 13 },
    { id: "place-vic", name: "London Victoria", kind: "Station", region: "London", code: "VIC", lat: 51.4965, lon: -0.1447, zoom: 13 },
    { id: "place-manchester", name: "Manchester", kind: "City", region: "Greater Manchester", code: "MAN", lat: 53.4808, lon: -2.2426, zoom: 11 },
    { id: "place-man-pic", name: "Manchester Piccadilly", kind: "Station", region: "Manchester", code: "MAN", lat: 53.4774, lon: -2.2309, zoom: 13 },
    { id: "place-man-air", name: "Manchester Airport", kind: "Airport", region: "Manchester", code: "MAN", lat: 53.3537, lon: -2.2750, zoom: 11 },
    { id: "place-birmingham", name: "Birmingham", kind: "City", region: "West Midlands", code: "BHM", lat: 52.4862, lon: -1.8904, zoom: 11 },
    { id: "place-bhm-new", name: "Birmingham New Street", kind: "Station", region: "Birmingham", code: "BHM", lat: 52.4778, lon: -1.8989, zoom: 13 },
    { id: "place-bhx", name: "Birmingham Airport", kind: "Airport", region: "West Midlands", code: "BHX", lat: 52.4539, lon: -1.7480, zoom: 11 },
    { id: "place-edinburgh", name: "Edinburgh", kind: "City", region: "Scotland", code: "EDI", lat: 55.9533, lon: -3.1883, zoom: 11 },
    { id: "place-edb", name: "Edinburgh Waverley", kind: "Station", region: "Edinburgh", code: "EDB", lat: 55.9520, lon: -3.1890, zoom: 13 },
    { id: "place-edi", name: "Edinburgh Airport", kind: "Airport", region: "Edinburgh", code: "EDI", lat: 55.9500, lon: -3.3725, zoom: 11 },
    { id: "place-glasgow", name: "Glasgow", kind: "City", region: "Scotland", code: "GLA", lat: 55.8642, lon: -4.2518, zoom: 11 },
    { id: "place-glc", name: "Glasgow Central", kind: "Station", region: "Glasgow", code: "GLC", lat: 55.8591, lon: -4.2581, zoom: 13 },
    { id: "place-gla", name: "Glasgow Airport", kind: "Airport", region: "Glasgow", code: "GLA", lat: 55.8719, lon: -4.4331, zoom: 11 },
    { id: "place-bristol", name: "Bristol", kind: "City", region: "South West", code: "BRS", lat: 51.4545, lon: -2.5879, zoom: 11 },
    { id: "place-bri", name: "Bristol Temple Meads", kind: "Station", region: "Bristol", code: "BRI", lat: 51.4490, lon: -2.5811, zoom: 13 },
    { id: "place-brs", name: "Bristol Airport", kind: "Airport", region: "Bristol", code: "BRS", lat: 51.3827, lon: -2.7191, zoom: 11 },
    { id: "place-leeds", name: "Leeds", kind: "City", region: "West Yorkshire", code: "LDS", lat: 53.8008, lon: -1.5491, zoom: 11 },
    { id: "place-lba", name: "Leeds Bradford Airport", kind: "Airport", region: "West Yorkshire", code: "LBA", lat: 53.8659, lon: -1.6606, zoom: 11 },
    { id: "place-liverpool", name: "Liverpool", kind: "City", region: "Merseyside", code: "LIV", lat: 53.4084, lon: -2.9916, zoom: 11 },
    { id: "place-newcastle", name: "Newcastle upon Tyne", kind: "City", region: "North East", code: "NCL", lat: 54.9783, lon: -1.6178, zoom: 11 },
    { id: "place-ncl", name: "Newcastle Airport", kind: "Airport", region: "North East", code: "NCL", lat: 55.0375, lon: -1.6917, zoom: 11 },
    { id: "place-sheffield", name: "Sheffield", kind: "City", region: "South Yorkshire", code: "SHF", lat: 53.3811, lon: -1.4701, zoom: 11 },
    { id: "place-cardiff", name: "Cardiff", kind: "City", region: "Wales", code: "CDF", lat: 51.4816, lon: -3.1791, zoom: 11 },
    { id: "place-cwl", name: "Cardiff Airport", kind: "Airport", region: "Wales", code: "CWL", lat: 51.3967, lon: -3.3433, zoom: 11 },
    { id: "place-belfast", name: "Belfast", kind: "City", region: "Northern Ireland", code: "BFS", lat: 54.5973, lon: -5.9301, zoom: 11 },
    { id: "place-bfs", name: "Belfast International Airport", kind: "Airport", region: "Northern Ireland", code: "BFS", lat: 54.6575, lon: -6.2158, zoom: 11 },
    { id: "place-aberdeen", name: "Aberdeen", kind: "City", region: "Scotland", code: "ABZ", lat: 57.1497, lon: -2.0943, zoom: 11 },
    { id: "place-york", name: "York", kind: "Station", region: "North Yorkshire", code: "YRK", lat: 53.9583, lon: -1.0932, zoom: 12 },
    { id: "place-brighton", name: "Brighton", kind: "City", region: "East Sussex", code: "BTN", lat: 50.8225, lon: -0.1372, zoom: 12 },
    { id: "place-uckfield", name: "Uckfield", kind: "Town", region: "East Sussex", code: "UCK", lat: 50.9681, lon: 0.0963, zoom: 14 },
    { id: "place-southampton", name: "Southampton", kind: "City", region: "Hampshire", code: "SOU", lat: 50.9097, lon: -1.4044, zoom: 12 },
    { id: "place-oxford", name: "Oxford", kind: "City", region: "Oxfordshire", code: "OXF", lat: 51.7520, lon: -1.2577, zoom: 12 },
    { id: "place-cambridge", name: "Cambridge", kind: "City", region: "Cambridgeshire", code: "CBG", lat: 52.2053, lon: 0.1218, zoom: 12 },
    { id: "place-nottingham", name: "Nottingham", kind: "City", region: "Nottinghamshire", code: "NOT", lat: 52.9548, lon: -1.1581, zoom: 12 },
    { id: "place-exeter", name: "Exeter", kind: "City", region: "Devon", code: "EXD", lat: 50.7184, lon: -3.5339, zoom: 12 },
    { id: "place-uk", name: "United Kingdom (Overview)", kind: "Region", region: "UK", code: "UK", lat: 54.35, lon: -2.4, zoom: 6 }
  ];

  // ------------------------------------------------------------------ modes

  /** All modes start off on launch so zero live transport calls fire on open. */
  function createModeState() {
    return { plane: false, bus: false, train: false };
  }

  function isAllActive(state) {
    return !!(state && state.plane && state.bus && state.train);
  }

  function activeModesList(state) {
    var out = [];
    if (!state) return out;
    for (var i = 0; i < MODES.length; i++) {
      if (state[MODES[i]]) out.push(MODES[i]);
    }
    return out;
  }

  function toggleMode(state, mode) {
    var next = {
      plane: !!(state && state.plane),
      bus: !!(state && state.bus),
      train: !!(state && state.train)
    };
    if (mode === "all") {
      var target = !isAllActive(next);
      next.plane = target;
      next.bus = target;
      next.train = target;
      return next;
    }
    if (MODES.indexOf(mode) !== -1) {
      next[mode] = !next[mode];
    }
    return next;
  }

  // ----------------------------------------------------------------- search

  function normalizeText(s) {
    return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  }

  function scoreMatch(haystack, needle) {
    if (!haystack || !needle) return 0;
    if (haystack === needle) return 100;
    if (haystack.indexOf(needle) === 0) return 80;
    if (haystack.indexOf(" " + needle) !== -1) return 60;
    if (haystack.indexOf(needle) !== -1) return 40;
    return 0;
  }

  function vehicleSearchText(v) {
    var f = v.fields || {};
    var parts = [
      v.label,
      v.title,
      v.subtitle,
      v.type,
      v.id,
      f.callsign,
      f.registration,
      f.hex,
      f.aircraftType,
      f.route,
      f.destination,
      f.origin,
      f.operator,
      f.headcode,
      f.nextStop,
      f.lastTimingPoint,
      f.nextTimingPoint
    ];
    return normalizeText(parts.filter(Boolean).join(" "));
  }

  /**
   * Unified search over loaded vehicles and the local UK places gazetteer.
   * Towns / places rank ahead of vehicles so map-only search feels place-first.
   */
  function stationLookupQuery(rawQuery) {
    var q = String(rawQuery || "").trim();
    var n = normalizeText(q);
    if (!n) return q;
    for (var i = 0; i < UK_PLACES.length; i++) {
      var p = UK_PLACES[i];
      if (!p || p.kind !== "Station") continue;
      if (normalizeText(p.name) !== n) continue;
      var code = String(p.code || "").trim().toUpperCase();
      if (/^[A-Z]{3}$/.test(code)) return code;
    }
    return q;
  }

  function searchAll(rawQuery, vehicles, places, maxResults) {
    var q = normalizeText(rawQuery);
    if (!q) return [];
    var limit = typeof maxResults === "number" ? maxResults : 12;
    var scored = [];

    var vList = Array.isArray(vehicles) ? vehicles : [];
    for (var i = 0; i < vList.length; i++) {
      var v = vList[i];
      if (!v) continue;
      var labelScore = scoreMatch(normalizeText(v.label), q);
      var titleScore = scoreMatch(normalizeText(v.title), q);
      var fullScore = scoreMatch(vehicleSearchText(v), q);
      var score = Math.max(labelScore * 1.25, titleScore * 1.1, fullScore);
      if (score > 0) {
        scored.push({
          score: score,
          kind: "vehicle",
          mode: v.type,
          id: v.id,
          label: v.title || v.label,
          meta: (v.type ? v.type.toUpperCase() : "") + (v.subtitle ? " · " + v.subtitle : ""),
          lat: v.lat,
          lon: v.lon,
          vehicle: v
        });
      }
    }

    var pList = Array.isArray(places) ? places : UK_PLACES;
    for (var j = 0; j < pList.length; j++) {
      var p = pList[j];
      if (!p) continue;
      var codeScore = scoreMatch(normalizeText(p.code), q);
      var nameScore = scoreMatch(normalizeText(p.name), q);
      var regionScore = scoreMatch(normalizeText(p.region + " " + p.kind), q) * 0.7;
      var pScore = Math.max(codeScore * 1.1, nameScore, regionScore);
      if (pScore > 0) {
        scored.push({
          score: pScore + 20,
          kind: "place",
          id: p.id,
          label: p.name,
          meta: p.kind + (p.code ? " (" + p.code + ")" : "") + (p.region ? " · " + p.region : ""),
          lat: p.lat,
          lon: p.lon,
          zoom: p.zoom || 11,
          place: p
        });
      }
    }

    scored.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      if (a.kind !== b.kind) {
        if (a.kind === "place") return -1;
        if (b.kind === "place") return 1;
      }
      return a.label.localeCompare(b.label);
    });

    return scored.slice(0, limit);
  }

  // --------------------------------------------------------- 3-day recents

  function pruneRecents(list, nowMs) {
    if (!Array.isArray(list)) return [];
    var now = typeof nowMs === "number" ? nowMs : Date.now();
    var cutoff = now - RECENT_TTL_MS;
    var seen = Object.create(null);
    var fresh = [];

    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || typeof item !== "object") continue;
      var usedAt = Number(item.usedAt);
      if (!Number.isFinite(usedAt) || usedAt < cutoff || usedAt > now + 60000) continue;
      var key = String(item.kind || "query") + ":" + normalizeText(item.id || item.label || item.query);
      if (!key || seen[key]) continue;
      seen[key] = true;
      var kind = item.kind === "vehicle" || item.kind === "place" || item.kind === "station" || item.kind === "bus_stop"
        ? item.kind
        : "query";
      fresh.push({
        id: String(item.id || key).slice(0, 160),
        kind: kind,
        mode: item.mode === "plane" || item.mode === "bus" || item.mode === "train" ? item.mode : null,
        label: String(item.label || item.query || "").slice(0, 120),
        meta: String(item.meta || "").slice(0, 120),
        query: String(item.query || item.label || "").slice(0, 120),
        lat: typeof item.lat === "number" && Number.isFinite(item.lat) ? item.lat : null,
        lon: typeof item.lon === "number" && Number.isFinite(item.lon) ? item.lon : null,
        zoom: typeof item.zoom === "number" && Number.isFinite(item.zoom) ? item.zoom : null,
        crs: typeof item.crs === "string" ? String(item.crs).slice(0, 8) : null,
        atco: trimAtco(item.atco),
        name: item.name ? String(item.name).slice(0, 120) : null,
        usedAt: usedAt
      });
    }

    fresh.sort(function (a, b) { return b.usedAt - a.usedAt; });
    return fresh.slice(0, MAX_RECENTS);
  }

  function recordRecent(list, entry, nowMs) {
    var now = typeof nowMs === "number" ? nowMs : Date.now();
    var nextEntry = {
      id: entry.id || entry.label || entry.query,
      kind: entry.kind || "query",
      mode: entry.mode || null,
      label: entry.label || entry.query,
      meta: entry.meta || "",
      query: entry.query || entry.label,
      lat: typeof entry.lat === "number" ? entry.lat : null,
      lon: typeof entry.lon === "number" ? entry.lon : null,
      zoom: typeof entry.zoom === "number" ? entry.zoom : null,
      crs: entry.crs || null,
      atco: entry.atco || null,
      name: entry.name || entry.label || null,
      usedAt: now
    };
    var merged = [nextEntry].concat(Array.isArray(list) ? list : []);
    return pruneRecents(merged, now);
  }

  root.TransportSearch = {
    RECENT_TTL_MS: RECENT_TTL_MS,
    UK_PLACES: UK_PLACES,
    createModeState: createModeState,
    isAllActive: isAllActive,
    activeModesList: activeModesList,
    toggleMode: toggleMode,
    stationLookupQuery: stationLookupQuery,
    searchAll: searchAll,
    pruneRecents: pruneRecents,
    recordRecent: recordRecent
  };
})(window);
