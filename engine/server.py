#!/usr/bin/env python3
"""dsh-lens 引擎入口（PROTOCOL §A / §B ``server.py``）。

常驻进程：stdin/stdout 每行一个 JSON 请求/响应（UTF-8、无 BOM）。
stdout 只写协议 JSON；日志一律 stderr。

用法::

    python -u engine/server.py --home <dir> --session <id> [--plugin-root <dir>]

已实现 op：``hello`` / ``see`` / ``shutdown``；``act`` / ``wait`` / ``probe`` /
``memory`` / ``vis`` 由兄弟模块实现，这里**运行时延迟 import**（模块缺失时返回
``engine_error``，引擎本身不崩）。
"""

from __future__ import annotations

import argparse
import importlib
import json
import os
import platform
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from PIL import Image, ImageChops, ImageStat  # noqa: E402

import audit as audit_mod  # noqa: E402
import capture  # noqa: E402
import ocr_client  # noqa: E402
import ocr_client as ocr_client_mod  # noqa: E402  # _analyze_capture 形参名 ocr_client 遮蔽模块名时备用
import paths  # noqa: E402
import win32  # noqa: E402

VERSION = "1.14.0"
ERROR_CODES = {
    "bad_args", "not_found", "guard_blocked", "foreground_required",
    "input_blocked", "ocr_unavailable", "engine_error", "timeout", "unsupported",
    "user_paused",
    # 语音（audio.py / asr.py）
    "asr_no_key", "asr_network", "asr_bad_response", "asr_partial", "audio_format", "audio_no_device",
    "audio_too_large", "audio_too_long", "budget_exceeded",
}
LAZY_MODULES = {
    "act": "actions",
    "wait": "wait",
    "probe": "probe",
    "memory": "memory",
    "vis": "vis",
    "hear": "audio",
    "overlay": "overlay",
}
CAPABILITIES = ["see", "act", "wait", "probe", "vis", "memory", "hear",
                "overlay", "control", "live"]

_OUT_LOCK = threading.Lock()

# 画面稳定阈值（灰度 32x18 缩略图平均差 / 255）
STABLE_THRESHOLD = 0.002

# 锚点（PROTOCOL §A.2）：单次 see 最多 8 条；shot 元数据最多留 20 张
ANCHOR_LIMIT = 8
SHOTS_META_LIMIT = 20


# ---------------------------------------------------------------------------
# 错误
# ---------------------------------------------------------------------------


class EngineError(Exception):
    """带协议错误码的引擎错误。"""

    def __init__(self, code: str, message: str, detail: dict | None = None):
        super().__init__(message)
        self.code = code if code in ERROR_CODES else "engine_error"
        self.message = str(message)
        self.detail = detail or {}

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message, "detail": self.detail}


def _error_response(request_id, code: str, message: str, detail: dict | None = None) -> dict:
    if code not in ERROR_CODES:
        code = "engine_error"
    return {
        "id": request_id,
        "ok": False,
        "error": {"code": code, "message": str(message), "detail": detail or {}},
    }


def _error_from_exception(request_id, exc: Exception) -> dict:
    code = getattr(exc, "code", None)
    message = getattr(exc, "message", None) or str(exc) or type(exc).__name__
    detail = getattr(exc, "detail", None) or {}
    if isinstance(exc, ValueError):
        code = "bad_args"
    if code not in ERROR_CODES:
        code = "engine_error"
        try:
            traceback.print_exc(file=sys.stderr)
        except Exception:
            pass
    return _error_response(request_id, code, message, detail)


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------


def jdump(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), default=str)


def _ms_since(start: float) -> int:
    return int(round((time.perf_counter() - start) * 1000))


def _posix(path) -> str:
    return str(path).replace("\\", "/")


def _as_args(args) -> dict:
    if args is None:
        return {}
    if not isinstance(args, dict):
        raise EngineError("bad_args", "args 必须是对象")
    return args


def _bounded_int(args: dict, key: str, default: int, minimum: int, maximum: int) -> int:
    value = args.get(key, default)
    if value is None:
        value = default
    if isinstance(value, bool):
        raise EngineError("bad_args", "%s 必须是整数" % key)
    try:
        value = int(value)
    except (TypeError, ValueError):
        raise EngineError("bad_args", "%s 必须是整数，收到 %r" % (key, args.get(key)))
    return max(minimum, min(maximum, value))


def _max_width(args: dict) -> int:
    """0 / null = 原分辨率；默认 1280；只缩不放。"""
    if "max_width" not in args:
        return 1280
    value = args.get("max_width")
    if value is None:
        return 0
    if isinstance(value, bool):
        raise EngineError("bad_args", "max_width 必须是整数")
    try:
        value = int(value)
    except (TypeError, ValueError):
        raise EngineError("bad_args", "max_width 必须是整数，收到 %r" % (args.get("max_width"),))
    if value < 0:
        raise EngineError("bad_args", "max_width 不能为负数")
    return value


def _target_arg(args: dict) -> str:
    value = args.get("target") or "foreground"
    if not isinstance(value, str):
        raise EngineError("bad_args", "target 必须是字符串")
    value = value.strip().lower()
    if value not in ("foreground", "screen", "window", "taskbar"):
        raise EngineError("bad_args", "target 必须是 foreground/screen/window/taskbar，收到 %r" % value)
    return value


def _try_import(name: str):
    try:
        return importlib.import_module(name)
    except Exception as exc:
        print("[cu-lens][server] 延迟 import engine/%s.py 失败: %s" % (name, exc), file=sys.stderr)
        return None


def _dedupe_notes(notes) -> list[str]:
    seen = set()
    out = []
    for note in notes or []:
        text = str(note).strip()
        if text and text not in seen:
            seen.add(text)
            out.append(text)
    return out


def _retag_ix(items, cap_x: float, cap_y: float, scale: float,
              img_w: int = 0, img_h: int = 0) -> None:
    """按协议公式 ``(x-capture.x)*scale`` 重算 ix/iy。

    ``x`` 取控件**中心点**（cx/cy）——ix/iy 是“图内点击位置”，与 marks.py 的
    center-based 约定一致；没有 cx/cy 时退回 ``x+w/2``。有图尺寸时夹到图内。
    """
    for item in items or []:
        if not isinstance(item, dict):
            continue
        try:
            cx = item.get("cx")
            cy = item.get("cy")
            if cx is None or cy is None:
                cx = float(item.get("x", 0.0)) + float(item.get("w", 0.0)) / 2.0
                cy = float(item.get("y", 0.0)) + float(item.get("h", 0.0)) / 2.0
            cx, cy = float(cx), float(cy)
        except (TypeError, ValueError):
            continue
        ix = int(round((cx - cap_x) * scale))
        iy = int(round((cy - cap_y) * scale))
        if img_w > 0:
            ix = max(0, min(img_w - 1, ix))
        if img_h > 0:
            iy = max(0, min(img_h - 1, iy))
        item["ix"] = ix
        item["iy"] = iy


def _shift_ocr_lines(ocr_lines, dx: float, dy: float) -> list[dict]:
    """OCR 源图坐标（相对截图）→ 屏幕物理坐标（加 capture 原点）。"""
    shifted: list[dict] = []
    for line in ocr_lines or []:
        if not isinstance(line, dict):
            continue
        item = dict(line)
        try:
            item["x"] = float(item.get("x") or 0.0) + dx
            item["y"] = float(item.get("y") or 0.0) + dy
            item["w"] = float(item.get("w") or 0.0)
            item["h"] = float(item.get("h") or 0.0)
        except (TypeError, ValueError):
            continue
        words = []
        raw_words = line.get("words")
        if isinstance(raw_words, list):
            for word in raw_words:
                if not isinstance(word, dict):
                    continue
                try:
                    words.append(
                        {
                            "text": str(word.get("text") or ""),
                            "x": float(word.get("x") or 0.0) + dx,
                            "y": float(word.get("y") or 0.0) + dy,
                            "w": float(word.get("w") or 0.0),
                            "h": float(word.get("h") or 0.0),
                        }
                    )
                except (TypeError, ValueError):
                    continue
        item["words"] = words
        shifted.append(item)
    return shifted



def _frame_diff_ratio(a: Image.Image, b: Image.Image) -> float:
    """粗略帧差（0-1）：灰度缩略图均值差。用于 settle_ms。"""
    if a.size != b.size:
        return 1.0
    try:
        ga = a.convert("L").resize((32, 18), Image.BILINEAR)
        gb = b.convert("L").resize((32, 18), Image.BILINEAR)
        mean = ImageStat.Stat(ImageChops.difference(ga, gb)).mean[0]
        return float(mean) / 255.0
    except Exception:
        return 1.0


# ---------------------------------------------------------------------------
# Ctx
# ---------------------------------------------------------------------------


class Ctx:
    """PROTOCOL §B ``Ctx``。"""

    def __init__(self, home, session: str = None, plugin_root=None, config: dict | None = None):
        self.home = Path(home)
        # CU_LENS_SESSION 只做缺省（argv/构造参数优先）；
        env_session = os.environ.get("CU_LENS_SESSION", "").strip()
        self.session = str(session or "").strip() or env_session or "default"
        self.plugin_root = Path(plugin_root) if plugin_root else None
        self.config = self._apply_env_config(config)
        self.last_shot = None
        # shot -> {capture,target,window,raw_path,session,ts}；锚点/probe 模板来源
        self.shots_meta: dict = {}
        # id -> {shot,box{screen},session,created,score,window}
        self.anchors: dict = {}
        self.anchor_seq = 0
        self.shot_count = 0
        self.notes: list[str] = []
        self.audit = audit_mod.Audit(self.home, self.session)
        self.ocr = ocr_client.OcrClient(ENGINE_DIR / "ocr_serve.ps1")
        # 热缓存（见 hotcache.py）与后台分析专用 OCR 进程；只在 main() 里启动。
        self.hot = None
        self.hot_ocr = None
        # 类 Skydive（v1.10.0）：活帧缓冲 / 接管检测 / 屏上叠加层；main() 或 lazy 初始化。
        self.live = None
        self.takeover = None
        self.overlay = None
        # 动作后同轮回帧用：op_see 的绑定入口（main() 里设）。
        self.see_fn = None
        # 引擎主动事件（如 overlay 停止按钮点击）→ stdout 协议行；main() 里设。
        self.emit_event = None
        self.speed = "default"
        try:
            import speed as _speed_mod
            self.speed = _speed_mod.resolve()
        except Exception:
            self.speed = "default"

        self.input = None
        self.input_info = win32.probe_input()
        try:
            input_mod = importlib.import_module("input")
            self.input = input_mod.create_backend()
            info = getattr(input_mod, "backend_info", None)
            if callable(info):
                self.input_info = info()
        except Exception as exc:
            self.notes.append("engine/input.py 未就绪或创建失败：%s" % exc)
            self.input_info = dict(self.input_info)
            self.input_info["available"] = False
            self.input_info["note"] = self.input_info.get("note") or ("输入后端不可用：%s" % exc)

        self.memory = None
        try:
            memory_mod = importlib.import_module("memory")
            self.memory = memory_mod.MemoryStore(self.home)
        except Exception as exc:
            self.notes.append("engine/memory.py 未就绪：%s" % exc)

        self.vis = None
        try:
            vis_mod = importlib.import_module("vis")
            default = bool(self.config.get("visDefault", True))
            self.vis = vis_mod.VisState(self.home, default=default)
        except Exception as exc:
            self.notes.append("engine/vis.py 未就绪：%s" % exc)

    # ---------------------------------------------------------------- 快照
    def alloc_shot(self) -> int:
        self.shot_count = max(self.shot_count, paths.max_shot_number(self.home)) + 1
        return self.shot_count

    @staticmethod
    def _apply_env_config(config: dict | None) -> dict:
        """把插件通过环境变量传下来的配置接到引擎（显式 config 优先）。

        * ``CU_LENS_VIS_DEFAULT``：``off/false/0/no`` → vis 默认关闭；
        * ``CU_LENS_OCR_LANG``：see/probe/wait 未显式给 ocr_lang 时的默认语言。
        """
        cfg = dict(config or {})
        vis_env = os.environ.get("CU_LENS_VIS_DEFAULT")
        if vis_env is not None and "visDefault" not in cfg:
            cfg["visDefault"] = str(vis_env).strip().lower() not in (
                "", "0", "false", "off", "no", "disabled")
        lang_env = os.environ.get("CU_LENS_OCR_LANG")
        if lang_env is not None and str(lang_env).strip() and not cfg.get("ocrLang"):
            cfg["ocrLang"] = str(lang_env).strip()
        return cfg

    # ---------------------------------------------------------------- 收尾
    def close(self) -> None:
        for attr in ("overlay", "takeover", "live"):
            obj = getattr(self, attr, None)
            if obj is None:
                continue
            try:
                if attr == "overlay":
                    obj.close()
                elif attr == "takeover":
                    obj.stop()
                else:
                    obj.stop()
            except Exception:
                pass
        hot = getattr(self, "hot", None)
        if hot is not None:
            try:
                hot.stop()
            except Exception:
                pass
        hot_ocr = getattr(self, "hot_ocr", None)
        if hot_ocr is not None:
            try:
                hot_ocr.close()
            except Exception:
                pass
        try:
            self.ocr.close()
        except Exception:
            pass
        try:
            if self.input is not None and hasattr(self.input, "close"):
                self.input.close()
        except Exception:
            pass
        try:
            self.audit.append({"event": "engine_stop", "shot": self.shot_count})
        except Exception:
            pass


# ---------------------------------------------------------------------------
# hello
# ---------------------------------------------------------------------------


def op_hello(ctx: Ctx) -> dict:
    started = time.perf_counter()
    screen = win32.screen_info()

    ocr_started = False
    try:
        ocr_started = bool(ctx.ocr.start())
    except Exception as exc:
        print("[cu-lens][server] OCR 启动异常: %s" % exc, file=sys.stderr)
    ocr_payload = {
        "available": ocr_started,
        "engine_lang": ctx.ocr.engine_lang,
        "langs": list(ctx.ocr.langs),
        "max_dimension": ctx.ocr.max_dimension,
    }
    if not ocr_started:
        ocr_payload["error"] = ctx.ocr.last_error or "OCR 不可用"

    input_info = dict(ctx.input_info or {})
    input_payload = {
        "available": bool(input_info.get("available")),
        "note": str(input_info.get("note") or ""),
    }
    if ctx.input is None:
        input_payload["available"] = False
        input_payload["note"] = input_payload["note"] or "输入后端模块未就绪"
    cursor = input_info.get("cursor")
    if isinstance(cursor, dict):
        input_payload["cursor"] = cursor

    notes = list(ctx.notes)
    if not ocr_started:
        notes.append("OCR 不可用：%s（截图仍可用，但无文本清单）" % (ctx.ocr.last_error or "未知原因"))

    guard_payload = None
    try:
        guard_mod = importlib.import_module("guard")
        pol = guard_mod.Policy.load(ctx.home,
                                    path=ctx.config.get("guardPolicyPath") or None)
        guard_payload = {
            "source": pol.source,
            "broken": pol.broken,
            "problem": pol.problem,
            "blocked_key_combos": pol.effective_key_combos(),
            # N-03：三张窗口黑名单与内置默认并集生效，这里一并暴露。
            "blocked_processes": pol.effective_processes(),
            "blocked_titles": pol.effective_titles(),
            "blocked_classes": pol.effective_classes(),
        }
    except Exception as exc:
        guard_payload = {"error": str(exc)}

    return {
        "version": VERSION,
        "home": str(ctx.home),
        "session": ctx.session,
        "python": platform.python_version(),
        "platform": platform.system() or "Windows",
        "screen": screen,
        "ocr": ocr_payload,
        "input": input_payload,
        "guard": guard_payload,
        "capabilities": list(CAPABILITIES),
        "speed": getattr(ctx, "speed", "default"),
        "live": bool(getattr(ctx, "live", None) is not None and getattr(ctx.live, "enabled", False)),
        "overlay": bool(getattr(ctx, "overlay", None) is not None),
        "takeover": bool(getattr(ctx, "takeover", None) is not None and getattr(ctx.takeover, "enabled", True)),
        "plugins": {"plugin_root": str(ctx.plugin_root) if ctx.plugin_root else None},
        "notes": _dedupe_notes(notes),
        "timings": {"total_ms": _ms_since(started)},
    }


# ---------------------------------------------------------------------------
# control（状态快照 / 恢复）
# ---------------------------------------------------------------------------


def op_control(ctx: Ctx, args: dict) -> dict:
    action = str(args.get("action") or "status").strip().lower()
    if action not in ("status", "resume"):
        raise EngineError("bad_args", "control.action 只能是 status / resume（收到 %r）" % action)
    if action == "resume":
        tk = getattr(ctx, "takeover", None)
        if tk is not None:
            try:
                tk.resume()
            except Exception:
                pass
    speed_mod = None
    try:
        speed_mod = importlib.import_module("speed")
    except Exception:
        speed_mod = None
    live = getattr(ctx, "live", None)
    overlay = getattr(ctx, "overlay", None)
    takeover = getattr(ctx, "takeover", None)
    return {
        "ok": True,
        "action": action,
        "speed": speed_mod.resolve() if speed_mod is not None else getattr(ctx, "speed", "default"),
        "speed_profiles": speed_mod.all_profiles() if speed_mod is not None else {},
        "live": live.stats() if live is not None else {"enabled": False},
        "overlay": overlay.status() if overlay is not None else {"count": 0, "window_available": False},
        "takeover": takeover.status() if takeover is not None else {"enabled": False, "paused": False},
    }


# ---------------------------------------------------------------------------
# see
# ---------------------------------------------------------------------------


def _stable_grab(ctx: Ctx, target: str, window, region, include_chrome: bool,
                 settle_ms: int, notes: list[str]):
    """截图；settle_ms > 0 时等画面稳定（最多 settle_ms）。"""
    if settle_ms <= 0:
        return capture.grab(target, window, region, include_chrome)
    deadline = time.monotonic() + settle_ms / 1000.0
    previous = None
    result = None
    while True:
        result = capture.grab(target, window, region, include_chrome)
        if previous is not None:
            ratio = _frame_diff_ratio(previous, result.image)
            if ratio < STABLE_THRESHOLD:
                break
        previous = result.image
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            notes.append("画面在 settle_ms=%d 内未稳定，按最后一帧截图" % settle_ms)
            break
        time.sleep(min(0.05, remaining))
    return result


def _fallback_texts(ocr_lines, cap: dict, max_texts: int, notes: list[str]) -> list[dict]:
    """marks.py 不可用时的文本清单（OCR 行 → 屏幕坐标）。"""
    texts: list[dict] = []
    cx, cy = float(cap["x"]), float(cap["y"])
    for item in ocr_lines or []:
        if len(texts) >= max_texts:
            break
        if not isinstance(item, dict):
            continue
        try:
            x = float(item.get("x") or 0.0) + cx
            y = float(item.get("y") or 0.0) + cy
            w = float(item.get("w") or 0.0)
            h = float(item.get("h") or 0.0)
        except (TypeError, ValueError):
            continue
        words: list[dict] = []
        raw_words = item.get("words")
        if isinstance(raw_words, list):
            for word in raw_words:
                if not isinstance(word, dict):
                    continue
                try:
                    wx = float(word.get("x") or 0.0) + cx
                    wy = float(word.get("y") or 0.0) + cy
                    ww = float(word.get("w") or 0.0)
                    wh = float(word.get("h") or 0.0)
                except (TypeError, ValueError):
                    continue
                words.append(
                    {"text": str(word.get("text") or ""), "x": round(wx, 1), "y": round(wy, 1),
                     "w": round(ww, 1), "h": round(wh, 1)}
                )
        texts.append(
            {
                "i": len(texts) + 1,
                "text": str(item.get("text") or ""),
                "x": round(x, 1), "y": round(y, 1), "w": round(w, 1), "h": round(h, 1),
                "words": words,
            }
        )
    if len(ocr_lines or []) > max_texts:
        notes.append("文本清单截断：仅显示 %d/%d 行" % (max_texts, len(ocr_lines)))
    return texts


def _normalize_controls(controls, cap: dict, scale: float) -> list[dict]:
    out: list[dict] = []
    cap_x, cap_y = float(cap["x"]), float(cap["y"])
    for raw in controls or []:
        if not isinstance(raw, dict):
            continue
        try:
            x = float(raw.get("x"))
            y = float(raw.get("y"))
            w = float(raw.get("w"))
            h = float(raw.get("h"))
        except (TypeError, ValueError):
            continue
        if w <= 0 or h <= 0:
            continue
        try:
            cx = float(raw.get("cx")) if raw.get("cx") is not None else x + w / 2.0
            cy = float(raw.get("cy")) if raw.get("cy") is not None else y + h / 2.0
        except (TypeError, ValueError):
            cx, cy = x + w / 2.0, y + h / 2.0
        item = {
            "id": int(raw.get("id") or len(out) + 1),
            "kind": str(raw.get("kind") or "control"),
            "x": int(round(x)), "y": int(round(y)),
            "w": max(1, int(round(w))), "h": max(1, int(round(h))),
            "cx": int(round(cx)), "cy": int(round(cy)),
            "ix": int(round((cx - cap_x) * scale)),
            "iy": int(round((cy - cap_y) * scale)),
            "text": str(raw.get("text") or ""),
            "border": raw.get("border", 0.0),
            "fill": raw.get("fill", 0.0),
        }
        out.append(item)
    return out


def _marks_from_controls(controls: list[dict]) -> list[dict]:
    marks = []
    for control in controls:
        marks.append(
            {
                "id": control.get("id"),
                "kind": control.get("kind") or "control",
                "cx": control.get("cx"),
                "cy": control.get("cy"),
                "ix": control.get("ix"),
                "iy": control.get("iy"),
                "text": control.get("text") or "",
            }
        )
    return marks


def _write_plain_display(raw_image: Image.Image, display_path: Path, max_width: int) -> tuple[int, int]:
    width, height = raw_image.size
    if max_width and width > max_width:
        out_w = int(max_width)
        out_h = max(1, int(round(height * out_w / float(width))))
        img = raw_image.resize((out_w, out_h), Image.BICUBIC)
    else:
        img = raw_image
    try:
        img.save(str(display_path), format="PNG", compress_level=1)
    except TypeError:
        img.save(str(display_path), format="PNG")
    return img.size


# ---------------------------------------------------------------------------
# 视觉锚点（PROTOCOL §A.2 args/payload.anchors）
# ---------------------------------------------------------------------------


def _strict_int(value, where: str) -> int:
    """协议整数：拒绝 bool / 非整数浮点 / 非数值。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise EngineError("bad_args", "%s 必须是整数，收到 %r" % (where, value))
    if isinstance(value, float) and not value.is_integer():
        raise EngineError("bad_args", "%s 必须是整数，收到 %r" % (where, value))
    return int(value)


def _parse_anchor_args(args: dict) -> list[dict]:
    """解析 ``args.anchors``（≤8）；结构错误 → ``bad_args``（整次 see 失败）。"""
    raw = args.get("anchors")
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise EngineError("bad_args", "anchors 必须是数组（最多 %d 条）" % ANCHOR_LIMIT)
    if len(raw) > ANCHOR_LIMIT:
        raise EngineError(
            "bad_args", "anchors 最多 %d 条（收到 %d 条）" % (ANCHOR_LIMIT, len(raw)))
    specs: list[dict] = []
    seen_ids: set[str] = set()
    for index, item in enumerate(raw):
        where = "anchors[%d]" % index
        if not isinstance(item, dict):
            raise EngineError("bad_args", "%s 必须是 {x,y,w,h} 对象" % where)
        box = {}
        for key in ("x", "y", "w", "h"):
            if item.get(key) is None:
                raise EngineError("bad_args", "%s 缺少 %s（屏幕像素整数）" % (where, key))
            box[key] = _strict_int(item.get(key), "%s.%s" % (where, key))
        if box["w"] <= 0 or box["h"] <= 0:
            raise EngineError("bad_args", "%s 的 w/h 必须为正（收到 w=%d h=%d）"
                              % (where, box["w"], box["h"]))
        aid = item.get("id")
        if aid is not None:
            if not isinstance(aid, str) or not aid.strip():
                raise EngineError("bad_args", "%s.id 必须是非空字符串" % where)
            aid = aid.strip()
            if aid in seen_ids:
                raise EngineError("bad_args", "%s.id 与前面的锚点重复：%r" % (where, aid))
            seen_ids.add(aid)
        shot = item.get("shot")
        if shot is not None:
            shot = _strict_int(shot, "%s.shot" % where)
            if shot < 1:
                raise EngineError("bad_args", "%s.shot 必须是正整数" % where)
        specs.append({"id": aid, "shot": shot, "box": box})
    return specs


def _trim_shots_meta(ctx: Ctx) -> None:
    while len(ctx.shots_meta) > SHOTS_META_LIMIT:
        ctx.shots_meta.pop(min(ctx.shots_meta), None)


def _anchor_results(ctx: Ctx, specs: list[dict], prev_shot, raw_image: Image.Image,
                    cap: dict, session: str) -> list[dict]:
    """在本次新截图的**原图**里重定位每个锚点；单条失败不影响整次 see。"""
    if not specs:
        return []
    anchors_mod = _try_import("anchors")
    prev_num = (prev_shot or {}).get("shot") if isinstance(prev_shot, dict) else None
    cap_x, cap_y = int(cap["x"]), int(cap["y"])
    results: list[dict] = []
    for spec in specs:
        aid = spec["id"]
        if not aid:
            while True:
                ctx.anchor_seq += 1
                aid = "a%d" % ctx.anchor_seq
                if aid not in ctx.anchors and all(s.get("id") != aid for s in specs):
                    break
            spec["id"] = aid
        box = spec["box"]
        shot_num = spec["shot"] if spec["shot"] is not None else prev_num
        item = {"id": aid, "found": False, "score": None, "shot": shot_num}

        def _fail(code: str, message: str) -> None:
            item["error"] = {"code": code, "message": message}
            results.append(item)

        if anchors_mod is None:
            _fail("engine_error", "engine/anchors.py 未就绪，无法做视觉锚点")
            continue
        if shot_num is None:
            _fail("not_found",
                  "没有上一张截图可作锚点模板；锚点要求先 see 一次，或用 shot 指定已存在的截图")
            continue
        meta = ctx.shots_meta.get(shot_num)
        if not isinstance(meta, dict):
            _fail("not_found",
                  "截图 %s 的元数据不存在或已过期（最多保留 %d 张）；请重新 see 后再锚定"
                  % (shot_num, SHOTS_META_LIMIT))
            continue
        if meta.get("session") and session and str(meta["session"]) != str(session):
            _fail("not_found",
                  "截图 %s 属于会话「%s」，与当前会话「%s」不一致；锚点不能跨会话复用"
                  % (shot_num, meta["session"], session))
            continue
        raw_path = meta.get("raw_path")
        if not raw_path or not Path(raw_path).is_file():
            _fail("not_found", "截图 %s 的原图已轮转删除（%s）；请重新 see" % (shot_num, raw_path))
            continue

        src_cap = meta.get("capture") or {}
        box_raw = {
            "x": box["x"] - int(src_cap.get("x") or 0),
            "y": box["y"] - int(src_cap.get("y") or 0),
            "w": box["w"],
            "h": box["h"],
        }
        try:
            patch = anchors_mod.extract(raw_path, box_raw)
        except Exception as exc:
            _fail("bad_args", "锚点模板裁剪失败（box 是否越界/太小）：%s" % exc)
            continue
        if int(patch.shape[0]) < 2 or int(patch.shape[1]) < 2:
            _fail("bad_args", "锚点模板太小（%dx%d）；请给更大的 w/h" % (patch.shape[1], patch.shape[0]))
            continue
        try:
            still = anchors_mod.still_there(raw_image, patch, box_raw)
        except Exception as exc:
            _fail("engine_error", "锚点搜索失败：%s" % exc)
            continue

        if not still.get("found"):
            item["score"] = still.get("score")
            _fail("not_found",
                  "本次截图里没有找到锚点（最好分数 %s，阈值 0.72）"
                  % (round(float(still.get("score") or 0.0), 4),))
            continue

        hit = still.get("box") or {}
        screen_box = {
            "x": int(hit.get("x", 0)) + cap_x,
            "y": int(hit.get("y", 0)) + cap_y,
            "w": int(hit.get("w", box["w"])),
            "h": int(hit.get("h", box["h"])),
        }
        score = float(still.get("score") or 0.0)
        item.update({
            "found": True,
            "score": round(score, 6),
            "x": screen_box["x"], "y": screen_box["y"],
            "w": screen_box["w"], "h": screen_box["h"],
            "moved": {"dx": screen_box["x"] - box["x"], "dy": screen_box["y"] - box["y"]},
        })
        ctx.anchors[aid] = {
            "shot": shot_num,
            "box": dict(screen_box),
            "session": session,
            "created": time.time(),
            "score": round(score, 6),
            "window": meta.get("window"),
        }
        results.append(item)
    return results



def _parse_see_params(ctx: Ctx, args: dict) -> dict:
    """op_see 与后台热分析共用的参数解析（非法值抛 EngineError）。"""
    return {
        "target": _target_arg(args),
        "max_width": _max_width(args),
        "max_texts": _bounded_int(args, "max_texts", 80, 0, 2000),
        "max_controls": _bounded_int(args, "max_controls", 24, 0, 200),
        "settle_ms": _bounded_int(args, "settle_ms", 0, 0, 10000),
        "ocr_lang": str(args.get("ocr_lang") or ctx.config.get("ocrLang") or ""),
        "marks": bool(args.get("marks", False)),
        "ocr": bool(args.get("ocr", True)),
    }


def _analyze_capture(ctx: Ctx, raw_image: Image.Image, meta: dict, params: dict, *,
                     raw_path, display_path, ocr_client, tmp_dir, shot: int = 0,
                     anchors=None, capture_ms: int = 0, anchors_ms: int = 0,
                     total_ms: int | None = None, notes=None) -> dict:
    """截图分析单一路径（冷路径 op_see 与后台热分析共用）。

    并行化：原图 PNG 编码（后台线程）＋ CV 检测阶段（后台线程，只依赖图像）与
    OCR（主线程等 OCR 子进程）同时进行；OCR 结束后只做轻量的文字排除、编号与
    标注。输出字段与旧 op_see 完全一致（shot/anchors/total_ms 由调用方按场景传入）。
    """
    if raw_image.mode != "RGB":
        raw_image = raw_image.convert("RGB")
    cap = dict(meta.get("capture") or {})
    screen = dict(meta.get("screen") or {})
    window = meta.get("window")
    target = params["target"]
    max_width = params["max_width"]
    max_texts = params["max_texts"]
    max_controls = params["max_controls"]
    ocr_lang = params["ocr_lang"]
    marks_enabled = params["marks"]
    want_ocr = params["ocr"]
    raw_path = Path(raw_path)
    display_path = Path(display_path)
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    display_path.parent.mkdir(parents=True, exist_ok=True)
    work_tmp = Path(tmp_dir) if tmp_dir else raw_path.parent
    work_tmp.mkdir(parents=True, exist_ok=True)
    notes = list(notes or [])
    raw_w, raw_h = raw_image.size

    # 1) 原图 PNG（压缩级别 1）后台线程编码落盘：与 OCR/CV 并行，不占关键路径。
    raw_err: list = []

    def _save_raw():
        try:
            raw_image.save(str(raw_path), format="PNG", compress_level=1)
        except Exception as exc:  # pragma: no cover - 磁盘错误
            raw_err.append(exc)

    raw_thread = threading.Thread(target=_save_raw, name="cu-lens-raw-save", daemon=True)
    raw_thread.start()

    # 2) 视觉编号模块加载；CV 检测阶段只依赖图像，可与 OCR 并行。
    cv_mod = marks_mod = annotate_mod = None
    cv_missing: list[str] = []
    cv_thread = None
    cv_state: dict = {}
    if marks_enabled:
        cv_mod = _try_import("cv")
        marks_mod = _try_import("marks")
        annotate_mod = _try_import("annotate")
        cv_missing = [name for name, mod in (("cv", cv_mod), ("marks", marks_mod),
                                             ("annotate", annotate_mod)) if mod is None]
        if (not cv_missing and callable(getattr(cv_mod, "detect", None))
                and callable(getattr(cv_mod, "finalize", None))):
            def _cv_detect():
                started = time.perf_counter()
                try:
                    cv_state["detected"] = cv_mod.detect(raw_image, max_controls=max_controls)
                except Exception as exc:
                    cv_state["error"] = exc
                finally:
                    cv_state["detect_ms"] = _ms_since(started)
            cv_thread = threading.Thread(target=_cv_detect, name="cu-lens-cv-detect", daemon=True)
            cv_thread.start()

    # 3) OCR：统一走 recognize_image（原尺寸 BMP 直送、失败自动换 PNG 一次，max_dimension 超限由
    # PowerShell 原生缩放；调用方显式传 max_width 才预缩并还原坐标），临时文件由 helper 保证删除。
    ocr_lines: list = []
    ocr_payload = {"ok": False, "engine_lang": getattr(ocr_client, "engine_lang", "") or "",
                   "lines": 0, "ms": 0}
    ocr_started = time.perf_counter()
    if want_ocr:
        try:
            result = ocr_client_mod.recognize_image(
                ocr_client, raw_image, lang=ocr_lang or None,
                tmp_dir=str(work_tmp), prefix="cu-lens-ocr-",
            )
            ocr_ms = _ms_since(ocr_started)
            if isinstance(result, (list, tuple)):
                result = {"ok": True, "lines": list(result)}
            if isinstance(result, dict) and result.get("ok"):
                raw_lines = result.get("lines")
                ocr_lines = raw_lines if isinstance(raw_lines, list) else []
                ocr_payload = {
                    "ok": True,
                    "engine_lang": result.get("engine_lang") or "",
                    "lines": len(ocr_lines),
                    "ms": int(result.get("ms") or ocr_ms),
                }
            else:
                message = (str(result.get("error") or result.get("message") or "未知原因")
                           if isinstance(result, dict) else "OCR 返回异常")
                notes.append("OCR 不可用：%s（文本清单缺失）" % message)
                ocr_payload = {
                    "ok": False,
                    "engine_lang": getattr(ocr_client, "engine_lang", "") or "",
                    "lines": 0,
                    "ms": ocr_ms,
                    "error": message,
                }
        except Exception as exc:
            notes.append("OCR 不可用：%s（文本清单缺失）" % exc)
            ocr_payload = {
                "ok": False, "engine_lang": getattr(ocr_client, "engine_lang", "") or "",
                "lines": 0, "ms": _ms_since(ocr_started), "error": str(exc),
            }
    else:
        notes.append("ocr=false，跳过文本识别")
        ocr_payload = {"ok": False, "skipped": True,
                       "engine_lang": getattr(ocr_client, "engine_lang", "") or "",
                       "lines": 0, "ms": 0}

    # 4) 展示图尺寸（先定，marks 要用同一 scale）
    if max_width and raw_w > max_width:
        planned_w = int(max_width)
        planned_h = max(1, int(round(raw_h * planned_w / float(raw_w))))
    else:
        planned_w, planned_h = raw_w, raw_h
    scale = planned_w / float(raw_w)
    downsampled = planned_w < raw_w

    # 5) 视觉编号（cv → marks → annotate；任一缺失/失败则整体降级）
    cv_ms = 0
    annotate_ms = 0
    controls: list[dict] = []
    texts: list[dict] = []
    marks: list[dict] = []
    display_ready = False
    vision_ok = False

    if marks_enabled:
        if cv_missing:
            notes.append("视觉编号降级：engine/%s.py 未就绪（无控件/无徽章，仅文本清单）"
                         % "、".join(cv_missing))
        else:
            cv_started = time.perf_counter()
            raw_controls: list = []
            try:
                if cv_thread is not None:
                    cv_thread.join(timeout=30.0)
                    if cv_state.get("error") is not None:
                        raise cv_state["error"]
                    if cv_thread.is_alive() or "detected" not in cv_state:
                        raise RuntimeError("控件检测线程未返回结果")
                    finalize_started = time.perf_counter()
                    raw_controls = cv_mod.finalize(
                        cv_state["detected"], ocr_lines=ocr_lines,
                        max_controls=max_controls) or []
                    cv_ms = int(cv_state.get("detect_ms") or 0) + _ms_since(finalize_started)
                else:
                    raw_controls = cv_mod.propose(raw_image, max_controls=max_controls,
                                                  ocr_lines=ocr_lines) or []
                    cv_ms = _ms_since(cv_started)
                if not isinstance(raw_controls, list):
                    raw_controls = []
            except Exception as exc:
                notes.append("控件候选失败（cv.py）：%s；降级为无控件/无徽章" % exc)
                raw_controls = []
                cv_ms = int(cv_state.get("detect_ms") or 0) or _ms_since(cv_started)

            screen_ocr_lines = _shift_ocr_lines(ocr_lines, cap["x"], cap["y"])
            screen_controls: list[dict] = []
            for control in raw_controls:
                if not isinstance(control, dict):
                    continue
                item = dict(control)
                try:
                    item["x"] = float(control.get("x") or 0.0) + cap["x"]
                    item["y"] = float(control.get("y") or 0.0) + cap["y"]
                    item["w"] = float(control.get("w") or 0.0)
                    item["h"] = float(control.get("h") or 0.0)
                except (TypeError, ValueError):
                    continue
                screen_controls.append(item)

            built = None
            if screen_controls:
                try:
                    built = marks_mod.build(
                        cap, (planned_w, planned_h), scale,
                        screen_ocr_lines, screen_controls,
                        max_texts, max_controls,
                    )
                except TypeError:
                    try:
                        built = marks_mod.build(
                            capture_rect=cap, image_size=(planned_w, planned_h), scale=scale,
                            ocr_lines=screen_ocr_lines, controls=screen_controls,
                            max_texts=max_texts, max_controls=max_controls,
                        )
                    except Exception as exc:
                        notes.append("编号表构建失败（marks.py）：%s；降级为无控件/无徽章" % exc)
                except Exception as exc:
                    notes.append("编号表构建失败（marks.py）：%s；降级为无控件/无徽章" % exc)

            if isinstance(built, dict):
                controls = _normalize_controls(built.get("controls") or [], cap, scale)
                built_marks = built.get("marks")
                marks = [m for m in built_marks if isinstance(m, dict)] if isinstance(built_marks, list) else []
                if not marks:
                    marks = _marks_from_controls(controls)
                _retag_ix(controls, cap["x"], cap["y"], scale, planned_w, planned_h)
                _retag_ix(marks, cap["x"], cap["y"], scale, planned_w, planned_h)
                built_texts = built.get("texts")
                if isinstance(built_texts, list) and built_texts:
                    texts = [t for t in built_texts if isinstance(t, dict)]
                notes.extend(str(n) for n in (built.get("notes") or []))

                if controls:
                    # annotate.render 在源图上画框 → 控件要换回「源图坐标」
                    image_controls = [
                        {"id": control["id"], "x": control["x"] - cap["x"],
                         "y": control["y"] - cap["y"], "w": control["w"], "h": control["h"]}
                        for control in controls
                    ]
                    annotate_started = time.perf_counter()
                    try:
                        rendered = annotate_mod.render(
                            str(raw_path), image_controls, str(display_path), max_width,
                            src_image=raw_image,
                        )
                        if isinstance(rendered, dict):
                            final_w = int(rendered.get("width") or planned_w)
                            final_h = int(rendered.get("height") or planned_h)
                            if display_path.is_file():
                                display_ready = True
                                if final_w != planned_w:
                                    scale = final_w / float(raw_w)
                                    downsampled = final_w < raw_w
                                    _retag_ix(controls, cap["x"], cap["y"], scale, final_w, final_h)
                                    _retag_ix(marks, cap["x"], cap["y"], scale, final_w, final_h)
                                planned_w, planned_h = final_w, final_h
                                vision_ok = True
                    except Exception as exc:
                        notes.append("徽章绘制失败（annotate.py）：%s；降级为无徽章" % exc)
                    annotate_ms = _ms_since(annotate_started)
                    if not display_ready:
                        try:
                            if display_path.is_file():
                                display_path.unlink()
                        except OSError:
                            pass
                else:
                    notes.append("没有识别到可点控件（cv.py 无候选）")

    if not vision_ok:
        controls = []
        marks = []
        if not texts:
            texts = _fallback_texts(ocr_lines, cap, max_texts, notes)

    # 6) 展示图（vision 失败时走纯缩放）
    if not display_ready:
        annotate_started = time.perf_counter()
        try:
            final_w, final_h = _write_plain_display(raw_image, display_path, max_width)
        except Exception as exc:
            raise EngineError("engine_error", "生成展示图失败: %s" % exc, {"path": str(display_path)})
        annotate_ms = _ms_since(annotate_started)
        scale = final_w / float(raw_w)
        downsampled = final_w < raw_w
        _retag_ix(controls, cap["x"], cap["y"], scale, final_w, final_h)
        _retag_ix(marks, cap["x"], cap["y"], scale, final_w, final_h)
        planned_w, planned_h = final_w, final_h

    # 7) 等原图 PNG 落盘完成（正常早已被 OCR 时间盖住）
    raw_thread.join(timeout=8.0)
    if raw_err:
        raise EngineError("engine_error", "保存截图失败: %s" % raw_err[0], {"path": str(raw_path)})
    if raw_thread.is_alive() or not raw_path.is_file():
        raise EngineError("engine_error", "保存截图失败: 原图写入超时或缺失", {"path": str(raw_path)})

    try:
        image_bytes = display_path.stat().st_size
    except OSError:
        image_bytes = 0

    scale_out = round(scale, 4)
    notes = _dedupe_notes(notes)
    timings = {
        "capture_ms": int(capture_ms),
        "ocr_ms": int(ocr_payload.get("ms") or 0),
        "cv_ms": int(cv_ms),
        "annotate_ms": int(annotate_ms),
        "anchors_ms": int(anchors_ms),
        "total_ms": int(total_ms) if total_ms is not None else 0,
    }
    image_payload = {
        "path": _posix(display_path),
        "width": int(planned_w),
        "height": int(planned_h),
        "bytes": int(image_bytes),
    }
    # 全量 OCR 文本（不受 max_texts 视图截断影响）供 last_shot / find 检索；由调用方 pop 后转存。
    all_texts = _fallback_texts(ocr_lines, cap, 10000, []) if ocr_payload.get("ok") else []
    return {
        "shot": int(shot or 0),
        "image": image_payload,
        "screen": {"x": screen.get("x", 0), "y": screen.get("y", 0),
                   "width": screen.get("width", 0), "height": screen.get("height", 0)},
        "capture": {"x": int(cap.get("x", 0)), "y": int(cap.get("y", 0)),
                    "w": int(cap.get("w", 0)), "h": int(cap.get("h", 0))},
        "scale": scale_out,
        "downsampled": bool(downsampled),
        "target": target,
        "window": window,
        "controls": controls,
        "texts": texts,
        "_all_texts": all_texts,
        "marks": marks,
        "anchors": list(anchors) if anchors else [],
        "ocr": ocr_payload,
        "timings": timings,
        "notes": notes,
    }


class _LiveGrabView:
    """活帧缓冲里的帧伪装成 GrabResult，供 op_see 的既有分析管线直接使用。"""

    def __init__(self, frame):
        self.image = frame["image"].copy()
        self.screen_rect = dict(frame["screen_rect"])
        self.window = frame.get("window")
        self.screen = frame.get("screen")
        self.target = "foreground"
        self.notes = []
        self.grabbed_at = frame.get("wall") or time.time()
        self.raw_bytes = None


def _see_grab(ctx: Ctx, target: str, window, region, include_chrome: bool,
              settle_ms: int, notes: list[str]):
    """默认前台窗口 + 无特殊参数时优先用活帧缓冲（回执带 frame_age_ms）。"""
    if (settle_ms <= 0 and target == "foreground" and window is None
            and region is None and not include_chrome):
        live = getattr(ctx, "live", None)
        if live is not None and getattr(live, "enabled", False):
            try:
                frame = live.latest(max_age_ms=350)
            except Exception:
                frame = None
            if frame is not None and frame.get("image") is not None:
                age_ms = int(round((time.time() - float(frame.get("wall") or time.time())) * 1000.0))
                return _LiveGrabView(frame), max(0, age_ms)
    return _stable_grab(ctx, target, window, region, include_chrome, settle_ms, notes), None


def op_see(ctx: Ctx, args: dict, _capture_out=None) -> dict:
    total_start = time.perf_counter()
    params = _parse_see_params(ctx, args)
    target = params["target"]
    window = args.get("window")
    region = args.get("region")
    include_chrome = bool(args.get("include_chrome", False))
    settle_ms = params["settle_ms"]
    # session 以本次请求为准（PROTOCOL §C：exec.agent.session.id），缺省用 ctx.session。
    session = str(args.get("session") or ctx.session)
    # 锚点：结构先校验（>8 / 缺 x/y/w/h → bad_args，整次 see 不执行）；
    # 模板默认取「本次 see 之前」的 last_shot。
    anchor_specs = _parse_anchor_args(args)
    prev_shot = ctx.last_shot
    notes: list[str] = []

    # 1) 截图
    capture_started = time.perf_counter()
    frame_age_ms = None
    try:
        grab, frame_age_ms = _see_grab(ctx, target, window, region, include_chrome, settle_ms, notes)
    except capture.CaptureError as exc:
        raise EngineError(exc.code, exc.message, exc.detail)
    capture_ms = _ms_since(capture_started)
    raw_image = grab.image
    raw_w, raw_h = raw_image.size
    cap = dict(grab.screen_rect)
    grab_screen = getattr(grab, "screen", None) or {}
    grab_window = getattr(grab, "window", None)
    notes.extend(getattr(grab, "notes", None) or [])

    # 2) shot 编号与路径（原图由 _analyze_capture 的后台线程并行落盘）
    shot = ctx.alloc_shot()
    raw_path, display_path = paths.shot_paths(ctx.home, shot)

    # 3) 视觉锚点：在本次新截图的未标注原图上重定位
    anchors_started = time.perf_counter()
    anchors_payload = _anchor_results(ctx, anchor_specs, prev_shot, raw_image, cap, session)
    anchors_ms = _ms_since(anchors_started)

    # 4–6) OCR / CV / 编号 / 标注 / 展示图 / 原图落盘（与热分析共用同一管线）
    payload = _analyze_capture(
        ctx, raw_image,
        {"capture": cap, "screen": grab_screen, "window": grab_window},
        params,
        raw_path=raw_path, display_path=display_path,
        ocr_client=getattr(ctx, "ocr", None),
        tmp_dir=paths.tmp_dir(ctx.home),
        shot=shot, anchors=anchors_payload,
        capture_ms=capture_ms, anchors_ms=anchors_ms, total_ms=None, notes=notes,
    )
    payload["timings"]["total_ms"] = _ms_since(total_start)
    if frame_age_ms is not None:
        payload["frame_age_ms"] = int(frame_age_ms)

    all_texts = payload.pop("_all_texts", None)
    if not isinstance(all_texts, list) or not all_texts:
        all_texts = list(payload.get("texts") or [])

    scale_out = payload["scale"]
    downsampled = payload["downsampled"]
    controls = payload["controls"]
    texts = payload["texts"]
    marks = payload["marks"]
    ocr_payload = payload["ocr"]
    image_payload = payload["image"]
    timings = payload["timings"]
    notes = payload["notes"]

    # 7) 记录 last_shot（actions/probe.find 复用） + 审计
    now = time.time()
    ctx.last_shot = {
        "shot": shot,
        "ts": now,
        "time": now,
        "captured_at": now,
        "session": session,
        "target": target,
        "capture": dict(payload["capture"]),
        "scale": scale_out,
        "downsampled": bool(downsampled),
        "screen": {"width": payload["screen"]["width"], "height": payload["screen"]["height"]},
        "window": grab_window,
        "raw_path": str(raw_path),
        "raw_size": {"width": raw_w, "height": raw_h},
        "image": dict(image_payload),
        "texts": texts,
        "all_texts": all_texts,
        "texts_truncated": len(all_texts) > len(texts),
        "controls": controls,
        "marks": marks,
        "ocr": {"ok": ocr_payload.get("ok"), "engine_lang": ocr_payload.get("engine_lang"),
                "lines": int(ocr_payload.get("lines") or 0)},
        "notes": notes,
    }

    # 锚点/probe(kind=image) 的模板来源：保留每张截图的原图元数据（最多 20 张）。
    ctx.shots_meta[shot] = {
        "capture": dict(payload["capture"]),
        "target": target,
        "window": grab_window,
        "raw_path": str(raw_path),
        "session": session,
        "ts": now,
    }
    _trim_shots_meta(ctx)

    try:
        paths.cleanup_shots(ctx.home)
    except Exception as exc:
        print("[cu-lens][server] shots 轮转失败: %s" % exc, file=sys.stderr)

    try:
        ctx.audit.append(
            {
                "op": "see",
                # N-04：显式记录本次请求的会话（审计对象自身的 session 也会被
                # handle_request 更新；这里显式写出便于测试与取证）。
                "session": session,
                "shot": shot,
                "target": target,
                "window": {
                    "hwnd": (grab_window or {}).get("hwnd"),
                    "title": (grab_window or {}).get("title"),
                    "process": (grab_window or {}).get("process"),
                } if grab_window else None,
                "capture": payload["capture"],
                "image": {"path": image_payload["path"], "width": payload["image"]["width"],
                          "height": payload["image"]["height"]},
                "scale": scale_out,
                "downsampled": bool(downsampled),
                "ocr": {"ok": ocr_payload.get("ok"), "lines": int(ocr_payload.get("lines") or 0)},
                "controls": len(controls),
                "marks": len(marks),
                "anchors": len(anchors_payload),
                "timings": timings,
                "notes": notes[:20],
            }
        )
    except Exception as exc:
        print("[cu-lens][server] 审计写入失败: %s" % exc, file=sys.stderr)

    if isinstance(_capture_out, dict):
        _capture_out["raw_image"] = raw_image
        _capture_out["grab"] = grab
    return payload


# ---------------------------------------------------------------------------
# 统一分析 + 视图投影（v1.14.0 提速）
#
# 问题背景：v1.12 把展示条数/图片宽度（截图 800·10/10、post 640·5/5）直接传进引擎，
# 既截断了图上徽章数和 last_shot 文本池（导致 find 漏检、模型只能猜像素），又让热缓存
# profile_key 在「post 一档、screenshot 一档」之间每次来回切换，永远命中不了、反复冷 OCR。
#
# 这里不动 hotcache.py 的键契约，只在 server 层把参数分两类：
#   - 分析规格固定一档：max_width=1024、max_texts=250、max_controls=24（全量进缓存与 last_shot）；
#   - max_width / max_texts / max_controls 只是「本次返回给调用方的视图」：命中缓存后直接切片，
#     要求不同宽度时用缓存原图 + 编号重画展示图（几十毫秒，不重跑 OCR/CV），绝不改缓存源文件。
# ---------------------------------------------------------------------------

CANONICAL_VIEW_WIDTH = 1024
CANONICAL_MAX_TEXTS = 250
CANONICAL_MAX_CONTROLS = 24


def _canon_see_args(args: dict) -> dict:
    """缓存分析档（只含影响像素/分析结果的参数，保证 screenshot 与 act post 同键）。

    marks 默认 True（与 JS screenshot/act post 一致），ocr 默认 True；
    settle_ms 只影响冷抓帧前的稳定等待、不影响缓存内容，故键里固定为 0，
    冷跑时由 op_see_smart 把调用方 settle_ms 传给 _cold_see。
    """
    out = dict(args or {})
    out.pop("anchors", None)
    out["max_width"] = CANONICAL_VIEW_WIDTH
    out["max_texts"] = CANONICAL_MAX_TEXTS
    out["max_controls"] = CANONICAL_MAX_CONTROLS
    out["marks"] = bool(out.get("marks", True))
    out["ocr"] = bool(out.get("ocr", True))
    out["settle_ms"] = 0
    return out


def _retag_controls_scale(controls: list, marks: list, cap: dict, scale: float,
                          img_w: int, img_h: int) -> tuple[list, list]:
    new_controls = []
    for c in controls or []:
        if not isinstance(c, dict):
            continue
        item = dict(c)
        try:
            cx = float(c.get("cx") if c.get("cx") is not None else (c.get("x", 0) + c.get("w", 0) / 2.0))
            cy = float(c.get("cy") if c.get("cy") is not None else (c.get("y", 0) + c.get("h", 0) / 2.0))
            ix = int(round((cx - cap.get("x", 0)) * scale))
            iy = int(round((cy - cap.get("y", 0)) * scale))
            item["ix"] = max(0, min(max(0, img_w - 1), ix))
            item["iy"] = max(0, min(max(0, img_h - 1), iy))
        except Exception:
            pass
        new_controls.append(item)
    new_marks = []
    for m in marks or []:
        if not isinstance(m, dict):
            continue
        item = dict(m)
        try:
            cx = float(m.get("cx") if m.get("cx") is not None else item.get("x", 0))
            cy = float(m.get("cy") if m.get("cy") is not None else item.get("y", 0))
            ix = int(round((cx - cap.get("x", 0)) * scale))
            iy = int(round((cy - cap.get("y", 0)) * scale))
            item["ix"] = max(0, min(max(0, img_w - 1), ix))
            item["iy"] = max(0, min(max(0, img_h - 1), iy))
        except Exception:
            pass
        new_marks.append(item)
    return new_controls, new_marks


def _rerender_display_at_width(ctx: Ctx, out: dict, req_w: int, cap: dict) -> bool:
    """把当前 shot 的展示图按 req_w 重画（0=原宽），同步更新 out 与 last_shot 的比例/ixiy。

    注意：热命中时 out["image"]["path"] 是指向缓存条目 display.png 的硬链接，
    必须先 unlink 再写新文件，绝不能原地覆盖（否则会改掉缓存条目自己的图）。
    """
    last = getattr(ctx, "last_shot", None)
    if not isinstance(last, dict):
        return False
    raw_path = Path(str(last.get("raw_path") or ""))
    image_info = out.get("image") if isinstance(out.get("image"), dict) else {}
    disp_path = Path(str(image_info.get("path") or ""))
    if not raw_path.is_file() or not str(disp_path):
        return False
    raw_img = Image.open(str(raw_path)).convert("RGB")
    try:
        raw_w, raw_h = int(raw_img.size[0]), int(raw_img.size[1])
        if raw_w <= 0 or raw_h <= 0:
            return False
        tw = raw_w if req_w <= 0 else min(raw_w, int(req_w))
        th = max(1, int(round(raw_h * float(tw) / float(raw_w))))

        try:
            if disp_path.exists():
                disp_path.unlink()
        except OSError:
            pass
        disp_path.parent.mkdir(parents=True, exist_ok=True)

        full_controls = list(last.get("controls") or [])
        full_marks = list(last.get("marks") or [])
        use_marks = bool(full_controls) and bool(full_marks)
        rendered = None
        if use_marks:
            annotate_mod = _try_import("annotate")
            if annotate_mod is not None and callable(getattr(annotate_mod, "render", None)):
                image_controls = [
                    {"id": c.get("id"), "x": float(c.get("x") or 0) - cap.get("x", 0),
                     "y": float(c.get("y") or 0) - cap.get("y", 0),
                     "w": c.get("w") or 0, "h": c.get("h") or 0}
                    for c in full_controls if isinstance(c, dict)
                ]
                try:
                    rendered = annotate_mod.render(
                        str(raw_path), image_controls, str(disp_path), tw,
                        src_image=raw_img,
                    )
                except Exception:
                    rendered = None
        if not (isinstance(rendered, dict) and disp_path.is_file()):
            from PIL import Image as _PILImage
            resample = getattr(_PILImage, "Resampling", _PILImage).LANCZOS
            out_img = raw_img if (tw == raw_w and th == raw_h) else raw_img.resize((tw, th), resample)
            out_img.save(str(disp_path), format="PNG", compress_level=1)
            if out_img is not raw_img:
                out_img.close()

        with Image.open(str(disp_path)) as chk:
            final_w, final_h = int(chk.size[0]), int(chk.size[1])
        scale = final_w / float(raw_w) if raw_w > 0 else 1.0
        downsampled = final_w < raw_w
        try:
            disp_bytes = int(disp_path.stat().st_size)
        except OSError:
            disp_bytes = 0

        new_image = {"path": _posix(disp_path), "width": final_w, "height": final_h, "bytes": disp_bytes}
        scale_out = round(scale, 4)
        new_controls, new_marks = _retag_controls_scale(
            full_controls, full_marks, cap, scale, final_w, final_h)

        out["image"] = new_image
        out["scale"] = scale_out
        out["downsampled"] = bool(downsampled)
        out["controls"] = new_controls
        out["marks"] = new_marks
        notes = [n for n in (out.get("notes") or []) if not str(n).startswith("图像已缩放到 ")]
        if downsampled:
            notes.append("图像已缩放到 %d×%d（scale=%s）" % (final_w, final_h, scale_out))
        out["notes"] = notes

        last["image"] = dict(new_image)
        last["scale"] = scale_out
        last["downsampled"] = bool(downsampled)
        last["controls"] = new_controls
        last["marks"] = new_marks
        return True
    finally:
        raw_img.close()


def _project_see_view(ctx: Ctx, canon_payload: dict, req_args: dict) -> dict:
    out = dict(canon_payload or {})
    out.pop("all_texts", None)
    cap = dict(out.get("capture") or {})
    raw_req = req_args.get("max_width")
    if raw_req is None:
        req_w = CANONICAL_VIEW_WIDTH
    else:
        try:
            req_w = int(raw_req)
        except (TypeError, ValueError):
            req_w = CANONICAL_VIEW_WIDTH

    cur_w = int((out.get("image") or {}).get("width") or 0)
    cap_w = int(cap.get("w") or 0)
    if cap_w > 0:
        expected_w = cap_w if req_w <= 0 else min(cap_w, req_w)
    else:
        expected_w = req_w if req_w > 0 else cur_w
    need_width = expected_w > 0 and cur_w != expected_w
    if need_width and cur_w > 0:
        try:
            _rerender_display_at_width(ctx, out, req_w, cap)
        except Exception as exc:
            print("[cu-lens][server] 视图宽度重画失败（沿用分析原图）: %s" % exc, file=sys.stderr)

    controls_all = list(out.get("controls") or [])
    texts_all = list(out.get("texts") or [])
    if req_args.get("max_controls") is not None:
        try:
            mc = max(0, int(req_args["max_controls"]))
            out["controls"] = controls_all[:mc]
        except (TypeError, ValueError):
            out["controls"] = controls_all
    else:
        out["controls"] = controls_all
    if req_args.get("max_texts") is not None:
        try:
            mt = max(0, int(req_args["max_texts"]))
            out["texts"] = texts_all[:mt]
        except (TypeError, ValueError):
            out["texts"] = texts_all
    else:
        out["texts"] = texts_all
    return out


def op_see_smart(ctx: Ctx, args: dict) -> dict:
    """see 与 act post 的统一入口：固定分析档位走热缓存，按本次请求投影视图。"""
    args = args if isinstance(args, dict) else {}
    # 视觉锚点依赖调用时上下文模板且要求必现，保持原冷路径逐字行为（不进热缓存）。
    if isinstance(args.get("anchors"), list) and len(args["anchors"]) > 0:
        return op_see(ctx, args)

    canon_args = _canon_see_args(args)
    try:
        req_settle_ms = max(0, min(10000, int(args.get("settle_ms") or 0)))
    except (TypeError, ValueError):
        req_settle_ms = 0
    cold_args = dict(canon_args, settle_ms=req_settle_ms)
    hot = getattr(ctx, "hot", None)
    canon_payload = None
    if hot is not None and getattr(hot, "enabled", False):
        capture_out = {}

        def _cold_see(_frame=None):
            return op_see(ctx, cold_args, _capture_out=capture_out)

        canon_payload = hot.try_see(canon_args, _cold_see, on_hit=_hot_on_hit(ctx))
        if isinstance(canon_payload, dict) and not canon_payload.get("cached"):
            last = getattr(ctx, "last_shot", None) or {}
            all_texts = last.get("all_texts")
            if isinstance(all_texts, list):
                canon_payload = dict(canon_payload)
                canon_payload["all_texts"] = list(all_texts)
            try:
                shot = canon_payload.get("shot")
                raw_image = capture_out.get("raw_image")
                grab = capture_out.get("grab")
                display_path = (canon_payload.get("image") or {}).get("path")
                raw_path = None
                if shot is not None:
                    meta = (getattr(ctx, "shots_meta", None) or {}).get(shot)
                    if isinstance(meta, dict):
                        raw_path = meta.get("raw_path")
                if raw_image is not None and grab is not None and raw_path and display_path:
                    hot.adopt_cold(canon_args, raw_image, grab, canon_payload, raw_path, display_path)
            except Exception:
                pass
    else:
        canon_payload = op_see(ctx, cold_args)
    return _project_see_view(ctx, canon_payload, args)


# ---------------------------------------------------------------------------
# 延迟 import 的模块：act / wait / probe / memory / vis
# ---------------------------------------------------------------------------


def _op_lazy(ctx: Ctx, op: str, args: dict) -> dict:
    module_name = LAZY_MODULES[op]
    try:
        module = importlib.import_module(module_name)
    except Exception as exc:
        raise EngineError(
            "engine_error",
            "引擎模块 engine/%s.py 尚未就绪：%s" % (module_name, exc),
            {"module": module_name, "op": op},
        )
    runner = getattr(module, "run", None)
    if not callable(runner):
        raise EngineError(
            "engine_error",
            "engine/%s.py 缺少 run(ctx, args) 入口（op=%s 无法执行）" % (module_name, op),
            {"module": module_name, "op": op},
        )
    result = runner(ctx, args)
    if not isinstance(result, dict):
        raise EngineError(
            "engine_error",
            "engine/%s.py 的 run() 返回了非对象：%r" % (module_name, type(result).__name__),
            {"module": module_name, "op": op},
        )
    return result


# ---------------------------------------------------------------------------
# dispatch
# ---------------------------------------------------------------------------


def _apply_request_session(ctx: Ctx, args: dict):
    """N-04：把本次请求的 ``args.session`` 应用到 ctx/audit（仅本次请求）。

    以前 ``ctx.session`` 恒为 argv 值，导致 see/act/wait/probe/memory/vis 的审计
    全部记成 ``default``。这里只在显式给出非空会话时临时切换，请求结束由
    ``_restore_request_session`` 还原，保持「缺省 = 引擎会话」的既有语义。

    返回 (prev_ctx_session, prev_audit_session)；未提供 session 时返回 None。
    """
    if not isinstance(args, dict):
        return None
    raw = args.get("session")
    if not isinstance(raw, str):
        return None
    session = raw.strip()
    if not session:
        return None
    audit = getattr(ctx, "audit", None)
    prev = (getattr(ctx, "session", None), getattr(audit, "session", None))
    ctx.session = session
    if audit is not None and hasattr(audit, "session"):
        audit.session = session
    return prev


def _restore_request_session(ctx: Ctx, prev) -> None:
    if not prev:
        return
    prev_ctx, prev_audit = prev
    if prev_ctx is not None:
        ctx.session = prev_ctx
    audit = getattr(ctx, "audit", None)
    if audit is not None and hasattr(audit, "session"):
        audit.session = prev_audit


# ---------------------------------------------------------------------------
# 热缓存接入（hotcache.py）：后台预计算 + 命中复用
# ---------------------------------------------------------------------------

def _hot_grab(args: dict):
    target = str(args.get("target") or "foreground").strip().lower()
    window = args.get("window")
    region = args.get("region")
    include_chrome = bool(args.get("include_chrome", False))
    return capture.grab(target, window, region, include_chrome)


def _hot_ocr_client(ctx: Ctx):
    ocr = getattr(ctx, "hot_ocr", None)
    if ocr is None:
        ocr = ocr_client.OcrClient(ENGINE_DIR / "ocr_serve.ps1")
        ctx.hot_ocr = ocr
    try:
        ocr.start()
    except Exception:
        pass
    return ocr


def _hot_analyze_frame(ctx: Ctx, frame, args: dict, workdir) -> dict:
    """后台分析一帧（复用 _analyze_capture，与冷路径输出语义完全一致）。"""
    raw_image = frame.image
    if raw_image is None:
        raise RuntimeError("frame 没有图像")
    if raw_image.mode != "RGB":
        raw_image = raw_image.convert("RGB")
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    raw_path = workdir / "raw.png"
    display_path = workdir / "display.png"
    params = _parse_see_params(ctx, args)
    payload = _analyze_capture(
        ctx, raw_image,
        {"capture": frame.screen_rect or {}, "screen": frame.screen or {},
         "window": getattr(frame, "window", None)},
        params,
        raw_path=raw_path, display_path=display_path,
        ocr_client=_hot_ocr_client(ctx),
        tmp_dir=workdir,
        shot=0, anchors=None, capture_ms=0, anchors_ms=0, total_ms=0,
        notes=list(getattr(frame, "notes", None) or []),
    )
    payload["all_texts"] = payload.pop("_all_texts", None) or list(payload.get("texts") or [])
    return {"payload": payload, "raw_path": str(raw_path), "display_path": str(display_path)}


def _hot_on_hit(ctx: Ctx):
    """热缓存命中后的回调：更新 last_shot/shots_meta/审计（与 op_see 收尾一致）。"""

    def on_hit(payload: dict, record: dict) -> None:
        now = time.time()
        session = record.get("session") or getattr(ctx, "session", "default") or "default"
        shot = payload.get("shot")
        image_payload = dict(payload.get("image") or {})
        raw_path = record.get("raw_path") or ""
        raw_size = record.get("raw_size") or {}
        target = payload.get("target") or record.get("target") or "foreground"
        window = payload.get("window")
        texts = payload.get("texts") or []
        all_texts = payload.get("all_texts")
        if not isinstance(all_texts, list) or not all_texts:
            all_texts = list(texts)
        else:
            all_texts = list(all_texts)
        controls = payload.get("controls") or []
        marks = payload.get("marks") or []
        ocr_payload = payload.get("ocr") or {}
        notes = list(payload.get("notes") or [])
        timings = dict(payload.get("timings") or {})
        scale_out = payload.get("scale")
        downsampled = bool(payload.get("downsampled"))

        ctx.last_shot = {
            "shot": shot,
            "ts": now,
            "time": now,
            "captured_at": now,
            "session": session,
            "target": target,
            "capture": dict(payload.get("capture") or {}),
            "scale": scale_out,
            "downsampled": downsampled,
            "screen": {
                "width": (payload.get("screen") or {}).get("width", 0),
                "height": (payload.get("screen") or {}).get("height", 0),
            },
            "window": window,
            "raw_path": str(raw_path),
            "raw_size": {
                "width": int(raw_size.get("width") or 0),
                "height": int(raw_size.get("height") or 0),
            },
            "image": dict(image_payload),
            "texts": texts,
            "all_texts": all_texts,
            "texts_truncated": len(all_texts) > len(texts),
            "controls": controls,
            "marks": marks,
            "ocr": {
                "ok": ocr_payload.get("ok"),
                "engine_lang": ocr_payload.get("engine_lang"),
                "lines": int(ocr_payload.get("lines") or 0),
            },
            "notes": notes,
            "cached": True,
        }
        try:
            ctx.shots_meta[shot] = {
                "capture": dict(payload.get("capture") or {}),
                "target": target,
                "window": window,
                "raw_path": str(raw_path),
                "session": session,
                "ts": now,
            }
            _trim_shots_meta(ctx)
        except Exception:
            pass
        if not timings.get("cache_reuse_shot"):
            try:
                if int(shot or 0) % 32 == 0:
                    paths.cleanup_shots(ctx.home)
            except Exception:
                pass
        try:
            ctx.audit.append({
                "op": "see",
                "session": session,
                "shot": shot,
                "target": target,
                "window": {
                    "hwnd": (window or {}).get("hwnd"),
                    "title": (window or {}).get("title"),
                    "process": (window or {}).get("process"),
                } if isinstance(window, dict) else None,
                "capture": payload.get("capture"),
                "image": {
                    "path": image_payload.get("path"),
                    "width": image_payload.get("width"),
                    "height": image_payload.get("height"),
                },
                "scale": scale_out,
                "downsampled": downsampled,
                "ocr": {"ok": ocr_payload.get("ok"), "lines": int(ocr_payload.get("lines") or 0)},
                "controls": len(controls),
                "marks": len(marks),
                "anchors": 0,
                "timings": timings,
                "notes": notes[:20],
                "cached": True,
            })
        except Exception:
            pass

    return on_hit


def _hot_frames_equal(a, b) -> bool:
    """watcher 帧比较：逐像素精确；额外容忍「细线状极小变化」（文本输入光标闪烁）。

    只忽略宽或高 ≤4px、面积 ≤400px、变化像素 ≤96 且主要差异在 bbox 内的细线变化；
    任何稍大的变化（单个汉字、复选框、图标、布局位移）都按帧变化处理，不会返回旧分析。
    """
    try:
        if a is None or b is None:
            return False
        if a.size != b.size:
            return False
        if a.mode != "RGB":
            a = a.convert("RGB")
        if b.mode != "RGB":
            b = b.convert("RGB")
        diff = ImageChops.difference(a, b)
        bbox = diff.getbbox()
        if bbox is None:
            return True
        bw = bbox[2] - bbox[0]
        bh = bbox[3] - bbox[1]
        if (bw <= 4 or bh <= 4) and bw * bh <= 400:
            try:
                import numpy as np
                crop = np.asarray(diff.crop(bbox))
                if crop.ndim == 3:
                    strong = int(np.count_nonzero(crop.max(axis=2) > 24))
                else:
                    strong = int(np.count_nonzero(crop > 24))
                return strong <= 96
            except Exception:
                return False
        return False
    except Exception:
        return False


def _build_hotcache(ctx: Ctx, logger=None):
    """读取配置/环境变量，构造并启动热缓存；任何失败都只降级（返回 None）。"""
    try:
        import hotcache as hot_mod
    except Exception as exc:
        if logger is not None:
            logger.warn("热缓存模块不可用（继续冷路径）：%s" % exc)
        return None
    cfg_raw = ctx.config.get("hotCache") if isinstance(ctx.config, dict) else None
    hcfg = {
        "enabled": True,
        "refresh_ms": 100,
        "min_refresh_ms": 30,
        "active_ttl_ms": 60000,
        "fresh_max_age_ms": 300,
        "entry_max_age_ms": 300000,
        "wait_inflight_ms": 80,
        "main_quiet_ms": 20,
        "backoff_ms": 400,
        "analyze_retry_ms": 25,
        "validation": "watcher",
        "file_mode": "link",
        "keep_ref_image": True,
        # 命中时画面逐像素一致 → 复用上次物化的 shot 编号/文件，免去每次 2 个新建
        # 文件/硬链接（本机实测 8–16ms）。协议只要求路径为 shots/shot-<shot>.png。
        "reuse_shot": True,
    }
    if cfg_raw is False:
        hcfg["enabled"] = False
    elif isinstance(cfg_raw, dict):
        hcfg.update({k: v for k, v in cfg_raw.items() if v is not None})
    ctx.config = dict(ctx.config or {})
    ctx.config["hotCache"] = hcfg
    try:
        hot = hot_mod.HotCache.from_ctx(
            ctx,
            grab_fn=_hot_grab,
            analyze_fn=lambda frame, args, workdir: _hot_analyze_frame(ctx, frame, args, workdir),
            frame_equal_fn=_hot_frames_equal,
        )
    except Exception as exc:
        if logger is not None:
            logger.warn("热缓存初始化失败（继续冷路径）：%s" % exc)
        return None
    return hot


def handle_request(ctx: Ctx, request) -> dict:
    """处理一个已解析的请求对象，返回响应对象（不抛异常）。"""
    request_id = request.get("id") if isinstance(request, dict) else None
    live_held = False
    try:
        if not isinstance(request, dict):
            raise EngineError("bad_args", "请求必须是 JSON 对象")
        op = request.get("op")
        if not isinstance(op, str) or not op.strip():
            raise EngineError("bad_args", "请求缺少 op")
        op = op.strip().lower()
        args = _as_args(request.get("args"))

        started = time.perf_counter()
        live = getattr(ctx, "live", None)
        if live is not None:
            try:
                if callable(getattr(live, "touch", None)):
                    live.touch()
                # 请求执行期间保持抓帧（长 wait / 长文本输入不会因 idle 中途停掉活帧）
                if callable(getattr(live, "hold", None)):
                    live.hold()
                    live_held = True
            except Exception:
                pass
        session_token = _apply_request_session(ctx, args)
        hot = getattr(ctx, "hot", None)
        # 非 see 的 op 执行期间暂停热缓存后台抓帧/分析（避免与 act/wait/probe 抢 CPU/OCR）；
        # act/wait 结束后立即失效旧条目并唤醒后台按新画面预热。
        main_guarded = (op != "see" and hot is not None
                        and callable(getattr(hot, "begin_main", None))
                        and callable(getattr(hot, "end_main", None)))
        if main_guarded:
            try:
                hot.begin_main()
            except Exception:
                main_guarded = False
        try:
            try:
                if op == "hello":
                    payload = op_hello(ctx)
                elif op == "control":
                    payload = op_control(ctx, args)
                elif op == "see":
                    payload = op_see_smart(ctx, args)
                elif op == "shutdown":
                    payload = {"ok": True}
                elif op in LAZY_MODULES:
                    overlay = getattr(ctx, "overlay", None)
                    overlay_active = False
                    if op == "act" and overlay is not None and callable(getattr(overlay, "set_active", None)):
                        try:
                            overlay.set_active(True)
                            overlay_active = True
                        except Exception:
                            overlay_active = False
                    try:
                        payload = _op_lazy(ctx, op, args)
                    finally:
                        if overlay_active:
                            try:
                                overlay.set_active(False)
                            except Exception:
                                pass
                else:
                    raise EngineError("unsupported", "未知 op: %r" % op, {"op": op})
            finally:
                _restore_request_session(ctx, session_token)
                if op in ("act", "wait") and hot is not None:
                    try:
                        hot.notify_action(op)
                    except Exception:
                        pass
        finally:
            if main_guarded:
                try:
                    hot.end_main()
                except Exception:
                    pass

        payload = dict(payload) if isinstance(payload, dict) else {}
        # 协议信封的 id 是请求 id；memory.remember 的 payload 也有一个记忆 id（m_...），
        # 两者同名。这里把记忆 id 转存为 memory_id（协议允许多字段），Node 侧
        # normalizeMemoryResponse 优先识别它，避免 remember → forget 断链。
        payload_id = payload.pop("id", None)
        if isinstance(payload_id, str) and payload_id.startswith("m_"):
            payload.setdefault("memory_id", payload_id)
        timings = payload.get("timings")
        if isinstance(timings, dict):
            timings = dict(timings)
        else:
            timings = {}
        timings.setdefault("total_ms", _ms_since(started))
        payload["timings"] = timings

        # 顶层 ok 的语义按 op 区分：
        #   * act：批次已执行，单项失败在 results[].ok，Node 契约要求顶层仍为 true；
        #   * 其它 op：沿用 payload 的 ok（wait 超时按 §A.4 必须是 ok:false）。
        response = {"id": request_id}
        response.update(payload)
        if op == "act":
            # 默认顶层 ok=true（单项失败在 results[]）；用户接管/暂停时如实 ok:false。
            err = payload.get("error") if isinstance(payload.get("error"), dict) else None
            if (payload.get("took_over") or payload.get("paused")
                    or payload.get("cancelled")
                    or (err and err.get("code") in ("user_paused", "cancelled"))):
                response["ok"] = False
            else:
                response["ok"] = True
        else:
            response["ok"] = bool(payload.get("ok", True))
        return response
    except EngineError as exc:
        return _error_response(request_id, exc.code, exc.message, exc.detail)
    except Exception as exc:
        return _error_from_exception(request_id, exc)
    finally:
        if live_held:
            try:
                ctx.live.release()
            except Exception:
                pass


def dispatch(ctx: Ctx, request) -> dict:
    """``handle_request`` 的别名（测试/Node 里都可能这么叫）。"""
    return handle_request(ctx, request)


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------


def _parse_args(argv=None):
    parser = argparse.ArgumentParser(prog="cu-lens-engine", add_help=True)
    parser.add_argument("--home", default=None, help="引擎 home（默认 $CU_LENS_HOME 或 $DSH_HOME/storages/cu-lens）")
    parser.add_argument("--session", default=None,
                        help="会话 id（缺省 CU_LENS_SESSION 或 default；日志/临时目录隔离）")
    parser.add_argument("--plugin-root", default=None, help="插件根目录（可选）")
    parser.add_argument("--config", default=None, help="JSON 配置（字符串或文件路径，可选）")
    return parser.parse_args(argv)


def _load_config(raw) -> dict:
    if not raw:
        return {}
    text = str(raw).strip()
    if not text:
        return {}
    try:
        if text.startswith("{"):
            data = json.loads(text)
        else:
            with open(text, "r", encoding="utf-8-sig") as fh:
                data = json.load(fh)
    except Exception as exc:
        print("[cu-lens][server] 解析 --config 失败: %s" % exc, file=sys.stderr)
        return {}
    return data if isinstance(data, dict) else {}


def main(argv=None) -> int:
    ns = _parse_args(argv)
    config = _load_config(ns.config)
    home = paths.resolve_home(ns.home)
    paths.ensure_dirs(home)
    session = str(ns.session or "").strip() \
        or os.environ.get("CU_LENS_SESSION", "").strip() or "default"
    paths.session_dir(home, session)
    win32.dpi_aware()

    ctx = Ctx(home, session, ns.plugin_root, config)
    ctx.see_fn = lambda see_args: op_see_smart(ctx, see_args)

    # 类 Skydive（v1.10.0）：活帧缓冲 / 接管检测 / 屏上叠加层。任何一项失败都不影响既有功能。
    try:
        live_mod = importlib.import_module("liveframe")
        ctx.live = live_mod.from_ctx(ctx)
        if ctx.live.enabled:
            ctx.live.start()
    except Exception as exc:
        ctx.live = None
        ctx.notes.append("活帧缓冲启动失败：%s" % exc)
    try:
        tk_mod = importlib.import_module("takeover")
        takeover_env = (os.environ.get("CU_LENS_TAKEOVER") or "").strip().lower()
        takeover_on = takeover_env not in ("", "0", "false", "off", "no", "disabled")
        ctx.takeover = tk_mod.TakeoverController(ctx, enabled=takeover_on)
        if ctx.takeover.enabled:
            ctx.takeover.start()
    except Exception as exc:
        ctx.takeover = None
        ctx.notes.append("用户接管检测启动失败：%s" % exc)
    try:
        overlay_mod = importlib.import_module("overlay")
        ctx.overlay = overlay_mod.controller_from_ctx(ctx)
        ctx.overlay.start()
    except Exception as exc:
        ctx.overlay = None
        ctx.notes.append("屏上叠加层启动失败：%s" % exc)

    def _emit_event(obj):
        line = jdump(obj) + "\n"
        with _OUT_LOCK:
            try:
                sys.stdout.write(line)
                sys.stdout.flush()
            except Exception:
                pass

    ctx.emit_event = _emit_event

    try:
        hot = _build_hotcache(ctx)
        if hot is not None and getattr(hot, "enabled", False):
            hot.start()
            ctx.hot = hot
    except Exception as exc:
        print("[cu-lens][server] 热缓存启动失败（继续冷路径）：%s" % exc, file=sys.stderr)
    ctx.audit.append(
        {
            "event": "engine_start",
            "home": str(home),
            "pid": os.getpid(),
            "python": platform.python_version(),
            "argv": sys.argv[1:],
        }
    )

    stdout = sys.stdout
    stdin = sys.stdin
    try:
        stdout.reconfigure(encoding="utf-8", newline="\n")
    except Exception:
        pass
    try:
        stdin.reconfigure(encoding="utf-8")
    except Exception:
        pass

    try:
        for line in stdin:
            line = line.strip()
            if not line:
                continue
            request = None
            try:
                request = json.loads(line)
            except ValueError as exc:
                response = _error_response(None, "bad_args", "请求不是合法 JSON: %s" % exc, {})
            else:
                response = handle_request(ctx, request)
            try:
                with _OUT_LOCK:
                    stdout.write(jdump(response) + "\n")
                    stdout.flush()
            except (BrokenPipeError, OSError):
                break
            if isinstance(request, dict) and str(request.get("op", "")).strip().lower() == "shutdown":
                break
    except KeyboardInterrupt:  # pragma: no cover
        pass
    finally:
        ctx.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
