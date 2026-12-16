/*
 * Pure Web Mercator map projection, viewport bounds, tile tiling, and hit-test
 * utilities. Zero DOM dependencies so node --test can exercise this directly.
 */
(function (root) {
  "use strict";

  var TILE_SIZE = 256;
  var MIN_ZOOM = 4;
  var MAX_ZOOM = 18;
  var MAX_LAT = 85.05112878;

  var UK_VIEW = Object.freeze({
    lat: 54.35,
    lon: -2.4,
    zoom: 6
  });

  function clampLat(lat) {
    var n = Number(lat);
    if (!Number.isFinite(n)) return UK_VIEW.lat;
    if (n > MAX_LAT) return MAX_LAT;
    if (n < -MAX_LAT) return -MAX_LAT;
    return n;
  }

  function wrapLon(lon) {
    var n = Number(lon);
    if (!Number.isFinite(n)) return UK_VIEW.lon;
    var wrapped = ((((n + 180) % 360) + 360) % 360) - 180;
    return wrapped === -180 && n > 0 ? 180 : wrapped;
  }

  function clampZoom(zoom) {
    var n = Number(zoom);
    if (!Number.isFinite(n)) return UK_VIEW.zoom;
    if (n < MIN_ZOOM) return MIN_ZOOM;
    if (n > MAX_ZOOM) return MAX_ZOOM;
    return n;
  }

  function worldSize(zoom) {
    return TILE_SIZE * Math.pow(2, zoom);
  }

  /** Project (lat, lon) to world pixel coordinates at a given zoom level. */
  function latLonToWorld(lat, lon, zoom) {
    var clampedLat = clampLat(lat);
    var wrappedLon = wrapLon(lon);
    var size = worldSize(zoom);
    var x = ((wrappedLon + 180) / 360) * size;
    var sinLat = Math.sin((clampedLat * Math.PI) / 180);
    var y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * size;
    return { x: x, y: y };
  }

  /** Unproject world pixel coordinates at a given zoom back to (lat, lon). */
  function worldToLatLon(x, y, zoom) {
    var size = worldSize(zoom);
    var lon = wrapLon((x / size) * 360 - 180);
    var clampedY = Math.max(0, Math.min(size, y));
    var n = Math.PI - (2 * Math.PI * clampedY) / size;
    var lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    return { lat: clampLat(lat), lon: lon };
  }

  /** Project (lat, lon) into canvas CSS pixel coordinates for the current view. */
  function latLonToScreen(lat, lon, view, width, height) {
    var center = latLonToWorld(view.lat, view.lon, view.zoom);
    var pt = latLonToWorld(lat, lon, view.zoom);
    var size = worldSize(view.zoom);
    var dx = pt.x - center.x;
    if (dx > size / 2) dx -= size;
    if (dx < -size / 2) dx += size;
    return {
      x: width / 2 + dx,
      y: height / 2 + (pt.y - center.y)
    };
  }

  /** Convert a canvas CSS pixel point back into (lat, lon). */
  function screenToLatLon(sx, sy, view, width, height) {
    var center = latLonToWorld(view.lat, view.lon, view.zoom);
    return worldToLatLon(
      center.x + (sx - width / 2),
      center.y + (sy - height / 2),
      view.zoom
    );
  }

  /** Compute geographic bounding box visible inside (width x height). */
  function viewportBbox(view, width, height, padRatio) {
    var pad = typeof padRatio === "number" && padRatio > 0 ? padRatio : 0;
    var px = width * pad;
    var py = height * pad;
    var nw = screenToLatLon(-px, -py, view, width, height);
    var se = screenToLatLon(width + px, height + py, view, width, height);
    var size = worldSize(view.zoom);
    var spanAllLon = (width + px * 2) >= size;
    return {
      south: Math.max(-MAX_LAT, Math.min(nw.lat, se.lat)),
      west: spanAllLon ? -180 : nw.lon,
      north: Math.min(MAX_LAT, Math.max(nw.lat, se.lat)),
      east: spanAllLon ? 180 : se.lon
    };
  }

  function formatBbox(bbox) {
    return [
      bbox.south.toFixed(4),
      bbox.west.toFixed(4),
      bbox.north.toFixed(4),
      bbox.east.toFixed(4)
    ].join(",");
  }

  /** Return all OSM slippy tiles covering the viewport at integer tile zoom. */
  function visibleTiles(view, width, height) {
    var tileZoom = Math.max(0, Math.min(MAX_ZOOM, Math.round(view.zoom)));
    var scale = Math.pow(2, view.zoom - tileZoom);
    var drawSize = TILE_SIZE * scale;
    var count = 1 << tileZoom;

    var centerAtTileZ = latLonToWorld(view.lat, view.lon, tileZoom);
    var halfW = (width / 2) / scale;
    var halfH = (height / 2) / scale;

    var minTileX = Math.floor((centerAtTileZ.x - halfW) / TILE_SIZE);
    var maxTileX = Math.floor((centerAtTileZ.x + halfW) / TILE_SIZE);
    var minTileY = Math.max(0, Math.floor((centerAtTileZ.y - halfH) / TILE_SIZE));
    var maxTileY = Math.min(count - 1, Math.floor((centerAtTileZ.y + halfH) / TILE_SIZE));

    var tiles = [];
    for (var ty = minTileY; ty <= maxTileY; ty++) {
      for (var tx = minTileX; tx <= maxTileX; tx++) {
        var wrappedX = ((tx % count) + count) % count;
        var drawX = width / 2 + (tx * TILE_SIZE - centerAtTileZ.x) * scale;
        var drawY = height / 2 + (ty * TILE_SIZE - centerAtTileZ.y) * scale;
        tiles.push({
          z: tileZoom,
          x: wrappedX,
          y: ty,
          drawX: drawX,
          drawY: drawY,
          drawSize: drawSize
        });
      }
    }

    return {
      tileZoom: tileZoom,
      scale: scale,
      drawSize: drawSize,
      tiles: tiles
    };
  }

  /** Zoom toward targetZoom while keeping the geo point under (anchorX, anchorY) fixed. */
  function zoomAroundPoint(view, width, height, targetZoom, anchorX, anchorY) {
    var nextZoom = clampZoom(targetZoom);
    if (nextZoom === view.zoom) return { lat: view.lat, lon: view.lon, zoom: view.zoom };
    var geo = screenToLatLon(anchorX, anchorY, view, width, height);
    var worldAtNext = latLonToWorld(geo.lat, geo.lon, nextZoom);
    var nextCenterWorldX = worldAtNext.x - (anchorX - width / 2);
    var nextCenterWorldY = worldAtNext.y - (anchorY - height / 2);
    var nextCenter = worldToLatLon(nextCenterWorldX, nextCenterWorldY, nextZoom);
    return {
      lat: nextCenter.lat,
      lon: nextCenter.lon,
      zoom: nextZoom
    };
  }

  var CLUSTER_BELOW_ZOOM = 9;
  var CLUSTER_CELL_PX = 64;

  function usableVehicle(v) {
    return !!(v && typeof v.lat === "number" && typeof v.lon === "number" && Number.isFinite(v.lat) && Number.isFinite(v.lon));
  }

  /**
   * Group vehicles that share a screen cell while zoomed out.
   * At zoom 9 and above every vehicle stays on its own, even if markers overlap.
   * Returns items of kind "vehicle" or "cluster" with canvas x/y already computed.
   */
  function clusterVehicles(vehicles, view, width, height) {
    var list = Array.isArray(vehicles) ? vehicles : [];
    var zoom = view && typeof view.zoom === "number" ? view.zoom : 0;
    var separate = zoom >= CLUSTER_BELOW_ZOOM;
    var items = [];
    if (!list.length || !view || !(width > 0) || !(height > 0)) return items;

    if (separate) {
      for (var i = 0; i < list.length; i++) {
        var alone = list[i];
        if (!usableVehicle(alone)) continue;
        var alonePos = latLonToScreen(alone.lat, alone.lon, view, width, height);
        items.push({ kind: "vehicle", vehicle: alone, x: alonePos.x, y: alonePos.y });
      }
      return items;
    }

    var cells = new Map();
    for (var j = 0; j < list.length; j++) {
      var v = list[j];
      if (!usableVehicle(v)) continue;
      var pos = latLonToScreen(v.lat, v.lon, view, width, height);
      var key = Math.floor(pos.x / CLUSTER_CELL_PX) + ":" + Math.floor(pos.y / CLUSTER_CELL_PX);
      var group = cells.get(key);
      if (!group) {
        group = [];
        cells.set(key, group);
      }
      group.push({ vehicle: v, x: pos.x, y: pos.y });
    }

    cells.forEach(function (group) {
      if (group.length === 1) {
        items.push({
          kind: "vehicle",
          vehicle: group[0].vehicle,
          x: group[0].x,
          y: group[0].y
        });
        return;
      }
      var lat = 0;
      var lon = 0;
      var sx = 0;
      var sy = 0;
      var modes = { plane: 0, bus: 0, train: 0 };
      for (var k = 0; k < group.length; k++) {
        var member = group[k];
        lat += member.vehicle.lat;
        lon += member.vehicle.lon;
        sx += member.x;
        sy += member.y;
        if (modes[member.vehicle.type] != null) modes[member.vehicle.type] += 1;
      }
      var n = group.length;
      items.push({
        kind: "cluster",
        count: n,
        lat: lat / n,
        lon: lon / n,
        x: sx / n,
        y: sy / n,
        modes: modes,
        members: group.map(function (member) { return member.vehicle; })
      });
    });
    return items;
  }

  /** Nearest vehicle or cluster under a canvas point. Clusters use a wider hit radius. */
  function hitScreenItem(items, px, py) {
    if (!Array.isArray(items) || !items.length) return null;
    var best = null;
    var bestDist = Infinity;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item || typeof item.x !== "number" || typeof item.y !== "number") continue;
      var radius = item.kind === "cluster" ? 28 : 22;
      var dx = item.x - px;
      var dy = item.y - py;
      var dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= radius && dist < bestDist) {
        bestDist = dist;
        best = item;
      }
    }
    return best;
  }

  /** Find the nearest vehicle to canvas pixel (px, py) within radiusPx. */
  function findVehicleAtPoint(vehicles, view, width, height, px, py, radiusPx) {
    if (!Array.isArray(vehicles) || !vehicles.length) return null;
    var maxR = typeof radiusPx === "number" ? radiusPx : 22;
    var best = null;
    var bestDistSq = maxR * maxR;
    for (var i = 0; i < vehicles.length; i++) {
      var v = vehicles[i];
      if (!v || typeof v.lat !== "number" || typeof v.lon !== "number") continue;
      var pos = latLonToScreen(v.lat, v.lon, view, width, height);
      var dx = pos.x - px;
      var dy = pos.y - py;
      var dSq = dx * dx + dy * dy;
      if (dSq <= bestDistSq) {
        bestDistSq = dSq;
        best = v;
      }
    }
    return best;
  }

  /** Great-circle distance in kilometres. */
  function distanceKm(lat1, lon1, lat2, lon2) {
    var R = 6371;
    var dLat = ((lat2 - lat1) * Math.PI) / 180;
    var dLon = ((lon2 - lon1) * Math.PI) / 180;
    var a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /** Length in kilometres of a [[lat, lon], ...] line. */
  function pathLengthKm(coords) {
    if (!Array.isArray(coords)) return 0;
    var total = 0;
    for (var i = 1; i < coords.length; i++) {
      total += distanceKm(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
    }
    return total;
  }

  /** Distance in pixels from point (px, py) to the segment (ax, ay)-(bx, by). */
  function distToSegment(px, py, ax, ay, bx, by) {
    var dx = bx - ax;
    var dy = by - ay;
    var len2 = dx * dx + dy * dy;
    var t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function formatCoord(lat, lon) {
    var ns = lat >= 0 ? "N" : "S";
    var ew = lon >= 0 ? "E" : "W";
    return Math.abs(lat).toFixed(4) + "° " + ns + ", " + Math.abs(lon).toFixed(4) + "° " + ew;
  }

  root.Geo = {
    TILE_SIZE: TILE_SIZE,
    MAX_ZOOM: MAX_ZOOM,
    UK_VIEW: UK_VIEW,
    clampLat: clampLat,
    wrapLon: wrapLon,
    clampZoom: clampZoom,
    latLonToWorld: latLonToWorld,
    worldToLatLon: worldToLatLon,
    latLonToScreen: latLonToScreen,
    screenToLatLon: screenToLatLon,
    viewportBbox: viewportBbox,
    formatBbox: formatBbox,
    visibleTiles: visibleTiles,
    zoomAroundPoint: zoomAroundPoint,
    clusterVehicles: clusterVehicles,
    hitScreenItem: hitScreenItem,
    findVehicleAtPoint: findVehicleAtPoint,
    distanceKm: distanceKm,
    pathLengthKm: pathLengthKm,
    distToSegment: distToSegment,
    formatCoord: formatCoord
  };
})(window);
