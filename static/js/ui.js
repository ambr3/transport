/*
 * Seclusa Transport — Pro dashboard behaviour.
 *
 * Presentation only: the detail sheet (grip + tabs), splash, and the
 * first-run tour. Layer state, data, and map logic stay in app.js / map.js.
 * Nothing here touches the network.
 */

(function () {
  "use strict";

  function $(id) { return document.getElementById(id); }

  var SIZES = ["peek", "half", "full"];

  // ---------------------------------------------------------- detail sheet

  function initDetailSheet() {
    var card = $("vehicle-card");
    var grip = $("card-grip");
    if (!card || !grip) return;

    function getSize() {
      var cur = card.getAttribute("data-size");
      return SIZES.indexOf(cur) >= 0 ? cur : "peek";
    }

    function setSize(size) {
      if (SIZES.indexOf(size) < 0) size = "peek";
      card.setAttribute("data-size", size);
      grip.setAttribute("aria-expanded", String(size !== "peek"));
    }

    function step(delta) {
      var next = Math.max(0, Math.min(SIZES.length - 1, SIZES.indexOf(getSize()) + delta));
      setSize(SIZES[next]);
    }

    function cycle() {
      setSize(SIZES[(SIZES.indexOf(getSize()) + 1) % SIZES.length]);
    }

    var startY = null;
    var moved = false;

    grip.addEventListener("pointerdown", function (ev) {
      startY = ev.clientY;
      moved = false;
      try { grip.setPointerCapture(ev.pointerId); } catch (err) { /* ignore */ }
    });
    grip.addEventListener("pointermove", function (ev) {
      if (startY === null) return;
      if (Math.abs(ev.clientY - startY) > 8) moved = true;
    });
    grip.addEventListener("pointerup", function (ev) {
      if (startY === null) return;
      var dy = ev.clientY - startY;
      startY = null;
      if (!moved) return; // plain tap handled by click
      if (dy < -36) step(1);
      else if (dy > 36) {
        if (getSize() === "peek") {
          var closeBtn = $("btn-card-close");
          if (closeBtn) closeBtn.click();
        } else {
          step(-1);
        }
      }
      ev.preventDefault();
    });
    grip.addEventListener("pointercancel", function () { startY = null; });
    grip.addEventListener("click", function () {
      if (moved) {
        moved = false;
        return;
      }
      cycle();
    });

    // Tabs
    function selectTab(name) {
      document.querySelectorAll("[data-card-tab]").forEach(function (tab) {
        var on = tab.getAttribute("data-card-tab") === name;
        tab.setAttribute("aria-selected", String(on));
        tab.tabIndex = on ? 0 : -1;
        var panel = $("card-panel-" + tab.getAttribute("data-card-tab"));
        if (panel) panel.hidden = !on;
      });
    }

    document.querySelectorAll("[data-card-tab]").forEach(function (tab) {
      tab.addEventListener("click", function () { selectTab(tab.getAttribute("data-card-tab")); });
      tab.addEventListener("keydown", function (ev) {
        if (ev.key !== "ArrowRight" && ev.key !== "ArrowLeft") return;
        var tabs = Array.prototype.slice.call(document.querySelectorAll("[data-card-tab]"));
        var i = tabs.indexOf(tab);
        var next = tabs[(i + (ev.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
        selectTab(next.getAttribute("data-card-tab"));
        next.focus();
        ev.preventDefault();
      });
    });

    // Each time the sheet opens fresh, start compact on the Overview tab.
    var wasHidden = card.hidden;
    new MutationObserver(function () {
      if (wasHidden && !card.hidden) {
        setSize("peek");
        selectTab("overview");
        card.scrollTop = 0;
      }
      wasHidden = card.hidden;
    }).observe(card, { attributes: true, attributeFilter: ["hidden"] });

    setSize("peek");
    selectTab("overview");
  }

  // ---------------------------------------------------------------- splash

  function initSplash() {
    var splash = $("splash");
    if (!splash) return;
    function done() {
      splash.classList.add("is-done");
      // Hand the page background back to the theme (startup-boot.js set it black).
      try { document.documentElement.style.backgroundColor = ""; } catch (err) { /* ignore */ }
    }
    splash.addEventListener("animationend", function (ev) {
      if (ev.target === splash) done();
    });
    window.setTimeout(done, 1700);
  }

  // ------------------------------------------------------------------ tour

  function initTour() {
    var tour = $("tour");
    if (!tour || !window.Store) return;
    var steps = tour.querySelectorAll("[data-tour-step]");
    var dots = tour.querySelectorAll(".tour-dot");
    var nextBtn = $("tour-next");
    var skipBtn = $("tour-skip");
    var index = 0;
    var opener = null;

    function render() {
      steps.forEach(function (el, i) { el.hidden = i !== index; });
      dots.forEach(function (el, i) { el.classList.toggle("is-on", i === index); });
      nextBtn.textContent = index === steps.length - 1 ? "Start" : "Next";
      var title = tour.querySelector('[data-tour-step="' + (index + 1) + '"] .tour-title');
      if (title) tour.setAttribute("aria-labelledby", title.id);
    }

    function close() {
      tour.hidden = true;
      window.Store.setTourSeen();
      document.removeEventListener("keydown", onKey, true);
      if (opener && opener.focus) opener.focus();
    }

    function onKey(ev) {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        close();
      } else if (ev.key === "Tab") {
        var focusables = [skipBtn, nextBtn];
        var first = focusables[0];
        var last = focusables[1];
        if (ev.shiftKey && document.activeElement === first) {
          last.focus();
          ev.preventDefault();
        } else if (!ev.shiftKey && document.activeElement === last) {
          first.focus();
          ev.preventDefault();
        }
      }
    }

    function open() {
      if (!tour.hidden || window.Store.getTourSeen()) return;
      var gate = $("passphrase-gate");
      if (gate && !gate.hidden) return; // wait until the app is unlocked
      opener = document.activeElement;
      index = 0;
      render();
      tour.hidden = false;
      document.addEventListener("keydown", onKey, true);
      nextBtn.focus();
    }

    nextBtn.addEventListener("click", function () {
      if (index >= steps.length - 1) close();
      else {
        index += 1;
        render();
      }
    });
    skipBtn.addEventListener("click", close);

    function tryOpen() { window.setTimeout(open, 1500); }

    var gate = $("passphrase-gate");
    if (gate) {
      new MutationObserver(function () {
        if (gate.hidden) tryOpen();
      }).observe(gate, { attributes: true, attributeFilter: ["hidden"] });
    }
    tryOpen();
  }

  function init() {
    initDetailSheet();
    initSplash();
    initTour();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
