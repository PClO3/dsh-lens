"""Win32 纯 ctypes 封装（PROTOCOL §B ``win32.py``）。

只做「定位」：DPI、屏幕/显示器、顶层窗口枚举、窗口元数据、进程名、光标与输入可用性。
**不枚举子控件、不读可访问性树**（本项目走视觉路线）。

所有坐标都是屏幕物理像素：调用方应尽早调用 :func:`dpi_aware`，
让本进程按 per-monitor DPI aware 运行，这样 ``GetWindowRect``/``GetClientRect``
返回的就是物理像素，与 ``PIL.ImageGrab`` 一致。
"""

from __future__ import annotations

import ctypes
import os
import sys
from ctypes import wintypes as wt

# ---------------------------------------------------------------------------
# DLL / 常量
# ---------------------------------------------------------------------------

user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
try:
    shcore = ctypes.WinDLL("shcore", use_last_error=True)
except OSError:  # pragma: no cover - Win7 才没有 shcore
    shcore = None
try:
    dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)
except OSError:  # pragma: no cover
    dwmapi = None

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
TH32CS_SNAPPROCESS = 0x00000002

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79
SM_CXSCREEN = 0
SM_CYSCREEN = 1
LOGPIXELSX = 88
LOGPIXELSY = 90

MONITOR_DEFAULTTOPRIMARY = 1
MONITORINFOF_PRIMARY = 1
MDT_EFFECTIVE_DPI = 0
DWMWA_EXTENDED_FRAME_BOUNDS = 9
SW_SHOW = 5
SW_RESTORE = 9
GA_ROOT = 2

# ---------------------------------------------------------------------------
# 结构体 / 回调原型
# ---------------------------------------------------------------------------


class MONITORINFOEXW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wt.DWORD),
        ("rcMonitor", wt.RECT),
        ("rcWork", wt.RECT),
        ("dwFlags", wt.DWORD),
        ("szDevice", ctypes.c_wchar * 32),
    ]


WNDENUMPROC = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
MONITORENUMPROC = ctypes.WINFUNCTYPE(
    wt.BOOL, ctypes.c_void_p, wt.HDC, ctypes.POINTER(wt.RECT), wt.LPARAM
)

_MONITORINFO_PTR = ctypes.POINTER(MONITORINFOEXW)

user32.EnumWindows.argtypes = [WNDENUMPROC, wt.LPARAM]
user32.EnumWindows.restype = wt.BOOL
user32.GetWindowTextLengthW.argtypes = [wt.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetClassNameW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.IsWindowVisible.argtypes = [wt.HWND]
user32.IsWindowVisible.restype = wt.BOOL
user32.IsWindow.argtypes = [wt.HWND]
user32.IsWindow.restype = wt.BOOL
user32.IsIconic.argtypes = [wt.HWND]
user32.IsIconic.restype = wt.BOOL
user32.GetForegroundWindow.argtypes = []
user32.GetForegroundWindow.restype = wt.HWND
user32.SetForegroundWindow.argtypes = [wt.HWND]
user32.SetForegroundWindow.restype = wt.BOOL
user32.BringWindowToTop.argtypes = [wt.HWND]
user32.BringWindowToTop.restype = wt.BOOL
user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]
user32.ShowWindow.restype = wt.BOOL
user32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
user32.GetWindowThreadProcessId.restype = wt.DWORD
user32.AttachThreadInput.argtypes = [wt.DWORD, wt.DWORD, wt.BOOL]
user32.AttachThreadInput.restype = wt.BOOL
user32.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
user32.GetWindowRect.restype = wt.BOOL
user32.GetClientRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
user32.GetClientRect.restype = wt.BOOL
user32.ClientToScreen.argtypes = [wt.HWND, ctypes.POINTER(wt.POINT)]
user32.ClientToScreen.restype = wt.BOOL
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int
user32.EnumDisplayMonitors.argtypes = [wt.HDC, ctypes.POINTER(wt.RECT), MONITORENUMPROC, wt.LPARAM]
user32.EnumDisplayMonitors.restype = wt.BOOL
user32.GetMonitorInfoW.argtypes = [ctypes.c_void_p, _MONITORINFO_PTR]
user32.GetMonitorInfoW.restype = wt.BOOL
user32.GetCursorPos.argtypes = [ctypes.POINTER(wt.POINT)]
user32.GetCursorPos.restype = wt.BOOL
user32.FindWindowW.argtypes = [wt.LPCWSTR, wt.LPCWSTR]
user32.FindWindowW.restype = wt.HWND
user32.GetDC.argtypes = [wt.HWND]
user32.GetDC.restype = wt.HDC
user32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
user32.ReleaseDC.restype = ctypes.c_int
user32.SendInput.argtypes = [wt.UINT, ctypes.c_void_p, ctypes.c_int]
user32.SendInput.restype = wt.UINT

gdi32.GetDeviceCaps.argtypes = [wt.HDC, ctypes.c_int]
gdi32.GetDeviceCaps.restype = ctypes.c_int

kernel32.GetCurrentThreadId.argtypes = []
kernel32.GetCurrentThreadId.restype = wt.DWORD
kernel32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
kernel32.OpenProcess.restype = wt.HANDLE
kernel32.CloseHandle.argtypes = [wt.HANDLE]
kernel32.CloseHandle.restype = wt.BOOL
kernel32.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
kernel32.QueryFullProcessImageNameW.restype = wt.BOOL
kernel32.CreateToolhelp32Snapshot.argtypes = [wt.DWORD, wt.DWORD]
kernel32.CreateToolhelp32Snapshot.restype = wt.HANDLE
kernel32.Process32FirstW.argtypes = [wt.HANDLE, ctypes.c_void_p]
kernel32.Process32FirstW.restype = wt.BOOL
kernel32.Process32NextW.argtypes = [wt.HANDLE, ctypes.c_void_p]
kernel32.Process32NextW.restype = wt.BOOL
kernel32.GetLongPathNameW.argtypes = [wt.LPCWSTR, wt.LPWSTR, wt.DWORD]
kernel32.GetLongPathNameW.restype = wt.DWORD

if shcore is not None:
    try:
        shcore.SetProcessDpiAwareness.argtypes = [ctypes.c_int]
        shcore.SetProcessDpiAwareness.restype = ctypes.c_long
        shcore.GetDpiForMonitor.argtypes = [
            ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(wt.UINT), ctypes.POINTER(wt.UINT)
        ]
        shcore.GetDpiForMonitor.restype = ctypes.c_long
    except AttributeError:  # pragma: no cover
        shcore = None

if dwmapi is not None:
    try:
        dwmapi.DwmGetWindowAttribute.argtypes = [wt.HWND, wt.DWORD, ctypes.c_void_p, wt.DWORD]
        dwmapi.DwmGetWindowAttribute.restype = ctypes.c_long
    except AttributeError:  # pragma: no cover
        dwmapi = None


# ---------------------------------------------------------------------------
# DPI
# ---------------------------------------------------------------------------

_DPI_STATE = {"done": False, "ok": False, "note": ""}


def dpi_aware() -> bool:
    """进程级 DPI 感知（幂等）。优先 ``SetProcessDpiAwareness(2)``（per-monitor）。"""
    if _DPI_STATE["done"]:
        return bool(_DPI_STATE["ok"])

    ok = False
    note = ""
    if shcore is not None:
        try:
            hr = int(shcore.SetProcessDpiAwareness(2))
            code = hr & 0xFFFFFFFF
            if code == 0:
                ok = True
            elif code == 0x80070005:  # E_ACCESSDENIED：清单/早先调用已设置
                ok = True
                note = "DPI 感知已由进程清单设置"
            else:
                note = "SetProcessDpiAwareness(2) 失败 hr=0x%08x" % code
        except Exception as exc:  # pragma: no cover
            note = "SetProcessDpiAwareness(2) 异常: %s" % exc
    if not ok:
        try:
            ok = bool(user32.SetProcessDPIAware())
            note = note or "回退到 SetProcessDPIAware()"
        except Exception as exc:  # pragma: no cover
            note = (note + "; " if note else "") + "SetProcessDPIAware 失败: %s" % exc

    _DPI_STATE.update(done=True, ok=bool(ok), note=note)
    if note and not ok:
        print("[cu-lens][win32] %s" % note, file=sys.stderr)
    return bool(ok)


def dpi_info() -> dict:
    """返回 DPI 探测结果（诊断用）。"""
    return dict(_DPI_STATE)


# ---------------------------------------------------------------------------
# 屏幕 / 显示器
# ---------------------------------------------------------------------------


def _primary_dpi() -> int:
    """主显示器有效 DPI（失败返回 96）。"""
    try:
        hmon = user32.MonitorFromPoint(wt.POINT(0, 0), MONITOR_DEFAULTTOPRIMARY)
        if hmon:
            dx, dy = wt.UINT(), wt.UINT()
            if shcore is not None and int(
                shcore.GetDpiForMonitor(ctypes.c_void_p(hmon), MDT_EFFECTIVE_DPI,
                                        ctypes.byref(dx), ctypes.byref(dy))
            ) == 0:
                return int(dx.value) or 96
    except Exception:
        pass
    try:
        hdc = user32.GetDC(0)
        if hdc:
            try:
                value = int(gdi32.GetDeviceCaps(hdc, LOGPIXELSX))
            finally:
                user32.ReleaseDC(0, hdc)
            if value:
                return value
    except Exception:
        pass
    return 96


# MonitorFromPoint 原型（避免 64 位指针截断）
user32.MonitorFromPoint.argtypes = [wt.POINT, wt.DWORD]
user32.MonitorFromPoint.restype = wt.HANDLE


def _monitor_dpi(hmon) -> int:
    if shcore is None or not hmon:
        return 0
    try:
        dx, dy = wt.UINT(), wt.UINT()
        if int(shcore.GetDpiForMonitor(ctypes.c_void_p(hmon), MDT_EFFECTIVE_DPI,
                                       ctypes.byref(dx), ctypes.byref(dy))) == 0:
            return int(dx.value) or 0
    except Exception:
        pass
    return 0


def _list_monitors() -> list[dict]:
    found: list[dict] = []

    def _callback(hmon, hdc, lprc, lparam):
        info = MONITORINFOEXW()
        info.cbSize = ctypes.sizeof(MONITORINFOEXW)
        try:
            if not user32.GetMonitorInfoW(hmon, ctypes.byref(info)):
                return True
        except Exception:
            return True
        rect = info.rcMonitor
        dpi = _monitor_dpi(hmon) or _primary_dpi()
        found.append(
            {
                "x": int(rect.left),
                "y": int(rect.top),
                "width": int(rect.right - rect.left),
                "height": int(rect.bottom - rect.top),
                "primary": bool(int(info.dwFlags) & MONITORINFOF_PRIMARY),
                "dpi": int(dpi),
            }
        )
        return True

    try:
        user32.EnumDisplayMonitors(None, None, MONITORENUMPROC(_callback), 0)
    except Exception as exc:  # pragma: no cover
        print("[cu-lens][win32] EnumDisplayMonitors 失败: %s" % exc, file=sys.stderr)

    found.sort(key=lambda m: (m["x"], m["y"]))
    for index, monitor in enumerate(found):
        monitor["index"] = index
    return found


def virtual_screen_rect() -> dict:
    """整个虚拟桌面（所有显示器并集）的屏幕物理矩形。"""
    dpi_aware()
    try:
        x = int(user32.GetSystemMetrics(SM_XVIRTUALSCREEN))
        y = int(user32.GetSystemMetrics(SM_YVIRTUALSCREEN))
        w = int(user32.GetSystemMetrics(SM_CXVIRTUALSCREEN))
        h = int(user32.GetSystemMetrics(SM_CYVIRTUALSCREEN))
    except Exception:
        x = y = 0
        w = int(user32.GetSystemMetrics(SM_CXSCREEN))
        h = int(user32.GetSystemMetrics(SM_CYSCREEN))
    if w <= 0 or h <= 0:  # 无桌面（理论上不会）
        w, h = 1, 1
    return {"x": x, "y": y, "w": w, "h": h}


def screen_info() -> dict:
    """PROTOCOL ``hello.screen`` / ``probe.screen``。"""
    dpi_aware()
    virtual = virtual_screen_rect()
    monitors = _list_monitors()
    primary = next((m for m in monitors if m["primary"]), monitors[0] if monitors else None)
    dpi = int(primary.get("dpi") or 0) if primary else _primary_dpi()
    if not monitors:
        monitors = [
            {
                "index": 0,
                "x": virtual["x"],
                "y": virtual["y"],
                "width": virtual["w"],
                "height": virtual["h"],
                "primary": True,
                "dpi": dpi,
            }
        ]
    return {
        "x": virtual["x"],
        "y": virtual["y"],
        "width": virtual["w"],
        "height": virtual["h"],
        "dpi": dpi,
        "monitors": monitors,
    }


# ---------------------------------------------------------------------------
# 窗口辅助
# ---------------------------------------------------------------------------


def _rect_to_dict(rect) -> dict:
    return {
        "x": int(rect.left),
        "y": int(rect.top),
        "w": int(rect.right - rect.left),
        "h": int(rect.bottom - rect.top),
    }


def window_text(hwnd) -> str:
    try:
        length = int(user32.GetWindowTextLengthW(wt.HWND(hwnd)))
        if length <= 0:
            return ""
        buffer = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(wt.HWND(hwnd), buffer, length + 1)
        return buffer.value
    except Exception:
        return ""


def window_class(hwnd) -> str:
    try:
        buffer = ctypes.create_unicode_buffer(256)
        user32.GetClassNameW(wt.HWND(hwnd), buffer, 256)
        return buffer.value
    except Exception:
        return ""


def window_pid(hwnd) -> int | None:
    """窗口所属进程 pid；拿不到返回 None（不假装 0 是有效 pid）。"""
    pid = wt.DWORD(0)
    try:
        if not user32.GetWindowThreadProcessId(wt.HWND(int(hwnd)), ctypes.byref(pid)):
            return None
    except Exception:
        return None
    value = int(pid.value)
    return value if value > 0 else None


def window_from_point(x, y) -> int | None:
    """屏幕坐标 (x, y) 下的顶层窗口 hwnd（``WindowFromPoint`` + ``GetAncestor(GA_ROOT)``）。

    返回根窗口（顶层窗口），拿不到返回 None。用于指针动作注入前的“落点窗口”校验：
    坐标下面那个窗口才是真正会收到点击/滚轮的窗口。
    """
    dpi_aware()
    try:
        hwnd = int(user32.WindowFromPoint(wt.POINT(int(x), int(y))) or 0)
    except Exception:
        return None
    if not hwnd:
        return None
    try:
        root = int(user32.GetAncestor(wt.HWND(hwnd), GA_ROOT) or 0)
    except Exception:
        root = 0
    return root or hwnd


def is_window(hwnd) -> bool:
    try:
        return bool(user32.IsWindow(wt.HWND(int(hwnd))))
    except Exception:
        return False


def is_foreground(hwnd) -> bool:
    try:
        hwnd = int(hwnd)
        if not hwnd:
            return False
        return int(user32.GetForegroundWindow() or 0) == hwnd
    except Exception:
        return False


def foreground_window() -> int:
    try:
        return int(user32.GetForegroundWindow() or 0)
    except Exception:
        return 0


def window_rect(hwnd) -> dict:
    dpi_aware()
    rect = wt.RECT()
    try:
        if not user32.GetWindowRect(wt.HWND(int(hwnd)), ctypes.byref(rect)):
            return {"x": 0, "y": 0, "w": 0, "h": 0}
    except Exception:
        return {"x": 0, "y": 0, "w": 0, "h": 0}
    return _rect_to_dict(rect)


def dwm_rect(hwnd) -> dict | None:
    """DWM 可见外框（不含投影阴影）；失败返回 None。"""
    dpi_aware()
    if dwmapi is None:
        return None
    rect = wt.RECT()
    try:
        hr = int(
            dwmapi.DwmGetWindowAttribute(
                wt.HWND(int(hwnd)), DWMWA_EXTENDED_FRAME_BOUNDS, ctypes.byref(rect),
                ctypes.sizeof(rect),
            )
        )
    except Exception:
        return None
    if (hr & 0xFFFFFFFF) != 0:
        return None
    result = _rect_to_dict(rect)
    if result["w"] <= 0 or result["h"] <= 0:
        return None
    return result


def client_rect(hwnd) -> dict:
    """客户区在屏幕坐标下的矩形（``GetClientRect`` + ``ClientToScreen(0,0)``）。"""
    dpi_aware()
    hwnd = int(hwnd)
    rect = wt.RECT()
    try:
        if not user32.GetClientRect(wt.HWND(hwnd), ctypes.byref(rect)):
            return {"x": 0, "y": 0, "w": 0, "h": 0}
        point = wt.POINT(0, 0)
        if not user32.ClientToScreen(wt.HWND(hwnd), ctypes.byref(point)):
            return {"x": 0, "y": 0, "w": int(rect.right), "h": int(rect.bottom)}
    except Exception:
        return {"x": 0, "y": 0, "w": 0, "h": 0}
    return {
        "x": int(point.x),
        "y": int(point.y),
        "w": int(rect.right - rect.left),
        "h": int(rect.bottom - rect.top),
    }


# ---------------------------------------------------------------------------
# 进程名
# ---------------------------------------------------------------------------

_PROC_CACHE: dict[int, str] = {}
_PROC_PATH_CACHE: dict[int, str | None] = {}


def process_path(pid) -> str | None:
    """进程 image 全路径；拿不到返回 None。"""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return None
    if pid <= 0:
        return None
    if pid in _PROC_PATH_CACHE:
        return _PROC_PATH_CACHE[pid]
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        _PROC_PATH_CACHE[pid] = None
        return None
    try:
        size = wt.DWORD(32768)
        buffer = ctypes.create_unicode_buffer(size.value)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
            path = buffer.value or None
        else:
            path = None
    except Exception:
        path = None
    finally:
        kernel32.CloseHandle(handle)
    _PROC_PATH_CACHE[pid] = path
    return path


def process_name(pid) -> str:
    """可执行文件基名（小写、去 ``.exe``），例如 ``msedge``；失败返回空串。"""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return ""
    if pid <= 0:
        return ""
    cached = _PROC_CACHE.get(pid)
    if cached is not None:
        return cached
    path = process_path(pid)
    if path:
        base = path.replace("/", "\\").rsplit("\\", 1)[-1]
        if base.lower().endswith(".exe"):
            base = base[:-4]
        name = base.lower()
    else:
        name = ""
    _PROC_CACHE[pid] = name
    return name


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD),
        ("cntUsage", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
        ("th32ModuleID", wt.DWORD),
        ("cntThreads", wt.DWORD),
        ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wt.DWORD),
        ("szExeFile", wt.WCHAR * 260),
    ]


def list_processes() -> list[dict]:
    """进程快照 ``[{pid, name, path}]``（给 probe.processes 用）。"""
    snapshot = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    invalid = ctypes.c_void_p(-1).value
    if not snapshot or getattr(snapshot, "value", snapshot) == invalid:
        raise OSError("CreateToolhelp32Snapshot 失败")
    rows: list[dict] = []
    try:
        entry = _PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
        ok = bool(kernel32.Process32FirstW(snapshot, ctypes.byref(entry)))
        while ok:
            pid = int(entry.th32ProcessID)
            if pid:
                rows.append({"pid": pid, "name": entry.szExeFile or None, "path": None})
            entry.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
            ok = bool(kernel32.Process32NextW(snapshot, ctypes.byref(entry)))
    finally:
        kernel32.CloseHandle(snapshot)
    for row in rows:
        row["path"] = process_path(row["pid"])
    rows.sort(key=lambda item: item["pid"])
    return rows


# ---------------------------------------------------------------------------
# 窗口信息 / 枚举 / 查找
# ---------------------------------------------------------------------------


def _window_info(hwnd, fg_hwnd: int | None = None) -> dict:
    dpi_aware()
    hwnd = int(hwnd)
    if fg_hwnd is None:
        fg_hwnd = foreground_window()
    pid = window_pid(hwnd)
    return {
        "hwnd": hwnd,
        "title": window_text(hwnd),
        "class": window_class(hwnd),
        "pid": pid,
        "process": process_name(pid),
        "rect": dwm_rect(hwnd) or window_rect(hwnd),
        "client": client_rect(hwnd),
        "foreground": hwnd == fg_hwnd,
        "minimized": bool(user32.IsIconic(wt.HWND(hwnd))),
        "visible": bool(user32.IsWindowVisible(wt.HWND(hwnd))),
    }


def window_info(hwnd) -> dict | None:
    """单个顶层窗口的元数据；hwnd 无效返回 None。"""
    try:
        hwnd = int(hwnd)
    except (TypeError, ValueError):
        return None
    if hwnd <= 0 or not is_window(hwnd):
        return None
    return _window_info(hwnd)


def list_windows(visible_only: bool = True) -> list[dict]:
    """``EnumWindows`` 顶层窗口清单（默认只要可见、有标题的窗口）。"""
    dpi_aware()
    fg_hwnd = foreground_window()
    windows: list[dict] = []

    def _callback(hwnd, lparam):
        hwnd = int(hwnd or 0)
        if not hwnd:
            return True
        try:
            if visible_only and not user32.IsWindowVisible(wt.HWND(hwnd)):
                return True
            if int(user32.GetWindowTextLengthW(wt.HWND(hwnd))) <= 0:
                return True
            windows.append(_window_info(hwnd, fg_hwnd))
        except Exception:
            pass
        return True

    user32.EnumWindows(WNDENUMPROC(_callback), 0)
    return windows


def _select_candidate(candidates: list[int], fg_hwnd: int) -> int | None:
    if not candidates:
        return None
    for hwnd in candidates:
        if hwnd == fg_hwnd:
            return hwnd
    for hwnd in candidates:
        try:
            if not user32.IsIconic(wt.HWND(hwnd)):
                return hwnd
        except Exception:
            return hwnd
    return candidates[0]


def find_window(title_contains=None, hwnd=None, pid=None, foreground: bool = False,
                include_hidden: bool = False) -> dict | None:
    """按标题/句柄/pid/前台查找一个顶层窗口，返回 :func:`window_info` 结构。

    优先级：``foreground`` > ``hwnd`` > ``pid`` > ``title_contains``。
    标题匹配大小写不敏感（子串）；多个命中时优先“当前前台 / 精确标题 / 非最小化”。
    """
    dpi_aware()
    if foreground:
        hwnd_now = foreground_window()
        return window_info(hwnd_now) if hwnd_now else None

    if hwnd is not None:
        try:
            hwnd = int(hwnd)
        except (TypeError, ValueError):
            return None
        return window_info(hwnd) if hwnd else None

    if pid is not None:
        try:
            pid = int(pid)
        except (TypeError, ValueError):
            return None
        matches: list[int] = []

        def _by_pid(handle, lparam):
            try:
                handle = int(handle or 0)
                if not handle or (not include_hidden and not user32.IsWindowVisible(wt.HWND(handle))):
                    return True
                if window_pid(handle) != pid:
                    return True
                if int(user32.GetWindowTextLengthW(wt.HWND(handle))) <= 0:
                    return True
                matches.append(handle)
            except Exception:
                pass
            return True

        user32.EnumWindows(WNDENUMPROC(_by_pid), 0)
        chosen = _select_candidate(matches, foreground_window())
        return window_info(chosen) if chosen else None

    if title_contains is None:
        return None
    needle = str(title_contains).strip()
    if not needle:
        return None
    needle_cf = needle.casefold()
    matches: list[tuple[int, str]] = []

    def _by_title(handle, lparam):
        try:
            handle = int(handle or 0)
            if not handle or (not include_hidden and not user32.IsWindowVisible(wt.HWND(handle))):
                return True
            title = window_text(handle)
            if title and needle_cf in title.casefold():
                matches.append((handle, title))
        except Exception:
            pass
        return True

    user32.EnumWindows(WNDENUMPROC(_by_title), 0)
    if not matches:
        return None
    fg_hwnd = foreground_window()
    if include_hidden:
        try:
            matches.sort(key=lambda item: 0 if user32.IsWindowVisible(wt.HWND(item[0])) else 1)
        except Exception:
            pass
    exact = [item for item in matches if item[1].casefold() == needle_cf]
    candidates = [item[0] for item in exact] or [item[0] for item in matches]
    chosen = _select_candidate(candidates, fg_hwnd)
    return window_info(chosen) if chosen else None


def find_window_by_class(class_name: str) -> dict | None:
    """按窗口类名找第一个可见窗口（taskbar 用）。"""
    try:
        hwnd = int(user32.FindWindowW(str(class_name), None) or 0)
    except Exception:
        hwnd = 0
    return window_info(hwnd) if hwnd else None


# ---------------------------------------------------------------------------
# 前台 / 输入可用性
# ---------------------------------------------------------------------------


def set_foreground(hwnd) -> bool:
    """把窗口带到前台；返回最终是否确实在前台（不做长期等待）。"""
    try:
        hwnd = int(hwnd)
    except (TypeError, ValueError):
        return False
    if hwnd <= 0 or not is_window(hwnd):
        return False
    if is_foreground(hwnd):
        return True
    try:
        if user32.IsIconic(wt.HWND(hwnd)):
            user32.ShowWindow(wt.HWND(hwnd), SW_RESTORE)
        elif not user32.IsWindowVisible(wt.HWND(hwnd)):
            user32.ShowWindow(wt.HWND(hwnd), SW_SHOW)
        if user32.SetForegroundWindow(wt.HWND(hwnd)) and is_foreground(hwnd):
            return True
    except Exception:
        pass

    # 常见限制：前台线程不同。短暂 attach 后再试（仍然遵守「不假装成功」）。
    fg = foreground_window()
    current = int(kernel32.GetCurrentThreadId())
    target_thread = int(user32.GetWindowThreadProcessId(wt.HWND(hwnd), None) or 0)
    fg_thread = int(user32.GetWindowThreadProcessId(wt.HWND(fg), None) or 0) if fg else 0
    attached = False
    try:
        if fg_thread and fg_thread != current:
            attached = bool(user32.AttachThreadInput(current, fg_thread, True))
        user32.BringWindowToTop(wt.HWND(hwnd))
        user32.SetForegroundWindow(wt.HWND(hwnd))
    except Exception:
        pass
    finally:
        if attached:
            try:
                user32.AttachThreadInput(current, fg_thread, False)
            except Exception:
                pass
    return is_foreground(hwnd)


def cursor_pos() -> dict | None:
    point = wt.POINT()
    try:
        if not user32.GetCursorPos(ctypes.byref(point)):
            return None
    except Exception:
        return None
    return {"x": int(point.x), "y": int(point.y)}


def probe_input() -> dict:
    """无害探测输入可用性：只读光标 + ``SendInput(0)``（0 个事件是 API 正常）。"""
    position = cursor_pos()
    available = position is not None
    note = ""
    try:
        sent = int(user32.SendInput(0, None, 0) or 0)
    except Exception as exc:  # pragma: no cover
        sent = -1
        note = "SendInput(0) 异常: %s" % exc
    if not available:
        note = "GetCursorPos 不可读，输入后端可能不可用"
    elif sent != 0 and not note:
        note = "SendInput(0) 返回 %d（预期 0）" % sent
    return {"available": bool(available), "note": note, "cursor": position}


__all__ = [
    "dpi_aware", "dpi_info", "screen_info", "virtual_screen_rect", "monitors",
    "window_text", "window_class", "window_pid", "window_from_point",
    "is_window", "is_foreground",
    "foreground_window", "window_rect", "dwm_rect", "client_rect", "window_info",
    "list_windows", "find_window", "find_window_by_class", "set_foreground",
    "process_name", "process_path", "list_processes", "cursor_pos", "probe_input",
]

# 兼容别名（其它实现可能用到的叫法）
monitors = _list_monitors
