/*
 * Public Transport PWA — map-first UI controller.
 *
 * Launch posture:
 *   - Opens directly on the UK OpenStreetMap view via local 127.0.0.1 tile cache.
 *   - All transport modes (Plane, Bus, Train, All) start OFF so zero vehicle
 *     requests fire until the user enables a mode.
 *   - Never requests GPS; place navigation uses typed search only.
 *   - All DOM nodes are built via createElement/textContent (no innerHTML).
 */
(function () {
  "use strict";

  var CFG = window.TRANSPORT_CONFIG || {};
  var RUNTIME_MODE = window.TransportConfig
    ? window.TransportConfig.detectRuntimeMode(window.location.hostname, CFG)
    : "local";
  var WORKER_URL = window.TransportConfig
    ? window.TransportConfig.normalizeWorkerUrl(CFG.workerUrl)
    : "";
  var IS_REMOTE = RUNTIME_MODE === "remote";

  var POLL_INTERVAL_MS = IS_REMOTE ? 30000 : 15000;
  var POLL_MAX_MS = 120000;
  var pollDelayMs = POLL_INTERVAL_MS;
  var failureStreak = 0;

  var $ = function (id) { return document.getElementById(id); };

  var state = {
    modes: window.TransportSearch.createModeState(),
    vehicles: [],
    sources: {},
    meta: null,
    fetchedAt: null,
    selectedId: null,
    followSelected: false,
    paused: false,
    offline: !navigator.onLine,
    loading: false,
    locked: IS_REMOTE,
    passphrase: "",
    openSheetId: null,
    recents: [],
    searchItems: [],
    searchHighlight: -1,
    tileFailedCount: 0
  };

  var remoteCache = {
    plane: { vehicles: [], fetchedAt: null, ts: 0, source: null },
    train: { vehicles: [], fetchedAt: null, ts: 0, source: null },
    bus: { vehicles: [], fetchedAt: null, ts: 0, bboxKey: "", source: null }
  };

  var map = null;
  var pollTimer = null;
  var activeFetch = null;

  // ------------------------------------------------------------------ utils

  function toast(message) {
    var node = $("toast");
    if (!node) return;
    node.textContent = message;
    node.hidden = false;
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(function () { node.hidden = true; }, 2400);
  }

  function formatTimeShort(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function formatHeading(deg) {
    if (typeof deg !== "number" || !Number.isFinite(deg)) return "—";
    var dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    var idx = Math.round(((deg % 360) / 45)) % 8;
    return Math.round(deg) + "° (" + dirs[idx] + ")";
  }

  function modeDisplayName(mode) {
    if (mode === "plane") return "Plane";
    if (mode === "bus") return "Bus";
    if (mode === "train") return "Train";
    return "Transport";
  }

  function uniqueSourceNames(sourcesObj) {
    var seen = Object.create(null);
    var list = [];
    var keys = Object.keys(sourcesObj || {});
    for (var i = 0; i < keys.length; i++) {
      var info = sourcesObj[keys[i]];
      if (info && info.name && !seen[info.name]) {
        seen[info.name] = true;
        list.push(info.name);
      }
    }
    return list;
  }

  function findSelectedVehicle() {
    if (!state.selectedId) return null;
    for (var i = 0; i < state.vehicles.length; i++) {
      if (state.vehicles[i].id === state.selectedId) return state.vehicles[i];
    }
    return null;
  }

  // ------------------------------------------------------------- status bar

  function renderStatus() {
    var pill = $("status-pill");
    var badge = $("source-badge");
    var sep = $("attr-sep");
    var feedSummary = $("sources-feed-name");
    var liveControls = $("live-controls");
    var pauseBtn = $("btn-pause");
    var active = window.TransportSearch.activeModesList(state.modes);

    if (liveControls) liveControls.hidden = active.length === 0;
    if (pauseBtn) {
      pauseBtn.setAttribute("aria-pressed", String(state.paused));
      pauseBtn.textContent = state.paused ? "Resume" : "Pause";
    }

    var sourceNames = uniqueSourceNames(state.sources);
    var sourceLabel = sourceNames.join(" · ");

    if (badge && sep) {
      if (active.length > 0 && sourceLabel) {
        badge.textContent = sourceLabel;
        badge.hidden = false;
        sep.hidden = false;
      } else {
        badge.textContent = "";
        badge.hidden = true;
        sep.hidden = true;
      }
    }

    if (feedSummary) {
      feedSummary.textContent = active.length > 0 && sourceLabel
        ? sourceLabel
        : "None switched on yet";
    }

    if (!pill) return;
    pill.classList.remove("is-warn", "is-bad");

    if (state.offline) {
      pill.classList.add("is-bad");
      pill.textContent = "Offline — live updates paused; cached map tiles only.";
      return;
    }

    if (active.length === 0) {
      pill.textContent = "Select Plane, Bus, Train, or All to show transport on the map.";
      return;
    }

    if (state.paused) {
      pill.classList.add("is-warn");
      pill.textContent = "Updates paused · " + state.vehicles.length + " shown" +
        (sourceLabel ? " · " + sourceLabel : "");
      return;
    }

    if (state.loading && !state.fetchedAt) {
      pill.textContent = "Loading " + active.join(", ") + "…";
      return;
    }

    var countWord = state.vehicles.length === 1 ? "vehicle" : "vehicles";
    var timePart = state.fetchedAt ? " · " + formatTimeShort(state.fetchedAt) : "";
    var countText = state.meta && state.meta.truncated && state.meta.totalInBbox > state.vehicles.length
      ? state.vehicles.length + " of " + state.meta.totalInBbox.toLocaleString() + " " + countWord + " in view (zoom in for all)"
      : state.vehicles.length + " " + countWord + " in view";
    if (state.tileFailedCount > 0) {
      countText += " · " + state.tileFailedCount + " map tiles failed";
    }

    var errors = [];
    Object.keys(state.sources || {}).forEach(function (k) {
      if (state.sources[k] && state.sources[k].error) {
        errors.push(modeDisplayName(k) + ": " + state.sources[k].error);
      }
    });
    if (errors.length) {
      pill.classList.add("is-warn");
      pill.textContent = countText + " · " + errors[0];
      return;
    }

    pill.textContent = countText +
      (sourceLabel ? " · " + sourceLabel : "") + timePart;
  }

  // ----------------------------------------------------------- mode toggles

  function renderModeButtons() {
    var allOn = window.TransportSearch.isAllActive(state.modes);
    document.querySelectorAll(".mode-chip[data-mode]").forEach(function (btn) {
      var mode = btn.getAttribute("data-mode");
      var on = mode === "all" ? allOn : !!state.modes[mode];
      btn.setAttribute("aria-pressed", String(on));
    });
  }

  function setModes(nextModes) {
    state.modes = nextModes;
    renderModeButtons();
    var active = window.TransportSearch.activeModesList(state.modes);

    if (active.length === 0) {
      stopPolling();
      abortPendingFetch();
      state.vehicles = [];
      state.sources = {};
      state.meta = null;
      state.fetchedAt = null;
      state.paused = false;
      state.loading = false;
      selectVehicle(null);
      if (map) map.setVehicles([]);
      renderStatus();
      return;
    }

    // If the currently selected vehicle belongs to a mode that was turned off, close its card.
    var kept = [];
    for (var i = 0; i < state.vehicles.length; i++) {
      var item = state.vehicles[i];
      if (item && state.modes[item.type]) kept.push(item);
    }
    if (kept.length !== state.vehicles.length) {
      state.vehicles = kept;
      if (map) map.setVehicles(kept);
    }
    var sel = findSelectedVehicle();
    if (state.selectedId && !sel) {
      selectVehicle(null);
    }

    fetchVehicles();
    schedulePolling();
  }

  // ------------------------------------------------------------- data fetch

  function abortPendingFetch() {
    if (activeFetch) {
      try { activeFetch.abort(); } catch (err) { /* ignore */ }
      activeFetch = null;
    }
  }

  function stopPolling() {
    if (pollTimer) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePolling() {
    stopPolling();
    var active = window.TransportSearch.activeModesList(state.modes);
    if (!active.length || state.locked || state.paused || state.offline || document.hidden) return;
    pollTimer = window.setTimeout(function () {
      pollTimer = null;
      if (!state.locked && !state.paused && !state.offline && !document.hidden) {
        fetchVehicles(false);
      }
    }, pollDelayMs);
  }

  function noteProxyReachable() {
    if (failureStreak === 0 && pollDelayMs === POLL_INTERVAL_MS) {
      schedulePolling();
      return;
    }
    failureStreak = 0;
    pollDelayMs = POLL_INTERVAL_MS;
    schedulePolling();
  }

  function noteProxyUnreachable() {
    failureStreak = Math.min(failureStreak + 1, 6);
    pollDelayMs = Math.min(POLL_MAX_MS, POLL_INTERVAL_MS * Math.pow(2, failureStreak));
    schedulePolling();
  }

  function applyVehiclePayload(payload) {
    var activeList = window.TransportSearch.activeModesList(state.modes);
    var active = {};
    for (var a = 0; a < activeList.length; a++) active[activeList[a]] = true;

    var previous = state.vehicles;
    var incoming = Array.isArray(payload.vehicles) ? payload.vehicles : [];
    var vehicles = [];
    for (var i = 0; i < incoming.length; i++) {
      var item = incoming[i];
      if (item && active[item.type]) vehicles.push(item);
    }

    var truncated = payload.meta && payload.meta.truncated;
    if (truncated && state.selectedId) {
      var seen = false;
      for (var s = 0; s < vehicles.length; s++) {
        if (vehicles[s].id === state.selectedId) {
          seen = true;
          break;
        }
      }
      if (!seen) {
        var prev = null;
        for (var p = 0; p < previous.length; p++) {
          if (previous[p] && previous[p].id === state.selectedId) {
            prev = previous[p];
            break;
          }
        }
        if (prev && active[prev.type]) {
          var bbox = map && map.getBbox ? map.getBbox() : null;
          if (!bbox || !window.TransportFeeds || window.TransportFeeds.inBbox(prev.lat, prev.lon, bbox)) {
            vehicles.push(prev);
          }
        }
      }
    }

    var rawSources = payload.sources && typeof payload.sources === "object" ? payload.sources : {};
    var sources = {};
    Object.keys(rawSources).forEach(function (k) {
      if (active[k]) sources[k] = rawSources[k];
    });

    state.vehicles = vehicles;
    state.sources = sources;
    state.meta = payload.meta && typeof payload.meta === "object" ? payload.meta : null;
    state.fetchedAt = typeof payload.fetchedAt === "string" && payload.fetchedAt
      ? payload.fetchedAt
      : null;
    map.setVehicles(state.vehicles);

    // Drop the card when this refresh no longer includes the selected vehicle.
    if (state.selectedId) {
      var updated = findSelectedVehicle();
      if (updated) {
        renderVehicleCard(updated);
        if (state.followSelected) {
          var view = map.getView();
          map.flyTo(updated.lat, updated.lon, view.zoom, true);
        }
      } else {
        selectVehicle(null);
      }
    }
    noteProxyReachable();
    renderStatus();
  }

  function fetchWorkerFeed(mode, path, parser, sourceName, ttlMs, forceRefresh, signal) {
    var slot = remoteCache[mode];
    var now = Date.now();
    if (!forceRefresh && slot.ts && (now - slot.ts) < ttlMs) {
      return Promise.resolve({
        mode: mode,
        vehicles: slot.vehicles,
        fetchedAt: slot.fetchedAt,
        source: slot.source || { name: sourceName, live: true, standIn: false }
      });
    }

    if (!WORKER_URL) {
      return Promise.resolve({
        mode: mode,
        vehicles: [],
        fetchedAt: null,
        source: { name: sourceName, live: true, standIn: false, error: "Worker URL not configured" }
      });
    }

    return window.fetch(WORKER_URL + path, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "X-Access-Key": state.passphrase },
      signal: signal
    }).then(function (resp) {
      if (resp.status === 401) {
        var authErr = new Error("Unauthorized");
        authErr.code = "AUTH_FAILED";
        throw authErr;
      }
      if (resp.status === 429) {
        var wait = resp.headers.get("Retry-After");
        var msg = wait ? "Rate-limited; retrying in " + wait + "s" : "Rate-limited; retrying shortly";
        if (slot.ts && (Date.now() - slot.ts) < 300000 && slot.vehicles.length) {
          return {
            mode: mode,
            vehicles: slot.vehicles,
            fetchedAt: slot.fetchedAt,
            source: { name: sourceName, live: true, standIn: false, stale: true, error: msg }
          };
        }
        return {
          mode: mode,
          vehicles: [],
          fetchedAt: null,
          source: { name: sourceName, live: true, standIn: false, error: msg }
        };
      }
      if (!resp.ok) {
        throw new Error("HTTP " + resp.status);
      }
      var stale = resp.headers.get("X-Seclusa-Stale") === "1";
      var notice = resp.headers.get("X-Seclusa-Notice") || "";
      var cachedAt = resp.headers.get("X-Seclusa-Cached-At") || null;
      return resp.json().then(function (raw) {
        var parsed = parser(raw, { sourceName: sourceName, nowMs: Date.now() });
        var iso = cachedAt || new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
        var sourceInfo = { name: sourceName, live: true, standIn: false };
        if (stale) sourceInfo.stale = true;
        if (notice) sourceInfo.error = notice;
        slot.vehicles = parsed;
        slot.fetchedAt = iso;
        slot.ts = Date.now();
        slot.source = sourceInfo;
        return { mode: mode, vehicles: parsed, fetchedAt: iso, source: sourceInfo };
      });
    }).catch(function (err) {
      if (err && (err.name === "AbortError" || err.code === "AUTH_FAILED")) throw err;
      if (slot.ts && (Date.now() - slot.ts) < 300000 && slot.vehicles.length) {
        return {
          mode: mode,
          vehicles: slot.vehicles,
          fetchedAt: slot.fetchedAt,
          source: { name: sourceName, live: true, standIn: false, stale: true, error: "Using cached snapshot" }
        };
      }
      return {
        mode: mode,
        vehicles: [],
        fetchedAt: null,
        source: { name: sourceName, live: true, standIn: false, error: err && err.message ? err.message : "Feed unavailable" }
      };
    });
  }

  function fetchRemoteBuses(bbox, view, forceRefresh, signal) {
    var Feeds = window.TransportFeeds;
    var sourceName = Feeds.BUSTIMES_SOURCE_NAME;
    var minZoom = typeof CFG.remoteBusMinZoom === "number" ? CFG.remoteBusMinZoom : 10;
    var busUrlBase = CFG.remoteBusUrl || "https://bustimes.org/vehicles.json";
    var slot = remoteCache.bus;

    if (!view || view.zoom < minZoom) {
      return Promise.resolve({
        mode: "bus",
        vehicles: [],
        fetchedAt: null,
        source: { name: sourceName, live: true, standIn: false, error: "Zoom in to view live buses" }
      });
    }

    var key = [
      bbox.west.toFixed(2),
      bbox.south.toFixed(2),
      bbox.east.toFixed(2),
      bbox.north.toFixed(2)
    ].join(",");
    var ttlMs = typeof CFG.busCacheTtlMs === "number" ? CFG.busCacheTtlMs : 15000;
    if (!forceRefresh && slot.ts && slot.bboxKey === key && (Date.now() - slot.ts) < ttlMs) {
      return Promise.resolve({
        mode: "bus",
        vehicles: slot.vehicles,
        fetchedAt: slot.fetchedAt,
        source: slot.source || { name: sourceName, live: true, standIn: false }
      });
    }

    var url = busUrlBase +
      "?xmin=" + encodeURIComponent(bbox.west.toFixed(4)) +
      "&ymin=" + encodeURIComponent(bbox.south.toFixed(4)) +
      "&xmax=" + encodeURIComponent(bbox.east.toFixed(4)) +
      "&ymax=" + encodeURIComponent(bbox.north.toFixed(4));

    return window.fetch(url, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: signal
    }).then(function (resp) {
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp.json();
    }).then(function (raw) {
      var parsed = Feeds.parseBustimesPayload(raw, { sourceName: sourceName, nowMs: Date.now() });
      var iso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      var sourceInfo = { name: sourceName, live: true, standIn: false };
      slot.vehicles = parsed;
      slot.fetchedAt = iso;
      slot.ts = Date.now();
      slot.bboxKey = key;
      slot.source = sourceInfo;
      return { mode: "bus", vehicles: parsed, fetchedAt: iso, source: sourceInfo };
    }).catch(function (err) {
      if (err && err.name === "AbortError") throw err;
      if (slot.ts && slot.bboxKey === key && (Date.now() - slot.ts) < 300000) {
        return {
          mode: "bus",
          vehicles: slot.vehicles,
          fetchedAt: slot.fetchedAt,
          source: {
            name: sourceName,
            live: true,
            standIn: false,
            stale: true,
            error: err && err.message ? err.message : "Bus feed unavailable"
          }
        };
      }
      return {
        mode: "bus",
        vehicles: [],
        fetchedAt: null,
        source: { name: sourceName, live: true, standIn: false, error: err && err.message ? err.message : "Bus feed unavailable" }
      };
    });
  }

  function fetchVehiclesRemote(active, bbox, controller, forceRefresh) {
    var Feeds = window.TransportFeeds;
    var view = map.getView();
    var tasks = [];

    if (active.indexOf("plane") !== -1) {
      tasks.push(fetchWorkerFeed(
        "plane",
        "/api/planes",
        Feeds.parseReadsbPayload,
        Feeds.ADSB_SOURCE_NAME,
        typeof CFG.planeCacheTtlMs === "number" ? CFG.planeCacheTtlMs : 45000,
        forceRefresh,
        controller.signal
      ));
    }
    if (active.indexOf("train") !== -1) {
      tasks.push(fetchWorkerFeed(
        "train",
        "/api/trains",
        Feeds.parseRailinfoPayload,
        Feeds.RAILINFO_SOURCE_NAME,
        typeof CFG.trainCacheTtlMs === "number" ? CFG.trainCacheTtlMs : 25000,
        forceRefresh,
        controller.signal
      ));
    }
    if (active.indexOf("bus") !== -1) {
      tasks.push(fetchRemoteBuses(bbox, view, forceRefresh, controller.signal));
    }

    Promise.all(tasks)
      .then(function (results) {
        if (activeFetch !== controller) return;
        activeFetch = null;
        state.loading = false;

        var combined = [];
        var sources = {};
        var latestIso = null;
        for (var i = 0; i < results.length; i++) {
          var r = results[i];
          sources[r.mode] = r.source;
          if (r.vehicles && r.vehicles.length) {
            combined = combined.concat(r.vehicles);
          }
          if (r.fetchedAt && (!latestIso || r.fetchedAt > latestIso)) {
            latestIso = r.fetchedAt;
          }
        }

        var capped = Feeds.filterAndCapVehicles(
          combined,
          bbox,
          typeof CFG.maxVehiclesInView === "number" ? CFG.maxVehiclesInView : 600,
          state.selectedId
        );
        applyVehiclePayload({
          vehicles: capped.vehicles,
          sources: sources,
          fetchedAt: latestIso,
          meta: {
            totalInBbox: capped.totalInBbox,
            truncated: capped.truncated
          }
        });
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") return;
        activeFetch = null;
        state.loading = false;
        if (err && err.code === "AUTH_FAILED") {
          lockApp("Passphrase expired or changed — enter it again.");
          return;
        }
        if (!navigator.onLine) {
          state.offline = true;
          stopPolling();
          renderStatus();
        } else {
          noteProxyUnreachable();
          var pill = $("status-pill");
          if (pill) {
            pill.classList.add("is-bad");
            pill.textContent = "Could not reach transport feeds. Retrying in " +
              Math.round(pollDelayMs / 1000) + "s.";
          }
        }
      });
  }

  function fetchVehicles(forceRefresh) {
    if (state.locked) return;
    var active = window.TransportSearch.activeModesList(state.modes);
    if (!active.length || !map) return;
    if (state.offline) {
      renderStatus();
      return;
    }

    abortPendingFetch();
    var controller = new AbortController();
    activeFetch = controller;
    state.loading = true;
    renderStatus();

    var bbox = map.getBbox();
    if (IS_REMOTE) {
      fetchVehiclesRemote(active, bbox, controller, !!forceRefresh);
      return;
    }

    var url = "./api/vehicles?modes=" + encodeURIComponent(active.join(",")) +
      "&bbox=" + encodeURIComponent(window.Geo.formatBbox(bbox));

    window.fetch(url, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      signal: controller.signal
    })
      .then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.json();
      })
      .then(function (payload) {
        if (activeFetch !== controller) return;
        activeFetch = null;
        state.loading = false;
        applyVehiclePayload(payload);
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") return;
        activeFetch = null;
        state.loading = false;
        if (!navigator.onLine) {
          state.offline = true;
          stopPolling();
          renderStatus();
        } else {
          noteProxyUnreachable();
          var pill = $("status-pill");
          if (pill) {
            pill.classList.add("is-bad");
            pill.textContent = "Could not reach local proxy at 127.0.0.1. Retrying in " +
              Math.round(pollDelayMs / 1000) + "s.";
          }
        }
      });
  }

  // ----------------------------------------------------------- vehicle card

  function addField(dl, label, value, opts) {
    if (value === undefined || value === null || value === "") return;
    var box = document.createElement("div");
    box.className = "card-field" + (opts && opts.wide ? " card-field--wide" : "");
    var dt = document.createElement("dt");
    dt.textContent = label;
    var dd = document.createElement("dd");
    dd.textContent = String(value);
    if (opts && opts.tone) dd.classList.add(opts.tone);
    box.appendChild(dt);
    box.appendChild(dd);
    dl.appendChild(box);
  }

  function statusTone(delayMinutes) {
    if (typeof delayMinutes !== "number") return "";
    if (delayMinutes <= 0) return "is-ok";
    if (delayMinutes <= 4) return "is-warn";
    return "is-bad";
  }

  function renderVehicleCard(v) {
    var card = $("vehicle-card");
    if (!card) return;
    if (!v) {
      card.hidden = true;
      return;
    }

    var badge = $("card-mode-badge");
    badge.textContent = modeDisplayName(v.type);
    badge.className = "card-mode-badge card-mode-badge--" + v.type;

    $("card-title").textContent = v.title || v.label || "Transport";
    var sub = $("card-subtitle");
    sub.textContent = v.subtitle || "";
    sub.hidden = !v.subtitle;

    var notice = $("card-notice");
    if (v.positionNote) {
      notice.textContent = v.positionNote;
      notice.hidden = false;
    } else {
      notice.textContent = "";
      notice.hidden = true;
    }

    var dl = $("card-fields");
    while (dl.firstChild) dl.removeChild(dl.firstChild);

    var f = v.fields || {};
    if (v.type === "plane") {
      var altText = f.altitudeFt === "ground"
        ? "On ground"
        : (typeof f.altitudeFt === "number" ? f.altitudeFt.toLocaleString() + " ft" : null);
      addField(dl, "Callsign", f.callsign || v.label);
      addField(dl, "Registration", f.registration);
      addField(dl, "Altitude", altText);
      addField(dl, "Ground speed", typeof f.groundSpeedKt === "number" ? f.groundSpeedKt + " kt" : null);
      addField(dl, "Heading", typeof v.heading === "number" ? formatHeading(v.heading) : null);
      addField(
        dl,
        "Vertical rate",
        typeof f.verticalRateFpm === "number"
          ? (f.verticalRateFpm > 0 ? "+" : "") + f.verticalRateFpm + " ft/min"
          : null
      );
      addField(dl, "Aircraft", f.aircraftType);
      addField(dl, "Squawk", f.squawk);
      addField(dl, "ICAO hex", f.hex ? String(f.hex).toUpperCase() : null);
      addField(dl, "Route", f.route, { wide: true });
    } else if (v.type === "bus") {
      addField(dl, "Route", f.route || v.label);
      addField(dl, "Status", f.status, { tone: statusTone(f.delayMinutes) });
      addField(dl, "Destination", f.destination, { wide: true });
      addField(dl, "Origin", f.origin, { wide: true });
      addField(dl, "Next stop", f.nextStop, { wide: true });
      addField(dl, "Operator", f.operator);
      addField(dl, "Direction", f.direction);
      addField(dl, "Speed", typeof f.speedMph === "number" ? f.speedMph + " mph" : null);
      addField(dl, "Heading", typeof v.heading === "number" ? formatHeading(v.heading) : null);
      addField(dl, "Vehicle ref", f.vehicleRef);
    } else if (v.type === "train") {
      addField(dl, "Status", f.status, { tone: statusTone(f.delayMinutes) });
      addField(dl, "Operator", f.operator);
      addField(dl, "Route", (f.origin && f.destination) ? f.origin + " → " + f.destination : v.title, { wide: true });
      addField(dl, "Last report", f.lastTimingPoint, { wide: true });
      addField(dl, "Next point", f.nextTimingPoint, { wide: true });
      addField(dl, "Headcode", f.headcode);
      addField(dl, "Platform", f.platform);
      addField(dl, "Est. speed", typeof f.speedMph === "number" ? f.speedMph + " mph" : null);
      addField(dl, "Heading", typeof v.heading === "number" ? formatHeading(v.heading) : null);
      addField(dl, "Service ID", f.serviceId);
    }

    $("card-coords").textContent = window.Geo.formatCoord(v.lat, v.lon);
    $("card-updated").textContent = formatTimeShort(v.updatedAt);
    $("card-source").textContent = v.source || "Unknown";

    var followBtn = $("btn-follow");
    if (followBtn) {
      followBtn.setAttribute("aria-pressed", String(state.followSelected));
      followBtn.textContent = state.followSelected ? "Following" : "Follow";
    }

    card.hidden = false;
  }

  function selectVehicle(v) {
    state.selectedId = v ? v.id : null;
    if (!v) state.followSelected = false;
    if (map) map.setSelectedId(state.selectedId);
    renderVehicleCard(v || null);
  }

  // ----------------------------------------------------------------- search

  function loadRecents() {
    var stored = window.Store.getRecents();
    var pruned = window.TransportSearch.pruneRecents(stored, Date.now());
    state.recents = pruned;
    if (pruned.length !== stored.length) {
      window.Store.setRecents(pruned);
    }
  }

  function saveRecent(entry) {
    state.recents = window.TransportSearch.recordRecent(state.recents, entry, Date.now());
    window.Store.setRecents(state.recents);
  }

  function closeSearchDropdown() {
    var box = $("search-results");
    var input = $("search-input");
    if (box) box.hidden = true;
    if (input) input.setAttribute("aria-expanded", "false");
    state.searchHighlight = -1;
  }

  function renderSearchDropdown() {
    var input = $("search-input");
    var box = $("search-results");
    var clearBtn = $("search-clear");
    if (!input || !box) return;

    var q = input.value.trim();
    if (clearBtn) clearBtn.hidden = !q;

    while (box.firstChild) box.removeChild(box.firstChild);
    state.searchItems = [];
    state.searchHighlight = -1;

    if (!q) {
      loadRecents();
      if (!state.recents.length) {
        box.hidden = true;
        input.setAttribute("aria-expanded", "false");
        return;
      }

      var head = document.createElement("div");
      head.className = "search-section-head";
      var headLabel = document.createElement("span");
      headLabel.textContent = "Recent searches (kept 3 days)";
      var clearRec = document.createElement("button");
      clearRec.type = "button";
      clearRec.className = "search-section-clear";
      clearRec.textContent = "Clear";
      clearRec.addEventListener("click", function () {
        window.Store.clearRecents();
        state.recents = [];
        closeSearchDropdown();
        toast("Recent searches cleared");
      });
      head.appendChild(headLabel);
      head.appendChild(clearRec);
      box.appendChild(head);

      state.recents.forEach(function (rec, idx) {
        state.searchItems.push(rec);
        box.appendChild(buildSearchOption(rec, idx));
      });
      box.hidden = false;
      input.setAttribute("aria-expanded", "true");
      return;
    }

    var results = window.TransportSearch.searchAll(q, state.vehicles, window.TransportSearch.UK_PLACES, 10);
    var activeModes = window.TransportSearch.activeModesList(state.modes);

    if (activeModes.length === 0) {
      // Offer a quick action to turn on all modes if user wants to search vehicles.
      results.push({
        kind: "enable_all",
        id: "action-enable-all",
        label: "Turn on Plane, Bus & Train to search vehicles",
        meta: "Modes start off until you choose them",
        query: q
      });
    } else if (!state.offline) {
      var hasVehicleMatch = results.some(function (r) { return r.kind === "vehicle"; });
      if (!hasVehicleMatch) {
        results.push({
          kind: "search_uk",
          id: "action-search-uk",
          label: "Search across UK for \"" + q + "\"",
          meta: IS_REMOTE
            ? "Planes and trains use the loaded UK snapshot. Buses only match the area already on the map."
            : "Checks active modes (" + activeModes.join(", ") + ") outside current map area",
          query: q
        });
      }
    }

    if (!results.length) {
      var empty = document.createElement("div");
      empty.className = "search-empty";
      empty.textContent = "No matching vehicles or UK places in view.";
      box.appendChild(empty);
    } else {
      results.forEach(function (item, idx) {
        state.searchItems.push(item);
        box.appendChild(buildSearchOption(item, idx));
      });
    }

    box.hidden = false;
    input.setAttribute("aria-expanded", "true");
  }

  function buildSearchOption(item, idx) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "search-item";
    btn.setAttribute("role", "option");
    btn.setAttribute("data-idx", String(idx));

    var main = document.createElement("span");
    main.className = "search-item-main";

    var lbl = document.createElement("span");
    lbl.className = "search-item-label";
    lbl.textContent = item.label || item.query || "";

    var meta = document.createElement("span");
    meta.className = "search-item-meta";
    meta.textContent = item.meta || "";

    main.appendChild(lbl);
    if (item.meta) main.appendChild(meta);
    btn.appendChild(main);

    var tag = document.createElement("span");
    tag.className = "search-item-tag";
    if (item.kind === "vehicle" && item.mode) {
      tag.textContent = modeDisplayName(item.mode);
      tag.classList.add("search-item-tag--" + item.mode);
    } else if (item.kind === "place") {
      tag.textContent = "Place";
    } else if (item.kind === "enable_all") {
      tag.textContent = "Enable";
    } else if (item.kind === "search_uk") {
      tag.textContent = "UK Search";
    } else {
      tag.textContent = "Recent";
    }
    btn.appendChild(tag);

    btn.addEventListener("mousedown", function (ev) {
      // Prevent blur from hiding dropdown before click fires.
      ev.preventDefault();
    });
    btn.addEventListener("click", function () {
      activateSearchItem(item);
    });
    return btn;
  }

  function activateSearchItem(item) {
    if (!item) return;
    var input = $("search-input");

    if (item.kind === "enable_all") {
      setModes({ plane: true, bus: true, train: true });
      toast("Plane, Bus & Train enabled");
      // Re-run search once vehicles arrive.
      window.setTimeout(renderSearchDropdown, 250);
      return;
    }

    if (item.kind === "search_uk") {
      var activeModes = window.TransportSearch.activeModesList(state.modes);
      if (!activeModes.length || state.offline) return;
    if (IS_REMOTE) {
      var pool = [];
      var waiting = false;
      if (state.modes.plane) {
        if (!remoteCache.plane.ts) waiting = true;
        else pool = pool.concat(remoteCache.plane.vehicles);
      }
      if (state.modes.train) {
        if (!remoteCache.train.ts) waiting = true;
        else pool = pool.concat(remoteCache.train.vehicles);
      }
      if (state.modes.bus && remoteCache.bus.ts) {
        pool = pool.concat(remoteCache.bus.vehicles);
      }
      if (waiting && !pool.length) {
        toast("Still loading. Try the search again in a moment.");
        return;
      }
      var localHits = window.TransportSearch.searchAll(item.query || "", pool, [], 10);
      if (!localHits.length || !localHits[0].vehicle) {
        toast(state.modes.bus
          ? "No match in the loaded feeds. Buses only cover the map on screen."
          : "No matching transport found across loaded UK feeds");
        return;
      }
        var foundV = localHits[0].vehicle;
        var foundZoom = foundV.type === "bus" ? 13 : 9;
        selectVehicle(foundV);
        map.flyTo(foundV.lat, foundV.lon, Math.max(map.getView().zoom, foundZoom));
        saveRecent({
          id: foundV.id,
          kind: "vehicle",
          mode: foundV.type,
          label: foundV.title || foundV.label,
          meta: foundV.subtitle || modeDisplayName(foundV.type),
          query: foundV.label,
          lat: foundV.lat,
          lon: foundV.lon
        });
        if (input) input.value = foundV.label || "";
        closeSearchDropdown();
        return;
      }
      var url = "./api/search?q=" + encodeURIComponent(item.query || "") +
        "&modes=" + encodeURIComponent(activeModes.join(","));
      window.fetch(url, { method: "GET", cache: "no-store", credentials: "same-origin" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (payload) {
          var found = payload && Array.isArray(payload.vehicles) ? payload.vehicles : [];
          if (!found.length) {
            toast("No matching transport found across UK");
            return;
          }
          var ranked = window.TransportSearch.searchAll(item.query || "", found, [], 1);
          var v = ranked.length && ranked[0].vehicle ? ranked[0].vehicle : found[0];
          var zoom = v.type === "bus" ? 13 : 9;
          selectVehicle(v);
          map.flyTo(v.lat, v.lon, Math.max(map.getView().zoom, zoom));
          saveRecent({
            id: v.id,
            kind: "vehicle",
            mode: v.type,
            label: v.title || v.label,
            meta: v.subtitle || modeDisplayName(v.type),
            query: v.label,
            lat: v.lat,
            lon: v.lon
          });
          if (input) input.value = v.label || "";
          closeSearchDropdown();
        })
        .catch(function () {
          toast("Search failed — check local proxy");
        });
      return;
    }

    if (item.kind === "vehicle") {
      var target = item.vehicle || state.vehicles.find(function (v) { return v.id === item.id; });
      if (target) {
        var zoom = target.type === "bus" ? 13 : 9;
        map.flyTo(target.lat, target.lon, Math.max(map.getView().zoom, zoom));
        selectVehicle(target);
        saveRecent({
          id: target.id,
          kind: "vehicle",
          mode: target.type,
          label: target.title || target.label,
          meta: target.subtitle || modeDisplayName(target.type),
          query: target.label,
          lat: target.lat,
          lon: target.lon
        });
        if (input) input.value = target.label || "";
        closeSearchDropdown();
        return;
      }
      // Recent vehicle not currently loaded: pan to last known coords and enable its mode.
      if (typeof item.lat === "number" && typeof item.lon === "number") {
        map.flyTo(item.lat, item.lon, item.mode === "bus" ? 13 : 9);
      }
      if (item.mode && !state.modes[item.mode]) {
        setModes(window.TransportSearch.toggleMode(state.modes, item.mode));
      }
      closeSearchDropdown();
      return;
    }

    if (item.kind === "place" && typeof item.lat === "number" && typeof item.lon === "number") {
      map.flyTo(item.lat, item.lon, item.zoom || 11);
      saveRecent({
        id: item.id,
        kind: "place",
        label: item.label,
        meta: item.meta,
        query: item.label,
        lat: item.lat,
        lon: item.lon,
        zoom: item.zoom || 11
      });
      if (input) input.value = item.label;
      closeSearchDropdown();
      if (window.TransportSearch.activeModesList(state.modes).length === 0) {
        toast("Moved to " + item.label + " — pick Plane, Bus, Train, or All");
      }
    }
  }

  function updateSearchHighlight(delta) {
    if (!state.searchItems.length) return;
    var count = state.searchItems.length;
    state.searchHighlight = (state.searchHighlight + delta + count) % count;
    var buttons = $("search-results").querySelectorAll(".search-item");
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].classList.toggle("is-active", i === state.searchHighlight);
    }
  }

  // ----------------------------------------------------------- modal sheets

  function openSheet(id) {
    closeSheets();
    var sheet = $(id);
    var scrim = $("scrim");
    if (!sheet || !scrim) return;
    sheet.hidden = false;
    scrim.hidden = false;
    state.openSheetId = id;
    var trigger = id === "sheet-theme" ? $("btn-theme") : $("btn-sources");
    if (trigger) trigger.setAttribute("aria-expanded", "true");
    if (id === "sheet-theme" && window.Theme && window.Theme.paintModeChrome) {
      window.Theme.paintModeChrome();
    }
    var closeBtn = sheet.querySelector(".sheet-close");
    if (closeBtn) closeBtn.focus();
  }

  function closeSheets() {
    if (!state.openSheetId) return;
    var sheet = $(state.openSheetId);
    var scrim = $("scrim");
    if (sheet) sheet.hidden = true;
    if (scrim) scrim.hidden = true;
    var trigger = state.openSheetId === "sheet-theme" ? $("btn-theme") : $("btn-sources");
    if (trigger) trigger.setAttribute("aria-expanded", "false");
    state.openSheetId = null;
  }

  // --------------------------------------------------------- passphrase gate

  function setGateError(msg) {
    var box = $("gate-error");
    if (!box) return;
    if (msg) {
      box.textContent = msg;
      box.hidden = false;
    } else {
      box.textContent = "";
      box.hidden = true;
    }
  }

  function showGate(errorMessage) {
    state.locked = true;
    stopPolling();
    abortPendingFetch();
    if (map) {
      map.setTilesEnabled(false);
      map.setVehicles([]);
    }
    selectVehicle(null);
    closeSheets();

    var shell = document.querySelector(".app-shell");
    if (shell) shell.inert = true;

    var lockBtn = $("btn-lock");
    if (lockBtn) lockBtn.hidden = true;

    var gate = $("passphrase-gate");
    var input = $("gate-input");
    var unlockBtn = $("btn-gate-unlock");
    if (gate) gate.hidden = false;

    if (!WORKER_URL) {
      if (input) input.disabled = true;
      if (unlockBtn) unlockBtn.disabled = true;
      setGateError("Set workerUrl in static/js/config.js after deploying worker/worker.js on Cloudflare.");
      return;
    }

    if (input) {
      input.disabled = false;
      input.value = "";
    }
    if (unlockBtn) {
      unlockBtn.disabled = false;
      unlockBtn.textContent = "Unlock";
    }
    setGateError(errorMessage || "");
    if (input) input.focus();
  }

  function unlockApp(passphrase) {
    state.passphrase = passphrase;
    state.locked = false;
    var shell = document.querySelector(".app-shell");
    if (shell) shell.inert = false;
    var gate = $("passphrase-gate");
    var input = $("gate-input");
    if (gate) gate.hidden = true;
    if (input) input.value = "";
    setGateError("");
    var lockBtn = $("btn-lock");
    if (lockBtn) lockBtn.hidden = !IS_REMOTE;
    if (map) map.setTilesEnabled(true);
    renderModeButtons();
    renderStatus();
  }

  function lockApp(reasonMessage) {
    window.Store.clearPassphrase();
    state.passphrase = "";
    state.modes = window.TransportSearch.createModeState();
    state.vehicles = [];
    state.sources = {};
    state.meta = null;
    state.fetchedAt = null;
    state.paused = false;
    state.loading = false;
    remoteCache.plane = { vehicles: [], fetchedAt: null, ts: 0, source: null };
    remoteCache.train = { vehicles: [], fetchedAt: null, ts: 0, source: null };
    remoteCache.bus = { vehicles: [], fetchedAt: null, ts: 0, bboxKey: "", source: null };
    renderModeButtons();
    renderStatus();
    if (IS_REMOTE) {
      showGate(reasonMessage || "");
    }
  }

  function verifyAndUnlock() {
    var input = $("gate-input");
    var unlockBtn = $("btn-gate-unlock");
    var candidate = input ? input.value.trim() : "";
    if (!candidate) {
      setGateError("Enter the shared passphrase.");
      if (input) input.focus();
      return;
    }
    if (!WORKER_URL) {
      setGateError("Set workerUrl in static/js/config.js first.");
      return;
    }
    if (state.offline) {
      setGateError("You appear to be offline — connect to verify the passphrase.");
      return;
    }

    setGateError("");
    if (unlockBtn) {
      unlockBtn.disabled = true;
      unlockBtn.textContent = "Checking…";
    }

    window.fetch(WORKER_URL + "/api/auth", {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "X-Access-Key": candidate }
    })
      .then(function (resp) {
        if (resp.status === 200) {
          window.Store.setPassphrase(candidate);
          unlockApp(candidate);
          toast("Unlocked");
          return;
        }
        if (resp.status === 401) {
          setGateError("Wrong passphrase — try again.");
          if (input) {
            input.value = "";
            input.focus();
          }
          return;
        }
        if (resp.status === 403) {
          setGateError("This origin is not listed in the Worker's ALLOWED_ORIGINS setting.");
          return;
        }
        if (resp.status === 503) {
          setGateError("Worker secret ACCESS_PASSPHRASE is not set yet.");
          return;
        }
        setGateError("Worker returned HTTP " + resp.status + ".");
      })
      .catch(function () {
        setGateError("Could not reach the Cloudflare Worker. Check workerUrl and connection.");
      })
      .finally(function () {
        if (unlockBtn) {
          unlockBtn.disabled = false;
          unlockBtn.textContent = "Unlock";
        }
      });
  }

  function applyRemoteSourcesCopy() {
    var busTitle = $("source-bus-title");
    var busDesc = $("source-bus-desc");
    var busCredit = $("source-bus-credit");
    var netNote = $("sources-network-note");
    var privacyNote = $("sources-privacy-note");
    if (busTitle) busTitle.textContent = "Buses (UK) — bustimes.org";
    if (busDesc) {
      busDesc.textContent =
        "On GitHub Pages, live UK bus positions load directly in your browser from bustimes.org (built from DfT Bus Open Data Service and Scottish/Welsh feeds) once you zoom in. Unlike the local 127.0.0.1 proxy, bustimes.org receives the map area you are viewing along with your IP address.";
    }
    if (busCredit) {
      busCredit.textContent =
        "Live bus positions via bustimes.org. Contains public sector information licensed under the Open Government Licence v3.0. Independent app — not run by bustimes.org or any bus company.";
    }
    if (netNote) {
      netNote.textContent =
        "Only after the passphrase is accepted: OpenStreetMap squares for the area on screen (OpenStreetMap sees your internet address and that the page is ambr3.github.io), a 250 nautical mile plane circle and a Great Britain train snapshot through the Cloudflare helper, and — when Bus is on and you are zoomed in — the visible bus area to bustimes.org.";
    }
    if (privacyNote) {
      privacyNote.textContent =
        "No accounts, no adverts, and no tracking. GPS stays off. Planes and trains are wide snapshots, so those services do not see which town you opened. OpenStreetMap does see the map squares on screen. On this web version, bustimes.org also sees the bus area once you zoom in. Recent searches stay on this device and are forgotten after 3 days. The passphrase is saved in this browser until you tap Lock.";
    }
  }

  // ------------------------------------------------------------------- boot

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    var register = function () {
      navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(function () {
        /* SW registration is best-effort for local dev. */
      });
    };
    if (document.readyState === "complete") {
      register();
    } else {
      window.addEventListener("load", register, { once: true });
    }
  }

  function boot() {
    try {
      if (window.top !== window.self) {
        try { window.top.location = window.location; } catch (err) { /* cross-origin frame */ }
        if (window.top !== window.self) {
          document.body.replaceChildren();
          var blocked = document.createElement("p");
          blocked.textContent = "Seclusa Transport does not run inside another page.";
          document.body.appendChild(blocked);
          return;
        }
      }
    } catch (err) {
      return;
    }
    window.Theme.apply(window.Theme.current());
    if (window.Theme.paintModeChrome) window.Theme.paintModeChrome();
    loadRecents();

    var savedPass = IS_REMOTE ? window.Store.getPassphrase() : "";
    if (IS_REMOTE) {
      applyRemoteSourcesCopy();
    }

    map = window.TransportMap.create({
      stage: $("map-stage"),
      tileCanvas: $("map-tiles"),
      vehicleCanvas: $("map-vehicles"),
      initialView: (window.Store.getMapView && window.Store.getMapView()) || window.Geo.UK_VIEW,
      tileUrlTemplate: IS_REMOTE ? (CFG.remoteTileUrl || "https://tile.openstreetmap.org/{z}/{x}/{y}.png") : "./tiles/{z}/{x}/{y}.png",
      tileReferrerPolicy: IS_REMOTE ? "strict-origin-when-cross-origin" : "",
      tilesEnabled: !IS_REMOTE,
      onViewChange: function () {
        if (!state.locked && window.TransportSearch.activeModesList(state.modes).length > 0 && !state.paused) {
          fetchVehicles(false);
        }
      },
      onViewRemember: function (view) {
        if (window.Store.setMapView) window.Store.setMapView(view);
      },
      onUserGesture: function () {
        if (!state.followSelected) return;
        state.followSelected = false;
        if (state.selectedId) renderVehicleCard(findSelectedVehicle());
      },
      onSelectVehicle: function (v) {
        selectVehicle(v);
      },
      onTileStatus: function (info) {
        state.tileFailedCount = info.failed;
      }
    });

    // Keep Canvas marker colours in sync when Theme changes (explicit or OS).
    if (typeof MutationObserver === "function") {
      var obs = new MutationObserver(function () {
        if (map) map.refreshTheme();
      });
      obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    }

    // Mode toggle chips
    document.querySelectorAll(".mode-chip[data-mode]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (state.locked) return;
        var mode = btn.getAttribute("data-mode");
        setModes(window.TransportSearch.toggleMode(state.modes, mode));
      });
    });

    // Live Refresh & Pause controls
    $("btn-refresh").addEventListener("click", function () {
      failureStreak = 0;
      pollDelayMs = POLL_INTERVAL_MS;
      fetchVehicles(true);
      toast("Refreshed");
    });

    $("btn-pause").addEventListener("click", function () {
      state.paused = !state.paused;
      if (state.paused) {
        stopPolling();
        abortPendingFetch();
      } else {
        failureStreak = 0;
        pollDelayMs = POLL_INTERVAL_MS;
        fetchVehicles(false);
      }
      renderStatus();
    });

    // Map zoom & reset buttons
    $("btn-zoom-in").addEventListener("click", function () { map.zoomBy(1); });
    $("btn-zoom-out").addEventListener("click", function () { map.zoomBy(-1); });
    $("btn-reset-uk").addEventListener("click", function () {
      state.followSelected = false;
      map.resetUK();
      if (state.selectedId) renderVehicleCard(findSelectedVehicle());
    });

    // Vehicle card actions
    $("btn-card-close").addEventListener("click", function () { selectVehicle(null); });
    $("btn-follow").addEventListener("click", function () {
      var v = findSelectedVehicle();
      if (!v) return;
      state.followSelected = !state.followSelected;
      if (state.followSelected) {
        map.flyTo(v.lat, v.lon, Math.max(map.getView().zoom, v.type === "bus" ? 13 : 9));
      }
      renderVehicleCard(v);
    });
    $("btn-recentre").addEventListener("click", function () {
      var v = findSelectedVehicle();
      if (!v) return;
      map.flyTo(v.lat, v.lon, Math.max(map.getView().zoom, v.type === "bus" ? 13 : 9));
    });

    // Unified search bar
    var searchInput = $("search-input");
    searchInput.addEventListener("focus", renderSearchDropdown);
    searchInput.addEventListener("input", renderSearchDropdown);
    searchInput.addEventListener("keydown", function (ev) {
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        updateSearchHighlight(1);
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        updateSearchHighlight(-1);
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        var chosen = state.searchHighlight >= 0
          ? state.searchItems[state.searchHighlight]
          : state.searchItems[0];
        if (chosen) activateSearchItem(chosen);
      } else if (ev.key === "Escape") {
        closeSearchDropdown();
        searchInput.blur();
      }
    });

    $("search-clear").addEventListener("click", function () {
      searchInput.value = "";
      $("search-clear").hidden = true;
      searchInput.focus();
      renderSearchDropdown();
    });

    document.addEventListener("click", function (ev) {
      var wrap = $("search-wrap");
      if (wrap && !wrap.contains(ev.target)) {
        closeSearchDropdown();
      }
    });

    // Theme, Sources, Lock & Passphrase Gate controls
    $("btn-theme").addEventListener("click", function () { openSheet("sheet-theme"); });
    $("btn-sources").addEventListener("click", function () { openSheet("sheet-sources"); });
    $("scrim").addEventListener("click", closeSheets);

    var lockBtn = $("btn-lock");
    if (lockBtn) {
      lockBtn.addEventListener("click", function () {
        lockApp("");
        toast("Locked");
      });
    }

    var gateThemeBtn = $("btn-gate-theme");
    if (gateThemeBtn) {
      gateThemeBtn.addEventListener("click", function () { openSheet("sheet-theme"); });
    }

    var gateUnlockBtn = $("btn-gate-unlock");
    if (gateUnlockBtn) {
      gateUnlockBtn.addEventListener("click", verifyAndUnlock);
    }

    var gateInput = $("gate-input");
    if (gateInput) {
      gateInput.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") {
          ev.preventDefault();
          verifyAndUnlock();
        }
      });
    }

    document.querySelectorAll("[data-close-sheet]").forEach(function (btn) {
      btn.addEventListener("click", closeSheets);
    });

    document.querySelectorAll("[data-theme-opt]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var mode = btn.getAttribute("data-theme-opt");
        window.Theme.set(mode);
        if (window.Theme.paintModeChrome) window.Theme.paintModeChrome();
        if (map) map.refreshTheme();
      });
    });

    $("btn-clear-recents").addEventListener("click", function () {
      window.Store.clearRecents();
      state.recents = [];
      closeSearchDropdown();
      toast("Recent searches cleared");
    });

    $("btn-clear-all").addEventListener("click", function () {
      window.Store.clearAll();
      state.recents = [];
      closeSearchDropdown();
      closeSheets();
      if (map) {
        map.flyTo(window.Geo.UK_VIEW.lat, window.Geo.UK_VIEW.lon, window.Geo.UK_VIEW.zoom);
      }
      if (IS_REMOTE) {
        lockApp("");
      }
      toast("Local data cleared");
    });

    // Global Escape closes sheet or vehicle card
    document.addEventListener("keydown", function (ev) {
      if (ev.key !== "Escape") return;
      if (state.openSheetId) {
        closeSheets();
      } else if (state.selectedId) {
        selectVehicle(null);
      }
    });

    // Online / offline & tab visibility transitions
    window.addEventListener("offline", function () {
      state.offline = true;
      stopPolling();
      abortPendingFetch();
      renderStatus();
    });

    window.addEventListener("online", function () {
      state.offline = false;
      failureStreak = 0;
      pollDelayMs = POLL_INTERVAL_MS;
      if (!state.locked && map) map.retryFailedTiles();
      if (!state.locked && window.TransportSearch.activeModesList(state.modes).length > 0 && !state.paused) {
        fetchVehicles(false);
      }
      renderStatus();
    });

    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        stopPolling();
      } else if (!state.locked && window.TransportSearch.activeModesList(state.modes).length > 0 && !state.paused && !state.offline) {
        failureStreak = 0;
        pollDelayMs = POLL_INTERVAL_MS;
        fetchVehicles(false);
      }
    });

    if (IS_REMOTE) {
      applyRemoteSourcesCopy();
      if (WORKER_URL && savedPass && !state.offline) {
        showGate("");
        setGateError("Checking the saved passphrase…");
        var gateInput = $("gate-input");
        var gateBtn = $("btn-gate-unlock");
        if (gateInput) gateInput.disabled = true;
        if (gateBtn) gateBtn.disabled = true;
        window.fetch(WORKER_URL + "/api/auth", {
          method: "GET",
          cache: "no-store",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          headers: { "X-Access-Key": savedPass }
        })
          .then(function (resp) {
            if (resp.status === 200) {
              unlockApp(savedPass);
              return;
            }
            window.Store.clearPassphrase();
            if (gateInput) gateInput.disabled = false;
            if (gateBtn) gateBtn.disabled = false;
            if (resp.status === 401) {
              showGate("Passphrase expired or changed — enter it again.");
              return;
            }
            showGate("Could not check the passphrase (HTTP " + resp.status + ").");
          })
          .catch(function () {
            if (gateInput) gateInput.disabled = false;
            if (gateBtn) gateBtn.disabled = false;
            showGate("Could not reach the Cloudflare Worker. The map stays locked until the passphrase is checked.");
          });
      } else if (savedPass && state.offline) {
        showGate("You are offline. The map stays locked until the saved passphrase can be checked.");
      } else {
        showGate("");
      }
    } else {
      renderModeButtons();
      renderStatus();
    }
    registerServiceWorker();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
