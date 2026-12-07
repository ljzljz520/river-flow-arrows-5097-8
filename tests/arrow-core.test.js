const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Core = require('../src/arrow-core.js');

const ROOT = path.resolve(__dirname, '..');
function loadJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}
const samples = {};
for (const f of fs.readdirSync(path.join(ROOT, 'fixtures')).filter((x) => x.startsWith('sample-'))) {
  const doc = loadJson(path.join('fixtures', f));
  samples[doc.id] = doc;
}
const golden = loadJson('fixtures/expected-positions.json');

test('独立断言套件（浏览器与 Node 共用同一份）全部通过', () => {
  const result = Core.runAssertionSuite(samples, golden);
  const failed = result.checks.filter((c) => !c.ok);
  assert.equal(failed.length, 0, failed.map((c) => `${c.name}: ${c.detail}`).join('\n'));
  assert.ok(result.total >= 15);
});

test('JS 核心与 Python 独立参照 golden 逐符一致（8 个 case）', () => {
  assert.equal(golden.cases.length, 8);
  for (const gc of golden.cases) {
    const sample = samples[gc.sampleId];
    for (const route of sample.routes) {
      const actual = Core.placeRoute(route, gc.spacing, gc.mode, gc.obsTime);
      const expected = gc.routes[route.id];
      assert.equal(actual.length, expected.length, `${gc.caseId}/${route.id} 数量`);
      const err = Core.maxSymbolError(actual, expected);
      assert.ok(err <= Core.GOLDEN_TOL, `${gc.caseId}/${route.id} maxErr=${err}`);
    }
    const rebuilt = {};
    for (const r of sample.routes) rebuilt[r.id] = Core.placeRoute(r, gc.spacing, gc.mode, gc.obsTime);
    const m = Core.crowdingMetrics(sample, rebuilt, gc.crowdRadius, gc.nodeRadius);
    assert.equal(m.symbolCount, gc.metrics.symbolCount, `${gc.caseId} 符号总数`);
    assert.equal(m.resetBoundaryPairs, gc.metrics.resetBoundaryPairs, `${gc.caseId} 边界拥挤对`);
    assert.equal(m.crossBranchPairs, gc.metrics.crossBranchPairs, `${gc.caseId} 跨支拥挤对`);
  }
});

test('树样例默认密度 44 下的关键计数与相位事实', () => {
  const tree = samples.tree;
  const net = Core.computeNetwork(tree, { spacing: 44, obsTime: 'ebb' });
  assert.equal(net.continuous.metrics.symbolCount, 49);
  assert.equal(net.perSegment.metrics.symbolCount, 52);
  assert.equal(net.continuous.metrics.resetBoundaryPairs, 0);
  assert.equal(net.perSegment.metrics.resetBoundaryPairs, 5);

  const main = tree.routes.find((r) => r.id === 'main');
  const mainSyms = net.continuous.symbolsByRoute.main;
  assert.equal(mainSyms.length, 25);
  assert.equal(mainSyms[0].s, main.startOffset);
  for (let i = 1; i < mainSyms.length; i++) {
    assert.ok(Math.abs(mainSyms[i].s - mainSyms[i - 1].s - 44) < 1e-9);
  }
  // 主河道箭头朝向始终等于所在有向边切向
  for (const s of mainSyms) {
    const dpath = Core.directedRoute(main, 'ebb');
    const { segLens } = Core.pathMetrics(dpath.points);
    const loc = Core.pointAtDistance(dpath.points, segLens, s.s);
    assert.ok(Math.abs(loc.tx - s.tx) < 1e-12 && Math.abs(loc.ty - s.ty) < 1e-12);
  }

  // 支流独立起绘点互不相同且被尊重
  assert.equal(net.continuous.symbolsByRoute['t-north'][0].s, 10);
  assert.equal(net.continuous.symbolsByRoute['t-south'][0].s, 14);
  assert.equal(net.continuous.symbolsByRoute['g-near'][0].s, 6);
});

test('密度是有效输入：调小间距后符号变密、首符相位不变', () => {
  const tree = samples.tree;
  const route = tree.routes.find((r) => r.id === 't-south');
  const a = Core.placeRoute(route, 44, 'continuous', 'ebb');
  const b = Core.placeRoute(route, 28, 'continuous', 'ebb');
  assert.ok(b.length > a.length, `密度提高应增加符号数: ${a.length} -> ${b.length}`);
  assert.equal(a[0].s, b[0].s);
  assert.ok(Math.abs(b[1].s - b[0].s - 28) < 1e-9);
  // 首符坐标不变（起绘点不变）
  assert.ok(Math.abs(a[0].x - b[0].x) < 1e-12 && Math.abs(a[0].y - b[0].y) < 1e-12);
});

test('改变路线方向：同一物理位置切向反转 180°，首符改从另一端起绘', () => {
  const tree = samples.tree;
  const tidal = tree.routes.find((r) => r.id === 'tidal');
  const ebb = Core.placeRoute(tidal, 44, 'continuous', 'ebb');
  const flood = Core.placeRoute(tidal, 44, 'continuous', 'flood');
  assert.equal(ebb.length, flood.length);

  // 沿存储几何逐点采样：退潮切向 = 存储切向；涨潮（flow=-1）必须严格取反
  const { segLens, total } = Core.pathMetrics(tidal.points);
  for (let s = 0; s <= total; s += 11) {
    const loc = Core.pointAtDistance(tidal.points, segLens, s);
    const ebbDir = Core.directedRoute(tidal, 'ebb');
    const floodDir = Core.directedRoute(tidal, 'flood');
    const ebbLoc = Core.pointAtDistance(ebbDir.points, Core.pathMetrics(ebbDir.points).segLens, s);
    const floodLoc = Core.pointAtDistance(floodDir.points, Core.pathMetrics(floodDir.points).segLens, total - s);
    assert.ok(Math.abs(ebbLoc.tx - loc.tx) < 1e-12);
    assert.ok(Math.abs(floodLoc.tx + loc.tx) < 1e-12);
    assert.ok(Math.abs(floodLoc.ty + loc.ty) < 1e-12);
  }

  // 退潮首符从图心 Z 一侧起绘（startOffset=18），涨潮首符从潮汊口 TM 一侧起绘
  assert.ok(Math.hypot(ebb[0].x - 500, ebb[0].y - 350) < 22);
  assert.ok(Math.hypot(flood[0].x - 612, flood[0].y - 318) < 22);
  // 两组符号在各自物理边上的朝向整体相反（按最近位置配对）
  for (const e of ebb) {
    let best = null;
    let bestD = Infinity;
    for (const f of flood) {
      const d = Math.hypot(e.x - f.x, e.y - f.y);
      if (d < bestD) { bestD = d; best = f; }
    }
    const sep = Math.abs(((best.angleDeg - e.angleDeg + 360) % 360));
    const oppositeGap = Math.abs(sep - 180);
    assert.ok(oppositeGap < 2, `配对符号朝向未反向: ${e.angleDeg} vs ${best.angleDeg} (位置距 ${bestD.toFixed(1)}, 反向偏差 ${oppositeGap.toFixed(2)})`);
  }
});

test('几何点序反转但保留 flow 属性：标箭基准可解释且结果符合约定', () => {
  const rev = samples.reversal;
  const orig = rev.routes.find((r) => r.id === 'R-orig');
  const keep = rev.routes.find((r) => r.id === 'R-rev-keep');
  const flip = rev.routes.find((r) => r.id === 'R-rev-flip');
  const so = Core.placeRoute(orig, 60);
  const sk = Core.placeRoute(keep, 60);
  const sf = Core.placeRoute(flip, 60);
  assert.equal(sk[0].x, 660);
  assert.equal(sk[0].angleDeg, 180);
  for (let i = 0; i < so.length; i++) {
    assert.ok(Math.abs(so[i].x - sf[i].x) < 1e-12);
    assert.ok(Math.abs(so[i].angleDeg - sf[i].angleDeg) < 1e-9);
  }
  const tk = Core.traceToMouth(rev, null, 'R-rev-keep');
  assert.equal(tk.reason, 'dead-end');
  assert.equal(tk.terminalNodeId, 'A');
  assert.equal(Core.traceToMouth(rev, null, 'R-orig').mouthNodeId, 'D');
  assert.equal(Core.traceToMouth(rev, null, 'R-rev-flip').mouthNodeId, 'D');
});

test('交汇点保留每支方向：支流末端切向指向交汇节点', () => {
  const tree = samples.tree;
  const checks = [
    ['t-north', 'C1'], ['t-south', 'C2'], ['g-near', 'C3'], ['g-se', 'M3'],
  ];
  for (const [rid, nodeId] of checks) {
    const route = tree.routes.find((r) => r.id === rid);
    const node = tree.nodes.find((n) => n.id === nodeId);
    const syms = Core.placeRoute(route, 44, 'continuous', 'ebb');
    const last = syms[syms.length - 1];
    // 最后一个符号的朝向应指向交汇节点所在方向
    const want = Math.atan2(node.y - last.y, node.x - last.x);
    const got = Math.atan2(last.ty, last.tx);
    let d = Math.abs(want - got) % (Math.PI * 2);
    d = Math.min(d, Math.PI * 2 - d);
    assert.ok(d < 0.35, `${rid} 末端朝向 ${(got * 180 / Math.PI).toFixed(1)} 未指向 ${nodeId}`);
  }
});

test('浏览器数据包已生成且可被 Node 加载（独立图形入口依赖）', () => {
  delete require.cache[require.resolve('../src/samples.generated.js')];
  require('../src/samples.generated.js');
  assert.ok(globalThis.ARROW_SAMPLES && globalThis.ARROW_SAMPLES.tree);
  delete require.cache[require.resolve('../src/golden.generated.js')];
  require('../src/golden.generated.js');
  assert.ok(globalThis.ARROW_GOLDEN && globalThis.ARROW_GOLDEN.cases.length === 8);
});
