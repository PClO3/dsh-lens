// dsh-lens · 设置面板（Node 层）自测：设置存储 / 授权门 / HTTP 接口 / 规则段 / 打字 pace / 客户端 bundle
//
// 运行：node test/settings.test.mjs
// 末行固定输出：RESULT settings pass=N fail=M；有失败时退出码 1。
// 全离线：假引擎（test/fake-engine.mjs）+ mock host，不联网、不动真实键鼠。

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import * as plugin from '../index.js';
import { DEFAULTS, normalizeConfig } from '../lib/config.js';
import {
  AUTH_PROMPT_SCRIPT_PATH,
  MAX_RULES_CHARS,
  SETTINGS_DEFAULTS,
  SETTINGS_ROUTE_PATH,
  TOOL_AUTH_VALUES,
  applyDefaultTypingPace,
  buildToolAskDecision,
  buildTopmostPromptPayload,
  classifyToolAskRequest,
  createSettingsHandler,
  createSettingsStore,
  createTopmostPrompt,
  defaultTypePace,
  describeLensToolCall,
  installSettingsRoutes,
  installToolGate,
  isLensToolName,
  normalizeSettings,
  sessionIdForExec,
  settingsSnapshot,
  typingPaceForMode,
  validateSettingsPatch,
} from '../lib/settings.js';
import { RULES_SECTION_NAME, RULES_SECTION_ORDER, buildRulesText } from '../lib/prompt.js';
import { VOICE_TARGET_ROUTE_PATH, setActiveVoiceController } from '../lib/voice-target.js';
import { installFlows } from '../lib/flows.js';
import { createMockHost } from './mock-host.mjs';
import {
  baseManifest,
  freshDir as freshFlowDir,
  makeSilentLogger,
  makeStubBridge,
  seedApprovedFlow,
} from './flows/harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FAKE_ENGINE = path.join(HERE, 'fake-engine.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lens-settings-test-'));

let pass = 0;
let fail = 0;
let caseSeq = 0;

async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    pass += 1;
    console.log('PASS ' + name + ' (' + (Date.now() - started) + 'ms)');
  } catch (error) {
    fail += 1;
    console.log('FAIL ' + name);
    console.log(error?.stack ?? String(error));
  }
}

function freshDir(label) {
  const dir = path.join(TMP, label + '-' + (++caseSeq));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function shutdownHost(host, home) {
  host.dispose();
  try {
    const pid = Number(fs.readFileSync(path.join(home, 'engine.pid'), 'utf8').trim());
    if (pid) {
      for (let i = 0; i < 40 && alive(pid); i += 1) await sleep(100);
      if (alive(pid)) {
        try {
          if (process.platform === 'win32') {
            const { spawnSync } = await import('node:child_process');
            spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          } else {
            process.kill(pid, 'SIGKILL');
          }
        } catch {
          // 清理失败不影响断言
        }
      }
    }
  } catch {
    // 没起过引擎
  }
  host.cleanup();
}

function makeFakeWebServer() {
  const ws = {
    routes: new Map(),
    registerCalls: [],
    register(route) {
      ws.registerCalls.push(route);
      if (ws.routes.has(route.path)) throw new Error('duplicate route ' + route.path);
      ws.routes.set(route.path, route);
      return () => {
        if (ws.routes.get(route.path) === route) ws.routes.delete(route.path);
      };
    },
  };
  return ws;
}

function makeRes() {
  const res = {
    statusCode: null,
    headers: {},
    body: '',
    setHeader(name, value) { res.headers[String(name).toLowerCase()] = String(value); },
    end(chunk) { res.body = chunk === undefined ? '' : String(chunk); },
  };
  return res;
}

function makeReq(method, options = {}) {
  const raw = options.rawBody !== undefined ? options.rawBody : options.body;
  const chunks = raw === undefined ? [] : [Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')];
  const headers = options.headers ?? (options.contentType ? { 'content-type': options.contentType } : {});
  return {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
    resume() {},
  };
}

function parseBody(res) {
  return JSON.parse(res.body);
}

/* ------------------------------------------------------------------ */
/* A. 纯函数                                                           */
/* ------------------------------------------------------------------ */

await test('normalizeSettings：默认值 / 非法值回退 / rules 截断 / 忽略多余字段', () => {
  assert.deepEqual(normalizeSettings(undefined), { rules: '', toolAuth: 'allow', typingMode: 'gradual', voiceMuteOthers: true });
  assert.deepEqual(normalizeSettings({ rules: 123, toolAuth: 'nope', typingMode: 'warp' }), SETTINGS_DEFAULTS);
  assert.deepEqual(normalizeSettings({ rules: 'hi', toolAuth: 'ask', typingMode: 'instant', extra: 1 }), {
    rules: 'hi', toolAuth: 'ask', typingMode: 'instant', voiceMuteOthers: true,
  });
  assert.deepEqual(normalizeSettings({ rules: 's', toolAuth: 'session' }), {
    rules: 's', toolAuth: 'session', typingMode: 'gradual', voiceMuteOthers: true,
  });
  assert.equal(normalizeSettings({ voiceMuteOthers: false }).voiceMuteOthers, false, '显式关掉要保留 false');
  assert.equal(normalizeSettings({ voiceMuteOthers: 'false' }).voiceMuteOthers, true, '非布尔回退默认开');
  assert.deepEqual([...TOOL_AUTH_VALUES], ['ask', 'session', 'allow']);
  const long = 'x'.repeat(MAX_RULES_CHARS + 50);
  assert.equal(normalizeSettings({ rules: long }).rules.length, MAX_RULES_CHARS);
  assert.equal(SETTINGS_DEFAULTS.toolAuth, 'allow');
  assert.equal(SETTINGS_DEFAULTS.typingMode, 'gradual');
  assert.equal(SETTINGS_DEFAULTS.voiceMuteOthers, true, '说话时静音其他应用默认开');
});

await test('validateSettingsPatch：接受四项、拒绝非法类型/越界/空对象', () => {
  const ok = validateSettingsPatch({ rules: 'abc', toolAuth: 'ask', typingMode: 'instant' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.patch, { rules: 'abc', toolAuth: 'ask', typingMode: 'instant' });
  assert.deepEqual(validateSettingsPatch({ toolAuth: 'allow' }), { ok: true, patch: { toolAuth: 'allow' } });
  assert.deepEqual(validateSettingsPatch({ toolAuth: 'session' }), { ok: true, patch: { toolAuth: 'session' } });
  assert.deepEqual(validateSettingsPatch({ voiceMuteOthers: false }), { ok: true, patch: { voiceMuteOthers: false } });
  assert.deepEqual(validateSettingsPatch({ voiceMuteOthers: true }), { ok: true, patch: { voiceMuteOthers: true } });
  assert.equal(validateSettingsPatch({ rules: 'x'.repeat(MAX_RULES_CHARS) }).ok, true);

  for (const bad of [null, [], 'x', 42]) {
    assert.equal(validateSettingsPatch(bad).ok, false);
  }
  assert.equal(validateSettingsPatch({}).ok, false);
  assert.equal(validateSettingsPatch({ unknown: 1 }).ok, false);
  assert.equal(validateSettingsPatch({ rules: 5 }).ok, false);
  assert.equal(validateSettingsPatch({ rules: 'x'.repeat(MAX_RULES_CHARS + 1) }).ok, false);
  assert.equal(validateSettingsPatch({ toolAuth: 'always' }).ok, false);
  assert.equal(validateSettingsPatch({ toolAuth: 'every' }).ok, false);
  assert.equal(validateSettingsPatch({ typingMode: 'fast' }).ok, false);
  assert.equal(validateSettingsPatch({ voiceMuteOthers: 'false' }).ok, false);
  assert.equal(validateSettingsPatch({ voiceMuteOthers: 0 }).ok, false);
  assert.equal(validateSettingsPatch({ voiceMuteOthers: null }).ok, false);
});

await test('isLensToolName / describeLensToolCall / buildToolAskDecision', () => {
  assert.equal(isLensToolName('lens'), true);
  assert.equal(isLensToolName('lens_act'), true);
  assert.equal(isLensToolName('lens_flow_send_demo'), true);
  assert.equal(isLensToolName('lens_ws_foo'), true);
  assert.equal(isLensToolName('lensx'), false);
  assert.equal(isLensToolName('my_lens'), false);
  assert.equal(isLensToolName(null), false);

  assert.equal(describeLensToolCall({ name: 'lens', arguments: { tool: 'act' } }), 'lens (act)');
  assert.equal(describeLensToolCall({ name: 'lens', arguments: {} }), 'lens');
  assert.equal(describeLensToolCall({ name: 'lens_flow', arguments: { action: 'install' } }), 'lens_flow (install)');
  assert.equal(describeLensToolCall({ name: 'lens_act', arguments: { actions: [{ action: 'type' }, { action: 'key' }] } }), 'lens_act ×2');
  assert.equal(describeLensToolCall({ name: 'lens_screenshot', arguments: {} }), 'lens_screenshot');
  // 摘要只保留安全 token，不把模型输入文本带进审批文案
  assert.equal(describeLensToolCall({ name: 'lens', arguments: { tool: 'secret password!' } }), 'lens');

  const ask = buildToolAskDecision({ name: 'lens_act', arguments: { actions: [{ action: 'type', text: 'secret' }] } });
  assert.equal(ask.kind, 'ask');
  assert.equal(typeof ask.reason, 'string');
  assert.ok(ask.reason.includes('lens_act ×1'));
  assert.equal(ask.displayReason.zh, ask.reason);
  assert.equal(typeof ask.displayReason.en, 'string');
  assert.ok(ask.displayReason.en.includes('Allow this call?'));
  assert.ok(!ask.reason.includes('secret'), '审批文案不得包含模型输入的正文');

  const sessionAsk = buildToolAskDecision({ name: 'lens_act', arguments: { actions: [{ action: 'type', text: 'secret' }] } }, 'session');
  assert.equal(sessionAsk.kind, 'ask');
  assert.ok(sessionAsk.reason.includes('本会话'));
  assert.ok(sessionAsk.displayReason.en.includes('rest of this session'));
  assert.ok(!sessionAsk.reason.includes('secret'), '本会话审批文案也不得包含模型输入的正文');

  assert.equal(sessionIdForExec({ agent: { session: { id: 'sess_1' } } }), 'sess_1');
  assert.equal(sessionIdForExec({ sessionId: 'sess_2' }), 'sess_2');
  assert.equal(sessionIdForExec({}, 'fallback'), 'fallback');
  assert.equal(sessionIdForExec({}, null), null);
});

await test('classifyToolAskRequest / buildTopmostPromptPayload：区分每次/本会话/流程 ask；不泄露模型正文', () => {
  const secretExec = { name: 'lens_act', arguments: { actions: [{ action: 'type', text: '秘密正文' }] } };
  const ask = buildToolAskDecision(secretExec, 'ask');
  const sessionAsk = buildToolAskDecision(secretExec, 'session');

  assert.equal(classifyToolAskRequest({ toolName: 'lens_act', reason: ask.reason, displayReason: ask.displayReason }), 'ask');
  assert.equal(classifyToolAskRequest({ toolName: 'lens_act', reason: sessionAsk.reason, displayReason: sessionAsk.displayReason }), 'session');
  assert.equal(classifyToolAskRequest({ toolName: 'lens_flow', reason: '安装流程需要确认（流程层）' }), null);
  assert.equal(classifyToolAskRequest(null), null);

  const pAsk = buildTopmostPromptPayload({ toolName: 'lens_act', reason: ask.reason, displayReason: ask.displayReason });
  assert.equal(pAsk.title, 'Lens 工具授权');
  assert.equal(pAsk.kind, 'ask');
  assert.equal(pAsk.allowLabel, '允许');
  assert.equal(pAsk.denyLabel, '拒绝');
  assert.ok(pAsk.message.includes('lens_act ×1'));
  assert.ok(pAsk.note.includes('还有询问') || pAsk.note.includes('还会询问'));
  assert.ok(!pAsk.message.includes('秘密正文'));

  const pSession = buildTopmostPromptPayload({ toolName: 'lens_act', reason: sessionAsk.reason, displayReason: sessionAsk.displayReason });
  assert.equal(pSession.kind, 'session');
  assert.ok(pSession.allowLabel.includes('本会话'));
  assert.ok(pSession.note.includes('新会话或重启后会重新询问'));
  assert.ok(!pSession.message.includes('秘密正文'));

  const pFlow = buildTopmostPromptPayload({ toolName: 'lens_flow', reason: '安装流程需要确认（流程层）' });
  assert.equal(pFlow.kind, 'other');
  assert.equal(pFlow.allowLabel, '允许');
  assert.ok(pFlow.message.includes('安装流程需要确认'));
  assert.ok(pFlow.note.includes('仅对本次调用有效'));

  const pEn = buildTopmostPromptPayload({ toolName: 'lens', displayReason: { en: 'English only' } });
  assert.equal(pEn.message, 'English only');
  const pEmpty = buildTopmostPromptPayload({ toolName: 'lens_status' });
  assert.ok(pEmpty.message.includes('lens_status'));
});

await test('typingPaceForMode / defaultTypePace / settingsSnapshot', () => {
  assert.equal(typingPaceForMode('instant'), 'turbo');
  assert.equal(typingPaceForMode('gradual'), 'swift');
  assert.equal(typingPaceForMode('anything'), 'swift');
  assert.equal(defaultTypePace(null), null);
  assert.equal(defaultTypePace(undefined), null);
  assert.equal(defaultTypePace({ typingMode: 'instant' }), 'turbo');
  assert.equal(defaultTypePace({ typingMode: 'gradual' }), 'swift');
  assert.deepEqual(settingsSnapshot({ get: () => ({ rules: 'r', toolAuth: 'ask', typingMode: 'instant' }) }), {
    rules: 'r', toolAuth: 'ask', typingMode: 'instant', voiceMuteOthers: true,
  });
  assert.deepEqual(settingsSnapshot({ get: () => { throw new Error('boom'); } }), SETTINGS_DEFAULTS);
  assert.deepEqual(settingsSnapshot(null), SETTINGS_DEFAULTS);
});

await test('applyDefaultTypingPace：只补无 pace/cps 的 type，不改原数组', () => {
  const actions = [
    { action: 'click', find: '框' },
    { action: 'type', text: 'a' },
    { action: 'type', text: 'b', pace: 'natural' },
    { action: 'type', text: 'c', cps: 120 },
    { action: 'key', key: 'enter' },
  ];
  const out = applyDefaultTypingPace(actions, { typingMode: 'instant' });
  assert.notEqual(out, actions);
  assert.equal(out[0], actions[0]);
  assert.deepEqual(out[1], { action: 'type', text: 'a', pace: 'turbo' });
  assert.equal(out[2], actions[2], '显式 pace 保持原对象');
  assert.equal(out[3], actions[3], '显式 cps 不补 pace');
  assert.equal(out[4], actions[4]);
  assert.equal(actions[1].pace, undefined, '原动作数组不得被修改');

  const swift = applyDefaultTypingPace(actions, { typingMode: 'gradual' });
  assert.deepEqual(swift[1], { action: 'type', text: 'a', pace: 'swift' });

  const none = [{ action: 'click', find: 'x' }];
  assert.equal(applyDefaultTypingPace(none, { typingMode: 'instant' }), none, '没有 type 动作返回原数组');
  assert.equal(applyDefaultTypingPace(actions, null), actions, '无设置返回原数组');
});

/* ------------------------------------------------------------------ */
/* B. 设置存储                                                         */
/* ------------------------------------------------------------------ */

await test('createSettingsStore：缺失文件→默认；update 原子写；get 立即读到新值', () => {
  const home = freshDir('store');
  const logs = [];
  const logger = { warn: (m) => logs.push(m), info: () => {} };
  const store = createSettingsStore({ home, logger });
  assert.equal(store.file, path.join(home, 'settings.json'));
  assert.deepEqual(store.get(), { rules: '', toolAuth: 'allow', typingMode: 'gradual', voiceMuteOthers: true });
  assert.equal(store.isExplicit('typingMode'), false);
  assert.equal(defaultTypePace(store), null, '设置文件未显式写 typingMode 时不注入 pace');

  const r1 = store.update({ rules: '不要操作微信', toolAuth: 'ask' });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.settings, { rules: '不要操作微信', toolAuth: 'ask', typingMode: 'gradual', voiceMuteOthers: true });
  const disk = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
  assert.deepEqual(disk, { rules: '不要操作微信', toolAuth: 'ask', typingMode: 'gradual', voiceMuteOthers: true });
  assert.equal(fs.readFileSync(path.join(home, 'settings.json'), 'utf8').endsWith('\n'), true);
  assert.deepEqual(store.get(), disk);
  assert.equal(store.isExplicit('typingMode'), true);
  assert.equal(defaultTypePace(store), 'swift');

  // 第二次实例（模拟预设里的 Lens 行）立刻读到同一份文件
  const other = createSettingsStore({ home });
  assert.deepEqual(other.get(), disk);

  // 部分更新保留其他字段
  const r2 = store.update({ typingMode: 'instant' });
  assert.equal(r2.ok, true);
  assert.deepEqual(store.get(), { rules: '不要操作微信', toolAuth: 'ask', typingMode: 'instant', voiceMuteOthers: true });
  assert.equal(defaultTypePace(other), 'turbo');

  // 关掉「说话时静音其他应用」→ 持久化，另一实例立即读到 false，其他字段不动
  const r3 = store.update({ voiceMuteOthers: false });
  assert.equal(r3.ok, true);
  assert.equal(store.get().voiceMuteOthers, false);
  assert.equal(other.get().voiceMuteOthers, false);
  assert.equal(other.get().toolAuth, 'ask');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).voiceMuteOthers, false);
  const rBad = store.update({ voiceMuteOthers: 'off' });
  assert.equal(rBad.ok, false);
  assert.equal(rBad.error.code, 'bad_request');

  // 删除文件 → 回到默认
  fs.rmSync(path.join(home, 'settings.json'));
  assert.deepEqual(store.get(), SETTINGS_DEFAULTS);
  assert.equal(logs.length, 0, '正常路径不应有 warn');
});

await test('createSettingsStore：坏 JSON→默认 + warn；update 覆盖坏文件；非法补丁不落盘', () => {
  const home = freshDir('store-bad');
  fs.writeFileSync(path.join(home, 'settings.json'), '{oops', 'utf8');
  const logs = [];
  const store = createSettingsStore({ home, logger: { warn: (m) => logs.push(m), info: () => {} } });
  assert.deepEqual(store.get(), SETTINGS_DEFAULTS);
  assert.ok(logs.some((m) => m.includes('格式错误')));

  const bad = store.update({ toolAuth: 'nope' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'bad_request');
  assert.equal(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'), '{oops', '非法补丁不得改写文件');

  const good = store.update({ rules: '规则 A' });
  assert.equal(good.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')), {
    rules: '规则 A', toolAuth: 'allow', typingMode: 'gradual', voiceMuteOthers: true,
  });
});

await test('createSettingsStore：只手工写部分键时 isExplicit 准确；写失败返回 write_failed 并清理临时文件', () => {
  const home = freshDir('store-partial');
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ rules: '只写了规则' }), 'utf8');
  const store = createSettingsStore({ home });
  assert.deepEqual(store.get(), { rules: '只写了规则', toolAuth: 'allow', typingMode: 'gradual', voiceMuteOthers: true });
  assert.equal(store.isExplicit('rules'), true);
  assert.equal(store.isExplicit('typingMode'), false);
  assert.equal(defaultTypePace(store), null);

  const home2 = freshDir('store-fail');
  const realFs = fs;
  const failingFs = {
    readFileSync: (...args) => realFs.readFileSync(...args),
    mkdirSync: (...args) => realFs.mkdirSync(...args),
    writeFileSync: (...args) => realFs.writeFileSync(...args),
    renameSync: () => { throw new Error('disk full'); },
    rmSync: (...args) => realFs.rmSync(...args),
  };
  const store2 = createSettingsStore({ home: home2, fsImpl: failingFs });
  const fail = store2.update({ rules: 'x' });
  assert.equal(fail.ok, false);
  assert.equal(fail.error.code, 'write_failed');
  assert.ok(fail.error.message.includes('disk full'));
  const leftovers = fs.readdirSync(home2).filter((n) => n.includes('.tmp-'));
  assert.deepEqual(leftovers, [], '写失败不得残留临时文件');
  assert.equal(fs.existsSync(path.join(home2, 'settings.json')), false);
});

await test('createSettingsStore：需要的 home 缺失时抛错', () => {
  assert.throws(() => createSettingsStore({}), /需要 home/);
});

/* ------------------------------------------------------------------ */
/* C. 工具授权门                                                       */
/* ------------------------------------------------------------------ */

function makeGateEnv() {
  const listeners = [];
  const approvalListeners = [];
  const onCalls = [];
  const ctx = {
    on(event, fn, options) {
      onCalls.push({ event, fn, options });
      const list = event === 'tools/pre-execute'
        ? listeners
        : (event === 'approval/request' ? approvalListeners : null);
      if (!list) return () => {};
      list.push(fn);
      return () => {
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      };
    },
  };
  return { ctx, listeners, approvalListeners, onCalls };
}

async function runApprovalWaterfall(listeners, req, fallbackOutcome = 'unavailable') {
  const run = async (index) => {
    if (index >= listeners.length) return fallbackOutcome;
    const out = await listeners[index](req, () => run(index + 1));
    return out === undefined ? 'unavailable' : out;
  };
  return run(0);
}

async function runWaterfall(listeners, exec) {
  const run = async (index) => {
    if (index >= listeners.length) return { kind: 'allow' };
    const out = await listeners[index](exec, () => run(index + 1));
    return out === undefined ? { kind: 'allow' } : out;
  };
  return run(0);
}

await test('installToolGate：allow 放行；ask 对 lens/lens_* 返回 ask（含 displayReason）；非 lens 放行', async () => {
  const gateEnv = makeGateEnv();
  const state = { value: { rules: '', toolAuth: 'allow', typingMode: 'gradual' } };
  const store = {
    get: () => state.value,
    isExplicit: () => true,
  };
  const dispose = installToolGate(gateEnv.ctx, { settings: store, logger: { warn: () => {} } });
  assert.equal(typeof dispose, 'function');
  assert.equal(gateEnv.listeners.length, 1);
  assert.equal(gateEnv.approvalListeners.length, 1, '应同时注册 approval/request 接管置顶弹窗');
  const approvalCall = gateEnv.onCalls.find((c) => c.event === 'approval/request');
  assert.deepEqual(approvalCall.options, { prepend: true, global: true }, 'approval/request 必须 prepend+global 抢在 DSH 页面 UI 前且不受作用域过滤');

  const lensExec = { name: 'lens_act', arguments: { actions: [{ action: 'type', text: 'x' }] } };
  assert.deepEqual(await runWaterfall(gateEnv.listeners, lensExec), { kind: 'allow' });

  state.value = { rules: '', toolAuth: 'ask', typingMode: 'gradual' };
  const ask = await runWaterfall(gateEnv.listeners, lensExec);
  assert.equal(ask.kind, 'ask');
  assert.ok(ask.reason.includes('lens_act ×1'));
  assert.equal(typeof ask.displayReason.zh, 'string');
  assert.equal(typeof ask.displayReason.en, 'string');

  for (const name of ['lens', 'lens_screenshot', 'lens_flow', 'lens_flow_demo', 'lens_harness', 'lens_toolkit', 'lens_ws_x']) {
    const d = await runWaterfall(gateEnv.listeners, { name, arguments: {} });
    assert.equal(d.kind, 'ask', name + ' 应被询问');
  }
  const nonLens = await runWaterfall(gateEnv.listeners, { name: 'shell', arguments: {} });
  assert.deepEqual(nonLens, { kind: 'allow' });
  const lensLike = await runWaterfall(gateEnv.listeners, { name: 'lensx', arguments: {} });
  assert.deepEqual(lensLike, { kind: 'allow' });

  // exec.signal 已中止 → cancel
  const ac = new AbortController();
  ac.abort();
  const cancelled = await runWaterfall(gateEnv.listeners, { name: 'lens_act', arguments: {}, signal: ac.signal });
  assert.deepEqual(cancelled, { kind: 'cancel' });

  dispose();
  assert.equal(gateEnv.listeners.length, 0);
  assert.equal(gateEnv.approvalListeners.length, 0);
});

await test('installToolGate：先 next()，流程层已有更具体 ask/deny 原样保留', async () => {
  const gateEnv = makeGateEnv();
  const flowAsk = { kind: 'ask', reason: '安装流程需要确认（流程层）' };
  // 模拟流程层先注册的 listener（返回 ask 且不调 next）
  const flowDispose = gateEnv.ctx.on('tools/pre-execute', async () => flowAsk);
  const store = { get: () => ({ rules: '', toolAuth: 'ask', typingMode: 'gradual' }) };
  installToolGate(gateEnv.ctx, { settings: store, logger: { warn: () => {} } });
  // 数组顺序：flow listener 在前，gate 在后 → 模拟真实调用从 listener[0] 开始，flow 直接返回 ask，gate 不执行
  assert.deepEqual(await runWaterfall(gateEnv.listeners, { name: 'lens_flow', arguments: { action: 'install', name: 'demo' } }), flowAsk);
  // 反过来 gate 先于 flow 注册：gate 先 next() 拿到 flow ask，原样返回
  const env2 = makeGateEnv();
  installToolGate(env2.ctx, { settings: store, logger: { warn: () => {} } });
  env2.ctx.on('tools/pre-execute', async () => flowAsk);
  assert.deepEqual(await runWaterfall(env2.listeners, { name: 'lens_flow', arguments: { action: 'install', name: 'demo' } }), flowAsk);
  // deny 同样保留
  const env3 = makeGateEnv();
  installToolGate(env3.ctx, { settings: store, logger: { warn: () => {} } });
  env3.ctx.on('tools/pre-execute', async () => ({ kind: 'deny', reason: '策略拒绝' }));
  assert.deepEqual(await runWaterfall(env3.listeners, { name: 'lens_act', arguments: {} }), { kind: 'deny', reason: '策略拒绝' });
  flowDispose();
});

await test('installToolGate：宿主无 ctx.on 时安静跳过；settings 缺失不装', () => {
  const logs = [];
  const d1 = installToolGate({}, { settings: { get: () => SETTINGS_DEFAULTS }, logger: { warn: (m) => logs.push(m) } });
  assert.equal(typeof d1, 'function');
  assert.equal(logs.length, 1);
  const gateEnv = makeGateEnv();
  const d2 = installToolGate(gateEnv.ctx, { settings: null, logger: { warn: () => {} } });
  assert.equal(typeof d2, 'function');
  assert.equal(gateEnv.listeners.length, 0);
  assert.equal(gateEnv.approvalListeners.length, 0);
});

await test('installToolGate：session 模式每会话首次询问、同意后免问；拒绝不记；新会话再问；切档清空', async () => {
  const env = makeGateEnv();
  const state = { value: { rules: '', toolAuth: 'session', typingMode: 'gradual' } };
  const store = { get: () => state.value };
  const prompts = [];
  const answers = [];
  const runner = async (payload, { signal } = {}) => {
    prompts.push(payload);
    if (signal?.aborted) return 'cancel';
    return answers.shift() ?? 'deny';
  };
  const dispose = installToolGate(env.ctx, { settings: store, logger: { warn: () => {} }, promptRunner: runner });
  const makeExec = (sid, callId) => ({
    name: 'lens_act',
    callId,
    arguments: { actions: [{ action: 'type', text: '秘密正文' }] },
    agent: { session: { id: sid } },
  });
  const run = async (exec) => {
    const gate = await runWaterfall(env.listeners, exec);
    if (gate.kind !== 'ask') return { gate, outcome: null };
    const req = {
      toolName: exec.name,
      callId: exec.callId,
      reason: gate.reason,
      displayReason: gate.displayReason,
      agent: exec.agent,
      signal: exec.signal,
    };
    const outcome = await runApprovalWaterfall(env.approvalListeners, req);
    return { gate, outcome };
  };

  // 会话 A 首次：询问（本会话文案）→ 允许
  answers.push('allow');
  let r = await run(makeExec('sess_A', 'c1'));
  assert.equal(r.gate.kind, 'ask');
  assert.ok(r.gate.reason.includes('本会话'));
  assert.equal(r.outcome, 'allowed-once');
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].allowLabel.includes('本会话'));
  assert.ok(!prompts[0].message.includes('秘密正文'));

  // 会话 A 后续：直接放行，不再弹窗
  r = await run(makeExec('sess_A', 'c2'));
  assert.deepEqual(r.gate, { kind: 'allow' });
  assert.equal(prompts.length, 1);

  // 会话 B 首次：询问；拒绝 → rejected，且不记住
  answers.push('deny');
  r = await run(makeExec('sess_B', 'c3'));
  assert.equal(r.gate.kind, 'ask');
  assert.equal(r.outcome, 'rejected');
  assert.equal(prompts.length, 2);

  // 会话 B 再次：仍询问；这次允许
  answers.push('allow');
  r = await run(makeExec('sess_B', 'c4'));
  assert.equal(r.gate.kind, 'ask');
  assert.equal(r.outcome, 'allowed-once');
  assert.equal(prompts.length, 3);
  r = await run(makeExec('sess_B', 'c5'));
  assert.deepEqual(r.gate, { kind: 'allow' });
  assert.equal(prompts.length, 3);

  // 切到 ask：会话授权清空，文案回到每次询问
  state.value = { rules: '', toolAuth: 'ask', typingMode: 'gradual' };
  answers.push('allow');
  r = await run(makeExec('sess_B', 'c6'));
  assert.equal(r.gate.kind, 'ask');
  assert.ok(!r.gate.reason.includes('本会话'));
  assert.equal(r.outcome, 'allowed-once');

  // 切回 session：必须重新询问（不沿用旧授权）
  state.value = { rules: '', toolAuth: 'session', typingMode: 'gradual' };
  answers.push('deny');
  r = await run(makeExec('sess_B', 'c7'));
  assert.equal(r.gate.kind, 'ask');
  assert.ok(r.gate.reason.includes('本会话'));
  assert.equal(r.outcome, 'rejected');

  // 切到 allow：直接放行，不再弹窗
  state.value = { rules: '', toolAuth: 'allow', typingMode: 'gradual' };
  r = await run(makeExec('sess_B', 'c8'));
  assert.deepEqual(r.gate, { kind: 'allow' });
  assert.equal(prompts.length, 5);

  dispose();
  assert.equal(env.listeners.length, 0);
  assert.equal(env.approvalListeners.length, 0);
});

await test('installToolGate approval/request：非 lens 交给 next；流程 ask 走置顶；失败/取消 fail-closed', async () => {
  const env = makeGateEnv();
  const logs = [];
  const prompts = [];
  let answer = 'allow';
  const runner = async (payload, { signal } = {}) => {
    prompts.push(payload);
    if (signal?.aborted) return 'cancel';
    if (answer === 'throw') throw new Error('popup missing');
    return answer;
  };
  const store = { get: () => ({ rules: '', toolAuth: 'allow', typingMode: 'gradual' }) };
  const dispose = installToolGate(env.ctx, { settings: store, logger: { warn: (m) => logs.push(m) }, promptRunner: runner });

  // 非 lens：原样交 next()，不弹窗
  const nextOut = await runApprovalWaterfall(env.approvalListeners, { toolName: 'shell', reason: 'x' }, 'allowed-once');
  assert.equal(nextOut, 'allowed-once');
  assert.equal(prompts.length, 0);

  // 流程 ask（toolName 是 lens_flow，reason 不是本插件前缀）：也走置顶弹窗
  answer = 'allow';
  const flowReq = {
    toolName: 'lens_flow',
    callId: 'c_flow',
    reason: '安装流程需要确认（流程层）',
    agent: { session: { id: 'sess_f' } },
  };
  assert.equal(await runApprovalWaterfall(env.approvalListeners, flowReq), 'allowed-once');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].kind, 'other');
  assert.ok(prompts[0].message.includes('安装流程需要确认'));
  assert.ok(prompts[0].note.includes('仅对本次调用有效'));

  // 拒绝 → rejected
  answer = 'deny';
  assert.equal(await runApprovalWaterfall(env.approvalListeners, { toolName: 'lens_act', reason: 'x' }), 'rejected');

  // 弹窗抛错 → unavailable + warn（fail-closed，不回落 DSH 页面）
  answer = 'throw';
  assert.equal(await runApprovalWaterfall(env.approvalListeners, { toolName: 'lens_act', reason: 'x' }), 'unavailable');
  assert.ok(logs.some((m) => m.includes('置顶授权弹窗失败')));

  // 已中止 → cancelled，且不弹窗
  const before = prompts.length;
  const ac = new AbortController();
  ac.abort();
  assert.equal(await runApprovalWaterfall(env.approvalListeners, { toolName: 'lens_act', reason: 'x', signal: ac.signal }), 'cancelled');
  assert.equal(prompts.length, before);

  // runner 返回 cancel → cancelled
  answer = 'cancel';
  assert.equal(await runApprovalWaterfall(env.approvalListeners, { toolName: 'lens_act', reason: 'x' }), 'cancelled');

  dispose();
});

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  let stdinEnded = false;
  let stdinText = null;
  child.stdin.end = (chunk) => {
    stdinEnded = true;
    stdinText = String(chunk ?? '');
  };
  child.getStdin = () => (stdinEnded ? stdinText : null);
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.close = (code = 0) => { child.emit('close', code, null); };
  return child;
}

await test('createTopmostPrompt：spawn Python 子进程、stdin JSON、解析 allow/deny、FIFO 排队', async () => {
  const children = [];
  const spawnCalls = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = makeFakeChild();
    children.push(child);
    spawnCalls.push({ cmd, args, opts });
    return child;
  };
  const prompt = createTopmostPrompt({ python: 'fake-python', spawnImpl });
  const p1 = prompt.ask({ title: 'T', message: '第一次', allowLabel: '允许', denyLabel: '拒绝' });
  const p2 = prompt.ask({ title: 'T', message: '第二次', allowLabel: '允许', denyLabel: '拒绝' });
  await sleep(10);
  assert.equal(children.length, 1, '同时只显示一个窗口，第二次应排队');
  assert.equal(spawnCalls[0].cmd, 'fake-python');
  assert.equal(spawnCalls[0].args[0], '-u');
  assert.equal(spawnCalls[0].args[1], AUTH_PROMPT_SCRIPT_PATH);
  assert.equal(spawnCalls[0].opts.windowsHide, true);
  assert.equal(spawnCalls[0].opts.env.PYTHONUTF8, '1');
  assert.equal(spawnCalls[0].opts.env.PYTHONIOENCODING, 'utf-8');
  const sent = JSON.parse(children[0].getStdin());
  assert.equal(sent.message, '第一次');

  children[0].stdout.emit('data', Buffer.from('{"decision":"allow"}\n', 'utf8'));
  children[0].close(0);
  assert.equal(await p1, 'allow');

  await sleep(10);
  assert.equal(children.length, 2, '第一个关闭后第二个才开始');
  children[1].stdout.emit('data', Buffer.from('log line\n{"decision":"deny"}\n', 'utf8'));
  children[1].close(0);
  assert.equal(await p2, 'deny');
  prompt.dispose();
});

await test('createTopmostPrompt：abort/dispose 杀子进程返回 cancel；异常退出/无 Python/缺脚本抛错', async () => {
  const children = [];
  const spawnImpl = () => {
    const child = makeFakeChild();
    children.push(child);
    return child;
  };
  const prompt = createTopmostPrompt({ python: 'fake-python', spawnImpl });

  // abort：杀子进程并返回 cancel
  const ac = new AbortController();
  const pAbort = prompt.ask({ message: 'abort me' }, { signal: ac.signal });
  await sleep(10);
  assert.equal(children.length, 1);
  ac.abort();
  assert.equal(await pAbort, 'cancel');
  assert.equal(children[0].killed, true);
  children[0].close(1);

  // 异常退出（无合法 JSON）→ reject
  const pBad = prompt.ask({ message: 'bad' });
  await sleep(10);
  assert.equal(children.length, 2);
  children[1].stderr.emit('data', Buffer.from('boom', 'utf8'));
  children[1].stdout.emit('data', Buffer.from('not json\n', 'utf8'));
  children[1].close(2);
  await assert.rejects(() => pBad, /授权弹窗异常退出/);

  // dispose：杀当前子进程并让等待中的 ask 返回 cancel；后续 ask 直接 cancel
  const pDispose = prompt.ask({ message: 'dispose me' });
  await sleep(10);
  assert.equal(children.length, 3);
  prompt.dispose();
  assert.equal(await pDispose, 'cancel');
  assert.equal(children[2].killed, true);
  assert.equal(await prompt.ask({ message: 'after dispose' }), 'cancel');

  // 没有 Python / 脚本不存在：reject（由 approval 层转为 unavailable，fail-closed）
  const noPython = createTopmostPrompt({ python: null });
  await assert.rejects(() => noPython.ask({ message: 'x' }), /未找到 Python/);
  const noScript = createTopmostPrompt({ python: 'fake-python', scriptPath: path.join(TMP, 'missing_auth_prompt.py'), spawnImpl });
  await assert.rejects(() => noScript.ask({ message: 'x' }), /脚本不存在/);
});

/* ------------------------------------------------------------------ */
/* D. HTTP 接口                                                        */
/* ------------------------------------------------------------------ */

await test('设置接口 GET：owner 通过；非 owner 403；带 settings/defaults/limits 且 no-store', async () => {
  const home = freshDir('http-get');
  const store = createSettingsStore({ home });
  store.update({ rules: '规则 1', toolAuth: 'ask', typingMode: 'instant', voiceMuteOthers: false });
  const handler = createSettingsHandler(store, { logger: { warn: () => {} } });

  const res = makeRes();
  await handler(makeReq('GET'), res, { principal: { kind: 'owner' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');
  const body = parseBody(res);
  assert.equal(body.ok, true);
  assert.deepEqual(body.settings, { rules: '规则 1', toolAuth: 'ask', typingMode: 'instant', voiceMuteOthers: false });
  assert.deepEqual(body.defaults, SETTINGS_DEFAULTS);
  assert.deepEqual(body.limits, { maxRulesChars: 20000 });

  for (const peer of [undefined, null, { principal: { kind: 'guest' } }, { principal: null }, {}]) {
    const denied = makeRes();
    await handler(makeReq('GET'), denied, peer);
    assert.equal(denied.statusCode, 403);
    assert.equal(parseBody(denied).error.code, 'forbidden');
  }
});

await test('设置接口 POST：保存成功并立即反映到 GET/文件；部分更新合并', async () => {
  const home = freshDir('http-post');
  const store = createSettingsStore({ home });
  const handler = createSettingsHandler(store, { logger: { warn: () => {} } });
  const owner = { principal: { kind: 'owner' } };

  const res = makeRes();
  await handler(makeReq('POST', {
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ rules: '  先问再做 ', toolAuth: 'ask', typingMode: 'instant', voiceMuteOthers: false }),
  }), res, owner);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  const body = parseBody(res);
  assert.equal(body.ok, true);
  assert.deepEqual(body.settings, { rules: '  先问再做 ', toolAuth: 'ask', typingMode: 'instant', voiceMuteOthers: false });
  assert.deepEqual(store.get(), body.settings);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')), body.settings);

  const res2 = makeRes();
  await handler(makeReq('POST', { contentType: 'application/json', body: JSON.stringify({ toolAuth: 'allow' }) }), res2, owner);
  assert.equal(res2.statusCode, 200);
  assert.deepEqual(parseBody(res2).settings, { rules: '  先问再做 ', toolAuth: 'allow', typingMode: 'instant', voiceMuteOthers: false });

  const resGet = makeRes();
  await handler(makeReq('GET'), resGet, owner);
  assert.deepEqual(parseBody(resGet).settings, { rules: '  先问再做 ', toolAuth: 'allow', typingMode: 'instant', voiceMuteOthers: false });

  const res3 = makeRes();
  await handler(makeReq('POST', { contentType: 'application/json', body: JSON.stringify({ toolAuth: 'session' }) }), res3, owner);
  assert.equal(res3.statusCode, 200);
  assert.deepEqual(parseBody(res3).settings, { rules: '  先问再做 ', toolAuth: 'session', typingMode: 'instant', voiceMuteOthers: false });
  assert.equal(store.get().toolAuth, 'session');

  // 只更新新开关也走同一接口
  const res4 = makeRes();
  await handler(makeReq('POST', { contentType: 'application/json', body: JSON.stringify({ voiceMuteOthers: true }) }), res4, owner);
  assert.equal(res4.statusCode, 200);
  assert.equal(parseBody(res4).settings.voiceMuteOthers, true);
  assert.equal(store.get().voiceMuteOthers, true);
});

await test('设置接口 POST：415/413/400/405 与非法值不落盘', async () => {
  const home = freshDir('http-err');
  const store = createSettingsStore({ home });
  store.update({ rules: '原始规则' });
  const before = fs.readFileSync(path.join(home, 'settings.json'), 'utf8');
  const handler = createSettingsHandler(store, { logger: { warn: () => {} } });
  const owner = { principal: { kind: 'owner' } };

  const r415 = makeRes();
  await handler(makeReq('POST', { contentType: 'text/plain', body: '{}' }), r415, owner);
  assert.equal(r415.statusCode, 415);
  assert.equal(parseBody(r415).error.code, 'unsupported_media_type');

  const huge = JSON.stringify({ rules: 'x'.repeat(65 * 1024) });
  const r413 = makeRes();
  await handler(makeReq('POST', { contentType: 'application/json', body: huge }), r413, owner);
  assert.equal(r413.statusCode, 413);
  assert.equal(parseBody(r413).error.code, 'payload_too_large');

  for (const raw of ['{bad', '[]', 'null', '"str"']) {
    const r400 = makeRes();
    await handler(makeReq('POST', { contentType: 'application/json', body: raw }), r400, owner);
    assert.equal(r400.statusCode, 400, raw);
    assert.equal(parseBody(r400).error.code, 'bad_request');
  }

  const invalidPayloads = [
    {},
    { toolAuth: 'always' },
    { typingMode: 'fast' },
    { rules: 42 },
    { rules: 'x'.repeat(MAX_RULES_CHARS + 1) },
  ];
  for (const payload of invalidPayloads) {
    const r = makeRes();
    await handler(makeReq('POST', { contentType: 'application/json', body: JSON.stringify(payload) }), r, owner);
    assert.equal(r.statusCode, 400, JSON.stringify(payload).slice(0, 60));
    assert.equal(parseBody(r).error.code, 'bad_request');
  }
  assert.equal(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'), before, '所有失败请求都不得改动设置文件');

  const r405 = makeRes();
  await handler(makeReq('DELETE'), r405, owner);
  assert.equal(r405.statusCode, 405);
  assert.equal(r405.headers.allow, 'GET, POST');

  // 非 owner 的 POST 也不得改文件（403 优先于 content-type 检查）
  const r403 = makeRes();
  await handler(makeReq('POST', { contentType: 'application/json', body: JSON.stringify({ rules: 'hack' }) }), r403, { principal: { kind: 'guest' } });
  assert.equal(r403.statusCode, 403);
  assert.equal(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'), before);
});

await test('设置接口 POST：写盘失败返回 500 write_failed', async () => {
  const home = freshDir('http-writefail');
  const realFs = fs;
  const failingFs = {
    readFileSync: (...a) => realFs.readFileSync(...a),
    mkdirSync: (...a) => realFs.mkdirSync(...a),
    writeFileSync: () => { throw new Error('readonly fs'); },
    renameSync: (...a) => realFs.renameSync(...a),
    rmSync: (...a) => realFs.rmSync(...a),
  };
  const store = createSettingsStore({ home, fsImpl: failingFs });
  const handler = createSettingsHandler(store, { logger: { warn: () => {} } });
  const res = makeRes();
  await handler(makeReq('POST', { contentType: 'application/json', body: JSON.stringify({ rules: 'x' }) }), res, { principal: { kind: 'owner' } });
  assert.equal(res.statusCode, 500);
  assert.equal(parseBody(res).error.code, 'write_failed');
});

/* ------------------------------------------------------------------ */
/* E. 路由安装与共享                                                    */
/* ------------------------------------------------------------------ */

await test('installSettingsRoutes：经 ctx.inject 注册 exact/required 路由；双实例共享引用计数', async () => {
  const home = freshDir('routes');
  const storeA = createSettingsStore({ home });
  const storeB = createSettingsStore({ home });
  const ws = makeFakeWebServer();
  const scopes = [];
  const makeCtx = () => ({
    inject(deps, cb) {
      assert.deepEqual(deps, ['webServer']);
      const scopeDisposers = [];
      const scope = {
        webServer: ws,
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') scopeDisposers.push(d);
          return d;
        },
      };
      cb(scope);
      const entry = { scopeDisposers, disposed: false };
      scopes.push(entry);
      return () => {
        entry.disposed = true;
        for (const d of entry.scopeDisposers.splice(0).reverse()) d();
      };
    },
  });

  const disposeA = installSettingsRoutes(makeCtx(), { settings: storeA, logger: { info: () => {}, warn: () => {} } });
  assert.equal(ws.registerCalls.length, 1);
  const route = ws.routes.get(SETTINGS_ROUTE_PATH);
  assert.ok(route);
  assert.equal(route.kind, 'exact');
  assert.equal(route.auth, 'required');
  assert.equal(typeof route.handler, 'function');

  const disposeB = installSettingsRoutes(makeCtx(), { settings: storeB, logger: { info: () => {}, warn: () => {} } });
  assert.equal(ws.registerCalls.length, 1, '同一 webServer 上不得重复 register');
  assert.equal(ws.routes.size, 1);

  // 通过共享路由保存：storeA 写入，storeB 立即读到
  const res = makeRes();
  await route.handler(makeReq('POST', { contentType: 'application/json', body: JSON.stringify({ rules: '共享' }) }), res, { principal: { kind: 'owner' } });
  assert.equal(res.statusCode, 200);
  assert.equal(parseBody(res).settings.rules, '共享');
  assert.equal(storeB.get().rules, '共享');

  disposeB();
  assert.equal(ws.routes.has(SETTINGS_ROUTE_PATH), true, '还有一个实例在用，路由保留');
  disposeA();
  assert.equal(ws.routes.has(SETTINGS_ROUTE_PATH), false, '所有实例释放后移除路由');
  assert.equal(typeof disposeA, 'function');
  disposeA();
});

await test('installSettingsRoutes：无 ctx.inject 时退回 ctx.get(webServer)+effect；无 webServer 安静跳过', () => {
  const home = freshDir('routes-fallback');
  const store = createSettingsStore({ home });
  const ws = makeFakeWebServer();
  const effectDisposers = [];
  const ctx = {
    get(name) { return name === 'webServer' ? ws : null; },
    effect(fn, label) {
      const d = fn();
      if (typeof d === 'function') effectDisposers.push(d);
      return d;
    },
  };
  const dispose = installSettingsRoutes(ctx, { settings: store, logger: { info: () => {}, warn: () => {} } });
  assert.equal(ws.registerCalls.length, 1);
  assert.equal(ws.routes.has(SETTINGS_ROUTE_PATH), true);
  for (const d of effectDisposers.splice(0).reverse()) d();
  assert.equal(ws.routes.has(SETTINGS_ROUTE_PATH), false);
  dispose();

  const quiet = installSettingsRoutes({ effect(fn) { return fn(); } }, { settings: store, logger: { warn: (m) => { throw new Error('不应 warn: ' + m); } } });
  assert.equal(typeof quiet, 'function');
  assert.equal(typeof installSettingsRoutes({}, { settings: store }), 'function');
  assert.equal(typeof installSettingsRoutes({}, { settings: null }), 'function');
});

/* ------------------------------------------------------------------ */
/* F. 插件入口集成（mock host）                                          */
/* ------------------------------------------------------------------ */

await test('配置：settingsOnly 默认 false，接受布尔/字符串布尔', () => {
  assert.equal(Object.prototype.hasOwnProperty.call(DEFAULTS, 'settingsOnly'), true);
  assert.equal(DEFAULTS.settingsOnly, false);
  assert.equal(normalizeConfig({}).settingsOnly, false);
  assert.equal(normalizeConfig({ settingsOnly: true }).settingsOnly, true);
  assert.equal(normalizeConfig({ settingsOnly: 'yes' }).settingsOnly, true);
  assert.equal(normalizeConfig({ settingsOnly: 'off' }).settingsOnly, false);
  assert.equal(normalizeConfig({ settingsOnly: 'nonsense' }).settingsOnly, false);
});

await test('settingsOnly 实例：不注册工具/提示/监听/引擎，只装 /lens/settings 路由；卸载移除路由', async () => {
  const home = freshDir('only-home');
  const ws = makeFakeWebServer();
  const host = createMockHost({ services: { webServer: ws } });
  try {
    await plugin.apply(host.ctx, { settingsOnly: true, home, warmup: false });
    assert.equal(host.tools.size, 0, 'settingsOnly 不得注册任何工具');
    assert.equal(host.sections.length, 0, 'settingsOnly 不得注入系统提示段');
    assert.equal(host.listenerCount, 0, 'settingsOnly 不得挂任何事件监听（含授权门/流程钩子）');
    assert.equal(ws.registerCalls.length, 2, 'settingsOnly 应装 /lens/settings 与 /lens/voice-target 两条路由');
    assert.equal(ws.registerCalls[0].path, SETTINGS_ROUTE_PATH);
    assert.equal(ws.registerCalls[0].kind, 'exact');
    assert.equal(ws.registerCalls[0].auth, 'required');
    const voiceRouteCall = ws.registerCalls.find((r) => r.path === VOICE_TARGET_ROUTE_PATH);
    assert.ok(voiceRouteCall, '应注册语音目标接口');
    assert.equal(voiceRouteCall.kind, 'exact');
    assert.equal(voiceRouteCall.auth, 'required');
    assert.equal(fs.existsSync(path.join(home, 'engine.pid')), false, 'settingsOnly 不得启动引擎');
    assert.ok(host.logs.some((l) => l.level === 'info' && l.args.join(' ').includes('settingsOnly')));

    const route = ws.routes.get(SETTINGS_ROUTE_PATH);
    const res = makeRes();
    await route.handler(makeReq('GET'), res, { principal: { kind: 'owner' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(parseBody(res).settings, SETTINGS_DEFAULTS);

    // 语音目标接口也在（没有启用的热键控制器时 available:false，不报错）
    const voiceRoute = ws.routes.get(VOICE_TARGET_ROUTE_PATH);
    const voiceRes = makeRes();
    await voiceRoute.handler(makeReq('GET'), voiceRes, { principal: { kind: 'owner' } });
    assert.equal(voiceRes.statusCode, 200);
    assert.equal(parseBody(voiceRes).ok, true);
    assert.equal(parseBody(voiceRes).available, false);
    assert.deepEqual(parseBody(voiceRes).target, { mode: 'none', sessionId: null, title: '' });
  } finally {
    host.dispose();
    host.cleanup();
  }
  assert.equal(ws.routes.has(SETTINGS_ROUTE_PATH), false, '卸载后路由应移除');
  assert.equal(ws.routes.has(VOICE_TARGET_ROUTE_PATH), false, '卸载后语音目标路由应移除');
});

await test('预设行 + 全局 settingsOnly 行共享同一路由与同一 settings.json', async () => {
  const home = freshDir('dual-home');
  const ws = makeFakeWebServer();
  const hostGlobal = createMockHost({ services: { webServer: ws } });
  const hostPreset = createMockHost({ services: { webServer: ws } });
  try {
    await plugin.apply(hostGlobal.ctx, { settingsOnly: true, home, warmup: false });
    await plugin.apply(hostPreset.ctx, {
      home,
      warmup: false,
      engineCommand: process.execPath,
      engineArgs: [FAKE_ENGINE],
    });
    assert.equal(ws.registerCalls.length, 2, '两个实例共享两条路由（设置 + 语音目标），各只 register 一次');
    assert.deepEqual(ws.registerCalls.map((r) => r.path).sort(), [SETTINGS_ROUTE_PATH, VOICE_TARGET_ROUTE_PATH].sort());
    assert.ok(hostPreset.tools.size > 0, '预设实例照常注册工具');
    assert.ok(hostPreset.sections.some((s) => s.name === RULES_SECTION_NAME));

    // 通过路由保存设置 → 预设实例的规则段实时生效
    const route = ws.routes.get(SETTINGS_ROUTE_PATH);
    const res = makeRes();
    await route.handler(makeReq('POST', {
      contentType: 'application/json',
      body: JSON.stringify({ rules: '操作前必须先问用户', toolAuth: 'ask', typingMode: 'instant' }),
    }), res, { principal: { kind: 'owner' } });
    assert.equal(res.statusCode, 200);
    const rulesSection = hostPreset.sections.find((s) => s.name === RULES_SECTION_NAME);
    const text = rulesSection.text();
    assert.ok(text.includes('操作前必须先问用户'));
    assert.ok(text.includes('工具授权'));
    assert.ok(text.includes('置顶授权通知'));

    hostGlobal.dispose();
    assert.equal(ws.routes.has(SETTINGS_ROUTE_PATH), true, '预设实例仍在，路由保留');
    assert.equal(ws.routes.has(VOICE_TARGET_ROUTE_PATH), true, '预设实例仍在，语音目标路由保留');
  } finally {
    await shutdownHost(hostPreset, home);
    hostGlobal.cleanup();
  }
  assert.equal(ws.routes.has(SETTINGS_ROUTE_PATH), false, '全部释放后路由移除');
  assert.equal(ws.routes.has(VOICE_TARGET_ROUTE_PATH), false, '全部释放后语音目标路由移除');
});

await test('规则段动态生效：无内容返回空串；rules/toolAuth=ask|session 分别/同时注入；systemPrompt=false 关闭', async () => {
  const home = freshDir('rules-home');
  const host = createMockHost();
  try {
    await plugin.apply(host.ctx, {
      home,
      warmup: false,
      engineCommand: process.execPath,
      engineArgs: [FAKE_ENGINE],
    });
    const section = host.sections.find((s) => s.name === RULES_SECTION_NAME);
    assert.ok(section);
    assert.equal(section.order, RULES_SECTION_ORDER);
    assert.equal(section.order, 124);
    assert.equal(section.interpolate, false);
    assert.equal(section.text(), '');

    const settingsFile = path.join(home, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ rules: '不要动微信', toolAuth: 'allow' }), 'utf8');
    let text = section.text();
    assert.ok(text.includes('不要动微信'));
    assert.ok(!text.includes('工具授权'));

    fs.writeFileSync(settingsFile, JSON.stringify({ rules: '', toolAuth: 'ask' }), 'utf8');
    text = section.text();
    assert.ok(!text.includes('不要动微信'));
    assert.ok(text.includes('工具授权'));
    assert.ok(text.includes('调用前先用一两句话向用户说明你想做什么'));
    assert.ok(text.includes('每次调用都询问'));

    fs.writeFileSync(settingsFile, JSON.stringify({ rules: '', toolAuth: 'session' }), 'utf8');
    text = section.text();
    assert.ok(text.includes('工具授权'));
    assert.ok(text.includes('本会话询问一次'));
    assert.ok(text.includes('置顶授权通知'));
    assert.ok(text.includes('调用前先用一两句话向用户说明你想做什么'));

    fs.writeFileSync(settingsFile, JSON.stringify({ rules: '   ', toolAuth: 'allow' }), 'utf8');
    assert.equal(section.text(), '', '只有空白 rules 视为空');

    // buildRulesText 冒烟（直接传快照）
    assert.equal(buildRulesText({ rules: '', toolAuth: 'allow', typingMode: 'gradual' }), '');
    const both = buildRulesText({ rules: 'R', toolAuth: 'ask', typingMode: 'instant' });
    assert.ok(both.includes('R') && both.includes('工具授权'));
    const sessionOnly = buildRulesText({ rules: '', toolAuth: 'session', typingMode: 'gradual' });
    assert.ok(sessionOnly.includes('本会话询问一次'));
    assert.ok(!sessionOnly.includes('每次调用都询问'));
  } finally {
    await shutdownHost(host, home);
  }

  // systemPrompt=false：规则段也不注册
  const offHome = freshDir('rules-off');
  const offHost = createMockHost();
  try {
    await plugin.apply(offHost.ctx, {
      home: offHome,
      warmup: false,
      systemPrompt: false,
      engineCommand: process.execPath,
      engineArgs: [FAKE_ENGINE],
    });
    assert.equal(offHost.sections.length, 0);
  } finally {
    await shutdownHost(offHost, offHome);
  }
});

await test('授权门集成（mock host）：ask 模式先弹窗；同意才执行、拒绝不执行；allow 模式直接执行；非 lens 不问', async () => {
  const home = freshDir('gate-home');
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ rules: '', toolAuth: 'ask', typingMode: 'gradual' }), 'utf8');
  const host = createMockHost();
  try {
    await plugin.apply(host.ctx, {
      home,
      warmup: false,
      engineCommand: process.execPath,
      engineArgs: [FAKE_ENGINE],
    });
    let executed = 0;
    const lensDef = host.tools.get('lens_act');
    assert.ok(lensDef);
    host.tools.set('lens_act', {
      ...lensDef,
      execute: async () => { executed += 1; return { ok: true, stub: true }; },
    });
    host.ctx.tools.register({
      name: 'other_tool',
      description: '不是 lens',
      parameters: { type: 'object', properties: {} },
      output: { schema: {}, render: () => [] },
      execute: async () => ({ ok: true, other: true }),
    });

    // 默认 approve：弹窗一次 → 执行
    const r1 = await host.callTool('lens_act', { actions: [{ action: 'type', text: 'x' }] }, 's_gate');
    assert.equal(r1.ok, true);
    assert.equal(r1.stub, true);
    assert.equal(executed, 1);
    assert.equal(host.ask.calls.length, 1);
    assert.equal(host.ask.calls[0].name, 'lens_act');
    assert.ok(host.ask.calls[0].reason.includes('lens_act ×1'));

    // 非 lens 工具不问
    const rOther = await host.callTool('other_tool', {}, 's_gate');
    assert.equal(rOther.ok, true);
    assert.equal(host.ask.calls.length, 1);

    // 拒绝：弹窗一次 → 不执行
    host.ask.setMode('reject');
    const r2 = await host.callTool('lens_act', { actions: [{ action: 'type', text: 'x' }] }, 's_gate');
    assert.equal(r2.isError, true);
    assert.equal(r2.error.code, 'user_rejected');
    assert.equal(executed, 1, '被拒绝后不得执行');
    assert.equal(host.ask.calls.length, 2);

    // 改回 allow：不再弹窗，直接执行
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ rules: '', toolAuth: 'allow', typingMode: 'gradual' }), 'utf8');
    host.ask.setMode('approve');
    const r3 = await host.callTool('lens_act', { actions: [{ action: 'type', text: 'x' }] }, 's_gate');
    assert.equal(r3.ok, true);
    assert.equal(executed, 2);
    assert.equal(host.ask.calls.length, 2, 'allow 模式不得再弹窗');
  } finally {
    await shutdownHost(host, home);
  }
});

/* ------------------------------------------------------------------ */
/* G. 打字方式（lens_act / 紧凑 lens / flowExec）                         */
/* ------------------------------------------------------------------ */

async function bootWithEngine(overrides = {}) {
  const home = overrides.home ?? freshDir('typing-home');
  const host = createMockHost();
  await plugin.apply(host.ctx, {
    home,
    warmup: false,
    ...(overrides.config ?? {}),
    engineCommand: process.execPath,
    engineArgs: [FAKE_ENGINE],
  });
  return { host, home };
}

async function callActAndReadPayload(boot, args) {
  const def = boot.host.tools.get('lens_act');
  assert.ok(def, 'lens_act 未注册');
  await def.execute(args, boot.host.execFor());
  const file = path.join(boot.home, 'last-act.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

await test('lens_act 默认打字 pace：未保存设置不覆盖 config.speed；显式保存 gradual→swift / instant→turbo；显式 pace/cps 优先', async () => {
  const home = freshDir('typing-act');
  const boot = await bootWithEngine({ home });
  try {
    // 1) 未保存设置：不注入 pace
    let payload = await callActAndReadPayload(boot, { actions: [{ action: 'type', text: '未设置' }] });
    assert.equal(payload.actions[0].pace, undefined);
    assert.equal(payload.actions[0].text, '未设置');

    // 2) 保存 instant → turbo
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ rules: '', toolAuth: 'allow', typingMode: 'instant' }), 'utf8');
    payload = await callActAndReadPayload(boot, { actions: [{ action: 'type', text: '快' }, { action: 'click', find: '框' }] });
    assert.equal(payload.actions[0].pace, 'turbo');
    assert.equal(payload.actions[1].pace, undefined);

    // 3) 显式 pace / cps 优先
    payload = await callActAndReadPayload(boot, { actions: [
      { action: 'type', text: '显式 pace', pace: 'natural' },
      { action: 'type', text: '显式 cps', cps: 200 },
    ] });
    assert.equal(payload.actions[0].pace, 'natural');
    assert.equal(payload.actions[1].pace, undefined);
    assert.equal(payload.actions[1].cps, 200);

    // 4) 保存 gradual → swift
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ rules: '', toolAuth: 'allow', typingMode: 'gradual' }), 'utf8');
    payload = await callActAndReadPayload(boot, { actions: [{ action: 'type', text: '慢' }] });
    assert.equal(payload.actions[0].pace, 'swift');

    // 5) notifyActRecorders 的 draft 不被 pace 污染：由 applyDefaultTypingPace 单测覆盖（不改原数组）
  } finally {
    await shutdownHost(boot.host, home);
  }
});

await test('紧凑模式 lens 工具（compactTools=true）同样应用默认打字 pace', async () => {
  const home = freshDir('typing-compact');
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ rules: '', toolAuth: 'allow', typingMode: 'instant' }), 'utf8');
  const boot = await bootWithEngine({ home, config: { compactTools: true } });
  try {
    assert.ok(boot.host.tools.has('lens'));
    const def = boot.host.tools.get('lens');
    assert.ok(!boot.host.tools.has('lens_act'), '紧凑模式不应单独注册 lens_act');
    await def.execute({ tool: 'act', args: { actions: [{ action: 'type', text: '紧凑输入' }] } }, boot.host.execFor());
    const payload = JSON.parse(fs.readFileSync(path.join(home, 'last-act.json'), 'utf8'));
    assert.equal(payload.actions[0].action, 'type');
    assert.equal(payload.actions[0].pace, 'turbo');
  } finally {
    await shutdownHost(boot.host, home);
  }
});

await test('flowExec type 步应用设置打字 pace（显式保存才注入；未保存保持无 pace）', async () => {
  const manifest = baseManifest({ name: 'type_pace_demo' });

  async function runOnce(patch) {
    const home = freshDir('flow-pace-home');
    const ws = freshFlowDir('flow-pace-ws');
    const store = createSettingsStore({ home });
    if (patch) store.update(patch);
    await seedApprovedFlow({
      home,
      workspace: ws,
      manifest,
      now: Date.now(),
      confirmMode: null,
      confirmFirstN: null,
    });
    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    const config = normalizeConfig({ home, flowsEnabled: true, takeover: true });
    const handle = installFlows(host.ctx, {
      config,
      home,
      bridge,
      logger: makeSilentLogger(),
      settings: store,
    });
    handle.manager.syncNow(null, ws);
    try {
      const res = await host.callTool('lens_flow_type_pace_demo', { text: '流程输入' }, 's_flow');
      assert.equal(res?.ok, true, JSON.stringify(res?.error ?? res));
      const actCalls = bridge.calls.filter((c) => c.op === 'act');
      const typeCall = actCalls.find((c) => c.payload.actions?.[0]?.action === 'type');
      assert.ok(typeCall, '应有 type 动作的 act 调用');
      return typeCall.payload.actions[0];
    } finally {
      host.dispose();
    }
  }

  const noSettings = await runOnce(null);
  assert.equal(noSettings.pace, undefined, '未保存设置时 flow type 不注入 pace（保持既有行为）');

  const swift = await runOnce({ typingMode: 'gradual' });
  assert.equal(swift.pace, 'swift');
  assert.equal(swift.text, '流程输入');

  const turbo = await runOnce({ typingMode: 'instant' });
  assert.equal(turbo.pace, 'turbo');
});

/* ------------------------------------------------------------------ */
/* H. 客户端 bundle（lazy-CJS）                                          */
/* ------------------------------------------------------------------ */

await test('lib/client.js：标准 lazy-CJS 包装；exports/inject/apply；locale 字典 zh/en 键齐全', () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'client.js'), 'utf8');
  assert.ok(source.includes('__ModuleLoader__.load('), '应为标准 lazy-CJS 客户端模块');
  assert.ok(source.includes("id: 'dsh-lens'"), '模块 id 应为包名 dsh-lens');
  assert.ok(!/from\s+['"]@deepseek-ai\//.test(source), '零 @deepseek-ai/* 依赖');
  assert.ok(!/require\(\s*['"](?!react['"])/.test(source), '只允许 require("react")');

  let captured = null;
  const fakeWindow = { __ModuleLoader__: { load(config) { captured = config; } } };
  new Function('window', source)(fakeWindow);
  assert.ok(captured);
  assert.equal(captured.id, 'dsh-lens');
  assert.equal(typeof captured.factory, 'function');

  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children }; },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
    useEffect() {},
    useCallback(fn) { return fn; },
    useRef(init) { return { current: init }; },
  };
  const required = [];
  const mod = captured.factory((name) => {
    required.push(name);
    assert.equal(name, 'react');
    return fakeReact;
  });
  assert.deepEqual(required, ['react']);
  assert.equal(mod.NS, 'settings.lens');
  assert.deepEqual(mod.inject, ['slots', 'locale']);
  assert.equal(typeof mod.apply, 'function');

  const effects = [];
  const locales = [];
  const slotCalls = [];
  let dicts = null;
  const ctx = {
    effect(fn, label) {
      const d = fn();
      effects.push({ label, d });
      return d;
    },
    locale: {
      register(ns, table) { locales.push({ ns, table }); dicts = table; return () => {}; },
      bind(ns) {
        assert.equal(ns, 'settings.lens');
        return (key) => (dicts && dicts.zh && Object.prototype.hasOwnProperty.call(dicts.zh, key) ? dicts.zh[key] : key);
      },
    },
    slots: {
      inject(name, fn) { slotCalls.push({ kind: 'inject', name }); return fn(); },
      register(options, component) { slotCalls.push({ kind: 'register', options, component }); return () => {}; },
    },
  };
  mod.apply(ctx);

  assert.equal(locales.length, 1);
  assert.equal(locales[0].ns, 'settings.lens');
  const zhKeys = Object.keys(locales[0].table.zh).sort();
  const enKeys = Object.keys(locales[0].table.en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh/en 字典键必须一致');
  assert.ok(zhKeys.length >= 25);
  for (const key of ['nav', 'title', 'intro', 'rulesTitle', 'rulesHint', 'authAsk', 'authAskDesc', 'authSession', 'authSessionDesc', 'authAllow', 'authAllowDesc', 'typingInstant', 'voiceMuteTitle', 'voiceMuteHint', 'voiceMuteOn', 'voiceMuteOnDesc', 'voiceMuteOff', 'voiceMuteOffDesc', 'save', 'savedNote']) {
    assert.ok(zhKeys.includes(key), '缺少键 ' + key);
    assert.ok(locales[0].table.zh[key].length > 0);
    assert.ok(locales[0].table.en[key].length > 0);
  }
  assert.equal(locales[0].table.zh.nav, 'Lens');
  assert.equal(locales[0].table.zh.authAsk, '每次调用都询问');
  assert.equal(locales[0].table.zh.authSession, '本会话询问一次');
  assert.equal(locales[0].table.zh.authAllow, '直接允许');
  assert.ok(locales[0].table.zh.authHint.includes('最上面'));
  assert.ok(locales[0].table.zh.authAskDesc.includes('不需要回到 DSH 页面'));
  assert.ok(locales[0].table.zh.authSessionDesc.includes('本会话后续调用不再询问'));
  assert.ok(source.includes("value: 'ask'") && source.includes("value: 'session'") && source.includes("value: 'allow'"));
  assert.ok(source.includes("s.toolAuth === 'session'"), '客户端读取时应保留 session 档位');
  assert.ok(locales[0].table.zh.rulesHint.includes('系统提示'));
  assert.ok(locales[0].table.zh.typingGradualDesc.includes('swift'));
  assert.ok(locales[0].table.zh.typingInstantDesc.includes('turbo'));
  assert.ok(locales[0].table.zh.voiceMuteHint.includes('自动恢复'));
  assert.ok(source.includes('voiceMuteOthers: draft.voiceMuteOthers'), '保存 payload 应带 voiceMuteOthers');
  assert.ok(source.includes('s.voiceMuteOthers !== false'), '读取设置时默认开');
  assert.ok(source.includes("value: 'on'") && source.includes("value: 'off'"), '开关两档');

  const injectCall = slotCalls.find((c) => c.kind === 'inject');
  assert.equal(injectCall.name, 'settings.section');
  assert.deepEqual(
    slotCalls.filter((c) => c.kind === 'inject').map((c) => c.name),
    ['settings.section', 'sidebar.workspaces.session.row.action', 'sidebar.session.row.trailing'],
  );
  const reg = slotCalls.find((c) => c.kind === 'register');
  assert.ok(reg);
  assert.equal(reg.options.name, 'settings.section');
  assert.equal(reg.options.id, 'cu-lens');
  assert.equal(reg.options.order, 60);
  assert.equal(typeof reg.options.label, 'function');
  assert.equal(reg.options.label(), 'Lens');
  assert.equal(typeof reg.component, 'function');

  // 会话行语音按钮 / 角标插槽（只显示标题，不显示 sessionId）
  const voiceBtnReg = slotCalls.find((c) => c.kind === 'register' && c.options.name === 'sidebar.workspaces.session.row.action');
  assert.ok(voiceBtnReg);
  assert.equal(voiceBtnReg.options.id, 'cu-lens-voice-target');
  assert.equal(voiceBtnReg.options.order, 300);
  assert.equal(typeof voiceBtnReg.component, 'function');
  const voiceBadgeReg = slotCalls.find((c) => c.kind === 'register' && c.options.name === 'sidebar.session.row.trailing');
  assert.ok(voiceBadgeReg);
  assert.equal(voiceBadgeReg.options.id, 'cu-lens-voice-target');
  assert.equal(voiceBadgeReg.options.order, 50);
  assert.equal(typeof voiceBadgeReg.component, 'function');
  const voiceInjected = voiceBtnReg.options.inject();
  assert.equal(typeof voiceInjected.t, 'function');
  assert.equal(voiceInjected.t('voiceBadgeLocked'), '锁定');
  assert.equal(voiceBtnReg.component({ t: voiceInjected.t, sessionId: 's1', displayTitle: '会话一' }), null, '未加载/不可用时不渲染');
  assert.equal(voiceBadgeReg.component({ t: voiceInjected.t, sessionId: 's1' }), null);
  for (const key of ['voiceAria', 'voiceClickHint', 'voiceOnce', 'voiceOnceHint', 'voiceLocked', 'voiceLockedHint', 'voiceBadgeOnce', 'voiceBadgeOnceTitle', 'voiceBadgeLocked', 'voiceBadgeLockedTitle']) {
    assert.ok(zhKeys.includes(key), '缺少键 ' + key);
    assert.ok(locales[0].table.zh[key].length > 0 && locales[0].table.en[key].length > 0);
  }
  assert.ok(!/sessionId/.test(locales[0].table.zh.voiceLockedHint || ''));

  const injected = reg.options.inject();
  assert.equal(typeof injected.t, 'function');
  assert.equal(injected.t('title'), 'Lens 设置');
  assert.equal(typeof injected.api.load, 'function');
  assert.equal(typeof injected.api.save, 'function');

  // 初始（loading）渲染可跑通
  const initial = reg.component({ t: injected.t, api: injected.api });
  assert.equal(initial.type, 'section');
  assert.equal(initial.props.className, 'lens-set-root');
  assert.ok(initial.children.some((child) => child && child.type === 'h2'));
  assert.ok(initial.children.some((child) => child && child.type === 'p' && child.children[0] === '正在读取设置…'));
});

await test('lib/client.js api：GET/POST 走 /lens/settings，带 content-type 与 same-origin；网络失败归一为 network', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'client.js'), 'utf8');
  let captured = null;
  new Function('window', source)({ __ModuleLoader__: { load(c) { captured = c; } } });
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children }; },
    useState(init) { return [init, () => {}]; },
    useEffect() {},
    useCallback(fn) { return fn; },
    useRef(init) { return { current: init }; },
  };
  const mod = captured.factory(() => fakeReact);
  let injected = null;
  mod.apply({
    effect(fn) { return fn(); },
    locale: { register() { return () => {}; }, bind() { return (k) => k; } },
    slots: {
      inject(name, fn) { return fn(); },
      register(options) { if (options.name === 'settings.section') injected = options.inject(); return () => {}; },
    },
  });

  const calls = [];
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return {
        status: 200,
        async json() {
          return {
            ok: true,
            settings: { rules: '', toolAuth: 'allow', typingMode: 'gradual' },
            defaults: SETTINGS_DEFAULTS,
            limits: { maxRulesChars: MAX_RULES_CHARS },
          };
        },
      };
    };
    const loaded = await injected.api.load();
    assert.equal(loaded.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/lens/settings');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.credentials, 'same-origin');
    assert.equal(calls[0].init.body, undefined);

    const patch = { rules: '规则', toolAuth: 'ask', typingMode: 'instant' };
    const saved = await injected.api.save(patch);
    assert.equal(saved.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(calls[1].init.headers['content-type'], 'application/json');
    assert.equal(calls[1].init.credentials, 'same-origin');
    assert.deepEqual(JSON.parse(calls[1].init.body), patch);

    // 服务端 ok:false 原样返回
    globalThis.fetch = async () => ({ status: 403, async json() { return { ok: false, error: { code: 'forbidden', message: 'owner access required' } }; } });
    const denied = await injected.api.load();
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'forbidden');

    // 非 JSON 响应 → bad_response 或 forbidden
    globalThis.fetch = async () => ({ status: 500, async json() { throw new Error('not json'); } });
    const bad = await injected.api.save(patch);
    assert.equal(bad.ok, false);
    assert.ok(bad.error.code === 'bad_response' || bad.error.code === 'network');

    // 网络异常 → network
    globalThis.fetch = async () => { throw new Error('offline'); };
    const net = await injected.api.load();
    assert.equal(net.ok, false);
    assert.equal(net.error.code, 'network');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await test('lib/client.js 语音目标：会话行按钮/角标订阅 /lens/voice-target；单击串行 POST；状态变化后显示下一条/锁定', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'client.js'), 'utf8');
  let captured = null;
  const intervals = [];
  const fakeWindow = {
    __ModuleLoader__: { load(capturedConfig) { captured = capturedConfig; } },
    setInterval(fn, ms) {
      const id = intervals.length + 1;
      intervals.push({ fn, ms, cleared: false });
      return id;
    },
    clearInterval(id) {
      const item = intervals[id - 1];
      if (item) item.cleared = true;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  new Function('window', source)(fakeWindow);
  const hooks = new Map();
  let currentKey = 'default';
  let cursor = 0;
  let pending = [];
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState(init) {
      const index = cursor++;
      let list = hooks.get(currentKey);
      if (!list) { list = []; hooks.set(currentKey, list); }
      if (!(index in list)) list[index] = { value: typeof init === 'function' ? init() : init };
      const slot = list[index];
      return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useEffect(fn, deps) {
      const index = cursor++;
      let list = hooks.get(currentKey);
      if (!list) { list = []; hooks.set(currentKey, list); }
      const prev = list[index];
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((dep, i) => dep !== prev.deps[i]);
      if (!changed) return;
      const slot = prev || { deps: null, cleanup: null };
      list[index] = slot;
      slot.deps = deps || [];
      pending.push(() => {
        if (typeof slot.cleanup === 'function') slot.cleanup();
        slot.cleanup = fn() || null;
      });
    },
    useCallback(fn) { return fn; },
    useRef(init) {
      const index = cursor++;
      let list = hooks.get(currentKey);
      if (!list) { list = []; hooks.set(currentKey, list); }
      if (!(index in list)) list[index] = { current: init };
      return list[index];
    },
  };
  function beginRender(key) {
    currentKey = key;
    cursor = 0;
    pending = [];
  }
  function flushEffects() {
    const queue = pending;
    pending = [];
    for (const fn of queue) fn();
  }
  function unmountAll() {
    for (const list of hooks.values()) {
      for (const slot of list) {
        if (slot && typeof slot.cleanup === 'function') slot.cleanup();
      }
    }
  }
  function useHook(component, key, props) {
    beginRender(key);
    const tree = component(props);
    flushEffects();
    return tree;
  }

  const mod = captured.factory(() => fakeReact);
  let serverTarget = { mode: 'none', sessionId: null, title: '' };
  const calls = [];
  const originalFetch = globalThis.fetch;
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const originalDocument = globalThis.document;
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, method, body, headers: options.headers || {}, credentials: options.credentials });
    if (method === 'POST' && body && body.action === 'click') {
      if (serverTarget.mode === 'none') serverTarget = { mode: 'once', sessionId: body.sessionId, title: body.title || '' };
      else if (serverTarget.mode === 'once' && serverTarget.sessionId === body.sessionId) serverTarget = { mode: 'locked', sessionId: body.sessionId, title: body.title || serverTarget.title };
      else serverTarget = { mode: 'none', sessionId: null, title: '' };
      return {
        status: 200,
        async json() {
          return { ok: true, available: true, target: serverTarget, action: serverTarget.mode === 'locked' ? 'locked' : 'armed', doubleClickMs: 2000 };
        },
      };
    }
    return { status: 200, async json() { return { ok: true, available: true, target: serverTarget, doubleClickMs: 2000 }; } };
  };
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  try {
    const registrations = [];
    let dicts = null;
    mod.apply({
      effect(fn) { return fn(); },
      locale: {
        register(ns, table) { dicts = table; return () => {}; },
        bind() { return (key) => (dicts && dicts.zh && Object.prototype.hasOwnProperty.call(dicts.zh, key) ? dicts.zh[key] : key); },
      },
      slots: {
        inject(name, fn) { return fn(); },
        register(options, component) { registrations.push({ options, component }); return () => {}; },
      },
    });
    const btnReg = registrations.find((r) => r.options.name === 'sidebar.workspaces.session.row.action');
    const badgeReg = registrations.find((r) => r.options.name === 'sidebar.session.row.trailing');
    assert.ok(btnReg && badgeReg);
    const tBtn = btnReg.options.inject().t;
    const tBadge = badgeReg.options.inject().t;

    const btnProps = { t: tBtn, sessionId: 's1', displayTitle: '会话一' };
    const badgeProps = { t: tBadge, sessionId: 's1' };
    assert.equal(useHook(btnReg.component, 'btn:s1', btnProps), null, '首次加载完成前不渲染');
    assert.equal(useHook(badgeReg.component, 'badge:s1', badgeProps), null);
    await settle();
    assert.equal(intervals.length, 1, '多行共用同一个轮询定时器');
    assert.equal(intervals[0].ms, 1500);
    const get1 = calls.find((c) => c.method === 'GET');
    assert.equal(get1.url, '/lens/voice-target');
    assert.equal(get1.credentials, 'same-origin');

    const btn = useHook(btnReg.component, 'btn:s1', btnProps);
    assert.equal(btn.type, 'button');
    assert.equal(btn.props.className, 'lens-voice-btn');
    assert.equal(btn.props['aria-pressed'], 'false');
    assert.match(btn.props.title, /单击 = 下一条/);

    let stopped = false;
    btn.props.onClick({ stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
    await settle();
    const post1 = calls.find((c) => c.method === 'POST');
    assert.equal(post1.url, '/lens/voice-target');
    assert.deepEqual(post1.body, { action: 'click', sessionId: 's1', title: '会话一' });
    assert.equal(post1.headers['content-type'], 'application/json');

    const btnOnce = useHook(btnReg.component, 'btn:s1', btnProps);
    assert.match(btnOnce.props.className, /lens-voice-btn-once/);
    assert.equal(btnOnce.props['aria-pressed'], 'true');
    const badgeOnce = useHook(badgeReg.component, 'badge:s1', badgeProps);
    assert.equal(badgeOnce.type, 'span');
    assert.match(badgeOnce.props.className, /lens-voice-badge-once/);
    assert.deepEqual(badgeOnce.children, ['下一条']);

    btnOnce.props.onClick({ stopPropagation() {} });
    await settle();
    const btnLocked = useHook(btnReg.component, 'btn:s1', btnProps);
    assert.match(btnLocked.props.className, /lens-voice-btn-locked/);
    const badgeLocked = useHook(badgeReg.component, 'badge:s1', badgeProps);
    assert.match(badgeLocked.props.className, /lens-voice-badge-locked/);
    assert.deepEqual(badgeLocked.children, ['锁定']);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 2);

    unmountAll();
    assert.equal(intervals[0].cleared, true, '所有行卸载后停止轮询');
  } finally {
    globalThis.fetch = originalFetch;
    if (hadDocument) globalThis.document = originalDocument;
    else delete globalThis.document;
  }
});

console.log('RESULT settings pass=' + pass + ' fail=' + fail);
process.exitCode = fail > 0 ? 1 : 0;

process.on('exit', () => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // 临时目录清不掉不影响结论
  }
});
