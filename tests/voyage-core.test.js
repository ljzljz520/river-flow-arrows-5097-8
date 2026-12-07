const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const VC = require('../src/voyage-core.js');

const ROOT = path.resolve(__dirname, '..');
function loadJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

const voyageSamples = {};
for (const f of fs.readdirSync(path.join(ROOT, 'fixtures')).filter((x) => x.startsWith('voyage-'))) {
  const doc = loadJson(path.join('fixtures', f));
  if (String(doc.schema || '').startsWith('river-postmark-voyage')) voyageSamples[doc.id] = doc;
}
const golden = loadJson('fixtures/voyage-golden.json');

test('航程推演内置断言套件全部通过（两情景 × 两策略 × 两提供者）', () => {
  const result = VC.runAssertionSuite(voyageSamples);
  const failed = result.checks.filter((c) => !c.ok);
  assert.equal(failed.length, 0, failed.map((c) => `${c.name}: ${c.detail}`).join('\n'));
  assert.ok(result.total >= 8);
});

test('JS 核心与 Python 独立参照 golden 逐回条一致（配船、迟件、搁浅、到点时刻）', () => {
  assert.equal(golden.schema, 'voyage-golden/1');
  assert.equal(golden.scenarios.length, 2);
  for (const block of golden.scenarios) {
    const sample = voyageSamples[block.scenarioId];
    assert.ok(sample, `缺少情景 ${block.scenarioId}`);
    assert.equal(block.providersEquivalent, true);
    for (const gr of block.runs) {
      const jr = VC.runStrategy(sample, gr.strategyId, gr.providerId);
      assert.equal(jr.assignments.length, gr.assignments.length, `${gr.strategyId} 配船条数`);
      for (let i = 0; i < gr.assignments.length; i++) {
        assert.equal(jr.assignments[i].boatId, gr.assignments[i].boatId,
          `${block.scenarioId}/${gr.strategyId} 第 ${i} 条配船不一致`);
      }
      assert.equal(jr.receipts.length, gr.receipts.length);
      for (let i = 0; i < gr.receipts.length; i++) {
        const a = jr.receipts[i];
        const e = gr.receipts[i];
        assert.equal(a.bagId, e.bagId);
        assert.equal(a.boatId, e.boatId);
        assert.equal(a.delivered, e.delivered, `${a.bagId} delivered`);
        assert.equal(a.late, e.late, `${a.bagId} late`);
        assert.equal(a.grounded, e.grounded, `${a.bagId} grounded`);
        assert.equal(a.arrivalHours, e.arrivalHours, `${a.bagId} 到点时刻`);
        assert.equal(a.effectiveSpeed, e.effectiveSpeed, `${a.bagId} 有效航速`);
      }
      assert.deepEqual(jr.summary.lateBagIds, gr.summary.lateBagIds);
      assert.deepEqual(jr.summary.groundedBagIds, gr.summary.groundedBagIds);
      assert.equal(jr.summary.deliveredCount, gr.summary.deliveredCount);
    }
  }
});

test('邮线逆潮：完整交接——顺流优先的代价与快船救逆的代价互为交换', () => {
  const ct = voyageSamples.countertide;
  const pid = VC.providerIds(ct)[0];
  const down = VC.runStrategy(ct, 'downstream-first', pid);
  const rescue = VC.runStrategy(ct, 'fast-rescue', pid);
  const downBag = Object.fromEntries(down.receipts.map((r) => [r.bagId, r]));
  const rescueBag = Object.fromEntries(rescue.receipts.map((r) => [r.bagId, r]));

  // 顺流优先：东汊顺流袋按时；西汊急件迟；浅沟搁浅
  assert.equal(downBag['bag-east'].delivered, true);
  assert.equal(downBag['bag-west-urgent'].late, true);
  assert.equal(downBag['bag-shoal'].grounded, true);
  assert.ok(downBag['bag-west-urgent'].arrivalHours > downBag['bag-west-urgent'].deadline);

  // 快船救逆：两条逆潮急件都按时，浅沟不再搁浅，但东汊不容过夜袋失约
  assert.equal(rescueBag['bag-west-urgent'].delivered, true);
  assert.equal(rescueBag['bag-north-urgent'].delivered, true);
  assert.equal(rescueBag['bag-shoal'].grounded, false);
  assert.equal(rescueBag['bag-east'].late, true);
  assert.equal(rescueBag['bag-east'].overnightAllowed, false);

  // 快船确实被派到逆潮路
  const fastOnCountertide = rescue.assignments
    .filter((a) => a.bagId === 'bag-west-urgent' || a.bagId === 'bag-north-urgent')
    .every((a) => a.boatClass === 'fast');
  assert.equal(fastOnCountertide, true);

  // 搁浅原因：有效航速低于阈值，且搁浅回条没有到点时刻
  assert.ok(downBag['bag-shoal'].effectiveSpeed < downBag['bag-shoal'].groundedBelow);
  assert.equal(downBag['bag-shoal'].arrivalHours, null);
  assert.match(downBag['bag-shoal'].reason, /搁浅/);
  assert.match(rescueBag['bag-east'].reason, /迟件/);
});

test('邮线逆潮：换水流来源提供者（潮候表 ↔ 推算），两策略回条逐条不变', () => {
  const ct = voyageSamples.countertide;
  const [p1, p2] = VC.providerIds(ct);
  assert.notEqual(p1, p2);
  for (const sid of ['downstream-first', 'fast-rescue']) {
    const r1 = VC.runStrategy(ct, sid, p1);
    const r2 = VC.runStrategy(ct, sid, p2);
    assert.equal(r1.receipts.length, r2.receipts.length);
    r1.receipts.forEach((a, i) => {
      const b = r2.receipts[i];
      assert.equal(a.bagId, b.bagId);
      assert.equal(a.boatId, b.boatId);
      assert.equal(a.delivered, b.delivered);
      assert.equal(a.late, b.late);
      assert.equal(a.grounded, b.grounded);
      assert.equal(a.arrivalHours, b.arrivalHours);
      assert.equal(a.effectiveSpeed, b.effectiveSpeed);
    });
  }
});

test('短线误过截邮：从成品（golden）核对迟件集合随策略变化', () => {
  const sl = voyageSamples.shortline;
  const block = golden.scenarios.find((b) => b.scenarioId === 'shortline');
  assert.ok(block);
  const downGolden = block.runs.find((r) => r.strategyId === 'downstream-first');
  const rescueGolden = block.runs.find((r) => r.strategyId === 'fast-rescue');
  assert.deepEqual(downGolden.summary.lateBagIds.sort(), ['bag-main2', 'bag-spur']);
  assert.deepEqual(rescueGolden.summary.lateBagIds, ['bag-main2']);

  // JS 实算与成品一致
  const pid = VC.providerIds(sl)[0];
  const down = VC.runStrategy(sl, 'downstream-first', pid);
  const rescue = VC.runStrategy(sl, 'fast-rescue', pid);
  assert.deepEqual(down.summary.lateBagIds.sort(), ['bag-main2', 'bag-spur']);
  assert.deepEqual(rescue.summary.lateBagIds, ['bag-main2']);

  const spurStd = down.receipts.find((r) => r.bagId === 'bag-spur');
  const spurFast = rescue.receipts.find((r) => r.bagId === 'bag-spur');
  assert.ok(spurStd.arrivalHours > spurStd.deadline);
  assert.ok(spurFast.arrivalHours <= spurFast.deadline);
  assert.equal(spurFast.boatClass, 'fast');
});

test('短线误过截邮：换来源提供者后迟件判定不变', () => {
  const sl = voyageSamples.shortline;
  const [p1, p2] = VC.providerIds(sl);
  const r1 = VC.runStrategy(sl, 'downstream-first', p1);
  const r2 = VC.runStrategy(sl, 'downstream-first', p2);
  assert.deepEqual(r1.summary.lateBagIds, r2.summary.lateBagIds);
  assert.ok(VC.providersEquivalent(sl));
});

test('搁浅与迟件是两种独立失败：迟件有到点时刻，搁浅无到点时刻', () => {
  const ct = voyageSamples.countertide;
  const r = VC.runStrategy(ct, 'downstream-first', VC.providerIds(ct)[0]);
  const grounded = r.receipts.find((x) => x.grounded);
  const late = r.receipts.find((x) => x.late);
  assert.ok(grounded && late);
  assert.equal(grounded.arrivalHours, null);
  assert.equal(typeof late.arrivalHours, 'number');
  assert.equal(grounded.delivered, false);
  assert.equal(late.delivered, false);
});

test('航程长度随几何坐标变化：编辑节点坐标后到点时刻改变（GUI 坐标修改的核心支撑）', () => {
  const sl = VC.runAssertionSuite(voyageSamples);
  assert.equal(sl.allPassed, true);
  const edited = JSON.parse(JSON.stringify(voyageSamples.shortline));
  const route = edited.routes.find((r) => r.id === 'r-spur');
  const before = VC.runStrategy(edited, 'fast-rescue', VC.providerIds(edited)[0])
    .receipts.find((r) => r.bagId === 'bag-spur');
  // 把短汊邮埠往远离截邮闸的方向拉长
  route.points[0] = [route.points[0][0] - 120, route.points[0][1] - 40];
  const after = VC.runStrategy(edited, 'fast-rescue', VC.providerIds(edited)[0])
    .receipts.find((r) => r.bagId === 'bag-spur');
  assert.ok(after.length > before.length);
  assert.ok(after.arrivalHours > before.arrivalHours);
});

test('浏览器航程数据包已生成且可被 Node 加载', () => {
  delete require.cache[require.resolve('../src/voyage-samples.generated.js')];
  require('../src/voyage-samples.generated.js');
  assert.ok(globalThis.VOYAGE_SAMPLES && globalThis.VOYAGE_SAMPLES.countertide);
  delete require.cache[require.resolve('../src/voyage-golden.generated.js')];
  require('../src/voyage-golden.generated.js');
  assert.ok(globalThis.VOYAGE_GOLDEN && globalThis.VOYAGE_GOLDEN.scenarios.length === 2);
});
