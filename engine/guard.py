"""dsh-lens · 安全护栏（PROTOCOL §B guard.py）。

职责：
  * 危险窗口/进程拒绝：任务管理器、注册表、控制台/终端、UAC、系统设置、MMC 等；
  * 热键黑名单：``win+r/l/x/i``、``ctrl+shift+esc``、``ctrl+shift+enter``、
    ``ctrl+alt+del``、``alt+f4``、``ctrl+esc``（策略只能追加，默认项不可移除）；
  * 前台校验辅助（actions 用 ``check_window`` + 自己的前台比较）；
  * 默认策略内置，``<home>/guard.policy.json`` 只能追加（并集），不能移除默认项；
  * 跨应用拖放白名单 ``cross_app_drag_targets``（默认空 = 跨应用 drag 全拒绝）：
    只能追加显式目标（进程，可再限定窗口类/标题）；仅用于 drag 终点；格式非法、
    含未知字段、或条目命中受保护进程/窗口类 → 同样 **fail-closed**；
  * 策略文件存在但读取/解析/类型损坏 → **fail-closed**：拒绝所有动作并说明原因。

``check_window`` / ``check_key`` 返回 ``None``（放行）或
``{"code": "guard_blocked", "message": "...", "detail": {...}}``。
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

POLICY_FILENAME = "guard.policy.json"

# ---------------------------------------------------------------------------
# 默认策略（内置；可被 <home>/guard.policy.json 覆盖对应列表）
# ---------------------------------------------------------------------------

DEFAULT_POLICY = {
    "version": 1,
    "blocked_processes": [
        # 系统管理/诊断
        "taskmgr", "regedit", "mmc", "services", "eventvwr", "devmgmt",
        "diskmgmt", "msconfig", "gpedit", "secpol", "control", "systemsettings",
        # 控制台/终端/远程
        "cmd", "powershell", "powershell_ise", "pwsh", "wt", "windowsterminal",
        "conhost", "openconsole", "bash", "wsl", "wslhost", "ssh", "mstsc",
        # 安全/登录/授权
        "consent", "credwiz", "logonui", "winlogon", "lsass",
        # 系统外壳入口（开始菜单/搜索/输入法候选）：裸 win tap 后可在这里输入并启动
        # 任意程序，属于「启动受保护程序」的入口，必须拦下。explorer 不在此列：
        # 文件对话框/资源管理器是合法目标。
        "startmenuexperiencehost", "searchapp", "searchhost",
        "shellexperiencehost", "textinputhost",
    ],
    "blocked_titles": [
        "任务管理器", "task manager",
        "注册表编辑器", "registry editor",
        "用户账户控制", "user account control",
        "windows 安全", "windows security", "windows 安全中心",
        "本地安全策略", "组策略编辑器",
        "设备管理器", "磁盘管理", "系统配置",
        "命令提示符", "windows powershell", "powershell",
        "windows terminal", "终端管理员",
        "远程桌面连接", "控制面板", "windows 设置", "设置",
    ],
    "blocked_classes": [
        "consolewindowclass",
        "cascadia_hosting_window_class",
        "taskmanagerwindow",
        "regedit_regedit",
        "mmcmainframe",
        "credentialuibroker",
    ],
    "blocked_key_combos": [
        "win+r", "win+l", "win+x", "win+i",
        "ctrl+shift+esc", "ctrl+shift+enter",
        "ctrl+alt+del", "alt+f4",
        # N-06：单组合即可打开开始菜单（再输入即启动任意程序）。
        "ctrl+esc",
    ],
    # 跨应用拖放白名单：默认空 = 跨应用 drag 全部拒绝。
    # 条目可以是进程名字符串（如 "notepad"），或
    # {"process": "notepad", "class": "Notepad", "title": "..."}（class/title 可选）。
    # 只用于 drag 终点落点：起点仍必须在当前前台窗口（或任务栏/桌面外壳）内；
    # 命中白名单的窗口仍要过受保护窗口护栏（blocked_processes/classes/titles）。
    "cross_app_drag_targets": [],
}

_POLICY_KEYS = ("blocked_processes", "blocked_titles", "blocked_classes", "blocked_key_combos")
CROSS_APP_DRAG_KEY = "cross_app_drag_targets"
_CROSS_APP_FIELDS = ("process", "class", "title")

# 组合键规范化的别名（只做等价写法合并，不做安全性判断）。
# 必须与 input.MODIFIER_ALIASES 保持一致（test_security 里有遍历一致性回归测试）；
# 曾经缺 "menu"->"alt" 导致 "menu+f4" 绕过 alt+f4 黑名单。
_COMBO_ALIASES = {
    "control": "ctrl", "ctl": "ctrl",
    "meta": "win", "super": "win", "windows": "win", "cmd": "win",
    "lwin": "win", "rwin": "win",
    "menu": "alt",
    "escape": "esc",
    "delete": "del",
    "return": "enter",
    "spacebar": "space",
    "arrowup": "up", "arrowdown": "down", "arrowleft": "left", "arrowright": "right",
    "pgup": "pageup", "pgdn": "pagedown",
    "prtsc": "printscreen",
}
_MOD_ORDER = {"ctrl": 0, "alt": 1, "shift": 2, "win": 3}


def canonical_combo(combo) -> str:
    """把热键写法规范化：顺序固定 ctrl+alt+shift+win+key，别名合并。

    非法/空串返回空字符串（不抛）。例：``"Win + R" -> "win+r"``，
    ``"Control+Shift+Escape" -> "ctrl+shift+esc"``。
    """
    if not isinstance(combo, str):
        return ""
    parts = [p.strip().lower() for p in combo.split("+")]
    parts = [p for p in parts if p]
    if not parts:
        return ""
    mods = []
    keys = []
    for part in parts:
        alias = _COMBO_ALIASES.get(part, part)
        if alias in _MOD_ORDER:
            if alias not in mods:
                mods.append(alias)
        else:
            keys.append(alias)
    mods.sort(key=lambda m: _MOD_ORDER[m])
    return "+".join(mods + keys)


def _combo_parts(combo):
    """规范化后的组合键 -> (修饰键集合, 主键串)。空串/裸修饰键时主键串为空。"""
    canon = canonical_combo(combo)
    toks = canon.split("+") if canon else []
    mods = set(t for t in toks if t in _MOD_ORDER)
    key = "+".join(t for t in toks if t not in _MOD_ORDER)
    return canon, mods, key


def _normalize_process(name) -> str:
    if name is None:
        return ""
    text = str(name).strip().lower().replace("\\", "/")
    if "/" in text:
        text = text.rsplit("/", 1)[-1]
    if text.endswith(".exe"):
        text = text[:-4]
    return text


def _normalize_class(name) -> str:
    return str(name).strip().lower() if name is not None else ""


def _normalize_title(title) -> str:
    if title is None:
        return ""
    return re.sub(r"\s+", " ", str(title)).strip().lower()


def _normalize_cross_app_entry(item) -> dict:
    """校验并规范化一条 cross_app_drag_targets 条目；非法抛 ValueError。

    支持两种写法：
      * 字符串：进程名（如 "notepad.exe" / "C:\\...\\notepad.exe"）；
      * 对象：{"process": "...", "class": "...", "title": "..."}（class/title 可选，
        **未知字段直接判非法**——避免写错字段名被静默当成更宽的条件）。
    不提供任何通配符/正则；进程必须存在且不能是 "*"。
    """
    if isinstance(item, str):
        entry = {"process": item}
    elif isinstance(item, dict):
        unknown = [k for k in item if k not in _CROSS_APP_FIELDS]
        if unknown:
            raise ValueError(f"含未知字段 {sorted(unknown)!r}（只允许 process/class/title）")
        entry = item
    else:
        raise ValueError(f"必须是进程名符串或对象，收到 {type(item).__name__}")
    proc_raw = entry.get("process")
    if not isinstance(proc_raw, str) or not proc_raw.strip():
        raise ValueError("缺少非空字符串字段 process")
    proc = _normalize_process(proc_raw)
    if not proc or "*" in proc:
        raise ValueError(f"process {proc_raw!r} 不合法（不能为空或含通配符 *）")
    out = {"process": proc}
    for key, normalizer in (("class", _normalize_class), ("title", _normalize_title)):
        if key in entry and entry[key] is not None:
            raw = entry[key]
            if not isinstance(raw, str) or not raw.strip():
                raise ValueError(f"{key} 必须是非空字符串")
            norm = normalizer(raw)
            if not norm or (key == "class" and "*" in norm):
                raise ValueError(f"{key} {raw!r} 不合法（不能为空或通配符）")
            out[key] = norm
    return out


def _title_matches(title_n, entry_norm) -> bool:
    """标题匹配口径与 check_window 的 blocked_titles 一致：短词精确，长词包含。"""
    if not title_n or not entry_norm:
        return False
    return (title_n == entry_norm) if len(entry_norm) <= 4 else (entry_norm in title_n)


def _walk_window(win):
    """从 dict / 对象 / 其它形态里提取 (title, process, class, hwnd)。"""
    title = proc = cls = hwnd = None
    if win is None:
        return title, proc, cls, hwnd

    def _pick(*names):
        if isinstance(win, dict):
            for key in names:
                if key in win and win[key] not in (None, ""):
                    return win[key]
            return None
        for key in names:
            try:
                val = getattr(win, key)
            except Exception:
                continue
            if val not in (None, ""):
                return val
        return None

    title = _pick("title", "window_title", "name")
    proc = _pick("process", "process_name", "exe", "processName")
    cls = _pick("class", "class_name", "cls", "className")
    hwnd = _pick("hwnd", "handle", "id")
    return title, proc, cls, hwnd


class Policy:
    """护栏策略。``load(home)`` 读取覆盖文件；损坏时 fail-closed。"""

    def __init__(self, data=None, source="default", path=None, problem=None, notes=None):
        data = data or {}
        self.source = source
        self.path = str(path) if path else None
        self.problem = problem
        self.notes = list(notes or [])
        self.broken = bool(problem)
        self.blocked_processes = {_normalize_process(x) for x in data.get("blocked_processes", [])
                                  if _normalize_process(x)}
        self.blocked_titles = [(_normalize_title(x), _normalize_title(x)) for x in
                               data.get("blocked_titles", []) if _normalize_title(x)]
        self.blocked_classes = {_normalize_class(x) for x in data.get("blocked_classes", [])
                                if _normalize_class(x)}
        self.blocked_key_combos = [canonical_combo(x) for x in data.get("blocked_key_combos", [])]
        self.blocked_key_combos = [c for c in self.blocked_key_combos if c]
        self.cross_app_drag_targets = []
        raw_targets = data.get(CROSS_APP_DRAG_KEY, [])
        if isinstance(raw_targets, list):
            for item in raw_targets:
                try:
                    self.cross_app_drag_targets.append(_normalize_cross_app_entry(item))
                except Exception:
                    continue
        # 供 check_key 做“修饰键超集”判断
        self._blocked_key_parts = []
        for combo in self.blocked_key_combos:
            mods = set(t for t in combo.split("+") if t in _MOD_ORDER)
            key = "+".join(t for t in combo.split("+") if t not in _MOD_ORDER)
            self._blocked_key_parts.append((mods, key, combo))

    # -- 构造 ------------------------------------------------------------------

    @classmethod
    def default(cls) -> "Policy":
        return cls(DEFAULT_POLICY, source="default")

    @classmethod
    def load(cls, home=None, path=None) -> "Policy":
        """读取 ``<home>/guard.policy.json``（或显式 path）。

        文件不存在 → 内置默认策略；存在但读取/解析/字段类型损坏 →
        fail-closed（``broken=True``，所有检查都拒绝）。
        """
        override = path or os.environ.get("CU_LENS_GUARD_POLICY")
        policy_path = Path(override) if override else (
            (Path(home) / POLICY_FILENAME) if home is not None else None
        )
        if policy_path is None:
            return cls.default()
        try:
            exists = policy_path.exists()
            is_file = policy_path.is_file()
        except OSError as exc:
            problem = (f"护栏策略路径无法访问（{exc}）。已按 fail-closed 拒绝所有键鼠动作；"
                       f"请检查 {policy_path}")
            return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
        if not exists:
            return cls.default()
        if not is_file:
            problem = (f"护栏策略路径存在但不是普通文件：{policy_path}。"
                       f"已按 fail-closed 拒绝所有键鼠动作；请修复或删除。")
            return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
        try:
            raw = policy_path.read_text(encoding="utf-8-sig")
        except Exception as exc:
            problem = (f"护栏策略文件无法读取（{exc}）。已按 fail-closed 拒绝所有键鼠动作；"
                       f"请修复或删除：{policy_path}")
            return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
        try:
            data = json.loads(raw)
        except Exception as exc:
            problem = (f"护栏策略文件不是合法 JSON（{exc}）。已按 fail-closed 拒绝所有键鼠动作；"
                       f"请修复或删除：{policy_path}")
            return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
        if not isinstance(data, dict):
            problem = (f"护栏策略文件顶层必须是 JSON 对象，当前是 {type(data).__name__}。"
                       f"已按 fail-closed 拒绝所有键鼠动作；请修复：{policy_path}")
            return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
        merged = {k: list(DEFAULT_POLICY[k]) for k in _POLICY_KEYS}
        merged[CROSS_APP_DRAG_KEY] = list(DEFAULT_POLICY.get(CROSS_APP_DRAG_KEY, []))
        notes = []
        for key in _POLICY_KEYS:
            if key not in data:
                continue
            value = data[key]
            if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
                problem = (f"护栏策略字段 {key} 必须是字符串数组，实际是 {type(value).__name__}。"
                           f"已按 fail-closed 拒绝所有键鼠动作；请修复：{policy_path}")
                return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
            cleaned = []
            for item in value:
                item = item.strip()
                if not item:
                    if key == "blocked_key_combos":
                        problem = (f"护栏策略 {key} 含空字符串，无法解析。"
                                   f"已按 fail-closed 拒绝所有键鼠动作；请修复：{policy_path}")
                        return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
                    notes.append(f"{key} 中的空字符串已忽略")
                    continue
                cleaned.append(item)
            if key == "blocked_key_combos":
                # 每条必须规范化成功且含一个非修饰键主键，否则 fail-closed。
                bad = [x for x in cleaned if not _combo_parts(x)[2]]
                if bad:
                    problem = (f"护栏策略 blocked_key_combos 含无法解析的写法 {bad!r}"
                               f"（每条必须含一个非修饰键主键，如 ctrl+q）。"
                               f"已按 fail-closed 拒绝所有键鼠动作；请修复：{policy_path}")
                    return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
                # 与内置默认取并集（不再整表替换）：写一条自定义黑名单不会丢掉
                # win+r / alt+f4 等默认项。
                defaults = list(DEFAULT_POLICY["blocked_key_combos"])
                known = {canonical_combo(x) for x in defaults}
                merged[key] = defaults + [x for x in cleaned if canonical_combo(x) not in known]
                notes.append(f"blocked_key_combos 与内置默认并集生效"
                             f"（{len(merged[key])} 条）")
                continue
            # N-03：进程/标题/窗口类黑名单也与内置默认取并集，默认项不可移除。
            # 以前是整表替换：用户只写 {"blocked_processes":["myapp"]} 就会静默
            # 解除 cmd/taskmgr/regedit 的保护。
            defaults = list(DEFAULT_POLICY[key])
            if key == "blocked_processes":
                known = {_normalize_process(x) for x in defaults}
                extra = [x for x in cleaned if _normalize_process(x) not in known]
            elif key == "blocked_classes":
                known = {_normalize_class(x) for x in defaults}
                extra = [x for x in cleaned if _normalize_class(x) not in known]
            else:  # blocked_titles
                known = {_normalize_title(x) for x in defaults}
                extra = [x for x in cleaned if _normalize_title(x) not in known]
            merged[key] = defaults + extra
            notes.append(f"{key} 与内置默认并集生效（{len(merged[key])} 条）")
        if CROSS_APP_DRAG_KEY in data:
            value = data[CROSS_APP_DRAG_KEY]
            if not isinstance(value, list):
                problem = (f"护栏策略字段 {CROSS_APP_DRAG_KEY} 必须是数组（进程名或 "
                           f"{{process,class,title}} 对象），实际是 {type(value).__name__}。"
                           f"已按 fail-closed 拒绝所有键鼠动作；请修复：{policy_path}")
                return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
            cleaned_entries = []
            for idx, item in enumerate(value):
                try:
                    cleaned_entries.append(_normalize_cross_app_entry(item))
                except Exception as exc:
                    problem = (f"护栏策略 {CROSS_APP_DRAG_KEY}[{idx}] 不合法：{exc}。"
                               f"已按 fail-closed 拒绝所有键鼠动作；请修复：{policy_path}")
                    return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
            merged[CROSS_APP_DRAG_KEY] = (list(DEFAULT_POLICY.get(CROSS_APP_DRAG_KEY, []))
                                          + cleaned_entries)
            notes.append(f"{CROSS_APP_DRAG_KEY} 跨应用拖放白名单已配置（{len(cleaned_entries)} 条；"
                         f"仅放行 drag 终点，且仍受受保护窗口护栏约束）")
        else:
            notes.append(f"{CROSS_APP_DRAG_KEY} 未配置：跨应用拖放仍全部拒绝")
        # 白名单不允许把受保护窗口列为跨应用落点：写错配置直接 fail-closed，
        # 避免用户以为放行了、实际被护栏拦住或在两层之间产生歧义。
        blocked_procs = {_normalize_process(x) for x in merged["blocked_processes"]}
        blocked_classes = {_normalize_class(x) for x in merged["blocked_classes"]}
        for entry in merged[CROSS_APP_DRAG_KEY]:
            if entry["process"] in blocked_procs:
                problem = (f"护栏策略 {CROSS_APP_DRAG_KEY} 含受保护进程 {entry['process']!r}，"
                           f"不允许作为跨应用拖放目标。已按 fail-closed 拒绝所有键鼠动作；"
                           f"请修复：{policy_path}")
                return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
            if entry.get("class") and entry["class"] in blocked_classes:
                problem = (f"护栏策略 {CROSS_APP_DRAG_KEY} 含受保护窗口类 {entry['class']!r}，"
                           f"不允许作为跨应用拖放目标。已按 fail-closed 拒绝所有键鼠动作；"
                           f"请修复：{policy_path}")
                return cls(DEFAULT_POLICY, source="file", path=policy_path, problem=problem)
        unknown = [k for k in data if k not in _POLICY_KEYS and k != CROSS_APP_DRAG_KEY and k != "version"]
        if unknown:
            notes.append(f"忽略未知策略字段：{', '.join(sorted(unknown))}")
        return cls(merged, source="file", path=policy_path, notes=notes)

    # -- 检查 ------------------------------------------------------------------

    def _broken_result(self):
        return {
            "code": "guard_blocked",
            "message": self.problem or "护栏策略不可用，已按 fail-closed 拒绝动作。",
            "detail": {"rule": "policy", "policy_path": self.path},
        }

    def check_window(self, win_info) -> dict | None:
        """检查窗口是否属于受保护窗口。None=放行。"""
        if self.broken:
            return self._broken_result()
        title, proc, cls, hwnd = _walk_window(win_info)
        proc_n = _normalize_process(proc)
        cls_n = _normalize_class(cls)
        title_n = _normalize_title(title)
        if proc_n and proc_n in self.blocked_processes:
            return {
                "code": "guard_blocked",
                "message": (f"已拦截：窗口「{title or '(无标题)'}」属于受保护进程 {proc_n}.exe"
                            f"（任务管理器/注册表/终端/UAC/设置等系统管理窗口禁止自动化操作）。"),
                "detail": {"rule": "process", "process": proc_n, "title": title, "hwnd": hwnd},
            }
        if cls_n and cls_n in self.blocked_classes:
            return {
                "code": "guard_blocked",
                "message": (f"已拦截：窗口「{title or '(无标题)'}」的窗口类 {cls_n} 属于受保护窗口类型，"
                            f"护栏禁止对其执行键鼠动作。"),
                "detail": {"rule": "class", "class": cls_n, "title": title, "hwnd": hwnd},
            }
        for entry, _norm in self.blocked_titles:
            if not title_n or not entry:
                continue
            # 很短的标题（如“设置”）只做精确匹配，避免误伤浏览器标题
            matched = (title_n == entry) if len(entry) <= 4 else (entry in title_n)
            if matched:
                return {
                    "code": "guard_blocked",
                    "message": (f"已拦截：窗口标题「{title}」命中受保护标题「{entry}」，"
                                f"护栏禁止对该窗口执行键鼠动作。"),
                    "detail": {"rule": "title", "title": title, "matched": entry, "hwnd": hwnd},
                }
        return None

    def check_key(self, combo) -> dict | None:
        """检查热键是否在黑名单。None=放行。

        先在 ``canonical_combo`` 里做别名合并（``menu -> alt`` 等），再要求规范化
        结果至少有一个非修饰键主键：裸修饰键 tap（``key:"win"``/``"ctrl"``）会打开
        开始菜单/切换输入法等系统外壳入口，一律拒绝。
        """
        if self.broken:
            return self._broken_result()
        canon, mods, key = _combo_parts(combo)
        if not canon:
            return {
                "code": "guard_blocked",
                "message": (f"热键 {combo!r} 无法解析（规范化结果为空），已拒绝发送。"
                            f"可用写法：ctrl+a / f5 / enter 等。"),
                "detail": {"rule": "key", "combo": str(combo), "reason": "empty"},
            }
        if not key:
            return {
                "code": "guard_blocked",
                "message": (f"已拦截裸修饰键 tap（{combo!r} → {canon}）：单独按修饰键会打开"
                            f"开始菜单/搜索/输入法候选等系统外壳入口，可能被用来启动受保护程序。"
                            f"请改用组合键（如 ctrl+a）或直接点击目标。"),
                "detail": {"rule": "key", "combo": str(combo), "canonical": canon,
                           "reason": "bare_modifier"},
            }
        for blocked_mods, blocked_key, blocked_combo in self._blocked_key_parts:
            if key != blocked_key:
                continue
            # 黑名单组合的修饰键是实际按下的子集 → 同样危险（如 shift+win+r）
            if blocked_mods.issubset(mods):
                return {
                    "code": "guard_blocked",
                    "message": (f"已拦截热键 {combo!r}（规范化 {canon}，命中黑名单 {blocked_combo}）："
                                f"该组合会打开系统管理/安全窗口或关闭程序，护栏禁止发送。"),
                    "detail": {"rule": "key", "combo": str(combo), "canonical": canon,
                               "blocked": blocked_combo},
                }
        return None

    def effective_key_combos(self) -> list:
        """当前生效的键盘黑名单（规范化后的完整列表，含内置默认）。"""
        return list(self.blocked_key_combos)

    def effective_processes(self) -> list:
        """当前生效的进程黑名单（含内置默认，排序后返回）。"""
        return sorted(self.blocked_processes)

    def effective_titles(self) -> list:
        """当前生效的标题黑名单（含内置默认，保持默认顺序在前）。"""
        return [entry for entry, _norm in self.blocked_titles]

    def effective_classes(self) -> list:
        """当前生效的窗口类黑名单（含内置默认，排序后返回）。"""
        return sorted(self.blocked_classes)

    def cross_app_drag_allowed(self, win_info) -> bool:
        """窗口是否命中 ``cross_app_drag_targets`` 白名单（只用于 drag 终点）。

        策略损坏或白名单为空 → False（fail-closed）；拿不到进程名 → False。
        匹配规则：进程名必须命中；条目带 class 时窗口类必须相等；条目带 title 时
        标题按 guard 既有口径匹配（短词精确、长词包含）。
        """
        if self.broken or not self.cross_app_drag_targets:
            return False
        title, proc, cls, hwnd = _walk_window(win_info)
        proc_n = _normalize_process(proc)
        if not proc_n:
            return False
        cls_n = _normalize_class(cls)
        title_n = _normalize_title(title)
        for entry in self.cross_app_drag_targets:
            if entry["process"] != proc_n:
                continue
            if entry.get("class") and entry["class"] != cls_n:
                continue
            if entry.get("title") and not _title_matches(title_n, entry["title"]):
                continue
            return True
        return False

    def effective_cross_app_drag_targets(self) -> list:
        """当前生效的跨应用拖放白名单（规范化条目副本）。"""
        return [dict(entry) for entry in self.cross_app_drag_targets]

    def check_point_info(self, x, y, screen_info=None) -> dict | None:
        """粗校验点击点是否在屏幕/多显示器范围内。None=放行。"""
        if self.broken:
            return self._broken_result()
        try:
            ix, iy = int(x), int(y)
        except Exception:
            return {"code": "guard_blocked",
                    "message": f"坐标不是整数：x={x!r}, y={y!r}",
                    "detail": {"rule": "point"}}
        if screen_info:
            monitors = None
            if isinstance(screen_info, dict):
                monitors = screen_info.get("monitors")
            else:
                monitors = getattr(screen_info, "monitors", None)
            if monitors:
                inside = False
                for mon in monitors:
                    if isinstance(mon, dict):
                        mx, my = mon.get("x", 0), mon.get("y", 0)
                        mw, mh = mon.get("width", 0), mon.get("height", 0)
                    else:
                        mx, my = getattr(mon, "x", 0), getattr(mon, "y", 0)
                        mw, mh = getattr(mon, "width", 0), getattr(mon, "height", 0)
                    if mx <= ix < mx + mw and my <= iy < my + mh:
                        inside = True
                        break
                if not inside:
                    return {
                        "code": "guard_blocked",
                        "message": f"坐标 ({ix},{iy}) 不在任何显示器范围内，已拒绝。",
                        "detail": {"rule": "point", "x": ix, "y": iy},
                    }
            else:
                width = screen_info.get("width") if isinstance(screen_info, dict) else getattr(screen_info, "width", None)
                height = screen_info.get("height") if isinstance(screen_info, dict) else getattr(screen_info, "height", None)
                if width and height and not (0 <= ix < width and 0 <= iy < height):
                    return {
                        "code": "guard_blocked",
                        "message": f"坐标 ({ix},{iy}) 超出屏幕范围 {width}x{height}，已拒绝。",
                        "detail": {"rule": "point", "x": ix, "y": iy},
                    }
        return None

    # -- 展示 ------------------------------------------------------------------

    def to_dict(self) -> dict:
        return {
            "source": self.source,
            "path": self.path,
            "broken": self.broken,
            "problem": self.problem,
            "notes": list(self.notes),
            "blocked_processes": sorted(self.blocked_processes),
            "blocked_titles": [t for t, _ in self.blocked_titles],
            "blocked_classes": sorted(self.blocked_classes),
            "blocked_key_combos": list(self.blocked_key_combos),
            "cross_app_drag_targets": self.effective_cross_app_drag_targets(),
        }


def load_policy(home=None, path=None) -> Policy:
    """便捷函数；等价于 ``Policy.load``。"""
    return Policy.load(home, path)


def check_key_default(combo) -> dict | None:
    """用内置默认策略检查热键（input 后端的黑名单查询接口用）。"""
    return Policy.default().check_key(combo)


__all__ = [
    "DEFAULT_POLICY", "Policy", "load_policy", "canonical_combo", "check_key_default",
    "POLICY_FILENAME", "CROSS_APP_DRAG_KEY",
]
