# -*- coding: utf-8 -*-
"""engine/hotcache.py 单测（全 mock：不抓屏、不 OCR、不启动 GUI）。

覆盖：命中/物化新 shot、像素级失效（不返回旧帧）、窗口切换、参数/会话不匹配、
强制冷路径（settle_ms/anchors/关闭开关）、watcher 模式心跳过期、后台异常降级与恢复、
动作用后失效、在途等待、单槽合并只分析最新帧、并发请求、stop 正确 join、from_ctx 配置。

运行：
    python -m unittest discover -s test-engine -p "test_hotcache.py"
"""
from __future__ import annotations

import copy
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

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parent / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import hotcache  # noqa: E402
from hotcache import HotCache  # noqa: E402

W, H = 120, 80


def make_image(tag: int = 0) -> Image.Image:
    """确定性合成画面；tag 不同 → 颜色/图案都不同（像素级变化）。"""
    color = ((10 + tag * 20) % 256, (20 + tag * 10) % 256, (30 + tag * 5) % 256)
    img = Image.new("RGB", (W, H), color)
    draw = ImageDraw.Draw(img)
    for i in range(6):
        x0 = (i * 19 + tag * 7) % (W - 12)
        y0 = (i * 11 + tag * 3) % (H - 10)
        draw.rectangle([x0, y0, x0 + 10, y0 + 7], fill=((40 + i * 30) % 256, (80 + tag * 20) % 256, 200))
    draw.rectangle([0, 0, 4, 4], fill=((10 + tag * 20) % 256, (20 + tag * 10) % 256, (30 + tag * 5) % 256))
    return img


def make_frame(tag: int = 0, hwnd: int = 101, rect=None, image: Image.Image | None = None):
    img = image if image is not None else make_image(tag)
    rect = dict(rect or {"x": 0, "y": 0, "w": img.width, "h": img.height})
    return SimpleNamespace(
        image=img,
        screen_rect=rect,
        window={"hwnd": hwnd, "title": "win-%s" % hwnd},
        screen={"x": 0, "y": 0, "width": 1920, "height": 1080},
        notes=[],
        target="foreground",
    )


def tag_of(image: Image.Image) -> int:
    r = image.getpixel((0, 0))[0]
    return (int(r) - 10) % 256 // 20


class FakeCtx:
    def __init__(self, home, session="s1", config=None):
        self.home = Path(home)
        self.session = session
        self.config = dict(config or {})
        self.shot_count = 0
        self.last_shot = None
        self.shots_meta = {}
        self._lock = threading.Lock()

    def alloc_shot(self):
        with self._lock:
            self.shot_count += 1
            return self.shot_count


class _Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cu-lens-hot-"))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        self.ctx = FakeCtx(self.tmp)
        self.state = {
            "frame": make_frame(0),
            "grab_error": None,
            "probe_error": None,
            "analyze_error": None,
            "gate": None,
            "gate_entered": None,
        }
        self.grab_calls = []
        self.probe_calls = []
        self.analyze_calls = []   # list of tags
        self.cold_calls = []
        self._cold_lock = threading.Lock()
        self._analyze_lock = threading.Lock()

    # ---- mock I/O -----------------------------------------------------
    def grab_fn(self, args):
        self.grab_calls.append(copy.deepcopy(args))
        if self.state["grab_error"] is not None:
            raise self.state["grab_error"]
        return self.state["frame"]

    def probe_fn(self, args):
        self.probe_calls.append(copy.deepcopy(args))
        if self.state["probe_error"] is not None:
            raise self.state["probe_error"]
        return self.state["frame"]

    def analyze_fn(self, frame, args, workdir):
        tag = tag_of(frame.image)
        gate = self.state["gate"]
        entered = self.state["gate_entered"]
        if entered is not None:
            entered.set()
        if gate is not None:
            gate.wait(3.0)
        with self._analyze_lock:
            self.analyze_calls.append(tag)
        if self.state["analyze_error"] is not None:
            exc = self.state["analyze_error"]
            if isinstance(exc, list):
                if exc:
                    raise exc.pop(0)
            else:
                raise exc
        workdir = Path(workdir)
        frame.image.save(str(workdir / "raw.png"), format="PNG")
        frame.image.save(str(workdir / "display.png"), format="PNG")
        return {
            "payload": {
                "shot": 0,
                "image": {"path": "cache://display.png", "width": W, "height": H, "bytes": 0},
                "screen": dict(frame.screen),
                "capture": dict(frame.screen_rect),
                "scale": 1.0,
                "downsampled": False,
                "target": "foreground",
                "window": copy.deepcopy(frame.window),
                "controls": [{"id": 1, "kind": "control", "x": 1, "y": 2, "w": 10, "h": 8,
                              "cx": 6, "cy": 6, "ix": 6, "iy": 6, "text": "tag-%d" % tag,
                              "border": 0.5, "fill": 0.5}],
                "texts": [{"i": 1, "text": "tag-%d" % tag, "x": 1, "y": 2, "w": 10, "h": 8, "words": []}],
                "marks": [{"id": 1, "kind": "control", "cx": 6, "cy": 6, "ix": 6, "iy": 6, "text": "tag-%d" % tag}],
                "anchors": [],
                "ocr": {"ok": True, "engine_lang": "zh-Hans-CN", "lines": 1, "ms": 180},
                "timings": {"capture_ms": 5, "ocr_ms": 200, "cv_ms": 20, "annotate_ms": 10,
                            "anchors_ms": 0, "total_ms": 240},
                "notes": [],
            }
        }

    def cold_fn(self, frame=None):
        with self._cold_lock:
            self.cold_calls.append({"frame": frame})
        shot = self.ctx.alloc_shot()
        disp = self.ctx.home / "shots" / ("shot-%d.png" % shot)
        raw = self.ctx.home / "shots" / "raw" / ("shot-%d.png" % shot)
        disp.parent.mkdir(parents=True, exist_ok=True)
        raw.parent.mkdir(parents=True, exist_ok=True)
        img = make_image(99)
        img.save(str(disp), format="PNG")
        img.save(str(raw), format="PNG")
        tag = tag_of(frame.image) if frame is not None else -1
        return {
            "shot": shot,
            "image": {"path": str(disp).replace("\\", "/"), "width": W, "height": H,
                      "bytes": disp.stat().st_size},
            "capture": {"x": 0, "y": 0, "w": W, "h": H},
            "screen": {"x": 0, "y": 0, "width": 1920, "height": 1080},
            "scale": 1.0, "downsampled": False, "target": "foreground",
            "window": {"hwnd": 101},
            "controls": [], "texts": [{"i": 1, "text": "cold-frame-%d" % tag}], "marks": [],
            "anchors": [], "ocr": {"ok": True}, "notes": [],
            "timings": {"capture_ms": 5, "ocr_ms": 200, "cv_ms": 20, "annotate_ms": 10,
                        "anchors_ms": 0, "total_ms": 240},
            "cold": True,
        }

    # ---- helpers ------------------------------------------------------
    def make_cache(self, probe=True, clock=None, ctx=None, **cfg):
        conf = {
            "enabled": True,
            "refresh_ms": 5,
            "min_refresh_ms": 5,
            "active_ttl_ms": 60000,
            "fresh_max_age_ms": 200,
            "entry_max_age_ms": 60000,
            "wait_inflight_ms": 0,
            "main_quiet_ms": 0,
            "backoff_ms": 15,
            "analyze_retry_ms": 5,
            "debug": False,
        }
        conf.update(cfg)
        cache = HotCache(
            ctx or self.ctx, conf,
            grab_fn=self.grab_fn, analyze_fn=self.analyze_fn,
            probe_fn=self.probe_fn if probe else None,
            clock=clock,
        )
        self.addCleanup(cache.stop)
        cache.start()
        return cache

    def wait_until(self, pred, timeout=3.0, interval=0.005, msg="条件未满足"):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if pred():
                return True
            time.sleep(interval)
        self.fail(msg)

    def wait_entry(self, cache, timeout=3.0):
        self.wait_until(
            lambda: (cache.stats()["has_entry"] and not cache.stats()["analyzing"]
                     and not cache.stats()["has_pending"]
                     and cache.stats()["entry_key"] == cache.stats()["profile_key"]),
            timeout=timeout, msg="缓存条目未就绪: %r" % (cache.stats(),))

    def warm(self, cache, args=None):
        """先冷一次，等后台完成第一份缓存条目。"""
        args = args if args is not None else {}
        first = cache.try_see(args, self.cold_fn)
        self.assertTrue(first.get("cold"), first)
        self.wait_entry(cache)
        return first


# ---------------------------------------------------------------------------
# 1) 命中 / 物化 / 语义
# ---------------------------------------------------------------------------


class HitTest(_Base):
    def test_hit_reuses_analysis_and_allocates_new_shot(self):
        cache = self.make_cache()
        first = self.warm(cache)
        self.assertEqual(first["shot"], 1)
        self.assertEqual(self.analyze_calls, [0])
        self.assertEqual(len(self.cold_calls), 1)
        # 主线程 probe 抓到帧后作为位置参数传给 cold_fn，避免重复截图
        self.assertIsNotNone(self.cold_calls[0]["frame"])
        self.assertEqual(tag_of(self.cold_calls[0]["frame"].image), 0)

        hits = []

        def on_hit(payload, record):
            hits.append((payload, record))

        t0 = time.perf_counter()
        second = cache.try_see({}, self.cold_fn, on_hit=on_hit)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        self.assertFalse(second.get("cold"))
        self.assertTrue(second.get("cached"))
        self.assertTrue(second["timings"]["cache_hit"])
        self.assertEqual(second["timings"]["ocr_ms"], 0)
        self.assertGreaterEqual(second["timings"]["cache_build_ms"], 0)
        self.assertEqual(second["shot"], 2, "命中也必须分配新 shot 编号")
        self.assertTrue(second["image"]["path"].endswith("/shots/shot-2.png"))
        disp = Path(second["image"]["path"])
        raw = self.ctx.home / "shots" / "raw" / "shot-2.png"
        self.assertTrue(disp.is_file())
        self.assertTrue(raw.is_file())
        self.assertEqual(second["image"]["bytes"], disp.stat().st_size)
        self.assertEqual(self.ctx.shot_count, 2)
        self.assertEqual(len(self.cold_calls), 1, "命中不应再走冷路径")
        self.assertEqual(self.analyze_calls, [0], "命中不应重新分析")
        self.assertEqual(second["texts"][0]["text"], "tag-0")
        self.assertEqual(second["controls"][0]["text"], "tag-0")
        self.assertEqual(second["anchors"], [])
        self.assertTrue(any("热缓存命中" in n for n in second["notes"]))
        self.assertLess(elapsed_ms, 200, "mock 命中不应耗时过长")
        # on_hit 记录
        self.assertEqual(len(hits), 1)
        _payload, record = hits[0]
        self.assertTrue(record["hit"])
        self.assertEqual(record["shot"], 2)
        self.assertEqual(Path(record["raw_path"]), raw)
        self.assertEqual(record["raw_size"], {"width": W, "height": H})
        self.assertEqual(record["session"], "s1")
        self.assertEqual(record["target"], "foreground")
        self.assertIsNotNone(record["raw_src"])

    def test_hit_payload_is_isolated_copy(self):
        cache = self.make_cache()
        self.warm(cache)
        a = cache.try_see({}, self.cold_fn)
        a["texts"].append({"i": 99, "text": "mutated"})
        a["controls"].clear()
        b = cache.try_see({}, self.cold_fn)
        self.assertEqual(len(b["texts"]), 1)
        self.assertEqual(len(b["controls"]), 1)
        self.assertEqual(b["shot"], 3)

    def test_equivalent_args_with_explicit_defaults_hit(self):
        cache = self.make_cache()
        self.warm(cache, {"ocr": True, "marks": False, "session": "s1"})
        explicit = {
            "target": "foreground", "window": None, "region": None,
            "include_chrome": False, "marks": False, "ocr": True,
            "max_width": 1280, "max_texts": 80, "max_controls": 24,
            "settle_ms": 0, "ocr_lang": "", "session": "s1",
        }
        res = cache.try_see(explicit, self.cold_fn)
        self.assertTrue(res.get("cached"), res)
        self.assertEqual(len(self.cold_calls), 1)

    def test_on_hit_error_falls_back_to_cold_and_cleans_files(self):
        cache = self.make_cache()
        self.warm(cache)
        calls = []

        def bad_on_hit(payload, record):
            calls.append(record)
            raise RuntimeError("boom")

        res = cache.try_see({}, self.cold_fn, on_hit=bad_on_hit)
        self.assertTrue(res.get("cold"))
        self.assertEqual(len(calls), 1)
        # 链接出来的 shot-2 文件被清理（on_hit 失败不留下悬挂文件）
        self.assertFalse((self.ctx.home / "shots" / "shot-2.png").exists())
        self.assertFalse((self.ctx.home / "shots" / "raw" / "shot-2.png").exists())


# ---------------------------------------------------------------------------
# 2) 新鲜度：绝不返回过期画面
# ---------------------------------------------------------------------------


class FreshnessTest(_Base):
    def test_changed_frame_misses_and_cold_gets_fresh_frame(self):
        cache = self.make_cache()
        self.warm(cache)
        self.state["frame"] = make_frame(1)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"), "画面变化后绝不能命中旧缓存")
        self.assertEqual(len(self.cold_calls), 2)
        fresh = self.cold_calls[1]["frame"]
        self.assertIsNotNone(fresh)
        self.assertEqual(tag_of(fresh.image), 1, "传给 cold 的应是刚 probe 到的新帧")

    def test_single_pixel_change_misses(self):
        cache = self.make_cache()
        self.warm(cache)
        img = make_image(0)
        img.putpixel((50, 40), (255, 0, 255))
        self.state["frame"] = make_frame(hwnd=101, image=img)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"), "1 像素变化也必须判为过期")

    def test_window_switch_same_pixels_misses(self):
        cache = self.make_cache()
        self.warm(cache)
        self.state["frame"] = make_frame(0, hwnd=202)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"), "窗口 hwnd 变了即使像素相同也不能命中")

    def test_capture_rect_change_misses(self):
        cache = self.make_cache()
        self.warm(cache)
        self.state["frame"] = make_frame(0, hwnd=101, rect={"x": 10, "y": 0, "w": W, "h": H})
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"))

    def test_no_entry_passes_probe_frame_to_cold(self):
        cache = self.make_cache()
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"))
        self.assertIsNotNone(self.cold_calls[0]["frame"])

    def test_probe_error_degrades_to_cold_without_raising(self):
        cache = self.make_cache()
        self.warm(cache)
        self.state["probe_error"] = RuntimeError("grab failed")
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"))
        self.assertEqual(len(self.cold_calls), 2)

    def test_watcher_mode_hit_and_heartbeat_expiry(self):
        now = [100.0]

        def clock():
            return now[0]

        cache = self.make_cache(probe=False, clock=clock, fresh_max_age_ms=50,
                                refresh_ms=5, min_refresh_ms=5)
        args = {}
        shape = make_frame(0)
        first = cache.try_see(args, self.cold_fn)
        self.assertTrue(first.get("cold"))
        self.wait_until(
            lambda: cache.stats()["has_entry"] and cache.stats()["latest"].get("matched"),
            msg="watcher 心跳未就绪: %r" % (cache.stats(),))
        # 心跳新鲜 → 命中
        hit = cache.try_see(args, self.cold_fn)
        self.assertTrue(hit.get("cached"), hit)
        # 心跳过期（时钟推进 > fresh_max_age_ms）→ 不命中
        now[0] += 0.2
        self.wait_until(lambda: cache.try_see(args, self.cold_fn).get("cold"),
                        msg="心跳过期后仍返回缓存")
        # 时钟保持新值，watcher 继续抓帧刷新心跳 → 又能命中
        self.wait_until(lambda: cache.try_see(args, self.cold_fn).get("cached"),
                        timeout=2.0, msg="watcher 刷新心跳后应恢复命中")
        self.assertIsNotNone(shape)

    def test_watcher_mode_changed_frame_not_hit(self):
        cache = self.make_cache(probe=False, wait_inflight_ms=0)
        self.warm(cache)
        hit = cache.try_see({}, self.cold_fn)
        self.assertTrue(hit.get("cached"))
        # 用 gate 卡住新帧分析：watcher 已发现变化（旧条目不再匹配最新帧），新条目尚未就绪
        gate = threading.Event()
        entered = threading.Event()
        self.state["gate"] = gate
        self.state["gate_entered"] = entered
        self.state["frame"] = make_frame(2)
        self.assertTrue(entered.wait(2.0), "watcher 没发现画面变化: %r" % (cache.stats(),))
        self.assertFalse(cache.stats()["latest"].get("matched"))
        res = cache.try_see({}, self.cold_fn)
        self.assertFalse(res.get("cached"), "watcher 模式下画面变化后不能命中旧条目")
        self.assertTrue(res.get("cold"))
        self.state["gate"] = None
        self.state["gate_entered"] = None
        gate.set()
        self.wait_entry(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"), timeout=2.0)
        res2 = cache.try_see({}, self.cold_fn)
        self.assertTrue(res2.get("cached"))
        self.assertEqual(res2["texts"][0]["text"], "tag-2")

    def test_entry_ttl_expiry_misses(self):
        now = [200.0]
        cache = self.make_cache(clock=lambda: now[0], entry_max_age_ms=500)
        self.warm(cache)
        hit = cache.try_see({}, self.cold_fn)
        self.assertTrue(hit.get("cached"))
        now[0] += 1.0  # 超过 entry_max_age_ms
        self.state["frame"] = make_frame(0)
        res = cache.try_see({}, self.cold_fn)
        self.assertFalse(res.get("cached") or res.get("hit"), "条目超过 TTL 必须重算")
        self.assertEqual(len(self.cold_calls), 2)


# ---------------------------------------------------------------------------
# 3) 参数不匹配 / 强制冷路径 / 开关
# ---------------------------------------------------------------------------


class KeyAndSwitchTest(_Base):
    def assert_cold(self, cache, args):
        before = len(self.cold_calls)
        res = cache.try_see(args, self.cold_fn)
        self.assertEqual(len(self.cold_calls), before + 1, "应走冷路径: %r" % (args,))
        self.assertFalse(res.get("cached"))
        self.assertTrue(res.get("cold"))

    def test_arg_mismatch_cold(self):
        cache = self.make_cache()
        self.warm(cache, {"max_width": 1280, "marks": True})
        for bad in (
            {"max_width": 640, "marks": True},
            {"max_width": 1280, "marks": False},
            {"max_width": 1280, "marks": True, "ocr": False},
            {"max_width": 1280, "marks": True, "max_texts": 10},
            {"max_width": 1280, "marks": True, "max_controls": 5},
            {"max_width": 1280, "marks": True, "ocr_lang": "en-US"},
            {"max_width": 1280, "marks": True, "include_chrome": True},
            {"max_width": 1280, "marks": True, "region": {"x": 0, "y": 0, "w": 60, "h": 40}},
            {"max_width": 1280, "marks": True, "target": "screen"},
            {"max_width": 1280, "marks": True, "window": {"title_contains": "win"}},
            {"max_width": 1280, "marks": True, "session": "s2"},
        ):
            self.assert_cold(cache, bad)

    def test_force_cold_settle_anchors(self):
        cache = self.make_cache()
        self.warm(cache)
        self.assert_cold(cache, {"settle_ms": 120})
        self.assert_cold(cache, {"settle_ms": 1})
        self.assert_cold(cache, {"anchors": [{"x": 1, "y": 2, "w": 10, "h": 10}]})

    def test_disabled_cache_never_hits(self):
        cache = self.make_cache(enabled=False)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"))
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"))
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"))
        self.assertEqual(self.probe_calls, [])
        self.assertEqual(cache.stats()["hits"], 0)

    def test_set_enabled_toggle(self):
        cache = self.make_cache()
        self.warm(cache)
        self.assertTrue(cache.try_see({}, self.cold_fn).get("cached"))
        cache.set_enabled(False)
        self.assert_cold(cache, {})
        cache.set_enabled(True)
        self.wait_entry(cache)
        self.assertTrue(cache.try_see({}, self.cold_fn).get("cached"))

    def test_from_ctx_config_and_env(self):
        ctx = FakeCtx(self.tmp, config={"hotCache": {"enabled": False, "refresh_ms": 250}})
        cache = HotCache.from_ctx(ctx, grab_fn=self.grab_fn, analyze_fn=self.analyze_fn)
        self.assertFalse(cache.enabled)
        self.assertEqual(cache.cfg["refresh_ms"], 250)
        cache.stop()

        ctx2 = FakeCtx(self.tmp, config={"hotCache": {"refresh_ms": 200}})
        with mock.patch.dict(os.environ, {"CU_LENS_HOTCACHE": "off"}, clear=False):
            cache2 = HotCache.from_ctx(ctx2, grab_fn=self.grab_fn, analyze_fn=self.analyze_fn)
            self.assertFalse(cache2.enabled)
            cache2.stop()
        with mock.patch.dict(os.environ, {"CU_LENS_HOTCACHE_REFRESH_MS": "77"}, clear=False):
            cache3 = HotCache.from_ctx(ctx2, grab_fn=self.grab_fn, analyze_fn=self.analyze_fn)
            self.assertTrue(cache3.enabled)
            self.assertEqual(cache3.cfg["refresh_ms"], 77)
            cache3.stop()

    def test_stopped_cache_goes_cold_directly(self):
        cache = self.make_cache()
        self.warm(cache)
        cache.stop()
        before_probe = len(self.probe_calls)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"))
        self.assertEqual(len(self.probe_calls), before_probe)


# ---------------------------------------------------------------------------
# 4) 失效 / notify_action
# ---------------------------------------------------------------------------


class InvalidateTest(_Base):
    def test_notify_action_invalidates_immediately(self):
        cache = self.make_cache(wait_inflight_ms=0)
        self.warm(cache)
        self.assertTrue(cache.try_see({}, self.cold_fn).get("cached"))
        # 卡住动作后的后台重算，确保“尚未重算完成”时调用必然走冷路径
        gate = threading.Event()
        entered = threading.Event()
        self.state["gate"] = gate
        self.state["gate_entered"] = entered
        cache.notify_action("click")
        self.assertFalse(cache.stats()["has_entry"])
        self.assertTrue(entered.wait(2.0), "动作后后台未开始重算")
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"), "动作后未重新分析前不得命中旧结果")
        self.state["gate"] = None
        self.state["gate_entered"] = None
        gate.set()
        self.wait_entry(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"), timeout=2.0)
        res2 = cache.try_see({}, self.cold_fn)
        self.assertTrue(res2.get("cached"))

    def test_invalidate_drops_entry(self):
        cache = self.make_cache(wait_inflight_ms=0)
        self.warm(cache)
        gate = threading.Event()
        entered = threading.Event()
        self.state["gate"] = gate
        self.state["gate_entered"] = entered
        cache.invalidate("manual")
        self.assertFalse(cache.stats()["has_entry"])
        self.assertTrue(entered.wait(2.0), "invalidate 后后台未开始重算")
        self.assertTrue(cache.try_see({}, self.cold_fn).get("cold"))
        self.state["gate"] = None
        self.state["gate_entered"] = None
        gate.set()
        self.wait_entry(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"), timeout=2.0)
        self.assertTrue(cache.try_see({}, self.cold_fn).get("cached"))

    def test_profile_switch_back_requires_new_analysis(self):
        cache = self.make_cache(wait_inflight_ms=0)
        self.warm(cache, {"max_width": 1280})
        self.assertTrue(cache.try_see({"max_width": 1280}, self.cold_fn).get("cached"))
        # 切到别的参数：旧条目被丢弃
        self.assertTrue(cache.try_see({"max_width": 640}, self.cold_fn).get("cold"))
        self.wait_entry(cache)
        # 切回原参数：原条目没有保留 → 必须重新冷/后台分析，不能复用被丢弃的旧条目
        res = cache.try_see({"max_width": 1280}, self.cold_fn)
        self.assertTrue(res.get("cold"))


# ---------------------------------------------------------------------------
# 5) 后台异常 / 单槽合并 / 在途等待
# ---------------------------------------------------------------------------


class BackgroundTest(_Base):
    def test_analyze_exception_degrades_then_recovers(self):
        self.state["analyze_error"] = [RuntimeError("ocr boom"), RuntimeError("cv boom")]
        cache = self.make_cache(backoff_ms=10)
        first = cache.try_see({}, self.cold_fn)
        self.assertTrue(first.get("cold"))
        self.wait_until(lambda: cache.stats()["bg_errors"] >= 2, timeout=3.0,
                        msg="后台异常未计数: %r" % (cache.stats(),))
        self.wait_until(lambda: cache.stats()["has_entry"], timeout=3.0,
                        msg="异常恢复后应建立条目: %r" % (cache.stats(),))
        self.wait_entry(cache)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cached"))

    def test_grab_exception_degrades(self):
        self.state["grab_error"] = RuntimeError("grab boom")
        cache = self.make_cache(backoff_ms=10)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cold"))
        self.wait_until(lambda: cache.stats()["bg_errors"] >= 1, timeout=2.0)
        # 恢复抓帧
        self.state["grab_error"] = None
        self.wait_until(lambda: cache.stats()["has_entry"], timeout=3.0,
                        msg="grab 恢复后应建立条目: %r" % (cache.stats(),))
        res2 = cache.try_see({}, self.cold_fn)
        self.assertTrue(res2.get("cached"))

    def test_analyze_failure_does_not_break_try_see(self):
        self.state["analyze_error"] = RuntimeError("always")
        cache = self.make_cache(backoff_ms=1000)
        for _ in range(3):
            res = cache.try_see({}, self.cold_fn)
            self.assertTrue(res.get("cold"))
        self.assertEqual(len(self.cold_calls), 3)

    def test_single_slot_coalesces_to_latest_frame(self):
        gate = threading.Event()
        entered = threading.Event()
        self.state["gate"] = gate
        self.state["gate_entered"] = entered
        cache = self.make_cache()
        first = cache.try_see({}, self.cold_fn)
        self.assertTrue(first.get("cold"))
        self.assertTrue(entered.wait(2.0), "分析线程未开始处理 tag0")
        # 分析被卡住期间画面连续变化到 tag3
        for tag in (1, 2, 3):
            self.state["frame"] = make_frame(tag)
            time.sleep(0.03)
        self.state["gate"] = None
        self.state["gate_entered"] = None
        gate.set()
        self.wait_until(lambda: cache.stats()["has_entry"] and cache.stats()["has_pending"] is False
                        and cache.stats()["analyzing"] is False, timeout=3.0,
                        msg="最终条目未就绪: %r" % (cache.stats(),))
        # tag1/tag2 被合并跳过（分析线程卡着时只有最后一个 pending 生效）
        self.assertEqual(self.analyze_calls[0], 0)
        self.assertEqual(self.analyze_calls[-1], 3)
        self.assertNotIn(1, self.analyze_calls)
        self.assertNotIn(2, self.analyze_calls)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cached"))
        self.assertEqual(res["texts"][0]["text"], "tag-3")

    def test_wait_inflight_serves_fresh_entry_after_change(self):
        cache = self.make_cache(wait_inflight_ms=800)
        self.warm(cache)
        gate = threading.Event()
        entered = threading.Event()
        self.state["gate"] = gate
        self.state["gate_entered"] = entered
        self.state["frame"] = make_frame(4)
        self.wait_until(lambda: not cache.stats()["latest"].get("matched"), timeout=2.0)
        self.assertTrue(entered.wait(2.0), "分析线程未开始处理新帧")
        # 放行分析（稍后）→ 主线程 try_see 应等待在途分析完成并直接命中，不走冷路径
        timer = threading.Timer(0.05, gate.set)
        timer.start()
        self.addCleanup(timer.cancel)
        before_cold = len(self.cold_calls)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cached"), "在途分析完成后应直接命中新帧: %r" % (res.get("texts"),))
        self.assertEqual(len(self.cold_calls), before_cold, "不应走冷路径")
        self.assertEqual(res["texts"][0]["text"], "tag-4")
        self.state["gate"] = None
        self.state["gate_entered"] = None


# ---------------------------------------------------------------------------
# 6) 并发 / 生命周期
# ---------------------------------------------------------------------------


class ConcurrencyAndLifecycleTest(_Base):
    def test_concurrent_hits_have_unique_shots(self):
        cache = self.make_cache()
        self.warm(cache)
        base_cold = len(self.cold_calls)
        errors = []
        shots = []
        lock = threading.Lock()

        def worker():
            try:
                for _ in range(6):
                    res = cache.try_see({}, self.cold_fn)
                    with lock:
                        shots.append(res["shot"])
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(5.0)
        self.assertEqual(errors, [])
        self.assertEqual(len(shots), 36)
        self.assertEqual(len(set(shots)), 36, "并发命中 shot 编号不得重复: %r" % (sorted(shots),))
        self.assertEqual(len(self.cold_calls), base_cold, "并发命中不应触发冷路径")
        self.assertEqual(self.analyze_calls, [0])

    def test_concurrent_cold_then_hit(self):
        cache = self.make_cache()
        errors = []
        results = []
        lock = threading.Lock()

        def worker(i):
            try:
                args = {"max_texts": 50 + (i % 2)}
                res = cache.try_see(args, self.cold_fn)
                with lock:
                    results.append(res)
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(5.0)
        self.assertEqual(errors, [])
        self.assertEqual(len(results), 6)
        for res in results:
            self.assertIn("shot", res)
            self.assertTrue(Path(res["image"]["path"]).is_file())

    def test_stop_joins_threads_and_is_idempotent(self):
        cache = self.make_cache()
        self.warm(cache)
        cache.start()  # 幂等
        cache.stop(timeout=1.5)
        for t in cache._threads:  # noqa: SLF001 - 单测检查线程确实退出
            if t.is_alive():
                t.join(1.0)
        cache.stop()
        self.assertTrue(cache._stopped)
        # 清理缓存目录
        cache.cleanup()
        self.assertFalse((self.ctx.home / "cache" / "hot").exists())

    def test_stop_with_blocked_analysis_returns_promptly(self):
        gate = threading.Event()
        entered = threading.Event()
        self.state["gate"] = gate
        self.state["gate_entered"] = entered
        cache = self.make_cache()
        cache.try_see({}, self.cold_fn)
        self.assertTrue(entered.wait(2.0))
        t0 = time.perf_counter()
        cache.stop(timeout=0.15)
        elapsed = time.perf_counter() - t0
        gate.set()
        self.assertLess(elapsed, 1.0, "stop 不应被阻塞中的后台分析拖住")
        self.assertTrue(cache._stopped)

    def test_on_hit_exception_wrapped_when_cache_disabled(self):
        cache = self.make_cache(enabled=False)
        with self.assertRaises(TypeError):
            cache.try_see({}, None)


# ---------------------------------------------------------------------------
# 7) 纯函数
# ---------------------------------------------------------------------------


class PureFunctionTest(unittest.TestCase):
    def test_frames_equal_exact(self):
        a = make_image(0)
        b = make_image(0)
        self.assertTrue(hotcache.frames_equal(a, b))
        b.putpixel((3, 3), (1, 2, 3))
        self.assertFalse(hotcache.frames_equal(a, b))
        self.assertFalse(hotcache.frames_equal(a, make_image(1)))
        self.assertFalse(hotcache.frames_equal(a, a.resize((W + 1, H))))
        self.assertFalse(hotcache.frames_equal(None, a))

    def test_image_digest_changes_on_pixel(self):
        a = make_image(0)
        b = a.copy()
        self.assertEqual(hotcache.image_digest(a), hotcache.image_digest(b))
        b.putpixel((0, 0), (255, 255, 255))
        self.assertNotEqual(hotcache.image_digest(a), hotcache.image_digest(b))

    def test_normalize_defaults_and_key(self):
        ctx = SimpleNamespace(config={}, session="abc")
        n1 = hotcache.normalize_see_args({}, ctx)
        self.assertEqual(n1["target"], "foreground")
        self.assertEqual(n1["max_width"], 1280)
        self.assertEqual(n1["max_texts"], 80)
        self.assertEqual(n1["max_controls"], 24)
        self.assertEqual(n1["session"], "abc")
        self.assertFalse(n1["marks"])
        self.assertTrue(n1["ocr"])
        n2 = hotcache.normalize_see_args({
            "target": "foreground", "max_width": 1280, "max_texts": 80,
            "max_controls": 24, "ocr": True, "marks": False, "settle_ms": 0,
            "session": "abc",
        }, ctx)
        self.assertEqual(hotcache.profile_key(n1), hotcache.profile_key(n2))
        n3 = hotcache.normalize_see_args({"max_width": None}, ctx)
        self.assertEqual(n3["max_width"], 0)
        n4 = hotcache.normalize_see_args({"ocr_lang": "zh-Hans-CN"}, ctx)
        self.assertNotEqual(hotcache.profile_key(n1), hotcache.profile_key(n4))
        ctx2 = SimpleNamespace(config={"ocrLang": "en-US"}, session="abc")
        n5 = hotcache.normalize_see_args({}, ctx2)
        self.assertEqual(n5["ocr_lang"], "en-US")
        n6 = hotcache.normalize_see_args({"window": 123}, ctx)
        self.assertEqual(n6["window"], {"hwnd": 123})

    def test_cold_reason(self):
        base = {"anchors_present": False, "settle_ms": 0, "target": "foreground", "max_width": 1280}
        self.assertIsNone(hotcache.cold_reason(base))
        self.assertEqual(hotcache.cold_reason(dict(base, anchors_present=True)), "anchors")
        self.assertEqual(hotcache.cold_reason(dict(base, settle_ms=50)), "settle_ms>0")
        self.assertIsNotNone(hotcache.cold_reason(dict(base, target="bogus")))
        self.assertIsNotNone(hotcache.cold_reason(dict(base, max_width=-1)))


# ---------------------------------------------------------------------------
# 8) 可配置新鲜度阈值（validate）与 keep_ref_image=False
# ---------------------------------------------------------------------------


class ConfigVariantsTest(_Base):
    def test_keep_ref_image_false_uses_digest(self):
        cache = self.make_cache(keep_ref_image=False)
        self.warm(cache)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cached"))
        img = make_image(0)
        img.putpixel((1, 1), (0, 0, 0))
        self.state["frame"] = make_frame(image=img)
        self.assertTrue(cache.try_see({}, self.cold_fn).get("cold"))

    def test_validation_watcher_ignores_probe(self):
        cache = self.make_cache(validation="watcher")
        self.warm(cache)
        before = len(self.probe_calls)
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cached"))
        self.assertEqual(len(self.probe_calls), before, "watcher 模式不应调用 probe_fn")

    def test_probe_mode_without_probe_falls_back_to_watcher(self):
        cache = self.make_cache(probe=False, validation="probe")
        self.warm(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"))
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cached"))

    def test_refresh_interval_floor(self):
        cache = self.make_cache(refresh_ms=1, min_refresh_ms=30)
        self.assertEqual(cache.cfg["refresh_ms"], 30)

    def test_capture_provided_fingerprint_fast_path(self):
        base = make_frame(0)
        base.fingerprint = "fp-A"
        self.state["frame"] = base
        cache = self.make_cache()
        self.warm(cache)
        # 指纹一致（即便图像对象内容不同）→ 走快路径命中
        other = make_frame(1, hwnd=101)
        other.fingerprint = "fp-A"
        self.state["frame"] = other
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cached"), "抓帧快路径提供的指纹一致应命中")
        # 指纹不同（即使像素碰巧相同）→ 绝不命中
        stale = make_frame(0, hwnd=101)
        stale.fingerprint = "fp-B"
        self.state["frame"] = stale
        res2 = cache.try_see({}, self.cold_fn)
        self.assertTrue(res2.get("cold"), "抓帧指纹不同必须走冷路径")
        # 窗口切换：指纹相同但 hwnd 不同 → 仍不命中
        switcher = make_frame(0, hwnd=303)
        switcher.fingerprint = "fp-B"
        self.state["frame"] = switcher
        self.assertTrue(cache.try_see({}, self.cold_fn).get("cold"))


# ---------------------------------------------------------------------------
# 9) 第二轮审查修复：verified、不可缓存 profile 后台跳过、reuse_shot、raw_bytes
# ---------------------------------------------------------------------------


class Round2ReviewTest(_Base):
    def test_is_current_frame_verified_follows_watcher_heartbeat(self):
        now = [500.0]
        cache = self.make_cache(probe=False, clock=lambda: now[0], fresh_max_age_ms=50,
                                refresh_ms=5, min_refresh_ms=5)
        self.assertFalse(cache.is_current_frame_verified())
        first = cache.try_see({}, self.cold_fn)
        self.assertTrue(first.get("cold"))
        self.wait_entry(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"), timeout=2.0)
        # 只有冷路径、未交付过命中结果 → 还不能宣称 last_shot 已验证
        self.assertFalse(cache.is_current_frame_verified())
        hit = cache.try_see({}, self.cold_fn)
        self.assertTrue(hit.get("cached"))
        self.assertTrue(cache.is_current_frame_verified())
        self.assertTrue(cache.stats()["verified"])
        # 抓住锁推进时钟：watcher 不能插进来刷新心跳 → 心跳过期必须判 False
        with cache._lock:
            now[0] += 1.0
            self.assertFalse(cache.is_current_frame_verified())
            self.assertFalse(cache.stats()["verified"])
        # 释放后 watcher 用新时钟值刷新心跳 → 恢复 True
        self.wait_until(lambda: cache.is_current_frame_verified(), timeout=2.0)
        with cache._lock:
            cache.notify_action("act")
            self.assertFalse(cache.is_current_frame_verified())
        self.wait_entry(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"), timeout=2.0)
        # 失效后后台重装了条目，但还没交付给调用方 → 仍不能宣称已验证
        self.assertFalse(cache.is_current_frame_verified())
        hit2 = cache.try_see({}, self.cold_fn)
        self.assertTrue(hit2.get("cached"))
        self.assertTrue(cache.is_current_frame_verified())
        cache.stop()
        self.assertFalse(cache.is_current_frame_verified())

    def test_verified_false_when_background_entry_differs_from_last_shot(self):
        cache = self.make_cache(probe=False)
        first = cache.try_see({}, self.cold_fn)
        self.assertTrue(first.get("cold"))
        self.wait_entry(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"), timeout=2.0)
        hit = cache.try_see({}, self.cold_fn)
        self.assertTrue(hit.get("cached"))
        self.assertTrue(cache.is_current_frame_verified())
        old_entry = cache._entry
        # 屏幕变化 → watcher 抓拍会先把 latest.matched 置 False，再后台分析新帧。
        # 这个 False 窗口很短（分析 <1ms），5ms 轮询抢不到就会偶发失败；这里用 analyze 门闩
        # 把后台分析停在门口，确定性地观察「已发现画面变化、但新条目尚未装好」的中间态。
        gate = threading.Event()
        entered = threading.Event()
        self.state["gate"] = gate
        self.state["gate_entered"] = entered
        try:
            self.state["frame"] = make_frame(1)
            self.wait_until(lambda: not cache.stats()["latest"].get("matched"), timeout=2.0,
                            msg="watcher 应发现画面变化并把 latest.matched 置 False")
            self.assertTrue(entered.wait(2.0), "后台应已取到新帧并进入分析（被门闩挡住）")
            self.assertFalse(cache.stats()["latest"].get("matched"),
                             "新条目未装好前 latest.matched 必须保持 False")
        finally:
            self.state["gate"] = None
            self.state["gate_entered"] = None
            gate.set()
        self.wait_entry(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"), timeout=2.0)
        self.assertIsNot(cache._entry, old_entry, "后台应已换上新画面条目")
        self.assertFalse(cache.is_current_frame_verified(),
                         "last_shot 还是旧画面，后台换新条目后不能宣称已验证")
        # 再次 see 命中新条目（交付绑定更新）→ 才可信
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cached"))
        self.assertEqual(res["texts"][0]["text"], "tag-1")
        self.assertTrue(cache.is_current_frame_verified())

    def test_uncacheable_see_preserves_existing_entry(self):
        cache = self.make_cache(probe=False)
        first = cache.try_see({}, self.cold_fn)
        self.assertTrue(first.get("cold"))
        self.wait_entry(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"), timeout=2.0)
        hit = cache.try_see({}, self.cold_fn)
        self.assertTrue(hit.get("cached"))
        entry_before = cache._entry
        self.assertTrue(cache.is_current_frame_verified())
        # 带 anchors 的 see：必须走冷路径，但不能把已有缓存条目/心跳作废
        res = cache.try_see({"anchors": [{"id": "a1", "x": 0, "y": 0, "w": 5, "h": 5}]},
                            self.cold_fn)
        self.assertTrue(res.get("cold"))
        with cache._lock:
            self.assertIs(cache._entry, entry_before, "anchors 冷路径不应清掉缓存条目")
        self.wait_until(lambda: cache.is_current_frame_verified(), timeout=2.0,
                        msg="anchors 调用后既有条目的心跳应继续有效")
        # 再回到普通参数：直接命中（不需要重新冷算）
        calls_before = len(self.cold_calls)
        again = cache.try_see({}, self.cold_fn)
        self.assertTrue(again.get("cached"))
        self.assertEqual(len(self.cold_calls), calls_before)

    def test_begin_main_pauses_watcher_until_end_main(self):
        cache = self.make_cache(probe=False)
        first = cache.try_see({}, self.cold_fn)
        self.assertTrue(first.get("cold"))
        self.wait_entry(cache)
        self.wait_until(lambda: cache.stats()["latest"].get("matched"), timeout=2.0)
        cache.begin_main()
        time.sleep(0.05)  # 让在途一拍结束
        calls = len(self.grab_calls)
        time.sleep(0.08)
        self.assertEqual(len(self.grab_calls), calls, "begin_main 期间 watcher 不应抓帧")
        cache.end_main()
        self.wait_until(lambda: len(self.grab_calls) > calls, timeout=2.0,
                        msg="end_main 后 watcher 应恢复抓帧")

    def test_watcher_skips_uncacheable_profiles(self):
        cache = self.make_cache(probe=False)
        for args in ({"settle_ms": 50},
                     {"anchors": [{"id": "a1", "x": 0, "y": 0, "w": 5, "h": 5}]}):
            self.grab_calls.clear()
            res = cache.try_see(args, self.cold_fn)
            self.assertTrue(res.get("cold"))
            time.sleep(0.15)
            self.assertEqual(len(self.grab_calls), 0,
                             "不可缓存参数不应触发后台抓帧: %r" % (args,))
            self.assertEqual(len(self.analyze_calls), 0)
            self.assertFalse(cache.stats()["has_entry"])
        # 切回可缓存参数 → 后台恢复待命并能生成条目
        self.grab_calls.clear()
        cache.try_see({"target": "screen"}, self.cold_fn)
        self.wait_entry(cache)
        self.assertGreater(len(self.grab_calls), 0)

    def test_reuse_shot_keeps_same_shot_when_files_intact(self):
        cache = self.make_cache(reuse_shot=True)
        self.warm(cache)
        a = cache.try_see({}, self.cold_fn)
        self.assertTrue(a.get("cached"))
        self.assertFalse(a["timings"]["cache_reuse_shot"])
        shot_a = a["shot"]
        disp = Path(a["image"]["path"])
        self.assertTrue(disp.is_file())
        b = cache.try_see({}, self.cold_fn)
        self.assertTrue(b.get("cached"))
        self.assertEqual(b["shot"], shot_a)
        self.assertTrue(b["timings"]["cache_reuse_shot"])
        self.assertEqual(b["image"]["path"], a["image"]["path"])
        self.assertEqual(len(self.cold_calls), 1)
        # 文件被外部删除 → 不复用，重新分配新 shot 并物化
        disp.unlink()
        raw = self.ctx.home / "shots" / "raw" / ("shot-%d.png" % shot_a)
        if raw.exists():
            raw.unlink()
        c = cache.try_see({}, self.cold_fn)
        self.assertTrue(c.get("cached"))
        self.assertNotEqual(c["shot"], shot_a)
        self.assertTrue(Path(c["image"]["path"]).is_file())
        self.assertFalse(c["timings"]["cache_reuse_shot"])

    def test_raw_bytes_fast_path_short_circuits_pixel_diff(self):
        frame = make_frame(0)
        frame.raw_bytes = b"\x00\x01" * (W * H * 2)
        self.state["frame"] = frame
        cache = self.make_cache()
        self.warm(cache)

        def boom(_a, _b):
            raise AssertionError("raw_bytes 相同时不应再走 PIL 逐像素比较")

        cache.frame_equal_fn = boom
        cache._custom_equal = True
        same = make_frame(1)
        same.raw_bytes = bytes(frame.raw_bytes)
        self.state["frame"] = same
        res = cache.try_see({}, self.cold_fn)
        self.assertTrue(res.get("cached"), "raw_bytes 一致应直接命中")
        # raw_bytes 不同 + 自定义比较不认 → 走冷路径
        diff = make_frame(1)
        diff.raw_bytes = b"\x02" * len(frame.raw_bytes)
        self.state["frame"] = diff
        cache.frame_equal_fn = lambda _a, _b: False
        res2 = cache.try_see({}, self.cold_fn)
        self.assertTrue(res2.get("cold"))

    def test_start_cleans_stale_cache_dirs(self):
        stale = self.ctx.home / "cache" / "hot" / "e1-s1-deadbeef"
        stale.mkdir(parents=True)
        (stale / "raw.png").write_bytes(b"x")
        cache = self.make_cache()
        self.assertFalse(stale.exists(), "启动时应清掉上次异常退出遗留的缓存目录")
        self.assertTrue(cache.enabled)

    def test_cold_reason_rejects_invalid_region_and_window(self):
        base = {"anchors_present": False, "settle_ms": 0, "target": "window",
                "max_width": 1280, "window": None, "region": None}
        self.assertEqual(hotcache.cold_reason(base), "invalid_window")
        base["window"] = {"title_contains": "x"}
        self.assertIsNone(hotcache.cold_reason(base))
        self.assertEqual(
            hotcache.cold_reason(dict(base, region={"x": 0, "y": 0, "w": 0, "h": 10})),
            "invalid_region")
        self.assertIsNone(
            hotcache.cold_reason(dict(base, region={"x": 0, "y": 0, "w": 10, "h": 10})))


class VerifiedHelpersTest(unittest.TestCase):
    def test_actions_and_probe_helpers_use_hot_method(self):
        import actions
        import probe

        class Hot:
            def __init__(self, value):
                self.value = value

            def is_current_frame_verified(self):
                return self.value

        class Boom:
            def is_current_frame_verified(self):
                raise RuntimeError("x")

        self.assertTrue(actions._hot_frame_verified(SimpleNamespace(hot=Hot(True))))
        self.assertFalse(actions._hot_frame_verified(SimpleNamespace(hot=Hot(False))))
        self.assertTrue(probe._hot_frame_verified(SimpleNamespace(hot=Hot(True))))
        self.assertFalse(probe._hot_frame_verified(SimpleNamespace(hot=Hot(False))))
        self.assertFalse(actions._hot_frame_verified(SimpleNamespace(hot=object())))
        self.assertFalse(probe._hot_frame_verified(SimpleNamespace(hot=Boom())))
        self.assertFalse(actions._hot_frame_verified(SimpleNamespace(hot=None)))


if __name__ == "__main__":
    unittest.main()
