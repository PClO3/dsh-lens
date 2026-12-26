# PROTOCOL · 接口契约（**冻结**，改动前先讨论）

> **版本 v1.4（v1.10.0 类 Skydive 增补，向后兼容）**：`see` 可带 `frame_age_ms`；`act` 支持 `return_image` 并返回 `post` / `change_summary` / 用户接管时的 `ok:false,error.code=user_paused,took_over:true,paused:true`；`wait` 的 `interval_ms` 下限降到 30（仅当活帧覆盖本次目标且未显式指定时 `pixel`/`change`/`stable` 默认 80）；新增 op `overlay`（`{items,clear,delete,delete_ids,ttl_ms}` → `{ok,count,ids,added,deleted,cleared,rendered,window_error}`）与 `control`（`{action:"status"|"resume"}` → 速度档/活帧/叠加层/接管状态）；新增无 id 的引擎主动事件行 `{"event":"stop_button","action":"stop"|"resume","ts":...}`；错误码新增 `user_paused`。（v1.10.1：`takeover` 默认关闭——真人动键鼠不自动暂停；急停/屏上停止按钮的暂停与 `user_paused` 始终生效；抓屏默认不带 `CAPTUREBLT` 避免鼠标指针闪烁。）沿用 v1.2 的记忆 v2、v1.1 的 `see.anchors`、`probe.kind=image`、`act` 目标 `image` / `anchor`。（2026-12-26 增补，向后兼容：`wait`/`act`/`hear` 接受 Node 桥内部注入的可选参数 `_cancel_file`（取消文件路径）；调用方取消时在安全点返回 `ok:false,cancelled:true,error.code="cancelled"`，不置 `paused`/`took_over`；错误码新增 `cancelled`。模型与外部调用不需要传该内部字段。）
> 除本文件外，`docs/ARCHITECTURE.md` 也有约束力。实现必须严格按本文件；缺字段/多字段都可，但**不能改已有字段含义**。
> `hello.version` 由 `engine/server.py` 的 `VERSION` 常量给出，`VERSION = "1.2.0"`；本文件的 v1.2 同时指协议/记忆契约版本，两者已同步。
> 所有 JSON 用 UTF-8、单行、无 BOM。坐标：`x/y/w/h` 为**屏幕物理像素**（绝对桌面坐标）；`ix/iy` 为**最近一张返回图的图内像素**（降采样后）。`cx/cy` 为屏幕坐标中心。

## A. 引擎进程协议

入口：`python -u engine/server.py --home <dir> --session <id> [--plugin-root <dir>]`
stdin/stdout 每行一个 JSON。**stdout 只许协议 JSON**；日志一律 stderr。

请求：`{"id":"r1","op":"see","args":{...}}`
成功：`{"id":"r1","ok":true, ...payload}`（payload 平铺）
失败：`{"id":"r1","ok":false,"error":{"code":"guard_blocked","message":"人话","detail":{}}}`

错误码固定：`bad_args | not_found | guard_blocked | foreground_required | input_blocked | ocr_unavailable | engine_error | timeout | unsupported | user_paused | cancelled`。

### A.1 `hello`
args `{}`。payload：
```json
{"version":"1.2.0","home":"...","python":"3.12.14","platform":"Windows",
 "screen":{"width":2880,"height":1800,"dpi":192,"monitors":[{"index":0,"x":0,"y":0,"width":2880,"height":1800,"primary":true}]},
 "ocr":{"available":true,"engine_lang":"zh-Hans-CN","langs":["zh-Hans-CN"],"max_dimension":3000},
 "input":{"available":true,"note":""},
 "guard":{"source":"default","broken":false,"problem":null,
          "blocked_key_combos":["win+r","win+l","win+x","win+i","ctrl+shift+esc",
                                "ctrl+shift+enter","ctrl+alt+del","alt+f4","ctrl+esc"],
          "blocked_processes":["taskmgr","regedit","cmd","powershell", "..."],
          "blocked_titles":["任务管理器","注册表编辑器", "..."],
          "blocked_classes":["consolewindowclass","taskmanagerwindow", "..."],
          "cross_app_drag_targets":[]},
 "capabilities":["see","act","wait","probe","vis","memory"]}
```
`input.available`：引擎启动时做一次无害探测（`GetCursorPos` 可读、`SendInput(0)` 返回 0 是 API 正常）；真正注入是否被沙箱禁，首次 `act` 用光标回读判断。
`guard` 四张列表都是**当前生效**的完整黑名单（内置默认 ∪ `guard.policy.json`）：键盘、进程、标题、窗口类均为并集，默认项不能被策略文件整表清空或移除。`cross_app_drag_targets` 是跨应用拖放白名单（默认空=全拒绝；条目为进程名或 `{process,class,title}`，仅用于 drag 终点，仍受受保护窗口护栏约束；格式非法/含未知字段/条目命中受保护进程或窗口类时整份策略 fail-closed）。

### A.2 `see`
args：
```json
{"target":"foreground","window":{"title_contains":"选课","hwnd":null,"pid":null},
 "region":{"x":0,"y":0,"w":800,"h":600},
 "marks":true,"ocr":true,"max_width":800,"include_chrome":false,
 "ocr_lang":"zh-Hans-CN","max_texts":16,"max_controls":16,"settle_ms":0,
 "anchors":[{"id":"a1","shot":3,"x":1835,"y":1342,"w":168,"h":24}],
 "session":"s1"}
```
- `target`: `foreground`(默认) | `screen` | `window`(配合 window) | `taskbar`。
- `region`：可选，屏幕坐标；与 target 求交。
- `max_width`: 0 或 null = 原分辨率；v1.14.0 起默认 **1024**（v1.12–v1.13 曾为 800，v1.11 为 1024，更早 1280；单次可传 1280 或 0）；只缩不放。动作后 `post` 默认 `post_max_width=1024`（v1.14.0 起；v1.12–v1.13 为 640）。
- `max_texts` / `max_controls`: 视图切片上限。v1.14.0 起 Node 默认**不传**给引擎（渲染层默认展示 20 行文字 / 24 个编号控件；显式传 `max_texts` 最多切 120 行展示，`max_controls` 上限 60 但引擎统一分析档最多生成 24 个编号徽章）。
- **v1.14.0 全量分析与视图投影分离（`server.op_see_smart`）**：`see` 与 `act` post（`ctx.see_fn`）统一走 `op_see_smart`。除 `anchors` 非空（走原冷路径 `op_see`）外，引擎固定以分析档 `max_width=1024, max_texts=250, max_controls=24, settle_ms=0`（`marks` 默认 true，`ocr` 默认 true）进 `hot.try_see`/`adopt_cold`，因此调用方改变 `max_width/max_texts/max_controls` **不会顶掉热缓存 profile**。`_project_see_view` 在返回给 Node 的副本上按请求切片 `controls`/`texts`、按请求 `max_width` 重画展示图（先 `unlink` 再写新文件，不覆盖缓存源文件，并同步 `last_shot` 的 `scale`/`image`/`ix,iy`）；显式 `settle_ms>0` 仅在缓存 miss 冷抓帧时传给 `op_see`。
- **`last_shot` 全量池**：`last_shot["texts"]` 为分析档文本（≤250 行），`last_shot["all_texts"]` 为全量 OCR 文本（`_fallback_texts(..., 10000)`，不受 `max_texts` 截断），`last_shot["controls"]` 始终是全部分析编号控件（不随视图切片缩小）。热命中 `_hot_on_hit` 从缓存条目 `all_texts` 恢复（后台 `_hot_analyze_frame` 与冷跑 `adopt_cold` 都会把 `all_texts` 存入缓存条目）。
- `include_chrome`: 窗口截图默认只截 client 区（不含标题栏/边框）；true 用整窗（DWM 外框）。
- `settle_ms`: 截图前最多等这么久直到画面稳定（连续两帧差 < 阈值），实现可简化但不许阻塞超过 2×。
- `session`：截图归属的会话 id（缺省为引擎 `--session`/`CU_LENS_SESSION`）。`act` 的 `mark`/`ix,iy`/`image`/`anchor` 严格只能复用**同会话**的最近截图，跨会话一律 `not_found`（不复用别人会话的编号/坐标）。`find` 是例外：跨会话时**丢弃旧截图文本，改为重新观察当前前台**（重新截图 + OCR 后再匹配点击，不按旧位置点），安全上仍会经过注入前的落点校验；`ocr_lang` 未给时用配置的 `ocrLang`（`CU_LENS_OCR_LANG`）。
- `anchors`：可选，最多 **8** 条。每条 `x/y/w/h` 必填（屏幕物理像素矩形），`id` 可选（缺省自动 `a1`/`a2`…），`shot` 可选（缺省 = **本次 see 之前**的那张截图）。引擎从该 shot 的原图裁模板，在本次新截图的**原图**里做单尺度 ROI 重定位（外扩 0.6×max(w,h)，至少 24px），并注册为可复用锚点（`act` 的 `anchor` 目标）。单条失败只影响该条（`found:false` + `error`），不会让整次 see 失败；结构错误（缺 x/y/w/h、>8 条、id 重复）→ `bad_args`。

payload（字段只增不减）：
```json
{"shot":7,
 "image":{"path":"C:/.../shots/shot-7.png","width":1280,"height":800,"bytes":123456},
 "screen":{"width":2880,"height":1800},
 "capture":{"x":31,"y":20,"w":2858,"h":1789},
 "scale":0.4479,"downsampled":true,
 "window":{"hwnd":199406,"title":"...","class":"Chrome_WidgetWin_1","pid":1234,"process":"msedge",
           "rect":{"x":31,"y":20,"w":2858,"h":1789},
           "client":{"x":31,"y":89,"w":2858,"h":1692},
           "foreground":true,"minimized":false,"visible":true},
 "controls":[{"id":1,"kind":"control","x":1835,"y":1342,"w":168,"h":24,"cx":1919,"cy":1354,
              "ix":822,"iy":603,"text":"关闭，开始操作","border":0.91,"fill":0.62}],
 "texts":[{"i":1,"text":"可选课程","x":93,"y":439,"w":115,"h":28,
           "words":[{"text":"可","x":93,"y":439,"w":...,"h":...}]}],
 "marks":[{"id":1,"kind":"control","cx":1919,"cy":1354,"ix":822,"iy":603,"text":"关闭，开始操作"}],
 "anchors":[{"id":"a1","found":true,"score":0.98,"x":1830,"y":1300,"w":168,"h":24,
             "moved":{"dx":-5,"dy":-42},"shot":3}],
 "ocr":{"ok":true,"engine_lang":"zh-Hans-CN","lines":42,"ms":187},
 "timings":{"capture_ms":31,"ocr_ms":187,"cv_ms":230,"annotate_ms":70,"total_ms":520},
 "notes":["OCR 不可用，文本清单缺失"]}
```
- `controls` 至少含 `id,x,y,w,h,cx,cy,ix,iy,border,fill`；`text` 可空。`id` 从 1 连续。
- `texts` 是 OCR 行；坐标屏幕物理；`i` 从 1。`max_texts` 截断时 `notes` 说明。
- `marks` 是 model 可点编号（目前 = controls）。若 `marks:false` 或缺省，则不画徽章、`controls`/`marks` 可空。
- `anchors`：与 `controls`/`marks` 并列的新数组；命中项给 `found:true, score, x,y,w,h（屏幕坐标）, moved:{dx,dy}, shot`；未命中/模板失效给 `found:false, score:null, error:{code,message}`（不影响整次 see）。`timings.anchors_ms` 是锚点搜索耗时。
- `frame_age_ms`（v1.10.0，可选）：本次截图复用了活帧缓冲里的最新帧时给出帧龄（毫秒）；冷抓取时没有该字段。
- 图片路径必须在引擎 home 的 `shots/` 下；文件名 `shot-<shot>.png`。

### A.3 `act`
args：
```json
{"actions":[
  {"action":"click","mark":3},
  {"action":"click","find":"保存"},
  {"action":"click","x":1919,"y":1354},
  {"action":"click","ix":822,"iy":603},
  {"action":"click","image":{"shot":3,"box":{"x":1835,"y":1342,"w":168,"h":24},"min_score":0.72}},
  {"action":"click","anchor":"a1"},
  {"action":"type","text":"你好，世界","submit":false,"replace":false,"pace":"swift"},
  {"action":"key","key":"ctrl+a"},
  {"action":"scroll","amount":5,"direction":"down","x":1000,"y":800},
  {"action":"move","x":100,"y":200},
  {"action":"drag","from":{"mark":2},"to":{"x":900,"y":600},"duration_ms":400},
  {"action":"focus_window","title_contains":"记事本"}
 ],
 "stop_on_error":true,"settle_ms":120,
 "expect":{"text":"提交成功"},
 "foreground_required":true,"session":"s1"}
```
- 每个指针动作必须恰给一种目标（`mark` / `find` / `x,y` / `ix,iy` / `image` / `anchor`）；`focus_window` 用 `title_contains` / `hwnd` / `pid` **三选一**（引擎 `_validate_focus_target` 校验恰好 1 个；Node `sanitizeAction` 支持三字段，`hwnd` > `pid` > `title_contains` 优先，别名 `title` 也可）。`type` 可选 `submit:true`（输入完直接回车，文本可为空仅提交）、`pace`（natural/balanced/swift/turbo，默认 swift）与 `cps`（10..8000）。`scroll` 可无目标（当前光标处）。六种目标**互斥**：同时给多种（例如 `anchor` + `image`）→ `bad_args`。
- **Node v1.14.0 扩展（引擎前处理）**：`type` / `key` 可在 Node 侧带一种点击目标（`find`/`mark`/`x,y` 等，`countTargets(out) <= 1`），`act` execute 用 `expandInlineTargets` 自动展开成 `click` + `type/key`（展开后总数 ≤ `MAX_ACTIONS=20`）；引擎收到的 `type`/`key` 本身不带目标。per-action `expect` 由 `sanitizeAction` 经 `normalizeExpectValue` 归一（字符串→`{text}`、`window_title_contains`/`title`/`title_contains`→`window`、`query`→`text`、范围夹取），引擎 `_validate_args` 存为 `spec["_expect"]` 并在该条动作后执行。
- **`find` 全量检索与消歧（v1.14.0）**：`_solve_find` 优先搜 `last_shot["all_texts"]`（`age < 2000ms` 或 `_hot_frame_verified`），`last_shot` 新鲜但未命中时**自动补一次新鲜 OCR 再搜**（命中则 `source="ocr"`）。支持 `match_index`（1..N）、`match_text`、`near:[x,y]`（或 `{x,y}`，屏幕坐标）：显式给 `near` 且有多个候选时，`_solve_find` 直接选中心离 `near` 最近的候选（`notes` 记「多个候选按 near 就近消歧」），不再报 `ambiguous`；不给消歧参数且多候选仍默认不点（防点错），错误提示会列出 `match_index/match_text/near` 三种消歧方式。
- **`focus_window` 隐藏窗口与兼容回退（v1.14.0）**：`win32.find_window(..., include_hidden=True)` 允许找到不可见（托盘隐藏）窗口，`set_foreground` 对非最小化但隐藏窗口先 `ShowWindow(SW_SHOW)`；`_focus_action` 对假 `w32` 不收 `include_hidden` 抛 `TypeError` 的情况自动回退到不带该参数的调用签名。已在目标前台时 settle 缩短到 ≤40ms。
- `image`：`{"shot"?, "box":{x,y,w,h}, "region"?, "scales"?, "min_score"?}`。`box` 必填（屏幕坐标，模板来源）；`shot` 缺省 = 最近截图（必须同会话）；`region` 是搜索范围（屏幕坐标，缺省 = box 外扩 3× 并夹到当前帧内）；`scales` 0.5..2.0、1..5 档（默认 `[0.9,1.0,1.1]`）；`min_score` 0.3..1（默认 0.72）。动作执行时**重新截当前帧**做模板匹配，命中后点击匹配框中心；`ix/iy` 对这两种目标不适用。
- `anchor`：`"a1"`（`see.anchors[].id`）。只用 `ctx.anchors` 注册表（同会话），命中位置来自注册时 `see` 的结果；不存在/跨会话/已过期 → `not_found`（请重新 see）。锚点不自动追踪，画面变了要重新 see。
- 定位失败（`best=null`）→ `not_found`，带 `detail.best_score` / `detail.threshold`；参数错误 → `bad_args`。两种失败都**零键鼠事件**。
- `find` 也可带 `find_scope`? v1 固定当前 `last_see` 的 target；无 last_see 时用 `foreground`。
- 批量上限 20；`expect` 可为单个条件（同 `cu_wait` 的 condition 子集），也可 `{"any":[...]}` / `{"all":[...]}`。
- `expect` 的状态词表（`text` / `window` / `file` 三类一致）：`appear | disappear | gone` 三种写法都接受，`gone` 是 `disappear` 的别名（`appear` = 出现/存在，`disappear`/`gone` = 消失/不存在），与 `wait` 同一口径。
- `expect.timeout_ms` 上限 **100000**（小于桥层默认 `actTimeoutMs=120s`），超出按 `bad_args`。
- 指针动作（`click/double_click/right_click/move/drag/scroll`）在**注入前一刻**校验落点：坐标必须在屏幕内；每个落点窗口都要过一次护栏。落点归属按动作区分：
  1. **外壳表面例外**：落点窗口的 class（小写）是 `shell_traywnd` / `shell_secondarytraywnd` / `progman` / `workerw`，**且归属 explorer 进程**（`process == explorer`，拿不到进程名时不放行）时，视为任务栏/桌面，不要求「pid == 前台 pid」——它们属于 explorer，永远不会是前台，但点任务栏按钮、双击桌面图标是允许的。只伪造同名 class 不算外壳表面。
  2. `click/double_click/right_click`：外壳表面放行；否则落点根窗口 pid 必须等于当前前台 pid（owned popup/同进程子窗口按 pid 放行）。可见但非前台的普通应用窗口仍拒绝，提示先用 `focus_window`。
  3. `scroll` 带 `x/y` 同 click；不带坐标时校验**光标下**的窗口（外壳表面放行，否则要求与前台同 pid）。
  4. `move` 只做坐标范围检查：不查落点 pid、不因落点窗口命中护栏而拒绝（移动光标不按下任何键）。
  5. `drag` 的起点必须是「前台 pid 或外壳表面」；终点默认同样要求，仅当终点窗口命中护栏策略 `cross_app_drag_targets` 白名单（按进程 + 可选窗口类/标题匹配，且通过受保护窗口护栏）时才允许跨应用拖放；不在白名单仍返回 `foreground_required`（文案会说明）。

  `click/scroll/drag` 仍会在注入前重读前台 hwnd，与护栏阶段不一致即 `foreground_required`（防 TOCTOU）。`foreground_required:false` 只放宽截图/目标窗口的前台要求，**不能**绕开上述落点校验。`CU_LENS_FAKE_INPUT=1`（仅测试）跳过窗口层校验；插件启动引擎时会主动移除继承环境里的该变量。

  拖拽还会在松手前（光标已到终点、左键仍按下）复核一次落点（`error.detail.phase="pre_drop"`）：若落点变成未授权/受保护窗口，先把光标移回起点再松开左键（移回失败则尽力发送 Esc 取消拖放），返回 `refused:true`，不会把内容 drop 到未授权窗口。

payload：
```json
{"ok":true,"shot":8,"stopped":false,
 "results":[
   {"index":0,"action":"click","ok":true,
    "target":{"kind":"mark","id":3,"text":"保存","x":100,"y":200},
    "cursor":{"x":100,"y":200},"moved":true,
    "foreground":{"hwnd":1,"title":"...","process":"msedge"},
    "changed":true,"change":{"ratio":0.12,"regions":[{"x":..,"y":..,"w":..,"h":..}]},
    "expect":{"ok":true,"condition":"text","detail":{}},
    "elapsed_ms":220}
 ],
 "timings":{"total_ms":700}}
```
- 每项必有 `index/action/ok/elapsed_ms`；失败项 `ok:false` + `error:{code,message}`；被 stop 跳过的项 `skipped:true`（含 `elapsed_ms:0`）。
- 顶层 `expect` 的轮询结果：若最后一条动作自己已有 `expect`，顶层结果放在 `batch_expect`，**不覆盖**动作自己的 `expect`；无冲突时两者相同。
- 拒绝（护栏/前台/注入前校验失败）：`ok:false, refused:true, error:{code:"guard_blocked"|"foreground_required"|"input_blocked",...}`，且**没有**键鼠事件。（`drag` 松手前复核失败是例外：左键已经按下，后端会先移回起点/尝试 Esc 再松开；结果仍是 refused:true，不会 drop 到未授权窗口。）
- `return_image`（v1.10.0，默认 true）：有成功动作且未发生用户接管时，引擎等画面稳定（要求动作后连续出现新的一致帧，通常约 2 帧；`CU_LENS_ACT_STABLE_MS`，默认 300ms 超时）后复用 see 管线（`marks=true`，同编号/控件/文本策略）产出一张动作后截图，顶层返回 `post`（同 see 的 `shot/image/screen/capture/scale/downsampled/window/controls/texts/marks/anchors/ocr/notes` 子集）与 `change_summary`（`changed/ratio/regions/focus_changed/before_window/after_window/stable`；动作前帧取活帧或热缓存最近帧，无活帧时按短 settle 取图），并把顶层 `shot` 设为该 post shot。`return_image:false` 不产出。取图失败原因放 `post_note`。
- 用户接管/暂停（v1.10.0；v1.10.1 起真人输入接管默认关闭，但暂停本身始终生效）：批量动作期间（含动作 `expect` 轮询、顶层 `expect`、动作后等待/取图期间）检测到非本引擎注入的键鼠输入 → 中止后续动作（正在拖拽安全取消、打字停止），顶层 `ok:false, paused:true, took_over:true, error.code="user_paused", error.detail.reason="took_over"`，未执行项 `skipped:true`。接管基准在多次 `act` 之间保留（恢复时重置），空闲/其它工具调用期间的用户输入也会在下一次 act 被识别；暂停状态下再发 `act` 也直接返回 `user_paused`（无任何键鼠事件）；恢复用 `control action=resume` 或热键。 默认 `takeover:false` 时不检测真人键鼠输入；此时暂停只来自急停/屏上停止按钮，仍按同样结构返回 `ok:false, paused:true, error.code="user_paused", error.detail.reason="panic"`（无 `took_over`），暂停中再发 `act` 直接返回 `user_paused`。
- 调用方取消（内部参数 `_cancel_file`，同上）：批量动作前/动作间/拖拽与打字中/动作 `expect`/顶层 `expect`/动作后取图各阶段检查取消文件；命中后跳过未执行动作与后续 `expect`/`post`（未执行项 `skipped:true`、`reason="调用已取消，本动作未执行"`），顶层返回 `ok:false, cancelled:true, stopped:true, error.code="cancelled"`；**不置 `paused`/`took_over`/`user_paused`，不进入暂停态、不调用接管记录**（拖拽在安全点安全松手）。
- `changed` 三态：true=有变化；false=窗口级+像素级都确认没变；null=无法判定（如注入失败/截图失败）。`change.ratio` 为变化像素占比（0-1，按采样网格）。
- `image` / `anchor` 目标的 `target`：`{kind:"image",x,y,w,h,score,shot,box}` / `{kind:"anchor",id,x,y,w,h,score,shot,box}`。其中 **x/y 是点击点（匹配框中心**，与 `mark` 的 x/y 语义一致），`w/h` 是匹配框尺寸，`box` 是匹配框左上角（屏幕坐标）。

### A.4 `wait`
args：
```json
{"condition":"text","text":"提交成功","text_state":"appear",
 "window_title_contains":"下载","window_state":"appear",
 "x":100,"y":200,"color":"#22c55e","tolerance":12,
 "region":{"x":0,"y":0,"w":100,"h":100},"threshold":0.01,
 "path":"C:/x/y.zip","file_state":"appear",
 "timeout_ms":5000,"interval_ms":300,
 "target":"foreground","window":{"title_contains":"..."},"session":"s1"}
```
- `condition` 必填：`text|window|pixel|change|file|time|stable`。
- 状态词表：`text_state` / `window_state` / `file_state` 均接受 `appear | disappear | gone`，`gone` 是 `disappear` 的别名（`appear` = 出现/存在，`disappear`/`gone` = 消失/不存在）；与 `act.expect` 同一口径。`window_state` 另可给 `title`（按 `window_title_contains` 判断标题）。
- `ocr_lang` 未给时用配置的 `ocrLang`（`CU_LENS_OCR_LANG`）。
- `timeout_ms` 必填 1..1200000；`interval_ms` 默认 300，范围 30..2000（v1.10.0 下限从 200 降到 30；仅当 `pixel`/`change`/`stable` 有新鲜活帧且确实覆盖本次目标（前台、无 window、区域在帧内）且未显式给 `interval_ms` 时才默认 80ms 高频轮询；否则保持 300ms，避免对 screen/越界目标高频冷抓屏）。
- `time`：只睡 `timeout_ms`，返回 `matched:true`（**不是**超时）。
- `stable`：连续 3 次采样、画面变化比 < threshold（默认 0.002）即命中。
- 超时返回 `{"ok":false,"timeout":true,"error":{"code":"timeout",...},"polls":N,"elapsed_ms":M}`；**不抛异常**。
- 等待期间检测到暂停/急停（`takeover.is_paused()`；`takeover:true` 时还包括等待开始后的新用户输入；包括 `time` 分片睡眠中）：立即返回 `{"ok":false,"paused":true,"took_over":<bool>,"error":{"code":"user_paused","detail":{"reason":"took_over"|"panic"}}}`，不让引擎主线程被长等待占住（这样屏上停止按钮保留引擎后，恢复/后续请求不会被旧 wait 卡住）。
- 调用方取消（内部参数 `_cancel_file`，Node 桥在宿主中止工具调用时注入；模型/外部调用无需传）：等待期间（含 `time` 的 50ms 切片睡眠与普通轮询）检测到取消文件立即返回 `{"ok":false,"matched":false,"cancelled":true,"polls":N,"elapsed_ms":M,"detail":{"condition":"..."},"error":{"code":"cancelled","message":"...","detail":{"reason":"cancelled","condition":"..."}}}`；不设 `paused`/`took_over`，不改变暂停状态，取消优先于 timeout。
- 命中返回 `{"ok":true,"matched":true,"polls":N,"elapsed_ms":M,"detail":{...}}`。

### A.5 `probe`
`args.kind`：`windows|processes|screen|pixel|pixel_region|ocr|find|controls|image|file|dir|clipboard|status`。
- windows：`{"windows":[{hwnd,title,class,pid,process,rect,visible,minimized,foreground}], "count":N}`
- processes：`{"processes":[{pid,name,path}],"count":N}`（path 拿不到给 null）
- screen：同 hello.screen
- pixel：`{x,y,color:"#rrggbb",rgb:[r,g,b]}`；`region` 可选，是**搜索范围**——只校验 `(x,y)` 落在 region 内，返回该**单点**像素（`average:false`）。整区平均/主色请用 `pixel_region`。
- pixel_region：`{region,avg:"#rrggbb",colors:[{color,ratio}],samples:N}`
- ocr：args 同 see（target/window/region/ocr_lang）→ `{lines:[同 texts], engine_lang, ms}`，**不截图、不落盘**（内部可用临时图，结束删除）
- find：`{query,matches:[{text,x,y,w,h,score}],count,scope}`，**不落盘、不回图**
- controls：同 see 的 controls，**不落盘、不回图**
- image：视觉模板定位。args `{"shot"?, "box":{x,y,w,h}, "region"?, "scales"?:[0.9,1.0,1.1], "min_score"?:0.72, "limit"?:5}`。
  - `shot` 缺省 = 最近截图；模板从该 shot 的原图按 `box`（屏幕坐标 − 该 shot 的 capture 原点）裁出；session 必须一致，否则 `not_found`。
  - `region` 是**搜索范围**（屏幕坐标；缺省 = box 外扩 3×，再夹到当前帧窗口内）。
  - 引擎按该 shot 的 `target/window` **重新截当前帧**（不落盘），多尺度搜索；`scales` 0.5..2.0 ≤5 档，`limit` 1..20。
  - 返回 `{shot,matches:[{x,y,w,h,score,scale}],best,count,ms,searched:{x,y,w,h},threshold}`；坐标已换回**屏幕物理像素**。没有过阈值 → `matches:[], best:null`。
  - shot 不存在/元数据过期（引擎只保留最近 20 张）/窗口已关闭 → `not_found`。
- file：`{path,exists,size,mtime,is_dir}`；`tail` 可选（≤8192 字节文本）。每次 `file`/`dir` 探针写一条审计 `{"op":"probe","kind":"file|dir","path":...}`（不记录文件内容）。
- dir：`{path,entries:[{name,is_dir,size,mtime}],"count"}`
- clipboard：`{text,length}`（只读，可能为空）
- status：引擎自身状态（home、shot 数、ocr 状态、输入可用性）；含 `guard:{source,broken,problem,blocked_key_combos,blocked_processes,blocked_titles,blocked_classes}`（当前生效的四张黑名单，均为内置默认 ∪ 策略文件）、`anchors:{count,ids}`（当前会话注册的锚点）与 `memory:{file,exists,card,total,active,stale,expired,retired,scopes,kinds,bad_lines}`（记忆摘要；Node 的 `lens_status` 会渲染成一行「记忆：共 N 条（active … / 待确认 … / 已过期 … / 已软删 …）· 卡片：…」）。

### A.6 `vis`
args `{"action":"on|off|status","scope":"session|all","session":"s1"}`。
payload `{enabled:true, source:"env|session|global|default"}`。`all` 写 `<home>/vis.json`。

### A.7 `memory`

args 顶层：`{"action":"...", ...}`。`action` ∈ `remember | recall | forget | confirm | retire | list | card | core_card | maintain | export`（大小写不敏感）。

**remember**
```json
{"action":"remember","text":"...","kind":"pitfall","scope":"global","tags":["..."],
 "topic":"edge.save_button","supersedes":["m_..."],"ttl_days":180,
 "valid_until":"2026-12-24T00:00:00Z","valid_from":"2026-12-10T00:00:00Z",
 "confidence":0.9,"source":"user","wrong":null,"right":null,"trigger":null,
 "evidence_note":"用户 12-10 纠正","id":null,"session":"s1"}
```
- `text` 必填，1..2000 字；`kind` 默认 `note`，必须是 `preference|profile|procedure|pitfall|misconception|observation|activity|note` 之一。
- `tags` 最多 20 个（Node 与引擎一致）；`topic` ≤200 字。
- `scope` 默认 `global`，允许 `global|desktop|app-<exe>`。
- `misconception` 必须同时给 `wrong` 与 `right`（各 1–500 字），否则 `bad_args`。
- `ttl_days` 默认按 kind（见 §A.7.1），显式值范围 1..3650；`valid_until` / `valid_from` 为 ISO 8601，给非法字符串 → `bad_args`。`valid_from` 默认等于 `created`，可写过去的时间，表示事实从那时开始成立；例如「8 月的事 9 月结束」：`valid_from:"2026-08-01T00:00:00Z"`、`valid_until:"2026-09-01T00:00:00Z"`。
- `supersedes` 最多 8 个 id；未知 id 不报错，放在 `missing_supersedes`。
- `source` 默认 `tool`，允许 `user|tool|observation|inferred`；`confidence` 默认按 source/kind，显式范围 0..1。
- `topic` 同 scope + kind 的旧 `active` 条目自动 `retired`（`retired_reason="superseded"`）。
- 同 scope + kind + 归一化文本完全相同的条目**合并**：`observed += 1`、`updated = last_confirmed = now`；`activity` 顺带续期 `valid_until`。返回 `merged:true` 与原 id。
- `activity` 未给 `valid_until` 时默认 `now + ttl_days`。
- 敏感文本：强特征（PEM 私钥、JWT、`sk-`、`ghp_` 等 GitHub 令牌、`AKIA` AWS key、`xox` Slack 令牌、`Authorization` 头、`Bearer` 令牌）→ `bad_args`，message 以 `sensitive_text:` 开头；`password=...` / `token: ...` / `密码是 ...` 这类赋值或句式，值像凭据时替换为 `***`（**写盘的是脱敏后的文本**）并给 `warnings:["redacted_sensitive"]`；自然语言短值等其它裸词只在 `warnings` 里给 `["sensitive_word"]`，不阻断、不改文本。

payload：
```json
{"id":"m_...","kind":"pitfall","scope":"global","text":"...","status":"active",
 "created":"2026-12-10T03:00:00Z","valid_from":"2026-12-10T03:00:00Z",
 "expires_at":"2027-12-10T03:00:00Z","uses":0,
 "warnings":[],"conflicts":[{"id":"m_...","text":"...","score":0.62}],
 "superseded":["m_..."],"missing_supersedes":["m_..."]}
```
- 合并时额外 `"merged":true` 与 `"observed":N`；`superseded` / `missing_supersedes` 仅在非空时出现。
- `conflicts` 是同 scope + kind 的 active 近似条目（Jaccard ≥0.5，最多 3 条），**只提示，不自动取代**。

**recall**
```json
{"action":"recall","query":"剪贴板","scope":"desktop","kind":"pitfall",
 "status":null,"include_expired":false,"include_retired":false,
 "limit":10,"useful":false,"as_of":null,"session":"s1"}
```
- `query` 省略/空串：不做词法过滤，按 `0.6*rec + 0.8*imp + 0.3*use` 排序。
- `kind` 可单个字符串或字符串数组；`status` 显式给时只返回该状态。
- 默认返回 `active + stale`；`expired` / `retired` 需 `include_expired` / `include_retired` 或显式 `status`。
- `as_of`：用该时刻计算状态与 age；`as_of < valid_from` 的条目不参与。
- `limit` 默认 10，范围 1..100（Node 与引擎一致）。
- `useful:true` 且 `query` 非空：给命中条目 `uses += 1`、`last_used = now`（**不改** `last_confirmed`）。
- 打分（§13.4）：`rel = lexical/(3+max(1,len(tokens)))`、`rec = 0.5**(age_days/14)`（age 从 `last_confirmed` 算）、`imp = (kind_w/1.30)*confidence`、`use = min(1, ln(1+uses)/ln(11))`；`score = rel + 0.6*rec + 0.8*imp + 0.3*use`；状态乘子 active 1.0 / stale 0.55 / expired 0.20 / retired 0.10；scope 精确匹配 +0.10。

payload：
```json
{"entries":[{"id":"m_...","kind":"pitfall","scope":"desktop","text":"...",
             "tags":[],"topic":null,"created":"...","updated":"...",
             "last_confirmed":"...","last_used":null,"valid_from":"...","valid_until":null,
             "ttl_days":365,"confidence":0.9,"source":"user","observed":1,"uses":0,
             "superseded_by":null,"retired_reason":null,"status_override":null,
             "evidence":[],"wrong":null,"right":null,"trigger":null,
             "status":"active","age_days":2,"stale":false,"score":1.23}],
 "count":1,"total":1,"as_of":"2026-12-10T03:00:00Z"}
```
- 有 `valid_until` 时条目额外带 `expires_in_days`（可为负）。

**forget**：`{"action":"forget","id":"m_..."}` → `{"deleted":true,"id":"m_...","orphaned":["m_..."]}`。
- 硬删除，不可恢复；`deleted:false` 表示 id 不存在。
- 若有条目的 `superseded_by` 指向被删 id：清空指针、`retired_reason="superseded_missing"`、`status_override="retired"`（保持 retired，不自动复活），并列入 `orphaned`。

**confirm**：`{"action":"confirm","id":"m_..."}` 或 `{"action":"confirm","ids":["m_...","m_..."]}` →
`{"confirmed":["m_..."],"missing":[],"not_confirmable":[]}`。
- 一律 `last_confirmed=now`、`updated=now`、`observed += 1`、清 `status_override`。
- `kind=="activity"` 时 `valid_until = now + ttl_days`（续期）。
- 已被取代或手动 retired 的条目不可 confirm，归入 `not_confirmable`。

**retire**：`{"action":"retire","id":"m_...","reason":"用户说已经不对了"}` → `{"retired":true,"id":"m_...","reason":"..."}`。
- 软删除：`status_override="retired"`，历史保留，`include_retired` 可查；`reason` 默认 `manual`。

**list**（Node 工具里的 `status` 动作映射到它）：`{"action":"list"}` →
`{"scopes":[{"scope":"global","count":3}],"kinds":[{"kind":"pitfall","count":2}],"statuses":[{"status":"active","count":3}],"total":5}`。

**card** / **core_card**（别名）：`{"action":"card","max_chars":700}`，`max_chars` 范围 200..2000，默认 700。
payload 同 `memory.card.json`：`{generated, max_chars, counts:{total,active,stale,expired,retired}, text, activity, entries, count, total}`；`activity` 为唯一一条未过期 activity 的完整行（`{text,valid_from,valid_until}`）或 `null`；没有合格条目时 `text=""`。
- 内容池：`preference`/`profile` ≤2 条、`activity` ≤1 条、`pitfall`/`procedure`/`misconception` ≤2 条（`observation`/`note` 不进卡片）；只收 `active`、`source=user` 或 `observed≥2` 或 `uses≥1`、未命中指令模式、`valid_from≤now` 的条目。
- 超长时按优先级 3（经验）→ 2（activity）→ 1（偏好）丢弃，再截断最长行；卡片只读，不增加 `uses`。

**maintain**：`{"action":"maintain"}` → `{rewritten, lines_before, lines_after, bad_lines, counts}`；重写为 v2、去重、重算卡片。

**export**：`{"action":"export"}` → `{"path":"<home>/memory.export.json","count":N}`；只写 `<home>` 内固定路径。

错误：参数/字段问题 → `ValueError`（server 转 `bad_args`）；记忆文件坏行**不抛**，`bad_lines` 计数并跳过。

#### A.7.1 类型与 TTL

| kind | 默认 TTL（天） | 默认 confidence |
|---|---|---|
| `preference` | 365 | 0.9 |
| `profile` | 365 | 0.9 |
| `procedure` | 180 | 0.8 |
| `pitfall` | 365 | 0.85 |
| `misconception` | 365 | 0.85 |
| `observation` | 90 | 0.7 |
| `activity` | 14 | 0.8 |
| `note` | 180 | 0.7 |

状态**不落盘**，读时按顺序推导：`superseded_by != null` 或 `status_override=="retired"` → `retired`；`now > valid_until` → `expired`；`now > last_confirmed + ttl_days` → `stale`；否则 `active`。

### A.8 `shutdown`
`{"ok":true}` 后进程退出。

### A.9 `hear`（语音，v1.3）
`{"op":"hear","args":{...}}` → 引擎采集系统环回音频、转码并上传 ASR。

参数：`seconds`（0.5..600，默认 30）、`wait`（bool，默认 true）、`wait_timeout_ms`（0..120000，默认 15000）、`silence_ms`（100..5000，默认 800）、`min_ms`（0..5000，默认 250）、`threshold_db`（-90..0，默认 -45）、`device`（索引/ID/名字，缺省 = 默认渲染端点）、`keep`（bool，默认 false）、`devices`（bool，只列设备，不采集）。

成功：`{ok:true, heard:true, text, recorded_seconds, transcribed_seconds, partial:false, segments:[{index,start_s,seconds,ok,chars,request_id,path?}], audio:{device,source_rate,rate,channels,rms_db,peak_db,clipped,path,paths,kept}, asr:{backend,request_id,request_ids,duration_ms,segments,key_fingerprint}, usage:{billed_seconds,cost_yuan,requests,total_seconds,total_requests,total_cost_yuan,today_cost_yuan,price_per_hour,...}, timings}`。
没听到声音：`{ok:true, heard:false, reason:"silence", waited_ms, device, message}`（不是错误）。
部分段失败：`{ok:false, partial:true, text:"已成功段的拼接文本", error:{code:"asr_partial",...}}`——文本仍可用，但中间有缺失；全部段失败时 `ok:false`、`text` 为空。
错误（`ok:false`）：`asr_no_key`、`budget_exceeded`、`audio_no_device`、`audio_format`、`audio_too_large`、`audio_too_long`、`asr_partial`、`asr_http_<code>`、`asr_network`、`bad_args`；调用方取消（内部参数 `_cancel_file`）时返回 `ok:false, cancelled:true, heard:false, reason:"cancelled", error.code="cancelled"`（等待声音/录音/分段转写间检查；取消后不上传 ASR、不保留 WAV）。

约束：只采默认渲染端点（或显式 `device`）的共享模式 loopback；不打开窗口、不注入键鼠、不抢焦点；16 kHz 单声道 16 位 PCM；一次 `hear` 最长录 600 秒；上游单请求单段 ≤120 秒、≤8 MiB，超过 120 秒由引擎在本地按停顿切成 ≤116 秒的段逐段上传；`keep=false` 时 wav 用完即删。密钥只从环境变量 `CU_LENS_ASR_KEY` / `DEEPSEEK_API_KEY` 读，不进 argv、不回显。

### A.10 `overlay`（v1.10.0）

`{"op":"overlay","args":{...}}`：管理屏上叠加标注（内存态、鼠标穿透、不进入抓屏/OCR）。
- `items`：数组（≤64）；每项 `{id?, type:"text"|"circle"|"rect"|"arrow"|"line", ...}`：`text`（文字/多行，可 `x/y` 或 `anchor/margin`、`size/padding/bold/color/background`）；`circle`（`x/y/r,width?,fill?`）；`rect`（`x/y/w/h,width?,fill?`）；`arrow`/`line`（`x/y/x2/y2,width?`）；通用 `color`（`#rgb/#rrggbb/#rrggbbaa/rgb()/rgba()`）、`opacity`(0.05..1)、`ttl_ms`(200..600000，默认取 `ttl_ms` 参数或 `CU_LENS_OVERLAY_TTL`/配置，默认 6000；最后 450ms 淡出)。
- `clear:true` 清空；`delete:"id"`、`delete_ids:[...]` 删除；同 `id` 再给即更新。先整体校验后原子写入（非法项 → `bad_args`，不部分生效）。
- 返回 `{ok,count,ids,added,deleted,cleared,rendered,window_error}`；窗口不可用（非 Windows/创建失败）时 `rendered:false` 并说明 `window_error`，条目仍记录在内存。
- 引擎退出/急停杀进程/停止按钮点击都清空。截图排除：窗口 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` + GDI 抓屏默认不带 `CAPTUREBLT`（避免鼠标指针闪烁；layered 窗口不会进截图；`CU_LENS_CAPTUREBLT=1` 可选恢复，叠加层可见时仍强制关掉）。暂停中（`takeover.paused`）按钮保持可见并切到 `stop_button_mode:"resume"`（绿底「▶ 恢复」）；`action=resume` 事件由 Node 经 `control resume` 在主线程恢复引擎状态。

### A.11 `control`（v1.10.0）

`{"op":"control","args":{"action":"status"|"resume"}}`：
- `status`（默认）：返回 `{ok,action,speed,speed_profiles,live,takeover,overlay}`，其中 `live` 含 `{enabled,fps,idle_ms,has_frame,frame_age_ms,seq,grabs,errors,yielded,...}`，`takeover` 含 `{paused,kind,reason,at,count,enabled,hooks_available,user_events,last_user_event}`，`overlay` 含 `{count,item_ids,window_available,window_error,stop_button,stop_button_visible,stop_button_mode,stop_position,default_ttl_ms,active,visible}`（`stop_button_mode` 为 `stop` 或暂停中的 `resume`）。
- `resume`：清除引擎侧 `took_over/panic` 暂停状态并返回同样状态快照（幂等）。Node 桥层的暂停需同时调用 `bridge.setPaused(false)`（`lens_status action=resume` 会一起做）。

### A.12 引擎主动事件行（v1.10.0）

无 `id` 的 JSON 行，如 `{"event":"stop_button","action":"stop","ts":...}`（屏上「■ 停止」按钮被点击）或 `{"event":"stop_button","action":"resume","ts":...}`（暂停后按钮变为「▶ 恢复」再被点击）。`lib/bridge.js` 识别无 id 事件行交给 `onEvent` 回调（不计入请求配对）。`action=stop`：Node 冻结 lens、`bridge.interrupt(reason,{keepProcess:true})` 中断在途请求但保留引擎进程（按钮因此能留在屏上变恢复）、取消运行中会话；`action=resume`：Node `unfreeze()` 解除冻结并 `control resume`。

---

## B. Python 模块契约

`server.py` 负责：解析 argv、构造 `Ctx`、循环读 stdin、串行处理、写 stdout、shutdown。
`Ctx` 字段：`home: Path, session: str, config: dict, ocr: OcrClient, input: InputBackend, audit: Audit, memory: MemoryStore, vis: VisState, last_shot: dict|None, shots_meta: dict, anchors: dict, anchor_seq: int`（`shots_meta` = shot → `{capture,target,window,raw_path,session,ts}`，最多 20 张；`anchors` = id → `{shot,box,session,created,score,window}`）。

- **win32.py**：`dpi_aware()`、`screen_info()`、`list_windows(visible_only=True)`、`find_window(title_contains=None, hwnd=None, pid=None, foreground=False)`、`window_info(hwnd)`、`foreground_window()`、`window_from_point(x,y)`（`WindowFromPoint` + `GetAncestor(GA_ROOT)`）、`window_pid(hwnd)`（拿不到返回 None）、`set_foreground(hwnd)`、`client_rect(hwnd)`、`process_name(pid)`、`is_foreground(hwnd)`。纯 ctypes，无子进程。
- **capture.py**：`grab(target, window, region, include_chrome, screen_info) -> GrabResult`；`GrabResult.image: PIL.Image`、`.screen_rect:{x,y,w,h}`、`.window`（见 see payload）、`.screen`。窗口被遮挡时**只能截到遮挡后的画面**——须在 notes 里说明「按屏幕像素截图」。
- **ocr_client.py**：`OcrClient(script_path, python_exe=None)`；`.start()`、`.recognize(png_path, lang=None) -> dict(lines, engine_lang, ms, ok)`、`.close()`；通过 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ocr_serve.ps1` 常驻；stdin 写 `{"id":1,"path":"...","lang":"..."}`，stdout 读一行 JSON；崩溃自动重启 ≤2 次；超时 15s 报 `ocr_unavailable`。
- **ocr_serve.ps1**：PS 5.1 + WinRT；ASCII 源码 + BOM；按行读 stdin，识别，输出 `{"id":..,"ok":true,"lines":[...],"engine_lang":"..","ms":..}`；行结构 `{text,x,y,w,h,words:[{text,x,y,w,h}]}` 为**源图物理像素**；若源图超 `MaxImageDimension`，内部等比缩小并在输出里给 `scale`，坐标**还原到源图**。
- **cv.py**：`propose(image, max_controls=24) -> list[{"x","y","w","h","border","fill"}]`（原图坐标）。内部可缩放检测，输出必须还原原图。
- **anchors.py**（视觉锚点，纯函数、无全局状态、不写文件；只依赖 numpy+Pillow）：
  - `extract(image, box) -> np.ndarray`：按 `{x,y,w,h}` 裁出 float32 灰度模板；box 越界时夹到图内，完全在界外/宽高非正 → `ValueError`。
  - `locate(image, patch, region=None, scales=(0.9,1.0,1.1), min_score=0.72, limit=5) -> {"matches","best","ms","searched","threshold"}`：多尺度 ZNCC 定位；`matches[i]={x,y,w,h,score,scale}`，坐标为**传入图像自身像素**；`searched` 是该坐标系下的实际搜索框；无命中 `best=None`。纯色/零方差模板不是错误，按无命中返回（`matches:[], best:None`）。
  - `still_there(image, patch, last_box, tolerance=24, min_score=0.72) -> {"found","score","box","moved"}`：在 `last_box` 外扩（`max(tolerance, 0.6×max(w,h))`）的 ROI 内单尺度重定位；`moved={dx,dy}`。
  - `hash_patch(patch)` / `hamming(a,b)`：dHash 粗判（不用于定位）。
  - **坐标约定**：函数只认传入图像的像素坐标，**不做**屏幕/物理像素换算（调用方用 shot 的 `capture.x/y` 换算）；`w/h` 随匹配尺度缩放，`scale=1.0` 时等于模板宽高。
- **marks.py**：`build(capture_rect, image_size, scale, ocr_lines, controls, max_texts, max_controls) -> {"controls":[...],"texts":[...],"marks":[...],"notes":[...]}`；负责 `ix/iy` 换算（`(x-capture.x)*scale`）、去重、编号、控件文字归属（OCR 行框与控件重叠时填 `text`）。
- **annotate.py**：`render(src_png, controls, out_png, max_width) -> {"path","width","height"}`；在原图上画红框+编号，再缩到 max_width（Lanczos）。
- **find.py**：`normalize(s)`（去空白、lower、全角→半角、常见 OCR 混淆可选）；`search(lines, query, near=None, limit=10) -> [{"text","x","y","w","h","score","words"}]`；词级拼接：query 匹配连续词时把它们的并集作为框。多个命中按 score、距离排序。
- **typeplan.py**：`PROFILES`（natural/balanced/swift/turbo）、`get_profile(pace)`、`build_plan(text, profile, seed=None, target_cps=None, budget_ms=None) -> Plan`；纯标准库。`Plan.events = [(t_ms, 词块)]`，`Plan.total_ms/chunks/base_gap_ms/pause_total_ms/cps`。默认 swift（约 90 字/秒），turbo 约 8000 字/秒。
- **input.py**：`InputBackend`（真实）与 `FakeInput`（测试，记录事件）。方法见 ARCHITECTURE §5；真实实现必须：`SetProcessDpiAwareness(2)`、绝对移动、点击后回读光标（±8px）、`type` 按 `typeplan` 的词块排程发送 `KEYEVENTF_UNICODE`（中文不粘贴；`paste=True` 才走剪贴板）、`key()` 支持组合键与黑名单查询接口。`key()` 发送前用 guard 再查一次（被拦返回 `guard_blocked` 且零事件）。指针动作在按下鼠标键/滚轮**之前**回读光标，移动失败直接 `input_blocked`。`drag(..., pre_drop=None)` 在光标移动到终点、松开左键前调用 `pre_drop(x2,y2)`；回调返回错误 dict 时先把光标移回起点再松开左键（移回失败则尽力发送 Esc 取消），返回该错误（`ok:false`）。`CU_LENS_FAKE_INPUT=1` 时 server 用 FakeInput（插件启动的引擎不继承该变量）。
- **guard.py**：`Policy.load(home)`；`check_window(win_info) -> None|{"code","message"}`；`check_key(combo) -> None|...`；`check_point_info(...)`；`effective_key_combos()` / `effective_processes()` / `effective_titles()` / `effective_classes()`。默认策略内置；`<home>/guard.policy.json` 可追加——**四张黑名单（键盘/进程/标题/窗口类）都与内置默认取并集**，默认项不可移除（`blocked_key_combos:[]` 与 `blocked_processes:[]` 都只表示「不加自定义项」）；键盘条目必须含一个非修饰键主键否则 fail-closed；裸修饰键 tap（`win`/`ctrl`）一律拒绝。`cross_app_drag_targets` 默认空；`cross_app_drag_allowed(win_info)` 用于 drag 终点白名单匹配，`effective_cross_app_drag_targets()` 返回规范化条目；条目格式严格校验（未知字段/空值/通配符/受保护进程或窗口类 → 整份策略 fail-closed）。
- **vis.py**：`capture_snapshot(image, region)`、`diff(a, b, region=None, grid=32) -> {"changed":bool|None,"ratio":float,"regions":[...]}`。比较用灰度缩略图 + 网格均值差。
- **audit.py**：`append(event: dict)` → `<home>/audit/YYYY-MM-DD.jsonl`；单行 JSON；失败只 stderr。每行的 `session` 取**本次请求**的 `args.session`（缺省为引擎 `--session`/`CU_LENS_SESSION`）；see/act/probe 等所有写审计的动作都按请求会话记录。
- **memcore.py**（记忆 v2 核心，纯标准库）：`MemoryStore(home, clock=None)`，文件 `<home>/memory.jsonl`（UTF-8 无 BOM、单行 JSON、追加写）、`<home>/memory.card.json`、`<home>/memory.export.json`。
  - `remember(text, scope='global', tags=None, kind=None, topic=None, supersedes=None, ttl_days=None, valid_until=None, valid_from=None, confidence=None, source=None, wrong=None, right=None, trigger=None, evidence_note=None, id=None, session=None, allow_sensitive=False)`；默认 `kind=note`、`source=tool`；`ttl_days` 1..3650；`supersedes` ≤8。
  - `recall(query='', scope=None, limit=10, useful=False, kind=None, status=None, include_expired=False, include_retired=False, as_of=None)`；默认只返回 active+stale。
  - `forget(id)`；`confirm(ids=None, id=None)`；`retire(id, reason=None)`；`list()`；`card(max_chars=700)`；`core_card(...)`（v1 别名）；`maintain()`；`export()`；`status()`；`count()` / `__len__()`；路径属性 `path` / `card_path` / `export_path`。
  - v1 行读时升级（kind=note、ttl_days=180、confidence=0.7、source=inferred、observed=max(1,uses)），不自动改写文件；`maintain` 或任何重写路径落盘 v2。同 id 多行后出现者为准；坏行跳过并计数。
  - 状态读时推导，只有 `retired` 落盘（`superseded_by` / `status_override`）。
  - POSIX 下创建后 best-effort `chmod 0600`；Windows 跳过。
- **memory.py**：旧入口适配层，继续导出 `MemoryStore`、`run(ctx, args)`、`SCOPE_RE` 等（依赖 `memcore`），供 `server.py` 与旧测试使用。
- **actions.py**：`run(ctx, args) -> payload`；负责参数校验、目标解析（mark 用 `ctx.last_shot`；find 优先复用 fresh<2000ms 或 watcher 验证一致的 `last_shot.all_texts`/`texts`，新鲜未命中再补一次 OCR）、guard、执行、光标回读、前后帧 diff、expect（顶层与 per-action `_expect`）、审计。post 视图字典 `_POST_VIEW_KEYS` 包含 `cached` 字段。
- **wait.py**：`run(ctx, args) -> payload`；轮询在进程内。
- **probe.py**：`run(ctx, args) -> payload`。
- **paths.py**：`resolve_home(arg_home) -> Path`；`ensure_dirs(home)`；`session_dir(home, session)`；`shots_dir`、`audit_dir`、`tmp_dir`；清理策略（shots 最多 200 张/8 小时）。
- **audio.py**：`run(ctx, args) -> payload`（op=hear）；`list_devices()`、`LoopbackCapture`（ctypes 直连 WASAPI 共享模式 loopback）、`capture_clip(...)`（VAD：等声音 → 录到静音 / 到上限）、`parse_format(raw)`、`packet_to_mono`、`resample`、`to_pcm16`、`rms_db`、`hear(home, config, args)`。纯标准库 + numpy，无子进程、无窗口。
- **asr.py**：`resolve_key(config)`（env → config）、`resolve_endpoint`、`resolve_price`、`wav_info`、`write_wav`、`upload(path, key, endpoint)`（multipart，429/5xx 重试 2 次）、`billable_seconds`、`cost_yuan`、`usage_summary`、`charge`、`check_budget`。账本 `<home>/audio/usage.json`，只留最近 90 天。
- **server.py**：dispatch 上表；任何 op 抛异常 → `ok:false,engine_error`；记录 `timings`。
- **liveframe.py**（v1.10.0）：`LiveFrameBuffer`——`start/stop/touch/hold/release/latest(max_age_ms)/mark_seq()/wait_stable(after_seq, timeout_ms, stable_frames)`；`wait_stable` 只统计 `after_seq` 之后新出现的连续一致帧，不复用动作前累计的稳定计数；`image_signature(image)` 返回 32×18 灰度指纹；不接触模型、不落盘。
- **takeover.py**（v1.10.0；v1.10.1 默认关闭）：`UserInputWatcher`（WH_MOUSE_LL/WH_KEYBOARD_LL，`dwExtraInfo == LENS_EXTRA_INFO` 的注入忽略）、`TakeoverState`（paused/kind/reason/at/count）、`TakeoverController`（`mark()/baseline()/activity_since()/poll()/cancel_check()/pause()/resume()/status()`）；`_takeover_env_enabled()` 默认 False，只有 `CU_LENS_TAKEOVER=on` 才装钩子；`enabled=false` 时 `activity_since()/poll()` 恒 False（真人输入不暂停），但 `pause()/is_paused()/cancel_check()` 仍生效（停止按钮/急停）；`baseline()` 首次调用落基准、`resume()` 重置；`LENS_EXTRA_INFO=0x4C4E5301` 与 `input.py` 的特征戳一致。
- **overlay.py**（v1.10.0）：`OverlayModel`（条目校验/原子 upsert/delete/clear/prune/淡出 snapshot，总条目数最多 64，超出淘汰最旧）、`render_items_image(items,w,h,origin)`（纯 Pillow，可单测）、`_Win32Overlay`（独立 UI 线程：layered 穿透标注窗 + 非穿透停止/恢复按钮窗，`UpdateLayeredWindow`，`SetWindowDisplayAffinity(0x11)`）、`OverlayController`（`apply/clear/set_active/status/on_stop_button/close`；暂停时按钮保持可见并切到恢复模式，`status` 含 `stop_button_mode`）。
- **speed.py**（v1.10.0）：`SPEEDS`、`normalize/resolve/profile/all_profiles`；三档参数 `move_ms/drag_ms/inter_action_ms/type_pace`。

---

## C. Node 层契约

`index.js` 导出 `apply(ctx, config)`、`name`、`inject=['tools']`、`Config`（可选）。
工具名固定（**避免与 dsh-cu-n1 的 `cu_*` 撞名**）：`lens_screenshot / lens_act / lens_probe / lens_wait / lens_vis / lens_hear / lens_overlay / lens_remember / lens_recall / lens_forget / lens_memory / lens_status`（**12 个基础工具**；另有放权层 `lens_harness` / `lens_toolkit` 与按工作区热注册的 `lens_ws_*`）。文档里讲能力时可以写「截屏工具」，但 schema/注册名必须是 `lens_*`。
- `lens_act` 参数（v1.10.0）：新增 `return_image`(bool，默认 true；对应引擎 `return_image`)，返回新增 `post`（动作后截图/清单，含 `image` 附件与 `image_path`/`image_supported`）、`change_summary`、`image`、`image_path`、`image_supported`、`post_note`、`took_over`、`paused`；收到引擎 `took_over/paused/user_paused` 时同步 `bridge.setPaused(true, ..., 'took_over'|'panic')` 与 `hotkeys.syncFrozen(true)`。
- `lens_status` / 桥（v1.10.0）：暂停时若引擎仍 running，`lens_status` 可用 `allowPaused:true, noRestartOnTimeout:true` 发只读 `control action=status`（超时仅放弃查询、不重启引擎）；`bridge.interrupt(reason,{keepProcess:true})` 只清在途/排队请求、保留引擎进程（屏上停止按钮用）。
- 宿主取消（`AbortSignal`，2026-12-26 增补）：`bridge.request(op,args,{signal})`；`wait`/`act`/`hear` 为可取消 op——排队/启动等待中被取消立即移出队列并拒绝（不派发、无副作用）；在途被取消写 `<home>/tmp/cancel-<pid>-<id>-<ts>-<rand>.flag` 并经 `args._cancel_file` 传给引擎，调用方立即收到 `EngineError('cancelled')`，引擎迟到响应按请求 id 吞掉并删除取消文件；`see`/`probe` 等在途不可取消 op 等引擎完成再拒绝/返回（避免假取消）；`stop`/`killSync`/`interrupt(!keepProcess)`/引擎退出时清理取消文件与 stale 记录。`lens_wait` 对取消响应规整 `cancelled:true, matched:false`；`render.js` 对 `cancelled` 给提示「调用已被取消（用户中止了这次工具调用）：不要重试，等用户的新指令。」
- `lens_overlay` 参数：`items`（对象数组，schema 仅列可用字段，引擎按类型校验必填坐标/文本）、`clear`、`delete`、`delete_ids`、`ttl_ms`(200..600000)。
- `lens_status` 参数：`action` ∈ `status|resume`；返回新增 `paused`、`control`（速度档/活帧/叠加层/接管状态）、`config.speed` 等；`resume` 先清 Node 侧冻结（`hotkeys.resume()` + `bridge.setPaused(false)`）再握手/`control resume`。
- `lens_remember` 参数：`text`(必填，≤2000)、`kind`(8 种，默认 `note`)、`scope`、`tags`(≤20，与引擎一致)、`topic`(≤200)、`supersedes`(≤8)、`ttl_days`(1..3650)、`valid_from`、`valid_until`、`wrong`/`right`(≤500)、`trigger`(≤500)、`confidence`(0..1)、`source`、`evidence_note`(≤500)。
- `lens_recall` 参数：`query`、`scope`、`kind`、`status`、`include_expired`、`limit`（默认 10，范围 1..100，Node 与引擎一致）、`full`（默认每条 180 字预览、触发 40 字，v1.14.0 起；v1.12–v1.13 为 80/30；`full:true` 返回完整正文不截断，最多列 20 条）、`useful`。
- `lens_forget` 参数：`id`。
- `lens_memory` 参数：`action` ∈ `status|maintain|confirm|retire|card|export`；`id`/`ids`（confirm 二选一）、`reason`、`max_chars`（200..2000）。`status` 映射到引擎 `list`，返回里附 `card_path`。
- 每个工具 schema 用 snake_case；`output.schema={type:'json'}`；`render(_args, value)` 返回 blocks。
- `cu_screenshot` 的 render：文本摘要（图尺寸/屏幕尺寸/缩放/窗口/控件清单/文本清单/notes）+ `{type:'image', attachment}`。
- 渲染里**必须**包含「图上编号点不到时改用 find / 坐标」的提示；控件清单格式：`#3 [控制] 关闭，开始操作 @(1919,1354)`。
- `cu_act` 的 render：逐条 `✔/✖/跳过`、目标、`changed` 三态的中文说明、拒绝原因、下一步建议；批次里有失败时再附一条「稳定规律可记成 pitfall」的提示（整批只一次；顶层 `bad_args` 不加）。
- 错误语义：参数写错 → **throw**（工具错误）；没找到/被拒/超时 → 正常结果 + `ok:false` 而**不 throw**（除 `bad_args`），让模型看到原因。
- `exec.agent.session.id` 作为 session；`ctx.get('attachments')` 保存图片后返回 `image` 字段；无附件服务时返回 `path`。
- 配置默认值：`pythonPath:null`（自动探测）、`home:null`（= `$DSH_HOME/storages/cu-lens`，Node 侧解析：`process.env.DSH_HOME` → `%USERPROFILE%/.dsh`）、`maxWidth:1024`、`postMaxWidth:1024`（v1.14.0 起，v1.12–v1.13 为 800/640）、`compactTools:false`（v1.12.0；true 时 12 个基础工具合并为单个 `lens` 元工具，参数 `{tool,args}`，分发到同一份子工具实现，渲染把结果文本里的 `lens_xxx`/`cu_xxx` 改写为 `lens(tool:"xxx")`；harness/toolkit 不受影响。v1.14.0 起紧凑层 `tool` 不再限死 `enum`，支持 `click`/`focus_window`/`windows` 等直达名，并在 `mapCompactCall`/`relaxCompactToolArgs` 对紧凑调用做别名与数值范围容错——如 `memory card` 的 `max_chars` 自动夹到 200..2000；经典模式保持严格 `bad_args` 不变）、`ocrLang:''`（系统语言）、`visDefault:true`、`memoryInject:true`（静态规矩段）、`memoryCard:true`（动态卡片段）、`memoryCardTtlMs:600000`（10 分钟，1..3_600_000）、`engineTimeoutMs:30000`、`waitMaxMs:1200000`。
- 自动探测 Python：`config.pythonPath` → `CU_LENS_PYTHON` → `%USERPROFILE%\.dsh\dsh-runtimes\*\dependencies\python\python.exe` 里版本可用的第一个 → PATH 的 `python`。启动后 `hello` 不成功 → 工具报错说清怎么配。
- 退出：`ctx.effect(() => () => bridge.stop())`；`process.on('exit')` 兜底 kill。
- 测试可覆盖：`config.engineCommand` / `config.engineArgs`（默认 python / `['-u', serverPy]`），供 fake engine 用。

---

## D. 测试文件约定

- `test-engine/test_*.py` + `python -m unittest discover -s test-engine -p "test_*.py"`；不得依赖 pytest。
- `test/*.test.mjs` + `node test/x.test.mjs`；统一输出末行 `RESULT <name> pass=<n> fail=<n>`，失败退出码 1。
- 记忆：引擎用例在 `test-engine/test_memory_v2.py`，Node 用例在 `test/plugin.test.mjs`，非 GUI 集成验证用 `tools/verify_memory.mjs`（40 断言）。
- `fixtures/fixture_app.py`：Tk 窗口，无 topmost；点击按钮写 `fixtures/.state.json`（含 submitted/reset/clicks），供 E2E 校验；`--state <path>` 可改。
- `fixtures/pages/`：内置 3 个离线测试页（05-course-select、07-wechat、10-spreadsheet）及其依赖，供 fixture 与自测使用。
- `tools/verify.mjs`：启动引擎（真实 Python）→ hello / see（fixture 窗口）/ find / probe / wait / 审计存在性 → 打印 `VERIFY pass=N fail=M`；失败退出 1。不得注入键鼠；它会启 fixture 窗口，**不是**记忆验收。
- `tools/verify_memory.mjs`：记忆非 GUI 验证（真实引擎、临时 home、`CU_LENS_FAKE_INPUT=1`）：hello → remember/recall/过滤 → 过期 activity → 卡片 → confirm → maintain → forget → probe.status；不截图/不切前台/不发键鼠；末行 `VERIFY-MEMORY pass=40 fail=0`。
- `tools/bench.mjs`：连续 10 次 see + 20 次 find + 5 次 diff，输出 P50/P95。
- `test-engine/test_skydive.py`（v1.10.0）：`speed/liveframe/takeover/overlay/hotkey_helper.DoubleEscDetector`、wait 活帧覆盖判断、停止/恢复按钮状态机纯逻辑与渲染单测（不碰真实键鼠/窗口）。
- `test/hotkeys.test.mjs` 增补：双击 Esc 配置/参数、`forcePanic`/`resume`/`syncFrozen` 状态、停止按钮 keepProcess 选项、暂停中 allowPaused / keepProcess 桥测试、双击 Esc 纯逻辑 Python 自检。
- `tools/verify_skydive.mjs`（v1.10.0）：真实引擎 + `CU_LENS_FAKE_INPUT=1` 离线验收（活帧 frame_age、act 同轮回帧 post、post 分析带 marks、变化摘要、叠加层不污染截图、TTL 自动移除、30ms wait 轮询、control status/resume）；末行 `SKYDIVE-VERIFY pass=N fail=M`。
