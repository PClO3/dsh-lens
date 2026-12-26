# 类 Skydive 设计说明（v1.13.0）

本文件说明 dsh-lens v1.13.0 在「像 OpenAI Skydive 那样快、可随时接管」上的实现取舍、配置、限制与验收清单。v1.13.0 新增**语音输入状态小浮窗**（§2 表末、§3、§4、§6）。

## 1. 目标与硬约束

用户想要 Skydive 式的体验：看屏—操作回路更快、屏上能看到 Agent 的标注、用户随时能抢回控制权/急停、鼠标速度可调、语音可以热键插话。但 DSH 的模型只能通过工具调用收图，模型接口也做不到连续视频/音频流。

**因此所有「实时」都在本机 Python 引擎里跑，模型侧不烧 token：**

- 不做连续画面/音频流给模型；
- 每个模型步至多返回 1 帧图（v1.14.0 起截图与动作后 post 默认 `maxWidth/postMaxWidth=1024` 降采样/编号，共享统一热缓存分析档；v1.12–v1.13 曾为 800/640；要更清晰可传 max_width=1280，命中缓存只重画展示图）；
- 「省一步」比「多喂图」重要：`lens_act` 默认动作后同轮返回截图与变化摘要，模型不用再调一次 `lens_screenshot`；
- 活帧只存在引擎内存，不落盘、不常驻历史帧；
- 语音保持 `Ctrl+Alt+Z` 按一下说、再按一下结束（不开常驻麦、不流式上传）；
- 语音插话的屏上状态提示（v1.13.0）同样在本机 `hotkey_helper.py` 的独立 UI 线程里画，不经过模型、不烧 token；
- 零第三方依赖（只用 DSH 自带 Python 的 numpy / Pillow + Windows API）。

## 2. 实现概览

| 需求 | 模块 | 说明 |
|---|---|---|
| 活帧缓存 | `engine/liveframe.py` | 后台线程抓当前**前台窗口**（默认 8fps，1..30 可配），只留最新一帧 + 时间戳 + 帧号 + 32×18 灰度指纹 + 连续稳定帧数。空闲 `liveIdleMs`（默认 15s）暂停；热缓存（`hotcache`）正在抓帧且主线程空闲时让位不抓（`control.live.yielded`）；`lens_screenshot` 默认前台参数命中新鲜活帧时直接分析并回 `frame_age_ms`。 |
| 动作后同轮回帧 | `engine/actions.py` + `engine/server.py` | `lens_act` 动作完成或 expect 后可 `return_image`（默认 true）：用活帧等画面真正连续稳定（要求动作开始后新出现 ≥2 帧一致，不沿用动作前旧稳定计数；动态画面最多 `actStableTimeoutMs` 默认 300ms）→ 复用 `op_see` 管线（同一 `marks=True` 编号/控件/文本策略）分析与落盘 → 顶层返回 `post`（截图/控件/文本/标记，Node 保存为附件）与 `change_summary`（前后帧 diff 比例/变化区域/焦点窗口变化；动作前帧取活帧或热缓存最近后台帧，无活帧时退回 see 的短 settle）。失败/被拦截不附假图。 |
| 高频等待 | `engine/wait.py` | `pixel`/`change`/`stable` 优先从活帧读像素或裁剪区域；只有活帧此刻确实覆盖本次目标（前台、无 window、区域在活帧内、帧未过期）且未显式给 `interval_ms` 时才默认 80ms，否则保持 300ms（避免退化成 80ms 一次全屏冷抓屏）；`interval_ms` 允许 30..2000ms（Node 与引擎一致）。请求执行期间活帧保持抓帧（`hold/release`），长 wait / 长文本输入不会中途 idle 停帧。 |
| 鼠标/键盘速度档 | `engine/speed.py` + `engine/input.py` | `speed: fast|default|slow` → `move_ms`（0/25/160）、`drag_ms`（90/300/700）、`inter_action_ms`（0/20/140）、默认 `type_pace`（turbo/swift/natural）。显式 `duration_ms`/`pace`/`cps` 优先。`lens_status` 显示当前档与三档表。 |
| 屏上叠加标注 | `engine/overlay.py` + `lens_overlay` | 独立 UI 线程：全屏 layered window（`WS_EX_LAYERED|TRANSPARENT|TOOLWINDOW|TOPMOST|NOACTIVATE`），Pillow 画 RGBA 画布 → 预乘 BGRA → `UpdateLayeredWindow`；鼠标穿透、不抢焦点。支持 text（多行/停靠/背景/粗体）、circle、rect、arrow、line；按 `id` 更新/删除、`clear`、`ttl_ms` 到期前 450ms 淡出。 |
| 截图排除（硬要求） | `engine/overlay.py` + `engine/capture.py` | ① 叠加窗/停止按钮窗调用 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`；② GDI 抓屏**默认不带 `CAPTUREBLT`**（对屏幕 DC 用 `CAPTUREBLT` 会让鼠标指针闪烁；不带时 layered 窗口本来就不会进截图，叠加层天然不污染截图；确需抓其它应用的 layered 窗口可设 `CU_LENS_CAPTUREBLT=1`，叠加层可见时仍强制关掉）。屏幕抓图与 PIL 回退都不会截到标注；实测见 §5。 |
| 语音输入状态小浮窗（v1.13.0） | `engine/voice_indicator.py` + `engine/hotkey_helper.py` + `lib/hotkeys.js` | 按 `Ctrl+Alt+Z` 起在屏上画胶囊徽标：录音中（红点 + 本地计时 `0:03` +「再按 Ctrl+Alt+Z 结束」）→ 识别中…（排队时 `识别中…（排队 N）`）→ 已发送（约 2.5s）/ 识别失败等错误（约 5s）/ 已冻结（约 4s）/ 已解除冻结（约 1.8s），终态到期自动隐藏。`lib/hotkeys.js` 的真实状态机在每次状态迁移时发 `{"cmd":"indicator", ...}` 给助手进程；助手独立 UI 线程用 Pillow 画 RGBA 胶囊 → 预乘 BGRA → `UpdateLayeredWindow`（`WS_EX_LAYERED|TRANSPARENT|TOOLWINDOW|TOPMOST|NOACTIVATE`，`WM_NCHITTEST→HTTRANSPARENT`、`WM_MOUSEACTIVATE→MA_NOACTIVATE`），位置默认主屏工作区顶部居中（`voiceIndicatorPosition` 可选 6 个位置）；窗口设 `WDA_EXCLUDEFROMCAPTURE`，且 layered 窗口不会被不带 `CAPTUREBLT` 的 GDI 抓屏截到 → 不污染 `lens_screenshot`。助手重启 ready 后按当前活动状态补显；`voiceIndicator:false` 时传 `--no-indicator` 不创建窗口。 |不启动低级键鼠钩子，用户动鼠标/键盘不会中止 Agent（`Ctrl+Alt+Z` 说话也不会被误判）。显式设 `takeover:true` 才启用：独立线程装 `WH_MOUSE_LL` / `WH_KEYBOARD_LL`；`input.py` 所有 SendInput 事件写入 `dwExtraInfo = LENS_EXTRA_INFO (0x4C4E5301)`；钩子里 `dwExtraInfo` 等于特征戳的忽略，其余键鼠输入记为用户输入。暂停状态（急停/停止按钮）与是否启用监视无关，始终生效。 |
| 批内中止 | `engine/actions.py` + `engine/input.py` + `engine/wait.py` | `run()` 在暂停时直接返回 `user_paused`；每个动作前/后、动作 `expect` 轮询（分段等待，最多 20ms 内响应）、顶层 `expect` 与动作后取图前后都检查暂停（以及 `takeover:true` 时的用户输入）；`drag()` 每步检查 `cancel_check`，触发后把光标移回起点再松左键（移回失败则 Esc 取消拖放）；`type_text()` 每个词块前检查；`lens_wait` 每轮及分片睡眠中检查暂停 /（开启接管时的）新用户输入并返回 `user_paused`；触发后剩余动作 `skipped`、顶层 `ok:false,error.code=user_paused`（`reason` 为 `panic` 或 `took_over`）。启用接管时接管基准跨多次 `lens_act` 保留（首次调用落基准、恢复时重置）；Node 收到 `user_paused` 后 `bridge.setPaused(true, ...)` 并同步热键冻结，后续 `lens_act` 直接 `user_paused`。 |
| 双击 Esc 急停 | `engine/hotkey_helper.py` + `lib/hotkeys.js` | 低级键盘钩子 + `DoubleEscDetector`：只认非注入 Esc；必须完整松开后才算下一次按下（防连发）；两次间隔 300..600ms（默认 450，`doubleEscMs` 可配；0 关闭）→ emit `panic(source:"double_esc")`；单按 Esc 不触发也不吞键。**双击 Esc 只做急停、不是解除**：已冻结（如用户接管/停止按钮暂停）时直接忽略，不能借双击 Esc 把 lens 意外解冻；未冻结时立即急停。panic 事件不排语音识别/steer 串行队列（最长 120s+），急停立即生效并作废在途语音。依赖 `hotkeys.enabled`（默认关闭，全工具预设开启）；`--no-hotkeys` 自检模式下不装任何全局钩子（含双击 Esc 键盘钩子）。 |
| 屏上停止按钮 | `engine/overlay.py` + `lib/bridge.js` + `lib/hotkeys.js` | 小窗（约 92×32，四角可选，默认右上角，`overlayStopPosition` 可配），不穿透但不抢焦点（`NOACTIVATE`/`MOUSEACTIVATE=MA_NOACTIVATE`）。只在 `lens_act` 执行中、屏上有标注或暂停中显示（`overlayStopButton:true` 默认）。未暂停时为红底白字「■ 停止」：点击 → 清空标注 + 引擎 `takeover.pause(kind=panic)` + stdout 事件 `{"event":"stop_button","action":"stop"}` → Node 冻结 lens / `bridge.interrupt(...,{keepProcess:true})` 中断在途请求但保留引擎进程 / 取消运行中普通会话；按钮不消失，变为绿底「▶ 恢复」。再点一次 → 只发 `{"event":"stop_button","action":"resume"}`（不改引擎状态）→ Node `unfreeze()` 发 `control resume`（`noRestartOnTimeout`，超时才重置引擎连接），由引擎主线程串行恢复，避免与正在收尾的旧 act 竞态。 |
| 统一状态机与恢复 | `lib/bridge.js` + `lib/hotkeys.js` + `lens_status` | 桥层 `paused/pausedReason/pausedKind(panic|took_over)/pausedAt`；引擎侧 `TakeoverState` 同步。恢复：`Ctrl+Alt+X`（热键：未冻结→急停，已冻结→解除）、屏上「▶ 恢复」按钮或 `lens_status action="resume"`（清 Node 冻结 + `control resume`）。暂停时 `lens_status action="status"` 仍能显示暂停原因与恢复提示（按热键/按钮可用性列恢复方式）；若引擎还活着（如用户接管/停止按钮暂停）会只读查询 `control status` 继续显示叠加层数量/活帧/接管钩子状态（1.5s 超时且不触发引擎重启）。 |
| 语音增强 | `lib/hotkeys.js` + `engine/hotkey_helper.py` | 保持按停自动走 DSH 识别并 `steer` 提交；`status()` 增加 `state`（idle/recording/transcribing/frozen）、`pending` 排队数；上一条识别中再录会排队；失败/超时有低音提示与 `last_error`；时间线写入 `<home>/hotkeys.log`（只记长度/会话/错误，不记原文）。 |

## 3. 配置

全部集中在 `lib/config.js` 的 `DEFAULTS`，通过环境变量传给引擎（`CU_LENS_LIVE*`、`CU_LENS_SPEED`、`CU_LENS_TAKEOVER`、`CU_LENS_ACT_STABLE_MS`、`CU_LENS_STOP_BUTTON`、`CU_LENS_STOP_POSITION`、`CU_LENS_OVERLAY_TTL`）；`lens_status` 的 `config` 与 `control` 回显生效值。

| 配置 | 默认 | 说明 |
|---|---|---|
| `liveFrames` | `true` | 活帧缓存开关（`CU_LENS_LIVE=off` 可关） |
| `liveFps` | `8` | 抓帧频率 1..30 |
| `liveIdleMs` | `15000` | 空闲暂停阈值（1000..600000） |
| `speed` | `default` | `fast` / `default` / `slow` |
| `takeover` | `false` | 真人键鼠输入接管：默认关（动鼠标/键盘不打断 Agent，只有急停/屏上停止按钮才暂停）；设 `true` 才启用（引擎 `CU_LENS_TAKEOVER=on`） |
| `actReturnImage` | `true` | `lens_act` 默认是否同轮返回截图；单次 `return_image:false` 覆盖 |
| `actStableTimeoutMs` | `300` | 动作后等稳定的超时 20..3000 |
| `overlayStopButton` | `true` | 屏上停止按钮开关 |
| `overlayStopPosition` | `top-right` | 停止按钮位置：`top-right` / `top-left` / `bottom-right` / `bottom-left` |
| `overlayDefaultTtlMs` | `6000` | 标注默认 TTL 200..600000 |
| `hotkeys.doubleEsc` | `true` | 双击 Esc 急停（仅启用热键时） |
| `hotkeys.doubleEscMs` | `450` | 双击判定窗口 300..600ms |
| `hotkeys.voiceIndicator` | `true` | v1.13.0 语音状态小浮窗开关（默认开）；可写 bool 或 `{ enabled, position }`；`false` 时助手 `--no-indicator` |
| `hotkeys.voiceIndicatorPosition` | `top-center` | 小浮窗位置：`top-center` / `top-left` / `top-right` / `bottom-center` / `bottom-left` / `bottom-right`（主屏工作区内，离边 24px） |
| `hotkeys.*` | 关闭 | v1.9.0 热键；全工具预设模板已开启（含 v1.13.0 `voiceIndicator: true`） |

## 4. 限制与已知问题

- 叠加层/停止按钮/双击 Esc/用户输入钩子仅 Windows；非 Windows 上 `overlay` 条目仍可记录但 `rendered:false`。
- 活帧只抓前台窗口 client 区；窗口被遮挡/最小化/切屏时画面来自当时的前台窗口，不覆盖多屏（要整屏看仍用 `lens_screenshot target=screen`）。
- 抓屏默认不带 `CAPTUREBLT`（避免鼠标指针闪烁），因此其它应用的 layered 窗口（部分菜单/输入法候选框）可能不被截进图；确需时设 `CU_LENS_CAPTUREBLT=1` 并在有叠加层时先清空标注。`WDA_EXCLUDEFROMCAPTURE` 依赖 Win10 2004+。
- 动作后等稳定：画面持续动画（光标闪烁、转圈、视频）时会等到 `actStableTimeoutMs` 超时才取帧；想更快可调小该值或 `return_image:false`。
- 用户接管检测默认关闭（`takeover:false`），因此默认不会装低级键鼠钩子、真人动鼠标/键盘不打断 Agent，语音说话键 `Ctrl+Alt+Z` 也不会被误判；需要旧版「真人键鼠输入即接管」时设 `takeover: true`（其它自动化软件模拟的键鼠/驱动级注入也会被当成外部输入，保守行为）。
- 屏上「■ 停止」按钮急停时保留引擎进程，按钮留在屏上变成「▶ 恢复」，再点即经 Node `control resume` 解除；其它急停路径（`Ctrl+Alt+X`、双击 Esc）会杀掉引擎进程，叠加层随进程清空，恢复用 `Ctrl+Alt+X` 或 `lens_status action="resume"`。
- 双击 Esc 只急停不解除：已冻结时连按两次 Esc 会被忽略（避免正常关弹窗/取消输入时意外解冻）；`Ctrl+Alt+X` 才是急停/解除切换。双击 Esc 依赖 `hotkeys.enabled`（默认关闭；全工具预设开启）；热键未启用时没有助手进程，也就没有双击 Esc 钩子。
- 语音状态小浮窗只在 Windows、主屏工作区显示（不跟随多屏/副屏；按物理像素定位，已设进程 DPI 感知）；渲染依赖 DSH 运行时自带的 Pillow，Pillow 缺失或窗口创建失败时只写一行日志并自动不显示，不影响热键/录音/急停；`WDA_EXCLUDEFROMCAPTURE` 依赖 Win10 2004+，默认抓屏不带 `CAPTUREBLT` 截不到它——若显式设 `CU_LENS_CAPTUREBLT=1` 可能像其它 layered 窗口一样被截进图；错过的终态提示不影响 `lens_status` 的 `state`/`pending`/`last_error` 与 `hotkeys.log`。
- 开发环境沙箱拦截 `SendInput` 且没有真人操作：**真实双击 Esc、停止按钮实体点击、真实鼠标速度手感、多屏/高 DPI 位置、语音按键→识别→steer 端到端需实机验收**（逻辑与窗口渲染已用单测/真实窗口/假输入验证；真人输入接管为可选功能，需 `takeover:true` 后另测）。

## 5. 已跑的离线验证与基准（本机 Windows）

- `node test/plugin.test.mjs` 82/0（含紧凑单工具模式 3 条）、`test/harness.test.mjs` 11/0、`test/toolkits.test.mjs` 15/0、`test/hotkeys.test.mjs` 43/0（v1.13.0 新增 9 条语音状态显示用例 + 3 条修复回归：活跃录音不被上一条终态覆盖、异常/缺路径有错误终态、归一化一致）。
- Python 引擎（v1.11.0 基线：DSH 运行时 Python 3.12 全量 666 tests OK / 1 skipped；`test_skydive.py` 26 tests OK、`test_actions.py` 86 tests OK）。v1.13.0 新增 `test-engine/test_voice_indicator.py` 17 tests OK（DSH 运行时 Python 3.12，纯逻辑 + Pillow 渲染），全量 **683** 条中新增 17 条全过；仅 `test_hotcache.py` 1 条既有热缓存时序用例在机器有负载时偶发失败（引擎与热缓存代码未改，与本次无关）。真实窗口自检 `tools/voice_indicator_selftest.py` 30/0（见上一条）。
- `node tools/verify_skydive.mjs`（真实引擎 + 假输入）：18/0（含叠加层像素不被截进屏幕截图、TTL 自动移除、act post/change_summary、30ms wait、control status/resume）。
- 独立真实窗口测试：叠加层窗口 `IsWindowVisible=True`、`WS_EX_LAYERED/TRANSPARENT/NOACTIVATE`、`GetWindowDisplayAffinity=1`、`WindowFromPoint` 命中下方应用窗口（穿透）；截图前后像素一致；`WM_LBUTTONDOWN` 打到停止按钮能触发回调清空标注、保持按钮可见并切换为「恢复」模式，再点触发恢复事件。
- 语音状态小浮窗真实窗口测试（v1.13.0，`tools/voice_indicator_selftest.py`，DSH 运行时 Python 3.12）：30/0——进程内 20 项（`WS_EX_LAYERED/TRANSPARENT/NOACTIVATE`、`GetWindowDisplayAffinity=0x11`、`WindowFromPoint` 穿透、不抢前台、`top-center` 位置、GDI BitBlt 截不到、录音 1.25s 仍在显示、终态 400ms 自动隐藏、六种 kind 渲染、`handle_command` show/hide、`stop()`）＋ helper 子进程 10 项（`ready` 带 `indicator:true`/`indicator_position`、窗口出现、`bottom-right` 位置、TTL 自动隐藏、`hide` 命令、`--no-indicator` 不建窗）。
- 基准（真实引擎，同一台机、v1.10.1 时代默认 `max_width=1280`；v1.11.0 默认 1024；v1.12–v1.13 曾默认 800、动作后 640；v1.14.0 起默认 1024/1024）：
  - 冷路径截图（hotcache off / live off，fixture 窗口 10 次）：平均 **185.6ms**（min 143.9 / max 361.6；抓屏平均 24.7ms）。
  - 热缓存命中（hotcache on、fixture 静止 10 次）：平均 **4.9ms**（min 2.7 / max 14.9；10/10 命中；约 38× 提升）。
  - 活帧路径（hotcache off / live on、前台窗口 10 次）：平均 **177.4ms**，其中抓屏耗时平均 **2.0ms**（冷路径 22.1ms），`frame_age_ms` 66–100ms；总耗时主要剩 OCR（约 150–250ms）。
  - `lens_act`（fake move + 动作后同轮回帧，5 次）：平均 **247.4ms**（含等稳定 15–125ms + 动作后 see 126–189ms）；省掉了模型再调一次 `lens_screenshot` 的一整步。
  - `lens_wait`（interval 30ms、timeout 200ms）：实际 206–214ms、6 次轮询。

## 6. 实机验收清单（留给用户）

1. **热键与语音**：`lens_status` 看到热键行与「双击Esc=可用」；Agent 干活时按 `Ctrl+Alt+Z` 说一句话再按结束 → Agent 不会被打断，会话收到 `[用户语音插话] …` 并照办；识别中再按一次能排队不崩。**v1.13.0 起**同时看屏上小浮窗：按下立刻出现「录音中 0:03」（每秒走秒）→ 结束变「识别中…」→ 成功后「已发送」约 2.5s 消失；识别失败/没有可插话的会话显示红叉 + 原因约 5s；`Ctrl+Alt+X` 急停显示「已冻结 · Ctrl+Alt+X 解除」；小浮窗不抢焦点（前台窗口不变）、鼠标能穿过点到下面窗口、`lens_screenshot` 里看不到它；`voiceIndicatorPosition` 换到 `bottom-right` 重载后生效。
2. **速度档**：`lens_status` 显示 `速度档：default`；改配置 `speed: fast/slow` 重载后，用 `lens_act` move/drag 感受鼠标轨迹与默认时长（slow 可肉眼追、fast 明显更快）。
3. **动作后同轮回帧**：`lens_act` 一次 click，返回里直接带动作后截图与「前后变化」；`return_image:false` 时不带。
4. **活帧**：`lens_status` 显示活帧最新帧 age 很小；空闲 15s 后抓帧停止；连续 `lens_screenshot` 静态画面能用热缓存毫秒返回。
5. **叠加标注**：`lens_overlay` 在记事本/浏览器上方画文字+圈+箭头，鼠标穿过标注点到下面窗口；`ttl_ms` 到期自动淡出；随后 `lens_screenshot` 截图里看不到标注；`clear:true` 清空。
6. **停止按钮**：触发一次 `lens_act`（或先加一个标注）看到右上角「■ 停止」；点它 → 动作中断、lens 冻结、会话取消、标注清空，按钮留在屏上变成绿色「▶ 恢复」；`lens_status` 显示急停中（仍能读引擎 control）；点「▶ 恢复」（或 `lens_status action=resume` / `Ctrl+Alt+X`）恢复；执行结束后按钮隐藏不常驻。
7. **暂停与急停（默认）**：让 Agent 连续操作时点屏上「■ 停止」或按 `Ctrl+Alt+X` → 动作立刻中止（拖拽不留在半空）、后续 `lens_act` 返回 `user_paused`、恢复后继续；**默认动鼠标/键盘不会暂停**。如需旧行为可设 `takeover:true` 再测真人接管（动一下鼠标/按键 → 动作中止、拖拽安全取消，Agent 自身注入不误触发）。
8. **双击 Esc**：启用热键时，单按 Esc 正常传给当前应用（不触发急停）；连按两次（<450ms）→ 急停 + 清叠加层；再按 `Ctrl+Alt+X` 或 `lens_status action=resume` 恢复。
9. **不退化**：`lens_screenshot`/`lens_act`/`lens_wait`/`lens_probe`/记忆/护栏/跨应用拖放白名单/工作区工具与 v1.8.x 一致。

## 7. 回滚

- 只关新功能：配置 `liveFrames:false`、`takeover:false`、`overlayStopButton:false`、`actReturnImage:false`、`hotkeys.voiceIndicator:false`（或 `hotkeys.enabled:false`）后重载插件/重启 DSH；旧工具参数与返回保持兼容。
- 完全回滚：恢复安装前的插件目录与 profile 备份，或解压旧版本 zip 覆盖。
