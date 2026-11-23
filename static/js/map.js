/*
 * Zero-dependency OpenStreetMap slippy-tile + HiDPI Canvas vehicle map renderer.
 *
 * Uses two stacked <canvas> elements (.map-tiles and .map-vehicles):
 *   - No inline style attributes (strict `style-src 'self'` CSP compliance)
 *   - Dark mode filters only the tile canvas via CSS while markers stay crisp
 *   - Fetches tiles exclusively from same-origin `./tiles/{z}/{x}/{y}.png`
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
    var onSelectVehicle = typeof opts.onSelectVehicle === "function" ? opts.onSelectVehicle : function () {};
    var onTileStatus = typeof opts.onTileStatus === "function" ? opts.onTileStatus : function () {};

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
    var selectedId = null;
    var hoveredId = null;

    // Bounded in-memory LRU tile map: key "z/x/y" -> { img, state: "loading"|"ready"|"error", touched }
    var tileCache = new Map();
    var failedTiles = 0;
    var loadedTiles = 0;

    var rafPending = false;
    var moveTimer = null;
    var palette = readPalette();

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
        halo: dark ? "rgba(10,10,10,0.92)" : "rgba(255,255,255,0.95)",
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
      if (immediate) {
        root.clearTimeout(moveTimer);
        onViewChange(getView(), getBbox());
        return;
      }
      root.clearTimeout(moveTimer);
      moveTimer = root.setTimeout(function () {
        onViewChange(getView(), getBbox());
      }, 240);
    }

    function resize() {
      var rect = stage.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      dpr = Math.min(2.5, root.devicePixelRatio || 1);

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
      img.src = "./tiles/" + z + "/" + x + "/" + y + ".png";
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

    function drawPlaneMarker(ctx, x, y, headingDeg, isSelected, isHovered) {
      var rad = ((typeof headingDeg === "number" ? headingDeg : 0) * Math.PI) / 180;
      var s = isSelected ? 1.25 : (isHovered ? 1.12 : 1.0);
      ctx.save();
      ctx.translate(x, y);
      if (isSelected) {
        ctx.beginPath();
        ctx.arc(0, 0, 18, 0, Math.PI * 2);
        ctx.strokeStyle = palette.selectRing;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
      ctx.rotate(rad);
      ctx.scale(s, s);
      ctx.beginPath();
      // Simple crisp aircraft silhouette pointing up (0 deg = North)
      ctx.moveTo(0, -11);
      ctx.lineTo(2.4, -3.5);
      ctx.lineTo(10.5, 1.5);
      ctx.lineTo(10.5, 3.8);
      ctx.lineTo(2.3, 1.6);
      ctx.lineTo(1.8, 7.2);
      ctx.lineTo(5.2, 9.6);
      ctx.lineTo(5.2, 11.2);
      ctx.lineTo(0, 9.7);
      ctx.lineTo(-5.2, 11.2);
      ctx.lineTo(-5.2, 9.6);
      ctx.lineTo(-1.8, 7.2);
      ctx.lineTo(-2.3, 1.6);
      ctx.lineTo(-10.5, 3.8);
      ctx.lineTo(-10.5, 1.5);
      ctx.lineTo(-2.4, -3.5);
      ctx.closePath();
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = palette.halo;
      ctx.stroke();
      ctx.fillStyle = palette.plane;
      ctx.fill();
      ctx.restore();
    }

    function drawBusMarker(ctx, x, y, label, headingDeg, isSelected, isHovered) {
      var r = isSelected ? 11.5 : (isHovered ? 10.5 : 9.5);
      var text = String(label || "B").slice(0, 5);
      var w = Math.max(r * 2, text.length * 6.5 + 10);
      var h = r * 1.75;
      var hasHeading = typeof headingDeg === "number" && Number.isFinite(headingDeg);

      ctx.save();
      ctx.translate(x, y);

      if (hasHeading) {
        ctx.save();
        ctx.rotate((headingDeg * Math.PI) / 180);
        ctx.beginPath();
        ctx.moveTo(0, -(h / 2 + 5.5));
        ctx.lineTo(3.5, -(h / 2 + 1));
        ctx.lineTo(-3.5, -(h / 2 + 1));
        ctx.closePath();
        ctx.fillStyle = palette.bus;
        ctx.fill();
        ctx.restore();
      }

      if (isSelected) {
        roundRect(ctx, -w / 2 - 4, -h / 2 - 4, w + 8, h + 8, 9);
        ctx.strokeStyle = palette.selectRing;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }

      roundRect(ctx, -w / 2, -h / 2, w, h, 6);
      ctx.fillStyle = palette.bus;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = palette.halo;
      ctx.stroke();

      ctx.fillStyle = "#ffffff";
      ctx.font = "700 10px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, 0, 0.5);
      ctx.restore();
    }

    function drawTrainMarker(ctx, x, y, label, headingDeg, positionType, isSelected, isHovered) {
      var isApprox = positionType === "estimate" || positionType === "timing_point";
      var r = isSelected ? 10.5 : (isHovered ? 9.5 : 8.5);
      var hasHeading = typeof headingDeg === "number" && Number.isFinite(headingDeg);

      ctx.save();
      ctx.translate(x, y);

      if (isApprox) {
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(0, 0, r + 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = palette.train;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.restore();
      }

      if (isSelected) {
        ctx.beginPath();
        ctx.arc(0, 0, r + 8, 0, Math.PI * 2);
        ctx.strokeStyle = palette.selectRing;
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }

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
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = palette.halo;
      ctx.stroke();
      ctx.fillStyle = palette.train;
      ctx.fill();

      // Inner white rail bar
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(-2, -3.5, 4, 7);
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

    function drawVehicles() {
      vehCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      vehCtx.clearRect(0, 0, width, height);

      if (!vehicles.length) return;

      // Draw unselected first, selected on top so selection is never buried.
      var selectedVehicle = null;
      var showTags = vehicles.length > 60 ? view.zoom >= 11 : view.zoom >= 8;

      for (var i = 0; i < vehicles.length; i++) {
        var v = vehicles[i];
        if (v.id === selectedId) {
          selectedVehicle = v;
          continue;
        }
        renderSingleVehicle(v, false, v.id === hoveredId, showTags);
      }

      if (selectedVehicle) {
        renderSingleVehicle(selectedVehicle, true, selectedVehicle.id === hoveredId, true);
      }
    }

    function renderSingleVehicle(v, isSelected, isHovered, showTag) {
      var pos = Geo.latLonToScreen(v.lat, v.lon, view, width, height);
      if (pos.x < -40 || pos.x > width + 40 || pos.y < -40 || pos.y > height + 40) return;

      if (v.type === "plane") {
        drawPlaneMarker(vehCtx, pos.x, pos.y, v.heading, isSelected, isHovered);
        if (showTag || isSelected || isHovered) drawTag(vehCtx, pos.x, pos.y, v.label);
      } else if (v.type === "bus") {
        drawBusMarker(vehCtx, pos.x, pos.y, v.label, v.heading, isSelected, isHovered);
        if (isSelected || isHovered) drawTag(vehCtx, pos.x, pos.y, "Bus " + v.label);
      } else if (v.type === "train") {
        drawTrainMarker(vehCtx, pos.x, pos.y, v.label, v.heading, v.positionType, isSelected, isHovered);
        if (showTag || isSelected || isHovered) drawTag(vehCtx, pos.x, pos.y, v.label);
      }
    }

    // --------------------------------------------------------- interactions

    function canvasPoint(ev) {
      var rect = vehicleCanvas.getBoundingClientRect();
      return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    }

    function onPointerDown(ev) {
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
          var hit = Geo.findVehicleAtPoint(vehicles, view, width, height, pt.x, pt.y, 20);
          var nextHover = hit ? hit.id : null;
          if (nextHover !== hoveredId) {
            hoveredId = nextHover;
            stage.classList.toggle("is-hovering", !!hoveredId);
            scheduleDraw();
          }
        }
        return;
      }

      activePointers.set(ev.pointerId, pt);

      if (activePointers.size === 2 && pinchStart) {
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
        var hit = Geo.findVehicleAtPoint(vehicles, view, width, height, pt.x, pt.y, 24);
        onSelectVehicle(hit || null);
      }
    }

    function onWheel(ev) {
      ev.preventDefault();
      var pt = canvasPoint(ev);
      var step = ev.deltaY < 0 ? 0.6 : -0.6;
      view = Geo.zoomAroundPoint(view, width, height, view.zoom + step, pt.x, pt.y);
      scheduleDraw();
      notifyViewChanged(false);
    }

    function onDblClick(ev) {
      var pt = canvasPoint(ev);
      var hit = Geo.findVehicleAtPoint(vehicles, view, width, height, pt.x, pt.y, 20);
      if (hit) return;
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
      var center = Geo.latLonToWorld(view.lat, view.lon, view.zoom);
      var next = Geo.worldToLatLon(center.x + dx, center.y + dy, view.zoom);
      view = { lat: next.lat, lon: next.lon, zoom: view.zoom };
      scheduleDraw();
      notifyViewChanged(false);
    }

    function zoomBy(delta) {
      var nextZ = Geo.clampZoom(Math.round(view.zoom + delta));
      view = Geo.zoomAroundPoint(view, width, height, nextZ, width / 2, height / 2);
      scheduleDraw();
      notifyViewChanged(true);
    }

    function flyTo(lat, lon, zoom) {
      view = {
        lat: Geo.clampLat(lat),
        lon: Geo.wrapLon(lon),
        zoom: typeof zoom === "number" ? Geo.clampZoom(zoom) : view.zoom
      };
      scheduleDraw();
      notifyViewChanged(true);
    }

    function resetUK() {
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
      scheduleDraw();
    }

    function setSelectedId(id) {
      selectedId = id || null;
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

    vehicleCanvas.addEventListener("pointerdown", onPointerDown);
    vehicleCanvas.addEventListener("pointermove", onPointerMove);
    vehicleCanvas.addEventListener("pointerup", onPointerUp);
    vehicleCanvas.addEventListener("pointercancel", onPointerUp);
    vehicleCanvas.addEventListener("wheel", onWheel, { passive: false });
    vehicleCanvas.addEventListener("dblclick", onDblClick);
    stage.addEventListener("keydown", onKeyDown);
    root.addEventListener("resize", resize);

    resize();

    return {
      resize: resize,
      redraw: scheduleDraw,
      flyTo: flyTo,
      zoomBy: zoomBy,
      resetUK: resetUK,
      getView: getView,
      getBbox: getBbox,
      setVehicles: setVehicles,
      setSelectedId: setSelectedId,
      refreshTheme: refreshTheme,
      retryFailedTiles: retryFailedTiles
    };
  }

  root.TransportMap = { create: createMap };
})(window);
