"""ASR 冒烟测试：用 DeepSeek TTS 合成两三句话，再走我们的采集转码 → ASR 全链路。

为什么用 TTS 造样本：不用麦克风、不出声、不下载第三方语音包，中文英文都能覆盖；
它验证的是「我们产出的 16 kHz 单声道 PCM16 能不能被 ASR 正确识别」，不是评测模型。

用法::

    set CU_LENS_ASR_KEY=sk-xxx
    python tools/asr_smoke.py                # 中英各一句
    python tools/asr_smoke.py --home D:\\tmp\\lens-audio   # 用量记到临时 home

花费：两三句 ≈ 20-40 字，TTS 约 0.003 元、ASR 每句约 0.001 元。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import urllib.request
import wave
from pathlib import Path

import numpy as np

ENGINE = Path(__file__).resolve().parent.parent / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import asr  # noqa: E402
import audio  # noqa: E402

TTS_ENDPOINT = "https://api.deepseek.com/v1/tools/tts"

SAMPLES = [
    ("zh", "今天晚上七点，我在学校门口等你。"),
    ("en", "See you at the school gate at seven tonight."),
]


def synth(text: str, key: str, voice: str = "stella") -> bytes:
    body = json.dumps({"text": text, "voice_id": voice, "format": "wav"}).encode("utf-8")
    request = urllib.request.Request(
        TTS_ENDPOINT, data=body, method="POST",
        headers={"Authorization": "Bearer %s" % key, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        if "audio" not in (response.headers.get("Content-Type") or ""):
            raise RuntimeError("TTS 没返回音频：%s" % response.headers.get("Content-Type"))
        return response.read()


def to_16k_mono(payload: bytes, path: Path) -> dict:
    raw = path.with_suffix(".src.wav")
    raw.write_bytes(payload)
    with wave.open(str(raw), "rb") as fh:
        channels = fh.getnchannels()
        rate = fh.getframerate()
        width = fh.getsampwidth()
        frames = fh.readframes(fh.getnframes())
    if width != 2:
        raise RuntimeError("TTS 返回的不是 16 位 PCM（%d 位）" % (width * 8))
    fmt = {"channels": channels, "rate": rate, "bits": 16, "block_align": width * channels,
           "float": False, "tag": 1}
    mono = audio.packet_to_mono(frames, fmt)
    resampled = audio.resample(mono, rate, 16000)
    pcm, _ = audio.to_pcm16(resampled)
    info = asr.write_wav(path, pcm, 16000, 1)
    raw.unlink(missing_ok=True)
    return info


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", default=None)
    parser.add_argument("--keep", action="store_true", help="保留合成的 wav")
    args = parser.parse_args()

    key = asr.resolve_key({})
    if not key:
        print("缺少 CU_LENS_ASR_KEY / DEEPSEEK_API_KEY")
        return 2
    home = Path(args.home or tempfile.mkdtemp(prefix="cullens-smoke-"))
    work = Path(tempfile.mkdtemp(prefix="cullens-tts-"))
    endpoint = asr.resolve_endpoint({})
    price = asr.resolve_price({})

    results = []
    for lang, text in SAMPLES:
        wav = work / ("%s.wav" % lang)
        info = to_16k_mono(synth(text, key), wav)
        answer = asr.upload(wav, key, endpoint)
        cost = asr.cost_yuan(info["seconds"], price)
        results.append({
            "lang": lang,
            "seconds": info["seconds"],
            "expect": text,
            "got": answer["text"],
            "request_id": answer.get("request_id"),
            "cost_yuan": cost,
        })
        if not args.keep:
            wav.unlink(missing_ok=True)

    total = round(sum(item["cost_yuan"] for item in results), 6)
    print(json.dumps({"home": str(home), "price_per_hour": price, "results": results,
                      "total_cost_yuan": total}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
