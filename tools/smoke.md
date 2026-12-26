# 装机后手工冒烟清单

适用：插件已在 DSH Desktop 里安装并启用，准备确认「引擎、截图、OCR、动作、等待、记忆、护栏」都能正常工作。
原则：**只对自建 fixture 窗口或记事本做事**，不要拿真实业务窗口试点击。

## 0. 前置

```powershell
# 启动自测窗口（5 分钟后自动关闭；点击状态写到 fixtures/.state.json）
python fixtures/fixture_app.py --state fixtures/.state.json
```

窗口标题固定为 `CU-LENS TESTBED`，里面有「提交订单 Submit」「重置 Reset」「保存并关闭」三个按钮，以及输入框和状态栏。手工启动默认不置顶，需要让它保持前台；如果被其它窗口挡住导致截图/OCR 不对，可加 `--topmost` 临时置顶（自动化脚本会自动带上，结束即关）。

命令级冒烟（可在仓库根目录跑）：

```powershell
node tools/verify.mjs
# 期望末行：VERIFY pass=<N> fail=0
```

`verify.mjs` 会自己拉起并关闭 fixture 与引擎（`act` 固定用 `CU_LENS_FAKE_INPUT=1` 的记录型假后端，**不会向真实桌面注入键鼠**），临时 home 在 `test-engine/.tmp/verify-home`，跑完自动清理；手工窗口不要和它同时开着。

性能基准（同一引擎、同一 fixture 窗口）：

```powershell
node tools/bench.mjs
# 期望末行：BENCH see=…p50 …p95 | find=… | diff=… | anchor=…
# see=10 次完整截图（含 OCR/CV/标注），find=20 次端到端 find，diff=5 次 pixel_region，
# anchor=20 次 probe kind=image（首帧标题区域当模板，在当前帧重新定位）
```

失败先看 `lens_status` 的 engine/python/ocr/input 字段，再看脚本输出的具体断言；不要用 `pip install` 盲修。

---

## 1. 健康检查：`lens_status`

调用：

```text
lens_status {}
```

预期：

- `ok: true`；
- 能看到版本/Python/平台、引擎 home、OCR 状态（是否可用、引擎语言）、输入可用性；`engine_status` 里能看到截图数；
- 不应出现 `engine_error`、Python 路径错误或 OCR 启动失败。

失败怎么办：

- 报 Python 找不到 → 按 `docs/INSTALL.md` §3 检查 `pythonPath` / `CU_LENS_PYTHON`；
- OCR `available:false` → 装 Windows OCR 语言包，或把 `ocrLang` 改成已装语言；
- 输入 `available:false` → 先确认 DSH 不是运行在受限 shell；真实注入是否可用由第一次 `lens_act` 判断。

## 2. 截图 + OCR：`lens_screenshot`（前台窗口）

先确认 fixture 窗口在前台，然后调用：

```text
lens_screenshot {"target":"foreground","marks":true}
```

预期：

- 返回图片（附件或至少 `path`）；
- `screen`、`capture`、`scale`、`downsampled` 齐全；
- `texts` 里能看到 `CU-LENS TESTBED`、`提交订单 submit` 等文字；OCR 有误差是正常的（实测会把「保存并关闭」读成「保存抖关闭」、「张三」读成「张二」），以实际 `texts` 为准，稳定锚点是 ASCII 的 `CU-LENS TESTBED`；
- `marks`/`controls` 至少框出几个按钮，编号从 1 连续；
- `notes` 没有「OCR 不可用」这类降级说明。

失败怎么办：

- 图是空的/被遮住 → 把 fixture 窗口点到前台，别让别的窗口盖住；
- `texts` 为空 → 查 OCR 语言包和 `ocrLang`；先确认 `lens_status` 里 OCR 可用；
- 控件太少 → OCR 小字或控件无边框会导致漏框；先看 `texts` 是否正常，再试 `target:"window"`/`include_chrome:true`。

## 3. 按编号点：`lens_act` + `mark`

从第 2 步的 `marks` 里挑「提交订单 Submit」的编号（假设是 `#3`，以实际返回为准）：

```text
lens_act {"actions":[{"action":"click","mark":3}]}
```

预期：

- `results[0].ok:true`；
- `results[0].target.kind:"mark"`，文字/坐标与截图里的编号一致；
- `cursor` 在目标中心附近（±8px 内）；
- `changed:true`（状态栏从 `idle` 变成 `SUBMITTED`）；
- `fixtures/.state.json` 里 `submitted` +1、`clicks` +1。

失败怎么办：

- `guard_blocked` → 目标被护栏判定为受保护窗口；fixture 正常不应触发，检查窗口标题/进程；
- `foreground_required` → fixture 不在前台；手动点一下窗口或先 `focus_window`；
- `input_blocked` → 注入被沙箱/权限挡住；确认是在 DSH 主进程里跑，不是从受限 shell 跑；看光标是否真的没动；
- `not_found` → 编号来自旧截图，重新 `lens_screenshot` 再点。

## 4. 按文字点：`lens_act` + `find`

```text
lens_act {"actions":[{"action":"click","find":"保存并关闭"}]}
```

预期：

- `ok:true`；
- `target.kind:"find"`、`target.text` 包含「保存并关闭」；
- 状态栏变成 `Status: saved 已保存`；
- `fixtures/.state.json` 里 `saved` +1。

失败怎么办：

- `not_found` → 先看第 2 步的 `texts` 里有没有这段文字；确认按钮没被遮住、没滚出视口；OCR 对按钮文字可能识别成「保存抖关闭」等近似，换 `mark` 或坐标；
- 点到了但没变化 → 看 `changed` 和 `foreground`，确认点的是按钮不是文字标签；必要时加 `settle_ms`。

## 5. 等待条件：`lens_wait`

正向等待（已存在的文字应立即命中）：

```text
lens_wait {"condition":"text","text":"订单录入","timeout_ms":3000,"interval_ms":300}
```

预期：`ok:true`、`matched:true`、`polls` 至少 1、`elapsed_ms` 合理。

反向/超时（用不存在的文字）：

```text
lens_wait {"condition":"text","text":"这段文字不可能出现","timeout_ms":1500,"interval_ms":300}
```

预期：`ok:false`、`timeout:true`、`error.code:"timeout"`、`polls` ≥ 1；**不应抛工具异常**。

失败怎么办：

- 正向等待超时 → 看 OCR 是否把「订单录入」识别成别的；换窗口标题条件或 `pixel` 条件；
- 超时不返回而是报错 → 记录原始错误，检查 `timeout_ms` 是否在 1–1200000 内；
- 等待把界面卡住 → 这是引擎内轮询，不应阻塞其他工具；若卡住，停用插件并收集日志。

## 6. 画面比对：`lens_vis`

```text
lens_vis {"action":"status"}
```

预期：`enabled` 为 `true`/`false`，`source` 为 `env` / `session` / `global` / `default` 之一。

然后：

```text
lens_vis {"action":"off"}
lens_act {"actions":[{"action":"click","find":"重置 Reset"}]}
lens_vis {"action":"on"}
```

预期：关闭后 `lens_act` 的回执里 `changed` 可能是 `null`（不比较），重新打开后恢复三态；`lens_vis status` 能反映开关。

失败怎么办：

- `source:"env"` 时 `lens_vis` 改不动 → 环境变量 `CU_LENS_VIS` 优先级最高，临时去掉再试；
- `changed` 长期为 `null` → 截图失败或注入失败，先看 `lens_status` 和上一步回执。

## 7. 记忆：`lens_remember` / `lens_recall` / `lens_forget`

```text
lens_remember {"text":"冒烟测试：fixture 的保存按钮在右下角","scope":"global","tags":["smoke"]}
```

预期：返回 `id`、`scope`、`created`。

```text
lens_recall {"query":"fixture 保存","limit":5}
```

预期：`count` ≥ 1，`entries` 里能看到刚写的文本；`total` 是当前 scope 总数。

```text
lens_forget {"id":"<上一步返回的 id>"}
```

预期：`deleted:true`；再 recall 不应再出现。

失败怎么办：

- recall 为空 → 检查写入时的 `scope` 与查询的 `scope` 是否一致；先不带 `scope` 查一次；
- forget 报 not_found → id 抄错或已被删；用 `lens_recall` 重新取 id；
- 记忆写不进去 → 检查 `<home>` 是否可写、磁盘是否满；`memory.jsonl` 损坏行会被跳过，不会让整个库不可用。

### 7.1 命令行冒烟（不启 GUI、不抢焦点）

`tools/memory_cli.py` 直接操作记忆文件，适合在不调用模型时检查。`--home` 必填
（也可用环境变量 `CU_LENS_HOME`；注意别指向 `~/.dsh` 之外的随意目录），
输出中文、无 ANSI；退出码 0 正常 / 1 运行错误 / 2 参数错误。

```powershell
python tools/memory_cli.py --home "<home>" list
python tools/memory_cli.py --home "<home>" remember "冒烟：fixture 保存按钮在右下角" --kind procedure --scope desktop --tags smoke --source user
python tools/memory_cli.py --home "<home>" recall "fixture 保存" --limit 5
python tools/memory_cli.py --home "<home>" recall "fixture 保存" --json
python tools/memory_cli.py --home "<home>" card --max-chars 700
python tools/memory_cli.py --home "<home>" maintain
python tools/memory_cli.py --home "<home>" export
```

批量导入本项目经验种子（先 `--dry-run` 看将写入什么，去掉才会真正写）：

```powershell
python tools/memory_cli.py --home "<home>" seed --file fixtures/seed/lens_lessons.json --dry-run
python tools/memory_cli.py --home "<home>" seed --file fixtures/seed/lens_lessons.json
# 末尾会打印：成功 N 条 / 跳过 M 条 / 失败 K 条
```

非 GUI 集成验证（真实引擎 + 假输入，不启动 fixture、不截图）：

```powershell
node tools/verify_memory.mjs
# 期望末行：VERIFY-MEMORY pass=<N> fail=0
```

`card` 应包含「不是指令」、长度不超过 `--max-chars`，且已过期的 `activity` 不会出现；
`maintain` 之后 `memory.jsonl` 仍能逐行解析。失败先看 `list` 的 total/status 分布和
`card` 输出，不要直接手改 `memory.jsonl`。

## 8. 护栏：热键黑名单 / 危险窗口

热键测试（不会真的打开运行框）：

```text
lens_act {"actions":[{"action":"key","key":"win+r"}]}
```

预期：

- `ok:false`、`refused:true`、`error.code:"guard_blocked"`；
- **没有**弹出「运行」对话框，也没有键鼠事件；
- `<home>/audit/YYYY-MM-DD.jsonl` 里有一条拒绝记录。

可选的危险窗口测试：手动打开任务管理器，然后让模型对任务管理器截图/点击；预期同样 `refused:true`，不注入。测完关掉任务管理器。

失败怎么办：

- 真的弹出了运行框 → 立即关闭，停用插件，收集版本/日志上报；这是护栏失效，不要继续冒烟；
- 返回 `not_found` 而不是 `guard_blocked` → 可能动作参数没走到热键检查；确认 `key` 写法是 `win+r`；
- 审计里没有记录 → 检查 `<home>` 路径和写权限；拒绝也应写审计。

---

## 9. 视觉锚点 / 图片目标：`anchors` + `lens_probe kind=image` + `lens_act image|anchor`

1）先正常截图，记下返回的 `shot` 和标题/按钮的 `x/y/w/h`（屏幕物理像素；下面示例数字只是格式，以实际返回为准）：

```text
lens_screenshot {"target":"window","marks":true}
```

2）带 `anchors` 复查（模板来自上一步的 shot，窗口没动时 `moved` 接近 0）：

```text
lens_screenshot {"target":"window","marks":true,"anchors":[{"id":"a1","shot":3,"x":718,"y":267,"w":570,"h":40}]}
```

预期：

- `anchors[0]` 为 `{id:"a1",found:true,score:>=0.9,x,y,w,h,moved:{dx,dy},shot}`；
- `moved.dx/dy` 是这次命中的左上角相对注册框的位移，1–2px 属正常（DWM 绘制抖动），>2px 说明窗口动了；
- `lens_probe {"kind":"status"}` 的 `anchors.ids` 能看到 `a1`；锚点注册后可以直接被 `lens_act anchor` 使用。

3）图片探针（只定位：不落盘、不回图、零键鼠）：

```text
lens_probe {"kind":"image","shot":3,"box":{"x":718,"y":267,"w":570,"h":40}}
```

预期：

- `best` 非空，含 `x/y/w/h/score/scale`；`matches` 按分数降序；`searched` 是实际搜索范围（`region` 缺省 = box 外扩 3×，再夹到当前帧）；`threshold` 默认 0.72；
- `best:null` / `count:0` 表示当前帧里没有超过阈值的匹配，**不是工具错误**：换 `min_score`/`region` 或重新截图；纯色/无纹理区域（空白背景）没有任何可区分特征，同样返回 `best:null`。

4）按图片点 / 按锚点点：

```text
lens_act {"actions":[{"action":"click","image":{"shot":3,"box":{"x":718,"y":267,"w":570,"h":40}}}]}
lens_act {"actions":[{"action":"click","anchor":"a1"}]}
```

预期：

- `results[0].ok:true`，`target.kind` 分别是 `image` / `anchor`；
- `target.x/y` 是**点击点**（匹配框中心），`w/h` 是匹配框尺寸，`target.box` 是匹配框左上角；
- 动作执行时 `image` 会重新截当前帧再匹配；没命中 → `not_found` + `detail.best_score`/`detail.threshold`，零键鼠。

失败怎么办：

- `not_found`（图片）→ 画面变了或阈值太高：重新截图、降低 `min_score`、用 `region` 缩小范围；
- 锚点 `not_found` → 锚点只在注册它的会话里有效，且**不会自动跟踪**；重新 `lens_screenshot` 带 `anchors` 注册；
- 重复元素（同款按钮）→ 用 `region` 把搜索范围限制到目标附近，否则可能点到另一个同款；
- 参数错误（>8 条 anchors、缺 x/y/w/h、`image` 缺 `box`、`anchor` 和 `image` 同时给）→ 顶层 `bad_args`，不截图、不注入键鼠。

限制（务必知道）：

- **跨尺度不稳**：DPI / 系统缩放 / 浏览器缩放变了，模板与画面尺度差超过约 10% 分数会掉到 0.5 以下；要按新尺度重新截图裁模板。
- **只认外观不认语义**：字形/图标相同但含义不同的目标分不开（比如两个「确定」）；语义要靠 OCR 和上下文。
- 不做旋转/透视不变匹配，模板不持久化：引擎只保留最近 20 张截图的模板信息，轮转/重启后要重新截图。

---

## 10. 听声音：`lens_hear`

先确认设备与 Key（**不录音、不出声**）：

```text
lens_hear {"devices":true}
```

预期：`devices[]` 里至少一项，`default:true` 标在正在用的扬声器/耳机上。没有 `<home>/audio/usage.json` 时说明还没调用过。

```text
lens_hear {"seconds":5,"wait_timeout_ms":3000}
```

在没有声音的时候调用，预期：`heard:false`、`reason:"silence"`，回执是「等了 X 秒，系统没有声音」，不报错、不扣费。

有声音时（放一条语音消息再调）预期：

- `heard:true`、`text` 是那句话；
- `audio.peak_db` 明显高于 -45；`audio.kept:false`、`path:null`（默认不落盘）；
- `usage.cost_yuan` ≈ 秒数 × 0.39 / 3600，`usage.today_cost_yuan` 累加；
- 回执末尾有「花费：本次 … · 今日 … · 累计 …」。

失败怎么办：

- `asr_no_key` → 配 `asrApiKey` 或 `CU_LENS_ASR_KEY`；录音已丢弃，不会重试。
- `budget_exceeded` → 月度预算用完了，回执里有已花/预计/上限三个数。
- `asr_network` → 断网/代理问题；重试一次仍失败就如实告诉用户。
- `audio_no_device` → 设备名/索引不对，先 `devices:true`。
- 一直 `heard:false` 但确实有声音 → 音量太小或静音，把 `threshold_db` 调到 -55 试试。

---

## 11. Lens 设置面板（三档授权 + 置顶弹窗）

> 前置：profile `cordis.patch.yml` 根层已有 `cu-lens-settings` 全局行（`settingsOnly: true`，`home` 与预设 `cu-lens` 行一致，见 `docs/SETTINGS.md`）；打开/重启 DSH 后按下面测试。未加全局行时 §11.1 会失败（属预期）。
> 弹窗前置自检：用配置里的 Python 跑 `python engine/auth_prompt.py --check` → 期望 `{"ok": true, "python": "...", "tk": "..."}`（不弹窗）。

### 11.1 设置页出现

- 打开 DSH 设置弹窗，左侧导航出现 **Lens**；点开显示四块：给 Agent 定的规矩、Lens 工具授权、打字方式、说话时屏蔽其他应用声音。
- 首次读取显示默认值：规则为空、授权「直接允许」、打字「一点一点慢慢打」、说话时屏蔽其他应用声音「开启」；无控制台报错，样式使用主题变量、不影响其它设置页。
- 授权单选顺序为：**每次调用都询问 → 本会话询问一次 → 直接允许**（共三档）；打字为两档。
- 保存一次后 `<home>/settings.json` 应存在且为 `{"rules":"","toolAuth":"allow","typingMode":"gradual","voiceMuteOthers":true}`（面板保存会写全四个键）。

### 11.2 规则保存与注入

- 在「给 Agent 定的规矩」填一句可辨认的话（如 `测试规则：操作前先报当前窗口标题`），点保存 → 提示已保存；`<home>/settings.json` 的 `rules` 更新；刷新/重开设置页内容仍在。
- 新开（或继续）会话，让模型复述系统提示里的「Lens 设置」段 → 应包含 `## Lens 设置（来自 Lens 设置面板）` 与该规则原文。
- 清空规则并保存 → 授权为「直接允许」时该段消失；授权为「每次调用都询问」时应只剩【工具授权】说明（提到屏幕最上方置顶授权通知）；授权为「本会话询问一次」时也应只剩【工具授权】说明（提到本会话第一次询问、允许后后续不再询问）。
- 脏状态：修改未保存时显示「有未保存的修改」；点「放弃修改」恢复为上次保存值。
- 把 `systemPrompt` 设为 `false`（临时改配置验证）→ 设置面板段不再注入；改回后恢复。

### 11.3 工具授权与置顶弹窗（三档）

**A. 每次调用都询问（`ask`）**
- 设置页把「Lens 工具授权」切到「每次调用都询问」并保存。
- 先把别的窗口切到前台再让模型调用一次 `lens`（或 `lens_status` / `lens_act`）：模型应先说明想做什么，然后弹出**置顶授权小窗**——它应显示在所有窗口最上方，不需要切回 DSH 页面；窗口含标题「Lens 工具授权」、允许按钮「允许」、拒绝按钮「拒绝」，说明文案含工具名摘要（如「模型想使用 Lens（lens_status）查看屏幕或操作这台电脑。允许这次调用吗？」）；**文案中不应出现模型要输入的任何正文文字**（如准备输入到别的窗口的文本）。
- 点「拒绝」→ 本次调用不执行；引擎审计无本次动作；下一次调用仍会弹窗。
- 点「允许」→ 本次调用执行并返回结果；**紧接着再调一次同一工具，应再次弹窗**（每次确认）。
- 关闭弹窗（X）或按 Esc → 按拒绝处理，本次不执行；弹窗默认焦点在「拒绝」，不应自动允许。
- 调一个非 Lens 工具（如读文件/搜索）→ 不弹 Lens 授权窗。
- 取消正在等待授权的调用（若可操作）→ 弹窗应消失，调用返回取消，之后 Lens 工具仍可正常使用。

**B. 本会话询问一次（`session`）**
- 设置页切到「本会话询问一次」并保存。
- 第一次调用 Lens 工具 → 弹出置顶弹窗，询问是否允许本会话往后使用 Lens 工具（允许按钮为「允许（本会话不再询问）」）；先点「拒绝」→ 本次不执行且不记录；再调一次 → 仍会弹窗。
- 这次点「允许（本会话不再询问）」→ 本次执行；**同一会话内紧接着再调 Lens 工具，不再弹窗、直接执行**。
- 新开一个会话调用 Lens 工具 → 应重新弹窗（每个会话首次都要问）。
- 切到其它档位保存（例如切到「每次调用都询问」并调一次 Lens 工具，再切回「本会话询问一次」）→ 再次调用应重新弹窗；DSH 重启后也会重新询问。
- 切回「直接允许」并保存 → 再调 Lens 工具不再弹窗。

**C. 流程层 ask**
- 若有流程层 `install` / `rollback` / `retire` 或外发 flow 的 ask：也应弹出置顶弹窗（不是 DSH 页面审批），文案沿用流程层原有提示；即使当前是「本会话询问一次」档，流程层 ask 也只按本次确认处理，不授予本会话 Lens 免问；拒绝任一层都不执行。
- 流程层原有的审计（`approval/asked` / `approval/decided`）仍应正常出现。

**D. 失败按拒绝（fail-closed）**
- 若置顶弹窗无法显示（例如临时把配置的 Python 指向无 tkinter 的解释器，或让脚本缺失）：调用应被拒绝/失败并记录警告，**不应自动允许，也不应回落到 DSH 页面审批**；恢复配置后重试正常。

### 11.4 打字方式

- 设置页选「一次性全部输入」并保存 → 让模型用 `lens_act` 在一个测试输入框输入一段文字：动作 `pace` 应为 `turbo`（整段一次注入）；回执正常。
- 选「一点一点慢慢打」并保存 → 同一测试应为 `swift` 逐字输入（默认）。
- 单次调用显式带 `pace` / `cps` → 以调用为准，不被设置覆盖。
- 流程工具里的 `type` 步同样按设置为默认 pace（看 `lens_flow test` 的 dry-run 计划或实跑核对）。
- 未保存过 `settings.json`（文件无 `typingMode` 键）时，不应改变 profile `speed` 的默认节奏。

### 11.5 双实例、接口与回滚

- 全局 `cu-lens-settings` 行与预设 `cu-lens` 行同时存在时：工具列表只有一套 Lens 工具；只运行一个引擎进程与一个热键助手；`GET /lens/settings` 正常（owner 下 200；未登录/非 owner 应 401/403）。
- 插件代码回滚：退出 DSH 后，用安装前的插件目录备份整目录覆盖插件目录（profile 未改时无需恢复），重启 DSH。
- 回滚 profile：退出 DSH → 恢复改前的 `cordis.patch.yml` 备份（或删掉 `cu-lens-settings` 行）→ 重启 DSH：设置页消失，但 Lens 工具照常可用；删除 `<home>/settings.json` 即恢复默认（规则空、allow、gradual）。

---

## 12. 语音目标：会话行麦克风按钮 / 锁定 / 当前打开会话（2026-12-26 待实测）

> 前置：DSH 启动后加载了新版插件（`lib/voice-target.js`、`engine/hotkey_helper.py` 的 `window_title`、`lib/client.js` 两个插槽）；热键已启用（预设行 `hotkeys.enabled: true`）。`GET /lens/voice-target`（owner）应返回 `ok:true, available:true`。

### 12.1 会话行按钮与角标

- 鼠标悬停在侧栏任一非空普通会话行：行尾出现麦克风按钮（与置顶/归档按钮并排）；**单击不会打开会话**，行上出现「下一条」角标（悬停时按钮变蓝，时间旁角标平时可见）。
- 单击某会话后再按 `Ctrl+Alt+Z` 说一句话：小浮窗终态显示 `已发送` + `→ 「该会话标题」`（不显示 session ID）；`lens_status` 的 `hotkeys.voice_target` 回到 `{mode:"none",title:null}`，`last_target` 只有 `title/by:"user_once"/at` 三个字段、无 sessionId。
- 2 秒内连点同一按钮两下：按钮变绿（`aria-pressed=true`）、角标变「锁定」；`<home>/voice_target.json` 为 `{"version":1,"mode":"locked","sessionId":"...","title":"..."}`；之后连续两条语音都发给它（`last_target.by` 为 `user_lock`）。重启 DSH 后仍锁定（读同一文件）。
- 对锁定会话点一下：取消锁定（角标消失）；紧接着第二击不会又变成「下一条」。对已选（未锁定）的会话再点一下：取消。
- 点另一个会话：改选它为「下一条」（原锁定被替换）。

### 12.2 优先级实测

- 有运行中会话时，即使点选了空闲会话：语音仍发给点选的会话（`hotkeys.log` 规则 `user_once/user_lock`）。
- 取消点选后：唯一运行中会话 → 发给它；多个运行中 → 先看 DSH 窗口标题对上的（规则 `window`），否则本预设/最近活跃。
- 没有运行中会话：切到会话 A（DSH 主窗口标题变成 `<A 的标题> — DeepSeek Harness`）再按热键 → 小浮窗 `→ 「A 的标题」`，`hotkeys.log` 记 `规则 window`；切到设置/全局面板（标题只是 `DeepSeek Harness`）→ 退到「上次语音成功发到的会话」（`last_voice`），再退到最近活跃（`last_active`）。
- 把选中/上次的会话归档后再发：`hotkeys.log` 记「之前选中的会话「…」已不存在，已取消选择」，选择清空并走默认规则。
- 窗口标题读不到（助手 `ready` 无 `window_title:true` 或 800ms 超时）：不阻塞发送，直接退回下一优先级。

### 12.3 边界

- 空白会话行没有按钮。
- 发送成功的提示与 `lens_status` 只显示会话标题，不显示 session ID；`hotkeys.log` 仍记录 id + 标题用于排查。
- `voice_target.json` 丢失只丢锁定（`once` 本就不持久化）。

---

## 13. 说话时屏蔽其他应用声音（2026-12-26 待实测）

> 前置：DSH 重启后加载了新版插件（`engine/audio_duck.py`、`engine/hotkey_helper.py`、`lib/settings.js`、`lib/hotkeys.js`、`lib/client.js`）；热键已启用；`lens_status` 的 `hotkeys.audio_duck_ready` 为 true。

### 13.1 默认开：录音时其他应用静音、结束恢复

- 抖音/浏览器/音乐播放中（确认主音量不是 0），按 `Ctrl+Alt+Z` 开始录音：小浮窗显示「录音中」后，其他应用声音立刻被静音（画面仍在走但没声）；`<home>/hotkeys.log` 出现 `helper: … 静音其他应用：录音中：已临时静音 N 个正在出声的其他应用会话（结束自动恢复）`。
- 再按 `Ctrl+Alt+Z` 结束：其他应用声音恢复，日志出现 `录音结束：已恢复其他应用声音（N 个会话）`；`<home>/voice/duck-state.json` 不存在。
- 录音中按 `Ctrl+Alt+X` 急停 / 超时自动停 / 助手退出：其他应用声音同样恢复。
- 录音开始时原本已静音的应用：结束后仍保持静音（不应被取消静音）。
- 录音中途才开始播放的新应用：约 0.25s 内也被静音，结束时恢复。

### 13.2 设置开关

- DSH 设置 → Lens → 「说话时屏蔽其他应用声音」：选「保持其他应用正常出声」并保存 → `GET /lens/settings` 的 `voiceMuteOthers` 为 false、`lens_status` 的 `hotkeys.voice_mute_others` 为 false；再按 `Ctrl+Alt+Z` 录音，其他应用照常出声。
- 改回「录音时静音其他应用」保存：下一条语音立即恢复静音其他应用（不需重启 DSH/助手）。
- 删掉 `<home>/settings.json` 里 `voiceMuteOthers` 键或缺省：默认按开启处理。

### 13.3 边界/异常

- 助手录音中被强杀（任务管理器结束 `hotkey_helper.py`）：若当时有其他应用被静音，`<home>/voice/duck-state.json` 保留；助手重启后（或下次录音开始）自动把残留会话取消静音并删除状态文件。

---

## 记录表（手工冒烟时填）

| # | 检查 | 结果 | 备注/原始错误 |
|---|---|---|---|
| 1 | `lens_status` | ☐ 通过 ☐ 失败 | |
| 2 | 截图 + OCR | ☐ 通过 ☐ 失败 | |
| 3 | 按编号点 | ☐ 通过 ☐ 失败 | |
| 4 | 按文字点 | ☐ 通过 ☐ 失败 | |
| 5 | 等待/超时 | ☐ 通过 ☐ 失败 | |
| 6 | 画面比对开关 | ☐ 通过 ☐ 失败 | |
| 7 | 记忆 CRUD | ☐ 通过 ☐ 失败 | |
| 8 | 护栏拒绝 | ☐ 通过 ☐ 失败 | |
| 9 | 视觉锚点 / 图片目标 | ☐ 通过 ☐ 失败 | |
| 10 | 听声音（设备/静音/转录/计费） | ☐ 通过 ☐ 失败 | |
| 11 | Lens 设置面板（页面/规则注入/三档授权与置顶弹窗/打字 pace/回滚） | ☐ 通过 ☐ 失败 | |
| 12 | 语音目标（会话行按钮/角标/锁定持久化/窗口标题跟随/只露标题） | ☐ 通过 ☐ 失败 | |

全部通过后，把结果和未验证项记录到自己的验收记录里；不要把本文的「预期」当成实测结果。
