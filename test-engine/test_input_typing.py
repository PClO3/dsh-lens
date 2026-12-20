# -*- coding: utf-8 -*-
"""type_text 注入单测：词块批量、无剪贴板、turbo、失败与长文本提速。

不向真实桌面注入：Recording 覆盖 _send，只数事件；sleep 被 patch 掉。
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

PROJECT = Path(__file__).resolve().parent.parent
ENGINE = PROJECT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import input as input_mod  # noqa: E402


class FakeClip:
    def __init__(self):
        self.calls = []

    def get(self):
        self.calls.append("get")
        return ""

    def set(self, text):
        self.calls.append(("set", text))
        return True

    def clear(self):
        self.calls.append("clear")
        return True

    def has_non_text(self):
        self.calls.append("probe")
        return False

    def api(self):
        return {"get": self.get, "set": self.set, "clear": self.clear,
                "has_non_text": self.has_non_text}


class Recording(input_mod.InputBackend):
    """真实后端的发送逻辑，_send 只记录每批事件数。"""

    def __init__(self, clipboard_api=None, fail_after=None):
        super().__init__(clipboard_api=clipboard_api, verify_cursor=False)
        self.batches = []
        self.fail_after = fail_after

    def _send(self, *inputs):
        if self.fail_after is not None and len(self.batches) >= self.fail_after:
            return 0
        self.batches.append(len(inputs))
        return len(inputs)


def _patched(fn):
    def wrapper(*args, **kwargs):
        with mock.patch.object(input_mod.time, "sleep", lambda _s: None):
            return fn(*args, **kwargs)
    return wrapper


class TypeInputTest(unittest.TestCase):
    TEXT = "你好，世界。今天风不大，适合出去走走。" * 12

    @_patched
    def test_chinese_types_without_clipboard(self):
        clip = FakeClip()
        b = Recording(clipboard_api=clip.api())
        result = b.type_text(self.TEXT)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["method"], "unicode")
        self.assertEqual(result["pace"], "swift")
        self.assertGreater(result["chunks"], 10)
        self.assertEqual(sum(b.batches), len(self.TEXT) * 2, "每个 BMP 字符 = down+up 两个事件")
        self.assertEqual(clip.calls, [], "默认打字不得碰剪贴板")

    @_patched
    def test_turbo_is_faster_and_batches_bigger(self):
        b = Recording()
        swift = b.type_text(self.TEXT, pace="swift")
        swift_batches = list(b.batches)
        b.batches.clear()
        turbo = b.type_text(self.TEXT, pace="turbo")
        self.assertTrue(turbo["ok"], turbo)
        self.assertLess(turbo["planned_ms"], swift["planned_ms"])
        self.assertLess(turbo["chunks"], swift["chunks"])
        self.assertGreater(max(b.batches), max(swift_batches), "极速模式应发更大的批次")

    @_patched
    def test_cps_override(self):
        b = Recording()
        slow = b.type_text(self.TEXT, cps=60)
        fast = b.type_text(self.TEXT, cps=600)
        self.assertLess(fast["planned_ms"], slow["planned_ms"])

    @_patched
    def test_paste_path_still_available(self):
        clip = FakeClip()
        b = Recording(clipboard_api=clip.api())
        result = b.type_text("中文内容", paste=True)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["method"], "clipboard")
        self.assertIn(("set", "中文内容"), clip.calls)
        self.assertEqual(len(b.batches), 4, "Ctrl+V = ctrl 按下/v 按下抬起/ctrl 抬起，共 4 组")

    @_patched
    def test_partial_send_reports_partial(self):
        b = Recording(fail_after=1)
        result = b.type_text(self.TEXT * 3)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "input_blocked")
        self.assertIn("只发送了", result["message"])

    @_patched
    def test_unknown_pace_is_bad_args(self):
        b = Recording()
        self.assertEqual(b.type_text("x", pace="nope")["code"], "bad_args")
        self.assertEqual(b.type_text("x", cps=1)["code"], "bad_args")
        self.assertEqual(b.type_text("x", cps=99999)["code"], "bad_args")

    def test_unicode_units_include_newline_and_emoji(self):
        b = Recording()
        self.assertEqual(len(b._unicode_inputs("a\n😀")), 2 + 2 + 4)

    @_patched
    def test_foreground_change_stops_midway(self):
        b = Recording()
        calls = {"n": 0}

        def keep():
            calls["n"] += 1
            return calls["n"] < 3

        result = b.type_text(self.TEXT * 3, keep_foreground=keep)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "foreground_required")
        self.assertIn("已发送", result["message"])
        self.assertGreater(calls["n"], 1, "应至少检查过一次前台")

    @_patched
    def test_long_text_auto_accelerates(self):
        b = Recording()
        b._type_plan = lambda plan, keep_foreground=None: {"ok": True, "elapsed_ms": plan.total_ms}
        result = b.type_text("字" * 20000, pace="natural")
        self.assertTrue(result["ok"], result)
        self.assertTrue(result.get("accelerated"), result)
        self.assertLessEqual(result["planned_ms"], 90_000)
        self.assertTrue(any("提速" in n for n in result.get("notes") or []))


if __name__ == "__main__":
    unittest.main()
