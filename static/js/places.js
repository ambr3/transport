/*
 * Places of interest helpers (OpenStreetMap / Overpass).
 * Mirrors proxy/places.py kinds for client-side paint and legend labels.
 */
(function (root) {
  "use strict";

  var MIN_ZOOM = 12;
  var MAX_BBOX_AREA = 0.12;

  var KIND_LABELS = {
    restaurant: "Restaurant",
    cafe: "Cafe",
    fast_food: "Fast food",
    pub: "Pub",
    bar: "Bar",
    museum: "Museum",
    attraction: "Attraction",
    gallery: "Gallery",
    viewpoint: "Viewpoint",
    park: "Park"
  };

  var KIND_COLOURS = {
    restaurant: "#ea580c",
    cafe: "#c2410c",
    fast_food: "#f97316",
    pub: "#b45309",
    bar: "#a16207",
    museum: "#7c3aed",
    attraction: "#8b5cf6",
    gallery: "#a78bfa",
    viewpoint: "#0ea5e9",
    park: "#16a34a"
  };

  function normalizeFeatures(payload) {
    var rows = payload && Array.isArray(payload.features) ? payload.features : [];
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var f = rows[i];
      if (!f || typeof f !== "object") continue;
      var kind = String(f.kind || "");
      if (!Object.prototype.hasOwnProperty.call(KIND_LABELS, kind)) continue;
      var lat = typeof f.lat === "number" ? f.lat : NaN;
      var lon = typeof f.lon === "number" ? f.lon : NaN;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
      var name = f.name ? String(f.name).trim() : "";
      if (!name) continue;
      out.push({
        id: String(f.id || ("place-" + i)),
        kind: kind,
        name: name.slice(0, 120),
        lat: lat,
        lon: lon,
        cuisine: f.cuisine ? String(f.cuisine).slice(0, 80) : null,
        phone: f.phone ? String(f.phone).slice(0, 60) : null,
        website: f.website ? String(f.website).slice(0, 200) : null
      });
      if (out.length >= 250) break;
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

  root.TransportPlaces = {
    MIN_ZOOM: MIN_ZOOM,
    KIND_LABELS: KIND_LABELS,
    KIND_COLOURS: KIND_COLOURS,
    normalizeFeatures: normalizeFeatures,
    canFetch: canFetch
  };
})(typeof window !== "undefined" ? window : globalThis);
