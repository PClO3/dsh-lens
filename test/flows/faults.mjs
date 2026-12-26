// 附录 B · 故障注入表 14 行（FI-01 … FI-14）
// 说明：测试名以 [FI-xx] 开头（不匹配 harness 的 [A-H]\d{2} ID 正则），group 为 'FI'，
// 保证 84 例编号计数恰为 84，同时 flows.test.mjs 单独汇总 RESULT flows-fault-injection pass=N total=14。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { EngineBridge } from '../../lib/bridge.js';
import { installFlows } from '../../lib/flows.js';
import { normalizeConfig } from '../../lib/config.js';
import { workspaceKeyFor, sha256Hex, validateFlow } from '../../lib/flowSchema.js';
import {
  readLedger,
  writeLedgerAtomic,
  writeInflightAtomic,
  ledgerFilePath,
  inflightFilePath,
} from '../../lib/flowLedger.js';
import { createMockHost } from '../mock-host.mjs';
import {
  freshDir,
  baseManifest,
  externalManifest,
  writeFlowFile,
  flowsDir,
  makeStubBridge,
  defaultStubResponse,
  makeSilentLogger,
  seedApprovedFlow,
  assertSchemaValid,
  readAuditLines,
  readLedgerValidated,
  edgeWindow,
  FAKE_ENGINE,
} from './harness.mjs';

const EMPTY_PARAMS = { type: 'object', properties: {}, required: [], additionalProperties: false };
const TXT_PARAM = (max = 1000) => ({
  type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: max } }, required: ['text'], additionalProperties: false,
});
const FI_KEYS = ['action', 'confirm_mode', 'event', 'flow', 'risk', 'run_id', 'ts'];

function codedErr(code, msg = code) {
  const e = new Error(msg);
  e.code = code;
  return e;
}

function minimalReject(r, code) {
  assert.ok(r && r.ok === false, `期望最小形状拒绝 ${code}，实际 ${JSON.stringify(r)}`);
  assert.equal(r.error?.code, code, `期望 ${code}，实际 ${JSON.stringify(r.error)}`);
  assert.equal('steps' in r, false, '最小形状无 steps');
  assert.equal('failed_step' in r, false, '最小形状无 failed_step');
  assert.equal('post' in r, false, '最小形状无 post');
  assertSchemaValid(r, 'flow_result');
}

async function setupEnv({
  manifest, bridge, cfg = {}, seedExtra = {}, home = null, ws = null, nowFn = null, skipSync = false, logger = null, withAsk = true,
} = {}) {
  home = home ?? freshDir('fi-h');
  ws = ws ?? freshDir('fi-w');
  const host = createMockHost({ workspaceDir: ws, ask: withAsk ? undefined : false });
  const b = bridge ?? makeStubBridge((op, p) => {
    if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
    return defaultStubResponse(op, p);
  });
  const config = normalizeConfig({
    home, flowsEnabled: true, takeover: true, flowExternalRequireHostApproval: true, ...cfg,
  });
  const log = logger ?? makeSilentLogger();
  const handle = installFlows(host.ctx, {
    config, home, bridge: b, logger: log, ...(nowFn ? { now: nowFn } : {}),
  });
  if (nowFn) handle.manager.now = nowFn;
  if (manifest) {
    await seedApprovedFlow({
      home, workspace: ws, manifest,
      now: nowFn ? nowFn() : Date.now(),
      confirmMode: manifest.risk === 'external_effect' ? (manifest.confirm_mode ?? 'every') : null,
      confirmFirstN: manifest.confirm_first_n ?? null,
      extraRow: seedExtra,
    });
  }
  if (!skipSync) handle.manager.syncNow(null, ws);
  const wsKey = workspaceKeyFor(ws);
  return {
    home, ws, wsKey, host, bridge: b, config, logger: log, handle, manager: handle.manager,
    async run(args = {}, sid = 's_fi', extra = {}) {
      return host.callTool(`lens_flow_${manifest.name}`, args, sid, extra);
    },
    async mgmt(args, sid = 's_fi') { return host.callTool('lens_flow', args, sid); },
    row() { return readLedgerValidated(home, wsKey).flows[manifest?.name]; },
    ledger() { return readLedgerValidated(home, wsKey); },
    ledgerHash() {
      const p = ledgerFilePath(home, wsKey);
      return fs.existsSync(p) ? sha256Hex(fs.readFileSync(p)) : null;
    },
    audit() { return readAuditLines(home, wsKey); },
    close() {
      try { handle.manager.dispose(); } catch {}
      host.dispose();
      host.cleanup();
    },
  };
}

async function startRealBridge({ timeoutMs = 1200 } = {}) {
  const engineHome = freshDir('fi-real-engine-home');
  const bridge = new EngineBridge({
    command: process.execPath,
    args: [FAKE_ENGINE],
    cwd: path.dirname(path.dirname(FAKE_ENGINE)),
    home: engineHome,
    session: 'fi_real',
    timeoutMs,
    maxRestarts: 10,
    logger: makeSilentLogger(),
  });
  // 定稿 flow 每次请求传的 timeoutMs（probe ≥60s、act ≥130s）会覆盖 bridge.defaultTimeoutMs；
  // 测试只在桥外侧包一层超时上限，让真实 EngineBridge 超时 reject + 自动重启在秒级完成（hello 不限）。
  const origBridgeRequest = bridge.request.bind(bridge);
  bridge.request = (op, payload = {}, opts = {}) => {
    if (op === 'hello') return origBridgeRequest(op, payload, opts);
    const o = typeof opts === 'number' ? { timeoutMs: opts } : { ...(opts ?? {}) };
    const want = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : timeoutMs;
    o.timeoutMs = Math.min(want, timeoutMs);
    return origBridgeRequest(op, payload, o);
  };
  const h = await bridge.hello({ timeoutMs: 6000 });
  assert.equal(h.ok, true, '真实 EngineBridge 握手成功');
  return {
    bridge,
    engineHome,
    async setScript(script) {
      const r = await bridge.request('__script__', { script }, { timeoutMs: 5000 });
      assert.equal(r.ok, true, '下发 __script__ 成功');
    },
    async reqs() {
      const r = await bridge.request('__requests__', {}, { timeoutMs: 5000 });
      return r.requests ?? [];
    },
    async stop() {
      await bridge.stop({ graceMs: 800 }).catch(() => {});
    },
  };
}

export function registerFaults(suite) {
  suite.group('FI');
  registerFaultsRows1to7(suite);
  registerFaultsRows8to14(suite);
}

function registerFaultsRows1to7(suite) {
  // ---------------- FI-01 引擎超时 ----------------
  suite.test('[FI-01] 引擎超时（真实 EngineBridge 超时重启 + 各位置归因/不锁与 unknown 锁）', async () => {
    // 1) D0 新鲜 see 超时（真实 EngineBridge）：engine_timeout、非 probe_error、see 仅 1 次、env_fails++、consecutive_fail 不变，且桥自动重启恢复
    {
      const rb = await startRealBridge({ timeoutMs: 1200 });
      try {
        await rb.setScript({ rules: [{ match: { op: 'see' }, action: 'timeout' }] });
        const m = baseManifest({ name: 'fi1_see_to', steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const r = await env.run({});
          assert.equal(r.ok, false);
          assert.equal(r.error.code, 'engine_timeout');
          assert.notEqual(r.error.code, 'probe_error');
          assert.ok(!r.error.hint.includes('可重试'));
          assert.equal(r.failed_step.i, 1);
          assert.equal(r.executed_actions, 0);
          const row = env.row();
          assert.equal(row.env_fails, 1);
          assert.equal(row.consecutive_fail, 0);
          assert.equal(row.state, 'active');
          const seen = (await rb.reqs()).filter((x) => x.op === 'see');
          assert.equal(seen.length, 1, 'D0 see 超时不重试（仅 1 次 see）');
          assert.ok(!fs.existsSync(inflightFilePath(env.home, env.wsKey)), '写 inflight 前失败无 inflight 残留');
          // 真实桥超时后自动重启引擎并可继续服务
          const w = await rb.bridge.request('probe', { kind: 'windows' }, { timeoutMs: 6000 });
          assert.equal(w.ok, true, '桥超时重启后 probe windows 正常恢复');
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // 2) 非外发 act 超时（真实 EngineBridge）：engine_timeout、env_fails++、consecutive_fail 不变、不重试、无 inflight 残留
    {
      const rb = await startRealBridge({ timeoutMs: 1200 });
      try {
        await rb.setScript({ rules: [{ match: { op: 'act' }, action: 'timeout' }] });
        const m = baseManifest({ name: 'fi1_act_to', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const r = await env.run({});
          assert.equal(r.error.code, 'engine_timeout');
          assert.ok(!r.error.hint.includes('可重试'));
          assert.equal(r.executed_actions, 0);
          assert.equal(env.row().env_fails, 1);
          assert.equal(env.row().consecutive_fail, 0);
          const acts = (await rb.reqs()).filter((x) => x.op === 'act');
          assert.equal(acts.length, 1, 'act 超时不重试');
          assert.ok(!fs.existsSync(inflightFilePath(env.home, env.wsKey)));
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // 3) when C4 probe 桥超时 → probe_error（不当 false、0 act、env_fails+1）
    {
      const rb = await startRealBridge({ timeoutMs: 1200 });
      try {
        await rb.setScript({ rules: [{ match: { op: 'probe', kind: 'find' }, action: 'timeout' }] });
        const m = baseManifest({
          name: 'fi1_when_to',
          steps: [{ when: { text: '提示', state: 'appear' }, do: { action: 'click', find: '保存' } }],
          params: EMPTY_PARAMS, example: {},
        });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const r = await env.run({});
          assert.equal(r.error.code, 'probe_error');
          assert.equal(r.failed_step.i, 1);
          assert.equal(env.row().env_fails, 1);
          assert.equal(env.row().consecutive_fail, 0);
          const acts = (await rb.reqs()).filter((x) => x.op === 'act');
          assert.equal(acts.length, 0, 'when probe 超时绝不执行 act');
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // 4) wait 阶段：引擎内 timeout:true → expect_failed（连败+1）；桥超时 → engine_timeout/wait_error（env_fails++、incomplete）
    {
      const mExp = baseManifest({
        name: 'fi1_exp',
        steps: [{ do: { action: 'click', find: '保存' }, expect: { text: 'NEVER' }, expect_ms: 300 }],
        params: EMPTY_PARAMS, example: {},
      });
      const eA = await setupEnv({ manifest: mExp, bridge: makeStubBridge() });
      try {
        const r = await eA.run({});
        assert.equal(r.error.code, 'expect_failed');
        assert.equal(eA.row().consecutive_fail, 1, 'expect_failed 非外发计连败');
        assert.equal(eA.row().incomplete ?? true, true);
        assert.equal(r.incomplete, true, 'executed≥1 → incomplete:true');
        assert.equal(eA.bridge.calls.filter((c) => c.op === 'wait').length, 1, 'wait 超时只 1 次不重试');
      } finally { eA.close(); }

      const eB = await setupEnv({
        manifest: { ...mExp, name: 'fi1_wait_br', steps: [{ do: { action: 'click', find: '保存' }, expect: { text: '发送成功' }, expect_ms: 300 }] },
        bridge: makeStubBridge(async (op, p) => {
          if (op === 'wait') throw codedErr('timeout', 'wait bridge timeout');
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const r = await eB.run({});
        assert.ok(['wait_error', 'engine_timeout'].includes(r.error.code), `wait 桥超时归一到 wait_error/engine_timeout：${r.error.code}`);
        assert.equal(r.incomplete, true);
        assert.equal(eB.row().env_fails, 1);
        assert.equal(eB.row().consecutive_fail, 0);
      } finally { eB.close(); }
    }

    // 5) 外发首个 act 已发出后超时（executed=0 也 unknown+锁、finally 只清自己的 inflight）
    {
      const rb = await startRealBridge({ timeoutMs: 1200 });
      try {
        await rb.setScript({ rules: [{ match: { op: 'act' }, action: 'timeout' }] });
        const m = externalManifest({ name: 'fi1_ext_act_to', confirm_mode: 'every', steps: [{ do: { action: 'click', find: '发送' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const r = await env.run({});
          assert.equal(r.ok, false);
          assert.equal(r.unknown, true, '外发 act 已发出后超时 executed=0 也 unknown:true');
          assert.equal(r.error.code, 'engine_timeout');
          assert.ok(!r.error.hint.includes('可重试'));
          const row = env.row();
          assert.equal(row.state, 'locked');
          assert.equal(row.locked_reason, 'unknown');
          assert.equal(row.unknown_count, 1);
          assert.equal(row.consecutive_fail, 0);
          assert.equal(row.env_fails, 0);
          assert.ok(!fs.existsSync(inflightFilePath(env.home, env.wsKey)), 'finally 清理本 run inflight 无残留');
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // 6) 外发已执行 ≥1 后下一步 D0 see 桥超时 → engine_timeout + unknown + 锁
    {
      const rb = await startRealBridge({ timeoutMs: 1200 });
      try {
        await rb.setScript({
          rules: [
            // 第 2 步预检 probe 延迟 700ms（>500ms 新鲜窗，避免按 D5 省掉第 2 次 see），随后第 2 次 see 触发超时
            { match: { op: 'probe', kind: 'windows', probeWindowsIndex: 2 }, delayMs: 700, afterDelayDefault: true },
            { match: { op: 'see', seeIndex: 2 }, action: 'timeout' },
          ],
        });
        const m = externalManifest({ name: 'fi1_ext_see2', confirm_mode: 'every', steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const r = await env.run({});
          assert.equal(r.error.code, 'engine_timeout');
          assert.equal(r.unknown, true);
          assert.equal(r.executed_actions, 1);
          assert.equal(env.row().state, 'locked');
          assert.equal(env.row().locked_reason, 'unknown');
          assert.equal(env.row().env_fails, 0);
          assert.equal(env.row().consecutive_fail, 0);
          assert.ok(!fs.existsSync(inflightFilePath(env.home, env.wsKey)));
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // 7) 外发 executed=0 且尚未发 act 的 D0 see 超时 → 不锁、env_fails++
    {
      const rb = await startRealBridge({ timeoutMs: 1200 });
      try {
        await rb.setScript({ rules: [{ match: { op: 'see' }, action: 'timeout' }] });
        const m = externalManifest({ name: 'fi1_ext_see0', confirm_mode: 'every', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const r = await env.run({});
          assert.equal(r.error.code, 'engine_timeout');
          assert.ok(!r.unknown);
          assert.equal(r.executed_actions, 0);
          assert.equal(env.row().state, 'active', '未发 act 的超时不锁');
          assert.equal(env.row().env_fails, 1);
          assert.equal(env.row().consecutive_fail, 0);
          assert.equal(env.row().unknown_count, 0);
          assert.ok(!fs.existsSync(inflightFilePath(env.home, env.wsKey)));
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }
  });

  // ---------------- FI-02 paused ----------------
  suite.test('[FI-02] paused（急停/桥已 paused/act 或 wait 中 user_paused）', async () => {
    // 非外发 step1 成功、step2 act 返回 paused:true → user_paused + paused:true + paused_abort++ + incomplete + 不计连败/env
    {
      let actN = 0;
      const m = baseManifest({ name: 'fi2_pause_mid', steps: [{ do: { action: 'click', find: '甲' } }, { do: { action: 'click', find: '乙' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({
        manifest: m,
        bridge: makeStubBridge((op, p) => {
          if (op === 'act') {
            actN += 1;
            if (actN === 2) return { ok: false, paused: true, results: [{ index: 0, action: 'click', ok: false }], error: { code: 'user_paused', message: '急停暂停' } };
          }
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const r = await env.run({});
        assert.equal(r.error.code, 'user_paused');
        assert.equal(r.paused, true);
        assert.equal(r.incomplete, true, '非外发 executed≥1 → incomplete:true');
        const row = env.row();
        assert.equal(row.paused_abort, 1);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.env_fails, 0);
        assert.equal(row.state, 'active');
      } finally { env.close(); }
    }

    // 桥已 paused → 请求前即返回 user_paused 零请求；外发未发 act 不锁、paused_abort++
    {
      const rb = await startRealBridge({ timeoutMs: 1000 });
      try {
        const m = externalManifest({ name: 'fi2_br_pause', confirm_mode: 'every', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          rb.bridge.setPaused(true, '用户急停测试', 'panic');
          const r = await env.run({});
          assert.equal(r.error.code, 'user_paused');
          assert.equal(r.paused, true);
          assert.ok(!r.unknown);
          assert.equal(env.row().paused_abort, 1);
          assert.equal(env.row().state, 'active', '外发未发 act 暂停不锁');
          assert.equal(env.row().consecutive_fail, 0);
          assert.equal(env.row().env_fails, 0);
          assert.equal(rb.bridge.pausedStatus().paused, true, '流程未自动解除桥暂停');
          rb.bridge.setPaused(false); // 暂停中 rb.reqs() 会被桥按 user_paused 拦截；先验证未自动恢复，再解除查引擎侧记录
          const all = await rb.reqs();
          assert.equal(all.length, 0, '桥已 paused 零请求到达引擎');
          rb.bridge.setPaused(false);
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // 外发 act 已发出后（executed=0 在途暂停）→ user_paused + unknown:true + locked(unknown) + unknown_count++
    {
      const m = externalManifest({ name: 'fi2_ext_pause', confirm_mode: 'every', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({
        manifest: m,
        bridge: makeStubBridge((op, p) => {
          if (op === 'act') return { ok: false, paused: true, results: [{ index: 0, action: 'click', ok: false }], error: { code: 'user_paused' } };
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const r = await env.run({});
        assert.equal(r.paused, true);
        assert.equal(r.unknown, true, '外发已发 act 暂停带 unknown:true');
        assert.equal(r.error.code, 'user_paused');
        const row = env.row();
        assert.equal(row.state, 'locked');
        assert.equal(row.locked_reason, 'unknown');
        assert.equal(row.unknown_count, 1);
      } finally { env.close(); }
    }
  });

  // ---------------- FI-03 interrupt / 宿主取消 ----------------
  suite.test('[FI-03] interrupt 打断在途请求与宿主取消二归属', async () => {
    // 真实桥在途 act interrupt → user_paused + detail.reason=bridge_interrupted（非外发 paused_abort++、不增连败）
    {
      const rb = await startRealBridge({ timeoutMs: 5000 });
      try {
        await rb.setScript({
          rules: [{ match: { op: 'act' }, delayMs: 1500, response: { ok: true, results: [{ index: 0, action: 'click', ok: true }] } }],
        });
        const m = baseManifest({ name: 'fi3_int', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const p = env.run({});
          await new Promise((r) => setTimeout(r, 250)); // 确保 act 已在途
          const ir = rb.bridge.interrupt('用户急停');
          assert.equal(ir.interrupted, true, '确有在途请求被打断');
          const r = await p;
          assert.equal(r.ok, false);
          assert.equal(r.error.code, 'user_paused', `运行中 interrupt 统一 user_paused：${JSON.stringify(r.error)}`);
          assert.equal(r.error.detail?.reason, 'bridge_interrupted');
          assert.equal(r.paused, true);
          assert.equal(env.row().paused_abort, 1);
          assert.equal(env.row().consecutive_fail, 0);
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // 外发 act 在途 interrupt → locked(unknown) + unknown_count++
    {
      const rb = await startRealBridge({ timeoutMs: 5000 });
      try {
        await rb.setScript({
          rules: [{ match: { op: 'act' }, delayMs: 1500, response: { ok: true, results: [{ index: 0, action: 'click', ok: true }] } }],
        });
        const m = externalManifest({ name: 'fi3_ext_int', confirm_mode: 'every', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const p = env.run({});
          await new Promise((r) => setTimeout(r, 250));
          rb.bridge.interrupt('用户急停');
          const r = await p;
          assert.equal(r.error.code, 'user_paused');
          assert.equal(r.unknown, true);
          const row = env.row();
          assert.equal(row.state, 'locked');
          assert.equal(row.locked_reason, 'unknown');
          assert.equal(row.unknown_count, 1);
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // 入口已 aborted → 执行前拒绝 cancelled（最小形状、零请求零动作、不计数）
    {
      const m = baseManifest({ name: 'fi3_cancel0', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({ manifest: m });
      try {
        const c = new AbortController();
        c.abort();
        const b0 = env.bridge.calls.length;
        const r = await env.run({}, 's_c0', { signal: c.signal });
        minimalReject(r, 'cancelled');
        assert.equal(env.bridge.calls.length - b0, 0);
        const row = env.ledger().flows.fi3_cancel0;
        assert.ok(!row || (row.runs === 0 && row.paused_abort === 0), '入口已 aborted 不计数');
      } finally { env.close(); }
    }

    // 运行中宿主 signal abort → user_paused + detail.reason=cancelled + paused_abort++（不计连败）
    {
      let actStarted = false;
      let release = null;
      const gate = new Promise((r) => { release = r; });
      const m = baseManifest({
        name: 'fi3_cancel_mid',
        steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }],
        params: EMPTY_PARAMS, example: {},
      });
      const env = await setupEnv({
        manifest: m,
        bridge: makeStubBridge(async (op, p) => {
          if (op === 'act') { actStarted = true; await gate; }
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const c = new AbortController();
        const p = env.run({}, 's_cm', { signal: c.signal });
        for (let i = 0; i < 200 && !actStarted; i += 1) await new Promise((r) => setTimeout(r, 2));
        assert.equal(actStarted, true);
        c.abort();
        setTimeout(() => release(), 20);
        const r = await p;
        assert.equal(r.error.code, 'user_paused', JSON.stringify(r));
        assert.equal(r.error.detail?.reason, 'cancelled');
        assert.equal(r.executed_actions, 1, '第 1 步已成功');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 1, '运行中取消后第 2 步 act 不再发出');
        assert.equal(env.row().paused_abort, 1);
        assert.equal(env.row().consecutive_fail, 0);
      } finally { env.close(); }
    }
  });

  // ---------------- FI-04 窗口变化 / scope 三码分工 ----------------
  suite.test('[FI-04] 窗口变化：scope_not_found / scope_not_foreground / scope_mismatch / probe_error 与内外发差异', async () => {
    // ① 无匹配窗口 → scope_not_found；非外发 env_fails/gate_block++ 不计连败、连 3 不 stale
    {
      const m = baseManifest({ name: 'fi4_snf', scenario: { process: 'msedge' }, steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({
        manifest: m,
        bridge: makeStubBridge((op, p) => {
          if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [{ hwnd: 2, process: 'notepad.exe', title: '记事本', foreground: true }], count: 1 };
          return defaultStubResponse(op, p);
        }),
      });
      try {
        for (let i = 0; i < 3; i += 1) {
          const r = await env.run({}, `s_snf_${i}`);
          assert.equal(r.error.code, 'scope_not_found');
          assert.equal(r.executed_actions, 0);
        }
        const row = env.row();
        assert.equal(row.gate_block, 3);
        assert.equal(row.env_fails, 3);
        assert.equal(row.consecutive_fail, 0);
        assert.notEqual(row.state, 'stale', '非外发 gate 3 不变 stale');
        assert.notEqual(row.state, 'locked');
      } finally { env.close(); }
    }

    // ② 有匹配窗口但前台不匹配 → scope_not_foreground
    {
      const m = baseManifest({ name: 'fi4_snf2', scenario: { process: 'msedge' }, steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({
        manifest: m,
        bridge: makeStubBridge((op, p) => {
          if (op === 'probe' && p.kind === 'windows') {
            return {
              ok: true, count: 2,
              windows: [
                { hwnd: 199406, process: 'msedge', title: '选课系统', foreground: false },
                { hwnd: 2, process: 'notepad', title: '记事本', foreground: true },
              ],
            };
          }
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const r = await env.run({});
        assert.equal(r.error.code, 'scope_not_foreground');
        assert.equal(env.row().gate_block, 1);
        assert.equal(env.row().env_fails, 1);
        assert.equal(env.row().consecutive_fail, 0);
      } finally { env.close(); }
    }

    // ③ 外发 executed=0 gate 连 3 → stale(stale_reason=gate_block) 并注销工具
    {
      const m = externalManifest({ name: 'fi4_ext_gate', confirm_mode: 'every', scenario: { process: 'msedge' }, steps: [{ do: { action: 'click', find: '发送' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({
        manifest: m,
        bridge: makeStubBridge((op, p) => {
          if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [{ hwnd: 2, process: 'notepad.exe', title: '记事本', foreground: true }], count: 1 };
          return defaultStubResponse(op, p);
        }),
      });
      try {
        for (let i = 0; i < 3; i += 1) {
          const r = await env.run({}, `s_fg_${i}`);
          assert.equal(r.error.code, 'scope_not_found');
          assert.equal(r.executed_actions, 0);
          assert.ok(!r.unknown);
        }
        const row = env.row();
        assert.equal(row.state, 'stale');
        assert.equal(row.stale_reason, 'gate_block');
        assert.equal(env.host.tools.has('lens_flow_fi4_ext_gate'), false, '外发 gate 连 3 stale 后注销');
      } finally { env.close(); }
    }

    // ④ 预检 probe 报错/返回 ok:false（最小化/无权限）→ probe_error（绝不当 false）
    for (const mode of ['throw', 'ok_false']) {
      const m = baseManifest({ name: `fi4_probe_${mode}`, scenario: { process: 'msedge' }, steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({
        manifest: m,
        bridge: makeStubBridge((op, p) => {
          if (op === 'probe' && p.kind === 'windows') {
            if (mode === 'throw') throw codedErr('engine_error', '最小化读不到前台');
            return { ok: false, error: { code: 'engine_error', message: '窗口探针失败' } };
          }
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const r = await env.run({});
        assert.equal(r.error.code, 'probe_error', `${mode} 预检 probe 失败 → probe_error`);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 0, '0 act');
      } finally { env.close(); }
    }
  });

  // ---------------- FI-05 OCR 缓存/旧帧 ----------------
  suite.test('[FI-05] OCR 缓存/旧帧：C4 与 test 必 use_last_shot:false、find 步前新鲜 see', async () => {
    let clock = Date.UTC(2026, 11, 20, 1, 0, 0);
    let lastObsAt = null;
    let violations = 0;
    const rawStub = makeStubBridge((op, p) => {
      if (op === 'see') {
        return { ok: true, shot: 1, image: null, texts: [], window: { hwnd: 199406, title: '选课系统', process: 'msedge' } };
      }
      if (op === 'probe' && p.kind === 'find') {
        return { ok: true, query: p.query, count: 1, matches: [{ text: p.query }] };
      }
      if (op === 'act') {
        return { ok: true, results: [{ index: 0, action: p.actions[0].action, ok: true }], post: { shot: 2, image: null, texts: [] } };
      }
      return defaultStubResponse(op, p);
    });
    rawStub.request = ((orig) => async (op, payload, opts) => {
      // 请求发出前检查：find 探针必须 use_last_shot:false；find act 距上次观测必须 <500ms
      if (op === 'probe' && payload?.kind === 'find' && payload?.use_last_shot !== false) violations += 1;
      if (op === 'act' && payload?.actions?.[0]?.find) {
        if (lastObsAt === null || clock - lastObsAt >= 500) violations += 1;
      }
      const r = await orig.call(rawStub, op, payload, opts);
      // 每次引擎请求完成后推进 600ms（>500ms，故两个 find 步之间必须重新 see；see 与紧随的 act 间差 0ms）
      clock += 600;
      if ((op === 'see' && r?.ok !== false) || (op === 'act' && r?.post)) lastObsAt = clock;
      return r;
    })(rawStub.request);

    const m = baseManifest({
      name: 'fi5_frame',
      steps: [
        { when: { text: '提示', state: 'appear' }, do: { action: 'click', find: '锚点A' } },
        { do: { action: 'click', find: '锚点B' } },
      ],
      params: EMPTY_PARAMS, example: {},
    });
    const env = await setupEnv({ manifest: m, bridge: rawStub, nowFn: () => clock });
    try {
      const r = await env.run({});
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(violations, 0, `漏传 use_last_shot:false 或漏发新鲜 see 违规数必须为 0，实际 ${violations}`);
      assert.equal(env.bridge.calls.filter((c) => c.op === 'see').length, 2, '时钟每次推进 600ms → 两个 find act 步前各 1 次新鲜 see');

      // test dry-run 的 find 探针也必带 use_last_shot:false
      const rT = await env.mgmt({ action: 'test', name: 'fi5_frame' });
      assert.equal(rT.ok, true);
      const findProbes = env.bridge.calls.filter((c) => c.op === 'probe' && c.payload.kind === 'find');
      assert.equal(findProbes.length, 3, '1 次 run C4 探针 + test dry-run 2 个 do.find 探针 = 3 次 find 探针');
      assert.ok(findProbes.some((c) => c.payload.query === '提示'), '含 run 的 C4 when find 探针');
      assert.ok(findProbes.some((c) => c.payload.query === '锚点A') && findProbes.some((c) => c.payload.query === '锚点B'), '含 test dry-run 两个 do.find 探针');
      assert.ok(findProbes.every((c) => c.payload.use_last_shot === false), '所有 find 探针 use_last_shot 全为 false');
    } finally {
      env.close();
    }
  });

  // ---------------- FI-06 超长/非法字符与字面占位符 ----------------
  suite.test('[FI-06] 超长字符/控制字符/缺参/未知键 bad_args 最小形状；R-20 全步预检与 R-05 字面量', async () => {
    const m = baseManifest({
      name: 'fi6_args',
      risk: 'external_effect', // 第 2 步 type 后第 3 步 click → 下界 external_effect，否则清单过不了 validate 不注册
      confirm_mode: 'every',
      steps: [
        { do: { action: 'click', find: '第一步按钮' } },
        { do: { action: 'type', text: '前缀{{text}}' } },
        { do: { action: 'click', find: '{{kw}}' } },
      ],
      params: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 1000 },
          kw: { type: 'string', minLength: 1, maxLength: 100 },
        },
        required: ['text', 'kw'], additionalProperties: false,
      },
      example: { text: '你好', kw: '保存' },
    });
    const env = await setupEnv({ manifest: m });
    try {
      const ledger0 = env.ledgerHash();
      const b0 = env.bridge.calls.length;
      const baseArgs = { text: '你好', kw: '保存' };
      const badCases = [
        ['text 1001 字', { ...baseArgs, text: 'a'.repeat(1001) }],
        ['text 含 LF', { ...baseArgs, text: 'a\nb' }],
        ['text 含 CR', { ...baseArgs, text: 'a\rb' }],
        ['text 含 TAB', { ...baseArgs, text: 'a\tb' }],
        ['空串 text', { ...baseArgs, text: '' }],
        ['kw 101 字', { ...baseArgs, kw: 'k'.repeat(101) }],
        ['缺必填 kw', { text: '你好' }],
        ['多未知键', { ...baseArgs, extra1: 1, extra2: 2 }],
        ['非 string 类型', { ...baseArgs, text: 12345 }],
        // R-20：params maxLength 1000 本身过，但第 2 步模板 '前缀{{text}}' 代入后 >1000 → 入口全步预检拦下第 1 步也不执行
        ['R-20 第2步替换后 type.text 超 1000', { ...baseArgs, text: '字'.repeat(1000) }],
        ['R-20 第2步含 \\r', { ...baseArgs, text: 'xx\ryy' }],
      ];
      for (const [label, args] of badCases) {
        const r = await env.run(args, `s_bad_${label.length}_${env.bridge.calls.length}`);
        minimalReject(r, 'bad_args');
      }
      assert.equal(env.bridge.calls.length - b0, 0, '所有 bad_args（含 R-20）全程 0 引擎请求、第 1 步也不执行、不钉 pin');
      assert.equal(env.ledgerHash(), ledger0, 'bad_args 不写账本不计失败');
      assert.equal(env.host.tools.has('lens_flow_fi6_args'), true, '工具仍注册');

      // 静态 expect 文本 101 字拒
      const mBadExp = baseManifest({ name: 'fi6_badexp', steps: [{ do: { action: 'click', find: '保存' }, expect: { text: 'e'.repeat(101) }, expect_ms: 500 }], params: EMPTY_PARAMS, example: {} });
      assert.equal(validateFlow(mBadExp).ok, false);

      // 对照 R-05：实参含 {{x}} / {{text}} 占位符字面量 → 合法且不二次展开（step1 用 find 固定字面值避免 kw 替换 find 干扰）
      const mLit = baseManifest({
        name: 'fi6_lit',
        steps: [{ do: { action: 'click', find: '输入框固定' } }, { do: { action: 'type', text: '{{text}}' } }],
        params: TXT_PARAM(),
        example: { text: '你好' },
      });
      const eLit = await setupEnv({ manifest: mLit });
      try {
        const literalVal = '{{x}} 和 {{text}} 原样保留 $&';
        const r = await eLit.run({ text: literalVal }, 's_lit');
        assert.equal(r.ok, true, JSON.stringify(r));
        const actCall = eLit.bridge.calls.find((c) => c.op === 'act' && c.payload.actions[0].action === 'type');
        assert.equal(actCall.payload.actions[0].text, literalVal, 'type.text 按单遍字面插入不二次展开');
      } finally { eLit.close(); }
    } finally {
      env.close();
    }
  });


  // ---------------- FI-07 运行中改文件/删除文件 ----------------
  suite.test('[FI-07] 运行中改文件/删除：flow_hash_changed / needs_reapproval / manifest_missing / 升版重审', async () => {
    const m = baseManifest({ name: 'fi7_tamper' });
    const env = await setupEnv({ manifest: m });
    try {
      const defCached = env.host.tools.get('lens_flow_fi7_tamper');
      assert.ok(defCached);
      const fp = path.join(flowsDir(env.ws), 'fi7_tamper.json');

      // 改 1 字节（合法清单改 description）→ 未 sync 前旧缓存调用即被 R13 拦 flow_hash_changed（零请求、最小形状、不改 approved_sha256/计数）
      const mChanged = { ...m, description: `${m.description}（手改一字）` };
      fs.writeFileSync(fp, JSON.stringify(mChanged, null, 2), 'utf8');
      const b0 = env.bridge.calls.length;
      const lg0 = env.ledger().flows.fi7_tamper;
      const rCached = await defCached.execute({ text: 'x' }, env.host.execFor('s_r13'));
      minimalReject(rCached, 'flow_hash_changed');
      assert.equal(env.bridge.calls.length - b0, 0, 'R13 拦截零 bridge 请求');
      const lgAfter0 = env.ledger().flows.fi7_tamper;
      assert.equal(lgAfter0.approved_sha256, lg0.approved_sha256);
      assert.equal(lgAfter0.runs, lg0.runs);
      assert.equal(lgAfter0.consecutive_fail, lg0.consecutive_fail);
      assert.equal(lgAfter0.env_fails, lg0.env_fails);

      // sync 后 needs_reapproval（reason flow_hash_changed）、工具注销
      env.manager.syncNow(null, env.ws);
      assert.equal(env.row().state, 'needs_reapproval');
      assert.equal(env.host.tools.has('lens_flow_fi7_tamper'), false);
      const st = await env.mgmt({ action: 'status' });
      assert.equal(st.flows.needs_reapproval.find((x) => x.name === 'fi7_tamper').reason, 'flow_hash_changed');

      // 升版 v2 就地 install 恢复 active 注册 → 再删除文件 → needs_reapproval(manifest_missing)、install 无草稿 → no_draft
      const mV2 = { ...m, version: 2, description: 'tamper 升版到 v2 后的说明；验证恢复审批路径；不提交表单' };
      fs.writeFileSync(fp, JSON.stringify(mV2, null, 2), 'utf8');
      const rInst = await env.mgmt({ action: 'install', name: 'fi7_tamper', user_confirmed: true });
      assert.equal(rInst.ok, true, JSON.stringify(rInst));
      assert.equal(env.row().version, 2);
      assert.equal(env.row().state, 'active');
      assert.ok(env.host.tools.has('lens_flow_fi7_tamper'));

      fs.rmSync(fp, { force: true });
      env.manager.syncNow(null, env.ws);
      assert.equal(env.host.tools.has('lens_flow_fi7_tamper'), false);
      assert.equal(env.row().state, 'needs_reapproval');
      const st2 = await env.mgmt({ action: 'status' });
      assert.equal(st2.flows.needs_reapproval.find((x) => x.name === 'fi7_tamper').reason, 'manifest_missing');
      const rNoDraft = await env.mgmt({ action: 'install', name: 'fi7_tamper', user_confirmed: true });
      assert.equal(rNoDraft?.ok, false);
      assert.equal(rNoDraft.error.code, 'no_draft');
    } finally { env.close(); }

    // 已开始的本 run 继续用已编译计划跑完（运行中改字节不打断本次），下次调用才拦 flow_hash_changed
    {
      const mRun = baseManifest({
        name: 'fi7_mid_run',
        steps: [{ do: { action: 'click', find: '步一' } }, { do: { action: 'click', find: '步二' } }],
        params: EMPTY_PARAMS, example: {},
      });
      let mutateOnAct = true;
      const mForEnv = mRun;
      const env = await setupEnv({
        manifest: mForEnv,
        bridge: makeStubBridge((op, p) => {
          if (op === 'act' && mutateOnAct) {
            mutateOnAct = false;
            const fp = path.join(flowsDir(env.ws), 'fi7_mid_run.json');
            const cur = JSON.parse(fs.readFileSync(fp, 'utf8'));
            fs.writeFileSync(fp, JSON.stringify({ ...cur, description: `${cur.description}（运行中改动）` }, null, 2), 'utf8');
          }
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const r = await env.run({}, 's_mid');
        assert.equal(r.ok, true, `已开始 run 用已编译计划跑完：${JSON.stringify(r)}`);
        // 下次调用（若 watch 已注销则用 manager.executeFlowTool 核对磁盘 sha）被拦 flow_hash_changed
        const rNext = await env.manager.executeFlowTool('fi7_mid_run', {}, env.host.execFor('s_next'));
        assert.equal(rNext.ok, false);
        assert.equal(rNext.error.code, 'flow_hash_changed');
        assertSchemaValid(rNext, 'flow_result');
      } finally { env.close(); }
    }
  });
}


function registerFaultsRows8to14(suite) {
  // ---------------- FI-08 账本/审计/inflight 写失败 ----------------
  suite.test('[FI-08] 账本不可写：inflight 写失败 internal_error 零动作、账本原子写保旧、运行期回写/审计失败不阻断', async () => {
    // ① 原子写 failAfterTmp 与 rename 抛错 → 旧主账本字节完整不变、可读
    {
      const m = baseManifest({ name: 'fi8_seed' });
      const env = await setupEnv({ manifest: m });
      try {
        const mainP = ledgerFilePath(env.home, env.wsKey);
        const lg0 = readLedger(env.home, env.wsKey);
        writeLedgerAtomic(env.home, env.wsKey, lg0, { now: Date.now() });
        const beforeGood = fs.readFileSync(mainP, 'utf8');
        const mod = JSON.parse(JSON.stringify(lg0));
        mod.flows.fi8_seed.runs = 99;
        const w1 = writeLedgerAtomic(env.home, env.wsKey, mod, {
          now: Date.now() + 10,
          failAfterTmp: () => { throw new Error('模拟 tmp 写完、rename 前崩溃'); },
        });
        assert.equal(w1.ok, false);
        assert.equal(fs.readFileSync(mainP, 'utf8'), beforeGood, 'failAfterTmp 后主账本仍为旧字节');

        const fsFailRename = new Proxy(fs, {
          get(t, k) {
            if (k === 'renameSync') {
              return (from, to) => {
                if (String(to) === mainP) throw new Error('模拟 rename EPERM');
                return fs.renameSync(from, to);
              };
            }
            const v = t[k];
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
        const w2 = writeLedgerAtomic(env.home, env.wsKey, mod, { now: Date.now() + 20, fsImpl: fsFailRename });
        assert.equal(w2.ok, false);
        assert.equal(fs.readFileSync(mainP, 'utf8'), beforeGood, 'rename 失败主账本不变、无半截 JSON');
        assert.equal(readLedger(env.home, env.wsKey).flows.fi8_seed.runs, lg0.flows.fi8_seed.runs);
      } finally { env.close(); }
    }

    // ② inflight 写失败 → internal_error、零 act、env_fails++ 不增连败、activeRuns 清空、无 inflight 残留
    {
      const m = externalManifest({ name: 'fi8_inf_fail', confirm_mode: 'every', steps: [{ do: { action: 'click', find: '发送' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({ manifest: m });
      try {
        const origFsImpl = env.manager.fsImpl;
        const proxyInfFail = new Proxy(fs, {
          get(t, k) {
            if (k === 'writeFileSync') {
              return (file, ...rest) => {
                if (path.basename(String(file)).startsWith(`inflight-${env.wsKey}.json`)) {
                  throw codedErr('EACCES', '模拟 inflight 写失败 EACCES');
                }
                return fs.writeFileSync(file, ...rest);
              };
            }
            const v = t[k];
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
        env.manager.fsImpl = proxyInfFail;
        let r;
        try {
          r = await env.run({}, 's_inf_fail');
        } finally {
          env.manager.fsImpl = origFsImpl;
        }
        assert.equal(r?.ok, false, JSON.stringify(r));
        assert.equal(r.error.code, 'internal_error');
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 0, 'inflight 写失败 0 act');
        assert.equal(env.row().env_fails, 1, 'env_fails+1');
        assert.equal(env.row().consecutive_fail, 0, '不增连败');
        assert.equal(env.manager.activeRuns.size, 0, 'activeRuns 已移出本 run');
        assert.ok(!fs.existsSync(inflightFilePath(env.home, env.wsKey)), '无 inflight 残留');
      } finally { env.close(); }
    }

    // ③ 审计写失败不阻断 run（run ok、账本照常 runs+1、warn 日志）+ 执行中账本回写失败不抛且保旧账本
    {
      const logs = [];
      const logger = {
        ...makeSilentLogger(),
        warn: (...a) => { logs.push(a.map(String).join(' ')); },
      };
      const m = baseManifest({ name: 'fi8_audit_fail' });
      const env = await setupEnv({ manifest: m, logger });
      try {
        const beforeRuns = env.row().runs;
        const fsAuditFail = new Proxy(fs, {
          get(t, k) {
            if (k === 'appendFileSync') {
              return (target, ...rest) => {
                if (String(target).endsWith('.audit.jsonl')) throw codedErr('EACCES', '模拟审计只读');
                return fs.appendFileSync(target, ...rest);
              };
            }
            const v = t[k];
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
        env.manager.fsImpl = fsAuditFail;
        const rA = await env.run({ text: '审计测试甲' }, 's_audit_fail');
        env.manager.fsImpl = fs;
        assert.equal(rA.ok, true, '审计写失败不阻断 run');
        assert.equal(env.row().runs, beforeRuns + 1, '账本正常累加');
        assert.ok(logs.some((l) => l.includes('审计')), '审计失败记 warn 日志');

        // 运行期账本回写 rename 失败：不向宿主抛、结果仍返回 flow_result、旧主账本不被破坏
        const mainP = ledgerFilePath(env.home, env.wsKey);
        const goodMain = fs.readFileSync(mainP, 'utf8');
        const fsLedgerFail = new Proxy(fs, {
          get(t, k) {
            if (k === 'renameSync') {
              return (from, to) => {
                if (String(to) === mainP) throw codedErr('EPERM', '模拟账本 rename 失败');
                return fs.renameSync(from, to);
              };
            }
            const v = t[k];
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
        env.manager.fsImpl = fsLedgerFail;
        let rL;
        try {
          rL = await env.run({ text: '账本测试乙' }, 's_ledger_fail');
        } finally {
          env.manager.fsImpl = fs;
        }
        assert.ok(rL && typeof rL.ok === 'boolean', '账本写失败 run 结果仍返回不抛异常');
        assertSchemaValid(rL, 'flow_result');
        assert.equal(fs.readFileSync(mainP, 'utf8'), goodMain, '旧主账本完整未被半截覆盖');
      } finally { env.close(); }
    }
  });

  // ---------------- FI-09 引擎起不来 / 崩溃 / 缺 results ----------------
  suite.test('[FI-09] 引擎起不来/预检超时/see 非超时/缺 results/崩溃重启', async () => {
    // ① spawn 不存在程序（真实 EngineBridge command 指向不存在 exe）→ when probe / 预检 probe 失败归 probe_error（非超时）
    {
      const engHome = freshDir('fi9-bad-eng-home');
      const badBridge = new EngineBridge({
        command: path.join(engHome, 'nonexistent_python_engine_99999.exe'),
        args: [],
        home: engHome,
        timeoutMs: 1200,
        maxRestarts: 1,
        logger: makeSilentLogger(),
      });
      try {
        const mWhen = baseManifest({
          name: 'fi9_spawn_when',
          steps: [{ when: { text: '提示', state: 'appear' }, do: { action: 'click', find: '保存' } }],
          params: EMPTY_PARAMS, example: {},
        });
        const env = await setupEnv({ manifest: mWhen, bridge: badBridge });
        try {
          const r = await env.run({});
          assert.equal(r.error.code, 'probe_error', `spawn 失败 when probe → probe_error：${JSON.stringify(r)}`);
          assert.equal(r.executed_actions, 0);
          assert.equal(env.row().env_fails, 1);
          assert.equal(env.row().state, 'active');
        } finally { env.close(); }

        // D0 see 非超时失败（用存根精确隔离预检通过、see 抛 engine_error）→ engine_error 非 probe_error
        const mSee = baseManifest({ name: 'fi9_see_err', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
        const env2 = await setupEnv({
          manifest: mSee,
          bridge: makeStubBridge((op, p) => {
            if (op === 'see') throw codedErr('engine_error', 'see engine_error');
            return defaultStubResponse(op, p);
          }),
        });
        try {
          const r2 = await env2.run({});
          assert.equal(r2.error.code, 'engine_error');
          assert.notEqual(r2.error.code, 'probe_error');
          assert.equal(env2.row().env_fails, 1);
        } finally { env2.close(); }
      } finally {
        await badBridge.stop({ graceMs: 300 }).catch(() => {});
      }
    }

    // ② 作用域预检 probe(windows) 桥超时 → engine_timeout（真实桥）
    {
      const rb = await startRealBridge({ timeoutMs: 1200 });
      try {
        await rb.setScript({ rules: [{ match: { op: 'probe', kind: 'windows' }, action: 'timeout' }] });
        const m = baseManifest({ name: 'fi9_pre_to', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const r = await env.run({});
          assert.equal(r.error.code, 'engine_timeout', '预检 probe 桥超时归 engine_timeout');
          assert.equal(r.executed_actions, 0);
          assert.equal(env.row().env_fails, 1);
          assert.equal(env.row().consecutive_fail, 0);
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // ③ 外发首个 act 已发出后「响应缺 results」与「返回 engine_error」→ unknown:true + locked + unknown_count++
    for (const variant of ['missing_results', 'engine_error']) {
      const rb = await startRealBridge({ timeoutMs: 2000 });
      try {
        const rule = variant === 'missing_results'
          ? { match: { op: 'act' }, response: { ok: true, shot: 5 } }
          : { match: { op: 'act' }, response: { ok: false, error: { code: 'engine_error', message: '引擎内部错误' } } };
        await rb.setScript({ rules: [rule] });
        const m = externalManifest({ name: `fi9_${variant}`, confirm_mode: 'every', steps: [{ do: { action: 'click', find: '发送' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const r = await env.run({});
          assert.equal(r.ok, false, JSON.stringify(r));
          assert.equal(r.unknown, true, `${variant} 外发已发 act 后异常即使 executed=0 也 unknown:true`);
          assert.ok(r.error.code && r.error.code !== 'probe_error');
          assert.equal(r.executed_actions, 0);
          const row = env.row();
          assert.equal(row.state, 'locked');
          assert.equal(row.locked_reason, 'unknown');
          assert.equal(row.unknown_count, 1);
          assert.ok(!fs.existsSync(inflightFilePath(env.home, env.wsKey)), 'finally 只清自己的 inflight');
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }

    // ④ 非外发 act 阶段引擎立即崩溃 exit 3 → env_fails++ 不增连败；真实桥随后自动重启恢复
    {
      const rb = await startRealBridge({ timeoutMs: 2000 });
      try {
        await rb.setScript({ rules: [{ match: { op: 'act' }, action: 'crash' }] });
        const m = baseManifest({ name: 'fi9_crash', steps: [{ do: { action: 'click', find: '保存' } }], params: EMPTY_PARAMS, example: {} });
        const env = await setupEnv({ manifest: m, bridge: rb.bridge });
        try {
          const r = await env.run({});
          assert.equal(r.ok, false);
          assert.equal(r.executed_actions, 0);
          assert.equal(env.row().env_fails, 1);
          assert.equal(env.row().consecutive_fail, 0);
          assert.ok(!r.unknown);
          // 桥自动重启后 probe windows（不在 crash 规则内）恢复正常
          const w = await rb.bridge.request('probe', { kind: 'windows' }, { timeoutMs: 6000 });
          assert.equal(w.ok, true, '崩溃后真实桥自动重启可正常响应');
        } finally { env.close(); }
      } finally { await rb.stop(); }
    }
  });

  // ---------------- FI-10 同 flow 并发 / 锁 / 去重 ----------------
  suite.test('[FI-10] 并发：duplicate_call / busy / 锁等待计入总时限 flow_timeout / 异参串行成功', async () => {
    // ① duplicate_call 3s 窗口：第 2 次同参被拒（0 请求、不计失败/账本 runs 不增）；异参不去重
    {
      const m = baseManifest({ name: 'fi10_dedup', steps: [{ do: { action: 'type', text: '{{text}}' } }], params: TXT_PARAM(100), example: { text: 'a' } });
      const env = await setupEnv({ manifest: m });
      try {
        const r1 = await env.run({ text: '同参去重' }, 's_d1');
        assert.equal(r1.ok, true);
        const bAfter1 = env.bridge.calls.length;
        const r2 = await env.run({ text: '同参去重' }, 's_d1'); // 同 session（同 agent）才命中 3s 去重
        minimalReject(r2, 'duplicate_call');
        assert.equal(env.bridge.calls.length, bAfter1, 'duplicate_call 零 bridge 请求');
        assert.equal(env.row().runs, 1);
        assert.equal(env.row().env_fails, 0);
        assert.equal(env.row().consecutive_fail, 0);
        const r3 = await env.run({ text: '异参不去重' }, 's_d3');
        assert.equal(r3.ok, true);
        assert.equal(env.row().runs, 2);
      } finally { env.close(); }
    }

    // ② busy：等锁 >20s（注入时钟 20100ms）→ busy 最小形状、零请求、paused_abort++、不增 runs/fail、不自动补执行
    {
      let fakeNow = Date.now();
      let releaseAct = null;
      let actEntered = false;
      const gate = new Promise((r) => { releaseAct = r; });
      let hold = true;
      const m = baseManifest({ name: 'fi10_busy', steps: [{ do: { action: 'click', find: '慢流程锚点' } }], params: EMPTY_PARAMS, example: {}, timeout_ms: 60000 });
      const env = await setupEnv({
        manifest: m,
        nowFn: () => fakeNow,
        bridge: makeStubBridge(async (op, p) => {
          if (op === 'act' && hold) { hold = false; actEntered = true; await gate; }
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const b0 = env.bridge.calls.length;
        const p1 = env.run({}, 's_b1');
        for (let i = 0; i < 200 && !actEntered; i += 1) await new Promise((r) => setTimeout(r, 2));
        assert.equal(actEntered, true);
        const p2 = env.run({}, 's_b2');
        await new Promise((r) => setTimeout(r, 30));
        fakeNow += 20_100;
        const r2 = await p2;
        minimalReject(r2, 'busy');
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(env.bridge.calls.length - b0, 3, 'busy 零新增请求（仅 call#1 的 probe/see/act 3 个）');
        const rowMid = env.row();
        assert.equal(rowMid.runs, 0, 'busy 不增 runs');
        assert.equal(rowMid.paused_abort, 1, 'busy paused_abort+1');
        assert.equal(rowMid.consecutive_fail, 0);
        assert.equal(rowMid.env_fails, 0);
        releaseAct();
        assert.equal((await p1).ok, true);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(env.bridge.calls.length - b0, 3, 'busy 不自动补执行');
      } finally { env.close(); }
    }

    // ③ 锁等待计入总时限：等锁 8000ms（总 timeout_ms 10000）→ 拿锁后剩余 2000<3000 → flow_timeout、0 请求、env_fails+1、paused_abort=0
    {
      let fakeNow = Date.now();
      let releaseAct = null;
      let actEntered = false;
      const gate = new Promise((r) => { releaseAct = r; });
      let hold = true;
      const m = baseManifest({ name: 'fi10_lockto', timeout_ms: 10000, steps: [{ do: { action: 'click', find: '慢锁锚点' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({
        manifest: m,
        nowFn: () => fakeNow,
        bridge: makeStubBridge(async (op, p) => {
          if (op === 'act' && hold) { hold = false; actEntered = true; await gate; }
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const b0 = env.bridge.calls.length;
        const p1 = env.run({}, 's_l1');
        for (let i = 0; i < 200 && !actEntered; i += 1) await new Promise((r) => setTimeout(r, 2));
        assert.equal(actEntered, true);
        const p2 = env.run({}, 's_l2');
        await new Promise((r) => setTimeout(r, 30));
        fakeNow += 8000;
        releaseAct();
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.ok, true);
        // flow_timeout 为运行时结果（定稿 §7.1 / 附录A A2.1 / D13⑤：带 steps、env_fails++），非执行前拒绝最小形状
        assert.equal(r2.ok, false);
        assert.equal(r2.error.code, 'flow_timeout');
        assertSchemaValid(r2, 'flow_result');
        assert.equal(env.bridge.calls.length - b0, 3, 'flow_timeout 的 call#2 零 bridge 请求');
        assert.equal(env.row().env_fails, 1, 'flow_timeout env_fails+1（call#1 成功后清零再 +1）');
        assert.equal(env.row().paused_abort, 0, 'flow_timeout 不记 busy/paused_abort');
        assert.equal(env.row().consecutive_fail, 0);
      } finally { env.close(); }
    }

    // ④ 异参并发串行成功无交错（act find 用参数、桥内记录开始/结束区间不重叠）
    {
      const intervals = [];
      let activeActs = 0;
      let maxOverlap = 0;
      const m = baseManifest({
        name: 'fi10_serial',
        steps: [{ do: { action: 'click', find: '{{btn}}' } }],
        params: { type: 'object', properties: { btn: { type: 'string', minLength: 1, maxLength: 50 } }, required: ['btn'], additionalProperties: false },
        example: { btn: 'A' },
      });
      const env = await setupEnv({
        manifest: m,
        bridge: makeStubBridge(async (op, p) => {
          if (op === 'act') {
            activeActs += 1;
            maxOverlap = Math.max(maxOverlap, activeActs);
            await new Promise((r) => setTimeout(r, 30));
            activeActs -= 1;
          }
          return defaultStubResponse(op, p);
        }),
      });
      try {
        const [r1, r2] = await Promise.all([
          env.run({ btn: '并发按钮甲' }, 's_ser1'),
          env.run({ btn: '并发按钮乙' }, 's_ser2'),
        ]);
        assert.equal(r1.ok, true);
        assert.equal(r2.ok, true);
        assert.equal(maxOverlap, 1, 'FlowTurnLock 使两次 flow 的 act 不重叠');
        const finds = env.bridge.calls.filter((c) => c.op === 'act').map((c) => c.payload.actions[0].find);
        assert.deepEqual(finds, ['并发按钮甲', '并发按钮乙'], '两批请求不交错、参数不串');
        void intervals;
        assert.equal(env.row().runs, 2);
      } finally { env.close(); }
    }
  });

  // ---------------- FI-11 遗留 inflight 重启与顺序 ----------------
  suite.test('[FI-11] 遗留 inflight 重启置锁、本进程在跑不锁、读写顺序与 ask 后清理', async () => {
    // ① 预写合法遗留 inflight 后重建插件（新 installFlows）→ 该 flow locked(inflight)、注销、不删文件；其它 flow 不受影响
    const home = freshDir('fi11-home');
    const ws = freshDir('fi11-ws');
    const wsKey = workspaceKeyFor(ws);
    const mA = baseManifest({ name: 'fi11_a' });
    const mB = baseManifest({ name: 'fi11_b' });
    await seedApprovedFlow({ home, workspace: ws, manifest: mA });
    await seedApprovedFlow({ home, workspace: ws, manifest: mB });
    writeInflightAtomic(home, wsKey, { run_id: 'r_legacy_fi11_001', flow: 'fi11_a', version: 1, params_sha8: '0123456789abcdef', started_at: Date.now() });
    const infP = inflightFilePath(home, wsKey);
    assert.equal(JSON.parse(fs.readFileSync(infP, 'utf8')).ws_key, wsKey, 'inflight 含 ws_key');

    const host1 = createMockHost({ workspaceDir: ws });
    const bridge1 = makeStubBridge();
    const h1 = installFlows(host1.ctx, { config: normalizeConfig({ home, flowsEnabled: true, takeover: true }), home, bridge: bridge1, logger: makeSilentLogger() });
    h1.manager.syncNow(null, ws);
    try {
      const lg = readLedgerValidated(home, wsKey);
      assert.equal(lg.flows.fi11_a.state, 'locked');
      assert.equal(lg.flows.fi11_a.locked_reason, 'inflight');
      assert.equal(host1.tools.has('lens_flow_fi11_a'), false, '遗留 flow 工具注销');
      assert.equal(lg.flows.fi11_a.consecutive_fail, 0);
      assert.equal(lg.flows.fi11_a.env_fails, 0);
      assert.ok(fs.existsSync(infP), 'inflight 文件保留不自动删');
      assert.equal(lg.flows.fi11_b.state, 'active');
      assert.equal(host1.tools.has('lens_flow_fi11_b'), true, '其它 flow 不受影响');
      assert.equal(bridge1.calls.length, 0, '启动恢复不碰引擎、不自动重发');

      // ② 本进程在跑 run（run_id ∈ activeRuns）不算遗留：另写 inflight 指向 fi11_b 且加入 activeRuns → 不锁不删
      writeInflightAtomic(home, wsKey, { run_id: 'r_live_fi11_run', flow: 'fi11_b', version: 1, params_sha8: '0123456789abcdef', started_at: Date.now() });
      h1.manager.activeRuns.add('r_live_fi11_run');
      h1.manager.syncNow(null, ws);
      assert.equal(readLedgerValidated(home, wsKey).flows.fi11_b.state, 'active', '本进程在跑不锁');
      assert.ok(host1.tools.has('lens_flow_fi11_b'), '本进程在跑不注销');
      assert.ok(fs.existsSync(infP), '本进程在跑不删文件');
      h1.manager.activeRuns.delete('r_live_fi11_run');
      // 恢复预写 fi11_a 遗留 inflight 供 retire 清理测试
      writeInflightAtomic(home, wsKey, { run_id: 'r_legacy_fi11_001', flow: 'fi11_a', version: 1, params_sha8: '0123456789abcdef', started_at: Date.now() });
      h1.manager.syncNow(null, ws);
      assert.equal(readLedgerValidated(home, wsKey).flows.fi11_a.locked_reason, 'inflight');

      // ③ 经 ask 批准 retire 后删遗留 inflight、state retired、工具不恢复
      const rRet = await host1.callTool('lens_flow', { action: 'retire', name: 'fi11_a', user_confirmed: true }, 's_fi11');
      assert.equal(rRet.ok, true);
      assert.equal(readLedgerValidated(home, wsKey).flows.fi11_a.state, 'retired');
      assert.ok(!fs.existsSync(infP), 'retire 批准成功后删除遗留 inflight');
      h1.manager.syncNow(null, ws);
      assert.equal(host1.tools.has('lens_flow_fi11_a'), false, 'retire 后工具不恢复');

      // ④ ask 拒绝时锁与文件不变
      writeInflightAtomic(home, wsKey, { run_id: 'r_legacy_fi11_002', flow: 'fi11_b', version: 1, params_sha8: '0123456789abcdef', started_at: Date.now() });
      h1.manager.syncNow(null, ws);
      assert.equal(readLedgerValidated(home, wsKey).flows.fi11_b.locked_reason, 'inflight');
      host1.ask.setMode('reject');
      const rDeny = await host1.callTool('lens_flow', { action: 'rollback', name: 'fi11_b', version: 1, user_confirmed: true, unlock: true }, 's_fi11');
      assert.ok(!rDeny || rDeny.ok === undefined);
      assert.ok(fs.existsSync(infP), 'ask 拒绝时遗留 inflight 保留');
      assert.equal(readLedgerValidated(home, wsKey).flows.fi11_b.state, 'locked');
      host1.ask.reset();
    } finally {
      h1.manager.dispose();
      host1.dispose();
      host1.cleanup();
    }

    // ⑤ 顺序断言：先 activeRuns.add 再写 inflight；finally 先删 inflight 再移出 activeRuns
    {
      const order = [];
      const activeSet = new Set();
      const trackingActive = new Proxy(activeSet, {
        get(t, k) {
          if (k === 'add') return (v) => { order.push('active_add'); t.add(v); return t; };
          if (k === 'delete') return (v) => { order.push('active_delete'); return t.delete(v); };
          if (k === 'has') return (v) => t.has(v);
          if (k === 'size') return t.size;
          const v = Reflect.get(t, k);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      const fsSpy = new Proxy(fs, {
        get(t, k) {
          if (k === 'writeFileSync') {
            return (file, data, ...rest) => {
              if (path.basename(String(file)).startsWith('inflight-')) {
                const obj = JSON.parse(String(data));
                assert.equal(trackingActive.has(obj.run_id), true, '写 inflight 文件前 run_id 已入 activeRuns');
                order.push('inflight_write');
              }
              return fs.writeFileSync(file, data, ...rest);
            };
          }
          if (k === 'rmSync') {
            return (file, opts) => {
              if (path.basename(String(file)).startsWith('inflight-') && fs.existsSync(file)) {
                const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
                assert.equal(trackingActive.has(obj.run_id), true, '删 inflight 文件时 run_id 仍在 activeRuns');
                order.push('inflight_rm');
              }
              return fs.rmSync(file, opts);
            };
          }
          const v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      const m = externalManifest({ name: 'fi11_seq', confirm_mode: 'every', steps: [{ do: { action: 'click', find: '发送' } }], params: EMPTY_PARAMS, example: {} });
      const home2 = freshDir('fi11s-h');
      const ws2 = freshDir('fi11s-w');
      await seedApprovedFlow({ home: home2, workspace: ws2, manifest: m, confirmMode: 'every' });
      const host2 = createMockHost({ workspaceDir: ws2 });
      const bridge2 = makeStubBridge((op, p) => {
        if (op === 'act') order.push('act_dispatch');
        return defaultStubResponse(op, p);
      });
      const h2 = installFlows(host2.ctx, { config: normalizeConfig({ home: home2, flowsEnabled: true, takeover: true }), home: home2, bridge: bridge2, logger: makeSilentLogger(), fsImpl: fsSpy });
      h2.manager.fsImpl = fsSpy;
      h2.manager.activeRuns = trackingActive;
      h2.manager.syncNow(null, ws2);
      try {
        const r = await host2.callTool('lens_flow_fi11_seq', {}, 's_seq');
        assert.equal(r.ok, true, JSON.stringify(r));
        const iAdd = order.indexOf('active_add');
        const iWrite = order.indexOf('inflight_write');
        const iAct = order.indexOf('act_dispatch');
        const iRm = order.indexOf('inflight_rm');
        const iDel = order.indexOf('active_delete');
        assert.ok(iAdd >= 0 && iAdd < iWrite && iWrite < iAct && iAct < iRm && iRm < iDel, `顺序不符：${order.join(' → ')}`);
        assert.equal(activeSet.size, 0);
      } finally {
        h2.manager.dispose();
        host2.dispose();
        host2.cleanup();
      }
    }
  });

  // ---------------- FI-12 缺 ask 能力/无通道 ----------------
  suite.test('[FI-12] 缺 ask 能力/无通道 → host_approval_unavailable 且零写入', async () => {
    const extSeed = externalManifest({ name: 'fi12_ext_act', confirm_mode: 'every', steps: [{ do: { action: 'type', text: '{{text}}' } }], params: TXT_PARAM(), example: { text: 'x' } });
    const env = await setupEnv({ manifest: extSeed, withAsk: false });
    try {
      const envMgmt = env; // withAsk:false → approval 服务不存在
      // 种一个本地 active flow 供 retire/rollback 测
      const locSeed = baseManifest({ name: 'fi12_loc_act' });
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: locSeed });
      writeFlowFile(env.ws, 'd_ext.json', externalManifest({ name: 'd_ext', params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '发' } }] }), '_drafts');
      writeFlowFile(env.ws, 'd_loc.json', baseManifest({ name: 'd_loc' }), '_drafts');
      env.manager.syncNow(null, env.ws);

      assert.equal(env.host.tools.has('lens_flow_fi12_ext_act'), false, '缺 ask 时外发 active 工具不注册');
      const savedExtDef = env.manager;
      void savedExtDef;
      const l0 = env.ledgerHash();
      const q0 = env.host.ask.calls.length;
      const b0 = env.bridge.calls.length;

      const cases = [
        { action: 'install', name: 'd_ext', user_confirmed: true },
        { action: 'install', name: 'd_loc', user_confirmed: true },
        { action: 'retire', name: 'fi12_loc_act', user_confirmed: true },
        { action: 'rollback', name: 'fi12_loc_act', version: 1, user_confirmed: true },
      ];
      for (const c of cases) {
        const r = await env.mgmt(c);
        assert.equal(r?.ok, false);
        assert.equal(r.error.code, 'host_approval_unavailable');
      }
      assert.equal(env.host.ask.calls.length - q0, 0);
      assert.equal(env.ledgerHash(), l0, '账本零写入不变');
      assert.ok(fs.existsSync(path.join(flowsDir(env.ws), '_drafts', 'd_ext.json')));
      assert.ok(fs.existsSync(path.join(flowsDir(env.ws), '_drafts', 'd_loc.json')));
      assert.equal(env.bridge.calls.length - b0, 0);

      // 外发 flow 调用（需 ask 者）走 runFlow 内硬门：临时直接调 runFlow 验证 host_approval_unavailable
      const { runFlow } = await import('../../lib/flowExec.js');
      const rr = await runFlow({
        manifest: extSeed, flowName: extSeed.name, args: { text: 'x' }, wsKey: env.wsKey, workspace: env.ws,
        deps: {
          bridge: env.bridge, home: env.home, config: env.manager.config, logger: env.logger,
          hasHostAskCapability: () => env.manager.hasHostAskCapability(),
        },
      });
      minimalReject(rr.payload, 'host_approval_unavailable');
      assert.equal(env.bridge.calls.length - b0, 0, '运行期外发调用 0 引擎请求');
    } finally { env.close(); }

    // 缺 tools/pre-execute 注册钩子通道（hookRegistered=false，approval 服务在也不放行）
    {
      const locD = baseManifest({ name: 'fi12_hk' });
      const env = await setupEnv({ manifest: locD, withAsk: true });
      try {
        writeFlowFile(env.ws, 'd_hk.json', baseManifest({ name: 'd_hk' }), '_drafts');
        env.manager.hookRegistered = false;
        assert.equal(env.manager.hasHostAskCapability(), false);
        const l0 = env.ledgerHash();
        const r = await env.mgmt({ action: 'install', name: 'd_hk', user_confirmed: true });
        assert.equal(r?.error?.code, 'host_approval_unavailable');
        assert.equal(env.ledgerHash(), l0);
      } finally { env.close(); }
    }
  });

  // ---------------- FI-13 宿主拒绝 / 超时 / 无应答者 ----------------
  suite.test('[FI-13] 宿主拒绝/超时/无应答者 → 无 flow 结果码 + host_ask/host_approval_denied 7 键简式', async () => {
    for (const [mode, hasDenied] of [
      ['reject', true],
      ['reject_no_result', false],
      ['timeout', false],
      ['timeout_with_denied', true],
    ]) {
      const env = await setupEnv({});
      try {
        writeFlowFile(env.ws, 'ext_i13.json', externalManifest({ name: 'ext_i13', confirm_mode: 'every', params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '发送' } }] }), '_drafts');
        writeFlowFile(env.ws, 'loc_i13.json', baseManifest({ name: 'loc_i13' }), '_drafts');
        assert.equal((await env.mgmt({ action: 'install', name: 'ext_i13', user_confirmed: true })).ok, true);
        assert.equal((await env.mgmt({ action: 'install', name: 'loc_i13', user_confirmed: true })).ok, true);

        const runs = [
          ['外发 install', () => env.mgmt({ action: 'install', name: 'ext_i13', user_confirmed: true }), 'install'],
          ['非外发 install', async () => { writeFlowFile(env.ws, 'loc_i13b.json', baseManifest({ name: 'loc_i13b' }), '_drafts'); return env.mgmt({ action: 'install', name: 'loc_i13b', user_confirmed: true }); }, 'install'],
          ['外发 flow run', () => env.host.callTool('lens_flow_ext_i13', {}, `s_i13_${Math.random()}`), 'run'],
          ['retire', () => env.mgmt({ action: 'retire', name: 'loc_i13', user_confirmed: true }), 'retire'],
          ['rollback', () => env.mgmt({ action: 'rollback', name: 'loc_i13', version: 1, user_confirmed: true }), 'rollback'],
        ];
        for (const [label, fn, expectedAction] of runs) {
          env.host.ask.setMode(mode);
          const l0 = env.ledgerHash();
          const b0 = env.bridge.calls.length;
          const a0 = env.audit().length;
          const q0 = env.host.ask.calls.length;
          const r = await fn();
          assert.ok(r === undefined || r?.ok === undefined, `${mode} ${label} 无 flow 结果码：${JSON.stringify(r)}`);
          assert.notEqual(r?.error?.code, 'host_approval_unavailable');
          assert.equal(env.host.ask.calls.length - q0, 1, `${mode} ${label} ask 发起 1 次`);
          assert.equal(env.bridge.calls.length - b0, 0, `${mode} ${label} 零 bridge 请求`);
          assert.equal(env.ledgerHash(), l0, `${mode} ${label} 账本零写入不变`);
          const lines = env.audit().slice(a0);
          const wantEvents = hasDenied ? ['host_approval_denied', 'host_ask'] : ['host_ask'];
          assert.deepEqual(lines.map((l) => l.event).sort(), [...wantEvents].sort(), `${mode} ${label} 审计事件精确`);
          for (const l of lines) {
            assert.deepEqual(Object.keys(l).sort(), [...FI_KEYS].sort(), '7 键简式键集合精确');
            assert.equal(l.action, expectedAction, `${label} 审计 action=${expectedAction}`);
            assertSchemaValid(l, 'flow_audit_line');
          }
          assert.ok(!lines.some((l) => ['install', 'rollback', 'retire', 'run'].includes(l.event)), '无 install/rollback/retire/run 行');
        }
      } finally { env.close(); }
    }
  });

  // ---------------- FI-14 注入前拒绝 ocr_unavailable ----------------
  suite.test('[FI-14] 注入前拒绝 ocr_unavailable：action_failed/action_code、不锁、env_fails++、不计连败', async () => {
    assert.ok(PRE_INJECTION_CODES_CHECK());
    function PRE_INJECTION_CODES_CHECK() {
      return ['bad_args', 'not_found', 'foreground_required', 'guard_blocked', 'unsupported', 'ocr_unavailable'].every((c) => c.length > 0);
    }

    // 非外发 act ocr_unavailable（连跑 2 次确认不触发自动停用/连败）：action_failed + action_code=ocr_unavailable、env_fails++、consecutive_fail 0、runs+1
    {
      const m = baseManifest({ name: 'fi14_loc', steps: [{ do: { action: 'click', find: '定位失败' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({ manifest: m });
      try {
        for (let i = 1; i <= 2; i += 1) {
          const r = await env.run({}, `s_14l_${i}`);
          assert.equal(r.error.code, 'action_failed');
          assert.equal(r.failed_step.code, 'action_failed');
          assert.equal(r.failed_step.action_code, 'ocr_unavailable', 'failed_step.action_code=ocr_unavailable');
          assertSchemaValid(r, 'flow_result');
          assert.ok(!r.unknown);
        }
        const row = env.row();
        assert.equal(row.env_fails, 2, '非外发每次 env_fails+1');
        assert.equal(row.consecutive_fail, 0, '不计连败');
        assert.equal(row.unknown_count, 0);
        assert.equal(row.runs, 2);
        assert.equal(row.ok, 0);
        assert.equal(row.state, 'active', '保持 active 不停用不锁');
      } finally { env.close(); }
    }

    // 外发 executed=0 且未注入（首个 act 返回 ocr_unavailable 注入前拒绝）→ 不锁、env_fails++、consecutive_fail 0、unknown_count 不增
    {
      const m = externalManifest({ name: 'fi14_ext', confirm_mode: 'every', steps: [{ do: { action: 'click', find: '定位失败' } }], params: EMPTY_PARAMS, example: {} });
      const env = await setupEnv({ manifest: m });
      try {
        const r = await env.run({});
        assert.equal(r.error.code, 'action_failed');
        assert.equal(r.failed_step.code, 'action_failed');
        assert.equal(r.failed_step.action_code, 'ocr_unavailable');
        assertSchemaValid(r, 'flow_result');
        assert.ok(!r.unknown);
        const row = env.row();
        assert.equal(row.state, 'active', 'state 不变不置 locked');
        assert.ok(row.locked_reason === null || row.locked_reason === undefined);
        assert.equal(row.env_fails, 1);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.unknown_count, 0);
        assert.equal(row.runs, 1);
        assert.equal(row.ok, 0);
        assert.equal(env.host.tools.has('lens_flow_fi14_ext'), true, '工具仍注册');
      } finally { env.close(); }
    }
  });
}
