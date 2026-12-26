"""dsh-lens · 控件编号表 / OCR 文本清单 / ix-iy 坐标换算。

PROTOCOL §B marks.py 的契约：
    build(capture_rect, image_size, scale, ocr_lines, controls, max_texts, max_controls)
        -> {"controls": [...], "texts": [...], "marks": [...], "notes": [...]}

职责：
  * 屏幕物理坐标 → 图内坐标：``ix = (x - capture.x) * scale``（**中心点**，即点击位置）；
  * 控件编号 1..N（阅读顺序：按视觉行 → 行内按 x），``marks`` 与 ``controls`` 同源同号；
  * 控件文字归属：与控件重叠最大的 OCR 行文本填空（复选框/按钮/输入框都靠这个说话）；
  * ``texts`` 保留原 OCR 行与 ``words``（词级坐标，供 find 拼框）；
  * ``notes`` 说明截断（max_texts / max_controls）与降级（无 OCR / 无控件 / 已缩放）。

坐标系约定（与 PROTOCOL 一致，**写进 handoff**）：
  ``capture_rect`` 是这次截图在屏幕上的物理像素矩形；``ocr_lines`` 的坐标是截图**源图**物理
  像素（相对截图左上角），因此换 ix/iy 时只减 capture 原点、再乘 scale，不需要额外的 OCR 缩放
  （OCR 内部若曾缩小会在其输出里还原到源图，见 ocr_serve.ps1）。
"""

from __future__ import annotations

import re

# CJK / 全角标点区段（用于去掉 OCR 在汉字之间插的空格）
_CJK = "\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef"
_CJK_GAP = re.compile(r"(?<=[%s])[ \t]+(?=[%s])" % (_CJK, _CJK))


def _num(value, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _rect(item):
    """dict / tuple → (x, y, w, h) 浮点。"""
    if item is None:
        return (0.0, 0.0, 0.0, 0.0)
    if isinstance(item, dict):
        return (_num(item.get("x")), _num(item.get("y")),
                _num(item.get("w")), _num(item.get("h")))
    try:
        return tuple(_num(v) for v in list(item)[:4])  # type: ignore[return-value]
    except TypeError:
        return (0.0, 0.0, 0.0, 0.0)


def _image_size(size) -> tuple[int, int]:
    if isinstance(size, dict):
        return (int(_num(size.get("width", size.get("w")))), int(_num(size.get("height", size.get("h")))))
    if size is None:
        return (0, 0)
    try:
        w, h = list(size)[:2]
        return (int(_num(w)), int(_num(h)))
    except TypeError:
        return (0, 0)


def display_text(s) -> str:
    """OCR 原始文本 → 给模型看的干净文本（去掉汉字之间的多余空格）。"""
    text = str(s or "").replace("\u3000", " ").strip()
    text = re.sub(r"[ \t\r\n]+", " ", text)
    text = _CJK_GAP.sub("", text)
    return text.strip()


def _inter(a, b) -> float:
    ax0, ay0, ax1, ay1 = a[0], a[1], a[0] + a[2], a[1] + a[3]
    bx0, by0, bx1, by1 = b[0], b[1], b[0] + b[2], b[1] + b[3]
    x0, y0 = max(ax0, bx0), max(ay0, by0)
    x1, y1 = min(ax1, bx1), min(ay1, by1)
    if x1 <= x0 or y1 <= y0:
        return 0.0
    return float((x1 - x0) * (y1 - y0))


def _dedupe(controls: list[dict], iou_thr: float = 0.72, contain: float = 0.90) -> list[dict]:
    """大框优先；几乎重合或几乎被大框包含的小框丢弃。"""
    ordered = sorted(controls, key=lambda c: (-(c["w"] * c["h"]), -_num(c.get("border"))))
    kept: list[dict] = []
    for cand in ordered:
        area = cand["w"] * cand["h"]
        if area <= 0:
            continue
        box = (cand["x"], cand["y"], cand["w"], cand["h"])
        dup = False
        for k in kept:
            kbox = (k["x"], k["y"], k["w"], k["h"])
            inter = _inter(box, kbox)
            if inter <= 0:
                continue
            iou = inter / (area + k["w"] * k["h"] - inter)
            if iou >= iou_thr or inter / area >= contain:
                dup = True
                break
        if not dup:
            kept.append(cand)
    return kept


def _reading_order(controls: list[dict], row_overlap: float = 0.6) -> list[dict]:
    """按视觉行分组，行内按 x；避免同一行控件被 1-2px 的 y 差打乱。"""
    if not controls:
        return []
    heights = sorted(c["h"] for c in controls)
    typical_h = heights[len(heights) // 2] if heights else 20.0
    items = sorted(controls, key=lambda c: (c["y"] + c["h"] / 2.0, c["x"]))
    rows: list[dict] = []
    for c in items:
        cy = c["y"] + c["h"] / 2.0
        for row in rows:
            if abs(cy - row["cy"]) <= max(3.0, row_overlap * max(typical_h, row["h"])):
                row["items"].append(c)
                row["cy"] = (row["cy"] * (len(row["items"]) - 1) + cy) / len(row["items"])
                row["h"] = max(row["h"], c["h"])
                break
        else:
            rows.append({"cy": cy, "h": c["h"], "items": [c]})
    out: list[dict] = []
    for row in sorted(rows, key=lambda r: r["cy"]):
        out.extend(sorted(row["items"], key=lambda c: c["x"]))
    return out


def _assign_text(box, lines: list[dict]) -> str:
    """控件文字归属：重叠最大、且行中心落在控件内（或 50% 行面积在控件内）的 OCR 行。"""
    bx, by, bw, bh = box
    best = None
    best_inter = 0.0
    for ln in lines:
        lx, ly, lw, lh = ln["x"], ln["y"], ln["w"], ln["h"]
        inter = _inter(box, (lx, ly, lw, lh))
        if inter <= 0:
            continue
        cx, cy = lx + lw / 2.0, ly + lh / 2.0
        inside = (bx <= cx <= bx + bw) and (by <= cy <= by + bh)
        line_area = max(1.0, lw * lh)
        if not inside and inter / line_area < 0.5:
            continue
        if inter > best_inter:
            best, best_inter = ln, inter
    if best is None:
        return ""
    return display_text(best.get("text"))


def build(capture_rect, image_size, scale, ocr_lines, controls,
          max_texts: int = 80, max_controls: int = 24) -> dict:
    """生成编号表。

    参数：
      capture_rect : 截图矩形（**屏幕物理像素**）{x,y,w,h}
      image_size   : 返回图尺寸 (w, h) 或 {"width","height"}
      scale        : 图宽 / 截图宽（0/None 时自动按 image_size 与 capture_rect 推算）
      ocr_lines    : OCR 行（源图物理像素，相对截图左上角）
      controls     : cv.propose 的候选（同坐标系）
      max_texts    : texts 上限（0/None = 不限）
      max_controls : controls/marks 上限（0/None = 不限）
    """
    notes: list[str] = []
    cap_x, cap_y, cap_w, cap_h = _rect(capture_rect)
    img_w, img_h = _image_size(image_size)
    try:
        scale = float(scale) if scale else 0.0
    except (TypeError, ValueError):
        scale = 0.0
    if scale <= 0:
        scale = (float(img_w) / cap_w) if cap_w > 0 and img_w > 0 else 1.0
    if img_w <= 0 or img_h <= 0:
        img_w = int(round(cap_w * scale)) or img_w
        img_h = int(round(cap_h * scale)) or img_h

    # ---- OCR 行 → texts（屏幕物理坐标 + words）----
    raw_lines = []
    for idx, ln in enumerate(ocr_lines or []):
        if not isinstance(ln, dict):
            continue
        x, y, w, h = _rect(ln)
        text = display_text(ln.get("text"))
        if not text or w <= 0 or h <= 0:
            continue
        words = []
        for wd in ln.get("words") or []:
            if not isinstance(wd, dict):
                continue
            wx, wy, ww, wh = _rect(wd)
            wtext = wd.get("text") or ""
            if not wtext:
                continue
            words.append({"text": str(wtext), "x": int(round(wx)), "y": int(round(wy)),
                          "w": int(round(ww)), "h": int(round(wh))})
        raw_lines.append({"text": text, "x": int(round(x)), "y": int(round(y)),
                          "w": int(round(w)), "h": int(round(h)), "words": words})

    texts = []
    keep_texts = raw_lines
    if max_texts and max_texts > 0 and len(raw_lines) > int(max_texts):
        keep_texts = raw_lines[: int(max_texts)]
        notes.append(f"文本清单已截断：只保留前 {int(max_texts)} 行（共 {len(raw_lines)} 行）；"
                     f"可用 lens_probe(kind=ocr) 或调大 max_texts 取更多")
    for i, ln in enumerate(keep_texts, 1):
        texts.append({"i": i, "text": ln["text"], "x": ln["x"], "y": ln["y"],
                      "w": ln["w"], "h": ln["h"], "words": ln["words"]})

    # ---- 控件：清洗 → 去重 → 上限 → 阅读顺序编号 ----
    cleaned = []
    for item in controls or []:
        if not isinstance(item, dict):
            continue
        x, y, w, h = _rect(item)
        if w < 4 or h < 4:
            continue
        cleaned.append({
            "x": x, "y": y, "w": w, "h": h,
            "border": round(_num(item.get("border")), 3),
            "fill": round(_num(item.get("fill")), 3),
        })
    cleaned = _dedupe(cleaned)
    if max_controls and max_controls > 0 and len(cleaned) > int(max_controls):
        dropped = len(cleaned) - int(max_controls)
        cleaned = sorted(cleaned, key=lambda c: (-(0.7 * c["border"] + 0.3 * c["fill"]),
                                                 -(c["w"] * c["h"])))[: int(max_controls)]
        notes.append(f"控件数超过上限，已丢弃 {dropped} 个较低置信度候选（共 {len(cleaned) + dropped} 个）；"
                     f"可调大 max_controls")
    cleaned = _reading_order(cleaned)

    out_controls = []
    marks = []
    for cid, c in enumerate(cleaned, 1):
        cx = c["x"] + c["w"] / 2.0
        cy = c["y"] + c["h"] / 2.0
        ix = int(round((cx - cap_x) * scale))
        iy = int(round((cy - cap_y) * scale))
        if img_w > 0:
            ix = max(0, min(img_w - 1, ix))
        if img_h > 0:
            iy = max(0, min(img_h - 1, iy))
        text = _assign_text((c["x"], c["y"], c["w"], c["h"]), raw_lines)
        entry = {
            "id": cid, "kind": "control",
            "x": int(round(c["x"])), "y": int(round(c["y"])),
            "w": max(1, int(round(c["w"]))), "h": max(1, int(round(c["h"]))),
            "cx": int(round(cx)), "cy": int(round(cy)),
            "ix": ix, "iy": iy,
            "border": c["border"], "fill": c["fill"],
            "text": text,
        }
        out_controls.append(entry)
        marks.append({"id": cid, "kind": "control", "cx": entry["cx"], "cy": entry["cy"],
                      "ix": ix, "iy": iy, "text": text})

    # ---- 降级 / 缩放说明 ----
    if not raw_lines:
        notes.append("OCR 未识别到文字（或 OCR 不可用）：控件 text 为空，只能按编号/坐标点击")
    if not out_controls:
        notes.append("未检测到视觉控件候选（纯图标按钮、自绘界面可能检不出）；"
                     "请改用 find 按文字定位或 ix/iy / x/y 坐标点击")
    if scale < 0.999:
        notes.append(f"图像已缩放到 {img_w}×{img_h}（scale={round(scale, 4)}）："
                     f"ix/iy 是**图内**坐标，点击换算 ix/scale+capture.x")
    return {"controls": out_controls, "texts": texts, "marks": marks, "notes": notes}


__all__ = ["build", "display_text"]
