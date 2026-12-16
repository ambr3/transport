/*
 * Public Transport PWA — map-first UI controller.
 *
 * Launch posture:
 *   - Opens directly on the UK OpenStreetMap view via local 127.0.0.1 tile cache.
 *   - All transport modes (Plane, Bus, Train, All) start OFF so zero vehicle
 *     requests fire until the user enables a mode.
 *   - GPS only when the user taps the location button; the fix stays in memory,
 *     is drawn as a dot, and is never sent or stored. Place lookup is typed search.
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
    paths: false,
    pathFeatures: [],
    pathError: null,
    places: false,
    placeFeatures: [],
    placeError: null,
    selectedPlaceId: null,
    selectedPath: null,
    pendingShare: null,
    stopsEnabled: false,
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
    tileFailedCount: 0,
    board: null
  };

  var remoteCache = {
    plane: { vehicles: [], fetchedAt: null, ts: 0, circleKey: "", source: null },
    train: { vehicles: [], fetchedAt: null, ts: 0, source: null },
    bus: { vehicles: [], fetchedAt: null, ts: 0, bboxKey: "", source: null }
  };

  var boardState = {
    type: null,
    crs: null,
    atco: null,
    name: "",
    tab: "departures",
    loading: false
  };

  var map = null;
  var pollTimer = null;
  var activeFetch = null;
  var viewFetchTimer = null;
  var VIEW_FETCH_DEBOUNCE_MS = 450;
  var pathsTimer = null;
  var pathsFetch = null;
  var placesTimer = null;
  var placesFetch = null;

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
    var idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
    return Math.round(deg) + "° (" + dirs[idx] + ")";
  }

  function modeDisplayName(mode) {
    if (mode === "plane") return "Plane";
    if (mode === "bus") return "Bus";
    if (mode === "train") return "Train";
    if (mode === "places") return "Place";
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
    renderDockBadges();
    var feedSummary = $("sources-feed-name");
    var liveControls = $("live-controls");
    var pauseBtn = $("btn-pause");
    var active = window.TransportSearch.activeModesList(state.modes);

    if (liveControls) liveControls.hidden = active.length === 0 && !state.paths && !state.places;
    if (pauseBtn) {
      pauseBtn.setAttribute("aria-pressed", String(state.paused));
      pauseBtn.textContent = state.paused ? "Resume" : "Pause";
    }

    var sourceNames = uniqueSourceNames(state.sources);
    var sourceLabel = sourceNames.join(" · ");

    if (badge && sep) {
      badge.replaceChildren();
      var creditLinks = [];
      if (state.modes.plane) {
        creditLinks.push(creditLink(
          "https://opendatacommons.org/licenses/odbl/1-0/",
          "adsb.lol, Open Database Licence"
        ));
      }
      if (state.modes.bus) {
        creditLinks.push(creditLink(
          "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
          "Contains public sector information licensed under the Open Government Licence v3.0"
        ));
      }
      if (state.modes.train) {
        creditLinks.push(creditLink(
          "https://www.nationalrail.co.uk/",
          "Powered by National Rail Enquiries"
        ));
      }
      creditLinks.forEach(function (node, i) {
        if (i) badge.appendChild(document.createTextNode(" · "));
        badge.appendChild(node);
      });
      var showCredits = creditLinks.length > 0;
      badge.hidden = !showCredits;
      sep.hidden = !showCredits;
    }

    if (feedSummary) {
      var feedBits = [];
      if (active.length > 0 && sourceLabel) feedBits.push(sourceLabel);
      if (state.paths) feedBits.push("OpenStreetMap paths");
      if (state.places) feedBits.push("OpenStreetMap places");
      feedSummary.textContent = feedBits.length ? feedBits.join(" · ") : "None switched on yet";
    }

    if (!pill) return;
    pill.classList.remove("is-warn", "is-bad", "is-idle");

    if (state.offline) {
      pill.classList.add("is-bad");
      pill.textContent = IS_REMOTE
        ? "Offline — live updates paused."
        : "Offline — live updates paused; cached map tiles only.";
      return;
    }

    if (active.length === 0 && !state.paths && !state.places) {
      pill.classList.add("is-idle");
      pill.textContent = "Map only · search towns — or turn on Plane, Bus, Train, Paths, Places";
      return;
    }
    if (active.length === 0 && (state.paths || state.places)) {
      var bits = [];
      if (state.paths) {
        if (state.pathError) {
          pill.classList.add("is-warn");
          bits.push("Paths: " + state.pathError);
        } else {
          bits.push(state.pathsLoading ? "Loading paths…" : (state.pathFeatures.length || 0) + " path lines");
        }
      }
      if (state.places) {
        if (state.placeError) {
          pill.classList.add("is-warn");
          bits.push("Places: " + state.placeError);
        } else {
          bits.push(state.placesLoading ? "Loading places…" : (state.placeFeatures.length || 0) + " places");
        }
      }
      pill.textContent = bits.join(" · ") + " · OpenStreetMap";
      return;
    }

    // Phone: keep the strip to counts / errors — licences stay in footer + Sources.
    var phoneStatus = window.matchMedia("(max-width: 560px)").matches;
    var sourcePart = (!phoneStatus && sourceLabel) ? " · " + sourceLabel : "";

    if (state.paused) {
      pill.classList.add("is-warn");
      pill.textContent = "Updates paused · " + state.vehicles.length + " shown" + sourcePart;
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
        var raw = String(state.sources[k].error);
        // Keep the pill short so long upstream errors don't cover the search UI.
        var short = raw.length > 72 ? raw.slice(0, 69) + "…" : raw;
        errors.push(modeDisplayName(k) + ": " + short);
      }
    });
    if (errors.length) {
      pill.classList.add("is-warn");
      pill.textContent = countText + " · " + errors[0];
      return;
    }

    var extraPart = "";
    if (state.paths) {
      if (state.pathError) {
        pill.classList.add("is-warn");
        extraPart += " · Paths: " + state.pathError;
      } else {
        extraPart += " · " + (state.pathsLoading ? "loading paths…" : (state.pathFeatures.length || 0) + " paths");
      }
    }
    if (state.places) {
      if (state.placeError) {
        pill.classList.add("is-warn");
        extraPart += " · Places: " + state.placeError;
      } else {
        extraPart += " · " + (state.placesLoading ? "loading places…" : (state.placeFeatures.length || 0) + " places");
      }
    }

    pill.textContent = countText + sourcePart + timePart + extraPart;
  }

  // ----------------------------------------------------------- mode toggles

  function renderModeButtons() {
    var allOn = window.TransportSearch.isAllActive(state.modes);
    document.querySelectorAll(".dock-btn[data-layer]").forEach(function (btn) {
      var layer = btn.getAttribute("data-layer");
      if (layer === "places") btn.setAttribute("aria-pressed", String(!!state.places));
      else if (layer === "paths") btn.setAttribute("aria-pressed", String(!!state.paths));
    });
    document.querySelectorAll(".dock-btn[data-mode]").forEach(function (btn) {
      var mode = btn.getAttribute("data-mode");
      var on = mode === "all" ? allOn : !!state.modes[mode];
      btn.setAttribute("aria-pressed", String(on));
    });
    renderDockBadges();
  }

  // Live count chips on the dock. Hidden while a layer is off or has nothing yet.
  function setDockBadge(key, on, count) {
    var el = document.querySelector('.dock-badge[data-badge="' + key + '"]');
    if (!el) return;
    var show = !!on && typeof count === "number" && count > 0;
    el.hidden = !show;
    if (show) el.textContent = count > 999 ? "999+" : String(count);
  }

  function renderDockBadges() {
    var counts = { plane: 0, bus: 0, train: 0 };
    for (var i = 0; i < state.vehicles.length; i++) {
      var t = state.vehicles[i].type;
      if (counts[t] !== undefined) counts[t] += 1;
    }
    setDockBadge("plane", state.modes.plane, counts.plane);
    setDockBadge("bus", state.modes.bus, counts.bus);
    setDockBadge("train", state.modes.train, counts.train);
    setDockBadge("paths", state.paths, state.pathFeatures ? state.pathFeatures.length : 0);
    setDockBadge("places", state.places, state.placeFeatures ? state.placeFeatures.length : 0);
  }

  function clearHudPopoverPlacement(card) {
    if (!card) return;
    card.style.position = "";
    card.style.left = "";
    card.style.top = "";
    card.style.right = "";
    card.style.bottom = "";
    card.style.width = "";
    card.style.maxWidth = "";
    card.style.maxHeight = "";
    card.style.overflowY = "";
    card.style.margin = "";
    card.style.zIndex = "";
  }

  function placeHudPopover(card, fab) {
    if (!card || !fab || card.hidden) return;
    var vv = window.visualViewport;
    var viewW = vv && typeof vv.width === "number" ? vv.width : window.innerWidth;
    var viewH = vv && typeof vv.height === "number" ? vv.height : window.innerHeight;
    // fixed + getBoundingClientRect: convert visual → layout coords via offset*.
    var viewLeft = vv && typeof vv.offsetLeft === "number" ? vv.offsetLeft : 0;
    var viewTop = vv && typeof vv.offsetTop === "number" ? vv.offsetTop : 0;
    var pad = 8;
    var fabRect = fab.getBoundingClientRect();
    var fabLeft = fabRect.left + viewLeft;
    var fabRight = fabRect.right + viewLeft;
    var fabTop = fabRect.top + viewTop;
    var fabBottom = fabRect.bottom + viewTop;
    var preferRight = false;

    card.style.position = "fixed";
    card.style.zIndex = "40";
    card.style.right = "auto";
    card.style.bottom = "auto";
    card.style.margin = "0";
    card.style.overflowY = "auto";

    var maxW = Math.max(140, Math.min(300, viewW - pad * 2));
    var maxH = Math.max(100, viewH - pad * 2);
    card.style.width = maxW + "px";
    card.style.maxWidth = maxW + "px";
    card.style.maxHeight = maxH + "px";

    var cardRect = card.getBoundingClientRect();
    var cardH = Math.min(cardRect.height || 160, maxH);
    var left = preferRight ? fabRight - maxW : fabLeft;
    left = Math.max(viewLeft + pad, Math.min(left, viewLeft + viewW - maxW - pad));
    var top = fabBottom + 6;
    if (top + cardH > viewTop + viewH - pad) {
      top = fabTop - cardH - 6;
    }
    top = Math.max(viewTop + pad, Math.min(top, viewTop + viewH - cardH - pad));

    card.style.left = left + "px";
    card.style.top = top + "px";
  }

  function syncOpenHudPopovers() {
    var menu = $("menu-card");
    if (menu && !menu.hidden) placeHudPopover(menu, $("btn-menu"));
  }

  function closeHudPopovers() {
    var menu = $("menu-card");
    var menuBtn = $("btn-menu");
    if (menu) {
      menu.hidden = true;
      clearHudPopoverPlacement(menu);
    }
    if (menuBtn) menuBtn.setAttribute("aria-expanded", "false");
  }

  function toggleHudPopover(which) {
    var menu = $("menu-card");
    var menuBtn = $("btn-menu");
    if (!menu) return;
    var openMenu = which === "menu" && menu.hidden;
    menu.hidden = !openMenu;
    if (!openMenu) clearHudPopoverPlacement(menu);
    if (menuBtn) menuBtn.setAttribute("aria-expanded", String(openMenu));
    if (openMenu) closeSearchDropdown();
    if (openMenu) placeHudPopover(menu, menuBtn);
  }

  function renderPathsLegend() {
    var box = $("paths-legend");
    if (!box) return;
    box.replaceChildren();
    if (!state.paths) {
      box.hidden = true;
      return;
    }
    var Paths = window.TransportPaths;
    if (!Paths) {
      box.hidden = true;
      return;
    }
    var order = ["footpath", "bridleway", "restricted_byway", "boat", "cycle_route", "cycleway"];
    var names = [];
    order.forEach(function (kind) {
      var item = document.createElement("span");
      item.className = "paths-legend-item";
      var kindName = Paths.KIND_LABELS[kind] || kind;
      names.push(kindName);
      var sw = document.createElement("span");
      sw.className = "paths-legend-swatch paths-legend-swatch--" + kind;
      sw.setAttribute("data-kind", kind);
      sw.title = kindName;
      var label = document.createElement("span");
      label.className = "paths-legend-label";
      label.textContent = kindName;
      item.appendChild(sw);
      item.appendChild(label);
      box.appendChild(item);
    });
    box.setAttribute("aria-label", "Paths legend: " + names.join(", "));
    box.hidden = false;
  }

  function setPathsEnabled(on) {
    state.paths = !!on;
    renderModeButtons();
    renderPathsLegend();
    if (!state.paths) {
      abortPathsFetch();
      if (state.selectedPath) selectPath(null);
      state.pathFeatures = [];
      state.pathError = null;
      if (map) map.setPaths([]);
      renderStatus();
      return;
    }
    schedulePathsFetch(true);
    renderStatus();
  }

  function renderPlacesLegend() {
    var box = $("places-legend");
    if (!box) return;
    box.replaceChildren();
    if (!state.places) {
      box.hidden = true;
      return;
    }
    var Places = window.TransportPlaces;
    if (!Places) {
      box.hidden = true;
      return;
    }
    var order = ["restaurant", "cafe", "pub", "museum", "park", "attraction"];
    var names = [];
    order.forEach(function (kind) {
      var item = document.createElement("span");
      item.className = "places-legend-item";
      var kindName = Places.KIND_LABELS[kind] || kind;
      names.push(kindName);
      var sw = document.createElement("span");
      sw.className = "places-legend-swatch places-legend-swatch--" + kind;
      sw.setAttribute("data-kind", kind);
      sw.title = kindName;
      var label = document.createElement("span");
      label.className = "places-legend-label";
      label.textContent = kindName;
      item.appendChild(sw);
      item.appendChild(label);
      box.appendChild(item);
    });
    box.setAttribute("aria-label", "Places legend: " + names.join(", "));
    box.hidden = false;
  }

  function setPlacesEnabled(on) {
    state.places = !!on;
    renderModeButtons();
    renderPlacesLegend();
    if (!state.places) {
      abortPlacesFetch();
      state.placeFeatures = [];
      state.placeError = null;
      state.selectedPlaceId = null;
      if (map) {
        map.setPlaces([]);
        map.setSelectedPlaceId(null);
      }
      var card = $("vehicle-card");
      if (card && card.getAttribute("data-mode") === "places") {
        card.hidden = true;
        card.removeAttribute("data-mode");
      }
      renderStatus();
      return;
    }
    schedulePlacesFetch(true);
    renderStatus();
  }

  function schedulePathsFetch(immediate) {
    window.clearTimeout(pathsTimer);
    if (!state.paths || state.locked || state.offline) return;
    pathsTimer = window.setTimeout(function () {
      fetchPaths();
    }, immediate ? 50 : 450);
  }

  function schedulePlacesFetch(immediate) {
    window.clearTimeout(placesTimer);
    if (!state.places || state.locked || state.offline) return;
    placesTimer = window.setTimeout(function () {
      fetchPlaces();
    }, immediate ? 50 : 450);
  }

  // Overpass can take 10-30 s. The old code aborted the request on every pan or
  // zoom, so a moving map never finished a load. Now one request runs at a time,
  // is never cancelled by a gesture, and the layer reloads afterwards only if the
  // map has moved outside the area that was loaded.
  var overlays = {
    paths: {
      api: "/api/paths",
      label: "Paths",
      pad: 0.25,
      padMaxArea: 0.07,
      loaded: null,
      pending: false,
      failures: 0,
      isOn: function () { return state.paths; },
      lib: function () { return window.TransportPaths; },
      getCtl: function () { return pathsFetch; },
      setCtl: function (c) { pathsFetch = c; },
      setLoading: function (v) { state.pathsLoading = v; },
      tooFar: function () {
        state.pathFeatures = [];
        state.pathError = "Zoom in to load paths";
        if (map) map.setPaths([]);
      },
      apply: function (features) {
        state.pathFeatures = features;
        state.pathError = null;
        if (map) map.setPaths(features);
      },
      fail: function (msg) { state.pathError = msg; },
      retry: function (delay) {
        window.clearTimeout(pathsTimer);
        pathsTimer = window.setTimeout(function () {
          pathsTimer = null;
          fetchPaths();
        }, delay);
      },
      later: function () { schedulePathsFetch(false); }
    },
    places: {
      api: "/api/places",
      label: "Places",
      pad: 0,
      padMaxArea: 0,
      loaded: null,
      pending: false,
      failures: 0,
      isOn: function () { return state.places; },
      lib: function () { return window.TransportPlaces; },
      getCtl: function () { return placesFetch; },
      setCtl: function (c) { placesFetch = c; },
      setLoading: function (v) { state.placesLoading = v; },
      tooFar: function () {
        state.placeFeatures = [];
        state.placeError = "Zoom in to load places";
        if (map) map.setPlaces([]);
      },
      apply: function (features) {
        state.placeFeatures = features;
        state.placeError = null;
        if (map) map.setPlaces(features);
      },
      fail: function (msg) { state.placeError = msg; },
      retry: function (delay) {
        window.clearTimeout(placesTimer);
        placesTimer = window.setTimeout(function () {
          placesTimer = null;
          fetchPlaces();
        }, delay);
      },
      later: function () { schedulePlacesFetch(false); }
    }
  };

  function bboxCovers(outer, inner) {
    return !!outer && outer.south <= inner.south && outer.west <= inner.west
      && outer.north >= inner.north && outer.east >= inner.east;
  }

  function padBbox(bbox, pad, maxArea) {
    if (!pad) return bbox;
    var h = bbox.north - bbox.south;
    var w = bbox.east - bbox.west;
    var padded = {
      south: Math.max(-85, bbox.south - h * pad),
      north: Math.min(85, bbox.north + h * pad),
      west: Math.max(-180, bbox.west - w * pad),
      east: Math.min(180, bbox.east + w * pad)
    };
    var area = (padded.north - padded.south) * (padded.east - padded.west);
    return area <= maxArea ? padded : bbox;
  }

  function fetchOverlay(cfg) {
    if (!cfg.isOn() || !map || state.locked || state.offline) return;
    var lib = cfg.lib();
    if (!lib) return;
    var view = map.getView();
    var bbox = map.getBbox();
    if (!lib.canFetch(view.zoom, bbox)) {
      cfg.tooFar();
      cfg.loaded = null;
      renderStatus();
      return;
    }
    // Already have this area: nothing to ask for.
    if (bboxCovers(cfg.loaded, bbox)) return;
    // One request at a time; reload afterwards if the map moved on.
    if (cfg.getCtl()) {
      cfg.pending = true;
      return;
    }

    var want = padBbox(bbox, cfg.pad, cfg.padMaxArea);
    var query = "?south=" + encodeURIComponent(want.south)
      + "&west=" + encodeURIComponent(want.west)
      + "&north=" + encodeURIComponent(want.north)
      + "&east=" + encodeURIComponent(want.east);
    var url;
    if (IS_REMOTE) {
      if (!WORKER_URL || !state.passphrase) return;
      url = WORKER_URL + cfg.api + query;
    } else {
      url = "." + cfg.api + query;
    }

    var controller = typeof AbortController === "function" ? new AbortController() : null;
    cfg.setCtl(controller || {});
    var token = cfg.getCtl();
    cfg.pending = false;
    cfg.setLoading(true);
    renderStatus();
    var headers = {};
    if (IS_REMOTE && state.passphrase) headers["X-Access-Key"] = state.passphrase;
    var timedOut = false;
    var timer = controller
      ? window.setTimeout(function () { timedOut = true; controller.abort(); }, 45000)
      : null;

    function finish() {
      window.clearTimeout(timer);
      if (cfg.getCtl() === token) cfg.setCtl(null);
      cfg.setLoading(false);
    }

    window.fetch(url, {
      method: "GET",
      cache: "no-store",
      credentials: IS_REMOTE ? "omit" : "same-origin",
      referrerPolicy: "no-referrer",
      headers: headers,
      signal: controller ? controller.signal : undefined
    }).then(function (resp) {
      if (!resp.ok) {
        return resp.json().catch(function () { return {}; }).then(function (body) {
          var err = new Error((body && body.error) || ("HTTP " + resp.status));
          err.status = resp.status;
          throw err;
        });
      }
      return resp.json();
    }).then(function (raw) {
      if (cfg.getCtl() !== token) return; // layer switched off or reset meanwhile
      finish();
      if (!cfg.isOn() || state.locked) return;
      // The map may have zoomed out while this was loading.
      if (!lib.canFetch(map.getView().zoom, map.getBbox())) {
        cfg.tooFar();
        cfg.loaded = null;
        renderStatus();
        return;
      }
      cfg.apply(lib.normalizeFeatures(raw));
      cfg.loaded = want;
      cfg.failures = 0;
      renderStatus();
      var share = state.pendingShare;
      var covers = !!share && bboxCovers(want, { south: share.lat, north: share.lat, west: share.lon, east: share.lon });
      resolvePendingShare(cfg === overlays.paths ? "paths" : "places", cfg.pending || !covers);
      if (cfg.pending) {
        cfg.pending = false;
        cfg.later();
      }
    }).catch(function (err) {
      if (err && err.name === "AbortError" && !timedOut) return;
      if (cfg.getCtl() !== token) return;
      finish();
      if (!cfg.isOn() || state.locked) return;
      cfg.loaded = null;
      cfg.failures += 1;
      cfg.fail(timedOut ? cfg.label + " took too long" : (err && err.message ? err.message : cfg.label + " failed"));
      renderStatus();
      // Retry with growing gaps; give up on client errors (bad request, auth) and after 5 tries.
      var status = err && err.status;
      var permanent = status && status >= 400 && status < 500 && status !== 429;
      if (!state.offline && !permanent && cfg.failures < 5) {
        cfg.retry(Math.min(60000, 4000 * Math.pow(2, cfg.failures - 1)));
      }
    });
  }

  function fetchPaths() { fetchOverlay(overlays.paths); }

  function fetchPlaces() { fetchOverlay(overlays.places); }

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
      if (state.selectedId) selectVehicle(null);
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

  function abortPathsFetch() {
    overlays.paths.loaded = null;
    overlays.paths.pending = false;
    overlays.paths.failures = 0;
    state.pathsLoading = false;
    if (pathsFetch && pathsFetch.abort) {
      try { pathsFetch.abort(); } catch (err) { /* ignore */ }
    }
    pathsFetch = null;
    window.clearTimeout(pathsTimer);
    pathsTimer = null;
  }

  function abortPlacesFetch() {
    overlays.places.loaded = null;
    overlays.places.pending = false;
    overlays.places.failures = 0;
    state.placesLoading = false;
    if (placesFetch && placesFetch.abort) {
      try { placesFetch.abort(); } catch (err) { /* ignore */ }
    }
    placesFetch = null;
    window.clearTimeout(placesTimer);
    placesTimer = null;
  }

  function abortPendingFetch() {
    // Vehicles only — never cancel an in-flight Overpass paths request.
    // Paths are slow; vehicle polls/pans were aborting them before they finished.
    if (activeFetch) {
      try { activeFetch.abort(); } catch (err) { /* ignore */ }
      activeFetch = null;
    }
    state.loading = false;
    window.clearTimeout(viewFetchTimer);
    viewFetchTimer = null;
  }

  function scheduleVehicleFetch(forceRefresh) {
    window.clearTimeout(viewFetchTimer);
    viewFetchTimer = window.setTimeout(function () {
      viewFetchTimer = null;
      fetchVehicles(!!forceRefresh);
    }, VIEW_FETCH_DEBOUNCE_MS);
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

    var rawSourcesEarly = payload.sources && typeof payload.sources === "object" ? payload.sources : {};
    var feedErrored = false;
    Object.keys(rawSourcesEarly).forEach(function (k) {
      if (rawSourcesEarly[k] && rawSourcesEarly[k].error) feedErrored = true;
    });
    // Zoom/pan can race into a rate-limited empty snapshot. Keep the last good
    // markers (clipped to the new view) so the map does not go blank for ~1 min.
    if (vehicles.length === 0 && previous.length > 0 && feedErrored) {
      var keepBbox = map && map.getBbox ? map.getBbox() : null;
      var FeedsKeep = window.TransportFeeds;
      for (var k = 0; k < previous.length; k++) {
        var prevItem = previous[k];
        if (!prevItem || !active[prevItem.type]) continue;
        if (
          keepBbox &&
          FeedsKeep &&
          typeof FeedsKeep.inBbox === "function" &&
          !FeedsKeep.inBbox(prevItem.lat, prevItem.lon, keepBbox)
        ) {
          continue;
        }
        vehicles.push(prevItem);
      }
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
    resolvePendingShare("vehicles");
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
    var slot = remoteCache.bus;

    var busArea = (bbox.north - bbox.south) * (bbox.east - bbox.west);
    if (!view || view.zoom < minZoom || !(busArea > 0) || busArea > 0.15) {
      return Promise.resolve({
        mode: "bus",
        vehicles: [],
        fetchedAt: null,
        source: { name: sourceName, live: true, standIn: false, error: "Zoom in to view live buses" }
      });
    }

    if (!WORKER_URL) {
      return Promise.resolve({
        mode: "bus",
        vehicles: [],
        fetchedAt: null,
        source: { name: sourceName, live: true, standIn: false, error: "Worker URL not configured" }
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

    var url = WORKER_URL + "/api/buses"
      + "?xmin=" + encodeURIComponent(bbox.west.toFixed(4))
      + "&ymin=" + encodeURIComponent(bbox.south.toFixed(4))
      + "&xmax=" + encodeURIComponent(bbox.east.toFixed(4))
      + "&ymax=" + encodeURIComponent(bbox.north.toFixed(4));

    return window.fetch(url, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: authHeaders(),
      signal: signal
    }).then(function (resp) {
      if (resp.status === 401) {
        var authErr = new Error("Passphrase rejected");
        authErr.code = "AUTH_FAILED";
        throw authErr;
      }
      if (!resp.ok) {
        return resp.json().catch(function () { return {}; }).then(function (body) {
          throw new Error((body && body.error) || ("HTTP " + resp.status));
        });
      }
      return resp.json();
    }).then(function (raw) {
      var list = raw && Array.isArray(raw.vehicles) ? raw.vehicles : (Array.isArray(raw) ? raw : []);
      var parsed = Feeds.parseBustimesPayload(list, { sourceName: sourceName, nowMs: Date.now() });
      var iso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      var sourceInfo = { name: sourceName, live: true, standIn: false };
      slot.vehicles = parsed;
      slot.fetchedAt = iso;
      slot.ts = Date.now();
      slot.bboxKey = key;
      slot.source = sourceInfo;
      return { mode: "bus", vehicles: parsed, fetchedAt: iso, source: sourceInfo };
    }).catch(function (err) {
      if (err && (err.name === "AbortError" || err.code === "AUTH_FAILED")) throw err;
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

  function planeCircleFromMap(view, bbox) {
    var lat = view && typeof view.lat === "number" ? view.lat : 54;
    var lon = view && typeof view.lon === "number" ? view.lon : -2.2;
    var halfLat = bbox ? Math.abs(bbox.north - bbox.south) / 2 : 4;
    var halfLon = bbox ? Math.abs(bbox.east - bbox.west) / 2 : 4;
    var nmLat = halfLat * 60;
    var nmLon = halfLon * 60 * Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    var dist = Math.ceil(Math.sqrt(nmLat * nmLat + nmLon * nmLon) * 1.2);
    if (!Number.isFinite(dist) || dist < 30) dist = 30;
    if (dist > 250) dist = 250;
    return { lat: lat, lon: lon, dist: dist };
  }

  function fetchRemotePlanes(view, bbox, forceRefresh, signal) {
    var Feeds = window.TransportFeeds;
    var sourceName = Feeds.ADSB_SOURCE_NAME;
    var circle = planeCircleFromMap(view, bbox);
    var circleKey =
      circle.lat.toFixed(1) + "," + circle.lon.toFixed(1) + "," + String(circle.dist);
    var slot = remoteCache.plane;
    var ttlMs = typeof CFG.planeCacheTtlMs === "number" ? CFG.planeCacheTtlMs : 45000;

    if (!forceRefresh && slot.ts && slot.circleKey === circleKey && (Date.now() - slot.ts) < ttlMs) {
      return Promise.resolve({
        mode: "plane",
        vehicles: slot.vehicles,
        fetchedAt: slot.fetchedAt,
        source: slot.source || { name: sourceName, live: true, standIn: false }
      });
    }

    if (!WORKER_URL) {
      return Promise.resolve({
        mode: "plane",
        vehicles: [],
        fetchedAt: null,
        source: { name: sourceName, live: true, standIn: false, error: "Worker URL not configured" }
      });
    }

    var path = "/api/planes"
      + "?lat=" + encodeURIComponent(circle.lat.toFixed(4))
      + "&lon=" + encodeURIComponent(circle.lon.toFixed(4))
      + "&dist=" + encodeURIComponent(String(circle.dist));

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
            mode: "plane",
            vehicles: slot.vehicles,
            fetchedAt: slot.fetchedAt,
            source: { name: sourceName, live: true, standIn: false, stale: true, error: msg }
          };
        }
        return {
          mode: "plane",
          vehicles: [],
          fetchedAt: null,
          source: { name: sourceName, live: true, standIn: false, error: msg }
        };
      }
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      var stale = resp.headers.get("X-Seclusa-Stale") === "1";
      var notice = resp.headers.get("X-Seclusa-Notice") || "";
      var cachedAt = resp.headers.get("X-Seclusa-Cached-At") || null;
      return resp.json().then(function (raw) {
        var parsed = Feeds.parseReadsbPayload(raw, { sourceName: sourceName, nowMs: Date.now() });
        var iso = cachedAt || new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
        var sourceInfo = {
          name: sourceName,
          live: true,
          standIn: false,
          coverage: "Up to " + circle.dist + " NM around the map centre"
        };
        if (stale) sourceInfo.stale = true;
        if (notice) sourceInfo.error = notice;
        slot.vehicles = parsed;
        slot.fetchedAt = iso;
        slot.ts = Date.now();
        slot.circleKey = circleKey;
        slot.source = sourceInfo;
        return { mode: "plane", vehicles: parsed, fetchedAt: iso, source: sourceInfo };
      });
    }).catch(function (err) {
      if (err && (err.name === "AbortError" || err.code === "AUTH_FAILED")) throw err;
      if (slot.ts && (Date.now() - slot.ts) < 300000 && slot.vehicles.length) {
        return {
          mode: "plane",
          vehicles: slot.vehicles,
          fetchedAt: slot.fetchedAt,
          source: {
            name: sourceName,
            live: true,
            standIn: false,
            stale: true,
            error: "Using cached snapshot"
          }
        };
      }
      return {
        mode: "plane",
        vehicles: [],
        fetchedAt: null,
        source: { name: sourceName, live: true, standIn: false, error: err && err.message ? err.message : "Feed unavailable" }
      };
    });
  }

  function fetchVehiclesRemote(active, bbox, controller, forceRefresh) {
    var Feeds = window.TransportFeeds;
    var view = map.getView();
    var tasks = [];

    if (active.indexOf("plane") !== -1) {
      tasks.push(fetchRemotePlanes(view, bbox, forceRefresh, controller.signal));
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
      card.removeAttribute("data-mode");
      renderCardStops(null);
      return;
    }

    card.setAttribute("data-mode", v.type || "");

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
    fillDataCredit($("card-credit"), v.type);

    var followBtn = $("btn-follow");
    if (followBtn) {
      followBtn.hidden = false;
      followBtn.setAttribute("aria-pressed", String(state.followSelected));
      followBtn.textContent = state.followSelected ? "Following" : "Follow";
    }

    renderCardStops(v);
    card.hidden = false;
  }

  /** Close whatever card is open (vehicle, place or path) and clear its selection. */
  function closeCard() {
    selectPlace(null);
    selectPath(null);
    selectVehicle(null);
  }

  function clearSelectedPath() {
    state.selectedPath = null;
    if (map) map.setSelectedPath(null);
  }

  // ----------------------------------------------------- bus next stops

  // Only fetched after the user taps "Show next stops" (it names the bus trip
  // to the helper). After that, stops for any bus card load for this visit.
  var tripCache = {};
  var tripOrder = [];
  var TRIP_REFRESH_MS = 60000;

  function loadTripStops(v) {
    var id = v.fields.tripId;
    var url = boardApiUrl("/api/bus-trip/" + encodeURIComponent(id));
    if (!url) return;
    var entry = tripCache[id];
    if (!entry) {
      entry = tripCache[id] = { ts: 0, trip: null, error: null, loading: false };
      tripOrder.push(id);
      while (tripOrder.length > 20) delete tripCache[tripOrder.shift()];
    }
    entry.loading = true;
    fetchJson(url, { headers: authHeaders() }).then(function (raw) {
      entry.trip = window.TransportBoards.normalizeBusTrip(raw);
      entry.error = null;
    }).catch(function (err) {
      entry.error = err && err.message ? err.message : "Stops unavailable";
    }).then(function () {
      entry.loading = false;
      entry.ts = Date.now();
      var sel = findSelectedVehicle();
      if (sel && sel.fields && sel.fields.tripId === id) renderCardStops(sel);
    });
  }

  function renderCardStops(v) {
    var box = $("card-stops");
    if (!box) return;
    var id = v && v.type === "bus" && v.fields ? v.fields.tripId : null;
    if (!id) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    var btn = $("btn-load-stops");
    var list = $("card-stops-list");
    var note = $("card-stops-note");
    list.replaceChildren();
    note.textContent = "";
    if (!state.stopsEnabled) {
      btn.hidden = false;
      return;
    }
    btn.hidden = true;
    var entry = tripCache[id];
    if (!entry || (!entry.loading && Date.now() - entry.ts > TRIP_REFRESH_MS)) {
      loadTripStops(v);
      entry = tripCache[id];
    }
    if (entry && entry.trip) {
      var rows = window.TransportBoards.upcomingStops(entry.trip, v.fields.journeyDate, Date.now(), 4);
      for (var i = 0; i < rows.length; i++) {
        var li = document.createElement("li");
        li.className = "card-stop";
        var name = document.createElement("span");
        name.className = "card-stop-name";
        name.textContent = rows[i].name;
        var when = document.createElement("span");
        when.className = "card-stop-time";
        when.textContent = rows[i].inMin <= 0 ? "due" : "in " + rows[i].inMin + " min";
        var clock = document.createElement("span");
        clock.className = "card-stop-clock";
        clock.textContent = rows[i].time + (rows[i].live ? "" : " sched.");
        li.appendChild(name);
        li.appendChild(clock);
        li.appendChild(when);
        list.appendChild(li);
      }
      if (!rows.length) note.textContent = "No more stops on this trip.";
      else note.textContent = "From bustimes.org. Times can change.";
    } else if (entry && entry.error) {
      note.textContent = "Stops unavailable (" + entry.error + ").";
    } else {
      note.textContent = "Loading stops…";
    }
  }

  function selectVehicle(v) {
    clearSelectedPath();
    state.selectedId = v ? v.id : null;
    if (!v) state.followSelected = false;
    if (v) {
      state.selectedPlaceId = null;
      if (map) map.setSelectedPlaceId(null);
    }
    if (map) map.setSelectedId(state.selectedId);
    renderVehicleCard(v || null);
  }

  function selectPlace(place) {
    if (!place) {
      state.selectedPlaceId = null;
      if (map) map.setSelectedPlaceId(null);
      var card = $("vehicle-card");
      if (card && card.getAttribute("data-mode") === "places") {
        card.hidden = true;
        card.removeAttribute("data-mode");
      }
      return;
    }
    clearSelectedPath();
    state.selectedId = null;
    state.followSelected = false;
    state.selectedPlaceId = place.id;
    if (map) {
      map.setSelectedId(null);
      map.setSelectedPlaceId(place.id);
    }
    renderPlaceCard(place);
  }

  function selectPath(f) {
    if (!f) {
      var card = $("vehicle-card");
      var wasPath = !!state.selectedPath;
      clearSelectedPath();
      if (wasPath && card) {
        card.hidden = true;
        card.removeAttribute("data-mode");
      }
      return;
    }
    state.selectedId = null;
    state.followSelected = false;
    state.selectedPlaceId = null;
    state.selectedPath = f;
    if (map) {
      map.setSelectedId(null);
      map.setSelectedPlaceId(null);
      map.setSelectedPath(f);
    }
    renderPathCard(f);
  }

  // ---------------------------------------------------------- my location

  // One position fix per tap. Kept in memory only to draw the dot: never sent,
  // never stored, no watch loop.
  var locating = false;

  function locateMe() {
    var btn = $("btn-locate");
    if (!map || locating) return;
    if (!window.isSecureContext || !navigator.geolocation) {
      toast("This browser cannot share your location with the map");
      return;
    }
    locating = true;
    if (btn) btn.classList.add("is-busy");
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        locating = false;
        if (btn) {
          btn.classList.remove("is-busy");
          btn.setAttribute("aria-pressed", "true");
        }
        var c = pos.coords;
        map.setUserLocation({ lat: c.latitude, lon: c.longitude, accuracy: c.accuracy });
        // The map moves to you, but this position is not written to storage.
        map.setRememberHold(true);
        map.flyTo(c.latitude, c.longitude, Math.max(map.getView().zoom, 15));
      },
      function (err) {
        locating = false;
        if (btn) btn.classList.remove("is-busy");
        toast(err && err.code === 1
          ? "Location is blocked. Allow it in your browser settings to use this button."
          : "Could not find your location");
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
    );
  }

  // ------------------------------------------------------------ share links

  var sharePendingTimer = null;

  function currentShareTarget() {
    if (state.selectedPath) {
      var mid = pathMidpoint(state.selectedPath);
      return { kind: "path", id: state.selectedPath.id, lat: mid.lat, lon: mid.lon };
    }
    if (state.selectedPlaceId) {
      for (var i = 0; i < state.placeFeatures.length; i++) {
        var pl = state.placeFeatures[i];
        if (pl.id === state.selectedPlaceId) return { kind: "place", id: pl.id, lat: pl.lat, lon: pl.lon };
      }
      return null;
    }
    var v = findSelectedVehicle();
    if (v) return { kind: v.type, id: v.id, lat: v.lat, lon: v.lon };
    return null;
  }

  function shareSelected() {
    var target = currentShareTarget();
    var url = target && window.TransportShare.build(
      target,
      map ? Math.max(map.getView().zoom, 13) : 14,
      window.location.origin + window.location.pathname
    );
    if (!url) {
      toast("Nothing to share yet");
      return;
    }
    if (typeof navigator.share === "function") {
      navigator.share({ title: $("card-title").textContent || "Seclusa Transport", url: url })
        .catch(function () { /* cancelled */ });
      return;
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(url).then(
        function () { toast(IS_REMOTE ? "Link copied" : "Link copied (opens on this computer only)"); },
        function () { toast("Could not copy the link"); }
      );
      return;
    }
    toast("This browser cannot share links");
  }

  function endPendingShare(message) {
    window.clearTimeout(sharePendingTimer);
    sharePendingTimer = null;
    state.pendingShare = null;
    if (message) toast(message);
  }

  /** Select the shared item once the layer has loaded. `layer`: vehicles | places | paths. */
  function resolvePendingShare(layer, quiet) {
    var t = state.pendingShare;
    if (!t) return;
    var isVehicle = t.kind === "plane" || t.kind === "bus" || t.kind === "train";
    var i;
    if (layer === "places" && t.kind === "place") {
      for (i = 0; i < state.placeFeatures.length; i++) {
        if (state.placeFeatures[i].id === t.id) {
          endPendingShare();
          selectPlace(state.placeFeatures[i]);
          return;
        }
      }
      if (!quiet) endPendingShare("That place is not in the map data any more");
    } else if (layer === "paths" && t.kind === "path") {
      for (i = 0; i < state.pathFeatures.length; i++) {
        if (state.pathFeatures[i].id === t.id) {
          endPendingShare();
          selectPath(state.pathFeatures[i]);
          return;
        }
      }
      if (!quiet) endPendingShare("That path is not in the map data any more");
    } else if (layer === "vehicles" && isVehicle) {
      for (i = 0; i < state.vehicles.length; i++) {
        if (state.vehicles[i].id === t.id && state.vehicles[i].type === t.kind) {
          endPendingShare();
          selectVehicle(state.vehicles[i]);
          return;
        }
      }
      // The first reply can belong to the old view; give it one more poll.
      t.misses = (t.misses || 0) + 1;
      if (t.misses >= 2) endPendingShare("That vehicle is no longer in view");
    }
  }

  function applyShareHash() {
    var t = window.TransportShare.parse(window.location.hash);
    if (!t || !map || state.locked) return;
    // Clear the hash so a reload does not repeat it.
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch (err) { /* ignore */ }
    endPendingShare();
    selectVehicle(null);
    var minZoom = t.kind === "plane" ? 6 : 13;
    map.flyTo(t.lat, t.lon, Math.max(t.zoom, minZoom), true);
    state.pendingShare = t;
    sharePendingTimer = window.setTimeout(function () {
      if (state.pendingShare) endPendingShare("Could not find the shared item");
    }, 25000);
    if (t.kind === "place") {
      if (!state.places) setPlacesEnabled(true); else { fetchPlaces(); resolvePendingShare("places", true); }
    } else if (t.kind === "path") {
      if (!state.paths) setPathsEnabled(true); else { fetchPaths(); resolvePendingShare("paths", true); }
    } else if (window.TransportSearch.activeModesList(state.modes).indexOf(t.kind) < 0) {
      setModes(window.TransportSearch.toggleMode(state.modes, t.kind));
    } else {
      fetchVehicles(true);
    }
  }

  function pathMidpoint(f) {
    var c = f.coords[Math.floor(f.coords.length / 2)];
    return { lat: c[0], lon: c[1] };
  }

  function renderPathCard(f) {
    var card = $("vehicle-card");
    if (!card || !f) return;
    card.setAttribute("data-mode", "paths");
    var Paths = window.TransportPaths;
    var kindLabel = (Paths && Paths.KIND_LABELS[f.kind]) || "Path";

    var badge = $("card-mode-badge");
    badge.textContent = "Path";
    badge.className = "card-mode-badge card-mode-badge--paths";

    $("card-title").textContent = f.name || kindLabel;
    var sub = $("card-subtitle");
    sub.textContent = f.name ? kindLabel : "";
    sub.hidden = !f.name;

    var notice = $("card-notice");
    notice.textContent = "Estimate only: walking 3 mph, cycling 9 mph. OpenStreetMap tags may be wrong or out of date.";
    notice.hidden = false;

    var km = window.Geo.pathLengthKm(f.coords);
    var est = Paths.estimate(f.kind, km);
    var dl = $("card-fields");
    while (dl.firstChild) dl.removeChild(dl.firstChild);
    addField(dl, "Length", Paths.formatMiles(km));
    addField(dl, est.ride ? "Ride time" : "Walk time", "about " + Paths.formatMinutes(est.minutes));
    addField(dl, "Type", kindLabel);
    addField(dl, "Network", f.network);

    var mid = pathMidpoint(f);
    $("card-coords").textContent =
      (Math.round(mid.lat * 10000) / 10000) + ", " + (Math.round(mid.lon * 10000) / 10000);
    $("card-updated").textContent = "OSM";
    $("card-source").textContent = "OpenStreetMap";
    var credit = $("card-credit");
    if (credit) {
      credit.replaceChildren();
      credit.appendChild(creditLink("https://www.openstreetmap.org/copyright", "© OpenStreetMap contributors"));
    }

    var followBtn = $("btn-follow");
    if (followBtn) followBtn.hidden = true;

    renderCardStops(null);
    card.hidden = false;
  }

  function renderPlaceCard(place) {
    var card = $("vehicle-card");
    if (!card || !place) return;
    card.setAttribute("data-mode", "places");
    var Places = window.TransportPlaces;
    var kindLabel = Places && Places.KIND_LABELS[place.kind]
      ? Places.KIND_LABELS[place.kind]
      : (place.kind || "Place");

    var badge = $("card-mode-badge");
    badge.textContent = kindLabel;
    badge.className = "card-mode-badge card-mode-badge--places";

    $("card-title").textContent = place.name || "Place";
    var sub = $("card-subtitle");
    sub.textContent = place.cuisine ? place.cuisine : kindLabel;
    sub.hidden = false;

    var notice = $("card-notice");
    notice.textContent = "OpenStreetMap tags — may be wrong or out of date. Not a guidebook.";
    notice.hidden = false;

    var dl = $("card-fields");
    while (dl.firstChild) dl.removeChild(dl.firstChild);
    addField(dl, "Type", kindLabel);
    addField(dl, "Cuisine", place.cuisine);
    addField(dl, "Phone", place.phone);
    addField(dl, "Website", place.website, { wide: true });

    $("card-coords").textContent =
      (Math.round(place.lat * 10000) / 10000) + ", " + (Math.round(place.lon * 10000) / 10000);
    $("card-updated").textContent = "OSM";
    $("card-source").textContent = "OpenStreetMap";
    var credit = $("card-credit");
    if (credit) {
      credit.replaceChildren();
      credit.appendChild(creditLink("https://www.openstreetmap.org/copyright", "© OpenStreetMap contributors"));
    }

    var followBtn = $("btn-follow");
    if (followBtn) followBtn.hidden = true;

    renderCardStops(null);
    card.hidden = false;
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

  function syncSearchOpenClass() {
    var box = $("search-results");
    var hud = document.querySelector(".hud-top");
    if (!hud) return;
    var open = !!(box && !box.hidden);
    hud.classList.toggle("is-search-open", open);
    var pill = $("status-pill");
    if (pill) pill.setAttribute("aria-hidden", open ? "true" : "false");
  }

  function closeSearchDropdown() {
    var box = $("search-results");
    var input = $("search-input");
    if (box) box.hidden = true;
    if (input) {
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }
    state.searchHighlight = -1;
    syncSearchOpenClass();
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
        syncSearchOpenClass();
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
      syncSearchOpenClass();
      return;
    }

    var results = window.TransportSearch.searchAll(q, state.vehicles, window.TransportSearch.UK_PLACES, 10);
    var activeModes = window.TransportSearch.activeModesList(state.modes);
    var hasLocalPlace = results.some(function (r) { return r.kind === "place"; });

    if (!state.offline && q.length >= 2) {
      results.push({
        kind: "lookup_place",
        id: "action-lookup-place",
        label: hasLocalPlace
          ? "Lookup place worldwide for \"" + q + "\""
          : "Lookup place \"" + q + "\"",
        meta: "OpenStreetMap Nominatim · flies the map to the town",
        query: q
      });
    }

    if (activeModes.length > 0 && !state.offline) {
      var hasVehicleMatch = results.some(function (r) { return r.kind === "vehicle"; });
      if (!hasVehicleMatch) {
        results.push({
          kind: "search_uk",
          id: "action-search-uk",
          label: "Search across UK for \"" + q + "\"",
          meta: IS_REMOTE
            ? "Planes use the loaded map-area snapshot. Trains are UK-wide. Buses only match the area already on the map."
            : "Checks active modes (" + activeModes.join(", ") + ") outside current map area",
          query: q
        });
      }
    }

    if (!state.offline && q.length >= 2 && state.modes.train) {
      results.push({
        kind: "lookup_stations",
        id: "action-lookup-stations",
        label: "Look up stations for \"" + q + "\"",
        meta: "Names this place to railinfo.uk · opens live departures and arrivals",
        query: q
      });
    }
    if (!state.offline && q.length >= 2 && state.modes.bus) {
      results.push({
        kind: "lookup_bus_stops",
        id: "action-lookup-bus-stops",
        label: "Look up bus stops for \"" + q + "\"",
        meta: "Names the place or map area to bustimes.org · opens next buses",
        query: q
      });
    }

    if (activeModes.length === 0) {
      results.push({
        kind: "enable_all",
        id: "action-enable-all",
        label: "Also search vehicles (Plane, Bus & Train)",
        meta: "Optional — map and town search work without this",
        query: q
      });
    }

    if (!results.length) {
      var empty = document.createElement("div");
      empty.className = "search-empty";
      empty.textContent = "No matching towns in the offline list. Try Lookup place.";
      box.appendChild(empty);
    } else {
      results.forEach(function (item, idx) {
        state.searchItems.push(item);
        box.appendChild(buildSearchOption(item, idx));
      });
    }

    box.hidden = false;
    input.setAttribute("aria-expanded", "true");
    syncSearchOpenClass();
  }

  function buildSearchOption(item, idx) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "search-item";
    btn.setAttribute("role", "option");
    btn.id = "search-opt-" + idx;
    btn.setAttribute("aria-selected", "false");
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
    } else if (item.kind === "station") {
      tag.textContent = "Station";
      tag.classList.add("search-item-tag--station");
    } else if (item.kind === "bus_stop") {
      tag.textContent = "Bus stop";
      tag.classList.add("search-item-tag--bus_stop");
    } else if (item.kind === "enable_all") {
      tag.textContent = "Optional";
    } else if (item.kind === "search_uk") {
      tag.textContent = "UK Search";
    } else if (item.kind === "lookup_place") {
      tag.textContent = "World";
      tag.classList.add("search-item-tag--place");
    } else if (item.kind === "lookup_stations") {
      tag.textContent = "Stations";
      tag.classList.add("search-item-tag--station");
    } else if (item.kind === "lookup_bus_stops") {
      tag.textContent = "Bus stops";
      tag.classList.add("search-item-tag--bus_stop");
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

    if (item.kind === "lookup_place") {
      lookupPlaceWorldwide(item.query || (input && input.value) || "");
      return;
    }

    if (item.kind === "lookup_stations") {
      lookupStations(item.query || (input && input.value) || "");
      return;
    }

    if (item.kind === "lookup_bus_stops") {
      lookupNearbyBusStops(item.query || (input && input.value) || "");
      return;
    }

    if (item.kind === "station") {
      openTrainBoard({ crs: item.crs, name: item.name || item.label });
      saveRecent({
        id: item.id,
        kind: "station",
        label: item.label,
        meta: item.meta,
        query: item.label,
        crs: item.crs,
        name: item.name || item.label
      });
      if (input) input.value = item.label || "";
      closeSearchDropdown();
      return;
    }

    if (item.kind === "bus_stop") {
      openBusBoard({
        atco: item.atco,
        name: item.name || item.label,
        lat: item.lat,
        lon: item.lon
      });
      saveRecent({
        id: item.id,
        kind: "bus_stop",
        label: item.label,
        meta: item.meta,
        query: item.label,
        atco: item.atco,
        name: item.name || item.label,
        lat: item.lat,
        lon: item.lon
      });
      if (input) input.value = item.label || "";
      closeSearchDropdown();
      return;
    }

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
      toast("Moved to " + item.label);
    }
  }

  function lookupPlaceWorldwide(rawQuery) {
    var q = String(rawQuery || "").trim();
    if (q.length < 2) {
      toast("Type at least 2 characters");
      return;
    }
    if (state.offline) {
      toast("Offline — place lookup needs a connection");
      return;
    }
    var url;
    var headers = {};
    if (IS_REMOTE) {
      if (!WORKER_URL || !state.passphrase) {
        toast("Unlock the map first");
        return;
      }
      url = WORKER_URL + "/api/geocode?q=" + encodeURIComponent(q);
      headers["X-Access-Key"] = state.passphrase;
    } else {
      url = "./api/geocode?q=" + encodeURIComponent(q);
    }
    toast("Looking up \"" + q + "\"…");
    window.fetch(url, {
      method: "GET",
      cache: "no-store",
      credentials: IS_REMOTE ? "omit" : "same-origin",
      referrerPolicy: "no-referrer",
      headers: headers
    }).then(function (resp) {
      if (!resp.ok) {
        return resp.json().catch(function () { return {}; }).then(function (body) {
          throw new Error((body && body.error) || ("HTTP " + resp.status));
        });
      }
      return resp.json();
    }).then(function (payload) {
      var rows = payload && Array.isArray(payload.results) ? payload.results : [];
      if (!rows.length) {
        toast("No place found for \"" + q + "\"");
        return;
      }
      var hit = rows[0];
      if (!hit || typeof hit.lat !== "number" || typeof hit.lon !== "number") {
        toast("No place found for \"" + q + "\"");
        return;
      }
      var zoom = typeof hit.zoom === "number" ? hit.zoom : 11;
      map.flyTo(hit.lat, hit.lon, zoom);
      saveRecent({
        id: hit.id || ("geo-" + hit.lat + "," + hit.lon),
        kind: "place",
        label: hit.label || q,
        meta: (hit.kind || "Place") + " · OpenStreetMap",
        query: hit.label || q,
        lat: hit.lat,
        lon: hit.lon,
        zoom: zoom
      });
      var input = $("search-input");
      if (input) input.value = hit.label || q;
      closeSearchDropdown();
      toast("Moved to " + (hit.label || q));
    }).catch(function (err) {
      toast(err && err.message ? err.message : "Place lookup failed");
    });
  }

  function updateSearchHighlight(delta) {
    if (!state.searchItems.length) return;
    var count = state.searchItems.length;
    state.searchHighlight = (state.searchHighlight + delta + count) % count;
    var buttons = $("search-results").querySelectorAll(".search-item");
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].classList.toggle("is-active", i === state.searchHighlight);
      buttons[i].setAttribute("aria-selected", i === state.searchHighlight ? "true" : "false");
    }
    var input = $("search-input");
    if (input) input.setAttribute("aria-activedescendant", "search-opt-" + state.searchHighlight);
  }

  // ----------------------------------------------------------- modal sheets

  function openSheet(id) {
    closeSheets();
    closeHudPopovers();
    var sheet = $(id);
    var scrim = $("scrim");
    if (!sheet || !scrim) return;
    sheet.hidden = false;
    scrim.hidden = false;
    state.openSheetId = id;
    var trigger = id === "sheet-theme" ? $("btn-theme") : (id === "sheet-sources" ? $("btn-sources") : null);
    if (trigger) trigger.setAttribute("aria-expanded", "true");
    if (id === "sheet-theme" && window.Theme && window.Theme.paintModeChrome) {
      window.Theme.paintModeChrome();
    }
    state.sheetReturnFocus = document.activeElement;
    var closeBtn = sheet.querySelector(".sheet-close");
    if (closeBtn) closeBtn.focus();
  }

  function closeSheets() {
    if (!state.openSheetId) return;
    var sheet = $(state.openSheetId);
    var scrim = $("scrim");
    if (sheet) sheet.hidden = true;
    if (scrim) scrim.hidden = true;
    var trigger = state.openSheetId === "sheet-theme" ? $("btn-theme")
      : (state.openSheetId === "sheet-sources" ? $("btn-sources") : null);
    if (trigger) trigger.setAttribute("aria-expanded", "false");
    state.openSheetId = null;
    var back = state.sheetReturnFocus || trigger;
    state.sheetReturnFocus = null;
    // The menu items are hidden once the menu closes, so fall back to the Menu button.
    if (!back || back.offsetParent === null) back = $("btn-menu");
    if (back && typeof back.focus === "function") back.focus();
  }

  /** Keep Tab inside the open sheet. */
  function trapSheetFocus(ev) {
    if (ev.key !== "Tab" || !state.openSheetId) return;
    var sheet = $(state.openSheetId);
    if (!sheet) return;
    var items = sheet.querySelectorAll("button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])");
    var list = Array.prototype.filter.call(items, function (el) { return !el.hidden && el.offsetParent !== null; });
    if (!list.length) return;
    var first = list[0];
    var last = list[list.length - 1];
    if (!sheet.contains(document.activeElement)) {
      ev.preventDefault();
      first.focus();
    } else if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  }

  function authHeaders() {
    var headers = {};
    if (IS_REMOTE && state.passphrase) headers["X-Access-Key"] = state.passphrase;
    return headers;
  }

  function boardApiUrl(path) {
    if (IS_REMOTE) {
      if (!WORKER_URL) return "";
      return WORKER_URL + path;
    }
    return "." + path;
  }

  function fetchJson(url, opts) {
    var o = opts || {};
    // Give up on a stalled request so the UI never waits forever.
    var signal = o.signal;
    var timer = null;
    if (!signal && typeof AbortController === "function") {
      var ctl = new AbortController();
      signal = ctl.signal;
      timer = window.setTimeout(function () { ctl.abort(); }, 40000);
    }
    return window.fetch(url, {
      method: "GET",
      cache: "no-store",
      credentials: IS_REMOTE ? "omit" : "same-origin",
      referrerPolicy: "no-referrer",
      headers: o.headers || {},
      signal: signal
    }).finally(function () { window.clearTimeout(timer); }).then(function (resp) {
      if (!resp.ok) {
        return resp.json().catch(function () { return {}; }).then(function (body) {
          var err = new Error((body && body.error) || ("HTTP " + resp.status));
          err.status = resp.status;
          throw err;
        });
      }
      return resp.json();
    });
  }

  function setBoardStatus(msg) {
    var el = $("board-status");
    if (el) el.textContent = msg || "";
  }

  function creditLink(href, text) {
    var a = document.createElement("a");
    a.href = href;
    a.rel = "noopener noreferrer";
    a.textContent = text;
    return a;
  }

  function fillDataCredit(el, kind) {
    if (!el) return;
    el.replaceChildren();
    el.className = el.id === "card-credit" ? "card-credit" : "board-credit";
    if (kind === "plane") {
      el.appendChild(document.createTextNode("Aircraft positions were obtained from adsb.lol and are available under the "));
      el.appendChild(creditLink("https://opendatacommons.org/licenses/odbl/1-0/", "Open Database Licence"));
      el.appendChild(document.createTextNode("."));
      return;
    }
    if (kind === "bus") {
      el.appendChild(document.createTextNode("Contains public sector information licensed under the "));
      el.appendChild(creditLink(
        "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
        "Open Government Licence v3.0"
      ));
      el.appendChild(document.createTextNode(". The information has been taken from the bus open data digital service internet site. While the Secretary of State strives to preserve the integrity and quality of information on the bus open data digital service internet site, the Secretary of State cannot warrant the accuracy or quality of the information on the site. This app does not have the endorsement, affiliation, support or approval of the Secretary of State. Contains Transport for Greater Manchester data. Contains OS data © Crown copyright and database right 2025. "));
      el.appendChild(creditLink("https://www.openstreetmap.org/copyright", "© OpenStreetMap contributors"));
      return;
    }
    if (kind === "train" || kind === "departures" || kind === "arrivals") {
      el.appendChild(creditLink("https://www.nationalrail.co.uk/", "Powered by National Rail Enquiries"));
      el.appendChild(document.createTextNode(". Contains public sector information licensed under the "));
      el.appendChild(creditLink(
        "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
        "Open Government Licence v3.0"
      ));
      el.appendChild(document.createTextNode(". This app is not an official Network Rail or National Rail service."));
    }
  }

  // Shimmering placeholder rows while a board loads (replaced by renderBoardRows).
  function renderBoardSkeleton() {
    var list = $("board-list");
    if (!list) return;
    list.replaceChildren();
    var wrap = document.createElement("div");
    wrap.className = "skeleton-list";
    wrap.setAttribute("aria-hidden", "true");
    for (var i = 0; i < 5; i++) {
      var row = document.createElement("span");
      row.className = "skeleton";
      wrap.appendChild(row);
    }
    list.appendChild(wrap);
  }

  function renderBoardRows(board) {
    var list = $("board-list");
    if (!list) return;
    list.replaceChildren();
    var rows = board && Array.isArray(board.rows) ? board.rows : [];
    if (!rows.length) {
      var empty = document.createElement("p");
      empty.className = "sheet-hint";
      empty.textContent = "No times listed right now.";
      list.appendChild(empty);
    } else {
    rows.forEach(function (row) {
      var item = document.createElement("div");
      item.className = "board-row" + (row.cancelled ? " is-cancelled" : "");

      var time = document.createElement("div");
      time.className = "board-row-time";
      time.textContent = row.time || "—";
      item.appendChild(time);

      var main = document.createElement("div");
      main.className = "board-row-main";
      var dest = document.createElement("div");
      dest.className = "board-row-dest";
      if (board.kind === "bus") {
        dest.textContent = row.destination || "Bus";
      } else if (board.kind === "arrivals") {
        dest.textContent = row.origin || row.destination || "Train";
      } else {
        dest.textContent = row.destination || "Train";
      }
      main.appendChild(dest);
      var meta = document.createElement("div");
      meta.className = "board-row-meta";
      var bits = [];
      if (row.expected && row.expected !== row.time) bits.push("exp " + row.expected);
      if (row.statusText) bits.push(row.statusText);
      if (row.operator) bits.push(row.operator);
      meta.textContent = bits.join(" · ");
      if (row.cancelled) meta.classList.add("board-row-status--cancelled");
      else if (row.lateMin != null && row.lateMin > 0) meta.classList.add("board-row-status--late");
      main.appendChild(meta);
      item.appendChild(main);

      if (board.kind === "bus") {
        var line = document.createElement("div");
        line.className = "board-row-line";
        line.textContent = row.line || "?";
        item.appendChild(line);
      } else if (row.platform) {
        // Hide the badge when railinfo has no platform — empty "—" only ate space.
        var plat = document.createElement("div");
        plat.className = "board-row-platform";
        plat.textContent = row.platform;
        item.appendChild(plat);
      }
      list.appendChild(item);
    });
    }
    var credit = document.createElement("p");
    fillDataCredit(credit, board && board.kind === "bus" ? "bus" : "train");
    list.appendChild(credit);
  }

  function paintBoardChrome() {
    var tabs = $("board-tabs");
    var title = $("sheet-board-title");
    var isTrain = boardState.type === "train";
    if (tabs) tabs.hidden = !isTrain;
    if (title) {
      title.textContent = boardState.name
        ? boardState.name
        : (isTrain ? "Station board" : "Bus stop");
    }
    document.querySelectorAll("[data-board-tab]").forEach(function (btn) {
      var on = btn.getAttribute("data-board-tab") === boardState.tab;
      btn.setAttribute("aria-selected", String(on));
    });
  }

  function loadBoard(force) {
    if (!boardState.type) return;
    var boardReq = (boardState.req || 0) + 1;
    boardState.req = boardReq;
    var wantType = boardState.type;
    var wantCrs = boardState.crs;
    var wantAtco = boardState.atco;
    var wantTab = boardState.tab;
    boardState.loading = true;
    paintBoardChrome();
    setBoardStatus("Loading…");
    renderBoardSkeleton();
    var Boards = window.TransportBoards;
    var req;
    if (boardState.type === "train") {
      var crs = boardState.crs;
      var tab = boardState.tab === "arrivals" ? "arrivals" : "departures";
      var url = boardApiUrl("/api/boards/" + encodeURIComponent(crs) + "/" + tab + "?limit=20");
      if (!url) {
        setBoardStatus("Board helper is not configured.");
        boardState.loading = false;
        return;
      }
      req = fetchJson(url, { headers: authHeaders() }).then(function (raw) {
        return Boards.normalizeBoard(raw, tab);
      });
    } else {
      var atco = boardState.atco;
      var stopName = boardState.name || "";
      if (IS_REMOTE) {
        var busUrl = boardApiUrl("/api/bus-stop/" + encodeURIComponent(atco) + "/times"
          + (stopName ? ("?name=" + encodeURIComponent(stopName)) : ""));
        if (!busUrl) {
          setBoardStatus("Board helper is not configured.");
          boardState.loading = false;
          return;
        }
        req = fetchJson(busUrl, { headers: authHeaders() }).then(function (raw) {
          return Boards.normalizeBusTimes(raw, atco, stopName);
        });
      } else {
        var localUrl = "./api/bus-stop/" + encodeURIComponent(atco) + "/times"
          + (stopName ? ("?name=" + encodeURIComponent(stopName)) : "");
        req = fetchJson(localUrl).then(function (raw) {
          return Boards.normalizeBusTimes(raw, atco, stopName);
        });
      }
    }
    req.then(function (board) {
      if (boardReq !== boardState.req) return;
      if (boardState.type !== wantType || boardState.crs !== wantCrs || boardState.atco !== wantAtco || boardState.tab !== wantTab) return;
      state.board = board;
      boardState.loading = false;
      if (board.name) boardState.name = board.name;
      paintBoardChrome();
      renderBoardRows(board);
      var count = board.rows.length;
      setBoardStatus(
        count + (count === 1 ? " service" : " services")
        + (board.source ? " · " + board.source : "")
        + (force ? " · refreshed" : "")
      );
    }).catch(function (err) {
      if (boardReq !== boardState.req) return;
      boardState.loading = false;
      setBoardStatus(err && err.message ? err.message : "Could not load board");
      renderBoardRows({ rows: [] });
    });
  }

  function openTrainBoard(station) {
    if (!station || !station.crs) return;
    boardState.type = "train";
    boardState.crs = station.crs;
    boardState.atco = null;
    boardState.name = station.name || station.crs;
    boardState.tab = "departures";
    openSheet("sheet-board");
    loadBoard(false);
    var place = matchPlaceCoords(station.name);
    if (place && map) map.flyTo(place.lat, place.lon, place.zoom || 13);
  }

  function openBusBoard(stop) {
    if (!stop || !stop.atco) return;
    boardState.type = "bus";
    boardState.atco = stop.atco;
    boardState.crs = null;
    boardState.name = stop.name || stop.atco;
    boardState.tab = "departures";
    openSheet("sheet-board");
    loadBoard(false);
    if (map && typeof stop.lat === "number" && typeof stop.lon === "number") {
      map.flyTo(stop.lat, stop.lon, 15);
    }
  }

  function matchPlaceCoords(name) {
    var n = String(name || "").trim().toLowerCase();
    if (!n) return null;
    var places = window.TransportSearch.UK_PLACES || [];
    for (var i = 0; i < places.length; i++) {
      var p = places[i];
      if (!p) continue;
      if (String(p.name || "").toLowerCase() === n) return p;
    }
    return null;
  }

  function lookupStations(query) {
    var typed = String(query || "").trim();
    var q = window.TransportSearch.stationLookupQuery
      ? window.TransportSearch.stationLookupQuery(typed)
      : typed;
    if (q.length < 2) return;
    var url = boardApiUrl("/api/stations?q=" + encodeURIComponent(q));
    if (!url) {
      toast("Station lookup needs the helper");
      return;
    }
    toast("Looking up stations…");
    fetchJson(url, { headers: authHeaders() })
      .then(function (raw) {
        var stations = window.TransportBoards.normalizeStations(raw);
        if (q !== typed && /^[A-Z]{3}$/.test(q)) {
          var exact = stations.filter(function (s) { return s.crs === q; });
          if (exact.length) stations = exact;
        }
        if (!stations.length) {
          toast("No stations matched \"" + q + "\"");
          return;
        }
        var input = $("search-input");
        var box = $("search-results");
        if (!box) return;
        state.searchItems = stations.map(function (s) {
          return {
            kind: "station",
            id: "station-" + s.crs,
            label: s.name,
            meta: "Station " + s.crs + " · opens live board",
            crs: s.crs,
            name: s.name,
            query: q
          };
        });
        box.replaceChildren();
        state.searchItems.forEach(function (item, idx) {
          box.appendChild(buildSearchOption(item, idx));
        });
        box.hidden = false;
        if (input) input.setAttribute("aria-expanded", "true");
        syncSearchOpenClass();
      })
      .catch(function (err) {
        toast(err && err.message ? err.message : "Station lookup failed");
      });
  }

  function bboxAround(lat, lon, padDeg) {
    var pad = typeof padDeg === "number" && padDeg > 0 ? padDeg : 0.035;
    return {
      south: lat - pad,
      north: lat + pad,
      west: lon - pad,
      east: lon + pad
    };
  }

  function lookupNearbyBusStops(query) {
    if (!map) return;
    var place = matchPlaceCoords(query);
    var bbox;
    if (place && typeof place.lat === "number" && typeof place.lon === "number") {
      map.flyTo(place.lat, place.lon, place.zoom || 14);
      bbox = bboxAround(place.lat, place.lon, 0.04);
    } else {
      var view = map.getView();
      if (view.zoom < 12) {
        toast("Zoom the map over the town, or search a place name we know");
        return;
      }
      bbox = map.getBbox();
    }
    toast("Looking up bus stops…");
    var req;
    if (IS_REMOTE) {
      var url = boardApiUrl("/api/bus-stops"
        + "?west=" + encodeURIComponent(bbox.west.toFixed(5))
        + "&south=" + encodeURIComponent(bbox.south.toFixed(5))
        + "&east=" + encodeURIComponent(bbox.east.toFixed(5))
        + "&north=" + encodeURIComponent(bbox.north.toFixed(5)));
      if (!url) {
        toast("Bus stop lookup needs the helper");
        return;
      }
      req = fetchJson(url, { headers: authHeaders() }).then(function (raw) {
        return window.TransportBoards.normalizeBusStops(raw);
      });
    } else {
      var local = "./api/bus-stops"
        + "?west=" + encodeURIComponent(bbox.west)
        + "&south=" + encodeURIComponent(bbox.south)
        + "&east=" + encodeURIComponent(bbox.east)
        + "&north=" + encodeURIComponent(bbox.north);
      req = fetchJson(local).then(function (raw) {
        return window.TransportBoards.normalizeBusStops(raw);
      });
    }
    req.then(function (stops) {
      var filtered = window.TransportBoards.filterStopsByQuery(stops, query);
      // If the name filter finds nothing, still offer every stop in the area.
      var list = filtered.length ? filtered : (stops || []).slice(0, 20);
      if (!list.length) {
        toast("No bus stops found nearby");
        return;
      }
      var input = $("search-input");
      var box = $("search-results");
      if (!box) return;
      state.searchItems = list.map(function (s) {
        return {
          kind: "bus_stop",
          id: "bus-stop-" + s.atco,
          label: s.name,
          meta: (s.indicator ? s.indicator + " · " : "") + "Bus stop · opens next buses",
          atco: s.atco,
          name: s.name,
          lat: s.lat,
          lon: s.lon,
          query: query
        };
      });
      box.replaceChildren();
      state.searchItems.forEach(function (item, idx) {
        box.appendChild(buildSearchOption(item, idx));
      });
      box.hidden = false;
      if (input) input.setAttribute("aria-expanded", "true");
      syncSearchOpenClass();
    }).catch(function (err) {
      toast(err && err.message ? err.message : "Bus stop lookup failed");
    });
  }

  // --------------------------------------------------------- passphrase gate

  var gateDisclaimerRead = false;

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

  function setGateAgreeEnabled(on) {
    gateDisclaimerRead = !!on;
    var input = $("gate-input");
    var unlockBtn = $("btn-gate-unlock");
    var hint = $("gate-scroll-hint");
    if (input) input.disabled = !gateDisclaimerRead;
    if (unlockBtn) {
      unlockBtn.disabled = !gateDisclaimerRead;
      unlockBtn.textContent = "Agree";
    }
    if (hint) {
      hint.classList.toggle("is-done", gateDisclaimerRead);
      hint.textContent = gateDisclaimerRead
        ? "Notice read — enter the password and tap Agree."
        : "Scroll to the end of the notice to unlock Agree.";
    }
  }

  function checkGateDisclaimerScroll() {
    var box = $("gate-disclaimer");
    if (!box) return;
    // Already accepted this visit — keep enabled (e.g. after a wrong password).
    if (gateDisclaimerRead) {
      setGateAgreeEnabled(true);
      return;
    }
    var remaining = box.scrollHeight - box.scrollTop - box.clientHeight;
    // Tall enough content must be scrolled; short content that fits is already "read".
    if (box.scrollHeight <= box.clientHeight + 2 || remaining <= 8) {
      setGateAgreeEnabled(true);
    }
  }

  function bindGateDisclaimerScroll() {
    var box = $("gate-disclaimer");
    if (!box || box.dataset.scrollBound === "1") return;
    box.dataset.scrollBound = "1";
    box.addEventListener("scroll", checkGateDisclaimerScroll, { passive: true });
  }

  function detachGateInput() {
    var input = $("gate-input");
    if (!input) return;
    input.value = "";
    if (input.parentNode) input.parentNode.removeChild(input);
  }

  function ensureGateInput() {
    var existing = $("gate-input");
    if (existing) return existing;
    var field = $("gate-field");
    var unlockBtn = $("btn-gate-unlock");
    if (!field) return null;

    var input = document.createElement("input");
    input.type = "password";
    input.id = "gate-input";
    input.className = "gate-input";
    input.placeholder = "Enter passphrase";
    input.disabled = !gateDisclaimerRead;
    input.setAttribute("autocomplete", "off");
    input.setAttribute("autocapitalize", "off");
    input.setAttribute("autocorrect", "off");
    input.setAttribute("spellcheck", "false");
    input.setAttribute("data-1p-ignore", "true");
    input.setAttribute("data-lpignore", "true");
    input.setAttribute("data-bwignore", "true");
    input.setAttribute("data-form-type", "other");
    input.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        verifyAndUnlock();
      }
    });
    if (unlockBtn) field.insertBefore(input, unlockBtn);
    else field.appendChild(input);
    return input;
  }

  function showGate(errorMessage) {
    state.locked = true;
    stopPolling();
    abortPendingFetch();
    abortPathsFetch();
    abortPlacesFetch();
    if (map) {
      map.setTilesEnabled(false);
      map.setVehicles([]);
      map.setPaths([]);
      map.setPlaces([]);
      map.setSelectedPlaceId(null);
    }
    state.pathFeatures = [];
    state.pathError = null;
    state.placeFeatures = [];
    state.placeError = null;
    state.selectedPlaceId = null;
    selectVehicle(null);
    selectPlace(null);
    closeSheets();

    var shell = document.querySelector(".app-shell");
    if (shell) shell.inert = true;

    var lockBtn = $("btn-lock");
    if (lockBtn) lockBtn.hidden = true;

    var gate = $("passphrase-gate");
    var input = ensureGateInput();
    var unlockBtn = $("btn-gate-unlock");
    var disc = $("gate-disclaimer");
    if (gate) gate.hidden = false;

    bindGateDisclaimerScroll();
    // Fresh gate visit: must scroll the notice again before Agree works.
    gateDisclaimerRead = false;
    if (disc) disc.scrollTop = 0;
    setGateAgreeEnabled(false);
    window.setTimeout(checkGateDisclaimerScroll, 0);

    if (!WORKER_URL) {
      if (input) input.disabled = true;
      if (unlockBtn) unlockBtn.disabled = true;
      setGateError("Set workerUrl in static/js/config.js after deploying worker/worker.js on Cloudflare.");
      return;
    }

    if (input) input.value = "";
    if (unlockBtn) unlockBtn.textContent = "Agree";
    setGateError(errorMessage || "");
    if (disc) disc.focus();
  }

  function unlockApp(passphrase) {
    state.passphrase = passphrase;
    state.locked = false;
    var shell = document.querySelector(".app-shell");
    if (shell) shell.inert = false;
    var gate = $("passphrase-gate");
    if (gate) gate.hidden = true;
    // Drop the password control entirely so search is not paired as a login form.
    detachGateInput();
    setGateError("");
    var lockBtn = $("btn-lock");
    if (lockBtn) lockBtn.hidden = !IS_REMOTE;
    if (map) map.setTilesEnabled(true);
    renderModeButtons();
    renderStatus();
    if (state.paths) schedulePathsFetch(true);
    if (state.places) schedulePlacesFetch(true);
    applyShareHash();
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
    remoteCache.plane = { vehicles: [], fetchedAt: null, ts: 0, circleKey: "", source: null };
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
    if (!gateDisclaimerRead) {
      setGateError("Scroll to the end of the notice before agreeing.");
      var disc = $("gate-disclaimer");
      if (disc) disc.focus();
      return;
    }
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
          unlockBtn.textContent = "Agree";
        }
      });
  }

  function applyRemoteSourcesCopy() {
    /* Sources copy is the same for everyone. One public app, one explanation. */
  }

  // ------------------------------------------------------------------- boot

  var deferredInstallPrompt = null;

  function syncInstallButton() {
    var btn = $("btn-install");
    if (!btn) return;
    var canInstall = !!deferredInstallPrompt && !window.matchMedia("(display-mode: standalone)").matches;
    btn.hidden = !canInstall;
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    var register = function () {
      navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(function () {
        /* SW registration is best-effort for local file://; HTTPS Pages must succeed. */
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
          scheduleVehicleFetch(false);
        }
        if (!state.locked && state.paths) schedulePathsFetch(false);
        if (!state.locked && state.places) schedulePlacesFetch(false);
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
        if (v) selectPlace(null);
        selectVehicle(v);
      },
      onSelectPlace: function (place) {
        if (place) selectVehicle(null);
        selectPlace(place);
      },
      onSelectPath: function (f) {
        if (f) {
          selectVehicle(null);
          selectPlace(null);
        }
        selectPath(f);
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

    // Dock toggles (Paths / Places independent of vehicle modes)
    document.querySelectorAll(".dock-btn[data-layer]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (state.locked) return;
        var layer = btn.getAttribute("data-layer");
        if (layer === "paths") setPathsEnabled(!state.paths);
        else if (layer === "places") setPlacesEnabled(!state.places);
      });
    });
    document.querySelectorAll(".dock-btn[data-mode]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (state.locked) return;
        setModes(window.TransportSearch.toggleMode(state.modes, btn.getAttribute("data-mode")));
      });
    });

    // Live Refresh & Pause controls
    $("btn-refresh").addEventListener("click", function () {
      failureStreak = 0;
      pollDelayMs = POLL_INTERVAL_MS;
      if (window.TransportSearch.activeModesList(state.modes).length > 0) {
        fetchVehicles(true);
      }
      overlays.paths.loaded = null;
      overlays.places.loaded = null;
      if (state.paths) schedulePathsFetch(true);
      if (state.places) schedulePlacesFetch(true);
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
    $("btn-card-close").addEventListener("click", closeCard);
    $("btn-follow").addEventListener("click", function () {
      var v = findSelectedVehicle();
      if (!v) return;
      state.followSelected = !state.followSelected;
      if (state.followSelected) {
        map.flyTo(v.lat, v.lon, Math.max(map.getView().zoom, v.type === "bus" ? 13 : 9));
      }
      renderVehicleCard(v);
    });
    $("btn-share").addEventListener("click", shareSelected);
    $("btn-load-stops").addEventListener("click", function () {
      state.stopsEnabled = true;
      renderCardStops(findSelectedVehicle());
    });
    $("btn-locate").addEventListener("click", locateMe);
    window.addEventListener("hashchange", applyShareHash);
    $("btn-recentre").addEventListener("click", function () {
      if (state.selectedPath) {
        var mid = pathMidpoint(state.selectedPath);
        map.flyTo(mid.lat, mid.lon, Math.max(map.getView().zoom, 15));
        return;
      }
      var v = findSelectedVehicle();
      if (!v) {
        for (var pi = 0; pi < state.placeFeatures.length; pi++) {
          var pl = state.placeFeatures[pi];
          if (pl.id === state.selectedPlaceId) {
            map.flyTo(pl.lat, pl.lon, Math.max(map.getView().zoom, 16));
            break;
          }
        }
        return;
      }
      map.flyTo(v.lat, v.lon, Math.max(map.getView().zoom, v.type === "bus" ? 13 : 9));
    });

    // Unified search bar
    var searchInput = $("search-input");
    // Lift readonly on pointer/touch *before* focus — iOS decides autofill at focus time.
    function armSearchInput() {
      if (searchInput.hasAttribute("readonly")) searchInput.removeAttribute("readonly");
    }
    searchInput.addEventListener("touchstart", armSearchInput, { passive: true });
    searchInput.addEventListener("pointerdown", armSearchInput);
    searchInput.addEventListener("focus", function () {
      armSearchInput();
      renderSearchDropdown();
    });
    searchInput.addEventListener("blur", function () {
      if (!searchInput.value) searchInput.setAttribute("readonly", "readonly");
    });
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

    // Hamburger menu, Theme / Sources / Lock
    $("btn-menu").addEventListener("click", function (ev) {
      ev.stopPropagation();
      toggleHudPopover("menu");
    });
    $("btn-theme").addEventListener("click", function () { openSheet("sheet-theme"); });
    $("btn-sources").addEventListener("click", function () { openSheet("sheet-sources"); });
    $("scrim").addEventListener("click", closeSheets);

    var lockBtn = $("btn-lock");
    if (lockBtn) {
      lockBtn.addEventListener("click", function () {
        closeHudPopovers();
        lockApp("");
        toast("Locked");
      });
    }

    document.addEventListener("click", function (ev) {
      var search = $("hud-card");
      var menu = $("menu-float");
      var inSearch = search && search.contains(ev.target);
      var inMenu = menu && menu.contains(ev.target);
      if (!inSearch && !inMenu) closeHudPopovers();
    });

    var gateThemeBtn = $("btn-gate-theme");
    if (gateThemeBtn) {
      gateThemeBtn.addEventListener("click", function () { openSheet("sheet-theme"); });
    }

    var gateUnlockBtn = $("btn-gate-unlock");
    if (gateUnlockBtn) {
      gateUnlockBtn.addEventListener("click", verifyAndUnlock);
    }

    document.querySelectorAll("[data-close-sheet]").forEach(function (btn) {
      btn.addEventListener("click", closeSheets);
    });

    document.querySelectorAll("[data-board-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var tab = btn.getAttribute("data-board-tab");
        if (!tab || boardState.type !== "train") return;
        boardState.tab = tab;
        loadBoard(false);
      });
    });

    var boardRefresh = $("btn-board-refresh");
    if (boardRefresh) {
      boardRefresh.addEventListener("click", function () { loadBoard(true); });
    }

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
        map.setUserLocation(null);
        map.setRememberHold(true);
        map.flyTo(window.Geo.UK_VIEW.lat, window.Geo.UK_VIEW.lon, window.Geo.UK_VIEW.zoom);
      }
      if (IS_REMOTE) {
        lockApp("");
      }
      toast("Local data cleared");
    });

    document.addEventListener("keydown", trapSheetFocus);

    // Global Escape closes sheet, HUD popover, or the open card
    document.addEventListener("keydown", function (ev) {
      if (ev.key !== "Escape") return;
      if (state.openSheetId) {
        closeSheets();
      } else if (($("menu-card") && !$("menu-card").hidden)) {
        closeHudPopovers();
      } else if (document.activeElement && document.activeElement.id === "search-input") {
        // Escape in the search box only closes the dropdown.
      } else if (state.selectedId || state.selectedPlaceId || state.selectedPath) {
        closeCard();
      }
    });

    // Online / offline & tab visibility transitions
    function onViewportChanged() {
      syncOpenHudPopovers();
    }
    window.addEventListener("resize", onViewportChanged);
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", onViewportChanged);
      window.visualViewport.addEventListener("scroll", onViewportChanged);
    }

    window.addEventListener("offline", function () {
      state.offline = true;
      stopPolling();
      abortPendingFetch();
      abortPathsFetch();
      abortPlacesFetch();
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
      if (!state.locked && state.paths) schedulePathsFetch(true);
      if (!state.locked && state.places) schedulePlacesFetch(true);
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
            if (resp.status === 401) {
              window.Store.clearPassphrase();
              showGate("Passphrase expired or changed — enter it again.");
              return;
            }
            showGate("Could not check the passphrase (HTTP " + resp.status + ").");
          })
          .catch(function () {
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
      applyShareHash();
    }

    // Capture install prompt even while the gate is up (Chrome engagement rules).
    window.addEventListener("beforeinstallprompt", function (ev) {
      ev.preventDefault();
      deferredInstallPrompt = ev;
      syncInstallButton();
    });
    window.addEventListener("appinstalled", function () {
      deferredInstallPrompt = null;
      syncInstallButton();
    });
    syncInstallButton();

    var installBtn = $("btn-install");
    if (installBtn) {
      installBtn.addEventListener("click", function () {
        if (!deferredInstallPrompt) {
          toast("Use the browser menu → Install app, or Share → Add to Home Screen");
          return;
        }
        var promptEvent = deferredInstallPrompt;
        deferredInstallPrompt = null;
        syncInstallButton();
        closeHudPopovers();
        promptEvent.prompt();
        if (promptEvent.userChoice && typeof promptEvent.userChoice.then === "function") {
          promptEvent.userChoice.then(function () { /* settled */ }).catch(function () { /* ignore */ });
        }
      });
    }

    registerServiceWorker();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
