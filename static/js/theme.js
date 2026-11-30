/*
 * Seclusa app — light, dark, or system theme.
 *
 * theme-boot.js paints the saved theme, and any shared background, before the
 * first frame. This file only switches the theme. Transport has no background
 * swatches of its own.
 */

(function () {
  "use strict";

  var LIGHT = "#ffffff";
  var DARK = "#0a0a0a";

  function prefersDark() {
    try {
      return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    } catch (err) {
      return false;
    }
  }

  function resolve(mode) {
    if (mode === "dark") return "dark";
    if (mode === "light") return "light";
    return prefersDark() ? "dark" : "light";
  }

  function apply(mode) {
    var theme = resolve(mode);
    var root = document.documentElement;
    if (root.getAttribute("data-theme") !== theme) {
      root.setAttribute("data-theme", theme);
    }
    var colour = theme === "dark" ? DARK : LIGHT;
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) {
      metas[i].setAttribute("content", colour);
    }
    return theme;
  }

  function current() {
    if (window.Store && window.Store.getTheme) return window.Store.getTheme();
    return "system";
  }

  function set(mode) {
    if (window.Store && window.Store.setTheme) window.Store.setTheme(mode);
    return apply(mode);
  }

  function paintModeChrome() {
    var mode = current();
    document.querySelectorAll("[data-theme-opt]").forEach(function (btn) {
      btn.setAttribute("aria-checked", String(btn.getAttribute("data-theme-opt") === mode));
    });
  }

  if (window.matchMedia) {
    var query = window.matchMedia("(prefers-color-scheme: dark)");
    var onChange = function () {
      if (current() === "system") apply("system");
    };
    if (query.addEventListener) query.addEventListener("change", onChange);
    else if (query.addListener) query.addListener(onChange);
  }

  window.Theme = {
    apply: apply,
    resolve: resolve,
    current: current,
    set: set,
    paintModeChrome: paintModeChrome
  };
})();
