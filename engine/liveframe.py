"""dsh-lens · 活帧缓存（live frame buffer，v1.10.0 类 Skydive）。

后台线程按 ``liveFps`` 连续抓当前前台窗口，只在内存里保留**最新一帧** +
时间戳 + 帧号 + 画面签名（低分辨率灰度指纹）+ 连续稳定帧数。不做 OCR、
不落盘、不保存历史帧。空闲（距上次工具调用超过 ``liveIdleMs``）自动暂停；
若热缓存（hotcache）正在后台抓帧（且当前不是 act/wait/probe 等主操作期间），
活帧线程让位不抢 CPU；热缓存暂停或未启用时活帧线程接管。

用途：
  * ``lens_screenshot`` 有新鲜活帧时直接用于分析（回执带 ``frame_age_ms``）；
  * ``lens_act`` 动作后等画面稳定再抓帧做同轮分析；
  * ``lens_wait`` 的 change / pixel / stable 高频轮询（≤100ms）。

隐私：帧只在进程内存里；进程退出即消失，不写文件。
"""
from __future__ import annotations

import os
import threading
import time

import capture
from PIL import Image

SIG_SIZE = (32, 18)


def image_signature(image: Image.Image) -> bytes:
    """低分辨率灰度指纹：用于判断画面是否变化/稳定。"""
    if image is None:
        return b""
    try:
        return image.convert("L").resize(SIG_SIZE, Image.BILINEAR).tobytes()
    except Exception:
        return b""


def _env_bool(name, default=True):
    raw = os.environ.get(name)
    if raw is None:
        return bool(default)
    return str(raw).strip().lower() not in ("", "0", "false", "off", "no", "disabled")


def _env_int(name, default, lo, hi):
    raw = os.environ.get(name)
    try:
        value = int(str(raw).strip()) if raw is not None and str(raw).strip() else int(default)
    except (TypeError, ValueError):
        value = int(default)
    return max(lo, min(hi, value))


def from_ctx(ctx) -> "LiveFrameBuffer":
    cfg = getattr(ctx, "config", None) or {}
    enabled = _env_bool("CU_LENS_LIVE", True)
    raw = cfg.get("liveFrames") if isinstance(cfg, dict) else None
    if raw is False:
        enabled = False
    fps = _env_int("CU_LENS_LIVE_FPS", cfg.get("liveFps", 8) if isinstance(cfg, dict) else 8, 1, 30)
    idle_ms = _env_int("CU_LENS_LIVE_IDLE_MS", cfg.get("liveIdleMs", 15_000) if isinstance(cfg, dict) else 15_000, 500, 600_000)
    return LiveFrameBuffer(ctx, enabled=enabled, fps=fps, idle_ms=idle_ms)


class LiveFrameBuffer:
    """最新一帧的内存缓冲（线程安全）。"""

    def __init__(self, ctx=None, *, enabled=True, fps=10, idle_ms=30_000,
                 grab_fn=None, clock=None):
        self.ctx = ctx
        self.enabled = bool(enabled)
        self.fps = max(1, min(30, int(fps or 10)))
        self.idle_ms = max(500, int(idle_ms or 30_000))
        self._grab_fn = grab_fn or capture.grab
        self._clock = clock or time.monotonic
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._stop = threading.Event()
        self._thread = None
        self._seq = 0
        self._frame = None  # dict: seq/ts/image/sig/grab/stable_count/...
        self._prev_sig = None
        self._stable_count = 0
        self._last_touch = self._clock()
        self._busy = 0
        self._stats = {"grabs": 0, "errors": 0, "yielded": 0, "idle_skips": 0,
                       "last_error": None, "last_grab_ms": None, "last_grab_at": None}

    # ---------------------------------------------------------------- 生命周期
    def start(self) -> None:
        if not self.enabled or self._thread is not None:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="lens-live-frames", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 1.0) -> None:
        self._stop.set()
        with self._cond:
            self._cond.notify_all()
        thread = self._thread
        self._thread = None
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            try:
                thread.join(timeout=timeout)
            except Exception:
                pass

    def touch(self) -> None:
        """任何工具调用都调用：重置空闲计时并唤醒线程。"""
        with self._cond:
            self._last_touch = self._clock()
            self._cond.notify_all()

    def hold(self) -> None:
        """请求进行期间保持抓帧（长 wait / 长文本输入不会因 idle 中途暂停）。"""
        with self._lock:
            self._busy += 1
        self.touch()

    def release(self) -> None:
        with self._lock:
            self._busy = max(0, self._busy - 1)
        self.touch()

    def _is_active(self, now) -> bool:
        return self._busy > 0 or (now - self._last_touch) * 1000.0 <= self.idle_ms

    # ---------------------------------------------------------------- 读取
    def latest(self, max_age_ms=None):
        """返回最新帧 dict；过期或没有则 None。"""
        with self._lock:
            frame = self._frame
        if frame is None:
            return None
        if max_age_ms is not None:
            age_ms = (self._clock() - frame["ts"]) * 1000.0
            if age_ms > max_age_ms:
                return None
        return frame

    def latest_age_ms(self):
        with self._lock:
            frame = self._frame
        if frame is None:
            return None
        return int(round((self._clock() - frame["ts"]) * 1000.0))

    def mark_seq(self) -> int:
        with self._lock:
            return self._seq

    def wait_stable(self, after_seq, timeout_ms=450, stable_frames=2):
        """等 after_seq 之后出现的新帧并连续稳定 stable_frames 帧（或超时）。

        返回 ``(frame, info)``；info 含 timed_out / waited_ms / age_ms。
        没有活帧或未启用时返回 ``(None, {"timed_out": False, "disabled": True})``。
        """
        if not self.enabled:
            return None, {"disabled": True, "timed_out": False}
        started = self._clock()
        deadline = started + max(0.0, float(timeout_ms)) / 1000.0
        if after_seq is None:
            after_seq = self.mark_seq()
        need = max(1, int(stable_frames or 1))
        seen_sig = None
        streak = 0
        last_seq = after_seq
        with self._cond:
            while True:
                frame = self._frame
                if frame is not None and frame["seq"] > last_seq:
                    # 只统计 after_seq 之后真正出现的新帧；旧帧累计的 stable_count 不能直接用
                    # （否则动作后第一帧若恰好等于动作前画面，会立刻误判稳定、拍到旧画面）。
                    sig = frame.get("sig") or b""
                    if streak == 0:
                        seen_sig, streak = sig, 1
                    elif sig == seen_sig and frame["seq"] == last_seq + 1:
                        streak += 1
                    elif sig == seen_sig:
                        # 中间有帧没被及时看到：不能确认连续稳定，重新从这一帧数
                        streak = 1
                    else:
                        seen_sig, streak = sig, 1
                    last_seq = frame["seq"]
                    if streak >= need:
                        return frame, {
                            "timed_out": False,
                            "waited_ms": int(round((self._clock() - started) * 1000.0)),
                            "stable_count": streak,
                            "seq": frame["seq"],
                        }
                now = self._clock()
                if now >= deadline:
                    age_ms = None if frame is None else int(round((now - frame["ts"]) * 1000.0))
                    return frame, {
                        "timed_out": True,
                        "waited_ms": int(round((now - started) * 1000.0)),
                        "age_ms": age_ms,
                        "seq": None if frame is None else frame["seq"],
                    }
                self._cond.wait(min(0.03, max(0.001, deadline - now)))

    def stats(self) -> dict:
        with self._lock:
            frame = self._frame
            out = dict(self._stats)
            out.update({
                "enabled": self.enabled,
                "fps": self.fps,
                "idle_ms": self.idle_ms,
                "seq": self._seq,
                "has_frame": frame is not None,
                "frame_age_ms": None if frame is None else int(round((self._clock() - frame["ts"]) * 1000.0)),
                "last_frame_window": (frame.get("window") or {}).get("title") if frame else None,
            })
            return out

    # ---------------------------------------------------------------- 后台
    def _hot_busy(self) -> bool:
        hot = getattr(self.ctx, "hot", None)
        if hot is None:
            return False
        checker = getattr(hot, "is_capturing", None)
        if callable(checker):
            try:
                return bool(checker())
            except Exception:
                return False
        return False

    def _loop(self) -> None:
        interval = 1.0 / float(self.fps)
        while not self._stop.is_set():
            started = self._clock()
            with self._cond:
                # 空闲则等到被唤醒或最多 0.5s
                while not self._stop.is_set():
                    now = self._clock()
                    if self._is_active(now):
                        break
                    self._cond.wait(0.5)
                if self._stop.is_set():
                    break
            # 热缓存正在抓帧且主线程空闲：让位，避免双份整屏抓取
            if self._hot_busy():
                with self._lock:
                    self._stats["yielded"] += 1
                self._stop.wait(min(0.1, interval))
                continue
            t0 = time.perf_counter()
            try:
                grab = self._grab_fn("foreground")
                image = grab.image
                if image is None:
                    raise RuntimeError("capture.grab 未返回 image")
                sig = image_signature(image)
                now = self._clock()
                with self._lock:
                    self._seq += 1
                    if sig and sig == self._prev_sig:
                        self._stable_count += 1
                    else:
                        self._stable_count = 1
                    self._prev_sig = sig
                    self._frame = {
                        "seq": self._seq,
                        "ts": now,
                        "wall": time.time(),
                        "image": image,
                        "sig": sig,
                        "stable_count": self._stable_count,
                        "screen_rect": dict(grab.screen_rect),
                        "window": grab.window,
                        "screen": grab.screen,
                        "target": getattr(grab, "target", "foreground"),
                        "notes": list(getattr(grab, "notes", None) or []),
                        "grab_ms": int(round((time.perf_counter() - t0) * 1000.0)),
                    }
                    self._stats["grabs"] += 1
                    self._stats["last_grab_ms"] = self._frame["grab_ms"]
                    self._stats["last_grab_at"] = now
                    self._cond.notify_all()
            except Exception as exc:
                with self._lock:
                    self._stats["errors"] += 1
                    self._stats["last_error"] = str(exc)
                # 抓不到（例如锁屏/切换中）就退避，不刷日志
                self._stop.wait(0.4)
                continue
            elapsed = self._clock() - started
            remain = interval - elapsed
            if remain > 0.001:
                with self._cond:
                    if not self._stop.is_set() and self._is_active(self._clock()):
                        self._cond.wait(remain)
