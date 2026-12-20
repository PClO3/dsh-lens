"""dsh-cu-lens · 打字节奏排程（纯标准库，不注入键鼠）。

目标：``type`` 不再整段粘贴，而是按「词块」提交真实 ``KEYEVENTF_UNICODE`` 事件，
节奏可读、速度可调。本模块只算计划；真正的发送在 ``input.py``。

一条计划 = ``[(t_ms, "词块"), ...]``，t 从开始打字起算。

方案（用户 2026-12-12 选定）：
  - ``swift``（默认）：约 90 字/秒，2–5 字一词块，标点换气；
  - ``turbo``：尽量快，约 8000 字/秒，12–24 字一批，几乎不停；
  - ``balanced`` / ``natural`` 保留给需要更慢、更像人的场合。

注意：模块名不能叫 ``typing``，会遮蔽标准库；用 ``typeplan``。
"""
from __future__ import annotations

import random
from dataclasses import dataclass, field

# ---------------------------------------------------------------------------
# 字符分类
# ---------------------------------------------------------------------------

PUNCT_MED = "，、；：,;:"
PUNCT_LONG = "。！？!?…—"
PUNCT_CLOSE = "）】》」』”’)]}"
PUNCT_OPEN = "（【《「『“‘([{"

DEFAULT_PACE = "swift"


def _is_cjk(ch: str) -> bool:
    o = ord(ch)
    return (
        0x3400 <= o <= 0x4DBF
        or 0x4E00 <= o <= 0x9FFF
        or 0xF900 <= o <= 0xFAFF
        or 0x3040 <= o <= 0x30FF
        or 0x20000 <= o <= 0x2EBEF
    )


def _char_kind(ch: str) -> str:
    if ch == "\n":
        return "newline"
    if ch in PUNCT_LONG or ch in PUNCT_MED or ch in PUNCT_CLOSE:
        return "punct"
    if ch in PUNCT_OPEN:
        return "open"
    if ch == " ":
        return "space"
    if _is_cjk(ch):
        return "cjk"
    return "ascii"


def _pause_kind(chunk: str) -> str | None:
    if not chunk:
        return None
    last = chunk[-1]
    if last == "\n":
        return "newline"
    if last in PUNCT_LONG:
        return "long"
    if last in PUNCT_MED:
        return "med"
    if last in PUNCT_CLOSE:
        return "close"
    return None


# ---------------------------------------------------------------------------
# 方案
# ---------------------------------------------------------------------------

@dataclass
class Profile:
    id: str
    name: str
    desc: str
    target_cps: float | None
    start_ms: tuple[float, float]
    settle_ms: tuple[float, float]
    chunk_weights: dict[int, float]
    kind_weight: dict[str, float]
    pause_ms: dict[str, tuple[float, float]]
    pause_prob: dict[str, float]
    pause_scale: float = 1.0
    jitter_sigma: float = 0.30
    micro_prob: float = 0.02
    micro_ms: tuple[float, float] = (25.0, 70.0)
    warmup: float = 1.2
    min_gap_ms: float = 2.0
    max_gap_ms: float = 400.0
    short_after_punct: bool = True

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "desc": self.desc,
            "target_cps": self.target_cps,
            "chunk_weights": {str(k): v for k, v in self.chunk_weights.items()},
            "pause_scale": self.pause_scale,
        }


def make_natural() -> Profile:
    return Profile(
        id="natural", name="拟人慢速",
        desc="1–3 字一提交，逗号真换气，句末停手；比真人快，但没有粘贴感。",
        target_cps=32,
        start_ms=(240, 420), settle_ms=(80, 150),
        chunk_weights={1: 0.20, 2: 0.55, 3: 0.23, 4: 0.02},
        kind_weight={"cjk": 1.0, "ascii": 1.18, "punct": 0.75, "open": 0.85, "newline": 1.3},
        pause_ms={"med": (55, 115), "long": (160, 300), "close": (40, 80), "newline": (80, 140)},
        pause_prob={"med": 0.50, "long": 0.85, "close": 0.40, "newline": 1.0},
        pause_scale=0.80, jitter_sigma=0.34,
        micro_prob=0.020, micro_ms=(40, 110), warmup=1.5,
    )


def make_balanced() -> Profile:
    return Profile(
        id="balanced", name="熟练打字员",
        desc="2–4 字一提交，停顿收短一半；像打字很快的人。",
        target_cps=55,
        start_ms=(170, 300), settle_ms=(70, 130),
        chunk_weights={1: 0.10, 2: 0.42, 3: 0.36, 4: 0.12},
        kind_weight={"cjk": 1.0, "ascii": 1.12, "punct": 0.75, "open": 0.85, "newline": 1.25},
        pause_ms={"med": (45, 90), "long": (120, 210), "close": (30, 60), "newline": (60, 110)},
        pause_prob={"med": 0.45, "long": 0.78, "close": 0.32, "newline": 1.0},
        pause_scale=0.65, jitter_sigma=0.30,
        micro_prob=0.02, micro_ms=(35, 100), warmup=1.35,
    )


def make_swift() -> Profile:
    """用户选定的默认方案：约 90 字/秒。"""
    return Profile(
        id="swift", name="快枪手",
        desc="2–5 字一提交，保留必要换气；1000 字约 11 秒。",
        target_cps=90,
        start_ms=(110, 220), settle_ms=(55, 110),
        chunk_weights={2: 0.30, 3: 0.42, 4: 0.22, 5: 0.06},
        kind_weight={"cjk": 1.0, "ascii": 1.08, "punct": 0.72, "open": 0.85, "newline": 1.2},
        pause_ms={"med": (30, 60), "long": (85, 150), "close": (22, 45), "newline": (45, 80)},
        pause_prob={"med": 0.40, "long": 0.70, "close": 0.28, "newline": 1.0},
        pause_scale=0.55, jitter_sigma=0.26,
        micro_prob=0.015, micro_ms=(25, 70), warmup=1.25,
    )


def make_turbo() -> Profile:
    """尽量快：大词块、几乎不停。目标程序可能来不及消费，丢字就换 swift。"""
    return Profile(
        id="turbo", name="极速",
        desc="12–24 字一批、几乎不停；能多快多快，不保证目标程序全部接收。",
        target_cps=8000,
        start_ms=(5, 25), settle_ms=(5, 20),
        chunk_weights={12: 0.30, 16: 0.45, 24: 0.25},
        kind_weight={"cjk": 1.0, "ascii": 1.0, "punct": 0.7, "open": 0.8, "newline": 1.0},
        pause_ms={"med": (0, 2), "long": (2, 8), "close": (0, 1), "newline": (2, 6)},
        pause_prob={"med": 0.25, "long": 0.45, "close": 0.15, "newline": 0.8},
        pause_scale=1.0, jitter_sigma=0.12,
        micro_prob=0.0, micro_ms=(0, 0), warmup=1.0,
        min_gap_ms=0.0, max_gap_ms=20.0, short_after_punct=False,
    )


PROFILES: dict[str, Profile] = {p().id: p() for p in
                                (make_natural, make_balanced, make_swift, make_turbo)}
PROFILE_IDS = tuple(PROFILES)


def get_profile(pace: str | None = None) -> Profile:
    """取方案；未知名字抛 ValueError（调用方转 bad_args）。"""
    pid = (pace or DEFAULT_PACE).strip().lower()
    profile = PROFILES.get(pid)
    if profile is None:
        raise ValueError(f"未知打字方案 {pid!r}（可选：{', '.join(PROFILE_IDS)}）")
    return profile


# ---------------------------------------------------------------------------
# 切词块
# ---------------------------------------------------------------------------

def split_chunks(text: str, rng: random.Random, weights: dict[int, float],
                 short_after_punct: bool = True) -> list[tuple[str, str]]:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    kinds = [_char_kind(ch) for ch in text]
    sizes = list(weights.keys())
    size_weights = list(weights.values())

    def draw() -> int:
        return int(rng.choices(sizes, weights=size_weights, k=1)[0])

    chunks: list[tuple[str, str]] = []
    buf: list[str] = []
    buf_kind: str | None = None
    target = draw()
    i = 0
    n = len(text)

    def flush() -> None:
        nonlocal buf, buf_kind, target
        if buf:
            chunks.append(("".join(buf), buf_kind or "cjk"))
            buf = []
            buf_kind = None
        target = draw()

    while i < n:
        ch = text[i]
        k = kinds[i]
        if k == "newline":
            flush()
            chunks.append(("\n", "newline"))
            target = 1
            i += 1
            continue
        if k == "punct":
            if buf and len(buf) < 7:
                buf.append(ch)
                flush()
            else:
                flush()
                chunks.append((ch, "punct"))
            target = 1 if short_after_punct else draw()
            i += 1
            continue
        if k == "open":
            flush()
            chunks.append((ch, "open"))
            target = draw()
            i += 1
            continue
        if k == "space":
            if buf:
                buf.append(ch)
                flush()
            i += 1
            continue
        if k == "cjk":
            if buf_kind not in (None, "cjk"):
                flush()
            buf_kind = "cjk"
            buf.append(ch)
            if len(buf) >= target:
                flush()
            i += 1
            continue
        # ascii
        if buf_kind not in (None, "ascii"):
            flush()
        buf_kind = "ascii"
        if ch.isalnum():
            word: list[str] = []
            while i < n and kinds[i] == "ascii" and text[i].isalnum() and len(word) < 8:
                word.append(text[i])
                i += 1
            while i < n and text[i] == " ":
                word.append(" ")
                i += 1
            chunks.append(("".join(word), "ascii"))
            target = draw()
            continue
        chunks.append((ch, "ascii"))
        target = draw()
        i += 1

    flush()
    return chunks


# ---------------------------------------------------------------------------
# 排时间
# ---------------------------------------------------------------------------

@dataclass
class Plan:
    events: list[tuple[int, str]]
    chars: int
    total_ms: int
    typing_ms: int
    start_ms: int
    settle_ms: int
    base_gap_ms: float
    pause_total_ms: int
    chunks: int
    target_total_ms: int
    target_met: bool
    profile: str
    kind_counts: dict[str, int] = field(default_factory=dict)

    @property
    def cps(self) -> float:
        return (self.chars / (self.total_ms / 1000.0)) if self.total_ms else 0.0

    def to_dict(self) -> dict:
        return {
            "profile": self.profile,
            "chars": self.chars,
            "total_ms": self.total_ms,
            "typing_ms": self.typing_ms,
            "start_ms": self.start_ms,
            "settle_ms": self.settle_ms,
            "base_gap_ms": round(self.base_gap_ms, 2),
            "pause_total_ms": self.pause_total_ms,
            "chunks": self.chunks,
            "cps": round(self.cps, 2),
            "target_total_ms": self.target_total_ms,
            "target_met": self.target_met,
            "kind_counts": self.kind_counts,
        }


def build_plan(text: str, profile: Profile, seed: int | None = None,
               target_cps: float | None = None,
               budget_ms: float | None = None) -> Plan:
    """生成提交计划。``target_cps`` / ``budget_ms`` 可覆盖方案默认目标。"""
    rng = random.Random(seed)
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    chunks = split_chunks(normalized, rng, profile.chunk_weights,
                          short_after_punct=profile.short_after_punct)
    chars = len(normalized)

    start = rng.uniform(*profile.start_ms)
    settle = rng.uniform(*profile.settle_ms)
    if normalized.rstrip().endswith(tuple(PUNCT_LONG)):
        settle += rng.uniform(120, 220)

    gaps: list[float] = []
    pauses: list[float] = []
    extras: list[float] = []
    for idx, (chunk, kind) in enumerate(chunks):
        w = profile.kind_weight.get(kind, 1.0) * rng.lognormvariate(0, profile.jitter_sigma)
        w = max(0.45, min(2.2, w))
        if idx < 3:
            w *= profile.warmup
        gaps.append(w)

        p = 0.0
        pk = _pause_kind(chunk)
        if pk and rng.random() <= profile.pause_prob.get(pk, 1.0):
            lo, hi = profile.pause_ms[pk]
            p = max(0.0, rng.uniform(lo, hi) * profile.pause_scale)
        pauses.append(p)

        e = 0.0
        if profile.micro_prob and rng.random() < profile.micro_prob:
            lo, hi = profile.micro_ms
            e = rng.uniform(lo, hi)
        extras.append(e)

    fixed = start + settle
    if len(pauses) > 1:
        fixed += sum(pauses[:-1]) + sum(extras[:-1])
    pause_total = sum(pauses[:-1]) if len(pauses) > 1 else 0.0

    cps = target_cps if target_cps is not None else profile.target_cps
    if budget_ms is not None:
        target_total = float(budget_ms)
    elif cps:
        target_total = chars / float(cps) * 1000.0
    else:
        target_total = fixed + 1000.0

    denom = sum(gaps) or 1.0
    base = (target_total - fixed) / denom
    base = max(profile.min_gap_ms, min(profile.max_gap_ms, base))

    events: list[tuple[int, str]] = []
    t = 0.0
    for idx, (chunk, _kind) in enumerate(chunks):
        if idx == 0:
            t += start
        else:
            t += base * gaps[idx - 1] + pauses[idx - 1] + extras[idx - 1]
        events.append((int(round(t)), chunk))
    typing_ms = events[-1][0] if events else 0
    total = typing_ms + settle

    kinds: dict[str, int] = {}
    for _chunk, kind in chunks:
        kinds[kind] = kinds.get(kind, 0) + 1

    return Plan(
        events=events,
        chars=chars,
        total_ms=int(round(total)),
        typing_ms=int(round(typing_ms)),
        start_ms=int(round(start)),
        settle_ms=int(round(settle)),
        base_gap_ms=base,
        pause_total_ms=int(round(pause_total)),
        chunks=len(chunks),
        target_total_ms=int(round(target_total)),
        target_met=total <= target_total * 1.02,
        profile=profile.id,
        kind_counts=kinds,
    )


__all__ = [
    "Profile", "Plan", "PROFILES", "PROFILE_IDS", "DEFAULT_PACE",
    "get_profile", "split_chunks", "build_plan", "_is_cjk",
]
