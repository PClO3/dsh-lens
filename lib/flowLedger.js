// dsh-lens · 放权 2.0 流程工具通用框架 · 账本 / 信号 / 审计 / inflight / 归档 / 纯状态机 reducer
//
// 依据：定稿 §3.1、§5.4、§5.5、§6.6、§7.1、§7.4、§7.5 与附录 A §A3、§A4、§A5.2。
// 落盘对象严格保持各自 JSON Schema 的 additionalProperties:false（运行期标记一律挂 non-enumerable 属性）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { FLOW_NAME_RE, sha256Hex, sha256Hex16 } from './flowSchema.js';

export const DAY_MS = 86_400_000;
export const LEDGER_STATES = Object.freeze([
  'active', 'needs_reapproval', 'hidden', 'stale',
  'retire_recommended', 'disabled_failed', 'locked', 'retired',
]);
/** 互斥优先级（严 → 宽；retired 最高）。 */
export const STATE_PRIORITY = Object.freeze([
  'retired', 'locked', 'needs_reapproval', 'disabled_failed',
  'retire_recommended', 'stale', 'hidden', 'active',
]);

export const HISTORY_REASONS = Object.freeze(['install', 'reapprove', 'rollback', 'superseded']);
export const AUDIT_EVENTS = Object.freeze([
  'run', 'install', 'rollback', 'retire', 'auto_disable', 'confirm', 'host_ask', 'host_approval_denied',
]);

export const SIGNAL_TTL_MS = 14 * DAY_MS;
export const SIGNAL_MAX_ITEMS = 64;
export const SIGNAL_MAX_BYTES = 8 * 1024;
export const HISTORY_MAX_FILES = 32;
export const LEDGER_MAX_ENTRIES = 64;

const DEFAULT_THRESHOLDS = Object.freeze({
  flowFailThreshold: 3,
  flowExternalFailThreshold: 2,
  flowEnvUnstableThreshold: 5,
  flowHideDays: 14,
  flowStaleDays: 60,
  flowRetireDays: 90,
  flowAuditMaxBytes: 1_048_576,
  flowGateStaleThreshold: 3,
});

function cfgVal(config, key) {
  const v = config?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_THRESHOLDS[key];
}

function isObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isHex16(v) {
  return typeof v === 'string' && /^[0-9a-f]{16}$/.test(v);
}

function safeInt(v, fallback = 0) {
  return Number.isInteger(v) && v >= 0 ? v : fallback;
}

function jsonClone(v) {
  return JSON.parse(JSON.stringify(v));
}

let tmpSeq = 0;
function nextTmpPath(target) {
  tmpSeq += 1;
  return `${target}.tmp-${process.pid}-${tmpSeq}-${crypto.randomBytes(3).toString('hex')}`;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

function readJsonFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(stripBom(raw));
    return { ok: true, value: parsed };
  } catch (error) {
    return { ok: false, error: error?.code === 'ENOENT' ? 'ENOENT' : String(error?.message ?? error), code: error?.code };
  }
}

function isValidLedgerShape(obj) {
  return isObj(obj) && obj.schema === 1 && typeof obj.ws_key === 'string' && isObj(obj.flows);
}

function attachMeta(obj, meta) {
  Object.defineProperty(obj, '__meta', {
    value: meta,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return obj;
}

export function getLedgerMeta(ledger) {
  return ledger?.__meta ?? { source: 'main', corrupt: false };
}

export function flowsHomeDir(home) {
  return path.join(home, 'flows');
}

export function ledgerFilePath(home, wsKey) {
  return path.join(flowsHomeDir(home), `${wsKey}.json`);
}

export function auditFilePath(home, wsKey) {
  return path.join(flowsHomeDir(home), `${wsKey}.audit.jsonl`);
}

export function inflightFilePath(home, wsKey) {
  return path.join(flowsHomeDir(home), `inflight-${wsKey}.json`);
}

export function signalsFilePath(workspace) {
  return path.join(workspace, '.lens', 'flows', '_signals.json');
}

export function historyDirForWorkspace(workspace) {
  return path.join(workspace, '.lens', 'flows', '_history');
}

export function emptyLedger(wsKey, now = Date.now()) {
  return { schema: 1, ws_key: wsKey, updated_at: now, flows: {} };
}

export function makeInitialRow({ version = 1, sha256, now = Date.now(), risk = 'local_write', confirmMode = null, confirmFirstN = null, installedAt = null }) {
  const isExternal = risk === 'external_effect';
  const cm = isExternal ? (confirmMode ?? 'every') : null;
  return {
    state: 'active',
    version,
    approved_sha256: sha256,
    approved_at: now,
    installed_at: installedAt ?? now,
    confirm_mode: cm,
    confirm_first_n: isExternal && cm === 'first_n' ? (confirmFirstN ?? 1) : null,
    confirmed_runs: 0,
    runs: 0,
    ok: 0,
    fail: 0,
    gate_block: 0,
    paused_abort: 0,
    unknown: 0,
    trials: 0,
    consecutive_fail: 0,
    consecutive_gate_block: 0,
    env_fails: 0,
    unknown_count: 0,
    last_error: null,
    last_run_steps: 0,
    last_success: null,
    state_changed_at: now,
    history: [],
  };
}

/* ------------------------------------------------------------------ */
/* 账本读写（tmp + rename 原子替换，保留上一版有效 .bak；都坏 fail-closed） */
/* ------------------------------------------------------------------ */

export function readLedger(home, wsKey, options = {}) {
  const mainPath = ledgerFilePath(home, wsKey);
  const bakPath = `${mainPath}.bak`;
  const fsImpl = options.fsImpl ?? fs;

  const readOne = (p) => {
    try {
      const raw = fsImpl.readFileSync(p, 'utf8');
      const parsed = JSON.parse(stripBom(raw));
      if (isValidLedgerShape(parsed)) return { ok: true, value: parsed };
      return { ok: false, error: 'schema_mismatch' };
    } catch (error) {
      return { ok: false, error: error?.code === 'ENOENT' ? 'ENOENT' : String(error?.message ?? error), code: error?.code };
    }
  };

  const main = readOne(mainPath);
  if (main.ok) {
    const l = { ...main.value };
    return attachMeta(l, { source: 'main', corrupt: false, exists: true });
  }
  const bak = readOne(bakPath);
  if (bak.ok) {
    const l = { ...bak.value };
    return attachMeta(l, { source: 'bak', corrupt: false, exists: true, recoveredFromBak: true, mainError: main.error });
  }
  const mainMissing = main.code === 'ENOENT';
  const bakMissing = bak.code === 'ENOENT';
  const ledger = emptyLedger(wsKey, options.now ?? Date.now());
  if (mainMissing && bakMissing) {
    return attachMeta(ledger, { source: 'missing', corrupt: false, exists: false });
  }
  // 都坏（或一个不存在另一个损坏）：fail-closed，不覆盖、不删除现场文件
  return attachMeta(ledger, {
    source: 'corrupt',
    corrupt: true,
    exists: true,
    error: `账本与 .bak 均不可读（main: ${main.error ?? '无'}；bak: ${bak.error ?? '无'}）`,
  });
}

export function writeLedgerAtomic(home, wsKey, ledger, options = {}) {
  const fsImpl = options.fsImpl ?? fs;
  const dir = flowsHomeDir(home);
  const mainPath = ledgerFilePath(home, wsKey);
  const bakPath = `${mainPath}.bak`;
  const now = options.now ?? Date.now();
  const clean = {
    schema: 1,
    ws_key: wsKey,
    updated_at: now,
    flows: {},
  };
  const srcFlows = isObj(ledger?.flows) ? ledger.flows : {};
  const keys = Object.keys(srcFlows).slice(0, LEDGER_MAX_ENTRIES);
  for (const k of keys) {
    if (FLOW_NAME_RE.test(k) && isObj(srcFlows[k])) clean.flows[k] = jsonClone(srcFlows[k]);
  }
  clean.updated_at = now;

  let tmp = null;
  let bakTmp = null;
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    tmp = nextTmpPath(mainPath);
    fsImpl.writeFileSync(tmp, JSON.stringify(clean), 'utf8');
    if (typeof options.failAfterTmp === 'function') options.failAfterTmp(tmp);

    // 只有当前主文件本身是合法 JSON 账本时才把它复制进 .bak；主文件损坏时保留原 .bak 不被污染
    let mainOk = false;
    try {
      const cur = JSON.parse(stripBom(fsImpl.readFileSync(mainPath, 'utf8')));
      mainOk = isValidLedgerShape(cur);
    } catch {
      mainOk = false;
    }
    if (mainOk) {
      bakTmp = nextTmpPath(bakPath);
      fsImpl.copyFileSync(mainPath, bakTmp);
      fsImpl.renameSync(bakTmp, bakPath);
      bakTmp = null;
    }
    fsImpl.renameSync(tmp, mainPath);
    tmp = null;
    // 同步内存对象里的 updated_at（不改调用方引用其它字段）
    try {
      ledger.updated_at = now;
    } catch {}
    return { ok: true };
  } catch (error) {
    if (tmp) {
      try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    }
    if (bakTmp) {
      try { fsImpl.rmSync(bakTmp, { force: true }); } catch {}
    }
    options.logger?.warn?.(`流程账本原子写失败（保留旧主账本）：${String(error?.message ?? error)}`);
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/* ------------------------------------------------------------------ */
/* 信号（_signals.json）：≤64 条 / ≤8 KB / TTL 14 天 / 脱敏               */
/* ------------------------------------------------------------------ */

export function emptySignals(now = Date.now()) {
  return { schema: 1, updated_at: now, signals: [] };
}

function sanitizeSignalItem(item) {
  if (!isObj(item) || typeof item.fp !== 'string' || !/^[0-9a-f]{16}$/.test(item.fp)) return null;
  const skeleton = typeof item.skeleton === 'string' && item.skeleton.length > 0 ? item.skeleton.slice(0, 160) : '';
  if (!skeleton) return null;
  const actions = Array.isArray(item.actions) && item.actions.length > 0
    ? item.actions.filter((a) => typeof a === 'string' && a.length > 0).slice(0, 20).map((a) => a.slice(0, 24))
    : [];
  if (actions.length === 0) return null;
  const out = {
    fp: item.fp,
    skeleton,
    actions,
    count: Math.max(1, safeInt(item.count, 1)),
    sessions: safeInt(item.sessions, 0),
    first_at: safeInt(item.first_at, 0),
    last_at: safeInt(item.last_at, 0),
    ignored_count: safeInt(item.ignored_count, 0),
  };
  if (Number.isInteger(item.notified_at) && item.notified_at >= 0) out.notified_at = item.notified_at;
  if (Number.isInteger(item.muted_until) && item.muted_until >= 0) out.muted_until = item.muted_until;
  return out;
}

export function pruneSignals(signalsObj, now = Date.now()) {
  const list = Array.isArray(signalsObj?.signals) ? signalsObj.signals : [];
  const clean = [];
  for (const raw of list) {
    const item = sanitizeSignalItem(raw);
    if (!item) continue;
    if (item.last_at > 0 && now - item.last_at > SIGNAL_TTL_MS) continue; // TTL 14 天
    clean.push(item);
  }
  // 同 fp 去重（合并保留最新一条）
  const byFp = new Map();
  for (const item of clean) {
    const prev = byFp.get(item.fp);
    if (!prev || item.last_at >= prev.last_at) byFp.set(item.fp, item);
  }
  const sorted = [...byFp.values()].sort((a, b) => (b.last_at - a.last_at) || (b.count - a.count)).slice(0, SIGNAL_MAX_ITEMS);
  let signals = sorted;
  let out = { schema: 1, updated_at: now, signals };
  while (signals.length > 1 && Buffer.byteLength(JSON.stringify(out), 'utf8') > SIGNAL_MAX_BYTES) {
    signals = signals.slice(0, -1);
    out = { schema: 1, updated_at: now, signals };
  }
  return out;
}

export function readSignals(workspace, options = {}) {
  const now = options.now ?? Date.now();
  const p = signalsFilePath(workspace);
  const got = readJsonFile(p);
  if (!got.ok || !isObj(got.value) || got.value.schema !== 1 || !Array.isArray(got.value.signals)) {
    return emptySignals(now);
  }
  return pruneSignals(got.value, now);
}

export function writeSignalsAtomic(workspace, signalsObj, options = {}) {
  const fsImpl = options.fsImpl ?? fs;
  const now = options.now ?? Date.now();
  const pruned = pruneSignals(signalsObj, now);
  pruned.updated_at = now;
  const filePath = signalsFilePath(workspace);
  let tmp = null;
  try {
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
    tmp = nextTmpPath(filePath);
    fsImpl.writeFileSync(tmp, JSON.stringify(pruned), 'utf8');
    fsImpl.renameSync(tmp, filePath);
    tmp = null;
    if (isObj(signalsObj)) {
      try { signalsObj.signals = pruned.signals; signalsObj.updated_at = now; } catch {}
    }
    return { ok: true, signals: pruned };
  } catch (error) {
    if (tmp) {
      try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    }
    options.logger?.warn?.(`流程信号写入失败（不阻断主流程）：${String(error?.message ?? error)}`);
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/* ------------------------------------------------------------------ */
/* 插件 flow 审计 JSONL（append-only，>阈值轮转，写失败不阻断）             */
/* ------------------------------------------------------------------ */

const FLOW_EVENT_KEYS = [
  'ts', 'run_id', 'session_id', 'flow', 'version', 'sha8', 'event', 'risk', 'confirm_mode',
  'steps_total', 'steps_done', 'failed_step_i', 'outcome', 'error_code', 'paused', 'took_over',
  'elapsed_ms', 'params',
];

function newRunId() {
  return `r-${crypto.randomBytes(8).toString('hex')}`;
}

function safeFlowName(v) {
  return typeof v === 'string' && FLOW_NAME_RE.test(v) ? v : 'unknown';
}

export function sanitizeAuditRow(row) {
  const src = isObj(row) ? row : {};
  const ts = safeInt(src.ts, Date.now());
  if (src.event === 'host_ask' || src.event === 'host_approval_denied') {
    const cm = src.confirm_mode === null || src.confirm_mode === undefined
      ? null
      : (['every', 'first_n', 'auto'].includes(src.confirm_mode) ? src.confirm_mode : null);
    const risk = ['read', 'local_write', 'external_effect'].includes(src.risk) ? src.risk : 'local_write';
    const action = ['install', 'rollback', 'retire', 'run'].includes(src.action) ? src.action : 'run';
    // 7 键简式（run_id 恒存在为新生的字符串；不含 reason/params/steps 等任何其它键）
    return {
      ts,
      run_id: typeof src.run_id === 'string' && src.run_id.length > 0 ? src.run_id : newRunId(),
      flow: safeFlowName(src.flow),
      event: src.event,
      risk,
      confirm_mode: cm,
      action,
    };
  }
  const event = AUDIT_EVENTS.includes(src.event) ? src.event : 'run';
  const out = { ts, flow: safeFlowName(src.flow), event };
  for (const k of FLOW_EVENT_KEYS) {
    if (k === 'ts' || k === 'flow' || k === 'event') continue;
    if (src[k] === undefined) continue;
    if (k === 'params') {
      if (!isObj(src.params)) continue;
      const p = {};
      for (const [pk, pv] of Object.entries(src.params)) {
        if (!isObj(pv)) continue;
        p[pk] = { len: safeInt(pv.len, 0), sha8: isHex16(pv.sha8) ? pv.sha8 : sha256Hex16(String(pv.sha8 ?? '')) };
      }
      out.params = p;
      continue;
    }
    if (k === 'version' || k === 'steps_total' || k === 'steps_done' || k === 'failed_step_i' || k === 'elapsed_ms') {
      out[k] = Number.isInteger(src[k]) && src[k] >= 0 ? src[k] : null;
    } else if (k === 'paused' || k === 'took_over') {
      out[k] = typeof src[k] === 'boolean' ? src[k] : null;
    } else if (k === 'sha8') {
      out[k] = isHex16(src[k]) ? src[k] : null;
    } else {
      out[k] = src[k] === null ? null : String(src[k]);
    }
  }
  return out;
}

export function appendAudit(home, wsKey, row, options = {}) {
  const fsImpl = options.fsImpl ?? fs;
  const maxBytes = options.maxBytes ?? cfgVal(options.config, 'flowAuditMaxBytes');
  const filePath = auditFilePath(home, wsKey);
  try {
    const cleanRow = sanitizeAuditRow(row);
    const line = `${JSON.stringify(cleanRow)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
    let existingSize = 0;
    try {
      existingSize = fsImpl.statSync(filePath).size;
    } catch {
      existingSize = 0;
    }
    if (existingSize > 0 && (existingSize >= maxBytes || existingSize + lineBytes > maxBytes)) {
      const rotated = `${filePath}.1`;
      try {
        fsImpl.rmSync(rotated, { force: true });
        fsImpl.renameSync(filePath, rotated);
      } catch (rotErr) {
        options.logger?.warn?.(`流程审计轮转失败（继续追加）：${String(rotErr?.message ?? rotErr)}`);
      }
    }
    fsImpl.appendFileSync(filePath, line, 'utf8');
    return { ok: true };
  } catch (error) {
    options.logger?.warn?.(`流程审计追加失败（不阻断运行）：${String(error?.message ?? error)}`);
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/* ------------------------------------------------------------------ */
/* inflight（D6：同步原子成对操作，由调用方在同一次同步段内串行调用）        */
/* ------------------------------------------------------------------ */

export function readInflight(home, wsKey) {
  const got = readJsonFile(inflightFilePath(home, wsKey));
  if (!got.ok || !isObj(got.value)) return null;
  const d = got.value;
  if (typeof d.run_id !== 'string' || typeof d.flow !== 'string') return null;
  return d;
}

export function writeInflightAtomic(home, wsKey, data, options = {}) {
  const fsImpl = options.fsImpl ?? fs;
  const filePath = inflightFilePath(home, wsKey);
  const payload = {
    run_id: String(data.run_id),
    ws_key: String(wsKey),
    flow: String(data.flow),
    version: Number.isInteger(data.version) ? data.version : 1,
    params_sha8: isHex16(data.params_sha8) ? data.params_sha8 : sha256Hex16(String(data.params_sha8 ?? '')),
    started_at: safeInt(data.started_at, Date.now()),
  };
  if (Number.isInteger(data.pid) && data.pid >= 1) payload.pid = data.pid;
  let tmp = null;
  try {
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
    tmp = nextTmpPath(filePath);
    fsImpl.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fsImpl.renameSync(tmp, filePath);
    tmp = null;
    return { ok: true, data: payload };
  } catch (error) {
    if (tmp) {
      try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    }
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** 仅当文件内 run_id 与传入 runId 相符才删除文件；不同则绝不误删。 */
export function clearInflight(home, wsKey, runId, options = {}) {
  const fsImpl = options.fsImpl ?? fs;
  const filePath = inflightFilePath(home, wsKey);
  const cur = readInflight(home, wsKey);
  if (!cur) return { removed: false, reason: 'absent' };
  if (runId !== undefined && runId !== null && cur.run_id !== runId) {
    return { removed: false, reason: 'run_id_mismatch', current_run_id: cur.run_id };
  }
  try {
    fsImpl.rmSync(filePath, { force: true });
    return { removed: true };
  } catch (error) {
    return { removed: false, error: String(error?.message ?? error) };
  }
}

/* ------------------------------------------------------------------ */
/* 历史归档（_history 全局 ≤32；仅新建且满 32 才 history_full）             */
/* ------------------------------------------------------------------ */

function listArchiveFiles(historyDir) {
  try {
    return fs.readdirSync(historyDir, { withFileTypes: true })
      .filter((e) => (typeof e === 'string' ? true : e.isFile()) && (typeof e === 'string' ? e : e.name).endsWith('.json'))
      .map((e) => (typeof e === 'string' ? e : e.name));
  } catch {
    return [];
  }
}

export function maxHistoryVersionForFlow(historyDir, ledgerRow, name) {
  let maxV = ledgerRow?.version ?? 0;
  for (const h of Array.isArray(ledgerRow?.history) ? ledgerRow.history : []) {
    if (Number.isInteger(h?.version) && h.version > maxV) maxV = h.version;
  }
  const re = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@v(\\d+)(?:-\\d+)?\\.json$`);
  for (const f of listArchiveFiles(historyDir)) {
    const m = re.exec(f);
    if (m) {
      const v = Number(m[1]);
      if (v > maxV) maxV = v;
    }
  }
  return maxV;
}

/** 预检归档计划（零写入）：判断是否可复用已有归档、是否需新建、是否触发 history_full。 */
export function inspectArchive(historyDir, name, version, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
  const sha = sha256Hex(buf);
  const files = listArchiveFiles(historyDir);
  const escName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escName}@v${version}(?:-\\d+)?\\.json$`);
  const candidates = files.filter((f) => re.test(f));
  for (const f of candidates) {
    try {
      const existingBytes = fs.readFileSync(path.join(historyDir, f));
      if (sha256Hex(existingBytes) === sha) {
        return {
          reusable: true, needCreate: false, full: false,
          existingFileName: f, existingPath: path.join(historyDir, f),
          sha256: sha, count: files.length,
        };
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  // 计算目标新文件名
  let targetName = `${name}@v${version}.json`;
  if (files.includes(targetName)) {
    let idx = 2;
    while (files.includes(`${name}@v${version}-${idx}.json`)) idx += 1;
    targetName = `${name}@v${version}-${idx}.json`;
  }
  return {
    reusable: false,
    needCreate: true,
    full: files.length >= HISTORY_MAX_FILES,
    targetFileName: targetName,
    targetPath: path.join(historyDir, targetName),
    sha256: sha,
    count: files.length,
  };
}

export function archiveApproved(historyDir, name, version, bytes, options = {}) {
  const plan = inspectArchive(historyDir, name, version, bytes);
  if (!plan.needCreate) {
    return { ok: true, skipped: true, created: false, fileName: plan.existingFileName, path: plan.existingPath, sha256: plan.sha256, count: plan.count };
  }
  if (plan.full) {
    return {
      ok: false, skipped: false, created: false, code: 'history_full',
      error: { code: 'history_full', message: `_history 已达 ${HISTORY_MAX_FILES} 个归档上限（当前 ${plan.count} 个）`, hint: '请清理旧 _history 归档文件后再试（插件不自动删历史）' },
    };
  }
  const fsImpl = options.fsImpl ?? fs;
  let tmp = null;
  try {
    fsImpl.mkdirSync(historyDir, { recursive: true });
    const target = plan.targetPath;
    tmp = nextTmpPath(target);
    fsImpl.writeFileSync(tmp, Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8'));
    fsImpl.renameSync(tmp, target);
    tmp = null;
    return { ok: true, skipped: false, created: true, fileName: plan.targetFileName, path: target, sha256: plan.sha256, count: plan.count + 1 };
  } catch (error) {
    if (tmp) {
      try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    }
    return { ok: false, code: 'internal_error', error: { code: 'internal_error', message: `归档写入失败：${String(error?.message ?? error)}`, hint: '检查 _history 目录权限后重试' } };
  }
}

/* ------------------------------------------------------------------ */
/* 状态机：纯时钟迁移 + 互斥优先级 + 纯 reducer（注入 now，不碰 IO）        */
/* ------------------------------------------------------------------ */

function priorityRank(state) {
  const idx = STATE_PRIORITY.indexOf(state);
  return idx < 0 ? STATE_PRIORITY.length : idx;
}

function isStateLooser(a, b) {
  // a 比 b 宽（rank 更大）
  return priorityRank(a) > priorityRank(b);
}

export function isUnstableLabel(row, config = {}) {
  const threshold = cfgVal(config, 'flowEnvUnstableThreshold');
  return (row?.env_fails ?? 0) >= threshold && row?.state === 'active';
}

/** 按状态优先级在候选集合里取最严一档。 */
export function pickStrictestState(states) {
  let best = 'active';
  for (const s of states) {
    if (s && STATE_PRIORITY.includes(s) && priorityRank(s) < priorityRank(best)) best = s;
  }
  return best;
}

export function applyClock(row, now, config = {}) {
  if (!isObj(row)) return row;
  const out = { ...row };
  if (!['active', 'hidden', 'stale'].includes(row.state)) return out;
  const hideDays = cfgVal(config, 'flowHideDays');
  const staleDays = cfgVal(config, 'flowStaleDays');
  const retireDays = cfgVal(config, 'flowRetireDays');

  const okAnchor = Number.isFinite(row.last_ok_at) ? row.last_ok_at : row.installed_at;
  const useAnchor = Number.isFinite(row.last_used_at) ? row.last_used_at : row.installed_at;
  const hideAge = Number.isFinite(okAnchor) ? now - okAnchor : 0;
  const useAge = Number.isFinite(useAnchor) ? now - useAnchor : 0;

  const matched = [];
  if (useAge >= retireDays * DAY_MS) matched.push('retire_recommended');
  if (useAge >= staleDays * DAY_MS) matched.push('stale');
  if (hideAge >= hideDays * DAY_MS) matched.push('hidden');

  // 时钟迁移单调向更严档（active → hidden → stale → retire_recommended），不因锚点新鲜自动降档
  const nextState = pickStrictestState([row.state, ...matched]);
  if (nextState !== row.state) {
    out.state = nextState;
    out.state_changed_at = now;
  }
  return out;
}

/**
 * 互斥优先级派生：按候选布尔条件裁决当前最严状态（A3 / E06 ④）。
 * row 上可传 { retired, locked, needs_reapproval, disabled_failed, retire_recommended, stale, hidden } 布尔标志；
 * 不传标志时退化为按 row.state 与 STATE_PRIORITY 裁决时间档。
 */
export function settleNextState(row, config = {}, now = Date.now()) {
  if (!isObj(row)) return 'active';
  if (row.flags && typeof row.flags === 'object') {
    const f = row.flags;
    const cand = [];
    if (f.retired) cand.push('retired');
    if (f.locked) cand.push('locked');
    if (f.needs_reapproval) cand.push('needs_reapproval');
    if (f.disabled_failed) cand.push('disabled_failed');
    if (f.retire_recommended) cand.push('retire_recommended');
    if (f.stale) cand.push('stale');
    if (f.hidden) cand.push('hidden');
    cand.push('active');
    return pickStrictestState(cand);
  }
  if (['retired', 'locked', 'needs_reapproval', 'disabled_failed'].includes(row.state)) return row.state;
  const clocked = applyClock(row, now, config);
  const candidates = [clocked.state, row.state].filter(Boolean);
  // 若 row.state 是 retire_recommended 而时钟未到更高档，仍保留更严档（单调方向）
  return pickStrictestState(candidates);
}

export function deriveDisplayStatus(row, config = {}, now = Date.now()) {
  const state = isObj(row?.flags) ? settleNextState(row, config, now) : row?.state ?? 'active';
  return {
    state,
    unstable: state === 'active' && isUnstableLabel({ ...row, state }, config),
  };
}

function eventType(event) {
  if (typeof event === 'string') return event;
  if (isObj(event)) return event.type ?? event.event ?? event.kind ?? '';
  return '';
}

function failThresholdFor(row, config, event) {
  if (Number.isInteger(event?.failThreshold) && event.failThreshold > 0) return event.failThreshold;
  const external = event?.risk === 'external_effect' || row?.confirm_mode != null || event?.external === true;
  return external ? cfgVal(config, 'flowExternalFailThreshold') : cfgVal(config, 'flowFailThreshold');
}

function normalizeHistoryEntry(h, now) {
  return {
    version: h.version,
    sha256: h.sha256,
    archived_at: now,
    reason: HISTORY_REASONS.includes(h.reason) ? h.reason : 'install',
  };
}

/**
 * 纯 reducer（不 mutate 输入 row，返回新 row）。
 * 支持 A5.2 事件名（字符串或 {type, ...}），now 注入时钟；config 可选第 4 参（不传用默认阈值）。
 */
export function reduce(row, event, now = Date.now(), config = {}) {
  const r = { ...row };
  if (Array.isArray(row?.history)) r.history = row.history.map((h) => ({ ...h }));
  if (isObj(row?.last_error)) r.last_error = { ...row.last_error };
  if (isObj(row?.last_success)) r.last_success = { ...row.last_success };
  const cfg = { ...DEFAULT_THRESHOLDS, ...(config ?? {}), ...(isObj(event?.config) ? event.config : {}) };
  const type = eventType(event);
  const ev = typeof event === 'string' ? {} : event;
  let autoDisabled = false;
  let becameStale = false;

  const touchUsed = () => { r.last_used_at = now; };
  const setLastError = (code, step) => {
    r.last_error = { code: String(code ?? 'unknown'), step: Number.isInteger(step) && step >= 0 ? step : 0, at: now };
  };
  const syncFail = () => { r.fail = Math.max(0, (r.runs ?? 0) - (r.ok ?? 0)); };
  const checkFailDisable = () => {
    const th = failThresholdFor(r, cfg, ev);
    if ((r.consecutive_fail ?? 0) >= th && r.state !== 'locked' && r.state !== 'retired') {
      if (r.state !== 'disabled_failed') autoDisabled = true;
      r.state = 'disabled_failed';
      r.state_changed_at = now;
    }
  };

  switch (type) {
    case 'run_ok':
    case 'ok': {
      r.runs = (r.runs ?? 0) + 1;
      r.ok = (r.ok ?? 0) + 1;
      syncFail();
      r.consecutive_fail = 0;
      r.consecutive_gate_block = 0;
      r.env_fails = 0;
      touchUsed();
      r.last_ok_at = now;
      r.last_error = null;
      if (Number.isInteger(ev.steps_done)) r.last_run_steps = ev.steps_done;
      if (ev.last_success && isHex16(ev.last_success.hash)) {
        r.last_success = { hash: ev.last_success.hash, at: now };
      } else if (ev.hash && isHex16(ev.hash) && (ev.risk === 'external_effect' || r.confirm_mode != null)) {
        r.last_success = { hash: ev.hash, at: now };
      }
      // 只有「经 ask 批准且本次 outcome=ok」才 +1（auto/已达 N 免 ask 或失败都不消耗 N）
      if (r.confirm_mode === 'first_n' && ev.askApproved === true) {
        r.confirmed_runs = (r.confirmed_runs ?? 0) + 1;
      }
      // 成功不解除 unknown 锁（locked/retired 保持原状态）；其余回到 active（刚刷新时钟锚点）
      if (r.state !== 'locked' && r.state !== 'retired') {
        if (r.state !== 'active') r.state_changed_at = now;
        r.state = 'active';
        r.stale_reason = null;
      }
      break;
    }
    case 'run_action_failed_flow': {
      r.runs = (r.runs ?? 0) + 1;
      syncFail();
      r.consecutive_fail = (r.consecutive_fail ?? 0) + 1;
      touchUsed();
      setLastError(ev.code ?? 'action_failed', ev.step);
      checkFailDisable();
      break;
    }
    case 'run_action_failed_env':
    case 'run_env_fail': {
      r.runs = (r.runs ?? 0) + 1;
      syncFail();
      r.env_fails = (r.env_fails ?? 0) + 1;
      touchUsed();
      setLastError(ev.code ?? 'action_failed', ev.step);
      break;
    }
    case 'run_expect_failed': {
      r.runs = (r.runs ?? 0) + 1;
      syncFail();
      r.consecutive_fail = (r.consecutive_fail ?? 0) + 1;
      touchUsed();
      setLastError(ev.code ?? 'expect_failed', ev.step);
      checkFailDisable();
      break;
    }
    case 'run_scope_block': {
      r.runs = (r.runs ?? 0) + 1;
      syncFail();
      r.gate_block = (r.gate_block ?? 0) + 1;
      r.env_fails = (r.env_fails ?? 0) + 1;
      r.consecutive_gate_block = (r.consecutive_gate_block ?? 0) + 1;
      touchUsed();
      setLastError(ev.code ?? 'scope_not_found', ev.step);
      const external = ev.risk === 'external_effect' || ev.external === true || r.confirm_mode != null;
      if (external && r.consecutive_gate_block >= (cfg.flowGateStaleThreshold ?? 3) && r.state !== 'locked' && r.state !== 'retired') {
        r.state = 'stale';
        r.stale_reason = 'gate_block';
        r.state_changed_at = now;
        becameStale = true;
      }
      break;
    }
    case 'run_paused_abort': {
      r.runs = (r.runs ?? 0) + 1;
      syncFail();
      r.paused_abort = (r.paused_abort ?? 0) + 1;
      touchUsed();
      if (Number.isInteger(ev.steps_done)) r.last_run_steps = ev.steps_done;
      break;
    }
    case 'run_busy_rejected': {
      r.paused_abort = (r.paused_abort ?? 0) + 1;
      break;
    }
    case 'run_unknown': {
      r.runs = (r.runs ?? 0) + 1;
      syncFail();
      r.unknown = (r.unknown ?? 0) + 1;
      r.unknown_count = (r.unknown_count ?? 0) + 1;
      touchUsed();
      setLastError(ev.code ?? ev.rootCode ?? 'unknown', ev.step);
      r.state = 'locked';
      r.locked_at = now;
      r.locked_reason = 'unknown';
      r.state_changed_at = now;
      break;
    }
    case 'run_inflight_legacy': {
      r.state = 'locked';
      r.locked_at = now;
      r.locked_reason = 'inflight';
      r.state_changed_at = now;
      break;
    }
    case 'run_rejected': {
      const code = ev.code ?? '';
      if (['flow_hash_changed', 'not_approved', 'manifest_missing'].includes(code)) {
        if (!['retired', 'locked'].includes(r.state)) {
          r.state = 'needs_reapproval';
          r.state_changed_at = now;
        }
      }
      break;
    }
    case 'run_rejected_no_count':
      // 明确不计数也不迁移时钟/状态（bad_args 等执行前参数拒绝）
      break;
    case 'install':
    case 'reapprove': {
      const risk = ev.risk ?? 'local_write';
      const cm = risk === 'external_effect' ? (ev.confirm_mode ?? 'every') : null;
      r.state = 'active';
      r.version = ev.version ?? r.version ?? 1;
      r.approved_sha256 = ev.sha256 ?? ev.approved_sha256 ?? r.approved_sha256;
      r.approved_at = now;
      // install（含就地重新审批）按 T2/T11 恢复 active 并重新起算时钟锚点（不伪造成功时间，删可选锚点回退到 installed_at=now）
      r.installed_at = now;
      delete r.last_ok_at;
      delete r.last_used_at;
      r.state_changed_at = now;
      r.confirm_mode = cm;
      r.confirm_first_n = cm === 'first_n' ? (ev.confirm_first_n ?? 1) : null;
      r.confirmed_runs = 0;
      r.consecutive_fail = 0;
      r.consecutive_gate_block = 0;
      r.env_fails = 0;
      r.last_error = null;
      delete r.locked_at;
      r.locked_reason = null;
      r.stale_reason = null;
      if (ev.historyEntry) {
        r.history = [...(r.history ?? []), normalizeHistoryEntry(ev.historyEntry, now)];
      }
      break;
    }
    case 'rollback': {
      const risk = ev.risk ?? (r.confirm_mode != null ? 'external_effect' : 'local_write');
      r.version = ev.version ?? r.version;
      r.approved_sha256 = ev.sha256 ?? ev.approved_sha256 ?? r.approved_sha256;
      r.approved_at = now;
      r.state_changed_at = now;
      const wantUnlock = ev.unlock === true;
      const wasLocked = r.state === 'locked';
      if (wasLocked && !wantUnlock) {
        r.state = 'locked';
      } else {
        r.state = 'active';
        delete r.locked_at;
        r.locked_reason = null;
        r.stale_reason = null;
      }
      const cm = risk === 'external_effect' ? (ev.confirm_mode ?? 'every') : null;
      r.confirm_mode = cm;
      r.confirm_first_n = cm === 'first_n' ? (ev.confirm_first_n ?? 1) : null;
      r.confirmed_runs = 0;
      r.consecutive_fail = 0;
      r.consecutive_gate_block = 0;
      r.env_fails = 0;
      if (ev.historyEntry) {
        r.history = [...(r.history ?? []), normalizeHistoryEntry(ev.historyEntry, now)];
      }
      break;
    }
    case 'retire': {
      r.state = 'retired';
      r.retired_at = now;
      r.state_changed_at = now;
      break;
    }
    case 'auto_disable': {
      r.state = 'disabled_failed';
      r.state_changed_at = now;
      autoDisabled = true;
      break;
    }
    case 'time_expire': {
      const clocked = applyClock(r, now, cfg);
      return attachReduceInfo(clocked, { stateChanged: clocked.state !== r.state });
    }
    case 'needs_reapproval': {
      if (!['retired', 'locked'].includes(r.state)) {
        r.state = 'needs_reapproval';
        r.state_changed_at = now;
      }
      break;
    }
    default: {
      // 未知事件不改动计数，按时钟与优先级落一遍
      const clocked = applyClock(r, now, cfg);
      return attachReduceInfo(clocked, { stateChanged: clocked.state !== r.state });
    }
  }

  // 互斥优先级终检（retired / locked / needs_reapproval / disabled_failed 不被普通迁移意外覆盖）
  if (row.state === 'retired' && !['retire', 'install', 'reapprove', 'rollback'].includes(type)) {
    r.state = 'retired';
  } else if (row.state === 'locked' && type !== 'run_unknown' && type !== 'run_inflight_legacy'
    && !['install', 'reapprove', 'retire'].includes(type) && !(type === 'rollback' && ev.unlock === true)) {
    r.state = 'locked';
  }
  return attachReduceInfo(r, { autoDisabled, becameStale });
}

function attachReduceInfo(row, info) {
  Object.defineProperty(row, '__info', {
    value: info,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return row;
}

export function getReduceInfo(row) {
  return row?.__info ?? {};
}

/** 把 run payload 的结局映射成 reducer 事件（flowExec 与 manager 共用同一映射，保证口径唯一）。 */
export function eventForRunResult(payload, context = {}) {
  const risk = payload.risk ?? context.risk ?? 'local_write';
  const external = risk === 'external_effect';
  const code = payload.error?.code ?? null;
  const failedStepI = payload.failed_step?.i ?? 0;
  const stepsDone = payload.steps?.filter((s) => s.status === 'ok').length ?? 0;

  if (payload.ok === true) {
    return {
      type: 'run_ok',
      risk,
      external,
      steps_done: stepsDone,
      askApproved: context.askApproved === true,
      hash: context.paramsHash,
    };
  }
  // 执行前拒绝最小形状（无 steps 数组）：runs/ok/fail 均不变
  if (!Array.isArray(payload.steps)) {
    if (code === 'busy') return { type: 'run_busy_rejected', risk, external };
    return { type: 'run_rejected', code: code ?? '', risk, external };
  }
  if (context.inflightLegacy) return { type: 'run_inflight_legacy', risk, external };
  if (payload.unknown === true) {
    return { type: 'run_unknown', code, step: failedStepI, risk, external };
  }
  if (code === 'user_paused' || code === 'interrupted' || code === 'cancelled') {
    return { type: 'run_paused_abort', code, step: failedStepI, risk, external, steps_done: stepsDone };
  }
  if (code === 'scope_not_found' || code === 'scope_not_foreground' || code === 'scope_mismatch') {
    return { type: 'run_scope_block', code, step: failedStepI, risk, external };
  }
  if (code === 'expect_failed') {
    return { type: 'run_expect_failed', code, step: failedStepI, risk, external };
  }
  if (code === 'action_failed') {
    const ac = payload.failed_step?.action_code ?? '';
    if (external) {
      // 到达这里的 action_failed 都是未进 unknown 的（flowExec 已判定注入前拒绝且 executed==0、未发在途不明 act）
      if (ac === 'not_found' || ac === 'ambiguous') return { type: 'run_action_failed_flow', code, actionCode: ac, step: failedStepI, risk, external };
      if (ac === 'bad_args') return { type: 'run_rejected_no_count', code, step: failedStepI, risk, external };
      return { type: 'run_action_failed_env', code, actionCode: ac, step: failedStepI, risk, external };
    }
    if (ac === 'not_found' || ac === 'ambiguous') return { type: 'run_action_failed_flow', code, actionCode: ac, step: failedStepI, risk, external };
    return { type: 'run_action_failed_env', code, actionCode: ac, step: failedStepI, risk, external };
  }
  if (code === 'bad_args') {
    return { type: 'run_rejected_no_count', code, step: failedStepI, risk, external };
  }
  if (code === 'internal_error' && (payload.executed_actions ?? 0) === 0) {
    return { type: 'run_env_fail', code, step: failedStepI, risk, external };
  }
  return { type: 'run_env_fail', code: code ?? 'engine_error', step: failedStepI, risk, external };
}
