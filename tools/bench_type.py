#!/usr/bin/env python3
"""打字排程基准：只算计划，不注入键鼠。

用法：
    python tools/bench_type.py            # 1000 字
    python tools/bench_type.py --chars 3000
"""
from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "engine"))

import typeplan  # noqa: E402

PURE = ("整理一份拖了很久的长文档，最难的从来不是打字，而是决定先做什么。"
        "先搭骨架，再填内容，最后才管措辞。骨架没立住就急着润色，往往写到最后又推倒重来。")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--chars", type=int, default=1000)
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()

    text = (PURE * 40)[: max(20, args.chars)]
    print(f"样本：{len(text)} 字（纯中文/标点）\n")
    print(f"{'方案':<10}{'总耗时':>9}{'字/秒':>8}{'词块':>7}{'基础间隔':>9}{'停顿':>8}")
    plans = {}
    for pid in typeplan.PROFILE_IDS:
        t0 = time.perf_counter()
        plan = typeplan.build_plan(text, typeplan.get_profile(pid), seed=args.seed)
        ms = (time.perf_counter() - t0) * 1000
        plans[pid] = plan
        print(f"{pid:<10}{plan.total_ms/1000:>8.2f}s{plan.cps:>8.1f}{plan.chunks:>7}"
              f"{plan.base_gap_ms:>8.1f}ms{plan.pause_total_ms/1000:>7.2f}s"
              f"   (排程 {ms:.1f}ms)")
    print("\n1000 字达标线（预算 = 字数 ÷ (token/s × 1.5) × 1.2）：")
    for tps in (30, 45, 55, 70, 90, 110):
        budget = len(text) / (tps * 1.5) * 1000
        cells = []
        for pid in typeplan.PROFILE_IDS:
            total = plans[pid].total_ms
            cells.append(f"{pid}={'OK' if total <= budget * 1.2 else '超'}")
        print(f"  {tps:>3} tok/s  预算 {budget/1000:5.1f}s  " + "  ".join(cells))
    print("\n20k 字：natural 默认需要 "
          f"{typeplan.build_plan('字' * 20000, typeplan.get_profile('natural'), seed=1).total_ms/1000:.0f}s，"
          "引擎会按 CU_LENS_TYPE_MAX_MS 自动提速并在回执标 accelerated。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
