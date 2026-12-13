// node tests/test_core.mjs  — parser, family detection and calculator checks
import { readFileSync } from 'node:fs';
import { parseRaw, buildPlots } from '../src/spicescope/web/raw.js';
import { evaluate } from '../src/spicescope/web/expr.js';
import { eng, linTicks } from '../src/spicescope/web/fmt.js';

let fails = 0;
const ok = (c, msg) => { if (!c) { fails++; console.log('FAIL', msg); } else console.log('ok  ', msg); };
const near = (a, b, rel = 1e-3) => Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b));
const load = (f) => { const b = readFileSync(new URL('../testdata/' + f, import.meta.url)); return buildPlots(parseRaw(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))); };

const nd = load('nested_dc.raw');
ok(nd.length === 1 && nd[0].segments.length === 7, `nested dc -> 7 segments (got ${nd[0].segments.length})`);
ok(nd[0].params[0]?.name === 'v(g)', `nested dc param v(g) (got ${nd[0].params.map(p => p.name)})`);
console.log('     labels:', nd[0].segLabels.join(', '));

const af = load('alter_family.raw');
ok(af.length === 1 && af[0].runs === 4 && af[0].segments.length === 4, 'alter loop -> one family of 4');
console.log('     labels:', af[0].segLabels.join(', '));

const asc = load('nested_dc_ascii.raw');
ok(asc[0].npoints === 91 && near(asc[0].data[4].re[0], 0.5), 'ascii parse');
ok(near(asc[0].data[8].re[50], af[0].data[8].re[50], 1e-9), 'ascii == binary values');

const rc = load('rc.raw');
ok(rc.length === 2 && rc[0].complex && !rc[1].complex, 'ac + tran plots');
const ugf = evaluate('bw(v(out))', rc[0]);
console.log('     bw =', eng(ugf.re[0], 4, ugf.u));
// 2-pole RC: analytic check at a point
const g = evaluate('db20(v(out))', rc[0]);
ok(near(g.re[0], 0, 1) && g.u === 'dB', 'db20 low freq ~0 dB');
const gm = evaluate('deriv(-i(vds))', nd[0]);
ok(gm.u === 'S' && gm.re.length === nd[0].npoints, `deriv unit ${gm.u}`);
const idmax = evaluate('ymax(-i(vds))', nd[0]);
ok(idmax.seg && idmax.re.length === 7 && idmax.re[6] > idmax.re[0], 'per-curve ymax');
const cr = evaluate('cross(v(out), 0.5, 1, 1)', rc[1]);
console.log('     cross 0.5 rise =', eng(cr.re[0], 4, cr.u));
ok(cr.re[0] > 1e-9 && cr.re[0] < 3e-9, 'tran crossing');
ok(evaluate('2*out - 1m', rc[1]).re.length === rc[1].npoints, 'bare node name + SI number');
ok(eng(1.234e-3, 4, 'V') === '1.234 mV', 'eng ' + eng(1.234e-3, 4, 'V'));
ok(eng(6.62607e-34, 5, '') === '6.6261e-34' && eng(2.5e-15, 4, 'F') === '2.5 fF', `eng extremes: ${eng(6.62607e-34, 5, '')}, ${eng(2.5e-15, 4, 'F')}`);
console.log('     ticks', linTicks(0, 1.8, 8, 'V').map(t => t.label).join(' '));
// optional speed check on a big file of your own: BIG_RAW=/path/to/tran.raw node tests/test_core.mjs
if (process.env.BIG_RAW) {
  const big = readFileSync(process.env.BIG_RAW);
  const t0 = Date.now(); const bp = buildPlots(parseRaw(big.buffer.slice(big.byteOffset, big.byteOffset + big.length)));
  console.log(`     ${(big.length / 1e6).toFixed(1)} MB parsed in ${Date.now() - t0} ms, ${bp[0].npoints} points`);
}
const id = load('nmos_idvd.raw');
ok(id[0].segments.length === 7 && id[0].params[0].name === 'v(g)', 'nmos_idvd: 7 curves stepped by v(g)');
const cs = ['tt', 'ss', 'ff'].map(c => load(`corner_${c}.raw`));
ok(cs.every(p => p[0].plotname === 'Transient Analysis'), 'corner files load');
const cst = load('vth_vs_l.raw')[0];
ok(cst.vars[0].name === 'l_vec', `const plot: l_vec becomes the x axis (got ${cst.vars[0].name})`);
ok(cst.vars.find(v => v.name === 'pi').scalar && !cst.vars.find(v => v.name === 'vth_vec').scalar, 'dims=1 vectors are scalars');
const vth = evaluate('vth_vec', cst);
ok(vth.re.length === 12 && vth.re[0] > vth.re[11], 'vth_vec vs l_vec: 12 points, Vth falls with L');
process.exit(fails ? 1 : 0);
