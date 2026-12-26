#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dsh-lens · 全局热键 + 麦克风录音助手

由 Node 侧 lib/hotkeys.js 拉起，常驻运行：
  - 用 Win32 RegisterHotKey 注册两个全局热键（不受前台窗口影响）；
  - 按「说话键」开始/停止录音，录成 16 kHz / 单声道 / 16 bit PCM 的 WAV（DSH 官方语音识别要求的格式）；
  - 按「急停键」只上报事件，具体冻结/取消由 Node 侧处理。

stdout 每行一个 JSON 事件：
  {"type":"ready","talk":true,"panic":true,...}
  {"type":"talk","state":"recording"} / {"type":"talk","state":"idle"}
  {"type":"recorded","path":"...","seconds":1.2,"bytes":36044}
  {"type":"record_failed","code":"...","message":"..."}
  {"type":"panic"}
  {"type":"error","code":"...","message":"...","fatal":true|false}
  {"type":"window_title","id":"w1","title":"会话标题 — DeepSeek Harness"}

stdin 每行一个 JSON 命令（Node 侧 / 测试用）：
  {"cmd":"talk"} / {"cmd":"panic"} / {"cmd":"beep","pattern":"ok"} /
  {"cmd":"cancel_recording"} / {"cmd":"shutdown"} /
  {"cmd":"indicator","kind":"recording","text":"录音中","hint":"…","timer":true} / {"cmd":"indicator","hide":true} /
  {"cmd":"window_title","id":"w1"}（读 DSH 主窗口标题，回 {"type":"window_title","id":"w1","title":"…"|null}）

语音输入状态小浮窗（v1.12.0，engine/voice_indicator.py，可用 --no-indicator 关闭）：
独立 UI 线程的置顶 layered window（鼠标穿透、不抢焦点、WDA_EXCLUDEFROMCAPTURE），
状态/文案由 Node 侧 lib/hotkeys.js 的真实状态机经 indicator 命令驱动。

只依赖标准库（小浮窗渲染用运行时自带的 Pillow，缺失时自动跳过，不影响热键/录音）。
除热键/录音外不读写网络。
"""

import argparse
import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import threading
import time
import wave

IS_WINDOWS = sys.platform == "win32"

# 语音输入状态小浮窗（同目录模块；导入失败只记日志，不影响热键/录音）
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
try:
    import voice_indicator
except Exception as _voice_indicator_import_error:  # pragma: no cover
    voice_indicator = None
    _VOICE_INDICATOR_IMPORT_ERROR = str(_voice_indicator_import_error)
else:
    _VOICE_INDICATOR_IMPORT_ERROR = None

# 说话时临时静音其他应用（同目录模块；只用标准库 + WASAPI；导入失败不影响热键/录音）
try:
    import audio_duck
except Exception as _audio_duck_import_error:  # pragma: no cover
    audio_duck = None
    _AUDIO_DUCK_IMPORT_ERROR = str(_audio_duck_import_error)
else:
    _AUDIO_DUCK_IMPORT_ERROR = None

# ---------------------------------------------------------------------------
# Win32
# ---------------------------------------------------------------------------

WM_HOTKEY = 0x0312
WM_APP_CMD = 0x8000 + 1
WM_APP_AUTOSTOP = 0x8000 + 2
WM_APP_QUIT = 0x8000 + 3
PM_NOREMOVE = 0

MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_SHIFT = 0x0004
MOD_WIN = 0x0008
MOD_NOREPEAT = 0x4000

HOTKEY_TALK = 1
HOTKEY_PANIC = 2

WH_KEYBOARD_LL = 13
WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
WM_SYSKEYDOWN = 0x0104
WM_SYSKEYUP = 0x0105
VK_ESCAPE = 0x1B
LLKHF_INJECTED = 0x10
DOUBLE_ESC_DEFAULT_MS = 450
DOUBLE_ESC_MIN_MS = 300
DOUBLE_ESC_MAX_MS = 600

ERROR_ALREADY_EXISTS = 183


class DoubleEscDetector:
    """双击 Esc 检测（纯逻辑，可单测）。

    只有非注入的 Esc 按下才算；必须有一次完整松开后才算下一次按下（防键盘连发
    自动重复）；两次按下的间隔在 0..window_ms 内返回 True 并重置。
    """

    def __init__(self, window_ms=DOUBLE_ESC_DEFAULT_MS):
        raw = int(window_ms)
        # <=0 表示关闭双击 Esc（不能把它夹成 300ms 反而启用）
        self.window_ms = 0 if raw <= 0 else max(DOUBLE_ESC_MIN_MS, min(DOUBLE_ESC_MAX_MS, raw))
        self._first = None
        self._held = False

    @property
    def enabled(self):
        return self.window_ms > 0

    def feed(self, vk, down, injected=False, now_ms=None):
        if injected or int(vk) != VK_ESCAPE:
            return False
        now = float(now_ms) if now_ms is not None else time.monotonic() * 1000.0
        if not down:
            self._held = False
            return False
        if self._held:
            return False
        self._held = True
        first = self._first
        if first is not None and 0 <= (now - first) <= self.window_ms:
            self._first = None
            return True
        self._first = now
        return False

    def reset(self):
        self._first = None
        self._held = False

# 常见键名 → 虚拟键码
VK_NAMES = {
    "space": 0x20, "enter": 0x0D, "return": 0x0D, "tab": 0x09, "esc": 0x1B,
    "escape": 0x1B, "backspace": 0x08, "delete": 0x2E, "del": 0x2E,
    "insert": 0x2D, "ins": 0x2D, "home": 0x24, "end": 0x23,
    "pageup": 0x21, "pgup": 0x21, "pagedown": 0x22, "pgdn": 0x22,
    "left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28,
    "comma": 0xBC, "period": 0xBE, "slash": 0xBF, "semicolon": 0xBA,
    "quote": 0xDE, "backslash": 0xDC, "bracketleft": 0xDB, "bracketright": 0xDD,
    "minus": 0xBD, "equal": 0xBB, "backquote": 0xC0,
}

if IS_WINDOWS:
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    winmm = ctypes.WinDLL("winmm", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    try:
        import winsound
    except Exception:  # pragma: no cover
        winsound = None

    user32.RegisterHotKey.argtypes = [wt.HWND, ctypes.c_int, wt.UINT, wt.UINT]
    user32.RegisterHotKey.restype = wt.BOOL
    user32.UnregisterHotKey.argtypes = [wt.HWND, ctypes.c_int]
    user32.UnregisterHotKey.restype = wt.BOOL
    user32.GetMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT]
    user32.GetMessageW.restype = ctypes.c_int
    user32.PostThreadMessageW.argtypes = [wt.DWORD, wt.UINT, wt.WPARAM, wt.LPARAM]
    user32.PostThreadMessageW.restype = wt.BOOL
    user32.PeekMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT, wt.UINT]
    user32.PeekMessageW.restype = wt.BOOL
    kernel32.GetCurrentThreadId.argtypes = []
    kernel32.GetCurrentThreadId.restype = wt.DWORD
    kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wt.BOOL, wt.LPCWSTR]
    kernel32.CreateMutexW.restype = wt.HANDLE
    winmm.mciSendStringW.argtypes = [wt.LPCWSTR, wt.LPWSTR, wt.UINT, wt.HWND]
    winmm.mciSendStringW.restype = wt.DWORD
    winmm.mciGetErrorStringW.argtypes = [wt.DWORD, wt.LPWSTR, wt.UINT]
    winmm.mciGetErrorStringW.restype = wt.BOOL

    # DSH 主窗口标题（窗口标题 = "<会话标题> — DeepSeek Harness"；只读，供语音目标「当前打开的会话」）
    ENUM_WINDOWS_PROC = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    user32.EnumWindows.argtypes = [ENUM_WINDOWS_PROC, wt.LPARAM]
    user32.EnumWindows.restype = wt.BOOL
    user32.GetWindowTextLengthW.argtypes = [wt.HWND]
    user32.GetWindowTextLengthW.restype = ctypes.c_int
    user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
    user32.GetWindowTextW.restype = ctypes.c_int
    user32.IsWindowVisible.argtypes = [wt.HWND]
    user32.IsWindowVisible.restype = wt.BOOL
    user32.GetForegroundWindow.argtypes = []
    user32.GetForegroundWindow.restype = wt.HWND
    user32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
    user32.GetWindowThreadProcessId.restype = wt.DWORD
    kernel32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
    kernel32.OpenProcess.restype = wt.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = [
        wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
    kernel32.QueryFullProcessImageNameW.restype = wt.BOOL
    kernel32.CloseHandle.argtypes = [wt.HANDLE]
    kernel32.CloseHandle.restype = wt.BOOL


# ---------------------------------------------------------------------------
# DSH 主窗口标题（「当前打开的会话」优先级用；只读）
# ---------------------------------------------------------------------------

DSH_PROCESS_PREFIX = "deepseek harness"
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000


def _process_image_name(pid):
    """取进程可执行文件名（小写）；拿不到返回空串。"""
    handle = None
    try:
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            return ""
        size = wt.DWORD(1024)
        buf = ctypes.create_unicode_buffer(size.value)
        if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return ""
        return os.path.basename(buf.value).lower()
    except Exception:  # noqa: BLE001
        return ""
    finally:
        if handle:
            try:
                kernel32.CloseHandle(handle)
            except Exception:  # noqa: BLE001
                pass


def find_dsh_window_title():
    """读 DSH 主窗口标题（"<会话标题> — DeepSeek Harness"）；没有 DSH 窗口时返回 None。

    只返回标题字符串（不含会话/进程 ID）；标题对不上任何会话时由 Node 侧退回下一优先级。
    """
    if not IS_WINDOWS:
        return None
    try:
        foreground = int(user32.GetForegroundWindow() or 0)
    except Exception:  # noqa: BLE001
        foreground = 0
    found = []
    image_cache = {}

    def _visit(hwnd, _lparam):
        try:
            pid = wt.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            pid_value = int(pid.value)
            if not pid_value:
                return True
            image = image_cache.get(pid_value)
            if image is None:
                image = _process_image_name(pid_value)
                image_cache[pid_value] = image
            if not image.startswith(DSH_PROCESS_PREFIX):
                return True
            length = int(user32.GetWindowTextLengthW(hwnd))
            if length <= 0:
                return True
            buf = ctypes.create_unicode_buffer(length + 1)
            if user32.GetWindowTextW(hwnd, buf, length + 1) <= 0:
                return True
            title = buf.value.strip()
            if not title:
                return True
            found.append({
                "title": title,
                "session": " — " in title,
                "foreground": int(hwnd) == foreground,
                "visible": bool(user32.IsWindowVisible(hwnd)),
            })
        except Exception:  # noqa: BLE001
            pass
        return True

    try:
        callback = ENUM_WINDOWS_PROC(_visit)
        user32.EnumWindows(callback, 0)
    except Exception:  # noqa: BLE001
        return None
    if not found:
        return None
    # 优先带会话标题（"标题 — 产品名"）的窗口，其次前台窗口，再次可见窗口。
    found.sort(key=lambda item: (item["session"], item["foreground"], item["visible"]), reverse=True)
    return found[0]["title"] or None


# ---------------------------------------------------------------------------
# 输出 / 日志
# ---------------------------------------------------------------------------

_OUT_LOCK = threading.Lock()


def emit(obj):
    line = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    with _OUT_LOCK:
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except Exception:
            pass


def log(message):
    # 诊断日志走 stderr；Node 侧会把 stderr 追加进 <home>/hotkeys.log。
    try:
        sys.stderr.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")
        sys.stderr.flush()
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 热键解析
# ---------------------------------------------------------------------------


def parse_hotkey(text):
    """'Ctrl+Alt+Z' → (modifiers, vk)。不认识就抛 ValueError。"""
    if not isinstance(text, str) or not text.strip():
        raise ValueError("热键为空")
    parts = [p.strip().lower() for p in text.split("+") if p.strip()]
    mods = 0
    key = None
    for part in parts:
        if part in ("ctrl", "control"):
            mods |= MOD_CONTROL
        elif part in ("alt",):
            mods |= MOD_ALT
        elif part in ("shift",):
            mods |= MOD_SHIFT
        elif part in ("win", "super", "meta", "cmd"):
            mods |= MOD_WIN
        elif key is None:
            key = part
        else:
            raise ValueError(f"热键里只能有一个主键：{text}")
    if key is None:
        raise ValueError(f"热键缺少主键：{text}")
    vk = None
    if len(key) == 1 and key.isalnum() and key.isascii():
        vk = ord(key.upper())
    elif key in VK_NAMES:
        vk = VK_NAMES[key]
    elif key.startswith("f") and key[1:].isdigit():
        n = int(key[1:])
        if 1 <= n <= 24:
            vk = 0x70 + n - 1
    if vk is None:
        raise ValueError(f"不认识的键：{key}")
    return mods | MOD_NOREPEAT, vk


def describe_hotkey(text):
    return text


# ---------------------------------------------------------------------------
# 录音（MCI waveaudio）
# ---------------------------------------------------------------------------

TARGET_RATE = 16000
TARGET_CHANNELS = 1
TARGET_WIDTH = 2


def mci_send(command):
    buf = ctypes.create_unicode_buffer(600)
    rc = winmm.mciSendStringW(command, buf, 599, None)
    if rc != 0:
        err = ctypes.create_unicode_buffer(300)
        try:
            winmm.mciGetErrorStringW(rc, err, 299)
        except Exception:
            pass
        raise RuntimeError(f"MCI 失败（{command}）：{err.value or rc}")
    return buf.value


class Recorder:
    def __init__(self, out_dir, max_seconds, ducker=None):
        self.out_dir = out_dir
        self.max_seconds = max_seconds
        self.ducker = ducker
        self._ducking = False
        self.alias = None
        self.path = None
        self.started_at = 0.0
        self.timer = None
        self.lock = threading.Lock()

    @property
    def active(self):
        return self.alias is not None

    def start(self, post, mute_others=False):
        with self.lock:
            if self.alias is not None:
                return False
            os.makedirs(self.out_dir, exist_ok=True)
            alias = f"lensrec{os.getpid()}"
            stamp = time.strftime("%Y%m%d-%H%M%S")
            path = os.path.join(self.out_dir, f"talk-{stamp}-{os.getpid()}.wav")
            try:
                mci_send(f"open new type waveaudio alias {alias}")
                try:
                    mci_send(f"set {alias} time format ms")
                    mci_send(
                        f"set {alias} bitspersample {TARGET_WIDTH * 8} channels {TARGET_CHANNELS} "
                        f"samplespersec {TARGET_RATE} bytespersec {TARGET_RATE * TARGET_WIDTH} alignment {TARGET_WIDTH}"
                    )
                    mci_send(f"record {alias}")
                except Exception:
                    try:
                        mci_send(f"close {alias}")
                    except Exception:
                        pass
                    raise
            except Exception as error:
                log(f"开始录音失败：{error}")
                raise
            self.alias = alias
            self.path = path
            self.started_at = time.monotonic()
            if mute_others and self.ducker is not None:
                try:
                    self.ducker.start()
                    self._ducking = True
                except Exception as error:  # noqa: BLE001
                    log(f"临时静音其他应用失败（不影响录音）：{error}")
            if self.max_seconds and self.max_seconds > 0:
                self.timer = threading.Timer(self.max_seconds, lambda: post(WM_APP_AUTOSTOP))
                self.timer.daemon = True
                self.timer.start()
            return True

    def _stop_ducker(self):
        if not self._ducking:
            return
        self._ducking = False
        ducker = self.ducker
        if ducker is None:
            return
        try:
            ducker.stop()
        except Exception as error:  # noqa: BLE001
            log(f"恢复其他应用声音失败：{error}")

    def stop(self, discard=False):
        with self.lock:
            alias = self.alias
            path = self.path
            started = self.started_at
            timer = self.timer
            self.alias = None
            self.path = None
            self.started_at = 0.0
            self.timer = None
        if timer is not None:
            try:
                timer.cancel()
            except Exception:
                pass
        if alias is None:
            return None
        seconds = max(0.0, time.monotonic() - started)
        error = None
        try:
            mci_send(f"stop {alias}")
            if not discard and path:
                mci_send(f'save {alias} "{path}"')
        except Exception as exc:  # noqa: BLE001
            error = exc
        finally:
            try:
                mci_send(f"close {alias}")
            except Exception:
                pass
            self._stop_ducker()
        if discard:
            if path and os.path.exists(path):
                try:
                    os.remove(path)
                except OSError:
                    pass
            return {"discarded": True}
        if error is not None:
            log(f"保存录音失败：{error}")
            return {"error": str(error)}
        if not path or not os.path.exists(path):
            return {"error": "录音文件没有生成"}
        return {"path": path, "seconds": round(seconds, 2), "bytes": os.path.getsize(path)}


def canonical_issue(path):
    """检查是不是 16k/单声道/16bit PCM WAV；返回问题描述或 None。"""
    try:
        with wave.open(path, "rb") as w:
            channels = w.getnchannels()
            width = w.getsampwidth()
            rate = w.getframerate()
            comp = w.getcomptype()
    except Exception as error:  # noqa: BLE001
        return f"无法读取 WAV：{error}"
    if comp != "NONE":
        return f"不是 PCM 编码（{comp}）"
    if channels != TARGET_CHANNELS or width != TARGET_WIDTH or rate != TARGET_RATE:
        return f"格式不是 {TARGET_RATE}Hz/单声道/16bit（实际 {rate}Hz/{channels}ch/{width * 8}bit）"
    return None


# ---------------------------------------------------------------------------
# 提示音
# ---------------------------------------------------------------------------

PATTERNS = {
    "start": [(880, 80)],
    "stop": [(660, 80)],
    "ok": [(880, 60), (1100, 60)],
    "error": [(300, 140), (300, 140)],
    "panic": [(300, 110), (300, 110), (300, 110)],
    "unfreeze": [(700, 70), (900, 70)],
    "no_session": [(420, 100), (420, 100)],
}


def beep(pattern):
    tones = PATTERNS.get(pattern, PATTERNS["error"])
    if winsound is None:
        return

    def run():
        for freq, ms in tones:
            try:
                winsound.Beep(freq, ms)
            except Exception:
                return

    threading.Thread(target=run, daemon=True).start()


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def post_message(thread_id, message):
    try:
        user32.PostThreadMessageW(thread_id, message, 0, 0)
    except Exception:
        pass


def main(argv=None):
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("--talk", default="Ctrl+Alt+Z")
    parser.add_argument("--panic", default="Ctrl+Alt+X")
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--max-seconds", type=int, default=60)
    parser.add_argument("--double-esc-ms", type=int, default=DOUBLE_ESC_DEFAULT_MS,
                        help="连按两次 Esc 急停的间隔阈值（毫秒，300..600；0=关闭）")
    parser.add_argument("--no-hotkeys", action="store_true", help="测试用：不注册全局热键，只接受 stdin 命令")
    parser.add_argument("--indicator-position", default="top-center",
                        help="语音状态小浮窗位置：top-center/top-left/top-right/bottom-center/bottom-left/bottom-right")
    parser.add_argument("--no-indicator", action="store_true", help="关闭语音状态小浮窗（不创建窗口）")
    parser.add_argument("--settings-file", default="",
                        help="Lens 设置文件 settings.json 的路径（每次录音开始读取 voiceMuteOthers：说话时是否临时静音其他应用，缺省开）")
    args = parser.parse_args(argv)

    if not IS_WINDOWS:
        emit({"type": "error", "code": "unsupported_platform", "message": "全局热键助手只支持 Windows", "fatal": True})
        return 2

    # 单实例：避免两个 DSH 进程/预设同时注册同一组热键。
    mutex = kernel32.CreateMutexW(None, False, "Local\\dsh_cu_lens_hotkey_helper_v1")
    if not mutex or ctypes.get_last_error() == ERROR_ALREADY_EXISTS:
        emit({
            "type": "error",
            "code": "already_running",
            "message": "已经有一个 lens 热键助手在运行（另一个 DSH 实例已占用）。",
            "fatal": True,
        })
        return 0

    max_seconds = max(5, min(120, int(args.max_seconds or 60)))
    out_dir = os.path.abspath(args.out_dir)
    if args.settings_file:
        settings_file = os.path.abspath(args.settings_file)
    else:
        # 默认：--out-dir 是 <home>/voice，上一级 <home> 下的 settings.json；缺文件时用默认值（开）
        settings_file = os.path.join(os.path.dirname(out_dir), "settings.json")

    # 说话时临时静音其他应用（WASAPI 会话静音；独立线程，失败不影响录音）
    ducker = None
    if audio_duck is not None:
        try:
            ducker = audio_duck.SessionDucker(
                state_file=os.path.join(out_dir, "duck-state.json"),
                logger=lambda message: log(f"静音其他应用：{message}"),
            )
        except Exception as error:  # noqa: BLE001
            log(f"创建音频静音器失败（不影响录音）：{error}")
    else:
        log(f"音频静音模块不可用（不影响录音）：{_AUDIO_DUCK_IMPORT_ERROR}")

    recorder = Recorder(out_dir, max_seconds, ducker=ducker)
    thread_id = kernel32.GetCurrentThreadId()

    # 确保线程消息队列已创建，后面的 PostThreadMessage 才可靠。
    dummy = wt.MSG()
    user32.PeekMessageW(ctypes.byref(dummy), None, 0, 0, PM_NOREMOVE)

    commands = []
    cmd_lock = threading.Lock()

    def read_stdin():
        try:
            for raw in sys.stdin.buffer:
                line = raw.decode("utf-8", "replace").strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                except Exception:
                    continue
                if not isinstance(item, dict):
                    continue
                with cmd_lock:
                    commands.append(item)
                post_message(thread_id, WM_APP_CMD)
        except Exception:
            pass
        post_message(thread_id, WM_APP_QUIT)

    def talk_toggle():
        if recorder.active:
            result = recorder.stop(discard=False)
            beep("stop")
            emit({"type": "talk", "state": "idle"})
            if result is None:
                return
            if "error" in result:
                emit({"type": "record_failed", "code": "save_failed", "message": result["error"]})
                return
            issue = canonical_issue(result["path"])
            if issue:
                emit({"type": "record_failed", "code": "bad_wav", "message": issue})
                try:
                    os.remove(result["path"])
                except OSError:
                    pass
                return
            emit({"type": "recorded", "path": result["path"], "seconds": result["seconds"], "bytes": result["bytes"]})
        else:
            try:
                mute_others = False
                if audio_duck is not None:
                    # 每次录音开始现读设置文件：设置面板保存后下一条语音立即生效
                    mute_others = audio_duck.read_voice_mute_others(settings_file, default=audio_duck.SETTINGS_DEFAULT)
                recorder.start(post_message, mute_others=mute_others)
            except Exception as error:  # noqa: BLE001
                beep("error")
                emit({"type": "record_failed", "code": "start_failed", "message": str(error)})
                return
            beep("start")
            emit({"type": "talk", "state": "recording"})

    # 语音输入状态小浮窗（独立 UI 线程；不抢焦点/鼠标穿透/不进截图）。
    # 窗口创建失败只记日志，不影响热键/录音/双击 Esc。--no-indicator 时完全不创建。
    indicator = None
    indicator_error = None
    if not args.no_indicator:
        if voice_indicator is None:
            indicator_error = f"模块导入失败：{_VOICE_INDICATOR_IMPORT_ERROR}"
        else:
            try:
                voice_indicator.ensure_dpi_aware()
                candidate = voice_indicator.IndicatorWindow(position=args.indicator_position)
                if candidate.start():
                    indicator = candidate
                else:
                    indicator_error = candidate.error or "窗口不可用"
            except Exception as error:  # noqa: BLE001
                indicator_error = str(error)
        if indicator is None:
            log(f"语音状态小浮窗不可用（不影响热键/录音）：{indicator_error}")

    def handle_command(item):
        cmd = item.get("cmd")
        if cmd == "talk":
            talk_toggle()
        elif cmd == "panic":
            emit({"type": "panic"})
        elif cmd == "beep":
            beep(str(item.get("pattern") or "error"))
        elif cmd == "cancel_recording":
            if recorder.active:
                recorder.stop(discard=True)
                emit({"type": "talk", "state": "idle", "discarded": True})
        elif cmd == "indicator":
            if indicator is not None:
                try:
                    indicator.handle_command(item)
                except Exception as error:  # noqa: BLE001
                    log(f"语音状态小浮窗处理命令失败：{error}")
        elif cmd == "window_title":
            title = None
            try:
                title = find_dsh_window_title()
            except Exception as error:  # noqa: BLE001
                log(f"读取 DSH 窗口标题失败：{error}")
            emit({"type": "window_title", "id": item.get("id"), "title": title})
        elif cmd == "shutdown":
            post_message(thread_id, WM_APP_QUIT)

    # 双击 Esc 急停：低级键盘钩子（只在配置开启时安装）
    double_esc_ms = int(args.double_esc_ms or 0)
    # --no-hotkeys（自检/测试用）不应安装任何真实全局钩子，包括双击 Esc 键盘钩子
    double_esc_enabled = double_esc_ms > 0 and not args.no_hotkeys
    if double_esc_enabled:
        double_esc_ms = max(DOUBLE_ESC_MIN_MS, min(DOUBLE_ESC_MAX_MS, double_esc_ms))
    detector = DoubleEscDetector(double_esc_ms) if double_esc_enabled else None
    esc_hook = None
    esc_proc = None
    esc_available = False
    if double_esc_enabled:
        try:
            from ctypes import wintypes as _wt

            class _KBDLLHOOKSTRUCT(ctypes.Structure):
                _fields_ = [
                    ("vkCode", _wt.DWORD),
                    ("scanCode", _wt.DWORD),
                    ("flags", _wt.DWORD),
                    ("time", _wt.DWORD),
                    ("dwExtraInfo", ctypes.c_size_t),
                ]

            _HOOKPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_int, _wt.WPARAM, _wt.LPARAM)
            user32.CallNextHookEx.argtypes = [ctypes.c_void_p, ctypes.c_int, _wt.WPARAM, _wt.LPARAM]
            user32.CallNextHookEx.restype = ctypes.c_ssize_t
            user32.SetWindowsHookExW.argtypes = [ctypes.c_int, _HOOKPROC, _wt.HINSTANCE, _wt.DWORD]
            user32.SetWindowsHookExW.restype = _wt.HHOOK
            user32.UnhookWindowsHookEx.argtypes = [_wt.HHOOK]
            user32.UnhookWindowsHookEx.restype = _wt.BOOL
            kernel32.GetModuleHandleW.argtypes = [_wt.LPCWSTR]
            kernel32.GetModuleHandleW.restype = _wt.HMODULE

            def _esc_hook_proc(code, wparam, lparam):
                try:
                    if code >= 0:
                        info = ctypes.cast(lparam, ctypes.POINTER(_KBDLLHOOKSTRUCT)).contents
                        msg = int(wparam)
                        if msg in (WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP):
                            down = msg in (WM_KEYDOWN, WM_SYSKEYDOWN)
                            injected = bool(int(info.flags) & LLKHF_INJECTED)
                            if detector.feed(int(info.vkCode), down, injected=injected):
                                emit({"type": "panic", "source": "double_esc"})
                except Exception:
                    pass
                return user32.CallNextHookEx(None, code, wparam, lparam)

            esc_proc = _HOOKPROC(_esc_hook_proc)
            hmod = kernel32.GetModuleHandleW(None)
            esc_hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, esc_proc, hmod, 0)
            esc_available = bool(esc_hook)
            if not esc_available:
                emit({"type": "error", "code": "double_esc_unavailable",
                      "message": f"双击 Esc 钩子安装失败（不影响热键，err={ctypes.get_last_error()}）",
                      "fatal": False})
        except Exception as error:  # noqa: BLE001
            esc_available = False
            log(f"安装双击 Esc 钩子失败：{error}")

    # 注册热键
    talk_ok = panic_ok = False
    talk_spec = None
    panic_spec = None
    if not args.no_hotkeys:
        try:
            talk_spec = parse_hotkey(args.talk)
            talk_ok = bool(user32.RegisterHotKey(None, HOTKEY_TALK, talk_spec[0], talk_spec[1]))
            if not talk_ok:
                emit({
                    "type": "error",
                    "code": "hotkey_register_failed",
                    "message": f"说话热键 {args.talk} 注册失败（可能被别的程序占用）",
                    "which": "talk",
                    "fatal": False,
                })
        except Exception as error:  # noqa: BLE001
            emit({"type": "error", "code": "bad_hotkey", "message": str(error), "which": "talk", "fatal": False})
        try:
            panic_spec = parse_hotkey(args.panic)
            panic_ok = bool(user32.RegisterHotKey(None, HOTKEY_PANIC, panic_spec[0], panic_spec[1]))
            if not panic_ok:
                emit({
                    "type": "error",
                    "code": "hotkey_register_failed",
                    "message": f"急停热键 {args.panic} 注册失败（可能被别的程序占用）",
                    "which": "panic",
                    "fatal": False,
                })
        except Exception as error:  # noqa: BLE001
            emit({"type": "error", "code": "bad_hotkey", "message": str(error), "which": "panic", "fatal": False})
    else:
        talk_ok = panic_ok = True

    emit({
        "type": "ready",
        "pid": os.getpid(),
        "talk": args.talk if talk_ok else None,
        "panic": args.panic if panic_ok else None,
        "talk_ok": talk_ok,
        "panic_ok": panic_ok,
        "double_esc": bool(double_esc_enabled and esc_available),
        "double_esc_ms": double_esc_ms,
        "out_dir": recorder.out_dir,
        "max_seconds": max_seconds,
        "indicator": bool(indicator is not None),
        "indicator_position": args.indicator_position if indicator is not None else None,
        "window_title": True,
        "audio_duck": ducker is not None,
    })

    # 上次助手异常退出（被强杀/崩溃）时可能残留的静音会话：启动后后台恢复
    if ducker is not None:
        threading.Thread(target=ducker.recover_stale, name="lens-audio-duck-recover", daemon=True).start()

    threading.Thread(target=read_stdin, name="lens-hotkey-stdin", daemon=True).start()

    msg = wt.MSG()
    try:
        while True:
            ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
            if ret <= 0:
                break
            if msg.message == WM_HOTKEY:
                if int(msg.wParam) == HOTKEY_TALK:
                    talk_toggle()
                elif int(msg.wParam) == HOTKEY_PANIC:
                    emit({"type": "panic"})
            elif msg.message == WM_APP_CMD:
                with cmd_lock:
                    batch = commands[:]
                    commands.clear()
                for item in batch:
                    try:
                        handle_command(item)
                    except Exception as error:  # noqa: BLE001
                        log(f"处理命令失败：{error}")
            elif msg.message == WM_APP_AUTOSTOP:
                if recorder.active:
                    log(f"录音达到上限 {max_seconds}s，自动停止")
                    talk_toggle()
            elif msg.message == WM_APP_QUIT:
                break
    finally:
        if recorder.active:
            recorder.stop(discard=True)
        if indicator is not None:
            try:
                indicator.stop()
            except Exception:
                pass
        if esc_hook:
            try:
                user32.UnhookWindowsHookEx(esc_hook)
            except Exception:
                pass
        if talk_ok:
            try:
                user32.UnregisterHotKey(None, HOTKEY_TALK)
            except Exception:
                pass
        if panic_ok:
            try:
                user32.UnregisterHotKey(None, HOTKEY_PANIC)
            except Exception:
                pass
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    # stdin 读线程是 daemon；走正常解释器退出会因为还占着 stdin 缓冲锁报
    # Fatal Python error（0xC0000005）。清理已在 main() 的 finally 里做完，直接退出。
    try:
        _code = main()
    except SystemExit as _exc:  # argparse --help / 参数错误
        _code = _exc.code if isinstance(_exc.code, int) else 0
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass
    os._exit(int(_code or 0))
