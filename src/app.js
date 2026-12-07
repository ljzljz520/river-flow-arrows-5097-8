/*!
 * 流向箭列 · 制图画布应用（经典脚本，file:// 直接打开 index.html 即可运行）。
 * 核心计算来自 src/arrow-core.js；渲染/命中来自 src/arrow-canvas.js；
 * 样例与 Python 参照 golden 来自 scripts/gen-samples.js 生成的数据包。
 */
(function () {
  'use strict';

  const Core = window.ArrowCore;
  const AC = window.ArrowCanvas;
  const PRISTINE = window.ARROW_SAMPLES || {};
  const GOLDEN = window.ARROW_GOLDEN || null;

  if (!Core || !AC || !PRISTINE.tree) {
    document.body.innerHTML =
      '<div style="padding:40px;font-family:sans-serif;color:#991b1b">数据包缺失：请先运行 ' +
      '<code>node scripts/gen-samples.js</code>（或 <code>bash scripts/verify.sh</code>）后再打开本页。</div>';
    return;
  }

  const MODE_LABEL = { continuous: '连续相位', perSegment: '段内重置' };
  const MODE_FULL = {
    continuous: '整条水路 · 连续相位（跨段不重置）',
    perSegment: '每段重置 · 节点独立分布',
  };
  const OBS_LABEL = { ebb: '退潮', flood: '涨潮' };
  const KIND_LABEL = { main: '长主干', tributary: '支流沟', gully: '短支沟', tidal: '潮汐可逆短汊' };
  const KIND_COLOR = { main: '#2563eb', tributary: '#0284c7', gully: '#0d9488', tidal: '#7c3aed' };

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const r1 = (v) => Math.round(v * 10) / 10;
  const r2 = (v) => Math.round(v * 100) / 100;
  const fmt = (v, d) => (typeof v === 'number' ? v.toFixed(d == null ? 1 : d) : '—');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const state = {
    sampleId: 'tree',
    copies: {
      simple: clone(PRISTINE.simple),
      tree: clone(PRISTINE.tree),
      reversal: clone(PRISTINE.reversal),
    },
    spacing: {
      simple: PRISTINE.simple.placement.spacing,
      tree: PRISTINE.tree.placement.spacing,
      reversal: PRISTINE.reversal.placement.spacing,
    },
    committedSpacing: {
      simple: PRISTINE.simple.placement.spacing,
      tree: PRISTINE.tree.placement.spacing,
      reversal: PRISTINE.reversal.placement.spacing,
    },
    obs: { simple: null, tree: 'ebb', reversal: null },
    mode: 'continuous',
    compare: true,
    selection: null,
    hover: null,
    flashIds: null,
    flashUntil: 0,
    changes: [],
    activeChangeId: null,
    checks: null,
    view: null,
    model: null,
    densityBefore: null,
    offsetBefore: null,
  };

  // ------------------------------------------------------------- canvas setup
  const wrap = $('#canvasWrap');
  const canvas = $('#mapCanvas');
  const ctx = canvas.getContext('2d');
  let cssW = 800;
  let cssH = 600;
  let dpr = 1;
  let rafId = null;

  function currentSample() { return state.copies[state.sampleId]; }
  function currentSpacing() { return state.spacing[state.sampleId]; }
  function currentObs() { return state.obs[state.sampleId]; }
  function currentRoute(rid) { return currentSample().routes.find((r) => r.id === rid); }

  function resizeCanvas() {
    const rect = wrap.getBoundingClientRect();
    cssW = Math.max(320, Math.floor(rect.width));
    cssH = Math.max(320, Math.floor(rect.height));
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
  }

  function recomputeModel() {
    state.model = Core.computeNetwork(currentSample(), {
      spacing: currentSpacing(),
      obsTime: currentObs(),
    });
  }

  function render(now) {
    if (!state.model || !state.view) return;
    const flashing = performance.now() < state.flashUntil;
    AC.renderScene(ctx, {
      dpr, cssW, cssH,
      sample: currentSample(),
      view: state.view,
      model: state.model,
      mode: state.mode,
      compareEnabled: state.compare,
      compareMode: state.mode === 'continuous' ? 'perSegment' : 'continuous',
      selection: state.selection,
      hover: state.hover,
      flashIds: flashing ? state.flashIds : null,
      time: now || performance.now(),
      background: '#eef2ec',
    });
    updateHud();
  }

  function requestRender() {
    if (rafId != null) return;
    rafId = requestAnimationFrame((t) => { rafId = null; render(t); });
  }

  function flashIds(ids) {
    state.flashIds = ids || null;
    state.flashUntil = performance.now() + 2200;
    requestRender();
    const tick = () => {
      if (performance.now() < state.flashUntil) { requestRender(); setTimeout(tick, 140); }
      else { state.flashIds = null; requestRender(); }
    };
    setTimeout(tick, 140);
  }

  // ------------------------------------------------------------- pointer interaction
  const drag = { active: false, moved: false, x: 0, y: 0, px: 0, py: 0 };

  // 航程选项卡激活时，画布交互交给 voyage-app.js，箭列监听整体让路
  function voyageActive() {
    return !!(window.VoyageApp && window.VoyageApp.available && window.VoyageApp.isActive());
  }

  function eventPos(e) {
    const rect = canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (voyageActive()) return;
    const [x, y] = eventPos(e);
    drag.active = true; drag.moved = false;
    drag.x = x; drag.y = y; drag.px = x; drag.py = y;
    canvas.setPointerCapture(e.pointerId);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (voyageActive()) return;
    const [x, y] = eventPos(e);
    const [wx, wy] = AC.screenToWorld(state.view, x, y);
    $('#hudCursor').textContent = `图面坐标 ${fmt(wx, 0)}, ${fmt(wy, 0)}`;

    if (drag.active) {
      const dx = x - drag.x;
      const dy = y - drag.y;
      if (Math.hypot(x - drag.px, y - drag.py) > 5) drag.moved = true;
      if (drag.moved) {
        state.view.ox += dx;
        state.view.oy += dy;
        drag.x = x; drag.y = y;
        canvas.classList.add('dragging');
        canvas.classList.remove('hovering');
        requestRender();
      }
      return;
    }

    const hit = AC.hitTest({ sample: currentSample(), view: state.view, model: state.model, mode: state.mode }, x, y);
    const hoverKey = hit ? `${hit.kind}:${hit.routeId || hit.nodeId || hit.indexLineId || ''}:${hit.i == null ? '' : hit.i}` : null;
    const oldKey = state.hover ? `${state.hover.kind}:${state.hover.routeId || state.hover.nodeId || state.hover.indexLineId || ''}:${state.hover.i == null ? '' : state.hover.i}` : null;
    state.hover = hit;
    canvas.classList.toggle('hovering', !!hit);
    if (hoverKey !== oldKey) requestRender();
  });

  function endPointer(e) {
    if (voyageActive()) { drag.active = false; return; }
    const wasDrag = drag.moved;
    drag.active = false;
    canvas.classList.remove('dragging');
    if (!wasDrag && e) {
      const [x, y] = eventPos(e);
      const hit = AC.hitTest({ sample: currentSample(), view: state.view, model: state.model, mode: state.mode }, x, y);
      state.selection = hit;
      renderInspector();
      requestRender();
      if (hit && window.innerWidth <= 1180) {
        $('#inspectorPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', () => { drag.active = false; canvas.classList.remove('dragging'); });
  canvas.addEventListener('pointerleave', () => {
    if (!drag.active) { state.hover = null; canvas.classList.remove('hovering'); requestRender(); }
  });

  canvas.addEventListener('wheel', (e) => {
    if (voyageActive()) return;
    e.preventDefault();
    const [x, y] = eventPos(e);
    const [wx, wy] = AC.screenToWorld(state.view, x, y);
    const factor = Math.exp(-e.deltaY * 0.0012);
    state.view.scale = Math.max(0.25, Math.min(9, state.view.scale * factor));
    state.view.ox = x - wx * state.view.scale;
    state.view.oy = y - wy * state.view.scale;
    requestRender();
  }, { passive: false });

  new ResizeObserver(() => {
    resizeCanvas();
    requestRender();
  }).observe(wrap);

  // ------------------------------------------------------------- panel: obs + traces
  function obsDescription() {
    const s = currentSample();
    if (s.id !== 'tree') {
      return '该样例没有潮汐可逆路线；观测时刻切换只对树状样例中图心 Z 的「涨潮可逆短汊」生效。';
    }
    const t = s.observationTimes.find((o) => o.id === currentObs());
    return t ? t.description : '';
  }

  function renderObsPanel() {
    $$('#obsSeg .seg-btn').forEach((b) => {
      const id = b.dataset.obs;
      b.classList.toggle('active', id === currentObs());
      b.disabled = currentSample().id !== 'tree';
    });
    $('#obsDesc').textContent = obsDescription();
    renderTraceTable();
  }

  function traceTargetHtml(tr) {
    if (tr.mouthNodeId) return `<span class="trace-target">${esc(tr.mouthName)}</span>`;
    return `<span class="trace-target dead">止于 ${esc(tr.terminalNodeName || tr.terminalNodeId || '未知端')}（无入河口）</span>`;
  }

  function renderTraceTable(flashRouteId) {
    const s = currentSample();
    const rows = s.routes.map((r) => {
      const tr = state.model.traces[r.id];
      const cls = `trace-row${flashRouteId && r.id === flashRouteId ? ' changed' : ''}`;
      return `<button class="${cls}" data-trace-route="${esc(r.id)}" type="button">
        <span class="trace-dot" style="background:${r.color || KIND_COLOR[r.kind] || '#2563eb'}"></span>
        <span class="trace-name" title="${esc(r.name)}">${esc(r.name)}</span>
        ${traceTargetHtml(tr)}
      </button>`;
    }).join('');
    $('#traceTable').innerHTML = rows;
  }

  $('#traceTable').addEventListener('click', (e) => {
    const row = e.target.closest('[data-trace-route]');
    if (!row) return;
    state.selection = { kind: 'route', routeId: row.dataset.traceRoute };
    renderInspector();
    requestRender();
  });

  $('#obsSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-obs]');
    if (!btn || btn.disabled) return;
    applyObs(btn.dataset.obs);
  });

  function applyObs(obs) {
    if (state.sampleId !== 'tree' || state.obs.tree === obs) return;
    const beforeSnap = snapshotActive();
    const beforeTrace = Core.traceToMouth(currentSample(), 'ebb', 'tidal');
    state.obs.tree = obs;
    recomputeModel();
    renderObsPanel();
    renderMetricGrid();
    renderInspector();
    updateLiveStatus();
    requestRender();
    const afterTrace = state.model.traces.tidal;
    const beforeName = beforeTrace.mouthName || `死端 ${beforeTrace.terminalNodeName}`;
    const afterName = afterTrace.mouthName || `死端 ${afterTrace.terminalNodeName}`;
    const rec = makeChange({
      title: `交换观测时刻：${OBS_LABEL.ebb} → ${OBS_LABEL[obs]}（图心短汊反向）`,
      param: 'obsTime', routeId: 'tidal',
      beforeSnap, afterSnap: snapshotActive(),
      explanation:
        `观测时刻把潮汐短汊的有效 flow 从 +1 切到 <b>${obs === 'flood' ? '-1' : '+1'}</b>` +
        `（tidalDirectionByObs 映射；存储点序仍为 Z→T1→TM）。短汊全部方向符号朝向反转约 180°，` +
        `并改从新的有向起点起绘。沿箭头实际追踪到的入河口由 <b>${esc(beforeName)}</b> 变为 <b>${esc(afterName)}</b>；` +
        `其余五条水路的符号位置与追踪结果不变。图例始终只有同一个方向符号，方向以可追踪到的入河口判别。`,
    });
    pushChange(rec);
    renderTraceTable('tidal');
    flashIds((state.model[state.mode].symbolsByRoute.tidal || []).map((s) => s.id));
    setTimeout(() => renderTraceTable(), 1500);
  }

  // ------------------------------------------------------------- phase + density controls
  $('#phaseSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    state.mode = btn.dataset.mode;
    syncPhaseButtons();
    renderMetricGrid();
    renderInspector();
    updateLiveStatus();
    requestRender();
  });

  $('#compareChk').addEventListener('change', (e) => {
    state.compare = e.target.checked;
    requestRender();
  });

  function syncPhaseButtons() {
    $$('#phaseSeg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === state.mode));
  }

  function syncDensityUI(value) {
    $$('.density-range').forEach((el) => { el.value = String(value); });
    const label = $('#densityValFloat');
    if (label) label.textContent = String(value);
  }

  document.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.density-range')) {
      state.densityBefore = {
        spacing: state.committedSpacing[state.sampleId],
        snap: snapshotActive(),
      };
    }
    if (e.target.closest('input[data-offset-route]')) {
      const rid = e.target.dataset.offsetRoute;
      state.offsetBefore = { rid, value: currentRoute(rid).startOffset, snap: snapshotActive() };
    }
  });
  document.addEventListener('focusin', (e) => {
    if (e.target.classList && e.target.classList.contains('density-range')) {
      if (!state.densityBefore) {
        state.densityBefore = { spacing: state.committedSpacing[state.sampleId], snap: snapshotActive() };
      }
    }
    if (e.target.matches && e.target.matches('input[data-offset-route]')) {
      const rid = e.target.dataset.offsetRoute;
      if (!state.offsetBefore || state.offsetBefore.rid !== rid) {
        state.offsetBefore = { rid, value: currentRoute(rid).startOffset, snap: snapshotActive() };
      }
    }
  });

  document.addEventListener('input', (e) => {
    const dens = e.target.closest && e.target.closest('.density-range');
    if (dens) {
      const v = Number(dens.value);
      if (!state.densityBefore) {
        state.densityBefore = { spacing: state.spacing[state.sampleId], snap: snapshotActive() };
      }
      state.spacing[state.sampleId] = v;
      syncDensityUI(v);
      recomputeModel();
      renderMetricGrid();
      renderInspector();
      updateLiveStatus();
      requestRender();
      return;
    }
    const off = e.target.closest && e.target.closest('input[data-offset-route]');
    if (off) {
      const rid = off.dataset.offsetRoute;
      const route = currentRoute(rid);
      route.startOffset = Number(off.value);
      const val = $('[data-offset-val]', $('#inspectorBody'));
      if (val) val.textContent = off.value;
      recomputeModel();
      renderMetricGrid();
      renderSymTableBody(rid);
      updateLiveStatus();
      requestRender();
    }
  });

  document.addEventListener('change', (e) => {
    const dens = e.target.closest && e.target.closest('.density-range');
    if (dens) {
      const v = Number(dens.value);
      const before = state.densityBefore || { spacing: state.committedSpacing[state.sampleId], snap: null };
      state.committedSpacing[state.sampleId] = v;
      state.densityBefore = null;
      if (before.spacing === v) return;
      const countBefore = countSymbolsIn(before.snap);
      const countAfter = countSymbolsIn(snapshotActive());
      const rec = makeChange({
        title: `调整密度：弧长间距 ${before.spacing} → ${v}`,
        param: 'spacing', routeId: null,
        beforeSnap: before.snap || snapshotActive(), afterSnap: snapshotActive(),
        explanation:
          `密度参数即相邻方向符号的弧长间距 d。<b>${MODE_FULL[state.mode]}</b>下，符号弧长位置满足 ` +
          `<code>s<sub>k</sub> = 起绘点 + k·d</code>：第一条符号位置不变，其余符号随 d 重排；` +
          `当前样例符号总数 <b>${countBefore}</b> → <b>${countAfter}</b>。` +
          (state.mode === 'perSegment'
            ? '段内重置模式下每条有向边都按同一偏移重新排相位，节点边界两侧的拥挤对也随密度变化（见相位比较卡）。'
            : '连续相位跨段不重置，主干箭头间隔始终等于 d。'),
      });
      pushChange(rec);
      return;
    }
    const off = e.target.closest && e.target.closest('input[data-offset-route]');
    if (off) {
      const rid = off.dataset.offsetRoute;
      const route = currentRoute(rid);
      const before = state.offsetBefore || { rid, value: route.startOffset, snap: null };
      state.offsetBefore = null;
      if (Number(before.value) === route.startOffset) return;
      const delta = r1(route.startOffset - Number(before.value));
      const rec = makeChange({
        title: `支流独立起绘点：${route.name} ${before.value} → ${route.startOffset}`,
        param: 'startOffset', routeId: rid,
        beforeSnap: before.snap || snapshotActive(), afterSnap: snapshotActive(),
        explanation:
          `给「${esc(route.name)}」设置独立起绘点：首个方向符号距其有向起点 <b>${before.value}</b> → <b>${route.startOffset}</b>，` +
          `整条路的符号沿同一有向边整体平移 <b>${delta > 0 ? '+' : ''}${delta}</b> 图面单位，间距与朝向不变。` +
          `它与其他支流的相位互不相同，在交汇点仍保留各自方向。`,
      });
      pushChange(rec);
      flashIds((state.model[state.mode].symbolsByRoute[rid] || []).map((s) => s.id));
    }
  });

  function countSymbolsIn(snap) {
    if (!snap) return '—';
    return Object.values(snap).reduce((a, arr) => a + arr.length, 0);
  }

  // ------------------------------------------------------------- metrics
  function metricCard(mode) {
    const m = state.model[mode].metrics;
    const active = state.mode === mode;
    const row = (label, value, hot) =>
      `<tr><td>${label}</td><td class="${hot ? 'hot' : ''}">${value}</td></tr>`;
    return `<div class="metric-card ${active ? 'active-mode' : ''}">
      <h3>${MODE_LABEL[mode]}${active ? '（画布当前）' : '（对比）'}</h3>
      <table>
        ${row('符号总数', m.symbolCount)}
        ${row('节点近旁符号', m.nearNodeSymbols)}
        ${row('跨支拥挤对', m.crossBranchPairs)}
        ${row('节点边界重置拥挤对', m.resetBoundaryPairs, m.resetBoundaryPairs > 0)}
        ${row('拥挤评分', m.crowdScore)}
      </table>
    </div>`;
  }

  function renderMetricGrid() {
    $('#metricGrid').innerHTML = metricCard('continuous') + metricCard('perSegment');
    const c = state.model.continuous.metrics;
    const p = state.model.perSegment.metrics;
    $('#crowdNote').innerHTML =
      `同一份树状河网、同一密度 ${currentSpacing()}：连续相位在复合折线跨顶点时<b>不重置</b>，` +
      `节点边界拥挤对 <b>${c.resetBoundaryPairs}</b>；每段重置后变为 <b class="hot">${p.resetBoundaryPairs}</b>` +
      `（段首/段尾相位各自重启，在 C1/Z/C2/C3/M3 一带叠加）。跨支流的交汇拥挤两种模式都存在，因为每支始终保留自己的方向。`;
  }

  function updateHud() {
    const syms = state.model[state.mode].symbolsByRoute;
    let total = 0;
    Object.values(syms).forEach((arr) => { total += arr.length; });
    $('#hudMode').textContent = `${MODE_FULL[state.mode]}${state.compare ? ' ＋空心对比' : ''}`;
    $('#hudCount').textContent = `${MODE_LABEL[state.mode]} ${total} 个符号`;
  }

  // ------------------------------------------------------------- inspector
  function kv(rows) {
    return `<dl class="kv">${rows.map(([k, v, cls]) => `<dt>${k}</dt><dd class="${cls || ''}">${v}</dd>`).join('')}</dl>`;
  }

  function basisHtml(route) {
    const d = Core.directedRoute(route, currentObs());
    let extra = '';
    if (route.geomAction === 'reverse-points-keep-flow') {
      extra = `<div class="basis-box warn">本次操作：几何点序已反转、<b>flow 字段保持 ${route.flow}</b>。标箭采用<b>反转后的新点序 × flow=${route.flow}</b> 作为有向边——箭头实际沿旧点序的反方向流动。</div>`;
    } else if (route.geomAction === 'reverse-points-flip-flow') {
      extra = `<div class="basis-box">本次操作：几何点序反转且 <b>flow 同步反为 ${route.flow}</b>，有向边与反转前物理流向一致，符号位置/朝向应与原件逐符重合（见反转基准断言）。</div>`;
    }
    return `<div class="basis-box">采用基准：${esc(d.basis)}${route.tidal ? `（观测时刻 ${OBS_LABEL[currentObs()] || '—'} 映射有效 flow=${d.flow}）` : `（有效 flow=${d.flow}）`}</div>${extra}`;
  }

  function symTableHtml(rid) {
    const syms = state.model[state.mode].symbolsByRoute[rid] || [];
    const sel = state.selection;
    const rows = syms.map((s, i) => {
      const selCls = sel && sel.kind === 'symbol' && sel.routeId === rid && sel.i === i ? ' class="sel"' : '';
      return `<tr${selCls} data-sym-route="${esc(rid)}" data-sym-i="${i}" title="点击查看该符号来源与数值">
        <td>#${i + 1}</td><td>${r2(s.s)}</td><td>${r1(s.x)}</td><td>${r1(s.y)}</td><td class="ang">${r2(s.angleDeg)}°</td>
      </tr>`;
    }).join('');
    return `<div class="sym-table-wrap"><table class="sym-table">
      <thead><tr><th>符号</th><th>弧长 s</th><th>x</th><th>y</th><th>朝向</th></tr></thead>
      <tbody id="symTableBody">${rows}</tbody></table></div>`;
  }

  function renderSymTableBody(rid) {
    const body = $('#symTableBody');
    if (!body) return;
    const syms = state.model[state.mode].symbolsByRoute[rid] || [];
    const sel = state.selection;
    body.innerHTML = syms.map((s, i) => {
      const selCls = sel && sel.kind === 'symbol' && sel.routeId === rid && sel.i === i ? ' class="sel"' : '';
      return `<tr${selCls} data-sym-route="${esc(rid)}" data-sym-i="${i}" title="点击查看该符号来源与数值">
        <td>#${i + 1}</td><td>${r2(s.s)}</td><td>${r1(s.x)}</td><td>${r1(s.y)}</td><td class="ang">${r2(s.angleDeg)}°</td>
      </tr>`;
    }).join('');
  }

  function renderInspector() {
    const tag = $('#selKindTag');
    const body = $('#inspectorBody');
    const sel = state.selection;
    if (!sel) {
      tag.textContent = '未选择';
      body.innerHTML = `<p class="empty">点击画布中的方向符号，即可读到它的<b>来源路线、相位模式、弧长参数、坐标与朝向数值</b>；点击河流可设置支流独立起绘点、反转路线方向或几何点序。</p>`;
      return;
    }

    if (sel.kind === 'symbol') {
      const route = currentRoute(sel.routeId);
      const syms = state.model[state.mode].symbolsByRoute[sel.routeId] || [];
      const s = syms[sel.i];
      if (!route || !s) { state.selection = null; renderInspector(); return; }
      tag.textContent = '方向符号';
      const tr = state.model.traces[route.id];
      body.innerHTML = `
        <div class="insp-section">
          <p class="insp-title">来源路线</p>
          <div>${esc(route.name)}<span class="badge-kind" style="background:${route.color || KIND_COLOR[route.kind]}">${KIND_LABEL[route.kind] || route.kind}</span></div>
          ${basisHtml(route)}
        </div>
        <div class="insp-section">
          <p class="insp-title">方向符号位置数值（${MODE_LABEL[state.mode]}）</p>
          ${kv([
            ['符号编号', `${esc(s.id)}`],
            ['弧长 s（沿有向边）', `${r2(s.s)} 图面单位`],
            ['图面坐标', `x = ${r1(s.x)}，y = ${r1(s.y)}`],
            ['朝向角', `${r2(s.angleDeg)}°（0°=东，顺时针；与 atan2(ty,tx) 一致）`],
            ['单位切向', `(${r2(s.tx)}, ${r2(s.ty)})`],
            ['所在有向边', `第 ${s.edgeIndex + 1} 段 / 共 ${route.points.length - 1} 段；段内弧长 ${r2(s.localArc)}`],
            ['间距 / 起绘点', `d = ${s.spacing}；startOffset = ${s.startOffset}${s.phaseReset ? '；本段为重置相位' : ''}`],
            ['追踪入河口', tr.mouthName ? esc(tr.mouthName) : `死端 ${esc(tr.terminalNodeName || tr.terminalNodeId)}`],
          ])}
          <div class="btn-row">
            <button class="btn tiny" type="button" data-act="flash-symbol" data-rid="${esc(route.id)}" data-i="${sel.i}">在画布高亮此符号</button>
            <button class="btn tiny" type="button" data-act="show-route" data-rid="${esc(route.id)}">查看该路全部符号与编辑</button>
          </div>
        </div>`;
      return;
    }

    if (sel.kind === 'route') {
      const route = currentRoute(sel.routeId);
      if (!route) { state.selection = null; renderInspector(); return; }
      tag.textContent = '路线 · 可编辑';
      const { total } = Core.pathMetrics(route.points);
      const maxOff = Math.max(1, Math.floor(total) - 1);
      const isTidal = !!route.tidal;
      body.innerHTML = `
        <div class="insp-section">
          <p class="insp-title">${esc(route.name)}<span class="badge-kind" style="background:${route.color || KIND_COLOR[route.kind]}">${KIND_LABEL[route.kind] || route.kind}</span></p>
          ${kv([
            ['几何点数', `${route.points.length}（${route.points.length - 1} 段）`],
            ['几何总长', `${r1(total)} 图面单位`],
            ['flow 字段', `flow = ${route.flow}（相对存储点序）`],
            ['独立起绘点', `startOffset = ${route.startOffset}`],
          ])}
          ${basisHtml(route)}
        </div>
        <div class="insp-section">
          <label class="slider-row">支流独立起绘点 startOffset
            <b data-offset-val>${route.startOffset}</b>
            <input type="range" min="0" max="${maxOff}" step="1" value="${route.startOffset}"
              data-offset-route="${esc(route.id)}" ${isTidal ? 'disabled' : ''}>
          </label>
          ${isTidal ? '<p class="hint">潮汊的起绘点固定；其方向由上方「观测时刻」控制（退潮 ebb=+1 / 涨潮 flood=-1）。</p>' : ''}
          <div class="btn-row">
            ${isTidal ? '' : `<button class="btn tiny" type="button" data-act="flip-flow" data-rid="${esc(route.id)}">反转路线方向（flow ±）</button>`}
            <button class="btn tiny" type="button" data-act="reverse-keep" data-rid="${esc(route.id)}">反转几何点序 · 保留 flow</button>
            <button class="btn tiny" type="button" data-act="reverse-flip" data-rid="${esc(route.id)}">反转点序 · 同时翻 flow</button>
            <button class="btn tiny danger-soft" type="button" data-act="restore-route" data-rid="${esc(route.id)}">恢复原件几何</button>
          </div>
        </div>
        <div class="insp-section">
          <p class="insp-title">方向符号位置表（点击行查看来源）</p>
          ${symTableHtml(route.id)}
        </div>`;
      return;
    }

    if (sel.kind === 'node') {
      const n = currentSample().nodes.find((x) => x.id === sel.nodeId);
      if (!n) { state.selection = null; renderInspector(); return; }
      tag.textContent = '节点';
      const { edgesByRoute } = Core.buildDirectedEdges(currentSample(), currentObs());
      const touching = [];
      for (const rid of Object.keys(edgesByRoute)) {
        for (const e of edgesByRoute[rid]) {
          if (e.fromNode === n.id || e.toNode === n.id) {
            const route = currentRoute(rid);
            touching.push({ route, e, arrives: e.toNode === n.id, departs: e.fromNode === n.id });
          }
        }
      }
      body.innerHTML = `
        <div class="insp-section">
          <p class="insp-title">${esc(n.label || n.id)}（${esc(n.id)}）</p>
          ${kv([
            ['坐标', `x = ${n.x}，y = ${n.y}`],
            ['角色', n.center ? '图心共同锚点' : n.mouth ? '入河口' : n.junction ? '交汇节点' : n.role || '顶点'],
          ])}
          <p class="hint">交汇点不合并相位：每支水路按各自有向边保留方向符号；追踪器只在 junction 节点允许从支流切换到干流。</p>
          <div class="node-edges">
            ${touching.map(({ route, e, arrives }) => `
              <div class="node-edge">
                <span class="trace-dot" style="display:inline-block;background:${route.color || '#2563eb'};margin-right:6px"></span>
                <b>${esc(route.name)}</b> 第 ${e.edgeIndex + 1} 段：${esc(e.fromNode)} → ${esc(e.toNode)}
                （${arrives ? '箭头汇入本节点' : '箭头离开本节点'}；切向角 ${r2(Core.normAngleDeg(Math.atan2(e.y2 - e.y1, e.x2 - e.x1)))}°）
              </div>`).join('')}
          </div>
          <div class="btn-row">
            ${touching.map(({ route }) => `<button class="btn tiny" type="button" data-act="show-route" data-rid="${esc(route.id)}">查看 ${esc(route.name)}</button>`).join('')}
          </div>
        </div>`;
      return;
    }

    if (sel.kind === 'index-arrow') {
      const line = currentSample().indexLines.find((x) => x.id === sel.indexLineId);
      if (!line) { state.selection = null; renderInspector(); return; }
      const pose = AC.indexArrowPose(line);
      tag.textContent = '索引线示意箭头';
      body.innerHTML = `
        <div class="insp-section">
          <p class="insp-title">${esc(line.name)}</p>
          ${kv([
            ['锚点', `图心节点 ${esc(line.anchorNode)}（与涨潮短汊同位置）`],
            ['几何点序', line.points.map((p) => `(${p[0]},${p[1]})`).join(' → ')],
            ['示意箭头位置', `x = ${r1(pose.x)}，y = ${r1(pose.y)}（弧长比例 ${line.arrowFraction}）`],
            ['箭头朝向', `${r2(pose.angleDeg)}°，指向索引线外端 = 上游方向`],
            ['箭头数量', `${line.arrowCount}（唯一）`],
          ])}
          <div class="basis-box warn">${esc(line.note || '索引线仅含上游示意箭头，不属于弧长均布箭列，不计入符号数与断言计数。')}</div>
        </div>`;
      return;
    }

    state.selection = null;
    renderInspector();
  }

  $('#inspectorBody').addEventListener('click', (e) => {
    const row = e.target.closest('[data-sym-route]');
    if (row) {
      state.selection = { kind: 'symbol', routeId: row.dataset.symRoute, i: Number(row.dataset.symI) };
      renderInspector();
      requestRender();
      return;
    }
    const actBtn = e.target.closest('[data-act]');
    if (!actBtn) return;
    const act = actBtn.dataset.act;
    const rid = actBtn.dataset.rid;
    if (act === 'show-route') {
      state.selection = { kind: 'route', routeId: rid };
      renderInspector(); requestRender();
    } else if (act === 'flash-symbol') {
      const syms = state.model[state.mode].symbolsByRoute[rid] || [];
      const s = syms[Number(actBtn.dataset.i)];
      if (s) flashIds([s.id]);
    } else if (act === 'flip-flow') {
      actFlipFlow(rid);
    } else if (act === 'reverse-keep') {
      actReverseGeometry(rid, false);
    } else if (act === 'reverse-flip') {
      actReverseGeometry(rid, true);
    } else if (act === 'restore-route') {
      actRestoreRoute(rid);
    }
  });

  // ------------------------------------------------------------- mutation actions + change records
  function snapshotActive() {
    const out = {};
    const by = state.model[state.mode].symbolsByRoute;
    for (const rid of Object.keys(by)) {
      out[rid] = by[rid].map((s) => ({
        id: s.id, i: s.index, s: r2(s.s), x: r1(s.x), y: r1(s.y), a: r2(s.angleDeg),
      }));
    }
    return out;
  }

  function makeChange(rec) {
    rec.id = 'chg_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    rec.sampleId = state.sampleId;
    rec.ts = new Date();
    return rec;
  }

  function pushChange(rec) {
    state.changes.unshift(rec);
    state.changes = state.changes.slice(0, 12);
    state.activeChangeId = rec.id;
    renderChangePanel();
  }

  function actFlipFlow(rid) {
    const route = currentRoute(rid);
    if (!route || route.tidal) return;
    const beforeSnap = snapshotActive();
    const beforeFlow = route.flow;
    route.flow = -Number(route.flow);
    recomputeModel();
    renderInspector();
    renderMetricGrid();
    updateLiveStatus();
    requestRender();
    const rec = makeChange({
      title: `改变路线方向：${route.name} flow ${beforeFlow} → ${route.flow}`,
      param: 'flow', routeId: rid,
      beforeSnap, afterSnap: snapshotActive(),
      explanation:
        `方向属性 <code>flow=${beforeFlow}</code> 改为 <code>flow=${route.flow}</code>（仍相对存储点序）。` +
        `采用基准变为「${esc(Core.directedRoute(route).basis)}」：每个符号的朝向旋转 180°，` +
        `起绘点改从新的有向起点量起，符号沿复合折线按弧长镜像重排；间距与符号数不变。`,
    });
    pushChange(rec);
    flashIds((state.model[state.mode].symbolsByRoute[rid] || []).map((s) => s.id));
  }

  function actReverseGeometry(rid, alsoFlipFlow) {
    const route = currentRoute(rid);
    if (!route) return;
    const beforeSnap = snapshotActive();
    const beforeTrace = Core.traceToMouth(currentSample(), currentObs(), rid);
    route.points = route.points.slice().reverse().map((p) => [p[0], p[1]]);
    if (alsoFlipFlow) {
      route.flow = -Number(route.flow);
      route.geomAction = 'reverse-points-flip-flow';
    } else {
      route.geomAction = 'reverse-points-keep-flow';
    }
    if (route.nodeIds) route.nodeIds = route.nodeIds.slice().reverse();
    recomputeModel();
    renderInspector();
    renderMetricGrid();
    updateLiveStatus();
    requestRender();
    const afterTrace = state.model.traces[rid];
    const nameOf = (t) => t.mouthName || `死端 ${t.terminalNodeName || t.terminalNodeId}`;
    const rec = makeChange({
      title: alsoFlipFlow
        ? `反转几何点序并同时翻 flow：${route.name}`
        : `反转几何点序但保留 flow=${route.flow}：${route.name}`,
      param: 'geometry', routeId: rid,
      beforeSnap, afterSnap: snapshotActive(),
      explanation: alsoFlipFlow
        ? `几何点序顺序反转，且 flow 同步取反，两者抵消：有向边与操作前一致，符号位置与朝向应逐符重合（页面断言含该情形）。追踪终点 ${esc(nameOf(beforeTrace))} → ${esc(nameOf(afterTrace))}。`
        : `几何点序已反转而 <b>flow 属性保持 ${route.flow}</b>，标箭采用<b>反转后的新点序 × flow=${route.flow}</b>：箭头改沿旧点序的反方向，` +
          `追踪终点由 <b>${esc(nameOf(beforeTrace))}</b> 变为 <b>${esc(nameOf(afterTrace))}</b>。这正是“同一条河几何点序反转但保留流向属性时，标箭必须说明采用哪一方”的情形。`,
    });
    pushChange(rec);
    flashIds((state.model[state.mode].symbolsByRoute[rid] || []).map((s) => s.id));
  }

  function actRestoreRoute(rid) {
    const pristine = PRISTINE[state.sampleId].routes.find((r) => r.id === rid);
    const route = currentRoute(rid);
    if (!pristine || !route) return;
    const beforeSnap = snapshotActive();
    const restored = clone(pristine);
    Object.keys(route).forEach((k) => delete route[k]);
    Object.assign(route, restored);
    recomputeModel();
    renderInspector();
    renderMetricGrid();
    updateLiveStatus();
    requestRender();
    pushChange(makeChange({
      title: `恢复原件几何与属性：${route.name}`,
      param: 'restore', routeId: rid,
      beforeSnap, afterSnap: snapshotActive(),
      explanation: `该路线的点序、flow、独立起绘点已还原为夹具 <code>fixtures/sample-${state.sampleId}.json</code> 中的原始定义，方向符号位置恢复到样例基准。`,
    }));
    flashIds((state.model[state.mode].symbolsByRoute[rid] || []).map((s) => s.id));
  }

  // ------------------------------------------------------------- change panel
  function activeChange() {
    const mine = state.changes.filter((c) => c.sampleId === state.sampleId);
    return mine.find((c) => c.id === state.activeChangeId) || mine[0] || null;
  }

  function pairCell(b, a, digits) {
    const diff = (typeof b === 'number' && typeof a === 'number') && Math.abs(b - a) > Math.pow(10, -digits) * 0.6;
    return `<td${diff ? ' class="arrow-delta"' : ''}>${fmt(b, digits)} → ${fmt(a, digits)}</td>`;
  }

  function changeTableHtml(rec) {
    const rid = rec.routeId ||
      (state.selection && state.selection.routeId) ||
      (state.sampleId === 'tree' ? 'main' : currentSample().routes[0].id);
    const beforeSnap = rec.beforeSnap || rec.before || {};
    const afterSnap = rec.afterSnap || rec.after || {};
    const before = beforeSnap[rid] || [];
    const after = afterSnap[rid] || [];
    if (!before.length && !after.length) return '<p class="empty">该变化没有可对比的符号快照。</p>';
    const n = Math.max(before.length, after.length);
    const rows = [];
    for (let i = 0; i < n; i++) {
      const b = before[i] || {};
      const a = after[i] || {};
      rows.push(`<tr>
        <td>#${i + 1}</td>
        ${pairCell(b.s, a.s, 2)}
        ${pairCell(b.x, a.x, 1)}
        ${pairCell(b.y, a.y, 1)}
        ${pairCell(b.a, a.a, 1)}
      </tr>`);
    }
    return `<div class="change-table-wrap"><table class="change-table">
      <thead><tr><th>符号</th><th>s 前→后</th><th>x 前→后</th><th>y 前→后</th><th>朝向° 前→后</th></tr></thead>
      <tbody>${rows.join('')}</tbody></table></div>
      <div class="change-actions">
        <button class="btn tiny" type="button" data-change-flash="${esc(rid)}">在画布高亮该路变化符号</button>
        <button class="btn tiny" type="button" data-change-route="${esc(rid)}">在溯源面板打开该路</button>
      </div>`;
  }

  function renderChangePanel() {
    const history = $('#changeHistory');
    const body = $('#changeBody');
    const mine = state.changes.filter((c) => c.sampleId === state.sampleId);
    history.innerHTML = mine.map((c) =>
      `<button class="change-chip ${c.id === state.activeChangeId ? 'active' : ''}" data-change-id="${esc(c.id)}" type="button" title="${esc(c.title)}">${esc(c.title)}</button>`
    ).join('');
    const rec = activeChange();
    if (!rec) {
      body.innerHTML = `<p class="empty">修改密度、起绘点、路线方向、几何点序或观测时刻后，这里用方向符号位置的<b>前后数值</b>解释变化来自哪里。</p>`;
      return;
    }
    body.innerHTML = `<div class="change-card">
      <p class="change-title">${esc(rec.title)}</p>
      <p class="change-explain">${rec.explanation}</p>
      ${changeTableHtml(rec)}
    </div>`;
  }

  $('#changePanel').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-change-id]');
    if (chip) { state.activeChangeId = chip.dataset.changeId; renderChangePanel(); return; }
    const flashBtn = e.target.closest('[data-change-flash]');
    if (flashBtn) {
      const rid = flashBtn.dataset.changeFlash;
      flashIds((state.model[state.mode].symbolsByRoute[rid] || []).map((s) => s.id));
      return;
    }
    const routeBtn = e.target.closest('[data-change-route]');
    if (routeBtn) {
      state.selection = { kind: 'route', routeId: routeBtn.dataset.changeRoute };
      renderInspector();
      requestRender();
    }
  });

  // ------------------------------------------------------------- sample switching + top actions
  function switchSample(id) {
    if (!PRISTINE[id] || state.sampleId === id) return;
    state.sampleId = id;
    state.selection = null;
    state.hover = null;
    state.flashIds = null;
    state.activeChangeId = null;
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.sample === id));
    const toast = $('#guideToast');
    if (toast) toast.classList.add('hidden');
    $('#sampleBadge').textContent = `当前：${PRISTINE[id].name} · 可编辑副本`;
    syncDensityUI(currentSpacing());
    syncPhaseButtons();
    resizeCanvas();
    state.view = AC.fitView(currentSample(), cssW, cssH);
    recomputeModel();
    renderObsPanel();
    renderMetricGrid();
    renderInspector();
    renderChangePanel();
    updateLiveStatus();
    requestRender();
  }

  $$('.tab').forEach((t) => t.addEventListener('click', () => switchSample(t.dataset.sample)));

  $('#btnFit').addEventListener('click', () => {
    state.view = AC.fitView(currentSample(), cssW, cssH);
    requestRender();
  });

  $('#btnResetCopy').addEventListener('click', () => {
    if (!window.confirm(`重置「${currentSample().name}」的可编辑副本？当前未提交的修改将还原为 fixtures 原件。`)) return;
    state.copies[state.sampleId] = clone(PRISTINE[state.sampleId]);
    state.spacing[state.sampleId] = PRISTINE[state.sampleId].placement.spacing;
    state.committedSpacing[state.sampleId] = PRISTINE[state.sampleId].placement.spacing;
    state.obs[state.sampleId] = state.sampleId === 'tree' ? 'ebb' : null;
    state.changes = state.changes.filter((c) => c.sampleId !== state.sampleId);
    state.activeChangeId = null;
    state.selection = null;
    syncDensityUI(currentSpacing());
    renderObsPanel();
    recomputeModel();
    renderMetricGrid();
    renderInspector();
    renderChangePanel();
    updateLiveStatus();
    requestRender();
  });

  $('#guideClose').addEventListener('click', () => $('#guideToast').classList.add('hidden'));

  // ------------------------------------------------------------- assertions panel
  function liveInvariantCheck() {
    const s = currentSample();
    const net = state.model;
    let total = 0;
    let worst = 0;
    for (const route of s.routes) {
      const syms = net[state.mode].symbolsByRoute[route.id] || [];
      total += syms.length;
      const dpath = Core.directedRoute(route, currentObs());
      const { segLens } = Core.pathMetrics(dpath.points);
      for (const sm of syms) {
        const loc = Core.pointAtDistance(dpath.points, segLens, sm.s);
        worst = Math.max(worst, Math.abs(loc.tx - sm.tx), Math.abs(loc.ty - sm.ty));
      }
    }
    return {
      ok: worst < 1e-9 && total > 0,
      detail: `当前副本/${MODE_LABEL[state.mode]}/间距 ${currentSpacing()}：${total} 个符号，切向最大误差 ${worst.toExponential(1)}`,
    };
  }

  function renderChecks(result) {
    state.checks = result;
    const summary = $('#checkSummary');
    summary.className = 'check-summary ' + (result.allPassed ? 'pass' : 'fail');
    summary.textContent = result.allPassed
      ? `断言通过 ${result.passed}/${result.total}：JS 核心与 Python 独立参照逐符一致`
      : `存在失败 ${result.passed}/${result.total}，请查看下方红色项`;
    $('#checkList').innerHTML = result.checks.map((c) => `
      <li class="check-item ${c.ok ? 'pass' : 'fail'}">
        <span class="mark">${c.ok ? 'PASS' : 'FAIL'}</span>
        <span><span class="check-name">${esc(c.name)}</span>${c.detail ? `<span class="check-detail">${esc(c.detail)}</span>` : ''}</span>
      </li>`).join('');
  }

  function runChecks() {
    const suite = Core.runAssertionSuite(PRISTINE, GOLDEN);
    const domCount = document.querySelectorAll('[data-role="legend-direction-symbol"]').length;
    const live = liveInvariantCheck();
    const extra = [
      {
        name: '页面图例只保留 1 个方向符号（DOM 核查）',
        ok: domCount === 1,
        detail: `[data-role="legend-direction-symbol"] 实际 ${domCount} 个；索引线示意箭头在画布上单独绘制且不计入`,
      },
      {
        name: 'Python 独立参照数据包已加载',
        ok: !!GOLDEN && Array.isArray(GOLDEN.cases) && GOLDEN.cases.length === 8,
        detail: GOLDEN ? `${GOLDEN.generator}；${GOLDEN.cases.length} 个 case（3 样例 × 观测 × 2 模式）` : '缺少 golden.generated.js',
      },
      { name: '当前可编辑副本实时不变量', ok: live.ok, detail: live.detail },
    ];
    const checks = suite.checks.concat(extra);
    renderChecks({
      total: checks.length,
      passed: checks.filter((c) => c.ok).length,
      checks,
      allPassed: checks.every((c) => c.ok),
    });
  }

  function updateLiveStatus() {
    try {
      const live = liveInvariantCheck();
      $('#liveStatus').textContent = (live.ok ? '● 实时核查通过：' : '● 实时核查异常：') + live.detail;
      $('#liveStatus').style.color = live.ok ? 'var(--teal)' : 'var(--red)';
    } catch (err) {
      $('#liveStatus').textContent = '实时核查出错：' + err.message;
    }
  }

  function scrollToChecks() {
    $('.checks-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  $('#btnRunChecks').addEventListener('click', () => { runChecks(); scrollToChecks(); });
  $('#btnRunChecks2').addEventListener('click', () => { runChecks(); });

  // re-run the live invariant line when edits happen (called above); refresh checks
  // panel's last extra live check is refreshed on demand via the button.

  // ------------------------------------------------------------- boot
  resizeCanvas();
  state.view = AC.fitView(currentSample(), cssW, cssH);
  recomputeModel();
  syncDensityUI(currentSpacing());
  syncPhaseButtons();
  renderObsPanel();
  renderMetricGrid();
  renderInspector();
  renderChangePanel();
  updateLiveStatus();
  runChecks();
  requestRender();
})();
