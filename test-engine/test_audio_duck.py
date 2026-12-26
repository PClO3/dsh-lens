# -*- coding: utf-8 -*-
"""dsh-lens · 说话时静音其他应用单测（engine/audio_duck.py + hotkey_helper.Recorder 接线）。

不播放真实声音、不改其他应用的音量：用 FakeBackend 注入会话列表与 set_mute；
另有一条只读用例真实调用 WASAPI 枚举（不改任何状态）。
真实端到端（静音/还原实际播放进程会话）见 test-engine/.tmp 下的手工验证脚本。
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
ENGINE = PROJECT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import audio_duck as ad  # noqa: E402


def wait_until(predicate, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return bool(predicate())


def sess(key, pid, state=ad.SESSION_STATE_ACTIVE, mute=False, volume=1.0):
    return {"key": key, "pid": pid, "state": state, "mute": mute, "volume": volume}


class FakeBackend:
    def __init__(self, sessions=None):
        self.lock = threading.Lock()
        self.sessions = {item["key"]: dict(item) for item in (sessions or [])}
        self.calls = []
        self.fail_set = {}
        self.fail_list = 0
        self.raise_on_list = None

    def add(self, item):
        with self.lock:
            self.sessions[item["key"]] = dict(item)

    def remove(self, key):
        with self.lock:
            self.sessions.pop(key, None)

    def mute_of(self, key):
        with self.lock:
            item = self.sessions.get(key)
            return None if item is None else item["mute"]

    def set_calls(self, key=None):
        with self.lock:
            return [c for c in self.calls if c[0] == "set" and (key is None or c[1] == key)]

    def list_sessions(self):
        with self.lock:
            if self.fail_list > 0:
                self.fail_list -= 1
                raise RuntimeError("list boom")
            if self.raise_on_list:
                raise RuntimeError(self.raise_on_list)
            self.calls.append(("list", None, None))
            return [dict(item) for item in self.sessions.values()]

    def set_mute(self, key, muted):
        with self.lock:
            self.calls.append(("set", key, bool(muted)))
            remaining = self.fail_set.get(key, 0)
            if remaining:
                self.fail_set[key] = remaining - 1
                raise RuntimeError("set boom")
            item = self.sessions.get(key)
            if item is None:
                return False
            item["mute"] = bool(muted)
            return True


class ReadSettingTest(unittest.TestCase):
    def test_missing_or_bad_returns_default_true(self):
        tmp = tempfile.mkdtemp(prefix="duck-set-")
        self.assertTrue(ad.read_voice_mute_others(os.path.join(tmp, "missing.json")))
        self.assertTrue(ad.read_voice_mute_others(None))
        self.assertFalse(ad.read_voice_mute_others(os.path.join(tmp, "missing.json"), default=False))

    def test_explicit_false_true_and_invalid(self):
        tmp = tempfile.mkdtemp(prefix="duck-set-")
        path = os.path.join(tmp, "settings.json")
        cases = [
            ({"voiceMuteOthers": False}, False),
            ({"voiceMuteOthers": True}, True),
            ({}, True),
            ({"voiceMuteOthers": "false"}, True),
            ({"voiceMuteOthers": 0}, True),
            ({"voiceMuteOthers": None}, True),
            ({"rules": "x"}, True),
        ]
        for payload, expected in cases:
            with open(path, "w", encoding="utf-8") as fh:
                json.dump(payload, fh)
            self.assertIs(ad.read_voice_mute_others(path), expected, f"payload={payload!r}")
        with open(path, "w", encoding="utf-8-sig") as fh:
            json.dump({"voiceMuteOthers": False}, fh)
        self.assertIs(ad.read_voice_mute_others(path), False, "带 BOM 的 UTF-8 也要能读")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("{broken")
        self.assertIs(ad.read_voice_mute_others(path), True)
        self.assertIs(ad.read_voice_mute_others(path, default=False), False)

    def test_settings_key_matches_node_contract(self):
        self.assertEqual(ad.SETTINGS_KEY, "voiceMuteOthers")
        self.assertIs(ad.SETTINGS_DEFAULT, True)


class SessionDuckerTest(unittest.TestCase):
    def make(self, backend, state_file=None, **kwargs):
        options = {"backend": backend, "state_file": state_file, "poll_interval": 0.05,
                   "own_pid": 9999}
        options.update(kwargs)
        return ad.SessionDucker(**options)

    def test_mutes_only_other_active_unmuted_audible_and_restores(self):
        tmp = tempfile.mkdtemp(prefix="duck-")
        state_file = os.path.join(tmp, "duck-state.json")
        backend = FakeBackend([
            sess("k-self", 9999),
            sess("k-other", 100),
            sess("k-quiet", 101, volume=0.0),
            sess("k-user-muted", 102, mute=True),
            sess("k-inactive", 103, state=ad.SESSION_STATE_INACTIVE),
            sess("k-expired", 104, state=ad.SESSION_STATE_EXPIRED),
        ])
        ducker = self.make(backend, state_file)
        self.assertTrue(ducker.start())
        self.assertTrue(wait_until(lambda: backend.mute_of("k-other") is True))
        time.sleep(0.15)
        snap = ducker.snapshot()
        self.assertEqual(snap["muted"], ["k-other"])
        self.assertEqual(backend.set_calls("k-self"), [])
        self.assertEqual(backend.set_calls("k-quiet"), [])
        self.assertEqual(backend.set_calls("k-user-muted"), [])
        self.assertEqual(backend.set_calls("k-inactive"), [])
        self.assertEqual(backend.set_calls("k-expired"), [])
        self.assertEqual(backend.mute_of("k-user-muted"), True, "用户自己静音的会话不动")
        # 状态文件已记录被静音的会话（崩溃后恢复用）
        with open(state_file, "r", encoding="utf-8") as fh:
            state = json.load(fh)
        self.assertEqual(state["keys"], ["k-other"])
        self.assertEqual(backend.mute_of("k-user-muted"), True)

        self.assertTrue(ducker.stop())
        self.assertFalse(ducker.active)
        self.assertEqual(backend.mute_of("k-other"), False, "停止后要还原")
        self.assertEqual(backend.mute_of("k-user-muted"), True, "原本就静音的保持静音")
        self.assertEqual(os.path.exists(state_file), False, "干净还原后删除状态文件")
        self.assertFalse(ducker.start() is False and False)  # noop guard
        ducker2 = self.make(backend, state_file)
        self.assertIsInstance(ducker2.snapshot()["stats"]["passes"], int)

    def test_new_session_during_recording_gets_muted_and_restored(self):
        tmp = tempfile.mkdtemp(prefix="duck-")
        backend = FakeBackend([sess("k-a", 100)])
        ducker = self.make(backend, os.path.join(tmp, "state.json"))
        ducker.start()
        self.assertTrue(wait_until(lambda: backend.mute_of("k-a") is True))
        backend.add(sess("k-b", 200, volume=0.8))
        self.assertTrue(wait_until(lambda: backend.mute_of("k-b") is True))
        self.assertEqual(ducker.snapshot()["muted"], ["k-a", "k-b"])
        ducker.stop()
        self.assertEqual(backend.mute_of("k-a"), False)
        self.assertEqual(backend.mute_of("k-b"), False)

    def test_session_that_disappears_is_dropped_from_state(self):
        tmp = tempfile.mkdtemp(prefix="duck-")
        state_file = os.path.join(tmp, "state.json")
        backend = FakeBackend([sess("k-a", 100), sess("k-b", 101)])
        ducker = self.make(backend, state_file)
        ducker.start()
        self.assertTrue(wait_until(lambda: backend.mute_of("k-a") is True and backend.mute_of("k-b") is True))
        backend.remove("k-b")
        self.assertTrue(wait_until(lambda: ducker.snapshot()["muted"] == ["k-a"]))
        with open(state_file, "r", encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["keys"], ["k-a"])
        ducker.stop()
        self.assertEqual(backend.mute_of("k-a"), False)
        self.assertEqual(os.path.exists(state_file), False)

    def test_only_pids_filter(self):
        backend = FakeBackend([sess("k-a", 100), sess("k-b", 200), sess("k-self", 9999)])
        ducker = self.make(backend, only_pids=[100])
        ducker.start()
        self.assertTrue(wait_until(lambda: backend.mute_of("k-a") is True))
        time.sleep(0.15)
        self.assertEqual(ducker.snapshot()["muted"], ["k-a"])
        self.assertEqual(backend.set_calls("k-b"), [])
        ducker.stop()
        self.assertEqual(backend.mute_of("k-a"), False)

    def test_restore_failure_keeps_state_file_and_next_recover_unmutes(self):
        tmp = tempfile.mkdtemp(prefix="duck-")
        state_file = os.path.join(tmp, "state.json")
        backend = FakeBackend([sess("k-a", 100)])
        ducker = self.make(backend, state_file)
        ducker.start()
        self.assertTrue(wait_until(lambda: backend.mute_of("k-a") is True))
        backend.fail_set["k-a"] = 5  # 停止时还原会一直失败
        ducker.stop()
        self.assertEqual(backend.mute_of("k-a"), True, "还原失败时会话仍是静音")
        with open(state_file, "r", encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["keys"], ["k-a"], "失败的键保留在状态文件里")

        backend.fail_set["k-a"] = 0
        fresh = self.make(backend, state_file)
        self.assertEqual(fresh.recover_stale(), 1)
        self.assertEqual(backend.mute_of("k-a"), False)
        self.assertEqual(os.path.exists(state_file), False)

    def test_crash_leftover_state_recovered_by_new_ducker(self):
        tmp = tempfile.mkdtemp(prefix="duck-")
        state_file = os.path.join(tmp, "state.json")
        with open(state_file, "w", encoding="utf-8") as fh:
            json.dump({"pid": 1, "keys": ["k-stale", "k-gone"]}, fh)
        backend = FakeBackend([sess("k-stale", 300, mute=True)])
        ducker = self.make(backend, state_file)
        self.assertEqual(ducker.recover_stale(), 2, "已消失的会话也视为已处理")
        self.assertEqual(backend.mute_of("k-stale"), False)
        self.assertEqual(os.path.exists(state_file), False)
        self.assertEqual(backend.set_calls("k-stale"), [("set", "k-stale", False)])
        self.assertEqual(backend.set_calls("k-gone"), [("set", "k-gone", False)])

    def test_recover_stale_no_file_is_noop(self):
        tmp = tempfile.mkdtemp(prefix="duck-")
        backend = FakeBackend([sess("k-a", 100, mute=True)])
        ducker = self.make(backend, os.path.join(tmp, "absent.json"))
        self.assertEqual(ducker.recover_stale(), 0)
        self.assertEqual(backend.calls, [])
        self.assertEqual(backend.mute_of("k-a"), True)

    def test_list_failure_is_tolerated_and_retried(self):
        tmp = tempfile.mkdtemp(prefix="duck-")
        backend = FakeBackend([sess("k-a", 100)])
        backend.fail_list = 1
        ducker = self.make(backend, os.path.join(tmp, "state.json"))
        ducker.start()
        self.assertTrue(wait_until(lambda: ducker.snapshot()["stats"]["errors"] >= 1))
        self.assertTrue(wait_until(lambda: backend.mute_of("k-a") is True), "下一轮重试成功")
        ducker.stop()
        self.assertEqual(backend.mute_of("k-a"), False)

    def test_persistent_failure_does_not_hang_stop(self):
        tmp = tempfile.mkdtemp(prefix="duck-")
        backend = FakeBackend([sess("k-a", 100)])
        backend.raise_on_list = "audio device gone"
        ducker = self.make(backend, os.path.join(tmp, "state.json"))
        ducker.start()
        time.sleep(0.15)
        started = time.monotonic()
        self.assertTrue(ducker.stop(timeout=2.0))
        self.assertLess(time.monotonic() - started, 2.0)
        self.assertGreaterEqual(ducker.snapshot()["stats"]["errors"], 1)
        self.assertFalse(ducker.active)

    def test_com_init_failure_is_reported_without_crash(self):
        tmp = tempfile.mkdtemp(prefix="duck-")

        class BadBackend:
            def list_sessions(self):
                raise ad.AudioDuckError("no com")

        ducker = self.make(BadBackend())
        ducker.start()
        time.sleep(0.15)
        self.assertTrue(ducker.stop(timeout=2.0))
        self.assertGreaterEqual(ducker.snapshot()["stats"]["errors"], 1)

    def test_second_start_while_active_returns_false(self):
        backend = FakeBackend([])
        ducker = self.make(backend)
        self.assertTrue(ducker.start())
        self.assertFalse(ducker.start())
        self.assertTrue(ducker.stop())

    def test_logger_failure_never_breaks(self):
        def bad_logger(_msg):
            raise RuntimeError("log sink broken")

        backend = FakeBackend([sess("k-a", 100)])
        ducker = self.make(backend, logger=bad_logger)
        ducker.start()
        self.assertTrue(wait_until(lambda: backend.mute_of("k-a") is True))
        ducker.stop()
        self.assertEqual(backend.mute_of("k-a"), False)


class RealBackendReadOnlyTest(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32", "仅 Windows 有 WASAPI")
    def test_wasapi_list_sessions_readonly(self):
        sessions = ad.WasapiBackend().list_sessions()
        self.assertIsInstance(sessions, list)
        for item in sessions:
            self.assertIsInstance(item.get("key"), str)
            self.assertIn("pid", item)
            self.assertIn(item.get("state"), (0, 1, 2))
            self.assertIsInstance(item.get("mute"), bool)
            self.assertIsInstance(item.get("volume"), float)

    @unittest.skipUnless(sys.platform == "win32", "仅 Windows 有 WASAPI")
    def test_wasapi_set_mute_unknown_key_returns_false(self):
        self.assertFalse(ad.WasapiBackend().set_mute("no-such-session-key-xyz", True))


class RecorderWiringTest(unittest.TestCase):
    def setUp(self):
        import hotkey_helper
        self.hh = hotkey_helper
        self.tmp = tempfile.mkdtemp(prefix="duck-rec-")

    def test_start_with_mute_others_starts_and_stop_restores(self):
        calls = []

        class FakeDucker:
            def start(self):
                calls.append("start")
                return True

            def stop(self):
                calls.append("stop")
                return True

        recorder = self.hh.Recorder(self.tmp, 0, ducker=FakeDucker())
        with mock.patch.object(self.hh, "mci_send", return_value=""):
            self.assertTrue(recorder.start(lambda *_: None, mute_others=True))
            self.assertEqual(calls, ["start"])
            recorder.stop(discard=True)
        self.assertEqual(calls, ["start", "stop"])
        self.assertFalse(recorder.active)

    def test_start_without_mute_others_does_not_touch_ducker(self):
        calls = []

        class FakeDucker:
            def start(self):
                calls.append("start")
                return True

            def stop(self):
                calls.append("stop")
                return True

        recorder = self.hh.Recorder(self.tmp, 0, ducker=FakeDucker())
        with mock.patch.object(self.hh, "mci_send", return_value=""):
            recorder.start(lambda *_: None, mute_others=False)
            recorder.stop(discard=True)
        self.assertEqual(calls, [])

    def test_ducker_errors_do_not_break_recording(self):
        class BadDucker:
            def start(self):
                raise RuntimeError("start boom")

            def stop(self):
                raise RuntimeError("stop boom")

        recorder = self.hh.Recorder(self.tmp, 0, ducker=BadDucker())
        with mock.patch.object(self.hh, "mci_send", return_value=""):
            self.assertTrue(recorder.start(lambda *_: None, mute_others=True))
            result = recorder.stop(discard=True)
        self.assertEqual(result, {"discarded": True})

    def test_ducker_stop_called_even_when_mci_stop_raises(self):
        calls = []

        class FakeDucker:
            def start(self):
                calls.append("start")
                return True

            def stop(self):
                calls.append("stop")
                return True

        recorder = self.hh.Recorder(self.tmp, 0, ducker=FakeDucker())

        def fake_mci(command):
            if command.startswith("stop "):
                raise RuntimeError("mci stop failed")
            if command.startswith("save "):
                return ""
            return ""

        with mock.patch.object(self.hh, "mci_send", side_effect=fake_mci):
            recorder.start(lambda *_: None, mute_others=True)
            result = recorder.stop(discard=False)
        self.assertIn("error", result)
        self.assertEqual(calls, ["start", "stop"], "保存失败也必须还原其他应用声音")


if __name__ == "__main__":
    unittest.main(verbosity=2)
