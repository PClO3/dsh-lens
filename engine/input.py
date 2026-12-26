"""dsh-lens · 输入后端（真实 SendInput / FakeInput）。

PROTOCOL §B 契约：
  ``InputBackend``（真实）与 ``FakeInput``（测试，记录事件）。
  真实实现必须：DPI aware、绝对移动、点击后回读光标（±8px）、``key()`` 支持组合键
  与黑名单查询接口。``type`` 默认按 ``typeplan`` 的词块排程发送真实
  ``KEYEVENTF_UNICODE`` 事件（不粘贴）；``paste=True`` 才走旧剪贴板路径。
  ``CU_LENS_FAKE_INPUT=1`` 时 server 使用 ``FakeInput``。

本模块对调用方（actions.py / server.py）的约定：
  - 所有动作方法都返回 dict，**不向上抛异常**（明显非法参数由 actions 预校验；
    ``parse_key`` 遇到不认识的键会抛 ValueError，供校验阶段转 bad_args）。
  - 成功：``{"ok": True, "cursor": {"x": int, "y": int}, "moved": bool, ...}``
  - 失败：``{"ok": False, "code": "input_blocked", "message": "...", "cursor": ...}``
  - ``cursor()`` 返回 ``{"x": int, "y": int}``。
  - 关闭/释放：``close()``；无长生命周期资源，仅为对称接口。

已知环境限制（ARCHITECTURE §9）：本会话 shell 子进程里 SendInput/SetCursorPos
会被静默拦截。因此每次指针动作后都用 ``GetCursorPos`` 回读，偏差 >8px 判定为
注入失败，返回 ``input_blocked``，绝不假装成功。
"""
from __future__ import annotations

import ctypes
import os
import sys
import time

import typeplan

# ---------------------------------------------------------------------------
# 常量与按键表
# ---------------------------------------------------------------------------

# SendInput dwExtraInfo 特征戳（与 takeover.LENS_EXTRA_INFO 一致）：用户在引擎
# 低级钩子里据此忽略 Agent 自己的注入，只把非特征戳的输入当真人接管。
LENS_EXTRA_INFO = 0x4C4E5301

FAKE_ENV = "CU_LENS_FAKE_INPUT"
CURSOR_TOLERANCE_PX = 8          # 回读允许偏差（超过视为注入失败）
CLIPBOARD_TEXT_LIMIT = 20        # 仅显式 paste 路径使用（保留旧常量）
CLIPBOARD_PASTE_SETTLE = 0.16    # Ctrl+V 后等待目标程序消费剪贴板
CLIPBOARD_RESTORE_RETRY = 10     # OpenClipboard 重试次数
CLIPBOARD_RETRY_SLEEP = 0.03

# type 的默认节奏与长文本上限（可用环境变量覆盖，便于现场调）
TYPE_PACE_ENV = "CU_LENS_TYPE_PACE"
TYPE_MAX_MS_ENV = "CU_LENS_TYPE_MAX_MS"
DEFAULT_TYPE_PACE = "swift"
DEFAULT_TYPE_MAX_MS = 80_000
MIN_TYPE_CPS = 10.0
MAX_TYPE_CPS = 8_000.0

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_HWHEEL = 0x1000
MOUSEEVENTF_ABSOLUTE = 0x8000
MOUSEEVENTF_VIRTUALDESK = 0x4000

KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79

CF_UNICODETEXT = 13
# 纯文本剪贴板常见的格式：CF_TEXT/CF_OEMTEXT/CF_UNICODETEXT/CF_LOCALE。
# 其它格式（CF_DIB 图片、CF_HDROP 文件列表、HTML 富文本等）一律视为「非文本」，
# 走剪贴板会清掉用户内容，因此改走逐字 Unicode 输入。
TEXT_CLIPBOARD_FORMATS = {1, 7, 13, 16}
GMEM_MOVEABLE = 0x0002

VK_CONTROL = 0x11
VK_SHIFT = 0x10
VK_MENU = 0x12
VK_LWIN = 0x5B
VK_RETURN = 0x0D
VK_TAB = 0x09
VK_ESCAPE = 0x1B

# 修饰键别名 -> 规范名
MODIFIER_ALIASES = {
    "ctrl": "ctrl",
    "control": "ctrl",
    "ctl": "ctrl",
    "shift": "shift",
    "alt": "alt",
    "menu": "alt",
    "win": "win",
    "windows": "win",
    "meta": "win",
    "super": "win",
    "cmd": "win",
    "lwin": "win",
    "rwin": "win",
}

MODIFIER_VK = {
    "ctrl": VK_CONTROL,
    "shift": VK_SHIFT,
    "alt": VK_MENU,
    "win": VK_LWIN,
}

# 扩展键（SendInput 需要 KEYEVENTF_EXTENDEDKEY）
EXTENDED_VKS = {
    0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28,  # pageup/pagedown/end/home/arrows
    0x2D, 0x2E, 0x90, 0x2C, 0x13,                    # insert/delete/numlock/printscreen/pause
    0x5D, 0xA3, 0xA5,                                # apps/rcontrol/rmenu
}

# 特殊键名 -> VK
SPECIAL_VK = {
    "enter": 0x0D, "return": 0x0D,
    "tab": 0x09,
    "esc": 0x1B, "escape": 0x1B,
    "space": 0x20, "spacebar": 0x20,
    "backspace": 0x08, "bksp": 0x08,
    "delete": 0x2E, "del": 0x2E,
    "insert": 0x2D, "ins": 0x2D,
    "home": 0x24,
    "end": 0x23,
    "pageup": 0x21, "pgup": 0x21,
    "pagedown": 0x22, "pgdn": 0x22,
    "up": 0x26, "arrowup": 0x26,
    "down": 0x28, "arrowdown": 0x28,
    "left": 0x25, "arrowleft": 0x25,
    "right": 0x27, "arrowright": 0x27,
    "capslock": 0x14,
    "numlock": 0x90,
    "scrolllock": 0x91,
    "printscreen": 0x2C, "prtsc": 0x2C,
    "pause": 0x13,
    "apps": 0x5D,
    "semicolon": 0xBA, "equals": 0xBB, "equal": 0xBB,
    "comma": 0xBC, "minus": 0xBD, "period": 0xBE, "dot": 0xBE,
    "slash": 0xBF, "grave": 0xC0, "backtick": 0xC0,
    "leftbracket": 0xDB, "openbracket": 0xDB,
    "backslash": 0xDC,
    "rightbracket": 0xDD, "closebracket": 0xDD,
    "quote": 0xDE, "apostrophe": 0xDE,
    "volumeup": 0xAF, "volumedown": 0xAE, "volumemute": 0xAD,
    "medianext": 0xB0, "mediaprev": 0xB1, "mediastop": 0xB2, "mediaplay": 0xB3,
    "sleep": 0x5F,
}


def _vk_for(name: str):
    """把单个键名（已小写）解析成 VK；未知返回 None。"""
    name = name.strip().lower()
    if not name:
        return None
    if name in MODIFIER_ALIASES:
        return MODIFIER_VK[MODIFIER_ALIASES[name]]
    if name in SPECIAL_VK:
        return SPECIAL_VK[name]
    if len(name) == 1 and "a" <= name <= "z":
        return ord(name.upper())
    if len(name) == 1 and "0" <= name <= "9":
        return ord(name)
    if len(name) == 1 and name == " ":
        return 0x20
    if name.startswith("f") and name[1:].isdigit():
        n = int(name[1:])
        if 1 <= n <= 24:
            return 0x70 + (n - 1)
    return None


def parse_key(combo) -> dict:
    """解析热键字符串，如 ``"ctrl+shift+esc"`` / ``"win+r"`` / ``"f5"``。

    返回 ``{"combo": 原串, "modifiers": [规范名...], "key": 主键名,
    "vk": 主键 VK, "modifier_vks": [VK...], "extended": bool}``。
    非法输入抛 ValueError（actions 校验阶段会转成 bad_args）。
    """
    if not isinstance(combo, str):
        raise ValueError("key 必须是字符串，如 \"ctrl+a\"")
    raw = combo.strip()
    if not raw:
        raise ValueError("key 不能为空")
    segments = raw.split("+")
    if any(not seg.strip() for seg in segments):
        raise ValueError(f"热键分段为空（多余的 '+'？）：{combo!r}")
    parts = [p.strip() for p in segments]
    parts = [p for p in parts if p]
    if not parts:
        raise ValueError(f"无法解析热键：{combo!r}")
    modifiers = []
    keys = []
    for part in parts:
        low = part.lower()
        if low in MODIFIER_ALIASES:
            canon = MODIFIER_ALIASES[low]
            if canon not in modifiers:
                modifiers.append(canon)
            continue
        vk = _vk_for(low)
        if vk is None:
            raise ValueError(f"不认识按键 {part!r}（key={combo!r}）；可用：字母/数字/F1-F24/"
                             f"enter/tab/esc/space/backspace/delete/home/end/pageup/pagedown/方向键等")
        keys.append((low, vk))
    if not keys:
        # 只写了一个修饰键：允许单独 tap（例如 "esc" 之外很少用，但语义明确）
        if len(parts) == 1:
            canon = MODIFIER_ALIASES[parts[0].lower()]
            keys = [(canon, MODIFIER_VK[canon])]
            modifiers = []
        else:
            raise ValueError(f"组合键缺少主键（如 ctrl+a）：{combo!r}")
    if len(keys) > 1:
        raise ValueError(f"组合键只能有一个非修饰键（收到 {len(keys)} 个）：{combo!r}")
    key_name, vk = keys[0]
    return {
        "combo": combo,
        "modifiers": list(modifiers),
        "key": key_name,
        "vk": vk,
        "modifier_vks": [MODIFIER_VK[m] for m in modifiers],
        "extended": vk in EXTENDED_VKS,
    }


def needs_clipboard(text: str) -> bool:
    """旧阈值判断（仅供显式 ``paste=True`` 路径与测试；默认打字已不再使用）。

    需求（2026-12-12 起）：中文/长文本也必须真实逐词块注入，不能用粘贴代替。
    """
    if not isinstance(text, str):
        return False
    return any(ord(ch) > 127 for ch in text) or len(text) > CLIPBOARD_TEXT_LIMIT


def type_max_ms() -> int:
    """单次 type 的自动提速上限（默认 80s，低于桥层 act 超时）。"""
    try:
        value = int(os.environ.get(TYPE_MAX_MS_ENV, DEFAULT_TYPE_MAX_MS))
    except Exception:
        value = DEFAULT_TYPE_MAX_MS
    return max(5_000, min(110_000, value))


def default_type_pace() -> str:
    raw = os.environ.get(TYPE_PACE_ENV)
    if raw and raw.strip():
        return raw.strip().lower()
    try:
        import speed
        return speed.profile().get("type_pace") or DEFAULT_TYPE_PACE
    except Exception:
        return DEFAULT_TYPE_PACE


def speed_move_ms() -> int:
    try:
        import speed
        return int(speed.profile().get("move_ms") or 0)
    except Exception:
        return 0


def _as_cps(value) -> float | None:
    if value is None:
        return None
    try:
        cps = float(value)
    except Exception:
        raise ValueError(f"cps 必须是数字（收到 {value!r}）") from None
    if not (MIN_TYPE_CPS <= cps <= MAX_TYPE_CPS):
        raise ValueError(f"cps 超出范围 {MIN_TYPE_CPS:.0f}..{MAX_TYPE_CPS:.0f}（收到 {cps:g}）")
    return cps


def use_fake_input() -> bool:
    """环境变量是否要求使用 FakeInput。"""
    return os.environ.get(FAKE_ENV, "").strip().lower() in {"1", "true", "yes", "on"}


def _guard_combo_error(combo):
    """第二道热键闸：发送前用 guard 再查一遍（fail-closed，不假装放行）。

    返回 None（放行）或 ``{"code":"guard_blocked","message":...}``。
    actions 已经用加载后的策略查过；这里是后端自身的兜底，防止任何调用方
    绕过 guard 直接 ``key()``。

    注意（N-05 既有取舍，保持不变）：内部按键（``type replace`` 的 ctrl+a、
    剪贴板粘贴的 ctrl+v、``submit`` 的 enter）**固定使用内置默认策略**，
    不受用户自定义 ``guard.policy.json`` 影响。用户自定义黑名单只作用于
    actions 的 ``key`` 动作；内部组合是 type/submit 语义的一部分，若随用户
    策略变化会让同一 ``type`` 调用时而成功、时而半途失败，故不做联动。
    """
    try:
        import guard as _guard
    except Exception as exc:  # pragma: no cover - guard 与 input 同目录
        return {"code": "guard_blocked",
                "message": f"护栏模块不可用（{exc}），已拒绝发送热键。"}
    try:
        return _guard.check_key_default(combo)
    except Exception as exc:  # pragma: no cover - 防御性
        return {"code": "guard_blocked",
                "message": f"护栏检查异常（{exc}），已拒绝发送热键。"}


# ---------------------------------------------------------------------------
# Win32 结构体（仅在真实后端使用；模块导入不要求 user32 可用）
# ---------------------------------------------------------------------------

_ULONG_PTR = ctypes.c_size_t

try:  # pragma: no cover - Windows 上恒为真
    import ctypes.wintypes as wt
except Exception:  # pragma: no cover
    wt = None


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", ctypes.c_long),
        ("dy", ctypes.c_long),
        ("mouseData", ctypes.c_ulong),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", _ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", ctypes.c_ushort),
        ("wScan", ctypes.c_ushort),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", _ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", ctypes.c_ulong),
        ("wParamL", ctypes.c_ushort),
        ("wParamH", ctypes.c_ushort),
    ]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [("type", ctypes.c_ulong), ("u", _INPUTUNION)]


class POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


def _load_user32():
    """加载并配置 user32/GDI 符号；失败返回 None（不抛）。"""
    try:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
    except Exception:
        try:
            user32 = ctypes.windll.user32
        except Exception:
            return None
    try:
        user32.SendInput.restype = ctypes.c_uint
        user32.SendInput.argtypes = (ctypes.c_uint, ctypes.POINTER(INPUT), ctypes.c_int)
        user32.GetCursorPos.restype = ctypes.c_int
        user32.GetCursorPos.argtypes = (ctypes.POINTER(POINT),)
        user32.GetSystemMetrics.restype = ctypes.c_int
        user32.GetSystemMetrics.argtypes = (ctypes.c_int,)
        user32.OpenClipboard.restype = ctypes.c_int
        user32.OpenClipboard.argtypes = (ctypes.c_void_p,)
        user32.CloseClipboard.restype = ctypes.c_int
        user32.EmptyClipboard.restype = ctypes.c_int
        user32.GetClipboardData.restype = ctypes.c_void_p
        user32.GetClipboardData.argtypes = (ctypes.c_uint,)
        user32.EnumClipboardFormats.restype = ctypes.c_uint
        user32.EnumClipboardFormats.argtypes = (ctypes.c_uint,)
        user32.SetClipboardData.restype = ctypes.c_void_p
        user32.SetClipboardData.argtypes = (ctypes.c_uint, ctypes.c_void_p)
    except Exception:
        pass
    return user32


def _load_kernel32():
    try:
        return ctypes.WinDLL("kernel32", use_last_error=True)
    except Exception:
        try:
            return ctypes.windll.kernel32
        except Exception:
            return None


_USER32 = _load_user32()
_KERNEL32 = _load_kernel32()

if _KERNEL32 is not None:
    try:
        _KERNEL32.GlobalAlloc.restype = ctypes.c_void_p
        _KERNEL32.GlobalAlloc.argtypes = (ctypes.c_uint, ctypes.c_size_t)
        _KERNEL32.GlobalLock.restype = ctypes.c_void_p
        _KERNEL32.GlobalLock.argtypes = (ctypes.c_void_p,)
        _KERNEL32.GlobalUnlock.restype = ctypes.c_int
        _KERNEL32.GlobalUnlock.argtypes = (ctypes.c_void_p,)
        _KERNEL32.GlobalFree.restype = ctypes.c_void_p
        _KERNEL32.GlobalFree.argtypes = (ctypes.c_void_p,)
    except Exception:
        pass


def dpi_aware() -> bool:
    """把本进程设为 per-monitor DPI aware（幂等）。"""
    try:
        import ctypes as _ct
        shcore = _ct.WinDLL("shcore")
        shcore.SetProcessDpiAwareness(2)
        return True
    except Exception:
        try:
            if _USER32 is not None:
                return bool(_USER32.SetProcessDPIAware())
        except Exception:
            pass
    return False


# ---------------------------------------------------------------------------
# 剪贴板（仅文本，尽力而为）
# ---------------------------------------------------------------------------

def _open_clipboard() -> bool:
    if _USER32 is None:
        return False
    for _ in range(CLIPBOARD_RESTORE_RETRY):
        try:
            if _USER32.OpenClipboard(None):
                return True
        except Exception:
            pass
        time.sleep(CLIPBOARD_RETRY_SLEEP)
    return False


def clipboard_get_text():
    """读取剪贴板文本。没有文本格式返回 None；空文本返回 ""。"""
    if _USER32 is None or _KERNEL32 is None or not _open_clipboard():
        return None
    try:
        handle = _USER32.GetClipboardData(CF_UNICODETEXT)
        if not handle:
            return None
        ptr = _KERNEL32.GlobalLock(handle)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            _KERNEL32.GlobalUnlock(handle)
    except Exception:
        return None
    finally:
        try:
            _USER32.CloseClipboard()
        except Exception:
            pass


def clipboard_formats():
    """当前剪贴板里的格式列表（int）；读不到返回 None（不允许假装是空剪贴板）。"""
    if _USER32 is None:
        return None
    if not _open_clipboard():
        return None
    formats = []
    try:
        fmt = 0
        for _ in range(256):
            fmt = int(_USER32.EnumClipboardFormats(fmt) or 0)
            if not fmt:
                break
            formats.append(fmt)
    except Exception:
        return None
    finally:
        try:
            _USER32.CloseClipboard()
        except Exception:
            pass
    return formats


def clipboard_has_non_text():
    """剪贴板里是否有「文本以外」的格式。

    返回 True（有图片/文件列表等）、False（只有文本或空）、None（读不到，无法判断）。
    """
    formats = clipboard_formats()
    if formats is None:
        return None
    return any(f not in TEXT_CLIPBOARD_FORMATS for f in formats)


def clipboard_set_text(text) -> bool:
    """写剪贴板文本；成功 True。失败不抛。"""
    if _USER32 is None or _KERNEL32 is None:
        return False
    if text is None:
        return clipboard_clear()
    if not isinstance(text, str):
        text = str(text)
    data = ctypes.create_unicode_buffer(text)
    size = ctypes.sizeof(data)
    if not _open_clipboard():
        return False
    handle = None
    try:
        if not _USER32.EmptyClipboard():
            return False
        handle = _KERNEL32.GlobalAlloc(GMEM_MOVEABLE, size)
        if not handle:
            return False
        ptr = _KERNEL32.GlobalLock(handle)
        if not ptr:
            _KERNEL32.GlobalFree(handle)
            return False
        try:
            ctypes.memmove(ptr, data, size)
        finally:
            _KERNEL32.GlobalUnlock(handle)
        if not _USER32.SetClipboardData(CF_UNICODETEXT, handle):
            _KERNEL32.GlobalFree(handle)
            return False
        handle = None  # 所有权已转移给系统
        return True
    except Exception:
        return False
    finally:
        if handle:
            try:
                _KERNEL32.GlobalFree(handle)
            except Exception:
                pass
        try:
            _USER32.CloseClipboard()
        except Exception:
            pass


def clipboard_clear() -> bool:
    """清空剪贴板（恢复“原本没有文本”的状态）。"""
    if _USER32 is None:
        return False
    if not _open_clipboard():
        return False
    try:
        return bool(_USER32.EmptyClipboard())
    finally:
        try:
            _USER32.CloseClipboard()
        except Exception:
            pass


def _warn(msg: str) -> None:
    """恢复剪贴板等非关键路径失败：只写 stderr，不影响动作结果。"""
    try:
        print(f"[cu-lens.input] {msg}", file=sys.stderr)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 真实后端
# ---------------------------------------------------------------------------

class InputBackend:
    """SendInput 真实后端。所有方法返回 dict，不向上抛异常。"""

    name = "sendinput"

    def __init__(self, clipboard_api=None, verify_cursor=True):
        self.available = _USER32 is not None
        self.verify_cursor = bool(verify_cursor)
        self._clipboard = clipboard_api or {
            "get": clipboard_get_text,
            "set": clipboard_set_text,
            "clear": clipboard_clear,
            "has_non_text": clipboard_has_non_text,
        }
        self.dpi = dpi_aware()
        self.events = []  # 与 FakeInput 对齐；真实后端只记录最近动作摘要，供 status 用
        self._last = None

    # -- 基础 -----------------------------------------------------------------

    def _cursor_raw(self):
        if _USER32 is None:
            return None
        try:
            pt = POINT()
            if not _USER32.GetCursorPos(ctypes.byref(pt)):
                return None
            return int(pt.x), int(pt.y)
        except Exception:
            return None

    def cursor(self) -> dict:
        pos = self._cursor_raw()
        if pos is None:
            return {"x": None, "y": None}
        return {"x": pos[0], "y": pos[1]}

    def _virtual_metrics(self):
        u = _USER32
        if u is None:
            return 0, 0, 1, 1
        try:
            vx = u.GetSystemMetrics(SM_XVIRTUALSCREEN)
            vy = u.GetSystemMetrics(SM_YVIRTUALSCREEN)
            vw = u.GetSystemMetrics(SM_CXVIRTUALSCREEN) or 1
            vh = u.GetSystemMetrics(SM_CYVIRTUALSCREEN) or 1
            return vx, vy, vw, vh
        except Exception:
            return 0, 0, 1, 1

    def _send(self, *inputs) -> int:
        if _USER32 is None or not inputs:
            return 0
        try:
            for ev in inputs:
                # 标记本引擎注入的输入，供 takeover 低级钩子忽略
                if ev.type == INPUT_MOUSE:
                    ev.u.mi.dwExtraInfo = LENS_EXTRA_INFO
                elif ev.type == INPUT_KEYBOARD:
                    ev.u.ki.dwExtraInfo = LENS_EXTRA_INFO
            arr = (INPUT * len(inputs))(*inputs)
            sent = _USER32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))
            return int(sent or 0)
        except Exception:
            return 0

    def _failure(self, message, code="input_blocked", target=None):
        cur = self.cursor()
        return {"ok": False, "code": code, "message": message,
                "cursor": cur, "target": target, "moved": False}

    def _ok(self, **extra):
        return {"ok": True, "cursor": self.cursor(), **extra}

    def _verify(self, target_x, target_y):
        """回读光标；返回 None 表示通过，否则错误 dict。"""
        if not self.verify_cursor or target_x is None:
            return None
        cur = self._cursor_raw()
        if cur is None:
            return {"ok": False, "code": "input_blocked",
                    "message": "无法回读光标位置（GetCursorPos 失败），无法确认注入是否生效",
                    "cursor": {"x": None, "y": None}}
        dx = cur[0] - int(target_x)
        dy = cur[1] - int(target_y)
        dev = int(round((dx * dx + dy * dy) ** 0.5))
        if dev > CURSOR_TOLERANCE_PX:
            return {"ok": False, "code": "input_blocked",
                    "message": (f"注入后光标未到达目标：目标 ({int(target_x)},{int(target_y)})，"
                                f"实际 ({cur[0]},{cur[1]})，偏差 {dev}px（阈值 {CURSOR_TOLERANCE_PX}px）。"
                                f"可能被系统/沙箱静默拦截。"),
                    "cursor": {"x": cur[0], "y": cur[1]},
                    "detail": {"target": {"x": int(target_x), "y": int(target_y)},
                               "actual": {"x": cur[0], "y": cur[1]}, "deviation_px": dev}}
        return None

    def _move_abs(self, x, y) -> int:
        vx, vy, vw, vh = self._virtual_metrics()
        nx = int(round((int(x) - vx) * 65535 / max(vw - 1, 1)))
        ny = int(round((int(y) - vy) * 65535 / max(vh - 1, 1)))
        nx = max(0, min(65535, nx))
        ny = max(0, min(65535, ny))
        ev = INPUT(type=INPUT_MOUSE)
        ev.u.mi = MOUSEINPUT(nx, ny, 0,
                             MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                             0, 0)
        return self._send(ev)

    def _mouse_btn(self, flags, data=0) -> int:
        ev = INPUT(type=INPUT_MOUSE)
        ev.u.mi = MOUSEINPUT(0, 0, data & 0xFFFFFFFF, flags, 0, 0)
        return self._send(ev)

    def _key_input(self, vk, up=False, extended=False):
        flags = KEYEVENTF_KEYUP if up else 0
        if extended:
            flags |= KEYEVENTF_EXTENDEDKEY
        ev = INPUT(type=INPUT_KEYBOARD)
        ev.u.ki = KEYBDINPUT(vk, 0, flags, 0, 0)
        return ev

    def _key_vk(self, vk, up=False, extended=False) -> int:
        return self._send(self._key_input(vk, up=up, extended=extended))

    def _unicode_inputs(self, chunk: str) -> list:
        """把一个词块展开成 INPUT 列表（UTF-16 码元；换行/制表用 VK）。"""
        events = []
        for ch in chunk:
            if ch == "\n":
                events.append(self._key_input(VK_RETURN, up=False))
                events.append(self._key_input(VK_RETURN, up=True))
                continue
            if ch == "\t":
                events.append(self._key_input(VK_TAB, up=False))
                events.append(self._key_input(VK_TAB, up=True))
                continue
            encoded = ch.encode("utf-16-le")
            for i in range(0, len(encoded), 2):
                unit = int.from_bytes(encoded[i:i + 2], "little")
                down = INPUT(type=INPUT_KEYBOARD)
                down.u.ki = KEYBDINPUT(0, unit, KEYEVENTF_UNICODE, 0, 0)
                up = INPUT(type=INPUT_KEYBOARD)
                up.u.ki = KEYBDINPUT(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, 0, 0)
                events.append(down)
                events.append(up)
        return events

    def _unicode_char(self, ch) -> int:
        """兼容旧调用：发一个字符（增补平面按 UTF-16 码元处理）。"""
        return self._send(*self._unicode_inputs(ch))

    def _type_plan(self, plan, keep_foreground=None, cancel_check=None) -> dict:
        """按计划逐词块发送。返回 ok/elapsed_ms 或 input_blocked 失败。

        ``keep_foreground``：可选回调，返回 False 表示前台窗口变了，立即停手。
        打字可能持续十几秒，中途用户切窗口时不能继续往新窗口灌字。
        ``cancel_check``：可选回调，返回 True 表示用户接管/急停，立即停止。
        """
        started = time.perf_counter()
        sent_events = 0
        expected_events = 0
        sent_chars = 0
        last_focus_check = -10_000
        for idx, (t_ms, chunk) in enumerate(plan.events, 1):
            if cancel_check is not None:
                try:
                    cancelled = bool(cancel_check())
                except Exception:
                    cancelled = False
                if cancelled:
                    return {
                        "ok": False, "code": "user_paused",
                        "message": (f"检测到用户输入，打字已中止（第 {idx} 个词块前；"
                                    f"已输入 {sent_chars} 字，可能只输入了一部分，请先截图核对）。"),
                        "cursor": self.cursor(), "moved": False,
                        "detail": {"reason": "took_over", "sent_chars": sent_chars,
                                   "sent_events": sent_events, "chunks_sent": idx - 1},
                    }
            if keep_foreground is not None and idx > 1 and t_ms - last_focus_check >= 250:
                last_focus_check = t_ms
                try:
                    focus_ok = bool(keep_foreground())
                except Exception:
                    focus_ok = False
                if not focus_ok:
                    return {
                        "ok": False, "code": "foreground_required",
                        "message": (f"打字途中前台窗口发生变化（第 {idx} 个词块前发现），已停止；"
                                    f"已发送 {sent_chars} 字，可能只输入了一部分，请先截图核对。"),
                        "cursor": self.cursor(), "moved": False,
                        "detail": {"sent_chars": sent_chars, "sent_events": sent_events,
                                   "chunks_sent": idx - 1},
                    }
            target = t_ms / 1000.0
            now = time.perf_counter() - started
            delay = target - now
            if delay > 0.002:
                # 留 0.5ms 给 sleep 的粒度误差；短间隔直接连续发，避免过度睡。
                time.sleep(max(0.0, delay - 0.0005))
            events = self._unicode_inputs(chunk)
            if not events:
                continue
            expected_events += len(events)
            sent = self._send(*events)
            sent_events += sent
            sent_chars += len(chunk)
            if sent != len(events):
                return {
                    "ok": False, "code": "input_blocked",
                    "message": (f"第 {idx} 个词块只发送了 "
                                f"{sent}/{len(events)} 个事件；文字可能只输入了一部分，"
                                f"请先截图核对，不要盲目重发。"),
                    "cursor": self.cursor(), "moved": False,
                    "detail": {"sent_events": sent_events, "expected_events": expected_events,
                               "chunk": chunk[:20]},
                }
        remain = plan.total_ms / 1000.0 - (time.perf_counter() - started)
        if remain > 0.002:
            time.sleep(min(remain, 0.5))
        elapsed_ms = int(round((time.perf_counter() - started) * 1000))
        return {"ok": True, "elapsed_ms": elapsed_ms,
                "sent_events": sent_events, "expected_events": expected_events}

    # -- 公共动作 --------------------------------------------------------------

    def _glide_to(self, x, y, duration_ms=None):
        """把光标从当前位置平滑移到 (x,y)；duration_ms<=0 直接跳。返回最后发送计数。"""
        if duration_ms is None:
            duration_ms = speed_move_ms()
        try:
            duration_ms = max(0, int(duration_ms))
        except Exception:
            duration_ms = 0
        before = self._cursor_raw()
        if duration_ms <= 5 or before is None:
            return self._move_abs(x, y)
        steps = max(2, min(16, int(duration_ms / 12) or 2))
        step_sleep = duration_ms / 1000.0 / steps
        x0, y0 = before
        sent = 0
        for i in range(1, steps + 1):
            nx = x0 + (x - x0) * i / steps
            ny = y0 + (y - y0) * i / steps
            sent = self._move_abs(nx, ny)
            if not sent:
                return 0
            if step_sleep:
                time.sleep(step_sleep)
        return sent

    def move(self, x, y, duration_ms=None) -> dict:
        if _USER32 is None:
            return self._failure("SendInput 不可用（user32 加载失败）")
        try:
            x, y = int(x), int(y)
        except Exception:
            return self._failure("move 坐标必须是整数")
        before = self._cursor_raw()
        sent = self._glide_to(x, y, duration_ms)
        if not sent:
            err = self._failure("SendInput 移动事件发送失败（返回 0）", target={"x": x, "y": y})
            return err
        time.sleep(0.02)
        err = self._verify(x, y)
        if err:
            err["target"] = {"x": x, "y": y}
            return err
        after = self._cursor_raw()
        moved = before is not None and after is not None and before != after
        return self._ok(moved=moved, target={"x": x, "y": y})

    def _click_impl(self, x, y, button="left", count=1) -> dict:
        if _USER32 is None:
            return self._failure("SendInput 不可用（user32 加载失败）")
        try:
            x, y = int(x), int(y)
        except Exception:
            return self._failure("click 坐标必须是整数")
        before = self._cursor_raw()
        sent = self._move_abs(x, y)
        if not sent:
            return self._failure(f"click 移动事件发送失败（返回 0），未按下鼠标键",
                                 target={"x": x, "y": y})
        time.sleep(0.04)
        # 先确认光标真的到了目标，再按鼠标键：否则会在错误位置点击/拖拽。
        err = self._verify(x, y)
        if err:
            err["target"] = {"x": x, "y": y}
            err["message"] += "（已阻止鼠标键，未点击）"
            return err
        down, up = (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
        if button == "right":
            down, up = (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
        total = 0
        for i in range(max(1, int(count))):
            if i:
                time.sleep(0.06)
            total += self._mouse_btn(down)
            time.sleep(0.02)
            total += self._mouse_btn(up)
        if not total:
            return self._failure("SendInput 鼠标事件发送失败（返回 0）", target={"x": x, "y": y})
        time.sleep(0.03)
        err = self._verify(x, y)
        if err:
            err["target"] = {"x": x, "y": y}
            return err
        after = self._cursor_raw()
        moved = before is not None and after is not None and before != after
        return self._ok(moved=moved, target={"x": x, "y": y},
                        button=button, clicks=int(count))

    def click(self, x, y) -> dict:
        return self._click_impl(x, y, "left", 1)

    def double_click(self, x, y) -> dict:
        return self._click_impl(x, y, "left", 2)

    def right_click(self, x, y) -> dict:
        return self._click_impl(x, y, "right", 1)

    def scroll(self, amount=1, direction="down", x=None, y=None) -> dict:
        if _USER32 is None:
            return self._failure("SendInput 不可用（user32 加载失败）")
        try:
            amount = int(amount)
        except Exception:
            return self._failure("scroll amount 必须是整数")
        amount = max(1, min(100, amount))
        direction = str(direction or "down").lower()
        if direction not in ("up", "down", "left", "right"):
            return self._failure(f"scroll direction 非法：{direction!r}")
        if x is not None and y is not None:
            sent = self._move_abs(int(x), int(y))
            if not sent:
                return self._failure("scroll 移动事件发送失败（返回 0），未发送滚轮",
                                     target={"x": int(x), "y": int(y)})
            time.sleep(0.03)
            err = self._verify(int(x), int(y))
            if err:
                err["target"] = {"x": int(x), "y": int(y)}
                err["message"] += "（已阻止滚轮事件）"
                return err
        delta = 120 * amount
        if direction in ("down", "left"):
            delta = -delta
        if direction in ("up", "down"):
            flags = MOUSEEVENTF_WHEEL
        else:
            flags = MOUSEEVENTF_HWHEEL
        sent = self._mouse_btn(flags, delta)
        if not sent:
            return self._failure("SendInput 滚轮事件发送失败（返回 0）")
        time.sleep(0.02)
        if x is not None and y is not None:
            err = self._verify(x, y)
            if err:
                err["target"] = {"x": int(x), "y": int(y)}
                return err
        return self._ok(moved=False, direction=direction, amount=amount,
                        target=({"x": int(x), "y": int(y)} if x is not None else None))

    def drag(self, x1, y1, x2, y2, duration_ms=300, pre_drop=None, cancel_check=None) -> dict:
        if _USER32 is None:
            return self._failure("SendInput 不可用（user32 加载失败）")
        try:
            x1, y1, x2, y2 = int(x1), int(y1), int(x2), int(y2)
            duration_ms = max(0, min(10000, int(duration_ms)))
        except Exception:
            return self._failure("drag 坐标/时长必须是整数")
        before = self._cursor_raw()
        sent = self._move_abs(x1, y1)
        if not sent:
            return self._failure("拖拽起点移动事件发送失败（返回 0），未按下左键",
                                 target={"x": x1, "y": y1})
        time.sleep(0.05)
        # 起点必须先确认：移动失败时在当前光标处按下左键会拖动文件/选错文本。
        err = self._verify(x1, y1)
        if err:
            err["target"] = {"x": x1, "y": y1}
            err["message"] += "（已阻止按下左键，未开始拖拽）"
            return err
        total = self._mouse_btn(MOUSEEVENTF_LEFTDOWN)
        if not total:
            return self._failure("SendInput 拖拽按下失败")
        steps = max(6, min(40, int(duration_ms / 20) or 6))
        step_sleep = (duration_ms / 1000.0) / steps if duration_ms else 0
        aborted = None
        cancelled = False
        try:
            for i in range(1, steps + 1):
                if cancel_check is not None:
                    try:
                        if cancel_check():
                            cancelled = True
                            break
                    except Exception:
                        pass
                nx = x1 + (x2 - x1) * i / steps
                ny = y1 + (y2 - y1) * i / steps
                self._move_abs(nx, ny)
                if step_sleep:
                    time.sleep(step_sleep)
            if cancelled:
                # 安全取消拖拽：把光标移回起点再松左键（移回失败用 Esc 取消拖放），
                # 绝不能在当前位置留半截拖拽。
                back_ok = False
                try:
                    back_ok = bool(self._move_abs(x1, y1))
                    if back_ok and self._verify(x1, y1) is None:
                        time.sleep(0.03)
                    else:
                        back_ok = False
                except Exception:
                    back_ok = False
                if not back_ok:
                    try:
                        self._key_vk(VK_ESCAPE, up=False)
                        time.sleep(0.01)
                        self._key_vk(VK_ESCAPE, up=True)
                        time.sleep(0.02)
                    except Exception:
                        pass
            # 松手前复核落点（调用方传入 pre_drop；光标已在终点、左键仍按下）。
            # 不通过时不能直接在终点松开左键（那会把内容 drop 到未授权窗口）：
            # 先把光标移回起点再松开左键；移回失败则尽力用 Esc 取消拖放。
            if not cancelled and pre_drop is not None:
                try:
                    abort = pre_drop(x2, y2)
                except Exception as exc:
                    abort = {"code": "engine_error",
                             "message": f"拖拽落点松手前复核异常：{exc}",
                             "detail": {}}
                if abort:
                    aborted = abort
                    back_ok = False
                    try:
                        back_ok = bool(self._move_abs(x1, y1))
                        if back_ok and self._verify(x1, y1) is None:
                            time.sleep(0.03)
                        else:
                            back_ok = False
                    except Exception:
                        back_ok = False
                    if not back_ok:
                        try:
                            self._key_vk(VK_ESCAPE, up=False)
                            time.sleep(0.01)
                            self._key_vk(VK_ESCAPE, up=True)
                            time.sleep(0.02)
                        except Exception:
                            pass
        finally:
            self._mouse_btn(MOUSEEVENTF_LEFTUP)
        if cancelled:
            return {
                "ok": False, "code": "user_paused",
                "message": "检测到用户输入：拖拽已安全取消（左键已松开，光标已移回起点或按 Esc 取消拖放）。",
                "cursor": self.cursor(), "moved": False,
                "detail": {"reason": "took_over", "cancelled": True},
            }
        if aborted:
            res = {"ok": False, "cursor": self.cursor(), "moved": False}
            if isinstance(aborted, dict):
                res.update(aborted)
            else:
                res.update({"code": "guard_blocked", "message": str(aborted), "detail": {}})
            res["ok"] = False
            return res
        time.sleep(0.03)
        err = self._verify(x2, y2)
        if err:
            err["target"] = {"x": x2, "y": y2}
            return err
        after = self._cursor_raw()
        moved = before is not None and after is not None and before != after
        return self._ok(moved=moved, target={"x": x2, "y": y2},
                        from_={"x": x1, "y": y1}, duration_ms=duration_ms)

    def key(self, combo) -> dict:
        if _USER32 is None:
            return self._failure("SendInput 不可用（user32 加载失败）")
        try:
            parsed = parse_key(combo)
        except ValueError as exc:
            return {"ok": False, "code": "bad_args", "message": str(exc),
                    "cursor": self.cursor(), "moved": False}
        # 第二道闸：发送前用 guard 再查一遍（别名/裸修饰键都在 guard 里统一处理）。
        blocked = _guard_combo_error(combo)
        if blocked:
            return {"ok": False, "code": "guard_blocked",
                    "message": blocked.get("message") or "热键被护栏拦截。",
                    "detail": blocked.get("detail") or {},
                    "cursor": self.cursor(), "moved": False}
        sent = 0
        try:
            for vk in parsed["modifier_vks"]:
                sent += self._key_vk(vk, up=False, extended=False)
                time.sleep(0.01)
            sent += self._key_vk(parsed["vk"], up=False, extended=parsed["extended"])
            time.sleep(0.02)
            sent += self._key_vk(parsed["vk"], up=True, extended=parsed["extended"])
            for vk in reversed(parsed["modifier_vks"]):
                time.sleep(0.01)
                sent += self._key_vk(vk, up=True, extended=False)
        except Exception as exc:  # 结构体/系统调用异常也不上抛
            return self._failure(f"发送组合键时异常：{exc}")
        if not sent:
            return self._failure("SendInput 键盘事件发送失败（返回 0）")
        return self._ok(moved=False, combo=parsed["combo"],
                        key=parsed["key"], modifiers=parsed["modifiers"])

    def _type_unicode(self, text: str) -> int:
        total = 0
        for ch in text:
            if ch == "\r":
                continue
            if ch in ("\n", "\t"):
                vk = VK_RETURN if ch == "\n" else VK_TAB
                total += self._key_vk(vk, up=False)
                total += self._key_vk(vk, up=True)
            else:
                total += self._unicode_char(ch)
            time.sleep(0.005)
        return total

    def _clip_fn(self, name, default=None):
        """剪贴板 API 既支持 dict（默认）也支持对象（测试注入）。"""
        api = self._clipboard
        if isinstance(api, dict):
            return api.get(name, default)
        return getattr(api, name, default)

    def _paste_via_clipboard(self, text: str):
        """备份原剪贴板文本 -> 写 -> Ctrl+V -> 等 -> 恢复。返回 (ok, message)。

        R1-14：``SetClipboardData`` 前会 ``EmptyClipboard()``，把图片/文件列表等**所有
        格式**清掉。所以写之前先探测「是否含非文本格式」：

        * 有 → 返回失败，由 ``type_text`` 退回逐字 Unicode 输入（不动用户剪贴板）；
        * 读不到/被占用 → 同样退回（不冒险清空无法确认的内容）；
        * 只有文本/空剪贴板 → 正常走剪贴板；恢复时只在有文本备份时写回，
          **绝不**因为 ``backup is None`` 就 ``clear()``。
        """
        probe = self._clip_fn("has_non_text")
        non_text = None
        if probe is not None:
            try:
                non_text = probe()
            except Exception as exc:
                _warn(f"探测剪贴板格式失败：{exc}")
                non_text = None
        if non_text is True:
            return False, ("剪贴板含非文本内容（图片/文件列表等），"
                           "为不破坏用户剪贴板已改用逐字 Unicode 输入")
        if non_text is None:
            return False, ("无法确认剪贴板格式（可能被其它程序占用），"
                           "为安全已改用逐字 Unicode 输入")
        get = self._clip_fn("get")
        set_ = self._clip_fn("set")
        if get is None or set_ is None:
            return False, "剪贴板 API 不完整（缺少 get/set），已改用逐字 Unicode 输入"
        try:
            backup = get()
        except Exception as exc:
            backup = None
            _warn(f"读取原剪贴板失败：{exc}")
        try:
            if not set_(text):
                return False, "写剪贴板失败"
        except Exception as exc:
            return False, f"写剪贴板异常：{exc}"
        try:
            time.sleep(0.08)
            result = self.key("ctrl+v")
            if not result.get("ok"):
                return False, result.get("message") or "Ctrl+V 注入失败"
            time.sleep(CLIPBOARD_PASTE_SETTLE)
        finally:
            try:
                # 空剪贴板（backup None）没有可恢复内容：保留粘贴的文本即可，
                # 不能 clear()（那等于凭空改用户剪贴板）。
                if backup is not None:
                    set_(backup)
            except Exception as exc:
                _warn(f"恢复原剪贴板失败（尽力而为，不影响已发送的文本）：{exc}")
        return True, ""

    def type_text(self, text, submit=False, replace=False,
                  pace=None, cps=None, paste=False, keep_foreground=None,
                  cancel_check=None) -> dict:
        """输入文本。

        默认（``paste=False``）：按 ``typeplan`` 的词块节奏发送真实
        ``KEYEVENTF_UNICODE`` 事件；中文不再走剪贴板。``pace`` 可选
        natural/balanced/swift/turbo，``cps`` 覆盖目标字/秒。
        ``paste=True`` 才走旧的剪贴板路径（仅供显式逃生，不在工具 schema 暴露）。
        ``keep_foreground`` 是可选回调：打字途中每 250ms 问一次，False 就停。
        """
        if _USER32 is None:
            return self._failure("SendInput 不可用（user32 加载失败）")
        if not isinstance(text, str):
            return {"ok": False, "code": "bad_args", "message": "type.text 必须是字符串",
                    "cursor": self.cursor(), "moved": False}
        if not text and not submit:
            return {"ok": False, "code": "bad_args", "message": "type.text 不能为空",
                    "cursor": self.cursor(), "moved": False}
        try:
            cps_value = _as_cps(cps)
            profile = typeplan.get_profile(pace or default_type_pace())
        except ValueError as exc:
            return {"ok": False, "code": "bad_args", "message": str(exc),
                    "cursor": self.cursor(), "moved": False}

        started = time.perf_counter()
        if replace:
            res = self.key("ctrl+a")
            if not res.get("ok"):
                return res
            time.sleep(0.05)
            if cancel_check is not None:
                try:
                    if cancel_check():
                        return {"ok": False, "code": "user_paused",
                                "message": "检测到用户输入，打字已中止（尚未输入文字）。",
                                "cursor": self.cursor(), "moved": False,
                                "detail": {"reason": "took_over", "cancelled": True}}
                except Exception:
                    pass

        notes: list[str] = []
        accelerated = False
        method = "unicode"
        planned_ms = 0
        elapsed_ms = 0
        chunks = 0
        used_paste = False
        if paste and text:
            ok, msg = self._paste_via_clipboard(text)
            if ok:
                used_paste = True
                method = "clipboard"
                planned_ms = elapsed_ms = int(CLIPBOARD_PASTE_SETTLE * 1000)
                chunks = 1
            else:
                # 显式 paste 也失败时退回逐词块输入（旧语义：不冒险破坏剪贴板）
                _warn(f"剪贴板路径失败，改用逐词块输入：{msg}")
                notes.append(msg)
        if text and not used_paste:
            plan = typeplan.build_plan(text, profile, target_cps=cps_value)
            max_ms = type_max_ms()
            if plan.total_ms > max_ms:
                need = max(plan.cps, plan.chars / (max_ms / 1000.0) * 1.1)
                need = min(max(need, MIN_TYPE_CPS), MAX_TYPE_CPS)
                plan = typeplan.build_plan(text, profile, target_cps=need)
                accelerated = True
                notes.append(
                    f"文本较长，已从 {profile.id} 自动提速到约 {need:.0f} 字/秒，避免动作超时")
            plan_kwargs = {"keep_foreground": keep_foreground}
            if cancel_check is not None:
                plan_kwargs["cancel_check"] = cancel_check
            try:
                res = self._type_plan(plan, **plan_kwargs)
            except TypeError:
                plan_kwargs.pop("cancel_check", None)
                res = self._type_plan(plan, **plan_kwargs)
            if not res.get("ok"):
                if notes:
                    res["notes"] = notes
                return res
            planned_ms = plan.total_ms
            elapsed_ms = int(res.get("elapsed_ms") or 0)
            chunks = plan.chunks

        if submit:
            time.sleep(0.05)
            res = self.key("enter")
            if not res.get("ok"):
                return res

        if text and not used_paste and profile.id == "turbo":
            notes.append("turbo 模式不保证目标程序全部接收；发现丢字请改用 pace=swift。")

        total_ms = int(round((time.perf_counter() - started) * 1000))
        actual_cps = (len(text) / (elapsed_ms / 1000.0)) if text and elapsed_ms > 0 else 0.0
        extra = {
            "moved": False,
            "method": method,
            "pace": "paste" if used_paste else profile.id,
            "chars": len(text),
            "chunks": chunks,
            "planned_ms": int(planned_ms),
            "elapsed_ms": elapsed_ms,
            "total_ms": total_ms,
            "cps": round(actual_cps, 1),
            "submit": bool(submit),
            "replace": bool(replace),
        }
        if accelerated:
            extra["accelerated"] = True
        if notes:
            extra["notes"] = notes
        return self._ok(**extra)

    # -- 黑名单查询（guard 是权威；这里给后端一个便利接口） ---------------------

    def is_blocked_combo(self, combo) -> bool:
        try:
            import guard as _guard
            return _guard.check_key_default(combo) is not None
        except Exception:
            return False

    def close(self) -> None:
        return None

    # 与旧调用名对称
    def cursor_pos(self) -> dict:
        return self.cursor()


# ---------------------------------------------------------------------------
# Fake 后端（单测 / CU_LENS_FAKE_INPUT=1）
# ---------------------------------------------------------------------------

class FakeInput:
    """记录型输入后端：与真实后端同接口，不产生任何真实键鼠事件。

    可配置光标回读：
      - ``cursor=(x, y)``：初始光标位置；
      - ``blocked=True``：模拟注入被拦截（回读永远停在初始位置）；
      - ``readback_offset=(dx, dy)``：回读 = 记录位置 + 偏移，用来模拟“偏差 30px”；
      - ``readback=(x, y)``：干脆固定返回某个位置（优先级最高）。

    ``events`` 按调用顺序记录事件，供 actions/server 测试与状态展示。
    """

    name = "fake"

    def __init__(self, cursor=(0, 0), blocked=False, readback=None,
                 readback_offset=(0, 0), clipboard_text=None):
        try:
            self._pos = [int(cursor[0]), int(cursor[1])]
        except Exception:
            self._pos = [0, 0]
        self._initial = list(self._pos)
        self.blocked = bool(blocked)
        self.readback = tuple(readback) if readback is not None else None
        self.readback_offset = (int(readback_offset[0]), int(readback_offset[1]))
        self.clipboard_text = clipboard_text
        self.available = True
        self.dpi = True
        self.verify_cursor = True
        self.events = []

    # -- 配置/查询 -------------------------------------------------------------

    def set_cursor(self, x, y) -> None:
        self._pos = [int(x), int(y)]

    def set_readback(self, x, y) -> None:
        self.readback = (int(x), int(y))

    def set_readback_offset(self, dx, dy) -> None:
        self.readback_offset = (int(dx), int(dy))

    def clear_events(self) -> None:
        self.events.clear()

    def event_types(self):
        return [e.get("type") for e in self.events]

    def _record(self, event: dict) -> dict:
        event["seq"] = len(self.events) + 1
        self.events.append(event)
        return event

    def _cursor_now(self) -> dict:
        if self.readback is not None:
            return {"x": int(self.readback[0]), "y": int(self.readback[1])}
        if self.blocked:
            return {"x": int(self._initial[0]), "y": int(self._initial[1])}
        dx, dy = self.readback_offset
        return {"x": int(self._pos[0]) + dx, "y": int(self._pos[1]) + dy}

    def cursor(self) -> dict:
        return self._cursor_now()

    cursor_pos = cursor

    def _verify(self, x, y):
        cur = self._cursor_now()
        dx = cur["x"] - int(x)
        dy = cur["y"] - int(y)
        dev = int(round((dx * dx + dy * dy) ** 0.5))
        if dev > CURSOR_TOLERANCE_PX:
            return {"ok": False, "code": "input_blocked",
                    "message": (f"注入后光标未到达目标：目标 ({int(x)},{int(y)})，"
                                f"实际 ({cur['x']},{cur['y']})，偏差 {dev}px"
                                f"（阈值 {CURSOR_TOLERANCE_PX}px）。"),
                    "cursor": cur, "moved": False,
                    "detail": {"target": {"x": int(x), "y": int(y)},
                               "actual": cur, "deviation_px": dev}}
        return None

    def _goto(self, x, y):
        self._pos = [int(x), int(y)]

    def _ok(self, **extra):
        return {"ok": True, "cursor": self._cursor_now(), **extra}

    # -- 动作 -----------------------------------------------------------------

    def move(self, x, y, duration_ms=None) -> dict:
        x, y = int(x), int(y)
        before = self.cursor()
        self._goto(x, y)
        self._record({"type": "move", "x": x, "y": y})
        err = self._verify(x, y)
        if err:
            return err
        after = self.cursor()
        return self._ok(moved=(before != after), target={"x": x, "y": y})

    def _click_impl(self, x, y, button="left", count=1, event_type="click") -> dict:
        x, y = int(x), int(y)
        before = self.cursor()
        self._goto(x, y)
        self._record({"type": event_type, "x": x, "y": y,
                      "button": button, "clicks": int(count)})
        err = self._verify(x, y)
        if err:
            return err
        after = self.cursor()
        return self._ok(moved=(before != after), target={"x": x, "y": y},
                        button=button, clicks=int(count))

    def click(self, x, y) -> dict:
        return self._click_impl(x, y, "left", 1, "click")

    def double_click(self, x, y) -> dict:
        return self._click_impl(x, y, "left", 2, "double_click")

    def right_click(self, x, y) -> dict:
        return self._click_impl(x, y, "right", 1, "right_click")

    def scroll(self, amount=1, direction="down", x=None, y=None) -> dict:
        amount = max(1, min(100, int(amount)))
        direction = str(direction or "down").lower()
        if direction not in ("up", "down", "left", "right"):
            return {"ok": False, "code": "bad_args",
                    "message": f"scroll direction 非法：{direction!r}",
                    "cursor": self.cursor(), "moved": False}
        if x is not None and y is not None:
            self._goto(x, y)
        self._record({"type": "scroll", "amount": amount, "direction": direction,
                      "x": None if x is None else int(x),
                      "y": None if y is None else int(y)})
        if x is not None and y is not None:
            err = self._verify(x, y)
            if err:
                return err
        return self._ok(moved=False, direction=direction, amount=amount,
                        target=({"x": int(x), "y": int(y)} if x is not None else None))

    def drag(self, x1, y1, x2, y2, duration_ms=300, pre_drop=None, cancel_check=None) -> dict:
        # pre_drop 仅真实后端使用（松手前落点复核）；FakeInput 不注入真实事件，忽略。
        x1, y1, x2, y2 = int(x1), int(y1), int(x2), int(y2)
        if cancel_check is not None:
            try:
                if cancel_check():
                    return {"ok": False, "code": "user_paused",
                            "message": "检测到用户输入：拖拽已安全取消（fake）。",
                            "cursor": self.cursor(), "moved": False,
                            "detail": {"reason": "took_over", "cancelled": True}}
            except Exception:
                pass
        before = self.cursor()
        self._goto(x2, y2)
        self._record({"type": "drag", "from": {"x": x1, "y": y1},
                      "to": {"x": x2, "y": y2}, "duration_ms": int(duration_ms)})
        err = self._verify(x2, y2)
        if err:
            return err
        after = self.cursor()
        return self._ok(moved=(before != after), target={"x": x2, "y": y2},
                        from_={"x": x1, "y": y1}, duration_ms=int(duration_ms))

    def key(self, combo) -> dict:
        try:
            parsed = parse_key(combo)
        except ValueError as exc:
            return {"ok": False, "code": "bad_args", "message": str(exc),
                    "cursor": self.cursor(), "moved": False}
        # 与真实后端同一道闸（保持测试与线上行为一致）。
        blocked = _guard_combo_error(combo)
        if blocked:
            return {"ok": False, "code": "guard_blocked",
                    "message": blocked.get("message") or "热键被护栏拦截。",
                    "detail": blocked.get("detail") or {},
                    "cursor": self.cursor(), "moved": False}
        self._record({"type": "key", "combo": parsed["combo"],
                      "key": parsed["key"], "modifiers": list(parsed["modifiers"])})
        return self._ok(moved=False, combo=parsed["combo"],
                        key=parsed["key"], modifiers=parsed["modifiers"])

    def type_text(self, text, submit=False, replace=False,
                  pace=None, cps=None, paste=False, keep_foreground=None,
                  cancel_check=None) -> dict:
        if not isinstance(text, str):
            return {"ok": False, "code": "bad_args", "message": "type.text 必须是字符串",
                    "cursor": self.cursor(), "moved": False}
        if not text and not submit:
            return {"ok": False, "code": "bad_args", "message": "type.text 不能为空",
                    "cursor": self.cursor(), "moved": False}
        if cancel_check is not None:
            try:
                if cancel_check():
                    return {"ok": False, "code": "user_paused",
                            "message": "检测到用户输入：打字已中止（fake，未输入）。",
                            "cursor": self.cursor(), "moved": False,
                            "detail": {"reason": "took_over", "cancelled": True}}
            except Exception:
                pass
        try:
            profile = typeplan.get_profile(pace or default_type_pace())
            cps_value = _as_cps(cps)
        except ValueError as exc:
            return {"ok": False, "code": "bad_args", "message": str(exc),
                    "cursor": self.cursor(), "moved": False}
        method = "clipboard" if paste else "unicode"
        if replace:
            res = self.key("ctrl+a")
            if not res.get("ok"):
                return res
        chunks = 0
        planned_ms = 0
        if text and not paste:
            plan = typeplan.build_plan(text, profile, target_cps=cps_value)
            chunks = plan.chunks
            planned_ms = plan.total_ms
        elif text and paste:
            chunks = 1
            planned_ms = int(CLIPBOARD_PASTE_SETTLE * 1000)
        self._record({"type": "type", "text": text, "method": method,
                      "pace": "paste" if paste else profile.id,
                      "chunks": chunks, "planned_ms": planned_ms,
                      "submit": bool(submit), "replace": bool(replace)})
        if submit:
            res = self.key("enter")
            if not res.get("ok"):
                return res
        actual_cps = (len(text) / (planned_ms / 1000.0)) if text and planned_ms > 0 else 0.0
        # 空文本 + submit 时也记录（表示只敲回车）
        return self._ok(moved=False, method=method,
                        pace="paste" if paste else profile.id,
                        chars=len(text), chunks=chunks,
                        planned_ms=planned_ms, elapsed_ms=planned_ms,
                        cps=round(actual_cps, 1),
                        submit=bool(submit), replace=bool(replace))

    def is_blocked_combo(self, combo) -> bool:
        try:
            import guard as _guard
            return _guard.check_key_default(combo) is not None
        except Exception:
            return False

    def close(self) -> None:
        return None


# ---------------------------------------------------------------------------
# 工厂
# ---------------------------------------------------------------------------

def create_backend(fake=None):
    """构造输入后端。fake=None 时看 CU_LENS_FAKE_INPUT 环境变量。"""
    if fake is None:
        fake = use_fake_input()
    if fake:
        return FakeInput()
    return InputBackend()


# server.py / 其它模块可能用到的别名
make_backend = create_backend
get_backend = create_backend
create_input_backend = create_backend


def backend_info() -> dict:
    """hello 里 input 字段用的探测信息（不注入任何事件）。"""
    if use_fake_input():
        return {"available": True, "note": "CU_LENS_FAKE_INPUT=1，使用记录型假后端"}
    cur = None
    try:
        cur = InputBackend(verify_cursor=False).cursor()
    except Exception:
        cur = None
    available = _USER32 is not None and cur is not None and cur.get("x") is not None
    note = ""
    if not available:
        note = "GetCursorPos 不可读，输入后端可能不可用"
    return {"available": bool(available), "note": note, "cursor": cur}


__all__ = [
    "InputBackend", "FakeInput", "create_backend", "make_backend", "get_backend",
    "create_input_backend", "backend_info", "parse_key", "needs_clipboard",
    "use_fake_input", "dpi_aware", "FAKE_ENV", "CURSOR_TOLERANCE_PX",
    "clipboard_get_text", "clipboard_set_text", "clipboard_clear",
    "clipboard_formats", "clipboard_has_non_text",
]
