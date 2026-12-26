# -*- coding: utf-8 -*-
"""安全线回归测试（R1-01..R1-19）。

原则：只做纯函数 / FakeInput / 假 Win32 级测试；不注入真实键鼠、不开窗口、不联网。
每个用例名带 R1 编号，方便把「缺陷 → 修复 → 证据」对齐。
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

PROJECT = Path(__file__).resolve().parent.parent
ENGINE = PROJECT / "engine"
TEST_DIR = Path(__file__).resolve().parent
for _p in (ENGINE, TEST_DIR):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

from PIL import Image  # noqa: E402

import actions as actions_mod  # noqa: E402
import guard as guard_mod  # noqa: E402
import input as input_mod  # noqa: E402
import probe as probe_mod  # noqa: E402
import server as server_mod  # noqa: E402
import wait as wait_mod  # noqa: E402
from test_actions import (  # noqa: E402
    FakeWin32, MockCtx, RecordingAudit, make_shot, make_window,
)


# ---------------------------------------------------------------------------
# 假件
# ---------------------------------------------------------------------------

class RecordingBackend:
    """非 FakeInput 的记录型后端：让 actions 走「真实后端」的落点校验分支。"""

    name = "sendinput"
    available = True

    def __init__(self):
        self.events = []
        self._pos = {"x": 0, "y": 0}

    def cursor(self):
        return dict(self._pos)

    def _move(self, x, y):
        self._pos = {"x": int(x), "y": int(y)}

    def move(self, x, y):
        self.events.append({"type": "move", "x": int(x), "y": int(y)})
        self._move(x, y)
        return {"ok": True, "cursor": self.cursor(), "moved": True}

    def _click(self, x, y, kind):
        self.events.append({"type": kind, "x": int(x), "y": int(y)})
        self._move(x, y)
        return {"ok": True, "cursor": self.cursor(), "moved": True}

    def click(self, x, y):
        return self._click(x, y, "click")

    def double_click(self, x, y):
        return self._click(x, y, "double_click")

    def right_click(self, x, y):
        return self._click(x, y, "right_click")

    def scroll(self, amount=1, direction="down", x=None, y=None):
        event = {"type": "scroll", "amount": int(amount), "direction": direction}
        if x is not None and y is not None:
            event.update({"x": int(x), "y": int(y)})
            self._move(x, y)
        self.events.append(event)
        return {"ok": True, "cursor": self.cursor(), "moved": False}

    def drag(self, x1, y1, x2, y2, duration_ms=300, pre_drop=None):
        # 模拟真实后端：光标到终点、松手前回调 pre_drop 复核落点；不通过则取消
        # 拖放（不记录完成 drag，光标移回起点）。
        if pre_drop is not None:
            abort = pre_drop(int(x2), int(y2))
            if abort:
                self.events.append({"type": "drag_aborted",
                                    "from": {"x": int(x1), "y": int(y1)},
                                    "to": {"x": int(x2), "y": int(y2)},
                                    "code": (abort or {}).get("code") if isinstance(abort, dict) else None})
                self._move(x1, y1)
                res = {"ok": False, "cursor": self.cursor(), "moved": False}
                if isinstance(abort, dict):
                    res.update(abort)
                res["ok"] = False
                return res
        self.events.append({"type": "drag", "from": {"x": int(x1), "y": int(y1)},
                            "to": {"x": int(x2), "y": int(y2)}})
        self._move(x2, y2)
        return {"ok": True, "cursor": self.cursor(), "moved": True}

    def key(self, combo):
        self.events.append({"type": "key", "combo": combo})
        return {"ok": True, "cursor": self.cursor(), "moved": False}

    def type_text(self, text, submit=False, replace=False, pace=None, cps=None, paste=False, keep_foreground=None):
        self.events.append({"type": "type", "text": text, "method": "clipboard" if paste else "unicode",
                            "pace": pace, "cps": cps})
        return {"ok": True, "cursor": self.cursor(), "moved": False,
                "method": "clipboard" if paste else "unicode", "chars": len(text)}

    def close(self):
        return None


class PrecheckWin32(FakeWin32):
    """在 FakeWin32 上补 window_from_point / window_pid / 前台序列。"""

    def __init__(self, foreground=None, windows=None, landing=None, sequence=None):
        super().__init__(foreground=foreground, windows=windows)
        self.landing = landing
        self.sequence = list(sequence or [])
        self.calls = 0

    def foreground_window(self):
        if not self.sequence:
            return super().foreground_window()
        index = min(self.calls, len(self.sequence) - 1)
        self.calls += 1
        win = self.sequence[index]
        return win

    def window_from_point(self, x, y):
        return self.landing

    def window_pid(self, hwnd):
        win = self.window_info(hwnd)
        if not win:
            return None
        return win.get("pid")


class _TrackedRealBackend(input_mod.InputBackend):
    """真实后端 + 可控的移动/回读/按键记录（不调用 SendInput）。"""

    def __init__(self):
        super().__init__()
        self.pos = (0, 0)
        self.mouse = []
        self.keys = []

    def _move_abs(self, x, y):
        self.pos = (int(x), int(y))
        return 1

    def _cursor_raw(self):
        return self.pos

    def _mouse_btn(self, flags, data=0):
        self.mouse.append((flags, data))
        return 1

    def _key_vk(self, vk, up=False, extended=False):
        self.keys.append((vk, up))
        return 1


class _StuckRealBackend(_TrackedRealBackend):
    """模拟「光标移动被静默拦截」：移动事件发出去了，但光标不动。"""

    def _move_abs(self, x, y):
        return 1

    def _cursor_raw(self):
        return (0, 0)


def _patch_user32():
    return mock.patch.object(input_mod, "_USER32", object())


# ---------------------------------------------------------------------------
# 基类
# ---------------------------------------------------------------------------

class BaseCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cu-lens-sec-test-"))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("CU_LENS_VIS", "CU_LENS_FAKE_INPUT", "CU_LENS_GUARD_POLICY",
                     "CU_LENS_SESSION", "CU_LENS_VIS_DEFAULT", "CU_LENS_OCR_LANG"):
            os.environ.pop(name, None)

    def ctx(self, **kwargs):
        return MockCtx(self.tmp, **kwargs)

    def write_policy(self, data, home=None):
        home = Path(home or self.tmp)
        home.mkdir(parents=True, exist_ok=True)
        path = home / "guard.policy.json"
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return path

    def landing_ctx(self, landing=None, sequence=None, foreground=None, windows=None):
        fg = foreground if foreground is not None else make_window()
        wins = windows if windows is not None else [fg]
        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=wins)
        ctx.win32_mod = PrecheckWin32(fg, wins, landing=landing, sequence=sequence)
        return ctx, backend


# ---------------------------------------------------------------------------
# R1-01 别名绕过
# ---------------------------------------------------------------------------

class TestR1_01AliasBypass(BaseCase):
    def test_R1_01_guard_alias_table_consistent_with_input(self):
        """guard 的别名表必须覆盖 input.MODIFIER_ALIASES（防止以后再次漂移）。"""
        for alias, canon in input_mod.MODIFIER_ALIASES.items():
            self.assertEqual(
                guard_mod.canonical_combo(alias + "+f4"), canon + "+f4",
                f"guard 与 input 的别名不一致：{alias} -> {canon}",
            )

    def test_R1_01_menu_f4_blocked_by_guard(self):
        result = guard_mod.Policy.default().check_key("menu + f4")
        self.assertIsNotNone(result)
        self.assertEqual(result["code"], "guard_blocked")
        self.assertEqual(result["detail"]["blocked"], "alt+f4")

    def test_R1_01_menu_f4_refused_with_zero_events(self):
        ctx = self.ctx()
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "key", "key": "menu+f4"}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertFalse(item["ok"])
        self.assertTrue(item["refused"])
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertEqual(ctx.input.events, [])

    def test_R1_01_backend_key_second_gate(self):
        """InputBackend.key 自身还有一道闸（即使调用方绕过 actions）。"""
        with _patch_user32():
            backend = _TrackedRealBackend()
            result = backend.key("menu+f4")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "guard_blocked")
        self.assertEqual(backend.keys, [])

    def test_R1_01_fake_input_key_second_gate(self):
        fake = input_mod.FakeInput()
        result = fake.key("alt+f4")
        self.assertEqual(result["code"], "guard_blocked")
        self.assertEqual(fake.events, [])


# ---------------------------------------------------------------------------
# R1-02 裸修饰键 tap
# ---------------------------------------------------------------------------

class TestR1_02BareModifier(BaseCase):
    def test_R1_02_bare_modifiers_rejected(self):
        policy = guard_mod.Policy.default()
        for combo in ("win", "ctrl", "alt", "shift", "menu", "Windows", "control"):
            result = policy.check_key(combo)
            self.assertIsNotNone(result, combo)
            self.assertEqual(result["detail"]["reason"], "bare_modifier", combo)

    def test_R1_02_regular_single_keys_still_allowed(self):
        policy = guard_mod.Policy.default()
        for combo in ("esc", "tab", "f5", "enter", "space", "a"):
            self.assertIsNone(policy.check_key(combo), combo)

    def test_R1_02_win_tap_act_refused_zero_events(self):
        for combo in ("win", "ctrl", "alt", "shift"):
            ctx = self.ctx()
            payload = actions_mod.run(
                ctx, {"actions": [{"action": "key", "key": combo}], "settle_ms": 0}
            )
            item = payload["results"][0]
            self.assertEqual(item["error"]["code"], "guard_blocked", combo)
            self.assertEqual(ctx.input.events, [], combo)

    def test_R1_02_esc_still_allowed(self):
        ctx = self.ctx()
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "key", "key": "esc"}], "settle_ms": 0}
        )
        self.assertTrue(payload["results"][0]["ok"], payload["results"][0])
        self.assertEqual([e["type"] for e in ctx.input.events], ["key"])

    def test_R1_02_win_r_still_blocked(self):
        self.assertIsNotNone(guard_mod.Policy.default().check_key("win+r"))

    def test_R1_02_shell_processes_blocked(self):
        policy = guard_mod.Policy.default()
        for name in ("startmenuexperiencehost", "searchapp", "searchhost",
                     "shellexperiencehost", "textinputhost"):
            self.assertIsNotNone(policy.check_window({"title": "x", "process": name}), name)
        # explorer（资源管理器/文件对话框）仍是合法目标
        self.assertIsNone(policy.check_window({"title": "文件资源管理器", "process": "explorer"}))


# ---------------------------------------------------------------------------
# R1-03 先按下后校验
# ---------------------------------------------------------------------------

class TestR1_03PressBeforeVerify(BaseCase):
    def test_R1_03_click_move_failure_blocks_button(self):
        with _patch_user32():
            backend = _StuckRealBackend()
            result = backend.click(500, 400)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "input_blocked")
        self.assertEqual(backend.mouse, [], "移动失败时不得按下/抬起鼠标键")

    def test_R1_03_drag_start_failure_blocks_leftdown(self):
        with _patch_user32():
            backend = _StuckRealBackend()
            result = backend.drag(400, 300, 800, 700)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "input_blocked")
        self.assertEqual(backend.mouse, [], "起点未到达时不得按下左键")

    def test_R1_03_scroll_move_failure_blocks_wheel(self):
        with _patch_user32():
            backend = _StuckRealBackend()
            result = backend.scroll(3, "down", 600, 500)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "input_blocked")
        self.assertEqual(backend.mouse, [], "移动失败时不得发送滚轮")

    def test_R1_03_click_ok_when_cursor_arrives(self):
        with _patch_user32():
            backend = _TrackedRealBackend()
            result = backend.click(200, 100)
        self.assertTrue(result["ok"], result)
        self.assertEqual(len(backend.mouse), 2)  # LEFTDOWN + LEFTUP


# ---------------------------------------------------------------------------
# R1-04 check_point_info 死代码
# ---------------------------------------------------------------------------

class TestR1_04PointRange(BaseCase):
    def test_R1_04_click_out_of_screen_refused_zero_events(self):
        ctx = self.ctx()
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 5000, "y": 100}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertTrue(item["refused"])
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertEqual(ctx.input.events, [])

    def test_R1_04_ixiy_converted_point_out_of_screen_refused(self):
        shot = make_shot(scale=1.0, capture={"x": 1000, "y": 100, "w": 800, "h": 600},
                         image={"width": 10000, "height": 800})
        shot["session"] = "test-session"
        ctx = self.ctx(last_shot=shot)
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "ix": 5000, "iy": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertEqual(ctx.input.events, [])

    def test_R1_04_drag_endpoint_out_of_screen_refused(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "drag", "from": {"x": 10, "y": 10},
                         "to": {"x": 9000, "y": 10}}],
            "settle_ms": 0,
        })
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertEqual(ctx.input.events, [])


# ---------------------------------------------------------------------------
# R1-05 落点窗口 / 前台 TOCTOU
# ---------------------------------------------------------------------------

class TestR1_05LandingWindow(BaseCase):
    def test_R1_05_landing_window_other_process_refused(self):
        fg = make_window(hwnd=100, pid=1000)
        other = make_window(hwnd=200, title="cmd", process="cmd", pid=2000, foreground=False)
        ctx, backend = self.landing_ctx(landing=200, foreground=fg, windows=[fg, other])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertIn("另一个进程", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_R1_05_landing_window_same_process_allowed(self):
        fg = make_window(hwnd=100, pid=1000)
        popup = make_window(hwnd=555, title="对话框", process="notepad", pid=1000,
                            foreground=False)
        ctx, backend = self.landing_ctx(landing=555, foreground=fg, windows=[fg, popup])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        self.assertTrue(payload["results"][0]["ok"], payload["results"][0])
        self.assertEqual(len(backend.events), 1)

    def test_R1_05_landing_window_guard_checked(self):
        fg = make_window(hwnd=100, pid=1000)
        tm = make_window(hwnd=300, title="任务管理器", process="taskmgr", pid=1000,
                         foreground=False)
        ctx, backend = self.landing_ctx(landing=300, foreground=fg, windows=[fg, tm])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertEqual(backend.events, [])

    def test_R1_05_unknown_landing_window_engine_error(self):
        ctx, backend = self.landing_ctx(landing=None)
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "engine_error")
        self.assertIn("落点", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_R1_05_foreground_changed_before_injection(self):
        fg = make_window(hwnd=100, pid=1000)
        fg2 = make_window(hwnd=400, title="另一个窗口", process="chrome", pid=3000,
                          foreground=False)
        # _execute_action 读一次、_point_result 读一次、_foreground_ok 读一次，
        # precheck 读第四次 → 换成 fg2
        ctx, backend = self.landing_ctx(landing=100, foreground=fg,
                                        sequence=[fg, fg, fg, fg2, fg2])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertIn("发生变化", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_R1_05_scroll_without_target_uses_cursor_window(self):
        fg = make_window(hwnd=100, pid=1000)
        other = make_window(hwnd=200, title="cmd", process="cmd", pid=2000, foreground=False)
        ctx, backend = self.landing_ctx(landing=200, foreground=fg, windows=[fg, other])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "scroll", "amount": 2, "direction": "down"}],
                  "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertEqual(backend.events, [])

    def test_R1_05_drag_start_on_background_window_refused(self):
        fg = make_window(hwnd=100, pid=1000)
        other = make_window(hwnd=200, title="cmd", process="cmd", pid=2000, foreground=False)
        ctx, backend = self.landing_ctx(landing=200, foreground=fg, windows=[fg, other])
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "drag", "from": {"x": 10, "y": 10},
                         "to": {"x": 20, "y": 20}}],
            "settle_ms": 0,
        })
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertEqual(backend.events, [])

    def test_R1_05_foreground_required_false_cannot_bypass_precheck(self):
        fg = make_window(hwnd=100, pid=1000)
        other = make_window(hwnd=200, title="cmd", process="cmd", pid=2000, foreground=False)
        ctx, backend = self.landing_ctx(landing=200, foreground=fg, windows=[fg, other])
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "click", "x": 10, "y": 10}],
            "foreground_required": False, "settle_ms": 0,
        })
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertEqual(backend.events, [])

    def test_R1_05_type_foreground_changed_refused(self):
        fg = make_window(hwnd=100, pid=1000)
        fg2 = make_window(hwnd=400, title="别的窗口", process="chrome", pid=3000,
                          foreground=False)
        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=[fg, fg2])
        ctx.win32_mod = PrecheckWin32(fg, [fg, fg2], landing=100, sequence=[fg, fg2])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "type", "text": "hi"}], "settle_ms": 0}
        )
        self.assertEqual(payload["results"][0]["error"]["code"], "foreground_required")
        self.assertEqual(backend.events, [])

    def test_R1_05_key_foreground_changed_refused(self):
        fg = make_window(hwnd=100, pid=1000)
        fg2 = make_window(hwnd=400, title="别的窗口", process="chrome", pid=3000,
                          foreground=False)
        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=[fg, fg2])
        ctx.win32_mod = PrecheckWin32(fg, [fg, fg2], landing=100, sequence=[fg, fg2])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "key", "key": "ctrl+a"}], "settle_ms": 0}
        )
        self.assertEqual(payload["results"][0]["error"]["code"], "foreground_required")
        self.assertEqual(backend.events, [])

    def test_R1_05_fake_input_skips_window_precheck(self):
        """CU_LENS_FAKE_INPUT 只用于测试：不注入真实事件，因此不查窗口。"""
        fg = make_window(hwnd=100, pid=1000)
        other = make_window(hwnd=200, title="cmd", process="cmd", pid=2000, foreground=False)
        ctx = self.ctx(foreground=fg, windows=[fg, other])
        ctx.win32_mod = PrecheckWin32(fg, [fg, other], landing=200)
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        self.assertTrue(payload["results"][0]["ok"], payload["results"][0])
        self.assertEqual(len(ctx.input.events), 1)

    def test_R1_05_batch_actions_each_prechecked(self):
        fg = make_window(hwnd=100, pid=1000)
        other = make_window(hwnd=200, title="cmd", process="cmd", pid=2000, foreground=False)
        calls = {"n": 0}

        class Switching(PrecheckWin32):
            def window_from_point(self, x, y):
                calls["n"] += 1
                return 100 if calls["n"] == 1 else 200

        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=[fg, other])
        ctx.win32_mod = Switching(fg, [fg, other], landing=100)
        payload = actions_mod.run(ctx, {
            "actions": [
                {"action": "click", "x": 5, "y": 5},
                {"action": "click", "x": 6, "y": 6},
            ],
            "stop_on_error": False, "settle_ms": 0,
        })
        self.assertTrue(payload["results"][0]["ok"], payload["results"][0])
        # 第二条在同一批次里必须重新做 precheck（不是批次开始只查一次）
        self.assertEqual(payload["results"][1]["error"]["code"], "foreground_required")
        self.assertEqual([e["type"] for e in backend.events], ["click"])


# ---------------------------------------------------------------------------
# N-02 外壳表面 / move / 跨应用拖放
# ---------------------------------------------------------------------------

class PointMapWin32(PrecheckWin32):
    """按坐标返回不同落点窗口（拖拽起点/终点用）。"""

    def __init__(self, foreground=None, windows=None, mapping=None, default=None):
        super().__init__(foreground=foreground, windows=windows, landing=default)
        self.mapping = dict(mapping or {})

    def window_from_point(self, x, y):
        return self.mapping.get((int(x), int(y)), self.landing)


class TestN_02ShellSurfaces(BaseCase):
    def _shell_ctx(self, cls, title="任务栏", process="explorer", pid=2000):
        fg = make_window(hwnd=100, pid=1000)
        shell = make_window(hwnd=200, title=title, process=process, cls=cls,
                            pid=pid, foreground=False)
        return self.landing_ctx(landing=200, foreground=fg, windows=[fg, shell])

    def test_N_02_taskbar_click_allowed(self):
        ctx, backend = self._shell_ctx("Shell_TrayWnd")
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertTrue(item["ok"], item)
        self.assertEqual([e["type"] for e in backend.events], ["click"])

    def test_N_02_desktop_double_click_allowed(self):
        for cls in ("Progman", "WorkerW"):
            ctx, backend = self._shell_ctx(cls, title="桌面")
            payload = actions_mod.run(ctx, {
                "actions": [{"action": "double_click", "x": 30, "y": 40}],
                "settle_ms": 0,
            })
            item = payload["results"][0]
            self.assertTrue(item["ok"], (cls, item))
            self.assertEqual([e["type"] for e in backend.events], ["double_click"], cls)

    def test_N_02_secondary_taskbar_click_allowed(self):
        ctx, backend = self._shell_ctx("Shell_SecondaryTrayWnd")
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "right_click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        self.assertTrue(payload["results"][0]["ok"], payload["results"][0])
        self.assertEqual([e["type"] for e in backend.events], ["right_click"])

    def test_N_02_background_app_click_still_refused(self):
        fg = make_window(hwnd=100, pid=1000)
        other = make_window(hwnd=200, title="微信", process="wechat",
                            cls="WeChatMainWndForPC", pid=2000, foreground=False)
        ctx, backend = self.landing_ctx(landing=200, foreground=fg, windows=[fg, other])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertIn("focus_window", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_N_02_move_to_background_window_not_guarded(self):
        fg = make_window(hwnd=100, pid=1000)
        cmd = make_window(hwnd=200, title="命令提示符", process="cmd",
                          cls="ConsoleWindowClass", pid=2000, foreground=False)
        ctx, backend = self.landing_ctx(landing=200, foreground=fg, windows=[fg, cmd])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "move", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertTrue(item["ok"], item)
        self.assertEqual([e["type"] for e in backend.events], ["move"])

    def test_N_02_move_out_of_screen_still_refused(self):
        ctx, backend = self._shell_ctx("Shell_TrayWnd")
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "move", "x": 5000, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertEqual(backend.events, [])

    def test_N_02_scroll_cursor_on_taskbar_allowed(self):
        ctx, backend = self._shell_ctx("Shell_TrayWnd")
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "scroll", "amount": 2, "direction": "down"}],
                  "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertTrue(item["ok"], item)
        self.assertEqual([e["type"] for e in backend.events], ["scroll"])

    def test_N_02_scroll_cursor_on_background_cmd_refused(self):
        fg = make_window(hwnd=100, pid=1000)
        cmd = make_window(hwnd=200, title="命令提示符", process="cmd",
                          cls="ConsoleWindowClass", pid=2000, foreground=False)
        ctx, backend = self.landing_ctx(landing=200, foreground=fg, windows=[fg, cmd])
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "scroll", "amount": 2, "direction": "down"}],
                  "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertEqual(backend.events, [])

    def test_N_02_drag_to_background_app_refused(self):
        fg = make_window(hwnd=100, pid=1000)
        other = make_window(hwnd=300, title="微信", process="wechat",
                            cls="WeChatMainWndForPC", pid=3000, foreground=False)
        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=[fg, other])
        ctx.win32_mod = PointMapWin32(fg, [fg, other],
                                      mapping={(10, 10): 100, (900, 500): 300})
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "drag", "from": {"x": 10, "y": 10},
                         "to": {"x": 900, "y": 500}}],
            "settle_ms": 0,
        })
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertIn("跨应用", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_N_02_drag_to_taskbar_allowed(self):
        fg = make_window(hwnd=100, pid=1000)
        tray = make_window(hwnd=200, title="任务栏", process="explorer",
                           cls="Shell_TrayWnd", pid=2000, foreground=False)
        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=[fg, tray])
        ctx.win32_mod = PointMapWin32(fg, [fg, tray],
                                      mapping={(10, 10): 100, (900, 1000): 200})
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "drag", "from": {"x": 10, "y": 10},
                         "to": {"x": 900, "y": 1000}}],
            "settle_ms": 0,
        })
        item = payload["results"][0]
        self.assertTrue(item["ok"], item)
        self.assertEqual([e["type"] for e in backend.events], ["drag"])

    def test_N_02_drag_start_on_background_app_refused(self):
        fg = make_window(hwnd=100, pid=1000)
        other = make_window(hwnd=300, title="微信", process="wechat", pid=3000,
                            foreground=False)
        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=[fg, other])
        ctx.win32_mod = PointMapWin32(fg, [fg, other],
                                      mapping={(10, 10): 300, (900, 500): 100})
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "drag", "from": {"x": 10, "y": 10},
                         "to": {"x": 900, "y": 500}}],
            "settle_ms": 0,
        })
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertIn("起点", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_N_02_spoofed_shell_class_other_process_refused(self):
        """class 是 Progman 但进程不是 explorer：不能当外壳放行（零事件）。"""
        ctx, backend = self._shell_ctx("Progman", title="假桌面", process="evil")
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required", item)
        self.assertEqual(backend.events, [])

    def test_N_02_shell_class_without_process_refused(self):
        """拿不到进程名 → 不猜，按普通后台窗口拒绝。"""
        ctx, backend = self._shell_ctx("Shell_TrayWnd", process=None)
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required", item)
        self.assertEqual(backend.events, [])

    def test_N_02_shell_process_name_normalized(self):
        """进程名规范化：全路径 + .EXE 大小写也认作 explorer。"""
        ctx, backend = self._shell_ctx(
            "Shell_TrayWnd", process="C:\\Windows\\EXPLORER.EXE"
        )
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "x": 10, "y": 10}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertTrue(item["ok"], item)
        self.assertEqual([e["type"] for e in backend.events], ["click"])


# ---------------------------------------------------------------------------
# R1-06 session 贯通
# ---------------------------------------------------------------------------

class TestR1_06Session(BaseCase):
    def _shot(self, session="A"):
        shot = make_shot(controls=[{"id": 1, "cx": 10, "cy": 10}])
        shot["session"] = session
        return shot

    def test_R1_06_cross_session_mark_refused(self):
        ctx = self.ctx(last_shot=self._shot("A"))
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "click", "mark": 1}],
            "session": "B", "settle_ms": 0,
        })
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "not_found")
        self.assertIn("会话", item["error"]["message"])
        self.assertEqual(ctx.input.events, [])

    def test_R1_06_same_session_mark_ok(self):
        ctx = self.ctx(last_shot=self._shot("A"))
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "click", "mark": 1}],
            "session": "A", "settle_ms": 0,
        })
        self.assertTrue(payload["results"][0]["ok"], payload["results"][0])
        self.assertEqual(len(ctx.input.events), 1)

    def test_R1_06_cross_session_ixiy_refused(self):
        shot = make_shot(scale=1.0, capture={"x": 0, "y": 0, "w": 100, "h": 100})
        shot["session"] = "A"
        ctx = self.ctx(last_shot=shot)
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "click", "ix": 10, "iy": 10}],
            "session": "B", "settle_ms": 0,
        })
        self.assertEqual(payload["results"][0]["error"]["code"], "not_found")
        self.assertEqual(ctx.input.events, [])

    def test_R1_06_probe_find_does_not_reuse_other_session_shot(self):
        shot = make_shot(texts=[{"text": "别的会话"}])
        shot["session"] = "A"
        ctx = self.ctx(last_shot=shot)
        calls = []

        def fake_capture(ctx_, args):
            calls.append(args)
            return ([{"text": "当前会话"}], {"engine_lang": "zh"}, {"x": 0, "y": 0}, None)

        with mock.patch.object(probe_mod, "_capture_lines", fake_capture):
            payload = probe_mod.run(ctx, {"kind": "find", "query": "当前",
                                          "session": "B"})
        self.assertEqual(payload["scope"], "ocr")
        self.assertTrue(calls, "跨会话时不应复用 last_shot")

    def test_R1_06_op_see_records_request_session(self):
        ctx = _SeeCtx(self.tmp, session="engine-default")
        with mock.patch.object(server_mod.capture, "grab", _fake_grab):
            payload = server_mod.op_see(ctx, {"session": "A", "ocr": False, "marks": False})
        self.assertEqual(ctx.last_shot["session"], "A")
        with mock.patch.object(server_mod.capture, "grab", _fake_grab):
            server_mod.op_see(ctx, {"ocr": False, "marks": False})
        self.assertEqual(ctx.last_shot["session"], "engine-default")


class _SeeCtx:
    """op_see 的最小 Ctx（避免启动 OCR / 真实输入后端）。"""

    def __init__(self, home, session="test-session"):
        self.home = Path(home)
        self.session = session
        self.config = {}
        self.audit = RecordingAudit()
        self.last_shot = None
        self.shot_count = 0
        self.shots_meta = {}
        self.notes = []
        self.vis = None
        self.input = None
        self.ocr = SimpleNamespace(engine_lang="zh-Hans-CN", langs=["zh-Hans-CN"],
                                   recognize=lambda path, lang=None: {"ok": False,
                                                                      "error": "skip"},
                                   close=lambda: None)
        self.input_info = {"available": False}
        self.memory = None

    def alloc_shot(self):
        self.shot_count += 1
        return self.shot_count


def _fake_grab(target, window, region, include_chrome, screen_info=None):
    return SimpleNamespace(
        image=Image.new("RGB", (64, 48), (10, 20, 30)),
        screen_rect={"x": 0, "y": 0, "w": 64, "h": 48},
        window={"hwnd": 1, "title": "w", "process": "notepad", "pid": 1},
        screen={"x": 0, "y": 0, "width": 1920, "height": 1080},
        notes=[],
    )


# ---------------------------------------------------------------------------
# R1-07 策略黑名单并集 / fail-closed / 可观测
# ---------------------------------------------------------------------------

class TestR1_07PolicyMerge(BaseCase):
    def test_R1_07_custom_combo_keeps_defaults(self):
        self.write_policy({"blocked_key_combos": ["ctrl+q"]})
        policy = guard_mod.Policy.load(self.tmp)
        self.assertFalse(policy.broken)
        self.assertIsNotNone(policy.check_key("alt+f4"))
        self.assertIsNotNone(policy.check_key("ctrl+q"))
        effective = policy.effective_key_combos()
        self.assertIn("alt+f4", effective)
        self.assertIn("ctrl+q", effective)

    def test_R1_07_blank_combo_fail_closed(self):
        self.write_policy({"blocked_key_combos": ["   "]})
        policy = guard_mod.Policy.load(self.tmp)
        self.assertTrue(policy.broken)
        self.assertEqual(policy.check_key("alt+f4")["code"], "guard_blocked")

    def test_R1_07_bare_modifier_combo_fail_closed(self):
        self.write_policy({"blocked_key_combos": ["ctrl+"]})
        policy = guard_mod.Policy.load(self.tmp)
        self.assertTrue(policy.broken)
        self.assertIn("主键", policy.problem)

    def test_R1_07_empty_list_keeps_defaults(self):
        self.write_policy({"blocked_key_combos": []})
        policy = guard_mod.Policy.load(self.tmp)
        self.assertFalse(policy.broken)
        self.assertIsNotNone(policy.check_key("alt+f4"))

    def test_R1_07_status_reports_effective_combos(self):
        self.write_policy({"blocked_key_combos": ["ctrl+q"]})
        ctx = self.ctx()
        payload = probe_mod.run(ctx, {"kind": "status"})
        combos = payload["guard"]["blocked_key_combos"]
        self.assertIn("alt+f4", combos)
        self.assertIn("ctrl+q", combos)


# ---------------------------------------------------------------------------
# N-03 策略三张窗口黑名单：与内置默认并集
# ---------------------------------------------------------------------------

class TestN_03PolicyWindowLists(BaseCase):
    def test_N_03_custom_process_keeps_defaults(self):
        self.write_policy({"blocked_processes": ["myapp"]})
        policy = guard_mod.Policy.load(self.tmp)
        self.assertFalse(policy.broken)
        for name in ("cmd", "taskmgr", "regedit", "myapp"):
            self.assertIsNotNone(
                policy.check_window({"title": "x", "process": name}), name)
        effective = policy.effective_processes()
        self.assertIn("cmd", effective)
        self.assertIn("myapp", effective)

    def test_N_03_empty_titles_do_not_clear_defaults(self):
        self.write_policy({"blocked_titles": []})
        policy = guard_mod.Policy.load(self.tmp)
        self.assertFalse(policy.broken)
        self.assertIsNotNone(
            policy.check_window({"title": "任务管理器", "process": "x"}))
        self.assertIn("任务管理器", policy.effective_titles())

    def test_N_03_custom_title_and_class_are_merged(self):
        self.write_policy({"blocked_titles": ["我的危险窗口"],
                           "blocked_classes": ["myclass"]})
        policy = guard_mod.Policy.load(self.tmp)
        self.assertIsNotNone(policy.check_window({"title": "我的危险窗口"}))
        self.assertIsNotNone(policy.check_window({"class": "MyClass"}))
        self.assertIsNotNone(policy.check_window({"class": "ConsoleWindowClass"}))
        self.assertIn("consolewindowclass", policy.effective_classes())

    def test_N_03_status_reports_effective_lists(self):
        self.write_policy({"blocked_processes": ["myapp"]})
        payload = probe_mod.run(self.ctx(), {"kind": "status"})
        guard = payload["guard"]
        self.assertIn("cmd", guard["blocked_processes"])
        self.assertIn("myapp", guard["blocked_processes"])
        self.assertIn("任务管理器", guard["blocked_titles"])
        self.assertIn("consolewindowclass", guard["blocked_classes"])


# ---------------------------------------------------------------------------
# N-04 审计 session 随请求
# ---------------------------------------------------------------------------

class TestN_04AuditSession(BaseCase):
    def test_N_04_see_audit_uses_request_session(self):
        ctx = _SeeCtx(self.tmp, session="engine-default")
        with mock.patch.object(server_mod.capture, "grab", _fake_grab):
            server_mod.handle_request(
                ctx, {"op": "see", "args": {"session": "A", "ocr": False, "marks": False}})
            server_mod.handle_request(
                ctx, {"op": "see", "args": {"session": "B", "ocr": False, "marks": False}})
        sessions = [e.get("session") for e in ctx.audit.events if e.get("op") == "see"]
        self.assertEqual(sessions, ["A", "B"])
        self.assertEqual(ctx.session, "engine-default", "请求结束后应还原引擎会话")

    def test_N_04_act_audit_uses_request_session(self):
        ctx = self.ctx()
        for sess in ("A", "B"):
            server_mod.handle_request(ctx, {
                "op": "act",
                "args": {"actions": [{"action": "move", "x": 5, "y": 5}],
                         "settle_ms": 0, "session": sess},
            })
        self.assertEqual([e.get("session") for e in ctx.audit.events], ["A", "B"])
        self.assertEqual(ctx.session, "test-session")


# ---------------------------------------------------------------------------
# N-06 ctrl+esc 默认黑名单
# ---------------------------------------------------------------------------

class TestN_06Hotkey(BaseCase):
    def test_N_06_ctrl_esc_blocked_by_default(self):
        policy = guard_mod.Policy.default()
        for combo in ("ctrl+esc", "ctrl+escape", "Control+Esc"):
            self.assertIsNotNone(policy.check_key(combo), combo)
        self.assertIn("ctrl+esc", policy.effective_key_combos())

    def test_N_06_ctrl_esc_act_refused_zero_events(self):
        ctx = self.ctx()
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "key", "key": "ctrl+esc"}], "settle_ms": 0}
        )
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertEqual(ctx.input.events, [])


# ---------------------------------------------------------------------------
# R1-11 环境变量配置接线
# ---------------------------------------------------------------------------

class TestR1_11EnvConfig(BaseCase):
    def test_R1_11_env_session_default(self):
        with mock.patch.dict(os.environ, {"CU_LENS_SESSION": "s9",
                                          "CU_LENS_FAKE_INPUT": "1"}):
            ctx = server_mod.Ctx(self.tmp)
        self.assertEqual(ctx.session, "s9")

    def test_R1_11_explicit_session_wins_over_env(self):
        with mock.patch.dict(os.environ, {"CU_LENS_SESSION": "s9",
                                          "CU_LENS_FAKE_INPUT": "1"}):
            ctx = server_mod.Ctx(self.tmp, "explicit")
        self.assertEqual(ctx.session, "explicit")

    def test_R1_11_vis_default_off(self):
        with mock.patch.dict(os.environ, {"CU_LENS_VIS_DEFAULT": "off",
                                          "CU_LENS_FAKE_INPUT": "1"}):
            ctx = server_mod.Ctx(self.tmp)
        self.assertFalse(ctx.config["visDefault"])
        self.assertEqual(ctx.vis.resolve("x"),
                         {"enabled": False, "source": "default"})

    def test_R1_11_ocr_lang_default(self):
        with mock.patch.dict(os.environ, {"CU_LENS_OCR_LANG": "en-US",
                                          "CU_LENS_FAKE_INPUT": "1"}):
            ctx = server_mod.Ctx(self.tmp)
        self.assertEqual(ctx.config["ocrLang"], "en-US")
        self.assertEqual(wait_mod._ocr_lang(ctx, {}), "en-US")
        self.assertEqual(probe_mod._ocr_lang(ctx, {}), "en-US")
        self.assertEqual(wait_mod._ocr_lang(ctx, {"ocr_lang": "zh-Hans-CN"}),
                         "zh-Hans-CN")


# ---------------------------------------------------------------------------
# R1-12 词表统一
# ---------------------------------------------------------------------------

class TestR1_12Vocabulary(BaseCase):
    def test_R1_12_wait_accepts_gone_alias(self):
        state = wait_mod._init_state("text", {"text": "x", "text_state": "gone"})
        self.assertEqual(state["state"], "disappear")

    def test_R1_12_wait_still_accepts_disappear(self):
        state = wait_mod._init_state("text", {"text": "x", "text_state": "disappear"})
        self.assertEqual(state["state"], "disappear")

    def test_R1_12_act_expect_accepts_disappear_alias(self):
        exp = actions_mod._normalize_expect({"text": "x", "text_state": "disappear"}, "e")
        self.assertEqual(exp["state"], "gone")
        exp2 = actions_mod._normalize_expect({"text": "x", "text_state": "gone"}, "e")
        self.assertEqual(exp2["state"], "gone")


# ---------------------------------------------------------------------------
# R1-14 剪贴板：不要清掉用户的非文本内容
# ---------------------------------------------------------------------------

class _FakeClipboard:
    def __init__(self, text="原文", non_text=False, probe_missing=False):
        self.text = text
        self.non_text = non_text
        self.probe_missing = probe_missing
        self.sets = []
        self.clears = 0
        self.probes = 0

    def get(self):
        return self.text

    def set(self, text):
        self.sets.append(text)
        self.text = text
        return True

    def clear(self):
        self.clears += 1
        self.text = None
        return True

    def has_non_text(self):
        self.probes += 1
        return None if self.probe_missing else self.non_text

    def api(self):
        data = {"get": self.get, "set": self.set, "clear": self.clear}
        if not self.probe_missing:
            data["has_non_text"] = self.has_non_text
        return data


class _ClipboardBackend(input_mod.InputBackend):
    """真实后端 + 假剪贴板；键盘事件只记录不发送。"""

    def __init__(self, clipboard):
        super().__init__(clipboard_api=clipboard.api())
        self.typed = []
        self.keys = []
        self.sent_events = 0
        self._pos = (0, 0)

    def _send(self, *inputs):
        self.sent_events += len(inputs)
        return len(inputs)

    def _cursor_raw(self):
        return self._pos

    def _type_unicode(self, text):
        self.typed.append(text)
        return len(text)

    def _key_vk(self, vk, up=False, extended=False):
        self.keys.append((vk, up, extended))
        return 1


class TestR1_14Clipboard(BaseCase):
    def test_R1_14_text_only_clipboard_restores_text(self):
        clip = _FakeClipboard(text="原来的文本", non_text=False)
        with _patch_user32():
            backend = _ClipboardBackend(clip)
            result = backend.type_text("你好，世界", paste=True)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["method"], "clipboard")
        self.assertEqual(clip.sets, ["你好，世界", "原来的文本"])
        self.assertEqual(clip.clears, 0)
        self.assertEqual(backend.typed, [])

    def test_R1_14_non_text_clipboard_uses_unicode_without_set(self):
        clip = _FakeClipboard(text=None, non_text=True)
        with _patch_user32():
            backend = _ClipboardBackend(clip)
            result = backend.type_text("你好，世界", paste=True)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["method"], "unicode")
        self.assertEqual(clip.sets, [], "含图片/文件格式时不得写剪贴板")
        self.assertEqual(clip.clears, 0)
        self.assertGreater(result.get("chunks") or 0, 0)
        self.assertGreater(backend.sent_events, 0)
        self.assertTrue(any("非文本" in note for note in result.get("notes") or []))

    def test_R1_14_empty_clipboard_never_clears(self):
        clip = _FakeClipboard(text=None, non_text=False)
        with _patch_user32():
            backend = _ClipboardBackend(clip)
            result = backend.type_text("你好，世界", paste=True)
        self.assertEqual(result["method"], "clipboard")
        self.assertEqual(clip.sets, ["你好，世界"], "空剪贴板没有可恢复内容，不应写回")
        self.assertEqual(clip.clears, 0, "backup=None 时绝不能 clear()")

    def test_R1_14_unknown_formats_falls_back_to_unicode(self):
        clip = _FakeClipboard(text="原来的文本", non_text=False, probe_missing=True)
        with _patch_user32():
            backend = _ClipboardBackend(clip)
            result = backend.type_text("你好，世界", paste=True)
        self.assertEqual(result["method"], "unicode")
        self.assertEqual(clip.sets, [])
        self.assertEqual(clip.clears, 0)
        self.assertGreater(result.get("chunks") or 0, 0)
        self.assertGreater(backend.sent_events, 0)


# ---------------------------------------------------------------------------
# R1-15 pixel + region
# ---------------------------------------------------------------------------

class TestR1_15PixelRegion(BaseCase):
    def test_R1_15_region_is_search_scope_single_point(self):
        path = self.tmp / "solid.png"
        Image.new("RGB", (20, 20), (10, 20, 30)).save(str(path))
        for x, y in ((0, 0), (5, 7), (19, 19)):
            payload = probe_mod.run(self.ctx(), {
                "kind": "pixel", "image": str(path), "x": x, "y": y,
                "region": {"x": 0, "y": 0, "w": 20, "h": 20},
            })
            self.assertEqual(payload["color"], "#0a141e", (x, y))
            self.assertEqual(payload["rgb"], [10, 20, 30])
            self.assertFalse(payload.get("average"))


# ---------------------------------------------------------------------------
# R1-16 明细字段 / 顶层 expect
# ---------------------------------------------------------------------------

class TestR1_16Detail(BaseCase):
    def test_R1_16_skipped_result_has_elapsed_ms(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {
            "actions": [
                {"action": "click", "mark": 99},
                {"action": "move", "x": 10, "y": 10},
            ],
            "stop_on_error": True, "settle_ms": 0,
        })
        skipped = payload["results"][1]
        self.assertTrue(skipped["skipped"])
        self.assertIn("elapsed_ms", skipped)
        self.assertEqual(skipped["elapsed_ms"], 0)

    def test_R1_16_batch_expect_does_not_override_action_expect(self):
        done = self.tmp / "done.txt"
        done.write_text("ok", encoding="utf-8")
        missing = self.tmp / "missing.txt"
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 10, "y": 10,
                         "expect": {"file": {"path": str(done), "state": "appear"},
                                    "timeout_ms": 200, "interval_ms": 20}}],
            "expect": {"file": {"path": str(missing), "state": "appear"},
                       "timeout_ms": 50, "interval_ms": 20},
            "settle_ms": 0,
        })
        item = payload["results"][0]
        self.assertTrue(item["expect"]["ok"], item["expect"])
        self.assertTrue(payload["batch_expect"]["timeout"])
        self.assertFalse(payload["batch_expect"]["ok"])


# ---------------------------------------------------------------------------
# R1-18 expect 超时上限
# ---------------------------------------------------------------------------

class TestR1_18ExpectCap(BaseCase):
    def test_R1_18_expect_timeout_over_cap_is_bad_args(self):
        ctx = self.ctx()
        with self.assertRaises(ValueError):
            actions_mod.run(ctx, {
                "actions": [{"action": "move", "x": 10, "y": 10}],
                "expect": {"file": {"path": str(self.tmp / "x"), "state": "appear"},
                           "timeout_ms": 100001},
            })

    def test_R1_18_expect_timeout_at_cap_accepted(self):
        exp = actions_mod._normalize_expect(
            {"file": {"path": str(self.tmp / "x"), "state": "appear"},
             "timeout_ms": 100000}, "e")
        self.assertEqual(exp["timeout_ms"], 100000)


# ---------------------------------------------------------------------------
# R1-19 probe file/dir 审计
# ---------------------------------------------------------------------------

class TestR1_19ProbeAudit(BaseCase):
    def test_R1_19_file_probe_audited_without_content(self):
        path = self.tmp / "secret.txt"
        path.write_text("SECRET-CONTENT", encoding="utf-8")
        ctx = self.ctx()
        probe_mod.run(ctx, {"kind": "file", "path": str(path), "tail": True})
        event = ctx.audit.events[-1]
        self.assertEqual(event["op"], "probe")
        self.assertEqual(event["kind"], "file")
        self.assertEqual(Path(event["path"]), path.absolute())
        self.assertNotIn("SECRET-CONTENT", json.dumps(event, ensure_ascii=False))

    def test_R1_19_dir_probe_audited(self):
        sub = self.tmp / "folder"
        sub.mkdir()
        (sub / "a.txt").write_text("x", encoding="utf-8")
        ctx = self.ctx()
        probe_mod.run(ctx, {"kind": "dir", "path": str(sub)})
        event = ctx.audit.events[-1]
        self.assertEqual(event["op"], "probe")
        self.assertEqual(event["kind"], "dir")


if __name__ == "__main__":
    unittest.main(verbosity=2)


# ---------------------------------------------------------------------------
# 跨应用拖放白名单（cross_app_drag_targets）与松手前复核
# ---------------------------------------------------------------------------

class _SwitchDropWin32(PointMapWin32):
    """预检和松手前复核对同一坐标返回不同窗口（模拟拖拽途中落点被换掉）。"""

    def __init__(self, *args, switch_point=None, override_hwnd=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.switch_point = switch_point
        self.override_hwnd = override_hwnd
        self._hits = {}

    def window_from_point(self, x, y):
        key = (int(x), int(y))
        self._hits[key] = self._hits.get(key, 0) + 1
        if key == self.switch_point and self._hits[key] >= 2:
            return self.override_hwnd
        return super().window_from_point(x, y)


class TestCrossAppDrag(BaseCase):
    """跨应用拖拽：默认拒绝；只有 guard.policy.json 的 cross_app_drag_targets
    显式放行的 drag 终点才允许跨应用，且仍受受保护窗口护栏约束。"""

    def _target_ctx(self, policy_data, *, target=None, foreground=None, mapping=None,
                    windows=None):
        fg = foreground if foreground is not None else make_window(hwnd=100, pid=1000)
        if target is None:
            target = make_window(hwnd=300, title="微信", process="wechat",
                                 cls="WeChatMainWndForPC", pid=3000, foreground=False)
        wins = windows if windows is not None else [fg, target]
        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=wins)
        ctx.win32_mod = PointMapWin32(
            fg, wins, mapping=mapping or {(10, 10): 100, (900, 500): 300},
        )
        if policy_data is not None:
            self.write_policy(policy_data)
        return ctx, backend, fg, target

    @staticmethod
    def _drag():
        return {"actions": [{"action": "drag", "from": {"x": 10, "y": 10},
                             "to": {"x": 900, "y": 500}}], "settle_ms": 0}

    def test_cross_app_drag_allowed_by_process_allowlist(self):
        ctx, backend, _, _ = self._target_ctx({"cross_app_drag_targets": ["wechat"]})
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertTrue(item["ok"], item)
        self.assertEqual([e["type"] for e in backend.events], ["drag"])

    def test_cross_app_drag_allowlist_full_path_process_normalized(self):
        ctx, backend, _, _ = self._target_ctx({"cross_app_drag_targets": [
            "C:\\Program Files\\Tencent\\WeChat.EXE"]})
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertTrue(item["ok"], item)
        self.assertEqual([e["type"] for e in backend.events], ["drag"])

    def test_cross_app_drag_allowlist_class_and_title(self):
        ctx, backend, _, _ = self._target_ctx({"cross_app_drag_targets": [
            {"process": "wechat", "class": "WeChatMainWndForPC", "title": "微信"}]})
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertTrue(item["ok"], item)
        self.assertEqual([e["type"] for e in backend.events], ["drag"])

    def test_cross_app_drag_title_substring_match(self):
        target = make_window(hwnd=300, title="微信 - 聊天窗口", process="wechat",
                             cls="WeChatMainWndForPC", pid=3000, foreground=False)
        ctx, backend, _, _ = self._target_ctx({"cross_app_drag_targets": [
            {"process": "wechat", "title": "微信 - 聊天"}]}, target=target)
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertTrue(item["ok"], item)
        self.assertEqual([e["type"] for e in backend.events], ["drag"])

    def test_cross_app_drag_allowlist_class_mismatch_refused(self):
        ctx, backend, _, _ = self._target_ctx({"cross_app_drag_targets": [
            {"process": "wechat", "class": "OtherClass"}]})
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertIn("白名单", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_cross_app_drag_empty_allowlist_still_refused(self):
        ctx, backend, _, _ = self._target_ctx({"cross_app_drag_targets": []})
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertIn("白名单", item["error"]["message"])
        self.assertEqual(backend.events, [])
        self.assertEqual(guard_mod.Policy.default().effective_cross_app_drag_targets(), [])

    def test_allowlist_does_not_allow_background_click(self):
        ctx, backend, _, _ = self._target_ctx({"cross_app_drag_targets": ["wechat"]})
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "click", "x": 900, "y": 500}], "settle_ms": 0})
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertEqual(backend.events, [])

    def test_allowlist_does_not_allow_drag_start_on_background_app(self):
        fg = make_window(hwnd=100, pid=1000)
        target = make_window(hwnd=300, title="微信", process="wechat",
                             cls="WeChatMainWndForPC", pid=3000, foreground=False)
        ctx, backend, _, _ = self._target_ctx(
            {"cross_app_drag_targets": ["wechat"]}, target=target, foreground=fg,
            mapping={(10, 10): 300, (900, 500): 100})
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertIn("起点", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_cross_app_drag_allowlist_blocked_process_fail_closed(self):
        self.write_policy({"cross_app_drag_targets": ["cmd"]})
        pol = guard_mod.Policy.load(self.tmp)
        self.assertTrue(pol.broken)
        self.assertIn("受保护进程", pol.problem)
        self.assertFalse(pol.cross_app_drag_allowed({"process": "cmd"}))
        ctx, backend, _, _ = self._target_ctx(None)
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertIn("fail-closed", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_cross_app_drag_allowlist_blocked_class_fail_closed(self):
        self.write_policy({"cross_app_drag_targets": [
            {"process": "evil", "class": "ConsoleWindowClass"}]})
        pol = guard_mod.Policy.load(self.tmp)
        self.assertTrue(pol.broken)
        self.assertIn("受保护窗口类", pol.problem)
        self.assertFalse(pol.cross_app_drag_allowed(
            {"process": "evil", "class": "ConsoleWindowClass"}))

    def test_cross_app_drag_malformed_allowlist_fail_closed(self):
        bad_values = [
            "wechat",
            [123],
            [{}],
            [{"process": ""}],
            [{"process": "*"}],
            [{"process": "wechat", "clss": "X"}],
            [{"process": "wechat", "class": 5}],
            [{"process": "wechat", "title": ""}],
            [{"title": "只有标题"}],
        ]
        for value in bad_values:
            self.write_policy({"cross_app_drag_targets": value})
            pol = guard_mod.Policy.load(self.tmp)
            self.assertTrue(pol.broken, value)
            self.assertIn("fail-closed", pol.problem or "", value)
            self.assertFalse(pol.cross_app_drag_allowed({"process": "wechat"}), value)
            self.assertEqual(pol.check_key("alt+f4")["code"], "guard_blocked", value)

    def test_cross_app_drag_broken_policy_fail_closed(self):
        self.write_policy("{broken json")
        ctx, backend, _, _ = self._target_ctx(None)
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertIn("fail-closed", item["error"]["message"])
        self.assertEqual(backend.events, [])

    def test_cross_app_drag_pre_drop_target_swapped_aborts(self):
        fg = make_window(hwnd=100, pid=1000)
        allowed = make_window(hwnd=300, title="微信", process="wechat",
                              cls="WeChatMainWndForPC", pid=3000, foreground=False)
        other = make_window(hwnd=400, title="记事本", process="notepad",
                            cls="Notepad", pid=4000, foreground=False)
        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=[fg, allowed, other])
        ctx.win32_mod = _SwitchDropWin32(
            fg, [fg, allowed, other],
            mapping={(10, 10): 100, (900, 500): 300}, default=300,
            switch_point=(900, 500), override_hwnd=400)
        self.write_policy({"cross_app_drag_targets": ["wechat"]})
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertFalse(item["ok"])
        self.assertTrue(item["refused"])
        self.assertEqual(item["error"]["code"], "foreground_required")
        self.assertIn("松手前复核", item["error"]["message"])
        self.assertIn("已取消拖放", item["error"]["message"])
        self.assertEqual([e["type"] for e in backend.events], ["drag_aborted"])
        self.assertEqual(backend.cursor(), {"x": 10, "y": 10})

    def test_cross_app_drag_pre_drop_target_becomes_protected_aborts(self):
        fg = make_window(hwnd=100, pid=1000)
        allowed = make_window(hwnd=300, title="微信", process="wechat",
                              cls="WeChatMainWndForPC", pid=3000, foreground=False)
        cmd = make_window(hwnd=500, title="命令提示符", process="cmd",
                          cls="ConsoleWindowClass", pid=5000, foreground=False)
        backend = RecordingBackend()
        ctx = self.ctx(inp=backend, foreground=fg, windows=[fg, allowed, cmd])
        ctx.win32_mod = _SwitchDropWin32(
            fg, [fg, allowed, cmd],
            mapping={(10, 10): 100, (900, 500): 300}, default=300,
            switch_point=(900, 500), override_hwnd=500)
        self.write_policy({"cross_app_drag_targets": ["wechat"]})
        payload = actions_mod.run(ctx, self._drag())
        item = payload["results"][0]
        self.assertEqual(item["error"]["code"], "guard_blocked")
        self.assertIn("松手前复核", item["error"]["message"])
        self.assertEqual([e["type"] for e in backend.events], ["drag_aborted"])
        self.assertEqual(backend.cursor(), {"x": 10, "y": 10})

    def test_status_reports_cross_app_drag_targets(self):
        self.write_policy({"cross_app_drag_targets": [
            "notepad", {"process": "wechat", "class": "WeChatMainWndForPC"}]})
        payload = probe_mod.run(self.ctx(), {"kind": "status"})
        targets = payload["guard"]["cross_app_drag_targets"]
        self.assertIn({"process": "notepad"}, targets)
        self.assertIn({"process": "wechat", "class": "wechatmainwndforpc"}, targets)


class _BlockedReturnBackend(_TrackedRealBackend):
    """松手前取消时把光标移回起点会失败的后端（验证 Esc 兜底取消）。"""

    def __init__(self):
        super().__init__()
        self.start_moves = 0

    def _move_abs(self, x, y):
        if int(x) == 100 and int(y) == 200:
            self.start_moves += 1
            if self.start_moves >= 2:
                return 0
        return super()._move_abs(x, y)


class TestPreDropBackend(BaseCase):
    """真实 InputBackend.drag(pre_drop=...) 的取消路径。"""

    def test_pre_drop_abort_moves_back_before_leftup(self):
        with _patch_user32():
            backend = _TrackedRealBackend()
            calls = []

            def pre_drop(x, y):
                calls.append((x, y))
                return {"code": "foreground_required",
                        "message": "落点已变", "detail": {"phase": "pre_drop"}}

            result = backend.drag(100, 200, 300, 400, duration_ms=0, pre_drop=pre_drop)
        self.assertEqual(calls, [(300, 400)])
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "foreground_required")
        self.assertEqual(result["cursor"], {"x": 100, "y": 200})
        self.assertEqual(backend.pos, (100, 200))
        self.assertEqual(len(backend.mouse), 2, backend.mouse)  # LEFTDOWN + LEFTUP

    def test_pre_drop_ok_completes_drag(self):
        with _patch_user32():
            backend = _TrackedRealBackend()
            result = backend.drag(100, 200, 300, 400, duration_ms=0,
                                  pre_drop=lambda x, y: None)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["cursor"], {"x": 300, "y": 400})
        self.assertEqual(backend.pos, (300, 400))

    def test_pre_drop_abort_move_back_failure_sends_escape(self):
        with _patch_user32():
            backend = _BlockedReturnBackend()
            result = backend.drag(100, 200, 300, 400, duration_ms=0,
                                  pre_drop=lambda x, y: {"code": "guard_blocked",
                                                         "message": "落点被拦"})
        self.assertFalse(result["ok"])
        self.assertIn((0x1B, False), backend.keys)
        self.assertIn((0x1B, True), backend.keys)
        self.assertEqual(len(backend.mouse), 2, backend.mouse)
