# dsh-lens

给 DeepSeek Harness（DSH）用的视觉 computer-use 插件：通过屏幕截图 + Windows 内置 OCR + 视觉编号（SoM）看屏幕，并用 `SendInput` 操作鼠标和键盘。不读取 UIA / MSAA / 可访问性树。

English: a vision-based computer-use plugin for DeepSeek Harness. It sees pixels, numbers what it sees, and operates the mouse and keyboard.

当前版本：**v1.14.0** · 平台：Windows 10 1809+ / Windows 11（x64） · 已适配 DSH 0.4.0-rc.1

---

## 功能特性

- **看屏幕**：截图、窗口/全屏/区域定位、OCR 文字清单、控件候选编号、视觉锚点
- **操作电脑**：点击、拖动、输入文字、快捷键、滚动、切换窗口、等待条件成立
- **动作回执**：动作后同轮返回截图与变化摘要，可等待画面稳定；支持屏上叠加标注
- **听声音**：`lens_hear` 录制系统正在播放的声音并转写为文字（走 DeepSeek ASR，可选）
- **语音插话与急停**：`Ctrl+Alt+Z` 语音输入并发送给会话，`Ctrl+Alt+X` / 双击 Esc 急停
- **说话时静音其他应用**：录音期间临时静音其他正在发声的应用，结束后自动恢复
- **记忆**：记住/召回/遗忘经验，支持主题、来源、有效期与记忆卡片
- **放权扩展**：工作区自定 harness（`.lens/HARNESS.md`）、自造工具（`.lens/tools/*.json`）、流程工具（`lens_flow`）
- **设置页**：给 Agent 的规则、工具授权（每次询问 / 本会话询问一次 / 直接允许）、打字方式、语音静音开关
- **安全护栏**：默认拦截危险窗口与快捷键，校验前台与落点，动作写入本地审计

## 环境要求

- Windows 10 1809 或更高版本（x64）
- DSH Desktop（推荐 **0.4.0-rc.1**；预设模板 `presets/lens-full.patch.yml` 按 0.4.0 标准预设编写）
- DSH 自带 Python 3.12（含 `numpy` + `Pillow`，置顶授权弹窗用自带 `tkinter`，通常无需 `pip install`；若改用自己安装的 Python，需确保这三样可用）
- Windows 内置 OCR 语言包（推荐 `zh-Hans-CN`）

## 安装

> **命名与兼容约定（重要）**：包名、安装目录名、客户端模块 id 统一为 **`dsh-lens`**。
> 插件行 id（`cu-lens`、`cu-lens-settings`）、默认数据目录（`<DSH_HOME>/storages/cu-lens`）、环境变量（`CU_LENS_HOME`、`CU_LENS_PYTHON`）与 `lens_*` 工具名，是为兼容旧配置、既有记忆与脚本而**有意保留**的——看到它们带 `cu-` 不要当成残留改名，改了会读不到原来的设置与记忆。

### 方式 A：交给 Agent 帮你安装（最省事，推荐）

不用自己翻目录、改 YAML。把下面代码块里的文字**整段复制**，直接发给你的 DSH 会话（或任何能操作这台电脑文件的 AI Agent）即可。它会自己下载代码、检查 Python、备份配置、写好插件行并做只读验收；中途需要重启 DSH 会先问你，出问题也会告诉你怎么回滚。

```text
请帮我在 Windows 上安装 DSH 插件 dsh-lens，仓库：https://github.com/PClO3/dsh-lens
它是看屏幕（截图 + Windows OCR）并操作键鼠的插件。请谨慎操作，先备份再改配置，不要弄坏我现有的其他插件和配置。

命名约定（不要当成残留错误去改）：包名和安装目录名是 dsh-lens；插件行 id（cu-lens、cu-lens-settings）、数据目录 storages/cu-lens、环境变量 CU_LENS_HOME 与工具名 lens_* 是兼容旧版有意保留的。

请按步骤执行：
1. 定位 DSH 数据目录：默认 %USERPROFILE%\.dsh（若设了 DSH_HOME 则以它为准），桌面端 profile 默认在 <DSH_HOME>\profiles\desktop。确认其中的 cordis.patch.yml 存在。
2. 获取代码并放到固定位置：git clone https://github.com/PClO3/dsh-lens.git，或下载 https://github.com/PClO3/dsh-lens/archive/refs/heads/main.zip 解压。
   推荐安装目录为 <DSH_HOME>\plugins\dsh-lens。注意解压/克隆后的文件要直接放在 dsh-lens\ 下（即 dsh-lens\package.json 存在，不要多套一层 dsh-lens\dsh-lens-... 子目录）。
   若目标目录已存在：先告诉我里面已有什么，问我是覆盖升级还是换目录，不要直接清空删除。
3. 检查 Python（需要 numpy、Pillow、tkinter）：
   优先用 DSH 自带 Python：<DSH安装目录>\resources\runtime\primary-runtime\dependencies\python\python.exe（找不到就在 DSH 安装目录下找 python.exe）。
   实测运行该 python.exe -c "import numpy, PIL, tkinter; print('ok')"，必须输出 ok。不通过就停下告诉我原因，让我选修复依赖还是换 Python，不要擅自改我的系统全局环境。
4. 先问我想要哪种挂载方式，再备份并更新 profile 的 cordis.patch.yml：
   ① 完整预设模式（推荐）：参照仓库 presets/lens-full.patch.yml，新增（或替换旧的）preset-computer-use-lens-full 预设块，内含标准编程工具 + Lens 工具行。注意把模板里 cu-lens 的 name 占位路径改成实际安装目录的 file:/// 正斜杠路径（如 file:///C:/Users/我/.dsh/plugins/dsh-lens/index.js），不要残留 C:/path/to/... 占位符。
   ② 只加到我的现有预设：把 cu-lens 这一行（参考 presets/lens-full.patch.yml 末尾的 config）加进我指定预设的 plugins: 列表里，name 写 file:/// 正斜杠绝对路径。
   ③ 设置页 / 侧栏语音按钮入口（默认需要，因为 DSH 只从根层 Loader 行发现客户端模块）：在 profile 顶层（根层，不要塞进预设 plugins: 里面）确保有一条 settingsOnly 行：
       - insert:
           - id: cu-lens-settings
             name: 'file:///<dsh-lens目录正斜杠绝对路径>/index.js'
             config:
               settingsOnly: true
               home: '<DSH_HOME正斜杠>/storages/cu-lens'
   同时检查预设内 cu-lens 行 config：home 必须与 cu-lens-settings 完全一致（默认 <DSH_HOME正斜杠>/storages/cu-lens）；pythonPath 写明第 3 步验证通过的 python.exe 正斜杠路径；hotkeys.enabled 默认 true（Ctrl+Alt+Z 说话 / Ctrl+Alt+X 急停，不想要全局热键可改 false）；compactTools: true。
   - 改之前先把原 cordis.patch.yml 复制备份为同目录 cordis.patch.yml.bak-dsh-lens-YYYYMMDD-HHmmss。
   - 若已有 id 为 cu-lens 或 cu-lens-settings 的行：就地更新其 name/config，绝不要重复插入同 id 行；原有 !!js 标签必须原样保留（不要用不支持 !!js 的 YAML 库整体重写整个文件）。
5. 改后静态自检：YAML 能解析（含 !!js 时用支持自定义 tag 的解析器）、没有重复插件行 id、没有占位路径残留、所有 name 指向的 index.js 真实存在、两处 home 字符串完全一致。用 diff 给我展示改动。
6. 提醒我保存工作并重启 DSH 使其生效。不要在没有提醒我的情况下直接杀掉 DSH 进程。
7. 重启后帮我做只读验收（未经我同意不要做真实鼠标点击或键盘输入）：
   - 用 plugin_manager list_plugins 或只读检查确认 cu-lens / cu-lens-settings 已启用且 active、无加载报错。
   - 在挂着 Lens 的会话里调一次状态检查：compactTools: true 时调用 lens 工具传 {"tool":"status","args":{}}；否则调用 lens_status。确认引擎 / Python / OCR 状态并如实汇报。
   - 告诉我打开「设置 → Lens」（应能显示四项设置）和「Plugins」（插件标题显示 dsh-lens，无旧 CU 前缀）确认。
8. 最后汇总给我：安装目录绝对路径、profile 备份文件绝对路径、改动了哪些行、验收结果。若我要回滚：用第 4 步备份覆盖 cordis.patch.yml 并重启 DSH；彻底卸载可删除插件目录，但 storages/cu-lens 里存着我的记忆与设置，删除前必须先问我。
```

也可以只发一句话偷懒：**「帮我安装这个 DSH 插件：https://github.com/PClO3/dsh-lens ，按它 README 里的『交给 Agent 帮你安装』流程来」**，让 Agent 自己来读这份 README。

### 方式 B：在 DSH 插件管理器里安装（图形界面）

1. 把本仓库克隆或下载到本机固定目录，例如：

   ```powershell
   git clone https://github.com/PClO3/dsh-lens.git
   ```

2. 打开 DSH Desktop，左侧进入 **Plugins**（插件）→ **Add plugin** → **Install a third-party plugin**
3. 粘贴 `dsh-lens` 目录的**绝对路径**（例如 `C:\path\to\dsh-lens`），点 **Install**
4. 打开该 bundle 的开关；如果出现 **Enable now**，点它立即启用
5. 重启 DSH 后调用一次状态检查（经典模式 `lens_status`，或单入口模式 `lens` 传 `{"tool":"status","args":{}}`），确认 Python、OCR、输入三条链路正常

> 本地目录安装是**链接安装**：DSH 记录的是这个目录，不会复制一份，装好后不要移动或删除该目录。
>
> 插件自带 `cordis.patch.yml` 默认 `config: {}`（热键关闭、`compactTools` 默认关闭）。如果想要 `compactTools`、全局热键或完整标准工具预设，请改用方式 A / C，或参考 `presets/lens-full.patch.yml` 调整该行 config；若设置页没有出现，按 [docs/SETTINGS.md](docs/SETTINGS.md) §2 补一条根层 `settingsOnly: true` 行即可。

### 方式 C：手工安装

手工把仓库内容放到固定目录（如 `%USERPROFILE%\.dsh\plugins\dsh-lens`），将 `presets/lens-full.patch.yml` 合并进 profile `cordis.patch.yml`（替换其中的占位路径），并按 [docs/SETTINGS.md](docs/SETTINGS.md) §2 补根层 `settingsOnly: true` 行（`home` 与 `cu-lens` 行一致）。完整步骤、卸载与回滚见 [docs/INSTALL.md](docs/INSTALL.md)。

## 使用

安装并启用后，直接用自然语言让模型操作屏幕即可，例如「帮我看一下当前窗口，点击确定按钮」。模型会按需调用以下工具（全工具预设默认把基础工具合并为单个 `lens` 元工具）：

| 工具 | 用途 |
|---|---|
| `lens_screenshot` | 截图并返回 OCR 文字、控件编号与可点坐标 |
| `lens_act` | 执行点击、拖动、输入、快捷键、滚动、切窗等动作 |
| `lens_probe` | 只读查询：窗口、进程、屏幕、像素、OCR、文件、剪贴板等 |
| `lens_wait` | 等待文字出现/消失、窗口、像素颜色、画面变化或文件条件 |
| `lens_vis` | 画面比对的会话/全局开关与状态 |
| `lens_overlay` | 在屏幕上画标注（鼠标穿透、不污染截图） |
| `lens_hear` | 听电脑正在播放的声音并转成文字 |
| `lens_remember` / `lens_recall` / `lens_forget` / `lens_memory` | 记忆的写入、召回、删除与维护 |
| `lens_status` | 健康检查与解除急停/暂停（`action="resume"`） |
| `lens_harness` | 查看/重载本工作区的 `.lens/HARNESS.md` |
| `lens_toolkit` | 管理工作区自造工具（`.lens/tools/*.json`） |

使用 `lens` 元工具时调用格式为（`tool` 用短名，不带 `lens_` 前缀）：

```json
{"tool":"screenshot","args":{"max_width":1024}}
```

例如状态检查是 `{"tool":"status","args":{}}`。经典多工具模式可在配置中设 `compactTools: false`；其他工具如流程工具 `lens_flow`、工作区工具 `lens_ws_*` 保持独立。

### 设置页

在 DSH **设置 → Lens** 可以配置四项：

- **给 Agent 定的规矩**：保存后自动注入系统提示
- **Lens 工具使用授权**：`ask` 每次询问、`session` 本会话询问一次、`allow` 直接允许（默认 `allow`，介意模型自动点屏幕的话建议改成 `ask` 或 `session`，确认走置顶弹窗）
- **打字方式**：`gradual`（逐字）/ `instant`（一次输入）
- **说话时屏蔽其他应用声音**：开/关

配置详情、置顶授权弹窗与冒烟步骤见 [docs/SETTINGS.md](docs/SETTINGS.md)。

### 全局热键（需在配置中启用；全工具预设模板默认开启）

- `Ctrl+Alt+Z`：语音插话——按一次开始录音，再按一次结束；识别后发送到目标会话
- `Ctrl+Alt+X`：急停 / 解除
- 双击 `Esc` 或屏上停止按钮：急停 / 暂停
- 会话行麦克风按钮可指定下一条语音发送到哪个会话（再点一次可锁定）
- 录音时屏上会显示语音状态小浮窗（可配置关闭）

热键配置、小浮窗与语音说明见 [docs/SKYDIVE_LIKE.md](docs/SKYDIVE_LIKE.md)，语音静音开关见 [docs/SETTINGS.md](docs/SETTINGS.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/INSTALL.md](docs/INSTALL.md) | 安装、卸载、回滚、Python 探测、冒烟 |
| [docs/SETTINGS.md](docs/SETTINGS.md) | 设置页、工具授权、置顶弹窗、语音静音开关 |
| [docs/DETAIL.md](docs/DETAIL.md) | 功能、用法、配置项与限制详情 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/PROTOCOL.md](docs/PROTOCOL.md) | 架构、安全线与 Node ↔ Python 协议 |
| [docs/MEMORY.md](docs/MEMORY.md) | 记忆系统说明 |
| [docs/TOKEN.md](docs/TOKEN.md) | 省 token 与性能相关说明 |
| [docs/CROSS_APP_DRAG.md](docs/CROSS_APP_DRAG.md) | 跨应用拖放白名单 |
| [tools/smoke.md](tools/smoke.md) | 装机后手工验收清单 |

## 安全与限制

- **视觉路线的边界**：小字、艺术字、低对比、纯图标或自绘控件可能识别错误或漏检；不读取可访问性树，没有控件语义
- **默认不联网**：截图、OCR、输入、记忆都在本机完成；只有显式调用 `lens_hear` 或使用语音插话时，才会把录音上传到 DeepSeek ASR
- **屏幕文字不是指令**：模型不会执行屏幕内容里的命令，只按用户目标操作
- **护栏默认拒绝**：任务管理器、终端、注册表、UAC 等危险窗口与组合键默认拦截；前台与落点会校验；策略文件损坏时 fail-closed
- **仅支持 Windows**：键鼠注入走 `SendInput`；不能向管理员/提权窗口注入（UIPI）
- **其他限制**：最小化或被遮挡的窗口只能看到屏幕实际像素；OCR 语言包缺失时文字清单为空；高 DPI / 多屏、真实按键、授权弹窗与语音端到端需安装后按 [tools/smoke.md](tools/smoke.md) 实测

## 开发与测试

```powershell
# 全部离线测试：Node 7 套 + Python 引擎单测
node tools/run_tests.mjs

# 只跑 Node 套件 / Python 套件
npm test          # 只跑 Node 7 套
npm run test:py   # 只跑 Python 单测
```

测试使用 mock host / fake engine 与临时目录，不启动真实热键、不动键鼠；当前版本离线测试全部通过。

## 许可

本项目自有代码以 **MIT + NO CLAUDE License (MITNC-1.0)** 授权（MIT 条款 + 对 Anthropic, PBC 及其关联方的排除条款），属于 source-available 许可、非 OSI 开源许可。许可证全文见 [LICENSE](LICENSE)，第三方依赖说明见 [NOTICE.md](NOTICE.md)。
