# Lens 设置面板（DSH 设置页）

> **2026-12-26 新增第四项「说话时屏蔽其他应用声音」（`voiceMuteOthers`，默认 `true`）**：`Ctrl+Alt+Z` 录音期间由 `engine/audio_duck.py` 用 WASAPI 临时静音其他正在出声的应用会话，停止/取消/急停/超时后自动恢复；热键助手通过 `--settings-file` 每次开始录音现读该开关（保存后下一条语音立即生效）。详见 §1 表格与 README §3「全局热键」。
>
> 状态：与 v1.14.0 兼容。离线测试覆盖三档授权、置顶弹窗管理器、设置存储与 HTTP 路由（`node test/settings.test.mjs`）；真机设置页渲染、客户端模块加载、置顶授权弹窗、审批接管与真实打字节奏按 `tools/smoke.md` §11 冒烟。

## 1. 它是什么

在 DSH 的设置弹窗里新增一页 **Lens**（`settings.section` slot，id `cu-lens`，order 60，中/英文文案），提供四项设置，保存到 `<home>/settings.json`，立即生效：

| 设置项 | 取值 | 默认 | 生效方式 |
|---|---|---|---|
| 给 Agent 定的规矩（`rules`） | 多行文本，最多 20000 字 | 空 | 保存后作为动态系统提示段 `dsh-lens-rules`（order 124）注入模型；与其它段冲突时以这里为准 |
| Lens 工具使用授权（`toolAuth`） | `ask`（每次调用都询问）/ `session`（本会话询问一次）/ `allow`（直接允许） | `allow` | 前两档经宿主 `tools/pre-execute` 触发，并由插件的 `approval/request` 监听以**置顶弹窗**（屏幕最上方，独立 Python/tkinter 小窗）确认，无需切回 DSH 页面；允许前不执行。`session` 允许后本会话后续调用不再询问；新会话、DSH 重启或切换档位后重新询问 |
| 打字方式（`typingMode`） | `gradual`（一点一点慢慢打，swift）/ `instant`（一次性全部输入，turbo） | `gradual` | 给 `lens_act`（含紧凑 `lens`）与流程 `type` 步补默认 `pace`；单次调用显式写 `pace` / `cps` 仍优先 |
| 说话时屏蔽其他应用声音（`voiceMuteOthers`） | `true`（录音时静音其他应用，结束恢复）/ `false`（保持其他应用照常出声） | `true` | 每次开始录音时由热键助手现读：`true` 时 WASAPI 会话静音其他正在出声的应用，停止/取消/急停/超时/退出还原；不改系统主音量与系统「通信」设置 |

- 设置面板里授权选项顺序按用户口径：**每次调用都询问 → 本会话询问一次 → 直接允许**（默认 `allow`）。
- `allow` 与 `gradual` 是默认值，即默认行为与未加设置面板前一致（不弹窗）。
- `ask` / `session` 模式下，模型调用 `lens` / `lens_*` 工具前应先向用户说明想做什么、为什么；用户拒绝后不得换其它工具绕过。
- 旧设置兼容：只接受 `ask` / `session` / `allow` 三个枚举值，旧 `settings.json` 里的 `allow` / `ask` 继续有效；未知值读取时回退 `allow`。

## 2. 为什么需要在 profile 根层加一条全局行

DSH 的客户端模块加载器（`dsh-client-modules`）只扫描 **根 Loader entries**（profile `cordis.patch.yml` 顶层的插件行）来发现带 `dsh.client` 的包。预设（`preset-computer-use-lens-full`）里的 `plugins:` 属于 PresetTree，不在根 subtree 链上——只把 Lens 装在预设行里时，`dsh-lens` 的 `lib/client.js` 不会被加载，设置页不会出现在 DSH 设置弹窗里。

因此需要在 profile `cordis.patch.yml` 的**根层**（顶层的 `- insert:` 列表里，不是预设的 `plugins:` 下）额外加一条**仅设置接口**的 Lens 行：

```yaml
- insert:
    - id: cu-lens-settings
      name: 'file:///C:/Users/<user>/.dsh/plugins/dsh-lens/index.js'
      config:
        settingsOnly: true
        home: 'C:/Users/<user>/.dsh/storages/cu-lens'
```

要点：

- `id` 用 `cu-lens-settings`，与预设里的 `cu-lens` 区分（不能重名）；`name` 指向装好的 `dsh-lens/index.js` 绝对路径（正斜杠）；`home` **必须与预设 `cu-lens` 行的 `home` 一致**（默认 `%USERPROFILE%\.dsh\storages\cu-lens`），两条实例共享同一份 `<home>/settings.json`。
- `settingsOnly: true` 的实例只创建设置存储并注册 `/lens/settings` 路由后立即返回：不建引擎、不注册工具、不注入提示、不启热键、不装流程层。真正的 Lens 能力仍由预设里的 `cu-lens` 行提供。
- 两条实例会各自尝试注册 `/lens/settings` 路由；插件用模块级引用计数保证同一个 webServer 上只注册一次，全部卸载时才移除。预设实例也保留了一份兜底注册——**只装预设行、不改 profile 时接口可用，但设置页不会显示**。
- 改 `cordis.patch.yml` 前先备份；改完需重启 DSH 才生效。

## 3. 数据文件与默认值

位置：`<home>/settings.json`（与截图、记忆、审计同一个 home；默认 `%USERPROFILE%\.dsh\storages\cu-lens\settings.json`）。

```json
{
  "rules": "",
  "toolAuth": "allow",
  "typingMode": "gradual",
  "voiceMuteOthers": true
}
```

- 读：文件不存在 → 返回默认值（不告警）；JSON 损坏或读取失败 → 返回默认值并记 warn；未知字段忽略、非法枚举值回退默认。
- 写：先校验补丁（未知字段忽略；空补丁报错；`rules` 必须为字符串且 ≤20000 字；`toolAuth` 只接受 `ask` / `session` / `allow`，`typingMode` 只接受 `gradual` / `instant`，`voiceMuteOthers` 只接受布尔 `true` / `false`），与当前值合并后写临时文件再 `rename` 原子替换；失败返回 `write_failed`，不留下半截文件。
- **是否显式保存过**：`settings.json` 里没有 `typingMode` 键时，不向工具注入打字 `pace`（避免默认值覆盖 profile 里的 `config.speed`）。设置面板第一次保存会写入全部四个键，此后按设置值注入。手改文件只写部分键也同样生效。
- 设置面板保存的是整份四项；直接 POST 支持只带需要修改的键（与当前值合并）。
- 工具授权的本会话授权状态（`session` 档允许过的会话 id）只存在内存中，不写入 `settings.json` 或其它文件。

## 4. 系统提示注入

- 动态段名 `dsh-lens-rules`，order 124（在流程动态段 123 之后），`interpolate:false`，`text` 为函数，每次组装系统提示时实时读设置文件，不需要重启或新会话。
- 有 `rules` 时注入：

  ```text
  ## Lens 设置（来自 Lens 设置面板）

  用户在 Lens 设置面板里给 Agent 定的规矩（请始终遵守；与前面默认说明冲突时，以这里为准）：

  <用户规则原文>
  ```

- `toolAuth === 'ask'` 时追加一段【工具授权】说明：每次调用前屏幕最上方都会弹出置顶授权通知；调用前先用一两句话向用户说明想做什么、为什么要用这些工具；用户拒绝后立即停下，不要换用其它工具或方式硬试、绕过。
- `toolAuth === 'session'` 时追加一段【工具授权】说明：每个会话第一次调用前屏幕最上方都会弹出置顶授权通知，询问是否允许本会话往后使用 Lens 工具；允许后本会话后续调用不再询问；首次调用前先说明想做什么、为什么，拒绝后立即停下、不绕过。
- `rules` 为空且 `toolAuth === 'allow'` 时该段文本为空串，DSH 渲染时自动丢弃空段，不占提示 token。
- 关闭方式：`config.systemPrompt=false` 关掉包括本段在内的全部提示段；`memoryInject=false` / `memoryCard=false` 不影响本段（本段随设置存储存在而注册，空内容等于不存在）。设置只影响提示文本，工具是否可用由授权门与宿主决定。

## 5. 工具授权（三档 + 置顶弹窗）

### 5.1 三档语义

- **`allow`（直接允许，默认）**：模型直接调用 Lens 工具，不询问、不弹窗。
- **`ask`（每次调用都询问）**：每次调用 `lens` / `lens_*` 工具前，在屏幕最上方弹出置顶授权通知，只有一个「允许」按钮；点「允许」仅放行这一次调用，下一次调用再次询问；点「拒绝」或关闭窗口（X / Esc）则本次不执行。
- **`session`（本会话询问一次）**：每个会话第一次调用 `lens` / `lens_*` 工具前，置顶弹窗询问「是否允许本会话往后使用 Lens 工具」；点「允许（本会话不再询问）」后记录该会话 id（仅内存），本会话后续调用不再询问；点「拒绝」本次不执行且不记录；新会话、DSH 重启或设置档位切换后重新询问。
- 会话 id 取 `exec.agent.session.id` 或 `exec.sessionId`，缺失时回退 `config.session ?? 'default'`。
- 档位变化在下一次 Lens 工具调用时被观察到，此时清空已记录的本会话授权并重新按新档位判断。
- 流程层自身发出的 ask（例如 `install` / `rollback` / `retire`、外发 flow 的审批）也走置顶弹窗，但只算**本次确认**：即使当前是 `session` 档，也不会因为同意流程层 ask 而授予本会话 Lens 免问；它们的文案沿用流程层原有的 `reason` / `displayReason`。

### 5.2 触发与接管链路

- **入口一：`tools/pre-execute` 授权门**：先 `await next()`，流程层已经给出 `ask` / `deny` / `cancel` 时原样保留（流程的 `install` / 外发 ask 提示更具体，不会被覆盖）；只有流程层返回 `allow` 且工具名是 `lens` / `lens_*` 时，才按 `toolAuth` 决定放行或返回 `{kind:'ask'}`。`exec.signal.aborted` 时返回 `{kind:'cancel'}`。
- **入口二：`approval/request` 置顶接管**：授权门用 `{ prepend: true, global: true }` 注册 `approval/request` 监听，抢在 DSH 页面审批转发之前处理所有 `lens` / `lens_*` 的审批（含流程层 ask）；非 Lens 工具调用 `next()` 交还原链路。结果映射：允许 → `allowed-once`、拒绝 → `rejected`、取消/中止 → `cancelled`、弹窗失败 → `unavailable`（按拒绝处理，fail-closed）。`session` 类型的 ask 获允许后记录会话 id。
- 宿主 `ApprovalService` 仍照常追加 `approval/asked` 与 `approval/decided` 审计事件；流程层既有的 `approvedCallIds` 与 ask 语义不被破坏。
- **范围**：所有 `lens` 与 `lens_` 前缀工具——经典 12 个 `lens_*`、紧凑 `lens`、`lens_flow` / `lens_flow_<name>`、`lens_harness`、`lens_toolkit`、工作区自造 `lens_ws_*` 等。非 Lens 工具不受影响。
- **安全摘要**：本插件生成的 ask 文案只包含工具名与安全 token/数量（例如 `lens (act)`、`lens_flow (install)`、`lens_act ×3`；token 只接受 `[a-z0-9_-]` 且 ≤32 字符），**不包含模型输入的正文**。流程层 ask 使用其既有 `reason`（与原 DSH 审批一致）。弹窗文案优先中文 `displayReason.zh`，没有时回退 `displayReason.en` / `reason`。
- 宿主没有 `ctx.on` 时只记 warn 并返回空 disposer（工具照常可用，但不会询问）。

### 5.3 置顶弹窗实现（`engine/auth_prompt.py`）

- 独立的 Python 子进程，只用标准库 `tkinter`，不引入第三方依赖。Node 侧 `createTopmostPrompt` 用 `resolvePython(config)`（`pythonPath` / `CU_LENS_PYTHON` / 自动探测到的运行时 Python）启动 `engine/auth_prompt.py`，要求该 Python 带 tkinter（本机已核实 profile 运行时 Python 3.12.14 / Tk 8.6 与系统 Python 3.14.7 / Tk 9.0 都可用）。
- 窗口用 `attributes('-topmost', True)` 并每 700ms 重新置顶 + `lift()`，显示在主屏右上角；卡片上有「Lens」标记、标题、请求说明、备注（如「仅允许这一次；下次调用还会询问。」/「允许后，本会话后续调用不再询问；新会话或重启后会重新询问。」）和「允许」/「拒绝」按钮；关闭 X 或按 Esc = 拒绝；初始焦点在「拒绝」，不会自动允许。
- 协议：Node 通过 stdin 写 UTF-8 JSON `{title, message, note, allowLabel, denyLabel, toolName, kind}`；Python 从 stdout 输出最后一行 `{"decision":"allow"|"deny"}`（环境设 `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8`，`spawn` 带 `windowsHide:true`）。弹窗管理器同一时刻只显示一个窗口（FIFO 排队）；`AbortSignal` 触发或插件卸载时杀掉当前子进程并返回取消。
- 失败处理：找不到 Python、脚本缺失、脚本异常退出、输出无有效 decision、启动抛错等一律让审批失败（`unavailable`，按拒绝处理并记 warn），**不会自动允许，也不会回落到 DSH 页面审批**。
- 自检（不弹窗）：`python engine/auth_prompt.py --check` 输出 `{"ok": true, "python": "...", "tk": "..."}`；不可用时退出码非 0。
- Python 侧会把载荷裁剪到 title ≤80、message ≤4000、note ≤500、allowLabel ≤40、denyLabel ≤20 字符。

## 6. 打字方式（默认 pace）

- 只给满足以下条件的 `type` 动作补 `pace`：`action === 'type'`，且动作里没有显式 `pace`、也没有显式 `cps`。
- 生效位置：
  - `lens_act`（含紧凑 `lens` 的 `tool: act`）：在展开内联目标后给动作副本补 `pace`，不改模型原始输入；`notifyActRecorders` 记录的仍是原始动作。
  - 放权 2.0 流程的 `type` 步：在 `lib/flowExec.js` 里补 `pace`。
- 优先级（从高到低）：单次调用显式 `pace` / `cps` → 设置面板的 `typingMode`（仅当 `settings.json` 显式含该键）→ 引擎/config `speed` 默认。
- 映射：`gradual` → `swift`（逐字稳定）；`instant` → `turbo`（整段一次注入，最快；长文本或慢应用可能丢字）。
- `wait` / `click` / `key` 等其它动作不受影响。

## 7. HTTP 接口 `/lens/settings`

由 Lens 插件通过宿主 `webServer` 注册（`kind:'exact'`、`path:'/lens/settings'`、`auth:'required'`），桌面端 `dsh-app://app` 同源转发并自动带 host cookie，客户端用相对路径 `fetch('/lens/settings', {credentials:'same-origin'})`。

- 权限：`peer.principal.kind` 必须是 `owner`，否则 403 `forbidden`（`owner access required`）。
- `GET`：200 `{ok:true, settings, defaults, limits:{maxRulesChars:20000}}`。
- `POST`：`content-type` 必须为 `application/json`（否则 415 `unsupported_media_type`）；请求体 ≤64 KiB（超过 413 `payload_too_large`）；坏 JSON / 校验失败 400（`bad_request` 或具体校验码）；写盘失败 500 `write_failed`；成功 200 `{ok:true, settings}`。
- 其它方法：405 + `Allow: GET, POST`。
- 响应头：`content-type: application/json; charset=utf-8`、`cache-control: no-store`。
- 宿主没有 `webServer` 服务时安静跳过（仅 warn/不影响 Lens 工具）。

## 8. 配置项

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `settingsOnly` | `false` | 为 `true` 时只创建设置存储并注册 `/lens/settings` 路由，然后返回；不建引擎、不注册工具、不注入提示、不启热键、不装流程层。用于 profile 根层的全局设置页入口。 |

其余配置不受影响。`config.systemPrompt=false` 会关闭设置面板段的提示注入（设置页仍可打开、工具授权门与置顶授权弹窗仍生效）。置顶授权弹窗复用 `resolvePython(config)` 解析出的 Python（`pythonPath` / `CU_LENS_PYTHON` / 自动探测），该 Python 需带 tkinter。

## 9. 客户端（`lib/client.js`）

- `package.json` 增加 `exports["./client"] = "./lib/client.js"` 与 `dsh.client.platform = "web"`；由 DSH 客户端模块加载器加载（需根层 entry，见 §2）。
- 手写 lazy-CJS 格式（`window.__ModuleLoader__.load({id:'dsh-lens', factory(require){...}})`），只 `require('react')`，不引入任何第三方依赖，不 import `@deepseek-ai/*`。
- 注册：`ctx.effect` 注入 `<style id="dsh-lens-settings-style">`（使用 `--dsw-alias-*` / `--dsw-radius-*` 主题变量）；`ctx.locale.register('settings.lens', {zh, en})`；`ctx.slots.inject('settings.section', () => ctx.slots.register({name:'settings.section', id:'cu-lens', order:60, label:()=>t('nav'), inject:()=>({t, api})}, LensSettingsSection))`。
- 页面三态：读取中 / 读取失败（可重试）/ 就绪；规则输入框带字数统计（上限 20000）；授权三档（每次调用都询问 / 本会话询问一次 / 直接允许）与打字两档单选；有未保存修改时提示；保存成功后提示「已保存，立即生效」。
- 错误归一：403 → 无权限；400 → 值不合法；413 → 内容过大；500 → 保存失败；网络异常 → 无法连接设置接口。

## 10. 启用步骤

1. 退出 DSH（确认 Harness/引擎/hotkey_helper 进程已清）。
2. 备份插件目录 `C:\Users\<user>\.dsh\plugins\dsh-lens` 和 profile `C:\Users\<user>\.dsh\profiles\desktop\cordis.patch.yml`。
3. 同步当前版本的插件文件（含 `engine/auth_prompt.py` 等改动）。
4. 若 profile 根层还没有 §2 的 `cu-lens-settings` 全局行，按 §2 添加。
5. 启动 DSH，打开 设置 → 左侧应出现 **Lens**；按 `tools/smoke.md` §11 冒烟（三档授权与置顶弹窗）。
6. 回滚：恢复插件目录与 profile 备份（或删除 `cu-lens-settings` 行），重启 DSH；`<home>/settings.json` 可保留作记录，删除即恢复默认（规则为空、allow、gradual）。

## 11. 安全边界与隐私

- 设置文件只在 `<home>/settings.json`，由 owner 权限的本地 HTTP 接口读写；不写 profile、不发网络、不写日志正文。
- 工具授权摘要不含模型输入文本（见 §5.2）；流程层 ask 沿用其原有 `reason`。
- 置顶弹窗是本地子进程，仅用 Python 标准库 tkinter，只通过 stdin/stdout 交换 JSON，不发网络；失败/异常/无 Python 时按拒绝处理（fail-closed），不自动允许。
- 本会话授权状态只保存在插件进程内存中，不写盘；重启、新会话或切换档位后重新询问。
- `settingsOnly` 实例不创建引擎、不注册工具、不启热键，不安装授权门/弹窗。
- 客户端模块通过 DSH 加载器加载，仅依赖 `react`；样式只用主题 CSS 变量，不执行外部资源。
- 规则文本最终会进入系统提示，属于用户自己写的指令；插件只做原文注入与长度上限（20000 字），不做内容过滤。

## 12. 测试

```bash
node test/settings.test.mjs
# 期望末行：RESULT settings pass=34 fail=0

python -m unittest discover -s test-engine -p "test_auth_prompt.py"
# 期望：Ran 5 tests ... OK

python engine/auth_prompt.py --check
# 期望：{"ok": true, "python": "...", "tk": "..."}
```

`test/settings.test.mjs` 为纯离线测试（mock host + fake engine + 假 webServer + 假子进程），覆盖 34 例：

- 设置归一化/校验（含 `session`、拒绝非法值）、store 默认/写入/读取/坏 JSON/部分键显式/写失败临时文件清理/缺 home 报错；
- 工具名判定、安全摘要与 ask/session 文案、`classifyToolAskRequest` / `buildTopmostPromptPayload`（确认不泄露模型输入正文）、`sessionIdForExec`、打字 pace 映射与注入（显式 pace/cps 优先、未显式保存时不注入）；
- 授权门：allow / ask / session（每会话首次、同意后免问、拒绝不记、新会话再问、切档清空）/ 非 lens 工具放行 / 先 next 保留流程 ask 与 deny / 无 `ctx.on`；
- `approval/request` 接管：注册选项 `{prepend:true, global:true}`、非 lens 交给 next、流程 ask 也走置顶弹窗、弹窗抛错→`unavailable`+warn、已中止→`cancelled`、runner 返回 cancel；
- `createTopmostPrompt`：spawn 参数、stdin JSON、解析 allow/deny、FIFO 排队、abort/dispose 杀进程、异常退出/无 Python/缺脚本 reject；
- HTTP handler：GET/POST、403/415/413/400/500/405、并发部分合并、非法值不落盘；
- 路由：`ctx.inject` 引用计数共享与释放、`ctx.get('webServer')` 回退、无 webServer 安静跳过；
- `settingsOnly` 实例：零工具、零提示、零监听、零引擎、卸路由；
- 双实例（全局 + 预设）共享路由与 `settings.json`；
- 规则段动态更新、`toolAuth=ask` / `session` 说明、`systemPrompt=false` 关闭；
- 授权门集成（同意/拒绝/allow/非 lens）、`lens_act` 与流程 `type` 步的 pace 注入；
- `lib/client.js` 包结构、中英字典（含三档授权文案）、slot 注册与 api 请求（含网络失败）。

`test-engine/test_auth_prompt.py` 覆盖 5 例：payload 解析、字段别名、BOM、非法输入报错、裁剪上限与 `--check` 的 tkinter 检查。

全量实测：`node tools/run_tests.mjs` 跑 7 个 Node 套件（plugin 95、harness 11、toolkits 15、hotkeys 58、flows 98、settings 34、guardrails 11，合计 **322/0**）与 Python 引擎单测（**Ran 729 tests OK（skipped=1）**）。

`node test/guardrails.test.mjs` 会对新增 JS/MJS 做 `node --check` 并核对 `package.json` 测试接线；`npm test` / `node tools/run_tests.mjs --only node` 已串接本套件。

## 13. 未验证项（真机）

- 真实 DSH 设置弹窗中「Lens」页的渲染、三档授权单选与中英文文案；
- DSH 客户端模块加载器通过根层 `cu-lens-settings` 全局行发现并加载 `lib/client.js`；
- 真实 DSH 中 `approval/request` 的 `{prepend:true, global:true}` 监听是否确实先于 DSH 页面审批转发生效（含流程层 ask 也走置顶弹窗）；
- 置顶授权弹窗在所有窗口上方显示、不误点自动允许（X/Esc=拒绝）、位置/多显示器表现、FIFO 排队、取消/卸载时杀子进程；
- `ask` 每次弹窗、`session` 首次同意后免问/拒绝再问/新会话再问/切档清空、`allow` 不弹窗；
- 置顶弹窗失败（无 Python/缺脚本/tkinter 不可用）时按拒绝处理且不回落到 DSH 页面；
- 真实 `lens_act` 与流程 `type` 在 `instant` / `gradual` 下的输入节奏；
- `settingsOnly` 全局行与预设 `cu-lens` 行共存时的路由注册/卸载、无重复引擎与热键。

以上需在装机并打开/重启 DSH 后按 `tools/smoke.md` §11 实测。
