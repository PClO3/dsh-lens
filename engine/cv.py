"""dsh-cu-lens · 视觉控件候选检测（纯 numpy + Pillow，不依赖 OpenCV / scipy）。

PROTOCOL §B cv.py 的契约：
    propose(image, max_controls=24) -> [{"x","y","w","h","border","fill"}, ...]
    * ``image``   : PIL.Image（截图原图，窗口 client 或整窗）
    * 返回坐标    : **原图像素坐标**（检测在降采样图上做，结果等比还原）
    * ``border``  : 0..1，四边「边框直边」覆盖率（越大越像矩形控件边框）
    * ``fill``    : 0..1，控件内部主色占比（越大越像纯色块/输入框底）

算法（流水线）：
  1. 降采样到宽 ≤ ``max_detect_width``（默认 1600，BOX 采样，抗锯齿、无振铃）；
  2. 灰度 + 一阶中心差分取最大梯度 → 边缘强度；
  3. 阈值 + 1 次十字膨胀 → 行 run 并查集连通域（numpy 只做「行内 run」，纯 Python 做 run 合并）；
  4. 每个连通域 bbox 计算四边覆盖率：像素覆盖率 0.35 + **最长连续边** 0.65。
     文字笔画的「伪边框」覆盖率不低，但最长连续边很短 → 这是控件与文字的主要区分点；
  5. 尺寸 / 长宽比 / 边框 / 填充率过滤；
  6. OCR 行做「紧贴文字排除」：候选框与 OCR 行几乎等大（或整个落在行内）且边框不够硬 → 判为文字；
  7. 去重（包含 / IoU）、置信度截断到 ``max_controls``、按阅读顺序（行 → 列）排序。

设计取舍（写进交付说明）：
  * 纯图标按钮（无边框、纯字形/图形）通常检不出 —— 这是像素路线的天然短板，CPU 端不做图标分类。
  * 大面积容器（面板 / 对话框 / 白底卡片）会被 ``max_area_frac`` 主动丢弃：把整块容器编号没有点击价值。
  * 圆角/虚线边框靠「像素覆盖率 + 最长连续边」折中，阈值偏保守（宁可少编号，不可乱编号）。
"""

from __future__ import annotations

import math

import numpy as np
from PIL import Image

# ---------------------------------------------------------------------------
# 可调参数（测试与集成方都用默认值；不要从外部随手改，改前先跑 test_vision.py）
# ---------------------------------------------------------------------------
PARAMS = {
    # 检测尺度
    "max_detect_width": 1600,
    "edge_thresh": 9,
    "dilate": 1,
    # 检测尺度下的尺寸下限（再小就只是字形/图标碎块了）
    "min_w_det": 18,
    "min_h_det": 11,
    # 原图尺度下的尺寸下限（编号后点击面积太小的控件没有意义）
    "min_w_full": 24.0,
    "min_h_full": 14.0,
    # 面积 / 比例上限
    "max_area_frac": 0.15,   # 超过图像面积 15% 的框 → 面板/背景，不是控件
    "max_w_frac": 0.85,
    "max_h_frac": 0.90,
    "min_aspect": 0.08,
    "max_aspect": 14.0,
    # 边框 / 填充率
    "border_min": 0.66,
    "fill_min": 0.30,
    # 紧贴文字排除
    "text_tight_pad": 8.0,     # 原图像素：框比 OCR 行最多外扩这么多 → 视为「文字本身」
    "text_contain": 0.50,      # 框面积被 OCR 行（并集）覆盖的比例阈值
    "square_border": 0.82,     # 小方块（复选框/单选）的边框逃逸阈值
    # 去重
    "dedupe_iou": 0.72,
    "dedupe_contain": 0.88,
    # 容器抑制：面积够大、且至少包住 N 个更小候选的大框视为面板/卡片，不编号
    "container_min_area_frac": 0.02,
    "container_min_children": 2,
    "container_child_inside": 0.60,
    # 阅读顺序分行
    "row_overlap": 0.6,
}


# ---------------------------------------------------------------------------
# 基础图像算子
# ---------------------------------------------------------------------------
def _edge_map(gray: np.ndarray) -> np.ndarray:
    """一阶中心差分（±1 邻域）的最大梯度，int16，尺寸不变。"""
    g = gray.astype(np.int16, copy=False)
    gx = np.zeros_like(g)
    gy = np.zeros_like(g)
    if g.shape[1] > 2:
        gx[:, 1:-1] = np.abs(g[:, 2:] - g[:, :-2])
    if g.shape[0] > 2:
        gy[1:-1, :] = np.abs(g[2:, :] - g[:-2, :])
    return np.maximum(gx, gy)


def _dilate(mask: np.ndarray, k: int = 1) -> np.ndarray:
    """4 邻域膨胀 k 次（十字结构，numpy 位移实现）。"""
    m = mask
    for _ in range(max(0, int(k))):
        m2 = m.copy()
        m2[1:, :] |= m[:-1, :]
        m2[:-1, :] |= m[1:, :]
        m2[:, 1:] |= m[:, :-1]
        m2[:, :-1] |= m[:, 1:]
        m = m2
    return m


def _row_runs(row: np.ndarray):
    """返回一行 True 的连续段 [start, end) 数组。"""
    d = np.diff(np.concatenate(([0], row.view(np.int8), [0])))
    return np.flatnonzero(d == 1), np.flatnonzero(d == -1)


def _components(mask: np.ndarray):
    """4 连通域。行 run + 并查集（只 union 上一行与其重叠的 run）。

    返回 [(x0, y0, x1, y1, pixels), ...]，坐标半开区间；x1/y1 为 exclusive。
    一次性向量化提取全部行的 run（避免逐行 np.diff/concatenate），再做两指针合并。
    """
    h, w = mask.shape
    padded = np.zeros((h, w + 2), dtype=np.int8)
    padded[:, 1:-1] = mask
    d = np.diff(padded, axis=1)
    sy, sx = np.nonzero(d == 1)
    ey, ex = np.nonzero(d == -1)
    n_runs = int(sy.size)
    if n_runs == 0:
        return []
    parent: list[int] = []

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    runs: list[tuple[int, int, int, int]] = []  # (y, x0, x1, id)
    prev: list[tuple[int, int, int]] = []       # (x0, x1, id)
    cur: list[tuple[int, int, int]] = []
    cur_y = -1
    prev_y = -1
    sx_list = sx.tolist()
    ex_list = ex.tolist()
    sy_list = sy.tolist()

    def flush_row():
        nonlocal prev, cur, prev_y
        if cur:
            i = j = 0
            ncur = len(cur)
            nprev = len(prev)
            while i < ncur and j < nprev:
                cs, ce, cid = cur[i]
                ps, pe, pid = prev[j]
                if ps < ce and cs < pe:
                    union(pid, cid)
                if pe <= ce:
                    j += 1
                else:
                    i += 1
            prev = cur
            prev_y = cur_y
            cur = []

    for k in range(n_runs):
        y = sy_list[k]
        if y != cur_y:
            flush_row()
            if y != prev_y + 1:
                prev = []
            cur_y = y
        rid = len(parent)
        parent.append(rid)
        s = sx_list[k]
        e = ex_list[k]
        cur.append((s, e, rid))
        runs.append((y, s, e, rid))
    flush_row()

    boxes: dict[int, list[int]] = {}
    for y, s, e, rid in runs:
        r = find(rid)
        b = boxes.get(r)
        if b is None:
            boxes[r] = [s, y, e, y + 1, e - s]
        else:
            if s < b[0]:
                b[0] = s
            if y < b[1]:
                b[1] = y
            if e > b[2]:
                b[2] = e
            if y + 1 > b[3]:
                b[3] = y + 1
            b[4] += e - s
    return [(b[0], b[1], b[2], b[3], b[4]) for b in boxes.values()]


def _longest_run(flags: np.ndarray) -> int:
    """bool 数组中 True 的最长连续段长度。"""
    a = np.asarray(flags, dtype=bool)
    if a.size == 0:
        return 0
    # 小数组上 Python 层的 bytes.split 比多次 numpy 拼接/差分快一个数量级。
    raw = a.astype(np.uint8).tobytes()
    return max(map(len, raw.split(b"\x00")))


def _side_score(flags: np.ndarray) -> float:
    """单边得分 = 0.35 * 像素覆盖率 + 0.65 * 最长连续段占比。

    文字字形在边框带上是「点状」的：覆盖率可能到 0.5+，但最长连续段往往 < 0.4。
    直边框/色块边界是「线状」的：两者都接近 1。
    """
    n = int(flags.size)
    if n == 0:
        return 0.0
    cover = float(np.count_nonzero(flags)) / n
    run = float(_longest_run(flags)) / n
    return 0.35 * cover + 0.65 * run


def _border_score(edge: np.ndarray, x0: int, y0: int, x1: int, y1: int, band: int = 2) -> float:
    """四边（top/bottom/left/right）直边得分均值。坐标半开区间。"""
    h, w = edge.shape
    x0c, y0c = max(0, x0), max(0, y0)
    x1c, y1c = min(w, x1), min(h, y1)
    if x1c - x0c < 4 or y1c - y0c < 4:
        return 0.0
    inner_x = slice(x0c, x1c)
    inner_y = slice(y0c, y1c)
    top_band = edge[max(0, y0c - band):min(h, y0c + band + 1), inner_x]
    bot_band = edge[max(0, y1c - band):min(h, y1c + band + 1), inner_x]
    left_band = edge[inner_y, max(0, x0c - band):min(w, x0c + band + 1)]
    right_band = edge[inner_y, max(0, x1c - band):min(w, x1c + band + 1)]
    scores = [
        _side_score(top_band.any(axis=0) if top_band.size else np.zeros(0, bool)),
        _side_score(bot_band.any(axis=0) if bot_band.size else np.zeros(0, bool)),
        _side_score(left_band.any(axis=1) if left_band.size else np.zeros(0, bool)),
        _side_score(right_band.any(axis=1) if right_band.size else np.zeros(0, bool)),
    ]
    return float(sum(scores) / 4.0)


def _fill_fraction(rgb: np.ndarray, x0: int, y0: int, x1: int, y1: int, inset: int = 2) -> float:
    """内部主色占比：RGB 各取高 4 bit 量化后最大桶占全部像素的比例。"""
    h, w = rgb.shape[:2]
    ix0, iy0 = max(0, x0 + inset), max(0, y0 + inset)
    ix1, iy1 = min(w, x1 - inset), min(h, y1 - inset)
    if ix1 - ix0 < 1 or iy1 - iy0 < 1:
        ix0, iy0, ix1, iy1 = max(0, x0), max(0, y0), min(w, x1), min(h, y1)
    if ix1 - ix0 < 1 or iy1 - iy0 < 1:
        return 0.0
    patch = rgb[iy0:iy1, ix0:ix1].reshape(-1, 3).astype(np.int32)
    q = (patch[:, 0] >> 4) * 256 + (patch[:, 1] >> 4) * 16 + (patch[:, 2] >> 4)
    counts = np.bincount(q, minlength=4096)
    return float(counts.max()) / float(patch.shape[0])


# ---------------------------------------------------------------------------
# 矩形工具
# ---------------------------------------------------------------------------
def _inter(a, b) -> float:
    x0 = max(a[0], b[0])
    y0 = max(a[1], b[1])
    x1 = min(a[2], b[2])
    y1 = min(a[3], b[3])
    if x1 <= x0 or y1 <= y0:
        return 0.0
    return float((x1 - x0) * (y1 - y0))


def _iou(a, b) -> float:
    inter = _inter(a, b)
    if inter <= 0:
        return 0.0
    area_a = float((a[2] - a[0]) * (a[3] - a[1]))
    area_b = float((b[2] - b[0]) * (b[3] - b[1]))
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


def _rect_of(item) -> tuple[float, float, float, float]:
    """把 {x,y,w,h} 或 (x,y,w,h) 统一成 (x0,y0,x1,y1)。"""
    if item is None:
        return (0.0, 0.0, 0.0, 0.0)
    if isinstance(item, dict):
        x = float(item.get("x", 0) or 0)
        y = float(item.get("y", 0) or 0)
        w = float(item.get("w", 0) or 0)
        h = float(item.get("h", 0) or 0)
    else:
        x, y, w, h = (float(v) for v in item[:4])
    return (x, y, x + w, y + h)


# ---------------------------------------------------------------------------
# 文字排除
# ---------------------------------------------------------------------------
def _union_rect(box, line_rects, pad: float = 1.0):
    """与 box 相交的所有 OCR 行框的并集外接矩形；没有相交行返回 None。"""
    x0 = y0 = float("inf")
    x1 = y1 = float("-inf")
    hit = False
    for (lx0, ly0, lx1, ly1) in line_rects:
        if _inter(box, (lx0, ly0, lx1, ly1)) <= 0:
            continue
        hit = True
        x0 = min(x0, lx0 - pad)
        y0 = min(y0, ly0 - pad)
        x1 = max(x1, lx1 + pad)
        y1 = max(y1, ly1 + pad)
    if not hit:
        return None
    return (x0, y0, x1, y1)


def _is_small_square(box, border: float, border_min: float) -> bool:
    """近似正方形的小框（复选框/单选/小图标）——即使被文字行覆盖也不要误删。"""
    bw = box[2] - box[0]
    bh = box[3] - box[1]
    if bw <= 0 or bh <= 0 or bw > 120 or bh > 120:
        return False
    aspect = bw / bh
    return 0.55 <= aspect <= 1.8 and border >= border_min


def _is_text_like(box, line_rects, border: float, tight_pad: float, contain: float,
                  square_border: float) -> bool:
    """候选框是不是「就是这段文字」而不是「包着这段文字的控件」。

    判据：框面积被 OCR 行（并集）覆盖 ≥ contain，且**四边都没有明显余量**
    （框不比文字大 tight_pad 以上；负值表示框落在文字行内部，也是文字碎块）。
      文字碎块：框 == 字形外接框，四周余量 0~3px  → 排除
      控件按钮：文字四周还有按钮内边距（通常 ≥ 8px）→ 保留
      复选框等小方块：即使被行覆盖也保留（``_is_small_square``）
    """
    union = _union_rect(box, line_rects)
    if union is None:
        return False
    box_area = (box[2] - box[0]) * (box[3] - box[1])
    if box_area <= 0:
        return False
    cover = _inter(box, union) / box_area
    if cover < contain:
        return False
    pads = (union[0] - box[0], union[1] - box[1], box[2] - union[2], box[3] - union[3])
    if any(p > tight_pad for p in pads):
        return False                      # 控件比文字大不少 → 这是控件
    return not _is_small_square(box, border, square_border)


# ---------------------------------------------------------------------------
# 排序 / 去重
# ---------------------------------------------------------------------------
def _reading_order(boxes: list[dict], row_overlap: float = 0.6) -> list[dict]:
    """按「视觉行」分组，行内按 x。避免同一行控件被 y 的细微差异打乱。"""
    if not boxes:
        return []
    hs = [b["h"] for b in boxes]
    typical_h = float(np.median(hs)) if hs else 20.0
    boxes = sorted(boxes, key=lambda b: (b["y"] + b["h"] / 2.0, b["x"]))
    rows: list[dict] = []
    for b in boxes:
        cy = b["y"] + b["h"] / 2.0
        placed = False
        for row in rows:
            if abs(cy - row["cy"]) <= max(3.0, row_overlap * max(typical_h, row["h"])):
                row["items"].append(b)
                row["cy"] = (row["cy"] * (len(row["items"]) - 1) + cy) / len(row["items"])
                row["h"] = max(row["h"], b["h"])
                placed = True
                break
        if not placed:
            rows.append({"cy": cy, "h": b["h"], "items": [b]})
    out: list[dict] = []
    for row in sorted(rows, key=lambda r: r["cy"]):
        out.extend(sorted(row["items"], key=lambda b: b["x"]))
    return out


def _suppress_containers(items: list[dict], min_area_frac: float, min_children: int,
                         child_inside: float, full_w: int, full_h: int) -> list[dict]:
    """大框如果刚好是一堆小控件的容器（面板/卡片/对话框），不参与编号。

    只对「面积占比 ≥ min_area_frac」的大框生效，避免误伤数字框这类含子按钮的控件。
    """
    if not items:
        return []
    img_area = float(full_w * full_h)
    boxes = [(b["x"], b["y"], b["x"] + b["w"], b["y"] + b["h"]) for b in items]
    kept = []
    for i, b in enumerate(items):
        area = float(b["w"] * b["h"])
        if area < min_area_frac * img_area:
            kept.append(b)
            continue
        children = 0
        for j, other in enumerate(boxes):
            if i == j:
                continue
            oa = float((other[2] - other[0]) * (other[3] - other[1]))
            if oa <= 0 or oa >= area:
                continue
            if _inter(boxes[i], other) / oa >= child_inside:
                children += 1
        if children >= min_children:
            continue
        kept.append(b)
    return kept


def _dedupe(items: list[dict], iou_thr: float, contain_thr: float) -> list[dict]:
    """大框优先；几乎重合（IoU）或几乎被大框包含的小框丢弃。"""
    items = sorted(items, key=lambda b: (-(b["w"] * b["h"]), -b["border"]))
    kept: list[dict] = []
    for b in items:
        box = (b["x"], b["y"], b["x"] + b["w"], b["y"] + b["h"])
        area = b["w"] * b["h"]
        dup = False
        for k in kept:
            kbox = (k["x"], k["y"], k["x"] + k["w"], k["y"] + k["h"])
            if _iou(box, kbox) >= iou_thr:
                dup = True
                break
            if _inter(box, kbox) / area >= contain_thr:
                dup = True
                break
        if not dup:
            kept.append(b)
    return kept


# ---------------------------------------------------------------------------
# 主函数
# ---------------------------------------------------------------------------
def detect(image, **overrides) -> dict:
    """控件检测第一阶段：只依赖图像，不依赖 OCR 结果。

    返回 ``{"candidates": [...], "width": W, "height": H, "params": p}``。
    与 :func:`finalize` 拆开是为了让调用方（server 的截图分析管线）能把这段
    纯图像计算与 OCR 子进程调用并行，同时保持最终结果与 :func:`propose` 完全一致。
    """
    p = dict(PARAMS)
    p.update({k: v for k, v in overrides.items() if v is not None})
    empty = {"candidates": [], "width": 0, "height": 0, "params": p}
    if isinstance(image, np.ndarray):
        img = Image.fromarray(image if image.ndim == 2 else image[:, :, :3].astype(np.uint8))
    else:
        img = image
    if img is None:
        return empty
    if img.mode not in ("RGB", "L", "RGBA"):
        img = img.convert("RGB")
    if img.mode == "RGBA":
        img = img.convert("RGB")
    full_w, full_h = img.size
    if full_w < 32 or full_h < 32:
        return empty

    max_det_w = int(p["max_detect_width"] or 1600)
    scale = min(1.0, float(max_det_w) / float(full_w))
    det_w = max(1, int(round(full_w * scale)))
    det_h = max(1, int(round(full_h * scale)))
    if scale < 0.999:
        small = img.resize((det_w, det_h), Image.BOX)
    else:
        small = img
    rgb = np.asarray(small if small.mode == "RGB" else small.convert("RGB"))
    gray = np.asarray(small if small.mode == "L" else small.convert("L"))

    edge = _edge_map(gray)
    mask = _dilate(edge > int(p["edge_thresh"]), int(p["dilate"]))
    comps = _components(mask)

    dil = int(p["dilate"])
    min_w_det, min_h_det = int(p["min_w_det"]), int(p["min_h_det"])
    min_w_full, min_h_full = float(p["min_w_full"]), float(p["min_h_full"])
    max_area = float(p["max_area_frac"]) * det_w * det_h
    min_aspect, max_aspect = float(p["min_aspect"]), float(p["max_aspect"])
    border_min, fill_min = float(p["border_min"]), float(p["fill_min"])

    raw: list[dict] = []
    for (cx0, cy0, cx1, cy1, _cnt) in comps:
        # 膨胀带来的 1px 外扩：先收回，避免框比真实边框大
        x0, y0, x1, y1 = cx0 + dil, cy0 + dil, cx1 - dil, cy1 - dil
        bw, bh = x1 - x0, y1 - y0
        if bw < min_w_det or bh < min_h_det:
            continue
        if bw * bh > max_area:
            continue
        if bw > p["max_w_frac"] * det_w or bh > p["max_h_frac"] * det_h:
            continue
        aspect = bw / float(max(1, bh))
        if aspect < min_aspect or aspect > max_aspect:
            continue
        border = _border_score(edge, x0, y0, x1, y1)
        if border < border_min:
            continue
        fill = _fill_fraction(rgb, x0, y0, x1, y1)
        if fill < fill_min:
            continue
        # 还原到原图坐标
        fx0 = x0 / scale
        fy0 = y0 / scale
        fx1 = x1 / scale
        fy1 = y1 / scale
        if (fx1 - fx0) < min_w_full or (fy1 - fy0) < min_h_full:
            continue
        raw.append({
            "x": int(round(fx0)),
            "y": int(round(fy0)),
            "w": max(1, int(round(fx1 - fx0))),
            "h": max(1, int(round(fy1 - fy0))),
            "border": round(border, 3),
            "fill": round(fill, 3),
        })
    return {"candidates": raw, "width": int(full_w), "height": int(full_h), "params": p}


def finalize(detected: dict, ocr_lines=None, max_controls: int = 24, **overrides) -> list[dict]:
    """控件检测第二阶段：文字排除、去重、容器抑制、阅读顺序与编号。"""
    detected = detected if isinstance(detected, dict) else {}
    p = dict(detected.get("params") or PARAMS)
    p.update({k: v for k, v in overrides.items() if v is not None})
    raw_in = detected.get("candidates") or []
    raw = [dict(b) for b in raw_in if isinstance(b, dict)]
    if not raw:
        return []
    full_w = int(detected.get("width") or 0)
    full_h = int(detected.get("height") or 0)

    # 紧贴文字排除（坐标都在原图空间）
    if ocr_lines:
        line_rects = [_rect_of(it) for it in ocr_lines if it]
        line_rects = [r for r in line_rects if r[2] > r[0] and r[3] > r[1]]
        if line_rects:
            kept = []
            tight_pad = float(p["text_tight_pad"])
            contain = float(p["text_contain"])
            square_border = float(p["square_border"])
            for b in raw:
                box = (b["x"], b["y"], b["x"] + b["w"], b["y"] + b["h"])
                if _is_text_like(box, line_rects, b["border"], tight_pad, contain, square_border):
                    continue
                kept.append(b)
            raw = kept

    out = _dedupe(raw, float(p["dedupe_iou"]), float(p["dedupe_contain"]))
    out = _suppress_containers(out, float(p["container_min_area_frac"]),
                               int(p["container_min_children"]),
                               float(p["container_child_inside"]), full_w, full_h)
    out = _reading_order(out, float(p["row_overlap"]))
    if max_controls and max_controls > 0 and len(out) > int(max_controls):
        # 超限时按「边框硬度 + 填充率」挑更可信的，再回到阅读顺序
        ranked = sorted(out, key=lambda b: (-(0.7 * b["border"] + 0.3 * b["fill"]),
                                            -(b["w"] * b["h"])))[: int(max_controls)]
        out = _reading_order(ranked, float(p["row_overlap"]))
    for i, b in enumerate(out, 1):
        b["id"] = i
    return out


def propose(image, max_controls: int = 24, ocr_lines=None, **overrides) -> list[dict]:
    """给出控件候选框（原图坐标，按阅读顺序排序）。

    参数：
      image        : PIL.Image，或 numpy uint8 (H,W[,3] / 灰度) 数组
      max_controls : 返回上限；<=0 表示不限制
      ocr_lines    : 可选，OCR 行列表（**原图坐标** x/y/w/h + text/words），用于紧贴文字排除
      overrides    : 覆盖 PARAMS 中的任意键（测试/调参用）
    """
    detected = detect(image, **overrides)
    return finalize(detected, ocr_lines=ocr_lines, max_controls=max_controls)


def propose_file(path, max_controls: int = 24, ocr_lines=None, **overrides) -> list[dict]:
    """便捷入口：从 PNG 文件读图再 propose（调试 / 离线样例用）。"""
    with Image.open(path) as im:
        return propose(im, max_controls=max_controls, ocr_lines=ocr_lines, **overrides)


__all__ = ["propose", "propose_file", "detect", "finalize", "PARAMS"]
