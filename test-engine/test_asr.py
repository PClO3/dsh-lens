"""dsh-cu-lens · ASR 后端测试（asr.py）。

只打本地假服务器（127.0.0.1 随机端口），不联网、不花钱、不碰真实密钥。
覆盖：计费取整、账本累计、预算拦截、multipart 形状、重试与错误码映射。

运行::

    <python> -m unittest discover -s test-engine -p "test_asr.py"
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

ENGINE_DIR = Path(__file__).resolve().parent.parent / "engine"
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import asr  # noqa: E402


class BillingTests(unittest.TestCase):
    def test_billable_seconds(self):
        self.assertEqual(asr.billable_seconds(0), 0)
        self.assertEqual(asr.billable_seconds(0.2), 1)
        self.assertEqual(asr.billable_seconds(1.0), 1)
        self.assertEqual(asr.billable_seconds(1.01), 2)

    def test_cost(self):
        self.assertAlmostEqual(asr.cost_yuan(3600), 0.39, places=6)
        self.assertAlmostEqual(asr.cost_yuan(60), 0.0065, places=6)
        self.assertAlmostEqual(asr.cost_yuan(30), 0.00325, places=6)
        self.assertAlmostEqual(asr.cost_yuan(3600, 0.78), 0.78, places=6)

    def test_zero_seconds_free(self):
        self.assertEqual(asr.cost_yuan(0), 0.0)


class LedgerTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp(prefix="cullens-asr-"))
        self.addCleanup(lambda: shutil.rmtree(self.home, ignore_errors=True))

    def test_charge_accumulates(self):
        first = asr.charge(self.home, 30, chars=10)
        second = asr.charge(self.home, 30, chars=5)
        self.assertEqual(second["total_requests"], 2)
        self.assertAlmostEqual(second["total_seconds"], 60.0, places=3)
        self.assertAlmostEqual(second["total_cost_yuan"], first["cost_yuan"] * 2, places=6)
        data = json.loads(asr.usage_path(self.home).read_text(encoding="utf-8"))
        self.assertEqual(sum(day["requests"] for day in data["days"].values()), 2)

    def test_summary_shape(self):
        asr.charge(self.home, 12.5)
        summary = asr.usage_summary(self.home)
        self.assertEqual(summary["total_requests"], 1)
        self.assertAlmostEqual(summary["today_seconds"], 12.5, places=3)
        self.assertEqual(summary["price_per_hour"], 0.39)

    def test_budget_none_means_unlimited(self):
        self.assertIsNone(asr.check_budget(self.home, 0, 3600))
        self.assertIsNone(asr.check_budget(self.home, None, 3600))

    def test_budget_blocks(self):
        asr.charge(self.home, 1800)  # 0.195 元
        blocked = asr.check_budget(self.home, 0.2, 600)
        self.assertIsNotNone(blocked)
        self.assertEqual(blocked["code"], "budget_exceeded")

    def test_budget_allows_when_room(self):
        self.assertIsNone(asr.check_budget(self.home, 1.0, 60))

    def test_corrupt_ledger_recovers(self):
        path = asr.usage_path(self.home)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{not json", encoding="utf-8")
        self.assertEqual(asr.usage_summary(self.home)["total_requests"], 0)


class KeyTests(unittest.TestCase):
    def test_env_precedence(self):
        with mock.patch.dict(os.environ, {"CU_LENS_ASR_KEY": "a", "DEEPSEEK_API_KEY": "b"}, clear=False):
            self.assertEqual(asr.resolve_key({}), "a")

    def test_config_fallback(self):
        env = {k: v for k, v in os.environ.items() if k not in ("CU_LENS_ASR_KEY", "DEEPSEEK_API_KEY")}
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(asr.resolve_key({"asr_api_key": "cfg"}), "cfg")

    def test_missing(self):
        env = {k: v for k, v in os.environ.items() if k not in ("CU_LENS_ASR_KEY", "DEEPSEEK_API_KEY")}
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertIsNone(asr.resolve_key({}))
            self.assertEqual(asr.key_fingerprint(None), "")

    def test_fingerprint_is_stable_and_short(self):
        one = asr.key_fingerprint("sk-test")
        self.assertEqual(one, asr.key_fingerprint("sk-test"))
        self.assertEqual(len(one), 8)
        self.assertNotIn("sk-", one)


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    status = 200
    payload: dict = {}
    seen: list = []
    script: list = []

    def log_message(self, *args):  # 安静
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        _Handler.seen.append({
            "content_type": self.headers.get("Content-Type"),
            "authorization": self.headers.get("Authorization"),
            "length": length,
            "body": body,
        })
        status = 200
        payload = {"request_id": "req_1", "text": "你好", "duration_ms": 1200}
        if _Handler.script:
            status, payload = _Handler.script.pop(0)
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class UploadTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp(prefix="cullens-up-"))
        self.addCleanup(lambda: shutil.rmtree(self.home, ignore_errors=True))
        self.wav = self.home / "a.wav"
        asr.write_wav(self.wav, b"\x00\x01" * 800, 16000, 1)

        self.httpd = HTTPServer(("127.0.0.1", 0), _Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.endpoint = "http://127.0.0.1:%d/v1/tools/asr" % self.httpd.server_address[1]
        _Handler.seen.clear()
        _Handler.script.clear()

    def test_upload_multipart(self):
        result = asr.upload(self.wav, "sk-test", self.endpoint)
        self.assertEqual(result["text"], "你好")
        self.assertEqual(result["request_id"], "req_1")
        seen = _Handler.seen[-1]
        self.assertTrue(seen["content_type"].startswith("multipart/form-data; boundary="))
        self.assertEqual(seen["authorization"], "Bearer sk-test")
        body = seen["body"]
        self.assertIn(b'name="file"', body)
        self.assertIn(b'filename="a.wav"', body)
        self.assertIn(b"Content-Type: audio/wav", body)
        self.assertGreater(seen["length"], self.wav.stat().st_size)

    def test_retry_then_success(self):
        _Handler.script.extend([(503, {"error": "busy"}), (200, {"text": "重试成功", "duration_ms": 900})])
        with mock.patch.object(asr, "RETRY_DELAYS", (0, 0)):
            result = asr.upload(self.wav, "k", self.endpoint)
        self.assertEqual(result["text"], "重试成功")
        self.assertEqual(len(_Handler.seen), 2)

    def test_413_maps_error(self):
        _Handler.script.append((413, {"error": "too large"}))
        with self.assertRaises(asr.AsrError) as ctx:
            asr.upload(self.wav, "k", self.endpoint)
        self.assertEqual(ctx.exception.code, "asr_http_413")

    def test_429_retries_then_raises(self):
        _Handler.script.extend([(429, {"error": "rate"}), (429, {"error": "rate"}), (429, {"error": "rate"})])
        with mock.patch.object(asr, "RETRY_DELAYS", (0, 0)):
            with self.assertRaises(asr.AsrError) as ctx:
                asr.upload(self.wav, "k", self.endpoint)
        self.assertEqual(ctx.exception.code, "asr_http_429")

    def test_oversize_rejected_locally(self):
        big = self.home / "big.wav"
        big.write_bytes(b"\x00" * (asr.MAX_BYTES + 10))
        with self.assertRaises(asr.AsrError) as ctx:
            asr.upload(big, "k", self.endpoint)
        self.assertEqual(ctx.exception.code, "audio_too_large")
        self.assertEqual(_Handler.seen, [])

    def test_network_error(self):
        with mock.patch.object(asr, "RETRY_DELAYS", (0, 0)):
            with self.assertRaises(asr.AsrError) as ctx:
                asr.upload(self.wav, "k", "http://127.0.0.1:9/none")
        self.assertIn(ctx.exception.code, ("asr_network",))


if __name__ == "__main__":
    unittest.main()
