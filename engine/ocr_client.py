"""常驻 OCR 子进程客户端（PROTOCOL §B ``ocr_client.py``）。

``ocr_serve.ps1`` 由 Windows PowerShell 5.1 + WinRT ``Windows.Media.Ocr`` 提供；
本模块负责启动/复用/超时/崩溃重启。

用法::

    client = OcrClient(engine_dir / "ocr_serve.ps1")
    client.start()
    result = client.recognize(png_path, lang="zh-Hans-CN")
    # -> {"ok": True, "lines": [...], "engine_lang": "zh-Hans-CN", "ms": 174, ...}
    client.close()

``recognize`` 不抛异常（OCR 不可用/超时时返回 ``{"ok": False, "error": ...}``），
方便上层降级（PROTOCOL：OCR 不可用时截图仍要成功，只是没有文本清单）。
"""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from pathlib import Path

_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)


class OcrError(Exception):
    """OCR 子进程层错误（内部使用）。"""

    def __init__(self, message: str, code: str = "ocr_unavailable"):
        super().__init__(message)
        self.code = code
        self.message = message


class _OcrTimeout(OcrError):
    pass


class _OcrProcessError(OcrError):
    pass


class OcrClient:
    """Windows 内置 OCR 的常驻客户端。线程安全（内部 RLock）。"""

    def __init__(self, script_path, python_exe=None, timeout: float = 15.0,
                 start_timeout: float = 25.0, powershell_exe: str | None = None,
                 max_restarts: int = 2):
        self.script_path = str(script_path)
        # 历史上 OCR 曾计划用 Python 实现；保留参数以兼容 PROTOCOL 签名，当前未使用。
        self.python_exe = python_exe
        self.timeout = float(timeout)
        self.start_timeout = float(start_timeout)
        self.max_restarts = int(max_restarts)
        self.powershell_exe = powershell_exe or self._find_powershell()

        self.available = False
        self.engine_lang = ""
        self.langs: list[str] = []
        self.max_dimension = 0
        self.last_error = ""
        self.restarts = 0
        self.started_at = 0.0

        self._proc: subprocess.Popen | None = None
        self._queue: queue.Queue | None = None
        self._stderr_tail: deque[str] = deque(maxlen=40)
        self._lock = threading.RLock()
        self._next_id = 0
        self._closed = False

    # ---------------------------------------------------------------- 启动
    @staticmethod
    def _find_powershell() -> str:
        system_root = os.environ.get("SystemRoot") or os.environ.get("windir") or r"C:\Windows"
        candidates = [
            os.path.join(system_root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
            os.path.join(system_root, "SysWOW64", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ]
        for candidate in candidates:
            if os.path.isfile(candidate):
                return candidate
        return "powershell.exe"

    def start(self) -> bool:
        """启动子进程并握手；已启动则直接返回 True。失败返回 False（不抛）。"""
        with self._lock:
            if self._closed:
                return False
            if self._proc is not None and self._proc.poll() is None and self.available:
                return True
            if self._proc is not None and self._proc.poll() is not None:
                # 子进程崩溃过：计入重启次数（recognize 内部还会再计入尝试次数）。
                self.restarts += 1
                self.available = False
            return self._start_locked()

    def ensure_started(self) -> bool:
        return self.start()

    def _start_locked(self) -> bool:
        self._stop_locked()
        if not os.path.isfile(self.script_path):
            self.last_error = "OCR 脚本不存在: %s" % self.script_path
            self.available = False
            return False

        command = [
            self.powershell_exe,
            "-NoLogo",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            self.script_path,
        ]
        env = dict(os.environ)
        env.setdefault("PYTHONIOENCODING", "utf-8")
        try:
            proc = subprocess.Popen(
                command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                creationflags=_CREATE_NO_WINDOW,
            )
        except Exception as exc:
            self.last_error = "OCR 子进程启动失败: %s" % exc
            self.available = False
            return False

        self._proc = proc
        self._queue = queue.Queue()
        threading.Thread(target=self._read_stdout, args=(proc, self._queue), daemon=True).start()
        threading.Thread(target=self._read_stderr, args=(proc,), daemon=True).start()

        try:
            response = self._request_locked({"op": "hello"}, timeout=self.start_timeout)
        except OcrError as exc:
            self.last_error = "OCR 握手失败: %s" % exc
            self._stop_locked()
            self.available = False
            return False
        except Exception as exc:  # pragma: no cover
            self.last_error = "OCR 握手异常: %s" % exc
            self._stop_locked()
            self.available = False
            return False

        if not response or not response.get("ok"):
            self.last_error = "OCR 握手失败: %s" % ((response or {}).get("error") or "无响应")
            self._stop_locked()
            self.available = False
            return False

        self.available = True
        self.last_error = ""
        self.engine_lang = str(response.get("engine_lang") or "")
        langs = response.get("langs")
        self.langs = [str(item) for item in langs] if isinstance(langs, list) else []
        try:
            self.max_dimension = int(response.get("max_dimension") or 0)
        except (TypeError, ValueError):
            self.max_dimension = 0
        self.started_at = time.time()
        return True

    # ---------------------------------------------------------------- 读写
    @staticmethod
    def _read_stdout(proc: subprocess.Popen, sink: queue.Queue) -> None:
        try:
            for raw in iter(proc.stdout.readline, b""):
                if not raw:
                    break
                try:
                    sink.put(raw.decode("utf-8", "replace").strip())
                except Exception:
                    pass
        except Exception:
            pass
        finally:
            try:
                sink.put(None)
            except Exception:
                pass

    def _read_stderr(self, proc: subprocess.Popen) -> None:
        try:
            for raw in iter(proc.stderr.readline, b""):
                if not raw:
                    break
                line = raw.decode("utf-8", "replace").rstrip()
                if line:
                    self._stderr_tail.append(line)
        except Exception:
            pass

    def _request_locked(self, request: dict, timeout: float) -> dict:
        proc = self._proc
        sink = self._queue
        if proc is None or sink is None:
            raise _OcrProcessError("OCR 子进程未运行")
        if proc.poll() is not None:
            raise _OcrProcessError("OCR 子进程已退出（code=%s）" % proc.returncode)

        self._next_id += 1
        request_id = self._next_id
        payload = dict(request)
        payload["id"] = request_id
        try:
            proc.stdin.write((json.dumps(payload, ensure_ascii=True) + "\n").encode("utf-8"))
            proc.stdin.flush()
        except Exception as exc:
            raise _OcrProcessError("写入 OCR 子进程失败: %s" % exc) from exc

        deadline = time.monotonic() + max(0.1, float(timeout))
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _OcrTimeout("OCR 请求超时（>%.0fs）" % timeout)
            try:
                raw = sink.get(timeout=min(remaining, 1.0))
            except queue.Empty:
                if proc.poll() is not None:
                    raise _OcrProcessError("OCR 子进程已退出（code=%s）" % proc.returncode)
                continue
            if raw is None:  # stdout EOF
                code = proc.poll()
                raise _OcrProcessError("OCR 子进程关闭了输出（code=%s）" % code)
            try:
                response = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(response, dict):
                continue
            try:
                rid = int(response.get("id"))
            except (TypeError, ValueError):
                continue
            if rid != request_id:
                continue  # 迟到的旧响应，丢弃
            return response

    # ---------------------------------------------------------------- 识别
    def _fail(self, message: str) -> dict:
        self.last_error = str(message)
        return {
            "ok": False,
            "code": "ocr_unavailable",
            "error": str(message),
            "lines": [],
            "engine_lang": self.engine_lang,
            "ms": 0,
            "restarts": self.restarts,
        }

    def recognize(self, png_path, lang: str | None = None) -> dict:
        """识别一张 PNG（或任意 PIL 能读的图），返回协议字典；不抛异常。"""
        path = str(png_path)
        with self._lock:
            if self._closed:
                return self._fail("OCR 客户端已关闭")
            if not os.path.isfile(path):
                return self._fail("OCR 输入图不存在: %s" % path)
            if not self.start():
                return self._fail(self.last_error or "OCR 不可用")

            request = {"op": "ocr", "path": path}
            if lang:
                request["lang"] = str(lang)

            for _attempt in range(self.max_restarts + 1):
                if self._proc is None or self._proc.poll() is not None:
                    self.available = False
                    if self.restarts >= self.max_restarts + 2:
                        return self._fail("OCR 子进程反复退出，已放弃: %s" % self.last_error)
                    self.restarts += 1
                    if not self._start_locked():
                        return self._fail(self.last_error or "OCR 重启失败")
                try:
                    response = self._request_locked(request, timeout=self.timeout)
                except _OcrTimeout as exc:
                    self.restarts += 1
                    self.last_error = str(exc)
                    self._stop_locked()
                    self.available = False
                    return self._fail(str(exc))
                except _OcrProcessError as exc:
                    self.restarts += 1
                    self.last_error = str(exc)
                    self._stop_locked()
                    self.available = False
                    if self.restarts > self.max_restarts + 2:
                        return self._fail(str(exc))
                    if not self._start_locked():
                        return self._fail(self.last_error or "OCR 重启失败")
                    continue

                if not response.get("ok"):
                    message = str(response.get("error") or response.get("message") or "OCR 识别失败")
                    return self._fail(message)

                lines = response.get("lines")
                if not isinstance(lines, list):
                    lines = []
                self.available = True
                self.last_error = ""
                engine_lang = str(response.get("engine_lang") or self.engine_lang)
                self.engine_lang = engine_lang
                try:
                    scale = float(response.get("scale") or 1.0)
                except (TypeError, ValueError):
                    scale = 1.0
                try:
                    width = int(response.get("width") or 0)
                except (TypeError, ValueError):
                    width = 0
                try:
                    height = int(response.get("height") or 0)
                except (TypeError, ValueError):
                    height = 0
                try:
                    elapsed = int(response.get("ms") or 0)
                except (TypeError, ValueError):
                    elapsed = 0
                try:
                    ocr_elapsed = int(response.get("ocr_ms") or 0)
                except (TypeError, ValueError):
                    ocr_elapsed = 0
                return {
                    "ok": True,
                    "lines": lines,
                    "line_count": len(lines),
                    "engine_lang": engine_lang,
                    "ms": elapsed,
                    "ocr_ms": ocr_elapsed,
                    "scale": scale,
                    "width": width,
                    "height": height,
                    "restarts": self.restarts,
                }
            return self._fail("OCR 识别失败（重试 %d 次）" % (self.max_restarts + 1))

    # ---------------------------------------------------------------- 状态
    def status(self) -> dict:
        proc = self._proc
        with self._lock:
            alive = proc is not None and proc.poll() is None
            return {
                "available": bool(self.available and alive),
                "engine_lang": self.engine_lang,
                "langs": list(self.langs),
                "max_dimension": self.max_dimension,
                "restarts": self.restarts,
                "last_error": self.last_error,
                "pid": getattr(proc, "pid", None),
                "alive": alive,
                "script": self.script_path,
                "stderr_tail": list(self._stderr_tail)[-5:],
            }

    def close(self) -> None:
        """关闭子进程（幂等；尽力发送 shutdown）。"""
        with self._lock:
            self._closed = True
            proc = self._proc
            if proc is not None and proc.poll() is None:
                try:
                    self._next_id += 1
                    payload = {"id": self._next_id, "op": "shutdown"}
                    proc.stdin.write((json.dumps(payload, ensure_ascii=True) + "\n").encode("utf-8"))
                    proc.stdin.flush()
                    proc.wait(timeout=2.0)
                except Exception:
                    pass
            self._stop_locked()
            self.available = False

    def _stop_locked(self) -> None:
        proc = self._proc
        self._proc = None
        self._queue = None
        if proc is None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except Exception:
            pass
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    try:
                        proc.wait(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        pass
        except Exception:
            pass
        for stream in (proc.stdout, proc.stderr):
            try:
                if stream is not None:
                    stream.close()
            except Exception:
                pass

    def __del__(self):  # pragma: no cover - 解释器退出兜底
        try:
            self.close()
        except Exception:
            pass

    def __repr__(self) -> str:  # pragma: no cover
        return "<OcrClient %s available=%s lang=%s>" % (
            Path(self.script_path).name, self.available, self.engine_lang or "?"
        )


# 默认不在 Python 侧预缩（0 = 不缩）：2880 原图 BMP 实测 OCR 仅 ~280ms，
# Python LANCZOS 预缩到 2048 只省 ~50ms 识别却多花 ~54ms 缩放，且字符召回掉到 94.15%。
# ocr_serve.ps1 已内置 WinRT max_dimension 原生解码缩放与坐标还原，超上限交给它处理即可。
OCR_MAX_INPUT_WIDTH = 0


def _call_client_recognize(client, path: str, lang):
    try:
        return client.recognize(path, lang=lang)
    except TypeError:
        return client.recognize(path)


def _scale_lines_back(lines, sx: float, sy: float) -> list:
    out = []
    for ln in lines or []:
        if not isinstance(ln, dict):
            out.append(ln)
            continue
        item = dict(ln)
        for key in ("x", "y"):
            try:
                item[key] = round(float(item.get(key) or 0.0) * (sx if key == "x" else sy), 1)
            except (TypeError, ValueError):
                pass
        for key in ("w", "h"):
            try:
                item[key] = round(float(item.get(key) or 0.0) * (sx if key == "w" else sy), 1)
            except (TypeError, ValueError):
                pass
        words = item.get("words")
        if isinstance(words, list):
            new_words = []
            for wd in words:
                if not isinstance(wd, dict):
                    new_words.append(wd)
                    continue
                w = dict(wd)
                for key in ("x", "y", "w", "h"):
                    try:
                        factor = sx if key in ("x", "w") else sy
                        w[key] = round(float(w.get(key) or 0.0) * factor, 1)
                    except (TypeError, ValueError):
                        pass
                new_words.append(w)
            item["words"] = new_words
        out.append(item)
    return out


def recognize_image(client, image, lang=None, max_width: int | None = OCR_MAX_INPUT_WIDTH,
                    tmp_dir=None, prefix: str = "cu-lens-ocr-") -> dict:
    """把图像交给常驻 OCR 客户端识别，返回结果 dict（坐标在原图像素空间）。

    - 默认原尺寸直送（``max_width`` 默认 0/None 不缩放，保住 100% 原图像素召回）；
      只有显式传 ``max_width > 0`` 时才用 LANCZOS 预缩并等比还原坐标；
      引擎硬上限 ``max_dimension`` 由 ocr_serve.ps1 用原生解码缩放处理；
    - 默认写 BMP（编码快、解码快），后端返回 ``ok: False`` 时自动用 PNG 重试一次；
    - ``recognize`` 抛异常时原样向上抛（由调用方决定降级文案），不重复重试异常；
    - 兼容测试里返回 ``list`` 或忽略 ``lang`` 关键字的假 OCR 客户端；
    - 所有临时文件在返回/抛错前删除。
    """
    is_pil = hasattr(image, "resize") and hasattr(image, "mode") and hasattr(image, "size")
    if image is None or (not is_pil and not callable(getattr(image, "save", None))):
        raise ValueError("recognize_image 需要可保存的图像")
    if is_pil:
        orig_w, orig_h = int(image.size[0]), int(image.size[1])
    else:
        orig_w = int(getattr(image, "width", 0) or 0)
        orig_h = int(getattr(image, "height", 0) or 0)
    if orig_w <= 0 or orig_h <= 0:
        orig_w, orig_h = 1, 1

    ocr_img = image
    try:
        limit_w = int(max_width or 0)
    except (TypeError, ValueError):
        limit_w = 0
    if is_pil and limit_w > 0 and orig_w > limit_w:
        new_h = max(1, int(round(orig_h * float(limit_w) / float(orig_w))))
        from PIL import Image as _PILImage
        resample = getattr(_PILImage, "Resampling", _PILImage).LANCZOS
        ocr_img = image.resize((int(limit_w), new_h), resample)
    if is_pil and ocr_img.mode not in ("RGB", "L"):
        ocr_img = ocr_img.convert("RGB")

    ocr_w, ocr_h = (int(ocr_img.size[0]), int(ocr_img.size[1])) if is_pil else (orig_w, orig_h)
    sx = float(orig_w) / float(ocr_w) if ocr_w else 1.0
    sy = float(orig_h) / float(ocr_h) if ocr_h else 1.0

    temp_paths: list[Path] = []
    base_dir = str(tmp_dir) if tmp_dir else None
    if base_dir:
        try:
            os.makedirs(base_dir, exist_ok=True)
        except OSError:
            base_dir = None

    def _write(fmt: str) -> str:
        nonlocal base_dir
        suffix = ".bmp" if (fmt == "BMP" and is_pil) else ".png"
        for attempt_dir in ([base_dir, None] if base_dir else [None]):
            fd = None
            try:
                fd, name = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=attempt_dir)
                os.close(fd)
                fd = None
                p = Path(name)
                if is_pil:
                    if fmt == "BMP":
                        ocr_img.save(str(p), format="BMP")
                    else:
                        ocr_img.save(str(p), format="PNG", compress_level=1)
                else:
                    # 非 PIL 测试替身：save(path, fmt) 协议，统一用 PNG 文件名。
                    try:
                        ocr_img.save(str(p), "PNG")
                    except TypeError:
                        ocr_img.save(str(p))
                temp_paths.append(p)
                return str(p)
            except Exception:
                if fd is not None:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                try:
                    if 'p' in locals() and p.is_file():
                        p.unlink()
                except OSError:
                    pass
                base_dir = None
                continue
        raise RuntimeError("无法生成 OCR 临时输入图")

    def _finish(res):
        if isinstance(res, (list, tuple)):
            res = {"ok": True, "lines": list(res),
                   "engine_lang": getattr(client, "engine_lang", "") or "", "ms": 0}
        if not isinstance(res, dict):
            return res
        if res.get("ok") is False:
            return dict(res)
        out = dict(res)
        out.setdefault("ok", True)
        lines = out.get("lines")
        if not isinstance(lines, list):
            lines = []
        if abs(sx - 1.0) > 1e-6 or abs(sy - 1.0) > 1e-6:
            lines = _scale_lines_back(lines, sx, sy)
        out["lines"] = lines
        return out

    try:
        try:
            path = _write("BMP")
            used_bmp = is_pil
        except Exception:
            path = _write("PNG")
            used_bmp = False
        res = _call_client_recognize(client, path, lang)
        if (used_bmp and isinstance(res, dict) and res.get("ok") is False):
            png_path = _write("PNG")
            res = _call_client_recognize(client, png_path, lang)
        return _finish(res)
    finally:
        for p in temp_paths:
            try:
                p.unlink()
            except OSError:
                pass
        if is_pil and ocr_img is not image:
            try:
                ocr_img.close()
            except Exception:
                pass


__all__ = ["OcrClient", "OcrError", "OCR_MAX_INPUT_WIDTH", "recognize_image"]
