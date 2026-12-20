# -*- coding: utf-8 -*-
"""第二轮重构测试：CV 两阶段拆分等价性、冷/热共用同一截图分析管线。

运行：
    python -m unittest discover -s test-engine -p "test_see_pipeline.py"
"""
from __future__ import annotations

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parent / "engine"
GOLDEN = HERE.parent / "fixtures" / "golden"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import cv  # noqa: E402
import server as server_mod  # noqa: E402


class CvSplitEquivalenceTest(unittest.TestCase):
    def test_detect_finalize_equals_propose(self):
        page = GOLDEN / "page3.png"
        img = Image.open(page).convert("RGB")
        raw_ocr = json.loads((GOLDEN / "page3.ocr.json").read_text(encoding="utf-8"))
        lines = raw_ocr.get("lines") if isinstance(raw_ocr, dict) else raw_ocr
        for ocr_lines in (None, lines):
            ref = cv.propose(img, max_controls=24, ocr_lines=ocr_lines)
            self.assertTrue(ref, "page3 应能检测出控件")
            detected = cv.detect(img, max_controls=24)
            got = cv.finalize(detected, ocr_lines=ocr_lines, max_controls=24)
            self.assertEqual(ref, got, "detect+finalize 必须与 propose 完全一致")
            # finalize 不能改动 detected（可重复调用）
            got2 = cv.finalize(detected, ocr_lines=ocr_lines, max_controls=24)
            self.assertEqual(ref, got2)

    def test_detect_does_not_depend_on_ocr(self):
        page = GOLDEN / "page3.png"
        img = Image.open(page).convert("RGB")
        a = cv.detect(img, max_controls=8)
        b = cv.detect(img, max_controls=8)
        self.assertEqual(a["candidates"], b["candidates"])
        self.assertEqual((a["width"], a["height"]), img.size)


# ---------------------------------------------------------------------------
# server：冷路径 op_see 与后台热分析共用 _analyze_capture
# ---------------------------------------------------------------------------

W, H = 360, 240
OCR_LINES = [
    {"text": "保存", "x": 100, "y": 78, "w": 42, "h": 24,
     "words": [{"text": "保存", "x": 100, "y": 78, "w": 42, "h": 24}]},
]


def make_ui_image() -> Image.Image:
    img = Image.new("RGB", (W, H), (236, 238, 242))
    draw = ImageDraw.Draw(img)
    # 一个有明显边框和填充的按钮：CV 应能提出候选
    draw.rectangle([40, 62, 220, 122], fill=(245, 246, 250), outline=(20, 20, 20), width=2)
    draw.rectangle([260, 150, 330, 190], fill=(60, 120, 220), outline=(10, 40, 120), width=2)
    return img


class FakeOcr:
    engine_lang = "zh-Hans-CN"
    langs = ["zh-Hans-CN"]

    def __init__(self, result):
        self.result = dict(result)
        self.calls = []

    def recognize(self, path, lang=None):
        self.calls.append((str(path), lang))
        return dict(self.result)

    def close(self):
        pass


class RecordingAudit:
    def __init__(self):
        self.items = []

    def append(self, item):
        self.items.append(item)


class MiniCtx:
    def __init__(self, home, ocr_result):
        self.home = Path(home)
        self.session = "s1"
        self.config = {}
        self.audit = RecordingAudit()
        self.last_shot = None
        self.shot_count = 0
        self.shots_meta = {}
        self.notes = []
        self.anchors = {}
        self.anchor_seq = 0
        self.vis = None
        self.input = None
        self.input_info = {"available": False}
        self.memory = None
        self.hot = None
        self.ocr = FakeOcr(ocr_result)

    def alloc_shot(self):
        self.shot_count += 1
        return self.shot_count


class SeePipelineUnifiedTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cu-lens-see-"))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        self.img = make_ui_image()
        self.ocr_result = {
            "ok": True, "lines": OCR_LINES, "engine_lang": "zh-Hans-CN",
            "ms": 7, "ocr_ms": 5, "scale": 1.0, "width": W, "height": H,
        }
        self.window = {"hwnd": 7, "title": "pipeline", "process": "app", "pid": 1}
        self.screen_rect = {"x": 200, "y": 100, "w": W, "h": H}
        self.screen = {"x": 0, "y": 0, "width": 1920, "height": 1080}

    def _fake_grab(self, target, window, region, include_chrome, screen_info=None):
        return SimpleNamespace(
            image=self.img.copy(), screen_rect=dict(self.screen_rect),
            window=dict(self.window), screen=dict(self.screen), notes=[],
        )

    def test_hot_analyze_matches_cold_op_see(self):
        args = {"target": "foreground", "marks": True, "max_width": 1280,
                "ocr": True, "session": "s1"}
        ctx_cold = MiniCtx(self.tmp / "cold", self.ocr_result)
        with mock.patch.object(server_mod.capture, "grab", self._fake_grab):
            cold = server_mod.op_see(ctx_cold, args)
        self.assertGreaterEqual(len(cold["controls"]), 1, "合成按钮应被 CV 识别")
        self.assertEqual(cold["shot"], 1)
        self.assertEqual(cold["ocr"]["lines"], 1)
        self.assertTrue(any(t.get("text") == "保存" for t in cold["texts"]))

        ctx_hot = MiniCtx(self.tmp / "hot", self.ocr_result)
        workdir = self.tmp / "hot" / "work"
        frame = SimpleNamespace(
            image=self.img.copy(), screen_rect=dict(self.screen_rect),
            window=dict(self.window), screen=dict(self.screen), notes=[],
            target="foreground",
        )
        with mock.patch.object(server_mod, "_hot_ocr_client", lambda _ctx: ctx_hot.ocr):
            res = server_mod._hot_analyze_frame(ctx_hot, frame, args, workdir)
        hot = res["payload"]
        self.assertEqual(hot["shot"], 0, "热分析 payload 的 shot 由热缓存物化时重写")

        for key in ("controls", "texts", "marks", "anchors", "scale", "downsampled",
                    "window", "capture", "screen"):
            self.assertEqual(hot[key], cold[key], "热/冷 payload 字段不一致: %s" % key)
        self.assertEqual(hot["ocr"].get("ok"), cold["ocr"].get("ok"))
        self.assertEqual(hot["ocr"].get("lines"), cold["ocr"].get("lines"))
        self.assertEqual(hot["ocr"].get("ms"), cold["ocr"].get("ms"))
        self.assertEqual(hot["notes"], cold["notes"])

        # 展示图与原图逐字节一致（同一分析管线、确定性编码）
        cold_disp = Path(cold["image"]["path"])
        self.assertEqual((Path(workdir) / "display.png").read_bytes(), cold_disp.read_bytes())
        cold_raw = Path(ctx_cold.shots_meta[1]["raw_path"])
        self.assertEqual((Path(workdir) / "raw.png").read_bytes(), cold_raw.read_bytes())
        self.assertTrue(cold_raw.is_file())

    def test_cold_see_does_not_leave_ocr_temp_files(self):
        ctx = MiniCtx(self.tmp / "cold2", self.ocr_result)
        args = {"target": "foreground", "marks": True, "max_width": 1280, "ocr": True}
        with mock.patch.object(server_mod.capture, "grab", self._fake_grab):
            payload = server_mod.op_see(ctx, args)
        self.assertTrue(payload["ocr"]["ok"])
        tmp_dir = self.tmp / "cold2" / "tmp"
        leftovers = list(tmp_dir.glob("cu-lens-ocr-*")) if tmp_dir.exists() else []
        self.assertEqual(leftovers, [], "OCR 临时输入图应在分析结束前删除")

    def test_cold_see_degrades_when_ocr_raises(self):
        class BoomOcr(FakeOcr):
            def recognize(self, path, lang=None):
                raise RuntimeError("ocr exploded")

        ctx = MiniCtx(self.tmp / "cold3", self.ocr_result)
        ctx.ocr = BoomOcr(self.ocr_result)
        args = {"target": "foreground", "marks": False, "max_width": 1280, "ocr": True}
        with mock.patch.object(server_mod.capture, "grab", self._fake_grab):
            payload = server_mod.op_see(ctx, args)
        self.assertFalse(payload["ocr"]["ok"])
        self.assertIn("ocr exploded", payload["ocr"]["error"])
        self.assertTrue(any("OCR 不可用" in n for n in payload["notes"]))
        self.assertTrue(Path(payload["image"]["path"]).is_file())


if __name__ == "__main__":
    unittest.main()
