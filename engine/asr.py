"""cu-lens · 语音识别后端（DeepSeek ASR）+ 本地用量账本。

接口事实（2026-12 官方文档）：
- ``POST https://api.deepseek.com/v1/tools/asr``，``multipart/form-data`` 的 ``file`` 字段；
- 只收 16 位 PCM WAV 或 Ogg Opus；单声道或双声道（双声道只识别左声道）；
- 单文件 ≤ 8 MiB、时长 ≤ 120 秒、上传 ≤ 10 分钟；一次请求整段识别，不支持流式；
- 没有语种参数，按音频自动识别（覆盖 zh / en / yue 等 21 种）；
- 返回 ``{request_id, text, duration_ms}``；
- 计费按音频时长精确到秒（不足 1 秒按 1 秒），刊例 0.78 元/小时，限时 5 折 0.39 元/小时。

本模块只做三件事：上传、解析、记账。采集与长音频切片由 ``audio.py`` 负责
（上游 120 秒是硬限制，长音频只能在本地切片后分多次请求）。

密钥来源：``CU_LENS_ASR_KEY`` → ``DEEPSEEK_API_KEY`` → ``config.asr_api_key``；
任何日志/返回值都不回显密钥本身。
"""

from __future__ import annotations

import hashlib
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
import uuid
import wave
from pathlib import Path

DEFAULT_ENDPOINT = "https://api.deepseek.com/v1/tools/asr"
DEFAULT_PRICE_PER_HOUR = 0.39
MAX_BYTES = 8 * 1024 * 1024
MAX_SECONDS = 120.0  # 上游单请求硬上限；长音频在 audio.py 里切片，不是这里的录制上限
UPLOAD_TIMEOUT_S = 120.0

# 可重试的 HTTP 状态：服务繁忙/超时/限流
RETRY_STATUS = (429, 500, 502, 503, 504)
RETRY_DELAYS = (1.0, 2.0)


class AsrError(Exception):
    """识别失败；``code`` 供上层直接塞进错误信封。"""

    def __init__(self, code: str, message: str, detail=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail


# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------

def resolve_key(config=None) -> str | None:
    """密钥优先级：环境变量 → 引擎 config。绝不打印。"""
    config = config or {}
    for name in ("CU_LENS_ASR_KEY", "DEEPSEEK_API_KEY"):
        value = (os.environ.get(name) or "").strip()
        if value:
            return value
    value = str(config.get("asr_api_key") or "").strip()
    return value or None


def resolve_endpoint(config=None) -> str:
    config = config or {}
    endpoint = str(config.get("asr_endpoint") or "").strip()
    if endpoint:
        return endpoint
    return (os.environ.get("CU_LENS_ASR_ENDPOINT") or "").strip() or DEFAULT_ENDPOINT


def resolve_price(config=None) -> float:
    config = config or {}
    for raw in (config.get("asr_price_per_hour"), os.environ.get("CU_LENS_ASR_PRICE")):
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue
        if value >= 0:
            return value
    return DEFAULT_PRICE_PER_HOUR


def key_fingerprint(key: str | None) -> str:
    """给日志/状态用的短指纹（前 8 位哈希），不可逆。"""
    if not key:
        return ""
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:8]


# ---------------------------------------------------------------------------
# WAV
# ---------------------------------------------------------------------------

def wav_info(path) -> dict:
    """读 WAV 头：声道/采样率/位宽/时长（秒）。"""
    with wave.open(str(path), "rb") as fh:
        channels = fh.getnchannels()
        rate = fh.getframerate()
        width = fh.getsampwidth()
        frames = fh.getnframes()
    seconds = frames / float(rate) if rate else 0.0
    return {
        "channels": channels,
        "rate": rate,
        "width": width,
        "frames": frames,
        "seconds": round(seconds, 3),
    }


def write_wav(path, pcm16: bytes, rate: int = 16000, channels: int = 1) -> dict:
    """写 16 位 PCM WAV，返回 ``wav_info`` 结果。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as fh:
        fh.setnchannels(channels)
        fh.setsampwidth(2)
        fh.setframerate(int(rate))
        fh.writeframes(pcm16)
    return wav_info(path)


# ---------------------------------------------------------------------------
# 上传
# ---------------------------------------------------------------------------

def _multipart(path, field="file") -> tuple[bytes, str]:
    boundary = "----cu-lens-%s" % uuid.uuid4().hex
    path = Path(path)
    mime = "audio/ogg" if path.suffix.lower() in (".ogg", ".opus") else "audio/wav"
    head = (
        "--%s\r\n"
        'Content-Disposition: form-data; name="%s"; filename="%s"\r\n'
        "Content-Type: %s\r\n\r\n" % (boundary, field, path.name, mime)
    ).encode("utf-8")
    tail = ("\r\n--%s--\r\n" % boundary).encode("utf-8")
    body = head + path.read_bytes() + tail
    return body, "multipart/form-data; boundary=%s" % boundary


def _post(body: bytes, content_type: str, key: str, endpoint: str, timeout: float) -> dict:
    request = urllib.request.Request(
        endpoint,
        data=body,
        method="POST",
        headers={
            "Authorization": "Bearer %s" % key,
            "Content-Type": content_type,
            "Accept": "application/json",
            "User-Agent": "dsh-cu-lens/audio",
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read()
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception:
        raise AsrError("asr_bad_response", "ASR 返回的不是 JSON：%r" % raw[:200])
    if not isinstance(data, dict):
        raise AsrError("asr_bad_response", "ASR 返回结构异常：%r" % (data,))
    return data


def _explain_http(code: int, body: bytes) -> AsrError:
    text = body.decode("utf-8", "replace")[:400]
    messages = {
        400: "音频不是 16 位 PCM WAV/Ogg Opus，或缺 file 字段",
        401: "API Key 无效或未授权",
        402: "余额不足",
        403: "无权访问该接口",
        408: "上传超时（需在 10 分钟内完成）",
        413: "文件超过 8 MiB",
        429: "并发超限（每账号最多 50 个在途请求）",
        503: "服务繁忙",
        504: "识别超时",
    }
    return AsrError("asr_http_%d" % code, "ASR 请求失败 %d：%s%s" % (
        code, messages.get(code, "未知错误"), ("；服务端说：" + text) if text else ""))


def _hard_network_failure(exc) -> bool:
    """明确拒绝连接（端口关着/被防火墙拒）不算「服务繁忙」，重试只会白等。"""
    reason = getattr(exc, "reason", exc)
    if isinstance(reason, ConnectionRefusedError):
        return True
    code = getattr(reason, "errno", None) or getattr(reason, "winerror", None)
    if code in (10061, 111):
        return True
    return "refused" in str(reason).lower()


def upload(path, key: str, endpoint: str = DEFAULT_ENDPOINT, timeout: float = UPLOAD_TIMEOUT_S) -> dict:
    """上传一个 WAV 并返回 ``{text, duration_ms, request_id}``（含重试）。"""
    path = Path(path)
    if not path.is_file():
        raise AsrError("asr_missing_file", "音频文件不存在：%s" % path)
    size = path.stat().st_size
    if size > MAX_BYTES:
        raise AsrError("audio_too_large", "音频 %.1f MiB 超过 8 MiB 上限，请先切片" % (size / 1048576.0),
                       {"bytes": size})
    if path.suffix.lower() == ".wav":
        try:
            seconds = wav_info(path)["seconds"]
        except Exception:
            seconds = 0.0
        if seconds > MAX_SECONDS + 0.05:
            raise AsrError("audio_too_long",
                           "音频 %.1f 秒超过上游单请求 %.0f 秒上限，请先切片" % (seconds, MAX_SECONDS),
                           {"seconds": seconds})
    body, content_type = _multipart(path)

    last = None
    for attempt in range(len(RETRY_DELAYS) + 1):
        try:
            data = _post(body, content_type, key, endpoint, timeout)
            text = data.get("text")
            if not isinstance(text, str):
                raise AsrError("asr_bad_response", "ASR 响应缺 text 字段：%r" % data)
            return {
                "text": text,
                "duration_ms": int(data.get("duration_ms") or 0),
                "request_id": data.get("request_id"),
            }
        except urllib.error.HTTPError as exc:
            raw = b""
            try:
                raw = exc.read()
            except Exception:
                pass
            finally:
                try:
                    exc.close()
                except Exception:
                    pass
            error = _explain_http(int(exc.code), raw)
            last = error
            if int(exc.code) in RETRY_STATUS and attempt < len(RETRY_DELAYS):
                time.sleep(RETRY_DELAYS[attempt])
                continue
            raise error
        except (urllib.error.URLError, socket.timeout, TimeoutError) as exc:
            last = AsrError("asr_network", "连不上 ASR 服务：%s" % getattr(exc, "reason", exc))
            if attempt < len(RETRY_DELAYS) and not _hard_network_failure(exc):
                time.sleep(RETRY_DELAYS[attempt])
                continue
            raise last
    raise last or AsrError("asr_unknown", "ASR 调用失败（无更多信息）")


# ---------------------------------------------------------------------------
# 用量账本
# ---------------------------------------------------------------------------

def usage_path(home) -> Path:
    return Path(home) / "audio" / "usage.json"


def _load_usage(home) -> dict:
    path = usage_path(home)
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            data.setdefault("total_seconds", 0.0)
            data.setdefault("total_requests", 0)
            data.setdefault("total_chars", 0)
            data.setdefault("total_cost_yuan", 0.0)
            data.setdefault("days", {})
            return data
    except (OSError, ValueError):
        pass
    return {"total_seconds": 0.0, "total_requests": 0, "total_chars": 0,
            "total_cost_yuan": 0.0, "days": {}, "updated_at": None}


def _save_usage(home, data: dict) -> None:
    path = usage_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    data["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def billable_seconds(seconds: float) -> int:
    """计费秒数：不足 1 秒按 1 秒，向上取整。"""
    value = float(seconds or 0)
    if value <= 0:
        return 0
    return int(value) + (1 if value > int(value) else 0)


def cost_yuan(seconds: float, price_per_hour: float = DEFAULT_PRICE_PER_HOUR) -> float:
    value = round(billable_seconds(seconds) * float(price_per_hour) / 3600.0, 8)
    # -0.0 会被 DSH 判成「非无损 JSON」（Object.is(v, -0)），统一成 0.0
    return 0.0 if value == 0 else value


def usage_summary(home, price_per_hour: float = DEFAULT_PRICE_PER_HOUR) -> dict:
    data = _load_usage(home)
    today = time.strftime("%Y-%m-%d")
    day = data["days"].get(today) or {}
    return {
        "total_seconds": round(float(data.get("total_seconds", 0)), 3),
        "total_requests": int(data.get("total_requests", 0)),
        "total_cost_yuan": round(float(data.get("total_cost_yuan", 0)), 6),
        "today_seconds": round(float(day.get("seconds", 0)), 3),
        "today_cost_yuan": round(float(day.get("cost_yuan", 0)), 6),
        "price_per_hour": price_per_hour,
    }


def charge(home, seconds: float, chars: int = 0,
           price_per_hour: float = DEFAULT_PRICE_PER_HOUR) -> dict:
    """把一次识别记进账本，返回本次与累计用量。"""
    data = _load_usage(home)
    billed = billable_seconds(seconds)
    cost = cost_yuan(seconds, price_per_hour)
    today = time.strftime("%Y-%m-%d")
    day = data["days"].setdefault(today, {"seconds": 0, "requests": 0, "chars": 0, "cost_yuan": 0.0})
    day["seconds"] = round(float(day.get("seconds", 0)) + float(seconds), 3)
    day["requests"] = int(day.get("requests", 0)) + 1
    day["chars"] = int(day.get("chars", 0)) + int(chars or 0)
    day["cost_yuan"] = round(float(day.get("cost_yuan", 0)) + cost, 8)
    data["total_seconds"] = round(float(data.get("total_seconds", 0)) + float(seconds), 3)
    data["total_requests"] = int(data.get("total_requests", 0)) + 1
    data["total_chars"] = int(data.get("total_chars", 0)) + int(chars or 0)
    data["total_cost_yuan"] = round(float(data.get("total_cost_yuan", 0)) + cost, 8)
    # 只留最近 90 天，避免账本无限长
    for key in sorted(data["days"])[:-90]:
        data["days"].pop(key, None)
    _save_usage(home, data)
    return {
        "billed_seconds": billed,
        "cost_yuan": cost,
        "total_seconds": data["total_seconds"],
        "total_requests": data["total_requests"],
        "total_cost_yuan": data["total_cost_yuan"],
        "today_cost_yuan": day["cost_yuan"],
    }


def check_budget(home, budget_yuan: float, upcoming_seconds: float,
                 price_per_hour: float = DEFAULT_PRICE_PER_HOUR) -> dict | None:
    """月度预算（0/None = 不限）。超了返回错误信封用的 dict，没超返回 None。"""
    try:
        limit = float(budget_yuan or 0)
    except (TypeError, ValueError):
        limit = 0.0
    if limit <= 0:
        return None
    data = _load_usage(home)
    month_prefix = time.strftime("%Y-%m")
    spent = 0.0
    for day, stats in (data.get("days") or {}).items():
        if str(day).startswith(month_prefix):
            spent += float(stats.get("cost_yuan", 0) or 0)
    estimate = cost_yuan(upcoming_seconds, price_per_hour)
    if spent + estimate > limit:
        return {
            "code": "budget_exceeded",
            "message": "本月语音识别已花 %.4f 元，本次预计 %.4f 元，超过上限 %.2f 元；如需继续请调高 audioBudgetYuan。"
                       % (spent, estimate, limit),
            "detail": {"spent_yuan": round(spent, 6), "estimate_yuan": estimate, "limit_yuan": limit},
        }
    return None


__all__ = [
    "DEFAULT_ENDPOINT", "DEFAULT_PRICE_PER_HOUR", "MAX_BYTES", "MAX_SECONDS",
    "AsrError", "resolve_key", "resolve_endpoint", "resolve_price", "key_fingerprint",
    "wav_info", "write_wav", "upload", "billable_seconds", "cost_yuan",
    "usage_summary", "charge", "check_budget", "usage_path",
]


if __name__ == "__main__":  # 手工排查用：python asr.py <wav> [--home DIR]
    args = [a for a in sys.argv[1:]]
    if not args:
        print("用法: python asr.py <wav> [--home DIR]")
        raise SystemExit(2)
    wav = args[0]
    home = None
    if "--home" in args:
        home = args[args.index("--home") + 1]
    key = resolve_key({})
    if not key:
        print("没有可用的 API Key（CU_LENS_ASR_KEY / DEEPSEEK_API_KEY）")
        raise SystemExit(3)
    print(json.dumps(wav_info(wav), ensure_ascii=False))
    result = upload(wav, key, resolve_endpoint({}))
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if home:
        print(json.dumps(charge(home, wav_info(wav)["seconds"], len(result.get("text") or "")),
                         ensure_ascii=False))
