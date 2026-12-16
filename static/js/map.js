/*
 * Zero-dependency OpenStreetMap slippy-tile + HiDPI Canvas vehicle map renderer.
 *
 * Uses two stacked <canvas> elements (.map-tiles and .map-vehicles):
 *   - No inline style attributes (strict `style-src 'self'` CSP compliance)
 *   - Dark mode filters only the tile canvas via CSS while markers stay crisp
 *   - Local mode loads tiles from `./tiles/{z}/{x}/{y}.png`.
 *   - Web mode loads tiles from OpenStreetMap when the map is unlocked.
 */
(function (root) {
  "use strict";

  var MAX_MEM_TILES = 180;
  var DRAG_THRESHOLD_PX = 6;

  function createMap(opts) {
    var Geo = root.Geo;
    var stage = opts.stage;
    var tileCanvas = opts.tileCanvas;
    var vehicleCanvas = opts.vehicleCanvas;
    var onViewChange = typeof opts.onViewChange === "function" ? opts.onViewChange : function () {};
    var onViewRemember = typeof opts.onViewRemember === "function" ? opts.onViewRemember : function () {};
    var onUserGestureCb = typeof opts.onUserGesture === "function" ? opts.onUserGesture : function () {};
    function onUserGesture() {
      rememberHold = false;
      onUserGestureCb();
    }
    var onSelectVehicle = typeof opts.onSelectVehicle === "function" ? opts.onSelectVehicle : function () {};
    var onSelectPlace = typeof opts.onSelectPlace === "function" ? opts.onSelectPlace : function () {};
    var onSelectPath = typeof opts.onSelectPath === "function" ? opts.onSelectPath : function () {};
    var onTileStatus = typeof opts.onTileStatus === "function" ? opts.onTileStatus : function () {};
    var tileUrlTemplate =
      typeof opts.tileUrlTemplate === "string" && opts.tileUrlTemplate
        ? opts.tileUrlTemplate
        : "./tiles/{z}/{x}/{y}.png";
    var tileReferrerPolicy =
      typeof opts.tileReferrerPolicy === "string" ? opts.tileReferrerPolicy : "";
    var tilesEnabled = opts.tilesEnabled !== false;

    var tileCtx = tileCanvas.getContext("2d");
    var vehCtx = vehicleCanvas.getContext("2d");

    var view = {
      lat: opts.initialView ? opts.initialView.lat : Geo.UK_VIEW.lat,
      lon: opts.initialView ? opts.initialView.lon : Geo.UK_VIEW.lon,
      zoom: opts.initialView ? opts.initialView.zoom : Geo.UK_VIEW.zoom
    };

    var width = 1;
    var height = 1;
    var dpr = 1;

    var vehicles = [];
    var pathFeatures = [];
    var placeFeatures = [];
    var selectedId = null;
    var selectedPlaceId = null;
    var selectedPath = null;
    var userLocation = null;
    var hoveredId = null;
    var hoveredPlaceId = null;
    var hoveredCluster = null;
    var trails = new Map();
    var TRAIL_PLANE = 8;
    var TRAIL_BUS = 5;
    var reduceMotion = false;
    var pulseTimer = null;

    // Bounded in-memory LRU tile map: key "z/x/y" -> { img, state: "loading"|"ready"|"error", touched }
    var tileCache = new Map();
    var failedTiles = 0;
    var loadedTiles = 0;

    var rafPending = false;
    var moveTimer = null;
    var palette = readPalette();

    try {
      var motionQuery = root.matchMedia("(prefers-reduced-motion: reduce)");
      reduceMotion = !!(motionQuery && motionQuery.matches);
      if (motionQuery && motionQuery.addEventListener) {
        motionQuery.addEventListener("change", function (ev) {
          reduceMotion = !!ev.matches;
          syncPulse();
          scheduleDraw();
        });
      }
    } catch (err) {
      reduceMotion = false;
    }

    // Pointer / gesture state
    var activePointers = new Map();
    var dragOrigin = null;
    var didDrag = false;
    var pinchStart = null;

    function readPalette() {
      var cs = root.getComputedStyle(document.documentElement);
      var dark = document.documentElement.getAttribute("data-theme") === "dark";
      return {
        dark: dark,
        bg: cs.getPropertyValue("--bg").trim() || (dark ? "#0a0a0a" : "#ffffff"),
        text: cs.getPropertyValue("--text").trim() || (dark ? "#f5f5f5" : "#0a0a0a"),
        surface: cs.getPropertyValue("--surface").trim() || (dark ? "#111111" : "#ffffff"),
        border: cs.getPropertyValue("--border-strong").trim() || (dark ? "#454545" : "#a8a8a8"),
        plane: dark ? "#60a5fa" : "#0b5cab",
        bus: dark ? "#d97706" : "#b45309",
        train: dark ? "#34d399" : "#157347",
        selectRing: dark ? "#ffffff" : "#0a0a0a",
        // Thick white/black edge so markers stay readable on busy tiles.
        halo: dark ? "rgba(10,10,10,0.96)" : "rgba(255,255,255,0.98)",
        tilePlaceholder: dark ? "#181818" : "#ecece8",
        tileGrid: dark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.06)"
      };
    }

    function scheduleDraw() {
      if (rafPending) return;
      rafPending = true;
      root.requestAnimationFrame(function () {
        rafPending = false;
        drawTiles();
        drawVehicles();
      });
    }

    function notifyViewChanged(immediate) {
      var emit = function () {
        if (!rememberHold) onViewRemember(getView());
        onViewChange(getView(), getBbox());
      };
      if (immediate) {
        root.clearTimeout(moveTimer);
        emit();
        return;
      }
      root.clearTimeout(moveTimer);
      moveTimer = root.setTimeout(emit, 240);
    }

    function resize() {
      var rect = stage.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      // If the phone browser page-zooms, multiply backing-store DPR so markers/tiles stay sharp.
      var pageScale = 1;
      if (root.visualViewport && typeof root.visualViewport.scale === "number" && root.visualViewport.scale > 0) {
        pageScale = root.visualViewport.scale;
      }
      dpr = Math.min(3, (root.devicePixelRatio || 1) * pageScale);

      tileCanvas.width = Math.round(width * dpr);
      tileCanvas.height = Math.round(height * dpr);
      vehicleCanvas.width = Math.round(width * dpr);
      vehicleCanvas.height = Math.round(height * dpr);
      scheduleDraw();
    }

    function evictOldTiles() {
      if (tileCache.size <= MAX_MEM_TILES) return;
      var entries = Array.from(tileCache.entries());
      entries.sort(function (a, b) { return a[1].touched - b[1].touched; });
      var toDrop = tileCache.size - Math.floor(MAX_MEM_TILES * 0.8);
      for (var i = 0; i < toDrop; i++) {
        tileCache.delete(entries[i][0]);
      }
    }

    function requestTile(z, x, y) {
      var key = z + "/" + x + "/" + y;
      var existing = tileCache.get(key);
      if (existing) {
        existing.touched = Date.now();
        return existing;
      }
      var img = new Image();
      var record = { img: img, state: "loading", touched: Date.now() };
      tileCache.set(key, record);
      evictOldTiles();

      img.decoding = "async";
      if (tileReferrerPolicy) {
        img.referrerPolicy = tileReferrerPolicy;
      }
      img.onload = function () {
        record.state = "ready";
        record.touched = Date.now();
        loadedTiles += 1;
        onTileStatus({ loaded: loadedTiles, failed: failedTiles });
        scheduleDraw();
      };
      img.onerror = function () {
        record.state = "error";
        failedTiles += 1;
        onTileStatus({ loaded: loadedTiles, failed: failedTiles });
        scheduleDraw();
      };
      img.src = tileUrlTemplate
        .replace("{z}", String(z))
        .replace("{x}", String(x))
        .replace("{y}", String(y));
      return record;
    }

    /** Draw a cached ancestor tile cropped to this tile's area to avoid white flashes. */
    function drawParentFallback(ctx, tile) {
      for (var dz = 1; dz <= 3; dz++) {
        var pz = tile.z - dz;
        if (pz < 0) break;
        var factor = 1 << dz;
        var px = Math.floor(tile.x / factor);
        var py = Math.floor(tile.y / factor);
        var parent = tileCache.get(pz + "/" + px + "/" + py);
        if (parent && parent.state === "ready") {
          var sub = Geo.TILE_SIZE / factor;
          var sx = (tile.x % factor) * sub;
          var sy = (tile.y % factor) * sub;
          ctx.drawImage(
            parent.img,
            sx,
            sy,
            sub,
            sub,
            tile.drawX,
            tile.drawY,
            tile.drawSize + 0.5,
            tile.drawSize + 0.5
          );
          return true;
        }
      }
      return false;
    }

    function drawTiles() {
      tileCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      tileCtx.fillStyle = palette.tilePlaceholder;
      tileCtx.fillRect(0, 0, width, height);

      if (!tilesEnabled) return;

      var plan = Geo.visibleTiles(view, width, height);
      var list = plan.tiles;
      for (var i = 0; i < list.length; i++) {
        var t = list[i];
        var rec = requestTile(t.z, t.x, t.y);
        if (rec.state === "ready") {
          tileCtx.drawImage(rec.img, t.drawX, t.drawY, t.drawSize + 0.5, t.drawSize + 0.5);
        } else {
          var drewParent = drawParentFallback(tileCtx, t);
          if (!drewParent) {
            tileCtx.strokeStyle = palette.tileGrid;
            tileCtx.lineWidth = 1;
            tileCtx.strokeRect(t.drawX, t.drawY, t.drawSize, t.drawSize);
          }
        }
      }
    }

    function headingRad(headingDeg) {
      var deg = typeof headingDeg === "number" && Number.isFinite(headingDeg) ? headingDeg : 0;
      return (deg * Math.PI) / 180;
    }

    function isGroundPlane(v) {
      return !!(v && v.type === "plane" && v.fields && v.fields.altitudeFt === "ground");
    }

    // Soft drop shadow under markers; switched off for very dense maps (cost).
    var softShadows = true;
    var interactUntil = 0;
    // While true the view is not written to storage (set after "show my location").
    var rememberHold = false;
    var wheelTimer = 0;

    function shadowOn(ctx) {
      if (!softShadows) return;
      ctx.shadowColor = palette.dark ? "rgba(0,0,0,0.7)" : "rgba(15,23,42,0.38)";
      ctx.shadowBlur = 7;
      ctx.shadowOffsetY = 2;
    }

    function shadowOff(ctx) {
      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
    }

    // Selected marker: soft glow disc, a steady ring, and a ripple that expands and fades.
    function drawSelectRing(ctx, radius) {
      var wave = 0.35;
      if (!reduceMotion) wave = (Date.now() % 1700) / 1700;
      var breathe = reduceMotion ? 0 : Math.sin(Date.now() / 520) * 1.2;
      ctx.save();
      ctx.beginPath();
      ctx.arc(0, 0, radius + 2 + breathe, 0, Math.PI * 2);
      ctx.globalAlpha = 0.14;
      ctx.fillStyle = palette.selectRing;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(0, 0, radius + breathe, 0, Math.PI * 2);
      ctx.strokeStyle = palette.selectRing;
      ctx.lineWidth = 2.6;
      ctx.stroke();
      if (!reduceMotion) {
        ctx.beginPath();
        ctx.arc(0, 0, radius + wave * 16, 0, Math.PI * 2);
        ctx.globalAlpha = (1 - wave) * 0.5;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawPlaneMarker(ctx, x, y, headingDeg, isSelected, isHovered, showTick) {
      var s = isSelected ? 1.34 : (isHovered ? 1.16 : 1.08);
      ctx.save();
      ctx.translate(x, y);
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      if (isSelected) drawSelectRing(ctx, 20);
      ctx.rotate(headingRad(headingDeg));
      ctx.scale(s, s);
      if (showTick) {
        ctx.beginPath();
        ctx.moveTo(0, -13);
        ctx.lineTo(0, -20);
        ctx.strokeStyle = palette.plane;
        ctx.lineWidth = 2.2;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(0, -12);
      ctx.lineTo(1.6, -4);
      ctx.lineTo(11, 1);
      ctx.lineTo(11, 3.2);
      ctx.lineTo(1.7, 1.2);
      ctx.lineTo(1.4, 7);
      ctx.lineTo(4.6, 9.2);
      ctx.lineTo(4.6, 10.6);
      ctx.lineTo(0, 9.2);
      ctx.lineTo(-4.6, 10.6);
      ctx.lineTo(-4.6, 9.2);
      ctx.lineTo(-1.4, 7);
      ctx.lineTo(-1.7, 1.2);
      ctx.lineTo(-11, 3.2);
      ctx.lineTo(-11, 1);
      ctx.lineTo(-1.6, -4);
      ctx.closePath();
      shadowOn(ctx);
      ctx.lineWidth = 3;
      ctx.strokeStyle = palette.halo;
      ctx.stroke();
      shadowOff(ctx);
      ctx.fillStyle = palette.plane;
      ctx.fill();
      ctx.restore();
    }

    function drawBusMarker(ctx, x, y, label, headingDeg, isSelected, isHovered) {
      var r = isSelected ? 12.5 : (isHovered ? 11.5 : 10.5);
      var text = String(label || "B").slice(0, 5);
      var w = Math.max(r * 2, text.length * 6.8 + 12);
      var h = r * 1.75;
      var hasHeading = typeof headingDeg === "number" && Number.isFinite(headingDeg);

      ctx.save();
      ctx.translate(x, y);

      if (hasHeading) {
        ctx.save();
        ctx.rotate((headingDeg * Math.PI) / 180);
        ctx.beginPath();
        ctx.moveTo(0, -(h / 2 + 6));
        ctx.lineTo(3.2, -(h / 2 + 1.2));
        ctx.lineTo(-3.2, -(h / 2 + 1.2));
        ctx.closePath();
        ctx.fillStyle = palette.bus;
        ctx.fill();
        ctx.restore();
      }

      if (isSelected) drawSelectRing(ctx, Math.max(w, h) / 2 + 7);

      roundRect(ctx, -w / 2, -h / 2, w, h, h / 2.2);
      shadowOn(ctx);
      ctx.fillStyle = palette.bus;
      ctx.fill();
      shadowOff(ctx);
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = palette.halo;
      ctx.stroke();

      ctx.fillStyle = "#ffffff";
      ctx.font = "700 11px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, 0, 0.5);
      ctx.restore();
    }

    function drawTrainMarker(ctx, x, y, label, headingDeg, positionType, isSelected, isHovered) {
      var isApprox = positionType === "estimate" || positionType === "timing_point";
      var r = isSelected ? 11.5 : (isHovered ? 10.5 : 9.5);
      var hasHeading = typeof headingDeg === "number" && Number.isFinite(headingDeg);

      ctx.save();
      ctx.translate(x, y);

      if (isApprox) {
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(0, 0, r + 5, 0, Math.PI * 2);
        ctx.strokeStyle = palette.train;
        ctx.lineWidth = 1.8;
        ctx.stroke();
        ctx.restore();
      }

      if (isSelected) drawSelectRing(ctx, r + 9);

      if (hasHeading) {
        ctx.rotate((headingDeg * Math.PI) / 180);
        ctx.beginPath();
        ctx.moveTo(0, -(r + 2));
        ctx.lineTo(r * 0.78, -r * 0.15);
        ctx.lineTo(r * 0.65, r * 0.85);
        ctx.lineTo(-r * 0.65, r * 0.85);
        ctx.lineTo(-r * 0.78, -r * 0.15);
        ctx.closePath();
      } else {
        // Symmetric rail badge when timing-point feed has no compass heading.
        roundRect(ctx, -r * 0.82, -r * 0.82, r * 1.64, r * 1.64, 4);
      }
      shadowOn(ctx);
      ctx.lineWidth = 3;
      ctx.strokeStyle = palette.halo;
      ctx.stroke();
      shadowOff(ctx);
      ctx.fillStyle = palette.train;
      ctx.fill();

      // Inner white rail bar
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(-2.2, -3.8, 4.4, 7.6);
      ctx.restore();
    }

    function drawTag(ctx, x, y, text) {
      if (!text) return;
      ctx.save();
      ctx.font = "600 11px system-ui, -apple-system, sans-serif";
      var metrics = ctx.measureText(text);
      var padX = 5;
      var boxW = metrics.width + padX * 2;
      var boxH = 18;
      var bx = x - boxW / 2;
      var by = y + 14;
      roundRect(ctx, bx, by, boxW, boxH, 4);
      ctx.fillStyle = palette.surface;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = palette.border;
      ctx.stroke();
      ctx.fillStyle = palette.text;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, x, by + boxH / 2 + 0.5);
      ctx.restore();
    }

    function roundRect(ctx, x, y, w, h, r) {
      var rad = Math.min(r, w / 2, h / 2);
      ctx.beginPath();
      ctx.moveTo(x + rad, y);
      ctx.arcTo(x + w, y, x + w, y + h, rad);
      ctx.arcTo(x + w, y + h, x, y + h, rad);
      ctx.arcTo(x, y + h, x, y, rad);
      ctx.arcTo(x, y, x + w, y, rad);
      ctx.closePath();
    }

    function rememberTrail(v) {
      if (!v || !v.id || v.type === "train" || isGroundPlane(v)) {
        if (v && v.id) trails.delete(v.id);
        return;
      }
      var limit = v.type === "plane" ? TRAIL_PLANE : TRAIL_BUS;
      var minKm = v.type === "plane" ? 0.4 : 0.05;
      var trail = trails.get(v.id);
      if (!trail) trail = [];
      var last = trail.length ? trail[trail.length - 1] : null;
      if (!last || Geo.distanceKm(last.lat, last.lon, v.lat, v.lon) >= minKm) {
        trail.push({ lat: v.lat, lon: v.lon });
        if (trail.length > limit) trail.splice(0, trail.length - limit);
      }
      trails.set(v.id, trail);
    }

    function syncTrails(list) {
      var seen = {};
      for (var i = 0; i < list.length; i++) {
        var v = list[i];
        if (!v || !v.id) continue;
        seen[v.id] = true;
        rememberTrail(v);
      }
      Array.from(trails.keys()).forEach(function (id) {
        if (!seen[id]) trails.delete(id);
      });
    }

    function drawTrail(v) {
      if (v.type === "train" || isGroundPlane(v)) return;
      var trail = trails.get(v.id);
      if (!trail || trail.length < 2) return;
      vehCtx.save();
      vehCtx.lineCap = "round";
      vehCtx.lineJoin = "round";
      var colour = v.type === "bus" ? palette.bus : palette.plane;
      var widthPx = v.type === "bus" ? 1.6 : 2.2;
      for (var i = 1; i < trail.length; i++) {
        var a = Geo.latLonToScreen(trail[i - 1].lat, trail[i - 1].lon, view, width, height);
        var b = Geo.latLonToScreen(trail[i].lat, trail[i].lon, view, width, height);
        vehCtx.beginPath();
        vehCtx.moveTo(a.x, a.y);
        vehCtx.lineTo(b.x, b.y);
        vehCtx.strokeStyle = colour;
        vehCtx.globalAlpha = 0.18 + (0.7 * i) / trail.length;
        vehCtx.lineWidth = widthPx;
        vehCtx.stroke();
      }
      vehCtx.restore();
    }

    function dominantMode(modes) {
      var best = "plane";
      var bestN = -1;
      ["plane", "bus", "train"].forEach(function (mode) {
        var n = modes && modes[mode] ? modes[mode] : 0;
        if (n > bestN) {
          bestN = n;
          best = mode;
        }
      });
      return best;
    }

    function modeColour(mode) {
      if (mode === "bus") return palette.bus;
      if (mode === "train") return palette.train;
      return palette.plane;
    }

    function drawCluster(item, isHovered) {
      var r = isHovered ? 20 : 18;
      var mixed = ["plane", "bus", "train"].filter(function (mode) {
        return item.modes && item.modes[mode] > 0;
      }).length > 1;
      vehCtx.save();
      vehCtx.translate(item.x, item.y);
      var clusterColour = modeColour(dominantMode(item.modes));
      vehCtx.beginPath();
      vehCtx.arc(0, 0, r + 7, 0, Math.PI * 2);
      vehCtx.globalAlpha = isHovered ? 0.3 : 0.2;
      vehCtx.fillStyle = clusterColour;
      vehCtx.fill();
      vehCtx.globalAlpha = 1;
      vehCtx.beginPath();
      vehCtx.arc(0, 0, r, 0, Math.PI * 2);
      shadowOn(vehCtx);
      vehCtx.fillStyle = clusterColour;
      vehCtx.fill();
      shadowOff(vehCtx);
      vehCtx.lineWidth = 3;
      vehCtx.strokeStyle = palette.halo;
      vehCtx.stroke();
      if (mixed) {
        vehCtx.beginPath();
        vehCtx.arc(0, 0, r - 4.5, 0, Math.PI * 2);
        vehCtx.strokeStyle = "#ffffff";
        vehCtx.lineWidth = 1.7;
        vehCtx.stroke();
      }
      vehCtx.fillStyle = "#ffffff";
      vehCtx.font = "700 13px system-ui, -apple-system, sans-serif";
      vehCtx.textAlign = "center";
      vehCtx.textBaseline = "middle";
      vehCtx.fillText(String(item.count), 0, 0.5);
      vehCtx.restore();
    }

    function screenItems() {
      var items = Geo.clusterVehicles(vehicles, view, width, height);
      if (!selectedId) return items;
      for (var i = 0; i < items.length; i++) {
        if (items[i].kind === "vehicle" && items[i].vehicle.id === selectedId) return items;
      }
      for (var j = 0; j < vehicles.length; j++) {
        var selected = vehicles[j];
        if (!selected || selected.id !== selectedId) continue;
        var pos = Geo.latLonToScreen(selected.lat, selected.lon, view, width, height);
        items.push({ kind: "vehicle", vehicle: selected, x: pos.x, y: pos.y });
        break;
      }
      return items;
    }

    function pathStroke(kind) {
      var Paths = root.TransportPaths;
      if (Paths && Paths.KIND_COLOURS && Paths.KIND_COLOURS[kind]) return Paths.KIND_COLOURS[kind];
      return "#94a3b8";
    }

    function tracePath(f) {
      vehCtx.beginPath();
      for (var j = 0; j < f.coords.length; j++) {
        var pt = f.coords[j];
        var scr = Geo.latLonToScreen(pt[0], pt[1], view, width, height);
        if (j === 0) vehCtx.moveTo(scr.x, scr.y);
        else vehCtx.lineTo(scr.x, scr.y);
      }
      vehCtx.lineJoin = "round";
      vehCtx.lineCap = "round";
    }

    function drawPaths() {
      if (!pathFeatures.length && !selectedPath) return;
      for (var i = 0; i < pathFeatures.length; i++) {
        var f = pathFeatures[i];
        if (!f || !Array.isArray(f.coords) || f.coords.length < 2) continue;
        tracePath(f);
        vehCtx.strokeStyle = pathStroke(f.kind);
        vehCtx.lineWidth = f.kind === "cycle_route" ? 3.2 : 2.2;
        vehCtx.globalAlpha = 0.88;
        vehCtx.stroke();
        vehCtx.globalAlpha = 1;
      }
      if (selectedPath && Array.isArray(selectedPath.coords) && selectedPath.coords.length >= 2) {
        tracePath(selectedPath);
        vehCtx.strokeStyle = palette.selectRing;
        vehCtx.lineWidth = 8;
        vehCtx.globalAlpha = 0.85;
        vehCtx.stroke();
        tracePath(selectedPath);
        vehCtx.strokeStyle = pathStroke(selectedPath.kind);
        vehCtx.lineWidth = 4;
        vehCtx.globalAlpha = 1;
        vehCtx.stroke();
      }
    }

    /** Nearest path line within a few pixels of the tap, or null. */
    function hitPath(pt) {
      var best = null;
      var bestDist = 12;
      for (var i = 0; i < pathFeatures.length; i++) {
        var f = pathFeatures[i];
        if (!f || !Array.isArray(f.coords) || f.coords.length < 2) continue;
        var prev = null;
        for (var j = 0; j < f.coords.length; j++) {
          var c = f.coords[j];
          var cur = Geo.latLonToScreen(c[0], c[1], view, width, height);
          if (prev) {
            var d = Geo.distToSegment(pt.x, pt.y, prev.x, prev.y, cur.x, cur.y);
            if (d < bestDist) {
              bestDist = d;
              best = f;
            }
          }
          prev = cur;
        }
      }
      return best;
    }

    function placeColour(kind) {
      var Places = root.TransportPlaces;
      if (Places && Places.KIND_COLOURS && Places.KIND_COLOURS[kind]) return Places.KIND_COLOURS[kind];
      return "#ea580c";
    }

    function drawPlacePin(place, isSelected, isHovered) {
      var pos = Geo.latLonToScreen(place.lat, place.lon, view, width, height);
      if (pos.x < -24 || pos.x > width + 24 || pos.y < -24 || pos.y > height + 24) return;
      var r = isSelected || isHovered ? 7 : 5.5;
      var pinColour = placeColour(place.kind);
      if (isSelected && !reduceMotion) {
        var wave = (Date.now() % 1700) / 1700;
        vehCtx.beginPath();
        vehCtx.arc(pos.x, pos.y, r + 4 + wave * 16, 0, Math.PI * 2);
        vehCtx.globalAlpha = (1 - wave) * 0.45;
        vehCtx.lineWidth = 2;
        vehCtx.strokeStyle = pinColour;
        vehCtx.stroke();
        vehCtx.globalAlpha = 1;
      }
      vehCtx.beginPath();
      vehCtx.arc(pos.x, pos.y, r + 4, 0, Math.PI * 2);
      vehCtx.globalAlpha = isSelected || isHovered ? 0.32 : 0.2;
      vehCtx.fillStyle = pinColour;
      vehCtx.fill();
      vehCtx.globalAlpha = 1;
      vehCtx.beginPath();
      vehCtx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
      shadowOn(vehCtx);
      vehCtx.fillStyle = pinColour;
      vehCtx.fill();
      shadowOff(vehCtx);
      vehCtx.lineWidth = isSelected ? 2.2 : 1.2;
      vehCtx.strokeStyle = "#ffffff";
      vehCtx.stroke();
      if (isSelected || isHovered) {
        drawTag(vehCtx, pos.x, pos.y, place.name);
      }
    }

    function drawPlaces() {
      if (!placeFeatures.length) return;
      var selected = null;
      for (var i = 0; i < placeFeatures.length; i++) {
        var p = placeFeatures[i];
        if (!p) continue;
        if (p.id === selectedPlaceId) {
          selected = p;
          continue;
        }
        drawPlacePin(p, false, p.id === hoveredPlaceId);
      }
      if (selected) drawPlacePin(selected, true, true);
    }

    /** Blue "you are here" dot with an accuracy ring. Lives only in memory. */
    function drawUserLocation() {
      if (!userLocation) return;
      var pos = Geo.latLonToScreen(userLocation.lat, userLocation.lon, view, width, height);
      if (pos.x < -80 || pos.x > width + 80 || pos.y < -80 || pos.y > height + 80) return;
      var metresPerPx = (156543.03392 * Math.cos((userLocation.lat * Math.PI) / 180)) / Math.pow(2, view.zoom);
      var ring = Math.min(400, (userLocation.accuracy || 0) / Math.max(metresPerPx, 0.01));
      if (ring > 10) {
        vehCtx.beginPath();
        vehCtx.arc(pos.x, pos.y, ring, 0, Math.PI * 2);
        vehCtx.fillStyle = "rgba(37, 99, 235, 0.14)";
        vehCtx.fill();
        vehCtx.lineWidth = 1;
        vehCtx.strokeStyle = "rgba(37, 99, 235, 0.45)";
        vehCtx.stroke();
      }
      vehCtx.beginPath();
      vehCtx.arc(pos.x, pos.y, 8.5, 0, Math.PI * 2);
      vehCtx.fillStyle = "#ffffff";
      vehCtx.fill();
      vehCtx.beginPath();
      vehCtx.arc(pos.x, pos.y, 6, 0, Math.PI * 2);
      vehCtx.fillStyle = "#2563eb";
      vehCtx.fill();
    }

    function setUserLocation(loc) {
      userLocation = loc && isFinite(loc.lat) && isFinite(loc.lon)
        ? { lat: loc.lat, lon: loc.lon, accuracy: Number(loc.accuracy) || 0 }
        : null;
      scheduleDraw();
    }

    function hitPlace(pt) {
      if (!placeFeatures.length) return null;
      var best = null;
      var bestDist = 16;
      for (var i = 0; i < placeFeatures.length; i++) {
        var p = placeFeatures[i];
        if (!p) continue;
        var scr = Geo.latLonToScreen(p.lat, p.lon, view, width, height);
        var dx = scr.x - pt.x;
        var dy = scr.y - pt.y;
        var dist = Math.sqrt(dx * dx + dy * dy);
        if (dist <= bestDist) {
          bestDist = dist;
          best = p;
        }
      }
      return best;
    }

    function drawVehicles() {
      vehCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      vehCtx.clearRect(0, 0, width, height);
      // Soft shadows cost a blur per marker, so skip them while the map is moving
      // and on dense maps; they come back as soon as the gesture ends.
      var moving = activePointers.size > 0 || !!flyRaf || Date.now() < interactUntil;
      softShadows = !moving && vehicles.length + placeFeatures.length <= 120;
      drawPaths();
      drawPlaces();
      drawUserLocation();
      if (!vehicles.length) return;

      var items = screenItems();
      var selectedItem = null;
      var showTags = vehicles.length > 60 ? view.zoom >= 11 : view.zoom >= 8;

      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        if (item.kind === "vehicle" && item.vehicle.id === selectedId) {
          selectedItem = item;
          continue;
        }
        if (item.kind === "cluster") {
          drawCluster(item, hoveredCluster === item.x + ":" + item.y);
        } else {
          drawTrail(item.vehicle);
          renderSingleVehicle(item.vehicle, false, item.vehicle.id === hoveredId, showTags, item.x, item.y);
        }
      }

      if (selectedItem) {
        drawTrail(selectedItem.vehicle);
        renderSingleVehicle(selectedItem.vehicle, true, true, true, selectedItem.x, selectedItem.y);
      }
    }

    function renderSingleVehicle(v, isSelected, isHovered, showTag, x, y) {
      if (x < -48 || x > width + 48 || y < -48 || y > height + 48) return;
      var movingPlane = v.type === "plane" && !isGroundPlane(v) && typeof v.speed === "number" && v.speed > 0;

      if (v.type === "plane") {
        drawPlaneMarker(vehCtx, x, y, v.heading, isSelected, isHovered, movingPlane);
        if (showTag || isSelected || isHovered) drawTag(vehCtx, x, y, v.label);
      } else if (v.type === "bus") {
        drawBusMarker(vehCtx, x, y, v.label, v.heading, isSelected, isHovered);
        if (isSelected || isHovered) drawTag(vehCtx, x, y, "Bus " + v.label);
      } else if (v.type === "train") {
        drawTrainMarker(vehCtx, x, y, v.label, v.heading, v.positionType, isSelected, isHovered);
        if (showTag || isSelected || isHovered) drawTag(vehCtx, x, y, v.label);
      }
    }

    function syncPulse() {
      var want = !!((selectedId || selectedPlaceId) && !reduceMotion);
      if (want && !pulseTimer) {
        pulseTimer = root.setInterval(function () {
          if ((!selectedId && !selectedPlaceId) || reduceMotion) {
            root.clearInterval(pulseTimer);
            pulseTimer = null;
            return;
          }
          drawVehicles();
        }, 80);
      } else if (!want && pulseTimer) {
        root.clearInterval(pulseTimer);
        pulseTimer = null;
      }
    }

    function applyHover(pt) {
      var hit = Geo.hitScreenItem(screenItems(), pt.x, pt.y);
      var nextHover = hit && hit.kind === "vehicle" ? hit.vehicle.id : null;
      var nextCluster = hit && hit.kind === "cluster" ? hit.x + ":" + hit.y : null;
      var nextPlace = null;
      if (!nextHover && !nextCluster) {
        var placeHit = hitPlace(pt);
        nextPlace = placeHit ? placeHit.id : null;
      }
      if (nextHover !== hoveredId || nextCluster !== hoveredCluster || nextPlace !== hoveredPlaceId) {
        hoveredId = nextHover;
        hoveredCluster = nextCluster;
        hoveredPlaceId = nextPlace;
        stage.classList.toggle("is-hovering", !!(hoveredId || hoveredCluster || hoveredPlaceId));
        scheduleDraw();
      }
    }

    function activateHit(pt) {
      var hit = Geo.hitScreenItem(screenItems(), pt.x, pt.y);
      if (hit && hit.kind === "cluster") {
        flyTo(hit.lat, hit.lon, Math.min(Geo.MAX_ZOOM, view.zoom + 2));
        return;
      }
      if (hit && hit.kind === "vehicle") {
        onSelectVehicle(hit.vehicle);
        return;
      }
      var placeHit = hitPlace(pt);
      if (placeHit) {
        onSelectPlace(placeHit);
        return;
      }
      var pathHit = hitPath(pt);
      if (pathHit) {
        onSelectPath(pathHit);
        return;
      }
      onSelectVehicle(null);
      onSelectPlace(null);
      onSelectPath(null);
    }

    // --------------------------------------------------------- interactions

    function canvasPoint(ev) {
      var rect = vehicleCanvas.getBoundingClientRect();
      return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    }

    function onPointerDown(ev) {
      cancelFly();
      if (ev.button !== 0 && ev.pointerType === "mouse") return;
      vehicleCanvas.setPointerCapture(ev.pointerId);
      var pt = canvasPoint(ev);
      activePointers.set(ev.pointerId, pt);

      if (activePointers.size === 1) {
        dragOrigin = {
          x: pt.x,
          y: pt.y,
          centerWorld: Geo.latLonToWorld(view.lat, view.lon, view.zoom),
          zoom: view.zoom
        };
        didDrag = false;
        pinchStart = null;
      } else if (activePointers.size === 2) {
        var pts = Array.from(activePointers.values());
        var dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        pinchStart = {
          dist: Math.max(10, dist),
          zoom: view.zoom,
          midX: (pts[0].x + pts[1].x) / 2,
          midY: (pts[0].y + pts[1].y) / 2
        };
        dragOrigin = null;
        didDrag = true;
      }
    }

    function onPointerMove(ev) {
      var pt = canvasPoint(ev);

      if (!activePointers.has(ev.pointerId)) {
        if (ev.pointerType === "mouse") {
          applyHover(pt);
        }
        return;
      }

      activePointers.set(ev.pointerId, pt);
      interactUntil = Date.now() + 180;

      if (activePointers.size === 2 && pinchStart) {
        onUserGesture();
        var pts = Array.from(activePointers.values());
        var dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        var midX = (pts[0].x + pts[1].x) / 2;
        var midY = (pts[0].y + pts[1].y) / 2;
        var targetZoom = pinchStart.zoom + Math.log2(Math.max(10, dist) / pinchStart.dist);
        view = Geo.zoomAroundPoint(view, width, height, targetZoom, midX, midY);
        scheduleDraw();
        notifyViewChanged(false);
        return;
      }

      if (activePointers.size === 1 && dragOrigin) {
        var dx = pt.x - dragOrigin.x;
        var dy = pt.y - dragOrigin.y;
        if (!didDrag && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
          didDrag = true;
          stage.classList.add("is-dragging");
          onUserGesture();
        }
        if (didDrag) {
          var nextCenter = Geo.worldToLatLon(
            dragOrigin.centerWorld.x - dx,
            dragOrigin.centerWorld.y - dy,
            dragOrigin.zoom
          );
          view = { lat: nextCenter.lat, lon: nextCenter.lon, zoom: dragOrigin.zoom };
          scheduleDraw();
          notifyViewChanged(false);
        }
      }
    }

    function onPointerUp(ev) {
      var pt = canvasPoint(ev);
      var wasSingleTap = activePointers.size === 1 && !didDrag;
      activePointers.delete(ev.pointerId);
      if (activePointers.size === 0) {
        dragOrigin = null;
        pinchStart = null;
        stage.classList.remove("is-dragging");
      }
      if (wasSingleTap) {
        activateHit(pt);
      }
      interactUntil = 0;
      scheduleDraw();
    }

    function onPointerCancel(ev) {
      activePointers.delete(ev.pointerId);
      if (activePointers.size === 0) {
        dragOrigin = null;
        pinchStart = null;
        didDrag = false;
        stage.classList.remove("is-dragging");
      }
      interactUntil = 0;
      scheduleDraw();
    }

    function onWheel(ev) {
      cancelFly();
      ev.preventDefault();
      onUserGesture();
      var pt = canvasPoint(ev);
      var step = ev.deltaY < 0 ? 0.6 : -0.6;
      view = Geo.zoomAroundPoint(view, width, height, view.zoom + step, pt.x, pt.y);
      interactUntil = Date.now() + 220;
      root.clearTimeout(wheelTimer);
      wheelTimer = root.setTimeout(scheduleDraw, 260);
      scheduleDraw();
      notifyViewChanged(false);
    }

    function onDblClick(ev) {
      var pt = canvasPoint(ev);
      var hit = Geo.hitScreenItem(screenItems(), pt.x, pt.y);
      if (hit) return;
      onUserGesture();
      view = Geo.zoomAroundPoint(view, width, height, Math.min(Geo.MAX_ZOOM, Math.floor(view.zoom) + 1), pt.x, pt.y);
      scheduleDraw();
      notifyViewChanged(true);
    }

    function onKeyDown(ev) {
      var panPx = 96;
      var handled = true;
      if (ev.key === "+" || ev.key === "=") {
        zoomBy(1);
      } else if (ev.key === "-" || ev.key === "_") {
        zoomBy(-1);
      } else if (ev.key === "0") {
        resetUK();
      } else if (ev.key === "ArrowLeft") {
        panBy(-panPx, 0);
      } else if (ev.key === "ArrowRight") {
        panBy(panPx, 0);
      } else if (ev.key === "ArrowUp") {
        panBy(0, -panPx);
      } else if (ev.key === "ArrowDown") {
        panBy(0, panPx);
      } else {
        handled = false;
      }
      if (handled) ev.preventDefault();
    }

    function panBy(dx, dy) {
      cancelFly();
      onUserGesture();
      var center = Geo.latLonToWorld(view.lat, view.lon, view.zoom);
      var next = Geo.worldToLatLon(center.x + dx, center.y + dy, view.zoom);
      view = { lat: next.lat, lon: next.lon, zoom: view.zoom };
      scheduleDraw();
      notifyViewChanged(false);
    }

    function zoomBy(delta) {
      cancelFly();
      onUserGesture();
      var nextZ = Geo.clampZoom(Math.round(view.zoom + delta));
      view = Geo.zoomAroundPoint(view, width, height, nextZ, width / 2, height / 2);
      scheduleDraw();
      notifyViewChanged(true);
    }

    function flyTo(lat, lon, zoom, silent) {
      var next = {
        lat: Geo.clampLat(lat),
        lon: Geo.wrapLon(lon),
        zoom: typeof zoom === "number" ? Geo.clampZoom(zoom) : view.zoom
      };
      var same = next.lat === view.lat && next.lon === view.lon && next.zoom === view.zoom;
      cancelFly();
      if (same) return;
      if (silent) {
        view = next;
        scheduleDraw();
        onViewRemember(getView());
        return;
      }
      if (reduceMotion) {
        view = next;
        scheduleDraw();
        notifyViewChanged(true);
        return;
      }
      animateTo(next);
    }

    // Eased glide to a new view (ease-in-out cubic). Any touch, wheel, key, or
    // button press cancels it and keeps the current frame.
    var flyRaf = 0;

    function cancelFly() {
      if (flyRaf) {
        root.cancelAnimationFrame(flyRaf);
        flyRaf = 0;
      }
    }

    function animateTo(next) {
      var from = { lat: view.lat, lon: view.lon, zoom: view.zoom };
      var dLon = next.lon - from.lon;
      if (dLon > 180) dLon -= 360;
      else if (dLon < -180) dLon += 360;
      var span = Math.abs(next.lat - from.lat) + Math.abs(dLon) + Math.abs(next.zoom - from.zoom) * 4;
      var duration = Math.max(280, Math.min(720, 280 + span * 6));
      var t0 = root.performance && root.performance.now ? root.performance.now() : Date.now();

      function frame(now) {
        var t = Math.min(1, (now - t0) / duration);
        var e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        if (t >= 1) {
          flyRaf = 0;
          view = next;
          scheduleDraw();
          notifyViewChanged(true);
          return;
        }
        view = {
          lat: from.lat + (next.lat - from.lat) * e,
          lon: Geo.wrapLon(from.lon + dLon * e),
          zoom: from.zoom + (next.zoom - from.zoom) * e
        };
        scheduleDraw();
        flyRaf = root.requestAnimationFrame(frame);
      }
      flyRaf = root.requestAnimationFrame(frame);
    }

    function resetUK() {
      onUserGesture();
      flyTo(Geo.UK_VIEW.lat, Geo.UK_VIEW.lon, Geo.UK_VIEW.zoom);
    }

    function getView() {
      return { lat: view.lat, lon: view.lon, zoom: view.zoom };
    }

    function getBbox() {
      return Geo.viewportBbox(view, width, height, 0.15);
    }

    function setVehicles(nextList) {
      vehicles = Array.isArray(nextList) ? nextList : [];
      syncTrails(vehicles);
      scheduleDraw();
    }

    function setPaths(nextList) {
      pathFeatures = Array.isArray(nextList) ? nextList : [];
      scheduleDraw();
    }

    function setPlaces(nextList) {
      placeFeatures = Array.isArray(nextList) ? nextList : [];
      scheduleDraw();
    }

    function setSelectedId(id) {
      selectedId = id || null;
      syncPulse();
      scheduleDraw();
    }

    function setSelectedPath(f) {
      selectedPath = f || null;
      scheduleDraw();
    }

    function setSelectedPlaceId(id) {
      selectedPlaceId = id || null;
      syncPulse();
      scheduleDraw();
    }

    function refreshTheme() {
      palette = readPalette();
      scheduleDraw();
    }

    function retryFailedTiles() {
      var removed = 0;
      tileCache.forEach(function (rec, key) {
        if (rec.state === "error") {
          tileCache.delete(key);
          removed += 1;
        }
      });
      if (removed > 0) {
        failedTiles = Math.max(0, failedTiles - removed);
        onTileStatus({ loaded: loadedTiles, failed: failedTiles });
        scheduleDraw();
      }
    }

    function setTilesEnabled(enabled) {
      var next = !!enabled;
      if (tilesEnabled === next) return;
      tilesEnabled = next;
      scheduleDraw();
    }

    vehicleCanvas.addEventListener("pointerdown", onPointerDown);
    vehicleCanvas.addEventListener("pointermove", onPointerMove);
    vehicleCanvas.addEventListener("pointerup", onPointerUp);
    vehicleCanvas.addEventListener("pointercancel", onPointerCancel);
    vehicleCanvas.addEventListener("wheel", onWheel, { passive: false });
    vehicleCanvas.addEventListener("dblclick", onDblClick);
    stage.addEventListener("keydown", onKeyDown);
    root.addEventListener("resize", resize);
    if (root.visualViewport) {
      root.visualViewport.addEventListener("resize", resize);
      root.visualViewport.addEventListener("scroll", resize);
    }
    // Older iOS: block page pinch-zoom; the map handles its own pinch.
    document.addEventListener(
      "gesturestart",
      function (ev) {
        ev.preventDefault();
      },
      { passive: false }
    );

    resize();

    return {
      flyTo: flyTo,
      zoomBy: zoomBy,
      resetUK: resetUK,
      getView: getView,
      getBbox: getBbox,
      setVehicles: setVehicles,
      setPaths: setPaths,
      setPlaces: setPlaces,
      setSelectedId: setSelectedId,
      setSelectedPlaceId: setSelectedPlaceId,
      setSelectedPath: setSelectedPath,
      setUserLocation: setUserLocation,
      setRememberHold: function (on) { rememberHold = !!on; },
      refreshTheme: refreshTheme,
      retryFailedTiles: retryFailedTiles,
      setTilesEnabled: setTilesEnabled
    };
  }

  root.TransportMap = { create: createMap };
})(window);
