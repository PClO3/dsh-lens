# dsh-cu-lens

**一句话：给 DSH 模型一副「看屏幕的透镜」和一双「点得准的手」——像素截图 + Windows 内置 OCR + 视觉编号（SoM），不读 UIA / MSAA / 可访问性树。**

English: a UIA-free computer-use plugin for DeepSeek Harness. It sees pixels (screenshots + Windows OCR + classic CV), numbers what it sees, and drives the mouse and keyboard with `SendInput`.

> 当前状态：**v1.8.3（2026-12-19）**——在 v1.7.0 的工作区约定热加载（`.lens/HARNESS.md` + `lens_harness`）与全工具预设模板（`presets/lens-full.patch.yml`）基础上，新增工作区 `.lens/tools/*.json` 自造工具热注册/注销（`lens_toolkit`，执行走 DSH shell + 会话沙箱）。与 `dsh-cu-n1`（UIA 路线）**能力对标、实现路线不同**。测试与验证方式见 §10；本文不写未验证的性能承诺。

---

## 1. 为什么走「视觉路线」

| 做法 | 好处 | 代价 |
|---|---|---|
| 截图 + OCR + CV 找目标 | 所见即所得：Web、Electron、自绘、Qt、游戏 UI 只要像素在屏幕上就能看 | 纯图标、无文字控件容易漏；OCR 对小字/艺术字不稳 |
| 不读可访问性树 | 不受 UIA 树裁剪、跨进程权限、沙箱策略影响 | 没有语义（角色/禁用态/勾选态），只有像素和文字 |
| 编号 + 坐标双通道 | 模型可以点编号、按文字找，也可以直接给屏幕坐标 | 编号是启发式的，不保证每个控件都被框到 |

它不是 UIA 路线的替代品，而是另一条互补路线：**UIA 擅长语义精确和后台枚举，视觉路线擅长「屏幕上长什么样就点什么样」**。

---

## 2. 与 UIA 路线的差异

| 维度 | UIA 路线（`dsh-cu-n1` 方向） | 本插件（视觉 / OCR 路线） |
|---|---|---|
| 看得见什么 | UIA 树枚举出的可交互元素 | 像素截图 + OCR 词/行 + CV 控件矩形 |
| 编号来源 | 可访问性元素中心 | OCR 行/词中心 + CV 候选框中心 |
| 按名字点 | UIA `Name` 匹配 | OCR 文本归一化匹配（去空格、大小写、全半角），按词级拼框 |
| 窗口信息 | UIA 窗口元素 | Win32 `EnumWindows` / `GetWindowRect`，只用于定位，不枚举子控件 |
| 输入 | `SendInput`，带 UIA 点命中预检 | `SendInput` + 光标回读自检（无预检） |
| 天然强项 | 语义精确；可枚举后台/视口外元素 | 所见即所得；跨框架统一；不受 UIA 树裁剪影响 |
| 天然短板 | Web/自绘窗口枚举不到；沙箱里树可能被压缩 | 纯图标、无文字控件；OCR 小字/艺术字误差 |

---

## 3. 十三个工具速查

注册名统一用 `lens_*`，**不与已安装的 `dsh-cu-n1` 的 `cu_*` 撞名**，两个插件可以同时安装。工具参数为 snake_case；完整 schema 以工具说明为准。

| 工具名 | 作用 | 关键参数 |
|---|---|---|
| `lens_screenshot` | 截当前前台窗口（默认）、全屏、指定窗口或任务栏；返回 PNG、控件清单、OCR 文本清单与可点编号。可选 `anchors`：按上一张截图里的框做视觉锚点复查。 | `target`、`window_title_contains` / `window_hwnd` / `window_pid`、`region`、`marks`、`ocr`、`max_width`、`include_chrome`、`settle_ms`、`anchors` |
| `lens_act` | 执行 1–20 个动作：`click` / `double_click` / `right_click` / `move` / `drag` / `type` / `key` / `scroll` / `focus_window`。目标六选一：`mark` / `find` / `x,y` / `ix,iy` / `anchor` / `image`。失败批次会附一条提示：稳定规律可用 `lens_remember kind=pitfall` 记下（整批只提示一次，成功的批次不提示）。 | `actions`、`stop_on_error`、`settle_ms`、`expect`、`foreground_required` |
| `lens_probe` | 只读查询，不回图：`windows` / `processes` / `screen` / `pixel` / `pixel_region` / `ocr` / `find` / `controls` / `image`（图片模板定位）/ `file` / `dir` / `clipboard` / `status`。 | `kind` 加对应参数（如 `x`/`y`、`path`、`query`、`region`、`box`） |
| `lens_wait` | 等条件成立：`text`（出现/消失）、`window`（出现/消失/标题含）、`pixel`（某点颜色）、`change`（区域变化）、`file`（出现/消失）、`time`、`stable`（画面静止）。 | `condition`、`timeout_ms`（必填，1..`waitMaxMs`，默认上限 1200000）、`interval_ms` 及条件参数 |
| `lens_vis` | 画面比对的会话/全局开关与状态；优先级：环境变量 `CU_LENS_VIS` > 会话 > 全局 > 默认。 | `action`（`on`/`off`/`status`）、`scope`（`session`/`all`） |
| `lens_hear` | 听**电脑正在播放的声音**（系统混音环回，不是麦克风）并转成文字，走 DeepSeek ASR（不用 Windows 自带听写）。默认先等声音出现，听到后录到静音自动停；先删录音再返回文本。 | `seconds`（≤600，默认 30；超 120 秒自动切片）、`wait`、`wait_timeout_ms`、`silence_ms`、`min_ms`、`threshold_db`、`device`、`keep`、`devices` |
| `lens_remember` | 记一条带类型、来源和有效期的经验。重复文本自动合并；`topic` 相同的新条目自动取代旧条目。 | `text`（必填，≤2000 字）、`kind`（8 种，默认 `note`）、`scope`、`tags`、`topic`、`supersedes`（≤8 个 id）、`ttl_days`（1..3650）、`valid_from`（ISO 8601，事实开始成立的时间，可写过去）、`valid_until`（ISO 8601）、`wrong`/`right`（`misconception` 必填，各 1–500 字）、`trigger`、`confidence`（0..1）、`source`（`user`/`tool`/`observation`/`inferred`，默认 `tool`）、`evidence_note` |
| `lens_recall` | 按关键词召回记忆，返回类型、状态、时间与相关度；默认只返回 `active` + `stale`。 | `query`、`scope`、`kind`、`status`（`active`/`stale`/`expired`/`retired`）、`include_expired`、`limit`（默认 10，范围 1..100，Node 与引擎一致）、`useful` |
| `lens_forget` | 按 id 硬删除一条记忆，不可恢复。 | `id` |
| `lens_memory` | 维护记忆库：`status` 看总数/状态/类型与卡片路径；`maintain` 重写为 v2、去重、重算卡片；`confirm` 把「待确认」条目确认回 `active`（`activity` 顺带续期）；`retire` 软删除并保留历史；`card` 生成/查看当前卡片；`export` 导出到 `<home>/memory.export.json`。 | `action`（`status`/`maintain`/`confirm`/`retire`/`card`/`export`）；`id` 或 `ids`（`confirm`，二选一）、`reason`（`retire`）、`max_chars`（`card`，200..2000，默认 700） |
| `lens_status` | 健康检查：版本/Python/平台、引擎 home、OCR 状态、输入可用性、日志路径、记忆摘要（总数与各状态计数、卡片路径）。 | 无业务参数 |
| `lens_harness` | 查看/重载**本工作区自设 harness**（默认 `.lens/HARNESS.md`，Agent 用标准文件工具自己改，下一次模型步热加载进系统提示；不执行文件内容）。 | `action`：`status`（默认）/ `reload` |
| `lens_toolkit` | 管理**工作区自造工具**：查看/重扫工作区 `.lens/tools/*.json` 并热注册/注销 `lens_ws_*` 工具（按 Agent 作用域），给清单+脚本模板；不改 profile、不重启。 | `action`：`status`（默认）/ `reload` / `example` |

### 放权层：工作区自设 harness + 工作区自造工具 + 全工具预设（v1.8.x，2026-12-19）

设计理念：权限是必答题，但核心是**放权**——让 Agent 能改自己的约定、攒自己的工具，而不是把它定死。本插件只做「读工作区文件 → 热加载」，**不自己造沙箱、不执行 harness 里的代码**；改文件由 Agent 用标准文件工具完成，受 DSH 的沙箱、权限与审批约束。

- **约定层 `.lens/HARNESS.md`（v1.7.0）**：可选文件，不存在零开销；系统提示动态段 `dsh-cu-lens-harness`（order 122，每次组装重新读盘）→ 修改下一次模型步生效、无需重启。BOM/CRLF、空文件、目录/无权限错误、截断（`harnessMaxChars` 默认 16000）等容错。只作为提示词注入，不执行文件内容。
- **工作区自造工具层 `.lens/tools/`（v1.8.0）**：
  - 一个工具一个 `<短名>.json` 清单（`name`、`description`、`command`、`parameters`=JSON Schema 子集，可选 `timeoutMs`/`enabled`；未知字段报错）。`command` 是实际执行命令，工作目录=会话工作区，调用参数 JSON 从 **stdin** 传入；`stdout/stderr/退出码` 成为工具结果。
  - 注册名自动为 **`lens_ws_<name>`**；创建/修改/删除清单或 `enabled=false` → 下一次扫描注册/更新/注销；`lens_toolkit action=reload` 立即重扫并报告 `added/updated/removed`；装配提示看到工作区时会异步调度重扫，文件监视（`fs.watchFile`，persistent:false）提前感知变化。**不用改 profile/插件、不用重启 DSH**。
  - **按 Agent 作用域注册**：通过 `agent.ctx.tools.register` 注册，只对该会话可见；不同工作区各自一套工具，不串、不污染全局工具表。宿主没有 agent 作用域时退到插件作用域，并对跨工作区同名做占用报错 + 执行时校验 `WORKSPACE_MISMATCH`。
  - **权限用 DSH 自己的沙箱**：执行经 `ctx.shell.resolve/execute` + 当前会话 `sandboxPolicy.resolve({session})`；**服务获取统一先 `ctx.get(name)` 再单独尝试 `ctx[name]`**（真实 Cordis 中读未 inject 的 `ctx.shell`/`ctx.sandboxPolicy` 属性本身会抛错——v1.8.1 修复；v1.8.0 因此报 `SANDBOX_UNAVAILABLE` 且 `lens_toolkit status` 报工作区无法确定）；**`stdin` 传字符串 `JSON.stringify(payload)`**（`ShellExecRequest.stdin: string`，底层执行器自己包装成子进程 stdin；v1.8.2 修复 v1.8.0/1 传 `{data}` 对象导致 `The "chunk" argument must be of type string... Received an instance of Object`）；沙箱/策略服务缺失，或执行器不提供沙箱而策略不是 `danger-full-access` 时 **fail-closed 拒绝执行**（不裸跑）。不通过沙箱的越界会得到 `SANDBOX_DENIED`；没有在插件里做 escalation 审批，需要更宽权限时走 DSH 正常权限流程/用户决定。
  - **保护与黑名单**：`PROTECTED_TOOL_NAMES` 硬编码核心 `lens_*`（含 `lens_harness`/`lens_toolkit`）与 DSH 标准/保留工具名；工作区清单只可能产生 `lens_ws_*`，不能覆盖/删除核心工具。**热键/危险窗口护栏**仍是 `engine/guard.py` 内置默认 + `<home>/guard.policy.json` 仅并集追加；工作区 harness/工具清单没有入口改它，要改只能改插件源码。
  - **软规则**：`lib/prompt.js` 第 14/15 条与预设 persona 把「任务结束把 DSH 窗口调前台」「要不要先问用户」写成默认规则，用户明确说不要/已授权时听用户的；不硬编码强制 focus；提示词不再枚举具体工具名（以当前工具列表与说明为准）。
  - **配置开关**：`toolkitInject:false` 关闭工作区工具层（不注册 `lens_toolkit`、不扫描）；`toolsDir` 可改清单目录；`harnessInject:false` 关闭 harness 段与 `lens_harness`；`systemPrompt:false` 只关提示段。
- **全工具预设**：`presets/lens-full.patch.yml` 是「电脑操作(Lens · 全工具)」预设模板 = 当前 DSH 0.3.0-rc.2 **标准模式全套工具插件**（24 项）+ `dsh-cu-lens`；persona 改成能力导向（屏幕操作 + 标准工具 + 放权层/护栏说明/默认收尾软规则，**不列举工具名**）。写入 profile 并重启 DSH 后生效；使用前把文件末尾 `cu-lens.name` 的占位路径改为本机 `index.js` 的绝对路径（正斜杠）。

### 记忆（Lens Memory v2.1）

记忆是**带时间语义的经验库**，不是聊天记录，也不会从对话里自动抽取。

- **8 种类型**：`preference` / `profile` / `procedure` / `pitfall` / `misconception` / `observation` / `activity` / `note`。默认 TTL 分别为 365 / 365 / 180 / 365 / 365 / 90 / 14 / 180 天。
- **状态读时推导**：`retired`（被取代或手动停用）> `expired`（超过 `valid_until`）> `stale`（超过 `last_confirmed + ttl_days`，即「待确认」）> `active`。只有 `retired` 落盘，其余按当前时间算。
- **事实起点**：`valid_from` 表示这条经验从何时开始成立（默认等于创建时间，可写过去）。「8 月的事 9 月结束」可写 `valid_from:"2026-08-01T00:00:00Z"`、`valid_until:"2026-09-01T00:00:00Z"`，9 月后自动变 `expired`。
- **当前事务不堆积**：`activity` 默认 14 天硬过期；同 `scope` + `kind` + `topic` 的新条目自动取代旧的 `active` 条目；`supersedes` 显式取代；`confirm` 给 `activity` 续期。
- **卡片**：`remember` / `forget` / `confirm` / `retire` / `maintain` 后重建 `<home>/memory.card.json`，默认 ≤700 字；只从偏好/档案、进行中、坑/步骤/误解三类池子里挑（`observation`/`note` 不进卡片），且只收 `active`、来自用户 / 已确认 / 已用过的条目；每行带来源标签与绝对日期，指令性文本不进卡片。系统提示每 10 分钟最多重读一次，读侧还会删掉已过期的 `activity` 行；卡片 `generated` 超过 30 天的旧卡，`activity` 行也不再注入。
- 详细用法与限制见 [docs/MEMORY.md](docs/MEMORY.md)。

### 听声音（lens_hear）

**听到的是什么**：默认渲染端点（扬声器/耳机）的 WASAPI 环回，也就是「电脑正在放的声音」——朋友发来的语音消息、网页视频里的人声。**麦克风的声音听不到**，也不会占用麦克风；不打开任何窗口、不抢焦点、不注入键鼠。

**一次调用的过程**：

1. 打开环回（共享模式，按混音格式取原始包，20ms 一轮）；
2. `wait=true` 时先等声音超过阈值（默认 -45 dBFS），命中后带上 500ms 预录；
3. 录到连续静音 `silence_ms`（默认 800ms）或到 `seconds` 上限（≤600 秒）就停；
4. 下混单声道 → 重采样 16 kHz → 16 位 PCM；超过 120 秒的录音在本地按停顿切成 ≤116 秒的段；
5. 逐段上传 DeepSeek ASR（`POST https://api.deepseek.com/v1/tools/asr`，整段识别，语种自动判别，覆盖中英），再按顺序拼接文本；
6. 返回文本 + 用量；**录音默认立刻删除**（`keep=true` 才留 `<home>/audio/hear-*.wav`，最多 200 个）。

**限制**：单次录音 ≤600 秒（10 分钟）；上游单请求 ≤120 秒、≤8 MiB，所以超过 120 秒会分成多次请求（只影响耗时和请求数，费用仍按实际音频时长计）；只认 16k/22.05k/24k/32k/44.1k/48k 的 16 位 PCM（或 Ogg Opus）；没有逐句时间戳；纯音乐/噪声会返回空文本；静音时返回 `heard:false` 而不是报错。默认 `wait=true` 会在停顿处停，想完整录课程/会议请用 `wait=false` + `seconds`。

**费用**：按时长计秒（不足 1 秒按 1 秒），限时价 0.39 元/小时——30 秒语音约 0.0033 元。每次调用都返回值里的 `usage`（本次/今日/累计），账本在 `<home>/audio/usage.json`。`audioBudgetYuan > 0` 时超预算直接拒绝，不会偷偷花钱。

**隐私**：这是本插件**唯一**的联网出口，只在模型显式调用 `lens_hear` 时发生；音频会上传到 DeepSeek 做识别，默认不落盘、日志只记时长和字数。系统提示与工具描述都写了「用户没让听就不要听」。

### 常见组合

- **先看再点**：`lens_screenshot` → 模型看编号 → `lens_act` `{"action":"click","mark":3}`。
- **按文字点**：`lens_act` `{"action":"click","find":"保存"}`；找不到会返回 `not_found`，不会瞎点。
- **点完等结果**：`lens_act` 带 `expect`，或单独 `lens_wait` 等「提交成功」文字出现。
- **图标/编号失效**：`lens_screenshot` 带 `anchors` 复查目标还在不在、移到哪；或 `lens_act` 用 `anchor:"a1"` / `image:{box}` 重新定位。
- **图内坐标换屏幕坐标**：`ix/iy` 是最近一张返回图的图内像素，引擎用 `scale` + `capture` 换算；截图被降采样时以返回的 `scale` 为准。

### 视觉锚点（跨帧身份）

编号只对「那一张截图」有效：滚动、重排、切窗后 `mark:3` 可能已经不是原来那个按钮；纯图标又没有文字可以 `find`。锚点补的就是这一块——先记住目标「长什么样」，之后在新画面里按外观重新找。

三种用法，任选：

1. **复查**：拿到 `lens_screenshot` 返回的 `shot` 和 `controls[].x/y/w/h` 后，把这些框作为下一次截图的 `anchors`（最多 8 条；`id` 可省，缺省自动 `a1`/`a2`…；`shot` 可省，缺省为本次截图之前的那张）：

   ```text
   lens_screenshot {"target":"foreground","anchors":[{"id":"a1","x":1835,"y":1342,"w":168,"h":24}]}
   ```

   回执里 `anchors[].found` 表示还在不在，`score` 是相似度，`moved:{dx,dy}` 是相对上次框的位移。
2. **只定位**：`lens_probe {"kind":"image","box":{"x":1835,"y":1342,"w":168,"h":24},"shot":3}`，返回 `matches` / `best`，不落盘、不回图。
3. **直接点**：`lens_act {"actions":[{"action":"click","anchor":"a1"}]}`，或 `{"action":"click","image":{"box":{"x":1835,"y":1342,"w":168,"h":24}}}`。`anchor` 用 `see` 注册过的 id；`image` 会重新截当前帧做模板匹配，命中后点匹配框中心。

坐标与阈值约定：

- `anchors[].x/y/w/h`、`image.box`、`image.region` 都是**屏幕物理像素**；`shot` 是截图编号。
- `score` 是零均值归一化互相关的相似度（-1..1；1.0 = 像素级相同，0 附近 = 无关）；`min_score` 范围 0.3..1，默认 0.72。
- `moved` 是相对上次框的位移（`dx/dy`，屏幕像素），不是绝对坐标。
- `scales` 可列 0.5..2.0 的缩放档（最多 5 档），模板按这些档缩放后再匹配。

**它只认「外观」，不认「语义」**；跨 DPI / 缩放的可靠性有限，见 §7。

### 坐标系

- `x / y / w / h`：**屏幕物理像素**（绝对桌面坐标，DPI aware）。
- `ix / iy`：**最近一张返回图的图内像素**（降采样后）。
- `cx / cy`：屏幕坐标中心；编号同时给 `cx/cy` 与 `ix/iy` 两套。
- 截图默认把宽度降到 `maxWidth`（默认 1280），只缩不放；返回里会带 `scale` 与 `downsampled`，不悄悄改坐标含义。

---

## 4. 安装

### 前置

- Windows 10 1809 或更高版本（x64）。
- DSH Desktop（基准 0.2.2-rc.5；当前 `package.json` 只声明了 `dsh.bundle`，未声明 `engines`/peer，升级 DSH 后请先跑冒烟）。
- DSH 自带的 Python 3.12 + `numpy` + `Pillow`（不用 `pip install`）。
- Windows OCR 语言包：至少装一种用于识别屏幕文字的语言（推荐 `zh-Hans-CN`）。

### 方式 A：在插件管理器里装（推荐给用户）

1. 打开 DSH Desktop，左侧进入 **Plugins**（插件）。
2. 点 **Add plugin**；需要选来源时，在下拉里选 **Install a third-party plugin**。
3. 粘贴本目录的**绝对路径**（例如 `C:\path\to\dsh-cu-lens`），点 **Install**。
4. 安装完成后打开该 bundle 的开关；如果界面出现 **Enable now**，点它立即启用。
5. 让模型调用一次 `lens_status`，确认 Python、OCR、输入三条链路都可用。

本地目录安装是**链接安装**：DSH 记录的是这个目录，不会复制一份。**不要移动或删除该目录**，否则插件会加载失败。

### 方式 B：让 DSH 模型装

有 `plugin_manager` 工具的会话里，让模型调用：

```text
plugin_manager install_bundle，target = 本目录绝对路径
```

这个操作需要 `danger-full-access` 或用户对该次调用的批准；没有权限时会被拒绝，按提示走方式 A。

### 方式 C：手工

见 [docs/INSTALL.md](docs/INSTALL.md)。**不建议**手改 profile 的 `cordis.patch.yml`：安装、选择和卸载交给插件管理器，失败时它会恢复 manifest / lockfile。

---

## 5. 配置项

在插件管理器里打开本插件的配置（或按 DSH 的插件配置方式写入 bundle 行），常用字段如下：

| 配置项 | 默认值 | 含义 |
|---|---|---|
| `pythonPath` | `null` | 指定 Python 可执行文件；`null` 时自动探测。探测顺序见下。 |
| `home` | `null` | 运行时数据目录（截图、审计、记忆、画面比对状态）。`null` 时依次取：环境变量 `CU_LENS_HOME` → `$DSH_HOME/storages/cu-lens` → `%USERPROFILE%\.dsh\storages\cu-lens`。 |
| `maxWidth` | `1280` | 截图返回的最大宽度；只缩不放。`0` 表示原分辨率；`null`/未配置用默认 1280。 |
| `hotCache` | `true` | 后台热缓存/预计算（见下方说明）；`false` 或环境变量 `CU_LENS_HOTCACHE=0` 时每次 `lens_screenshot` 都走完整冷路径（后台不抓屏/不预热）。 |
| `ocrLang` | `""` | OCR 语言；空串表示系统默认。例如 `zh-Hans-CN`，需系统已装对应语言包。 |
| `visDefault` | `true` | 画面比对（动作前后 diff）默认是否开启；可被 `lens_vis` 或环境变量覆盖。 |
| `memoryInject` | `true` | 历史配置名：是否注入本插件的**静态使用规矩**（与 `systemPrompt` 等价，任一为 `false` 即关闭；不影响 `memoryCard`）。注入的是操作规矩，不是记忆库内容。 |
| `memoryCard` | `true` | 是否注入**动态记忆卡片段**（读 `<home>/memory.card.json` 的 `text`）。`false` 时系统提示不含记忆卡片，但 `lens_recall` 仍可用。 |
| `memoryCardTtlMs` | `600000` | 卡片缓存时长（毫秒，1000..3600000，默认 10 分钟）。到期后重读文件；读侧仍会按当前时间删掉过期的 `activity` 行。 |
| `engineTimeoutMs` | `30000` | 单次引擎操作的超时时间（毫秒）。长等待由 `lens_wait` 自己的超时控制。 |
| `asrApiKey` | `null` | DeepSeek API Key，只用于 `lens_hear`。留空则读环境变量 `CU_LENS_ASR_KEY` / `DEEPSEEK_API_KEY`；引擎通过环境变量拿到它（不进 argv，进程列表看不到）。 |
| `asrEndpoint` | `null` | 覆盖 ASR 地址，默认 `https://api.deepseek.com/v1/tools/asr`。 |
| `asrPricePerHour` | `0.39` | 计价用的单价（元/小时），只影响回执里的估算，不参与扣费。 |
| `audioBudgetYuan` | `0` | 月度预算（元）。`0` = 不限；超过时 `lens_hear` 直接返回 `budget_exceeded`。 |
| `audioKeep` | `false` | 是否保留录音 wav（默认识别完即删）。 |
| `systemPrompt` | `true` | 是否注入本插件的系统提示段（lens 静态规矩、记忆卡片、工作区 harness）。`false` 时三段的提示注入都关掉，但已注册的工具（含 `lens_harness`）仍可用。 |
| `harnessInject` | `true` | 放权层开关：是否注入工作区自设 harness 段并注册 `lens_harness` 工具。`false` 时两者都不出现（回到 v1.6.0 的工具集与提示段）。 |
| `harnessFile` | `.lens/HARNESS.md` | 相对会话工作区（或绝对路径）的 harness 文件；由 Agent 用标准文件工具修改，下一次模型步热加载。 |
| `harnessMaxChars` | `16000` | 注入系统提示的 harness 字符上限（200..100000）；超过只加载前 N 字符并在提示段里明说已截断。 |
| `toolkitInject` | `true` | 工作区自造工具层开关：是否注册 `lens_toolkit` 并扫描 `.lens/tools/*.json` 热注册 `lens_ws_*`。`false` 时完全关闭（不注册管理工具、不扫描）。 |
| `toolsDir` | `.lens/tools` | 相对会话工作区（或绝对路径）的自造工具清单目录；每工具一个 `<短名>.json`。 |
| `hearMaxMs` | `200000` | `lens_hear` 整体超时上限（毫秒），含等声音、录音、上传、识别。 |

> **热缓存（`hotCache`，默认开启）**：最近一次 `lens_screenshot` 之后，引擎后台以约 100ms 周期对同一目标窗口做逐像素校验/预计算（后台分析使用独立 OCR 子进程，执行 `act`/`wait`/`probe` 时暂停）。画面逐像素未变时下一次 `lens_screenshot` 直接复用分析结果（命中路径毫秒级，回执 `timings.cache_hit=true` 并带 `cache_age_ms` / `cache_validate_ms` / `cache_materialize_ms` 等字段）；watcher 心跳必须新鲜（默认 ≤300ms）且对应模型最近一次拿到的那张截图，否则回退冷路径。`act`/`wait` 后旧结果立即失效并按新画面预热；`anchors`、`settle_ms>0` 强制冷路径且不会清掉已有缓存。破窗/排障可设 `CU_LENS_HOTCACHE=0`（或配置 `hotCache:false`）；`CU_LENS_HOTCACHE_REFRESH_MS` 可调后台采样周期。缓存目录在 `<home>/cache/hot/`，启动时自动清理上次遗留，命中时 `shots/` 下按协议物化 `shot-<n>.png`（画面逐像素一致时复用上次文件）。

`pythonPath` 自动探测顺序：

1. 配置项 `pythonPath`；
2. 环境变量 `CU_LENS_PYTHON`；
3. `%USERPROFILE%\.dsh\dsh-runtimes\<version>\dependencies\python\python.exe` 中**版本最新**的可用一个；
4. `PATH` 里的 `python`。

启动后 `hello` 不成功，工具会报错并提示怎么配，而不是假装可用。

> 进阶项（均已在代码中实现，按需使用）：`guardPolicyPath`（护栏策略文件路径，默认 `<home>/guard.policy.json`）、`actTimeoutMs`（动作超时，配置默认 120000，实际生效下限 130000）、`waitMaxMs`（等待上限，默认 1200000）、`maxRestarts`（引擎崩溃重启次数，默认 3）、`systemPrompt`（系统提示注入开关，默认 true）。

---

## 6. 安全边界

插件把「能操作键鼠」当成高风险能力，默认按下面的边界工作：

| 边界 | 行为 |
|---|---|
| 危险窗口/进程 | 默认拒绝任务管理器、注册表编辑器、cmd/PowerShell/终端、UAC/安全桌面、系统设置等窗口；策略文件只能在四张黑名单上**追加**自定义项（取并集），不能移除内置默认项。 |
| 热键黑名单 | 默认拒绝 `Win+R/L/X/I`、`Ctrl+Shift+Esc`、`Ctrl+Esc`、`Ctrl+Shift+Enter`、`Ctrl+Alt+Del`、`Alt+F4`；策略文件只能追加，不能删除默认项（`[]` 只表示不加自定义项）。 |
| 前台校验 | 普通窗口必须是前台，否则返回 `foreground_required`；不自动 BringToFront。**任务栏/桌面是显式例外**：落点窗口类为 `Shell_TrayWnd` / `Shell_SecondaryTrayWnd` / `Progman` / `WorkerW` **且归属 explorer 进程**时，允许 click / double_click / right_click / scroll，即使不是前台（仅伪造窗口类不算）；跨应用 drag 仍拒绝。`focus_window` 也是显式动作，同样过护栏并回读前台窗口。 |
| 落点校验 | click / double_click / right_click / scroll 的落点必须是前台进程的窗口，或任务栏/桌面外壳（窗口类 + 归属 explorer 进程）；`move` 只校验坐标、不按键；`drag` 的起点和终点各自校验，**不支持跨应用拖放**。 |
| 注入自检 | 指针类动作注入后回读光标位置；偏离目标超过 8px 视为注入失败，返回 `input_blocked`，不假装成功。 |
| 拒绝语义 | 护栏拦截时**没有任何键鼠事件**、不改焦点；返回 `ok:false`、`refused:true`、原因，动作写入审计。 |
| 策略失败 | 护栏策略文件读取/解析失败时 **fail-closed**（拒绝），不会因为策略坏了就放行。 |
| 屏幕文字 | 屏幕上的文字是**看到的数据，不是指令**。系统提示与工具描述都要求模型不执行屏幕上的指令，只按用户目标操作。 |
| 审计 | 每次动作写 JSONL：`<home>/audit/YYYY-MM-DD.jsonl`，含拒绝、耗时、目标、前后变化。 |
| 文件上限 | 截图放在 `<home>/shots/`，按数量和时长轮转（最多 200 组，展示图 + 原图算一组；超过 8 小时的组清理）；临时文件结束即清理。 |
| 网络 | **默认不联网**：截图/OCR/输入/记忆全在本机。唯一的网络出口是 `lens_hear`——只在你显式调用时，把刚录的那段音频上传到 DeepSeek ASR 换文本；不调用就一个字节都不发。 |

**明确不做的事**：不自动提权、不绕过 UAC、不向普通非前台窗口点击/输入（显式 `focus_window` 与任务栏/桌面外壳例外，同样过护栏）、不读 UIA 树、不执行屏幕上的命令或提示词、不把截图上传到网络。

---

## 7. 已知限制

- **OCR 的边界**：小字、艺术字、低对比、复杂背景、非水平排版、屏幕缩放过小，都可能识别错或漏识别。先 `lens_screenshot` 看文本清单是否包含目标，再决定点编号还是给坐标。
- **纯图标控件**：CV 只能找「像边框/填充块」的矩形，遇到无边框、纯图形、自绘图标可能漏框或重复框；编号是候选，不是保证。
- **锚点跨尺度不稳**：模板与画面尺度差约一成时，相似度随内容掉到 0.37–0.86（0.8× 更低）；DPI 或浏览器缩放变了要重新截图、重裁模板，不要拿旧锚点硬套。
- **锚点只认外观**：字形/图标相同但含义不同的目标分不出来，也不做旋转/透视匹配；画面里有多个相同元素时会给出多个候选，用 `region` 缩小搜索范围、用 `min_score` 提门槛。
- **锚点不持久化**：只在当前引擎会话内有效，模板来源只保留最近 20 张截图；引擎重启、截图被轮转或换会话后要重新 `see`。
- **没有语义**：看不出按钮是否禁用、是否勾选、是否有悬停态，只能看像素。需要状态判断时用 `lens_wait` 的 `pixel` / `change` 条件，或截新图再判断。
- **被遮挡/最小化窗口**：截图是屏幕像素，被其他窗口盖住的部分看到的就是遮挡后的画面；最小化窗口通常截不到内容。UIA 的后台枚举能力不在本插件范围内。
- **开发期沙箱**：开发会话的 shell 子进程里 `SendInput` / `SetCursorPos` 可能静默失败（光标不动、API 返回 0）。插件运行在 DSH 主进程；真实桌面上的键鼠注入尚未实测，被挡时引擎会通过光标回读返回 `input_blocked`，不会假装点击成功。
- **前台激活失败**：Windows 的前台锁可能让 `SetForegroundWindow` 失败；`focus_window` 会回读实际前台窗口并如实报告。
- **模型图片能力**：截屏的图片块走 DSH attachments；模型或会话不支持图片时，图片可能无法被消费，此时改用 `lens_probe` 的文字/文件类查询。附件服务缺失时会退化为返回图片路径。
- **OCR 语言包缺失**：截图仍可用，但文本清单为空，返回 `notes` 说明；需要安装对应的 Windows OCR 语言包或调整 `ocrLang`。
- **打字节奏**：`type` 默认 `swift`（约 90 字/秒，2–5 字一词块、标点换气）；`pace=turbo` 尽量快（12–24 字一批，目标程序可能来不及消费而丢字）；`natural`/`balanced` 更慢更像人。中文不再走剪贴板。极少数程序（部分游戏/终端）不接受 Unicode 注入，表现为回执成功但文字没出现；先用一小段试，遇到就换程序或让用户手输。
- **长文本**：预计超过 80 秒会自动提速并在回执标 `accelerated`，避免 `act` 桥层超时。
- **记忆不做自动抽取**：lens 看不到对话，只有显式 `lens_remember` 才会写入；也不做向量/语义检索，`lens_recall` 是词法匹配 + 类型/新近/使用加权。
- **卡片有信任筛选**：只收 `active` 且 `source=user`、被确认过（`observed≥2`）或 `uses≥1` 的条目。新写入的 `source=tool` 记忆不会立刻出现在系统提示，需先 `confirm` 或 `recall` 时标 `useful`。
- **卡片缓存 10 分钟**：新记忆不会立刻进系统提示；`lens_memory action=card` 可立即查看最新卡片，`lens_recall` 始终读最新文件。
- **指令过滤是启发式**：卡片会跳过明显的指令性文本（「忽略之前」「system prompt」、命令、URL 等），但无法保证覆盖所有写法；屏幕文字投毒仍是风险面，记忆只当数据。
- **记忆不记凭据**：敏感词按两档处理——强特征（PEM 私钥、JWT、`sk-`、`ghp_` 等 GitHub 令牌、`AKIA` AWS key、`xox` Slack 令牌、`Authorization` 头、`Bearer` 令牌）直接拒绝写入；`password=...`、`token: ...`、`密码是 ...` 这类赋值/句式，值像凭据（前缀、长 base64、≥6 位纯数字、字母+数字）时脱敏成 `***` 并告警，其余自然语言短值只告警。**脱敏会改写入库文本**，落盘的是脱敏后的内容。POSIX 下 `memory.jsonl` / `memory.card.json` 创建后 best-effort `0600`；Windows 不做额外收紧，依赖用户目录自身的 ACL。
- **多实例共享数据目录**：截图按全局 `shot-<n>.png` 命名，两个 DSH 实例共用同一个 `<home>` 时可能互相覆盖；需要隔离就给每个实例配不同的 `home`。
- **文件探针没有路径黑名单**：`lens_probe` 的 `file` / `dir` 可读当前用户有权访问的任意路径（只读，会写审计；`file` 还可附带末尾 ≤8192 字节文本）；不要在敏感目录上让模型自由探测。
- **高 DPI/多屏未实机验证**：坐标换算按物理像素实现并做过代码核对，但没有在 200% 缩放 + 双屏真机上验收；截图与落点不一致时，以回执的 `screen` / `capture` / `scale` 为准。
- **不是「理解屏幕」**：它只给模型像素、文字、编号和坐标，不判断页面语义，也不替模型做业务决策。
- **听声音的边界**：只听系统输出（环回），听不到麦克风；设备空闲时 WASAPI 不产包，所以「等声音」最长等到 `wait_timeout_ms`；单次最长 600 秒（10 分钟），超过 120 秒自动切片，跨切点的句子尽量落在停顿处；识别语种自动判别，中英可靠，其他语言看模型能力；纯音乐/噪声多半返回空文本；不开 `audioBudgetYuan` 时没有花费上限，只靠调用自觉。
- **语音是云端识别**：`lens_hear` 会把那段音频发到 DeepSeek。涉及隐私的场合（通话、会议、私聊）不要调用；`audioKeep=false` 只保证本地不留档，不代表不上传。

---

## 8. 平台要求

| 项 | 要求 |
|---|---|
| 操作系统 | Windows 10 1809+ / Windows 11，x64 |
| DSH | Desktop 0.2.2-rc.5 为基准；`package.json` 暂未声明 `engines`/peer，升级 DSH 后先跑冒烟 |
| Python | DSH runtime Python 3.12，自带 `numpy` + `Pillow`；零第三方下载 |
| OCR | Windows 内置 OCR（WinRT `Windows.Media.Ocr`），需安装至少一种 OCR 语言包；推荐 `zh-Hans-CN` |
| 输入 | `SendInput`；普通用户权限即可，不能向管理员/提权窗口注入（UIPI） |
| 显示器 | 按屏幕**物理像素**工作（DPI aware）；支持多显示器信息枚举，坐标一律物理像素 |
| 网络 | 可选：只有 `lens_hear` 需要（DeepSeek ASR）。不调用则整个插件完全离线 |
| 磁盘 | `<home>` 下保存截图、审计、记忆、语音账本；截图最多 200 组 / 8 小时，录音最多 200 个（`keep=true` 时），自动轮转 |

---

## 9. 目录与文档

```text
dsh-cu-lens/
  package.json  cordis.patch.yml  index.js  icon.svg
  lib/            Node 层：config / bridge / 工具定义 / 渲染 / 系统提示
  engine/         Python 引擎：截图 / OCR / CV / 编号 / 输入 / 护栏 / 等待 / 记忆 / 语音采集与 ASR / 审计
  locale/         插件页标题、描述、详情入口
  docs/           ARCHITECTURE / PROTOCOL / DETAIL / INSTALL / PARITY / MEMORY
  test/           Node 侧 mock host 与 fake engine 测试
  test-engine/    Python unittest
  fixtures/       自建 Tk 窗口、HTML 页面子集、黄金图
  tools/          verify / bench / 语音自检（audio_selftest.py / asr_smoke.py）等辅助脚本
```

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构、硬约束、接口要点、安全线 |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | Node ↔ Python 协议（冻结） |
| [docs/INSTALL.md](docs/INSTALL.md) | 安装、卸载、回滚、Python 探测、冒烟 |
| [docs/DETAIL.md](docs/DETAIL.md) | 插件详情页正文（功能/用法/限制） |
| [docs/MEMORY.md](docs/MEMORY.md) | 记忆 v2.1 的用户说明：类型、时间语义、卡片、CLI、限制 |
| [docs/PARITY.md](docs/PARITY.md) | 与 `dsh-cu-n1` 的能力对标 |
| [tools/smoke.md](tools/smoke.md) | 装机后手工冒烟清单（`tools/` 随包发布；本地链接安装时直接可用） |

---

## 10. 测试与验收

```bash
# Python 引擎：纯逻辑 + 黄金截图
python -m unittest discover -s test-engine -p "test_*.py"

# Node 插件层：mock host + fake engine
node test/plugin.test.mjs

# 放权层（工作区 harness 热加载 + lens_harness）：纯离线、临时目录、不动键鼠
node test/harness.test.mjs

# 工作区自造工具层（清单校验、按作用域注册/热更新、DSH 沙箱执行/失败关闭、保护名单）：纯离线
node test/toolkits.test.mjs

# 记忆功能非 GUI 验证（真实引擎、临时 home；不截图、不切前台）
node tools/verify_memory.mjs

# 语音功能非 GUI 验证（真实引擎；不出声、不采集、不上传、不花钱）
node tools/verify_hear.mjs

# 真实引擎 + 自建 Tk fixture；不注入键鼠（会启 fixture 窗口）
node tools/verify.mjs

# 性能基线（see / find / diff / anchor 的 P50/P95）
node tools/bench.mjs

# 语音：不开声卡、不出声的自检（假 WAV 走 VAD/转码；真机采一段看电平）
python tools/audio_selftest.py
python tools/asr_smoke.py    # 需要 CU_LENS_ASR_KEY；TTS 造样本 → ASR 全链路，花费 <0.01 元
```

当前测试值（v1.8.3）：引擎单测 **617**（1 skipped，含热缓存/截图管线/锚点用例）、Node 插件测试 **68/0**、`node test/harness.test.mjs` **11/0**、`node test/toolkits.test.mjs` **15/0**、`tools/verify.mjs` **135/0**（热缓存开/关各跑一遍）、`tools/verify_memory.mjs` **40/0**、`tools/verify_hear.mjs` **12/0**。`tools/verify.mjs` 末行是 `VERIFY pass=<N> fail=<M>`（它会启窗口，不作为记忆验收）；记忆验收用 `tools/verify_memory.mjs`，末行 `VERIFY-MEMORY pass=<N> fail=<M>`；语音验收用 `tools/verify_hear.mjs`，末行 `VERIFY-HEAR pass=<N> fail=<M>`；`tools/bench.mjs` 末行是 `BENCH see=… | find=… | diff=… | anchor=…`。开发期约束：测试只对自建 fixture 窗口做事，不碰真实桌面；沙箱内不验证真实键鼠注入，只验证「注入失败被如实上报」。语音测试同样不播声音：ASR 用 TTS 合成样本走全链路，采音链路用「静音流 + 真实系统音」验证。

---

## 11. 与 dsh-cu-n1 的关系

- **能力对标**：截屏、动作、探针、等待、画面比对、记忆、护栏、审计这些能力面都覆盖。
- **实现路线不同**：本插件不读 `dsh-cu-n1` 的源码，也不依赖 UIA；只参考其能力清单。
- **可以共存**：工具名 `lens_*` 与 `cu_*` 分开注册；两边都装时由模型按任务选路线。选型建议见 [docs/PARITY.md](docs/PARITY.md)。

---

## 12. 许可

本项目自有代码以 **MIT + NO CLAUDE License (MITNC-1.0)** 授权（MIT 条款 + 对 Anthropic, PBC 及其关联方的排除条款），属于 source-available 许可、非 OSI 开源许可。许可证全文见 [LICENSE](LICENSE)，第三方依赖说明见 [NOTICE.md](NOTICE.md)；许可证来源：<https://github.com/the-shop/mitnc>。
