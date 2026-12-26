"""dsh-lens · 语音输入状态小浮窗单测（不创建真实窗口；只测纯逻辑 + Pillow 渲染）。

覆盖 engine/voice_indicator.py：
  * spec 校验/截断/TTL 夹取/位置归一化；
  * indicator 命令解析（show / hide / 忽略非法）；
  * 计时文案 m:ss 与 recording 本地计时；
  * 六个位置在工作区内的坐标（含夹回）；
  * IndicatorState 状态机（计时秒变化、TTL 过期自动隐藏、覆盖/清空）；
  * Pillow 渲染（尺寸/透明圆角/主色图标/超长裁剪/预乘 BGRA）。
真实窗口行为（置顶/穿透/不抢焦点/不进截图）见 tools/voice_indicator_selftest.py。
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
ENGINE = PROJECT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import voice_indicator as vi  # noqa: E402


class NormalizeTest(unittest.TestCase):
    def test_kind_and_position(self):
        self.assertEqual(vi.normalize_kind("Recording"), "recording")
        self.assertEqual(vi.normalize_kind(" error "), "error")
        self.assertIsNone(vi.normalize_kind("nope"))
        self.assertIsNone(vi.normalize_kind(None))
        self.assertEqual(vi.normalize_position("Bottom-Right"), "bottom-right")
        self.assertEqual(vi.normalize_position("middle"), "top-center")
        self.assertEqual(vi.normalize_position("", "top-left"), "top-left")
        self.assertEqual(vi.normalize_position("bad", "also-bad"), "top-center")
        self.assertEqual(vi.POSITIONS, (
            "top-center", "top-left", "top-right",
            "bottom-center", "bottom-left", "bottom-right",
        ))

    def test_clean_text(self):
        self.assertEqual(vi.clean_text("  录音中\n  0:03\r\n", 20), "录音中 0:03")
        self.assertEqual(vi.clean_text("abc", 10), "abc")
        self.assertEqual(vi.clean_text("abcdef", 4), "abc…")
        self.assertEqual(vi.clean_text(None, 10), "")
        self.assertEqual(vi.clean_text("x", 1), "x")
        self.assertEqual(vi.clean_text("xy", 1), "…")
        long_text = "长" * 200
        clipped = vi.clean_text(long_text, vi.MAX_TEXT_LEN)
        self.assertEqual(len(clipped), vi.MAX_TEXT_LEN)
        self.assertTrue(clipped.endswith("…"))
        # 幂等：再规范化一次不再变化
        self.assertEqual(vi.clean_text(clipped, vi.MAX_TEXT_LEN), clipped)

    def test_spec_full_and_defaults(self):
        spec = vi.normalize_spec({
            "kind": "recording",
            "text": " 录音中 ",
            "hint": "再按\nCtrl+Alt+Z 结束",
            "timer": True,
            "ttlMs": 2500,
            "position": "bottom-right",
        })
        self.assertEqual(spec, {
            "kind": "recording",
            "text": "录音中",
            "hint": "再按 Ctrl+Alt+Z 结束",
            "timer": True,
            "ttl_ms": 2500,
            "position": "bottom-right",
        })
        spec2 = vi.normalize_spec({"kind": "success", "text": "已发送"}, "top-left")
        self.assertEqual(spec2["kind"], "success")
        self.assertEqual(spec2["hint"], "")
        self.assertEqual(spec2["ttl_ms"], 0)
        self.assertFalse(spec2["timer"])
        self.assertEqual(spec2["position"], "top-left")
        bad_default = vi.normalize_spec({"kind": "info", "text": "x"}, "nowhere")
        self.assertEqual(bad_default["position"], "top-center")

    def test_spec_invalid_and_clamps(self):
        self.assertIsNone(vi.normalize_spec(None))
        self.assertIsNone(vi.normalize_spec("text"))
        self.assertIsNone(vi.normalize_spec({"kind": "info"}))
        self.assertIsNone(vi.normalize_spec({"kind": "info", "text": "   "}))
        self.assertEqual(vi.normalize_spec({"kind": "weird", "text": "hi"})["kind"], "info")
        self.assertEqual(vi.normalize_spec({"kind": "info", "text": "hi", "ttl_ms": 1})["ttl_ms"], vi.MIN_TTL_MS)
        self.assertEqual(vi.normalize_spec({"kind": "info", "text": "hi", "ttl_ms": 999999})["ttl_ms"], vi.MAX_TTL_MS)
        self.assertEqual(vi.normalize_spec({"kind": "info", "text": "hi", "ttl_ms": -5})["ttl_ms"], 0)
        self.assertEqual(vi.normalize_spec({"kind": "info", "text": "hi", "ttl_ms": "abc"})["ttl_ms"], 0)
        # 只有 recording 才允许计时
        self.assertFalse(vi.normalize_spec({"kind": "success", "text": "ok", "timer": True})["timer"])
        self.assertTrue(vi.normalize_spec({"kind": "recording", "text": "录音中", "timer": True})["timer"])
        long_spec = vi.normalize_spec({"kind": "error", "text": "错" * 500, "hint": "详" * 500})
        self.assertEqual(len(long_spec["text"]), vi.MAX_TEXT_LEN)
        self.assertEqual(len(long_spec["hint"]), vi.MAX_HINT_LEN)

    def test_parse_indicator_command(self):
        self.assertEqual(vi.parse_indicator_command({"cmd": "indicator", "hide": True}), {"action": "hide"})
        parsed = vi.parse_indicator_command({
            "cmd": "indicator", "kind": "success", "text": "已发送", "hint": "已插入运行中的会话", "ttlMs": 2500,
        }, "bottom-center")
        self.assertEqual(parsed["action"], "show")
        self.assertEqual(parsed["spec"]["kind"], "success")
        self.assertEqual(parsed["spec"]["text"], "已发送")
        self.assertEqual(parsed["spec"]["ttl_ms"], 2500)
        self.assertEqual(parsed["spec"]["position"], "bottom-center")
        self.assertIsNone(vi.parse_indicator_command(None))
        self.assertIsNone(vi.parse_indicator_command({"cmd": "indicator", "kind": "info"}))
        self.assertIsNone(vi.parse_indicator_command({"cmd": "indicator", "hide": "yes", "text": ""}))

    def test_format_elapsed(self):
        self.assertEqual(vi.format_elapsed(0), "0:00")
        self.assertEqual(vi.format_elapsed(3), "0:03")
        self.assertEqual(vi.format_elapsed(3.9), "0:03")
        self.assertEqual(vi.format_elapsed(59.9), "0:59")
        self.assertEqual(vi.format_elapsed(60), "1:00")
        self.assertEqual(vi.format_elapsed(125), "2:05")
        self.assertEqual(vi.format_elapsed(-3), "0:00")
        self.assertEqual(vi.format_elapsed("abc"), "0:00")
        self.assertEqual(vi.format_elapsed(10 ** 9), "99:59")

    def test_display_lines(self):
        recording = vi.normalize_spec({"kind": "recording", "text": "录音中", "hint": "再按 Ctrl+Alt+Z 结束", "timer": True})
        self.assertEqual(vi.display_lines(recording, 3.4), ("录音中 0:03", "再按 Ctrl+Alt+Z 结束"))
        self.assertEqual(vi.display_lines(recording, 65), ("录音中 1:05", "再按 Ctrl+Alt+Z 结束"))
        success = vi.normalize_spec({"kind": "success", "text": "已发送"})
        self.assertEqual(vi.display_lines(success, 99), ("已发送", ""))
        self.assertEqual(vi.display_lines(None), ("", ""))

    def test_compute_position(self):
        area = (0, 0, 1920, 1080)
        win = (200, 44)
        self.assertEqual(vi.compute_position("top-center", area, *win), (860, vi.MARGIN))
        self.assertEqual(vi.compute_position("top-left", area, *win), (vi.MARGIN, vi.MARGIN))
        self.assertEqual(vi.compute_position("top-right", area, *win), (1920 - 200 - vi.MARGIN, vi.MARGIN))
        self.assertEqual(vi.compute_position("bottom-center", area, *win), (860, 1080 - 44 - vi.MARGIN))
        self.assertEqual(vi.compute_position("bottom-left", area, *win), (vi.MARGIN, 1080 - 44 - vi.MARGIN))
        self.assertEqual(vi.compute_position("bottom-right", area, *win), (1920 - 200 - vi.MARGIN, 1080 - 44 - vi.MARGIN))
        # 未知位置按默认 top-center
        self.assertEqual(vi.compute_position("weird", area, *win), (860, vi.MARGIN))
        # 带偏移的工作区
        offset = (100, 50, 1000, 700)
        self.assertEqual(vi.compute_position("top-center", offset, *win), (500, 74))
        self.assertEqual(vi.compute_position("bottom-right", offset, *win), (100 + 1000 - 200 - 24, 50 + 700 - 44 - 24))
        # 窗口比工作区还大时夹回工作区左上
        self.assertEqual(vi.compute_position("bottom-right", (0, 0, 150, 30), 400, 100), (0, 0))
        # 工作区在负坐标（虚拟屏最左）；夹回工作区范围
        x, y = vi.compute_position("top-left", (-1920, 0, 1920, 1080), *win)
        self.assertEqual((x, y), (-1920 + vi.MARGIN, vi.MARGIN))


class IndicatorStateTest(unittest.TestCase):
    def test_recording_timer_and_change_detection(self):
        state = vi.IndicatorState("top-center")
        spec = state.show({"kind": "recording", "text": "录音中", "hint": "再按 Ctrl+Alt+Z 结束", "timer": True}, now=10.0)
        self.assertTrue(state.visible)
        self.assertEqual(spec["text"], "录音中")
        self.assertEqual(state.display(10.0)[:2], ("录音中 0:00", "再按 Ctrl+Alt+Z 结束"))
        self.assertEqual(state.display(13.4)[:2], ("录音中 0:03", "再按 Ctrl+Alt+Z 结束"))
        self.assertAlmostEqual(state.display(13.4)[2], 3.4)
        # 计时秒变化
        self.assertFalse(state.consume_timer_change(10.5))
        self.assertTrue(state.consume_timer_change(11.1))
        self.assertFalse(state.consume_timer_change(11.2))
        self.assertTrue(state.consume_timer_change(12.05))
        state.hide()
        self.assertFalse(state.visible)
        self.assertIsNone(state.display(13.0))

    def test_ttl_expiry_and_poll(self):
        state = vi.IndicatorState()
        state.show({"kind": "error", "text": "识别失败", "hint": "boom", "ttl_ms": 1000}, now=20.0)
        self.assertFalse(state.expired(20.9))
        self.assertEqual(state.poll(20.5), "none")
        self.assertTrue(state.expired(21.0))
        self.assertEqual(state.poll(21.0), "hide")
        self.assertFalse(state.visible)
        self.assertEqual(state.poll(22.0), "none")
        self.assertIsNone(state.display(22.0))

    def test_no_ttl_stays_until_next_state(self):
        state = vi.IndicatorState()
        state.show({"kind": "transcribing", "text": "识别中…", "hint": "请稍候"}, now=5.0)
        self.assertEqual(state.poll(5.2), "none")
        self.assertEqual(state.poll(500.0), "none")
        self.assertTrue(state.visible)
        # 下一次 show 覆盖
        state.show({"kind": "success", "text": "已发送", "ttl_ms": 400}, now=500.0)
        self.assertEqual(state.spec["kind"], "success")
        self.assertFalse(state.expired(500.3))
        self.assertTrue(state.expired(500.4))
        # 非法 spec 不改变当前显示
        self.assertIsNone(state.show({"kind": "success", "text": ""}, now=500.1))
        self.assertEqual(state.spec["kind"], "success")
        self.assertEqual(state.poll(500.5), "hide")

    def test_poll_render_on_timer_second(self):
        state = vi.IndicatorState("bottom-left")
        state.show({"kind": "recording", "text": "录音中", "timer": True}, now=0.0)
        self.assertEqual(state.poll(0.5), "none")
        self.assertEqual(state.poll(1.1), "render")
        self.assertEqual(state.poll(1.2), "none")
        self.assertEqual(state.poll(2.0), "render")
        # 非计时状态不触发 render
        state.show({"kind": "frozen", "text": "已冻结", "hint": "Ctrl+Alt+X 解除"}, now=10.0)
        self.assertEqual(state.poll(12.0), "none")
        self.assertFalse(state.consume_timer_change(12.0))

    def test_show_resets_timer(self):
        state = vi.IndicatorState()
        state.show({"kind": "recording", "text": "录音中", "timer": True}, now=100.0)
        self.assertEqual(state.poll(101.05), "render")
        state.show({"kind": "recording", "text": "录音中", "timer": True}, now=102.0)
        self.assertEqual(state.display(102.1)[0], "录音中 0:00")
        self.assertEqual(state.poll(102.5), "none")
        self.assertEqual(state.poll(103.1), "render")


class RenderTest(unittest.TestCase):
    @unittest.skipUnless(vi._PIL_AVAILABLE, "Pillow 不可用")
    def test_render_recording_pill(self):
        from PIL import Image

        spec = vi.normalize_spec({
            "kind": "recording", "text": "录音中", "hint": "再按 Ctrl+Alt+Z 结束", "timer": True,
        })
        image = vi.render_indicator_image(spec, 3.0)
        self.assertIsNotNone(image)
        self.assertEqual(image.mode, "RGBA")
        w, h = image.size
        self.assertGreaterEqual(w, vi.MIN_PILL_WIDTH)
        self.assertLessEqual(w, vi.MAX_PILL_WIDTH)
        self.assertEqual(h, vi.HEIGHT_TWO)
        # 圆角：四角透明，中间背景不透明
        self.assertEqual(image.getpixel((0, 0))[3], 0)
        self.assertEqual(image.getpixel((w - 1, 0))[3], 0)
        self.assertEqual(image.getpixel((w - 1, h - 1))[3], 0)
        self.assertGreaterEqual(image.getpixel((w // 2, h // 2))[3], 200)
        # 录音中主色（红点）出现在图标区域
        accent = vi.KIND_ACCENTS["recording"]
        found = 0
        for x in range(vi.PAD_X - 2, vi.PAD_X + vi.ICON_W + 2):
            for y in range(vi.MAIN_CY_TWO - 8, vi.MAIN_CY_TWO + 8):
                r, g, b, a = image.getpixel((x, y))
                if a > 180 and abs(r - accent[0]) < 40 and abs(g - accent[1]) < 40 and abs(b - accent[2]) < 40:
                    found += 1
        self.assertGreater(found, 10, "图标区域应有录音主色像素")
        # 预乘 BGRA 长度 = w*h*4，且全透明像素为 0
        size, bgra = vi.render_to_bgra(spec, 3.0)
        self.assertEqual(size, (w, h))
        self.assertEqual(len(bgra), w * h * 4)
        self.assertEqual(bgra[0:4], b"\x00\x00\x00\x00")

    @unittest.skipUnless(vi._PIL_AVAILABLE, "Pillow 不可用")
    def test_render_hint_height_and_colors(self):
        one = vi.render_indicator_image({"kind": "success", "text": "已发送"})
        two = vi.render_indicator_image({"kind": "success", "text": "已发送", "hint": "已插入运行中的会话"})
        self.assertEqual(one.size[1], vi.HEIGHT_ONE)
        self.assertEqual(two.size[1], vi.HEIGHT_TWO)
        self.assertGreaterEqual(two.size[0], one.size[0])

        def accent_pixels(image, accent):
            count = 0
            for x in range(vi.PAD_X - 2, vi.PAD_X + vi.ICON_W + 2):
                for y in range(4, vi.HEIGHT_ONE - 4):
                    r, g, b, a = image.getpixel((x, y))
                    if a > 180 and abs(r - accent[0]) < 40 and abs(g - accent[1]) < 40 and abs(b - accent[2]) < 40:
                        count += 1
            return count

        success = vi.render_indicator_image({"kind": "success", "text": "已发送"})
        error = vi.render_indicator_image({"kind": "error", "text": "识别失败"})
        self.assertGreater(accent_pixels(success, vi.KIND_ACCENTS["success"]), 5)
        self.assertGreater(accent_pixels(error, vi.KIND_ACCENTS["error"]), 5)
        self.assertEqual(accent_pixels(success, vi.KIND_ACCENTS["error"]), 0)

    @unittest.skipUnless(vi._PIL_AVAILABLE, "Pillow 不可用")
    def test_render_long_text_clipped_and_empty_spec(self):
        spec = {"kind": "error", "text": "错" * 200, "hint": "详" * 200}
        image = vi.render_indicator_image(spec)
        self.assertIsNotNone(image)
        self.assertLessEqual(image.size[0], vi.MAX_PILL_WIDTH)
        self.assertEqual(image.size[1], vi.HEIGHT_TWO)
        # 最短文案也至少 MIN_PILL_WIDTH
        tiny = vi.render_indicator_image({"kind": "info", "text": "a"})
        self.assertEqual(tiny.size[0], vi.MIN_PILL_WIDTH)
        self.assertIsNone(vi.render_indicator_image({"kind": "info", "text": "  "}))
        self.assertIsNone(vi.render_indicator_image(None))

    @unittest.skipUnless(vi._PIL_AVAILABLE, "Pillow 不可用")
    def test_render_all_kinds_and_positions(self):
        for kind in vi.KINDS:
            spec = vi.normalize_spec({"kind": kind, "text": kind, "hint": "hint", "timer": kind == "recording"})
            image = vi.render_indicator_image(spec, 12.0)
            self.assertIsNotNone(image, kind)
            self.assertEqual(image.mode, "RGBA")
            self.assertGreater(image.size[0], 0)
        for pos in vi.POSITIONS:
            spec = vi.normalize_spec({"kind": "info", "text": "位置", "position": pos})
            self.assertEqual(spec["position"], pos)
            x, y = vi.compute_position(spec["position"], (0, 0, 1366, 768), 180, 44)
            self.assertTrue(0 <= x <= 1366 - 180)
            self.assertTrue(0 <= y <= 768 - 44)


if __name__ == "__main__":
    unittest.main()
