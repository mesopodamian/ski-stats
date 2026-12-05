/* Parses Slopes (.slopes) files in the browser.
 * A .slopes file is a zip with Metadata.xml (session + every run/lift),
 * GPS.csv (filtered track) and RawGPS.csv (raw track).
 * GPS.csv columns: unix time, lat, lon, altitude m, course°, speed m/s, h-accuracy, v-accuracy.
 */
(function () {
  'use strict';

  // ---- Minimal zip reader (stored + deflate), using the native DecompressionStream ----
  async function unzip(buf) {
    const dv = new DataView(buf);
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not a zip file');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    const files = {};
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('bad zip directory');
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      const lNameLen = dv.getUint16(local + 26, true);
      const lExtraLen = dv.getUint16(local + 28, true);
      const data = new Uint8Array(buf, local + 30 + lNameLen + lExtraLen, csize);
      files[name] = { method, data };
    }
    return {
      names: Object.keys(files),
      async text(name) {
        const f = files[name];
        if (!f) return null;
        if (f.method === 0) return dec.decode(f.data);
        if (f.method !== 8) throw new Error('unsupported zip compression ' + f.method);
        const stream = new Blob([f.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return await new Response(stream).text();
      },
    };
  }

  // "2026-12-05 09:38:28 +0100" -> { ms, tz (minutes east of UTC) }
  function parseTime(s) {
    const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)$/.exec((s || '').trim());
    if (!m) return { ms: NaN, tz: 0 };
    const tz = (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9]);
    const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - tz * 60000;
    return { ms, tz };
  }

  const num = (el, k) => { const v = parseFloat(el.getAttribute(k)); return Number.isFinite(v) ? v : 0; };

  function parseGps(csv) {
    const lines = csv.split('\n');
    const t = [], lat = [], lon = [], alt = [], spd = [];
    for (const line of lines) {
      if (!line) continue;
      const c = line.split(',');
      if (c.length < 6) continue;
      const tt = parseFloat(c[0]);
      if (!Number.isFinite(tt)) continue; // header or junk
      t.push(tt * 1000); lat.push(+c[1]); lon.push(+c[2]); alt.push(+c[3]);
      spd.push(Math.max(0, +c[5] || 0));
    }
    return { t, lat, lon, alt, spd };
  }

  // Index of the first sample with time >= ms (binary search).
  function lowerBound(arr, ms) {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < ms) lo = mid + 1; else hi = mid; }
    return lo;
  }

  async function parseSlopes(buf, fileName) {
    const zip = await unzip(buf);
    const xml = await zip.text('Metadata.xml');
    if (!xml) throw new Error('Metadata.xml missing');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const a = doc.querySelector('Activity');
    if (!a) throw new Error('no <Activity> in Metadata.xml');

    const start = parseTime(a.getAttribute('start'));
    const end = parseTime(a.getAttribute('end'));
    const location = (a.getAttribute('locationName') || 'Unknown').trim();

    const gpsText = (await zip.text('GPS.csv')) || (await zip.text('RawGPS.csv')) || '';
    const gps = parseGps(gpsText);

    const actions = [];
    let runNo = 0, liftNo = 0;
    for (const el of doc.querySelectorAll('Action')) {
      const type = el.getAttribute('type');
      if (type !== 'Run' && type !== 'Lift') continue;
      const s = parseTime(el.getAttribute('start')).ms;
      const e = parseTime(el.getAttribute('end')).ms;
      const act = {
        type,
        no: type === 'Run' ? ++runNo : ++liftNo,
        start: s, end: e,
        duration: num(el, 'duration'),
        distance: num(el, 'distance'),
        vertical: num(el, 'vertical'),
        avgSpeed: num(el, 'avgSpeed'),
        topSpeed: num(el, 'topSpeed'),
        minAlt: num(el, 'minAlt'),
        maxAlt: num(el, 'maxAlt'),
        topLat: num(el, 'topSpeedLat'),
        topLon: num(el, 'topSpeedLong'),
        lift: el.getAttribute('trackIDs') || null,
        i0: lowerBound(gps.t, s),
        i1: Math.max(lowerBound(gps.t, s), lowerBound(gps.t, e + 1) - 1),
      };
      actions.push(act);
    }
    actions.sort((x, y) => x.start - y.start);

    const runs = actions.filter(x => x.type === 'Run');
    const lifts = actions.filter(x => x.type === 'Lift');
    const sum = (arr, k) => arr.reduce((s, x) => s + x[k], 0);

    // Resort centre from the track (fallback: metadata centre).
    let cLat = num(a, 'centerLat'), cLon = num(a, 'centerLong');
    if (gps.lat.length && !(cLat && cLon)) {
      cLat = gps.lat.reduce((s, v) => s + v, 0) / gps.lat.length;
      cLon = gps.lon.reduce((s, v) => s + v, 0) / gps.lon.length;
    }

    return {
      id: a.getAttribute('identifier') || fileName,
      file: fileName,
      start: start.ms,
      end: end.ms,
      tz: start.tz,
      location,
      locations: location.split(',').map(s => s.trim()).filter(Boolean),
      center: [cLat, cLon],
      peakAlt: num(a, 'peakAltitude'),
      recorded: num(a, 'duration'),
      actions, runs, lifts,
      runCount: runs.length,
      liftCount: lifts.length,
      vertical: sum(runs, 'vertical'),
      runDistance: sum(runs, 'distance'),
      runTime: sum(runs, 'duration'),
      liftTime: sum(lifts, 'duration'),
      liftVertical: sum(lifts, 'vertical'),
      topSpeed: runs.reduce((m, r) => Math.max(m, r.topSpeed), 0),
      gps,
    };
  }

  window.SlopesParser = { parseSlopes };
})();
