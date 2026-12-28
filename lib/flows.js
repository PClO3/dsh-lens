// dsh-lens · 放权 2.0 流程工具通用框架 · 流程管理器与管理工具（lib/flows.js）
//
// 依据：定稿 §3–§8 与附录 A §A3、§A4.6、§A5.4、§A7、§A8。
// 安全边界：
//   - 本模块不启动子进程、不调用宿主 shell；所有屏幕动作只由 flowExec 经 bridge.request 发出（probe/see/act/wait）。
//   - 管理动作 install/rollback/retire 不分 risk 每次经宿主 tools/pre-execute ask；
//     仅「缺 ask 能力/无通道」返回 host_approval_unavailable（状态不变、零写入）；
//     宿主拒绝或超时（无人应答）→ 宿主不调 handler、无 flow 结果码，钩子层记 host_ask / host_approval_denied（7 键简式）。
//   - flowExternalRequireHostApproval 默认 true（真宿主 ask 实测通过前必须 true）；改 false 只关外发 flow 硬门并醒示。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  FLOW_NAME_RE,
  RISKS,
  CONFIRM_MODES,
  CLICK_FAMILY,
  MAX_MANIFEST_BYTES,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_EXPECT_MS,
  FIXED_FLOW_HINT,
  validateFlow,
  compileFlow,
  preflightFlowArgs,
  minRisk,
  canonicalCombo,
  assembleFlowDescription,
  exampleManifests,
  windowMatchesMatcher,
  sha256Hex,
  sha256Hex16,
  workspaceKeyFor,
} from './flowSchema.js';
import {
  DAY_MS,
  STATE_PRIORITY,
  readLedger,
  writeLedgerAtomic,
  getLedgerMeta,
  makeInitialRow,
  appendAudit,
  readInflight,
  clearInflight,
  inspectArchive,
  archiveApproved,
  maxHistoryVersionForFlow,
  applyClock,
  isUnstableLabel,
  pickStrictestState,
  reduce,
  readSignals,
  writeSignalsAtomic,
} from './flowLedger.js';
import {
  runFlow,
  renderFlowResult,
  externalAskRequirement,
  applyFlowOutcome,
} from './flowExec.js';
import { resolveHome } from './config.js';
import { sanitizeAction, expandInlineTargets, registerActRecorder } from './tools.js';

export const FLOW_MGMT_TOOL_NAME = 'lens_flow';
export const FLOW_TOOL_PREFIX = 'lens_flow_';
export const FLOW_SECTION_NAME = 'dsh-lens-flows';
export const FLOW_SECTION_ORDER = 123;

/** 定稿 §6.4 逐字 195 字符版本（G03 校验，禁止改字）。 */
export const FLOW_TOOL_DESCRIPTION = '管理流程工具：status 看状态/额度/错误；example 看模板；draft 从刚成功的 lens_act 生成草稿（写 _drafts）；validate 校验；test 只读预演；install 经用户同意启用；retire 停用；rollback 回滚。流程在 .lens/flows/<name>.json，启用为 lens_flow_<name>；不会自己启用/试跑/删除。';

export const FLOW_PROMPT_SENTENCE = '重复多步流程（≥2 步、还会再做）用 lens_flow 固化：先问用户，draft→test→install，成 lens_flow_<name>；失败即停不重试；用进废退。';

const MANAGEMENT_ACTIONS = Object.freeze(['status', 'example', 'draft', 'validate', 'test', 'install', 'retire', 'rollback']);
const MGMT_ALLOWED_KEYS = new Set([
  'action', 'name', 'scenario', 'manifest', 'description', 'overwrite', 'args',
  'user_confirmed', 'confirm_mode', 'confirm_first_n', 'version', 'reason', 'unlock',
]);

/** 只用 DSH 支持的 schema 关键字子集（checkSchema 安全）。 */
export const LENS_FLOW_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [...MANAGEMENT_ACTIONS],
      description: '默认 status；draft→test→install 为固化闭环，不会自动启用/试跑/删除',
    },
    name: { type: 'string', description: '流程名（^[a-z][a-z0-9_]{0,23}$）' },
    scenario: { type: 'object', additionalProperties: true, description: 'draft(last_act) 必填的目标窗口匹配条件' },
    manifest: { description: 'draft(manifest)/validate(manifest) 用的完整清单对象（或 JSON 字符串）' },
    description: { type: 'string', description: 'draft 时覆盖清单 description' },
    overwrite: { type: 'boolean', description: 'draft 覆盖已有草稿/同名在用流程草稿须 true' },
    args: { type: 'object', additionalProperties: true, description: 'test  dry-run 实参（缺省用 example）' },
    user_confirmed: { type: 'boolean', description: 'install/retire/rollback 必填 true（仅审计标记；仍每次经宿主 ask）' },
    confirm_mode: { type: 'string', enum: [...CONFIRM_MODES], description: 'install/rollback 外发生效确认模式' },
    confirm_first_n: { type: 'integer', description: 'install/rollback first_n 的次数 N（1..10）' },
    version: { type: 'integer', description: 'rollback 目标版本号（须存在于 _history）' },
    reason: { type: 'string', description: 'retire 原因（可选，不写审计原文）' },
    unlock: { type: 'boolean', description: 'rollback 是否解除 locked 锁（默认 false，须 ask 批准）' },
  },
  required: [],
  additionalProperties: false,
};

const WATCH_INTERVAL_MS = 400;
const SCHEDULE_DEBOUNCE_MS = 250;
const MAX_FLOW_FILES_HARD_CAP = 32;
const DESC_QUOTA_MAX = 1200;
const DRAFT_TTL_MS = 30 * 60 * 1000;
const DRAFT_EXPIRE_DAYS_MS = 7 * DAY_MS;
const CANDIDATE_COOLDOWN_MS = 7 * DAY_MS;
const MUTE_DURATION_MS = 30 * DAY_MS;
const SIGNAL_WINDOW_MS = 14 * DAY_MS;

const managerByCtx = new WeakMap();

export function getFlowsManager(ctx) {
  return managerByCtx.get(ctx) ?? null;
}

function isObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function stripBom(s) {
  return typeof s === 'string' && s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}

function isHex64(s) {
  return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
}

function safeJsonParse(s) {
  try {
    return { ok: true, value: JSON.parse(stripBom(String(s))) };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

function escRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

let fileTmpSeq = 0;
function writeBytesAtomic(filePath, bytes) {
  fileTmpSeq += 1;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-flow-${process.pid}-${Date.now()}-${fileTmpSeq}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, filePath);
    return { ok: true };
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    return { ok: false, error: String(e?.message ?? e) };
  }
}

export function flowToolTimeoutMs(manifest, config = {}) {
  const timeoutMs = Number.isInteger(manifest?.timeout_ms) ? manifest.timeout_ms : DEFAULT_TIMEOUT_MS;
  const actTimeout = Math.max(Number.isFinite(config.actTimeoutMs) ? config.actTimeoutMs : 120_000, 130_000);
  const probeTimeout = Math.max(Number.isFinite(config.engineTimeoutMs) ? config.engineTimeoutMs : 30_000, 60_000);
  return timeoutMs + Math.max(actTimeout, probeTimeout, 20_000) + 5_000;
}

function firstErrorCode(errors, fallback = 'bad_args') {
  const c = errors?.[0]?.code;
  return typeof c === 'string' && c.length > 0 ? c : fallback;
}

function mgmtError(code, message, hint, extra = {}) {
  const err = { code, message: String(message ?? code), hint: hint ?? '按提示修正后再试', ...extra };
  return { ok: false, error: err, code };
}

function validationFailure(v, fallbackCode = 'bad_args') {
  const errors = Array.isArray(v.errors) ? v.errors : [];
  // E_DO（具体动作非法，如 focus_window）优先于泛化 E_RISK（H07① 不分风险统一 error.code/path 指 E_DO；A08 一致）
  const first = errors.find((e) => e?.code === 'E_DO') ?? errors[0] ?? { path: '', message: '清单校验失败', hint: '' };
  return {
    ok: false,
    error: {
      code: typeof first.code === 'string' && first.code.length > 0 ? first.code : fallbackCode,
      path: first.path ?? '',
      message: String(first.message ?? '清单校验失败'),
      hint: String(first.hint ?? '修正 errors 中指出的字段'),
    },
    errors,
    warnings: v.warnings ?? [],
  };
}

/* ------------------------------------------------------------------ */
/* ask reason 四要素模板（附录 A §A7.6）                                 */
/* ------------------------------------------------------------------ */

export function buildFlowAskReason({ action, flowName, args, manifest, row, confirmMode, choice }) {
  let paramsJson = '{}';
  try { paramsJson = JSON.stringify(args ?? {}); } catch { paramsJson = String(args); }
  const risk = manifest?.risk ?? (row?.confirm_mode != null ? 'external_effect' : 'local_write');
  const cm = risk === 'external_effect' ? (confirmMode ?? args?.confirm_mode ?? manifest?.confirm_mode ?? 'every') : null;

  const planLines = [];
  const steps = Array.isArray(manifest?.steps) ? manifest.steps : [];
  let compiled = null;
  if (action === 'run' || action === 'install') {
    try {
      const testArgs = action === 'run' ? (args ?? {}) : (manifest?.example ?? {});
      const c = compileFlow(manifest, testArgs);
      if (c.ok) compiled = c.plan;
    } catch {}
  }
  steps.forEach((s, idx) => {
    const parts = [];
    if (s.when) {
      const wk = s.when.param ? `param:${s.when.param}` : (s.when.window ? 'window' : (s.when.foreground ? 'foreground' : 'text'));
      parts.push(`when=${wk}`);
    }
    if (s.do) {
      const d = s.do;
      let targetDesc = '';
      if (d.find !== undefined) targetDesc = `find:${d.find}`;
      else if (d.text !== undefined) targetDesc = `text（参数替换后长度≤${String(d.text).length * 10}）`;
      else if (d.key !== undefined) targetDesc = `key:${canonicalCombo(d.key).combo ?? d.key}`;
      parts.push(`${d.action}(${targetDesc}${d.action === 'type' ? '，输入文本按参数代入' : ''})`);
    } else {
      parts.push('wait（纯等待）');
    }
    if (s.expect) parts.push(`expect=${JSON.stringify(s.expect)}${s.expect_ms ? `@${s.expect_ms}ms` : ''}`);
    if (s.on_fail === 'continue') parts.push('on_fail=continue');
    const pLine = compiled?.steps?.[idx];
    let extra = '';
    if (pLine?.target) extra = ` → ${pLine.target}`;
    planLines.push(`   ${idx + 1}. ${parts.join('，')}${extra}`);
  });
  if (action === 'rollback') {
    planLines.push(`   回滚目标版本 v${args?.version ?? '?'}（恢复该版本已归档清单内容；first_n/auto 默认降 every${args?.unlock ? '；unlock=true 将解除 locked 锁' : ''}）`);
  } else if (action === 'retire') {
    planLines.push('   将流程置为 retired 并注销工具（清单与 _history 保留，不删除文件；再启用需重新 install）');
  }
  if (planLines.length === 0) planLines.push('   （无可用展开步骤；按清单文件与参数执行）');

  const scenario = manifest?.scenario ?? null;
  const scenarioJson = scenario ? JSON.stringify(scenario) : '（清单缺失或无 scenario）';
  const lines = [
    '【lens_flow 宿主确认】',
    `1) 本次调用参数全文（不截断；action=${action}，flow=${flowName}）：${paramsJson}`,
    '2) 展开后的动作计划（步骤 / 目标）：',
    ...planLines,
    `3) 目标 scenario + pin 条件：scenario=${scenarioJson}；pin = 首个真正执行的 do 步预检时的前台 hwnd（须匹配 scenario，之后永不改；换窗/同进程新弹窗即中止）`,
    '4) 不可撤回提示：会真实发送/提交，不可撤回。',
  ];
  const wantAuto = action === 'install' && (
    args?.confirm_mode === 'auto'
    || manifest?.confirm_mode === 'auto'
    || choice?.confirm_mode === 'auto'
  );
  if (wantAuto) lines.push('auto：以后每次直接执行、不再询问');
  if (risk === 'external_effect') {
    lines.push('引擎无 IME/UIA/发送回执；input_blocked 时失败词块前 20 字可能进入引擎日审计。');
  }
  lines.push('若界面可能截断：请模型把参数全文与动作计划贴给用户看。');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* 信号骨架（脱敏：只含动作名/目标种类/key/标志位，不含任何参数或文本原文）    */
/* ------------------------------------------------------------------ */

export function skeletonForActions(actions) {
  const tokens = [];
  const actionNames = [];
  for (const a of Array.isArray(actions) ? actions : []) {
    if (!isObj(a)) continue;
    const name = String(a.action ?? 'unknown');
    actionNames.push(name);
    let targetKind = 'none';
    if (a.find !== undefined) targetKind = 'find';
    else if (a.mark !== undefined) targetKind = 'mark';
    else if (a.x !== undefined || a.y !== undefined) targetKind = 'point';
    else if (a.ix !== undefined || a.iy !== undefined) targetKind = 'ipoint';
    else if (a.anchor !== undefined) targetKind = 'anchor';
    else if (a.image !== undefined) targetKind = 'image';

    if (CLICK_FAMILY.includes(name)) {
      tokens.push(`${name}:${targetKind}`);
    } else if (name === 'type') {
      tokens.push(`type:text${a.replace === true ? '+replace' : ''}${a.submit === true ? '+submit' : ''}`);
    } else if (name === 'key') {
      const c = canonicalCombo(a.key);
      tokens.push(`key:${c.ok ? c.combo : String(a.key ?? '').toLowerCase().slice(0, 24)}`);
    } else if (name === 'scroll') {
      tokens.push(`scroll:${targetKind}:${a.direction ?? 'down'}:${Number(a.amount ?? 1)}`);
    } else {
      tokens.push(`${name}:${targetKind}`);
    }
  }
  const full = tokens.join('>');
  return {
    skeleton: full.slice(0, 160),
    fullSkeleton: full,
    fp: sha256Hex16(full),
    actions: actionNames.slice(0, 20).map((s) => s.slice(0, 24)),
  };
}

function isCleanSignalBatch(record, actions, results) {
  if (!isObj(record)) return false;
  if (record.ok === false || record.paused === true || record.took_over === true || record.refused === true) return false;
  if (record.hasExpect === true) return false;
  if (!Array.isArray(actions) || actions.length < 2) return false;
  if (!Array.isArray(results) || results.length < 2) return false;
  return results.every((r) => r && r.ok === true && r.skipped !== true && r.refused !== true);
}

/* ------------------------------------------------------------------ */
/* draft 机械转换辅助                                                    */
/* ------------------------------------------------------------------ */

const DSL_DRAFT_ACTIONS = new Set(['click', 'double_click', 'right_click', 'type', 'key', 'scroll']);
const DRAFT_FORBIDDEN_FIELDS = ['mark', 'x', 'y', 'ix', 'iy', 'anchor', 'image', 'near', 'match_index', 'match_text'];

function collectDraftUnsupported(record) {
  const reasons = [];
  if (!isObj(record)) return reasons;
  const actions = Array.isArray(record.actions) ? record.actions : [];
  const results = Array.isArray(record.results) ? record.results : null;

  if (record.paused === true || record.took_over === true) {
    reasons.push('批次出现 paused/took_over（用户暂停或接管）：不能作为流程模板');
  }
  if (record.hasExpect === true) {
    reasons.push('批次带顶层 expect：流程草稿不支持自动携带批次 expect（请在 DSL 步上显式写 expect）');
  }
  if (record.ok === false) {
    reasons.push('批次顶层 ok=false：只支持整批成功的 lens_act（含 refused 失败批次需重做为全成功）');
  }
  if (results) {
    results.forEach((r, idx) => {
      if (!r || r.ok !== true) {
        reasons.push(`results[${idx}] ok=${String(r?.ok)}（动作 ${r?.action ?? '?'}）非成功结果：只接受 results 全部 ok=true 的批次`);
      }
      if (r && r.skipped === true) {
        reasons.push(`results[${idx}] skipped=true：被跳过或中止未执行的动作不能静默删步，请重做一次完整批次`);
      }
      if (r && r.refused === true) {
        reasons.push(`results[${idx}] refused=true：护栏拒绝的动作不能固化，请先解决护栏/权限原因`);
      }
    });
  }

  actions.forEach((a, idx) => {
    if (!isObj(a)) {
      reasons.push(`actions[${idx}] 不是对象`);
      return;
    }
    const label = `actions[${idx}](${String(a.action ?? '?')})`;
    if (a.action === 'focus_window') {
      reasons.push(`${label} focus_window 不在流程 DSL 中（flow 内不换窗）；请先用 lens_act focus_window 切好窗口或手动切好，再捕获后续动作`);
    } else if (!DSL_DRAFT_ACTIONS.has(a.action)) {
      reasons.push(`${label} 动作不支持：DSL 只支持 click/double_click/right_click/type/key/scroll`);
    }
    for (const f of DRAFT_FORBIDDEN_FIELDS) {
      if (a[f] !== undefined) {
        reasons.push(`${label} 含禁用字段 ${f}：只用 find 文字锚点（请用 find:"文字" 重做一次手动操作，或用 example 手写）`);
      }
    }
    if (a.expect !== undefined) {
      reasons.push(`${label} 带动作级 expect 字段：draft 不静默丢 expect，请改用 example 手写带 expect 的步骤`);
    }
    if (a.action === 'scroll') {
      if (a.find === undefined) reasons.push(`${label} scroll 无 find：流程禁裸滚，scroll 必须带 find 文字锚点`);
      if (a.amount !== undefined && (!Number.isInteger(Number(a.amount)) || Number(a.amount) < 1 || Number(a.amount) > 100)) {
        reasons.push(`${label} scroll.amount=${a.amount} 不合法：须为 1..100 正整数`);
      }
      if (a.direction !== undefined && a.direction !== 'up' && a.direction !== 'down') {
        reasons.push(`${label} scroll.direction=${a.direction} 不支持：仅支持 up/down（不支持 left/right）`);
      }
    }
    if (a.action === 'type' && (a.pace !== undefined || a.cps !== undefined)) {
      reasons.push(`${label} type 带 pace/cps：流程 DSL 禁用 pace/cps 参数，请去掉后重做或用 example 手写`);
    }
  });

  const nonDup = [...new Set(reasons)];
  return nonDup;
}

/** 步骤骨架签名（忽略 find/text 具体字面值与参数名，用于 same_as_current 判定）。 */
function canonicalStepsSignature(steps) {
  const out = [];
  for (const s of Array.isArray(steps) ? steps : []) {
    const parts = [];
    if (isObj(s.when)) {
      if (s.when.param !== undefined) parts.push('when:param');
      else if (s.when.window) parts.push('when:window:' + JSON.stringify(Object.keys(s.when.window).sort()) + ':' + (s.when.state ?? 'appear'));
      else if (s.when.foreground) parts.push('when:foreground');
      else parts.push('when:text:' + (s.when.state ?? 'appear'));
    }
    if (isObj(s.do)) {
      const d = s.do;
      if (d.action === 'key') {
        const c = canonicalCombo(d.key);
        parts.push(`do:key:${c.ok ? c.combo : d.key}`);
      } else if (d.action === 'type') {
        parts.push(`do:type${d.replace ? ':replace' : ''}`);
      } else if (d.action === 'scroll') {
        parts.push(`do:scroll:${d.direction ?? 'down'}:${d.amount ?? 1}`);
      } else {
        parts.push(`do:${d.action}:find`);
      }
    } else {
      parts.push('do:none');
    }
    if (isObj(s.expect)) {
      parts.push(`expect:${Object.keys(s.expect)[0]}:${s.expect_ms ?? DEFAULT_EXPECT_MS}`);
    }
    if (s.on_fail === 'continue') parts.push('on_fail:continue');
    out.push(parts.join('|'));
  }
  return out;
}

function convertActionsToDraftManifest(actions, scenario, description, version) {
  // actions 已 expandInlineTargets；处理 type.submit 拆步 + find/text 参数化
  const steps = [];
  const properties = {};
  const required = [];
  const example = {};
  const valueToParam = new Map();
  const usedNames = new Set();
  const kindCounters = { text: 0, find: 0 };

  const paramFor = (kind, value) => {
    const key = `${kind}::${value}`;
    if (valueToParam.has(key)) return valueToParam.get(key);
    kindCounters[kind] += 1;
    const base = kindCounters[kind] === 1 ? kind : `${kind}_${kindCounters[kind]}`;
    let pName = base;
    let suffix = kindCounters[kind];
    while (usedNames.has(pName)) {
      suffix += 1;
      pName = `${kind}_${suffix}`;
    }
    usedNames.add(pName);
    valueToParam.set(key, pName);
    properties[pName] = {
      type: 'string',
      minLength: 1,
      maxLength: kind === 'find' ? 100 : 1000,
      description: (kind === 'find' ? '文字锚点查找文本' : '要输入的文字').slice(0, 80),
    };
    required.push(pName);
    example[pName] = String(value).slice(0, 20);
    return pName;
  };

  for (const a of actions) {
    const act = a.action;
    if (CLICK_FAMILY.includes(act)) {
      const p = paramFor('find', String(a.find));
      steps.push({ do: { action: act, find: `{{${p}}}` } });
    } else if (act === 'type') {
      const p = paramFor('text', String(a.text));
      const doObj = { action: 'type', text: `{{${p}}}` };
      if (a.replace === true) doObj.replace = true;
      steps.push({ do: doObj });
      if (a.submit === true) {
        steps.push({ do: { action: 'key', key: 'enter' } });
      }
    } else if (act === 'key') {
      const c = canonicalCombo(a.key);
      steps.push({ do: { action: 'key', key: c.ok ? c.combo : a.key } });
    } else if (act === 'scroll') {
      const p = paramFor('find', String(a.find));
      steps.push({ do: { action: 'scroll', find: `{{${p}}}`, amount: a.amount ?? 1, direction: a.direction ?? 'down' } });
    }
  }

  const paramCount = Object.keys(properties).length;
  if (paramCount > 8) {
    return { ok: false, code: 'draft_unsupported', reasons: [`参数化后共 ${paramCount} 个参数，超过 8 个上限：请合并/减少不同参数值后重做`] };
  }

  const draft = {
    name: 'placeholder', // 调用方替换
    version,
    description: description ?? '把最近一段手动操作固化为可复用流程；当需要在相同窗口重复执行这组操作时再用；不处理弹窗与异常分支',
    example,
    risk: 'local_write',
    scenario: { ...scenario },
    params: { type: 'object', properties, required, additionalProperties: false },
    steps,
  };
  draft.risk = minRisk(draft);
  if (draft.risk === 'external_effect') draft.confirm_mode = 'every';
  return { ok: true, manifest: draft, paramCount };
}

/* ------------------------------------------------------------------ */
/* FlowManager                                                         */
/* ------------------------------------------------------------------ */

export class FlowManager {
  constructor(options = {}) {
    this.ctx = options.ctx ?? null;
    this.config = options.config ?? {};
    this.logger = options.logger ?? {};
    this.bridge = options.bridge ?? null;
    this.hotkeys = options.hotkeys ?? null;
    // Lens 设置存储（打字方式等；可为 null，缺省时流程层保持原行为）
    this.settings = options.settings ?? null;
    this.fsImpl = options.fsImpl ?? fs;
    this.home = options.home ?? resolveHome(this.config);
    this.now = typeof options.now === 'function' ? options.now : (() => Date.now());

    this.enabled = this.config.flowsEnabled !== false;
    this.disposed = false;
    this.hookRegistered = false;

    this.states = new WeakMap();
    this.registryShared = new WeakMap(); // targetTools -> Map<flowName, sharedEntry>（同一工具表内防误判自身冲突）
    this.nullAgentState = null;
    this.liveStates = new Set();
    this.knownFlowToolNames = new Set();

    /** 本进程活跃 run_id 集合（外发 inflight 成对读写用）。 */
    this.activeRuns = new Set();

    this.pathWatchers = new Map(); // watchPath -> {listener, states:Set<state>}（同路径单 watchFile 共享，避免 StatWatcher 监听堆积）
    this.mgmtDispose = null;
    this.sectionDispose = null;
    this.removeActRecorder = null;
    this.hookDisposers = [];
    this.disposers = [];

    // ask 关联状态
    this.pendingAsks = new Map(); // token -> rec
    this.pendingByCallId = new Map(); // callId -> rec
    this.pendingByApprovalId = new Map(); // approval event id -> rec
    this.approvedCallIds = new Map(); // callId -> {at, flowName, action, choice}

    // lastSuccessfulAct / 最近批次（按 sessionId，TTL 30 分钟，不落盘）
    this.lastBatchBySession = new Map();
    this.lastSuccessfulActBySession = new Map();
    this.lastUnsupportedBySession = new Map();

    // 信号滑动窗口与卡死熔断（内存）
    this.signalEventsByFp = new Map(); // fp -> [{t, sessionKey}]
    this.stuckByFp = new Map(); // fp -> {streak, stuck}
    this.seenCallIds = new Set();
    this.seenCallQueue = [];
    this.muteUntilByFp = new Map(); // fp -> epochMs（内存兜底，防 _signals.json TTL 裁剪后丢失 30 天静音）
    this.notifiedAtByFp = new Map(); // fp -> epochMs（内存兜底，保证 7 天冷却跨 TTL 一致）
    this.fpMetaByFp = new Map(); // fp -> {skeleton, actions}（用于静音/冷却落盘时重建合法信号项）
    this.stuckNoticeShownFor = new Set(); // 已提示过「停手换方法」的 fp
    this.unresolvedNotice = null; // {fp, ws, notifiedAt, adopted, ignoredSettled}
    this.lastSuccessfulAct = this.lastSuccessfulActBySession; // 别名（同一 Map 引用，测试可直接读写）
    this.hooksInstalled = false;

    // 动态段限额状态
    this.roundSeq = 1;
    this.sessionDayNotified = new Set(); // `${sessionId}|${dayKey}`
    this.wsDayNotified = new Set(); // `${wsPath}|${dayKey}`
    this.roundNotifiedKey = null; // `${sessionId}|${dayKey}|${roundSeq}`
    this.pendingAutoDisableByWs = new Map(); // wsPath -> [{...item, shown:false}]

    this.defaultWorkspace = options.workspace ? path.resolve(options.workspace) : null;
    this.syncChainTimers = new Map();
  }

  nowMs() {
    try {
      const v = typeof this.now === 'function' ? this.now() : Date.now();
      return Number.isFinite(v) ? v : Date.now();
    } catch {
      return Date.now();
    }
  }

  getService(name) {
    let viaGet = null;
    try { viaGet = this.ctx?.get?.(name) ?? null; } catch { viaGet = null; }
    if (viaGet !== null && viaGet !== undefined) return viaGet;
    try { return this.ctx?.[name] ?? null; } catch { return null; }
  }

  hasHostAskCapability() {
    if (!this.hookRegistered || !this.enabled || this.disposed) return false;
    if (this.ctx?.tools?.ask !== true) {
      // 真实宿主 ask 通道由 tools/pre-execute waterfall 提供（hookRegistered 即通道已挂上），approval 服务为执行后端。
      // 若显式提供 hasAskChannel 函数（测试可覆盖无通道场景）则尊重其结果。
      if (typeof this.hasAskChannel === 'function') {
        try { if (!this.hasAskChannel()) return false; } catch { return false; }
      }
    }
    const approval = this.getService('approval');
    return Boolean(approval && typeof approval.request === 'function');
  }

  workspaceForAgent(agent) {
    const session = agent?.session;
    if (!session) return this.defaultWorkspace;
    try {
      const wd = this.getService('workingDirectory');
      if (wd && typeof wd.get === 'function') {
        const dir = wd.get(session);
        if (typeof dir === 'string' && dir.trim()) return path.resolve(dir);
      }
    } catch {}
    return this.defaultWorkspace;
  }

  async workspaceForAgentAsync(agent, signal) {
    const direct = this.workspaceForAgent(agent);
    if (direct) return direct;
    try {
      const wd = this.getService('workingDirectory');
      if (wd && typeof wd.ensure === 'function' && agent) {
        const dir = await wd.ensure(agent, signal);
        if (typeof dir === 'string' && dir.trim()) return path.resolve(dir);
      }
    } catch {}
    return this.defaultWorkspace;
  }

  toolsTarget(agent) {
    const agentTools = agent?.ctx?.tools;
    if (agentTools && typeof agentTools.register === 'function') return { tools: agentTools, scoped: true };
    const pluginTools = this.ctx?.tools;
    if (pluginTools && typeof pluginTools.register === 'function') return { tools: pluginTools, scoped: false };
    return null;
  }

  /** 查重接口：含管理工具 lens_flow 与当前已注册的全部 flow 工具名。 */
  registeredNames() {
    const names = new Set(['lens_flow', ...this.knownFlowToolNames]);
    for (const st of this.liveStates) {
      for (const k of st.registrations.keys()) names.add(`lens_flow_${k}`);
    }
    return [...names].sort();
  }

  getState(agent, workspace) {
    const ws = workspace ? path.resolve(workspace) : null;
    const useWeak = Boolean(agent && (typeof agent === 'object' || typeof agent === 'function'));
    let state = useWeak ? this.states.get(agent) : this.nullAgentState;
    if (!state) {
      state = {
        agent: agent ?? null,
        workspace: ws,
        wsKey: ws ? workspaceKeyFor(ws) : null,
        registrations: new Map(), // flowName -> {registeredName, definition, dispose, signature, targetTools}
        conflicts: new Map(), // flowName -> message
        fileErrors: [], // [{file, name, path, message, errors}]
        needsReasons: new Map(), // flowName -> reasonCode
        statusCache: new Map(), // flowName -> {risk, confirm_mode, manifest}
        watchers: new Map(),
        timer: null,
        dirty: false,
        lastSync: null,
        ledgerCorrupt: false,
        ledgerError: null,
        cleanupHooked: false,
      };
      if (useWeak) {
        this.states.set(agent, state);
      } else {
        this.nullAgentState = state;
      }
      this.liveStates.add(state);
      this.hookStateCleanup(state);
      if (ws) this.ensureWatch(state, path.join(ws, '.lens', 'flows'));
    } else if (ws && state.workspace !== ws) {
      // 同 agent 切换工作区：先注销旧工作区注册项再换绑定
      this.clearRegistrations(state);
      state.workspace = ws;
      state.wsKey = workspaceKeyFor(ws);
      state.fileErrors = [];
      state.needsReasons = new Map();
      state.statusCache = new Map();
      state.conflicts.clear();
      if (state.watchers) this.unwatchState(state);
      this.ensureWatch(state, path.join(ws, '.lens', 'flows'));
    }
    return state;
  }

  hookStateCleanup(state) {
    if (state.cleanupHooked) return;
    const agentCtx = state.agent?.ctx;
    if (!agentCtx || typeof agentCtx.effect !== 'function') return;
    state.cleanupHooked = true;
    try {
      agentCtx.effect(() => () => this.dropState(state), 'dsh-lens:flow-tools-cleanup');
    } catch {}
  }

  ensureWatch(state, watchPath) {
    if (!this.enabled || this.disposed || !watchPath || state.watchers.has(watchPath)) return;
    if (typeof this.fsImpl.watchFile !== 'function') return;
    let shared = this.pathWatchers.get(watchPath);
    if (!shared) {
      if (this.pathWatchers.size >= 96) return;
      const listener = () => {
        const cur = this.pathWatchers.get(watchPath);
        if (!cur || this.disposed) return;
        for (const st of [...cur.states]) {
          try {
            this.scheduleSync(st.agent, st.workspace, 'watch');
          } catch (e) {
            this.logger.warn?.(`流程清单监视回调异常：${String(e?.message ?? e)}`);
          }
        }
      };
      try {
        this.fsImpl.watchFile(watchPath, { persistent: false, interval: WATCH_INTERVAL_MS }, listener);
        shared = { listener, states: new Set() };
        this.pathWatchers.set(watchPath, shared);
      } catch (e) {
        this.logger.debug?.(`开启流程目录监视失败：${String(e?.message ?? e)}`);
        return;
      }
    }
    shared.states.add(state);
    state.watchers.set(watchPath, { listener: shared.listener });
  }

  unwatchState(state) {
    for (const p of [...state.watchers.keys()]) {
      state.watchers.delete(p);
      const shared = this.pathWatchers.get(p);
      if (!shared) continue;
      shared.states.delete(state);
      if (shared.states.size === 0) {
        this.pathWatchers.delete(p);
        try {
          this.fsImpl.unwatchFile(p, shared.listener);
        } catch {
          try { this.fsImpl.unwatchFile(p); } catch {}
        }
      }
    }
  }

  disposeRegistration(state, name) {
    const entry = state?.registrations?.get(name);
    if (!entry) return;
    state.registrations.delete(name);
    if (entry.owners instanceof Set) {
      entry.owners.delete(state);
      if (entry.owners.size > 0) return; // 其它 state 仍共享此注册项，底层工具保持不动
    }
    const sharedMap = entry.targetTools ? this.registryShared.get(entry.targetTools) : null;
    if (sharedMap && sharedMap.get(name) === entry) sharedMap.delete(name);
    try { entry.dispose?.(); } catch {}
    let stillUsed = false;
    for (const st of this.liveStates) {
      if (st !== state && st.registrations?.has(name)) { stillUsed = true; break; }
    }
    if (!stillUsed) this.knownFlowToolNames.delete(entry.registeredName);
  }

  clearRegistrations(state) {
    for (const name of [...state.registrations.keys()]) this.disposeRegistration(state, name);
  }

  dropState(state) {
    if (!state) return;
    if (state.timer) {
      try { clearTimeout(state.timer); } catch {}
      state.timer = null;
    }
    this.clearRegistrations(state);
    this.unwatchState(state);
    this.liveStates.delete(state);
    if (state === this.nullAgentState) this.nullAgentState = null;
    if (state.agent) {
      try { this.states.delete(state.agent); } catch {}
    }
  }

  unregisterFlowForWorkspace(workspace, flowName) {
    const ws = workspace ? path.resolve(workspace) : null;
    for (const st of [...this.liveStates]) {
      if (ws && st.workspace !== ws) continue;
      this.disposeRegistration(st, flowName);
      st.statusCache.delete(flowName);
    }
  }

  scheduleSync(agent, workspace, reason = 'auto') {
    if (!this.enabled || this.disposed || !this.ctx) return;
    const ws = workspace ? path.resolve(workspace) : this.workspaceForAgent(agent);
    if (!ws) return;
    const state = this.getState(agent, ws);
    this.ensureWatch(state, path.join(ws, '.lens', 'flows'));
    if (reason === 'auto' && state.lastSync && !state.dirty && Date.now() - state.lastSync < 250) return;
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (this.disposed || !this.enabled) return;
      try {
        this.sync(agent, ws, { reason });
      } catch (e) {
        this.logger.warn?.(`流程自动重扫失败：${String(e?.message ?? e)}`);
      }
    }, state.timer === null && reason !== 'auto' ? 0 : SCHEDULE_DEBOUNCE_MS);
    if (typeof state.timer?.unref === 'function') state.timer.unref();
  }

  syncNow(agent, workspace, options = {}) {
    const ws = workspace ? path.resolve(workspace) : (typeof agent === 'string' ? path.resolve(agent) : this.workspaceForAgent(agent));
    const a = typeof agent === 'string' ? null : agent;
    return this.sync(a, ws, { reason: 'now', ...options });
  }

  /** 扫描 flows 目录并对账账本与注册表（纯本地文件操作；除状态迁移写账本外零 IO 写入、零 bridge 请求）。 */
  sync(agent, workspace, options = {}) {
    const nowMs = this.nowMs();
    const emptyResult = (extra = {}) => ({ ok: true, workspace: workspace ?? null, registered: [], errors: [], warnings: [], ...extra });
    if (!this.enabled || this.disposed) return emptyResult({ ok: false, disabled: true });

    const ws = workspace
      ? path.resolve(workspace)
      : (typeof agent === 'string' ? path.resolve(agent) : this.workspaceForAgent(agent));
    const agentObj = (agent && typeof agent === 'object') ? agent : null;
    if (!ws) return emptyResult({ ok: false, message: '无工作区' });

    const state = this.getState(agentObj, ws);
    state.fileErrors = [];
    state.needsReasons = new Map();
    state.conflicts.clear();
    state.statusCache = new Map();
    this.ensureWatch(state, path.join(ws, '.lens', 'flows'));

    const flowsDir = path.join(ws, '.lens', 'flows');
    const wsKey = workspaceKeyFor(ws);
    state.wsKey = wsKey;

    const ledger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl, now: nowMs });
    const meta = getLedgerMeta(ledger);
    if (meta.corrupt) {
      for (const st of [...this.liveStates]) {
        if (st.workspace === ws) this.clearRegistrations(st);
      }
      this.clearRegistrations(state);
      state.ledgerCorrupt = true;
      state.ledgerError = meta.error ?? '账本损坏';
      // 顺便确保管理的动态段状态仍可读；不注册任何 flow 工具，不写账本
      return emptyResult({
        ok: false,
        workspace: ws,
        wsKey,
        ledger_corrupt: true,
        ledger_error: state.ledgerError,
        errors: [{ file: `${wsKey}.json`, path: 'ledger', message: `流程账本损坏（fail-closed，不注册任何流程）：${state.ledgerError}` }],
      });
    }
    state.ledgerCorrupt = false;
    state.ledgerError = null;

    const nextFlows = { ...(ledger.flows ?? {}) };
    let ledgerDirty = false;
    const setRow = (name, row) => {
      nextFlows[name] = row;
      ledgerDirty = true;
    };

    // 1) 遗留 inflight 判定（run_id 不属本进程 activeRuns 才算遗留；文件保留不自动删）
    const inf = readInflight(this.home, wsKey);
    const legacyInflight = Boolean(inf && inf.run_id && !this.activeRuns.has(inf.run_id));
    state.legacyInflight = legacyInflight ? inf : null;
    if (legacyInflight) {
      const lname = typeof inf.flow === 'string' ? inf.flow : null;
      if (lname && nextFlows[lname] && FLOW_NAME_RE.test(lname)) {
        const cur = nextFlows[lname];
        if (cur.state !== 'locked') {
          const next = reduce(cur, { type: 'run_inflight_legacy' }, nowMs, this.config);
          if (next.state !== cur.state || next.locked_reason !== cur.locked_reason) {
            delete next.__info;
            setRow(lname, next);
          }
        }
      }
    }

    // 2) 列直接子级合法文件名（忽略 _ / . 开头、目录与非 .json）
    let dirEntries = [];
    try {
      dirEntries = this.fsImpl.readdirSync(flowsDir, { withFileTypes: true });
    } catch (e) {
      if (e?.code !== 'ENOENT') {
        state.fileErrors.push({ file: '.lens/flows', path: flowsDir, message: `读取流程目录失败：${String(e?.message ?? e)}` });
      }
    }
    const manifestFiles = dirEntries
      .filter((e) => {
        const fname = typeof e === 'string' ? e : e.name;
        const isFile = typeof e === 'string' ? true : (typeof e.isFile === 'function' ? e.isFile() : true);
        return isFile && typeof fname === 'string' && fname.endsWith('.json')
          && !fname.startsWith('_') && !fname.startsWith('.');
      })
      .map((e) => (typeof e === 'string' ? e : e.name))
      .sort();

    // 对每路径监视直接清单文件（文件内容改动触发 watchFile）
    for (const fname of manifestFiles.slice(0, 32)) {
      this.ensureWatch(state, path.join(flowsDir, fname));
    }

    const presentNames = new Set();
    const overflowFiles = [];
    const desiredActive = new Map(); // flowName -> {manifest, sha, filePath, reasonToSkip}

    for (let idx = 0; idx < manifestFiles.length; idx += 1) {
      const fname = manifestFiles[idx];
      const baseName = fname.slice(0, -5);
      const fpath = path.join(flowsDir, fname);
      if (idx >= MAX_FLOW_FILES_HARD_CAP) {
        overflowFiles.push(fname);
        state.fileErrors.push({
          file: fname,
          name: baseName,
          path: 'quota_exceeded',
          code: 'quota_exceeded',
          message: `quota_exceeded：flows/*.json 超过 ${MAX_FLOW_FILES_HARD_CAP} 个硬顶（第 ${idx + 1} 个文件 ${fname} 不注册）`,
          hint: '请用户合并/退休旧流程，使清单文件数不超过 32',
        });
        continue;
      }

      let bytes;
      try {
        bytes = this.fsImpl.readFileSync(fpath);
      } catch (e) {
        state.fileErrors.push({ file: fname, name: baseName, path: fname, message: `读取清单失败：${String(e?.message ?? e)}` });
        continue;
      }
      const rawText = bytes.toString('utf8');
      const v = validateFlow(rawText, { fileName: fname });
      const sha = sha256Hex(bytes);

      if (!v.ok || v.normalized?.name !== baseName) {
        const errs = Array.isArray(v.errors) ? [...v.errors] : [];
        if (v.ok && v.normalized && v.normalized.name !== baseName) {
          errs.unshift({ path: 'name', message: `文件名 ${fname} 与清单 name（${v.normalized.name}）不一致`, hint: `把文件名改为 ${v.normalized.name}.json 或把 name 改为 ${baseName}`, code: 'bad_file_name' });
        }
        const first = errs[0] ?? { path: fname, message: '清单校验失败' };
        state.fileErrors.push({
          file: fname,
          name: baseName,
          path: first.path && String(first.path).length > 0 ? first.path : fname,
          message: first.message ?? '清单校验失败',
          errors: errs.map((e) => ({ path: e.path || fname, message: e.message, hint: e.hint ?? '', ...(e.code ? { code: e.code } : {}) })),
        });
        // 已注册的同名旧工具若对应文件名现在坏掉：按 manifest 名注销（若可判定）
        if (FLOW_NAME_RE.test(baseName)) {
          desiredActive.set(baseName, { invalid: true });
          presentNames.add(baseName);
          // T4：已审批 active/hidden/stale 清单被手改到校验不过（如注入未知键）→ needs_reapproval(flow_hash_changed)，不注册
          const rowBad = nextFlows[baseName];
          if (rowBad && rowBad.approved_sha256) {
            if (['active', 'hidden', 'stale'].includes(rowBad.state)) {
              const nextBad = reduce(rowBad, { type: 'needs_reapproval' }, nowMs, this.config);
              if (nextBad.state !== rowBad.state) setRow(baseName, nextBad);
            }
            if (nextFlows[baseName].state === 'needs_reapproval') {
              state.needsReasons.set(baseName, 'flow_hash_changed');
            }
          }
        }
        continue;
      }

      const manifest = v.normalized ?? JSON.parse(stripBom(rawText));
      const name = manifest.name;
      presentNames.add(name);
      state.statusCache.set(name, { manifest, risk: manifest.risk, sha, filePath: fpath });

      const row = nextFlows[name] ?? null;
      if (!row || !row.approved_sha256 || !isHex64(row.approved_sha256)) {
        // 无审批记录 / 审批 sha 为空：不新建账本审批，不注册
        state.needsReasons.set(name, 'not_approved');
        continue;
      }

      if (row.approved_sha256 !== sha) {
        // 哈希不符（清单被改）：needs_reapproval(flow_hash_changed)，approved_sha256 保留旧值
        if (!['locked', 'retired'].includes(row.state)) {
          const next = reduce(row, { type: 'needs_reapproval' }, nowMs, this.config);
          if (next.state !== row.state) setRow(name, next);
          state.needsReasons.set(name, 'flow_hash_changed');
          state.statusCache.set(name, { manifest, risk: manifest.risk, sha, filePath: fpath, displayState: nextFlows[name].state });
        } else {
          state.needsReasons.set(name, 'flow_hash_changed');
        }
        continue;
      }

      // 哈希相符：应用时钟迁移
      let workRow = row;
      const clocked = applyClock(workRow, nowMs, this.config);
      if (clocked.state !== workRow.state) {
        workRow = clocked;
        setRow(name, workRow);
      }

      if (workRow.state === 'active') {
        const askReq = externalAskRequirement(workRow, manifest, this.config);
        const blockedExternalNoAsk = manifest.risk === 'external_effect'
          && this.config.flowExternalRequireHostApproval !== false
          && askReq.needs
          && !this.hasHostAskCapability();
        // H06 ⑤：外发工具在缺 ask 能力时不注册（含 every/first_n；auto 在无 ask 通道时也保守不注册，等价默认不开放外发）
        const blockedExternalAll = manifest.risk === 'external_effect'
          && this.config.flowExternalRequireHostApproval !== false
          && !this.hasHostAskCapability();
        desiredActive.set(name, {
          manifest,
          sha,
          filePath: fpath,
          skipRegister: blockedExternalNoAsk || blockedExternalAll,
          skipReason: (blockedExternalNoAsk || blockedExternalAll) ? '外发流程未注册：宿主当前缺 ask 能力/通道（flowExternalRequireHostApproval=true 下默认不开放外发）' : null,
        });
      }
    }

    // 3) 账本有审批行但 flows/<name>.json 缺失 → manifest_missing（needs_reapproval，走草稿 install）
    for (const [lname, lrow] of Object.entries(nextFlows)) {
      if (!FLOW_NAME_RE.test(lname) || !isObj(lrow)) continue;
      if (presentNames.has(lname)) continue;
      // 文件不在（或被列在溢出/坏文件但 baseName 不同的情况已在 presentNames 处理）
      if (overflowFiles.some((f) => f === `${lname}.json`)) continue;
      const stillOnDisk = fs.existsSync(path.join(flowsDir, `${lname}.json`));
      if (stillOnDisk) continue; // 文件在但本轮未处理（如文件名不一致导致 name 不同）：不误判缺失
      const hadApproval = Boolean(lrow.approved_sha256);
      if (!hadApproval) continue;
      state.statusCache.set(lname, {
        manifest: null,
        risk: lrow.confirm_mode != null ? 'external_effect' : 'local_write',
        sha: null,
        filePath: path.join(flowsDir, `${lname}.json`),
      });
      if (!['locked', 'retired', 'needs_reapproval'].includes(lrow.state)) {
        const next = reduce(lrow, { type: 'needs_reapproval' }, nowMs, this.config);
        if (next.state !== lrow.state) setRow(lname, next);
      }
      state.needsReasons.set(lname, 'manifest_missing');
    }

    // 清理 needsReasons 中非 needs_reapproval 展示态的项
    for (const [name] of [...state.needsReasons.entries()]) {
      const r = nextFlows[name];
      if (r && ['locked', 'retired'].includes(r.state)) {
        // locked/retired 优先级高于 needs_reapproval，展示仍归 locked/retired，不标 needs 原因
        state.needsReasons.delete(name);
      }
    }

    // 4) 持久化账本（仅在有变化时原子写；不动 .bak 以外文件）
    if (ledgerDirty) {
      const cleanLedger = { schema: 1, ws_key: wsKey, updated_at: nowMs, flows: nextFlows };
      writeLedgerAtomic(this.home, wsKey, cleanLedger, { now: nowMs, fsImpl: this.fsImpl, logger: this.logger });
    }
    // 再读一次以拿到与磁盘完全一致的有效行（含写失败保护）
    const freshLedger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl, now: nowMs });
    const finalFlows = (!getLedgerMeta(freshLedger).corrupt && freshLedger.flows) ? freshLedger.flows : nextFlows;

    // 5) 注册对账：注销不该注册的，保留签名一致的既有注册（不热改工具定义）
    const keepNames = new Set();
    for (const [name, info] of desiredActive.entries()) {
      if (info.invalid || info.skipRegister) continue;
      keepNames.add(name);
    }
    for (const regName of [...state.registrations.keys()]) {
      if (!keepNames.has(regName)) this.disposeRegistration(state, regName);
    }
    // 同工作区其它 state（如先前 syncNow(null, ws) 的无 agent state）共享/同域注册项也一并按 keepNames 对账，
    // 避免「共享 owners 仍被未重扫的旧 state 持有导致宿主工具表残留已 hidden/失效工具」。
    for (const st of [...this.liveStates]) {
      if (st === state || st.workspace !== state.workspace) continue;
      for (const rn of [...st.registrations.keys()]) {
        if (!keepNames.has(rn)) this.disposeRegistration(st, rn);
      }
    }

    for (const [name, info] of desiredActive.entries()) {
      if (info.invalid || info.skipRegister) {
        state.needsReasons.set(name, info.skipReason ? 'ask_unavailable' : state.needsReasons.get(name) || 'flow_hash_changed');
        continue;
      }
      this.registerFlowInState(state, name, info);
    }

    state.lastSync = Date.now();
    state.dirty = false;
    state.fileCount = manifestFiles.length;
    state.overflowFiles = overflowFiles;

    return {
      ok: true,
      workspace: ws,
      wsKey,
      registered: [...state.registrations.keys()].map((n) => `lens_flow_${n}`).sort(),
      errors: state.fileErrors,
      ledger: { schema: 1, ws_key: wsKey, flows: finalFlows },
    };
  }

  registerFlowInState(state, name, info) {
    const registeredName = `lens_flow_${name}`;
    const manifest = info.manifest;
    const target = this.toolsTarget(state.agent);
    if (!target || !target.tools) return false;
    const desc = assembleFlowDescription(manifest);
    const signature = `${info.sha}|${manifest.version}|${manifest.risk}|${desc}`;
    const existing = state.registrations.get(name);
    if (existing) {
      if (existing.signature === signature && existing.targetTools === target.tools) {
        existing.currentManifest = manifest;
        if (existing.owners instanceof Set) existing.owners.add(state);
        state.conflicts.delete(name);
        state.statusCache.set(name, { ...(state.statusCache.get(name) ?? {}), manifest, risk: manifest.risk });
        return true;
      }
      this.disposeRegistration(state, name);
    }

    // 同一底层工具表下的共享注册记录（防不同 state 在同一根注册表上把自身已注册项误判为外部冲突）
    let sharedMap = this.registryShared.get(target.tools);
    if (!sharedMap) {
      sharedMap = new Map();
      this.registryShared.set(target.tools, sharedMap);
    }
    const peerEntry = sharedMap.get(name);
    if (peerEntry) {
      if (peerEntry.ws === state.workspace && peerEntry.signature === signature) {
        state.registrations.set(name, peerEntry);
        if (!peerEntry.owners) peerEntry.owners = new Set();
        peerEntry.owners.add(state);
        peerEntry.currentManifest = manifest;
        state.conflicts.delete(name);
        this.knownFlowToolNames.add(registeredName);
        state.statusCache.set(name, { manifest, risk: manifest.risk, sha: info.sha, filePath: info.filePath });
        return true;
      }
      if (peerEntry.ws === state.workspace && peerEntry.signature !== signature) {
        for (const st of [...(peerEntry.owners ?? [])]) {
          if (st.registrations?.get(name) === peerEntry) st.registrations.delete(name);
        }
        try { peerEntry.dispose?.(); } catch {}
        sharedMap.delete(name);
      }
    }

    const definition = {
      name: registeredName,
      description: desc,
      parameters: manifest.params,
      timeoutMs: flowToolTimeoutMs(manifest, this.config),
      output: {
        schema: {},
        render: (renderArgs, value) => renderFlowResult(renderArgs, value),
      },
      execute: async (callArgs, execArg) => {
        try {
          return await this.executeFlowTool(name, callArgs ?? {}, execArg ?? {}, state);
        } catch (e) {
          return {
            ok: false,
            flow: name,
            error: {
              code: 'internal_error',
              message: `流程工具调用异常（已安全收敛）：${String(e?.message ?? e).slice(0, 120)}`,
              hint: FIXED_FLOW_HINT,
            },
          };
        }
      },
    };

    // 先显式查重（若宿主 tools 面提供 has/getRegistration/get）以便给出清晰冲突原因；
    // DSH 0.4.0 的 ctx.tools 已无 has，用 getRegistration（不需要根注册表）或 get 兜底。
    // 对 agent.ctx.tools（target.scoped）必须把当前 agent 作为 scope 传给 getRegistration：
    // 0.4.0 省略 scope 时按 unscoped 视图解析（dsh-tools/src/index.ts:344-357），会漏掉该 agent
    // 作用域内的同名占用、又可能把全局同名工具误判为冲突；未注册成功仍由下面的 register() 兜底。
    try {
      const useGetRegistration = typeof target.tools.has !== 'function' && typeof target.tools.getRegistration === 'function';
      const hasFn = typeof target.tools.has === 'function'
        ? target.tools.has
        : (useGetRegistration ? target.tools.getRegistration : target.tools.get);
      if (typeof hasFn === 'function') {
        const scopeKey = useGetRegistration && target.scoped && state.agent && typeof state.agent === 'object'
          ? state.agent
          : undefined;
        const occupied = scopeKey !== undefined
          ? hasFn.call(target.tools, registeredName, scopeKey)
          : hasFn.call(target.tools, registeredName);
        if (occupied) {
          const msg = `注册名冲突：${registeredName} 已被其它工具占用（不覆盖、不注册；请改名或先移除冲突工具）`;
          state.conflicts.set(name, msg);
          this.logger.warn?.(msg);
          return false;
        }
      }
    } catch {}

    let disposeFn = null;
    try {
      disposeFn = target.tools.register(definition);
    } catch (e) {
      const msg = `注册名冲突或注册失败：${registeredName} 未能注册（${String(e?.message ?? e).slice(0, 120)}）；不覆盖既有工具`;
      state.conflicts.set(name, msg);
      this.logger.warn?.(msg);
      return false;
    }
    const dispose = () => {
      try {
        if (typeof disposeFn === 'function') disposeFn();
      } catch {}
    };
    const newEntry = {
      registeredName,
      definition,
      dispose,
      signature,
      targetTools: target.tools,
      currentManifest: manifest,
      ws: state.workspace,
      owners: new Set([state]),
    };
    sharedMap.set(name, newEntry);
    state.registrations.set(name, newEntry);
    this.knownFlowToolNames.add(registeredName);
    state.conflicts.delete(name);
    state.statusCache.set(name, { manifest, risk: manifest.risk, sha: info.sha, filePath: info.filePath });
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* status 全量视图（调 sync 做同步迁移；零 bridge 请求）                */
  /* ---------------------------------------------------------------- */

  buildStatus(agent, workspace) {
    const agentObj = agent && typeof agent === 'object' ? agent : null;
    const ws = workspace
      ? path.resolve(workspace)
      : (typeof agent === 'string' ? path.resolve(agent) : (this.workspaceForAgent(agentObj) ?? this.defaultWorkspace));
    const syncRes = this.sync(agentObj, ws, { reason: 'status' });
    const nowMs = this.nowMs();
    const groups = {
      active: [], hidden: [], stale: [], retire_recommended: [], needs_reapproval: [],
      disabled_failed: [], locked: [], retired: [], draft: [],
    };
    const warnings = [];
    const errors = [];
    const draftsErrors = [];
    const conflicts = [];

    if (!ws) {
      return {
        ok: true, flows: groups, drafts: [],
        quota: { active: 0, max: this.config.flowMaxActive ?? 8, desc_chars: 0, desc_max: DESC_QUOTA_MAX, active_text: `0/${this.config.flowMaxActive ?? 8}`, desc_text: `0/${DESC_QUOTA_MAX}` },
        drafts_errors: [], candidates: [], inflight: [], errors: [], warnings: ['无法确定会话工作区（无 workingDirectory 服务或会话未绑定目录）'],
        ledger_error: null,
      };
    }

    const wsKey = workspaceKeyFor(ws);
    const ledger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl, now: nowMs });
    const meta = getLedgerMeta(ledger);
    const ledgerCorrupt = Boolean(meta.corrupt || syncRes.ledger_corrupt);
    const rows = (!ledgerCorrupt && ledger.flows) ? ledger.flows : {};

    if (ledgerCorrupt) {
      const msg = `流程账本损坏（主账本与 .bak 均不可读，fail-closed 未注册任何流程）：${syncRes.ledger_error ?? meta.error ?? '未知错误'}`;
      errors.push({ file: `${wsKey}.json`, path: 'ledger', message: msg });
      warnings.push(msg);
    }

    const stateForWs = [...this.liveStates].find((s) => s.workspace === ws && (agentObj ? s.agent === agentObj : true)) ?? [...this.liveStates].find((s) => s.workspace === ws);
    const fileErrors = stateForWs?.fileErrors ?? [];
    for (const fe of fileErrors) errors.push(fe);

    const needsReasons = stateForWs?.needsReasons ?? new Map();
    const conflictMap = stateForWs?.conflicts ?? new Map();
    const statusCache = stateForWs?.statusCache ?? new Map();

    const allNames = new Set([...Object.keys(rows), ...presentManifestNamesInDir(ws), ...statusCache.keys()]);
    let activeCount = 0;
    let descChars = 0;

    const itemFromRow = (name, row, groupState, reasonCode = null, manifest = null) => {
      const external = (manifest?.risk ?? (row.confirm_mode != null ? 'external_effect' : 'local_write')) === 'external_effect';
      const unstable = groupState === 'active' && isUnstableLabel({ ...row, state: groupState }, this.config);
      const registered = Boolean(stateForWs?.registrations?.has(name));
      const item = {
        name,
        version: row.version ?? manifest?.version ?? 1,
        risk: manifest?.risk ?? (external ? 'external_effect' : 'local_write'),
        confirm_mode: external ? (row.confirm_mode ?? manifest?.confirm_mode ?? 'every') : null,
        confirm_first_n: external ? (row.confirm_first_n ?? null) : null,
        runs: row.runs ?? 0,
        ok: row.ok ?? 0,
        fail: Math.max(0, (row.runs ?? 0) - (row.ok ?? 0)),
        gate_block: row.gate_block ?? 0,
        paused_abort: row.paused_abort ?? 0,
        unknown: row.unknown ?? 0,
        trials: row.trials ?? 0,
        confirmed_runs: row.confirmed_runs ?? 0,
        consecutive_fail: row.consecutive_fail ?? 0,
        consecutive_gate_block: row.consecutive_gate_block ?? 0,
        env_fails: row.env_fails ?? 0,
        unknown_count: row.unknown_count ?? 0,
        unstable,
        last_error: row.last_error ?? null,
        last_used_at: row.last_used_at ?? null,
        last_ok_at: row.last_ok_at ?? null,
        installed_at: row.installed_at ?? null,
        state: groupState,
        state_changed_at: row.state_changed_at ?? null,
        registered,
      };
      if (item.confirm_mode === null) delete item.confirm_first_n;
      if (reasonCode) item.reason = reasonCode;
      if (row.stale_reason) item.stale_reason = row.stale_reason;
      if (row.locked_reason) item.locked_reason = row.locked_reason;
      if (item.unstable) item.note = 'unstable 标签：环境类失败连续偏多，建议检查 scenario 与窗口环境（仍保持 active，不停用）';
      return item;
    };

    // 收集 needs_reapproval 但未写账本的项（not_approved 不新建账本行）
    const notApprovedExtras = new Map();
    for (const [name, reason] of needsReasons.entries()) {
      if (!rows[name]) notApprovedExtras.set(name, reason);
    }

    for (const name of [...allNames].sort()) {
      const cached = statusCache.get(name);
      const manifest = cached?.manifest ?? readManifestIfValid(path.join(ws, '.lens', 'flows', `${name}.json`));
      const row = rows[name];

      if (conflictMap.has(name)) {
        const msg = conflictMap.get(name);
        conflicts.push({ name, message: msg });
        warnings.push(msg);
        // 冲突 flow 不显示在 active 组；单列 conflicts 并记入 errors
        errors.push({ file: `flows/${name}.json`, name, path: 'registered_as', code: 'name_conflict', message: msg });
        continue;
      }

      if (!row) {
        if (manifest) {
          const reason = notApprovedExtras.get(name) ?? 'not_approved';
          const pseudoRow = {
            version: manifest.version, risk: manifest.risk, confirm_mode: manifest.risk === 'external_effect' ? (manifest.confirm_mode ?? 'every') : null,
            runs: 0, ok: 0, fail: 0, gate_block: 0, paused_abort: 0, unknown: 0, trials: 0, confirmed_runs: 0,
            consecutive_fail: 0, consecutive_gate_block: 0, env_fails: 0, unknown_count: 0, last_error: null,
          };
          groups.needs_reapproval.push(itemFromRow(name, pseudoRow, 'needs_reapproval', reason, manifest));
        }
        continue;
      }

      // 决定展示组（优先级最严档 + needsReasons 覆盖）
      let displayState = row.state;
      const reason = needsReasons.get(name) ?? null;
      if (reason === 'not_approved' || reason === 'flow_hash_changed' || reason === 'manifest_missing') {
        displayState = pickStrictestState([row.state, 'needs_reapproval']);
      }
      const reasonForItem = displayState === 'needs_reapproval'
        ? (reason ?? (row.approved_sha256 ? undefined : 'not_approved') ?? (manifest ? undefined : 'manifest_missing'))
        : null;

      const item = itemFromRow(name, row, displayState, reasonForItem, manifest);
      if (groups[displayState]) groups[displayState].push(item);
      else groups.active.push(item);

      if (row.state === 'active' && displayState === 'active') {
        activeCount += 1;
        if (manifest) descChars += assembleFlowDescription(manifest).length;
      }
      if (displayState === 'needs_reapproval') {
        if (item.reason === 'manifest_missing') item.hint = '清单已缺失：请用 draft 生成 _drafts 草稿后 install';
        else item.hint = '用户同意后调用 lens_flow install（就地重新审批或草稿安装）';
      }
      if (displayState === 'stale' && row.stale_reason === 'gate_block') {
        item.hint = '外发作用域门连续拦截：核对目标窗口后用 install 就地重新审批恢复';
      }
      if (displayState === 'retire_recommended') {
        item.hint = '90 天未使用：建议 retire（不会自动删除或自动 retire）';
      }
      if (displayState === 'locked') {
        item.hint = 'locked：只能由用户经宿主 ask 批准 rollback(unlock:true)/install/retire 处理，模型不能自行解锁';
      }
      void activeCount;
    }

    // 真正统计账本 state=active（含 unstable active，不含其它状态）
    let ledgerActiveCount = 0;
    for (const r of Object.values(rows)) if (r && r.state === 'active') ledgerActiveCount += 1;

    // 草稿扫描（_drafts/*.json 直接子文件）
    const draftsDir = path.join(ws, '.lens', 'flows', '_drafts');
    let draftFiles = [];
    try {
      draftFiles = this.fsImpl.readdirSync(draftsDir, { withFileTypes: true })
        .filter((e) => {
          const fn = typeof e === 'string' ? e : e.name;
          const isFile = typeof e === 'string' ? true : (typeof e.isFile === 'function' ? e.isFile() : true);
          return isFile && fn.endsWith('.json') && !fn.startsWith('_') && !fn.startsWith('.');
        })
        .map((e) => (typeof e === 'string' ? e : e.name))
        .sort();
    } catch {
      draftFiles = [];
    }
    for (const fname of draftFiles) {
      const dpath = path.join(draftsDir, fname);
      let raw = '';
      try { raw = this.fsImpl.readFileSync(dpath, 'utf8'); } catch (e) {
        draftsErrors.push({ file: `_drafts/${fname}`, path: `_drafts/${fname}`, message: `读取草稿失败：${String(e?.message ?? e)}` });
        continue;
      }
      const v = validateFlow(raw);
      const parsed = safeJsonParse(raw).value;
      let mtime = 0;
      try { mtime = this.fsImpl.statSync(dpath).mtimeMs; } catch {}
      const expired = mtime > 0 && (nowMs - mtime > DRAFT_EXPIRE_DAYS_MS);
      const dItem = {
        name: v.normalized?.name ?? parsed?.name ?? fname.slice(0, -5),
        version: v.normalized?.version ?? parsed?.version ?? null,
        risk: v.normalized?.risk ?? parsed?.risk ?? null,
        confirm_mode: (v.normalized?.risk ?? parsed?.risk) === 'external_effect' ? (v.normalized?.confirm_mode ?? 'every') : null,
        draft_path: dpath,
        mtime,
        expired,
        valid: v.ok,
        state: 'draft',
      };
      if (expired) dItem.note = '草稿已过期（mtime 超过 7 天，仅提示不删除）';
      if (v.ok) groups.draft.push(dItem);
      else {
        const fe = { file: `_drafts/${fname}`, path: v.errors?.[0]?.path || `_drafts/${fname}`, message: v.errors?.[0]?.message ?? '草稿校验失败', errors: v.errors ?? [] };
        draftsErrors.push(fe);
        groups.draft.push({ ...dItem, errors: v.errors ?? [], note: [expired ? '草稿已过期' : '', '草稿校验未通过'].filter(Boolean).join('；') });
      }
      if (expired) warnings.push(`_drafts/${fname} 草稿已过期（仅提示，不自动删除）`);
    }

    // 候选（含成本估计）
    let candidates = [];
    if (this.config.flowSignals !== false) {
      candidates = this.getCandidatesForWorkspace(ws).map((c) => ({ ...c }));
    }

    // 遗留 inflight（run_id ∉ activeRuns 才列）
    const inflight = [];
    let inflightNotice = null;
    const infNow = readInflight(this.home, wsKey);
    if (infNow && infNow.run_id && !this.activeRuns.has(infNow.run_id)) {
      inflight.push({
        run_id: infNow.run_id,
        flow: infNow.flow,
        version: infNow.version,
        started_at: infNow.started_at,
        ws_key: infNow.ws_key,
      });
      inflightNotice = `发现遗留 inflight（流程 ${infNow.flow}，run_id 不属本进程在跑集合）：已置 locked(locked_reason=inflight)，插件不自动重发/不自动删文件；请用户确认后通过 install / rollback(unlock:true) / retire 处理`;
      warnings.push(inflightNotice);
    }

    if (this.config.flowExternalRequireHostApproval === false) {
      warnings.unshift('【警告】外发硬门已被手动关闭（flowExternalRequireHostApproval=false）：外发流程调用不再经宿主 ask；管理动作 ask 不受影响。真宿主 ask 实测通过前请保持 true！');
    }
    if (stateForWs) {
      for (const [n, info] of stateForWs.statusCache.entries()) {
        if (info?.skipRegisterNote) warnings.push(info.skipRegisterNote);
      }
    }
    // 外发缺 ask 能力未注册提示
    for (const [n, r] of Object.entries(rows)) {
      if (r?.state === 'active' && n && !stateForWs?.registrations?.has(n) && !conflictMap.has(n) && !needsReasons.has(n)) {
        const m = statusCache.get(n)?.manifest;
        if (m?.risk === 'external_effect' && this.config.flowExternalRequireHostApproval !== false && !this.hasHostAskCapability()) {
          warnings.push(`外发流程 ${n} 因宿主缺 ask 能力未注册（host_approval_unavailable 风险预防，真宿主 ask 实测通过前默认不开放外发）`);
        }
      }
    }

    const maxActive = this.config.flowMaxActive ?? 8;
    const activeText = `${ledgerActiveCount}/${maxActive}`;
    const descText = `${descChars}/${DESC_QUOTA_MAX}`;

    return {
      ok: true,
      workspace: ws,
      ws_key: wsKey,
      ledger_error: ledgerCorrupt ? (syncRes.ledger_error ?? meta.error ?? '账本损坏') : null,
      flows: groups,
      drafts: groups.draft,
      quota: {
        active: ledgerActiveCount,
        max: maxActive,
        desc_chars: descChars,
        desc_max: DESC_QUOTA_MAX,
        active_text: activeText,
        desc_text: descText,
        text: `活跃 ${activeText} · 描述字数 ${descText}`,
      },
      summary: `活跃 ${activeText} · 描述 ${descText} · 状态分组 active=${groups.active.length} needs_reapproval=${groups.needs_reapproval.length} locked=${groups.locked.length}`,
      drafts_errors: draftsErrors,
      candidates,
      inflight,
      inflight_notice: inflightNotice,
      errors,
      conflicts,
      warnings,
    };
  }

  status(agentOrOptions, workspaceMaybe) {
    if (isObj(agentOrOptions) && ('workspace' in agentOrOptions || 'agent' in agentOrOptions) && !('session' in agentOrOptions)) {
      const agent = agentOrOptions.agent ?? null;
      const ws = agentOrOptions.workspace ?? this.workspaceForAgent(agent);
      return this.buildStatus(agent, ws);
    }
    const agent = (agentOrOptions && typeof agentOrOptions === 'object') ? agentOrOptions : null;
    const ws = typeof workspaceMaybe === 'string' ? workspaceMaybe : (typeof agentOrOptions === 'string' ? agentOrOptions : this.workspaceForAgent(agent));
    return this.buildStatus(agent, ws);
  }
}

/* 局部辅助函数（类外纯函数） */
function presentManifestNamesInDir(ws) {
  try {
    const dir = path.join(ws, '.lens', 'flows');
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => (typeof e === 'string' ? true : e.isFile()))
      .map((e) => (typeof e === 'string' ? e : e.name))
      .filter((fn) => fn.endsWith('.json') && !fn.startsWith('_') && !fn.startsWith('.'))
      .map((fn) => fn.slice(0, -5))
      .filter((n) => FLOW_NAME_RE.test(n));
  } catch {
    return [];
  }
}

function readManifestIfValid(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const v = validateFlow(raw);
    if (v.ok) return v.normalized;
    const p = safeJsonParse(raw).value;
    return isObj(p) ? p : null;
  } catch {
    return null;
  }
}


/* ------------------------------------------------------------------ */
/* FlowManager.prototype 第二批方法：管理动作 / 执行入口 / 钩子 / 信号      */
/* ------------------------------------------------------------------ */

Object.assign(FlowManager.prototype, {
  getLastSuccessfulAct(sessionId) {
    const sid = sessionId ?? 'default';
    const rec = this.lastSuccessfulActBySession.get(sid)
      ?? (this.lastSuccessfulAct && this.lastSuccessfulAct !== this.lastSuccessfulActBySession ? this.lastSuccessfulAct.get?.(sid) : null)
      ?? null;
    if (!rec) return null;
    if (this.nowMs() - rec.ts > DRAFT_TTL_MS) {
      this.lastSuccessfulActBySession.delete(sid);
      return null;
    }
    return rec;
  },

  sessionIdForExec(exec) {
    const id = exec?.agent?.session?.id ?? exec?.sessionId ?? null;
    return id !== undefined && id !== null && String(id).trim() !== '' ? String(id) : (this.config.session ?? 'default');
  },

  sessionWorkspace(sessionId) {
    try {
      const wd = this.getService('workingDirectory');
      if (wd && typeof wd.get === 'function') {
        const dir = wd.get({ id: sessionId });
        if (typeof dir === 'string' && dir.trim()) return path.resolve(dir);
      }
    } catch {}
    if (this.defaultWorkspace) return this.defaultWorkspace;
    for (const st of this.liveStates) if (st.workspace) return st.workspace;
    return null;
  },

  async resolveWorkspaceForExec(exec, explicitWorkspace = null) {
    if (explicitWorkspace) return path.resolve(explicitWorkspace);
    const agent = exec?.agent ?? null;
    const direct = this.workspaceForAgent(agent);
    if (direct) return direct;
    if (agent) {
      const asyncDir = await this.workspaceForAgentAsync(agent, exec?.signal);
      if (asyncDir) return asyncDir;
    }
    const sid = this.sessionIdForExec(exec);
    return this.sessionWorkspace(sid);
  },

  /** lens_flow 管理工具 execute 实现（永不抛）。 */
  async executeManagement(rawArgs, exec = {}) {
    try {
      const args = isObj(rawArgs) ? rawArgs : {};
      if (!isObj(rawArgs)) {
        return mgmtError('bad_args', 'lens_flow 参数必须是对象', '传 JSON 对象，如 {"action":"status"}', { path: '' });
      }
      for (const k of Object.keys(args)) {
        if (!MGMT_ALLOWED_KEYS.has(k)) {
          return mgmtError('bad_args', `lens_flow 未知参数键 ${k}`, '只用参数矩阵内的键', { path: k });
        }
      }
      if (args.action !== undefined && (typeof args.action !== 'string' || !MANAGEMENT_ACTIONS.includes(args.action))) {
        return mgmtError('bad_args', `未知 action：${JSON.stringify(args.action)}`, `action 只能是 ${MANAGEMENT_ACTIONS.join('/')}`, { path: 'action' });
      }
      if (args.user_confirmed !== undefined && typeof args.user_confirmed !== 'boolean') {
        return mgmtError('bad_args', 'user_confirmed 必须是 boolean（true/false）', '需要确认时传布尔 true', { path: 'user_confirmed' });
      }
      const action = args.action ?? 'status';

      if (args.confirm_mode !== undefined && (action === 'install' || action === 'rollback') && !CONFIRM_MODES.includes(args.confirm_mode)) {
        return mgmtError('bad_args', `confirm_mode 非法：${args.confirm_mode}`, 'confirm_mode 取 every / first_n / auto', { path: 'confirm_mode' });
      }
      if (args.confirm_first_n !== undefined && (action === 'install' || action === 'rollback')
        && (!Number.isInteger(args.confirm_first_n) || args.confirm_first_n < 1 || args.confirm_first_n > 10)) {
        return mgmtError('bad_args', 'confirm_first_n 必须是 1..10 的整数', '传 1..10 整数', { path: 'confirm_first_n' });
      }

      switch (action) {
        case 'example':
          return this.handleExample();
        case 'validate':
          return this.handleValidate(args, exec);
        case 'draft':
          return this.handleDraft(args, exec);
        case 'test':
          return this.handleTest(args, exec);
        case 'install':
          return this.handleInstall(args, exec);
        case 'retire':
          return this.handleRetire(args, exec);
        case 'rollback':
          return this.handleRollback(args, exec);
        case 'status':
        default: {
          const agent = exec?.agent ?? null;
          const ws = await this.resolveWorkspaceForExec(exec, null);
          const st = this.status(agent, ws);
          return st;
        }
      }
    } catch (e) {
      this.logger.error?.(`lens_flow 管理执行异常：${String(e?.stack ?? e?.message ?? e)}`);
      return mgmtError('internal_error', `管理工具内部异常（已安全收敛）：${String(e?.message ?? e).slice(0, 120)}`, '查看插件日志；可先用 lens_flow status 查看状态');
    }
  },

  handleExample() {
    const t = exampleManifests();
    return {
      ok: true,
      templates: {
        local_write: JSON.stringify(t.local_write, null, 2),
        external_effect: JSON.stringify(t.external_effect, null, 2),
      },
    };
  },

  readManifestTextCandidate(ws, name) {
    const flowsDir = path.join(ws, '.lens', 'flows');
    const draftPath = path.join(flowsDir, '_drafts', `${name}.json`);
    const flowPath = path.join(flowsDir, `${name}.json`);
    if (fs.existsSync(draftPath)) return { exists: true, path: draftPath, raw: fs.readFileSync(draftPath, 'utf8'), kind: 'draft' };
    if (fs.existsSync(flowPath)) return { exists: true, path: flowPath, raw: fs.readFileSync(flowPath, 'utf8'), kind: 'flow' };
    return { exists: false, path: null, raw: null, kind: null };
  },

  handleValidate(args, exec = null) {
    const hasName = typeof args.name === 'string' && args.name.trim().length > 0;
    const hasManifest = args.manifest !== undefined && args.manifest !== null;
    if (hasName === hasManifest) {
      const msg = hasName ? 'name 与 manifest 不能同时传（二选一）' : '必须传 name 或 manifest 之一';
      return {
        ok: false,
        error: { code: 'bad_args', message: msg, hint: '传 name（查 _drafts 优先于 flows）或传 manifest 对象，二选一', path: '' },
        errors: [{ path: '', message: msg, hint: '二选一传参' }],
        warnings: [],
      };
    }
    let raw;
    const sourcePath = null;
    if (hasName) {
      const name = args.name.trim();
      if (!FLOW_NAME_RE.test(name)) {
        const errors = [{ path: 'name', message: `流程名 ${name} 不符合 ^[a-z][a-z0-9_]{0,23}$`, hint: '改用小写 snake_case 合法名称' }];
        return { ok: false, error: { code: 'bad_args', message: errors[0].message, hint: errors[0].hint, path: 'name' }, errors, warnings: [] };
      }
      const ws = this.workspaceForAgent(exec?.agent) ?? this.sessionWorkspace(this.sessionIdForExec(exec)) ?? this.defaultWorkspace;
      return this.validateNameInWorkspace(ws, name);
    }
    let input = args.manifest;
    if (typeof input === 'string') input = input;
    const v = validateFlow(input);
    if (!v.ok) return validationFailure(v);
    const norm = v.normalized;
    const desc = assembleFlowDescription(norm);
    return {
      ok: true,
      errors: [],
      warnings: v.warnings ?? [],
      summary: {
        steps: norm.steps.length,
        assembled_desc_len: desc.length,
        assembled_desc_preview: desc.slice(0, 100),
      },
      source: sourcePath,
    };
  },

  workspaceForAgentSyncSafe(ws) {
    return ws ?? this.defaultWorkspace ?? null;
  },

  validateNameInWorkspace(ws, name) {
    if (!ws) {
      return {
        ok: false,
        error: { code: 'bad_args', message: '无法确定工作区，无法按 name 查找草稿/清单', hint: '在工作区会话中调用或改用 manifest 参数' },
        errors: [{ path: 'name', message: '无法确定工作区', hint: '改用 manifest 参数' }],
        warnings: [],
      };
    }
    const got = this.readManifestTextCandidate(ws, name);
    if (!got.exists) {
      return {
        ok: false,
        error: { code: 'not_found', message: `找不到流程名 ${name} 对应的草稿（_drafts/${name}.json）或清单（flows/${name}.json）`, hint: '先用 lens_flow draft 生成草稿，或用 status 核对流程名' },
        errors: [{ path: 'name', message: `文件不存在（${name}）`, hint: '先 draft 或检查 name' }],
        warnings: [],
      };
    }
    const v = validateFlow(got.raw);
    if (!v.ok) return { ...validationFailure(v), source: got.path };
    const norm = v.normalized;
    const desc = assembleFlowDescription(norm);
    return {
      ok: true,
      errors: [],
      warnings: v.warnings ?? [],
      summary: {
        steps: norm.steps.length,
        assembled_desc_len: desc.length,
        assembled_desc_preview: desc.slice(0, 100),
      },
      source: got.path,
      manifest_kind: got.kind,
    };
  },

  handleDraft(args, exec) {
    const name = args.name;
    if (typeof name !== 'string' || !name.trim()) {
      return mgmtError('bad_args', 'draft 必须传 name', '传合法流程名 name', { path: 'name', reasons: [] });
    }
    if (!FLOW_NAME_RE.test(name)) {
      return {
        ok: false,
        error: { code: 'bad_args', path: 'name', message: `流程名 ${name} 不符合 ^[a-z][a-z0-9_]{0,23}$`, hint: '改用小写字母开头、仅含 a-z0-9_ 且不超过 24 字的名称' },
        errors: [{ path: 'name', message: `非法流程名 ${name}`, hint: '用小写字母与下划线，如 note_search' }],
      };
    }
    const hasScenario = args.scenario !== undefined && args.scenario !== null;
    const hasManifest = args.manifest !== undefined && args.manifest !== null;
    if (hasScenario === hasManifest) {
      return mgmtError('bad_args', hasScenario ? 'draft 的 scenario（last_act 路径）与 manifest（手写路径）不能同时传' : 'draft 必须传 scenario（从最近 lens_act 生成）或 manifest（手写清单）之一', '二者恰传其一', { path: hasScenario ? 'manifest' : 'scenario' });
    }
    if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') {
      return mgmtError('bad_args', 'overwrite 必须是 boolean', '需要覆盖时传 overwrite:true', { path: 'overwrite' });
    }
    if (args.description !== undefined && typeof args.description !== 'string') {
      return mgmtError('bad_args', 'description 必须是字符串', '传简短中文描述字符串', { path: 'description' });
    }

    const ws = this.workspaceForAgent(exec?.agent) ?? this.sessionWorkspace(this.sessionIdForExec(exec)) ?? this.defaultWorkspace;
    if (!ws) return mgmtError('bad_args', '无法确定会话工作区', '在工作区会话中使用 draft');
    const flowsDir = path.join(ws, '.lens', 'flows');
    const draftPath = path.join(flowsDir, '_drafts', `${name}.json`);
    const flowPath = path.join(flowsDir, `${name}.json`);
    const draftExists = fs.existsSync(draftPath);
    const flowExists = fs.existsSync(flowPath);

    if (args.overwrite !== true && (draftExists || flowExists)) {
      return mgmtError(
        draftExists ? 'draft_exists' : 'overwrite_required',
        `${draftExists ? `草稿 _drafts/${name}.json` : `同名在用流程 flows/${name}.json`} 已存在：写草稿需显式传 overwrite:true`,
        '确认要覆盖草稿时传 overwrite:true（draft 只写 _drafts/，不会改 flows/）',
        { path: draftExists ? `drafts/${name}` : `flows/${name}` },
      );
    }

    // ---------- manifest 手写路径 ----------
    if (hasManifest) {
      let parsed = args.manifest;
      if (typeof parsed === 'string') {
        const pj = safeJsonParse(parsed);
        if (!pj.ok) {
          return {
            ok: false,
            error: { code: 'bad_args', path: 'manifest', message: `manifest JSON 解析失败：${pj.error.slice(0, 80)}`, hint: '传合法 JSON 对象' },
            errors: [{ path: 'manifest', message: 'manifest 不是合法 JSON', hint: '修正 JSON' }],
          };
        }
        parsed = pj.value;
      }
      if (!isObj(parsed)) {
        return {
          ok: false,
          error: { code: 'bad_args', path: 'manifest', message: 'manifest 必须是对象或 JSON 字符串', hint: '传清单 JSON 对象' },
          errors: [{ path: 'manifest', message: 'manifest 类型错误', hint: '传对象' }],
        };
      }
      if (parsed.name !== undefined && parsed.name !== name) {
        return {
          ok: false,
          error: { code: 'bad_args', path: 'name', message: `manifest.name（${parsed.name}）与传入 name（${name}）不一致`, hint: '让两者一致或省略 manifest.name' },
          errors: [{ path: 'name', message: 'manifest.name 与参数 name 不一致', hint: `把 manifest.name 改为 ${name}` }],
        };
      }
      const merged = { ...parsed, name };
      if (args.description !== undefined) merged.description = args.description;
      const v = validateFlow(merged);
      if (!v.ok) return validationFailure(v);
      const outManifest = merged;
      const text = JSON.stringify(outManifest, null, 2);
      const w = writeBytesAtomic(draftPath, Buffer.from(text, 'utf8'));
      if (!w.ok) return mgmtError('internal_error', `写草稿文件失败：${w.error}`, '检查 _drafts 目录写权限');
      return {
        ok: true,
        draft_path: draftPath,
        manifest: outManifest,
        version: outManifest.version,
        risk: outManifest.risk,
        next: ['改写/核对 description 与 example', '核对 scenario（含 do 必须含 process）', '按需补 when/expect', 'lens_flow validate/test 检查', '先问用户，用户同意后再 install'],
        errors: [],
        warnings: v.warnings ?? [],
      };
    }

    // ---------- last_act 捕获路径 ----------
    const sessionId = this.sessionIdForExec(exec);
    let batchEntry = this.lastBatchBySession.get(sessionId) ?? null;
    if (!batchEntry) {
      const fb = this.getLastSuccessfulAct(sessionId);
      if (fb) batchEntry = { record: { sessionId, ...fb }, ts: fb.ts };
    }
    const nowMs = this.nowMs();
    const freshBatch = batchEntry && (nowMs - batchEntry.ts <= DRAFT_TTL_MS) ? batchEntry : null;
    if (batchEntry && !freshBatch) {
      this.lastBatchBySession.delete(sessionId);
      this.lastSuccessfulActBySession.delete(sessionId);
    }

    if (!freshBatch) {
      const lastUns = this.lastUnsupportedBySession.get(sessionId);
      if (lastUns && nowMs - lastUns.ts <= DRAFT_TTL_MS && Array.isArray(lastUns.reasons) && lastUns.reasons.length > 0) {
        return this.draftUnsupportedReturn(lastUns.reasons);
      }
      return mgmtError('no_recent_act', '最近 30 分钟内没有可用于固化的 lens_act 批次记录', '先成功执行一段 lens_act 操作，或改用 manifest / example 手写清单', { reasons: [] });
    }

    const record = freshBatch.record;
    const unsupported = collectDraftUnsupported(record);
    if (unsupported.length > 0) {
      this.lastUnsupportedBySession.set(sessionId, { reasons: unsupported, ts: nowMs });
      return this.draftUnsupportedReturn(unsupported);
    }
    this.lastUnsupportedBySession.delete(sessionId);

    if (!isObj(args.scenario) || Object.keys(args.scenario).length === 0) {
      return mgmtError('bad_args', 'draft（last_act 路径）必须传有效的 scenario 对象（如 {process:"msedge"}）', '补传 scenario.process / title_contains', { path: 'scenario' });
    }

    // 规范化为引擎实际发送的动作列表
    let expanded;
    try {
      const sanitized = record.actions.map((a, i) => sanitizeAction(a, i, record.actions.length));
      expanded = expandInlineTargets(sanitized);
    } catch (e) {
      const reasons = [`批次动作展开失败：${String(e?.message ?? e).slice(0, 120)}`];
      return this.draftUnsupportedReturn(reasons);
    }

    const maxVer = this.maxSeenVersion(ws, name);
    const conv = convertActionsToDraftManifest(expanded, args.scenario, args.description, maxVer + 1);
    if (!conv.ok) {
      this.lastUnsupportedBySession.set(sessionId, { reasons: conv.reasons, ts: nowMs });
      return this.draftUnsupportedReturn(conv.reasons);
    }
    const draft = { ...conv.manifest, name };

    // 与现版骨架完全等价 → same_as_current
    if (flowExists) {
      const curManifest = readManifestIfValid(flowPath);
      if (curManifest && Array.isArray(curManifest.steps)) {
        const curSig = JSON.stringify(canonicalStepsSignature(curManifest.steps));
        const newSig = JSON.stringify(canonicalStepsSignature(draft.steps));
        if (curSig === newSig) {
          const ledger = readLedger(this.home, workspaceKeyFor(ws), { fsImpl: this.fsImpl });
          const lastErr = ledger.flows?.[name]?.last_error ?? null;
          return {
            ok: false,
            error: {
              code: 'same_as_current',
              message: '重捕获的动作序列与现版流程骨架相同：这更可能是环境问题而非界面改版',
              hint: '请检查目标窗口是否已打开/在前台、scenario 是否匹配或 OCR 是否异常，不要盲目升版重起草',
              last_error: lastErr,
            },
            last_error: lastErr,
            code: 'same_as_current',
          };
        }
      }
    }

    const v = validateFlow(draft);
    if (!v.ok) return validationFailure(v);
    const text = JSON.stringify(draft, null, 2);
    const w = writeBytesAtomic(draftPath, Buffer.from(text, 'utf8'));
    if (!w.ok) return mgmtError('internal_error', `写草稿文件失败：${w.error}`, '检查 _drafts 目录权限');

    if (this.unresolvedNotice) this.unresolvedNotice.adopted = true;

    const cur = flowExists ? readManifestIfValid(flowPath) : null;
    const diff = this.computeManifestDiff(cur, draft);
    return {
      ok: true,
      draft_path: draftPath,
      manifest: draft,
      version: draft.version,
      risk: draft.risk,
      diff,
      diff_summary: diff.summary,
      next: ['核对并改写草稿 description/example（确认锚点与参数语义）', '核对 scenario', '按需补 when/expect 锚点', '用 lens_flow validate / test 校验与只读预演', '先问用户，用户同意后 lens_flow install 启用'],
      errors: [],
      warnings: v.warnings ?? [],
    };
  },

  draftUnsupportedReturn(reasons) {
    const list = Array.isArray(reasons) ? reasons.map((r) => String(r)) : [String(reasons)];
    return {
      ok: false,
      error: {
        code: 'draft_unsupported',
        message: `当前捕获不能直接生成流程草稿（${list.length} 条原因）`,
        hint: '请用 find 文字目标重做一次全成功且无禁用字段的 lens_act，或用 lens_flow example 参考手写 manifest',
        reasons: list,
      },
      reasons: list,
      suggestions: [
        '把 mark/x/y 目标改为 find:"文字" 重新执行 lens_act',
        '去掉坐标/拖拽/焦点切换与动作级 expect，分批做干净后再 draft',
        '或用 lens_flow {action:"example"} 取模板手写 manifest',
      ],
      errors: list.map((r, i) => ({ path: `reasons[${i}]`, message: r, hint: '按上述改写建议调整' })),
    };
  },

  maxSeenVersion(ws, name) {
    let maxV = 0;
    try {
      const ledger = readLedger(this.home, workspaceKeyFor(ws), { fsImpl: this.fsImpl });
      const row = ledger.flows?.[name];
      if (row) {
        if (Number.isInteger(row.version) && row.version > maxV) maxV = row.version;
        for (const h of Array.isArray(row.history) ? row.history : []) {
          if (Number.isInteger(h?.version) && h.version > maxV) maxV = h.version;
        }
      }
    } catch {}
    try {
      const hdir = path.join(ws, '.lens', 'flows', '_history');
      const re = new RegExp(`^${escRe(name)}@v(\\d+)(?:-\\d+)?\\.json$`);
      for (const fn of fs.readdirSync(hdir)) {
        const m = re.exec(fn);
        if (m) {
          const v = Number(m[1]);
          if (v > maxV) maxV = v;
        }
      }
    } catch {}
    const flowPath = path.join(ws, '.lens', 'flows', `${name}.json`);
    const fm = fs.existsSync(flowPath) ? readManifestIfValid(flowPath) : null;
    if (fm && Number.isInteger(fm.version) && fm.version > maxV) maxV = fm.version;
    return maxV;
  },

  computeManifestDiff(oldM, newM) {
    const oldSteps = Array.isArray(oldM?.steps) ? oldM.steps.length : 0;
    const newSteps = Array.isArray(newM?.steps) ? newM.steps.length : 0;
    const oldParams = Object.keys(oldM?.params?.properties ?? {});
    const newParams = Object.keys(newM?.params?.properties ?? {});
    const paramsAdded = newParams.filter((p) => !oldParams.includes(p));
    const paramsRemoved = oldParams.filter((p) => !newParams.includes(p));
    const riskChanged = Boolean(oldM && oldM.risk !== newM.risk);
    const scenarioChanged = Boolean(oldM && JSON.stringify(oldM.scenario ?? {}) !== JSON.stringify(newM.scenario ?? {}));
    const stepsChanged = Math.abs(newSteps - oldSteps) || (oldM && JSON.stringify(oldM.steps) !== JSON.stringify(newM.steps) ? Math.min(oldSteps, newSteps) : 0);
    return {
      has_current: Boolean(oldM),
      old_steps: oldSteps,
      new_steps: newSteps,
      steps_added: Math.max(0, newSteps - oldSteps),
      steps_removed: Math.max(0, oldSteps - newSteps),
      steps_modified: oldM ? stepsChanged : 0,
      params_added: paramsAdded,
      params_removed: paramsRemoved,
      risk_changed: riskChanged,
      scenario_changed: scenarioChanged,
      summary: `步数 ${oldSteps}→${newSteps}（增 ${Math.max(0, newSteps - oldSteps)} / 删 ${Math.max(0, oldSteps - newSteps)}）；参数 +${paramsAdded.join(',') || '无'} / -${paramsRemoved.join(',') || '无'}；risk ${riskChanged ? `${oldM.risk}→${newM.risk}` : '不变'}；scenario ${scenarioChanged ? '已变' : '不变'}`,
    };
  },

  async handleTest(args, exec) {
    if (typeof args.name !== 'string' || !FLOW_NAME_RE.test(args.name)) {
      return mgmtError('bad_args', 'test 必须传合法流程名 name', '传 _drafts 或 flows 中存在的流程名', { path: 'name' });
    }
    if (args.args !== undefined && !isObj(args.args)) {
      return mgmtError('bad_args', 'test.args 必须是对象', '传对象形式的流程实参', { path: 'args' });
    }
    const ws = await this.resolveWorkspaceForExec(exec);
    if (!ws) return mgmtError('bad_args', '无法确定会话工作区', '在工作区会话中使用 test');
    // 纯只读：不调用 sync（避免同步迁移写账本），不注册、不写任何文件
    const got = this.readManifestTextCandidate(ws, args.name);
    if (!got.exists) {
      return mgmtError('not_found', `找不到流程 ${args.name} 的草稿或清单`, '先用 draft 生成草稿或检查 name');
    }
    const v = validateFlow(got.raw);
    if (!v.ok) return validationFailure(v);
    const manifest = v.normalized;
    const actualArgs = args.args !== undefined ? args.args : (manifest.example ?? {});
    const c = compileFlow(manifest, actualArgs);
    if (!c.ok) {
      return {
        ok: false,
        error: { code: 'bad_args', message: 'test 实参校验/全步替换预检未通过（未发送任何探针）', hint: '修正 args 使各步模板替换后长度与字符合规' },
        errors: c.errors ?? [],
        warnings: c.warnings ?? [],
      };
    }

    const session = this.sessionIdForExec(exec);
    const engineTimeoutMs = Number.isFinite(this.config.engineTimeoutMs) ? this.config.engineTimeoutMs : 30_000;
    const probeTimeoutMs = Math.max(engineTimeoutMs, 60_000);
    const bridge = this.bridge;
    const warnings = [...(v.warnings ?? []).map((w) => (typeof w === 'string' ? w : w.message))];

    const stepsPlan = manifest.steps.map((s, idx) => {
      const cs = c.plan.steps[idx];
      return {
        i: idx + 1,
        action: cs.action ?? null,
        kind: cs.kind,
        ...(cs.target ? { target: cs.target } : {}),
        ...(s.when ? { when: s.when } : {}),
        ...(s.expect ? { expect: s.expect, expect_ms: cs.expect_ms } : {}),
      };
    });
    const estMs = manifest.steps.reduce((acc, s) => acc + (s.do ? 800 : (s.expect_ms ?? DEFAULT_EXPECT_MS)) + (s.do && s.expect ? (s.expect_ms ?? DEFAULT_EXPECT_MS) : 0), 0);

    let foregroundMatch = false;
    let windowsMatch = false;
    let windowsCount = 0;
    const findHits = [];

    if (bridge && typeof bridge.request === 'function') {
      try {
        const wres = await bridge.request('probe', { kind: 'windows', session }, { timeoutMs: probeTimeoutMs });
        const wins = Array.isArray(wres?.windows) ? wres.windows : [];
        windowsCount = wins.length;
        windowsMatch = wins.some((w) => windowMatchesMatcher(w, manifest.scenario));
        const fg = wins.find((w) => w && w.foreground === true) ?? null;
        foregroundMatch = Boolean(fg && windowMatchesMatcher(fg, manifest.scenario));
      } catch (e) {
        warnings.push(`windows 只读探针未成功（信息性，不影响计划）：${String(e?.message ?? e).slice(0, 80)}`);
      }
      if (!foregroundMatch || !windowsMatch) {
        warnings.push(`当前窗口环境提示：windows_match=${windowsMatch}、foreground_match=${foregroundMatch}（dry-run 只报信息，不阻断、不发键鼠）`);
      }

      for (const st of c.plan.steps) {
        if (st.kind === 'act' && st.payload && typeof st.payload.find === 'string') {
          const payload = { kind: 'find', query: st.payload.find, use_last_shot: false, session };
          try {
            const fres = await bridge.request('probe', payload, { timeoutMs: probeTimeoutMs });
            const count = fres && typeof fres.count === 'number'
              ? fres.count
              : (Array.isArray(fres?.matches) ? fres.matches.length : 0);
            findHits.push({ i: st.i, query: st.payload.find, count: fres?.ok === false ? 0 : count });
          } catch (e) {
            findHits.push({ i: st.i, query: st.payload.find, count: 0, note: `探针异常：${String(e?.message ?? e).slice(0, 60)}` });
          }
        }
      }
    } else {
      warnings.push('引擎桥不可用，未发送只读探针（仅返回计划）');
    }

    return {
      ok: true,
      dry_run: true,
      plan: { steps: stepsPlan, risk: manifest.risk, est_ms: estMs },
      probes: {
        foreground_match: foregroundMatch,
        windows_match: windowsMatch,
        windows_count: windowsCount,
        find_hits: findHits,
      },
      warnings,
    };
  },
});


/* ------------------------------------------------------------------ */
/* install / retire / rollback / executeFlowTool 与内部辅助              */
/* ------------------------------------------------------------------ */

function newRunId() {
  return `r-${crypto.randomBytes(8).toString('hex')}`;
}

function listArchiveFilesSafe(historyDir) {
  try {
    return fs.readdirSync(historyDir, { withFileTypes: true })
      .filter((e) => (typeof e === 'string' ? true : e.isFile()))
      .map((e) => (typeof e === 'string' ? e : e.name))
      .filter((fn) => fn.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
}

function hasArchivedVersionSha(historyDir, name, version, sha256) {
  const re = new RegExp(`^${escRe(name)}@v\\d+(?:-\\d+)?\\.json$`);
  for (const fn of listArchiveFilesSafe(historyDir)) {
    if (!re.test(fn)) continue;
    const m = new RegExp(`^${escRe(name)}@v(\\d+)`).exec(fn);
    if (!m || Number(m[1]) !== version) continue;
    try {
      if (sha256Hex(fs.readFileSync(path.join(historyDir, fn))) === sha256) return true;
    } catch {}
  }
  return false;
}

function findTargetArchive(historyDir, name, version) {
  const re = new RegExp(`^${escRe(name)}@v${version}(?:-\\d+)?\\.json$`);
  const files = listArchiveFilesSafe(historyDir);
  const stdMatches = files.filter((fn) => re.test(fn));
  // 基名优先，再按后缀序
  stdMatches.sort((a, b) => {
    const aBase = a === `${name}@v${version}.json` ? 0 : 1;
    const bBase = b === `${name}@v${version}.json` ? 0 : 1;
    return aBase - bBase || a.localeCompare(b);
  });
  const candidates = [];
  for (const fn of stdMatches) {
    try { candidates.push({ fileName: fn, path: path.join(historyDir, fn), bytes: fs.readFileSync(path.join(historyDir, fn)), standardName: true }); } catch {}
  }
  // 兼容非标准命名的归档文件（用于 target 查找；inspectArchive 仍按标准命名判定是否需新建归档）
  for (const fn of files) {
    if (!fn.startsWith(`${name}@`) || stdMatches.includes(fn)) continue;
    try {
      const bytes = fs.readFileSync(path.join(historyDir, fn));
      const p = safeJsonParse(bytes.toString('utf8')).value;
      if (isObj(p) && p.version === version && p.name === name) {
        candidates.push({ fileName: fn, path: path.join(historyDir, fn), bytes, standardName: false });
      }
    } catch {}
  }
  return candidates;
}

function precheckManageWrite(manager, action, args) {
  if (args.name === undefined || typeof args.name !== 'string' || !args.name.trim()) {
    return mgmtError('bad_args', `${action} 必须传流程名 name`, '传合法流程名 name', { path: 'name' });
  }
  if (args.user_confirmed !== true) {
    return mgmtError('user_confirmation_required', `${action} 必须先取得用户同意并传 user_confirmed:true（之后仍须宿主 ask 批准）`, '先向用户说明操作内容并取得同意，再带 user_confirmed:true 调用');
  }
  if (!manager.hasHostAskCapability()) {
    return mgmtError('host_approval_unavailable', '宿主缺 tools/pre-execute 的 ask 能力/通道（approval 服务不可用）：本次管理操作未执行且零写入', '宿主不支持 ask 时不能用模型参数替代用户确认；请用户在宿主启用 ask 通道');
  }
  return null;
}

function cleanLegacyInflightFor(manager, wsKey, flowName) {
  try {
    const inf = readInflight(manager.home, wsKey);
    if (!inf || !inf.run_id) return;
    if (manager.activeRuns.has(inf.run_id)) return; // 本进程在跑的 run 绝不清
    if (typeof inf.flow === 'string' && inf.flow !== flowName) return;
    clearInflight(manager.home, wsKey, inf.run_id, { fsImpl: manager.fsImpl });
  } catch (e) {
    manager.logger.warn?.(`清理遗留 inflight 失败（不影响已批准结果）：${String(e?.message ?? e)}`);
  }
}

Object.assign(FlowManager.prototype, {
  effectiveRowStateForCheck(row, shaOnDisk, nowMs) {
    if (!row) return null;
    let st = row.state;
    if (st === 'active' || st === 'hidden' || st === 'stale') {
      st = applyClock({ ...row, state: st }, nowMs, this.config).state;
    }
    if (shaOnDisk && row.approved_sha256 && shaOnDisk !== row.approved_sha256 && !['locked', 'retired', 'needs_reapproval'].includes(st)) {
      st = 'needs_reapproval';
    }
    return st;
  },

  async handleInstall(args, exec = {}) {
    const pre = precheckManageWrite(this, 'install', args);
    if (pre) return pre;
    const name = args.name.trim();
    if (!FLOW_NAME_RE.test(name)) {
      return mgmtError('bad_args', `流程名 ${name} 不符合 ^[a-z][a-z0-9_]{0,23}$`, '改用小写字母开头 snake_case 名称', { path: 'name' });
    }
    if (args.confirm_mode !== undefined && !CONFIRM_MODES.includes(args.confirm_mode)) {
      return mgmtError('bad_args', 'confirm_mode 只能是 every / first_n / auto', '改 confirm_mode', { path: 'confirm_mode' });
    }

    const ws = await this.resolveWorkspaceForExec(exec);
    if (!ws) return mgmtError('bad_args', '无法确定会话工作区', '在工作区会话中使用 install');
    const wsKey = workspaceKeyFor(ws);
    const nowMs = this.nowMs();
    const flowsDir = path.join(ws, '.lens', 'flows');
    const draftPath = path.join(flowsDir, '_drafts', `${name}.json`);
    const flowPath = path.join(flowsDir, `${name}.json`);
    const historyDir = path.join(flowsDir, '_history');
    const draftExists = fs.existsSync(draftPath);
    const flowExists = fs.existsSync(flowPath);

    const ledger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl, now: nowMs });
    if (getLedgerMeta(ledger).corrupt) {
      return mgmtError('internal_error', '流程账本损坏且 .bak 不可用，fail-closed 拒绝 install', '请先修复账本文件');
    }
    const rows = { ...(ledger.flows ?? {}) };
    const row = rows[name] ?? null;

    let sourceKind = null;
    let bytes = null;
    let sha = null;
    let manifest = null;
    let inPlaceUnchanged = false;
    let targetVersion = null;
    let effectiveState = row ? this.effectiveRowStateForCheck(row, null, nowMs) : null;

    if (draftExists) {
      sourceKind = 'draft';
      try { bytes = fs.readFileSync(draftPath); } catch (e) {
        return mgmtError('internal_error', `读取草稿失败：${String(e?.message ?? e)}`, '检查草稿文件');
      }
      sha = sha256Hex(bytes);
      const v = validateFlow(bytes.toString('utf8'));
      if (!v.ok) return validationFailure(v);
      manifest = v.normalized;
      targetVersion = manifest.version;
    } else {
      if (flowExists) {
        try { sha = sha256Hex(fs.readFileSync(flowPath)); } catch {}
        effectiveState = row ? this.effectiveRowStateForCheck(row, sha, nowMs) : null;
      }
      const inPlaceStates = ['locked', 'hidden', 'stale', 'needs_reapproval', 'retired'];
      if (!flowExists || !row || !inPlaceStates.includes(effectiveState)) {
        const why = effectiveState === 'disabled_failed'
          ? 'disabled_failed 不能就地重新审批旧版（需新草稿 install 或 rollback）'
          : (!flowExists && row ? '清单缺失（manifest_missing），无文件可就地重审，须走草稿 install' : `当前状态 ${effectiveState ?? '无审批记录'} 不支持就地重新审批`);
        return mgmtError('no_draft', `install 源不可用：无 _drafts/${name}.json 草稿，且 flows/${name}.json 不可就地重审——${why}`, '先用 lens_flow draft / example 生成草稿再 install（或用 rollback 回滚历史版本）', { state: effectiveState ?? null });
      }
      sourceKind = 'in_place';
      bytes = fs.readFileSync(flowPath);
      sha = sha256Hex(bytes);
      const v = validateFlow(bytes.toString('utf8'));
      if (!v.ok) return validationFailure(v);
      manifest = v.normalized;
      if (manifest.name !== name) {
        return {
          ok: false,
          error: { code: 'bad_args', path: 'name', message: `文件名 ${name} 与清单 name（${manifest.name}）不一致`, hint: '修正文件名或清单 name' },
          errors: [{ path: 'name', message: '文件名与 name 不一致', hint: '改为一致' }],
        };
      }
      inPlaceUnchanged = sha === row.approved_sha256;
      if (inPlaceUnchanged) {
        targetVersion = row.version;
      } else {
        const maxV = maxHistoryVersionForFlow(historyDir, row, name);
        if (!Number.isInteger(manifest.version) || manifest.version <= maxV) {
          return mgmtError('version_not_incremented', `清单已修改但 version（${manifest.version}）未大于 max(账本 version=${row.version}, _history 最大版本=${maxV})=${maxV}`, `请先把清单 version 改为大于 ${maxV} 的整数后再 install（插件不改写文件）`, { max_version: maxV, ledger_version: row.version, file_version: manifest.version });
        }
        targetVersion = manifest.version;
      }
    }

    // 归档预检（纯读零写；仅当需新建且满 32 才 history_full）
    const needArchiveWrite = sourceKind === 'draft' || !inPlaceUnchanged;
    const archivePlan = needArchiveWrite ? inspectArchive(historyDir, name, targetVersion, bytes) : null;
    if (archivePlan && archivePlan.needCreate && archivePlan.full) {
      return mgmtError('history_full', `_history 已达 32 个归档文件上限，且本次需要新建归档（name=${name}, version=${targetVersion}）`, '请清理旧 _history 归档文件后再试（插件不会自动删历史）', { history_count: archivePlan.count });
    }

    // 活跃额度（账本 state=active，含 unstable active；其它状态不计）
    const maxActive = this.config.flowMaxActive ?? 8;
    const activeEntries = Object.entries(rows).filter(([, r]) => r && this.effectiveRowStateForCheck(r, null, nowMs) === 'active');
    const isAlreadyActive = effectiveRowStateForInstallCheck(row, sha, this, nowMs) === 'active' && flowExists && sha === row.approved_sha256;
    if (activeEntries.length >= maxActive && !isAlreadyActive) {
      const sorted = [...activeEntries].sort((a, b) => {
        const ta = a[1].last_used_at ?? a[1].installed_at ?? 0;
        const tb = b[1].last_used_at ?? b[1].installed_at ?? 0;
        return ta - tb;
      });
      const oldestName = sorted[0]?.[0] ?? '（最早流程）';
      return mgmtError('active_limit', `活跃流程已达上限 ${activeEntries.length}/${maxActive}：最久未使用流程为 ${oldestName}（last_used_at 最小），建议先 retire ${oldestName} 再 install`, `先调用 lens_flow {action:"retire", name:"${oldestName}", user_confirmed:true} 释放活跃额度后再 install`, { active_count: activeEntries.length, max_active: maxActive, suggest_retire: oldestName });
    }
    const curDescSum = activeEntries
      .filter(([n]) => n !== name)
      .reduce((sum, [n]) => {
        const m = readManifestIfValid(path.join(flowsDir, `${n}.json`));
        return sum + (m ? assembleFlowDescription(m).length : 0);
      }, 0);
    const newDescLen = assembleFlowDescription(manifest).length;
    if (curDescSum + newDescLen > DESC_QUOTA_MAX) {
      return mgmtError('active_limit', `活跃流程描述字数预算超限（${curDescSum + newDescLen}/${DESC_QUOTA_MAX}）`, '缩短 description 或先 retire 部分流程', { desc_chars: curDescSum + newDescLen });
    }
    if (!flowExists) {
      let count = 0;
      try {
        count = fs.readdirSync(flowsDir).filter((f) => f.endsWith('.json') && !f.startsWith('_') && !f.startsWith('.')).length;
      } catch {}
      if (count >= MAX_FLOW_FILES_HARD_CAP) {
        return mgmtError('quota_exceeded', `flows/*.json 已达 ${MAX_FLOW_FILES_HARD_CAP} 个硬顶（当前 ${count} 个）`, '请用户合并/退休旧流程后再 install');
      }
    }

    // 外发 takeover 保护检查（v1 无豁免）
    if (manifest.risk === 'external_effect' && this.config.takeover !== true) {
      return mgmtError('takeover_required', '外发流程 install 必须开启 config.takeover:true（真人键鼠接管检测）', '请用户在配置中开启 takeover:true 后重试（v1 无豁免）');
    }

    // 生效 confirm_mode / confirm_first_n（外发；非外发恒 null）
    const warnings = [];
    let effCm = null;
    let effN = null;
    if (manifest.risk === 'external_effect') {
      const callId = exec?.callId ?? null;
      let choice = exec?.__flowAskChoice ?? (callId ? this.approvedCallIds.get(callId)?.choice : null) ?? null;
      if (typeof choice === 'string') choice = { confirm_mode: choice };
      if (!isObj(choice)) choice = null;
      const selCm = choice && CONFIRM_MODES.includes(choice.confirm_mode) ? choice.confirm_mode : null;
      const suggestedCm = args.confirm_mode ?? manifest.confirm_mode ?? 'every';

      if (selCm === 'auto') {
        effCm = 'auto';
      } else if (selCm === 'first_n') {
        effCm = 'first_n';
        const rawN = Number(choice?.confirm_first_n ?? args.confirm_first_n ?? manifest.confirm_first_n ?? 1);
        effN = Number.isInteger(rawN) && rawN >= 1 && rawN <= 10 ? rawN : 1;
      } else {
        effCm = 'every';
        if (suggestedCm !== 'every') {
          warnings.push(`confirm_mode 建议为 ${suggestedCm}，但未在本次 install 的宿主 ask 中显式选择，已按 every 生效（每次执行仍需确认）`);
        }
      }
      effN = effCm === 'first_n' ? (effN ?? 1) : null;
    }

    // 提交写入（所有前置检查均已通过）
    try {
      if (sourceKind === 'draft') {
        const arch = archiveApproved(historyDir, name, targetVersion, bytes);
        if (!arch.ok) {
          const eobj = arch.error ?? { code: arch.code ?? 'internal_error', message: '归档失败', hint: '' };
          return { ok: false, error: eobj, code: eobj.code };
        }
        const wf = writeBytesAtomic(flowPath, bytes);
        if (!wf.ok) return mgmtError('internal_error', `写入 flows/${name}.json 失败：${wf.error}`, '检查 flows 目录权限');
        try { fs.rmSync(draftPath, { force: true }); } catch {}
      } else if (!inPlaceUnchanged) {
        const arch = archiveApproved(historyDir, name, targetVersion, bytes);
        if (!arch.ok) {
          const eobj = arch.error ?? { code: arch.code ?? 'internal_error', message: '归档失败', hint: '' };
          return { ok: false, error: eobj, code: eobj.code };
        }
        // 就地重审不移动/不重写 flows 文件（文件保持原字节与 mtime）
      }

      const baseRow = row ?? makeInitialRow({
        version: targetVersion, sha256: sha, now: nowMs, risk: manifest.risk,
        confirmMode: effCm, confirmFirstN: effN, installedAt: nowMs,
      });
      const historyEntry = needArchiveWrite
        ? { version: targetVersion, sha256: sourceKind === 'draft' || !inPlaceUnchanged ? sha256Hex(bytes) : row.approved_sha256, archived_at: nowMs, reason: sourceKind === 'draft' ? 'install' : 'reapprove' }
        : null;
      const nextRow = reduce(baseRow, {
        type: 'install',
        version: targetVersion,
        sha256: sourceKind === 'draft' ? sha : (inPlaceUnchanged ? row.approved_sha256 : sha),
        risk: manifest.risk,
        confirm_mode: effCm,
        confirm_first_n: effN,
        historyEntry,
        freshInstall: sourceKind === 'draft',
      }, nowMs, this.config);

      const approvedSha = nextRow.approved_sha256;
      const writeRes = writeLedgerAtomic(this.home, wsKey, { schema: 1, ws_key: wsKey, updated_at: nowMs, flows: { ...rows, [name]: nextRow } }, { now: nowMs, fsImpl: this.fsImpl, logger: this.logger });
      if (!writeRes.ok) {
        return mgmtError('internal_error', `账本原子写失败（旧账本保留）：${writeRes.error}`, '检查 <home>/flows 写权限后重试');
      }

      // 批准成功后删遗留 inflight（run_id ∉ activeRuns）
      cleanLegacyInflightFor(this, wsKey, name);

      appendAudit(this.home, wsKey, {
        ts: nowMs,
        run_id: newRunId(),
        session_id: this.sessionIdForExec(exec),
        flow: name,
        version: targetVersion,
        sha8: approvedSha.slice(0, 16),
        event: 'install',
        risk: manifest.risk,
        confirm_mode: manifest.risk === 'external_effect' ? effCm : null,
        outcome: sourceKind === 'draft' ? 'draft_install' : (inPlaceUnchanged ? 'in_place_unchanged' : 'reapprove_in_place'),
        params: { user_confirmed: { len: 4, sha8: sha256Hex16('true') } },
      }, { config: this.config, fsImpl: this.fsImpl, logger: this.logger });

      const agentObj = exec?.agent && typeof exec.agent === 'object' ? exec.agent : null;
      this.sync(agentObj, ws, { reason: 'install_done' });

      const afterLedger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl });
      const activeCountAfter = Object.values(afterLedger.flows ?? {}).filter((r) => r && r.state === 'active').length;
      return {
        ok: true,
        registered_as: `lens_flow_${name}`,
        version: targetVersion,
        risk: manifest.risk,
        confirm_mode: manifest.risk === 'external_effect' ? effCm : null,
        active_count: activeCountAfter,
        installed_from: sourceKind === 'draft' ? 'draft' : (inPlaceUnchanged ? 'in_place_unchanged' : 'in_place_reapprove'),
        warnings,
      };
    } catch (e) {
      this.logger.error?.(`install 提交异常：${String(e?.stack ?? e?.message ?? e)}`);
      return mgmtError('internal_error', `install 写入异常（已收敛）：${String(e?.message ?? e).slice(0, 120)}`, '用 lens_flow status 核对当前状态与账本');
    }
  },

  async handleRetire(args, exec = {}) {
    const pre = precheckManageWrite(this, 'retire', args);
    if (pre) return pre;
    const name = args.name.trim();
    if (!FLOW_NAME_RE.test(name)) return mgmtError('bad_args', `非法流程名 ${name}`, '检查流程名', { path: 'name' });
    const ws = await this.resolveWorkspaceForExec(exec);
    if (!ws) return mgmtError('bad_args', '无法确定会话工作区', '在工作区会话中操作');
    const wsKey = workspaceKeyFor(ws);
    const flowPath = path.join(ws, '.lens', 'flows', `${name}.json`);
    const flowExists = fs.existsSync(flowPath);
    const nowMs = this.nowMs();
    const ledger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl, now: nowMs });
    if (getLedgerMeta(ledger).corrupt) return mgmtError('internal_error', '流程账本损坏，fail-closed 拒绝 retire', '先修复账本文件');
    const rows = { ...(ledger.flows ?? {}) };
    let row = rows[name] ?? null;
    if (!row && !flowExists) {
      return mgmtError('not_found', `流程 ${name} 不存在（账本与 flows/ 清单均无）`, '先用 lens_flow {action:"status"} 核对流程名');
    }
    if (!row) {
      const sha = sha256Hex(fs.readFileSync(flowPath));
      const m = readManifestIfValid(flowPath);
      row = makeInitialRow({ version: m?.version ?? 1, sha256: sha, now: nowMs, risk: m?.risk ?? 'local_write', confirmMode: m?.risk === 'external_effect' ? (m.confirm_mode ?? 'every') : null, installedAt: nowMs });
    }
    const nextRow = reduce(row, { type: 'retire' }, nowMs, this.config);
    const w = writeLedgerAtomic(this.home, wsKey, { schema: 1, ws_key: wsKey, updated_at: nowMs, flows: { ...rows, [name]: nextRow } }, { now: nowMs, fsImpl: this.fsImpl, logger: this.logger });
    if (!w.ok) return mgmtError('internal_error', `账本写入失败：${w.error}`, '检查账本目录权限');

    cleanLegacyInflightFor(this, wsKey, name);
    appendAudit(this.home, wsKey, {
      ts: nowMs,
      run_id: newRunId(),
      session_id: this.sessionIdForExec(exec),
      flow: name,
      version: nextRow.version,
      sha8: nextRow.approved_sha256.slice(0, 16),
      event: 'retire',
      risk: row.confirm_mode != null ? 'external_effect' : 'local_write',
      confirm_mode: row.confirm_mode != null ? (row.confirm_mode ?? 'every') : null,
      outcome: 'retired',
    }, { config: this.config, fsImpl: this.fsImpl, logger: this.logger });

    this.unregisterFlowForWorkspace(ws, name);
    this.sync(exec?.agent && typeof exec.agent === 'object' ? exec.agent : null, ws, { reason: 'retire_done' });
    return { ok: true, state: 'retired', retired_at: nextRow.retired_at };
  },

  async handleRollback(args, exec = {}) {
    const pre = precheckManageWrite(this, 'rollback', args);
    if (pre) return pre;
    const name = args.name.trim();
    if (!FLOW_NAME_RE.test(name)) return mgmtError('bad_args', `非法流程名 ${name}`, '检查流程名', { path: 'name' });
    if (args.version !== undefined && !Number.isInteger(args.version)) {
      return mgmtError('bad_args', 'rollback.version 必须是整数', '传整数版本号', { path: 'version' });
    }
    const ws = await this.resolveWorkspaceForExec(exec);
    if (!ws) return mgmtError('bad_args', '无法确定会话工作区', '在工作区会话中操作');
    const wsKey = workspaceKeyFor(ws);
    const nowMs = this.nowMs();
    const ledger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl, now: nowMs });
    if (getLedgerMeta(ledger).corrupt) return mgmtError('internal_error', '流程账本损坏，fail-closed 拒绝 rollback', '先修复账本文件');
    const rows = { ...(ledger.flows ?? {}) };
    const row = rows[name] ?? null;
    const flowPath = path.join(ws, '.lens', 'flows', `${name}.json`);
    if (!row && !fs.existsSync(flowPath)) {
      return mgmtError('not_found', `流程 ${name} 不存在`, '先用 lens_flow status 核对流程名');
    }
    if (!row) {
      return mgmtError('target_invalid', '该流程无账本审批历史记录，无法确定回滚目标版本', '先查看 _history 或用 draft/install 重新审批');
    }
    if (!Number.isInteger(args.version)) {
      return mgmtError('target_invalid', 'rollback 缺少有效整数目标版本 version', '传 _history 中存在的版本号');
    }

    const targetVersion = args.version;
    const historyDir = path.join(ws, '.lens', 'flows', '_history');
    const candidates = findTargetArchive(historyDir, name, targetVersion);
    if (candidates.length === 0) {
      return mgmtError('target_invalid', `目标版本 v${targetVersion} 不存在于 _history，不可回滚`, '用 lens_flow status 或检查 _history 目录中的可用版本号');
    }

    // sha 核对：若账本 history 有该版本记录，候选字节 sha 必须匹配其中一条记录
    const histEntriesForVer = (Array.isArray(row.history) ? row.history : []).filter((h) => h?.version === targetVersion);
    let chosen = null;
    if (histEntriesForVer.length > 0) {
      chosen = candidates.find((c) => histEntriesForVer.some((h) => h.sha256 === sha256Hex(c.bytes))) ?? null;
      if (!chosen) {
        return mgmtError('target_invalid', `目标版本 v${targetVersion} 的归档字节 sha256 与账本 history 记录不符，拒绝回滚（零改动）`, '归档可能被篡改；请检查 _history 文件完整性');
      }
    } else {
      chosen = candidates[0];
    }

    const tv = validateFlow(chosen.bytes.toString('utf8'));
    if (!tv.ok) {
      return mgmtError('target_invalid', `目标版本 v${targetVersion} 过不了当前清单校验器（${tv.errors?.[0]?.message ?? '校验失败'}）`, '选择结构合法且过当前校验器的归档版本');
    }
    const targetManifest = tv.normalized;
    if (targetManifest.name !== name || targetManifest.version !== targetVersion) {
      return mgmtError('target_invalid', `目标归档的 name/version（${targetManifest.name}@${targetManifest.version}）与期望（${name}@${targetVersion}）不符`, '检查归档文件内容是否对应正确版本');
    }
    const targetSha = sha256Hex(chosen.bytes);

    // 归档预检（当前批准版未归档先归档 + 目标版归档；仅在需新建且满 32 时 history_full 零改动）
    const curSha = row.approved_sha256;
    const curVersion = row.version;
    let needArchiveCur = false;
    let curBytes = null;
    if (!hasArchivedVersionSha(historyDir, name, curVersion, curSha)) {
      try {
        const fb = fs.readFileSync(flowPath);
        if (sha256Hex(fb) === curSha) {
          curBytes = fb;
          needArchiveCur = true;
        }
      } catch {}
    }
    const plans = [];
    if (needArchiveCur) {
      const pCur = inspectArchive(historyDir, name, curVersion, curBytes);
      if (pCur.needCreate) plans.push(pCur);
    }
    const pTarget = inspectArchive(historyDir, name, targetVersion, chosen.bytes);
    if (pTarget.needCreate) plans.push(pTarget);
    for (const p of plans) {
      if (p.full) {
        return mgmtError('history_full', `_history 已达 32 个归档文件上限，且本次需要新建归档（${path.basename(p.targetPath)}）`, '请清理旧 _history 文件后再回滚（已有归档可复用时不报 history_full）');
      }
    }

    // 生效 confirm_mode（rollback 目标 first_n/auto 默认降 every，除非 ask 显式重选）
    const warnings = [];
    let effCm = null;
    let effN = null;
    const targetRisk = targetManifest.risk;
    if (targetRisk === 'external_effect') {
      const callId = exec?.callId ?? null;
      let choice = exec?.__flowAskChoice ?? (callId ? this.approvedCallIds.get(callId)?.choice : null) ?? null;
      if (typeof choice === 'string') choice = { confirm_mode: choice };
      const selCm = isObj(choice) && CONFIRM_MODES.includes(choice.confirm_mode) ? choice.confirm_mode : null;
      if (selCm === 'auto') {
        effCm = 'auto';
      } else if (selCm === 'first_n') {
        effCm = 'first_n';
        const rawN = Number(choice?.confirm_first_n ?? args.confirm_first_n ?? 1);
        effN = Number.isInteger(rawN) && rawN >= 1 && rawN <= 10 ? rawN : 1;
      } else {
        effCm = 'every';
        effN = null;
        if (targetManifest.confirm_mode === 'first_n' || targetManifest.confirm_mode === 'auto' || args.confirm_mode === 'first_n' || args.confirm_mode === 'auto') {
          warnings.push(`目标版本/参数建议 confirm_mode=${targetManifest.confirm_mode ?? args.confirm_mode}，回滚未在 ask 显式重选，已降为 every`);
        }
      }
    }

    const wasLocked = row.state === 'locked';
    const wantUnlock = args.unlock === true;

    try {
      if (curBytes) archiveApproved(historyDir, name, curVersion, curBytes);
      const archT = archiveApproved(historyDir, name, targetVersion, chosen.bytes);
      if (!archT.ok) return archT.error ? { ok: false, error: archT.error, code: archT.code } : mgmtError('internal_error', '归档目标版本失败', '检查 _history');

      const wf = writeBytesAtomic(flowPath, chosen.bytes);
      if (!wf.ok) return mgmtError('internal_error', `恢复 flows/${name}.json 失败：${wf.error}`, '检查 flows 目录权限');

      const historyEntry = { version: targetVersion, sha256: targetSha, archived_at: nowMs, reason: 'rollback' };
      const nextRow = reduce(row, {
        type: 'rollback',
        version: targetVersion,
        sha256: targetSha,
        risk: targetRisk,
        confirm_mode: effCm,
        confirm_first_n: effN,
        unlock: wantUnlock,
        historyEntry,
      }, nowMs, this.config);
      // 回滚不改 installed_at（保持最初安装锚点；version/approved_sha256/confirm_mode 已更新）
      if (row.installed_at) nextRow.installed_at = row.installed_at;

      const w = writeLedgerAtomic(this.home, wsKey, { schema: 1, ws_key: wsKey, updated_at: nowMs, flows: { ...rows, [name]: nextRow } }, { now: nowMs, fsImpl: this.fsImpl, logger: this.logger });
      if (!w.ok) return mgmtError('internal_error', `账本写入失败：${w.error}`, '检查账本目录权限');

      if (wantUnlock) cleanLegacyInflightFor(this, wsKey, name);

      appendAudit(this.home, wsKey, {
        ts: nowMs,
        run_id: newRunId(),
        session_id: this.sessionIdForExec(exec),
        flow: name,
        version: targetVersion,
        sha8: targetSha.slice(0, 16),
        event: 'rollback',
        risk: targetRisk,
        confirm_mode: effCm,
        outcome: nextRow.state === 'locked' ? 'rolled_back_still_locked' : (wantUnlock && wasLocked ? 'rollback_unlocked' : 'rolled_back'),
        ...(effCm ? { params: { confirm_mode: { len: effCm.length, sha8: sha256Hex16(effCm) } } } : {}),
      }, { config: this.config, fsImpl: this.fsImpl, logger: this.logger });

      this.sync(exec?.agent && typeof exec.agent === 'object' ? exec.agent : null, ws, { reason: 'rollback_done' });
      return {
        ok: true,
        version: targetVersion,
        state: nextRow.state,
        unlocked: Boolean(wantUnlock && nextRow.state !== 'locked'),
        confirm_mode: targetRisk === 'external_effect' ? effCm : null,
        registered_as: `lens_flow_${name}`,
        warnings,
      };
    } catch (e) {
      return mgmtError('internal_error', `rollback 写入异常：${String(e?.message ?? e).slice(0, 120)}`, '用 lens_flow status 核对状态');
    }
  },

  /** 流程工具（lens_flow_<name>）execute 实现：永不抛，直接返回 payload 对象。 */
  async executeFlowTool(name, callArgs, exec = {}, state = null) {
    const rejection = (code, message, hint) => ({ ok: false, flow: name, error: { code, message, hint } });
    try {
      const agent = exec?.agent ?? state?.agent ?? null;
      const ws = this.workspaceForAgent(agent) ?? state?.workspace ?? this.defaultWorkspace;
      if (!ws) return rejection('bad_args', '无法确定会话工作区，流程未执行', '在工作区会话中调用流程');
      const wsKey = workspaceKeyFor(ws);
      const flowPath = path.join(ws, '.lens', 'flows', `${name}.json`);
      const nowMs = this.nowMs();

      let bytes = null;
      let shaOnDisk = null;
      let manifest = null;
      try {
        bytes = fs.readFileSync(flowPath);
        shaOnDisk = sha256Hex(bytes);
        manifest = JSON.parse(bytes.toString('utf8').replace(/^﻿/, ''));
      } catch {
        // 文件不可读：交给 runFlow 的 R13/状态检查处理，这里先给可识别的占位以走 R13 分支
      }

      const ledger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl, now: nowMs });
      const row = ledger.flows?.[name] ?? null;

      if (!bytes || !manifest || typeof manifest !== 'object') {
        // 清单缺失：自动标 needs_reapproval(manifest_missing)（若非 locked/retired）并注销
        if (row && row.approved_sha256 && !['locked', 'retired', 'needs_reapproval'].includes(row.state)) {
          const next = reduce(row, { type: 'needs_reapproval' }, nowMs, this.config);
          writeLedgerAtomic(this.home, wsKey, { schema: 1, ws_key: wsKey, updated_at: nowMs, flows: { ...ledger.flows, [name]: next } }, { now: nowMs, fsImpl: this.fsImpl, logger: this.logger });
        }
        this.unregisterFlowForWorkspace(ws, name);
        return rejection('flow_hash_changed', '流程清单文件缺失或不可读，已注销并标 needs_reapproval', '用 lens_flow status 查看并走草稿 install 恢复');
      }

      const callId = exec?.callId ?? null;
      const askApproved = exec?.__flowAskApproved === true || Boolean(callId && this.approvedCallIds.has(callId));

      const runDeps = {
        bridge: this.bridge,
        config: this.config,
        hotkeys: this.hotkeys,
        settings: this.settings,
        logger: this.logger,
        now: () => this.nowMs(),
        home: this.home,
        fsImpl: this.fsImpl,
        ctx: this.ctx,
        attachments: this.getService('attachments'),
        activeRuns: this.activeRuns,
        hasHostAskCapability: () => this.hasHostAskCapability(),
        onFlowUnregistered: (fn) => this.unregisterFlowForWorkspace(ws, fn),
        applyOutcome: ({ payload, context }) => {
          const r = applyFlowOutcome({
            home: this.home,
            wsKey,
            manifest,
            payload,
            context: { ...context, manifestSha: shaOnDisk, ledgerRow: row },
            config: this.config,
            now: () => this.nowMs(),
            fsImpl: this.fsImpl,
            logger: this.logger,
          });
          if (r.row) {
            if (r.row.state !== 'active') this.unregisterFlowForWorkspace(ws, name);
          }
          if (r.autoDisabled) {
            const list = this.pendingAutoDisableByWs.get(ws) ?? [];
            list.push({
              name,
              code: payload.error?.code ?? r.row?.last_error?.code ?? 'unknown',
              i: payload.failed_step?.i ?? r.row?.last_error?.step ?? 0,
              action: payload.failed_step?.action ?? '动作',
              k: r.row?.version ?? manifest.version ?? 1,
              shown: false,
            });
            this.pendingAutoDisableByWs.set(ws, list.slice(-8));
          }
          return r;
        },
      };

      const res = await runFlow({
        flowName: name,
        wsKey,
        manifest,
        manifestSha: shaOnDisk,
        args: callArgs,
        agent,
        sessionId: this.sessionIdForExec(exec),
        signal: exec?.signal ?? null,
        workspace: ws,
        manifestPath: flowPath,
        ledgerRow: row,
        confirmMode: row?.confirm_mode ?? manifest.confirm_mode ?? (manifest.risk === 'external_effect' ? 'every' : null),
        confirmFirstN: row?.confirm_first_n ?? manifest.confirm_first_n ?? null,
        askApproved,
        deps: runDeps,
      });
      const payload = res?.payload ?? rejection('internal_error', '执行器未返回结果', FIXED_FLOW_HINT);
      if (manifest.risk === 'external_effect' && this.config.flowExternalRequireHostApproval === false && Array.isArray(payload.warnings)) {
        const warnText = '【警告】外发硬门已被手动关闭（flowExternalRequireHostApproval=false）：本次外发调用未经宿主 ask';
        if (!payload.warnings.includes(warnText)) payload.warnings.push(warnText);
      }
      return payload;
    } catch (e) {
      this.logger.error?.(`executeFlowTool 异常：${String(e?.stack ?? e?.message ?? e)}`);
      return rejection('internal_error', `流程调用异常（已收敛）：${String(e?.message ?? e).slice(0, 120)}`, FIXED_FLOW_HINT);
    }
  },
});

function effectiveRowStateForInstallCheck(row, shaOnDisk, manager, nowMs) {
  if (!row) return null;
  return manager.effectiveRowStateForCheck(row, shaOnDisk, nowMs);
}


/* ------------------------------------------------------------------ */
/* FlowManager.prototype 第四批方法：宿主钩子 / 信号 / 动态段 / dispose    */
/* ------------------------------------------------------------------ */

Object.assign(FlowManager.prototype, {
  installHooks() {
    if (!this.enabled || this.disposed || this.hooksInstalled) return;
    this.hooksInstalled = true;
    const ctx = this.ctx;
    if (ctx && typeof ctx.on === 'function') {
      try {
        const dPre = ctx.on('tools/pre-execute', (exec, next) => this.handlePreExecute(exec, next));
        if (typeof dPre === 'function') this.hookDisposers.push(dPre);
        this.hookRegistered = true;
      } catch (e) {
        this.logger.warn?.(`lens_flow tools/pre-execute 钩子注册失败（fail-closed 视为无 ask 通道）：${String(e?.message ?? e)}`);
        this.hookRegistered = false;
      }
      const sub = (event, fn) => {
        try {
          const d = ctx.on(event, fn);
          if (typeof d === 'function') this.hookDisposers.push(d);
        } catch (e) {
          this.logger.warn?.(`lens_flow ${event} 监听注册失败：${String(e?.message ?? e)}`);
        }
      };
      sub('session/event', (...args) => {
        try { this.handleSessionEvent(...args); } catch {}
      });
      sub('tools/result', (exec, result) => {
        try { this.handleToolsResult(exec, result); } catch {}
      });
      sub('agent/turn-stopping', (payload) => {
        try { this.settleTurn(payload); } catch {}
      });
    }
    try {
      this.removeActRecorder = registerActRecorder((rec) => {
        try { this.onActSuccess(rec); } catch {}
      });
    } catch {}
  },

  writeHostAudit(event, rec) {
    appendAudit(this.home, rec.wsKey, {
      ts: this.nowMs(),
      run_id: rec.runId,
      flow: rec.flow,
      event,
      risk: rec.risk,
      confirm_mode: rec.confirm_mode,
      action: rec.action,
    }, { config: this.config, maxBytes: this.config.flowAuditMaxBytes, fsImpl: this.fsImpl, logger: this.logger });
  },

  registerPendingAsk(rec) {
    this.pendingAsks.set(rec.token, rec);
    if (rec.callId !== null && rec.callId !== undefined) this.pendingByCallId.set(String(rec.callId), rec);
    while (this.pendingAsks.size > 256) {
      const oldestKey = this.pendingAsks.keys().next().value;
      const old = this.pendingAsks.get(oldestKey);
      this.removePendingAsk(old);
      if (oldestKey === undefined) break;
    }
  },

  removePendingAsk(rec) {
    if (!rec) return;
    this.pendingAsks.delete(rec.token);
    if (rec.callId !== null && rec.callId !== undefined) {
      const k = String(rec.callId);
      if (this.pendingByCallId.get(k) === rec) this.pendingByCallId.delete(k);
    }
    if (rec.approvalId && this.pendingByApprovalId.get(rec.approvalId) === rec) {
      this.pendingByApprovalId.delete(rec.approvalId);
    }
  },

  /** tools/pre-execute waterfall：匹配管理三动作与外发 flow（按需）→ 返回 {kind:'ask', reason}；其余一律 next()。 */
  async handlePreExecute(exec, next) {
    const passNext = () => (typeof next === 'function' ? next() : Promise.resolve({ kind: 'allow' }));
    try {
      if (!this.enabled || this.disposed) return passNext();
      const toolName = exec?.name ?? exec?.toolName;
      const args = isObj(exec?.arguments) ? exec.arguments : (isObj(exec?.args) ? exec.args : {});
      if (typeof toolName !== 'string') return passNext();

      if (toolName === FLOW_MGMT_TOOL_NAME) {
        const action = args.action;
        if (action !== 'install' && action !== 'rollback' && action !== 'retire') return passNext();
        if (!this.hasHostAskCapability()) return passNext();
        const ws = this.workspaceForAgent(exec?.agent ?? null) ?? this.sessionWorkspace(this.sessionIdForExec(exec)) ?? this.defaultWorkspace;
        if (!ws) return passNext();
        const wsKey = workspaceKeyFor(ws);
        const flowName = typeof args.name === 'string' ? args.name.trim() : '';
        const safeName = FLOW_NAME_RE.test(flowName) ? flowName : (flowName || 'unknown_flow').slice(0, 24);
        const manifest = this.readManifestForAsk(ws, flowName, action);
        const ledger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl });
        const row = FLOW_NAME_RE.test(flowName) ? (ledger.flows?.[flowName] ?? null) : null;
        const risk = manifest?.risk ?? (row?.confirm_mode != null ? 'external_effect' : (row?.risk && RISKS.includes(row.risk) ? row.risk : 'local_write'));
        const cm = risk === 'external_effect'
          ? (args.confirm_mode ?? row?.confirm_mode ?? manifest?.confirm_mode ?? 'every')
          : null;
        const reason = buildFlowAskReason({ action, flowName: safeName, args, manifest, row, confirmMode: cm });
        const runId = newRunId();
        const rec = {
          token: `${runId}-${crypto.randomBytes(3).toString('hex')}`,
          callId: exec?.callId ?? null,
          flow: safeName,
          risk: RISKS.includes(risk) ? risk : 'local_write',
          confirm_mode: risk === 'external_effect' ? cm : null,
          action,
          wsKey,
          home: this.home,
          runId,
          reason,
          approved: false,
          deniedWritten: false,
        };
        this.writeHostAudit('host_ask', rec);
        this.registerPendingAsk(rec);
        return { kind: 'ask', reason };
      }

      if (toolName.startsWith(FLOW_TOOL_PREFIX) && toolName.length > FLOW_TOOL_PREFIX.length) {
        const flowName = toolName.slice(FLOW_TOOL_PREFIX.length);
        if (!FLOW_NAME_RE.test(flowName)) return passNext();
        if (this.config.flowExternalRequireHostApproval === false) return passNext();
        const ws = this.workspaceForAgent(exec?.agent ?? null) ?? this.sessionWorkspace(this.sessionIdForExec(exec)) ?? this.defaultWorkspace;
        if (!ws) return passNext();
        const manifest = readManifestIfValid(path.join(ws, '.lens', 'flows', `${flowName}.json`));
        if (!manifest || manifest.risk !== 'external_effect') return passNext();
        const wsKey = workspaceKeyFor(ws);
        const ledger = readLedger(this.home, wsKey, { fsImpl: this.fsImpl });
        const row = ledger.flows?.[flowName] ?? null;
        const req = externalAskRequirement(row, manifest, this.config);
        if (!req.needs) return passNext();
        if (!this.hasHostAskCapability()) return passNext();
        const cm = req.mode ?? 'every';
        const reason = buildFlowAskReason({ action: 'run', flowName, args, manifest, row, confirmMode: cm });
        const runId = newRunId();
        const rec = {
          token: `${runId}-${crypto.randomBytes(3).toString('hex')}`,
          callId: exec?.callId ?? null,
          flow: flowName,
          risk: 'external_effect',
          confirm_mode: cm,
          action: 'run',
          wsKey,
          home: this.home,
          runId,
          reason,
          approved: false,
          deniedWritten: false,
        };
        this.writeHostAudit('host_ask', rec);
        this.registerPendingAsk(rec);
        return { kind: 'ask', reason };
      }

      return passNext();
    } catch (e) {
      this.logger.warn?.(`tools/pre-execute 流程门异常（放行给宿主默认门处理）：${String(e?.message ?? e)}`);
      try { return passNext(); } catch { return { kind: 'allow' }; }
    }
  },

  readManifestForAsk(ws, flowName, action) {
    if (!FLOW_NAME_RE.test(flowName)) return null;
    const base = path.join(ws, '.lens', 'flows');
    const flowPath = path.join(base, `${flowName}.json`);
    const draftPath = path.join(base, '_drafts', `${flowName}.json`);
    if (action === 'install' && fs.existsSync(draftPath)) {
      return readManifestIfValid(draftPath) ?? safeJsonParse(fs.readFileSync(draftPath, 'utf8')).value ?? null;
    }
    if (fs.existsSync(flowPath)) return readManifestIfValid(flowPath);
    if (fs.existsSync(draftPath)) return readManifestIfValid(draftPath);
    return null;
  },

  /** session/event：关联 approval/asked 与 approval/decided，记录 allowed-once 或写 host_approval_denied。 */
  handleSessionEvent(...evArgs) {
    if (!this.enabled || this.disposed) return;
    const ev = evArgs.find((a) => isObj(a) && typeof a.type === 'string' && isObj(a.data));
    if (!ev) return;
    const d = ev.data;
    if (ev.type === 'approval/asked') {
      let rec = (d.callId !== undefined && d.callId !== null) ? this.pendingByCallId.get(String(d.callId)) : null;
      if (!rec && typeof d.reason === 'string') {
        for (const candidate of this.pendingAsks.values()) {
          if (!candidate.approvalId && candidate.reason === d.reason) { rec = candidate; break; }
        }
      }
      if (rec && d.id !== undefined && d.id !== null) {
        rec.approvalId = d.id;
        this.pendingByApprovalId.set(d.id, rec);
      }
      return;
    }
    if (ev.type === 'approval/decided') {
      let rec = d.id !== undefined && d.id !== null ? this.pendingByApprovalId.get(d.id) : null;
      if (!rec && d.callId !== undefined && d.callId !== null) rec = this.pendingByCallId.get(String(d.callId)) ?? null;
      if (!rec) return;
      const outcome = d.outcome;
      if (outcome === 'allowed-once') {
        rec.approved = true;
        if (rec.callId !== null && rec.callId !== undefined) {
          this.approvedCallIds.set(String(rec.callId), { at: this.nowMs(), flowName: rec.flow, action: rec.action, choice: null });
          while (this.approvedCallIds.size > 500) {
            const k = this.approvedCallIds.keys().next().value;
            this.approvedCallIds.delete(k);
          }
        }
      } else if (!rec.deniedWritten) {
        rec.deniedWritten = true;
        this.writeHostAudit('host_approval_denied', rec);
      }
      this.removePendingAsk(rec);
    }
  },

  /** tools/result 兜底记录（主路径走 tools.js registerActRecorder，按 callId 去重）。 */
  handleToolsResult(exec, result) {
    if (!this.enabled || this.disposed) return;
    const name = exec?.name ?? exec?.toolName;
    const callId = exec?.callId ?? null;
    if (callId !== null && callId !== undefined && this.pendingByCallId.has(String(callId))) {
      const rec = this.pendingByCallId.get(String(callId));
      if (rec && !rec.approved && !rec.deniedWritten && result?.isError === true && rec.approvalId === undefined) {
        // 宿主未发 decided 但已返回拒绝结果时，补记 denied（超时/无 decided 且无结果时不进这里）
        rec.deniedWritten = true;
        this.writeHostAudit('host_approval_denied', rec);
        this.removePendingAsk(rec);
      } else {
        this.removePendingAsk(rec);
      }
    }
    if (name !== 'lens_act') return;
    if (callId !== null && callId !== undefined && this.seenCallIds.has(String(callId))) return;
    const value = result?.value;
    if (!isObj(value) || !Array.isArray(value.results) || value.results.length === 0) return;
    if (result?.isError === true) return;
    const actions = Array.isArray(value.actions) ? value.actions : null;
    if (!actions || actions.length === 0) return;
    const sessionId = this.sessionIdForExec(exec);
    this.onActSuccess({
      sessionId,
      agent: exec?.agent ?? null,
      ts: this.nowMs(),
      actions,
      results: value.results,
      ok: value.ok !== false,
      paused: Boolean(value.paused),
      took_over: Boolean(value.took_over),
      hasExpect: false,
      refused: value.results.some((r) => r?.refused === true || r?.error?.code === 'guard_blocked'),
      callId,
      workspace: this.workspaceForAgent(exec?.agent ?? null) ?? this.sessionWorkspace(sessionId),
      toolName: 'lens_act',
    });
  },

  /** 成功批次骨架信号累计（F01–F04、F07）。仅 lens_act 调用；lens_flow_* 永不进这里。 */
  onActSuccess(rawRecord) {
    if (!this.enabled || this.disposed || this.config.flowSignals === false) return;
    if (!isObj(rawRecord)) return;
    if (rawRecord.toolName && rawRecord.toolName !== 'lens_act') return;
    const sessionId = rawRecord.sessionId !== undefined && rawRecord.sessionId !== null
      ? String(rawRecord.sessionId)
      : (rawRecord.agent?.session?.id ? String(rawRecord.agent.session.id) : 'default');
    const nowMs = this.nowMs();
    const actions = Array.isArray(rawRecord.actions) ? rawRecord.actions : [];
    const results = Array.isArray(rawRecord.results) ? rawRecord.results : [];
    const record = {
      sessionId,
      ts: nowMs,
      actions: jsonCloneSafe(actions),
      results: jsonCloneSafe(results),
      ok: rawRecord.ok !== false,
      paused: rawRecord.paused === true,
      took_over: rawRecord.took_over === true,
      hasExpect: rawRecord.hasExpect === true,
      refused: rawRecord.refused === true || results.some((r) => r?.refused === true || r?.error?.code === 'guard_blocked'),
    };
    // 最近批次（含失败/skipped/expect，供 draft 给出具体 draft_unsupported 原因）
    this.lastBatchBySession.set(sessionId, { record, ts: nowMs });

    const cleanOk = record.ok && !record.paused && !record.took_over && !record.refused && !record.hasExpect
      && results.length > 0 && results.every((r) => r && r.ok === true && r.skipped !== true && r.refused !== true);
    if (cleanOk) {
      const entry = { ...record, actions: record.actions.map((a) => ({ ...a })) };
      this.lastSuccessfulActBySession.set(sessionId, entry);
      if (this.lastSuccessfulAct && this.lastSuccessfulAct !== this.lastSuccessfulActBySession) {
        try { this.lastSuccessfulAct.set(sessionId, entry); } catch {}
      }
    } else {
      this.lastSuccessfulActBySession.delete(sessionId);
    }

    // 信号指纹计数：严格多动作全 ok、无 expect、非 paused/refused
    const isSignalBatch = actions.length >= 2 && results.length >= 2 && isCleanSignalBatch(record, actions, results);
    if (!isSignalBatch) return;

    const callId = rawRecord.callId !== undefined && rawRecord.callId !== null ? String(rawRecord.callId) : null;
    if (callId !== null && this.seenCallIds.has(callId)) return;
    if (callId !== null) {
      this.seenCallIds.add(callId);
      this.seenCallQueue.push(callId);
      while (this.seenCallQueue.length > 1000) {
        const old = this.seenCallQueue.shift();
        this.seenCallIds.delete(old);
      }
    }

    const ws = (typeof rawRecord.workspace === 'string' && rawRecord.workspace.trim())
      ? path.resolve(rawRecord.workspace)
      : (this.workspaceForAgent(rawRecord.agent) ?? this.sessionWorkspace(sessionId) ?? this.defaultWorkspace);
    const sk = skeletonForActions(actions);
    if (!sk.actions.length || !sk.fullSkeleton) return;
    this.fpMetaByFp.set(sk.fp, { skeleton: sk.skeleton, actions: sk.actions });

    // 卡死熔断：显式无进展标记连续 ≥4 次锁存；成功后清零非锁存连败
    const noProgress = rawRecord.noProgress === true || rawRecord.no_progress === true || rawRecord.meta?.noProgress === true;
    const prevStuck = this.stuckByFp.get(sk.fp) ?? { streak: 0, stuck: false };
    if (prevStuck.stuck) {
      // 一旦熔断锁存，不解除（该骨架永不提示固化）
    } else if (noProgress) {
      const streak = (prevStuck.streak ?? 0) + 1;
      this.stuckByFp.set(sk.fp, { streak, stuck: streak >= 4 });
    } else {
      this.stuckByFp.set(sk.fp, { streak: 0, stuck: false });
    }

    const list = (this.signalEventsByFp.get(sk.fp) ?? []).filter((e) => nowMs - e.t >= 0 && nowMs - e.t <= SIGNAL_WINDOW_MS);
    list.push({ t: nowMs, sessionKey: sessionId, noProgress });
    this.signalEventsByFp.set(sk.fp, list);

    if (!ws) return;
    try {
      const sigObj = readSignals(ws, { now: nowMs });
      let item = sigObj.signals.find((s) => s.fp === sk.fp) ?? null;
      if (!item) {
        item = {
          fp: sk.fp,
          skeleton: sk.skeleton,
          actions: sk.actions,
          count: 0,
          sessions: 0,
          first_at: nowMs,
          last_at: nowMs,
          ignored_count: 0,
        };
        sigObj.signals.push(item);
      }
      item.skeleton = sk.skeleton;
      item.actions = sk.actions;
      item.count = (item.count ?? 0) + 1;
      item.last_at = nowMs;
      if (!item.first_at) item.first_at = nowMs;
      const sessSet = new Set(list.map((e) => e.sessionKey));
      item.sessions = Math.max(sessSet.size, item.sessions ?? 0);
      writeSignalsAtomic(ws, sigObj, { now: nowMs, fsImpl: this.fsImpl, logger: this.logger });
    } catch (e) {
      this.logger.warn?.(`信号累计异常（不影响主路径）：${String(e?.message ?? e)}`);
    }
  },

  getCandidatesForWorkspace(workspace, nowMs = this.nowMs()) {
    if (this.config.flowSignals === false) return [];
    const ws = workspace ? path.resolve(String(workspace)) : this.defaultWorkspace;
    const sigObj = ws ? readSignals(ws, { now: nowMs }) : { signals: [] };
    const itemByFp = new Map(sigObj.signals.map((s) => [s.fp, s]));
    // 内存与磁盘合并 fp 集合（内存滑窗用于精确会话分布与 14 天窗口）
    const allFps = new Set([...this.signalEventsByFp.keys(), ...itemByFp.keys()]);
    const out = [];
    for (const fp of allFps) {
      if (!this.stuckByFp.get(fp)?.stuck) {
        // not stuck
      } else {
        continue;
      }
      const rawEvents = (this.signalEventsByFp.get(fp) ?? []).filter((e) => nowMs - e.t >= 0 && nowMs - e.t <= SIGNAL_WINDOW_MS);
      const item = itemByFp.get(fp) ?? null;
      const meta = this.fpMetaByFp.get(fp) ?? (item ? { skeleton: item.skeleton, actions: item.actions } : null);
      if (!meta || !Array.isArray(meta.actions) || meta.actions.length === 0) continue;

      const sessionCounts = new Map();
      for (const e of rawEvents) sessionCounts.set(e.sessionKey, (sessionCounts.get(e.sessionKey) ?? 0) + 1);
      const sessionsWith2Plus = [...sessionCounts.values()].filter((n) => n >= 2).length;
      const maxSingleSession = sessionCounts.size ? Math.max(...sessionCounts.values()) : 0;
      const windowCount = rawEvents.length;

      const distinctActions = new Set(meta.actions).size;
      const condCrossSession = sessionsWith2Plus >= 2;
      const condSingleSession = maxSingleSession >= 5;
      const condLongSeq = meta.actions.length >= 3 && distinctActions >= 2 && windowCount >= 3;

      // 持久化条目在磁盘被 prune（>14d）时不再单独作为候选（保证 F04 ⑤ 窗口外不触发）
      if (!(condCrossSession || condSingleSession || condLongSeq)) continue;

      const mutedFromDisk = item?.muted_until ?? 0;
      const mutedFromMem = this.muteUntilByFp.get(fp) ?? 0;
      const mutedUntil = Math.max(mutedFromDisk, mutedFromMem);
      if (nowMs < mutedUntil) continue;

      const savedRounds = Math.max(1, meta.actions.length - 1);
      out.push({
        fp,
        skeleton: meta.skeleton,
        actions: meta.actions,
        count: windowCount > 0 ? windowCount : (item?.count ?? 0),
        total_count: item?.count ?? windowCount,
        sessions: sessionCounts.size,
        ignored_count: item?.ignored_count ?? 0,
        notified_at: Math.max(item?.notified_at ?? 0, this.notifiedAtByFp.get(fp) ?? 0) || null,
        cost_estimate: `起草约 2–3 次调用 · 8–15 s · 300–550 token，以后每次省约 ${savedRounds} 轮`,
        cost: { draft_calls: '2–3', seconds: '8–15', tokens: '300–550', saved_rounds: savedRounds },
      });
    }
    out.sort((a, b) => (b.count - a.count) || a.fp.localeCompare(b.fp));
    return out;
  },

  updateSignalItem(ws, fp, mutator) {
    const nowMs = this.nowMs();
    try {
      const sigObj = readSignals(ws, { now: nowMs });
      let item = sigObj.signals.find((s) => s.fp === fp) ?? null;
      if (!item) {
        const meta = this.fpMetaByFp.get(fp);
        if (!meta) return { ok: false, error: 'no_meta' };
        item = {
          fp,
          skeleton: meta.skeleton,
          actions: meta.actions,
          count: 1,
          sessions: 1,
          first_at: nowMs,
          last_at: nowMs,
          ignored_count: 0,
        };
        sigObj.signals.push(item);
      }
      mutator(item);
      return writeSignalsAtomic(ws, sigObj, { now: nowMs, fsImpl: this.fsImpl, logger: this.logger });
    } catch (e) {
      this.logger.warn?.(`更新信号文件失败（忽略）：${String(e?.message ?? e)}`);
      return { ok: false, error: String(e?.message ?? e) };
    }
  },

  /** 显式拒绝/静音某候选：静音 30 天（不计 ignored_count），不改话术重问。 */
  rejectCandidate(workspaceOrWs, fp) {
    if (!this.enabled || this.disposed) return { ok: false };
    let ws = null;
    if (typeof workspaceOrWs === 'string') ws = path.resolve(workspaceOrWs);
    else if (workspaceOrWs && typeof workspaceOrWs === 'object') ws = workspaceOrWs.workspace ?? this.defaultWorkspace;
    ws = ws ?? this.defaultWorkspace ?? this.sessionWorkspace('default');
    if (!ws) return { ok: false };
    const nowMs = this.nowMs();
    const until = nowMs + MUTE_DURATION_MS;
    this.muteUntilByFp.set(fp, until);
    if (this.unresolvedNotice?.fp === fp) this.unresolvedNotice = null;
    const r = this.updateSignalItem(ws, fp, (item) => {
      item.muted_until = until;
    });
    return { ok: r.ok !== false, muted_until: until };
  },

  /** agent/turn-stopping 结算：开启新一轮；上次提示未采纳则 ignored_count+1，满 2 次静音 30 天。 */
  settleTurn(payload = null) {
    if (!this.enabled || this.disposed) return;
    this.roundSeq += 1;
    const notice = this.unresolvedNotice;
    if (notice && !notice.adopted && !notice.ignoredSettled) {
      notice.ignoredSettled = true;
      const nowMs = this.nowMs();
      const itemNow = this.readSignalItem(notice.ws, notice.fp);
      const curIgnored = itemNow?.ignored_count ?? 0;
      const nextIgnored = curIgnored + 1;
      if (nextIgnored >= 2) {
        const until = nowMs + MUTE_DURATION_MS;
        this.muteUntilByFp.set(notice.fp, until);
        this.updateSignalItem(notice.ws, notice.fp, (item) => {
          item.ignored_count = nextIgnored;
          item.muted_until = until;
          if (!item.notified_at) item.notified_at = notice.notifiedAt;
        });
      } else {
        this.updateSignalItem(notice.ws, notice.fp, (item) => {
          item.ignored_count = nextIgnored;
          if (!item.notified_at) item.notified_at = notice.notifiedAt;
        });
      }
      this.unresolvedNotice = null;
    }
  },

  readSignalItem(ws, fp) {
    if (!ws) return null;
    try {
      const sigObj = readSignals(ws, { now: this.nowMs() });
      return sigObj.signals.find((s) => s.fp === fp) ?? null;
    } catch {
      return null;
    }
  },

  dynamicSectionText(context = {}) {
    try {
      if (!this.enabled || this.disposed || this.config.flowSignals === false) return '';
      const nowMs = this.nowMs();
      const agent = context?.agent ?? null;
      const sessionId = String(
        context?.sessionId ?? context?.session?.id ?? agent?.session?.id ?? 'default',
      );
      let ws = null;
      if (typeof context?.workspace === 'string' && context.workspace.trim()) ws = path.resolve(context.workspace);
      else ws = this.workspaceForAgent(agent) ?? this.defaultWorkspace;
      if (!ws) {
        const firstState = [...this.liveStates][0];
        ws = firstState?.workspace ?? null;
      }

      // 0) 卡死熔断行（最高优先级：只提示「停手换方法」，绝不提固化/draft/install）
      for (const [fp, st] of this.stuckByFp.entries()) {
        if (st?.stuck && !this.stuckNoticeShownFor.has(fp)) {
          // 若给了工作区上下文，优先仅提示本工作区出现过的骨架；未限定工作区时也允许
          this.stuckNoticeShownFor.add(fp);
          return '连续多步无进展：请停手换方法（不要重复同一动作），先看清现场或改用其它操作路径。';
        }
      }

      if (!ws) return '';

      // 1) 刚自动停用事件（优先于候选；不受 7 天候选冷却限制，但受 flowSignals 开关限制）
      const adList = this.pendingAutoDisableByWs.get(ws) ?? [];
      const adItem = adList.find((it) => !it.shown);
      if (adItem) {
        adItem.shown = true;
        const stepInfo = `@ step ${adItem.i} ${String(adItem.action ?? '动作').slice(0, 16)}`;
        const line = `流程 ${adItem.name} 已自动停用（${adItem.code} ${stepInfo}）：已回退手动；看 lens_flow status 或按修复闭环重起草 v${(adItem.k ?? 1) + 1}。`;
        return Array.from(line).length <= 120 ? line : line.slice(0, 118) + '。';
      }

      // 2) 候选提示（限额：每轮 ≤1、每会话每日 ≤1、每工作区每日 ≤1；7 天同候选冷却）
      const dayKey = Math.floor(nowMs / DAY_MS);
      const roundKey = `${sessionId}|${dayKey}|${this.roundSeq}`;
      if (this.roundNotifiedKey === roundKey) return '';
      if (this.sessionDayNotified.has(`${sessionId}|${dayKey}`)) return '';
      if (this.wsDayNotified.has(`${ws}|${dayKey}`)) return '';

      const candidates = this.getCandidatesForWorkspace(ws, nowMs);
      const chosen = candidates.find((c) => {
        const notifiedAt = c.notified_at ?? this.notifiedAtByFp.get(c.fp) ?? 0;
        if (notifiedAt && nowMs - notifiedAt < CANDIDATE_COOLDOWN_MS) return false;
        return true;
      });
      if (!chosen) return '';

      this.notifiedAtByFp.set(chosen.fp, nowMs);
      this.updateSignalItem(ws, chosen.fp, (item) => {
        item.notified_at = nowMs;
      });

      this.roundNotifiedKey = roundKey;
      this.sessionDayNotified.add(`${sessionId}|${dayKey}`);
      this.wsDayNotified.add(`${ws}|${dayKey}`);
      this.unresolvedNotice = { fp: chosen.fp, ws, notifiedAt: nowMs, adopted: false, ignoredSettled: false };

      const seqLabel = shortSeqLabel(chosen.actions);
      const savedRounds = Math.max(1, chosen.actions.length - 1);
      let line = `流程候选：近 14 天见 ${seqLabel} ×${chosen.count}（${chosen.sessions} 会话）；起草约 2–3 次调用 · 8–15 s · 300–550 token，以后每次省约 ${savedRounds} 轮；要做吗？先问用户再用 lens_flow draft。`;
      if (Array.from(line).length > 120) {
        line = `流程候选：近 14 天见同类多步操作 ×${chosen.count}（${chosen.sessions} 会话）；起草约 2–3 次调用 · 8–15 s · 300–550 token，以后每次省约 ${savedRounds} 轮；要做吗？先问用户再用 lens_flow draft。`;
      }
      if (Array.from(line).length > 120) {
        line = Array.from(line).slice(0, 119).join('') + '。';
      }
      return line;
    } catch (e) {
      this.logger.warn?.(`流程动态段生成异常（返回空串）：${String(e?.message ?? e)}`);
      return '';
    }
  },

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const st of [...this.liveStates]) {
      if (st?.timer) { clearTimeout(st.timer); st.timer = null; }
      if (st?.watchTimer) { clearTimeout(st.watchTimer); st.watchTimer = null; }
      this.clearRegistrations(st);
      this.unwatchState(st);
    }
    this.liveStates.clear();
    this.pathWatchers.clear();
    for (const timer of this.syncChainTimers.values()) {
      try { clearTimeout(timer); } catch {}
    }
    this.syncChainTimers.clear();
    try { this.mgmtDispose?.(); } catch {}
    try { this.sectionDispose?.(); } catch {}
    for (const fn of [...this.disposers]) {
      try { fn?.(); } catch {}
    }
    for (const fn of [...this.hookDisposers]) {
      try { fn?.(); } catch {}
    }
    this.hookDisposers = [];
    try { this.removeActRecorder?.(); } catch {}
    this.removeActRecorder = null;
    this.hookRegistered = false;
  },
});

function jsonCloneSafe(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch { return null; }
}

function shortSeqLabel(actions) {
  const map = { click: '点击', double_click: '双击', right_click: '右键', type: '输入', key: '按键', scroll: '滚动' };
  const labels = (Array.isArray(actions) ? actions : []).map((a) => map[a] ?? String(a).slice(0, 6));
  const joined = labels.join('→');
  return Array.from(joined).length <= 14 ? joined : `${labels[0] ?? '多步'}等${labels.length}步`;
}

function renderMgmtText(value) {
  if (!value || typeof value !== 'object') return textBlockSafe(String(value));
  if (value.ok === false && value.error) {
    const lines = [`ok: false · error.code: ${value.error.code}`, value.error.message ?? '', value.error.hint ? `hint: ${value.error.hint}` : ''].filter(Boolean);
    return textBlockSafe(lines.join('\n'));
  }
  return textBlockSafe(JSON.stringify(value, null, 2));
}

function textBlockSafe(text) {
  return [{ type: 'text', text: String(text ?? '') }];
}

/** 插件流程框架入口：注册 lens_flow 管理工具、动态段（order 123）与宿主钩子；flowsEnabled:false 时完全空载。 */
export function installFlows(ctx, deps = {}) {
  const rawConfig = deps.config ?? {};
  const config = { ...rawConfig };
  const home = deps.home ?? rawConfig.home ?? resolveHome(rawConfig);
  const manager = new FlowManager({
    ctx,
    config,
    logger: deps.logger ?? {},
    bridge: deps.bridge ?? null,
    hotkeys: deps.hotkeys ?? null,
    settings: deps.settings ?? null,
    home,
    fsImpl: deps.fsImpl,
    now: deps.now,
    workspace: deps.workspace,
  });

  if (manager.enabled) {
    if (ctx?.tools && typeof ctx.tools.register === 'function') {
      try {
        const dispose = ctx.tools.register({
          name: FLOW_MGMT_TOOL_NAME,
          description: FLOW_TOOL_DESCRIPTION,
          parameters: LENS_FLOW_PARAMETERS,
          timeoutMs: 60_000,
          output: { schema: {}, render: (_args, value) => renderMgmtText(value) },
          execute: async (args, exec) => manager.executeManagement(args, exec),
        });
        manager.mgmtDispose = typeof dispose === 'function' ? dispose : null;
      } catch (e) {
        manager.logger.error?.(`注册 ${FLOW_MGMT_TOOL_NAME} 失败：${String(e?.message ?? e)}`);
      }
    }
    if (config.systemPrompt !== false && ctx?.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      try {
        const dispose = ctx.systemPrompt.section({
          name: FLOW_SECTION_NAME,
          order: FLOW_SECTION_ORDER,
          interpolate: false,
          text: (context) => manager.dynamicSectionText(context),
        });
        manager.sectionDispose = typeof dispose === 'function' ? dispose : null;
      } catch (e) {
        manager.logger.warn?.(`注册 ${FLOW_SECTION_NAME} 段失败：${String(e?.message ?? e)}`);
      }
    }
    manager.installHooks();
  }

  managerByCtx.set(ctx, manager);
  const handle = {
    manager,
    scheduleSync: (agent, ws, reason = 'auto') => manager.scheduleSync(agent, ws, reason),
    syncNow: (agent, ws) => manager.syncNow(agent, ws),
    status: (agent, ws) => manager.status(agent, ws),
    dispose: () => manager.dispose(),
  };
  if (ctx && typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => manager.dispose(), 'dsh-lens:flows');
    } catch {}
  }
  return handle;
}
