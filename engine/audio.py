"""cu-lens · 听系统声音（WASAPI 环回采集）+ 送 ASR。

为什么是环回而不是麦克风：模型要听的是「电脑正在放什么」（朋友的语音消息、视频、
会议里的人声），声卡渲染端点的 loopback 能直接拿到混音结果，且

* 不需要任何窗口、不需要焦点、不需要激活应用、不注入键鼠；
* 不占用麦克风，不会和你正在打的语音电话抢设备；
* 静音时也有数据（全 0），可以据此判断「有没有声音」。

采集为共享模式 loopback（``AUDCLNT_STREAMFLAGS_LOOPBACK``），按 20ms 轮询
``IAudioCaptureClient::GetBuffer``；每个包立刻下混成单声道，按 20 秒一批重采样到
16 kHz、量化成 16 位 PCM（长录音不会把源速率数据全留在内存），再交 ``asr.py`` 上传。

静音判定用 20ms 帧的 RMS dBFS（默认 -45 dB）。``wait_for_sound=True`` 时先等声音，
命中后保留 500ms 预录，再录到静音结束；到 ``seconds`` 上限强停。

长音频：DeepSeek ASR 单请求硬上限 120 秒、8 MiB，且不支持流式。本模块最多录
``MAX_SECONDS``（10 分钟），录完按「最安静的 100ms」把 PCM 切成 ≤116 秒的段，
逐段上传再把文本按顺序拼起来。切片只发生在本地，费用仍按实际音频时长计。
"""

from __future__ import annotations

import ctypes
import os
import struct
import sys
import time
from collections import deque
from ctypes import POINTER, byref, c_int, c_uint32, c_uint64, c_void_p, c_wchar_p
from pathlib import Path

import numpy as np

import asr as asr_mod
import reqcancel

# ---------------------------------------------------------------------------
# COM / WASAPI 绑定
# ---------------------------------------------------------------------------

_ole32 = ctypes.WinDLL("ole32") if sys.platform == "win32" else None

HRESULT = ctypes.c_long
WINFUNCTYPE = ctypes.WINFUNCTYPE


class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", c_uint32),
        ("Data2", ctypes.c_uint16),
        ("Data3", ctypes.c_uint16),
        ("Data4", ctypes.c_ubyte * 8),
    ]


def _guid(text: str) -> GUID:
    parts = text.strip("{}").split("-")
    value = GUID()
    value.Data1 = int(parts[0], 16)
    value.Data2 = int(parts[1], 16)
    value.Data3 = int(parts[2], 16)
    tail = bytes.fromhex(parts[3] + parts[4])
    for index, byte in enumerate(tail):
        value.Data4[index] = byte
    return value


CLSID_MMDeviceEnumerator = _guid("{BCDE0395-E52F-467C-8E3D-C4579291692E}")
IID_IMMDeviceEnumerator = _guid("{A95664D2-9614-4F35-A746-DE8DB63617E6}")
IID_IAudioClient = _guid("{1CB9AD4C-DBFA-4C32-B178-C2F568A703B2}")
IID_IAudioCaptureClient = _guid("{C8ADBD64-E71E-48A0-A4DE-185C395CD317}")

CLSCTX_ALL = 0x17
E_RENDER = 0
ROLE_CONSOLE = 0
AUDCLNT_SHAREMODE_SHARED = 0
AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000
AUDCLNT_BUFFERFLAGS_SILENT = 0x2
WAVE_FORMAT_PCM = 1
WAVE_FORMAT_IEEE_FLOAT = 3
WAVE_FORMAT_EXTENSIBLE = 0xFFFE
KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = _guid("{00000003-0000-0010-8000-00AA00389B71}")
KSDATAFORMAT_SUBTYPE_PCM = _guid("{00000001-0000-0010-8000-00AA00389B71}")
RPC_E_CHANGED_MODE = -2147417850


class WAVEFORMATEX(ctypes.Structure):
    _fields_ = [
        ("wFormatTag", ctypes.c_uint16),
        ("nChannels", ctypes.c_uint16),
        ("nSamplesPerSec", c_uint32),
        ("nAvgBytesPerSec", c_uint32),
        ("nBlockAlign", ctypes.c_uint16),
        ("wBitsPerSample", ctypes.c_uint16),
        ("cbSize", ctypes.c_uint16),
    ]


class WAVEFORMATEXTENSIBLE(ctypes.Structure):
    _fields_ = [
        ("Format", WAVEFORMATEX),
        ("wValidBitsPerSample", ctypes.c_uint16),
        ("dwChannelMask", c_uint32),
        ("SubFormat", GUID),
    ]


class PROPERTYKEY(ctypes.Structure):
    _fields_ = [("fmtid", GUID), ("pid", c_uint32)]


class PROPVARIANT(ctypes.Structure):
    _fields_ = [
        ("vt", ctypes.c_uint16),
        ("r1", ctypes.c_uint16),
        ("r2", ctypes.c_uint16),
        ("r3", ctypes.c_uint16),
        ("p1", c_void_p),
        ("p2", c_void_p),
    ]


PKEY_Device_FriendlyName = PROPERTYKEY(
    _guid("{A45C254E-DF1C-4EFD-8020-67D146A850E0}"), 14
)


def _vcall(obj, index, restype, *argtypes):
    """取 COM vtable 第 index 项并绑定 this（原型缓存，避免每次重建拖慢轮询）。"""
    key = (index, restype, argtypes)
    proto = _PROTO_CACHE.get(key)
    if proto is None:
        proto = WINFUNCTYPE(restype, c_void_p, *argtypes)
        _PROTO_CACHE[key] = proto
    vtbl = ctypes.cast(obj, POINTER(POINTER(c_void_p)))[0]
    return proto(vtbl[index])


def _release(obj) -> None:
    if obj:
        try:
            _vcall(obj, 2, ctypes.c_ulong)(obj)
        except Exception:
            pass


def _check(hr, what: str) -> None:
    if hr < 0:
        raise AudioError("audio_com_%08X" % (hr & 0xFFFFFFFF), "%s 失败：0x%08X" % (what, hr & 0xFFFFFFFF))


class AudioError(Exception):
    """采集/参数错误；``code`` 直接进错误信封。"""

    def __init__(self, code: str, message: str, detail=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail


_com_ready = False
_PROTO_CACHE: dict = {}


def _com_init() -> bool:
    """STA 初始化（幂等）。常驻进程里不 CoUninitialize——退一次会把后续调用打回 CO_E_NOTINITIALIZED。"""
    global _com_ready
    if _com_ready:
        return False
    hr = _ole32.CoInitializeEx(None, 0)
    if hr < 0 and hr != RPC_E_CHANGED_MODE:
        _check(hr, "CoInitializeEx")
    _com_ready = True
    return False


def _enumerator():
    pointer = c_void_p()
    hr = _ole32.CoCreateInstance(
        byref(CLSID_MMDeviceEnumerator), None, CLSCTX_ALL,
        byref(IID_IMMDeviceEnumerator), byref(pointer),
    )
    _check(hr, "CoCreateInstance(MMDeviceEnumerator)")
    return pointer


def _device_name(pdev) -> str:
    store = c_void_p()
    try:
        _check(_vcall(pdev, 4, HRESULT, c_uint32, POINTER(c_void_p))(pdev, 0, byref(store)),
               "OpenPropertyStore")
        value = PROPVARIANT()
        hr = _vcall(store, 5, HRESULT, POINTER(PROPERTYKEY), POINTER(PROPVARIANT))(
            store, byref(PKEY_Device_FriendlyName), byref(value))
        if hr < 0:
            return "?"
        try:
            return ctypes.wstring_at(value.p1) if value.vt == 31 else "?"
        finally:
            _ole32.PropVariantClear(byref(value))
    except Exception:
        return "?"
    finally:
        _release(store)


def _device_id(pdev) -> str:
    text = c_wchar_p()
    try:
        if _vcall(pdev, 5, HRESULT, POINTER(c_wchar_p))(pdev, byref(text)) >= 0 and text.value:
            return text.value
    except Exception:
        pass
    return ""


def list_devices() -> list[dict]:
    """枚举渲染端点（默认设备排第一）。只读，不打开音频流。"""
    owned = _com_init()
    enumerator = _enumerator()
    out = []
    try:
        default_id = ""
        pdev = c_void_p()
        if _vcall(enumerator, 4, HRESULT, c_int, c_int, POINTER(c_void_p))(
                enumerator, E_RENDER, ROLE_CONSOLE, byref(pdev)) >= 0:
            default_id = _device_id(pdev)
            _release(pdev)

        collection = c_void_p()
        _check(_vcall(enumerator, 3, HRESULT, c_int, c_uint32, POINTER(c_void_p))(
            enumerator, E_RENDER, 1, byref(collection)), "EnumAudioEndpoints")
        total = c_uint32()
        _check(_vcall(collection, 3, HRESULT, POINTER(c_uint32))(collection, byref(total)), "GetCount")
        try:
            for index in range(total.value):
                pdev = c_void_p()
                if _vcall(collection, 4, HRESULT, c_uint32, POINTER(c_void_p))(collection, index, byref(pdev)) < 0:
                    continue
                try:
                    device_id = _device_id(pdev)
                    out.append({
                        "index": index,
                        "name": _device_name(pdev),
                        "id": device_id,
                        "default": bool(default_id) and device_id == default_id,
                    })
                finally:
                    _release(pdev)
        finally:
            _release(collection)
    finally:
        _release(enumerator)
    return out


# ---------------------------------------------------------------------------
# 格式转换（纯函数，单测直接调）
# ---------------------------------------------------------------------------

def _guid_bytes(value: GUID) -> bytes:
    """GUID 的内存序（前三个字段小端）。"""
    return (int(value.Data1).to_bytes(4, "little") + int(value.Data2).to_bytes(2, "little")
            + int(value.Data3).to_bytes(2, "little") + bytes(value.Data4))


_FLOAT_TAG = _guid_bytes(KSDATAFORMAT_SUBTYPE_IEEE_FLOAT)
_PCM_TAG = _guid_bytes(KSDATAFORMAT_SUBTYPE_PCM)


def parse_format(raw: bytes) -> dict:
    """按字节解析 WAVEFORMATEX / WAVEFORMATEXTENSIBLE（不依赖结构体对齐）。

    布局：tag(0) ch(2) rate(4) avg(8) block(12) bits(14) cbSize(16)；
    扩展部分：validBits(18) channelMask(20) subFormat(24..40)。
    """
    if len(raw) < 18:
        raise AudioError("audio_format", "混音格式头太短（%d 字节）" % len(raw))
    tag, channels, rate, _avg, block, bits, cb = struct.unpack_from("<HHIIHHH", raw, 0)
    is_float = tag == WAVE_FORMAT_IEEE_FLOAT
    if tag == WAVE_FORMAT_EXTENSIBLE:
        if cb < 22 or len(raw) < 40:
            raise AudioError("audio_format", "WAVEFORMATEXTENSIBLE 不完整（cbSize=%d）" % cb)
        sub = raw[24:40]
        if sub == _FLOAT_TAG:
            is_float = True
        elif sub == _PCM_TAG:
            is_float = False
        else:
            raise AudioError("audio_format", "不认识的子格式：%s" % sub.hex())
    elif tag not in (WAVE_FORMAT_PCM, WAVE_FORMAT_IEEE_FLOAT):
        raise AudioError("audio_format", "不认识的格式标签：0x%04X" % tag)
    return {
        "channels": int(channels),
        "rate": int(rate),
        "bits": int(bits),
        "block_align": int(block),
        "float": bool(is_float),
        "tag": int(tag),
    }


def describe_format(pointer) -> dict:
    """从 ``GetMixFormat`` 返回的指针解析格式。"""
    return parse_format(ctypes.string_at(pointer, 40))


def packet_to_mono(data: bytes, fmt: dict) -> np.ndarray:
    """一段原始包 → 单声道 float32（-1..1）。"""
    channels = max(1, int(fmt["channels"]))
    width = 4 if fmt["float"] else 2
    block_align = width * channels
    usable_bytes = (len(data) // block_align) * block_align
    if usable_bytes <= 0:
        return np.zeros(0, dtype=np.float32)
    data = data[:usable_bytes]
    if fmt["float"]:
        if fmt["bits"] != 32:
            raise AudioError("audio_format", "浮点混音格式只有 32 位被支持（收到 %d 位）" % fmt["bits"])
        samples = np.frombuffer(data, dtype="<f4")
    else:
        if fmt["bits"] != 16:
            raise AudioError("audio_format", "PCM 混音格式只有 16 位被支持（收到 %d 位）" % fmt["bits"])
        samples = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
    block = samples.reshape(-1, channels)
    if channels == 1:
        return block[:, 0].astype(np.float32, copy=False)
    return block.mean(axis=1, dtype=np.float32)


def resample(samples: np.ndarray, src_rate: int, dst_rate: int = 16000) -> np.ndarray:
    """线性插值重采样（语音够用，纯 numpy，无 scipy）。"""
    if src_rate == dst_rate or samples.size == 0:
        return samples.astype(np.float32, copy=False)
    duration = samples.size / float(src_rate)
    count = max(1, int(round(duration * dst_rate)))
    src_index = np.arange(samples.size, dtype=np.float64)
    dst_index = np.linspace(0.0, samples.size - 1, count, dtype=np.float64)
    return np.interp(dst_index, src_index, samples).astype(np.float32)


def to_pcm16(samples: np.ndarray) -> tuple[bytes, bool]:
    """float32 → 16 位 PCM；返回 (字节, 是否发生削波)。"""
    clipped = bool(np.any(np.abs(samples) >= 1.0))
    scaled = np.clip(samples, -1.0, 1.0) * 32767.0
    return scaled.astype("<i2").tobytes(), clipped


def rms_db(samples: np.ndarray) -> float:
    if samples.size == 0:
        return -120.0
    value = float(np.sqrt(np.mean(np.square(samples, dtype=np.float64))))
    return -120.0 if value <= 1e-9 else float(20.0 * np.log10(value))


def db_round(value: float) -> float:
    """dB 值归一：**把 -0.0 变成 0.0**。

    DSH 的工具结果校验把 `-0` 判为「非无损 JSON」（`Object.is(v, -0)` 直接拒绝），
    而 `round(-0.003, 2)` 在 Python 里就是 `-0.0`。峰值接近满幅时整条会话会报
    `value is not lossless JSON`——长音频更容易踩到。
    """
    result = round(float(value), 2)
    if result == 0:
        return 0.0
    return max(result, -120.0)


def json_safe(value):
    """递归规整返回值：-0.0 → 0.0，NaN/±Inf → None（DSH 只收无损 JSON）。"""
    if isinstance(value, dict):
        return {key: json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(item) for item in value]
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return None
        return 0.0 if value == 0 else value
    return value


# ---------------------------------------------------------------------------
# 采集
# ---------------------------------------------------------------------------

class _PcmSink:
    """采集流 → 16 kHz 单声道 int16，按 20 秒一批重采样。

    直接攒源速率 float32 的话，10 分钟 48 kHz 录音要 115 MB，再 concatenate 还要翻倍。
    这里把每批（默认 20 秒）就地重采样成 int16，内存只跟最终 16 kHz 数据量走
    （10 分钟约 19 MB），峰值与录音长度基本脱钩。批边界处最多一个采样的不连续，
    对 ASR 没有影响。
    """

    def __init__(self, src_rate: int, dst_rate: int = 16000, block_seconds: float = 20.0):
        self.src_rate = max(1, int(src_rate))
        self.dst_rate = max(1, int(dst_rate))
        self._block = max(1, int(self.src_rate * float(block_seconds)))
        self._pending: list[np.ndarray] = []
        self._pending_samples = 0
        self._parts: list[bytes] = []
        self._samples = 0
        self._sum_sq = 0.0
        self.clipped = False

    def add(self, block: np.ndarray | None) -> None:
        if block is None or block.size == 0:
            return
        self._pending.append(block.astype(np.float32, copy=False))
        self._pending_samples += block.size
        if self._pending_samples >= self._block:
            self._flush()

    def _flush(self) -> None:
        if not self._pending:
            return
        block = np.concatenate(self._pending) if len(self._pending) > 1 else self._pending[0]
        self._pending = []
        self._pending_samples = 0
        mono = resample(block, self.src_rate, self.dst_rate)
        if mono.size == 0:
            return
        if np.any(np.abs(mono) >= 1.0):
            self.clipped = True
        clean = np.clip(mono, -1.0, 1.0)
        # float64 累加，避免长录音时 float32 平方和丢精度
        self._sum_sq += float(np.sum(np.square(clean, dtype=np.float64)))
        self._samples += clean.size
        self._parts.append((clean * 32767.0).astype("<i2").tobytes())

    def finish(self) -> np.ndarray:
        self._flush()
        if not self._parts:
            return np.zeros(0, dtype=np.int16)
        return np.frombuffer(b"".join(self._parts), dtype="<i2").copy()

    @property
    def sample_count(self) -> int:
        return self._samples

    def rms_db(self) -> float:
        if self._samples <= 0:
            return -120.0
        value = float(np.sqrt(self._sum_sq / float(self._samples)))
        return -120.0 if value <= 1e-9 else float(20.0 * np.log10(value))


class LoopbackCapture:
    """默认渲染端点的共享模式环回采集。用 ``with`` 打开/关闭。"""

    def __init__(self, device=None, poll_s: float = 0.02):
        self.device = device
        self.poll_s = max(0.005, float(poll_s))
        self.fmt: dict = {}
        self.device_name = "?"
        self.device_id = ""
        self._enum = None
        self._dev = None
        self._client = None
        self._capture = None
        self._mix = None
        self._started = False

    # -- 生命周期 --------------------------------------------------------
    def __enter__(self):
        self.open()
        return self

    def __exit__(self, *exc):
        self.close()
        return False

    def open(self) -> "LoopbackCapture":
        _com_init()
        self._enum = _enumerator()
        self._dev = self._pick_device()
        self.device_name = _device_name(self._dev)
        self.device_id = _device_id(self._dev)

        client = c_void_p()
        _check(_vcall(self._dev, 3, HRESULT, POINTER(GUID), c_uint32, c_void_p, POINTER(c_void_p))(
            self._dev, byref(IID_IAudioClient), CLSCTX_ALL, None, byref(client)), "Activate(IAudioClient)")

        mix = POINTER(WAVEFORMATEX)()
        _check(_vcall(client, 8, HRESULT, POINTER(POINTER(WAVEFORMATEX)))(client, byref(mix)), "GetMixFormat")
        self._client = client
        self._mix = mix
        self.fmt = describe_format(mix)

        hr = _vcall(client, 3, HRESULT, c_int, c_uint32, ctypes.c_int64, ctypes.c_int64,
                    POINTER(WAVEFORMATEX), c_void_p)(
            client, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
            10_000_000, 0, mix, None)
        _check(hr, "Initialize(loopback)")

        capture = c_void_p()
        _check(_vcall(client, 14, HRESULT, POINTER(GUID), POINTER(c_void_p))(
            client, byref(IID_IAudioCaptureClient), byref(capture)), "GetService(IAudioCaptureClient)")
        self._capture = capture
        return self

    def start(self) -> None:
        if self._started:
            return
        _check(_vcall(self._client, 10, HRESULT)(self._client), "Start")
        self._started = True

    def stop(self) -> None:
        if self._started and self._client:
            _vcall(self._client, 11, HRESULT)(self._client)
            self._started = False

    def close(self) -> None:
        try:
            self.stop()
        except Exception:
            pass
        for pointer in (self._capture, self._client):
            _release(pointer)
        self._capture = None
        self._client = None
        if self._mix:
            try:
                _ole32.CoTaskMemFree(self._mix)
            except Exception:
                pass
            self._mix = None
        _release(self._dev)
        _release(self._enum)
        self._dev = None
        self._enum = None

    # -- 设备 ------------------------------------------------------------
    def _pick_device(self):
        if self.device is None:
            pdev = c_void_p()
            _check(_vcall(self._enum, 4, HRESULT, c_int, c_int, POINTER(c_void_p))(
                self._enum, E_RENDER, ROLE_CONSOLE, byref(pdev)), "GetDefaultAudioEndpoint")
            return pdev
        want = str(self.device)
        collection = c_void_p()
        _check(_vcall(self._enum, 3, HRESULT, c_int, c_uint32, POINTER(c_void_p))(
            self._enum, E_RENDER, 1, byref(collection)), "EnumAudioEndpoints")
        try:
            total = c_uint32()
            _check(_vcall(collection, 3, HRESULT, POINTER(c_uint32))(collection, byref(total)), "GetCount")
            for index in range(total.value):
                pdev = c_void_p()
                if _vcall(collection, 4, HRESULT, c_uint32, POINTER(c_void_p))(collection, index, byref(pdev)) < 0:
                    continue
                if want in (str(index), _device_id(pdev), _device_name(pdev)):
                    return pdev
                _release(pdev)
        finally:
            _release(collection)
        raise AudioError("audio_no_device", "找不到渲染设备 %r；用 lens_hear 的 devices=true 先列一下" % (want,),
                         {"devices": list_devices()})

    # -- 数据 ------------------------------------------------------------
    def read(self) -> np.ndarray | None:
        """取出全部可读包，返回单声道 float32；没有新数据返回 None。"""
        chunks = []
        while True:
            size = c_uint32()
            if _vcall(self._capture, 5, HRESULT, POINTER(c_uint32))(self._capture, byref(size)) < 0:
                break
            if size.value == 0:
                break
            data = c_void_p()
            frames = c_uint32()
            flags = c_uint32()
            device_position = c_uint64()
            qpc = c_uint64()
            hr = _vcall(self._capture, 3, HRESULT, POINTER(c_void_p), POINTER(c_uint32),
                        POINTER(c_uint32), POINTER(c_uint64), POINTER(c_uint64))(
                self._capture, byref(data), byref(frames), byref(flags),
                byref(device_position), byref(qpc))
            if hr < 0:
                break
            try:
                if frames.value == 0:
                    continue
                if flags.value & AUDCLNT_BUFFERFLAGS_SILENT or not data:
                    samples = np.zeros(int(frames.value), dtype=np.float32)
                else:
                    raw = ctypes.string_at(data, int(frames.value) * int(self.fmt["block_align"]))
                    samples = packet_to_mono(raw, self.fmt)
                chunks.append(samples)
            finally:
                _vcall(self._capture, 4, HRESULT, c_uint32)(self._capture, frames)
        if not chunks:
            return None
        return np.concatenate(chunks) if len(chunks) > 1 else chunks[0]


def capture_clip(device=None, seconds: float = 30.0, wait_for_sound: bool = True,
                 wait_timeout_s: float = 15.0, silence_ms: int = 800,
                 min_ms: int = 250, threshold_db: float = -45.0,
                 poll_s: float = 0.02, preroll_ms: int = 500,
                 cancel_check=None) -> dict:
    """录一段：等到有声音 → 录到静音 → 返回 16 kHz 单声道 int16 与统计数据。

    返回 ``{samples, rate, source_rate, seconds, peak_db, rms_db, heard, waited_ms, reason, clipped}``。
    ``rate`` 固定 16000（已重采样），``source_rate`` 是设备混音采样率。
    没有声音时 ``heard=False`` 且 ``samples`` 为空。
    """
    max_seconds = max(1.0, min(float(seconds), MAX_SECONDS))
    wait_deadline = time.monotonic() + max(0.0, float(wait_timeout_s))
    silence_needed = max(0.0, silence_ms / 1000.0)
    min_needed = max(0.0, min_ms / 1000.0)
    preroll: deque = deque(maxlen=max(1, int(round((preroll_ms / 1000.0) / max(poll_s, 0.005)))))

    started_at = time.monotonic()
    sink: _PcmSink | None = None
    total = 0.0
    silent_run = 0.0
    speaking = not wait_for_sound
    record_deadline = None if wait_for_sound else started_at + max_seconds
    peak = 0.0
    waited_ms = 0

    with LoopbackCapture(device=device, poll_s=poll_s) as cap:
        cap.start()
        source_rate = cap.fmt["rate"]
        poll = cap.poll_s
        sink = _PcmSink(source_rate, 16000)
        while True:
            if callable(cancel_check):
                try:
                    cancelled_now = bool(cancel_check())
                except Exception:
                    cancelled_now = False
                if cancelled_now:
                    return {
                        "samples": np.zeros(0, dtype=np.int16), "rate": 16000,
                        "source_rate": source_rate, "seconds": 0.0,
                        "peak_db": db_round(20 * np.log10(max(peak, 1e-9))) if peak else -120.0,
                        "rms_db": -120.0, "heard": False,
                        "waited_ms": int((time.monotonic() - started_at) * 1000),
                        "reason": "cancelled", "cancelled": True,
                        "device": cap.device_name, "clipped": False,
                    }
            time.sleep(poll)
            now = time.monotonic()
            chunk = cap.read()
            if chunk is not None and chunk.size:
                block = chunk.size / float(source_rate)
                loud = rms_db(chunk) >= threshold_db
                peak = max(peak, float(np.max(np.abs(chunk))))
            else:
                # 设备空闲时 WASAPI 不产包：按一个轮询窗口的静音计，别把等待卡死
                block = poll
                loud = False

            if not speaking:
                if chunk is not None and chunk.size:
                    preroll.append(chunk)
                waited_ms = int((now - started_at) * 1000)
                if loud:
                    speaking = True
                    for item in preroll:
                        sink.add(item)
                    total = sum(item.size for item in preroll) / float(source_rate)
                    preroll.clear()
                    record_deadline = now + max_seconds
                elif now >= wait_deadline:
                    return {
                        "samples": np.zeros(0, dtype=np.int16), "rate": 16000,
                        "source_rate": source_rate, "seconds": 0.0,
                        "peak_db": db_round(20 * np.log10(max(peak, 1e-9))) if peak else -120.0,
                        "rms_db": -120.0, "heard": False, "waited_ms": waited_ms,
                        "reason": "silence", "device": cap.device_name, "clipped": False,
                    }
                continue

            if chunk is not None and chunk.size:
                sink.add(chunk)
            total += block
            silent_run = 0.0 if loud else silent_run + block
            if total >= min_needed and silent_run >= silence_needed:
                break
            if record_deadline is not None and now >= record_deadline:
                break

    samples = sink.finish() if sink else np.zeros(0, dtype=np.int16)
    seconds_out = samples.size / 16000.0 if samples.size else 0.0
    return {
        "samples": samples,
        "rate": 16000,
        "source_rate": source_rate,
        "seconds": round(seconds_out, 3),
        "peak_db": db_round(20 * np.log10(max(peak, 1e-9))) if peak else -120.0,
        "rms_db": db_round(sink.rms_db()) if sink and samples.size else -120.0,
        "heard": seconds_out > 0,
        "waited_ms": waited_ms,
        "reason": "ok" if seconds_out > 0 else "silence",
        "device": cap.device_name,
        "clipped": bool(sink.clipped) if sink else False,
    }


# ---------------------------------------------------------------------------
# 长音频切片（DeepSeek ASR 单请求 ≤120 秒）
# ---------------------------------------------------------------------------

def _quietest_cut(pcm: np.ndarray, lo: int, hi: int, rate: int = 16000,
                  frame_ms: int = 100, smooth_frames: int = 3,
                  ideal: int | None = None) -> int:
    """在 ``pcm[lo:hi]`` 里找最安静的 100ms 帧，返回该帧中点。

    先按 100ms 帧算 RMS，再做 3 帧滑动平均（避免把单个静音毛刺当停顿）。
    全程一样响时用极小的距离惩罚把切点拉向 ``ideal``（默认区间中点），
    免得每段都从搜索窗最左端切、白丢十秒。找不到有效帧时退回区间中点。
    """
    lo = max(0, int(lo))
    hi = min(int(pcm.size), int(hi))
    if hi - lo < 1:
        return max(0, min(int(pcm.size), lo))
    frame = max(1, int(rate * frame_ms / 1000))
    count = (hi - lo) // frame
    if count <= 0:
        return lo + (hi - lo) // 2
    block = pcm[lo:lo + count * frame].astype(np.float32)
    block = block.reshape(count, frame) / 32768.0
    rms = np.sqrt(np.mean(np.square(block, dtype=np.float64), axis=1))
    if count >= smooth_frames:
        kernel = np.ones(smooth_frames, dtype=np.float64) / float(smooth_frames)
        scores = np.convolve(rms, kernel, mode="same")
    else:
        scores = rms
    target = float(ideal if ideal is not None else lo + (hi - lo) // 2)
    centers = lo + (np.arange(count, dtype=np.float64) + 0.5) * frame
    scores = scores + np.abs(centers - target) / float(rate) * 1e-6
    index = int(np.argmin(scores))
    return lo + index * frame + frame // 2


def plan_segments(pcm: np.ndarray, rate: int = 16000,
                  hard_seconds: float = 116.0, target_seconds: float = 108.0,
                  search_seconds: float = 10.0) -> list[tuple[int, int]]:
    """把整段 PCM 切成 ``[(start, end), ...]``，每段 ≤116 秒。

    切点优先落在目标位置 ±10 秒内最安静的地方（语音停顿），避免把一句话切成两半；
    全程都在说话时退化为按最安静处硬切。最后不足 1.5 秒的碎片并进上一段，
    但合并后不能超过上游 120 秒硬上限。
    """
    total = int(pcm.size)
    if total <= 0:
        return []
    hard_samples = max(1, int(hard_seconds * rate))
    target_samples = max(1, int(target_seconds * rate))
    search_samples = max(0, int(search_seconds * rate))
    upstream_samples = int(120.0 * rate)
    min_tail = int(1.5 * rate)

    cuts: list[int] = []
    start = 0
    while total - start > hard_samples:
        ideal = start + target_samples
        lo = max(start + int(30.0 * rate), ideal - search_samples)
        hi = min(start + hard_samples, ideal + search_samples)
        cut = _quietest_cut(pcm, lo, hi, rate, ideal=ideal) if hi > lo else start + hard_samples
        cut = max(start + int(10.0 * rate), min(cut, start + hard_samples))
        cuts.append(cut)
        start = cut

    # 尾巴太短：能并进上一段就并（合并后仍 ≤120 秒）
    while cuts and total - cuts[-1] < min_tail:
        previous = cuts[-2] if len(cuts) >= 2 else 0
        if total - previous > upstream_samples:
            break
        cuts.pop()

    bounds = [0] + [cut for cut in cuts] + [total]
    return [(bounds[i], bounds[i + 1]) for i in range(len(bounds) - 1)]


# 这些错误重试下去没有意义：直接停，别把剩下的段都试一遍
FATAL_ASR_CODES = frozenset({
    "asr_no_key", "asr_network", "asr_bad_response",
    "asr_http_401", "asr_http_402", "asr_http_403", "asr_http_413",
    "budget_exceeded", "audio_too_long", "audio_too_large",
})


def _join_texts(parts: list[str]) -> str:
    """按段拼接：中文直接换行，英文/数字之间补一个空格。"""
    lines = [part.strip() for part in parts if part and part.strip()]
    if not lines:
        return ""
    out = lines[0]
    for line in lines[1:]:
        left = out[-1] if out else ""
        right = line[0] if line else ""
        if left.isascii() and right.isascii() and left.isalnum() and right.isalnum():
            out += " " + line
        else:
            out += "\n" + line
    return out


def transcribe_segments(home, config, pcm: np.ndarray, *, key: str, price: float,
                        keep: bool, target_dir: Path, stamp: str,
                        cancel_check=None) -> dict:
    """切片 → 逐段写 WAV → 上传 → 拼接 → 记账。

    返回 ``{ok, text, segments, request_ids, error, partial, transcribed_seconds,
    billed_seconds, cost_yuan}``。部分段失败时保留已成功的文本（``partial=True``），
    网络/鉴权类错误则立刻停，不空跑剩余段。
    """
    spans = plan_segments(pcm)
    endpoint = asr_mod.resolve_endpoint(config)
    texts: list[str] = []
    segments: list[dict] = []
    request_ids: list[str] = []
    failures: list[dict] = []
    cost = 0.0
    billed = 0
    transcribed = 0.0
    stop = False
    cancelled = False

    for index, (start, end) in enumerate(spans, 1):
        if callable(cancel_check):
            try:
                if cancel_check():
                    cancelled = True
                    break
            except Exception:
                pass
        chunk = pcm[start:end]
        seconds = chunk.size / 16000.0
        if chunk.size == 0:
            continue
        path = target_dir / ("hear-%s-%s-p%02d.wav" % (stamp, os.getpid() % 1000, index))
        info = {
            "index": index,
            "start_s": round(start / 16000.0, 3),
            "seconds": round(seconds, 3),
        }
        try:
            asr_mod.write_wav(path, chunk.tobytes(), 16000, 1)
            payload = asr_mod.upload(path, key, endpoint)
            text = (payload.get("text") or "").strip()
            request_id = payload.get("request_id")
            if request_id:
                request_ids.append(request_id)
            texts.append(text)
            transcribed += seconds
            charged = asr_mod.charge(home, seconds, len(text), price)
            cost += float(charged.get("cost_yuan") or 0.0)
            billed += int(charged.get("billed_seconds") or 0)
            info.update({"ok": True, "chars": len(text), "request_id": request_id})
            segments.append(info)
        except asr_mod.AsrError as exc:
            failures.append({"index": index, "code": exc.code, "message": exc.message,
                             "detail": exc.detail})
            info.update({"ok": False, "code": exc.code})
            segments.append(info)
            stop = exc.code in FATAL_ASR_CODES
        finally:
            if not keep or stop:
                try:
                    path.unlink()
                except OSError:
                    pass
            elif path.is_file():
                info["path"] = str(path)
        if stop:
            break

    text = _join_texts(texts)
    result = {
        "ok": not failures and not cancelled,
        "text": text,
        "segments": segments,
        "request_ids": request_ids,
        "partial": bool(failures) and bool(texts),
        "transcribed_seconds": round(transcribed, 3),
        "billed_seconds": billed,
        "cost_yuan": 0.0 if cost == 0 else round(cost, 8),
        "error": None,
    }
    if failures:
        first = failures[0]
        result["error"] = {
            "code": first["code"] if not result["partial"] else "asr_partial",
            "message": (first["message"] if not result["partial"] else
                        "有 %d 段识别失败（第 %s 段），文本不完整：%s"
                        % (len(failures), "、".join(str(item["index"]) for item in failures),
                           first["message"])),
            "detail": {"failures": failures, "total_segments": len(spans)},
        }
    if cancelled:
        result["ok"] = False
        result["cancelled"] = True
        result["error"] = {
            "code": "cancelled",
            "message": "听声音已取消（调用方中止了这次工具调用）",
            "detail": {"reason": "cancelled", "segments_done": len(texts),
                       "total_segments": len(spans)},
        }
    return result



# ---------------------------------------------------------------------------
# 工具入口
# ---------------------------------------------------------------------------

MAX_SECONDS = 600.0          # 一次最多录 10 分钟（上游单请求 120 秒，内部切片）
UPSTREAM_MAX_SECONDS = 120.0  # DeepSeek ASR 单请求硬上限（文档事实）
DEFAULT_SECONDS = 30.0
DEFAULT_WAIT_MS = 15_000


def _num(args, key, default, low, high):
    try:
        value = float(args.get(key, default))
    except (TypeError, ValueError):
        raise AudioError("bad_args", "%s 需要数字，收到 %r" % (key, args.get(key)))
    if value < low or value > high:
        raise AudioError("bad_args", "%s 必须在 %s..%s 之间，收到 %s" % (key, low, high, value))
    return value


def _bool(args, key, default):
    value = args.get(key, default)
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("1", "true", "yes", "on"):
            return True
        if lowered in ("0", "false", "no", "off"):
            return False
    if value is None:
        return default
    raise AudioError("bad_args", "%s 需要布尔值，收到 %r" % (key, value))


def audio_dir(home) -> Path:
    path = Path(home) / "audio"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _prune(dir_path: Path, keep: int = 200) -> None:
    """只清理本模块产生的 hear-*.wav，最多留 keep 个。"""
    try:
        files = sorted(dir_path.glob("hear-*.wav"), key=lambda p: p.stat().st_mtime)
    except OSError:
        return
    for item in files[:-keep] if keep > 0 else files:
        try:
            item.unlink()
        except OSError:
            pass


def _coerce_bool(value, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return default


# 桥层没有 --config 通道：这些开关走环境变量（密钥同样只走环境变量）
_ENV_CONFIG = {
    "asr_api_key": "CU_LENS_ASR_KEY",
    "asr_endpoint": "CU_LENS_ASR_ENDPOINT",
    "asr_price_per_hour": "CU_LENS_ASR_PRICE",
    "audio_budget_yuan": "CU_LENS_AUDIO_BUDGET",
    "audio_keep": "CU_LENS_AUDIO_KEEP",
}


def effective_config(ctx) -> dict:
    """把 ctx.config 和环境变量合成一份（config 优先）。"""
    config = dict(getattr(ctx, "config", None) or {})
    for key, env_name in _ENV_CONFIG.items():
        if config.get(key) in (None, ""):
            value = os.environ.get(env_name)
            if value:
                config[key] = value
    return config


def hear(home, config, args: dict) -> dict:
    """执行一次「听」：采集 → 切片 → 逐段上传 → 拼接 → 记账。参数错误抛 AudioError。"""
    started = time.perf_counter()
    seconds = _num(args, "seconds", DEFAULT_SECONDS, 0.5, MAX_SECONDS)
    wait = _bool(args, "wait", True)
    wait_ms = _num(args, "wait_timeout_ms", DEFAULT_WAIT_MS, 0, 120_000)
    silence_ms = _num(args, "silence_ms", 800, 100, 5_000)
    min_ms = _num(args, "min_ms", 250, 0, 5_000)
    threshold = _num(args, "threshold_db", -45.0, -90.0, 0.0)
    keep = _bool(args, "keep", _coerce_bool(config.get("audio_keep")))
    device = args.get("device")
    if device is not None and not isinstance(device, (int, str)):
        raise AudioError("bad_args", "device 需要索引/ID/名字")
    if isinstance(device, str) and device.strip().isdigit():
        device = int(device.strip())
    cancel = reqcancel.checker(args)

    def _req_cancelled():
        if cancel is None:
            return False
        try:
            return bool(cancel())
        except Exception:
            return False

    def _cancelled_result(device_name=None):
        return {
            "ok": False, "cancelled": True, "heard": False, "reason": "cancelled",
            "error": {
                "code": "cancelled",
                "message": "听声音已取消（调用方中止了这次工具调用）",
                "detail": {"reason": "cancelled"},
            },
            "device": device_name if device_name is not None else device,
            "usage": None,
            "timings": {"total_ms": _ms(started)},
        }

    if _req_cancelled():
        return _cancelled_result()

    price = asr_mod.resolve_price(config)
    budget = asr_mod.check_budget(home, config.get("audio_budget_yuan"), seconds, price)
    if budget:
        return {"ok": False, "error": budget, "timings": {"total_ms": _ms(started)}}

    clip = capture_clip(
        device=device, seconds=seconds, wait_for_sound=wait,
        wait_timeout_s=wait_ms / 1000.0, silence_ms=int(silence_ms),
        min_ms=int(min_ms), threshold_db=threshold,
        cancel_check=cancel,
    )
    if clip.get("cancelled") or _req_cancelled():
        result = _cancelled_result(clip.get("device"))
        result["waited_ms"] = clip.get("waited_ms", 0)
        return result
    if not clip["heard"]:
        return {
            "ok": True,
            "heard": False,
            "reason": "silence",
            "waited_ms": clip["waited_ms"],
            "device": clip.get("device"),
            "message": "等了 %.1f 秒没听到系统有声音。" % (clip["waited_ms"] / 1000.0),
            "usage": asr_mod.usage_summary(home, price),
            "timings": {"total_ms": _ms(started)},
        }

    # capture_clip 已经给出 16 kHz 单声道 int16；预录（500ms）会把总长顶出 seconds，这里截断
    pcm = clip["samples"]
    limit = int(max(1.0, min(seconds, MAX_SECONDS)) * 16000)
    if pcm.size > limit:
        pcm = pcm[:limit]
    if pcm.size == 0:
        return {
            "ok": True, "heard": False, "reason": "silence",
            "waited_ms": clip["waited_ms"], "device": clip.get("device"),
            "message": "录音为空。",
            "usage": asr_mod.usage_summary(home, price),
            "timings": {"total_ms": _ms(started)},
        }

    stamp = time.strftime("%Y%m%d-%H%M%S")
    target_dir = audio_dir(home)

    result = {
        "ok": True,
        "heard": True,
        "waited_ms": clip["waited_ms"],
        "recorded_seconds": round(pcm.size / 16000.0, 3),
        "audio": {
            "device": clip.get("device"),
            "source_rate": clip.get("source_rate", clip["rate"]),
            "rate": 16000,
            "channels": 1,
            "rms_db": clip["rms_db"],
            "peak_db": clip["peak_db"],
            "clipped": bool(clip.get("clipped")),
            "path": None,
            "paths": [],
            "kept": keep,
        },
        "usage": None,
        "timings": {},
    }

    key = asr_mod.resolve_key(config)
    if not key:
        result["ok"] = False
        result["error"] = {
            "code": "asr_no_key",
            "message": "没有配置 ASR 密钥：设置环境变量 CU_LENS_ASR_KEY 或 DEEPSEEK_API_KEY，"
                       "或在插件配置里写 asrApiKey。录音已丢弃。",
        }
        result["timings"] = {"total_ms": _ms(started)}
        return result

    outcome = transcribe_segments(
        home, config, pcm, key=key, price=price, keep=keep,
        target_dir=target_dir, stamp=stamp,
        cancel_check=cancel,
    )
    result["ok"] = outcome["ok"]
    result["text"] = outcome["text"]
    result["partial"] = outcome["partial"]
    result["segments"] = outcome["segments"]
    result["transcribed_seconds"] = outcome["transcribed_seconds"]
    result["error"] = outcome["error"]
    if outcome.get("cancelled") or _req_cancelled():
        result["ok"] = False
        result["cancelled"] = True
        result["error"] = outcome.get("error") or {
            "code": "cancelled",
            "message": "听声音已取消（调用方中止了这次工具调用）",
            "detail": {"reason": "cancelled"},
        }

    paths = [item["path"] for item in outcome["segments"] if item.get("path")]
    result["audio"]["paths"] = paths
    result["audio"]["path"] = paths[0] if paths else None
    result["asr"] = {
        "backend": "deepseek",
        "request_id": outcome["request_ids"][0] if len(outcome["request_ids"]) == 1 else None,
        "request_ids": outcome["request_ids"],
        "duration_ms": int(round(outcome["transcribed_seconds"] * 1000)),
        "key_fingerprint": asr_mod.key_fingerprint(key),
        "segments": len(outcome["segments"]),
    }
    usage = asr_mod.usage_summary(home, price)
    usage["cost_yuan"] = outcome["cost_yuan"]
    usage["billed_seconds"] = outcome["billed_seconds"]
    usage["requests"] = len(outcome["request_ids"])
    result["usage"] = usage
    result["timings"] = {"total_ms": _ms(started)}

    if keep:
        _prune(target_dir)
    return result


def _ms(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)


def run(ctx, args: dict) -> dict:
    """引擎 op=hear 的入口。"""
    args = args if isinstance(args, dict) else {}
    config = effective_config(ctx)
    home = getattr(ctx, "home", None) or Path(os.path.expanduser("~")) / ".dsh" / "storages" / "cu-lens"

    if args.get("devices"):
        return {"ok": True, "devices": list_devices()}

    try:
        result = hear(home, config, args)
    except AudioError as exc:
        result = {"ok": False, "error": {"code": exc.code, "message": exc.message, "detail": exc.detail}}
    except Exception as exc:  # 采集层任何意外都转成可读结果，不让引擎进程崩
        result = {"ok": False, "error": {"code": "audio_error", "message": "采集失败：%s" % exc}}

    # 出口统一规整：-0.0 会让 DSH 判「非无损 JSON」，整条结果直接作废
    result = json_safe(result)

    try:
        audit = getattr(ctx, "audit", None)
        if audit is not None and hasattr(audit, "append"):
            audit.append({
                "event": "hear",
                "ok": bool(result.get("ok")),
                "heard": bool(result.get("heard")),
                "recorded_seconds": result.get("recorded_seconds"),
                "transcribed_seconds": result.get("transcribed_seconds"),
                "segments": len(result.get("segments") or []),
                "partial": bool(result.get("partial")),
                "chars": len(result.get("text") or ""),
                "code": (result.get("error") or {}).get("code"),
                "device": (result.get("audio") or {}).get("device"),
            })
    except Exception:
        pass
    return result


__all__ = [
    "AudioError", "list_devices", "LoopbackCapture", "capture_clip", "hear", "run",
    "packet_to_mono", "resample", "to_pcm16", "rms_db", "describe_format", "db_round", "json_safe",
    "plan_segments", "transcribe_segments", "MAX_SECONDS", "UPSTREAM_MAX_SECONDS",
]


if __name__ == "__main__":  # 手工排查：python audio.py [--devices|--capture N]
    import json

    argv = sys.argv[1:]
    if "--devices" in argv:
        print(json.dumps(list_devices(), ensure_ascii=False, indent=2))
        raise SystemExit(0)
    if "--capture" in argv:
        seconds = float(argv[argv.index("--capture") + 1]) if len(argv) > argv.index("--capture") + 1 else 3.0
        info = capture_clip(seconds=seconds, wait_for_sound=False, silence_ms=100000)
        print(json.dumps({k: v for k, v in info.items() if k != "samples"}, ensure_ascii=False, indent=2))
        raise SystemExit(0)
    print("用法: python audio.py --devices | --capture <秒>")
