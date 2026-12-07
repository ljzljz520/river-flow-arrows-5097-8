/*!
 * 河运邮戳航程推演 —— 制图画布渲染与命中（零依赖，UMD）。
 * 只负责把 VoyageCore 算出的配船回条画到 Canvas 2D，并把屏幕坐标反算为命中对象；
 * 节点（邮埠/截邮闸）支持拖拽改坐标，路由数据与核心计算仍归 voyage-core.js。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./voyage-core.js'));
  } else {
    root.VoyageCanvas = factory(root.VoyageCore);
  }
})(typeof self !== 'undefined' ? self : globalThis, function (Core) {
  'use strict';

  function createView() {
    return { scale: 1, ox: 0, oy: 0 };
  }

  function worldToScreen(view, x, y) {
    return [x * view.scale + view.ox, y * view.scale + view.oy];
  }

  function screenToWorld(view, sx, sy) {
    return [(sx - view.ox) / view.scale, (sy - view.oy) / view.scale];
  }

  function distanceToSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function distanceToPolyline(px, py, points) {
    let min = Infinity;
    for (let i = 0; i < points.length - 1; i++) {
      min = Math.min(min, distanceToSegment(px, py,
        points[i][0], points[i][1], points[i + 1][0], points[i + 1][1]));
    }
    return min;
  }

  function fitView(sample, cssW, cssH, padding) {
    const pad = padding == null ? 64 : padding;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const eat = (p, r) => {
      const rr = r || 0;
      minX = Math.min(minX, p[0] - rr); maxX = Math.max(maxX, p[0] + rr);
      minY = Math.min(minY, p[1] - rr); maxY = Math.max(maxY, p[1] + rr);
    };
    for (const r of sample.routes || []) for (const p of r.points) eat(p, 30);
    for (const n of sample.nodes || []) eat([n.x, n.y], n.role === 'gate' ? 46 : 30);
    if (!isFinite(minX)) {
      const w = (sample.world && sample.world.width) || 1000;
      const h = (sample.world && sample.world.height) || 700;
      minX = 0; minY = 0; maxX = w; maxY = h;
    }
    const bw = Math.max(1, maxX - minX);
    const bh = Math.max(1, maxY - minY);
    const scale = Math.min((cssW - pad * 2) / bw, (cssH - pad * 2) / bh);
    const view = createView();
    view.scale = scale;
    view.ox = cssW / 2 - ((minX + maxX) / 2) * scale;
    view.oy = cssH / 2 - ((minY + maxY) / 2) * scale;
    return view;
  }

  const STATUS_COLOR = {
    delivered: '#15803d',
    late: '#dc2626',
    grounded: '#b45309',
    idle: '#64748b',
  };

  function receiptStatus(receipt) {
    if (!receipt) return 'idle';
    if (receipt.grounded) return 'grounded';
    if (receipt.late) return 'late';
    if (receipt.delivered) return 'delivered';
    return 'idle';
  }

  function withHaloText(ctx, text, x, y, font, color, align) {
    ctx.save();
    ctx.font = font;
    ctx.textAlign = align || 'left';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'rgba(255,255,255,0.92)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  function drawPill(ctx, text, x, y, color, align) {
    ctx.save();
    ctx.font = '600 11.5px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';
    const w = ctx.measureText(text).width + 12;
    const h = 20;
    let rx = x;
    if (align === 'center') rx = x - w / 2;
    else if (align === 'right') rx = x - w;
    const ry = y - h / 2;
    ctx.fillStyle = 'rgba(255,255,255,0.86)';
    ctx.strokeStyle = 'rgba(15,23,42,0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(rx, ry, w, h, 6) : ctx.rect(rx, ry, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = color || '#334155';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, rx + 6, y + 0.5);
    ctx.restore();
  }

  function drawCurrentArrow(ctx, x, y, angleRad, color) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angleRad);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.8;
    ctx.lineCap = 'round';
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.moveTo(-9, 0);
    ctx.lineTo(4, 0);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(9, 0);
    ctx.lineTo(2, -4);
    ctx.lineTo(2, 4);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function nodeById(sample, id) {
    return (sample.nodes || []).find((n) => n.id === id);
  }

  /**
   * @param opts.sample      情景可编辑副本
   * @param opts.run         当前策略的 runStrategy 结果（含 receipts/assignments）
   * @param opts.providerId  当前水流来源提供者
   * @param opts.selection / opts.hover / opts.dragNodeId
   */
  function renderScene(ctx, opts) {
    const { dpr, cssW, cssH, sample, view } = opts;
    const run = opts.run || null;
    const receiptByBag = {};
    const boatByBag = {};
    if (run) {
      for (const r of run.receipts) {
        receiptByBag[r.bagId] = r;
        boatByBag[r.bagId] = r.boatId;
      }
    }

    ctx.setTransform(dpr || 1, 0, 0, dpr || 1, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = opts.background || '#eef2ec';
    ctx.fillRect(0, 0, cssW, cssH);

    ctx.save();
    ctx.translate(view.ox, view.oy);
    ctx.scale(view.scale, view.scale);

    // grid
    const wTL = screenToWorld(view, 0, 0);
    const wBR = screenToWorld(view, cssW, cssH);
    const step = 50;
    ctx.strokeStyle = 'rgba(15,23,42,0.055)';
    ctx.lineWidth = 1 / view.scale;
    ctx.beginPath();
    for (let gx = Math.floor(wTL[0] / step) * step; gx <= wBR[0]; gx += step) {
      ctx.moveTo(gx, wTL[1]); ctx.lineTo(gx, wBR[1]);
    }
    for (let gy = Math.floor(wTL[1] / step) * step; gy <= wBR[1]; gy += step) {
      ctx.moveTo(wTL[0], gy); ctx.lineTo(wBR[0], gy);
    }
    ctx.stroke();

    const selectedRouteId = opts.selection && opts.selection.kind === 'route' ? opts.selection.routeId
      : opts.selection && opts.selection.kind === 'bag' ? bagRouteId(sample, opts.selection.bagId) : null;

    // routes colored by receipt status
    for (const route of sample.routes || []) {
      const bag = (sample.bags || []).find((b) => b.routeId === route.id);
      const receipt = bag ? receiptByBag[bag.id] : null;
      const status = receiptStatus(receipt);
      const color = receipt ? STATUS_COLOR[status] : (route.color || '#2563eb');
      const pts = route.points;
      const isSel = selectedRouteId === route.id;

      const trace = () => {
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      };
      if (isSel) {
        trace();
        ctx.strokeStyle = 'rgba(245,158,11,0.45)';
        ctx.lineWidth = 9;
        ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.stroke();
      }
      trace();
      ctx.strokeStyle = 'rgba(15,23,42,0.22)';
      ctx.lineWidth = 5.4;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.stroke();
      trace();
      ctx.strokeStyle = color;
      ctx.lineWidth = 3.4;
      ctx.setLineDash(receipt && receipt.grounded ? [10, 7] : []);
      ctx.stroke();
      ctx.setLineDash([]);

      // current direction arrows at segment midpoints
      if (bag && opts.providerId) {
        const cur = Core.currentSpeed(sample, opts.providerId, route.id, bag.obsTime);
        for (let i = 0; i < pts.length - 1; i++) {
          const mx = (pts[i][0] + pts[i + 1][0]) / 2;
          const my = (pts[i][1] + pts[i + 1][1]) / 2;
          let ang = Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0]);
          if (cur < 0) ang += Math.PI;
          drawCurrentArrow(ctx, mx, my, ang, cur < 0 ? '#7c3aed' : '#0369a1');
        }
      }
    }

    // nodes
    for (const n of sample.nodes || []) {
      const [sx, sy] = [n.x, n.y];
      const isGate = n.role === 'gate';
      const isDrag = opts.dragNodeId === n.id;
      const isSel = opts.selection && opts.selection.kind === 'node' && opts.selection.nodeId === n.id;
      ctx.beginPath();
      if (isGate) {
        ctx.rect(sx - 8, sy - 8, 16, 16);
        ctx.fillStyle = '#eff6ff';
        ctx.fill();
        ctx.lineWidth = isSel || isDrag ? 3 : 2;
        ctx.strokeStyle = isSel || isDrag ? '#d97706' : '#1d4ed8';
        ctx.stroke();
      } else {
        ctx.arc(sx, sy, 6.5, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.lineWidth = isSel || isDrag ? 3 : 2;
        ctx.strokeStyle = isSel || isDrag ? '#d97706' : '#475569';
        ctx.stroke();
      }
      if (isDrag) {
        ctx.beginPath();
        ctx.arc(sx, sy, 13, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(217,119,6,0.6)';
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }
    }

    ctx.restore();

    // ---- screen-space labels & status badges ----
    ctx.setTransform(dpr || 1, 0, 0, dpr || 1, 0, 0);
    const sans = '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif';
    for (const lab of sample.mapLabels || []) {
      const [lx, ly] = worldToScreen(view, lab.x, lab.y);
      if (lab.role === 'title') withHaloText(ctx, lab.text, lx, ly, '700 15px ' + sans, '#1f2937', 'left');
    }

    for (const n of sample.nodes || []) {
      const [sx, sy] = worldToScreen(view, n.x, n.y);
      const dy = n.role === 'gate' ? -18 : -16;
      drawPill(ctx, n.label, sx, sy + dy, n.role === 'gate' ? '#1e40af' : '#334155', 'center');
    }

    // per-bag status pill at route midpoint
    for (const bag of sample.bags || []) {
      const route = (sample.routes || []).find((r) => r.id === bag.routeId);
      if (!route) continue;
      const mid = route.points[Math.floor(route.points.length / 2)];
      const [sx, sy] = worldToScreen(view, mid[0], mid[1] + 26);
      const receipt = receiptByBag[bag.id];
      const status = receiptStatus(receipt);
      const label = receipt
        ? `${bag.name} · ${statusText(status)}${receipt.arrivalHours != null ? ` t=${receipt.arrivalHours}` : ''}`
        : `${bag.name} · 未配船`;
      drawPill(ctx, label, sx, sy, STATUS_COLOR[status], 'center');
    }

    // scale bar
    const candidates = [50, 100, 200, 500];
    let worldLen = 100;
    for (const c of candidates) {
      if (c * view.scale >= 56) { worldLen = c; break; }
    }
    const bx = 18, by = cssH - 22;
    ctx.save();
    ctx.strokeStyle = 'rgba(15,23,42,0.7)'; ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(bx, by); ctx.lineTo(bx + worldLen * view.scale, by);
    ctx.moveTo(bx, by - 5); ctx.lineTo(bx, by + 5);
    ctx.moveTo(bx + worldLen * view.scale, by - 5); ctx.lineTo(bx + worldLen * view.scale, by + 5);
    ctx.stroke();
    ctx.fillStyle = 'rgba(15,23,42,0.75)';
    ctx.font = '600 10.5px ' + sans;
    ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
    ctx.fillText(`${worldLen} 图面单位`, bx, by - 7);
    ctx.restore();
  }

  function statusText(status) {
    return { delivered: '按时', late: '迟件', grounded: '搁浅', idle: '待配' }[status] || status;
  }

  function bagRouteId(sample, bagId) {
    const bag = (sample.bags || []).find((b) => b.id === bagId);
    return bag ? bag.routeId : null;
  }

  /** 命中：节点（可拖拽） > 路线/邮袋。px/py 为相对画布的 CSS 像素。 */
  function hitTest(opts, px, py) {
    const { sample, view } = opts;
    for (const n of sample.nodes || []) {
      const [sx, sy] = worldToScreen(view, n.x, n.y);
      const r = n.role === 'gate' ? 13 : 11;
      if (Math.hypot(px - sx, py - sy) <= r) return { kind: 'node', nodeId: n.id };
    }
    const [wx, wy] = screenToWorld(view, px, py);
    const threshold = 10 / view.scale;
    let best = null;
    let bestD = threshold;
    for (const route of sample.routes || []) {
      const d = distanceToPolyline(wx, wy, route.points);
      if (d < bestD) {
        bestD = d;
        const bag = (sample.bags || []).find((b) => b.routeId === route.id);
        best = { kind: 'route', routeId: route.id, bagId: bag ? bag.id : null };
      }
    }
    return best;
  }

  return {
    createView, worldToScreen, screenToWorld,
    distanceToSegment, distanceToPolyline, fitView,
    renderScene, hitTest, receiptStatus, STATUS_COLOR, nodeById,
  };
});
