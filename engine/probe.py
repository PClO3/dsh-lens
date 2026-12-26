"""dsh-lens · 只读探针（PROTOCOL §A.5 / §B）。

``run(ctx, args)`` 实现 ``probe`` op 的全部 kind：

    windows | processes | screen | pixel | pixel_region | ocr | find |
    controls | image | file | dir | clipboard | status

``image`` 是视觉模板定位：按 ``shot`` 的原图裁模板，重新截当前帧后多尺度搜索（不落盘）。

红线
----
- ``ocr`` / ``find`` / ``controls`` **不落盘、不回图**：内部临时 PNG 用完即删。
- ``clipboard`` 只读，绝不改写剪贴板；空剪贴板返回空串而不是报错。
- 所有坐标：屏幕物理像素（OCR/CV 结果按截图的 ``screen_rect`` 平移）。
- 依赖模块（win32 / capture / ocr_client / cv / find）按 PROTOCOL 签名延迟 import；
  测试通过 ``probe._overrides["capture"] = 假模块`` 注入，不碰真实桌面。
"""

from __future__ import annotations

import ctypes
import json
import os
import platform as _platform_mod
import sys
import tempfile
import time
from pathlib import Path

_START = time.monotonic()
_MAX_TAIL_BYTES = 8192
_MAX_DIR_ENTRIES = 1000
_MAX_OCR_LINES = 500

# 测试注入点：name -> 冒充模块。只在测试里写，生产为空。
_overrides = {}


class ProbeError(Exception):
    """带协议错误码的探针错误（server 最好把它映射为 ``error.code``）。"""

    def __init__(self, code, message, detail=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail or {}

    def to_dict(self):
        return {"code": self.code, "message": self.message, "detail": self.detail}


# ---------------------------------------------------------------- 基础设施

def _dep(name):
    """按名字取依赖模块（允许测试注入）。"""
    if name in _overrides:
        return _overrides[name]
    import importlib

    return importlib.import_module(name)


def _try_dep(name):
    try:
        return _dep(name)
    except Exception:
        return None


def _attr(obj, name, default=None):
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _home(ctx):
    home = getattr(ctx, "home", None)
    if home is None:
        raise ProbeError("engine_error", "引擎缺少 home，无法执行文件类探针")
    return Path(home)


def _tmp_dir(ctx):
    d = _home(ctx) / "tmp"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _screen_info():
    win32 = _try_dep("win32")
    if win32 is None:
        return None
    try:
        return win32.screen_info()
    except Exception:
        return None


def _rect_of(rect, default=None):
    """把 dict / 对象矩形统一成 {x,y,w,h}。"""
    default = default or {"x": 0, "y": 0, "w": 0, "h": 0}
    if rect is None:
        return dict(default)
    if isinstance(rect, dict):
        src = rect
    else:
        src = {k: getattr(rect, k, None) for k in ("x", "y", "w", "h", "left", "top", "right", "bottom")}
    if src.get("w") is not None and src.get("h") is not None and src.get("x") is not None:
        try:
            return {"x": int(src["x"]), "y": int(src["y"]), "w": int(src["w"]), "h": int(src["h"])}
        except (TypeError, ValueError):
            pass
    try:
        left, top = int(src["left"]), int(src["top"])
        right, bottom = int(src["right"]), int(src["bottom"])
        return {"x": left, "y": top, "w": max(0, right - left), "h": max(0, bottom - top)}
    except (KeyError, TypeError, ValueError):
        return dict(default)


def _region_arg(value, required=False, name="region"):
    if value is None:
        if required:
            raise ValueError("缺少 %s {x,y,w,h}" % name)
        return None
    if not isinstance(value, dict):
        raise ValueError("%s 必须是 {x,y,w,h}" % name)
    try:
        rect = {
            "x": int(value.get("x", 0)),
            "y": int(value.get("y", 0)),
            "w": int(value.get("w", 0)),
            "h": int(value.get("h", 0)),
        }
    except (TypeError, ValueError) as exc:
        raise ValueError("%s 的 x/y/w/h 必须是整数" % name) from exc
    if rect["w"] <= 0 or rect["h"] <= 0:
        raise ValueError("%s 的 w/h 必须 > 0" % name)
    return rect


def _num_arg(args, key, default, lo, hi):
    value = args.get(key, default)
    if value is None:
        value = default
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("%s 必须是数字（收到 %r）" % (key, value))
    value = float(value)
    if not (lo <= value <= hi):
        raise ValueError("%s 超出范围 %s..%s（收到 %s）" % (key, lo, hi, value))
    return value


def _scales_arg(args, default=(0.9, 1.0, 1.1)):
    raw = args.get("scales", default)
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        raw = [raw]
    if not isinstance(raw, (list, tuple)) or not raw:
        raise ValueError("scales 必须是非空数值数组（最多 5 档）")
    if len(raw) > 5:
        raise ValueError("scales 最多 5 档（收到 %d 档）" % len(raw))
    out = []
    for item in raw:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise ValueError("scales 里必须都是数字（收到 %r）" % (item,))
        value = float(item)
        if not (0.5 <= value <= 2.0):
            raise ValueError("scales 每档必须在 0.5..2.0（收到 %s）" % value)
        out.append(value)
    return out


def _grab(ctx, args, region=None):
    """调 capture.grab；返回 (image, capture_rect, window, screen)。"""
    capture = _dep("capture")
    if not hasattr(capture, "grab"):
        raise ProbeError("engine_error", "capture 模块缺少 grab()")
    target = args.get("target") or "foreground"
    window = args.get("window")
    include_chrome = bool(args.get("include_chrome", False))
    try:
        grab = capture.grab(target, window, region, include_chrome, _screen_info())
    except ProbeError:
        raise
    except Exception as exc:
        code = getattr(exc, "code", None) or "engine_error"
        raise ProbeError(code, "截图失败: %s" % exc, {"target": target}) from exc
    image = _attr(grab, "image")
    if image is None:
        raise ProbeError("engine_error", "截图失败：capture.grab 未返回 image")
    return (
        image,
        _rect_of(_attr(grab, "screen_rect")),
        _attr(grab, "window"),
        _attr(grab, "screen"),
    )


def _save_temp_png(ctx, image):
    """把截图写到 home/tmp 下的临时 PNG，返回路径；调用方负责 finally 删除。"""
    d = _tmp_dir(ctx)
    fd, name = tempfile.mkstemp(prefix="probe-", suffix=".png", dir=str(d))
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
    if path is None:
        return
    try:
        Path(path).unlink()
    except OSError:
        pass


def _ocr_recognize(ctx, png_path, lang=None):
    """调 ctx.ocr，返回 (lines, meta)。失败抛 ProbeError(ocr_unavailable)。"""
    client = getattr(ctx, "ocr", None)
    if client is None or not hasattr(client, "recognize"):
        raise ProbeError("ocr_unavailable", "OCR 客户端不可用")
    try:
        if lang:
            try:
                res = client.recognize(str(png_path), lang=lang)
            except TypeError:
                res = client.recognize(str(png_path))
        else:
            res = client.recognize(str(png_path))
    except ProbeError:
        raise
    except Exception as exc:
        raise ProbeError("ocr_unavailable", "OCR 识别失败: %s" % exc) from exc
    if isinstance(res, dict):
        if res.get("ok") is False:
            raise ProbeError("ocr_unavailable", res.get("error") or res.get("message") or "OCR 不可用")
        lines = res.get("lines") or []
        meta = {
            "engine_lang": res.get("engine_lang"),
            "ms": res.get("ms"),
            "ok": True,
        }
    elif isinstance(res, (list, tuple)):
        lines, meta = list(res), {"engine_lang": None, "ms": None, "ok": True}
    else:
        raise ProbeError("ocr_unavailable", "OCR 返回格式不认识: %s" % type(res).__name__)
    return _normalize_lines(lines), meta


def _normalize_lines(lines):
    out = []
    for idx, line in enumerate(lines or [], start=1):
        if isinstance(line, dict):
            item = dict(line)
        else:
            item = {"text": str(line)}
        item.setdefault("text", "")
        item["i"] = idx
        for key in ("x", "y", "w", "h"):
            try:
                item[key] = int(item.get(key, 0))
            except (TypeError, ValueError):
                item[key] = 0
        words = item.get("words")
        if isinstance(words, list):
            clean_words = []
            for word in words:
                if not isinstance(word, dict):
                    continue
                w = dict(word)
                w.setdefault("text", "")
                for key in ("x", "y", "w", "h"):
                    try:
                        w[key] = int(w.get(key, 0))
                    except (TypeError, ValueError):
                        w[key] = 0
                clean_words.append(w)
            item["words"] = clean_words
        else:
            item.pop("words", None)
        if len(out) >= _MAX_OCR_LINES:
            break
        out.append(item)
    return out


def _shift_lines(lines, dx, dy):
    if not dx and not dy:
        return lines
    shifted = []
    for line in lines:
        item = dict(line)
        item["x"] = int(item.get("x", 0)) + dx
        item["y"] = int(item.get("y", 0)) + dy
        words = item.get("words")
        if isinstance(words, list):
            item["words"] = [
                dict(w, x=int(w.get("x", 0)) + dx, y=int(w.get("y", 0)) + dy) for w in words
            ]
        shifted.append(item)
    return shifted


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


def _capture_lines(ctx, args):
    """截图 + OCR（共享 recognize_image：原尺寸 BMP 直送、失败换 PNG，max_dimension 原生处理），返回屏幕坐标行。"""
    image, rect, window, _screen = _grab(ctx, args, _region_arg(args.get("region")))
    client = getattr(ctx, "ocr", None)
    if client is None or not hasattr(client, "recognize"):
        raise ProbeError("ocr_unavailable", "OCR 客户端不可用")
    lang = _ocr_lang(ctx, args)
    ocr_mod = _dep("ocr_client")
    try:
        res = ocr_mod.recognize_image(client, image, lang=lang,
                                      tmp_dir=str(_tmp_dir(ctx)), prefix="probe-")
    except Exception as exc:
        raise ProbeError("ocr_unavailable", "OCR 识别失败: %s" % exc) from exc
    if isinstance(res, (list, tuple)):
        lines, meta = list(res), {"engine_lang": None, "ms": None, "ok": True}
    elif isinstance(res, dict):
        if res.get("ok") is False:
            raise ProbeError("ocr_unavailable", res.get("error") or res.get("message") or "OCR 不可用")
        lines = res.get("lines") or []
        meta = {"engine_lang": res.get("engine_lang"), "ms": res.get("ms"), "ok": True}
    else:
        raise ProbeError("ocr_unavailable", "OCR 返回格式不认识: %s" % type(res).__name__)
    shifted = _shift_lines(_normalize_lines(lines), rect.get("x", 0), rect.get("y", 0))
    return shifted, meta, rect, window


def _color_hex(rgb):
    return "#%02x%02x%02x" % tuple(int(max(0, min(255, c))) for c in rgb[:3])


def _hex_to_rgb(value):
    if not isinstance(value, str):
        raise ValueError("color 必须是 #rrggbb")
    text = value.strip().lstrip("#")
    if len(text) == 3:
        text = "".join(ch * 2 for ch in text)
    if len(text) != 6:
        raise ValueError("color 必须是 #rrggbb，收到 %r" % (value,))
    try:
        return tuple(int(text[i:i + 2], 16) for i in (0, 2, 4))
    except ValueError as exc:
        raise ValueError("color 必须是 #rrggbb，收到 %r" % (value,)) from exc


def _image_arg(args):
    """支持 args.image = PIL.Image / 路径，供测试和工具离线读图用。"""
    image = args.get("image")
    if image is None:
        return None
    if hasattr(image, "size") and hasattr(image, "crop"):
        return image
    from PIL import Image

    try:
        with Image.open(str(image)) as im:
            return im.convert("RGB")
    except Exception as exc:
        raise ValueError("image 读取失败: %s" % exc) from exc


def _avg_rgb(image):
    try:
        import numpy as np

        arr = np.asarray(image.convert("RGB"), dtype=np.float64)
        mean = arr.reshape(-1, 3).mean(axis=0)
        return tuple(int(round(v)) for v in mean)
    except Exception:
        from PIL import ImageStat

        stat = ImageStat.Stat(image.convert("RGB"))
        return tuple(int(round(v)) for v in stat.mean[:3])


def _top_colors(image, limit=8, max_pixels=200000):
    """返回 (colors, samples)。colors: [{color,ratio}] 按占比降序。"""
    from collections import Counter

    rgb = image.convert("RGB")
    total = rgb.width * rgb.height
    if total <= 0:
        return [], 0
    sampled = rgb
    if total > max_pixels:
        ratio = (max_pixels / float(total)) ** 0.5
        sampled = rgb.resize((max(1, int(rgb.width * ratio)), max(1, int(rgb.height * ratio))))
    try:
        import numpy as np

        arr = np.asarray(sampled, dtype=np.uint8).reshape(-1, 3)
        colors, counts = np.unique(arr, axis=0, return_counts=True)
        order = counts.argsort()[::-1][:limit]
        n = int(arr.shape[0])
        return [
            {"color": _color_hex(tuple(int(c) for c in colors[i])),
             "ratio": round(float(counts[i]) / n, 4)}
            for i in order
        ], n
    except Exception:
        counter = Counter(sampled.getdata())
        n = sum(counter.values())
        return [
            {"color": _color_hex(rgb_value), "ratio": round(count / float(n), 4)}
            for rgb_value, count in counter.most_common(limit)
        ], n


def _image_pixel(image, x, y):
    width, height = image.size
    if not (0 <= x < width and 0 <= y < height):
        raise ValueError("坐标 (%d,%d) 超出图片范围 %dx%d" % (x, y, width, height))
    try:
        return tuple(int(v) for v in image.convert("RGB").getpixel((x, y))[:3])
    except Exception as exc:
        raise ValueError("读取像素失败: %s" % exc) from exc


def _capture_region_image(ctx, args, region):
    """取 region 对应图像：args.image 时裁剪本地图，否则走 capture.grab。"""
    image_arg = _image_arg(args)
    if image_arg is not None:
        width, height = image_arg.size
        if region["x"] < 0 or region["y"] < 0 or region["x"] + region["w"] > width or region["y"] + region["h"] > height:
            raise ValueError("region 超出图片范围 %dx%d" % (width, height))
        return image_arg.crop(
            (region["x"], region["y"], region["x"] + region["w"], region["y"] + region["h"])
        )
    image, rect, _window, _screen = _grab(ctx, args, region)
    return image


def _parse_int(args, key, required=True, default=None):
    if key not in args or args[key] is None:
        if required:
            raise ValueError("缺少参数 %s" % key)
        return default
    value = args[key]
    if isinstance(value, bool):
        raise ValueError("%s 必须是整数" % key)
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("%s 必须是整数" % key) from exc


# ---------------------------------------------------------------- kind 实现

def _probe_windows(ctx, args):
    win32 = _dep("win32")
    if not hasattr(win32, "list_windows"):
        raise ProbeError("engine_error", "win32 模块缺少 list_windows()")
    visible_only = bool(args.get("visible_only", True))
    try:
        raw = win32.list_windows(visible_only=visible_only)
    except TypeError:
        raw = win32.list_windows()
    title_filter = args.get("title_contains")
    wins = []
    for item in raw or []:
        win = {
            "hwnd": _attr(item, "hwnd"),
            "title": _attr(item, "title", "") or "",
            "class": _attr(item, "class") or _attr(item, "class_name") or "",
            "pid": _attr(item, "pid"),
            "process": _attr(item, "process") or _attr(item, "process_name"),
            "rect": _rect_of(_attr(item, "rect")),
            "visible": bool(_attr(item, "visible", True)),
            "minimized": bool(_attr(item, "minimized", False)),
            "foreground": bool(_attr(item, "foreground", False)),
        }
        client = _attr(item, "client")
        if client is not None:
            win["client"] = _rect_of(client)
        if title_filter and str(title_filter).lower() not in win["title"].lower():
            continue
        wins.append(win)
    return {"windows": wins, "count": len(wins)}


def _proc_image_name(pid):
    try:
        k32 = ctypes.windll.kernel32
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            return None
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = ctypes.c_ulong(1024)
            if k32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
                return buf.value or None
            return None
        finally:
            k32.CloseHandle(handle)
    except Exception:
        return None


def _list_processes_ctypes():
    from ctypes import wintypes

    TH32CS_SNAPPROCESS = 0x00000002

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    k32 = ctypes.windll.kernel32
    k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    k32.Process32FirstW.restype = wintypes.BOOL
    k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    k32.Process32NextW.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL

    snapshot = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    invalid = ctypes.c_void_p(-1).value
    if not snapshot or (isinstance(snapshot, int) and snapshot == invalid):
        raise ProbeError("engine_error", "CreateToolhelp32Snapshot 失败")
    procs = []
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        ok = k32.Process32FirstW(snapshot, ctypes.byref(entry))
        while ok:
            pid = int(entry.th32ProcessID)
            if pid:
                procs.append({"pid": pid, "name": entry.szExeFile or None, "path": None})
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            ok = k32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        k32.CloseHandle(snapshot)
    for proc in procs:
        proc["path"] = _proc_image_name(proc["pid"])
    return procs


def _probe_processes(ctx, args):
    win32 = _try_dep("win32")
    raw = None
    if win32 is not None and hasattr(win32, "list_processes"):
        try:
            raw = win32.list_processes()
        except Exception:
            raw = None
    if raw is None:
        if sys.platform != "win32":
            raise ProbeError("unsupported", "processes 探针仅在 Windows 上可用")
        try:
            raw = _list_processes_ctypes()
        except ProbeError:
            raise
        except Exception as exc:
            raise ProbeError("engine_error", "进程枚举失败: %s" % exc) from exc
    name_filter = args.get("name_contains")
    procs = []
    for item in raw or []:
        proc = {
            "pid": _attr(item, "pid"),
            "name": _attr(item, "name") or _attr(item, "process"),
            "path": _attr(item, "path"),
        }
        try:
            proc["pid"] = int(proc["pid"])
        except (TypeError, ValueError):
            continue
        if name_filter and str(name_filter).lower() not in str(proc.get("name") or "").lower():
            continue
        procs.append(proc)
    procs.sort(key=lambda p: p["pid"])
    return {"processes": procs, "count": len(procs)}


def _probe_screen(ctx, args):
    info = _screen_info()
    if info is None:
        raise ProbeError("unsupported", "win32.screen_info() 不可用")
    payload = dict(info) if isinstance(info, dict) else {"width": info[0], "height": info[1]}
    return payload


def _probe_pixel(ctx, args):
    x = _parse_int(args, "x")
    y = _parse_int(args, "y")
    region = _region_arg(args.get("region"))
    image = _image_arg(args)
    if region is not None:
        # region 是「搜索范围」而不是取色区域：只校验 (x,y) 落在 region 内，
        # 然后取该单点像素；整区平均用 kind=pixel_region。
        local_x, local_y = x - region["x"], y - region["y"]
        if not (0 <= local_x < region["w"] and 0 <= local_y < region["h"]):
            raise ValueError("坐标不在 region 内")
        if image is None:
            image = _capture_region_image(ctx, args, region)
        rgb = _image_pixel(image, local_x, local_y)
    else:
        if image is None:
            image, rect, _w, _s = _grab(
                ctx, dict(args, target="screen"), {"x": x, "y": y, "w": 1, "h": 1}
            )
            rgb = _image_pixel(image, 0, 0)
        else:
            rgb = _image_pixel(image, x, y)
    payload = {
        "x": x,
        "y": y,
        "color": _color_hex(rgb),
        "rgb": list(rgb),
    }
    if region is not None:
        payload["region"] = region
        payload["average"] = False
    return payload


def _probe_pixel_region(ctx, args):
    region = _region_arg(args.get("region"), required=True)
    image = _capture_region_image(ctx, args, region)
    avg = _avg_rgb(image)
    colors, samples = _top_colors(image)
    return {
        "region": region,
        "avg": _color_hex(avg),
        "rgb": list(avg),
        "colors": colors,
        "samples": samples,
    }


def _probe_ocr(ctx, args):
    lines, meta, rect, _window = _capture_lines(ctx, args)
    return {
        "lines": lines,
        "engine_lang": meta.get("engine_lang"),
        "ms": meta.get("ms"),
        "capture": rect,
    }


def _last_shot_age_ms(ctx):
    shot = getattr(ctx, "last_shot", None)
    if not isinstance(shot, dict):
        return None
    for key in ("ts", "t", "created_ms", "shot_ts", "captured_at"):
        value = shot.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        now_ms = time.time() * 1000.0
        if value > 1e14:            # ns
            return (now_ms * 1000.0 - value) / 1000.0
        if value > 1e11:            # ms epoch
            return now_ms - value
        if value < 1e6:             # monotonic seconds
            return (time.monotonic() - value) * 1000.0
        return now_ms - value * 1000.0  # epoch seconds
    return None


def _shot_session_ok(shot, session):
    """last_shot 是否属于当前会话；没有 session 字段（旧数据/测试）视为可用。"""
    if not isinstance(shot, dict) or not session:
        return True
    shot_session = shot.get("session")
    if not shot_session:
        return True
    return str(shot_session) == str(session)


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


def _probe_find(ctx, args):
    query = args.get("query")
    if not isinstance(query, str) or not query.strip():
        raise ValueError("find 需要非空 query")
    try:
        limit = int(args.get("limit", 10))
    except (TypeError, ValueError):
        limit = 10
    limit = max(1, min(100, limit))
    near = args.get("near")

    use_last = args.get("use_last_shot")
    shot = getattr(ctx, "last_shot", None)
    session = args.get("session") or getattr(ctx, "session", "")
    age = _last_shot_age_ms(ctx)
    lines = None
    scope = "ocr"
    engine_lang = None
    if isinstance(args.get("lines"), list):
        lines = _normalize_lines(args["lines"])
        scope = "args.lines"
    elif _shot_session_ok(shot, session) and (
        use_last is True or (use_last is None and (
            (age is not None and 0 <= age < 2000) or _hot_frame_verified(ctx)))
    ):
        if isinstance(shot, dict) and (isinstance(shot.get("all_texts"), list) or isinstance(shot.get("texts"), list)):
            all_t = shot.get("all_texts")
            lines = all_t if isinstance(all_t, list) and all_t else shot["texts"]
            scope = "last_shot"
            engine_lang = (shot.get("ocr") or {}).get("engine_lang") if isinstance(shot.get("ocr"), dict) else None
    if lines is None:
        lines, meta, _rect, _window = _capture_lines(ctx, args)
        engine_lang = meta.get("engine_lang")

    find = _dep("find")
    if not hasattr(find, "search"):
        raise ProbeError("engine_error", "find 模块缺少 search()")
    try:
        matches = find.search(lines, query, near=near, limit=limit)
    except TypeError:
        matches = find.search(lines, query, limit=limit)
    # 最近截图里没搜到：补一次新鲜 OCR 再搜（避免屏幕刚变化/列表截断造成假阴性）。
    if not matches and scope == "last_shot":
        try:
            fresh_lines, fresh_meta, _r, _w = _capture_lines(ctx, args)
            if fresh_lines:
                try:
                    m2 = find.search(fresh_lines, query, near=near, limit=limit)
                except TypeError:
                    m2 = find.search(fresh_lines, query, limit=limit)
                if m2:
                    matches = m2
                    scope = "ocr"
                    engine_lang = (fresh_meta or {}).get("engine_lang")
        except Exception:
            pass
    normalized = []
    for match in matches or []:
        item = dict(match) if isinstance(match, dict) else {}
        try:
            item["x"] = int(item.get("x", 0))
            item["y"] = int(item.get("y", 0))
            item["w"] = int(item.get("w", 0))
            item["h"] = int(item.get("h", 0))
        except (TypeError, ValueError):
            pass
        normalized.append(item)
    return {
        "query": query,
        "matches": normalized,
        "count": len(normalized),
        "scope": scope,
        "engine_lang": engine_lang,
    }


def _normalize_controls(controls, rect):
    out = []
    for idx, ctrl in enumerate(controls or [], start=1):
        if isinstance(ctrl, dict):
            src = ctrl
        else:
            src = {k: getattr(ctrl, k, None) for k in ("x", "y", "w", "h", "border", "fill")}
        try:
            x = int(src.get("x", 0))
            y = int(src.get("y", 0))
            w = int(src.get("w", 0))
            h = int(src.get("h", 0))
        except (TypeError, ValueError):
            continue
        if w <= 0 or h <= 0:
            continue
        item = {
            "id": idx,
            "kind": "control",
            "x": x + rect.get("x", 0),
            "y": y + rect.get("y", 0),
            "w": w,
            "h": h,
            "cx": x + rect.get("x", 0) + w // 2,
            "cy": y + rect.get("y", 0) + h // 2,
            "ix": x,
            "iy": y,
            "text": src.get("text") or "",
            "border": src.get("border", 0.0),
            "fill": src.get("fill", 0.0),
        }
        out.append(item)
    return out


def _probe_controls(ctx, args):
    try:
        max_controls = int(args.get("max_controls", 24))
    except (TypeError, ValueError):
        max_controls = 24
    max_controls = max(1, min(200, max_controls))
    image, rect, _window, _screen = _grab(ctx, args, _region_arg(args.get("region")))
    cv = _dep("cv")
    if not hasattr(cv, "propose"):
        raise ProbeError("engine_error", "cv 模块缺少 propose()")
    try:
        raw = cv.propose(image, max_controls=max_controls)
    except TypeError:
        raw = cv.propose(image)
    controls = _normalize_controls(raw, rect)
    return {"controls": controls[:max_controls], "count": len(controls[:max_controls])}


# ---------------------------------------------------------------- image 探针（视觉锚点）

def _shots_meta(ctx):
    value = getattr(ctx, "shots_meta", None)
    return value if isinstance(value, dict) else {}


def _window_selector(win):
    """窗口信息 → capture.grab 的选择器（只给 hwnd/title_contains）。"""
    if not isinstance(win, dict):
        return None
    if win.get("hwnd") is not None:
        return {"hwnd": win["hwnd"]}
    title = win.get("title")
    return {"title_contains": title} if title else None


def _shot_meta_for(ctx, args):
    """解析 probe/act 的 shot 元数据；不存在/过期/跨会话 → not_found。"""
    shot_num = args.get("shot")
    if shot_num is None:
        last = getattr(ctx, "last_shot", None)
        if not isinstance(last, dict) or last.get("shot") is None:
            raise ProbeError("not_found", "没有最近截图（last_shot）；请先 see 或显式给 shot")
        shot_num = last.get("shot")
    if isinstance(shot_num, bool):
        raise ValueError("shot 必须是整数")
    try:
        shot_num = int(shot_num)
    except (TypeError, ValueError):
        raise ValueError("shot 必须是整数（收到 %r）" % (shot_num,))
    session = str(args.get("session") or getattr(ctx, "session", "") or "")
    meta = _shots_meta(ctx).get(shot_num)
    if not isinstance(meta, dict):
        raise ProbeError(
            "not_found",
            "截图 %s 的元数据不存在或已过期（引擎只保留最近 20 张的模板信息）；请重新 see"
            % shot_num,
            {"shot": shot_num},
        )
    if not _shot_session_ok(meta, session):
        raise ProbeError(
            "not_found",
            "截图 %s 属于会话「%s」，与当前会话「%s」不一致；不能跨会话复用"
            % (shot_num, meta.get("session"), session),
            {"shot": shot_num, "shot_session": meta.get("session"), "session": session},
        )
    raw_path = meta.get("raw_path")
    if not raw_path or not Path(str(raw_path)).is_file():
        raise ProbeError(
            "not_found",
            "截图 %s 的原图已轮转删除（%s）；请重新 see" % (shot_num, raw_path),
            {"shot": shot_num, "raw_path": raw_path},
        )
    return shot_num, meta, session


def _clip_region(region, rect):
    """region（屏幕坐标）与当前帧 capture 求交；空交集返回 w/h=0。"""
    x0 = max(int(rect["x"]), int(region["x"]))
    y0 = max(int(rect["y"]), int(region["y"]))
    x1 = min(int(rect["x"]) + int(rect["w"]), int(region["x"]) + int(region["w"]))
    y1 = min(int(rect["y"]) + int(rect["h"]), int(region["y"]) + int(region["h"]))
    return {"x": x0, "y": y0, "w": max(0, x1 - x0), "h": max(0, y1 - y0)}


def _expand_box(box, factor=3):
    """box 外扩成 factor 倍大小（默认 3×，即左右各扩 1 个 w / 上下各扩 1 个 h）。"""
    pad_x = box["w"] * (factor - 1) / 2.0
    pad_y = box["h"] * (factor - 1) / 2.0
    return {
        "x": int(round(box["x"] - pad_x)),
        "y": int(round(box["y"] - pad_y)),
        "w": int(round(box["w"] * factor)),
        "h": int(round(box["h"] * factor)),
    }


def _empty_image_result(shot_num, searched, threshold):
    return {"shot": shot_num, "matches": [], "best": None, "count": 0, "ms": 0.0,
            "searched": searched, "threshold": threshold}


def _probe_image(ctx, args):
    """按外观在**当前帧**里重新定位模板（不落盘、不回图）。"""
    box = _region_arg(args.get("box"), required=True, name="box")
    anchors_mod = _try_dep("anchors")
    if anchors_mod is None:
        raise ProbeError("engine_error", "engine/anchors.py 未就绪，无法做图片探针")
    min_score = _num_arg(args, "min_score", 0.72, 0.0, 1.0)
    limit = _parse_int(args, "limit", required=False, default=5)
    if not (1 <= int(limit) <= 20):
        raise ValueError("limit 必须在 1..20（收到 %s）" % limit)
    scales = _scales_arg(args)

    shot_num, meta, _session = _shot_meta_for(ctx, args)
    src_cap = meta.get("capture") or {}
    box_raw = {
        "x": box["x"] - int(src_cap.get("x") or 0),
        "y": box["y"] - int(src_cap.get("y") or 0),
        "w": box["w"],
        "h": box["h"],
    }
    try:
        patch = anchors_mod.extract(meta["raw_path"], box_raw)
    except Exception as exc:
        raise ProbeError("bad_args", "模板裁剪失败（box 越界/太小）：%s" % exc, {"box": box})

    grab_args = {
        "target": meta.get("target") or "foreground",
        "window": _window_selector(meta.get("window")),
    }
    image, rect, _window, _screen = _grab(ctx, grab_args, None)

    region = _region_arg(args.get("region"), name="region")
    if region is None:
        region = _expand_box(box, 3)
    region = _clip_region(region, rect)
    if region["w"] <= 0 or region["h"] <= 0:
        return _empty_image_result(shot_num, region, min_score)

    img_region = {
        "x": region["x"] - int(rect["x"]),
        "y": region["y"] - int(rect["y"]),
        "w": region["w"],
        "h": region["h"],
    }
    try:
        located = anchors_mod.locate(image, patch, region=img_region, scales=scales,
                                     min_score=min_score, limit=int(limit))
    except Exception as exc:
        raise ProbeError("engine_error", "图片定位失败：%s" % exc)

    matches = []
    for match in located.get("matches") or []:
        matches.append({
            "x": int(match["x"]) + int(rect["x"]),
            "y": int(match["y"]) + int(rect["y"]),
            "w": int(match["w"]),
            "h": int(match["h"]),
            "score": match.get("score"),
            "scale": match.get("scale"),
        })
    searched = located.get("searched") or {}
    searched_screen = {
        "x": int(searched.get("x", 0)) + int(rect["x"]),
        "y": int(searched.get("y", 0)) + int(rect["y"]),
        "w": int(searched.get("w", 0)),
        "h": int(searched.get("h", 0)),
    }
    return {
        "shot": shot_num,
        "matches": matches,
        "best": dict(matches[0]) if matches else None,
        "count": len(matches),
        "ms": located.get("ms", 0.0),
        "searched": searched_screen,
        "threshold": located.get("threshold", min_score),
    }


def _looks_text(data):
    if not data:
        return True
    if b"\x00" in data:
        return False
    try:
        decoded = data.decode("utf-8")
    except UnicodeDecodeError:
        decoded = data.decode("utf-8", errors="replace")
    if not decoded:
        return True
    control = sum(1 for ch in decoded if ord(ch) < 32 and ch not in "\n\r\t")
    if control / float(len(decoded)) > 0.05:
        return False
    return True


def _audit_probe(ctx, kind, path, **extra):
    """probe file/dir 的审计（只记路径/统计，绝不记录文件内容）。"""
    audit = getattr(ctx, "audit", None)
    if audit is None:
        return
    event = {"op": "probe", "kind": kind, "path": str(path),
             "session": getattr(ctx, "session", None)}
    event.update(extra)
    try:
        audit.append(event)
    except Exception:
        pass


def _probe_file(ctx, args):
    raw = args.get("path")
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("file 需要 path")
    path = Path(os.path.expanduser(raw)).absolute()
    exists = path.exists()
    payload = {
        "path": str(path),
        "exists": exists,
        "size": None,
        "mtime": None,
        "is_dir": False,
        "tail": None,
        "tail_bytes": 0,
    }
    if not exists:
        payload["note"] = "路径不存在"
        return payload
    try:
        stat = path.stat()
    except OSError as exc:
        raise ProbeError("engine_error", "无法读取路径信息: %s" % exc) from exc
    payload["size"] = int(stat.st_size)
    payload["mtime"] = int(stat.st_mtime)
    payload["mtime_iso"] = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(stat.st_mtime))
    payload["is_dir"] = bool(stat.st_mode & 0o040000 or path.is_dir())

    want_tail = args.get("tail")
    if want_tail:
        if payload["is_dir"]:
            payload["note"] = "目录没有 tail"
            return payload
        try:
            with open(path, "rb") as fh:
                fh.seek(max(0, payload["size"] - _MAX_TAIL_BYTES))
                data = fh.read(_MAX_TAIL_BYTES)
        except OSError as exc:
            payload["note"] = "读取 tail 失败: %s" % exc
            return payload
        payload["tail_bytes"] = len(data)
        if _looks_text(data):
            payload["tail"] = data.decode("utf-8", errors="replace")
        else:
            payload["note"] = "文件疑似二进制，未返回 tail"
    return payload


def _probe_dir(ctx, args):
    raw = args.get("path")
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("dir 需要 path")
    path = Path(os.path.expanduser(raw)).absolute()
    if not path.exists():
        raise ProbeError("not_found", "目录不存在: %s" % path)
    if not path.is_dir():
        raise ProbeError("bad_args", "路径不是目录: %s" % path)

    def entry_of(child):
        try:
            st = child.stat()
            return {
                "name": child.name,
                "is_dir": child.is_dir(),
                "size": None if child.is_dir() else int(st.st_size),
                "mtime": int(st.st_mtime),
            }
        except OSError:
            return None

    entries = []
    truncated = False
    try:
        with os.scandir(str(path)) as it:
            for item in it:
                entry = entry_of(Path(item.path))
                if entry is None:
                    continue
                entries.append(entry)
                if len(entries) >= _MAX_DIR_ENTRIES:
                    truncated = True
                    break
    except OSError as exc:
        raise ProbeError("engine_error", "读取目录失败: %s" % exc) from exc
    entries.sort(key=lambda e: (not e["is_dir"], e["name"].casefold()))
    return {
        "path": str(path),
        "entries": entries,
        "count": len(entries),
        "truncated": truncated,
    }


def _probe_clipboard(ctx, args):
    """只读文本剪贴板；任何失败都降级为空结果，不崩、不写。"""
    payload = {"text": "", "length": 0, "available": False}
    if sys.platform != "win32":
        payload["note"] = "非 Windows 平台，剪贴板不可用"
        return payload
    CF_UNICODETEXT = 13
    try:
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        user32.OpenClipboard.argtypes = [wintypes.HWND]
        user32.OpenClipboard.restype = wintypes.BOOL
        user32.GetClipboardData.argtypes = [wintypes.UINT]
        user32.GetClipboardData.restype = wintypes.HANDLE
        user32.CloseClipboard.restype = wintypes.BOOL
        kernel32.GlobalLock.argtypes = [wintypes.HANDLE]
        kernel32.GlobalLock.restype = ctypes.c_void_p
        kernel32.GlobalUnlock.argtypes = [wintypes.HANDLE]

        opened = False
        for _ in range(5):
            if user32.OpenClipboard(None):
                opened = True
                break
            time.sleep(0.02)
        if not opened:
            payload["note"] = "剪贴板被占用，未能读取"
            return payload
        try:
            handle = user32.GetClipboardData(CF_UNICODETEXT)
            text = ""
            if handle:
                ptr = kernel32.GlobalLock(handle)
                if ptr:
                    try:
                        text = ctypes.wstring_at(ptr) or ""
                    finally:
                        kernel32.GlobalUnlock(handle)
            payload["text"] = text
            payload["length"] = len(text)
            payload["available"] = True
        finally:
            user32.CloseClipboard()
    except Exception as exc:
        payload["note"] = "读取剪贴板失败: %s" % exc
    return payload


def _count_shots(home, session):
    candidates = [home / "shots"]
    if session:
        candidates.extend([home / session / "shots", home / "sessions" / session / "shots"])
    try:
        paths = _try_dep("paths")
        if paths is not None and hasattr(paths, "session_dir"):
            candidates.append(Path(paths.session_dir(home, session)) / "shots")
    except Exception:
        pass
    seen = set()
    total = 0
    for directory in candidates:
        try:
            for png in Path(directory).glob("shot-*.png"):
                key = str(png).lower()
                if key not in seen and png.is_file():
                    seen.add(key)
                    total += 1
        except OSError:
            continue
    return total


def _guard_status(ctx):
    """当前生效的护栏策略摘要（R1-07：让模型/用户能看到键盘黑名单）。"""
    guard = _try_dep("guard")
    if guard is None:
        return {"available": False}
    try:
        path = None
        cfg = getattr(ctx, "config", None)
        if isinstance(cfg, dict):
            path = cfg.get("guardPolicyPath") or cfg.get("guard_policy_path")
        pol = guard.Policy.load(_home(ctx), path=path)
        return {
            "available": True,
            "source": pol.source,
            "broken": pol.broken,
            "problem": pol.problem,
            "blocked_key_combos": pol.effective_key_combos(),
            # N-03：进程/标题/窗口类黑名单与内置默认并集生效。
            "blocked_processes": pol.effective_processes(),
            "blocked_titles": pol.effective_titles(),
            "blocked_classes": pol.effective_classes(),
            # 跨应用拖放白名单（仅 drag 终点；默认空 = 全拒绝）
            "cross_app_drag_targets": pol.effective_cross_app_drag_targets(),
        }
    except Exception as exc:
        return {"available": False, "error": str(exc)}


def _probe_status(ctx, args):
    home = _home(ctx)
    payload = {
        "home": str(home),
        "session": getattr(ctx, "session", None),
        "shots": _count_shots(home, getattr(ctx, "session", None)),
        "last_shot": None,
        "ocr": {"available": None},
        "input": {"available": None},
        "memory": None,
        "vis": {"enabled": None, "source": None},
        "guard": _guard_status(ctx),
        "anchors": {"count": len(getattr(ctx, "anchors", {}) or {}),
                    "ids": list((getattr(ctx, "anchors", {}) or {}).keys())[:50]},
        "python": _platform_mod.python_version(),
        "platform": sys.platform,
        "uptime_ms": int((time.monotonic() - _START) * 1000),
    }
    last = getattr(ctx, "last_shot", None)
    if isinstance(last, dict):
        image = last.get("image") if isinstance(last.get("image"), dict) else {}
        payload["last_shot"] = {
            "shot": last.get("shot"),
            "path": image.get("path"),
            "width": image.get("width"),
            "height": image.get("height"),
            "age_ms": _last_shot_age_ms(ctx),
        }
    ocr = getattr(ctx, "ocr", None)
    if ocr is not None:
        info = {
            "available": bool(getattr(ocr, "available", True)),
            "engine_lang": getattr(ocr, "engine_lang", None),
            "last_error": getattr(ocr, "last_error", None),
        }
        try:
            status = getattr(ocr, "status", None)
            if callable(status):
                extra = status()
                if isinstance(extra, dict):
                    info.update(extra)
        except Exception as exc:
            info["status_error"] = str(exc)
        payload["ocr"] = info
    backend = getattr(ctx, "input", None)
    if backend is not None:
        payload["input"] = {
            "available": getattr(backend, "available", None),
            "backend": type(backend).__name__,
            "note": getattr(backend, "note", None),
        }
    store = getattr(ctx, "memory", None)
    if store is not None:
        try:
            payload["memory"] = store.status() if hasattr(store, "status") else store.list()
        except Exception as exc:
            payload["memory"] = {"error": str(exc)}
    else:
        file = home / "memory.jsonl"
        total = 0
        try:
            with open(file, "r", encoding="utf-8", errors="replace") as fh:
                total = sum(1 for line in fh if line.strip())
        except OSError:
            pass
        payload["memory"] = {"file": str(file), "exists": file.exists(), "total": total}
    vis = getattr(ctx, "vis", None)
    if vis is not None:
        try:
            if hasattr(vis, "resolve"):
                payload["vis"] = vis.resolve(getattr(ctx, "session", None))
            elif hasattr(vis, "enabled"):
                payload["vis"] = {"enabled": bool(vis.enabled()), "source": None}
        except Exception as exc:
            payload["vis"] = {"error": str(exc)}
    return payload


_KINDS = {
    "windows": _probe_windows,
    "processes": _probe_processes,
    "screen": _probe_screen,
    "pixel": _probe_pixel,
    "pixel_region": _probe_pixel_region,
    "ocr": _probe_ocr,
    "find": _probe_find,
    "controls": _probe_controls,
    "image": _probe_image,
    "file": _probe_file,
    "dir": _probe_dir,
    "clipboard": _probe_clipboard,
    "status": _probe_status,
}


def run(ctx, args):
    """实现 ``probe`` op；kind 未知/参数错抛 ValueError，依赖失败抛 ProbeError。"""
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise ValueError("probe args 必须是对象")
    kind = args.get("kind")
    if not isinstance(kind, str) or not kind:
        raise ValueError("probe 缺少 kind（可选：%s）" % ", ".join(sorted(_KINDS)))
    kind = kind.strip().lower()
    handler = _KINDS.get(kind)
    if handler is None:
        raise ValueError(
            "不支持的 probe.kind: %r（可选：%s）" % (kind, ", ".join(sorted(_KINDS)))
        )
    if kind in ("file", "dir"):
        # R1-19：先记一条审计（不记录文件内容），即使后面读失败也有痕迹。
        raw_path = args.get("path")
        try:
            audited_path = Path(os.path.expanduser(str(raw_path))).absolute()
        except Exception:
            audited_path = raw_path
        _audit_probe(ctx, kind, audited_path)
    return handler(ctx, args)


def kinds():
    """返回支持的 kind 列表（server 文档/自检用）。"""
    return sorted(_KINDS)
