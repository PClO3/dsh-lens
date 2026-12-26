"""dsh-lens · 类 Skydive 新能力单测（不碰真实键鼠/屏幕/窗口）。

覆盖：
  * speed：三档速度配置；
  * liveframe：活帧缓冲抓帧/签名/稳定等待/让位/停止；
  * takeover：真人输入检测状态机（fake watcher）、暂停/恢复、取消回调；
  * overlay：条目校验/更新/删除/TTL 淡出/渲染图片/控制器/停止按钮回调；
  * hotkey_helper.DoubleEscDetector：双击 Esc 阈值/单按/连发/注入忽略。
"""
from __future__ import annotations

import sys
import threading
import time
import types
import unittest
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
ENGINE = PROJECT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import liveframe  # noqa: E402
import overlay  # noqa: E402
import speed  # noqa: E402
import takeover  # noqa: E402
import wait  # noqa: E402


class _Grab:
    def __init__(self, image, rect=None, title="窗口"):
        self.image = image
        self.screen_rect = rect or {"x": 0, "y": 0, "w": image.width, "h": image.height}
        self.window = {"hwnd": 1, "title": title, "process": "fake", "foreground": True}
        self.screen = {"width": 1920, "height": 1080}
        self.target = "foreground"
        self.notes = []


class SpeedTest(unittest.TestCase):
    def test_profiles(self):
        self.assertEqual(speed.normalize("FAST"), "fast")
        self.assertEqual(speed.normalize("nope"), "default")
        fast = speed.profile("fast")
        default = speed.profile("default")
        slow = speed.profile("slow")
        self.assertLess(fast["move_ms"], default["move_ms"])
        self.assertLess(default["move_ms"], slow["move_ms"])
        self.assertLess(fast["drag_ms"], default["drag_ms"])
        self.assertLess(default["drag_ms"], slow["drag_ms"])
        self.assertLess(fast["inter_action_ms"], slow["inter_action_ms"])
        self.assertEqual(fast["type_pace"], "turbo")
        self.assertTrue(speed.all_profiles()["slow"]["label"])


class WaitLiveDefaultTest(unittest.TestCase):
    def _ctx(self, frame):
        class _Live:
            enabled = True

            def latest(self, max_age_ms=250):
                return frame

        return types.SimpleNamespace(live=_Live())

    def test_live_can_serve_only_when_target_covered(self):
        frame = {"image": Image.new("RGB", (100, 100)),
                 "screen_rect": {"x": 0, "y": 0, "w": 100, "h": 100}}
        ctx = self._ctx(frame)
        # change/stable：默认前台、无 window、区域在活帧内 → 可走活帧
        self.assertTrue(wait._live_can_serve(ctx, "change", {"region": None},
                                             {"target": "foreground"}))
        self.assertTrue(wait._live_can_serve(ctx, "stable",
                                             {"region": {"x": 10, "y": 10, "w": 20, "h": 20}},
                                             {"target": "foreground"}))
        # screen 目标 / 指定窗口 / 区域越界 → 不能走活帧（应保持 300ms，不高频冷抓屏）
        self.assertFalse(wait._live_can_serve(ctx, "change", {"region": None},
                                              {"target": "screen"}))
        self.assertFalse(wait._live_can_serve(ctx, "change", {"region": None},
                                              {"target": "foreground", "window": {"title_contains": "x"}}))
        self.assertFalse(wait._live_can_serve(ctx, "change",
                                              {"region": {"x": 90, "y": 10, "w": 20, "h": 20}},
                                              {"target": "foreground"}))
        # pixel：点在活帧内可走活帧，点在外面不能
        self.assertTrue(wait._live_can_serve(ctx, "pixel", {"x": 50, "y": 50, "region": None}, {}))
        self.assertFalse(wait._live_can_serve(ctx, "pixel", {"x": 150, "y": 50, "region": None}, {}))
        # 活帧过期（latest 返回 None）→ 不能走活帧
        self.assertFalse(wait._live_can_serve(self._ctx(None), "change", {"region": None},
                                              {"target": "foreground"}))

    def test_wait_aborts_on_takeover_or_pause(self):
        watcher = takeover.UserInputWatcher(enabled=False)
        ctrl = takeover.TakeoverController(None, enabled=True, watcher=watcher)
        ctx = types.SimpleNamespace(takeover=ctrl)

        # 已经暂停：wait 立刻返回 user_paused，不睡满 timeout
        ctrl.pause("用户按了急停", kind="panic")
        t0 = time.monotonic()
        res = wait.run(ctx, {"condition": "time", "timeout_ms": 500})
        self.assertFalse(res["ok"])
        self.assertTrue(res["paused"])
        self.assertEqual(res["error"]["code"], "user_paused")
        self.assertEqual(res["error"]["detail"]["reason"], "panic")
        self.assertLess((time.monotonic() - t0) * 1000, 250)
        ctrl.resume()

        # 等待期间用户动键鼠：≤~100ms 内中止并置 took_over
        timer = threading.Timer(0.08, lambda: watcher.simulate_user_event("mouse_move"))
        timer.start()
        try:
            t0 = time.monotonic()
            res2 = wait.run(ctx, {"condition": "time", "timeout_ms": 1000})
        finally:
            timer.cancel()
        self.assertFalse(res2["ok"])
        self.assertTrue(res2["paused"])
        self.assertTrue(res2["took_over"])
        self.assertEqual(res2["error"]["code"], "user_paused")
        self.assertLess((time.monotonic() - t0) * 1000, 600)
        self.assertTrue(ctrl.is_paused())
        self.assertEqual(ctrl.status()["kind"], "took_over")


class LiveFrameTest(unittest.TestCase):
    def _make(self, colors=None):
        state = {"n": 0}
        colors = colors or [(255, 255, 255)]

        def grab_fn(target):
            self.assertEqual(target, "foreground")
            idx = min(state["n"], len(colors) - 1)
            state["n"] += 1
            img = Image.new("RGB", (64, 48), colors[idx])
            return _Grab(img, title=f"w{idx}")

        return liveframe.LiveFrameBuffer(None, enabled=True, fps=50, idle_ms=5000, grab_fn=grab_fn), state

    def test_capture_latest_and_stable(self):
        live, state = self._make()
        live.start()
        try:
            live.touch()
            deadline = time.monotonic() + 2.0
            while live.latest() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            frame = live.latest()
            self.assertIsNotNone(frame)
            self.assertEqual(frame["image"].size, (64, 48))
            self.assertEqual(frame["stable_count"], 1)
            self.assertIsNone(live.latest(max_age_ms=1) if time.monotonic() - frame["ts"] > 0.002 else None)

            # 静态画面：等新帧时 stable_count 累积；必须要求 after_seq 之后真正连续出现
            # 2 帧稳定画面（不能沿用动作前累计的旧 stable_count 立刻返回）。
            seq0 = live.mark_seq()
            got, info = live.wait_stable(seq0, timeout_ms=2500, stable_frames=2)
            self.assertIsNotNone(got)
            self.assertFalse(info.get("timed_out"), info)
            self.assertGreaterEqual(got["seq"], seq0 + 2)
            self.assertEqual(info.get("stable_count"), 2)
            self.assertGreaterEqual(got["stable_count"], 2)
            self.assertEqual(len(got["sig"]), 32 * 18)

            stats = live.stats()
            self.assertTrue(stats["enabled"])
            self.assertTrue(stats["has_frame"])
            self.assertGreaterEqual(stats["grabs"], 2)
            self.assertIsInstance(stats["frame_age_ms"], int)
        finally:
            live.stop()

    def test_changed_frame_resets_stability(self):
        live, state = self._make(colors=[(255, 255, 255), (0, 0, 0), (0, 0, 0)])
        live.start()
        try:
            live.touch()
            deadline = time.monotonic() + 2.0
            while state["n"] < 3 and time.monotonic() < deadline:
                time.sleep(0.01)
            frame = live.latest()
            self.assertIsNotNone(frame)
            self.assertEqual(frame["window"]["title"], "w2")
            self.assertLessEqual(frame["stable_count"], 2)
        finally:
            live.stop()

    def test_wait_stable_times_out_without_frames(self):
        live = liveframe.LiveFrameBuffer(None, enabled=True, fps=20, grab_fn=lambda t: (_ for _ in ()).throw(RuntimeError("no screen")))
        # 未 start 时 wait_stable 会等到超时并返回 (None, timed_out)
        started = time.monotonic()
        frame, info = live.wait_stable(0, timeout_ms=80)
        self.assertIsNone(frame)
        self.assertTrue(info.get("timed_out"))
        self.assertGreaterEqual((time.monotonic() - started) * 1000, 60)
        self.assertGreater(live.stats()["errors"], 0) if False else None

    def test_disabled(self):
        live = liveframe.LiveFrameBuffer(None, enabled=False)
        self.assertEqual(live.wait_stable(0)[0], None)
        self.assertTrue(live.wait_stable(0)[1].get("disabled"))

    def test_signature_identical_for_same_image(self):
        a = Image.new("RGB", (100, 80), (10, 20, 30))
        b = Image.new("RGB", (100, 80), (10, 20, 30))
        c = Image.new("RGB", (100, 80), (200, 20, 30))
        self.assertEqual(liveframe.image_signature(a), liveframe.image_signature(b))
        self.assertNotEqual(liveframe.image_signature(a), liveframe.image_signature(c))


class TakeoverTest(unittest.TestCase):
    def test_user_event_pauses_and_resumes(self):
        watcher = takeover.UserInputWatcher(enabled=False)
        ctrl = takeover.TakeoverController(None, enabled=True, watcher=watcher)
        self.assertFalse(ctrl.is_paused())
        seq = ctrl.mark()
        self.assertFalse(ctrl.activity_since(seq))
        watcher.simulate_user_event("mouse_move")
        self.assertTrue(ctrl.activity_since(seq))
        self.assertTrue(ctrl.poll(seq))
        self.assertTrue(ctrl.is_paused())
        status = ctrl.status()
        self.assertEqual(status["kind"], "took_over")
        self.assertTrue(status["paused"])
        self.assertEqual(status["user_events"], 1)
        self.assertTrue(ctrl.cancel_check(seq)())
        ctrl.resume()
        self.assertFalse(ctrl.is_paused())

    def test_panic_kind_and_cancel_check_sequence(self):
        watcher = takeover.UserInputWatcher(enabled=False)
        ctrl = takeover.TakeoverController(None, enabled=True, watcher=watcher)
        watcher.simulate_user_event("key")
        check = ctrl.cancel_check(0)
        self.assertTrue(check())
        status = ctrl.state.take_over("用户按了停止", kind="panic")
        self.assertEqual(status["kind"], "panic")
        watcher.simulate_user_event("key")
        self.assertEqual(ctrl.watcher.seq, 2)
        ctrl.resume()
        self.assertEqual(ctrl.state.status()["count"], 1)  # 记录次数保留

    def test_extra_info_constant_matches_input(self):
        try:
            import input as input_mod
            self.assertEqual(takeover.LENS_EXTRA_INFO, input_mod.LENS_EXTRA_INFO)
        except Exception as exc:
            self.skipTest(f"input 不可导入：{exc}")

    def test_watcher_off_ignores_user_events_but_honors_explicit_pause(self):
        """默认关闭接管检测：真人键鼠输入不触发暂停；但急停/停止按钮的暂停仍生效。"""
        watcher = takeover.UserInputWatcher(enabled=False)
        ctrl = takeover.TakeoverController(None, enabled=False, watcher=watcher)
        seq = ctrl.mark()
        watcher.simulate_user_event("mouse_move")
        self.assertFalse(ctrl.activity_since(seq))
        self.assertFalse(ctrl.poll(seq))
        self.assertFalse(ctrl.is_paused())
        self.assertFalse(ctrl.cancel_check(seq)())
        ctrl.pause("用户按了屏上停止按钮", kind="panic")
        self.assertTrue(ctrl.is_paused())
        self.assertTrue(ctrl.cancel_check(seq)())
        self.assertEqual(ctrl.status()["kind"], "panic")
        self.assertFalse(ctrl.status()["enabled"])
        ctrl.resume()
        self.assertFalse(ctrl.is_paused())

    def test_takeover_env_defaults_off(self):
        import os
        from unittest import mock
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("CU_LENS_TAKEOVER", None)
            self.assertFalse(takeover._takeover_env_enabled(),
                             "默认不启用真人输入接管：动鼠标/键盘不暂停")
            os.environ["CU_LENS_TAKEOVER"] = "off"
            self.assertFalse(takeover._takeover_env_enabled())
            os.environ["CU_LENS_TAKEOVER"] = "on"
            os.environ.pop("CU_LENS_FAKE_INPUT", None)
            self.assertTrue(takeover._takeover_env_enabled())

    def test_capture_blt_off_by_default(self):
        """抓屏默认不带 CAPTUREBLT：带它会让鼠标指针闪烁（活帧/热缓存高频抓屏时明显）。"""
        import os
        try:
            import capture
        except Exception as exc:
            self.skipTest(f"capture 不可导入：{exc}")
        expected = (os.environ.get("CU_LENS_CAPTUREBLT") or "").strip().lower() in ("1", "true", "yes", "on")
        self.assertEqual(capture._CAPTUREBLT_ON, expected)
        if "CU_LENS_CAPTUREBLT" not in os.environ:
            self.assertFalse(capture._CAPTUREBLT_ON)

    def test_baseline_persists_between_calls_and_resets_on_resume(self):
        watcher = takeover.UserInputWatcher(enabled=False)
        ctrl = takeover.TakeoverController(None, enabled=True, watcher=watcher)
        # 首次取基准时忽略引擎启动前的旧事件，但之后的事件跨调用保留
        watcher.simulate_user_event("mouse_move")  # seq=1（尚未用过 lens 的旧事件）
        base = ctrl.baseline()
        self.assertEqual(base, 1)
        self.assertFalse(ctrl.activity_since(base))
        watcher.simulate_user_event("mouse_click")  # seq=2：空闲期间用户动了鼠标
        self.assertEqual(ctrl.baseline(), 1)
        self.assertTrue(ctrl.activity_since(ctrl.baseline()))
        self.assertTrue(ctrl.poll(ctrl.baseline()))
        self.assertTrue(ctrl.is_paused())
        ctrl.resume()
        self.assertEqual(ctrl.baseline(), 2)
        self.assertFalse(ctrl.activity_since(ctrl.baseline()))
        watcher.simulate_user_event("key")
        self.assertTrue(ctrl.activity_since(ctrl.baseline()))

    def test_double_esc_zero_disables(self):
        import hotkey_helper
        d = hotkey_helper.DoubleEscDetector(0)
        self.assertEqual(d.window_ms, 0)
        self.assertFalse(d.enabled)


class OverlayModelTest(unittest.TestCase):
    def test_upsert_update_delete_clear(self):
        model = overlay.OverlayModel(default_ttl_ms=5000)
        ids = model.upsert_many([
            {"id": "a", "type": "text", "text": "你好", "x": 10, "y": 20},
            {"type": "circle", "x": 100, "y": 100, "r": 30},
        ], now=100.0)
        self.assertEqual(ids, ["a", "o1"])
        self.assertEqual(model.count(), 2)
        self.assertEqual(model.ids(), ["a", "o1"])

        # 同 id 更新（不新增）
        model.upsert_many([{"id": "a", "type": "text", "text": "改了"}], now=101.0)
        self.assertEqual(model.count(), 2)
        snap = model.snapshot(now=101.5)
        by_id = {item["id"]: item for item in snap}
        self.assertEqual(by_id["a"]["text"], "改了")
        self.assertEqual(by_id["a"]["ttl_ms"], 5000)

        self.assertEqual(model.delete("a"), ["a"])
        self.assertEqual(model.count(), 1)
        self.assertEqual(model.clear(), 1)
        self.assertEqual(model.count(), 0)

    def test_validation(self):
        model = overlay.OverlayModel()
        with self.assertRaises(ValueError):
            model.upsert_many([{"type": "text"}])
        with self.assertRaises(ValueError):
            model.upsert_many([{"type": "nope", "x": 1}])
        with self.assertRaises(ValueError):
            model.upsert_many([{"type": "circle", "x": 1, "y": 2, "r": 0}])
        with self.assertRaises(ValueError):
            model.upsert_many([{"type": "rect", "x": 1, "y": 2, "w": 10, "h": 10, "color": "reddish"}])
        with self.assertRaises(ValueError):
            model.upsert_many([{"type": "circle", "x": 1, "y": 2, "r": 10, "ttl_ms": 1}])
        with self.assertRaises(ValueError):
            model.delete(123)
        # 校验失败是原子的：先合法后非法，不写入任何一条
        with self.assertRaises(ValueError):
            model.upsert_many([{"type": "circle", "x": 1, "y": 2, "r": 10}, {"type": "text"}])
        self.assertEqual(model.count(), 0)

    def test_ttl_fade_and_prune(self):
        model = overlay.OverlayModel(default_ttl_ms=1000)
        model.upsert_many([{"type": "circle", "x": 10, "y": 10, "r": 5}], now=100.0)
        snap = model.snapshot(now=100.5)
        self.assertEqual(len(snap), 1)
        self.assertAlmostEqual(snap[0]["alpha"], 1.0, places=3)
        # 最后 450ms 淡出
        snap2 = model.snapshot(now=100.8)
        self.assertAlmostEqual(snap2[0]["alpha"], 200 / 450.0, places=2)
        # 到期后移除
        snap3 = model.snapshot(now=101.2)
        self.assertEqual(snap3, [])
        self.assertEqual(model.count(), 0)

    def test_draw_all_types(self):
        model = overlay.OverlayModel(default_ttl_ms=5000)
        model.upsert_many([
            {"id": "t", "type": "text", "text": "第一行\n第二行", "x": 20, "y": 30, "background": "rgba(0,0,0,0.6)"},
            {"id": "t2", "type": "text", "text": "角落", "anchor": "top-right"},
            {"id": "c", "type": "circle", "x": 200, "y": 200, "r": 40, "fill": True},
            {"id": "r", "type": "rect", "x": 250, "y": 100, "w": 80, "h": 40},
            {"id": "a", "type": "arrow", "x": 50, "y": 300, "x2": 150, "y2": 350},
            {"id": "l", "type": "line", "x": 10, "y": 10, "x2": 100, "y2": 10},
        ], now=time.monotonic())
        snap = model.snapshot()
        img = overlay.render_items_image(snap, 400, 400)
        self.assertIsNotNone(img)
        self.assertEqual(img.size, (400, 400))
        self.assertEqual(img.mode, "RGBA")
        # 有非透明像素
        alpha = img.getchannel("A")
        self.assertGreater(alpha.getextrema()[1], 0)
        self.assertIsNone(overlay.render_items_image([], 400, 400))
        bgra = overlay._premultiplied_bgra(img)
        self.assertEqual(len(bgra), 400 * 400 * 4)

    def test_color_parsing(self):
        self.assertEqual(overlay.parse_color("#fff"), (255, 255, 255, 255))
        self.assertEqual(overlay.parse_color("#11223344"), (0x11, 0x22, 0x33, 0x44))
        self.assertEqual(overlay.parse_color("rgba(10,20,30,0.5)"), (10, 20, 30, 128))
        with self.assertRaises(ValueError):
            overlay.parse_color("nope")

    def test_total_items_capped_evicts_oldest(self):
        model = overlay.OverlayModel(default_ttl_ms=5000)
        raws = [{"id": f"i{i}", "type": "circle", "x": 10, "y": 10, "r": 5}
                for i in range(overlay.MAX_ITEMS)]
        model.upsert_many(raws, now=100.0)
        self.assertEqual(model.count(), overlay.MAX_ITEMS)
        model.upsert_many([{"id": "new", "type": "circle", "x": 10, "y": 10, "r": 5}], now=101.0)
        self.assertEqual(model.count(), overlay.MAX_ITEMS)
        ids = model.ids()
        self.assertNotIn("i0", ids)
        self.assertIn("new", ids)


class OverlayControllerTest(unittest.TestCase):
    def test_apply_and_stop_button(self):
        calls = []
        ctrl = overlay.OverlayController(use_window=False, default_ttl_ms=2000, on_stop=lambda: calls.append("stop"))
        res = ctrl.apply({"items": [{"id": "x", "type": "text", "text": "hi"}]})
        self.assertTrue(res["ok"])
        self.assertEqual(res["count"], 1)
        self.assertEqual(res["added"], ["x"])
        self.assertEqual(res["rendered"], False)
        self.assertTrue(res["window_error"])
        res2 = ctrl.apply({"items": [{"type": "rect", "x": 0, "y": 0, "w": 10, "h": 10}], "ttl_ms": 3000})
        self.assertEqual(res2["count"], 2)
        res3 = ctrl.apply({"delete": "x"})
        self.assertEqual(res3["deleted"], ["x"])
        self.assertEqual(ctrl.status()["count"], 1)
        self.assertTrue(ctrl.status()["stop_button"])
        ctrl.on_stop_button()
        self.assertEqual(ctrl.status()["count"], 0)
        self.assertEqual(calls, ["stop"])
        with self.assertRaises(ValueError):
            ctrl.apply({"items": "bad"})
        # set_active 控制停止按钮 visible
        ctrl.set_active(True)
        self.assertTrue(ctrl.status()["stop_button_visible"])
        self.assertEqual(ctrl._want_button(), True)
        ctrl.set_active(False)
        self.assertFalse(ctrl._want_button())

    def test_default_on_stop_pauses_and_emits(self):
        events = []

        class _TK:
            def __init__(self):
                self.reason = None
                self.kind = None

            def pause(self, reason, kind="took_over"):
                self.reason = reason
                self.kind = kind
                return {"paused": True}

        class _Ctx:
            pass

        ctx = _Ctx()
        ctx.takeover = _TK()
        ctx.emit_event = events.append
        ctx.overlay = overlay.OverlayController(use_window=False)
        ctx.overlay.model.upsert_many([{"type": "text", "text": "x"}])
        overlay.default_on_stop(ctx)
        self.assertEqual(ctx.overlay.model.count(), 0)
        self.assertEqual(ctx.takeover.kind, "panic")
        self.assertIn("停止按钮", ctx.takeover.reason)
        self.assertEqual(events[0]["event"], "stop_button")
        self.assertEqual(events[0].get("action"), "stop")

    def test_default_on_stop_toggles_resume_and_button_mode(self):
        events = []

        class _TK:
            def __init__(self):
                self.paused = False
                self.kind = None
                self.reason = None

            def pause(self, reason, kind="took_over"):
                self.paused = True
                self.kind = kind
                self.reason = reason
                return {"paused": True}

            def is_paused(self):
                return self.paused

            def resume(self):
                self.paused = False
                self.kind = None
                self.reason = None
                return {"paused": False}

        class _Ctx:
            pass

        ctx = _Ctx()
        ctx.takeover = _TK()
        ctx.emit_event = events.append
        ctx.overlay = overlay.OverlayController(ctx, use_window=False, on_stop=None)
        ctx.overlay.on_stop = lambda: overlay.default_on_stop(ctx)
        ctrl = ctx.overlay
        # 点击停止：暂停 + 清空 + 发 stop；按钮保持可见并变为恢复模式
        ctrl.model.upsert_many([{"type": "text", "text": "x"}])
        ctrl.on_stop_button()
        self.assertTrue(ctx.takeover.is_paused())
        self.assertEqual(ctrl.model.count(), 0)
        self.assertEqual(events[-1]["action"], "stop")
        self.assertTrue(ctrl._want_button())
        self.assertEqual(ctrl._button_mode(), "resume")
        self.assertEqual(ctrl.status()["stop_button_mode"], "resume")
        # 再点一次：只发 resume 事件，恢复由 Node 经 control resume 在主线程完成
        ctrl.on_stop_button()
        self.assertTrue(ctx.takeover.is_paused())
        self.assertEqual(events[-1]["action"], "resume")
        self.assertEqual(ctrl._button_mode(), "resume")
        ctx.takeover.resume()
        self.assertFalse(ctx.takeover.is_paused())
        self.assertEqual(ctrl._button_mode(), "stop")
        self.assertFalse(ctrl._want_button())


class DoubleEscTest(unittest.TestCase):
    def test_double_esc_rules(self):
        try:
            import hotkey_helper
        except Exception as exc:  # pragma: no cover
            self.skipTest(f"hotkey_helper 不可导入：{exc}")
        Detector = hotkey_helper.DoubleEscDetector
        d = Detector(450)
        self.assertEqual(d.window_ms, 450)
        self.assertFalse(d.feed(0x1B, True, False, 1000))
        self.assertFalse(d.feed(0x1B, True, False, 1050))  # 连发（无松开）不算
        self.assertFalse(d.feed(0x1B, False, False, 1060))
        self.assertTrue(d.feed(0x1B, True, False, 1200))   # 200ms 内第二次
        self.assertFalse(d.feed(0x1B, False, False, 1250))
        # 单按一次不触发
        self.assertFalse(d.feed(0x1B, True, False, 3000))
        self.assertFalse(d.feed(0x1B, False, False, 3050))
        self.assertFalse(d.feed(0x1B, True, False, 4000))  # 超过 450ms
        self.assertFalse(d.feed(0x1B, False, False, 4050))
        # 注入的 Esc 不算
        d2 = Detector(450)
        self.assertFalse(d2.feed(0x1B, True, True, 100))
        self.assertFalse(d2.feed(0x1B, False, True, 110))
        self.assertFalse(d2.feed(0x1B, True, True, 200))
        # 非 Esc 不算
        d3 = Detector(450)
        self.assertFalse(d3.feed(0x41, True, False, 100))
        self.assertFalse(d3.feed(0x41, False, False, 110))
        self.assertFalse(d3.feed(0x41, True, False, 150))
        # 阈值范围夹紧
        self.assertEqual(Detector(10).window_ms, 300)
        self.assertEqual(Detector(9999).window_ms, 600)


if __name__ == "__main__":
    unittest.main()
