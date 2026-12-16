/*
 * Seclusa Transport Map — local storage.
 *
 * Preferences, theme, and 3-day recent searches stay strictly on this device.
 * Every read and write is wrapped so blocked storage degrades cleanly to an
 * in-memory fallback instead of crashing the app.
 */

(function () {
  "use strict";

  var KEY_RECENTS = "seclusa.transport.recents";
  var KEY_PASSPHRASE = "seclusa.transport.passphrase";
  var KEY_VIEW = "seclusa.transport.view";
  var KEY_SETTINGS = "seclusa.transport.settings";
  var KEY_TOUR = "seclusa.transport.tour";
  var KEY_SETTINGS_LEGACY = "seclusa.settings";
  var KEY_THEME = "ssc.pref_key_night_mode";
  var CACHE_PREFIX = "seclusa-transport-";

  var memory = Object.create(null);

  function backing() {
    try {
      var ls = window.localStorage;
      var probe = "__seclusa_probe__";
      ls.setItem(probe, "1");
      ls.removeItem(probe);
      return ls;
    } catch (err) {
      return null;
    }
  }

  var store = backing();

  function readRaw(key) {
    try {
      if (store) return store.getItem(key);
      return key in memory ? memory[key] : null;
    } catch (err) {
      return key in memory ? memory[key] : null;
    }
  }

  function writeRaw(key, value) {
    try {
      if (store) {
        store.setItem(key, value);
        return true;
      }
    } catch (err) {
      /* Fall through to memory. */
    }
    memory[key] = value;
    return false;
  }

  function removeRaw(key) {
    try {
      if (store) store.removeItem(key);
    } catch (err) {
      /* Ignore. */
    }
    delete memory[key];
  }

  function readJSON(key, fallback) {
    var raw = readRaw(key);
    if (raw === null || raw === "") return fallback;
    try {
      var parsed = JSON.parse(raw);
      return parsed === null || parsed === undefined ? fallback : parsed;
    } catch (err) {
      removeRaw(key);
      return fallback;
    }
  }

  function writeJSON(key, value) {
    try {
      return writeRaw(key, JSON.stringify(value));
    } catch (err) {
      return false;
    }
  }

  // ---------------------------------------------------------------- settings

  var BG_PALETTE = {
    grid: 1, blue: 1, lightblue: 1, green: 1, red: 1,
    yellow: 1, black: 1, white: 1, custom: 1
  };
  var BG_LEGACY = {
    sky: "lightblue", ocean: "blue", slate: "black", forest: "green",
    sunset: "red", violet: "blue", rose: "red", amber: "yellow", plain: "white"
  };

  function normalizeHex(hex) {
    if (typeof hex !== "string") return null;
    var m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
    return m ? "#" + m[1].toLowerCase() : null;
  }

  function normalizeBackground(background) {
    if (BG_PALETTE[background]) return background;
    if (BG_LEGACY[background]) return BG_LEGACY[background];
    return "grid";
  }

  function getSettings() {
    var rawExisting = readRaw(KEY_SETTINGS);
    var stored = readJSON(KEY_SETTINGS, {});
    if (!stored || typeof stored !== "object") stored = {};
    var changed = false;
    if (rawExisting === null) {
      var shared = readJSON(KEY_SETTINGS_LEGACY, null);
      if (shared && typeof shared === "object") {
        var allowed = ["theme", "background", "bgCustom"];
        for (var j = 0; j < allowed.length; j++) {
          var ak = allowed[j];
          if (shared[ak] != null && shared[ak] !== "") {
            stored[ak] = shared[ak];
            changed = true;
          }
        }
      }
    }
    if (changed) writeJSON(KEY_SETTINGS, stored);
    return {
      theme: stored.theme === "light" || stored.theme === "dark" ? stored.theme : "system",
      background: normalizeBackground(stored.background),
      bgCustom: normalizeHex(stored.bgCustom) || "#5faff0"
    };
  }

  function setSettings(patch) {
    var stored = readJSON(KEY_SETTINGS, {});
    if (!stored || typeof stored !== "object") stored = {};
    for (var k in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, k) && patch[k] != null) {
        stored[k] = patch[k];
      }
    }
    writeJSON(KEY_SETTINGS, stored);
    return getSettings();
  }

  function getTheme() {
    try {
      var v = window.localStorage.getItem(KEY_THEME);
      if (v === "light" || v === "dark") return v;
    } catch (err) {
      /* Fall through. */
    }
    return getSettings().theme;
  }

  function setTheme(theme) {
    var value = theme === "light" || theme === "dark" ? theme : "system";
    setSettings({ theme: value });
    try {
      if (value === "system") window.localStorage.removeItem(KEY_THEME);
      else window.localStorage.setItem(KEY_THEME, value);
    } catch (err) {
      writeRaw(KEY_THEME, value);
    }
    return value;
  }

  // ------------------------------------------------------------- recents

  function getRecents() {
    var value = readJSON(KEY_RECENTS, []);
    return Array.isArray(value) ? value : [];
  }

  function setRecents(list) {
    var safe = Array.isArray(list) ? list : [];
    writeJSON(KEY_RECENTS, safe);
    return safe;
  }

  function clearRecents() {
    removeRaw(KEY_RECENTS);
  }

  function getPassphrase() {
    var raw = readRaw(KEY_PASSPHRASE);
    return typeof raw === "string" ? raw : "";
  }

  function setPassphrase(value) {
    var clean = typeof value === "string" ? value.trim() : "";
    if (!clean) {
      removeRaw(KEY_PASSPHRASE);
      return "";
    }
    writeRaw(KEY_PASSPHRASE, clean);
    return clean;
  }

  function clearPassphrase() {
    removeRaw(KEY_PASSPHRASE);
  }

  function readMapView() {
    var stored = readJSON(KEY_VIEW, null);
    if (!stored || typeof stored !== "object") return null;
    var lat = Number(stored.lat);
    var lon = Number(stored.lon);
    var zoom = Number(stored.zoom);
    if (!Number.isFinite(lat) || lat < -85.05112878 || lat > 85.05112878
      || !Number.isFinite(lon) || lon < -180 || lon > 180
      || !Number.isFinite(zoom) || zoom < 4 || zoom > 18) {
      removeRaw(KEY_VIEW);
      return null;
    }
    return { lat: lat, lon: lon, zoom: zoom };
  }

  function writeMapView(view) {
    if (!view || typeof view !== "object") return null;
    var lat = Number(view.lat);
    var lon = Number(view.lon);
    var zoom = Number(view.zoom);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(zoom)) return null;
    var next = {
      lat: Math.round(lat * 1e5) / 1e5,
      lon: Math.round(lon * 1e5) / 1e5,
      zoom: Math.round(zoom * 100) / 100
    };
    if (next.lat < -85.05112878 || next.lat > 85.05112878) return null;
    if (next.lon < -180 || next.lon > 180) return null;
    if (next.zoom < 4 || next.zoom > 18) return null;
    var existing = readMapView();
    if (existing && existing.lat === next.lat && existing.lon === next.lon && existing.zoom === next.zoom) {
      return existing;
    }
    writeJSON(KEY_VIEW, next);
    return next;
  }

  function getTourSeen() {
    return readRaw(KEY_TOUR) === "1";
  }

  function setTourSeen() {
    writeRaw(KEY_TOUR, "1");
  }

  function cacheApi() {
    try {
      if (typeof caches !== "undefined" && caches && caches.keys) return caches;
    } catch (err) {
      /* Fall through. */
    }
    try {
      if (typeof window !== "undefined" && window.caches && window.caches.keys) return window.caches;
    } catch (err) {
      /* Fall through. */
    }
    return null;
  }

  function clearAppCaches() {
    var api = cacheApi();
    if (!api) return Promise.resolve();
    return api.keys().then(function (keys) {
      return Promise.all(
        keys
          .filter(function (key) { return key.indexOf(CACHE_PREFIX) === 0; })
          .map(function (key) { return api.delete(key); })
      );
    }).catch(function () {});
  }

  /** Removes this app's saved data. Shared Seclusa theme keys stay. */
  function clearAll() {
    removeRaw("seclusa.transport.data");
    removeRaw(KEY_RECENTS);
    removeRaw(KEY_PASSPHRASE);
    removeRaw(KEY_VIEW);
    removeRaw(KEY_SETTINGS);
    removeRaw(KEY_TOUR);
    // The cache holds only the app's own files. Put them back so offline start still works.
    return clearAppCaches().then(function () {
      try {
        var nav = window.navigator;
        if (nav.serviceWorker && nav.serviceWorker.controller) nav.serviceWorker.controller.postMessage("reprecache");
      } catch (err) { /* ignore */ }
    });
  }

  window.Store = {
    getRecents: getRecents,
    setRecents: setRecents,
    clearRecents: clearRecents,
    getPassphrase: getPassphrase,
    setPassphrase: setPassphrase,
    clearPassphrase: clearPassphrase,
    getMapView: readMapView,
    setMapView: writeMapView,
    getSettings: getSettings,
    setSettings: setSettings,
    getTheme: getTheme,
    setTheme: setTheme,
    getTourSeen: getTourSeen,
    setTourSeen: setTourSeen,
    clearAll: clearAll
  };
})();
