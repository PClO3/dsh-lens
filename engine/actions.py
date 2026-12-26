"""dsh-lens · cu_act 实现（PROTOCOL §A.3）。

``run(ctx, args) -> payload``

流程（逐动作）：
  1. 前台窗口护栏检查（拒绝时不截图、不发任何键鼠事件）；
  2. 目标解析：``mark``（last_shot.controls/marks）/ ``find``（最近 shot 的 texts，
     新鲜 <2000ms；否则 capture+OCR+find.search 重新识别）/ ``x,y`` 屏幕坐标 /
     ``ix,iy`` 图内坐标（last_shot.scale + capture 换算）；
  3. 目标窗口护栏 + 前台校验；
  4. 执行（经 ctx.input；拒绝/注入失败如实返回，不制造假成功）；
  5. 光标回读（偏差 >8px → input_blocked）；
  6. 前后帧 diff（vis 开启时；click 只比目标附近 200px，type/key/scroll 比目标窗口）；
  7. 可选 ``expect``（超时只标记 expect 失败，不把动作判失败）；
  8. 审计（ctx.audit.append；失败只写 stderr）。

参数非法抛 ``ValueError``（server 转 ``bad_args``）；运行时失败返回
``{"ok": False, ...}``，不抛到顶层。
"""
from __future__ import annotations

import importlib
import inspect
import json
import math
import os
import sys
import tempfile
import time
import unicodedata
from datetime import datetime
from pathlib import Path

import reqcancel

try:  # 本项目的兄弟模块；单测时 engine/ 在 sys.path 上
    import guard as guard_mod
except Exception:  # pragma: no cover
    guard_mod = None
try:
    import input as input_mod
except Exception:  # pragma: no cover
    input_mod = None
try:
    import typeplan as typeplan_mod
except Exception:  # pragma: no cover
    typeplan_mod = None
try:
    import speed as speed_mod
except Exception:  # pragma: no cover
    speed_mod = None

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

ACTION_NAMES = (
    "click", "double_click", "right_click", "move",
    "drag", "type", "key", "scroll", "focus_window",
)
POINT_ACTIONS = {"click", "double_click", "right_click"}
# N-02：系统外壳表面（窗口 class 小写 + 进程名双条件）。任务栏/桌面属于
# explorer，永远不会成为前台窗口，但点任务栏按钮/桌面图标是正常需求。
SHELL_SURFACE_CLASSES = frozenset({
    "shell_traywnd", "shell_secondarytraywnd", "progman", "workerw",
})
SHELL_SURFACE_PROCESS = "explorer"
CLICK_DIFF_RADIUS = 100          # click 只比目标附近 200x200 px
MAX_ACTIONS = 20
CURSOR_TOLERANCE_PX = 8
FIND_FRESH_MS = 2000
DEFAULT_SETTLE_MS = 120
DEFAULT_EXPECT_TIMEOUT_MS = 3000
DEFAULT_EXPECT_INTERVAL_MS = 300
MIN_EXPECT_INTERVAL_MS = 20
# expect 单条件/默认超时上限：必须小于桥层 actTimeoutMs 默认 120s，
# 否则动作已经执行完、桥层却先超时把引擎杀掉，结果丢失。
EXPECT_TIMEOUT_MAX_MS = 100000
ERROR_CODES = {
    "bad_args", "not_found", "guard_blocked", "foreground_required",
    "input_blocked", "ocr_unavailable", "engine_error", "timeout", "unsupported",
    "user_paused", "cancelled",
}


def _warn(msg: str) -> None:
    try:
        print(f"[cu-lens.actions] {msg}", file=sys.stderr)
    except Exception:
        pass


def _fail(code: str, message: str, detail=None) -> dict:
    if code not in ERROR_CODES:
        code = "engine_error"
    return {"code": code, "message": message, "detail": detail or {}}


def _now_ms() -> float:
    return time.monotonic() * 1000.0


# ---------------------------------------------------------------------------
# 参数校验（结构/类型/范围；非法即 ValueError）
# ---------------------------------------------------------------------------

def _require(cond, message):
    if not cond:
        raise ValueError(message)


def _is_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _as_int(value, where, lo=-100000, hi=100000) -> int:
    _require(_is_number(value), f"{where} 必须是整数（收到 {value!r}）")
    if isinstance(value, float):
        _require(value.is_integer(), f"{where} 必须是整数像素（收到 {value!r}）")
        value = int(value)
    value = int(value)
    _require(lo <= value <= hi, f"{where} 超出范围 {lo}..{hi}（收到 {value}）")
    return value


def _as_bool(value, where, default=False):
    if value is None:
        return default
    _require(isinstance(value, bool), f"{where} 必须是布尔值（收到 {value!r}）")
    return value


def _as_str(value, where, allow_empty=False, max_len=20000) -> str:
    _require(isinstance(value, str), f"{where} 必须是字符串（收到 {type(value).__name__}）")
    _require(allow_empty or value.strip() != "", f"{where} 不能为空")
    _require(len(value) <= max_len, f"{where} 过长（{len(value)} 字符 > {max_len}）")
    return value


def _as_number(value, where, lo, hi) -> float:
    _require(_is_number(value), f"{where} 必须是数字（收到 {value!r}）")
    value = float(value)
    _require(lo <= value <= hi, f"{where} 超出范围 {lo}..{hi}（收到 {value}）")
    return value


TARGET_KINDS_TEXT = "mark / find / x+y / ix+iy / image / anchor"


def _target_kinds(raw: dict) -> list:
    kinds = []
    if raw.get("mark") is not None:
        kinds.append("mark")
    if raw.get("find") is not None:
        kinds.append("find")
    if raw.get("x") is not None or raw.get("y") is not None:
        kinds.append("xy")
    if raw.get("ix") is not None or raw.get("iy") is not None:
        kinds.append("ixiy")
    if raw.get("image") is not None:
        kinds.append("image")
    if raw.get("anchor") is not None:
        kinds.append("anchor")
    return kinds


def _validate_image_target(value, where: str) -> None:
    """``image:{shot?,box,region?,scales?,min_score?}`` 的结构/范围校验。"""
    _require(isinstance(value, dict), f"{where} 必须是对象（如 {{\"box\":{{\"x\":1,\"y\":2,"
                                       f"\"w\":30,\"h\":20}}}}）")
    box = value.get("box")
    _require(isinstance(box, dict),
             f"{where}.box 必填，且必须是 {{x,y,w,h}}（屏幕坐标）")
    for key, lo in (("x", -100000), ("y", -100000), ("w", 1), ("h", 1)):
        _require(key in box, f"{where}.box 缺少 {key}")
        _as_int(box[key], f"{where}.box.{key}", lo=lo, hi=200000)
    if value.get("shot") is not None:
        _as_int(value.get("shot"), f"{where}.shot", lo=1, hi=2 ** 31)
    if value.get("min_score") is not None:
        _as_number(value.get("min_score"), f"{where}.min_score", 0.3, 1.0)
    if value.get("region") is not None:
        _validate_region(value.get("region"), f"{where}.region")
    if value.get("scales") is not None:
        scales = value.get("scales")
        _require(isinstance(scales, (list, tuple)) and 1 <= len(scales) <= 5,
                 f"{where}.scales 必须是 1..5 个数字的数组（收到 {scales!r}）")
        for idx, item in enumerate(scales):
            _as_number(item, f"{where}.scales[{idx}]", 0.5, 2.0)


def _validate_target_fields(raw: dict, where: str, required=True, optional=False):
    """校验一个动作（或 from/to）恰好给一种目标。"""
    kinds = _target_kinds(raw)
    if required:
        _require(len(kinds) == 1,
                 f"{where} 必须恰好给一种目标（{TARGET_KINDS_TEXT}），收到 {kinds or '无目标'}；"
                 f"例如 {{\"action\":\"click\",\"mark\":3}}")
    if optional and len(kinds) > 1:
        raise ValueError(f"{where} 最多给一种目标，收到 {kinds}")
    kind = kinds[0] if kinds else None
    if kind == "mark":
        _as_int(raw.get("mark"), f"{where}.mark", lo=1)
    elif kind == "find":
        _as_str(raw.get("find"), f"{where}.find", max_len=500)
        if raw.get("match_index") is not None:
            _as_int(raw.get("match_index"), f"{where}.match_index", lo=1, hi=100)
        if raw.get("match_text") is not None:
            _as_str(raw.get("match_text"), f"{where}.match_text", max_len=500)
        _require(not (raw.get("match_index") is not None and raw.get("match_text") is not None),
                 f"{where} 的 match_index 与 match_text 只能给一个")
        if raw.get("near") is not None:
            _require(_normalize_near(raw.get("near")) is not None,
                     f"{where}.near 需要 [x, y] 或 {{x, y}}（屏幕坐标）")
    elif kind == "xy":
        _require(raw.get("x") is not None and raw.get("y") is not None,
                 f"{where} 给 x 时必须同时给 y（反之亦然）")
        _as_int(raw.get("x"), f"{where}.x")
        _as_int(raw.get("y"), f"{where}.y")
    elif kind == "ixiy":
        _require(raw.get("ix") is not None and raw.get("iy") is not None,
                 f"{where} 给 ix 时必须同时给 iy（反之亦然）")
        _as_int(raw.get("ix"), f"{where}.ix", lo=0, hi=200000)
        _as_int(raw.get("iy"), f"{where}.iy", lo=0, hi=200000)
    elif kind == "image":
        _validate_image_target(raw.get("image"), f"{where}.image")
    elif kind == "anchor":
        _as_str(raw.get("anchor"), f"{where}.anchor", max_len=128)
    return kind


EXPECT_STATE_ALIASES = ("appear", "disappear", "gone")


def _normalize_expect_state(state, where: str, key: str) -> str:
    """expect 的 state 词表统一：appear|disappear|gone（gone 与 disappear 等价）。

    内部只有 appear / gone 两个值（文档面与 wait 的 appear/disappear 一一对应）。
    """
    _require(state in EXPECT_STATE_ALIASES,
             f"{where}.{key} 必须是 appear/disappear/gone（gone 与 disappear 等价；"
             f"收到 {state!r}）")
    return "appear" if state == "appear" else "gone"


def _normalize_expect(exp, where: str) -> dict:
    _require(isinstance(exp, dict), f"{where} 必须是对象（如 {{\"text\":\"提交成功\"}}）")
    timeout = exp.get("timeout_ms")
    interval = exp.get("interval_ms")
    extra = {}
    if timeout is not None:
        extra["timeout_ms"] = _as_int(timeout, f"{where}.timeout_ms", lo=1,
                                      hi=EXPECT_TIMEOUT_MAX_MS)
    if interval is not None:
        extra["interval_ms"] = _as_int(interval, f"{where}.interval_ms",
                                       lo=MIN_EXPECT_INTERVAL_MS, hi=2000)

    for comb in ("any", "all"):
        if comb in exp:
            items = exp[comb]
            _require(isinstance(items, list) and items,
                     f"{where}.{comb} 必须是非空数组")
            return {"kind": comb, "items": [_normalize_expect(x, f"{where}.{comb}[{i}]")
                                            for i, x in enumerate(items)], **extra}

    condition = exp.get("condition")
    if condition is None:
        present = [c for c in ("text", "window", "pixel", "change", "file") if c in exp]
        _require(len(present) == 1,
                 f"{where} 需要一个条件键（text/window/pixel/change/file 或 any/all），收到 {present}")
        condition = present[0]
    _require(condition in ("text", "window", "pixel", "change", "file"),
             f"{where}.condition 必须是 text/window/pixel/change/file（收到 {condition!r}）")

    if condition == "text":
        value = exp.get("text")
        if value is None:
            value = exp.get("query")
        _require(value is not None, f"{where} 缺少 text")
        if isinstance(value, dict):
            text = _as_str(value.get("text"), f"{where}.text", max_len=2000)
            state = value.get("state", value.get("text_state", "appear"))
        else:
            text = _as_str(value, f"{where}.text", max_len=2000)
            state = exp.get("text_state", exp.get("state", "appear"))
        state = _normalize_expect_state(state, where, "text_state")
        return {"kind": "text", "text": text, "state": state,
                "condition": "text", **extra}

    if condition == "window":
        value = exp.get("window")
        if isinstance(value, dict):
            title = value.get("title_contains", value.get("title"))
            state = value.get("state", value.get("window_state", "appear"))
        else:
            title = value if value is not None else exp.get(
                "window_title_contains", exp.get("title_contains"))
            state = exp.get("window_state", exp.get("state", "appear"))
        if title is None and isinstance(value, str):
            title = value
        _as_str(title, f"{where}.window.title_contains", max_len=200)
        state = _normalize_expect_state(state, where, "window_state")
        return {"kind": "window", "title_contains": title, "state": state,
                "condition": "window", **extra}

    if condition == "pixel":
        value = exp.get("pixel")
        src = value if isinstance(value, dict) else exp
        _require(isinstance(value, dict) or any(k in exp for k in ("x", "y", "color")),
                 f"{where} 的 pixel 条件需要 x/y/color")
        x = _as_int(src.get("x"), f"{where}.pixel.x", lo=-100000, hi=200000)
        y = _as_int(src.get("y"), f"{where}.pixel.y", lo=-100000, hi=200000)
        color = src.get("color")
        _require(isinstance(color, str) and _parse_color(color) is not None,
                 f"{where}.pixel.color 必须是 #rrggbb 或 [r,g,b]（收到 {color!r}）")
        tolerance = src.get("tolerance", 12)
        _require(_is_number(tolerance), f"{where}.pixel.tolerance 必须是数字")
        tolerance = int(max(0, min(255, tolerance)))
        return {"kind": "pixel", "x": x, "y": y, "color": color,
                "tolerance": tolerance, "condition": "pixel", **extra}

    if condition == "change":
        value = exp.get("change")
        src = value if isinstance(value, dict) else exp
        region = src.get("region")
        if region is not None:
            region = _validate_region(region, f"{where}.change.region")
        threshold = src.get("threshold", 0.01)
        _require(_is_number(threshold) and 0 <= float(threshold) <= 1,
                 f"{where}.change.threshold 必须是 0..1 的数字")
        return {"kind": "change", "region": region, "threshold": float(threshold),
                "condition": "change", **extra}

    # file
    value = exp.get("file")
    if isinstance(value, dict):
        path = value.get("path")
        state = value.get("state", value.get("file_state", "appear"))
    else:
        path = value if value is not None else exp.get("path")
        state = exp.get("file_state", exp.get("state", "appear"))
    _as_str(path, f"{where}.file.path", max_len=4096)
    state = _normalize_expect_state(state, where, "file_state")
    return {"kind": "file", "path": path, "state": state,
            "condition": "file", **extra}


def _validate_region(region, where) -> dict:
    _require(isinstance(region, dict), f"{where} 必须是 {{x,y,w,h}} 对象")
    out = {}
    for key, lo in (("x", -100000), ("y", -100000), ("w", 1), ("h", 1)):
        _require(key in region, f"{where} 缺少 {key}")
        out[key] = _as_int(region[key], f"{where}.{key}", lo=lo, hi=200000)
    return out


def _parse_color(color):
    if isinstance(color, str):
        text = color.strip()
        if text.startswith("#") and len(text) == 7:
            try:
                return tuple(int(text[i:i + 2], 16) for i in (1, 3, 5))
            except ValueError:
                return None
    elif isinstance(color, (list, tuple)) and len(color) == 3:
        try:
            vals = tuple(int(c) for c in color)
            if all(0 <= v <= 255 for v in vals):
                return vals
        except Exception:
            return None
    return None


def _validate_focus_target(raw, where):
    title = raw.get("title_contains", raw.get("title"))
    hwnd = raw.get("hwnd")
    pid = raw.get("pid")
    given = sum(1 for x in (title, hwnd, pid) if x is not None)
    _require(given == 1,
             f"{where} 必须恰好给 title_contains / hwnd / pid 之一（收到 {given} 个）")
    if title is not None:
        _as_str(title, f"{where}.title_contains", max_len=200)
    elif hwnd is not None:
        _as_int(hwnd, f"{where}.hwnd", lo=1, hi=2 ** 62)
    else:
        _as_int(pid, f"{where}.pid", lo=1, hi=2 ** 31)
    return {"title_contains": title, "hwnd": hwnd, "pid": pid}


def _validate_args(args) -> dict:
    _require(isinstance(args, dict), "cu_act 参数必须是对象")
    raw_actions = args.get("actions")
    _require(isinstance(raw_actions, list) and raw_actions,
             "actions 必须是非空数组（单动作也要放进数组）")
    _require(len(raw_actions) <= MAX_ACTIONS,
             f"批量动作最多 {MAX_ACTIONS} 个（收到 {len(raw_actions)} 个）")
    stop_on_error = _as_bool(args.get("stop_on_error"), "stop_on_error", default=True)
    foreground_required = _as_bool(args.get("foreground_required"),
                                   "foreground_required", default=True)
    return_image = _as_bool(args.get("return_image"), "return_image", default=True)
    post_max_width = args.get("post_max_width")
    if post_max_width is not None:
        post_max_width = _as_int(post_max_width, "post_max_width", lo=0, hi=8192)
    # 省 token：动作后截图（post）默认只返回少量文本/控件（Node 层会传 8/8）。
    post_max_texts = args.get("post_max_texts")
    if post_max_texts is not None:
        post_max_texts = _as_int(post_max_texts, "post_max_texts", lo=0, hi=200)
    post_max_controls = args.get("post_max_controls")
    if post_max_controls is not None:
        post_max_controls = _as_int(post_max_controls, "post_max_controls", lo=0, hi=200)
    settle_ms = _as_int(args.get("settle_ms", DEFAULT_SETTLE_MS), "settle_ms", lo=0, hi=5000)
    expect_timeout = _as_int(args.get("expect_timeout_ms", DEFAULT_EXPECT_TIMEOUT_MS),
                             "expect_timeout_ms", lo=1, hi=EXPECT_TIMEOUT_MAX_MS)
    session = args.get("session")
    if session is not None:
        session = _as_str(session, "session", max_len=128)
    top_expect = None
    if args.get("expect") is not None:
        top_expect = _normalize_expect(args.get("expect"), "expect")

    actions = []
    for idx, raw in enumerate(raw_actions):
        where = f"actions[{idx}]"
        _require(isinstance(raw, dict), f"{where} 必须是对象")
        action = raw.get("action")
        _require(action in ACTION_NAMES,
                 f"{where}.action 必须是 {'/'.join(ACTION_NAMES)} 之一（收到 {action!r}）")
        spec = dict(raw)
        spec["action"] = action
        if action in POINT_ACTIONS:
            _validate_target_fields(raw, where, required=True)
        elif action == "move":
            _validate_target_fields(raw, where, required=True)
        elif action == "drag":
            _require(isinstance(raw.get("from"), dict), f"{where}.from 必须是目标对象")
            _require(isinstance(raw.get("to"), dict), f"{where}.to 必须是目标对象")
            _validate_target_fields(raw["from"], f"{where}.from", required=True)
            _validate_target_fields(raw["to"], f"{where}.to", required=True)
            default_drag_ms = 300
            if speed_mod is not None:
                try:
                    default_drag_ms = int(speed_mod.profile().get("drag_ms") or 300)
                except Exception:
                    default_drag_ms = 300
            spec["duration_ms"] = _as_int(raw.get("duration_ms", default_drag_ms),
                                          f"{where}.duration_ms", lo=1, hi=10000)
        elif action == "scroll":
            _validate_target_fields(raw, where, required=False, optional=True)
            _as_int(raw.get("amount", 1), f"{where}.amount", lo=1, hi=100)
            direction = raw.get("direction", "down")
            _require(direction in ("up", "down", "left", "right"),
                     f"{where}.direction 必须是 up/down/left/right（收到 {direction!r}）")
        elif action == "type":
            _require(not _target_kinds(raw),
                     f"{where} 的 type 不需要目标；请先在 actions 里放 click/focus_window 选中输入框")
            submit = _as_bool(raw.get("submit"), f"{where}.submit", default=False)
            replace = _as_bool(raw.get("replace"), f"{where}.replace", default=False)
            text = _as_str(raw.get("text", ""), f"{where}.text",
                           allow_empty=submit, max_len=20000)
            spec["text"] = text
            spec["submit"] = submit
            spec["replace"] = replace
            pace = raw.get("pace")
            if pace is not None:
                pace = _as_str(pace, f"{where}.pace", max_len=16).strip().lower()
                allowed = typeplan_mod.PROFILE_IDS if typeplan_mod else ("natural", "balanced", "swift", "turbo")
                _require(pace in allowed,
                         f"{where}.pace 只能是 {' / '.join(allowed)}（收到 {pace!r}）")
                spec["pace"] = pace
            cps = raw.get("cps")
            if cps is not None:
                spec["cps"] = _as_number(cps, f"{where}.cps", 10, 8000)
        elif action == "key":
            _require(not _target_kinds(raw), f"{where} 的 key 不需要目标")
            combo = _as_str(raw.get("key"), f"{where}.key", max_len=64)
            if input_mod is not None:
                try:
                    input_mod.parse_key(combo)
                except ValueError as exc:
                    raise ValueError(f"{where}.key 无法解析：{exc}") from None
            spec["key"] = combo
        elif action == "focus_window":
            _require(not _target_kinds(raw), f"{where} 的 focus_window 用 title_contains/hwnd/pid")
            _validate_focus_target(raw, where)

        if raw.get("expect") is not None:
            spec["_expect"] = _normalize_expect(raw.get("expect"), f"{where}.expect")
        actions.append(spec)
    return {
        "actions": actions,
        "stop_on_error": stop_on_error,
        "foreground_required": foreground_required,
        "return_image": return_image,
        "post_max_width": post_max_width,
        "post_max_texts": post_max_texts,
        "post_max_controls": post_max_controls,
        "settle_ms": settle_ms,
        "expect_timeout_ms": expect_timeout,
        "expect": top_expect,
        "session": session,
    }


# ---------------------------------------------------------------------------
# ctx / 模块解析
# ---------------------------------------------------------------------------

def _cfg(ctx) -> dict:
    cfg = getattr(ctx, "config", None)
    return cfg if isinstance(cfg, dict) else {}


def _home(ctx):
    home = getattr(ctx, "home", None)
    return home


def _session(ctx):
    return getattr(ctx, "session", "") or ""


def _last_shot(ctx):
    shot = getattr(ctx, "last_shot", None)
    return shot if isinstance(shot, dict) else None


def _current_session(ctx, opts=None):
    """本次调用的会话 id：优先 opts['session']，否则 ctx.session。"""
    if isinstance(opts, dict):
        value = opts.get("session")
        if value:
            return str(value)
    return _session(ctx)


def _shot_session_error(shot, session):
    """last_shot 与本次 session 不一致时返回 not_found 错误（不能跨会话复用编号）。

    last_shot 没有 session 字段（旧数据/测试）时放行；op_see 现在总会写入。
    """
    if not isinstance(shot, dict) or not session:
        return None
    shot_session = shot.get("session")
    if not shot_session:
        return None
    if str(shot_session) == str(session):
        return None
    return _fail(
        "not_found",
        f"最近截图属于会话「{shot_session}」，与当前会话「{session}」不一致；"
        f"编号/图内坐标不能跨会话复用（会点到别的画面）。"
        f"请先在当前会话重新 cu_screenshot。",
        {"shot_session": str(shot_session), "session": str(session)},
    )


def _mod(ctx, name):
    """优先用 ctx.<name>_mod（测试注入），否则 import。"""
    try:
        override = getattr(ctx, name + "_mod", None) if ctx is not None else None
    except Exception:
        override = None
    if override is not None:
        return override
    try:
        return importlib.import_module(name)
    except Exception:
        return None


def _cfg_key(ctx, *names, default=None):
    cfg = _cfg(ctx)
    for name in names:
        if name in cfg and cfg[name] is not None:
            return cfg[name]
    return default


# ---------------------------------------------------------------------------
# 窗口信息读取（win32 模块缺失/返回类型不一致时尽量降级为 None）
# ---------------------------------------------------------------------------

def _win_get(win, *names, default=None):
    if win is None:
        return default
    if isinstance(win, dict):
        for name in names:
            if name in win and win[name] not in (None, ""):
                return win[name]
        return default
    for name in names:
        try:
            value = getattr(win, name)
        except Exception:
            continue
        if value not in (None, ""):
            return value
    return default


def _norm_rect(rect):
    if rect is None:
        return None
    try:
        if isinstance(rect, dict):
            x, y = rect.get("x", 0), rect.get("y", 0)
            w = rect.get("w", rect.get("width"))
            h = rect.get("h", rect.get("height"))
        elif isinstance(rect, (tuple, list)) and len(rect) >= 4:
            x, y, w, h = rect[0], rect[1], rect[2], rect[3]
        else:
            x, y = getattr(rect, "x", 0), getattr(rect, "y", 0)
            w = getattr(rect, "w", getattr(rect, "width", None))
            h = getattr(rect, "h", getattr(rect, "height", None))
        if w is None or h is None:
            return None
        return {"x": int(x), "y": int(y), "w": int(w), "h": int(h)}
    except Exception:
        return None


def _window_dict(ctx, win):
    """把 win32 的窗口对象/字典/hwnd 统一成 dict。"""
    if win is None:
        return None
    if isinstance(win, dict):
        return win
    if isinstance(win, int):
        w32 = _mod(ctx, "win32")
        if w32 is None or not hasattr(w32, "window_info"):
            return {"hwnd": win}
        try:
            info = w32.window_info(win)
        except Exception:
            return {"hwnd": win}
        return _window_dict(ctx, info) or {"hwnd": win}
    if hasattr(win, "_asdict"):
        try:
            return dict(win._asdict())
        except Exception:
            pass
    out = {}
    for key, names in (
        ("hwnd", ("hwnd", "handle")),
        ("title", ("title",)),
        ("class", ("class", "class_name", "cls")),
        ("pid", ("pid",)),
        ("process", ("process", "process_name")),
        ("rect", ("rect",)),
        ("client", ("client", "client_rect")),
        ("foreground", ("foreground",)),
        ("minimized", ("minimized",)),
        ("visible", ("visible",)),
    ):
        value = _win_get(win, *names)
        if value is not None:
            out[key] = value
    return out or None


def _foreground_window(ctx):
    w32 = _mod(ctx, "win32")
    if w32 is None or not hasattr(w32, "foreground_window"):
        return None
    try:
        win = w32.foreground_window()
    except Exception:
        return None
    return _window_dict(ctx, win)


def _win_hwnd(win):
    value = _win_get(win, "hwnd", "handle")
    try:
        return int(value) if value is not None else None
    except Exception:
        return None


def _win_title(win):
    value = _win_get(win, "title", "window_title")
    return str(value) if value is not None else None


def _win_process(ctx, win):
    value = _win_get(win, "process", "process_name", "exe")
    if value:
        return str(value)
    pid = _win_get(win, "pid")
    w32 = _mod(ctx, "win32")
    if pid is not None and w32 is not None and hasattr(w32, "process_name"):
        try:
            return str(w32.process_name(int(pid)) or "")
        except Exception:
            return None
    return None


def _win_client(win):
    return _norm_rect(_win_get(win, "client", "client_rect")) or _norm_rect(_win_get(win, "rect"))


def _brief_window(ctx, win):
    if not win:
        return None
    return {
        "hwnd": _win_hwnd(win),
        "title": _win_title(win),
        "process": _win_process(ctx, win),
    }


def _guard_window_dict(ctx, win):
    explained = _window_dict(ctx, win)
    if explained is None:
        return None
    process = _win_process(ctx, explained)
    if process:
        explained = dict(explained)
        explained["process"] = process
    return explained


def _screen_info(ctx):
    w32 = _mod(ctx, "win32")
    if w32 is None or not hasattr(w32, "screen_info"):
        return None
    try:
        return w32.screen_info()
    except Exception:
        return None


def _grab_selector(win):
    """把 last_shot.window 之类的窗口信息转成 capture.grab 期望的窗口选择器。

    PROTOCOL 里 see.args.window 是 ``{"title_contains","hwnd","pid"}``，
    而 last_shot.window 是窗口信息（多了 title/class/process/rect）。
    直接透传可能触发 find_window(**kwargs) 的未知参数；这里只给 hwnd。
    """
    if win is None:
        return None
    if isinstance(win, dict):
        hwnd = win.get("hwnd")
        if hwnd is not None:
            return {"hwnd": hwnd}
        title = win.get("title")
        if title:
            return {"title_contains": title}
        return None
    hwnd = getattr(win, "hwnd", None)
    if hwnd is not None:
        return {"hwnd": hwnd}
    title = getattr(win, "title", None)
    return {"title_contains": title} if title else None


# ---------------------------------------------------------------------------
# 护栏
# ---------------------------------------------------------------------------

def _policy(ctx):
    for attr in ("guard_policy", "policy"):
        try:
            pol = getattr(ctx, attr, None)
        except Exception:
            pol = None
        if pol is not None:
            return pol
    cache_key = "_cu_lens_guard_policy"
    try:
        pol = getattr(ctx, cache_key, None)
    except Exception:
        pol = None
    if pol is not None:
        return pol
    if guard_mod is None:
        return None
    try:
        pol = guard_mod.Policy.load(
            _home(ctx),
            path=_cfg_key(ctx, "guard_policy_path", "guardPolicyPath"),
        )
    except Exception as exc:
        _warn(f"加载护栏策略失败：{exc}")
        return None
    try:
        setattr(ctx, cache_key, pol)
    except Exception:
        pass
    return pol


def _guard_check_window(ctx, win):
    pol = _policy(ctx)
    if pol is None:
        return _fail("guard_blocked",
                     "护栏模块/策略不可用，已按 fail-closed 拒绝动作（不发送任何键鼠事件）。")
    win_dict = _guard_window_dict(ctx, win)
    if not win_dict:
        return _fail("guard_blocked",
                     "无法确定目标窗口（前台窗口不可读），已按保守策略拒绝动作。")
    if not (win_dict.get("process") or win_dict.get("title") or win_dict.get("class")):
        return _fail("guard_blocked",
                     "无法识别目标窗口（进程/标题/类名均缺失），已按 fail-closed 拒绝动作。")
    return pol.check_window(win_dict)


def _guard_check_key(ctx, combo):
    pol = _policy(ctx)
    if pol is None:
        return _fail("guard_blocked",
                     "护栏模块/策略不可用，已按 fail-closed 拒绝按键。")
    return pol.check_key(combo)


def _win_pid(ctx, win):
    """窗口 pid：优先字典里的 pid，否则用 win32.window_pid(hwnd)；拿不到返回 None。"""
    value = _win_get(win, "pid")
    if value is not None:
        try:
            return int(value)
        except (TypeError, ValueError):
            pass
    if isinstance(win, int) and not isinstance(win, bool):
        hwnd = int(win)
    else:
        hwnd = _win_hwnd(win)
    w32 = _mod(ctx, "win32")
    if hwnd is not None and w32 is not None and hasattr(w32, "window_pid"):
        try:
            pid = w32.window_pid(hwnd)
        except Exception:
            return None
        try:
            return int(pid) if pid else None
        except (TypeError, ValueError):
            return None
    return None


def _is_fake_backend(inp):
    """是否测试用假后端（FakeInput）。假后端不注入真实事件，跳过窗口层落点校验。"""
    if inp is None:
        return True
    fake_cls = getattr(input_mod, "FakeInput", None) if input_mod is not None else None
    if isinstance(fake_cls, type) and isinstance(inp, fake_cls):
        return True
    return str(getattr(inp, "name", "")).strip().lower() == "fake"


def _accepts_kwargs(fn, *names):
    """调用前检查 fn 是否接受这些关键字参数（避免先调用再 except TypeError 重试带副作用的操作）。"""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    params = sig.parameters
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return True
    return all(name in params for name in names)


def _window_class(ctx, win):
    """窗口类名（小写）；拿不到返回空串。"""
    data = _window_dict(ctx, win)
    if not isinstance(data, dict):
        return ""
    value = data.get("class")
    return str(value).strip().lower() if value else ""


def _normalize_process_name(value):
    """进程名规范化：取基名、去 .exe 后缀、小写；拿不到返回空串。"""
    text = str(value or "").strip().replace("\\", "/")
    text = text.rsplit("/", 1)[-1].strip().lower()
    if text.endswith(".exe"):
        text = text[:-4].strip()
    return text


def _is_shell_surface(ctx, win):
    """N-02：任务栏/桌面等系统外壳表面（class 命中 **且** 进程是 explorer）。

    这些窗口属于 explorer，永远不会成为前台窗口；但点任务栏按钮、双击桌面
    图标是正常需求。只按 class 白名单放行还不够：任何进程都能注册一个
    ``Progman`` 之类的窗口类，单看 class 就等于给「落点必须前台」开后门。
    因此必须同时满足进程名（规范化后，去 .exe、小写）是 ``explorer``；
    拿不到进程名时 **不放行**（按普通后台窗口处理，fail-closed）。
    """
    if _window_class(ctx, win) not in SHELL_SURFACE_CLASSES:
        return False
    return _normalize_process_name(_win_process(ctx, win)) == SHELL_SURFACE_PROCESS


def _guard_check_point(ctx, x, y):
    """坐标合法性（多显示器/负坐标）——R1-04：不再是死代码。"""
    pol = _policy(ctx)
    if pol is None:
        return _fail("guard_blocked",
                     "护栏模块/策略不可用，已按 fail-closed 拒绝动作（不发送任何键鼠事件）。")
    return pol.check_point_info(x, y, _screen_info(ctx))


def _foreground_unchanged(ctx, foreground):
    """注入前重读前台：与 guard 阶段不一致 → foreground_required（防 TOCTOU）。

    仅测试用假后端跳过（不会发真实事件）。
    """
    if _is_fake_backend(_input(ctx)) or foreground is None:
        return None
    fg_now = _foreground_window(ctx)
    if fg_now is None:
        return _fail("foreground_required",
                     "注入前无法读取前台窗口；已拒绝动作（未发送任何键鼠事件）。")
    guard_hwnd = _win_hwnd(foreground)
    now_hwnd = _win_hwnd(fg_now)
    if guard_hwnd is not None and now_hwnd is not None and int(guard_hwnd) != int(now_hwnd):
        return _fail(
            "foreground_required",
            f"前台窗口在动作执行前发生变化（护栏阶段 {guard_hwnd} → 现在 {now_hwnd}）；"
            f"为避免操作到别的窗口，已拒绝动作（未发送任何键鼠事件）。请重新 cu_screenshot。",
            {"guard_hwnd": guard_hwnd, "foreground_hwnd": now_hwnd},
        )
    return None


def _check_pointer_landing(ctx, x, y, fg_pid, mode="click", index=0):
    """指针落点窗口校验（预检与拖拽松手前复核共用）。返回 (err, landing_info)。

    规则：
      * 外壳表面（窗口类 + explorer 进程）放行（仍要过护栏）；
      * 普通窗口要求 pid 等于当前前台 pid；
      * 唯一例外：drag 的终点（mode=="drag" 且 index==1）如果落在另一个应用窗口，
        且该窗口命中了护栏策略 cross_app_drag_targets 白名单（用户写在 guard.policy.json），
        才允许作为跨应用 drop 目标；起点（index==0）仍必须是前台 pid 或外壳表面；
      * 任何落点窗口（包括白名单目标/外壳表面）都要过一次受保护窗口护栏。
    拒绝时返回 (error, None)；放行返回 (None, info)。调用方必须在注入任何键鼠事件前处理。
    """
    w32 = _mod(ctx, "win32")
    if w32 is None or not hasattr(w32, "window_from_point"):
        return _fail("engine_error",
                     "win32.window_from_point 不可用，无法校验落点窗口；"
                     "已拒绝动作（未发送任何键鼠事件）。"), None
    try:
        hwnd = w32.window_from_point(int(x), int(y))
    except Exception as exc:
        return _fail("engine_error", f"校验落点窗口失败（{exc}）；已拒绝动作。"), None
    if not hwnd:
        return _fail("engine_error",
                     f"无法获取坐标 ({int(x)},{int(y)}) 下的窗口，"
                     f"无法校验落点；已拒绝动作（未发送任何键鼠事件）。"), None
    pid = _win_pid(ctx, hwnd)
    if pid is None:
        return _fail("engine_error",
                     f"无法读取落点窗口（hwnd={hwnd}）的进程 pid，无法校验落点；已拒绝动作。"), None
    landing = _guard_window_dict(ctx, hwnd)
    if not landing:
        return _fail("engine_error",
                     f"无法读取落点窗口（hwnd={hwnd}）的信息，无法校验；已拒绝动作。"), None
    info = {"hwnd": int(hwnd), "pid": int(pid), "point": {"x": int(x), "y": int(y)},
            "landing": landing, "shell": _is_shell_surface(ctx, landing)}
    shell = info["shell"]
    if not shell and int(pid) != int(fg_pid):
        detail = {"point": {"x": int(x), "y": int(y)}, "landing_hwnd": int(hwnd),
                  "landing_pid": int(pid), "foreground_pid": int(fg_pid)}
        if mode == "drag" and index == 1:
            # 跨应用落点：先过受保护窗口护栏（策略损坏也会在这里 fail-closed），
            # 再查用户显式配置的 cross_app_drag_targets 白名单。
            guard_err = _guard_check_window(ctx, landing)
            if guard_err:
                return guard_err, None
            pol = _policy(ctx)
            allowed = False
            if pol is not None and not getattr(pol, "broken", False):
                matcher = getattr(pol, "cross_app_drag_allowed", None)
                if callable(matcher):
                    try:
                        allowed = bool(matcher(landing))
                    except Exception:
                        allowed = False
            if allowed:
                info["cross_app"] = True
                return None, info
            detail["allowlist"] = "cross_app_drag_targets"
            return _fail(
                "foreground_required",
                f"拖拽的终点 ({int(x)},{int(y)}) 落在另一个应用的窗口上（pid {pid} ≠ "
                f"前台 pid {fg_pid}），且该窗口不在跨应用拖放白名单中；已拒绝（不会把内容拖进"
                f"另一个应用）。如需允许，请由用户在护栏策略文件 guard.policy.json 的 "
                f"cross_app_drag_targets 中显式添加目标进程/窗口类；"
                f"或把终点放到前台窗口/任务栏/桌面。",
                detail,
            ), None
        if mode == "drag":
            return _fail(
                "foreground_required",
                f"拖拽的起点 ({int(x)},{int(y)}) 落在另一个应用的窗口上（pid {pid} ≠ "
                f"前台 pid {fg_pid}）：起点必须在当前前台窗口（或任务栏/桌面外壳）内。"
                f"请先用 focus_window 切到要拖出内容的窗口，或重新截图。",
                detail,
            ), None
        return _fail(
            "foreground_required",
            f"落点 ({int(x)},{int(y)}) 处的窗口属于另一个进程（pid {pid} ≠ 前台 pid "
            f"{fg_pid}）：不会点击可见但非前台的窗口。请先 focus_window 或重新截图。",
            detail,
        ), None
    guard_err = _guard_check_window(ctx, landing)
    if guard_err:
        return guard_err, None
    return None, info


def _verify_drop_point(ctx, x, y, fg_pid):
    """拖拽松手前（光标已到终点、左键仍按下）再复核一次落点（防 TOCTOU）。

    返回 None = 放行；返回 error dict = 拒绝（input 后端会先把光标移回起点再松开左键）。
    """
    err, _info = _check_pointer_landing(ctx, x, y, fg_pid, mode="drag", index=1)
    if not err:
        return None
    detail = dict(err.get("detail") or {})
    detail["phase"] = "pre_drop"
    return {
        "code": err.get("code") or "guard_blocked",
        "message": ("拖拽落点在松手前复核未通过：" + (err.get("message") or "落点窗口已变化")
                    + " 已取消拖放（先把光标移回起点再松开左键，不会落到未授权窗口）。"),
        "detail": detail,
    }


def _precheck_pointer(ctx, points, foreground, mode="click", state=None):
    """指针动作注入前一刻的落点校验（R1-04 + R1-05 + N-02）。

    * 坐标必须在屏幕/多显示器范围内（所有 mode）；
    * ``click`` / ``scroll`` / ``drag``：前台窗口必须与 guard 阶段读到的一致
      （防 TOCTOU）；
    * ``click`` / ``scroll``：落点窗口的根窗口 pid 必须等于当前前台 pid
      （owned popup/同进程子窗口按 pid 放行），或者落点是系统外壳表面
      （任务栏/桌面：class 命中且进程是 explorer，见 ``_is_shell_surface``）；
    * ``drag``：起点必须是「前台 pid 或外壳表面」；终点默认同样要求，仅当终点
      窗口命中护栏策略 ``cross_app_drag_targets`` 白名单（且过受保护窗口护栏）
      时才允许跨应用拖放（见 ``_check_pointer_landing``）；
    * ``move``：只校验坐标范围。移动光标不按下任何键，不会激活/操作落点
      窗口，因此不查落点归属、也不因落点窗口命中护栏而拒绝。

    每个落点窗口（外壳表面、白名单目标同样）都要再过一次 ``guard.check_window``。
    拒绝时返回错误 dict；调用方必须在**发出任何键鼠事件之前**返回。
    CU_LENS_FAKE_INPUT / FakeInput 只用于测试，不做窗口校验（不会发真实事件）。

    ``state``（可选 dict）：调用方传入时写入 ``foreground_pid`` / ``foreground_hwnd``，
    供拖拽松手前复核落点复用（不改变返回值）。
    """
    for x, y in points:
        err = _guard_check_point(ctx, x, y)
        if err:
            return err
    inp = _input(ctx)
    if _is_fake_backend(inp):
        return None
    if mode == "move":
        # N-02：move 只做坐标范围检查（不做前台 TOCTOU / 落点窗口校验）。
        return None

    fg_now = _foreground_window(ctx)
    if fg_now is None:
        return _fail("foreground_required",
                     "注入前无法读取前台窗口，无法校验落点；已拒绝动作（未发送任何键鼠事件）。")
    guard_hwnd = _win_hwnd(foreground) if foreground is not None else None
    now_hwnd = _win_hwnd(fg_now)
    if guard_hwnd is not None and now_hwnd is not None and int(guard_hwnd) != int(now_hwnd):
        return _fail(
            "foreground_required",
            f"前台窗口在动作执行前发生变化（护栏阶段 {guard_hwnd} → 现在 {now_hwnd}）；"
            f"为避免点到别的窗口，已拒绝动作（未发送任何键鼠事件）。请重新 cu_screenshot。",
            {"guard_hwnd": guard_hwnd, "foreground_hwnd": now_hwnd},
        )
    fg_pid = _win_pid(ctx, fg_now)
    if fg_pid is None:
        return _fail("engine_error",
                     "无法读取前台窗口的进程 pid，无法校验落点窗口；已拒绝动作。")
    if isinstance(state, dict):
        state["foreground_pid"] = int(fg_pid)
        state["foreground_hwnd"] = now_hwnd

    for index, (x, y) in enumerate(points):
        err, _info = _check_pointer_landing(ctx, x, y, fg_pid, mode=mode, index=index)
        if err:
            return err
    return None


def _foreground_ok(ctx, target_win):
    """目标窗口必须是当前前台窗口（不替用户抢焦点）。"""
    if target_win is None:
        return None
    fg = _foreground_window(ctx)
    if fg is None:
        return _fail("foreground_required",
                     "无法读取前台窗口，无法确认目标窗口在前台；已拒绝动作。")
    th = _win_hwnd(target_win)
    fh = _win_hwnd(fg)
    if th is not None and fh is not None and int(th) != int(fh):
        return _fail(
            "foreground_required",
            f"目标窗口「{_win_title(target_win) or th}」不在前台（当前前台是"
            f"「{_win_title(fg) or fh}」）。不会替你抢焦点：请先 cu_screenshot 看一眼，"
            f"或显式用 focus_window 动作切过去。",
            {"target_hwnd": th, "foreground_hwnd": fh},
        )
    if th is None:
        # 没有 hwnd 时退而看 window 自带的 foreground 标记
        flag = _win_get(target_win, "foreground")
        if flag is False:
            return _fail("foreground_required",
                         f"目标窗口「{_win_title(target_win) or '(无标题)'}」不在前台，已拒绝动作。")
    return None


# ---------------------------------------------------------------------------
# 目标解析
# ---------------------------------------------------------------------------

def _shot_age_ms(shot):
    if not isinstance(shot, dict):
        return None
    direct = shot.get("age_ms")
    if _is_number(direct):
        return max(0.0, float(direct))
    for key in ("ts", "timestamp", "created", "created_at", "time", "_ts"):
        value = shot.get(key)
        if _is_number(value):
            value = float(value)
            if value > 1e14:          # microseconds
                value /= 1e6
            elif value > 1e11:        # milliseconds
                value /= 1e3
            if value < 1e8:           # 疑似 monotonic 秒
                return max(0.0, (time.monotonic() - value) * 1000.0)
            return max(0.0, (time.time() - value) * 1000.0)
        if isinstance(value, str) and value.strip():
            try:
                text = value.strip().replace("Z", "+00:00")
                parsed = datetime.fromisoformat(text)
                return max(0.0, (datetime.now(parsed.tzinfo) - parsed).total_seconds() * 1000.0)
            except Exception:
                continue
    return None


def _solve_mark(ctx, mark_id, session=None):
    shot = _last_shot(ctx)
    if shot is None:
        return None, None, _fail("not_found",
                                 "没有最近截图（last_shot），无法解析 mark；请先 cu_screenshot。")
    session_err = _shot_session_error(shot, session)
    if session_err:
        return None, None, session_err
    controls = shot.get("controls") or shot.get("marks") or []
    if not isinstance(controls, list) or not controls:
        return None, None, _fail("not_found",
                                 "最近截图没有编号（controls/marks 为空），无法解析 mark；"
                                 "请重新 cu_screenshot 或改用 find/x,y。")
    for control in controls:
        if not isinstance(control, dict):
            continue
        try:
            cid = int(control.get("id"))
        except Exception:
            continue
        if cid != int(mark_id):
            continue
        cx = control.get("cx")
        cy = control.get("cy")
        if not (_is_number(cx) and _is_number(cy)):
            x = control.get("x")
            y = control.get("y")
            w = control.get("w")
            h = control.get("h")
            if not all(_is_number(v) for v in (x, y, w, h)):
                return None, None, _fail(
                    "not_found", f"编号 {mark_id} 缺少坐标（cx/cy 或 x/y/w/h），无法点击。")
            cx = x + w / 2.0
            cy = y + h / 2.0
        target = {
            "kind": "mark", "id": int(mark_id),
            "text": control.get("text") or "",
            "x": int(round(cx)), "y": int(round(cy)),
        }
        window = shot.get("window")
        return target, window, None
    return None, None, _fail(
        "not_found",
        f"编号 {mark_id} 不在最近截图中（共 {len(controls)} 个编号）。"
        f"编号可能已刷新：请重新 cu_screenshot 后再点。",
    )


def _solve_ixiy(ctx, ix, iy, session=None):
    shot = _last_shot(ctx)
    if shot is None:
        return None, None, _fail("not_found", "没有最近截图（last_shot），无法用 ix/iy；请先 cu_screenshot。")
    session_err = _shot_session_error(shot, session)
    if session_err:
        return None, None, session_err
    capture = shot.get("capture")
    rect = _norm_rect(capture)
    if rect is None:
        return None, None, _fail(
            "not_found",
            "最近截图缺少 capture 区域，无法把 ix/iy 换算成屏幕坐标；请改用 x/y 或重新 cu_screenshot。",
        )
    scale = shot.get("scale", 1.0)
    if not _is_number(scale) or float(scale) <= 0:
        return None, None, _fail("not_found", f"最近截图的 scale 非法（{scale!r}），无法换算 ix/iy。")
    scale = float(scale)
    image = shot.get("image") or {}
    if isinstance(image, dict):
        img_w, img_h = image.get("width"), image.get("height")
        if _is_number(img_w) and _is_number(img_h):
            if not (0 <= ix <= img_w and 0 <= iy <= img_h):
                return None, None, _fail(
                    "not_found",
                    f"图内坐标 ({ix},{iy}) 超出最近截图范围 {int(img_w)}x{int(img_h)}。",
                )
    x = int(round(rect["x"] + ix / scale))
    y = int(round(rect["y"] + iy / scale))
    target = {"kind": "image", "ix": int(ix), "iy": int(iy), "x": x, "y": y}
    return target, shot.get("window"), None


# ---- 视觉锚点 / 图片目标（PROTOCOL §A.3） --------------------------------

def _shot_meta(ctx, shot_num, session):
    """取 shot 元数据；不存在/过期/跨会话返回 not_found 错误。"""
    metas = getattr(ctx, "shots_meta", None)
    if not isinstance(metas, dict) or not metas:
        return None, _fail("not_found",
                           "没有可用的截图元数据（shots_meta 为空）；请先 cu_screenshot。")
    meta = metas.get(shot_num)
    if not isinstance(meta, dict):
        return None, _fail(
            "not_found",
            f"截图 {shot_num} 的元数据不存在或已过期（引擎只保留最近 20 张）；请重新 cu_screenshot。",
            {"shot": shot_num},
        )
    meta_session = meta.get("session")
    if meta_session and session and str(meta_session) != str(session):
        return None, _fail(
            "not_found",
            f"截图 {shot_num} 属于会话「{meta_session}」，与当前会话「{session}」不一致；"
            f"模板/坐标不能跨会话复用。请先在当前会话 cu_screenshot。",
            {"shot": shot_num, "shot_session": str(meta_session), "session": str(session)},
        )
    raw_path = meta.get("raw_path")
    if not raw_path or not Path(str(raw_path)).is_file():
        return None, _fail(
            "not_found",
            f"截图 {shot_num} 的原图已轮转删除（{raw_path}）；请重新 cu_screenshot。",
            {"shot": shot_num, "raw_path": raw_path},
        )
    return meta, None


def _shot_number(ctx, spec, session):
    """image.shot 缺省 = 最近一张截图；返回 (shot, meta, error)。"""
    shot_num = spec.get("shot")
    if shot_num is None:
        shot = _last_shot(ctx)
        if shot is None or shot.get("shot") is None:
            return None, None, _fail(
                "not_found", "没有最近截图（last_shot）；image 目标请先 cu_screenshot 或显式给 shot。")
        shot_num = shot.get("shot")
        shot_session_err = _shot_session_error(shot, session)
        if shot_session_err:
            return None, None, shot_session_err
    try:
        shot_num = int(shot_num)
    except (TypeError, ValueError):
        return None, None, _fail("bad_args", f"image.shot 必须是整数（收到 {shot_num!r}）")
    meta, err = _shot_meta(ctx, shot_num, session)
    if err:
        return None, None, err
    return shot_num, meta, None


def _box_from_target(value, key="box"):
    box = value.get(key) if isinstance(value, dict) else None
    try:
        out = {k: int(box[k]) for k in ("x", "y", "w", "h")}
    except (TypeError, KeyError, ValueError):
        return None
    if out["w"] <= 0 or out["h"] <= 0:
        return None
    return out


def _expand_box(box, factor=3):
    pad_x = box["w"] * (factor - 1) / 2.0
    pad_y = box["h"] * (factor - 1) / 2.0
    return {"x": int(round(box["x"] - pad_x)), "y": int(round(box["y"] - pad_y)),
            "w": int(round(box["w"] * factor)), "h": int(round(box["h"] * factor))}


def _clip_region(region, rect):
    x0 = max(int(rect["x"]), int(region["x"]))
    y0 = max(int(rect["y"]), int(region["y"]))
    x1 = min(int(rect["x"]) + int(rect["w"]), int(region["x"]) + int(region["w"]))
    y1 = min(int(rect["y"]) + int(rect["h"]), int(region["y"]) + int(region["h"]))
    return {"x": x0, "y": y0, "w": max(0, x1 - x0), "h": max(0, y1 - y0)}


def _locate_image(ctx, spec, session):
    """在当前帧里按外观定位 ``image.box``；返回 (match, grab_rect, window, shot, error)。"""
    capture = _mod(ctx, "capture")
    anchors = _mod(ctx, "anchors")
    if capture is None or not hasattr(capture, "grab"):
        return None, None, None, None, _fail("unsupported", "截图模块不可用，无法定位图片目标。")
    if anchors is None:
        return None, None, None, None, _fail("engine_error", "engine/anchors.py 未就绪。")

    shot_num, meta, err = _shot_number(ctx, spec, session)
    if err:
        return None, None, None, None, err
    box = _box_from_target(spec, "box")
    if box is None:
        return None, None, None, None, _fail(
            "bad_args", "image.box 必填，且必须是 {x,y,w,h}（屏幕坐标）。")

    src_cap = meta.get("capture") or {}
    box_raw = {"x": box["x"] - int(src_cap.get("x") or 0),
               "y": box["y"] - int(src_cap.get("y") or 0),
               "w": box["w"], "h": box["h"]}
    try:
        patch = anchors.extract(meta.get("raw_path"), box_raw)
    except Exception as exc:
        return None, None, None, None, _fail(
            "bad_args", f"模板裁剪失败（box 越界/太小）：{exc}", {"box": box})

    target = meta.get("target") or "foreground"
    window = meta.get("window")
    try:
        grab = capture.grab(target, _grab_selector(window), None, False, _screen_info(ctx))
    except Exception as exc:
        return None, None, None, None, _fail("engine_error", f"重新截图失败：{exc}")
    image = _image_from_result(grab)
    rect = _rect_from_result(grab) or {"x": 0, "y": 0, "w": 0, "h": 0}
    if image is None:
        return None, None, None, None, _fail("engine_error", "重新截图没有返回图像。")
    # 目标窗口以**当前帧**为准（meta 里的窗口只用于选择截图目标）。
    grab_window = grab.get("window") if isinstance(grab, dict) else getattr(grab, "window", None)
    if grab_window:
        window = grab_window

    region = _box_from_target(spec, "region") if spec.get("region") is not None else None
    if region is None:
        region = _expand_box(box, 3)
    region = _clip_region(region, rect)
    if region["w"] <= 0 or region["h"] <= 0:
        return None, rect, window, shot_num, _fail(
            "not_found", "搜索范围（region）与当前帧没有交集；未点击。",
            {"region": region, "shot": shot_num})
    img_region = {"x": region["x"] - int(rect["x"]), "y": region["y"] - int(rect["y"]),
                  "w": region["w"], "h": region["h"]}
    min_score = float(spec.get("min_score", 0.72) or 0.72)
    scales = spec.get("scales") or [0.9, 1.0, 1.1]
    try:
        located = anchors.locate(image, patch, region=img_region, scales=scales,
                                 min_score=min_score, limit=3)
    except Exception as exc:
        return None, None, None, None, _fail("engine_error", f"图片定位失败：{exc}")

    best = located.get("best")
    if not best:
        best_score = None
        try:
            probe = anchors.locate(image, patch, region=img_region, scales=scales,
                                   min_score=-1.0, limit=1)
            if probe.get("best"):
                best_score = probe["best"].get("score")
        except Exception:
            pass
        return None, rect, window, shot_num, _fail(
            "not_found",
            f"当前画面没有找到图片目标（阈值 {located.get('threshold', min_score)}，"
            f"最高分 {best_score}）；未点击。可换 min_score/region 或重新 cu_screenshot。",
            {"best_score": best_score, "threshold": located.get("threshold", min_score),
             "shot": shot_num, "box": box},
        )

    match = {
        "x": int(best["x"]) + int(rect["x"]),
        "y": int(best["y"]) + int(rect["y"]),
        "w": int(best["w"]),
        "h": int(best["h"]),
        "score": best.get("score"),
        "scale": best.get("scale"),
    }
    return match, rect, window, shot_num, None


def _solve_image(ctx, spec, session=None):
    session = session or _session(ctx) or None
    match, _rect, window, shot_num, err = _locate_image(ctx, spec.get("image") or {}, session)
    if err:
        return None, None, err
    # x/y 是**点击点**（匹配框中心，和 mark 一致）；w/h 是匹配框尺寸。
    target = {"kind": "image",
              "x": match["x"] + match["w"] // 2, "y": match["y"] + match["h"] // 2,
              "w": match["w"], "h": match["h"],
              "box": {"x": match["x"], "y": match["y"],
                      "w": match["w"], "h": match["h"]},
              "score": match.get("score"), "shot": shot_num}
    return target, window, None


def _solve_anchor(ctx, anchor_id, session=None):
    session = session or _session(ctx) or None
    registry = getattr(ctx, "anchors", None)
    if not isinstance(registry, dict) or anchor_id not in registry:
        return None, None, _fail(
            "not_found",
            f"锚点 {anchor_id!r} 不存在或已过期；请重新 cu_screenshot 并在 anchors 里注册该锚点。",
            {"anchor": anchor_id},
        )
    entry = registry.get(anchor_id)
    if not isinstance(entry, dict):
        return None, None, _fail("not_found", f"锚点 {anchor_id!r} 数据损坏；请重新 see。")
    anchor_session = entry.get("session")
    if anchor_session and session and str(anchor_session) != str(session):
        return None, None, _fail(
            "not_found",
            f"锚点 {anchor_id!r} 属于会话「{anchor_session}」，与当前会话「{session}」不一致；"
            f"请先在当前会话重新 cu_screenshot 并注册锚点。",
            {"anchor": anchor_id, "anchor_session": str(anchor_session), "session": str(session)},
        )
    box = _box_from_target(entry, "box")
    if box is None:
        return None, None, _fail("not_found", f"锚点 {anchor_id!r} 缺少有效坐标；请重新 see。")
    target = {"kind": "anchor", "id": anchor_id,
              "x": box["x"] + box["w"] // 2, "y": box["y"] + box["h"] // 2,
              "w": box["w"], "h": box["h"], "box": dict(box),
              "score": entry.get("score"), "shot": entry.get("shot")}
    window = entry.get("window") or (_last_shot(ctx) or {}).get("window")
    return target, window, None


def _norm_text(value) -> str:
    if value is None:
        return ""
    text = unicodedata.normalize("NFKC", str(value)).lower()
    return "".join(text.split())


def _normalize_text_with(ctx, value) -> str:
    fm = _mod(ctx, "find")
    if fm is not None and hasattr(fm, "normalize"):
        try:
            return fm.normalize(value)
        except Exception:
            pass
    return _norm_text(value)


def _norm_match(match) -> dict | None:
    if not isinstance(match, dict):
        return None
    try:
        x = int(round(float(match.get("x", 0))))
        y = int(round(float(match.get("y", 0))))
        w = int(round(float(match.get("w", 0))))
        h = int(round(float(match.get("h", 0))))
    except Exception:
        return None
    out = {"text": match.get("text") or "", "x": x, "y": y, "w": w, "h": h}
    score = match.get("score")
    if _is_number(score):
        out["score"] = float(score)
    return out


def _screenify_line(line, rect, sx, sy) -> dict | None:
    if not isinstance(line, dict):
        return None
    try:
        out = dict(line)
        out["x"] = int(round(float(line.get("x", 0)) * sx + rect["x"]))
        out["y"] = int(round(float(line.get("y", 0)) * sy + rect["y"]))
        out["w"] = int(round(float(line.get("w", 0)) * sx))
        out["h"] = int(round(float(line.get("h", 0)) * sy))
        words = line.get("words")
        if isinstance(words, list):
            new_words = []
            for word in words:
                if not isinstance(word, dict):
                    continue
                try:
                    nw = dict(word)
                    nw["x"] = int(round(float(word.get("x", 0)) * sx + rect["x"]))
                    nw["y"] = int(round(float(word.get("y", 0)) * sy + rect["y"]))
                    nw["w"] = int(round(float(word.get("w", 0)) * sx))
                    nw["h"] = int(round(float(word.get("h", 0)) * sy))
                    new_words.append(nw)
                except Exception:
                    continue
            out["words"] = new_words
        return out
    except Exception:
        return None


def _tmp_image(ctx, image, fmt="PNG", **save_kwargs):
    """把截图保存到引擎 home 的 tmp/ 下，返回路径（调用方负责删除）。

    OCR 只需要一张能被 System.Drawing / BitmapDecoder 读出的图。整窗截图存 PNG
    默认压缩（level 6）在 2880×1704 上要 400ms+，而 BMP 是同尺寸无损位图、落盘
    ~14ms，OCR 侧解码也更快；所以 find/expect 的临时图优先用 BMP（见
    ``_ocr_lines_from_window``，失败会退回 PNG）。
    """
    base = _home(ctx)
    if base is not None:
        base = Path(base) / "tmp"
    else:
        base = Path(tempfile.gettempdir())
    suffix = "." + fmt.lower()
    try:
        base.mkdir(parents=True, exist_ok=True)
        fd, path = tempfile.mkstemp(prefix="cu-lens-act-", suffix=suffix, dir=str(base))
        os.close(fd)
    except Exception as exc:
        return None, _fail("engine_error", f"无法创建临时截图文件：{exc}")
    try:
        try:
            image.save(path, fmt, **save_kwargs)
        except TypeError:
            # 测试替身/旧版 save 只接受 (path, fmt)
            image.save(path, fmt)
    except Exception as exc:
        try:
            os.unlink(path)
        except Exception:
            pass
        return None, _fail("engine_error", f"无法保存临时截图：{exc}")
    return path, None


# OCR 后端是否接受 BMP 输入。第一次 BMP 失败后置 False，本进程后续直接存 PNG，
# 避免每次都多花一次 OCR 往返。
_OCR_BMP_SUPPORTED = True
_OCR_BMP_MAX_PIXELS = 20000000  # 4K≈8.3M；再大就回到 PNG，避免几十 MB 临时位图


def _ocr_recognize(ocr, path, lang):
    try:
        return ocr.recognize(path, lang)
    except TypeError:
        return ocr.recognize(path)


def _ocr_lines_from_window(ctx, window):
    """截指定/前台窗口并 OCR，返回屏幕坐标 lines。"""
    global _OCR_BMP_SUPPORTED
    capture = _mod(ctx, "capture")
    ocr = getattr(ctx, "ocr", None)
    if capture is None:
        return None, _fail("ocr_unavailable", "截图模块不可用，无法重新识别文本。")
    if ocr is None:
        return None, _fail("ocr_unavailable", "OCR 服务不可用，无法重新识别文本。")
    win_dict = _window_dict(ctx, window)
    target = "window" if win_dict else "foreground"
    try:
        grab = _grab(ctx, target, _grab_selector(win_dict), None)
    except Exception as exc:
        return None, _fail("engine_error", f"截图失败：{exc}")
    image = getattr(grab, "image", None) if not isinstance(grab, dict) else grab.get("image")
    if image is None:
        return None, _fail("engine_error", "截图没有返回图像。")
    rect = _norm_rect(getattr(grab, "screen_rect", None))
    if rect is None and isinstance(grab, dict):
        rect = _norm_rect(grab.get("screen_rect"))
    lang = _cfg_key(ctx, "ocr_lang", "ocrLang") or None
    ocr_mod = _mod(ctx, "ocr_client")
    tmp_dir = None
    home = _home(ctx)
    if home is not None:
        tmp_dir = str(Path(home) / "tmp")
    try:
        if ocr_mod is not None and hasattr(ocr_mod, "recognize_image"):
            result = ocr_mod.recognize_image(ocr, image, lang=lang, tmp_dir=tmp_dir, prefix="find-ocr-")
        else:
            path, err = _tmp_image(ctx, image, "PNG", compress_level=1)
            if err:
                return None, err
            try:
                result = _ocr_recognize(ocr, path, lang)
            finally:
                try:
                    os.unlink(path)
                except Exception:
                    pass
    except Exception as exc:
        return None, _fail("ocr_unavailable", f"OCR 识别失败：{exc}")
    if isinstance(result, (list, tuple)):
        result = {"ok": True, "lines": list(result)}
    if not isinstance(result, dict) or result.get("ok") is False:
        message = "OCR 识别失败（无结果）"
        if isinstance(result, dict):
            message = str(result.get("error") or result.get("message") or message)
        return None, _fail("ocr_unavailable", message)
    lines = result.get("lines") or []
    if not isinstance(lines, list):
        return None, _fail("engine_error", "OCR 返回的 lines 不是数组。")
    if rect is None:
        rect = {"x": 0, "y": 0, "w": 0, "h": 0}
        try:
            rect["w"], rect["h"] = int(image.width), int(image.height)
        except Exception:
            pass
    sx = sy = 1.0
    try:
        img_w, img_h = int(image.width), int(image.height)
        if img_w > 0 and img_h > 0 and rect["w"] > 0 and rect["h"] > 0:
            sx = rect["w"] / img_w
            sy = rect["h"] / img_h
    except Exception:
        pass
    screen_lines = []
    for line in lines:
        converted = _screenify_line(line, rect, sx, sy)
        if converted is not None:
            screen_lines.append(converted)
    return {"lines": screen_lines, "rect": rect}, None


def _find_search(ctx, lines, query, near=None):
    fm = _mod(ctx, "find")
    if fm is not None and hasattr(fm, "search"):
        try:
            if near is not None:
                try:
                    matches = fm.search(lines, query, near=near, limit=10)
                except TypeError:
                    matches = fm.search(lines, query, limit=10)
            else:
                matches = fm.search(lines, query, limit=10)
        except TypeError:
            try:
                matches = fm.search(lines, query)
            except Exception as exc:
                return None, _fail("engine_error", f"find.search 失败：{exc}")
        except Exception as exc:
            return None, _fail("engine_error", f"find.search 失败：{exc}")
        return [m for m in (_norm_match(x) for x in (matches or [])) if m], None
    # 降级：朴素子串匹配
    query_n = _norm_text(query)
    matches = []
    for line in lines or []:
        if not isinstance(line, dict):
            continue
        if query_n and query_n in _norm_text(line.get("text")):
            norm = _norm_match(line)
            if norm:
                matches.append(norm)
    if near is not None and len(matches) > 1:
        nx, ny = float(near[0]), float(near[1])
        matches.sort(key=lambda m: ((float(m.get("x", 0)) + float(m.get("w", 0)) / 2.0 - nx) ** 2
                                    + (float(m.get("y", 0)) + float(m.get("h", 0)) / 2.0 - ny) ** 2))
    return matches, None


def _normalize_near(value):
    """near 接受 [x,y] 或 {x,y}（屏幕物理坐标），非法返回 None。"""
    if value is None:
        return None
    try:
        if isinstance(value, dict):
            x, y = value.get("x"), value.get("y")
        elif isinstance(value, (list, tuple)) and len(value) >= 2:
            x, y = value[0], value[1]
        else:
            return None
        if isinstance(x, bool) or isinstance(y, bool) or x is None or y is None:
            return None
        return [float(x), float(y)]
    except (TypeError, ValueError):
        return None


def _hot_frame_verified(ctx):
    """热缓存 watcher 是否刚逐像素确认过「画面仍与最近截图一致」。"""
    hot = getattr(ctx, "hot", None)
    if hot is None:
        return False
    fn = getattr(hot, "is_current_frame_verified", None)
    if not callable(fn):
        return False
    try:
        return bool(fn())
    except Exception:
        return False


def _solve_find(ctx, spec, session=None):
    query = spec.get("find")
    match_index = spec.get("match_index")
    match_text = spec.get("match_text")
    shot = _last_shot(ctx)
    if shot is not None and _shot_session_error(shot, session):
        # 不跨会话复用最近截图的文本/窗口：当作没有 last_shot，重新截图+OCR。
        shot = None
    shot_window = shot.get("window") if isinstance(shot, dict) else None
    age = _shot_age_ms(shot) if shot is not None else None
    notes = []
    lines = None
    source = None
    scope_window = shot_window

    near_pt = _normalize_near(spec.get("near"))
    fresh_texts = None
    if isinstance(shot, dict):
        all_t = shot.get("all_texts")
        if isinstance(all_t, list) and all_t:
            fresh_texts = all_t
        elif isinstance(shot.get("texts"), list) and shot.get("texts"):
            fresh_texts = shot.get("texts")
    if (fresh_texts is not None and age is not None
            and (age < FIND_FRESH_MS or _hot_frame_verified(ctx))):
        lines = fresh_texts
        source = "last_shot"
        notes.append(f"使用最近截图文本（{int(age)}ms 前，新鲜）")
    else:
        if not scope_window:
            scope_window = _foreground_window(ctx)
        guard_err = _guard_check_window(ctx, scope_window) if scope_window else None
        if guard_err:
            guard_err = dict(guard_err)
            guard_err["refused"] = True
            return None, None, guard_err
        ocr_result, err = _ocr_lines_from_window(ctx, scope_window)
        if err is None:
            lines = ocr_result["lines"]
            source = "ocr"
            scope_window = scope_window or _foreground_window(ctx)
            notes.append("重新截图+OCR 识别（最近截图缺失或已过期）")
        else:
            if fresh_texts is not None:
                age_text = f"{int(age)}ms 前" if age is not None else "时间未知"
                return None, None, _fail(
                    "not_found",
                    f"最近截图已过期（{age_text}），重新截图+OCR 识别失败："
                    f"{err.get('message')}；为避免按旧位置点错，本次不点击。"
                    f"请重新 cu_screenshot 后再 find，或改用 mark/x,y。",
                    {"source": "stale", "ocr_error": err},
                )
            return None, None, err
    if not lines:
        return None, None, _fail("not_found",
                                 f"没有可搜索的文本（{source or '无来源'}），找不到「{query}」。")
    matches, err = _find_search(ctx, lines, query, near=near_pt)
    if err:
        return None, None, err
    # 最近截图全量文本里没搜到：补一次快速 OCR（已预缩，约几百毫秒）再搜，避免刚变化的界面假阴性。
    if not matches and source == "last_shot":
        fb_window = scope_window or _foreground_window(ctx)
        fb_guard = _guard_check_window(ctx, fb_window) if fb_window else None
        if not fb_guard:
            fb_ocr, fb_err = _ocr_lines_from_window(ctx, fb_window)
            if fb_err is None and fb_ocr and fb_ocr.get("lines"):
                m2, err2 = _find_search(ctx, fb_ocr["lines"], query, near=near_pt)
                if not err2 and m2:
                    matches = m2
                    source = "ocr"
                    scope_window = fb_window
                    notes.append("最近截图未命中，重新 OCR 命中")
    if not matches:
        return None, None, _fail(
            "not_found",
            f"在当前画面文本里没有找到「{query}」。可以重新 cu_screenshot 看最新编号，"
            f"或换一个更短/更显眼的关键词。",
            {"query": query, "source": source},
        )
    candidates = []
    for i, match in enumerate(matches, start=1):
        candidates.append({
            "index": i, "text": match["text"],
            "x": match["x"], "y": match["y"], "w": match["w"], "h": match["h"],
            **({"score": match["score"]} if "score" in match else {}),
        })
    chosen = None
    if match_index is not None:
        if not (1 <= match_index <= len(candidates)):
            return None, None, _fail(
                "not_found",
                f"match_index={match_index} 超出候选数（共 {len(candidates)} 个），未点击。",
                {"candidates": candidates, "ambiguous": len(candidates) > 1},
            )
        chosen = candidates[match_index - 1]
    elif match_text is not None:
        target_norm = _normalize_text_with(ctx, match_text)
        picked = [c for c in candidates if _normalize_text_with(ctx, c["text"]) == target_norm]
        if not picked:
            picked = [c for c in candidates if target_norm in _normalize_text_with(ctx, c["text"])]
        if not picked:
            return None, None, _fail(
                "not_found",
                f"候选里没有任何文本匹配 match_text={match_text!r}，未点击。",
                {"candidates": candidates},
            )
        if len(picked) > 1:
            return None, None, _fail(
                "not_found",
                f"match_text={match_text!r} 仍匹配到 {len(picked)} 个候选，未点击；"
                f"请改用 match_index。",
                {"candidates": candidates, "ambiguous": True},
            )
        chosen = picked[0]
    elif near_pt is not None and len(candidates) > 1:
        # 显式给了 near:[x,y] 就是要就近消歧：直接选中心离 near 最近的候选，不返回 ambiguous 逼模型再试一轮。
        def _dist_to_near(c):
            cx = float(c["x"]) + float(c["w"]) / 2.0
            cy = float(c["y"]) + float(c["h"]) / 2.0
            return (cx - near_pt[0]) ** 2 + (cy - near_pt[1]) ** 2
        chosen = min(candidates, key=_dist_to_near)
        notes.append("多个候选按 near 就近消歧")
    elif len(candidates) == 1:
        chosen = candidates[0]
    else:
        # 多个命中：默认不点（严格按需求，宁可让模型带 match_index 重试，也不赌）
        return None, None, _fail(
            "not_found",
            f"「{query}」有 {len(candidates)} 个候选，默认不点击（避免点错）。"
            f"请带 match_index（1..{len(candidates)}）、match_text 或 near:[x,y] 就近消歧，"
            f"或改用 mark 编号。",
            {"candidates": candidates, "ambiguous": True},
        )
    x = int(round(chosen["x"] + chosen["w"] / 2.0))
    y = int(round(chosen["y"] + chosen["h"] / 2.0))
    target = {
        "kind": "find", "query": query, "text": chosen["text"],
        "match_index": chosen["index"], "x": x, "y": y,
        "source": source, "candidates": candidates,
    }
    return target, scope_window, None


def _solve_target(ctx, spec, foreground, session=None):
    """返回 (target, window, error)。target 可能带 _window 之外的字段。"""
    kind = _target_kinds(spec)
    if not kind:
        return None, None, _fail("bad_args", f"动作 {spec.get('action')!r} 缺少目标。")
    kind = kind[0]
    if kind == "mark":
        return _solve_mark(ctx, spec.get("mark"), session)
    if kind == "find":
        return _solve_find(ctx, spec, session)
    if kind == "xy":
        target = {"kind": "point", "x": int(spec["x"]), "y": int(spec["y"])}
        return target, foreground, None
    if kind == "ixiy":
        return _solve_ixiy(ctx, int(spec["ix"]), int(spec["iy"]), session)
    if kind == "image":
        return _solve_image(ctx, spec, session)
    if kind == "anchor":
        return _solve_anchor(ctx, spec["anchor"], session)
    return None, None, _fail("bad_args", f"无法识别的目标：{kind}")


# ---------------------------------------------------------------------------
# vis / 截图 / diff
# ---------------------------------------------------------------------------

def _vis_enabled(ctx) -> bool:
    env = os.environ.get("CU_LENS_VIS")
    if env is not None:
        return env.strip().lower() not in ("", "0", "false", "off", "no")
    vis = getattr(ctx, "vis", None)
    if vis is None:
        enabled = _cfg_key(ctx, "vis_default", "visDefault", default=True)
        return bool(enabled)
    if isinstance(vis, bool):
        return vis
    for attr in ("is_enabled", "enabled"):
        try:
            value = getattr(vis, attr)
        except Exception:
            continue
        try:
            return bool(value() if callable(value) else value)
        except Exception:
            continue
    status = getattr(vis, "status", None)
    if callable(status):
        try:
            data = status()
            if isinstance(data, dict) and "enabled" in data:
                return bool(data["enabled"])
        except Exception:
            pass
    if isinstance(vis, dict) and "enabled" in vis:
        return bool(vis["enabled"])
    return bool(_cfg_key(ctx, "vis_default", "visDefault", default=True))


def _rect_from_result(res):
    if isinstance(res, dict):
        return _norm_rect(res.get("screen_rect"))
    return _norm_rect(getattr(res, "screen_rect", None))


def _image_from_result(res):
    if isinstance(res, dict):
        return res.get("image")
    return getattr(res, "image", None)


def _grab(ctx, target, selector, region):
    """抓屏：优先可选软接口 ``ctx.fast_grab``（热缓存/快速抓屏），否则 capture.grab。

    ``fast_grab`` 必须接受与 :func:`capture.grab` 相同的 5 个位置参数
    （target, window, region, include_chrome, screen_info），返回带 ``image`` /
    ``screen_rect`` 的对象或字典。接口不存在/抛异常时静默回退，动作语义不变。
    """
    capture = _mod(ctx, "capture")
    screen = _screen_info(ctx)
    fast = getattr(ctx, "fast_grab", None)
    if callable(fast):
        try:
            return fast(target, selector, region, False, screen)
        except Exception:
            pass
    return capture.grab(target, selector, region, False, screen)


def _snap(ctx, mode, point=None, window=None):
    """截图并生成 vis 快照。mode: point（目标窗口整窗，缺窗口时退回点附近）/ window。"""
    vis = _mod(ctx, "vis")
    capture = _mod(ctx, "capture")
    if vis is None or capture is None or not hasattr(vis, "capture_snapshot"):
        return None, "vis/capture 不可用"
    if not hasattr(capture, "grab"):
        return None, "capture.grab 不可用"
    region = None
    target = "foreground"
    win_dict = None
    if mode == "point" and point is not None:
        # 点动作比「整个目标窗口」，不是只比点击点附近：状态栏/提示条/远端表单校验
        # 往往离点击点很远，只截 200×200 会让 changed 永远看不到它们。
        win_dict = _window_dict(ctx, window)
        target = "window" if win_dict else "foreground"
        if win_dict is None:
            # 没有窗口信息（例如整屏坐标点击）：退回前台窗口；再不行才用点附近兜底。
            fg = _foreground_window(ctx)
            win_dict = _window_dict(ctx, fg)
            if win_dict is None:
                px, py = int(point[0]), int(point[1])
                region = {"x": px - CLICK_DIFF_RADIUS, "y": py - CLICK_DIFF_RADIUS,
                          "w": CLICK_DIFF_RADIUS * 2, "h": CLICK_DIFF_RADIUS * 2}
                target = "screen"
    else:
        win_dict = _window_dict(ctx, window)
        target = "window" if win_dict else "foreground"
    try:
        res = _grab(ctx, target, _grab_selector(win_dict), region)
    except Exception as exc:
        return None, f"截图失败：{exc}"
    image = _image_from_result(res)
    if image is None:
        return None, "截图没有图像"
    try:
        snap = vis.capture_snapshot(image, None)
    except TypeError:
        try:
            snap = vis.capture_snapshot(image)
        except Exception as exc:
            return None, f"vis.capture_snapshot 失败：{exc}"
    except Exception as exc:
        return None, f"vis.capture_snapshot 失败：{exc}"
    return {"snap": snap, "rect": _rect_from_result(res), "image": image}, None


def _take_snap(ctx, mode, point=None, window=None, notes=None):
    """_snap 的便捷包装：失败返回 None 并把原因写进 notes。"""
    snap, err = _snap(ctx, mode, point=point, window=window)
    if err:
        if notes is not None:
            notes.append(f"截图失败（影响 changed 判定）：{err}")
        return None
    return snap


def _map_region(region, rect, image):
    if region is None:
        return None
    if rect is None:
        return dict(region)
    try:
        img_w = int(getattr(image, "width", 0)) or rect["w"]
        img_h = int(getattr(image, "height", 0)) or rect["h"]
        sx = rect["w"] / img_w if img_w else 1.0
        sy = rect["h"] / img_h if img_h else 1.0
        return {
            "x": int(round(rect["x"] + region["x"] * sx)),
            "y": int(round(rect["y"] + region["y"] * sy)),
            "w": int(round(region["w"] * sx)),
            "h": int(round(region["h"] * sy)),
        }
    except Exception:
        return dict(region)


def _diff(ctx, before, after):
    vis = _mod(ctx, "vis")
    if vis is None or not hasattr(vis, "diff"):
        return None
    try:
        result = vis.diff(before["snap"], after["snap"], None, 32)
    except TypeError:
        try:
            result = vis.diff(before["snap"], after["snap"])
        except Exception as exc:
            _warn(f"vis.diff 失败：{exc}")
            return None
    except Exception as exc:
        _warn(f"vis.diff 失败：{exc}")
        return None
    if not isinstance(result, dict):
        return None
    ratio = result.get("ratio", 0.0)
    try:
        ratio = float(ratio)
    except Exception:
        ratio = 0.0
    changed = result.get("changed", None)
    if changed not in (True, False, None):
        changed = bool(changed)
    regions = []
    for region in result.get("regions") or []:
        norm = _norm_rect(region)
        if norm:
            mapped = _map_region(norm, before.get("rect"), before.get("image"))
            if mapped:
                regions.append(mapped)
    return {"changed": changed, "ratio": ratio, "regions": regions}


def _window_changed(before_fg, after_fg):
    if before_fg is None or after_fg is None:
        return None
    bh, ah = _win_hwnd(before_fg), _win_hwnd(after_fg)
    if bh is not None and ah is not None and bh != ah:
        return True
    bt, at = _win_title(before_fg), _win_title(after_fg)
    if bt is not None and at is not None and bt != at:
        return True
    return False


def _finalize_change(ctx, vis_enabled, before, after, before_fg, after_fg, notes):
    if not vis_enabled:
        notes.append("vis 关闭，未做前后帧比对")
        return None, None
    if before is None or after is None:
        notes.append("前后截图不可用，changed 无法判定")
        return None, None
    diff = _diff(ctx, before, after)
    window_changed = _window_changed(before_fg, after_fg)
    if diff is None:
        if window_changed:
            return True, {"ratio": None, "regions": [], "window_changed": True}
        notes.append("vis.diff 不可用，changed 无法判定")
        return None, None
    pixel_changed = diff.get("changed")
    if pixel_changed is None:
        pixel_changed = diff.get("ratio", 0.0) > 0.002
    if window_changed:
        changed = True
    else:
        changed = bool(pixel_changed)
    change = {"ratio": diff.get("ratio", 0.0), "regions": diff.get("regions") or []}
    if window_changed:
        change["window_changed"] = True
    return changed, change


# ---------------------------------------------------------------------------
# 输入执行辅助
# ---------------------------------------------------------------------------

def _input(ctx):
    return getattr(ctx, "input", None)


def _cursor_of(ctx):
    inp = _input(ctx)
    if inp is None or not hasattr(inp, "cursor"):
        return None
    try:
        cur = inp.cursor()
    except Exception:
        return None
    if isinstance(cur, dict):
        x, y = cur.get("x"), cur.get("y")
    elif isinstance(cur, (tuple, list)) and len(cur) >= 2:
        x, y = cur[0], cur[1]
    else:
        return None
    if not (_is_number(x) and _is_number(y)):
        return None
    return {"x": int(x), "y": int(y)}


def _backend_failure(res):
    if not isinstance(res, dict):
        return _fail("engine_error", "输入后端返回了非法结果（不是对象）。")
    if res.get("ok", True) is False:
        code = res.get("code") or "input_blocked"
        if code not in ERROR_CODES:
            code = "input_blocked"
        return {
            "code": code,
            "message": res.get("message") or "输入注入失败。",
            "detail": res.get("detail") or {},
        }
    return None


def _verify_cursor(ctx, x, y):
    cur = _cursor_of(ctx)
    if cur is None or cur.get("x") is None:
        return None, _fail("input_blocked",
                           "无法回读光标位置，无法确认注入是否生效；按注入失败处理。")
    dx = cur["x"] - int(x)
    dy = cur["y"] - int(y)
    dev = int(round(math.hypot(dx, dy)))
    if dev > CURSOR_TOLERANCE_PX:
        return cur, _fail(
            "input_blocked",
            f"注入后光标未到达目标：目标 ({int(x)},{int(y)})，实际 ({cur['x']},{cur['y']})，"
            f"偏差 {dev}px（阈值 {CURSOR_TOLERANCE_PX}px）。可能被系统/沙箱静默拦截，"
            f"不会假装成功。",
            {"target": {"x": int(x), "y": int(y)}, "actual": cur,
             "deviation_px": dev, "tolerance_px": CURSOR_TOLERANCE_PX},
        )
    return cur, None


def _error_result(error, refused=False, **extra):
    result = {
        "ok": False,
        "refused": bool(refused),
        "changed": None,
        "change": None,
        "error": error,
    }
    detail = error.get("detail") if isinstance(error, dict) else None
    if isinstance(detail, dict):
        if detail.get("candidates"):
            result["candidates"] = detail["candidates"]
        if detail.get("ambiguous"):
            result["ambiguous"] = True
    result.update(extra)
    return result


def _settle(ms):
    if ms and ms > 0:
        time.sleep(int(ms) / 1000.0)


# 提前探测的判定：单次前后快照（grab+snapshot）耗时至少 5ms（真实抓屏）且
# settle 窗口足够装下探测 + 一次快照时才启用；测试替身/慢抓屏下退回纯 sleep。
_SETTLE_PROBE_MIN_SNAP_MS = 5.0
_SETTLE_PROBE_RATIO = 2.5
_SETTLE_PROBE_MAX_DELAY_MS = 45.0


def _settle_then_after(ctx, opts, vis_enabled, before, mode, point=None, window=None,
                       notes=None, snap_ms=None):
    """等待 settle 并返回可能的 after 快照。

    - 默认语义不变：``sleep(settle_ms)``，由调用方再抓一次 after。
    - 若刚测过 before 快照的真实耗时 ``snap_ms``，且 settle 窗口远大于它，
      则在 settle 前段（≤45ms）先抓一张探测帧 diff：一旦确认画面已变化就提前
      结束等待并把该帧当 after（只提前、绝不提前返回 changed=false）。
      未变化时补足剩余等待时间，整体 wall-clock 不增加，只是多抓一帧。
    """
    settle_ms = opts["settle_ms"]
    watchable = (
        vis_enabled and before is not None and snap_ms is not None
        and settle_ms > 0 and snap_ms >= _SETTLE_PROBE_MIN_SNAP_MS
        and settle_ms >= _SETTLE_PROBE_RATIO * snap_ms
    )
    if not watchable:
        _settle(settle_ms)
        return None
    started = time.monotonic()
    deadline = started + settle_ms / 1000.0
    delay = min(settle_ms * 0.35, _SETTLE_PROBE_MAX_DELAY_MS) / 1000.0
    remaining = delay - (time.monotonic() - started)
    if remaining > 0:
        time.sleep(remaining)
    probe = _take_snap(ctx, mode, point=point, window=window, notes=None)
    if probe is not None:
        try:
            result = _diff(ctx, before, probe)
        except Exception:
            result = None
        if isinstance(result, dict) and result.get("changed") is True:
            return probe
    remaining = deadline - time.monotonic()
    if remaining > 0:
        time.sleep(remaining)
    return None


def _point_result(ctx, action, target, window, opts):
    """click / double_click / right_click / move 的公共流程。"""
    inp = _input(ctx)
    if inp is None:
        return _error_result(_fail("engine_error", "输入后端未配置（ctx.input 为空）。"))
    foreground = _foreground_window(ctx)
    # 1) 先查前台窗口（拒绝时不截图）
    guard_err = _guard_check_window(ctx, foreground)
    if guard_err:
        return _error_result(guard_err, refused=True, foreground=_brief_window(ctx, foreground))
    # 2) 目标窗口护栏 + 前台校验
    if window is not None:
        guard_err = _guard_check_window(ctx, window)
        if guard_err:
            return _error_result(guard_err, refused=True, target=target,
                                 foreground=_brief_window(ctx, foreground))
        if opts["foreground_required"]:
            fg_err = _foreground_ok(ctx, window)
            if fg_err:
                return _error_result(fg_err, refused=True, target=target,
                                     foreground=_brief_window(ctx, foreground))
    point = (target["x"], target["y"])
    vis_enabled = _vis_enabled(ctx)
    notes = []
    snap_t0 = time.monotonic()
    before = _take_snap(ctx, "point", point=point, notes=notes) \
        if action in POINT_ACTIONS and vis_enabled else None
    before_ms = (time.monotonic() - snap_t0) * 1000.0 if before is not None else None
    before_fg = foreground
    before_cursor = _cursor_of(ctx)
    # 3) 注入前一刻的落点校验（坐标/前台 TOCTOU/落点窗口；仅真实后端）
    #    move 只查坐标：移动光标不按键，不校验落点归属（N-02）。
    pre_err = _precheck_pointer(ctx, [(point[0], point[1])], before_fg,
                                mode="move" if action == "move" else "click")
    if pre_err:
        return _error_result(pre_err,
                             refused=pre_err.get("code") in ("guard_blocked", "foreground_required"),
                             target=target,
                             foreground=_brief_window(ctx, _foreground_window(ctx)),
                             notes=notes or None)
    # 4) 执行
    if action == "click":
        res = inp.click(point[0], point[1])
    elif action == "double_click":
        res = inp.double_click(point[0], point[1])
    elif action == "right_click":
        res = inp.right_click(point[0], point[1])
    else:
        move_ms = None
        if speed_mod is not None:
            try:
                move_ms = int(speed_mod.profile().get("move_ms") or 0)
            except Exception:
                move_ms = None
        if _accepts_kwargs(inp.move, "duration_ms"):
            res = inp.move(point[0], point[1], duration_ms=move_ms)
        else:
            res = inp.move(point[0], point[1])
    err = _backend_failure(res)
    if err:
        return _error_result(err, refused=True, target=target,
                             foreground=_brief_window(ctx, _foreground_window(ctx)),
                             cursor=res.get("cursor") if isinstance(res, dict) else None,
                             notes=notes if notes else None)
    # 4) 光标回读（后端已查过一遍；这里独立复核）
    cur, ferr = _verify_cursor(ctx, point[0], point[1])
    if ferr:
        return _error_result(ferr, refused=True, target=target,
                             foreground=_brief_window(ctx, _foreground_window(ctx)),
                             cursor=cur, notes=notes or None)
    after = _settle_then_after(ctx, opts, vis_enabled, before, "point", point=point,
                               snap_ms=before_ms)
    if after is None and action in POINT_ACTIONS and vis_enabled:
        after = _take_snap(ctx, "point", point=point, notes=notes)
    after_fg = _foreground_window(ctx)
    changed, change = _finalize_change(ctx, vis_enabled, before, after, before_fg, after_fg, notes)
    moved = None
    if before_cursor is not None:
        moved = before_cursor != cur
    result = {
        "ok": True,
        "target": target,
        "cursor": cur,
        "moved": bool(moved) if moved is not None else None,
        "foreground": _brief_window(ctx, after_fg or foreground),
        "changed": changed,
        "change": change,
    }
    if notes:
        result["notes"] = notes
    return result


def _scroll_action(ctx, spec, opts):
    inp = _input(ctx)
    if inp is None:
        return _error_result(_fail("engine_error", "输入后端未配置（ctx.input 为空）。"))
    foreground = _foreground_window(ctx)
    guard_err = _guard_check_window(ctx, foreground)
    if guard_err:
        return _error_result(guard_err, refused=True, foreground=_brief_window(ctx, foreground))
    target = None
    window = foreground
    if _target_kinds(spec):
        target, window, err = _solve_target(ctx, spec, foreground, opts.get("session"))
        if err:
            return _error_result(err, refused=bool(err.get("refused")),
                                 foreground=_brief_window(ctx, foreground))
        guard_err = _guard_check_window(ctx, window)
        if guard_err:
            return _error_result(guard_err, refused=True, target=target)
        if opts["foreground_required"]:
            fg_err = _foreground_ok(ctx, window)
            if fg_err:
                return _error_result(fg_err, refused=True, target=target)
    vis_enabled = _vis_enabled(ctx)
    notes = []
    diff_window = window or foreground
    snap_t0 = time.monotonic()
    before = _take_snap(ctx, "window", window=diff_window, notes=notes) if vis_enabled else None
    before_ms = (time.monotonic() - snap_t0) * 1000.0 if before is not None else None
    before_fg = foreground
    x = target["x"] if target else None
    y = target["y"] if target else None
    # 滚轮作用于「光标下的窗口」：没给坐标时用当前光标位置做同一套落点校验。
    if x is not None and y is not None:
        pre_points = [(x, y)]
    else:
        cursor_now = _cursor_of(ctx)
        if cursor_now is None:
            return _error_result(_fail(
                "engine_error", "无法读取当前光标位置，无法校验滚轮落点窗口；已拒绝动作。"))
        pre_points = [(cursor_now["x"], cursor_now["y"])]
    pre_err = _precheck_pointer(ctx, pre_points, before_fg)
    if pre_err:
        return _error_result(pre_err,
                             refused=pre_err.get("code") in ("guard_blocked", "foreground_required"),
                             target=target,
                             foreground=_brief_window(ctx, _foreground_window(ctx)),
                             notes=notes or None)
    res = inp.scroll(spec.get("amount", 1), spec.get("direction", "down"), x, y)
    err = _backend_failure(res)
    if err:
        return _error_result(err, refused=True, target=target,
                             foreground=_brief_window(ctx, foreground),
                             cursor=res.get("cursor") if isinstance(res, dict) else None)
    cur = None
    if x is not None and y is not None:
        cur, ferr = _verify_cursor(ctx, x, y)
        if ferr:
            return _error_result(ferr, refused=True, target=target, cursor=cur)
    else:
        cur = _cursor_of(ctx)
    after = _settle_then_after(ctx, opts, vis_enabled, before, "window",
                               window=diff_window, snap_ms=before_ms)
    if after is None and vis_enabled:
        after = _take_snap(ctx, "window", window=diff_window, notes=notes)
    after_fg = _foreground_window(ctx)
    changed, change = _finalize_change(ctx, vis_enabled, before, after, before_fg, after_fg, notes)
    result = {
        "ok": True, "target": target, "cursor": cur, "moved": False,
        "foreground": _brief_window(ctx, after_fg or foreground),
        "changed": changed, "change": change,
    }
    if notes:
        result["notes"] = notes
    return result


def _drag_action(ctx, spec, opts):
    inp = _input(ctx)
    if inp is None:
        return _error_result(_fail("engine_error", "输入后端未配置（ctx.input 为空）。"))
    foreground = _foreground_window(ctx)
    guard_err = _guard_check_window(ctx, foreground)
    if guard_err:
        return _error_result(guard_err, refused=True, foreground=_brief_window(ctx, foreground))
    from_target, from_window, err = _solve_target(ctx, spec["from"], foreground, opts.get("session"))
    if err:
        return _error_result(err, refused=bool(err.get("refused")))
    to_target, to_window, err = _solve_target(ctx, spec["to"], foreground, opts.get("session"))
    if err:
        return _error_result(err, refused=bool(err.get("refused")))
    anchor = from_window or to_window or foreground
    for win in (from_window, to_window):
        if win is None:
            continue
        guard_err = _guard_check_window(ctx, win)
        if guard_err:
            return _error_result(guard_err, refused=True)
    if opts["foreground_required"]:
        fg_err = _foreground_ok(ctx, anchor)
        if fg_err:
            return _error_result(fg_err, refused=True)
    fx, fy = from_target["x"], from_target["y"]
    tx, ty = to_target["x"], to_target["y"]
    vis_enabled = _vis_enabled(ctx)
    notes = []
    snap_t0 = time.monotonic()
    before = _take_snap(ctx, "window", window=anchor, notes=notes) if vis_enabled else None
    before_ms = (time.monotonic() - snap_t0) * 1000.0 if before is not None else None
    before_fg = foreground
    before_cursor = _cursor_of(ctx)
    # 起点必须在当前前台 pid 或外壳表面；终点默认同样要求，仅当命中护栏策略
    # cross_app_drag_targets 白名单时才允许跨应用落点（N-02 + 跨应用拖放）。
    pre_state = {}
    pre_err = _precheck_pointer(ctx, [(fx, fy), (tx, ty)], before_fg, mode="drag",
                                state=pre_state)
    if pre_err:
        return _error_result(pre_err,
                             refused=pre_err.get("code") in ("guard_blocked", "foreground_required"),
                             target={"kind": "drag", "from": from_target, "to": to_target,
                                     "x": tx, "y": ty},
                             foreground=_brief_window(ctx, _foreground_window(ctx)),
                             notes=notes or None)
    cancel_check = opts.get("_cancel_check")
    if _is_fake_backend(inp):
        fake_kwargs = {}
        if cancel_check is not None and _accepts_kwargs(inp.drag, "cancel_check"):
            fake_kwargs["cancel_check"] = cancel_check
        res = inp.drag(fx, fy, tx, ty, spec.get("duration_ms", 300), **fake_kwargs)
    else:
        fg_pid = pre_state.get("foreground_pid")
        if fg_pid is None:
            return _error_result(
                _fail("engine_error",
                      "无法读取前台窗口的进程 pid，无法在松手前复核拖拽落点；"
                      "已拒绝动作（未发送任何键鼠事件）。"),
                refused=True,
                target={"kind": "drag", "from": from_target, "to": to_target,
                        "x": tx, "y": ty},
                foreground=_brief_window(ctx, _foreground_window(ctx)),
                notes=notes or None,
            )

        def _pre_drop(x, y):
            # 光标已到终点、左键仍按下时再查一次落点；不通过由 input 后端负责
            # 先把光标移回起点再松开左键（不会把内容丢进未授权窗口）。
            return _verify_drop_point(ctx, x, y, fg_pid)

        drag_kwargs = {}
        if _accepts_kwargs(inp.drag, "pre_drop"):
            drag_kwargs["pre_drop"] = _pre_drop
        if cancel_check is not None and _accepts_kwargs(inp.drag, "cancel_check"):
            drag_kwargs["cancel_check"] = cancel_check
        res = inp.drag(fx, fy, tx, ty, spec.get("duration_ms", 300), **drag_kwargs)
    err = _backend_failure(res)
    if err:
        # 用户接管/暂停中止不是护栏拒绝；不要标 refused（否则 render 会说「没有发送任何键鼠事件」）。
        paused_mid = err.get("code") == "user_paused"
        return _error_result(err, refused=not paused_mid,
                             target={"kind": "drag", "from": from_target, "to": to_target, "x": tx, "y": ty},
                             foreground=_brief_window(ctx, foreground),
                             cursor=res.get("cursor") if isinstance(res, dict) else None)
    cur, ferr = _verify_cursor(ctx, tx, ty)
    if ferr:
        return _error_result(ferr, refused=True,
                             target={"kind": "drag", "from": from_target, "to": to_target, "x": tx, "y": ty},
                             cursor=cur)
    after = _settle_then_after(ctx, opts, vis_enabled, before, "window", window=anchor,
                               snap_ms=before_ms)
    if after is None and vis_enabled:
        after = _take_snap(ctx, "window", window=anchor, notes=notes)
    after_fg = _foreground_window(ctx)
    changed, change = _finalize_change(ctx, vis_enabled, before, after, before_fg, after_fg, notes)
    moved = None
    if before_cursor is not None:
        moved = before_cursor != cur
    result = {
        "ok": True,
        "target": {"kind": "drag", "from": from_target, "to": to_target, "x": tx, "y": ty},
        "cursor": cur, "moved": bool(moved) if moved is not None else None,
        "foreground": _brief_window(ctx, after_fg or foreground),
        "changed": changed, "change": change,
    }
    if notes:
        result["notes"] = notes
    return result


def _type_action(ctx, spec, opts):
    inp = _input(ctx)
    if inp is None:
        return _error_result(_fail("engine_error", "输入后端未配置（ctx.input 为空）。"))
    foreground = _foreground_window(ctx)
    guard_err = _guard_check_window(ctx, foreground)
    if guard_err:
        return _error_result(guard_err, refused=True, foreground=_brief_window(ctx, foreground))
    vis_enabled = _vis_enabled(ctx)
    notes = []
    snap_t0 = time.monotonic()
    before = _take_snap(ctx, "window", window=foreground, notes=notes) if vis_enabled else None
    before_ms = (time.monotonic() - snap_t0) * 1000.0 if before is not None else None
    fg_err = _foreground_unchanged(ctx, foreground)
    if fg_err:
        return _error_result(fg_err, refused=True,
                             target={"kind": "keyboard", "text_len": len(spec["text"])},
                             foreground=_brief_window(ctx, _foreground_window(ctx)),
                             notes=notes or None)
    guard_hwnd = _win_hwnd(foreground)

    def _focus_ok():
        if guard_hwnd is None:
            return True
        now = _foreground_window(ctx)
        now_hwnd = _win_hwnd(now) if now is not None else None
        return now_hwnd is not None and int(now_hwnd) == int(guard_hwnd)

    cancel_check = opts.get("_cancel_check")
    type_kwargs = {
        "pace": spec.get("pace"), "cps": spec.get("cps"),
        "keep_foreground": None if _is_fake_backend(inp) else _focus_ok,
    }
    if cancel_check is not None and _accepts_kwargs(inp.type_text, "cancel_check"):
        type_kwargs["cancel_check"] = cancel_check
    res = inp.type_text(spec["text"], spec.get("submit", False), spec.get("replace", False),
                        **type_kwargs)
    err = _backend_failure(res)
    if err:
        # 部分字符已经发出时不能再写“没有发送任何键鼠事件”（render 的 refused 文案）。
        detail = res.get("detail") if isinstance(res, dict) else None
        partial = 0
        if isinstance(detail, dict):
            partial = int(detail.get("sent_chars") or detail.get("sent_events") or 0)
        return _error_result(err, refused=(partial == 0 and err.get("code") != "user_paused"),
                             target={"kind": "keyboard", "text_len": len(spec["text"])},
                             foreground=_brief_window(ctx, foreground))
    after = _settle_then_after(ctx, opts, vis_enabled, before, "window",
                               window=foreground, snap_ms=before_ms)
    if after is None and vis_enabled:
        after = _take_snap(ctx, "window", window=foreground, notes=notes)
    after_fg = _foreground_window(ctx)
    changed, change = _finalize_change(ctx, vis_enabled, before, after, foreground, after_fg, notes)
    if isinstance(res, dict) and res.get("notes"):
        notes.extend(str(n) for n in res["notes"] if n)
    result = {
        "ok": True,
        "target": {"kind": "keyboard", "text_len": len(spec["text"]),
                   "method": res.get("method") if isinstance(res, dict) else None,
                   "pace": res.get("pace") if isinstance(res, dict) else None,
                   "chars": res.get("chars") if isinstance(res, dict) else None,
                   "chunks": res.get("chunks") if isinstance(res, dict) else None,
                   "planned_ms": res.get("planned_ms") if isinstance(res, dict) else None,
                   "elapsed_ms": res.get("elapsed_ms") if isinstance(res, dict) else None,
                   "cps": res.get("cps") if isinstance(res, dict) else None},
        "cursor": _cursor_of(ctx), "moved": False,
        "foreground": _brief_window(ctx, after_fg or foreground),
        "changed": changed, "change": change,
    }
    if isinstance(res, dict) and isinstance(res.get("elapsed_ms"), int):
        result["elapsed_ms"] = res["elapsed_ms"]
    if notes:
        result["notes"] = notes
    return result


def _key_action(ctx, spec, opts):
    inp = _input(ctx)
    if inp is None:
        return _error_result(_fail("engine_error", "输入后端未配置（ctx.input 为空）。"))
    foreground = _foreground_window(ctx)
    guard_err = _guard_check_window(ctx, foreground)
    if guard_err:
        return _error_result(guard_err, refused=True, foreground=_brief_window(ctx, foreground))
    key_err = _guard_check_key(ctx, spec["key"])
    if key_err:
        return _error_result(key_err, refused=True,
                             target={"kind": "key", "key": spec["key"]},
                             foreground=_brief_window(ctx, foreground))
    vis_enabled = _vis_enabled(ctx)
    notes = []
    snap_t0 = time.monotonic()
    before = _take_snap(ctx, "window", window=foreground, notes=notes) if vis_enabled else None
    before_ms = (time.monotonic() - snap_t0) * 1000.0 if before is not None else None
    fg_err = _foreground_unchanged(ctx, foreground)
    if fg_err:
        return _error_result(fg_err, refused=True,
                             target={"kind": "key", "key": spec["key"]},
                             foreground=_brief_window(ctx, _foreground_window(ctx)),
                             notes=notes or None)
    res = inp.key(spec["key"])
    err = _backend_failure(res)
    if err:
        return _error_result(err, refused=True,
                             target={"kind": "key", "key": spec["key"]},
                             foreground=_brief_window(ctx, foreground))
    after = _settle_then_after(ctx, opts, vis_enabled, before, "window",
                               window=foreground, snap_ms=before_ms)
    if after is None and vis_enabled:
        after = _take_snap(ctx, "window", window=foreground, notes=notes)
    after_fg = _foreground_window(ctx)
    changed, change = _finalize_change(ctx, vis_enabled, before, after, foreground, after_fg, notes)
    result = {
        "ok": True, "target": {"kind": "key", "key": spec["key"]},
        "cursor": _cursor_of(ctx), "moved": False,
        "foreground": _brief_window(ctx, after_fg or foreground),
        "changed": changed, "change": change,
    }
    if notes:
        result["notes"] = notes
    return result


def _focus_action(ctx, spec, opts):
    w32 = _mod(ctx, "win32")
    if w32 is None or not hasattr(w32, "find_window"):
        return _error_result(_fail("unsupported", "win32 模块不可用，无法执行 focus_window。"))
    target_spec = _validate_focus_target(spec, spec.get("action", "focus_window"))
    win = None
    for kwargs in (
        {"title_contains": target_spec["title_contains"], "hwnd": target_spec["hwnd"],
         "pid": target_spec["pid"], "foreground": False, "include_hidden": True},
        {"title_contains": target_spec["title_contains"], "hwnd": target_spec["hwnd"],
         "pid": target_spec["pid"], "foreground": False},
        {"title_contains": target_spec["title_contains"], "hwnd": target_spec["hwnd"],
         "pid": target_spec["pid"]},
    ):
        try:
            win = w32.find_window(**kwargs)
            break
        except TypeError:
            continue
        except Exception as exc:
            return _error_result(_fail("engine_error", f"查找窗口失败：{exc}"))
    win_dict = _window_dict(ctx, win)
    if not win_dict or not _win_hwnd(win_dict):
        desc = target_spec.get("title_contains") or (f"hwnd={target_spec['hwnd']}" if target_spec.get("hwnd") else f"pid={target_spec['pid']}")
        return _error_result(_fail(
            "not_found",
            f"没有找到窗口「{desc}」。请先 probe kind=windows 看看。",
        ))
    guard_err = _guard_check_window(ctx, win_dict)
    if guard_err:
        return _error_result(guard_err, refused=True, target=_brief_window(ctx, win_dict))
    before_fg = _foreground_window(ctx)
    hwnd = _win_hwnd(win_dict)
    try:
        ok = w32.set_foreground(hwnd)
    except Exception as exc:
        ok = False
        notes = [f"set_foreground 抛异常：{exc}"]
    else:
        notes = []
    already_fg = before_fg is not None and _win_hwnd(before_fg) == hwnd
    _settle(min(opts["settle_ms"], 40) if already_fg else max(opts["settle_ms"], 150))
    after_fg = _foreground_window(ctx)
    focused = bool(after_fg is not None and _win_hwnd(after_fg) == hwnd)
    changed = None
    if before_fg is not None and after_fg is not None:
        changed = _win_hwnd(before_fg) != _win_hwnd(after_fg)
    if not focused:
        return _error_result(
            _fail("foreground_required",
                  f"没能把窗口「{_win_title(win_dict) or hwnd}」切到前台"
                  f"（SetForegroundWindow 可能被系统策略阻止；返回值 {ok!r}）。"
                  f"当前前台是「{_win_title(after_fg) or _win_hwnd(after_fg) or '未知'}」。"),
            refused=True, target=_brief_window(ctx, win_dict),
            foreground=_brief_window(ctx, after_fg), changed=changed,
        )
    return {
        "ok": True, "target": _brief_window(ctx, win_dict),
        "cursor": _cursor_of(ctx), "moved": False,
        "foreground": _brief_window(ctx, after_fg),
        "changed": changed, "change": None,
        **({"notes": notes} if notes else {}),
    }


def _execute_action(ctx, spec, opts):
    action = spec["action"]
    try:
        if action in POINT_ACTIONS or action == "move":
            foreground = _foreground_window(ctx)
            guard_err = _guard_check_window(ctx, foreground)
            if guard_err:
                return _error_result(guard_err, refused=True,
                                     foreground=_brief_window(ctx, foreground))
            target, window, err = _solve_target(ctx, spec, foreground, opts.get("session"))
            if err:
                return _error_result(err, refused=bool(err.get("refused")),
                                     foreground=_brief_window(ctx, foreground))
            # move 的目标窗口护栏/前台校验在 _point_result 里重复做，这里不重复截图
            return _point_result(ctx, action, target, window, opts)
        if action == "scroll":
            return _scroll_action(ctx, spec, opts)
        if action == "drag":
            return _drag_action(ctx, spec, opts)
        if action == "type":
            return _type_action(ctx, spec, opts)
        if action == "key":
            return _key_action(ctx, spec, opts)
        if action == "focus_window":
            return _focus_action(ctx, spec, opts)
        return _error_result(_fail("bad_args", f"未知动作：{action!r}"))
    except Exception as exc:  # 不让内部 bug 变成假成功，也不让 server 崩
        _warn(f"动作 {action!r} 内部异常：{exc!r}")
        return _error_result(_fail("engine_error", f"动作执行内部异常：{exc}"))


# ---------------------------------------------------------------------------
# expect（cu_wait 条件子集；超时只标记 expect 失败）
# ---------------------------------------------------------------------------

def _exp_label(exp) -> str:
    kind = exp.get("kind")
    if kind in ("any", "all"):
        return kind
    return exp.get("condition") or kind or "?"


def _expect_timeout(exp, default):
    return exp.get("timeout_ms", default)


def _expect_interval(exp):
    return exp.get("interval_ms", DEFAULT_EXPECT_INTERVAL_MS)


def _check_text_once(ctx, exp, state):
    ocr_result, err = _ocr_lines_from_window(ctx, _foreground_window(ctx))
    if err:
        return False, {}, err
    query = _normalize_text_with(ctx, exp["text"])
    hits = []
    for line in ocr_result["lines"]:
        if query and query in _normalize_text_with(ctx, line.get("text")):
            hits.append(line)
            break
    found = bool(hits)
    matched = found if exp["state"] == "appear" else (not found)
    detail = {"query": exp["text"], "state": exp["state"], "hits": len(hits)}
    if hits:
        detail["box"] = {"x": hits[0].get("x"), "y": hits[0].get("y"),
                         "w": hits[0].get("w"), "h": hits[0].get("h")}
    return matched, detail, None


def _windows_now(ctx, title_contains):
    w32 = _mod(ctx, "win32")
    if w32 is None:
        return None, _fail("unsupported", "win32 模块不可用，无法判断窗口条件。")
    query = _normalize_text_with(ctx, title_contains)
    windows = []
    if hasattr(w32, "list_windows"):
        try:
            windows = w32.list_windows(visible_only=True) or []
        except TypeError:
            try:
                windows = w32.list_windows() or []
            except Exception as exc:
                return None, _fail("engine_error", f"枚举窗口失败：{exc}")
        except Exception as exc:
            return None, _fail("engine_error", f"枚举窗口失败：{exc}")
    if not windows and hasattr(w32, "find_window"):
        try:
            win = w32.find_window(title_contains=title_contains)
        except Exception:
            win = None
        if win is not None:
            windows = [win]
    hits = []
    for win in windows:
        title = _win_title(_window_dict(ctx, win) or win)
        if title and query in _normalize_text_with(ctx, title):
            hits.append(win)
    return hits, None


def _check_window_once(ctx, exp, state):
    hits, err = _windows_now(ctx, exp["title_contains"])
    if err:
        return False, {}, err
    found = bool(hits)
    matched = found if exp["state"] == "appear" else (not found)
    detail = {"title_contains": exp["title_contains"], "state": exp["state"],
              "hits": len(hits)}
    if hits:
        detail["window"] = _brief_window(ctx, _window_dict(ctx, hits[0]) or hits[0])
    return matched, detail, None


def _check_pixel_once(ctx, exp, state):
    capture = _mod(ctx, "capture")
    if capture is None:
        return False, {}, _fail("unsupported", "截图模块不可用，无法判断像素条件。")
    region = {"x": exp["x"], "y": exp["y"], "w": 1, "h": 1}
    try:
        res = capture.grab("screen", None, region, False, _screen_info(ctx))
        image = _image_from_result(res)
        pixel = image.getpixel((0, 0)) if hasattr(image, "getpixel") else None
    except Exception as exc:
        return False, {}, _fail("engine_error", f"读取像素失败：{exc}")
    if pixel is None:
        return False, {}, _fail("engine_error", "读取像素失败（无图像）。")
    if isinstance(pixel, int):
        rgb = (pixel, pixel, pixel)
    else:
        try:
            rgb = tuple(int(c) for c in pixel[:3])
        except Exception:
            return False, {}, _fail("engine_error", f"无法解析像素值：{pixel!r}")
    expected = _parse_color(exp["color"])
    tolerance = exp["tolerance"]
    distance = max(abs(rgb[i] - expected[i]) for i in range(3))
    matched = distance <= tolerance
    detail = {"x": exp["x"], "y": exp["y"], "rgb": list(rgb),
              "expected": list(expected), "distance": distance, "tolerance": tolerance}
    return matched, detail, None


def _change_region(ctx, exp):
    region = exp.get("region")
    if region:
        return region
    foreground = _foreground_window(ctx)
    client = _win_client(foreground) if foreground else None
    if client:
        return client
    info = _screen_info(ctx)
    if isinstance(info, dict) and info.get("width") and info.get("height"):
        return {"x": 0, "y": 0, "w": int(info["width"]), "h": int(info["height"])}
    return None


def _check_change_once(ctx, exp, state):
    vis = _mod(ctx, "vis")
    capture = _mod(ctx, "capture")
    if vis is None or capture is None or not hasattr(vis, "diff"):
        return False, {}, _fail("unsupported", "vis/capture 不可用，无法判断画面变化。")
    region = _change_region(ctx, exp)
    if region is None:
        return False, {}, _fail("unsupported", "没有可比较的区域（缺少前台窗口/屏幕信息）。")
    key = ("change", id(exp))
    try:
        res = capture.grab("screen", None, region, False, _screen_info(ctx))
    except Exception as exc:
        return False, {}, _fail("engine_error", f"截图失败：{exc}")
    image = _image_from_result(res)
    if image is None:
        return False, {}, _fail("engine_error", "截图失败（无图像）。")
    try:
        snap = vis.capture_snapshot(image, None)
    except TypeError:
        snap = vis.capture_snapshot(image)
    baseline = state.get(key)
    if baseline is None:
        state[key] = {"snap": snap, "image": image, "rect": None}
        return False, {"baseline": True, "region": region}, None
    current = {"snap": snap, "image": image, "rect": None}
    diff = _diff(ctx, state[key], current)
    if diff is None:
        return False, {}, _fail("engine_error", "vis.diff 失败，无法判断变化。")
    ratio = diff.get("ratio", 0.0)
    matched = bool(diff.get("changed")) or ratio >= exp["threshold"]
    return matched, {"ratio": ratio, "threshold": exp["threshold"],
                     "regions": diff.get("regions") or [], "region": region}, None


def _check_file_once(ctx, exp, state):
    path = os.path.expanduser(exp["path"])
    exists = os.path.exists(path)
    matched = exists if exp["state"] == "appear" else (not exists)
    return matched, {"path": path, "exists": exists, "state": exp["state"]}, None


_PERMANENT_EXPECT_ERRORS = {"unsupported", "ocr_unavailable", "bad_args"}


def _check_expect_once(ctx, exp, state):
    kind = exp.get("kind")
    if kind == "any":
        details = []
        last_error = None
        for item in exp["items"]:
            matched, detail, error = _check_expect_once(ctx, item, state)
            details.append({"condition": _exp_label(item), "matched": matched,
                            "detail": detail, "error": error})
            if matched:
                return True, {"any": details}, None
            if error:
                last_error = error
        return False, {"any": details}, last_error
    if kind == "all":
        details = []
        for item in exp["items"]:
            matched, detail, error = _check_expect_once(ctx, item, state)
            details.append({"condition": _exp_label(item), "matched": matched,
                            "detail": detail, "error": error})
            if error:
                return False, {"all": details}, error
            if not matched:
                return False, {"all": details}, None
        return True, {"all": details}, None
    if kind == "text":
        return _check_text_once(ctx, exp, state)
    if kind == "window":
        return _check_window_once(ctx, exp, state)
    if kind == "pixel":
        return _check_pixel_once(ctx, exp, state)
    if kind == "change":
        return _check_change_once(ctx, exp, state)
    if kind == "file":
        return _check_file_once(ctx, exp, state)
    return False, {}, _fail("bad_args", f"未知 expect 条件：{kind!r}")


def _poll_expect(ctx, exp, default_timeout_ms, cancel_check=None):
    timeout_ms = max(1, int(_expect_timeout(exp, default_timeout_ms)))
    interval_ms = max(MIN_EXPECT_INTERVAL_MS, int(_expect_interval(exp)))
    started = time.monotonic()
    deadline = started + timeout_ms / 1000.0
    polls = 0
    state = {}
    last_detail = {}

    def _cancelled():
        if cancel_check is None:
            return False
        try:
            return bool(cancel_check())
        except Exception:
            return False

    def _cancelled_result(detail=None):
        return {
            "ok": False, "condition": _exp_label(exp), "matched": False,
            "cancelled": True, "reason": "user_took_over",
            "polls": polls,
            "elapsed_ms": int(round((time.monotonic() - started) * 1000)),
            "detail": detail if detail is not None else (last_detail or {}),
        }

    while True:
        polls += 1
        if _cancelled():
            return _cancelled_result()
        matched, detail, error = _check_expect_once(ctx, exp, state)
        last_detail = detail or last_detail
        elapsed = int(round((time.monotonic() - started) * 1000))
        if _cancelled():
            return _cancelled_result(detail)
        if matched:
            return {"ok": True, "condition": _exp_label(exp), "matched": True,
                    "polls": polls, "elapsed_ms": elapsed, "detail": detail}
        if error and error.get("code") in _PERMANENT_EXPECT_ERRORS:
            return {"ok": False, "condition": _exp_label(exp), "matched": False,
                    "polls": polls, "elapsed_ms": elapsed, "detail": detail,
                    "error": error}
        now = time.monotonic()
        if now >= deadline:
            return {
                "ok": False, "condition": _exp_label(exp), "matched": False,
                "timeout": True, "polls": polls, "elapsed_ms": elapsed,
                "detail": detail or last_detail,
                "error": {"code": "timeout",
                          "message": f"等待 {_exp_label(exp)} 条件超时（{timeout_ms}ms，"
                                     f"轮询 {polls} 次）"},
            }
        wait_ms = min(interval_ms, max(1, int((deadline - now) * 1000)))
        if cancel_check is None:
            time.sleep(wait_ms / 1000.0)
        else:
            # 分段等待：expect 轮询期间用户一动键鼠就尽快退出（不必等满 interval）
            end = now + wait_ms / 1000.0
            while True:
                if _cancelled():
                    return _cancelled_result()
                left = end - time.monotonic()
                if left <= 0:
                    break
                time.sleep(min(0.02, left))


def _safe_poll_expect(ctx, exp, default_timeout_ms, cancel_check=None):
    """expect 评估异常绝不能把动作判失败，也不能让 server 崩。"""
    try:
        return _poll_expect(ctx, exp, default_timeout_ms, cancel_check=cancel_check)
    except Exception as exc:
        _warn(f"expect 评估异常：{exc!r}")
        return {"ok": False, "timeout": False,
                "error": {"code": "engine_error", "message": f"expect 评估异常：{exc}"}}


# ---------------------------------------------------------------------------
# 审计 / 批量
# ---------------------------------------------------------------------------

def _audit(ctx, result, spec, opts):
    audit = getattr(ctx, "audit", None)
    if audit is None:
        return
    event = {
        "ts": datetime.now().astimezone().isoformat(timespec="seconds"),
        "session": _session(ctx),
        "index": result.get("index"),
        "action": result.get("action"),
        "ok": result.get("ok", False),
        "refused": bool(result.get("refused")),
        "skipped": bool(result.get("skipped")),
        "target": result.get("target"),
        "cursor": result.get("cursor"),
        "changed": result.get("changed"),
        "error": result.get("error"),
        "expect": ({"ok": result.get("expect", {}).get("ok"),
                     "condition": result.get("expect", {}).get("condition"),
                     "timeout": result.get("expect", {}).get("timeout")}
                   if isinstance(result.get("expect"), dict) else None),
        "foreground": result.get("foreground"),
        "elapsed_ms": result.get("elapsed_ms"),
        "stop_on_error": opts.get("stop_on_error"),
    }
    try:
        audit.append(event)
    except Exception as exc:
        _warn(f"写审计失败（不影响动作结果）：{exc}")


def _skipped_result(index, spec):
    return {
        "index": index,
        "action": spec.get("action"),
        "ok": False,
        "skipped": True,
        "reason": "前一个动作失败且 stop_on_error=true，本动作未执行",
        "changed": None,
        # PROTOCOL §A.3：每项必有 index/action/ok/elapsed_ms（跳过项 0ms）。
        "elapsed_ms": 0,
    }


_POST_VIEW_KEYS = (
    "shot", "image", "screen", "capture", "scale", "downsampled", "window",
    "controls", "texts", "marks", "anchors", "ocr", "notes", "timings", "cached",
)


def _post_stable_ms(ctx):
    try:
        value = int(os.environ.get("CU_LENS_ACT_STABLE_MS", "300"))
    except Exception:
        value = 300
    return max(20, min(3000, value))


def _pre_state_for_post(ctx):
    """动作前状态（用于动作后变化摘要）：只取已有帧，不额外抓屏/读前台。

    优先活帧缓冲；活帧线程在热缓存抓帧期间会让位，因此再回退到热缓存最近一次
    后台抓到的帧（默认配置下最常见路径也能拿到动作前画面）。
    """
    frame = None
    live = getattr(ctx, "live", None)
    if live is not None and getattr(live, "enabled", False):
        try:
            frame = live.latest(max_age_ms=800)
        except Exception:
            frame = None
    if frame is None:
        hot = getattr(ctx, "hot", None)
        getter = getattr(hot, "latest_frame", None) if hot is not None else None
        if callable(getter):
            try:
                frame = getter(max_age_ms=800)
            except Exception:
                frame = None
    if not frame:
        return None
    image = frame.get("image")
    win = frame.get("window") if isinstance(frame.get("window"), dict) else None
    return {
        "image": image.copy() if image is not None else None,
        "window": {
            "hwnd": win.get("hwnd"), "title": win.get("title"),
            "process": win.get("process") or win.get("class"),
        } if win else None,
    }


def _brief_win_info(win):
    if not isinstance(win, dict):
        return None
    return {
        "hwnd": win.get("hwnd"),
        "title": win.get("title"),
        "process": win.get("process") or win.get("class"),
    }


def _post_capture(ctx, opts, pre_state, cancel_check=None):
    """动作后同轮回帧：等画面稳定 → 复用 see 管线分析 → 变化摘要。"""
    pre_image = (pre_state or {}).get("image") if isinstance(pre_state, dict) else None
    pre_window = (pre_state or {}).get("window") if isinstance(pre_state, dict) else None
    live = getattr(ctx, "live", None)
    live_enabled = bool(live is not None and getattr(live, "enabled", False))
    stable_info = None
    if live_enabled:
        try:
            base_seq = live.mark_seq()
            _, info = live.wait_stable(base_seq, timeout_ms=_post_stable_ms(ctx))
            stable_info = dict(info or {})
        except Exception:
            stable_info = {"error": "wait_stable_failed"}
    if callable(cancel_check):
        try:
            if cancel_check():
                return None, None, stable_info, "用户已接管，跳过动作后取图"
        except Exception:
            pass
    see_fn = getattr(ctx, "see_fn", None)
    if not callable(see_fn):
        return None, None, None, "见后拍摄未启用（没有 see_fn）"
    # marks=True：动作后画面也要带编号徽章/控件/文本，模型才能直接按新编号继续点。
    post_args = {"target": "foreground", "settle_ms": 0, "include_chrome": False,
                 "marks": True, "ocr": True}
    if not live_enabled:
        # 没有活帧可等稳定时退回 see 的 settle 等待（短超时，避免每次 act 长时间空等）
        post_args["settle_ms"] = min(_post_stable_ms(ctx), 300)
    if opts.get("post_max_width") is not None:
        post_args["max_width"] = int(opts["post_max_width"])
    if opts.get("post_max_texts") is not None:
        post_args["max_texts"] = int(opts["post_max_texts"])
    if opts.get("post_max_controls") is not None:
        post_args["max_controls"] = int(opts["post_max_controls"])
    session = opts.get("session") or getattr(ctx, "session", None)
    if session:
        post_args["session"] = session
    try:
        before_shot = _last_shot(ctx) or {}
        before_shot_raw = before_shot.get("raw_path")
        post = see_fn(post_args)
    except Exception as exc:
        return None, None, stable_info, f"动作后取图失败：{exc}"
    if not isinstance(post, dict):
        return None, None, stable_info, "动作后取图返回了非对象"
    view = {key: post.get(key) for key in _POST_VIEW_KEYS if key in post}
    # 前后帧 diff 摘要
    summary = {
        "changed": None,
        "ratio": None,
        "regions": [],
        "focus_changed": None,
        "before_window": _brief_win_info(pre_window),
        "after_window": None,
        "stable": stable_info,
    }
    after_shot = _last_shot(ctx) or {}
    after_win = post.get("window")
    if isinstance(after_win, dict) and after_win:
        summary["after_window"] = _brief_win_info(after_win)
    else:
        after_fg = _foreground_window(ctx)
        summary["after_window"] = _brief_window(ctx, after_fg) if after_fg is not None else None
    try:
        before_hwnd = pre_window.get("hwnd") if isinstance(pre_window, dict) else None
        after_hwnd = (summary["after_window"] or {}).get("hwnd")
        if before_hwnd is not None and after_hwnd is not None:
            summary["focus_changed"] = int(before_hwnd) != int(after_hwnd)
    except Exception:
        pass
    try:
        after_image = None
        # 用动作后这次实际分析的那张原图，保证 diff 与 post 画面一致
        raw_path = after_shot.get("raw_path")
        if after_shot is before_shot and raw_path and raw_path == before_shot_raw:
            raw_path = None
        if raw_path:
            from PIL import Image as _Image
            after_image = _Image.open(raw_path).convert("RGB")
            after_image.load()
        elif live_enabled:
            frame = live.latest(max_age_ms=800)
            if frame is not None:
                after_image = frame.get("image")
        if pre_image is not None and after_image is not None:
            vis = _mod(ctx, "vis")
            before_snap = vis.capture_snapshot(pre_image)
            after_snap = vis.capture_snapshot(after_image)
            diff = vis.diff(before_snap, after_snap)
            if isinstance(diff, dict):
                summary["changed"] = diff.get("changed")
                ratio = diff.get("ratio")
                summary["ratio"] = round(float(ratio), 6) if isinstance(ratio, (int, float)) else None
                regions = diff.get("regions")
                if isinstance(regions, list):
                    summary["regions"] = regions[:3]
    except Exception as exc:
        summary["diff_error"] = str(exc)
    return view, summary, stable_info, None


def run(ctx, args) -> dict:
    """cu_act 入口。参数错误抛 ValueError；运行时失败写入 results，不抛。"""
    started = time.monotonic()
    opts = _validate_args(args)
    results = []
    stopped = False
    executed = []
    user_took = False
    req_cancelled = False
    req_check = reqcancel.checker(args)

    def _req_aborted():
        if req_check is None:
            return False
        try:
            return bool(req_check())
        except Exception:
            return False

    def _note_req_cancel():
        nonlocal req_cancelled, stopped
        req_cancelled = True
        stopped = True

    if _req_aborted():
        _note_req_cancel()

    tk = getattr(ctx, "takeover", None)
    tk_cancel = None
    if tk is not None:
        if tk.is_paused() and not req_cancelled:
            state = tk.status() if hasattr(tk, "status") else {}
            kind = state.get("kind") or "panic"
            return {
                "ok": False,
                "paused": True,
                "took_over": kind == "took_over",
                "stopped": True,
                "results": [],
                "error": {
                    "code": "user_paused",
                    "message": "用户已按急停/点停止按钮，lens 输入处于暂停状态，等待恢复（Ctrl+Alt+X 或 lens_status action=resume）。",
                    "detail": {"reason": kind, "paused_reason": state.get("reason")},
                },
                "timings": {"total_ms": int(round((time.monotonic() - started) * 1000))},
            }
        arm_seq = tk.baseline() if callable(getattr(tk, "baseline", None)) else tk.mark()
        cc_fn = getattr(tk, "cancel_check", None)
        tk_cancel = cc_fn(arm_seq) if callable(cc_fn) else None
    else:
        arm_seq = None
    if req_check is not None:
        base_cancel = tk_cancel

        def _combined_cancel(base=base_cancel, req=req_check):
            try:
                if req():
                    return True
            except Exception:
                pass
            if base is not None:
                try:
                    return bool(base())
                except Exception:
                    return False
            return False

        opts["_cancel_check"] = _combined_cancel
    else:
        opts["_cancel_check"] = tk_cancel

    pre_state = _pre_state_for_post(ctx) if opts.get("return_image", True) else None
    inter_ms = 0
    if speed_mod is not None:
        try:
            inter_ms = int(speed_mod.profile().get("inter_action_ms") or 0)
        except Exception:
            inter_ms = 0

    def _note_takeover():
        nonlocal user_took, stopped
        user_took = True
        stopped = True
        if tk is not None and not tk.is_paused():
            try:
                tk.note_user_activity()
            except Exception:
                pass

    for index, spec in enumerate(opts["actions"]):
        if not req_cancelled and _req_aborted():
            _note_req_cancel()
        if stopped:
            result = _skipped_result(index, spec)
            if req_cancelled and not user_took:
                result["reason"] = "调用已取消，本动作未执行"
            results.append(result)
            _audit(ctx, result, spec, opts)
            continue
        if tk is not None:
            if tk.is_paused() or (arm_seq is not None and tk.activity_since(arm_seq)):
                _note_takeover()
                result = _skipped_result(index, spec)
                result["reason"] = "user_took_over"
                results.append(result)
                _audit(ctx, result, spec, opts)
                continue
        action_started = time.monotonic()
        result = _execute_action(ctx, spec, opts)
        result.setdefault("action", spec.get("action"))
        result["index"] = index
        # elapsed_ms 只算动作本身；expect 的等待时间单独记在 expect.elapsed_ms
        result["elapsed_ms"] = int(round((time.monotonic() - action_started) * 1000))
        err_obj = result.get("error") if isinstance(result.get("error"), dict) else None
        if not result.get("ok") and err_obj and err_obj.get("code") == "user_paused":
            if _req_aborted():
                _note_req_cancel()
            else:
                _note_takeover()
        if not req_cancelled and _req_aborted():
            _note_req_cancel()
        if tk is not None and not user_took and not req_cancelled:
            if tk.is_paused() or (arm_seq is not None and tk.activity_since(arm_seq)):
                _note_takeover()
        expect_spec = spec.get("_expect")
        if expect_spec is not None:
            if result.get("ok") and not user_took and not req_cancelled:
                result["expect"] = _safe_poll_expect(
                    ctx, expect_spec, opts["expect_timeout_ms"],
                    cancel_check=opts.get("_cancel_check"))
                if isinstance(result["expect"], dict) and result["expect"].get("cancelled"):
                    if not req_cancelled and _req_aborted():
                        _note_req_cancel()
                        result["expect"]["reason"] = "cancelled"
                    if tk is not None and not user_took and not req_cancelled:
                        if tk.is_paused() or (arm_seq is not None and tk.activity_since(arm_seq)):
                            _note_takeover()
            else:
                reason = ("调用已取消，跳过 expect" if req_cancelled
                          else ("用户已接管，跳过 expect" if user_took
                                else "动作未成功执行，跳过 expect"))
                result["expect"] = {"ok": False, "skipped": True, "reason": reason}
        results.append(result)
        _audit(ctx, result, spec, opts)
        if result.get("ok"):
            executed.append(result)
        elif opts["stop_on_error"] or user_took or req_cancelled:
            stopped = True
        if not stopped and inter_ms > 0 and index < len(opts["actions"]) - 1:
            time.sleep(inter_ms / 1000.0)

    top_expect = None
    batch_expect = None
    if opts.get("expect") is not None:
        if not req_cancelled and _req_aborted():
            _note_req_cancel()
        if tk is not None and not user_took and not req_cancelled:
            if tk.is_paused() or (arm_seq is not None and tk.activity_since(arm_seq)):
                _note_takeover()
        if executed and not user_took and not req_cancelled:
            top_expect = _safe_poll_expect(
                ctx, opts["expect"], opts["expect_timeout_ms"],
                cancel_check=opts.get("_cancel_check"))
            if isinstance(top_expect, dict) and top_expect.get("cancelled"):
                if not req_cancelled and _req_aborted():
                    _note_req_cancel()
                    top_expect["reason"] = "cancelled"
                if tk is not None and not user_took and not req_cancelled:
                    if tk.is_paused() or (arm_seq is not None and tk.activity_since(arm_seq)):
                        _note_takeover()
            last = executed[-1]
            if "expect" in last:
                # 最后一条动作自己也有 expect：顶层结果单独放 batch_expect，不能覆盖。
                batch_expect = top_expect
            else:
                last["expect"] = top_expect
        else:
            reason = ("调用已取消，跳过 expect" if req_cancelled
                      else ("用户已接管，跳过 expect" if user_took
                            else "没有成功执行的动作，跳过 expect"))
            top_expect = {"ok": False, "skipped": True, "reason": reason}
            batch_expect = top_expect

    post_view = None
    change_summary = None
    post_note = None
    if not req_cancelled and _req_aborted():
        _note_req_cancel()
    if opts.get("return_image", True) and executed and not user_took and not req_cancelled:
        if tk is not None:
            if tk.is_paused() or (arm_seq is not None and tk.activity_since(arm_seq)):
                _note_takeover()
    if opts.get("return_image", True) and executed and not user_took and not req_cancelled:
        try:
            post_view, change_summary, _stable, post_note = _post_capture(
                ctx, opts, pre_state,
                cancel_check=opts.get("_cancel_check"))
        except Exception as exc:
            post_note = f"动作后取图失败：{exc}"
        if not req_cancelled and _req_aborted():
            _note_req_cancel()
            post_view = None
            change_summary = None
            post_note = "调用已取消，跳过动作后取图"
        # 后置取图/等待期间用户动了键鼠：同样算接管，丢弃本次 post
        if tk is not None and not user_took and not req_cancelled:
            if tk.is_paused() or (arm_seq is not None and tk.activity_since(arm_seq)):
                _note_takeover()
                post_view = None
                change_summary = None
                post_note = post_note or "用户已接管，跳过动作后取图"

    all_ok = (not user_took) and (not req_cancelled) and all(bool(item.get("ok")) for item in results)
    payload = {
        "ok": all_ok,
        "shot": ((post_view or {}).get("shot") if isinstance(post_view, dict) else None)
                or (_last_shot(ctx) or {}).get("shot"),
        "stopped": stopped,
        "results": results,
        "timings": {"total_ms": int(round((time.monotonic() - started) * 1000))},
    }
    if user_took:
        state = tk.status() if tk is not None and hasattr(tk, "status") else {}
        kind = state.get("kind") or "took_over"
        payload["ok"] = False
        payload["paused"] = True
        payload["took_over"] = kind == "took_over"
        if kind == "panic":
            message = "用户已按急停/屏上停止按钮：lens 操作已暂停，等待恢复（Ctrl+Alt+X 或 lens_status action=resume）。"
        else:
            message = "检测到用户输入：用户已接管，已中止后续动作并暂停。等待恢复（Ctrl+Alt+X 或 lens_status action=resume）。"
        payload["error"] = {
            "code": "user_paused",
            "message": message,
            "detail": {"reason": kind, "paused_reason": state.get("reason") or message},
        }
    elif req_cancelled:
        payload["ok"] = False
        payload["cancelled"] = True
        payload["stopped"] = True
        payload["error"] = {
            "code": "cancelled",
            "message": "调用已取消：动作已中止，后续动作未执行。",
            "detail": {"reason": "cancelled"},
        }
    if top_expect is not None:
        payload["expect"] = top_expect
    if batch_expect is not None:
        payload["batch_expect"] = batch_expect
    if post_view is not None:
        payload["post"] = post_view
    if change_summary is not None:
        payload["change_summary"] = change_summary
    if post_note:
        payload["post_note"] = post_note
    return payload


__all__ = ["run", "ACTION_NAMES", "MAX_ACTIONS", "CURSOR_TOLERANCE_PX"]
