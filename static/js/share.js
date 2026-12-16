/*
 * Share links: a vehicle, place or path encoded in the URL #hash.
 * The hash never leaves the device (browsers do not send it to servers) and
 * holds only a type, an id and a map position. No personal data.
 *
 *   #v=<kind>,<id>,<lat>,<lon>,<zoom>      kind: plane | bus | train | place | path
 */
(function (root) {
  "use strict";

  var KINDS = { plane: true, bus: true, train: true, place: true, path: true };
  var MAX_ID = 120;

  function round(n, places) {
    var f = Math.pow(10, places);
    return Math.round(n * f) / f;
  }

  /** Build a share URL. `base` is the page URL without a hash. */
  function build(target, zoom, base) {
    if (!target || !KINDS[target.kind] || target.id === undefined || target.id === null) return null;
    if (!isFinite(target.lat) || !isFinite(target.lon)) return null;
    var parts = [
      target.kind,
      encodeURIComponent(String(target.id)),
      round(target.lat, 5),
      round(target.lon, 5),
      round(isFinite(zoom) ? zoom : 14, 1)
    ];
    return String(base || "").split("#")[0] + "#v=" + parts.join(",");
  }

  /** Parse and validate a location hash. Returns null for anything unexpected. */
  function parse(hash) {
    if (typeof hash !== "string") return null;
    var m = /^#v=([^&]*)$/.exec(hash);
    if (!m) return null;
    var parts = m[1].split(",");
    if (parts.length !== 5) return null;
    var kind = parts[0];
    if (!Object.prototype.hasOwnProperty.call(KINDS, kind)) return null;
    var id;
    try {
      id = decodeURIComponent(parts[1]);
    } catch (err) {
      return null;
    }
    if (!id || id.length > MAX_ID) return null;
    var num = function (t) { return /^-?\d+(\.\d+)?$/.test(String(t)) ? Number(t) : NaN; };
    var lat = num(parts[2]);
    var lon = num(parts[3]);
    var zoom = num(parts[4]);
    if (!isFinite(lat) || !isFinite(lon) || !isFinite(zoom)) return null;
    if (lat < -85 || lat > 85 || lon < -180 || lon > 180) return null;
    zoom = Math.max(3, Math.min(18, zoom));
    return { kind: kind, id: id, lat: lat, lon: lon, zoom: zoom };
  }

  root.TransportShare = { build: build, parse: parse, KINDS: KINDS };
})(typeof window !== "undefined" ? window : globalThis);
