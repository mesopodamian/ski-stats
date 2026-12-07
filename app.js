/* Ski stats app: overview of all Slopes sessions + per-day detail. */
(function () {
  'use strict';

  const state = {
    sessions: new Map(),   // id -> session
    duplicates: [],        // file names skipped: the same day twice in one pick (the fuller copy is used)
    errors: [],
    season: 'all',
    dayMetric: 'runs',
    source: '',
  };
  let cleanups = [];

  // ---------- formatting ----------
  const KMH = 3.6;
  const nf0 = new Intl.NumberFormat('en', { maximumFractionDigits: 0 });
  const nf1 = new Intl.NumberFormat('en', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  const fmtM = m => nf0.format(m) + ' m';
  const fmtKm = m => nf1.format(m / 1000) + ' km';
  const fmtKmh = ms => nf1.format(ms * KMH) + ' km/h';
  const fmtDur = s => {
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    if (h) return `${h} h ${String(m).padStart(2, '0')} min`;
    if (m) return `${m}:${String(sec).padStart(2, '0')} min`;
    return `${sec} s`;
  };
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const local = (ms, tz) => new Date(ms + tz * 60000); // read with getUTC*
  const fmtDate = (ms, tz, withYear = true) => {
    const d = local(ms, tz);
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${withYear ? ' ' + d.getUTCFullYear() : ''}`;
  };
  const fmtDateLong = (ms, tz) => { const d = local(ms, tz); return `${WD[d.getUTCDay()]}, ${fmtDate(ms, tz)}`; };
  const fmtTime = (ms, tz) => { const d = local(ms, tz); return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function seasonOf(s) {
    const d = local(s.start, s.tz);
    const y = d.getUTCFullYear(), m = d.getUTCMonth();
    const a = m >= 6 ? y : y - 1;
    return `${a}/${String((a + 1) % 100).padStart(2, '0')}`;
  }

  const sorted = () => [...state.sessions.values()].sort((a, b) => a.start - b.start);
  // A day recorded today, by the date where it was recorded and the date on this device.
  function isToday(s) {
    const d = local(s.start, s.tz), now = new Date();
    return d.getUTCFullYear() === now.getFullYear() && d.getUTCMonth() === now.getMonth() && d.getUTCDate() === now.getDate();
  }
  // state.season: 'all', 'today' or a season like '2025/26'.
  const inFilter = s => state.season === 'all' || (state.season === 'today' ? isToday(s) : seasonOf(s) === state.season);
  const filtered = () => sorted().filter(inFilter);

  // ---------- loading ----------
  // Every pick or drop is kept as a source, so Reload can read it again. `live` lists the
  // source's files as they are now; `files` is the last list it gave, used when it can't be
  // listed again. Folders opened as handles (Chromium) also pick up files added since.
  const sources = [];
  let busy = false;
  let useHandles = true;
  const isSlopes = f => /\.slopes$/i.test(f.name);
  const dayCount = () => `${state.sessions.size} ski day${state.sessions.size === 1 ? '' : 's'} loaded`;

  // Parse files in parallel. Results keep the files' order; unreadable files go to `errors`.
  async function parseFiles(files, errors) {
    const out = await Promise.all(files.map(async f => {
      try {
        return await SlopesParser.parseSlopes(await f.arrayBuffer(), f.name);
      } catch (e) {
        console.error(f.name, e);
        errors.push(e.name === 'NotReadableError'
          ? `${f.name}: changed or moved since it was added, add it again to read it`
          : `${f.name}: ${e.message}`);
        return null;
      }
    }));
    return out.filter(Boolean);
  }

  // Two copies of one day in the same pick (say, exported twice into a folder): keep the fuller one.
  const fuller = (a, b) => (b.end > a.end || (b.end === a.end && b.gps.t.length > a.gps.t.length) ? b : a);
  const sameData = (a, b) => a.end === b.end && a.gps.t.length === b.gps.t.length
    && a.actions.length === b.actions.length && a.location === b.location;

  // Merge one pick into `target`. A day that an earlier pick already loaded is replaced, since
  // the later pick is the newer export (on iPhone, re-adding a file is the only way to update it).
  function mergePick(target, sessions) {
    const pick = new Map();
    for (const s of sessions) {
      const had = pick.get(s.id);
      if (had) target.duplicates.push(fuller(had, s) === s ? had.file : s.file);
      pick.set(s.id, had ? fuller(had, s) : s);
    }
    let added = 0, updated = 0;
    for (const [id, s] of pick) {
      const old = target.sessions.get(id);
      if (!old) added++; else if (!sameData(old, s)) updated++;
      target.sessions.set(id, s);
    }
    return { added, updated };
  }

  async function sourceFiles(src) {
    try { src.files = (await src.live()).filter(isSlopes); }
    catch (e) { console.warn('Could not list source again, using the files read before', e); }
    return src.files;
  }

  function setBusy(text) {
    busy = !!text;
    if (text) document.getElementById('source-label').textContent = text;
    document.getElementById('reload-btn').disabled = busy;
  }

  async function addSource(live) {
    if (busy) return;
    setBusy('Reading…');
    const src = { live, files: [] };
    const files = await sourceFiles(src);
    if (!files.length) {
      state.errors.push('No .slopes files in what you picked.');
      setBusy(null); render();
      return;
    }
    sources.push(src);
    const before = state.sessions.size;
    const { added, updated } = mergePick(state, await parseFiles(files, state.errors));
    const diff = [before && added && `+${added}`, updated && `${updated} updated`].filter(Boolean).join(', ');
    state.source = dayCount() + (diff ? ` (${diff})` : '');
    setBusy(null); render();
  }

  // Read every source again from scratch. The old data stays on screen until the new read is done.
  async function reloadAll() {
    if (busy || !sources.length) return;
    setBusy('Reloading…');
    const next = { sessions: new Map(), duplicates: [], errors: [] };
    const lists = await Promise.all(sources.map(sourceFiles));
    const parsed = await Promise.all(lists.map(files => parseFiles(files, next.errors)));
    for (const sessions of parsed) mergePick(next, sessions); // in pick order: later picks win
    const added = [...next.sessions.keys()].filter(id => !state.sessions.has(id)).length;
    const removed = [...state.sessions.keys()].filter(id => !next.sessions.has(id)).length;
    const updated = [...next.sessions].filter(([id, n]) => state.sessions.has(id) && !sameData(state.sessions.get(id), n)).length;
    Object.assign(state, next);
    const diff = [added && `+${added}`, removed && `−${removed}`, updated && `${updated} updated`].filter(Boolean).join(', ');
    state.source = `${dayCount()} · reloaded${diff ? ` (${diff})` : ''}`;
    setBusy(null); render();
  }

  function clearAll() {
    if (busy) return;
    sources.length = 0;
    state.sessions.clear(); state.duplicates = []; state.errors = []; state.source = ''; state.season = 'all';
    if (location.hash && location.hash !== '#/') location.hash = '#/'; else render();
  }

  // File System Access handles (Chromium): read fresh from disk on every call.
  async function filesFromHandle(h) {
    if (h.kind === 'file') return isSlopes(h) ? [await h.getFile()] : [];
    const out = [];
    for await (const child of h.values()) out.push(...await filesFromHandle(child));
    return out;
  }

  // Older drag-and-drop entries (Safari, Firefox): folders are walked recursively.
  async function filesFromEntry(entry) {
    if (entry.isFile) return isSlopes(entry) ? [await new Promise((res, rej) => entry.file(res, rej))] : [];
    if (!entry.isDirectory) return [];
    const out = [];
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const e of batch) out.push(...await filesFromEntry(e));
    }
    return out;
  }

  // Must run synchronously inside the drop event: the browser forgets the items afterwards.
  function dropSource(dt) {
    const items = [...(dt.items || [])].filter(i => i.kind === 'file');
    const handles = Promise.all(items.map(i => (i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : null)));
    const entries = items.map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    const files = [...dt.files];
    return async () => {
      const hs = (await handles).filter(Boolean);
      if (hs.length) return (await Promise.all(hs.map(filesFromHandle))).flat();
      if (entries.length) return (await Promise.all(entries.map(filesFromEntry))).flat();
      return files;
    };
  }

  // ---------- aggregates ----------
  function totals(list) {
    const t = { days: list.length, runs: 0, lifts: 0, vertical: 0, distance: 0, runTime: 0, liftTime: 0, top: null, peak: null, resorts: new Set() };
    for (const s of list) {
      t.runs += s.runCount; t.lifts += s.liftCount; t.vertical += s.vertical; t.distance += s.runDistance;
      t.runTime += s.runTime; t.liftTime += s.liftTime;
      s.locations.forEach(l => t.resorts.add(l));
      for (const r of s.runs) if (!t.top || r.topSpeed > t.top.run.topSpeed) t.top = { run: r, s };
      if (!t.peak || s.peakAlt > t.peak.s.peakAlt) t.peak = { s };
    }
    return t;
  }

  function records(list) {
    const best = (score) => {
      let b = null;
      for (const s of list) for (const r of s.runs) { const v = score(r); if (!b || v > b.v) b = { v, r, s }; }
      return b;
    };
    const bestDay = (score) => {
      let b = null;
      for (const s of list) { const v = score(s); if (!b || v > b.v) b = { v, s }; }
      return b;
    };
    const span = s => s.actions.length ? (s.actions[s.actions.length - 1].end - s.actions[0].start) / 1000 : 0;
    const runRef = b => `${fmtDate(b.s.start, b.s.tz)} · ${esc(b.s.location)} · run ${b.r.no}`;
    const dayRef = b => `${fmtDate(b.s.start, b.s.tz)} · ${esc(b.s.location)}`;
    const out = [];
    let b;
    if ((b = best(r => r.topSpeed))) out.push({ label: 'Fastest run', value: fmtKmh(b.v), ref: runRef(b), s: b.s, run: b.r.no });
    if ((b = best(r => r.distance))) out.push({ label: 'Longest run', value: fmtKm(b.v), ref: runRef(b), s: b.s, run: b.r.no });
    if ((b = best(r => r.vertical))) out.push({ label: 'Biggest drop in one run', value: fmtM(b.v), ref: runRef(b), s: b.s, run: b.r.no });
    if ((b = best(r => r.avgSpeed))) out.push({ label: 'Fastest average speed', value: fmtKmh(b.v), ref: runRef(b), s: b.s, run: b.r.no });
    if ((b = bestDay(s => s.runCount))) out.push({ label: 'Most runs in a day', value: nf0.format(b.v), ref: dayRef(b), s: b.s });
    if ((b = bestDay(s => s.vertical))) out.push({ label: 'Most vertical in a day', value: fmtM(b.v), ref: dayRef(b), s: b.s });
    if ((b = bestDay(span))) out.push({ label: 'Longest day', value: fmtDur(b.v), ref: dayRef(b), s: b.s });
    if ((b = bestDay(s => s.peakAlt))) out.push({ label: 'Highest point', value: fmtM(b.v), ref: dayRef(b), s: b.s });
    return out;
  }

  // ---------- shared UI bits ----------
  function tile(label, value, sub) {
    return `<div class="tile"><div class="tile-label">${label}</div><div class="tile-value">${value}</div>${sub ? `<div class="tile-sub">${sub}</div>` : ''}</div>`;
  }

  function seg(id, options, current) {
    return `<div class="seg" id="${id}" role="radiogroup">${options.map(([v, l]) =>
      `<button type="button" role="radio" aria-checked="${v === current}" data-v="${esc(v)}">${esc(l)}</button>`).join('')}</div>`;
  }

  function bindSeg(id, onPick) {
    const root = document.getElementById(id);
    if (!root) return;
    root.addEventListener('click', e => {
      const b = e.target.closest('button[data-v]');
      if (b) onPick(b.dataset.v);
    });
  }

  function renderSeasonFilter() {
    const seasons = [...new Set(sorted().map(seasonOf))];
    const today = sorted().some(isToday);
    const opts = [['all', 'All seasons'], ...(today ? [['today', 'Today']] : []), ...seasons.map(s => [s, s])];
    if (!opts.some(([v]) => v === state.season)) state.season = 'all';
    const el = document.getElementById('season-filter');
    el.outerHTML = seg('season-filter', opts, state.season);
    document.getElementById('season-filter').hidden = seasons.length < 2 && !today;
    bindSeg('season-filter', v => { state.season = v; if (location.hash.startsWith('#/day/')) location.hash = '#/'; else render(); });
  }

  function baseMap(elId) {
    const map = L.map(elId, { scrollWheelZoom: false, zoomControl: true });
    const osm = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);
    const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      maxZoom: 17, attribution: '&copy; OpenStreetMap contributors, SRTM | &copy; OpenTopoMap',
    });
    const pistes = L.tileLayer('https://tiles.opensnowmap.org/pistes/{z}/{x}/{y}.png', {
      maxZoom: 18, attribution: 'Pistes &copy; OpenSnowMap',
    });
    L.control.layers({ 'Street map': osm, 'Topographic': topo }, { 'Piste map (OpenSnowMap)': pistes }, { collapsed: true }).addTo(map);
    map.on('click', () => map.scrollWheelZoom.enable());
    cleanups.push(() => map.remove());
    return map;
  }

  function trackLatLngs(s, a, step = 1) {
    const g = s.gps, out = [];
    for (let i = a.i0; i <= a.i1; i += step) out.push([g.lat[i], g.lon[i]]);
    if (a.i1 >= a.i0 && (a.i1 - a.i0) % step) out.push([g.lat[a.i1], g.lon[a.i1]]);
    return out;
  }

  // ---------- how to export from Slopes ----------
  function helpHtml() {
    return `<section class="card help" id="help">
      <h2>How to get your logs out of Slopes</h2>
      <p class="sub">Slopes exports one recorded day at a time. Repeat this for each day you want to see.</p>
      <div class="help-cols">
        <div>
          <h3>iPhone</h3>
          <ol>
            <li>In Slopes, open the <b>Logbook</b> and tap the day.</li>
            <li>Under the date and location, tap <b>•••</b> (next to Replay, Compare and AR).</li>
            <li>Tap <b>Export As</b> and choose <b>Slopes File</b>.</li>
            <li>Save it with <b>Save to Files</b> (for example to iCloud Drive), or AirDrop it to your Mac.</li>
          </ol>
        </div>
        <div>
          <h3>Android</h3>
          <ol>
            <li>In Slopes, open the <b>Logbook</b> and tap the day.</li>
            <li>Tap <b>⋮</b> in the top right corner, then <b>Export As</b>.</li>
            <li>Choose <b>Slopes File</b>.</li>
            <li>Save or share it, for example to Downloads or Google Drive.</li>
          </ol>
        </div>
      </div>
      <p class="muted small">Keep the files in one folder to add them all at once with <b>Add folder</b>, or by dropping the folder.
        On a phone, open this page and tap <b>Choose files</b>, or <b>Choose folder</b> on iPhone with iOS 18.4 or later.
        The app only reads <b>Slopes File</b> exports, not GPX or KMZ.</p>
    </section>`;
  }

  // ---------- overview ----------
  function renderOverview() {
    const list = filtered();
    const view = document.getElementById('view');
    if (!state.sessions.size) {
      view.innerHTML = `<section class="card empty dropzone">
        <h2>Add your Slopes logs</h2>
        <p class="muted">Drop <code>.slopes</code> files or a whole folder here, or pick them below.<br>They are read only in this browser tab: nothing is uploaded or saved.</p>
        <div class="empty-actions">
          <label class="btn primary">Choose files<input type="file" multiple hidden data-pick></label>
          <label class="btn">Choose folder<input type="file" webkitdirectory multiple hidden data-pick></label>
        </div>
        ${state.errors.length ? `<p class="muted small">${state.errors.map(esc).join('<br>')}</p>` : ''}
      </section>
      ${helpHtml()}`;
      view.querySelectorAll('input[data-pick]').forEach(bindPicker);
      return;
    }
    const t = totals(list);
    const recs = records(list);

    // groups by the day's set of resorts
    const groups = new Map();
    for (const s of list) {
      const key = [...s.locations].sort((a, b) => a.localeCompare(b)).join(', ');
      const g = groups.get(key) || { name: key, days: 0, runs: 0, vertical: 0, distance: 0, top: 0, last: null };
      g.days++; g.runs += s.runCount; g.vertical += s.vertical; g.distance += s.runDistance;
      g.top = Math.max(g.top, s.topSpeed);
      if (!g.last || s.start > g.last.start) g.last = s;
      groups.set(key, g);
    }
    const groupRows = [...groups.values()].sort((a, b) => b.days - a.days || b.runs - a.runs);

    const notes = [];
    if (state.duplicates.length) notes.push(`Skipped ${state.duplicates.length} duplicate file${state.duplicates.length > 1 ? 's' : ''} (a day added twice at once, the more complete copy is used): ${state.duplicates.map(esc).join(', ')}`);
    if (state.errors.length) notes.push(`Could not read: ${state.errors.map(esc).join('; ')}`);

    view.innerHTML = `
      <section class="kpis">
        ${tile('Ski days', nf0.format(t.days), `${t.resorts.size} resort${t.resorts.size === 1 ? '' : 's'}`)}
        ${tile('Runs', nf0.format(t.runs), `${nf1.format(t.runs / Math.max(1, t.days))} per day`)}
        ${tile('Vertical descent', fmtM(t.vertical), `${nf0.format(t.vertical / Math.max(1, t.days))} m per day`)}
        ${tile('Distance skied', fmtKm(t.distance), 'downhill only')}
        ${tile('Top speed', t.top ? fmtKmh(t.top.run.topSpeed) : '–', t.top ? `${fmtDate(t.top.s.start, t.top.s.tz)} · ${esc(t.top.s.location)}` : '')}
        ${tile('Time skiing', fmtDur(t.runTime), `+ ${fmtDur(t.liftTime)} on ${nf0.format(t.lifts)} lifts`)}
      </section>

      <section class="grid2">
        <div class="card">
          <div class="card-head"><h2>Where you skied</h2><span class="muted small">Click a marker for the day · click map to scroll-zoom</span></div>
          <div id="map-all" class="map"></div>
        </div>
        <div class="card">
          <h2>Resorts</h2>
          <p class="sub">Grouped the way Slopes names each day (some days cover several connected resorts).</p>
          <div class="table-wrap"><table class="tbl">
            <thead><tr><th>Resort</th><th class="n">Days</th><th class="n">Runs</th><th class="n">Vertical</th><th class="n">Top speed</th><th class="n">Last visit</th></tr></thead>
            <tbody>${groupRows.map(g => `<tr class="clickable" data-day="${esc(g.last.id)}">
              <td>${esc(g.name)}</td><td class="n">${g.days}</td><td class="n">${g.runs}</td><td class="n">${fmtM(g.vertical)}</td>
              <td class="n">${fmtKmh(g.top)}</td><td class="n">${fmtDate(g.last.start, g.last.tz)}</td></tr>`).join('')}</tbody>
          </table></div>
        </div>
      </section>

      <section class="card">
        <div class="card-head"><h2>Per day</h2>${seg('metric', [['runs', 'Runs'], ['vertical', 'Vertical'], ['distance', 'Distance'], ['top', 'Top speed'], ['time', 'Time skiing']], state.dayMetric)}</div>
        <p class="sub" id="metric-sub"></p>
        <div id="chart-days" class="chart-box"></div>
      </section>

      <section class="grid2">
        <div class="card">
          <h2>Run speeds</h2>
          <p class="sub">Number of runs by their top speed (km/h)</p>
          <div id="chart-speed" class="chart-box"></div>
        </div>
        <div class="card">
          <h2>Records</h2>
          <ul class="records">${recs.map(r => `<li class="clickable" data-day="${esc(r.s.id)}"${r.run ? ` data-run="${r.run}"` : ''}>
            <div class="rec-label">${r.label}</div><div class="rec-value">${r.value}</div><div class="rec-ref">${r.ref}</div></li>`).join('')}</ul>
        </div>
      </section>

      <section class="card">
        <h2>Ski days</h2>
        <div class="table-wrap"><table class="tbl">
          <thead><tr><th>Date</th><th>Resort</th><th class="n">Runs</th><th class="n">Vertical</th><th class="n">Distance</th><th class="n">Top speed</th><th class="n">Skiing</th><th class="n">Lifts</th></tr></thead>
          <tbody>${[...list].reverse().map(s => `<tr class="clickable" data-day="${esc(s.id)}">
            <td class="nowrap">${fmtDateLong(s.start, s.tz)}</td><td>${esc(s.location)}</td>
            <td class="n">${s.runCount}</td><td class="n">${fmtM(s.vertical)}</td><td class="n">${fmtKm(s.runDistance)}</td>
            <td class="n">${fmtKmh(s.topSpeed)}</td><td class="n">${fmtDur(s.runTime)}</td><td class="n">${fmtDur(s.liftTime)}</td></tr>`).join('')}</tbody>
        </table></div>
      </section>
      ${notes.length ? `<p class="muted small notes">${notes.join('<br>')}</p>` : ''}
    `;

    view.querySelectorAll('[data-day]').forEach(el => el.addEventListener('click', () => {
      location.hash = `#/day/${encodeURIComponent(el.dataset.day)}${el.dataset.run ? '/' + el.dataset.run : ''}`;
    }));
    bindSeg('metric', v => { state.dayMetric = v; render(); });

    // per-day chart
    const metrics = {
      runs: { v: s => s.runCount, f: v => nf0.format(v), sub: 'Number of runs each day' },
      vertical: { v: s => s.vertical, f: v => fmtM(v), sub: 'Vertical descent each day (m)' },
      distance: { v: s => s.runDistance / 1000, f: v => nf1.format(v) + ' km', sub: 'Downhill distance each day (km)' },
      top: { v: s => s.topSpeed * KMH, f: v => nf1.format(v) + ' km/h', sub: 'Top speed each day (km/h)' },
      time: { v: s => s.runTime / 3600, f: v => fmtDur(v * 3600), sub: 'Time spent going downhill each day (hours)' },
    };
    const m = metrics[state.dayMetric];
    document.getElementById('metric-sub').textContent = m.sub;
    cleanups.push(disconnect(Charts.columns(document.getElementById('chart-days'), {
      ariaLabel: m.sub,
      fmt: m.f,
      height: 240,
      data: list.map(s => ({
        label: fmtDate(s.start, s.tz, false) + (state.season === 'all' ? ` '${String(local(s.start, s.tz).getUTCFullYear()).slice(2)}` : ''),
        value: m.v(s),
        tip: `${fmtDateLong(s.start, s.tz)}<br>${esc(s.location)}<br><b>${m.f(m.v(s))}</b>`,
        onClick: () => { location.hash = `#/day/${encodeURIComponent(s.id)}`; },
      })),
    })));

    // speed histogram
    const bucket = 5;
    const speeds = list.flatMap(s => s.runs.map(r => r.topSpeed * KMH));
    if (speeds.length) {
      const maxB = Math.ceil(Math.max(...speeds) / bucket);
      const minB = Math.floor(Math.min(...speeds) / bucket);
      const counts = new Array(maxB - minB).fill(0);
      speeds.forEach(v => counts[Math.min(counts.length - 1, Math.floor(v / bucket) - minB)]++);
      cleanups.push(disconnect(Charts.columns(document.getElementById('chart-speed'), {
        ariaLabel: 'Runs by top speed',
        height: 220,
        xLabelEvery: 1,
        data: counts.map((c, i) => {
          const lo = (minB + i) * bucket;
          return { label: String(lo), value: c, tip: `${lo}–${lo + bucket} km/h<br><b>${c} run${c === 1 ? '' : 's'}</b>` };
        }),
        fmt: v => nf0.format(v),
      })));
    }

    // overview map
    const map = baseMap('map-all');
    const bounds = [];
    for (const s of list) {
      for (const a of s.actions) {
        const ll = trackLatLngs(s, a, 3);
        if (ll.length < 2) continue;
        L.polyline(ll, a.type === 'Run' ? { color: cssVar('--series-1'), weight: 2, opacity: 0.8 } : { color: '#3a3a3a', weight: 1.5, dashArray: '4 4', opacity: 0.9 }).addTo(map);
      }
      if (Number.isFinite(s.center[0])) {
        bounds.push(s.center);
        L.circleMarker(s.center, { radius: 7, color: '#ffffff', weight: 2, fillColor: cssVar('--series-2'), fillOpacity: 1 })
          .bindTooltip(`<b>${esc(s.location)}</b><br>${fmtDate(s.start, s.tz)} · ${s.runCount} runs`)
          .on('click', () => { location.hash = `#/day/${encodeURIComponent(s.id)}`; })
          .addTo(map);
      }
    }
    // Zoom to the area with the most ski days (other markers stay visible when zooming out).
    if (bounds.length) {
      const near = (a, b) => Math.abs(a[0] - b[0]) < 1 && Math.abs(a[1] - b[1]) < 1.5; // ~100 km
      const hub = bounds.reduce((best, c) => (bounds.filter(o => near(c, o)).length > bounds.filter(o => near(best, o)).length ? c : best), bounds[0]);
      map.fitBounds(bounds.filter(o => near(hub, o)), { padding: [30, 30], maxZoom: 13 });
    }
  }

  const cssVar = n => getComputedStyle(document.querySelector('.viz-root')).getPropertyValue(n).trim();
  const disconnect = obj => () => { const ro = obj && (obj.ro || obj); if (ro && ro.disconnect) ro.disconnect(); };

  // ---------- day detail ----------
  const SPEED_BINS = [ // km/h upper bounds -> sequential blue ramp (light = slow, dark = fast)
    [20, '#84b9f3'], [35, '#519ced'], [50, '#2370cd'], [65, '#1757ac'], [Infinity, '#0e3d7e'],
  ];
  const speedColor = kmh => SPEED_BINS.find(([u]) => kmh < u)[1];

  function renderDay(id, runNo) {
    const s = state.sessions.get(id);
    const view = document.getElementById('view');
    if (!s) { view.innerHTML = `<section class="card empty"><h2>Day not found</h2><p><a href="#/">Back to overview</a></p></section>`; return; }
    const list = sorted();
    const idx = list.indexOf(s);
    const prev = list[idx - 1], next = list[idx + 1];
    const first = s.actions[0], last = s.actions[s.actions.length - 1];
    const span = first ? (last.end - first.start) / 1000 : s.recorded;
    const other = Math.max(0, span - s.runTime - s.liftTime);
    const avgRunSpeed = s.runTime ? s.runDistance / s.runTime : 0;
    const fastest = s.runs.reduce((b, r) => (!b || r.topSpeed > b.topSpeed ? r : b), null);
    const segs = [
      { k: 'Skiing', v: s.runTime, cls: 's1' },
      { k: 'Lifts', v: s.liftTime, cls: 's2' },
      { k: 'Breaks & other', v: other, cls: 'other' },
    ];
    const tot = segs.reduce((a, x) => a + x.v, 0) || 1;

    view.innerHTML = `
      <nav class="day-nav">
        <a href="#/">← Overview</a>
        <span class="spacer"></span>
        ${prev ? `<a href="#/day/${encodeURIComponent(prev.id)}">‹ ${fmtDate(prev.start, prev.tz)}</a>` : ''}
        ${next ? `<a href="#/day/${encodeURIComponent(next.id)}">${fmtDate(next.start, next.tz)} ›</a>` : ''}
      </nav>
      <header class="day-head">
        <h1>${esc(s.location)}</h1>
        <p class="muted">${fmtDateLong(s.start, s.tz)} · ${first ? `${fmtTime(first.start, s.tz)}–${fmtTime(last.end, s.tz)}` : ''} · season ${seasonOf(s)}</p>
      </header>
      <section class="kpis">
        ${tile('Runs', nf0.format(s.runCount), `${s.liftCount} lift rides`)}
        ${tile('Vertical descent', fmtM(s.vertical), `peak ${fmtM(s.peakAlt)}`)}
        ${tile('Distance skied', fmtKm(s.runDistance), 'downhill only')}
        ${tile('Top speed', fmtKmh(s.topSpeed), fastest ? `run ${fastest.no}` : '')}
        ${tile('Average run speed', fmtKmh(avgRunSpeed), 'while moving downhill')}
        ${tile('Time skiing', fmtDur(s.runTime), `of ${fmtDur(span)} on the mountain`)}
      </section>
      <section class="card">
        <h2>How the day was spent</h2>
        <div class="segbar" role="img" aria-label="${segs.map(x => `${x.k} ${fmtDur(x.v)}`).join(', ')}">
          ${segs.filter(x => x.v > 0).map(x => {
            const pct = (x.v / tot) * 100;
            return `<div class="segbar-part ${x.cls}" style="flex:${x.v}" data-tip="${esc(`${x.k}<br><b>${fmtDur(x.v)}</b> · ${Math.round(pct)}%`)}">${pct > 9 ? Math.round(pct) + '%' : ''}</div>`;
          }).join('')}
        </div>
        <div class="legend">${segs.map(x => `<span><i class="sw ${x.cls}"></i>${x.k} · ${fmtDur(x.v)}</span>`).join('')}</div>
      </section>
      <section class="grid-day">
        <div class="card">
          <div class="card-head"><h2>Track</h2>
            <div class="legend">${SPEED_BINS.map(([u, c], i) => `<span><i class="sw" style="background:${c}"></i>${i === 0 ? '<' + u : i === SPEED_BINS.length - 1 ? SPEED_BINS[i - 1][0] + '+' : SPEED_BINS[i - 1][0] + '–' + u} km/h</span>`).join('')}<span><i class="sw lift-key"></i>Lift</span></div>
          </div>
          <div id="map-day" class="map tall"></div>
        </div>
        <div class="card">
          <h2>Altitude</h2>
          <p class="sub">Metres above sea level · shaded = runs</p>
          <div id="chart-alt" class="chart-box"></div>
          <h2 class="mt">Speed</h2>
          <p class="sub">km/h</p>
          <div id="chart-spd" class="chart-box"></div>
        </div>
      </section>
      <section class="card">
        <h2>Runs</h2>
        <div class="table-wrap"><table class="tbl" id="runs-tbl">
          <thead><tr><th class="n">#</th><th>Start</th><th class="n">Duration</th><th class="n">Distance</th><th class="n">Vertical</th><th class="n">Avg slope</th><th class="n">Avg speed</th><th class="n">Top speed</th><th class="n">Lift before</th></tr></thead>
          <tbody>${s.runs.map(r => {
            const liftBefore = [...s.actions].reverse().find(a => a.type === 'Lift' && a.end <= r.start + 1000);
            return `<tr class="clickable${r === fastest ? ' best' : ''}" data-run="${r.no}">
              <td class="n">${r.no}</td><td>${fmtTime(r.start, s.tz)}</td><td class="n">${fmtDur(r.duration)}</td>
              <td class="n">${nf0.format(r.distance)} m</td><td class="n">${fmtM(r.vertical)}</td>
              <td class="n">${r.distance ? Math.round((r.vertical / r.distance) * 100) + '%' : '–'}</td>
              <td class="n">${fmtKmh(r.avgSpeed)}</td><td class="n">${fmtKmh(r.topSpeed)}${r === fastest ? ' <span class="badge">fastest</span>' : ''}</td>
              <td class="n">${liftBefore ? fmtDur(liftBefore.duration) : '–'}</td></tr>`;
          }).join('')}</tbody>
        </table></div>
        <p class="muted small">Click a run to show it on the map; click it again to show the whole day. Avg slope = vertical drop ÷ distance.</p>
      </section>`;

    view.querySelectorAll('.segbar-part').forEach(el => {
      el.addEventListener('mousemove', e => Charts.showTip(el.dataset.tip, e.clientX, e.clientY));
      el.addEventListener('mouseleave', Charts.hideTip);
    });

    // map
    const map = baseMap('map-day');
    const g = s.gps;
    const runLayers = new Map();
    for (const a of s.actions) {
      if (a.i1 <= a.i0) continue;
      if (a.type === 'Lift') {
        L.polyline(trackLatLngs(s, a), { color: '#3a3a3a', weight: 2, dashArray: '5 5' })
          .bindTooltip(`Lift ${a.no} · ${fmtDur(a.duration)} · +${fmtM(a.vertical)}`, { sticky: true }).addTo(map);
        continue;
      }
      const group = L.featureGroup();
      let cur = null, pts = [];
      for (let i = a.i0; i <= a.i1; i++) {
        const c = speedColor(g.spd[i] * KMH);
        const p = [g.lat[i], g.lon[i]];
        if (c !== cur && pts.length) { pts.push(p); L.polyline(pts, { color: cur, weight: 4, lineCap: 'round' }).addTo(group); pts = []; }
        cur = c; pts.push(p);
      }
      if (pts.length > 1) L.polyline(pts, { color: cur, weight: 4, lineCap: 'round' }).addTo(group);
      group.bindTooltip(`Run ${a.no} · ${fmtTime(a.start, s.tz)} · top ${fmtKmh(a.topSpeed)} · ${fmtM(a.vertical)}`, { sticky: true });
      group.on('click', () => selectRun(a.no));
      group.addTo(map);
      runLayers.set(a.no, group);
    }
    if (fastest && fastest.topLat) {
      L.circleMarker([fastest.topLat, fastest.topLon], { radius: 6, color: '#ffffff', weight: 2, fillColor: cssVar('--series-2'), fillOpacity: 1 })
        .bindTooltip(`Top speed ${fmtKmh(fastest.topSpeed)} (run ${fastest.no})`).addTo(map);
    }
    const allLL = [];
    for (let i = 0; i < g.lat.length; i += 5) allLL.push([g.lat[i], g.lon[i]]);
    if (allLL.length) map.fitBounds(allLL, { padding: [20, 20] });
    const cursor = L.circleMarker([0, 0], { radius: 6, color: '#ffffff', weight: 2, fillColor: '#191919', fillOpacity: 1, interactive: false });
    let selected = null;

    function selectRun(no) {
      if (no === selected) { // second click: show the whole day again
        selected = null;
        runLayers.forEach(layer => layer.setStyle({ opacity: 1 }));
        view.querySelectorAll('#runs-tbl tr.selected').forEach(tr => tr.classList.remove('selected'));
        if (allLL.length) map.fitBounds(allLL, { padding: [20, 20] });
        return;
      }
      view.querySelectorAll('#runs-tbl tr[data-run]').forEach(tr => tr.classList.toggle('selected', +tr.dataset.run === no));
      const r = s.runs.find(x => x.no === no);
      if (!r) return;
      // Dim every other run so the selected one stands out with its speed colours.
      runLayers.forEach((layer, n) => {
        layer.setStyle({ opacity: n === no ? 1 : 0.18 });
        if (n === no) layer.bringToFront();
      });
      selected = no;
      map.invalidateSize();
      map.fitBounds(runLayers.get(no).getBounds(), { padding: [40, 40], maxZoom: 16 });
      const tr = view.querySelector(`#runs-tbl tr[data-run="${no}"]`);
      if (tr && runNo) tr.scrollIntoView({ block: 'nearest' });
    }
    view.querySelectorAll('#runs-tbl tr[data-run]').forEach(tr => tr.addEventListener('click', () => {
      selectRun(+tr.dataset.run);
      document.getElementById('map-day').scrollIntoView({ behavior: 'smooth', block: 'center' });
    }));

    // charts (synced crosshair + map cursor)
    const bands = s.runs.map(r => ({ x0: r.start, x1: r.end }));
    const xFmt = t => fmtTime(t, s.tz);
    const actAt = i => s.actions.find(a => i >= a.i0 && i <= a.i1);
    const tipExtra = i => { const a = actAt(i); return a ? `<br>${a.type} ${a.no}` : ''; };
    let alt, spd;
    const onHover = i => {
      if (alt) alt.setCursor(i);
      if (spd) spd.setCursor(i);
      if (i == null) { cursor.remove(); return; }
      cursor.setLatLng([g.lat[i], g.lon[i]]);
      if (!map.hasLayer(cursor)) cursor.addTo(map);
    };
    alt = Charts.line(document.getElementById('chart-alt'), {
      x: g.t, y: g.alt, area: true, bands, xFmt, tz: s.tz, height: 170, ariaLabel: 'Altitude over the day',
      fmt: v => fmtM(v), onHover, tipExtra: i => `<br>${fmtKmh(g.spd[i])}${tipExtra(i)}`,
    });
    spd = Charts.line(document.getElementById('chart-spd'), {
      x: g.t, y: g.spd.map(v => v * KMH), zeroBase: true, bands, xFmt, tz: s.tz, height: 170, ariaLabel: 'Speed over the day',
      fmt: v => nf1.format(v) + ' km/h', onHover, tipExtra: i => `<br>${fmtM(g.alt[i])}${tipExtra(i)}`,
    });
    cleanups.push(disconnect(alt), disconnect(spd));

    if (runNo) map.whenReady(() => setTimeout(() => selectRun(runNo), 150));
  }

  // ---------- routing ----------
  function render() {
    cleanups.forEach(f => { try { f(); } catch (e) { /* ignore */ } });
    cleanups = [];
    Charts.hideTip();
    renderSeasonFilter();
    document.getElementById('source-label').textContent = state.source;
    document.getElementById('clear-btn').hidden = !state.sessions.size;
    document.getElementById('reload-btn').hidden = !sources.length;
    const m = /^#\/day\/([^/]+)(?:\/(\d+))?/.exec(location.hash);
    if (m) renderDay(decodeURIComponent(m[1]), m[2] ? +m[2] : null);
    else if (location.hash === '#/help') document.getElementById('view').innerHTML = `<nav class="day-nav"><a href="#/">← Back</a></nav>${helpHtml()}`;
    else renderOverview();
    if (m) window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', render);

  // ---------- file pickers & drag-drop ----------
  // Where the browser can (Chromium on desktop), open files and folders as handles, so Reload
  // reads them fresh from disk. Elsewhere the plain <input type=file> is used.
  function bindPicker(input) {
    input.addEventListener('change', e => {
      const f = [...e.target.files]; e.target.value = '';
      if (f.length) addSource(async () => f);
    });
    const folder = input.hasAttribute('webkitdirectory');
    if (!(folder ? window.showDirectoryPicker : window.showOpenFilePicker)) return;
    input.closest('label').addEventListener('click', async e => {
      if (!useHandles) return; // a handle picker failed before: let the label open the plain one
      e.preventDefault();
      let picked;
      try {
        picked = folder
          ? [await window.showDirectoryPicker({ id: 'slopes' })]
          : await window.showOpenFilePicker({ id: 'slopes', multiple: true, types: [{ description: 'Slopes logs', accept: { 'application/octet-stream': ['.slopes'] } }] });
      } catch (err) {
        if (err.name !== 'AbortError') { console.warn(err); useHandles = false; input.click(); }
        return;
      }
      addSource(async () => (await Promise.all(picked.map(filesFromHandle))).flat());
    });
  }
  document.querySelectorAll('header input[type=file]').forEach(bindPicker);

  // iPhone Safari ignores user-scalable=no; cancelling its pinch gesture stops the page zooming.
  // Leaflet reads touch and pointer events, not these, so pinching a map still zooms the map.
  for (const type of ['gesturestart', 'gesturechange']) document.addEventListener(type, e => e.preventDefault());

  // Phone menu: ••• opens it; picking an item, clicking elsewhere or Escape closes it.
  const menu = document.getElementById('menu');
  const menuBtn = document.getElementById('menu-btn');
  const setMenu = open => { menu.classList.toggle('open', open); menuBtn.setAttribute('aria-expanded', String(open)); };
  menuBtn.addEventListener('click', () => setMenu(!menu.classList.contains('open')));
  menu.addEventListener('click', e => { if (e.target.closest('.btn')) setMenu(false); });
  document.addEventListener('click', e => { if (!menu.contains(e.target) && !menuBtn.contains(e.target)) setMenu(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && menu.classList.contains('open')) { setMenu(false); menuBtn.focus(); } });
  // Phones can't read a picked file again (iPhone Safari copies it at the moment it's picked), so
  // there Reload opens the folder picker instead; each day in the new pick replaces the loaded one.
  const reloadBtn = document.getElementById('reload-btn');
  const folderInput = document.querySelector('header input[webkitdirectory]');
  const reloadPicks = !window.showDirectoryPicker && matchMedia('(pointer: coarse)').matches;
  if (reloadPicks) reloadBtn.title = 'Pick your Slopes folder again to load new or updated days';
  reloadBtn.addEventListener('click', () => (reloadPicks ? folderInput.click() : reloadAll()));
  document.getElementById('clear-btn').addEventListener('click', clearAll);
  const hint = document.getElementById('drop-hint');
  window.addEventListener('dragover', e => { e.preventDefault(); hint.hidden = false; });
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) hint.hidden = true; });
  window.addEventListener('drop', e => { e.preventDefault(); hint.hidden = true; addSource(dropSource(e.dataTransfer)); });

  render();
})();
