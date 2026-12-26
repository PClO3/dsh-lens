# -*- coding: utf-8 -*-
"""auth_prompt 置顶授权弹窗脚本的纯逻辑单测（不创建真实窗口、不弹 GUI）。"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent
ENGINE = PROJECT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import auth_prompt as ap  # noqa: E402


class ParsePayloadTest(unittest.TestCase):
    def test_valid_payload_and_aliases(self):
        raw = json.dumps({
            "title": "  Lens 工具授权 ",
            "message": "模型想使用 Lens（lens_act ×1）。允许这次调用吗？",
            "note": "仅允许这一次。",
            "allow_label": "允许（本会话不再询问）",
            "denyLabel": "拒绝",
            "toolName": "lens_act",
            "kind": "session",
        }, ensure_ascii=False).encode("utf-8")
        out = ap.parse_payload(raw)
        self.assertEqual(out["title"], "Lens 工具授权")
        self.assertIn("lens_act ×1", out["message"])
        self.assertEqual(out["note"], "仅允许这一次。")
        self.assertEqual(out["allow_label"], "允许（本会话不再询问）")
        self.assertEqual(out["deny_label"], "拒绝")

    def test_bytes_bom_and_dict_input(self):
        raw = b"\xef\xbb\xbf{\"message\": \"hi\", \"allowLabel\": \"OK\"}"
        out = ap.parse_payload(raw)
        self.assertEqual(out["message"], "hi")
        self.assertEqual(out["allow_label"], "OK")
        self.assertEqual(out["title"], ap.DEFAULT_TITLE)
        self.assertEqual(out["deny_label"], ap.DEFAULT_DENY_LABEL)
        out2 = ap.parse_payload({"message": "  "})
        self.assertEqual(out2["message"], ap.DEFAULT_MESSAGE)

    def test_invalid_payloads_raise(self):
        for bad in ("", "   ", "null", "[]", "\"x\"", b"{broken"):
            with self.assertRaises((ValueError, json.JSONDecodeError)):
                ap.parse_payload(bad)
        with self.assertRaises(ValueError):
            ap.parse_payload(123)

    def test_clips_long_text(self):
        out = ap.parse_payload({
            "title": "T" * 200,
            "message": "M" * 5000,
            "note": "N" * 800,
            "allowLabel": "A" * 100,
        })
        self.assertEqual(len(out["title"]), 80)
        self.assertEqual(len(out["message"]), 4000)
        self.assertEqual(len(out["note"]), 500)
        self.assertEqual(len(out["allow_label"]), 40)
        self.assertTrue(out["message"].endswith("…"))

    def test_check_tkinter_reports_versions(self):
        try:
            info = ap.check_tkinter()
        except Exception as exc:  # pragma: no cover - 环境缺 tkinter 时跳过
            self.skipTest(f"tkinter 不可用：{exc}")
        self.assertEqual(info["ok"], True)
        self.assertTrue(info["python"])
        self.assertTrue(info["tk"])


if __name__ == "__main__":
    unittest.main()
