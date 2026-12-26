"""热缓存 / 预计算（engine/hotcache.py）。

目标：把 ``see`` 的昂贵阶段（截图→OCR→CV→annotate→落盘）移到后台线程，
模型调用 ``lens_screenshot`` 时若画面**逐像素未变**且参数一致，直接复用分析结果
（只做一次快速新鲜度校验 + 新 shot 编号物化），命中路径目标 < 20ms。

设计要点：

* 本模块**不依赖** server.py / capture.py / ocr_client.py 的具体实现：所有 I/O
  通过注入的 ``grab_fn`` / ``probe_fn`` / ``analyze_fn`` 完成，便于单测 mock。
* **绝不返回过期画面**：命中前必须校验——
    - ``validation="probe"``（默认，提供 probe_fn 时）：主线程用 ``probe_fn`` 重新
      抓一帧，与缓存条目的参考帧做**逐像素**比较（尺寸/窗口 hwnd/捕获矩形也须一致）；
    - ``validation="watcher"``（未提供 probe_fn 时的兜底）：后台 watcher 最近一次
      grab 的帧与缓存条目一致，且该心跳年龄 ≤ ``fresh_max_age_ms``（有界新鲜度）。
* 强制冷路径（不进缓存）：``settle_ms>0``、带 ``anchors``、``enabled=False``、
  参数无法规范化、物化失败等。
* 线程模型：调用线程（主线程）+ ``grab`` 线程（快照/比较/心跳）+ ``analyze``
  线程（重活）。analyze 单槽合并：只处理最新帧。主线程请求期间（_main_active>0）
  analyze 线程不启动新的分析，避免与主线程争 OCR。任何后台异常只记录、退避，
  绝不影响主流程。
* 命中时重新分配 shot 编号，并把缓存目录里的 raw/display PNG 硬链接（失败退回
  拷贝）成 ``shots/shot-<n>.png`` 与 ``shots/raw/shot-<n>.png``，保持协议
  「每次 see 新 shot + 文件路径与 shot 匹配」的语义。
"""

from __future__ import annotations

import copy
import inspect
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import traceback
import uuid
from pathlib import Path

from PIL import Image, ImageChops

# ---------------------------------------------------------------------------
# 默认配置
# ---------------------------------------------------------------------------

DEFAULTS = {
    # 总开关（from_ctx 会再读 ctx.config["hotCache"] 与 CU_LENS_HOTCACHE）
    "enabled": True,
    # 后台 watcher 抓帧/比较间隔（ms）；下限 min_refresh_ms
    "refresh_ms": 120,
    "min_refresh_ms": 30,
    # 最近一次 see 之后多久内保持后台预热（ms）；<=0 表示不因空闲停
    "active_ttl_ms": 20000,
    # watcher 模式下，心跳帧最大可接受年龄（ms）
    "fresh_max_age_ms": 80,
    # 单个缓存条目最长寿命（ms）；超过后即使像素一致也重算（刷新 OCR/元数据）
    "entry_max_age_ms": 15000,
    # 未命中但后台正在分析新帧时，最多等待多久尝试直接命中（ms）；0=不等待
    "wait_inflight_ms": 80,
    # 主线程刚结束请求后的静默期（ms）：期间后台不启动新分析，让主线程优先用 OCR
    "main_quiet_ms": 40,
    # 校验方式：auto（有 probe_fn 用 probe，否则 watcher）| probe | watcher
    "validation": "auto",
    # 条目是否保留参考帧用于逐像素比较（False 时退回整图 blake2b 摘要）
    "keep_ref_image": True,
    # 缓存文件物化方式：link（硬链接，失败退回拷贝）| copy
    "file_mode": "link",
    # 命中时是否复用条目上次物化出的 shot 编号与文件（画面逐像素一致，复用合法且免去链接/写盘）
    "reuse_shot": False,
    # 后台连续失败后的退避（ms）
    "backoff_ms": 400,
    # 分析线程启动一次分析的最短重试间隔（ms）
    "analyze_retry_ms": 25,
    # 后台异常是否打印到 stderr
    "debug": False,
}

_SEE_ARG_KEYS = (
    "target", "window", "region", "include_chrome", "marks", "ocr",
    "max_width", "max_texts", "max_controls", "settle_ms", "ocr_lang",
    "anchors", "session",
)


def _log(msg: str, enabled: bool = True) -> None:
    if not enabled:
        return
    try:
        print("[cu-lens][hotcache] %s" % msg, file=sys.stderr)
    except Exception:
        pass


def _ms(seconds: float) -> int:
    return int(round(seconds * 1000.0))


def _posix(path) -> str:
    return str(path).replace("\\", "/")


# ---------------------------------------------------------------------------
# Frame 适配
# ---------------------------------------------------------------------------


class Frame:
    """抓帧结果的最小统一表示。

    ``raw_bytes``：可选。快速抓屏（GDI BitBlt DIB）可以在抓帧时顺便保留原始
    像素缓冲（4 字节/像素 BGRX）。hotcache 对两帧都带 raw_bytes 时直接用
    bytes 比较（C 层 memcmp ≈ 1ms/15MB），省掉 PIL 全图 diff 的 ~15ms；任何
    一边没有 raw_bytes 时回退到 ``ref_image`` 逐像素比较。

    ``fingerprint``：可选。抓帧实现若能给出整帧精确摘要也可用，语义同前。
    """

    __slots__ = ("image", "screen_rect", "window", "screen", "notes", "target",
                 "fingerprint", "raw_bytes")

    def __init__(self, image, screen_rect=None, window=None, screen=None,
                 notes=None, target="foreground", fingerprint=None, raw_bytes=None):
        self.image = image
        self.screen_rect = dict(screen_rect or {})
        self.window = window
        self.screen = dict(screen or {})
        self.notes = list(notes or [])
        self.target = target
        self.fingerprint = fingerprint
        self.raw_bytes = raw_bytes


def coerce_frame(obj, target: str = "foreground"):
    """把 capture.GrabResult / SimpleNamespace / dict / Frame 统一成 Frame。"""
    if obj is None:
        return None
    if isinstance(obj, Frame):
        return obj
    if isinstance(obj, dict):
        return Frame(
            image=obj.get("image"),
            screen_rect=obj.get("screen_rect") or obj.get("capture"),
            window=obj.get("window"),
            screen=obj.get("screen"),
            notes=obj.get("notes"),
            target=obj.get("target") or target,
            fingerprint=obj.get("fingerprint"),
            raw_bytes=obj.get("raw_bytes"),
        )
    return Frame(
        image=getattr(obj, "image", None),
        screen_rect=getattr(obj, "screen_rect", None) or getattr(obj, "capture", None),
        window=getattr(obj, "window", None),
        screen=getattr(obj, "screen", None),
        notes=getattr(obj, "notes", None),
        target=getattr(obj, "target", None) or target,
        fingerprint=getattr(obj, "fingerprint", None),
        raw_bytes=getattr(obj, "raw_bytes", None),
    )


# ---------------------------------------------------------------------------
# 逐像素帧比较
# ---------------------------------------------------------------------------


def frames_equal(a: Image.Image, b: Image.Image) -> bool:
    """精确逐像素相等（C 层差异 + bbox；任何像素不同都返回 False）。"""
    if a is None or b is None:
        return False
    try:
        if a.size != b.size:
            return False
        if a.mode != "RGB":
            a = a.convert("RGB")
        if b.mode != "RGB":
            b = b.convert("RGB")
        return ImageChops.difference(a, b).getbbox() is None
    except Exception:
        return False


def image_digest(image: Image.Image) -> str:
    """整图精确摘要（keep_ref_image=False 时使用，较慢）。"""
    import hashlib
    if image.mode != "RGB":
        image = image.convert("RGB")
    return hashlib.blake2b(image.tobytes(), digest_size=16).hexdigest()


def _hwnd_of(window) -> object:
    if isinstance(window, dict):
        return window.get("hwnd")
    return None


def _rect_equal(a, b) -> bool:
    if not isinstance(a, dict) or not isinstance(b, dict):
        return a == b
    try:
        return all(int(a.get(k, 0)) == int(b.get(k, 0)) for k in ("x", "y", "w", "h"))
    except (TypeError, ValueError):
        return a == b


# ---------------------------------------------------------------------------
# 参数规范化 / 缓存键
# ---------------------------------------------------------------------------


def _safe_int(value, default=0):
    if isinstance(value, bool):
        return value
    try:
        return int(value)
    except (TypeError, ValueError):
        return value


def normalize_see_args(args, ctx=None) -> dict:
    """把 see args 规范化（镜像 server.op_see 的缺省），用于构建缓存键。

    不抛异常：非法值原样保留（键不同 → 冷路径由 server 报 bad_args）。
    """
    args = args if isinstance(args, dict) else {}
    cfg = getattr(ctx, "config", None) or {}
    target = args.get("target") or "foreground"
    if isinstance(target, str):
        target = target.strip().lower()
    window = args.get("window")
    if isinstance(window, int) and not isinstance(window, bool):
        window = {"hwnd": window}
    elif isinstance(window, dict):
        norm_window = {}
        for key in ("hwnd", "pid", "title_contains"):
            value = window.get(key)
            if value in (None, ""):
                continue
            if key in ("hwnd", "pid"):
                norm_window[key] = _safe_int(value, value)
            else:
                norm_window[key] = str(value)
        window = norm_window or None
    else:
        window = None
    region = args.get("region")
    if isinstance(region, dict):
        norm_region = {}
        for key in ("x", "y", "w", "h"):
            norm_region[key] = _safe_int(region.get(key, 0), region.get(key))
        region = norm_region
    else:
        region = None
    include_chrome = bool(args.get("include_chrome", False))
    marks_enabled = bool(args.get("marks", False))
    want_ocr = bool(args.get("ocr", True))

    if "max_width" not in args:
        max_width = 1280
    elif args.get("max_width") is None:
        max_width = 0
    else:
        max_width = _safe_int(args.get("max_width"), args.get("max_width"))

    def _bounded(key, default):
        value = args.get(key, default)
        if value is None:
            value = default
        return _safe_int(value, value)

    max_texts = _bounded("max_texts", 80)
    max_controls = _bounded("max_controls", 24)
    settle_ms = _bounded("settle_ms", 0)
    ocr_lang = str(args.get("ocr_lang") or cfg.get("ocrLang") or "")
    raw_session = args.get("session")
    if isinstance(raw_session, str) and raw_session.strip():
        session = raw_session.strip()
    else:
        session = str(getattr(ctx, "session", "") or "default")
    raw_anchors = args.get("anchors")
    anchors_present = isinstance(raw_anchors, list) and len(raw_anchors) > 0
    return {
        "target": target,
        "window": window,
        "region": region,
        "include_chrome": include_chrome,
        "marks": marks_enabled,
        "ocr": want_ocr,
        "max_width": max_width,
        "max_texts": max_texts,
        "max_controls": max_controls,
        "settle_ms": settle_ms,
        "ocr_lang": ocr_lang,
        "anchors_present": anchors_present,
        "session": session,
    }


def profile_key(norm: dict) -> str:
    """缓存键：规范化参数（含 session）的稳定 JSON。"""
    return json.dumps(norm, sort_keys=True, ensure_ascii=False, default=str)


def cold_reason(norm: dict):
    """返回必须走冷路径的原因；可缓存返回 None。"""
    if norm.get("anchors_present"):
        return "anchors"
    settle = norm.get("settle_ms")
    if isinstance(settle, int) and settle > 0:
        return "settle_ms>0"
    if not isinstance(settle, int):
        return "invalid_settle_ms"
    if norm.get("target") not in ("foreground", "screen", "window", "taskbar"):
        return "invalid_target"
    if norm.get("target") == "window" and not norm.get("window"):
        return "invalid_window"
    if not isinstance(norm.get("max_width"), int) or norm.get("max_width") < 0:
        return "invalid_max_width"
    region = norm.get("region")
    if region is not None:
        try:
            w = region.get("w") if isinstance(region, dict) else None
            h = region.get("h") if isinstance(region, dict) else None
            if w is None or h is None:
                return "invalid_region"
            if int(w) <= 0 or int(h) <= 0:
                return "invalid_region"
        except (TypeError, ValueError):
            return "invalid_region"
    return None


# ---------------------------------------------------------------------------
# 条目
# ---------------------------------------------------------------------------


class CacheEntry:
    __slots__ = (
        "key", "profile", "epoch", "ctx_ref", "payload", "raw_path", "display_path",
        "ref_image", "ref_bytes", "digest", "frame_fingerprint", "size", "window_hwnd",
        "capture", "window_meta", "screen_meta", "created_at", "ready_at", "build_ms",
        "workdir", "materialized",
    )

    def __init__(self, **kw):
        for slot in self.__slots__:
            setattr(self, slot, kw.get(slot))


# ---------------------------------------------------------------------------
# HotCache
# ---------------------------------------------------------------------------


class HotCache:
    """热缓存 + 后台预热。

    典型用法（server.py 接入见设计文档）::

        hot = HotCache.from_ctx(ctx, grab_fn=..., analyze_fn=..., probe_fn=...)
        payload = hot.try_see(args, cold_fn, on_hit=on_hit)
        hot.notify_action("act")
        hot.stop()

    回调契约：

    * ``grab_fn(args) -> GrabResult|Frame``：抓当前帧（不落盘、不 OCR）。args 为
      see 原始参数（已去掉 session/anchors 等无关键的浅拷贝）。
    * ``probe_fn(args) -> GrabResult|Frame``：主线程同步校验用；与 grab_fn 相同
      实现即可（集成后 capture 快路径 ~16–45ms）。
    * ``analyze_fn(frame, args, workdir) -> dict``：在后台线程完成 OCR/CV/annotate，
      把原图写到 ``workdir/raw.png``、展示图写到 ``workdir/display.png``（缺省约定，
      也可在返回值里给 ``raw_path`` / ``display_path`` 绝对路径），返回
      ``{"payload": <see payload（shot/image.path 可缺省，物化时重写）>}``。
    * ``cold_fn(frame=None)``：冷路径；若主线程 probe 已抓到一帧可把它作为位置参数
      传入，避免重复截图（不接受参数的 cold_fn 也能用：TypeError 时退回无参调用）。
    * ``on_hit(payload, record) -> None``：命中后由 server 更新 ctx.last_shot /
      ctx.shots_meta / audit；抛异常则视作未命中回退冷路径。
    """

    def __init__(self, ctx=None, config: dict | None = None, *,
                 grab_fn=None, analyze_fn=None, probe_fn=None,
                 frame_equal_fn=None, clock=None, auto_start: bool = False):
        self.ctx = ctx
        self.cfg = dict(DEFAULTS)
        if isinstance(config, dict):
            self.cfg.update({k: v for k, v in config.items() if v is not None})
        try:
            self.cfg["refresh_ms"] = max(int(self.cfg.get("min_refresh_ms", 30) or 30),
                                         int(self.cfg.get("refresh_ms", 120)))
        except (TypeError, ValueError):
            self.cfg["refresh_ms"] = 120
        self.grab_fn = grab_fn
        self.analyze_fn = analyze_fn
        self.probe_fn = probe_fn
        self._custom_equal = frame_equal_fn is not None
        self.frame_equal_fn = frame_equal_fn or frames_equal
        self._clock = clock or time.monotonic
        self._next_tick_at = time.monotonic()

        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._analyze_event = threading.Event()
        self._threads: list[threading.Thread] = []
        self._started = False
        self._stopped = False

        self._enabled = bool(self.cfg.get("enabled", True))
        self._profile = None          # {"key", "norm", "args"}
        self._profile_epoch = 0       # 参数/key 变化 + 主动失效时递增
        self._entry: CacheEntry | None = None
        # 最近一次成功交付给调用方的条目（命中/冷路径回填）。只有「当前屏幕 == 该条目」
        # 且该条目 == last_shot 对应的那次交付时，is_current_frame_verified 才为真。
        self._delivered = None
        self._pending = None          # {"seq","epoch","key","args","frame","target"}
        self._analyzing = None        # {"seq","epoch","key"}
        self._latest = {"seq": 0, "epoch": 0, "key": None, "matched": False, "at": 0.0}
        self._latest_frame_ref = None
        self._last_grab_frame = None
        self._last_grab_at = None
        self._grab_seq = 0

        self._main_active = 0
        self._last_used = 0.0
        self._last_main_done = 0.0
        self._backoff_until = 0.0

        self._stats = {
            "hits": 0, "misses": 0, "cold_reasons": {}, "analyze_runs": 0,
            "analyze_dropped": 0, "bg_errors": 0, "invalidations": 0,
            "materialize_failures": 0, "last_miss_reason": "",
        }
        self._debug = bool(self.cfg.get("debug", False))

        if auto_start:
            self.start()

    # ------------------------------------------------------------------ 工厂
    @classmethod
    def from_ctx(cls, ctx, **kwargs):
        """从 ctx.config["hotCache"] / 环境变量 CU_LENS_HOTCACHE 构建。"""
        cfg = {}
        cfg_raw = getattr(ctx, "config", None) or {}
        raw = cfg_raw.get("hotCache") if isinstance(cfg_raw, dict) else None
        if isinstance(raw, dict):
            cfg.update(raw)
        elif raw is False:
            cfg["enabled"] = False
        env_switch = os.environ.get("CU_LENS_HOTCACHE")
        if env_switch is not None:
            cfg["enabled"] = str(env_switch).strip().lower() not in (
                "", "0", "false", "off", "no", "disabled")
        env_refresh = os.environ.get("CU_LENS_HOTCACHE_REFRESH_MS")
        if env_refresh:
            try:
                cfg["refresh_ms"] = int(env_refresh)
            except (TypeError, ValueError):
                pass
        return cls(ctx, cfg, **kwargs)

    # ------------------------------------------------------------------ 生命周期
    @property
    def enabled(self) -> bool:
        return self._enabled

    def set_enabled(self, value: bool) -> None:
        with self._lock:
            self._enabled = bool(value)
            if not self._enabled:
                self._detach_entry_locked()
                self._pending = None
                self._latest["matched"] = False
        if self._enabled:
            self._wake.set()
        else:
            with self._lock:
                self._cond.notify_all()

    def start(self) -> None:
        with self._lock:
            if self._started or self._stopped:
                return
            self._started = True
            self._stop.clear()
            self._next_tick_at = time.monotonic()
            # 上次进程异常退出可能留下未清理的缓存目录：启动时先清掉（此时不会有活跃条目）。
            base = self._cache_root()
            if base is not None:
                try:
                    for child in base.iterdir():
                        if child.is_dir():
                            self._safe_rmtree(child)
                except OSError:
                    pass
            grab_t = threading.Thread(target=self._grab_loop, name="hotcache-grab", daemon=True)
            analyze_t = threading.Thread(target=self._analyze_loop, name="hotcache-analyze", daemon=True)
            self._threads = [grab_t, analyze_t]
            for t in self._threads:
                t.start()

    def stop(self, timeout: float = 1.0) -> None:
        with self._lock:
            if self._stopped:
                return
            self._stopped = True
            self._stop.set()
            self._wake.set()
            self._analyze_event.set()
            self._cond.notify_all()
            threads = list(self._threads)
            self._pending = None
            self._latest_frame_ref = None
            self._last_grab_frame = None
            self._last_grab_at = None
            self._delivered = None
            old = self._detach_entry_locked()
        for t in threads:
            try:
                if t.is_alive() and t is not threading.current_thread():
                    t.join(timeout=timeout)
            except Exception:
                pass
        self._cleanup_entry(old)
        with self._lock:
            self._threads = []

    def cleanup(self) -> None:
        """停止并清理缓存目录（<home>/cache/hot）。"""
        self.stop()
        base = self._cache_root()
        if base is not None:
            try:
                shutil.rmtree(str(base), ignore_errors=True)
            except Exception:
                pass

    # ------------------------------------------------------------------ 失效
    def invalidate(self, reason: str = "manual") -> None:
        """作废当前条目（画面可能被动作/外部改动）。下一次 see 不会命中旧结果。"""
        old = None
        with self._lock:
            self._stats["invalidations"] += 1
            self._profile_epoch += 1
            old = self._detach_entry_locked()
            self._delivered = None
            self._pending = None
            self._latest = {"seq": self._grab_seq, "epoch": self._profile_epoch,
                            "key": None, "matched": False, "at": 0.0}
            self._latest_frame_ref = None
            self._last_grab_frame = None
            self._last_grab_at = None
            self._wake.set()
            self._analyze_event.set()
            self._cond.notify_all()
        self._cleanup_entry(old)

    def notify_action(self, op: str | None = None) -> None:
        """动作类 op（act/wait/focus 等）执行后调用：旧结果立即作废并唤醒后台重算。"""
        self.invalidate(reason="action:%s" % (op or ""))

    def begin_main(self) -> None:
        """标记主线程正在执行其它 op（act/wait/probe…）：期间 watcher 不抓帧、不启动新分析。"""
        if not self._enabled or self._stopped:
            return
        with self._lock:
            self._main_active += 1

    def end_main(self) -> None:
        """与 :meth:`begin_main` 配对；结束后唤醒后台（有 pending 时）。"""
        if not self._enabled or self._stopped:
            return
        with self._lock:
            self._main_active = max(0, self._main_active - 1)
            self._last_main_done = self._clock()
            self._cond.notify_all()
            if self._pending is not None:
                self._analyze_event.set()
        self._wake.set()

    # ------------------------------------------------------------------ 主入口
    def try_see(self, args: dict, cold_fn, on_hit=None):
        """尝试命中热缓存；否则走 ``cold_fn(frame|None)``。任何异常都降级到冷路径。"""
        if not self._enabled or not callable(cold_fn):
            if not callable(cold_fn):
                raise TypeError("cold_fn 必须可调用")
            return cold_fn()

        started = self._clock()
        cold_pre = None
        with self._lock:
            if self._stopped:
                return cold_fn()
            try:
                norm = normalize_see_args(args, self.ctx)
                key = profile_key(norm)
            except Exception:
                norm, key = None, None
            if norm is not None:
                cold_pre = cold_reason(norm)
                if cold_pre is None:
                    self._set_profile_locked(norm, key, args)
                # 不可缓存参数（anchors / settle_ms>0 / 非法参数）：不改 profile、
                # 不动已有条目与心跳，直接走冷路径（否则一次 anchors 调用会白白
                # 清空缓存并让后台为不可缓存的 profile 空转）。
            self._main_active += 1
            self._last_used = started
            self._wake.set()

        probe_frame = None
        entry = None
        trace = {"reason": ""}
        payload = None
        try:
            try:
                if norm is None:
                    raise ValueError("normalize_failed")
                if cold_pre is not None:
                    trace["reason"] = cold_pre
                else:
                    entry, probe_frame, hit_verify_ms = self._attempt_hit(norm, key, started, trace)
                if entry is not None:
                    payload = self._reissue(entry, norm, probe_frame, started,
                                            trace, hit_verify_ms)
                    if on_hit is not None:
                        record = self._hit_record(entry, payload, norm, trace)
                        try:
                            on_hit(payload, record)
                        except Exception as exc:
                            self._bg_log("on_hit 回调失败，降级冷路径: %r" % (exc,))
                            self._cleanup_reissue_files(payload)
                            payload = None
                            trace["reason"] = "on_hit_error"
                            entry = None
            except Exception as exc:
                self._bg_log("热路径异常，降级冷路径: %r" % (exc,))
                trace["reason"] = "hot_exception"
                entry, payload = None, None

            if payload is not None:
                with self._lock:
                    self._stats["hits"] += 1
                    if entry is not None and self._entry is entry:
                        self._delivered = {
                            "entry_id": id(entry), "key": entry.key, "epoch": entry.epoch,
                        }
                return payload

            # ---- 冷路径 ----
            with self._lock:
                self._stats["misses"] += 1
                reason = trace.get("reason") or "miss"
                self._stats["last_miss_reason"] = reason
                reasons = self._stats["cold_reasons"]
                reasons[reason] = reasons.get(reason, 0) + 1
            result = self._call_cold(cold_fn, probe_frame)
            return result
        finally:
            with self._lock:
                self._main_active = max(0, self._main_active - 1)
                self._last_main_done = self._clock()
                self._cond.notify_all()
                if self._pending is not None:
                    self._analyze_event.set()
            self._wake.set()

    def _call_cold(self, cold_fn, probe_frame):
        if probe_frame is not None:
            try:
                sig = inspect.signature(cold_fn)
            except (TypeError, ValueError):
                sig = None
            accepts = None
            if sig is not None:
                for p in sig.parameters.values():
                    if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD,
                                  p.VAR_POSITIONAL):
                        accepts = True
                        break
                if accepts is None:
                    accepts = False
            if accepts is not False:
                return cold_fn(probe_frame)
        return cold_fn()

    # ------------------------------------------------------------------ 冷路径回填
    def adopt_cold(self, args: dict, raw_image, grab, payload: dict,
                   raw_path, display_path, captured_at: float | None = None) -> bool:
        """冷路径 see 刚完成时，把它的分析结果直接回填为缓存条目。

        这样连续调用（冷一次后立刻再 see）也能命中；watcher 下一次抓帧会继续逐像素验证。
        失败/参数不匹配返回 False，不影响冷路径结果。
        """
        if not self._enabled or self._stopped:
            return False
        old = None
        try:
            if raw_image is None or grab is None or not isinstance(payload, dict):
                return False
            if payload.get("ok") is False:
                return False
            norm = normalize_see_args(args, self.ctx)
            if cold_reason(norm):
                return False
            key = profile_key(norm)
            raw_src = Path(str(raw_path or ""))
            disp_src = Path(str(display_path or ""))
            if not raw_src.is_file() or not disp_src.is_file():
                return False
            frame = coerce_frame(grab, norm.get("target") or "foreground")
            if frame is None or frame.image is None:
                return False
            workdir = self._make_workdir(self._profile_epoch, self._grab_seq + 1)
            try:
                os.link(str(raw_src), str(workdir / "raw.png"))
            except Exception:
                shutil.copyfile(str(raw_src), str(workdir / "raw.png"))
            try:
                os.link(str(disp_src), str(workdir / "display.png"))
            except Exception:
                shutil.copyfile(str(disp_src), str(workdir / "display.png"))
            now = self._clock()
            timings = payload.get("timings") if isinstance(payload.get("timings"), dict) else {}
            with self._lock:
                if (self._stopped or self._profile is None
                        or self._profile.get("key") != key):
                    self._safe_rmtree(workdir)
                    return False
                entry = CacheEntry(
                    key=key,
                    profile={"key": key, "args": copy.deepcopy(self._profile.get("args") or {})},
                    epoch=self._profile_epoch,
                    ctx_ref=None,
                    payload=copy.deepcopy(payload),
                    raw_path=str(workdir / "raw.png"),
                    display_path=str(workdir / "display.png"),
                    ref_image=(raw_image if self.cfg.get("keep_ref_image", True) else None),
                    ref_bytes=(frame.raw_bytes if self.cfg.get("keep_ref_image", True) else None),
                    digest=(None if self.cfg.get("keep_ref_image", True) else image_digest(raw_image)),
                    size=tuple(raw_image.size),
                    window_hwnd=_hwnd_of(frame.window),
                    capture=dict(frame.screen_rect or {}),
                    window_meta=copy.deepcopy(frame.window),
                    screen_meta=copy.deepcopy(frame.screen or {}),
                    created_at=now,
                    ready_at=now,
                    build_ms=float(timings.get("total_ms") or 0),
                    workdir=str(workdir),
                    materialized={
                        "shot": payload.get("shot"),
                        "raw_dst": str(raw_path) if raw_path else "",
                        "disp_dst": str(display_path) if display_path else "",
                    },
                )
                old = self._entry
                self._entry = entry
                self._delivered = {
                    "entry_id": id(entry), "key": key, "epoch": self._profile_epoch,
                }
                self._pending = None
                self._latest = {
                    "seq": self._grab_seq, "epoch": self._profile_epoch,
                    "key": key, "matched": True, "at": now,
                }
                self._latest_frame_ref = frame
                self._cond.notify_all()
                self._wake.set()
            if old is not None and old.workdir != str(workdir):
                self._cleanup_entry_async(old)
            return True
        except Exception as exc:
            self._bg_log("adopt_cold 失败: %r" % (exc,))
            try:
                if "workdir" in locals() and workdir is not None:
                    self._safe_rmtree(workdir)
            except Exception:
                pass
            return False

    # ------------------------------------------------------------------ 命中判定
    def _attempt_hit(self, norm: dict, key: str, started: float, trace: dict):
        """返回 (entry|None, probe_frame|None, verify_ms)。"""
        if not self._enabled:
            trace["reason"] = "disabled"
            return None, None, 0.0
        if self.grab_fn is None or self.analyze_fn is None:
            trace["reason"] = "not_configured"
            return None, None, 0.0
        reason = cold_reason(norm)
        if reason:
            trace["reason"] = reason
            return None, None, 0.0

        mode = str(self.cfg.get("validation") or "auto").lower()
        if mode == "auto":
            mode = "probe" if self.probe_fn is not None else "watcher"
        if mode == "probe" and self.probe_fn is None:
            mode = "watcher"

        if mode == "probe":
            verify_started = self._clock()
            try:
                with self._lock:
                    profile = self._profile if (self._profile and self._profile.get("key") == key) else None
                    probe_args = copy.deepcopy(profile.get("args") if profile else {})
                raw = self.probe_fn(probe_args)
                fresh = coerce_frame(raw, norm.get("target") or "foreground")
            except Exception as exc:
                self._bg_log("probe_fn 异常，降级冷路径: %r" % (exc,))
                trace["reason"] = "probe_error"
                return None, None, 0.0
            if fresh is None or fresh.image is None:
                trace["reason"] = "probe_empty"
                return None, None, 0.0
            verify_ms = (self._clock() - verify_started) * 1000.0
            entry = self._entry_for_key(key)
            if entry is not None and self._entry_matches(entry, fresh):
                trace["verify_ms"] = verify_ms
                return entry, fresh, verify_ms
            # 未命中：若后台正在分析同一 profile 且刚抓到的新帧可能与 probe 一致，
            # 在 wait_inflight_ms 预算内等它完成，避免重复冷算。
            waited = self._wait_for_fresh_entry(key, fresh, verify_ms, trace)
            if waited is not None:
                return waited, fresh, (self._clock() - verify_started) * 1000.0
            trace["reason"] = "frame_changed" if entry is not None else "no_entry"
            return None, fresh, verify_ms

        # ---- watcher 模式：用心跳帧（有界新鲜度） ----
        waited = self._wait_for_fresh_entry(key, None, 0.0, trace)
        if waited is not None:
            return waited, None, 0.0
        entry = self._entry_for_key(key)
        if entry is None:
            trace["reason"] = "no_entry"
            return None, None, 0.0
        now = self._clock()
        with self._lock:
            latest = dict(self._latest)
        if latest.get("key") != key or latest.get("epoch") != entry.epoch:
            trace["reason"] = "watcher_stale_key"
            return None, None, 0.0
        if not latest.get("matched"):
            trace["reason"] = "watcher_frame_changed"
            return None, None, 0.0
        age_ms = (now - float(latest.get("at") or 0.0)) * 1000.0
        if age_ms > float(self.cfg.get("fresh_max_age_ms", 80)):
            trace["reason"] = "watcher_heartbeat_old"
            return None, None, 0.0
        trace["verify_ms"] = 0.0
        return entry, None, 0.0

    def _wait_for_fresh_entry(self, key: str, fresh: Frame | None,
                              verify_ms: float, trace: dict):
        """等待后台分析出与当前画面一致的条目（预算 wait_inflight_ms）。"""
        budget = float(self.cfg.get("wait_inflight_ms", 0) or 0)
        if budget <= 0:
            return None
        deadline = self._clock() + budget / 1000.0
        with self._cond:
            while True:
                entry = self._entry
                if entry is not None and entry.key == key:
                    if fresh is not None:
                        if self._entry_matches(entry, fresh):
                            return entry
                    else:
                        latest = self._latest
                        if (latest.get("key") == key and latest.get("matched")
                                and latest.get("epoch") == entry.epoch):
                            age_ms = (self._clock() - float(latest.get("at") or 0.0)) * 1000.0
                            if age_ms <= float(self.cfg.get("fresh_max_age_ms", 80)):
                                return entry
                analyzing = self._analyzing
                if analyzing is None or analyzing.get("key") != key:
                    # 没有在途分析：不会很快有结果
                    if fresh is None:
                        return None
                    # probe 模式：可能有 pending 还没被 analyze 线程领走
                    if self._pending is None or self._pending.get("key") != key:
                        return None
                remaining = deadline - self._clock()
                if remaining <= 0:
                    return None
                self._cond.wait(min(remaining, 0.02))
            return None

    def _entry_for_key(self, key: str):
        now = self._clock()
        with self._lock:
            entry = self._entry
            if entry is None or entry.key != key or entry.epoch != self._profile_epoch:
                return None
            if not self._entry_within_ttl_locked(entry, now):
                return None
            return entry

    def _entry_within_ttl_locked(self, entry: CacheEntry, now: float) -> bool:
        max_age = float(self.cfg.get("entry_max_age_ms", 15000) or 0)
        if max_age <= 0:
            return True
        return (now - entry.created_at) * 1000.0 <= max_age

    def _entry_matches(self, entry: CacheEntry, frame: Frame) -> bool:
        """条目的参考帧与给定帧是否逐像素一致 + 窗口/捕获矩形一致。"""
        try:
            if entry is None or frame is None or frame.image is None:
                return False
            if _hwnd_of(entry.window_meta) != _hwnd_of(frame.window):
                return False
            ew, fw = entry.window_meta, frame.window
            if isinstance(ew, dict) and isinstance(fw, dict):
                for meta_key in ("title", "process"):
                    if (meta_key in ew and meta_key in fw
                            and str(ew.get(meta_key) or "") != str(fw.get(meta_key) or "")):
                        return False
            if not _rect_equal(entry.capture, frame.screen_rect):
                return False
            img = frame.image
            if entry.frame_fingerprint is not None and frame.fingerprint is not None:
                if tuple(img.size) != tuple(entry.size or ()):
                    return False
                return frame.fingerprint == entry.frame_fingerprint
            # 快速路径：两帧都带原始像素缓冲 → C 层 memcmp（~1ms/15MB）。
            if entry.ref_bytes is not None and frame.raw_bytes is not None:
                if tuple(img.size) != tuple(entry.size or ()):
                    return False
                if len(frame.raw_bytes) != len(entry.ref_bytes):
                    return False
                if frame.raw_bytes == entry.ref_bytes:
                    return True
                if not self._custom_equal or entry.ref_image is None:
                    return False
                # 自定义 frame_equal_fn（如忽略光标闪烁）仍有机会判为一致
                return bool(self.frame_equal_fn(entry.ref_image, img))
            if entry.ref_image is not None:
                if img.size != entry.ref_image.size:
                    return False
                return bool(self.frame_equal_fn(entry.ref_image, img))
            if entry.digest is not None:
                if img.size != entry.size:
                    return False
                return image_digest(img) == entry.digest
            return False
        except Exception as exc:
            self._bg_log("帧比较异常: %r" % (exc,))
            return False

    # ------------------------------------------------------------------ 物化
    def _reissue(self, entry: CacheEntry, norm: dict, probe_frame, started: float,
                 trace: dict, verify_ms: float):
        """命中结果 → 新 shot 编号 + 新文件路径的新 payload。失败抛异常→冷路径。"""
        ctx = self.ctx
        home = getattr(ctx, "home", None) if ctx is not None else None
        if home is None:
            raise RuntimeError("缺少 ctx.home，无法物化 shot 文件")
        home = Path(home)
        raw_src = Path(entry.raw_path or "")
        disp_src = Path(entry.display_path or "")
        if not raw_src.is_file() or not disp_src.is_file():
            raise FileNotFoundError("缓存文件缺失: %s / %s" % (raw_src, disp_src))

        materialize_started = self._clock()
        reuse_shot = bool(self.cfg.get("reuse_shot", False))
        reuse_material = None
        if reuse_shot and isinstance(entry.materialized, dict):
            mat = entry.materialized
            mat_raw = Path(str(mat.get("raw_dst") or ""))
            mat_disp = Path(str(mat.get("disp_dst") or ""))
            mat_shot = mat.get("shot")
            if (isinstance(mat_shot, int) and not isinstance(mat_shot, bool) and mat_shot >= 1
                    and mat_raw.is_file() and mat_disp.is_file()):
                reuse_material = mat
        if reuse_material is not None:
            shot = int(reuse_material["shot"])
            raw_dst = Path(str(reuse_material["raw_dst"]))
            disp_dst = Path(str(reuse_material["disp_dst"]))
            alloc_ms = link_ms = copy_ms = 0.0
        else:
            with self._lock:
                alloc_started = materialize_started
                shot = None
                alloc = getattr(ctx, "alloc_shot", None)
                if callable(alloc):
                    try:
                        shot = alloc()
                    except Exception:
                        shot = None
                if not isinstance(shot, int) or isinstance(shot, bool) or shot < 1:
                    shot = self._next_local_shot_locked(home)
                alloc_ms = (self._clock() - alloc_started) * 1000.0
                raw_dst = home / "shots" / "raw" / ("shot-%d.png" % shot)
                disp_dst = home / "shots" / ("shot-%d.png" % shot)
            raw_dst.parent.mkdir(parents=True, exist_ok=True)
            disp_dst.parent.mkdir(parents=True, exist_ok=True)
            link_started = self._clock()
            try:
                self._place_file(raw_src, raw_dst)
                self._place_file(disp_src, disp_dst)
            except Exception:
                for p in (raw_dst, disp_dst):
                    try:
                        if p.exists():
                            p.unlink()
                    except OSError:
                        pass
                raise
            link_ms = (self._clock() - link_started) * 1000.0
            copy_ms = (self._clock() - materialize_started) * 1000.0
            if reuse_shot:
                entry.materialized = {
                    "shot": shot,
                    "raw_dst": str(raw_dst),
                    "disp_dst": str(disp_dst),
                }

        payload = copy.deepcopy(entry.payload)
        if not isinstance(payload, dict):
            payload = {}
        old_image = payload.get("image") if isinstance(payload.get("image"), dict) else {}
        try:
            disp_bytes = disp_dst.stat().st_size
        except OSError:
            disp_bytes = int(old_image.get("bytes") or 0)
        size = entry.size or (0, 0)
        width = int(old_image.get("width") or size[0] or 0)
        height = int(old_image.get("height") or size[1] or 0)
        payload["shot"] = shot
        payload["image"] = {
            "path": _posix(disp_dst),
            "width": width,
            "height": height,
            "bytes": int(disp_bytes),
        }
        payload["target"] = norm.get("target") or "foreground"
        if entry.window_meta is not None:
            payload["window"] = copy.deepcopy(entry.window_meta)
        if entry.screen_meta:
            payload["screen"] = copy.deepcopy(entry.screen_meta)
        if entry.capture is not None:
            payload["capture"] = copy.deepcopy(entry.capture)
        payload["anchors"] = []

        now = self._clock()
        age_ms = max(0.0, (now - entry.created_at) * 1000.0)
        elapsed_ms = max(0.0, (now - started) * 1000.0)
        old_timings = payload.get("timings") if isinstance(payload.get("timings"), dict) else {}
        timings = dict(old_timings)
        timings.update({
            "capture_ms": int(round(verify_ms)),
            "ocr_ms": 0,
            "cv_ms": 0,
            "annotate_ms": int(round(copy_ms)),
            "anchors_ms": 0,
            "total_ms": int(round(elapsed_ms)),
            "cache_hit": True,
            "cache_age_ms": int(round(age_ms)),
            "cache_validate_ms": int(round(verify_ms)),
            "cache_materialize_ms": int(round(copy_ms)),
            "cache_build_ms": int(old_timings.get("total_ms") or entry.build_ms or 0),
            "cache_alloc_ms": int(round(alloc_ms)),
            "cache_link_ms": int(round(link_ms)),
            "cache_reuse_shot": bool(reuse_material is not None),
        })
        payload["timings"] = timings
        notes = payload.get("notes")
        notes = list(notes) if isinstance(notes, list) else []
        notes.append("热缓存命中：画面逐像素校验一致（缓存生成于 %d ms 前）" % int(round(age_ms)))
        payload["notes"] = notes
        payload["cached"] = True

        with self._lock:
            self._last_hit = {
                "shot": shot, "raw_dst": str(raw_dst), "disp_dst": str(disp_dst),
                "raw_src": str(raw_src), "disp_src": str(disp_src),
                "age_ms": age_ms, "verify_ms": verify_ms, "copy_ms": copy_ms,
                "session": norm.get("session"),
            }
        return payload

    def _hit_record(self, entry: CacheEntry, payload: dict, norm: dict, trace: dict) -> dict:
        last = getattr(self, "_last_hit", {}) or {}
        return {
            "hit": True,
            "shot": payload.get("shot"),
            "raw_path": last.get("raw_dst") or "",
            "raw_src": last.get("raw_src") or "",
            "display_path": (payload.get("image") or {}).get("path"),
            "raw_size": {"width": entry.size[0] if entry.size else 0,
                         "height": entry.size[1] if entry.size else 0},
            "session": norm.get("session"),
            "target": norm.get("target"),
            "window": payload.get("window"),
            "cache_age_ms": int(round(last.get("age_ms") or 0)),
            "verify_ms": int(round(trace.get("verify_ms") or 0)),
        }

    def _cleanup_reissue_files(self, payload) -> None:
        """on_hit 失败时删掉刚链接出来的文件（不影响缓存源文件）。"""
        try:
            image = payload.get("image") if isinstance(payload, dict) else None
            disp = image.get("path") if isinstance(image, dict) else None
            last = getattr(self, "_last_hit", {}) or {}
            for path in (disp, last.get("raw_dst")):
                if path and os.path.isfile(path):
                    os.unlink(path)
        except Exception:
            pass

    def _place_file(self, src: Path, dst: Path) -> None:
        try:
            if dst.exists():
                dst.unlink()
        except OSError:
            pass
        mode = str(self.cfg.get("file_mode") or "link").lower()
        if mode == "link":
            try:
                os.link(str(src), str(dst))
                return
            except Exception:
                pass
        shutil.copyfile(str(src), str(dst))

    def _next_local_shot_locked(self, home: Path) -> int:
        best = 0
        for directory in (home / "shots", home / "shots" / "raw"):
            try:
                for item in directory.iterdir():
                    name = item.name.lower()
                    if name.startswith("shot-") and name.endswith(".png"):
                        try:
                            best = max(best, int(name[5:-4]))
                        except ValueError:
                            pass
            except OSError:
                pass
        self._local_shot = max(self._local_shot, best) + 1
        return self._local_shot

    # ------------------------------------------------------------------ profile
    def _set_profile_locked(self, norm: dict, key: str, raw_args) -> None:
        args_copy = {}
        if isinstance(raw_args, dict):
            for k, v in raw_args.items():
                if k in ("session", "anchors"):
                    continue
                args_copy[k] = copy.deepcopy(v)
        args_copy["target"] = norm.get("target")
        old = self._profile
        if old is None or old.get("key") != key:
            self._profile = {"key": key, "norm": norm, "args": args_copy}
            self._profile_epoch += 1
            old_entry = self._detach_entry_locked()
            self._delivered = None
            self._pending = None
            self._latest = {"seq": self._grab_seq, "epoch": self._profile_epoch,
                            "key": None, "matched": False, "at": 0.0}
            self._latest_frame_ref = None
            self._cond.notify_all()
            if old_entry is not None:
                self._cleanup_entry_async(old_entry)
        else:
            self._profile["norm"] = norm
            self._profile["args"] = args_copy

    def _detach_entry_locked(self):
        old = self._entry
        self._entry = None
        return old

    # ------------------------------------------------------------------ 后台：抓帧
    def _grab_loop(self) -> None:
        """固定节拍抓帧：周期从每拍起点算起（抓帧+比较耗时计入周期不漂移）。

        被 ``_wake`` 提前唤醒时立即补拍一次，并从该拍起点重新起算周期。
        """
        while not self._stop.is_set():
            interval = max(0.005, float(self.cfg.get("refresh_ms", 120)) / 1000.0)
            now = time.monotonic()
            wait_s = self._next_tick_at - now
            woke = False
            if wait_s > 0:
                woke = self._wake.wait(wait_s)
                if woke:
                    self._wake.clear()
            elif self._wake.is_set():
                self._wake.clear()
                woke = True
            if self._stop.is_set():
                break
            tick_started = time.monotonic()
            try:
                self._grab_tick()
            except Exception as exc:
                self._bg_error("grab", exc)
            done = time.monotonic()
            duration = done - tick_started
            if woke:
                self._next_tick_at = tick_started + interval
            else:
                self._next_tick_at += interval
            if self._next_tick_at <= done:
                # 抓帧+比较比周期还慢：不追补堆积，下一拍至少留一点间隔
                self._next_tick_at = done + max(0.01, interval - duration)

    def _frames_match(self, a: Frame | None, b: Frame | None) -> bool:
        """两帧是否一致（有 raw_bytes 时先走 C 层 memcmp，否则回退 PIL 比较）。"""
        if a is None or b is None:
            return False
        if a is b:
            return True
        if a.raw_bytes is not None and b.raw_bytes is not None:
            if a.raw_bytes == b.raw_bytes:
                return True
            if not self._custom_equal:
                return False
        try:
            return bool(self.frame_equal_fn(a.image, b.image))
        except Exception:
            return False

    def _grab_tick(self) -> None:
        now = self._clock()
        with self._lock:
            if not self._enabled or self._profile is None or self.grab_fn is None:
                return
            if self._main_active > 0:
                return
            if now < self._backoff_until:
                return
            active_ttl = float(self.cfg.get("active_ttl_ms", 20000) or 0)
            if active_ttl > 0 and (now - self._last_used) * 1000.0 > active_ttl:
                return
            norm = self._profile.get("norm")
            if norm is not None and cold_reason(norm) is not None:
                # anchors / settle_ms 等必须走冷路径的参数：后台不抓帧、不预热
                return
            profile = {"key": self._profile["key"], "args": copy.deepcopy(self._profile["args"])}
            epoch = self._profile_epoch
            target = (self._profile.get("norm") or {}).get("target") or "foreground"

        try:
            raw = self.grab_fn(copy.deepcopy(profile["args"]))
            frame = coerce_frame(raw, target)
        except Exception as exc:
            self._bg_error("grab_fn", exc)
            return
        if frame is None or frame.image is None:
            return

        # 帧比较（无 raw_bytes 时可能 ~15ms）放在锁外，避免阻塞主线程 try_see 的短临界区
        now = self._clock()
        with self._lock:
            if self._stop.is_set() or self._profile is None:
                return
            if self._profile["key"] != profile["key"] or self._profile_epoch != epoch:
                return
            entry = self._entry
            candidate = None
            if entry is not None and entry.key == profile["key"] and entry.epoch == epoch:
                if self._entry_within_ttl_locked(entry, now):
                    candidate = entry
        matched = False
        if candidate is not None:
            matched = self._entry_matches(candidate, frame)
        with self._lock:
            analyzing = self._analyzing
            analyzing_frame = analyzing.get("frame") if isinstance(analyzing, dict) else None
            analyzing_key = analyzing.get("key") if isinstance(analyzing, dict) else None
        same_as_analyzing = False
        if analyzing_frame is not None and analyzing_key == profile["key"]:
            same_as_analyzing = self._frames_match(analyzing_frame, frame)
        with self._lock:
            if self._stop.is_set() or self._profile is None:
                return
            if self._profile["key"] != profile["key"] or self._profile_epoch != epoch:
                return
            self._grab_seq += 1
            seq = self._grab_seq
            self._latest = {
                "seq": seq, "epoch": epoch, "key": profile["key"],
                "matched": bool(matched), "at": now,
            }
            self._last_grab_frame = frame
            self._last_grab_at = now
            # 只在需要时保留最新帧引用（供 _run_analysis 判断安装条目时最新帧是否仍一致）
            self._latest_frame_ref = frame if (not matched or analyzing_frame is not None) else None
            if matched:
                self._cond.notify_all()
                return
            if self._main_active > 0:
                return
            if same_as_analyzing:
                # 正在分析的帧与最新帧相同：不重复排队，等它安装条目
                self._cond.notify_all()
                return
            # 变化了（或还没有条目）：只保留最新一帧待分析（单槽合并）
            self._pending = {
                "seq": seq, "epoch": epoch, "key": profile["key"],
                "args": profile["args"], "frame": frame, "target": target,
            }
            self._latest_frame_ref = frame
            self._analyze_event.set()
            self._cond.notify_all()

    # ------------------------------------------------------------------ 后台：分析
    def _analyze_loop(self) -> None:
        retry_s = max(0.005, float(self.cfg.get("analyze_retry_ms", 25)) / 1000.0)
        while not self._stop.is_set():
            waited = self._analyze_event.wait(0.2)
            self._analyze_event.clear()
            if self._stop.is_set():
                break
            while not self._stop.is_set():
                pending = None
                with self._lock:
                    if not self._enabled or self._pending is None or self.analyze_fn is None:
                        break
                    now = self._clock()
                    if now < self._backoff_until:
                        break
                    if self._main_active > 0:
                        # 主线程在忙：不启动新分析
                        break
                    quiet_ms = float(self.cfg.get("main_quiet_ms", 40) or 0)
                    if quiet_ms > 0 and (now - self._last_main_done) * 1000.0 < quiet_ms:
                        # 刚结束主请求，稍后重试
                        self._schedule_analyze_retry(retry_s)
                        break
                    active_ttl = float(self.cfg.get("active_ttl_ms", 20000) or 0)
                    if active_ttl > 0 and (now - self._last_used) * 1000.0 > active_ttl:
                        self._pending = None
                        break
                    pending = self._pending
                    self._pending = None
                    self._analyzing = {
                        "seq": pending["seq"], "epoch": pending["epoch"], "key": pending["key"],
                        "frame": pending["frame"],
                    }
                if pending is None:
                    break
                self._run_analysis(pending)
                # 循环检查是否有更新帧（单槽里的最新 pending）

    def _schedule_analyze_retry(self, delay_s: float) -> None:
        timer = threading.Timer(delay_s, self._analyze_event.set)
        timer.daemon = True
        timer.start()

    def _run_analysis(self, pending: dict) -> None:
        frame: Frame = pending["frame"]
        workdir = None
        analysis = None
        discarded = False
        try:
            workdir = self._make_workdir(pending["epoch"], pending["seq"])
            with self._lock:
                self._stats["analyze_runs"] += 1
            analysis = self.analyze_fn(frame, copy.deepcopy(pending["args"]), str(workdir))
            if not isinstance(analysis, dict) or not isinstance(analysis.get("payload"), dict):
                raise ValueError("analyze_fn 必须返回 {'payload': dict, ...}")
        except Exception as exc:
            self._bg_error("analyze_fn", exc)
            with self._lock:
                self._analyzing = None
                self._backoff_until = self._clock() + float(self.cfg.get("backoff_ms", 400)) / 1000.0
                self._cond.notify_all()
                if self._pending is not None:
                    self._analyze_event.set()
            self._safe_rmtree(workdir)
            return

        old_entry = None
        cleanup_new = False
        try:
            raw_path, display_path = self._resolve_artifact_paths(workdir, analysis)
            now = self._clock()
            with self._lock:
                self._analyzing = None
                if (self._stop.is_set() or self._profile is None
                        or self._profile_epoch != pending["epoch"]
                        or self._profile["key"] != pending["key"]):
                    discarded = True
                elif self._pending is not None:
                    # 分析期间又来了更新的帧：丢弃旧结果，analyze 线程会处理最新 pending
                    discarded = True
                else:
                    entry_kw = dict(
                        key=pending["key"],
                        profile={"key": pending["key"], "args": pending["args"]},
                        epoch=pending["epoch"],
                        ctx_ref=None,
                        payload=copy.deepcopy(analysis["payload"]),
                        raw_path=str(raw_path),
                        display_path=str(display_path),
                        # 参考帧/摘要用于逐像素比较
                        ref_image=(frame.image if self.cfg.get("keep_ref_image", True) else None),
                        ref_bytes=(frame.raw_bytes if self.cfg.get("keep_ref_image", True) else None),
                        digest=(None if self.cfg.get("keep_ref_image", True)
                                else image_digest(frame.image)),
                        frame_fingerprint=frame.fingerprint,
                        size=tuple(frame.image.size),
                        window_hwnd=_hwnd_of(frame.window),
                        capture=dict(frame.screen_rect or {}),
                        window_meta=copy.deepcopy(frame.window),
                        screen_meta=copy.deepcopy(frame.screen or {}),
                        created_at=now,
                        ready_at=now,
                        build_ms=float((analysis.get("payload") or {}).get("timings", {}).get("total_ms") or 0),
                        workdir=str(workdir),
                    )
                    new_entry = CacheEntry(**entry_kw)
                    old_entry = self._entry
                    self._entry = new_entry
                    # 刚分析的是不是 watcher 最近抓到的帧？是则心跳立刻视为一致
                    latest_frame = self._latest_frame_ref
                    latest_same = False
                    if latest_frame is frame:
                        latest_same = True
                    elif latest_frame is not None and latest_frame.image is not None:
                        try:
                            latest_same = (latest_frame.image.size == frame.image.size
                                           and self.frame_equal_fn(latest_frame.image, frame.image))
                        except Exception:
                            latest_same = False
                    if (latest_same and self._latest.get("key") == pending["key"]
                            and self._latest.get("epoch") == pending["epoch"]):
                        self._latest["matched"] = True
                        self._latest["at"] = self._clock()
                    self._latest_frame_ref = None
                    self._cond.notify_all()
                if discarded:
                    self._stats["analyze_dropped"] += 1
                    cleanup_new = True
        except Exception as exc:
            self._bg_error("install", exc)
            with self._lock:
                self._analyzing = None
                self._cond.notify_all()
            cleanup_new = True

        if cleanup_new:
            self._safe_rmtree(workdir)
        if old_entry is not None and old_entry.workdir != (str(workdir) if workdir else None):
            self._cleanup_entry(old_entry)
        # 若 pending 里还有更新帧，立刻继续处理
        with self._lock:
            has_pending = self._pending is not None
        if has_pending and not self._stop.is_set():
            self._analyze_event.set()

    def _resolve_artifact_paths(self, workdir, analysis):
        raw = analysis.get("raw_path")
        disp = analysis.get("display_path")
        raw_path = Path(raw) if raw else Path(workdir) / "raw.png"
        disp_path = Path(disp) if disp else Path(workdir) / "display.png"
        if not raw_path.is_absolute():
            raw_path = Path(workdir) / raw_path
        if not disp_path.is_absolute():
            disp_path = Path(workdir) / disp_path
        return raw_path, disp_path

    def _make_workdir(self, epoch: int, seq: int) -> Path:
        base = self._cache_root()
        if base is None:
            raise RuntimeError("缺少 ctx.home，无法创建缓存目录")
        workdir = base / ("e%d-s%d-%s" % (epoch, seq, uuid.uuid4().hex[:8]))
        workdir.mkdir(parents=True, exist_ok=True)
        return workdir

    def _cache_root(self):
        ctx = self.ctx
        home = getattr(ctx, "home", None) if ctx is not None else None
        if home is None:
            return None
        return Path(home) / "cache" / "hot"

    def _cleanup_entry(self, entry: CacheEntry | None) -> None:
        if entry is None:
            return
        try:
            if entry.workdir:
                self._safe_rmtree(entry.workdir)
        except Exception:
            pass

    def _cleanup_entry_async(self, entry: CacheEntry | None) -> None:
        if entry is None:
            return
        try:
            t = threading.Thread(target=self._cleanup_entry, args=(entry,),
                                 name="hotcache-clean", daemon=True)
            t.start()
        except Exception:
            self._cleanup_entry(entry)

    @staticmethod
    def _safe_rmtree(path) -> None:
        if not path:
            return
        try:
            shutil.rmtree(str(path), ignore_errors=True)
        except Exception:
            pass

    # ------------------------------------------------------------------ 错误/统计
    def _bg_error(self, where: str, exc: Exception) -> None:
        with self._lock:
            self._stats["bg_errors"] += 1
            if where in ("grab_fn", "grab"):
                self._backoff_until = self._clock() + float(self.cfg.get("backoff_ms", 400)) / 1000.0
        self._bg_log("后台 %s 异常（已降级）: %r" % (where, exc))

    def _bg_log(self, msg: str) -> None:
        if self._debug:
            _log(msg, True)

    def is_current_frame_verified(self) -> bool:
        """watcher 最近一次逐像素校验是否确认「当前画面仍与最近一次交付的截图一致」且新鲜。

        供 actions/probe 的 find 目标复用 last_shot 文本：要求
        1) 当前存在与 profile 匹配的缓存条目；2) watcher 心跳逐像素确认当前画面==该条目
           且足够新鲜；3) 该条目正是最近一次 try_see/冷路径回填交付给调用方的那次
           （否则屏幕变了、后台已装好新条目但 last_shot 还是旧画面文本，不能复用）。
        """
        if not self._enabled or self._stopped:
            return False
        now = self._clock()
        with self._lock:
            profile = self._profile
            entry = self._entry
            latest = self._latest
            delivered = self._delivered
            if profile is None or entry is None or delivered is None:
                return False
            if entry.key != profile.get("key") or entry.epoch != self._profile_epoch:
                return False
            if delivered.get("entry_id") != id(entry) or delivered.get("key") != entry.key:
                return False
            if latest.get("key") != entry.key or latest.get("epoch") != entry.epoch:
                return False
            if not latest.get("matched"):
                return False
            if not self._entry_within_ttl_locked(entry, now):
                return False
            age_ms = max(0.0, (now - float(latest.get("at") or 0.0)) * 1000.0)
            return age_ms <= float(self.cfg.get("fresh_max_age_ms", 80))

    def latest_frame(self, max_age_ms=800):
        """最近一次后台捕获的帧（供动作前状态/变化摘要复用，不额外抓屏）。"""
        with self._lock:
            frame = self._last_grab_frame
            at = self._last_grab_at
        if frame is None or getattr(frame, "image", None) is None or at is None:
            return None
        age_ms = (self._clock() - at) * 1000.0
        if max_age_ms is not None and age_ms > float(max_age_ms):
            return None
        return {
            "image": frame.image,
            "window": frame.window,
            "screen_rect": dict(frame.screen_rect or {}),
            "age_ms": int(round(age_ms)),
        }

    def is_capturing(self) -> bool:
        """后台 watcher 此刻是否真的在抓帧（活帧缓冲据此让位，避免双份整屏抓取）。"""
        with self._lock:
            if not self._enabled or self._stopped or not self._started:
                return False
            if self._profile is None or self._main_active > 0:
                return False
            now = self._clock()
            if now < self._backoff_until:
                return False
            active_ttl = float(self.cfg.get("active_ttl_ms", 20000) or 0)
            if active_ttl > 0 and (now - self._last_used) * 1000.0 > active_ttl:
                return False
            norm = self._profile.get("norm")
            if norm is not None and cold_reason(norm) is not None:
                return False
            return True

    def stats(self) -> dict:
        with self._lock:
            out = copy.deepcopy(self._stats)
            out["enabled"] = self._enabled
            out["started"] = self._started
            out["has_entry"] = self._entry is not None
            out["analyzing"] = bool(self._analyzing)
            out["has_pending"] = self._pending is not None
            out["profile_key"] = (self._profile or {}).get("key")
            out["entry_key"] = (self._entry.key if self._entry is not None else None)
            out["entry_age_ms"] = (
                int(round((self._clock() - self._entry.created_at) * 1000.0))
                if self._entry is not None else None)
            out["latest"] = dict(self._latest)
            out["verified"] = False
            delivered = self._delivered
            if (self._enabled and not self._stopped and self._entry is not None
                    and self._profile is not None and self._latest.get("matched")
                    and delivered is not None and delivered.get("entry_id") == id(self._entry)):
                age_ms = max(0.0, (self._clock() - float(self._latest.get("at") or 0.0)) * 1000.0)
                out["verified"] = bool(
                    self._entry.key == self._profile.get("key")
                    and self._entry.epoch == self._profile_epoch
                    and self._latest.get("key") == self._entry.key
                    and self._latest.get("epoch") == self._entry.epoch
                    and self._entry_within_ttl_locked(self._entry, self._clock())
                    and age_ms <= float(self.cfg.get("fresh_max_age_ms", 80)))
            out["config"] = {k: self.cfg.get(k) for k in (
                "refresh_ms", "active_ttl_ms", "fresh_max_age_ms", "entry_max_age_ms",
                "wait_inflight_ms", "validation", "file_mode", "reuse_shot")}
            return out

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, exc_type, exc, tb):
        self.stop()
        return False

    def __del__(self):  # pragma: no cover - 解释器退出兜底
        try:
            self._stop.set()
        except Exception:
            pass


__all__ = [
    "HotCache", "Frame", "CacheEntry", "DEFAULTS",
    "coerce_frame", "frames_equal", "image_digest",
    "normalize_see_args", "profile_key", "cold_reason",
]
