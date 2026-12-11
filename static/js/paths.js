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
      if (!KIND_LABELS[kind]) continue;
      var coords = Array.isArray(f.coords) ? f.coords : [];
      if (coords.length < 2) continue;
      var clean = [];
      for (var j = 0; j < coords.length; j++) {
        var pt = coords[j];
        if (!Array.isArray(pt) || pt.length < 2) continue;
        var lat = Number(pt[0]);
        var lon = Number(pt[1]);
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

  root.TransportPaths = {
    MIN_ZOOM: MIN_ZOOM,
    KIND_LABELS: KIND_LABELS,
    KIND_COLOURS: KIND_COLOURS,
    normalizeFeatures: normalizeFeatures,
    canFetch: canFetch
  };
})(typeof window !== "undefined" ? window : globalThis);
