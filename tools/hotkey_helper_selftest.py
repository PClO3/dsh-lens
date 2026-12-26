#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hotkey_helper.py 自检（不需要热键，不需要真的按键盘；会录一小段麦克风）。

运行：python tools/hotkey_helper_selftest.py
输出末行：RESULT hotkey-helper pass=N fail=M
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(HERE, "..", "engine", "hotkey_helper.py")


class Runner:
    def __init__(self):
        base = os.path.join(HERE, "..", "test-engine", ".tmp")
        os.makedirs(base, exist_ok=True)
        self.tmp = os.path.join(base, f"hotkey-selftest-{os.getpid()}")
        os.makedirs(self.tmp, exist_ok=True)
        self.proc = subprocess.Popen(
            [sys.executable, "-u", HELPER, "--no-hotkeys", "--out-dir", self.tmp, "--max-seconds", "4"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        self.events = []
        self.errors = []
        self.lock = threading.Lock()
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        self.err_reader = threading.Thread(target=self._read_err, daemon=True)
        self.err_reader.start()

    def _read(self):
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except Exception:
                event = {"type": "unparsed", "line": line}
            with self.lock:
                self.events.append(event)

    def _read_err(self):
        for line in self.proc.stderr:
            with self.lock:
                self.errors.append(line.rstrip("\n"))

    def send(self, obj):
        self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()

    def wait_for(self, predicate, timeout=10.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            with self.lock:
                for event in self.events:
                    if predicate(event):
                        return event
            time.sleep(0.05)
        return None

    def close(self):
        try:
            self.send({"cmd": "shutdown"})
        except Exception:
            pass
        try:
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()


def main():
    passed = 0
    failed = 0

    def check(name, condition, detail=""):
        nonlocal passed, failed
        if condition:
            passed += 1
            print(f"PASS {name}")
        else:
            failed += 1
            print(f"FAIL {name} {detail}")

    runner = Runner()
    try:
        ready = runner.wait_for(lambda e: e.get("type") == "ready")
        check("ready", ready is not None and ready.get("talk_ok") is True, str(ready))
        runner.send({"cmd": "talk"})
        started = runner.wait_for(lambda e: e.get("type") == "talk" and e.get("state") == "recording")
        check("record_started", started is not None, str(started))
        time.sleep(1.2)
        runner.send({"cmd": "talk"})
        recorded = runner.wait_for(lambda e: e.get("type") in ("recorded", "record_failed"), timeout=10)
        check("recorded", recorded is not None and recorded.get("type") == "recorded", str(recorded))
        if recorded and recorded.get("type") == "recorded":
            path = recorded["path"]
            ok = os.path.exists(path)
            check("wav_exists", ok, path)
            if ok:
                with wave.open(path, "rb") as w:
                    params = (w.getnchannels(), w.getsampwidth(), w.getframerate())
                    frames = w.getnframes()
                check("wav_format", params == (1, 2, 16000), str(params))
                check("wav_has_audio", frames > 16000, f"frames={frames}")
                check("wav_size", recorded.get("bytes") == os.path.getsize(path), str(recorded))
                os.remove(path)
        runner.send({"cmd": "panic"})
        panic = runner.wait_for(lambda e: e.get("type") == "panic")
        check("panic_event", panic is not None, str(panic))
        runner.send({"cmd": "beep", "pattern": "ok"})
        time.sleep(0.3)
    finally:
        runner.close()
        try:
            if runner.proc.returncode not in (0, None):
                print("helper exit code:", runner.proc.returncode)
            print("helper stderr tail:", runner.errors[-5:])
        except Exception:
            pass

    print(f"RESULT hotkey-helper pass={passed} fail={failed}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
