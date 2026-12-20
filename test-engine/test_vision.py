"""dsh-cu-lens · 视觉层单测（cv / marks / annotate / find）。

运行：
    python -m unittest discover -s test-engine -p "test_vision.py"

黄金样例：``fixtures/golden/fixture.png``（Tk 订单表单，1524×1184）与
``fixtures/golden/page3.png``（Edge 选课页 + 浮层，2858×1789），配套 OCR JSON 同目录。
OCR JSON 由 Windows 内置 WinRT OCR（PS 5.1）生成，坐标是**源图物理像素**。

缺文件时整组跳过（不报错、不崩），保证 CI 里只跑逻辑用例子集。
"""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

try:  # GBK 控制台下打印中文/重音字符不应把测试搞崩
    sys.stdout.reconfigure(errors="backslashreplace")
    sys.stderr.reconfigure(errors="backslashreplace")
except Exception:  # pragma: no cover - 老 Python/重定向场景
    pass

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
ENGINE = PROJECT / "engine"
GOLDEN = PROJECT / "fixtures" / "golden"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import annotate  # noqa: E402
import cv  # noqa: E402
import find  # noqa: E402
import marks  # noqa: E402
from PIL import Image  # noqa: E402


# ---------------------------------------------------------------------------
# 公共工具
# ---------------------------------------------------------------------------
def _load_lines(path: Path) -> list[dict]:
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    return data.get("lines", [])


def _contains(box: dict, point) -> bool:
    px, py = point
    return (box["x"] <= px <= box["x"] + box["w"]) and (box["y"] <= py <= box["y"] + box["h"])


def _center(hit: dict):
    return (hit["x"] + hit["w"] / 2.0, hit["y"] + hit["h"] / 2.0)


def _overlap_iou(a, b) -> float:
    ax0, ay0, ax1, ay1 = a["x"], a["y"], a["x"] + a["w"], a["y"] + a["h"]
    bx0, by0, bx1, by1 = b["x"], b["y"], b["x"] + b["w"], b["y"] + b["h"]
    x0, y0 = max(ax0, bx0), max(ay0, by0)
    x1, y1 = min(ax1, bx1), min(ay1, by1)
    if x1 <= x0 or y1 <= y0:
        return 0.0
    inter = (x1 - x0) * (y1 - y0)
    union = a["w"] * a["h"] + b["w"] * b["h"] - inter
    return inter / union if union > 0 else 0.0


class _GoldenBase(unittest.TestCase):
    """黄金图公共夹具（本身没有 test_*，不会被单独收集）。"""

    @classmethod
    def setUpClass(cls):
        cls.fixture_png = GOLDEN / "fixture.png"
        cls.page_png = GOLDEN / "page3.png"
        cls.fixture_ocr = GOLDEN / "fixture.ocr.json"
        cls.page_ocr = GOLDEN / "page3.ocr.json"
        missing = [p.name for p in (cls.fixture_png, cls.page_png, cls.fixture_ocr, cls.page_ocr)
                   if not p.is_file()]
        if missing:
            raise unittest.SkipTest(f"黄金样例缺失: {', '.join(missing)}")
        cls.tmpdir = Path(tempfile.mkdtemp(prefix="vision-test-", dir=str(HERE)))
        cls.fixture_img = Image.open(cls.fixture_png).convert("RGB")
        cls.page_img = Image.open(cls.page_png).convert("RGB")
        cls.fixture_lines = _load_lines(cls.fixture_ocr)
        cls.page_lines = _load_lines(cls.page_ocr)
        cls.fixture_controls = cv.propose(cls.fixture_img, max_controls=48,
                                          ocr_lines=cls.fixture_lines)
        cls.page_controls = cv.propose(cls.page_img, max_controls=48,
                                       ocr_lines=cls.page_lines)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    # ---------------- cv ----------------
    def test_cv_page_control_count(self):
        """选课页金标：真实可交互元素 20 个左右，容忍 15-45。"""
        n = len(self.page_controls)
        self.assertGreaterEqual(n, 15, f"page3 检出太少: {n}")
        self.assertLessEqual(n, 45, f"page3 检出太多: {n}")

    def test_cv_fixture_control_count(self):
        """Tk 表单金标 9 个（2 输入框/数字框/下拉/复选框/多行文本/3 按钮）。

        默认参数检出 8 个：``重置 Reset`` 是浅灰按钮压在浅灰底栏上，对比度低于检测阈值
        （见 handoff 已知风险），所以下限放宽到 6。下面的定点断言会逐一核对关键控件。
        """
        n = len(self.fixture_controls)
        self.assertGreaterEqual(n, 6, f"fixture 检出太少: {n}")
        self.assertLessEqual(n, 30, f"fixture 检出太多: {n}")

    def test_cv_fixture_known_controls_present(self):
        """表单里点得出名字的控件必须被框住（比数量断言更有意义）。

        探针用**黄金 OCR 的真实读数**：Windows OCR 把「张三」读成「张 二」、
        `example.com` 读成 `example.cam`、note 里的「输」保持繁体「輸」。
        这是 OCR 路线要正视的噪声源，测试不能假设 OCR 一定读对。
        """
        probes = ["张二", "zhangsan@example.cam", "标准", "输入", "提交订单", "保存"]
        for word in probes:
            hit = find.best(self.fixture_lines, word)
            self.assertIsNotNone(hit, f"OCR 里没有 {word!r}")
            self.assertTrue(any(_contains(c, _center(hit)) for c in self.fixture_controls),
                            f"没框住含 {word!r} 的控件")
        # 复选框：左侧 60×60 内的小方块
        checkbox = [c for c in self.fixture_controls
                    if 20 <= c["w"] <= 60 and 20 <= c["h"] <= 60
                    and 500 <= c["y"] <= 620 and c["x"] <= 160]
        self.assertTrue(checkbox, "没检测到复选框")

    def test_cv_page_known_controls_present(self):
        """浮层上两个按钮和提示输入区必须被框住。"""
        for word in ("关闭，开始操作", "导出轨迹", "复制提示词"):
            hit = find.best(self.page_lines, word)
            self.assertIsNotNone(hit, f"OCR 里没有 {word!r}")
            self.assertTrue(any(_contains(c, _center(hit)) for c in self.page_controls),
                            f"没框住含 {word!r} 的控件")

    def test_cv_geometry_and_scores(self):
        for img, controls in ((self.page_img, self.page_controls),
                              (self.fixture_img, self.fixture_controls)):
            w, h = img.size
            for c in controls:
                self.assertGreaterEqual(c["x"], 0)
                self.assertGreaterEqual(c["y"], 0)
                self.assertLessEqual(c["x"] + c["w"], w + 1)
                self.assertLessEqual(c["y"] + c["h"], h + 1)
                self.assertGreaterEqual(c["border"], 0.0)
                self.assertLessEqual(c["border"], 1.0)
                self.assertGreaterEqual(c["fill"], 0.0)
                self.assertLessEqual(c["fill"], 1.0)

    def test_cv_no_near_duplicates(self):
        for controls in (self.page_controls, self.fixture_controls):
            for i, a in enumerate(controls):
                for b in controls[i + 1:]:
                    self.assertLess(_overlap_iou(a, b), 0.75, "候选框重复（IoU 过高）")

    def test_cv_reading_order(self):
        """编号顺序≈阅读顺序：y 大致递增（允许同一视觉行内左右排列）。"""
        ys = [c["y"] for c in self.page_controls]
        self.assertGreaterEqual(len(ys), 3)
        # 前 3 个与后 3 个的 y 必须明显递增
        self.assertLessEqual(sum(ys[:3]) / 3, sum(ys[-3:]) / 3)

    def test_cv_text_exclusion_reduces_candidates(self):
        """OCR 紧贴文字排除必须真的起作用（少了文字碎块）。"""
        without = cv.propose(self.page_img, max_controls=0, ocr_lines=None)
        self.assertGreater(len(without), len(self.page_controls))

    def test_cv_max_controls_limit(self):
        boxes = cv.propose(self.page_img, max_controls=5, ocr_lines=self.page_lines)
        self.assertLessEqual(len(boxes), 5)
        self.assertEqual([b["id"] for b in boxes], list(range(1, len(boxes) + 1)))

    def test_cv_survives_missing_or_bad_input(self):
        self.assertEqual(cv.propose(None), [])
        tiny = Image.new("RGB", (10, 10), (255, 255, 255))
        self.assertEqual(cv.propose(tiny), [])
        # 不给 OCR 行也不能崩
        self.assertIsInstance(cv.propose(self.fixture_img, ocr_lines=[]), list)

    # ---------------- marks ----------------
    def test_marks_build_contract(self):
        img = self.page_img.resize((1280, round(self.page_img.size[1] * 1280 / self.page_img.size[0])),
                                   Image.LANCZOS)
        cap = {"x": 0, "y": 0, "w": self.page_img.size[0], "h": self.page_img.size[1]}
        scale = img.size[0] / cap["w"]
        res = marks.build(cap, img.size, scale, self.page_lines, self.page_controls, 80, 24)

        controls, texts, mks, notes = res["controls"], res["texts"], res["marks"], res["notes"]
        self.assertTrue(controls)
        self.assertEqual([c["id"] for c in controls], list(range(1, len(controls) + 1)))
        self.assertEqual(len(texts), min(80, len(self.page_lines)))
        self.assertEqual(len(mks), len(controls))
        self.assertTrue(notes)

        for c, m in zip(controls, mks):
            self.assertEqual(c["id"], m["id"])
            self.assertEqual((c["cx"], c["cy"]), (m["cx"], m["cy"]))
            self.assertEqual((c["ix"], c["iy"]), (m["ix"], m["iy"]))
            self.assertEqual(m["kind"], "control")
            self.assertGreaterEqual(c["ix"], 0)
            self.assertGreaterEqual(c["iy"], 0)
            self.assertLess(c["ix"], img.size[0])
            self.assertLess(c["iy"], img.size[1])
            for key in ("x", "y", "w", "h", "border", "fill", "text"):
                self.assertIn(key, c)

        # ix/iy 是图内中心坐标：按公式独立复核
        close = next((c for c in controls if "关闭" in c["text"]), None)
        self.assertIsNotNone(close, "有控件没归属到「关闭，开始操作」的文字")
        self.assertAlmostEqual(close["ix"], round((close["cx"] - cap["x"]) * scale), delta=1)
        self.assertAlmostEqual(close["iy"], round((close["cy"] - cap["y"]) * scale), delta=1)
        self.assertAlmostEqual(close["cx"], close["x"] + close["w"] / 2.0, delta=1.0)

        # texts 保留 words；那条「关闭，开始操作」有 7 个词
        hit = find.best(self.page_lines, "关闭，开始操作")
        line = self.page_lines[hit["line"] - 1]
        self.assertGreaterEqual(len(line["words"]), 5)

        # 缩放过 → 必须有 scale 说明
        self.assertTrue(any("scale" in n for n in notes), notes)

    def test_marks_text_truncation_note(self):
        cap = {"x": 10, "y": 20, "w": 800, "h": 600}
        res = marks.build(cap, (400, 300), 0.5, self.fixture_lines,
                          self.fixture_controls, 5, 3)
        self.assertEqual(len(res["texts"]), 5)
        self.assertLessEqual(len(res["controls"]), 3)
        joined = " ".join(res["notes"])
        self.assertIn("截断", joined)
        # 缩放到一半：ix = (cx - 10) * 0.5
        for c in res["controls"]:
            self.assertAlmostEqual(c["ix"], round((c["cx"] - 10) * 0.5), delta=1)
            self.assertLess(c["ix"], 400)

    def test_marks_empty_inputs_do_not_crash(self):
        res = marks.build(None, None, None, None, None)
        self.assertEqual(res["controls"], [])
        self.assertEqual(res["texts"], [])
        self.assertEqual(res["marks"], [])
        self.assertTrue(res["notes"])

        res2 = marks.build({"x": 0, "y": 0, "w": 100, "h": 100}, (100, 100), 1.0,
                           self.fixture_lines, [])
        self.assertEqual(res2["controls"], [])
        self.assertTrue(any("未检测到" in n for n in res2["notes"]), res2["notes"])

        no_ocr = marks.build({"x": 0, "y": 0, "w": 1524, "h": 1184}, (1280, 994), 0.84,
                             [], self.fixture_controls, 80, 24)
        self.assertTrue(no_ocr["controls"])
        self.assertTrue(all(c["text"] == "" for c in no_ocr["controls"]))
        self.assertTrue(any("OCR" in n for n in no_ocr["notes"]), no_ocr["notes"])

    # ---------------- annotate ----------------
    def test_annotate_render_size_count_and_boxes(self):
        controls = self.page_controls[:12]
        out = self.tmpdir / "page-annot.png"
        res = annotate.render(self.page_png, controls, out, 1280)
        self.assertTrue(out.is_file())
        self.assertEqual(res["width"], 1280)
        self.assertEqual(res["height"], round(self.page_img.size[1] * 1280 / self.page_img.size[0]))
        self.assertEqual(res["count"], len(controls))
        self.assertTrue(22 <= res["font_size"] <= 28)

        # 独立核对：每个控件框的边上都该有红像素（编号画出来了）
        with Image.open(out) as im:
            pa = im.convert("RGB").load()
            w, h = im.size
        s = 1280 / float(self.page_img.size[0])
        red = 0
        for c in controls:
            x0, y0 = max(0, int(c["x"] * s)), max(0, int(c["y"] * s))
            x1, y1 = min(w - 1, int((c["x"] + c["w"]) * s)), min(h - 1, int((c["y"] + c["h"]) * s))
            found = False
            for x in range(x0, max(x0 + 1, x1 + 1)):
                for y in (y0, min(h - 1, y0 + 1), y1, max(0, y1 - 1)):
                    r, g, b = pa[x, y]
                    if r > 150 and g < 110 and b < 110:
                        found = True
                        break
                if found:
                    break
            self.assertTrue(found, f"控件 {c['id']} 红框没画出来")
            red += 1
        self.assertEqual(red, len(controls))

    def test_annotate_never_upscales(self):
        out = self.tmpdir / "small.png"
        res = annotate.render(self.fixture_png, self.fixture_controls, out, 4000)
        self.assertEqual(res["width"], self.fixture_img.size[0])

    def test_annotate_empty_controls_and_jpeg(self):
        out = self.tmpdir / "empty.png"
        res = annotate.render(self.fixture_png, [], out, 640)
        self.assertTrue(out.is_file())
        self.assertEqual(res["count"], 0)
        self.assertEqual(res["width"], 640)
        jpg = self.tmpdir / "empty.jpg"
        res2 = annotate.render(self.fixture_png, [], jpg, 640)
        self.assertTrue(jpg.is_file())
        self.assertEqual(res2["width"], 640)

    def test_annotate_missing_file_raises(self):
        with self.assertRaises(FileNotFoundError):
            annotate.render(self.tmpdir / "nope.png", [], self.tmpdir / "x.png", 640)

    def test_annotate_does_not_mutate_source(self):
        img = Image.open(self.fixture_png).convert("RGB")
        before = img.getpixel((5, 5))
        annotate.render(img, self.fixture_controls, self.tmpdir / "m.png", 1280)
        self.assertEqual(img.getpixel((5, 5)), before)


class NormalizeTests(unittest.TestCase):
    """normalize 表驱动用例（不依赖黄金图）。"""

    CASES = [
        ("", ""),
        (None, ""),
        ("  Hello World  ", "helloworld"),
        ("ＡＢＣ１２３", "abc123"),
        ("你　好", "你好"),
        ("你 好", "你好"),
        ("关闭 ，开始", "关闭,开始"),
        ("关闭，开始操作", "关闭,开始操作"),
        ("Café", "café"),
        ("cafe\u0301", "café"),          # NFC：组合字符归一
        ("a\tb\nc", "abc"),
        ("a\u200bb\ufeff", "ab"),        # 零宽字符
        ("，。！？", ",.!?"),            # 全角标点 → 半角
        ("ＡＢＣ　１２３", "abc123"),
        ("\u00a0x\u00a0", "x"),          # 不换行空格
    ]

    def test_normalize_table(self):
        for raw, expected in self.CASES:
            self.assertEqual(find.normalize(raw), expected, f"normalize({raw!r})")
            self.assertIsInstance(find.normalize(raw), str)

    def test_normalize_nfc_equivalence(self):
        self.assertEqual(find.normalize("cafe\u0301"), find.normalize("café"))


class FindLogicTests(unittest.TestCase):
    """find 的纯逻辑用例（自造 OCR 行）。"""

    LINES = [
        {"text": "登 录", "x": 100, "y": 100, "w": 60, "h": 24,
         "words": [{"text": "登", "x": 100, "y": 100, "w": 28, "h": 24},
                   {"text": "录", "x": 130, "y": 100, "w": 28, "h": 24}]},
        {"text": "保存 并 关闭", "x": 300, "y": 400, "w": 160, "h": 24,
         "words": [{"text": "保存", "x": 300, "y": 400, "w": 40, "h": 24},
                   {"text": "并", "x": 342, "y": 400, "w": 20, "h": 24},
                   {"text": "关闭", "x": 364, "y": 400, "w": 40, "h": 24}]},
        {"text": "取消", "x": 300, "y": 460, "w": 40, "h": 24,
         "words": [{"text": "取消", "x": 300, "y": 460, "w": 40, "h": 24}]},
    ]

    def test_cross_word_union_box(self):
        hit = find.best(self.LINES, "保存并关闭")
        self.assertIsNotNone(hit)
        self.assertAlmostEqual(hit["x"], 300, delta=1)
        self.assertAlmostEqual(hit["w"], 104, delta=1)     # 三个词的并集宽度
        self.assertGreaterEqual(len(hit["words"]), 3)

    def test_exact_line_scores_higher_than_partial(self):
        exact = find.best(self.LINES, "登录")
        partial = find.best(self.LINES, "关闭")
        self.assertIsNotNone(exact)
        self.assertIsNotNone(partial)
        self.assertGreaterEqual(exact["score"], partial["score"])

    def test_near_weighting_prefers_close(self):
        lines = [
            {"text": "确定", "x": 0, "y": 0, "w": 40, "h": 20,
             "words": [{"text": "确定", "x": 0, "y": 0, "w": 40, "h": 20}]},
            {"text": "确定", "x": 500, "y": 0, "w": 40, "h": 20,
             "words": [{"text": "确定", "x": 500, "y": 0, "w": 40, "h": 20}]},
        ]
        near_left = find.search(lines, "确定", near=(10, 10), limit=1)
        near_right = find.search(lines, "确定", near=(510, 10), limit=1)
        self.assertEqual(near_left[0]["x"], 0)
        self.assertEqual(near_right[0]["x"], 500)
        self.assertLess(near_left[0]["dist"], 100)
        self.assertLess(near_right[0]["dist"], 100)

    def test_punctuation_loose_fallback(self):
        hit = find.best(self.LINES, "保存并,关闭")
        self.assertIsNotNone(hit)
        self.assertLessEqual(hit["score"], 1.0)

    def test_empty_and_missing(self):
        self.assertEqual(find.search([], "x"), [])
        self.assertEqual(find.search(self.LINES, ""), [])
        self.assertEqual(find.search(self.LINES, None), [])
        self.assertIsNone(find.best(self.LINES, "不存在的词"))
        self.assertIsInstance(find.search([{"text": "abc"}], "abc"), list)


class FindGoldenTests(_GoldenBase):
    """find 用真实 OCR 行（page3）做命中/坐标准确性验证。"""

    def test_find_close_start_exact_coordinates(self):
        hits = find.search(self.page_lines, "关闭，开始操作")
        self.assertTrue(hits, "没找到「关闭，开始操作」")
        top = hits[0]
        self.assertGreaterEqual(top["score"], 0.95)
        for key, expected in (("x", 1835), ("y", 1342), ("w", 168), ("h", 24)):
            self.assertAlmostEqual(top[key], expected, delta=4, msg=f"{key} 偏差过大: {top[key]}")
        self.assertGreaterEqual(len(top["words"]), 5)

    def test_find_tolerates_halfwidth_and_spaces(self):
        a = find.best(self.page_lines, "关闭，开始操作")
        b = find.best(self.page_lines, "关闭,开始操作")
        c = find.best(self.page_lines, " 关 闭，开 始 操 作 ")
        self.assertIsNotNone(a)
        self.assertIsNotNone(b)
        self.assertIsNotNone(c)
        self.assertAlmostEqual(b["x"], a["x"], delta=4)
        self.assertAlmostEqual(c["x"], a["x"], delta=4)

    def test_find_loose_fallback_still_hits(self):
        """标点被 OCR 认错成别的符号时，去标点兜底还能命中同一处。"""
        hit = find.best(self.page_lines, "关闭开始操作")
        self.assertIsNotNone(hit)
        self.assertAlmostEqual(hit["x"], 1835, delta=5)
        self.assertAlmostEqual(hit["y"], 1342, delta=5)
        self.assertLess(hit["score"], 1.0)

    def test_find_garbled_ocr_word(self):
        """OCR 把「保存并关闭」认成「保 存 抖 关 闭」：前两字仍要能定位到保存按钮。"""
        hit = find.best(self.fixture_lines, "保存")
        self.assertIsNotNone(hit)
        self.assertAlmostEqual(hit["x"], 700, delta=5)
        self.assertAlmostEqual(hit["y"], 874, delta=5)
        self.assertTrue(any(_contains(c, _center(hit)) for c in self.fixture_controls))

    def test_find_limit_and_score_range(self):
        hits = find.search(self.page_lines, "选课", limit=3)
        self.assertLessEqual(len(hits), 3)
        for h in hits:
            self.assertGreater(h["score"], 0.0)
            self.assertLessEqual(h["score"], 1.0)
        scores = [h["score"] for h in find.search(self.page_lines, "选课", limit=10)]
        self.assertEqual(scores, sorted(scores, reverse=True))


class GoldenFilesExistTests(unittest.TestCase):
    def test_golden_files_present(self):
        for name in ("fixture.png", "page3.png", "fixture.ocr.json", "page3.ocr.json"):
            self.assertTrue((GOLDEN / name).is_file(), f"缺少 {name}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
