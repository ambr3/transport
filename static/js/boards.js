/*
 * Train station boards and bus stop times — pure normalizers for opt-in lookups.
 * Mirrors proxy/boards.py so local and GitHub Pages paths show the same rows.
 */
(function (root) {
  "use strict";

  var ATCO_RE = /^[A-Za-z0-9:_-]{1,64}$/;

  function validateAtco(atco) {
    var clean = String(atco || "").trim();
    if (!ATCO_RE.test(clean) || clean.indexOf("..") !== -1 || clean.indexOf("/") !== -1) return null;
    return clean;
  }

  function formatHhmm(raw) {
    if (raw == null) return "";
    var s = String(raw).trim();
    if (s.length === 4 && /^\d{4}$/.test(s)) return s.slice(0, 2) + ":" + s.slice(2);
    if (s.indexOf("T") !== -1 && s.length >= 16) return s.slice(11, 16);
    return s;
  }

  function statusPlain(row) {
    var cancelled = !!(row && (row.cancelled || String(row.status || "").toLowerCase() === "cancelled"));
    if (cancelled || String(row.variation_status || "").toUpperCase() === "CANCELLED") {
      return { text: "Cancelled", cancelled: true, lateMin: null };
    }
    var delayVal = null;
    if (typeof row.variation_min === "number" && Number.isFinite(row.variation_min)) {
      delayVal = Math.round(row.variation_min);
    }
    var varSt = String(row.variation_status || "").toUpperCase();
    if (varSt === "ON_TIME" || delayVal === 0) return { text: "On time", cancelled: false, lateMin: 0 };
    if (delayVal != null && delayVal > 0) return { text: delayVal + " min late", cancelled: false, lateMin: delayVal };
    if (delayVal != null && delayVal < 0) {
      return { text: Math.abs(delayVal) + " min early", cancelled: false, lateMin: delayVal };
    }
    var st = String(row.status || "").trim().replace(/_/g, " ");
    if (st) return { text: st.charAt(0).toUpperCase() + st.slice(1), cancelled: false, lateMin: delayVal };
    return { text: "Scheduled", cancelled: false, lateMin: delayVal };
  }

  function normalizeStations(payload) {
    var rows = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.stations) ? payload.stations : []);
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < rows.length; i++) {
      var item = rows[i];
      if (!item || typeof item !== "object") continue;
      var crs = String(item.crs || "").trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(crs) || seen[crs]) continue;
      seen[crs] = true;
      out.push({
        crs: crs,
        name: String(item.description || item.name || crs).trim(),
        kind: String(item.kind || "rail"),
        tiploc: item.tiploc ? String(item.tiploc) : null
      });
      if (out.length >= 20) break;
    }
    return out;
  }

  function normalizeBoard(payload, fallbackKind) {
    if (payload && Array.isArray(payload.rows)) {
      return {
        crs: String(payload.crs || "").toUpperCase(),
        name: String(payload.name || payload.crs || "").trim(),
        kind: payload.kind === "arrivals" ? "arrivals" : (payload.kind === "bus" ? "bus" : "departures"),
        date: String(payload.date || ""),
        rows: payload.rows.slice(0, 40),
        source: String(payload.source || "railinfo.uk")
      };
    }
    var data = payload && typeof payload === "object" ? payload : {};
    var kind = fallbackKind === "arrivals" ? "arrivals" : "departures";
    var raw = Array.isArray(data.departures) ? data.departures : (Array.isArray(data[kind]) ? data[kind] : []);
    var rows = [];
    for (var i = 0; i < raw.length; i++) {
      var item = raw[i];
      if (!item || typeof item !== "object") continue;
      var st = statusPlain(item);
      var platform = item.live_platform != null && String(item.live_platform).trim() !== ""
        ? item.live_platform
        : item.sched_platform;
      var platformS = platform != null && String(platform).trim() !== "" ? String(platform).trim() : null;
      var timeS = formatHhmm(item.public_dep || item.etd || item.eta);
      rows.push({
        id: String(item.live_train_id || item.signalling_id || (timeS + "-" + (item.destination || ""))),
        time: timeS,
        expected: formatHhmm(item.etd || item.eta) || null,
        platform: platformS,
        destination: String(item.destination || "").trim() || null,
        origin: String(item.origin || "").trim() || null,
        operator: String(item.operator || "").trim() || null,
        statusText: st.text,
        cancelled: st.cancelled,
        lateMin: st.lateMin
      });
      if (rows.length >= 40) break;
    }
    return {
      crs: String(data.crs || "").toUpperCase(),
      name: String(data.name || data.crs || "").trim(),
      kind: kind,
      date: String(data.date || ""),
      rows: rows,
      source: "railinfo.uk"
    };
  }

  function normalizeBusStops(payload) {
    // Already-normalized stop rows from the local helper.
    if (payload && Array.isArray(payload.stops) && payload.stops[0] && payload.stops[0].atco) {
      return payload.stops.slice(0, 40);
    }
    if (Array.isArray(payload) && payload[0] && payload[0].atco) {
      return payload.slice(0, 40);
    }
    var data = payload && typeof payload === "object" ? payload : {};
    // Worker wraps the bustimes GeoJSON as { stops: FeatureCollection }.
    if (data.stops && typeof data.stops === "object" && Array.isArray(data.stops.features)) {
      data = data.stops;
    }
    var features = Array.isArray(data.features) ? data.features : [];
    var out = [];
    for (var i = 0; i < features.length; i++) {
      var feat = features[i];
      if (!feat || typeof feat !== "object") continue;
      var props = feat.properties && typeof feat.properties === "object" ? feat.properties : {};
      var geom = feat.geometry && typeof feat.geometry === "object" ? feat.geometry : {};
      var coords = Array.isArray(geom.coordinates) ? geom.coordinates : [];
      var url = String(props.url || "");
      var rawAtco = url ? url.split("/").pop() : String(props.atco_code || "");
      var atco = validateAtco(rawAtco);
      if (!atco) continue;
      var lon = coords.length >= 2 && typeof coords[0] === "number" ? coords[0] : null;
      var lat = coords.length >= 2 && typeof coords[1] === "number" ? coords[1] : null;
      var services = Array.isArray(props.services) ? props.services.map(String).slice(0, 12) : [];
      out.push({
        atco: atco,
        name: String(props.name || atco).trim(),
        indicator: props.indicator ? String(props.indicator) : null,
        lat: lat,
        lon: lon,
        services: services
      });
      if (out.length >= 40) break;
    }
    return out;
  }

  function normalizeBusTimes(payload, atco, stopName) {
    var safeAtco = validateAtco(atco) || validateAtco(payload && payload.atco);
    if (!safeAtco) safeAtco = "";
    if (payload && Array.isArray(payload.rows) && payload.kind === "bus") {
      return payload;
    }
    var data = payload && typeof payload === "object" ? payload : {};
    var times = Array.isArray(data.times) ? data.times : [];
    var rows = [];
    for (var i = 0; i < times.length; i++) {
      var item = times[i];
      if (!item || typeof item !== "object") continue;
      var service = item.service && typeof item.service === "object" ? item.service : {};
      var dest = item.destination && typeof item.destination === "object" ? item.destination : {};
      var operators = Array.isArray(service.operators) ? service.operators : [];
      var opName = operators[0] && operators[0].name ? String(operators[0].name).trim() : null;
      var line = String(service.line_name || "").trim() || "?";
      var aimed = formatHhmm(item.aimed_departure_time || item.aimed_arrival_time);
      var expected = formatHhmm(item.expected_departure_time || item.expected_arrival_time) || null;
      rows.push({
        id: String(item.id || item.trip_id || (line + "-" + aimed)),
        time: aimed,
        expected: expected,
        platform: null,
        line: line,
        destination: String(dest.name || "").trim() || null,
        origin: null,
        operator: opName,
        statusText: expected ? "Expected" : "Scheduled",
        cancelled: false,
        lateMin: null
      });
      if (rows.length >= 40) break;
    }
    return {
      atco: safeAtco || validateAtco(data.atco) || "",
      name: stopName || String(data.name || safeAtco || ""),
      kind: "bus",
      rows: rows,
      source: "bustimes.org"
    };
  }

  function filterStopsByQuery(stops, query) {
    var q = String(query || "").trim().toLowerCase();
    var list = Array.isArray(stops) ? stops : [];
    if (!q) return list.slice(0, 20);
    var scored = [];
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (!s) continue;
      var name = String(s.name || "").toLowerCase();
      if (name.indexOf(q) === -1) continue;
      scored.push(s);
    }
    return scored.slice(0, 20);
  }

  root.TransportBoards = {
    validateAtco: validateAtco,
    normalizeStations: normalizeStations,
    normalizeBoard: normalizeBoard,
    normalizeBusStops: normalizeBusStops,
    normalizeBusTimes: normalizeBusTimes,
    filterStopsByQuery: filterStopsByQuery
  };
})(typeof window !== "undefined" ? window : globalThis);
