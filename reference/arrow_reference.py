#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
流向箭列 —— 独立参照实现（independent reference oracle）。

不依赖项目中的 JavaScript 核心，按同一份文字规范重新实现：
  * 复合折线弧长度量与按弧长插值；
  * 沿有向边（几何点序 × flow 属性）按弧长均布方向符号；
  * continuous：整条水路连续相位；perSegment：每段重置相位（节点独立分布）；
  * 交汇图上沿箭头方向追踪实际可到达的入河口；
  * 相位拥挤度量。

用法：
  python3 -I reference/arrow_reference.py --write fixtures/expected-positions.json
  python3 -I reference/arrow_reference.py --check fixtures/expected-positions.json
  python3 -I reference/arrow_reference.py --report
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE_DIR = ROOT / "fixtures"

TOL = 1e-7
ANGLE_TOL_DEG = 1e-6


# ---------------------------------------------------------------- geometry

def dist(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def path_metrics(points):
    seg_lens = []
    for i in range(len(points) - 1):
        seg_lens.append(dist(points[i], points[i + 1]))
    return seg_lens, sum(seg_lens)


def point_at_distance(points, seg_lens, s):
    """Return (x, y, edge_index, local_arc, tx, ty) at arc distance s."""
    total = sum(seg_lens)
    if s < 0:
        s = 0.0
    if s > total + TOL:
        s = total
    if s >= total - TOL and seg_lens:
        i = len(seg_lens) - 1
        a, b = points[i], points[i + 1]
        L = seg_lens[i]
        tx, ty = (b[0] - a[0]) / L, (b[1] - a[1]) / L
        return b[0], b[1], i, L, tx, ty
    cum = 0.0
    for i, L in enumerate(seg_lens):
        if s <= cum + L + TOL:
            local = max(0.0, min(L, s - cum))
            a, b = points[i], points[i + 1]
            tx, ty = (b[0] - a[0]) / L, (b[1] - a[1]) / L
            return (a[0] + tx * local, a[1] + ty * local, i, local, tx, ty)
        cum += L
    i = len(seg_lens) - 1
    a, b = points[i], points[i + 1]
    L = seg_lens[i]
    tx, ty = (b[0] - a[0]) / L, (b[1] - a[1]) / L
    return b[0], b[1], i, L, tx, ty


def norm_angle_deg(rad):
    return (math.degrees(rad) + 360.0) % 360.0


def resolve_flow(route, obs_time):
    if route.get("tidal") and obs_time and route.get("tidalDirectionByObs"):
        return int(route["tidalDirectionByObs"][obs_time])
    return int(route.get("flow", 1))


def directed_route(route, obs_time=None):
    """Orient stored geometry by the effective flow sign.

    flow=+1 means flow follows the stored point order; flow=-1 means the
    directed edge is the reversed stored order. Returns oriented points,
    oriented node ids and the adopted basis description.
    """
    f = resolve_flow(route, obs_time)
    pts = route["points"]
    node_ids = route.get("nodeIds")
    if f == 1:
        dpts = [list(p) for p in pts]
        dnids = list(node_ids) if node_ids else None
        adopted = "stored-point-order x flow=+1"
    else:
        dpts = [list(p) for p in reversed(pts)]
        dnids = list(reversed(node_ids)) if node_ids else None
        adopted = "reversed-stored-point-order x flow=-1"
    return {"points": dpts, "nodeIds": dnids, "flow": f, "basis": adopted}


# ---------------------------------------------------------------- placement

def make_symbol(route_id, index, mode, s, x, y, tx, ty, angle, edge_index, local_arc,
                spacing, start_offset, segment_local=None):
    sym = {
        "id": f"{route_id}#{mode}#{index}",
        "routeId": route_id,
        "index": index,
        "mode": mode,
        "s": s,
        "x": x,
        "y": y,
        "tx": tx,
        "ty": ty,
        "angleDeg": angle,
        "edgeIndex": edge_index,
        "localArc": local_arc,
        "spacing": spacing,
        "startOffset": start_offset,
    }
    if segment_local is not None:
        sym["segmentLocal"] = segment_local
        sym["phaseReset"] = True
    return sym


def place_route(route, spacing, mode="continuous", obs_time=None):
    start_offset = float(route.get("startOffset", 0))
    d = float(spacing)
    dpath = directed_route(route, obs_time)
    pts = dpath["points"]
    seg_lens, total = path_metrics(pts)
    symbols = []

    if mode == "continuous":
        k = 0
        while True:
            s = start_offset + k * d
            if s > total + TOL:
                break
            s_use = min(s, total)
            x, y, ei, local, tx, ty = point_at_distance(pts, seg_lens, s_use)
            angle = norm_angle_deg(math.atan2(ty, tx))
            symbols.append(make_symbol(
                route["id"], k, mode, s, x, y, tx, ty, angle, ei, local, d, start_offset))
            k += 1
        return symbols

    if mode == "perSegment":
        for j, L in enumerate(seg_lens):
            cum_before = sum(seg_lens[:j])
            k = 0
            while True:
                u = start_offset + k * d
                if u > L + TOL:
                    break
                u_use = min(u, L)
                a, b = pts[j], pts[j + 1]
                tx, ty = (b[0] - a[0]) / L, (b[1] - a[1]) / L
                x, y = a[0] + tx * u_use, a[1] + ty * u_use
                angle = norm_angle_deg(math.atan2(ty, tx))
                symbols.append(make_symbol(
                    route["id"], len(symbols), mode, cum_before + u, x, y, tx, ty,
                    angle, j, u_use, d, start_offset, segment_local=u))
                k += 1
        return symbols

    raise ValueError(f"unknown mode: {mode}")


# ---------------------------------------------------------------- metrics

def crowding_metrics(sample, symbols_by_route, crowd_radius, node_radius):
    all_syms = [(rid, s) for rid, syms in symbols_by_route.items() for s in syms]
    junctions = [n for n in sample.get("nodes", []) if n.get("junction")]

    near_node = 0
    for _, s in all_syms:
        if any(math.hypot(s["x"] - n["x"], s["y"] - n["y"]) < node_radius for n in junctions):
            near_node += 1

    cross_branch_pairs = 0
    for i in range(len(all_syms)):
        rid_a, a = all_syms[i]
        for j in range(i + 1, len(all_syms)):
            rid_b, b = all_syms[j]
            if rid_a != rid_b and math.hypot(a["x"] - b["x"], a["y"] - b["y"]) < crowd_radius:
                cross_branch_pairs += 1

    reset_boundary_pairs = 0
    boundary_details = []
    for route in sample["routes"]:
        rid = route["id"]
        syms = symbols_by_route.get(rid, [])
        dpath = directed_route(route)  # metrics are mode-position based; boundaries use geometry
        pts = dpath["points"]
        seg_lens, _ = path_metrics(pts)
        cum = 0.0
        for j in range(1, len(seg_lens)):
            boundary = cum + seg_lens[j - 1]
            before = [s for s in syms if s["edgeIndex"] == j - 1]
            after = [s for s in syms if s["edgeIndex"] == j]
            if before and after:
                sb = max(before, key=lambda s: s["s"])
                sa = min(after, key=lambda s: s["s"])
                gap = math.hypot(sb["x"] - sa["x"], sb["y"] - sa["y"])
                if gap < crowd_radius:
                    reset_boundary_pairs += 1
                    boundary_details.append({
                        "routeId": rid, "vertexIndex": j, "gap": round(gap, 6),
                        "before": {"x": sb["x"], "y": sb["y"], "s": sb["s"]},
                        "after": {"x": sa["x"], "y": sa["y"], "s": sa["s"]},
                    })
            cum = boundary
    return {
        "symbolCount": len(all_syms),
        "nearNodeSymbols": near_node,
        "crossBranchPairs": cross_branch_pairs,
        "resetBoundaryPairs": reset_boundary_pairs,
        "resetBoundaryDetails": boundary_details,
        "crowdScore": near_node + cross_branch_pairs + reset_boundary_pairs * 2,
    }


# ---------------------------------------------------------------- graph trace

def build_directed_edges(sample, obs_time):
    edges_by_route = {}
    adjacency = {}
    for route in sample["routes"]:
        dpath = directed_route(route, obs_time)
        pts = dpath["points"]
        nids = dpath["nodeIds"]
        edges = []
        for i in range(len(pts) - 1):
            a, b = pts[i], pts[i + 1]
            L = dist(a, b)
            e = {
                "routeId": route["id"],
                "edgeIndex": i,
                "fromNode": nids[i] if nids else None,
                "toNode": nids[i + 1] if nids else None,
                "x1": a[0], "y1": a[1], "x2": b[0], "y2": b[1], "length": L,
            }
            edges.append(e)
            if e["fromNode"] is not None:
                adjacency.setdefault(e["fromNode"], []).append(e)
        edges_by_route[route["id"]] = edges
    return edges_by_route, adjacency


def trace_to_mouth(sample, obs_time, route_id):
    edges_by_route, adjacency = build_directed_edges(sample, obs_time)
    mouth_by_node = {m["nodeId"]: m for m in sample.get("mouths", [])}
    junction_ids = {n["id"] for n in sample.get("nodes", []) if n.get("junction")}
    node_by_id = {n["id"]: n for n in sample.get("nodes", [])}
    route_edges = edges_by_route.get(route_id, [])
    if not route_edges:
        return {"routeId": route_id, "mouth": None, "reason": "no-route"}
    cur = route_edges[0]
    chain = []
    seen = set()
    while cur is not None:
        key = (cur["routeId"], cur["edgeIndex"])
        if key in seen:
            return {"routeId": route_id, "mouth": None, "reason": "loop", "chain": chain}
        seen.add(key)
        chain.append({"routeId": cur["routeId"], "edgeIndex": cur["edgeIndex"],
                      "fromNode": cur["fromNode"], "toNode": cur["toNode"]})
        node = cur["toNode"]
        if node in mouth_by_node:
            m = mouth_by_node[node]
            return {"routeId": route_id, "mouthNodeId": node, "mouthName": m["name"],
                    "mouthKind": m.get("kind"), "chain": chain}
        candidates = adjacency.get(node, [])
        same_route = [e for e in candidates
                      if e["routeId"] == cur["routeId"] and e["edgeIndex"] == cur["edgeIndex"] + 1]
        if same_route:
            cur = same_route[0]
        elif node in junction_ids and candidates:
            # 仅在真实交汇点允许沿另一支（汇入干流）继续追踪
            cur = sorted(candidates, key=lambda e: (e["routeId"], e["edgeIndex"]))[0]
        else:
            node_obj = node_by_id.get(node)
            return {"routeId": route_id, "mouth": None, "terminalNodeId": node,
                    "terminalNodeName": node_obj.get("label") if node_obj else node,
                    "reason": "dead-end", "chain": chain}
    return {"routeId": route_id, "mouth": None, "reason": "exhausted", "chain": chain}


# ---------------------------------------------------------------- golden build

def obs_variants(sample):
    if sample["id"] == "tree":
        return ["ebb", "flood"]
    return [None]


def build_golden():
    cases = []
    for path in sorted(FIXTURE_DIR.glob("sample-*.json")):
        sample = json.loads(path.read_text(encoding="utf-8"))
        spacing = float(sample.get("placement", {}).get("spacing", 56))
        cr = float(sample.get("placement", {}).get("crowdRadius", 26))
        nr = float(sample.get("placement", {}).get("nodeRadius", 16))
        for obs in obs_variants(sample):
            for mode in ("continuous", "perSegment"):
                symbols_by_route = {}
                for route in sample["routes"]:
                    symbols_by_route[route["id"]] = place_route(route, spacing, mode, obs)
                metrics = crowding_metrics(sample, symbols_by_route, cr, nr)
                traces = {r["id"]: trace_to_mouth(sample, obs, r["id"])
                          for r in sample["routes"]}
                obs_tag = obs if obs else "none"
                cases.append({
                    "caseId": f"{sample['id']}/{obs_tag}/{mode}",
                    "sampleId": sample["id"],
                    "obsTime": obs,
                    "mode": mode,
                    "spacing": spacing,
                    "crowdRadius": cr,
                    "nodeRadius": nr,
                    "routes": symbols_by_route,
                    "metrics": metrics,
                    "traces": traces,
                })
    return {
        "generator": "reference/arrow_reference.py (independent Python oracle)",
        "schema": "arrow-golden/1",
        "cases": cases,
    }


# ---------------------------------------------------------------- assertions

def assert_close(a, b, tol=TOL, label=""):
    if isinstance(a, dict):
        for k in a:
            assert k in b, f"{label}: missing key {k}"
            assert_close(a[k], b[k], tol, f"{label}.{k}")
    elif isinstance(a, list):
        assert len(a) == len(b), f"{label}: length {len(a)} != {len(b)}"
        for i, (x, y) in enumerate(zip(a, b)):
            assert_close(x, y, tol, f"{label}[{i}]")
    elif isinstance(a, float):
        assert abs(a - b) <= tol, f"{label}: {a!r} != {b!r} (tol {tol})"
    else:
        assert a == b, f"{label}: {a!r} != {b!r}"


def property_assertions():
    """Independent mathematical / scenario assertions on the canonical samples."""
    reports = []

    def check(name, fn):
        try:
            detail = fn()
            reports.append((True, name, detail))
        except AssertionError as e:
            reports.append((False, name, str(e)))

    tree = json.loads((FIXTURE_DIR / "sample-tree.json").read_text(encoding="utf-8"))
    rev = json.loads((FIXTURE_DIR / "sample-reversal.json").read_text(encoding="utf-8"))

    def t_uniform():
        out = []
        for rid in ("main", "t-north", "t-south", "g-near", "g-se", "tidal"):
            route = next(r for r in tree["routes"] if r["id"] == rid)
            syms = place_route(route, 44, "continuous", "ebb")
            assert len(syms) > 0, f"{rid} has no symbols"
            for i in range(1, len(syms)):
                assert abs((syms[i]["s"] - syms[i - 1]["s"]) - 44) < 1e-9, \
                    f"{rid} spacing broken at {i}"
            assert abs(syms[0]["s"] - route["startOffset"]) < 1e-9
            out.append(f"{rid}:{len(syms)}")
        return "counts " + ",".join(out)

    check("tree 连续相位：首符=独立起绘点且相邻弧长差=间距", t_uniform)

    def t_orientation():
        worst = 0.0
        for route in tree["routes"]:
            for obs in ("ebb", "flood"):
                for mode in ("continuous", "perSegment"):
                    syms = place_route(route, 44, mode, obs)
                    dpath = directed_route(route, obs)
                    lens, _ = path_metrics(dpath["points"])
                    for s in syms:
                        _, _, ei, _, tx, ty = point_at_distance(dpath["points"], lens, s["s"])
                        assert ei == s["edgeIndex"], "edge index mismatch"
                        err = max(abs(tx - s["tx"]), abs(ty - s["ty"]))
                        worst = max(worst, err)
                        expect_angle = norm_angle_deg(math.atan2(s["ty"], s["tx"]))
                        assert abs(expect_angle - s["angleDeg"]) < ANGLE_TOL_DEG
        assert worst < 1e-9
        return f"worst tangent error {worst:.2e}"

    check("全部符号朝向与有向边切向量一致（含两种观测时刻/两种模式）", t_orientation)

    def t_short_adjacent():
        g = next(r for r in tree["routes"] if r["id"] == "g-near")
        syms = place_route(g, 44, "continuous", "ebb")
        assert len(syms) == 2, f"short gully expected 2 symbols, got {len(syms)}"
        # 唯一有向边 G1a(772,252) -> C3(722,330)
        expect = norm_angle_deg(math.atan2(330 - 252, 722 - 772))
        for s in syms:
            assert abs(s["angleDeg"] - expect) < ANGLE_TOL_DEG, (s["angleDeg"], expect)
        main_route = next(r for r in tree["routes"] if r["id"] == "main")
        main_len = path_metrics(main_route["points"])[1]
        g_len = path_metrics(g["points"])[1]
        assert main_len > 8 * g_len, (main_len, g_len)
        return f"g-near {len(syms)} arrows @ {expect:.2f}°, main/g length ratio {main_len/g_len:.1f}"

    check("短河段紧邻长主干：短沟符号数与朝向核实", t_short_adjacent)

    def t_mouths():
        ebb = {rid: trace_to_mouth(tree, "ebb", rid) for rid in
               ("main", "t-north", "t-south", "g-near", "g-se", "tidal")}
        flood_tidal = trace_to_mouth(tree, "flood", "tidal")
        assert ebb["tidal"]["mouthNodeId"] == "TM", ebb["tidal"]
        assert flood_tidal["mouthNodeId"] == "M", flood_tidal
        for rid in ("main", "t-north", "t-south", "g-near", "g-se"):
            assert ebb[rid]["mouthNodeId"] == "M", (rid, ebb[rid])
        assert trace_to_mouth(tree, "flood", "main")["mouthNodeId"] == "M"
        return "ebb 潮汊→TM，flood 潮汊→M；其余支流→主干 M"

    check("交换观测时刻：以实际追踪到的入河口判别方向", t_mouths)

    def t_crowding():
        sym_c = {r["id"]: place_route(r, 44, "continuous", "ebb") for r in tree["routes"]}
        sym_p = {r["id"]: place_route(r, 44, "perSegment", "ebb") for r in tree["routes"]}
        mc = crowding_metrics(tree, sym_c, 26, 18)
        mp = crowding_metrics(tree, sym_p, 26, 18)
        assert mp["resetBoundaryPairs"] > mc["resetBoundaryPairs"], (mc, mp)
        assert mp["resetBoundaryPairs"] >= 3, mp
        return (f"连续 resetBoundary={mc['resetBoundaryPairs']} nearNode={mc['nearNodeSymbols']} "
                f"crossBranch={mc['crossBranchPairs']} | 重置 resetBoundary={mp['resetBoundaryPairs']} "
                f"nearNode={mp['nearNodeSymbols']} crossBranch={mp['crossBranchPairs']}")

    check("相位比较：段内重置在节点边界产生更多拥挤对", t_crowding)

    def t_legend_index():
        assert tree["legend"]["directionSymbolCount"] == 1
        assert len(tree["indexLines"]) == 1
        assert tree["indexLines"][0]["arrowCount"] == 1
        route_ids = {r["id"] for r in tree["routes"]}
        assert "idx-up" not in route_ids
        return "图例方向符号=1；索引线箭头=1 且不属于箭列路线"

    check("图例只容一个方向符号；索引线仅一个上游示意箭头且不入箭列", t_legend_index)

    def t_reversal():
        orig = next(r for r in rev["routes"] if r["id"] == "R-orig")
        keep = next(r for r in rev["routes"] if r["id"] == "R-rev-keep")
        flip = next(r for r in rev["routes"] if r["id"] == "R-rev-flip")
        so = place_route(orig, 60, "continuous")
        sk = place_route(keep, 60, "continuous")
        sf = place_route(flip, 60, "continuous")
        assert len(so) == 10 and len(sk) == 10 and len(sf) == 10
        # R-rev-flip 与 R-orig 的位置/朝向完全一致（物理流向不变）
        for a, b in zip(so, sf):
            assert abs(a["x"] - b["x"]) < TOL and abs(a["y"] - b["y"]) < TOL
            assert abs(a["angleDeg"] - b["angleDeg"]) < ANGLE_TOL_DEG
        # R-rev-keep 实际沿 D→A：首符 x=660，朝向 180°
        assert abs(sk[0]["x"] - 660) < TOL and abs(sk[0]["angleDeg"] - 180) < ANGLE_TOL_DEG
        assert trace_to_mouth(rev, None, "R-orig")["mouthNodeId"] == "D"
        tk = trace_to_mouth(rev, None, "R-rev-keep")
        assert tk.get("terminalNodeId") == "A" and tk.get("mouth") is None
        assert trace_to_mouth(rev, None, "R-rev-flip")["mouthNodeId"] == "D"
        return "反转点序保留 flow → 箭头采用新点序 D→A 且追踪不到 D；同时翻 flow → 与原件一致"

    check("几何反转保留流向属性：标箭基准与追踪结果", t_reversal)

    return reports


def main(argv=None):
    parser = argparse.ArgumentParser(description="Arrow-flow independent reference oracle")
    parser.add_argument("--write", metavar="PATH", help="write golden JSON to PATH")
    parser.add_argument("--check", metavar="PATH", help="regenerate and compare against golden PATH")
    parser.add_argument("--report", action="store_true", help="print placement/crowding report")
    args = parser.parse_args(argv)

    if args.write:
        golden = build_golden()
        out = Path(args.write)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(golden, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"[reference] golden written: {out} ({len(golden['cases'])} cases)")
        return 0

    if args.check:
        golden_path = Path(args.check)
        saved = json.loads(golden_path.read_text(encoding="utf-8"))
        fresh = build_golden()
        try:
            assert_close(fresh, saved, tol=1e-12, label="golden")
            print(f"[reference] golden matches regenerated oracle: {golden_path}")
        except AssertionError as e:
            print(f"[reference] GOLDEN MISMATCH: {e}", file=sys.stderr)
            return 2
        failed = 0
        for ok, name, detail in property_assertions():
            print(f"  [{'PASS' if ok else 'FAIL'}] {name} — {detail}")
            if not ok:
                failed += 1
        if failed:
            print(f"[reference] {failed} independent assertion(s) failed", file=sys.stderr)
            return 1
        print("[reference] all independent assertions passed")
        return 0

    if args.report:
        golden = build_golden()
        for case in golden["cases"]:
            m = case["metrics"]
            print(f"\n== {case['caseId']} spacing={case['spacing']} ==")
            print(f"   symbols={m['symbolCount']} nearNode={m['nearNodeSymbols']} "
                  f"crossBranchPairs={m['crossBranchPairs']} "
                  f"resetBoundaryPairs={m['resetBoundaryPairs']} score={m['crowdScore']}")
            for d in m["resetBoundaryDetails"]:
                print(f"   reset-boundary {d['routeId']} v{d['vertexIndex']} gap={d['gap']}")
            for rid, tr in case["traces"].items():
                target = tr.get("mouthName") or f"dead-end:{tr.get('terminalNodeName')}"
                print(f"   trace {rid:10s} -> {target}")
        return 0

    # default: run assertions against the canonical samples
    failed = 0
    for ok, name, detail in property_assertions():
        print(f"  [{'PASS' if ok else 'FAIL'}] {name} — {detail}")
        if not ok:
            failed += 1
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
