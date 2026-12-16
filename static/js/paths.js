/*
 * Paths + cycle route helpers (OpenStreetMap / Overpass).
 * Worldwide highway tags; UK designations and signed cycle networks included.
 * Mirrors proxy/paths.py kinds for client-side paint and legend labels.
 */
(function (root) {
  "use strict";

  var MIN_ZOOM = 11;
  var MAX_BBOX_AREA = 0.18;

  var KIND_LABELS = {
    footpath: "Public footpath",
    bridleway: "Public bridleway",
    restricted_byway: "Restricted byway",
    boat: "Byway (BOAT)",
    cycle_route: "Cycle route",
    cycleway: "Cycleway"
  };

  var KIND_COLOURS = {
    footpath: "#e6a700",
    bridleway: "#3b82f6",
    restricted_byway: "#c084fc",
    boat: "#22c55e",
    cycle_route: "#14b8a6",
    cycleway: "#2dd4bf"
  };

  function normalizeFeatures(payload) {
    var rows = payload && Array.isArray(payload.features) ? payload.features : [];
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var f = rows[i];
      if (!f || typeof f !== "object") continue;
      var kind = String(f.kind || "");
      if (!Object.prototype.hasOwnProperty.call(KIND_LABELS, kind)) continue;
      var coords = Array.isArray(f.coords) ? f.coords : [];
      if (coords.length < 2) continue;
      var clean = [];
      for (var j = 0; j < coords.length; j++) {
        var pt = coords[j];
        if (!Array.isArray(pt) || pt.length < 2) continue;
        var lat = typeof pt[0] === "number" ? pt[0] : NaN;
        var lon = typeof pt[1] === "number" ? pt[1] : NaN;
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        clean.push([lat, lon]);
      }
      if (clean.length < 2) continue;
      out.push({
        id: String(f.id || ("path-" + i)),
        kind: kind,
        name: f.name ? String(f.name) : null,
        network: f.network ? String(f.network) : null,
        coords: clean
      });
      if (out.length >= 800) break;
    }
    return out;
  }

  function bboxArea(bbox) {
    if (!bbox) return Infinity;
    return Math.abs((bbox.north - bbox.south) * (bbox.east - bbox.west));
  }

  function canFetch(zoom, bbox) {
    return typeof zoom === "number" && zoom >= MIN_ZOOM && bboxArea(bbox) <= MAX_BBOX_AREA;
  }

  // 3 mph walking, 9 mph cycling (as km/h; distances are shown in miles).
  var WALK_KMH = 3 * 1.609344;
  var RIDE_KMH = 9 * 1.609344;

  /** Rough travel time: walking, or cycling for cycle routes and cycleways. */
  function estimate(kind, km) {
    var ride = kind === "cycle_route" || kind === "cycleway";
    var minutes = Math.max(1, Math.round((km / (ride ? RIDE_KMH : WALK_KMH)) * 60));
    return { ride: ride, minutes: minutes };
  }

  /** Distance in UK units: yards when short, otherwise miles. Input is kilometres. */
  function formatMiles(km) {
    var miles = km / 1.609344;
    if (miles < 0.1) return Math.round(km * 1093.6133) + " yd";
    return (Math.round(miles * 100) / 100) + " mi";
  }

  function formatMinutes(minutes) {
    if (minutes < 60) return minutes + " min";
    var h = Math.floor(minutes / 60);
    var m = minutes % 60;
    return h + " h" + (m ? " " + m + " min" : "");
  }

  root.TransportPaths = {
    estimate: estimate,
    formatMiles: formatMiles,
    formatMinutes: formatMinutes,
    MIN_ZOOM: MIN_ZOOM,
    KIND_LABELS: KIND_LABELS,
    KIND_COLOURS: KIND_COLOURS,
    normalizeFeatures: normalizeFeatures,
    canFetch: canFetch
  };
})(typeof window !== "undefined" ? window : globalThis);
