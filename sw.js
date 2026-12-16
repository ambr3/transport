/*
 * Public Transport PWA service worker — caches the app shell for offline use.
 *
 * Honesty rules:
 *   - Never caches `/api/*` responses (live transport data must never pretend to be live offline).
 *   - Passes `/tiles/*` straight through to the local 127.0.0.1 disk-caching proxy.
 *   - Same-origin GET requests only; cross-origin requests are ignored.
 *   - Scoped strictly to `seclusa-transport-` cache prefix.
 */

const VERSION = "0.5.1";
const CACHE_PREFIX = "seclusa-transport-";
const CACHE = `${CACHE_PREFIX}v${VERSION}`;

const PRECACHE = [
  "./",
  "./index.html",
  "./offline.html",
  "./manifest.json",
  "./LICENSE.txt",
  "./favicon.ico",
  "./static/css/seclusa-base.css",
  "./static/css/app.css",
  "./static/css/pro.css",
  "./static/js/startup-boot.js",
  "./static/js/theme-boot.js",
  "./static/js/theme.js",
  "./static/js/store.js",
  "./static/js/config.js",
  "./static/js/geo.js",
  "./static/js/feeds.js",
  "./static/js/boards.js",
  "./static/js/paths.js",
  "./static/js/share.js",
  "./static/js/places.js",
  "./static/js/search.js",
  "./static/js/map.js",
  "./static/js/app.js",
  "./static/js/ui.js",
  "./static/icons/icon.svg",
  "./static/icons/icon-16.png",
  "./static/icons/icon-32.png",
  "./static/icons/icon-192.png",
  "./static/icons/icon-512.png",
  "./static/icons/icon-maskable-192.png",
  "./static/icons/icon-maskable-512.png",
  "./static/icons/apple-touch-icon.png",
];

function appScope() {
  return (self.registration && self.registration.scope) || new URL("./", self.location.href).href;
}

function inScope(url) {
  return url.origin === self.location.origin && url.href.startsWith(appScope());
}

function cacheable(url) {
  if (url.pathname.includes("/api/") || url.pathname.includes("/tiles/")) {
    return false;
  }
  return url.search === "" || /^\?v=[0-9][\d.]*$/.test(url.search);
}

async function cachedShell(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  try {
    const reqUrl = new URL(request.url);
    if (reqUrl.pathname.endsWith("/") || reqUrl.pathname.endsWith("/index.html")) {
      const shell = (await cache.match("./")) || (await cache.match("./index.html"));
      if (shell) return shell;
    }
  } catch {
    /* Fall through to offline page. */
  }
  const offline = await cache.match("./offline.html");
  if (offline) return offline;
  return cache.match("./");
}

const REQUIRED = [
  "./index.html",
  "./offline.html",
  "./static/css/seclusa-base.css",
  "./static/css/app.css",
  "./static/css/pro.css",
  "./static/js/startup-boot.js",
  "./static/js/theme-boot.js",
  "./static/js/theme.js",
  "./static/js/store.js",
  "./static/js/config.js",
  "./static/js/geo.js",
  "./static/js/feeds.js",
  "./static/js/boards.js",
  "./static/js/paths.js",
  "./static/js/share.js",
  "./static/js/places.js",
  "./static/js/search.js",
  "./static/js/map.js",
  "./static/js/app.js",
  "./static/js/ui.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await Promise.allSettled(
        PRECACHE.map((url) => cache.add(new Request(url, { cache: "reload" })))
      );
      for (const url of REQUIRED) {
        if (!(await cache.match(url))) {
          await caches.delete(CACHE);
          throw new Error("precache incomplete: " + url);
        }
      }
      await self.skipWaiting();
    })()
  );
});

// After "Clear all saved data" the page asks the worker to put the app shell back,
// so the next offline start still works.
self.addEventListener("message", (event) => {
  if (event.data !== "reprecache") return;
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await Promise.allSettled(PRECACHE.map((url) => cache.add(new Request(url, { cache: "reload" }))));
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (!inScope(url)) return;

  // Never intercept /api/ or /tiles/ with shell caching: API data must not be
  // replayed stale as live, and tiles are cached on disk by proxy/server.py.
  if (url.pathname.includes("/api/") || url.pathname.includes("/tiles/")) {
    return;
  }

  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (
        response &&
        response.status === 200 &&
        cacheable(url) &&
        (request.mode === "navigate" || response.type === "basic")
      ) {
        const copy = response.clone();
        await caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {});
        return response;
      }
      if (request.mode === "navigate") {
        const hit = await cachedShell(request);
        return hit || response;
      }
      return response;
    } catch (err) {
      if (request.mode === "navigate") return cachedShell(request);
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      return hit || Response.error();
    }
  })());
});
