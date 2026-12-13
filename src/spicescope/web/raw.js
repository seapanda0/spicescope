// ngspice / spice3 raw file parser + sweep-family analysis.
// Handles binary and ASCII, real and complex, several plots per file, truncated files
// (simulation still running) and nested sweeps (scale resets -> one curve per segment).

const UNIT_OF_TYPE = {
  time: 's', frequency: 'Hz', voltage: 'V', current: 'A', capacitance: 'F',
  admittance: 'S', impedance: 'Ω', 'inductance': 'H', temperature: '°C', charge: 'C',
};

export function unitOfType(type) { return UNIT_OF_TYPE[(type || '').toLowerCase()] ?? ''; }

const latin1 = new TextDecoder('latin1');

function readLine(u8, pos) {
  let e = u8.indexOf(10, pos);
  if (e < 0) e = u8.length;
  let line = latin1.decode(u8.subarray(pos, e));
  if (line.endsWith('\r')) line = line.slice(0, -1);
  return [line, e + 1];
}

/** Parse a raw file. Returns {plots:[{title,date,plotname,flags,complex,vars,npoints,data}]}. */
export function parseRaw(buf) {
  const u8 = new Uint8Array(buf);
  const plots = [];
  let pos = 0;
  while (pos < u8.length) {
    const hdr = { title: '', date: '', plotname: '', flags: '', nvars: 0, npoints: 0 };
    const vars = [];
    let mode = null;
    while (pos < u8.length) {
      let line; [line, pos] = readLine(u8, pos);
      const t = line.trim();
      if (!t) continue;
      const ci = t.indexOf(':');
      const key = ci >= 0 ? t.slice(0, ci).trim().toLowerCase() : '';
      const val = ci >= 0 ? t.slice(ci + 1).trim() : '';
      if (key === 'binary') { mode = 'binary'; break; }
      if (key === 'values') { mode = 'ascii'; break; }
      if (key === 'title') hdr.title = val;
      else if (key === 'date') hdr.date = val;
      else if (key === 'plotname') hdr.plotname = val;
      else if (key === 'flags') hdr.flags = val.toLowerCase();
      else if (key === 'no. variables') hdr.nvars = parseInt(val, 10);
      else if (key === 'no. points') hdr.npoints = parseInt(val, 10);
      else if (key === 'variables') {
        const pushVar = (s) => {
          const f = s.trim().split(/\s+/);
          if (f.length >= 3) {
            const dm = f.slice(3).map(x => /^dims=(\d+)/.exec(x)).find(Boolean);
            vars.push({ name: f[1], type: f[2], unit: unitOfType(f[2]), dims: dm ? parseInt(dm[1], 10) : 0 });
          }
          else if (f.length === 2) vars.push({ name: f[1], type: '', unit: '' });
        };
        if (val) pushVar(val);
        while (vars.length < hdr.nvars && pos < u8.length) {
          let vl; [vl, pos] = readLine(u8, pos);
          if (vl.trim()) pushVar(vl);
        }
      }
    }
    if (!mode || !vars.length) break;
    const complex = /complex/.test(hdr.flags);
    const nv = vars.length;
    let data, npts;
    if (mode === 'binary') {
      const bpv = complex ? 16 : 8;
      const avail = Math.floor((u8.length - pos) / (nv * bpv));
      npts = Math.min(hdr.npoints || avail, avail);
      const nd = npts * nv * (complex ? 2 : 1);
      const all = new Float64Array(u8.slice(pos, pos + nd * 8).buffer); // slice -> aligned copy
      pos += nd * 8;
      data = vars.map(() => ({ re: new Float64Array(npts), im: complex ? new Float64Array(npts) : null }));
      if (complex) {
        for (let p = 0, k = 0; p < npts; p++) for (let v = 0; v < nv; v++, k += 2) {
          data[v].re[p] = all[k]; data[v].im[p] = all[k + 1];
        }
      } else {
        for (let p = 0, k = 0; p < npts; p++) for (let v = 0; v < nv; v++, k++) data[v].re[p] = all[k];
      }
    } else {
      // ASCII: "<idx> <v0>\n <v1>\n ..." complex values as "re,im"
      const text = latin1.decode(u8.subarray(pos));
      const re = /\S+/g;
      const cols = vars.map(() => ({ re: [], im: complex ? [] : null }));
      let stopAt = text.length;
      npts = 0;
      outer: for (;;) {
        const save = re.lastIndex;
        const m = re.exec(text);
        if (!m) break;
        if (!/^[0-9]+$/.test(m[0])) { stopAt = save; break; }
        const vals = [];
        for (let v = 0; v < nv; v++) {
          const mm = re.exec(text);
          if (!mm) break outer;
          vals.push(mm[0]);
        }
        for (let v = 0; v < nv; v++) {
          if (complex) {
            const [a, b] = vals[v].split(',');
            cols[v].re.push(parseFloat(a)); cols[v].im.push(parseFloat(b ?? '0'));
          } else cols[v].re.push(parseFloat(vals[v]));
        }
        npts++;
        if (hdr.npoints && npts >= hdr.npoints) { stopAt = re.lastIndex; break; }
      }
      data = cols.map(c => ({ re: Float64Array.from(c.re), im: c.im ? Float64Array.from(c.im) : null }));
      pos += stopAt; // latin1: one char == one byte
    }
    plots.push({ ...hdr, complex, vars, npoints: npts, data });
  }
  return { plots };
}

/** Split a scale vector into monotonic sweep segments ([start,end) pairs). */
export function findSegments(x, n) {
  if (n < 3) return [[0, n]];
  let d = 0;
  for (let i = 1; i < n; i++) { const df = x[i] - x[i - 1]; if (df !== 0) { d = Math.sign(df); break; } }
  if (!d) return [[0, n]];
  const segs = []; let s = 0;
  for (let i = 1; i < n; i++) {
    if ((x[i] - x[i - 1]) * d < 0) { segs.push([s, i]); s = i; }
  }
  segs.push([s, n]);
  return segs;
}

function segStats(arr, s, e) {
  let mn = Infinity, mx = -Infinity;
  for (let i = s; i < e; i++) { const v = arr[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  return [mn, mx];
}

/** Variables that are constant within every segment but differ between segments: the stepped params. */
export function findStepParams(plot) {
  const segs = plot.segments;
  if (segs.length < 2) return [];
  const cands = [];
  for (let v = 1; v < plot.vars.length; v++) {
    const d = plot.data[v];
    if (d.im) continue;
    const vals = [];
    let ok = true, gmax = 0;
    for (const [s, e] of segs) {
      const [mn, mx] = segStats(d.re, s, e);
      const tol = 1e-9 * Math.max(Math.abs(mn), Math.abs(mx)) + 1e-18;
      if (!(mx - mn <= tol)) { ok = false; break; }
      vals.push(mn); gmax = Math.max(gmax, Math.abs(mn));
    }
    if (!ok) continue;
    const [mn, mx] = [Math.min(...vals), Math.max(...vals)];
    if (!(mx - mn > 1e-6 * gmax) || gmax < 1e-20) continue;
    const name = plot.vars[v].name;
    let score = name.length;
    if (/[#@]/.test(name)) score += 1000;
    if (plot.vars[v].type !== 'voltage') score += 100;
    cands.push({ name, unit: plot.vars[v].unit, values: vals, score });
  }
  cands.sort((a, b) => a.score - b.score);
  // greedy: add params until every segment has a unique label
  const chosen = [];
  const key = (i) => chosen.map(c => c.values[i].toPrecision(6)).join('|');
  for (const c of cands) {
    if (chosen.length && new Set(segs.map((_, i) => key(i))).size === segs.length) break;
    const before = chosen.length ? new Set(segs.map((_, i) => key(i))).size : 1;
    chosen.push(c);
    const after = new Set(segs.map((_, i) => key(i))).size;
    if (after <= before && chosen.length > 1) chosen.pop();
  }
  return chosen;
}

/**
 * Build the browsable plot list for a parsed file: consecutive plots with the same name and
 * variables (alter / foreach loops) are merged into one family; nested sweeps are split
 * into segments. Each plot gets {key, segments, params, segLabels, byName}.
 */
export function buildPlots(parsed) {
  const out = [];
  const src = parsed.plots;
  const sameShape = (a, b) => a.plotname === b.plotname && a.complex === b.complex &&
    a.vars.length === b.vars.length && a.vars.every((v, i) => v.name === b.vars[i].name) && a.npoints > 1 && b.npoints > 1;
  let i = 0;
  const counts = {};
  for (const p of src) chooseScale(p);
  while (i < src.length) {
    let j = i + 1;
    while (j < src.length && sameShape(src[i], src[j])) j++;
    const group = src.slice(i, j);
    let plot;
    if (group.length === 1) {
      plot = { ...group[0], runs: 1 };
    } else {
      const n = group.reduce((a, p) => a + p.npoints, 0);
      const data = group[0].vars.map((_, v) => {
        const re = new Float64Array(n); const im = group[0].complex ? new Float64Array(n) : null;
        let o = 0;
        for (const p of group) { re.set(p.data[v].re, o); if (im) im.set(p.data[v].im, o); o += p.npoints; }
        return { re, im };
      });
      plot = { ...group[0], npoints: n, data, runs: group.length };
    }
    // segments: nested sweeps inside each run
    const segs = [];
    let o = 0;
    for (const p of group) {
      for (const [s, e] of findSegments(p.data[0].re, p.npoints)) segs.push([o + s, o + e]);
      o += p.npoints;
    }
    plot.segments = segs;
    plot.params = findStepParams(plot);
    plot.segLabels = segs.map((_, k) => plot.params.length
      ? plot.params.map(p => `${shortName(p.name)}=${engShort(p.values[k])}${p.unit}`).join(' ')
      : (segs.length > 1 ? `#${k + 1}` : ''));
    const base = plot.plotname || 'plot';
    counts[base] = (counts[base] || 0) + 1;
    plot.key = counts[base] > 1 ? `${base} #${counts[base]}` : base;
    plot.byName = new Map();
    plot.vars.forEach((v, k) => plot.byName.set(v.name.toLowerCase(), k));
    plot.scale = plot.vars[0];
    out.push(plot);
    i = j;
  }
  return out;
}

/**
 * Mark single-value vectors (dims=1, zero-padded by ngspice) as scalars, and if the first vector is
 * not a usable x axis (a scalar or constant, e.g. a `setplot const` dump), move the first monotonic
 * vector (else the first real vector) to the front so it becomes the scale.
 */
function chooseScale(p) {
  const n = p.npoints;
  p.vars.forEach(v => { v.scalar = n > 1 && v.dims === 1; });
  if (n < 2) return;
  const constant = (k) => { const a = p.data[k].re; for (let i = 1; i < n; i++) if (a[i] !== a[0]) return false; return true; };
  if (!p.vars[0].scalar && !constant(0)) return;
  const monotonic = (k) => {
    const a = p.data[k].re; let up = true, down = true;
    for (let i = 1; i < n; i++) { if (a[i] < a[i - 1]) up = false; if (a[i] > a[i - 1]) down = false; }
    return (up || down) && !constant(k);
  };
  const cands = p.vars.map((v, k) => k).filter(k => k > 0 && !p.vars[k].scalar && !p.data[k].im);
  const k = cands.find(monotonic) ?? cands[0];
  if (k === undefined) return;
  for (const arr of [p.vars, p.data]) { const [x] = arr.splice(k, 1); arr.unshift(x); }
}

function shortName(n) {
  const m = /^v\((.*)\)$/i.exec(n);
  return m ? m[1] : n;
}

function engShort(v) {
  if (v === 0) return '0';
  const pf = { '-15': 'f', '-12': 'p', '-9': 'n', '-6': 'µ', '-3': 'm', '0': '', '3': 'k', '6': 'M', '9': 'G' };
  let e = Math.floor(Math.log10(Math.abs(v)) / 3) * 3;
  e = Math.max(-15, Math.min(9, e));
  let s = (v / 10 ** e).toPrecision(4);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s + pf[String(e)];
}
