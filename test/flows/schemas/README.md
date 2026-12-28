# 放权2.0 流程工具通用框架 · 规格附录（schemas / examples / 自检脚本）

> **定位（先读这句）**：本目录是**规格附录**，不是插件实现。它把流程工具通用框架的清单 / 账本 / 信号 / 审计 / inflight / 结果字段落成机器可读 JSON Schema（draft 2020-12），并附带示例与自检说明，方便实现者对照与验收。
> 仓库内只随包保留 6 份 schema 夹具与说明；语义校验以 `lib/flowSchema.js` 的 `validateFlow` 为准。
>
> 目录：`test/flows/schemas/`（本目录）。

---

## 1. 文件清单

| 文件（本目录内） | 对应定稿位置 | 校验示例 |
|---|---|---|
| `flow_manifest.schema.json` | `.lens/flows/<name>.json`（草稿 `_drafts/<name>.json`、历史 `_history/<name>@v<N>.json` 同格式） | `examples/manifest_external_send.json`、`manifest_external_cond.json`、`manifest_local_write.json`、`manifest_read.json` |
| `flow_ledger.schema.json` | `<home>/flows/<wsKey>.json` | `examples/ledger_example.json` |
| `flow_signals.schema.json` | `<workspace>/.lens/flows/_signals.json` | `examples/signals_example.json` |
| `flow_audit_line.schema.json` | `<home>/flows/<wsKey>.audit.jsonl` 的**单行对象**（两类行 `oneOf`：`host_ask`/`host_approval_denied` 统一 7 键简式 `{ts, run_id?, flow, event, risk, confirm_mode, action}`；`confirm`/`run`/`install`/`rollback`/`retire`/`auto_disable` 用 §5.5 模板字段） | `examples/audit_example.jsonl`（10 行，逐行校验） |
| `flow_inflight.schema.json` | `<home>/flows/inflight-<wsKey>.json`（对象必填 `ws_key`，同账本 wsKey 口径；外发首个 `act` 前先入 `activeRuns` 再原子写；`finally` 先删文件再移出 `activeRuns`；成对操作串行） | `examples/inflight_example.json` |
| `flow_result.schema.json` | `lens_flow_<name>` 返回给模型的 payload（§4.5 **三种形状**：成功 / 运行时失败 / 执行前拒绝；`post` 回帧口径见 §4.5/R-18）。**DSH 0.4.0 适配**：success/failure 增加两个可选普通字段 `attachment`（回帧附件引用）与 `fallback_hint`（自动停用提示）——0.4.0 只接受 lossless JSON 且 render 收到的是快照副本，原 0.3.0 的 non-enumerable `__attachment`/hidden `fallback_hint` 无法传递 | `examples/result_success_example.json`、`result_failure_example.json`、`result_failure_unknown_example.json`、`result_rejection_example.json`（`duplicate_call` 执行前拒绝最小形状；执行前拒绝另含入口已 aborted 的 `cancelled`） |
| `check_examples.mjs` | ——（独立自检脚本，纯 Node ESM，无依赖） | —— |
| `README.md` | 本文件 | —— |

`<home>` = `%USERPROFILE%\.dsh\storages\cu-lens`；`wsKey = sha256(规范化后的工作区绝对路径).slice(0,16)`（规范化 = 盘符小写 + 反斜杠 + 去尾分隔符）；`<workspace>` 即工作区根。

示例清单说明：
- `manifest_external_send.json` / `manifest_external_cond.json`：**原样抽取自定稿 §3.10 示例 A / B**（字段、取值、顺序一致）。
- `manifest_local_write.json`：自写（`note_search`，2 步 `click(find)` → `type(text:"{{query}}")`，`risk:"local_write"`，带 `scenario.process`，无 `confirm_mode`）。
- `manifest_read.json`：自写（`editor_ready_check`，无 `do`；`when` C2 + 纯等待 `expect` 且显式 `expect_ms`；第 2 步 `when` 参数选支；`risk:"read"`，`scenario` 只有 `title_contains`+`class`）。
- `ledger_example.json`：5 个 flow：`active`(external/every)、`locked`(first_n/confirm_first_n=2/`locked_reason:"unknown"`)、`stale`(`stale_reason:"gate_block"`)、`active`(local_write，`confirm_mode:null`)、`retired`(read，`confirm_mode:null`)；`history[]` 含 `install` / `reapprove` / `superseded` 示例，且每个流程的当前批准版都有一条归档记录（定稿 §7.4「每次批准成功归档被批准清单字节，当前批准版也在 `_history`」）。计数按 `fail = runs − ok` 核对：`chatapp_send` 3/3/0、`chatapp_send_cond` runs 4/ok 1/**fail 3**/unknown 2、`legacy_notify` runs 3/ok 0/**fail 3**/gate_block 3、`note_search` 3/3/0、`editor_ready_check` 5/5/0；子计数（`gate_block`/`paused_abort`/`unknown`）按 §7.1 各行口径累加、与 `fail` 不严格互斥。
- `audit_example.jsonl`：10 行，覆盖全部 8 种事件（`host_ask` 2 行分别带 `action:"install"`/`"run"`，`run` 2 行含外发与 local_write）；`host_ask`/`host_approval_denied` 统一 7 键简式 `{ts, run_id?, flow, event, risk, confirm_mode, action}`（3 条 host 行均符，不记 `steps_*`/`outcome`/`params`/`session_id`），其余事件带 §5.5 模板字段。
- `result_rejection_example.json`：执行前拒绝（`duplicate_call`）最小形状，只有 `ok`/`flow`/`error`，`error.detail?` 示范可选对象；执行前拒绝另含入口已 aborted 的 `cancelled`（零动作、未进入执行器）及管理工具码 `not_found`/`target_invalid` 等（`error.code` 为任意非空字符串，不枚举）。
- `inflight_example.json`：全部字段含必填 `ws_key`（小写 hex16，同账本 wsKey 口径）+ 可选 `pid`。
- 示例里的 hex 串与 epoch ms 是**占位数据**（确定性生成的合法 16/64 位小写 hex 与 2026-12 的毫秒时间戳），仅用于格式演示。

---

## 2. 每个文件：路径 / 写入方 / 原子写 / 损坏回退

| 文件 | 写入方（定稿 §9.1 规划） | 原子写 | 损坏 / 异常回退 |
|---|---|---|---|
| 清单 `.lens/flows/<name>.json` | 用户/标准文件工具或 `lens_flow draft` 写 `_drafts/<name>.json`；`install` 移入 `flows/`（每次批准成功即归档被批准清单字节到 `_history/<name>@v<N>.json`）；`rollback` 从 `_history` 恢复 | 定稿 §3.1 只明确账本为 `tmp+rename`，清单未单列。**附录建议**：draft/install/rollback 写清单同样 `tmp+rename`（不改变定稿语义） | 校验不过不落盘（draft）；加载/运行前校验不过不注册、不执行；**坏清单不拖垮其它流程**；永不自动删文件；草稿 >7 天只在 `status` 提示过期 |
| 账本 `<home>/flows/<wsKey>.json` | `lib/flowLedger.js`：`install`/`retire`/`rollback`、每次真实调用后回写、状态机迁移（sync/调用时 O(n) 惰性迁移） | `tmp+rename`，并保留上一版 `.bak`（定稿 §3.1） | 损坏 → 读 `.bak` 恢复；都坏 → **fail-closed：不注册任何 flow**（定稿 §3.1/§9.3 E 组）。≤64 条 |
| 信号 `<workspace>/.lens/flows/_signals.json` | `lib/flowLedger.js` 信号读写（`lens_act` 成功批次记账 → turn-stopping 结算 → 动态段提示/忽略/静音时更新） | 定稿未单列。**附录建议**：同样 `tmp+rename` | 定稿未规定损坏回退。**附录建议**：信号只是候选提示、不是安全状态（§12 结论②），坏文件/超限可按空信号重建或裁剪（≤8 KB、≤64 条、TTL 14 天），**不得阻断主流程，也不得触发任何自动起草/启用** |
| 审计 `<home>/flows/<wsKey>.audit.jsonl` | `lib/flowLedger.js` 审计追加（每次 run/install/rollback/retire/auto_disable/confirm/host_ask/host_approval_denied 一行；`host_ask`/`host_approval_denied` 统一 7 键简式 `{ts, run_id?, flow, event, risk, confirm_mode, action}`（`action` ∈ `install|rollback|retire|run`；不记 `steps_*`/`outcome`/`params`/`session_id`；不含 reason 全文）） | append-only 追加整行；>1 MB 轮转（定稿 §5.5） | **写失败不阻断**流程；读取方按行解析，坏行跳过。严禁参数原文/键入文字/OCR 文本/窗口标题原文（schema 两类行均为 `additionalProperties:false`，键集合锁死） |
| inflight `<home>/flows/inflight-<wsKey>.json` | `lib/flowExec.js`：外发流程首个 `act` 前**先入本进程 `activeRuns` 再原子写**本文件（写失败 → `internal_error`、零动作并移出 `activeRuns`）；每次 run 结束（成功/失败/暂停/异常）在 `finally` **先删本文件（仅当文件内 `run_id` == 本次 run）再移出 `activeRuns`**；成对操作对同一 wsKey 串行、不交错（定稿 §5.4/D6） | 原子写；**写失败 → `internal_error`，零动作**（定稿 §5.4/D6） | 启动/sync/status 发现遗留 inflight（`run_id` 不在本进程 `activeRuns`）→ 该 flow 置 `locked`（`locked_reason:"inflight"`），**保留文件待用户处理**，不自动清；解除只走用户同意 + 宿主 ask 的 `rollback(unlock:true)` / `install` / `retire` |
| 结果 payload | `lib/flowExec.js` 组装并渲染 | 不落盘（内存返回） | 所有异常收敛为 `{ok:false, error}`；不向宿主抛异常（R14）；错误透传前剥离 `error.detail.chunk`；回帧 `post` = 最后带图 act 响应（单动作失败无图）→ 否则最近成功 act 的 post → null；运行中取消/中断归一 `user_paused` 时 `error.detail.reason` ∈ `bridge_interrupted|cancelled` |

---

## 3. 与仓库的关系

本目录在插件仓库中随包保留 6 份 schema 与说明；完整示例、自检脚本与设计期验证资料不随仓库分发，语义校验以 `lib/flowSchema.js` 的 `validateFlow` 为准。

## 4. 校验器能表达什么、哪些只能由 `validateFlow` 做

`check_examples.mjs` 的 `validateSchema()` 只实现本目录 schema 用到的关键字：
`type`（含 integer 判定、可为数组）、`properties`、`required`、`additionalProperties`（`false`，**外加唯一扩展：值可以是子 schema**，用于 `flows` map / `params` map 这类动态键对象）、`enum`、`pattern`（按 JS 正则、字符串长度按 JS `String.length`）、`minLength`/`maxLength`、`minimum`/`maximum`、`items`、`minItems`/`maxItems`、`oneOf`/`anyOf`/`allOf`、本地 `$defs`/`$ref`（仅 `#/$defs/<name>`）、`const`。**不支持也不允许**其它关键字：脚本会报错而不是静默忽略（`metaCheckSchema()` 逐份元检查；`$defs` 必须全部被引用）。

### 4.1 schema 自己能表达的（结构层）
- 顶层/步骤/`do`/`when`/`expect`/`scenario`/matcher 的闭集与必填、枚举、数值范围、字符串长度、`{{` 禁止（`pattern` 负向前瞻）；
- `do` 的 6 种动作（click 族 / type / key / scroll）用 `oneOf` 互斥；`when` 的 5 种形状（C1a/C1b/C2/C3/C4）用 `oneOf` 互斥；`expect` 的 4 模板用 `oneOf` 互斥；
- `steps` 1..12、每步 `do`/`expect` 至少一个（`anyOf`）；`scenario`/matcher 至少 1 键（`anyOf`）；
- `params` 根只允许 `{type,properties,required,additionalProperties}` 且 `type:"object"`、`additionalProperties:false`、`required` 为字符串数组（**但属性数量、每个属性的关键字白名单、`required` 是否等于 `properties` 全部键——schema 表达不了，语义校验做**）；
- 账本/信号/审计/inflight/结果字段的类型、枚举、范围、闭集：账本 `confirm_mode`/`confirm_first_n`/`locked_reason`/`stale_reason` 可空且枚举（`unknown|inflight`、`gate_block`），`history[].reason` 枚举 `install|reapprove|rollback|superseded`；`state.needs_reapproval` 原因码（`flow_hash_changed`/`not_approved`/`manifest_missing`）与计数口径（`runs`/`ok`/`fail = runs − ok`/`gate_block`/`paused_abort`/`unknown` 子计数）写在 schema `description`；审计 `params` 每项 `{len,sha8}` 摘要形状；审计两类行 `oneOf`（`host_ask`/`host_approval_denied` 为 7 键简式：必填 `ts`/`flow`/`event`/`risk`/`confirm_mode`/`action` + 可选 `run_id`，`risk` 非空、`confirm_mode` 可 `null`（非外发）、`action` ∈ `install|rollback|retire|run`，不记 `steps_*`/`outcome`/`params`/`session_id`；其余事件用 §5.5 模板字段）；inflight 全字段必填（含 `ws_key`）+ 可选 `pid`；结果 `steps[].why?` 可选（仅 `skipped` 步，枚举 `when_false`，定稿 §4.2 `skipped(why:"when_false")`）；`error.detail` 可选对象（若出现 `reason` 仅允许 `bridge_interrupted|cancelled`）；
- 结果 payload 的**三种形状**（`oneOf` + `ok` 的 `const true/false` + `additionalProperties:false` 互斥）：成功 / 运行时失败（含回帧 `post` 口径）/ 执行前拒绝最小形状（含入口已 aborted 的 `cancelled`）。

### 4.2 只能由 `validateFlow`（对应 `validateFlowSemantics`）做的语义规则清单
1. **文件/元信息**：`name` 必须等于文件名 `<name>.json`；`description` 长度 1..110、不以 `[` 开头、不含 `{{`；`example` 必须通过 `params` 校验、`JSON.stringify(example)` 紧凑长度 ≤60、不含 `{{`；清单紧凑字节 ≤64 KB、`params` 紧凑字节 ≤16 KB（文件层还需 UTF-8 去 BOM、≤64 KB、可解析）。
2. **confirm 出现条件（清单）**：`confirm_mode` 仅在 `risk=="external_effect"` 时允许出现；`confirm_first_n` 仅在 `confirm_mode=="first_n"` 时允许出现（出现即 1..10；`first_n` 时缺省为 1）。账本里非外发流程的 `confirm_mode`/`confirm_first_n` 记 `null` 或省略，审计里非外发流程的 `confirm_mode` 记 `null` 或省略（定稿 §6.6 / R-09），不得对非外发要求确认模式。
3. **`scenario`**：至少 1 键；每个值非空（本脚本按 `trim()` 后非空判定）、≤60、不含 `{{`；**所有含 `do` 的流程必须 `scenario.process` 非空**（D1，不只外发）；`read` 流程可只写 `title_contains`/`class`。
4. **`params`**：属性 ≤8 个；每个属性只允许 `type`（`string|number|integer|boolean`）、`description`（1..80，可选）、`enum`（非空、元素与 `type` 同型、**仅 string/number/integer，不可用于 boolean**）、`minLength`/`maxLength`（仅 string；`minLength ≥1`、`maxLength ≤1000`、min ≤ max）、`minimum`/`maximum`（仅 number/integer）；`required` 必须**精确等于** `properties` 的全部键（无缺、无多、无重复）；`additionalProperties:false`；属性 `description` 不含 `{{`。
5. **`risk` 下界（强制）**：
   - `read` ⇔ 没有任何 `do` 步：含 `do` 却标 `read` → 报错；**没有任何 `do` 却标 `local_write`/`external_effect` 也报错**（见 §6.3 待确认项）。
   - 任一 `do` 步存在 → risk 至少 `local_write`。
   - 任一 `key` 步归一化后主键为 `enter`（`enter`、`shift+enter`、`ctrl+enter` 等，按 guard `canonical_combo` 口径）→ 必须 `external_effect`。
   - 存在 `type` 步，且其后出现**任意** `key` 或 `click` 族步（`click`/`double_click`/`right_click`）→ 必须 `external_effect`（R-07/D2-7）。
   - `external_effect` 额外：不得有 `on_fail:"continue"`；不得有 `focus_window`；`scenario.process` 必须非空。
   - **下界报错统一码（R-37/§5.1）**：所有 risk 下界 / `read ⇔ 无 do` 违规统一报 `{path:"risk", code:"E_RISK", message}`（本脚本内部 path 记 `$.risk`；**不用** `E_RISK_LOWER`，也不指到 `steps[i].do`）；自测 6 个 risk 反例（含 4 个下界反例）同时断言 `code` 与 `path`。
6. **步骤**：1..12 步；未知步骤键拒；`do` 与 `expect` 至少一个；`expect_ms` 300..15000 且**仅当本步有 `expect` 时允许**；**无 `do` 的纯等待步必须显式写 `expect_ms`**（带 `do` 且有 `expect` 可省，缺省 3000）；`on_fail` ∈ `abort|continue`，`continue` 仅当 `risk != external_effect` 且本步有 `do`（纯等待步不得 `continue`）。
7. **`do`**：动作白名单 `click/double_click/right_click/type/key/scroll`；**`focus_window` 一律拒并报 `E_DO`**；各动作字段严格闭集（click 族仅 `action/find`；type 仅 `action/text/replace?`，禁 `submit` 与任何目标字段；key 仅 `action/key`；scroll 仅 `action/find/amount?/direction?`，`find` 必填、`amount` 1..100 整数、`direction` ∈ `up|down`）；`key` 为**字面量**（含 `{{` 即拒），静态拒：裸修饰键、任何含 `win` 的组合（`meta/super/windows/cmd/lwin/rwin` 别名归一为 `win`）、guard 默认黑名单 `alt+f4 / ctrl+esc / ctrl+shift+esc / ctrl+shift+enter / ctrl+alt+del / win+r / win+l / win+x / win+i`（按 guard 的子集规则：如 `ctrl+alt+f4` 也命中 `alt+f4`）。
8. **`when`**：4 模板（5 形状）键闭集互斥；C1 `param` 必须是已声明参数，`equals` 类型与声明类型一致（string/number/integer/boolean 严格），`in` 非空、元素同型、仅用于带 `enum` 的 string/number/integer 参数且值 ⊆ `enum`；C2 `state` 可省（缺省 appear），C3 不允许 `state`，C4 `text` 1..100；matcher 键闭集 `{title_contains, process, class}` 至少 1 键、值 1..60，`title_contains` 允许占位符，`process`/`class` 不允许 `{{`。
9. **`expect`**：恰 1 键，∈ `text|text_gone|window|window_gone`，值 1..100，四处均允许占位符。
10. **占位符 `{{name}}`**：语法 `\{\{[a-z][a-z0-9_]{0,23}\}\}`；`name` 必须在 `params.properties` 且为 `string` 类型；白名单字段仅 `do.text`（type）、`do.find`（click 族与 scroll）、`when.text`、`when.window.title_contains`、`when.foreground.title_contains`、`expect` 四值；`{{{{` 是字面 `{{` 的唯一写法、**且仅在白名单字段有效**（非白名单字段不做转义解析、按普通文本对待，出现 `{{` 仍报错；白名单字段校验时先整体消耗 `{{{{` 再看残留 `{{`）；非法/未闭合/未声明报错；**非白名单字段出现 `{{` 报错**（`key`、`process`、`class`、`state`、`direction`、`description`、`params.*.description`、`example`、`scenario`、`when.equals`/`in` 的 string 值、matcher 的 `process`/`class` 等）。**静态校验只扫模板字符串本身**；参数值按字面插入、不二次扫描：运行时实参文本即使含 `{{x}}` 也合法、不报错、不展开（定稿 §3.5，R-05/D2-10-2）；`example` 仍拒 `{{`（它是清单字段、属非白名单字段，不是运行时实参）。**替换时机**：步首求值 `when` 前替换 `when` 白名单字段、发 `do` 前替换 `do.text`/`do.find`、发 `wait` 前（含纯等待步）替换 `expect` 字符串值；同一份 args、每处独立单遍、不提前预替换。
11. **拼装描述 ≤200 硬顶 / 公式最大 186（定稿 §3.2 / R-12/D2-11-3、R-36）**：`description + "；例 " + JSON.stringify(example) + "；" + (risk==="external_effect" ? "[流程 v"+version+"｜外发]" : "[流程 v"+version+"]")`；**非外发轻标 `[流程 v<N>]`、外发 `[流程 v<N>｜外发]`（不存在空分隔符的写法）**。上界 = description ≤110 + `；例 ` 3 + example 紧凑 ≤60 + `；` 1 + 轻标 ≤12 = **最大 186 字符**；拼装 >200 硬顶报 `E_DESC_LEN`（仅在部件超限时触发）。四份示例重算后分别为 **80 / 121 / 77 / 111**，均 ≤200（按 JS `String.length`）。
12. **warning（不阻断）**：`key` 归一化主键为 `enter` 的步之后仍有无条件 `do` 步（无 `when`；互斥 `when` 分支不算）→ `W_ENTER_THEN_DO`。
13. **运行时兜底（不属于 JSON 静态校验，本脚本不测；`validateFlow`/`compileFlow`/执行器必须做）**：替换时机同上；单遍、非递归、字面量替换（参数值里的 `{{x}}` 不再展开，替换只写字符串叶）；替换后 `do.text` 1..1000 字且**不含 `\n`/`\r`/`\t`**、`find` 1..100 字、`when`/`expect` 文本 1..100 字；超限或含换行/制表 → `bad_args`，零请求零动作。**入口一次性全步替换预检（定稿 §3.5/R-20）**：进入执行器前，用实参对**所有步**的模板白名单字段（`when`/`do`/`expect`，不做 when 分支裁剪）各做一次单遍替换并校验（`type.text` 1..1000 且不含 `\n`/`\r`/`\t`、`find` 1..100、when/expect 文本 1..100）；任一步超限或含控制字符 → `bad_args`，零请求零动作（预检只校验、不改写清单或步骤；执行期仍按各步时机替换，同一实参、同一结果）。

> 另：`check_examples.mjs` 对非清单示例还做了少量**附录补查**（不是 schema 也非定稿原文细则）：
> - 账本：`flows` 键名匹配流程名正则、≤64 条；`confirm_first_n` 仅在 `confirm_mode=="first_n"`（且非 `null`）时允许出现；`history[].reason` / `locked_reason` / `stale_reason` 由 schema enum 校验；另补查 **`fail == runs − ok`**（运行时失败次数，含 `unknown` 锁）。
> - 信号：`fp` 唯一、`last_at ≥ first_at`、`notified_at ≥ first_at`、`muted_until ≥ last_at`、紧凑 JSON ≤8 KB。
> - 审计：每行 `steps_done ≤ steps_total`（二者均为整数时）；两类行形状由 schema `oneOf` 锁死（`host_ask`/`host_approval_denied` 必填 `ts`/`flow`/`event`/`risk`/`confirm_mode`/`action` + 可选 `run_id`，不得带 `steps_*`/`outcome`/`params`/`session_id` 等）；`action` 仅这两类行允许。
> - 结果 payload：`failed_step.code == error.code`；`failed_step.action_code` 仅在 `code=="action_failed"` 时出现且此时必填；执行前拒绝最小形状只允许 `ok`/`flow`/`error`（schema `additionalProperties:false` + 语义补查），执行前拒绝含 `cancelled`（仅入口已 aborted）；`error.detail` 若出现 `reason` 仅允许 `bridge_interrupted`/`cancelled`（schema enum；`interrupted`/运行中 `cancelled` 归一 `user_paused` 时保留原因）；`post` 回帧语义（最后带图 act 响应（单动作失败无图）→ 否则最近成功 act 的 post → null）为文档口径，schema 约束形状 `object|null`。

**引擎码 `ambiguous` 澄清（R-13/D2-11-4）**：引擎没有独立的 `ambiguous` 结果码——定稿简称的引擎码 `ambiguous` 实为 `not_found` 且 `error.detail.ambiguous===true`；计数与归类同 `not_found`（注入前拒绝计入 `consecutive_fail`）。`flow_result.schema.json` 的 `error.code` 为任意非空字符串，不枚举；`failed_step.action_code` 同理不枚举（写入 `not_found` 等引擎动作码）。

---

## 5. 示例 ↔ schema 对照（附最小说明）

| 示例文件 | 通过什么 | 展示要点 |
|---|---|---|
| `examples/manifest_external_send.json` | `flow_manifest.schema.json` + 语义校验 | 定稿 §3.10 示例 A：click → type(`{{text}}`) + expect → key(`enter`) + expect；`confirm_mode:"every"`；拼装描述 80 字 |
| `examples/manifest_external_cond.json` | 同上 | 定稿 §3.10 示例 B：参数选支 `equals`（bool / string）、C4 `when.text`、纯等待步、互斥 when 发送步；拼装描述 121 字 |
| `examples/manifest_local_write.json` | 同上 | 2 步 `click(find)` → `type("{{query}}")`；`scenario.process` 必填；无 `confirm_mode`；拼装描述 77 字 |
| `examples/manifest_read.json` | 同上 | 无 `do`；C2 `when.window`、C1a `equals`、纯等待 `expect`+显式 `expect_ms`、`expect.text` 占位符、`expect.window_gone`；`scenario` 只有 `title_contains`+`class`；拼装描述 111 字 |
| `examples/ledger_example.json` | `flow_ledger.schema.json` + 轻量补查（含 `fail == runs − ok`） | 5 个 flow：`active`(external/every，runs 3/ok 3/fail 0，history v1 install)、`locked`(first_n/confirm_first_n=2/`locked_reason:"unknown"`/last_error，runs 4/ok 1/**fail 3**/unknown 2，history v2 install + v1 superseded)、`stale`(`stale_reason:"gate_block"`，runs 3/ok 0/**fail 3**/gate_block 3，history v3 `reapprove` + v2/v1 `superseded`)、`active`(local_write，`confirm_mode:null`，runs 3/ok 3/fail 0，history v1 install)、`retired`(read，`confirm_mode:null`，runs 5/ok 5/fail 0，history v2/v1 install)；均满足 fail = runs − ok |
| `examples/signals_example.json` | `flow_signals.schema.json` + 轻量补查 | 2 条信号：一条带 `notified_at`，一条带 `ignored_count`+`muted_until` |
| `examples/audit_example.jsonl` | `flow_audit_line.schema.json`（逐行） | 10 行、覆盖全部 8 种事件：`host_ask`(action install) → `install` → `host_ask`(action run) → `confirm` → `auto_disable` → `host_approval_denied`(action run) → `run`(外发 ok) → `run`(local_write ok，`confirm_mode:null`) → `rollback` → `retire`；`host_ask`/`host_approval_denied` 统一 7 键简式 `{ts, run_id?, flow, event, risk, confirm_mode, action}`（必填 `risk`/`confirm_mode`/`action`，`run_id` 可省；不记 `steps_*`/`outcome`/`params`）；`params` 只含摘要 `{len, sha8}` |
| `examples/inflight_example.json` | `flow_inflight.schema.json` | 全部字段必填（含 `ws_key`，同账本 wsKey 口径）+ 可选 `pid`；写入/清除顺序与串行见 §2 |
| `examples/result_success_example.json` | `flow_result.schema.json`（success） | §4.5 成功形状（`partial:false`、`failed_step:null`、`post`、`footer`） |
| `examples/result_failure_example.json` | `flow_result.schema.json`（failure）+ 语义补查 | 非外发 `action_failed`/`not_found`（`executed_actions:0`、单动作失败无图 → 0 个带图 act → `post:null`、`error.hint` 固定语义）；`failed_step.code == error.code == "action_failed"`，`action_code:"not_found"`（仅 `action_failed` 出现） |
| `examples/result_failure_unknown_example.json` | `flow_result.schema.json`（failure）+ 语义补查 | 外发 `expect_failed` 且已执行 2 个动作 → `unknown:true`（账本加锁）；`post` 非空（回帧 = 本 run 最后一个带图 act 响应 → 否则最近成功 act 的 post = shot 42）；`failed_step.code == error.code == "expect_failed"`，**无** `action_code`（对照上条） |
| `examples/result_rejection_example.json` | `flow_result.schema.json`（rejection）+ 语义补查 | 新增：执行前拒绝最小形状（`duplicate_call`），只有 `ok:false`/`flow`/`error:{code,message,hint,detail?}`；`detail:{window_ms:3000}` 示范可选对象；执行前拒绝另含 `cancelled`（仅入口已 aborted）；**无** `steps`/`failed_step`/`post`/`version`/`risk` |

字段缺省口径（「可省」清单）：
- **清单**：可选 `confirm_mode`（仅外发）、`confirm_first_n`（仅 `first_n`，缺省 1）、`timeout_ms`（缺省 90000）；步骤可选 `when`、`do`/`expect` 二选一（至少一个）、`expect_ms`（仅带 `expect`；纯等待步必填）、`on_fail`（缺省 abort）；`replace`/`amount`/`direction`/`when.state` 可选。
- **账本 flow 条目**：可省略或 `null` 的字段 = `confirm_mode`（**外发必填**；非外发 `null` 或省略，R-09）、`confirm_first_n`（仅 `first_n` 有值 1..10，默认 1；其它 `null`/省略）、`last_used_at`、`last_ok_at`、`last_run_steps`、`locked_at`、`locked_reason`（枚举 `unknown|inflight`，可 `null`/省略）、`stale_reason`（枚举 `gate_block`，可 `null`/省略）、`retired_at`、`state_changed_at`；**必填**含 `last_error`（可为 `null`）与 `last_success`（可为 `null`）；`history[].reason ∈ install|reapprove|rollback|superseded`；`fail = runs − ok`（`runs` = 进入执行器并得到运行时结果的次数；执行前拒绝不计；`ok` = outcome=ok 次数）；`gate_block`/`paused_abort`/`unknown` 为按 §7.1 各行口径累加的子计数、与 `fail` 不严格互斥；`state` 8 值不含 `draft`（`draft` 只在 `_drafts/`，不进账本）；`needs_reapproval` 原因码 `flow_hash_changed`/`not_approved`/`manifest_missing`（清单缺失：账本有审批记录但 `flows/<name>.json` 已不在，无文件可就地重审、走草稿 install）。
- **信号**：可省 `notified_at`、`muted_until`；`ignored_count` 必填（无忽略记 0）；总条数 ≤64。
- **审计行**：两类 `oneOf`。① `host_ask` / `host_approval_denied`：统一 7 键简式，必填 `ts`/`flow`/`event`/`risk`/`confirm_mode`/`action` + 可选 `run_id`（可新生成）；`risk ∈ read|local_write|external_effect`（非空），`confirm_mode ∈ every|first_n|auto|null`（非外发 `null`），`action ∈ install|rollback|retire|run`（非空）；**只允许**这些键（不含 reason 全文、`steps_*`/`outcome`/`params`/`session_id` 等，`additionalProperties:false`）。② `confirm`/`run`/`install`/`rollback`/`retire`/`auto_disable`：§5.5 模板字段（`ts, run_id, session_id, flow, version, sha8, event, risk, confirm_mode, steps_total, steps_done, failed_step_i, outcome, error_code, paused, took_over, elapsed_ms, params`），除 `ts`/`flow`/`event` 外按事件可省略或 `null`；非外发流程 `confirm_mode` 记 `null` 或省略；`params` 可为 `{}` 或省略；`failed_step_i` 可 `null`。**所有行**禁参数原文/键入文字/OCR 文本/窗口标题原文。
- **inflight**：可省 `pid`，其余必填（含 `ws_key`，同账本 wsKey 口径）；外发首个 `act` 前先入 `activeRuns` 再原子写，`finally` 先删文件（`run_id` 相符）再移出 `activeRuns`，成对操作串行。
- **结果 payload**：三形状之一。① success 必填 `ok:true`/`flow`/`version`/`risk`/`elapsed_ms`/`executed_actions`/`partial`/`steps`/`failed_step:null`/`warnings`/`post`（可 `null`）/`footer`。② failure 必填 `ok:false`/`flow`/`version`/`risk`/`elapsed_ms`/`executed_actions`/`steps`/`failed_step`/`error`/`warnings`/`post`（可 `null`）；可选 `partial`/`incomplete`/`unknown`/`paused`/`took_over`（boolean）、`footer`；`failed_step` 必填 `i`/`action`（可 `null`，纯等待步）/`code`/`message`，`action_code` 仅 `action_failed` 时出现；`error` 必填 `code`/`message`/`hint`，可选 `detail`（object；若出现 `reason` 仅允许 `bridge_interrupted`/`cancelled`；透传引擎错误前剥离 `detail.chunk`）；`failed_step.code == error.code`；`post` 回帧口径 = 本 run 最后一个带图 act 响应（单动作失败无图）→ 否则最近成功 act 的 post → `null`。③ rejection 必填 `ok:false`/`flow`/`error`（`code`/`message`/`hint` + 可选 `detail` object；`error.code` 任意非空字符串不枚举，含 `cancelled`（仅入口已 aborted）与管理工具 `not_found`/`target_invalid` 等），**无** `steps`/`failed_step`/`post`/`version`/`risk`。`steps[]` 中 `target`、`expect`、`tolerated`、`why` 可省（`why` 仅 `skipped` 步，值固定 `"when_false"`，定稿 §4.2 `skipped(why:"when_false")`；不进 required）。

---

## 6. 与定稿修订的同步 & 附录细化 / 待复核项

### 6.1 已与定稿 2026-12-25 第二轮修订（R-01…R-17 相关项）同步（与第三轮不一致处以 §6.3 为准）

| 项 | 定稿裁决 | 本目录落点 / 一致口径 |
|---|---|---|
| 账本 `confirm_mode`（R-09 / D2-10-1） | 仅 `external_effect` 流程有值；非外发 `null` 或省略，不得要求确认模式 | `flow_ledger.schema.json`：`confirm_mode` 移出 required、`type:["string","null"]`、enum `every|first_n|auto|null`；`confirm_first_n` 同样可空；示例 `note_search`/`editor_ready_check` 改 `null`；审计示例 local_write/retire 行 `confirm_mode:null`；§4.2/§5 口径已改 |
| 账本 `history[].reason` / 锁与过期原因（R-06 / D2-6） | `reason ∈ install|reapprove|rollback|superseded`；每次批准成功归档被批准清单字节（当前批准版也在 `_history`）；`locked_reason ∈ unknown|inflight`；`stale_reason = gate_block` | `flow_ledger.schema.json` 三个 enum（可空的可空）；示例 `replace` 改 `superseded`，补 `reason:"reapprove"` 与各流程当前批准版的归档记录；`locked_reason:"unknown"` 已在示例 |
| 结果 payload 形状（R-10 / D2-10-3、R-14、R-15） | `failed_step.code == error.code`；`action_code` 仅 `action_failed` 出现；`error.code` 为字符串（不枚举）；`error.detail?` 可选对象（`interrupted`/运行中 `cancelled` 归一 `user_paused` 时存 `reason`，枚举 `bridge_interrupted|cancelled`）；`failed_step.action` 可为 `string|null`（纯等待步）；`post` 回帧口径 = 最后带图 act 响应（单动作失败无图）→ 否则最近成功 act 的 post → `null`；`incomplete?`/`unknown?`/`paused?`/`took_over?`/`partial?` 可选 boolean；执行前拒绝最小形状 `{ok:false, flow, error:{code,message,hint,detail?}}`（含 `cancelled` 仅入口已 aborted；管理工具码 `not_found`/`target_invalid` 等 `error.code` 不枚举），无 `steps`/`failed_step`/`post` | `flow_result.schema.json` 改三形状 `oneOf`（success / failure / rejection）并加 `error.detail?`；新增 `examples/result_rejection_example.json`（`duplicate_call`）；`check_examples.mjs` 加 `checkResultSemantics()` 校验 `failed_step.code == error.code` 与 `action_code` 仅 `action_failed`（且此时必填）；`result_failure_example.json`（`action_failed` 带 `action_code:"not_found"`）与 `result_failure_unknown_example.json`（`expect_failed` 无 `action_code`）作语义对照 |
| 审计事件与 `action`（R-04 / D2-4） | 8 事件 `run/install/rollback/retire/auto_disable/confirm/host_ask/host_approval_denied`；`host_ask`/`host_approval_denied` 两行统一 7 键简式 `{ts, run_id?, flow, event, risk, confirm_mode, action:"install|rollback|retire|run"}`（不含 reason 全文；不记 `steps_*`/`outcome`/`params`） | `flow_audit_line.schema.json` 改两类行 `oneOf`；`host_ask`/`host_approval_denied` 分支必填 `ts`/`flow`/`event`/`risk`/`confirm_mode`/`action` + 可选 `run_id`（7 键简式；`risk` 非空、`confirm_mode` 非外发可 `null`、`action` enum `install|rollback|retire|run` 非空）；其余事件分支用 §5.5 模板字段且除 `ts/flow/event` 外可省/可 `null`；两分支均 `additionalProperties:false`（参数原文/键入文字/OCR 文本/窗口标题原文字段一律不在白名单）；`examples/audit_example.jsonl` 扩为 10 行（补 `confirm`、带 `action` 的 `host_ask`、`host_approval_denied`，并覆盖 `auto_disable`/`rollback`/`retire`） |
| 占位符边界与替换时机（R-05 / D2-5 + D2-10-2） | 静态校验只针对模板字符串本身（`{{{{` 转义；其余 `{{name}}` 须已声明 string 且在白名单）；步首/发 `do` 前/发 `wait` 前分别单遍替换；参数值按字面插入、不二次扫描（实参含 `{{x}}` 合法、不展开） | §4.2 第 10/13 条已改写；`example` 含 `{{` 仍拒（`example` 是清单字段、属非白名单字段，不是运行时实参）；原「占位符张力」存疑条已按定稿裁决删除 |
| 工具描述轻标与公式（R-12 / D2-11-3） | 非外发 `[流程 v<N>]`、外发 `[流程 v<N>｜外发]`（≤12 字，无空 `｜`） | `check_examples.mjs` 拼装公式改为 `description + "；例 " + JSON.stringify(example) + "；" + (external ? "[流程 v<N>｜外发]" : "[流程 v<N>]")`；四份清单示例重算 80/121/77/111；README 同步（无空分隔符轻标） |
| `risk` 下界 click 族（R-07 / D2-7） | `type` 后任意 `key` 或 click 族（`click`/`double_click`/`right_click`）→ 必须 `external_effect` | 语义校验已有 `CLICK_FAMILY` 判定；反例自测 `type_then_right_click_but_local_write`（67 条反例）；第三轮统一：risk 下界违规一律 `E_RISK`、`path:"risk"`（不指到 `steps[i].do`，不用 `E_RISK_LOWER`），自测断言 code+path；`flow_manifest.schema.json` 描述注释同步 |
| `ambiguous` 引擎码（R-13 / D2-11-4） | 引擎无独立 `ambiguous` 码 = `not_found` 且 `detail.ambiguous===true`；计数/归类同 `not_found` | README §4.2 末已写明；结果 schema 的 `error.code`/`failed_step.action_code` 均不枚举（任意非空字符串），不单列 `ambiguous` |
| prompt 88 字句 / `lens_flow` 195 字符描述（R-11 / D2-11-1/2） | 属附录 A 的提示词/常量文案 | **不在本目录**（本目录不涉及 prompt 与 `lens_flow` 工具描述常量），未改 |

### 6.2 附录细化（仍属本附录补充定义，不影响定稿）

1. **校验器扩展**：`additionalProperties` 支持子 schema（JSON Schema 2020-12 标准语义），用于账本 `flows` map 与审计 `params` map；其它超出清单的关键字一律报错（不静默忽略）。
2. **`last_run_steps`**：定稿 §6.6 只列字段名未给类型 → 本附录定为**非负整数**（最近一次 run 已成功执行的步数）。
3. **`last_error.step` 与审计 `failed_step_i`**：schema 放宽为整数 ≥0；定稿 payload 的 `steps[].i` 从 1 起，**建议实现统一用 1 基**。
4. **纯等待步的 `steps[].action` / `failed_step.action`**：无 `do.action` 可填，schema 允许 `string|null`（建议实现记 `"wait"` 或 `null`）。
5. **`steps[].tolerated?`**：来自定稿 §3.9「被容忍的失败记 `status:"failed", tolerated:true`」；`steps[]` 未加步骤级 `error` 子对象（§4.5 的 `steps[]` 模板只列 `{i, action, target?, status, ms, expect?}`，错误细节由 `failed_step` 承载）。V5-1 起 schema 的 `steps[]` 另含可选 `why`（枚举 `["when_false"]`，仅 `skipped` 步，对应定稿 §4.2 `skipped(why:"when_false")`；不进 required，现有示例仍合法）。
6. **`post.texts`**：schema 不限制条数（定稿渲染写「OCR 摘录 ≤8 行」、§4.5 示例注释写 ≤12 行，属渲染口径）；`post.image` 只校验 `string`，不校验附件格式。
7. **`outcome` / `error_code`（审计）**：schema 为 `string|null` 不枚举（要容纳安装类错误码与安装事件结果，如 `approved`/`denied`/`ok`）；`version` 取 1..999；示例 `params` 只用字符串参数（规避「boolean 的 `len` 按 `String(false).length` 还是 JSON 长度」的口径歧义——实现时需定：建议按 `String(value).length`）。
8. **信号**：`actions` 元素为任意非空 string（信号来自 `lens_act` 骨架，可能含 `move`/`focus_window` 等非流程 DSL 动作）；`skeleton` 为非空 string；`sessions` 允许 0（定稿阈值判据另算）。
9. **`inflight.pid`** 正整数；所有 `hex16` 为小写 `[0-9a-f]{16}`、`sha256` 为小写 64 位。
10. **「非空」判定**：语义校验对 `scenario`/matcher/`when.text`/`expect` 的字符串按 `trim()` 后非空（schema 只做 `minLength:1`）。
11. **`read ⇔ 无 do` 双向强制**：本附录按定稿 §5.1 的「⇔」把「无任何 `do` 却标 `local_write`/`external_effect`」也判为错误 `E_RISK`。若实现只想单向（只禁 `read` 含 `do`），放宽该条即可。
12. **示例文件名**：按附录交付清单命名（`manifest_external_send.json` 等），不是 `<name>.json`，因此主程序校验示例时不传 `fileName`；`name==文件名` 规则由自测反例 `name_file_mismatch` 与正例 `name_matches_file_ok` 覆盖。
13. **`example` 中出现 `{{` 判错**：`example` 属非白名单清单字段（不替换），本附录对所有 string 值含 `{{` 的 `example` 报错；`when.equals`/`in` 的 string 值同样禁 `{{`。（运行时实参里的 `{{x}}` 不在此列，按字面量合法，见 §6.1。）
14. **审计两类行的键集合**：`host_ask`/`host_approval_denied` 按定稿统一 7 键简式（`required` = `ts`/`flow`/`event`/`risk`/`confirm_mode`/`action`，`run_id` 可选；不记 `steps_*`/`outcome`/`params`/`session_id`）；其余事件按 §5.5 模板 18 个键；`action` 仅在 host 类行允许；`failed_step_i` 可 `null`（非失败事件）；`session_id` 在 host 类行不允许（定稿模板未列）。

### 6.3 已与定稿 2026-12-25 第三轮修订同步（S-1…S-6；衔接 V4 交叉一致性终检）

| 项 | 定稿裁决 / 新口径 | 本目录落点 |
|---|---|---|
| S-1 inflight（R-23 / D6） | `ws_key` 必填（string，同账本 wsKey 口径）；外发首个 `act` 前**先入 `activeRuns` 再原子写**；`finally` **先删文件（`run_id` 相符）再移出 `activeRuns`**；成对操作对同一 wsKey 串行、不交错；遗留（`run_id` 不属本进程 `activeRuns`）→ `locked`（`locked_reason:"inflight"`），保留文件待用户经宿主 ask 的 `rollback(unlock:true)`/`install`/`retire` 处理并删除 | `flow_inflight.schema.json`：description 改写 + `ws_key` 必填/说明；`examples/inflight_example.json`：补 `ws_key`（`3451bd1b13c4558a`）；README §1/§2/§5 同步 |
| S-2 audit（R-31） | `host_ask` / `host_approval_denied` 统一 7 键简式 `{ts, run_id?, flow, event, risk, confirm_mode, action}`（`event` ∈ `host_ask|host_approval_denied`；`action` ∈ `install|rollback|retire|run`；不记 `steps_*`/`outcome`/`params`；不含 reason 全文） | `flow_audit_line.schema.json`：`hostAskLine` 补必填 `risk`/`confirm_mode`/`action`（`risk`/`action` 非空，`confirm_mode` 非外发可 `null`），`action` 枚举 `install|rollback|retire|run`，description 说明不记 `steps_*`/`outcome`/`params`/`session_id`；`examples/audit_example.jsonl` 3 条 host 行已符 7 键简式，无需改；README 同步 |
| S-3 result（R-18 / R-22 / R-28） | 回帧 `post` = 本 run 最后一个带图 `act` 响应（单动作失败无图——引擎只在 `executed` 非空时抓 post）→ 否则最近成功 `act` 的 post → 0 个带图 act 为 `null`；执行前拒绝最小形状含 `cancelled`（仅入口已 aborted）；`error.detail.reason` 允许 `bridge_interrupted`/`cancelled`（`interrupted`/运行中 `cancelled` 归一 `user_paused`）；`error.code` 不枚举（管理工具码 `not_found`/`target_invalid` 等亦在 rejection 形状） | `flow_result.schema.json`：`post`/`failure`/`rejection` description 改写，`errorObj.detail` 加 `properties.reason` enum `bridge_interrupted|cancelled`（可选对象其它键不限制），`failedStep` 描述补 `ocr_unavailable` 与 `ambiguous=not_found+detail.ambiguous`；4 份 `result_*.json` 复核无需改（`result_failure_example` 单动作失败无图→`post:null`；`result_failure_unknown_example` 的 type 成功带图 act 响应 post=shot 42）；README 同步 |
| S-4 manifest / 校验器（R-37 / R-34 / R-36） | risk 下界 / `read ⇔ 无 do` 违规统一 `E_RISK`、`path:"risk"`（不用 `E_RISK_LOWER`，不指到 `steps[i].do`）；`{{{{` 转义仅白名单字段有效（非白名单不做转义解析，出现 `{{` 即报错）；拼装描述 ≤200 硬顶（`description ≤110 + ；例 3 + example ≤60 + ； 1 + 轻标 ≤12 = 最大 186`） | `flow_manifest.schema.json`：description 与 `risk` 定义说明；`check_examples.mjs`：两处 `E_RISK_LOWER`+`steps[i].do*` 改为 `E_RISK`+`$.risk`，自测 4 个下界反例 + `read_with_do`/`local_write_without_do` 断言新增 `path:"$.risk"`，拼装超限文案注明硬顶 200/公式最大 186；README 同步 |
| S-5 ledger（R-24 / R-36 / R-27） | `runs` = 进入执行器并得到运行时结果的次数（执行前拒绝不计；每次 run 记 1）；`ok` = outcome=ok 次数；`fail = runs − ok`；`gate_block`/`paused_abort`/`unknown` 为按 §7.1 各行口径累加的子计数，与 `fail` 不严格互斥；`state.needs_reapproval` 原因码含 `manifest_missing`（账本有审批记录但清单已缺失）；`history[].reason` 不变（`install|reapprove|rollback|superseded`） | `flow_ledger.schema.json`：description 与 `state`/`runs`/`ok`/`fail`/`gate_block`/`paused_abort`/`unknown` 字段说明；`examples/ledger_example.json`：`chatapp_send_cond` fail 1→3、`legacy_notify` fail 0→3；`check_examples.mjs` `checkLedgerSemantics` 补查 `fail == runs − ok`；README 同步 |
| S-6 复跑 | 同步完成后在 `test/flows/schemas` 实跑 `node check_examples.mjs` | 18 文件 PASS（6 schema + 12 示例）、NEGATIVE SELF-TEST 67/67、POSITIVE CONTROLS 6/6、`ALL PASS (18 files)`、EXIT=0（无示例/反例/正例增删） |

### 6.4 尚存疑 / 可能与定稿有张力的点（未改定稿，只列出）

- **账本 `last_error` / `last_success` 必填性**：定稿 §6.6 字段表未给二者加 `?`，本 schema 按「必填、可为 null」处理；若实现打算在非外发流程上省略 `last_success` 或不写 `last_error`，需把这两个键从 `required` 移出。
- **`scenario` / `when` matcher 的 `process` 归一化**：schema 与语义只校验「非空 ≤60 不含 `{{`」，`process` 是否已小写/去 `.exe` 未强制（定稿 §3.3 是匹配口径，不是清单写法约束）；如要在清单层也禁止 `process: "ChatApp.exe"`，需另加规则。
- **执行前拒绝是否携带 `version`/`risk`**：定稿 §4.5 的最小形状只列 `{ok:false, flow, error}`；本 schema 的 rejection 分支 `additionalProperties:false` 不含 `version`/`risk`/`footer`。若实现要附带这些字段，需同步放宽 rejection 分支。
- **`error.detail` 的具体键**：定稿规定「可选对象」并明确 `interrupted`/运行中 `cancelled` 归一 `user_paused` 时在 `detail.reason` 保留原因（`bridge_interrupted`/`cancelled`）；schema 约束为 object，并对 `reason`（若出现）限定枚举；`result_rejection_example.json` 的 `detail:{window_ms:3000}` 仅为格式演示（其它键不限制；引擎错误透传前剥离 `detail.chunk`）。

---

## 7. 安全红线与边界

- 本目录只新增/同步附录文件（schema / 示例 / 自检脚本 / README），**未改**定稿、草案、契约文件、插件源码或配置；未安装任何包、未启动服务、未调用任何引擎/API。
- 示例数据全部虚构（`ChatApp`/`notepad`/`记事本`），不含真实窗口标题、聊天内容、凭据或用户数据。
- `check_examples.mjs` 只读本目录文件；负例/正例全部在内存中构造，不落盘。它**不连接**桌面、不验证运行时行为（pin、scope、unknown 锁、ask 硬门、inflight 遗留恢复等由后续实现与测试矩阵覆盖）。
