/*
 * Pure client-side feed normalizers and viewport filters for GitHub Pages mode.
 *
 * Mirrors proxy/providers/adsb.py and proxy/providers/railinfo.py so markers,
 * vehicle cards, and search behave identically locally and on GitHub Pages, plus
 * adds a parser for the bustimes.org bus positions the Worker passes on.
 *
 * Zero DOM dependencies so `node --test` can exercise every parser directly.
 */
(function (root) {
  "use strict";

  var ADSB_SOURCE_NAME = "adsb.lol (ODbL 1.0)";
  var RAILINFO_SOURCE_NAME = "railinfo.uk (Network Rail & National Rail Darwin)";
  var BUSTIMES_SOURCE_NAME = "bustimes.org (DfT BODS, OGL v3.0)";
  var DEFAULT_MAX_STALE_BUS_SEC = 15 * 60;

  function finiteNum(val) {
    if (typeof val !== "number" || !Number.isFinite(val)) return null;
    return val;
  }

  function roundTo(val, places) {
    var factor = Math.pow(10, places);
    return Math.round(val * factor) / factor;
  }

  function inBbox(lat, lon, bbox) {
    if (!bbox) return true;
    if (lat < bbox.south || lat > bbox.north) return false;
    if (bbox.west <= bbox.east) {
      return lon >= bbox.west && lon <= bbox.east;
    }
    return lon >= bbox.west || lon <= bbox.east;
  }

  function filterAndCapVehicles(vehicles, bbox, maxCount, pinId) {
    var list = Array.isArray(vehicles) ? vehicles : [];
    var cap = typeof maxCount === "number" && maxCount > 0 ? maxCount : 600;
    var matched = [];
    for (var i = 0; i < list.length; i++) {
      var v = list[i];
      if (!v || typeof v.lat !== "number" || typeof v.lon !== "number") continue;
      if (inBbox(v.lat, v.lon, bbox)) {
        matched.push(v);
      }
    }
    var totalInBbox = matched.length;
    var truncated = totalInBbox > cap;
    var sampled = truncated ? sampleAcrossModes(matched, cap) : matched.slice();
    if (pinId) {
      var kept = false;
      for (var p = 0; p < sampled.length; p++) {
        if (sampled[p] && sampled[p].id === pinId) {
          kept = true;
          break;
        }
      }
      if (!kept) {
        for (var q = 0; q < matched.length; q++) {
          if (matched[q] && matched[q].id === pinId) {
            sampled.push(matched[q]);
            break;
          }
        }
      }
    }
    return {
      vehicles: sampled,
      totalInBbox: totalInBbox,
      truncated: truncated
    };
  }

  function sampleAcrossModes(list, cap) {
    var buckets = { plane: [], train: [], bus: [], other: [] };
    for (var i = 0; i < list.length; i++) {
      var v = list[i];
      var key = v && (v.type === "plane" || v.type === "train" || v.type === "bus") ? v.type : "other";
      buckets[key].push(v);
    }
    var order = ["plane", "train", "bus", "other"];
    var idx = { plane: 0, train: 0, bus: 0, other: 0 };
    var out = [];
    while (out.length < cap) {
      var added = false;
      for (var k = 0; k < order.length; k++) {
        var name = order[k];
        if (idx[name] < buckets[name].length) {
          out.push(buckets[name][idx[name]]);
          idx[name] += 1;
          added = true;
          if (out.length >= cap) break;
        }
      }
      if (!added) break;
    }
    return out;
  }

  // ------------------------------------------------------------------ planes

  function parseReadsbPayload(payload, opts) {
    if (!payload || typeof payload !== "object") return [];
    var o = opts || {};
    var sourceName = o.sourceName || ADSB_SOURCE_NAME;
    var nowMs = typeof o.nowMs === "number" ? o.nowMs : Date.now();

    var rawNow = finiteNum(payload.now);
    var snapMs = nowMs;
    if (rawNow !== null && rawNow > 1000000000) {
      snapMs = rawNow > 1e12 ? rawNow : rawNow * 1000;
    }
    var iso = new Date(snapMs).toISOString().replace(/\.\d{3}Z$/, "Z");

    var rawList = Array.isArray(payload.ac)
      ? payload.ac
      : (Array.isArray(payload.aircraft) ? payload.aircraft : []);

    var vehicles = [];
    var seen = Object.create(null);

    for (var i = 0; i < rawList.length; i++) {
      var item = rawList[i];
      if (!item || typeof item !== "object") continue;

      var lat = finiteNum(item.lat);
      var lon = finiteNum(item.lon);
      if (lat === null || lon === null) continue;
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;

      var hexCode = String(item.hex || "").trim().toLowerCase();
      if (!hexCode) continue;
      var vid = "plane-" + hexCode;
      if (seen[vid]) continue;
      seen[vid] = true;

      var callsign = String(item.flight || "").trim();
      var reg = String(item.r || "").trim();
      var acType = String(item.t || "").trim();
      var acDesc = String(item.desc || "").trim();
      var squawk = String(item.squawk || "").trim();

      var altDisplay = null;
      if (typeof item.alt_baro === "string" && item.alt_baro.trim().toLowerCase() === "ground") {
        altDisplay = "ground";
      } else {
        var altNum = finiteNum(item.alt_baro);
        if (altNum === null) altNum = finiteNum(item.alt_geom);
        if (altNum !== null) altDisplay = Math.round(altNum);
      }

      var gs = finiteNum(item.gs);
      var speedKt = gs !== null ? Math.round(gs) : null;

      var track = finiteNum(item.track);
      if (track === null) track = finiteNum(item.true_heading);
      if (track === null) track = finiteNum(item.mag_heading);
      var heading = track !== null ? roundTo(((track % 360) + 360) % 360, 1) : null;

      var vrateNum = finiteNum(item.baro_rate);
      if (vrateNum === null) vrateNum = finiteNum(item.geom_rate);
      var vrate = vrateNum !== null ? Math.round(vrateNum) : null;

      var label = callsign || reg || hexCode.toUpperCase();
      var title = callsign || reg || ("ICAO " + hexCode.toUpperCase());

      var subParts = [];
      if (acDesc) subParts.push(acDesc);
      else if (acType) subParts.push(acType);
      if (reg && reg !== title) subParts.push(reg);
      if (altDisplay === "ground") subParts.push("On ground");
      else if (typeof altDisplay === "number") subParts.push(altDisplay.toLocaleString("en-GB") + " ft");

      vehicles.push({
        id: vid,
        type: "plane",
        label: label.slice(0, 9),
        title: title,
        subtitle: subParts.join(" · "),
        lat: roundTo(lat, 5),
        lon: roundTo(lon, 5),
        heading: heading,
        speed: speedKt,
        speedUnit: "kt",
        positionType: "adsb",
        positionNote: "",
        isStandIn: false,
        source: sourceName,
        updatedAt: iso,
        fields: {
          callsign: callsign || null,
          registration: reg || null,
          hex: hexCode,
          aircraftType: acDesc || acType || null,
          altitudeFt: altDisplay,
          groundSpeedKt: speedKt,
          headingDeg: heading,
          verticalRateFpm: vrate,
          squawk: squawk || null
        }
      });
    }

    return vehicles;
  }

  // ------------------------------------------------------------------ trains

  function formatDepTime(raw) {
    if (!raw) return "";
    var s = String(raw).trim();
    if (/^\d{4}$/.test(s)) return s.slice(0, 2) + ":" + s.slice(2);
    return s;
  }

  function formatRailStatus(status, delayMin) {
    var delayVal = finiteNum(delayMin);
    if (delayVal !== null) delayVal = Math.round(delayVal);
    var st = String(status || "").trim().toLowerCase();
    if (st === "cancelled") {
      return { text: "Cancelled", delay: delayVal !== null ? delayVal : 99 };
    }
    if (delayVal !== null) {
      if (delayVal > 0) return { text: delayVal + " min late", delay: delayVal };
      if (delayVal < 0) return { text: Math.abs(delayVal) + " min early", delay: 0 };
      return { text: "On time", delay: 0 };
    }
    if (st === "on_time" || st === "ontime" || st === "early") {
      return { text: "On time", delay: 0 };
    }
    if (st) {
      var clean = st.replace(/_/g, " ");
      return { text: clean.charAt(0).toUpperCase() + clean.slice(1), delay: delayVal };
    }
    return { text: "Running", delay: delayVal };
  }

  function formatRailPoint(point, isNext) {
    if (!point || typeof point !== "object") return null;
    var name = String(point.name || "").trim();
    if (!name) return null;
    var crs = String(point.crs || "").trim();
    var t = String((isNext ? point.est : point.time) || "").trim();
    var suffix = [];
    if (crs) suffix.push(crs);
    if (t) suffix.push(isNext ? "est " + t : t);
    return suffix.length ? name + " (" + suffix.join(", ") + ")" : name;
  }

  function parseRailinfoPayload(payload, opts) {
    if (!payload || typeof payload !== "object") return [];
    var o = opts || {};
    var sourceName = o.sourceName || RAILINFO_SOURCE_NAME;
    var nowMs = typeof o.nowMs === "number" ? o.nowMs : Date.now();
    var generatedAt =
      (typeof payload.generated_at === "string" && payload.generated_at) ||
      new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");

    var rawTrains = Array.isArray(payload.trains) ? payload.trains : [];
    var vehicles = [];
    var seen = Object.create(null);

    for (var i = 0; i < rawTrains.length; i++) {
      var item = rawTrains[i];
      if (!item || typeof item !== "object") continue;

      var lat = finiteNum(item.lat);
      var lon = finiteNum(item.lon);
      if (lat === null || lon === null) continue;
      if (lat < 49.0 || lat > 61.5 || lon < -9.0 || lon > 2.5) continue;

      var rawId = String(item.id || "").trim();
      if (!rawId) continue;
      var vid = "train-" + rawId;
      if (seen[vid]) continue;
      seen[vid] = true;

      var origin = String(item.origin || "").trim();
      var destination = String(item.destination || "").trim();
      var operator = String(item.operator || "").trim();
      var linkCrs = String(item.link_crs || "").trim();
      var linkDep = formatDepTime(item.link_dep);

      var statusInfo = formatRailStatus(item.status, item.delay_min);
      var lastPt = formatRailPoint(item.last, false);
      var nextPt = formatRailPoint(item.next, true);

      var shortLabel;
      if (linkDep && linkCrs) shortLabel = linkDep.replace(":", "") + " " + linkCrs;
      else if (linkCrs) shortLabel = linkCrs;
      else shortLabel = rawId.slice(-4);

      var title;
      if (origin && destination) title = origin + " → " + destination;
      else if (destination) title = "Train to " + destination;
      else title = "Train " + shortLabel;

      var subParts = [];
      if (operator) subParts.push(operator);
      if (linkDep) subParts.push("dep " + linkDep);
      if (statusInfo.text) subParts.push(statusInfo.text);

      vehicles.push({
        id: vid,
        type: "train",
        label: shortLabel.slice(0, 10),
        title: title,
        subtitle: subParts.join(" · "),
        lat: roundTo(lat, 5),
        lon: roundTo(lon, 5),
        heading: null,
        speed: null,
        speedUnit: "mph",
        positionType: "estimate",
        positionNote: "Estimated between last timing report and next forecast — not GPS",
        isStandIn: false,
        source: sourceName,
        updatedAt: generatedAt,
        fields: {
          service: (origin || destination)
            ? ((linkDep ? linkDep + " " : "") + origin + " → " + destination).trim()
            : shortLabel,
          origin: origin || null,
          destination: destination || null,
          operator: operator || null,
          status: statusInfo.text,
          delayMinutes: statusInfo.delay,
          lastTimingPoint: lastPt,
          nextTimingPoint: nextPt,
          serviceId: rawId
        }
      });
    }

    return vehicles;
  }

  // --------------------------------------------------- buses (bustimes.org)

  function formatBusDelay(delaySec) {
    var sec = finiteNum(delaySec);
    if (sec === null) return { text: null, minutes: null };
    // Ignore extreme pre-departure or invalid offsets (> 2 hours).
    if (Math.abs(sec) > 7200) return { text: null, minutes: null };
    var mins = Math.round(sec / 60);
    if (mins > 0) return { text: mins + " min late", minutes: mins };
    if (mins < 0) return { text: Math.abs(mins) + " min early", minutes: 0 };
    return { text: "On time", minutes: 0 };
  }

  function parseBustimesPayload(payload, opts) {
    if (!Array.isArray(payload)) return [];
    var o = opts || {};
    var sourceName = o.sourceName || BUSTIMES_SOURCE_NAME;
    var nowMs = typeof o.nowMs === "number" ? o.nowMs : Date.now();
    var maxAgeMs =
      (typeof o.maxAgeSeconds === "number" ? o.maxAgeSeconds : DEFAULT_MAX_STALE_BUS_SEC) * 1000;

    var vehicles = [];
    var seen = Object.create(null);

    for (var i = 0; i < payload.length; i++) {
      var item = payload[i];
      if (!item || typeof item !== "object") continue;

      var coords = item.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      var lon = finiteNum(coords[0]);
      var lat = finiteNum(coords[1]);
      if (lat === null || lon === null) continue;
      if (lat < 49.0 || lat > 61.5 || lon < -9.0 || lon > 2.5) continue;

      var dtRaw = typeof item.datetime === "string" ? item.datetime : "";
      if (dtRaw && maxAgeMs > 0) {
        var dtMs = Date.parse(dtRaw);
        if (Number.isFinite(dtMs) && nowMs - dtMs > maxAgeMs) {
          continue;
        }
      }

      var rawId = item.id != null ? String(item.id) : (lat.toFixed(4) + "-" + lon.toFixed(4));
      var vid = "bus-bt-" + rawId;
      if (seen[vid]) continue;
      seen[vid] = true;

      var svc = item.service && typeof item.service === "object" ? item.service : {};
      var veh = item.vehicle && typeof item.vehicle === "object" ? item.vehicle : {};
      var line = String(svc.line_name || "Bus").trim() || "Bus";
      var destination = String(item.destination || "").trim();
      var vehicleName = String(veh.name || veh.reg || veh.fleet_number || "").trim();

      var headingNum = finiteNum(item.heading);
      var heading = headingNum !== null ? roundTo(((headingNum % 360) + 360) % 360, 1) : null;
      var delayInfo = formatBusDelay(item.delay);

      var title = destination ? "Bus " + line + " → " + destination : "Bus " + line;
      var subParts = [];
      if (vehicleName) subParts.push(vehicleName);
      if (delayInfo.text) subParts.push(delayInfo.text);

      vehicles.push({
        id: vid,
        type: "bus",
        label: line.slice(0, 6),
        title: title,
        subtitle: subParts.join(" · "),
        lat: roundTo(lat, 5),
        lon: roundTo(lon, 5),
        heading: heading,
        speed: null,
        speedUnit: "mph",
        positionType: "gps",
        positionNote: "",
        isStandIn: false,
        source: sourceName,
        updatedAt: dtRaw || new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
        fields: {
          route: line,
          status: delayInfo.text,
          delayMinutes: delayInfo.minutes,
          destination: destination || null,
          origin: null,
          nextStop: null,
          tripId: item.trip_id != null && /^[0-9]{1,12}$/.test(String(item.trip_id)) ? String(item.trip_id) : null,
          journeyDate: /^\d{4}-\d{2}-\d{2}$/.test(String(item.date || "")) ? String(item.date) : null,
          operator: vehicleName || null,
          direction: null,
          vehicleRef: veh.reg || (item.journey_id != null ? String(item.journey_id) : null),
          headingDeg: heading
        }
      });
    }

    return vehicles;
  }

  root.TransportFeeds = {
    ADSB_SOURCE_NAME: ADSB_SOURCE_NAME,
    RAILINFO_SOURCE_NAME: RAILINFO_SOURCE_NAME,
    BUSTIMES_SOURCE_NAME: BUSTIMES_SOURCE_NAME,
    inBbox: inBbox,
    filterAndCapVehicles: filterAndCapVehicles,
    parseReadsbPayload: parseReadsbPayload,
    parseRailinfoPayload: parseRailinfoPayload,
    parseBustimesPayload: parseBustimesPayload
  };
})(window);
