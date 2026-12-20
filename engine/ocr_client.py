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


__all__ = ["OcrClient", "OcrError"]
