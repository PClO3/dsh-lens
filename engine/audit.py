"""审计日志（PROTOCOL §B ``audit.py``）。

每条事件一行 JSON，追加写入 ``<home>/audit/YYYY-MM-DD.jsonl``。
写失败只写 stderr，绝不打断引擎动作。
"""

from __future__ import annotations

import json
import sys
from datetime import datetime
from pathlib import Path


class Audit:
    """审计写入器。``append(event)`` 是唯一必需接口。"""

    def __init__(self, home, session: str = "", enabled: bool = True):
        self.home = Path(home)
        self.session = str(session or "")
        self.enabled = bool(enabled)

    # ---------------------------------------------------------------- 路径
    @property
    def directory(self) -> Path:
        return self.home / "audit"

    def path(self, day: str | None = None) -> Path:
        day = day or datetime.now().strftime("%Y-%m-%d")
        return self.directory / ("%s.jsonl" % day)

    # ---------------------------------------------------------------- 写入
    def append(self, event: dict | None = None, **fields) -> Path | None:
        """追加一条事件；返回写入的文件路径（失败返回 None）。

        ``event`` 可以是 dict（推荐）或字符串（会放到 ``event`` 字段）；
        额外的关键字参数会合并进事件（调用方字段优先于 event 里的同名字段）。
        """
        if not self.enabled:
            return None
        payload: dict = {}
        if isinstance(event, dict):
            payload.update(event)
        elif event is not None:
            payload["event"] = str(event)
        payload.update(fields)

        now = datetime.now().astimezone()
        payload.setdefault("ts", now.isoformat(timespec="milliseconds"))
        if self.session and "session" not in payload:
            payload["session"] = self.session

        try:
            path = self.path(now.strftime("%Y-%m-%d"))
            path.parent.mkdir(parents=True, exist_ok=True)
            line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), default=str)
            with open(path, "a", encoding="utf-8", newline="\n") as fh:
                fh.write(line + "\n")
            return path
        except Exception as exc:  # 审计失败不影响主流程
            print("[cu-lens][audit] 写入失败: %s" % exc, file=sys.stderr)
            return None


__all__ = ["Audit"]
