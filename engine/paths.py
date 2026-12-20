"""cu-lens 引擎的目录布局与快照轮转（PROTOCOL §B ``paths.py``）。

home 布局（所有路径都在 ``<home>`` 之下）::

    <home>/shots/shot-<n>.png        引擎返回给 Node 的展示图（协议固定命名）
    <home>/shots/raw/shot-<n>.png    原图（未标注、未缩放；"原图可另存"）
    <home>/audit/YYYY-MM-DD.jsonl    审计日志
    <home>/tmp/                      临时文件（探针/等待用完即删）
    <home>/sessions/<session>/       会话私有目录（预留）
    <home>/vis.json                  全局视觉比对开关（vis 模块写）
    <home>/memory.jsonl              记忆库（memory 模块写）

轮转策略：shots 最多保留 ``MAX_SHOTS`` 组（展示图 + 原图算一组），
且最老一组超过 ``MAX_SHOT_AGE_HOURS`` 小时即删。清理只动 ``shot-<n>*.png``，
绝不碰其它文件。
"""

from __future__ import annotations

import os
import re
import sys
import time
from pathlib import Path

SHOTS_DIRNAME = "shots"
RAW_DIRNAME = "raw"
AUDIT_DIRNAME = "audit"
TMP_DIRNAME = "tmp"
SESSIONS_DIRNAME = "sessions"

MAX_SHOTS = 200
MAX_SHOT_AGE_HOURS = 8.0

# 展示图 shot-<n>.png；原图 shot-<n>.png（在 raw/ 子目录里，名字相同）。
_SHOT_RE = re.compile(r"^shot-(\d+)\.png$", re.IGNORECASE)


# ---------------------------------------------------------------------------
# home
# ---------------------------------------------------------------------------

def resolve_home(arg_home) -> Path:
    """解析引擎 home：显式参数 > CU_LENS_HOME > $DSH_HOME/storages/cu-lens > ~/.dsh/storages/cu-lens。"""
    if arg_home:
        raw = str(arg_home)
    else:
        raw = os.environ.get("CU_LENS_HOME") or os.environ.get("DSH_CU_LENS_HOME") or ""
    if not raw:
        dsh_home = os.environ.get("DSH_HOME") or ""
        if dsh_home:
            raw = os.path.join(dsh_home, "storages", "cu-lens")
        else:
            raw = os.path.join(os.path.expanduser("~"), ".dsh", "storages", "cu-lens")
    path = Path(os.path.expandvars(os.path.expanduser(raw)))
    if not path.is_absolute():
        path = Path.cwd() / path
    return path.resolve()


def ensure_dirs(home) -> Path:
    """创建 home 的固定子目录（幂等），返回 home。"""
    home = Path(home)
    for directory in (
        home,
        home / SHOTS_DIRNAME,
        home / SHOTS_DIRNAME / RAW_DIRNAME,
        home / AUDIT_DIRNAME,
        home / TMP_DIRNAME,
    ):
        directory.mkdir(parents=True, exist_ok=True)
    return home


def session_dir(home, session) -> Path:
    """会话目录 ``<home>/sessions/<safe session>``（幂等创建）。"""
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(session or "default")).strip("._")
    safe = (safe or "default")[:64]
    directory = Path(home) / SESSIONS_DIRNAME / safe
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def _sub(home, name: str) -> Path:
    directory = Path(home) / name
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def shots_dir(home) -> Path:
    return _sub(home, SHOTS_DIRNAME)


def raw_dir(home) -> Path:
    return _sub(Path(home) / SHOTS_DIRNAME, RAW_DIRNAME)


def audit_dir(home) -> Path:
    return _sub(home, AUDIT_DIRNAME)


def tmp_dir(home) -> Path:
    return _sub(home, TMP_DIRNAME)


def audit_file(home, day=None) -> Path:
    """``<home>/audit/YYYY-MM-DD.jsonl``。"""
    day = day or time.strftime("%Y-%m-%d")
    return audit_dir(home) / ("%s.jsonl" % day)


# ---------------------------------------------------------------------------
# shots
# ---------------------------------------------------------------------------

def shot_paths(home, shot) -> tuple[Path, Path]:
    """返回 ``(raw_path, display_path)``。

    display 是协议里的 ``image.path``（``shots/shot-<shot>.png``），
    raw 是同名原图（``shots/raw/shot-<shot>.png``），便于排查 OCR/标注问题。
    """
    number = int(shot)
    display = shots_dir(home) / ("shot-%d.png" % number)
    raw = raw_dir(home) / ("shot-%d.png" % number)
    return raw, display


def max_shot_number(home) -> int:
    """扫描 shots/ 与 shots/raw/，返回已存在的最大编号（没有则 0）。"""
    best = 0
    for directory in (shots_dir(home), raw_dir(home)):
        try:
            for item in directory.iterdir():
                match = _SHOT_RE.match(item.name)
                if match:
                    best = max(best, int(match.group(1)))
        except OSError:
            continue
    return best


def next_shot_number(home) -> int:
    return max_shot_number(home) + 1


def cleanup_shots(home, max_shots: int = MAX_SHOTS, max_age_hours: float = MAX_SHOT_AGE_HOURS) -> int:
    """轮转清理 shots：最多 ``max_shots`` 组，且丢弃超过 ``max_age_hours`` 的组。

    一组 = 同编号的展示图 + 原图。返回删除的文件数（失败只写 stderr）。
    """
    home = Path(home)
    groups: dict[int, list[Path]] = {}
    for directory in (home / SHOTS_DIRNAME, home / SHOTS_DIRNAME / RAW_DIRNAME):
        try:
            for item in directory.iterdir():
                match = _SHOT_RE.match(item.name)
                if not match:
                    continue
                try:
                    if not item.is_file():
                        continue
                except OSError:
                    continue
                groups.setdefault(int(match.group(1)), []).append(item)
        except OSError:
            continue
    if not groups:
        return 0

    numbers = sorted(groups)
    keep = set(numbers[-max_shots:]) if max_shots and max_shots > 0 else set()
    deadline = None
    if max_age_hours is not None and max_age_hours > 0:
        deadline = time.time() - max_age_hours * 3600.0

    deleted = 0
    for number in numbers:
        files = groups[number]
        try:
            newest = max(item.stat().st_mtime for item in files)
        except OSError:
            newest = 0.0
        if number in keep and (deadline is None or newest >= deadline):
            continue
        for item in files:
            try:
                item.unlink()
                deleted += 1
            except OSError as exc:
                print("[cu-lens][paths] 清理失败 %s: %s" % (item, exc), file=sys.stderr)
    return deleted


__all__ = [
    "SHOTS_DIRNAME", "RAW_DIRNAME", "AUDIT_DIRNAME", "TMP_DIRNAME", "SESSIONS_DIRNAME",
    "MAX_SHOTS", "MAX_SHOT_AGE_HOURS",
    "resolve_home", "ensure_dirs", "session_dir",
    "shots_dir", "raw_dir", "audit_dir", "tmp_dir", "audit_file",
    "shot_paths", "max_shot_number", "next_shot_number", "cleanup_shots",
]
