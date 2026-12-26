# -*- coding: utf-8 -*-
"""v1.14.0 速度与「分析全量 / 视图投影分离」专项测试。

运行：
    python -m unittest discover -s test-engine -p "test_speed_opt.py"
"""
from __future__ import annotations

import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parent / "engine"
for p in (str(ENGINE), str(HERE)):
    if p not in sys.path:
        sys.path.insert(0, p)

import actions as actions_mod  # noqa: E402
import ocr_client as ocr_client_mod  # noqa: E402
import probe as probe_mod  # noqa: E402
import server as server_mod  # noqa: E402

from test_actions import (  # noqa: E402
    BaseCase, FakeImage, FakeOCR, FakeWin32, make_shot, make_window,
)
from test_see_pipeline import MiniCtx  # noqa: E402


# ---------------------------------------------------------------------------
# 1) recognize_image：预缩不放大 / 坐标还原 / BMP→PNG 单次重试 / 临时文件清理
# ---------------------------------------------------------------------------

class _ScriptedOcr:
    engine_lang = "zh-Hans-CN"

    def __init__(self, fn):
        self.fn = fn
        self.paths = []
        self.kwargs = []

    def recognize(self, path, **kwargs):
        self.paths.append(str(path))
        self.kwargs.append(kwargs)
        return self.fn(str(path))


def _ok_lines(lines):
    return {"ok": True, "lines": lines, "engine_lang": "zh-Hans-CN", "ms": 5}


class RecognizeImageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cu-lens-ri-"))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)

    def test_wide_image_prescaled_and_coords_restored(self):
        img = Image.new("RGB", (3000, 1500), (255, 255, 255))

        def _fn(path):
            self.assertTrue(path.endswith(".bmp"), path)
            with Image.open(path) as im:
                self.assertEqual(im.size, (2048, 1024))
            return _ok_lines([{"text": "你好", "x": 10, "y": 20, "w": 40, "h": 30}])

        client = _ScriptedOcr(_fn)
        res = ocr_client_mod.recognize_image(client, img, lang="zh-Hans-CN", max_width=2048, tmp_dir=self.tmp)
        self.assertTrue(res["ok"])
        line = res["lines"][0]
        ratio = 3000.0 / 2048.0
        self.assertAlmostEqual(line["x"], 10 * ratio, delta=0.2)
        self.assertAlmostEqual(line["y"], 20 * ratio, delta=0.2)
        self.assertAlmostEqual(line["w"], 40 * ratio, delta=0.2)
        self.assertAlmostEqual(line["h"], 30 * ratio, delta=0.2)
        self.assertEqual(list(self.tmp.glob("*")), [], "临时文件必须清理干净")

    def test_default_does_not_prescale_keeps_100pct_original_pixels(self):
        img = Image.new("RGB", (2880, 1704), (255, 255, 255))

        def _fn(path):
            with Image.open(path) as im:
                self.assertEqual(im.size, (2880, 1704), "默认不得预缩丢召回（max_dimension 由 PS 端原生处理）")
            return _ok_lines([{"text": "小字", "x": 11, "y": 22, "w": 33, "h": 14}])

        client = _ScriptedOcr(_fn)
        res = ocr_client_mod.recognize_image(client, img, lang="zh-Hans-CN", tmp_dir=self.tmp)
        self.assertTrue(res["ok"])
        self.assertEqual(res["lines"][0]["x"], 11)
        self.assertEqual(res["lines"][0]["y"], 22)
        self.assertEqual(list(self.tmp.glob("*")), [])

    def test_small_image_not_upscaled(self):
        img = Image.new("RGB", (800, 600), (255, 255, 255))

        def _fn(path):
            with Image.open(path) as im:
                self.assertEqual(im.size, (800, 600))
            return _ok_lines([{"text": "A", "x": 5, "y": 6, "w": 7, "h": 8}])

        client = _ScriptedOcr(_fn)
        res = ocr_client_mod.recognize_image(client, img, tmp_dir=self.tmp)
        self.assertEqual(res["lines"][0], {"text": "A", "x": 5.0, "y": 6.0, "w": 7.0, "h": 8.0})
        self.assertEqual(list(self.tmp.glob("*")), [])

    def test_bmp_failure_retries_png_once(self):
        img = Image.new("RGBA", (500, 400), (255, 255, 255, 128))
        seen = []

        def _fn(path):
            suffix = Path(path).suffix.lower()
            seen.append(suffix)
            if suffix == ".bmp":
                return {"ok": False, "error": "bmp rejected"}
            with Image.open(path) as im:
                self.assertEqual(im.mode, "RGB")
            return _ok_lines([{"text": "PNG", "x": 1, "y": 2, "w": 3, "h": 4}])

        client = _ScriptedOcr(_fn)
        res = ocr_client_mod.recognize_image(client, img, tmp_dir=self.tmp)
        self.assertTrue(res["ok"])
        self.assertEqual(seen, [".bmp", ".png"])
        self.assertEqual(list(self.tmp.glob("*")), [])

    def test_exception_raised_once_without_retry_and_cleans_temp(self):
        img = Image.new("RGB", (640, 480), (255, 255, 255))

        def _fn(_path):
            raise RuntimeError("ocr crashed")

        client = _ScriptedOcr(_fn)
        with self.assertRaisesRegex(RuntimeError, "ocr crashed"):
            ocr_client_mod.recognize_image(client, img, tmp_dir=self.tmp)
        self.assertEqual(len(client.paths), 1, "抛异常不应重复重试")
        self.assertEqual(list(self.tmp.glob("*")), [])

    def test_non_pil_fake_image_and_no_lang_kwarg_supported(self):
        fake_img = FakeImage(200, 120)  # 只有 width/height/save，没有 size/mode/resize

        class LegacyOcr:
            engine_lang = "zh-Hans-CN"

            def __init__(self):
                self.calls = []

            def recognize(self, path):  # 不接受 lang 关键字
                self.calls.append(str(path))
                self.assert_png(path)

            @staticmethod
            def assert_png(path):
                assert str(path).endswith(".png"), path

        client = LegacyOcr()
        # 返回 list 也兼容；这里用 lambda 返回 list
        class ListLegacyOcr:
            def recognize(self, path):
                client.calls.append(str(path))
                assert str(path).endswith(".png")
                return [{"text": "旧接口", "x": 1, "y": 2, "w": 3, "h": 4}]

        res = ocr_client_mod.recognize_image(ListLegacyOcr(), fake_img, lang="zh-Hans-CN", tmp_dir=self.tmp)
        self.assertTrue(res["ok"])
        self.assertEqual(len(res["lines"]), 1)
        self.assertEqual(len(client.calls), 1)
        self.assertEqual(list(self.tmp.glob("*")), [])


# ---------------------------------------------------------------------------
# 2) find / probe find：搜全量 all_texts、未命中补一次快速 OCR、near 消歧
# ---------------------------------------------------------------------------

class _NearRecordingFind:
    def __init__(self):
        self.calls = []

    @staticmethod
    def normalize(value):
        return "".join(str(value or "").split())

    def search(self, lines, query, near=None, limit=10):
        self.calls.append({"query": query, "lines": len(lines or []), "near": near})
        hits = []
        for line in lines or []:
            if self.normalize(query) in self.normalize(line.get("text")):
                item = dict(line)
                item.setdefault("score", 1.0)
                hits.append(item)
        return hits[:limit]


class FindAllTextsTest(BaseCase):
    def _shot_with_all_texts(self):
        # texts 只放 1 行（模拟视图截断后的 texts），all_texts 放全量 35 行
        view_texts = [{"text": "标题栏", "x": 10, "y": 10, "w": 60, "h": 20}]
        all_texts = [{"text": f"普通文字{i}", "x": 20 + i * 5, "y": 40 + i * 12,
                      "w": 80, "h": 22} for i in range(34)]
        hidden = {"text": "深藏列表入口", "x": 420, "y": 300, "w": 120, "h": 30}
        all_texts.append(hidden)
        shot = make_shot(texts=view_texts, window=make_window())
        shot["all_texts"] = all_texts
        shot["ts"] = time.time()
        return shot

    def test_find_searches_all_texts_without_recapture_or_ocr(self):
        shot = self._shot_with_all_texts()
        ctx = self.ctx(last_shot=shot, ocr_lines=[{"text": "不应被用到", "x": 1, "y": 1, "w": 10, "h": 10}])
        target, _win, err = actions_mod._solve_find(ctx, {"find": "深藏列表入口"}, session=ctx.session)
        self.assertIsNone(err)
        self.assertEqual(target["source"], "last_shot")
        self.assertEqual(target["x"], 420 + 60)
        self.assertEqual(target["y"], 300 + 15)
        self.assertEqual(ctx.ocr.calls, [], "all_texts 命中时不应再跑 OCR")
        self.assertEqual(ctx.capture_mod.calls, [], "all_texts 命中时不应再截图")

    def test_find_falls_back_to_one_fresh_ocr_when_last_shot_misses(self):
        shot = self._shot_with_all_texts()
        ctx = self.ctx(last_shot=shot,
                       ocr_lines=[{"text": "刚弹出来的按钮", "x": 500, "y": 200, "w": 140, "h": 32}])
        target, _win, err = actions_mod._solve_find(ctx, {"find": "刚弹出来的按钮"}, session=ctx.session)
        self.assertIsNone(err, target)
        self.assertEqual(target["source"], "ocr")
        self.assertEqual(target["x"], 570)
        self.assertEqual(len(ctx.ocr.calls), 1, "last_shot 未命中只补一次 OCR")
        self.assertEqual(len(ctx.capture_mod.calls), 1)

    def test_find_near_forwarded_and_fallback_sort(self):
        shot = self._shot_with_all_texts()
        # 两个同名文字，一近一远
        shot["all_texts"].append({"text": "确定", "x": 100, "y": 100, "w": 60, "h": 24})
        shot["all_texts"].append({"text": "确定", "x": 900, "y": 500, "w": 60, "h": 24})
        ctx = self.ctx(last_shot=shot)
        rec_find = _NearRecordingFind()
        ctx.find_mod = rec_find
        target, _win, err = actions_mod._solve_find(
            ctx, {"find": "确定", "near": [920, 510]}, session=ctx.session)
        self.assertIsNone(err)
        self.assertEqual(rec_find.calls[0]["near"], [920.0, 510.0])
        self.assertEqual(target["x"], 930, "给了 near 应直接选最近候选，不返回 ambiguous")
        # 用真实 find 模块也一次命中（不靠 match_index）
        import find as real_find
        ctx.find_mod = real_find
        t_real, _w, e_real = actions_mod._solve_find(
            ctx, {"find": "确定", "near": [920, 510]}, session=ctx.session)
        self.assertIsNone(e_real, t_real)
        self.assertEqual(t_real["x"], 930)
        # 朴素降级路径（find 模块无 search 时）也按 near 排序
        ctx.find_mod = object()
        matches, err2 = actions_mod._find_search(ctx, shot["all_texts"], "确定", near=[920.0, 510.0])
        self.assertIsNone(err2)
        self.assertAlmostEqual(matches[0]["x"], 900)

    def test_probe_find_uses_all_texts_then_fresh_ocr(self):
        shot = self._shot_with_all_texts()
        fresh_lines = [{"text": "probe新文字", "x": 640, "y": 120, "w": 100, "h": 24}]
        fake_capture_mod = SimpleNamespace()
        cap_calls = []

        def _grab(target, window, region, include_chrome, screen_info=None):
            cap_calls.append(target)
            return SimpleNamespace(image=FakeImage(200, 200), screen_rect={"x": 0, "y": 0, "w": 200, "h": 200},
                                   window=make_window(), screen={"width": 1920, "height": 1080})

        fake_capture_mod.grab = _grab
        fake_w32 = FakeWin32()
        overrides = {
            "capture": fake_capture_mod,
            "find": _NearRecordingFind(),
            "win32": fake_w32,
            "ocr_client": ocr_client_mod,
        }
        ctx = SimpleNamespace(home=self.tmp, session="test-session", last_shot=shot,
                              ocr=FakeOCR(fresh_lines), config={}, audit=None)
        with mock.patch.dict(probe_mod._overrides, overrides, clear=False):
            r1 = probe_mod.run(ctx, {"kind": "find", "query": "深藏列表入口", "session": "test-session"})
            self.assertEqual(r1["scope"], "last_shot")
            self.assertEqual(r1["count"], 1)
            self.assertEqual(cap_calls, [], "probe 命中 last_shot.all_texts 不应截图")

            r2 = probe_mod.run(ctx, {"kind": "find", "query": "probe新文字", "session": "test-session"})
            self.assertEqual(r2["scope"], "ocr", "last_shot 未命中应回退新鲜 OCR")
            self.assertEqual(r2["count"], 1)
            self.assertEqual(len(cap_calls), 1)


# ---------------------------------------------------------------------------
# 3) focus_window：hwnd 定位、include_hidden、旧签名 TypeError 回退
# ---------------------------------------------------------------------------

class FocusWindowSpeedTest(BaseCase):
    def test_focus_by_hwnd_with_legacy_find_window_typeerror_fallback(self):
        fg = make_window(hwnd=100, title="DSH", process="dsh")
        hidden_win = make_window(hwnd=555, title="微信", process="wechat", foreground=False)
        hidden_win["visible"] = False
        w32 = FakeWin32(foreground=fg, windows=[fg, hidden_win])  # find_window 不收 include_hidden
        ctx = self.ctx(foreground=fg, windows=[fg, hidden_win])
        ctx.win32_mod = w32
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "focus_window", "hwnd": 555}],
            "settle_ms": 0, "return_image": False,
        })
        self.assertTrue(payload["ok"], payload)
        self.assertEqual(w32.foreground["hwnd"], 555)

    def test_focus_passes_include_hidden_to_modern_find_window(self):
        fg = make_window(hwnd=100, title="DSH", process="dsh")
        target = make_window(hwnd=777, title="目标窗口", process="app", foreground=False)
        seen = {}

        class ModernW32(FakeWin32):
            def find_window(self, title_contains=None, hwnd=None, pid=None, foreground=False,
                            include_hidden=False):
                seen.update(hwnd=hwnd, include_hidden=include_hidden)
                return super().find_window(title_contains=title_contains, hwnd=hwnd, pid=pid,
                                           foreground=foreground)

        w32 = ModernW32(foreground=fg, windows=[fg, target])
        ctx = self.ctx(foreground=fg, windows=[fg, target])
        ctx.win32_mod = w32
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "focus_window", "hwnd": 777}],
            "settle_ms": 0, "return_image": False,
        })
        self.assertTrue(payload["ok"], payload)
        self.assertEqual(seen.get("hwnd"), 777)
        self.assertTrue(seen.get("include_hidden"))


# ---------------------------------------------------------------------------
# 4) op_see_smart：固定分析档共享热缓存 + 视图投影不污染 last_shot / 缓存文件
# ---------------------------------------------------------------------------

W_BIG, H_BIG = 1600, 900


def _big_ui_image():
    img = Image.new("RGB", (W_BIG, H_BIG), (238, 240, 245))
    draw = ImageDraw.Draw(img)
    for row in range(3):
        for col in range(5):
            x0, y0 = 40 + col * 300, 40 + row * 280
            draw.rectangle([x0, y0, x0 + 220, y0 + 60], fill=(250, 250, 252),
                           outline=(20, 20, 20), width=2)
    return img


def _big_ocr_lines():
    lines = []
    for i in range(35):
        row, col = divmod(i, 5)
        x = 55 + col * 300
        y = 60 + row * 110
        text = "深藏第32行目标" if i == 32 else f"第{i}行普通文字"
        lines.append({"text": text, "x": x, "y": y, "w": 130, "h": 24})
    # 32 号落在第 6 行，和上面 row/col 网格重叠也没关系（find 只搜文本）
    return lines


class _CountingOcr:
    engine_lang = "zh-Hans-CN"
    langs = ["zh-Hans-CN"]
    available = True

    def __init__(self, lines):
        self.lines = lines
        self.calls = []

    def start(self):
        return True

    def recognize(self, path, lang=None):
        self.calls.append(str(path))
        return {"ok": True, "lines": [dict(x) for x in self.lines],
                "engine_lang": "zh-Hans-CN", "ms": 3}

    def close(self):
        pass


class SeeSmartCacheTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cu-lens-smart-"))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        self.img = _big_ui_image()
        self.lines = _big_ocr_lines()
        self.window = {"hwnd": 88, "title": "smart-window", "process": "app", "pid": 1}
        self.cap_rect = {"x": 100, "y": 50, "w": W_BIG, "h": H_BIG}
        self.screen = {"x": 0, "y": 0, "width": 2560, "height": 1440}

    def _fake_grab(self, target, window=None, region=None, include_chrome=False, screen_info=None):
        return SimpleNamespace(image=self.img.copy(), screen_rect=dict(self.cap_rect),
                               window=dict(self.window), screen=dict(self.screen), notes=[])

    def test_view_projection_shares_cache_and_preserves_full_last_shot(self):
        ctx = MiniCtx(self.tmp, {"ok": True, "lines": self.lines})
        ctx.session = "s1"
        ctx.ocr = _CountingOcr(self.lines)        # 冷路径 OCR
        ctx.hot_ocr = _CountingOcr(self.lines)    # 后台热分析 OCR（独立计数，绝不拉起真 PowerShell）
        ctx.config = {
            "hotCache": {
                "refresh_ms": 40, "min_refresh_ms": 20, "fresh_max_age_ms": 800,
                "wait_inflight_ms": 60, "main_quiet_ms": 0,
            }
        }
        with mock.patch.object(server_mod.capture, "grab", self._fake_grab), \
                mock.patch.object(server_mod, "_hot_ocr_client", lambda _ctx: ctx.hot_ocr):
            hot = server_mod._build_hotcache(ctx)
            self.assertIsNotNone(hot)
            ctx.hot = hot
            self.addCleanup(hot.stop)
            hot.start()

            base = {"target": "foreground", "marks": True, "ocr": True, "session": "s1"}
            # 第一次：显式只列 5 控件 / 20 行文字（冷跑 1 次 OCR）
            r1 = server_mod.op_see_smart(ctx, dict(base, max_width=1024, max_texts=20, max_controls=5))
            self.assertEqual(len(ctx.ocr.calls), 1, "第一次冷跑只应做 1 次 OCR")
            self.assertLessEqual(len(r1["controls"]), 5)
            self.assertLessEqual(len(r1["texts"]), 20)
            full_last_texts = len(ctx.last_shot["texts"])
            full_last_controls = len(ctx.last_shot["controls"])
            self.assertGreater(len(ctx.last_shot["all_texts"]), 30)
            self.assertGreaterEqual(full_last_controls, 6, "last_shot 控件不能被视图 5 个截断")
            all_text_list = ctx.last_shot["all_texts"]

            # 第二次：默认视图（不传 max_texts/max_controls）→ 立即命中缓存，0 次冷 OCR，拿到全量文本
            r2 = server_mod.op_see_smart(ctx, dict(base, max_width=1024))
            self.assertTrue(r2.get("cached"), r2.get("timings"))
            self.assertEqual(len(ctx.ocr.calls), 1, "换 max_texts 视图不应重跑冷 OCR")
            self.assertGreater(len(r2["texts"]), 20)
            self.assertEqual(len(ctx.last_shot["texts"]), full_last_texts)

            # 第三次：换 1280 宽度 → 命中缓存只重画展示图，冷 OCR 不增加，last_shot 比例同步，
            # 且热缓存条目自己的 display.png 仍是 1024 宽（没被硬链接覆盖）。
            r3 = server_mod.op_see_smart(ctx, dict(base, max_width=1280))
            self.assertTrue(r3.get("cached"))
            self.assertEqual(len(ctx.ocr.calls), 1, "换 max_width 不应重跑冷 OCR")
            self.assertEqual(r3["image"]["width"], 1280)
            self.assertAlmostEqual(float(ctx.last_shot["scale"]), 1280.0 / W_BIG, places=3)
            with hot._lock:
                entry_disp = Path(hot._entry.display_path)
            with Image.open(str(entry_disp)) as im:
                self.assertEqual(im.size[0], 1024, "缓存源文件不能被视图重画改掉宽度")

            # 第四次：再要 1024 + 小视图（10 行/5 控件），仍命中、last_shot 控件仍旧全量
            r4 = server_mod.op_see_smart(ctx, dict(base, max_width=1024, max_texts=10, max_controls=5))
            self.assertTrue(r4.get("cached"))
            self.assertEqual(len(ctx.ocr.calls), 1)
            self.assertEqual(r4["image"]["width"], 1024)
            self.assertLessEqual(len(r4["controls"]), 5)
            self.assertLessEqual(len(r4["texts"]), 10)
            self.assertEqual(len(ctx.last_shot["controls"]), full_last_controls)
            self.assertEqual(len(ctx.last_shot["all_texts"]), len(all_text_list))
            self.assertTrue(any(t.get("text") == "深藏第32行目标" for t in ctx.last_shot["all_texts"]))

            # 视图只列了 10 行，但 find 对没列出来的第 32 行照样能定位（不重新 OCR）
            ctx.find_mod = None  # 走真实 engine/find.py
            target, _win, err = actions_mod._solve_find(ctx, {"find": "深藏第32行目标"}, session="s1")
            self.assertIsNone(err, target)
            self.assertEqual(target["source"], "last_shot")


if __name__ == "__main__":
    unittest.main(verbosity=2)
