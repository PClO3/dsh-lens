"""dsh-lens · 鼠标/键盘速度档（v1.10.0 类 Skydive）。

一个全局档位（fast / default / slow），由插件枚举通过环境变量 ``CU_LENS_SPEED`` 传入；
影响鼠标 move 轨迹时长、drag 默认时长、打字默认节奏、以及批量动作之间的最小间隔。
显式传入的 drag duration_ms / type pace / cps 仍优先生效（只改默认值）。

本模块只做配置与换算，不碰键鼠；零第三方依赖。
"""
from __future__ import annotations

import os

SPEEDS = ("fast", "default", "slow")
DEFAULT_SPEED = "default"

_PROFILES = {
    "fast": {
        "name": "fast",
        "label": "快（尽量短，肉眼可能跟不上轨迹）",
        "move_ms": 0,
        "drag_ms": 90,
        "inter_action_ms": 0,
        "type_pace": "turbo",
    },
    "default": {
        "name": "default",
        "label": "默认",
        "move_ms": 25,
        "drag_ms": 300,
        "inter_action_ms": 20,
        "type_pace": "swift",
    },
    "slow": {
        "name": "slow",
        "label": "慢（放慢轨迹便于肉眼跟踪）",
        "move_ms": 160,
        "drag_ms": 700,
        "inter_action_ms": 140,
        "type_pace": "natural",
    },
}


def normalize(value) -> str:
    text = str(value or "").strip().lower()
    if text in SPEEDS:
        return text
    return DEFAULT_SPEED


def resolve(value=None) -> str:
    """显式值优先；否则读环境变量 CU_LENS_SPEED；最后 default。"""
    if value is not None and str(value).strip():
        return normalize(value)
    env = os.environ.get("CU_LENS_SPEED")
    if env is not None and str(env).strip():
        return normalize(env)
    return DEFAULT_SPEED


def profile(speed=None) -> dict:
    return dict(_PROFILES[resolve(speed)])


def all_profiles() -> dict:
    return {name: dict(item) for name, item in _PROFILES.items()}
