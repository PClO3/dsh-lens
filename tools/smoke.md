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

全部通过后，把结果和未验证项记录到自己的验收记录里；不要把本文的「预期」当成实测结果。
