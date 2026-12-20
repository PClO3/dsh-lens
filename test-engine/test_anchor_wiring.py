# -*- coding: utf-8 -*-
"""视觉锚点引擎接线单测（see.anchors / probe kind=image / act image|anchor）。

约束：不启动 GUI、不发真实键鼠、不联网。搜索图用 PIL 合成的确定性图案，
capture 用假模块注入；act 用 ``test_actions.MockCtx`` + FakeInput。

运行：
    python -m unittest discover -s test-engine -p "test_anchor_wiring.py"
"""
from __future__ import annotations

import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
ENGINE = PROJECT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import actions as actions_mod  # noqa: E402
import probe as probe_mod  # noqa: E402
import server as server_mod  # noqa: E402
import test_actions as ta  # noqa: E402

# ---------------------------------------------------------------------------
# 合成画面：一块高对比图案（文字块效果），平移/复制都按像素可控
# ---------------------------------------------------------------------------

W, H = 560, 380
CAP = {"x": 30, "y": 40}
PATTERN_W, PATTERN_H = 90, 40
PATTERN_RAW = (180, 120)          # 图案在 raw 图里的左上角
BOX = {"x": CAP["x"] + PATTERN_RAW[0], "y": CAP["y"] + PATTERN_RAW[1],
       "w": PATTERN_W, "h": PATTERN_H}


def _draw_pattern(draw, x0, y0):
    draw.rectangle([x0, y0, x0 + 90, y0 + 40], fill=(30, 30, 30))
    draw.rectangle([x0 + 8, y0 + 8, x0 + 28, y0 + 20], fill=(248, 248, 248))
    draw.rectangle([x0 + 36, y0 + 8, x0 + 70, y0 + 16], fill=(120, 120, 120))
    draw.rectangle([x0 + 60, y0 + 22, x0 + 84, y0 + 34], fill=(200, 80, 40))
    draw.line([x0 + 8, y0 + 32, x0 + 82, y0 + 32], fill=(200, 60, 60), width=3)


def panel(dx=0, second_copy=False, blank=False):
    """背景纯色 + 一块图案；dx 平移图案，second_copy 在 +200px 处再放一份。"""
    image = Image.new("RGB", (W, H), (250, 250, 250))
    if blank:
        return image
    draw = ImageDraw.Draw(image)
    _draw_pattern(draw, PATTERN_RAW[0] + dx, PATTERN_RAW[1])
    if second_copy:
        _draw_pattern(draw, PATTERN_RAW[0] + 200, PATTERN_RAW[1])
    return image


class CanvasCapture:
    """按帧序列返回 PIL 图的 capture 替身（1:1 物理像素，可带偏移）。"""

    def __init__(self, frames, rect=None, window=None):
        self.frames = list(frames)
        self.rect = dict(rect or CAP)
        self.window = window
        self.index = 0
        self.calls = []

    def grab(self, target, window=None, region=None, include_chrome=False, screen_info=None):
        self.calls.append({"target": target, "window": window, "region": region})
        image = self.frames[min(self.index, len(self.frames) - 1)]
        self.index += 1
        if target == "screen" and isinstance(region, dict):
            rect = {"x": int(region["x"]), "y": int(region["y"]),
                    "w": int(region["w"]), "h": int(region["h"])}
        else:
            rect = dict(self.rect, w=image.width, h=image.height)
        return SimpleNamespace(image=image, screen_rect=rect, window=self.window,
                               screen={"x": 0, "y": 0, "width": 1920, "height": 1080},
                               notes=[])


# ---------------------------------------------------------------------------
# 基类
# ---------------------------------------------------------------------------

class _Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cu-lens-anchor-"))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        patcher = mock.patch.dict(os.environ, {"CU_LENS_FAKE_INPUT": "1"}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)

    def use_capture(self, fake):
        patcher = mock.patch.object(server_mod.capture, "grab", fake.grab)
        patcher.start()
        self.addCleanup(patcher.stop)
        return fake

    def make_ctx(self, session="s1"):
        ctx = server_mod.Ctx(self.tmp, session)
        self.addCleanup(ctx.close)
        return ctx

    def see(self, ctx, capture, session="s1", **extra):
        self.use_capture(capture)
        args = {"ocr": False, "session": session}
        args.update(extra)
        return server_mod.op_see(ctx, args)


# ---------------------------------------------------------------------------
# 1) see.anchors：原位 / 平移
# ---------------------------------------------------------------------------

class SeeAnchorsTest(_Base):
    def test_anchor_found_in_place(self):
        ctx = self.make_ctx()
        first = self.see(ctx, CanvasCapture([panel()]))
        self.assertEqual(first["anchors"], [])
        second = self.see(ctx, CanvasCapture([panel(0)]),
                          anchors=[{"id": "a1", "shot": first["shot"], **BOX}])
        anchors = second["anchors"]
        self.assertEqual(len(anchors), 1, anchors)
        item = anchors[0]
        self.assertTrue(item["found"], item)
        self.assertGreaterEqual(item["score"], 0.99)
        self.assertEqual(item["moved"], {"dx": 0, "dy": 0})
        self.assertEqual((item["x"], item["y"], item["w"], item["h"]),
                         (BOX["x"], BOX["y"], BOX["w"], BOX["h"]))
        # 注册表：同会话、屏幕坐标
        entry = ctx.anchors["a1"]
        self.assertEqual(entry["session"], "s1")
        self.assertEqual(entry["shot"], first["shot"])
        self.assertEqual(entry["box"], {"x": BOX["x"], "y": BOX["y"], "w": BOX["w"], "h": BOX["h"]})

    def test_anchor_moved_right_by_20(self):
        ctx = self.make_ctx()
        first = self.see(ctx, CanvasCapture([panel()]))
        second = self.see(ctx, CanvasCapture([panel(dx=20)]),
                          anchors=[{"id": "a1", "shot": first["shot"], **BOX}])
        item = second["anchors"][0]
        self.assertTrue(item["found"], item)
        self.assertGreaterEqual(item["score"], 0.99)
        self.assertEqual(item["moved"]["dy"], 0)
        self.assertAlmostEqual(item["moved"]["dx"], 20, delta=2)
        self.assertAlmostEqual(item["x"], BOX["x"] + 20, delta=2)

    def test_anchor_default_shot_is_previous_see(self):
        ctx = self.make_ctx()
        self.see(ctx, CanvasCapture([panel()]))
        # 不传 shot → 用本次 see 之前的 last_shot（shot 1）
        second = self.see(ctx, CanvasCapture([panel(0)]), anchors=[dict(BOX)])
        item = second["anchors"][0]
        self.assertEqual(item["id"], "a1")
        self.assertEqual(item["shot"], 1)
        self.assertTrue(item["found"], item)

    def test_missing_shot_metadata_is_per_anchor_error(self):
        ctx = self.make_ctx()
        self.see(ctx, CanvasCapture([panel()]))
        second = self.see(ctx, CanvasCapture([panel()]),
                          anchors=[{"shot": 999, **BOX}])
        item = second["anchors"][0]
        self.assertFalse(item["found"])
        self.assertIsNone(item["score"])
        self.assertEqual(item["error"]["code"], "not_found")
        self.assertEqual(ctx.anchors, {})

    def test_evicted_shot_metadata_is_not_found(self):
        ctx = self.make_ctx()
        first = self.see(ctx, CanvasCapture([panel()]))
        # 模拟元数据轮转/淘汰：shot 1 已不在 shots_meta 里
        ctx.shots_meta.clear()
        second = self.see(ctx, CanvasCapture([panel()]),
                          anchors=[{"shot": first["shot"], **BOX}])
        item = second["anchors"][0]
        self.assertFalse(item["found"])
        self.assertEqual(item["error"]["code"], "not_found")
        self.assertIn("过期", item["error"]["message"])

    def test_shots_meta_keeps_only_20(self):
        ctx = self.make_ctx()
        self.see(ctx, CanvasCapture([panel()]))
        for old in range(100, 120):
            ctx.shots_meta[old] = {"capture": dict(CAP), "raw_path": "nope.png",
                                   "session": "s1", "target": "foreground"}
        server_mod._trim_shots_meta(ctx)
        self.assertEqual(len(ctx.shots_meta), server_mod.SHOTS_META_LIMIT)
        self.assertNotIn(1, ctx.shots_meta)
        self.assertIn(119, ctx.shots_meta)

    def test_cross_session_anchor_is_not_found(self):
        ctx = self.make_ctx(session="s1")
        first = self.see(ctx, CanvasCapture([panel()]), session="s1")
        second = self.see(ctx, CanvasCapture([panel()]), session="s2",
                          anchors=[{"shot": first["shot"], **BOX}])
        item = second["anchors"][0]
        self.assertFalse(item["found"])
        self.assertEqual(item["error"]["code"], "not_found")
        self.assertIn("会话", item["error"]["message"])

    def test_template_out_of_bounds_is_per_anchor_error(self):
        ctx = self.make_ctx()
        first = self.see(ctx, CanvasCapture([panel()]))
        bad = {"x": 99999, "y": 99999, "w": 40, "h": 20, "shot": first["shot"]}
        second = self.see(ctx, CanvasCapture([panel()]), anchors=[bad])
        item = second["anchors"][0]
        self.assertFalse(item["found"])
        self.assertIn(item["error"]["code"], ("bad_args", "not_found"))


# ---------------------------------------------------------------------------
# 2) probe kind=image
# ---------------------------------------------------------------------------

class ProbeImageTest(_Base):
    def setUp(self):
        super().setUp()
        self.ctx = self.make_ctx()
        first = self.see(self.ctx, CanvasCapture([panel()]))
        self.shot = first["shot"]
        self.addCleanup(probe_mod._overrides.clear)
        probe_mod._overrides["win32"] = ta.FakeWin32()

    def probe(self, frames, **args):
        fake = CanvasCapture(frames)
        probe_mod._overrides["capture"] = fake
        payload = {"kind": "image", "shot": self.shot, "box": dict(BOX)}
        payload.update(args)
        return probe_mod.run(self.ctx, payload), fake

    def test_probe_image_hit(self):
        result, fake = self.probe([panel(dx=20)])
        self.assertEqual(result["count"], 1, result)
        best = result["best"]
        self.assertGreaterEqual(best["score"], 0.99)
        self.assertAlmostEqual(best["x"], BOX["x"] + 20, delta=2)
        self.assertAlmostEqual(best["y"], BOX["y"], delta=2)
        self.assertEqual(result["threshold"], 0.72)
        # 重新截图，但不落盘（shots 目录只有第一张 see 的图）
        self.assertTrue(fake.calls)
        raws = list((self.ctx.home / "shots" / "raw").glob("shot-*.png"))
        self.assertEqual(len(raws), 1)

    def test_probe_image_region_limits_search(self):
        # 两份相同图案：默认 region 只看 box 附近；限定 region 才命中第二份
        result, _ = self.probe([panel(second_copy=True)],
                               region={"x": BOX["x"] + 180, "y": BOX["y"] - 20,
                                       "w": 130, "h": 80})
        self.assertEqual(result["count"], 1, result)
        self.assertAlmostEqual(result["best"]["x"], BOX["x"] + 200, delta=2)

    def test_probe_image_negative_control(self):
        result, _ = self.probe([panel(blank=True)])
        self.assertEqual(result["matches"], [])
        self.assertIsNone(result["best"])
        self.assertEqual(result["count"], 0)

    def test_probe_image_missing_shot_is_not_found(self):
        fake = CanvasCapture([panel()])
        probe_mod._overrides["capture"] = fake
        with self.assertRaises(probe_mod.ProbeError) as cm:
            probe_mod.run(self.ctx, {"kind": "image", "shot": 999, "box": dict(BOX)})
        self.assertEqual(cm.exception.code, "not_found")
        self.assertEqual(fake.calls, [])

    def test_probe_image_cross_session_is_not_found(self):
        fake = CanvasCapture([panel()])
        probe_mod._overrides["capture"] = fake
        with self.assertRaises(probe_mod.ProbeError) as cm:
            probe_mod.run(self.ctx, {"kind": "image", "shot": self.shot,
                                     "box": dict(BOX), "session": "s2"})
        self.assertEqual(cm.exception.code, "not_found")

    def test_probe_image_requires_box(self):
        probe_mod._overrides["capture"] = CanvasCapture([panel()])
        with self.assertRaises(ValueError):
            probe_mod.run(self.ctx, {"kind": "image", "shot": self.shot})

    def test_probe_status_reports_anchors(self):
        self.ctx.anchors["a1"] = {"shot": self.shot, "box": dict(BOX),
                                  "session": "s1", "created": 1.0}
        status = probe_mod.run(self.ctx, {"kind": "status"})
        self.assertEqual(status["anchors"]["count"], 1)
        self.assertEqual(status["anchors"]["ids"], ["a1"])


# ---------------------------------------------------------------------------
# 3) act：image / anchor 目标
# ---------------------------------------------------------------------------

class ActImageAnchorTest(_Base):
    def setUp(self):
        super().setUp()
        self.raw_path = self.tmp / "raw.png"
        panel().save(str(self.raw_path))
        self.capture = CanvasCapture([panel(0)])
        self.ctx = ta.MockCtx(self.tmp, capture=self.capture)
        self.ctx.session = "test-session"
        self.ctx.shots_meta = {
            1: {"capture": dict(CAP), "target": "foreground", "window": None,
                "raw_path": str(self.raw_path), "session": "test-session", "ts": 1.0},
        }
        self.ctx.anchors = {}

    def run_act(self, action):
        return actions_mod.run(self.ctx, {"actions": [action], "settle_ms": 0})

    def test_act_click_image(self):
        payload = self.run_act({"action": "click", "image": {"shot": 1, "box": dict(BOX)}})
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["target"]["kind"], "image")
        self.assertEqual(result["target"]["shot"], 1)
        center = (BOX["x"] + BOX["w"] // 2, BOX["y"] + BOX["h"] // 2)
        self.assertEqual((result["target"]["x"], result["target"]["y"]), center)
        self.assertEqual(result["target"]["box"], dict(BOX))
        clicks = [e for e in self.ctx.input.events if e.get("type") == "click"]
        self.assertEqual(len(clicks), 1)
        self.assertEqual((clicks[0]["x"], clicks[0]["y"]), center)
        self.assertEqual(result["cursor"], {"x": center[0], "y": center[1]})

    def test_act_click_anchor_registered(self):
        self.ctx.anchors["a1"] = {"shot": 1, "box": dict(BOX), "session": "test-session",
                                  "created": 1.0, "score": 0.99, "window": None}
        payload = self.run_act({"action": "click", "anchor": "a1"})
        self.assertTrue(payload["ok"], payload)
        target = payload["results"][0]["target"]
        self.assertEqual(target["kind"], "anchor")
        self.assertEqual(target["id"], "a1")
        self.assertEqual((target["x"], target["y"]),
                         (BOX["x"] + BOX["w"] // 2, BOX["y"] + BOX["h"] // 2))
        self.assertEqual(len([e for e in self.ctx.input.events if e["type"] == "click"]), 1)

    def test_act_anchor_missing_after_delete(self):
        self.ctx.anchors["a1"] = {"shot": 1, "box": dict(BOX), "session": "test-session",
                                  "created": 1.0, "score": 0.99}
        del self.ctx.anchors["a1"]
        payload = self.run_act({"action": "click", "anchor": "a1"})
        self.assertFalse(payload["ok"])
        result = payload["results"][0]
        self.assertEqual(result["error"]["code"], "not_found")
        self.assertEqual(self.ctx.input.events, [])
        self.assertEqual(self.capture.calls, [])

    def test_act_anchor_cross_session_is_not_found(self):
        self.ctx.anchors["a1"] = {"shot": 1, "box": dict(BOX), "session": "other",
                                  "created": 1.0, "score": 0.99}
        payload = self.run_act({"action": "click", "anchor": "a1"})
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["results"][0]["error"]["code"], "not_found")
        self.assertEqual(self.ctx.input.events, [])

    def test_act_image_no_match_no_input(self):
        self.capture.frames = [panel(blank=True)]
        payload = self.run_act({"action": "click", "image": {"shot": 1, "box": dict(BOX)}})
        self.assertFalse(payload["ok"])
        error = payload["results"][0]["error"]
        self.assertEqual(error["code"], "not_found")
        self.assertIn("best_score", error["detail"])
        self.assertIn("threshold", error["detail"])
        self.assertEqual(self.ctx.input.events, [])

    def test_act_image_cross_session_is_not_found(self):
        self.ctx.shots_meta[1]["session"] = "other"
        payload = self.run_act({"action": "click", "image": {"shot": 1, "box": dict(BOX)}})
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["results"][0]["error"]["code"], "not_found")
        self.assertEqual(self.ctx.input.events, [])

    def test_act_image_precheck_still_applies(self):
        """非 FakeInput 后端仍走 _precheck_pointer（不得因新目标类型绕过 R1-05）。"""
        inner = ta.input_mod.FakeInput()

        class RealishInput:
            name = "real"
            available = True

            def cursor(self):
                return inner.cursor()

            def click(self, x, y):
                return inner.click(x, y)

        self.ctx.input = RealishInput()
        payload = self.run_act({"action": "click", "image": {"shot": 1, "box": dict(BOX)}})
        self.assertFalse(payload["ok"])
        self.assertIn(payload["results"][0]["error"]["code"],
                      ("foreground_required", "engine_error"))
        self.assertEqual(inner.events, [])


# ---------------------------------------------------------------------------
# 4) 参数错误
# ---------------------------------------------------------------------------

class AnchorArgsValidationTest(_Base):
    def assert_bad_action(self, action):
        capture = CanvasCapture([panel()])
        ctx = ta.MockCtx(self.tmp, capture=capture)
        ctx.shots_meta = {1: {"capture": dict(CAP), "target": "foreground", "window": None,
                              "raw_path": str(self.tmp / "raw.png"), "session": "test-session"}}
        with self.assertRaises(ValueError):
            actions_mod.run(ctx, {"actions": [action], "settle_ms": 0})
        self.assertEqual(ctx.input.events, [])
        self.assertEqual(capture.calls, [])

    def test_image_missing_box(self):
        self.assert_bad_action({"action": "click", "image": {"shot": 1}})

    def test_image_and_anchor_together(self):
        self.assert_bad_action({"action": "click", "anchor": "a1",
                                "image": {"shot": 1, "box": dict(BOX)}})

    def test_image_scales_out_of_range(self):
        self.assert_bad_action({"action": "click",
                                "image": {"shot": 1, "box": dict(BOX), "scales": [3.0]}})

    def test_image_min_score_out_of_range(self):
        self.assert_bad_action({"action": "click",
                                "image": {"shot": 1, "box": dict(BOX), "min_score": 0.1}})

    def test_empty_anchor(self):
        self.assert_bad_action({"action": "click", "anchor": "  "})

    def test_anchor_with_xy_mixed(self):
        self.assert_bad_action({"action": "click", "anchor": "a1", "x": 1, "y": 2})

    def test_see_anchors_over_limit(self):
        ctx = self.make_ctx()
        items = [{"id": "a%d" % i, **BOX} for i in range(9)]
        with self.assertRaises(server_mod.EngineError) as cm:
            server_mod.op_see(ctx, {"ocr": False, "anchors": items})
        self.assertEqual(cm.exception.code, "bad_args")

    def test_see_anchors_missing_wh(self):
        ctx = self.make_ctx()
        with self.assertRaises(server_mod.EngineError) as cm:
            server_mod.op_see(ctx, {"ocr": False, "anchors": [{"x": 1, "y": 2}]})
        self.assertEqual(cm.exception.code, "bad_args")
        # 结构错误在截图前就拒绝：没有产生 shot
        self.assertEqual(ctx.shot_count, 0)

    def test_error_message_lists_all_six_kinds(self):
        ctx = ta.MockCtx(self.tmp)
        with self.assertRaises(ValueError) as cm:
            actions_mod.run(ctx, {"actions": [{"action": "click"}], "settle_ms": 0})
        message = str(cm.exception)
        for kind in ("mark", "find", "x+y", "ix+iy", "image", "anchor"):
            self.assertIn(kind, message)


if __name__ == "__main__":
    unittest.main()
