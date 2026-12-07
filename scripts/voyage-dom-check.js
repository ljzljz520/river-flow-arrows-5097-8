#!/usr/bin/env node
/*  DOM 级人工验证脚本（不进 npm test）：用 jsdom 加载 index.html，
 *  模拟制图编辑在「河运邮戳的航程推演」里的完整交接。
 *  运行：node scripts/voyage-dom-check.js
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

const dom = new JSDOM(html, {
  url: 'http://localhost/index.html',
  runScripts: 'outside-only',
  pretendToBeVisual: true,
});
const { window } = dom;

// 最小 canvas 2D 桩：jsdom 不实现渲染，仅保证调用不抛错
window.HTMLCanvasElement.prototype.getContext = function () {
  const noop = () => {};
  return new Proxy({}, {
    get(t, p) {
      if (p === 'measureText') return () => ({ width: 42 });
      if (p === 'createRadialGradient') return () => ({ addColorStop: noop });
      if (p === 'canvas') return { width: 1200, height: 800 };
      if (p in t) return t[p];
      return typeof p === 'string' ? noop : undefined;
    },
    set(t, p, v) { t[p] = v; return true; },
  });
};
window.HTMLCanvasElement.prototype.setPointerCapture = () => {};
window.HTMLCanvasElement.prototype.releasePointerCapture = () => {};
window.confirm = () => true;
window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0);
window.cancelAnimationFrame = (id) => clearTimeout(id);
window.innerWidth = 1400;

function loadScript(rel) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  window.eval(code);
}

[
  'src/arrow-core.js',
  'src/arrow-canvas.js',
  'src/samples.generated.js',
  'src/golden.generated.js',
  'src/voyage-core.js',
  'src/voyage-canvas.js',
  'src/voyage-samples.generated.js',
  'src/voyage-golden.generated.js',
  'src/app.js',
  'src/voyage-app.js',
].forEach(loadScript);

const doc = window.document;
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail || '' });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' :: ' + detail : ''}`);
}

// 1. 航程选项卡接进主路径
const tab = doc.querySelector('[data-voyage-tab]');
check('④ 航程选项卡已接进主路径工具栏', !!tab);

// 2. 激活航程模式
window.VoyageApp.activate();
check('VoyageApp 激活且箭列面板让位', window.VoyageApp.isActive() === true);
check('航程侧栏面板可见', doc.getElementById('voyagePanels').hidden === false);
check('箭列密度浮层已隐藏', doc.getElementById('floatDensity').hidden === true);

// 3. 邮线逆潮：两种策略对照
const st = window.VoyageApp._state;
function click(sel) { doc.querySelector(sel).dispatchEvent(new window.Event('click', { bubbles: true })); }
click('[data-v-strategy="downstream-first"]');
const downRun = JSON.parse(JSON.stringify(st.run));
check('回条 DOM 按状态着色（顺流优先下含搁浅/迟件/按时三种 class）',
  !!doc.querySelector('.v-receipt.v-grounded') && !!doc.querySelector('.v-receipt.v-late') &&
  !!doc.querySelector('.v-receipt.v-delivered'));
click('[data-v-strategy="fast-rescue"]');
const rescueRun = JSON.parse(JSON.stringify(st.run));
const downById = Object.fromEntries(downRun.receipts.map((r) => [r.bagId, r]));
const rescueById = Object.fromEntries(rescueRun.receipts.map((r) => [r.bagId, r]));
check('顺流优先：东汊按时、西汊迟件、浅沟搁浅',
  downById['bag-east'].delivered && downById['bag-west-urgent'].late && downById['bag-shoal'].grounded);
check('快船救逆：两急件按时、东汊不过夜袋失约',
  rescueById['bag-west-urgent'].delivered && rescueById['bag-north-urgent'].delivered &&
  rescueById['bag-east'].late && rescueById['bag-east'].overnightAllowed === false);

// 4. 换水流来源提供者（邮线逆潮换一次）
const providers = st.scenarioId === 'countertide' ? window.VoyageCore.providerIds(st.copies.countertide) : [];
const before = JSON.stringify(st.run.receipts.map((r) => [r.bagId, r.arrivalHours, r.late, r.grounded]));
click(`[data-v-provider="${providers[1]}"]`);
const after = JSON.stringify(st.run.receipts.map((r) => [r.bagId, r.arrivalHours, r.late, r.grounded]));
check('邮线逆潮换来源提供者：回条逐条不变', before === after, `${providers[0]} -> ${providers[1]}`);
check('提供者分段控件高亮已切换', doc.querySelector(`[data-v-provider="${providers[1]}"].active`) != null);

// 5. 切到短线情景并再换一次提供者
click('[data-v-scenario="shortline"]');
check('情景切换到短线误过截邮', st.scenarioId === 'shortline');
const slProviders = window.VoyageCore.providerIds(st.copies.shortline);
const slBefore = JSON.stringify(st.run.summary.lateBagIds);
click(`[data-v-provider="${slProviders[1]}"]`);
const slAfter = JSON.stringify(st.run.summary.lateBagIds);
check('短线误过截邮换来源提供者：迟件集合不变', slBefore === slAfter, slAfter);
click('[data-v-strategy="fast-rescue"]');
const spur = st.run.receipts.find((r) => r.bagId === 'bag-spur');
check('短线快船救回早截邮短汊', spur.delivered && spur.boatClass === 'fast');

// 6. 图形界面拖拽节点改坐标（短线 PSP 邮埠）
click('[data-v-scenario="shortline"]');
const canvasEl = doc.getElementById('mapCanvas');
const VC = window.VoyageCanvas;
const view = st.view;
const psp = st.copies.shortline.nodes.find((n) => n.id === 'PSP');
const origPsp = window.VOYAGE_SAMPLES.shortline.nodes.find((n) => n.id === 'PSP');
const [sx0, sy0] = VC.worldToScreen(view, psp.x, psp.y);
// 直接派发带坐标的 PointerEvent（jsdom 支持构造器）
function pe(type, x, y) {
  canvasEl.dispatchEvent(new window.PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1 }));
}
pe('pointerdown', sx0, sy0);
pe('pointermove', sx0 + 40, sy0 + 15);
pe('pointermove', sx0 + 40, sy0 + 15);
pe('pointerup', sx0 + 40, sy0 + 15);
const movedPsp = st.copies.shortline.nodes.find((n) => n.id === 'PSP');
const movedDist = Math.hypot(movedPsp.x - origPsp.x, movedPsp.y - origPsp.y);
check('拖拽后节点坐标改变', movedDist > 20, `moved ${movedDist.toFixed(1)} 图面单位`);
check('路线折点已同步新坐标', (() => {
  const route = st.copies.shortline.routes.find((r) => r.id === 'r-spur');
  return Math.abs(route.points[0][0] - movedPsp.x) < 1e-9 && Math.abs(route.points[0][1] - movedPsp.y) < 1e-9;
})());
check('原件留存：fixtures 原件坐标未被改写', origPsp.x === 300 && origPsp.y === 420);
check('变化已记录到原件留存面板', st.changes.shortline.length >= 1 &&
  doc.querySelectorAll('#voyageHistory .change-chip').length >= 1);
const changeBody = doc.getElementById('voyageChangeBody').textContent;
check('变化记录含原件坐标与前后回条', changeBody.includes('300') && changeBody.includes('到点时刻'));

// 7. 从变化记录恢复原件坐标
doc.querySelector('[data-v-act="restore-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
const restored = st.copies.shortline.nodes.find((n) => n.id === 'PSP');
check('一键恢复后节点回到原件坐标', restored.x === 300 && restored.y === 420);

// 8. 重置副本
doc.getElementById('btnResetCopy').dispatchEvent(new window.Event('click', { bubbles: true }));
check('重置副本清空变化记录', st.changes.shortline.length === 0);

// 9. 断言面板内容
const checkItems = doc.querySelectorAll('#voyageChecks .check-item');
check('航程独立断言面板全部 PASS', checkItems.length >= 4 &&
  Array.from(checkItems).every((el) => el.classList.contains('pass')), `${checkItems.length} 项`);

// 10. 停用航程，箭列面板恢复
window.VoyageApp.deactivate();
check('停用后航程面板隐藏、箭列面板恢复',
  doc.getElementById('voyagePanels').hidden === true &&
  doc.getElementById('floatDensity').hidden === false);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} DOM 检查通过`);
process.exit(failed.length ? 1 : 0);
