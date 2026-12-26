"""dsh-lens · 屏上叠加标注 + 屏上停止按钮（v1.10.0 类 Skydive）。

两个独立窗口：
  1. 标注层（叠加层）：WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW |
     WS_EX_TOPMOST | WS_EX_NOACTIVATE 的全屏透明窗口——鼠标穿透、不抢焦点，
     用 UpdateLayeredWindow 提交由 Pillow 画好的 ARGB 画布（支持中文、任意颜色、
     淡出透明）。
  2. 停止按钮：独立的小窗口（不穿透、只占角落一小块），点击触发急停回调；
     只在活跃操作（lens_act 执行中或屏上有标注）时出现，不常驻抢眼。

不污染截图：标注/按钮窗口都调用 SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)；
GDI 抓屏默认不带 CAPTUREBLT（对屏幕 DC 带 CAPTUREBLT 会让鼠标指针闪烁；
不带时 layered window 本来就不会被截进来），叠加层可见时再强制关一次。

零第三方依赖：只用 Pillow（运行时自带）+ ctypes；纯逻辑（items/ttl/渲染图片）
可脱离窗口单测。
"""
from __future__ import annotations

import ctypes
import math
import os
import re
import sys
import threading
import time
from collections import OrderedDict

from PIL import Image, ImageDraw, ImageFont

DEFAULT_TTL_MS = 6000
MIN_TTL_MS = 200
MAX_TTL_MS = 600_000
FADE_MS = 450
MAX_ITEMS = 64
ITEM_TYPES = ("text", "circle", "rect", "arrow", "line")
TEXT_ANCHORS = ("top-left", "top-center", "top-right", "bottom-left",
                "bottom-center", "bottom-right", "center")
DEFAULT_COLORS = {
    "text": "#FFFFFF",
    "circle": "#FF9F1C",
    "rect": "#FF9F1C",
    "arrow": "#FF453A",
    "line": "#FF453A",
}

_COLOR_RE = re.compile(r"^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
_RGBA_RE = re.compile(r"^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$")
_FONT_CACHE = {}
_WINLIB_CACHE = {}


def _winlibs():
    """叠加层专用的 user32/gdi32 实例（不与 capture/win32 共享 argtypes，避免结构体定义冲突）。"""
    if not _WINLIB_CACHE:
        if sys.platform != "win32":
            raise RuntimeError("overlay window 只支持 Windows")
        _WINLIB_CACHE["u"] = ctypes.WinDLL("user32", use_last_error=True)
        _WINLIB_CACHE["g"] = ctypes.WinDLL("gdi32", use_last_error=True)
    return _WINLIB_CACHE["u"], _WINLIB_CACHE["g"]
_FONT_PATHS = [
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/msyhbd.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/simsun.ttc",
    "C:/Windows/Fonts/arial.ttf",
]


# ---------------------------------------------------------------------------
# 校验 / 颜色 / 字体
# ---------------------------------------------------------------------------


def _as_int(value, name, lo=-100_000, hi=100_000):
    if isinstance(value, bool):
        raise ValueError(f"{name} 必须是整数")
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise ValueError(f"{name} 必须是整数") from None
    if number < lo or number > hi:
        raise ValueError(f"{name} 超出范围 {lo}..{hi}（收到 {number}）")
    return number


def _as_num(value, name, lo, hi):
    if isinstance(value, bool):
        raise ValueError(f"{name} 必须是数字")
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"{name} 必须是数字") from None
    if not (lo <= number <= hi):
        raise ValueError(f"{name} 超出范围 {lo}..{hi}（收到 {value}）")
    return number


def parse_color(value, default="#FFFFFF"):
    """支持 #rgb / #rrggbb / #rrggbbaa / rgb() / rgba()；返回 (r,g,b,a)。"""
    text = str(value if value is not None else default).strip()
    if not text:
        text = default
    m = _COLOR_RE.match(text)
    if m:
        hexpart = m.group(1)
        if len(hexpart) == 3:
            hexpart = "".join(ch * 2 for ch in hexpart)
        if len(hexpart) == 6:
            hexpart += "FF"
        return (int(hexpart[0:2], 16), int(hexpart[2:4], 16),
                int(hexpart[4:6], 16), int(hexpart[6:8], 16))
    m = _RGBA_RE.match(text)
    if m:
        r = max(0, min(255, int(round(float(m.group(1))))))
        g = max(0, min(255, int(round(float(m.group(2))))))
        b = max(0, min(255, int(round(float(m.group(3))))))
        a_raw = float(m.group(4)) if m.group(4) is not None else 1.0
        a = int(round(max(0.0, min(1.0, a_raw)) * 255))
        return (r, g, b, a)
    raise ValueError(f"颜色格式不支持：{value!r}（用 #rrggbb 或 rgba(r,g,b,a)）")


def _font(size, bold=False):
    size = int(max(8, min(128, size)))
    key = (size, bool(bold))
    cached = _FONT_CACHE.get(key)
    if cached is not None:
        return cached
    paths = list(_FONT_PATHS)
    if bold and "C:/Windows/Fonts/msyhbd.ttc" in paths:
        paths.remove("C:/Windows/Fonts/msyhbd.ttc")
        paths.insert(0, "C:/Windows/Fonts/msyhbd.ttc")
    for path in paths:
        try:
            font = ImageFont.truetype(path, size)
            _FONT_CACHE[key] = font
            return font
        except Exception:
            continue
    font = ImageFont.load_default()
    _FONT_CACHE[key] = font
    return font


def _scale_alpha(rgba, factor):
    r, g, b, a = rgba
    return (r, g, b, max(0, min(255, int(round(a * max(0.0, min(1.0, factor)))))))


# ---------------------------------------------------------------------------
# 条目模型（纯逻辑）
# ---------------------------------------------------------------------------


def normalize_item(raw, default_ttl_ms=DEFAULT_TTL_MS, auto_id="o"):
    if not isinstance(raw, dict):
        raise ValueError("items 里每一项必须是对象")
    item_type = raw.get("type")
    if item_type is None:
        if "text" in raw:
            item_type = "text"
        elif "r" in raw:
            item_type = "circle"
        elif "w" in raw or "h" in raw:
            item_type = "rect"
        elif "x2" in raw or "y2" in raw:
            item_type = "line"
    if item_type not in ITEM_TYPES:
        raise ValueError(f"item.type 必须是 {'/'.join(ITEM_TYPES)} 之一（收到 {item_type!r}）")
    raw_id = raw.get("id")
    if raw_id is not None and not isinstance(raw_id, str):
        raise ValueError("item.id 必须是字符串")
    item_id = (raw_id or "").strip() or None
    if item_id is not None and len(item_id) > 64:
        raise ValueError("item.id 太长（最多 64 字符）")
    ttl = raw.get("ttl_ms")
    if ttl is None:
        ttl = default_ttl_ms
    ttl = _as_int(ttl, "ttl_ms", MIN_TTL_MS, MAX_TTL_MS)
    opacity = raw.get("opacity", 1.0)
    opacity = _as_num(opacity, "opacity", 0.05, 1.0)
    plain = {
        "id": item_id,
        "type": item_type,
        "ttl_ms": ttl,
        "opacity": opacity,
        "color": parse_color(raw.get("color"), DEFAULT_COLORS[item_type]),
    }
    if item_type == "text":
        text = raw.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("text 类型需要非空 text")
        if len(text) > 2000:
            raise ValueError("text 太长（最多 2000 字）")
        plain["text"] = text
        if "x" in raw and raw["x"] is not None:
            plain["x"] = _as_int(raw["x"], "x", -20_000, 40_000)
        if "y" in raw and raw["y"] is not None:
            plain["y"] = _as_int(raw["y"], "y", -20_000, 40_000)
        anchor = raw.get("anchor")
        if anchor is not None:
            anchor = str(anchor).strip().lower()
            if anchor not in TEXT_ANCHORS:
                raise ValueError(f"anchor 必须是 {'/'.join(TEXT_ANCHORS)} 之一")
        plain["anchor"] = anchor
        plain["margin"] = _as_int(raw.get("margin", 24), "margin", 0, 4000)
        plain["size"] = _as_int(raw.get("size", 18), "size", 8, 128)
        plain["padding"] = _as_int(raw.get("padding", 10), "padding", 0, 80)
        plain["bold"] = bool(raw.get("bold", False))
        bg = raw.get("background", "rgba(18,18,22,200)")
        plain["background"] = None if bg is None or bg == "" else parse_color(bg, "rgba(18,18,22,200)")
    elif item_type == "circle":
        plain["x"] = _as_int(raw.get("x"), "x", -20_000, 40_000)
        plain["y"] = _as_int(raw.get("y"), "y", -20_000, 40_000)
        plain["r"] = _as_int(raw.get("r"), "r", 2, 10_000)
        plain["width"] = _as_int(raw.get("width", 4), "width", 1, 40)
        plain["fill"] = bool(raw.get("fill", False))
    elif item_type == "rect":
        plain["x"] = _as_int(raw.get("x"), "x", -20_000, 40_000)
        plain["y"] = _as_int(raw.get("y"), "y", -20_000, 40_000)
        plain["w"] = _as_int(raw.get("w"), "w", 1, 40_000)
        plain["h"] = _as_int(raw.get("h"), "h", 1, 40_000)
        plain["width"] = _as_int(raw.get("width", 4), "width", 1, 40)
        plain["fill"] = bool(raw.get("fill", False))
    else:  # arrow / line
        plain["x"] = _as_int(raw.get("x"), "x", -20_000, 40_000)
        plain["y"] = _as_int(raw.get("y"), "y", -20_000, 40_000)
        plain["x2"] = _as_int(raw.get("x2"), "x2", -20_000, 40_000)
        plain["y2"] = _as_int(raw.get("y2"), "y2", -20_000, 40_000)
        plain["width"] = _as_int(raw.get("width", 4), "width", 1, 40)
    return plain


class OverlayModel:
    """条目表 + TTL/淡出（纯逻辑，线程安全）。"""

    def __init__(self, default_ttl_ms=DEFAULT_TTL_MS):
        self.default_ttl_ms = max(MIN_TTL_MS, min(MAX_TTL_MS, int(default_ttl_ms or DEFAULT_TTL_MS)))
        self._lock = threading.RLock()
        self._items = OrderedDict()
        self._seq = 0

    def reset_seq(self):
        with self._lock:
            self._seq = 0

    def upsert_many(self, raws, now=None, default_ttl_ms=None):
        now = time.monotonic() if now is None else now
        if not isinstance(raws, list):
            raise ValueError("items 必须是数组")
        if len(raws) > MAX_ITEMS:
            raise ValueError(f"items 最多 {MAX_ITEMS} 条（收到 {len(raws)} 条）")
        ttl_default = self.default_ttl_ms
        if default_ttl_ms is not None:
            ttl_default = _as_int(default_ttl_ms, "ttl_ms", MIN_TTL_MS, MAX_TTL_MS)
        prepared = []
        with self._lock:
            for raw in raws:
                item = normalize_item(raw, ttl_default)
                if not item["id"]:
                    self._seq += 1
                    item["id"] = f"o{self._seq}"
                item["created"] = now
                item["updated"] = now
                prepared.append(item)
            # 全部校验通过后再写入（原子）
            for item in prepared:
                self._items[item["id"]] = item
                self._items.move_to_end(item["id"])
            # 总量上限：反复用不同 id 写入也不让条目无限堆积，超出时淘汰最旧条目
            while len(self._items) > MAX_ITEMS:
                self._items.popitem(last=False)
            return [item["id"] for item in prepared]

    def delete(self, ids, now=None):
        if isinstance(ids, str):
            ids = [ids]
        if not isinstance(ids, list):
            raise ValueError("delete 需要字符串或字符串数组")
        deleted = []
        with self._lock:
            for item_id in ids:
                key = str(item_id or "").strip()
                if key and key in self._items:
                    del self._items[key]
                    deleted.append(key)
        return deleted

    def clear(self):
        with self._lock:
            count = len(self._items)
            self._items.clear()
        return count

    def prune(self, now=None):
        now = time.monotonic() if now is None else now
        removed = []
        with self._lock:
            for key in list(self._items.keys()):
                item = self._items[key]
                if now - item["created"] >= item["ttl_ms"] / 1000.0:
                    del self._items[key]
                    removed.append(key)
        return removed

    def count(self):
        with self._lock:
            return len(self._items)

    def ids(self):
        with self._lock:
            return list(self._items.keys())

    def snapshot(self, now=None):
        """返回当前可见条目（含淡出 alpha 0..1）。到期的顺手移除。"""
        now = time.monotonic() if now is None else now
        out = []
        expired = []
        with self._lock:
            for key, item in self._items.items():
                age_ms = (now - item["created"]) * 1000.0
                remaining = item["ttl_ms"] - age_ms
                if remaining <= 0:
                    expired.append(key)
                    continue
                fade = 1.0
                if remaining < FADE_MS:
                    fade = max(0.0, remaining / float(FADE_MS))
                shown = dict(item)
                shown["alpha"] = fade * float(item.get("opacity", 1.0))
                out.append(shown)
            for key in expired:
                self._items.pop(key, None)
        return out


# ---------------------------------------------------------------------------
# 画布渲染（纯 Pillow，可单测）
# ---------------------------------------------------------------------------


def render_items_image(items, width, height, origin_x=0, origin_y=0):
    """把条目列表画到 width×height 的透明 RGBA 图上；无条目返回 None。"""
    if not items:
        return None
    img = Image.new("RGBA", (int(width), int(height)), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img, "RGBA")
    ox, oy = int(origin_x), int(origin_y)

    def pt(x, y):
        return (int(x) - ox, int(y) - oy)

    for item in items:
        fade = float(item.get("alpha", 1.0))
        fade = max(0.0, min(1.0, fade))
        if fade <= 0:
            continue
        color = _scale_alpha(tuple(item["color"]), fade)
        kind = item["type"]
        width_px = int(item.get("width", 4))
        if kind == "text":
            font = _font(item.get("size", 18), item.get("bold", False))
            text = item["text"]
            spacing = 4
            try:
                bbox = draw.multiline_textbbox((0, 0), text, font=font, spacing=spacing)
            except Exception:
                bbox = (0, 0, len(text) * 10, 20)
            tw = max(1, bbox[2] - bbox[0])
            th = max(1, bbox[3] - bbox[1])
            pad = int(item.get("padding", 10))
            box_w = tw + pad * 2
            box_h = th + pad * 2
            if item.get("x") is not None and item.get("y") is not None:
                left, top = int(item["x"]), int(item["y"])
            else:
                anchor = item.get("anchor") or "top-center"
                margin = int(item.get("margin", 24))
                left = ox + (int(width) - box_w) // 2
                top = oy + margin
                if "left" in anchor:
                    left = ox + margin
                elif "right" in anchor:
                    left = ox + int(width) - box_w - margin
                if "bottom" in anchor:
                    top = oy + int(height) - box_h - margin
                elif "center" == anchor:
                    left = ox + (int(width) - box_w) // 2
                    top = oy + (int(height) - box_h) // 2
                elif anchor.startswith("top"):
                    top = oy + margin
            lx, ly = left - ox, top - oy
            bg = item.get("background")
            if bg:
                bg_color = _scale_alpha(tuple(bg), fade)
                radius = min(12, max(4, pad))
                try:
                    draw.rounded_rectangle([lx, ly, lx + box_w, ly + box_h], radius=radius, fill=bg_color)
                except Exception:
                    draw.rectangle([lx, ly, lx + box_w, ly + box_h], fill=bg_color)
            # 文字描边阴影，浅色背景上也看得清
            shadow = (0, 0, 0, int(140 * fade))
            try:
                draw.multiline_text((lx + pad - bbox[0], ly + pad - bbox[1]), text, font=font,
                                    fill=color, spacing=spacing, stroke_width=1, stroke_fill=shadow)
            except TypeError:
                draw.multiline_text((lx + pad - bbox[0], ly + pad - bbox[1]), text, font=font,
                                    fill=color, spacing=spacing)
        elif kind == "circle":
            cx, cy = pt(item["x"], item["y"])
            r = int(item["r"])
            box = [cx - r, cy - r, cx + r, cy + r]
            if item.get("fill"):
                draw.ellipse(box, fill=_scale_alpha(tuple(item["color"]), fade * 0.22), outline=color, width=width_px)
            else:
                draw.ellipse(box, outline=color, width=width_px)
        elif kind == "rect":
            x, y = pt(item["x"], item["y"])
            box = [x, y, x + int(item["w"]), y + int(item["h"])]
            if item.get("fill"):
                draw.rectangle(box, fill=_scale_alpha(tuple(item["color"]), fade * 0.22), outline=color, width=width_px)
            else:
                draw.rectangle(box, outline=color, width=width_px)
        elif kind in ("arrow", "line"):
            x1, y1 = pt(item["x"], item["y"])
            x2, y2 = pt(item["x2"], item["y2"])
            draw.line([x1, y1, x2, y2], fill=color, width=width_px)
            if kind == "arrow":
                ang = math.atan2(y2 - y1, x2 - x1)
                head = max(10, width_px * 4)
                a1 = ang + math.radians(152)
                a2 = ang - math.radians(152)
                p1 = (int(x2 + head * math.cos(a1)), int(y2 + head * math.sin(a1)))
                p2 = (int(x2 + head * math.cos(a2)), int(y2 + head * math.sin(a2)))
                draw.polygon([(x2, y2), p1, p2], fill=color)
    return img


def _premultiplied_bgra(image):
    """RGBA → UpdateLayeredWindow 需要的预乘 BGRA 字节（numpy 向量化，秒级降到毫秒级）。"""
    rgba = image.convert("RGBA")
    w, h = rgba.size
    try:
        import numpy as np
        arr = np.asarray(rgba, dtype=np.uint16)
        a = arr[:, :, 3:4]
        rgb = (arr[:, :, :3] * a + 127) // 255
        out = np.empty((h, w, 4), dtype=np.uint8)
        out[:, :, 0] = rgb[:, :, 2]
        out[:, :, 1] = rgb[:, :, 1]
        out[:, :, 2] = rgb[:, :, 0]
        out[:, :, 3] = arr[:, :, 3]
        return out.tobytes()
    except Exception:
        pass
    data = bytearray(rgba.tobytes())
    n = w * h
    # 直接操作 bytearray：每像素 R,G,B,A → 预乘后 B,G,R,A
    out = bytearray(n * 4)
    src = data
    for i in range(n):
        off = i * 4
        a = src[off + 3]
        if a == 0:
            continue
        out[off] = (src[off + 2] * a + 127) // 255
        out[off + 1] = (src[off + 1] * a + 127) // 255
        out[off + 2] = (src[off] * a + 127) // 255
        out[off + 3] = a
    return bytes(out)


# ---------------------------------------------------------------------------
# Win32 窗口
# ---------------------------------------------------------------------------


class _Win32Overlay:
    """承载标注窗口 + 停止按钮窗口的 Win32 实现（独立线程消息循环）。"""

    CLASS_OVERLAY = "DshCuLensOverlayWnd"
    CLASS_STOP = "DshCuLensStopWnd"
    WM_APP_RENDER = 0x8001
    WM_APP_STOPWIN = 0x8002
    WM_APP_QUIT = 0x8003

    def __init__(self, controller):
        self.controller = controller
        self.available = False
        self.error = None
        self.hwnd_overlay = None
        self.hwnd_stop = None
        self._thread = None
        self._thread_id = None
        self._ready = threading.Event()
        self._lock = threading.Lock()
        self._state = {"items": [], "button": False, "button_mode": "stop"}
        self._stop_rect = (0, 0, 0, 0)
        self._origin = (0, 0)
        self._size = (0, 0)
        self._last_click_at = 0.0
        self._proc_overlay = None
        self._proc_stop = None
        self._overlay_visible = False
        self._stop_visible = False
        self._button_mode_drawn = "stop"

    def start(self):
        if sys.platform != "win32":
            return False
        if self._thread is not None:
            return self.available
        self._ready.clear()
        self._thread = threading.Thread(target=self._run, name="lens-overlay-ui", daemon=True)
        self._thread.start()
        self._ready.wait(1.5)
        return self.available

    def stop(self):
        tid = self._thread_id
        if tid and sys.platform == "win32":
            try:
                user32, _gdi32 = _winlibs()
                user32.PostThreadMessageW(tid, self.WM_APP_QUIT, 0, 0)
            except Exception:
                pass
        thread = self._thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            try:
                thread.join(timeout=1.0)
            except Exception:
                pass
        self._thread = None
        self._set_capture_exclude(False)

    def update(self, items, button_visible, origin, size, button_mode="stop"):
        with self._lock:
            self._state = {"items": items, "button": bool(button_visible),
                           "button_mode": "resume" if button_mode == "resume" else "stop",
                           "origin": origin, "size": size}
        hwnd = self.hwnd_overlay
        if hwnd and sys.platform == "win32":
            try:
                user32, _gdi32 = _winlibs()
                ok = user32.PostMessageW(hwnd, self.WM_APP_RENDER, 0, 0)
                if not ok:
                    self.error = f"PostMessageW failed err={ctypes.get_last_error()}"
                if self.controller._debug:
                    import sys as _sys
                    print(f"[cu-lens][overlay] update posts ok={ok} hwnd={hwnd}", file=_sys.stderr)
            except Exception as exc:
                self.error = f"PostMessageW exception: {exc}"

    def _set_capture_exclude(self, flag):
        try:
            import capture
            capture.set_exclude_layered(bool(flag))
        except Exception:
            pass

    # ---------------------------------------------------------------- 线程
    def _run(self):
        try:
            import ctypes.wintypes as wt

            user32, gdi32 = _winlibs()
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            LRESULT = ctypes.c_ssize_t

            WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)

            class WNDCLASSEXW(ctypes.Structure):
                _fields_ = [
                    ("cbSize", wt.UINT), ("style", wt.UINT), ("lpfnWndProc", WNDPROC),
                    ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
                    ("hInstance", wt.HINSTANCE), ("hIcon", wt.HICON), ("hCursor", wt.HANDLE),
                    ("hbrBackground", wt.HBRUSH), ("lpszMenuName", wt.LPCWSTR),
                    ("lpszClassName", wt.LPCWSTR), ("hIconSm", wt.HICON),
                ]

            user32.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
            user32.DefWindowProcW.restype = LRESULT
            user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
            user32.RegisterClassExW.restype = wt.ATOM
            user32.CreateWindowExW.argtypes = [
                wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
                ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID,
            ]
            user32.CreateWindowExW.restype = wt.HWND
            user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]
            user32.ShowWindow.restype = wt.BOOL
            user32.UpdateWindow.argtypes = [wt.HWND]
            user32.DestroyWindow.argtypes = [wt.HWND]
            user32.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
            user32.PostMessageW.restype = wt.BOOL
            user32.GetMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT]
            user32.GetMessageW.restype = ctypes.c_int
            user32.TranslateMessage.argtypes = [ctypes.POINTER(wt.MSG)]
            user32.DispatchMessageW.argtypes = [ctypes.POINTER(wt.MSG)]
            user32.DispatchMessageW.restype = LRESULT
            user32.PeekMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT, wt.UINT]
            user32.PeekMessageW.restype = wt.BOOL
            user32.SetWindowDisplayAffinity.argtypes = [wt.HWND, wt.DWORD]
            user32.SetWindowDisplayAffinity.restype = wt.BOOL
            user32.SetWindowPos.argtypes = [wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int,
                                            ctypes.c_int, ctypes.c_int, wt.UINT]
            user32.SetWindowPos.restype = wt.BOOL
            user32.GetDC.argtypes = [wt.HWND]
            user32.GetDC.restype = wt.HDC
            user32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
            user32.ReleaseDC.restype = ctypes.c_int
            gdi32.CreateCompatibleDC.argtypes = [wt.HDC]
            gdi32.CreateCompatibleDC.restype = wt.HDC
            gdi32.DeleteDC.argtypes = [wt.HDC]
            gdi32.DeleteDC.restype = wt.BOOL
            gdi32.CreateDIBSection.argtypes = [wt.HDC, ctypes.c_void_p, wt.UINT,
                                                ctypes.POINTER(ctypes.c_void_p), wt.HANDLE, wt.DWORD]
            gdi32.CreateDIBSection.restype = wt.HBITMAP
            gdi32.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
            gdi32.SelectObject.restype = wt.HGDIOBJ
            gdi32.DeleteObject.argtypes = [wt.HGDIOBJ]
            gdi32.DeleteObject.restype = wt.BOOL
            gdi32.CreateSolidBrush.argtypes = [wt.COLORREF]
            gdi32.CreateSolidBrush.restype = wt.HBRUSH
            user32.FillRect.argtypes = [wt.HDC, ctypes.c_void_p, wt.HBRUSH]
            user32.FillRect.restype = ctypes.c_int
            kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
            kernel32.GetModuleHandleW.restype = wt.HMODULE
            kernel32.GetCurrentThreadId.restype = wt.DWORD

            class POINT(ctypes.Structure):
                _fields_ = [("x", wt.LONG), ("y", wt.LONG)]

            class SIZE(ctypes.Structure):
                _fields_ = [("cx", wt.LONG), ("cy", wt.LONG)]

            class BLENDFUNCTION(ctypes.Structure):
                _fields_ = [("BlendOp", ctypes.c_ubyte), ("BlendFlags", ctypes.c_ubyte),
                            ("SourceConstantAlpha", ctypes.c_ubyte), ("AlphaFormat", ctypes.c_ubyte)]

            class BITMAPINFOHEADER(ctypes.Structure):
                _fields_ = [
                    ("biSize", wt.DWORD), ("biWidth", wt.LONG), ("biHeight", wt.LONG),
                    ("biPlanes", wt.WORD), ("biBitCount", wt.WORD), ("biCompression", wt.DWORD),
                    ("biSizeImage", wt.DWORD), ("biXPelsPerMeter", wt.LONG),
                    ("biYPelsPerMeter", wt.LONG), ("biClrUsed", wt.DWORD),
                    ("biClrImportant", wt.DWORD),
                ]

            class BITMAPINFO(ctypes.Structure):
                _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wt.DWORD * 3)]

            class RECT(ctypes.Structure):
                _fields_ = [("left", wt.LONG), ("top", wt.LONG), ("right", wt.LONG), ("bottom", wt.LONG)]

            class PAINTSTRUCT(ctypes.Structure):
                _fields_ = [
                    ("hdc", wt.HDC), ("fErase", wt.BOOL), ("rcPaint", RECT),
                    ("fRestore", wt.BOOL), ("fIncUpdate", wt.BOOL), ("rgbReserved", ctypes.c_byte * 32),
                ]

            user32.UpdateLayeredWindow.argtypes = [
                wt.HWND, wt.HDC, ctypes.c_void_p, ctypes.c_void_p,
                wt.HDC, ctypes.c_void_p, wt.COLORREF, ctypes.c_void_p, wt.DWORD,
            ]
            user32.UpdateLayeredWindow.restype = wt.BOOL
            user32.BeginPaint.argtypes = [wt.HWND, ctypes.POINTER(PAINTSTRUCT)]
            user32.BeginPaint.restype = wt.HDC
            user32.EndPaint.argtypes = [wt.HWND, ctypes.POINTER(PAINTSTRUCT)]
            user32.EndPaint.restype = wt.BOOL
            user32.GetClientRect.argtypes = [wt.HWND, ctypes.POINTER(RECT)]
            user32.GetClientRect.restype = wt.BOOL
            user32.LoadCursorW.argtypes = [wt.HINSTANCE, wt.LPCWSTR]
            user32.LoadCursorW.restype = wt.HANDLE
            user32.InvalidateRect.argtypes = [wt.HWND, ctypes.c_void_p, wt.BOOL]
            user32.InvalidateRect.restype = wt.BOOL
            try:
                user32.DrawTextW.argtypes = [wt.HDC, wt.LPCWSTR, ctypes.c_int, ctypes.c_void_p, wt.UINT]
                user32.DrawTextW.restype = ctypes.c_int
                user32.SetTextColor.argtypes = [wt.HDC, wt.COLORREF]
                user32.SetTextColor.restype = wt.COLORREF
                user32.SetBkMode.argtypes = [wt.HDC, ctypes.c_int]
                user32.SetBkMode.restype = ctypes.c_int
            except Exception:
                pass
            topmost = ctypes.c_void_p(-1 & ((1 << (8 * ctypes.sizeof(ctypes.c_void_p))) - 1))

            hmod = kernel32.GetModuleHandleW(None)
            hinst = wt.HINSTANCE(hmod) if hmod else None

            # 虚拟屏幕（物理像素）
            hwnd_screen = None
            try:
                rect_holder = {}

                class _R:
                    pass
                user32.GetSystemMetrics.argtypes = [ctypes.c_int]
                user32.GetSystemMetrics.restype = ctypes.c_int
                vx = user32.GetSystemMetrics(76)
                vy = user32.GetSystemMetrics(77)
                vw = user32.GetSystemMetrics(78) or 1920
                vh = user32.GetSystemMetrics(79) or 1080
            except Exception:
                vx, vy, vw, vh = 0, 0, 1920, 1080
            self._origin = (vx, vy)
            self._size = (vw, vh)

            # 停止按钮位置
            bw, bh = 92, 32
            pos = (getattr(self.controller, "stop_position", "top-right") or "top-right").lower()
            margin = 16
            if pos == "top-left":
                bx, by = vx + margin, vy + margin
            elif pos == "bottom-left":
                bx, by = vx + margin, vy + vh - bh - margin
            elif pos == "bottom-right":
                bx, by = vx + vw - bw - margin, vy + vh - bh - margin
            else:
                bx, by = vx + vw - bw - margin, vy + margin
            self._stop_rect = (bx, by, bw, bh)
            controller_rect = (bx, by, bw, bh)
            self._controller_rect = controller_rect

            holder = self

            # ---------------- overlay wndproc ----------------
            def overlay_proc(hwnd, msg, wparam, lparam):
                try:
                    if msg == holder.WM_APP_RENDER:
                        holder._render_now(hwnd)
                        return 0
                    if msg == 0x0002:  # WM_DESTROY
                        return 0
                except Exception as exc:
                    holder.error = f"overlay_proc: {exc}"
                    try:
                        import sys as _sys
                        print(f"[cu-lens][overlay] overlay_proc 异常 msg={msg}: {exc}", file=_sys.stderr)
                    except Exception:
                        pass
                return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

            # ---------------- stop button wndproc ----------------
            def stop_proc(hwnd, msg, wparam, lparam):
                try:
                    if msg == self.WM_APP_STOPWIN:
                        holder._show_stop_button(hwnd)
                        return 0
                    if msg == 0x000F:  # WM_PAINT
                        ps = PAINTSTRUCT()
                        hdc = user32.BeginPaint(hwnd, ctypes.byref(ps))
                        rc = RECT()
                        user32.GetClientRect(hwnd, ctypes.byref(rc))
                        with holder._lock:
                            mode = holder._state.get("button_mode") or "stop"
                        if mode == "resume":
                            brush = gdi32.CreateSolidBrush(0x00359E22)  # BGR for #229E35（恢复）
                            text = "▶ 恢复"
                        else:
                            brush = gdi32.CreateSolidBrush(0x002525D9)  # BGR for #D93025（停止）
                            text = "■ 停止"
                        user32.FillRect(hdc, ctypes.byref(rc), brush)
                        gdi32.DeleteObject(brush)
                        try:
                            user32.SetTextColor(hdc, 0x00FFFFFF)
                            user32.SetBkMode(hdc, 1)  # TRANSPARENT
                            trc = RECT(0, 0, rc.right, rc.bottom)
                            user32.DrawTextW(hdc, text, -1, ctypes.byref(trc), 0x0001 | 0x0004 | 0x0020)
                        except Exception:
                            pass
                        user32.EndPaint(hwnd, ctypes.byref(ps))
                        return 0
                    if msg == 0x0201:  # WM_LBUTTONDOWN
                        now = time.monotonic()
                        if now - holder._last_click_at > 0.35:
                            holder._last_click_at = now
                            holder._handle_stop_click()
                        return 0
                    if msg == 0x0021:  # WM_MOUSEACTIVATE
                        return 3  # MA_NOACTIVATE
                    if msg == 0x0020:  # WM_SETCURSOR
                        return 1
                except Exception:
                    pass
                return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

            self._proc_overlay = WNDPROC(overlay_proc)
            self._proc_stop = WNDPROC(stop_proc)

            class_overlay = WNDCLASSEXW()
            class_overlay.cbSize = ctypes.sizeof(WNDCLASSEXW)
            class_overlay.style = 0
            class_overlay.lpfnWndProc = self._proc_overlay
            class_overlay.hInstance = hinst
            class_overlay.hCursor = user32.LoadCursorW(None, wt.LPCWSTR(32512))  # IDC_ARROW
            class_overlay.lpszClassName = self.CLASS_OVERLAY
            user32.RegisterClassExW(ctypes.byref(class_overlay))

            class_stop = WNDCLASSEXW()
            class_stop.cbSize = ctypes.sizeof(WNDCLASSEXW)
            class_stop.style = 0
            class_stop.lpfnWndProc = self._proc_stop
            class_stop.hInstance = hinst
            class_stop.hCursor = user32.LoadCursorW(None, wt.LPCWSTR(32649))  # IDC_HAND
            class_stop.lpszClassName = self.CLASS_STOP
            user32.RegisterClassExW(ctypes.byref(class_stop))

            GWL_EXSTYLE = -20
            WS_POPUP = 0x80000000
            WS_VISIBLE = 0x10000000
            EX_OVERLAY = 0x00080000 | 0x00000020 | 0x00000080 | 0x00000008 | 0x08000000
            # LAYERED | TRANSPARENT | TOOLWINDOW | TOPMOST | NOACTIVATE
            EX_STOP = 0x00000008 | 0x00000080 | 0x08000000  # TOPMOST | TOOLWINDOW | NOACTIVATE
            user32.SetWindowLongW.argtypes = [wt.HWND, ctypes.c_int, ctypes.c_long]
            user32.SetWindowLongW.restype = ctypes.c_long
            user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]

            self.hwnd_overlay = user32.CreateWindowExW(
                EX_OVERLAY, self.CLASS_OVERLAY, "dsh-lens-overlay", WS_POPUP,
                vx, vy, vw, vh, None, None, hinst, None,
            )
            self.hwnd_stop = user32.CreateWindowExW(
                EX_STOP, self.CLASS_STOP, "dsh-lens-stop", WS_POPUP,
                bx, by, bw, bh, None, None, hinst, None,
            )
            if not self.hwnd_overlay:
                self.error = "创建叠加层窗口失败"
                self._ready.set()
                return
            # 截图排除
            WDA_EXCLUDEFROMCAPTURE = 0x00000011
            try:
                user32.SetWindowDisplayAffinity(self.hwnd_overlay, WDA_EXCLUDEFROMCAPTURE)
                if self.hwnd_stop:
                    user32.SetWindowDisplayAffinity(self.hwnd_stop, WDA_EXCLUDEFROMCAPTURE)
            except Exception:
                pass
            self._screen_dc = user32.GetDC(None)
            self._mem_dc = gdi32.CreateCompatibleDC(self._screen_dc)
            self._dib = None
            self._dib_bits = None
            self._dib_size = (0, 0)
            self.available = True
            msg = wt.MSG()
            user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)
            self._thread_id = int(kernel32.GetCurrentThreadId())
            self._ready.set()
            while True:
                ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if ret <= 0:
                    break
                if msg.message == self.WM_APP_QUIT:
                    break
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        except Exception as exc:  # pragma: no cover
            self.error = str(exc)
            self.available = False
            self._ready.set()
        finally:
            try:
                if self.hwnd_stop:
                    user32.DestroyWindow(self.hwnd_stop)
                if self.hwnd_overlay:
                    user32.DestroyWindow(self.hwnd_overlay)
            except Exception:
                pass
            self._set_capture_exclude(False)

    def _handle_stop_click(self):
        try:
            self.controller.on_stop_button()
        except Exception:
            pass

    def _show_stop_button(self, hwnd):
        try:
            with self._lock:
                want = bool(self._state.get("button"))
            if want == self._stop_visible:
                return
            self._stop_visible = want
            user32, _gdi32 = _winlibs()
            bx, by, bw, bh = self._stop_rect
            if want:
                topmost = ctypes.c_void_p(-1 & ((1 << (8 * ctypes.sizeof(ctypes.c_void_p))) - 1))
                user32.SetWindowPos(hwnd, topmost, bx, by, bw, bh, 0x0010 | 0x0040)
                user32.ShowWindow(hwnd, 4)  # SW_SHOWNOACTIVATE
            else:
                user32.ShowWindow(hwnd, 0)
        except Exception as exc:
            self.error = str(exc)
            self.controller._log_window_error("show_stop_button", exc)

    def _render_now(self, hwnd):
        import ctypes.wintypes as wt
        user32, gdi32 = _winlibs()
        with self._lock:
            state = dict(self._state)
            items = state.get("items") or []
            want_button = bool(state.get("button"))
            button_mode = state.get("button_mode") or "stop"
            origin = state.get("origin") or self._origin
            size = state.get("size") or self._size
            self._origin = origin
            self._size = size
        if button_mode != self._button_mode_drawn:
            self._button_mode_drawn = button_mode
            if self.hwnd_stop and sys.platform == "win32":
                try:
                    user32.InvalidateRect(self.hwnd_stop, None, True)
                except Exception:
                    pass
        # 显示/隐藏停止按钮（单独窗口）
        if self._stop_visible != want_button and self.hwnd_stop:
            self._stop_visible = want_button
            if want_button:
                bx, by, bw, bh = self._stop_rect
                topmost = ctypes.c_void_p(-1 & ((1 << (8 * ctypes.sizeof(ctypes.c_void_p))) - 1))
                user32.SetWindowPos(self.hwnd_stop, topmost, bx, by, bw, bh,
                                    0x0010 | 0x0040)
                user32.ShowWindow(self.hwnd_stop, 4)
            else:
                user32.ShowWindow(self.hwnd_stop, 0)

        w, h = int(size[0]), int(size[1])
        img = render_items_image(items, w, h, int(origin[0]), int(origin[1]))
        if img is None:
            if self._overlay_visible:
                user32.ShowWindow(hwnd, 0)
                self._overlay_visible = False
            self._set_capture_exclude(self._stop_visible)
            return
        try:
            bgra = _premultiplied_bgra(img)
            bmi = _make_bmi(w, h)
            bits = ctypes.c_void_p()
            if self._dib_size != (w, h) or not self._dib:
                if self._dib:
                    # 先把旧位图从内存 DC 选回默认位图，再删除，否则 DeleteObject 会失败并泄漏整屏位图
                    try:
                        if getattr(self, "_dib_old", None):
                            gdi32.SelectObject(self._mem_dc, self._dib_old)
                    except Exception:
                        pass
                    gdi32.DeleteObject(self._dib)
                    self._dib = None
                    self._dib_old = None
                hbmp = gdi32.CreateDIBSection(self._mem_dc, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
                if not hbmp:
                    return
                old = gdi32.SelectObject(self._mem_dc, hbmp)
                self._dib = hbmp
                self._dib_old = old
                self._dib_bits = bits
                self._dib_size = (w, h)
            ctypes.memmove(self._dib_bits, bgra, len(bgra))
            pt_dst = wt.POINT(int(origin[0]), int(origin[1]))
            sz = wt.SIZE(w, h)
            pt_src = wt.POINT(0, 0)
            blend = _make_blend()
            ok = user32.UpdateLayeredWindow(hwnd, self._screen_dc, ctypes.byref(pt_dst), ctypes.byref(sz),
                                            self._mem_dc, ctypes.byref(pt_src), 0, ctypes.byref(blend), 2)
            if not ok:
                raise RuntimeError(f"UpdateLayeredWindow 失败 err={ctypes.get_last_error()}")
            if not self._overlay_visible:
                topmost = ctypes.c_void_p(-1 & ((1 << (8 * ctypes.sizeof(ctypes.c_void_p))) - 1))
                user32.SetWindowPos(hwnd, topmost, int(origin[0]), int(origin[1]), w, h,
                                    0x0010 | 0x0040)
                user32.ShowWindow(hwnd, 4)
                self._overlay_visible = True
            self._set_capture_exclude(True)
        except Exception as exc:
            self.error = str(exc)
            self.controller._log_window_error("render", exc)


# Win32 小结构/常量辅助（延迟创建，避免模块顶层依赖）
def _make_bmi(w, h):
    import ctypes
    import ctypes.wintypes as wt

    class BITMAPINFOHEADER(ctypes.Structure):
        _fields_ = [
            ("biSize", wt.DWORD), ("biWidth", wt.LONG), ("biHeight", wt.LONG),
            ("biPlanes", wt.WORD), ("biBitCount", wt.WORD), ("biCompression", wt.DWORD),
            ("biSizeImage", wt.DWORD), ("biXPelsPerMeter", wt.LONG),
            ("biYPelsPerMeter", wt.LONG), ("biClrUsed", wt.DWORD),
            ("biClrImportant", wt.DWORD),
        ]

    class BITMAPINFO(ctypes.Structure):
        _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wt.DWORD * 3)]

    bmi = BITMAPINFO()
    bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
    bmi.bmiHeader.biWidth = int(w)
    bmi.bmiHeader.biHeight = -int(h)
    bmi.bmiHeader.biPlanes = 1
    bmi.bmiHeader.biBitCount = 32
    bmi.bmiHeader.biCompression = 0
    return bmi


def _make_blend():
    import ctypes

    class BLENDFUNCTION(ctypes.Structure):
        _fields_ = [("BlendOp", ctypes.c_ubyte), ("BlendFlags", ctypes.c_ubyte),
                    ("SourceConstantAlpha", ctypes.c_ubyte), ("AlphaFormat", ctypes.c_ubyte)]
    b = BLENDFUNCTION()
    b.BlendOp = 0
    b.BlendFlags = 0
    b.SourceConstantAlpha = 255
    b.AlphaFormat = 1  # AC_SRC_ALPHA
    return b


# ---------------------------------------------------------------------------
# 控制器
# ---------------------------------------------------------------------------


class OverlayController:
    """条目管理 + TTL 淡出 + 窗口刷新 + 停止按钮开关。"""

    def __init__(self, ctx=None, *, default_ttl_ms=DEFAULT_TTL_MS, stop_button=True,
                 stop_position="top-right", on_stop=None, use_window=True,
                 window=None):
        self.ctx = ctx
        self.model = OverlayModel(default_ttl_ms)
        self.stop_button_enabled = bool(stop_button)
        self.stop_position = str(stop_position or "top-right")
        self.on_stop = on_stop
        self.use_window = bool(use_window) and sys.platform == "win32"
        self._debug = bool(os.environ.get("CU_LENS_OVERLAY_DEBUG"))
        self.window = window if window is not None else (_Win32Overlay(self) if self.use_window else None)
        self._lock = threading.RLock()
        self._active = 0
        self._last_key = None
        self._started = False
        self._stop = threading.Event()
        self._ticker = None
        self._visible_overlay = False

    # ---------------------------------------------------------------- 生命周期
    def start(self):
        if self._started:
            return
        self._started = True
        if self.window is not None:
            try:
                self.window.start()
            except Exception as exc:
                self.window.available = False
                self.window.error = str(exc)
        self._stop.clear()
        self._ticker = threading.Thread(target=self._tick_loop, name="lens-overlay-tick", daemon=True)
        self._ticker.start()

    def close(self):
        self._stop.set()
        try:
            self.model.clear()
            self._push()
        except Exception:
            pass
        if self.window is not None:
            try:
                self.window.stop()
            except Exception:
                pass
        self._started = False

    def _log_window_error(self, where, exc):
        try:
            import sys
            print(f"[cu-lens][overlay] {where} 失败: {exc}", file=sys.stderr)
        except Exception:
            pass
        if self.window is not None and not getattr(self.window, "error", None):
            self.window.error = f"{where}: {exc}"

    # ---------------------------------------------------------------- 公共操作
    def apply(self, args):
        if args is None:
            args = {}
        if not isinstance(args, dict):
            raise ValueError("overlay 参数必须是对象")
        now = time.monotonic()
        cleared = 0
        deleted = []
        added = []
        if args.get("clear") is True:
            cleared = self.model.clear()
        if args.get("delete") is not None:
            deleted.extend(self.model.delete(args.get("delete")))
        if args.get("delete_ids") is not None:
            deleted.extend(self.model.delete(args.get("delete_ids")))
        if args.get("items") is not None:
            added = self.model.upsert_many(args.get("items"), now=now,
                                           default_ttl_ms=args.get("ttl_ms"))
        self._push()
        return {
            "ok": True,
            "count": self.model.count(),
            "ids": self.model.ids(),
            "added": added,
            "deleted": deleted,
            "cleared": cleared,
            "rendered": bool(self.window and getattr(self.window, "available", False)),
            "window_error": getattr(self.window, "error", None) if self.window is not None else "window disabled",
        }

    def clear(self):
        count = self.model.clear()
        self._push()
        return count

    def set_active(self, active):
        with self._lock:
            if active:
                self._active += 1
            else:
                self._active = max(0, self._active - 1)
        self._push()

    def status(self):
        model = self.model
        win = self.window
        with self._lock:
            active = self._active
            paused = self._is_paused()
            want_button = self.stop_button_enabled and (active > 0 or model.count() > 0 or paused)
        return {
            "count": model.count(),
            "item_ids": model.ids(),
            "window_available": bool(win and getattr(win, "available", False)),
            "window_error": getattr(win, "error", None) if win is not None else "window disabled",
            "stop_button": bool(self.stop_button_enabled),
            "stop_button_visible": bool(want_button),
            "stop_button_mode": "resume" if paused else "stop",
            "stop_position": self.stop_position,
            "default_ttl_ms": model.default_ttl_ms,
            "active": active,
            "visible": bool(model.count() > 0),
        }

    def _is_paused(self):
        tk = getattr(self.ctx, "takeover", None) if self.ctx is not None else None
        checker = getattr(tk, "is_paused", None) if tk is not None else None
        if callable(checker):
            try:
                return bool(checker())
            except Exception:
                return False
        return False

    def _button_mode(self):
        return "resume" if self._is_paused() else "stop"

    def on_stop_button(self):
        """停止按钮点击：未暂停时清空标注并触发急停回调；已暂停时触发恢复回调（由 default_on_stop 区分动作）。"""
        try:
            paused = self._is_paused()
            if not paused:
                self.model.clear()
            self._push()
        except Exception:
            pass
        cb = self.on_stop
        if callable(cb):
            try:
                cb()
            except Exception:
                pass

    # ---------------------------------------------------------------- 内部
    def _want_button(self):
        with self._lock:
            return self.stop_button_enabled and (
                self._active > 0 or self.model.count() > 0 or self._is_paused())

    def _snapshot(self, now):
        items = self.model.snapshot(now=now)
        # 计算简洁 key，避免无变化时重复渲染
        key_items = tuple(
            (it["id"], round(float(it.get("alpha", 1.0)), 2), it.get("updated"))
            for it in items
        )
        return items, key_items

    def _push(self):
        if not self._started and self.window is not None and self.window.available is False:
            # 还没 start（测试），直接返回
            return
        now = time.monotonic()
        items, key_items = self._snapshot(now)
        button = self._want_button()
        mode = self._button_mode()
        self._last_key = (key_items, button, mode)
        self._visible_overlay = bool(items)
        if self.window is not None and getattr(self.window, "available", False):
            try:
                self.window.update(items, button,
                                   getattr(self.window, "_origin", (0, 0)),
                                   getattr(self.window, "_size", (1920, 1080)),
                                   mode)
            except Exception:
                pass

    def _tick_loop(self):
        while not self._stop.is_set():
            try:
                now = time.monotonic()
                items, key_items = self._snapshot(now)
                button = self._want_button()
                mode = self._button_mode()
                key = (key_items, button, mode)
                if key != self._last_key or bool(items) != self._visible_overlay:
                    self._last_key = key
                    self._visible_overlay = bool(items)
                    if self.window is not None and getattr(self.window, "available", False):
                        self.window.update(items, button,
                                           getattr(self.window, "_origin", (0, 0)),
                                           getattr(self.window, "_size", (1920, 1080)),
                                           mode)
            except Exception:
                pass
            # 有条目（可能正在淡出）就 40ms 一拍；暂停中（按钮要尽快切换成恢复）100ms；空闲 300ms
            if self.model.count() > 0:
                interval = 0.04
            elif self._is_paused():
                interval = 0.1
            else:
                interval = 0.3
            self._stop.wait(interval)


def default_stop_button_position():
    return "top-right"


def default_on_stop(ctx):
    """屏上停止按钮被点：未暂停 → 清空叠加层 + 急停；已暂停 → 恢复/解除。

    急停后按钮留在屏上并变成「▶ 恢复」，再点一次即解除暂停；同时发事件通知 Node
    （action=stop / resume），Node 侧据此冻结/恢复，但不再杀引擎（否则按钮会随进程消失）。
    """
    takeover = getattr(ctx, "takeover", None)
    paused = False
    if takeover is not None:
        checker = getattr(takeover, "is_paused", None)
        if callable(checker):
            try:
                paused = bool(checker())
            except Exception:
                paused = False
    emit = getattr(ctx, "emit_event", None)
    if paused:
        # 注意：这里不在 overlay UI 线程直接改 takeover 状态。只发 resume 事件，
        # 由 Node 通过 stdin 发 control resume，在引擎主线程串行处理（排在正在收尾的
        # act 之后），避免旧 act 的取消检查把刚恢复的状态再次置回 took_over。
        if callable(emit):
            try:
                emit({"event": "stop_button", "action": "resume", "ts": time.time()})
            except Exception:
                pass
        return
    try:
        controller = getattr(ctx, "overlay", None)
        if controller is not None:
            controller.model.clear()
    except Exception:
        pass
    if takeover is not None:
        try:
            takeover.pause("用户按了屏上停止按钮", kind="panic")
        except Exception:
            pass
    if callable(emit):
        try:
            emit({"event": "stop_button", "action": "stop", "ts": time.time()})
        except Exception:
            pass


def _env_int(name, default, lo, hi):
    import os
    raw = os.environ.get(name)
    try:
        value = int(str(raw).strip()) if raw is not None and str(raw).strip() else int(default)
    except (TypeError, ValueError):
        value = int(default)
    return max(lo, min(hi, value))


def _env_bool(name, default=True):
    import os
    raw = os.environ.get(name)
    if raw is None:
        return bool(default)
    return str(raw).strip().lower() not in ("", "0", "false", "off", "no", "disabled")


def controller_from_ctx(ctx):
    default_ttl = _env_int("CU_LENS_OVERLAY_TTL", DEFAULT_TTL_MS, MIN_TTL_MS, MAX_TTL_MS)
    stop_button = _env_bool("CU_LENS_STOP_BUTTON", True)
    position = os.environ.get("CU_LENS_STOP_POSITION") or "top-right"
    return OverlayController(
        ctx,
        default_ttl_ms=default_ttl,
        stop_button=stop_button,
        stop_position=position,
        on_stop=lambda: default_on_stop(ctx),
    )


def run(ctx, args):
    """引擎 op=overlay 入口。"""
    controller = getattr(ctx, "overlay", None)
    if controller is None:
        controller = controller_from_ctx(ctx)
        controller.start()
        ctx.overlay = controller
        setattr(controller, "_close_on_ctx_close", True)
    return controller.apply(args)
