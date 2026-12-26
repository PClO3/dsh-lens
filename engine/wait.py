"""dsh-lens · 等待条件（PROTOCOL §A.4 / §B）。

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

import math
import os
import tempfile
import time
from pathlib import Path

import reqcancel

CONDITIONS = ("text", "window", "pixel", "change", "file", "time", "stable")
MIN_TIMEOUT_MS = 1
MAX_TIMEOUT_MS = 1_200_000
DEFAULT_INTERVAL_MS = 300
MIN_INTERVAL_MS = 30
MAX_INTERVAL_MS = 2000
LIVE_DEFAULT_INTERVAL_MS = 80
LIVE_MAX_AGE_MS = 250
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


def _live_frame(ctx, max_age_ms=LIVE_MAX_AGE_MS):
    live = getattr(ctx, "live", None)
    if live is None or not getattr(live, "enabled", False):
        return None
    try:
        frame = live.latest(max_age_ms=max_age_ms)
    except Exception:
        return None
    if not frame or frame.get("image") is None:
        return None
    rect = frame.get("screen_rect") or {}
    if not rect.get("w") or not rect.get("h"):
        return None
    return frame


def _live_region_image(ctx, target, window, region):
    """从活帧缓冲裁出请求区域（只支持默认前台窗口、无 window 参数）；不可用返回 None。"""
    if window is not None:
        return None
    if str(target or "foreground").strip().lower() != "foreground":
        return None
    frame = _live_frame(ctx)
    if frame is None:
        return None
    rect = frame["screen_rect"]
    image = frame["image"]
    if region is None:
        return image
    cx0 = max(rect["x"], region["x"])
    cy0 = max(rect["y"], region["y"])
    cx1 = min(rect["x"] + rect["w"], region["x"] + region["w"])
    cy1 = min(rect["y"] + rect["h"], region["y"] + region["h"])
    if cx1 <= cx0 or cy1 <= cy0:
        return None
    return image.crop((cx0 - rect["x"], cy0 - rect["y"],
                       cx1 - rect["x"], cy1 - rect["y"]))


def _live_pixel(ctx, x, y, region):
    """从活帧缓冲读像素/区域主色；不可用返回 None。"""
    frame = _live_frame(ctx)
    if frame is None:
        return None
    rect = frame["screen_rect"]
    image = frame["image"]
    if region is not None:
        rx, ry, rw, rh = region["x"], region["y"], region["w"], region["h"]
        if rx < rect["x"] or ry < rect["y"] or rx + rw > rect["x"] + rect["w"] or ry + rh > rect["y"] + rect["h"]:
            return None
        cropped = image.crop((rx - rect["x"], ry - rect["y"],
                              rx - rect["x"] + rw, ry - rect["y"] + rh))
        return _avg_rgb(cropped)
    if x < rect["x"] or y < rect["y"] or x >= rect["x"] + rect["w"] or y >= rect["y"] + rect["h"]:
        return None
    try:
        px = image.convert("RGB").getpixel((int(x - rect["x"]), int(y - rect["y"])))
        return (int(px[0]), int(px[1]), int(px[2]))
    except Exception:
        return None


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
        client = getattr(ctx, "ocr", None)
        if client is None or not hasattr(client, "recognize"):
            raise RuntimeError("OCR 客户端不可用")
        ocr_mod = _dep("ocr_client")
        res = ocr_mod.recognize_image(client, image, lang=_ocr_lang(ctx, args),
                                      tmp_dir=str(_tmp_dir(ctx)), prefix="wait-")
        if isinstance(res, dict):
            if res.get("ok") is False:
                raise RuntimeError(res.get("error") or res.get("message") or "OCR 不可用")
            lines = list(res.get("lines") or [])
        elif isinstance(res, (list, tuple)):
            lines = list(res)
        else:
            raise RuntimeError("OCR 返回格式不认识: %s" % type(res).__name__)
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
            live_rgb = _live_pixel(ctx, x, y, region)
            if live_rgb is not None:
                rgb = live_rgb
            else:
                _grab_obj, image = _grab(ctx, "screen", None, region)
                rgb = _avg_rgb(image)
            detail_region = region
        else:
            live_rgb = _live_pixel(ctx, x, y, None)
            if live_rgb is not None:
                rgb = live_rgb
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
        image = _live_region_image(ctx, args.get("target") or "foreground",
                                   args.get("window"), state["region"])
        if image is None:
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
        image = _live_region_image(ctx, args.get("target") or "foreground",
                                   args.get("window"), state["region"])
        if image is None:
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

def _live_can_serve(ctx, condition, state, args):
    """本次轮询是否真的能走活帧缓冲（否则不要用 80ms 高频冷抓屏）。"""
    live = getattr(ctx, "live", None)
    if live is None or not getattr(live, "enabled", False):
        return False
    frame = _live_frame(ctx)
    if frame is None:
        return False
    rect = frame.get("screen_rect") or {}
    if not rect.get("w") or not rect.get("h"):
        return False
    rx, ry, rw, rh = rect["x"], rect["y"], rect["w"], rect["h"]

    def _inside(x, y, w, h):
        return x >= rx and y >= ry and x + w <= rx + rw and y + h <= ry + rh

    region = state.get("region")
    if condition == "pixel":
        if region is not None:
            return _inside(region["x"], region["y"], region["w"], region["h"])
        x, y = state["x"], state["y"]
        return rx <= x < rx + rw and ry <= y < ry + rh
    # change / stable
    if args.get("window") is not None:
        return False
    if str(args.get("target") or "foreground").strip().lower() != "foreground":
        return False
    if region is not None:
        return _inside(region["x"], region["y"], region["w"], region["h"])
    return True


def _takeover_watch(ctx):
    tk = getattr(ctx, "takeover", None)
    if tk is None:
        return None, None
    seq0 = None
    marker = getattr(tk, "mark", None)
    if callable(marker):
        try:
            seq0 = marker()
        except Exception:
            seq0 = None
    return tk, seq0


def _takeover_abort(ctx, tk, seq0, polls=0, elapsed_ms=0):
    """等待期间用户接管/急停 → 返回 user_paused 结果（不抛异常）；否则 None。"""
    if tk is None:
        return None
    try:
        paused = False
        checker = getattr(tk, "is_paused", None)
        if callable(checker):
            paused = bool(checker())
        active = False
        if seq0 is not None and callable(getattr(tk, "activity_since", None)):
            active = bool(tk.activity_since(seq0))
        if active and not paused:
            note = getattr(tk, "note_user_activity", None)
            if callable(note):
                note()
            paused = True
        if not paused:
            return None
        state = {}
        status = getattr(tk, "status", None)
        if callable(status):
            got = status()
            if isinstance(got, dict):
                state = got
        kind = state.get("kind") or "took_over"
        message = (
            "用户已按急停/点停止按钮，等待已中止，等待恢复（Ctrl+Alt+X 或 lens_status action=resume）。"
            if kind == "panic"
            else "检测到用户输入：用户已接管，等待已中止，等待恢复（Ctrl+Alt+X 或 lens_status action=resume）。"
        )
        return {
            "ok": False,
            "matched": False,
            "paused": True,
            "took_over": kind == "took_over",
            "polls": polls,
            "elapsed_ms": elapsed_ms,
            "error": {
                "code": "user_paused",
                "message": message,
                "detail": {"reason": kind},
            },
        }
    except Exception:
        return None


def _request_abort(req_check, condition, polls, elapsed_ms):
    """调用方取消文件出现 → 返回 cancelled 结果（不设 paused/took_over）；否则 None。"""
    if req_check is None:
        return None
    try:
        cancelled = bool(req_check())
    except Exception:
        cancelled = False
    if not cancelled:
        return None
    return {
        "ok": False,
        "matched": False,
        "cancelled": True,
        "polls": polls,
        "elapsed_ms": elapsed_ms,
        "detail": {"condition": condition},
        "error": {
            "code": "cancelled",
            "message": "等待已取消（调用方中止了这次工具调用）",
            "detail": {"reason": "cancelled", "condition": condition},
        },
    }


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
    state = _init_state(condition, args)
    interval_ms = _interval_ms(args)
    if args.get("interval_ms") is None and condition in ("pixel", "change", "stable"):
        # 只有活帧确实能覆盖本次目标时才默认 80ms 高频轮询；否则维持 300ms，
        # 避免 screen 目标/窗口目标/活帧过旧时退化成每 80ms 一次全屏冷抓屏。
        if _live_can_serve(ctx, condition, state, args):
            interval_ms = LIVE_DEFAULT_INTERVAL_MS

    start = _now()
    tk, tk_seq0 = _takeover_watch(ctx)
    req_check = reqcancel.checker(args)
    if condition == "time":
        # 分小段睡：等待期间用户急停/接管/调用方取消也能很快中止，不让引擎主线程被长等待占死
        remaining_s = timeout_ms / 1000.0
        while remaining_s > 0:
            req_aborted = _request_abort(req_check, condition, 0, _elapsed_ms(start))
            if req_aborted is not None:
                return req_aborted
            aborted = _takeover_abort(ctx, tk, tk_seq0, 0, _elapsed_ms(start))
            if aborted is not None:
                return aborted
            step = min(remaining_s, 0.05)
            _sleep(step)
            remaining_s -= step
        elapsed = _elapsed_ms(start)
        req_aborted = _request_abort(req_check, condition, 0, elapsed)
        if req_aborted is not None:
            return req_aborted
        return {
            "ok": True,
            "matched": True,
            "polls": 0,
            "elapsed_ms": elapsed,
            "detail": {"condition": "time", "slept_ms": elapsed, "timeout_ms": timeout_ms},
        }

    polls = 0
    last_error = None
    while True:
        req_aborted = _request_abort(req_check, condition, polls, _elapsed_ms(start))
        if req_aborted is not None:
            return req_aborted
        if polls > 0 and _elapsed_ms(start) >= timeout_ms:
            break
        aborted = _takeover_abort(ctx, tk, tk_seq0, polls, _elapsed_ms(start))
        if aborted is not None:
            return aborted
        polls += 1
        try:
            hit, detail = _check(ctx, args, condition, state)
        except Exception as exc:  # 轮询期任何异常都不向外抛，记录后继续等
            last_error = _error_info(exc)
            if condition == "stable":
                state["streak"] = 0
            hit, detail = False, {}
        req_aborted = _request_abort(req_check, condition, polls, _elapsed_ms(start))
        if req_aborted is not None:
            return req_aborted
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
        sleep_ms = min(interval_ms, remaining)
        if tk is None and req_check is None:
            _sleep(sleep_ms / 1000.0)
        else:
            steps = max(1, int(math.ceil(sleep_ms / 50.0)))
            each_s = (sleep_ms / 1000.0) / steps
            for _ in range(steps):
                req_aborted = _request_abort(req_check, condition, polls, _elapsed_ms(start))
                if req_aborted is not None:
                    return req_aborted
                aborted = _takeover_abort(ctx, tk, tk_seq0, polls, _elapsed_ms(start))
                if aborted is not None:
                    return aborted
                _sleep(each_s)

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
