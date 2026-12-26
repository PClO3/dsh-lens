"""dsh-lens · 用户接管检测（takeover，v1.10.0 类 Skydive）。

目标：引擎在批量动作期间能分辨「真人键鼠输入」和「Agent 自己 SendInput 的注入」。
做法（Windows）：后台线程装 WH_MOUSE_LL / WH_KEYBOARD_LL 低级钩子；Agent 的
输入后端在每次 SendInput 的 INPUT 里写入特征戳 ``LENS_EXTRA_INFO``；钩子回调读
``dwExtraInfo``（或 GetMessageExtraInfo()）：
  * 特征戳 == LENS_EXTRA_INFO → Agent 自己的注入，忽略；
  * 其它任何输入（真人，或非本引擎的注入）→ 记作用户输入，seq++。

检测到用户输入后（只有显式启用时才生效：插件配置 takeover:true / CU_LENS_TAKEOVER=on）：
  * ``lens_act`` 立刻中止后续动作（进行中的拖拽/打字安全取消）；
  * 状态置为 took_over（暂停），后续动作返回 user_paused，等待恢复
    （Ctrl+Alt+X / lens_status action=resume）。

默认关闭（takeover:false）：不装低级键鼠钩子，用户动鼠标/键盘不会打断 Agent；
暂停状态（急停/屏上停止按钮的 pause/resume/is_paused）与是否启用监视无关，始终生效。

零第三方依赖；测试可注入 fake watcher 或直接 ``simulate_user_event``。
"""
from __future__ import annotations

import ctypes
import sys
import threading
import time

# SendInput 的 dwExtraInfo 特征戳（"LN" + 0x01）。
LENS_EXTRA_INFO = 0x4C4E5301

WH_KEYBOARD_LL = 13
WH_MOUSE_LL = 14
WM_QUIT = 0x0012

WM_KEYDOWN = 0x0100
WM_SYSKEYDOWN = 0x0104
WM_MOUSEMOVE = 0x0200
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_RBUTTONDOWN = 0x0204
WM_RBUTTONUP = 0x0205
WM_MBUTTONDOWN = 0x0207
WM_MBUTTONUP = 0x0208
WM_MOUSEWHEEL = 0x020A
WM_XBUTTONDOWN = 0x020B
WM_XBUTTONUP = 0x020C
WM_MOUSEHWHEEL = 0x020E


class TakeoverState:
    """接管/暂停状态（线程安全）。"""

    def __init__(self):
        self._lock = threading.RLock()
        self.paused = False
        self.kind = None
        self.reason = None
        self.at = None
        self.count = 0

    def take_over(self, reason="用户已接管", kind="took_over"):
        with self._lock:
            if not self.paused:
                self.paused = True
                self.kind = kind
                self.reason = str(reason)
                self.at = time.time()
            else:
                # 已暂停时保留更具体的原因（panic 优先）
                if kind == "panic" and self.kind != "panic":
                    self.kind = kind
                    self.reason = str(reason)
            self.count += 1
            return self.status()

    def resume(self):
        with self._lock:
            was = self.paused
            self.paused = False
            self.kind = None
            self.reason = None
            self.at = None
            return was

    def is_paused(self):
        with self._lock:
            return bool(self.paused)

    def status(self):
        with self._lock:
            return {
                "paused": bool(self.paused),
                "kind": self.kind,
                "reason": self.reason,
                "at": self.at,
                "count": self.count,
            }


class UserInputWatcher:
    """低级键鼠钩子，记录非本引擎注入的输入。"""

    def __init__(self, enabled=True, extra_info=LENS_EXTRA_INFO):
        self.enabled = bool(enabled) and sys.platform == "win32"
        self.extra_info = int(extra_info)
        self.available = False
        self.last_error = None
        self._lock = threading.Lock()
        self._seq = 0
        self._last = None  # {"kind","ts","at"}
        self._thread = None
        self._thread_id = None
        self._ready = threading.Event()
        self._stop = threading.Event()
        # 钩子回调引用必须持有，避免被 GC
        self._mouse_proc = None
        self._kb_proc = None
        self._mouse_hook = None
        self._kb_hook = None

    # ---------------------------------------------------------------- 读取
    @property
    def seq(self):
        with self._lock:
            return self._seq

    def snapshot(self):
        with self._lock:
            return {"seq": self._seq, "last": dict(self._last) if self._last else None,
                    "available": self.available, "enabled": self.enabled,
                    "error": self.last_error}

    def record(self, kind, detail=None):
        """登记一次外部输入（钩子回调与测试共用）。"""
        now = time.monotonic()
        with self._lock:
            self._seq += 1
            self._last = {"kind": str(kind), "ts": now, "at": time.time(),
                          "seq": self._seq}
            if detail:
                self._last["detail"] = detail

    def simulate_user_event(self, kind="mouse_move"):
        self.record(kind)
        return self.seq

    # ---------------------------------------------------------------- 生命周期
    def start(self):
        if not self.enabled or self._thread is not None:
            return self.available
        self._stop.clear()
        self._ready.clear()
        self._thread = threading.Thread(target=self._run, name="lens-input-hooks", daemon=True)
        self._thread.start()
        self._ready.wait(1.5)
        return self.available

    def stop(self, timeout=1.0):
        self._stop.set()
        tid = self._thread_id
        if tid and sys.platform == "win32":
            try:
                ctypes.windll.user32.PostThreadMessageW(tid, WM_QUIT, 0, 0)
            except Exception:
                pass
        thread = self._thread
        self._thread = None
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            try:
                thread.join(timeout=timeout)
            except Exception:
                pass

    # ---------------------------------------------------------------- 钩子线程
    def _run(self):
        try:
            import ctypes.wintypes as wt
            from ctypes import wintypes

            user32 = ctypes.WinDLL("user32", use_last_error=True)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

            ULONG_PTR = ctypes.c_size_t
            LRESULT = ctypes.c_ssize_t

            class POINT(ctypes.Structure):
                _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]

            class MSLLHOOKSTRUCT(ctypes.Structure):
                _fields_ = [
                    ("pt", POINT),
                    ("mouseData", wintypes.DWORD),
                    ("flags", wintypes.DWORD),
                    ("time", wintypes.DWORD),
                    ("dwExtraInfo", ULONG_PTR),
                ]

            class KBDLLHOOKSTRUCT(ctypes.Structure):
                _fields_ = [
                    ("vkCode", wintypes.DWORD),
                    ("scanCode", wintypes.DWORD),
                    ("flags", wintypes.DWORD),
                    ("time", wintypes.DWORD),
                    ("dwExtraInfo", ULONG_PTR),
                ]

            HOOKPROC = ctypes.WINFUNCTYPE(LRESULT, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM)
            user32.SetWindowsHookExW.argtypes = [ctypes.c_int, HOOKPROC, wintypes.HINSTANCE, wintypes.DWORD]
            user32.SetWindowsHookExW.restype = wintypes.HHOOK
            user32.CallNextHookEx.argtypes = [wintypes.HHOOK, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM]
            user32.CallNextHookEx.restype = LRESULT
            user32.UnhookWindowsHookEx.argtypes = [wintypes.HHOOK]
            user32.UnhookWindowsHookEx.restype = wintypes.BOOL
            user32.GetMessageExtraInfo.argtypes = []
            user32.GetMessageExtraInfo.restype = ULONG_PTR
            user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
            user32.GetMessageW.restype = ctypes.c_int
            user32.PeekMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT]
            user32.PeekMessageW.restype = wintypes.BOOL
            kernel32.GetCurrentThreadId.argtypes = []
            kernel32.GetCurrentThreadId.restype = wintypes.DWORD
            kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
            kernel32.GetModuleHandleW.restype = wintypes.HMODULE

            magic = self.extra_info
            mouse_events = {
                WM_MOUSEMOVE: "mouse_move",
                WM_LBUTTONDOWN: "mouse_click", WM_LBUTTONUP: "mouse_click",
                WM_RBUTTONDOWN: "mouse_click", WM_RBUTTONUP: "mouse_click",
                WM_MBUTTONDOWN: "mouse_click", WM_MBUTTONUP: "mouse_click",
                WM_XBUTTONDOWN: "mouse_click", WM_XBUTTONUP: "mouse_click",
                WM_MOUSEWHEEL: "mouse_wheel", WM_MOUSEHWHEEL: "mouse_wheel",
            }
            key_events = {WM_KEYDOWN: "key", WM_SYSKEYDOWN: "key"}

            def classify(extra):
                try:
                    extra_val = int(extra or 0)
                except Exception:
                    extra_val = 0
                return extra_val == magic

            def mouse_proc(n_code, w_param, l_param):
                try:
                    if n_code >= 0:
                        info = ctypes.cast(l_param, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                        kind = mouse_events.get(int(w_param))
                        if kind and not classify(info.dwExtraInfo):
                            self.record(kind)
                except Exception:
                    pass
                return user32.CallNextHookEx(None, n_code, w_param, l_param)

            def key_proc(n_code, w_param, l_param):
                try:
                    if n_code >= 0:
                        info = ctypes.cast(l_param, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                        kind = key_events.get(int(w_param))
                        if kind and not classify(info.dwExtraInfo):
                            self.record(kind, {"vk": int(info.vkCode)})
                except Exception:
                    pass
                return user32.CallNextHookEx(None, n_code, w_param, l_param)

            self._mouse_proc = HOOKPROC(mouse_proc)
            self._kb_proc = HOOKPROC(key_proc)
            # 确保消息队列存在
            msg = wintypes.MSG()
            user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)
            self._thread_id = int(kernel32.GetCurrentThreadId())
            hmod = kernel32.GetModuleHandleW(None)
            self._mouse_hook = user32.SetWindowsHookExW(WH_MOUSE_LL, self._mouse_proc, hmod, 0)
            self._kb_hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, self._kb_proc, hmod, 0)
            if not self._mouse_hook and not self._kb_hook:
                self.last_error = "SetWindowsHookEx 失败（err=%s）" % ctypes.get_last_error()
                self.available = False
                self._ready.set()
                return
            self.available = True
            self._ready.set()
            while not self._stop.is_set():
                ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if ret <= 0:
                    break
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        except Exception as exc:  # pragma: no cover - 非 Windows / 极端环境
            self.last_error = str(exc)
            self.available = False
            self._ready.set()
        finally:
            try:
                user32 = ctypes.windll.user32
                if getattr(self, "_mouse_hook", None):
                    user32.UnhookWindowsHookEx(self._mouse_hook)
                if getattr(self, "_kb_hook", None):
                    user32.UnhookWindowsHookEx(self._kb_hook)
            except Exception:
                pass
            self._mouse_hook = None
            self._kb_hook = None


class TakeoverController:
    """把 watcher 的输入事件与暂停状态机组合起来（actions.py / server.py 用）。"""

    def __init__(self, ctx=None, *, enabled=True, watcher=None, state=None):
        self.ctx = ctx
        self.state = state or TakeoverState()
        if watcher is not None:
            self.watcher = watcher
        else:
            use_hooks = bool(enabled) and _takeover_env_enabled()
            self.watcher = UserInputWatcher(enabled=use_hooks)
        self.enabled = bool(enabled)
        self._arm_seq = None

    def start(self):
        if self.enabled:
            return self.watcher.start()
        return False

    def stop(self):
        try:
            self.watcher.stop()
        except Exception:
            pass

    # --- 状态 -----------------------------------------------------------
    def is_paused(self):
        return self.state.is_paused()

    def resume(self):
        self.state.resume()
        # 恢复后从当前事件序号重新计起，避免恢复动作本身/恢复前的旧输入立刻再次触发接管
        self._arm_seq = self.watcher.seq
        return self.state.status()

    def pause(self, reason="用户已接管", kind="took_over"):
        return self.state.take_over(reason, kind)

    def note_user_activity(self, reason=None):
        self.state.take_over(reason or "检测到用户输入（鼠标/键盘）：用户已接管，等待恢复", "took_over")
        return self.state.status()

    # --- 查询 -----------------------------------------------------------
    def mark(self):
        return self.watcher.seq

    def baseline(self):
        """跨多次 lens_act 的接管基准：首次调用时才落基线，恢复后重置。

        这样用户在上一次工具调用之后（空闲/see/wait 期间）移动鼠标，下一次 act
        也能识别为接管；但引擎刚启动、尚未用过 lens 之前的旧输入不会误触发。
        """
        if self._arm_seq is None:
            self._arm_seq = self.watcher.seq
        return self._arm_seq

    def activity_since(self, seq):
        # 只有启用了真人输入检测（watcher）才看输入事件；暂停状态（急停/停止按钮）不受此限。
        return bool(self.enabled and self.watcher.seq > seq)

    def poll(self, seq):
        """自 seq 之后是否有用户输入；有则置为接管并返回 True。"""
        if self.enabled and self.watcher.seq > seq:
            self.note_user_activity()
            return True
        return False

    def cancel_check(self, seq):
        return lambda: self.state.is_paused() or (self.enabled and self.watcher.seq > seq)

    def status(self):
        snap = self.watcher.snapshot()
        out = self.state.status()
        out.update({
            "enabled": self.enabled,
            "hooks_available": bool(snap.get("available")),
            "user_events": int(snap.get("seq") or 0),
            "last_user_event": snap.get("last"),
            "watcher_error": snap.get("error"),
        })
        return out


def _takeover_env_enabled():
    """是否启用「真人键鼠输入即接管」。默认关闭（用户动鼠标/键盘不打断 Agent，
    只有显式急停/停止按钮才暂停）；需要时在插件配置里设 takeover: true
    （Node 会传 CU_LENS_TAKEOVER=on）。"""
    import os
    raw = os.environ.get("CU_LENS_TAKEOVER")
    if raw is None or str(raw).strip().lower() in ("", "0", "false", "off", "no", "disabled"):
        return False
    # 直接拉起 server.py 跑离线测试（fake 输入）时不装真实钩子
    try:
        import input as _input_mod
        if _input_mod.use_fake_input():
            return False
    except Exception:
        if str(os.environ.get("CU_LENS_FAKE_INPUT") or "").strip().lower() in ("1", "true", "yes", "on"):
            return False
    return True
