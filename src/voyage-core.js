/*!
 * 河运邮戳的航程推演核心（零依赖，UMD）。
 * 浏览器通过 <script src="src/voyage-core.js"> 暴露 window.VoyageCore；
 * Node 测试通过 require('../src/voyage-core.js') 使用同一份实现。
 *
 * 关键约定：
 *  - 航程长度 = 折线世界总长 / voyage.distanceScale（把图面单位换算成潮时航程单位）；
 *  - 同向水流未必等于可按时交邮：有效航速 = 船速 + 带符号水流（逆流为负）；
 *  - 有效航速 < voyage.groundedSpeedBelow 判「搁浅」，不再计算到点时刻；
 *  - 到点时刻 > 截邮闸对应潮次的截止时刻判「迟件」；
 *  - 两种来源提供者（潮候表直读 / 水流推算）给出的水流必须一致，可互换。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VoyageCore = factory();
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const TOL = 1e-9;

  function dist(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  }

  function polylineLength(points) {
    let L = 0;
    for (let i = 0; i < points.length - 1; i++) L += dist(points[i], points[i + 1]);
    return L;
  }

  function round6(v) {
    return Math.round(v * 1e6) / 1e6;
  }

  function getVoyageCfg(sample) {
    const v = sample.voyage || {};
    return {
      groundedSpeedBelow: Number(v.groundedSpeedBelow != null ? v.groundedSpeedBelow : 0.8),
      distanceScale: Number(v.distanceScale != null ? v.distanceScale : 100),
      hoursPerTideUnit: Number(v.hoursPerTideUnit != null ? v.hoursPerTideUnit : 1),
      tideWindow: v.tideWindow || null,
    };
  }

  function providerById(sample, providerId) {
    const list = sample.currentProviders || [];
    const p = list.find((x) => x.id === providerId) || list[0];
    if (!p) throw new Error(`缺少水流来源提供者：${providerId}`);
    return p;
  }

  function providerIds(sample) {
    return (sample.currentProviders || []).map((p) => p.id);
  }

  /** 取某条水路在某潮次下的带符号水流；两种提供者在此处归一到同一数值口径。 */
  function currentSpeed(sample, providerId, routeId, obsTime) {
    const p = providerById(sample, providerId);
    if (p.kind === 'table') {
      const row = p.byRoute && p.byRoute[routeId];
      if (!row || row[obsTime] == null) throw new Error(`潮候表缺 ${routeId}/${obsTime}`);
      return Number(row[obsTime]);
    }
    if (p.kind === 'derived') {
      const base = Number(p.baseByRoute[routeId]);
      const factorTable = obsTime === 'ebb' ? p.ebbFactorByRoute : p.floodFactorByRoute;
      const signTable = p.signByRoute && p.signByRoute[obsTime];
      const factor = Number(factorTable[routeId]);
      const sign = Number(signTable[routeId]);
      return round6(base * sign * factor);
    }
    throw new Error(`未知水流来源提供者类型：${p.kind}`);
  }

  /** 两个来源提供者在每条水路/潮次上的水流差异（应为 0，用于互换核验）。 */
  function providerDiffs(sample) {
    const ids = providerIds(sample);
    const diffs = [];
    if (ids.length < 2) return diffs;
    const base = ids[0];
    for (let k = 1; k < ids.length; k++) {
      for (const route of sample.routes || []) {
        for (const obs of ['ebb', 'flood']) {
          const a = currentSpeed(sample, base, route.id, obs);
          const b = currentSpeed(sample, ids[k], route.id, obs);
          diffs.push({
            providerA: base, providerB: ids[k], routeId: route.id, obsTime: obs,
            a, b, absDiff: Math.abs(a - b),
          });
        }
      }
    }
    return diffs;
  }

  function providersEquivalent(sample, tol) {
    const t = tol == null ? TOL : tol;
    return providerDiffs(sample).every((d) => d.absDiff <= t);
  }

  function routeById(sample, routeId) {
    const r = (sample.routes || []).find((x) => x.id === routeId);
    if (!r) throw new Error(`缺少水路：${routeId}`);
    return r;
  }

  function gateById(sample, gateId) {
    const g = (sample.tideGates || []).find((x) => x.id === gateId);
    if (!g) throw new Error(`缺少截邮闸：${gateId}`);
    return g;
  }

  function boatById(sample, boatId) {
    const b = (sample.boats || []).find((x) => x.id === boatId);
    if (!b) throw new Error(`缺少船：${boatId}`);
    return b;
  }

  /** 截邮闸在指定潮次的截止时刻；该潮次不接邮则返回 null。 */
  function gateDeadline(gate, obsTime) {
    if (obsTime === 'ebb') return gate.deadlineEbb == null ? null : Number(gate.deadlineEbb);
    if (obsTime === 'flood') return gate.deadlineFlood == null ? null : Number(gate.deadlineFlood);
    return null;
  }

  function tideWindowContains(cfg, obsTime, arrivalHours) {
    const win = cfg.tideWindow && cfg.tideWindow[obsTime];
    if (!win) return true;
    return arrivalHours >= win.start - TOL && arrivalHours <= win.end + TOL;
  }

  function routeVoyageLength(sample, route) {
    const cfg = getVoyageCfg(sample);
    return polylineLength(route.points) / cfg.distanceScale;
  }

  /**
   * 单个邮袋在指定船 + 水流来源下的实投回条。
   * 返回字段同时解释「为什么迟/为什么搁浅」，供制图面板逐条核对。
   */
  function simulateBag(sample, bag, boat, providerId) {
    const cfg = getVoyageCfg(sample);
    const route = routeById(sample, bag.routeId);
    const gate = gateById(sample, bag.gateId);
    const current = currentSpeed(sample, providerId, route.id, bag.obsTime);
    const length = routeVoyageLength(sample, route);
    const effectiveSpeed = Number(boat.speed) + current;
    const deadline = gateDeadline(gate, bag.obsTime);

    const receipt = {
      bagId: bag.id,
      bagName: bag.name,
      routeId: route.id,
      boatId: boat.id,
      boatName: boat.name,
      boatClass: boat.class,
      providerId,
      obsTime: bag.obsTime,
      urgent: !!bag.urgent,
      overnightAllowed: !!bag.overnightAllowed,
      length: round6(length),
      boatSpeed: Number(boat.speed),
      current,
      effectiveSpeed: round6(effectiveSpeed),
      groundedBelow: cfg.groundedSpeedBelow,
      deadline,
      cutoffTide: gate.cutoffTide || bag.obsTime,
      arrivalHours: null,
      withinTideWindow: null,
      grounded: false,
      late: false,
      delivered: false,
      reason: '',
    };

    if (effectiveSpeed < cfg.groundedSpeedBelow - TOL) {
      receipt.grounded = true;
      receipt.delivered = false;
      receipt.reason =
        `搁浅：有效航速 ${receipt.effectiveSpeed}（船速 ${boat.speed} ${current >= 0 ? '+' : ''}${current}）` +
        ` 低于浅沟阈值 ${cfg.groundedSpeedBelow}，船无法通过该河汊。`;
      return receipt;
    }

    const arrival = length / effectiveSpeed * cfg.hoursPerTideUnit;
    receipt.arrivalHours = round6(arrival);
    receipt.withinTideWindow = tideWindowContains(cfg, bag.obsTime, arrival);

    if (deadline == null) {
      receipt.delivered = true;
      receipt.reason = `该潮次（${bag.obsTime}）截邮闸不接邮，按到点即投处理。`;
      return receipt;
    }

    if (arrival > deadline + TOL) {
      receipt.late = true;
      receipt.delivered = false;
      receipt.reason =
        `迟件：到点时刻 ${receipt.arrivalHours} 晚于截邮潮 ${gate.name} 的截止时刻 ${deadline}` +
        `（有效航速 ${receipt.effectiveSpeed}，航程 ${receipt.length}）。` +
        (bag.overnightAllowed ? '' : '该邮袋不容过夜，无法顺延下一潮次。');
      return receipt;
    }

    receipt.delivered = true;
    receipt.reason =
      `按时交邮：到点时刻 ${receipt.arrivalHours} ≤ 截止时刻 ${deadline}` +
      `（富余 ${round6(deadline - arrival)} 潮时单位）。`;
    return receipt;
  }

  // ------------------------------------------------------- allocation strategies

  function copyBoats(sample) {
    return (sample.boats || []).map((b) => Object.assign({}, b));
  }

  function bagOrder(sample, strategyId) {
    const bags = (sample.bags || []).slice();
    if (strategyId === 'fast-rescue') {
      // 逆潮/急件优先；同为急件时逆潮（水流为负）优先
      return bags.sort((a, b) => {
        if (!!a.urgent !== !!b.urgent) return a.urgent ? -1 : 1;
        const ca = currentSpeed(sample, providerIds(sample)[0], a.routeId, a.obsTime);
        const cb = currentSpeed(sample, providerIds(sample)[0], b.routeId, b.obsTime);
        return ca - cb;
      });
    }
    // downstream-first：顺流（水流为正）优先，常规船先配顺流袋
    return bags.sort((a, b) => {
      const ca = currentSpeed(sample, providerIds(sample)[0], a.routeId, a.obsTime);
      const cb = currentSpeed(sample, providerIds(sample)[0], b.routeId, b.obsTime);
      return cb - ca;
    });
  }

  function pickBoat(available, strategyId, bag, sample, providerId) {
    if (!available.length) return null;
    const cur = currentSpeed(sample, providerId, bag.routeId, bag.obsTime);
    const standards = available.filter((b) => b.class !== 'fast');
    const fastestFirst = available.slice().sort((a, b) => Number(b.speed) - Number(a.speed));
    if (strategyId === 'fast-rescue') {
      // 逆潮路优先吃快船：水流为负或急件时给最快可用船；其余袋子优先用常规船（快船留给他路救急）
      if (cur < 0 || bag.urgent) return fastestFirst[0];
      return (standards.length ? standards : available).slice()
        .sort((a, b) => Number(b.speed) - Number(a.speed))[0];
    }
    // downstream-first：快船一律留后；顺流袋取常规船中最快者，常规船耗尽才动用快船
    return (standards.length ? standards : available).slice()
      .sort((a, b) => Number(b.speed) - Number(a.speed))[0];
  }

  const STRATEGIES = [
    {
      id: 'downstream-first',
      name: '顺流优先（常规船配顺流袋）',
      description: '先把常规船配给顺流邮袋，快船留到最后；逆潮急件可能因常规船航速不足而迟件或搁浅。',
    },
    {
      id: 'fast-rescue',
      name: '快船救逆（快船优先逆潮路）',
      description: '快船优先派给逆潮/急件路救急；代价是不容过夜的顺流邮袋可能只剩常规船而误过截邮。',
    },
  ];

  function strategyById(strategyId) {
    const s = STRATEGIES.find((x) => x.id === strategyId);
    if (!s) throw new Error(`未知配船策略：${strategyId}`);
    return s;
  }

  /**
   * 按一种策略 + 一个水流来源提供者完成整套配船与实投推演。
   * receipts 按夹具中邮袋的原始顺序返回；assignments 记录策略实际分配次序。
   */
  function runStrategy(sample, strategyId, providerId) {
    const strat = strategyById(strategyId);
    const pid = providerId || providerIds(sample)[0];
    const available = copyBoats(sample);
    const assignments = [];
    const receiptsByBag = {};

    for (const bag of bagOrder(sample, strategyId)) {
      const boat = pickBoat(available, strategyId, bag, sample, pid);
      if (!boat) {
        assignments.push({ bagId: bag.id, boatId: null, note: '已无可用船' });
        continue;
      }
      const idx = available.findIndex((b) => b.id === boat.id);
      available.splice(idx, 1);
      assignments.push({ bagId: bag.id, boatId: boat.id, boatClass: boat.class });
      receiptsByBag[bag.id] = simulateBag(sample, bag, boat, pid);
    }

    const receipts = (sample.bags || []).map((bag) => receiptsByBag[bag.id]).filter(Boolean);
    const summary = summarize(receipts);
    return {
      scenarioId: sample.id,
      strategyId: strat.id,
      strategyName: strat.name,
      providerId: pid,
      assignments,
      receipts,
      summary,
    };
  }

  function summarize(receipts) {
    const r = receipts || [];
    const late = r.filter((x) => x.late).map((x) => x.bagId);
    const grounded = r.filter((x) => x.grounded).map((x) => x.bagId);
    const delivered = r.filter((x) => x.delivered).map((x) => x.bagId);
    const urgentLate = r.filter((x) => x.urgent && x.late).map((x) => x.bagId);
    return {
      bagCount: r.length,
      deliveredCount: delivered.length,
      lateCount: late.length,
      groundedCount: grounded.length,
      lateBagIds: late,
      groundedBagIds: grounded,
      deliveredBagIds: delivered,
      urgentLateBagIds: urgentLate,
      onTimeRate: r.length ? delivered.length / r.length : 0,
    };
  }

  /** 两种策略 × 全部来源提供者的完整对照（GUI 主视图与 Node 断言共用）。 */
  function runAll(sample, opts) {
    const providerId = opts && opts.providerId;
    const pids = providerId ? [providerId] : providerIds(sample);
    const runs = [];
    for (const pid of pids) {
      for (const strat of STRATEGIES) {
        runs.push(runStrategy(sample, strat.id, pid));
      }
    }
    return {
      scenarioId: sample.id,
      providersEquivalent: providersEquivalent(sample),
      providerDiffs: providerDiffs(sample),
      runs,
    };
  }

  // ------------------------------------------------------- assertion suite

  function runAssertionSuite(samplesById) {
    const checks = [];
    function check(name, fn) {
      try {
        const detail = fn();
        checks.push({ name, ok: true, detail: detail == null ? '' : String(detail) });
      } catch (err) {
        checks.push({ name, ok: false, detail: err && err.message ? err.message : String(err) });
      }
    }

    for (const sample of Object.values(samplesById)) {
      check(`${sample.name}：两个水流来源提供者可互换且水流一致`, () => {
        if (!providersEquivalent(sample)) {
          const bad = providerDiffs(sample).filter((d) => d.absDiff > TOL);
          throw new Error(`提供者水流不一致：${JSON.stringify(bad.slice(0, 4))}`);
        }
        return providerDiffs(sample).map((d) => `${d.routeId}/${d.obsTime}=${d.a}`).join('，');
      });
    }

    const ct = samplesById.countertide;
    if (ct) {
      check('邮线逆潮：顺流优先救下顺流袋，却救不了逆潮急件（迟件）且浅沟搁浅', () => {
        const r = runStrategy(ct, 'downstream-first', providerIds(ct)[0]);
        const byBag = Object.fromEntries(r.receipts.map((x) => [x.bagId, x]));
        if (!byBag['bag-east'].delivered || byBag['bag-east'].late) throw new Error('顺流袋应按时');
        if (!byBag['bag-west-urgent'].late) throw new Error('西汊逆潮急件在顺流优先下应迟件');
        if (!byBag['bag-shoal'].grounded) throw new Error('浅沟常规船应搁浅');
        return `顺流按时；西汊急件 t=${byBag['bag-west-urgent'].arrivalHours} > 截止 ${byBag['bag-west-urgent'].deadline}；浅沟搁浅`;
      });

      check('邮线逆潮：快船救逆赶上全部急件，但不容过夜的顺流袋误过截邮（失约代价）', () => {
        const r = runStrategy(ct, 'fast-rescue', providerIds(ct)[0]);
        const byBag = Object.fromEntries(r.receipts.map((x) => [x.bagId, x]));
        if (!byBag['bag-west-urgent'].delivered || !byBag['bag-north-urgent'].delivered) {
          throw new Error('两艘快船应分别救下两条逆潮急件');
        }
        if (byBag['bag-shoal'].grounded) throw new Error('常规主力艇吃水够，浅沟不应搁浅');
        if (!byBag['bag-east'].late) throw new Error('顺流袋失去主力艇后应迟件');
        if (byBag['bag-east'].overnightAllowed) throw new Error('顺流袋必须不容过夜才构成失约');
        return `两路急件按时；顺流袋 t=${byBag['bag-east'].arrivalHours} > ${byBag['bag-east'].deadline} 失约（不过夜）`;
      });

      check('邮线逆潮：两种策略各有失败件，快船救逆以顺流失约为代价换急件与浅沟', () => {
        const a = runStrategy(ct, 'downstream-first', providerIds(ct)[0]).summary;
        const b = runStrategy(ct, 'fast-rescue', providerIds(ct)[0]).summary;
        if (a.groundedCount !== 1 || b.groundedCount !== 0) throw new Error('搁浅仅应出现在顺流优先');
        if (!b.lateBagIds.includes('bag-east')) throw new Error('快船救逆的迟件应是顺流袋');
        if (a.deliveredCount >= b.deliveredCount) {
          throw new Error(`快船救逆应多救件：${a.deliveredCount} vs ${b.deliveredCount}`);
        }
        return `顺流优先 ${a.deliveredCount}/${a.bagCount}（迟 ${a.lateCount}、搁浅 ${a.groundedCount}）；快船救逆 ${b.deliveredCount}/${b.bagCount}（迟 ${b.lateCount}）`;
      });

      check('邮线逆潮：换用另一来源提供者，回条结论逐袋不变', () => {
        const ids = providerIds(ct);
        for (const sid of ['downstream-first', 'fast-rescue']) {
          const r1 = runStrategy(ct, sid, ids[0]);
          const r2 = runStrategy(ct, sid, ids[1]);
          for (let i = 0; i < r1.receipts.length; i++) {
            const a = r1.receipts[i];
            const b = r2.receipts[i];
            if (a.delivered !== b.delivered || a.late !== b.late || a.grounded !== b.grounded) {
              throw new Error(`${sid}/${a.bagId} 两提供者结论不一致`);
            }
            if ((a.arrivalHours == null) !== (b.arrivalHours == null) ||
                (a.arrivalHours != null && Math.abs(a.arrivalHours - b.arrivalHours) > TOL)) {
              throw new Error(`${sid}/${a.bagId} 到点时刻不一致 ${a.arrivalHours} vs ${b.arrivalHours}`);
            }
          }
        }
        return `${ids[0]} ↔ ${ids[1]} 回条完全一致`;
      });
    }

    const sl = samplesById.shortline;
    if (sl) {
      check('短线误过截邮：常规船顺流仍误过早截邮，快船是唯一按时做法', () => {
        const r = runStrategy(sl, 'downstream-first', providerIds(sl)[0]);
        const spur = r.receipts.find((x) => x.bagId === 'bag-spur');
        const main = r.receipts.find((x) => x.bagId === 'bag-main2');
        if (!spur.late) throw new Error('短汊常规船应误过截邮');
        const rf = runStrategy(sl, 'fast-rescue', providerIds(sl)[0]);
        const spurFast = rf.receipts.find((x) => x.bagId === 'bag-spur');
        if (!spurFast.delivered) throw new Error('快船应赶上短汊早截邮');
        return `常规船短汊 t=${spur.arrivalHours} > ${spur.deadline}；快船 t=${spurFast.arrivalHours} ≤ ${spurFast.deadline}`;
      });

      check('短线误过截邮：换来源提供者后迟件/按时判定不变', () => {
        const ids = providerIds(sl);
        const r1 = runStrategy(sl, 'downstream-first', ids[0]);
        const r2 = runStrategy(sl, 'downstream-first', ids[1]);
        for (let i = 0; i < r1.receipts.length; i++) {
          if (r1.receipts[i].late !== r2.receipts[i].late) throw new Error('迟件判定随提供者变化');
        }
        return '两提供者下迟件集合一致：' + r1.summary.lateBagIds.join(',');
      });
    }

    const passed = checks.filter((c) => c.ok).length;
    return { total: checks.length, passed, checks, allPassed: passed === checks.length };
  }

  return {
    TOL,
    dist, polylineLength, getVoyageCfg, routeVoyageLength,
    providerById, providerIds, currentSpeed, providerDiffs, providersEquivalent,
    routeById, gateById, boatById, gateDeadline, tideWindowContains,
    simulateBag, runStrategy, runAll, summarize,
    STRATEGIES, strategyById,
    runAssertionSuite,
  };
});
