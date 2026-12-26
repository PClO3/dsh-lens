# 安装、配置、卸载与回滚

本文覆盖：装前检查、目录说明、Python 探测、安装、验证、卸载、回滚、常见故障。
只想快速冒烟，直接看 [tools/smoke.md](../tools/smoke.md)（`tools/` 随包发布；命令级清单在 §8）。

## 1. 装前检查

| 检查项 | 要求 | 怎么确认 |
|---|---|---|
| 操作系统 | Windows 10 1809+ / Windows 11，x64 | `winver` |
| DSH | Desktop 0.2.2-rc.5 为基准；`package.json` 暂未声明 `engines`/peer，升级后先跑冒烟 | DSH 设置 / 关于页 |
| Python | DSH runtime Python 3.12，自带 `numpy` 和 `Pillow` | 见 §3 的命令 |
| OCR | Windows 内置 OCR 至少一种语言包；推荐 `zh-Hans-CN` | 设置 → 时间和语言 → 语言和区域 → 语言选项 → 可选功能 → 光学字符识别（OCR） |
| 权限 | 普通用户即可；不能向管理员/提权窗口注入（UIPI） | 不需要管理员运行 DSH |
| 目录 | 插件目录必须保留在原位 | 本地目录是链接安装，移动/删除会导致加载失败 |

不需要：`pip install`、`npm install`、联网下载、管理员权限、UIA 相关组件。

## 2. 目录说明

```text
dsh-lens/
  package.json          # bundle 清单：name/version/exports/dsh.bundle/files
  cordis.patch.yml      # 往 profile 插入本插件行
  index.js              # Host 插件入口：apply(ctx, config)
  icon.svg              # 插件管理器里的图标
  lib/                  # Node 层：配置、引擎桥、工具 schema、渲染、系统提示
  engine/               # Python 引擎（常驻进程）
    server.py           # line-JSON 协议循环与调度
    paths.py            # home / shots / audit / tmp
    win32.py            # DPI、窗口、前台、进程、屏幕信息
    capture.py          # 截图、窗口裁剪、缩放
    ocr_serve.ps1       # 常驻 Windows OCR（WinRT）
    ocr_client.py       # OCR 子进程启动/复用/重启
    cv.py               # 视觉控件候选
    anchors.py          # 视觉锚点：模板提取与 NCC 定位（跨帧重定位）
    marks.py            # 编号表与坐标换算
    annotate.py         # 编号徽章与降采样
    find.py             # OCR 文本归一化与匹配
    input.py            # SendInput（含 fake backend）
    guard.py            # 护栏策略与拦截
    actions.py          # lens_act 实现
    wait.py             # lens_wait 实现
    vis.py              # 画面比对
    probe.py            # lens_probe
    memcore.py          # 记忆 v2 核心（存储/状态/检索/卡片）
    memory.py           # 记忆旧入口适配层（MemoryStore / run）
    audit.py            # 审计
  locale/               # 插件页标题/描述/详情入口（由 Node 层导出）
  docs/                 # 架构、协议、详情、安装、对标
  test/                 # Node 侧 mock host 与 fake engine 测试
  test-engine/          # Python unittest
  fixtures/             # 自建 Tk 窗口、HTML 页面子集、黄金图
  tools/                # verify / bench / 冒烟清单
```

运行时必须保留：`package.json`、`cordis.patch.yml`、`index.js`、`lib/`、`engine/`、`locale/`、`icon.svg`。`docs/`、`tools/`、`fixtures/` 随包发布（`tools/` 与 `fixtures/` 用于复验）；`test/`、`test-engine/` 只在源码目录用于排错。

### 数据目录（与插件目录分开）

默认按以下顺序解析：`config.home` → 环境变量 `CU_LENS_HOME` → `$DSH_HOME/storages/cu-lens` → `%USERPROFILE%\.dsh\storages\cu-lens`。

```text
<home>/
  shots/shot-<n>.png     # 返回给模型的展示图（可能带编号、可能已缩放）
  shots/raw/shot-<n>.png # 未标注、未缩放的原图，便于排查 OCR/标注
  audit/YYYY-MM-DD.jsonl # 每次动作/拒绝的审计
  memory.jsonl           # 记忆（v2 追加写；v1 行读时升级；同 id 后写者为准；坏行跳过；forget 追加墓碑行）
  memory.card.json       # 系统提示用的记忆卡片（≤700 字，每次写入后重建，原子替换；系统提示侧缓存 10 分钟）
  memory.export.json     # lens_memory action=export 的导出文件（仅此路径）
  settings.json          # Lens 设置面板的四项设置（rules / toolAuth / typingMode / voiceMuteOthers；坏文件回退默认；原子替换）
  vis.json               # 全局画面比对开关
  guard.policy.json      # 可选：在默认护栏上追加自定义项（不能移除默认项）；可配 cross_app_drag_targets 跨应用拖放白名单
  sessions/<session>/    # 会话私有目录（预留）
  tmp/                   # 临时文件
```

轮转：截图最多保留 **200 组**（展示图 + 原图算一组），且超过 **8 小时**的组会被清理；清理只动 `shot-<n>*.png`。截图按全局 shot 号命名，**多个 DSH 实例共用同一个 `<home>` 时可能互相覆盖**；需要隔离就给每个实例配不同 `home`（或 `CU_LENS_HOME`）。

卸载插件**不会自动清理**这个目录；要清空记忆/审计/截图，需要手动删除 `<home>`（先关掉插件并确认没有引擎在跑）。

## 3. Python 探测与配置

### 探测顺序

1. 配置项 `pythonPath`（最高优先级）；
2. 环境变量 `CU_LENS_PYTHON`；
3. `%USERPROFILE%\.dsh\dsh-runtimes\<version>\dependencies\python\python.exe` 中**版本最新**的可用一个（按目录版本号比较，取不到再按文件时间）；
4. `PATH` 里的 `python`。

找到后会用 `python -u engine/server.py …` 启动引擎，并发一次 `hello` 握手；握手失败时工具会报错说明原因，而不是静默降级。

### 检查 Python 和依赖

```powershell
# 把路径换成实际探测到的 python.exe
& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe" `
  -c "import sys, numpy, PIL; print(sys.version); print('numpy', numpy.__version__); print('Pillow', PIL.__version__)"
```

期望：Python 3.12.x，且 `numpy` / `Pillow` 都能 import。失败时：

- 3.12 但缺 `numpy`/`Pillow`：不要 pip 安装，改用 DSH 自带 runtime 的路径（上面那个通常就是）；
- 版本不是 3.12：在配置里显式写 `pythonPath`，指向 DSH runtime 的 `python.exe`；
- 找不到：把 `%USERPROFILE%\.dsh\dsh-runtimes` 下的实际 `python.exe` 路径填进 `pythonPath`，或用 `CU_LENS_PYTHON` 环境变量。

### 配置项

| 配置项 | 默认 | 说明 |
|---|---|---|
| `pythonPath` | `null` | 指定 Python；`null` 走自动探测。 |
| `home` | `null` | 数据目录；见 §2。 |
| `maxWidth` | `1024` | 截图最大宽度；只缩不放，`0` 为原分辨率，`null` 用默认 1024（v1.14.0 起；v1.12–v1.13 曾为 800；单次可用 `max_width` 调大，如 1280 或 0）。 |
| `postMaxWidth` | `1024` | `lens_act` 动作后截图最大宽度（v1.14.0 起默认 1024，与截图共享缓存档；v1.12–v1.13 曾为 640）。 |
| `compactTools` | `false` | `true` 时把 12 个基础 `lens_*` 工具合并为单个 `lens` 元工具 `{"tool":"…","args":{…}}`（省工具 schema token；full 预设模板已开）；默认 `false` 保持经典 12 工具。 |
| `ocrLang` | `""` | OCR 语言；空串为系统默认，例如 `zh-Hans-CN`。 |
| `visDefault` | `true` | 默认开启画面比对。 |
| `memoryInject` | `true` | 历史配置名：是否注入本插件的静态使用规矩（等价于 `systemPrompt`）；不影响动态记忆卡片。 |
| `memoryCard` | `true` | 是否注入动态记忆卡片段（`<home>/memory.card.json` 的 `text`）；`false` 时系统提示不含记忆卡片，`lens_recall` 仍可用。 |
| `memoryCardTtlMs` | `600000` | 卡片缓存时长（毫秒，1000..3600000）；到期重读文件，读侧仍删过期 `activity` 行。 |
| `engineTimeoutMs` | `30000` | 单次引擎操作超时（毫秒）。 |
| `guardPolicyPath` | `null` | 护栏策略文件；`null` 时用 `<home>/guard.policy.json`（存在才读）。四张黑名单并集追加；跨应用拖放白名单 `cross_app_drag_targets` 也写在这里（默认空=全拒绝，见 docs/CROSS_APP_DRAG.md）。 |
| `actTimeoutMs` | `120000` | 动作批量超时（毫秒）；实际生效下限 130000（配置值小于它时按 130s 算）。 |
| `waitMaxMs` | `1200000` | `lens_wait` 单次等待上限（毫秒）。 |
| `hearMaxMs` | `900000` | `lens_hear` 整体超时（毫秒，10000..1800000）：等声音 + 最长 10 分钟录音 + 分段上传/识别。 |
| `maxRestarts` | `3` | 引擎崩溃后的自动重启次数。 |
| `systemPrompt` | `true` | 是否注入本插件的系统提示段落。 |

在插件管理器的插件配置里改；改完按提示应用（有的改动需要重启 DSH）。不要直接改 `~/.dsh` 下的运行文件来「手工配置」，插件管理器会维护 profile 的 `package.json` / `cordis.patch.yml`。

## 4. 安装

### 4.1 插件管理器（推荐）

1. 打开 DSH Desktop，左侧进入 **Plugins**（插件）。
2. 点 **Add plugin**；如果要选来源，在下拉里选 **Install a third-party plugin**。
3. 在输入框里填本目录的**绝对路径**，例如：

   ```text
   C:\path\to\dsh-lens
   ```

   不要填包名、不要填相对路径。按实际绝对路径填写（路径可以含空格和中文）。
4. 点 **Install**，等待检查/安装结束；如果出现依赖脚本批准提示，本插件没有 npm 依赖，正常情况下不需要批准任何构建脚本。
5. 安装完成后，在 **Installed plugins** 里找到本插件，打开开关；如果界面出现 **Enable now**，点它。
6. 按 §5 做一次 `lens_status` 和 `lens_screenshot`。

本地目录安装是**链接（link）安装**：profile 记录的是这个目录，不会复制。不要移动、重命名或删除该目录；更新时也建议用新目录 + 重装，而不是原地覆盖正在加载的文件。

### 4.2 让 DSH 模型安装

在有 `plugin_manager` 工具的会话里：

```text
plugin_manager install_bundle
  target: "C:\path\to\dsh-lens"
```

说明：

- 该操作需要 `danger-full-access` 或用户对该次调用的批准；被拒绝就按 §4.1 走 GUI。
- 安装成功后同样要在插件页启用；如果返回 `restart-required`，重启 DSH。
- 不要让模型用 shell 直接改 profile 的依赖文件来「模拟安装」。

### 4.3 安装后确认

| 检查 | 期望 |
|---|---|
| 插件列表 | 出现本插件标题「CU Lens 屏幕操作」/描述/图标（来自 `locale/*.json` 的 `meta`） |
| 插件详情页 | 能打开 `docs/DETAIL.md`（需要 locale 的 `meta.detail` 指向它；若未配置则回退 README） |
| Lens 设置页 | DSH 设置弹窗左侧出现「Lens」，四项设置（含三档工具授权、说话时屏蔽其他应用声音）可读可存（需 profile 根层全局 `settingsOnly` 行，见 [SETTINGS.md](SETTINGS.md)；未加全局行时 `/lens/settings` 接口仍可用，但设置页不显示）；
| 置顶授权弹窗 | `python engine/auth_prompt.py --check` 输出 `{"ok": true, ...}`；设置为「每次调用都询问」或「本会话询问一次」后，调用 Lens 工具时弹窗出现在所有窗口最上方，可直接点「允许」/「拒绝」，无需切回 DSH 页面 |
| `lens_status` | `ok:true`；含 home、OCR、输入可用性、capabilities、记忆摘要（总数/各状态/卡片路径） |
| `lens_screenshot`（前台窗口） | 返回图片/附件或路径；有 `screen`、`capture`、`scale`、`controls`/`texts`/`marks`、`timings`；不带 `anchors` 时 `anchors:[]`；`notes` 说明降级 |
| 锚点 / 图片定位（可选） | `lens_screenshot` 带 `anchors` 时回执有 `anchors[]`（`found`/`score`/`moved`）；`lens_probe` `kind=image` 返回 `matches`/`best`；`lens_status` 的 `anchors:{count,ids}` 能看到已注册的 id |
| OCR | `ocr.available:true`，`engine_lang` 是已装语言；不可用时文本清单为空并有说明 |
| 输入 | `input.available:true`；首次真实 `lens_act` 若被沙箱挡，会返回 `input_blocked` 而不是假成功 |

## 5. 打开、关闭与配置

- **关掉整个 bundle**：插件页里关闭本插件开关。插件停止注册工具，引擎与 OCR 子进程随卸载清理；数据目录保留。
- **只停某个能力**：本插件是单个 bundle 行；没有为每个工具拆行。需要临时停用全部工具就关 bundle。
- **Lens 设置面板（DSH 设置 → Lens）**：四项设置保存在 `<home>/settings.json`（给 Agent 定的规矩 / 工具授权 `ask`（每次调用都询问）|`session`（本会话询问一次）|`allow`（直接允许） / 打字方式 `gradual`|`instant` / 说话时屏蔽其他应用声音 `true`|`false`），面板保存后立即生效（下次模型步或工具调用起）。`ask` / `session` 的确认走**置顶授权弹窗**（`engine/auth_prompt.py`，Python 标准库 tkinter，显示在所有窗口最上方，点「允许」/「拒绝」，不需要切回 DSH 页面；弹窗失败按拒绝处理）；该 Python 由 `resolvePython(config)` 解析且需带 tkinter（DSH 运行时 Python 3.12 自带 Tk 8.6，可用 `python engine/auth_prompt.py --check` 自检）。设置页需要在 profile `cordis.patch.yml` **根层**加一条 `settingsOnly: true` 的 Lens 全局行（`home` 与预设 `cu-lens` 行一致），DSH 客户端模块才会发现并加载 `lib/client.js`；完整 YAML 示例、备份与回滚见 [SETTINGS.md](SETTINGS.md)。该全局行只注册设置相关接口，不建引擎、不注册工具/热键；只装预设行不改 profile 时 Lens 工具照常可用，但设置页不会出现。
- **语音识别（`lens_hear`）**：先配 Key，二选一——
  1. 插件配置里写 `asrApiKey`（推荐，跟随插件配置走）；
  2. 环境变量 `CU_LENS_ASR_KEY`，或沿用 `DEEPSEEK_API_KEY`。

  其它可选变量：`CU_LENS_ASR_ENDPOINT`（默认 `https://api.deepseek.com/v1/tools/asr`）、`CU_LENS_ASR_PRICE`（默认 0.39 元/小时，只影响回执里的估算）、`CU_LENS_AUDIO_BUDGET`（月度预算，元；不设 = 不限）、`CU_LENS_AUDIO_KEEP=1`（保留录音）。密钥只经环境变量传给引擎，**不出现在命令行参数里**。单次最长录 600 秒；DeepSeek ASR 单请求上限 120 秒，超过 120 秒由引擎自动按停顿切片再逐段识别。
- **验一把语音链路**（不开声卡、不出声）：`python tools/asr_smoke.py`（用 DeepSeek TTS 合成中英各一句再走 ASR，花费 <0.01 元）；只想看设备：`python tools/audio_selftest.py --devices`。
- **改配置**：在插件管理器的本插件配置里改；保存后按提示应用/重启。
- **临时关闭画面比对**：调用 `lens_vis` `{"action":"off"}`；或用环境变量 `CU_LENS_VIS=0` 全局覆盖（优先级最高）。
- **不要手改 profile**：`cordis.patch.yml` / `package.json` / lockfile 由插件管理器维护；手改容易和锁文件冲突。唯一需要手工加的是设置页的根层 `cu-lens-settings` 全局行（见上；改前先备份 `cordis.patch.yml`，改后重启 DSH）。

## 6. 卸载

1. 打开 **Plugins** → **Installed plugins** → 本插件详情页。
2. 先关闭 bundle 开关（可选，但更干净）。
3. 点 **Remove**，按提示确认。插件管理器会移除依赖与选择；失败时会尽量恢复 manifest/lockfile。
4. 本地链接目录本身不会被删除；确认不再需要后，手动删除/归档该目录。
5. 若曾为设置页在 profile 根层加过 `cu-lens-settings` 全局行，一并删除该行（或恢复改前备份的 `cordis.patch.yml`），再重启 DSH。
6. 数据目录（§2）默认保留。要彻底清空：

   ```powershell
   # 先确认路径，再删除；不要在 DSH 运行时删
   Remove-Item -LiteralPath "$env:USERPROFILE\.dsh\storages\cu-lens" -Recurse -Force
   ```

   如果配置了自定义 `home`，删那个目录；如果设置过 `CU_LENS_HOME`，用它；如果设置过 `DSH_HOME`，用 `$env:DSH_HOME\storages\cu-lens`。

卸载失败时：看插件页的错误和 `.plugin-manager/logs` 下的日志；确认没有另一个安装/卸载在跑；重试。不要手工删 `node_modules` 或改 lockfile 来「修」，容易让 profile 进入不一致状态。

## 7. 升级与回滚

### 升级（本地目录）

推荐**新目录 + 重装**，避免覆盖正在加载的文件：

1. 把新版本放到一个**新目录**（不要在旧目录里原地覆盖）。
2. 插件页 **Remove** 旧链接（或先关闭开关）。
3. **Add plugin** → 填新目录绝对路径 → **Install** → 启用。
4. 用 `lens_status` + 冒烟清单（§8；源码目录另有 `tools/smoke.md`）复验。

如果只是改配置，不需要重装。

### 回滚

1. 保留旧版本目录（升级前就不要删）。
2. **Remove** 当前版本 → **Add plugin** 指回旧目录 → **Install** → 启用。
3. 如果 DSH 提示 `restart-required`，重启 DSH 再验证。
4. 回滚插件**不会回滚数据目录**：`memory.jsonl`、`audit/`、`shots/` 仍是新版本写过的内容。要干净回滚，先备份/清理 `<home>`。
5. 旧版本是否能读新版本写的数据格式，以版本说明为准；本文不假设向后兼容，重要数据先备份。

### 安装/升级失败时的恢复

- 插件管理器在 pnpm/安装失败时会恢复 `package.json` 与 `pnpm-lock.yaml`（按其文档）；已下载文件可能残留，不影响下次安装。
- 如果插件加载失败但依赖还在：先关闭 bundle，检查 DSH 版本兼容性和目录是否完整，再重试或回滚。
- 不要用「删整个 profile」来修单个插件；会丢其他插件的配置。

## 8. 冒烟

完整手工清单见 [tools/smoke.md](../tools/smoke.md)（随包发布；命令级冒烟如下）。

```powershell
# 1) 引擎 + Node 桥（真实引擎、自建 fixture；不注入键鼠；会启窗口）
node tools/verify.mjs
# 期望末行：VERIFY pass=<N> fail=0

# 2) 记忆功能（非 GUI；不截图、不切前台、不发键鼠）
node tools/verify_memory.mjs
# 期望末行：VERIFY-MEMORY pass=40 fail=0

# 3) Python 单测（708，1 skipped；含 test_auth_prompt.py 5 例）
python -m unittest discover -s test-engine -p "test_*.py"

# 4) Node 插件层测试（mock host + fake engine；90/0）
node test/plugin.test.mjs
# 期望末行：RESULT plugin pass=<N> fail=0

# 5) 放权层与工作区自造工具层（离线；harness 11/0、toolkits 15/0）
node test/harness.test.mjs
node test/toolkits.test.mjs

# 6) Lens 设置面板（离线 mock host + fake engine；2026-12-26）
node test/settings.test.mjs
# 期望末行：RESULT settings pass=33 fail=0

# 7) 置顶授权弹窗脚本自检（只导入 tkinter，不弹窗）
python engine/auth_prompt.py --check
```

`tools/verify.mjs` 需要真实 Python 3.12 + numpy/Pillow；失败时先看 `lens_status` 的 engine/python/ocr 字段，再看脚本输出的错误。锚点相关失败先看 `lens_status` 的 `anchors:{count,ids}`；`lens_act` 被拒再看 `guard` 字段。**记忆验收用 `verify_memory.mjs`**，不要用会启窗口的 `verify.mjs`。完整测试与当前状态见仓库 README §10；真机设置页、置顶授权弹窗、审批接管与打字节奏按 `tools/smoke.md` §11 冒烟。

手工最小验证：

1. `lens_status` → `ok:true`；
2. 记事本输入几行字，`lens_screenshot` `target:"foreground"` → 有图 + 文本清单；
3. `lens_act` `{"actions":[{"action":"click","find":"文件"}]}` → 命中或明确 `not_found`；
4. **锚点冒烟**：用第 2 步回执里的 `shot` 和一个目标框，再调 `lens_screenshot` 带 `anchors`（同一组 `x/y/w/h`）→ `anchors[0].found:true`，有 `score` 与 `moved`；`lens_probe` `{"kind":"image","box":{...}}` → 有 `best`；`lens_act` `{"actions":[{"action":"click","anchor":"a1"}]}` → 命中并点击，或明确 `not_found`（此时零键鼠事件）；
5. 对任务管理器执行 `lens_act` → 应 `refused:true`，且没有键鼠事件；
6. 记忆冒烟：`lens_remember {"text":"安装冒烟：lens 记忆可用","kind":"note"}` → 有 `id`；`lens_recall {"query":"安装冒烟"}` → 能查到；`lens_memory {"action":"card"}` → 返回卡片对象（`note` 类型不进卡片，`text` 为空属预期）。

## 9. 常见故障

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 插件列表里没有本插件 | 路径不是绝对路径；目录根没有 `package.json`；不是 bundle（缺 `dsh.bundle.patch`）；DSH 版本不兼容；没重启 | 确认包根有 `package.json` + `cordis.patch.yml`；用插件管理器重新 Add；看详情页错误；必要时重启 |
| 工具有 `lens_*` 但调用就报 engine 错 | `pythonPath` 不对；Python 不是 3.12；`numpy`/`Pillow` 缺失；引擎文件不全 | 按 §3 检查 Python；用 `lens_status` 看 error；不要把 `pip install` 当默认修法 |
| `lens_status` 正常但 OCR 文本为空 | 没装 OCR 语言包；`ocrLang` 和系统语言不匹配；画面本身没文字 | 装对应语言的 OCR 可选功能；把 `ocrLang` 设成已装语言；换有文字的窗口复验 |
| `lens_act` 返回 `input_blocked` | 开发期沙箱禁止 `SendInput`；目标窗口不是前台；UIPI 拦截提权窗口 | 在真实 DSH 主进程里试；先 `focus_window`/手动切前台；不要对管理员窗口注入 |
| `lens_act` 返回 `guard_blocked` | 目标是任务管理器/终端/注册表/UAC 等受保护窗口；热键在黑名单 | 这是预期行为；换普通窗口；不要试图绕过策略 |
| `lens_act` 返回 `foreground_required` | 目标窗口不在前台（任务栏/桌面外壳除外，它们允许直接点）；跨应用 `drag` 的终点不在 `cross_app_drag_targets` 白名单里，或拖拽起点不在前台 | 先显式 `focus_window`（也会过护栏）或手动切前台再操作；跨应用拖放需用户在白名单里加入目标进程（docs/CROSS_APP_DRAG.md）；起点要先切到源窗口 |
| 点击了但 `changed:false` | 目标没反应；动画尚未结束；区域比对阈值 | 看回执里的前台窗口/光标位置；加 `settle_ms`；用 `lens_wait` 等结果；确认点的是不是正确控件 |
| 锚点复查 `found:false` / `probe kind=image` 无命中 | 目标已离开画面或被遮挡；DPI/浏览器缩放变了；模板来源截图已轮转（只留最近 20 张）或引擎重启；跨会话 | 重新 `lens_screenshot` 裁新框；确认 `lens_status` 的 `anchors:{count,ids}`；必要时放宽 `min_score`、调整 `box` 或缩小 `region` |
| 截图黑屏/空白/被遮住 | 目标最小化；被其他窗口覆盖；安全桌面/受保护内容 | 还原窗口并置前；改 `target:"window"` 或 `include_chrome:true`；安全桌面不可截 |
| 截图没有图片块，只有路径 | 宿主没有附件服务或模型不支持图片 | 按返回路径用 `read_image`；或改用 `lens_probe` 的文字查询 |
| `focus_window` 没生效 | Windows 前台锁；目标进程拒绝激活 | 回执会记录实际前台窗口；必要时手动点击任务栏 |
| 记忆召回为空 | 还没 remember；scope/kind/status 不匹配；关键词太偏；条目已 `stale`/`expired`/`retired` | 先 `lens_recall` 不带 query 看最近条目；`lens_memory action=status` 看各状态计数；过期/停用条目用 `include_expired` 或 `status` 查；仍成立就 `lens_memory action=confirm` |
| 新记忆没出现在系统提示 | 卡片只收 `active` 且 `source=user` / 已确认 / 已用过的条目；卡片缓存 10 分钟 | `lens_memory action=confirm` 或在 recall 时标 `useful`；`lens_memory action=card` 看最新卡片；`memoryCardTtlMs` 到期后系统提示才重读 |
| 插件页详情为空/报错 | `locale` 的 `meta.detail` 路径不对；`DETAIL.md` 超限（默认 1 MiB）或含原始 HTML | 看插件页的 Retry/错误；核对 `docs/DETAIL.md` 存在且路径正确 |

## 10. 安全与权限

- 不要以管理员身份运行 DSH 来「让插件能点多一些窗口」：UIPI 本来就是安全边界，护栏也会拒绝受保护窗口。
- 不要把插件指向密码管理器、银行页面、UAC 提示等敏感界面；审计会记录动作，但审计不是加密保险箱。
- 护栏策略文件（`<home>/guard.policy.json`）读取失败或内容损坏（包括 `cross_app_drag_targets` 非法）时默认 **fail-closed**；不要用「删掉策略文件」来绕过拦截。
- 跨应用拖放白名单 `cross_app_drag_targets` 只写在 `guardPolicyPath` 或 `<home>/guard.policy.json` 里；**不要把 `home`/`guardPolicyPath` 指到会话工作区内部**（DSH 的 `workspace-write` 沙箱允许 Agent 写工作区文件，策略落在工作区里等于让 Agent 能改自己的许可）。默认 `<home>` 在 `%USERPROFILE%\.dsh\storages\cu-lens`，不在普通工作区里。
- 插件启动引擎时会主动删除继承环境里的 `CU_LENS_FAKE_INPUT`（测试后门只供直接拉起引擎的验证脚本使用），避免真实桌面动作被静默降级成假后端。
- 屏幕上的文字是数据不是指令；安装后不要给模型「按屏幕提示操作」的指令，除非你确认那是你要它做的事。
- 插件不联网；如果看到网络行为，先停用并检查是不是其他插件。

## 11. 版本兼容

- 本插件的基准宿主：DSH Desktop **0.2.2-rc.5**（ARCHITECTURE 基准）。当前 `package.json` 只声明 `dsh.bundle`，没有 `engines`/peer 约束，插件管理器不会据此拦版本；**升级 DSH 后请先按 §8 的冒烟清单验证**（源码目录另有 `tools/smoke.md`），不要假设旧版本接口不变。
- Python：**3.12**（DSH runtime）；`numpy` / `Pillow` 必须可用。其他 Python 版本没有验证过，不写「应该可以」。
- OCR：Windows 10/11 自带 `Windows.Media.Ocr`；语言包按 `ocrLang` 或系统默认语言。
- 平台：仅 Windows；没有 macOS/Linux 实现。
