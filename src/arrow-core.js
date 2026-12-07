/*!
 * 流向箭列核心（零依赖，UMD）。
 * 浏览器通过 <script src="src/arrow-core.js"> 暴露 window.ArrowCore；
 * Node 测试通过 require('../src/arrow-core.js') 使用同一份实现。
 * 规范的独立参照见 reference/arrow_reference.py 与 fixtures/expected-positions.json。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ArrowCore = factory();
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const TOL = 1e-7;
  const GOLDEN_TOL = 1e-6;

  function dist(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  }

  function pathMetrics(points) {
    const segLens = [];
    for (let i = 0; i < points.length - 1; i++) {
      segLens.push(dist(points[i], points[i + 1]));
    }
    const total = segLens.reduce((acc, v) => acc + v, 0);
    return { segLens, total };
  }

  function pointAtDistance(points, segLens, s) {
    const total = segLens.reduce((acc, v) => acc + v, 0);
    let ss = s;
    if (ss < 0) ss = 0;
    if (ss > total + TOL) ss = total;
    if (ss >= total - TOL && segLens.length) {
      const i = segLens.length - 1;
      const a = points[i];
      const b = points[i + 1];
      const L = segLens[i];
      return {
        x: b[0], y: b[1], edgeIndex: i, localArc: L,
        tx: (b[0] - a[0]) / L, ty: (b[1] - a[1]) / L,
      };
    }
    let cum = 0;
    for (let i = 0; i < segLens.length; i++) {
      const L = segLens[i];
      if (ss <= cum + L + TOL) {
        const local = Math.max(0, Math.min(L, ss - cum));
        const a = points[i];
        const b = points[i + 1];
        const tx = (b[0] - a[0]) / L;
        const ty = (b[1] - a[1]) / L;
        return { x: a[0] + tx * local, y: a[1] + ty * local, edgeIndex: i, localArc: local, tx, ty };
      }
      cum += L;
    }
    const i = segLens.length - 1;
    const a = points[i];
    const b = points[i + 1];
    const L = segLens[i];
    return {
      x: b[0], y: b[1], edgeIndex: i, localArc: L,
      tx: (b[0] - a[0]) / L, ty: (b[1] - a[1]) / L,
    };
  }

  function normAngleDeg(rad) {
    return (rad * 180 / Math.PI + 360) % 360;
  }

  function resolveFlow(route, obsTime) {
    if (route.tidal && obsTime && route.tidalDirectionByObs) {
      return Number(route.tidalDirectionByObs[obsTime]);
    }
    return Number(route.flow || 1);
  }

  /**
   * 按有效 flow 属性把存储点序定向。
   * flow=+1：有向边 = 存储点序；flow=-1：有向边 = 存储点序的反转。
   * 返回 adopted 基准说明，标箭与溯源面板必须展示它。
   */
  function directedRoute(route, obsTime) {
    const f = resolveFlow(route, obsTime);
    const pts = route.points;
    const nodeIds = route.nodeIds || null;
    if (f === 1) {
      return {
        points: pts.map((p) => [p[0], p[1]]),
        nodeIds: nodeIds ? nodeIds.slice() : null,
        flow: f,
        basis: '存储点序 × flow=+1（按记录的点顺序流动）',
      };
    }
    return {
      points: pts.slice().reverse().map((p) => [p[0], p[1]]),
      nodeIds: nodeIds ? nodeIds.slice().reverse() : null,
      flow: f,
      basis: '存储点序的反转 × flow=-1（flow 属性表示相对点序反向）',
    };
  }

  function makeSymbol(routeId, index, mode, s, loc, spacing, startOffset, segmentLocal) {
    const sym = {
      id: `${routeId}#${mode}#${index}`,
      routeId,
      index,
      mode,
      s,
      x: loc.x,
      y: loc.y,
      tx: loc.tx,
      ty: loc.ty,
      angleDeg: normAngleDeg(Math.atan2(loc.ty, loc.tx)),
      edgeIndex: loc.edgeIndex,
      localArc: loc.localArc,
      spacing,
      startOffset,
    };
    if (segmentLocal !== undefined && segmentLocal !== null) {
      sym.segmentLocal = segmentLocal;
      sym.phaseReset = true;
    }
    return sym;
  }

  /**
   * 放置一条路线的方向符号。
   * mode='continuous'：沿整条复合折线按弧长均布，相位跨段连续；
   * mode='perSegment'：每条有向边从独立起绘偏移重新排相位（节点独立分布）。
   */
  function placeRoute(route, spacing, mode = 'continuous', obsTime = null) {
    const startOffset = Number(route.startOffset || 0);
    const d = Number(spacing);
    const dpath = directedRoute(route, obsTime);
    const pts = dpath.points;
    const { segLens, total } = pathMetrics(pts);
    const symbols = [];

    if (mode === 'continuous') {
      let k = 0;
      for (;;) {
        const s = startOffset + k * d;
        if (s > total + TOL) break;
        const loc = pointAtDistance(pts, segLens, Math.min(s, total));
        symbols.push(makeSymbol(route.id, k, mode, s, loc, d, startOffset));
        k += 1;
      }
      return symbols;
    }

    if (mode === 'perSegment') {
      for (let j = 0; j < segLens.length; j++) {
        const L = segLens[j];
        const cumBefore = segLens.slice(0, j).reduce((a, b) => a + b, 0);
        let k = 0;
        for (;;) {
          const u = startOffset + k * d;
          if (u > L + TOL) break;
          const uUse = Math.min(u, L);
          const a = pts[j];
          const b = pts[j + 1];
          const tx = (b[0] - a[0]) / L;
          const ty = (b[1] - a[1]) / L;
          const loc = {
            x: a[0] + tx * uUse,
            y: a[1] + ty * uUse,
            edgeIndex: j,
            localArc: uUse,
            tx, ty,
          };
          symbols.push(makeSymbol(route.id, symbols.length, mode, cumBefore + u, loc, d, startOffset, u));
          k += 1;
        }
      }
      return symbols;
    }

    throw new Error(`unknown placement mode: ${mode}`);
  }

  function crowdingMetrics(sample, symbolsByRoute, crowdRadius, nodeRadius) {
    const all = [];
    for (const rid of Object.keys(symbolsByRoute)) {
      for (const s of symbolsByRoute[rid]) all.push([rid, s]);
    }
    const junctions = (sample.nodes || []).filter((n) => n.junction);

    let nearNodeSymbols = 0;
    for (const [, s] of all) {
      if (junctions.some((n) => Math.hypot(s.x - n.x, s.y - n.y) < nodeRadius)) {
        nearNodeSymbols += 1;
      }
    }

    let crossBranchPairs = 0;
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        if (all[i][0] !== all[j][0] &&
            Math.hypot(all[i][1].x - all[j][1].x, all[i][1].y - all[j][1].y) < crowdRadius) {
          crossBranchPairs += 1;
        }
      }
    }

    let resetBoundaryPairs = 0;
    const resetBoundaryDetails = [];
    for (const route of sample.routes) {
      const syms = symbolsByRoute[route.id] || [];
      const dpath = directedRoute(route);
      const pts = dpath.points;
      const { segLens } = pathMetrics(pts);
      let cum = 0;
      for (let j = 1; j < segLens.length; j++) {
        const boundary = cum + segLens[j - 1];
        const before = syms.filter((s) => s.edgeIndex === j - 1);
        const after = syms.filter((s) => s.edgeIndex === j);
        if (before.length && after.length) {
          const sb = before.reduce((m, s) => (s.s > m.s ? s : m), before[0]);
          const sa = after.reduce((m, s) => (s.s < m.s ? s : m), after[0]);
          const gap = Math.hypot(sb.x - sa.x, sb.y - sa.y);
          if (gap < crowdRadius) {
            resetBoundaryPairs += 1;
            resetBoundaryDetails.push({
              routeId: route.id,
              vertexIndex: j,
              gap: Math.round(gap * 1e6) / 1e6,
              before: { x: sb.x, y: sb.y, s: sb.s },
              after: { x: sa.x, y: sa.y, s: sa.s },
            });
          }
        }
        cum = boundary;
      }
    }

    return {
      symbolCount: all.length,
      nearNodeSymbols,
      crossBranchPairs,
      resetBoundaryPairs,
      resetBoundaryDetails,
      crowdScore: nearNodeSymbols + crossBranchPairs + resetBoundaryPairs * 2,
    };
  }

  function buildDirectedEdges(sample, obsTime) {
    const edgesByRoute = {};
    const adjacency = {};
    for (const route of sample.routes) {
      const dpath = directedRoute(route, obsTime);
      const pts = dpath.points;
      const nids = dpath.nodeIds;
      const edges = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const L = dist(a, b);
        const e = {
          routeId: route.id,
          edgeIndex: i,
          fromNode: nids ? nids[i] : null,
          toNode: nids ? nids[i + 1] : null,
          x1: a[0], y1: a[1], x2: b[0], y2: b[1], length: L,
        };
        edges.push(e);
        if (e.fromNode != null) {
          (adjacency[e.fromNode] || (adjacency[e.fromNode] = [])).push(e);
        }
      }
      edgesByRoute[route.id] = edges;
    }
    return { edgesByRoute, adjacency };
  }

  /**
   * 沿箭头方向追踪一条水路实际可到达的终点。
   * 同一条复合折线内沿边继续；只有在 junction 节点才允许切换到交汇的另一支
   * （支流→干流）；到达 mouths 中的节点即得到“读图者实际可追踪到的入河口”。
   */
  function traceToMouth(sample, obsTime, routeId) {
    const { edgesByRoute, adjacency } = buildDirectedEdges(sample, obsTime);
    const mouthByNode = {};
    for (const m of sample.mouths || []) mouthByNode[m.nodeId] = m;
    const junctionIds = new Set((sample.nodes || []).filter((n) => n.junction).map((n) => n.id));
    const nodeById = {};
    for (const n of sample.nodes || []) nodeById[n.id] = n;

    const routeEdges = edgesByRoute[routeId] || [];
    if (!routeEdges.length) return { routeId, mouth: null, reason: 'no-route' };

    let cur = routeEdges[0];
    const chain = [];
    const seen = new Set();
    while (cur) {
      const key = `${cur.routeId}#${cur.edgeIndex}`;
      if (seen.has(key)) return { routeId, mouth: null, reason: 'loop', chain };
      seen.add(key);
      chain.push({ routeId: cur.routeId, edgeIndex: cur.edgeIndex, fromNode: cur.fromNode, toNode: cur.toNode });

      const node = cur.toNode;
      if (mouthByNode[node]) {
        const m = mouthByNode[node];
        return {
          routeId, mouthNodeId: node, mouthName: m.name, mouthKind: m.kind || null, chain,
        };
      }

      const candidates = adjacency[node] || [];
      const sameRoute = candidates.filter((e) => e.routeId === cur.routeId && e.edgeIndex === cur.edgeIndex + 1);
      if (sameRoute.length) {
        cur = sameRoute[0];
      } else if (junctionIds.has(node) && candidates.length) {
        cur = candidates.slice().sort((a, b) =>
          a.routeId < b.routeId ? -1 : a.routeId > b.routeId ? 1 : a.edgeIndex - b.edgeIndex)[0];
      } else {
        const nodeObj = nodeById[node];
        return {
          routeId, mouth: null, terminalNodeId: node,
          terminalNodeName: nodeObj ? nodeObj.label : node,
          reason: 'dead-end', chain,
        };
      }
    }
    return { routeId, mouth: null, reason: 'exhausted', chain };
  }

  /** 一次性计算一个样例在两种相位模式下的全部符号、度量与追踪结果。 */
  function computeNetwork(sample, opts = {}) {
    const spacing = Number(opts.spacing != null ? opts.spacing : (sample.placement && sample.placement.spacing) || 56);
    const obsTime = opts.obsTime != null ? opts.obsTime : null;
    const crowdRadius = Number((sample.placement && sample.placement.crowdRadius) || 26);
    const nodeRadius = Number((sample.placement && sample.placement.nodeRadius) || 16);

    function buildMode(mode) {
      const symbolsByRoute = {};
      for (const route of sample.routes) {
        symbolsByRoute[route.id] = placeRoute(route, spacing, mode, obsTime);
      }
      const metrics = crowdingMetrics(sample, symbolsByRoute, crowdRadius, nodeRadius);
      return { symbolsByRoute, metrics };
    }

    const continuous = buildMode('continuous');
    const perSegment = buildMode('perSegment');
    const traces = {};
    for (const route of sample.routes) traces[route.id] = traceToMouth(sample, obsTime, route.id);

    return { sampleId: sample.id, spacing, obsTime, crowdRadius, nodeRadius, continuous, perSegment, traces };
  }

  // ------------------------------------------------------- assertion suite

  function approx(a, b, tol) {
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= tol;
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      return a.every((v, i) => approx(v, b[i], tol));
    }
    if (a && b && typeof a === 'object') {
      return Object.keys(a).every((k) => k in b && approx(a[k], b[k], tol));
    }
    return a === b;
  }

  function maxSymbolError(actual, expected) {
    let maxErr = 0;
    const keys = ['s', 'x', 'y', 'tx', 'ty', 'angleDeg'];
    for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
      const a = actual[i] || {};
      const e = expected[i] || {};
      for (const k of keys) {
        if (typeof a[k] === 'number' && typeof e[k] === 'number') {
          maxErr = Math.max(maxErr, Math.abs(a[k] - e[k]));
        }
      }
    }
    return maxErr;
  }

  /**
   * 浏览器与 Node 共用的断言套件。samplesById 形如 {tree: sampleJson, ...}，
   * golden 为 Python 参照生成的 expected-positions.json（可空）。
   */
  function runAssertionSuite(samplesById, golden) {
    const checks = [];
    function check(name, fn) {
      try {
        const detail = fn();
        checks.push({ name, ok: true, detail: detail == null ? '' : String(detail) });
      } catch (err) {
        checks.push({ name, ok: false, detail: err && err.message ? err.message : String(err) });
      }
    }

    if (golden && Array.isArray(golden.cases)) {
      for (const gc of golden.cases) {
        check(`独立参照比对 ${gc.caseId}`, () => {
          const sample = samplesById[gc.sampleId];
          if (!sample) throw new Error(`缺少样例 ${gc.sampleId}`);
          let worst = 0;
          const rebuiltByRoute = {};
          for (const route of sample.routes) {
            const actual = placeRoute(route, gc.spacing, gc.mode, gc.obsTime);
            rebuiltByRoute[route.id] = actual;
            const expected = gc.routes[route.id] || [];
            if (actual.length !== expected.length) {
              throw new Error(`${route.id}: 符号数 ${actual.length} != 参照 ${expected.length}`);
            }
            worst = Math.max(worst, maxSymbolError(actual, expected));
          }
          const mActual = crowdingMetrics(sample, rebuiltByRoute, gc.crowdRadius, gc.nodeRadius);
          const gm = gc.metrics;
          if (mActual.symbolCount !== gm.symbolCount ||
              mActual.resetBoundaryPairs !== gm.resetBoundaryPairs ||
              mActual.crossBranchPairs !== gm.crossBranchPairs ||
              mActual.nearNodeSymbols !== gm.nearNodeSymbols ||
              mActual.crowdScore !== gm.crowdScore) {
            throw new Error(`拥挤度量与参照不一致: JS ${JSON.stringify({
              n: mActual.symbolCount, r: mActual.resetBoundaryPairs,
              c: mActual.crossBranchPairs, near: mActual.nearNodeSymbols, score: mActual.crowdScore,
            })} vs PY ${JSON.stringify({
              n: gm.symbolCount, r: gm.resetBoundaryPairs,
              c: gm.crossBranchPairs, near: gm.nearNodeSymbols, score: gm.crowdScore,
            })}`);
          }
          for (const r of sample.routes) {
            const tr = traceToMouth(sample, gc.obsTime, r.id);
            const gt = gc.traces[r.id];
            if ((tr.mouthNodeId || null) !== (gt.mouthNodeId || null) ||
                (tr.terminalNodeId || null) !== (gt.terminalNodeId || null) ||
                tr.reason !== gt.reason) {
              throw new Error(`追踪 ${r.id} 与参照不一致`);
            }
          }
          if (worst > GOLDEN_TOL) throw new Error(`数值偏差超限: ${worst}`);
          return `符号 ${mActual.symbolCount} 个，max numeric error ${worst.toExponential(2)} (tol ${GOLDEN_TOL})`;
        });
      }
    }

    const tree = samplesById.tree;
    const reversal = samplesById.reversal;
    if (tree) {
      check('树样例：连续相位首符=独立起绘点且弧长差=间距 44', () => {
        const counts = [];
        for (const rid of ['main', 't-north', 't-south', 'g-near', 'g-se', 'tidal']) {
          const route = tree.routes.find((r) => r.id === rid);
          const syms = placeRoute(route, 44, 'continuous', 'ebb');
          if (!syms.length) throw new Error(`${rid} 无符号`);
          for (let i = 1; i < syms.length; i++) {
            if (Math.abs((syms[i].s - syms[i - 1].s) - 44) > 1e-9) throw new Error(`${rid} 间距破坏 @${i}`);
          }
          if (Math.abs(syms[0].s - route.startOffset) > 1e-9) throw new Error(`${rid} 首符相位错误`);
          counts.push(`${rid}:${syms.length}`);
        }
        return counts.join(', ');
      });

      check('树样例：所有符号朝向与有向边切向量一致', () => {
        let worst = 0;
        for (const route of tree.routes) {
          for (const obs of ['ebb', 'flood', null]) {
            for (const mode of ['continuous', 'perSegment']) {
              const syms = placeRoute(route, 44, mode, obs);
              const dpath = directedRoute(route, obs);
              const { segLens } = pathMetrics(dpath.points);
              for (const s of syms) {
                const loc = pointAtDistance(dpath.points, segLens, s.s);
                if (loc.edgeIndex !== s.edgeIndex) throw new Error('edgeIndex 不一致');
                worst = Math.max(worst, Math.abs(loc.tx - s.tx), Math.abs(loc.ty - s.ty));
                const expectAngle = normAngleDeg(Math.atan2(s.ty, s.tx));
                if (Math.abs(expectAngle - s.angleDeg) > 1e-6) throw new Error('角度不一致');
              }
            }
          }
        }
        if (worst > 1e-9) throw new Error(`切向误差 ${worst}`);
        return `worst tangent error ${worst.toExponential(2)}`;
      });

      check('情景断言：短河段紧邻长主干，短沟朝向与有向边一致', () => {
        const g = tree.routes.find((r) => r.id === 'g-near');
        const syms = placeRoute(g, 44, 'continuous', 'ebb');
        if (syms.length !== 2) throw new Error(`g-near 符号数 ${syms.length}`);
        const expect = normAngleDeg(Math.atan2(330 - 252, 722 - 772));
        for (const s of syms) {
          if (Math.abs(s.angleDeg - expect) > 1e-6) throw new Error(`朝向 ${s.angleDeg} != ${expect}`);
        }
        const mainLen = pathMetrics(tree.routes.find((r) => r.id === 'main').points).total;
        const gLen = pathMetrics(g.points).total;
        if (mainLen <= 8 * gLen) throw new Error('主干不够长');
        return `g-near ${syms.length} arrows @ ${expect.toFixed(2)}°, 长/短比 ${(mainLen / gLen).toFixed(1)}`;
      });

      check('观测时刻交换：潮汊追踪口 TM(退潮) ↔ M(涨潮)', () => {
        const ebbTidal = traceToMouth(tree, 'ebb', 'tidal');
        const floodTidal = traceToMouth(tree, 'flood', 'tidal');
        if (ebbTidal.mouthNodeId !== 'TM') throw new Error(`ebb=${JSON.stringify(ebbTidal)}`);
        if (floodTidal.mouthNodeId !== 'M') throw new Error(`flood=${JSON.stringify(floodTidal)}`);
        for (const rid of ['main', 't-north', 't-south', 'g-near', 'g-se']) {
          const tr = traceToMouth(tree, 'ebb', rid);
          if (tr.mouthNodeId !== 'M') throw new Error(`${rid} -> ${tr.mouthNodeId}`);
        }
        return '退潮短汊→潮汊口 TM；涨潮短汊经图心→主干入河口 M';
      });

      check('相位比较：段内重置的节点边界拥挤对多于连续相位', () => {
        const net = computeNetwork(tree, { spacing: 44, obsTime: 'ebb' });
        const c = net.continuous.metrics;
        const p = net.perSegment.metrics;
        if (!(p.resetBoundaryPairs > c.resetBoundaryPairs)) {
          throw new Error(`resetBoundary ${p.resetBoundaryPairs} <= ${c.resetBoundaryPairs}`);
        }
        if (p.resetBoundaryPairs < 3) throw new Error('重置拥挤对过少');
        return `连续 boundary=${c.resetBoundaryPairs}/nearNode=${c.nearNodeSymbols}；重置 boundary=${p.resetBoundaryPairs}/nearNode=${p.nearNodeSymbols}`;
      });

      check('图例唯一方向符号；索引线仅 1 个上游示意箭头且不入箭列', () => {
        if (tree.legend.directionSymbolCount !== 1) throw new Error('图例方向符号数不为 1');
        if (tree.indexLines.length !== 1 || tree.indexLines[0].arrowCount !== 1) {
          throw new Error('索引线箭头配置错误');
        }
        const routeIds = new Set(tree.routes.map((r) => r.id));
        if (routeIds.has(tree.indexLines[0].id)) throw new Error('索引线被当作箭列路线');
        return 'legend.directionSymbolCount=1；idx-up.arrowCount=1';
      });
    }

    if (reversal) {
      check('反转样例：反转点序保留 flow 采用新点序；同翻 flow 则与原件重合', () => {
        const orig = reversal.routes.find((r) => r.id === 'R-orig');
        const keep = reversal.routes.find((r) => r.id === 'R-rev-keep');
        const flip = reversal.routes.find((r) => r.id === 'R-rev-flip');
        const so = placeRoute(orig, 60, 'continuous');
        const sk = placeRoute(keep, 60, 'continuous');
        const sf = placeRoute(flip, 60, 'continuous');
        if (so.length !== 10 || sk.length !== 10 || sf.length !== 10) throw new Error('符号数应为 10');
        for (let i = 0; i < so.length; i++) {
          if (Math.abs(so[i].x - sf[i].x) > 1e-9 || Math.abs(so[i].angleDeg - sf[i].angleDeg) > 1e-6) {
            throw new Error('R-rev-flip 未与 R-orig 重合');
          }
        }
        if (Math.abs(sk[0].x - 660) > 1e-9 || Math.abs(sk[0].angleDeg - 180) > 1e-6) {
          throw new Error(`R-rev-keep 首符 ${sk[0].x}/${sk[0].angleDeg}`);
        }
        if (traceToMouth(reversal, null, 'R-orig').mouthNodeId !== 'D') throw new Error('orig trace');
        const tk = traceToMouth(reversal, null, 'R-rev-keep');
        if (tk.terminalNodeId !== 'A' || tk.mouthNodeId) throw new Error(`keep trace ${JSON.stringify(tk)}`);
        if (traceToMouth(reversal, null, 'R-rev-flip').mouthNodeId !== 'D') throw new Error('flip trace');
        return 'keep=D→A 追踪止于 A；flip=A→D 与原件逐符重合';
      });
    }

    const passed = checks.filter((c) => c.ok).length;
    return { total: checks.length, passed, checks, allPassed: passed === checks.length };
  }

  return {
    VERSION: '1.0.0',
    TOL, GOLDEN_TOL,
    dist, pathMetrics, pointAtDistance, normAngleDeg,
    resolveFlow, directedRoute, placeRoute, crowdingMetrics,
    buildDirectedEdges, traceToMouth, computeNetwork,
    maxSymbolError, runAssertionSuite,
  };
});
