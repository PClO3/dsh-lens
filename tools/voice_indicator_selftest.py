#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""voice_indicator（语音输入状态小浮窗）真实窗口自检。

运行（需要带 Pillow 的 Python，建议用 DSH 运行时 Python 3.12）：
  python tools/voice_indicator_selftest.py
末行固定输出：RESULT voice-indicator pass=N fail=M

会在屏幕上短暂显示小浮窗（约 2–4 秒），验证：
  A. 进程内直接驱动 IndicatorWindow：
     - 窗口样式 WS_EX_LAYERED|TRANSPARENT|TOOLWINDOW|TOPMOST|NOACTIVATE；
     - GetWindowDisplayAffinity = WDA_EXCLUDEFROMCAPTURE(0x11)；
     - 显示后不抢前台（GetForegroundWindow 不变）、WindowFromPoint 穿透到下方窗口；
     - 位置按 top-center 落在主屏工作区；
     - 不带 CAPTUREBLT 的 GDI BitBlt 抓屏（引擎 lens_screenshot 的抓法）截不到小浮窗；
     - 录音中 1.2s 后仍显示；终态 TTL 到期自动隐藏；hide 命令隐藏；六种 kind 都能画。
  B. 经 hotkey_helper.py 子进程 stdin indicator 命令驱动（--no-hotkeys：不注册热键、不录音）：
     - ready 上报 indicator=true 与位置；窗口出现/位置正确/终态自动隐藏/hide；
     - --no-indicator 时 ready 上报 indicator=false 且不创建窗口。
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import json
import os
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))
ENGINE = os.path.join(ROOT, "engine")
if ENGINE not in sys.path:
    sys.path.insert(0, ENGINE)

import voice_indicator as vi  # noqa: E402

user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)

user32.IsWindowVisible.argtypes = [wt.HWND]
user32.IsWindowVisible.restype = wt.BOOL
user32.GetWindowLongW.argtypes = [wt.HWND, ctypes.c_int]
user32.GetWindowLongW.restype = ctypes.c_long
user32.GetWindowDisplayAffinity.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
user32.GetWindowDisplayAffinity.restype = wt.BOOL
user32.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
user32.GetWindowRect.restype = wt.BOOL
user32.GetForegroundWindow.restype = wt.HWND
user32.FindWindowW.argtypes = [wt.LPCWSTR, wt.LPCWSTR]
user32.FindWindowW.restype = wt.HWND
user32.SystemParametersInfoW.argtypes = [wt.UINT, wt.UINT, ctypes.c_void_p, wt.UINT]
user32.SystemParametersInfoW.restype = wt.BOOL
user32.GetDC.argtypes = [wt.HWND]
user32.GetDC.restype = wt.HDC
user32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
user32.ReleaseDC.restype = ctypes.c_int


class POINT(ctypes.Structure):
    _fields_ = [("x", wt.LONG), ("y", wt.LONG)]


user32.WindowFromPoint.argtypes = [POINT]
user32.WindowFromPoint.restype = wt.HWND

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
gdi32.BitBlt.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                         wt.HDC, ctypes.c_int, ctypes.c_int, wt.DWORD]
gdi32.BitBlt.restype = wt.BOOL


def work_area():
    rect = wt.RECT()
    if user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rect), 0) and rect.right > rect.left:
        return rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top
    return 0, 0, user32.GetSystemMetrics(0) or 1920, user32.GetSystemMetrics(1) or 1080


def window_rect(hwnd):
    rect = wt.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    return rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top


def grab_gdi(x, y, w, h):
    """以引擎相同的抓法（屏幕 DC BitBlt，不带 CAPTUREBLT）抓一块像素（BGRA）。"""
    class BIH(ctypes.Structure):
        _fields_ = [
            ("biSize", wt.DWORD), ("biWidth", wt.LONG), ("biHeight", wt.LONG),
            ("biPlanes", wt.WORD), ("biBitCount", wt.WORD), ("biCompression", wt.DWORD),
            ("biSizeImage", wt.DWORD), ("biXPelsPerMeter", wt.LONG),
            ("biYPelsPerMeter", wt.LONG), ("biClrUsed", wt.DWORD), ("biClrImportant", wt.DWORD),
        ]

    class BI(ctypes.Structure):
        _fields_ = [("bmiHeader", BIH), ("bmiColors", wt.DWORD * 3)]

    screen_dc = user32.GetDC(None)
    mem_dc = gdi32.CreateCompatibleDC(screen_dc)
    bmi = BI()
    bmi.bmiHeader.biSize = ctypes.sizeof(BIH)
    bmi.bmiHeader.biWidth = int(w)
    bmi.bmiHeader.biHeight = -int(h)
    bmi.bmiHeader.biPlanes = 1
    bmi.bmiHeader.biBitCount = 32
    bmi.bmiHeader.biCompression = 0
    bits = ctypes.c_void_p()
    hbmp = gdi32.CreateDIBSection(mem_dc, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
    old = gdi32.SelectObject(mem_dc, hbmp)
    ok = gdi32.BitBlt(mem_dc, 0, 0, int(w), int(h), screen_dc, int(x), int(y), 0x00CC0020)
    data = ctypes.string_at(bits, int(w) * int(h) * 4) if ok else None
    gdi32.SelectObject(mem_dc, old)
    gdi32.DeleteObject(hbmp)
    gdi32.DeleteDC(mem_dc)
    user32.ReleaseDC(None, screen_dc)
    return data


class Checker:
    def __init__(self):
        self.passed = 0
        self.failed = 0

    def check(self, name, condition, detail=""):
        if condition:
            self.passed += 1
            print(f"PASS {name}")
        else:
            self.failed += 1
            print(f"FAIL {name} {detail}")


class HelperRunner:
    def __init__(self, helper, out_dir, extra_args=None):
        self.tmp = out_dir
        args = [sys.executable, "-B", "-u", helper, "--no-hotkeys", "--out-dir", out_dir]
        args.extend(extra_args or [])
        env = dict(os.environ)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        env["PYTHONUTF8"] = "1"
        self.proc = subprocess.Popen(
            args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", env=env,
        )
        self.events = []
        self.errors = []
        self.lock = threading.Lock()
        self._t1 = threading.Thread(target=self._read, daemon=True)
        self._t2 = threading.Thread(target=self._read_err, daemon=True)
        self._t1.start()
        self._t2.start()

    def _read(self):
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except Exception:
                event = {"type": "unparsed", "line": line}
            with self.lock:
                self.events.append(event)

    def _read_err(self):
        for line in self.proc.stderr:
            with self.lock:
                self.errors.append(line.rstrip("\n"))

    def send(self, obj):
        try:
            self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()
        except Exception:
            pass

    def wait_for(self, predicate, timeout=10.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            with self.lock:
                for event in self.events:
                    if predicate(event):
                        return event
            time.sleep(0.05)
        return None

    def close(self):
        try:
            self.send({"cmd": "shutdown"})
        except Exception:
            pass
        try:
            self.proc.wait(timeout=5)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass


def part_a(ck):
    if not vi._PIL_AVAILABLE:
        ck.check("pillow_available", False, "Pillow 不可用（请用 DSH 运行时 Python）")
        return
    win = vi.IndicatorWindow("top-center")
    started = win.start()
    ck.check("window_started", started and bool(win.hwnd), f"err={win.error}")
    if not started or not win.hwnd:
        return
    hwnd = win.hwnd
    ex = user32.GetWindowLongW(hwnd, -20) & 0xFFFFFFFF
    for bit, name in (
        (0x00080000, "WS_EX_LAYERED"), (0x00000020, "WS_EX_TRANSPARENT"),
        (0x00000080, "WS_EX_TOOLWINDOW"), (0x00000008, "WS_EX_TOPMOST"),
        (0x08000000, "WS_EX_NOACTIVATE"),
    ):
        ck.check("exstyle_" + name, (ex & bit) == bit, hex(ex))
    aff = wt.DWORD(0)
    ok = user32.GetWindowDisplayAffinity(hwnd, ctypes.byref(aff))
    ck.check("display_affinity_excluded", bool(ok) and aff.value == 0x11, f"ok={ok} aff={aff.value}")

    fg_before = user32.GetForegroundWindow()
    shown = win.show({"kind": "recording", "text": "录音中", "hint": "再按 Ctrl+Alt+Z 结束",
                      "timer": True, "position": "top-center"})
    ck.check("show_recording_spec", shown is not None)
    time.sleep(0.45)
    ck.check("visible_after_show", bool(user32.IsWindowVisible(hwnd)))
    fg_after = user32.GetForegroundWindow()
    ck.check("no_focus_steal", fg_after == fg_before, f"before={fg_before} after={fg_after}")
    rect = window_rect(hwnd)
    wx, wy, ww, wh = work_area()
    exp_x, exp_y = vi.compute_position("top-center", (wx, wy, ww, wh), rect[2], rect[3])
    ck.check("position_top_center", abs(rect[0] - exp_x) <= 2 and abs(rect[1] - exp_y) <= 2,
             f"rect={rect} expected=({exp_x},{exp_y}) work=({wx},{wy},{ww},{wh})")
    cx, cy = rect[0] + rect[2] // 2, rect[1] + rect[3] // 2
    hit = user32.WindowFromPoint(POINT(cx, cy))
    ck.check("click_through", hit != hwnd, f"WindowFromPoint={hit} hwnd={hwnd}")

    # 引擎同款抓屏（不带 CAPTUREBLT 的 GDI BitBlt）不应截到 layered 小浮窗
    during = grab_gdi(rect[0], rect[1], rect[2], rect[3])
    win.hide()
    time.sleep(0.4)
    ck.check("hidden_after_hide", not bool(user32.IsWindowVisible(hwnd)))
    after = grab_gdi(rect[0], rect[1], rect[2], rect[3])
    if during is not None and after is not None and during == after:
        ck.check("not_captured_by_gdi_bitblt", True)
    else:
        diff = 0
        if during is not None and after is not None:
            diff = sum(1 for a, b in zip(during, after) if a != b)
        ck.check("not_captured_by_gdi_bitblt", False,
                 f"diff_bytes={diff} during_len={len(during) if during else None} after_len={len(after) if after else None}")

    # 录音中计时保持显示；终态 TTL 到期自动隐藏
    win.show({"kind": "recording", "text": "录音中", "hint": "再按 Ctrl+Alt+Z 结束", "timer": True})
    time.sleep(1.25)
    ck.check("recording_stays_visible", bool(user32.IsWindowVisible(hwnd)))
    win.show({"kind": "success", "text": "已发送", "hint": "已插入运行中的会话", "ttlMs": 400})
    time.sleep(0.15)
    ck.check("terminal_visible", bool(user32.IsWindowVisible(hwnd)))
    time.sleep(0.75)
    ck.check("terminal_auto_hidden", not bool(user32.IsWindowVisible(hwnd)))

    all_ok = True
    for kind in vi.KINDS:
        r = win.show({"kind": kind, "text": kind, "hint": "hint", "ttlMs": 300})
        time.sleep(0.12)
        all_ok = all_ok and bool(r) and bool(user32.IsWindowVisible(hwnd)) and win.error is None
        win.hide()
        time.sleep(0.08)
    ck.check("all_kinds_render", all_ok, f"err={win.error}")

    win.handle_command({"cmd": "indicator", "kind": "info", "text": "位置", "ttlMs": 2000})
    time.sleep(0.15)
    shown_mid = bool(user32.IsWindowVisible(hwnd))
    win.handle_command({"cmd": "indicator", "hide": True})
    time.sleep(0.15)
    ck.check("handle_command_show_hide", shown_mid and not bool(user32.IsWindowVisible(hwnd)))
    win.stop()
    ck.check("window_stopped", win.hwnd is None)


def part_b(ck):
    helper = os.path.join(ENGINE, "hotkey_helper.py")
    # 本自检不录音（只验证 indicator 命令），--out-dir 给一个已存在目录即可，不落盘。
    tmp = ENGINE
    runner = HelperRunner(helper, tmp, ["--indicator-position", "bottom-right"])
    try:
        ready = runner.wait_for(lambda e: e.get("type") == "ready", 12)
        ck.check("helper_ready_indicator",
                 ready is not None and ready.get("indicator") is True
                 and ready.get("indicator_position") == "bottom-right", str(ready))
        hwnd = 0
        deadline = time.time() + 3
        while time.time() < deadline and not hwnd:
            hwnd = user32.FindWindowW("DshCuLensVoiceIndicatorWnd", None)
            time.sleep(0.05)
        ck.check("helper_window_exists", bool(hwnd), f"hwnd={hwnd} errors={runner.errors[-4:]}")
        if hwnd:
            ck.check("helper_window_hidden_initially", not bool(user32.IsWindowVisible(hwnd)))
            runner.send({"cmd": "indicator", "kind": "recording", "text": "录音中",
                         "hint": "再按 Ctrl+Alt+Z 结束", "timer": True})
            time.sleep(0.45)
            ck.check("helper_shows_recording", bool(user32.IsWindowVisible(hwnd)))
            rect = window_rect(hwnd)
            wx, wy, ww, wh = work_area()
            exp_x = wx + ww - rect[2] - 24
            exp_y = wy + wh - rect[3] - 24
            ck.check("helper_position_bottom_right",
                     abs(rect[0] - exp_x) <= 2 and abs(rect[1] - exp_y) <= 2,
                     f"rect={rect} expected=({exp_x},{exp_y})")
            runner.send({"cmd": "indicator", "kind": "success", "text": "已发送", "ttlMs": 400})
            time.sleep(0.15)
            ck.check("helper_terminal_visible", bool(user32.IsWindowVisible(hwnd)))
            time.sleep(0.85)
            ck.check("helper_terminal_hidden", not bool(user32.IsWindowVisible(hwnd)))
            runner.send({"cmd": "indicator", "kind": "error", "text": "识别失败", "hint": "boom", "ttlMs": 2000})
            time.sleep(0.2)
            shown = bool(user32.IsWindowVisible(hwnd))
            runner.send({"cmd": "indicator", "hide": True})
            time.sleep(0.2)
            ck.check("helper_hide_command", shown and not bool(user32.IsWindowVisible(hwnd)))
    finally:
        runner.close()

    runner2 = HelperRunner(helper, tmp, ["--no-indicator"])
    try:
        ready2 = runner2.wait_for(lambda e: e.get("type") == "ready", 12)
        ck.check("helper_no_indicator_flag", ready2 is not None and ready2.get("indicator") is False, str(ready2))
        time.sleep(0.2)
        hwnd2 = user32.FindWindowW("DshCuLensVoiceIndicatorWnd", None)
        ck.check("helper_no_indicator_no_window", not hwnd2, f"hwnd={hwnd2}")
    finally:
        runner2.close()


def main():
    vi.ensure_dpi_aware()
    ck = Checker()
    part_a(ck)
    part_b(ck)
    print(f"RESULT voice-indicator pass={ck.passed} fail={ck.failed}")
    return 0 if ck.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
