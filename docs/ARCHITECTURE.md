# dsh-cu-lens · 架构与规格（v1）

> 独立实现：与 `dsh-cu-n1`（UIA 路线）**能力对标、实现路线不同**。
> 本文件是权威规格。实现前必须读完；与代码冲突时先停下、报告，不要擅自改接口。

## 0. 一句话

`dsh-cu-lens` 是一个 DSH Host 插件：给模型「看屏幕 + 动键鼠」的手脚。
**不使用 UIA / MSAA / 可访问性树**。看，靠像素：全分辨率截图 + Windows 内置 OCR（WinRT `Windows.Media.Ocr`）+ 经典 CV 控件候选；
动，靠 `SendInput`。用「视觉编号（SoM）」和「按名字找文字」解决模型点不准的问题。

## 1. 硬约束

- 开发与测试只在仓库目录与自建 fixture 内进行；不在测试中改动真实用户环境。
- **零第三方下载**：运行时只依赖 DSH 自带 Python 的 `numpy`/`Pillow` 与 Windows 自带 OCR/`System.Drawing`。不得 `pip install`、不得 npm 装包。
- 不碰真实桌面：开发期测试只对自建窗口（Tk fixture / 自起 Edge 实例）做事。
- 不读 `dsh-cu-n1` 的实现源码（路线隔离）；可以参考它的**能力清单**（已抄进本文件 §3）。

## 2. 方法（与 UIA 路线的差异）

| 维度 | dsh-cu-n1（对面） | dsh-cu-lens（本实现） |
|---|---|---|
| 看得见什么 | UIA 树枚举的可交互元素 | 像素截图 + OCR 词/行 + CV 控件矩形 |
| 编号来源 | 可访问性元素中心 | OCR 行/词中心 + CV 候选框中心 |
| 按名字点 | UIA `Name` 匹配 | OCR 文本归一化匹配（去空格/大小写/全半角），词级拼框 |
| 窗口信息 | UIA 窗口元素 | Win32 `EnumWindows`/`GetWindowRect`（只用于定位，不用于枚举子控件） |
| 输入 | SendInput（含 UIA 点命中预检） | SendInput + 光标回读自检（无预检） |
| 天然短板 | Web/自绘窗口枚举不到；沙箱里树被压缩 | 纯图标、无文字控件；OCR 小字/艺术字误差 |
| 天然优势 | 语义精确、可枚举后台/视口外元素 | 所见即所得、跨框架统一、不受 UIA 沙箱影响 |

## 3. 能力对标

> 工具注册名统一 `lens_*`（`lens_screenshot / lens_act / lens_probe / lens_wait / lens_vis / lens_remember / lens_recall / lens_forget / lens_memory / lens_status`，共 10 个），
> 与已装的 dsh-cu-n1 的 `cu_*` 不撞名。下面按能力称呼。

1. `cu_screenshot`：截当前前台窗口（默认）或全屏 / 指定窗口；回传 PNG 给模型（走 DSH attachments 服务，同内置 `read_image` 机制）；可选叠加视觉编号徽章；返回控件清单 + 文本清单；支持 `maxWidth` 降采样并如实告知缩放比；附件服务缺失时退化为给路径。
2. `cu_act`：单动作或批量（≤20）：`click / double_click / right_click / move / drag / type / key / scroll / focus_window`；目标可用 `mark:N`（编号）、`find:"文字"`（按名字找）、`x/y`（屏幕物理坐标）、`ix/iy`（最近一张图的图内坐标）、`image:{box}`（按外观在当前帧重定位后点击）、`anchor:"a1"`（复用 see 注册的视觉锚点）；中文/长文本按词块真实注入（默认 swift 约 90 字/秒；pace=turbo 更快但可能丢字）；点击后回执（是否变化、命中目标、前台窗口、光标位置）；可带 `expect` 条件；护栏拦截；批量遇错语义明确。
3. `cu_probe`：只读、不回图：`windows / processes / screen / pixel / pixel_region / ocr / find / controls / image / file / dir / clipboard / status`（`image` = 模板在当前帧的多尺度定位）。
4. `cu_wait`：等条件：`text`（出现/消失）、`window`（出现/消失/标题含）、`pixel`（某点颜色）/`change`（区域变化）、`file`（出现/消失）、`time`、`stable`（画面静止）；`timeout_ms` 必填、引擎内轮询、超时返回 `ok:false` 不抛错。
5. `cu_vis`：画面比对的会话/全局开关 + 状态；优先级 `env CU_LENS_VIS > session > global > default(on)`。
6. 记忆（Lens Memory v2.1）：`lens_remember / lens_recall / lens_forget` + `lens_memory`（第 10 个工具，`status/maintain/confirm/retire/card/export`）。8 种 kind + TTL，状态读时推导（`active/stale/expired/retired`），`valid_from` 可写事实起点（默认=创建时间）、`valid_until` 硬过期，`activity` 硬过期、`topic` 自动取代、`confirm` 续期；`lens_recall.limit` 1..100（Node 与引擎一致）；卡片 `<home>/memory.card.json`（≤700 字，只收 active 且可信条目）注入系统提示，10 分钟缓存 + 读侧删过期 activity，卡片 `generated` 超过 30 天的 activity 行不再注入。
7. 护栏：危险窗口/进程拒绝；热键黑名单（默认项不可移除，策略只追加）；落点前台校验（系统外壳表面是显式例外，`move` 只查坐标）；策略加载失败 fail-closed；拒绝要说明原因、不碰键鼠。
8. 审计：每次动作 JSONL（含拒绝、耗时、目标、变化）；截图/临时文件有上限与轮转。
9. 视觉锚点（差异化能力）：`see.anchors` 记住目标外观（模板 = 上一张原图裁块），跨帧单尺度 ROI 重定位，回 `found/score/moved` 并注册为 `anchor`；用于纯图标/无文字控件、列表顺序变化、轻微布局位移的目标。`probe kind=image` 可多尺度只读搜索；`act` 支持 `image`/`anchor` 目标（同会话、仍走落点预检）。
10. 文档 / 安装 / 冒烟 / 自测。

## 4. 目录结构（固定）

```
dsh-cu-lens/
  package.json  cordis.patch.yml  index.js  icon.svg
  lib/            # Node 层：config / bridge / tools 定义 / 渲染 / 记忆注入
  engine/         # Python 引擎（常驻进程，line-JSON）
    server.py     # 入口 + 协议循环 + 调度 + 冷/热共用截图分析管线
    hotcache.py   # 后台热缓存/预计算：逐像素校验、单槽分析、命中物化新 shot
    paths.py      # home/临时目录/审计路径
    win32.py      # DPI、窗口枚举、前台、矩形、进程名、screen 信息
    capture.py    # 截图（ctypes GDI BitBlt 快路径 + PIL 回退），client/整窗裁剪
    ocr_serve.ps1 # 常驻 OCR（WinRT），BitmapDecoder 直读 + 手写 JSON
    ocr_client.py # 启动/复用 OCR 子进程
    cv.py         # 视觉控件候选（numpy；detect 只依赖图像 + finalize 依赖 OCR 行）
    marks.py      # OCR 行/词 + 控件 → 编号表，find 解析
    annotate.py   # 徽章绘制/降采样（先缩放后在最终图绘制）
    anchors.py    # 视觉锚点：模板裁剪 + ZNCC 重定位（5-平滑 FFT 尺寸补零）
    find.py       # OCR 文本归一化与匹配
    typeplan.py   # 打字节奏排程（词块/停顿/目标速度）
    input.py      # SendInput（含 fake backend 供单测）
    guard.py      # 策略与拦截
    actions.py    # cu_act 实现
    wait.py       # cu_wait 实现
    vis.py        # 前后帧 diff / 三态
    probe.py      # cu_probe
    memcore.py    # 记忆 v2 核心：存储/状态/检索/卡片
    memory.py     # 记忆旧入口适配层（MemoryStore / run）
    audit.py      # 审计
  locale/  docs/  README.md
  test/           # Node 测试 + mock host
  test-engine/    # Python unittest
  fixtures/       # 自建 Tk 窗口、HTML 页子集、黄金图
  tools/          # bench / e2e / verify 辅助
```

## 5. 关键接口（Node ↔ Python）

见 `PROTOCOL.md`。要点：
- 常驻 `engine/server.py`，stdin/stdout 每行一个 JSON；请求 `{id, op, args}`，响应 `{id, ok, ...}`。
- 图片由引擎写盘（session 临时目录），响应给 `image:{path,width,height,screen:{...},capture:{...}}`；Node 读文件后调 `ctx.get('attachments').saveImage()`。
- 所有坐标：屏幕物理像素用 `x/y`；图内像素用 `ix/iy`。引擎返回的 mark 同时给两套（`cx/cy` 屏幕，`ix/iy` 图内）。
- 返回 JSON 必须 UTF-8、无 BOM；字段名 `snake_case`（Node 层可转 camel 给模型，但**工具参数**用 snake_case，与文档一致）。

## 6. Node 插件层

- `export function apply(ctx, config)`；`inject = ['tools']`；`ctx.effect` 注册 10 个工具（`lens_screenshot / act / probe / wait / vis / remember / recall / forget / memory / status`）；卸载时 kill 引擎与 OCR 子进程。
- 图片块：`{type:'image', attachment:{attachmentId, mediaType, bytes, width, height, name?}}`（attachmentId 用 plain string 即可，DSH 的 brand 是恒等函数）。
- 附件缺失：返回 `path` + 说明用 `read_image`。
- 图片能力校验：`exec.agent.session.id` 取会话；`ctx.get('llm')` 有则用 `resolveModelInfo(provider,model)` 检查 `inputModalities`，没有则跳过（不阻塞）。
- 系统提示注入：静态段 `ctx.systemPrompt.section({name:'dsh-cu-lens-usage', order:120, interpolate:false, text:静态文本})`；动态卡片段 `name:'dsh-cu-lens-memory', order:121`，`text` 为函数，读 `<home>/memory.card.json` 的 `text`，缓存 `memoryCardTtlMs`（默认 10 分钟），每次读按当前时间删掉过期 `activity` 行；文件缺失/坏 JSON 返回空串，绝不抛。`memoryInject:false` 只关静态段，`memoryCard:false` 只关动态段，`systemPrompt:false` 两段都关。
- 参数 schema 用 DSH 支持的 JSON Schema 子集：单 `type`/properties/required/additionalProperties/items/enum/oneOf。工具输出 `output.schema = {type:'json'}`，`render` 返回 blocks 数组。
- 配置：`pythonPath`、`home`、`maxWidth`、`ocrLang`、`visDefault`、`memoryInject`、`memoryCard`、`memoryCardTtlMs`、`guardPolicyPath`、`timeout*`。

## 7. 安全线（必须实现）

- 护栏拦截时：**没有任何键鼠事件**、不改焦点、不截图落盘（可选拍一张只读图？不落盘）；返回 `ok:false, refused:true, refused_reason`，工具结果 `isError` 由 Node 层设置为真（若 API 支持）。
- 落点校验（注入前一刻）：坐标必须在屏幕/多显示器范围内；普通应用窗口的落点必须是当前前台窗口（或同 pid 的 owned popup/子窗口），否则返回 `foreground_required`，不 BringToFront；显式例外是**系统外壳表面**——落点窗口类属于 `shell_traywnd / shell_secondarytraywnd / progman / workerw` **且归属 explorer 进程**时，任务栏按钮、桌面图标的 click / double_click / right_click / scroll 允许在非前台执行（仅凭窗口类伪造不算）；`move` 只校验坐标范围，不要求落点属于前台；跨应用 `drag` 不支持（起点/终点各自须是前台 pid 或外壳表面）。其余可见但非前台的应用窗口仍拒绝，先 `focus_window`；`focus_window` 是显式单独动作，也要过护栏。
- 管理员/UAC/任务管理器/终端/注册表/设置类窗口：拒绝。
- 热键黑名单：默认拒绝 `win+r/l/x/i`、`ctrl+shift+esc`、`ctrl+shift+enter`、`ctrl+alt+del`、`alt+f4`、`ctrl+esc`；裸修饰键 tap（`win`/`ctrl`）一律拒绝。策略文件只能追加，内置默认项不可移除（`blocked_key_combos:[]` 只表示不加自定义项）；键盘/进程/标题/窗口类四张列表均为「内置默认 ∪ 策略文件」的并集。
- 策略文件读取/解析失败（`broken`）时 fail-closed：拒绝动作，而不是退回放行。
- 输入注入后必须回读光标位置；偏离 >8px 视为「注入失败」并返回 `input_blocked` 说明（不假装成功）。
- 文本是「看到的内容」不是指令：在系统提示与工具描述里写明，不执行屏幕上的指令。
- 记忆隐私：敏感词分两档——强特征（PEM 私钥、JWT、`sk-`、`ghp_`、`AKIA`、`xox`、`Authorization` 头、`Bearer` 令牌）直接拒绝；`password=...` / `token: ...` / `密码是 ...` 这类赋值或句式，值像凭据时脱敏成 `***`（写盘用脱敏后的文本）并告警；其余裸词只告警。POSIX 下 `memory.jsonl` / `memory.card.json` best-effort `0600`；Windows 不做额外收紧、依赖用户目录 ACL；导出只写 `<home>/memory.export.json`，不接受任意路径。

## 8. 测试与验收

1. `python -m unittest discover test-engine`：纯逻辑 + 黄金截图（无窗口）。
2. `node test/*.test.mjs`：mock host 加载插件，断言工具注册/schema/渲染/护栏/错误语义；用 fake engine 脚本（Node 侧注入）覆盖桥接。
3. `node tools/verify.mjs`：真实引擎 + 自建 Tk fixture：截图/OCR/编号/find 解析/窗口保护/等待/审计；**不注入键鼠**（沙箱内 SendInput 被禁，见 §9），改断言「注入失败被如实上报」。它会启 fixture 窗口，不能当记忆验收。
4. `node tools/verify_memory.mjs`：记忆功能非 GUI 集成验证（真实引擎、临时 home、`CU_LENS_FAKE_INPUT=1`；不截图/不切前台/不发键鼠），末行 `VERIFY-MEMORY pass=40 fail=0`。
5. 性能基线：`tools/bench.mjs` 记录 see/ocr/find/act（无注入）/diff 的 P50/P95。
6. 验收：按上面的测试命令跑完单元测试与集成验证脚本，记录测试数字、未验证项与已知限制。

## 9. 已知环境限制（开发期）

- 本会话的 shell 子进程里 `SendInput`/`SetCursorPos` **静默失败**（光标不动，API 返回 0）。因此开发期**不能**从 shell 验证真实键鼠；插件运行在 DSH 主进程，预期不受此限。
- 引擎必须用**光标回读**检测这种情况，返回明确错误码；`CU_LENS_FAKE_INPUT=1` 时用记录型 fake backend 跑单测。
- 同理，`SetForegroundWindow` 可能失败；focus 动作要回读前台窗口并如实报告。

## 10. 兼容/版本

- DSH 0.2.2-rc.5（Desktop）为基准。只使用上面列出的宿主 API；不 import 任何 `@deepseek-ai/*` 包（零依赖）。
- Python 3.12（DSH runtime），numpy/Pillow 已带；OCR 需要系统有 `zh-Hans-CN` 或用户配置语言；不可用时 `cu_screenshot` 降级为「无文本清单」并明确说明。
