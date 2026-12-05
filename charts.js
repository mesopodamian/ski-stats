/* Small dependency-free SVG charts: columns and line/area with crosshair. */
(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const tip = () => document.getElementById('tooltip');

  function el(name, attrs, parent) {
    const e = document.createElementNS(NS, name);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function showTip(html, clientX, clientY) {
    const t = tip();
    t.innerHTML = html;
    t.hidden = false;
    const r = t.getBoundingClientRect();
    let x = clientX + 14, y = clientY - r.height - 10;
    if (x + r.width > window.innerWidth - 8) x = clientX - r.width - 14;
    if (y < 8) y = clientY + 16;
    t.style.left = x + 'px';
    t.style.top = y + 'px';
  }
  function hideTip() { tip().hidden = true; }

  // Clean axis ticks.
  function niceTicks(max, count = 4) {
    if (!(max > 0)) return [0, 1];
    const raw = max / count;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw);
    const ticks = [];
    for (let v = 0; v <= max + step * 0.001; v += step) ticks.push(v);
    if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
    return ticks;
  }
  function niceRange(min, max, count = 4) {
    const span = max - min || 1;
    const raw = span / count;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw);
    const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
    const ticks = [];
    for (let v = lo; v <= hi + step * 0.001; v += step) ticks.push(v);
    return ticks;
  }
  const compact = v => Math.abs(v) >= 10000 ? (v / 1000).toLocaleString('en', { maximumFractionDigits: 1 }) + 'K'
    : v.toLocaleString('en', { maximumFractionDigits: 1 });

  function observe(container, draw) {
    let w = 0;
    const ro = new ResizeObserver(() => {
      const nw = container.clientWidth;
      if (nw && nw !== w) { w = nw; draw(nw); }
    });
    ro.observe(container);
    return ro;
  }

  /* Columns (single series).
   * opts: { data:[{label, value, tip, onClick, active}], height, fmt, xLabelEvery }
   */
  function columns(container, opts) {
    const H = opts.height || 220;
    const M = { t: 18, r: 8, b: 30, l: 44 };
    const fmt = opts.fmt || compact;
    function draw(W) {
      container.innerHTML = '';
      const svg = el('svg', { width: W, height: H, class: 'chart', role: 'img', 'aria-label': opts.ariaLabel || '' }, container);
      const data = opts.data;
      const max = Math.max(0, ...data.map(d => d.value));
      const ticks = niceTicks(max);
      const top = ticks[ticks.length - 1] || 1;
      const iw = W - M.l - M.r, ih = H - M.t - M.b;
      const y = v => M.t + ih - (v / top) * ih;
      for (const tv of ticks) {
        el('line', { x1: M.l, x2: W - M.r, y1: y(tv), y2: y(tv), class: tv === 0 ? 'axis' : 'grid' }, svg);
        el('text', { x: M.l - 8, y: y(tv) + 4, class: 'tick', 'text-anchor': 'end' }, svg).textContent = compact(tv);
      }
      const band = iw / Math.max(1, data.length);
      const bw = Math.max(2, Math.min(24, band - 2));
      const every = opts.xLabelEvery || Math.max(1, Math.ceil(data.length / Math.max(1, Math.floor(iw / 70))));
      data.forEach((d, i) => {
        const cx = M.l + band * i + band / 2;
        const h = Math.max(0, y(0) - y(d.value));
        const r = Math.min(4, bw / 2, h);
        const x0 = cx - bw / 2, y0 = y(d.value), yb = y(0);
        // rounded data-end, square at the baseline
        const path = `M${x0},${yb} V${y0 + r} Q${x0},${y0} ${x0 + r},${y0} H${x0 + bw - r} Q${x0 + bw},${y0} ${x0 + bw},${y0 + r} V${yb} Z`;
        el('path', { d: h > 0 ? path : '', class: 'bar' + (d.active ? ' active' : '') }, svg);
        if (i % every === 0) {
          el('text', { x: cx, y: H - M.b + 16, class: 'tick', 'text-anchor': 'middle' }, svg).textContent = d.label;
        }
        // hit target: the whole band, full height
        const hit = el('rect', { x: M.l + band * i, y: M.t, width: band, height: ih, class: 'hit' + (d.onClick ? ' clickable' : '') }, svg);
        hit.addEventListener('mousemove', ev => { showTip(d.tip || `${d.label}<br><b>${fmt(d.value)}</b>`, ev.clientX, ev.clientY); hit.classList.add('hover'); });
        hit.addEventListener('mouseleave', () => { hideTip(); hit.classList.remove('hover'); });
        if (d.onClick) hit.addEventListener('click', () => { hideTip(); d.onClick(); });
      });
      // label the extreme
      if (opts.labelMax !== false && data.length) {
        let mi = 0; data.forEach((d, i) => { if (d.value > data[mi].value) mi = i; });
        const cx = M.l + band * mi + band / 2;
        el('text', { x: cx, y: y(data[mi].value) - 6, class: 'value-label', 'text-anchor': 'middle' }, svg).textContent = fmt(data[mi].value);
      }
    }
    return observe(container, draw);
  }

  /* Line / area chart over time with a crosshair.
   * opts: { x:[ms], y:[], height, fmt, xFmt, bands:[{x0,x1}], onHover(i|null), tipExtra(i) }
   * Returns { setCursor(i) }.
   */
  function line(container, opts) {
    const H = opts.height || 180;
    const M = { t: 12, r: 12, b: 26, l: 48 };
    const fmt = opts.fmt || compact;
    const xs = opts.x, ys = opts.y;
    let api = { setCursor() {} };
    function draw(W) {
      container.innerHTML = '';
      const svg = el('svg', { width: W, height: H, class: 'chart', role: 'img', 'aria-label': opts.ariaLabel || '' }, container);
      if (!xs.length) return;
      const x0 = xs[0], x1 = xs[xs.length - 1];
      let ymin = Infinity, ymax = -Infinity;
      for (const v of ys) { if (v < ymin) ymin = v; if (v > ymax) ymax = v; }
      if (opts.zeroBase) ymin = 0;
      const ticks = opts.zeroBase ? niceTicks(ymax) : niceRange(ymin, ymax);
      const lo = ticks[0], hi = ticks[ticks.length - 1];
      const iw = W - M.l - M.r, ih = H - M.t - M.b;
      const X = v => M.l + ((v - x0) / (x1 - x0 || 1)) * iw;
      const Y = v => M.t + ih - ((v - lo) / (hi - lo || 1)) * ih;

      for (const b of opts.bands || []) {
        el('rect', { x: X(b.x0), y: M.t, width: Math.max(1, X(b.x1) - X(b.x0)), height: ih, class: 'band' }, svg);
      }
      for (const tv of ticks) {
        el('line', { x1: M.l, x2: W - M.r, y1: Y(tv), y2: Y(tv), class: tv === lo ? 'axis' : 'grid' }, svg);
        el('text', { x: M.l - 8, y: Y(tv) + 4, class: 'tick', 'text-anchor': 'end' }, svg).textContent = compact(tv);
      }
      // time ticks every hour
      const hour = 3600e3;
      const tz = (opts.tz || 0) * 60000;
      for (let t = Math.ceil((x0 + tz) / hour) * hour - tz; t <= x1; t += hour) {
        el('text', { x: X(t), y: H - 8, class: 'tick', 'text-anchor': 'middle' }, svg).textContent = opts.xFmt ? opts.xFmt(t) : '';
      }
      // decimate to ~2 points per px
      const step = Math.max(1, Math.floor(xs.length / (iw * 2)));
      let d = '';
      for (let i = 0; i < xs.length; i += step) d += (i ? 'L' : 'M') + X(xs[i]).toFixed(1) + ',' + Y(ys[i]).toFixed(1);
      if (opts.area) el('path', { d: d + `L${X(x1)},${Y(lo)}L${X(x0)},${Y(lo)}Z`, class: 'area' }, svg);
      el('path', { d, class: 'line' }, svg);

      const cross = el('line', { y1: M.t, y2: M.t + ih, class: 'cross', visibility: 'hidden' }, svg);
      const dot = el('circle', { r: 4, class: 'dot', visibility: 'hidden' }, svg);
      function setCursor(i) {
        if (i == null || i < 0 || i >= xs.length) { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); return; }
        const cx = X(xs[i]);
        cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
        dot.setAttribute('cx', cx); dot.setAttribute('cy', Y(ys[i])); dot.setAttribute('visibility', 'visible');
      }
      const hit = el('rect', { x: M.l, y: M.t, width: iw, height: ih, class: 'hit' }, svg);
      hit.addEventListener('mousemove', ev => {
        const r = svg.getBoundingClientRect();
        const t = x0 + ((ev.clientX - r.left - M.l) / iw) * (x1 - x0);
        let lo2 = 0, hi2 = xs.length - 1;
        while (lo2 < hi2) { const m = (lo2 + hi2) >> 1; if (xs[m] < t) lo2 = m + 1; else hi2 = m; }
        const i = lo2;
        setCursor(i);
        if (opts.onHover) opts.onHover(i);
        showTip(`${opts.xFmt ? opts.xFmt(xs[i]) : ''}<br><b>${fmt(ys[i])}</b>${opts.tipExtra ? opts.tipExtra(i) : ''}`, ev.clientX, ev.clientY);
      });
      hit.addEventListener('mouseleave', () => { setCursor(null); hideTip(); if (opts.onHover) opts.onHover(null); });
      api.setCursor = setCursor;
    }
    api.ro = observe(container, draw);
    return api;
  }

  window.Charts = { columns, line, showTip, hideTip };
})();
