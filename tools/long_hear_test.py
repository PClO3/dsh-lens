"""长音频端到端测试：TTS 合成 ≥5 分钟语音（只写文件，**不出声**）→ 切片 → 真 ASR。

为什么单独做这个脚本：DeepSeek ASR 单请求硬上限 120 秒，长音频只能在本地切片后
分多次请求。单元测试用的是合成 PCM，这里用真实语音验证三件事：

1. 每段都不超过上游 120 秒；
2. 切点优先落在停顿时，跨切点的句子不丢字；
3. 拼接后的文本顺序正确、句子编号齐全。

本脚本**不播放任何声音**（TTS 只写 wav，不调 winsound、不碰扬声器），
因此不会和桌面 `音频播放登记.md` 里其它 agent 的播放测试串音。
如果以后要改成「放音 + 环回」，播放前必须先读/登记那个文件。

用法::

    set CU_LENS_ASR_KEY=sk-xxx
    python tools/long_hear_test.py --dry          # 只合成+切片，不上传（不花钱）
    python tools/long_hear_test.py                # 全链路，约 0.1 元

退出码：0 = 全过；1 = 有句子缺失或切片异常；2 = 缺密钥。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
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

TTS_ENDPOINT = "https://api.deepseek.com/v1/tools/tts"
DESKTOP_LOG = Path(os.path.expanduser("~")) / "Desktop" / "音频播放登记.md"

SENTENCE = "第%d句，长音频切片测试，编号%d，这一段用来确认切点前后没有丢字。"

_CN_DIGITS = "零一二三四五六七八九"


def cn_number(value: int) -> str:
    """1..99 的中文写法（和 ASR 可能给出的「第十四句」对齐）。"""
    if value < 10:
        return _CN_DIGITS[value]
    tens, ones = divmod(value, 10)
    head = "" if tens == 1 else _CN_DIGITS[tens]
    return head + "十" + (_CN_DIGITS[ones] if ones else "")


def normalize(text: str) -> str:
    keep = []
    for ch in str(text or ""):
        if ch.isalnum() or "\u4e00" <= ch <= "\u9fff":
            keep.append(ch.lower())
    return "".join(keep)


def synth(text: str, key: str, voice: str = "stella") -> bytes:
    body = json.dumps({"text": text, "voice_id": voice, "format": "wav"}).encode("utf-8")
    request = urllib.request.Request(
        TTS_ENDPOINT, data=body, method="POST",
        headers={"Authorization": "Bearer %s" % key, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=120) as response:
        if "audio" not in (response.headers.get("Content-Type") or ""):
            raise RuntimeError("TTS 没返回音频：%s" % response.headers.get("Content-Type"))
        return response.read()


def wav_to_pcm16(payload: bytes) -> np.ndarray:
    """TTS wav → 16 kHz 单声道 int16。"""
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as fh:
        path = Path(fh.name)
        fh.write(payload)
    try:
        with wave.open(str(path), "rb") as fh:
            channels = fh.getnchannels()
            rate = fh.getframerate()
            width = fh.getsampwidth()
            frames = fh.readframes(fh.getnframes())
        if width != 2:
            raise RuntimeError("TTS 返回的不是 16 位 PCM（%d 位）" % (width * 8))
        fmt = {"channels": channels, "rate": rate, "bits": 16,
               "block_align": width * channels, "float": False, "tag": 1}
        mono = audio.resample(audio.packet_to_mono(frames, fmt), rate, 16000)
        pcm, _ = audio.to_pcm16(mono)
        return np.frombuffer(pcm, dtype="<i2").copy()
    finally:
        path.unlink(missing_ok=True)


def silence(seconds: float) -> np.ndarray:
    return np.zeros(int(16000 * seconds), dtype=np.int16)


def playback_registry_state() -> str:
    """只读桌面登记：确认没有别人正在播。读不到就返回 unknown。"""
    try:
        text = DESKTOP_LOG.read_text(encoding="utf-8")
    except OSError:
        return "unknown"
    match = re.search(r"## 当前占用\s*\n+(.+?)(?:\n##|\Z)", text, re.S)
    if not match:
        return "unknown"
    line = match.group(1).strip().splitlines()[0]
    return line[:80]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--sentences", type=int, default=55, help="合成多少句（默认 55，约 5-6 分钟）")
    parser.add_argument("--target-seconds", type=float, default=300.0,
                        help="低于这个时长就判失败（默认 300 = 5 分钟）")
    parser.add_argument("--gap-at", type=float, default=105.0,
                        help="在哪个时间点附近放 1.6 秒静音，用来验证「切在停顿处」（默认 105 秒）")
    parser.add_argument("--dry", action="store_true", help="只合成/切片，不上传")
    parser.add_argument("--keep-wav", default=None, help="把合成后的长 wav 存到这个路径（默认不存）")
    args = parser.parse_args()

    key = asr.resolve_key({})
    if not key and not args.dry:
        print("缺少 CU_LENS_ASR_KEY / DEEPSEEK_API_KEY")
        return 2

    print(json.dumps({
        "playback_registry": playback_registry_state(),
        "note": "本测试不播放声音（TTS 只写文件）",
        "sentences": args.sentences,
    }, ensure_ascii=False), flush=True)

    started = time.perf_counter()
    parts: list[np.ndarray] = []
    durations: list[float] = []
    texts: list[str] = []
    for index in range(1, args.sentences + 1):
        text = SENTENCE % (index, index)
        pcm = wav_to_pcm16(synth(text, key))
        parts.append(pcm)
        durations.append(pcm.size / 16000.0)
        texts.append(text)
        print("TTS %d/%d  %.2fs" % (index, args.sentences, durations[-1]), flush=True)

    # 普通句间 0.35 秒；在目标时间附近的长停顿放 1.6 秒，给切点一个明确落点
    boundaries = np.cumsum(durations) + 0.35 * np.arange(len(durations))
    chosen = int(np.argmin(np.abs(boundaries - args.gap_at)))
    pieces: list[np.ndarray] = []
    for index, pcm in enumerate(parts):
        pieces.append(pcm)
        if index < len(parts) - 1:
            pieces.append(silence(1.6 if index == chosen else 0.35))
    merged = np.concatenate(pieces)
    total_seconds = merged.size / 16000.0

    spans = audio.plan_segments(merged)
    cut_seconds = [round(end / 16000.0, 3) for _, end in spans[:-1]]
    max_segment = max((end - start) / 16000.0 for start, end in spans)
    gap_start = float(boundaries[chosen])
    gap_end = gap_start + 1.6
    cut_in_gap = any(gap_start - 0.5 <= cut <= gap_end + 0.5 for cut in cut_seconds)

    print(json.dumps({
        "total_seconds": round(total_seconds, 3),
        "sentences": len(texts),
        "segments": len(spans),
        "max_segment_seconds": round(max_segment, 3),
        "cuts": cut_seconds,
        "long_gap": [round(gap_start, 3), round(gap_end, 3)],
        "cut_in_long_gap": cut_in_gap,
        "tts_elapsed_s": round(time.perf_counter() - started, 1),
    }, ensure_ascii=False), flush=True)

    if args.keep_wav:
        asr.write_wav(args.keep_wav, merged.tobytes(), 16000, 1)
        print("wav:", args.keep_wav, flush=True)

    problems: list[str] = []
    if total_seconds < args.target_seconds:
        problems.append("总时长 %.1fs 低于目标 %.0fs" % (total_seconds, args.target_seconds))
    if max_segment > 120.0:
        problems.append("有段落 %.1fs 超过上游 120s" % max_segment)
    if len(spans) < 3:
        problems.append("只切出 %d 段，长音频切片没有生效" % len(spans))

    if args.dry:
        print(json.dumps({"dry": True, "problems": problems}, ensure_ascii=False))
        return 0 if not problems else 1

    home = Path(tempfile.mkdtemp(prefix="cullens-long-home-"))
    target = home / "audio"
    target.mkdir(parents=True, exist_ok=True)
    outcome = audio.transcribe_segments(
        home, {}, merged, key=key, price=asr.resolve_price({}), keep=False,
        target_dir=target, stamp=time.strftime("%Y%m%d-%H%M%S"),
    )

    transcript = normalize(outcome.get("text") or "")
    missing: list[int] = []
    for index in range(1, args.sentences + 1):
        if ("第%d句" % index) not in transcript and ("第%s句" % cn_number(index)) not in transcript:
            missing.append(index)

    report = {
        "ok": bool(outcome.get("ok")),
        "partial": bool(outcome.get("partial")),
        "segments": len(outcome.get("segments") or []),
        "transcribed_seconds": outcome.get("transcribed_seconds"),
        "cost_yuan": outcome.get("cost_yuan"),
        "missing_sentences": missing,
        "cut_in_long_gap": cut_in_gap,
        "problems": problems,
        "error": outcome.get("error"),
        "text_head": (outcome.get("text") or "")[:160],
        "total_elapsed_s": round(time.perf_counter() - started, 1),
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))

    if missing:
        problems.append("缺少 %d 句：%s" % (len(missing), missing[:20]))
    if not outcome.get("ok"):
        problems.append("transcribe_segments 返回 ok=false")
    if not cut_in_gap:
        problems.append("切点没有落在预埋的长停顿里：%s vs [%.2f, %.2f]" % (cut_seconds, gap_start, gap_end))
    return 0 if not problems else 1


if __name__ == "__main__":
    raise SystemExit(main())
