"""CU-Lens 自测 fixture（只操作本窗口）。

特性：
- 固定标题 `CU-LENS TESTBED`，便于按标题定位。
- 点按钮/输入文字都会把状态写进 --state（默认 fixtures/.state.json），供 E2E 断言。
- 默认不置顶；`--topmost` 可在测试期间临时置顶（tools/verify.mjs / bench.mjs 使用）。
- 5 分钟自动退出。
"""
import argparse
import json
import os
import tkinter as tk
from tkinter import ttk
from pathlib import Path

TITLE = "CU-LENS TESTBED"
STATE = {"submitted": 0, "reset": 0, "saved": 0, "clicks": 0}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--state", default=str(Path(__file__).with_name(".state.json")))
    ap.add_argument("--title", default=TITLE)
    ap.add_argument("--topmost", action="store_true",
                    help="测试期间置顶（verify/bench 用；手工默认不置顶）")
    args = ap.parse_args()
    state_path = Path(args.state)

    def dump(extra=None):
        data = dict(STATE)
        if extra:
            data.update(extra)
        try:
            state_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass

    def on_submit():
        STATE["submitted"] += 1
        STATE["clicks"] += 1
        status.configure(text="Status: SUBMITTED ✓ 已提交", fg="#047857")
        dump()

    def on_reset():
        STATE["reset"] += 1
        STATE["clicks"] += 1
        name.delete(0, "end")
        name.insert(0, "张三")
        status.configure(text="Status: reset %d 已重置" % STATE["reset"], fg="#b45309")
        dump()

    def on_save():
        STATE["saved"] += 1
        STATE["clicks"] += 1
        status.configure(text="Status: saved 已保存", fg="#065f46")
        dump()

    root = tk.Tk()
    root.title(args.title)
    if args.topmost:
        root.attributes("-topmost", True)
    root.geometry("760x560+120+80")
    root.configure(bg="#f4f5f7")
    try:
        ttk.Style(root).theme_use("vista")
    except Exception:
        pass

    tk.Label(root, text="CU-LENS TESTBED  ·  订单录入", font=("Segoe UI", 16, "bold"),
             bg="#f4f5f7", fg="#1f2937").pack(pady=(12, 2))
    tk.Label(root, text="这是一个自测窗口。所有控件只在本窗口内活动。",
             font=("Segoe UI", 10), bg="#f4f5f7", fg="#4b5563").pack(pady=(0, 10))

    form = ttk.Frame(root, padding=12)
    form.pack(fill="x", padx=24)
    ttk.Label(form, text="姓名 Name").grid(row=0, column=0, sticky="w", pady=6)
    name = ttk.Entry(form, width=34)
    name.grid(row=0, column=1, sticky="we", padx=10, pady=6)
    name.insert(0, "张三")
    ttk.Label(form, text="邮箱 Email").grid(row=1, column=0, sticky="w", pady=6)
    email = ttk.Entry(form, width=34)
    email.grid(row=1, column=1, sticky="we", padx=10, pady=6)
    email.insert(0, "zhangsan@example.com")
    ttk.Label(form, text="数量 Quantity").grid(row=2, column=0, sticky="w", pady=6)
    qty = ttk.Spinbox(form, from_=1, to=99, width=8)
    qty.grid(row=2, column=1, sticky="w", padx=10, pady=6)
    qty.set("2")
    ttk.Label(form, text="配送方式").grid(row=3, column=0, sticky="w", pady=6)
    ship = ttk.Combobox(form, values=["标准 Standard", "加急 Express", "自提 Pickup"], width=22, state="readonly")
    ship.grid(row=3, column=1, sticky="w", padx=10, pady=6)
    ship.set("标准 Standard")
    check_var = tk.BooleanVar(value=False)
    ttk.Checkbutton(form, text="我同意条款 (I agree to the terms)", variable=check_var).grid(
        row=4, column=0, columnspan=2, sticky="w", pady=6)

    frame2 = ttk.Frame(root, padding=12)
    frame2.pack(fill="x", padx=24)
    ttk.Label(frame2, text="备注 Notes").grid(row=0, column=0, sticky="nw")
    notes = tk.Text(frame2, height=4, width=52, font=("Segoe UI", 10))
    notes.grid(row=0, column=1, sticky="we", padx=10)
    notes.insert("1.0", "中文输入测试：请在这里输入「你好，世界」。")
    notes.bind("<KeyRelease>", lambda e: dump({"notes": notes.get("1.0", "end-1c")}))

    buttons = ttk.Frame(root)
    buttons.pack(fill="x", padx=24, pady=12)
    tk.Button(buttons, text="提交订单 Submit", command=on_submit, bg="#2563eb", fg="white",
              font=("Segoe UI", 11, "bold"), padx=18, pady=6, relief="flat").pack(side="left", padx=(0, 12))
    tk.Button(buttons, text="重置 Reset", command=on_reset, bg="#e5e7eb", fg="#111827",
              font=("Segoe UI", 11), padx=18, pady=6, relief="flat").pack(side="left", padx=(0, 12))
    tk.Button(buttons, text="保存并关闭", command=on_save, bg="#10b981", fg="white",
              font=("Segoe UI", 11), padx=18, pady=6, relief="flat").pack(side="left")

    status = tk.Label(root, text="Status: idle 空闲", font=("Consolas", 11),
                      bg="#111827", fg="#d1d5db", anchor="w", padx=12, pady=6)
    status.pack(fill="x", side="bottom")
    dump()
    root.after(300000, root.destroy)
    root.mainloop()


if __name__ == "__main__":
    main()
