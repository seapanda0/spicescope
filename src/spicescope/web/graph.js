// Canvas graph: stacked strips sharing one x axis, multiple y axes per strip (one per unit),
// sweep families, Virtuoso-style vertical / horizontal / point / delta markers.
import { eng, linTicks, logTicks } from './fmt.js';

export const PALETTE = {
  // oscilloscope channel order: yellow, cyan, magenta, green, then the rest
  dark: ['#f2d33b', '#3fd0e0', '#e464c8', '#6bd66f', '#ff9a3c', '#6f9bff', '#ff6b6b', '#c3e26a', '#b48cff', '#4fd1a5', '#ffb3d1', '#d0d4da'],
  light: ['#a67c00', '#0a8197', '#b0289a', '#2e8b38', '#c75b00', '#2f5fd0', '#c62828', '#5f7f00', '#6a3fc7', '#00806a', '#c2185b', '#4a4f57'],
};

// ---------- small numeric helpers (exported for the marker table) ----------
export function lowerBound(a, v) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < v) lo = m + 1; else hi = m; } return lo; }

export function valueAt(c, xv) {
  const { x, y } = c, n = x.length;
  if (!n) return NaN;
  if (c.mono) {
    if (xv < x[0] || xv > x[n - 1]) return NaN;
    let i = lowerBound(x, xv);
    if (i === 0) return y[0];
    if (i >= n) return y[n - 1];
    const t = x[i] === x[i - 1] ? 1 : (xv - x[i - 1]) / (x[i] - x[i - 1]);
    return y[i - 1] + t * (y[i] - y[i - 1]);
  }
  for (let i = 1; i < n; i++) {
    if ((x[i - 1] - xv) * (x[i] - xv) <= 0) {
      const t = x[i] === x[i - 1] ? 0 : (xv - x[i - 1]) / (x[i] - x[i - 1]);
      return y[i - 1] + t * (y[i] - y[i - 1]);
    }
  }
  return NaN;
}

export function crossingsAt(c, yv, max = 50) {
  const { x, y } = c, out = [];
  for (let i = 1; i < x.length && out.length < max; i++) {
    const a = y[i - 1] - yv, b = y[i] - yv;
    if ((a < 0 && b >= 0) || (a > 0 && b <= 0)) {
      const t = a / (a - b);
      out.push({ x: x[i - 1] + t * (x[i] - x[i - 1]), dir: b > a ? 1 : -1 });
    }
  }
  return out;
}

function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  let h = 0, s = 0;
  if (mx !== mn) {
    const d = mx - mn; s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h *= 60;
  }
  return [h, s * 100, l * 100];
}

const clampPx = (v) => (v > 1e5 ? 1e5 : v < -1e5 ? -1e5 : v);

// ---------------------------------------------------------------------------
export class Graph {
  constructor(root, hooks) {
    this.root = root; this.hooks = hooks; this.tab = null;
    this.stripEls = [];
    this.mouse = null;          // {si, px, py}
    this.drag = null;
    this.hover = null;          // hovered marker
    this.sel = { trace: null, marker: null };
    this.showLabels = true;
    this.theme = 'dark';
    root.classList.add('graph');
    this.stripsEl = document.createElement('div'); this.stripsEl.className = 'strips';
    this.tip = document.createElement('div'); this.tip.className = 'tip'; this.tip.hidden = true;
    this.dropNew = document.createElement('div'); this.dropNew.className = 'dropnew'; this.dropNew.textContent = 'drop here → new strip';
    root.append(this.stripsEl, this.dropNew, this.tip);
    this.empty = document.createElement('div'); this.empty.className = 'empty';
    this.setEmptyHint(null);
    root.append(this.empty);
    new ResizeObserver(() => this.draw()).observe(root);
    this._setupDrop(this.dropNew, -1);
    root.addEventListener('dragenter', (e) => { if (this._isDnd(e)) root.classList.add('dragging'); });
    root.addEventListener('dragleave', (e) => { if (!root.contains(e.relatedTarget)) root.classList.remove('dragging'); });
    root.addEventListener('drop', () => root.classList.remove('dragging'));
  }

  setEmptyHint(html) {
    this.empty.innerHTML = `<div>${html || '<b>No traces.</b><br>Open a raw file (<kbd>O</kbd>), pick a plot in Results, then double-click or drag signals here.<br>Press <kbd>?</kbd> for keys.'}</div>`;
  }

  _isDnd(e) { return [...e.dataTransfer.types].some(t => t.startsWith('application/x-wv')); }

  setTab(tab) { this.tab = tab; this.sel = { trace: null, marker: null }; this.rebuild(); }

  colors() {
    const cs = getComputedStyle(document.documentElement);
    const g = (n) => cs.getPropertyValue(n).trim();
    return { bg: g('--plot-bg'), grid: g('--grid'), grid2: g('--grid2'), axis: g('--axis'), text: g('--text'), dim: g('--dim'),
      marker: g('--marker'), hmarker: g('--hmarker'), labelBg: g('--label-bg'), font: '11.5px ' + g('--num'), bold: '600 11.5px ' + g('--num') };
  }

  traceColor(t) {
    const pal = PALETTE[this.theme];
    return t.color || pal[(t.colorIdx ?? 0) % pal.length];
  }

  /** colour of curve ci of trace t in strip s */
  curveColor(s, t, ci) {
    if (t.curves.length <= 1) return this.traceColor(t);
    const fams = s.traces.filter(tt => tt.visible !== false && tt.curves.length > 1);
    if (fams.length <= 1 && !t.color) {
      const pal = PALETTE[this.theme];
      return pal[ci % pal.length];
    }
    const [h, sat] = hexToHsl(this.traceColor(t));
    const n = t.curves.length;
    const l = this.theme === 'dark' ? 40 + 45 * (ci / Math.max(1, n - 1)) : 25 + 40 * (ci / Math.max(1, n - 1));
    return `hsl(${h.toFixed(0)} ${Math.max(sat, 55).toFixed(0)}% ${l.toFixed(0)}%)`;
  }

  // ---------------- DOM ----------------
  rebuild() {
    const tab = this.tab;
    this.stripsEl.innerHTML = '';
    this.stripEls = [];
    this.empty.hidden = !!(tab && tab.strips.some(s => s.traces.length));
    if (!tab) return;
    tab.strips.forEach((s, si) => {
      if (si > 0) {
        const sp = document.createElement('div'); sp.className = 'splitter';
        sp.addEventListener('pointerdown', (e) => this._splitDrag(e, si));
        this.stripsEl.append(sp);
      }
      const el = document.createElement('div'); el.className = 'strip';
      el.style.flex = `${s.weight || 1} 1 0`;
      const legend = document.createElement('div'); legend.className = 'legend';
      const cw = document.createElement('div'); cw.className = 'cwrap';
      const base = document.createElement('canvas');
      const over = document.createElement('canvas'); over.className = 'over';
      cw.append(base, over);
      el.append(legend, cw);
      this.stripsEl.append(el);
      const rec = { el, legend, cw, base, over, geo: null };
      this.stripEls.push(rec);
      this._bindCanvas(over, si);
      this._setupDrop(el, si);
      el.addEventListener('pointerdown', () => this.hooks.selectStrip?.(si), true);
    });
    this.buildLegends();
    this.draw();
  }

  _splitDrag(e, si) {
    e.preventDefault();
    const a = this.tab.strips[si - 1], b = this.tab.strips[si];
    const ea = this.stripEls[si - 1].el, eb = this.stripEls[si].el;
    const ha = ea.getBoundingClientRect().height, hb = eb.getBoundingClientRect().height;
    const wa = a.weight || 1, wb = b.weight || 1, tot = wa + wb, y0 = e.clientY;
    const mv = (ev) => {
      const d = ev.clientY - y0;
      const na = Math.max(40, ha + d), nb = Math.max(40, ha + hb - na);
      a.weight = tot * na / (na + nb); b.weight = tot * nb / (na + nb);
      ea.style.flex = `${a.weight} 1 0`; eb.style.flex = `${b.weight} 1 0`;
    };
    const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); this.hooks.changed?.('layout'); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up);
  }

  _setupDrop(el, si) {
    el.addEventListener('dragover', (e) => { if (this._isDnd(e)) { e.preventDefault(); el.classList.add('dropover'); } });
    el.addEventListener('dragleave', () => el.classList.remove('dropover'));
    el.addEventListener('drop', (e) => {
      el.classList.remove('dropover');
      if (!this._isDnd(e)) return;
      e.preventDefault(); e.stopPropagation();
      this.root.classList.remove('dragging');
      this.hooks.drop?.(e, si);
    });
  }

  buildLegends() {
    if (!this.tab) return;
    this.tab.strips.forEach((s, si) => {
      const L = this.stripEls[si]?.legend;
      if (!L) return;
      L.innerHTML = '';
      for (const t of s.traces) {
        const chip = document.createElement('span');
        chip.className = 'chip' + (t.visible === false ? ' off' : '') + (this.sel.trace === t ? ' sel' : '') + (t.error ? ' err' : '');
        chip.draggable = true;
        const sw = document.createElement('i'); sw.className = 'sw';
        sw.style.background = this.traceColor(t);
        sw.title = 'click: show/hide';
        sw.onclick = (e) => { e.stopPropagation(); t.visible = t.visible === false; this.buildLegends(); this.draw(); this.hooks.changed?.('trace'); };
        const name = document.createElement('span');
        name.textContent = t.label || t.expr;
        name.className = 'nm';
        chip.title = (t.error ? 'ERROR: ' + t.error + '\n' : '') + `${t.expr}\n${t.srcLabel || ''}\n${t.unit ? 'unit ' + t.unit : ''}\nClick to select, double-click to edit, right-click for options, drag to another strip.`;
        chip.append(sw, name);
        if (t.curves.length > 1) {
          const fam = document.createElement('span'); fam.className = 'fam';
          const nh = t.curves.filter((_, i) => !t.hidden?.has(i)).length;
          fam.textContent = nh === t.curves.length ? `×${t.curves.length}` : `${nh}/${t.curves.length}`;
          fam.title = 'sweep family: click to show/hide individual curves';
          fam.onclick = (e) => { e.stopPropagation(); t.expanded = !t.expanded; this.buildLegends(); };
          chip.append(fam);
        }
        chip.onclick = () => { this.sel.trace = this.sel.trace === t ? null : t; this.buildLegends(); this.draw(); };
        chip.ondblclick = () => this.hooks.editTrace?.(t, si);
        chip.oncontextmenu = (e) => { e.preventDefault(); this.hooks.traceMenu?.(e, si, t); };
        chip.ondragstart = (e) => { e.dataTransfer.setData('application/x-wv-trace', JSON.stringify({ from: si, id: t.id })); e.dataTransfer.effectAllowed = 'move'; };
        L.append(chip);
        if (t.expanded && t.curves.length > 1) {
          const box = document.createElement('span'); box.className = 'curves';
          const all = document.createElement('span'); all.className = 'cv all'; all.textContent = 'all';
          all.onclick = () => { t.hidden = new Set(); this.buildLegends(); this.draw(); this.hooks.changed?.('trace'); };
          const none = document.createElement('span'); none.className = 'cv all'; none.textContent = 'none';
          none.onclick = () => { t.hidden = new Set(t.curves.map((_, i) => i)); this.buildLegends(); this.draw(); this.hooks.changed?.('trace'); };
          box.append(all, none);
          t.curves.forEach((c, ci) => {
            const cv = document.createElement('span');
            cv.className = 'cv' + (t.hidden?.has(ci) ? ' off' : '');
            const d = document.createElement('i'); d.style.background = this.curveColor(s, t, ci);
            cv.append(d, document.createTextNode(c.label || `#${ci + 1}`));
            cv.title = 'Click to show or hide. Alt-click to show only this curve.';
            cv.onclick = (e) => {
              t.hidden = t.hidden || new Set();
              if (e.altKey) t.hidden = new Set(t.curves.map((_, i) => i).filter(i => i !== ci));
              else if (t.hidden.has(ci)) t.hidden.delete(ci); else t.hidden.add(ci);
              this.buildLegends(); this.draw(); this.hooks.changed?.('trace');
            };
            box.append(cv);
          });
          L.append(box);
        }
      }
    });
  }

  // ---------------- geometry / ranges ----------------
  axesOf(s) {
    const units = [];
    for (const t of s.traces) if (!units.includes(t.unit || '')) units.push(t.unit || '');
    if (!units.length) units.push('');
    s.axes = s.axes || {};
    for (const u of units) if (!s.axes[u]) s.axes[u] = { auto: true, log: false };
    return units;
  }

  xRange() {
    const X = this.tab.x;
    if (!X.auto && X.max > X.min) return [X.min, X.max];
    let mn = Infinity, mx = -Infinity;
    for (const s of this.tab.strips) for (const t of s.traces) {
      if (t.visible === false) continue;
      t.curves.forEach((c, ci) => {
        if (t.hidden?.has(ci)) return;
        for (let i = 0; i < c.x.length; i++) { const v = c.x[i]; if (X.log && !(v > 0)) continue; if (v < mn) mn = v; if (v > mx) mx = v; }
      });
    }
    if (!(mx >= mn)) return X.log ? [1, 10] : [0, 1];
    if (mx === mn) { const d = Math.abs(mn) * 0.1 || 1; return X.log ? [mn / 2, mx * 2] : [mn - d, mx + d]; }
    return [mn, mx];
  }

  yRange(s, unit, xr) {
    const ax = s.axes[unit];
    if (!ax.auto && ax.max > ax.min) return [ax.min, ax.max];
    let mn = Infinity, mx = -Infinity;
    for (const t of s.traces) {
      if (t.visible === false || (t.unit || '') !== unit) continue;
      t.curves.forEach((c, ci) => {
        if (t.hidden?.has(ci)) return;
        let i0 = 0, i1 = c.x.length;
        if (c.mono) { i0 = Math.max(0, lowerBound(c.x, xr[0]) - 1); i1 = Math.min(c.x.length, lowerBound(c.x, xr[1]) + 1); }
        for (let i = i0; i < i1; i++) {
          const v = c.y[i];
          if (!isFinite(v) || (ax.log && !(v > 0))) continue;
          if (!c.mono) { const xv = c.x[i]; if (xv < xr[0] || xv > xr[1]) continue; }
          if (v < mn) mn = v; if (v > mx) mx = v;
        }
      });
    }
    if (!(mx >= mn)) return ax.log ? [1, 10] : [-1, 1];
    if (ax.log) { if (mx === mn) return [mn / 2, mx * 2]; const r = Math.log10(mx / mn) * 0.04; return [mn / 10 ** r, mx * 10 ** r]; }
    if (mx === mn) { const d = Math.abs(mn) * 0.1 || 1e-3; return [mn - d, mx + d]; }
    const pad = (mx - mn) * 0.05;
    return [mn - pad, mx + pad];
  }

  _layout() {
    const tab = this.tab;
    let maxAx = 1;
    tab.strips.forEach(s => { maxAx = Math.max(maxAx, this.axesOf(s).length); });
    const left = 66, right = 14 + 66 * (maxAx - 1);
    const xr = this.xRange();
    this.xr = xr;
    const X = tab.x;
    this.fx = X.log ? (v) => (v > 0 ? Math.log10(v) : NaN) : (v) => v;
    this.ifx = X.log ? (v) => 10 ** v : (v) => v;
    const n = tab.strips.length;
    tab.strips.forEach((s, si) => {
      const rec = this.stripEls[si];
      const w = rec.cw.clientWidth, h = rec.cw.clientHeight;
      const top = si === 0 ? 22 : 8, bot = si === n - 1 ? 40 : 6;
      const units = this.axesOf(s);
      const g = { w, h, x0: left, x1: w - right, y0: top, y1: h - bot, units, ax: {} };
      units.forEach((u, k) => {
        const a = s.axes[u];
        const [mn, mx] = this.yRange(s, u, xr);
        const f = a.log ? (v) => (v > 0 ? Math.log10(v) : NaN) : (v) => v;
        g.ax[u] = { k, unit: u, min: mn, max: mx, log: a.log, f, if: a.log ? (v) => 10 ** v : (v) => v, fmin: f(mn), fmax: f(mx) };
      });
      rec.geo = g;
    });
  }

  xToPx(g, v) { const a = this.fx(this.xr[0]), b = this.fx(this.xr[1]); return g.x0 + (this.fx(v) - a) / (b - a) * (g.x1 - g.x0); }
  pxToX(g, px) { const a = this.fx(this.xr[0]), b = this.fx(this.xr[1]); return this.ifx(a + (px - g.x0) / (g.x1 - g.x0) * (b - a)); }
  yToPx(g, A, v) { return g.y1 - (A.f(v) - A.fmin) / (A.fmax - A.fmin) * (g.y1 - g.y0); }
  pxToY(g, A, py) { return A.if(A.fmin + (g.y1 - py) / (g.y1 - g.y0) * (A.fmax - A.fmin)); }

  // ---------------- drawing ----------------
  draw() {
    // geometry (ranges) is updated synchronously so consecutive wheel/drag events within one
    // frame build on each other; painting is deferred to the next animation frame.
    if (this.tab && this.stripEls.length === this.tab.strips.length) this._layout();
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this._drawNow(); });
  }

  _drawNow() {
    if (!this.tab) return;
    this.empty.hidden = this.tab.strips.some(s => s.traces.length);
    this._layout();
    const C = this.colors();
    this.tab.strips.forEach((s, si) => this._drawStrip(s, si, C));
    this._drawOverlays();
    this.hooks.drawn?.();
  }

  _prep(cv, g) {
    const dpr = devicePixelRatio || 1;
    if (cv.width !== Math.round(g.w * dpr) || cv.height !== Math.round(g.h * dpr)) {
      cv.width = Math.round(g.w * dpr); cv.height = Math.round(g.h * dpr);
    }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, g.w, g.h);
    return ctx;
  }

  _drawStrip(s, si, C) {
    const rec = this.stripEls[si], g = rec.geo;
    const ctx = this._prep(rec.base, g);
    const last = si === this.tab.strips.length - 1;
    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, g.w, g.h);
    ctx.font = C.font; ctx.textBaseline = 'middle';
    // x grid
    const X = this.tab.x;
    const xt = X.log ? logTicks(this.xr[0], this.xr[1], X.unit) : linTicks(this.xr[0], this.xr[1], Math.max(2, Math.floor((g.x1 - g.x0) / 90)), X.unit);
    ctx.lineWidth = 1;
    for (const t of xt) {
      const px = Math.round(this.xToPx(g, t.v)) + 0.5;
      ctx.strokeStyle = (X.log && !t.major) ? C.grid2 : C.grid;
      ctx.beginPath(); ctx.moveTo(px, g.y0); ctx.lineTo(px, g.y1); ctx.stroke();
      if (last && t.label) {
        const tw = ctx.measureText(t.label).width;
        ctx.fillStyle = C.text;
        ctx.textAlign = px + tw / 2 > g.w - 2 ? 'right' : 'center';
        ctx.fillText(t.label, ctx.textAlign === 'right' ? g.w - 2 : px, g.y1 + 13);
      }
    }
    if (last && X.label) {
      ctx.fillStyle = C.dim; ctx.textAlign = 'right';
      ctx.textAlign = 'center';
      ctx.fillText(X.label + (X.log ? '  (log)' : ''), (g.x0 + g.x1) / 2, g.y1 + 29);
    }
    // y axes
    g.units.forEach((u, k) => {
      const A = g.ax[u];
      const yt = A.log ? logTicks(A.min, A.max, u) : linTicks(A.min, A.max, Math.max(2, Math.floor((g.y1 - g.y0) / 36)), u);
      const axColor = g.units.length > 1 ? this._unitColor(s, u) : C.text;
      const axX = k === 0 ? g.x0 : g.x1 + 66 * (k - 1);
      for (const t of yt) {
        const py = Math.round(this.yToPx(g, A, t.v)) + 0.5;
        if (py < g.y0 - 1 || py > g.y1 + 1) continue;
        if (k === 0) { ctx.strokeStyle = (A.log && !t.major) ? C.grid2 : C.grid; ctx.beginPath(); ctx.moveTo(g.x0, py); ctx.lineTo(g.x1, py); ctx.stroke(); }
        if (t.label) {
          ctx.fillStyle = axColor;
          ctx.textAlign = k === 0 ? 'right' : 'left';
          ctx.fillText(t.label, k === 0 ? axX - 5 : axX + 5, py);
        }
        ctx.strokeStyle = axColor; ctx.beginPath(); ctx.moveTo(axX + (k === 0 ? -3 : 0), py); ctx.lineTo(axX + (k === 0 ? 0 : 3), py); ctx.stroke();
      }
      ctx.strokeStyle = g.units.length > 1 ? axColor : C.axis;
      ctx.beginPath(); ctx.moveTo(axX + 0.5, g.y0); ctx.lineTo(axX + 0.5, g.y1); ctx.stroke();
    });
    ctx.strokeStyle = C.axis; ctx.strokeRect(g.x0 + 0.5, g.y0 + 0.5, g.x1 - g.x0, g.y1 - g.y0);

    // traces
    ctx.save();
    ctx.beginPath(); ctx.rect(g.x0, g.y0, g.x1 - g.x0, g.y1 - g.y0); ctx.clip();
    const labels = [];
    for (const t of s.traces) {
      if (t.visible === false) continue;
      const A = g.ax[t.unit || ''];
      const selT = this.sel.trace === t;
      t.curves.forEach((c, ci) => {
        if (t.hidden?.has(ci)) return;
        ctx.strokeStyle = this.curveColor(s, t, ci);
        ctx.lineWidth = (t.width || 1.5) + (selT ? 1.5 : 0);
        ctx.setLineDash(t.dash ? [6, 4] : []);
        this._curve(ctx, g, A, c);
        if (t.points) this._points(ctx, g, A, c);
        if (this.showLabels && t.curves.length > 1 && c.label) {
          const end = this._lastVisible(g, A, c);
          if (end) labels.push({ x: end[0], y: end[1], text: c.label, color: ctx.strokeStyle });
        }
      });
    }
    ctx.setLineDash([]);
    ctx.restore();
    this._placeLabels(ctx, labels, g, C, 'end');
    this._drawMarkers(ctx, s, si, g, C);
  }

  _unitColor(s, u) { const t = s.traces.find(tt => (tt.unit || '') === u); return t ? this.traceColor(t) : '#888'; }

  _visRange(g, c) {
    if (!c.mono) return [0, c.x.length];
    return [Math.max(0, lowerBound(c.x, this.xr[0]) - 1), Math.min(c.x.length, lowerBound(c.x, this.xr[1]) + 1)];
  }

  _curve(ctx, g, A, c) {
    const { x, y } = c;
    const [i0, i1] = this._visRange(g, c);
    const w = g.x1 - g.x0;
    ctx.beginPath();
    if (c.mono && i1 - i0 > 3 * w) {
      let col = null, mn = 0, mx = 0, first = 0, lastv = 0, pen = false;
      const flush = () => {
        if (col === null) return;
        if (pen) ctx.lineTo(col, first); else ctx.moveTo(col, first);
        ctx.lineTo(col, mn); ctx.lineTo(col, mx); ctx.lineTo(col, lastv); pen = true;
      };
      for (let i = i0; i < i1; i++) {
        const px = Math.floor(this.xToPx(g, x[i])) + 0.5;
        const py = clampPx(this.yToPx(g, A, y[i]));
        if (!isFinite(py) || !isFinite(px)) { flush(); col = null; pen = false; continue; }
        if (px !== col) { flush(); col = px; mn = mx = first = lastv = py; }
        else { if (py < mn) mn = py; if (py > mx) mx = py; lastv = py; }
      }
      flush();
    } else {
      let pen = false;
      for (let i = i0; i < i1; i++) {
        const px = clampPx(this.xToPx(g, x[i])), py = clampPx(this.yToPx(g, A, y[i]));
        if (!isFinite(px) || !isFinite(py)) { pen = false; continue; }
        if (pen) ctx.lineTo(px, py); else { ctx.moveTo(px, py); pen = true; }
      }
    }
    ctx.stroke();
  }

  _points(ctx, g, A, c) {
    const [i0, i1] = this._visRange(g, c);
    if (i1 - i0 > 2000) return;
    ctx.fillStyle = ctx.strokeStyle;
    for (let i = i0; i < i1; i++) {
      const px = this.xToPx(g, c.x[i]), py = this.yToPx(g, A, c.y[i]);
      if (isFinite(px) && isFinite(py)) ctx.fillRect(px - 2, py - 2, 4, 4);
    }
  }

  _lastVisible(g, A, c) {
    const [i0, i1] = this._visRange(g, c);
    for (let i = i1 - 1; i >= i0; i--) {
      const px = this.xToPx(g, c.x[i]), py = this.yToPx(g, A, c.y[i]);
      if (px >= g.x0 && px <= g.x1 && py >= g.y0 && py <= g.y1) return [px, py];
    }
    return null;
  }

  /** labels: [{x,y,text,color}] — de-overlap vertically, draw with background. */
  _placeLabels(ctx, labels, g, C, mode) {
    if (!labels.length) return;
    ctx.font = C.font;
    const H = 14;
    labels.sort((a, b) => a.y - b.y);
    for (let i = 0; i < labels.length; i++) { labels[i].ly = Math.max(labels[i].y, i ? labels[i - 1].ly + H : g.y0 + H / 2); }
    const over = labels[labels.length - 1].ly - (g.y1 - H / 2);
    if (over > 0) for (let i = labels.length - 1; i >= 0; i--) {
      const lim = i === labels.length - 1 ? g.y1 - H / 2 : labels[i + 1].ly - H;
      labels[i].ly = Math.min(labels[i].ly, lim);
    }
    for (const L of labels) {
      const tw = ctx.measureText(L.text).width + 6;
      let lx;
      if (mode === 'end') lx = Math.min(L.x - tw - 4, g.x1 - tw - 2);
      else lx = (L.x + 8 + tw > g.x1) ? L.x - 8 - tw : L.x + 8;
      if (L.ly < g.y0 - 2 || L.ly > g.y1 + 2) continue;
      ctx.fillStyle = C.labelBg; ctx.fillRect(lx, L.ly - H / 2 + 1, tw, H - 2);
      if (mode !== 'end' || Math.abs(L.ly - L.y) > 2) {
        ctx.strokeStyle = L.color; ctx.globalAlpha = 0.5; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(L.x, L.y); ctx.lineTo(mode === 'end' ? lx + tw : (lx > L.x ? lx : lx + tw), L.ly); ctx.stroke(); ctx.globalAlpha = 1;
      }
      ctx.fillStyle = L.color; ctx.textAlign = 'left'; ctx.fillText(L.text, lx + 3, L.ly);
    }
  }

  // ---------------- markers ----------------
  /** all (strip, trace, curve) visible triples */
  *_visCurves(s) {
    for (const t of s.traces) {
      if (t.visible === false) continue;
      for (let ci = 0; ci < t.curves.length; ci++) if (!t.hidden?.has(ci)) yield [t, ci, t.curves[ci]];
    }
  }

  findTrace(id) {
    for (let si = 0; si < this.tab.strips.length; si++) {
      const t = this.tab.strips[si].traces.find(tt => tt.id === id);
      if (t) return [si, t];
    }
    return [-1, null];
  }

  pointPos(m) {
    const [si, t] = this.findTrace(m.traceId);
    if (!t) return null;
    const c = t.curves[m.ci];
    if (!c) return null;
    let x = m.x, y;
    if (c.mono || m.i === undefined) y = valueAt(c, x);
    else { const i = Math.min(m.i, c.x.length - 1); x = c.x[i]; y = c.y[i]; }
    return { si, t, c, x, y };
  }

  _drawMarkers(ctx, s, si, g, C) {
    const M = this.tab.markers;
    ctx.font = C.font;
    const xu = this.tab.x.unit;
    // vertical markers
    const vms = M.filter(m => m.type === 'v').sort((a, b) => a.x - b.x);
    for (const m of vms) {
      const px = Math.round(this.xToPx(g, m.x)) + 0.5;
      if (!(px >= g.x0 - 1 && px <= g.x1 + 1)) continue;
      const hot = this.hover === m || this.sel.marker === m;
      ctx.strokeStyle = C.marker; ctx.lineWidth = hot ? 2 : 1; ctx.setLineDash([5, 3]);
      ctx.beginPath(); ctx.moveTo(px, g.y0); ctx.lineTo(px, g.y1); ctx.stroke(); ctx.setLineDash([]);
      const labels = [];
      let nlab = 0;
      for (const [t, ci, c] of this._visCurves(s)) {
        const A = g.ax[t.unit || ''];
        const yv = valueAt(c, m.x);
        if (!isFinite(yv)) continue;
        const py = this.yToPx(g, A, yv);
        if (!(py >= g.y0 && py <= g.y1)) continue;
        const col = this.curveColor(s, t, ci);
        ctx.fillStyle = col; ctx.beginPath(); ctx.arc(px, py, 3, 0, 7); ctx.fill();
        if (nlab++ < 40) labels.push({ x: px, y: py, color: col, text: eng(yv, 4, t.unit) + (t.curves.length > 1 && c.label && !this.showLabels ? `  ${c.label}` : '') });
      }
      this._placeLabels(ctx, labels, g, C, 'side');
      if (si === 0) {
        const txt = `${m.name}  ${eng(m.x, 5, xu)}`;
        ctx.font = C.bold;
        const tw = ctx.measureText(txt).width + 8;
        const bx = Math.min(Math.max(px - tw / 2, 2), g.w - tw - 2);
        ctx.fillStyle = C.marker; ctx.fillRect(bx, 2, tw, 15);
        ctx.fillStyle = C.bg; ctx.textAlign = 'left'; ctx.fillText(txt, bx + 4, 10);
        ctx.font = C.font;
      }
    }
    // deltas between adjacent vertical markers (top strip only)
    if (si === 0) for (let k = 1; k < vms.length; k++) {
      const a = vms[k - 1], b = vms[k];
      const pa = this.xToPx(g, a.x), pb = this.xToPx(g, b.x);
      if (!isFinite(pa) || !isFinite(pb)) continue;
      const dx = b.x - a.x;
      let txt = `Δ ${eng(dx, 4, xu)}`;
      if (xu === 's' && dx) txt += `  (${eng(1 / dx, 4, 'Hz')})`;
      if (this.tab.x.log && a.x > 0) txt = `× ${(b.x / a.x).toPrecision(4)}`;
      const y = 26;
      ctx.strokeStyle = C.marker; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(pa, y); ctx.lineTo(pb, y); ctx.stroke();
      const tw = ctx.measureText(txt).width + 6, mid = (pa + pb) / 2;
      ctx.fillStyle = C.labelBg; ctx.fillRect(mid - tw / 2, y - 7, tw, 14);
      ctx.fillStyle = C.marker; ctx.textAlign = 'center'; ctx.fillText(txt, mid, y);
    }
    // horizontal markers of this strip
    const hms = M.filter(m => m.type === 'h' && m.strip === s.id);
    for (const m of hms) {
      const A = g.ax[m.unit] || g.ax[g.units[0]];
      const py = Math.round(this.yToPx(g, A, m.y)) + 0.5;
      if (!(py >= g.y0 - 1 && py <= g.y1 + 1)) continue;
      const hot = this.hover === m || this.sel.marker === m;
      ctx.strokeStyle = C.hmarker; ctx.lineWidth = hot ? 2 : 1; ctx.setLineDash([5, 3]);
      ctx.beginPath(); ctx.moveTo(g.x0, py); ctx.lineTo(g.x1, py); ctx.stroke(); ctx.setLineDash([]);
      const txt = `${m.name} ${eng(m.y, 4, A.unit)}`;
      const tw = ctx.measureText(txt).width + 8;
      ctx.fillStyle = C.hmarker; ctx.fillRect(g.x0 + 2, py - 15, tw, 14);
      ctx.fillStyle = C.bg; ctx.textAlign = 'left'; ctx.fillText(txt, g.x0 + 6, py - 8);
      let n = 0;
      for (const [t, ci, c] of this._visCurves(s)) {
        if ((t.unit || '') !== A.unit) continue;
        for (const cr of crossingsAt(c, m.y, 12)) {
          const px = this.xToPx(g, cr.x);
          if (!(px >= g.x0 && px <= g.x1)) continue;
          const col = this.curveColor(s, t, ci);
          ctx.fillStyle = col; ctx.beginPath(); ctx.arc(px, py, 3, 0, 7); ctx.fill();
          if (n++ < 30) {
            const lt = eng(cr.x, 4, this.tab.x.unit);
            const lw = ctx.measureText(lt).width + 6;
            const ly = py + 10 + (n % 2) * 13;
            ctx.fillStyle = C.labelBg; ctx.fillRect(px - lw / 2, ly - 6, lw, 13);
            ctx.fillStyle = col; ctx.textAlign = 'center'; ctx.fillText(lt, px, ly);
          }
        }
      }
    }
    // point markers living in this strip
    const pms = M.filter(m => m.type === 'p');
    const pos = {};
    for (const m of pms) {
      const p = this.pointPos(m);
      if (!p) continue;
      pos[m.name] = p;
      if (p.si !== si || !isFinite(p.y)) continue;
      const A = g.ax[p.t.unit || ''];
      const px = this.xToPx(g, p.x), py = this.yToPx(g, A, p.y);
      if (!(px >= g.x0 - 2 && px <= g.x1 + 2 && py >= g.y0 - 2 && py <= g.y1 + 2)) continue;
      const col = this.curveColor(s, p.t, m.ci);
      const hot = this.hover === m || this.sel.marker === m;
      ctx.strokeStyle = col; ctx.lineWidth = hot ? 2.5 : 1.5;
      ctx.beginPath(); ctx.arc(px, py, 6, 0, 7); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(px - 10, py); ctx.lineTo(px - 4, py); ctx.moveTo(px + 4, py); ctx.lineTo(px + 10, py);
      ctx.moveTo(px, py - 10); ctx.lineTo(px, py - 4); ctx.moveTo(px, py + 4); ctx.lineTo(px, py + 10); ctx.stroke();
      const lines = [`${m.name}${p.t.curves.length > 1 && p.c.label ? '  ' + p.c.label : ''}`, `x ${eng(p.x, 5, this.tab.x.unit)}`, `y ${eng(p.y, 5, p.t.unit)}`];
      const tw = Math.max(...lines.map(l => ctx.measureText(l).width)) + 10;
      let bx = px + 12, by = py - 46;
      if (bx + tw > g.x1) bx = px - 12 - tw;
      if (by < g.y0) by = py + 12;
      ctx.fillStyle = C.labelBg; ctx.fillRect(bx, by, tw, 42);
      ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.strokeRect(bx + 0.5, by + 0.5, tw - 1, 41);
      ctx.fillStyle = col; ctx.textAlign = 'left';
      lines.forEach((l, k) => ctx.fillText(l, bx + 5, by + 8 + k * 13));
    }
    // A/B delta box (drawn in B's strip)
    const A_ = pms.find(m => m.name === 'A'), B_ = pms.find(m => m.name === 'B');
    if (A_ && B_ && pos.A && pos.B && pos.B.si === si) {
      const a = pos.A, b = pos.B;
      const dx = b.x - a.x, dy = b.y - a.y;
      const lines = ['A → B', `Δx ${eng(dx, 5, this.tab.x.unit)}`, `Δy ${eng(dy, 5, a.t.unit === b.t.unit ? b.t.unit : '')}`];
      if (this.tab.x.log && a.x > 0 && b.x > 0 && a.x !== b.x) lines.push(`slope ${eng(dy / Math.log10(b.x / a.x), 4, '')} ${a.t.unit === b.t.unit ? b.t.unit : ''}/dec`);
      else if (dx) lines.push(`slope ${eng(dy / dx, 4, '')}`);
      if (this.tab.x.unit === 's' && dx) lines.push(`1/Δx ${eng(1 / Math.abs(dx), 4, 'Hz')}`);
      const tw = Math.max(...lines.map(l => ctx.measureText(l).width)) + 12;
      const bx = g.x1 - tw - 6, by = g.y0 + 6;
      ctx.fillStyle = C.labelBg; ctx.fillRect(bx, by, tw, lines.length * 13 + 6);
      ctx.strokeStyle = C.marker; ctx.strokeRect(bx + 0.5, by + 0.5, tw - 1, lines.length * 13 + 5);
      ctx.fillStyle = C.marker; ctx.textAlign = 'left';
      lines.forEach((l, k) => ctx.fillText(l, bx + 6, by + 10 + k * 13));
      if (pos.A.si === si) {
        const gA = g.ax[a.t.unit || ''], gB = g.ax[b.t.unit || ''];
        ctx.setLineDash([3, 3]); ctx.strokeStyle = C.marker;
        ctx.beginPath(); ctx.moveTo(this.xToPx(g, a.x), this.yToPx(g, gA, a.y)); ctx.lineTo(this.xToPx(g, b.x), this.yToPx(g, gB, b.y)); ctx.stroke(); ctx.setLineDash([]);
      }
    }
  }

  // ---------------- overlay: tracking cursor, zoom box ----------------
  _drawOverlays() {
    const C = this.colors();
    this.tab.strips.forEach((s, si) => {
      const rec = this.stripEls[si], g = rec.geo;
      if (!g) return;
      const ctx = this._prep(rec.over, g);
      const m = this.mouse;
      if (m && this.tab.x && m.px >= g.x0 && m.px <= g.x1) {
        ctx.strokeStyle = C.dim; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
        const px = Math.round(m.px) + 0.5;
        ctx.beginPath(); ctx.moveTo(px, g.y0); ctx.lineTo(px, g.y1); ctx.stroke();
        if (m.si === si && m.py >= g.y0 && m.py <= g.y1) { const py = Math.round(m.py) + 0.5; ctx.beginPath(); ctx.moveTo(g.x0, py); ctx.lineTo(g.x1, py); ctx.stroke(); }
        ctx.setLineDash([]);
      }
      if (m && m.si === si && m.snap) {
        const sn = m.snap;
        ctx.strokeStyle = sn.color; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(sn.px, sn.py, 5, 0, 7); ctx.stroke();
      }
      const d = this.drag;
      if (d && d.kind === 'box' && d.si === si) {
        const x0 = Math.min(d.px0, d.px), x1 = Math.max(d.px0, d.px);
        let y0 = Math.min(d.py0, d.py), y1 = Math.max(d.py0, d.py);
        const mode = this._boxMode(d);
        if (mode === 'x') { y0 = g.y0; y1 = g.y1; }
        const bx0 = mode === 'y' ? g.x0 : x0, bx1 = mode === 'y' ? g.x1 : x1;
        ctx.fillStyle = 'rgba(128,160,255,0.12)'; ctx.strokeStyle = 'rgba(128,160,255,0.8)';
        ctx.fillRect(bx0, y0, bx1 - bx0, y1 - y0); ctx.strokeRect(bx0 + 0.5, y0 + 0.5, bx1 - bx0, y1 - y0);
      }
    });
  }

  _boxMode(d) {
    const w = Math.abs(d.px - d.px0), h = Math.abs(d.py - d.py0);
    if (d.shift || h < 6) return 'x';
    if (w < 6) return 'y';
    return 'xy';
  }

  /** nearest visible curve to a mouse position in strip si */
  nearest(si, px, py, maxDist = 40) {
    const s = this.tab.strips[si], g = this.stripEls[si].geo;
    if (!g) return null;
    let best = null;
    const xv = this.pxToX(g, px);
    for (const [t, ci, c] of this._visCurves(s)) {
      const A = g.ax[t.unit || ''];
      if (c.mono) {
        const yv = valueAt(c, xv);
        if (!isFinite(yv)) continue;
        const ypx = this.yToPx(g, A, yv);
        const d = Math.abs(ypx - py);
        if (d < maxDist && (!best || d < best.dist)) best = { t, ci, c, x: xv, y: yv, px, py: ypx, dist: d };
      } else {
        for (let i = 0; i < c.x.length; i++) {
          const qx = this.xToPx(g, c.x[i]), qy = this.yToPx(g, A, c.y[i]);
          const d = Math.hypot(qx - px, qy - py);
          if (d < maxDist && (!best || d < best.dist)) best = { t, ci, c, x: c.x[i], y: c.y[i], i, px: qx, py: qy, dist: d };
        }
      }
    }
    if (best) best.color = this.curveColor(s, best.t, best.ci);
    return best;
  }

  markerAt(si, px, py) {
    const g = this.stripEls[si]?.geo;
    if (!g) return null;
    const s = this.tab.strips[si];
    for (const m of this.tab.markers) {
      if (m.type !== 'p') continue;
      const p = this.pointPos(m);
      if (!p || p.si !== si) continue;
      const A = g.ax[p.t.unit || ''];
      if (Math.hypot(this.xToPx(g, p.x) - px, this.yToPx(g, A, p.y) - py) < 9) return m;
    }
    for (const m of this.tab.markers) {
      if (m.type === 'h' && m.strip === s.id) {
        const A = g.ax[m.unit] || g.ax[g.units[0]];
        if (Math.abs(this.yToPx(g, A, m.y) - py) < 5 && px >= g.x0) return m;
      }
    }
    for (const m of this.tab.markers) {
      if (m.type === 'v' && Math.abs(this.xToPx(g, m.x) - px) < 5 && (py >= g.y0 || si === 0)) return m;
    }
    return null;
  }

  // ---------------- interaction ----------------
  _bindCanvas(cv, si) {
    const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    cv.addEventListener('pointermove', (e) => {
      const [px, py] = pos(e);
      const g = this.stripEls[si].geo;
      if (this.drag) { this._dragMove(e, si, px, py); return; }
      this.mouse = { si, px, py };
      const mk = this.markerAt(si, px, py);
      if (mk !== this.hover) { this.hover = mk; this.draw(); }
      cv.style.cursor = mk ? (mk.type === 'v' ? 'ew-resize' : mk.type === 'h' ? 'ns-resize' : 'move')
        : (px < g.x0 || px > g.x1) ? 'ns-resize' : (py > g.y1 && si === this.tab.strips.length - 1) ? 'ew-resize' : 'crosshair';
      const sn = (px >= g.x0 && px <= g.x1) ? this.nearest(si, px, py) : null;
      this.mouse.snap = sn;
      this._status(si, px, py, sn);
      this._drawOverlays();
    });
    cv.addEventListener('pointerleave', () => { if (!this.drag) { this.mouse = null; this.tip.hidden = true; this._drawOverlays(); } });
    cv.addEventListener('pointerdown', (e) => {
      const [px, py] = pos(e);
      const g = this.stripEls[si].geo;
      try { cv.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
      this.root.focus?.();
      if (e.button === 1 || (e.button === 0 && e.altKey)) { e.preventDefault(); this.drag = { kind: 'pan', si, px0: px, py0: py, x: this._snapX(), ax: this._snapAxes(si) }; return; }
      if (e.button !== 0) return;
      const mk = this.markerAt(si, px, py);
      if (mk) { this.sel.marker = mk; this.sel.trace = null; this.drag = { kind: 'marker', m: mk, si }; this.draw(); return; }
      if (px < g.x0 || px > g.x1) {
        const k = px < g.x0 ? 0 : Math.min(g.units.length - 1, 1 + Math.floor((px - g.x1) / 66));
        this.drag = { kind: 'pany', si, py0: py, ax: this._snapAxes(si), unit: g.units[k] }; return;
      }
      if (py > g.y1 && si === this.tab.strips.length - 1) { this.drag = { kind: 'panx', si, px0: px, x: this._snapX() }; return; }
      this.drag = { kind: 'box', si, px0: px, py0: py, px, py, shift: e.shiftKey };
    });
    cv.addEventListener('pointerup', (e) => {
      const [px, py] = pos(e);
      const d = this.drag; this.drag = null;
      if (!d) return;
      if (d.kind === 'box') {
        const moved = Math.abs(px - d.px0) > 4 || Math.abs(py - d.py0) > 4;
        if (moved) this._zoomBox(d);
        else {
          const sn = this.nearest(si, px, py, 8);
          this.sel.trace = sn ? sn.t : null; this.sel.marker = null;
          this.buildLegends(); this.draw();
          this.hooks.picked?.(sn);
        }
        this._drawOverlays();
      } else if (d.kind === 'marker') this.hooks.changed?.('marker');
      else if (d.kind.startsWith('pan')) this.hooks.changed?.('view');
    });
    cv.addEventListener('dblclick', (e) => {
      const [px, py] = pos(e);
      const g = this.stripEls[si].geo;
      const mk = this.markerAt(si, px, py);
      if (mk) { this.hooks.editMarker?.(mk); return; }
      if (px < g.x0 || px > g.x1) { this.fitY(si); return; }
      if (py > g.y1) { this.fitX(); return; }
    });
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [px, py] = pos(e);
      const g = this.stripEls[si].geo;
      const f = e.deltaY > 0 ? 1.25 : 1 / 1.25;
      if (e.ctrlKey) { this._panX(g, (e.deltaY > 0 ? 1 : -1) * (g.x1 - g.x0) * 0.1); }
      else if (e.shiftKey || px < g.x0 || px > g.x1) this._zoomY(si, py, f);
      else this._zoomX(g, px, f);
      this.draw(); this.hooks.changed?.('view');
    }, { passive: false });
    cv.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const [px, py] = pos(e);
      const g = this.stripEls[si].geo;
      this.hooks.canvasMenu?.(e, { si, px, py, x: this.pxToX(g, px), marker: this.markerAt(si, px, py), near: this.nearest(si, px, py, 10) });
    });
  }

  _status(si, px, py, sn) {
    const g = this.stripEls[si].geo;
    const xv = this.pxToX(g, px);
    const A = g.ax[g.units[0]];
    let txt = `x ${eng(xv, 5, this.tab.x.unit)}   y ${eng(this.pxToY(g, A, py), 4, A.unit)}`;
    if (sn) {
      const nm = (sn.t.label || sn.t.expr) + (sn.c.label ? ` [${sn.c.label}]` : '');
      txt += `   │ ${nm} = ${eng(sn.y, 5, sn.t.unit)} @ ${eng(sn.x, 5, this.tab.x.unit)}`;
      const r = this.root.getBoundingClientRect(), cr = this.stripEls[si].over.getBoundingClientRect();
      this.tip.hidden = false;
      this.tip.style.borderColor = sn.color;
      this.tip.innerHTML = `<b style="color:${sn.color}">${escapeHtml(nm)}</b><br>${eng(sn.y, 5, sn.t.unit)} @ ${eng(sn.x, 5, this.tab.x.unit)}`;
      let tx = cr.left - r.left + sn.px + 14, ty = cr.top - r.top + sn.py + 12;
      if (tx + 240 > r.width) tx -= 260;
      this.tip.style.left = tx + 'px'; this.tip.style.top = ty + 'px';
    } else this.tip.hidden = true;
    this.hooks.status?.(txt);
  }

  _snapX() { return { ...this.tab.x, min: this.xr[0], max: this.xr[1] }; }
  _snapAxes(si) {
    const g = this.stripEls[si].geo, out = {};
    for (const u of g.units) out[u] = { min: g.ax[u].min, max: g.ax[u].max };
    return out;
  }

  _setX(min, max) { const X = this.tab.x; X.min = min; X.max = max; X.auto = false; }

  _zoomBox(d) {
    const g = this.stripEls[d.si].geo;
    const mode = this._boxMode(d);
    if (mode !== 'y') {
      const a = this.pxToX(g, Math.min(d.px0, d.px)), b = this.pxToX(g, Math.max(d.px0, d.px));
      if (b > a) this._setX(a, b);
    }
    if (mode !== 'x') {
      const s = this.tab.strips[d.si];
      for (const u of g.units) {
        const A = g.ax[u];
        const lo = this.pxToY(g, A, Math.max(d.py0, d.py)), hi = this.pxToY(g, A, Math.min(d.py0, d.py));
        Object.assign(s.axes[u], { min: lo, max: hi, auto: false });
      }
    }
    this.draw(); this.hooks.changed?.('view');
  }

  _zoomX(g, px, f) {
    const a = this.fx(this.xr[0]), b = this.fx(this.xr[1]);
    const c = this.fx(this.pxToX(g, px));
    this._setX(this.ifx(c - (c - a) * f), this.ifx(c + (b - c) * f));
  }
  _panX(g, dpx) {
    const a = this.fx(this.xr[0]), b = this.fx(this.xr[1]);
    const d = dpx / (g.x1 - g.x0) * (b - a);
    this._setX(this.ifx(a + d), this.ifx(b + d));
  }
  _zoomY(si, py, f) {
    const s = this.tab.strips[si], g = this.stripEls[si].geo;
    for (const u of g.units) {
      const A = g.ax[u];
      const c = A.f(this.pxToY(g, A, py));
      Object.assign(s.axes[u], { min: A.if(c - (c - A.fmin) * f), max: A.if(c + (A.fmax - c) * f), auto: false });
    }
  }

  _dragMove(e, si, px, py) {
    const d = this.drag;
    const g = this.stripEls[d.si].geo;
    if (d.kind === 'box') { d.px = px; d.py = py; this.mouse = { si, px, py }; this._drawOverlays(); return; }
    if (d.kind === 'marker') {
      const m = d.m;
      if (m.type === 'v') m.x = this.pxToX(g, Math.max(g.x0, Math.min(g.x1, px)));
      else if (m.type === 'h') { const A = g.ax[m.unit] || g.ax[g.units[0]]; m.y = this.pxToY(g, A, Math.max(g.y0, Math.min(g.y1, py))); }
      else if (m.type === 'p') {
        const p = this.pointPos(m);
        if (p && p.c.mono) m.x = Math.max(p.c.x[0], Math.min(p.c.x[p.c.x.length - 1], this.pxToX(g, px)));
        else if (p) {
          // non-monotonic curve: follow nearest point of the same curve
          const A = g.ax[p.t.unit || '']; let bi = 0, bd = Infinity;
          for (let i = 0; i < p.c.x.length; i++) { const dd = Math.hypot(this.xToPx(g, p.c.x[i]) - px, this.yToPx(g, A, p.c.y[i]) - py); if (dd < bd) { bd = dd; bi = i; } }
          m.i = bi; m.x = p.c.x[bi];
        }
      }
      this.draw(); this.hooks.markersMoved?.();
      return;
    }
    if (d.kind === 'pan' || d.kind === 'panx') {
      const a = this.fx(d.x.min), b = this.fx(d.x.max);
      const dx = (px - d.px0) / (g.x1 - g.x0) * (b - a);
      this._setX(this.ifx(a - dx), this.ifx(b - dx));
    }
    if (d.kind === 'pan' || d.kind === 'pany') {
      const s = this.tab.strips[d.si];
      for (const u of g.units) {
        if (d.kind === 'pany' && u !== d.unit) continue;
        const A = g.ax[u], s0 = d.ax[u];
        const fa = A.f(s0.min), fb = A.f(s0.max);
        const dy = (py - d.py0) / (g.y1 - g.y0) * (fb - fa);
        Object.assign(s.axes[u], { min: A.if(fa + dy), max: A.if(fb + dy), auto: false });
      }
    }
    this.draw();
  }

  // ---------------- public commands ----------------
  fitAll() { this.tab.x.auto = true; for (const s of this.tab.strips) for (const u in s.axes) s.axes[u].auto = true; this.draw(); this.hooks.changed?.('view'); }
  fitX() { this.tab.x.auto = true; this.draw(); this.hooks.changed?.('view'); }
  fitY(si) {
    const list = si === undefined ? this.tab.strips : [this.tab.strips[si]];
    for (const s of list) for (const u in s.axes) s.axes[u].auto = true;
    this.draw(); this.hooks.changed?.('view');
  }
  zoomXBy(f) { const g = this.stripEls[0]?.geo; if (!g) return; this._zoomX(g, (g.x0 + g.x1) / 2, f); this.draw(); this.hooks.changed?.('view'); }

  /** current mouse in data coords */
  mouseData() {
    const m = this.mouse;
    if (!m) return null;
    const g = this.stripEls[m.si]?.geo;
    if (!g) return null;
    const A = g.ax[g.units[0]];
    return { si: m.si, x: this.pxToX(g, m.px), y: this.pxToY(g, A, m.py), unit: A.unit, snap: m.snap || this.nearest(m.si, m.px, m.py, 1e9) };
  }

  /** PNG of all strips stacked, with legends drawn as text */
  exportPNG() {
    const C = this.colors();
    const dpr = devicePixelRatio || 1;
    const parts = this.stripEls.map((r, si) => ({ r, s: this.tab.strips[si] }));
    const W = Math.max(...parts.map(p => p.r.base.width));
    const LH = Math.round(18 * dpr);
    const H = parts.reduce((a, p) => a + p.r.base.height + LH, 0);
    const out = document.createElement('canvas'); out.width = W; out.height = H;
    const ctx = out.getContext('2d');
    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, H);
    let y = 0;
    for (const { r, s } of parts) {
      ctx.font = `${12 * dpr}px ${getComputedStyle(document.documentElement).getPropertyValue('--num')}`;
      ctx.textBaseline = 'middle';
      let x = 70 * dpr;
      for (const t of s.traces) {
        if (t.visible === false) continue;
        ctx.fillStyle = this.traceColor(t);
        ctx.fillRect(x, y + LH / 2 - 4 * dpr, 10 * dpr, 8 * dpr); x += 14 * dpr;
        const txt = (t.label || t.expr) + (t.curves.length > 1 ? ` ×${t.curves.length}` : '');
        ctx.fillStyle = C.text; ctx.fillText(txt, x, y + LH / 2); x += ctx.measureText(txt).width + 18 * dpr;
      }
      y += LH;
      ctx.drawImage(r.base, 0, y); y += r.base.height;
    }
    return out;
  }
}

export function escapeHtml(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
