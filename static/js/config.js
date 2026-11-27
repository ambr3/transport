/*
 * Seclusa Transport — runtime configuration (no secrets).
 *
 * Local runs on 127.0.0.1 / localhost talk exclusively to the local Python
 * proxy (`proxy/server.py`).
 *
 * When hosted statically on GitHub Pages, the app switches to remote mode:
 *   - Prompts for the shared family passphrase before loading map tiles or feeds
 *   - Fetches UK planes and GB trains through your passphrase-gated Cloudflare Worker
 *   - Fetches OpenStreetMap tiles directly and UK buses from bustimes.org
 *
 * After deploying worker/worker.js on Cloudflare, set `workerUrl` below to
 * your Worker URL (no trailing slash) — e.g.:
 *   workerUrl: "https://seclusa-transport-proxy.your-subdomain.workers.dev"
 *
 * Never put the passphrase or any API key in this file.
 */
(function (root) {
  "use strict";

  var CONFIG = {
    workerUrl: "https://seclusa-transport-proxy.ambr3.workers.dev",
    remoteTileUrl: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    remoteBusUrl: "https://bustimes.org/vehicles.json",
    remoteBusMinZoom: 10,
    planeCacheTtlMs: 45000,
    trainCacheTtlMs: 25000,
    busCacheTtlMs: 15000,
    maxVehiclesInView: 600,
    forceRemote: false
  };

  function isLoopbackHost(hostname) {
    var h = String(hostname || "").toLowerCase().trim();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  }

  function normalizeWorkerUrl(raw) {
    if (typeof raw !== "string") return "";
    var trimmed = raw.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    if (!/^https:\/\/[^/\s]+(?:\/.*)?$/i.test(trimmed)) return "";
    return trimmed;
  }

  function detectRuntimeMode(hostname, config) {
    var cfg = config || CONFIG;
    if (cfg && cfg.forceRemote === true) return "remote";
    if (isLoopbackHost(hostname)) return "local";
    return "remote";
  }

  root.TRANSPORT_CONFIG = CONFIG;
  root.TransportConfig = {
    isLoopbackHost: isLoopbackHost,
    normalizeWorkerUrl: normalizeWorkerUrl,
    detectRuntimeMode: detectRuntimeMode
  };
})(window);
