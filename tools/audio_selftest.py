"""audio.py 的手工自检：不吵人，也不依赖真实语音。

默认播一段「全 0 的 WAV」——它会打开渲染流（让 WASAPI 有包可发），但一点声音都没有。
用它验证「打开设备 → 收包 → 下混 → 重采样 → 计时」整条链路。想确认幅度正确时加
``--tone``，会播 3 秒 440 Hz 正弦（有声音，注意场合）。

用法::

    python tools/audio_selftest.py            # 静音流自检
    python tools/audio_selftest.py --tone     # 正弦自检（会出声）
    python tools/audio_selftest.py --devices  # 只列设备
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path

import numpy as np

ENGINE = Path(__file__).resolve().parent.parent / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import audio  # noqa: E402


def _write_wav(path: Path, seconds: float, rate: int = 48000, tone: bool = False) -> None:
    """写 16 位 PCM 立体声（winsound 只认 PCM，不认 float32）。"""
    count = int(seconds * rate)
    if tone:
        t = np.arange(count, dtype=np.float32) / rate
        left = 0.05 * np.sin(2 * np.pi * 440.0 * t)
    else:
        left = np.zeros(count, dtype=np.float32)
    pcm = (np.clip(left, -1.0, 1.0) * 32767.0).astype("<i2")
    stereo = np.repeat(pcm[:, None], 2, axis=1).tobytes()
    with wave.open(str(path), "wb") as fh:
        fh.setnchannels(2)
        fh.setsampwidth(2)
        fh.setframerate(rate)
        fh.writeframes(stereo)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--devices", action="store_true")
    parser.add_argument("--tone", action="store_true", help="播 440Hz（会出声）")
    parser.add_argument("--seconds", type=float, default=3.0)
    parser.add_argument("--device", default=None)
    args = parser.parse_args()

    if args.devices:
        print(json.dumps(audio.list_devices(), ensure_ascii=False, indent=2))
        return 0

    import winsound

    tmp = Path(tempfile.gettempdir()) / "cu-lens-selftest.wav"
    _write_wav(tmp, args.seconds, tone=args.tone)
    device = args.device
    if isinstance(device, str) and device.isdigit():
        device = int(device)

    def play():
        winsound.PlaySound(str(tmp), winsound.SND_FILENAME)

    worker = threading.Thread(target=play, daemon=True)
    worker.start()
    time.sleep(0.1)

    started = time.monotonic()
    clip = audio.capture_clip(device=device, seconds=args.seconds + 1.0, wait_for_sound=False,
                              silence_ms=10 ** 6, min_ms=0)
    elapsed = time.monotonic() - started
    worker.join(timeout=1.0)

    pcm = clip["samples"].astype("<i2", copy=False).tobytes()
    out = {
        "device": clip.get("device"),
        "source_rate": clip.get("source_rate", clip["rate"]),
        "captured_seconds": clip["seconds"],
        "wall_seconds": round(elapsed, 2),
        "peak_db": clip["peak_db"],
        "rms_db": clip["rms_db"],
        "resampled_samples": int(clip["samples"].size),
        "pcm_bytes": len(pcm),
        "clipped": bool(clip.get("clipped")),
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    try:
        tmp.unlink()
    except OSError:
        pass
    return 0 if clip["seconds"] >= args.seconds * 0.8 else 1


if __name__ == "__main__":
    os.environ.setdefault("PYTHONUTF8", "1")
    raise SystemExit(main())
