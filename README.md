# dsh-lens

给 DeepSeek Harness（DSH）用的视觉 computer-use 插件：通过屏幕截图 + Windows 内置 OCR + 视觉编号（SoM）看屏幕，并用 `SendInput` 操作鼠标和键盘。不读取 UIA / MSAA / 可访问性树。

English: a vision-based computer-use plugin for DeepSeek Harness. It sees pixels, numbers what it sees, and operates the mouse and keyboard.

当前版本：**v1.14.0** · 平台：Windows 10 1809+ / Windows 11（x64）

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
- DSH Desktop（基准 0.2.2-rc.5）
- DSH 自带 Python 3.12（含 `numpy` + `Pillow`，无需 `pip install`）
- Windows 内置 OCR 语言包（推荐 `zh-Hans-CN`）

## 安装

### 方式 A：在 DSH 插件管理器里安装（推荐）

1. 把本仓库克隆或下载到本机固定目录，例如：

   ```powershell
   git clone https://github.com/PClO3/dsh-lens.git
   ```

2. 打开 DSH Desktop，左侧进入 **Plugins**（插件）→ **Add plugin** → **Install a third-party plugin**
3. 粘贴 `dsh-lens` 目录的**绝对路径**（例如 `C:\path\to\dsh-lens`），点 **Install**
4. 打开该 bundle 的开关；如果出现 **Enable now**，点它立即启用
5. 重启 DSH 后调用一次 `lens_status`，确认 Python、OCR、输入三条链路正常

> 本地目录安装是**链接安装**：DSH 记录的是这个目录，不会复制一份，装好后不要移动或删除该目录。

### 方式 B：让 DSH 模型安装

有 `plugin_manager` 工具的会话里，让模型调用：

```text
plugin_manager install_bundle，target = 本目录绝对路径
```

这个操作需要 `danger-full-access` 或用户对该次调用的批准；没有权限时会被拒绝，按方式 A 手动安装。

### 方式 C：手工安装

见 [docs/INSTALL.md](docs/INSTALL.md)。不建议手改 profile 的 `cordis.patch.yml`，安装、启用和卸载交给插件管理器。

> **可选配置**：全局热键默认关闭，可在插件配置里开启（模板 `presets/lens-full.patch.yml` 已带）：
>
> ```yaml
> config:
>   hotkeys:
>     enabled: true
>     talk: Ctrl+Alt+Z
>     panic: Ctrl+Alt+X
> ```
>
> 设置页需要在 profile 根层加一条 `settingsOnly: true` 的全局行，具体示例见 [docs/SETTINGS.md](docs/SETTINGS.md)。只装插件不配这两项时，Lens 工具仍然可用。

## 使用

安装并启用后，直接用自然语言让模型操作屏幕即可，例如「帮我看一下当前窗口，点击确定按钮」。模型会按需调用以下工具（全工具预设默认把 12 个基础工具合并为单个 `lens` 元工具）：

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

使用 `lens` 元工具时调用格式为：

```json
{"tool":"screenshot","args":{"max_width":1024}}
```

经典 12 工具模式仍是代码默认，可在配置中设 `compactTools: false`；其他工具如流程工具 `lens_flow`、工作区工具 `lens_ws_*` 保持独立。

### 设置页

在 DSH **设置 → Lens** 可以配置四项：

- **给 Agent 定的规矩**：保存后自动注入系统提示
- **Lens 工具使用授权**：`ask` 每次询问、`session` 本会话询问一次、`allow` 直接允许
- **打字方式**：`gradual`（逐字）/ `instant`（一次输入）
- **说话时屏蔽其他应用声音**：开/关

配置详情、置顶授权弹窗与冒烟步骤见 [docs/SETTINGS.md](docs/SETTINGS.md)。

### 全局热键（默认关闭，需在配置中启用）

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
