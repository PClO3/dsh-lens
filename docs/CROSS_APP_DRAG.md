# 跨应用拖放（cross_app_drag_targets）

> 适用版本：v1.8.4（在 v1.8.3 基础上新增，默认行为不变：跨应用拖放仍拒绝）

## 这是什么

dsh-lens 的 `drag` 动作现在支持**跨应用拖放**，例如把文件从资源管理器拖进微信 / 浏览器上传区 / VS Code / 记事本，但这**不是默认开放**的：只有在用户自己的护栏策略文件里把目标应用写进 `cross_app_drag_targets` 白名单，才允许 `drag` 的**终点**落到那个应用窗口上。

白名单由**用户**在本机 `<home>/guard.policy.json`（默认 `%USERPROFILE%\.dsh\storages\cu-lens\guard.policy.json`，或插件配置项 `guardPolicyPath` 指向的文件）里配置；模型/Agent 不能通过动作参数开关，也不能通过工作区 `.lens/` 文件修改它。

## 配置示例

在 `guard.policy.json` 里加一个 `cross_app_drag_targets` 数组（可以和原有四张黑名单字段同时存在）：

```json
{
  "cross_app_drag_targets": [
    "notepad",
    {"process": "WeChat", "class": "WeChatMainWndForPC"},
    {"process": "msedge", "title": "文件上传"},
    {"process": "Code", "class": "Chrome_WidgetWin_1"}
  ]
}
```

- 条目可以是**进程名字符串**（`notepad` / `notepad.exe` / 完整路径都按同一规则规范化：取基名、去掉 `.exe`、转小写）；
- 也可以是对象 `{"process": "...", "class": "...", "title": "..."}`：`process` 必填；`class` / `title` 可选，用来收窄匹配范围；
- 只允许出现 `process` / `class` / `title` 三个字段，**多写/写错字段名（如 `clss`）会直接按策略损坏 fail-closed**，避免写错字段被静默当成更宽的条件；
- `class` 按窗口类名精确匹配（大小写不敏感）；`title` 与黑名单标题匹配口径一致：规范化空白/大小写，短词（≤4 字符）精确匹配、长词包含匹配；
- 不支持通配符/正则；`process` 不能为空或含 `*`；
- 白名单是**追加**语义（内置默认是空数组 = 跨应用拖放全拒绝）；写 `[]` 等于关闭跨应用拖放；
- 如果条目命中受保护进程/受保护窗口类（如 `cmd`、`taskmgr`、`ConsoleWindowClass`），**整份策略按 fail-closed 拒绝所有键鼠动作**并给出原因，而不是静默忽略。

修改策略文件后引擎会在下一次加载策略时生效（引擎进程内按 ctx 缓存策略；不确定时可重启 DSH 或新开会话）。

## 用法

模型侧写法与普通 `drag` 完全一样，只是终点可以落在白名单应用的可见窗口上：

```json
{"action": "drag", "from": {"x": 120, "y": 300}, "to": {"x": 1500, "y": 700}, "duration_ms": 400}
```

前提与普通操作一致：**拖拽起点所在的源窗口必须在当前前台**（可以先用 `lens_act` 的 `focus_window` 切到资源管理器，或让用户手动切前台）；目标应用窗口的落点必须在屏幕上**可见**且没有被别的窗口挡住（`WindowFromPoint` 命中的顶层窗口才作数）。

## 安全边界（没有放宽的部分）

1. **默认拒绝**：白名单为空（默认）或策略文件不存在时，跨应用拖放的行为与 v1.8.3 完全一致：`foreground_required`，不发送任何键鼠事件。
2. **起点仍严格**：`drag` 起点必须在前台窗口 pid 内，或者是系统外壳表面（任务栏/桌面，且必须 class + explorer 进程双条件）；即使起点落在白名单应用的后台窗口上也会拒绝，必须先 `focus_window` 把源窗口切到前台。
3. **白名单只管 drag 终点**：`click` / `double_click` / `right_click` / `scroll` 落在白名单应用的后台窗口上仍然拒绝（`foreground_required`）。
4. **受保护窗口永远拦**：每个落点窗口（包括白名单目标、外壳表面）都必须通过 `guard.check_window`；任务管理器、终端、注册表、UAC、系统设置等受保护进程/标题/窗口类照旧返回 `guard_blocked`。
5. **注入前 TOCTOU 检查仍在**：`drag` 等指针动作注入前会重读前台 hwnd，与护栏阶段不一致就拒绝。
6. **松手前复核（pre-drop）**：真实输入后端在光标移动到终点、左键仍按下时，会再调用一次落点校验（`_verify_drop_point` → 同一套落点规则 + 护栏 + 白名单）。如果这时落点窗口变成了未授权应用或受保护窗口，会**先尝试把光标移回起点再松开左键**（移回失败则尽力发送 Esc 取消拖放），返回 `ok:false, refused:true`，不会把内容 drop 到未授权窗口。对应错误 `detail.phase = "pre_drop"`。
7. **策略损坏 fail-closed**：策略文件读取/JSON 解析/字段类型/白名单条目不合法时，`broken=True`，所有检查都拒绝（含 `check_window` / `check_key` / 落点校验），行为与原有黑名单损坏时一致。
8. **白名单只读用户策略**：`cross_app_drag_targets` 只从 `guardPolicyPath` 或 `<home>/guard.policy.json` 读取；工作区 `.lens/HARNESS.md`、`.lens/tools/*.json`、`lens_toolkit` 都**没有入口**改它。动作参数里也没有 `allow_cross_app` 之类的开关，模型不能给自己扩权。
9. **沙箱/测试后门**：
   - 插件给引擎传环境变量时会**主动删除 `CU_LENS_FAKE_INPUT`**，避免外部环境残留测试开关让真实桌面动作被静默降级为假后端（验证脚本直接拉起引擎时不受影响）；`CU_LENS_FAKE_INPUT=1` 仍只用于测试/离屏验证（跳过窗口层校验、不发真实键鼠）。
   - 工作区自造工具（`lens_ws_*`）仍只通过 DSH `ctx.shell` + 会话 `sandboxPolicy` 执行，沙箱/策略服务缺失时 fail-closed；护栏与白名单仍只认本机用户目录下的策略文件。
   - 建议**不要把 `home` 或 `guardPolicyPath` 指到会话工作区内部**：DSH 的 `workspace-write` 沙箱允许 Agent 写工作区文件，策略文件落在工作区里就等于把「用户许可」交给 Agent 可写的文件。默认 `%USERPROFILE%\.dsh\storages\cu-lens\` 在用户目录下，不在普通项目工作区里。
10. **审计**：成功/拒绝/松手前取消都会按原有流程写入 `<home>/audit/YYYY-MM-DD.jsonl`；被拒绝时不会出现假成功。

## 已知限制

- 目标窗口若是管理员/提权窗口，普通权限的 `SendInput` 会被 UIPI 拦截（`input_blocked`）；不要为此以管理员身份运行 DSH。
- 目标窗口最小化/被完全遮挡时无法作为落点（`WindowFromPoint` 只会拿到遮挡它的窗口，通常会被判为未授权）。
- 资源管理器拖拽由 OLE 拖放实现，实际能否 drop 取决于源应用/目标应用是否接受该数据格式；本改动只放开「落点窗口校验」，不改变拖拽协议本身。
- 从任务栏/桌面外壳开始拖到白名单应用是允许的（起点是外壳表面、终点命中白名单）。
- 目前没有按文件扩展名/内容限制白名单目标的粒度；白名单粒度到进程/窗口类/标题。

## Windows 实机验收清单

1. 在 `<home>/guard.policy.json` 写入 `{"cross_app_drag_targets": ["notepad"]}`（`<home>` 可由 `lens_status` 的 `home` 字段确认，默认 `%USERPROFILE%\.dsh\storages\cu-lens`）。
2. 新建 `lens_status`：`guard.cross_app_drag_targets` 应包含 `{"process":"notepad"}`，`guard.broken:false`。
3. 打开记事本和资源管理器（资源管理器在前台，或先 `lens_act` `focus_window` 切到资源管理器），屏幕上一个文件图标和记事本窗口同时可见。
4. 让模型执行 `lens_act`：`{"actions":[{"action":"drag","from":{"x":文件图标坐标},"to":{"x":记事本窗口内坐标}}]}`（建议先 `lens_screenshot` 确认坐标/编号，`duration_ms` 300–600）。
5. 期望：回执 `ok:true`、`refused:false`；记事本里出现拖入文件的内容/文件名（看目标应用对文件拖入的支持）；资源管理器不出现异常选中状态。
6. 把白名单删到 `[]` 或删掉 `cross_app_drag_targets`，重复第 4 步：应 `ok:false, refused:true, error.code:"foreground_required"`，提示「不在跨应用拖放白名单中」，且**没有鼠标事件**（可看审计日志）。
7. 白名单只写 `{"process":"notepad","class":"WrongClass"}`：重复第 4 步应被拒绝（class 不匹配）。
8. 白名单写 `["cmd"]`：`lens_status` 应显示 `guard.broken:true`，任何 `lens_act` 返回 `guard_blocked`（fail-closed），修复策略文件后恢复。
9. 白名单 `["notepad"]`，尝试把终点拖到任务管理器/终端窗口：应 `guard_blocked`，不 drop。
10. （TOCTOU/松手前取消，较难手工构造）可在拖拽中途让目标窗口被别的窗口盖住；期望回执 `refused:true`，错误含「松手前复核」，光标回到起点，未 drop 到遮挡窗口。源码单测已覆盖该路径：`test-engine/test_security.py::TestCrossAppDrag::test_cross_app_drag_pre_drop_target_swapped_aborts`。

## 回滚

- 只想关闭跨应用拖放：把 `cross_app_drag_targets` 改成 `[]` 或删除该字段（其余黑名单不受影响）。
- 完全回滚功能：还原 `engine/guard.py`、`engine/actions.py`、`engine/input.py`、`engine/probe.py`、`lib/config.js` 与相关测试/文档（见交付的 `.patch`）。
