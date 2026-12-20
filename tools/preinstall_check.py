"""装机前自检：不播声音、不联网、不花钱，只查「装完会不会立刻坏」。

检查项：
1. 当前解释器能不能 import numpy / PIL，版本是否满足；
2. 能不能枚举渲染端点；
3. 反复开关采集 20 次，进程句柄数是否稳定（防 COM/句柄泄漏）；
4. 静音采集 2 秒：应返回 heard:false，而不是报错或卡死；
5. 引擎 op=hear 的 devices 分支能走通（走 server.handle_request，和真机同一条路）。

用法：  <python> tools/preinstall_check.py
退出码：0 全通过；1 有失败。
"""

from __future__ import annotations

import ctypes
import json
import sys
import tempfile
import time
from pathlib import Path

ENGINE = Path(__file__).resolve().parent.parent / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

failures = []


def check(label, condition, detail=None):
    mark = "OK  " if condition else "FAIL"
    print(f"[{mark}] {label}" + (f"  -> {detail}" if detail is not None and not condition else ""))
    if not condition:
        failures.append(label)
    return condition


def handle_count() -> int:
    count = ctypes.c_uint32()
    ctypes.windll.kernel32.GetProcessHandleCount(ctypes.windll.kernel32.GetCurrentProcess(), ctypes.byref(count))
    return int(count.value)


def main() -> int:
    import numpy
    import PIL

    check("python >= 3.10", sys.version_info >= (3, 10), sys.version.split()[0])
    check("numpy 可导入", True, numpy.__version__)
    check("Pillow 可导入", True, PIL.__version__)
    print(f"     解释器：{sys.executable}")

    import audio
    import paths
    import server

    devices = audio.list_devices()
    check("能枚举渲染端点", len(devices) >= 1, json.dumps(devices, ensure_ascii=False))
    check("有默认设备标记", any(item.get("default") for item in devices), devices)

    # 反复开关：句柄数应稳定（允许 ±8 的抖动）
    before = handle_count()
    for _ in range(20):
        with audio.LoopbackCapture() as cap:
            cap.start()
            cap.read()
            cap.stop()
    after = handle_count()
    check("开关 20 次句柄无泄漏", after - before <= 8, f"{before} -> {after}")

    started = time.monotonic()
    clip = audio.capture_clip(seconds=2, wait_for_sound=True, wait_timeout_s=0.6, threshold_db=0)
    elapsed = time.monotonic() - started
    check("静音返回 heard:false", clip["heard"] is False, clip.get("reason"))
    check("静音等待不卡死（<3 秒）", elapsed < 3.0, f"{elapsed:.2f}s")

    home = paths.ensure_dirs(Path(tempfile.mkdtemp(prefix="lens-pre-")))
    ctx = server.Ctx(home, "preinstall", None, {})
    reply = server.handle_request(ctx, {"id": 1, "op": "hear", "args": {"devices": True}})
    check("op=hear devices 分支", reply.get("ok") is True and isinstance(reply.get("devices"), list), reply)

    reply = server.handle_request(ctx, {"id": 2, "op": "hear", "args": {"seconds": 1, "wait_timeout_ms": 400, "threshold_db": 0}})
    check("op=hear 静音分支", reply.get("ok") is True and reply.get("heard") is False, reply)

    print()
    if failures:
        print(f"PREINSTALL fail={len(failures)}: " + "; ".join(failures))
        return 1
    print("PREINSTALL pass")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
