"""dsh-lens · 调用方取消信号（内部协议字段 _cancel_file）。

Node 桥在工具调用被取消（宿主 AbortSignal）时，会创建一个取消文件并把路径通过
args._cancel_file 传给引擎；引擎的长等待/动作/录音轮询这个文件，看到文件就尽快
在安全点返回 cancelled。这样取消不需要杀引擎进程，也不会丢热缓存/状态。

该模块只做纯本地文件存在性检查，不记录审计、不抛异常；没有 _cancel_file 时
checker 返回 None，调用方保持原有行为。
"""

from __future__ import annotations

import os


def cancel_path(args):
    """从请求参数里取内部 _cancel_file 路径；没有/非法返回 None。"""
    if not isinstance(args, dict):
        return None
    raw = args.get("_cancel_file")
    if isinstance(raw, str):
        value = raw.strip()
        if value:
            return value
    return None


def is_cancelled(value):
    """value 可以是 args 字典或路径字符串。"""
    path = value if isinstance(value, str) else cancel_path(value)
    if not path:
        return False
    try:
        return os.path.exists(path)
    except OSError:
        return False


def checker(args):
    """返回无参 check 函数（查取消文件）；没有 _cancel_file 时返回 None。"""
    path = cancel_path(args)
    if not path:
        return None

    def _cancelled():
        try:
            return os.path.exists(path)
        except OSError:
            return False

    return _cancelled


__all__ = ["cancel_path", "is_cancelled", "checker"]
