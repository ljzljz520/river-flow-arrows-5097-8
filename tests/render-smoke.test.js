const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Core = require('../src/arrow-core.js');
const Canvas = require('../src/arrow-canvas.js');

const ROOT = path.resolve(__dirname, '..');
function loadJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}
const tree = loadJson('fixtures/sample-tree.json');
const simple = loadJson('fixtures/sample-simple.json');
const reversal = loadJson('fixtures/sample-reversal.json');

function makeMockCtx() {
  const calls = [];
  const gradient = { addColorStop() {} };
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop === 'createRadialGradient') return () => gradient;
      if (prop === 'measureText') return () => ({ width: 42 });
      if (prop === 'canvas') return { width: 1200, height: 800 };
      if (prop in target) return target[prop];
      return (...args) => { calls.push([String(prop), args]); };
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  return { ctx, calls };
}

function render(sample, opts = {}) {
  const { ctx, calls } = makeMockCtx();
  const cssW = opts.cssW || 1120;
  const cssH = opts.cssH || 780;
  const spacing = opts.spacing || sample.placement.spacing;
  const obsTime = opts.obsTime === undefined ? 'ebb' : opts.obsTime;
  const model = Core.computeNetwork(sample, { spacing, obsTime });
  const view = Canvas.fitView(sample, cssW, cssH);
  assert.ok(view.scale > 0 && isFinite(view.ox) && isFinite(view.oy));
  Canvas.renderScene(ctx, {
    dpr: 1, cssW, cssH, sample, view, model,
    mode: opts.mode || 'continuous',
    compareEnabled: opts.compareEnabled !== false,
    compareMode: opts.compareMode || 'perSegment',
    selection: opts.selection || null,
    hover: opts.hover || null,
    flashIds: opts.flashIds || null,
    time: 1234,
    background: '#eef2ec',
  });
  return { ctx, calls, model, view, cssW, cssH };
}

test('渲染冒烟：树样例两种模式 + 对比叠加 + 选中/悬停/闪烁均不抛错且产生绘制调用', () => {
  for (const mode of ['continuous', 'perSegment']) {
    const { calls } = render(tree, { mode, selection: { kind: 'symbol', routeId: 'main', i: 3 },
      hover: { kind: 'route', routeId: 'tidal' }, flashIds: ['main#continuous#5'] });
    const names = calls.map((c) => c[0]);
    assert.ok(names.includes('fillRect'));
    assert.ok(names.includes('stroke'));
    assert.ok(names.length > 200, `绘制调用过少: ${calls.length}`);
  }
});

test('渲染冒烟：涨潮观测时刻与简单/反转样例', () => {
  assert.doesNotThrow(() => render(tree, { obsTime: 'flood', mode: 'continuous' }));
  assert.doesNotThrow(() => render(simple, { obsTime: null, spacing: 56 }));
  assert.doesNotThrow(() => render(reversal, { obsTime: null, spacing: 60, compareEnabled: true }));
});

test('命中检测：点中方向符号返回 symbol，点中索引箭头与图心节点', () => {
  const { model, view, cssW, cssH } = render(tree);
  const sym = model.continuous.symbolsByRoute['tidal'][0];
  const [sx, sy] = Canvas.worldToScreen(view, sym.x, sym.y);
  const hitSym = Canvas.hitTest({ sample: tree, view, model, mode: 'continuous' }, sx, sy);
  assert.equal(hitSym.kind, 'symbol');
  assert.equal(hitSym.routeId, 'tidal');

  const pose = Canvas.indexArrowPose(tree.indexLines[0]);
  const [ix, iy] = Canvas.worldToScreen(view, pose.x, pose.y);
  const hitIdx = Canvas.hitTest({ sample: tree, view, model, mode: 'continuous' }, ix, iy);
  assert.equal(hitIdx.kind, 'index-arrow');
  assert.equal(hitIdx.indexLineId, 'idx-up');

  const [zx, zy] = Canvas.worldToScreen(view, 500, 350);
  const hitZ = Canvas.hitTest({ sample: tree, view, model, mode: 'continuous' }, zx, zy);
  assert.equal(hitZ.kind, 'node');
  assert.equal(hitZ.nodeId, 'Z');

  // 空白角落应返回 null
  const hitEmpty = Canvas.hitTest({ sample: tree, view, model, mode: 'continuous' }, 4, 4);
  assert.equal(hitEmpty, null);
});

test('命中检测：点在干流线上返回 route', () => {
  const { model, view } = render(tree);
  // 取 main 第一段中点（世界坐标）
  const a = tree.routes[0].points[0];
  const b = tree.routes[0].points[1];
  const wx = (a[0] + b[0]) / 2;
  const wy = (a[1] + b[1]) / 2;
  const [sx, sy] = Canvas.worldToScreen(view, wx, wy);
  const hit = Canvas.hitTest({ sample: tree, view, model, mode: 'continuous' }, sx, sy);
  assert.ok(hit && (hit.kind === 'route' || hit.kind === 'symbol' || hit.kind === 'node'));
});

test('视角变换往返一致', () => {
  const view = Canvas.fitView(tree, 1000, 700);
  const [sx, sy] = Canvas.worldToScreen(view, 500, 350);
  const [wx, wy] = Canvas.screenToWorld(view, sx, sy);
  assert.ok(Math.abs(wx - 500) < 1e-9 && Math.abs(wy - 350) < 1e-9);
  assert.ok(view.scale > 0.5);
});
