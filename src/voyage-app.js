/*!
 * 河运邮戳的航程推演 · 制图画布应用（经典脚本，file:// 直接打开 index.html 即可运行）。
 * 计算来自 src/voyage-core.js；渲染/命中/拖拽来自 src/voyage-canvas.js；
 * 情景与 Python 航程 golden 来自 scripts/gen-samples.js 生成的数据包。
 *
 * 主应用（app.js）在切到航程选项卡时调用 VoyageApp.activate()/deactivate()。
 * 所有编辑都作用于可编辑副本；fixtures 原件永不被改写，原件快照随变化记录留存，
 * 制图编辑可从「原件留存」面板逐条复验并恢复。
 */
(function () {
  'use strict';

  const Core = window.VoyageCore;
  const VC = window.VoyageCanvas;
  const PRISTINE = window.VOYAGE_SAMPLES || {};
  const GOLDEN = window.VOYAGE_GOLDEN || null;

  if (!Core || !VC || !PRISTINE.countertide) {
    window.VoyageApp = {
      available: false,
      activate() {}, deactivate() {}, isActive() { return false; },
    };
    return;
  }

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const r2 = (v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const SCENARIO_ORDER = ['countertide', 'shortline'];

  const state = {
    active: false,
    scenarioId: 'countertide',
    copies: Object.fromEntries(SCENARIO_ORDER.map((id) => [id, clone(PRISTINE[id])])),
    strategyId: 'downstream-first',
    providerId: null,
    selection: null,
    hover: null,
    dragNodeId: null,
    changes: {},
    activeChangeId: {},
    view: null,
    run: null,
    allRuns: null,
  };
  SCENARIO_ORDER.forEach((id) => {
    state.providerId = state.providerId || Core.providerIds(PRISTINE[id])[0];
    state.changes[id] = [];
    state.activeChangeId[id] = null;
  });

  let canvas, ctx, wrap, cssW = 800, cssH = 600, dpr = 1, rafId = null;
  const drag = { active: false, moved: false, x: 0, y: 0, startX: 0, startY: 0, from: null };

  function sample() { return state.copies[state.scenarioId]; }
  function pristine() { return PRISTINE[state.scenarioId]; }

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

  function recompute() {
    state.allRuns = Core.runAll(sample(), { providerId: state.providerId });
    state.run = Core.runStrategy(sample(), state.strategyId, state.providerId);
  }

  function render(now) {
    if (!state.run || !state.view) return;
    VC.renderScene(ctx, {
      dpr, cssW, cssH,
      sample: sample(),
      view: state.view,
      run: state.run,
      providerId: state.providerId,
      selection: state.selection,
      hover: state.hover,
      dragNodeId: state.dragNodeId,
      time: now || performance.now(),
      background: '#eef2ec',
    });
  }

  function requestRender() {
    if (rafId != null) return;
    rafId = requestAnimationFrame((t) => { rafId = null; render(t); });
  }

  // ------------------------------------------------------------- receipts panel
  function statusBadge(receipt) {
    const st = VC.receiptStatus(receipt);
    const text = { delivered: '按时交邮', late: '迟件', grounded: '搁浅', idle: '待配' }[st];
    return `<span class="v-status v-${st}">${text}</span>`;
  }

  function renderReceipts() {
    const body = $('#voyageReceipts');
    if (!body) return;
    const s = sample();
    const rows = state.run.receipts.map((rc) => {
      const bag = s.bags.find((b) => b.id === rc.bagId);
      const gate = Core.gateById(s, bag.gateId);
      return `<div class="v-receipt v-${VC.receiptStatus(rc)}" data-v-bag="${esc(rc.bagId)}">
        <div class="v-receipt-head">
          <b>${esc(rc.bagName)}</b>
          ${statusBadge(rc)}
        </div>
        <dl class="kv">
          <dt>配船</dt><dd>${esc(rc.boatName)}（${rc.boatClass === 'fast' ? '快船' : '常规船'} ${rc.boatSpeed}）</dd>
          <dt>水流/航速</dt><dd>水流 ${rc.current >= 0 ? '+' : ''}${rc.current}；有效航速 <b>${rc.effectiveSpeed}</b>（阈值 ${rc.groundedBelow}）</dd>
          <dt>航程</dt><dd>${r2(rc.length)} 航程单位</dd>
          <dt>截邮时刻</dt><dd>${gate.name} · ${gate.cutoffTide} 潮截止 ${rc.deadline}</dd>
          <dt>到点时刻</dt><dd>${rc.arrivalHours == null ? '—（搁浅无到点）' : r2(rc.arrivalHours)}</dd>
        </dl>
        <p class="v-reason">${esc(rc.reason)}</p>
      </div>`;
    }).join('');
    const m = state.run.summary;
    $('#voyageSummary').innerHTML =
      `<span class="v-chip ok">按时 ${m.deliveredCount}/${m.bagCount}</span>` +
      `<span class="v-chip ${m.lateCount ? 'bad' : ''}">迟件 ${m.lateCount}</span>` +
      `<span class="v-chip ${m.groundedCount ? 'warn' : ''}">搁浅 ${m.groundedCount}</span>` +
      `<span class="v-chip">准时率 ${(m.onTimeRate * 100).toFixed(0)}%</span>`;
    body.innerHTML = rows;
  }

  function renderCompare() {
    const body = $('#voyageCompare');
    if (!body) return;
    const lines = state.allRuns.runs.map((r) => {
      const active = r.strategyId === state.strategyId && r.providerId === state.providerId;
      return `<div class="v-compare-row ${active ? 'active' : ''}">
        <span class="v-compare-name">${esc(r.strategyName)} · ${esc(providerName(r.providerId))}</span>
        <span>按时 <b>${r.summary.deliveredCount}</b></span>
        <span class="${r.summary.lateCount ? 'hot' : ''}">迟 ${r.summary.lateCount}</span>
        <span class="${r.summary.groundedCount ? 'hot' : ''}">搁 ${r.summary.groundedCount}</span>
      </div>`;
    }).join('');
    body.innerHTML = lines +
      `<p class="hint">两来源提供者水流差：${state.allRuns.providerDiffs.length
        ? Math.max(...state.allRuns.providerDiffs.map((d) => d.absDiff)).toExponential(0)
        : '0'}（应为 0，可互换）</p>`;
  }

  function providerName(pid) {
    const p = sample().currentProviders.find((x) => x.id === pid);
    return p ? p.name : pid;
  }

  // ------------------------------------------------------------- inspector
  function renderInspector() {
    const body = $('#voyageInspector');
    const tag = $('#voyageSelTag');
    const sel = state.selection;
    if (!sel) {
      tag.textContent = '未选择';
      body.innerHTML = '<p class="empty">点击<b>邮埠/截邮闸节点</b>可在画布上拖拽改坐标（修改进入可编辑副本并留存原件）；点击<b>水路</b>查看该邮袋的航程与回条。</p>';
      return;
    }
    const s = sample();
    if (sel.kind === 'node') {
      const n = s.nodes.find((x) => x.id === sel.nodeId);
      const orig = pristine().nodes.find((x) => x.id === sel.nodeId);
      tag.textContent = n.role === 'gate' ? '截邮闸 · 可拖拽' : '邮埠 · 可拖拽';
      const moved = Math.hypot(n.x - orig.x, n.y - orig.y) > 1e-9;
      body.innerHTML = `
        <div class="insp-section">
          <p class="insp-title">${esc(n.label)}（${esc(n.id)}）</p>
          <dl class="kv">
            <dt>角色</dt><dd>${n.role === 'gate' ? '截邮闸（收件截止潮）' : '邮埠（邮袋起点）'}</dd>
            <dt>当前坐标</dt><dd class="mono">x = ${r2(n.x)}，y = ${r2(n.y)}</dd>
            <dt>原件坐标</dt><dd class="mono">x = ${orig.x}，y = ${orig.y}（fixtures 原件未改）</dd>
          </dl>
          <div class="basis-box ${moved ? 'warn' : ''}">${moved
            ? `已偏离原件 ${r2(Math.hypot(n.x - orig.x, n.y - orig.y))} 图面单位；相关水路航程与回条已重算，变化已留存可复验。`
            : '与 fixtures 原件一致；可直接在画布上拖拽本节点。'}</div>
          <div class="btn-row">
            <button class="btn tiny" type="button" data-v-act="nudge-left">左移 10</button>
            <button class="btn tiny" type="button" data-v-act="nudge-right">右移 10</button>
            <button class="btn tiny" type="button" data-v-act="nudge-up">上移 10</button>
            <button class="btn tiny" type="button" data-v-act="nudge-down">下移 10</button>
            <button class="btn tiny danger-soft" type="button" data-v-act="restore-node">恢复该节点原件坐标</button>
          </div>
        </div>`;
      return;
    }
    if (sel.kind === 'route') {
      const route = s.routes.find((r) => r.id === sel.routeId);
      const bag = s.bags.find((b) => b.routeId === route.id);
      const rc = state.run.receipts.find((x) => x.bagId === bag.id);
      const len = Core.routeVoyageLength(s, route);
      tag.textContent = '水路 · 邮袋';
      body.innerHTML = `
        <div class="insp-section">
          <p class="insp-title">${esc(route.name)}</p>
          <dl class="kv">
            <dt>邮袋</dt><dd>${esc(bag.name)}${bag.urgent ? ' · <b>急件</b>' : ''}${bag.overnightAllowed ? '' : ' · <b>不过夜</b>'}</dd>
            <dt>航程长度</dt><dd>${r2(len)} 航程单位（折线世界长 / ${Core.getVoyageCfg(s).distanceScale}）</dd>
            <dt>当前水流</dt><dd>${rc.current}（来源：${esc(providerName(state.providerId))}）</dd>
            <dt>配船</dt><dd>${esc(rc.boatName)}，有效航速 ${rc.effectiveSpeed}</dd>
            <dt>到点/截止</dt><dd>${rc.arrivalHours == null ? '搁浅' : r2(rc.arrivalHours)} / ${rc.deadline}</dd>
          </dl>
          <div class="basis-box ${rc.late || rc.grounded ? 'warn' : ''}">${esc(rc.reason)}</div>
        </div>`;
      return;
    }
    state.selection = null;
    renderInspector();
  }

  // ------------------------------------------------------------- changes / archive
  function snapshotRun() {
    return state.run.receipts.map((r) => ({
      bagId: r.bagId, boatId: r.boatId,
      arrivalHours: r.arrivalHours, effectiveSpeed: r.effectiveSpeed,
      late: r.late, grounded: r.grounded, delivered: r.delivered,
    }));
  }

  function recordChange(rec) {
    rec.id = 'vchg_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    rec.scenarioId = state.scenarioId;
    rec.ts = new Date();
    state.changes[state.scenarioId].unshift(rec);
    state.changes[state.scenarioId] = state.changes[state.scenarioId].slice(0, 12);
    state.activeChangeId[state.scenarioId] = rec.id;
    renderChangePanel();
  }

  function nodeSnapshot() {
    return Object.fromEntries(sample().nodes.map((n) => [n.id, { x: r2(n.x), y: r2(n.y) }]));
  }

  function moveNode(nodeId, nx, ny, title) {
    const s = sample();
    const node = s.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    const beforeNode = nodeSnapshot();
    const beforeRun = snapshotRun();
    const orig = pristine().nodes.find((n) => n.id === nodeId);
    const oldX = node.x, oldY = node.y;
    node.x = Math.round(nx * 10) / 10;
    node.y = Math.round(ny * 10) / 10;
    syncRoutePoints(nodeId);
    recompute();
    const afterNode = nodeSnapshot();
    const afterRun = snapshotRun();
    recordChange({
      title: title || `修改节点坐标：${node.label}（${nodeId}）`,
      param: 'node-coordinate', nodeId,
      beforeNode, afterNode,
      originalNode: { x: orig.x, y: orig.y },
      beforeRun, afterRun,
      explanation:
        `把「${esc(node.label)}」坐标 (${r2(oldX)}, ${r2(oldY)}) 改为 (${r2(node.x)}, ${r2(node.y)})。` +
        `相连水路的折线端点同步更新，航程长度变化后各邮袋到点时刻与迟件/搁浅结论已重算；` +
        `<b>fixtures 原件保持 (${orig.x}, ${orig.y}) 未改写</b>，可从本记录与原件留存面板复验。`,
    });
    renderAll();
  }

  /** 节点坐标变化后，把引用该节点的路线折点同步到新坐标。 */
  function syncRoutePoints(nodeId) {
    const s = sample();
    const node = s.nodes.find((n) => n.id === nodeId);
    for (const route of s.routes) {
      if (!route.nodeIds) continue;
      route.nodeIds.forEach((nid, i) => {
        if (nid === nodeId) route.points[i] = [node.x, node.y];
      });
    }
  }

  function renderChangePanel() {
    const history = $('#voyageHistory');
    const body = $('#voyageChangeBody');
    const mine = state.changes[state.scenarioId];
    history.innerHTML = mine.map((c) =>
      `<button class="change-chip ${c.id === state.activeChangeId[state.scenarioId] ? 'active' : ''}" data-v-change="${esc(c.id)}" type="button" title="${esc(c.title)}">${esc(c.title)}</button>`
    ).join('') || '<span class="hint">本情景还没有坐标修改。</span>';
    const rec = mine.find((c) => c.id === state.activeChangeId[state.scenarioId]) || mine[0];
    if (!rec) {
      body.innerHTML = '<p class="empty">拖拽邮埠/截邮闸改坐标后，这里留存<b>原件坐标、修改前后坐标与回条前后数值</b>，供制图编辑复验成件变化来自哪里。</p>';
      return;
    }
    const rows = rec.afterRun.map((a, i) => {
      const b = rec.beforeRun[i] || {};
      const cls = (b.late !== a.late || b.grounded !== a.grounded || b.delivered !== a.delivered) ? ' class="arrow-delta"' : '';
      return `<tr>
        <td>${esc(a.bagId)}</td>
        <td>${b.arrivalHours == null ? '—' : r2(b.arrivalHours)} → ${a.arrivalHours == null ? '—' : r2(a.arrivalHours)}</td>
        <td${cls}>${statusWord(b)} → ${statusWord(a)}</td>
      </tr>`;
    }).join('');
    body.innerHTML = `<div class="change-card">
      <p class="change-title">${esc(rec.title)}</p>
      <p class="change-explain">${rec.explanation}</p>
      <div class="change-table-wrap"><table class="change-table">
        <thead><tr><th>邮袋</th><th>到点时刻 前→后</th><th>结论 前→后</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <div class="change-actions">
        <button class="btn tiny" type="button" data-v-act="restore-node" data-v-node="${esc(rec.nodeId)}">恢复该节点到原件坐标</button>
      </div>
    </div>`;
  }

  function statusWord(r) {
    if (r.grounded) return '搁浅';
    if (r.late) return '迟件';
    if (r.delivered) return '按时';
    return '—';
  }

  // ------------------------------------------------------------- pointer
  function eventPos(e) {
    const rect = canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  function onPointerDown(e) {
    const [x, y] = eventPos(e);
    drag.active = true; drag.moved = false;
    drag.x = x; drag.y = y; drag.startX = x; drag.startY = y;
    const hit = VC.hitTest({ sample: sample(), view: state.view }, x, y);
    drag.from = hit;
    if (hit && hit.kind === 'node') {
      state.dragNodeId = hit.nodeId;
      state.selection = hit;
      renderInspector();
    }
    canvas.setPointerCapture(e.pointerId);
  }

  function onPointerMove(e) {
    const [x, y] = eventPos(e);
    const [wx, wy] = VC.screenToWorld(state.view, x, y);
    const cursor = $('#voyageCursor');
    if (cursor) cursor.textContent = `图面坐标 ${Math.round(wx)}, ${Math.round(wy)}`;

    if (drag.active) {
      const dx = x - drag.x, dy = y - drag.y;
      if (Math.hypot(x - drag.startX, y - drag.startY) > 5) drag.moved = true;
      if (drag.moved && state.dragNodeId) {
        const node = sample().nodes.find((n) => n.id === state.dragNodeId);
        const [wxD, wyD] = VC.screenToWorld(state.view, drag.x, drag.y);
        node.x = Math.round((node.x + (wx - wxD)) * 10) / 10;
        node.y = Math.round((node.y + (wy - wyD)) * 10) / 10;
        drag.x = x; drag.y = y;
        syncRoutePoints(state.dragNodeId);
        recompute();
        renderReceipts();
        renderCompare();
        renderInspector();
        requestRender();
        return;
      }
      if (drag.moved) {
        state.view.ox += dx; state.view.oy += dy;
        drag.x = x; drag.y = y;
        requestRender();
      }
      return;
    }
    const hit = VC.hitTest({ sample: sample(), view: state.view }, x, y);
    state.hover = hit;
    canvas.classList.toggle('hovering', !!hit);
    requestRender();
  }

  function onPointerUp(e) {
    const wasDrag = drag.moved;
    const [x, y] = eventPos(e);
    if (wasDrag && state.dragNodeId) {
      moveNode(state.dragNodeId,
        sample().nodes.find((n) => n.id === state.dragNodeId).x,
        sample().nodes.find((n) => n.id === state.dragNodeId).y);
    } else if (!wasDrag) {
      const hit = VC.hitTest({ sample: sample(), view: state.view }, x, y);
      state.selection = hit;
      renderInspector();
      requestRender();
    }
    drag.active = false;
    state.dragNodeId = null;
    canvas.classList.remove('dragging');
  }

  function onWheel(e) {
    e.preventDefault();
    const [x, y] = eventPos(e);
    const [wx, wy] = VC.screenToWorld(state.view, x, y);
    const factor = Math.exp(-e.deltaY * 0.0012);
    state.view.scale = Math.max(0.25, Math.min(9, state.view.scale * factor));
    state.view.ox = x - wx * state.view.scale;
    state.view.oy = y - wy * state.view.scale;
    requestRender();
  }

  // ------------------------------------------------------------- controls
  function syncControls() {
    $$('#voyageScenarioSeg .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.vScenario === state.scenarioId));
    $$('#voyageStrategySeg .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.vStrategy === state.strategyId));
    $$('#voyageProviderSeg .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.vProvider === state.providerId));
    $('#voyageScenarioName').textContent = pristine().name;
  }

  function renderAll() {
    syncControls();
    renderReceipts();
    renderCompare();
    renderInspector();
    renderChangePanel();
    updateChecks();
    requestRender();
  }

  function switchScenario(id) {
    if (!PRISTINE[id] || state.scenarioId === id) return;
    state.scenarioId = id;
    state.selection = null;
    state.hover = null;
    state.dragNodeId = null;
    if (!Core.providerIds(sample()).includes(state.providerId)) {
      state.providerId = Core.providerIds(sample())[0];
    }
    resizeCanvas();
    state.view = VC.fitView(sample(), cssW, cssH);
    recompute();
    renderAll();
  }

  function resetCopy() {
    if (!window.confirm(`重置「${pristine().name}」的可编辑副本？坐标修改将还原为 fixtures 原件。`)) return;
    state.copies[state.scenarioId] = clone(pristine());
    state.changes[state.scenarioId] = [];
    state.activeChangeId[state.scenarioId] = null;
    state.selection = null;
    recompute();
    renderAll();
  }

  function updateChecks() {
    const box = $('#voyageChecks');
    if (!box) return;
    const result = Core.runAssertionSuite(PRISTINE);
    const goldenOk = !!GOLDEN && Array.isArray(GOLDEN.scenarios) && GOLDEN.scenarios.length === 2;
    const providerOk = Core.providersEquivalent(sample());
    const edited = state.changes[state.scenarioId].length > 0;
    const items = [
      [result.allPassed, `航程内置断言 ${result.passed}/${result.total}`],
      [goldenOk, 'Python 航程 golden 已加载（2 情景 × 2 策略 × 2 提供者）'],
      [providerOk, `当前副本两来源提供者水流一致（可互换）`],
      [true, edited ? `本副本已留存 ${state.changes[state.scenarioId].length} 条坐标变化原件记录` : '本副本尚未修改，与 fixtures 原件一致'],
    ];
    box.innerHTML = items.map(([ok, text]) =>
      `<div class="check-item ${ok ? 'pass' : 'fail'}"><span class="mark">${ok ? 'PASS' : 'FAIL'}</span><span><span class="check-name">${esc(text)}</span></span></div>`
    ).join('');
  }

  // ------------------------------------------------------------- DOM wiring
  function ensureDom() {
    if ($('#voyageScenarioSeg')) return;
    // 航程选项卡（接进主路径的工具栏）
    const tabs = $('.tabs');
    if (tabs && !$('[data-voyage-tab]')) {
      const btn = document.createElement('button');
      btn.className = 'tab';
      btn.type = 'button';
      btn.setAttribute('data-voyage-tab', 'voyage');
      btn.innerHTML = '④ 河运邮戳航程<small>两种配船 · 回条核对</small>';
      tabs.appendChild(btn);
      btn.addEventListener('click', () => window.VoyageApp.activate());
    }

    // 侧边航程面板
    const sidebar = $('.sidebar');
    const panel = document.createElement('div');
    panel.className = 'voyage-panels';
    panel.id = 'voyagePanels';
    panel.hidden = true;
    panel.innerHTML = `
      <section class="panel" id="panelVoyageScenario">
        <h2>河运邮戳的航程推演 <span class="tag" id="voyageScenarioName"></span></h2>
        <p class="insp-title">情景（不同河汊的收件截止潮）</p>
        <div class="seg" id="voyageScenarioSeg">
          <button class="seg-btn" type="button" data-v-scenario="countertide">邮线逆潮<small style="display:block;font-weight:500;color:inherit;opacity:.7">救急件 vs 顺流失约</small></button>
          <button class="seg-btn" type="button" data-v-scenario="shortline">短线误过截邮<small style="display:block;font-weight:500;color:inherit;opacity:.7">早截邮潮</small></button>
        </div>
        <p class="insp-title" style="margin-top:10px">配船策略</p>
        <div class="seg" id="voyageStrategySeg">
          <button class="seg-btn" type="button" data-v-strategy="downstream-first">顺流优先</button>
          <button class="seg-btn" type="button" data-v-strategy="fast-rescue">快船救逆</button>
        </div>
        <p class="insp-title" style="margin-top:10px">水流来源提供者（可互换）</p>
        <div class="seg" id="voyageProviderSeg"></div>
        <p class="hint">同向水流不等于可按时交邮：有效航速 = 船速 + 带符号水流；低于浅沟阈值判搁浅，到点晚于截邮时刻判迟件。</p>
      </section>

      <section class="panel">
        <h2>实投回条 <span class="tag" id="voyageSelTag">未选择</span></h2>
        <div class="v-summary" id="voyageSummary"></div>
        <div class="v-receipt-list" id="voyageReceipts"></div>
      </section>

      <section class="panel">
        <h2>两策略 × 两提供者对照</h2>
        <div class="v-compare" id="voyageCompare"></div>
      </section>

      <section class="panel" id="voyageInspectorPanel">
        <h2>点选/拖拽溯源</h2>
        <div id="voyageInspector"></div>
      </section>

      <section class="panel" id="voyageChangePanel">
        <h2>原件留存 · 成件变化复验</h2>
        <div class="change-history" id="voyageHistory"></div>
        <div id="voyageChangeBody"></div>
      </section>

      <section class="panel checks-panel">
        <h2>航程独立断言</h2>
        <div class="check-list" id="voyageChecks"></div>
      </section>`;
    sidebar.appendChild(panel);

    // 画布浮层与提示切换
    const floatDensity = $('#floatDensity');
    if (floatDensity) floatDensity.setAttribute('data-arrow-only', '');
    const hud = $('.canvas-toolbar .hud');
    if (hud && !$('#voyageCursor')) {
      const chip = document.createElement('span');
      chip.className = 'hud-chip';
      chip.id = 'voyageCursor';
      chip.hidden = true;
      chip.textContent = '图面坐标 —';
      hud.appendChild(chip);
    }
    const hint = $('.canvas-hint');
    if (hint) hint.setAttribute('data-arrow-only', '');
  }

  function buildProviderSeg() {
    const seg = $('#voyageProviderSeg');
    seg.innerHTML = sample().currentProviders.map((p) =>
      `<button class="seg-btn" type="button" data-v-provider="${esc(p.id)}" title="${esc(p.note)}">${esc(p.name)}</button>`
    ).join('');
  }

  function wireEvents() {
    document.addEventListener('click', (e) => {
      if (!state.active) return;
      const sc = e.target.closest('[data-v-scenario]');
      if (sc) { switchScenario(sc.dataset.vScenario); return; }
      const st = e.target.closest('[data-v-strategy]');
      if (st) {
        state.strategyId = st.dataset.vStrategy;
        recompute(); renderAll(); return;
      }
      const pv = e.target.closest('[data-v-provider]');
      if (pv) {
        state.providerId = pv.dataset.vProvider;
        recompute(); renderAll(); return;
      }
      const chg = e.target.closest('[data-v-change]');
      if (chg) {
        state.activeChangeId[state.scenarioId] = chg.dataset.vChange;
        renderChangePanel(); return;
      }
      const act = e.target.closest('[data-v-act]');
      if (act) {
        const sel = state.selection;
        const nodeId = act.dataset.vNode || (sel && sel.kind === 'node' ? sel.nodeId : null);
        const node = nodeId && sample().nodes.find((n) => n.id === nodeId);
        if (!node) return;
        const delta = {
          'nudge-left': [-10, 0], 'nudge-right': [10, 0],
          'nudge-up': [0, -10], 'nudge-down': [0, 10],
        }[act.dataset.vAct];
        if (delta) moveNode(nodeId, node.x + delta[0], node.y + delta[1]);
        if (act.dataset.vAct === 'restore-node') restoreNode(nodeId);
        return;
      }
      const receipt = e.target.closest('[data-v-bag]');
      if (receipt) {
        const bag = sample().bags.find((b) => b.id === receipt.dataset.vBag);
        state.selection = { kind: 'route', routeId: bag.routeId, bagId: bag.id };
        renderInspector(); requestRender();
      }
    });

    $('#btnResetCopy').addEventListener('click', () => { if (state.active) resetCopy(); });
    $('#btnFit').addEventListener('click', () => {
      if (state.active) { state.view = VC.fitView(sample(), cssW, cssH); requestRender(); }
    });
  }

  function restoreNode(nodeId) {
    const orig = pristine().nodes.find((n) => n.id === nodeId);
    const node = sample().nodes.find((n) => n.id === nodeId);
    if (!orig || !node) return;
    moveNode(nodeId, orig.x, orig.y, `恢复原件坐标：${node.label}（${nodeId}）`);
  }

  // ------------------------------------------------------------- lifecycle
  function activate() {
    ensureDom();
    state.active = true;
    canvas = $('#mapCanvas');
    wrap = $('#canvasWrap');
    ctx = canvas.getContext('2d');
    buildProviderSeg();
    // 隐藏箭列专用 UI，露出航程 UI
    $$('.sidebar > .panel').forEach((p) => { p.dataset.arrowPanel = ''; p.hidden = true; });
    $('#voyagePanels').hidden = false;
    $$('[data-arrow-only]').forEach((el) => { el.hidden = true; });
    const vc = $('#voyageCursor');
    if (vc) vc.hidden = false;
    $$('.tab').forEach((t) => t.classList.toggle('active', t.hasAttribute('data-voyage-tab')));
    $('#sampleBadge').textContent = `当前：${pristine().name} · 航程可编辑副本`;

    if (!canvas.dataset.voyageWired) {
      canvas.addEventListener('pointerdown', onPointerDown);
      canvas.addEventListener('pointermove', onPointerMove);
      canvas.addEventListener('pointerup', onPointerUp);
      canvas.addEventListener('pointercancel', () => { drag.active = false; state.dragNodeId = null; });
      canvas.addEventListener('wheel', onWheel, { passive: false });
      new ResizeObserver(() => { if (state.active) { resizeCanvas(); requestRender(); } }).observe(wrap);
      canvas.dataset.voyageWired = '1';
    }
    resizeCanvas();
    state.view = VC.fitView(sample(), cssW, cssH);
    recompute();
    renderAll();
  }

  function deactivate() {
    state.active = false;
    state.dragNodeId = null;
    const vp = $('#voyagePanels');
    if (vp) vp.hidden = true;
    $$('.sidebar > .panel').forEach((p) => { if (p.hasAttribute('data-arrow-panel')) p.hidden = false; });
    $$('[data-arrow-only]').forEach((el) => { el.hidden = false; });
    const vc = $('#voyageCursor');
    if (vc) vc.hidden = true;
  }

  function isActive() { return state.active; }

  // 让箭列主应用切回自己的选项卡时关闭航程模式
  document.addEventListener('click', (e) => {
    const tab = e.target.closest('.tab:not([data-voyage-tab])');
    if (tab && state.active) deactivate();
  });

  ensureDom();
  wireEvents();

  window.VoyageApp = { available: true, activate, deactivate, isActive, _state: state };
})();
