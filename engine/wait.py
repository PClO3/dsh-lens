"""dsh-cu-lens · 等待条件（PROTOCOL §A.4 / §B）。

``run(ctx, args)`` 在**引擎进程内**轮询，命中返回 ``ok:true``；超时返回
``{"ok":false,"timeout":true,"error":{"code":"timeout"}}``，**绝不抛异常**
（参数错误仍是 ``ValueError``，由 server 转 ``bad_args``）。

支持的 condition
----------------
- ``text``   : capture + OCR + find.search；``text_state=appear|disappear|gone``（默认 appear）。
- ``window`` : win32.find_window(title_contains=...)，出现/消失。
- ``pixel``  : 读屏幕像素（可传 region 取平均色），按 ``tolerance``（0..255，切比雪夫距离）比较。
- ``change`` : 与第一帧快照比，变化比 >= ``threshold``（默认 0.01）即命中。
- ``stable`` : 连续 3 次相邻帧变化比 < ``threshold``（默认 0.002）即命中。
- ``file``   : ``file_state=appear|disappear|gone``（默认 appear）。

``text_state`` / ``window_state`` / ``file_state`` 词表统一（R1-12）：
``appear|disappear|gone``，``gone`` 与 ``disappear`` 等价，``act.expect`` 同一套写法。
- ``time``   : 只睡 ``timeout_ms``，返回 ``matched:true``（不是超时）。

``timeout_ms`` 必填，1..1200000；``interval_ms`` 默认 300（夹到 200..2000）。
"""

from __future__ import annotations

import os
import tempfile
import time
from pathlib import Path

CONDITIONS = ("text", "window", "pixel", "change", "file", "time", "stable")
MIN_TIMEOUT_MS = 1
MAX_TIMEOUT_MS = 1_200_000
DEFAULT_INTERVAL_MS = 300
MIN_INTERVAL_MS = 200
MAX_INTERVAL_MS = 2000
DEFAULT_TOLERANCE = 12
DEFAULT_CHANGE_THRESHOLD = 0.01
DEFAULT_STABLE_THRESHOLD = 0.002
STABLE_STREAK = 3

# 测试注入点：name -> 冒充模块（生产为空）
_overrides = {}

# 可被测试替换的时钟/睡眠（生产就是 time.sleep / time.monotonic）
_sleep = time.sleep
_now = time.monotonic


class WaitArgumentError(ValueError):
    """参数不合法；server 应转成 ``bad_args``。"""


# ---------------------------------------------------------------- 小工具

# 状态词表（R1-12 统一）：appear|disappear|gone；gone 与 disappear 等价。
STATE_ALIASES = ("appear", "disappear", "gone")


def _normalize_state(state, key: str) -> str:
    """把 ``appear|disappear|gone`` 归一成 ``appear|disappear``（非法值抛参数错）。"""
    if state not in STATE_ALIASES:
        raise WaitArgumentError(
            "%s 必须是 appear/disappear/gone（gone 与 disappear 等价，收到 %r）"
            % (key, state)
        )
    return "appear" if state == "appear" else "disappear"

def _dep(name):
    if name in _overrides:
        return _overrides[name]
    import importlib

    return importlib.import_module(name)


def _attr(obj, name, default=None):
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _error_info(exc):
    code = getattr(exc, "code", None) or type(exc).__name__
    message = getattr(exc, "message", None) or str(exc) or code
    return {"code": code, "message": message}


def _elapsed_ms(start):
    return int(round((_now() - start) * 1000.0))


def _require_int(args, key, minimum, maximum, default=None):
    if key not in args or args[key] is None:
        if default is not None:
            return int(default)
        raise WaitArgumentError("缺少必填参数 %s" % key)
    value = args[key]
    if isinstance(value, bool):
        raise WaitArgumentError("%s 必须是整数" % key)
    try:
        value = int(value)
    except (TypeError, ValueError) as exc:
        raise WaitArgumentError("%s 必须是整数" % key) from exc
    if not (minimum <= value <= maximum):
        raise WaitArgumentError("%s 必须在 %d..%d，收到 %d" % (key, minimum, maximum, value))
    return value


def _optional_float(args, key, default, minimum=0.0, maximum=1.0):
    if key not in args or args[key] is None:
        return float(default)
    value = args[key]
    if isinstance(value, bool):
        raise WaitArgumentError("%s 必须是数字" % key)
    try:
        value = float(value)
    except (TypeError, ValueError) as exc:
        raise WaitArgumentError("%s 必须是数字" % key) from exc
    if not (minimum <= value <= maximum):
        raise WaitArgumentError("%s 必须在 %s..%s，收到 %r" % (key, minimum, maximum, value))
    return value


def _interval_ms(args):
    if "interval_ms" not in args or args["interval_ms"] is None:
        return DEFAULT_INTERVAL_MS
    value = args["interval_ms"]
    if isinstance(value, bool):
        raise WaitArgumentError("interval_ms 必须是整数")
    try:
        value = int(value)
    except (TypeError, ValueError) as exc:
        raise WaitArgumentError("interval_ms 必须是整数") from exc
    return max(MIN_INTERVAL_MS, min(MAX_INTERVAL_MS, value))


def _region(args):
    value = args.get("region")
    if value is None:
        return None
    if not isinstance(value, dict):
        raise WaitArgumentError("region 必须是 {x,y,w,h}")
    try:
        rect = {
            "x": int(value.get("x", 0)),
            "y": int(value.get("y", 0)),
            "w": int(value.get("w", 0)),
            "h": int(value.get("h", 0)),
        }
    except (TypeError, ValueError) as exc:
        raise WaitArgumentError("region 的 x/y/w/h 必须是整数") from exc
    if rect["w"] <= 0 or rect["h"] <= 0:
        raise WaitArgumentError("region 的 w/h 必须 > 0")
    return rect


def _hex_to_rgb(value):
    if not isinstance(value, str):
        raise WaitArgumentError("pixel 条件需要 color=#rrggbb")
    text = value.strip().lstrip("#")
    if len(text) == 3:
        text = "".join(ch * 2 for ch in text)
    if len(text) != 6:
        raise WaitArgumentError("color 必须是 #rrggbb，收到 %r" % (value,))
    try:
        return tuple(int(text[i:i + 2], 16) for i in (0, 2, 4))
    except ValueError as exc:
        raise WaitArgumentError("color 必须是 #rrggbb，收到 %r" % (value,)) from exc


def _color_hex(rgb):
    return "#%02x%02x%02x" % tuple(int(max(0, min(255, c))) for c in rgb[:3])


def _screen_info():
    try:
        win32 = _dep("win32")
        return win32.screen_info()
    except Exception:
        return None


def _tmp_dir(ctx):
    home = getattr(ctx, "home", None)
    if home is None:
        return Path(tempfile.gettempdir()) / "cu-lens-wait"
    d = Path(home) / "tmp"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _save_temp_png(ctx, image):
    fd, name = tempfile.mkstemp(prefix="wait-", suffix=".png", dir=str(_tmp_dir(ctx)))
    os.close(fd)
    path = Path(name)
    try:
        image.save(str(path), format="PNG")
    except Exception:
        try:
            path.unlink()
        except OSError:
            pass
        raise
    return path


def _safe_unlink(path):
    try:
        Path(path).unlink()
    except OSError:
        pass


def _grab(ctx, target="foreground", window=None, region=None):
    capture = _dep("capture")
    if not hasattr(capture, "grab"):
        raise RuntimeError("capture 模块缺少 grab()")
    try:
        grab = capture.grab(target, window, region, False, _screen_info())
    except TypeError:
        grab = capture.grab(target, window, region)
    image = _attr(grab, "image")
    if image is None:
        raise RuntimeError("截图失败：capture.grab 未返回 image")
    return grab, image


def _ocr_lang(ctx, args):
    """显式 ocr_lang 优先；否则用引擎配置里的 ocrLang（CU_LENS_OCR_LANG 已接进 config）。"""
    lang = args.get("ocr_lang")
    if lang:
        return str(lang)
    cfg = getattr(ctx, "config", None)
    if isinstance(cfg, dict):
        value = cfg.get("ocrLang") or cfg.get("ocr_lang")
        if value:
            return str(value)
    return None


def _ocr_lines(ctx, png_path, lang=None):
    client = getattr(ctx, "ocr", None)
    if client is None or not hasattr(client, "recognize"):
        raise RuntimeError("OCR 客户端不可用")
    if lang:
        try:
            res = client.recognize(str(png_path), lang=lang)
        except TypeError:
            res = client.recognize(str(png_path))
    else:
        res = client.recognize(str(png_path))
    if isinstance(res, dict):
        if res.get("ok") is False:
            raise RuntimeError(res.get("error") or res.get("message") or "OCR 不可用")
        return list(res.get("lines") or [])
    if isinstance(res, (list, tuple)):
        return list(res)
    raise RuntimeError("OCR 返回格式不认识: %s" % type(res).__name__)


def _find_search(lines, query, limit=5):
    find = _dep("find")
    if not hasattr(find, "search"):
        raise RuntimeError("find 模块缺少 search()")
    try:
        return find.search(lines, query, limit=limit) or []
    except TypeError:
        return find.search(lines, query) or []


def _avg_rgb(image):
    try:
        import numpy as np

        arr = np.asarray(image.convert("RGB"), dtype=np.float64).reshape(-1, 3)
        return tuple(int(round(v)) for v in arr.mean(axis=0))
    except Exception:
        from PIL import ImageStat

        stat = ImageStat.Stat(image.convert("RGB"))
        return tuple(int(round(v)) for v in stat.mean[:3])


# ---------------------------------------------------------------- 条件实现

def _init_state(condition, args):
    """在开始轮询前把该条件的参数全部校验一遍，避免轮询到一半才发现参数错。"""
    if condition == "text":
        query = args.get("text")
        if not isinstance(query, str) or not query.strip():
            raise WaitArgumentError("text 条件需要非空 text")
        state = _normalize_state(args.get("text_state") or "appear", "text_state")
        return {"query": query, "state": state}
    if condition == "window":
        title = args.get("window_title_contains")
        if not isinstance(title, str) or not title.strip():
            raise WaitArgumentError("window 条件需要非空 window_title_contains")
        state = args.get("window_state") or "appear"
        # 旧写法保留：title/exists ≡ appear，closed ≡ disappear。
        if state in ("title", "exists", "closed"):
            state = "appear" if state in ("title", "exists") else "disappear"
        state = _normalize_state(state, "window_state")
        return {"title": title, "state": state}
    if condition == "pixel":
        x = _require_int(args, "x", -2_000_000, 2_000_000)
        y = _require_int(args, "y", -2_000_000, 2_000_000)
        expected = _hex_to_rgb(args.get("color"))
        tolerance = _require_int(
            args, "tolerance", 0, 255, default=DEFAULT_TOLERANCE
        )
        return {"x": x, "y": y, "expected": expected, "tolerance": tolerance,
                "region": _region(args)}
    if condition == "change":
        return {"baseline": None,
                "threshold": _optional_float(args, "threshold", DEFAULT_CHANGE_THRESHOLD),
                "region": _region(args)}
    if condition == "stable":
        return {"prev": None, "streak": 0,
                "threshold": _optional_float(args, "threshold", DEFAULT_STABLE_THRESHOLD),
                "region": _region(args)}
    if condition == "file":
        path = args.get("path")
        if not isinstance(path, str) or not path.strip():
            raise WaitArgumentError("file 条件需要非空 path")
        state = _normalize_state(args.get("file_state") or "appear", "file_state")
        expanded = os.path.expandvars(os.path.expanduser(path))
        return {"path": Path(expanded).absolute(), "state": state}
    if condition == "time":
        return {}
    raise WaitArgumentError("不支持的 condition: %r" % (condition,))


def _check(ctx, args, condition, state):
    if condition == "text":
        _grab_obj, image = _grab(ctx, args.get("target") or "foreground", args.get("window"))
        png = _save_temp_png(ctx, image)
        try:
            lines = _ocr_lines(ctx, png, _ocr_lang(ctx, args))
        finally:
            _safe_unlink(png)
        matches = _find_search(lines, state["query"])
        found = bool(matches)
        hit = found if state["state"] == "appear" else not found
        return hit, {
            "condition": "text",
            "text": state["query"],
            "text_state": state["state"],
            "found": found,
            "matches": matches[:5],
            "ocr_lines": len(lines),
        }

    if condition == "window":
        win32 = _dep("win32")
        if not hasattr(win32, "find_window"):
            raise RuntimeError("win32 模块缺少 find_window()")
        try:
            info = win32.find_window(title_contains=state["title"])
        except TypeError:
            info = win32.find_window(title_contains=state["title"], hwnd=None, pid=None)
        found = info is not None
        hit = found if state["state"] == "appear" else not found
        detail = {
            "condition": "window",
            "title_contains": state["title"],
            "window_state": state["state"],
            "found": found,
        }
        if found and isinstance(info, (dict, object)):
            detail["window"] = {
                "hwnd": _attr(info, "hwnd"),
                "title": _attr(info, "title"),
                "process": _attr(info, "process") or _attr(info, "process_name"),
            }
        return hit, detail

    if condition == "pixel":
        x, y = state["x"], state["y"]
        region = state["region"]
        if region is not None:
            _grab_obj, image = _grab(ctx, "screen", None, region)
            rgb = _avg_rgb(image)
            detail_region = region
        else:
            _grab_obj, image = _grab(ctx, "screen", None, {"x": x, "y": y, "w": 1, "h": 1})
            try:
                rgb = tuple(int(v) for v in image.convert("RGB").getpixel((0, 0))[:3])
            except Exception as exc:
                raise RuntimeError("读取像素失败: %s" % exc) from exc
            detail_region = {"x": x, "y": y, "w": 1, "h": 1}
        dist = max(abs(rgb[i] - state["expected"][i]) for i in range(3))
        hit = dist <= state["tolerance"]
        return hit, {
            "condition": "pixel",
            "x": x,
            "y": y,
            "color": _color_hex(rgb),
            "rgb": list(rgb),
            "expected": _color_hex(state["expected"]),
            "expected_rgb": list(state["expected"]),
            "tolerance": state["tolerance"],
            "distance": dist,
            "region": detail_region,
            "average": region is not None,
        }

    if condition == "change":
        _grab_obj, image = _grab(
            ctx, args.get("target") or "foreground", args.get("window"), state["region"]
        )
        vis = _dep("vis")
        snapshot = vis.capture_snapshot(image)
        if state["baseline"] is None:
            state["baseline"] = snapshot
            return False, {"condition": "change", "armed": True, "ratio": 0.0,
                           "threshold": state["threshold"]}
        result = vis.diff(state["baseline"], snapshot)
        ratio = float(result.get("ratio") or 0.0)
        hit = ratio >= state["threshold"]
        return hit, {
            "condition": "change",
            "ratio": ratio,
            "threshold": state["threshold"],
            "changed": result.get("changed"),
            "regions": (result.get("regions") or [])[:5],
        }

    if condition == "stable":
        _grab_obj, image = _grab(
            ctx, args.get("target") or "foreground", args.get("window"), state["region"]
        )
        vis = _dep("vis")
        snapshot = vis.capture_snapshot(image)
        prev = state["prev"]
        state["prev"] = snapshot
        if prev is None:
            return False, {"condition": "stable", "streak": 0, "required": STABLE_STREAK,
                           "threshold": state["threshold"]}
        result = vis.diff(prev, snapshot)
        ratio = float(result.get("ratio") or 0.0)
        if ratio < state["threshold"]:
            state["streak"] += 1
        else:
            state["streak"] = 0
        hit = state["streak"] >= STABLE_STREAK
        return hit, {
            "condition": "stable",
            "streak": state["streak"],
            "required": STABLE_STREAK,
            "ratio": ratio,
            "threshold": state["threshold"],
            "changed": result.get("changed"),
        }

    if condition == "file":
        path = state["path"]
        exists = path.exists()
        hit = exists if state["state"] == "appear" else not exists
        detail = {
            "condition": "file",
            "path": str(path),
            "file_state": state["state"],
            "exists": exists,
        }
        if exists:
            try:
                stat = path.stat()
                detail["size"] = int(stat.st_size)
                detail["is_dir"] = path.is_dir()
                detail["mtime"] = int(stat.st_mtime)
            except OSError:
                pass
        return hit, detail

    raise WaitArgumentError("不支持的 condition: %r" % (condition,))


# ---------------------------------------------------------------- 入口

def run(ctx, args):
    """执行一次等待；超时返回 ``ok:false``，不抛异常。"""
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise WaitArgumentError("wait args 必须是对象")
    condition = args.get("condition")
    if not isinstance(condition, str) or condition.strip().lower() not in CONDITIONS:
        raise WaitArgumentError(
            "condition 必须是 %s，收到 %r" % ("|".join(CONDITIONS), condition)
        )
    condition = condition.strip().lower()
    timeout_ms = _require_int(args, "timeout_ms", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
    interval_ms = _interval_ms(args)

    start = _now()
    if condition == "time":
        _sleep(timeout_ms / 1000.0)
        elapsed = _elapsed_ms(start)
        return {
            "ok": True,
            "matched": True,
            "polls": 0,
            "elapsed_ms": elapsed,
            "detail": {"condition": "time", "slept_ms": elapsed, "timeout_ms": timeout_ms},
        }

    state = _init_state(condition, args)
    polls = 0
    last_error = None
    while True:
        if polls > 0 and _elapsed_ms(start) >= timeout_ms:
            break
        polls += 1
        try:
            hit, detail = _check(ctx, args, condition, state)
        except Exception as exc:  # 轮询期任何异常都不向外抛，记录后继续等
            last_error = _error_info(exc)
            if condition == "stable":
                state["streak"] = 0
            hit, detail = False, {}
        if hit:
            return {
                "ok": True,
                "matched": True,
                "polls": polls,
                "elapsed_ms": _elapsed_ms(start),
                "detail": detail,
            }
        remaining = timeout_ms - _elapsed_ms(start)
        if remaining <= 0:
            break
        _sleep(min(interval_ms, remaining) / 1000.0)

    error_detail = {"condition": condition, "timeout_ms": timeout_ms, "polls": polls}
    if last_error:
        error_detail["last_error"] = last_error
    return {
        "ok": False,
        "timeout": True,
        "polls": polls,
        "elapsed_ms": _elapsed_ms(start),
        "detail": error_detail,
        "error": {
            "code": "timeout",
            "message": "等待 %s 条件超时（%dms）" % (condition, timeout_ms),
            "detail": error_detail,
        },
    }
