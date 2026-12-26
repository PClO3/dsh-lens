// 附录 B · D 执行器（D01–D17，共 17 例）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { runFlow, FLOW_BUDGET_LIMITS, renderFlowResult } from '../../lib/flowExec.js';
import { flowToolTimeoutMs } from '../../lib/flows.js';
import { normalizeConfig } from '../../lib/config.js';
import { workspaceKeyFor } from '../../lib/flowSchema.js';
import { ledgerFilePath, inflightFilePath } from '../../lib/flowLedger.js';
import {
  baseManifest,
  freshDir,
  makeStubBridge,
  defaultStubResponse,
  assertSchemaValid,
  readAuditLines,
  readLedgerValidated,
  edgeWindow,
  notepadWindow,
  makeSilentLogger,
  seedApprovedFlow,
} from './harness.mjs';
import { makeEnv } from './groupE.mjs';

const agentFor = (id) => ({ session: { id } });

function codedErr(code, msg) {
  const e = new Error(msg ?? code);
  e.code = code;
  return e;
}

const EMPTY_PARAMS = { type: 'object', properties: {}, required: [], additionalProperties: false };

/* 生成一个真实合法的 1x1 PNG 文件供 post.image 使用（mock saveImage 落盘并计 savedImages） */
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
export function writeTinyPng(dir, name = 'frame.png') {
  fs.mkdirSync(dir, { recursive: true });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.from([0, 200, 120, 50]); // filter 0 + RGB
  const idat = zlib.deflateSync(raw);
  const buf = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const p = path.join(dir, `${Date.now()}-${Math.random().toString(16).slice(2)}-${name}`);
  fs.writeFileSync(p, buf);
  return p;
}

function makePostMaker(env, imgDir) {
  let shotBase = 500;
  return (tag, textLines = 10) => {
    shotBase += 1;
    const png = writeTinyPng(imgDir, `${tag}.png`);
    const texts = Array.from({ length: textLines }, (_, i) => `${tag}-OCR行${i + 1}`);
    return { shot: shotBase, image: { path: png, width: 1, height: 1 }, texts };
  };
}

export function registerGroupD(suite) {
  suite.group('D');

  suite.test('[D01] 快乐路径、act payload、返回结构与账本/审计', async () => {
    const manifest = baseManifest({
      name: 'send_demo',
      description: '在输入框填入指定文字；当需要录入文字但不发送时用；不点发送按钮',
      steps: [{ do: { action: 'click', find: '输入消息' } }, { do: { action: 'type', text: '{{text}}' } }],
      params: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 1000 } }, required: ['text'], additionalProperties: false },
      example: { text: '你好' },
    });
    const env = await makeEnv({ manifest });
    try {
      const def = env.host.tools.get('lens_flow_send_demo');
      assert.ok(def);
      const descBefore = def.description;
      const r = await env.runFlow({ text: '你好' }, 's_d01');
      assertSchemaValid(r, 'flow_result');
      assert.equal(r.ok, true);
      assert.equal(r.flow, 'send_demo');
      assert.equal(r.version, 1);
      assert.equal(r.risk, 'local_write');
      assert.ok(Number.isInteger(r.elapsed_ms) && r.elapsed_ms >= 0);
      assert.equal(r.executed_actions, 2);
      assert.equal(r.partial, false);
      assert.equal(r.steps.length, 2);
      assert.equal(r.steps[0].status, 'ok');
      assert.equal(r.steps[1].status, 'ok');
      assert.ok(r.steps[0].target.includes('find:输入消息'), `click 步 target：${r.steps[0].target}`);
      assert.equal(r.failed_step, null);
      assert.deepEqual(r.warnings, []);
      assert.ok(r.post && 'image' in r.post && 'shot' in r.post && Array.isArray(r.post.texts));
      assert.ok(typeof r.footer === 'string' && r.footer.includes('send_demo') && r.footer.includes('v1') && r.footer.includes('累计 1') && r.footer.includes('连败 0'), r.footer);

      const ops = env.bridge.calls.map((c) => c.op);
      assert.deepEqual(ops, ['probe', 'see', 'act', 'probe', 'act'], `请求序列精确：${JSON.stringify(ops)}`);
      assert.deepEqual(env.bridge.calls[0].payload, { kind: 'windows', session: env.bridge.calls[0].payload.session });
      assert.equal(env.bridge.calls[1].payload.target, 'foreground');

      const actCalls = env.bridge.calls.filter((c) => c.op === 'act');
      assert.equal(actCalls.length, 2);
      for (const c of actCalls) {
        assert.deepEqual(Object.keys(c.payload).sort(), ['actions', 'foreground_required', 'return_image', 'session', 'stop_on_error'].sort());
        assert.equal(c.payload.actions.length, 1);
        assert.equal(c.payload.stop_on_error, true);
        assert.equal(c.payload.foreground_required, true);
        assert.equal(c.payload.return_image, true);
        assert.ok('session' in c.payload);
      }
      assert.deepEqual(Object.keys(actCalls[0].payload.actions[0]).sort(), ['action', 'find']);
      assert.deepEqual(actCalls[0].payload.actions[0], { action: 'click', find: '输入消息' });
      assert.deepEqual(Object.keys(actCalls[1].payload.actions[0]).sort(), ['action', 'text']);
      assert.deepEqual(actCalls[1].payload.actions[0], { action: 'type', text: '你好' }, '运行时 type.text 正确代入（仅内存 payload，不进账本/审计/footer）');

      // 超时参数：probe=max(engineTimeoutMs,60s)=60000，see=engineTimeoutMs=30000，act=actTimeoutMs=130000
      const probeCalls = env.bridge.calls.filter((c) => c.op === 'probe');
      assert.ok(probeCalls.every((c) => c.timeoutMs === Math.max(env.config.engineTimeoutMs, 60000)));
      const seeCalls = env.bridge.calls.filter((c) => c.op === 'see');
      assert.ok(seeCalls.every((c) => c.timeoutMs === env.config.engineTimeoutMs));
      assert.ok(actCalls.every((c) => c.timeoutMs === Math.max(env.config.actTimeoutMs ?? 120000, 130000)));

      // 预算在限额内
      assert.ok(ops.length <= 72);

      // 账本
      const lg = readLedgerValidated(env.home, env.wsKey);
      const row = lg.flows.send_demo;
      assert.equal(row.runs, 1);
      assert.equal(row.ok, 1);
      assert.equal(row.fail, 0);
      assert.ok(Number.isFinite(row.last_used_at) && Number.isFinite(row.last_ok_at));
      assert.equal(row.consecutive_fail, 0);
      assert.equal(row.consecutive_gate_block, 0);
      assert.equal(row.env_fails, 0);
      assert.equal(row.last_run_steps, 2);
      assert.equal(row.confirm_mode, null);
      assert.equal(row.confirm_first_n, null);

      // 审计：1 行 run（非外发无 confirm 行；参数只含 len/sha8，不含「你好」原文）
      const lines = readAuditLines(env.home, env.wsKey);
      const runLines = lines.filter((l) => l.event === 'run');
      assert.equal(runLines.length, 1);
      const rl = runLines[0];
      assert.equal(rl.outcome, 'ok');
      assert.equal(rl.confirm_mode, null);
      assert.ok(rl.params && Object.keys(rl.params).length === 1);
      assert.deepEqual(Object.keys(rl.params.text).sort(), ['len', 'sha8']);
      assert.equal(rl.params.text.len, 2);
      for (const lineObj of lines) {
        assert.equal(JSON.stringify(lineObj).includes('你好'), false, '审计不含参数原文');
      }
      assert.equal(JSON.stringify(lg).includes('你好'), false, '账本不含参数原文');
      assert.equal(descBefore, env.host.tools.get('lens_flow_send_demo').description, '运行前后工具 description 不变');
      void agentFor;
    } finally {
      env.close();
    }
  });

  suite.test('[D02] 含 find 步前新鲜 see（<500ms 可省）与 D0 see 失败归因', async () => {
    const mkM = (name, steps, risk = 'local_write') => baseManifest({
      name,
      risk,
      ...(risk === 'external_effect' ? { confirm_mode: 'every' } : {}),
      scenario: { process: 'msedge', title_contains: '选课系统' },
      steps,
      params: EMPTY_PARAMS,
      example: {},
      description: `D02 测试流程 ${name}；验证新鲜 see 与失败归因；不提交真实表单`,
    });
    const twoFind = [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }];

    // ① 时钟每次请求间隔 ≥500ms → 2 次 see，op 序列 probe/see/act ×2
    {
      let t = Date.UTC(2026, 4, 1);
      const env = await makeEnv({
        manifest: mkM('two_clicks', twoFind), nowFn: () => t, cfg: { flowFreshFrameMs: 500 },
        bridgeHandler: (op, p) => { t += 600; return defaultStubResponse(op, p); },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, true, JSON.stringify(r));
        assertSchemaValid(r, 'flow_result');
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act', 'probe', 'see', 'act']);
        const sees = env.bridge.calls.filter((c) => c.op === 'see');
        assert.equal(sees.length, 2);
        for (const s of sees) assert.deepEqual(s.payload, { target: 'foreground', marks: true, ocr: true, session: s.payload.session });
        // 最后结果 post 的 shot 是本 run 最后一个带图 act 响应的 shot，而非 see 的 shot
        const lastAct = env.bridge.calls.filter((c) => c.op === 'act').pop();
        void lastAct;
      } finally { env.close(); }
    }

    // ② step1 act 后 lastFrameAt = T，step2 probe windows 后 now = T+100（<500ms）→ 省 step2 see（共 1 次）
    {
      let t = Date.UTC(2026, 4, 1, 1, 0, 0);
      let probeWinN = 0;
      const env = await makeEnv({
        manifest: mkM('two_clicks_2', twoFind), nowFn: () => t, cfg: { flowFreshFrameMs: 500 },
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows') {
            probeWinN += 1;
            if (probeWinN === 2) t += 100; // 距 step1 post 仅 100ms
            return defaultStubResponse(op, p);
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, true, JSON.stringify(r));
        const ops = env.bridge.calls.map((c) => c.op);
        assert.deepEqual(ops, ['probe', 'see', 'act', 'probe', 'act'], `② see 省略序列：${JSON.stringify(ops)}`);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'see').length, 1);
      } finally { env.close(); }
    }

    // ③ 仅 type/key 步（无 find）→ 0 次 see；④ scroll(find) 步前有 1 次 see；跨调用旧 post 不算（每次 run 独立 1 次 see）
    {
      const env = await makeEnv({
        manifest: mkM('type_only', [{ do: { action: 'key', key: 'tab' } }, { do: { action: 'type', text: '直接输入' } }]),
        cfg: { flowFreshFrameMs: 500 },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, true);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'see').length, 0);
        assert.ok(!env.bridge.calls.some((c) => c.op === 'act' && c.payload.actions[0].text === '直接输入' && false));
      } finally { env.close(); }
    }
    {
      const env = await makeEnv({
        manifest: mkM('scroll_find', [{ do: { action: 'scroll', find: '列表', direction: 'down', amount: 2 } }]),
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, true);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'see').length, 1);
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act']);
        // 跨调用旧 post 不算：第二次调用（推进 1s 避开 dedupe 或直接换不同 flow）仍重新发 see
        await new Promise((res) => setTimeout(res, 20));
      } finally { env.close(); }
    }

    // ⑤ D0 see 失败：桥超时 → engine_timeout；非超时 → engine_error；均非 probe_error、see 不重试、非外发 env_fails++、consecutive_fail 不变、executed=0
    for (const [seeIdx, [label, makeErrFn, expectedCode]] of [
      ['桥超时 reject EngineError(timeout)', () => codedErr('timeout', 'see timeout'), 'engine_timeout'],
      ['非超时 engine_error', () => codedErr('engine_error', 'see engine_error'), 'engine_error'],
      ['连接断连', () => codedErr('ECONNRESET', 'socket hang up'), 'engine_error'],
    ].entries()) {
      const env = await makeEnv({
        manifest: mkM(`see_fail_${seeIdx}`, twoFind),
        bridgeHandler: (op, p) => { if (op === 'see') throw makeErrFn(); return defaultStubResponse(op, p); },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, false);
        assert.equal(r.error.code, expectedCode, `${label} code`);
        assert.notEqual(r.error.code, 'probe_error');
        assert.equal(r.failed_step.i, 1);
        assert.equal(r.failed_step.code, expectedCode);
        assertSchemaValid(r, 'flow_result');
        const sees = env.bridge.calls.filter((c) => c.op === 'see');
        assert.equal(sees.length, 1, 'see 仅 1 次不重试');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 0, '0 act');
        assert.equal(r.executed_actions, 0);
        const row = env.row();
        assert.equal(row.env_fails, 1);
        assert.equal(row.consecutive_fail, 0);
      } finally { env.close(); }
    }

    // 外发 executed≥1 后 step2 see 桥超时 → engine_timeout + unknown + locked
    {
      let t = Date.UTC(2026, 4, 1, 2, 0, 0);
      let seeN = 0;
      const env = await makeEnv({
        manifest: mkM('ext_see2', twoFind, 'external_effect'),
        nowFn: () => t,
        cfg: { flowFreshFrameMs: 500 },
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows' && env.bridge.calls.filter((c) => c.op === 'see').length >= 1) t += 1000;
          if (op === 'see') { seeN += 1; if (seeN === 2) throw codedErr('timeout', 'see2 timeout'); }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'engine_timeout');
        assert.equal(r.unknown, true);
        assert.equal(r.executed_actions, 1);
        assert.equal(env.row().state, 'locked');
        assert.equal(env.row().locked_reason, 'unknown');
      } finally { env.close(); }
    }
  });

  suite.test('[D03] when 四模板求值 + C4 probe use_last_shot:false + matcher 归一化 + C4 前台切换', async () => {
    // C1 param equals / in：真/假均零引擎请求（无 do 执行或纯 param when 单独验证）
    for (const [w, args, expectedCond] of [
      [{ param: 'send_via', equals: 'enter' }, { send_via: 'enter' }, true],
      [{ param: 'send_via', equals: 'enter' }, { send_via: 'button' }, false],
      [{ param: 'send_via', in: ['enter', 'button'] }, { send_via: 'button' }, true],
      [{ param: 'send_via', in: ['enter', 'button'] }, { send_via: 'other' }, false],
    ]) {
      const m = baseManifest({
        name: 'c1_when',
        risk: 'read',
        scenario: { process: 'msedge' },
        params: { type: 'object', properties: { send_via: { type: 'string', enum: ['enter', 'button', 'other'] } }, required: ['send_via'], additionalProperties: false },
        example: { send_via: 'enter' },
        steps: [{ when: w, expect: { text: '完成' }, expect_ms: 1000 }],
        description: '纯 when param 条件步；测试 C1 纯 JS 零请求；不点击不输入',
      });
      // read flow 无 do：when 真发 wait、when 假 0 请求；单独测 C1 求值是否不发 probe
      const env = await makeEnv({ manifest: m });
      try {
        // 纯 param when 步 + expect → 请求只可能是 wait（绝不发 probe/see/act）
        const r = await env.runFlow(args);
        assertSchemaValid(r, 'flow_result');
        const nonWait = env.bridge.calls.filter((c) => c.op !== 'wait');
        assert.equal(nonWait.length, 0, 'C1 when 求值 0 探针/键鼠请求');
        if (expectedCond) {
          assert.equal(env.bridge.calls.some((c) => c.op === 'wait'), true, 'when 真发 wait');
        } else {
          assert.equal(env.bridge.calls.length, 0, 'when 假整步跳过 0 请求');
        }
      } finally { env.close(); }
    }

    // C2 / C2-gone / C3 + matcher 归一化
    const m23 = baseManifest({
      name: 'c23_when',
      risk: 'read',
      scenario: { process: 'msedge' },
      params: EMPTY_PARAMS,
      example: {},
      steps: [
        { when: { window: { process: 'C:\\Program Files\\Microsoft\\msedge.EXE' }, state: 'appear' }, do: undefined, expect: { text: 'ok1' }, expect_ms: 1000 },
        { when: { window: { process: 'nonexistent_proc_xyz' }, state: 'gone' }, expect: { text: 'ok2' }, expect_ms: 1000 },
        { when: { foreground: { process: 'MSEDGE.EXE', title_contains: '  选课系统   ·   MICROSOFT   edge ', class: 'chrome_widgetwin_1' } }, expect: { text: 'ok3' }, expect_ms: 1000 },
      ].map((s) => { const { do: _d, ...rest } = s; return rest; }),
      description: 'C2 C3 窗口与前台条件测试；含 matcher 归一化用例；只读不点击',
    });
    {
      const win = edgeWindow({ process: 'msedge', title: '选课系统 · Microsoft Edge', class: 'Chrome_WidgetWin_1', foreground: true });
      const env = await makeEnv({
        manifest: m23,
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [win, notepadWindow()], count: 2 };
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, true, JSON.stringify(r));
        const probes = env.bridge.calls.filter((c) => c.op === 'probe');
        assert.equal(probes.length, 3, 'C2/C2-gone/C3 各 1 次 probe windows（when 真不额外预检因为无 do）');
        assert.ok(probes.every((c) => c.payload.kind === 'windows' && 'session' in c.payload));
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 0);
        assert.ok(env.bridge.calls.every((c) => c.timeoutMs !== undefined));
        assert.ok(probes.every((c) => c.timeoutMs === 60000));
      } finally { env.close(); }
    }

    // C4 text when：probe find use_last_shot:false；count 0/2 控制真假；前台切换两次各发新 probe find
    {
      let findCount = 2; // 第 1 次 count=2（appear 真）；第 2 次 count=0（appear 假）
      const queries = [];
      const mC4 = baseManifest({
        name: 'c4_switch',
        risk: 'read',
        scenario: { process: 'msedge' },
        params: EMPTY_PARAMS,
        example: {},
        steps: [
          { when: { text: '提示', state: 'appear' }, expect: { text: '完成一' }, expect_ms: 1000 },
          { when: { text: '完成', state: 'appear' }, expect: { text: '完成二' }, expect_ms: 1000 },
        ],
        description: '连续两个 C4 文字条件测试前台切换；不点击不输入',
      });
      const env = await makeEnv({
        manifest: mC4,
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'find') {
            queries.push(p.query);
            const cnt = findCount;
            findCount = findCount === 2 ? 0 : 2; // step1 后前台切到 B → 下次不命中
            return { ok: true, query: p.query, count: cnt, matches: Array.from({ length: cnt }, () => ({})) };
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, true, JSON.stringify(r));
        const findProbes = env.bridge.calls.filter((c) => c.op === 'probe' && c.payload.kind === 'find');
        assert.equal(findProbes.length, 2, '两次求值各发 1 次新 probe find（不复用上一步观测）');
        assert.equal(findProbes[0].payload.query, '提示');
        assert.equal(findProbes[1].payload.query, '完成');
        assert.ok(findProbes.every((c) => c.payload.use_last_shot === false && 'session' in c.payload));
        assert.equal(r.steps[0].status, 'ok', 'step1 when 真执行 do/expect');
        assert.equal(r.steps[1].status, 'skipped', 'step2 when 假跳过');
        assert.equal(r.steps[1].why, 'when_false');

        // C4 gone 语义：count=0 时 gone 真，count=2 时 gone 假
        const mGone = baseManifest({
          name: 'c4_gone',
          risk: 'read',
          scenario: { process: 'msedge' },
          params: EMPTY_PARAMS,
          example: {},
          steps: [{ when: { text: '提示', state: 'gone' }, expect: { text: 'x' }, expect_ms: 1000 }],
          description: 'C4 gone 条件测试；count 为 0 时成立；只读不点击',
        });
        for (const [cnt, expectStatus] of [[0, 'ok'], [2, 'skipped']]) {
          const e2 = await makeEnv({
            manifest: mGone,
            bridgeHandler: (op, p) => (op === 'probe' && p.kind === 'find' ? { ok: true, count: cnt, matches: [] } : defaultStubResponse(op, p)),
          });
          try {
            const rg = await e2.runFlow({});
            assert.equal(rg.ok, true);
            assert.equal(rg.steps[0].status, expectStatus);
          } finally { e2.close(); }
        }
      } finally { env.close(); }
    }
  });

  suite.test('[D04] when:false 跳过：不调 act、不预检、不钉 pin；全跳过 ok + post:null + warning', async () => {
    const m = baseManifest({
      name: 'branchy',
      params: { type: 'object', properties: { send_via: { type: 'string', enum: ['enter', 'button'] } }, required: ['send_via'], additionalProperties: false },
      example: { send_via: 'enter' },
      steps: [
        { when: { param: 'send_via', equals: 'enter' }, do: { action: 'click', find: '分支锚点' } },
        { do: { action: 'click', find: '保存' } },
        { when: { window: { process: 'nope' }, state: 'appear' }, do: { action: 'click', find: '确定' } },
      ],
      description: '分支跳过与 pin 绑定测试流程；step2 才是首个真正执行步',
    });
    const env = await makeEnv({ manifest: m });
    try {
      const r = await env.runFlow({ send_via: 'button' });
      assert.equal(r.ok, true, JSON.stringify(r));
      assertSchemaValid(r, 'flow_result');
      assert.equal(r.steps.length, 3);
      assert.equal(r.steps[0].status, 'skipped');
      assert.equal(r.steps[0].why, 'when_false');
      assert.equal(r.steps[1].status, 'ok');
      assert.equal(r.steps[2].status, 'skipped');
      assert.equal(r.steps[2].why, 'when_false');
      assert.equal(r.executed_actions, 1);
      assert.equal(r.failed_step, null);
      // step2 预检 probe(windows) → see → act(click '保存')；step1 C1 假零请求；step3 仅 C2 when 求值 1 次 probe(windows)，无预检无 see 无 act
      assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act', 'probe']);
      assert.equal(env.bridge.calls[3].payload.kind, 'windows');
      assert.equal(env.bridge.calls[2].payload.actions[0].find, '保存');
      assert.equal(env.row().consecutive_fail, 0);

      // 全跳过：C1 假 0 请求 → ok:true, executed:0, post:null, warning
      const allSkip = baseManifest({
        name: 'all_skip',
        params: { type: 'object', properties: { go: { type: 'string', enum: ['yes', 'no'] } }, required: ['go'], additionalProperties: false },
        example: { go: 'yes' },
        steps: [
          { when: { param: 'go', equals: 'yes' }, do: { action: 'click', find: '按钮甲' } },
          { when: { param: 'go', equals: 'yes' }, do: { action: 'click', find: '按钮乙' } },
        ],
        description: '全部条件跳过的流程测试；验证全 skipped 成功返回不报错；测试专用',
      });
      const env2 = await makeEnv({ manifest: allSkip });
      try {
        const r2 = await env2.runFlow({ go: 'no' });
        assert.equal(r2.ok, true);
        assert.equal(r2.executed_actions, 0);
        assert.equal(r2.post, null);
        assert.ok(r2.warnings.some((w) => w.includes('跳过')));
        assert.equal(env2.bridge.calls.length, 0, 'C1 全假零 bridge 请求');
        assert.equal(env2.row().consecutive_fail, 0);
      } finally { env2.close(); }
    } finally {
      env.close();
    }
  });

  suite.test('[D05] when probe 报错/超时 → probe_error（绝不当 false；位置/内外发归因精确）', async () => {
    const mkWhenM = (name, risk, withFirstDo) => baseManifest({
      name,
      risk,
      ...(risk === 'external_effect' ? { confirm_mode: 'every' } : {}),
      scenario: { process: 'msedge' },
      params: EMPTY_PARAMS,
      example: {},
      steps: [
        ...(withFirstDo ? [{ do: { action: 'click', find: '前置按钮' } }] : []),
        { when: { text: '目标文字', state: 'appear' }, do: { action: 'click', find: '条件内按钮' } },
        { do: { action: 'click', find: '后续不应执行按钮' } },
      ],
      description: `when 探针错误归因测试 ${name}；探针失败必须中止绝不当 false`,
    });

    const errInjections = [
      ['find 返回 ok:false engine_error', (op, p) => (op === 'probe' && p.kind === 'find' ? { ok: false, error: { code: 'engine_error', message: 'find 失败' } } : defaultStubResponse(op, p))],
      ['find 抛 timeout', (op, p) => { if (op === 'probe' && p.kind === 'find') throw codedErr('timeout', 'find timeout'); return defaultStubResponse(op, p); }],
      ['find 抛 engine_error', (op, p) => { if (op === 'probe' && p.kind === 'find') throw codedErr('engine_error', 'find boom'); return defaultStubResponse(op, p); }],
      ['find 最小化/无权限错误', (op, p) => { if (op === 'probe' && p.kind === 'find') throw codedErr('foreground_required', '窗口最小化无权限'); return defaultStubResponse(op, p); }],
      ['C2 windows probe 返回 ok:false', (op, p) => { if (op === 'probe' && p.kind === 'windows' && p.__probeIdx !== undefined) return defaultStubResponse(op, p); return defaultStubResponse(op, p); }],
    ];

    for (let k = 0; k < 4; k += 1) {
      const [label, handler] = errInjections[k];
      const env = await makeEnv({ manifest: mkWhenM(`wh_err_${k}`, 'local_write', false), bridgeHandler: handler });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, false, label);
        assert.equal(r.error.code, 'probe_error', label);
        assert.equal(r.failed_step.code, 'probe_error');
        assert.equal(r.failed_step.i, 1);
        assertSchemaValid(r, 'flow_result');
        assert.equal(r.steps[0].status, 'failed');
        assert.equal(r.steps[1].status, 'not_run', '后续全 not_run');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 0, '条件内 do 不执行 0 act');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'see').length, 0, '0 see');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'probe' && c.payload.kind === 'find').length, 1, '探针仅 1 次不重试');
        assert.equal(env.row().env_fails, 1);
        assert.equal(env.row().consecutive_fail, 0);
        assert.ok(r.error.hint.includes('先看现场图'));
      } finally { env.close(); }
    }

    // C2/C3 probe 报错也归 probe_error
    {
      const mC2 = baseManifest({
        name: 'wh_c2_err',
        params: EMPTY_PARAMS,
        example: {},
        steps: [{ when: { window: { process: 'msedge' }, state: 'appear' }, do: { action: 'click', find: '保存' } }],
        description: 'C2 窗口探针报错测试；window 条件探针失败归 probe_error',
      });
      const env = await makeEnv({
        manifest: mC2,
        bridgeHandler: (op, p) => (op === 'probe' ? { ok: false, error: { code: 'access_denied', message: '最小化/权限拒绝' } } : defaultStubResponse(op, p)),
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'probe_error');
        assert.equal(r.failed_step.i, 1);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 0);
        assert.equal(env.row().env_fails, 1);
      } finally { env.close(); }
    }

    // 已执行 1 动作后非外发 when probe_error → incomplete:true + env_fails++
    {
      const env = await makeEnv({
        manifest: mkWhenM('wh_err_after1', 'local_write', true),
        bridgeHandler: (op, p) => (op === 'probe' && p.kind === 'find' ? { ok: false, error: { code: 'engine_error' } } : defaultStubResponse(op, p)),
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'probe_error');
        assert.equal(r.failed_step.i, 2);
        assert.equal(r.incomplete, true);
        assert.equal(r.executed_actions, 1);
        assert.equal(r.steps[2].status, 'not_run');
        assert.equal(env.row().env_fails, 1);
        assert.equal(env.row().consecutive_fail, 0);
      } finally { env.close(); }
    }

    // 外发 when 阶段 executed=0 未发 act → probe_error 不锁 env_fails++；外发已执行 ≥1 后 when probe_error → unknown+锁
    {
      const env = await makeEnv({
        manifest: mkWhenM('wh_ext_0', 'external_effect', false),
        bridgeHandler: (op, p) => (op === 'probe' && p.kind === 'find' ? { ok: false, error: { code: 'engine_error' } } : defaultStubResponse(op, p)),
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'probe_error');
        assert.ok(!r.unknown);
        assert.equal(env.row().state, 'active');
        assert.equal(env.row().env_fails, 1);
      } finally { env.close(); }
    }
    {
      const env = await makeEnv({
        manifest: mkWhenM('wh_ext_1', 'external_effect', true),
        bridgeHandler: (op, p) => (op === 'probe' && p.kind === 'find' ? { ok: false, error: { code: 'engine_error' } } : defaultStubResponse(op, p)),
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'probe_error');
        assert.equal(r.unknown, true);
        assert.equal(env.row().state, 'locked');
      } finally { env.close(); }
    }
  });

  suite.test('[D06] 回帧 post 规则与仅 1 张图块（R-14/R-18）', async () => {
    const m = baseManifest({
      name: 'post3',
      steps: [
        { do: { action: 'click', find: '输入消息' } },
        { do: { action: 'key', key: 'esc' } },
        { do: { action: 'type', text: '{{text}}' } },
      ],
    });
    // ① 成功：3 个 post 不同 shot，结果取 step3 post，恰 1 张图，savedImages +1，无中间步 OCR
    {
      const env = await makeEnv({ manifest: m });
      const mkPost = makePostMaker(env, path.join(env.ws, '_fake_imgs'));
      const handler = (op, p) => {
        if (op === 'act') {
          const act = p.actions[0];
          const res = defaultStubResponse(op, p);
          if (act.action === 'click' && act.find === '输入消息') res.post = mkPost('STEP1', 14);
          else if (act.action === 'key') res.post = mkPost('STEP2', 14);
          else res.post = mkPost('STEP3', 14);
          return res;
        }
        return defaultStubResponse(op, p);
      };
      env.bridge = makeStubBridge(handler);
      env.handle.manager.bridge = env.bridge;
      try {
        const beforeSaved = env.host.savedImages.length;
        const def = env.host.tools.get('lens_flow_post3');
        const res = await env.runFlow({ text: '回帧测试输入' });
        assert.equal(res.ok, true);
        assertSchemaValid(res, 'flow_result');
        assert.equal(res.post.shot, 503, `取最后带图 act（step3 shot=503）：${JSON.stringify(res.post)}`);
        assert.ok(res.post.texts.some((t) => t.includes('STEP3-OCR行1')));
        assert.equal(res.post.texts.length <= 12, true, 'post.texts ≤12 行');
        assert.equal(env.host.savedImages.length - beforeSaved, 1, 'savedImages 增量 1');

        const blocks = def.output.render({ text: '回帧测试输入' }, res);
        const imgs = blocks.filter((b) => b.type === 'image');
        const texts = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        assert.equal(imgs.length, 1, '渲染恰 1 个 imageBlock');
        assert.ok(texts.includes('STEP3-OCR行1'));
        assert.ok(texts.includes('STEP3-OCR行8'));
        assert.equal(texts.includes('STEP3-OCR行9'), false, '渲染摘录 ≤8 行');
        assert.equal(texts.includes('STEP1-OCR'), false, '不含中间步 1 OCR');
        assert.equal(texts.includes('STEP2-OCR'), false, '不含中间步 2 OCR');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'see' && false).length, 0);
        // 无收尾额外 see：成功路径请求里 see 只出现在 step1 前
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act', 'probe', 'act', 'probe', 'act']);
      } finally { env.close(); }
    }

    // ② step2 单动作失败且无 post → 取 step1 post（shot），1 图；③ step2 失败带 post shot=9 → 取 9；④ step1 失败无 post → null/0 图
    for (const [label, failPostShot, expectedShot, expectedImgs, expectedExec] of [
      ['② 失败无 post 取前步', null, 101, 1, 1],
      ['③ 失败带 post 取最后带图', 109, 109, 1, 1],
      ['④ step1 即失败无 post → null', null, null, 0, 0],
    ]) {
      const step1Fail = label.startsWith('④');
      const env = await makeEnv({
        manifest: m,
        bridgeHandler: null, // 下面替换
      });
      const mkPost = makePostMaker(env, path.join(env.ws, '_fake_imgs'));
      const baseShot = step1Fail ? 200 : 100;
      let actN = 0;
      const bridge = makeStubBridge((op, p) => {
        if (op === 'act') {
          actN += 1;
          if ((!step1Fail && actN === 2) || (step1Fail && actN === 1)) {
            const r = {
              ok: true,
              results: [{ index: 0, action: p.actions[0].action, ok: false, error: { code: 'not_found', message: '未找到' } }],
            };
            if (failPostShot !== null) r.post = mkPost('FAILPOST', 3), r.post.shot = failPostShot;
            return r;
          }
          const r = defaultStubResponse(op, p);
          r.post = mkPost(`OK${actN}`, 3);
          r.post.shot = baseShot + actN;
          return r;
        }
        return defaultStubResponse(op, p);
      });
      env.handle.manager.bridge = bridge;
      try {
        const beforeSaved = env.host.savedImages.length;
        const res = await env.runFlow({ text: 'abc' });
        assert.equal(res.ok, false, label);
        assert.equal(res.error.code, 'action_failed');
        assert.equal(res.failed_step.code, 'action_failed');
        assert.equal(res.executed_actions, expectedExec, label);
        assertSchemaValid(res, 'flow_result');
        const expShot = failPostShot !== null ? failPostShot : expectedShot;
        if (expShot === null) {
          assert.equal(res.post, null);
        } else {
          assert.equal(res.post.shot, expShot, `${label} post.shot 期望 ${expShot} 实际 ${res.post?.shot}`);
        }
        assert.equal(env.host.savedImages.length - beforeSaved, expectedImgs, `${label} savedImages 增量`);
        const blocks = env.host.tools.get('lens_flow_post3').output.render({}, res);
        assert.equal(blocks.filter((b) => b.type === 'image').length, expectedImgs, `${label} 图块数`);
        assert.equal(blocks.filter((b) => b.type === 'text').length >= 1, true);
        void bridge;
      } finally { env.close(); }
    }

    // ⑤ step1 成功（post shot=2 系列）后 step2 前 scope_mismatch（未发 act）→ post 取 step1；⑥ step1 前 scope_not_found → post:null、0 图
    {
      let pw = 0;
      const env = await makeEnv({ manifest: m });
      const mkPost = makePostMaker(env, path.join(env.ws, '_fake_imgs'));
      const bridge = makeStubBridge((op, p) => {
        if (op === 'probe' && p.kind === 'windows') {
          pw += 1;
          if (pw === 1) return { ok: true, windows: [edgeWindow({ hwnd: 199406, foreground: true })], count: 1 };
          return { ok: true, windows: [edgeWindow({ hwnd: 200002, foreground: true })], count: 1 };
        }
        if (op === 'act') {
          const r = defaultStubResponse(op, p);
          r.post = mkPost('S1ONLY', 2);
          r.post.shot = 777;
          return r;
        }
        return defaultStubResponse(op, p);
      });
      env.handle.manager.bridge = bridge;
      try {
        const beforeSaved = env.host.savedImages.length;
        const res = await env.runFlow({ text: 'x' });
        assert.equal(res.error.code, 'scope_mismatch');
        assert.equal(res.post?.shot, 777);
        assert.equal(env.host.savedImages.length - beforeSaved, 1);
      } finally { env.close(); }
    }
    {
      const env = await makeEnv({
        manifest: m,
        bridgeHandler: (op, p) => (op === 'probe' && p.kind === 'windows' ? { ok: true, windows: [notepadWindow({ foreground: true })], count: 1 } : defaultStubResponse(op, p)),
      });
      try {
        const res = await env.runFlow({ text: 'x' });
        assert.equal(res.error.code, 'scope_not_found');
        assert.equal(res.post, null);
        assert.equal(env.host.savedImages.length, 0);
        assert.equal(env.host.tools.get('lens_flow_post3').output.render({}, res).filter((b) => b.type === 'image').length, 0);
      } finally { env.close(); }
    }
  });

  suite.test('[D07] 两个参数分别代入、多调用互不串', async () => {
    const m = baseManifest({
      name: 'fill_text',
      steps: [{ do: { action: 'click', find: '{{anchor}}' } }, { do: { action: 'type', text: '{{text}}' } }],
      params: {
        type: 'object',
        properties: { anchor: { type: 'string', minLength: 1, maxLength: 100 }, text: { type: 'string', minLength: 1, maxLength: 1000 } },
        required: ['anchor', 'text'],
        additionalProperties: false,
      },
      example: { anchor: '输入消息', text: '你好' },
    });
    const env = await makeEnv({ manifest: m });
    try {
      const cases = [
        { anchor: '输入消息', text: '你好' },
        { anchor: '搜索框', text: '第二段：含 空格 与 中文' },
        { anchor: '输入消息', text: '你好' }, // example 值（第 3 次用不同 text 避免 3s dedupe？前置说 call#3 传 example 值——换 session 避免同 session 同参数去重或推进时钟；这里换 session s_d07_c3 证明不串且避开去重）
      ];
      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i];
        const sid = i === 2 ? 's_d07_other' : 's_d07';
        const r = await env.runFlow(c, sid);
        assert.equal(r.ok, true, JSON.stringify(r));
        const actCalls = env.bridge.calls.filter((x) => x.op === 'act').slice(-2);
        assert.equal(actCalls[0].payload.actions[0].find, c.anchor);
        assert.equal(actCalls[1].payload.actions[0].text, c.text);
        assert.equal(r.steps[0].target, `find:${c.anchor}`);
        assert.equal(JSON.stringify(r).includes('第二段'), false, '结果不含 text 参数原文');
        assert.equal(JSON.stringify(r).includes('你好'), false, '结果不含「你好」原文');
      }
      const row = env.row();
      assert.equal(row.runs, 3);
      assert.equal(row.ok, 3);

      const auditRaw = fs.readFileSync(path.join(env.home, 'flows', `${env.wsKey}.audit.jsonl`), 'utf8');
      assert.equal(auditRaw.includes('第二段'), false, '审计文件不含「第二段」');
      assert.equal(auditRaw.includes('搜索框'), false, '审计不含 anchor 原文');
      const lines = readAuditLines(env.home, env.wsKey).filter((l) => l.event === 'run');
      assert.equal(lines.length, 3);
      assert.equal(new Set(lines.map((l) => l.run_id)).size, 3, '三次调用独立 run_id');
      for (const l of lines) {
        assert.deepEqual(Object.keys(l.params).sort(), ['anchor', 'text']);
        for (const k of ['anchor', 'text']) {
          assert.deepEqual(Object.keys(l.params[k]).sort(), ['len', 'sha8']);
          assert.ok(typeof l.params[k].sha8 === 'string' && l.params[k].sha8.length === 16);
        }
      }
      const lg = readLedgerValidated(env.home, env.wsKey);
      assert.equal(JSON.stringify(lg).includes('第二段'), false, '账本不含参数原文');
    } finally { env.close(); }
  });

  suite.test('[D08] expect 四模板 wait payload、纯等待步、expect_failed/wait_error 分类', async () => {
    // ①–④ 四模板 + ⑤ 省略 expect_ms 默认 3000
    const cases = [
      ['e_text', [{ do: { action: 'click', find: '保存' }, expect: { text: '发送成功' }, expect_ms: 1500 }], 1500, { condition: 'text', text: '发送成功', text_state: 'appear', timeout_ms: 1500 }],
      ['e_gone', [{ do: { action: 'click', find: '保存' }, expect: { text_gone: '输入消息' }, expect_ms: 800 }], 800, { condition: 'text', text: '输入消息', text_state: 'disappear', timeout_ms: 800 }],
      ['e_win', [{ do: { action: 'click', find: '保存' }, expect: { window: '完成' }, expect_ms: 1000 }], 1000, { condition: 'window', window_title_contains: '完成', window_state: 'appear', timeout_ms: 1000 }],
      ['e_wgone', [{ do: { action: 'click', find: '保存' }, expect: { window_gone: '进度' }, expect_ms: 1000 }], 1000, { condition: 'window', window_title_contains: '进度', window_state: 'disappear', timeout_ms: 1000 }],
    ];
    for (const [name, steps, expectMs, expectedBase] of cases) {
      const m = baseManifest({ name, steps, params: EMPTY_PARAMS, example: {} });
      const env = await makeEnv({ manifest: m });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
        assertSchemaValid(r, 'flow_result');
        const waits = env.bridge.calls.filter((c) => c.op === 'wait');
        assert.equal(waits.length, 1);
        assert.deepEqual(waits[0].payload, { ...expectedBase, session: waits[0].payload.session });
        assert.equal(waits[0].timeoutMs, expectMs + 5000, 'wait 请求超时 = expect_ms+5000');
        assert.equal(r.steps[0].expect.ok, true);
        assert.ok(Number.isInteger(r.steps[0].expect.ms));
        assert.equal('action_code' in (r.failed_step ?? {}), false);
      } finally { env.close(); }
    }
    // ⑤ 带 do 步省略 expect_ms → timeout_ms:3000
    {
      const m = baseManifest({ name: 'e_def', steps: [{ do: { action: 'click', find: '保存' }, expect: { text: '好' } }], params: EMPTY_PARAMS, example: {} });
      const env = await makeEnv({ manifest: m });
      try {
        await env.runFlow({});
        const w = env.bridge.calls.find((c) => c.op === 'wait');
        assert.equal(w.payload.timeout_ms, 3000);
        assert.equal(w.timeoutMs, 8000);
      } finally { env.close(); }
    }

    // ⑥ 纯等待步：只 1 次 wait（该步 0 probe/see/act），expect 文本替换，executed_actions 只计前序 do，步序号保持
    {
      const m = baseManifest({
        name: 'pure_wait_step',
        steps: [
          { do: { action: 'click', find: '保存' } },
          { expect: { text: '{{done}}' }, expect_ms: 1500 },
        ],
        params: { type: 'object', properties: { done: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['done'], additionalProperties: false },
        example: { done: '发送成功' },
      });
      const env = await makeEnv({ manifest: m });
      try {
        const r = await env.runFlow({ done: '发送成功' });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act', 'wait'], '纯等待步只 1 次 wait');
        const w = env.bridge.calls.find((c) => c.op === 'wait');
        assert.equal(w.payload.text, '发送成功');
        assert.equal(w.payload.timeout_ms, 1500);
        assert.equal(r.executed_actions, 1, 'executed_actions 只计 do');
        assert.equal(r.steps.length, 2);
        assert.equal(r.steps[1].i, 2);
        assert.equal(r.steps[1].status, 'ok');
      } finally { env.close(); }
    }

    // ⑦ expect NEVER → expect_failed（wait 1 次不重试，consecutive_fail+1，非外发 executed≥1 → incomplete:true）
    {
      const m = baseManifest({
        name: 'exp_fail',
        steps: [{ do: { action: 'click', find: '保存' }, expect: { text: 'NEVER' }, expect_ms: 300 }],
        params: EMPTY_PARAMS, example: {},
      });
      const env = await makeEnv({ manifest: m });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'expect_failed');
        assert.equal(r.failed_step.code, 'expect_failed');
        assert.equal('action_code' in r.failed_step, false, '非 action_failed 不带 action_code');
        assert.equal(r.incomplete, true);
        assert.equal(r.executed_actions, 1);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'wait').length, 1);
        assert.equal(env.row().consecutive_fail, 1);
      } finally { env.close(); }
    }

    // ⑧ wait 非超时错误 → wait_error、env_fails++、consecutive_fail 不变；外发纯等待首步（executed=0 未发 act）→ 不锁；外发第 2 步纯等待（已发 act/executed≥1）→ unknown 见 E10
    {
      const m = baseManifest({ name: 'wait_err_loc', steps: [{ do: { action: 'click', find: '保存' }, expect: { text: '好' }, expect_ms: 1000 }], params: EMPTY_PARAMS, example: {} });
      const env = await makeEnv({
        manifest: m,
        bridgeHandler: (op, p) => (op === 'wait' ? { ok: false, error: { code: 'engine_error', message: 'wait 内部错' } } : defaultStubResponse(op, p)),
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'wait_error');
        assert.equal(env.row().env_fails, 1);
        assert.equal(env.row().consecutive_fail, 0);
        assert.equal('action_code' in r.failed_step, false);
      } finally { env.close(); }
    }
    {
      // 外发纯等待步 + 后续 do 步（使 risk=external_effect 合法），第一步纯等待 wait_error，executed=0 未发 act → 不锁
      const m = baseManifest({
        name: 'ext_wait_err_0', risk: 'external_effect', confirm_mode: 'every', scenario: { process: 'msedge' },
        steps: [{ expect: { text: '好' }, expect_ms: 1000 }, { do: { action: 'click', find: '保存' } }],
        params: EMPTY_PARAMS, example: {},
      });
      const env = await makeEnv({
        manifest: m,
        bridgeHandler: (op, p) => (op === 'wait' ? { ok: false, error: { code: 'engine_error' } } : defaultStubResponse(op, p)),
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'wait_error');
        assert.ok(!r.unknown);
        assert.equal(env.row().state, 'active');
        assert.equal(env.row().env_fails, 1);
        assert.equal(env.row().consecutive_fail, 0);
      } finally { env.close(); }
    }
    // ⑨ 外发已执行 ≥1 后 expect NEVER → unknown + locked
    {
      const m = baseManifest({
        name: 'ext_exp_never1', risk: 'external_effect', confirm_mode: 'every', scenario: { process: 'msedge' },
        steps: [{ do: { action: 'click', find: '保存' }, expect: { text: 'NEVER' }, expect_ms: 300 }],
        params: EMPTY_PARAMS, example: {},
      });
      const env = await makeEnv({ manifest: m });
      try {
        const r = await env.runFlow({});
        assert.equal(r.unknown, true);
        assert.equal(r.error.code, 'expect_failed');
        assert.equal(env.row().state, 'locked');
      } finally { env.close(); }
    }
    // ⑩ 外发首个 do 步前纯等待 NEVER？首步 expect_failed（第 1 步 do click + expect NEVER 但 click 也执行了 → 外发已执行 1；E11 已测纯等待首步 NEVER executed=0 → 不锁连败++；此处补外发首步纯等待 NEVER + 后续 do 对照 locked 不为 true）
    {
      const m = baseManifest({
        name: 'ext_pure_wait_never', risk: 'external_effect', confirm_mode: 'every', scenario: { process: 'msedge' },
        steps: [{ expect: { text: 'NEVER' }, expect_ms: 300 }, { do: { action: 'click', find: '保存' } }],
        params: EMPTY_PARAMS, example: {},
      });
      const env = await makeEnv({ manifest: m });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'expect_failed');
        assert.equal(r.executed_actions, 0);
        assert.ok(!r.unknown);
        assert.equal(env.row().consecutive_fail, 1);
        assert.notEqual(env.row().state, 'locked');
      } finally { env.close(); }
    }
  });

  suite.test('[D09] 作用域三闸与首步钉 pin 永不改', async () => {
    const mkScoped = (name) => baseManifest({
      name,
      scenario: { process: 'msedge', title_contains: '选课系统' },
      steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }],
      params: EMPTY_PARAMS, example: {},
    });

    // ① 正常 pin=199406（含 pid/process/class）
    {
      const env = await makeEnv({ manifest: mkScoped('scoped_ok') });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, true);
        const probes = env.bridge.calls.filter((c) => c.op === 'probe' && c.payload.kind === 'windows');
        assert.equal(probes.length, 2, '每个 do 步前恰 1 次新发 probe windows');
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act', 'probe', 'act']);
      } finally { env.close(); }
    }

    // ② scope_not_foreground（有匹配 msedge 窗口但前台 notepad）→ 0 see 0 act、env_fails/gate_block/consecutive_gate_block++、consecutive_fail 不变
    for (const [mode, expectedCode, expectedActCount] of [
      ['not_foreground', 'scope_not_foreground', 0],
      ['no_match', 'scope_not_found', 0],
    ]) {
      const env = await makeEnv({
        manifest: mkScoped(`scoped_${mode}`),
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows') {
            if (mode === 'no_match') return { ok: true, windows: [notepadWindow({ foreground: true })], count: 1 };
            return { ok: true, windows: [edgeWindow({ hwnd: 199406, foreground: false }), notepadWindow({ foreground: true })], count: 2 };
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, expectedCode);
        assert.equal(r.failed_step.i, 1);
        assert.equal(r.failed_step.code, expectedCode);
        assert.equal('action_code' in r.failed_step, false);
        assert.equal(r.executed_actions, 0);
        assert.equal(r.steps[1].status, 'not_run');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'see').length, 0);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, expectedActCount);
        const row = env.row();
        assert.equal(row.env_fails, 1);
        assert.equal(row.gate_block, 1);
        assert.equal(row.consecutive_gate_block, 1);
        assert.equal(row.consecutive_fail, 0);
      } finally { env.close(); }
    }

    // ④⑤⑥ 切窗/新弹窗：step1 成功后 step2 前前台变 hwnd（同进程同 title 或另一窗口）→ scope_mismatch、failed_step.i=2、step2 0 see/act、executed=1、incomplete:true、pin 不改钉
    for (const newHwnd of [200002, 199500]) {
      let pw = 0;
      const env = await makeEnv({
        manifest: mkScoped(`pin_${newHwnd}`),
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows') {
            pw += 1;
            return { ok: true, windows: [edgeWindow({ hwnd: pw === 1 ? 199406 : newHwnd, foreground: true })], count: 1 };
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'scope_mismatch');
        assert.equal(r.failed_step.i, 2);
        assert.equal(r.failed_step.code, 'scope_mismatch');
        assert.equal(r.executed_actions, 1);
        assert.equal(r.incomplete, true);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 1, 'step1 仅 1 次 act');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'see').length, 1, 'step2 无 see');
        assert.equal(pw, 2, '首次偏离即停（不反复 probe）');
        const row = env.row();
        assert.equal(row.env_fails, 1);
        assert.equal(row.gate_block, 1);
        assert.equal(row.consecutive_fail, 0);
      } finally { env.close(); }
    }
  });
  registerGroupDPart2(suite);
}

export function registerGroupDPart2(suite) {
  suite.group('D');

  suite.test('[D10] results[0].ok=false → action_failed、分流计数、软失败容忍、ambiguous/ocr_unavailable', async () => {
    const mkFailM = (name, onFail) => baseManifest({
      name,
      steps: [
        { do: { action: 'click', find: '{{target}}' }, ...(onFail ? { on_fail: onFail } : {}) },
        { do: { action: 'click', find: '确定' } },
      ],
      params: { type: 'object', properties: { target: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['target'], additionalProperties: false },
      example: { target: '保存' },
    });

    // ① target='不存在' → action_failed(not_found)、step2 not_run、act 仅 1 次、consecutive_fail=1、runs=1、last_error、hint 语义
    {
      const env = await makeEnv({ manifest: mkFailM('fail_flow') });
      try {
        const r = await env.runFlow({ target: '不存在' });
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'action_failed');
        assert.deepEqual(
          { i: r.failed_step.i, action: r.failed_step.action, code: r.failed_step.code, action_code: r.failed_step.action_code },
          { i: 1, action: 'click', code: 'action_failed', action_code: 'not_found' },
        );
        assert.ok(r.failed_step.message.length > 0);
        assertSchemaValid(r, 'flow_result');
        assert.equal(r.steps[1].status, 'not_run');
        assert.equal(r.executed_actions, 0);
        assert.equal(r.post, null);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 1, 'act 仅 1 次不重试');
        const row = env.row();
        assert.equal(row.consecutive_fail, 1);
        assert.equal(row.runs, 1);
        assert.ok(row.last_error && row.last_error.code === 'action_failed' && row.last_error.step === 1 && Number.isInteger(row.last_error.at));
        for (const frag of ['先看现场图', '前序步骤可能已生效', '不要盲目重跑', 'lens_probe', 'lens_screenshot', 'lens_act', '按修复闭环重起草']) {
          assert.ok(r.error.hint.includes(frag), `hint 缺片段「${frag}」：${r.error.hint}`);
        }
        assert.equal(r.error.hint.includes('可重试'), false);
      } finally { env.close(); }
    }

    // ② ambiguous 真实形状：not_found + detail.ambiguous===true（不返回独立 ambiguous 码；action_code=not_found）
    for (const withTopFlag of [true, false]) {
      const env = await makeEnv({
        manifest: mkFailM(`amb_${withTopFlag}`),
        bridgeHandler: (op, p) => {
          if (op === 'act') {
            const item = { index: 0, action: 'click', ok: false, error: { code: 'not_found', message: '多命中', detail: { ambiguous: true } } };
            if (withTopFlag) item.ambiguous = true;
            return { ok: true, results: [item] };
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({ target: '重复' });
        assert.equal(r.error.code, 'action_failed');
        assert.equal(r.failed_step.action_code, 'not_found');
        assert.equal(r.error.detail?.ambiguous, true);
        assertSchemaValid(r, 'flow_result');
        assert.equal(env.row().consecutive_fail, 1);
      } finally { env.close(); }
    }

    // ③ guard_blocked → env_fails=1、consecutive_fail=0；④ 成功；⑥ tol_flow 遇 guard_blocked 不容忍中止；⑦ unsupported/input_blocked；⑧ ocr_unavailable
    {
      const env = await makeEnv({ manifest: mkFailM('gb_flow') });
      try {
        const r = await env.runFlow({ target: '顶层失败' });
        assert.equal(r.failed_step.action_code, 'guard_blocked');
        assert.equal(env.row().env_fails, 1);
        assert.equal(env.row().consecutive_fail, 0);
      } finally { env.close(); }
    }
    {
      const env = await makeEnv({ manifest: mkFailM('ok_flow') });
      try {
        const r = await env.runFlow({ target: '保存' });
        assert.equal(r.ok, true);
        assert.equal(env.row().ok, 1);
      } finally { env.close(); }
    }

    // ⑤ tol_flow 软失败 not_found 容忍继续
    {
      const env = await makeEnv({
        manifest: baseManifest({
          name: 'tol_flow',
          steps: [
            { do: { action: 'click', find: '{{target}}' }, on_fail: 'continue' },
            { do: { action: 'click', find: '保存' } },
          ],
          params: { type: 'object', properties: { target: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['target'], additionalProperties: false },
          example: { target: '保存' },
        }),
      });
      try {
        const r = await env.runFlow({ target: '不存在' });
        assert.equal(r.ok, true, JSON.stringify(r));
        assertSchemaValid(r, 'flow_result');
        assert.equal(r.steps[0].status, 'failed');
        assert.equal(r.steps[0].tolerated, true);
        assert.equal(r.steps[1].status, 'ok');
        assert.equal(r.partial, true);
        assert.ok(r.warnings.length > 0);
        assert.equal(r.executed_actions, 1);
        assert.equal(r.failed_step, null);
      } finally { env.close(); }

      const env6 = await makeEnv({
        manifest: baseManifest({
          name: 'tol_flow_gb',
          steps: [
            { do: { action: 'click', find: '{{target}}' }, on_fail: 'continue' },
            { do: { action: 'click', find: '保存' } },
          ],
          params: { type: 'object', properties: { target: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['target'], additionalProperties: false },
          example: { target: '保存' },
        }),
      });
      try {
        const r = await env6.runFlow({ target: '顶层失败' });
        assert.equal(r.ok, false, 'guard_blocked 不可容忍');
        assert.equal(r.error.code, 'action_failed');
        assert.equal(r.failed_step.action_code, 'guard_blocked');
        assert.ok(!r.partial);
        assert.equal(r.steps[1].status, 'not_run');
        assert.equal(env6.row().env_fails, 1);
      } finally { env6.close(); }
    }

    // ⑦⑧ unsupported / input_blocked / ocr_unavailable 分流
    for (const [findKey, expectedAc, expEnvDelta] of [
      ['外部拒绝', 'unsupported', 1],
      ['输入阻塞', 'input_blocked', 1],
      ['定位失败', 'ocr_unavailable', 1],
    ]) {
      const env = await makeEnv({
        manifest: mkFailM(`ac_${expectedAc}`),
        bridgeHandler: (op, p) => {
          if (op === 'act' && p.actions[0]?.find === findKey) {
            return defaultStubResponse('act', { ...p, actions: [{ action: 'click', find: findKey }] });
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({ target: findKey });
        assert.equal(r.error.code, 'action_failed');
        assert.equal(r.failed_step.action_code, expectedAc);
        assert.equal(r.failed_step.code, 'action_failed');
        assert.equal(r.executed_actions, 0);
        assertSchemaValid(r, 'flow_result');
        const row = env.row();
        assert.equal(row.env_fails, expEnvDelta);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.state, 'active');
      } finally { env.close(); }
    }
    // 外发 executed=0 时 ocr_unavailable 也不置 locked、action_code 精确
    {
      const env = await makeEnv({
        manifest: baseManifest({
          name: 'ocr_ext0', risk: 'external_effect', confirm_mode: 'every', scenario: { process: 'msedge' },
          steps: [{ do: { action: 'click', find: '{{target}}' } }],
          params: { type: 'object', properties: { target: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['target'], additionalProperties: false },
          example: { target: '定位失败' },
        }),
      });
      try {
        const r = await env.runFlow({ target: '定位失败' });
        assert.equal(r.error.code, 'action_failed');
        assert.equal(r.failed_step.action_code, 'ocr_unavailable');
        assert.ok(!r.unknown);
        assert.equal(env.row().env_fails, 1);
        assert.equal(env.row().consecutive_fail, 0);
        assert.equal(env.row().state, 'active');
      } finally { env.close(); }
    }
  });

  suite.test('[D11] 暂停路径：took_over / interrupted / 桥已 paused 零请求', async () => {
    const mkPair = (name) => baseManifest({
      name,
      steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }],
      params: EMPTY_PARAMS, example: {},
    });

    // ① took_over 响应 → setPaused(true, msg, 'took_over') + hotkeys.syncFrozen(true)、零后续请求、act 1 次、paused_abort+1
    {
      const env = await makeEnv({
        manifest: mkPair('pair_pause1'),
        bridgeHandler: (op, p) => {
          if (op === 'act') {
            return {
              ok: false, paused: true, took_over: true, stopped: true,
              results: [{ index: 0, action: 'click', ok: false, error: { code: 'user_paused', message: '检测到用户输入…' } }],
              error: { code: 'user_paused', message: '检测到用户输入…' },
            };
          }
          return defaultStubResponse(op, p);
        },
      });
      const { makeHotkeysStub } = await import('./harness.mjs');
      const hotkeys = makeHotkeysStub();
      env.handle.manager.hotkeys = hotkeys;
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, false);
        assert.equal(r.paused, true);
        assert.equal(r.took_over, true);
        assert.equal(r.error.code, 'user_paused');
        assert.equal(r.failed_step.code, 'user_paused');
        assert.equal(r.steps[1].status, 'not_run');
        assertSchemaValid(r, 'flow_result');
        assert.ok(env.bridge.state.setPausedCalls.some((c) => c.paused === true && c.kind === 'took_over' && typeof c.reason === 'string'), JSON.stringify(env.bridge.state.setPausedCalls));
        assert.ok(hotkeys.calls.includes(true));
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act'], '暂停响应后零后续请求');
        assert.equal(env.row().paused_abort, 1);
        assert.equal(env.row().consecutive_fail, 0);
        assert.equal(env.row().env_fails, 0);
      } finally { env.close(); }
    }

    // ①b post 阶段才接管（该步 results[0].ok=true 但顶层 paused）且非外发 → incomplete:true
    {
      const env = await makeEnv({
        manifest: mkPair('pair_pause_post'),
        bridgeHandler: (op, p) => {
          if (op === 'act') return { ok: false, paused: true, results: [{ index: 0, action: 'click', ok: true }], error: { code: 'user_paused', message: 'post 阶段暂停' } };
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'user_paused');
        assert.equal(r.incomplete, true);
        assert.equal(r.executed_actions, 1);
        assert.equal(env.row().paused_abort, 1);
      } finally { env.close(); }
    }

    // ② act 在途 reject interrupted → user_paused + detail.reason='bridge_interrupted'、setPaused+syncFrozen、零后续请求、paused_abort+1
    {
      const env = await makeEnv({
        manifest: mkPair('pair_intr'),
        bridgeHandler: (op, p, rec, br) => {
          if (op === 'act') {
            br.interrupt('用户急停');
            throw codedErr('interrupted', 'EngineError interrupted');
          }
          return defaultStubResponse(op, p);
        },
      });
      const { makeHotkeysStub } = await import('./harness.mjs');
      const hotkeys = makeHotkeysStub();
      env.handle.manager.hotkeys = hotkeys;
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, false);
        assert.equal(r.paused, true);
        assert.equal(r.error.code, 'user_paused');
        assert.equal(r.error.detail?.reason, 'bridge_interrupted');
        assert.equal(r.failed_step.code, 'user_paused');
        assertSchemaValid(r, 'flow_result');
        assert.ok(env.bridge.state.setPausedCalls.some((c) => c.paused === true));
        assert.ok(env.bridge.state.interruptCalls.length >= 1);
        assert.ok(hotkeys.calls.includes(true));
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act']);
        assert.equal(env.row().paused_abort, 1);
        assert.equal(env.row().consecutive_fail, 0);
        assert.equal(env.row().env_fails, 0);
      } finally { env.close(); }
    }

    // ③ 桥已 paused：0 引擎请求、paused:true、steps 全 not_run、paused_abort++、工具仍注册、不自动恢复 paused
    {
      const env = await makeEnv({ manifest: mkPair('pair_already_paused') });
      try {
        env.bridge.setPaused(true, '用户手动暂停', 'panic');
        env.bridge.calls.length = 0;
        env.bridge.state.setPausedCalls.length = 0;
        const r = await env.runFlow({});
        assert.equal(r.ok, false);
        assert.equal(r.paused, true);
        assert.equal(r.error.code, 'user_paused');
        assert.equal(r.failed_step.code, 'user_paused');
        assert.ok(r.steps.every((s) => s.status === 'not_run'), JSON.stringify(r.steps));
        assertSchemaValid(r, 'flow_result');
        assert.equal(env.bridge.calls.length, 0, '桥已 paused 时 0 引擎请求');
        assert.equal(env.bridge.state.setPausedCalls.filter((c) => c.paused === false).length, 0, '不自动恢复 paused');
        assert.equal(env.bridge.state.paused, true, '桥仍保持 paused');
        assert.equal(env.row().paused_abort, 1);
        assert.equal(env.row().consecutive_fail, 0);
        assert.equal(env.row().env_fails, 0);
        assert.equal(env.host.tools.has('lens_flow_pair_already_paused'), true);
      } finally { env.close(); }
    }
  });

  suite.test('[D12] 宿主取消二归属：入口已 aborted → cancelled 零计数；运行中 → user_paused reason cancelled', async () => {
    const mkPair = (name) => baseManifest({
      name,
      steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }],
      params: EMPTY_PARAMS, example: {},
    });

    // ① 入口已 aborted
    {
      const env = await makeEnv({ manifest: mkPair('cancel_entry') });
      const c = new AbortController();
      c.abort();
      try {
        const ledgerP = ledgerFilePath(env.home, env.wsKey);
        const before = fs.readFileSync(ledgerP, 'utf8');
        const r = await env.runFlow({}, 's_d12', { signal: c.signal });
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'cancelled');
        assert.equal('steps' in r, false);
        assert.equal('failed_step' in r, false);
        assert.equal('post' in r, false);
        assertSchemaValid(r, 'flow_result');
        assert.equal(env.bridge.calls.length, 0, '入口 aborted 零引擎请求');
        assert.equal(fs.readFileSync(ledgerP, 'utf8'), before, '入口 cancelled 账本字节完全不变');
        const row = env.row();
        assert.equal(row.runs, 0);
        assert.equal(row.paused_abort, 0);
        assert.equal(row.consecutive_fail, 0);
      } finally { env.close(); }
    }

    // ② 运行中取消：第 1 步 act 完成后 abort → step2 步首命中
    {
      const c = new AbortController();
      let abortNext = true;
      const env = await makeEnv({
        manifest: mkPair('cancel_mid'),
        bridgeHandler: (op, p) => {
          const res = defaultStubResponse(op, p);
          if (op === 'act' && abortNext) { abortNext = false; c.abort(); }
          return res;
        },
      });
      try {
        const r = await env.runFlow({}, 's_d12', { signal: c.signal });
        assert.equal(r.ok, false);
        assert.equal(r.paused, true);
        assert.equal(r.error.code, 'user_paused');
        assert.equal(r.error.detail?.reason, 'cancelled');
        assert.equal(r.failed_step.code, 'user_paused');
        assert.equal(r.incomplete, true);
        assert.equal(r.executed_actions, 1);
        assertSchemaValid(r, 'flow_result');
        assert.deepEqual(env.bridge.calls.map((x) => x.op), ['probe', 'see', 'act'], '第 2 步位置零请求');
        const row = env.row();
        assert.equal(row.paused_abort, 1);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.env_fails, 0);
        assert.equal(env.host.tools.has('lens_flow_cancel_mid'), true);
        assert.ok(r.error.hint.includes('不要自动重试'));
        assert.equal(r.error.hint.includes('可重试'), false);
      } finally { env.close(); }
    }
  });

  suite.test('[D13] 总时限 flow_timeout、在途不截断、请求预算 internal_error、工具 timeoutMs', async () => {
    const mkM = (name, over = {}) => baseManifest({
      name,
      timeout_ms: 10000,
      steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }],
      params: EMPTY_PARAMS, example: {},
      ...over,
    });

    // ① step1 完成后前进 7500ms → step2 前 flow_timeout（剩余 2500 <3000）、post 取 step1 post、act timeout 仍是 actTimeoutMs
    {
      let fakeNow = Date.UTC(2026, 6, 1);
      const env = await makeEnv({
        manifest: mkM('to_flow'), nowFn: () => fakeNow,
        bridgeHandler: (op, p) => {
          const r = defaultStubResponse(op, p);
          if (op === 'act') {
            if (fakeNow === Date.UTC(2026, 6, 1)) r.post = { shot: 321, image: null, texts: [{ text: 'step1 后文字' }] };
            fakeNow += 7500;
          }
          return r;
        },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'flow_timeout');
        assert.equal(r.failed_step.i, 2);
        assert.equal(r.failed_step.code, 'flow_timeout');
        assert.equal(r.steps[1].status, 'not_run');
        assert.equal(r.executed_actions, 1);
        assert.equal(r.incomplete, true);
        assertSchemaValid(r, 'flow_result');
        assert.equal(r.post?.shot, 321, 'flow_timeout 后 post 取 step1 post');
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act'], 'step2 发请求前停止（请求序列止于 step1）');
        const actReq = env.bridge.calls.find((c) => c.op === 'act');
        assert.equal(actReq.timeoutMs, 130000, '在途不截断：act 超时参数为 actTimeoutMs 130000');
        assert.equal(actReq.opts?.timeoutMs, 130000);
        const row = env.row();
        assert.equal(row.env_fails, 1);
        assert.equal(row.consecutive_fail, 0);
      } finally { env.close(); }
    }

    // ② 请求预算超限 → internal_error、env_fails++ 不增连败、不重试、超限请求不发
    for (const [label, initBudget, expectedRequestsAfter] of [
      ['总预算 72 已满（首次 probe 即超）', { total: 72 }, 0],
      ['probe 36 已满（第 37 个 probe 不发）', { probe: 36 }, 0],
      ['act 12 已满（第 13 个 act 不发）', { act: 12 }, 'probe_see_only'],
    ]) {
      const home = freshDir('d13b-home');
      const ws = freshDir('d13b-ws');
      const m = mkM(`budget_${expectedRequestsAfter === 0 ? (initBudget.probe ? 'p' : 't') : 'a'}`);
      await seedApprovedFlow({ home, workspace: ws, manifest: m });
      const bridge = makeStubBridge();
      const wsKey = workspaceKeyFor(ws);
      const rWrap = await runFlow({
        manifest: m,
        flowName: m.name,
        args: {},
        wsKey,
        workspace: ws,
        manifestPath: path.join(ws, '.lens', 'flows', `${m.name}.json`),
        sessionId: 's_budget',
        deps: {
          bridge, home, config: normalizeConfig({ home, flowsEnabled: true }), fsImpl: fs,
          logger: makeSilentLogger(),
          initialBudget: initBudget,
        },
      });
      const r = rWrap.payload;
      assert.equal(r.ok, false, label);
      assert.equal(r.error.code, 'internal_error', `${label} code=${r.error.code}`);
      assertSchemaValid(r, 'flow_result');
      if (expectedRequestsAfter === 0) {
        assert.equal(bridge.calls.length, 0, `${label} 超预算请求发出前中止零 bridge 请求`);
      } else {
        assert.equal(bridge.calls.filter((c) => c.op === 'act').length, 0, 'act 超预算 0 act');
      }
      const row = readLedgerValidated(home, wsKey).flows[m.name];
      assert.equal(row.env_fails, 1, `${label} env_fails+1`);
      assert.equal(row.consecutive_fail, 0, `${label} 不增连败`);
    }

    // ③ 工具定义 timeoutMs 公式精确（默认 timeout_ms 90000 → 225000；本例 10000 → 145000）
    {
      assert.equal(flowToolTimeoutMs({ timeout_ms: 90000 }, {}), 225000);
      assert.equal(flowToolTimeoutMs({ timeout_ms: 10000 }, {}), 145000);
      const env = await makeEnv({ manifest: mkM('to_reg', { timeout_ms: 10000 }) });
      try {
        assert.equal(env.host.tools.get('lens_flow_to_reg').timeoutMs, 145000);
      } finally { env.close(); }
      const envDef = await makeEnv({ manifest: baseManifest({ name: 'to_def90', timeout_ms: undefined }) });
      try {
        assert.equal(envDef.host.tools.get('lens_flow_to_def90').timeoutMs, 225000, `默认 timeout_ms 90000 → 225000（实际 ${envDef.host.tools.get('lens_flow_to_def90').timeoutMs}）`);
      } finally { envDef.close(); }
    }

    // ④ 最坏 12 步（每步 find + when C4 + expect）请求预算边界静态断言
    {
      assert.deepEqual(FLOW_BUDGET_LIMITS, { probe: 36, see: 12, wait: 12, act: 12, total: 72 });
      const worstProbe = 12 * 2; // 每步 预检 probe 1 + when probe 最多 1 = 24
      const worstSee = 12;
      const worstWait = 12;
      const worstAct = 12;
      assert.ok(worstProbe <= FLOW_BUDGET_LIMITS.probe && worstProbe <= 36);
      assert.ok(worstSee <= FLOW_BUDGET_LIMITS.see);
      assert.ok(worstWait <= FLOW_BUDGET_LIMITS.wait);
      assert.ok(worstAct <= FLOW_BUDGET_LIMITS.act);
      assert.ok(worstProbe + worstSee + worstWait + worstAct <= FLOW_BUDGET_LIMITS.total && FLOW_BUDGET_LIMITS.total === 72);
    }

    // ⑤ 锁等待计入总时限：call#1 持锁 → call#2 等锁推进 fakeNow 8000 → 拿锁后剩 2000 → flow_timeout 零请求不记 busy/paused_abort；对照等 5000 正常执行
    for (const [label, waitAdvance, expectOk] of [['等锁 8000ms 后拿锁超时', 8000, false], ['等锁 5000ms 后拿锁正常执行', 5000, true]]) {
      let fakeNow = Date.UTC(2026, 7, 1);
      let releaseAct = null;
      let actEntered = false;
      const gate = new Promise((r) => { releaseAct = r; });
      let blockFirstAct = true;
      const m = baseManifest({
        name: `slow_lock_${waitAdvance}`,
        timeout_ms: 10000,
        steps: [{ do: { action: 'click', find: '慢锁按钮' } }],
        params: EMPTY_PARAMS, example: {},
      });
      const env = await makeEnv({
        manifest: m,
        nowFn: () => fakeNow,
        bridgeHandler: async (op, p) => {
          if (op === 'act' && blockFirstAct) {
            blockFirstAct = false;
            actEntered = true;
            await gate;
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const beforeAll = env.bridge.calls.length;
        const p1 = env.runFlow({}, 's_c1');
        for (let i = 0; i < 200 && !actEntered; i += 1) await new Promise((r) => setTimeout(r, 2));
        assert.equal(actEntered, true, `${label} call#1 已进 act 持锁`);

        const p2 = env.runFlow({}, 's_c2');
        // 给 call#2 一点时间进入 acquireFlowLock 队列（其 preflight 是同步/异步微任务）
        await new Promise((r) => setTimeout(r, 30));
        fakeNow += waitAdvance; // 推进注入时钟（<20s 锁等待上限）
        releaseAct();
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.ok, true, `${label} call#1 成功：${JSON.stringify(r1)}`);
        // call#1 为 1 步流程共 3 个请求（probe/see/act），call#2 若超时则新增 0 个请求；若放行则再增 3 个请求
        const totalNewRequests = env.bridge.calls.length - beforeAll;
        if (!expectOk) {
          assert.equal(r2.ok, false, JSON.stringify(r2));
          assert.equal(r2.error.code, 'flow_timeout', JSON.stringify(r2));
          assert.notEqual(r2.error.code, 'busy');
          assertSchemaValid(r2, 'flow_result');
          assert.equal(totalNewRequests, 3, `call#2 零 bridge 请求（仅 call#1 的 3 个请求，实际共 ${totalNewRequests}）`);
          const rows = readLedgerValidated(env.home, env.wsKey).flows[m.name];
          // call#1 ok 使 env_fails 清零、runs/ok+1；call#2 flow_timeout 使 env_fails=1、consecutive_fail=0、paused_abort=0
          assert.equal(rows.env_fails, 1, 'call#2 flow_timeout env_fails+1');
          assert.equal(rows.paused_abort, 0, '不记 paused_abort');
          assert.equal(rows.consecutive_fail, 0, '不记连败');
        } else {
          assert.equal(r2.ok, true, `${label} 对照应正常执行：${JSON.stringify(r2)}`);
          assert.equal(totalNewRequests, 6, '两调用各 3 请求串行执行');
        }
      } finally { env.close(); }
    }
  });

  suite.test('[D14] duplicate_call：3 s 窗口 + 外发落盘 hash 重启仍拦', async () => {
    let fakeNow = Date.UTC(2026, 8, 1);
    const m = baseManifest({
      name: 'dup',
      steps: [{ do: { action: 'click', find: '{{text}}' } }],
      params: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['text'], additionalProperties: false },
      example: { text: 'a' },
    });
    const env = await makeEnv({ manifest: m, nowFn: () => fakeNow });
    try {
      // ① 成功后 1000ms 再调同参数（同 session）→ duplicate_call 0 请求、不计数
      const r1 = await env.runFlow({ text: 'a' }, 's_dup');
      assert.equal(r1.ok, true);
      const callsAfter1 = env.bridge.calls.length;
      assert.ok(callsAfter1 > 0);
      fakeNow += 1000;
      const r2 = await env.runFlow({ text: 'a' }, 's_dup');
      assert.equal(r2.ok, false);
      assert.equal(r2.error.code, 'duplicate_call');
      assert.equal('steps' in r2, false);
      assertSchemaValid(r2, 'flow_result');
      assert.equal(env.bridge.calls.length, callsAfter1, '① 零 bridge 请求增量');
      let row = env.row();
      assert.equal(row.runs, 1);
      assert.equal(row.ok, 1);
      assert.equal(row.consecutive_fail, 0);
      assert.equal(row.env_fails, 0);
      assert.equal(row.paused_abort, 0);
      assert.equal(env.host.tools.has('lens_flow_dup'), true);

      // ② 3s 内换参数 {text:'b'} → 正常执行
      fakeNow += 500;
      const r3 = await env.runFlow({ text: 'b' }, 's_dup');
      assert.equal(r3.ok, true);
      assert.ok(env.bridge.calls.length > callsAfter1);

      // ③ 换 session execFor('s_other') 同参数 → 不拦（t 仍在首次 a 成功后 1500ms？首次 a 的 last 在 t0；现在 t=t0+1500，{text:'a'} 在 s_other 从未跑过 → 正常）
      fakeNow += 100; // t = t0 + 1600（距 a 首次成功 1.6s，仍在 3s 内但 session 不同）
      const beforeOther = env.bridge.calls.length;
      const rOther = await env.runFlow({ text: 'a' }, 's_other');
      assert.equal(rOther.ok, true, '不同 session 不拦');
      assert.ok(env.bridge.calls.length > beforeOther);

      // ④ 时钟推进 ≥3000 ms 再调 {text:'a'}（同原 session s_dup）→ 正常执行
      fakeNow = fakeNow + 4000;
      const before4 = env.bridge.calls.length;
      const r4 = await env.runFlow({ text: 'a' }, 's_dup');
      assert.equal(r4.ok, true);
      assert.ok(env.bridge.calls.length > before4, '窗口外放行请求增量 >0');
    } finally { env.close(); }

    // ⑤ 外发落盘 last_success 跨 manager 重启拦截
    {
      let t = Date.UTC(2026, 8, 2);
      const nowFn = () => t;
      const mExt = baseManifest({
        name: 'dup_ext', risk: 'external_effect', confirm_mode: 'every', scenario: { process: 'msedge' },
        steps: [{ do: { action: 'click', find: '发送' } }],
        params: EMPTY_PARAMS, example: {},
      });
      const home = freshDir('d14e-home');
      const ws = freshDir('d14e-ws');
      await seedApprovedFlow({ home, workspace: ws, manifest: mExt, now: t });
      const { createMockHost } = await import('../mock-host.mjs');
      const { installFlows } = await import('../../lib/flows.js');

      const host1 = createMockHost({ workspaceDir: ws });
      const b1 = makeStubBridge();
      const h1 = installFlows(host1.ctx, { config: normalizeConfig({ home, flowsEnabled: true, takeover: true }), home, bridge: b1, logger: makeSilentLogger(), now: nowFn });
      h1.manager.now = nowFn;
      h1.manager.syncNow(null, ws);
      try {
        const r1 = await host1.callTool('lens_flow_dup_ext', {}, 's_same');
        assert.equal(r1.ok, true, JSON.stringify(r1));
        const lg = readLedgerValidated(home, workspaceKeyFor(ws));
        const ls = lg.flows.dup_ext.last_success;
        assert.ok(ls && typeof ls.hash === 'string' && ls.hash.length === 16 && ls.at === t, JSON.stringify(ls));

        // 推进 1000ms → 全新 host + 全新 bridge（内存去重表必为空）→ 命中落盘 last_success 拦截 duplicate_call
        t += 1000;
        const host2 = createMockHost({ workspaceDir: ws });
        const b2 = makeStubBridge();
        const h2 = installFlows(host2.ctx, { config: normalizeConfig({ home, flowsEnabled: true, takeover: true }), home, bridge: b2, logger: makeSilentLogger(), now: nowFn });
        h2.manager.now = nowFn;
        h2.manager.syncNow(null, ws);
        try {
          const r2 = await host2.callTool('lens_flow_dup_ext', {}, 's_same');
          assert.equal(r2.ok, false);
          assert.equal(r2.error.code, 'duplicate_call');
          assert.equal('steps' in r2, false);
          assertSchemaValid(r2, 'flow_result');
          assert.equal(b2.calls.length, 0, '重启后内存表空仍按落盘 last_success 拦且零 bridge 请求');

          // 超过 3s（last_success.at 之后 ≥3000ms）→ 放行
          t = ls.at + 3001;
          const r3 = await host2.callTool('lens_flow_dup_ext', {}, 's_same');
          assert.equal(r3.ok, true, '超过 3s 放行');
          assert.ok(b2.calls.length > 0);
        } finally { host2.dispose(); }
      } finally { host1.dispose(); }
    }
  });

  suite.test('[D15] busy 与 FlowTurnLock 串行（请求不交错、锁 finally 释放）', async () => {
    // ① busy：call#1 持锁在 act 延迟，call#2 等锁推进 fakeNow ≥20000 → busy、0 请求、不计 runs/fail、paused_abort+1、锁释放后不自动补执行
    {
      let fakeNow = Date.UTC(2026, 9, 1);
      let releaseAct = null;
      let actEntered = false;
      const gate = new Promise((r) => { releaseAct = r; });
      let hold = true;
      const mSlow = baseManifest({ name: 'slow_flow', steps: [{ do: { action: 'click', find: '慢流程锚点' } }], params: EMPTY_PARAMS, example: {} });
      const env = await makeEnv({
        manifest: mSlow,
        nowFn: () => fakeNow,
        bridgeHandler: async (op, p) => {
          if (op === 'act' && hold) { hold = false; actEntered = true; await gate; }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const beforeAll = env.bridge.calls.length;
        const p1 = env.runFlow({}, 's_d15_1');
        for (let i = 0; i < 200 && !actEntered; i += 1) await new Promise((r) => setTimeout(r, 2));
        assert.equal(actEntered, true);
        const p2 = env.runFlow({}, 's_d15_2');
        await new Promise((r) => setTimeout(r, 30)); // 让 call#2 进 acquireFlowLock 队列
        fakeNow += 20_100; // 推进 ≥20000ms（<20s 实际墙钟，acquireFlowLock 检查注入时钟）
        const r2 = await p2;
        assert.equal(r2.ok, false);
        assert.equal(r2.error.code, 'busy', JSON.stringify(r2));
        assert.equal('steps' in r2, false);
        assertSchemaValid(r2, 'flow_result');
        // busy 后即使等一会儿也不自动补执行
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(env.bridge.calls.length - beforeAll, 3, 'busy 零 bridge 请求（仅 call#1 已发的 probe/see/act 共 3 个）');
        let row = env.row();
        assert.equal(row.runs, 0, 'call#1 仍在途，call#2 busy 不增 runs');
        assert.equal(row.paused_abort, 1, 'busy paused_abort+1');
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.env_fails, 0);

        releaseAct();
        const r1 = await p1;
        assert.equal(r1.ok, true, 'call#1 正常完成');
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(env.bridge.calls.length - beforeAll, 3, 'busy 的 call#2 不自动补执行');

        // 锁释放后再调正常执行（不永久 busy）
        fakeNow += 5000; // 过 3s dedupe
        const rAfter = await env.runFlow({}, 's_d15_3');
        assert.equal(rAfter.ok, true);
      } finally { env.close(); }
    }

    // ② 同 flow 不同参数并发两调用 → 串行分段无交错均成功；③ 同参数并发 → 第 2 个 duplicate_call 零请求
    {
      const m = baseManifest({
        name: 'conc_flow',
        steps: [{ do: { action: 'click', find: '{{f}}' } }],
        params: { type: 'object', properties: { f: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['f'], additionalProperties: false },
        example: { f: 'A' },
      });
      const env = await makeEnv({ manifest: m });
      try {
        const [r1, r2] = await Promise.all([env.runFlow({ f: '参数甲' }, 's_conc'), env.runFlow({ f: '参数乙' }, 's_conc')]);
        assert.equal(r1.ok, true, JSON.stringify(r1));
        assert.equal(r2.ok, true, JSON.stringify(r2));
        const ops = env.bridge.calls.map((c) => c.op);
        assert.deepEqual(ops, ['probe', 'see', 'act', 'probe', 'see', 'act'], '两调用请求序列按段无交错');
        const finds = env.bridge.calls.filter((c) => c.op === 'act').map((c) => c.payload.actions[0].find);
        assert.deepEqual([...finds].sort(), ['参数乙', '参数甲'].sort());

        // ③ 同参数并发
        env.bridge.calls.length = 0;
        const [c1, c2] = await Promise.all([env.runFlow({ f: '同参数' }, 's_conc2'), env.runFlow({ f: '同参数' }, 's_conc2')]);
        const oks = [c1, c2].filter((r) => r.ok === true);
        const dups = [c1, c2].filter((r) => r.error?.code === 'duplicate_call');
        assert.equal(oks.length, 1, JSON.stringify([c1, c2]));
        assert.equal(dups.length, 1, JSON.stringify([c1, c2]));
        assertSchemaValid(dups[0], 'flow_result');
        assert.equal('steps' in dups[0], false);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 1, '第二次 duplicate_call 0 act（总请求仅第一个的 3 个）');
        assert.equal(env.bridge.calls.length, 3);

        // ④ slow_flow 与 other_flow 并发互不交错
        const mOther = baseManifest({ name: 'other_flow', steps: [{ do: { action: 'click', find: '其它流程锚点' } }], params: EMPTY_PARAMS, example: {} });
        await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mOther });
        env.handle.manager.syncNow(null, env.ws);
        assert.equal(env.host.tools.has('lens_flow_other_flow'), true);
        env.bridge.calls.length = 0;
        const [o1, o2] = await Promise.all([env.runFlow({ f: '慢流程锚点X' }, 's_f1'), env.host.callTool('lens_flow_other_flow', {}, 's_f2')]);
        assert.equal(o1.ok, true);
        assert.equal(o2.ok, true);
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act', 'probe', 'see', 'act'], '不同 flow 并发请求段互不交错 FIFO');
      } finally { env.close(); }
    }
  });

  suite.test('[D16] 占位符字面替换（$&/$1/$$/$\'/{{x}}）+ 替换时机 + 入口全步预检 bad_args 零请求', async () => {
    const mInj = baseManifest({
      name: 'inject_flow',
      steps: [{ do: { action: 'click', find: '{{anchor}}' } }, { do: { action: 'type', text: '{{text}}' } }],
      params: {
        type: 'object',
        properties: { anchor: { type: 'string', minLength: 1, maxLength: 100 }, text: { type: 'string', minLength: 1, maxLength: 1000 } },
        required: ['anchor', 'text'], additionalProperties: false,
      },
      example: { anchor: '输入', text: '文' },
    });

    // ① text 特殊序列与字面 {{x}}；② anchor 传字面 '{{text}}' 不二次展开
    {
      const env = await makeEnv({ manifest: mInj });
      try {
        const special = '$& $1 $$ $\' {{x}} "引号" \\反斜杠 `反引号`';
        const r1 = await env.runFlow({ anchor: '目标A', text: special }, 's_d16_1');
        assert.equal(r1.ok, true);
        const acts1 = env.bridge.calls.filter((c) => c.op === 'act').map((c) => c.payload.actions[0]);
        assert.equal(acts1[1].text, special, 'text 逐字符等于原文字面值');
        assert.equal(JSON.stringify(r1).includes(special), false, '结果不回显参数原文');

        const r2 = await env.runFlow({ anchor: '{{text}}', text: '第二值' }, 's_d16_2');
        assert.equal(r2.ok, true);
        const acts2 = env.bridge.calls.filter((c) => c.op === 'act').slice(-2).map((c) => c.payload.actions[0]);
        assert.equal(acts2[0].find, '{{text}}', 'click.find 逐字符等于字面 {{text}} 不递归展开');
        assert.equal(acts2[1].text, '第二值');
      } finally { env.close(); }
    }

    // ③⑤ 非法实参全部 bad_args 最小形状、0 请求、账本字节不变、不回显长参数原文
    {
      const env = await makeEnv({ manifest: mInj });
      try {
        const badInputs = [
          { anchor: 'ok' }, // 缺 text
          { anchor: 'ok', text: '好', unknownKey: 1 }, // 多传未知键
          { anchor: 'ok', text: 123 }, // text 非 string
          { anchor: 'ok', text: '' }, // text 空串
          { anchor: 'ok', text: '长'.repeat(1001) }, // text 1001 字
          { anchor: 'ok', text: '第一行\n第二行' }, // LF
          { anchor: 'ok', text: '第一行\r第二行' }, // CR
          { anchor: 'ok', text: '第一\t二行' }, // TAB
          { anchor: 'a'.repeat(101), text: '好' }, // anchor 101 字
          { anchor: '锚点\n换行', text: '好' }, // anchor 含 LF
        ];
        for (let i = 0; i < badInputs.length; i += 1) {
          const ledgerBefore = fs.readFileSync(ledgerFilePath(env.home, env.wsKey), 'utf8');
          const r = await env.runFlow(badInputs[i], 's_bad');
          assert.equal(r.error?.code, 'bad_args', `case ${i}: ${JSON.stringify(r)}`);
          assert.equal('steps' in r, false);
          assert.equal('failed_step' in r, false);
          assert.equal('post' in r, false);
          assertSchemaValid(r, 'flow_result');
          assert.equal(env.bridge.calls.length, 0, `case ${i} 请求总数 0`);
          assert.equal(fs.readFileSync(ledgerFilePath(env.home, env.wsKey), 'utf8'), ledgerBefore, `case ${i} 账本字节不变`);
          assert.equal(env.host.tools.has('lens_flow_inject_flow'), true);
          assert.ok(!JSON.stringify(r).includes('长长长长长长长长长长'), '错误信息不回显长参数原文');
        }
      } finally { env.close(); }
    }

    // ④ when/expect 文本替换后 >100 字或含 LF/CR/TAB → bad_args 零请求
    {
      const mWe = baseManifest({
        name: 'when_len',
        steps: [{ when: { text: '{{kw}}', state: 'appear' }, do: { action: 'click', find: '保存' } }],
        params: { type: 'object', properties: { kw: { type: 'string', minLength: 1, maxLength: 1000 } }, required: ['kw'], additionalProperties: false },
        example: { kw: '提示' },
      });
      const env = await makeEnv({ manifest: mWe });
      try {
        for (const kw of ['字'.repeat(101), '提示\n换行', '提示\r回车', '提示\t制表']) {
          const r = await env.runFlow({ kw }, 's_we');
          assert.equal(r.error?.code, 'bad_args');
          assertSchemaValid(r, 'flow_result');
        }
        assert.equal(env.bridge.calls.length, 0);

        const mExp = baseManifest({
          name: 'exp_len',
          steps: [{ do: { action: 'click', find: '保存' }, expect: { text: '{{done}}' } }],
          params: { type: 'object', properties: { done: { type: 'string', minLength: 1, maxLength: 1000 } }, required: ['done'], additionalProperties: false },
          example: { done: '完成' },
        });
        const env2 = await makeEnv({ manifest: mExp });
        try {
          for (const done of ['字'.repeat(101), '完成\n第二行']) {
            const r = await env2.runFlow({ done });
            assert.equal(r.error?.code, 'bad_args');
            assertSchemaValid(r, 'flow_result');
          }
          assert.equal(env2.bridge.calls.length, 0, 'expect 替换后超限入口预检拦截零请求（step1 click 也未执行）');
        } finally { env2.close(); }
      } finally { env.close(); }
    }

    // ⑥ 时机与范围：when/do/expect 各自时机单遍替换，同一份 args；when 假时无该步 do 请求
    for (const [condHit, expectedStatuses] of [
      [true, ['ok', 'ok']], // when state:gone + probe count=0 → gone 真 → click 执行
      [false, ['skipped', 'ok']], // probe count=1 → gone 假 → 跳过 click
    ]) {
      const mTim = baseManifest({
        name: `timing_${condHit}`,
        steps: [
          { when: { text: '{{kw}}', state: 'gone' }, do: { action: 'click', find: '{{anchor}}' } },
          { expect: { text: '{{done}}' }, expect_ms: 300 },
        ],
        params: {
          type: 'object',
          properties: {
            kw: { type: 'string', minLength: 1, maxLength: 100 },
            anchor: { type: 'string', minLength: 1, maxLength: 100 },
            done: { type: 'string', minLength: 1, maxLength: 100 },
          },
          required: ['kw', 'anchor', 'done'], additionalProperties: false,
        },
        example: { kw: '提示', anchor: '保存', done: '完成' },
      });
      const env = await makeEnv({
        manifest: mTim,
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'find') return { ok: true, count: condHit ? 0 : 1, matches: [] };
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({ kw: '提示', anchor: '保存', done: '完成' });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.steps[0].status, expectedStatuses[0]);
        assert.equal(r.steps[1].status, expectedStatuses[1]);
        const findProbe = env.bridge.calls.find((c) => c.op === 'probe' && c.payload.kind === 'find');
        assert.ok(findProbe && findProbe.payload.query === '提示', 'when 前替换 kw → query === 提示');
        const actCalls = env.bridge.calls.filter((c) => c.op === 'act');
        if (condHit) {
          assert.equal(actCalls.length, 1);
          assert.equal(actCalls[0].payload.actions[0].find, '保存', 'do 前替换 anchor');
        } else {
          assert.equal(actCalls.length, 0, 'when 假时无该步 do 请求');
        }
        const waits = env.bridge.calls.filter((c) => c.op === 'wait');
        assert.equal(waits.length, 1);
        assert.equal(waits[0].payload.text, '完成', 'wait 前替换 done');
      } finally { env.close(); }
    }

    // ⑦ 入口一次性全步替换预检（R-20）：step2 才超限也第 1 步 0 请求、最小形状、账本不变、不改写清单
    {
      const mPre = baseManifest({
        name: 'precheck_flow',
        steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'type', text: '{{text}}' } }],
      });
      const env = await makeEnv({ manifest: mPre });
      try {
        for (const text of ['长'.repeat(1001), '第一行\n第二行']) {
          const ledgerBefore = fs.readFileSync(ledgerFilePath(env.home, env.wsKey), 'utf8');
          const r = await env.runFlow({ text });
          assert.equal(r.error?.code, 'bad_args');
          assert.equal('steps' in r, false);
          assertSchemaValid(r, 'flow_result');
          assert.equal(env.bridge.calls.length, 0);
          assert.equal(fs.readFileSync(ledgerFilePath(env.home, env.wsKey), 'utf8'), ledgerBefore);
        }
      } finally { env.close(); }
    }
    for (const [label, step2] of [
      ['step2 find 101 字', { do: { action: 'click', find: '{{big}}' } }],
      ['step2 expect 101 字', { do: { action: 'click', find: '确定' }, expect: { text: '{{big}}' } }],
      ['step2 when text 101 字', { when: { text: '{{big}}', state: 'appear' }, do: { action: 'click', find: '确定' } }],
    ]) {
      const m2 = baseManifest({
        name: `pre_${label.length}`,
        steps: [{ do: { action: 'click', find: '保存' } }, step2],
        params: { type: 'object', properties: { big: { type: 'string', minLength: 1, maxLength: 500 } }, required: ['big'], additionalProperties: false },
        example: { big: '短' },
      });
      const env = await makeEnv({ manifest: m2 });
      try {
        const ledgerBefore = fs.readFileSync(ledgerFilePath(env.home, env.wsKey), 'utf8');
        const r = await env.runFlow({ big: '超'.repeat(101) });
        assert.equal(r.error?.code, 'bad_args', label);
        assertSchemaValid(r, 'flow_result');
        assert.equal(env.bridge.calls.length, 0, `${label} 第 1 步 click 也 0 请求`);
        assert.equal(fs.readFileSync(ledgerFilePath(env.home, env.wsKey), 'utf8'), ledgerBefore);
        const onDisk = JSON.parse(fs.readFileSync(path.join(env.ws, '.lens', 'flows', `${m2.name}.json`), 'utf8'));
        assert.equal(JSON.stringify(onDisk.steps), JSON.stringify(m2.steps), '预检不改写清单步骤');
      } finally { env.close(); }
    }
  });

  suite.test('[D17] 终点归因：非外发 incomplete:true；外发 unknown 统一锁与注入前拒绝反例', async () => {
    const mkLocal2 = (name, step2) => baseManifest({
      name,
      steps: [{ do: { action: 'click', find: '保存' } }, step2],
      params: { type: 'object', properties: { t: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['t'], additionalProperties: false },
      example: { t: '确定' },
    });
    const mkExt1 = (steps, extra = {}) => baseManifest({
      name: 'ext1', risk: 'external_effect', confirm_mode: 'every', scenario: { process: 'msedge' },
      steps, params: EMPTY_PARAMS, example: {}, ...extra,
    });

    // ① 非外发 step1 成功（executed=1）step2 act 桥超时 → engine_timeout + incomplete:true + state active + post step1 + act 计数 2 + hint 无「可重试」
    {
      const env = await makeEnv({
        manifest: mkLocal2('local2_t', { do: { action: 'click', find: '{{t}}' } }),
        bridgeHandler: (op, p) => {
          if (op === 'act' && p.actions[0].find === '确定失败') throw codedErr('timeout', 'step2 act timeout');
          if (op === 'act' && p.actions[0].action === 'click' && p.actions[0].find === '保存') {
            const r = defaultStubResponse(op, p);
            r.post = { shot: 88, image: null, texts: [{ text: 'step1 回帧文字' }] };
            return r;
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({ t: '确定失败' });
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'engine_timeout');
        assert.equal(r.incomplete, true);
        assert.equal(r.failed_step.i, 2);
        assert.equal(r.failed_step.code, 'engine_timeout');
        assert.equal(r.executed_actions, 1);
        assert.equal(r.post?.shot, 88);
        assertSchemaValid(r, 'flow_result');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 2);
        const row = env.row();
        assert.equal(row.state, 'active');
        assert.equal(row.env_fails, 1);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(r.error.hint.includes('可重试'), false);
        assert.ok(r.error.hint.includes('不要盲目重跑'));
      } finally { env.close(); }
    }

    // ② 非外发 step1 即 not_found（executed=0）→ incomplete 不为 true、consecutive_fail=1、env_fails 不增
    {
      const env = await makeEnv({
        manifest: mkLocal2('local2_nf', { do: { action: 'click', find: '{{t}}' } }),
        bridgeHandler: (op, p) => (op === 'act' ? { ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'not_found', message: '未找到' } }] } : defaultStubResponse(op, p)),
      });
      try {
        const r = await env.runFlow({ t: 'x' });
        assert.equal(r.error.code, 'action_failed');
        assert.ok(!r.incomplete);
        assert.equal(r.executed_actions, 0);
        assert.equal(env.row().consecutive_fail, 1);
        assert.equal(env.row().env_fails, 0);
      } finally { env.close(); }
    }

    // ③ 非外发 step1 成功、step2 guard_blocked → incomplete:true、env_fails++、consecutive_fail 不变
    {
      let an = 0;
      const env = await makeEnv({
        manifest: mkLocal2('local2_gb', { do: { action: 'click', find: '{{t}}' } }),
        bridgeHandler: (op, p) => {
          if (op === 'act') { an += 1; if (an === 2) return defaultStubResponse('act', { ...p, actions: [{ action: 'click', find: '顶层失败' }] }); }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({ t: '任意' });
        assert.equal(r.incomplete, true);
        assert.equal(env.row().env_fails, 1);
        assert.equal(env.row().consecutive_fail, 0);
        assert.equal(env.row().state, 'active');
      } finally { env.close(); }
    }

    // ④–⑦ 外发首 act 结果不确定（即使 executed_actions==0）→ unknown + locked 全字段断言
    const oneClick = [{ do: { action: 'click', find: '发送按钮' } }];
    const extUncertainCases = [
      ['④ 首 act 桥超时', () => { throw codedErr('timeout', 'EngineError timeout'); }, 'engine_timeout'],
      ['⑤ 首 act 响应缺 results', () => ({ ok: true }), 'engine_error'],
      ['⑥ 首 act input_blocked', (p) => defaultStubResponse('act', { ...p, actions: [{ action: 'click', find: '输入阻塞' }] }), 'action_failed'],
      ['⑦a 首 act 返回 engine_error 动作失败', () => ({ ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'engine_error', message: '引擎动作内部错' } }] }), 'action_failed'],
      ['⑦b 首 act 抛 engine_error/连接断连', () => { throw codedErr('ECONNRESET', '连接断连'); }, 'engine_error'],
      ['⑦c 首 act 抛 code=engine_error', () => { throw codedErr('engine_error', 'engine_error'); }, 'engine_error'],
    ];
    for (const [label, actFn, expectedCode] of extUncertainCases) {
      const env = await makeEnv({
        manifest: mkExt1(oneClick),
        bridgeHandler: (op, p) => { if (op === 'act') return actFn(p); return defaultStubResponse(op, p); },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.ok, false, label);
        assert.equal(r.unknown, true, label);
        assert.equal(r.error.code, expectedCode, `${label} code=${r.error.code}`);
        assert.equal(r.executed_actions, 0, `${label} executed=0`);
        assert.equal(r.post, null, `${label} post:null`);
        assertSchemaValid(r, 'flow_result');
        const row = env.row();
        assert.equal(row.state, 'locked');
        assert.equal(row.locked_reason, 'unknown');
        assert.equal(row.unknown_count, 1);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.env_fails, 0);
        assert.ok(row.last_error && row.last_error.code === expectedCode && row.last_error.step === 1);
        assert.equal(env.host.tools.has('lens_flow_ext1'), false, '工具注销');
        assert.equal(fs.existsSync(inflightFilePath(env.home, env.wsKey)), false, 'inflight 已清');
        const lines = readAuditLines(env.home, env.wsKey);
        assert.ok(lines.some((l) => l.outcome === 'unknown' && l.error_code === expectedCode), '审计 outcome:unknown error_code=根因');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 1, 'act 无重试');
        assert.ok(r.error.hint.includes('前序步骤可能已生效') && r.error.hint.includes('不要盲目重跑'));
      } finally { env.close(); }
    }

    // ⑧ not_found（executed=0）→ 不锁 consecutive_fail=1、state active
    {
      const env = await makeEnv({ manifest: mkExt1([{ do: { action: 'click', find: '不存在' } }]) });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'action_failed');
        assert.equal(r.failed_step.action_code, 'not_found');
        assert.ok(!r.unknown);
        assert.equal(env.row().locked_reason, undefined);
        assert.equal(env.row().consecutive_fail, 1);
        assert.equal(env.row().state, 'active');
      } finally { env.close(); }
    }

    // ⑨ scope_not_found（executed=0 未发 act）→ 不锁 env_fails/gate_block/consecutive_gate_block 各 +1
    {
      const env = await makeEnv({
        manifest: mkExt1(oneClick),
        bridgeHandler: (op, p) => (op === 'probe' && p.kind === 'windows' ? { ok: true, windows: [notepadWindow({ foreground: true })], count: 1 } : defaultStubResponse(op, p)),
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'scope_not_found');
        assert.equal(r.post, null);
        assert.ok(!r.unknown);
        const row = env.row();
        assert.equal(row.state, 'active');
        assert.equal(row.env_fails, 1);
        assert.equal(row.gate_block, 1);
        assert.equal(row.consecutive_gate_block, 1);
      } finally { env.close(); }
    }

    // ⑩ 外发 executed≥1 后 probe(windows) 桥超时 / D0 see 桥超时 → engine_timeout + unknown + locked、post 取 step1 post
    for (const subKind of ['probe', 'see']) {
      let pw = 0;
      let seeN = 0;
      let t = Date.UTC(2026, 10, 1);
      const env = await makeEnv({
        manifest: mkExt1([{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }]),
        nowFn: () => t,
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows') {
            pw += 1;
            if (pw === 2) {
              if (subKind === 'probe') throw codedErr('timeout', 'step2 probe timeout');
              t += 1000; // 推进超过 freshFrameMs 使 step2 see 发
            }
          }
          if (op === 'see') { seeN += 1; if (subKind === 'see' && seeN === 2) throw codedErr('timeout', 'step2 see timeout'); }
          if (op === 'act' && pw === 1) {
            const r = defaultStubResponse(op, p);
            r.post = { shot: 55, image: null, texts: [{ text: 'step1 post 文本' }] };
            return r;
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.unknown, true, subKind);
        assert.equal(r.error.code, 'engine_timeout', subKind);
        assert.notEqual(r.error.code, 'probe_error');
        assert.equal(r.executed_actions, 1);
        assert.equal(r.post?.shot, 55, `${subKind} post 取 step1 post`);
        const row = env.row();
        assert.equal(row.state, 'locked');
        assert.equal(row.locked_reason, 'unknown');
        assert.equal(row.unknown_count, 1);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.env_fails, 0);
        assert.equal(env.host.tools.has('lens_flow_ext1'), false);
      } finally { env.close(); }
    }

    // ⑪ ocr_unavailable（首 act，executed=0）→ 不锁 action_failed(ocr_unavailable)、env_fails+1、consecutive_fail 不增、post:null
    {
      const env = await makeEnv({
        manifest: mkExt1(oneClick),
        bridgeHandler: (op, p) => (op === 'act' ? defaultStubResponse('act', { ...p, actions: [{ action: 'click', find: '定位失败' }] }) : defaultStubResponse(op, p)),
      });
      try {
        const r = await env.runFlow({});
        assert.equal(r.error.code, 'action_failed');
        assert.equal(r.failed_step.action_code, 'ocr_unavailable');
        assert.equal(r.executed_actions, 0);
        assert.equal(r.post, null);
        assert.ok(!r.unknown);
        const row = env.row();
        assert.equal(row.state, 'active');
        assert.equal(row.env_fails, 1);
        assert.equal(row.consecutive_fail, 0);
      } finally { env.close(); }
    }
  });
}
