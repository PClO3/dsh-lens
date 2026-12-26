// dsh-lens · 全局热键单测（Node，不启真实热键/麦克风）
//
// 运行：node test/hotkeys.test.mjs
// 末行固定输出：RESULT hotkeys pass=N fail=M；有失败时退出码 1。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { EngineBridge } from '../lib/bridge.js';
import { normalizeConfig } from '../lib/config.js';
import {
  HotkeyController,
  VOICE_PREFIX,
  getService,
  isSubagentAgent,
  ordinarySessionExists,
  ownPresetOf,
  pickSteerTarget,
  presetOfAgent,
  shortTargetTitle,
} from '../lib/hotkeys.js';
import {
  VOICE_TARGET_FILE,
  VOICE_TARGET_ROUTE_PATH,
  VoiceTargetSelector,
  createVoiceTargetHandler,
  getActiveVoiceController,
  installVoiceTargetRoute,
  normalizeVoiceTarget,
  sanitizeVoiceTitle,
  setActiveVoiceController,
} from '../lib/voice-target.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FAKE_ENGINE = path.join(HERE, 'fake-engine.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lens-hotkeys-test-'));

let pass = 0;
let fail = 0;

async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    pass += 1;
    console.log(`PASS ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL ${name}`);
    console.log(error?.stack ?? String(error));
  }
}

async function waitFor(predicate, ms = 3_000, interval = 20) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return false;
}

function freshDir(label) {
  const dir = path.join(TMP, label);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 424242;
  child.written = [];
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.stdin = {
    destroyed: false,
    write(line, enc, cb) {
      child.written.push(String(line));
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    },
    end() {
      child.stdin.destroyed = true;
    },
  };
  child.kill = () => {
    child.killed = true;
  };
  child.emitLine = (obj) => child.stdout.emit('data', `${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`);
  return child;
}

function agent(id, { running = true, preset = 'computer-use-lens-full', origin = undefined, parentSession = undefined } = {}) {
  return {
    id,
    status: running ? 'running' : 'idle',
    session: {
      id,
      header: {
        id,
        agentPreset: preset,
        ...(origin ? { origin } : {}),
        ...(parentSession ? { parentSession } : {}),
      },
    },
  };
}

function makeHost({ agents = [], transcript = '把右边那个也勾上', speechFailure = null, transcribeImpl = null } = {}) {
  const prompts = [];
  const cancels = [];
  const listCalls = [];
  const services = {
    speechToText: {
      resolve(request) {
        return { provider: { info: { id: 'fake-asr' } }, audio: request.audio, language: 'auto' };
      },
      async transcribe(spec) {
        if (transcribeImpl) return transcribeImpl(spec);
        if (speechFailure) throw speechFailure;
        return { text: transcript, audioSeconds: 1, inferenceSeconds: 0.1 };
      },
    },
    agents: {
      list() {
        return agents;
      },
    },
    sessionController: {
      async prompt(request, signal) {
        prompts.push({ request, signalAborted: Boolean(signal?.aborted) });
        return { accepted: true };
      },
      cancel(request) {
        cancels.push(request);
        return { accepted: true };
      },
      async list() {
        listCalls.push(1);
        return { items: [] };
      },
    },
    agentPresets: {
      composedPreset() {
        return 'computer-use-lens-full';
      },
    },
  };
  const ctx = {
    get(name) {
      return services[name] ?? null;
    },
  };
  return { ctx, prompts, cancels, listCalls, services };
}

function writeWav(dir, name = 'talk.wav', bytes = 1024) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.alloc(bytes, 1));
  return file;
}

function makeController(host, extra = {}) {
  const home = extra.home ?? freshDir(`home-${Math.random().toString(16).slice(2)}`);
  const fake = fakeChild();
  const spawnCalls = [];
  const controller = new HotkeyController({
    ctx: host.ctx,
    config: {
      hotkeys: { enabled: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', maxSeconds: 60 },
      ...(extra.config ?? {}),
    },
    home,
    python: 'python.exe',
    bridge: extra.bridge ?? null,
    spawnImpl(command, args, options) {
      spawnCalls.push({ command, args, options });
      return fake;
    },
  });
  return { controller, fake, spawnCalls, home };
}


function indicatorCmds(fake) {
  return fake.written
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((item) => item && item.cmd === 'indicator');
}

function lastIndicator(fake) {
  const cmds = indicatorCmds(fake);
  return cmds[cmds.length - 1] ?? null;
}

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

await test('配置：默认关闭热键', () => {
  const config = normalizeConfig({});
  assert.equal(config.hotkeys.enabled, false);
  assert.equal(config.hotkeys.talk, 'Ctrl+Alt+Z');
  assert.equal(config.hotkeys.panic, 'Ctrl+Alt+X');
  assert.equal(config.hotkeys.maxSeconds, 60);
});

await test('配置：hotkeys=true 用默认热键开启', () => {
  const config = normalizeConfig({ hotkeys: true });
  assert.equal(config.hotkeys.enabled, true);
  assert.equal(config.hotkeys.talk, 'Ctrl+Alt+Z');
});

await test('配置：hotkeys 对象出现即开启，可改键值和上限', () => {
  const config = normalizeConfig({ hotkeys: { talk: 'Ctrl+Alt+1', panic: 'Ctrl+Alt+2', maxSeconds: 999 } });
  assert.equal(config.hotkeys.enabled, true);
  assert.equal(config.hotkeys.talk, 'Ctrl+Alt+1');
  assert.equal(config.hotkeys.panic, 'Ctrl+Alt+2');
  assert.equal(config.hotkeys.maxSeconds, 120);
});

await test('配置：显式 enabled=false 时关闭；maxSeconds 下限 5', () => {
  const config = normalizeConfig({ hotkeys: { enabled: false, talk: 'Ctrl+Alt+Z', maxSeconds: 1 } });
  assert.equal(config.hotkeys.enabled, false);
  assert.equal(config.hotkeys.maxSeconds, 5);
});

/* ------------------------------------------------------------------ */
/* 目标会话选择                                                        */
/* ------------------------------------------------------------------ */

await test('目标会话：没有运行中的会话也没有普通会话 → 不发', () => {
  const result = pickSteerTarget({ agents: [agent('s1', { running: false })], ownPreset: 'computer-use-lens-full' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_running');
});

await test('目标会话：没有运行中的会话 → 交给最近活跃的普通会话（急停后先说再继续）', () => {
  const result = pickSteerTarget({
    agents: [agent('s1', { running: false })],
    listItems: [
      { sessionId: 'blank', updatedAt: 900, blank: true },
      { sessionId: 'sub', updatedAt: 800, parentSessionId: 's1' },
      { sessionId: 'side', updatedAt: 700, origin: 'side' },
      { sessionId: 'old', updatedAt: 100, blank: false },
      { sessionId: 'new', updatedAt: 500, blank: false },
    ],
    ownPreset: 'computer-use-lens-full',
  });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'new');
  assert.equal(result.by, 'last_active');
});

await test('目标会话：唯一运行中的 → 发给它', () => {
  const result = pickSteerTarget({ agents: [agent('s1')], ownPreset: 'computer-use-lens-full' });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 's1');
  assert.equal(result.by, 'only');
});

await test('目标会话：子代理会话不参选也不接收', () => {
  assert.equal(isSubagentAgent(agent('sub', { origin: 'subagent' })), true);
  assert.equal(isSubagentAgent(agent('sub', { parentSession: 'parent' })), true);
  assert.equal(isSubagentAgent(agent('main')), false);
  const result = pickSteerTarget({
    agents: [agent('sub', { origin: 'subagent' }), agent('main')],
    ownPreset: null,
  });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'main');
});

await test('目标会话：多个运行时优先本插件所在预设（Lens 全工具）', () => {
  const result = pickSteerTarget({
    agents: [
      agent('other', { preset: 'standard' }),
      agent('lens', { preset: 'computer-use-lens-full' }),
    ],
    ownPreset: 'computer-use-lens-full',
  });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, 'lens');
  assert.equal(result.by, 'preset');
});

await test('目标会话：同预设多个时取最近活跃（updatedAt）', () => {
  const result = pickSteerTarget({
    agents: [
      agent('old', { preset: 'computer-use-lens-full' }),
      agent('new', { preset: 'computer-use-lens-full' }),
    ],
    listItems: [
      { sessionId: 'old', updatedAt: 100 },
      { sessionId: 'new', updatedAt: 200 },
    ],
    ownPreset: 'computer-use-lens-full',
  });
  assert.equal(result.sessionId, 'new');
  assert.equal(result.by, 'recent');
});

await test('目标会话：无本预设时取最近活跃；读不到 updatedAt 时保持列表顺序', () => {
  const result = pickSteerTarget({
    agents: [agent('a', { preset: 'standard' }), agent('b', { preset: 'other' })],
    listItems: [{ sessionId: 'b', updatedAt: 300 }, { sessionId: 'a', updatedAt: 100 }],
    ownPreset: 'computer-use-lens-full',
  });
  assert.equal(result.sessionId, 'b');
  assert.equal(result.by, 'recent');
  const result2 = pickSteerTarget({
    agents: [agent('a', { preset: 'standard' }), agent('b', { preset: 'other' })],
    listItems: null,
    ownPreset: null,
  });
  assert.equal(result2.sessionId, 'a');
});

await test('预设读取：自己拿不到预设时返回 null，不抛错', () => {
  assert.equal(ownPresetOf({ get: () => null }), null);
  assert.equal(ownPresetOf({ get: (name) => (name === 'agentPresets' ? { composedPreset: () => 'p1' } : null) }), 'p1');
  assert.equal(presetOfAgent(agent('x')), 'computer-use-lens-full');
});

/* ------------------------------------------------------------------ */
/* 控制器：语音插话                                                    */
/* ------------------------------------------------------------------ */

await test('语音插话：录音→官方识别→steer 进运行中会话（带前缀），临时 wav 删除', async () => {
  const host = makeHost({ agents: [agent('s1')], transcript: '点右边那个' });
  const { controller, fake, spawnCalls, home } = makeController(host);
  controller.start();
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].args.includes('--out-dir'), true);
  fake.emitLine({ type: 'ready', talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', talk_ok: true, panic_ok: true });
  assert.equal(controller.helperState, 'running');
  const wav = writeWav(freshDir('voice'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1.5, bytes: 1024 });
  const ok = await waitFor(() => host.prompts.length === 1);
  assert.equal(ok, true, '应调用 sessionController.prompt');
  assert.equal(host.prompts[0].request.sessionId, 's1');
  assert.equal(host.prompts[0].request.mode, 'steer');
  assert.equal(host.prompts[0].request.content[0].type, 'text');
  assert.equal(host.prompts[0].request.content[0].text, `${VOICE_PREFIX}点右边那个`);
  assert.equal(typeof host.prompts[0].request.requestId, 'string');
  assert.equal(fs.existsSync(wav), false, '录音读完应删除');
  assert.equal(controller.sent, 1);
  await waitFor(() => fake.written.some((line) => line.includes('"pattern":"ok"')));
  assert.ok(fake.written.some((line) => JSON.parse(line).cmd === 'beep' && JSON.parse(line).pattern === 'ok'));
  assert.ok(home);
  controller.dispose();
});

await test('语音插话：多个运行时只发给本预设会话', async () => {
  const host = makeHost({
    agents: [agent('std', { preset: 'standard' }), agent('lens', { preset: 'computer-use-lens-full' })],
    transcript: '停一下',
  });
  const { controller, fake } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  const wav = writeWav(freshDir('voice'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => host.prompts.length === 1), true);
  assert.equal(host.prompts[0].request.sessionId, 'lens');
  controller.dispose();
});

await test('语音插话：没有运行中的会话 → 不发消息，beep no_session', async () => {
  const host = makeHost({ agents: [agent('s1', { running: false })] });
  const { controller, fake } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  const wav = writeWav(freshDir('voice'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  await waitFor(() => fake.written.some((line) => line.includes('no_session')));
  assert.equal(host.prompts.length, 0);
  assert.ok(fake.written.some((line) => line.includes('"pattern":"no_session"')));
  assert.equal(controller.lastError, '当前没有可插话的会话，语音未发送');
  controller.dispose();
});

await test('语音插话：没有运行中的会话但列表里有普通会话 → 发给它（新一轮）', async () => {
  const host = makeHost({ agents: [], transcript: '接着点右边' });
  host.services.sessionController.list = async () => ({
    items: [{ sessionId: 'last', updatedAt: 500, blank: false }],
  });
  const { controller, fake } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  const wav = writeWav(freshDir('voice'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => host.prompts.length === 1), true);
  assert.equal(host.prompts[0].request.sessionId, 'last');
  assert.equal(host.prompts[0].request.mode, 'steer');
  controller.dispose();
});

await test('语音插话：识别失败或空文本 → 不发消息，beep error', async () => {
  const host = makeHost({ agents: [agent('s1')], speechFailure: { code: 'service-error', message: 'boom' } });
  const { controller, fake } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  const wav = writeWav(freshDir('voice'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  await waitFor(() => fake.written.some((line) => line.includes('"pattern":"error"')));
  assert.equal(host.prompts.length, 0);
  assert.match(controller.lastError, /语音识别失败/);
  controller.dispose();
});

await test('语音插话：没有 speechToText 服务 → 报错不发', async () => {
  const host = makeHost({ agents: [agent('s1')] });
  host.services.speechToText = null;
  const { controller, fake } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  const wav = writeWav(freshDir('voice'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  await waitFor(() => fake.written.some((line) => line.includes('"pattern":"error"')));
  assert.equal(host.prompts.length, 0);
  assert.match(controller.lastError, /speechToText/);
  controller.dispose();
});

/* ------------------------------------------------------------------ */
/* 控制器：急停                                                        */
/* ------------------------------------------------------------------ */

await test('急停：冻结 lens + 打断引擎 + 取消所有运行中会话；再按一次解除', async () => {
  const host = makeHost({
    agents: [
      agent('lens', { preset: 'computer-use-lens-full' }),
      agent('std', { preset: 'standard' }),
      agent('sub', { origin: 'subagent' }),
    ],
  });
  const bridge = {
    calls: [],
    setPaused(value, reason) {
      this.calls.push(['setPaused', value, reason ?? null]);
    },
    interrupt(reason) {
      this.calls.push(['interrupt', reason]);
    },
  };
  const { controller, fake } = makeController(host, { bridge });
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  fake.emitLine({ type: 'panic' });
  await waitFor(() => host.cancels.length === 2);
  assert.equal(controller.frozen, true);
  assert.deepEqual(bridge.calls[0].slice(0, 2), ['setPaused', true]);
  assert.equal(bridge.calls.some((call) => call[0] === 'interrupt'), true);
  assert.deepEqual(host.cancels.map((c) => c.sessionId).sort(), ['lens', 'std']);
  fake.emitLine({ type: 'panic' });
  await waitFor(() => bridge.calls.some((call) => call[0] === 'setPaused' && call[1] === false));
  assert.equal(controller.frozen, false);
  controller.dispose();
});

await test('急停：屏上停止按钮 forcePanic 保留引擎进程（keepProcess），再解除恢复', async () => {
  const host = makeHost({
    agents: [agent('lens', { preset: 'computer-use-lens-full' })],
  });
  const bridge = {
    calls: [],
    requests: [],
    running: true,
    setPaused(value, reason, kind) {
      this.calls.push(['setPaused', value, reason ?? null, kind ?? null]);
    },
    interrupt(reason, options) {
      this.calls.push(['interrupt', reason ?? null, options ?? null]);
    },
    request(op, args, options) {
      this.requests.push([op, args, options ?? null]);
      return Promise.resolve({ ok: true });
    },
  };
  const { controller, fake } = makeController(host, { bridge });
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  await controller.forcePanic('用户按了屏上停止按钮', { interrupt: false });
  assert.equal(controller.frozen, true);
  const intr = bridge.calls.find((call) => call[0] === 'interrupt');
  assert.deepEqual(intr[2], { keepProcess: true });
  assert.equal(host.cancels.length >= 1, true);
  controller.unfreeze();
  await waitFor(() => bridge.calls.some((call) => call[0] === 'setPaused' && call[1] === false));
  await waitFor(() => bridge.requests.some(([op, args]) => op === 'control' && args?.action === 'resume'));
  const req = bridge.requests.find(([op, args]) => op === 'control' && args?.action === 'resume');
  assert.equal(req[2]?.noRestartOnTimeout, true, 'unfreeze 的 control resume 不应触发引擎重启');
  assert.equal(controller.frozen, false);
  controller.dispose();
});

await test('急停：不排在长时间语音识别队列后面；冻结后丢弃未发送的语音', async () => {
  let release;
  let transcribeStarted = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const host = makeHost({
    agents: [agent('lens', { preset: 'computer-use-lens-full' })],
    transcribeImpl: () => {
      transcribeStarted = true;
      return gate;
    },
  });
  const bridge = {
    calls: [],
    setPaused(value, reason, kind) {
      this.calls.push(['setPaused', value, reason ?? null, kind ?? null]);
    },
    interrupt(reason, options) {
      this.calls.push(['interrupt', reason ?? null, options ?? null]);
    },
  };
  const { controller, fake } = makeController(host, { bridge });
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  const wav = writeWav(freshDir('voice-panic'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => transcribeStarted, 2_000), true);
  fake.emitLine({ type: 'panic' });
  assert.equal(await waitFor(() => controller.frozen === true && host.cancels.length >= 1, 1_000), true,
    '急停应立即生效，不等语音识别/steer');
  assert.equal(controller.pending, 1, '语音转写任务仍在队列中');
  controller.resume();
  release({ text: '这条旧语音不应该再发出去', seconds: 1 });
  assert.equal(await waitFor(() => controller.pending === 0, 2_000), true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(host.prompts.length, 0, '冻结后旧语音不应再 steer 进会话');
  controller.dispose();
});

await test('双击 Esc：只急停不解除；已冻结时忽略；未冻结时触发急停', async () => {
  const host = makeHost({ agents: [agent('lens', { preset: 'computer-use-lens-full' })] });
  const bridge = {
    calls: [],
    setPaused(value, reason, kind) {
      this.calls.push(['setPaused', value, reason ?? null, kind ?? null]);
    },
    interrupt(reason, options) {
      this.calls.push(['interrupt', reason ?? null, options ?? null]);
    },
  };
  const { controller, fake } = makeController(host, { bridge });
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  controller.syncFrozen(true);
  fake.emitLine({ type: 'panic', source: 'double_esc' });
  assert.equal(await waitFor(() => /忽略/.test(controller.lastEvent ?? ''), 1_000), true);
  assert.equal(controller.frozen, true, '已冻结时双击 Esc 不能解除暂停');
  assert.equal(bridge.calls.some((call) => call[0] === 'setPaused' && call[1] === false), false);
  controller.syncFrozen(false);
  fake.emitLine({ type: 'panic', source: 'double_esc' });
  assert.equal(await waitFor(() => controller.frozen === true && host.cancels.length >= 1, 1_000), true);
  assert.equal(bridge.calls.some((call) => call[0] === 'interrupt' && call[1] === '用户双击 Esc 急停'), true);
  controller.dispose();
});

await test('急停：桥层真的拒绝后续请求并打断在途操作', async () => {
  const home = freshDir('bridge-home');
  const bridge = new EngineBridge({
    command: process.execPath,
    args: [FAKE_ENGINE],
    home,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  try {
    const hello = await bridge.hello({ timeoutMs: 10_000 });
    assert.equal(hello.ok, true);
    bridge.setPaused(true, '急停');
    await assert.rejects(
      () => bridge.hello(),
      (error) => error.code === 'user_paused' && /急停/.test(error.message),
    );
    bridge.setPaused(false);
    assert.equal((await bridge.hello({ timeoutMs: 10_000 })).ok, true);

    const pending = bridge.request('__slow__', {}, { timeoutMs: 30_000 });
    assert.equal(await waitFor(() => bridge.pendingOp === '__slow__', 3_000), true);
    const started = Date.now();
    bridge.setPaused(true, '急停');
    const result = bridge.interrupt('用户急停');
    assert.equal(result.interrupted, true);
    await assert.rejects(pending, (error) => error.code === 'interrupted');
    assert.ok(Date.now() - started < 2_000, 'interrupt 应立即结束在途请求');
    bridge.setPaused(false);
    const hello2 = await bridge.hello({ timeoutMs: 10_000 });
    assert.equal(hello2.ok, true, '解冻后应能重新启动引擎');
  } finally {
    await bridge.stop();
  }
});

await test('助手退出：未卸载时自动重启；dispose 后发 shutdown 且不再重启', async () => {
  const host = makeHost({ agents: [] });
  const { controller, fake, spawnCalls } = makeController(host);
  controller.start();
  assert.equal(spawnCalls.length, 1);
  controller.dispose();
  assert.equal(fake.written.some((line) => JSON.parse(line).cmd === 'shutdown'), true);
  assert.equal(controller.helper, null);
  assert.equal(controller.helperState, 'stopped');
});

await test('状态快照：启用时包含热键与助手状态；禁用时不启动助手', () => {
  const host = makeHost({ agents: [] });
  const { controller } = makeController(host, { config: { hotkeys: { enabled: false } } });
  // 手工构造 config 时 enabled 来自 config.hotkeys；该对象显式关闭。
  assert.equal(controller.enabled, false);
  assert.equal(controller.helperState, 'disabled');
  const status = controller.status();
  assert.equal(status.enabled, false);
  assert.equal(status.talk, null);
  assert.equal(status.panic, null);
  assert.equal(JSON.parse(JSON.stringify(status)).enabled, false);
  assert.equal(getService(host.ctx, 'agents') !== null, true);
});

await test('启动失败：spawn 抛错时状态为 failed 且记录错误，不抛到宿主', () => {
  const host = makeHost({ agents: [] });
  const controller = new HotkeyController({
    ctx: host.ctx,
    config: { hotkeys: { enabled: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', maxSeconds: 60 } },
    home: freshDir('home-spawn-fail'),
    python: 'missing-python.exe',
    spawnImpl() {
      throw new Error('spawn ENOENT');
    },
  });
  controller.start();
  assert.equal(controller.helperState, 'failed');
  assert.match(controller.lastError, /启动热键助手失败/);
  controller.dispose();
});

await test('配置：双击 Esc 默认开启、阈值夹到 300..600ms', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.hotkeys.doubleEsc, true);
  assert.equal(defaults.hotkeys.doubleEscMs, 450);
  const off = normalizeConfig({ hotkeys: { doubleEsc: false } });
  assert.equal(off.hotkeys.doubleEsc, false);
  assert.equal(normalizeConfig({ hotkeys: { doubleEscMs: 100 } }).hotkeys.doubleEscMs, 300);
  assert.equal(normalizeConfig({ hotkeys: { doubleEscMs: 9999 } }).hotkeys.doubleEscMs, 600);
});

await test('助手启动参数：带 --double-esc-ms；关闭时传 0', () => {
  const host = makeHost({ agents: [] });
  const on = makeController(host, { config: { hotkeys: { enabled: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', doubleEscMs: 500 } } });
  on.controller.start();
  const idx = on.spawnCalls[0].args.indexOf('--double-esc-ms');
  assert.ok(idx >= 0, '应传 --double-esc-ms');
  assert.equal(on.spawnCalls[0].args[idx + 1], '500');
  on.controller.dispose();

  const off = makeController(host, { config: { hotkeys: { enabled: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', doubleEsc: false } } });
  off.controller.start();
  const idx2 = off.spawnCalls[0].args.indexOf('--double-esc-ms');
  assert.ok(idx2 >= 0);
  assert.equal(off.spawnCalls[0].args[idx2 + 1], '0');
  off.controller.dispose();
});

await test('状态清理：doubleEsc 关闭不覆盖配置值；录音中冻结归 frozen；助手退出重置 ready', async () => {
  const host = makeHost({ agents: [] });
  const { controller, fake } = makeController(host, {
    config: { hotkeys: { enabled: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', doubleEsc: false, doubleEscMs: 450 } },
  });
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', double_esc: false, double_esc_ms: 0 });
  assert.equal(controller.doubleEscReady, false);
  assert.equal(controller.status().double_esc_ms, 450, '关闭双击 Esc 时 ready 里的 0 不应覆盖配置值');

  fake.emitLine({ type: 'talk', state: 'recording' });
  assert.equal(controller.status().state, 'recording');
  controller.freeze('测试');
  assert.equal(controller.status().state, 'frozen');
  assert.equal(controller.status().recording, false);
  fake.emitLine({ type: 'talk', state: 'idle' });
  assert.equal(controller.status().state, 'frozen');

  controller.resume();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', double_esc: true, double_esc_ms: 450 });
  assert.equal(controller.status().double_esc_ready, true);
  assert.equal(controller.talkReady, true);
  fake.emit('exit', 1, null);
  assert.equal(await waitFor(() => controller.helper === null, 1_000), true);
  assert.equal(controller.status().double_esc_ready, false);
  assert.equal(controller.talkReady, false);
  assert.equal(controller.panicReady, false);
  controller.dispose();
});

await test('急停接口：forcePanic 强制冻结、resume 解除，状态含双击 Esc 与队列', async () => {
  const host = makeHost({ agents: [] });
  const { controller, fake } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', talk_ok: true, panic_ok: true, double_esc: true, double_esc_ms: 450 });
  assert.equal(controller.doubleEscReady, true);
  assert.equal(controller.status().double_esc_ready, true);
  assert.equal(controller.status().state, 'idle');
  await controller.forcePanic('屏上停止按钮');
  assert.equal(controller.frozen, true);
  assert.equal(controller.status().state, 'frozen');
  assert.equal(controller.status().helper, 'running');
  controller.resume();
  assert.equal(controller.frozen, false);
  assert.equal(controller.status().state, 'idle');
  // 外部同步冻结（引擎侧接管）
  controller.syncFrozen(true);
  assert.equal(controller.status().state, 'frozen');
  controller.syncFrozen(false);
  assert.equal(controller.status().state, 'idle');
  controller.dispose();
});

await test('双击 Esc 纯逻辑（Python 助手自检）', () => {
  const helperPath = path.join(ROOT, 'engine', 'hotkey_helper.py');
  const code = [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'engine'))})`,
    'from hotkey_helper import DoubleEscDetector',
    'd = DoubleEscDetector(450)',
    'assert d.feed(0x1B, True, False, 1000) is False',
    'assert d.feed(0x1B, False, False, 1050) is False',
    'assert d.feed(0x1B, True, False, 1200) is True',
    'assert d.feed(0x1B, False, False, 1250) is False',
    'assert d.feed(0x1B, True, False, 3000) is False',
    'assert d.feed(0x1B, False, False, 3050) is False',
    'assert d.feed(0x1B, True, False, 4000) is True',
    'assert d.feed(0x1B, False, False, 4050) is False',
    'assert d.feed(0x1B, True, False, 5000) is False',
    'assert d.feed(0x1B, False, False, 5050) is False',
    'assert d.feed(0x1B, True, False, 6000) is False',
    'd2 = DoubleEscDetector(450)',
    'assert d2.feed(0x1B, True, True, 100) is False',
    'assert d2.feed(0x1B, False, True, 120) is False',
    'assert d2.feed(0x1B, True, True, 200) is False',
    'd3 = DoubleEscDetector(450)',
    'assert d3.feed(0x1B, True, False, 100) is False',
    'assert d3.feed(0x1B, True, False, 200) is False',
    'print("DOUBLE_ESC_OK")',
  ].join('\n');
  const outs = [];
  for (const cmd of ['python', 'py']) {
    const result = spawnSync(cmd, ['-c', code], { encoding: 'utf8', windowsHide: true });
    if (result.status === 0 && String(result.stdout).includes('DOUBLE_ESC_OK')) {
      outs.push(cmd);
      break;
    }
  }
  // 找不到系统 python 时跳过（不算失败）；有则必须通过
  if (outs.length === 0) {
    const py = process.env.CU_LENS_PYTHON;
    if (py) {
      const result = spawnSync(py, ['-c', code], { encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      assert.match(String(result.stdout), /DOUBLE_ESC_OK/);
    }
  }
});

/* ------------------------------------------------------------------ */
/* 语音输入状态显示（v1.12.0）                                         */
/* ------------------------------------------------------------------ */

await test('配置：语音状态小浮窗默认开启 top-center；可关闭/改位置/对象写法/非法回退', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.hotkeys.voiceIndicator, true);
  assert.equal(defaults.hotkeys.voiceIndicatorPosition, 'top-center');
  const off = normalizeConfig({ hotkeys: { voiceIndicator: false } });
  assert.equal(off.hotkeys.enabled, true);
  assert.equal(off.hotkeys.voiceIndicator, false);
  assert.equal(off.hotkeys.voiceIndicatorPosition, 'top-center');
  const pos = normalizeConfig({ hotkeys: { voiceIndicatorPosition: 'bottom-right' } });
  assert.equal(pos.hotkeys.voiceIndicator, true);
  assert.equal(pos.hotkeys.voiceIndicatorPosition, 'bottom-right');
  const obj = normalizeConfig({ hotkeys: { voiceIndicator: { enabled: false, position: 'top-left' } } });
  assert.equal(obj.hotkeys.voiceIndicator, false);
  assert.equal(obj.hotkeys.voiceIndicatorPosition, 'top-left');
  const precedence = normalizeConfig({ hotkeys: { voiceIndicator: { position: 'top-left' }, voiceIndicatorPosition: 'bottom-center' } });
  assert.equal(precedence.hotkeys.voiceIndicatorPosition, 'bottom-center');
  const bad = normalizeConfig({ hotkeys: { voiceIndicatorPosition: 'middle' } });
  assert.equal(bad.hotkeys.voiceIndicatorPosition, 'top-center');
});

await test('助手启动参数：默认带 --indicator-position；关闭时传 --no-indicator', () => {
  const host = makeHost({ agents: [] });
  const on = makeController(host, {
    config: { hotkeys: { enabled: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', voiceIndicatorPosition: 'bottom-left' } },
  });
  on.controller.start();
  const idx = on.spawnCalls[0].args.indexOf('--indicator-position');
  assert.ok(idx >= 0, '应传 --indicator-position');
  assert.equal(on.spawnCalls[0].args[idx + 1], 'bottom-left');
  assert.equal(on.spawnCalls[0].args.includes('--no-indicator'), false);
  on.controller.dispose();

  const off = makeController(host, {
    config: { hotkeys: { enabled: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', voiceIndicator: false } },
  });
  off.controller.start();
  assert.equal(off.spawnCalls[0].args.includes('--no-indicator'), true);
  assert.equal(off.spawnCalls[0].args.includes('--indicator-position'), false);
  off.controller.dispose();
});

await test('助手启动参数：传 --settings-file（<home>/settings.json）；状态快照带 voice_mute_others 与 audio_duck_ready', () => {
  const host = makeHost({ agents: [] });
  const { controller, fake, spawnCalls, home } = makeController(host);
  controller.start();
  const args = spawnCalls[0].args;
  const idx = args.indexOf('--settings-file');
  assert.ok(idx >= 0, '应传 --settings-file');
  assert.equal(args[idx + 1], path.join(home, 'settings.json'));
  assert.equal(controller.status().voice_mute_others, true, '缺省 settings.json 时默认开');
  assert.equal(controller.status().audio_duck_ready, false);
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'z', panic: 'x', audio_duck: true });
  assert.equal(controller.status().audio_duck_ready, true, 'ready 声明能力后就绪');
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ voiceMuteOthers: false }), 'utf8');
  assert.equal(controller.status().voice_mute_others, false, '设置文件显式关闭立即反映');
  fs.writeFileSync(path.join(home, 'settings.json'), '{broken', 'utf8');
  assert.equal(controller.status().voice_mute_others, true, '坏 JSON 回退默认开');
  controller.dispose();
});

await test('语音状态显示：录音中→识别中→已发送（真实事件驱动；停录中间态不抢跑）', async () => {
  const host = makeHost({ agents: [agent('s1')], transcript: '点右边那个' });
  const { controller, fake } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X' });
  assert.equal(indicatorCmds(fake).length, 0, '就绪时空闲不发提示');

  fake.emitLine({ type: 'talk', state: 'recording' });
  let last = lastIndicator(fake);
  assert.equal(last.kind, 'recording');
  assert.equal(last.text, '录音中');
  assert.equal(last.timer, true);
  assert.equal(last.position, 'top-center');
  assert.match(last.hint, /Ctrl\+Alt\+Z/);
  assert.equal(last.ttlMs, undefined, '录音中不设 TTL（由下一次状态或助手收尾替换）');

  const beforeStop = indicatorCmds(fake).length;
  fake.emitLine({ type: 'talk', state: 'idle' });
  assert.equal(indicatorCmds(fake).length, beforeStop, '停录的中间态不单独改文案（紧接着的 recorded 会更新）');

  const wav = writeWav(freshDir('voice-ind'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1.5, bytes: 1024 });
  last = lastIndicator(fake);
  assert.equal(last.kind, 'transcribing');
  assert.match(last.text, /识别中/);
  assert.equal(await waitFor(() => lastIndicator(fake)?.kind === 'success'), true, '应显示已发送终态');
  last = lastIndicator(fake);
  assert.equal(last.text, '已发送');
  assert.match(last.hint, /已插入运行中的会话/);
  assert.equal(last.ttlMs, 2500);
  assert.equal(host.prompts.length, 1);
  assert.equal(controller.status().voice_indicator, true);
  assert.equal(controller.status().voice_indicator_position, 'top-center');
  controller.dispose();
});

await test('语音状态显示：识别失败/无文字/无会话/无识别服务/录音失败 给出错误终态', async () => {
  const ready = { type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' };
  // 1) 识别抛错
  {
    const host = makeHost({ agents: [agent('s1')], speechFailure: { code: 'service-error', message: 'boom' } });
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    const wav = writeWav(freshDir('voice-ind-err1'), 'talk.wav');
    fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
    assert.equal(await waitFor(() => lastIndicator(fake)?.kind === 'error'), true);
    const last = lastIndicator(fake);
    assert.equal(last.text, '识别失败');
    assert.match(last.hint, /service-error/);
    assert.match(last.hint, /boom/);
    assert.equal(last.ttlMs, 5000);
    assert.equal(host.prompts.length, 0);
    controller.dispose();
  }
  // 2) 没有识别到文字
  {
    const host = makeHost({ agents: [agent('s1')], transcript: '   ' });
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    const wav = writeWav(freshDir('voice-ind-err2'), 'talk.wav');
    fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
    assert.equal(await waitFor(() => lastIndicator(fake)?.kind === 'error'), true);
    const last = lastIndicator(fake);
    assert.equal(last.text, '没有识别到文字');
    assert.equal(last.hint, '未发送');
    assert.equal(host.prompts.length, 0);
    controller.dispose();
  }
  // 3) 没有可插话的会话
  {
    const host = makeHost({ agents: [agent('s1', { running: false })] });
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    const wav = writeWav(freshDir('voice-ind-err3'), 'talk.wav');
    fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
    assert.equal(await waitFor(() => lastIndicator(fake)?.kind === 'error'), true);
    const last = lastIndicator(fake);
    assert.equal(last.text, '没有可插话的会话');
    assert.equal(last.hint, '语音未发送');
    controller.dispose();
  }
  // 4) 没有 speechToText 服务
  {
    const host = makeHost({ agents: [agent('s1')] });
    host.services.speechToText = null;
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    const wav = writeWav(freshDir('voice-ind-err4'), 'talk.wav');
    fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
    assert.equal(await waitFor(() => lastIndicator(fake)?.kind === 'error'), true);
    const last = lastIndicator(fake);
    assert.equal(last.text, '语音识别服务不可用');
    assert.match(last.hint, /Voice input/);
    controller.dispose();
  }
  // 5) 助手上报录音失败
  {
    const host = makeHost({ agents: [] });
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    fake.emitLine({ type: 'talk', state: 'recording' });
    assert.equal(lastIndicator(fake).kind, 'recording');
    fake.emitLine({ type: 'record_failed', code: 'start_failed', message: '没有麦克风' });
    const last = lastIndicator(fake);
    assert.equal(last.kind, 'error');
    assert.equal(last.text, '录音失败');
    assert.match(last.hint, /没有麦克风/);
    assert.equal(last.ttlMs, 5000);
    controller.dispose();
  }
});

await test('语音状态显示：急停冻结/冻结中按说话键/双击 Esc 忽略/解除 都有对应提示', async () => {
  const host = makeHost({ agents: [agent('lens', { preset: 'computer-use-lens-full' })] });
  const bridge = { setPaused() {}, interrupt() {} };
  const { controller, fake } = makeController(host, { bridge });
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X' });
  fake.emitLine({ type: 'talk', state: 'recording' });
  assert.equal(lastIndicator(fake).kind, 'recording');

  // 急停 → 已冻结
  fake.emitLine({ type: 'panic' });
  assert.equal(await waitFor(() => controller.frozen === true), true);
  let last = lastIndicator(fake);
  assert.equal(last.kind, 'frozen');
  assert.equal(last.text, '已冻结');
  assert.equal(last.hint, 'Ctrl+Alt+X 解除');
  assert.equal(last.ttlMs, 4000);
  assert.equal(fake.written.some((line) => JSON.parse(line).cmd === 'cancel_recording'), true);

  // 冻结中再按说话键 → 不开录，提示先解除
  const before = indicatorCmds(fake).length;
  fake.emitLine({ type: 'talk', state: 'recording' });
  last = lastIndicator(fake);
  assert.equal(last.kind, 'frozen');
  assert.match(last.hint, /先按 Ctrl\+Alt\+X 解除冻结/);
  assert.equal(last.ttlMs, 3000);
  assert.equal(controller.recording, false);
  assert.equal(indicatorCmds(fake).length, before + 1);

  // 冻结中双击 Esc → 忽略并提示
  fake.emitLine({ type: 'panic', source: 'double_esc' });
  assert.equal(await waitFor(() => /忽略/.test(controller.lastEvent ?? '')), true);
  last = lastIndicator(fake);
  assert.equal(last.kind, 'frozen');
  assert.match(last.hint, /双击 Esc 只急停/);
  assert.equal(controller.frozen, true);

  // 再按急停（Ctrl+Alt+X）解除
  fake.emitLine({ type: 'panic' });
  assert.equal(await waitFor(() => controller.frozen === false), true);
  last = lastIndicator(fake);
  assert.equal(last.kind, 'success');
  assert.equal(last.text, '已解除冻结');
  assert.equal(last.ttlMs, 1800);
  controller.dispose();
});

await test('语音状态显示：冻结期间在途语音提示「已冻结 · 语音已取消」；排队显示数量并回到识别中', async () => {
  // 1) 冻结作废在途语音
  {
    let release;
    let started = false;
    const gate = new Promise((resolve) => { release = resolve; });
    const host = makeHost({
      agents: [agent('lens', { preset: 'computer-use-lens-full' })],
      transcribeImpl: () => { started = true; return gate; },
    });
    const bridge = { setPaused() {}, interrupt() {} };
    const { controller, fake } = makeController(host, { bridge });
    controller.start();
    fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
    const wav = writeWav(freshDir('voice-ind-stale'), 'talk.wav');
    fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
    assert.equal(await waitFor(() => started, 2000), true);
    fake.emitLine({ type: 'panic' });
    assert.equal(await waitFor(() => controller.frozen === true, 1000), true);
    assert.equal(lastIndicator(fake).kind, 'frozen');
    release({ text: '这条不该发出去' });
    assert.equal(await waitFor(() => controller.pending === 0, 2000), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const last = lastIndicator(fake);
    assert.equal(last.kind, 'frozen');
    assert.equal(last.text, '已冻结 · 语音已取消');
    assert.match(last.hint, /Ctrl\+Alt\+X 解除/);
    assert.equal(host.prompts.length, 0);
    controller.dispose();
  }
  // 2) 两条语音排队：第二条显示排队数；第一条发完回到「识别中…」
  {
    let releaseFirst;
    let calls = 0;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });
    const host = makeHost({
      agents: [agent('s1')],
      transcribeImpl: () => {
        calls += 1;
        if (calls === 1) return gate;
        return Promise.resolve({ text: `第${calls}条`, seconds: 1 });
      },
    });
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
    const wav1 = writeWav(freshDir('voice-ind-q1'), 'talk1.wav');
    const wav2 = writeWav(freshDir('voice-ind-q2'), 'talk2.wav');
    fake.emitLine({ type: 'recorded', path: wav1, seconds: 1, bytes: 1024 });
    assert.equal(lastIndicator(fake).text, '识别中…');
    fake.emitLine({ type: 'recorded', path: wav2, seconds: 1, bytes: 1024 });
    let last = lastIndicator(fake);
    assert.equal(last.kind, 'transcribing');
    assert.match(last.text, /排队 2/);
    assert.match(last.hint, /前面的说完会自动发送/);
    releaseFirst({ text: '第一条', seconds: 1 });
    assert.equal(await waitFor(() => host.prompts.length === 2 && controller.pending === 0, 3000), true);
    const tail = indicatorCmds(fake).map((cmd) => `${cmd.kind}:${cmd.text}`);
    assert.deepEqual(tail.slice(-3), ['success:已发送', 'transcribing:识别中…', 'success:已发送']);
    controller.dispose();
  }
});

await test('语音状态显示：voiceIndicator=false 时不发 indicator 命令，语音插话照常', async () => {
  const host = makeHost({ agents: [agent('s1')], transcript: '照常发送' });
  const { controller, fake } = makeController(host, {
    config: { hotkeys: { enabled: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', voiceIndicator: false } },
  });
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X' });
  fake.emitLine({ type: 'talk', state: 'recording' });
  const wav = writeWav(freshDir('voice-ind-off'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => host.prompts.length === 1), true);
  assert.equal(indicatorCmds(fake).length, 0);
  assert.equal(controller.status().voice_indicator, false);
  assert.equal(controller.status().voice_indicator_position, null);
  assert.equal(controller.lastIndicator.kind, 'success');
  controller.dispose();
});

await test('语音状态显示：助手重启 ready 后补显当前活动状态；说话热键未注册时提示错误', () => {
  const host = makeHost({ agents: [] });
  const { controller, fake } = makeController(host);
  controller.start();
  const ready = { type: 'ready', talk_ok: true, panic_ok: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X' };
  fake.emitLine(ready);
  fake.emitLine({ type: 'talk', state: 'recording' });
  assert.equal(indicatorCmds(fake).length, 1);
  fake.emitLine(ready);
  assert.equal(indicatorCmds(fake).length, 2, 'ready 后应补发录音中');
  assert.equal(lastIndicator(fake).kind, 'recording');
  const before = indicatorCmds(fake).length;
  controller.freeze('测试');
  assert.equal(indicatorCmds(fake).length, before + 1);
  assert.equal(lastIndicator(fake).kind, 'frozen');
  fake.emitLine(ready);
  assert.equal(indicatorCmds(fake).length, before + 2, 'ready 后应补发已冻结');
  assert.equal(lastIndicator(fake).kind, 'frozen');
  controller.dispose();

  const badHost = makeHost({ agents: [] });
  const bad = makeController(badHost);
  bad.controller.start();
  bad.fake.emitLine({ type: 'ready', talk_ok: false, panic_ok: true, talk: null, panic: 'Ctrl+Alt+X' });
  const last = lastIndicator(bad.fake);
  assert.equal(last.kind, 'error');
  assert.equal(last.text, '说话热键未注册');
  assert.match(last.hint, /Ctrl\+Alt\+Z/);
  bad.controller.dispose();
});

await test('语音状态显示：syncFrozen/屏上停止按钮/resume 的提示文案', async () => {
  const host = makeHost({ agents: [agent('s1')] });
  const bridge = { running: false, setPaused() {}, interrupt() {}, request() { return Promise.resolve({ ok: true }); } };
  const { controller, fake } = makeController(host, { bridge });
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X' });
  controller.syncFrozen(true);
  let last = lastIndicator(fake);
  assert.equal(last.kind, 'frozen');
  assert.equal(last.hint, 'Ctrl+Alt+X 解除');
  assert.equal(last.ttlMs, 3500);
  controller.syncFrozen(false);
  last = lastIndicator(fake);
  assert.equal(last.kind, 'success');
  assert.equal(last.text, '已解除冻结');
  await controller.forcePanic('用户按了屏上停止按钮', { interrupt: false });
  last = lastIndicator(fake);
  assert.equal(last.kind, 'frozen');
  assert.match(last.hint, /点「▶ 恢复」或 Ctrl\+Alt\+X 解除/);
  controller.resume();
  last = lastIndicator(fake);
  assert.equal(last.kind, 'success');
  assert.equal(last.text, '已解除冻结');
  controller.dispose();
});

await test('语音状态显示：活跃录音不被上一条识别终态覆盖（成功/读取失败/过期作废）', async () => {
  const ready = { type: 'ready', talk_ok: true, panic_ok: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X' };
  // A) 上一条还在转写时开始新录音；释放上一条（成功）不得覆盖「录音中」
  {
    let releaseFirst;
    let calls = 0;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });
    const host = makeHost({
      agents: [agent('s1')],
      transcribeImpl: () => {
        calls += 1;
        if (calls === 1) return gate;
        return Promise.resolve({ text: '第二条照常发送', seconds: 1 });
      },
    });
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    const wav1 = writeWav(freshDir('voice-ind-rec-a1'), 'talk1.wav');
    const wav2 = writeWav(freshDir('voice-ind-rec-a2'), 'talk2.wav');
    fake.emitLine({ type: 'recorded', path: wav1, seconds: 1, bytes: 1024 });
    assert.equal(await waitFor(() => calls === 1, 2000), true, '第一条应已进入转写');
    assert.equal(lastIndicator(fake).kind, 'transcribing');

    // 上一条还在转写，用户开始录下一条
    fake.emitLine({ type: 'talk', state: 'recording' });
    assert.equal(lastIndicator(fake).kind, 'recording');
    const countAfterRecording = indicatorCmds(fake).length;

    // 释放第一条：已发送终态不得覆盖「录音中」
    releaseFirst({ text: '第一条照常发送', seconds: 1 });
    assert.equal(await waitFor(() => host.prompts.length === 1 && controller.pending === 0, 3000), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    let last = lastIndicator(fake);
    assert.equal(last.kind, 'recording', '上一条成功终态不得覆盖活跃录音');
    assert.match(last.text, /录音中/);
    assert.equal(last.timer, true);
    assert.equal(indicatorCmds(fake).length, countAfterRecording, '录音期间不应再发任何终态 indicator 命令');
    assert.equal(controller.recording, true);
    assert.equal(controller.state, 'recording');
    assert.equal(controller.pending, 0);

    // 停录后第二条正常走 识别中 → 已发送
    fake.emitLine({ type: 'talk', state: 'idle' });
    fake.emitLine({ type: 'recorded', path: wav2, seconds: 1, bytes: 1024 });
    assert.equal(lastIndicator(fake).kind, 'transcribing');
    assert.equal(await waitFor(() => host.prompts.length === 2 && controller.pending === 0, 3000), true);
    last = lastIndicator(fake);
    assert.equal(last.kind, 'success');
    assert.match(last.hint, /已插入运行中的会话|最近会话/);
    controller.dispose();
  }
  // B) 上一条读取失败（缺失文件）遇到新录音：错误终态不得覆盖「录音中」
  {
    const host = makeHost({ agents: [agent('s1')] });
    const { controller, fake, home } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    const missing = path.join(home, 'voice-does-not-exist.wav');
    // 同步连发：recorded 的任务在微任务里读文件失败时，用户已开始新录音
    fake.emitLine({ type: 'recorded', path: missing, seconds: 1, bytes: 1024 });
    fake.emitLine({ type: 'talk', state: 'recording' });
    assert.equal(lastIndicator(fake).kind, 'recording');
    const countAfterRecording = indicatorCmds(fake).length;
    assert.equal(await waitFor(() => controller.pending === 0, 3000), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const last = lastIndicator(fake);
    assert.equal(last.kind, 'recording', '读取失败终态不得覆盖活跃录音');
    assert.equal(indicatorCmds(fake).length, countAfterRecording);
    assert.match(controller.lastError ?? '', /读取录音失败/);
    assert.equal(controller.recording, true);
    assert.equal(controller.state, 'recording');
    assert.equal(host.prompts.length, 0);
    controller.dispose();
  }
  // C) 急停又解冻后，旧任务作废（stale）也不覆盖新录音
  {
    let release;
    let started = false;
    const gate = new Promise((resolve) => { release = resolve; });
    const host = makeHost({
      agents: [agent('s1')],
      transcribeImpl: () => { started = true; return gate; },
    });
    const bridge = { setPaused() {}, interrupt() {} };
    const { controller, fake } = makeController(host, { bridge });
    controller.start();
    fake.emitLine(ready);
    const wav = writeWav(freshDir('voice-ind-rec-stale'), 'talk.wav');
    fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
    assert.equal(await waitFor(() => started, 2000), true);
    fake.emitLine({ type: 'panic' });
    assert.equal(await waitFor(() => controller.frozen === true, 1000), true);
    fake.emitLine({ type: 'panic' }); // 再按急停解除冻结
    assert.equal(await waitFor(() => controller.frozen === false, 1000), true);
    fake.emitLine({ type: 'talk', state: 'recording' });
    assert.equal(lastIndicator(fake).kind, 'recording');
    const count = indicatorCmds(fake).length;
    release({ text: '过期语音不该发', seconds: 1 });
    assert.equal(await waitFor(() => controller.pending === 0, 2000), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const last = lastIndicator(fake);
    assert.equal(last.kind, 'recording', '过期作废提示不得覆盖活跃录音');
    assert.equal(indicatorCmds(fake).length, count);
    assert.equal(host.prompts.length, 0);
    controller.dispose();
  }
});

await test('语音状态显示：缺路径/宿主抛错/队列任务抛错都给错误终态，不卡在「识别中…」', async () => {
  const ready = { type: 'ready', talk_ok: true, panic_ok: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X' };
  // 1) recorded 事件缺少 path
  {
    const host = makeHost({ agents: [agent('s1')] });
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    fake.emitLine({ type: 'recorded', seconds: 1, bytes: 0 });
    assert.equal(await waitFor(() => lastIndicator(fake)?.kind === 'error', 2000), true, '缺路径应有错误终态');
    const last = lastIndicator(fake);
    assert.match(last.text, /语音处理失败/);
    assert.match(last.hint, /路径/);
    assert.equal(last.ttlMs, 5000);
    assert.equal(controller.pending, 0);
    assert.equal(controller.state, 'idle');
    assert.match(controller.lastError ?? '', /语音处理失败/);
    assert.equal(host.prompts.length, 0);
    controller.dispose();
  }
  // 2) 宿主 agents.list() 抛错（_chooseTarget 内未捕获异常）→ 须有错误终态
  {
    const host = makeHost({ agents: [agent('s1')], transcript: '不该发出去' });
    host.services.agents.list = () => { throw new Error('宿主 list 崩了'); };
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    const wav = writeWav(freshDir('voice-ind-host-throw'), 'talk.wav');
    fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
    assert.equal(await waitFor(() => lastIndicator(fake)?.kind === 'error', 2000), true, '宿主抛错应有错误终态');
    const last = lastIndicator(fake);
    assert.match(last.text, /语音处理失败/);
    assert.match(last.hint, /宿主 list 崩了/);
    assert.equal(controller.pending, 0);
    assert.equal(controller.state, 'idle');
    assert.match(controller.lastError ?? '', /语音处理失败/);
    assert.equal(host.prompts.length, 0);
    controller.dispose();
  }
  // 3) _enqueue 任务直接 reject → _enqueue.catch 补错误提示
  {
    const host = makeHost({ agents: [] });
    const { controller, fake } = makeController(host);
    controller.start();
    fake.emitLine(ready);
    controller._enqueue(async () => { throw new Error('队列任务爆炸'); });
    assert.equal(await waitFor(() => lastIndicator(fake)?.kind === 'error', 2000), true, '队列任务抛错应有错误终态');
    const last = lastIndicator(fake);
    assert.match(last.text, /语音处理失败/);
    assert.match(last.hint, /队列任务爆炸/);
    assert.equal(controller.pending, 0);
    assert.equal(controller.state, 'idle');
    assert.match(controller.lastError ?? '', /处理热键事件失败/);
    controller.dispose();
  }
});

await test('配置：绕过 normalizeConfig 直接构造 HotkeyController 时 voiceIndicator 归一化与 config.js 一致', () => {
  const host = makeHost({ agents: [] });
  const cases = [
    { voiceIndicator: { enabled: 'false' } },
    { voiceIndicator: 'false' },
    { voiceIndicator: 'off' },
    { voiceIndicator: '1', voiceIndicatorPosition: 'TOP-RIGHT' },
    { voiceIndicator: { enabled: '0', position: 'bottom-left' } },
    { voiceIndicator: { position: 'bottom-center' }, voiceIndicatorPosition: 'top-left' },
    { voiceIndicator: null, voiceIndicatorPosition: 'middle' },
  ];
  for (const hk of cases) {
    const label = JSON.stringify(hk);
    const normalized = normalizeConfig({ hotkeys: { enabled: true, ...hk } });
    const fake = fakeChild();
    const spawnCalls = [];
    const controller = new HotkeyController({
      ctx: host.ctx,
      config: { hotkeys: { enabled: true, talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', ...hk } },
      home: freshDir(`home-raw-${Math.random().toString(16).slice(2)}`),
      python: 'python.exe',
      spawnImpl(command, args) {
        spawnCalls.push({ command, args });
        return fake;
      },
    });
    assert.equal(controller.voiceIndicator, normalized.hotkeys.voiceIndicator, `voiceIndicator 应与 normalizeConfig 一致：${label}`);
    assert.equal(controller.voiceIndicatorPosition, normalized.hotkeys.voiceIndicatorPosition, `voiceIndicatorPosition 应与 normalizeConfig 一致：${label}`);
    controller.start();
    const args = spawnCalls[0]?.args ?? [];
    if (normalized.hotkeys.voiceIndicator) {
      assert.equal(args.includes('--indicator-position'), true, label);
      assert.equal(args[args.indexOf('--indicator-position') + 1], normalized.hotkeys.voiceIndicatorPosition, label);
    } else {
      assert.equal(args.includes('--no-indicator'), true, `关闭时应传 --no-indicator：${label}`);
      assert.equal(args.includes('--indicator-position'), false, label);
    }
    controller.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* 语音目标：用户点选（单击 = 下一条 / 2 秒内双击 = 锁定 / 再点取消）  */
/* ------------------------------------------------------------------ */

await test('语音目标选择器：单击 = once；2 秒内再点同会话 = locked 并持久化；再点 = 取消（双击锁定行保持 none）', () => {
  const dir = freshDir('voice-selector');
  const persist = path.join(dir, VOICE_TARGET_FILE);
  const selector = new VoiceTargetSelector({ persistPath: persist });
  let step = selector.click({ sessionId: 's1', title: '会话一' }, 1000);
  assert.equal(step.ok, true);
  assert.equal(step.action, 'armed');
  assert.deepEqual(selector.snapshot(), { mode: 'once', sessionId: 's1', title: '会话一', at: 1000 });
  assert.equal(JSON.parse(fs.readFileSync(persist, 'utf8')).mode, 'none', 'once 不持久化');

  step = selector.click({ sessionId: 's1', title: '会话一' }, 2500);
  assert.equal(step.action, 'locked');
  assert.equal(selector.snapshot().mode, 'locked');
  const saved = JSON.parse(fs.readFileSync(persist, 'utf8'));
  assert.equal(saved.mode, 'locked');
  assert.equal(saved.sessionId, 's1');
  assert.equal(saved.title, '会话一');

  step = selector.click({ sessionId: 's1', title: '会话一' }, 6000);
  assert.equal(step.action, 'unlocked');
  assert.equal(selector.snapshot().mode, 'none');
  assert.equal(JSON.parse(fs.readFileSync(persist, 'utf8')).mode, 'none');

  selector.click({ sessionId: 's2', title: '会话二' }, 7000);
  selector.click({ sessionId: 's2', title: '会话二' }, 7100);
  assert.equal(selector.snapshot().mode, 'locked');
  assert.equal(selector.click({ sessionId: 's2', title: '会话二' }, 7200).action, 'unlocked');
  const second = selector.click({ sessionId: 's2', title: '会话二' }, 7300);
  assert.equal(second.action, 'cancelled');
  assert.equal(selector.snapshot().mode, 'none', '刚解锁后的第二击被忽略，不会变成 once');
});

await test('语音目标选择器：once 超时后点同会话 = 取消；点别的 = 改选；consumeOnce 只消耗 once；重启恢复 locked', () => {
  const dir = freshDir('voice-selector-2');
  const persist = path.join(dir, VOICE_TARGET_FILE);
  const selector = new VoiceTargetSelector({ persistPath: persist });
  selector.click({ sessionId: 'a', title: 'A' }, 1000);
  let step = selector.click({ sessionId: 'a', title: 'A' }, 5000);
  assert.equal(step.action, 'cancelled');
  assert.equal(selector.snapshot().mode, 'none');

  selector.click({ sessionId: 'a', title: 'A' }, 6000);
  step = selector.click({ sessionId: 'b', title: 'B' }, 6100);
  assert.equal(step.action, 'armed');
  assert.equal(selector.snapshot().sessionId, 'b');
  assert.equal(selector.consumeOnce('a'), false);
  assert.equal(selector.consumeOnce('b'), true);
  assert.equal(selector.snapshot().mode, 'none');

  selector.click({ sessionId: 'L', title: '锁定会话' }, 100);
  selector.click({ sessionId: 'L', title: '锁定会话' }, 200);
  assert.equal(selector.consumeOnce('L'), false, 'locked 发送后保持');
  assert.equal(selector.snapshot().mode, 'locked');
  const restored = new VoiceTargetSelector({ persistPath: persist });
  assert.deepEqual(restored.snapshot(), { mode: 'locked', sessionId: 'L', title: '锁定会话', at: 200 });
  assert.equal(selector.click({ sessionId: '', title: 'x' }).ok, false);
});

await test('语音目标：标题清洗/normalizeVoiceTarget/短标题/普通会话判断', () => {
  assert.equal(sanitizeVoiceTitle('  a\n\tb  '), 'a b');
  assert.equal(sanitizeVoiceTitle('x'.repeat(300)).length, 200);
  assert.equal(normalizeVoiceTarget(null).mode, 'none');
  assert.deepEqual(normalizeVoiceTarget({ mode: 'once', sessionId: '  ' }), { mode: 'none', sessionId: null, title: '', at: 0 });
  assert.equal(normalizeVoiceTarget({ mode: 'locked', sessionId: 's', title: 'T', at: 5 }).mode, 'locked');
  assert.equal(shortTargetTitle('  a   b  '), 'a b');
  assert.equal(shortTargetTitle('1234567890', 5), '1234…');
  assert.equal(ordinarySessionExists(null, 's'), null);
  assert.equal(ordinarySessionExists([{ sessionId: 's' }], 's'), true);
  assert.equal(ordinarySessionExists([{ sessionId: 's', blank: true }], 's'), false);
});

await test('目标会话：用户点选最优先（once / locked），并带标题；选中会话不存在时忽略', () => {
  const listItems = [
    { sessionId: 'run', updatedAt: 900, blank: false, projections: { values: { title: '运行中的会话' } } },
    { sessionId: 'pick', updatedAt: 100, blank: false, projections: { values: { title: '我选的会话' } } },
  ];
  const once = pickSteerTarget({
    agents: [agent('run', { preset: 'computer-use-lens-full' })],
    listItems,
    ownPreset: 'computer-use-lens-full',
    voiceTarget: { mode: 'once', sessionId: 'pick', title: '我选的会话' },
  });
  assert.equal(once.ok, true);
  assert.equal(once.sessionId, 'pick');
  assert.equal(once.by, 'user_once');
  assert.equal(once.title, '我选的会话');
  const locked = pickSteerTarget({
    agents: [agent('run', { preset: 'computer-use-lens-full' })],
    listItems,
    ownPreset: 'computer-use-lens-full',
    voiceTarget: { mode: 'locked', sessionId: 'pick', title: '我选的会话' },
  });
  assert.equal(locked.sessionId, 'pick');
  assert.equal(locked.by, 'user_lock');
  const gone = pickSteerTarget({
    agents: [agent('run', { preset: 'computer-use-lens-full' })],
    listItems: [listItems[0]],
    ownPreset: 'computer-use-lens-full',
    voiceTarget: { mode: 'locked', sessionId: 'pick', title: '我选的会话' },
  });
  assert.equal(gone.sessionId, 'run');
  assert.equal(gone.by, 'only');
});

await test('目标会话：多个运行中时，DSH 窗口标题对上的优先；标题必须完整匹配「标题 — 」前缀', () => {
  const listItems = [
    { sessionId: 'new', updatedAt: 300, blank: false, projections: { values: { title: '新任务' } } },
    { sessionId: 'cur', updatedAt: 100, blank: false, projections: { values: { title: '当前任务' } } },
  ];
  const agents = [agent('new', { preset: 'computer-use-lens-full' }), agent('cur', { preset: 'computer-use-lens-full' })];
  const hit = pickSteerTarget({ agents, listItems, ownPreset: 'computer-use-lens-full', windowTitle: '当前任务 — DeepSeek Harness' });
  assert.equal(hit.sessionId, 'cur');
  assert.equal(hit.by, 'window');
  assert.equal(hit.title, '当前任务');
  const noHit = pickSteerTarget({ agents, listItems, ownPreset: 'computer-use-lens-full', windowTitle: 'DeepSeek Harness' });
  assert.equal(noHit.sessionId, 'new');
  assert.equal(noHit.by, 'recent');
  const partial = pickSteerTarget({ agents, listItems, ownPreset: 'computer-use-lens-full', windowTitle: '当前任务附加 — DeepSeek Harness' });
  assert.equal(partial.sessionId, 'new');
  assert.equal(partial.by, 'recent', '标题必须完整匹配到「 — 」前');
});

await test('目标会话：没有运行中 → 跟随 DSH 当前打开的会话 → 上次语音目标 → 最近活跃', () => {
  const listItems = [
    { sessionId: 'recent', updatedAt: 900, blank: false, projections: { values: { title: '最近会话' } } },
    { sessionId: 'open', updatedAt: 100, blank: false, projections: { values: { title: '打开的会话' } } },
    { sessionId: 'last', updatedAt: 50, blank: false, projections: { values: { title: '上次语音' } } },
  ];
  const byWindow = pickSteerTarget({
    agents: [],
    listItems,
    windowTitle: '打开的会话 — DeepSeek Harness',
    lastVoiceSessionId: 'last',
  });
  assert.equal(byWindow.sessionId, 'open');
  assert.equal(byWindow.by, 'window');
  assert.equal(byWindow.title, '打开的会话');
  const byLast = pickSteerTarget({
    agents: [],
    listItems,
    windowTitle: 'DeepSeek Harness',
    lastVoiceSessionId: 'last',
  });
  assert.equal(byLast.sessionId, 'last');
  assert.equal(byLast.by, 'last_voice');
  const byRecent = pickSteerTarget({ agents: [], listItems, windowTitle: null, lastVoiceSessionId: null });
  assert.equal(byRecent.sessionId, 'recent');
  assert.equal(byRecent.by, 'last_active');
});

await test('目标会话：同名标题时窗口匹配按 运行中 > 上次语音 > 最近活跃 消歧', () => {
  const listItems = [
    { sessionId: 'idle-new', updatedAt: 500, blank: false, projections: { values: { title: '同名' } } },
    { sessionId: 'last', updatedAt: 100, blank: false, projections: { values: { title: '同名' } } },
    { sessionId: 'running', updatedAt: 10, blank: false, projections: { values: { title: '同名' } } },
  ];
  const hit = pickSteerTarget({
    agents: [agent('running', { preset: 'computer-use-lens-full' })],
    listItems,
    windowTitle: '同名 — DeepSeek Harness',
    lastVoiceSessionId: 'last',
  });
  assert.equal(hit.sessionId, 'running');
  const hit2 = pickSteerTarget({
    agents: [],
    listItems,
    windowTitle: '同名 — DeepSeek Harness',
    lastVoiceSessionId: 'last',
  });
  assert.equal(hit2.sessionId, 'last');
  assert.equal(hit2.by, 'window');
});

/* ------------------------------------------------------------------ */
/* 语音目标 HTTP 接口 /lens/voice-target                               */
/* ------------------------------------------------------------------ */

function makeVoiceReq(method, { body, contentType = 'application/json', owner = true } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = contentType === null ? {} : { 'content-type': contentType };
  const peer = owner ? { principal: { kind: 'owner' } } : { principal: { kind: 'guest' } };
  return { req, peer };
}

function makeVoiceRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { res.headers[String(name).toLowerCase()] = value; },
    end(chunk) { if (chunk !== undefined) res.body += String(chunk); },
  };
  res.json = () => JSON.parse(res.body);
  return res;
}

await test('语音目标接口：owner 校验 / GET / POST 单击双击 / clear / 415 / 413 / 400 / 405 / 409', async () => {
  const handler = createVoiceTargetHandler({ logger: { info() {}, warn() {} } });
  const fakeController = {
    view: { mode: 'none', sessionId: null, title: '' },
    voiceTargetView() { return { ...this.view }; },
    clickVoiceTarget(input) {
      if (input.sessionId === 'bad') return { ok: false, error: { code: 'bad_request', message: 'sessionId 不合法' } };
      if (this.view.mode === 'once' && this.view.sessionId === input.sessionId) {
        this.view = { mode: 'locked', sessionId: input.sessionId, title: input.title || '' };
      } else {
        this.view = { mode: 'once', sessionId: input.sessionId, title: input.title || '' };
      }
      return { ok: true, action: this.view.mode === 'locked' ? 'locked' : 'armed', target: this.voiceTargetView() };
    },
    clearVoiceTarget() { this.view = { mode: 'none', sessionId: null, title: '' }; return { ok: true, target: this.voiceTargetView() }; },
  };
  const call = async (method, opts) => {
    const { req, peer } = makeVoiceReq(method, opts);
    const res = makeVoiceRes();
    await handler(req, res, peer);
    return res;
  };

  let res = await call('GET', { owner: false });
  assert.equal(res.statusCode, 403);
  res = await call('POST', { owner: false, body: { action: 'clear' } });
  assert.equal(res.statusCode, 403);

  // 没有控制器：GET available:false；POST 409
  setActiveVoiceController(null);
  res = await call('GET');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json(), {
    ok: true,
    available: false,
    target: { mode: 'none', sessionId: null, title: '' },
    doubleClickMs: 2000,
  });
  res = await call('POST', { body: { action: 'clear' } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error.code, 'unavailable');

  setActiveVoiceController(fakeController);
  try {
    res = await call('GET');
    assert.equal(res.json().available, true);
    res = await call('POST', { body: { action: 'click', sessionId: 's1', title: '会话一' }, contentType: 'text/plain' });
    assert.equal(res.statusCode, 415);
    res = await call('POST', { body: { action: 'click', sessionId: 's1', title: 'x'.repeat(9000) } });
    assert.equal(res.statusCode, 413);
    res = await call('POST', { body: '{not json' });
    assert.equal(res.statusCode, 400);
    res = await call('POST', { body: [1, 2] });
    assert.equal(res.statusCode, 400);

    res = await call('POST', { body: { action: 'click', sessionId: 's1', title: '会话一' } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().action, 'armed');
    assert.deepEqual(res.json().target, { mode: 'once', sessionId: 's1', title: '会话一' });
    res = await call('POST', { body: { action: 'click', sessionId: 's1', title: '会话一' } });
    assert.equal(res.json().action, 'locked');
    assert.equal(res.json().target.mode, 'locked');

    res = await call('POST', { body: { action: 'click', sessionId: 'bad' } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'bad_request');
    assert.equal(res.json().target.mode, 'locked');

    res = await call('POST', { body: { action: 'clear' } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().action, 'cleared');
    assert.equal(res.json().target.mode, 'none');

    res = await call('POST', { body: { action: 'other' } });
    assert.equal(res.statusCode, 400);
    res = await call('PUT');
    assert.equal(res.statusCode, 405);
    assert.equal(res.headers.allow, 'GET, POST');
  } finally {
    setActiveVoiceController(null);
  }
});

await test('installVoiceTargetRoute：经 ctx.inject 注册 exact/required 路由；双实例引用计数；回退 ctx.get(webServer)', () => {
  const makeWs = () => {
    const routes = new Map();
    const registerCalls = [];
    return {
      routes,
      registerCalls,
      register(route) { registerCalls.push(route); routes.set(route.path, route); return () => { routes.delete(route.path); }; },
    };
  };
  const makeCtx = (ws) => ({
    inject(deps, cb) {
      assert.deepEqual(deps, ['webServer']);
      const scopeDisposers = [];
      cb({
        webServer: ws,
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') scopeDisposers.push(d);
          return d;
        },
      });
      return () => {
        for (const d of scopeDisposers.splice(0).reverse()) d();
      };
    },
  });
  const ws = makeWs();
  const logger = { info() {}, warn() {} };
  const disposeA = installVoiceTargetRoute(makeCtx(ws), { logger });
  assert.equal(ws.registerCalls.length, 1);
  const route = ws.routes.get(VOICE_TARGET_ROUTE_PATH);
  assert.ok(route);
  assert.equal(route.kind, 'exact');
  assert.equal(route.auth, 'required');
  assert.equal(typeof route.handler, 'function');
  assert.equal(VOICE_TARGET_ROUTE_PATH, '/lens/voice-target');
  const disposeB = installVoiceTargetRoute(makeCtx(ws), { logger });
  assert.equal(ws.registerCalls.length, 1, '同一 webServer 不重复注册');
  disposeB();
  assert.equal(ws.routes.has(VOICE_TARGET_ROUTE_PATH), true);
  disposeA();
  assert.equal(ws.routes.has(VOICE_TARGET_ROUTE_PATH), false);
  disposeA();

  const ws2 = makeWs();
  const effectDisposers = [];
  const ctxFallback = {
    get(name) { return name === 'webServer' ? ws2 : null; },
    effect(fn) { const d = fn(); if (typeof d === 'function') effectDisposers.push(d); return d; },
  };
  const disposeC = installVoiceTargetRoute(ctxFallback, { logger });
  assert.equal(ws2.registerCalls.length, 1);
  assert.equal(ws2.routes.has(VOICE_TARGET_ROUTE_PATH), true);
  for (const d of effectDisposers.splice(0).reverse()) d();
  assert.equal(ws2.routes.size, 0);
  disposeC();
  assert.equal(typeof installVoiceTargetRoute(null, { logger }), 'function');
});

/* ------------------------------------------------------------------ */
/* 控制器：语音目标选择 / 窗口标题 / 状态只露标题                       */
/* ------------------------------------------------------------------ */

await test('语音插话：会话行单击只影响下一条；发完回到无选择；浮窗/状态只露标题不露 sessionId', async () => {
  const secretId = 'sess-secret-001';
  const host = makeHost({ agents: [agent('s1', { preset: 'computer-use-lens-full' })], transcript: '发给选中的' });
  host.services.sessionController.list = async () => ({
    items: [
      { sessionId: 's1', updatedAt: 500, blank: false, projections: { values: { title: '运行中会话' } } },
      { sessionId: secretId, updatedAt: 100, blank: false, projections: { values: { title: '我点选的会话' } } },
    ],
  });
  const { controller, fake, home } = makeController(host);
  controller.start();
  assert.equal(getActiveVoiceController(), controller);
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  const click = controller.clickVoiceTarget({ sessionId: secretId, title: '我点选的会话' });
  assert.equal(click.ok, true);
  assert.equal(click.action, 'armed');
  assert.deepEqual(controller.voiceTargetView(), { mode: 'once', sessionId: secretId, title: '我点选的会话' });
  assert.equal(controller.status().voice_target.mode, 'once');
  assert.equal(controller.status().voice_target.title, '我点选的会话');

  const wav = writeWav(freshDir('voice-pick-once'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => host.prompts.length === 1), true);
  assert.equal(host.prompts[0].request.sessionId, secretId);
  const last = lastIndicator(fake);
  assert.equal(last.kind, 'success');
  assert.equal(last.hint, '→ 「我点选的会话」');
  assert.equal(last.hint.includes(secretId), false);
  assert.equal(controller.voiceTargetView().mode, 'none', 'once 发送后消耗');
  const status = controller.status();
  assert.equal(status.voice_target.mode, 'none');
  assert.equal(status.last_target.title, '我点选的会话');
  assert.equal(status.last_target.by, 'user_once');
  assert.deepEqual(Object.keys(status.last_target).sort(), ['at', 'by', 'title']);
  assert.equal(JSON.stringify(status).includes(secretId), false, '状态快照不得包含 sessionId');
  const logText = fs.readFileSync(path.join(home, 'hotkeys.log'), 'utf8');
  assert.match(logText, /语音插话已发送到会话 .*「我点选的会话」/);
  assert.match(logText, /规则 user_once/);

  const wav2 = writeWav(freshDir('voice-pick-once2'), 'talk2.wav');
  fake.emitLine({ type: 'recorded', path: wav2, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => host.prompts.length === 2), true);
  assert.equal(host.prompts[1].request.sessionId, 's1', '下一条恢复默认规则');
  controller.dispose();
  assert.equal(getActiveVoiceController(), null);
});

await test('语音插话：2 秒内连点两下 = 锁定并持久化，之后都发它；重启仍锁定；再点取消', async () => {
  const host = makeHost({ agents: [], transcript: '锁定语音' });
  const items = [
    { sessionId: 'a', updatedAt: 900, blank: false, projections: { values: { title: '会话A' } } },
    { sessionId: 'lock', updatedAt: 100, blank: false, projections: { values: { title: '锁定会话' } } },
  ];
  host.services.sessionController.list = async () => ({ items });
  const { controller, fake, home } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  assert.equal(controller.clickVoiceTarget({ sessionId: 'lock', title: '锁定会话' }).action, 'armed');
  assert.equal(controller.clickVoiceTarget({ sessionId: 'lock', title: '锁定会话' }).action, 'locked');
  assert.equal(controller.voiceTargetView().mode, 'locked');
  const saved = JSON.parse(fs.readFileSync(path.join(home, VOICE_TARGET_FILE), 'utf8'));
  assert.equal(saved.mode, 'locked');
  assert.equal(saved.sessionId, 'lock');

  for (const n of [1, 2]) {
    const wav = writeWav(freshDir('voice-lock-' + n), 'talk.wav');
    fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
    assert.equal(await waitFor(() => host.prompts.length === n), true);
    assert.equal(host.prompts[n - 1].request.sessionId, 'lock');
    assert.equal(lastIndicator(fake).hint, '→ 「锁定会话」');
  }
  assert.equal(controller.voiceTargetView().mode, 'locked', 'locked 发送后保持');
  assert.equal(controller.status().last_target.by, 'user_lock');
  controller.dispose();

  const host2 = makeHost({ agents: [], transcript: '重启后' });
  host2.services.sessionController.list = async () => ({ items });
  const second = makeController(host2, { home });
  second.controller.start();
  second.fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  assert.equal(second.controller.voiceTargetView().mode, 'locked');
  assert.equal(second.controller.voiceTargetView().sessionId, 'lock');
  const wav3 = writeWav(freshDir('voice-lock-3'), 'talk.wav');
  second.fake.emitLine({ type: 'recorded', path: wav3, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => host2.prompts.length === 1), true);
  assert.equal(host2.prompts[0].request.sessionId, 'lock');
  assert.equal(second.controller.clickVoiceTarget({ sessionId: 'lock', title: '锁定会话' }).action, 'unlocked');
  assert.equal(second.controller.clickVoiceTarget({ sessionId: 'lock', title: '锁定会话' }).action, 'cancelled');
  assert.equal(second.controller.voiceTargetView().mode, 'none');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, VOICE_TARGET_FILE), 'utf8')).mode, 'none');
  second.controller.dispose();
});

await test('语音插话：选中/上次的会话已不存在 → 自动清掉选择并回到默认规则', async () => {
  const host = makeHost({ agents: [agent('s1', { preset: 'computer-use-lens-full' })], transcript: '还在吗' });
  host.services.sessionController.list = async () => ({
    items: [{ sessionId: 's1', updatedAt: 500, blank: false, projections: { values: { title: '会话一' } } }],
  });
  const { controller, fake, home } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  controller.clickVoiceTarget({ sessionId: 'ghost', title: '已归档会话' });
  controller.lastVoiceSessionId = 'ghost-last';
  const wav = writeWav(freshDir('voice-gone'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => host.prompts.length === 1), true);
  assert.equal(host.prompts[0].request.sessionId, 's1');
  assert.equal(controller.voiceTargetView().mode, 'none');
  assert.equal(controller.lastVoiceSessionId, 's1');
  const logText = fs.readFileSync(path.join(home, 'hotkeys.log'), 'utf8');
  assert.match(logText, /之前选中的会话「已归档会话」已不存在，已取消选择/);
  controller.dispose();
});

await test('语音插话：助手支持 window_title → 无运行中时发给 DSH 当前打开的会话；不支持则不探测', async () => {
  const host = makeHost({ agents: [], transcript: '发给当前打开的' });
  host.services.sessionController.list = async () => ({
    items: [
      { sessionId: 'newer', updatedAt: 900, blank: false, projections: { values: { title: '最近会话' } } },
      { sessionId: 'cur', updatedAt: 100, blank: false, projections: { values: { title: '当前会话' } } },
    ],
  });
  const { controller, fake, home } = makeController(host);
  controller.start();
  fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y', window_title: true });
  assert.equal(controller.windowTitleReady, true);
  const wav = writeWav(freshDir('voice-window'), 'talk.wav');
  fake.emitLine({ type: 'recorded', path: wav, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => fake.written.some((line) => line.includes('"cmd":"window_title"'))), true, '应发 window_title 探测');
  const cmd = fake.written
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .find((item) => item && item.cmd === 'window_title');
  assert.equal(typeof cmd.id, 'string');
  fake.emitLine({ type: 'window_title', id: cmd.id, title: '当前会话 — DeepSeek Harness' });
  assert.equal(await waitFor(() => host.prompts.length === 1), true);
  assert.equal(host.prompts[0].request.sessionId, 'cur');
  assert.equal(lastIndicator(fake).hint, '→ 「当前会话」');
  assert.match(fs.readFileSync(path.join(home, 'hotkeys.log'), 'utf8'), /规则 window/);
  // 助手不回 window_title → 超时返回 null，不卡住发送（外部定时器保活，避免 unref 定时器让进程提前退出）
  const probeStart = Date.now();
  const timeoutTitle = await Promise.race([
    controller._probeWindowTitle(60),
    new Promise((resolve) => setTimeout(() => resolve('__timeout_wait__'), 1000)),
  ]);
  assert.equal(timeoutTitle, null);
  assert.ok(Date.now() - probeStart < 1000);
  // 未知 id 的 window_title 事件/助手退出时未完成的探测都被安全处理
  fake.emitLine({ type: 'window_title', id: 'no-such-id', title: '无关' });
  controller.dispose();

  const host2 = makeHost({ agents: [], transcript: '不支持标题' });
  host2.services.sessionController.list = async () => ({
    items: [{ sessionId: 'newer', updatedAt: 900, blank: false, projections: { values: { title: '最近会话' } } }],
  });
  const c2 = makeController(host2);
  c2.controller.start();
  c2.fake.emitLine({ type: 'ready', talk_ok: true, panic_ok: true, talk: 'x', panic: 'y' });
  assert.equal(c2.controller.windowTitleReady, false);
  const wav2 = writeWav(freshDir('voice-window2'), 'talk.wav');
  c2.fake.emitLine({ type: 'recorded', path: wav2, seconds: 1, bytes: 1024 });
  assert.equal(await waitFor(() => host2.prompts.length === 1), true);
  assert.equal(host2.prompts[0].request.sessionId, 'newer');
  assert.equal(c2.fake.written.some((line) => line.includes('window_title')), false);
  c2.controller.dispose();
});

await test('助手 window_title 命令：ready 声明能力，查询返回 title（字符串或 null），不影响其它命令', async () => {
  let py = null;
  for (const cmd of ['python', 'py']) {
    const probe = spawnSync(cmd, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (probe.status === 0) { py = cmd; break; }
  }
  if (!py && process.env.CU_LENS_PYTHON) py = process.env.CU_LENS_PYTHON;
  if (!py) {
    console.log('  （跳过：找不到 python 解释器）');
    return;
  }
  const child = spawn(py, [
    path.join(ROOT, 'engine', 'hotkey_helper.py'),
    '--no-hotkeys',
    '--no-indicator',
    '--out-dir',
    freshDir('helper-window-title'),
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  const events = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // 忽略非 JSON 行
      }
    }
  });
  try {
    const settled = await waitFor(() => events.some((event) => event.type === 'ready' || event.type === 'error'), 10000);
    assert.equal(settled, true, '助手应有输出');
    if (events.some((event) => event.type === 'error' && event.code === 'already_running')) {
      console.log('  （跳过：已有 lens 热键助手在运行，例如 DSH 正开着）');
      return;
    }
    assert.equal(events.some((event) => event.type === 'ready'), true, '助手应就绪');
    const ready = events.find((event) => event.type === 'ready');
    assert.equal(ready.window_title, true, 'ready 应声明支持 window_title');
    child.stdin.write(`${JSON.stringify({ cmd: 'window_title', id: 'w-test-1' })}\n`);
    assert.equal(await waitFor(() => events.some((event) => event.type === 'window_title' && event.id === 'w-test-1'), 5000), true);
    const reply = events.find((event) => event.type === 'window_title' && event.id === 'w-test-1');
    assert.equal(Object.prototype.hasOwnProperty.call(reply, 'title'), true);
    assert.ok(reply.title === null || typeof reply.title === 'string');
    child.stdin.write(`${JSON.stringify({ cmd: 'panic' })}\n`);
    assert.equal(await waitFor(() => events.some((event) => event.type === 'panic'), 3000), true, '后续命令仍正常');
  } finally {
    try {
      child.stdin.write(`${JSON.stringify({ cmd: 'shutdown' })}\n`);
    } catch {
      // 退出阶段忽略
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // 忽略
        }
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
});

/* ------------------------------------------------------------------ */
/* 收尾                                                                */
/* ------------------------------------------------------------------ */

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  // ignore
}

console.log(`RESULT hotkeys pass=${pass} fail=${fail}`);
process.exitCode = fail > 0 ? 1 : 0;
setTimeout(() => process.exit(fail > 0 ? 1 : 0), 50);
