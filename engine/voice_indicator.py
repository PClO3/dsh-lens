"""dsh-lens · 语音输入状态小浮窗（v1.12.0）

由 engine/hotkey_helper.py 在独立 UI 线程里呈现，给 Ctrl+Alt+Z 语音插话一个「一眼可见」的
反馈：录音中（本地计时 mm:ss）、识别中…、已发送、识别失败、已冻结/取消等；终态过几秒自动
隐藏。状态与文案由 lib/hotkeys.js 的真实状态机经 stdin 命令驱动（{"cmd":"indicator", ...}），
本模块只负责校验/排版/计时/过期自动隐藏。

窗口特性：
  - WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE
    —— 无边框置顶、鼠标穿透（另在 WM_NCHITTEST 返回 HTTRANSPARENT）、不抢焦点、不进任务栏；
  - Pillow 画圆角胶囊（色点/图标 + 主文案 + 可选副文案），预乘 BGRA 提交 UpdateLayeredWindow；
  - SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) + layered 窗口不被不带 CAPTUREBLT 的
    GDI 抓屏截到 → 不污染 lens_screenshot（与 overlay.py 同一套做法）。

零新增第三方依赖：只用标准库 + 运行时自带的 Pillow（没有 Pillow 时渲染函数返回 None，
窗口保持隐藏，不影响热键/录音）。纯逻辑（spec 校验、位置计算、计时状态机、文案）可脱离
窗口单测。
"""
from __future__ import annotations

import ctypes
import os
import sys
import threading
import time

try:  # Pillow 是 DSH 运行时自带的；缺失时纯逻辑仍可导入/测试
    from PIL import Image, ImageDraw, ImageFont

    _PIL_AVAILABLE = True
except Exception:  # pragma: no cover
    Image = ImageDraw = ImageFont = None
    _PIL_AVAILABLE = False

# ---------------------------------------------------------------------------
# 常量 / 纯逻辑
# ---------------------------------------------------------------------------

KINDS = ("recording", "transcribing", "success", "error", "frozen", "info")
POSITIONS = (
    "top-center", "top-left", "top-right",
    "bottom-center", "bottom-left", "bottom-right",
)
DEFAULT_POSITION = "top-center"
MIN_TTL_MS = 200
MAX_TTL_MS = 30_000
MAX_TEXT_LEN = 80
MAX_HINT_LEN = 120

# 颜色（RGBA）：背景深灰胶囊 + 各类图标主色
BG_COLOR = (24, 26, 31, 244)
BORDER_COLOR = (255, 255, 255, 30)
MAIN_COLOR = (255, 255, 255, 255)
HINT_COLOR = (201, 206, 214, 255)
KIND_ACCENTS = {
    "recording": (229, 72, 77, 255),      # 红点
    "transcribing": (86, 156, 255, 255),  # 蓝
    "success": (48, 164, 108, 255),       # 绿
    "error": (229, 72, 77, 255),          # 红
    "frozen": (245, 165, 36, 255),        # 琥珀
    "info": (150, 160, 175, 255),         # 灰
}

# 排版（像素；进程已设 DPI 感知，坐标是物理像素）
PAD_X = 18
ICON_W = 18
ICON_GAP = 8
HEIGHT_ONE = 44       # 只有主文案
HEIGHT_TWO = 64       # 主文案 + 副文案
MAIN_FONT_SIZE = 17
HINT_FONT_SIZE = 12
MAX_PILL_WIDTH = 720
MIN_PILL_WIDTH = 128
MARGIN = 24
MAIN_CY_TWO = 25
HINT_CY_TWO = 46


def normalize_kind(value):
    v = value.strip().lower() if isinstance(value, str) else ""
    return v if v in KINDS else None


def normalize_position(value, fallback=DEFAULT_POSITION):
    v = value.strip().lower() if isinstance(value, str) else ""
    if v in POSITIONS:
        return v
    raw = fallback.strip().lower() if isinstance(fallback, str) else ""
    return raw if raw in POSITIONS else DEFAULT_POSITION


def clean_text(value, max_len):
    """折叠空白/换行成单行；超长截断并加省略号。非字符串返回空串。"""
    if not isinstance(value, str):
        return ""
    text = " ".join(value.replace("\r", " ").replace("\n", " ").split())
    if len(text) > max_len:
        text = text[: max(0, max_len - 1)] + "…"
    return text


def normalize_spec(item, default_position=DEFAULT_POSITION):
    """把外来的显示描述规范化成确定值；没有文案返回 None。

    字段：
      kind      recording / transcribing / success / error / frozen / info（缺省/未知 → info）
      text      主文案（必填，1..80 字）
      hint      副文案（可选，0..120 字）
      timer     为 True 且 kind=recording 时，由窗口本地追加 mm:ss 计时
      ttl_ms    自动隐藏毫秒数（0 = 一直显示到下一次状态；夹到 200..30000）
      position  显示位置（见 POSITIONS；缺省用 default_position）
    """
    if not isinstance(item, dict):
        return None
    kind = normalize_kind(item.get("kind")) or "info"
    text = clean_text(item.get("text"), MAX_TEXT_LEN)
    if not text:
        return None
    hint = clean_text(item.get("hint"), MAX_HINT_LEN)
    timer = bool(item.get("timer")) and kind == "recording"
    raw_ttl = item.get("ttl_ms", item.get("ttlMs", 0))
    try:
        ttl = int(raw_ttl)
    except Exception:
        ttl = 0
    if ttl > 0:
        ttl = max(MIN_TTL_MS, min(MAX_TTL_MS, ttl))
    else:
        ttl = 0
    position = normalize_position(item.get("position"), default_position)
    return {"kind": kind, "text": text, "hint": hint, "timer": timer, "ttl_ms": ttl, "position": position}


def parse_indicator_command(item, default_position=DEFAULT_POSITION):
    """解析 stdin 命令里的 indicator 项。

    返回 {"action": "hide"} / {"action": "show", "spec": {...}}；不合法返回 None（忽略）。
    """
    if not isinstance(item, dict):
        return None
    if item.get("hide") is True:
        return {"action": "hide"}
    spec = normalize_spec(item, default_position)
    if spec is None:
        return None
    return {"action": "show", "spec": spec}


def format_elapsed(seconds):
    """秒 → 'm:ss'（上限 99:59，避免异常值撑破排版）。"""
    try:
        total = int(float(seconds))
    except Exception:
        total = 0
    total = max(0, min(99 * 60 + 59, total))
    return f"{total // 60}:{total % 60:02d}"


def display_lines(spec, elapsed_seconds=0.0):
    """返回 (主文案, 副文案)。timer 的 recording 追加本地计时。"""
    if not isinstance(spec, dict):
        return "", ""
    text = str(spec.get("text") or "")
    if spec.get("timer"):
        text = f"{text} {format_elapsed(elapsed_seconds)}"
    return text, str(spec.get("hint") or "")


def compute_position(position, work_area, win_w, win_h, margin=MARGIN):
    """按位置把窗口放进工作区（主屏工作区，排除任务栏）；超出时夹回工作区。"""
    wx, wy, ww, wh = [int(v) for v in work_area]
    w = int(win_w)
    h = int(win_h)
    pos = normalize_position(position)
    if pos in ("top-left", "bottom-left"):
        x = wx + margin
    elif pos in ("top-right", "bottom-right"):
        x = wx + ww - w - margin
    else:
        x = wx + max(0, (ww - w) // 2)
    if pos.startswith("bottom"):
        y = wy + wh - h - margin
    else:
        y = wy + margin
    max_x = wx + ww - w
    max_y = wy + wh - h
    x = min(max(x, wx), max(wx, max_x))
    y = min(max(y, wy), max(wy, max_y))
    return int(x), int(y)


class IndicatorState:
    """显示的纯状态机：当前 spec、开始时间、过期时间、计时秒变化。

    窗口线程只调 poll()/display()；show()/hide() 可在任意线程调用（外面加锁）。
    """

    def __init__(self, default_position=DEFAULT_POSITION):
        self.default_position = normalize_position(default_position)
        self.spec = None
        self.shown_at = 0.0
        self.expires_at = None
        self._last_second = None

    @property
    def visible(self):
        return self.spec is not None

    def show(self, spec, now=None, default_position=None):
        norm = normalize_spec(spec, default_position or self.default_position)
        if norm is None:
            return None
        now = time.monotonic() if now is None else float(now)
        self.spec = norm
        self.shown_at = now
        self.expires_at = (now + norm["ttl_ms"] / 1000.0) if norm["ttl_ms"] > 0 else None
        self._last_second = 0
        return norm

    def hide(self):
        self.spec = None
        self.expires_at = None
        self._last_second = None

    def elapsed(self, now=None):
        if self.spec is None:
            return 0.0
        now = time.monotonic() if now is None else float(now)
        return max(0.0, now - self.shown_at)

    def expired(self, now=None):
        if self.spec is None or self.expires_at is None:
            return False
        now = time.monotonic() if now is None else float(now)
        return now >= self.expires_at

    def display(self, now=None):
        """返回 (主文案, 副文案, 已录秒数)；没有内容返回 None。"""
        if self.spec is None:
            return None
        elapsed = self.elapsed(now)
        text, hint = display_lines(self.spec, elapsed)
        return text, hint, elapsed

    def consume_timer_change(self, now=None):
        """进度秒数变了返回 True（并记住新秒数），否则 False；非计时状态恒 False。"""
        if self.spec is None or not self.spec.get("timer"):
            return False
        second = int(self.elapsed(now))
        if self._last_second is None:
            self._last_second = second
            return False
        if second != self._last_second:
            self._last_second = second
            return True
        return False

    def poll(self, now=None):
        """定时器节拍：过期 → 'hide'（并清状态）；计时秒变化 → 'render'；否则 'none'。"""
        if self.spec is None:
            return "none"
        now = time.monotonic() if now is None else float(now)
        if self.expired(now):
            self.hide()
            return "hide"
        if self.consume_timer_change(now):
            return "render"
        return "none"


# ---------------------------------------------------------------------------
# 渲染（Pillow → RGBA）
# ---------------------------------------------------------------------------

_FONT_CACHE = {}
_FONT_PATHS_BOLD = ("msyhbd.ttc", "msyh.ttc", "simhei.ttf", "arialbd.ttf", "arial.ttf")
_FONT_PATHS_REG = ("msyh.ttc", "simhei.ttf", "simsun.ttc", "arial.ttf")


def _font_paths(bold):
    root = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
    names = _FONT_PATHS_BOLD if bold else _FONT_PATHS_REG
    return [os.path.join(root, name) for name in names]


def _load_font(size, bold=False):
    key = (int(size), bool(bold))
    cached = _FONT_CACHE.get(key)
    if cached is not None:
        return cached
    if not _PIL_AVAILABLE:
        return None
    font = None
    for path in _font_paths(bold):
        try:
            font = ImageFont.truetype(path, int(size))
            break
        except Exception:
            continue
    if font is None:
        try:
            font = ImageFont.load_default()
        except Exception:
            font = None
    _FONT_CACHE[key] = font
    return font


def _text_len(draw, text, font):
    try:
        return float(draw.textlength(text, font=font))
    except Exception:
        return float(len(text) * 12)


def _fit_text(draw, text, font, max_w):
    """按像素宽度裁切文案，超出加省略号。"""
    if not text:
        return ""
    if max_w <= 0:
        return ""
    if _text_len(draw, text, font) <= max_w:
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if _text_len(draw, text[:mid] + "…", font) <= max_w:
            lo = mid
        else:
            hi = mid - 1
    return (text[:lo] + "…") if lo > 0 else "…"


def _draw_icon(draw, kind, cx, cy, accent):
    if kind == "success":
        draw.line([(cx - 5, cy + 0.5), (cx - 1.5, cy + 4), (cx + 5.5, cy - 4.5)], fill=accent, width=3, joint="curve")
    elif kind == "error":
        draw.line([(cx - 4.5, cy - 4.5), (cx + 4.5, cy + 4.5)], fill=accent, width=3)
        draw.line([(cx - 4.5, cy + 4.5), (cx + 4.5, cy - 4.5)], fill=accent, width=3)
    elif kind == "frozen":
        draw.rounded_rectangle([cx - 5, cy - 5, cx - 1.6, cy + 5], radius=1.5, fill=accent)
        draw.rounded_rectangle([cx + 1.6, cy - 5, cx + 5, cy + 5], radius=1.5, fill=accent)
    elif kind == "transcribing":
        draw.ellipse([cx - 5, cy - 5, cx + 5, cy + 5], outline=accent, width=2)
        draw.ellipse([cx - 1.8, cy - 1.8, cx + 1.8, cy + 1.8], fill=accent)
    else:  # recording / info
        draw.ellipse([cx - 5, cy - 5, cx + 5, cy + 5], fill=accent)


def render_indicator_image(spec, elapsed_seconds=0.0):
    """把规范化后的 spec 画成 RGBA 胶囊图；Pillow 不可用/无文案返回 None。"""
    if not _PIL_AVAILABLE:
        return None
    norm = normalize_spec(spec)
    if norm is None:
        return None
    text, hint = display_lines(norm, elapsed_seconds)
    main_font = _load_font(MAIN_FONT_SIZE, bold=True)
    hint_font = _load_font(HINT_FONT_SIZE, bold=False)
    if main_font is None:
        return None
    scratch_img = Image.new("RGBA", (4, 4), (0, 0, 0, 0))
    scratch = ImageDraw.Draw(scratch_img)
    text_x = PAD_X + ICON_W + ICON_GAP
    max_text_w = MAX_PILL_WIDTH - text_x - PAD_X
    main_text = _fit_text(scratch, text, main_font, max_text_w)
    hint_text = _fit_text(scratch, hint, hint_font, max_text_w) if hint else ""
    main_w = _text_len(scratch, main_text, main_font)
    hint_w = _text_len(scratch, hint_text, hint_font) if hint_text else 0.0
    width = int(round(text_x + max(main_w, hint_w) + PAD_X))
    width = max(MIN_PILL_WIDTH, min(MAX_PILL_WIDTH, width))
    height = HEIGHT_TWO if hint_text else HEIGHT_ONE
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    radius = height // 2
    try:
        draw.rounded_rectangle([(0, 0), (width - 1, height - 1)], radius=radius,
                               fill=BG_COLOR, outline=BORDER_COLOR, width=1)
    except Exception:
        draw.rounded_rectangle([(0, 0), (width - 1, height - 1)], radius=radius, fill=BG_COLOR)
    accent = KIND_ACCENTS.get(norm["kind"], KIND_ACCENTS["info"])
    icon_cx = PAD_X + ICON_W // 2
    main_cy = MAIN_CY_TWO if hint_text else height // 2
    try:
        _draw_icon(draw, norm["kind"], icon_cx, main_cy, accent)
    except Exception:
        pass
    try:
        draw.text((text_x, main_cy), main_text, font=main_font, fill=MAIN_COLOR, anchor="lm")
        if hint_text:
            draw.text((text_x, HINT_CY_TWO), hint_text, font=hint_font, fill=HINT_COLOR, anchor="lm")
    except Exception:
        # 位图默认字体可能不支持 anchor="lm"：退回左上角
        try:
            draw.text((text_x, max(2, main_cy - MAIN_FONT_SIZE // 2)), main_text, font=main_font, fill=MAIN_COLOR)
            if hint_text:
                draw.text((text_x, HINT_CY_TWO - HINT_FONT_SIZE // 2), hint_text, font=hint_font, fill=HINT_COLOR)
        except Exception:
            pass
    return image


def render_to_bgra(spec, elapsed_seconds=0.0):
    """渲染并转成 UpdateLayeredWindow 需要的预乘 BGRA（测试/窗口共用）；失败返回 None。"""
    image = render_indicator_image(spec, elapsed_seconds)
    if image is None:
        return None
    return image.size, _premultiplied_bgra(image)


def _premultiplied_bgra(image):
    """RGBA → 预乘 BGRA 字节（纯 Python 逐像素，胶囊图只有 100~700×64 像素，耗时 <1ms）。

    刻意不 import numpy：helper 子进程里首次 import numpy 可能要数秒（冷启动/扫描），
    会拖慢第一次按键提示。
    """
    rgba = image.convert("RGBA")
    w, h = rgba.size
    src = rgba.tobytes()
    out = bytearray(w * h * 4)
    for i in range(w * h):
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

_WINLIB_CACHE = {}


def _winlibs():
    if not _WINLIB_CACHE:
        if sys.platform != "win32":
            raise RuntimeError("voice indicator window 只支持 Windows")
        _WINLIB_CACHE["u"] = ctypes.WinDLL("user32", use_last_error=True)
        _WINLIB_CACHE["g"] = ctypes.WinDLL("gdi32", use_last_error=True)
    return _WINLIB_CACHE["u"], _WINLIB_CACHE["g"]


def ensure_dpi_aware():
    """进程级 DPI 感知（幂等）：让坐标/字号按物理像素计算，高 DPI 下位置不偏。"""
    if sys.platform != "win32":
        return False
    try:
        shcore = ctypes.WinDLL("shcore", use_last_error=True)
        shcore.SetProcessDpiAwareness.argtypes = [ctypes.c_int]
        shcore.SetProcessDpiAwareness.restype = ctypes.c_long
        if int(shcore.SetProcessDpiAwareness(2)) == 0:
            return True
    except Exception:
        pass
    try:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.SetProcessDPIAware.restype = ctypes.c_bool
        return bool(user32.SetProcessDPIAware())
    except Exception:
        return False


def _make_bmi(w, h):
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
    class BLENDFUNCTION(ctypes.Structure):
        _fields_ = [
            ("BlendOp", ctypes.c_ubyte), ("BlendFlags", ctypes.c_ubyte),
            ("SourceConstantAlpha", ctypes.c_ubyte), ("AlphaFormat", ctypes.c_ubyte),
        ]

    b = BLENDFUNCTION()
    b.BlendOp = 0
    b.BlendFlags = 0
    b.SourceConstantAlpha = 255
    b.AlphaFormat = 1  # AC_SRC_ALPHA
    return b


class IndicatorWindow:
    """独立 UI 线程承载的置顶小浮窗。线程安全：show()/hide() 任意线程可调。"""

    CLASS_NAME = "DshCuLensVoiceIndicatorWnd"
    WM_APP_RENDER = 0x8000 + 21
    WM_APP_QUIT = 0x8000 + 22
    WM_TIMER = 0x0113
    TIMER_ID = 1
    TICK_MS = 150

    def __init__(self, position=DEFAULT_POSITION):
        self.default_position = normalize_position(position)
        self.state = IndicatorState(self.default_position)
        self.available = False
        self.error = None
        self.hwnd = None
        self._thread = None
        self._thread_id = None
        self._ready = threading.Event()
        self._lock = threading.Lock()
        self._visible = False
        self._timer_on = False
        self._dib = None
        self._dib_old = None
        self._dib_bits = None
        self._dib_size = (0, 0)
        self._screen_dc = None
        self._mem_dc = None
        self._wndproc = None
        self._started_at = None

    # ------------------------------------------------------------ 公共 API
    def start(self):
        if sys.platform != "win32" or not _PIL_AVAILABLE:
            self.error = "unsupported_platform" if sys.platform != "win32" else "pillow_unavailable"
            return False
        if self._thread is not None:
            return self.available
        self._ready.clear()
        self._thread = threading.Thread(target=self._run, name="lens-voice-indicator", daemon=True)
        self._thread.start()
        self._ready.wait(1.5)
        return self.available

    def stop(self):
        hwnd = self.hwnd
        if hwnd and sys.platform == "win32":
            try:
                user32, _gdi32 = _winlibs()
                user32.PostMessageW(hwnd, self.WM_APP_QUIT, 0, 0)
            except Exception:
                pass
        thread = self._thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            try:
                thread.join(timeout=1.0)
            except Exception:
                pass
        self._thread = None

    def handle_command(self, item):
        """处理 {"cmd":"indicator", ...} 命令；返回是否生效。"""
        parsed = parse_indicator_command(item, self.default_position)
        if parsed is None:
            return False
        if parsed["action"] == "hide":
            self.hide()
            return True
        return self.show(parsed["spec"]) is not None

    def show(self, spec):
        now = time.monotonic()
        with self._lock:
            norm = self.state.show(spec, now)
            if norm is None:
                return None
        self._post(self.WM_APP_RENDER)
        return norm

    def hide(self):
        with self._lock:
            self.state.hide()
        self._post(self.WM_APP_RENDER)

    def status(self):
        with self._lock:
            spec = dict(self.state.spec) if self.state.spec else None
        return {
            "available": bool(self.available),
            "error": self.error,
            "visible": bool(self._visible),
            "kind": spec.get("kind") if spec else None,
            "text": spec.get("text") if spec else None,
        }

    # ------------------------------------------------------------ 内部
    def _post(self, msg):
        hwnd = self.hwnd
        if not hwnd:
            return
        try:
            user32, _gdi32 = _winlibs()
            user32.PostMessageW(hwnd, msg, 0, 0)
        except Exception:
            pass

    def _run(self):
        user32 = gdi32 = None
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
            user32.DestroyWindow.argtypes = [wt.HWND]
            user32.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
            user32.PostMessageW.restype = wt.BOOL
            user32.PostQuitMessage.argtypes = [ctypes.c_int]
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
            user32.SetTimer.argtypes = [wt.HWND, ctypes.c_size_t, wt.UINT, ctypes.c_void_p]
            user32.SetTimer.restype = ctypes.c_size_t
            user32.KillTimer.argtypes = [wt.HWND, ctypes.c_size_t]
            user32.KillTimer.restype = wt.BOOL
            user32.GetDC.argtypes = [wt.HWND]
            user32.GetDC.restype = wt.HDC
            user32.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
            user32.ReleaseDC.restype = ctypes.c_int
            user32.LoadCursorW.argtypes = [wt.HINSTANCE, wt.LPCWSTR]
            user32.LoadCursorW.restype = wt.HANDLE
            user32.SystemParametersInfoW.argtypes = [wt.UINT, wt.UINT, ctypes.c_void_p, wt.UINT]
            user32.SystemParametersInfoW.restype = wt.BOOL
            user32.GetSystemMetrics.argtypes = [ctypes.c_int]
            user32.GetSystemMetrics.restype = ctypes.c_int
            user32.UpdateLayeredWindow.argtypes = [
                wt.HWND, wt.HDC, ctypes.c_void_p, ctypes.c_void_p,
                wt.HDC, ctypes.c_void_p, wt.COLORREF, ctypes.c_void_p, wt.DWORD,
            ]
            user32.UpdateLayeredWindow.restype = wt.BOOL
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
            kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
            kernel32.GetModuleHandleW.restype = wt.HMODULE
            kernel32.GetCurrentThreadId.restype = wt.DWORD

            class RECT(ctypes.Structure):
                _fields_ = [("left", wt.LONG), ("top", wt.LONG), ("right", wt.LONG), ("bottom", wt.LONG)]

            topmost = ctypes.c_void_p(-1 & ((1 << (8 * ctypes.sizeof(ctypes.c_void_p))) - 1))
            hmod = kernel32.GetModuleHandleW(None)
            hinst = wt.HINSTANCE(hmod) if hmod else None

            holder = self

            def wnd_proc(hwnd, msg, wparam, lparam):
                try:
                    if msg == holder.WM_APP_RENDER:
                        holder._sync(hwnd, timer_tick=False)
                        return 0
                    if msg == holder.WM_TIMER:
                        holder._sync(hwnd, timer_tick=True)
                        return 0
                    if msg == holder.WM_APP_QUIT:
                        user32.PostQuitMessage(0)
                        return 0
                    if msg == 0x0084:  # WM_NCHITTEST：鼠标穿透
                        return -1  # HTTRANSPARENT
                    if msg == 0x0021:  # WM_MOUSEACTIVATE：不抢焦点
                        return 3  # MA_NOACTIVATE
                    if msg == 0x0020:  # WM_SETCURSOR
                        return 1
                    if msg == 0x0014:  # WM_ERASEBKGND
                        return 1
                    if msg == 0x0002:  # WM_DESTROY
                        return 0
                except Exception as exc:  # pragma: no cover
                    holder.error = f"wnd_proc: {exc}"
                return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

            self._wndproc = WNDPROC(wnd_proc)
            wc = WNDCLASSEXW()
            wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
            wc.style = 0
            wc.lpfnWndProc = self._wndproc
            wc.hInstance = hinst
            wc.hCursor = user32.LoadCursorW(None, wt.LPCWSTR(32512))  # IDC_ARROW
            wc.lpszClassName = self.CLASS_NAME
            user32.RegisterClassExW(ctypes.byref(wc))

            WS_POPUP = 0x80000000
            EX_STYLE = 0x00080000 | 0x00000020 | 0x00000080 | 0x00000008 | 0x08000000
            # LAYERED | TRANSPARENT | TOOLWINDOW | TOPMOST | NOACTIVATE
            hwnd = user32.CreateWindowExW(
                EX_STYLE, self.CLASS_NAME, "dsh-lens-voice-indicator", WS_POPUP,
                0, 0, 10, 10, None, None, hinst, None,
            )
            if not hwnd:
                self.error = f"CreateWindowExW 失败 err={ctypes.get_last_error()}"
                self._ready.set()
                return
            self.hwnd = hwnd
            try:
                user32.SetWindowDisplayAffinity(hwnd, 0x00000011)  # WDA_EXCLUDEFROMCAPTURE
            except Exception:
                pass
            self._screen_dc = user32.GetDC(None)
            self._mem_dc = gdi32.CreateCompatibleDC(self._screen_dc)
            self.available = True
            msg = wt.MSG()
            user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)
            self._thread_id = int(kernel32.GetCurrentThreadId())
            # 若 show() 在窗口就绪前已被调用，这里补一次渲染
            self._sync(hwnd, timer_tick=False)
            self._ready.set()
            while True:
                ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if ret <= 0:
                    break
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        except Exception as exc:  # pragma: no cover
            self.error = str(exc)
            self._ready.set()
        finally:
            self.available = False
            hwnd = self.hwnd
            try:
                if hwnd and user32 is not None:
                    user32.KillTimer(hwnd, self.TIMER_ID)
                    user32.DestroyWindow(hwnd)
                if gdi32 is not None and self._dib:
                    try:
                        if self._dib_old:
                            gdi32.SelectObject(self._mem_dc, self._dib_old)
                    except Exception:
                        pass
                    gdi32.DeleteObject(self._dib)
                if gdi32 is not None and self._mem_dc:
                    gdi32.DeleteDC(self._mem_dc)
                if user32 is not None and self._screen_dc:
                    user32.ReleaseDC(None, self._screen_dc)
            except Exception:
                pass
            self.hwnd = None
            self._dib = None
            self._dib_old = None
            self._dib_bits = None
            self._dib_size = (0, 0)
            self._visible = False
            self._timer_on = False
            self._ready.set()

    def _work_area(self, user32):
        import ctypes.wintypes as wt

        rect = wt.RECT()
        try:
            if user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rect), 0) and \
                    rect.right > rect.left and rect.bottom > rect.top:
                return (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top)
        except Exception:
            pass
        return (0, 0, user32.GetSystemMetrics(0) or 1920, user32.GetSystemMetrics(1) or 1080)

    def _sync(self, hwnd, timer_tick=False):
        now = time.monotonic()
        with self._lock:
            if not self.state.visible:
                view = None
            elif self.state.expired(now):
                self.state.hide()
                view = None
            elif timer_tick and not self.state.consume_timer_change(now):
                return
            else:
                text, hint, elapsed = self.state.display(now)
                view = {"spec": dict(self.state.spec), "text": text, "hint": hint, "elapsed": elapsed}
        if view is None:
            self._hide_window(hwnd)
            return
        self._present(hwnd, view)

    def _hide_window(self, hwnd):
        try:
            user32, _gdi32 = _winlibs()
            if self._timer_on:
                user32.KillTimer(hwnd, self.TIMER_ID)
                self._timer_on = False
            if self._visible:
                user32.ShowWindow(hwnd, 0)
                self._visible = False
        except Exception as exc:
            self.error = f"hide: {exc}"

    def _present(self, hwnd, view):
        import ctypes.wintypes as wt

        try:
            user32, gdi32 = _winlibs()
            spec = view["spec"]
            image = render_indicator_image(spec, view["elapsed"])
            if image is None:
                self.error = "render_unavailable"
                self._hide_window(hwnd)
                return
            w, h = image.size
            bgra = _premultiplied_bgra(image)
            bmi = _make_bmi(w, h)
            bits = ctypes.c_void_p()
            if self._dib_size != (w, h) or not self._dib:
                if self._dib:
                    try:
                        if self._dib_old:
                            gdi32.SelectObject(self._mem_dc, self._dib_old)
                    except Exception:
                        pass
                    gdi32.DeleteObject(self._dib)
                    self._dib = None
                    self._dib_old = None
                hbmp = gdi32.CreateDIBSection(self._mem_dc, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
                if not hbmp:
                    raise RuntimeError("CreateDIBSection 失败")
                old = gdi32.SelectObject(self._mem_dc, hbmp)
                self._dib = hbmp
                self._dib_old = old
                self._dib_bits = bits
                self._dib_size = (w, h)
            ctypes.memmove(self._dib_bits, bgra, len(bgra))
            x, y = compute_position(spec.get("position") or self.default_position,
                                    self._work_area(user32), w, h)
            pt_dst = wt.POINT(int(x), int(y))
            sz = wt.SIZE(int(w), int(h))
            pt_src = wt.POINT(0, 0)
            blend = _make_blend()
            ok = user32.UpdateLayeredWindow(hwnd, self._screen_dc, ctypes.byref(pt_dst), ctypes.byref(sz),
                                            self._mem_dc, ctypes.byref(pt_src), 0, ctypes.byref(blend), 2)
            if not ok:
                raise RuntimeError(f"UpdateLayeredWindow 失败 err={ctypes.get_last_error()}")
            if not self._visible:
                topmost = ctypes.c_void_p(-1 & ((1 << (8 * ctypes.sizeof(ctypes.c_void_p))) - 1))
                user32.SetWindowPos(hwnd, topmost, int(x), int(y), int(w), int(h), 0x0010 | 0x0040)
                user32.ShowWindow(hwnd, 4)  # SW_SHOWNOACTIVATE
                self._visible = True
            if not self._timer_on:
                user32.SetTimer(hwnd, self.TIMER_ID, self.TICK_MS, None)
                self._timer_on = True
        except Exception as exc:  # pragma: no cover
            self.error = str(exc)
            self._hide_window(hwnd)
