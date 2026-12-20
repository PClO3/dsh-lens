"""dsh-cu-lens · 记忆库适配层（PROTOCOL §A.7 / §B）。

v2 实现已迁到 :mod:`memcore`（``engine/memcore.py``）。本模块只保留旧入口与旧常量，
保证 ``import memory``、``memory.MemoryStore``、``memory.run(ctx, args)``、
``memory.SCOPE_RE`` 等既有用法不变。

存储格式、状态推导、检索打分、卡片规则见 ``docs/MEMORY.md``。
"""

from __future__ import annotations

from memcore import (  # noqa: F401
    CARD_MAX_CHARS,
    CARD_MAX_ALLOWED,
    CARD_MIN_CHARS,
    COMPACT_BYTES,
    COMPACT_LINES,
    CORE_MAX_CHARS,
    CORE_MAX_ITEMS,
    DEFAULT_LIMIT,
    DEFAULT_SCOPE,
    KIND_CONF,
    KIND_LABEL,
    KIND_TTL,
    KIND_WEIGHT,
    KINDS,
    MAX_EVIDENCE,
    MAX_LIMIT,
    MAX_TAGS,
    MAX_TEXT,
    MAX_TOPIC,
    MemoryStore,
    SCOPE_DESKTOP,
    SCOPE_GLOBAL,
    SCOPE_RE,
    SOURCES,
    STATUSES,
    SENSITIVE_RE,
    _norm_text,
    _tokenize,
    parse_iso,
    run,
    status_of,
    to_iso,
)

__all__ = [
    "CARD_MAX_CHARS",
    "CARD_MAX_ALLOWED",
    "CARD_MIN_CHARS",
    "COMPACT_BYTES",
    "COMPACT_LINES",
    "CORE_MAX_CHARS",
    "CORE_MAX_ITEMS",
    "DEFAULT_LIMIT",
    "DEFAULT_SCOPE",
    "KINDS",
    "KIND_CONF",
    "KIND_LABEL",
    "KIND_TTL",
    "KIND_WEIGHT",
    "MAX_EVIDENCE",
    "MAX_LIMIT",
    "MAX_TAGS",
    "MAX_TEXT",
    "MAX_TOPIC",
    "MemoryStore",
    "SCOPE_DESKTOP",
    "SCOPE_GLOBAL",
    "SCOPE_RE",
    "SENSITIVE_RE",
    "SOURCES",
    "STATUSES",
    "parse_iso",
    "run",
    "status_of",
    "to_iso",
]
