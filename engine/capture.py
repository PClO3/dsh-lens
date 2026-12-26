"""截图（PROTOCOL §B ``capture.py``）。

目标：``foreground`` / ``screen`` / ``window`` / ``taskbar``；
窗口默认截 **client 区**（``GetClientRect`` + ``ClientToScreen``），
``include_chrome=True`` 时用 DWM 可见外框（``DwmGetWindowAttribute``）。
区域与屏幕求交；截图走 ``PIL.ImageGrab``（``all_screens=True``，物理像素）。

注意：这是**屏幕像素**截图——窗口被遮挡时只能截到遮挡后的画面。
"""

from __future__ import annotations

import ctypes
import os
import sys
import threading
import time
from dataclasses import dataclass, field
from ctypes import wintypes as wt
from typing import Optional

from PIL import Image, ImageGrab

import win32


class CaptureError(Exception):
    """截图失败；``code`` 用 PROTOCOL 固定错误码。"""

    def __init__(self, code: str, message: str, detail: dict | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail or {}

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message, "detail": self.detail}


@dataclass
class GrabResult:
    image: Image.Image
    screen_rect: dict
    window: Optional[dict]
    screen: dict
    target: str
    notes: list = field(default_factory=list)
    grabbed_at: float = 0.0
    # 快速 GDI 抓屏的原始像素缓冲（4 字节/像素 BGRX，top-down）；PIL 回退路径为 None。
    # 仅用于 hotcache 做 O(n) memcmp 帧比较，调用方不得修改它。
    raw_bytes: Optional[bytes] = None


_VALID_TARGETS = ("foreground", "screen", "window", "taskbar")


def _as_int(value, name: str) -> int:
    if isinstance(value, bool):
        raise CaptureError("bad_args", "%s 必须是整数" % name)
    try:
        return int(value)
    except (TypeError, ValueError):
        raise CaptureError("bad_args", "%s 必须是整数，收到 %r" % (name, value))


def _normalize_region(region) -> dict | None:
    if region is None:
        return None
    if not isinstance(region, dict):
        raise CaptureError("bad_args", "region 必须是 {x,y,w,h}")
    rect = {
        "x": _as_int(region.get("x", 0), "region.x"),
        "y": _as_int(region.get("y", 0), "region.y"),
        "w": _as_int(region.get("w", 0), "region.w"),
        "h": _as_int(region.get("h", 0), "region.h"),
    }
    if rect["w"] <= 0 or rect["h"] <= 0:
        raise CaptureError("bad_args", "region 的 w/h 必须 > 0")
    return rect


def _intersect(a: dict, b: dict) -> dict | None:
    """两个 ``{x,y,w,h}`` 的交集；无交集返回 None。"""
    x0 = max(int(a["x"]), int(b["x"]))
    y0 = max(int(a["y"]), int(b["y"]))
    x1 = min(int(a["x"]) + int(a["w"]), int(b["x"]) + int(b["w"]))
    y1 = min(int(a["y"]) + int(a["h"]), int(b["y"]) + int(b["h"]))
    if x1 <= x0 or y1 <= y0:
        return None
    return {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}


def _validate_window_arg(window) -> dict:
    """把 see/args.window 统一成 ``find_window`` 的关键字参数。"""
    if window is None:
        raise CaptureError("bad_args", "target=window 需要 window 参数")
    if isinstance(window, int):
        return {"hwnd": window}
    if not isinstance(window, dict):
        raise CaptureError("bad_args", "window 必须是对象 {title_contains|hwnd|pid}")
    kwargs: dict = {}
    if window.get("hwnd") not in (None, ""):
        kwargs["hwnd"] = _as_int(window["hwnd"], "window.hwnd")
    if window.get("pid") not in (None, ""):
        kwargs["pid"] = _as_int(window["pid"], "window.pid")
    title = window.get("title_contains")
    if title not in (None, ""):
        kwargs["title_contains"] = str(title)
    if not kwargs:
        raise CaptureError("bad_args", "window 需要 title_contains / hwnd / pid 之一")
    return kwargs


def _resolve_target(target: str, window, include_chrome: bool):
    """返回 ``(rect, window_info, notes)``；rect 是未与屏幕求交的屏幕物理矩形。"""
    notes: list[str] = []
    target = (target or "foreground").strip().lower()
    if target not in _VALID_TARGETS:
        raise CaptureError("bad_args", "target 必须是 %s，收到 %r" % ("/".join(_VALID_TARGETS), target))

    if target == "screen":
        virtual = win32.virtual_screen_rect()
        return {"x": virtual["x"], "y": virtual["y"], "w": virtual["w"], "h": virtual["h"]}, None, notes

    if target == "taskbar":
        info = win32.find_window_by_class("Shell_TrayWnd")
        if not info:
            raise CaptureError("not_found", "没有找到任务栏窗口（Shell_TrayWnd）")
        notes.append("任务栏截图按屏幕像素抓取")
        return dict(win32.window_rect(info["hwnd"])), info, notes

    # foreground / window
    if target == "foreground":
        hwnd = win32.foreground_window()
        if not hwnd:
            raise CaptureError("not_found", "没有前台窗口")
        info = win32.window_info(hwnd)
        if not info:
            raise CaptureError("not_found", "前台窗口无效")
    else:
        info = win32.find_window(**_validate_window_arg(window))
        if not info:
            raise CaptureError("not_found", "未找到目标窗口")

    if info.get("minimized"):
        raise CaptureError(
            "not_found",
            "窗口已最小化，无法按屏幕像素截图（先执行 focus_window 恢复窗口）",
            {"hwnd": info.get("hwnd"), "title": info.get("title")},
        )

    rect = dict(info["client"]) if not include_chrome else dict(info["rect"])
    if rect["w"] <= 0 or rect["h"] <= 0:
        raise CaptureError(
            "not_found", "窗口区域为空（不可见或尺寸为 0）",
            {"hwnd": info.get("hwnd"), "title": info.get("title")},
        )
    notes.append("按屏幕像素截图：窗口被遮挡时只能看到遮挡后的画面")
    if not include_chrome:
        notes.append("默认只截 client 区（不含标题栏/边框）；include_chrome=true 才截整窗")
    if not info.get("foreground"):
        notes.append("目标窗口不在前台，截图中可能包含其它窗口的遮挡")
    return rect, info, notes


# ---------------------------------------------------------------------------
# 快速抓屏：ctypes GDI BitBlt 到复用的 32bpp top-down DIB。
# 比 PIL.ImageGrab.grab 少一次整屏抓取/裁剪与 Python 分配；每线程复用 HDC/位图。
# 失败或负坐标（多屏原点在左侧）时自动回退到 PIL 路径，语义不变。
# 环境变量 CU_LENS_FAST_CAPTURE=0 可强制走 PIL（诊断/对照用）。
# ---------------------------------------------------------------------------
_SRCCOPY = 0x00CC0020
_CAPTUREBLT = 0x40000000
_DIB_RGB_COLORS = 0
# 默认不带 CAPTUREBLT：对屏幕 DC 用 BitBlt + CAPTUREBLT 会让鼠标指针闪烁（后台活帧/
# 热缓存每秒抓多次时尤其明显）。不带 CAPTUREBLT 时 layered 窗口本来就不会被截进来，
# 叠加层/停止按钮天然不污染截图。确需抓其它应用的 layered 窗口（菜单/输入法候选框）
# 可设环境变量 CU_LENS_CAPTUREBLT=1；叠加层可见时仍强制关掉。
_CAPTUREBLT_ON = (
    os.environ.get("CU_LENS_CAPTUREBLT") or ""
).strip().lower() in ("1", "true", "yes", "on")
# 叠加层（overlay.py）可见时设为 True：强制去掉 CAPTUREBLT（兼容旧的调用方）。
_EXCLUDE_LAYERED = False
_EXCLUDE_LOCK = threading.Lock()


def set_exclude_layered(enabled: bool) -> None:
    global _EXCLUDE_LAYERED
    with _EXCLUDE_LOCK:
        _EXCLUDE_LAYERED = bool(enabled)


def exclude_layered() -> bool:
    with _EXCLUDE_LOCK:
        return _EXCLUDE_LAYERED


class _BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wt.DWORD),
        ("biWidth", wt.LONG),
        ("biHeight", wt.LONG),
        ("biPlanes", wt.WORD),
        ("biBitCount", wt.WORD),
        ("biCompression", wt.DWORD),
        ("biSizeImage", wt.DWORD),
        ("biXPelsPerMeter", wt.LONG),
        ("biYPelsPerMeter", wt.LONG),
        ("biClrUsed", wt.DWORD),
        ("biClrImportant", wt.DWORD),
    ]


class _BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", _BITMAPINFOHEADER), ("bmiColors", wt.DWORD * 3)]


_FAST_LOCK = threading.Lock()
_FAST_READY = False
_FAST_OK = False


def _setup_fast_gdi() -> bool:
    global _FAST_READY, _FAST_OK
    if _FAST_READY:
        return _FAST_OK
    with _FAST_LOCK:
        if _FAST_READY:
            return _FAST_OK
        try:
            u32 = win32.user32
            g32 = win32.gdi32
            u32.GetDC.argtypes = [wt.HWND]
            u32.GetDC.restype = wt.HDC
            u32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
            u32.ReleaseDC.restype = ctypes.c_int
            g32.CreateCompatibleDC.argtypes = [wt.HDC]
            g32.CreateCompatibleDC.restype = wt.HDC
            g32.CreateDIBSection.argtypes = [
                wt.HDC, ctypes.POINTER(_BITMAPINFO), wt.UINT,
                ctypes.POINTER(ctypes.c_void_p), wt.HANDLE, wt.DWORD,
            ]
            g32.CreateDIBSection.restype = wt.HBITMAP
            g32.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
            g32.SelectObject.restype = wt.HGDIOBJ
            g32.BitBlt.argtypes = [
                wt.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                wt.HDC, ctypes.c_int, ctypes.c_int, wt.DWORD,
            ]
            g32.BitBlt.restype = wt.BOOL
            g32.DeleteObject.argtypes = [wt.HGDIOBJ]
            g32.DeleteObject.restype = wt.BOOL
            g32.DeleteDC.argtypes = [wt.HDC]
            g32.DeleteDC.restype = wt.BOOL
            _FAST_OK = True
        except Exception as exc:  # pragma: no cover
            print("[cu-lens][capture] fast GDI 初始化失败，回退 PIL: %s" % exc, file=sys.stderr)
            _FAST_OK = False
        _FAST_READY = True
        return _FAST_OK


class _FastSurface:
    """线程本地的屏幕 DC + 内存 DIB 缓冲（按尺寸复用）。"""

    __slots__ = ("screen_dc", "mem_dc", "bitmap", "bits", "old", "width", "height")

    def __init__(self):
        self.screen_dc = None
        self.mem_dc = None
        self.bitmap = None
        self.bits = None
        self.old = None
        self.width = 0
        self.height = 0

    def release_bitmap(self):
        g32 = win32.gdi32
        try:
            if self.mem_dc and self.old:
                g32.SelectObject(self.mem_dc, self.old)
        except Exception:
            pass
        try:
            if self.bitmap:
                g32.DeleteObject(self.bitmap)
        except Exception:
            pass
        self.bitmap = None
        self.bits = None
        self.old = None

    def ensure(self, width: int, height: int) -> bool:
        if not _setup_fast_gdi():
            return False
        u32 = win32.user32
        g32 = win32.gdi32
        try:
            if self.screen_dc is None:
                self.screen_dc = u32.GetDC(0)
                if not self.screen_dc:
                    return False
            if self.mem_dc is None:
                self.mem_dc = g32.CreateCompatibleDC(self.screen_dc)
                if not self.mem_dc:
                    return False
            if self.bitmap is not None and self.width == width and self.height == height:
                return True
            self.release_bitmap()
            bmi = _BITMAPINFO()
            bmi.bmiHeader.biSize = ctypes.sizeof(_BITMAPINFOHEADER)
            bmi.bmiHeader.biWidth = width
            bmi.bmiHeader.biHeight = -height  # top-down
            bmi.bmiHeader.biPlanes = 1
            bmi.bmiHeader.biBitCount = 32
            bmi.bmiHeader.biCompression = 0
            bits = ctypes.c_void_p()
            hbmp = g32.CreateDIBSection(
                self.mem_dc, ctypes.byref(bmi), _DIB_RGB_COLORS,
                ctypes.byref(bits), None, 0,
            )
            if not hbmp or not bits.value:
                if hbmp:
                    g32.DeleteObject(hbmp)
                return False
            old = g32.SelectObject(self.mem_dc, hbmp)
            self.bitmap = hbmp
            self.bits = bits
            self.old = old
            self.width = width
            self.height = height
            return True
        except Exception:  # pragma: no cover
            return False

    def capture(self, x: int, y: int, width: int, height: int):
        if width <= 0 or height <= 0 or width > 20000 or height > 20000:
            return None
        if not self.ensure(width, height):
            return None
        g32 = win32.gdi32
        flags = _SRCCOPY
        if _CAPTUREBLT_ON and not exclude_layered():
            flags |= _CAPTUREBLT
        try:
            ok = g32.BitBlt(self.mem_dc, 0, 0, width, height, self.screen_dc, x, y, flags)
            if not ok:
                ok = g32.BitBlt(self.mem_dc, 0, 0, width, height, self.screen_dc, x, y, _SRCCOPY)
            if not ok:
                return None
            data = ctypes.string_at(self.bits, width * height * 4)
            image = Image.frombuffer("RGB", (width, height), data, "raw", "BGRX", 0, 1)
            return image, data
        except Exception:  # pragma: no cover
            return None


_TLS = threading.local()


def _fast_grab_pixels(rect: dict):
    """快速路径返回 ``(RGB PIL.Image, raw_bytes)``；不可用/失败返回 None（调用方回退 PIL）。"""
    env = os.environ.get("CU_LENS_FAST_CAPTURE")
    if env is not None and env.strip().lower() in ("", "0", "false", "off", "no"):
        return None
    x, y, w, h = int(rect["x"]), int(rect["y"]), int(rect["w"]), int(rect["h"])
    if w <= 0 or h <= 0:
        return None
    # 负坐标（虚拟桌面原点在主屏左侧/上方）交给 Pillow 的 all_screens 路径处理。
    if x < 0 or y < 0:
        return None
    win32.dpi_aware()
    surface = getattr(_TLS, "surface", None)
    if surface is None:
        surface = _FastSurface()
        _TLS.surface = surface
    return surface.capture(x, y, w, h)


def _grab_pixels(rect: dict):
    """按屏幕矩形抓取物理像素。返回 ``(image, raw_bytes|None)``。

    先走快速 GDI 路径，失败回退 PIL（all_screens bbox；此时 raw_bytes=None）。
    """
    x, y, w, h = int(rect["x"]), int(rect["y"]), int(rect["w"]), int(rect["h"])
    fast = _fast_grab_pixels(rect)
    if fast is not None:
        return fast
    try:
        image = ImageGrab.grab(bbox=(x, y, x + w, y + h), all_screens=True)
    except Exception as exc:
        raise CaptureError("engine_error", "屏幕截图失败: %s" % exc, {"rect": rect}) from exc
    if image.size != (w, h):
        # 极少数情况下 bbox 路径与虚拟屏幕原点不一致：退回全屏抓取再裁。
        try:
            full = ImageGrab.grab(all_screens=True)
            virtual = win32.virtual_screen_rect()
            left, top = x - virtual["x"], y - virtual["y"]
            if 0 <= left and 0 <= top and left + w <= full.width and top + h <= full.height:
                image = full.crop((left, top, left + w, top + h))
            else:
                raise CaptureError(
                    "engine_error",
                    "截图尺寸不一致：期望 %dx%d，实际 %dx%d" % (w, h, image.width, image.height),
                    {"rect": rect, "virtual": virtual},
                )
        except CaptureError:
            raise
        except Exception as exc:
            raise CaptureError("engine_error", "屏幕截图裁剪失败: %s" % exc, {"rect": rect}) from exc
    return image.convert("RGB"), None


def grab(target: str = "foreground", window=None, region=None, include_chrome: bool = False,
         screen_info=None) -> GrabResult:
    """截取目标区域。

    参数：
      target         ``foreground|screen|window|taskbar``
      window         target=window 时 ``{title_contains|hwnd|pid}``
      region         可选屏幕矩形 ``{x,y,w,h}``，与 target 求交
      include_chrome 窗口截图是否含标题栏/边框（DWM 外框）
      screen_info    可传入 :func:`win32.screen_info` 结果避免重复查询

    返回 :class:`GrabResult`；失败抛 :class:`CaptureError`。
    """
    win32.dpi_aware()
    started = time.time()
    target = (target or "foreground").strip().lower()
    region = _normalize_region(region)
    screen = dict(screen_info) if isinstance(screen_info, dict) else win32.screen_info()

    rect, window_info, notes = _resolve_target(target, window, include_chrome)

    if region is not None:
        merged = _intersect(rect, region)
        if merged is None:
            raise CaptureError(
                "not_found", "截图区域为空（region 与目标窗口/屏幕无交集）",
                {"rect": rect, "region": region},
            )
        rect = merged

    virtual = {
        "x": int(screen.get("x", 0)), "y": int(screen.get("y", 0)),
        "w": int(screen.get("width", 0)), "h": int(screen.get("height", 0)),
    }
    clipped = _intersect(rect, virtual)
    if clipped is None:
        raise CaptureError(
            "not_found", "截图区域在屏幕外（与虚拟屏幕无交集）",
            {"rect": rect, "screen": virtual},
        )
    if clipped != rect:
        notes.append("截图区域已裁剪到屏幕边界内")
        rect = clipped

    image, raw_bytes = _grab_pixels(rect)
    if image.size != (rect["w"], rect["h"]):  # 兜底，理论上不会发生
        raise CaptureError(
            "engine_error",
            "截图尺寸不一致：期望 %dx%d，实际 %dx%d" % (rect["w"], rect["h"], image.width, image.height),
            {"rect": rect},
        )

    return GrabResult(
        image=image,
        screen_rect={"x": int(rect["x"]), "y": int(rect["y"]), "w": int(rect["w"]), "h": int(rect["h"])},
        window=window_info,
        screen=screen,
        target=target,
        notes=notes,
        grabbed_at=started,
        raw_bytes=raw_bytes,
    )


def grab_png(target: str = "foreground", window=None, region=None, include_chrome: bool = False,
             out_path=None, screen_info=None) -> GrabResult:
    """同 :func:`grab`，额外把图保存到 ``out_path``（可选）。"""
    result = grab(target, window, region, include_chrome, screen_info)
    if out_path is not None:
        result.image.save(str(out_path), format="PNG")
    return result


__all__ = ["CaptureError", "GrabResult", "grab", "grab_png"]
