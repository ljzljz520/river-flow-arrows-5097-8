#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
河运邮戳的航程推演 —— 独立参照实现（independent reference oracle）。

不依赖项目中的 JavaScript 核心（src/voyage-core.js），按同一份文字规范用
Python 重新实现：
  * 航程长度 = 折线世界总长 / voyage.distanceScale；
  * 两种水流来源提供者（潮候表直读 / 水流推算）归一到同一带符号水流；
  * 两种配船策略（顺流优先 / 快船救逆）的配船与实投回条；
  * 搁浅（有效航速 < groundedSpeedBelow）与迟件（到点 > 截邮时刻）判别；
  * 来源提供者互换后的回条一致性。

用法：
  python3 -I reference/voyage_reference.py --write fixtures/voyage-golden.json
  python3 -I reference/voyage_reference.py --check fixtures/voyage-golden.json
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE_DIR = ROOT / "fixtures"

TOL = 1e-9


# ---------------------------------------------------------------- geometry

def polyline_length(points):
    total = 0.0
    for a, b in zip(points, points[1:]):
        total += math.hypot(b[0] - a[0], b[1] - a[1])
    return total


def voyage_config(sample):
    v = sample.get("voyage", {})
    return {
        "groundedSpeedBelow": float(v.get("groundedSpeedBelow", 0.8)),
        "distanceScale": float(v.get("distanceScale", 100)),
        "hoursPerTideUnit": float(v.get("hoursPerTideUnit", 1)),
        "tideWindow": v.get("tideWindow"),
    }


def r6(x):
    return round(x, 6)


# ---------------------------------------------------------------- providers

def provider_ids(sample):
    return [p["id"] for p in sample.get("currentProviders", [])]


def current_speed(sample, provider_id, route_id, obs_time):
    prov = next((p for p in sample["currentProviders"] if p["id"] == provider_id),
                sample["currentProviders"][0])
    if prov["kind"] == "table":
        return float(prov["byRoute"][route_id][obs_time])
    if prov["kind"] == "derived":
        base = float(prov["baseByRoute"][route_id])
        factor_table = prov["ebbFactorByRoute"] if obs_time == "ebb" else prov["floodFactorByRoute"]
        factor = float(factor_table[route_id])
        sign = float(prov["signByRoute"][obs_time][route_id])
        return r6(base * sign * factor)
    raise ValueError(f"unknown provider kind: {prov['kind']}")


def provider_diffs(sample):
    ids = provider_ids(sample)
    out = []
    if len(ids) < 2:
        return out
    base = ids[0]
    for other in ids[1:]:
        for route in sample["routes"]:
            for obs in ("ebb", "flood"):
                a = current_speed(sample, base, route["id"], obs)
                b = current_speed(sample, other, route["id"], obs)
                out.append({
                    "providerA": base, "providerB": other,
                    "routeId": route["id"], "obsTime": obs,
                    "a": a, "b": b, "absDiff": abs(a - b),
                })
    return out


def providers_equivalent(sample):
    return all(d["absDiff"] <= TOL for d in provider_diffs(sample))


# ---------------------------------------------------------------- lookup

def route_by_id(sample, route_id):
    return next(r for r in sample["routes"] if r["id"] == route_id)


def gate_by_id(sample, gate_id):
    return next(g for g in sample["tideGates"] if g["id"] == gate_id)


def gate_deadline(gate, obs_time):
    if obs_time == "ebb":
        return None if gate.get("deadlineEbb") is None else float(gate["deadlineEbb"])
    if obs_time == "flood":
        return None if gate.get("deadlineFlood") is None else float(gate["deadlineFlood"])
    return None


def within_tide_window(cfg, obs_time, arrival):
    win = cfg["tideWindow"]
    if not win or obs_time not in win:
        return True
    w = win[obs_time]
    return w["start"] - TOL <= arrival <= w["end"] + TOL


# ---------------------------------------------------------------- simulation

def simulate_bag(sample, bag, boat, provider_id):
    cfg = voyage_config(sample)
    route = route_by_id(sample, bag["routeId"])
    gate = gate_by_id(sample, bag["gateId"])
    current = current_speed(sample, provider_id, route["id"], bag["obsTime"])
    length = polyline_length(route["points"]) / cfg["distanceScale"]
    eff = float(boat["speed"]) + current
    deadline = gate_deadline(gate, bag["obsTime"])

    receipt = {
        "bagId": bag["id"], "bagName": bag["name"], "routeId": route["id"],
        "boatId": boat["id"], "boatName": boat["name"], "boatClass": boat["class"],
        "providerId": provider_id, "obsTime": bag["obsTime"],
        "urgent": bool(bag.get("urgent")), "overnightAllowed": bool(bag.get("overnightAllowed")),
        "length": r6(length), "boatSpeed": float(boat["speed"]), "current": current,
        "effectiveSpeed": r6(eff), "groundedBelow": cfg["groundedSpeedBelow"],
        "deadline": deadline, "cutoffTide": gate.get("cutoffTide", bag["obsTime"]),
        "arrivalHours": None, "withinTideWindow": None,
        "grounded": False, "late": False, "delivered": False, "reason": "",
    }

    if eff < cfg["groundedSpeedBelow"] - TOL:
        receipt["grounded"] = True
        receipt["reason"] = (
            f"搁浅：有效航速 {receipt['effectiveSpeed']} 低于浅沟阈值 "
            f"{cfg['groundedSpeedBelow']}，船无法通过该河汊。")
        return receipt

    arrival = length / eff * cfg["hoursPerTideUnit"]
    receipt["arrivalHours"] = r6(arrival)
    receipt["withinTideWindow"] = within_tide_window(cfg, bag["obsTime"], arrival)

    if deadline is None:
        receipt["delivered"] = True
        receipt["reason"] = "该潮次截邮闸不接邮，按到点即投处理。"
        return receipt

    if arrival > deadline + TOL:
        receipt["late"] = True
        receipt["reason"] = (
            f"迟件：到点时刻 {receipt['arrivalHours']} 晚于截止时刻 {deadline}。"
            + ("" if bag.get("overnightAllowed") else "该邮袋不容过夜，无法顺延下一潮次。"))
        return receipt

    receipt["delivered"] = True
    receipt["reason"] = f"按时交邮：到点 {receipt['arrivalHours']} ≤ 截止 {deadline}。"
    return receipt


# ---------------------------------------------------------------- strategies

STRATEGIES = [
    ("downstream-first", "顺流优先（常规船配顺流袋）"),
    ("fast-rescue", "快船救逆（快船优先逆潮路）"),
]


def bag_order(sample, strategy_id, provider_id):
    bags = list(sample["bags"])
    if strategy_id == "fast-rescue":
        def key(b):
            cur = current_speed(sample, provider_id, b["routeId"], b["obsTime"])
            return (0 if b.get("urgent") else 1, cur)
        return sorted(bags, key=key)
    return sorted(
        bags,
        key=lambda b: -current_speed(sample, provider_id, b["routeId"], b["obsTime"]),
    )


def pick_boat(available, strategy_id, bag, sample, provider_id):
    if not available:
        return None
    cur = current_speed(sample, provider_id, bag["routeId"], bag["obsTime"])
    standards = [b for b in available if b.get("class") != "fast"]
    fastest_first = sorted(available, key=lambda b: -float(b["speed"]))
    if strategy_id == "fast-rescue":
        if cur < 0 or bag.get("urgent"):
            return fastest_first[0]
        pool = standards or available
        return sorted(pool, key=lambda b: -float(b["speed"]))[0]
    pool = standards or available
    return sorted(pool, key=lambda b: -float(b["speed"]))[0]


def summarize(receipts):
    late = [r["bagId"] for r in receipts if r["late"]]
    grounded = [r["bagId"] for r in receipts if r["grounded"]]
    delivered = [r["bagId"] for r in receipts if r["delivered"]]
    return {
        "bagCount": len(receipts),
        "deliveredCount": len(delivered),
        "lateCount": len(late),
        "groundedCount": len(grounded),
        "lateBagIds": late,
        "groundedBagIds": grounded,
        "deliveredBagIds": delivered,
        "urgentLateBagIds": [r["bagId"] for r in receipts if r["urgent"] and r["late"]],
        "onTimeRate": (len(delivered) / len(receipts)) if receipts else 0.0,
    }


def run_strategy(sample, strategy_id, provider_id):
    pid = provider_id or provider_ids(sample)[0]
    available = [dict(b) for b in sample["boats"]]
    assignments = []
    by_bag = {}
    for bag in bag_order(sample, strategy_id, pid):
        boat = pick_boat(available, strategy_id, bag, sample, pid)
        if boat is None:
            assignments.append({"bagId": bag["id"], "boatId": None, "note": "已无可用船"})
            continue
        available = [b for b in available if b["id"] != boat["id"]]
        assignments.append({"bagId": bag["id"], "boatId": boat["id"], "boatClass": boat["class"]})
        by_bag[bag["id"]] = simulate_bag(sample, bag, boat, pid)
    receipts = [by_bag[b["id"]] for b in sample["bags"] if b["id"] in by_bag]
    return {
        "scenarioId": sample["id"], "strategyId": strategy_id,
        "strategyName": dict(STRATEGIES)[strategy_id], "providerId": pid,
        "assignments": assignments, "receipts": receipts, "summary": summarize(receipts),
    }


def run_all(sample):
    runs = []
    for pid in provider_ids(sample):
        for sid, _ in STRATEGIES:
            runs.append(run_strategy(sample, sid, pid))
    return {
        "scenarioId": sample["id"],
        "providersEquivalent": providers_equivalent(sample),
        "providerDiffs": provider_diffs(sample),
        "runs": runs,
    }


# ---------------------------------------------------------------- golden build

def load_voyage_fixtures():
    out = {}
    for path in sorted(FIXTURE_DIR.glob("voyage-*.json")):
        doc = json.loads(path.read_text(encoding="utf-8"))
        if not str(doc.get("schema", "")).startswith("river-postmark-voyage"):
            continue
        out[doc["id"]] = doc
    return out


def build_golden():
    scenarios = []
    for sample in load_voyage_fixtures().values():
        block = run_all(sample)
        block["name"] = sample["name"]
        scenarios.append(block)
    return {
        "generator": "reference/voyage_reference.py (independent Python oracle)",
        "schema": "voyage-golden/1",
        "scenarios": scenarios,
    }


# ---------------------------------------------------------------- assertions

def property_assertions():
    reports = []

    def check(name, fn):
        try:
            reports.append((True, name, fn()))
        except AssertionError as e:
            reports.append((False, name, str(e)))

    fixtures = load_voyage_fixtures()
    ct, sl = fixtures["countertide"], fixtures["shortline"]

    def t_providers():
        for s in (ct, sl):
            assert providers_equivalent(s), s["id"]
            assert all(d["absDiff"] == 0 for d in provider_diffs(s))
        return "潮候表直读 ↔ 水流推算 水流严格相等"

    check("两个情景：来源提供者互换后水流一致", t_providers)

    def t_downstream():
        r = run_strategy(ct, "downstream-first", provider_ids(ct)[0])
        by = {x["bagId"]: x for x in r["receipts"]}
        assert by["bag-east"]["delivered"] and not by["bag-east"]["late"]
        assert by["bag-west-urgent"]["late"]
        assert by["bag-shoal"]["grounded"]
        return f"东汊按时；西汊迟件 t={by['bag-west-urgent']['arrivalHours']}；浅沟搁浅"

    check("邮线逆潮 · 顺流优先：顺流袋按时、逆潮急件迟、浅沟搁浅", t_downstream)

    def t_rescue():
        r = run_strategy(ct, "fast-rescue", provider_ids(ct)[0])
        by = {x["bagId"]: x for x in r["receipts"]}
        assert by["bag-west-urgent"]["delivered"] and by["bag-north-urgent"]["delivered"]
        assert not by["bag-shoal"]["grounded"]
        assert by["bag-east"]["late"] and not by["bag-east"]["overnightAllowed"]
        return f"两急件按时；东汊顺流袋 t={by['bag-east']['arrivalHours']} 误过 {by['bag-east']['deadline']}"

    check("邮线逆潮 · 快船救逆：急件全救、顺流不过夜袋失约", t_rescue)

    def t_swap():
        ids = provider_ids(ct)
        for sid, _ in STRATEGIES:
            r1 = run_strategy(ct, sid, ids[0])
            r2 = run_strategy(ct, sid, ids[1])
            for a, b in zip(r1["receipts"], r2["receipts"]):
                assert (a["delivered"], a["late"], a["grounded"]) == \
                       (b["delivered"], b["late"], b["grounded"])
                assert a["arrivalHours"] == b["arrivalHours"]
        ids2 = provider_ids(sl)
        q1 = run_strategy(sl, "downstream-first", ids2[0])
        q2 = run_strategy(sl, "downstream-first", ids2[1])
        assert [x["late"] for x in q1["receipts"]] == [x["late"] for x in q2["receipts"]]
        return "两情景 × 两策略：换提供者回条逐条一致"

    check("来源提供者各换一次：迟件/搁浅/到点时刻完全一致", t_swap)

    def t_shortline():
        r = run_strategy(sl, "downstream-first", provider_ids(sl)[0])
        spur = next(x for x in r["receipts"] if x["bagId"] == "bag-spur")
        assert spur["late"]
        rf = run_strategy(sl, "fast-rescue", provider_ids(sl)[0])
        spur_fast = next(x for x in rf["receipts"] if x["bagId"] == "bag-spur")
        assert spur_fast["delivered"]
        return f"短汊常规 {spur['arrivalHours']}>{spur['deadline']}；快船 {spur_fast['arrivalHours']}≤{spur_fast['deadline']}"

    check("短线误过截邮：常规船误过早截邮，快船赶上", t_shortline)

    return reports


def assert_close(a, b, tol=TOL, label=""):
    if isinstance(a, dict):
        assert set(a) == set(b), f"{label}: keys {set(a)} != {set(b)}"
        for k in a:
            assert_close(a[k], b[k], tol, f"{label}.{k}")
    elif isinstance(a, list):
        assert len(a) == len(b), f"{label}: length {len(a)} != {len(b)}"
        for i, (x, y) in enumerate(zip(a, b)):
            assert_close(x, y, tol, f"{label}[{i}]")
    elif isinstance(a, float):
        assert abs(a - b) <= tol, f"{label}: {a!r} != {b!r}"
    else:
        assert a == b, f"{label}: {a!r} != {b!r}"


def main(argv=None):
    parser = argparse.ArgumentParser(description="River-postmark voyage independent oracle")
    parser.add_argument("--write", metavar="PATH")
    parser.add_argument("--check", metavar="PATH")
    args = parser.parse_args(argv)

    if args.write:
        golden = build_golden()
        out = Path(args.write)
        out.write_text(json.dumps(golden, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"[voyage-reference] golden written: {out} ({len(golden['scenarios'])} scenarios)")
        return 0

    if args.check:
        saved = json.loads(Path(args.check).read_text(encoding="utf-8"))
        fresh = build_golden()
        try:
            assert_close(fresh, saved, tol=1e-12, label="voyage-golden")
            print(f"[voyage-reference] golden matches regenerated oracle: {args.check}")
        except AssertionError as e:
            print(f"[voyage-reference] GOLDEN MISMATCH: {e}", file=sys.stderr)
            return 2
        failed = 0
        for ok, name, detail in property_assertions():
            print(f"  [{'PASS' if ok else 'FAIL'}] {name} — {detail}")
            if not ok:
                failed += 1
        if failed:
            return 1
        print("[voyage-reference] all independent assertions passed")
        return 0

    failed = 0
    for ok, name, detail in property_assertions():
        print(f"  [{'PASS' if ok else 'FAIL'}] {name} — {detail}")
        if not ok:
            failed += 1
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
