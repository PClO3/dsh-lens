# -*- coding: utf-8 -*-
"""dsh-lens · Lens 工具授权置顶弹窗（独立子进程，仅用 Python 标准库 + tkinter）。

协议：
  - 父进程（lib/settings.js）通过 stdin 传入一个 UTF-8 JSON 对象：
      {"title": "...", "message": "...", "note": "...",
       "allowLabel": "允许", "denyLabel": "拒绝", "toolName": "...", "kind": "..."}
  - 弹窗置顶（topmost）显示在所有窗口最上方，用户点「允许」或「拒绝」；
    关闭窗口（X / Esc）一律按拒绝处理，不自动允许。
  - 结果从 stdout 输出一行 UTF-8 JSON：{"decision":"allow"} 或 {"decision":"deny"}。
  - --check：只检查 tkinter 可用并输出 JSON，不弹窗（安装/排障用）。

真实窗口行为需要桌面会话；本模块的纯函数可在无窗口环境用 unittest 测试
（test-engine/test_auth_prompt.py）。
"""
from __future__ import annotations

import json
import sys
from typing import Any, Dict

DEFAULT_TITLE = "Lens 工具授权"
DEFAULT_MESSAGE = "模型请求使用 Lens 工具。允许继续吗？"
DEFAULT_ALLOW_LABEL = "允许"
DEFAULT_DENY_LABEL = "拒绝"
DEFAULT_NOTE = ""


def _clean_text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if limit > 0 and len(text) > limit:
        text = text[: max(0, limit - 1)] + "…"
    return text


def parse_payload(raw: Any) -> Dict[str, str]:
    """把 stdin 读到的 JSON（bytes/str/dict）归一成弹窗文案字段；非法 JSON 抛 ValueError。"""
    if isinstance(raw, dict):
        data = raw
    else:
        if isinstance(raw, (bytes, bytearray)):
            text = bytes(raw).decode("utf-8-sig")
        elif isinstance(raw, str):
            text = raw.lstrip("\ufeff")
        else:
            raise ValueError("payload 必须是 JSON 对象")
        text = text.strip()
        if not text:
            raise ValueError("payload 为空")
        data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("payload 必须是 JSON 对象")
    message = _clean_text(data.get("message"), 4000) or DEFAULT_MESSAGE
    return {
        "title": _clean_text(data.get("title"), 80) or DEFAULT_TITLE,
        "message": message,
        "note": _clean_text(data.get("note"), 500),
        "allow_label": _clean_text(data.get("allowLabel") or data.get("allow_label"), 40) or DEFAULT_ALLOW_LABEL,
        "deny_label": _clean_text(data.get("denyLabel") or data.get("deny_label"), 20) or DEFAULT_DENY_LABEL,
    }


def check_tkinter() -> Dict[str, Any]:
    """只导入 tkinter 并返回版本信息；不创建窗口。"""
    import platform
    import tkinter

    return {"ok": True, "python": platform.python_version(), "tk": str(tkinter.TkVersion)}


def show_dialog(payload: Dict[str, str]) -> str:
    """显示置顶授权窗口并等待点击；返回 'allow' 或 'deny'。关闭/Esc 均为 deny。"""
    import tkinter as tk

    root = tk.Tk()
    root.title(payload["title"])
    root.configure(bg="#F5F6F8")
    root.resizable(False, False)
    try:
        root.attributes("-topmost", True)
    except Exception:
        pass

    result = {"decision": "deny"}

    def choose(decision: str) -> None:
        result["decision"] = "allow" if decision == "allow" else "deny"
        try:
            root.destroy()
        except Exception:
            pass

    root.protocol("WM_DELETE_WINDOW", lambda: choose("deny"))
    root.bind("<Escape>", lambda _event: choose("deny"))

    font_family = "Microsoft YaHei UI" if sys.platform == "win32" else None
    heading_font = (font_family, 12, "bold") if font_family else ("TkHeadingFont", 12, "bold")
    body_font = (font_family, 10) if font_family else ("TkTextFont", 10)
    small_font = (font_family, 9) if font_family else ("TkSmallCaptionFont", 9)
    badge_font = (font_family, 9, "bold") if font_family else ("TkDefaultFont", 9, "bold")

    wrap = 410
    card = tk.Frame(root, bg="#FFFFFF", highlightthickness=1, highlightbackground="#D9DCE3")
    card.pack(fill="both", expand=True, padx=12, pady=12)
    inner = tk.Frame(card, bg="#FFFFFF")
    inner.pack(fill="both", expand=True, padx=16, pady=14)

    header = tk.Frame(inner, bg="#FFFFFF")
    header.pack(fill="x")
    tk.Label(header, text="Lens", bg="#2F6BFF", fg="#FFFFFF", font=badge_font, padx=7, pady=2).pack(side="left")
    tk.Label(header, text=payload["title"], bg="#FFFFFF", fg="#1F2328", font=heading_font).pack(side="left", padx=(8, 0))

    tk.Label(
        inner, text=payload["message"], bg="#FFFFFF", fg="#1F2328", font=body_font,
        justify="left", anchor="w", wraplength=wrap,
    ).pack(fill="x", pady=(10, 0))
    if payload["note"]:
        tk.Label(
            inner, text=payload["note"], bg="#FFFFFF", fg="#59636E", font=small_font,
            justify="left", anchor="w", wraplength=wrap,
        ).pack(fill="x", pady=(8, 0))

    buttons = tk.Frame(inner, bg="#FFFFFF")
    buttons.pack(fill="x", pady=(14, 0))
    deny_btn = tk.Button(
        buttons, text=payload["deny_label"], command=lambda: choose("deny"), font=body_font,
        padx=12, relief="flat", bg="#EEF0F4", fg="#1F2328", activebackground="#E1E4EA", cursor="hand2",
    )
    deny_btn.pack(side="right")
    allow_btn = tk.Button(
        buttons, text=payload["allow_label"], command=lambda: choose("allow"), font=body_font,
        padx=12, relief="flat", bg="#2F6BFF", fg="#FFFFFF", activebackground="#2358D6",
        activeforeground="#FFFFFF", cursor="hand2",
    )
    allow_btn.pack(side="right", padx=(0, 8))
    deny_btn.focus_set()

    def keep_top() -> None:
        try:
            if not root.winfo_exists():
                return
            root.attributes("-topmost", True)
            root.lift()
        except Exception:
            return
        try:
            root.after(700, keep_top)
        except Exception:
            pass

    root.update_idletasks()
    width = 480
    height = max(150, root.winfo_reqheight() + 12)
    try:
        screen_w = root.winfo_screenwidth()
        x = max(12, screen_w - width - 24)
    except Exception:
        x = 24
    root.geometry("%dx%d+%d+%d" % (width, height, x, 48))
    try:
        root.attributes("-topmost", True)
        root.lift()
    except Exception:
        pass
    root.after(200, keep_top)
    root.mainloop()
    return result["decision"]


def _write_stdout_json(obj: Dict[str, Any]) -> None:
    data = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
    stream = getattr(sys.stdout, "buffer", None)
    if stream is not None:
        stream.write(data)
        stream.flush()
    else:
        sys.stdout.write(data.decode("utf-8"))
        sys.stdout.flush()


def main(argv=None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--check" in args:
        try:
            _write_stdout_json(check_tkinter())
            return 0
        except Exception as exc:
            sys.stderr.write("auth_prompt: tkinter 不可用：%s\n" % exc)
            return 1
    try:
        raw = sys.stdin.buffer.read() if hasattr(sys.stdin, "buffer") else sys.stdin.read()
        payload = parse_payload(raw)
        decision = show_dialog(payload)
    except Exception as exc:
        try:
            sys.stderr.write("auth_prompt: %s: %s\n" % (type(exc).__name__, exc))
            sys.stderr.flush()
        except Exception:
            pass
        return 2
    _write_stdout_json({"decision": decision})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
