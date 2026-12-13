// Waveform calculator: expressions over raw-file vectors.
// Values: number | {re:Float64Array, im:Float64Array|null, seg:bool, u:unit}
//   seg=true  -> one value per sweep segment (result of a reduction like ymax, cross, ugf)
// Signal references: exact variable name (case-insensitive, longest match), {any name},
// or a bare node name n -> v(n).

import { parseEng } from './fmt.js';

export const FUNCS_HELP = {
  db20: 'db20(x)  20·log10|x|', db10: 'db10(x)  10·log10|x|', mag: 'mag(x)  |x|', abs: 'abs(x)',
  phase: 'phase(x)  wrapped phase [deg]', uphase: 'uphase(x)  unwrapped phase [deg]', real: 'real(x)', imag: 'imag(x)',
  deriv: 'deriv(y)  dy/dx per sweep curve', integ: 'integ(y)  running ∫y dx', groupdelay: 'groupdelay(h)  -dφ/dω',
  sqrt: 'sqrt(x)', log10: 'log10(x)', ln: 'ln(x)', exp: 'exp(x)', sin: 'sin', cos: 'cos', atan: 'atan',
  conj: 'conj(x)', min: 'min(a,b)', max: 'max(a,b)',
  ymax: 'ymax(y)  per curve', ymin: 'ymin(y)', pp: 'pp(y)  peak-to-peak', avg: 'avg(y)  ∫y dx / Δx', rms: 'rms(y)',
  value: 'value(y, x0)  y at x0', cross: 'cross(y, level, n=1, edge=0)  x of nth crossing (edge 1=rise -1=fall)',
  xmax: 'xmax(y)  x at max', xmin: 'xmin(y)', bw: 'bw(h)  -3 dB bandwidth', ugf: 'ugf(h)  unity-gain freq',
  pm: 'pm(h)  phase margin [deg]', gmargin: 'gmargin(h)  gain margin [dB]',
  rise: 'rise(y, lo=0.1, hi=0.9)  first rise time', fall: 'fall(y, lo=0.1, hi=0.9)', freq: 'freq(y, level)  mean freq from rising crossings',
  period: 'period(y, level)', xval: 'xval  the sweep/scale vector',
};

// ---------- tokenizer / parser ----------
function tokenize(src, names) {
  const toks = [];
  const lowerNames = names.map(n => n.toLowerCase()).sort((a, b) => b.length - a.length);
  const lsrc = src.toLowerCase();
  let i = 0;
  const idch = /[A-Za-z0-9_]/;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '{') {
      const j = src.indexOf('}', i);
      if (j < 0) throw new Error('missing }');
      toks.push({ t: 'var', v: src.slice(i + 1, j).trim() }); i = j + 1; continue;
    }
    if (/[0-9.]/.test(c)) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?:meg|[afpnuµmkgt](?![a-z0-9_]))?/i.exec(src.slice(i));
      if (m) { toks.push({ t: 'num', v: parseEng(m[0]) }); i += m[0].length; continue; }
    }
    // longest variable-name match (names may contain ( ) . # @ [ ] etc.)
    let matched = null;
    if (!/[+\-*/^,)]/.test(c)) {
      for (const n of lowerNames) {
        if (lsrc.startsWith(n, i)) {
          const nx = src[i + n.length];
          if (nx === undefined || !idch.test(nx) || !idch.test(n[n.length - 1])) { matched = n; break; }
        }
      }
    }
    if (matched) {
      // don't treat function-like "db20(" style identifiers as vars
      toks.push({ t: 'var', v: src.slice(i, i + matched.length) }); i += matched.length; continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) { toks.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    if ('+-*/^(),'.includes(c)) { toks.push({ t: c }); i++; continue; }
    throw new Error(`unexpected '${c}' at ${i}`);
  }
  return toks;
}

export function compile(src, names) {
  const toks = tokenize(src, names);
  let p = 0;
  const peek = () => toks[p];
  const eat = (t) => { if (!toks[p] || toks[p].t !== t) throw new Error(`expected ${t}`); return toks[p++]; };
  function primary() {
    const tk = toks[p++];
    if (!tk) throw new Error('unexpected end');
    if (tk.t === 'num') return { k: 'num', v: tk.v };
    if (tk.t === 'var') return { k: 'var', name: tk.v };
    if (tk.t === '(') { const e = expr(); eat(')'); return e; }
    if (tk.t === '-') return { k: 'neg', a: unary() };
    if (tk.t === '+') return unary();
    if (tk.t === 'id') {
      if (peek() && peek().t === '(') {
        p++;
        const args = [];
        if (peek() && peek().t !== ')') { args.push(expr()); while (peek() && peek().t === ',') { p++; args.push(expr()); } }
        eat(')');
        return { k: 'call', f: tk.v.toLowerCase(), args };
      }
      return { k: 'id', name: tk.v };
    }
    throw new Error(`unexpected ${tk.t}`);
  }
  function unary() { return primary(); }
  function power() {
    const b = unary();
    if (peek() && peek().t === '^') { p++; return { k: 'bin', op: '^', a: b, b: power() }; }
    return b;
  }
  function term() {
    let a = power();
    while (peek() && (peek().t === '*' || peek().t === '/')) { const op = toks[p++].t; a = { k: 'bin', op, a, b: power() }; }
    return a;
  }
  function expr() {
    let a = term();
    while (peek() && (peek().t === '+' || peek().t === '-')) { const op = toks[p++].t; a = { k: 'bin', op, a, b: term() }; }
    return a;
  }
  const ast = expr();
  if (p < toks.length) throw new Error(`unexpected '${toks[p].t === 'id' || toks[p].t === 'var' ? toks[p].v : toks[p].t}'`);
  return ast;
}

/** Variable names referenced by an expression (for validity checks). */
export function refs(ast, out = new Set()) {
  if (!ast) return out;
  if (ast.k === 'var' || ast.k === 'id') out.add(ast.name);
  for (const c of [ast.a, ast.b, ...(ast.args || [])]) if (c) refs(c, out);
  return out;
}

// ---------- evaluation ----------
const isNum = (v) => typeof v === 'number';
const vec = (re, im, seg, u) => ({ re, im: im || null, seg: !!seg, u: u || '' });

function uMul(a, b) { if (!a) return b; if (!b) return a; if ((a === 'V' && b === 'A') || (a === 'A' && b === 'V')) return 'W'; return a + '·' + b; }
function uDiv(a, b) {
  if (a === b) return '';
  const t = { 'A/V': 'S', 'V/A': 'Ω', 'W/V': 'A', 'W/A': 'V', 'C/V': 'F', 'C/s': 'A' };
  if (t[a + '/' + b]) return t[a + '/' + b];
  if (!b) return a;
  return (a || '1') + '/' + b;
}

function expandSeg(v, ctx) {
  const n = ctx.n; const re = new Float64Array(n); const im = v.im ? new Float64Array(n) : null;
  ctx.segs.forEach(([s, e], k) => { re.fill(v.re[k], s, e); if (im) im.fill(v.im[k], s, e); });
  return vec(re, im, false, v.u);
}

function binop(op, a, b, ctx) {
  if (isNum(a) && isNum(b)) {
    switch (op) { case '+': return a + b; case '-': return a - b; case '*': return a * b; case '/': return a / b; case '^': return a ** b; }
  }
  if (!isNum(a) && !isNum(b) && a.seg !== b.seg) { if (a.seg) a = expandSeg(a, ctx); else b = expandSeg(b, ctx); }
  const proto = isNum(a) ? b : a;
  const n = proto.re.length;
  const cplx = (!isNum(a) && a.im) || (!isNum(b) && b.im);
  const ar = isNum(a) ? null : a.re, ai = isNum(a) ? null : a.im, br = isNum(b) ? null : b.re, bi = isNum(b) ? null : b.im;
  const an = isNum(a) ? a : 0, bn = isNum(b) ? b : 0;
  const ua = isNum(a) ? '' : a.u, ub = isNum(b) ? '' : b.u;
  const re = new Float64Array(n), im = cplx ? new Float64Array(n) : null;
  for (let i = 0; i < n; i++) {
    const xr = ar ? ar[i] : an, xi = ai ? ai[i] : 0, yr = br ? br[i] : bn, yi = bi ? bi[i] : 0;
    if (!cplx) {
      switch (op) { case '+': re[i] = xr + yr; break; case '-': re[i] = xr - yr; break; case '*': re[i] = xr * yr; break; case '/': re[i] = xr / yr; break; case '^': re[i] = xr ** yr; break; }
    } else {
      switch (op) {
        case '+': re[i] = xr + yr; im[i] = xi + yi; break;
        case '-': re[i] = xr - yr; im[i] = xi - yi; break;
        case '*': re[i] = xr * yr - xi * yi; im[i] = xr * yi + xi * yr; break;
        case '/': { const d = yr * yr + yi * yi; re[i] = (xr * yr + xi * yi) / d; im[i] = (xi * yr - xr * yi) / d; break; }
        case '^': { const r = Math.hypot(xr, xi) ** yr, th = Math.atan2(xi, xr) * yr; re[i] = r * Math.cos(th); im[i] = r * Math.sin(th); break; }
      }
    }
  }
  let u = '';
  if (op === '+' || op === '-') u = ua || ub;
  else if (op === '*') u = uMul(ua, ub);
  else if (op === '/') u = isNum(b) ? ua : uDiv(ua, ub);
  return vec(re, im, proto.seg, u);
}

function map(v, f, u) {
  if (isNum(v)) return f(v, 0);
  const re = new Float64Array(v.re.length);
  for (let i = 0; i < re.length; i++) re[i] = f(v.re[i], v.im ? v.im[i] : 0);
  return vec(re, null, v.seg, u === undefined ? v.u : u);
}

function needVec(v, f) { if (isNum(v) || v.seg) throw new Error(`${f}() needs a waveform`); return v; }

function perSeg(ctx, v, f, u) {
  v = needVec(v, 'function');
  const out = new Float64Array(ctx.segs.length);
  ctx.segs.forEach(([s, e], k) => { out[k] = f(s, e, k); });
  return vec(out, null, true, u === undefined ? v.u : u);
}

function magArr(v, s, e) { const out = new Float64Array(e - s); for (let i = s; i < e; i++) out[i - s] = v.im ? Math.hypot(v.re[i], v.im[i]) : Math.abs(v.re[i]); return out; }

function unwrapDeg(v, ctx) {
  const n = v.re.length, out = new Float64Array(n);
  for (const [s, e] of ctx.segs) {
    let off = 0, prev = NaN;
    for (let i = s; i < e; i++) {
      const p = Math.atan2(v.im ? v.im[i] : 0, v.re[i]) * 180 / Math.PI;
      if (!isNaN(prev)) { const d = p + off - prev; if (d > 180) off -= 360; else if (d < -180) off += 360; }
      out[i] = p + off; prev = out[i];
    }
    // reference the curve so the low-frequency phase sits in (-180, 180]
    if (e > s) { const sh = Math.round(out[s] / 360) * 360; if (sh) for (let i = s; i < e; i++) out[i] -= sh; }
  }
  return out;
}

// crossings of y (array over [s,e)) through level; returns x positions
function crossings(x, y, s, e, level, edge) {
  const res = [];
  for (let i = s + 1; i < e; i++) {
    const a = y[i - 1] - level, b = y[i] - level;
    if (isNaN(a) || isNaN(b)) continue;
    if ((a < 0 && b >= 0) || (a > 0 && b <= 0) || (a === 0 && i === s + 1 && b !== 0)) {
      const dir = b > a ? 1 : -1;
      if (edge && dir !== edge) continue;
      const t = a === b ? 0 : a / (a - b);
      res.push(x[i - 1] + t * (x[i] - x[i - 1]));
    }
  }
  return res;
}

function interpAt(x, y, s, e, x0) {
  const inc = x[e - 1] >= x[s];
  for (let i = s + 1; i < e; i++) {
    const lo = inc ? x[i - 1] : x[i], hi = inc ? x[i] : x[i - 1];
    if (x0 >= lo && x0 <= hi) {
      const t = x[i] === x[i - 1] ? 0 : (x0 - x[i - 1]) / (x[i] - x[i - 1]);
      return y[i - 1] + t * (y[i] - y[i - 1]);
    }
  }
  return NaN;
}

function argScalar(a, k) { if (a === undefined) return undefined; if (isNum(a)) return a; if (a.seg) return a.re[k]; throw new Error('expected a number'); }

const FUNCS = {
  db20: (ctx, [x]) => map(x, (r, i) => 20 * Math.log10(Math.hypot(r, i)), 'dB'),
  db10: (ctx, [x]) => map(x, (r, i) => 10 * Math.log10(Math.hypot(r, i)), 'dB'),
  mag: (ctx, [x]) => map(x, (r, i) => Math.hypot(r, i)),
  abs: (ctx, [x]) => map(x, (r, i) => Math.hypot(r, i)),
  real: (ctx, [x]) => map(x, (r) => r), re: (ctx, a) => FUNCS.real(ctx, a),
  imag: (ctx, [x]) => map(x, (r, i) => i), im: (ctx, a) => FUNCS.imag(ctx, a),
  phase: (ctx, [x]) => map(x, (r, i) => Math.atan2(i, r) * 180 / Math.PI, '°'),
  ph: (ctx, a) => FUNCS.phase(ctx, a),
  uphase: (ctx, [x]) => { x = needVec(x, 'uphase'); return vec(unwrapDeg(x, ctx), null, false, '°'); },
  conj: (ctx, [x]) => isNum(x) ? x : vec(x.re, x.im ? x.im.map(v => -v) : null, x.seg, x.u),
  sqrt: (ctx, [x]) => map(x, (r) => Math.sqrt(r), ''), log10: (ctx, [x]) => map(x, (r) => Math.log10(r), ''),
  ln: (ctx, [x]) => map(x, (r) => Math.log(r), ''), log: (ctx, a) => FUNCS.ln(ctx, a),
  exp: (ctx, [x]) => map(x, (r) => Math.exp(r), ''), sin: (ctx, [x]) => map(x, Math.sin, ''),
  cos: (ctx, [x]) => map(x, Math.cos, ''), tan: (ctx, [x]) => map(x, Math.tan, ''), atan: (ctx, [x]) => map(x, Math.atan, ''),
  min: (ctx, [a, b]) => { if (b === undefined) return FUNCS.ymin(ctx, [a]); const d = binop('-', a, b, ctx); return isNum(d) ? Math.min(a, b) : pick(a, b, d, ctx, true); },
  max: (ctx, [a, b]) => { if (b === undefined) return FUNCS.ymax(ctx, [a]); const d = binop('-', a, b, ctx); return isNum(d) ? Math.max(a, b) : pick(a, b, d, ctx, false); },
  deriv: (ctx, [y]) => {
    y = needVec(y, 'deriv');
    const x = ctx.x, n = y.re.length;
    const d = (arr) => {
      const o = new Float64Array(n);
      for (const [s, e] of ctx.segs) {
        if (e - s < 2) { if (e > s) o[s] = NaN; continue; }
        for (let i = s; i < e; i++) {
          const a = i === s ? i : i - 1, b = i === e - 1 ? i : i + 1;
          o[i] = (arr[b] - arr[a]) / (x[b] - x[a]);
        }
      }
      return o;
    };
    return vec(d(y.re), y.im ? d(y.im) : null, false, uDiv(y.u, ctx.xu));
  },
  integ: (ctx, [y]) => {
    y = needVec(y, 'integ');
    const x = ctx.x, o = new Float64Array(y.re.length);
    for (const [s, e] of ctx.segs) { o[s] = 0; for (let i = s + 1; i < e; i++) o[i] = o[i - 1] + 0.5 * (y.re[i] + y.re[i - 1]) * (x[i] - x[i - 1]); }
    return vec(o, null, false, uMul(y.u, ctx.xu));
  },
  groupdelay: (ctx, [h]) => {
    const ph = unwrapDeg(needVec(h, 'groupdelay'), ctx);
    const x = ctx.x, o = new Float64Array(ph.length);
    for (const [s, e] of ctx.segs) for (let i = s; i < e; i++) {
      const a = i === s ? i : i - 1, b = i === e - 1 ? i : i + 1;
      o[i] = -((ph[b] - ph[a]) * Math.PI / 180) / (2 * Math.PI * (x[b] - x[a]));
    }
    return vec(o, null, false, 's');
  },
  // ---- per-curve reductions ----
  ymax: (ctx, [y]) => perSeg(ctx, y, (s, e) => { let m = -Infinity; for (let i = s; i < e; i++) if (y.re[i] > m) m = y.re[i]; return m; }),
  ymin: (ctx, [y]) => perSeg(ctx, y, (s, e) => { let m = Infinity; for (let i = s; i < e; i++) if (y.re[i] < m) m = y.re[i]; return m; }),
  pp: (ctx, [y]) => perSeg(ctx, y, (s, e) => { let a = Infinity, b = -Infinity; for (let i = s; i < e; i++) { a = Math.min(a, y.re[i]); b = Math.max(b, y.re[i]); } return b - a; }),
  xmax: (ctx, [y]) => perSeg(ctx, y, (s, e) => { let m = -Infinity, xi = NaN; for (let i = s; i < e; i++) if (y.re[i] > m) { m = y.re[i]; xi = ctx.x[i]; } return xi; }, ctx.xu),
  xmin: (ctx, [y]) => perSeg(ctx, y, (s, e) => { let m = Infinity, xi = NaN; for (let i = s; i < e; i++) if (y.re[i] < m) { m = y.re[i]; xi = ctx.x[i]; } return xi; }, ctx.xu),
  avg: (ctx, [y]) => perSeg(ctx, y, (s, e) => {
    const x = ctx.x, dx = x[e - 1] - x[s];
    if (!dx) { let t = 0; for (let i = s; i < e; i++) t += y.re[i]; return t / (e - s); }
    let a = 0; for (let i = s + 1; i < e; i++) a += 0.5 * (y.re[i] + y.re[i - 1]) * (x[i] - x[i - 1]); return a / dx;
  }),
  rms: (ctx, [y]) => perSeg(ctx, y, (s, e) => {
    const x = ctx.x, dx = x[e - 1] - x[s];
    if (!dx) { let t = 0; for (let i = s; i < e; i++) t += y.re[i] ** 2; return Math.sqrt(t / (e - s)); }
    let a = 0; for (let i = s + 1; i < e; i++) a += 0.5 * (y.re[i] ** 2 + y.re[i - 1] ** 2) * (x[i] - x[i - 1]); return Math.sqrt(a / dx);
  }),
  value: (ctx, [y, x0]) => perSeg(ctx, y, (s, e, k) => interpAt(ctx.x, y.re, s, e, argScalar(x0, k))),
  cross: (ctx, [y, level = 0, n = 1, edge = 0]) => perSeg(ctx, y, (s, e, k) => {
    const c = crossings(ctx.x, y.re, s, e, argScalar(level, k), argScalar(edge, k));
    const nn = argScalar(n, k);
    return (nn < 0 ? c[c.length + nn] : c[nn - 1]) ?? NaN;
  }, ctx.xu),
  bw: (ctx, [h]) => perSeg(ctx, h, (s, e) => { const m = magArr(h, s, e); return crossings(ctx.x.subarray(s, e), m, 0, e - s, m[0] * Math.SQRT1_2, -1)[0] ?? NaN; }, ctx.xu),
  ugf: (ctx, [h]) => perSeg(ctx, h, (s, e) => { const m = magArr(h, s, e); return crossings(ctx.x.subarray(s, e), m, 0, e - s, 1, -1)[0] ?? NaN; }, ctx.xu),
  pm: (ctx, [h]) => {
    const ph = unwrapDeg(needVec(h, 'pm'), ctx);
    return perSeg(ctx, h, (s, e) => {
      const m = magArr(h, s, e); const xs = ctx.x.subarray(s, e);
      const f = crossings(xs, m, 0, e - s, 1, -1)[0];
      if (f === undefined) return NaN;
      return 180 + interpAt(xs, ph.subarray(s, e), 0, e - s, f);
    }, '°');
  },
  gmargin: (ctx, [h]) => {
    const ph = unwrapDeg(needVec(h, 'gmargin'), ctx);
    return perSeg(ctx, h, (s, e) => {
      const xs = ctx.x.subarray(s, e), p = ph.subarray(s, e);
      const f = crossings(xs, p, 0, e - s, -180, 0)[0];
      if (f === undefined) return NaN;
      return -20 * Math.log10(interpAt(xs, magArr(h, s, e), 0, e - s, f));
    }, 'dB');
  },
  rise: (ctx, [y, lo = 0.1, hi = 0.9]) => edgeTime(ctx, y, lo, hi, 1),
  fall: (ctx, [y, lo = 0.1, hi = 0.9]) => edgeTime(ctx, y, lo, hi, -1),
  period: (ctx, [y, level]) => perSeg(ctx, y, (s, e, k) => {
    let lv = argScalar(level, k);
    if (lv === undefined) { let a = Infinity, b = -Infinity; for (let i = s; i < e; i++) { a = Math.min(a, y.re[i]); b = Math.max(b, y.re[i]); } lv = (a + b) / 2; }
    const c = crossings(ctx.x, y.re, s, e, lv, 1);
    return c.length < 2 ? NaN : (c[c.length - 1] - c[0]) / (c.length - 1);
  }, ctx.xu),
  freq: (ctx, args) => { const p = FUNCS.period(ctx, args); return vec(p.re.map(v => 1 / v), null, true, ctx.xu === 's' ? 'Hz' : ''); },
};

function pick(a, b, d, ctx, takeMin) {
  const A = isNum(a) ? null : (a.seg && !d.seg ? expandSeg(a, ctx) : a), B = isNum(b) ? null : (b.seg && !d.seg ? expandSeg(b, ctx) : b);
  const re = d.re.map((dv, i) => ((dv < 0) === takeMin ? (A ? A.re[i] : a) : (B ? B.re[i] : b)));
  return vec(re, null, d.seg, d.u);
}

function edgeTime(ctx, y, lo, hi, dir) {
  return perSeg(ctx, y, (s, e, k) => {
    let a = Infinity, b = -Infinity; for (let i = s; i < e; i++) { a = Math.min(a, y.re[i]); b = Math.max(b, y.re[i]); }
    const l = a + argScalar(lo, k) * (b - a), h = a + argScalar(hi, k) * (b - a);
    const c1 = crossings(ctx.x, y.re, s, e, dir > 0 ? l : h, dir);
    if (!c1.length) return NaN;
    const c2 = crossings(ctx.x, y.re, s, e, dir > 0 ? h : l, dir).filter(v => v >= c1[0]);
    return c2.length ? c2[0] - c1[0] : NaN;
  }, ctx.xu);
}

/**
 * Evaluate an expression on a plot (from raw.js buildPlots).
 * Returns a value object (see top of file) or a number.
 */
export function evaluate(src, plot) {
  const names = plot.vars.map(v => v.name);
  const ast = typeof src === 'string' ? compile(src, names) : src;
  const sc = plot.data[0];
  const ctx = { x: sc.re, xu: plot.vars[0].unit, segs: plot.segments, n: plot.npoints };
  const getVar = (name) => {
    let k = plot.byName.get(name.toLowerCase());
    if (k === undefined) k = plot.byName.get(`v(${name.toLowerCase()})`);
    if (k === undefined) return undefined;
    const d = plot.data[k];
    return vec(d.re, d.im, false, plot.vars[k].unit);
  };
  function ev(n) {
    switch (n.k) {
      case 'num': return n.v;
      case 'var': { const v = getVar(n.name); if (!v) throw new Error(`unknown signal ${n.name}`); return v; }
      case 'id': {
        const nm = n.name.toLowerCase();
        if (nm === 'xval' || nm === 'x') return vec(sc.re, null, false, ctx.xu);
        if (nm === 'pi') return Math.PI;
        const v = getVar(n.name); if (v) return v;
        throw new Error(`unknown signal ${n.name}`);
      }
      case 'neg': { const a = ev(n.a); return isNum(a) ? -a : binop('*', a, -1, ctx); }
      case 'bin': return binop(n.op, ev(n.a), ev(n.b), ctx);
      case 'call': {
        const f = FUNCS[n.f];
        if (!f) throw new Error(`unknown function ${n.f}()`);
        return f(ctx, n.args.map(ev));
      }
    }
    throw new Error('bad node');
  }
  return ev(ast);
}
