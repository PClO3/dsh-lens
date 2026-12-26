"""dsh-lens · 语音采集测试（audio.py）。

约束：不真的打开声卡、不出声、不联网。WASAPI 用假的 ``LoopbackCapture`` 注入，
只验证「格式解析 / 下混 / 重采样 / 量化 / 静音判定 / 等待与截断」这些纯逻辑。

运行::

    <python> -m unittest discover -s test-engine -p "test_audio.py"
"""

from __future__ import annotations

import json
import os
import struct
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

ENGINE_DIR = Path(__file__).resolve().parent.parent / "engine"
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import asr  # noqa: E402
import audio  # noqa: E402


def pcm_bytes(samples: np.ndarray) -> bytes:
    return (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()


def float_bytes(samples: np.ndarray) -> bytes:
    return samples.astype("<f4").tobytes()


def extensible_header(channels=2, rate=48000, bits=16, subformat=b"\x03\x00\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"):
    block = channels * bits // 8
    head = struct.pack("<HHIIHHH", 0xFFFE, channels, rate, rate * block, block, bits, 22)
    return head + struct.pack("<HI", bits, 3) + subformat


class FormatTests(unittest.TestCase):
    def test_extensible_float32(self):
        fmt = audio.parse_format(extensible_header(2, 48000, 32))
        self.assertEqual(fmt["channels"], 2)
        self.assertEqual(fmt["rate"], 48000)
        self.assertTrue(fmt["float"])
        self.assertEqual(fmt["block_align"], 8)

    def test_extensible_pcm16(self):
        sub = b"\x01\x00\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"
        fmt = audio.parse_format(extensible_header(2, 44100, 16, sub))
        self.assertFalse(fmt["float"])
        self.assertEqual(fmt["rate"], 44100)

    def test_plain_pcm(self):
        raw = struct.pack("<HHIIHHH", 1, 1, 16000, 32000, 2, 16, 0)
        fmt = audio.parse_format(raw)
        self.assertEqual((fmt["channels"], fmt["rate"], fmt["float"]), (1, 16000, False))

    def test_unknown_tag(self):
        raw = struct.pack("<HHIIHHH", 0x0006, 2, 48000, 192000, 4, 16, 0)
        with self.assertRaises(audio.AudioError):
            audio.parse_format(raw)


class DownmixTests(unittest.TestCase):
    def test_float_stereo_mean(self):
        left = np.array([0.5, -0.5], dtype=np.float32)
        right = np.array([0.1, -0.1], dtype=np.float32)
        raw = np.stack([left, right], axis=1).astype("<f4").tobytes()
        fmt = {"channels": 2, "float": True, "bits": 32, "block_align": 8, "rate": 48000}
        mono = audio.packet_to_mono(raw, fmt)
        self.assertTrue(np.allclose(mono, [0.3, -0.3], atol=1e-6))

    def test_int16_mono(self):
        samples = np.array([0, 16384, -32768], dtype="<i2")
        fmt = {"channels": 1, "float": False, "bits": 16, "block_align": 2, "rate": 16000}
        mono = audio.packet_to_mono(samples.tobytes(), fmt)
        self.assertAlmostEqual(float(mono[1]), 0.5, places=4)
        self.assertAlmostEqual(float(mono[2]), -1.0, places=4)

    def test_partial_frame_ignored(self):
        raw = b"\x00" * 6  # 3 字节一帧的立体声？只喂 6 字节
        fmt = {"channels": 2, "float": False, "bits": 16, "block_align": 4, "rate": 16000}
        mono = audio.packet_to_mono(raw + b"\x01", fmt)
        self.assertEqual(mono.size, 1)


class ResampleTests(unittest.TestCase):
    def test_length_and_frequency(self):
        rate = 48000
        seconds = 1.0
        t = np.arange(int(rate * seconds), dtype=np.float32) / rate
        tone = np.sin(2 * np.pi * 440.0 * t).astype(np.float32)
        out = audio.resample(tone, rate, 16000)
        self.assertAlmostEqual(out.size / 16000.0, 1.0, places=2)
        # 过零率估频：440Hz 在 1 秒内约 880 次过零
        crossings = int(np.sum(np.abs(np.diff(np.signbit(out).astype(np.int8)))))
        self.assertGreater(crossings, 820)
        self.assertLess(crossings, 940)

    def test_same_rate_passthrough(self):
        samples = np.arange(10, dtype=np.float32)
        self.assertIs(audio.resample(samples, 16000, 16000), samples)

    def test_empty(self):
        self.assertEqual(audio.resample(np.zeros(0, dtype=np.float32), 48000, 16000).size, 0)


class JsonSafetyTests(unittest.TestCase):
    """DSH 只收「无损 JSON」：-0、NaN、±Inf 会让整条结果作废。"""

    def test_db_round_never_negative_zero(self):
        self.assertEqual(audio.db_round(-0.003), 0.0)
        self.assertFalse(str(audio.db_round(-0.003)).startswith("-"))
        self.assertEqual(audio.db_round(-0.0), 0.0)
        self.assertEqual(audio.db_round(-12.345), -12.35)
        self.assertEqual(audio.db_round(-999), -120.0)

    def test_json_safe_nested(self):
        dirty = {"a": -0.0, "b": [float("nan"), 1.5], "c": float("-inf"), "d": True}
        clean = audio.json_safe(dirty)
        self.assertEqual(clean["a"], 0.0)
        self.assertIsNone(clean["b"][0])
        self.assertEqual(clean["b"][1], 1.5)
        self.assertIsNone(clean["c"])
        self.assertIs(clean["d"], True)
        self.assertNotIn("-0.0", json.dumps(clean))

    def test_hear_payload_has_no_negative_zero(self):
        # 幅度 0.99965 → -0.003 dBFS → round(...,2) 恰好是 -0.0
        level = 0.99965
        fake = FakeCapture([np.full(960, level, dtype=np.float32)] * 20 + [chunk(0.0)] * 100)
        with mock.patch.object(audio, "LoopbackCapture", return_value=fake), \
                mock.patch.object(asr, "resolve_key", return_value="sk-test"), \
                mock.patch.object(asr, "upload", return_value={"text": "测试", "duration_ms": 400,
                                                               "request_id": "r"}):
            result = audio.hear(Path(tempfile.mkdtemp(prefix="cullens-z-")), {},
                                {"seconds": 2, "wait": False, "silence_ms": 100})
        text = json.dumps(result)
        self.assertNotIn("-0.0", text)
        self.assertNotIn("NaN", text)


class QuantizeTests(unittest.TestCase):
    def test_clip_and_bytes(self):
        pcm, clipped = audio.to_pcm16(np.array([2.0, -2.0, 0.0], dtype=np.float32))
        self.assertTrue(clipped)
        values = np.frombuffer(pcm, dtype="<i2")
        self.assertEqual(values[0], 32767)
        self.assertEqual(values[1], -32767)

    def test_rms_db(self):
        self.assertEqual(audio.rms_db(np.zeros(10, dtype=np.float32)), -120.0)
        full = audio.rms_db(np.ones(10, dtype=np.float32))
        self.assertAlmostEqual(full, 0.0, places=3)


class FakeCapture:
    """假环回：按脚本吐块，不碰声卡。"""

    def __init__(self, chunks, rate=48000, poll_s=0.02):
        self.chunks = list(chunks)
        self.fmt = {"channels": 1, "rate": rate, "bits": 32, "block_align": 4, "float": True}
        self.device_name = "fake-speaker"
        self.poll_s = poll_s
        self.started = False

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def start(self):
        self.started = True

    def close(self):
        self.started = False

    def read(self):
        return self.chunks.pop(0) if self.chunks else None


def chunk(level: float, seconds: float = 0.02, rate: int = 48000) -> np.ndarray:
    count = int(seconds * rate)
    return np.full(count, level, dtype=np.float32)


class VadTests(unittest.TestCase):
    def _run(self, chunks, **kwargs):
        fake = FakeCapture(chunks)
        with mock.patch.object(audio, "LoopbackCapture", return_value=fake):
            return audio.capture_clip(**kwargs)

    def test_wait_then_record_until_silence(self):
        chunks = [chunk(0.0)] * 3 + [chunk(0.2)] * 5 + [chunk(0.0)] * 40
        clip = self._run(chunks, seconds=5, wait_for_sound=True, wait_timeout_s=5,
                         silence_ms=100, min_ms=20, threshold_db=-45)
        self.assertTrue(clip["heard"])
        self.assertGreater(clip["seconds"], 0.05)
        self.assertLess(clip["seconds"], 1.0)

    def test_wait_timeout_returns_silence(self):
        clip = self._run([chunk(0.0)] * 200, seconds=5, wait_for_sound=True,
                         wait_timeout_s=0.05, silence_ms=100, min_ms=20)
        self.assertFalse(clip["heard"])
        self.assertEqual(clip["reason"], "silence")

    def test_hard_cap(self):
        clip = self._run([chunk(0.3)] * 400, seconds=1.0, wait_for_sound=False,
                         silence_ms=10 ** 6, min_ms=0)
        self.assertLess(clip["seconds"], 1.8)
        self.assertGreater(clip["seconds"], 0.9)

    def test_idle_device_counts_as_silence(self):
        # 设备空闲时 read() 返回 None：不能卡死，等待超时后要能返回
        start = time.monotonic()
        clip = self._run([], seconds=5, wait_for_sound=True, wait_timeout_s=0.05, min_ms=0)
        self.assertLess(time.monotonic() - start, 2.0)
        self.assertFalse(clip["heard"])

    def test_cancel_check_stops_capture_quickly(self):
        cancel = Path(tempfile.mkdtemp(prefix="cullens-cancel-")) / "cancel.flag"
        self.addCleanup(lambda: __import__("shutil").rmtree(cancel.parent, ignore_errors=True))
        timer = threading.Timer(0.08, lambda: cancel.write_text("cancel", encoding="utf-8"))
        timer.start()
        started = time.monotonic()
        try:
            clip = self._run([], seconds=5, wait_for_sound=True, wait_timeout_s=1.0,
                             cancel_check=lambda: cancel.exists())
        finally:
            timer.cancel()
        elapsed = time.monotonic() - started
        self.assertTrue(clip.get("cancelled"), clip)
        self.assertFalse(clip["heard"])
        self.assertEqual(clip["reason"], "cancelled")
        self.assertEqual(clip["samples"].size, 0)
        self.assertLess(elapsed, 0.8, "取消文件出现后采集应尽快退出")


class HearTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp(prefix="cullens-audio-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.home, ignore_errors=True))

    def test_no_key_returns_error_and_drops_wav(self):
        fake = FakeCapture([chunk(0.3)] * 20 + [chunk(0.0)] * 80)
        with mock.patch.object(audio, "LoopbackCapture", return_value=fake), \
                mock.patch.object(asr, "resolve_key", return_value=None):
            result = audio.hear(self.home, {}, {"seconds": 2, "wait": False, "silence_ms": 100})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "asr_no_key")
        self.assertEqual(list((self.home / "audio").glob("*.wav")), [])

    def test_success_charges_ledger_and_removes_wav(self):
        fake = FakeCapture([chunk(0.3)] * 20 + [chunk(0.0)] * 100)
        with mock.patch.object(audio, "LoopbackCapture", return_value=fake), \
                mock.patch.object(asr, "resolve_key", return_value="sk-test"), \
                mock.patch.object(asr, "upload", return_value={"text": "你好世界", "duration_ms": 400,
                                                               "request_id": "req_1"}):
            result = audio.hear(self.home, {}, {"seconds": 2, "wait": False, "silence_ms": 100})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["text"], "你好世界")
        self.assertFalse(result["audio"]["kept"])
        self.assertEqual(list((self.home / "audio").glob("*.wav")), [])
        usage = asr.usage_summary(self.home)
        self.assertEqual(usage["total_requests"], 1)
        self.assertGreater(usage["total_cost_yuan"], 0)

    def test_keep_writes_wav(self):
        fake = FakeCapture([chunk(0.3)] * 20 + [chunk(0.0)] * 100)
        with mock.patch.object(audio, "LoopbackCapture", return_value=fake), \
                mock.patch.object(asr, "resolve_key", return_value="sk-test"), \
                mock.patch.object(asr, "upload", return_value={"text": "hi", "duration_ms": 400,
                                                               "request_id": "r"}):
            result = audio.hear(self.home, {}, {"seconds": 2, "wait": False, "silence_ms": 100,
                                                "keep": True})
        self.assertTrue(result["audio"]["kept"])
        self.assertTrue(Path(result["audio"]["path"]).is_file())

    def test_cancel_file_returns_cancelled_without_upload(self):
        cancel = self.home / "cancel-hear.flag"
        cancel.write_text("cancel", encoding="utf-8")
        with mock.patch.object(asr, "upload") as upload:
            result = audio.hear(self.home, {}, {
                "seconds": 2, "wait": False, "_cancel_file": str(cancel),
            })
        self.assertFalse(result["ok"])
        self.assertTrue(result.get("cancelled"))
        self.assertEqual(result["error"]["code"], "cancelled")
        upload.assert_not_called()
        self.assertEqual(list((self.home / "audio").glob("*.wav")), [])

    def test_budget_blocks_before_capture(self):
        asr.charge(self.home, 3600)  # 先花掉 0.39 元
        fake = FakeCapture([])
        with mock.patch.object(audio, "LoopbackCapture", return_value=fake):
            result = audio.hear(self.home, {"audio_budget_yuan": 0.2}, {"seconds": 1, "wait": False})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "budget_exceeded")


class DeviceArgTests(unittest.TestCase):
    def test_devices_op(self):
        ctx = type("Ctx", (), {"home": tempfile.mkdtemp(), "config": {}})()
        with mock.patch.object(audio, "list_devices", return_value=[{"index": 0}]):
            result = audio.run(ctx, {"devices": True})
        self.assertEqual(result["devices"], [{"index": 0}])

    def test_bad_device_type(self):
        ctx = type("Ctx", (), {"home": tempfile.mkdtemp(), "config": {}})()
        result = audio.run(ctx, {"device": {"x": 1}})
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "bad_args")


class PcmSinkTests(unittest.TestCase):
    """采集块 → 16 kHz int16；长录音不能把源速率数据全留在内存。"""

    def test_resamples_and_reports_rms(self):
        sink = audio._PcmSink(48000, 16000, block_seconds=1.0)
        t = np.arange(48000, dtype=np.float32) / 48000
        tone = (0.1 * np.sin(2 * np.pi * 440.0 * t)).astype(np.float32)
        for start in range(0, tone.size, 960):
            sink.add(tone[start:start + 960])
        out = sink.finish()
        self.assertEqual(out.dtype, np.dtype("<i2"))
        self.assertAlmostEqual(out.size / 16000.0, 1.0, places=2)
        self.assertLess(sink.rms_db(), -15.0)
        self.assertGreater(sink.rms_db(), -25.0)
        self.assertFalse(sink.clipped)

    def test_marks_clipping(self):
        sink = audio._PcmSink(48000, 16000, block_seconds=0.1)
        sink.add(np.full(4800, 2.0, dtype=np.float32))
        sink.finish()
        self.assertTrue(sink.clipped)


class SegmentPlanTests(unittest.TestCase):
    """切片：每段 ≤116 秒、首尾相接、优先切在静音处。"""

    def test_short_audio_is_one_segment(self):
        pcm = np.zeros(16000 * 30, dtype=np.int16)
        self.assertEqual(audio.plan_segments(pcm), [(0, pcm.size)])

    def test_empty(self):
        self.assertEqual(audio.plan_segments(np.zeros(0, dtype=np.int16)), [])

    def test_long_audio_covers_everything_within_limit(self):
        pcm = np.zeros(16000 * 600, dtype=np.int16)
        spans = audio.plan_segments(pcm)
        self.assertEqual(spans[0][0], 0)
        self.assertEqual(spans[-1][1], pcm.size)
        for (_, end), (next_start, _) in zip(spans, spans[1:]):
            self.assertEqual(end, next_start)
        for start, end in spans:
            self.assertLessEqual(end - start, 116 * 16000)
        self.assertGreaterEqual(len(spans), 5)

    def test_cut_prefers_quiet_gap(self):
        # 200 秒持续信号，104..106 秒留静音；目标切点 108 秒，应切进这段静音
        pcm = np.full(16000 * 200, 8000, dtype=np.int16)
        pcm[16000 * 104:16000 * 106] = 0
        spans = audio.plan_segments(pcm)
        cut_seconds = spans[0][1] / 16000.0
        self.assertGreaterEqual(cut_seconds, 103.9)
        self.assertLessEqual(cut_seconds, 106.1)

    def test_continuous_sound_cuts_near_target(self):
        pcm = np.full(16000 * 300, 8000, dtype=np.int16)
        spans = audio.plan_segments(pcm)
        first = spans[0][1] / 16000.0
        self.assertGreater(first, 100.0)
        self.assertLessEqual(first, 116.0)
        self.assertEqual(spans[-1][1], pcm.size)


class AsrUploadGuardTests(unittest.TestCase):
    def test_upload_rejects_over_upstream_limit_without_network(self):
        home = Path(tempfile.mkdtemp(prefix="cullens-long-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(home, ignore_errors=True))
        path = home / "long.wav"
        asr.write_wav(path, b"\x00\x00" * 16000 * 121, 16000, 1)
        with self.assertRaises(asr.AsrError) as caught:
            asr.upload(path, "sk-test", "http://127.0.0.1:9/v1/tools/asr")
        self.assertEqual(caught.exception.code, "audio_too_long")


class TranscribeSegmentTests(unittest.TestCase):
    """切片上传：每段 ≤120 秒、按顺序拼接、部分失败保留文本、keep 保留全部段。"""

    def setUp(self):
        self.home = Path(tempfile.mkdtemp(prefix="cullens-seg-"))
        self.target = self.home / "audio"
        self.target.mkdir(parents=True)
        self.addCleanup(lambda: __import__("shutil").rmtree(self.home, ignore_errors=True))

    def _pcm(self, seconds: float, level: int = 8000) -> np.ndarray:
        return np.full(int(16000 * seconds), level, dtype=np.int16)

    def _transcribe(self, pcm, keep=False):
        return audio.transcribe_segments(
            self.home, {}, pcm, key="sk-test", price=0.39, keep=keep,
            target_dir=self.target, stamp="t",
        )

    def test_uploads_each_segment_in_order(self):
        durations = []

        def fake_upload(path, key, endpoint=None, timeout=120.0):
            info = asr.wav_info(path)
            durations.append(info["seconds"])
            index = len(durations)
            return {"text": "第%d段" % index, "duration_ms": int(info["seconds"] * 1000),
                    "request_id": "req-%d" % index}

        with mock.patch.object(asr, "upload", side_effect=fake_upload):
            out = self._transcribe(self._pcm(300))
        self.assertTrue(out["ok"], out)
        self.assertFalse(out["partial"])
        self.assertEqual(len(durations), len(out["segments"]))
        self.assertTrue(all(0 < seconds <= 120.0 for seconds in durations))
        self.assertGreaterEqual(len(durations), 3)
        self.assertEqual(out["text"].splitlines()[0], "第1段")
        self.assertIn("第%d段" % len(durations), out["text"])
        self.assertEqual(out["request_ids"], ["req-%d" % i for i in range(1, len(durations) + 1)])
        self.assertEqual(list(self.target.glob("*.wav")), [])
        self.assertGreater(out["cost_yuan"], 0)

    def test_partial_failure_keeps_other_segments(self):
        calls = 0

        def fake_upload(path, key, endpoint=None, timeout=120.0):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise asr.AsrError("asr_http_503", "服务繁忙")
            return {"text": "第%d段" % calls, "duration_ms": 1000, "request_id": "r%d" % calls}

        with mock.patch.object(asr, "upload", side_effect=fake_upload):
            out = self._transcribe(self._pcm(300))
        self.assertFalse(out["ok"])
        self.assertTrue(out["partial"])
        self.assertIn("第1段", out["text"])
        self.assertIn("第3段", out["text"])
        self.assertEqual(out["error"]["code"], "asr_partial")
        self.assertIn("2", out["error"]["message"])
        self.assertEqual(out["segments"][1]["ok"], False)

    def test_fatal_error_stops_remaining_segments(self):
        calls = 0

        def fake_upload(path, key, endpoint=None, timeout=120.0):
            nonlocal calls
            calls += 1
            raise asr.AsrError("asr_network", "连不上")

        with mock.patch.object(asr, "upload", side_effect=fake_upload):
            out = self._transcribe(self._pcm(300))
        self.assertEqual(calls, 1)
        self.assertFalse(out["ok"])
        self.assertFalse(out["partial"])
        self.assertEqual(out["error"]["code"], "asr_network")

    def test_keep_keeps_all_segment_files(self):
        def fake_upload(path, key, endpoint=None, timeout=120.0):
            return {"text": "ok", "duration_ms": 1000, "request_id": "r"}

        with mock.patch.object(asr, "upload", side_effect=fake_upload):
            out = self._transcribe(self._pcm(130), keep=True)
        self.assertTrue(out["ok"], out)
        paths = [item.get("path") for item in out["segments"]]
        self.assertTrue(all(paths))
        self.assertEqual(len(list(self.target.glob("*.wav"))), len(paths))
        for path in paths:
            self.assertTrue(Path(path).is_file())


class CaptureFormatTests(unittest.TestCase):
    def test_capture_returns_16k_int16(self):
        fake = FakeCapture([chunk(0.3)] * 50 + [chunk(0.0)] * 80)
        with mock.patch.object(audio, "LoopbackCapture", return_value=fake):
            clip = audio.capture_clip(seconds=2, wait_for_sound=False, silence_ms=100, min_ms=20)
        self.assertEqual(clip["rate"], 16000)
        self.assertEqual(clip["source_rate"], 48000)
        self.assertEqual(clip["samples"].dtype, np.dtype("<i2"))
        self.assertAlmostEqual(clip["seconds"], clip["samples"].size / 16000.0, places=3)
        self.assertFalse(clip["clipped"])


class HearLimitTests(unittest.TestCase):
    def test_max_seconds_is_ten_minutes(self):
        self.assertEqual(audio.MAX_SECONDS, 600.0)

    def test_rejects_more_than_max_before_capture(self):
        with self.assertRaises(audio.AudioError) as caught:
            audio.hear(Path(tempfile.mkdtemp()), {}, {"seconds": 601, "wait": False})
        self.assertEqual(caught.exception.code, "bad_args")


if __name__ == "__main__":
    unittest.main()
