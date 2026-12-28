// dsh-lens · 放权 2.0 流程工具通用框架 · 执行器（lib/flowExec.js）
//
// 依据：定稿 §4.2–§4.7、§5.4、§7.1 与附录 A §A2、§A4.5、§A5.3、§A5.6、§A6。
// 约定：
//   - 永不向调用方抛异常；入口/执行前拒绝为最小形状 {ok:false, flow, error:{code,message,hint,detail?}}；
//     运行时结果为 success / failure 形状（严格符合 flow_result.schema.json；0.4.0 只接受 lossless JSON，
//     因此回帧附件 attachment 与 fallback_hint 作为可选、可枚举的普通 JSON 字段随结果返回，schema 同步放行这两项；
//     0.4.0 宿主会把 execute 返回值快照/冻结后再交给 output.render，non-enumerable 属性会被判非法并丢弃）。
//   - bridge.request 第三参为 { timeoutMs } 对象（与 lib/bridge.js:199-211 一致）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  FLOW_NAME_RE,
  FIXED_FLOW_HINT,
  PRE_INJECTION_REJECT_CODES,
  SOFT_FAIL_ENGINE_CODES,
  substituteWhitelistString,
  substituteWhenForStep,
  buildFlowWaitPayload,
  canonicalCombo,
  windowMatchesMatcher,
  preflightFlowArgs,
  sha256Hex,
  sha256Hex16,
} from './flowSchema.js';
import {
  readLedger,
  writeLedgerAtomic,
  writeInflightAtomic,
  clearInflight,
  appendAudit,
  reduce,
  eventForRunResult,
  getLedgerMeta,
  getReduceInfo,
} from './flowLedger.js';
import { defaultTypePace } from './settings.js';
import { persistEngineImage, ACT_EXPECT_MAX_MS } from './tools.js';
import { textBlock, imageBlock } from './render.js';

export const LOCK_WAIT_MS = 20_000;
export const DEDUPE_WINDOW_MS = 3_000;
export const MIN_STEP_REMAINING_MS = 3_000;
export const DEFAULT_EXPECT_MS = 3_000;

export const FLOW_BUDGET_LIMITS = Object.freeze({
  probe: 36,
  see: 12,
  wait: 12,
  act: 12,
  total: 72,
});

const PARAM_HINT = '按 error.detail.errors 的 path 修正参数（检查必填、类型、enum、长度上限，且不得含换行/制表符）后重新调用';
const REJECTION_HINTS = {
  cancelled: '本次调用在开始前已被取消（未执行任何动作）；确认需要后再重新发起',
  duplicate_call: '相同参数的流程刚在 3 秒内成功执行过，请不要重复调用；先看上次结果',
  busy: '另一流程正在占用桌面操作锁，请稍后再发起一次调用（不要并发重试）',
  flow_disabled: '该流程当前不是 active 状态；先用 lens_flow {action:"status"} 查看状态，经用户同意后 install 重新审批',
  flow_hash_changed: '清单文件在审批后被修改；请先用 lens_flow status 核对，用户同意并经宿主确认后重新 install',
  not_approved: '该流程尚无有效审批记录；请先经用户同意后用 lens_flow install 审批启用',
  host_approval_unavailable: '宿主不支持 tools/pre-execute 的 ask 确认通道，外发流程默认不执行；请改用 lens_act 手动分步操作或请用户在宿主启用 ask',
  bad_args: PARAM_HINT,
  not_found: '流程不存在；先用 lens_flow {action:"status"} 查看可用流程名',
  target_invalid: '目标版本不存在或不可回滚；先用 lens_flow {action:"status"} 查看可用历史版本',
};

function isObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function safeFlowName(name) {
  return typeof name === 'string' && FLOW_NAME_RE.test(name) ? name : 'unknown';
}

function defineHidden(obj, key, value) {
  try {
    Object.defineProperty(obj, key, { value, enumerable: false, writable: true, configurable: true });
  } catch {
    // ignore
  }
  return obj;
}

function sha16OfParams(args) {
  let s = '{}';
  try { s = JSON.stringify(args ?? {}); } catch { s = '{}'; }
  return { hex16: sha256Hex16(s), hex64: sha256Hex(s) };
}

function paramDigests(args) {
  const out = {};
  if (!isObj(args)) return out;
  for (const [k, v] of Object.entries(args)) {
    const s = String(v);
    out[k] = { len: s.length, sha8: sha256Hex16(s) };
  }
  return out;
}

function collectSecrets(args, extra = []) {
  const list = [...extra];
  if (isObj(args)) {
    for (const v of Object.values(args)) {
      if (typeof v === 'string' && v.length >= 2) list.push(v);
    }
  }
  // 长串优先替换，避免子串先被替换留下尾巴
  return [...new Set(list.filter((s) => typeof s === 'string' && s.length >= 2))].sort((a, b) => b.length - a.length);
}

function scrub(text, secrets) {
  let s = String(text ?? '');
  for (const sec of secrets) {
    if (sec) s = s.split(sec).join('***');
  }
  return s;
}

function stripChunkFromText(text, detail, chunkHolder) {
  let s = String(text ?? '');
  const chunk = detail && typeof detail === 'object' && typeof detail.chunk === 'string' ? detail.chunk : null;
  if (chunk) {
    if (chunkHolder) chunkHolder.len = chunk.length;
    if (chunk.length > 0) s = s.split(chunk).join(`[已省略${chunk.length}字片段]`);
  }
  return s;
}

/* ------------------------------------------------------------------ */
/* FlowTurnLock：模块级 Map<bridge, fifoLock>（每 bridge 一把桌面 FIFO 锁） */
/* ------------------------------------------------------------------ */

const bridgeLocks = new Map();
const nullBridgeLockKey = { name: '__null_bridge_lock__' };

function getBridgeLock(key) {
  let l = bridgeLocks.get(key);
  if (!l) {
    l = { held: false, queue: [] };
    bridgeLocks.set(key, l);
  }
  return l;
}

export class FlowTurnLock {
  static acquire(bridge, opts = {}) {
    return acquireFlowLock(bridge, opts);
  }
}

export function acquireFlowLock(bridge, { waitMs = LOCK_WAIT_MS, now = () => Date.now(), signal = null } = {}) {
  const key = bridge ?? nullBridgeLockKey;
  const l = getBridgeLock(key);
  const realStart = Date.now();
  const clockStart = now();

  return new Promise((resolve) => {
    const item = { settled: false, tryGrant: null };
    const finishNotAcquired = (reason) => {
      if (item.settled) return;
      item.settled = true;
      clearInterval(timer);
      const idx = l.queue.indexOf(item);
      if (idx >= 0) l.queue.splice(idx, 1);
      resolve({ acquired: false, reason, release: () => {} });
    };
    const tryGrant = () => {
      if (item.settled) return;
      if (signal?.aborted) {
        finishNotAcquired('aborted');
        return;
      }
      if (Date.now() - realStart >= waitMs || now() - clockStart >= waitMs) {
        finishNotAcquired('timeout');
        return;
      }
      if (!l.held && l.queue[0] === item) {
        item.settled = true;
        l.held = true;
        clearInterval(timer);
        l.queue.shift();
        let released = false;
        resolve({
          acquired: true,
          release: () => {
            if (released) return;
            released = true;
            l.held = false;
            const next = l.queue[0];
            if (next && typeof next.tryGrant === 'function') next.tryGrant();
          },
        });
      }
    };
    item.tryGrant = tryGrant;
    const timer = setInterval(tryGrant, 10);
    l.queue.push(item);
    tryGrant();
  });
}

/* 成功后 3 s 去重表（进程内，按 bridge 隔离；外发另读账本 last_success 跨重启） */
const dedupeByBridge = new Map();
const defaultDedupeMap = new Map();
function getDedupeMap(bridge) {
  if (!bridge) return defaultDedupeMap;
  let m = dedupeByBridge.get(bridge);
  if (!m) {
    m = new Map();
    dedupeByBridge.set(bridge, m);
  }
  return m;
}

/** 记录一次成功用于 3 s 去重（flowExec 内部与测试均可调用）。 */
export function noteFlowSuccess(bridge, agentKey, flowName, paramsHash16, at) {
  getDedupeMap(bridge).set(`${agentKey}|${flowName}|${paramsHash16}`, at);
}

/** 判断外发本次调用是否需要宿主 ask（flows.js 的 pre-execute 钩子与执行器共用同一判定）。 */
export function externalAskRequirement(row, manifest, config = {}) {
  if ((manifest?.risk ?? row?.risk) !== 'external_effect') return { needs: false, mode: null };
  if (config.flowExternalRequireHostApproval === false) return { needs: false, mode: row?.confirm_mode ?? manifest?.confirm_mode ?? 'every', gateOff: true };
  const mode = row?.confirm_mode ?? manifest?.confirm_mode ?? 'every';
  if (mode === 'auto') return { needs: false, mode: 'auto' };
  if (mode === 'first_n') {
    const n = row?.confirm_first_n ?? manifest?.confirm_first_n ?? 1;
    const done = row?.confirmed_runs ?? 0;
    return { needs: done < n, mode: 'first_n', n, done };
  }
  return { needs: true, mode: 'every' };
}

/* ------------------------------------------------------------------ */
/* 账本与审计结算（manager 与独立 runFlow 共用同一口径）                   */
/* ------------------------------------------------------------------ */

function formatFooter(name, version, row) {
  return `— 流程 ${name} v${version}｜累计 ${row?.runs ?? 0} 次·成功 ${row?.ok ?? 0}·连败 ${row?.consecutive_fail ?? 0}`;
}

export function buildFallbackHint(name, row, version, failedStep) {
  const n = row?.consecutive_fail ?? 0;
  const code = row?.last_error?.code ?? failedStep?.code ?? 'unknown';
  const step = row?.last_error?.step ?? failedStep?.i ?? 0;
  const action = failedStep?.action ?? '动作';
  return `流程 ${name} 已连续 ${n} 次失败（最近：${code} @ step ${step} ${action}），已自动停用。请回退用 lens_act 手动完成；若想把新做法固化成 v${(version ?? row?.version ?? 1) + 1}：成功一次后调用 lens_flow {action:"draft", name:"${name}", scenario:{…}}（自动取 last_act；旧版会存进 _history，可 rollback），再问用户后 install。`;
}

export function applyFlowOutcome(options) {
  const {
    home, wsKey, manifest, payload, context = {}, config = {}, now = () => Date.now(), fsImpl, logger,
  } = options;
  const flowName = manifest.name;
  const risk = manifest.risk ?? 'local_write';
  const external = risk === 'external_effect';
  const cm = external ? (context.confirmMode ?? manifest.confirm_mode ?? 'every') : null;
  const hasSteps = Array.isArray(payload.steps);
  const code = payload.error?.code ?? null;

  let row = null;
  let autoDisabled = false;
  let becameStale = false;

  if (home) {
    const ledger = readLedger(home, wsKey, { fsImpl });
    if (!getLedgerMeta(ledger).corrupt) {
      const cur = ledger.flows?.[flowName] ?? context.ledgerRow ?? null;
      if (cur && isObj(cur)) {
        const nowMs = now();
        if (!hasSteps) {
          if (code === 'busy') {
            const next = reduce(cur, { type: 'run_busy_rejected', risk, external }, nowMs, config);
            row = next;
            writeLedgerAtomic(home, wsKey, { ...ledger, flows: { ...ledger.flows, [flowName]: next } }, { now: nowMs, fsImpl, logger });
          } else if (code === 'flow_hash_changed' || code === 'not_approved') {
            const next = reduce(cur, { type: 'needs_reapproval' }, nowMs, config);
            row = next;
            if (next.state !== cur.state) {
              writeLedgerAtomic(home, wsKey, { ...ledger, flows: { ...ledger.flows, [flowName]: next } }, { now: nowMs, fsImpl, logger });
            }
          } else {
            row = cur;
          }
        } else {
          const ev = eventForRunResult(payload, {
            risk,
            external,
            askApproved: context.askApproved === true,
            paramsHash: context.paramsHash16,
          });
          const next = reduce(cur, { ...ev, risk, external }, nowMs, config);
          const info = getReduceInfo(next);
          autoDisabled = Boolean(info.autoDisabled) || next.state === 'disabled_failed' && cur.state !== 'disabled_failed';
          becameStale = Boolean(info.becameStale) || next.state === 'stale' && cur.state !== 'stale';
          row = next;
          writeLedgerAtomic(home, wsKey, { ...ledger, flows: { ...ledger.flows, [flowName]: next } }, { now: nowMs, fsImpl, logger });
          try {
            defineHidden(row, 'params', paramDigests(context.args));
          } catch {}
        }

        // 审计行（flow 事件行；params 只记 len/sha8）
        const baseRow = {
          ts: nowMs,
          run_id: context.runId ?? null,
          session_id: context.sessionId ?? null,
          flow: safeFlowName(flowName),
          version: manifest.version ?? 1,
          sha8: typeof context.manifestSha === 'string' ? context.manifestSha.slice(0, 16) : sha256Hex16(JSON.stringify(manifest)),
          risk,
          confirm_mode: cm,
        };
        if (external && hasSteps) {
          // confirm：外发进入真实执行（含 auto 免 ask 调用）
          appendAudit(home, wsKey, {
            ...baseRow,
            event: 'confirm',
            outcome: context.confirmAuditOutcome ?? (context.askApproved ? 'ask_approved' : (cm === 'auto' ? 'auto' : 'approved')),
          }, { config, fsImpl, logger });
        }
        if (hasSteps) {
          const stepsDone = payload.steps.filter((s) => s.status === 'ok').length;
          appendAudit(home, wsKey, {
            ...baseRow,
            event: 'run',
            steps_total: manifest.steps?.length ?? payload.steps.length,
            steps_done: stepsDone,
            failed_step_i: payload.failed_step ? payload.failed_step.i : null,
            outcome: payload.ok === true ? 'ok' : (payload.unknown === true ? 'unknown' : (code ?? 'error')),
            error_code: payload.ok === true ? null : (code ?? null),
            paused: Boolean(payload.paused),
            took_over: Boolean(payload.took_over),
            elapsed_ms: Number.isInteger(payload.elapsed_ms) ? payload.elapsed_ms : 0,
            params: paramDigests(context.args),
          }, { config, fsImpl, logger });
        }
        if (autoDisabled) {
          appendAudit(home, wsKey, {
            ...baseRow,
            event: 'auto_disable',
            outcome: 'disabled_failed',
            error_code: payload.error?.code ?? row.last_error?.code ?? null,
          }, { config, fsImpl, logger });
        }
      }
    }
  }

  let fallbackHint = null;
  if (autoDisabled && row) {
    fallbackHint = buildFallbackHint(flowName, row, manifest.version ?? row.version, payload.failed_step);
    // 0.4.0：必须是可枚举普通字段（lossless JSON）；只在自动停用时出现，其它情况保持 undefined。
    payload.fallback_hint = fallbackHint;
  }
  if (hasSteps) {
    payload.footer = formatFooter(flowName, manifest.version ?? row?.version ?? 1, row ?? context.ledgerRow);
  }
  return { row, autoDisabled, becameStale, fallbackHint };
}

/* ------------------------------------------------------------------ */
/* 渲染（1 个紧凑文本块 + 最多 1 张回帧图）                                */
/* ------------------------------------------------------------------ */

const payloadAttachmentMap = new WeakMap();

export function renderFlowResult(args, value) {
  const v = isObj(value) ? value : {};
  const flow = v.flow ?? 'unknown';
  const ok = v.ok === true;
  const elapsedSec = ((Number(v.elapsed_ms) || 0) / 1000).toFixed(1);
  const steps = Array.isArray(v.steps) ? v.steps : [];
  const lines = [];
  if (Array.isArray(v.steps)) {
    lines.push(`▶ lens_flow_${flow} ${ok ? '✓' : '✗'} ${steps.length} 步 ${elapsedSec}s`);
    for (const s of steps) {
      const label = s.action ?? 'wait';
      let line = `#${s.i} ${label} ${s.status}${s.target ? ` ${s.target}` : ''}`;
      if (s.expect) line += ` expect:${s.expect.ok ? 'ok' : 'fail'}`;
      if (s.tolerated) line += '（已按 on_fail 容忍）';
      if (s.why === 'when_false') line += '（when 不满足跳过）';
      lines.push(line);
    }
    if (!ok && v.failed_step) {
      const fsObj = v.failed_step;
      lines.push(`失败：${fsObj.code}${fsObj.action_code ? `/${fsObj.action_code}` : ''}（step ${fsObj.i}）— ${fsObj.message ?? ''}`);
    }
    if (!ok && v.error?.code === 'user_paused') {
      lines.push(`已暂停/中止：等待用户处理（不要自动重跑或解除暂停）${v.error?.detail?.reason ? `（原因 ${v.error.detail.reason}）` : ''}`);
    }
    if (v.unknown === true) {
      lines.push('外发结果不确定：已锁定该流程（locked）。不要盲目重发；请核对现场后由用户决定 rollback(unlock:true)/install/retire。');
    }
  } else {
    lines.push(`▶ lens_flow_${flow} ✗ 未执行（${v.error?.code ?? 'error'}）`);
    if (v.error?.message) lines.push(String(v.error.message));
    if (v.error?.detail?.errors && Array.isArray(v.error.detail.errors)) {
      for (const e of v.error.detail.errors.slice(0, 6)) {
        lines.push(`  - ${e.path ?? ''}: ${e.message ?? ''}`);
      }
    }
  }
  if (Array.isArray(v.warnings)) {
    for (const w of v.warnings) if (w) lines.push(`注意：${w}`);
  }
  if (v.fallback_hint) lines.push(String(v.fallback_hint));
  if (v.post && Array.isArray(v.post.texts) && v.post.texts.length > 0) {
    lines.push(`回帧摘录（shot ${v.post.shot ?? '?'}，最多 8 行）：`);
    for (const t of v.post.texts.slice(0, 8)) {
      const s = String(t ?? '').replace(/\s+/g, ' ').trim();
      if (s) lines.push(`  · ${s.slice(0, 120)}`);
    }
  }
  if (v.footer) lines.push(v.footer);
  if (!ok && v.error?.hint) lines.push(`建议：${v.error.hint}`);

  const blocks = [textBlock(lines.join('\n'))];
  const att = (v.attachment && typeof v.attachment === 'object' ? v.attachment : null)
    ?? (v.__attachment && typeof v.__attachment === 'object' ? v.__attachment : null)
    ?? payloadAttachmentMap.get(v)
    ?? (isObj(args) && isObj(args.attachment) ? args.attachment : null)
    ?? (isObj(args) && isObj(args.__attachment) ? args.__attachment : null);
  if (att && att.attachmentId) blocks.push(imageBlock(att));
  return blocks;
}

/* ------------------------------------------------------------------ */
/* 内部控制信号（不向外抛）                                               */
/* ------------------------------------------------------------------ */

class StepAbort extends Error {
  constructor(info) {
    super(info.message ?? info.code);
    this.info = info;
  }
}

function isTimeoutError(err) {
  return Boolean(err) && (err.code === 'timeout' || err.code === 'ETIMEDOUT');
}

function isUserPausedResponse(res) {
  return Boolean(res) && typeof res === 'object' && (res.paused === true || res.took_over === true || res.error?.code === 'user_paused');
}

function isUserPausedError(err) {
  return Boolean(err) && (err.code === 'user_paused' || err.code === 'paused');
}

/* ------------------------------------------------------------------ */
/* 主入口 runFlow                                                       */
/* ------------------------------------------------------------------ */

export async function runFlow(options = {}) {
  const opts = isObj(options) ? options : {};
  const deps = isObj(opts.deps) ? opts.deps : {};
  const manifest = isObj(opts.manifest) ? opts.manifest : {};
  const flowName = opts.flowName ?? manifest.name ?? 'unknown';
  const safeName = safeFlowName(flowName);
  const version = Number.isInteger(manifest.version) ? manifest.version : 1;
  const risk = manifest.risk ?? 'local_write';
  const external = risk === 'external_effect';
  const config = isObj(deps.config) ? deps.config : {};
  const bridge = deps.bridge ?? null;
  const hotkeys = deps.hotkeys ?? null;
  const logger = deps.logger ?? {};
  const nowFn = typeof deps.now === 'function' ? deps.now : (() => Date.now());
  const home = deps.home ?? opts.home ?? null;
  const wsKey = opts.wsKey ?? null;
  const workspace = opts.workspace ?? deps.workspace ?? null;
  const manifestPath = opts.manifestPath ?? deps.manifestPath
    ?? (workspace ? path.join(workspace, '.lens', 'flows', `${flowName}.json`) : null);
  const args = (opts.args === undefined || opts.args === null) ? {} : opts.args;
  const agent = opts.agent ?? null;
  const session = opts.sessionId ?? agent?.session?.id ?? config.session ?? 'default';
  const signal = opts.signal ?? null;
  const ctxForImages = deps.ctx ?? deps.attachments ?? null;
  const fsImpl = deps.fsImpl ?? fs;
  const activeRuns = deps.activeRuns ?? new Set();

  const startClock = nowFn();
  const startReal = Date.now();
  const totalTimeoutMs = Number.isInteger(manifest.timeout_ms)
    ? manifest.timeout_ms
    : (Number.isFinite(config.flowMaxMs) ? config.flowMaxMs : 90_000);
  const clockElapsed = () => Math.max(0, nowFn() - startClock);
  const elapsedMs = () => Math.max(0, Math.round(clockElapsed()), Date.now() - startReal);

  const runId = `r-${crypto.randomBytes(8).toString('hex')}`;
  const { hex16: paramsHash16, hex64: paramsHash64 } = sha16OfParams(args);
  const agentKey = String(agent?.id ?? session ?? 'default');
  const dedupeMap = getDedupeMap(bridge);

  const cm = external ? (opts.confirmMode ?? opts.ledgerRow?.confirm_mode ?? manifest.confirm_mode ?? 'every') : null;
  const cfn = external && cm === 'first_n' ? (opts.confirmFirstN ?? opts.ledgerRow?.confirm_first_n ?? manifest.confirm_first_n ?? 1) : null;

  const manifestSha8 = typeof opts.manifestSha === 'string' ? opts.manifestSha : '';

  const stepsOut = (Array.isArray(manifest.steps) ? manifest.steps : []).map((s, idx) => ({
    i: idx + 1,
    action: isObj(s?.do) ? s.do.action : null,
    status: 'not_run',
    ms: 0,
  }));

  const st = {
    executedActions: 0,
    partial: false,
    pin: null,
    lastFrameAt: null,
    lastActPost: null,
    sentActCount: 0,
    actUncertain: false,
    warnings: [],
    inflightTouched: false,
    activeRegistered: false,
    lockRelease: null,
    askApproved: opts.askApproved === true,
    confirmAuditOutcome: opts.confirmAuditOutcome ?? null,
  };

  const budget = {
    probe: 0, see: 0, wait: 0, act: 0, total: 0,
    ...(isObj(deps.initialBudget) ? deps.initialBudget : {}),
  };
  defineHidden(budget, 'limits', FLOW_BUDGET_LIMITS);

  const rejection = (code, message, hint, detail) => {
    const err = {
      code,
      message: String(message ?? code),
      hint: hint ?? REJECTION_HINTS[code] ?? '查看 lens_flow status 或按提示修正后再试',
    };
    if (detail && isObj(detail)) err.detail = detail;
    return { ok: false, flow: safeName, error: err };
  };

  const readDiskManifestBytes = () => {
    if (!manifestPath) return { ok: false, error: 'no_path' };
    try {
      const buf = fsImpl.readFileSync(manifestPath);
      return { ok: true, buf, sha256: sha256Hex(buf) };
    } catch (e) {
      return { ok: false, error: String(e?.code ?? e?.message ?? e) };
    }
  };

  const persistNeedsReapproval = (code) => {
    try {
      if (!home || !wsKey) return;
      const ledger = readLedger(home, wsKey, { fsImpl });
      if (getLedgerMeta(ledger).corrupt) return;
      const cur = ledger.flows?.[flowName];
      if (!cur) return;
      const next = reduce(cur, { type: 'needs_reapproval' }, nowFn(), config);
      if (next.state !== cur.state) {
        writeLedgerAtomic(home, wsKey, { ...ledger, flows: { ...ledger.flows, [flowName]: next } }, { now: nowFn(), fsImpl, logger });
      }
      if (typeof deps.onRowUpdated === 'function') deps.onRowUpdated(next, { flowName, reason: code });
    } catch (e) {
      logger.warn?.(`记录 needs_reapproval 失败：${String(e?.message ?? e)}`);
    }
  };

  const syncBridgePause = (message, kind = 'panic') => {
    try {
      bridge?.setPaused?.(true, message, kind);
    } catch {}
    try {
      hotkeys?.syncFrozen?.(true);
    } catch {}
  };

  // 统一请求包装：预算 + 暂停 + 运行中取消 + 剩余时间 <3000 ms 检查；act 派发标记
  let currentStepIndex = 1;
  const rawRequest = (op, payload, timeoutMs, budgetKind) => {
    // 预算检查（超限在发出前中止）
    if (budget.total + 1 > FLOW_BUDGET_LIMITS.total || budget[budgetKind] + 1 > FLOW_BUDGET_LIMITS[budgetKind]) {
      throw new StepAbort({
        kind: 'budget', code: 'internal_error', stepIndex: currentStepIndex,
        message: `流程请求预算超限（${budgetKind} 已达 ${budget[budgetKind]}/${FLOW_BUDGET_LIMITS[budgetKind]}，总 ${budget.total}/${FLOW_BUDGET_LIMITS.total}），已中止且不重试`,
      });
    }
    if (signal?.aborted) {
      throw new StepAbort({
        kind: 'cancel', code: 'user_paused', stepIndex: currentStepIndex,
        message: '调用在运行中被取消（signal aborted）',
      });
    }
    if (bridge?.pausedStatus?.()?.paused) {
      throw new StepAbort({
        kind: 'paused', code: 'user_paused', stepIndex: currentStepIndex,
        message: '用户已暂停电脑操作（lens 输入冻结），请在恢复后再使用流程', paused: true, alreadyPaused: true,
      });
    }
    if (totalTimeoutMs - clockElapsed() < MIN_STEP_REMAINING_MS) {
      throw new StepAbort({
        kind: 'flow_timeout', code: 'flow_timeout', stepIndex: currentStepIndex,
        message: `流程总时限不足（剩余 < ${MIN_STEP_REMAINING_MS} ms），已在请求前安全中止`, preStep: true,
      });
    }
    budget[budgetKind] += 1;
    budget.total += 1;
    if (op === 'act') {
      st.sentActCount += 1;
      st.actUncertain = true;
    }
    try {
      const reqOpts = { timeoutMs };
      if (signal && (op === 'wait' || op === 'act')) reqOpts.signal = signal;
      const p = bridge.request(op, payload, reqOpts);
      return Promise.resolve(p).catch((err) => {
        throw err;
      });
    } catch (err) {
      return Promise.reject(err);
    }
  };

  // 构建运行时失败 payload（仅组装，不写账本）
  const makeFailurePayload = (info) => {
    const code = info.code ?? 'internal_error';
    const stepIndex = Math.min(Math.max(1, info.stepIndex ?? currentStepIndex ?? 1), Math.max(1, stepsOut.length));
    currentStepIndex = stepIndex;
    const chunkHolder = { len: 0 };
    const secrets = collectSecrets(args, [
      typeof manifest.scenario?.title_contains === 'string' ? manifest.scenario.title_contains : '',
    ]);

    const rawMsg = info.message ?? code;
    let cleanMsg = stripChunkFromText(rawMsg, info.detail, chunkHolder);
    cleanMsg = scrub(cleanMsg, secrets);
    if (code === 'engine_timeout' && /可重试/.test(cleanMsg)) {
      cleanMsg = `操作超时（结果可能未确定，请先看现场，不要盲目重跑）`;
    }
    const cleanActionCode = info.actionCode
      ? (info.actionCode === 'ambiguous' ? 'not_found' : String(info.actionCode))
      : null;
    const isActionFailed = code === 'action_failed';

    const failedStep = {
      i: stepIndex,
      action: stepsOut[stepIndex - 1]?.action ?? null,
      code,
      ...(isActionFailed && cleanActionCode ? { action_code: cleanActionCode } : {}),
      message: cleanMsg,
    };
    const stepRec = stepsOut[stepIndex - 1];
    if (stepRec) {
      const status = info.stepStatus ?? (info.kind === 'flow_timeout' && !info.stepAttempted ? 'not_run' : 'failed');
      stepRec.status = status;
      if (Number.isInteger(info.stepMs) && info.stepMs >= 0) stepRec.ms = info.stepMs;
      if (info.expectMs !== undefined && info.expectOk !== undefined) {
        stepRec.expect = { ok: Boolean(info.expectOk), ms: Math.max(0, Math.round(info.expectMs)) };
      }
    }

    // 标志位与终点归因
    let isUnknown = false;
    let isPausedFlag = false;
    let tookOver = false;
    let incomplete = false;
    let pauseReason = null;

    if (info.kind === 'paused' || info.kind === 'cancel' || code === 'user_paused') {
      isPausedFlag = true;
      tookOver = Boolean(info.tookOver);
      pauseReason = info.reason ?? (info.kind === 'cancel' ? 'cancelled' : (info.kind === 'interrupt' ? 'bridge_interrupted' : null));
      if (external) {
        // 外发：已执行 ≥1 或 act 在途/post 阶段结果不确定（含 act 已发出后暂停/中断/取消）→ unknown+锁
        if (st.executedActions >= 1 || st.actUncertain) isUnknown = true;
      }
    }

    if (external && !isUnknown) {
      // R-01/R-18 统一判定：
      // a) 已执行 ≥1 后任何非 ok 结束 → unknown
      // b) act 已发出而结果不确定（actUncertain 为 true，即使 executed_actions==0）→ unknown
      // c) 其它（未发 act 或引擎明确注入前拒绝且 executed==0、无在途不明 act）→ 不锁
      if (st.executedActions >= 1 || st.actUncertain) isUnknown = true;
    }

    if (isUnknown) {
      isPausedFlag = isPausedFlag || info.kind === 'paused' || info.kind === 'cancel';
      if (isPausedFlag) tookOver = Boolean(info.tookOver);
      incomplete = false;
    } else if (!external && st.executedActions >= 1) {
      incomplete = true;
    }

    const errObj = {
      code,
      message: code === 'engine_timeout'
        ? `流程在第 ${stepIndex} 步超时（结果可能未确定，请勿盲目重跑）`
        : (isUnknown && info.kind !== 'paused' && info.kind !== 'cancel' ? `第 ${stepIndex} 步失败：${code}（${cleanMsg.slice(0, 120)}）` : cleanMsg),
      hint: code === 'user_paused'
        ? '已暂停，请等待用户本人恢复（lens_status action=resume 或热键）或确认新指令后再操作；不要自动重试'
        : (isUnknown
          ? `${FIXED_FLOW_HINT}；外发结果可能不确定，流程已锁定（locked），解除需用户经确认后 rollback(unlock:true)/install/retire`
          : FIXED_FLOW_HINT),
    };
    const detail = {};
    if (isPausedFlag && pauseReason) detail.reason = pauseReason;
    if (isActionFailed && info.ambiguous) detail.ambiguous = true;
    if (chunkHolder.len > 0) detail.chunk_len = chunkHolder.len;
    if (isObj(info.extraDetail)) Object.assign(detail, info.extraDetail);
    if (Object.keys(detail).length > 0) errObj.detail = detail;

    const out = {
      ok: false,
      flow: safeName,
      version,
      risk,
      elapsed_ms: elapsedMs(),
      executed_actions: st.executedActions,
      steps: stepsOut.map((s) => ({ ...s })),
      failed_step: failedStep,
      error: errObj,
      warnings: [...st.warnings],
      post: null, // 稍后统一填回帧
      ...(incomplete ? { incomplete: true } : {}),
      ...(isUnknown ? { unknown: true } : {}),
      ...(isPausedFlag ? { paused: true, took_over: tookOver } : {}),
      ...(st.partial ? { partial: true } : {}),
    };
    return out;
  };

  let postPromiseAttachment = null;

  const buildPostObject = async () => {
    const raw = st.lastActPost;
    if (!raw || typeof raw !== 'object') return null;
    const shotVal = Math.max(0, Math.round(Number(raw.shot ?? 0) || 0));
    const secrets = collectSecrets(args);
    const texts = (Array.isArray(raw.texts) ? raw.texts : [])
      .map((t) => (typeof t === 'string' ? t : String(t?.text ?? '')))
      .map((t) => scrub(t, secrets))
      .filter((t) => t.length > 0)
      .slice(0, 12);
    let imageStr = '';
    try {
      const persisted = await persistEngineImage(ctxForImages, raw.image ?? null, `flow-act-${flowName}`);
      if (persisted.saved) {
        imageStr = `attachment:${persisted.saved.attachmentId}`;
        postPromiseAttachment = persisted.saved;
      } else {
        imageStr = persisted.imagePath ?? '';
      }
    } catch {
      const ip = typeof raw.image === 'string' ? raw.image : raw.image?.path;
      imageStr = ip ?? '';
    }
    return { image: imageStr, shot: shotVal, texts };
  };

  const runBody = async () => {
    // 1) 入口已 aborted → 执行前拒绝 cancelled
    if (signal?.aborted) {
      return { payload: rejection('cancelled', '调用入口 signal 已中止，未执行任何动作'), preReject: true };
    }

    // 2) 实参校验 + 入口一次性全步替换预检
    const pf = preflightFlowArgs(manifest, args);
    if (!pf.ok) {
      const list = Array.isArray(pf.errors) ? pf.errors : [];
      const first = list[0] ?? { path: 'args', message: '参数不合法' };
      const safeErrors = list.slice(0, 20).map((e) => ({ path: String(e.path ?? ''), message: String(e.message ?? '').slice(0, 160) }));
      return {
        payload: rejection(
          'bad_args',
          `参数校验未通过（${list.length} 项；首处 ${first.path}：${String(first.message ?? '').slice(0, 80)}）`,
          PARAM_HINT,
          { errors: safeErrors },
        ),
        preReject: true,
      };
    }

    // 3) 账本状态复核（active 且审批哈希存在）
    let ledgerRow = opts.ledgerRow ?? null;
    if (home && wsKey) {
      const l = readLedger(home, wsKey, { fsImpl });
      if (getLedgerMeta(l).corrupt) {
        return { payload: rejection('flow_disabled', '流程账本损坏且 .bak 不可用，已按 fail-closed 拒绝执行'), preReject: true };
      }
      ledgerRow = l.flows?.[flowName] ?? ledgerRow;
    }
    if (!ledgerRow || !ledgerRow.approved_sha256) {
      return { payload: rejection('not_approved', '没有该流程的有效审批记录'), preReject: true };
    }
    if (ledgerRow.state !== 'active') {
      return { payload: rejection('flow_disabled', `流程当前状态为 ${ledgerRow.state}，非 active，未执行`), preReject: true };
    }

    // 4) R13 磁盘清单 sha256 核对（approval_sha256 与传入 manifestSha）
    const disk = readDiskManifestBytes();
    if (!disk.ok) {
      persistNeedsReapproval('manifest_missing');
      if (typeof deps.onFlowUnregistered === 'function') deps.onFlowUnregistered(flowName, 'manifest_missing');
      return { payload: rejection('flow_hash_changed', '清单文件缺失或不可读，已停止并标记需重新审批'), preReject: true };
    }
    const expectedSha = ledgerRow.approved_sha256;
    if (disk.sha256 !== expectedSha || (opts.manifestSha && opts.manifestSha !== disk.sha256)) {
      persistNeedsReapproval('flow_hash_changed');
      if (typeof deps.onFlowUnregistered === 'function') deps.onFlowUnregistered(flowName, 'flow_hash_changed');
      return { payload: rejection('flow_hash_changed', '磁盘清单 sha256 与审批哈希不一致，已停止并注销（零动作）'), preReject: true };
    }

    // 5) 外发需 ask 但宿主缺 ask 能力 → host_approval_unavailable
    const askReq = externalAskRequirement(ledgerRow, manifest, config);
    if (external && config.flowExternalRequireHostApproval !== false && askReq.needs
      && typeof deps.hasHostAskCapability === 'function' && !deps.hasHostAskCapability()) {
      return { payload: rejection('host_approval_unavailable', '外发流程需要宿主 ask 确认，但当前宿主无 ask 能力/通道'), preReject: true };
    }

    // 6) FlowTurnLock acquire（waitMs 20 s；锁等待计入总时限）
    const lockRes = await acquireFlowLock(bridge, { waitMs: LOCK_WAIT_MS, now: nowFn, signal });
    if (!lockRes.acquired) {
      if (lockRes.reason === 'aborted') {
        return { payload: rejection('cancelled', '等待操作锁期间调用被取消，未执行任何动作'), preReject: true };
      }
      return { payload: rejection('busy', '等待桌面流程锁超过 20 秒，本次未执行任何动作'), preReject: true };
    }
    st.lockRelease = lockRes.release;

    // 7) 持锁后剩余总时限检查（D13 ⑤：等锁 8 s、总 10 s → 剩余 2 s <3 s → flow_timeout 零请求）
    if (totalTimeoutMs - clockElapsed() < MIN_STEP_REMAINING_MS) {
      throw new StepAbort({
        kind: 'flow_timeout', code: 'flow_timeout', stepIndex: 1,
        message: `流程总时限在锁等待后已不足 ${MIN_STEP_REMAINING_MS} ms`, preStep: true,
      });
    }

    // 8) dedupe（同 agent+flow+参数哈希，成功后 3 s 内；外发另读账本 last_success）
    const dedupeKey = `${agentKey}|${flowName}|${paramsHash16}`;
    const nowMs = nowFn();
    const memLastAt = dedupeMap.get(dedupeKey);
    if (Number.isFinite(memLastAt) && nowMs - memLastAt >= 0 && nowMs - memLastAt < DEDUPE_WINDOW_MS) {
      return { payload: rejection('duplicate_call', '相同流程与参数刚在 3 秒内成功执行过，已拦截重复调用（未碰引擎）'), preReject: true };
    }
    if (external && isObj(ledgerRow.last_success) && ledgerRow.last_success.hash === paramsHash16) {
      const lat = ledgerRow.last_success.at;
      if (Number.isFinite(lat) && nowMs - lat >= 0 && nowMs - lat < DEDUPE_WINDOW_MS) {
        return { payload: rejection('duplicate_call', '外发流程相同参数刚在 3 秒内成功执行过（跨重启记录），已拦截重复调用'), preReject: true };
      }
    }

    st.ledgerRow = ledgerRow;
    st.confirmMode = cm;
    const engineTimeoutMs = Number.isFinite(config.engineTimeoutMs) ? config.engineTimeoutMs : 30_000;
    const probeTimeoutMs = Math.max(engineTimeoutMs, 60_000);
    const actTimeoutMs = Math.max(Number.isFinite(config.actTimeoutMs) ? config.actTimeoutMs : 120_000, ACT_EXPECT_MAX_MS + 30_000);
    const freshFrameMs = Number.isFinite(config.flowFreshFrameMs) ? config.flowFreshFrameMs : 500;
    const scenario = manifest.scenario ?? {};

    if (!bridge || typeof bridge.request !== 'function') {
      throw new StepAbort({
        kind: 'engine_error', code: 'engine_error', stepIndex: 1,
        message: '引擎桥不可用（bridge 缺失）', preStep: true,
      });
    }

    // 外发写 confirm 标记在进入真实执行前由 applyFlowOutcome 统一落盘（成功/失败都记）

    const runSteps = Array.isArray(manifest.steps) ? manifest.steps : [];
    for (let idx = 0; idx < runSteps.length; idx += 1) {
      const s = runSteps[idx];
      const i = idx + 1;
      currentStepIndex = i;
      const stepStartClock = nowFn();
      const stepStartReal = Date.now();
      const stepElapsed = () => Math.max(0, Math.round(Math.max(nowFn() - stepStartClock, Date.now() - stepStartReal)));
      const stepRec = stepsOut[idx];

      // A. 步首中止检查（暂停 / 运行中取消）
      if (signal?.aborted) {
        throw new StepAbort({ kind: 'cancel', code: 'user_paused', stepIndex: i, message: '流程运行中收到取消（signal aborted）', stepStatus: st.executedActions > 0 || st.sentActCount > 0 ? 'failed' : 'not_run' });
      }
      if (bridge.pausedStatus?.()?.paused) {
        throw new StepAbort({
          kind: 'paused', code: 'user_paused', stepIndex: i,
          message: bridge.pausedStatus?.()?.reason || '电脑操作已被用户暂停（user_paused）',
          paused: true, alreadyPaused: st.executedActions === 0 && st.sentActCount === 0,
          stepStatus: st.executedActions === 0 && st.sentActCount === 0 ? 'not_run' : 'failed',
        });
      }
      if (totalTimeoutMs - clockElapsed() < MIN_STEP_REMAINING_MS) {
        throw new StepAbort({ kind: 'flow_timeout', code: 'flow_timeout', stepIndex: i, message: `剩余总时限不足 ${MIN_STEP_REMAINING_MS} ms`, preStep: true, stepStatus: 'not_run' });
      }

      // B. when 求值（步首单遍替换）
      if (isObj(s.when)) {
        const w = substituteWhenForStep(s.when, args);
        let cond = false;
        if (Object.prototype.hasOwnProperty.call(w, 'param')) {
          const val = args[w.param];
          if (Object.prototype.hasOwnProperty.call(w, 'equals')) cond = val === w.equals;
          else if (Array.isArray(w.in)) cond = w.in.some((it) => it === val);
          else cond = false;
        } else if (w.window || w.foreground) {
          let res;
          try {
            res = await rawRequest('probe', { kind: 'windows', session }, probeTimeoutMs, 'probe');
          } catch (err) {
            if (err instanceof StepAbort) throw err;
            if (isUserPausedError(err)) throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: err.message, paused: true });
            if (err?.code === 'interrupted') throw new StepAbort({ kind: 'interrupt', code: 'user_paused', stepIndex: i, message: err.message, reason: 'bridge_interrupted', paused: true });
            throw new StepAbort({ kind: 'probe_error', code: 'probe_error', stepIndex: i, message: `when 作用域探针失败：${String(err?.message ?? err).slice(0, 120)}`, stepStatus: 'failed' });
          }
          if (isUserPausedResponse(res)) {
            syncBridgePause(res.error?.message ?? '用户暂停', res.took_over ? 'took_over' : 'panic');
            throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: res.error?.message ?? '用户暂停', paused: true, tookOver: Boolean(res.took_over) });
          }
          if (!res || res.ok === false || !Array.isArray(res.windows)) {
            throw new StepAbort({ kind: 'probe_error', code: 'probe_error', stepIndex: i, message: `when windows 探针返回失败（绝不当 when 假跳过）：${String(res?.error?.code ?? 'probe_error')}`, stepStatus: 'failed' });
          }
          const wins = res.windows;
          if (w.window) {
            const exists = wins.some((win) => windowMatchesMatcher(win, w.window));
            cond = w.state === 'gone' ? !exists : exists;
          } else {
            const fg = wins.find((win) => win && win.foreground === true) ?? null;
            cond = Boolean(fg && windowMatchesMatcher(fg, w.foreground));
          }
        } else if (typeof w.text === 'string') {
          // C4：按求值时前台现发 probe find(use_last_shot:false)
          let res;
          try {
            res = await rawRequest('probe', { kind: 'find', query: w.text, use_last_shot: false, session }, probeTimeoutMs, 'probe');
          } catch (err) {
            if (err instanceof StepAbort) throw err;
            if (isUserPausedError(err)) throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: err.message, paused: true });
            if (err?.code === 'interrupted') throw new StepAbort({ kind: 'interrupt', code: 'user_paused', stepIndex: i, message: err.message, reason: 'bridge_interrupted', paused: true });
            // when C4 probe 超时/异常（含桥 timeout）一律 probe_error，绝不当 false
            throw new StepAbort({ kind: 'probe_error', code: 'probe_error', stepIndex: i, message: `when 文字探针失败：${String(err?.message ?? err).slice(0, 120)}`, stepStatus: 'failed' });
          }
          if (isUserPausedResponse(res)) {
            syncBridgePause(res.error?.message ?? '用户暂停', res.took_over ? 'took_over' : 'panic');
            throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: res.error?.message ?? '用户暂停', paused: true, tookOver: Boolean(res.took_over) });
          }
          if (!res || res.ok === false) {
            throw new StepAbort({ kind: 'probe_error', code: 'probe_error', stepIndex: i, message: `when find 探针返回失败：${String(res?.error?.code ?? 'probe_error')}`, stepStatus: 'failed' });
          }
          const cnt = Number(res.count ?? (Array.isArray(res.matches) ? res.matches.length : 0));
          cond = w.state === 'gone' ? !(cnt > 0) : cnt > 0;
        }

        if (!cond) {
          stepRec.status = 'skipped';
          stepRec.why = 'when_false';
          stepRec.ms = stepElapsed();
          continue;
        }
      }

      // 纯等待步（无 do）：只发 1 次独立 wait（无 probe/see/act）
      if (!isObj(s.do)) {
        const expObj = isObj(s.expect) ? s.expect : {};
        const expectMs = Number.isInteger(s.expect_ms) ? s.expect_ms : DEFAULT_EXPECT_MS;
        const waitPayload = { ...buildFlowWaitPayload(expObj, expectMs, args), session };
        let res;
        try {
          res = await rawRequest('wait', waitPayload, expectMs + 5000, 'wait');
        } catch (err) {
          if (err instanceof StepAbort) throw err;
          throw mapWaitCatch(err, i, stepElapsed);
        }
        handleWaitOutcome(res, i, stepElapsed(), stepRec);
        continue;
      }

      // C. do 作用域预检（probe windows）+ pin（只在首个真正执行 do 步钉一次）
      let preRes;
      try {
        preRes = await rawRequest('probe', { kind: 'windows', session }, probeTimeoutMs, 'probe');
      } catch (err) {
        if (err instanceof StepAbort) throw err;
        if (isUserPausedError(err)) throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: err.message, paused: true });
        if (err?.code === 'interrupted') throw new StepAbort({ kind: 'interrupt', code: 'user_paused', stepIndex: i, message: err.message, reason: 'bridge_interrupted', paused: true });
        if (isTimeoutError(err)) throw new StepAbort({ kind: 'engine_timeout', code: 'engine_timeout', stepIndex: i, message: `作用域预检 probe 超时：${String(err?.message ?? err).slice(0, 120)}` });
        throw new StepAbort({ kind: 'probe_error', code: 'probe_error', stepIndex: i, message: `作用域预检 probe 失败：${String(err?.message ?? err).slice(0, 120)}` });
      }
      if (isUserPausedResponse(preRes)) {
        syncBridgePause(preRes.error?.message ?? '用户暂停', preRes.took_over ? 'took_over' : 'panic');
        throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: preRes.error?.message ?? '用户暂停', paused: true, tookOver: Boolean(preRes.took_over) });
      }
      if (!preRes || preRes.ok === false || !Array.isArray(preRes.windows)) {
        if (preRes?.error?.code === 'timeout' || preRes?.timeout === true) {
          throw new StepAbort({ kind: 'engine_timeout', code: 'engine_timeout', stepIndex: i, message: '作用域预检 probe 返回超时' });
        }
        throw new StepAbort({ kind: 'probe_error', code: 'probe_error', stepIndex: i, message: `作用域预检 probe 返回 ok:false（${String(preRes?.error?.code ?? 'unknown')}）` });
      }
      const wins = preRes.windows;
      const anyMatch = wins.some((win) => windowMatchesMatcher(win, scenario));
      if (!anyMatch) {
        throw new StepAbort({ kind: 'scope', code: 'scope_not_found', stepIndex: i, message: '预检未找到任何匹配 scenario 的窗口（scope_not_found）' });
      }
      const fg = wins.find((win) => win && win.foreground === true) ?? null;
      if (!fg || !windowMatchesMatcher(fg, scenario)) {
        throw new StepAbort({ kind: 'scope', code: 'scope_not_foreground', stepIndex: i, message: '有匹配 scenario 的窗口，但当前前台窗口不匹配（scope_not_foreground）' });
      }
      if (st.pin !== null && fg.hwnd !== st.pin.hwnd) {
        throw new StepAbort({ kind: 'scope', code: 'scope_mismatch', stepIndex: i, message: `前台窗口 hwnd（${fg.hwnd}）与已钉住的 pin（${st.pin.hwnd}）不一致（scope_mismatch）` });
      }
      if (st.pin === null) {
        st.pin = { hwnd: fg.hwnd, pid: fg.pid ?? null, process: fg.process ?? null, class: fg.class ?? null };
      }

      // do 前单遍替换单动作 payload
      const d = s.do;
      let actionPayload;
      if (d.action === 'click' || d.action === 'double_click' || d.action === 'right_click') {
        actionPayload = { action: d.action, find: substituteWhitelistString(d.find, args) };
      } else if (d.action === 'type') {
        actionPayload = { action: 'type', text: substituteWhitelistString(d.text, args) };
        if (d.replace !== undefined) actionPayload.replace = Boolean(d.replace);
        // Lens 设置面板的打字方式（用户显式保存过 typingMode 才注入 swift/turbo，否则沿用引擎默认）
        const pace = defaultTypePace(deps.settings);
        if (pace) actionPayload.pace = pace;
      } else if (d.action === 'key') {
        const c = canonicalCombo(d.key);
        actionPayload = { action: 'key', key: c.ok ? c.combo : d.key };
      } else if (d.action === 'scroll') {
        actionPayload = {
          action: 'scroll',
          find: substituteWhitelistString(d.find, args),
          amount: d.amount ?? 1,
          direction: d.direction ?? 'down',
        };
      } else {
        throw new StepAbort({ kind: 'internal', code: 'internal_error', stepIndex: i, message: `非法 do 动作：${String(d.action)}` });
      }
      // target 记录代入后的 find/key 目标标签（type 文本步不写 target，键入原文不进 steps.target）
      stepRec.target = actionPayload.find !== undefined
        ? `find:${String(actionPayload.find).slice(0, 120)}`
        : (actionPayload.key !== undefined ? `key:${actionPayload.key}` : stepRec.target);
      if (stepRec.target === undefined) delete stepRec.target;

      // D0. 含 find 步前新鲜 see（本 run 上一条 post/see 距今 < flowFreshFrameMs 可省）
      const freshWindowOk = st.lastFrameAt !== null && (nowFn() - st.lastFrameAt) >= 0 && (nowFn() - st.lastFrameAt) < freshFrameMs;
      if (actionPayload.find !== undefined && !freshWindowOk) {
        const seePayload = { target: 'foreground', marks: true, ocr: true, session };
        let seeRes;
        try {
          seeRes = await rawRequest('see', seePayload, engineTimeoutMs, 'see');
        } catch (err) {
          if (err instanceof StepAbort) throw err;
          if (isUserPausedError(err)) {
            syncBridgePause(err.message, 'panic');
            throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: err.message, paused: true });
          }
          if (err?.code === 'interrupted') {
            syncBridgePause(err.message, 'panic');
            throw new StepAbort({ kind: 'interrupt', code: 'user_paused', stepIndex: i, message: err.message, reason: 'bridge_interrupted', paused: true });
          }
          if (isTimeoutError(err)) {
            throw new StepAbort({ kind: 'engine_timeout', code: 'engine_timeout', stepIndex: i, message: 'D0 新鲜 see 超时（engine_timeout）' });
          }
          throw new StepAbort({ kind: 'engine_error', code: 'engine_error', stepIndex: i, message: `D0 新鲜 see 失败：${String(err?.message ?? err).slice(0, 120)}` });
        }
        if (isUserPausedResponse(seeRes)) {
          syncBridgePause(seeRes.error?.message ?? '用户暂停', seeRes.took_over ? 'took_over' : 'panic');
          throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: seeRes.error?.message ?? '用户暂停', paused: true, tookOver: Boolean(seeRes.took_over) });
        }
        if (!seeRes || seeRes.ok === false) {
          if (seeRes?.error?.code === 'timeout' || seeRes?.timeout === true) {
            throw new StepAbort({ kind: 'engine_timeout', code: 'engine_timeout', stepIndex: i, message: 'D0 新鲜 see 超时（engine_timeout）' });
          }
          throw new StepAbort({ kind: 'engine_error', code: 'engine_error', stepIndex: i, message: `D0 新鲜 see 返回失败（engine_error）：${String(seeRes?.error?.code ?? 'unknown')}` });
        }
        st.lastFrameAt = nowFn();
      }

      // E. 外发首个 act 前：同一同步段先入 activeRuns 再原子写 inflight
      if (external && !st.inflightTouched) {
        st.inflightTouched = true;
        if (home && wsKey) {
          activeRuns.add(runId);
          st.activeRegistered = true;
          const w = writeInflightAtomic(home, wsKey, {
            run_id: runId,
            flow: flowName,
            version,
            params_sha8: paramsHash16,
            started_at: nowFn(),
            pid: process.pid,
          }, { fsImpl });
          if (!w.ok) {
            activeRuns.delete(runId);
            st.activeRegistered = false;
            throw new StepAbort({ kind: 'internal_error', code: 'internal_error', stepIndex: i, message: `inflight 标记原子写失败（${String(w.error ?? '').slice(0, 80)}），零动作未注入` });
          }
        }
      }

      // F. 发 act（单动作）
      const actPayload = {
        actions: [actionPayload],
        stop_on_error: true,
        foreground_required: true,
        return_image: true,
        session,
      };
      // act 在 rawRequest 内通过全部发送前检查后、派发瞬间置 actUncertain=true（R-18）；
      // 此处 catch 保留该标记（仅 results[0].ok===true 或引擎明确注入前拒绝码才清除）。
      let res;
      try {
        res = await rawRequest('act', actPayload, actTimeoutMs, 'act');
      } catch (err) {
        if (err instanceof StepAbort) {
          // act 请求已发出后因本地预算/时钟检查抛 StepAbort 的情况不会发生（检查在 bridge.request 前），保险保留 actUncertain
          throw err;
        }
        if (isUserPausedError(err)) {
          syncBridgePause(err.message, 'panic');
          throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: err.message, paused: true, stepMs: stepElapsed() });
        }
        if (err?.code === 'interrupted') {
          syncBridgePause(err.message, 'panic');
          throw new StepAbort({ kind: 'interrupt', code: 'user_paused', stepIndex: i, message: err.message, reason: 'bridge_interrupted', paused: true, stepMs: stepElapsed() });
        }
        if (isTimeoutError(err)) {
          throw new StepAbort({ kind: 'engine_timeout', code: 'engine_timeout', stepIndex: i, message: 'act 请求超时（engine_timeout），结果不确定', stepMs: stepElapsed() });
        }
        if (err?.code === 'cancelled') {
          throw new StepAbort({ kind: 'cancel', code: 'user_paused', stepIndex: i, message: 'act 运行中被取消', reason: 'cancelled', stepMs: stepElapsed() });
        }
        throw new StepAbort({ kind: 'engine_error', code: 'engine_error', stepIndex: i, message: `act 引擎/桥错误（engine_error）：${String(err?.message ?? err).slice(0, 120)}`, stepMs: stepElapsed() });
      }

      if (res && typeof res.post === 'object' && res.post !== null) {
        st.lastActPost = res.post;
        st.lastFrameAt = nowFn();
      }

      if (isUserPausedResponse(res)) {
        // 若 results 里有已明确成功的动作，计入 executed_actions
        if (Array.isArray(res?.results)) {
          const okCount = res.results.filter((r) => r && r.ok === true).length;
          if (okCount > 0) st.executedActions += okCount;
        }
        st.actUncertain = true;
        syncBridgePause(res.error?.message ?? '用户暂停或接管', res.took_over ? 'took_over' : 'panic');
        throw new StepAbort({
          kind: 'paused', code: 'user_paused', stepIndex: i,
          message: res.error?.message ?? '流程动作被暂停（user_paused）',
          paused: true, tookOver: Boolean(res.took_over), stepMs: stepElapsed(),
        });
      }

      if (!res || !Array.isArray(res.results) || res.results.length === 0) {
        st.actUncertain = true;
        throw new StepAbort({ kind: 'engine_error', code: 'engine_error', stepIndex: i, message: 'act 响应缺少 results（结果不确定，engine_error）', stepMs: stepElapsed() });
      }

      const r0 = res.results[0] ?? {};
      if (r0.ok === true) {
        st.executedActions += 1;
        st.actUncertain = false;
      } else {
        const rawAc = r0.error?.code ?? r0.code ?? 'engine_error';
        let actionCode = String(rawAc);
        let ambiguous = Boolean(r0.ambiguous === true || r0.error?.detail?.ambiguous === true);
        if (actionCode === 'ambiguous' || ambiguous) {
          ambiguous = true;
          actionCode = 'not_found';
        }
        // 引擎明确在注入前拒绝 → 该 act 不再是「结果不确定」（input_blocked 等不在此集合，保持 actUncertain=true）
        if (PRE_INJECTION_REJECT_CODES.has(actionCode)) {
          st.actUncertain = false;
        } else {
          st.actUncertain = true;
        }

        if (actionCode === 'user_paused') {
          syncBridgePause(r0.error?.message ?? '用户暂停', 'panic');
          throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex: i, message: r0.error?.message ?? '用户暂停', paused: true, stepMs: stepElapsed() });
        }
        // 引擎返回 bad_args：执行前实参层应已拦，运行时兜底返回 bad_args 且不计动作失败
        if (actionCode === 'bad_args') {
          throw new StepAbort({ kind: 'bad_args_engine', code: 'action_failed', stepIndex: i, actionCode: 'bad_args', message: r0.error?.message ?? '引擎拒绝动作参数' });
        }

        // on_fail:continue 软失败容忍（仅非外发 + do 步 + 白名单码）
        if (risk !== 'external_effect' && s.on_fail === 'continue' && SOFT_FAIL_ENGINE_CODES.has(actionCode)) {
          stepRec.status = 'failed';
          stepRec.tolerated = true;
          stepRec.ms = stepElapsed();
          st.partial = true;
          st.warnings.push(`第 ${i} 步动作未成功（${actionCode}）已按 on_fail:continue 容忍继续，最终看回帧确认`);
          continue;
        }

        const secrets = collectSecrets(args);
        const chunkHolder = { len: 0 };
        let engineMsg = stripChunkFromText(r0.error?.message ?? `引擎动作失败：${actionCode}`, r0.error?.detail, chunkHolder);
        engineMsg = scrub(engineMsg, secrets);
        throw new StepAbort({
          kind: 'action_failed',
          code: 'action_failed',
          actionCode,
          ambiguous,
          stepIndex: i,
          message: `第 ${i} 步动作失败（${actionCode}）：${engineMsg.slice(0, 160)}`,
          stepMs: stepElapsed(),
          extraDetail: chunkHolder.len > 0 ? { chunk_len: chunkHolder.len } : undefined,
        });
      }

      stepRec.status = 'ok';
      stepRec.ms = stepElapsed();

      // G. do 后独立 expect（wait）；非外发 on_fail:continue 可容忍 expect_failed
      if (isObj(s.expect)) {
        const expectMs = Number.isInteger(s.expect_ms) ? s.expect_ms : DEFAULT_EXPECT_MS;
        const waitPayload = { ...buildFlowWaitPayload(s.expect, expectMs, args), session };
        try {
          const wres = await rawRequest('wait', waitPayload, expectMs + 5000, 'wait');
          handleWaitOutcome(wres, i, stepElapsed(), stepRec);
        } catch (err) {
          if (err instanceof StepAbort) {
            if (err.info?.code === 'expect_failed' && risk !== 'external_effect' && s.on_fail === 'continue') {
              stepRec.status = 'failed';
              stepRec.tolerated = true;
              stepRec.expect = { ok: false, ms: Math.max(0, Math.round(err.info.expectMs ?? msSafe(err.info.stepMs))) };
              st.partial = true;
              st.warnings.push(`第 ${i} 步 expect 未满足（expect_failed）已按 on_fail:continue 容忍继续，请核对回帧`);
              continue;
            }
            throw err;
          }
          handleWaitCatch(err, i, stepElapsed);
        }
      }
    }

    // 全部步骤跑完（含全部 skipped / on_fail 容忍）
    const allSkipped = stepsOut.every((sr) => sr.status === 'skipped');
    const warnings = [...st.warnings];
    if (allSkipped) warnings.push('全部步骤均被 when 条件跳过（未执行任何动作）');
    for (const w of Array.isArray(pf.warnings) ? pf.warnings : []) {
      const msg = typeof w === 'string' ? w : w?.message;
      if (msg && !warnings.includes(msg)) warnings.push(scrub(msg, collectSecrets(args)));
    }
    return {
      payload: {
        ok: true,
        flow: safeName,
        version,
        risk,
        elapsed_ms: elapsedMs(),
        executed_actions: st.executedActions,
        partial: Boolean(st.partial),
        steps: stepsOut.map((sr) => ({ ...sr })),
        failed_step: null,
        warnings,
        post: null, // 统一填
      },
      preReject: false,
      succeeded: true,
    };
  };

  // wait 异常映射辅助（放在 runBody 外通过闭包提升定义：函数声明提升）
  function handleWaitCatch(err, stepIndex, stepElapsed) {
    if (isUserPausedError(err)) {
      syncBridgePause(err.message, 'panic');
      throw new StepAbort({ kind: 'paused', code: 'user_paused', stepIndex, message: err.message, paused: true, stepMs: stepElapsed() });
    }
    if (err?.code === 'interrupted') {
      syncBridgePause(err.message, 'panic');
      throw new StepAbort({ kind: 'interrupt', code: 'user_paused', stepIndex, message: err.message, reason: 'bridge_interrupted', paused: true, stepMs: stepElapsed() });
    }
    if (err?.code === 'cancelled') {
      throw new StepAbort({ kind: 'cancel', code: 'user_paused', stepIndex, message: 'wait 运行中被取消', reason: 'cancelled', stepMs: stepElapsed() });
    }
    if (isTimeoutError(err)) {
      throw new StepAbort({ kind: 'engine_timeout', code: 'engine_timeout', stepIndex, message: `wait 桥超时（engine_timeout）：${String(err?.message ?? '').slice(0, 80)}`, stepMs: stepElapsed() });
    }
    throw new StepAbort({ kind: 'wait_error', code: 'wait_error', stepIndex, message: `expect wait 错误（wait_error）：${String(err?.message ?? err).slice(0, 120)}`, stepMs: stepElapsed() });
  }

  function mapWaitCatch(err, stepIndex, stepElapsed) {
    handleWaitCatch(err, stepIndex, stepElapsed);
    return null;
  }

  function msSafe(v) {
    return Number.isFinite(Number(v)) ? Number(v) : 0;
  }

  function handleWaitOutcome(res, stepIndex, ms, stepRec) {
    if (isUserPausedResponse(res)) {
      syncBridgePause(res.error?.message ?? 'wait 中用户暂停', res.took_over ? 'took_over' : 'panic');
      throw new StepAbort({
        kind: 'paused', code: 'user_paused', stepIndex, message: res.error?.message ?? 'wait 中用户暂停',
        paused: true, tookOver: Boolean(res.took_over), stepMs: ms,
      });
    }
    const elapsedNum = Number(res?.elapsed_ms);
    if (res && res.ok !== false && res.timeout !== true && res.matched !== false) {
      stepRec.status = 'ok';
      stepRec.ms = ms;
      stepRec.expect = { ok: true, ms: Math.max(0, Math.round(Number.isFinite(elapsedNum) && elapsedNum >= 0 ? elapsedNum : ms)) };
      return;
    }
    const isTimeout = res?.timeout === true || res?.error?.code === 'timeout';
    if (isTimeout) {
      stepRec.expect = { ok: false, ms: Math.max(0, Math.round(ms)) };
      throw new StepAbort({
        kind: 'expect_failed', code: 'expect_failed', stepIndex, message: 'expect 未在预期时间内满足（expect_failed）', stepMs: ms, expectMs: ms, expectOk: false,
      });
    }
    stepRec.expect = { ok: false, ms: Math.max(0, Math.round(ms)) };
    throw new StepAbort({
      kind: 'wait_error', code: 'wait_error', stepIndex, message: `expect wait 返回错误（wait_error）：${String(res?.error?.code ?? 'engine_error')}`, stepMs: ms,
    });
  }

  let out;
  try {
    out = await runBody();
  } catch (e) {
    if (e instanceof StepAbort) {
      const info = e.info ?? {};
      if (info.kind === 'bad_args_engine') {
        out = {
          payload: rejection('bad_args', '引擎在动作前拒绝了参数（bad_args），未执行有效动作', PARAM_HINT, { action_code: 'bad_args' }),
          preReject: true,
        };
      } else {
        if (info.kind === 'paused' && !info.alreadyPaused) {
          syncBridgePause(info.message ?? '流程暂停', info.tookOver ? 'took_over' : 'panic');
        }
        out = { payload: makeFailurePayload(info), preReject: false, isRuntimeFailure: true };
      }
    } else {
      logger.error?.(`流程执行器未预期异常（已收敛 internal_error）：${String(e?.stack ?? e?.message ?? e)}`);
      out = {
        payload: makeFailurePayload({
          kind: 'internal_error', code: 'internal_error', stepIndex: currentStepIndex,
          message: `执行器内部异常（已安全收敛）：${String(e?.message ?? e).slice(0, 120)}`,
        }),
        isRuntimeFailure: true,
      };
    }
  }

  // 预拒绝分支（runBody 正常返回 preReject:true）也在这里统一收尾
  try {
    const ctxForImagesResolved = ctxForImages;
    if (out?.payload) {
      if (Array.isArray(out.payload.steps)) {
        out.payload.post = await buildPostObject();
        if (postPromiseAttachment) {
          // 回帧附件引用随规范值返回（可枚举，render 收到的是宿主快照后的副本，WeakMap 按原对象查不到）。
          out.payload.attachment = postPromiseAttachment;
          payloadAttachmentMap.set(out.payload, postPromiseAttachment);
        }
      }
      const context = {
        runId,
        sessionId: String(session ?? 'default'),
        paramsHash16,
        args,
        confirmMode: cm,
        confirmFirstN: cfn,
        askApproved: st.askApproved,
        manifestSha: opts.manifestSha ?? manifestSha8,
        ledgerRow: st.ledgerRow ?? opts.ledgerRow ?? null,
        confirmAuditOutcome: st.confirmAuditOutcome ?? (st.askApproved ? 'ask_approved' : (cm === 'auto' ? 'auto' : 'approved')),
      };
      if (typeof deps.applyOutcome === 'function') {
        const r = deps.applyOutcome({ payload: out.payload, context, manifest, flowName, wsKey, preReject: !Array.isArray(out.payload.steps) });
        if (r?.row) out.lastRow = r.row;
        if (r?.autoDisabled) out.autoDisabled = true;
      } else if (home && wsKey) {
        const r = applyFlowOutcome({ home, wsKey, manifest, payload: out.payload, context, config, now: nowFn, fsImpl, logger });
        if (r?.row) out.lastRow = r.row;
        if (r?.autoDisabled) out.autoDisabled = true;
      }
      if (out.payload.ok === true && !out.preReject) {
        noteFlowSuccess(bridge, agentKey, flowName, paramsHash16, nowFn());
      }
    }
  } catch (settleErr) {
    logger.warn?.(`流程收尾记账/回帧异常（不影响返回）：${String(settleErr?.message ?? settleErr)}`);
    if (out?.payload && Array.isArray(out.payload.steps) && !out.payload.footer) {
      out.payload.footer = formatFooter(flowName, version, opts.ledgerRow);
    }
  } finally {
    // 同步收尾：先删 run_id 相符的 inflight 文件 → 再移出 activeRuns → 最后释放 FlowTurnLock
    try {
      if (home && wsKey && (st.inflightTouched || st.activeRegistered)) {
        clearInflight(home, wsKey, runId, { fsImpl });
      }
    } catch (e) {
      logger.warn?.(`清理 inflight 异常：${String(e?.message ?? e)}`);
    }
    try {
      if (st.activeRegistered) {
        activeRuns.delete(runId);
        st.activeRegistered = false;
      }
    } catch {}
    try {
      st.lockRelease?.();
      st.lockRelease = null;
    } catch {}
  }

  // 0.4.0 的 lossless JSON 检查拒绝非枚举自有属性：原 __runId/__budget/__pin 无任何消费方，直接移除。
  return { payload: out.payload };
}
