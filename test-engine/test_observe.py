"""dsh-lens · 观测层测试（wait / vis / probe / memory）。

约束：不启动 GUI、不发真实键鼠、不联网、不装包。
依赖模块（capture / ocr_client / win32 / find / cv）用假模块注入，不碰真实桌面；
``file`` / ``dir`` / ``time`` / ``memory`` 用真实临时目录与真实时钟。
运行：

    <DSH runtime python> -m unittest discover -s test-engine -p "test_observe.py"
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
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from PIL import Image

ENGINE_DIR = Path(__file__).resolve().parent.parent / "engine"
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import memory  # noqa: E402
import probe  # noqa: E402
import vis  # noqa: E402
import wait  # noqa: E402


# ---------------------------------------------------------------- 工具

def new_home(case):
    path = Path(tempfile.mkdtemp(prefix="cu-lens-observe-"))
    case.addCleanup(shutil.rmtree, str(path), True)
    return path


def solid(size, color):
    return Image.new("RGB", size, color)


def png_bytes(image):
    import io

    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def write_png(path, image):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(str(path), format="PNG")
    return path


class FakeOCR:
    """假 OCR 客户端：按 PROTOCOL 返回 {ok, lines, engine_lang, ms}。"""

    engine_lang = "zh-Hans-CN"
    available = True

    def __init__(self, lines=None, error=None):
        self.lines = list(lines or [])
        self.error = error
        self.calls = []

    def recognize(self, png_path, lang=None):
        self.calls.append({"path": str(png_path), "lang": lang})
        if self.error:
            raise RuntimeError(self.error)
        return {
            "ok": True,
            "lines": [dict(line) for line in self.lines],
            "engine_lang": self.engine_lang,
            "ms": 1,
        }


class FakeFind:
    @staticmethod
    def search(lines, query, near=None, limit=10):
        def norm(value):
            return "".join(str(value).lower().split())

        q = norm(query)
        hits = []
        for line in lines or []:
            if q and q in norm(line.get("text", "")):
                item = dict(line)
                item["score"] = 1.0
                hits.append(item)
        return hits[:limit]


class FakeCapture:
    """按帧序列返回图像；region 忽略（测试只关心像素/快照内容）。"""

    def __init__(self, frames=None, image=None, rect=None, error=None):
        self.frames = list(frames) if frames is not None else None
        self.image = image
        self.rect = dict(rect or {"x": 10, "y": 20, "w": 64, "h": 64})
        self.error = error
        self.calls = []
        self._index = 0

    def grab(self, target="foreground", window=None, region=None, include_chrome=False, screen_info=None):
        self.calls.append(
            {"target": target, "window": window, "region": region,
             "include_chrome": include_chrome}
        )
        if self.error:
            raise RuntimeError(self.error)
        if self.frames is not None:
            image = self.frames[min(self._index, len(self.frames) - 1)]
            self._index += 1
        else:
            image = self.image
        width, height = image.size
        return SimpleNamespace(
            image=image,
            screen_rect=dict(self.rect, w=width, h=height),
            window=None,
            screen=None,
        )


class FakeCV:
    @staticmethod
    def propose(image, max_controls=24):
        return [{"x": 10, "y": 5, "w": 20, "h": 10, "border": 0.9, "fill": 0.5}]


class FakeWin32Screen:
    @staticmethod
    def screen_info():
        return {
            "width": 1920,
            "height": 1080,
            "dpi": 96,
            "monitors": [{"index": 0, "x": 0, "y": 0, "width": 1920, "height": 1080, "primary": True}],
        }


class FakeWin32Windows:
    @staticmethod
    def list_windows(visible_only=True):
        return [
            {"hwnd": 1, "title": "Alpha 窗口", "class_name": "A", "pid": 10,
             "process_name": "alpha.exe", "rect": {"x": 0, "y": 0, "w": 100, "h": 50},
             "visible": True, "minimized": False, "foreground": True},
            {"hwnd": 2, "title": "Beta", "class": "B", "pid": 11,
             "process": "beta.exe", "rect": {"x": 5, "y": 6, "w": 70, "h": 40},
             "visible": False, "minimized": True, "foreground": False},
        ]


class FakeWin32Find:
    def __init__(self, info):
        self.info = info
        self.calls = []

    def find_window(self, title_contains=None, hwnd=None, pid=None, foreground=False):
        self.calls.append({"title_contains": title_contains})
        return self.info


class FakeWin32Processes:
    @staticmethod
    def list_processes():
        return [
            {"pid": 10, "name": "beta.exe", "path": "C:/b.exe"},
            {"pid": 2, "name": "alpha.exe", "path": None},
            {"pid": 3, "name": "gamma.exe", "path": "C:/g.exe"},
        ]


class FakeInput:
    available = True
    note = ""


class FakeCaptureError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class FakeCaptureRaises:
    def __init__(self, error):
        self.error = error

    def grab(self, *args, **kwargs):
        raise self.error


# ================================================================ vis

class VisSnapshotDiffTest(unittest.TestCase):
    def test_snapshot_downscales_to_480(self):
        snap = vis.capture_snapshot(solid((1000, 400), (10, 20, 30)))
        self.assertEqual(snap["width"], 480)
        self.assertEqual(snap["height"], 192)
        self.assertEqual(snap["src"], {"width": 1000, "height": 400})
        self.assertEqual(snap["image"].shape, (192, 480))

    def test_snapshot_never_upscales(self):
        snap = vis.capture_snapshot(solid((100, 50), (0, 0, 0)))
        self.assertEqual((snap["width"], snap["height"]), (100, 50))

    def test_snapshot_is_grayscale(self):
        snap = vis.capture_snapshot(solid((20, 20), (200, 50, 20)))
        self.assertEqual(snap["image"].ndim, 2)
        # 灰度转换后不是纯红
        self.assertLess(int(snap["image"][0, 0]), 200)

    def test_snapshot_region_crop(self):
        image = solid((800, 600), (0, 0, 0))
        image.paste((255, 255, 255), (100, 50, 200, 150))
        snap = vis.capture_snapshot(image, {"x": 100, "y": 50, "w": 200, "h": 100})
        self.assertEqual(snap["region"], {"x": 100, "y": 50, "w": 200, "h": 100})
        self.assertEqual((snap["width"], snap["height"]), (200, 100))
        self.assertGreater(int(snap["image"][10, 10]), 200)

    def test_diff_identical_is_false(self):
        image = solid((480, 270), (30, 30, 30))
        result = vis.diff(image, image.copy())
        self.assertIs(result["changed"], False)
        self.assertEqual(result["ratio"], 0.0)
        self.assertEqual(result["regions"], [])
        self.assertIsNone(result["reason"])

    def test_diff_half_changed_is_true_with_regions(self):
        a = solid((480, 270), (0, 0, 0))
        b = a.copy()
        b.paste((255, 255, 255), (0, 0, 240, 270))
        result = vis.diff(a, b)
        self.assertIs(result["changed"], True)
        self.assertGreater(result["ratio"], 0.35)
        self.assertLess(result["ratio"], 0.65)
        self.assertGreater(len(result["regions"]), 0)
        for region in result["regions"]:
            self.assertLessEqual(region["x"] + region["w"], 480)
            self.assertLessEqual(region["y"] + region["h"], 270)

    def test_diff_single_pixel_noise_is_false(self):
        a = solid((480, 270), (255, 255, 255))
        b = a.copy()
        b.putpixel((240, 135), (0, 0, 0))
        result = vis.diff(a, b)
        self.assertIs(result["changed"], False, result)
        self.assertEqual(result["ratio"], 0.0)
        self.assertFalse(result["line_changed"])

    def test_diff_thin_status_line_is_true(self):
        """1px 高、但横向够长的变化（状态栏/提示条）要能判出来。

        这正是真机提交后 changed=false 的场景：格均值被平均掉，但行投影能抓到。
        用 delta=30 的浅色线，确保不是靠格均值过的。
        """
        a = solid((480, 270), (255, 255, 255))
        b = a.copy()
        b.paste((225, 225, 225), (200, 252, 400, 253))
        result = vis.diff(a, b)
        self.assertIs(result["changed"], True, result)
        self.assertEqual(result["ratio"], 0.0, result)
        self.assertTrue(result["line_changed"], result)
        self.assertGreaterEqual(result["strong_pixels"], 200, result)

    def test_diff_short_thin_line_is_still_false(self):
        """横向只有 10px 的浅色线：不达到 5% 宽度阈值，仍判无变化。"""
        a = solid((480, 270), (255, 255, 255))
        b = a.copy()
        b.paste((225, 225, 225), (200, 252, 210, 253))
        result = vis.diff(a, b)
        self.assertIs(result["changed"], False, result)
        self.assertFalse(result["line_changed"], result)

    def test_diff_uncomparable_is_none(self):
        image = solid((50, 50), (0, 0, 0))
        self.assertIsNone(vis.diff(None, image)["changed"])
        self.assertIsNone(vis.diff(image, object())["changed"])
        self.assertIsNone(vis.diff(image, "/definitely/not/here.png")["changed"])

    def test_diff_size_mismatch_still_comparable(self):
        a = solid((200, 100), (10, 10, 10))
        b = solid((300, 150), (10, 10, 10))
        result = vis.diff(a, b)
        self.assertIs(result["changed"], False)

    def test_diff_region_restricts_scope(self):
        a = solid((480, 270), (0, 0, 0))
        b = a.copy()
        b.paste((255, 255, 255), (0, 0, 240, 270))
        right = vis.diff(a, b, region={"x": 240, "y": 0, "w": 240, "h": 270})
        left = vis.diff(a, b, region={"x": 0, "y": 0, "w": 240, "h": 270})
        self.assertIs(right["changed"], False)
        self.assertIs(left["changed"], True)

    def test_diff_accepts_file_paths(self):
        home = new_home(self)
        a = write_png(home / "a.png", solid((80, 60), (0, 0, 0)))
        b = write_png(home / "b.png", solid((80, 60), (255, 255, 255)))
        result = vis.diff(str(a), str(b))
        self.assertIs(result["changed"], True)
        self.assertEqual(a.read_bytes()[:8], b"\x89PNG\r\n\x1a\n")

    def test_diff_region_uses_source_coordinates_after_downscale(self):
        a = solid((960, 540), (0, 0, 0))
        b = a.copy()
        b.paste((255, 255, 255), (480, 0, 960, 540))
        left = vis.diff(a, b, region={"x": 0, "y": 0, "w": 480, "h": 540})
        right = vis.diff(a, b, region={"x": 480, "y": 0, "w": 480, "h": 540})
        self.assertIs(left["changed"], False, left)
        self.assertIs(right["changed"], True, right)
        self.assertIs(vis.diff(a, b)["changed"], True)

    def test_diff_region_relative_to_cropped_snapshot(self):
        a = solid((800, 600), (0, 0, 0))
        b = a.copy()
        b.paste((255, 255, 255), (150, 100, 250, 200))
        crop = {"x": 100, "y": 50, "w": 300, "h": 300}
        sa, sb = vis.capture_snapshot(a, crop), vis.capture_snapshot(b, crop)
        inside = vis.diff(sa, sb, region={"x": 120, "y": 80, "w": 40, "h": 40})
        self.assertIs(inside["changed"], True, inside)
        outside = vis.diff(sa, sb, region={"x": 0, "y": 0, "w": 50, "h": 50})
        self.assertIsNone(outside["changed"])
        self.assertIn("没有交集", outside["reason"])

    def test_diff_regions_offset_for_cropped_snapshot(self):
        a = solid((800, 600), (0, 0, 0))
        b = a.copy()
        b.paste((255, 255, 255), (100, 50, 200, 150))
        region = {"x": 100, "y": 50, "w": 200, "h": 100}
        result = vis.diff(vis.capture_snapshot(a, region), vis.capture_snapshot(b, region))
        self.assertIs(result["changed"], True)
        self.assertGreater(len(result["regions"]), 0)
        for rect in result["regions"]:
            self.assertGreaterEqual(rect["x"], 100)
            self.assertGreaterEqual(rect["y"], 50)


class VisStateTest(unittest.TestCase):
    def setUp(self):
        self.home = new_home(self)
        self._env = mock.patch.dict(os.environ, {}, clear=False)
        self._env.start()
        os.environ.pop("CU_LENS_VIS", None)

    def tearDown(self):
        self._env.stop()

    def test_default_on(self):
        state = vis.VisState(self.home)
        resolved = state.resolve()
        self.assertTrue(resolved["enabled"])
        self.assertEqual(resolved["source"], "default")
        self.assertTrue(state.enabled())

    def test_env_overrides_everything(self):
        state = vis.VisState(self.home)
        state.set("on", scope="session", session="s1")
        os.environ["CU_LENS_VIS"] = "off"
        resolved = state.resolve("s1")
        self.assertFalse(resolved["enabled"])
        self.assertEqual(resolved["source"], "env")
        self.assertFalse(state.enabled("s1"))

    def test_session_scope(self):
        state = vis.VisState(self.home)
        payload = state.set("off", scope="session", session="s1")
        self.assertFalse(payload["enabled"])
        self.assertEqual(payload["source"], "session")
        self.assertFalse(state.enabled("s1"))
        # 其它 session 不受影响
        self.assertTrue(state.enabled("s2"))

    def test_global_scope_persists_to_vis_json(self):
        state = vis.VisState(self.home)
        payload = state.set("off", scope="all", session="s1")
        self.assertFalse(payload["enabled"])
        self.assertEqual(payload["source"], "global")
        self.assertEqual(payload["scope"], "global")
        data = json.loads((self.home / "vis.json").read_text(encoding="utf-8"))
        self.assertIs(data["enabled"], False)
        self.assertIn("updated", data)
        # 新进程（新对象）也能读回来
        self.assertFalse(vis.VisState(self.home).enabled("s2"))

    def test_invalid_actions_and_scope(self):
        state = vis.VisState(self.home)
        with self.assertRaises(ValueError):
            state.set("maybe", scope="session", session="s1")
        with self.assertRaises(ValueError):
            state.set("on", scope="session", session=None)
        with self.assertRaises(ValueError):
            state.set("on", scope="weird", session="s1")

    def test_run_status_and_session_scoped_on(self):
        home = new_home(self)
        ctx = SimpleNamespace(home=home, session="s1", config={"visDefault": True})
        status = vis.run(ctx, {"action": "status", "session": "s1"})
        self.assertTrue(status["enabled"])
        self.assertEqual(status["source"], "default")
        payload = vis.run(ctx, {"action": "on", "scope": "session", "session": "s1"})
        self.assertTrue(payload["enabled"])
        self.assertEqual(payload["source"], "session")
        self.assertIs(ctx.vis, ctx.vis)  # run 把 VisState 挂到 ctx 上
        payload2 = vis.run(ctx, {"action": "on", "scope": "all", "session": "s1"})
        self.assertEqual(payload2["scope"], "global")
        self.assertTrue((home / "vis.json").exists())
        # 不传 session 时使用 run 绑定过的 active_session
        self.assertEqual(ctx.vis.resolve("s1")["source"], "session")
        vis.run(ctx, {"action": "off", "session": "s1"})
        self.assertFalse(ctx.vis.enabled())
        self.assertEqual(ctx.vis.resolve()["source"], "session")


# ================================================================ memory

class MemoryStoreTest(unittest.TestCase):
    def setUp(self):
        self.home = new_home(self)
        self.store = memory.MemoryStore(self.home)

    def _lines(self):
        if not self.store.path.exists():
            return []
        return [line for line in self.store.path.read_text(encoding="utf-8").splitlines() if line]

    def test_remember_payload_and_file_format(self):
        payload = self.store.remember("全局：先看再点", scope="global", tags=["ui", " ui ", "安全"])
        self.assertTrue(payload["id"].startswith("m_"))
        self.assertTrue(payload["created"].endswith("Z"))
        self.assertEqual(payload["scope"], "global")
        self.assertEqual(payload["uses"], 0)
        raw = self.store.path.read_bytes()
        self.assertNotEqual(raw[:3], b"\xef\xbb\xbf")  # 无 BOM
        self.assertEqual(len(self._lines()), 1)
        entry = json.loads(self._lines()[0])
        self.assertEqual(entry["text"], "全局：先看再点")
        self.assertEqual(entry["tags"], ["ui", "安全"])
        # v2 schema：状态字段不落盘，但 kind/时间/置信等必须写全
        self.assertEqual(entry["v"], 2)
        self.assertEqual(entry["kind"], "note")
        self.assertTrue(
            {
                "id", "scope", "kind", "text", "tags", "created", "updated",
                "last_confirmed", "ttl_days", "confidence", "source",
                "observed", "uses",
            }
            <= set(entry)
        )
        self.assertNotIn("status", entry)

    def test_remember_validation(self):
        with self.assertRaises(ValueError):
            self.store.remember("   ", scope="global")
        with self.assertRaises(ValueError):
            self.store.remember("ok", scope="evil")
        with self.assertRaises(ValueError):
            self.store.remember("ok", scope="global", tags=[1, 2])

    def test_recall_substring_and_limit(self):
        self.store.remember("提交成功后关闭对话框", scope="desktop")
        self.store.remember("课程选择页", scope="app-msedge")
        self.store.remember("提交按钮在右下角", scope="global")
        result = self.store.recall("提交", limit=10)
        self.assertEqual(result["count"], 2)
        self.assertEqual(result["total"], 3)
        self.assertTrue(all("提交" in e["text"] for e in result["entries"]))
        limited = self.store.recall("提交", limit=1)
        self.assertEqual(limited["count"], 1)

    def test_recall_tokenized_scoring(self):
        self.store.remember("Course select page for exam", scope="app-msedge")
        self.store.remember("select something course later", scope="app-msedge")
        result = self.store.recall("course select")
        self.assertEqual(result["count"], 2)
        self.assertEqual(result["entries"][0]["text"], "Course select page for exam")
        self.assertGreater(result["entries"][0]["score"], result["entries"][1]["score"])

    def test_recall_scope_filter(self):
        self.store.remember("g", scope="global")
        self.store.remember("a", scope="app-msedge")
        self.store.remember("d", scope="desktop")
        result = self.store.recall(scope="app-msedge")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["total"], 1)
        self.assertEqual(result["entries"][0]["scope"], "app-msedge")

    def test_recall_empty_query_and_useful_increment(self):
        first = self.store.remember("alpha", scope="global")
        self.store.remember("beta", scope="global")
        result = self.store.recall("")
        self.assertEqual(result["count"], 2)
        self.store.recall("alpha", useful=True)
        reread = memory.MemoryStore(self.home).recall("alpha")
        self.assertEqual(reread["entries"][0]["id"], first["id"])
        self.assertEqual(reread["entries"][0]["uses"], 1)

    def test_forget(self):
        entry = self.store.remember("forget me", scope="global")
        self.assertTrue(self.store.forget(entry["id"])["deleted"])
        self.assertFalse(self.store.forget(entry["id"])["deleted"])
        self.assertEqual(memory.MemoryStore(self.home).count(), 0)
        with self.assertRaises(ValueError):
            self.store.forget("")

    def test_corrupt_lines_skipped(self):
        self.store.remember("valid", scope="global")
        with open(self.store.path, "a", encoding="utf-8") as fh:
            fh.write("this is not json\n")
            fh.write(json.dumps({"id": "m_x", "text": "", "scope": "global"}) + "\n")
            fh.write(json.dumps({"id": "m_y", "text": "bad scope", "scope": "evil"}) + "\n")
            fh.write(json.dumps({"text": "no id", "scope": "global"}) + "\n")
            fh.write("\n")
        fresh = memory.MemoryStore(self.home)
        listing = fresh.list()
        self.assertEqual(listing["total"], 1)
        self.assertGreaterEqual(fresh.bad_lines, 4)
        self.assertEqual(fresh.recall("valid")["count"], 1)

    def test_duplicate_id_last_wins(self):
        entry = self.store.remember("first", scope="global")
        duplicate = dict(entry, text="second")
        with open(self.store.path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(duplicate, ensure_ascii=False) + "\n")
        fresh = memory.MemoryStore(self.home)
        self.assertEqual(fresh.count(), 1)
        self.assertEqual(fresh.recall("second")["entries"][0]["text"], "second")

    def test_list_scopes(self):
        self.store.remember("g", scope="global")
        self.store.remember("a1", scope="app-msedge")
        self.store.remember("a2", scope="app-msedge")
        data = self.store.list()
        self.assertEqual(data["total"], 3)
        self.assertEqual(
            data["scopes"],
            [{"scope": "app-msedge", "count": 2}, {"scope": "global", "count": 1}],
        )

    def test_core_card_is_v2_card_and_truncated(self):
        long_text = "很长的记忆" * 80
        # §13.3：卡片只收 source=user / 已确认 / 已用过的 active 条目
        first = self.store.remember("用户偏好中文界面", kind="preference", source="user")
        self.store.remember(long_text, kind="pitfall", source="user")
        for idx in range(5):
            self.store.remember("填充 %d" % idx, kind="note")
        card = self.store.core_card()
        self.assertLessEqual(len(card["text"]), 700)
        self.assertEqual(card["max_chars"], 700)
        self.assertGreaterEqual(card["counts"]["total"], 7)
        ids = {entry["id"] for entry in card["entries"]}
        self.assertIn(first["id"], ids)
        self.assertIn("[偏好·用户]", card["text"])
        self.assertIn("共 7 条", card["text"])
        long_entry = next(e for e in card["entries"] if e["text"].startswith("很长的记忆"))
        self.assertLessEqual(len(long_entry["text"]), 90)
        self.assertTrue(long_entry["text"].endswith("…"))
        self.assertIsInstance(card["text"], str)

    def test_concurrent_writes_are_serialized(self):
        def remember(index):
            return self.store.remember("并发 %d" % index, scope="global")

        with ThreadPoolExecutor(max_workers=8) as pool:
            payloads = list(pool.map(remember, range(40)))
        self.assertEqual(len({p["id"] for p in payloads}), 40)
        fresh = memory.MemoryStore(self.home)
        self.assertEqual(fresh.count(), 40)
        self.assertEqual(len(self._lines()), 40)
        for line in self._lines():
            json.loads(line)  # 每行都是合法 JSON

    def test_unicode_roundtrip(self):
        text = "首选项 → 提交成功 ✅ 全角ＡＢＣ"
        self.store.remember(text, scope="desktop", tags=["中文"])
        self.assertEqual(memory.MemoryStore(self.home).recall("提交成功")["entries"][0]["text"], text)

    def test_run_actions(self):
        ctx = SimpleNamespace(home=self.home)
        remembered = memory.run(ctx, {"action": "remember", "text": "run 测试", "scope": "global"})
        self.assertTrue(remembered["id"].startswith("m_"))
        recalled = memory.run(ctx, {"action": "recall", "query": "run"})
        self.assertEqual(recalled["count"], 1)
        listed = memory.run(ctx, {"action": "list"})
        self.assertEqual(listed["total"], 1)
        forgotten = memory.run(ctx, {"action": "forget", "id": remembered["id"]})
        self.assertTrue(forgotten["deleted"])
        with self.assertRaises(ValueError):
            memory.run(ctx, {"action": "nonsense"})


# ================================================================ wait

class WaitTest(unittest.TestCase):
    def setUp(self):
        self.home = new_home(self)
        self.ctx = SimpleNamespace(home=self.home, session="s1", ocr=FakeOCR(), vis=None)
        self._saved_wait = dict(wait._overrides)
        self._saved_sleep = wait._sleep
        self._saved_now = wait._now
        wait._overrides.clear()

    def tearDown(self):
        wait._overrides.clear()
        wait._overrides.update(self._saved_wait)
        wait._sleep = self._saved_sleep
        wait._now = self._saved_now

    def install(self, name, module):
        wait._overrides[name] = module

    def fast_sleep(self):
        wait._sleep = lambda _seconds: None

    # -- time ---------------------------------------------------------
    def test_time_sleeps_and_matches(self):
        started = time.monotonic()
        result = wait.run(self.ctx, {"condition": "time", "timeout_ms": 40})
        took_ms = (time.monotonic() - started) * 1000
        self.assertTrue(result["ok"])
        self.assertTrue(result["matched"])
        self.assertFalse(result.get("timeout"))
        self.assertEqual(result["polls"], 0)
        self.assertGreaterEqual(took_ms, 30)
        self.assertEqual(result["detail"]["condition"], "time")

    def test_request_cancel_file_stops_time_wait_quickly(self):
        cancel = self.home / "cancel-wait.flag"
        timer = threading.Timer(0.08, lambda: cancel.write_text("cancel", encoding="utf-8"))
        timer.start()
        started = time.monotonic()
        try:
            result = wait.run(self.ctx, {
                "condition": "time", "timeout_ms": 5000,
                "_cancel_file": str(cancel),
            })
        finally:
            timer.cancel()
        elapsed_ms = (time.monotonic() - started) * 1000
        self.assertFalse(result["ok"])
        self.assertTrue(result["cancelled"])
        self.assertFalse(result["matched"])
        self.assertEqual(result["error"]["code"], "cancelled")
        self.assertNotIn("paused", result)
        self.assertNotIn("took_over", result)
        self.assertLess(elapsed_ms, 1000, "取消文件出现后应很快退出，不能等满 5 秒")

    def test_request_cancel_file_checked_before_poll(self):
        cancel = self.home / "cancel-now.flag"
        cancel.write_text("cancel", encoding="utf-8")
        result = wait.run(self.ctx, {
            "condition": "file", "path": str(self.home / "never.txt"),
            "file_state": "appear", "timeout_ms": 5000, "interval_ms": 300,
            "_cancel_file": str(cancel),
        })
        self.assertFalse(result["ok"])
        self.assertTrue(result["cancelled"])
        self.assertEqual(result["error"]["code"], "cancelled")
        self.assertEqual(result["polls"], 0)

    def test_timeout_ms_is_required_and_bounded(self):
        for args in (
            {"condition": "time"},
            {"condition": "time", "timeout_ms": 0},
            {"condition": "time", "timeout_ms": 1_200_001},
            {"condition": "time", "timeout_ms": "abc"},
            {"condition": "time", "timeout_ms": True},
        ):
            with self.assertRaises(wait.WaitArgumentError):
                wait.run(self.ctx, args)

    def test_bad_state_values_raise(self):
        """词表之外的 state 仍是参数错误。"""
        for args in (
            {"condition": "text", "text": "x", "text_state": "vanish"},
            {"condition": "window", "window_title_contains": "x",
             "window_state": "vanish"},
            {"condition": "file", "path": "x.txt", "file_state": "vanish"},
        ):
            with self.assertRaises(wait.WaitArgumentError, msg=args):
                wait.run(self.ctx, dict(args, timeout_ms=10))

    def test_bad_condition_raises(self):
        with self.assertRaises(wait.WaitArgumentError):
            wait.run(self.ctx, {"condition": "nope", "timeout_ms": 10})
        with self.assertRaises(wait.WaitArgumentError):
            wait.run(self.ctx, {"timeout_ms": 10})

    # -- file ---------------------------------------------------------
    def test_file_appear_existing_matches_immediately(self):
        target = self.home / "ready.txt"
        target.write_text("hello", encoding="utf-8")
        result = wait.run(
            self.ctx,
            {"condition": "file", "path": str(target), "file_state": "appear",
             "timeout_ms": 5000, "interval_ms": 200},
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["polls"], 1)
        self.assertTrue(result["detail"]["exists"])
        self.assertEqual(result["detail"]["size"], 5)

    def test_file_disappear_missing_matches(self):
        result = wait.run(
            self.ctx,
            {"condition": "file", "path": str(self.home / "missing.bin"),
             "file_state": "disappear", "timeout_ms": 1000, "interval_ms": 200},
        )
        self.assertTrue(result["ok"])
        self.assertFalse(result["detail"]["exists"])

    def test_file_state_gone_alias_matches_when_missing(self):
        """file_state=gone 与 disappear 等价（词表统一）。"""
        result = wait.run(
            self.ctx,
            {"condition": "file", "path": str(self.home / "missing-gone.bin"),
             "file_state": "gone", "timeout_ms": 1000, "interval_ms": 200},
        )
        self.assertTrue(result["ok"], result)
        self.assertFalse(result["detail"]["exists"])
        self.assertEqual(result["detail"]["file_state"], "disappear")

    def test_file_timeout_returns_ok_false_without_raising(self):
        result = wait.run(
            self.ctx,
            {"condition": "file", "path": str(self.home / "never.txt"),
             "file_state": "appear", "timeout_ms": 250, "interval_ms": 200},
        )
        self.assertFalse(result["ok"])
        self.assertTrue(result["timeout"])
        self.assertEqual(result["error"]["code"], "timeout")
        self.assertGreaterEqual(result["polls"], 2)
        self.assertGreaterEqual(result["elapsed_ms"], 190)

    # -- pixel --------------------------------------------------------
    def test_pixel_matches_color(self):
        capture = FakeCapture(image=solid((1, 1), (255, 0, 0)))
        self.install("capture", capture)
        result = wait.run(
            self.ctx,
            {"condition": "pixel", "x": 5, "y": 6, "color": "#ff0000",
             "tolerance": 2, "timeout_ms": 500},
        )
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["detail"]["rgb"], [255, 0, 0])
        self.assertEqual(result["detail"]["distance"], 0)
        self.assertEqual(capture.calls[0]["target"], "screen")
        self.assertEqual(capture.calls[0]["region"], {"x": 5, "y": 6, "w": 1, "h": 1})

    def test_pixel_wrong_color_times_out(self):
        self.install("capture", FakeCapture(image=solid((1, 1), (0, 0, 255))))
        result = wait.run(
            self.ctx,
            {"condition": "pixel", "x": 0, "y": 0, "color": "#ff0000",
             "timeout_ms": 250, "interval_ms": 200},
        )
        self.assertFalse(result["ok"])
        self.assertTrue(result["timeout"])
        self.assertGreaterEqual(result["polls"], 2)

    def test_pixel_region_uses_average(self):
        image = Image.new("RGB", (2, 2), (255, 0, 0))
        image.putpixel((0, 1), (0, 0, 255))
        image.putpixel((1, 1), (0, 0, 255))
        self.install("capture", FakeCapture(image=image))
        result = wait.run(
            self.ctx,
            {"condition": "pixel", "x": 0, "y": 0, "color": "#800080",
             "tolerance": 2, "region": {"x": 0, "y": 0, "w": 2, "h": 2},
             "timeout_ms": 500},
        )
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["detail"]["average"])

    def test_pixel_requires_valid_args(self):
        with self.assertRaises(wait.WaitArgumentError):
            wait.run(self.ctx, {"condition": "pixel", "timeout_ms": 10})
        with self.assertRaises(wait.WaitArgumentError):
            wait.run(self.ctx, {"condition": "pixel", "x": 1, "y": 1,
                                "color": "red", "timeout_ms": 10})

    # -- text ---------------------------------------------------------
    def test_text_appear_matches_and_cleans_temp(self):
        capture = FakeCapture(image=solid((64, 64), (255, 255, 255)))
        ocr = FakeOCR([{"text": "提交成功", "x": 1, "y": 2, "w": 30, "h": 10, "words": []}])
        self.ctx.ocr = ocr
        self.install("capture", capture)
        self.install("find", FakeFind)
        result = wait.run(
            self.ctx,
            {"condition": "text", "text": "提交成功", "timeout_ms": 500},
        )
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["detail"]["found"])
        self.assertEqual(result["detail"]["matches"][0]["text"], "提交成功")
        self.assertEqual(capture.calls[0]["target"], "foreground")
        self.assertEqual(len(ocr.calls), 1)
        tmp = self.home / "tmp"
        self.assertEqual(list(tmp.glob("*.png")) if tmp.exists() else [], [])

    def test_text_disappear_matches_when_absent(self):
        self.ctx.ocr = FakeOCR([])
        self.install("capture", FakeCapture(image=solid((10, 10), (0, 0, 0))))
        self.install("find", FakeFind)
        result = wait.run(
            self.ctx,
            {"condition": "text", "text": "不存在", "text_state": "disappear",
             "timeout_ms": 500},
        )
        self.assertTrue(result["ok"], result)

    def test_text_ocr_failure_does_not_false_match(self):
        self.ctx.ocr = FakeOCR(error="OCR 崩了")
        self.install("capture", FakeCapture(image=solid((10, 10), (0, 0, 0))))
        self.install("find", FakeFind)
        result = wait.run(
            self.ctx,
            {"condition": "text", "text": "提交成功", "text_state": "disappear",
             "timeout_ms": 250, "interval_ms": 200},
        )
        self.assertFalse(result["ok"], result)
        self.assertTrue(result["timeout"])
        self.assertIn("last_error", result["error"]["detail"])

    def test_text_missing_query_raises(self):
        with self.assertRaises(wait.WaitArgumentError):
            wait.run(self.ctx, {"condition": "text", "timeout_ms": 10})

    def test_text_with_real_find_when_available(self):
        try:
            import find as real_find
        except Exception as exc:
            self.skipTest("find.py 尚不可用: %s" % exc)
        if not hasattr(real_find, "search"):
            self.skipTest("find.py 缺少 search()")
        self.ctx.ocr = FakeOCR(
            [{"text": "提交成功", "x": 1, "y": 2, "w": 30, "h": 10,
              "words": [{"text": "提交", "x": 1, "y": 2, "w": 12, "h": 10}]}]
        )
        self.install("capture", FakeCapture(image=solid((40, 40), (255, 255, 255))))
        wait._overrides.pop("find", None)
        result = wait.run(
            self.ctx,
            {"condition": "text", "text": "提交成功", "timeout_ms": 500},
        )
        self.assertTrue(result["ok"], result)

    # -- window -------------------------------------------------------
    def test_window_appear_matches(self):
        win32 = FakeWin32Find({"hwnd": 42, "title": "下载 - 完成", "process": "msedge"})
        self.install("win32", win32)
        result = wait.run(
            self.ctx,
            {"condition": "window", "window_title_contains": "下载",
             "window_state": "appear", "timeout_ms": 500},
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["detail"]["window"]["hwnd"], 42)
        self.assertEqual(win32.calls[0]["title_contains"], "下载")

    def test_window_disappear_matches_when_missing(self):
        self.install("win32", FakeWin32Find(None))
        result = wait.run(
            self.ctx,
            {"condition": "window", "window_title_contains": "下载",
             "window_state": "disappear", "timeout_ms": 500},
        )
        self.assertTrue(result["ok"])

    def test_window_state_gone_alias_matches_when_missing(self):
        """window_state=gone 与 disappear 等价（词表统一）。"""
        self.install("win32", FakeWin32Find(None))
        result = wait.run(
            self.ctx,
            {"condition": "window", "window_title_contains": "下载",
             "window_state": "gone", "timeout_ms": 500},
        )
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["detail"]["window_state"], "disappear")

    def test_window_timeout(self):
        self.install("win32", FakeWin32Find({"hwnd": 1, "title": "下载"}))
        result = wait.run(
            self.ctx,
            {"condition": "window", "window_title_contains": "下载",
             "window_state": "disappear", "timeout_ms": 250, "interval_ms": 200},
        )
        self.assertFalse(result["ok"])
        self.assertTrue(result["timeout"])

    # -- change / stable ---------------------------------------------
    def test_change_detects_new_frame(self):
        self.fast_sleep()
        black = solid((120, 90), (0, 0, 0))
        white = solid((120, 90), (255, 255, 255))
        self.install("capture", FakeCapture(frames=[black, black, white]))
        result = wait.run(
            self.ctx,
            {"condition": "change", "threshold": 0.01, "timeout_ms": 1000},
        )
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["polls"], 3)
        self.assertGreaterEqual(result["detail"]["ratio"], 0.9)

    def test_change_timeout_without_change(self):
        black = solid((120, 90), (0, 0, 0))
        self.install("capture", FakeCapture(image=black))
        result = wait.run(
            self.ctx,
            {"condition": "change", "threshold": 0.01,
             "timeout_ms": 250, "interval_ms": 200},
        )
        self.assertFalse(result["ok"])
        self.assertTrue(result["timeout"])
        self.assertGreaterEqual(result["polls"], 2)

    def test_stable_matches_after_three_quiet_samples(self):
        self.fast_sleep()
        black = solid((120, 90), (0, 0, 0))
        self.install("capture", FakeCapture(image=black))
        result = wait.run(
            self.ctx,
            {"condition": "stable", "threshold": 0.002, "timeout_ms": 1000},
        )
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["polls"], 4)
        self.assertEqual(result["detail"]["streak"], 3)

    def test_stable_streak_resets_on_change(self):
        self.fast_sleep()
        black = solid((120, 90), (0, 0, 0))
        white = solid((120, 90), (255, 255, 255))
        self.install("capture", FakeCapture(frames=[black, black, white, white, white, white]))
        result = wait.run(
            self.ctx,
            {"condition": "stable", "threshold": 0.002, "timeout_ms": 1000},
        )
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["polls"], 6)
        self.assertEqual(result["detail"]["streak"], 3)

    def test_stable_timeout_when_always_changing(self):
        black = solid((120, 90), (0, 0, 0))
        white = solid((120, 90), (255, 255, 255))
        self.install("capture", FakeCapture(frames=[black, white]))
        result = wait.run(
            self.ctx,
            {"condition": "stable", "threshold": 0.002,
             "timeout_ms": 250, "interval_ms": 200},
        )
        self.assertFalse(result["ok"])
        self.assertTrue(result["timeout"])

    def test_interval_is_clamped(self):
        target = self.home / "x.txt"
        target.write_text("x", encoding="utf-8")
        result = wait.run(
            self.ctx,
            {"condition": "file", "path": str(target), "timeout_ms": 1000,
             "interval_ms": 1},
        )
        self.assertTrue(result["ok"])
        # 不检查具体睡眠时长，只要求夹取后仍可正常命中
        self.assertEqual(result["polls"], 1)


# ================================================================ probe

class ProbeTest(unittest.TestCase):
    def setUp(self):
        self.home = new_home(self)
        self.ctx = SimpleNamespace(
            home=self.home,
            session="s1",
            ocr=FakeOCR(),
            input=FakeInput(),
            memory=None,
            vis=None,
            last_shot=None,
        )
        self._saved = dict(probe._overrides)
        probe._overrides.clear()

    def tearDown(self):
        probe._overrides.clear()
        probe._overrides.update(self._saved)

    def install(self, name, module):
        probe._overrides[name] = module

    def tmp_files(self):
        tmp = self.home / "tmp"
        return sorted(p.name for p in tmp.iterdir()) if tmp.exists() else []

    # -- file ---------------------------------------------------------
    def test_file_info_and_tail(self):
        path = self.home / "note.txt"
        path.write_bytes(b"hello\nworld")
        payload = probe.run(self.ctx, {"kind": "file", "path": str(path), "tail": True})
        self.assertTrue(payload["exists"])
        self.assertFalse(payload["is_dir"])
        self.assertEqual(payload["size"], 11)
        self.assertIsInstance(payload["mtime"], int)
        self.assertEqual(payload["tail"], "hello\nworld")
        self.assertEqual(payload["tail_bytes"], 11)

    def test_file_without_tail_has_none(self):
        path = self.home / "plain.txt"
        path.write_text("abc", encoding="utf-8")
        payload = probe.run(self.ctx, {"kind": "file", "path": str(path)})
        self.assertIsNone(payload["tail"])
        self.assertEqual(payload["tail_bytes"], 0)

    def test_file_tail_is_capped_at_8192_bytes(self):
        path = self.home / "big.txt"
        path.write_text("a" * 10000, encoding="utf-8")
        payload = probe.run(self.ctx, {"kind": "file", "path": str(path), "tail": True})
        self.assertLessEqual(payload["tail_bytes"], 8192)
        self.assertEqual(len(payload["tail"].encode("utf-8")), 8192)

    def test_file_binary_tail_is_not_text(self):
        path = self.home / "blob.bin"
        path.write_bytes(b"\x00\x01\x02hello\x00world")
        payload = probe.run(self.ctx, {"kind": "file", "path": str(path), "tail": True})
        self.assertIsNone(payload["tail"])
        self.assertIn("二进制", payload.get("note", ""))

    def test_file_missing(self):
        payload = probe.run(self.ctx, {"kind": "file", "path": str(self.home / "nope")})
        self.assertFalse(payload["exists"])
        self.assertIsNone(payload["size"])
        self.assertIsNone(payload["tail"])

    def test_file_requires_path(self):
        with self.assertRaises(ValueError):
            probe.run(self.ctx, {"kind": "file"})

    # -- dir ----------------------------------------------------------
    def test_dir_listing(self):
        base = self.home / "data"
        (base / "sub").mkdir(parents=True)
        (base / "a.txt").write_text("12345", encoding="utf-8")
        (base / "b.bin").write_bytes(b"xy")
        payload = probe.run(self.ctx, {"kind": "dir", "path": str(base)})
        self.assertEqual(payload["count"], 3)
        names = [entry["name"] for entry in payload["entries"]]
        self.assertEqual(names[0], "sub")
        self.assertTrue(payload["entries"][0]["is_dir"])
        self.assertTrue(payload["entries"][0]["size"] is None or payload["entries"][0]["size"] >= 0)
        file_entry = next(e for e in payload["entries"] if e["name"] == "a.txt")
        self.assertEqual(file_entry["size"], 5)
        self.assertIsInstance(file_entry["mtime"], int)

    def test_dir_not_found_and_not_a_dir(self):
        with self.assertRaises(probe.ProbeError) as ctx:
            probe.run(self.ctx, {"kind": "dir", "path": str(self.home / "missing")})
        self.assertEqual(ctx.exception.code, "not_found")
        file_path = self.home / "file.txt"
        file_path.write_text("x", encoding="utf-8")
        with self.assertRaises(probe.ProbeError) as ctx2:
            probe.run(self.ctx, {"kind": "dir", "path": str(file_path)})
        self.assertEqual(ctx2.exception.code, "bad_args")

    # -- pixel --------------------------------------------------------
    def _pixel_image(self):
        image = Image.new("RGB", (8, 8), (0, 0, 255))
        image.paste((255, 0, 0), (0, 0, 4, 8))
        path = write_png(self.home / "px.png", image)
        return image, path

    def test_pixel_reads_known_png_color(self):
        _image, path = self._pixel_image()
        red = probe.run(self.ctx, {"kind": "pixel", "image": str(path), "x": 1, "y": 1})
        blue = probe.run(self.ctx, {"kind": "pixel", "image": str(path), "x": 7, "y": 7})
        self.assertEqual(red["color"], "#ff0000")
        self.assertEqual(red["rgb"], [255, 0, 0])
        self.assertEqual(blue["color"], "#0000ff")

    def test_pixel_out_of_range_raises(self):
        _image, path = self._pixel_image()
        with self.assertRaises(ValueError):
            probe.run(self.ctx, {"kind": "pixel", "image": str(path), "x": 8, "y": 0})

    def test_pixel_region_search_scope_takes_single_point(self):
        # R1-15：region 是「搜索范围」，返回值是 (x,y) 单点像素（整区平均用 pixel_region）。
        _image, path = self._pixel_image()
        payload = probe.run(
            self.ctx,
            {"kind": "pixel", "image": str(path), "x": 3, "y": 7,
             "region": {"x": 0, "y": 0, "w": 4, "h": 8}},
        )
        self.assertEqual(payload["color"], "#ff0000")
        self.assertEqual(payload["rgb"], [255, 0, 0])
        self.assertFalse(payload.get("average"))
        right = probe.run(
            self.ctx,
            {"kind": "pixel", "image": str(path), "x": 7, "y": 7,
             "region": {"x": 0, "y": 0, "w": 8, "h": 8}},
        )
        self.assertEqual(right["rgb"], [0, 0, 255])
        with self.assertRaises(ValueError):
            probe.run(
                self.ctx,
                {"kind": "pixel", "image": str(path), "x": 7, "y": 0,
                 "region": {"x": 0, "y": 0, "w": 4, "h": 8}},
            )

    def test_pixel_region_probe(self):
        _image, path = self._pixel_image()
        payload = probe.run(
            self.ctx,
            {"kind": "pixel_region", "image": str(path),
             "region": {"x": 0, "y": 0, "w": 4, "h": 8}},
        )
        self.assertEqual(payload["avg"], "#ff0000")
        self.assertEqual(payload["samples"], 32)
        self.assertEqual(payload["colors"][0]["color"], "#ff0000")
        self.assertAlmostEqual(payload["colors"][0]["ratio"], 1.0)

    # -- ocr / find / controls（不得留临时文件） ----------------------
    def test_ocr_shifts_to_screen_coords_and_leaves_no_temp(self):
        capture = FakeCapture(image=solid((64, 64), (255, 255, 255)),
                              rect={"x": 10, "y": 20, "w": 64, "h": 64})
        ocr = FakeOCR([{"text": "提交成功", "x": 5, "y": 6, "w": 30, "h": 10,
                        "words": [{"text": "提交", "x": 5, "y": 6, "w": 14, "h": 10}]}])
        self.ctx.ocr = ocr
        self.install("capture", capture)
        payload = probe.run(self.ctx, {"kind": "ocr", "target": "foreground"})
        self.assertEqual(payload["lines"][0]["x"], 15)
        self.assertEqual(payload["lines"][0]["y"], 26)
        self.assertEqual(payload["lines"][0]["words"][0]["x"], 15)
        self.assertEqual(payload["engine_lang"], "zh-Hans-CN")
        self.assertEqual(self.tmp_files(), [])

    def test_find_uses_ocr_and_leaves_no_temp(self):
        capture = FakeCapture(image=solid((64, 64), (255, 255, 255)),
                              rect={"x": 10, "y": 20, "w": 64, "h": 64})
        ocr = FakeOCR([{"text": "提交成功", "x": 5, "y": 6, "w": 30, "h": 10}])
        self.ctx.ocr = ocr
        self.install("capture", capture)
        self.install("find", FakeFind)
        payload = probe.run(self.ctx, {"kind": "find", "query": "提交成功"})
        self.assertEqual(payload["count"], 1)
        self.assertEqual(payload["scope"], "ocr")
        self.assertEqual(payload["matches"][0]["x"], 15)
        self.assertEqual(self.tmp_files(), [])

    def test_find_reuses_fresh_last_shot(self):
        capture = FakeCapture(image=solid((10, 10), (0, 0, 0)))
        self.install("capture", capture)
        self.install("find", FakeFind)
        self.ctx.last_shot = {
            "shot": 3,
            "ts": time.time() * 1000.0 - 100,
            "texts": [{"i": 1, "text": "提交成功", "x": 40, "y": 50, "w": 30, "h": 10}],
        }
        payload = probe.run(self.ctx, {"kind": "find", "query": "提交成功"})
        self.assertEqual(payload["scope"], "last_shot")
        self.assertEqual(payload["matches"][0]["x"], 40)
        self.assertEqual(capture.calls, [])

    def test_find_requires_query(self):
        with self.assertRaises(ValueError):
            probe.run(self.ctx, {"kind": "find"})

    def test_controls_no_temp_and_coordinates(self):
        capture = FakeCapture(image=solid((64, 64), (255, 255, 255)),
                              rect={"x": 10, "y": 20, "w": 64, "h": 64})
        self.install("capture", capture)
        self.install("cv", FakeCV)
        payload = probe.run(self.ctx, {"kind": "controls"})
        self.assertEqual(payload["count"], 1)
        ctrl = payload["controls"][0]
        self.assertEqual(ctrl["id"], 1)
        self.assertEqual((ctrl["x"], ctrl["y"]), (20, 25))
        self.assertEqual((ctrl["ix"], ctrl["iy"]), (10, 5))
        self.assertEqual((ctrl["cx"], ctrl["cy"]), (30, 30))
        self.assertEqual(self.tmp_files(), [])

    # -- windows / processes / screen ---------------------------------
    def test_windows_normalized_and_filterable(self):
        self.install("win32", FakeWin32Windows)
        payload = probe.run(self.ctx, {"kind": "windows"})
        self.assertEqual(payload["count"], 2)
        first = payload["windows"][0]
        self.assertEqual(first["class"], "A")
        self.assertEqual(first["process"], "alpha.exe")
        self.assertTrue(first["foreground"])
        filtered = probe.run(self.ctx, {"kind": "windows", "title_contains": "beta"})
        self.assertEqual(filtered["count"], 1)
        self.assertEqual(filtered["windows"][0]["hwnd"], 2)

    def test_screen_uses_win32(self):
        self.install("win32", FakeWin32Screen)
        payload = probe.run(self.ctx, {"kind": "screen"})
        self.assertEqual(payload["width"], 1920)
        self.assertEqual(payload["dpi"], 96)
        self.assertEqual(payload["monitors"][0]["primary"], True)

    def test_processes_sorted(self):
        self.install("win32", FakeWin32Processes)
        payload = probe.run(self.ctx, {"kind": "processes"})
        self.assertEqual(payload["count"], 3)
        self.assertEqual([p["pid"] for p in payload["processes"]], [2, 3, 10])
        self.assertIsNone(payload["processes"][0]["path"])

    # -- clipboard / status -------------------------------------------
    def test_clipboard_read_only_does_not_crash(self):
        payload = probe.run(self.ctx, {"kind": "clipboard"})
        self.assertIsInstance(payload["text"], str)
        self.assertEqual(payload["length"], len(payload["text"]))
        self.assertIsInstance(payload["available"], bool)

    def test_status_reports_engine_state(self):
        self.ctx.memory = memory.MemoryStore(self.home)
        self.ctx.memory.remember("status memory", scope="global")
        self.ctx.vis = vis.VisState(self.home, default=True)
        shots = self.home / "shots"
        shots.mkdir(parents=True)
        (shots / "shot-1.png").write_bytes(png_bytes(solid((2, 2), (0, 0, 0))))
        payload = probe.run(self.ctx, {"kind": "status"})
        self.assertEqual(payload["home"], str(self.home))
        self.assertEqual(payload["session"], "s1")
        self.assertEqual(payload["shots"], 1)
        self.assertEqual(payload["memory"]["total"], 1)
        for key in ("total", "active", "stale", "expired", "retired", "card"):
            self.assertIn(key, payload["memory"])
        self.assertEqual(payload["memory"]["active"], 1)
        self.assertIn("enabled", payload["vis"])
        self.assertIn("available", payload["input"])
        self.assertGreaterEqual(payload["uptime_ms"], 0)

    def test_unknown_kind_raises(self):
        with self.assertRaises(ValueError):
            probe.run(self.ctx, {"kind": "wat"})
        with self.assertRaises(ValueError):
            probe.run(self.ctx, {})

    def test_capture_error_code_propagates(self):
        self.install(
            "capture",
            FakeCaptureRaises(FakeCaptureError("not_found", "没有前台窗口")),
        )
        with self.assertRaises(probe.ProbeError) as ctx:
            probe.run(self.ctx, {"kind": "pixel", "x": 1, "y": 1})
        self.assertEqual(ctx.exception.code, "not_found")

    def test_real_win32_screen_if_available(self):
        if sys.platform != "win32":
            self.skipTest("非 Windows")
        try:
            import win32 as real_win32  # noqa: F401
        except Exception as exc:
            self.skipTest("win32.py 尚不可用: %s" % exc)
        try:
            info = real_win32.screen_info()
        except Exception as exc:
            self.skipTest("screen_info 调用失败（沙箱/无桌面）: %s" % exc)
        self.assertGreater(int(info["width"]), 0)
        self.assertGreater(int(info["height"]), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
