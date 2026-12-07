/*!
 * 制图画布渲染与点选命中（零依赖，UMD）。
 * 只负责把 ArrowCore 计算出的符号位置画到 Canvas 2D，并把屏幕坐标反算为命中对象。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./arrow-core.js'));
  } else {
    root.ArrowCanvas = factory(root.ArrowCore);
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
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    return Math.hypot(px - cx, py - cy);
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
    const pad = padding == null ? 56 : padding;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const eat = (p, r) => {
      const rr = r || 0;
      minX = Math.min(minX, p[0] - rr); maxX = Math.max(maxX, p[0] + rr);
      minY = Math.min(minY, p[1] - rr); maxY = Math.max(maxY, p[1] + rr);
    };
    for (const r of sample.routes || []) for (const p of r.points) eat(p, 26);
    for (const line of sample.indexLines || []) for (const p of line.points) eat(p, 18);
    for (const n of sample.nodes || []) if (n.mouth) eat([n.x, n.y], 40);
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

  /** 索引线唯一示意箭头的姿态（与渲染/命中共用）。 */
  function indexArrowPose(line) {
    const { segLens, total } = Core.pathMetrics(line.points);
    const f = line.arrowFraction == null ? 0.5 : line.arrowFraction;
    const loc = Core.pointAtDistance(line.points, segLens, total * f);
    return {
      x: loc.x, y: loc.y,
      angleDeg: Core.normAngleDeg(Math.atan2(loc.ty, loc.tx)),
      tx: loc.tx, ty: loc.ty,
    };
  }

  /** 固定屏幕尺寸的方向符号：尖端即弧长位置前方，中心对齐符号坐标。 */
  function drawDirectionGlyph(ctx, x, y, angleRad, style) {
    const opts = style || {};
    const size = opts.size || 16;
    const color = opts.color || '#1d4ed8';
    const width = opts.width || 2.3;
    const alpha = opts.alpha == null ? 1 : opts.alpha;
    const hollow = !!opts.hollow;
    const L = size;
    const headLen = L * 0.46;
    const headW = L * 0.42;
    const tipX = L * 0.5;
    const baseX = tipX - headLen;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angleRad);
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(-L * 0.5, 0);
    ctx.lineTo(baseX + headLen * 0.18, 0);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(tipX, 0);
    ctx.lineTo(baseX, -headW / 2);
    ctx.lineTo(baseX, headW / 2);
    ctx.closePath();
    if (hollow) {
      ctx.stroke();
    } else {
      ctx.fill();
    }
    ctx.restore();
  }

  function withHaloText(ctx, text, x, y, font, color, align, haloColor) {
    ctx.save();
    ctx.font = font;
    ctx.textAlign = align || 'left';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = haloColor || 'rgba(255,255,255,0.9)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  function drawLabelPill(ctx, text, x, y, color, align) {
    ctx.save();
    ctx.font = '600 11.5px "PingFang SC","Microsoft YaHei",system-ui,sans-serif';
    const w = ctx.measureText(text).width + 12;
    const h = 20;
    let rx = x;
    if (align === 'center') rx = x - w / 2;
    else if (align === 'right') rx = x - w;
    const ry = y - h / 2;
    ctx.fillStyle = 'rgba(255,255,255,0.82)';
    ctx.strokeStyle = 'rgba(15,23,42,0.12)';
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

  function routeIsSelected(opts, routeId) {
    const sel = opts.selection;
    if (!sel) return false;
    if (sel.kind === 'route' && sel.routeId === routeId) return true;
    if (sel.kind === 'symbol' && sel.routeId === routeId) return true;
    if (sel.kind === 'index-arrow' && false) return false;
    return false;
  }

  function renderScene(ctx, opts) {
    const { dpr, cssW, cssH, sample, view, model, mode } = opts;
    const compareMode = opts.compareEnabled ? opts.compareMode : null;
    const now = opts.time || 0;

    ctx.setTransform(dpr || 1, 0, 0, dpr || 1, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = opts.background || '#eef2ec';
    ctx.fillRect(0, 0, cssW, cssH);

    // ---- world-space layer ----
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

    // mouth water patches
    for (const n of sample.nodes || []) {
      if (!n.mouth) continue;
      const r = n.id === 'M' ? 34 : 20;
      const grad = ctx.createRadialGradient(n.x, n.y, 2, n.x, n.y, r);
      grad.addColorStop(0, 'rgba(96,165,250,0.55)');
      grad.addColorStop(1, 'rgba(96,165,250,0.08)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // routes
    for (const route of sample.routes || []) {
      const pts = route.points;
      const selected = routeIsSelected(opts, route.id);
      const hovered = opts.hover && (opts.hover.kind === 'route' || opts.hover.kind === 'symbol') &&
        opts.hover.routeId === route.id;
      const color = route.color || '#2563eb';
      const baseWidth = route.kind === 'main' ? 3.8 : route.kind === 'gully' ? 2.7 : 3.1;

      const tracePath = () => {
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      };

      if (selected || hovered) {
        tracePath();
        ctx.strokeStyle = selected ? 'rgba(245,158,11,0.40)' : 'rgba(245,158,11,0.22)';
        ctx.lineWidth = baseWidth + 7;
        ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.stroke();
      }

      tracePath();
      ctx.strokeStyle = 'rgba(15,23,42,0.20)';
      ctx.lineWidth = baseWidth + 2.6;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.stroke();

      tracePath();
      ctx.strokeStyle = color;
      ctx.lineWidth = baseWidth;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      if (route.tidal) ctx.setLineDash([9, 6]);
      else ctx.setLineDash([]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // index lines (annotation only, never part of arrow series)
    for (const line of sample.indexLines || []) {
      const pts = line.points;
      const tracePath = () => {
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      };
      tracePath();
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 5;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.stroke();
      tracePath();
      ctx.strokeStyle = '#b45309';
      ctx.lineWidth = 2.2;
      ctx.setLineDash([7, 5]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // nodes
    for (const n of sample.nodes || []) {
      if (n.mouth) {
        ctx.beginPath(); ctx.arc(n.x, n.y, 6.5, 0, Math.PI * 2);
        ctx.fillStyle = '#dbeafe'; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = '#1d4ed8'; ctx.stroke();
      } else if (n.junction) {
        if (n.center) {
          ctx.beginPath(); ctx.arc(n.x, n.y, 10, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(217,119,6,0.55)'; ctx.lineWidth = 1.6; ctx.stroke();
        }
        ctx.beginPath(); ctx.arc(n.x, n.y, 4.6, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff'; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = '#0f172a'; ctx.stroke();
      } else if (n.role === 'head') {
        ctx.beginPath(); ctx.arc(n.x, n.y, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff'; ctx.fill();
        ctx.lineWidth = 1.8; ctx.strokeStyle = '#475569'; ctx.stroke();
      } else {
        ctx.beginPath(); ctx.arc(n.x, n.y, 2.6, 0, Math.PI * 2);
        ctx.fillStyle = '#64748b'; ctx.fill();
      }
    }

    ctx.restore();

    // ---- screen-space labels & symbols ----
    ctx.setTransform(dpr || 1, 0, 0, dpr || 1, 0, 0);

    const sans = '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif';
    for (const lab of sample.mapLabels || []) {
      const [sx, sy] = worldToScreen(view, lab.x, lab.y);
      if (lab.role === 'title') {
        withHaloText(ctx, lab.text, sx, sy, `700 15px ${sans}`, '#1f2937', 'left');
      } else {
        drawLabelPill(ctx, lab.text, sx, sy, lab.color || '#334155', lab.align || 'left');
      }
    }

    for (const route of sample.routes || []) {
      if (!route.labelPos) continue;
      const [lx, ly] = worldToScreen(view, route.labelPos[0], route.labelPos[1]);
      drawLabelPill(ctx, route.name, lx, ly, route.color || '#334155', 'left');
    }

    for (const n of sample.nodes || []) {
      if (!n.label) continue;
      const [sx, sy] = worldToScreen(view, n.x, n.y);
      const at = n.labelAt || null;
      if (n.center) {
        drawLabelPill(ctx, n.label, sx + (at ? at.dx : 0), sy + (at ? at.dy : 22), '#92400e',
          at && at.align ? at.align : 'center');
      } else if (n.mouth) {
        drawLabelPill(ctx, n.label, sx + (at ? at.dx : 12), sy + (at ? at.dy : 14), '#1e40af',
          at && at.align ? at.align : 'left');
      } else if (n.junction) {
        withHaloText(ctx, n.label, sx + (at ? at.dx : 8), sy + (at ? at.dy : -9),
          `600 10.5px ${sans}`, '#334155', at && at.align ? at.align : 'left');
      }
    }

    for (const line of sample.indexLines || []) {
      const pose = indexArrowPose(line);
      const [ax, ay] = worldToScreen(view, pose.x, pose.y);
      const idxSel = opts.selection && opts.selection.kind === 'index-arrow' &&
        opts.selection.indexLineId === line.id;
      const idxHover = opts.hover && opts.hover.kind === 'index-arrow' &&
        opts.hover.indexLineId === line.id;
      if (idxSel || idxHover) {
        ctx.save();
        ctx.beginPath(); ctx.arc(ax, ay, idxSel ? 13 : 11, 0, Math.PI * 2);
        ctx.strokeStyle = idxSel ? '#d97706' : 'rgba(180,83,9,0.5)';
        ctx.lineWidth = idxSel ? 2.4 : 1.6;
        ctx.stroke();
        ctx.restore();
      }
      drawDirectionGlyph(ctx, ax, ay, pose.angleDeg * Math.PI / 180, {
        size: 15, color: '#b45309', width: 2.4,
      });
      if (line.labelPos) {
        const [lx, ly] = worldToScreen(view, line.labelPos[0], line.labelPos[1]);
        drawLabelPill(ctx, line.label || line.name, lx, ly, '#92400e', 'left');
      }
    }

    if (opts.selection && opts.selection.kind === 'node') {
      const n = (sample.nodes || []).find((x) => x.id === opts.selection.nodeId);
      if (n) {
        const [nx, ny] = worldToScreen(view, n.x, n.y);
        ctx.save();
        ctx.beginPath(); ctx.arc(nx, ny, 13, 0, Math.PI * 2);
        ctx.strokeStyle = '#d97706'; ctx.lineWidth = 2.4; ctx.stroke();
        ctx.restore();
      }
    }

    // compare mode ghosts (other phase distribution)
    if (compareMode && model[compareMode]) {
      for (const route of sample.routes || []) {
        const syms = model[compareMode].symbolsByRoute[route.id] || [];
        for (const s of syms) {
          const [sx, sy] = worldToScreen(view, s.x, s.y);
          drawDirectionGlyph(ctx, sx, sy, s.angleDeg * Math.PI / 180, {
            size: 11.5, color: '#dc2626', width: 1.6, hollow: true, alpha: 0.55,
          });
        }
      }
    }

    // active arrow series symbols
    const active = model[mode];
    if (active) {
      for (const route of sample.routes || []) {
        const syms = active.symbolsByRoute[route.id] || [];
        const color = route.color || '#1d4ed8';
        syms.forEach((s, i) => {
          const [sx, sy] = worldToScreen(view, s.x, s.y);
          const isSel = opts.selection && opts.selection.kind === 'symbol' &&
            opts.selection.routeId === route.id && opts.selection.i === i;
          const isHover = opts.hover && opts.hover.kind === 'symbol' &&
            opts.hover.routeId === route.id && opts.hover.i === i;
          const flashing = opts.flashIds && opts.flashIds.includes(s.id);

          if (flashing) {
            const pulse = 12 + 3.2 * Math.sin(now / 160);
            ctx.save();
            ctx.beginPath(); ctx.arc(sx, sy, pulse, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(220,38,38,0.85)'; ctx.lineWidth = 2; ctx.stroke();
            ctx.restore();
          }
          if (isSel || isHover) {
            ctx.save();
            ctx.beginPath(); ctx.arc(sx, sy, isSel ? 11.5 : 10, 0, Math.PI * 2);
            ctx.fillStyle = isSel ? 'rgba(245,158,11,0.25)' : 'rgba(15,23,42,0.10)';
            ctx.fill();
            ctx.strokeStyle = isSel ? '#d97706' : 'rgba(15,23,42,0.45)';
            ctx.lineWidth = isSel ? 2.4 : 1.6;
            ctx.stroke();
            ctx.restore();
          }
          drawDirectionGlyph(ctx, sx, sy, s.angleDeg * Math.PI / 180, {
            size: 16, color: isSel ? '#b45309' : color, width: 2.4,
          });
        });
      }
    }

    // scale bar
    const candidates = [50, 100, 200, 500];
    let worldLen = 100;
    for (const c of candidates) {
      if (c * view.scale >= 56) { worldLen = c; break; }
    }
    const barPx = worldLen * view.scale;
    const bx = 18, by = cssH - 22;
    ctx.save();
    ctx.strokeStyle = 'rgba(15,23,42,0.7)'; ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(bx, by); ctx.lineTo(bx + barPx, by);
    ctx.moveTo(bx, by - 5); ctx.lineTo(bx, by + 5);
    ctx.moveTo(bx + barPx, by - 5); ctx.lineTo(bx + barPx, by + 5);
    ctx.stroke();
    ctx.fillStyle = 'rgba(15,23,42,0.75)';
    ctx.font = `600 10.5px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
    ctx.fillText(`${worldLen} 图面单位`, bx, by - 7);
    ctx.restore();
  }

  /** 点选命中：方向符号 > 索引箭头 > 节点 > 路线。px/py 为相对画布的 CSS 像素。 */
  function hitTest(opts, px, py) {
    const { sample, view, model, mode } = opts;
    const active = model && model[mode];

    if (active) {
      const routes = sample.routes || [];
      for (let ri = routes.length - 1; ri >= 0; ri--) {
        const route = routes[ri];
        const syms = active.symbolsByRoute[route.id] || [];
        for (let i = syms.length - 1; i >= 0; i--) {
          const s = syms[i];
          const [sx, sy] = worldToScreen(view, s.x, s.y);
          if (Math.hypot(px - sx, py - sy) <= 13) {
            return { kind: 'symbol', routeId: route.id, i, symbol: s };
          }
        }
      }
    }

    for (const line of sample.indexLines || []) {
      const pose = indexArrowPose(line);
      const [sx, sy] = worldToScreen(view, pose.x, pose.y);
      if (Math.hypot(px - sx, py - sy) <= 15) {
        return { kind: 'index-arrow', indexLineId: line.id };
      }
    }

    for (const n of sample.nodes || []) {
      const [sx, sy] = worldToScreen(view, n.x, n.y);
      const r = n.center || n.mouth ? 11 : 9;
      if (Math.hypot(px - sx, py - sy) <= r) {
        return { kind: 'node', nodeId: n.id };
      }
    }

    const [wx, wy] = screenToWorld(view, px, py);
    const threshold = 9 / view.scale;
    let best = null;
    let bestD = threshold;
    for (const route of sample.routes || []) {
      const d = distanceToPolyline(wx, wy, route.points);
      if (d < bestD) { bestD = d; best = { kind: 'route', routeId: route.id }; }
    }
    return best;
  }

  return {
    createView, worldToScreen, screenToWorld, distanceToSegment, distanceToPolyline,
    fitView, indexArrowPose, drawDirectionGlyph, renderScene, hitTest,
  };
});
