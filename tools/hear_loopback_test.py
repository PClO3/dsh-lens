"""闭环测试：自己放一段合成语音 → 环回采回来 → 走引擎 op=hear → 出文本。

这是「play → loopback → VAD → 转码 → 上传 → 文本」唯一缺的那段验证。
会真的出声（幅度压到 0.18 ≈ -15 dBFS，比系统音量小很多），所以：

用法::

    set CU_LENS_ASR_KEY=sk-xxx
    python tools/hear_loopback_test.py            # 中英各一句
    python tools/hear_loopback_test.py --gain 0.1 # 更小声
    python tools/hear_loopback_test.py --dry      # 只放音不识别（不花钱）

花费：两句 ≈ 0.001 元。录音不落盘（keep=false）。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import threading
import time
import urllib.request
import wave
from pathlib import Path

import numpy as np

ENGINE = Path(__file__).resolve().parent.parent / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import asr  # noqa: E402
import audio  # noqa: E402
import paths  # noqa: E402
import server  # noqa: E402

TTS_ENDPOINT = "https://api.deepseek.com/v1/tools/tts"

SAMPLES = [
    ("zh", "这是一条环回测试，晚上七点，我在学校门口等你。"),
    ("en", "This is a loopback test. See you at the school gate at seven."),
]


def synth(text: str, key: str) -> bytes:
    body = json.dumps({"text": text, "voice_id": "stella", "format": "wav"}).encode("utf-8")
    request = urllib.request.Request(
        TTS_ENDPOINT, data=body, method="POST",
        headers={"Authorization": "Bearer %s" % key, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def to_playback_wav(payload: bytes, path: Path, gain: float) -> float:
    """把 TTS 的 wav 转成 48k 立体声 PCM16（winsound 友好），按 gain 压幅度。返回时长秒。"""
    src = path.with_suffix(".src.wav")
    src.write_bytes(payload)
    with wave.open(str(src), "rb") as fh:
        channels = fh.getnchannels()
        rate = fh.getframerate()
        width = fh.getsampwidth()
        frames = fh.readframes(fh.getnframes())
    fmt = {"channels": channels, "rate": rate, "bits": width * 8,
           "block_align": width * channels, "float": width == 4, "tag": 3 if width == 4 else 1}
    mono = audio.packet_to_mono(frames, fmt)
    up = audio.resample(mono, rate, 48000)
    scaled = np.clip(up * float(gain), -1.0, 1.0)
    stereo = np.repeat((scaled * 32767).astype("<i2")[:, None], 2, axis=1).tobytes()
    with wave.open(str(path), "wb") as fh:
        fh.setnchannels(2)
        fh.setsampwidth(2)
        fh.setframerate(48000)
        fh.writeframes(stereo)
    src.unlink(missing_ok=True)
    return len(up) / 48000.0


def normalize(text: str) -> str:
    keep = []
    for ch in str(text or ""):
        if ch.isalnum() or "\u4e00" <= ch <= "\u9fff":
            keep.append(ch.lower())
    return "".join(keep)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--gain", type=float, default=0.18)
    parser.add_argument("--dry", action="store_true")
    parser.add_argument("--delay", type=float, default=0.15,
                        help="先开始听，等多少秒再放音（默认 0.15，测「先听后来声音」给 2）")
    parser.add_argument("--seconds", type=float, default=12.0)
    args = parser.parse_args()

    key = asr.resolve_key({})
    if not key:
        print("缺少 CU_LENS_ASR_KEY / DEEPSEEK_API_KEY")
        return 2

    import winsound

    home = paths.ensure_dirs(Path(tempfile.mkdtemp(prefix="lens-loop-")))
    ctx = server.Ctx(home, "loopback-test", None, {})

    before = audio.capture_clip(seconds=1.0, wait_for_sound=False, silence_ms=10 ** 6, min_ms=0)
    print(json.dumps({"ambient_rms_db": before["rms_db"], "gain": args.gain}, ensure_ascii=False))

    results = []
    for lang, text in SAMPLES:
        wav = Path(tempfile.mkdtemp(prefix="lens-play-")) / ("%s.wav" % lang)
        seconds = to_playback_wav(synth(text, key), wav, args.gain)

        def play():
            winsound.PlaySound(str(wav), winsound.SND_FILENAME)

        worker = threading.Thread(target=play, daemon=True)
        started = time.monotonic()
        holder = {}

        def listen():
            holder["reply"] = server.handle_request(ctx, {
                "id": lang,
                "op": "hear",
                "args": {
                    "seconds": args.seconds,
                    "wait": True,
                    "wait_timeout_ms": 8000,
                    "silence_ms": 1000,
                    "min_ms": 300,
                    "threshold_db": -40,
                },
            })

        listener = threading.Thread(target=listen, daemon=True)
        listener.start()
        time.sleep(max(0.0, args.delay))
        worker.start()
        listener.join(timeout=args.seconds + 15)
        reply = holder.get("reply") or {}
        worker.join(timeout=seconds + 2)

        if args.dry:
            reply = {k: v for k, v in reply.items() if k != "text"}

        want = normalize(text)
        got = normalize(reply.get("text") or "")
        results.append({
            "lang": lang,
            "played_seconds": round(seconds, 2),
            "delay": args.delay,
            "elapsed": round(time.monotonic() - started, 2),
            "heard": reply.get("heard"),
            "recorded_seconds": reply.get("recorded_seconds"),
            "peak_db": (reply.get("audio") or {}).get("peak_db"),
            "waited_ms": reply.get("waited_ms"),
            "expect": text,
            "got": reply.get("text"),
            "match": bool(want) and want in got,
            "cost_yuan": (reply.get("usage") or {}).get("cost_yuan"),
            "error": reply.get("error"),
        })
        wav.unlink(missing_ok=True)

    total = round(sum(float(item["cost_yuan"] or 0) for item in results), 6)
    print(json.dumps({"results": results, "total_cost_yuan": total}, ensure_ascii=False, indent=2))
    return 0 if all(item["match"] or args.dry for item in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
