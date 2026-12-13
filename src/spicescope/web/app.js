// spicescope — application shell: results browser, tabs/strips/traces model, markers table,
// calculator, reload / auto-reload, session persistence.
import { parseRaw, buildPlots } from './raw.js';
import { evaluate, FUNCS_HELP } from './expr.js';
import { eng, parseEng } from './fmt.js';
import { Graph, PALETTE, valueAt, crossingsAt, escapeHtml as esc } from './graph.js';

const $ = (s) => document.querySelector(s);
const SKEY = 'spicescope.session.v1';
const CLIENT = Math.random().toString(36).slice(2);   // this window, for the server's idle shutdown

// ---------------------------------------------------------------- state
const S = {
  datasets: new Map(),           // path -> {path,name,mtime,size,plots,changed,error}
  tabs: [], active: 0, activeStrip: 0,
  addMode: 'append', autoReload: false, theme: 'dark', labels: true,
  sel: null,                     // {path,key} selected plot in browser
  selSigs: new Set(), lastSig: null,
  calcHist: [], cwd: '', lastDir: '', recentDirs: [], internals: false,
};
let uid = Date.now() % 100000;
const nid = (p) => p + (uid++).toString(36);

const graph = new Graph($('#graph'), {
  changed: (kind) => { if (kind === 'view') saveSoon(); else save(); updateMarkerTable(); },
  markersMoved: () => updateMarkerTable(),
  drawn: () => {},
  selectStrip: (si) => { S.activeStrip = si; },
  status: (t) => { $('#stCursor').textContent = t; },
  traceMenu: (e, si, t) => traceMenu(e, si, t),
  canvasMenu: (e, info) => canvasMenu(e, info),
  editTrace: (t) => editTrace(t),
  editMarker: (m) => editMarker(m),
  drop: (e, si) => onDrop(e, si),
  picked: () => {},
});

const tab = () => S.tabs[S.active];

// ---------------------------------------------------------------- server
async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  if (!r.ok) throw new Error((await r.text()) || r.statusText);
  return r;
}

function msg(text, kind = '') {
  const el = $('#stMsg'); el.textContent = text; el.className = kind;
  clearTimeout(msg._t); msg._t = setTimeout(() => { if (el.textContent === text) el.textContent = ''; }, kind === 'err' ? 12000 : 5000);
}

// ---------------------------------------------------------------- datasets
async function loadDataset(path) {
  let ds = S.datasets.get(path);
  if (!ds) { ds = { path, name: path.split('/').pop(), plots: null, changed: false }; S.datasets.set(path, ds); }
  ds.loading = true; renderResults();
  try {
    const r = await api('/api/raw?path=' + encodeURIComponent(path));
    const buf = await r.arrayBuffer();
    const parsed = parseRaw(buf);
    if (!parsed.plots.length) throw new Error('no plots found (not an ngspice raw file?)');
    ds.plots = buildPlots(parsed);
    ds.mtime = +r.headers.get('X-Mtime'); ds.size = +r.headers.get('X-Size');
    ds.path = r.headers.get('X-Path') ? decodeURIComponent(r.headers.get('X-Path')) : path;
    ds.changed = false; ds.pending = null; ds.error = null;
  } catch (e) {
    ds.error = e.message;
    msg(`${ds.name}: ${e.message}`, 'err');
  }
  ds.loading = false;
  return ds;
}

async function openPaths(paths, { select = true } = {}) {
  let last = null;
  for (const p of paths) {
    const ds = await loadDataset(p);
    if (ds.plots) last = ds;
    const dir = p.replace(/\/[^/]*$/, '');
    if (dir) { S.lastDir = dir; S.recentDirs = [dir, ...S.recentDirs.filter(d => d !== dir)].slice(0, 12); }
  }
  if (select && last) selectPlot(last.path, pickDefaultPlot(last).key);
  recomputeAll(); renderResults(); save();
}

/** spicescope --plot: each entry is one strip, ';' separates traces sharing that strip */
function plotFromCli(paths, strips) {
  if (!strips?.length || !paths?.length) return;
  const ds = S.datasets.get(paths[paths.length - 1]);
  if (!ds?.plots) return;
  const src = { path: ds.path, key: pickDefaultPlot(ds).key };
  const name = ds.name.replace(/\.raw$/i, '');
  const cur = tab();
  if (cur && !cur.strips.some(s => s.traces.length)) cur.name = name; else { newTab(name); S.active = S.tabs.length - 1; }
  S.activeStrip = 0;
  strips.forEach((st, k) => {
    const items = st.split(';').map(e => e.trim()).filter(Boolean).map(expr => ({ expr, sources: [src] }));
    if (items.length) addTraces(items.slice(0, 1), k === 0 ? 'append' : 'strip');
    if (items.length > 1) addTraces(items.slice(1), 'append');
  });
}

function pickDefaultPlot(ds) { return ds.plots.find(p => p.npoints > 1) || ds.plots[0]; }

function closeDataset(path) {
  S.datasets.delete(path);
  if (S.sel?.path === path) S.sel = null;
  recomputeAll(); renderResults(); renderSignals(); save();
}

async function reloadAll(onlyChanged = false) {
  const list = [...S.datasets.values()].filter(d => !onlyChanged || d.changed);
  if (!list.length) { msg('nothing to reload'); return; }
  const btn = $('#bReload'); btn.disabled = true;
  const t0 = performance.now();
  for (const ds of list) await loadDataset(ds.path);
  btn.disabled = false;
  recomputeAll(); renderResults(); renderSignals(); updateReloadBadge();
  msg(`reloaded ${list.length} file${list.length > 1 ? 's' : ''} in ${Math.round(performance.now() - t0)} ms`, 'ok');
}

function updateReloadBadge() {
  const n = [...S.datasets.values()].filter(d => d.changed).length;
  const b = $('#reloadBadge'); b.hidden = !n; b.textContent = n;
  $('#bReload').classList.toggle('changed', n > 0);
  $('#bReload').title = n ? `${n} file(s) changed on disk — click to reload  [R]` : 'Reload all files from disk, keep traces, zoom and markers  [R]';
}

let pollSeq = 0, polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const paths = [...S.datasets.keys()];
    const r = await (await api('/api/poll', { paths, since: pollSeq, client: CLIENT })).json();
    for (const [seq, ps, pl] of r.opens || []) { pollSeq = Math.max(pollSeq, seq); await openFromCli(ps, pl); }
    pollSeq = Math.max(pollSeq, r.seq || 0);
    const toReload = [];
    for (const ds of S.datasets.values()) {
      const st = r.stats?.[ds.path];
      if (!st || ds.loading || ds.mtime === undefined) continue;
      if (st.mtime !== ds.mtime || st.size !== ds.size) {
        const key = st.mtime + ':' + st.size;
        if (ds.pending === key) { // stable for two polls -> writer finished
          if (S.autoReload) toReload.push(ds); else if (!ds.changed) { ds.changed = true; renderResults(); updateReloadBadge(); }
        }
        ds.pending = key;
      }
    }
    if (toReload.length) {
      for (const ds of toReload) await loadDataset(ds.path);
      recomputeAll(); renderResults(); renderSignals(); updateReloadBadge();
      msg(`auto-reloaded ${toReload.map(d => d.name).join(', ')}`, 'ok');
    }
    $('#stMsg').classList.remove('offline');
  } catch (e) {
    msg('The spicescope server stopped. Run spicescope again to reconnect.', 'err');
  }
  polling = false;
}

// ---------------------------------------------------------------- traces
function getPlot(src) {
  const ds = S.datasets.get(src.path);
  if (!ds?.plots) return null;
  return ds.plots.find(p => p.key === src.key) || ds.plots.find(p => p.plotname === src.key.replace(/ #\d+$/, '')) || null;
}

/** labels that tell files apart: strip common prefix/suffix of basenames */
function fileLabels(paths) {
  const names = paths.map(p => p.split('/').pop().replace(/\.raw$/i, ''));
  if (new Set(names).size < names.length) {
    const parts = paths.map(p => p.split('/'));
    const n = Math.min(...parts.map(a => a.length));
    for (let k = 2; k <= n; k++) {
      const lab = parts.map(a => a.slice(-k, -1).join('/'));
      if (new Set(lab).size === lab.length) return lab.map((l, i) => l + '/' + names[i]);
    }
    return paths;
  }
  if (names.length < 2) return names;
  let pre = 0; while (names.every(n => n[pre] === names[0][pre]) && pre < names[0].length) pre++;
  let suf = 0; while (names.every(n => n[n.length - 1 - suf] === names[0][names[0].length - 1 - suf]) && suf < names[0].length - pre) suf++;
  return names.map(n => n.slice(pre, n.length - suf) || n);
}

function isMono(x) { for (let i = 1; i < x.length; i++) if (x[i] < x[i - 1]) return false; return true; }

function computeTrace(tb, t) {
  t.curves = []; t.error = null; t.unit = t.unit || '';
  const multi = t.sources.length > 1;
  const flabels = multi ? fileLabels(t.sources.map(s => s.path)) : [];
  let unitSet = false;
  t.sources.forEach((src, k) => {
    const plot = getPlot(src);
    if (!plot) { t.error = `${src.path.split('/').pop()}: plot "${src.key}" not loaded`; return; }
    let v;
    try { v = evaluate(t.expr, plot); } catch (e) { t.error = e.message; return; }
    if (typeof v === 'number') { const n = plot.npoints; v = { re: new Float64Array(n).fill(v), im: null, seg: false, u: '' }; }
    if (v.seg) { t.error = 'gives one number per curve — use Eval in the calculator'; return; }
    let xv = plot.data[0].re, xu = plot.vars[0].unit, xl = plot.vars[0].name;
    if (tb.xExpr) {
      try { const xr = evaluate(tb.xExpr, plot); if (typeof xr === 'number' || xr.seg) throw new Error('x expression must be a waveform'); xv = xr.re; xu = xr.u; xl = tb.xExpr; }
      catch (e) { t.error = 'x: ' + e.message; return; }
    }
    t.cplx = !!v.im;
    const y = v.im ? v.re.map((r, i) => Math.hypot(r, v.im[i])) : v.re;
    if (!unitSet) { t.unit = v.u || ''; unitSet = true; }
    if (!tb.x.unit && !tb.x.label) { tb.x.unit = xu; tb.x.label = xl; }
    plot.segments.forEach(([s, e], j) => {
      const x = xv.subarray(s, e);
      const lab = [multi ? flabels[k] : '', plot.segLabels[j]].filter(Boolean).join(' ');
      t.curves.push({ x, y: y.subarray(s, e), label: lab, mono: isMono(x) });
    });
  });
  t.srcLabel = t.sources.map(s => s.path.split('/').pop() + ' › ' + s.key).join('\n');
}

function recomputeTab(tb) { for (const s of tb.strips) for (const t of s.traces) computeTrace(tb, t); }
function recomputeAll() {
  for (const tb of S.tabs) recomputeTab(tb);
  graph.buildLegends(); graph.draw(); updateMarkerTable(); renderTabs();
}

function newTab(name) {
  const tb = { id: nid('T'), name: name || `Graph ${S.tabs.length + 1}`, x: { auto: true, log: false, unit: '', label: '' }, xExpr: '', strips: [newStrip()], markers: [] };
  S.tabs.push(tb);
  return tb;
}
function newStrip() { return { id: nid('s'), traces: [], axes: {}, weight: 1 }; }

function nextColor(tb) {
  const used = new Set(tb.strips.flatMap(s => s.traces.map(t => t.colorIdx)));
  for (let i = 0; i < 64; i++) if (!used.has(i)) return i;
  return 0;
}

function activateTab(i) {
  S.active = Math.max(0, Math.min(S.tabs.length - 1, i));
  S.activeStrip = Math.min(S.activeStrip, tab().strips.length - 1);
  graph.setTab(tab()); renderTabs(); updateMarkerTable(); updateToolbar(); save();
}

/**
 * Add traces. items: [{expr, base, sources:[{path,key}]}]
 * mode: append | strip | replace | tab ; si: target strip (-1 = new strip)
 */
function addTraces(items, mode = S.addMode, si = undefined) {
  if (!items.length) return;
  const plot0 = getPlot(items[0].sources[0]);
  let tb = tab();
  const xu = plot0 ? plot0.vars[0].unit : '';
  const hasTraces = tb && tb.strips.some(s => s.traces.length);
  if (!tb || mode === 'tab' || (hasTraces && mode !== 'replace' && !tb.xExpr && tb.x.unit && xu !== tb.x.unit)) {
    if (tb && hasTraces && mode !== 'tab') msg(`different x axis (${xu || '?'} vs ${tb.x.unit}) → new tab`);
    tb = hasTraces || !tb ? newTab() : tb;
    S.active = S.tabs.indexOf(tb);
    mode = 'append';
  }
  if (mode === 'replace') {
    tb.strips = [newStrip()]; tb.x = { auto: true, log: false, unit: '', label: '' }; tb.xExpr = '';
    tb.markers = tb.markers.filter(m => m.type === 'v');
    S.activeStrip = 0; mode = 'append';
  }
  if (!tb.strips.some(s => s.traces.length)) {
    tb.x.unit = ''; tb.x.label = '';
    tb.x.log = !!plot0 && /^freq/i.test(plot0.vars[0].name);
  }
  let target = si !== undefined && si >= 0 ? tb.strips[si] : (si === -1 ? null : tb.strips[S.activeStrip] || tb.strips[0]);
  items.forEach((it, k) => {
    let strip = target;
    if (mode === 'strip' || !strip) {
      const empty = tb.strips.find(s => !s.traces.length);
      strip = (k === 0 && empty) ? empty : null;
      if (!strip) { strip = newStrip(); tb.strips.push(strip); }
      if (mode !== 'strip') target = strip;
    }
    const t = { id: nid('t'), expr: it.expr, base: it.base ?? null, label: it.label || '', sources: it.sources, colorIdx: nextColor(tb), visible: true, hidden: new Set(), curves: [] };
    computeTrace(tb, t);
    strip.traces.push(t);
    if (t.error) msg(`${t.expr}: ${t.error}`, 'err');
    S.activeStrip = tb.strips.indexOf(strip);
  });
  graph.setTab(tb); renderTabs(); updateToolbar(); updateMarkerTable(); save();
}

/** signal names -> trace items for the selected plot */
function itemsFor(names, src, { across = false } = {}) {
  const plot = getPlot(src);
  return names.map(n => {
    const v = plot.vars[plot.byName.get(n.toLowerCase())];
    const cplx = plot.complex && v;
    const expr = cplx ? `db20(${n})` : n;
    return { expr, base: n, sources: across ? acrossSources(src) : [src] };
  });
}

function acrossSources(src) {
  const plot = getPlot(src);
  const out = [];
  for (const ds of S.datasets.values()) {
    if (!ds.plots) continue;
    const p = ds.plots.find(pp => pp.key === src.key) || ds.plots.find(pp => pp.plotname === plot.plotname);
    if (p) out.push({ path: ds.path, key: p.key });
  }
  return out;
}

function deleteTrace(t) {
  const tb = tab();
  for (const s of tb.strips) { const i = s.traces.indexOf(t); if (i >= 0) s.traces.splice(i, 1); }
  tb.markers = tb.markers.filter(m => m.type !== 'p' || m.traceId !== t.id);
  pruneStrips(tb);
  graph.sel.trace = null;
  graph.setTab(tb); updateMarkerTable(); save();
}

function pruneStrips(tb) {
  if (tb.strips.length > 1) tb.strips = tb.strips.filter(s => s.traces.length);
  if (!tb.strips.length) tb.strips = [newStrip()];
  if (!tb.strips.some(s => s.traces.length)) { tb.x.unit = ''; tb.x.label = ''; }
  S.activeStrip = Math.min(S.activeStrip, tb.strips.length - 1);
  const ids = new Set(tb.strips.map(s => s.id));
  tb.markers = tb.markers.filter(m => m.type !== 'h' || ids.has(m.strip));
}

function moveTrace(id, toSi) {
  const tb = tab();
  let t = null;
  for (const s of tb.strips) { const i = s.traces.findIndex(tt => tt.id === id); if (i >= 0) { t = s.traces.splice(i, 1)[0]; break; } }
  if (!t) return;
  let dest = toSi >= 0 ? tb.strips[toSi] : null;
  if (!dest) { dest = newStrip(); tb.strips.push(dest); }
  dest.traces.push(t);
  pruneStrips(tb);
  graph.setTab(tb); save();
}

// ---------------------------------------------------------------- drag & drop
function onDrop(e, si) {
  const tr = e.dataTransfer.getData('application/x-wv-trace');
  if (tr) { const d = JSON.parse(tr); moveTrace(d.id, si); return; }
  const sg = e.dataTransfer.getData('application/x-wv-signal');
  if (sg) {
    const d = JSON.parse(sg);
    addTraces(itemsFor(d.names, d.src, { across: e.altKey }), 'append', si);
  }
}

// ---------------------------------------------------------------- results browser
function renderResults() {
  const R = $('#results');
  R.innerHTML = '';
  if (!S.datasets.size) { R.innerHTML = '<div class="hint" style="padding:6px 10px">No files open. Click <b>Open…</b> or press <kbd>O</kbd>.</div>'; return; }
  for (const ds of S.datasets.values()) {
    const d = document.createElement('div'); d.className = 'ds';
    const h = document.createElement('div'); h.className = 'dshead'; h.title = ds.path + (ds.mtime ? '\nmodified ' + new Date(ds.mtime * 1000).toLocaleString() : '');
    if (ds.changed) { const dot = document.createElement('span'); dot.className = 'dot'; dot.title = 'changed on disk — reload'; h.append(dot); }
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = ds.name + (ds.loading ? ' …' : '');
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.title = 'close file';
    x.onclick = () => closeDataset(ds.path);
    h.append(nm, x);
    h.oncontextmenu = (e) => { e.preventDefault(); showMenu(e, [
      { label: 'Reload this file', action: async () => { await loadDataset(ds.path); recomputeAll(); renderResults(); renderSignals(); updateReloadBadge(); } },
      { label: 'Copy path', action: () => navigator.clipboard.writeText(ds.path) },
      { label: 'Open folder…', action: () => openBrowser(ds.path.replace(/\/[^/]*$/, '')) },
      { sep: true }, { label: 'Close', action: () => closeDataset(ds.path) },
    ]); };
    d.append(h);
    if (ds.error) { const e = document.createElement('div'); e.className = 'plot err'; e.textContent = ds.error; d.append(e); }
    for (const p of ds.plots || []) {
      const pe = document.createElement('div');
      pe.className = 'plot' + (S.sel?.path === ds.path && S.sel?.key === p.key ? ' sel' : '');
      let meta = p.npoints === 1 ? 'operating point' : `${p.npoints} points`;
      if (p.segments.length > 1) meta = `${p.segments.length} curves` + (p.params.length ? ` of ${p.params.map(q => q.name).join(', ')}` : '');
      pe.innerHTML = `<span>${esc(p.key)}</span><span class="meta">${esc(meta)}</span>`;
      pe.title = `${p.title}\n${p.date}\n${p.vars.length} vectors, scale ${p.vars[0].name}` + (p.runs > 1 ? `\n${p.runs} runs merged into one family` : '');
      pe.onclick = () => selectPlot(ds.path, p.key);
      d.append(pe);
    }
    R.append(d);
  }
}

function selectPlot(path, key) {
  S.sel = { path, key }; S.selSigs.clear(); S.lastSig = null;
  renderResults(); renderSignals(); updateCalcCtx(); updateEmptyHint(); save();
}

function updateEmptyHint() {
  const plot = S.sel && getPlot(S.sel);
  const name = S.sel ? S.sel.path.split('/').pop() : '';
  if (plot && plot.npoints === 1) graph.setEmptyHint(`<b>${esc(name)}</b> holds an operating point (one value per signal).<br>The values are listed under Signals on the left. There is nothing to plot.`);
  else if (plot) graph.setEmptyHint(`<b>${esc(name)}</b>: ${esc(plot.key)}<br>Double-click a signal on the left, or drag it here, to plot it.<br>Press <kbd>?</kbd> for keys.`);
  else graph.setEmptyHint(null);
}

/** files given on the command line: new files get their own tab, so old traces don't hide them */
async function openFromCli(paths, plot) {
  if (!paths?.length) return;
  const fresh = paths.filter(p => !S.datasets.has(p));
  await openPaths(paths, { select: true });
  const ds = S.datasets.get(paths[paths.length - 1]);
  if (plot?.length) plotFromCli(paths, plot);
  else if (fresh.length && ds?.plots && tab().strips.some(s => s.traces.length)) {
    newTab(ds.name.replace(/\.raw$/i, ''));
    activateTab(S.tabs.length - 1);
  }
  updateEmptyHint();
  const bad = paths.map(p => S.datasets.get(p)).filter(d => d?.error);
  if (!bad.length) msg(`opened ${paths.map(p => p.split('/').pop()).join(', ')}`, 'ok');
  try { window.focus(); } catch { /* */ }
}

function sigOrder(v) { if (v.scalar) return 3; const t = v.type; return t === 'voltage' ? 0 : t === 'current' ? 1 : 2; }
function globRe(f) {
  if (!/[*?]/.test(f)) return null;
  return new RegExp('^' + f.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}

function visibleSignals() {
  const plot = S.sel && getPlot(S.sel);
  if (!plot) return [];
  const f = $('#sigFilter').value.trim();
  const g = globRe(f);
  const fl = f.toLowerCase();
  return plot.vars.map((v, k) => ({ ...v, k })).filter(v => {
    if (v.k === 0 && plot.npoints > 1) return true;
    if (!S.internals && !f && v.name.includes('#')) return false;
    if (!f) return true;
    return g ? g.test(v.name) : v.name.toLowerCase().includes(fl);
  }).sort((a, b) => (a.k === 0 ? -1 : b.k === 0 ? 1 : sigOrder(a) - sigOrder(b) || a.name.localeCompare(b.name, undefined, { numeric: true })));
}

function renderSignals() {
  const L = $('#signals');
  L.innerHTML = '';
  const plot = S.sel && getPlot(S.sel);
  $('#sigPlot').textContent = plot ? S.sel.key : '';
  if (!plot) return;
  const list = visibleSignals();
  const frag = document.createDocumentFragment();
  for (const v of list.slice(0, 5000)) {
    const d = document.createElement('div');
    d.className = 'sig' + (S.selSigs.has(v.name) ? ' sel' : '');
    d.dataset.name = v.name;
    d.draggable = true;
    const n = document.createElement('span'); n.textContent = v.name;
    d.append(n);
    if (plot.npoints === 1 || v.scalar) {
      d.title = v.scalar ? 'single value' : 'operating point value';
      const val = document.createElement('span'); val.className = 'val';
      const dd = plot.data[v.k];
      val.textContent = dd.im ? `${eng(dd.re[0], 4)} ${dd.im[0] >= 0 ? '+' : '-'} j${eng(Math.abs(dd.im[0]), 4)}` : eng(dd.re[0], 5, v.unit);
      d.append(val);
    } else {
      const u = document.createElement('span'); u.className = 'u'; u.textContent = v.k === 0 ? 'scale' : (v.unit || v.type); d.append(u);
    }
    frag.append(d);
  }
  L.append(frag);
  if (list.length > 5000) L.append(Object.assign(document.createElement('div'), { className: 'hint', textContent: `… ${list.length - 5000} more, refine the filter` }));
}

function sigClick(e, name) {
  const list = visibleSignals().map(v => v.name);
  if (e.shiftKey && S.lastSig) {
    const a = list.indexOf(S.lastSig), b = list.indexOf(name);
    if (!e.ctrlKey) S.selSigs.clear();
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) S.selSigs.add(list[i]);
  } else if (e.ctrlKey || e.metaKey) {
    if (S.selSigs.has(name)) S.selSigs.delete(name); else S.selSigs.add(name);
    S.lastSig = name;
  } else { S.selSigs = new Set([name]); S.lastSig = name; }
  for (const el of $('#signals').children) el.classList?.toggle('sel', S.selSigs.has(el.dataset.name));
}

function plotSelected(mode = S.addMode, across = false) {
  const plot = S.sel && getPlot(S.sel);
  if (!plot || !S.selSigs.size) return;
  if (plot.npoints === 1) { msg('This is an operating point: its values are listed under Signals. There is nothing to plot.'); return; }
  const sc = new Set(plot.vars.filter(v => v.scalar).map(v => v.name));
  const names = visibleSignals().map(v => v.name).filter(n => S.selSigs.has(n) && !sc.has(n));
  if (!names.length) { msg('Single values have nothing to plot; their value is shown in the list.'); return; }
  addTraces(itemsFor(names, S.sel, { across }), mode);
}

function bode(name, src) {
  const tb0 = tab();
  const hasTraces = tb0 && tb0.strips.some(s => s.traces.length);
  if (hasTraces) { newTab(`Bode ${name}`); S.active = S.tabs.length - 1; }
  addTraces([{ expr: `db20(${name})`, base: name, sources: [src] }], 'append');
  addTraces([{ expr: `uphase(${name})`, base: name, sources: [src] }], 'strip');
}

function setupSignals() {
  const L = $('#signals');
  L.addEventListener('click', (e) => { const d = e.target.closest('.sig'); if (d) sigClick(e, d.dataset.name); });
  L.addEventListener('dblclick', (e) => { const d = e.target.closest('.sig'); if (!d) return; S.selSigs = new Set([d.dataset.name]); plotSelected(S.addMode, e.altKey); });
  L.addEventListener('dragstart', (e) => {
    const d = e.target.closest('.sig'); if (!d) return;
    if (!S.selSigs.has(d.dataset.name)) { S.selSigs = new Set([d.dataset.name]); S.lastSig = d.dataset.name; renderSignals(); }
    const names = visibleSignals().map(v => v.name).filter(n => S.selSigs.has(n));
    e.dataTransfer.setData('application/x-wv-signal', JSON.stringify({ names, src: S.sel }));
    e.dataTransfer.setData('text/plain', names.join(' '));
    e.dataTransfer.effectAllowed = 'copy';
  });
  L.addEventListener('keydown', (e) => {
    const list = visibleSignals().map(v => v.name);
    if (e.key === 'Enter') { e.preventDefault(); plotSelected(e.shiftKey ? 'strip' : S.addMode, e.altKey); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const i = Math.max(-1, list.indexOf(S.lastSig)) + (e.key === 'ArrowDown' ? 1 : -1);
      const n = list[Math.max(0, Math.min(list.length - 1, i))];
      if (!n) return;
      if (!e.shiftKey) S.selSigs = new Set(); S.selSigs.add(n); S.lastSig = n;
      for (const el of L.children) el.classList?.toggle('sel', S.selSigs.has(el.dataset.name));
      L.querySelector(`.sig.sel[data-name="${CSS.escape(n)}"]`)?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'a' && e.ctrlKey) { e.preventDefault(); S.selSigs = new Set(list); renderSignals(); }
  });
  L.addEventListener('contextmenu', (e) => {
    const d = e.target.closest('.sig'); if (!d) return;
    e.preventDefault();
    if (!S.selSigs.has(d.dataset.name)) { S.selSigs = new Set([d.dataset.name]); S.lastSig = d.dataset.name; renderSignals(); }
    const plot = getPlot(S.sel);
    const nm = d.dataset.name;
    const nAcross = acrossSources(S.sel).length;
    showMenu(e, [
      { label: 'Plot (append)', key: 'Enter', action: () => plotSelected('append') },
      { label: 'Plot in new strip(s)', key: 'Shift+Enter', action: () => plotSelected('strip') },
      { label: 'Replace plot', action: () => plotSelected('replace') },
      { label: 'Plot in new tab', action: () => plotSelected('tab') },
      { label: `Overlay from all ${nAcross} open files`, key: 'Alt+dbl', disabled: nAcross < 2, action: () => plotSelected(S.addMode, true) },
      ...(plot.complex ? [{ sep: true }, { label: 'Bode plot (dB + phase)', action: () => bode(nm, S.sel) },
        { label: 'Plot phase', action: () => addTraces([{ expr: `uphase(${nm})`, base: nm, sources: [S.sel] }]) },
        { label: 'Plot real / imag', action: () => addTraces([{ expr: `real(${nm})`, base: nm, sources: [S.sel] }, { expr: `imag(${nm})`, base: nm, sources: [S.sel] }]) }] : []),
      { sep: true },
      { label: 'Use as x axis of this tab', action: () => { tab().xExpr = nm; tab().x = { ...tab().x, auto: true, unit: '', label: '' }; recomputeTab(tab()); graph.setTab(tab()); updateToolbar(); save(); msg(`x axis = ${nm}  (clear: right-click graph)`); } },
      { label: 'Insert into calculator', action: () => calcInsert(nm) },
      { label: 'Copy name', action: () => navigator.clipboard.writeText(nm) },
    ]);
  });
  $('#sigFilter').addEventListener('input', renderSignals);
  $('#sigFilter').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const l = visibleSignals(); if (!S.selSigs.size && l.length) S.selSigs = new Set(l.length === 1 ? [l[0].name] : []); plotSelected(); }
    if (e.key === 'ArrowDown') { e.preventDefault(); $('#signals').focus(); }
    if (e.key === 'Escape') { e.target.value = ''; renderSignals(); }
  });
  $('#cInternals').addEventListener('change', (e) => { S.internals = e.target.checked; renderSignals(); save(); });
}

// ---------------------------------------------------------------- tabs
function renderTabs() {
  const T = $('#tabs'); T.innerHTML = '';
  S.tabs.forEach((tb, i) => {
    const e = document.createElement('div'); e.className = 'tab' + (i === S.active ? ' on' : '');
    const n = document.createElement('span'); n.textContent = tb.name;
    const x = document.createElement('span'); x.className = 'x'; x.textContent = '✕'; x.title = 'close tab';
    x.onclick = (ev) => { ev.stopPropagation(); closeTab(i); };
    e.append(n, x);
    e.onclick = () => activateTab(i);
    e.ondblclick = async () => { const v = await ask('Tab name', tb.name); if (v) { tb.name = v; renderTabs(); save(); } };
    e.addEventListener('dragover', (ev) => { if ([...ev.dataTransfer.types].includes('application/x-wv-signal')) { ev.preventDefault(); if (i !== S.active) activateTab(i); } });
    T.append(e);
  });
  const a = document.createElement('div'); a.className = 'tab add'; a.textContent = '+'; a.title = 'new graph tab';
  a.onclick = () => { newTab(); activateTab(S.tabs.length - 1); };
  T.append(a);
}
function closeTab(i) {
  S.tabs.splice(i, 1);
  if (!S.tabs.length) newTab();
  activateTab(Math.min(S.active, S.tabs.length - 1));
}

// ---------------------------------------------------------------- markers
function nextName(prefix) {
  const used = new Set(tab().markers.map(m => m.name));
  for (let i = 1; ; i++) if (!used.has(prefix + i)) return prefix + i;
}

function addMarker(kind) {
  const tb = tab();
  const md = graph.mouseData();
  const mid = () => { const g = graph.stripEls[0]?.geo; return g ? graph.pxToX(g, (g.x0 + g.x1) / 2) : 0; };
  if (kind === 'v') {
    tb.markers.push({ id: nid('m'), type: 'v', name: nextName('V'), x: md ? md.x : mid() });
  } else if (kind === 'h') {
    const si = md ? md.si : S.activeStrip;
    const g = graph.stripEls[si]?.geo; if (!g) return;
    const u = g.units[0];
    const y = md && md.si === si ? md.y : (g.ax[u].min + g.ax[u].max) / 2;
    tb.markers.push({ id: nid('m'), type: 'h', name: nextName('H'), strip: tb.strips[si].id, unit: u, y });
  } else {
    let sn = md?.snap;
    if (!sn) {
      const t = graph.sel.trace || tb.strips[S.activeStrip]?.traces[0];
      if (!t || !t.curves.length) { msg('no trace to put the marker on'); return; }
      const c = t.curves[0];
      const xm = Math.min(Math.max(mid(), c.x[0]), c.x[c.x.length - 1]);
      sn = { t, ci: 0, c, x: c.mono ? xm : c.x[0], i: c.mono ? undefined : 0 };
    }
    const name = kind === 'm' ? nextName('M') : kind.toUpperCase();
    if (kind !== 'm') tb.markers = tb.markers.filter(m => m.name !== name);
    tb.markers.push({ id: nid('m'), type: 'p', name, traceId: sn.t.id, ci: sn.ci, x: sn.x, i: sn.i });
  }
  graph.draw(); updateMarkerTable(); save();
  showPanel('markers');
}

function deleteMarker(m) {
  const tb = tab(); tb.markers = tb.markers.filter(x => x !== m);
  if (graph.sel.marker === m) graph.sel.marker = null;
  if (graph.hover === m) graph.hover = null;
  graph.draw(); updateMarkerTable(); save();
}

async function editMarker(m) {
  const tb = tab();
  const cur = m.type === 'h' ? m.y : m.x;
  const unit = m.type === 'h' ? m.unit : tb.x.unit;
  const v = await ask(`${m.name} position (${unit || 'value'}; suffixes f p n u m k meg g ok)`, eng(cur, 6, '').replace(' ', ''));
  if (v === null) return;
  const n = parseEng(v);
  if (!isFinite(n)) { msg('not a number: ' + v, 'err'); return; }
  if (m.type === 'h') m.y = n; else { m.x = n; delete m.i; }
  graph.draw(); updateMarkerTable(); save();
}

let tableTSV = '';
function updateMarkerTable() {
  clearTimeout(updateMarkerTable._t);
  updateMarkerTable._t = setTimeout(renderMarkerTable, 30);
}

function curveRows(tb) {
  const rows = [];
  tb.strips.forEach((s, si) => {
    for (const t of s.traces) {
      if (t.visible === false) continue;
      t.curves.forEach((c, ci) => { if (!t.hidden?.has(ci)) rows.push({ s, si, t, ci, c, color: graph.curveColor(s, t, ci) }); });
    }
  });
  return rows;
}

function renderMarkerTable() {
  const P = $('#pMarkers');
  const tb = tab();
  if (!tb) return;
  const xu = tb.x.unit;
  const tsv = [];
  let html = '';
  const vms = tb.markers.filter(m => m.type === 'v').sort((a, b) => a.x - b.x);
  const rows = curveRows(tb);
  if (vms.length && rows.length) {
    const head = ['trace', 'curve', ...vms.map(m => `${m.name} @ ${eng(m.x, 5, xu)}`)];
    const deltas = vms.length >= 2;
    if (deltas) for (let k = 1; k < vms.length; k++) head.push(`${vms[k].name}−${vms[k - 1].name}`);
    tsv.push(head.join('\t'));
    html += `<div class="mtsec">Vertical markers</div><table class="mt"><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr>`;
    for (const r of rows) {
      const vals = vms.map(m => valueAt(r.c, m.x));
      const cells = vals.map(v => eng(v, 5, r.t.unit));
      if (deltas) for (let k = 1; k < vals.length; k++) cells.push(eng(vals[k] - vals[k - 1], 5, r.t.unit));
      const name = r.t.label || r.t.expr;
      tsv.push([name, r.c.label, ...vals, ...(deltas ? vals.slice(1).map((v, k) => v - vals[k]) : [])].join('\t'));
      html += `<tr><td><i class="sw" style="background:${r.color}"></i>${esc(name)}</td><td class="lab">${esc(r.c.label)}</td>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
    }
    if (deltas) {
      const dx = vms.slice(1).map((m, k) => m.x - vms[k].x);
      html += `<tr><td class="lab">Δx</td><td></td>${vms.map(() => '<td></td>').join('')}${dx.map(d => `<td>${eng(d, 5, xu)}${xu === 's' && d ? ` (${eng(1 / d, 4, 'Hz')})` : ''}</td>`).join('')}</tr>`;
    }
    html += '</table>';
  }
  const hms = tb.markers.filter(m => m.type === 'h');
  for (const m of hms) {
    const si = tb.strips.findIndex(s => s.id === m.strip);
    const rs = rows.filter(r => r.si === si && (r.t.unit || '') === m.unit);
    html += `<div class="mtsec">Crossings of ${m.name} = ${eng(m.y, 5, m.unit)}</div><table class="mt"><tr><th>trace</th><th>curve</th><th>x at crossing (↑ rising, ↓ falling)</th></tr>`;
    tsv.push(`${m.name}\t${m.y}`);
    for (const r of rs) {
      const cr = crossingsAt(r.c, m.y, 20);
      const name = r.t.label || r.t.expr;
      tsv.push([name, r.c.label, ...cr.map(c => c.x)].join('\t'));
      html += `<tr><td><i class="sw" style="background:${r.color}"></i>${esc(name)}</td><td class="lab">${esc(r.c.label)}</td><td style="text-align:left">${cr.length ? cr.map(c => (c.dir > 0 ? '↑' : '↓') + eng(c.x, 5, xu)).join('  ') : '—'}</td></tr>`;
    }
    html += '</table>';
  }
  const pms = tb.markers.filter(m => m.type === 'p').sort((a, b) => a.name.localeCompare(b.name));
  if (pms.length) {
    html += `<div class="mtsec">Point markers</div><table class="mt"><tr><th>marker</th><th>trace</th><th>curve</th><th>x</th><th>y</th></tr>`;
    tsv.push(['marker', 'trace', 'curve', 'x', 'y'].join('\t'));
    const pos = {};
    for (const m of pms) {
      const p = graph.pointPos(m);
      if (!p) continue;
      pos[m.name] = p;
      const name = p.t.label || p.t.expr;
      tsv.push([m.name, name, p.c.label, p.x, p.y].join('\t'));
      html += `<tr><td>${m.name}</td><td>${esc(name)}</td><td class="lab">${esc(p.c.label)}</td><td>${eng(p.x, 6, xu)}</td><td>${eng(p.y, 6, p.t.unit)}</td></tr>`;
    }
    if (pos.A && pos.B) {
      const dx = pos.B.x - pos.A.x, dy = pos.B.y - pos.A.y;
      html += `<tr><td>B−A</td><td></td><td></td><td>${eng(dx, 6, xu)}</td><td>${eng(dy, 6, pos.A.t.unit === pos.B.t.unit ? pos.A.t.unit : '')}</td></tr>`;
      const perDec = tb.x.log && pos.A.x > 0 && pos.B.x > 0;
      html += `<tr><td>slope</td><td></td><td></td><td></td><td>${perDec ? eng(dy / Math.log10(pos.B.x / pos.A.x), 5, '') + ' /dec' : eng(dy / dx, 5, '')}</td></tr>`;
      tsv.push(['B-A', '', '', dx, dy].join('\t'));
    }
    html += '</table>';
  }
  if (!html) html = '<div class="hint" style="padding:6px 0;line-height:1.8">No markers yet. Point at the graph and press <kbd>V</kbd> for a vertical marker, <kbd>H</kbd> horizontal, <kbd>M</kbd> point, <kbd>A</kbd> and <kbd>B</kbd> for a delta pair.<br>Drag a marker to move it, double-click to type its position, <kbd>Del</kbd> to remove it.</div>';
  P.innerHTML = html;
  tableTSV = tsv.join('\n');
}

// ---------------------------------------------------------------- calculator
function updateCalcCtx() {
  $('#calcCtx').textContent = S.sel ? `${S.sel.path.split('/').pop()}: ${S.sel.key}` : 'Select a plot in Results first';
}
function calcInsert(s) {
  showPanel('calc');
  const I = $('#calcIn');
  const a = I.selectionStart ?? I.value.length, b = I.selectionEnd ?? I.value.length;
  I.value = I.value.slice(0, a) + s + I.value.slice(b);
  I.focus(); I.selectionStart = I.selectionEnd = a + s.length;
}
function calcSources() {
  if (!S.sel) throw new Error('select a plot in the results browser first');
  return $('#cCalcAll').checked ? acrossSources(S.sel) : [S.sel];
}
function calcPlot() {
  const ex = $('#calcIn').value.trim(); if (!ex) return;
  try {
    const srcs = calcSources();
    const v = evaluate(ex, getPlot(srcs[0]));
    if (typeof v !== 'number' && v.seg) { calcEval(); return; }
    addTraces([{ expr: ex, sources: srcs }]);
    pushHist(ex);
  } catch (e) { calcLog(ex, `<span class="err">${esc(e.message)}</span>`); }
}
function calcEval() {
  const ex = $('#calcIn').value.trim(); if (!ex) return;
  let out = '';
  try {
    const srcs = calcSources();
    const flab = srcs.length > 1 ? fileLabels(srcs.map(s => s.path)) : [''];
    const rows = [];
    srcs.forEach((src, k) => {
      const plot = getPlot(src);
      const v = evaluate(ex, plot);
      if (typeof v === 'number') rows.push([flab[k], '', eng(v, 6, ''), v]);
      else if (v.seg) v.re.forEach((x, j) => rows.push([flab[k], plot.segLabels[j], eng(x, 6, v.u), x]));
      else rows.push([flab[k], '', `waveform (${v.re.length} pts) — use Plot`, '']);
    });
    out = `<table class="mt">${rows.map(r => `<tr><td class="lab">${esc(r[0])}</td><td class="lab">${esc(r[1])}</td><td>${esc(r[2])}</td></tr>`).join('')}</table>`;
    tableTSV = rows.map(r => [r[0], r[1], r[3]].join('\t')).join('\n');
    pushHist(ex);
  } catch (e) { out = `<span class="err">${esc(e.message)}</span>`; }
  calcLog(ex, out);
}
function calcLog(ex, html) {
  const d = document.createElement('div'); d.className = 'cres';
  d.innerHTML = `<div class="ex">› ${esc(ex)}</div>${html}`;
  $('#calcOut').prepend(d);
}
let histPos = -1;
function pushHist(ex) { S.calcHist = [ex, ...S.calcHist.filter(h => h !== ex)].slice(0, 50); histPos = -1; save(); }

function setupCalc() {
  const F = $('#calcFuncs');
  for (const [f, h] of Object.entries(FUNCS_HELP)) {
    const b = document.createElement('button'); b.textContent = f; b.title = h;
    b.onclick = () => calcInsert(f === 'xval' ? 'xval' : f + '(');
    F.append(b);
  }
  const I = $('#calcIn');
  I.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (e.shiftKey) calcEval(); else calcPlot(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); histPos = Math.min(S.calcHist.length - 1, histPos + 1); if (S.calcHist[histPos]) I.value = S.calcHist[histPos]; }
    else if (e.key === 'ArrowDown') { e.preventDefault(); histPos = Math.max(-1, histPos - 1); I.value = histPos >= 0 ? S.calcHist[histPos] : ''; }
  });
  $('#bCalcPlot').onclick = calcPlot;
  $('#bCalcEval').onclick = calcEval;
}

// ---------------------------------------------------------------- trace editing / menus
async function editTrace(t) {
  const v = await ask('Expression  (signals, + - * / ^, db20 phase deriv …)', t.expr);
  if (v === null || v === t.expr) return;
  t.expr = v; t.base = null;
  computeTrace(tab(), t);
  if (t.error) msg(t.error, 'err');
  graph.buildLegends(); graph.draw(); updateMarkerTable(); save();
}

function retrace(t, expr) {
  t.expr = expr; computeTrace(tab(), t);
  if (t.error) msg(t.error, 'err');
  graph.setTab(tab()); updateMarkerTable(); save();
}

function traceMenu(e, si, t) {
  const tb = tab();
  const base = t.base || t.expr;
  const pal = PALETTE[graph.theme];
  const items = [
    { head: t.label || t.expr },
    { label: 'Edit expression…', key: 'E', action: () => editTrace(t) },
    { label: 'Rename…', action: async () => { const v = await ask('Label (empty = expression)', t.label || ''); if (v !== null) { t.label = v; graph.buildLegends(); graph.draw(); updateMarkerTable(); save(); } } },
  ];
  if (t.cplx || /^(db20|db10|mag|uphase|phase|real|imag)\(/.test(t.expr)) {
    items.push({ sep: true }, { head: 'complex view' });
    for (const [f, l] of [['db20', 'dB20'], ['mag', 'magnitude'], ['uphase', 'phase (unwrapped)'], ['phase', 'phase (wrapped)'], ['real', 'real'], ['imag', 'imag'], ['groupdelay', 'group delay']]) {
      items.push({ label: l, action: () => retrace(t, `${f}(${base})`) });
    }
  }
  items.push({ sep: true },
    { label: 'Negate (−x)', action: () => retrace(t, /^-\((.*)\)$/.test(t.expr) ? t.expr.slice(2, -1) : `-(${t.expr})`) },
    { label: 'Derivative → new strip', action: () => addTraces([{ expr: `deriv(${t.expr})`, sources: t.sources }], 'strip') },
    { label: 'Copy to calculator', action: () => calcInsert(t.expr) },
    { label: 'Move to new strip', action: () => moveTrace(t.id, -1) },
    { sep: true },
    { colors: pal, action: (c) => { t.color = c; graph.buildLegends(); graph.draw(); updateMarkerTable(); save(); } },
    { label: (t.width || 1.5) > 2 ? 'Thin line' : 'Thick line', action: () => { t.width = (t.width || 1.5) > 2 ? 1.5 : 3; graph.draw(); save(); } },
    { label: t.dash ? 'Solid line' : 'Dashed line', action: () => { t.dash = !t.dash; graph.draw(); save(); } },
    { label: t.points ? 'Hide data points' : 'Show data points', action: () => { t.points = !t.points; graph.draw(); save(); } },
  );
  if (t.curves.length > 1) items.push({ label: 'Show all curves', action: () => { t.hidden = new Set(); graph.buildLegends(); graph.draw(); save(); } });
  if (S.datasets.size > 1 && t.sources.length === 1) {
    const n = acrossSources(t.sources[0]).length;
    if (n > 1) items.push({ label: `Overlay from all ${n} files`, action: () => { t.sources = acrossSources(t.sources[0]); computeTrace(tb, t); graph.setTab(tb); save(); } });
  }
  if (t.sources.length > 1) items.push({ label: 'Only first file', action: () => { t.sources = t.sources.slice(0, 1); computeTrace(tb, t); graph.setTab(tb); save(); } });
  items.push({ sep: true }, { label: 'Delete trace', key: 'Del', action: () => deleteTrace(t) });
  showMenu(e, items);
}

function canvasMenu(e, info) {
  const tb = tab();
  const s = tb.strips[info.si];
  const items = [];
  if (info.marker) items.push({ head: info.marker.name }, { label: 'Set position…', action: () => editMarker(info.marker) }, { label: 'Delete marker', key: 'Del', action: () => deleteMarker(info.marker) }, { sep: true });
  items.push(
    { label: 'Vertical marker here', key: 'V', action: () => addMarker('v') },
    { label: 'Horizontal marker here', key: 'H', action: () => addMarker('h') },
    { label: 'Point marker on nearest trace', key: 'M', action: () => addMarker('m'), disabled: !info.near && !s.traces.length },
    { label: 'Delta marker A / B', key: 'A B', action: () => addMarker(tb.markers.some(m => m.name === 'A') ? 'b' : 'a'), disabled: !s.traces.length },
    { label: 'Delete all markers', key: 'Shift+Del', action: () => { tb.markers = []; graph.draw(); updateMarkerTable(); save(); }, disabled: !tb.markers.length },
    { sep: true },
    { label: 'Fit all', key: 'F', action: () => graph.fitAll() },
    { label: 'Fit Y of this strip', key: 'Y', action: () => graph.fitY(info.si) },
    { label: 'Undo', key: 'Ctrl+Z', action: undo, disabled: H.idx <= 0 },
    { label: 'Redo', key: 'Ctrl+Shift+Z', action: redo, disabled: H.idx >= H.list.length - 1 },
    { label: (Object.values(s.axes)[0]?.log ? '✓ ' : '') + 'Log Y (this strip)', key: 'L', action: () => toggleLogY(info.si) },
    { label: (tb.x.log ? '✓ ' : '') + 'Log X', key: 'Shift+L', action: () => toggleLogX() },
    { label: 'X axis: signal…', action: async () => {
      const v = await ask('X axis expression (empty = sweep / time)', tb.xExpr || '');
      if (v === null) return;
      tb.xExpr = v.trim(); tb.x = { ...tb.x, auto: true, unit: '', label: '' };
      recomputeTab(tb); graph.setTab(tb); save();
    } },
    { sep: true },
    { label: 'Delete strip', action: () => { tb.strips.splice(info.si, 1); pruneStrips(tb); graph.setTab(tb); save(); }, disabled: tb.strips.length < 2 && !s.traces.length },
    { label: 'Save PNG', action: savePNG },
  );
  showMenu(e, items);
}

function toggleLogY(si) {
  const s = tab().strips[si ?? S.activeStrip]; if (!s) return;
  const on = !Object.values(s.axes)[0]?.log;
  graph.axesOf(s);
  for (const u in s.axes) { s.axes[u].log = on; s.axes[u].auto = true; }
  graph.draw(); updateToolbar(); save();
}
function toggleLogX() { const X = tab().x; X.log = !X.log; X.auto = true; graph.draw(); updateToolbar(); save(); }

// ---------------------------------------------------------------- ui helpers
function showMenu(e, items) {
  const M = $('#menu');
  M.innerHTML = '';
  for (const it of items) {
    if (it.sep) { M.append(Object.assign(document.createElement('div'), { className: 'ms' })); continue; }
    if (it.head) { M.append(Object.assign(document.createElement('div'), { className: 'mh', textContent: it.head })); continue; }
    if (it.colors) {
      const row = document.createElement('div'); row.className = 'colors';
      for (const c of it.colors) { const i = document.createElement('i'); i.style.background = c; i.onclick = () => { hideMenu(); it.action(c); }; row.append(i); }
      M.append(row); continue;
    }
    const d = document.createElement('div'); d.className = 'mi' + (it.disabled ? ' dis' : '');
    d.innerHTML = `<span>${esc(it.label)}</span>${it.key ? `<span class="k">${esc(it.key)}</span>` : ''}`;
    d.onclick = () => { hideMenu(); it.action(); };
    M.append(d);
  }
  M.hidden = false;
  const r = M.getBoundingClientRect();
  M.style.left = Math.min(e.clientX, innerWidth - r.width - 4) + 'px';
  M.style.top = Math.min(e.clientY, innerHeight - r.height - 4) + 'px';
}
function hideMenu() { $('#menu').hidden = true; }

function ask(title, value = '') {
  return new Promise((res) => {
    const D = $('#modal');
    D.innerHTML = `<div class="dlg" style="width:min(620px,92vw)"><h3>${esc(title)}</h3><div class="row"><input id="askIn" spellcheck="false"></div><div class="row" style="justify-content:flex-end"><button id="askNo">Cancel</button><button id="askOk" class="on">OK</button></div></div>`;
    D.hidden = false;
    const I = $('#askIn'); I.value = value; I.focus(); I.select();
    const done = (v) => { D.hidden = true; D.innerHTML = ''; res(v); };
    $('#askOk').onclick = () => done(I.value);
    $('#askNo').onclick = () => done(null);
    I.onkeydown = (e) => { if (e.key === 'Enter') done(I.value); if (e.key === 'Escape') done(null); e.stopPropagation(); };
    D.onclick = (e) => { if (e.target === D) done(null); };
  });
}

function showPanel(p) {
  for (const b of document.querySelectorAll('.btabs [data-p]')) b.classList.toggle('on', b.dataset.p === p);
  $('#pMarkers').hidden = p !== 'markers'; $('#pCalc').hidden = p !== 'calc';
  $('#bottom').classList.remove('collapsed');
  if (p === 'markers') renderMarkerTable();
}

function updateToolbar() {
  for (const b of document.querySelectorAll('#addMode button')) b.classList.toggle('on', b.dataset.m === S.addMode);
  const tb = tab();
  $('#bLogX').classList.toggle('on', !!tb?.x.log);
  const s = tb?.strips[S.activeStrip];
  $('#bLogY').classList.toggle('on', !!(s && Object.values(s.axes)[0]?.log));
  $('#cAuto').checked = S.autoReload;
  $('#bLabels').classList.toggle('on', S.labels);
}

function download(name, blob) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function savePNG() { graph.exportPNG().toBlob(b => download(`${tab().name.replace(/\W+/g, '_')}.png`, b)); }
function saveCSV() {
  const tb = tab(); const lines = ['trace,curve,x,y'];
  for (const s of tb.strips) for (const t of s.traces) t.curves.forEach((c) => {
    const n = (t.label || t.expr).replace(/"/g, '""'), l = (c.label || '').replace(/"/g, '""');
    for (let i = 0; i < c.x.length; i++) lines.push(`"${n}","${l}",${c.x[i]},${c.y[i]}`);
  });
  download(`${tb.name.replace(/\W+/g, '_')}.csv`, new Blob([lines.join('\n')], { type: 'text/csv' }));
}

// ---------------------------------------------------------------- file browser
async function openBrowser(start) {
  const D = $('#modal');
  D.innerHTML = `<div class="dlg"><h3>Open raw file</h3>
    <div class="row"><button id="fbUp" title="parent folder">↑</button><input id="fbPath" spellcheck="false"><label class="tog"><input type="checkbox" id="fbAll"> all files</label></div>
    <div class="fl" id="fbList"></div>
    <div class="row"><span class="hint" id="fbInfo">Double-click a folder to enter it. Ctrl or Shift selects several files.</span><span class="flex"></span>
    <button id="fbDirAll" title="open every .raw in this folder">Open all .raw here</button><button id="fbNo">Cancel</button><button id="fbOk" class="on">Open</button></div></div>`;
  D.hidden = false;
  let cur = null, entries = [], sel = new Set(), last = null;
  const close = () => { D.hidden = true; D.innerHTML = ''; document.removeEventListener('keydown', key, true); };
  const openSel = () => { const ps = [...sel].map(n => cur.path.replace(/\/$/, '') + '/' + n); close(); if (ps.length) openPaths(ps); };
  const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', key, true);
  async function go(path) {
    try {
      cur = await (await api('/api/ls?path=' + encodeURIComponent(path || '') + ($('#fbAll').checked ? '&all=1' : ''))).json();
    } catch (e) { $('#fbInfo').textContent = e.message; return; }
    S.lastDir = cur.path; sel.clear(); last = null;
    $('#fbPath').value = cur.path;
    entries = cur.entries;
    render();
  }
  function render() {
    const L = $('#fbList'); L.innerHTML = '';
    if (cur.path === S.lastDir && S.recentDirs.length) {
      for (const r of S.recentDirs.filter(r => r !== cur.path).slice(0, 5)) {
        const e = document.createElement('div'); e.className = 'fe recent';
        e.innerHTML = `<span class="d">↪</span><span class="n">${esc(r)}</span><span class="m">recent</span>`;
        e.ondblclick = e.onclick = () => go(r);
        L.append(e);
      }
    }
    entries.forEach((en) => {
      const e = document.createElement('div'); e.className = 'fe' + (sel.has(en.name) ? ' sel' : '');
      const age = relTime(en.mtime);
      e.innerHTML = en.dir ? `<span class="d">▸</span><span class="n">${esc(en.name)}/</span><span class="m">${age}</span><span class="s"></span>`
        : `<span>∿</span><span class="n">${esc(en.name)}</span><span class="m">${age}</span><span class="s">${fmtSize(en.size)}</span>`;
      if (en.dir) e.ondblclick = () => go(cur.path.replace(/\/$/, '') + '/' + en.name);
      else {
        e.onclick = (ev) => {
          const files = entries.filter(x => !x.dir).map(x => x.name);
          if (ev.shiftKey && last) { const a = files.indexOf(last), b = files.indexOf(en.name); for (let i = Math.min(a, b); i <= Math.max(a, b); i++) sel.add(files[i]); }
          else if (ev.ctrlKey || ev.metaKey) { if (sel.has(en.name)) sel.delete(en.name); else sel.add(en.name); }
          else sel = new Set([en.name]);
          last = en.name; render();
        };
        e.ondblclick = () => { sel = new Set([en.name]); openSel(); };
      }
      if (en.dir) e.onclick = () => {};
      L.append(e);
    });
    if (!entries.length) L.innerHTML += '<div class="hint" style="padding:8px">empty</div>';
  }
  $('#fbUp').onclick = () => go(cur.parent);
  $('#fbPath').onkeydown = (e) => { if (e.key === 'Enter') go(e.target.value); };
  $('#fbAll').onchange = () => go(cur.path);
  $('#fbNo').onclick = close;
  $('#fbOk').onclick = openSel;
  $('#fbDirAll').onclick = () => { sel = new Set(entries.filter(e => !e.dir && /\.raw$/i.test(e.name)).map(e => e.name)); openSel(); };
  D.onclick = (e) => { if (e.target === D) close(); };
  await go(start || S.lastDir || S.cwd);
}
function relTime(t) {
  if (!t) return '';
  const d = Date.now() / 1000 - t;
  if (d < 60) return 'just now'; if (d < 3600) return Math.round(d / 60) + ' min'; if (d < 86400) return Math.round(d / 3600) + ' h';
  return Math.round(d / 86400) + ' d';
}
function fmtSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' kB' : (n / 1048576).toFixed(1) + ' MB'; }

function showHelp() {
  const D = $('#modal');
  const k = (a, b) => `<div><kbd>${a}</kbd> ${b}</div>`;
  D.innerHTML = `<div class="dlg"><h3>Keys and mouse</h3><div class="help">
  <h4>Plotting</h4>
  <div>Pick a plot in <b>Results</b>, then double-click / Enter / drag signals onto the graph.</div>
  <div>Drop on a strip to add it there, on the bottom band for a new strip. Hold Alt to overlay the signal from every open file.</div>
  ${k('Shift+Enter', 'plot into new strip(s)')}
  <div>AC signals plot as dB20; right-click the legend for phase / mag / real / imag, or "Bode plot" in the signal menu.</div>
  <div><b>Sweep families</b> (nested <code>dc v1 … v2 …</code>, <code>alter</code>/<code>foreach</code> loops, several files) are drawn as one trace with one curve per step, labelled by the stepped value. Click <b>×N</b> in the legend to pick curves (Alt-click = solo).</div>
  <h4>Zoom / pan</h4>
  <div>Drag a box = zoom (flat box = x only, thin = y only, Shift = x only)</div>
  <div>Wheel zooms x. Shift+wheel, or wheel over a y axis, zooms y. Ctrl+wheel pans x.</div>
  <div>Middle-drag or Alt+drag pans. Drag an axis to pan it, double-click it to fit it.</div>
  ${k('F', 'fit all')} ${k('X', 'fit x')} ${k('Y', 'fit y of strip under mouse')} ${k('Ctrl+Z / Z', 'undo')} ${k('Ctrl+Shift+Z / Ctrl+Y / Shift+Z', 'redo')} ${k('+ / −', 'zoom x in / out')}
  <div>Undo covers traces, expressions, colours, markers, zoom, log axes, strips and tabs.</div>
  ${k('L', 'log y (strip)')} ${k('Shift+L', 'log x')}
  <h4>Markers (at the mouse)</h4>
  ${k('V', 'vertical marker: values of every trace/curve, Δ between markers')}
  ${k('H', 'horizontal marker: every crossing, rise/fall')}
  ${k('M', 'point marker snapped to nearest curve')}
  ${k('A / B', 'delta pair: Δx, Δy, slope')}
  <div>Drag a marker to move it, double-click it to type an exact position. <kbd>Del</kbd> removes the marker under the mouse, <kbd>Shift+Del</kbd> removes all. Values are listed in the <b>Markers</b> table; Copy gives tab-separated text.</div>
  <h4>Other</h4>
  ${k('R', 'reload all files (traces, zoom, markers kept)')} ${k('O', 'open file')} ${k('C', 'calculator')} ${k('E', 'edit selected trace')}
  ${k('Del', 'delete selected trace')} ${k('Esc', 'clear selection')} ${k('?', 'this help')}
  <div>Calculator: signals by name (<code>v(out)</code>, <code>i(vds)</code>, <code>@m.xm1…[gm]</code>, bare <code>out</code> = <code>v(out)</code>, <code>{weird name}</code>), numbers with SI suffixes, + − * / ^, functions as listed. Reductions (ymax, cross, ugf, pm …) return one value per curve → <b>Eval</b>.</div>
  <div>From a shell: <code>spicescope file.raw</code> opens it in this window; <code>--plot EXPR</code> plots it straight away.</div>
  </div><div class="row" style="justify-content:flex-end"><button id="hOk" class="on">Close</button></div></div>`;
  D.hidden = false;
  $('#hOk').onclick = () => { D.hidden = true; };
  D.onclick = (e) => { if (e.target === D) D.hidden = true; };
}

// ---------------------------------------------------------------- persistence + undo history
function serializeTabs() {
  return S.tabs.map(tb => ({
    id: tb.id, name: tb.name, x: tb.x, xExpr: tb.xExpr, markers: tb.markers,
    strips: tb.strips.map(s => ({ id: s.id, weight: s.weight, axes: s.axes, traces: s.traces.map(t => ({
      id: t.id, expr: t.expr, base: t.base, label: t.label, sources: t.sources, colorIdx: t.colorIdx, color: t.color,
      visible: t.visible, hidden: [...(t.hidden || [])], width: t.width, dash: t.dash, points: t.points, unit: t.unit,
    })) })),
  }));
}
function deserializeTabs(tabs) {
  return tabs.map(tb => ({
    ...tb,
    strips: tb.strips.map(s => ({ ...s, traces: s.traces.map(t => ({ ...t, hidden: new Set(t.hidden || []), curves: [] })) })),
  }));
}

// Every change ends in save() (discrete actions: one undo step right away, batched per event)
// or saveSoon() (zoom / pan / wheel / drags: settles for 300 ms, so one gesture = one step).
// commit() writes localStorage and records a step if the graph state differs from the current
// history entry; undo/redo themselves never create steps.
const H = { list: [], idx: -1, max: 300 };

function save() {
  if (save._q) return;
  save._q = true;
  queueMicrotask(() => { save._q = false; commit(); });
}

function saveSoon() {
  clearTimeout(save._t);
  save._t = setTimeout(commit, 300);
}

function commit() {
  clearTimeout(save._t); save._t = 0;
  const tabs = serializeTabs();
  const snap = JSON.stringify(tabs);
  if (snap !== H.list[H.idx]?.snap) {
    H.list = H.list.slice(0, H.idx + 1);
    H.list.push({ snap, active: S.active });
    if (H.list.length > H.max) H.list.shift();
    H.idx = H.list.length - 1;
  } else if (H.list[H.idx]) H.list[H.idx].active = S.active;
  updateUndoButtons();
  const o = {
    v: 1, active: S.active, addMode: S.addMode, autoReload: S.autoReload, theme: S.theme, labels: S.labels,
    sel: S.sel, calcHist: S.calcHist, lastDir: S.lastDir, recentDirs: S.recentDirs, internals: S.internals,
    datasets: [...S.datasets.keys()],
    sideW: $('#side').style.width, bottomH: $('#bottom').style.height, collapsed: $('#bottom').classList.contains('collapsed'),
    tabs,
  };
  try { localStorage.setItem(SKEY, JSON.stringify(o)); } catch { /* quota */ }
}

/** short name of what changed between two snapshots, for the status line and button tooltips */
function describeStep(aSnap, bSnap) {
  if (!aSnap || !bSnap) return 'change';
  const a = JSON.parse(aSnap), b = JSON.parse(bSnap);
  if (a.length !== b.length) return a.length < b.length ? 'new tab' : 'close tab';
  for (let i = 0; i < a.length; i++) {
    const A = a[i], B = b[i];
    const tr = (t) => t.strips.flatMap(s => s.traces);
    const ta = tr(A), tb = tr(B);
    if (ta.length !== tb.length) return ta.length < tb.length ? 'add trace' : 'delete trace';
    if (A.markers.length !== B.markers.length) return A.markers.length < B.markers.length ? 'add marker' : 'delete marker';
    if (JSON.stringify(A.markers) !== JSON.stringify(B.markers)) return 'move marker';
    for (let k = 0; k < ta.length; k++) {
      if (ta[k].id !== tb[k].id || A.strips.length !== B.strips.length) return 'move trace';
      if (ta[k].expr !== tb[k].expr) return 'edit expression';
      if (JSON.stringify(ta[k]) !== JSON.stringify(tb[k])) return 'trace style';
    }
    if (A.strips.length !== B.strips.length || A.strips.some((s, j) => s.weight !== B.strips[j]?.weight)) return 'strip layout';
    if (A.x.log !== B.x.log || JSON.stringify(A.strips.map(s => Object.values(s.axes).map(x => x.log))) !== JSON.stringify(B.strips.map(s => Object.values(s.axes).map(x => x.log)))) return 'log axis';
    if (JSON.stringify(A.x) !== JSON.stringify(B.x) || JSON.stringify(A.strips.map(s => s.axes)) !== JSON.stringify(B.strips.map(s => s.axes))) return 'zoom';
    if (A.name !== B.name || A.xExpr !== B.xExpr) return 'tab settings';
  }
  return 'change';
}

function applySnapshot(entry) {
  S.tabs = deserializeTabs(JSON.parse(entry.snap));
  S.active = Math.min(entry.active ?? S.active, S.tabs.length - 1);
  graph.sel = { trace: null, marker: null }; graph.hover = null;
  for (const tb of S.tabs) recomputeTab(tb);
  graph.setTab(tab()); renderTabs(); updateToolbar(); updateMarkerTable();
}

function goHistory(i) {
  H.idx = i;
  applySnapshot(H.list[i]);
  // redrawing can normalise the state (e.g. fill in axis entries); adopt that as this entry so
  // the commit below doesn't see a "new" change and drop the redo steps
  H.list[i] = { snap: JSON.stringify(serializeTabs()), active: S.active };
  commit();
}

function undo() {
  if (save._t) commit();              // a change still waiting to be recorded
  if (H.idx <= 0) { msg('nothing to undo'); return; }
  const what = describeStep(H.list[H.idx - 1].snap, H.list[H.idx].snap);
  goHistory(H.idx - 1);
  msg(`undo: ${what}`);
}

function redo() {
  if (save._t) commit();
  if (H.idx >= H.list.length - 1) { msg('nothing to redo'); return; }
  const what = describeStep(H.list[H.idx].snap, H.list[H.idx + 1].snap);
  goHistory(H.idx + 1);
  msg(`redo: ${what}`);
}

function updateUndoButtons() {
  const u = $('#bUndo'), r = $('#bRedo');
  if (!u) return;
  u.disabled = H.idx <= 0; r.disabled = H.idx >= H.list.length - 1;
  u.title = u.disabled ? 'Nothing to undo' : `Undo ${describeStep(H.list[H.idx - 1].snap, H.list[H.idx].snap)}  [Ctrl+Z]`;
  r.title = r.disabled ? 'Nothing to redo' : `Redo ${describeStep(H.list[H.idx].snap, H.list[H.idx + 1].snap)}  [Ctrl+Shift+Z]`;
}

function restore() {
  let o;
  try { o = JSON.parse(localStorage.getItem(SKEY) || localStorage.getItem('wave.session.v1') /* pre-0.1 name */ || 'null'); } catch { o = null; }
  if (!o) return [];
  Object.assign(S, { addMode: o.addMode || 'append', autoReload: !!o.autoReload, theme: o.theme || 'dark', labels: o.labels !== false,
    sel: o.sel || null, calcHist: o.calcHist || [], lastDir: o.lastDir || '', recentDirs: o.recentDirs || [], internals: !!o.internals });
  if (o.sideW) $('#side').style.width = o.sideW;
  if (o.bottomH) $('#bottom').style.height = o.bottomH;
  if (o.collapsed) $('#bottom').classList.add('collapsed');
  S.tabs = deserializeTabs(o.tabs || []);
  S.active = o.active || 0;
  return o.datasets || [];
}

// ---------------------------------------------------------------- global wiring
function setTheme(th) {
  S.theme = th; document.documentElement.dataset.theme = th; graph.theme = th;
  graph.buildLegends(); graph.draw(); updateMarkerTable();
}

function isTyping(e) { const t = e.target; return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable); }

function onKey(e) {
  if (!$('#modal').hidden) return;
  if (e.key === 'Escape') { hideMenu(); graph.sel = { trace: null, marker: null }; graph.buildLegends(); graph.draw(); return; }
  if (isTyping(e)) return;
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const kk = e.key.toLowerCase();
    if (kk === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((kk === 'z' && e.shiftKey) || kk === 'y') { e.preventDefault(); redo(); }
    return;
  }
  if (document.activeElement === $('#signals') && ['Enter', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  const k = e.key;
  const md = graph.mouseData();
  const handled = () => e.preventDefault();
  switch (k) {
    case 'v': case 'V': addMarker('v'); return handled();
    case 'h': case 'H': addMarker('h'); return handled();
    case 'm': case 'M': addMarker('m'); return handled();
    case 'a': case 'A': addMarker('a'); return handled();
    case 'b': case 'B': addMarker('b'); return handled();
    case 'f': case 'F': graph.fitAll(); return handled();
    case 'x': case 'X': graph.fitX(); return handled();
    case 'y': case 'Y': graph.fitY(md ? md.si : undefined); return handled();
    case 'z': case 'u': undo(); return handled();
    case 'Z': redo(); return handled();
    case '+': case '=': graph.zoomXBy(1 / 1.5); return handled();
    case '-': case '_': graph.zoomXBy(1.5); return handled();
    case 'l': toggleLogY(md ? md.si : S.activeStrip); return handled();
    case 'L': toggleLogX(); return handled();
    case 'r': case 'R': reloadAll(); return handled();
    case 'o': case 'O': openBrowser(); return handled();
    case 'c': case 'C': showPanel('calc'); $('#calcIn').focus(); return handled();
    case 'e': case 'E': if (graph.sel.trace) editTrace(graph.sel.trace); return handled();
    case '?': showHelp(); return handled();
    case 'Delete': case 'Backspace': {
      if (e.shiftKey) { tab().markers = []; graph.draw(); updateMarkerTable(); save(); return handled(); }
      const m = graph.hover || graph.sel.marker;
      if (m) deleteMarker(m); else if (graph.sel.trace) deleteTrace(graph.sel.trace);
      return handled();
    }
  }
}

function setupResizers() {
  $('#resizer').addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const mv = (ev) => { $('#side').style.width = Math.max(160, Math.min(innerWidth * 0.6, ev.clientX)) + 'px'; };
    const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); save(); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up);
  });
  $('.btabs').addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const B = $('#bottom'), y0 = e.clientY, h0 = B.getBoundingClientRect().height;
    const mv = (ev) => { B.classList.remove('collapsed'); B.style.height = Math.max(30, Math.min(innerHeight * 0.7, h0 - (ev.clientY - y0))) + 'px'; };
    const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); save(); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up);
  });
  $('.btabs').style.cursor = 'row-resize';
}

function setupFileDrop() {
  const R = $('#side');
  R.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes('text/uri-list')) { e.preventDefault(); $('#results').classList.add('droptarget'); } });
  R.addEventListener('dragleave', () => $('#results').classList.remove('droptarget'));
  R.addEventListener('drop', (e) => {
    $('#results').classList.remove('droptarget');
    const uris = (e.dataTransfer.getData('text/uri-list') || '').split(/\r?\n/).filter(u => u.startsWith('file://'));
    if (uris.length) { e.preventDefault(); openPaths(uris.map(u => decodeURIComponent(new URL(u).pathname))); return; }
    if (e.dataTransfer.files.length) { e.preventDefault(); msg('drop from a file manager that provides paths, or use Open… (reload needs the path)', 'err'); }
  });
}

async function main() {
  const dsPaths = restore();
  setTheme(S.theme);
  if (!S.tabs.length) newTab();
  setupSignals(); setupCalc(); setupResizers(); setupFileDrop();
  $('#bOpen').onclick = () => openBrowser();
  $('#bReload').onclick = () => reloadAll();
  $('#cAuto').onchange = (e) => { S.autoReload = e.target.checked; save(); if (S.autoReload) reloadAll(true); };
  for (const b of document.querySelectorAll('#addMode button')) b.onclick = () => { S.addMode = b.dataset.m; updateToolbar(); save(); };
  $('#bFit').onclick = () => graph.fitAll();
  $('#bUndo').onclick = undo;
  $('#bRedo').onclick = redo;
  $('#bLogX').onclick = toggleLogX;
  $('#bLogY').onclick = () => toggleLogY();
  for (const b of document.querySelectorAll('[data-mk]')) b.onclick = () => {
    if (b.dataset.mk === 'clear') { tab().markers = []; graph.draw(); updateMarkerTable(); save(); } else addMarker(b.dataset.mk);
  };
  $('#bLabels').onclick = () => { S.labels = !S.labels; graph.showLabels = S.labels; graph.draw(); updateToolbar(); save(); };
  $('#bPNG').onclick = savePNG;
  $('#bCSV').onclick = saveCSV;
  $('#bTheme').onclick = () => { setTheme(S.theme === 'dark' ? 'light' : 'dark'); save(); };
  $('#bHelp').onclick = showHelp;
  for (const b of document.querySelectorAll('.btabs [data-p]')) b.onclick = () => showPanel(b.dataset.p);
  $('#bCollapse').onclick = () => { $('#bottom').classList.toggle('collapsed'); save(); };
  $('#bCopyTbl').onclick = () => { navigator.clipboard.writeText(tableTSV); msg('table copied (TSV)', 'ok'); };
  // a new action starts: record a still-settling zoom/pan gesture as its own undo step first
  const flushGesture = () => { if (save._t) commit(); };
  addEventListener('pointerdown', flushGesture, true);
  addEventListener('keydown', flushGesture, true);
  addEventListener('keydown', onKey);
  addEventListener('pointerdown', (e) => { if (!e.target.closest('#menu')) hideMenu(); });
  addEventListener('blur', hideMenu);
  graph.showLabels = S.labels;
  updateToolbar(); renderTabs(); renderResults();
  graph.setTab(tab());

  let init = { cwd: '', opens: [], seq: 0 };
  try { init = await (await api('/api/init')).json(); } catch { msg('server not reachable', 'err'); }
  S.cwd = init.cwd;
  pollSeq = init.seq || 0;
  const cli = init.opens || [];
  await Promise.all(dsPaths.map(p => loadDataset(p)));
  for (const p of dsPaths) if (!S.datasets.get(p)?.plots) S.datasets.delete(p);
  if (cli.length) await openFromCli(cli, init.plot);
  else if (S.sel && !getPlot(S.sel)) S.sel = null;
  if (!S.sel) { const first = [...S.datasets.values()].find(d => d.plots); if (first) S.sel = { path: first.path, key: pickDefaultPlot(first).key }; }
  recomputeAll(); renderResults(); renderSignals(); updateCalcCtx(); $('#cInternals').checked = S.internals;
  activateTab(S.active); updateEmptyHint();
  commit();                            // history starts at the restored session
  setInterval(poll, 1000);
  const st = new URLSearchParams(location.search).get('selftest');
  if (st) (await import('./selftest.js')).run(st, window.spicescope).catch(e => report('selftest: ' + e.stack));
}

// client errors -> server log
const report = (m) => { try { navigator.sendBeacon('/api/log', JSON.stringify({ msg: String(m) })); } catch { /* */ } };
addEventListener('error', (e) => report(`${e.message} @ ${e.filename}:${e.lineno}`));
addEventListener('pagehide', () => navigator.sendBeacon('/api/bye', JSON.stringify({ client: CLIENT })));
addEventListener('unhandledrejection', (e) => report('unhandled: ' + (e.reason?.stack || e.reason)));
// debugging / scripted tests
window.spicescope = { S, H, undo, redo, commit, describeStep, graph, openPaths, addTraces, itemsFor, addMarker, reloadAll, selectPlot, tab, showPanel, recomputeAll, activateTab, bode };

main();
