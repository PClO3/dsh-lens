# -*- coding: utf-8 -*-
"""dsh-lens · 说话时临时静音其他应用（Windows WASAPI 会话静音）

为什么需要：
  语音输入录音走 winmm MCI waveaudio，不会触发 Windows 的「通信活动」闪避（ducking），
  所以说话时抖音 / 浏览器 / 音乐等应用还在照常出声，和说话声混在一起（听感也混）。
  这里在录音开始后枚举所有活动输出端点上的音频会话（每个应用一个 ISimpleAudioVolume），
  把「非本进程、正在发声、且用户没有静音」的会话逐个 SetMute(TRUE)；录音结束
  （正常停止 / 取消 / 急停 / 超时自动停止 / 进程退出）立即 SetMute(FALSE) 还原。

设计：
  * 只用 Python 标准库 + ctypes COM（与 engine/audio.py 同一套路），零第三方依赖；
  * 静音 / 还原都在独立线程里做，不阻塞热键消息循环与 MCI 录音；
  * 录音期间每 poll_interval 秒重扫一次，期间新开始发声的应用也会被静音；
  * 用户本来就静音的会话不动；本进程自己（提示音）不动；音量为 0 的会话不动；
  * 每静音一个会话就把其「会话实例 ID」写入 state_file（duck-state.json），还原后删除；
    若助手被强杀 / 崩溃，下次启动或下次录音开始前会按状态文件把残留的静音恢复，
    不会让其他应用一直哑着；
  * 纯逻辑（筛选 / 状态 / 恢复）通过 backend 注入，可在没有声卡的环境里单测。
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import threading
import time
from ctypes import POINTER, byref, c_float, c_int, c_uint16, c_uint32, c_ubyte, c_ulong, c_void_p, c_wchar_p

IS_WINDOWS = sys.platform == "win32"

#: 设置文件里的开关名（与 Node 侧 lib/settings.js 的 SETTINGS_DEFAULTS 一致）。
SETTINGS_KEY = "voiceMuteOthers"
SETTINGS_DEFAULT = True

#: 录音期间重扫间隔（秒）。
DEFAULT_POLL_INTERVAL = 0.25

#: 会话状态（IAudioSessionControl::GetState）。
SESSION_STATE_INACTIVE = 0
SESSION_STATE_ACTIVE = 1
SESSION_STATE_EXPIRED = 2

#: 音量低到这个程度视为「没在出声」，不折腾。
AUDIBLE_VOLUME_MIN = 0.001


class AudioDuckError(Exception):
    """音频会话静音 / 还原出错（COM 调用失败等）。"""


def read_voice_mute_others(settings_file, default=SETTINGS_DEFAULT):
    """从 Lens 设置文件读取「说话时静音其他应用」开关。

    文件不存在、坏 JSON、字段缺失或不是 bool 都回退到 default（默认 True，与 Node 默认一致）。
    """
    if not settings_file:
        return bool(default)
    try:
        with open(settings_file, "r", encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except Exception:
        return bool(default)
    if isinstance(data, dict) and isinstance(data.get(SETTINGS_KEY), bool):
        return bool(data[SETTINGS_KEY])
    return bool(default)


# ---------------------------------------------------------------------------
# COM / WASAPI 绑定（仅 Windows；导入本模块不需要 COM）
# ---------------------------------------------------------------------------

_HRESULT = ctypes.c_long
_WINFUNCTYPE = ctypes.WINFUNCTYPE
_PROTO_CACHE = {}


class _GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", c_uint32),
        ("Data2", c_uint16),
        ("Data3", c_uint16),
        ("Data4", c_ubyte * 8),
    ]


def _guid(text):
    parts = text.strip("{}").split("-")
    value = _GUID()
    value.Data1 = int(parts[0], 16)
    value.Data2 = int(parts[1], 16)
    value.Data3 = int(parts[2], 16)
    for index, byte in enumerate(bytes.fromhex(parts[3] + parts[4])):
        value.Data4[index] = byte
    return value


_CLSID_MMDeviceEnumerator = _guid("{BCDE0395-E52F-467C-8E3D-C4579291692E}")
_IID_IMMDeviceEnumerator = _guid("{A95664D2-9614-4F35-A746-DE8DB63617E6}")
_IID_IAudioSessionManager2 = _guid("{77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F}")
_IID_IAudioSessionControl2 = _guid("{BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D}")
_IID_ISimpleAudioVolume = _guid("{87CE5498-68D6-44E5-9215-6DA47EF883D8}")

_CLSCTX_ALL = 0x17
_E_RENDER = 0
_DEVICE_STATE_ACTIVE = 1
_RPC_E_CHANGED_MODE = -2147417850


def _vcall(obj, index, restype, *argtypes):
    """取 COM vtable 第 index 项并绑定 this。"""
    key = (index, restype, argtypes)
    proto = _PROTO_CACHE.get(key)
    if proto is None:
        proto = _WINFUNCTYPE(restype, c_void_p, *argtypes)
        _PROTO_CACHE[key] = proto
    vtbl = ctypes.cast(obj, POINTER(POINTER(c_void_p)))[0]
    return proto(vtbl[index])


def _release(obj):
    if obj:
        try:
            _vcall(obj, 2, c_ulong)(obj)
        except Exception:
            pass


def _hr_text(hr):
    return "0x%08X" % (hr & 0xFFFFFFFF)


class WasapiBackend:
    """真实 WASAPI 后端：枚举所有活动输出端点上的音频会话，按会话实例 ID 设置静音。

    每次调用都新建并释放 COM 枚举器（录音期间仅每 0.25s 一次，开销可忽略），
    因此可以被不同线程（录音线程、启动恢复线程）轮流调用，互不持有 COM 对象。
    """

    def __init__(self):
        if not IS_WINDOWS:
            raise AudioDuckError("仅支持 Windows")
        self._ole32 = ctypes.WinDLL("ole32", use_last_error=True)
        self._ole32.CoInitializeEx.argtypes = [c_void_p, c_uint32]
        self._ole32.CoInitializeEx.restype = _HRESULT
        self._ole32.CoCreateInstance.argtypes = [
            POINTER(_GUID), c_void_p, c_uint32, POINTER(_GUID), POINTER(c_void_p),
        ]
        self._ole32.CoCreateInstance.restype = _HRESULT
        self._ole32.CoTaskMemFree.argtypes = [c_void_p]
        self._ole32.CoTaskMemFree.restype = None
        self._local = threading.local()

    # -- COM 基础设施 -------------------------------------------------------

    def _com(self):
        if getattr(self._local, "ready", False):
            return
        hr = self._ole32.CoInitializeEx(None, 0)  # COINIT_MULTITHREADED
        if hr < 0 and hr != _RPC_E_CHANGED_MODE:
            raise AudioDuckError("CoInitializeEx 失败：" + _hr_text(hr))
        self._local.ready = True

    def _enumerator(self):
        pointer = c_void_p()
        hr = self._ole32.CoCreateInstance(
            byref(_CLSID_MMDeviceEnumerator), None, _CLSCTX_ALL,
            byref(_IID_IMMDeviceEnumerator), byref(pointer),
        )
        if hr < 0 or not pointer:
            raise AudioDuckError("CoCreateInstance(MMDeviceEnumerator) 失败：" + _hr_text(hr))
        return pointer

    def _free_com_string(self, pointer):
        try:
            self._ole32.CoTaskMemFree(ctypes.cast(pointer, c_void_p))
        except Exception:
            pass

    # -- 枚举 ---------------------------------------------------------------

    def _for_each_session(self, action):
        """对每个活动输出端点上的每个会话调用 action(ctl)。异常向上抛，COM 对象必释放。"""
        self._com()
        enumerator = self._enumerator()
        try:
            collection = c_void_p()
            hr = _vcall(enumerator, 3, _HRESULT, c_int, c_uint32, POINTER(c_void_p))(
                enumerator, _E_RENDER, _DEVICE_STATE_ACTIVE, byref(collection))
            if hr < 0 or not collection:
                raise AudioDuckError("EnumAudioEndpoints 失败：" + _hr_text(hr))
            try:
                count = c_int(0)
                hr = _vcall(collection, 3, _HRESULT, POINTER(c_int))(collection, byref(count))
                if hr < 0:
                    raise AudioDuckError("GetCount(端点) 失败：" + _hr_text(hr))
                for index in range(int(count.value)):
                    device = c_void_p()
                    hr = _vcall(collection, 4, _HRESULT, c_int, POINTER(c_void_p))(
                        collection, index, byref(device))
                    if hr < 0 or not device:
                        continue
                    try:
                        self._for_each_device_session(device, action)
                    finally:
                        _release(device)
            finally:
                _release(collection)
        finally:
            _release(enumerator)

    def _for_each_device_session(self, device, action):
        manager = c_void_p()
        hr = _vcall(device, 3, _HRESULT, POINTER(_GUID), c_uint32, c_void_p, POINTER(c_void_p))(
            device, byref(_IID_IAudioSessionManager2), _CLSCTX_ALL, None, byref(manager))
        if hr < 0 or not manager:
            return
        try:
            session_enum = c_void_p()
            hr = _vcall(manager, 5, _HRESULT, POINTER(c_void_p))(manager, byref(session_enum))
            if hr < 0 or not session_enum:
                return
            try:
                count = c_int(0)
                hr = _vcall(session_enum, 3, _HRESULT, POINTER(c_int))(session_enum, byref(count))
                if hr < 0:
                    return
                for index in range(int(count.value)):
                    control = c_void_p()
                    hr = _vcall(session_enum, 4, _HRESULT, c_int, POINTER(c_void_p))(
                        session_enum, index, byref(control))
                    if hr < 0 or not control:
                        continue
                    try:
                        action(control)
                    finally:
                        _release(control)
            finally:
                _release(session_enum)
        finally:
            _release(manager)

    def _read_session(self, control, with_volume=True):
        """读一个会话的 {key, pid, state, mute, volume}；拿不到实例 ID 返回 None。"""
        state = c_int(0)
        pid = wt.DWORD(0)
        key = None
        control2 = c_void_p()
        hr = _vcall(control, 0, _HRESULT, POINTER(_GUID), POINTER(c_void_p))(
            control, byref(_IID_IAudioSessionControl2), byref(control2))
        if hr >= 0 and control2:
            try:
                _vcall(control2, 3, _HRESULT, POINTER(c_int))(control2, byref(state))
                _vcall(control2, 14, _HRESULT, POINTER(wt.DWORD))(control2, byref(pid))
                text = c_wchar_p()
                hr_key = _vcall(control2, 13, _HRESULT, POINTER(c_wchar_p))(control2, byref(text))
                if hr_key >= 0 and text:
                    key = text.value or None
                    self._free_com_string(text)
            finally:
                _release(control2)
        else:
            hr_state = _vcall(control, 3, _HRESULT, POINTER(c_int))(control, byref(state))
            if hr_state < 0:
                return None
        if not key:
            return None
        info = {
            "key": key,
            "pid": int(pid.value),
            "state": int(state.value),
            "mute": False,
            "volume": 1.0,
        }
        if with_volume:
            volume_iface = c_void_p()
            hr_vol = _vcall(control, 0, _HRESULT, POINTER(_GUID), POINTER(c_void_p))(
                control, byref(_IID_ISimpleAudioVolume), byref(volume_iface))
            if hr_vol >= 0 and volume_iface:
                try:
                    value = c_float(1.0)
                    flagged = wt.BOOL(0)
                    if _vcall(volume_iface, 4, _HRESULT, POINTER(c_float))(volume_iface, byref(value)) >= 0:
                        info["volume"] = float(value.value)
                    if _vcall(volume_iface, 6, _HRESULT, POINTER(wt.BOOL))(volume_iface, byref(flagged)) >= 0:
                        info["mute"] = bool(flagged.value)
                finally:
                    _release(volume_iface)
        return info

    # -- 后端接口 -----------------------------------------------------------

    def list_sessions(self):
        """列出所有活动输出端点上的会话（含非 Active 会话，由上层按 state 过滤）。"""
        sessions = []

        def collect(control):
            info = self._read_session(control, with_volume=True)
            if info is not None:
                sessions.append(info)

        self._for_each_session(collect)
        return sessions

    def set_mute(self, key, muted):
        """把会话实例 ID == key 的会话设为静音 / 取消静音。

        返回 True=已设置；False=没找到该会话（已退出）；COM 调用失败抛 AudioDuckError。
        """
        target = str(key)
        found = [False]

        def apply(control):
            if found[0]:
                return
            info = self._read_session(control, with_volume=False)
            if not info or info["key"] != target:
                return
            volume_iface = c_void_p()
            hr = _vcall(control, 0, _HRESULT, POINTER(_GUID), POINTER(c_void_p))(
                control, byref(_IID_ISimpleAudioVolume), byref(volume_iface))
            if hr < 0 or not volume_iface:
                raise AudioDuckError("ISimpleAudioVolume 不可用：" + _hr_text(hr))
            try:
                hr = _vcall(volume_iface, 5, _HRESULT, wt.BOOL, c_void_p)(
                    volume_iface, wt.BOOL(1 if muted else 0), None)
                if hr < 0:
                    raise AudioDuckError("SetMute 失败：" + _hr_text(hr))
                found[0] = True
            finally:
                _release(volume_iface)

        self._for_each_session(apply)
        return found[0]


# ---------------------------------------------------------------------------
# 会话静音状态机（backend 可注入，便于单测）
# ---------------------------------------------------------------------------


class SessionDucker:
    """录音期间把其他应用的音频会话临时静音，结束时还原。"""

    def __init__(self, backend=None, state_file=None, poll_interval=DEFAULT_POLL_INTERVAL,
                 logger=None, own_pid=None, only_pids=None):
        self._backend = backend
        self._state_file = state_file or None
        try:
            interval = float(poll_interval)
        except (TypeError, ValueError):
            interval = DEFAULT_POLL_INTERVAL
        self._poll_interval = max(0.05, interval)
        self._log_fn = logger if callable(logger) else None
        self._own_pid = os.getpid() if own_pid is None else int(own_pid)
        self._only_pids = set(int(p) for p in only_pids) if only_pids else None

        self._backend_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._thread_lock = threading.Lock()
        self._active = False
        self._stop_event = None
        self._thread = None
        self._muted = {}  # key -> {"pid": pid}
        self._stats = {"passes": 0, "muted": 0, "restored": 0, "errors": 0}
        self._backend_error_logged = None

    # -- 对外接口 -----------------------------------------------------------

    def start(self):
        """开始监听并静音其他应用（立即返回；实际工作在后台线程）。"""
        with self._thread_lock:
            if self._thread is not None and self._thread.is_alive():
                return False
            stop_event = threading.Event()
            self._stop_event = stop_event
            self._active = True
            thread = threading.Thread(target=self._run, args=(stop_event,),
                                      name="lens-audio-duck", daemon=True)
            self._thread = thread
            thread.start()
        return True

    def stop(self, timeout=2.0):
        """停止并还原所有被静音的会话；返回是否在超时前结束。"""
        with self._thread_lock:
            thread = self._thread
            stop_event = self._stop_event
            self._active = False
        if stop_event is not None:
            stop_event.set()
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout)
        alive = bool(thread is not None and thread.is_alive())
        if not alive:
            with self._thread_lock:
                if self._thread is thread:
                    self._thread = None
                    self._stop_event = None
        return not alive

    @property
    def active(self):
        thread = self._thread
        return bool(thread is not None and thread.is_alive())

    def snapshot(self):
        with self._state_lock:
            muted = sorted(self._muted.keys())
            stats = dict(self._stats)
        return {"active": self.active, "muted": muted, "stats": stats}

    def recover_stale(self):
        """恢复上次助手异常退出时残留的静音会话（没有状态文件时什么都不做）。"""
        if not self._state_file or not os.path.exists(self._state_file):
            return 0
        thread = self._thread
        if thread is not None and thread.is_alive():
            return 0  # 录音线程自己会在 _run 开头恢复
        try:
            backend = self._get_backend()
        except Exception as error:
            self._fail("初始化 WASAPI 失败", error)
            return 0
        try:
            return self._recover_state(backend)
        except Exception as error:
            self._fail("恢复上次残留静音失败", error)
            return 0

    # -- 内部 ---------------------------------------------------------------

    def _log(self, message):
        if self._log_fn is not None:
            try:
                self._log_fn(message)
            except Exception:
                pass

    def _fail(self, what, error):
        with self._state_lock:
            self._stats["errors"] += 1
        message = "%s：%s" % (what, error)
        if message != self._backend_error_logged:
            self._backend_error_logged = message
            self._log(message)

    def _get_backend(self):
        if self._backend is None:
            self._backend = WasapiBackend()
        return self._backend

    def _call(self, name, *args):
        backend = self._get_backend()
        with self._backend_lock:
            return getattr(backend, name)(*args)

    def _run(self, stop_event):
        backend = None
        try:
            try:
                backend = self._get_backend()
            except Exception as error:
                self._fail("初始化 WASAPI 失败", error)
                return
            try:
                self._recover_state(backend)
            except Exception as error:
                self._fail("恢复上次残留静音失败", error)
            while not stop_event.is_set():
                try:
                    self._pass(backend)
                except Exception as error:
                    self._fail("静音其他应用失败", error)
                if stop_event.wait(self._poll_interval):
                    break
        finally:
            if backend is not None:
                try:
                    self._restore_all(backend)
                except Exception as error:
                    self._fail("还原其他应用声音失败", error)

    def _should_duck(self, session):
        if int(session.get("state", SESSION_STATE_INACTIVE)) != SESSION_STATE_ACTIVE:
            return False
        pid = int(session.get("pid") or 0)
        if pid == self._own_pid:
            return False
        if self._only_pids is not None and pid not in self._only_pids:
            return False
        if session.get("mute"):
            return False  # 用户本来就静音了，不动
        try:
            volume = float(session.get("volume", 1.0))
        except (TypeError, ValueError):
            volume = 1.0
        if volume <= AUDIBLE_VOLUME_MIN:
            return False
        return True

    def _pass(self, backend):
        with self._backend_lock:
            sessions = backend.list_sessions()
        now_keys = set()
        newly = 0
        for session in sessions or []:
            if not isinstance(session, dict):
                continue
            key = session.get("key")
            if not key:
                continue
            now_keys.add(key)
            with self._state_lock:
                already = key in self._muted
            if already or not self._should_duck(session):
                continue
            try:
                applied = self._call("set_mute", key, True)
            except Exception as error:
                self._fail("静音会话失败", error)
                continue
            if applied:
                with self._state_lock:
                    self._muted[key] = {"pid": int(session.get("pid") or 0)}
                    self._stats["muted"] += 1
                newly += 1
        # 已消失（过期）的会话不必再还原，从待还原表里移除
        removed = False
        with self._state_lock:
            for key in list(self._muted.keys()):
                if key not in now_keys:
                    self._muted.pop(key, None)
                    removed = True
            if newly or removed:
                self._write_state_locked()
            self._stats["passes"] += 1
        if newly:
            self._log("录音中：已临时静音 %d 个正在出声的其他应用会话（结束自动恢复）" % newly)

    def _restore_keys(self, keys):
        failed = []
        for key in keys:
            try:
                self._call("set_mute", key, False)
            except Exception as error:
                failed.append(key)
                self._fail("恢复会话声音失败", error)
        return failed

    def _restore_all(self, backend):
        with self._state_lock:
            keys = list(self._muted.keys())
        if not keys:
            with self._state_lock:
                self._write_state_locked()
            return
        failed = self._restore_keys(keys)
        restored = 0
        with self._state_lock:
            for key in keys:
                if key not in failed:
                    self._muted.pop(key, None)
                    self._stats["restored"] += 1
                    restored += 1
            self._write_state_locked()
        if restored:
            self._log("录音结束：已恢复其他应用声音（%d 个会话）" % restored)

    def _recover_state(self, backend):
        """恢复状态文件里记录的残留静音（上次异常退出）；失败的键保留待下次再试。"""
        with self._state_lock:
            keys = self._read_state_locked()
        if not keys:
            return 0
        failed = self._restore_keys(keys)
        restored = len(keys) - len(failed)
        with self._state_lock:
            for key in failed:
                self._muted.setdefault(key, {"pid": 0})
            self._write_state_locked()
        if restored:
            self._log("已恢复上次异常退出残留的静音会话（%d 个）" % restored)
        return restored

    # -- 状态文件（调用方须持有 _state_lock） --------------------------------

    def _read_state_locked(self):
        if not self._state_file:
            return []
        try:
            with open(self._state_file, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except Exception:
            return []
        keys = data.get("keys") if isinstance(data, dict) else None
        if not isinstance(keys, list):
            return []
        return [item for item in keys if isinstance(item, str) and item]

    def _write_state_locked(self):
        if not self._state_file:
            return
        keys = sorted(self._muted.keys())
        try:
            if not keys:
                try:
                    os.remove(self._state_file)
                except FileNotFoundError:
                    pass
                return
            parent = os.path.dirname(self._state_file)
            if parent:
                os.makedirs(parent, exist_ok=True)
            tmp = self._state_file + ".tmp"
            payload = {"pid": os.getpid(), "keys": keys,
                       "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S")}
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False)
            os.replace(tmp, self._state_file)
        except Exception:
            pass

