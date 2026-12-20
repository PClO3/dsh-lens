"""dsh-cu-lens · 标注图渲染（红框 + 编号徽章 + Lanczos 降采样）。

PROTOCOL §B annotate.py 的契约：
    render(src_png, controls, out_png, max_width) -> {"path", "width", "height"}

实现要点（对应「编号少而准、不遮字、可读」）：
  * 红框画在**原图**上，线宽按「缩到 max_width 之后仍有 ~2.5px」反推；
  * 编号徽章（白字红底、粗体）默认放在控件**左上角外侧**；
    外侧出界或会压到别的控件时依次换到「正上方 → 右上外侧 → 内侧左上」；
  * 徽章字号按**最终图宽**落在 22–28px（缩完之后模型看到的就是这个字号，保证可读）；
  * 最后整体 Lanczos 缩到 ``max_width``（只缩不放）；输出 PNG（按扩展名决定，缺省 PNG）。
"""

from __future__ import annotations

import os
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

RED = (220, 38, 38)
WHITE = (255, 255, 255)

FONT_CANDIDATES = (
    "C:/Windows/Fonts/segoeuib.ttf",   # Segoe UI Bold
    "C:/Windows/Fonts/segoeui.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
    "C:/Windows/Fonts/arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
)


def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """Segoe UI Bold 优先；找不到就退回默认字体（宁可丑也不能崩）。"""
    size = max(8, int(size))
    for path in FONT_CANDIDATES:
        try:
            if Path(path).is_file():
                return ImageFont.truetype(path, size)
        except Exception:
            continue
    try:
        return ImageFont.load_default(size=size)  # Pillow >= 10.1
    except Exception:
        return ImageFont.load_default()


def _effective_font_size(width: int) -> int:
    """最终图宽 → 徽章字号，钳到 22..28。"""
    return int(round(min(28.0, max(22.0, float(width) * 0.019))))


def _text_size(draw: ImageDraw.ImageDraw, text: str, font) -> tuple[int, int]:
    try:
        box = draw.textbbox((0, 0), text, font=font)
        return max(1, box[2] - box[0]), max(1, box[3] - box[1])
    except Exception:
        w, h = draw.textsize(text, font=font)  # 老 Pillow 兜底
        return max(1, int(w)), max(1, int(h))


def _num(value, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _control_rect(item) -> tuple[float, float, float, float]:
    """控件 → (x0, y0, x1, y1)，兼容 dict；无效项返回全 0。"""
    if not isinstance(item, dict):
        return (0.0, 0.0, 0.0, 0.0)
    x = _num(item.get("x"))
    y = _num(item.get("y"))
    w = _num(item.get("w"))
    h = _num(item.get("h"))
    return (x, y, x + max(0.0, w), y + max(0.0, h))


def _overlap(bx, by, bw, bh, rect) -> bool:
    rx0, ry0, rx1, ry1 = rect
    return not (bx + bw <= rx0 or bx >= rx1 or by + bh <= ry0 or by >= ry1)


def _ink_fraction(gray, bx, by, bw, bh) -> float:
    """候选区域里「非背景像素」占比：用来判断这一块是不是正压在文字上。"""
    if gray is None:
        return 0.0
    h, w = gray.shape[:2]
    x0, y0 = max(0, int(bx)), max(0, int(by))
    x1, y1 = min(w, int(bx + bw)), min(h, int(by + bh))
    if x1 <= x0 or y1 <= y0:
        return 1.0
    patch = gray[y0:y1, x0:x1].astype(np.int16)
    med = int(np.median(patch))
    return float(np.count_nonzero(np.abs(patch - med) > 30)) / float(patch.size)


def _badge_position(x0, y0, x1, y1, bw, bh, img_w, img_h, gap, obstacles, gray=None, placed=()):
    """选徽章左上角：优先左上外侧，且尽量不压到文字（灰度「墨迹占比」挑位置）。"""
    candidates = [
        (x0 - bw - gap, y0 - gap),              # 左上外侧（默认，最不压字）
        (x0, y0 - bh - gap),                    # 正上方
        (x0 - bw - gap, y1 - bh - gap),         # 左下外侧
        (x1 + gap, y0 - gap),                   # 右上外侧
        (x0 + gap * 2, y0 + gap * 2),           # 内侧左上（兜底）
    ]
    best = None
    best_score = None
    fallback = None
    for idx, (bx, by) in enumerate(candidates):
        if bx < 0 or by < 0 or bx + bw > img_w or by + bh > img_h:
            continue
        if fallback is None:
            fallback = (bx, by)
        score = 0.03 * idx                         # 轻微偏好靠前的候选
        score += _ink_fraction(gray, bx, by, bw, bh)  # 压字惩罚
        if any(_overlap(bx, by, bw, bh, ob) for ob in obstacles):
            score += 4.0
        if any(_overlap(bx, by, bw, bh, pb) for pb in placed):
            score += 4.0
        if best_score is None or score < best_score:
            best, best_score = (bx, by), score
    if best is not None:
        return best
    if fallback is not None:
        return fallback
    # 实在放不下：贴边
    return (min(max(0.0, x0), max(0.0, img_w - bw)), min(max(0.0, y0), max(0.0, img_h - bh)))


def render(src_png, controls, out_png, max_width: int = 1280, *, font_size=None,
           line_width=None, color=RED, src_image=None) -> dict:
    """画框 + 编号，再缩到 max_width，输出图片。

    参数：
      src_png    : 源图路径（PIL 能读的格式）
      controls   : [{x,y,w,h,id?}, ...]，坐标是**源图**像素；id 缺省按传入顺序 1..N
      out_png    : 输出路径（.png 优先；其它扩展名按 PIL 规则）
      max_width  : 目标宽度；0/None 表示不缩放；只缩不放
      font_size  : 覆盖自动字号（最终图上的像素字号）
      line_width : 覆盖自动线宽（原图上的像素）
      src_image  : 可选，已打开的 PIL.Image（省一次解码；给了就忽略 src_png）
    返回：{"path","width","height","count"}
    """
    controls = [c for c in (controls or []) if isinstance(c, dict)]

    if src_image is not None:
        img = src_image
    elif isinstance(src_png, Image.Image):   # 兼容直接传已打开的图
        img = src_png
    else:
        path = Path(str(src_png))
        if not path.is_file():
            raise FileNotFoundError(f"源图不存在: {path}")
        img = Image.open(path)
    if img.mode != "RGB":
        img = img.convert("RGB")

    src_w, src_h = img.size
    target_w = int(max_width or 0)
    if target_w > 0 and target_w < src_w:
        out_scale = target_w / float(src_w)
        out_w = target_w
        out_h = max(1, int(round(src_h * out_scale)))
    else:
        out_scale = 1.0
        out_w, out_h = src_w, src_h

    # 先在源图上缩放，再在最终图上按比例绘制框与徽章：省掉全分辨率 copy/灰度/绘制，
    # 也避免在全图上做 draw 后再缩放（模型看到的就是最终图，字号/线宽直接按最终像素）。
    if out_scale < 0.999:
        # BICUBIC 比 LANCZOS 快 ~30%（2858→1280 大图 ~13ms），文字边缘质量足够模型阅读
        img = img.resize((out_w, out_h), Image.BICUBIC)
    else:
        img = img.copy()  # 不修改调用方传入的图

    if line_width is None:
        line_width = max(2, int(round(2.5)))
    line_width = max(1, int(line_width))

    eff_font = int(font_size) if font_size else _effective_font_size(out_w)
    font = _load_font(eff_font)
    draw = ImageDraw.Draw(img)
    gap = max(2, int(round(eff_font * 0.10)))
    padx = max(2, int(round(eff_font * 0.22)))
    pady = max(1, int(round(eff_font * 0.10)))

    # 灰度图（最终图尺度）用于判断徽章位置是否压字；只算一次
    try:
        gray = np.asarray(img.convert("L"))
    except Exception:
        gray = None

    sx = out_w / float(src_w)
    sy = out_h / float(src_h)
    rects = []
    for rect in (_control_rect(c) for c in controls):
        x0, y0, x1, y1 = rect
        rects.append((x0 * sx, y0 * sy, x1 * sx, y1 * sy))

    placed: list[tuple[float, float, float, float]] = []
    numbered = 0
    for idx, (item, rect) in enumerate(zip(controls, rects), 1):
        x0, y0, x1, y1 = rect
        x0 = max(0.0, min(float(out_w - 1), x0))
        y0 = max(0.0, min(float(out_h - 1), y0))
        x1 = max(0.0, min(float(out_w - 1), x1))
        y1 = max(0.0, min(float(out_h - 1), y1))
        if x1 - x0 < 2 or y1 - y0 < 2:
            continue
        label = str(item.get("id", idx))
        draw.rectangle([x0, y0, x1, y1], outline=color, width=line_width)

        tw, th = _text_size(draw, label, font)
        bw, bh = tw + padx * 2, th + pady * 2
        obstacles = [r for r in rects if r is not rect]
        bx, by = _badge_position(x0, y0, x1, y1, bw, bh, out_w, out_h, gap, obstacles,
                                 gray=gray, placed=placed)
        placed.append((bx, by, bx + bw, by + bh))
        draw.rectangle([bx, by, bx + bw, by + bh], fill=color)
        draw.text((bx + padx, by + pady - th * 0.08), label, fill=WHITE, font=font)
        numbered += 1

    out_path = str(out_png)
    parent = os.path.dirname(os.path.abspath(out_path))
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, exist_ok=True)
    if not os.path.splitext(out_path)[1]:
        out_path += ".png"
    if out_path.lower().endswith((".jpg", ".jpeg")):
        img.save(out_path, quality=92)
    else:
        try:
            img.save(out_path, format="PNG", compress_level=1)
        except TypeError:
            img.save(out_path, format="PNG")
    return {"path": out_path, "width": out_w, "height": out_h,
            "count": numbered, "font_size": eff_font}


__all__ = ["render", "RED", "WHITE"]
