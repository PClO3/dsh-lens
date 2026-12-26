# dsh-lens

**一句话：给 DSH 模型一副「看屏幕的透镜」和一双「点得准的手」——像素截图 + Windows 内置 OCR + 视觉编号（SoM），不读 UIA / MSAA / 可访问性树。**

English: a UIA-free computer-use plugin for DeepSeek Harness. It sees pixels (screenshots + Windows OCR + classic CV), numbers what it sees, and drives the mouse and keyboard with `SendInput`.

> 当前状态：**v1.14.0（2026-12-23 动作提速与准确度恢复，保留紧凑单入口省 token）**——针对 v1.12/v1.13 实测「响应变慢」修复：保留 `compactTools: true` 单 `lens` 元工具（工具 schema 仍只有约 2.2k 字符），但把「靠截断信息省 token」改成「靠少往返、批量、一次给够、缓存真命中省 token」。要点：① 截图与 `act` post 统一默认 **1024** 宽，引擎内部固定分析档（`1024 / 250 文本 / 24 控件`）共享热缓存，视图投影在 server 层按请求切片/重画，不再因宽度或条数不同互相顶掉缓存；`act` post 不再绕过热缓存。② 引擎侧 `last_shot` 始终保留全量控件/编号与全量 OCR（`all_texts`），`find` / `probe find` 优先搜全量（未命中自动补一次新鲜 OCR），不再漏检只列 5/10 行之外的文字。③ `find` 支持 `near:[x,y]` 就近消歧直接选定最近候选；`focus_window` 支持 `hwnd/pid/title_contains`（并支持恢复隐藏窗口，`include_hidden`）；`type`/`key` 可直接带目标自动先点后执行，`type` 支持 `submit:true`；单条动作 `expect` 透传并自动归一 `window_title_contains→window`。④ 紧凑 `lens` 层做参数容错（`tool:"click"` 等动作直达、`text`→`find`、别名映射、`memory card` 的 `max_chars` 自动夹取到 200..2000 等），减少 `bad_args` 白跑轮次。⑤ 展示清单默认 24 控件 / 20 行文字（文字带中心坐标）、`recall` 默认 **180 字**预览（`full:true` 给完整正文）、`wait` 超时不再劝「加大 timeout 重等」。⑥ persona 与提示词修正：切窗口优先 `focus_window`（禁止不必要的 pwsh/C# 切窗绕路）、记忆按需 `recall` 不强制每次先查、做完保持目标窗口在前台（**不主动把 DSH 窗口调回前台**，用户明确要求才切回）。⑦ OCR 统一 `recognize_image` 原尺寸 BMP 直送（BMP 失败自动换 PNG 一次；超过引擎 `max_dimension` 由 PowerShell 原生解码缩放；不做会掉小字召回的 Python 预缩——实测 2048 预缩字符召回掉到 94.15%，已撤销）。详见 §3「省 token 与提速兼顾」与 [docs/TOKEN.md](docs/TOKEN.md)。
> **历史版本（v1.13.0 / v1.12.0）**：**v1.13.0（2026-12-22 语音输入状态小浮窗）**——加入语音输入状态小浮窗（默认开）：按 `Ctrl+Alt+Z` 屏上出现胶囊提示——录音中（本地计时 `0:03`）→ 识别中… → 已发送 / 识别失败 / 没有可插话的会话 / 已冻结·语音已取消，终态几秒自动隐藏；不抢焦点、鼠标穿透、不污染截图；`hotkeys.voiceIndicator` / `hotkeys.voiceIndicatorPosition` 可配（见 §3「全局热键」）。**v1.12.0 省 token（800/640、10/10、5/5、80 字预览为 v1.12–v1.13 时期默认值，v1.14 已调整为 1024、24/20、180 字）**：full 预设新增 `compactTools: true`：12 个 `lens_*` 基础工具收成单个 `lens` 元工具（`{"tool":"screenshot|act|…","args":{…}}`，参数/返回/渲染不变），工具 schema 从约 2.0 万字符压到约 0.2 万，系统提示改用紧凑版并写入各 tool 常用参数、强调「能连续做的动作合成一次 act」。经典 12 工具模式仍是代码默认（`compactTools:false`），自定义预设不受影响。详见 §3「省 token 与提速兼顾」与 [docs/TOKEN.md](docs/TOKEN.md)。**v1.11.0（2026-12-22 省 token）**——在 v1.10.1 基础上新增省 token 默认值（截图默认宽 1024、截图清单 16/16、动作后清单 8/8、召回 140 字预览）；**v1.10.1（2026-12-22 实机反馈修复）**——合并 v1.8.4（**跨应用拖放白名单** `cross_app_drag_targets` 默认仍拒绝；安全加固与松手前复核，见 [docs/CROSS_APP_DRAG.md](docs/CROSS_APP_DRAG.md)）与 v1.9.0（**全局热键**：`Ctrl+Alt+Z` 语音插话、`Ctrl+Alt+X` 急停/解除），并新增「**类 Skydive**」体验：活帧缓冲（`liveframe.py`，截图回执带 `frame_age_ms`）、`lens_act` 动作后同轮返回截图（`post`）与前后变化摘要、`lens_wait` 高频轮询（30ms 粒度）、速度档 `speed`、屏上叠加标注 `lens_overlay`（鼠标穿透、不污染截图）、用户接管检测与双击 Esc/屏上停止按钮急停、`lens_status action=resume` 恢复。所有「实时」都在本机引擎里跑，**不会把连续画面/音频流式喂给模型**（每个模型步至多 1 帧图，见 [docs/SKYDIVE_LIKE.md](docs/SKYDIVE_LIKE.md)）。与 `dsh-cu-n1`（UIA 路线）**能力对标、实现路线不同**。**v1.10.1 修复（实机试用反馈）**：抓屏默认不带 `CAPTUREBLT`（后台活帧/热缓存高频抓屏不再让鼠标指针闪烁；确需抓其它 layered 窗口可设 `CU_LENS_CAPTUREBLT=1`）；`takeover` 默认改为 `false`——用户动鼠标/键盘不再打断 Agent，只有 `Ctrl+Alt+X`、双击 Esc、屏上停止按钮才急停/暂停（需要旧行为可设 `takeover: true`）；`Ctrl+Alt+Z` 语音插话不再被误判为接管，说完即 steer 进运行中会话。测试与验证方式见 §10；本文不写未验证的性能承诺。
> **版本说明**：v1.10–v1.13 为本地迭代版本，未单独公开发布；本仓库上一次公开版本为 v1.8.3。

> **截图附图修复（2026-12-26）**：工具原先在保存截图后报 `读取/保存截图失败（…）：cannot get property "saveImage" without inject`。原因是真实 Cordis 插件 `ctx` 是 Proxy，直接读取未 inject 的 `ctx.saveImage` 会抛错，被外层 catch 误报为保存失败。现改为优先 `ctx.get('attachments')`（直接 `ctx.saveImage` 仅作旧宿主/测试兜底且整体 try/catch），`persistEngineImage` 返回 `image_disk` / `image_attach`，截图结果与 `lens_act` post/extra 均带这两个字段；`lib/render.js` 分别渲染「截图已写入磁盘（N 字节）」与「未附图：原因…可用内置 read_image 工具读取该路径」，不再误报「本机没有可用的附件服务/保存失败」。回归用例见 `test/plugin.test.mjs`。

> **说话时屏蔽其他应用声音（设置开关 `voiceMuteOthers`，默认开）**：`Ctrl+Alt+Z` 录音期间，抖音/浏览器/音乐等其他应用不再出声，停止/取消/急停/超时后自动恢复。Lens 录音走 winmm MCI waveaudio，不会触发 Windows「通信活动」闪避，因此由 `engine/audio_duck.py` 显式枚举活动输出端点上的音频会话，对「非本进程、Active、未静音、音量>0」的会话调用 `ISimpleAudioVolume::SetMute(TRUE)`，每 0.25s 重扫；停止/取消/急停/超时/退出时全部还原，原本静音的会话不动。会话实例 ID 记在 `<home>/voice/duck-state.json`，助手异常退出后下次启动或下次录音前自动恢复。开关位于 Lens 设置页「说话时屏蔽其他应用声音」，写 `<home>/settings.json` 的 `voiceMuteOthers`；热键助手每次开始录音现读，保存后下一条语音立即生效。`lens_status` 增加 `voice_mute_others` 与 `audio_duck_ready`。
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

## 3. 十四个工具速查（full 预设默认合并为单个 `lens` 元工具）

注册名统一用 `lens_*`，**不与已安装的 `dsh-cu-n1` 的 `cu_*` 撞名**，两个插件可以同时安装。工具参数为 snake_case；完整 schema 以工具说明为准。

> **v1.12.0 起 full 预设默认 `compactTools: true`**：下表 12 个基础工具合并为单个 `lens`，调用写成 `lens {"tool":"screenshot","args":{…}}`（子工具名写短名或 `lens_xxx` 全名均可，字段也可平铺在 `tool` 同级）。参数校验、返回数据、渲染与错误语义不变；`lens_harness` / `lens_toolkit` / 工作区 `lens_ws_*` 仍单独存在。配置 `compactTools: false`（代码默认）即恢复下表 12 个独立工具。

| 工具名 | 作用 | 关键参数 |
|---|---|---|
| `lens_screenshot` | 截当前前台窗口（默认）、全屏、指定窗口或任务栏；返回 PNG、控件清单、OCR 文本清单与可点编号。可选 `anchors`：按上一张截图里的框做视觉锚点复查（`anchors` 非空走独立冷路径）。默认宽度 1024 与其它截图/post 共享热缓存；引擎 `last_shot` 保留全量 OCR（`all_texts`）供 `find`。 | `target`、`window_title_contains` / `window_hwnd` / `window_pid`、`region`、`marks`、`ocr`、`max_width`（默认 1024）、`max_texts`（默认展示 20 行，显式传最多切 120 行）、`max_controls`（默认展示 24；编号徽章统一最多 24 个，传更大值不增加徽章）、`include_chrome`、`settle_ms`、`anchors` |
| `lens_act` | 执行 1–20 个动作：`click` / `double_click` / `right_click` / `move` / `drag` / `type` / `key` / `scroll` / `focus_window`。目标：`mark` / `find`（可带 `match_index` / `match_text` / `near:[x,y]` 消歧，`near` 多候选直接选最近）/ `x,y` / `ix,iy` / `anchor` / `image`；`type`/`key` 可直接带一种目标（自动先 `click` 再执行），`type` 可带 `submit:true` 输完回车；`focus_window` 支持 `title_contains` / `hwnd` / `pid` 三选一（恢复最小化与隐藏窗口）。**默认动作后同轮返回截图 `post`（1024 宽，走共享热缓存）与前后变化摘要**，post 文本优先列操作点附近（默认 20 行、24 控件），`last_shot` 仍是全量（等画面稳定或超时；`return_image:false` 可关）；被急停/屏上停止按钮暂停时（或显式开启 `takeover:true` 后真人键鼠触发接管时）顶层 `ok:false`、`error.code="user_paused"` 并暂停（接管时 `took_over:true`）；宿主取消时立即在安全点停止并返回 `ok:false,cancelled:true`（不置暂停态）。 | `actions`、`stop_on_error`、`settle_ms`、`expect`（支持 `text`/`window`/`pixel`/`change`/`file` 与 `any`/`all`）、`foreground_required`、`return_image`、`post_max_width` |
| `lens_probe` | 只读查询，不回图：`windows` / `processes` / `screen` / `pixel` / `pixel_region` / `ocr` / `find` / `controls` / `image`（图片模板定位）/ `file` / `dir` / `clipboard` / `status`。 | `kind` 加对应参数（如 `x`/`y`、`path`、`query`、`region`、`box`） |
| `lens_wait` | 等条件成立：`text`（出现/消失）、`window`（出现/消失/标题含）、`pixel`（某点颜色）、`change`（区域变化）、`file`（出现/消失）、`time`、`stable`（画面静止）。有活帧缓冲时 `pixel`/`change`/`stable` 默认 80ms 高频轮询（`interval_ms` 范围 30..2000）。宿主取消时立即返回 `ok:false,cancelled:true`（不再等满 `timeout_ms`）。 | `condition`、`timeout_ms`（必填，1..`waitMaxMs`，默认上限 1200000）、`interval_ms` 及条件参数 |
| `lens_vis` | 画面比对的会话/全局开关与状态；优先级：环境变量 `CU_LENS_VIS` > 会话 > 全局 > 默认。 | `action`（`on`/`off`/`status`）、`scope`（`session`/`all`） |
| `lens_hear` | 听**电脑正在播放的声音**（系统混音环回，不是麦克风）并转成文字，走 DeepSeek ASR（不用 Windows 自带听写）。默认先等声音出现，听到后录到静音自动停；先删录音再返回文本；宿主取消时立即退出、不上传 ASR。 | `seconds`（≤600，默认 30；超 120 秒自动切片）、`wait`、`wait_timeout_ms`、`silence_ms`、`min_ms`、`threshold_db`、`device`、`keep`、`devices` |
| `lens_remember` | 记一条带类型、来源和有效期的经验。重复文本自动合并；`topic` 相同的新条目自动取代旧条目。 | `text`（必填，≤2000 字）、`kind`（8 种，默认 `note`）、`scope`、`tags`、`topic`、`supersedes`（≤8 个 id）、`ttl_days`（1..3650）、`valid_from`（ISO 8601，事实开始成立的时间，可写过去）、`valid_until`（ISO 8601）、`wrong`/`right`（`misconception` 必填，各 1–500 字）、`trigger`、`confidence`（0..1）、`source`（`user`/`tool`/`observation`/`inferred`，默认 `tool`）、`evidence_note` |
| `lens_recall` | 按关键词召回记忆，返回类型、状态、时间与相关度；默认只返回 `active` + `stale`；默认每条给 **180 字预览**（触发 40 字，`full:true` 返回完整正文不截断）。 | `query`、`scope`、`kind`、`status`（`active`/`stale`/`expired`/`retired`）、`include_expired`、`limit`（默认 10，范围 1..100，Node 与引擎一致）、`full`、`useful` |
| `lens_forget` | 按 id 硬删除一条记忆，不可恢复。 | `id` |
| `lens_memory` | 维护记忆库：`status` 看总数/状态/类型与卡片路径；`maintain` 重写为 v2、去重、重算卡片；`confirm` 把「待确认」条目确认回 `active`（`activity` 顺带续期）；`retire` 软删除并保留历史；`card` 生成/查看当前卡片；`export` 导出到 `<home>/memory.export.json`。 | `action`（`status`/`maintain`/`confirm`/`retire`/`card`/`export`）；`id` 或 `ids`（`confirm`，二选一）、`reason`（`retire`）、`max_chars`（`card`，200..2000，默认 700） |
| `lens_overlay` | 在屏幕最上层画标注（**鼠标穿透、不抢焦点、不污染 lens_screenshot**）：文字（多行/角落停靠）、圆圈、矩形、箭头、线段；按 `id` 更新/删除，`ttl_ms` 到期淡出，`clear` 清空。 | `items`（≤64 条，`type` + 坐标/文字/颜色/`ttl_ms` 等）、`clear`、`delete`、`delete_ids`、`ttl_ms` |
| `lens_status` | 健康检查与恢复：版本/Python/平台、引擎 home、OCR/输入、护栏、热键（含双击 Esc）、速度档、活帧缓存、叠加层数量、暂停/接管状态、记忆摘要；`action="resume"` 解除急停/暂停冻结。 | `action`：`status`（默认）/ `resume` |
| `lens_harness` | 查看/重载**本工作区自设 harness**（默认 `.lens/HARNESS.md`，Agent 用标准文件工具自己改，下一次模型步热加载进系统提示；不执行文件内容）。 | `action`：`status`（默认）/ `reload` |
| `lens_toolkit` | 管理**工作区自造工具**：查看/重扫工作区 `.lens/tools/*.json` 并热注册/注销 `lens_ws_*` 工具（按 Agent 作用域），给清单+脚本模板；不改 profile、不重启。 | `action`：`status`（默认）/ `reload` / `example` |

**宿主取消语义（2026-12-26 增补）**：在 DSH 里用户中止正在执行的 `lens` / `lens_wait` / `lens_act` / `lens_hear` 调用时，插件用 `exec.signal` 立即通知引擎在安全点停止：桥接为 `wait`/`act`/`hear` 注入内部参数 `_cancel_file`，在途取消立刻以 `cancelled` 结束本次调用（不再等满 `timeout_ms`），迟到的引擎响应随后被丢弃并清理取消文件；引擎侧在 wait 轮询/time 切片、动作批次与 expect/post、录音/转写各阶段检查取消，返回 `cancelled:true, error.code="cancelled"`（`act` 为 `ok:false,cancelled:true,stopped:true`），**不置 `paused`/`took_over`、不冻结 lens**（与 `Ctrl+Alt+X` 急停的 `user_paused` 不同），`lens_hear` 取消不上传 ASR、不保留 WAV。`see`/`probe` 等在途不可取消的只读短调用会等引擎完成再返回，避免「JS 已返回但引擎仍在动」的假取消。宿主侧最终仍显示工具被中止（aborted）；不杀引擎进程，热缓存与状态保留。详见 `docs/PROTOCOL.md` §A.3/A.4/A.9/C。

### 省 token 与提速兼顾（v1.14.0 更新）

**full 预设默认启用 `compactTools: true`（单入口 `lens` 元工具）**：12 个基础工具收成 1 个 `lens`，参数为 `{"tool":"screenshot|act|probe|wait|…","args":{…}}`。v1.14 保留这个省 token 的最大头（Lens 相关工具 schema 从 v1.11 经典的 **21,085** 字符降到 **2,236** 字符（含 `lens_harness`/`lens_toolkit` 共 3 个工具 JSON 总字符）），同时把 v1.12/v1.13 里「把引擎返回也截到 5/10 行」的做法撤掉——因为那会让 `find`/`mark` 漏检、逼模型补截图，既慢又更费 token。现在：**引擎分析层保留全量**（`last_shot` 存全量 `all_texts` 与全量编号控件，固定分析档共享热缓存），**展示层按需投影**（文本默认列 24 控件 / 20 行，文字带中心坐标，post 优先列操作点附近）。紧凑层同时增加参数容错（支持 `tool:"click"`/`"focus_window"`/`"windows"` 等直达名、字段别名、参数范围自动夹取），经典模式保持严格 `bad_args` 校验不变。**经典 12 工具模式仍是代码默认**：`compactTools: false`，只有 full 预设模板开了 `true`；`lens_harness` / `lens_toolkit` / 工作区 `lens_ws_*` / 标准工具全部不受影响。

| 项 | v1.10.1 | v1.11.0 | v1.12/v1.13 默认（旧） | **v1.14.0 默认** | 想多要/调小方式 |
|---|---|---|---|---|---|
| 工具入口 | 12 个 `lens_*` | 12 个 `lens_*` | 1 个 `lens`（`compactTools:true`） | **1 个 `lens`**（保留；3 工具 JSON 共 2,236 字符） | 配置 `compactTools: false` 恢复 12 个工具（14 工具 JSON 共 22,259 字符） |
| 截图宽度 `maxWidth` | 1280 | 1024 | 800 | **1024**（统一分析/缓存档） | 单次 `max_width:1280`（命中缓存只重画，不重跑 OCR）或 `0` |
| 动作后截图 `postMaxWidth` | 1280 | 1024 | 640 | **1024**（与截图同档共享缓存） | `post_max_width` 或配置 `postMaxWidth` |
| 截图展示清单（渲染） | 20 行 / 24 控件 | 16 / 16 | 10 / 10 | **20 行 / 24 控件**（带文字中心坐标） | `max_texts`（≤120）；徽章统一最多 24 个；不影响 `find` 全量检索 |
| `lens_act` 的 `post` 清单 | 20 / 24 | 8 / 8 | 5 / 5 | **20 行（就近优先）/ 24 控件** | 传 `post_max_texts` / `post_max_controls` 切片；不影响 `find` |
| `lens_recall` 单条 | 300 字全文 | 140 字预览 | 80 字预览（触发 30） | **180 字预览**（触发 40） | `full:true`（完整正文，不截断） |
| 预设 persona（`prefix`） | 1,269 字符 | 853 字符 | 456 字符 | **569 字符** | — |
| 紧凑静态段合计（工具+USAGE+persona） | — | 23,979（v1.11 经典） | 6,309 字符 | **7,313 字符** | 仍比 v1.11 静态段少约 **69.5%** |
### 放权层：工作区自设 harness + 工作区自造工具 + 全工具预设（v1.8.x，2026-12-19）

设计理念：权限是必答题，但核心是**放权**——让 Agent 能改自己的约定、攒自己的工具，而不是把它定死。本插件只做「读工作区文件 → 热加载」，**不自己造沙箱、不执行 harness 里的代码**；改文件由 Agent 用标准文件工具完成，受 DSH 的沙箱、权限与审批约束。

- **约定层 `.lens/HARNESS.md`（v1.7.0）**：可选文件，不存在零开销；系统提示动态段 `dsh-lens-harness`（order 122，每次组装重新读盘）→ 修改下一次模型步生效、无需重启。BOM/CRLF、空文件、目录/无权限错误、截断（`harnessMaxChars` 默认 16000）等容错。只作为提示词注入，不执行文件内容。
- **工作区自造工具层 `.lens/tools/`（v1.8.0）**：
  - 一个工具一个 `<短名>.json` 清单（`name`、`description`、`command`、`parameters`=JSON Schema 子集，可选 `timeoutMs`/`enabled`；未知字段报错）。`command` 是实际执行命令，工作目录=会话工作区，调用参数 JSON 从 **stdin** 传入；`stdout/stderr/退出码` 成为工具结果。
  - 注册名自动为 **`lens_ws_<name>`**；创建/修改/删除清单或 `enabled=false` → 下一次扫描注册/更新/注销；`lens_toolkit action=reload` 立即重扫并报告 `added/updated/removed`；装配提示看到工作区时会异步调度重扫，文件监视（`fs.watchFile`，persistent:false）提前感知变化。**不用改 profile/插件、不用重启 DSH**。
  - **按 Agent 作用域注册**：通过 `agent.ctx.tools.register` 注册，只对该会话可见；不同工作区各自一套工具，不串、不污染全局工具表。宿主没有 agent 作用域时退到插件作用域，并对跨工作区同名做占用报错 + 执行时校验 `WORKSPACE_MISMATCH`。
  - **权限用 DSH 自己的沙箱**：执行经 `ctx.shell.resolve/execute` + 当前会话 `sandboxPolicy.resolve({session})`；**服务获取统一先 `ctx.get(name)` 再单独尝试 `ctx[name]`**（真实 Cordis 中读未 inject 的 `ctx.shell`/`ctx.sandboxPolicy` 属性本身会抛错——v1.8.1 修复；v1.8.0 因此报 `SANDBOX_UNAVAILABLE` 且 `lens_toolkit status` 报工作区无法确定）；**`stdin` 传字符串 `JSON.stringify(payload)`**（`ShellExecRequest.stdin: string`，底层执行器自己包装成子进程 stdin；v1.8.2 修复 v1.8.0/1 传 `{data}` 对象导致 `The "chunk" argument must be of type string... Received an instance of Object`）；沙箱/策略服务缺失，或执行器不提供沙箱而策略不是 `danger-full-access` 时 **fail-closed 拒绝执行**（不裸跑）。不通过沙箱的越界会得到 `SANDBOX_DENIED`；没有在插件里做 escalation 审批，需要更宽权限时走 DSH 正常权限流程/用户决定。
  - **保护与黑名单**：`PROTECTED_TOOL_NAMES` 硬编码核心 `lens_*`（含 `lens_harness`/`lens_toolkit`）与 DSH 标准/保留工具名；工作区清单只可能产生 `lens_ws_*`，不能覆盖/删除核心工具。**热键/危险窗口护栏**仍是 `engine/guard.py` 内置默认 + `<home>/guard.policy.json` 仅并集追加；工作区 harness/工具清单没有入口改它，要改只能改插件源码。
  - **软规则**：`lib/prompt.js` 第 14/15 条与预设 persona 把「任务结束把 DSH 窗口调前台」「要不要先问用户」写成默认规则，用户明确说不要/已授权时听用户的；不硬编码强制 focus；提示词不再枚举具体工具名（以当前工具列表与说明为准）。
  - **配置开关**：`toolkitInject:false` 关闭工作区工具层（不注册 `lens_toolkit`、不扫描）；`toolsDir` 可改清单目录；`harnessInject:false` 关闭 harness 段与 `lens_harness`；`systemPrompt:false` 只关提示段。
- **全工具预设**：`presets/lens-full.patch.yml` 是「电脑操作(Lens · 全工具)」预设模板 = 当前 DSH 0.3.0-rc.2 **标准模式全套工具插件**（24 项）+ `dsh-lens`；persona 改成能力导向（屏幕操作 + 标准工具 + 放权层/护栏说明/默认收尾软规则，**不列举工具名**）。写入 profile 并重启 DSH 后生效；使用前把文件末尾 `cu-lens.name` 的占位路径改为本机 `index.js` 的绝对路径（正斜杠）。

### 流程工具（`lens_flow` / `lens_flow_<name>`，放权 2.0）

> 状态说明：本框架已实现并通过离线 84 例 + 故障注入 14 例 + 自建 fixture 非外发桌面实测，**代码默认 `flowExternalRequireHostApproval: true`**（宿主 ask 硬门在真宿主实测通过前保持开启，默认等价于**不开放 `external_effect` 外发流程**）。管理工具 `lens_flow` 为常驻第 15 个核心工具（`compactTools: true` 下与 `lens`/`lens_harness`/`lens_toolkit` 并存）。

- **是什么**：工作区 `.lens/flows/<name>.json` 里的声明式流程清单（参数 schema + 1..12 个步骤，每步 1 个原生动作或纯等待，可带只读门 `when` 与后置断言 `expect`）。插件经现有 `EngineBridge` 直接发 `probe`/`see`/`act`/`wait`，编译成普通工具 **`lens_flow_<name>`**；一次调用跑完才回模型，中间不经 LLM、不走 `ctx.shell`、不 spawn 子进程（仅用 bridge 与引擎通信）。不覆盖的场景失败即停、交回手动 `lens_probe`/`lens_act`。
- **管理工具 `lens_flow` 8 个 action**：`status`（默认，看状态/额度/错误/草稿/候选/遗留 inflight）、`example`（返回 `local_write` 与 `external_effect` 两份可过校验模板）、`draft`（从刚成功的 `last_act` 机械转换或接收手写 `manifest`，只写 `_drafts/`）、`validate`（纯静态校验）、`test`（**只 dry-run**：出动作计划 + 只读探针，`probe find` 一律带 `use_last_shot:false`，不调 `act`/`wait`）、`install`（唯一启用入口，需 `user_confirmed:true` + 宿主 `tools/pre-execute` ask 批准，不分 risk）、`retire`（注销为 `retired`，永不删文件/历史）、`rollback`（从 `_history` 回滚，默认不清 `locked`，需 `unlock:true` 才解锁）。
- **目录与审批**：清单 `<workspace>/.lens/flows/<name>.json`；草稿 `_drafts/`；历史 `_history/<name>@v<N>.json`（每次批准归档被批准字节，全局 ≤32）；信号 `_signals.json`（只记骨架指纹不存正文）。**审批哈希、统计、锁、生效确认模式在 `<home>/flows/<wsKey>.json`**（账本原子写保留 `.bak`，损坏读 `.bak`，全坏 fail-closed 不注册任何 flow）。文件里**不写 `enabled`**；手改清单字节 → `flow_hash_changed` 自动注销转 `needs_reapproval`，需重新 `install`。
- **三句话心智模型**：`when` 管「要不要做」（假 → `skipped` 跳过，继续下一步；探针报错 → `probe_error` 中止，绝不当 false）；`expect` 管「做完有没有成」（编译为独立 `wait`，超时 → `expect_failed`，按 `on_fail` 处理）；`scenario` 管「准不准在这做」（**所有含 `do` 的流程强制 `scenario.process` + pin**：pin 在首个真正执行的 `do` 步预检钉住当前前台 hwnd、永不改，每步 `do` 前重新 `probe windows` 核验，三码 `scope_not_found` / `scope_not_foreground` / `scope_mismatch`）。
- **DSL 边界**：动作只收 `click`/`double_click`/`right_click`/`type`/`key`/`scroll` 6 种，目标只用 `find` 文字锚点（禁 `x/y`、`mark`、`move`、`drag`、`submit:true`、`focus_window` 等，`focus_window` 报 `E_DO`——换窗先手动切好再调）。`when` 4 模板（C1 参数选支纯 JS、C2 窗口出现/消失、C3 前台匹配、C4 前台文字 `use_last_shot:false`）；`expect` 4 模板（`text`/`text_gone`/`window`/`window_gone`）。`{{name}}` 占位符只在白名单字段、单遍字面替换（实参含 `{{x}}` 不二次展开；`\n`/`\r`/`\t` 与超长文本在入口全步替换预检一次拦下，`bad_args` 零请求）。`risk` 结构下界：`read` ⇔ 无 `do`；`key` 主键 `enter` 或 `type` 后接任意 `key`/`click` 族步 → 必须 `external_effect`。
- **新鲜度与回帧**：含 `find` 的 `act` 步前发新鲜 `see`（本 run 上一条 `post`/`see` 距今 `< flowFreshFrameMs`（默认 500ms）可省）；`act` 固定 `return_image:true`，只把回帧给模型（本 run 最后带图 `act` 响应 → 最近成功 `act` 的 `post` → 无则 `null`），中间图丢弃不增 token。用量只写结果页脚与 `status`，**不热改工具描述**（保前缀缓存）。
- **外发安全闸（`external_effect`）**：生效 `confirm_mode` 只认 `install` 时宿主 ask 批准（`every` 每次 ask；`first_n` 前 N 次成功调用才消耗计数、失败不消耗 N；`auto` 只能经 install ask 显式选择）。`tools/pre-execute` 对 `install`/`rollback`/`retire` **不分 risk 每次 ask**；宿主缺 ask 能力/无通道 → `host_approval_unavailable`（状态不变零写入）；宿主拒绝/超时（无人应答）→ 宿主不调 handler、无 flow 结果码、钩子审计只记 7 键简式 `host_ask`/`host_approval_denied`（不记 reason 全文）。外发额外要求 `takeover:true`（否则 `takeover_required`；`takeover` 默认仍为 `false`）。`unknown`（act 已发出结果不确定，或 `executed_actions≥1` 后任何非 ok）→ `state=locked` 立即注销，只能用户经 ask 批准 `rollback(unlock:true)`/`install`/`retire` 解除。`flowExternalRequireHostApproval` 是用户手改调试开关，改 `false` 只关外发 flow 工具的 ask 并在 `warnings`/`status` 醒目提示，管理动作 ask 不受影响；**真宿主 ask 实测通过前必须保持 `true`**。
- **生命周期**：活跃 = 账本 `state=active`（含 `unstable` 标签者）≤8、描述合计 ≤1200 字、单条 ≤200 字（拼装公式最大 186）、`flows/*.json` ≤32；连败 3（外发 2）→ `disabled_failed`（只计 `not_found`/`expect_failed` 等流程自身失败）；`env_fails` 连 5 只标 `unstable` 不停用；外发 `gate_block` 连 3 → `stale`；14 天无成功复用 `hidden`、60 天 `stale`、90 天只建议 `retire`（永不自动删）。3 秒内同 agent 同参数成功调用 → `duplicate_call`（零引擎请求，外发落盘 `last_success` 跨重启仍拦）。FlowTurnLock 每 bridge 一把 20s FIFO 锁，等待超时报 `busy`。
- **15 个流程配置键（已进 `DEFAULTS`）**：

| 配置项 | 默认值 | 含义 |
|---|---|---|
| `flowsEnabled` | `true` | 流程层总开关（false 不注册 `lens_flow`/flow 工具、不 watch、不记账） |
| `flowMaxActive` | `8` | 活跃流程上限（`state=active` 计；第 9 个 install 返回 `active_limit`） |
| `flowMaxSteps` | `12` | 清单 `steps` 上限（1..12） |
| `flowMaxMs` / `flowMaxMsCap` | `90000` / `180000` | 清单 `timeout_ms` 默认值 / 上限（自 handler 入口起算，含锁等待） |
| `flowFailThreshold` / `flowExternalFailThreshold` | `3` / `2` | 非外发 / 外发 `consecutive_fail` 自动停用阈值（→ `disabled_failed`） |
| `flowEnvUnstableThreshold` | `5` | `env_fails` 连续 ≥5 标 `unstable` 标签（不停用） |
| `flowHideDays` / `flowStaleDays` / `flowRetireDays` | `14` / `60` / `90` | `hidden` / `stale` / `retire_recommended`（只建议不删）时间阈值（天） |
| `flowSignals` | `true` | 候选信号与动态段提醒开关（false 只记账不提醒；动态段 `dsh-lens-flows` order 123 平时空串） |
| `flowAuditMaxBytes` | `1048576` | 插件 flow 审计 JSONL 轮转阈值（`<home>/flows/<wsKey>.audit.jsonl`，>1 MB 轮转，写失败不阻断 run） |
| `flowExternalRequireHostApproval` | `true` | **真宿主 ask 实测通过前必须 true**；false 仅关外发 flow 工具 ask 硬门并在 warnings/status 提示，管理动作 ask 不受影响 |
| `flowFreshFrameMs` | `500` | 含 `find` 的 `act` 步前新鲜 `see` 的跳过窗口（本 run 上一条 `post`/`see` 距今 <500ms 可省） |

- **桌面实测与环境提醒（离线 fixture + 真引擎实测）**：自建 `CU-LENS TESTBED` fixture + 真引擎下，`local_write` 三种形状（2 步 click+type、3 步带 expect、C1 参数 when 选支）实际执行合计 **65/65 严格成功（100%）**（另有 15 次超快间隔下同参数调用被 `duplicate_call` 正确拦截且 0 引擎请求）；`return_image:true` 额外耗时实测均值约 389ms（p50 368ms），`probe find(use_last_shot:false)` 105/105 命中、均值约 184ms。注意：**DSH 运行时目录（`~/.dsh/dsh-runtimes/...`）下的 Python 被系统标了 Low Integrity 标签**，未显式设 `pythonPath` 时自动探测会命中它，导致真实键鼠注入被系统静默拦截；做真实桌面动作需确保 `pythonPath` 指向正常 Medium IL Python（建议在 profile 的 `pythonPath` 中显式指定）。

### 设置面板（Lens 设置页，2026-12-26 新增）

在 DSH 设置弹窗新增 **Lens** 页，四项设置保存到 `<home>/settings.json`、立即生效：

- **给 Agent 定的规矩**：保存后作为动态系统提示段 `dsh-lens-rules`（order 124）注入模型，实时读取、无需重启或新会话。
- **Lens 工具授权**：三档——`ask`（每次调用都询问）/ `session`（本会话询问一次）/ `allow`（直接允许，默认）。前两档在每次/本会话首次调用 `lens` / `lens_*` 工具前弹出**置顶授权弹窗**（屏幕最上方，独立 Python/tkinter 小窗，直接点「允许」或「拒绝」，不需要切回 DSH 页面；允许前不执行）：`ask` 每次调用都问、只放行这一次；`session` 首次询问是否允许本会话往后使用，同意后本会话后续调用不再询问，新会话/重启/切档后重新询问；模型应先说明想做什么、为什么；审批文案只含工具名与安全摘要，不含模型输入正文；弹窗失败按拒绝处理（fail-closed）。流程层既有 ask（如 install / 外发 flow）也走置顶弹窗、只算本次确认。
- **打字方式**：`gradual`（默认，swift 逐字）或 `instant`（turbo 一次全输入）；作用于 `lens_act`（含紧凑 `lens`）与流程 `type` 步的默认 `pace`，单次调用显式 `pace` / `cps` 仍优先。
- **说话时屏蔽其他应用声音**：`voiceMuteOthers`，默认 `true`（录音期间临时静音其他正在出声的应用，停止/取消后自动恢复，详见 §3「全局热键」与 §7 边界）；`false` 时保持其他应用照常出声。保存后下一条语音立即生效（不需要重启热键助手）。

设置页需要 profile 根层加一条 `settingsOnly: true` 的 Lens 全局行（DSH 客户端模块只扫描根层 Loader entries，预设内的行不会被发现；该实例只注册 `/lens/settings` 与 `/lens/voice-target` 两条接口路由，不建引擎/工具/热键）。完整 YAML 示例、数据格式、API、优先级与回滚见 [docs/SETTINGS.md](docs/SETTINGS.md)。离线测试：`node test/settings.test.mjs`（含置顶弹窗管理器、三档授权与设置存储）；真机设置页与置顶授权弹窗按 [tools/smoke.md](tools/smoke.md) §11 冒烟。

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

### 全局热键：语音插话 + 急停（v1.9.0）

电脑被 Agent 接管时，鼠标键盘都够不到 DSH 窗口，这个功能给你两个**任何时候都能按**的全局热键（默认只有「Lens · 全工具」预设开启）：

| 热键 | 行为 |
|---|---|
| `Ctrl+Alt+Z` | **语音插话**：按一下开始录音（一声高提示音），再按一下结束（一声低提示音）→ DSH 官方语音识别转文字 → 以 `[用户语音插话] …` 的形式、用 `steer` 模式插进**正在运行**的会话，模型下一步就能看到，不用等这一轮跑完。识别成功两声短高音；失败/没听清/没有运行中会话是低音提示。 |
| `Ctrl+Alt+X` | **急停 / 解除**：第一次按＝冻结 lens（后续键鼠动作一律返回 `user_paused`）、立刻打断正在执行的引擎操作（在途的 `lens_act`/`lens_wait` 等不等超时直接失败）、取消所有运行中的普通会话；再按一次＝解除冻结（lens 下次调用会重新拉起引擎）。 |

**目标会话怎么选**（语音插话；2026-12-26 按使用习惯定的优先级）：

1. **你自己点选**（最优先）：鼠标移到侧栏会话行，点行尾的麦克风按钮——
   - **单击**：下一条语音发给它（发完自动取消，之后回到下面的默认规则）；
   - **2 秒内连点两下**：锁定，之后每条语音都发给它（写入 `<home>/voice_target.json`，重启 DSH 仍保留）；
   - **再点一下**（已选中的会话）：取消；点别的会话则改选它（单次）。选中的行在时间旁显示「下一条」/「锁定」小角标。
2. **有运行中的普通会话** → 发给它；多个在运行时：DSH 主窗口标题对上的那个优先，其次**本插件所在预设**的会话（全工具预设就是 `computer-use-lens-full`），同一预设还有多个就选最近活跃的（`updatedAt` 最大）；
3. **没有运行中的会话** → 跟随当前打开的会话：读 DSH 主窗口标题（形如 `<会话标题> — DeepSeek Harness`）匹配会话标题；面板页/无标题/标题对不上时不硬猜，继续往下；
4. **记住上次**：上次语音成功发到的会话（还在的话）；
5. **最近活跃的普通会话**（非子代理、非侧分支、非空白）作为新一轮（急停之后可以先说「继续，但别点那个」再让它跑）；
6. 连普通会话都没有 → 不发，低音提示 + 写日志。

选中/上次的会话若已被归档/删除，下次发送时会自动清掉选择并继续按后面的规则找。界面（小浮窗、`lens_status`）只显示会话标题，**不显示 session ID**；`<home>/hotkeys.log` 仍记录目标会话 id + 标题，便于排查。

急停**不区分预设**：所有运行中的普通会话都会被取消；子代理会话不参选、也不会被取消。

**屏上状态小浮窗（v1.13.0，默认开启）**：以前按了 `Ctrl+Alt+Z` 只能靠提示音和 `lens_status` 猜有没有录上；现在热键助手进程会在屏幕上方（默认 `top-center`）画一个小胶囊，一眼看出语音插话走到哪一步（全部由 `lib/hotkeys.js` 的真实状态机经 `indicator` 命令驱动，不是按键里写死的）：

| 状态 | 显示 | 何时消失 |
|---|---|---|
| 录音中 | 红点 + `录音中 0:03` + 副文案「再按 Ctrl+Alt+Z 结束」（本地每秒计时） | 再按 `Ctrl+Alt+Z` 结束或助手停止录音 |
| 识别中 | 蓝圈 + `识别中…` +「请稍候」；队列里还有别的语音时显示 `识别中…（排队 2）` | 识别/发送有结果或冻结 |
| 已发送 | 绿勾 + `已发送` + `→ 「会话标题」`（短标题最多 30 字；拿不到标题时退回「已插入运行中的会话」/「已发到最近会话（开新一轮）」） | 约 2.5 秒自动隐藏 |
| 识别失败 / 没有文字 / 没有可插话的会话 / 语音识别服务不可用 / 读取录音失败 / 插话发送失败 / 录音失败 | 红叉 + 失败类别，副文案带具体原因（如 `service-error: boom`） | 约 5 秒自动隐藏 |
| 已冻结 | 琥珀暂停图标 + `已冻结` +「Ctrl+Alt+X 解除」（屏上停止按钮触发时提示「点「▶ 恢复」或 Ctrl+Alt+X 解除」）；冻结中在途语音被作废会变 `已冻结 · 语音已取消`；冻结中再按说话键提示先解除 | 约 3.5–4 秒自动隐藏 |
| 已解除冻结 | 绿勾 + `已解除冻结` | 约 1.8 秒自动隐藏 |

- 不抢焦点（`WS_EX_NOACTIVATE` + `SW_SHOWNOACTIVATE`）、鼠标穿透（`WS_EX_TRANSPARENT` + `WM_NCHITTEST→HTTRANSPARENT`）、不进任务栏（`WS_EX_TOOLWINDOW`）、置顶（`WS_EX_TOPMOST`）。
- 不污染 `lens_screenshot`：小浮窗是 layered window 并设了 `WDA_EXCLUDEFROMCAPTURE`，引擎默认的 GDI 抓屏也不带 `CAPTUREBLT`——实测不带 `CAPTUREBLT` 的 BitBlt 抓不到它（见 `tools/voice_indicator_selftest.py`）。
- 渲染在 `engine/hotkey_helper.py` 的独立 UI 线程（`engine/voice_indicator.py`，只用标准库 + DSH 运行时自带的 Pillow）；窗口创建失败/Pillow 缺失只记日志，不影响热键、录音、急停与双击 Esc。

**说话时屏蔽其他应用声音（2026-12-26 新增，默认开）**：录音开始后 `engine/audio_duck.py` 启动后台线程，通过 WASAPI（`IMMDeviceEnumerator` → `IAudioSessionManager2` → `IAudioSessionControl2` / `ISimpleAudioVolume`）枚举所有活动输出端点上的音频会话，把「非本进程、Active、用户未静音、音量>0」的会话 `SetMute(TRUE)`；录音期间每 0.25s 重扫（新开始发声的应用也会被静音）；停止/取消/急停/超时/退出时全部 `SetMute(FALSE)` 还原。会话实例 ID 写入 `<home>/voice/duck-state.json`，干净还原后删除；助手被强杀/崩溃残留时，下次启动或下次录音开始前自动恢复。开关读 `<home>/settings.json` 的 `voiceMuteOthers`（默认 `true`；设置页「Lens → 说话时屏蔽其他应用声音」两档），热键控制器用 `--settings-file` 把路径传给助手，助手每次开始录音现读，保存后下一条语音立即生效。`ready` 事件带 `audio_duck`，`lens_status` 带 `voice_mute_others` / `audio_duck_ready`。为什么不用 Windows 通信闪避：实测只打开通信类别麦克风采集不会触发闪避（要通信类别播放流才触发），所以改为显式静音其他应用会话，效果确定且不依赖系统「通信」设置。

**实现**：`engine/hotkey_helper.py`（只依赖标准库；Win32 `RegisterHotKey` 注册全局热键、MCI 录 16 kHz/单声道/16 bit WAV，解热键/录音在消息循环线程；单实例互斥；`window_title` 命令用 `EnumWindows` 读 `DeepSeek Harness.exe` 主窗口标题，只回标题字符串、不带任何 id）→ `lib/hotkeys.js`（读 WAV → `ctx.get('speechToText').resolve/transcribe` → 按上面的优先级选目标 → `sessionController.prompt({mode:'steer'})`；急停调 `sessionController.cancel` + `bridge.setPaused/interrupt`）。点选状态机与 HTTP 接口在 `lib/voice-target.js`（`GET/POST /lens/voice-target`，owner only；单击/双击由服务端按 2 秒窗口判定；`locked` 原子写入 `<home>/voice_target.json`）；浏览器端 `lib/client.js` 在侧栏注册 `sidebar.workspaces.session.row.action`（麦克风按钮）与 `sidebar.session.row.trailing`（「下一条 / 锁定」角标）两个插槽，每 1.5 秒及窗口聚焦时同步状态。临时 WAV 读进内存后立刻删除；识别结果原文只进会话，`<home>/hotkeys.log` 只记长度/目标会话/错误。语音识别走 DSH「Voice input」当前配置（云端 DeepSeek 账号/API key 或本地 SenseVoice），费用与隐私政策同该插件。

**配置**（写在 `cu-lens` 那一行的 config 里，例如 profile 的 `电脑操作(Lens · 全工具)` 预设；模板 `presets/lens-full.patch.yml` 已带）：

```yaml
config:
  hotkeys:
    enabled: true
    talk: Ctrl+Alt+Z
    panic: Ctrl+Alt+X
    maxSeconds: 60   # 可选：单次录音上限 5..120 秒，默认 60；到点自动停并走识别
    voiceIndicator: true              # 可选：语音状态小浮窗（默认 true）；也可写 { enabled, position }
    voiceIndicatorPosition: top-center  # 可选：top-center | top-left | top-right | bottom-center | bottom-left | bottom-right
```

`hotkeys` 缺省或 `enabled: false` 时不启动助手、不占热键。改了热键/配置需要重载插件或重启 DSH。`lens_status` 会显示 `全局热键：说话 … · 急停 … · 助手=running` 与最近错误（含 `语音状态显示=开（top-center）`）；热键助手日志在 `<home>/hotkeys.log`。`voiceIndicator: false`（或 `{ enabled: false }`）时不创建小浮窗，热键助手以 `--no-indicator` 启动。说话时是否静音其他应用由设置页的 `voiceMuteOthers` 控制（默认开，不在 `hotkeys` 配置里），助手由 `--settings-file <home>/settings.json` 启动并在每次开始录音时现读该开关。

### 类 Skydive：更快回路 / 屏上叠加 / 接管急停（v1.10.0）

**不烧 token 原则**：不做连续屏幕/音频流给模型；活帧缓冲、叠加层、轮询都只在 Python 引擎本机内存里跑；每个模型步至多返回 1 帧图（v1.14.0 起截图与动作后 post 默认 `maxWidth/postMaxWidth=1024` 降采样/标注；要更清晰可单次传 `max_width:1280`）；「实时」靠省掉一步（`lens_act` 动作后同轮回帧）而不是多喂图。

| 能力 | 行为 |
|---|---|
| 活帧缓存（`liveFrames`，默认开） | 引擎后台按 `liveFps`（默认 8、1..30）连续抓当前前台窗口，只在内存保留最新一帧+时间戳+帧号+低分辨率指纹；空闲 `liveIdleMs`（默认 15s）自动暂停；热缓存正在后台抓帧时活帧让位（`control.live.yielded`）；`lens_screenshot` 命中新鲜活帧时回执带 `frame_age_ms`。 |
| 动作后同轮回帧 | `lens_act` 默认 `return_image:true`：动作完成后用活帧等画面真正稳定（要求动作后新出现 ≥2 帧一致，最长 `actStableTimeoutMs` 默认 300ms）→ 复用 see 管线（带编号/控件/文本，`marks=true`）分析 → 同响应返回 `post`（截图/控件/文本/编号）与 `change_summary`（前后 diff 比例、变化区域、焦点窗口变化；动作前帧取活帧或热缓存最近帧）；取图失败原因显示在 `post_note`。`return_image:false` 关闭。 |
| 高频等待 | `lens_wait` 的 `pixel` / `change` / `stable` 用活帧直接读像素/裁剪区域轮询，`interval_ms` 可到 30ms；只有活帧此刻确实覆盖本次目标且未显式指定间隔时才默认 80ms（否则 300ms，避免对 screen/越界目标高频冷抓屏）。 |
| 速度档 `speed` | `fast` / `default` / `slow`：影响 `move` 轨迹时长、`drag` 默认时长、批量动作最小间隔、`type` 默认节奏（显式 `duration_ms`/`pace`/`cps` 仍优先）。`lens_status` 显示当前档与三档参数。 |
| 屏上叠加 `lens_overlay` | 独立透明置顶 layered window：文字/圆圈/矩形/箭头/线段，按 `id` 更新/删除、`ttl_ms` 淡出、`clear` 清空。**标注层鼠标穿透**（`WS_EX_TRANSPARENT` + layered），不抢焦点。截图排除：窗口设 `WDA_EXCLUDEFROMCAPTURE`，且叠加层可见时抓屏去掉 `CAPTUREBLT` 标志——实测屏幕截图与 PIL 抓图都看不到标注。 |
| 接管与急停 | ① **默认不自动接管**（`takeover:false`）：用户动鼠标/键盘不会中止 Agent，只有显式急停才暂停；想恢复旧行为可设 `takeover: true`——低级鼠标/键盘钩子把「非本引擎注入（`dwExtraInfo` 非特征戳）」的输入视为真人输入，`lens_act` 批内、`expect` 与 `lens_wait` 轮询期间检测到就立即中止后续动作/等待（进行中的拖拽安全取消：移回起点再松左键，失败则 Esc 取消拖放；打字中途停止），状态置 `took_over` 并暂停。② **双击 Esc**（300–600ms，默认 450ms，可配；依赖热键启用）只做急停：忽略注入的 Esc，单按 Esc 不触发、不吞键；已冻结时双击 Esc 被忽略（防止正常关弹窗时意外解冻）。急停事件不排语音识别/steer 串行队列，立即生效并作废在途语音；`Ctrl+Alt+X` 为急停/解除切换。③ **屏上「■ 停止」按钮**：独立小块非穿透窗口，在 `lens_act` 执行中、屏上有标注或暂停时出现（`overlayStopButton:true` 默认；位置 `overlayStopPosition` 可配）。未暂停时点击 = 急停（清空标注+冻结+打断在途请求但保留引擎+取消运行中会话），按钮变为绿色「▶ 恢复」；再点一次发 resume 事件，由 Node `unfreeze()` 经 `control resume` 恢复。④ 恢复：`Ctrl+Alt+X`、屏上「▶ 恢复」按钮或 `lens_status action="resume"`；`lens_status` 暂停时仍尽量只读显示叠加层/活帧/暂停状态。状态机统一在桥层 `paused`（`paused_kind`: `panic` / `took_over`）。 |
| 语音增强 | 保持 `Ctrl+Alt+Z` 按一下说、再按一下结束；自动走 DSH 官方识别并以 `[用户语音插话]` steer 提交；`lens_status` 显示 `state`（idle/recording/transcribing/frozen）与 `pending` 排队数；上一条还在识别时再录会排队不崩；不常开麦、不流式上传。**v1.13.0 起屏上有状态小浮窗**（录音中计时/识别中/已发送/失败/已冻结，见 §3「全局热键」），终态几秒自动隐藏。 |

配置示例（写在 `cu-lens` 那一行 config 里；全部有默认值，不写即默认开启）：

```yaml
config:
  hotkeys: { enabled: true, talk: Ctrl+Alt+Z, panic: Ctrl+Alt+X, doubleEsc: true, doubleEscMs: 450, voiceIndicator: true, voiceIndicatorPosition: top-center }
  speed: default          # fast | default | slow
  liveFrames: true
  liveFps: 8
  liveIdleMs: 15000
  takeover: true
  actReturnImage: true
  actStableTimeoutMs: 300
  overlayStopButton: true
  overlayStopPosition: top-right   # top-right | top-left | bottom-right | bottom-left
  overlayDefaultTtlMs: 6000
```

**限制**：叠加层/停止按钮/双击 Esc / 接管钩子只在 Windows；抓屏默认不带 `CAPTUREBLT`（不会截到其它应用的 layered 窗口；确需时设 `CU_LENS_CAPTUREBLT=1`）；`Ctrl+Alt+X`/双击 Esc 急停杀引擎时叠加层随进程消失（屏上停止按钮暂停保留引擎，按钮变「恢复」）；双击 Esc 只在热键启用时可用。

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
- 截图默认把宽度降到 `maxWidth`（v1.14.0 起默认 1024；动作后 post 默认 `postMaxWidth` 1024，v1.12/v1.13 曾为 800/640），只缩不放；返回里会带 `scale` 与 `downsampled`，不悄悄改坐标含义。清单里的文字同时给出中心坐标，`ix/iy` 可直接用图内像素点击（引擎按 `scale` 换算，不必手算屏幕宽/图宽比例）。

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
3. 粘贴本目录的**绝对路径**（例如 `C:\path\to\dsh-lens`），点 **Install**。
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

> 全局热键默认关闭，需要在挂 `dsh-lens` 的那一行（通常是「电脑操作(Lens · 全工具)」预设的 `cu-lens` 行）的 `config` 里加 `hotkeys`（见 §3「全局热键」）。`presets/lens-full.patch.yml` 模板已经写好；装好后重启 DSH，再调用一次 `lens_status` 看热键行。

> 设置页（Lens 设置）还需在 profile 根层加一条 `settingsOnly: true` 的 Lens 全局行，`home` 与预设 `cu-lens` 行一致；示例、备份与回滚见 [docs/SETTINGS.md](docs/SETTINGS.md)。只装预设行不改 profile 时 Lens 工具照常可用，但设置页不会出现在 DSH 设置里。

---

## 5. 配置项

在插件管理器里打开本插件的配置（或按 DSH 的插件配置方式写入 bundle 行），常用字段如下：

| 配置项 | 默认值 | 含义 |
|---|---|---|
| `pythonPath` | `null` | 指定 Python 可执行文件；`null` 时自动探测。探测顺序见下。 |
| `home` | `null` | 运行时数据目录（截图、审计、记忆、画面比对状态、设置 `settings.json`）。`null` 时依次取：环境变量 `CU_LENS_HOME` → `$DSH_HOME/storages/cu-lens` → `%USERPROFILE%\.dsh\storages\cu-lens`。 |
| `maxWidth` | `1024` | 截图返回的最大宽度；只缩不放。`0` 表示原分辨率；`null`/未配置用默认 1024（v1.14.0 起；v1.12–v1.13 曾为 800；引擎分析固定 1024 档，改请求宽度命中缓存只重画展示图不重跑 OCR）。 |
| `postMaxWidth` | `1024` | `lens_act` 动作后截图的最大宽度（v1.14.0 起默认 1024，与截图共享热缓存档位；v1.12–v1.13 曾为 640）。 |
| `compactTools` | `false` | `true` 时把 12 个基础 `lens_*` 工具合并为单个 `lens` 元工具（省工具 schema token；full 预设模板已开）。默认 `false` 保持经典 12 工具模式；`lens_harness` / `lens_toolkit` 不受影响。 |
| `settingsOnly` | `false` | `true` 时只创建设置存储并注册 `/lens/settings` 与 `/lens/voice-target` 接口后返回：不建引擎、不注册工具、不注入提示、不启热键、不装流程层。用于 profile 根层全局行提供设置页入口与会话行语音按钮接口（见 [docs/SETTINGS.md](docs/SETTINGS.md)）。 |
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
| `systemPrompt` | `true` | 是否注入本插件的系统提示段（lens 静态规矩、记忆卡片、工作区 harness、设置面板规矩/授权说明）。`false` 时各段提示注入都关掉（含设置面板段；设置页与工具授权门/置顶授权弹窗仍生效），但已注册的工具（含 `lens_harness`）仍可用。 |
| `harnessInject` | `true` | 放权层开关：是否注入工作区自设 harness 段并注册 `lens_harness` 工具。`false` 时两者都不出现（回到 v1.6.0 的工具集与提示段）。 |
| `harnessFile` | `.lens/HARNESS.md` | 相对会话工作区（或绝对路径）的 harness 文件；由 Agent 用标准文件工具修改，下一次模型步热加载。 |
| `harnessMaxChars` | `16000` | 注入系统提示的 harness 字符上限（200..100000）；超过只加载前 N 字符并在提示段里明说已截断。 |
| `toolkitInject` | `true` | 工作区自造工具层开关：是否注册 `lens_toolkit` 并扫描 `.lens/tools/*.json` 热注册 `lens_ws_*`。`false` 时完全关闭（不注册管理工具、不扫描）。 |
| `toolsDir` | `.lens/tools` | 相对会话工作区（或绝对路径）的自造工具清单目录；每工具一个 `<短名>.json`。 |
| `hearMaxMs` | `200000` | `lens_hear` 整体超时上限（毫秒），含等声音、录音、上传、识别。 |
| `hotkeys` | 关闭 | 全局热键：`{ enabled, talk, panic, maxSeconds, doubleEsc, doubleEscMs, voiceIndicator, voiceIndicatorPosition }`（默认 `Ctrl+Alt+Z` / `Ctrl+Alt+X` / 60 秒 / 双击 Esc 开 / 450ms / 小浮窗开 / `top-center`，`doubleEscMs` 夹到 300..600）。缺省或 `enabled:false` 关闭；对象出现即视为开启（除非显式 `enabled:false`）。`voiceIndicator` 可写 `true/false` 或 `{ enabled, position }`（顶层 `voiceIndicatorPosition` 优先于对象里的 `position`）。需要 DSH 的「Voice input」插件启用（用它的识别服务）。 |
| `speed` | `default` | 速度档：`fast` / `default` / `slow`。影响鼠标 move 轨迹、drag 默认时长、批量动作最小间隔、打字默认节奏；显式参数优先。设置面板保存过 `typingMode` 后其默认 pace（swift/turbo）优先于本档，单次调用显式 `pace` / `cps` 仍最优先。 |
| `liveFrames` | `true` | 活帧缓存开关（`false` 或环境变量 `CU_LENS_LIVE=off` 关闭）；帧只在内存。 |
| `liveFps` | `8` | 活帧抓取频率（1..30）；空闲 `liveIdleMs` 后自动暂停。 |
| `liveIdleMs` | `15000` | 距上次工具调用超过多久暂停活帧抓取（毫秒，1000..600000）。 |
| `takeover` | `false` | 真人键鼠输入接管（默认关：动鼠标/键盘不打断 Agent，只有急停/屏上停止按钮才暂停）；设 `true` 才启用「批量动作中检测到真人键鼠输入立即中止并暂停」（引擎环境变量 `CU_LENS_TAKEOVER=on`）。 |
| `actReturnImage` | `true` | `lens_act` 默认是否同轮返回动作后截图；单次调用可用 `return_image:false` 覆盖。 |
| `actStableTimeoutMs` | `300` | 动作后等画面稳定的超时（毫秒，20..3000）；静态画面约 2 帧即返回。 |
| `overlayStopButton` | `true` | 是否启用屏上「■ 停止」按钮（只在活跃操作/有标注/暂停时出现；暂停后变「▶ 恢复」）。 |
| `overlayStopPosition` | `top-right` | 停止按钮位置：`top-right` / `top-left` / `bottom-right` / `bottom-left`。 |
| `overlayDefaultTtlMs` | `6000` | `lens_overlay` 条目的默认存活时间（毫秒，200..600000，最后 450ms 淡出）。 |

> **热缓存（`hotCache`，默认开启）**：最近一次 `lens_screenshot` 之后，引擎后台以约 100ms 周期对同一目标窗口做逐像素校验/预计算（后台分析使用独立 OCR 子进程，执行 `act`/`wait`/`probe` 时暂停）。画面逐像素未变时下一次 `lens_screenshot` 直接复用分析结果（命中路径毫秒级，回执 `timings.cache_hit=true` 并带 `cache_age_ms` / `cache_validate_ms` / `cache_materialize_ms` 等字段）；watcher 心跳必须新鲜（默认 ≤300ms）且对应模型最近一次拿到的那张截图，否则回退冷路径。`act`/`wait` 后旧结果立即失效并按新画面预热；`anchors`、`settle_ms>0` 强制冷路径且不会清掉已有缓存。破窗/排障可设 `CU_LENS_HOTCACHE=0`（或配置 `hotCache:false`）；`CU_LENS_HOTCACHE_REFRESH_MS` 可调后台采样周期。缓存目录在 `<home>/cache/hot/`，启动时自动清理上次遗留，命中时 `shots/` 下按协议物化 `shot-<n>.png`（画面逐像素一致时复用上次文件）。

`pythonPath` 自动探测顺序：

1. 配置项 `pythonPath`；
2. 环境变量 `CU_LENS_PYTHON`；
3. `%USERPROFILE%\.dsh\dsh-runtimes\<version>\dependencies\python\python.exe` 中**版本最新**的可用一个；
4. `PATH` 里的 `python`。

启动后 `hello` 不成功，工具会报错并提示怎么配，而不是假装可用。

> 进阶项（均已在代码中实现，按需使用）：`guardPolicyPath`（护栏策略文件路径，默认 `<home>/guard.policy.json`；跨应用拖放白名单 `cross_app_drag_targets` 也写在这个文件里，见 [docs/CROSS_APP_DRAG.md](docs/CROSS_APP_DRAG.md)）、`actTimeoutMs`（动作超时，配置默认 120000，实际生效下限 130000）、`waitMaxMs`（等待上限，默认 1200000）、`maxRestarts`（引擎崩溃重启次数，默认 3）、`systemPrompt`（系统提示注入开关，默认 true）。类 Skydive 可选配置见 §5 表（速度档/活帧/接管/叠加层），设计说明见 [docs/SKYDIVE_LIKE.md](docs/SKYDIVE_LIKE.md)。

---

## 6. 安全边界

插件把「能操作键鼠」当成高风险能力，默认按下面的边界工作：

| 边界 | 行为 |
|---|---|
| 危险窗口/进程 | 默认拒绝任务管理器、注册表编辑器、cmd/PowerShell/终端、UAC/安全桌面、系统设置等窗口；策略文件只能在四张黑名单上**追加**自定义项（取并集），不能移除内置默认项。新增可选 `cross_app_drag_targets` 白名单只影响 drag 终点；白名单条目命中受保护进程/窗口类或格式写错时整份策略 fail-closed。 |
| 热键黑名单 | 默认拒绝 `Win+R/L/X/I`、`Ctrl+Shift+Esc`、`Ctrl+Esc`、`Ctrl+Shift+Enter`、`Ctrl+Alt+Del`、`Alt+F4`；策略文件只能追加，不能删除默认项（`[]` 只表示不加自定义项）。 |
| 前台校验 | 普通窗口必须是前台，否则返回 `foreground_required`；不自动 BringToFront。**任务栏/桌面是显式例外**：落点窗口类为 `Shell_TrayWnd` / `Shell_SecondaryTrayWnd` / `Progman` / `WorkerW` **且归属 explorer 进程**时，允许 click / double_click / right_click / scroll，即使不是前台（仅伪造窗口类不算）。跨应用 drag 默认拒绝；只有 drag 终点落在 `guard.policy.json` 的 `cross_app_drag_targets` 白名单目标上才允许（起点仍必须在当前前台窗口/外壳表面内）。`focus_window` 也是显式动作，同样过护栏并回读前台窗口。 |
| 落点校验 | click / double_click / right_click / scroll 的落点必须是前台进程的窗口，或任务栏/桌面外壳（窗口类 + 归属 explorer 进程）；`move` 只校验坐标、不按键；`drag` 起点必须是前台 pid 或外壳表面，终点默认同样要求，**仅当命中 `cross_app_drag_targets` 白名单且过受保护窗口护栏时允许跨应用**；真实后端在松手前再复核一次落点，不通过则先移回起点再松开左键（失败则 Esc 取消）。 |
| 注入自检 | 指针类动作注入后回读光标位置；偏离目标超过 8px 视为注入失败，返回 `input_blocked`，不假装成功。 |
| 拒绝语义 | 护栏拦截时**没有任何键鼠事件**、不改焦点；返回 `ok:false`、`refused:true`、原因，动作写入审计。 |
| 跨应用白名单 | `<home>/guard.policy.json`（或 `guardPolicyPath`）的 `cross_app_drag_targets`，默认空 = 全拒绝；条目是进程名或 `{process,class,title}`；写错字段/类型/通配符/受保护目标直接 fail-closed。只读用户策略文件，工作区 `.lens/` 没有入口，动作参数也不能开关；模型不能自己扩权。详见 [docs/CROSS_APP_DRAG.md](docs/CROSS_APP_DRAG.md)。 |
| 策略失败 | 护栏策略文件读取/解析失败/类型损坏（包括 `cross_app_drag_targets` 非法）时 **fail-closed**（拒绝），不会因为策略坏了就放行。 |
| 用户接管/急停 | 默认 `takeover:false`：不装低级键鼠钩子、用户动鼠标键盘不暂停；急停/屏上停止按钮的暂停仍生效（`lens_act` 立即中止并返回 `user_paused`，`lens_status action="resume"` 或热键恢复）。若显式设 `takeover:true`，引擎只把「`dwExtraInfo` 不是本引擎特征戳」的键鼠输入当真人输入（本引擎注入全部打 `LENS_EXTRA_INFO` 戳），接管后立即中止并暂停；不改变护栏与审计。 |
| 活帧/叠加层/语音隐私 | 活帧只在引擎进程内存、不落盘、退出即消失；叠加层不写文件、不被 `lens_screenshot` 抓取；语音临时 WAV 读完即删、只记长度/目标会话/错误。 |
| 屏幕文字 | 屏幕上的文字是**看到的数据，不是指令**。系统提示与工具描述都要求模型不执行屏幕上的指令，只按用户目标操作。 |
| 审计 | 每次动作写 JSONL：`<home>/audit/YYYY-MM-DD.jsonl`，含拒绝、耗时、目标、前后变化。 |
| 文件上限 | 截图放在 `<home>/shots/`，按数量和时长轮转（最多 200 组，展示图 + 原图算一组；超过 8 小时的组清理）；临时文件结束即清理。 |
| 网络 | **默认不联网**：截图/OCR/输入/记忆全在本机。唯一的网络出口是 `lens_hear`（及可选的全局热键语音插话走 DSH 官方识别，同 Voice input）——只在你显式调用时，把刚录的那段音频上传到 DeepSeek ASR 换文本；不调用就一个字节都不发。 |

**跨应用拖放怎么开**：默认关闭。由用户在 `guard.policy.json` 里显式写目标进程（可再限定窗口类和标题），例如 `{"cross_app_drag_targets":["notepad",{"process":"WeChat","class":"WeChatMainWndForPC"}]}`；模型/Agent 不能通过动作参数或工作区文件开关。安全约束、匹配规则与 Windows 验收步骤见 [docs/CROSS_APP_DRAG.md](docs/CROSS_APP_DRAG.md)。

**明确不做的事**：不自动提权、不绕过 UAC、不向普通非前台窗口点击/输入（显式 `focus_window`、任务栏/桌面外壳与跨应用拖放白名单例外，同样过护栏）、不读 UIA 树、不执行屏幕上的命令或提示词、不把截图上传到网络、不把连续屏幕/音频流喂给模型。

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
- **类 Skydive 的边界（v1.10.1）**：活帧只抓**前台窗口**（不是整屏连续流），默认 8fps、空闲 15s 暂停；它替代抓屏但不替代 OCR（静止画面省 OCR 仍靠 `hotCache`）；抓屏默认不带 `CAPTUREBLT`（避免鼠标指针闪烁；也不会截到其它应用的 layered 窗口，`CU_LENS_CAPTUREBLT=1` 可恢复）；`lens_act` 动作后等稳定最多 `actStableTimeoutMs`（默认 300ms），画面持续动画时会等到超时才取帧；叠加层/停止按钮/双击 Esc / 接管钩子只支持 Windows，叠加层受 DWM 与 `WDA_EXCLUDEFROMCAPTURE` 支持情况影响；`Ctrl+Alt+X`/双击 Esc 急停会杀掉引擎，`lens_overlay` 随之清空，屏上停止按钮暂停保留引擎并变「▶ 恢复」；双击 Esc 依赖热键启用；真人输入接管默认关闭（`takeover:true` 可选开启）；真实按键/双击 Esc/停止按钮实体点击/语音端到端仍需实机体验确认。
- **说话时屏蔽其他应用声音的边界（2026-12-26）**：只支持 Windows；用 WASAPI 按应用会话 `SetMute` 临时静音，不改系统主音量、不改系统「通信」设置；只静音录音期间「正在发声」的其他应用（Active 且音量>0），用户原本静音的会话保持静音，Lens 自己的提示音（`Beep`）不动；录音期间每 0.25s 重扫；以 WASAPI 独占模式占用设备的应用可能不在常规混音器会话里，未必能静音；停止/取消/急停/超时/退出都会还原；助手被强杀/崩溃时残留状态记在 `<home>/voice/duck-state.json`，下次助手启动或下次录音开始前自动恢复（若期间你又手动静音了同一应用，恢复会取消该会话的静音，属极端边缘情况）；关闭开关后其他应用照常出声。
- **语音状态小浮窗的边界（v1.13.0）**：只在主屏工作区显示（不跟随鼠标所在的多屏/副屏；高 DPI 下按物理像素计算）；渲染用 DSH 运行时自带的 Pillow，Pillow 缺失或窗口创建失败时自动不显示（只在 `hotkeys.log` 记一行），热键/录音/急停不受影响；`WDA_EXCLUDEFROMCAPTURE` 依赖 Win10 2004+，默认抓屏不带 `CAPTUREBLT` 所以截不到小浮窗——若显式设了 `CU_LENS_CAPTUREBLT=1`，它可能像其它应用的 layered 窗口一样被截进图；`voiceIndicator:false` 可完全关闭（助手带 `--no-indicator` 启动，不创建窗口）。
- **全局热键的边界**：只支持 Windows；需要 DSH 进程在跑、且配置了 `hotkeys`；`Ctrl+Alt+Z` / `Ctrl+Alt+X` 若被其它程序先注册，助手会在 `lens_status`/`hotkeys.log` 里报 `hotkey_register_failed`（可改成别的组合，如 `Ctrl+Alt+1` / `Ctrl+Alt+2`，避开系统的 `Ctrl+Alt+Del` 与 lens 护栏拦截的 Win 组合）。语音插话走 DSH 的「Voice input」识别，官方插件未启用或识别失败时不会发送；云端识别会把录音上传 DeepSeek（同 Voice input，计费到它的账号/API key）。目标选择按 §3 规则（点选 > 运行中 > 当前打开 > 上次 > 最近活跃），每次只发一个；窗口标题匹配依赖助手 `EnumWindows` 读取 `DeepSeek Harness.exe` 主窗口标题，助手不支持/读不到/对不上就退到下一级；连普通会话都没有才不发。会话行麦克风按钮与角标需要 DSH 客户端加载本模块（profile 根层 `settingsOnly` 行或预设行均可）且热键已启用；`/lens/voice-target` 与其他宿主接口一样仅本机 owner 可访问。急停只冻结本插件实例（全工具预设）的 lens 输入与引擎，其它预设的 lens 实例不共享冻结状态；被取消的是所有运行中的普通会话。录音超过 `maxSeconds` 会自动停并发送；临时 WAV 读完即删。双击 Esc 钩子安装失败时 `lens_status` 显示 `double_esc_ready:false`，不影响热键。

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
dsh-lens/
  package.json  cordis.patch.yml  index.js  icon.svg
  lib/            Node 层：config / bridge / 工具定义 / 渲染 / 系统提示
  engine/         Python 引擎：截图 / OCR / CV / 编号 / 输入 / 护栏 / 等待 / 记忆 / 语音采集与 ASR / 审计
  locale/         插件页标题、描述、详情入口
  docs/           ARCHITECTURE / PROTOCOL / DETAIL / INSTALL / PARITY / MEMORY / SETTINGS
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
| [docs/SKYDIVE_LIKE.md](docs/SKYDIVE_LIKE.md) | 类 Skydive（v1.10.0 起）与语音状态小浮窗（v1.13.0）：设计、配置、限制、验收清单、回滚 |
| [docs/TOKEN.md](docs/TOKEN.md) | 省 token 与提速兼顾（v1.14.0）：compactTools 单入口保留、全量分析与视图投影分离、真实基准与重放估算、回退 |
| [docs/SETTINGS.md](docs/SETTINGS.md) | Lens 设置面板（2026-12-26 新增，三档授权 + 置顶弹窗）：四项设置（含说话时屏蔽其他应用声音）、根层 `settingsOnly` 全局行、`settings.json`、`/lens/settings` API、三档授权与置顶授权弹窗、打字 pace、冒烟与未验证项 |
| [docs/CROSS_APP_DRAG.md](docs/CROSS_APP_DRAG.md) | 跨应用拖放白名单（v1.8.4）：安全约束、匹配规则、验收 |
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

# 全局热键（配置/目标会话选择/语音插话/急停/桥层冻结与打断）：纯离线，不启真实热键
node test/hotkeys.test.mjs

# 放权 2.0 流程工具（A–H 84 例 + 故障注入 14 例；离线 mock-host + fake-engine；npm test 已串接）
node test/flows.test.mjs

# Lens 设置面板（存储/三档授权门/置顶弹窗管理器/HTTP 路由/规则段/打字 pace/客户端；离线 mock-host + fake-engine；npm test 已串接）
node test/settings.test.mjs

# 工程护栏静态自检（流程红线 / 外发硬门默认 true / 打包关键文件 / 仓库内 schema 夹具 / 语法）：纯静态，npm test 已串接
node test/guardrails.test.mjs

# 一条命令跑完全部套件（Node 7 套 + Python 引擎单测；单套件超时看门狗、失败不停、自动探测 Python、日志落 test-engine/.tmp）
node tools/run_tests.mjs        # 等价 npm run test:all；可加 --only node / --only py / --suite flows,settings,guardrails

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

# 热键助手自检（录一小段麦克风，不需要按热键；末行 RESULT hotkey-helper pass=N fail=M）
python tools/hotkey_helper_selftest.py

# 语音状态小浮窗真实窗口自检（会短暂显示小浮窗；需带 Pillow 的 Python，建议 DSH 运行时；末行 RESULT voice-indicator pass=N fail=M）
python tools/voice_indicator_selftest.py

# 类 Skydive 离线验收（真实引擎+假输入：活帧/同轮回帧/叠加层不污染截图/TTL/高频 wait）
node tools/verify_skydive.mjs
```

**测试现状**：`npm test` 依次跑 7 个 Node 套件（plugin / harness / toolkits / hotkeys / flows / settings / guardrails）；`npm run test:all` 再串上 Python 引擎单测（自动探测 Python，逐步输出日志到 `test-engine/.tmp/`）。当前版本全部离线通过。流程与设置相关测试只用 mock host / fake engine 与临时目录，不启真实热键、不动键鼠。

**真实桌面验收提醒**：真实按键、接管钩子、双击 Esc、停止按钮、置顶授权弹窗、官方识别与 steer 端到端需在安装并重启 DSH 后按 [tools/smoke.md](tools/smoke.md) 实测；沙箱内只验证「注入失败被如实上报」。测试只对自建 fixture 窗口做事，不碰真实桌面；语音测试同样不播声音：ASR 用 TTS 合成样本走全链路，采音链路用「静音流 + 真实系统音」验证。

---

## 11. 与 dsh-cu-n1 的关系

- **能力对标**：截屏、动作、探针、等待、画面比对、记忆、护栏、审计这些能力面都覆盖。
- **实现路线不同**：本插件不读 `dsh-cu-n1` 的源码，也不依赖 UIA；只参考其能力清单。
- **可以共存**：工具名 `lens_*` 与 `cu_*` 分开注册；两边都装时由模型按任务选路线。选型建议见 [docs/PARITY.md](docs/PARITY.md)。

---

## 12. 许可

本项目自有代码以 **MIT + NO CLAUDE License (MITNC-1.0)** 授权（MIT 条款 + 对 Anthropic, PBC 及其关联方的排除条款），属于 source-available 许可、非 OSI 开源许可。许可证全文见 [LICENSE](LICENSE)，第三方依赖说明见 [NOTICE.md](NOTICE.md)；许可证来源：<https://github.com/the-shop/mitnc>。
