"""dsh-cu-lens · 画面快照与比对（PROTOCOL §A.6 / §B vis）。

设计要点
--------
- 快照：任意图（PIL.Image / 路径 / ndarray）→ 灰度、宽 <= 480 的缩略图 + 网格均值。
- 比对：两张快照转成同尺寸灰度缩略图；按 ``grid x grid`` 网格算每格「灰度绝对值差均值」，
  超过 ``CELL_DELTA`` 的格子记为变化格；``ratio = 变化格 / 总格``。
- 三态：``changed=True`` 有差异格；``False`` 没有任何差异格（全帧几乎无差）；
  ``None`` 只在无法比较时（输入缺失/类型不对/空图/读取失败）。绝不用 ``None`` 表达「没变」。
- ``regions``：变化格按「同一行相邻格」合并成矩形，坐标换算回快照所代表的**源图坐标**
  （capture_snapshot 的输入图的像素坐标；若传了 region，则仍是该输入图坐标系）。

VisState（§A.6）
---------------
优先级：env ``CU_LENS_VIS`` > session > global(<home>/vis.json) > default(on)。
对其它模块暴露 ``enabled(session=None) -> bool``；对 ``vis`` op 暴露 ``resolve()``
（带 ``source``）和 ``run(ctx, args)``。
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

import numpy as np
from PIL import Image

# ---------------------------------------------------------------- 常量

THUMB_WIDTH = 480          # 缩略图宽度上限（只缩不放）
DEFAULT_GRID = 32          # 默认 32x32 网格
CELL_DELTA = 6.0           # 单格灰度绝对差均值超过它才算「变化格」
DEFAULT_VIS = True         # 默认开启
_ENV_KEY = "CU_LENS_VIS"

_TRUE = {"1", "on", "true", "yes", "enabled", "开"}
_FALSE = {"0", "off", "false", "no", "disabled", "关"}


# ---------------------------------------------------------------- 快照


def _as_pil(image):
    """把 PIL.Image / 路径 / ndarray 统一成 PIL.Image（RGB/L）。"""
    if isinstance(image, Image.Image):
        return image
    if isinstance(image, (str, bytes, os.PathLike)):
        with Image.open(image) as im:
            return im.copy()
    if isinstance(image, np.ndarray):
        arr = image
        if arr.ndim == 2:
            return Image.fromarray(arr.astype(np.uint8), mode="L")
        if arr.ndim == 3:
            if arr.shape[2] == 4:
                return Image.fromarray(arr.astype(np.uint8), mode="RGBA").convert("RGB")
            return Image.fromarray(arr[:, :, :3].astype(np.uint8), mode="RGB")
        raise TypeError("ndarray 维度不支持: %r" % (arr.shape,))
    raise TypeError("不支持的图像类型: %s" % type(image).__name__)


def _norm_region(region, width, height):
    """region -> 合法 (x, y, w, h)，与图求交；None = 整图。"""
    if region is None:
        return 0, 0, width, height
    if not isinstance(region, dict):
        raise TypeError("region 必须是 {x,y,w,h} 字典")
    try:
        x = int(region.get("x", 0))
        y = int(region.get("y", 0))
        w = int(region.get("w", 0))
        h = int(region.get("h", 0))
    except (TypeError, ValueError) as exc:
        raise ValueError("region 的 x/y/w/h 必须是整数") from exc
    if w <= 0 or h <= 0:
        raise ValueError("region 的 w/h 必须 > 0")
    x0 = max(0, min(width, x))
    y0 = max(0, min(height, y))
    x1 = max(0, min(width, x + w))
    y1 = max(0, min(height, y + h))
    if x1 <= x0 or y1 <= y0:
        raise ValueError("region 与图像没有交集")
    return x0, y0, x1 - x0, y1 - y0


def capture_snapshot(image, region=None):
    """截取一张用于比对的灰度缩略图快照。

    参数
    ----
    image : PIL.Image | str/Path | np.ndarray
        原始图像。路径只读打开，不会修改源文件。
    region : {x,y,w,h} | None
        相对 ``image`` 的裁剪区域（像素，左闭右开）；None 表示整图。

    返回
    ----
    dict:
        ``{"image": ndarray(H,W) uint8, "width", "height",
           "src": {"width","height"}, "region": {x,y,w,h},
           "scale": 缩略图/裁剪区 的缩放比, "thumb_width": THUMB_WIDTH}``
    """
    pil = _as_pil(image)
    src_w, src_h = pil.size
    if src_w <= 0 or src_h <= 0:
        raise ValueError("图像尺寸为空")
    rx, ry, rw, rh = _norm_region(region, src_w, src_h)
    crop = pil if (rx, ry, rw, rh) == (0, 0, src_w, src_h) else pil.crop((rx, ry, rx + rw, ry + rh))
    gray = crop.convert("L")

    thumb_w, thumb_h = gray.size
    if thumb_w > THUMB_WIDTH:
        thumb_h = max(1, int(round(thumb_h * (THUMB_WIDTH / float(thumb_w)))))
        thumb_w = THUMB_WIDTH
        gray = gray.resize((thumb_w, thumb_h), Image.BILINEAR)

    arr = np.asarray(gray, dtype=np.uint8).copy()
    return {
        "image": arr,
        "width": thumb_w,
        "height": thumb_h,
        "src": {"width": src_w, "height": src_h},
        "region": {"x": rx, "y": ry, "w": rw, "h": rh},
        "scale": (rw / float(thumb_w)) if thumb_w else 1.0,
        "thumb_width": THUMB_WIDTH,
    }


def _snapshot_of(obj):
    """把快照/图统一成快照 dict；失败返回 None（交给 diff 走 None 三态）。"""
    if isinstance(obj, dict) and "image" in obj and isinstance(obj.get("image"), np.ndarray):
        snap = obj
        if snap["image"].ndim != 2:
            return None
        return snap
    try:
        return capture_snapshot(obj)
    except Exception:
        return None


def _regions_from_cells(cells, cols, rows, cw, ch, scale, offset_x, offset_y):
    """变化格 -> 合并矩形（按行合并相邻格），坐标回到源图坐标系。"""
    regions = []
    for row in range(rows):
        start = None
        for col in range(cols + 1):
            changed = col < cols and cells[row][col]
            if changed and start is None:
                start = col
            elif not changed and start is not None:
                end = col  # exclusive
                x0 = int(round(offset_x + start * cw * scale))
                y0 = int(round(offset_y + row * ch * scale))
                x1 = int(round(offset_x + end * cw * scale))
                y1 = int(round(offset_y + (row + 1) * ch * scale))
                if x1 > x0 and y1 > y0:
                    regions.append({"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0})
                start = None
    return regions


def _uncomparable(reason):
    return {"changed": None, "ratio": 0.0, "regions": [], "reason": reason,
            "cell_changed": 0, "cell_total": 0,
            "line_changed": False, "strong_pixels": 0}


def diff(a, b, region=None, grid=DEFAULT_GRID):
    """比较两张画面 / 快照。

    参数
    ----
    a, b : 快照 dict（``capture_snapshot`` 返回值）或任意可被 ``capture_snapshot``
        接受的图（PIL / 路径 / ndarray）。允许一方是快照、另一方是原图。
    region : {x,y,w,h} | None
        限制比较区域，坐标与快照的源图坐标系一致。None = 整帧。
        若快照本身已经是裁剪过的，则 region 相对该快照的源图（即裁剪后的图）坐标。
    grid : int
        网格边数（默认 32 = 32x32）。范围 2..128，超界自动夹取。

    返回
    ----
    dict: ``{"changed": bool|None, "ratio": float, "regions": [{"x","y","w","h"}],
    "cell_changed": int, "cell_total": int, "line_changed": bool,
    "strong_pixels": int, "reason": str|None}``
    """
    if a is None or b is None:
        return _uncomparable("缺少可比对的画面")
    if not isinstance(grid, int) or isinstance(grid, bool):
        try:
            grid = int(grid)
        except (TypeError, ValueError):
            grid = DEFAULT_GRID
    grid = max(2, min(128, grid))

    try:
        snap_a = _snapshot_of(a)
        snap_b = _snapshot_of(b)
    except Exception as exc:  # 读取损坏路径等
        return _uncomparable("图像读取失败: %s" % exc)
    if snap_a is None or snap_b is None:
        return _uncomparable("输入不是可比的图像")

    ia, ib = snap_a["image"], snap_b["image"]
    if ia.size == 0 or ib.size == 0:
        return _uncomparable("图像为空")

    # 尺寸不同：把 b 缩到 a 的缩略尺寸（灰度、BILINEAR）
    if ib.shape != ia.shape:
        try:
            ib = np.asarray(
                Image.fromarray(ib, mode="L").resize((ia.shape[1], ia.shape[0]), Image.BILINEAR),
                dtype=np.uint8,
            )
        except Exception as exc:
            return _uncomparable("尺寸归一失败: %s" % exc)

    # region：协议坐标 = 快照的源图坐标系（capture_snapshot 的输入图），映射到缩略图坐标
    h, w = ia.shape
    tx0, ty0, tw, th = 0, 0, w, h
    src_rect = snap_a.get("region")
    src_size = snap_a.get("src")
    have_src = (
        isinstance(src_rect, dict) and isinstance(src_size, dict)
        and int(src_rect.get("w", 0)) > 0 and int(src_rect.get("h", 0)) > 0
        and int(src_size.get("width", 0)) > 0 and int(src_size.get("height", 0)) > 0
    )
    if region is not None:
        if have_src:
            try:
                rx = int(region.get("x", 0))
                ry = int(region.get("y", 0))
                rw = int(region.get("w", 0))
                rh = int(region.get("h", 0))
            except (TypeError, ValueError, AttributeError):
                return _uncomparable("region 不合法")
            if rw <= 0 or rh <= 0:
                return _uncomparable("region 不合法")
            sx0, sy0 = int(src_rect["x"]), int(src_rect["y"])
            sx1, sy1 = sx0 + int(src_rect["w"]), sy0 + int(src_rect["h"])
            ix0, iy0 = max(rx, sx0), max(ry, sy0)
            ix1, iy1 = min(rx + rw, sx1), min(ry + rh, sy1)
            if ix1 <= ix0 or iy1 <= iy0:
                return _uncomparable("region 与快照区域没有交集")
            scale_x = w / float(src_rect["w"])
            scale_y = h / float(src_rect["h"])
            tx0 = int(round((ix0 - sx0) * scale_x))
            ty0 = int(round((iy0 - sy0) * scale_y))
            tx1 = int(round((ix1 - sx0) * scale_x))
            ty1 = int(round((iy1 - sy0) * scale_y))
            tx0 = max(0, min(w - 1, tx0))
            ty0 = max(0, min(h - 1, ty0))
            tx1 = max(tx0 + 1, min(w, tx1))
            ty1 = max(ty0 + 1, min(h, ty1))
            tw, th = tx1 - tx0, ty1 - ty0
        else:
            try:
                tx0, ty0, tw, th = _norm_region(region, w, h)
            except (TypeError, ValueError):
                return _uncomparable("region 不合法")
    if (tx0, ty0, tw, th) != (0, 0, w, h):
        ia = ia[ty0:ty0 + th, tx0:tx0 + tw]
        ib = ib[ty0:ty0 + th, tx0:tx0 + tw]
        h, w = ia.shape
    if h < 1 or w < 1:
        return _uncomparable("比较区域为空")

    # 常见路径：前后帧完全一致（点击没改变画面）。直接返回，省掉整图相减/投影的分配。
    rows = max(1, min(grid, h))
    cols = max(1, min(grid, w))
    total = rows * cols
    if ia.shape == ib.shape and np.array_equal(ia, ib):
        return {
            "changed": False, "ratio": 0.0, "regions": [],
            "cell_changed": 0, "cell_total": total,
            "line_changed": False, "strong_pixels": 0, "reason": None,
        }

    delta = np.abs(np.subtract(ia, ib, dtype=np.int16))

    # 小面积但“成行/成列”的变化（状态栏文字变色、提示条、细边框）在 32×32 格均值里
    # 会被平均掉，实测提交按钮点击后状态栏从 idle 变 SUBMITTED 仍判 changed=false。
    # 行/列投影：同一行（或列）有足够多的强变化像素才算变化；光标移动只有十几像素宽，
    # 单像素噪声只有 1 个，都过不了阈值。
    strong = delta >= 28
    # 去掉比较区域最外 1px：缩小/裁剪时边界会因重采样出现一整列/行的伪变化
    # （实测左半边 region 在黑白交界处被插值出一列 270 个强像素）。
    core = strong[1:-1, 1:-1] if (h > 2 and w > 2) else strong
    strong_pixels = int(core.sum())
    row_hits = core.sum(axis=1)
    col_hits = core.sum(axis=0)
    row_need = max(8, int(round(core.shape[1] * 0.05)))
    col_need = max(8, int(round(core.shape[0] * 0.05)))
    line_changed = bool((row_hits > row_need).any() or (col_hits > col_need).any())

    # 只在缩略图尺寸允许时收缩网格，避免出现 0 宽格子
    ys = np.linspace(0, h, rows + 1).astype(int)
    xs = np.linspace(0, w, cols + 1).astype(int)

    # 向量化格均值：用积分图一次算出全部 rows*cols 格的 delta 和（等价于逐格
    # delta[y0:y1, x0:x1].mean()），替代原先 1024 次 Python 循环 + numpy 切片。
    sat = np.zeros((h + 1, w + 1), dtype=np.int64)
    np.cumsum(delta, axis=0, dtype=np.int64, out=sat[1:, 1:])
    np.cumsum(sat[1:, 1:], axis=1, out=sat[1:, 1:])
    y0s = ys[:-1][:, None]
    y1s = ys[1:][:, None]
    x0s = xs[:-1][None, :]
    x1s = xs[1:][None, :]
    areas = (y1s - y0s) * (x1s - x0s)
    sums = sat[y1s, x1s] - sat[y0s, x1s] - sat[y1s, x0s] + sat[y0s, x0s]
    cell_changed = (areas > 0) & ((sums / np.maximum(areas, 1)) > CELL_DELTA)
    cells = cell_changed.tolist()
    changed_count = int(cell_changed.sum())

    ratio = (changed_count / float(total)) if total else 0.0

    # regions：把缩略图格换算回源图坐标
    scale = snap_a.get("scale") or 1.0
    src_region = snap_a.get("region") if isinstance(snap_a.get("region"), dict) else {"x": 0, "y": 0}
    offset_x = int(src_region.get("x", 0)) + int(round(tx0 * scale))
    offset_y = int(src_region.get("y", 0)) + int(round(ty0 * scale))
    cw = int(xs[1] - xs[0]) if cols else w
    ch = int(ys[1] - ys[0]) if rows else h
    regions = _regions_from_cells(cells, cols, rows, cw, ch, scale, offset_x, offset_y)

    return {
        "changed": bool(changed_count > 0 or line_changed),
        "ratio": round(ratio, 6),
        "regions": regions,
        "cell_changed": changed_count,
        "cell_total": total,
        "line_changed": line_changed,
        "strong_pixels": strong_pixels,
        "reason": None,
    }


# ---------------------------------------------------------------- VisState（§A.6）

def _parse_bool_value(value):
    """把 env/文件里的开关值解析为 bool；不认识返回 None。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        low = value.strip().lower()
        if low in _TRUE:
            return True
        if low in _FALSE:
            return False
    return None


class VisState:
    """视觉比对开关状态。

    - env ``CU_LENS_VIS`` 优先级最高（进程级，只读）。
    - session 级写在内存（server 生命周期内有效）。
    - global 写在 ``<home>/vis.json``。
    - 默认 ``default=True``（可被 config.visDefault 覆盖）。
    """

    def __init__(self, home=None, default=DEFAULT_VIS, session=None):
        self.home = Path(home) if home else None
        self.default = bool(default)
        self.active_session = session or None
        self._session = {}
        self._lock = threading.RLock()
        self._global = None
        self._load_global()

    # -- 文件 -- -------------------------------------------------------
    @property
    def path(self):
        return (self.home / "vis.json") if self.home else None

    def _load_global(self):
        self._global = None
        p = self.path
        if not p:
            return
        try:
            with open(p, "r", encoding="utf-8-sig") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            return
        if isinstance(data, dict):
            val = _parse_bool_value(data.get("enabled"))
            if val is not None:
                self._global = val

    def reload(self):
        with self._lock:
            self._load_global()
        return self

    # -- 查询 -- -------------------------------------------------------
    def resolve(self, session=None):
        """返回 ``{"enabled": bool, "source": "env|session|global|default"}``。

        不传 session 时使用 ``active_session``（引擎进程按会话启动，通常等价于本会话）；
        两者都没有才落到 global/default。
        """
        if session is None:
            session = self.active_session
        with self._lock:
            env_val = _parse_bool_value(os.environ.get(_ENV_KEY))
            if env_val is not None:
                return {"enabled": env_val, "source": "env"}
            if session and session in self._session:
                return {"enabled": bool(self._session[session]), "source": "session"}
            if self._global is not None:
                return {"enabled": bool(self._global), "source": "global"}
            return {"enabled": self.default, "source": "default"}

    def enabled(self, session=None):
        """给其它模块用的布尔快捷方式（actions.py 等）。"""
        return bool(self.resolve(session)["enabled"])

    # actions.py 先找 ``is_enabled``，这里给个别名
    def is_enabled(self, session=None):
        return self.enabled(session)

    def status(self, session=None):
        return self.resolve(session)

    # -- 修改 -- -------------------------------------------------------
    def set(self, action, scope="session", session=None):
        """action=on|off|status；scope=session|all。返回 resolve 结果 + 写入位置。"""
        action = (action or "status").strip().lower()
        scope = (scope or "session").strip().lower()
        if action == "status":
            payload = dict(self.resolve(session))
            payload["scope"] = scope
            return payload
        if action not in ("on", "off"):
            raise ValueError("vis.action 必须是 on|off|status，收到 %r" % (action,))
        value = action == "on"
        if scope in ("all", "global", "file"):
            p = self.path
            if not p:
                raise ValueError("global 作用域需要 home 目录")
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp = p.with_name(p.name + ".tmp")
            data = {
                "enabled": value,
                "updated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            with self._lock:
                with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
                    json.dump(data, fh, ensure_ascii=False, separators=(",", ":"))
                    fh.write("\n")
                os.replace(tmp, p)
                self._global = value
            payload = dict(self.resolve(session))
            payload["scope"] = "global"
            return payload
        if scope != "session":
            raise ValueError("vis.scope 必须是 session|all，收到 %r" % (scope,))
        if not session:
            raise ValueError("session 作用域需要 session id")
        with self._lock:
            self._session[session] = value
        payload = dict(self.resolve(session))
        payload["scope"] = "session"
        return payload


def run(ctx, args):
    """实现协议 §A.6 ``vis`` op。"""
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise ValueError("vis args 必须是对象")
    action = args.get("action") or "status"
    scope = args.get("scope") or "session"
    session = args.get("session") or getattr(ctx, "session", None)
    state = getattr(ctx, "vis", None)
    if state is None:
        home = getattr(ctx, "home", None)
        default = True
        config = getattr(ctx, "config", None)
        if isinstance(config, dict) and "visDefault" in config:
            default = bool(config.get("visDefault"))
        state = VisState(home, default=default, session=session)
        try:
            setattr(ctx, "vis", state)
        except Exception:
            pass
    if session:
        state.active_session = session
    return state.set(action, scope=scope, session=session)
