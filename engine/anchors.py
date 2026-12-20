"""dsh-cu-lens · 视觉锚点（patch anchoring，PROTOCOL 增补能力）。

设计要点
--------
- 锚点 = 记住目标「长什么样」：从某帧裁一小块灰度像素当模板，之后在新帧里按**外观**重新定位。
- 只依赖 numpy + Pillow：互相关用 ``np.fft.rfft2``，局部均值/方差用积分图，
  算 ZNCC（零均值归一化互相关）分数图；**不做**滑动窗口暴力（大图会卡死）。
- 多尺度：缩放**模板**（不缩放整张搜索图），逐档取分；默认 0.9 / 1.0 / 1.1。
- 分数值域 [-1,1]：1.0 = 像素级相同，0 ≈ 无关，负值 = 反相关。
  ``min_score`` 只用于过滤 ``matches``；没命中时 ``best=None``。

坐标约定
--------
- 所有输入/输出坐标都是**所传入图像自身的像素坐标**（若调用方传的是缩放到 1440 宽的处理图，
  返回的就是该处理图的坐标）。本模块**不做**屏幕/物理像素换算，换算由调用方负责。
- ``region`` 是同一坐标系下的搜索窗口 ``{x,y,w,h}``；缺省整图。
- 命中框 ``{x,y,w,h}`` 是模板在**该帧**占据的矩形：``w/h`` 随匹配尺度缩放
  （scale=1.0 时等于模板宽高）。

已知限制
--------
- **跨尺度不可靠**：模板与搜索图尺度差 10% 且不在 ``scales`` 档位上时，ZNCC 会掉到 0.5 以下
  （实测）。DPI/浏览器缩放变了请重新裁模板。
- 重复元素（多个相同按钮）会给出多个候选，默认按分数、再按距 region 中心近排序；
  需要唯一性时请用 ``region`` 缩小范围。
- 认的是「外观」不是「语义」：字形相同而含义不同的目标无法区分，语义要靠 OCR/上下文。
- 不做旋转/透视不变匹配，不做模板持久化——本模块是纯函数，无全局状态、无文件写入。
"""

from __future__ import annotations

import time
from pathlib import Path

import numpy as np
from PIL import Image

# ---------------------------------------------------------------- 常量

DEFAULT_SCALES = (0.9, 1.0, 1.1)   # 模板缩放档（不缩放搜索图）
DEFAULT_MIN_SCORE = 0.72           # 命中阈值；0.72 在负对照(≈0.35)与同尺度(1.0)之间留足余量
DEFAULT_LIMIT = 5                  # matches 最多返回条数
STILL_PAD_RATIO = 0.6              # still_there 外扩半径 = 0.6 × max(w,h)
STILL_PAD_MIN = 24.0               # 但至少 24px
_MIN_PATCH_SIDE = 2                # 缩放后模板任一边小于它就跳过该档
_MAX_CANDIDATES = 4096             # 单档候选上限（避免低阈值时全图排序）
_EPS = 1e-9


# ---------------------------------------------------------------- 内部工具

def _as_gray_array(value, name: str) -> np.ndarray:
    """把 2D ndarray 校验并转成 float32 灰度；非 2D 抛 TypeError。"""
    if isinstance(value, Image.Image):
        return np.asarray(value.convert("L"), dtype=np.float32)
    if not isinstance(value, np.ndarray):
        raise TypeError(f"{name} 必须是 np.ndarray 或 PIL.Image，收到 {type(value).__name__}")
    if value.ndim != 2:
        raise TypeError(f"{name} 必须是 2D 灰度数组，收到 shape={value.shape}")
    return value.astype(np.float32, copy=False)


def _load_gray(image) -> np.ndarray:
    """PIL.Image / 路径 / ndarray → float32 2D 灰度数组。"""
    if isinstance(image, Image.Image):
        return np.asarray(image.convert("L"), dtype=np.float32)
    if isinstance(image, (str, Path)):
        try:
            with Image.open(image) as im:
                return np.asarray(im.convert("L"), dtype=np.float32)
        except (OSError, ValueError) as exc:
            raise ValueError(f"无法读取图像 {image!r}: {exc}") from exc
    if isinstance(image, np.ndarray):
        if image.ndim == 2:
            return image.astype(np.float32, copy=False)
        if image.ndim == 3 and image.shape[2] in (3, 4):
            return np.asarray(Image.fromarray(image.astype(np.uint8)).convert("L"), dtype=np.float32)
        raise TypeError(f"image 必须是 2D 或 HxWx3/4 数组，收到 shape={image.shape}")
    raise TypeError(f"image 必须是 PIL.Image / 路径 / ndarray，收到 {type(image).__name__}")


def _image_size(image) -> tuple[int, int]:
    """只取尺寸（不转灰度），返回 (H, W)。"""
    if isinstance(image, Image.Image):
        return image.size[1], image.size[0]
    if isinstance(image, (str, Path)):
        try:
            with Image.open(image) as im:
                return im.size[1], im.size[0]
        except (OSError, ValueError) as exc:
            raise ValueError(f"无法读取图像 {image!r}: {exc}") from exc
    if isinstance(image, np.ndarray):
        if image.ndim == 2:
            return image.shape[0], image.shape[1]
        if image.ndim == 3 and image.shape[2] in (3, 4):
            return image.shape[0], image.shape[1]
        raise TypeError(f"image 必须是 2D 或 HxWx3/4 数组，收到 shape={image.shape}")
    raise TypeError(f"image 必须是 PIL.Image / 路径 / ndarray，收到 {type(image).__name__}")


def _crop_gray(image, x0: int, y0: int, x1: int, y1: int) -> np.ndarray:
    """按矩形裁出灰度（先裁后转），float32 2D；矩形须已夹在图内且非空。"""
    box = (int(x0), int(y0), int(x1), int(y1))
    if isinstance(image, Image.Image):
        return np.asarray(image.crop(box).convert("L"), dtype=np.float32)
    if isinstance(image, (str, Path)):
        try:
            with Image.open(image) as im:
                return np.asarray(im.crop(box).convert("L"), dtype=np.float32)
        except (OSError, ValueError) as exc:
            raise ValueError(f"无法读取图像 {image!r}: {exc}") from exc
    part = image[box[1]:box[3], box[0]:box[2]]
    if part.ndim == 2:
        return part.astype(np.float32, copy=False)
    return np.asarray(Image.fromarray(part.astype(np.uint8)).convert("L"), dtype=np.float32)


def _as_patch(patch) -> np.ndarray:
    """模板统一成非空 float32 2D。PIL/3 通道 ndarray 也接受。"""
    arr = _load_gray(patch) if isinstance(patch, (Image.Image, str, Path)) else None
    if arr is None:
        if not isinstance(patch, np.ndarray):
            raise TypeError(f"patch 必须是 PIL.Image 或 ndarray，收到 {type(patch).__name__}")
        if patch.ndim == 2:
            arr = patch.astype(np.float32, copy=False)
        elif patch.ndim == 3 and patch.shape[2] in (3, 4):
            arr = np.asarray(Image.fromarray(patch.astype(np.uint8)).convert("L"), dtype=np.float32)
        else:
            raise TypeError(f"patch 必须是 2D 或 HxWx3/4 数组，收到 shape={patch.shape}")
    if arr.shape[0] < 1 or arr.shape[1] < 1:
        raise ValueError("patch 为空")
    return arr


def _rect(box, what: str = "box") -> tuple[int, int, int, int]:
    """``{x,y,w,h}`` → (x, y, w, h) 整数；缺字段/非数值抛 TypeError，非正宽高抛 ValueError。"""
    if not isinstance(box, dict):
        raise TypeError(f"{what} 必须是 {{x,y,w,h}} 字典，收到 {type(box).__name__}")
    try:
        vals = [box[k] for k in ("x", "y", "w", "h")]
    except KeyError as exc:
        raise ValueError(f"{what} 缺少字段 {exc.args[0]!r}") from exc
    for v in vals:
        if isinstance(v, bool) or not isinstance(v, (int, float, np.integer, np.floating)):
            raise TypeError(f"{what} 的 x/y/w/h 必须是数值，收到 {v!r}")
    x, y, w, h = (int(round(float(v))) for v in vals)
    if w <= 0 or h <= 0:
        raise ValueError(f"{what} 宽高必须为正，收到 w={w} h={h}")
    return x, y, w, h


def _intersect(shape, region):
    """region（可为 None）与图像求交，返回 (x0, y0, x1, y1)，可能退化为空。"""
    H, W = shape
    if region is None:
        return 0, 0, W, H
    x, y, w, h = _rect(region, "region")
    x0 = max(0, x)
    y0 = max(0, y)
    x1 = min(W, x + w)
    y1 = min(H, y + h)
    return x0, y0, x1, y1


def _resize_patch(patch: np.ndarray, width: int, height: int) -> np.ndarray:
    """模板缩放：走 uint8 图（Pillow 双线性），保灰度。"""
    small = Image.fromarray(np.clip(patch, 0, 255).astype(np.uint8))
    return np.asarray(small.resize((int(width), int(height)), Image.BILINEAR), dtype=np.float32)


def _scales(scales) -> tuple[float, ...]:
    if isinstance(scales, (int, float)) and not isinstance(scales, bool):
        scales = (scales,)
    if not isinstance(scales, (list, tuple)) or not scales:
        raise TypeError("scales 必须是非空的可迭代数值序列")
    out = []
    for s in scales:
        if isinstance(s, bool) or not isinstance(s, (int, float, np.integer, np.floating)):
            raise TypeError(f"scales 里必须都是数值，收到 {s!r}")
        s = float(s)
        if not np.isfinite(s) or s <= 0:
            raise ValueError(f"scales 必须为正的有限数，收到 {s!r}")
        out.append(s)
    return tuple(out)


def _threshold(value) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float, np.integer, np.floating)):
        raise TypeError(f"min_score 必须是数值，收到 {value!r}")
    v = float(value)
    if not np.isfinite(v):
        raise ValueError("min_score 必须是有限数")
    return v


# ---------------------------------------------------------------- 核心：ZNCC

def _next_fast_len(n: int) -> int:
    """不小于 n 的最小 5-平滑数（只含因子 2/3/5）。

    ROI 搜索的 FFT 尺寸常是质数（如 263×409），pocketfft 只能退回慢速算法；
    补零到 5-平滑数后结果不变（线性卷积有效区不受补零影响），FFT 快数倍。
    """
    n = max(1, int(n))
    limit = n * 2 + 16
    for m in range(n, limit):
        x = m
        for p in (2, 3, 5):
            while x % p == 0:
                x //= p
        if x == 1:
            return m
    return n


def ncc_map(image_gray: np.ndarray, patch: np.ndarray) -> np.ndarray:
    """valid 区域的 ZNCC 分数图，shape ``(H-M+1, W-N+1)``，值域 [-1,1]。

    - 分数图：``score[y, x]`` = 模板左上角落在 ``(x, y)`` 时的归一化相关系数；
    - 分子：``rfft2`` 互相关（模板翻转），分母：积分图给出每个窗口的 sum / sumsq → std；
    - 方差为 0 的窗口（纯色区）分数记 0（分母≈0 无意义，不参与竞争）。
    - patch 方差为 0 → ValueError；patch 为空 → ValueError；
    - patch 比图大 → 返回空数组 ``(0,0)``（不是错误，交给调用方判断「装不下」）。
    """
    img = _as_gray_array(image_gray, "image_gray")
    pat = _as_gray_array(patch, "patch")
    H, W = img.shape
    M, N = pat.shape
    if M < 1 or N < 1:
        raise ValueError("patch 为空")

    t = pat.astype(np.float64)
    t = t - t.mean()
    t_norm = float(np.sqrt(np.sum(t * t)))
    if t_norm <= _EPS:
        raise ValueError("patch 方差为 0，无法做归一化互相关")

    if M > H or N > W:
        return np.zeros((0, 0), dtype=np.float32)

    # 互相关：conv(image, flip(patch)) 的 valid 区域。FFT 尺寸补零到 5-平滑数。
    fh, fw = H + M - 1, W + N - 1
    ph, pw = _next_fast_len(fh), _next_fast_len(fw)
    fa = np.fft.rfft2(img.astype(np.float64), s=(ph, pw))
    ft = np.fft.rfft2(t[::-1, ::-1], s=(ph, pw))
    conv = np.fft.irfft2(fa * ft, s=(ph, pw))
    corr = conv[M - 1:H, N - 1:W]

    # 积分图：窗口 sum / sumsq
    src = img.astype(np.float64)
    ii = np.zeros((H + 1, W + 1), dtype=np.float64)
    ii[1:, 1:] = np.cumsum(np.cumsum(src, axis=0), axis=1)
    ii2 = np.zeros((H + 1, W + 1), dtype=np.float64)
    ii2[1:, 1:] = np.cumsum(np.cumsum(src * src, axis=0), axis=1)
    s1 = ii[M:, N:] - ii[:-M, N:] - ii[M:, :-N] + ii[:-M, :-N]
    s2 = ii2[M:, N:] - ii2[:-M, N:] - ii2[M:, :-N] + ii2[:-M, :-N]

    n = float(M * N)
    var = np.clip(s2 - s1 * s1 / n, 0.0, None)
    denom = np.sqrt(var) * t_norm
    with np.errstate(divide="ignore", invalid="ignore"):
        score = np.where(denom > _EPS, corr / np.where(denom > _EPS, denom, 1.0), 0.0)
    return np.clip(score, -1.0, 1.0).astype(np.float32)


# ---------------------------------------------------------------- 裁剪 / 哈希

def extract(image, box: dict) -> np.ndarray:
    """按 ``{x,y,w,h}`` 裁出灰度模板（float32，shape=(h', w')）。

    box 超出图外时夹到图内（w/h 相应缩小）；完全落在图外、或宽高非正 → ValueError。
    """
    H, W = _image_size(image)
    x, y, w, h = _rect(box, "box")
    x0 = min(max(0, x), W)
    y0 = min(max(0, y), H)
    x1 = min(W, x + w)
    y1 = min(H, y + h)
    if x1 <= x0 or y1 <= y0:
        raise ValueError(f"box 完全落在图像（{W}x{H}）之外：{box}")
    return np.ascontiguousarray(_crop_gray(image, x0, y0, x1, y1), dtype=np.float32)


def hash_patch(patch) -> str:
    """dHash（64bit）十六进制串；只用于「这两块像不像」的粗判，不用于定位。"""
    pat = _as_patch(patch)
    small = Image.fromarray(np.clip(pat, 0, 255).astype(np.uint8)).resize((9, 8), Image.BILINEAR)
    a = np.asarray(small, dtype=np.int16)
    bits = (a[:, 1:] > a[:, :-1]).ravel()          # 8x8 = 64 bit
    value = 0
    for bit in bits:
        value = (value << 1) | int(bool(bit))
    return f"{value:016x}"


def hamming(a: str, b: str) -> int:
    """两个 dHash 十六进制串的汉明距离（0..64）。"""
    for name, s in (("a", a), ("b", b)):
        if not isinstance(s, str):
            raise TypeError(f"hamming 的 {name} 必须是十六进制字符串，收到 {type(s).__name__}")
    try:
        x = int(a, 16)
        y = int(b, 16)
    except ValueError as exc:
        raise ValueError(f"非法十六进制 dHash：{exc}") from exc
    return int((x ^ y).bit_count())


# ---------------------------------------------------------------- 定位

def _candidates(score: np.ndarray, min_score: float) -> np.ndarray:
    """分数 >= min_score 的候选，按分数降序返回 (score, y, x) 数组。"""
    flat = score.ravel()
    hits = int(np.count_nonzero(flat >= min_score))
    if hits == 0:
        return np.zeros((0, 3), dtype=np.float64)
    if hits > _MAX_CANDIDATES:
        padded = np.where(flat >= min_score, flat, -2.0)
        top = np.argpartition(padded, -_MAX_CANDIDATES)[-_MAX_CANDIDATES:]
        order = top[np.argsort(padded[top])[::-1]]
    else:
        idx = np.flatnonzero(flat >= min_score)
        order = idx[np.argsort(flat[idx])[::-1]]
    ys, xs = np.unravel_index(order, score.shape)
    vals = score[ys, xs]
    return np.stack([vals, ys.astype(np.float64), xs.astype(np.float64)], axis=1)


def locate(image, patch, region=None, scales=DEFAULT_SCALES,
           min_score: float = DEFAULT_MIN_SCORE, limit: int = DEFAULT_LIMIT) -> dict:
    """多尺度定位模板，返回 ``{"matches","best","ms","searched","threshold"}``。

    - ``image``：PIL.Image / 路径 / ndarray（HxW 或 HxWx3）；
    - ``patch``：``extract`` 裁出的灰度模板（ndarray 2D）；
    - ``region``：图像坐标 ``{x,y,w,h}``，None = 整图；与图求交，空交集 → 空结果；
    - ``min_score``：只过滤 ``matches``；``best = matches[0]``，无命中为 None；
    - 排序：score 降序；同分时距 region 中心近的优先；跨尺度重复命中做中心去重
      （中心距 < 0.5×较小边即视为同一目标，保留高分者）；
    - ``matches[i] = {x,y,w,h,score,scale}``，``w/h`` 是该尺度下模板在图中占据的尺寸；
    - 模板（任一模）比搜索区大 → 跳过该档，全部装不下则返回空结果（不抛错）。
    """
    if isinstance(limit, bool) or not isinstance(limit, (int, np.integer)):
        raise TypeError(f"limit 必须是整数，收到 {type(limit).__name__}")
    limit = int(limit)
    if limit < 0:
        raise ValueError("limit 不能为负")
    thr = _threshold(min_score)
    ladder = _scales(scales)

    t0 = time.perf_counter()
    pat = _as_patch(patch)
    M0, N0 = pat.shape

    x0, y0, x1, y1 = _intersect(_image_size(image), region)
    searched = {"x": int(x0), "y": int(y0), "w": int(max(0, x1 - x0)), "h": int(max(0, y1 - y0))}
    result = {"matches": [], "best": None, "ms": 0.0, "searched": searched, "threshold": thr}
    if searched["w"] <= 0 or searched["h"] <= 0:
        result["ms"] = round((time.perf_counter() - t0) * 1000.0, 3)
        return result
    # 纯色模板（方差为 0）：ZNCC 无定义，按「没有命中」返回空结果（PROTOCOL §A.5：
    # 没争取到阈值 → matches:[], best:null），不能把合法调用变成 engine_error。
    if float(np.std(pat.astype(np.float64))) <= _EPS:
        result["ms"] = round((time.perf_counter() - t0) * 1000.0, 3)
        return result

    sub = _crop_gray(image, x0, y0, x1, y1)   # 先裁后转灰度：region 小时省一个数量级
    SH, SW = sub.shape

    raw = []   # (score, x_abs, y_abs, w, h, scale)
    for s in ladder:
        M = int(round(M0 * s))
        N = int(round(N0 * s))
        if M < _MIN_PATCH_SIDE or N < _MIN_PATCH_SIDE:
            continue
        if M > SH or N > SW:
            continue
        p = pat if s == 1.0 else _resize_patch(pat, N, M)
        m = ncc_map(sub, p)
        if m.size == 0:
            continue
        for sc, yy, xx in _candidates(m, thr):
            raw.append((float(sc), int(x0 + xx), int(y0 + yy), N, M, float(s)))

    cx = x0 + searched["w"] / 2.0
    cy = y0 + searched["h"] / 2.0
    raw.sort(key=lambda c: (-c[0], (c[1] + c[3] / 2.0 - cx) ** 2 + (c[2] + c[4] / 2.0 - cy) ** 2))

    kept = []
    for cand in raw:
        sc, px, py, pw, ph, s = cand
        dup = False
        for k in kept:
            if (abs(px - k[1]) < 0.5 * min(pw, k[3])
                    and abs(py - k[2]) < 0.5 * min(ph, k[4])):
                dup = True
                break
        if not dup:
            kept.append(cand)
            if len(kept) >= limit:
                break

    matches = [{"x": px, "y": py, "w": pw, "h": ph, "score": round(sc, 6), "scale": s}
               for sc, px, py, pw, ph, s in kept[:limit]]
    result["matches"] = matches
    result["best"] = dict(matches[0]) if matches else None
    result["ms"] = round((time.perf_counter() - t0) * 1000.0, 3)
    return result


def still_there(image, patch, last_box, tolerance: float = STILL_PAD_MIN,
                min_score: float = DEFAULT_MIN_SCORE) -> dict:
    """在 ``last_box`` 外扩一圈的 ROI 内重新定位，判断「目标还在不在、移没移」。

    - 外扩半径 = ``max(tolerance, 0.6 × max(w,h))``，默认至少 24px；
    - 单尺度（1.0）：动作前后不应变尺度，跨尺度已证实不可靠；
    - 返回 ``{"found","score","box","moved"}``；未命中时 ``box/moved`` 为 None，
      ``score`` 仍是本次最好的分数（便于模型判断「差一点」还是「完全没了」）。
    """
    if isinstance(tolerance, bool) or not isinstance(tolerance, (int, float, np.integer, np.floating)):
        raise TypeError(f"tolerance 必须是数值，收到 {tolerance!r}")
    tol = float(tolerance)
    if not np.isfinite(tol) or tol < 0:
        raise ValueError("tolerance 必须是非负有限数")
    thr = _threshold(min_score)
    x, y, w, h = _rect(last_box, "last_box")

    pad = int(round(max(tol, STILL_PAD_RATIO * max(w, h))))
    region = {"x": x - pad, "y": y - pad, "w": w + 2 * pad, "h": h + 2 * pad}
    res = locate(image, patch, region=region, scales=(1.0,), min_score=-1.0, limit=1)
    best = res["best"]
    score = float(best["score"]) if best else 0.0
    if best is None or score < thr:
        return {"found": False, "score": score, "box": None, "moved": None}
    hit = {"x": int(best["x"]), "y": int(best["y"]), "w": int(best["w"]), "h": int(best["h"])}
    return {"found": True, "score": score, "box": hit,
            "moved": {"dx": hit["x"] - x, "dy": hit["y"] - y}}
