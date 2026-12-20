#!/usr/bin/env python3
"""dsh-cu-lens · 记忆库命令行工具（纯标准库，Python 3.10+）。

直接操作 ``<home>/memory.jsonl``，不经过 DSH 宿主，用于装机后冒烟、批量导入
经验种子、以及在没有界面的环境里检查记忆状态。

设计：``docs/MEMORY.md``。

用法::

    python tools/memory_cli.py --home <dir> list
    python tools/memory_cli.py --home <dir> recall 剪贴板 --kind pitfall --json
    python tools/memory_cli.py --home <dir> remember "..." --kind pitfall --scope desktop
    python tools/memory_cli.py --home <dir> confirm m_xxx m_yyy
    python tools/memory_cli.py --home <dir> card --max-chars 700
    python tools/memory_cli.py --home <dir> seed --file fixtures/seed/lens_lessons.json --dry-run

``--home`` 必填（也可用环境变量 ``CU_LENS_HOME``）；工具只读写该目录下的
``memory.jsonl`` / ``memory.card.json`` / ``memory.export.json``。

退出码：0 正常；1 运行错误（记忆库拒绝、文件损坏等）；2 参数错误。
输出中文、无 ANSI 转义。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import unicodedata
from pathlib import Path

# 只写 --home：禁止在 engine/、tools/ 下生成 __pycache__。
sys.dont_write_bytecode = True

_ENGINE_DIR = Path(__file__).resolve().parents[1] / "engine"
if str(_ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(_ENGINE_DIR))

import memcore  # noqa: E402  （路径注入后再导入）

EXIT_OK = 0
EXIT_RUNTIME = 1
EXIT_USAGE = 2


# ---------------------------------------------------------------------------
# argparse 小工具：参数错误统一中文 + 退出码 2
# ---------------------------------------------------------------------------


class ChineseArgumentParser(argparse.ArgumentParser):
    def error(self, message):  # noqa: D401 - argparse 钩子
        usage = self.format_usage().strip()
        if usage.startswith("usage: "):
            usage = "用法：" + usage[len("usage: "):]
        sys.stderr.write(usage + "\n")
        sys.stderr.write("参数错误：%s\n" % message)
        raise SystemExit(EXIT_USAGE)


def _int_range(low, high, name):
    def convert(raw):
        try:
            value = int(raw)
        except (TypeError, ValueError):
            raise argparse.ArgumentTypeError("%s 必须是整数，收到 %r" % (name, raw))
        if value < low or value > high:
            raise argparse.ArgumentTypeError("%s 必须在 %d..%d 之间，收到 %d" % (name, low, high, value))
        return value

    return convert


def _confidence(raw):
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise argparse.ArgumentTypeError("confidence 必须是 0.0..1.0 的数字")
    if not 0.0 <= value <= 1.0:
        raise argparse.ArgumentTypeError("confidence 必须在 0.0..1.0 之间，收到 %s" % raw)
    return value


def _scope_arg(raw):
    value = str(raw).strip()
    if not memcore.SCOPE_RE.match(value):
        raise argparse.ArgumentTypeError(
            "scope 必须是 global/desktop/app-xxx，收到 %r" % raw
        )
    return value


def _iso_time(raw):
    if memcore.parse_iso(raw) is None:
        raise argparse.ArgumentTypeError("时间必须是 ISO 8601 字符串，收到 %r" % raw)
    return raw


def _split_list(raw):
    """``a,b`` / ``a`` → ``["a","b"]``；空串 → ``[]``。"""
    if raw is None:
        return []
    if isinstance(raw, (list, tuple)):
        items = []
        for piece in raw:
            items.extend(_split_list(piece))
        return items
    return [piece.strip() for piece in str(raw).split(",") if piece.strip()]


def _add_home(parser):
    parser.add_argument(
        "--home",
        default=argparse.SUPPRESS,
        metavar="DIR",
        help="记忆库目录（必填；也可用 CU_LENS_HOME）",
    )


# ---------------------------------------------------------------------------
# 输出
# ---------------------------------------------------------------------------


def _display_width(text):
    width = 0
    for char in str(text):
        width += 2 if unicodedata.east_asian_width(char) in ("W", "F", "A") else 1
    return width


def _pad(text, width):
    text = str(text)
    pad = width - _display_width(text)
    return text + " " * (pad if pad > 0 else 1)


def _short(text, limit=80):
    text = str(text).replace("\n", " ").strip()
    if len(text) <= limit:
        return text
    return text[: max(1, limit - 1)] + "…"


def _print_json(value):
    sys.stdout.write(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def _fail(message):
    sys.stderr.write("错误：%s\n" % message)
    return EXIT_RUNTIME


# ---------------------------------------------------------------------------
# 命令
# ---------------------------------------------------------------------------


def cmd_list(store, args):
    data = store.list()
    if args.json:
        _print_json(data)
        return EXIT_OK
    sys.stdout.write("总数：%d\n" % data["total"])
    sys.stdout.write("按状态：\n")
    for item in data["statuses"]:
        sys.stdout.write("  %-8s %d\n" % (item["status"], item["count"]))
    sys.stdout.write("按类型：\n")
    if not data["kinds"]:
        sys.stdout.write("  （空）\n")
    for item in data["kinds"]:
        sys.stdout.write("  %-14s %d\n" % (item["kind"], item["count"]))
    sys.stdout.write("按范围：\n")
    if not data["scopes"]:
        sys.stdout.write("  （空）\n")
    for item in data["scopes"]:
        sys.stdout.write("  %-20s %d\n" % (item["scope"], item["count"]))
    sys.stdout.write("文件：%s\n" % store.path)
    return EXIT_OK


def _recall_kind(value):
    kinds = _split_list(value)
    for kind in kinds:
        if kind not in memcore.KINDS:
            raise argparse.ArgumentTypeError(
                "kind 必须是 %s 之一，收到 %r" % ("/".join(memcore.KINDS), kind)
            )
    return kinds


def cmd_recall(store, args):
    kind = args.kind
    if kind:
        kind = kind[0] if len(kind) == 1 else kind
    data = store.recall(
        query=args.query or "",
        scope=args.scope,
        kind=kind,
        status=args.status,
        include_expired=args.include_expired,
        include_retired=args.include_retired,
        limit=args.limit,
        useful=args.useful,
    )
    if args.json:
        _print_json(data)
        return EXIT_OK
    entries = data["entries"]
    sys.stdout.write("命中 %d 条（候选 %d 条）\n" % (data["count"], data["total"]))
    if not entries:
        return EXIT_OK
    header = (
        _pad("id", 24)
        + _pad("类型", 14)
        + _pad("状态", 9)
        + _pad("分数", 7)
        + "文本"
    )
    sys.stdout.write(header + "\n")
    sys.stdout.write("-" * 72 + "\n")
    for entry in entries:
        score = entry.get("score")
        score_text = "-" if score is None else ("%.3f" % float(score))
        flags = []
        if entry.get("stale"):
            flags.append("待确认")
        expires = entry.get("expires_in_days")
        if expires is not None:
            flags.append("剩 %d 天" % int(expires))
        marker = ("（%s）" % "，".join(flags)) if flags else ""
        sys.stdout.write(
            _pad(entry.get("id", ""), 24)
            + _pad(entry.get("kind", ""), 14)
            + _pad(entry.get("status", ""), 9)
            + _pad(score_text, 7)
            + _short(entry.get("text", "")) + marker + "\n"
        )
    return EXIT_OK


def _remember_kwargs(args):
    kwargs = {
        "text": args.text,
        "scope": args.scope,
        "tags": _split_list(args.tags),
        "kind": args.kind,
        "topic": args.topic,
        "supersedes": _split_list(args.supersedes),
        "ttl_days": args.ttl_days,
        "valid_from": args.valid_from,
        "valid_until": args.valid_until,
        "confidence": args.confidence,
        "source": args.source,
        "wrong": args.wrong,
        "right": args.right,
        "trigger": args.trigger,
        "evidence_note": args.evidence_note,
        # 仅 CLI 暴露的放行开关；False 时不传给引擎（保持默认拦截行为）。
        "allow_sensitive": True if args.allow_sensitive else None,
    }
    return {key: value for key, value in kwargs.items() if value is not None}


def cmd_remember(store, args):
    result = store.remember(**_remember_kwargs(args))
    if args.json:
        _print_json(result)
        return EXIT_OK
    if result.get("merged"):
        sys.stdout.write(
            "已合并到已有记忆 [%s] id=%s（observed=%s）\n"
            % (result.get("kind"), result.get("id"), result.get("observed"))
        )
    else:
        sys.stdout.write(
            "已记住 [%s] id=%s scope=%s\n"
            % (result.get("kind"), result.get("id"), result.get("scope"))
        )
    if result.get("expires_at"):
        sys.stdout.write("有效期至：%s\n" % result["expires_at"])
    if result.get("superseded"):
        sys.stdout.write("已取代：%s\n" % ", ".join(result["superseded"]))
    if result.get("missing_supersedes"):
        sys.stdout.write("未找到的 supersedes：%s\n" % ", ".join(result["missing_supersedes"]))
    for conflict in result.get("conflicts") or []:
        sys.stdout.write(
            "相似条目提示：%s（相似度 %.2f）%s\n"
            % (conflict.get("id"), float(conflict.get("score") or 0.0), _short(conflict.get("text"), 60))
        )
    if result.get("warnings"):
        sys.stdout.write("提醒：%s（未阻断写入）\n" % ", ".join(result["warnings"]))
    return EXIT_OK


def cmd_confirm(store, args):
    result = store.confirm(args.ids)
    if args.json:
        _print_json(result)
        return EXIT_OK
    sys.stdout.write("已确认 %d 条" % len(result.get("confirmed") or []))
    if result.get("confirmed"):
        sys.stdout.write("：%s" % ", ".join(result["confirmed"]))
    sys.stdout.write("\n")
    for key, label in (("missing", "不存在"), ("not_confirmable", "不可确认（已取代/已停用）")):
        values = result.get(key) or []
        if values:
            sys.stdout.write("%s：%s\n" % (label, ", ".join(values)))
    return EXIT_OK


def cmd_retire(store, args):
    result = store.retire(args.id, args.reason)
    if args.json:
        _print_json(result)
        return EXIT_OK
    if result.get("retired"):
        sys.stdout.write("已停用 id=%s（原因：%s）\n" % (result.get("id"), result.get("reason")))
    else:
        sys.stdout.write("没有找到 id=%s，未做修改\n" % result.get("id"))
    return EXIT_OK


def cmd_forget(store, args):
    result = store.forget(args.id)
    if args.json:
        _print_json(result)
        return EXIT_OK
    if result.get("deleted"):
        sys.stdout.write("已删除 id=%s\n" % result.get("id"))
    else:
        sys.stdout.write("没有找到 id=%s，未做修改\n" % result.get("id"))
    for orphan in result.get("orphaned") or []:
        sys.stdout.write("取代链已修正（仍为 retired）：%s\n" % orphan)
    return EXIT_OK


def cmd_card(store, args):
    data = store.card(max_chars=args.max_chars)
    if args.json:
        _print_json(data)
        return EXIT_OK
    text = data.get("text") or ""
    if not text:
        sys.stdout.write("（卡片为空：没有满足信任条件的 active 条目）\n")
    else:
        sys.stdout.write(text + "\n")
    sys.stdout.write(
        "（max_chars=%s，长度=%d，文件=%s）\n"
        % (data.get("max_chars"), len(text), store.card_path)
    )
    return EXIT_OK


def cmd_maintain(store, args):
    result = store.maintain()
    if args.json:
        _print_json(result)
        return EXIT_OK
    sys.stdout.write(
        "维护完成：行数 %s → %s，重写=%s，坏行=%s\n"
        % (
            result.get("lines_before"),
            result.get("lines_after"),
            "是" if result.get("rewritten") else "否",
            result.get("bad_lines"),
        )
    )
    counts = result.get("counts") or {}
    sys.stdout.write(
        "总 %s（active %s / stale %s / expired %s / retired %s）\n"
        % (
            counts.get("total"),
            counts.get("active"),
            counts.get("stale"),
            counts.get("expired"),
            counts.get("retired"),
        )
    )
    return EXIT_OK


def cmd_export(store, args):
    result = store.export()
    if args.json:
        _print_json(result)
        return EXIT_OK
    sys.stdout.write("已导出 %s 条到 %s\n" % (result.get("count"), result.get("path")))
    return EXIT_OK


# ---------------------------------------------------------------------------
# seed
# ---------------------------------------------------------------------------

_SEED_KEYS = (
    "text",
    "kind",
    "scope",
    "tags",
    "source",
    "confidence",
    "wrong",
    "right",
    "trigger",
    "topic",
    "ttl_days",
    "valid_from",
    "valid_until",
    "evidence_note",
    "supersedes",
)


def _seed_problem(item):
    """种子条目静态校验；返回中文错误或 ``None``。"""
    if not isinstance(item, dict):
        return "条目必须是 JSON 对象"
    text = item.get("text")
    if not isinstance(text, str) or not text.strip():
        return "缺少非空 text"
    kind = item.get("kind", "note")
    if kind not in memcore.KINDS:
        return "kind 非法：%r" % (kind,)
    scope = item.get("scope", memcore.DEFAULT_SCOPE)
    if not isinstance(scope, str) or not memcore.SCOPE_RE.match(scope):
        return "scope 非法：%r" % (scope,)
    source = item.get("source")
    if source is not None and source not in memcore.SOURCES:
        return "source 非法：%r" % (source,)
    confidence = item.get("confidence")
    if confidence is not None:
        if isinstance(confidence, bool) or not isinstance(confidence, (int, float)):
            return "confidence 必须是数字"
        if not 0.0 <= float(confidence) <= 1.0:
            return "confidence 超出 0.0..1.0"
    ttl = item.get("ttl_days")
    if ttl is not None:
        if isinstance(ttl, bool) or not isinstance(ttl, int):
            return "ttl_days 必须是整数"
        if not 1 <= ttl <= 3650:
            return "ttl_days 超出 1..3650"
    valid_from = item.get("valid_from")
    if valid_from is not None and memcore.parse_iso(valid_from) is None:
        return "valid_from 不是 ISO 8601 时间"
    valid_until = item.get("valid_until")
    if valid_until is not None and memcore.parse_iso(valid_until) is None:
        return "valid_until 不是 ISO 8601 时间"
    evidence_note = item.get("evidence_note")
    if evidence_note is not None and (
        not isinstance(evidence_note, str) or not evidence_note.strip()
    ):
        return "evidence_note 必须是非空字符串"
    tags = item.get("tags")
    if tags is not None and (
        not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags)
    ):
        return "tags 必须是字符串数组"
    if kind == "misconception":
        if not isinstance(item.get("wrong"), str) or not item.get("wrong", "").strip():
            return "misconception 缺少 wrong"
        if not isinstance(item.get("right"), str) or not item.get("right", "").strip():
            return "misconception 缺少 right"
    return None


def _seed_kwargs(item):
    kwargs = {}
    for key in _SEED_KEYS:
        value = item.get(key)
        if value is not None:
            kwargs[key] = value
    return kwargs


def cmd_seed(store, args):
    path = Path(args.file)
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        return _fail("读不到种子文件 %s：%s" % (path, exc))
    try:
        items = json.loads(raw)
    except ValueError as exc:
        return _fail("种子文件不是合法 JSON：%s" % exc)
    if not isinstance(items, list):
        return _fail("种子文件顶层必须是数组")

    ok = skipped = failed = 0
    for index, item in enumerate(items, start=1):
        label = "第 %d 条" % index
        problem = _seed_problem(item)
        if problem is not None:
            failed += 1
            sys.stderr.write("%s 失败：%s\n" % (label, problem))
            continue
        if args.dry_run:
            sys.stdout.write(
                "%s 将写入 [%s/%s] %s\n"
                % (
                    label,
                    item.get("kind", "note"),
                    item.get("scope", memcore.DEFAULT_SCOPE),
                    _short(item.get("text", "")),
                )
            )
            ok += 1
            continue
        if store is None:
            return _fail("内部错误：非 dry-run 的 seed 缺少记忆库")
        try:
            result = store.remember(**_seed_kwargs(item))
        except ValueError as exc:
            failed += 1
            sys.stderr.write("%s 失败：%s\n" % (label, exc))
            continue
        except Exception as exc:  # noqa: BLE001 - 单条失败不中断整批
            failed += 1
            sys.stderr.write("%s 失败：%s\n" % (label, exc))
            continue
        if result.get("merged"):
            skipped += 1
            sys.stdout.write("%s 已存在，合并到 %s\n" % (label, result.get("id")))
        else:
            ok += 1
            sys.stdout.write("%s 写入 %s\n" % (label, result.get("id")))

    verb = "将写入" if args.dry_run else "成功"
    sys.stdout.write(
        "%s %d 条 / 跳过 %d 条 / 失败 %d 条（共 %d 条）\n"
        % (verb, ok, skipped, failed, len(items))
    )
    return EXIT_OK if failed == 0 else EXIT_RUNTIME


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------


def build_parser():
    parser = ChineseArgumentParser(
        prog="memory_cli.py",
        description="dsh-cu-lens 记忆库命令行工具（只操作 --home 目录）",
        epilog="remember 的写入参数：--valid-from / --valid-until / --evidence-note / "
               "--allow-sensitive（仅 CLI 提供）等，详见 remember --help。",
    )
    _add_home(parser)
    subparsers = parser.add_subparsers(dest="command", metavar="命令")

    def sub(name, help_text, func):
        child = subparsers.add_parser(name, help=help_text, description=help_text)
        _add_home(child)
        child.set_defaults(func=func)
        return child

    p = sub("list", "列出总数与按 kind/status/scope 分布", cmd_list)
    p.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub("recall", "按关键词召回记忆", cmd_recall)
    p.add_argument("query", nargs="?", default="", help="查询词（省略则按新鲜度/类型排序）")
    p.add_argument("--scope", default=None, type=_scope_arg, help="精确范围：global/desktop/app-xxx")
    p.add_argument("--kind", default=None, type=_recall_kind, help="类型，可用逗号分隔多个")
    p.add_argument("--status", default=None, choices=memcore.STATUSES, help="只看某个状态")
    p.add_argument("--limit", default=memcore.DEFAULT_LIMIT, type=_int_range(1, 100, "limit"))
    p.add_argument("--include-expired", action="store_true", help="包含已过期条目")
    p.add_argument("--include-retired", action="store_true", help="包含已停用/被取代条目")
    p.add_argument("--useful", action="store_true", help="标记本次命中为有用（uses+1）")
    p.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub("remember", "写入一条记忆", cmd_remember)
    p.add_argument("text", help="记忆正文")
    p.add_argument("--kind", default=None, choices=memcore.KINDS, help="记忆类型（默认 note）")
    p.add_argument("--scope", default=None, type=_scope_arg, help="范围（默认 global）")
    p.add_argument("--tags", default=None, help="标签，逗号分隔")
    p.add_argument("--topic", default=None, help="稳定主题键（同 topic 的新条目自动取代旧条目）")
    p.add_argument("--ttl-days", dest="ttl_days", default=None, type=_int_range(1, 3650, "ttl_days"))
    p.add_argument("--valid-from", dest="valid_from", default=None, type=_iso_time,
                   help="事实开始成立的 ISO 8601 时间（默认=创建时间，可写过去的时间）")
    p.add_argument("--valid-until", dest="valid_until", default=None, type=_iso_time, help="硬有效期（ISO 8601）")
    p.add_argument("--evidence-note", dest="evidence_note", default=None,
                   help="证据备注（追加到 evidence 列表，如「用户 12-10 纠正」）")
    p.add_argument("--allow-sensitive", dest="allow_sensitive", action="store_true",
                   help="显式放行敏感词（仅 CLI 提供；模型工具没有此参数）")
    p.add_argument("--source", default=None, choices=memcore.SOURCES, help="来源（默认 tool）")
    p.add_argument("--confidence", default=None, type=_confidence, help="置信度 0.0..1.0")
    p.add_argument("--supersedes", default=None, help="要取代的 id，逗号分隔")
    p.add_argument("--wrong", default=None, help="误解：以前以为的内容")
    p.add_argument("--right", default=None, help="误解：实际正确的内容")
    p.add_argument("--trigger", default=None, help="procedure 的触发条件")
    p.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub("confirm", "把条目重新确认为 active（activity 顺带续期）", cmd_confirm)
    p.add_argument("ids", nargs="+", metavar="id", help="一个或多个记忆 id")
    p.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub("retire", "软删除（保留历史，可被 include-retired 查到）", cmd_retire)
    p.add_argument("id", help="记忆 id")
    p.add_argument("--reason", default=None, help="停用原因")
    p.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub("forget", "硬删除一条记忆", cmd_forget)
    p.add_argument("id", help="记忆 id")
    p.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub("card", "生成/查看给系统提示用的记忆卡片", cmd_card)
    p.add_argument("--max-chars", dest="max_chars", default=memcore.CARD_MAX_CHARS,
                   type=_int_range(memcore.CARD_MIN_CHARS, memcore.CARD_MAX_ALLOWED, "max_chars"))
    p.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub("maintain", "压实/升级为 v2 并重建卡片", cmd_maintain)
    p.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub("export", "导出到 <home>/memory.export.json", cmd_export)
    p.add_argument("--json", action="store_true", help="输出 JSON")

    p = sub("seed", "从 JSON 数组批量导入经验种子", cmd_seed)
    p.add_argument("--file", required=True, help="种子 JSON 文件路径")
    p.add_argument("--dry-run", dest="dry_run", action="store_true", help="只校验并打印将写入的内容")
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "command", None):
        parser.error("缺少命令（可选：list/recall/remember/confirm/retire/forget/card/maintain/export/seed）")

    home = getattr(args, "home", None) or os.environ.get("CU_LENS_HOME")
    if not home or not str(home).strip():
        parser.error("缺少 --home（或用环境变量 CU_LENS_HOME 指定记忆库目录）")
    home_path = Path(str(home).strip()).expanduser()
    if not home_path.is_absolute():
        home_path = (Path.cwd() / home_path).resolve()

    try:
        if args.command == "seed" and args.dry_run:
            # dry-run 不构造 MemoryStore，避免在 --home 里建目录/卡片。
            return int(cmd_seed(None, args))
        store = memcore.MemoryStore(home_path)
        return int(args.func(store, args))
    except SystemExit:
        raise
    except ValueError as exc:
        return _fail(str(exc))
    except OSError as exc:
        return _fail("文件操作失败：%s" % exc)
    except Exception as exc:  # noqa: BLE001 - CLI 最外层兜底，绝不打印 traceback
        return _fail("%s: %s" % (type(exc).__name__, exc))


if __name__ == "__main__":
    raise SystemExit(main())
