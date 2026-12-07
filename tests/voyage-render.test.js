const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Core = require('../src/voyage-core.js');
const Canvas = require('../src/voyage-canvas.js');

const ROOT = path.resolve(__dirname, '..');
function loadJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}
const countertide = loadJson('fixtures/voyage-countertide.json');
const shortline = loadJson('fixtures/voyage-shortline.json');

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
  const cssW = 1120;
  const cssH = 760;
  const providerId = opts.providerId || sample.currentProviders[0].id;
  const run = Core.runStrategy(sample, opts.strategyId || 'downstream-first', providerId);
  const view = Canvas.fitView(sample, cssW, cssH);
  assert.ok(view.scale > 0 && isFinite(view.ox) && isFinite(view.oy));
  Canvas.renderScene(ctx, {
    dpr: 1, cssW, cssH, sample, view, run, providerId,
    selection: opts.selection || null,
    hover: opts.hover || null,
    dragNodeId: opts.dragNodeId || null,
    time: 1234,
  });
  return { ctx, calls, run, view, cssW, cssH, providerId };
}

test('航程渲染冒烟：两情景 × 两策略 × 两提供者均不抛错且产生绘制调用', () => {
  for (const sample of [countertide, shortline]) {
    for (const strategyId of ['downstream-first', 'fast-rescue']) {
      for (const provider of sample.currentProviders) {
        const { calls } = render(sample, { strategyId, providerId: provider.id });
        const names = calls.map((c) => c[0]);
        assert.ok(names.includes('fillRect'));
        assert.ok(names.includes('stroke'));
        assert.ok(names.length > 120, `绘制调用过少: ${calls.length}`);
      }
    }
  }
});

test('搁浅/迟件/按时三种状态着色与选中/拖拽态不抛错', () => {
  assert.doesNotThrow(() => render(countertide, {
    strategyId: 'downstream-first',
    selection: { kind: 'node', nodeId: 'GS' },
    dragNodeId: 'GS',
  }));
  assert.doesNotThrow(() => render(countertide, {
    strategyId: 'fast-rescue',
    selection: { kind: 'route', routeId: 'r-east' },
    hover: { kind: 'node', nodeId: 'GE' },
  }));
  const { run } = render(countertide, { strategyId: 'downstream-first' });
  const statuses = run.receipts.map((r) => Canvas.receiptStatus(r));
  assert.ok(statuses.includes('grounded'));
  assert.ok(statuses.includes('late'));
  assert.ok(statuses.includes('delivered'));
});

test('命中检测：点中截邮闸/邮埠返回 node，点中水线返回 route+bag', () => {
  const { view } = render(countertide);
  const gate = countertide.nodes.find((n) => n.id === 'GE');
  const [sx, sy] = Canvas.worldToScreen(view, gate.x, gate.y);
  const hitGate = Canvas.hitTest({ sample: countertide, view }, sx, sy);
  assert.equal(hitGate.kind, 'node');
  assert.equal(hitGate.nodeId, 'GE');

  const route = countertide.routes.find((r) => r.id === 'r-west');
  const a = route.points[0];
  const b = route.points[1];
  const wx = (a[0] + b[0]) / 2;
  const wy = (a[1] + b[1]) / 2;
  const [rx, ry] = Canvas.worldToScreen(view, wx, wy);
  const hitRoute = Canvas.hitTest({ sample: countertide, view }, rx, ry);
  assert.ok(hitRoute && (hitRoute.kind === 'route' || hitRoute.kind === 'node'));
  if (hitRoute.kind === 'route') assert.equal(hitRoute.bagId, 'bag-west-urgent');

  assert.equal(Canvas.hitTest({ sample: countertide, view }, 3, 3), null);
});

test('节点拖拽：改节点坐标并同步路线折点后，航程与到点时刻改变', () => {
  const edited = JSON.parse(JSON.stringify(shortline));
  const before = Core.runStrategy(edited, 'fast-rescue', edited.currentProviders[0].id)
    .receipts.find((r) => r.bagId === 'bag-spur');
  const node = edited.nodes.find((n) => n.id === 'PSP');
  const route = edited.routes.find((r) => r.id === 'r-spur');
  node.x -= 100; node.y -= 30;
  route.nodeIds.forEach((nid, i) => {
    if (nid === 'PSP') route.points[i] = [node.x, node.y];
  });
  const after = Core.runStrategy(edited, 'fast-rescue', edited.currentProviders[0].id)
    .receipts.find((r) => r.bagId === 'bag-spur');
  assert.ok(after.length > before.length);
  assert.ok(after.arrivalHours > before.arrivalHours);
  // 视角往返
  const view = Canvas.fitView(edited, 1000, 700);
  const [sx, sy] = Canvas.worldToScreen(view, node.x, node.y);
  const [wx, wy] = Canvas.screenToWorld(view, sx, sy);
  assert.ok(Math.abs(wx - node.x) < 1e-9 && Math.abs(wy - node.y) < 1e-9);
});
