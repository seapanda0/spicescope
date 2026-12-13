// Engineering-notation formatting and axis ticks.

const PREFIX = { '-24': 'y', '-21': 'z', '-18': 'a', '-15': 'f', '-12': 'p', '-9': 'n', '-6': 'µ', '-3': 'm',
  '0': '', '3': 'k', '6': 'M', '9': 'G', '12': 'T', '15': 'P', '18': 'E' };
const NOPREFIX = new Set(['dB', '°', '°C', '%']);

function trimZeros(s) { return s.includes('.') && !s.includes('e') ? s.replace(/0+$/, '').replace(/\.$/, '') : s; }

export function engExp(a) {
  if (!(a > 0) || !isFinite(a)) return 0;
  return Math.max(-24, Math.min(18, Math.floor(Math.log10(a) / 3) * 3));
}

/** 1.234e-3 -> "1.234 mV" */
export function eng(v, sig = 4, unit = '') {
  if (typeof v !== 'number' || isNaN(v)) return 'NaN';
  if (!isFinite(v)) return (v > 0 ? '+∞' : '-∞');
  if (NOPREFIX.has(unit)) return trimZeros(fixedSig(v, sig)) + (unit === '°' ? '°' : ' ' + unit);
  if (v === 0) return '0' + (unit ? ' ' + unit : '');
  // beyond femto..tera, SI prefixes stop being readable: use exponent notation
  if (Math.abs(v) < 1e-15 || Math.abs(v) >= 1e15) return v.toExponential(sig - 1).replace(/\.?0+e/, 'e') + (unit ? ' ' + unit : '');
  let e = engExp(Math.abs(v));
  let s = (v / 10 ** e).toPrecision(sig);
  if (Math.abs(parseFloat(s)) >= 1000 && e < 18) { e += 3; s = (v / 10 ** e).toPrecision(sig); }
  const p = PREFIX[String(e)];
  return trimZeros(s) + ((p || unit) ? ' ' + p + unit : '');
}

function fixedSig(v, sig) {
  if (v === 0) return '0';
  const d = Math.max(0, sig - 1 - Math.floor(Math.log10(Math.abs(v))));
  return v.toFixed(Math.min(d, 12));
}

/** Parse "1.5m", "2meg", "3e-9", "10k" etc. */
export function parseEng(s) {
  const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(meg|[afpnuµmkgt])?/i.exec(s);
  if (!m) return NaN;
  const mult = { a: 1e-18, f: 1e-15, p: 1e-12, n: 1e-9, u: 1e-6, 'µ': 1e-6, m: 1e-3, k: 1e3, meg: 1e6, g: 1e9, t: 1e12 };
  return parseFloat(m[1]) * (m[2] ? mult[m[2].toLowerCase()] : 1);
}

export function niceStep(range, maxTicks) {
  const raw = range / Math.max(1, maxTicks);
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

/** Linear ticks: [{v, label}] with a shared engineering prefix chosen from the range. */
export function linTicks(min, max, maxTicks, unit) {
  if (!(max > min)) return [];
  let step = niceStep(max - min, maxTicks);
  if (unit === '°') { const deg = [5, 10, 15, 30, 45, 90, 180, 360].find(d => (max - min) / d <= maxTicks); if (deg && step >= 5) step = deg; }
  const first = Math.ceil(min / step - 1e-9) * step;
  const ticks = [];
  const noP = NOPREFIX.has(unit);
  const e = noP ? 0 : engExp(Math.max(Math.abs(min), Math.abs(max)));
  let dec = 0;
  const sn = step / 10 ** e;
  while (dec < 12 && Math.abs(Math.round(sn * 10 ** dec) - sn * 10 ** dec) > 1e-6) dec++;
  const p = noP ? '' : PREFIX[String(e)];
  for (let v = first, k = 0; v <= max + step * 1e-9 && k < 200; k++, v = first + k * step) {
    const vv = Math.abs(v) < step * 1e-9 ? 0 : v;
    ticks.push({ v: vv, label: (vv / 10 ** e).toFixed(Math.min(dec, 12)) + (noP ? (unit === 'dB' ? ' dB' : unit) : p + unit) });
  }
  return ticks;
}

/** Log ticks: major at decades (labelled), minor 2..9 (labelled 2,5 if few decades). */
export function logTicks(min, max, unit) {
  if (!(max > min) || min <= 0) return [];
  const lo = Math.floor(Math.log10(min)), hi = Math.ceil(Math.log10(max));
  const ndec = hi - lo;
  const ticks = [];
  const stepDec = Math.max(1, Math.ceil(ndec / 12));
  for (let d = lo; d <= hi; d++) {
    for (let m = 1; m < 10; m++) {
      const v = m * 10 ** d;
      if (v < min * (1 - 1e-9) || v > max * (1 + 1e-9)) continue;
      const major = m === 1;
      const lab = major ? (d % stepDec === 0) : (ndec <= 2 && (m === 2 || m === 5));
      ticks.push({ v, major, label: lab ? eng(v, 3, unit).replace(' ', '') : '' });
    }
  }
  return ticks;
}
