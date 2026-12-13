// Scripted UI scenarios for headless screenshots:  /?selftest=family|alter|ac|tran|corners
// (development aid; not loaded in normal use)
// ?selftest=<scenario>&data=<absolute path of the repo's testdata/ folder>
const D = (new URLSearchParams(location.search).get('data') || '').replace(/\/?$/, '/');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function run(name, W) {
  const { S } = W;
  if (name.endsWith('-light')) { name = name.slice(0, -6); document.documentElement.dataset.theme = 'light'; W.graph.theme = 'light'; }
  const src = (path, key) => ({ path, key });
  if (name === 'idvd') {
    await W.openPaths([D + 'nmos_idvd.raw']);
    const k = S.sel.key;
    W.addTraces([{ expr: '-i(vds)', label: 'Id', sources: [src(D + 'nmos_idvd.raw', k)] }], 'replace');
    W.addTraces([{ expr: '@m.xm1.msky130_fd_pr__nfet_01v8[gds]', label: 'gds', sources: [src(D + 'nmos_idvd.raw', k)] }], 'strip');
    const tb = W.tab();
    tb.markers.push({ id: 'm1', type: 'v', name: 'V1', x: 0.3 }, { id: 'm2', type: 'v', name: 'V2', x: 1.2 });
    W.graph.draw(); W.showPanel('markers'); W.recomputeAll();
  }
  if (name === 'family') {
    await W.openPaths([D + 'nested_dc.raw']);
    const k = S.sel.key;
    W.addTraces([{ expr: '-i(vds)', sources: [src(D + 'nested_dc.raw', k)] }], 'replace');
    W.addTraces([{ expr: 'deriv(-i(vds))', label: 'gds', sources: [src(D + 'nested_dc.raw', k)] }], 'strip');
    await sleep(100);
    const tb = W.tab();
    tb.markers.push({ id: 'm1', type: 'v', name: 'V1', x: 0.25 }, { id: 'm2', type: 'v', name: 'V2', x: 1.2 });
    tb.markers.push({ id: 'm3', type: 'p', name: 'M1', traceId: tb.strips[0].traces[0].id, ci: 6, x: 0.6 });
    W.graph.draw(); W.showPanel('markers'); W.recomputeAll();
    await W.reloadAll();   // traces, markers and zoom must survive a reload
    if (W.tab().strips[0].traces[0].curves.length !== 7) throw new Error('reload lost curves');
  } else if (name === 'alter') {
    await W.openPaths([D + 'alter_family.raw']);
    W.addTraces([{ expr: '-i(vds)', sources: [src(D + 'alter_family.raw', S.sel.key)] }], 'replace');
    const tb = W.tab();
    tb.markers.push({ id: 'h1', type: 'h', name: 'H1', strip: tb.strips[0].id, unit: 'A', y: 1e-4 });
    W.graph.draw(); W.recomputeAll();
  } else if (name === 'ac') {
    await W.openPaths([D + 'rc.raw']);
    W.selectPlot(D + 'rc.raw', 'AC Analysis');
    W.bode('v(out)', src(D + 'rc.raw', 'AC Analysis'));
    const tb = W.tab();
    tb.markers.push({ id: 'v', type: 'v', name: 'V1', x: 1e8 });
    tb.markers.push({ id: 'a', type: 'p', name: 'A', traceId: tb.strips[0].traces[0].id, ci: 0, x: 1e7 });
    tb.markers.push({ id: 'b', type: 'p', name: 'B', traceId: tb.strips[0].traces[0].id, ci: 0, x: 1e9 });
    W.graph.draw(); W.recomputeAll();
    document.querySelector('#calcIn').value = 'bw(v(out))'; W.showPanel('calc'); document.querySelector('#bCalcEval').click();
  } else if (name === 'corners') {
    const fs = ['tt', 'ss', 'ff'].map(c => D + `corner_${c}.raw`);
    await W.openPaths(fs);
    W.addTraces([{ expr: 'v(out)', sources: fs.map(f => src(f, 'Transient Analysis')) }], 'replace');
    W.addTraces([{ expr: 'v(in)', sources: [src(fs[0], 'Transient Analysis')] }], 'strip');
    const tb = W.tab();
    tb.markers.push({ id: 'v', type: 'v', name: 'V1', x: 3e-9 });
    W.graph.draw(); W.recomputeAll();
  }
  if (name === 'undo') {
    const f = D + 'nmos_idvd.raw';
    await W.openPaths([f]);
    const k = S.sel.key, log = [];
    const step = async (what, fn) => { fn(); W.commit(); log.push(what); };
    await step('add Id', () => W.addTraces([{ expr: '-i(vds)', sources: [src(f, k)] }], 'replace'));
    await step('add gds strip', () => W.addTraces([{ expr: '@m.xm1.msky130_fd_pr__nfet_01v8[gds]', sources: [src(f, k)] }], 'strip'));
    await step('marker', () => { W.tab().markers.push({ id: 'u1', type: 'v', name: 'V1', x: 0.5 }); });
    await step('zoom', () => { Object.assign(W.tab().x, { min: 0.2, max: 1, auto: false }); W.graph.draw(); });
    const n = () => `${W.tab().strips.reduce((a, s) => a + s.traces.length, 0)}tr/${W.tab().markers.length}mk/${W.tab().x.auto ? 'auto' : 'zoom'}`;
    const seq = [n()];
    W.undo(); seq.push(n()); W.undo(); seq.push(n()); W.undo(); seq.push(n());
    W.redo(); seq.push(n()); W.redo(); seq.push(n()); W.redo(); seq.push(n());
    W.undo(); W.undo(); seq.push(n());
    W.addTraces([{ expr: 'v(d)', sources: [src(f, k)] }]); W.commit(); seq.push(n() + ' redoable=' + (W.H.idx < W.H.list.length - 1));
    navigator.sendBeacon('/api/log', JSON.stringify({ msg: 'undo: ' + seq.join(' → ') }));
  }
  if (name === 'cliopen' || name === 'cliop') {
    // a session with traces, then a new file arrives from the command line (spicescope file.raw)
    await W.openPaths([D + 'nmos_idvd.raw']);
    W.addTraces([{ expr: '-i(vds)', sources: [src(D + 'nmos_idvd.raw', S.sel.key)] }], 'replace');
    const f = D + (name === 'cliop' ? 'op_point.raw' : 'vth_vs_l.raw');
    await fetch('/api/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: [f], plot: [] }) });
    for (let i = 0; i < 40 && !S.datasets.has(f); i++) await sleep(250);
    await sleep(300);
    if (name === 'cliopen') {
      const plot = S.sel && [...S.datasets.get(f).plots][0];
      W.addTraces([{ expr: 'vth_vec', sources: [src(f, plot.key)] }]);
      W.tab().x.log = true; W.graph.draw();
    }
    navigator.sendBeacon('/api/log', JSON.stringify({ msg: `${name}: tabs=${S.tabs.map(t => t.name).join('|')} active=${W.tab().name} sel=${S.sel.path.split('/').pop()}` }));
  }
  if (name === 'autoreload') {
    const f = new URLSearchParams(location.search).get('file');
    await W.openPaths([f]);
    W.addTraces([{ expr: '-i(vds)', sources: [src(f, S.sel.key)] }], 'replace');
    S.autoReload = true;
    const n0 = W.tab().strips[0].traces[0].curves.length;
    for (let i = 0; i < 200 && W.tab().strips[0].traces[0].curves.length === n0; i++) await sleep(100);
    navigator.sendBeacon('/api/log', JSON.stringify({ msg: `autoreload: curves ${n0} -> ${W.tab().strips[0].traces[0].curves.length}` }));
  }
  if (name === 'interact') {
    await W.openPaths([D + 'nested_dc.raw']);
    W.addTraces([{ expr: '-i(vds)', sources: [src(D + 'nested_dc.raw', S.sel.key)] }], 'replace');
    await sleep(200);
    const cv = W.graph.stripEls[0].over, r = cv.getBoundingClientRect();
    const ev = (type, x, y, extra = {}) => cv.dispatchEvent(new PointerEvent(type, { clientX: r.left + x, clientY: r.top + y, bubbles: true, pointerId: 1, button: 0, buttons: 1, ...extra }));
    const key = (k) => dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    const tick = () => sleep(0);   // real input arrives as separate events
    const g = W.graph.stripEls[0].geo;
    // hover near the top curve at 30% of the width, drop V and M markers there
    const px = g.x0 + 0.3 * (g.x1 - g.x0);
    const top = W.tab().strips[0].traces[0].curves[6];
    const yv = (await import('./graph.js')).valueAt(top, W.graph.pxToX(g, px));
    const py = W.graph.yToPx(g, g.ax['A'], yv);
    ev('pointermove', px, py); key('v'); await tick(); key('m'); await tick();
    ev('pointermove', px + 200, py); key('a'); await tick(); ev('pointermove', px + 400, py + 30); key('b'); await tick();
    // box zoom on x 10%..70%
    ev('pointerdown', g.x0 + 0.1 * (g.x1 - g.x0), g.y0 + 5); ev('pointermove', g.x0 + 0.7 * (g.x1 - g.x0), g.y1 - 5); ev('pointerup', g.x0 + 0.7 * (g.x1 - g.x0), g.y1 - 5); await tick();
    // drag the V marker 80 px right
    const vm = W.tab().markers.find(m => m.type === 'v');
    const vx = W.graph.xToPx(g, vm.x);
    ev('pointermove', vx, g.y0 + 40); ev('pointerdown', vx, g.y0 + 40); ev('pointermove', vx + 80, g.y0 + 40); ev('pointerup', vx + 80, g.y0 + 40); await tick();
    cv.dispatchEvent(new WheelEvent('wheel', { clientX: r.left + px, clientY: r.top + py, deltaY: 100, bubbles: true, cancelable: true }));
    ev('pointermove', px + 50, py);
    W.showPanel('markers');
    const t = W.tab();
    await sleep(400);   // let the 300 ms commit settle
    const names = W.H.list.slice(1).map((e, i) => W.describeStep(W.H.list[i].snap, e.snap));
    const log = `steps=[${names.join(', ')}] markers=${t.markers.map(m => m.name).join(',')} x=[${t.x.min?.toPrecision(3)},${t.x.max?.toPrecision(3)}] auto=${t.x.auto}`;
    navigator.sendBeacon('/api/log', JSON.stringify({ msg: 'interact: ' + log }));
  }
  document.title = 'selftest done';
}
