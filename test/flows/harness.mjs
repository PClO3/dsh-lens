// dsh-lens · 流程工具测试共用夹具与运行器（仅供 test/flows*.mjs 使用，全离线）

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
export const FAKE_ENGINE = path.join(REPO_ROOT, 'test', 'fake-engine.mjs');
/** 仓库内自带的 schema 夹具目录（测试自包含）。 */
export const LOCAL_SCHEMA_DIR = path.join(TEST_DIR, 'schemas');

export const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lens-flows-test-'));
let seq = 0;

export function freshDir(label = 'd') {
  const dir = path.join(TMP_ROOT, `${label}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

process.on('exit', () => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // ignore
  }
});

export function edgeWindow(overrides = {}) {
  return {
    hwnd: 199406,
    title: '选课系统 · Microsoft Edge',
    class: 'Chrome_WidgetWin_1',
    pid: 4242,
    process: 'msedge',
    rect: { x: 31, y: 20, w: 2858, h: 1789 },
    visible: true,
    minimized: false,
    foreground: true,
    ...overrides,
  };
}

export function notepadWindow(overrides = {}) {
  return {
    hwnd: 2,
    title: '记事本',
    class: 'Notepad',
    pid: 5151,
    process: 'notepad',
    rect: { x: 100, y: 100, w: 800, h: 600 },
    visible: true,
    minimized: false,
    foreground: false,
    ...overrides,
  };
}

/** 基线合法 local_write 清单（附录B 0 节夹具风格，process 用 fake windows 可匹配的 msedge）。 */
export function baseManifest(overrides = {}) {
  const base = {
    name: 'demo',
    version: 1,
    description: '把备注文字填写到当前窗口的备注栏；当需要录入一段备注时用；不提交表单',
    example: { text: '你好' },
    risk: 'local_write',
    scenario: { title_contains: '选课系统', process: 'msedge' },
    params: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 1000 } },
      required: ['text'],
      additionalProperties: false,
    },
    timeout_ms: 30000,
    steps: [
      { do: { action: 'click', find: '备注 Notes' } },
      { do: { action: 'type', text: '{{text}}' } },
    ],
  };
  return { ...base, ...overrides };
}

export function externalManifest(overrides = {}) {
  return baseManifest({
    name: 'ext_demo',
    risk: 'external_effect',
    confirm_mode: 'every',
    ...overrides,
  });
}

export function readOnlyManifest(overrides = {}) {
  return {
    name: 'ready_check',
    version: 1,
    description: '确认当前窗口指定提示文字已出现；当只想确认界面就绪状态时用；不点击不输入',
    example: { marker: '就绪' },
    risk: 'read',
    scenario: { title_contains: '选课系统' },
    params: {
      type: 'object',
      properties: { marker: { type: 'string', minLength: 1, maxLength: 100 } },
      required: ['marker'],
      additionalProperties: false,
    },
    steps: [
      { when: { text: '{{marker}}', state: 'appear' }, expect: { text: '{{marker}}' }, expect_ms: 5000 },
      { when: { text: '加载中', state: 'gone' }, expect: { window_gone: '加载中' }, expect_ms: 1000 },
    ],
    ...overrides,
  };
}

export function flowsDir(workspace) {
  return path.join(workspace, '.lens', 'flows');
}

export function writeFlowFile(workspace, fileName, manifestOrText, subdir = '') {
  const dir = subdir ? path.join(flowsDir(workspace), subdir) : flowsDir(workspace);
  fs.mkdirSync(dir, { recursive: true });
  const text = typeof manifestOrText === 'string' ? manifestOrText : JSON.stringify(manifestOrText, null, 2);
  const p = path.join(dir, fileName);
  fs.writeFileSync(p, text, 'utf8');
  return p;
}

export function makeWorkingDirectory(workspaces) {
  return {
    get(session) {
      if (session && Object.prototype.hasOwnProperty.call(workspaces, session.id)) return workspaces[session.id];
      return workspaces['*'] ?? null;
    },
    async ensure(agent) {
      return this.get(agent?.session);
    },
  };
}

/**
 * 记录型 bridge 存根（单测执行器快路径用；与 EngineBridge 接口一致）。
 * handler(op, payload, ctxInfo) 可返回对象或 Promise，也可抛 Error / EngineError。
 */
export function makeStubBridge(handler, options = {}) {
  const calls = [];
  const state = {
    paused: Boolean(options.paused),
    pausedKind: options.pausedKind ?? 'panic',
    pausedReason: options.pausedReason ?? null,
    setPausedCalls: [],
    interruptCalls: [],
  };
  const bridge = {
    calls,
    state,
    pausedStatus() {
      return { paused: state.paused, kind: state.pausedKind, reason: state.pausedReason, at: state.pausedAt ?? 0 };
    },
    get paused() {
      return state.paused;
    },
    setPaused(paused, reason = null, kind = 'panic') {
      state.setPausedCalls.push({ paused, reason, kind });
      state.paused = Boolean(paused);
      state.pausedKind = kind;
      state.pausedReason = reason;
    },
    interrupt(reason = '用户急停', opts = {}) {
      state.interruptCalls.push({ reason, opts });
      return { interrupted: 0, op: null, killed: false };
    },
    async request(op, payload = {}, opts = {}) {
      const timeoutMs = typeof opts === 'number' ? opts : opts?.timeoutMs;
      const rec = { op, payload: structuredClone(payload), opts: typeof opts === 'object' ? { ...opts } : { timeoutMs }, timeoutMs, at: state.now ? state.now() : Date.now() };
      calls.push(rec);
      if (typeof handler !== 'function') {
        return defaultStubResponse(op, payload);
      }
      const res = await handler(op, payload, rec, bridge);
      if (res === undefined) return defaultStubResponse(op, payload);
      return res;
    },
  };
  return bridge;
}

let stubShotSeq = 100;

export function defaultStubResponse(op, payload, overrides = {}) {
  if (op === 'probe') {
    if (payload.kind === 'windows') {
      return { ok: true, windows: [edgeWindow(), notepadWindow()], count: 2, ...overrides };
    }
    if (payload.kind === 'find') {
      return { ok: true, query: payload.query, count: 1, matches: [{ text: payload.query, x: 100, y: 100, w: 50, h: 20 }], ...overrides };
    }
    return { ok: true, ...overrides };
  }
  if (op === 'see') {
    stubShotSeq += 1;
    return { ok: true, shot: stubShotSeq, image: null, texts: [], ...overrides };
  }
  if (op === 'act') {
    const act = payload.actions?.[0] ?? {};
    if (act.find === '不存在') {
      return { ok: true, results: [{ index: 0, action: act.action, ok: false, error: { code: 'not_found', message: `未找到「${act.find}」` } }], ...overrides };
    }
    if (act.find === '重复') {
      return { ok: true, results: [{ index: 0, action: act.action, ok: false, ambiguous: true, error: { code: 'not_found', message: '多命中', detail: { ambiguous: true } } }], ...overrides };
    }
    if (act.find === '顶层失败') {
      return { ok: false, results: [{ index: 0, action: act.action, ok: false, refused: true, error: { code: 'guard_blocked', message: '护栏拒绝' } }], ...overrides };
    }
    if (act.find === '外部拒绝') {
      return { ok: true, results: [{ index: 0, action: act.action, ok: false, error: { code: 'unsupported', message: '不支持' } }], ...overrides };
    }
    if (act.find === '输入阻塞') {
      return { ok: true, results: [{ index: 0, action: act.action, ok: false, error: { code: 'input_blocked', message: '注入被拦截', detail: { chunk: '机密正文XYZ前20字' } } }], ...overrides };
    }
    if (act.find === '定位失败') {
      return { ok: true, results: [{ index: 0, action: act.action, ok: false, error: { code: 'ocr_unavailable', message: 'OCR 不可用' } }], ...overrides };
    }
    stubShotSeq += 1;
    const post = {
      shot: stubShotSeq,
      image: null,
      texts: [{ text: `第${stubShotSeq}帧OCR` }],
      ...overrides.post,
    };
    return {
      ok: true,
      shot: stubShotSeq,
      results: [{ index: 0, action: act.action, ok: true, elapsed_ms: 5 }],
      post,
      ...overrides,
      ...(overrides.omitPost ? { post: undefined } : {}),
    };
  }
  if (op === 'wait') {
    if (payload.text === 'NEVER') {
      return { ok: false, timeout: true, polls: 3, elapsed_ms: payload.timeout_ms, error: { code: 'timeout', message: '等待超时' }, ...overrides };
    }
    return { ok: true, matched: true, polls: 2, elapsed_ms: 50, ...overrides };
  }
  return { ok: true, ...overrides };
}

export function makeHotkeysStub() {
  const calls = [];
  return {
    calls,
    syncFrozen(v) {
      calls.push(v);
    },
  };
}

export async function fileExists(p) {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function importMaybe(relPathFromRepo) {
  try {
    return await import(pathToFileURL(path.join(REPO_ROOT, relPathFromRepo)).href);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error?.message ?? '').includes(relPathFromRepo.replace(/\//g, '\\'))) {
      return null;
    }
    // Windows 路径斜杠兼容
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error?.message ?? '').includes(relPathFromRepo)) {
      return null;
    }
    throw error;
  }
}

/** 单条用例默认看门狗（毫秒）：防止某条用例挂死拖住整套；环境变量 CU_LENS_TEST_TIMEOUT_MS 可覆盖。 */
export const DEFAULT_TEST_TIMEOUT_MS = (() => {
  const v = Number(process.env.CU_LENS_TEST_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 120_000;
})();

function runWithTimeout(fn, ms, label) {
  if (!ms) return Promise.resolve().then(fn);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`测试超时（${ms}ms）：${label}`));
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve().then(fn).then(
      (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); },
      (error) => { if (settled) return; settled = true; clearTimeout(timer); reject(error); },
    );
  });
}

/** 创建测试运行器：收集所有 test(name, fn, opts)，最后统一顺序执行并统计。 */
export function createSuite() {
  const tests = [];
  const groups = [];
  let currentGroup = 'general';
  return {
    group(name) {
      currentGroup = name;
      groups.push(name);
    },
    test(name, fn, opts = {}) {
      const raw = opts?.timeoutMs ?? opts?.timeout;
      const timeoutMs = raw === 0 ? 0 : (typeof raw === 'number' && raw > 0 ? raw : undefined);
      tests.push({ group: currentGroup, name, fn, timeoutMs });
    },
    get tests() {
      return tests;
    },
    async run() {
      let pass = 0;
      let fail = 0;
      const results = [];
      const idSet = new Set();
      let idPass = 0;
      for (const t of tests) {
        const started = Date.now();
        try {
          await runWithTimeout(t.fn, t.timeoutMs === undefined ? DEFAULT_TEST_TIMEOUT_MS : t.timeoutMs, t.name);
          pass += 1;
          const m = /^\[([A-H]\d{2})\]/.exec(t.name);
          if (m) {
            if (idSet.has(m[1])) throw new Error(`用例 ID 重复：${m[1]}`);
            idSet.add(m[1]);
            idPass += 1;
          }
          results.push({ name: t.name, group: t.group, ok: true, ms: Date.now() - started, id: m?.[1] ?? null });
          console.log(`PASS ${t.name} (${Date.now() - started}ms)`);
        } catch (error) {
          fail += 1;
          const m = /^\[([A-H]\d{2})\]/.exec(t.name);
          if (m) idSet.add(m[1]);
          results.push({ name: t.name, group: t.group, ok: false, error: String(error?.stack ?? error), ms: Date.now() - started, id: m?.[1] ?? null });
          console.log(`FAIL ${t.name}`);
          console.log(error?.stack ?? String(error));
        }
      }
      return { pass, fail, total: tests.length, idCount: idSet.size, idPass, results };
    },
  };
}

export function assertHasErrorAt(errors, path, extraPredicate) {
  assert.ok(Array.isArray(errors), 'errors 应为数组');
  const found = errors.find((e) => e.path === path && (extraPredicate ? extraPredicate(e) : true));
  assert.ok(
    found,
    `期望 errors 含 path=${path}${extraPredicate ? '（满足附加条件）' : ''}\n实际 errors：${JSON.stringify(errors, null, 2).slice(0, 3000)}`,
  );
  return found;
}


/* ------------------------------------------------------------------ */
/* 迷你 JSON Schema 校验器（覆盖交接包 6 份 schema 用到的全部关键字）       */
/* ------------------------------------------------------------------ */

function pickSchemaDir() {
  return LOCAL_SCHEMA_DIR;
}
export const SCHEMA_DIR = pickSchemaDir();
let cachedSchemas = null;

export function loadSchemas() {
  if (cachedSchemas) return cachedSchemas;
  const map = new Map();
  for (const f of fs.readdirSync(SCHEMA_DIR)) {
    if (!f.endsWith('.json')) continue;
    const s = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, f), 'utf8'));
    const short = f.replace(/\.schema\.json$/, '');
    map.set(f, s);
    map.set(short, s);
  }
  cachedSchemas = map;
  return map;
}

function resolveSchemaRef(ref, rootSchema) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) throw new Error(`不支持的 $ref：${ref}`);
  const parts = ref.slice(1).split('/').filter(Boolean);
  let cur = rootSchema;
  for (const p of parts) {
    const key = p.replace(/~1/g, '/').replace(/~0/g, '~');
    cur = cur?.[key];
    if (cur === undefined) throw new Error(`$ref 无法解析：${ref}`);
  }
  return cur;
}

function typeMatches(value, type) {
  switch (type) {
    case 'object': return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'null': return value === null;
    default: return true;
  }
}

function validateNode(value, schema, rootSchema, pathLabel, errors) {
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    errors.push(`${pathLabel}: 不允许的值`);
    return;
  }
  if (!schema || typeof schema !== 'object') return;

  if (schema.$ref) {
    validateNode(value, resolveSchemaRef(schema.$ref, rootSchema), rootSchema, pathLabel, errors);
    return;
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errors.push(`${pathLabel}: 期望 const ${JSON.stringify(schema.const)}，实际 ${JSON.stringify(value)}`);
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((ev) => JSON.stringify(ev) === JSON.stringify(value))) {
    errors.push(`${pathLabel}: 不在 enum 内：${JSON.stringify(value)}`);
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(value, t))) {
      errors.push(`${pathLabel}: type 期望 ${types.join('|')}，实际 ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value} (${JSON.stringify(value)?.slice(0, 80)})`);
      return;
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) errors.push(`${pathLabel}: 长度 < minLength ${schema.minLength}`);
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) errors.push(`${pathLabel}: 长度 > maxLength ${schema.maxLength}`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) errors.push(`${pathLabel}: 不匹配 pattern ${schema.pattern}（值 ${value.slice(0, 40)}）`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${pathLabel}: < minimum ${schema.minimum}（值 ${value}）`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${pathLabel}: > maximum ${schema.maximum}（值 ${value}）`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${pathLabel}: items 数 ${value.length} < minItems ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${pathLabel}: items 数 ${value.length} > maxItems ${schema.maxItems}`);
    if (Array.isArray(schema.items)) {
      value.forEach((item, i) => {
        if (schema.items[i] !== undefined) validateNode(item, schema.items[i], rootSchema, `${pathLabel}[${i}]`, errors);
      });
    } else if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, i) => validateNode(item, schema.items, rootSchema, `${pathLabel}[${i}]`, errors));
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const req of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, req)) errors.push(`${pathLabel}: 缺必填键 ${req}`);
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        validateNode(v, props[k], rootSchema, `${pathLabel}.${k}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${pathLabel}: 含 additionalProperties:false 之外的键 ${k}`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateNode(v, schema.additionalProperties, rootSchema, `${pathLabel}.${k}`, errors);
      }
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const oks = schema.oneOf.map((sub) => {
      const subErr = [];
      validateNode(value, sub, rootSchema, pathLabel, subErr);
      return subErr.length === 0;
    });
    const count = oks.filter(Boolean).length;
    if (count !== 1) errors.push(`${pathLabel}: oneOf 命中数 ${count}（期望恰 1；分支命中=${JSON.stringify(oks)}）`);
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some((sub) => {
      const subErr = [];
      validateNode(value, sub, rootSchema, pathLabel, subErr);
      return subErr.length === 0;
    });
    if (!ok) errors.push(`${pathLabel}: anyOf 无一命中`);
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) validateNode(value, sub, rootSchema, pathLabel, errors);
  }
}

export function checkSchema(value, schemaOrName) {
  const schemas = loadSchemas();
  const schema = typeof schemaOrName === 'string' ? schemas.get(schemaOrName) : schemaOrName;
  assert.ok(schema, `找不到 schema：${schemaOrName}`);
  const errors = [];
  validateNode(value, schema, schema, '$', errors);
  return { valid: errors.length === 0, errors };
}

export function assertSchemaValid(value, schemaOrName, label = '') {
  const { valid, errors } = checkSchema(value, schemaOrName);
  assert.ok(valid, `${label || 'schema 校验'} 失败（${typeof schemaOrName === 'string' ? schemaOrName : 'schema'}）：\n  ${errors.join('\n  ')}\n值：${JSON.stringify(value)?.slice(0, 1500)}`);
  return true;
}

export function readAuditLines(home, wsKey) {
  const p = path.join(home, 'flows', `${wsKey}.audit.jsonl`);
  if (!fs.existsSync(p)) return [];
  const text = fs.readFileSync(p, 'utf8');
  const lines = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const obj = JSON.parse(line);
    assertSchemaValid(obj, 'flow_audit_line', '审计行');
    lines.push(obj);
  }
  return lines;
}

export function readLedgerValidated(home, wsKey) {
  const p = path.join(home, 'flows', `${wsKey}.json`);
  const raw = fs.readFileSync(p, 'utf8');
  const obj = JSON.parse(raw);
  assertSchemaValid(obj, 'flow_ledger', '账本');
  return obj;
}

/** 预置一份已审批 active（或指定状态）的 flow：写 flows/<name>.json + 账本 active 行 + _history 归档。 */
export async function seedApprovedFlow(opts) {
  const {
    home, workspace, manifest, fileName = `${manifest.name}.json`, rawText = null,
    state = 'active', confirmMode = null, confirmFirstN = null, now = Date.now(),
    extraRow = {}, writeHistory = true, writeLedger = true, historyReason = 'install',
  } = opts;
  const ledgerMod = await import(pathToFileURL(path.join(REPO_ROOT, 'lib', 'flowLedger.js')).href);
  const { sha256Hex, workspaceKeyFor } = await import(pathToFileURL(path.join(REPO_ROOT, 'lib', 'flowSchema.js')).href);
  const text = rawText !== null ? rawText : JSON.stringify(manifest, null, 2);
  const p = writeFlowFile(workspace, fileName, text);
  const bytes = fs.readFileSync(p);
  const sha256 = sha256Hex(bytes);
  const wsKey = workspaceKeyFor(workspace);
  const risk = manifest.risk ?? 'local_write';
  const isExternal = risk === 'external_effect';
  const cm = isExternal ? (confirmMode ?? manifest.confirm_mode ?? 'every') : null;
  const cfn = isExternal && cm === 'first_n' ? (confirmFirstN ?? manifest.confirm_first_n ?? 1) : null;
  const row = {
    ...ledgerMod.makeInitialRow({ version: manifest.version ?? 1, sha256, now, risk, confirmMode: cm, confirmFirstN: cfn, installedAt: now }),
    ...(cm ? {} : { confirm_mode: null, confirm_first_n: null }),
    state,
    ...(state === 'locked' && !extraRow.locked_at ? { locked_at: now } : {}),
    ...extraRow,
  };
  if (isExternal && cm === 'first_n' && row.confirm_first_n == null) row.confirm_first_n = cfn;
  const historyDir = path.join(workspace, '.lens', 'flows', '_history');
  if (writeHistory) {
    fs.mkdirSync(historyDir, { recursive: true });
    const hp = path.join(historyDir, `${manifest.name}@v${manifest.version ?? 1}.json`);
    if (!fs.existsSync(hp)) fs.writeFileSync(hp, bytes);
  }
  if (writeLedger) {
    const ledger = ledgerMod.readLedger(home, wsKey);
    if (!ledger.flows) ledger.flows = {};
    if (historyReason) {
      row.history = Array.isArray(extraRow.history) ? extraRow.history : [
        { version: manifest.version ?? 1, sha256, archived_at: now, reason: historyReason },
      ];
    }
    ledger.flows[manifest.name] = row;
    ledgerMod.writeLedgerAtomic(home, wsKey, ledger, { now });
    assertSchemaValid(ledgerMod.readLedger(home, wsKey), 'flow_ledger', 'seed 后账本');
  }
  return { filePath: p, bytes, sha256, wsKey, row };
}

export function makeSilentLogger() {
  const items = [];
  const push = (level) => (...args) => items.push({ level, args: args.map(String) });
  return {
    items,
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  };
}

/** 递归快照目录（相对 posix 路径 → {sha256, mtimeMs}），用于 H03/C04 零写入断言。 */
export function snapshotTree(rootDir) {
  const out = {};
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const name = typeof e === 'string' ? e : e.name;
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out[rel] = { sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'), mtimeMs: st.mtimeMs, size: st.size };
    }
  };
  walk(rootDir);
  return out;
}

export function diffSnapshots(before, after) {
  const changed = [];
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[k];
    const b = after[k];
    if (!a || !b || a.sha256 !== b.sha256 || a.mtimeMs !== b.mtimeMs) changed.push(k);
  }
  return changed.sort();
}
