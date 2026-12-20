# -*- coding: utf-8 -*-
"""typeplan 单测：词块切分、节奏、速度目标。不注入键鼠。"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent
ENGINE = PROJECT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import typeplan  # noqa: E402

PURE = ("整理一份拖了很久的长文档，最难的从来不是打字，而是决定先做什么。"
        "先搭骨架，再填内容，最后才管措辞。骨架没立住就急着润色，往往写到最后又推倒重来。") * 20


class TypePlanTest(unittest.TestCase):
    def test_profiles_exist(self):
        self.assertEqual(set(typeplan.PROFILE_IDS),
                         {"natural", "balanced", "swift", "turbo"})
        self.assertEqual(typeplan.get_profile().id, "swift", "默认必须是用户选定的快枪手")
        with self.assertRaises(ValueError):
            typeplan.get_profile("nope")

    def test_chunks_reconstruct_text(self):
        rng = typeplan.random.Random(7)
        chunks = typeplan.split_chunks(PURE, rng, typeplan.get_profile("swift").chunk_weights)
        self.assertEqual("".join(s for s, _ in chunks), PURE)
        self.assertGreater(len(chunks), 100)

    def test_swift_hits_target_speed(self):
        plan = typeplan.build_plan(PURE[:1000], typeplan.get_profile("swift"), seed=7)
        self.assertAlmostEqual(plan.cps, 90, delta=9)
        self.assertGreater(plan.pause_total_ms, 0)
        self.assertGreater(plan.chunks, 100)
        self.assertTrue(plan.target_met, plan.to_dict())

    def test_turbo_is_much_faster(self):
        text = PURE[:1000]
        swift = typeplan.build_plan(text, typeplan.get_profile("swift"), seed=7)
        turbo = typeplan.build_plan(text, typeplan.get_profile("turbo"), seed=7)
        self.assertLess(turbo.total_ms, swift.total_ms * 0.25)
        self.assertGreater(turbo.cps, 1500)
        self.assertLess(turbo.pause_total_ms, swift.pause_total_ms)

    def test_events_monotonic(self):
        for pid in typeplan.PROFILE_IDS:
            plan = typeplan.build_plan(PURE[:500], typeplan.get_profile(pid), seed=11)
            ts = [t for t, _ in plan.events]
            self.assertEqual(ts, sorted(ts), pid)
            self.assertLessEqual(plan.typing_ms, plan.total_ms, pid)

    def test_cps_override_faster(self):
        text = PURE[:800]
        slow = typeplan.build_plan(text, typeplan.get_profile("swift"), seed=3, target_cps=60)
        fast = typeplan.build_plan(text, typeplan.get_profile("swift"), seed=3, target_cps=240)
        self.assertLess(fast.total_ms, slow.total_ms)
        self.assertGreater(fast.base_gap_ms, 0)

    def test_newline_is_own_chunk(self):
        rng = typeplan.random.Random(1)
        chunks = typeplan.split_chunks("第一行\n第二行", rng, {2: 1.0})
        self.assertIn(("\n", "newline"), chunks)
        self.assertEqual("".join(s for s, _ in chunks), "第一行\n第二行")

    def test_ascii_words_kept_whole(self):
        rng = typeplan.random.Random(1)
        chunks = typeplan.split_chunks("hello world 123", rng, {2: 1.0})
        self.assertIn(("hello ", "ascii"), chunks)
        self.assertIn(("world ", "ascii"), chunks)
        self.assertIn(("123", "ascii"), chunks)


if __name__ == "__main__":
    unittest.main()
