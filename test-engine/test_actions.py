# -*- coding: utf-8 -*-
"""T3a 动作层单测：FakeInput + mock ctx，不启动 GUI、不注入真实键鼠、不联网。

覆盖（任务要求）：
  - mark / find / x-y / ix-iy 目标解析；
  - guard 拦截 taskmgr、热键黑名单、策略文件覆盖与损坏 fail-closed；
  - 批量 stop_on_error 的 skipped；
  - input_blocked（回读偏差 30px）；
  - expect（file/text/change/pixel/window，超时不把动作判失败）；
  - 审计写入；vis 开关与 changed 三态；
  - key 解析器、中文/长文本逐词块注入（FakeInput 记录 method/pace）。
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

PROJECT = Path(__file__).resolve().parent.parent
ENGINE = PROJECT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import actions as actions_mod  # noqa: E402
import guard as guard_mod  # noqa: E402
import input as input_mod  # noqa: E402


# ---------------------------------------------------------------------------
# 假件
# ---------------------------------------------------------------------------

class FakeImage:
    def __init__(self, width=200, height=200, pixel=(255, 255, 255)):
        self.width = int(width)
        self.height = int(height)
        self.pixel = pixel
        self.saved = []

    def save(self, path, fmt=None):
        self.saved.append((str(path), fmt))
        Path(path).write_bytes(b"\x89PNG\r\n\x1a\nfake")
        return True

    def getpixel(self, pos):
        return self.pixel


class FakeCapture:
    """grab(target, window, region, include_chrome, screen_info) 的替身。"""

    def __init__(self):
        self.calls = []
        self.fail = False
        self.pixel = (255, 255, 255)

    def grab(self, target, window, region, include_chrome, screen_info):
        self.calls.append({
            "target": target,
            "window": window,
            "region": dict(region) if isinstance(region, dict) else region,
            "include_chrome": include_chrome,
            "screen_info": screen_info,
        })
        if self.fail:
            raise RuntimeError("fake capture failure")
        if target == "screen" and isinstance(region, dict):
            rect = dict(region)
        else:
            rect = {"x": 0, "y": 0, "w": 200, "h": 200}
        image = FakeImage(rect["w"], rect["h"], self.pixel)
        return SimpleNamespace(image=image, screen_rect=rect,
                               window=window, screen=screen_info)


class FakeVis:
    """vis.capture_snapshot / vis.diff 的替身。"""

    def __init__(self, changed=True, ratio=0.12):
        self.changed = bool(changed)
        self.ratio = float(ratio)
        self.snapshot_calls = []
        self.diff_calls = []

    def capture_snapshot(self, image, region=None):
        self.snapshot_calls.append({"image": image, "region": region})
        return {"image": image, "region": region}

    def diff(self, a, b, region=None, grid=32):
        self.diff_calls.append({"region": region, "grid": grid})
        regions = [{"x": 10, "y": 10, "w": 20, "h": 20}] if self.changed else []
        return {"changed": self.changed, "ratio": self.ratio, "regions": regions}


class FakeVisState:
    def __init__(self, enabled=True):
        self._enabled = bool(enabled)

    def enabled(self):
        return self._enabled


class FakeOCR:
    def __init__(self, lines=None):
        self.lines = [dict(x) for x in (lines or [])]
        self.calls = []

    def recognize(self, path, lang=None):
        self.calls.append({"path": str(path), "lang": lang,
                           "exists": os.path.exists(path)})
        return {"ok": True, "lines": [dict(x) for x in self.lines],
                "engine_lang": "zh-Hans-CN", "ms": 1}


class FakeFind:
    def __init__(self, mapping=None):
        self.mapping = mapping or {}
        self.calls = []

    @staticmethod
    def normalize(value):
        import unicodedata
        text = unicodedata.normalize("NFKC", str(value)).lower()
        return "".join(text.split())

    def search(self, lines, query, near=None, limit=10):
        self.calls.append({"query": query, "lines": len(lines or [])})
        if query in self.mapping:
            return [dict(m) for m in self.mapping[query][:limit]]
        needle = self.normalize(query)
        hits = []
        for line in lines or []:
            if needle and needle in self.normalize(line.get("text")):
                hit = dict(line)
                hit.setdefault("score", 1.0)
                hits.append(hit)
        return hits[:limit]


class RecordingAudit:
    def __init__(self):
        self.events = []

    def append(self, event):
        self.events.append(event)


def make_window(hwnd=100, title="测试记事本", process="notepad", cls="Notepad",
                pid=1000, foreground=True):
    return {
        "hwnd": int(hwnd),
        "title": title,
        "class": cls,
        "process": process,
        "pid": int(pid),
        "rect": {"x": 0, "y": 0, "w": 800, "h": 600},
        "client": {"x": 0, "y": 30, "w": 800, "h": 570},
        "foreground": bool(foreground),
        "minimized": False,
        "visible": True,
    }


class FakeWin32:
    def __init__(self, foreground=None, windows=None):
        self.foreground = foreground if foreground is not None else make_window()
        self.windows = list(windows) if windows is not None else [self.foreground]

    def foreground_window(self):
        return self.foreground

    def window_info(self, hwnd):
        for win in self.windows:
            if int(win.get("hwnd", -1)) == int(hwnd):
                return win
        return None

    def is_foreground(self, hwnd):
        return self.foreground is not None and int(self.foreground.get("hwnd", -1)) == int(hwnd)

    def find_window(self, title_contains=None, hwnd=None, pid=None, foreground=False):
        for win in self.windows:
            if hwnd is not None and int(win.get("hwnd", -1)) == int(hwnd):
                return win
            if pid is not None and int(win.get("pid", -1)) == int(pid):
                return win
            if title_contains and title_contains.lower() in (win.get("title") or "").lower():
                return win
        return None

    def list_windows(self, visible_only=True):
        return list(self.windows)

    def set_foreground(self, hwnd):
        win = self.window_info(hwnd)
        if win is None:
            return False
        self.foreground = win
        for item in self.windows:
            item["foreground"] = int(item.get("hwnd", -1)) == int(hwnd)
        return True

    def process_name(self, pid):
        for win in self.windows:
            if int(win.get("pid", -1)) == int(pid):
                return win.get("process")
        return None

    def screen_info(self):
        return {"width": 1920, "height": 1080, "dpi": 96,
                "monitors": [{"index": 0, "x": 0, "y": 0,
                              "width": 1920, "height": 1080, "primary": True}]}


class MockCtx:
    def __init__(self, home, *, inp=None, foreground=None, windows=None,
                 last_shot=None, vis_enabled=True, vis_changed=True,
                 ocr_lines=None, capture=None, policy=None):
        self.home = Path(home)
        self.session = "test-session"
        self.config = {"vis_default": True}
        self.input = inp if inp is not None else input_mod.FakeInput()
        self.audit = RecordingAudit()
        self.memory = None
        self.vis = FakeVisState(vis_enabled)
        self.last_shot = last_shot
        fg = foreground if foreground is not None else make_window()
        if windows is None:
            windows = [fg]
        self.win32_mod = FakeWin32(fg, windows)
        self.capture_mod = capture if capture is not None else FakeCapture()
        self.vis_mod = FakeVis(changed=vis_changed)
        self.ocr = FakeOCR(ocr_lines)
        self.find_mod = FakeFind()
        if policy is not None:
            self.guard_policy = policy


def make_shot(controls=None, texts=None, window=None, scale=0.5,
              capture=None, image=None, age_ms=100, shot=7):
    return {
        "shot": shot,
        "scale": scale,
        "capture": capture if capture is not None else {"x": 10, "y": 20, "w": 800, "h": 600},
        "image": image if image is not None else {"width": 1280, "height": 800},
        "controls": list(controls or []),
        "texts": list(texts or []),
        "window": window,
        "age_ms": age_ms,
    }


class BaseCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cu-lens-act-test-"))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("CU_LENS_VIS", "CU_LENS_FAKE_INPUT", "CU_LENS_GUARD_POLICY"):
            os.environ.pop(name, None)

    def ctx(self, **kwargs):
        return MockCtx(self.tmp, **kwargs)

    def write_policy(self, data):
        path = self.tmp / "guard.policy.json"
        if isinstance(data, str):
            path.write_text(data, encoding="utf-8")
        else:
            path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return path

    @staticmethod
    def click_events(fake):
        return [e for e in fake.events if e.get("type") in ("click", "double_click", "right_click")]


# ---------------------------------------------------------------------------
# input.py 单元
# ---------------------------------------------------------------------------

class TestInputUnit(BaseCase):
    def test_parse_key_combo(self):
        parsed = input_mod.parse_key("Ctrl+Shift+Esc")
        self.assertEqual(parsed["modifiers"], ["ctrl", "shift"])
        self.assertEqual(parsed["key"], "esc")
        self.assertEqual(parsed["vk"], 0x1B)
        self.assertEqual(input_mod.parse_key("f5")["vk"], 0x74)
        self.assertEqual(input_mod.parse_key("win+r")["modifiers"], ["win"])
        self.assertEqual(input_mod.parse_key("enter")["vk"], 0x0D)
        self.assertEqual(input_mod.parse_key("ctrl+a")["modifiers"], ["ctrl"])

    def test_parse_key_invalid(self):
        for bad in ("", "ctrl+", "ctrl+foo", "ctrl+a+b", None):
            with self.assertRaises(ValueError):
                input_mod.parse_key(bad)

    def test_needs_clipboard(self):
        self.assertTrue(input_mod.needs_clipboard("你好"))
        self.assertTrue(input_mod.needs_clipboard("a" * 21))
        self.assertFalse(input_mod.needs_clipboard("hello"))
        self.assertFalse(input_mod.needs_clipboard("a" * 20))

    def test_fake_input_records_and_readback(self):
        fake = input_mod.FakeInput(cursor=(10, 20))
        self.assertEqual(fake.cursor(), {"x": 10, "y": 20})
        self.assertTrue(fake.move(100, 200)["ok"])
        self.assertEqual(fake.cursor(), {"x": 100, "y": 200})
        self.assertEqual(fake.events[-1]["type"], "move")
        fake.click(150, 250)
        self.assertEqual(fake.events[-1]["type"], "click")
        self.assertEqual(fake.cursor(), {"x": 150, "y": 250})

    def test_fake_input_blocked_readback(self):
        fake = input_mod.FakeInput(cursor=(5, 5), blocked=True)
        result = fake.click(100, 200)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "input_blocked")
        self.assertEqual(result["cursor"], {"x": 5, "y": 5})

    def test_fake_input_readback_offset_30(self):
        fake = input_mod.FakeInput(cursor=(0, 0), readback_offset=(30, 0))
        result = fake.click(200, 200)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "input_blocked")
        self.assertEqual(result["detail"]["deviation_px"], 30)

    def test_create_backend_env(self):
        with mock.patch.dict(os.environ, {input_mod.FAKE_ENV: "1"}):
            self.assertIsInstance(input_mod.create_backend(), input_mod.FakeInput)
        self.assertIsInstance(input_mod.create_backend(fake=True), input_mod.FakeInput)


# ---------------------------------------------------------------------------
# guard.py 单元
# ---------------------------------------------------------------------------

class TestGuardUnit(BaseCase):
    def test_default_blocks_taskmgr(self):
        policy = guard_mod.Policy.default()
        result = policy.check_window({"title": "任务管理器", "process": "Taskmgr.exe",
                                      "class": "TaskManagerWindow"})
        self.assertIsNotNone(result)
        self.assertEqual(result["code"], "guard_blocked")
        self.assertIn("受保护", result["message"])

    def test_default_allows_notepad(self):
        policy = guard_mod.Policy.default()
        self.assertIsNone(policy.check_window(
            {"title": "无标题 - 记事本", "process": "notepad", "class": "Notepad"}))

    def test_short_title_exact_match(self):
        policy = guard_mod.Policy.default()
        self.assertIsNotNone(policy.check_window({"title": "设置", "process": "foo"}))
        # 短标题只做精确匹配，避免误伤浏览器标题
        self.assertIsNone(policy.check_window({"title": "页面设置 - Chrome", "process": "chrome"}))

    def test_key_blacklist(self):
        policy = guard_mod.Policy.default()
        for combo in ("ctrl+shift+esc", "Ctrl+Shift+Escape", "win+r", "Win+R",
                      "alt+f4", "ALT+F4", "control+shift+enter", "ctrl+alt+del"):
            self.assertIsNotNone(policy.check_key(combo), combo)
        self.assertIsNotNone(policy.check_key("win+shift+r"))
        self.assertIsNone(policy.check_key("ctrl+a"))
        self.assertIsNone(policy.check_key("enter"))

    def test_canonical_combo(self):
        self.assertEqual(guard_mod.canonical_combo("Control + Shift + Escape"),
                         "ctrl+shift+esc")
        self.assertEqual(guard_mod.canonical_combo("Alt+F4"), "alt+f4")
        self.assertEqual(guard_mod.canonical_combo(""), "")

    def test_policy_override(self):
        self.write_policy({"blocked_processes": ["notepad"]})
        policy = guard_mod.Policy.load(self.tmp)
        self.assertFalse(policy.broken)
        self.assertEqual(policy.source, "file")
        self.assertIsNotNone(policy.check_window({"title": "x", "process": "notepad.exe"}))
        # 未覆盖的列表仍用默认（taskmgr 被默认标题规则拦住）
        self.assertIsNotNone(policy.check_window({"title": "任务管理器", "process": "other"}))

    def test_policy_broken_fail_closed(self):
        self.write_policy("{ this is not json ")
        policy = guard_mod.Policy.load(self.tmp)
        self.assertTrue(policy.broken)
        self.assertIn("fail-closed", policy.problem)
        self.assertEqual(policy.check_key("ctrl+a")["code"], "guard_blocked")
        self.assertEqual(policy.check_window({"title": "x", "process": "notepad"})["code"],
                         "guard_blocked")

    def test_policy_wrong_type_fail_closed(self):
        self.write_policy({"blocked_processes": "notepad"})
        policy = guard_mod.Policy.load(self.tmp)
        self.assertTrue(policy.broken)
        self.assertIn("字符串数组", policy.problem)

    def test_policy_path_directory_fail_closed(self):
        (self.tmp / "guard.policy.json").mkdir()
        policy = guard_mod.Policy.load(self.tmp)
        self.assertTrue(policy.broken)
        self.assertIn("不是普通文件", policy.problem)

    def test_missing_policy_uses_default(self):
        policy = guard_mod.Policy.load(self.tmp)
        self.assertFalse(policy.broken)
        self.assertEqual(policy.source, "default")

    def test_check_point_info(self):
        policy = guard_mod.Policy.default()
        screen = {"width": 1920, "height": 1080}
        self.assertIsNone(policy.check_point_info(100, 100, screen))
        self.assertIsNotNone(policy.check_point_info(5000, 100, screen))


# ---------------------------------------------------------------------------
# 参数校验（ValueError → server bad_args）
# ---------------------------------------------------------------------------

class TestActionsValidation(BaseCase):
    def assert_bad(self, args):
        ctx = self.ctx()
        with self.assertRaises(ValueError):
            actions_mod.run(ctx, args)
        self.assertEqual(ctx.input.events, [])
        self.assertEqual(ctx.capture_mod.calls, [])

    def test_unknown_action(self):
        self.assert_bad({"actions": [{"action": "hack", "x": 1, "y": 2}]})

    def test_two_targets(self):
        self.assert_bad({"actions": [{"action": "click", "mark": 1, "x": 1, "y": 2}]})

    def test_missing_y(self):
        self.assert_bad({"actions": [{"action": "click", "x": 10}]})

    def test_mark_range(self):
        self.assert_bad({"actions": [{"action": "click", "mark": 0}]})

    def test_type_with_target(self):
        self.assert_bad({"actions": [{"action": "type", "text": "hi", "x": 1, "y": 1}]})

    def test_empty_actions(self):
        self.assert_bad({"actions": []})

    def test_batch_too_many(self):
        actions = [{"action": "click", "x": i, "y": i} for i in range(21)]
        self.assert_bad({"actions": actions})

    def test_bad_key(self):
        self.assert_bad({"actions": [{"action": "key", "key": "ctrl+foo"}]})

    def test_bad_scroll_direction(self):
        self.assert_bad({"actions": [{"action": "scroll", "amount": 1, "direction": "sideways"}]})

    def test_focus_two_selectors(self):
        self.assert_bad({"actions": [{"action": "focus_window",
                                      "title_contains": "x", "hwnd": 1}]})

    def test_drag_missing_to(self):
        self.assert_bad({"actions": [{"action": "drag", "from": {"x": 1, "y": 2}}]})

    def test_expect_unknown_condition(self):
        self.assert_bad({"actions": [{"action": "click", "x": 1, "y": 2}],
                         "expect": {"wat": True}})

    def test_bad_settle(self):
        self.assert_bad({"actions": [{"action": "click", "x": 1, "y": 2}],
                         "settle_ms": 99999})


# ---------------------------------------------------------------------------
# 目标解析与执行
# ---------------------------------------------------------------------------

class TestActionsTargets(BaseCase):
    def test_click_mark_success(self):
        fg = make_window()
        shot = make_shot(controls=[{"id": 3, "cx": 100, "cy": 200, "text": "保存"}],
                         window=fg)
        ctx = self.ctx(foreground=fg, last_shot=shot)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "mark": 3}],
                                        "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        self.assertFalse(payload["stopped"])
        result = payload["results"][0]
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["index"], 0)
        self.assertEqual(result["target"]["kind"], "mark")
        self.assertEqual((result["target"]["x"], result["target"]["y"]), (100, 200))
        clicks = self.click_events(ctx.input)
        self.assertEqual(len(clicks), 1)
        self.assertEqual((clicks[0]["x"], clicks[0]["y"]), (100, 200))
        self.assertTrue(result["changed"])
        self.assertAlmostEqual(result["change"]["ratio"], 0.12)
        self.assertEqual(result["cursor"], {"x": 100, "y": 200})
        self.assertTrue(result["moved"])
        # 点动作比「整窗」前后帧（状态栏/远端校验也能看到），不再只截点击点附近
        window_grabs = [c for c in ctx.capture_mod.calls if c["target"] != "screen"]
        self.assertEqual(len(window_grabs), 2, window_grabs)
        self.assertEqual([c["region"] for c in window_grabs], [None, None])
        # 审计
        self.assertEqual(len(ctx.audit.events), 1)
        event = ctx.audit.events[0]
        self.assertEqual(event["action"], "click")
        self.assertTrue(event["ok"])
        self.assertFalse(event["refused"])
        self.assertEqual(event["target"]["id"], 3)
        self.assertTrue(event["changed"])
        self.assertIsNotNone(event["elapsed_ms"])

    def test_click_mark_missing(self):
        ctx = self.ctx(last_shot=make_shot(controls=[{"id": 1, "cx": 10, "cy": 10}]))
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "mark": 99}],
                                        "settle_ms": 0})
        self.assertFalse(payload["ok"])
        result = payload["results"][0]
        self.assertFalse(result["ok"])
        self.assertFalse(result["refused"])
        self.assertEqual(result["error"]["code"], "not_found")
        self.assertEqual(ctx.input.events, [])
        self.assertEqual(ctx.capture_mod.calls, [])

    def test_find_multiple_hits_still_ambiguous_even_with_exact(self):
        fg = make_window()
        shot = make_shot(window=fg, age_ms=100, texts=[
            {"i": 1, "text": "保存", "x": 100, "y": 150, "w": 40, "h": 20},
            {"i": 2, "text": "保存全部", "x": 300, "y": 350, "w": 80, "h": 20},
        ])
        ctx = self.ctx(foreground=fg, last_shot=shot)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "find": "保存"}],
                                        "settle_ms": 0})
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["results"][0].get("ambiguous"))
        self.assertEqual(ctx.input.events, [])

    def test_find_stale_recapture_fails_no_click(self):
        fg = make_window()
        shot = make_shot(window=fg, age_ms=5000,
                         texts=[{"i": 1, "text": "保存", "x": 1, "y": 1, "w": 10, "h": 10}])
        ctx = self.ctx(foreground=fg, last_shot=shot)
        ctx.capture_mod.fail = True
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "find": "保存"}],
                                        "settle_ms": 0})
        result = payload["results"][0]
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "not_found")
        self.assertIn("过期", result["error"]["message"])
        self.assertEqual(ctx.input.events, [])

    def test_click_xy(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "x": 500, "y": 400}],
                                        "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertEqual(result["target"]["kind"], "point")
        click = self.click_events(ctx.input)[0]
        self.assertEqual((click["x"], click["y"]), (500, 400))

    def test_ixiy_conversion(self):
        fg = make_window()
        shot = make_shot(window=fg, scale=0.5,
                         capture={"x": 10, "y": 20, "w": 800, "h": 600})
        ctx = self.ctx(foreground=fg, last_shot=shot)
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "ix": 100, "iy": 200}], "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertEqual((result["target"]["x"], result["target"]["y"]), (210, 420))
        click = self.click_events(ctx.input)[0]
        self.assertEqual((click["x"], click["y"]), (210, 420))

    def test_ixiy_missing_capture(self):
        shot = make_shot(window=make_window())
        shot["capture"] = None
        ctx = self.ctx(last_shot=shot)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "ix": 1, "iy": 1}],
                                        "settle_ms": 0})
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["results"][0]["error"]["code"], "not_found")
        self.assertEqual(ctx.input.events, [])

    def test_find_fresh_last_shot(self):
        fg = make_window()
        shot = make_shot(window=fg, age_ms=100,
                         texts=[{"i": 1, "text": "保存", "x": 100, "y": 150,
                                 "w": 40, "h": 20}])
        ctx = self.ctx(foreground=fg, last_shot=shot)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "find": "保存"}],
                                        "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertEqual(result["target"]["kind"], "find")
        self.assertEqual(result["target"]["source"], "last_shot")
        click = self.click_events(ctx.input)[0]
        self.assertEqual((click["x"], click["y"]), (120, 160))
        self.assertEqual(ctx.ocr.calls, [], "新鲜截图不应重新 OCR")
        # find 本身不重新截图；这里的 2 次是点动作的前后帧比对（整窗）
        window_grabs = [c for c in ctx.capture_mod.calls if c["target"] != "screen"]
        self.assertEqual(len(window_grabs), 2, window_grabs)

    def test_find_stale_recapture(self):
        fg = make_window()
        shot = make_shot(window=fg, age_ms=5000,
                         texts=[{"i": 1, "text": "保存", "x": 1, "y": 1, "w": 10, "h": 10}])
        ctx = self.ctx(foreground=fg, last_shot=shot,
                       ocr_lines=[{"text": "保存", "x": 100, "y": 150, "w": 40, "h": 20}])
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "find": "保存"}],
                                        "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertEqual(result["target"]["source"], "ocr")
        self.assertEqual(len(ctx.ocr.calls), 1)
        self.assertTrue(ctx.ocr.calls[0]["exists"], "OCR 识别时应存在临时截图文件")
        click = self.click_events(ctx.input)[0]
        self.assertEqual((click["x"], click["y"]), (120, 160))

    def test_find_ambiguous_no_click(self):
        fg = make_window()
        shot = make_shot(window=fg, age_ms=100, texts=[
            {"i": 1, "text": "保存", "x": 100, "y": 150, "w": 40, "h": 20},
            {"i": 2, "text": "保存", "x": 300, "y": 350, "w": 40, "h": 20},
        ])
        ctx = self.ctx(foreground=fg, last_shot=shot)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "find": "保存"}],
                                        "settle_ms": 0})
        self.assertFalse(payload["ok"])
        result = payload["results"][0]
        self.assertEqual(result["error"]["code"], "not_found")
        self.assertTrue(result.get("ambiguous"))
        self.assertEqual(len(result.get("candidates") or []), 2)
        self.assertEqual(ctx.input.events, [], "歧义时默认不点击")
        self.assertEqual(ctx.capture_mod.calls, [])

    def test_find_match_index(self):
        fg = make_window()
        shot = make_shot(window=fg, age_ms=100, texts=[
            {"i": 1, "text": "保存", "x": 100, "y": 150, "w": 40, "h": 20},
            {"i": 2, "text": "保存", "x": 300, "y": 350, "w": 40, "h": 20},
        ])
        ctx = self.ctx(foreground=fg, last_shot=shot)
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "find": "保存", "match_index": 2}],
                  "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        click = self.click_events(ctx.input)[0]
        self.assertEqual((click["x"], click["y"]), (320, 360))

    def test_find_match_text(self):
        fg = make_window()
        shot = make_shot(window=fg, age_ms=100, texts=[
            {"i": 1, "text": "保存全部", "x": 100, "y": 150, "w": 80, "h": 20},
            {"i": 2, "text": "保存并关闭", "x": 300, "y": 350, "w": 100, "h": 20},
        ])
        ctx = self.ctx(foreground=fg, last_shot=shot)
        payload = actions_mod.run(
            ctx, {"actions": [{"action": "click", "find": "保存", "match_text": "保存并关闭"}],
                  "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        click = self.click_events(ctx.input)[0]
        self.assertEqual((click["x"], click["y"]), (350, 360))

    def test_find_no_match(self):
        fg = make_window()
        ctx = self.ctx(foreground=fg, last_shot=make_shot(
            window=fg, age_ms=100,
            texts=[{"i": 1, "text": "取消", "x": 1, "y": 1, "w": 10, "h": 10}]))
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "find": "保存"}],
                                        "settle_ms": 0})
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["results"][0]["error"]["code"], "not_found")
        self.assertEqual(ctx.input.events, [])

    def test_mark_foreground_required(self):
        fg = make_window(hwnd=100, title="前台窗口", foreground=True)
        other = make_window(hwnd=200, title="后台窗口", foreground=False)
        shot = make_shot(window=other, controls=[{"id": 3, "cx": 100, "cy": 200}])
        ctx = self.ctx(foreground=fg, windows=[fg, other], last_shot=shot)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "mark": 3}],
                                        "settle_ms": 0})
        self.assertFalse(payload["ok"])
        result = payload["results"][0]
        self.assertTrue(result["refused"])
        self.assertEqual(result["error"]["code"], "foreground_required")
        self.assertEqual(ctx.input.events, [])
        self.assertEqual(ctx.capture_mod.calls, [])


# ---------------------------------------------------------------------------
# 护栏：拒绝时没有键鼠事件、不截图
# ---------------------------------------------------------------------------

class TestActionsGuard(BaseCase):
    def test_taskmgr_refused_no_events_no_capture(self):
        fg = make_window(title="任务管理器", process="taskmgr", cls="TaskManagerWindow")
        ctx = self.ctx(foreground=fg)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "x": 100, "y": 200}],
                                        "settle_ms": 0})
        self.assertFalse(payload["ok"])
        result = payload["results"][0]
        self.assertTrue(result["refused"])
        self.assertEqual(result["error"]["code"], "guard_blocked")
        self.assertIn("受保护", result["error"]["message"])
        self.assertEqual(ctx.input.events, [])
        self.assertEqual(ctx.capture_mod.calls, [])
        self.assertTrue(ctx.audit.events[0]["refused"])

    def test_hotkey_refused(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [{"action": "key", "key": "ctrl+shift+esc"}],
                                        "settle_ms": 0})
        self.assertFalse(payload["ok"])
        result = payload["results"][0]
        self.assertTrue(result["refused"])
        self.assertEqual(result["error"]["code"], "guard_blocked")
        self.assertEqual(ctx.input.events, [])
        self.assertEqual(ctx.capture_mod.calls, [])

    def test_win_r_refused(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [{"action": "key", "key": "win+r"}],
                                        "settle_ms": 0})
        self.assertEqual(payload["results"][0]["error"]["code"], "guard_blocked")
        self.assertEqual(ctx.input.events, [])

    def test_policy_file_override_blocks_notepad(self):
        self.write_policy({"blocked_processes": ["notepad"]})
        fg = make_window(process="notepad")
        ctx = self.ctx(foreground=fg)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "x": 10, "y": 10}],
                                        "settle_ms": 0})
        result = payload["results"][0]
        self.assertTrue(result["refused"])
        self.assertEqual(result["error"]["code"], "guard_blocked")
        self.assertIn("notepad", result["error"]["message"])
        self.assertEqual(ctx.input.events, [])

    def test_broken_policy_fail_closed(self):
        self.write_policy("{broken json")
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "x": 10, "y": 10}],
                                        "settle_ms": 0})
        result = payload["results"][0]
        self.assertTrue(result["refused"])
        self.assertEqual(result["error"]["code"], "guard_blocked")
        self.assertIn("fail-closed", result["error"]["message"])
        self.assertEqual(ctx.input.events, [])

    def test_focus_window_guard(self):
        fg = make_window()
        bad = make_window(hwnd=200, title="任务管理器", process="taskmgr",
                          cls="TaskManagerWindow", foreground=False)
        ctx = self.ctx(foreground=fg, windows=[fg, bad])
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "focus_window", "title_contains": "任务管理器"}],
            "settle_ms": 0})
        result = payload["results"][0]
        self.assertTrue(result["refused"])
        self.assertEqual(result["error"]["code"], "guard_blocked")
        self.assertIs(ctx.win32_mod.foreground, fg)


# ---------------------------------------------------------------------------
# 各动作执行
# ---------------------------------------------------------------------------

class TestActionsExecution(BaseCase):
    def test_double_click_and_right_click(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "double_click", "x": 100, "y": 110},
            {"action": "right_click", "x": 200, "y": 210},
        ], "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        self.assertEqual([e["type"] for e in ctx.input.events],
                         ["double_click", "right_click"])

    def test_move(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [{"action": "move", "x": 300, "y": 400}],
                                        "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertIsNone(result["changed"])
        self.assertEqual(ctx.input.events[0]["type"], "move")

    def test_drag(self):
        fg = make_window()
        shot = make_shot(window=fg, controls=[{"id": 2, "cx": 50, "cy": 60}])
        ctx = self.ctx(foreground=fg, last_shot=shot)
        payload = actions_mod.run(ctx, {"actions": [{
            "action": "drag",
            "from": {"mark": 2},
            "to": {"x": 500, "y": 400},
            "duration_ms": 10,
        }], "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertEqual(result["target"]["kind"], "drag")
        self.assertEqual(result["cursor"], {"x": 500, "y": 400})
        event = ctx.input.events[0]
        self.assertEqual(event["type"], "drag")
        self.assertEqual(event["from"], {"x": 50, "y": 60})
        self.assertEqual(event["to"], {"x": 500, "y": 400})
        self.assertTrue(result["changed"])

    def test_type_chinese_is_real_typing(self):
        """2026-12-12 起：中文默认逐词块真实注入，不再走剪贴板。"""
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "type", "text": "你好，世界"}], "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertEqual(result["target"]["method"], "unicode")
        self.assertEqual(result["target"]["pace"], "swift")
        self.assertGreater(result["target"]["chunks"], 0)
        event = ctx.input.events[0]
        self.assertEqual(event["type"], "type")
        self.assertEqual(event["method"], "unicode")
        self.assertEqual(event["pace"], "swift")

    def test_type_short_ascii_unicode(self):
        ctx = self.ctx()
        actions_mod.run(ctx, {"actions": [{"action": "type", "text": "hello"}]})
        self.assertEqual(ctx.input.events[0]["method"], "unicode")

    def test_type_pace_and_cps_pass_through(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "type", "text": "你好，世界" * 20, "pace": "turbo", "cps": 1200}],
            "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        self.assertEqual(payload["results"][0]["target"]["pace"], "turbo")
        self.assertLess(payload["results"][0]["target"]["planned_ms"], 3000)

    def test_type_replace_really_selects_all_first(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "type", "text": "新内容", "replace": True}], "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        self.assertEqual([e["type"] for e in ctx.input.events], ["key", "type"])
        self.assertEqual(ctx.input.events[0]["combo"], "ctrl+a")

    def test_key_safe(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [{"action": "key", "key": "ctrl+a"}],
                                        "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        event = ctx.input.events[0]
        self.assertEqual(event["type"], "key")
        self.assertEqual(event["combo"], "ctrl+a")
        self.assertEqual(event["modifiers"], ["ctrl"])

    def test_scroll_no_target(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "scroll", "amount": 2, "direction": "down"}], "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        event = ctx.input.events[0]
        self.assertEqual(event["type"], "scroll")
        self.assertEqual(event["amount"], 2)
        self.assertEqual(event["direction"], "down")
        self.assertIsNone(event["x"])

    def test_scroll_with_target_checks_cursor(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "scroll", "amount": 1, "direction": "up", "x": 640, "y": 480}],
            "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        self.assertEqual(payload["results"][0]["cursor"], {"x": 640, "y": 480})

    def test_focus_window_success(self):
        fg = make_window(hwnd=100, title="旧前台")
        target = make_window(hwnd=200, title="记事本 - 目标", process="notepad",
                             foreground=False)
        ctx = self.ctx(foreground=fg, windows=[fg, target])
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "focus_window", "title_contains": "目标"}], "settle_ms": 0})
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["changed"])
        self.assertEqual(ctx.win32_mod.foreground["hwnd"], 200)

    def test_focus_window_not_found(self):
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "focus_window", "title_contains": "不存在"}], "settle_ms": 0})
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["results"][0]["error"]["code"], "not_found")


# ---------------------------------------------------------------------------
# 批量语义
# ---------------------------------------------------------------------------

class TestActionsBatch(BaseCase):
    def test_stop_on_error_skips_rest(self):
        ctx = self.ctx(last_shot=make_shot(controls=[{"id": 1, "cx": 10, "cy": 10}]))
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "click", "mark": 99},
            {"action": "click", "x": 500, "y": 400},
        ], "stop_on_error": True, "settle_ms": 0})
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["stopped"])
        self.assertEqual(len(payload["results"]), 2)
        self.assertFalse(payload["results"][0]["ok"])
        self.assertNotIn("skipped", payload["results"][0])
        self.assertTrue(payload["results"][1]["skipped"])
        self.assertEqual(ctx.input.events, [])
        self.assertEqual(len(ctx.audit.events), 2)
        self.assertTrue(ctx.audit.events[1]["skipped"])

    def test_stop_on_error_false_continues(self):
        ctx = self.ctx(last_shot=make_shot(controls=[{"id": 1, "cx": 10, "cy": 10}]))
        payload = actions_mod.run(ctx, {"actions": [
            {"action": "click", "mark": 99},
            {"action": "click", "x": 500, "y": 400},
        ], "stop_on_error": False, "settle_ms": 0})
        self.assertFalse(payload["ok"])
        self.assertFalse(payload["stopped"])
        self.assertTrue(payload["results"][1]["ok"])
        self.assertEqual(len(self.click_events(ctx.input)), 1)


# ---------------------------------------------------------------------------
# 输入注入失败 / vis 三态
# ---------------------------------------------------------------------------

class TestActionsInputAndVis(BaseCase):
    def test_input_blocked_readback_30px(self):
        fake = input_mod.FakeInput(cursor=(0, 0), readback_offset=(30, 0))
        ctx = self.ctx(inp=fake)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "x": 200, "y": 200}],
                                        "settle_ms": 0})
        self.assertFalse(payload["ok"])
        result = payload["results"][0]
        self.assertFalse(result["ok"])
        self.assertTrue(result["refused"])
        self.assertEqual(result["error"]["code"], "input_blocked")
        self.assertEqual(result["error"]["detail"]["deviation_px"], 30)
        self.assertIn("偏差", result["error"]["message"])
        self.assertIsNone(result["changed"])
        self.assertEqual(len(result["error"]["detail"]) > 0, True)
        # 注入确实尝试过（所以不是 guard 拒绝），但结果如实失败
        self.assertEqual(len(self.click_events(fake)), 1)

    def test_input_blocked_fake_static_cursor(self):
        fake = input_mod.FakeInput(cursor=(0, 0), blocked=True)
        ctx = self.ctx(inp=fake)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "x": 100, "y": 100}],
                                        "settle_ms": 0})
        self.assertEqual(payload["results"][0]["error"]["code"], "input_blocked")
        self.assertTrue(payload["results"][0]["refused"])

    def test_vis_off_changed_null(self):
        ctx = self.ctx(vis_enabled=False)
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "x": 100, "y": 100}],
                                        "settle_ms": 0})
        result = payload["results"][0]
        self.assertTrue(result["ok"])
        self.assertIsNone(result["changed"])
        self.assertIsNone(result["change"])
        self.assertEqual(ctx.capture_mod.calls, [])
        self.assertEqual(ctx.vis_mod.snapshot_calls, [])

    def test_changed_false(self):
        ctx = self.ctx(vis_changed=False)
        ctx.vis_mod.ratio = 0.0
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "x": 100, "y": 100}],
                                        "settle_ms": 0})
        result = payload["results"][0]
        self.assertIs(result["changed"], False)
        self.assertEqual(result["change"]["ratio"], 0.0)

    def test_capture_failure_changed_null(self):
        ctx = self.ctx()
        ctx.capture_mod.fail = True
        payload = actions_mod.run(ctx, {"actions": [{"action": "click", "x": 100, "y": 100}],
                                        "settle_ms": 0})
        result = payload["results"][0]
        self.assertTrue(result["ok"])
        self.assertIsNone(result["changed"])
        self.assertTrue(any("截图" in note for note in result.get("notes") or []))


# ---------------------------------------------------------------------------
# expect
# ---------------------------------------------------------------------------

class TestActionsExpect(BaseCase):
    def test_expect_file_appear(self):
        target = self.tmp / "done.txt"
        target.write_text("ok", encoding="utf-8")
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 100, "y": 200}],
            "expect": {"file": {"path": str(target), "state": "appear"},
                       "timeout_ms": 300, "interval_ms": 20},
            "settle_ms": 0,
        })
        self.assertTrue(payload["ok"], payload)
        self.assertTrue(payload["expect"]["ok"], payload["expect"])
        self.assertTrue(payload["results"][0]["expect"]["ok"])

    def test_expect_timeout_does_not_fail_action(self):
        missing = self.tmp / "never.txt"
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 100, "y": 200}],
            "expect": {"file": {"path": str(missing), "state": "appear"},
                       "timeout_ms": 80, "interval_ms": 20},
            "settle_ms": 0,
        })
        result = payload["results"][0]
        self.assertTrue(payload["ok"], payload)
        self.assertTrue(result["ok"])
        self.assertFalse(result["expect"]["ok"])
        self.assertTrue(result["expect"]["timeout"])
        self.assertEqual(result["expect"]["error"]["code"], "timeout")
        self.assertGreaterEqual(result["expect"]["polls"], 2)

    def test_per_action_expect_text_appear(self):
        ctx = self.ctx(ocr_lines=[{"text": "提交成功", "x": 10, "y": 10, "w": 100, "h": 20}])
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 100, "y": 200,
                         "expect": {"text": "提交成功", "timeout_ms": 300,
                                    "interval_ms": 20}}],
            "settle_ms": 0,
        })
        self.assertTrue(payload["ok"], payload)
        result = payload["results"][0]
        self.assertTrue(result["expect"]["ok"], result["expect"])
        self.assertTrue(ctx.ocr.calls, "text expect 应触发 OCR")

    def test_expect_window_appear(self):
        fg = make_window()
        other = make_window(hwnd=300, title="下载完成 - 浏览器", process="msedge",
                            foreground=False)
        ctx = self.ctx(foreground=fg, windows=[fg, other])
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 100, "y": 200}],
            "expect": {"window": {"title_contains": "下载完成", "state": "appear"},
                       "timeout_ms": 300, "interval_ms": 20},
            "settle_ms": 0,
        })
        self.assertTrue(payload["expect"]["ok"], payload["expect"])

    def test_expect_window_state_disappear_and_gone(self):
        """window 条件：disappear 与 gone 等价，都能通过校验并立即命中。"""
        fg = make_window()
        ctx = self.ctx(foreground=fg, windows=[fg])
        for state in ("disappear", "gone"):
            payload = actions_mod.run(ctx, {
                "actions": [{"action": "move", "x": 100, "y": 200}],
                "expect": {"window": {"title_contains": "绝对不存在的窗口标题",
                                      "state": state},
                           "timeout_ms": 200, "interval_ms": 20},
                "settle_ms": 0,
            })
            self.assertTrue(payload["ok"], (state, payload))
            self.assertTrue(payload["expect"]["ok"], (state, payload["expect"]))
            self.assertEqual(payload["expect"]["detail"]["state"], "gone", state)

    def test_expect_file_state_disappear_and_gone(self):
        """file 条件：disappear 与 gone 等价，都能通过校验并立即命中。"""
        missing = self.tmp / "not-here.bin"
        ctx = self.ctx()
        for state in ("disappear", "gone"):
            payload = actions_mod.run(ctx, {
                "actions": [{"action": "move", "x": 100, "y": 200}],
                "expect": {"file": {"path": str(missing), "state": state},
                           "timeout_ms": 200, "interval_ms": 20},
                "settle_ms": 0,
            })
            self.assertTrue(payload["ok"], (state, payload))
            self.assertTrue(payload["expect"]["ok"], (state, payload["expect"]))
            self.assertEqual(payload["expect"]["detail"]["state"], "gone", state)

    def test_expect_bad_state_still_bad_args(self):
        """三种状态写法之外的非法值仍按 bad_args 拒绝。"""
        for cond in ("window", "file"):
            body = {"title_contains": "x"} if cond == "window" else {"path": "x.txt"}
            body["state"] = "vanish"
            ctx = self.ctx()
            with self.assertRaises(ValueError, msg=cond):
                actions_mod.run(ctx, {"actions": [{"action": "click", "x": 1, "y": 2}],
                                      "expect": {cond: body}})
            self.assertEqual(ctx.input.events, [])

    def test_expect_pixel(self):
        ctx = self.ctx()
        ctx.capture_mod.pixel = (34, 197, 94)
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 100, "y": 200}],
            "expect": {"pixel": {"x": 10, "y": 10, "color": "#22c55e", "tolerance": 2},
                       "timeout_ms": 300, "interval_ms": 20},
            "settle_ms": 0,
        })
        self.assertTrue(payload["expect"]["ok"], payload["expect"])

    def test_expect_change(self):
        ctx = self.ctx(vis_changed=True)
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 100, "y": 200}],
            "expect": {"change": {"threshold": 0.01}, "timeout_ms": 300,
                       "interval_ms": 20},
            "settle_ms": 0,
        })
        self.assertTrue(payload["expect"]["ok"], payload["expect"])
        self.assertGreaterEqual(payload["expect"]["polls"], 2)

    def test_expect_any(self):
        done = self.tmp / "done.txt"
        done.write_text("ok", encoding="utf-8")
        missing = self.tmp / "missing.txt"
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 100, "y": 200}],
            "expect": {"any": [
                {"file": {"path": str(missing), "state": "appear"}},
                {"file": {"path": str(done), "state": "appear"}},
            ], "timeout_ms": 300, "interval_ms": 20},
            "settle_ms": 0,
        })
        self.assertTrue(payload["expect"]["ok"], payload["expect"])
        self.assertEqual(payload["expect"]["condition"], "any")

    def test_expect_all_missing_one_times_out(self):
        done = self.tmp / "done2.txt"
        done.write_text("ok", encoding="utf-8")
        missing = self.tmp / "missing2.txt"
        ctx = self.ctx()
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 100, "y": 200}],
            "expect": {"all": [
                {"file": {"path": str(done), "state": "appear"}},
                {"file": {"path": str(missing), "state": "appear"}},
            ], "timeout_ms": 80, "interval_ms": 20},
            "settle_ms": 0,
        })
        self.assertTrue(payload["results"][0]["ok"])
        self.assertFalse(payload["expect"]["ok"])
        self.assertTrue(payload["expect"]["timeout"])
        self.assertEqual(payload["expect"]["condition"], "all")


class FakeTakeover:
    """test double for takeover.TakeoverController (v1.10.0)."""

    def __init__(self):
        self.enabled = True
        self.paused = False
        self.kind = None
        self.reason = None
        self.seq = 0

    def is_paused(self):
        return self.paused

    def mark(self):
        return self.seq

    def activity_since(self, seq):
        return self.seq > seq

    def cancel_check(self, seq):
        return lambda: self.paused or self.seq > seq

    def note_user_activity(self, reason=None):
        self.paused = True
        self.kind = "took_over"
        self.reason = reason or "用户已接管"
        return self.status()

    def pause(self, reason="x", kind="panic"):
        self.paused = True
        self.kind = kind
        self.reason = reason
        return self.status()

    def status(self):
        return {"paused": self.paused, "kind": self.kind, "reason": self.reason,
                "enabled": True}


class TestActionsTakeover(BaseCase):
    def test_batch_aborts_after_user_input_and_pauses(self):
        tk = FakeTakeover()

        class TriggerClickInput(input_mod.FakeInput):
            def click(self, x, y):
                result = super().click(x, y)
                tk.seq += 1
                return result

        inp = TriggerClickInput()
        ctx = self.ctx(inp=inp, vis_enabled=False)
        ctx.takeover = tk
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "click", "x": 100, "y": 200},
                        {"action": "click", "x": 300, "y": 400}],
            "settle_ms": 0,
        })
        self.assertFalse(payload["ok"])
        self.assertTrue(payload.get("took_over"))
        self.assertTrue(payload.get("paused"))
        self.assertEqual(payload["error"]["code"], "user_paused")
        self.assertEqual(payload["error"]["detail"]["reason"], "took_over")
        self.assertTrue(payload["results"][0]["ok"])
        self.assertTrue(payload["results"][1].get("skipped"))
        self.assertTrue(payload["results"][1].get("refused") is not True)
        self.assertEqual(len(inp.events), 1, "第二条动作不应发送任何事件")
        self.assertTrue(tk.paused)
        self.assertEqual(tk.kind, "took_over")

        # 暂停状态下再调用 act：直接 user_paused，不产生新事件
        payload2 = actions_mod.run(ctx, {
            "actions": [{"action": "click", "x": 500, "y": 500}],
            "settle_ms": 0,
        })
        self.assertFalse(payload2["ok"])
        self.assertTrue(payload2.get("paused"))
        self.assertEqual(payload2["error"]["code"], "user_paused")
        self.assertEqual(payload2["results"], [])
        self.assertEqual(len(inp.events), 1)

    def test_drag_cancel_on_takeover_is_not_refused(self):
        tk = FakeTakeover()

        class TriggerDragInput(input_mod.FakeInput):
            def drag(self, x1, y1, x2, y2, duration_ms=300, pre_drop=None,
                     cancel_check=None):
                tk.seq += 1
                return super().drag(x1, y1, x2, y2, duration_ms=duration_ms,
                                    pre_drop=pre_drop, cancel_check=cancel_check)

        inp = TriggerDragInput()
        ctx = self.ctx(inp=inp, vis_enabled=False)
        ctx.takeover = tk
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "drag", "from": {"x": 10, "y": 10},
                         "to": {"x": 80, "y": 80}}],
            "settle_ms": 0,
        })
        self.assertFalse(payload["ok"])
        self.assertTrue(payload.get("took_over"))
        result = payload["results"][0]
        self.assertFalse(result["ok"])
        self.assertFalse(result.get("refused"), "接管取消不是护栏拒绝")
        self.assertEqual(result["error"]["code"], "user_paused")
        self.assertEqual(result["error"]["detail"]["reason"], "took_over")
        self.assertFalse(any(e.get("type") == "drag" for e in inp.events),
                         "取消的拖拽不应记录完成事件")

    def test_paused_blocks_act_even_when_takeover_detection_off(self):
        """停止按钮/急停的暂停在 takeover.enabled=False（默认）时也必须生效。"""
        tk = FakeTakeover()
        tk.enabled = False
        tk.pause("用户按了屏上停止按钮", kind="panic")
        inp = input_mod.FakeInput()
        ctx = self.ctx(inp=inp, vis_enabled=False)
        ctx.takeover = tk
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "click", "x": 10, "y": 20}],
            "settle_ms": 0,
        })
        self.assertFalse(payload["ok"])
        self.assertTrue(payload.get("paused"))
        self.assertEqual(payload["error"]["code"], "user_paused")
        self.assertEqual(payload["error"]["detail"]["reason"], "panic")
        self.assertEqual(payload["results"], [])
        self.assertEqual(inp.events, [], "暂停中不应发送任何键鼠事件")

    def test_expect_poll_aborts_when_user_input_arrives(self):
        tk = FakeTakeover()
        ctx = self.ctx(inp=input_mod.FakeInput(), vis_enabled=False)
        ctx.takeover = tk
        missing = self.tmp / "never-appears.txt"
        timer = threading.Timer(0.08, lambda: setattr(tk, "seq", tk.seq + 1))
        timer.start()
        started = time.monotonic()
        try:
            payload = actions_mod.run(ctx, {
                "actions": [{"action": "click", "x": 100, "y": 200}],
                "expect": {"file": {"path": str(missing), "state": "appear"},
                           "timeout_ms": 1500, "interval_ms": 100},
                "settle_ms": 0,
            })
        finally:
            timer.cancel()
        elapsed_ms = (time.monotonic() - started) * 1000
        self.assertFalse(payload["ok"])
        self.assertTrue(payload.get("took_over"))
        self.assertTrue(payload.get("paused"))
        self.assertEqual(payload["error"]["code"], "user_paused")
        self.assertEqual(payload["results"][0]["ok"], True)
        expect = payload["results"][0]["expect"]
        self.assertFalse(expect["ok"])
        self.assertTrue(expect.get("cancelled"), expect)
        self.assertLess(elapsed_ms, 900, "expect 轮询应在用户输入后尽快退出")
        self.assertTrue(tk.paused)

    def test_request_cancel_file_before_batch_skips_all_without_pausing(self):
        tk = FakeTakeover()
        inp = input_mod.FakeInput()
        ctx = self.ctx(inp=inp, vis_enabled=False)
        ctx.takeover = tk
        cancel = self.tmp / "cancel-now.flag"
        cancel.write_text("cancel", encoding="utf-8")
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "click", "x": 10, "y": 20},
                        {"action": "click", "x": 30, "y": 40}],
            "settle_ms": 0,
            "_cancel_file": str(cancel),
        })
        self.assertFalse(payload["ok"])
        self.assertTrue(payload.get("cancelled"))
        self.assertTrue(payload.get("stopped"))
        self.assertIsNone(payload.get("paused"))
        self.assertIsNone(payload.get("took_over"))
        self.assertEqual(payload["error"]["code"], "cancelled")
        self.assertEqual(len(payload["results"]), 2)
        self.assertTrue(all(item.get("skipped") for item in payload["results"]))
        self.assertTrue(all("取消" in item.get("reason", "") for item in payload["results"]))
        self.assertEqual(inp.events, [], "取消后不应发送任何键鼠事件")
        self.assertFalse(tk.paused, "调用方取消不应冻结接管状态")

    def test_request_cancel_file_during_expect_stops_without_pausing(self):
        tk = FakeTakeover()
        ctx = self.ctx(inp=input_mod.FakeInput(), vis_enabled=False)
        ctx.takeover = tk
        cancel = self.tmp / "cancel-expect.flag"
        missing = self.tmp / "never-appears.txt"
        timer = threading.Timer(0.08, lambda: cancel.write_text("cancel", encoding="utf-8"))
        timer.start()
        started = time.monotonic()
        try:
            payload = actions_mod.run(ctx, {
                "actions": [{"action": "click", "x": 100, "y": 200}],
                "expect": {"file": {"path": str(missing), "state": "appear"},
                           "timeout_ms": 1500, "interval_ms": 100},
                "settle_ms": 0,
                "_cancel_file": str(cancel),
            })
        finally:
            timer.cancel()
        elapsed_ms = (time.monotonic() - started) * 1000
        self.assertFalse(payload["ok"])
        self.assertTrue(payload.get("cancelled"))
        self.assertTrue(payload.get("stopped"))
        self.assertIsNone(payload.get("paused"))
        self.assertIsNone(payload.get("took_over"))
        self.assertEqual(payload["error"]["code"], "cancelled")
        self.assertTrue(payload["results"][0]["ok"])
        expect = payload["results"][0]["expect"]
        self.assertTrue(expect.get("cancelled"), expect)
        self.assertEqual(expect.get("reason"), "cancelled")
        self.assertLess(elapsed_ms, 900, "expect 轮询应在取消文件出现后尽快退出")
        self.assertFalse(tk.paused, "调用方取消不应冻结接管状态")

    def test_request_cancel_file_during_drag_not_treated_as_takeover(self):
        tk = FakeTakeover()
        cancel = self.tmp / "cancel-drag.flag"

        class CancelDragInput(input_mod.FakeInput):
            def drag(self, x1, y1, x2, y2, duration_ms=300, pre_drop=None,
                     cancel_check=None):
                cancel.write_text("cancel", encoding="utf-8")
                return super().drag(x1, y1, x2, y2, duration_ms=duration_ms,
                                    pre_drop=pre_drop, cancel_check=cancel_check)

        inp = CancelDragInput()
        ctx = self.ctx(inp=inp, vis_enabled=False)
        ctx.takeover = tk
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "drag", "from": {"x": 10, "y": 10},
                         "to": {"x": 80, "y": 80}}],
            "settle_ms": 0,
            "_cancel_file": str(cancel),
        })
        self.assertFalse(payload["ok"])
        self.assertTrue(payload.get("cancelled"))
        self.assertTrue(payload.get("stopped"))
        self.assertIsNone(payload.get("paused"))
        self.assertIsNone(payload.get("took_over"))
        self.assertEqual(payload["error"]["code"], "cancelled")
        result = payload["results"][0]
        self.assertFalse(result["ok"])
        self.assertFalse(result.get("refused"), "调用方取消不是护栏拒绝")
        self.assertFalse(any(e.get("type") == "drag" for e in inp.events),
                         "取消的拖拽不应记录完成事件")
        self.assertFalse(tk.paused, "调用方取消不应冻结接管状态")

    def test_post_capture_passes_marks_and_uses_hot_frame_for_diff(self):
        from PIL import Image

        ctx = self.ctx(vis_enabled=False)
        after_png = self.tmp / "after.png"
        Image.new("RGB", (8, 8), (255, 255, 255)).save(after_png)
        pre_img = Image.new("RGB", (8, 8), (0, 0, 0))
        seen = {}

        class FakeHot:
            def latest_frame(self, max_age_ms=None):
                seen["hot_max_age"] = max_age_ms
                return {"image": pre_img, "window": {"hwnd": 11, "title": "T", "process": "p"}}

        ctx.hot = FakeHot()

        def see_fn(args):
            seen["args"] = dict(args)
            ctx.last_shot = {"shot": 12, "raw_path": str(after_png)}
            return {
                "shot": 12, "image": {"width": 8, "height": 8},
                "window": {"hwnd": 11, "title": "T", "process": "p"},
                "controls": [{"mark": 1}], "texts": [], "marks": [{"mark": 1}],
                "ocr": {"ok": True, "lines": 0},
            }

        ctx.see_fn = see_fn
        payload = actions_mod.run(ctx, {
            "actions": [{"action": "move", "x": 100, "y": 200}],
            "settle_ms": 0,
        })
        self.assertTrue(payload["ok"], payload)
        self.assertTrue(seen["args"].get("marks"), "post 分析必须带编号/控件（marks=True）")
        self.assertGreater(seen["args"].get("settle_ms", 0), 0, "无活帧时要走 settle 等待")
        self.assertEqual(seen["hot_max_age"], 800)
        self.assertIsNotNone(payload.get("post"))
        summary = payload["change_summary"]
        self.assertTrue(summary["changed"], summary)
        self.assertIsNotNone(summary["before_window"])
        self.assertEqual(summary["after_window"]["title"], "T")
        self.assertEqual(summary["focus_changed"], False)
        self.assertEqual(len(ctx.vis_mod.diff_calls), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
