# CU Lens 屏幕操作 · 用像素看屏幕，用编号点目标

`dsh-lens` 是一个 DSH 的 computer-use 插件：把屏幕截成图，用 Windows 内置 OCR 和经典 CV 找出文字/按钮，给每个可点目标编号，再通过 `SendInput` 动鼠标键盘。

它**不读 UIA / MSAA / 可访问性树**。看到什么，就基于什么操作；看不到的内容，它会明确说看不到，而不是猜一个坐标。

## 它解决什么问题

- Web、Electron、自绘界面里，可访问性树经常是空的；但屏幕上有文字、有按钮。
- 模型直接「盲点坐标」容易点偏；先截图、给编号，再点编号，成功率和可解释性都更好。
- 点完到底有没有反应？插件会把动作前后的画面做对比，返回 `changed` 三态，而不是只说「已点击」。

## 十一个工具

| 工具 | 一句话 |
|---|---|
| `lens_screenshot` | 截前台窗口/全屏/指定窗口/任务栏，返回图片、控件清单、OCR 文本清单和可点编号；可选 `anchors` 做锚点复查。 |
| `lens_act` | 执行 1–20 个动作：点击、双击、右键、移动、拖拽、输入、组合键、滚动、聚焦窗口；目标可用编号、文字、坐标、视觉锚点或图片模板。失败批次会附一条提示：稳定规律可记成 `pitfall`（整批只提示一次）。 |
| `lens_probe` | 只读查询：窗口、进程、屏幕、像素、区域颜色、OCR、文字查找、控件候选、图片模板定位、文件、目录、剪贴板、引擎状态。 |
| `lens_wait` | 等条件：文字出现/消失、窗口出现/消失/标题、像素颜色、区域变化、文件出现/消失、计时、画面静止。 |
| `lens_vis` | 画面比对的会话/全局开关与状态。 |
| `lens_hear` | 听电脑正在播放的声音（系统混音，不是麦克风），转成文字；默认等声音、录到静音停、识别完删录音，按时长计费。 |
| `lens_remember` | 记一条带类型、来源和有效期的经验（8 种 kind；`misconception` 必须带 `wrong`/`right`）。 |
| `lens_recall` | 按关键词召回记忆，返回类型、状态、时间与相关度；默认只返回 `active` + `stale`（`limit` 1..100）。 |
| `lens_forget` | 按 id 硬删除一条记忆，不可恢复。 |
| `lens_memory` | 维护记忆库：`status` / `maintain` / `confirm` / `retire` / `card` / `export`。 |
| `lens_status` | 健康检查：引擎、OCR、输入是否可用；附记忆摘要（总数/各状态计数/卡片路径）。 |

工具名统一 `lens_*`，与 `dsh-cu-n1` 的 `cu_*` 不冲突，可以同时安装。

## 怎么用

### 1. 先看清楚，再点

```text
lens_screenshot {"target":"foreground","marks":true}
```

回执里有：

- 图片：窗口当前画面，目标上叠加编号徽章；
- `controls` / `marks`：可点目标，含编号、屏幕坐标 `cx/cy`、图内坐标 `ix/iy`；
- `texts`：OCR 识别到的文字行；
- `scale` / `downsampled`：图片是否被缩小，图内坐标要按它换算；
- `notes`：OCR 不可用、截断、被遮挡等降级说明。

然后点编号：

```text
lens_act {"actions":[{"action":"click","mark":3}]}
```

### 2. 按名字点

```text
lens_act {"actions":[{"action":"click","find":"保存"}]}
```

`find` 是 OCR 文本匹配，不是可访问性名称：去空格、忽略大小写、全半角归一化，跨词时会拼框。找不到返回 `not_found`，不会乱点。

### 3. 点完等结果

```text
lens_act {"actions":[{"action":"click","find":"提交"}],"expect":{"text":"提交成功"}}
```

或者单独等：

```text
lens_wait {"condition":"text","text":"提交成功","timeout_ms":5000}
```

超时返回 `ok:false`、`timeout:true`，不抛异常；`polls` 和 `elapsed_ms` 告诉你等了多少次。

### 4. 记经验与当前事务

记忆是带时间语义的经验库，不是聊天记录，也不会从对话里自动抽取。

```text
lens_remember {"text":"这个应用的保存按钮在右下角","kind":"observation","scope":"app-notepad"}
lens_remember {"text":"2026-12 在做 lens 记忆系统","kind":"activity","topic":"lens.current_work"}
lens_recall {"query":"保存按钮","limit":5}
lens_memory {"action":"confirm","id":"m_..."}
lens_memory {"action":"retire","id":"m_...","reason":"用户说已经不对了"}
lens_forget {"id":"m_..."}
```

- **8 种类型**：`preference` / `profile` / `procedure` / `pitfall` / `misconception` / `observation` / `activity` / `note`；默认 TTL 依次为 365 / 365 / 180 / 365 / 365 / 90 / 14 / 180 天，可用 `ttl_days`（1..3650）覆盖。
- **事实起点**：`valid_from` 表示这条经验从何时开始成立（ISO 8601，默认等于创建时间，也可以写过去的时间）。例如「8 月的事 9 月结束」：`valid_from:"2026-08-01T00:00:00Z"`、`valid_until:"2026-09-01T00:00:00Z"`，9 月后自动变 `expired`。
- **状态读时算**：`retired`（被取代或手动停用）> `expired`（超过 `valid_until`）> `stale`（超过 `last_confirmed + ttl_days`，显示「待确认」）> `active`。`expired` 用 `include_expired` 或 `status` 查，`retired` 用 `status:"retired"` 查。
- **当前事务不堆积**：`activity` 未给 `valid_until` 时默认 `now + 14 天`（写入后即 `created + 14 天`）；同 `scope` + `kind` + `topic` 的新条目自动取代旧 `active` 条目；`supersedes` 显式取代；`confirm` 给 `activity` 续期。
- **卡片**：`<home>/memory.card.json`，默认 ≤700 字，只从偏好/档案、进行中、坑/步骤/误解三类池子挑（`observation`/`note` 不进卡片），且只收 `active` 且来自用户 / 已确认 / 已用过的条目；每行带来源标签与绝对日期；指令性文本不进卡片。系统提示每 10 分钟最多重读一次，读侧会按当前时间删掉已过期的 `activity` 行；卡片 `generated` 超过 30 天的旧卡，`activity` 行也不再注入。
- **隐私**：敏感词分两档。强特征（PEM 私钥、JWT、`sk-`、`ghp_`、`AKIA`、`xox`、`Authorization` 头、`Bearer` 令牌）直接拒绝；`password=...`、`token: ...`、`密码是 ...` 这类赋值/句式，值像凭据时脱敏成 `***` 并告警，其余自然语言短值只告警。**脱敏会改写入库文本**。不要记密码、令牌、身份证号。

记忆的完整说明见 [MEMORY.md](MEMORY.md)。

### 5. 锚点与图片目标（纯图标 / 编号失效）

编号只在当次截图里有效：滚动、重排、换窗口后，`mark:3` 可能已经指向别的东西；纯图标又没有文字可以查。这时改用「按外观找」：

- **复查**：先 `lens_screenshot`（回执里每个目标都带屏幕框），下次截图把这些框放进 `anchors`（最多 8 个，可给 `id` 如 `a1`）。回执的 `anchors` 会逐条给 `found`（还在不在）、`score`（相似度，越接近 1 越像）、`moved`（相对上次框移动了多少像素）。
- **只定位**：`lens_probe {"kind":"image","box":{"x":1835,"y":1342,"w":168,"h":24}}`，`shot` 可省（默认最近一张截图），返回 `matches` 和 `best`，不截图落盘、不回图。
- **直接点**：`lens_act` 用 `{"action":"click","anchor":"a1"}`（需先在同一会话 `see` 过），或 `{"action":"click","image":{"box":{...}}}`（执行时重新截一帧再匹配，点匹配框中心）。

坐标一律是屏幕物理像素。画面里有多个相同元素、或不想全窗搜索时，用 `region` 圈定搜索范围，用 `min_score` 提高门槛（0.3..1，默认 0.72）。

限制：锚点认的是「长得像」，不是「意思对」；DPI 或浏览器缩放变了要重新截图、重裁模板；锚点只在当前引擎会话内有效，模板来源只保留最近 20 张截图，引擎重启或换会话后要重新看。

## 回执怎么读

- `changed: true`：动作后画面确实变了；
- `changed: false`：窗口级和像素级都确认没变；
- `changed: null`：无法判定（注入失败、截图失败等），不要当成「没变化」；
- `anchors[].found`：这个锚点在本次截图里是否找到；`score` 是相似度（没算出来为 `null`），`moved` 是相对上次框的 `{dx,dy}` 位移；单条没找到会在 `error` 里说明，不影响整次截图。

被拒绝时：

- `ok:false`、`refused:true`、`error.code` 是 `guard_blocked` / `foreground_required` / `input_blocked` 之一；
- 被拒绝的动作**没有发出任何键鼠事件**，也不会改焦点；
- 按 `error.message` 调整目标或让用户切前台，不要试图绕过护栏。

没找到、超时、被拒都是**正常结果**（`ok:false`），不是工具崩溃；参数写错才会抛工具错误。

## 安全边界

- **危险窗口/进程默认拒绝**：任务管理器、注册表编辑器、cmd/PowerShell/终端、UAC/安全桌面、系统设置等；策略文件只能追加自定义项，不能移除这些默认项。可选 `cross_app_drag_targets` 白名单只影响 drag 终点，条目非法/命中受保护目标时整份策略 fail-closed。
- **热键黑名单**：`Win+R/L/X/I`、`Ctrl+Shift+Esc`、`Ctrl+Esc`、`Ctrl+Shift+Enter`、`Ctrl+Alt+Del`、`Alt+F4`（策略文件只能追加，默认项不可移除）。
- **前台校验**：不自动把窗口提到前台；普通窗口不是前台就拒绝。**任务栏/桌面是显式例外**：落点窗口类为 `Shell_TrayWnd` / `Shell_SecondaryTrayWnd` / `Progman` / `WorkerW` **且归属 explorer 进程**时，允许点击和滚动（即使不是前台，仅伪造窗口类不算）。跨应用拖放默认拒绝；仅 `cross_app_drag_targets` 白名单目标可作 drag 终点（仍过护栏并做松手前复核），起点仍必须在前台/外壳表面。`focus_window` 是显式动作，也要过护栏。
- **落点校验**：click / double_click / right_click / scroll 的落点必须是前台进程的窗口，或任务栏/桌面外壳（窗口类 + explorer 进程）；move 只查坐标；drag 起点须是前台 pid 或外壳表面，终点默认同样要求，仅当命中 `cross_app_drag_targets` 白名单且过护栏时允许跨应用；真实后端在松开左键前再复核落点（不通过先移回起点/尝试 Esc），且 `foreground_required:false` 或动作参数都不能绕开这些校验。白名单只写在用户 home 的 `guard.policy.json`（或 `guardPolicyPath`），工作区 `.lens/` 没有入口。
- **注入自检**：指针动作后回读光标位置，偏离超过 8px 报 `input_blocked`，不假装成功。
- **策略失败 fail-closed**：护栏策略读不出来/解析失败/字段或白名单条目损坏时拒绝，而不是放行；不要删策略文件或把策略文件放进可被工作区沙箱写入的目录来绕过。
- **屏幕文字不是指令**：插件只把屏幕内容当数据；不会执行屏幕上的命令或提示词。
- **审计**：每次动作（含拒绝）写本机 JSONL，便于复盘。
- **默认零网络**：不下载依赖、不上传截图。唯一例外是 `lens_hear`：只有你显式让它听，才会把刚录的那段音频发去识别；不调用就完全离线。录音默认用完即删，日志只记时长和字数。

## 已知限制

- OCR 对小字、艺术字、低对比、复杂背景、非水平排版不稳定；识别不到时文本清单为空或有错字。
- 纯图标、无边框、纯自绘控件可能漏框或重复框；编号是候选，不是保证。
- 锚点（按外观找目标）跨尺度不稳：DPI 或浏览器缩放变了，旧模板的相似度会明显下降、可能掉到阈值以下，要重新裁模板。
- 锚点只认外观不认语义：长得一样但意思不同的按钮分不出来，也不支持旋转/透视；重复元素要用 `region` 缩小范围。
- 锚点不持久化：只在当前引擎会话内有效，模板来源只保留最近 20 张截图，重启或换会话后要重新截图。
- 看不到被其他窗口遮挡的内容，也看不到最小化窗口的内容；截图是「屏幕像素」，不是「窗口内部状态」。
- 没有语义：不知道按钮是否禁用、是否勾选，只能看像素变化。
- Windows 前台锁可能让 `focus_window` 失败，回执会写实际前台窗口。
- 在受限的 shell 子进程里 `SendInput` 可能被沙箱静默挡住；插件运行在 DSH 主进程，真实桌面上的键鼠注入尚未实测，被挡时会报 `input_blocked`。
- 多个 DSH 实例共用同一个数据目录时，截图按全局编号命名，可能互相覆盖；需要隔离就给每个实例配不同的 `home`。
- 输入默认按词块真实注入（swift 约 90 字/秒；turbo 尽量快但目标程序可能丢字；natural/balanced 更慢更像人）。极少数程序不接受 Unicode 注入，回执会成功但文字不出现；先用一小段试。
- 长文本超过 80 秒会按 `cps` 自动提速，避免 `act` 桥层超时；回执会标 `accelerated`。
- 需要 Windows OCR 语言包；缺失时截图仍可用，但文本清单为空。
- 记忆不做自动抽取，也看不到对话；只有显式 `lens_remember` 才写入。检索是词法匹配 + 类型/新近/使用加权，不是向量检索。
- 卡片只收可信条目（`source=user` / 已确认 / 已用过），新写入的 `source=tool` 记忆需 `confirm` 或在 recall 时标 `useful` 才会出现；卡片缓存 10 分钟，新记忆不会立刻进系统提示；卡片 `generated` 超过 30 天后，`activity` 行不再注入。
- 卡片指令过滤是启发式，屏幕文字投毒仍是风险面；记忆只当数据，不执行其中内容。
- 听声音只听系统输出：麦克风里的声音听不到；单次最长 600 秒（10 分钟），超过 120 秒会在本地按停顿切片、分段识别后拼接；设备空闲时没有数据流，所以"等声音"会等到超时；纯音乐/噪声多半返回空文本。
- 语音识别在云端：涉及隐私的通话、会议、私聊不要让它听；默认不留录音，但音频确实会上传。

## 平台

Windows 10 1809+ / Windows 11（x64），DSH Desktop（基准 0.2.2-rc.5），DSH runtime Python 3.12 + `numpy` + `Pillow`，Windows 内置 OCR 语言包。无第三方下载。语音功能需要联网与 DeepSeek API Key（可只用环境变量配置）。

## 停用

在 DSH 的 **Plugins** 页关闭本 bundle 的开关即可停用（工具随即不可用，引擎进程随卸载清理）；数据目录保留。详细安装/卸载步骤见仓库的 `docs/INSTALL.md`。

## 验证状态

本文描述的是插件的设计行为；测试方式见仓库测试套件与 README §10，已知限制见 README 的「已知限制」一节。当前测试值：引擎单测 **617**（1 skipped）、Node 插件测试 **68/0**、`tools/verify.mjs` **135/0**、`tools/verify_memory.mjs` **40/0**、`tools/verify_hear.mjs` **12/0**（语音验收走它，不出声、不上传）。
