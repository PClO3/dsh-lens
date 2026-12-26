// 附录 B · E 生命周期/修复（E01–E14，共 14 例）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createMockHost } from '../mock-host.mjs';
import { normalizeConfig } from '../../lib/config.js';
import { sha256Hex, sha256Hex16, workspaceKeyFor } from '../../lib/flowSchema.js';
import {
  readLedger,
  writeLedgerAtomic,
  ledgerFilePath,
  inflightFilePath,
  auditFilePath,
  appendAudit,
  reduce,
  settleNextState,
  pickStrictestState,
  DAY_MS,
} from '../../lib/flowLedger.js';
import { installFlows } from '../../lib/flows.js';
import {
  baseManifest,
  freshDir,
  writeFlowFile,
  makeStubBridge,
  defaultStubResponse,
  makeSilentLogger,
  seedApprovedFlow,
  assertSchemaValid,
  readAuditLines,
  readLedgerValidated,
  edgeWindow,
  notepadWindow,
} from './harness.mjs';

function timeoutErr(msg = 'bridge timeout') {
  const e = new Error(msg);
  e.code = 'timeout';
  return e;
}

function codedErr(code, msg) {
  const e = new Error(msg ?? code);
  e.code = code;
  return e;
}

export async function makeEnv({
  manifest, bridgeHandler, cfg = {}, nowFn, home = null, ws = null, seed = {}, skipSync = false,
}) {
  home = home ?? freshDir('e-home');
  ws = ws ?? freshDir('e-ws');
  const m = typeof manifest === 'function' ? manifest() : manifest;
  const seedInfo = await seedApprovedFlow({
    home,
    workspace: ws,
    manifest: m,
    now: nowFn ? nowFn() : Date.now(),
    confirmMode: m.risk === 'external_effect' ? (m.confirm_mode ?? 'every') : null,
    confirmFirstN: m.confirm_first_n ?? null,
    ...seed,
  });
  const host = createMockHost({ workspaceDir: ws });
  const bridge = makeStubBridge(bridgeHandler);
  const config = normalizeConfig({ home, flowsEnabled: true, takeover: true, ...cfg });
  const logger = makeSilentLogger();
  const handle = installFlows(host.ctx, {
    config,
    home,
    bridge,
    logger,
    ...(nowFn ? { now: nowFn } : {}),
  });
  if (nowFn) handle.manager.now = nowFn;
  if (!skipSync) handle.manager.syncNow(null, ws);
  return {
    home, ws, wsKey: workspaceKeyFor(ws), host, bridge, config, logger, handle, seed: seedInfo, m,
    close() { host.dispose(); },
    ledger() { return readLedgerValidated(home, workspaceKeyFor(ws)); },
    row(name = m.name) { return readLedgerValidated(home, workspaceKeyFor(ws)).flows[name] ?? null; },
    audit() { return readAuditLines(home, workspaceKeyFor(ws)); },
    runFlow(args = {}, sessionId = 's_e', extra = {}) {
      return host.callTool(`lens_flow_${m.name}`, args, sessionId, extra);
    },
  };
}

function flowArgs(extraProps, extraExample) {
  return {
    type: 'object',
    properties: extraProps,
    required: Object.keys(extraProps),
    additionalProperties: false,
    ...(extraExample ?? {}),
  };
}

function assertMinimalReject(res, code) {
  assert.equal(res?.ok, false, `期望失败：${JSON.stringify(res)}`);
  assert.equal(res.error?.code, code, `期望码 ${code}，实际 ${JSON.stringify(res.error)}`);
  assert.equal('steps' in res, false, '执行前拒绝最小形状无 steps');
  assert.equal('failed_step' in res, false, '执行前拒绝最小形状无 failed_step');
  assert.equal('post' in res, false, '执行前拒绝最小形状无 post');
  assertSchemaValid(res, 'flow_result');
}

export function registerGroupE(suite) {
  suite.group('E');

  suite.test('[E01] 连败 3 → disabled_failed + 注销 + fallback_hint', async () => {
    const manifest = baseManifest({
      name: 'drop3',
      description: '把参数文字点进目标按钮；用于连败停用测试；不提交真实表单',
      example: { target: '按钮A' },
      params: flowArgs({ target: { type: 'string', minLength: 1, maxLength: 100 } }),
      steps: [{ do: { action: 'click', find: '{{target}}' } }, { do: { action: 'click', find: '确定' } }],
    });
    let actCount = 0;
    const env = await makeEnv({
      manifest,
      bridgeHandler: (op, payload) => {
        if (op === 'act') {
          actCount += 1;
          const f = payload.actions?.[0]?.find;
          if (typeof f === 'string' && f.startsWith('missing')) {
            return { ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'not_found', message: `未找到「${f}」` } }] };
          }
        }
        return defaultStubResponse(op, payload);
      },
    });
    try {
      assert.equal(env.host.tools.has('lens_flow_drop3'), true);
      const r1 = await env.runFlow({ target: 'missing_a' });
      assert.equal(r1.ok, false);
      assert.equal(r1.error.code, 'action_failed');
      assert.equal(r1.failed_step.code, 'action_failed');
      assert.equal(r1.failed_step.action_code, 'not_found');
      assertSchemaValid(r1, 'flow_result');
      assert.equal(env.row().consecutive_fail, 1);
      assert.equal(env.row().state, 'active');
      assert.equal(env.host.tools.has('lens_flow_drop3'), true);
      assert.equal(r1.fallback_hint, undefined);
      assert.equal(env.row().env_fails, 0);

      const r2 = await env.runFlow({ target: 'missing_b' });
      assert.equal(r2.ok, false);
      assert.equal(r2.error.code, 'action_failed');
      assert.equal(env.row().consecutive_fail, 2);
      assert.equal(env.row().state, 'active');
      assert.equal(env.host.tools.has('lens_flow_drop3'), true);
      assert.equal(r2.fallback_hint, undefined);

      const r3 = await env.runFlow({ target: 'missing_c' });
      assert.equal(r3.ok, false);
      assert.equal(r3.error.code, 'action_failed');
      assertSchemaValid(r3, 'flow_result');
      const row = env.row();
      assert.equal(row.consecutive_fail, 3);
      assert.equal(row.state, 'disabled_failed');
      assert.ok(row.last_error && row.last_error.code === 'action_failed' && row.last_error.step === 1 && Number.isInteger(row.last_error.at));
      assert.equal(env.host.tools.has('lens_flow_drop3'), false, '第 3 次后工具注销');
      assert.equal(fs.existsSync(env.seed.filePath), true, '清单保留');
      assert.equal(fs.existsSync(path.join(env.ws, '.lens', 'flows', '_history', 'drop3@v1.json')), true, '_history 保留');
      assert.equal(row.env_fails, 0, '不计 env_fails');
      assert.equal(actCount, 3, '每次 act 1 次不重试（3 次调用共 3 次 act）');

      const hint = r3.fallback_hint;
      assert.ok(typeof hint === 'string' && hint.length > 0, '第 3 次带 fallback_hint');
      assert.ok(hint.includes('流程 drop3 已连续 3 次失败（最近：'), hint);
      assert.ok(hint.includes('action_failed') && hint.includes('step 1'), hint);
      assert.ok(hint.includes('已自动停用') && hint.includes('lens_act'), hint);
      assert.ok(hint.includes('draft') && hint.includes('drop3') && hint.includes('scenario'), hint);
      assert.ok(hint.includes('_history') && hint.includes('rollback') && hint.includes('install'), hint);

      const autoDis = env.audit().filter((l) => l.event === 'auto_disable');
      assert.equal(autoDis.length, 1, '审计恰 1 行 auto_disable');
      assert.equal(autoDis[0].error_code, 'action_failed');
    } finally {
      env.close();
    }
  });

  suite.test('[E02] 只计流程自身失败：2 败 + 1 中止 → 连败 2 不停 + 成功清零', async () => {
    const manifest = baseManifest({
      name: 'counted',
      params: flowArgs({ target: { type: 'string', minLength: 1, maxLength: 100 } }),
      example: { target: '保存' },
      steps: [{ do: { action: 'click', find: '{{target}}' } }, { do: { action: 'click', find: '确定' } }],
    });
    const controller = new AbortController();
    let abortOnNextAct = false;
    const env = await makeEnv({
      manifest,
      bridgeHandler: (op, payload) => {
        if (op === 'act') {
          const f = payload.actions?.[0]?.find;
          if (typeof f === 'string' && f.startsWith('missing')) {
            return { ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'not_found', message: '未找到' } }] };
          }
          const res = defaultStubResponse(op, payload);
          if (abortOnNextAct) {
            abortOnNextAct = false;
            controller.abort();
          }
          return res;
        }
        return defaultStubResponse(op, payload);
      },
    });
    try {
      await env.runFlow({ target: 'missing_1' });
      await env.runFlow({ target: 'missing_2' });
      let row = env.row();
      assert.equal(row.consecutive_fail, 2);
      assert.equal(row.state, 'active');
      assert.equal(env.host.tools.has('lens_flow_counted'), true);

      // ② 运行中取消（第 1 步 act 完成后触发 abort）
      abortOnNextAct = true;
      const rAbort = await env.runFlow({ target: '保存' }, 's_e', { signal: controller.signal });
      assert.equal(rAbort.ok, false);
      assert.equal(rAbort.error.code, 'user_paused');
      assert.equal(rAbort.error.detail?.reason, 'cancelled');
      assertSchemaValid(rAbort, 'flow_result');
      row = env.row();
      assert.equal(row.consecutive_fail, 2, '中止不增连败');
      assert.equal(row.paused_abort, 1, 'paused_abort +1');
      assert.equal(row.state, 'active');
      assert.equal(env.host.tools.has('lens_flow_counted'), true);

      // ③ env 类失败 guard_blocked
      const rEnv = await env.runFlow({ target: '顶层失败' });
      assert.equal(rEnv.ok, false);
      assert.equal(rEnv.error.code, 'action_failed');
      assert.equal(rEnv.failed_step.action_code, 'guard_blocked');
      row = env.row();
      assert.equal(row.env_fails, 1, 'env_fails = 1');
      assert.equal(row.consecutive_fail, 2, 'env 类不增连败');
      assert.equal(row.state, 'active');

      // ④ 成功清零
      const rOk = await env.runFlow({ target: '保存_OK_1' });
      assert.equal(rOk.ok, true, JSON.stringify(rOk));
      row = env.row();
      assert.equal(row.consecutive_fail, 0);
      assert.equal(row.consecutive_gate_block, 0);
      assert.equal(row.env_fails, 0);
      assert.ok(Number.isFinite(row.last_ok_at));
      assert.equal(row.ok, 1);
      assert.equal(row.runs, 5, '5 次进入执行器并得到运行时结果（runs=5）');
      assert.equal(row.fail, row.runs - row.ok);
      assert.equal(env.host.tools.has('lens_flow_counted'), true);
      const rAgain = await env.runFlow({ target: '保存_OK_2' });
      assert.equal(rAgain.ok, true, '工具仍可再次调用成功');
    } finally {
      env.close();
    }
  });

  suite.test('[E03] scope_* 不计连败、计 env_fails/gate_block（runs/ok/fail 口径 R-36）', async () => {
    let mode = 'normal';
    let probeWinCalls = 0;
    const manifest = baseManifest({
      name: 'scoped2',
      params: { type: 'object', properties: {}, required: [], additionalProperties: false },
      example: {},
      steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }],
    });
    const env = await makeEnv({
      manifest,
      bridgeHandler: (op, payload) => {
        if (op === 'probe' && payload.kind === 'windows') {
          probeWinCalls += 1;
          if (mode === 'scope_not_found') {
            return { ok: true, windows: [notepadWindow({ foreground: true })], count: 1 };
          }
          if (mode === 'scope_not_foreground') {
            return { ok: true, windows: [edgeWindow({ foreground: false }), notepadWindow({ foreground: true })], count: 2 };
          }
          if (mode === 'scope_mismatch') {
            if (probeWinCalls === 1) return { ok: true, windows: [edgeWindow({ hwnd: 199406, foreground: true })], count: 1 };
            return { ok: true, windows: [edgeWindow({ hwnd: 200002, foreground: true }), notepadWindow({ foreground: false })], count: 2 };
          }
        }
        return defaultStubResponse(op, payload);
      },
    });
    try {
      let actBefore = env.bridge.calls.filter((c) => c.op === 'act').length;
      mode = 'scope_not_found';
      probeWinCalls = 0;
      const r1 = await env.runFlow({}, 's_e3');
      assert.equal(r1.error?.code, 'scope_not_found');
      assert.equal(r1.failed_step.code, 'scope_not_found');
      assert.equal(r1.failed_step.i, 1);
      assert.equal(r1.steps[1].status, 'not_run');
      assertSchemaValid(r1, 'flow_result');
      assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length - actBefore, 0, 'scope_not_found 零 act');

      actBefore = env.bridge.calls.filter((c) => c.op === 'act').length;
      mode = 'scope_not_foreground';
      probeWinCalls = 0;
      const r2 = await env.runFlow({}, 's_e3');
      assert.equal(r2.error?.code, 'scope_not_foreground');
      assert.equal(r2.failed_step.code, 'scope_not_foreground');
      assert.equal(r2.steps[1].status, 'not_run');
      assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length - actBefore, 0, 'scope_not_foreground 零 act');

      actBefore = env.bridge.calls.filter((c) => c.op === 'act').length;
      mode = 'scope_mismatch';
      probeWinCalls = 0;
      const r3 = await env.runFlow({}, 's_e3');
      assert.equal(r3.error?.code, 'scope_mismatch');
      assert.equal(r3.failed_step.code, 'scope_mismatch');
      assert.equal(r3.failed_step.i, 2);
      assert.equal(r3.executed_actions, 1);
      assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length - actBefore, 1, 'scope_mismatch 仅第 1 步 1 次 act');

      let row = env.row();
      assert.equal(row.consecutive_fail, 0);
      assert.equal(row.env_fails, 3);
      assert.equal(row.gate_block, 3);
      assert.equal(row.consecutive_gate_block, 3);
      assert.equal(row.runs, 3);
      assert.equal(row.ok, 0);
      assert.equal(row.fail, 3, 'fail = runs - ok = 3');
      assert.equal(row.state, 'active', '非外发不因 gate 3 stale');

      // legacy_notify 型账本不变量（gate_block=3 也必须 fail = runs - ok = 3）
      assert.equal(row.gate_block, 3);
      assert.equal(row.fail, row.runs - row.ok);
      const reducedLegacy = reduce({ ...row, state: 'active' }, { type: 'run_scope_block', code: 'scope_not_found', step: 1 }, Date.now(), {});
      assert.equal(reducedLegacy.runs, 4);
      assert.equal(reducedLegacy.ok, 0);
      assert.equal(reducedLegacy.fail, 4);
      assert.equal(reducedLegacy.fail, reducedLegacy.runs - reducedLegacy.ok);

      mode = 'normal';
      probeWinCalls = 0;
      const r4 = await env.runFlow({}, 's_e3');
      assert.equal(r4.ok, true, JSON.stringify(r4));
      row = env.row();
      assert.equal(row.runs, 4);
      assert.equal(row.ok, 1);
      assert.equal(row.fail, 3);
      assert.equal(row.consecutive_gate_block, 0);
      assert.equal(row.env_fails, 0);
      assert.equal(row.gate_block, 3, 'gate_block 累计不清');
      assert.equal(row.consecutive_fail, 0);
      assert.equal(row.state, 'active');
    } finally {
      env.close();
    }
  });

  suite.test('[E04] env_fails 连 5 → unstable 不停用（连续语义）', async () => {
    let envFail = true;
    const manifest = baseManifest({
      name: 'envy',
      params: flowArgs({ target: { type: 'string', minLength: 1, maxLength: 100 } }),
      example: { target: '按钮' },
      steps: [{ do: { action: 'click', find: '{{target}}' } }],
    });
    const env = await makeEnv({
      manifest,
      bridgeHandler: (op, payload) => {
        if (op === 'act' && envFail) {
          return {
            ok: false,
            results: [{ index: 0, action: 'click', ok: false, refused: true, error: { code: 'guard_blocked', message: '护栏拒绝' } }],
          };
        }
        return defaultStubResponse(op, payload);
      },
    });
    try {
      for (let i = 1; i <= 5; i += 1) {
        envFail = true;
        const r = await env.runFlow({ target: `锚点_${i}` });
        assert.equal(r.ok, false);
        assert.equal(r.error.code, 'action_failed');
        assert.equal(r.failed_step.action_code, 'guard_blocked');
        const row = env.row();
        assert.equal(row.env_fails, i, `第 ${i} 次 env_fails=${i}`);
        assert.equal(row.consecutive_fail, 0, 'consecutive_fail 始终 0');
        assert.equal(row.runs, i);
        assert.equal(row.ok, 0);
        assert.equal(row.fail, i);
        assert.equal(row.state, 'active');
        assert.equal(env.host.tools.has('lens_flow_envy'), true);
      }
      const st5 = await env.host.callTool('lens_flow', { action: 'status' }, 's_e4');
      const item5 = st5.flows.active.find((f) => f.name === 'envy');
      assert.ok(item5 && item5.unstable === true, '第 5 次后 status 标 unstable 标签且仍在 active 组');
      assert.ok(item5.note && /unstable|scenario|环境/.test(item5.note), '含环境/scenario 提示');
      assert.equal(item5.state, 'active', 'unstable 不是 state');
      assert.equal(env.row().state, 'active');

      envFail = false;
      const r6 = await env.runFlow({ target: '恢复成功' });
      assert.equal(r6.ok, true);
      let row = env.row();
      assert.equal(row.env_fails, 0);
      assert.equal(row.runs, 6);
      assert.equal(row.ok, 1);
      assert.equal(row.fail, 5);
      const st6 = await env.host.callTool('lens_flow', { action: 'status' }, 's_e4');
      const item6 = st6.flows.active.find((f) => f.name === 'envy');
      assert.equal(item6.unstable, false, '成功后 unstable 消失');

      // ③ 连续语义：3 env 失败 + 1 成功 + 4 env 失败 → env_fails=4 不 unstable
      envFail = true;
      for (let i = 0; i < 3; i += 1) await env.runFlow({ target: `a_${i}` });
      assert.equal(env.row().env_fails, 3);
      envFail = false;
      await env.runFlow({ target: 's_mid' });
      assert.equal(env.row().env_fails, 0);
      envFail = true;
      for (let i = 0; i < 4; i += 1) await env.runFlow({ target: `b_${i}` });
      row = env.row();
      assert.equal(row.env_fails, 4, '成功清零后重新累计到 4');
      assert.equal(row.state, 'active');
      assert.equal(env.host.tools.has('lens_flow_envy'), true);
      const stEnd = await env.host.callTool('lens_flow', { action: 'status' }, 's_e4');
      assert.equal(stEnd.flows.active.find((f) => f.name === 'envy').unstable, false);
    } finally {
      env.close();
    }
  });

  suite.test('[E05] 外发 gate 连 3 → stale（stale_reason=gate_block）与对照', async () => {
    let gateMode = true;
    const bridgeHandler = (op, payload) => {
      if (op === 'probe' && payload.kind === 'windows' && gateMode) {
        return { ok: true, windows: [edgeWindow({ foreground: false }), notepadWindow({ foreground: true })], count: 2 };
      }
      return defaultStubResponse(op, payload);
    };
    const mkManifest = () => baseManifest({
      name: 'ext_gate',
      risk: 'external_effect',
      confirm_mode: 'every',
      scenario: { process: 'msedge', title_contains: '选课系统' },
      params: { type: 'object', properties: {}, required: [], additionalProperties: false },
      example: {},
      steps: [{ do: { action: 'click', find: '保存' } }],
    });

    // 主路径：连 3 → stale
    {
      const env = await makeEnv({ manifest: mkManifest(), bridgeHandler });
      try {
        for (let i = 1; i <= 3; i += 1) {
          const r = await env.runFlow({}, 's_e5');
          assert.equal(r.ok, false);
          assert.equal(r.error.code, 'scope_not_foreground');
          assert.equal(r.executed_actions, 0);
          assert.ok(!r.unknown, 'executed=0 不属 unknown');
          assertSchemaValid(r, 'flow_result');
          const row = env.row();
          assert.equal(row.consecutive_gate_block, i);
          assert.equal(row.gate_block, i);
          assert.equal(row.env_fails, i);
          assert.equal(row.consecutive_fail, 0);
          assert.equal(row.runs, i);
          assert.equal(row.ok, 0);
          assert.equal(row.fail, i);
          if (i < 3) {
            assert.equal(row.state, 'active');
            assert.equal(env.host.tools.has('lens_flow_ext_gate'), true);
          }
        }
        const row = env.row();
        assert.equal(row.state, 'stale');
        assert.equal(row.stale_reason, 'gate_block');
        assert.equal(row.locked_reason, undefined);
        assert.equal(row.unknown_count, 0);
        assert.equal(env.host.tools.has('lens_flow_ext_gate'), false, 'stale 后工具注销');
        assert.equal(fs.existsSync(env.seed.filePath), true);
        const st = await env.host.callTool('lens_flow', { action: 'status' }, 's_e5');
        const sItem = st.flows.stale.find((f) => f.name === 'ext_gate');
        assert.ok(sItem && sItem.stale_reason === 'gate_block');
        assert.ok(sItem.hint && sItem.hint.includes('install') && sItem.hint.includes('就地重新审批'));
        const runAudits = env.audit().filter((l) => l.event === 'run');
        assert.equal(runAudits.length, 3);
        assert.ok(runAudits.every((l) => l.outcome === 'scope_not_foreground'));
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 0, '全程零键鼠 act');
      } finally {
        env.close();
      }
    }

    // 对照：gate → 成功 → 2 gate → consecutive_gate_block 只到 2，不 stale
    {
      let fakeNow = Date.now();
      const env = await makeEnv({ manifest: mkManifest(), bridgeHandler, nowFn: () => fakeNow });
      try {
        gateMode = true;
        await env.runFlow({}, 's_e5b');
        assert.equal(env.row().consecutive_gate_block, 1);
        fakeNow += 4000;
        gateMode = false;
        const rOk = await env.runFlow({}, 's_e5b');
        assert.equal(rOk.ok, true);
        assert.equal(env.row().consecutive_gate_block, 0, '成功清零 consecutive_gate_block');
        gateMode = true;
        fakeNow += 4000;
        await env.runFlow({}, 's_e5b');
        fakeNow += 50;
        await env.runFlow({}, 's_e5b');
        const row = env.row();
        assert.equal(row.consecutive_gate_block, 2);
        assert.equal(row.state, 'active');
        assert.equal(env.host.tools.has('lens_flow_ext_gate'), true);
      } finally {
        env.close();
      }
    }
  });

  suite.test('[E06] 14/60/90 阈值（注入时钟）、判定优先级（R-03）与草稿 7 天过期', async () => {
    const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    let fakeNow = T0;
    const mA = baseManifest({ name: 'flow_a', description: '流程 A 未成功过；用于 14 天边界验证；不提交表单' });
    const mB = baseManifest({ name: 'flow_b', description: '流程 B 有一次成功与使用；用于 60/90 天验证；不提交表单' });
    const home = freshDir('e06-home');
    const ws = freshDir('e06-ws');
    await seedApprovedFlow({
      home, workspace: ws, manifest: mA, now: T0,
      extraRow: { installed_at: T0, last_used_at: T0 },
    });
    await seedApprovedFlow({
      home, workspace: ws, manifest: mB, now: T0,
      extraRow: { installed_at: T0, last_ok_at: T0 + DAY_MS, last_used_at: T0 + DAY_MS },
    });
    // A 的 last_ok_at 保持不存在（从未成功）：seedApprovedFlow makeInitialRow 不含 last_ok_at
    const draftPath = writeFlowFile(ws, 'old.json', baseManifest({ name: 'old', description: '八天前的旧草稿；仅提示过期不删除；测试用' }), '_drafts');
    const oldDate = new Date(T0 - 8 * DAY_MS);
    fs.utimesSync(draftPath, oldDate, oldDate);

    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    const handle = installFlows(host.ctx, {
      config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger: makeSilentLogger(), now: () => fakeNow,
    });
    handle.manager.now = () => fakeNow;
    handle.manager.syncNow(null, ws);

    try {
      const rowA = () => readLedgerValidated(home, workspaceKeyFor(ws)).flows.flow_a;
      const rowB = () => readLedgerValidated(home, workspaceKeyFor(ws)).flows.flow_b;

      // ① 13d23h 仍 active；14d-1ms 仍 active；T0+14d 整 → hidden
      fakeNow = T0 + 13 * DAY_MS + 23 * 3_600_000;
      await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      assert.equal(rowA().state, 'active');
      assert.equal(host.tools.has('lens_flow_flow_a'), true);

      fakeNow = T0 + 14 * DAY_MS - 1;
      await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      assert.equal(rowA().state, 'active', '差 1 ms 不到 14 天仍 active');
      assert.equal(host.tools.has('lens_flow_flow_a'), true);

      fakeNow = T0 + 14 * DAY_MS;
      await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      assert.equal(rowA().state, 'hidden', 'T0+14d 整 → hidden');
      assert.equal(host.tools.has('lens_flow_flow_a'), false, 'hidden 后工具注销');
      assert.equal(fs.existsSync(path.join(ws, '.lens', 'flows', 'flow_a.json')), true, '文件保留');
      assert.equal(fs.existsSync(path.join(ws, '.lens', 'flows', '_history', 'flow_a@v1.json')), true, '历史保留');

      // ② B：last_ok_at/last_used_at = T0+1d → T0+15d hidden、T0+61d stale、T0+91d retire_recommended
      fakeNow = T0 + 15 * DAY_MS;
      await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      assert.equal(rowB().state, 'hidden', 'B 14 天无成功复用（T0+15d）→ hidden');
      fakeNow = T0 + 61 * DAY_MS;
      await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      assert.equal(rowB().state, 'stale', 'B T0+61d（last_used 60d）→ stale');
      fakeNow = T0 + 91 * DAY_MS;
      const st91 = await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      assert.equal(rowB().state, 'retire_recommended', 'B T0+91d（last_used 90d）→ retire_recommended');
      const rItem = st91.flows.retire_recommended.find((f) => f.name === 'flow_b');
      assert.ok(rItem && rItem.hint.includes('retire'), 'retire_recommended 给 retire 建议');
      assert.equal(st91.flows.retired.some((f) => f.name === 'flow_b'), false, '90 天不自动 retire');
      assert.equal(fs.existsSync(path.join(ws, '.lens', 'flows', 'flow_b.json')), true, '90 天不自动删文件');
      assert.ok(rowB(), '账本行仍在');

      // 同一 flow 只出现在一个状态分组
      const allGroups = Object.values(st91.flows).flat().filter((f) => f && f.name === 'flow_b');
      assert.equal(allGroups.length, 1, '单 flow 不并列标多档');

      // ③④ 优先级与取最严档（settleNextState / pickStrictestState 纯函数逐组合）
      const combos = [
        [{ retired: true, locked: true }, 'retired'],
        [{ locked: true, needs_reapproval: true }, 'locked'],
        [{ needs_reapproval: true, hidden: true }, 'needs_reapproval'],
        [{ disabled_failed: true, retire_recommended: true }, 'disabled_failed'],
        [{ retire_recommended: true, stale: true }, 'retire_recommended'],
        [{ stale: true, hidden: true }, 'stale'],
      ];
      for (const [flags, expected] of combos) {
        assert.equal(settleNextState({ flags }, {}, fakeNow), expected, `组合 ${JSON.stringify(flags)} → ${expected}`);
        assert.equal(settleNextState({ flags }, {}, fakeNow), expected);
      }
      assert.equal(pickStrictestState(['stale', 'hidden', 'hidden']), 'stale');
      assert.equal(pickStrictestState(['active', 'retire_recommended', 'stale']), 'retire_recommended');
      assert.equal(deriveStateOf({ state: 'active', installed_at: T0, last_used_at: T0 }, T0 + 95 * DAY_MS), 'retire_recommended');
      assert.equal(deriveStateOf({ state: 'active', installed_at: T0, last_used_at: T0 }, T0 + 65 * DAY_MS), 'stale');
      assert.equal(deriveStateOf({ state: 'active', installed_at: T0, last_used_at: T0 }, T0 + 20 * DAY_MS), 'hidden');
      function deriveStateOf(row, nowMs) {
        return settleNextState(row, {}, nowMs);
      }

      // ⑥ 成功刷新 last_ok_at / last_used_at，14 天窗口重新起算
      fakeNow = T0;
      // 先把 A 恢复 active 再跑成功（模拟通过 install 恢复后的成功复用）
      writeLedgerAtomic(home, workspaceKeyFor(ws), {
        schema: 1, ws_key: workspaceKeyFor(ws), updated_at: fakeNow,
        flows: {
          ...readLedger(home, workspaceKeyFor(ws)).flows,
          flow_a: { ...rowA(), state: 'active', last_ok_at: T0, last_used_at: T0 },
        },
      }, { now: fakeNow });
      handle.manager.syncNow(null, ws);
      fakeNow = T0 + 13 * DAY_MS;
      // 去掉额外干扰参数：flow_a 需要 {text}
      const rOk = await host.callTool('lens_flow_flow_a', { text: '刷新锚点' }, 's_e6');
      assert.equal(rOk.ok, true, JSON.stringify(rOk));
      assert.equal(rowA().last_ok_at, fakeNow);
      assert.equal(rowA().last_used_at, fakeNow);
      assert.equal(rowA().state, 'active');

      fakeNow += 14 * DAY_MS - 1;
      await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      assert.equal(rowA().state, 'active', '刷新后再过 14d-1ms 仍 active');
      fakeNow += 1;
      await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      assert.equal(rowA().state, 'hidden', '刷新后再过整 14d → hidden');

      // ⑦ 草稿 mtime T0-8d（相对当前 fakeNow 已更久，但把 fakeNow 拨回 T0+8d 验证 7 天阈值 7d-1ms 未过期 / 7d 过期）
      fakeNow = T0 + 7 * DAY_MS - 1;
      // 单独构造 mtime = T0 的草稿测精确 7 天边界
      const d7 = writeFlowFile(ws, 'seven.json', baseManifest({ name: 'seven', description: '七天边界草稿验证文件；测试专用说明' }), '_drafts');
      const d0 = new Date(T0);
      fs.utimesSync(d7, d0, d0);
      const stBefore7 = await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      const item7Before = stBefore7.drafts.find((d) => d.name === 'seven');
      assert.equal(item7Before.expired, false, '7 天差 1 ms 未过期');
      assert.ok(stBefore7.warnings.every((w) => !w.includes('seven.json 草稿已过期')));

      fakeNow = T0 + 7 * DAY_MS + 1;
      const stAfter7 = await host.callTool('lens_flow', { action: 'status' }, 's_e6');
      assert.ok(stAfter7.warnings.some((w) => w.includes('seven') && w.includes('草稿已过期')), `含草稿已过期提示：${JSON.stringify(stAfter7.warnings)}`);
      assert.equal(stAfter7.drafts.find((d) => d.name === 'seven').expired, true);
      assert.equal(fs.existsSync(d7), true, '过期草稿不删');
      assert.equal(fs.existsSync(draftPath), true, 'old.json 草稿也保留');
    } finally {
      host.dispose();
    }
  });

  suite.test('[E07] 修复链：draft v2 → install（归档被批准字节）→ rollback（同 (version,sha256) 跳过、history 记 rollback）', async () => {
    const m1 = baseManifest({
      name: 'repair',
      version: 1,
      steps: [{ do: { action: 'click', find: '备注 Notes' } }, { do: { action: 'type', text: '{{text}}' } }],
    });
    const home = freshDir('e07-home');
    const ws = freshDir('e07-ws');
    const seed1 = await seedApprovedFlow({ home, workspace: ws, manifest: m1 });
    const sha1 = seed1.sha256;
    const v1Bytes = fs.readFileSync(seed1.filePath, 'utf8');

    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    const handle = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger: makeSilentLogger() });
    handle.manager.syncNow(null, ws);
    try {
      const historyDir = path.join(ws, '.lens', 'flows', '_history');
      const countHist = () => fs.readdirSync(historyDir).filter((f) => f.endsWith('.json')).length;

      // 注入一次成功的 3 步 lens_act（3 个不同 click 锚点 → local_write 3 步）
      handle.manager.onActSuccess({
        sessionId: 's_e7',
        toolName: 'lens_act',
        actions: [
          { action: 'click', find: '按钮甲' },
          { action: 'click', find: '按钮乙' },
          { action: 'click', find: '按钮丙' },
        ],
        results: [{ ok: true }, { ok: true }, { ok: true }],
        ok: true,
        callId: 'call_e7_new',
        workspace: ws,
      });

      const hBefore = countHist();
      // ① draft v2（flows/repair.json 仍 v1，draft 不归档）
      const ask0 = host.ask.calls.length;
      const rDraft = await host.callTool('lens_flow', { action: 'draft', name: 'repair', scenario: { process: 'msedge' }, overwrite: true }, 's_e7');
      assert.equal(rDraft.ok, true, JSON.stringify(rDraft));
      assert.equal(rDraft.version, 2);
      assert.equal(rDraft.manifest.version, 2);
      assert.equal(rDraft.manifest.steps.length, 3);
      assert.ok(rDraft.diff !== undefined && rDraft.diff !== null, '返回含 diff 摘要');
      assert.ok('diff_summary' in rDraft, '返回含 diff_summary 字段');
      assert.equal(host.ask.calls.length, ask0, 'draft 不触发 ask');
      assert.equal(countHist(), hBefore, 'draft 不归档 _history');
      const draftPath = path.join(ws, '.lens', 'flows', '_drafts', 'repair.json');
      assert.equal(fs.existsSync(draftPath), true);
      const draftBytes = fs.readFileSync(draftPath, 'utf8');
      assert.equal(fs.readFileSync(seed1.filePath, 'utf8'), v1Bytes, 'draft 不改 flows/ 的 v1 文件');

      // ② install v2（归档被批准字节、移入 flows、账本更新）
      const rInst = await host.callTool('lens_flow', { action: 'install', name: 'repair', user_confirmed: true }, 's_e7');
      assert.equal(rInst.ok, true, JSON.stringify(rInst));
      assert.equal(rInst.version, 2);
      assert.equal(fs.existsSync(draftPath), false, '_drafts/repair.json 移入后不存在');
      const v2FlowBytes = fs.readFileSync(seed1.filePath, 'utf8');
      assert.equal(v2FlowBytes, draftBytes, 'flows 文件字节 === 被批准草稿字节');
      assert.equal(fs.readFileSync(path.join(historyDir, 'repair@v2.json'), 'utf8'), v2FlowBytes, '_history/v2 字节 === flows 字节');
      assert.equal(fs.readFileSync(path.join(historyDir, 'repair@v1.json'), 'utf8'), v1Bytes, 'v1 归档未改');
      assert.equal(countHist(), 2, '_history 单调增（v1+v2 共 2 个）');

      let row = envRow(home, ws, 'repair');
      assert.equal(row.version, 2);
      assert.equal(row.approved_sha256, sha256Hex(Buffer.from(v2FlowBytes, 'utf8')));
      assert.equal(row.history.length, 2);
      assert.ok(['install', 'superseded'].includes(row.history[0].reason));
      assert.equal(row.history[1].reason, 'install');
      assert.equal(row.history[1].version, 2);
      assert.ok(readAuditLines(home, workspaceKeyFor(ws)).some((l) => l.event === 'install'));
      assert.ok(readAuditLines(home, workspaceKeyFor(ws)).some((l) => l.event === 'host_ask'));

      // ④ rollback 回 v1（同 (version,sha256) 跳过不重复写）
      const askBeforeRb = host.ask.calls.length;
      const rRb = await host.callTool('lens_flow', { action: 'rollback', name: 'repair', version: 1, user_confirmed: true }, 's_e7');
      assert.equal(rRb.ok, true, JSON.stringify(rRb));
      assert.equal(rRb.version, 1);
      assert.equal(host.ask.calls.length - askBeforeRb, 1, 'rollback 恰 1 次 ask');
      assert.equal(fs.readFileSync(seed1.filePath, 'utf8'), v1Bytes, 'flows 恢复 v1 原字节');
      assert.equal(fs.readdirSync(historyDir).filter((f) => /^repair@v1(?:-\d+)?\.json$/.test(f)).length, 1, '同 (version,sha256) 不重复写 -2');
      assert.equal(countHist(), 2, '可复用归档时 _history 文件数不增');
      row = envRow(home, ws, 'repair');
      assert.equal(row.version, 1);
      assert.equal(row.approved_sha256, sha1);
      assert.equal(row.confirm_mode, null);
      assert.equal(row.confirmed_runs, 0);
      assert.equal(row.consecutive_fail, 0);
      assert.equal(row.history[row.history.length - 1].reason, 'rollback');
      assert.equal(row.history[row.history.length - 1].version, 1);
      assert.equal(row.history[row.history.length - 1].sha256, sha1);
      assert.ok(readAuditLines(home, workspaceKeyFor(ws)).some((l) => l.event === 'rollback'));

      // ⑤ 再 rollback v2（v2 仍在 _history，只增不删）
      const rRb2 = await host.callTool('lens_flow', { action: 'rollback', name: 'repair', version: 2, user_confirmed: true }, 's_e7');
      assert.equal(rRb2.ok, true);
      assert.equal(fs.readdirSync(historyDir).filter((f) => f.endsWith('.json')).length, 2);

      // 同 version 不同字节归档 → -2 后缀
      const { archiveApproved } = await import('../../lib/flowLedger.js');
      const otherV1 = JSON.stringify({ ...m1, description: m1.description + '（同版本不同字节）' }, null, 2);
      const arch = archiveApproved(historyDir, 'repair', 1, Buffer.from(otherV1, 'utf8'));
      assert.equal(arch.ok, true);
      assert.equal(arch.fileName, 'repair@v1-2.json');
      assert.equal(fs.readFileSync(path.join(historyDir, 'repair@v1-2.json'), 'utf8'), otherV1);
      assert.ok(countHist() <= 32);
    } finally {
      host.dispose();
    }

    function envRow(h, w, name) {
      return readLedgerValidated(h, workspaceKeyFor(w)).flows[name];
    }
  });

  registerGroupEPart2(suite);
  registerGroupEPart3(suite);
}


export function registerGroupEPart2(suite) {
  suite.group('E');

  suite.test('[E08] same_as_current（重捕获与现版等价）', async () => {
    const m1 = baseManifest({
      name: 'repair2',
      version: 1,
      steps: [{ do: { action: 'click', find: '{{find}}' } }, { do: { action: 'type', text: '{{text}}' } }],
      params: flowArgs({
        find: { type: 'string', minLength: 1, maxLength: 100 },
        text: { type: 'string', minLength: 1, maxLength: 1000 },
      }),
      example: { find: '输入消息', text: '你好' },
    });
    const home = freshDir('e08-home');
    const ws = freshDir('e08-ws');
    const t0 = Date.now();
    const seed = await seedApprovedFlow({
      home, workspace: ws, manifest: m1, now: t0,
      extraRow: { last_error: { code: 'action_failed', step: 1, at: t0 - 500 }, runs: 1, ok: 0, fail: 1, consecutive_fail: 1 },
    });
    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    const handle = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger: makeSilentLogger() });
    handle.manager.syncNow(null, ws);
    try {
      const flowBytesBefore = fs.readFileSync(seed.filePath, 'utf8');
      const ledgerBytesBefore = fs.readFileSync(ledgerFilePath(home, workspaceKeyFor(ws)), 'utf8');
      handle.manager.onActSuccess({
        sessionId: 's_e8',
        toolName: 'lens_act',
        actions: [{ action: 'click', find: '另一处输入框' }, { action: 'type', text: '完全不同的内容' }],
        results: [{ ok: true }, { ok: true }],
        ok: true,
        callId: 'call_e8_eq',
        workspace: ws,
      });
      const r1 = await host.callTool('lens_flow', { action: 'draft', name: 'repair2', scenario: { process: 'msedge' }, overwrite: true }, 's_e8');
      assert.equal(r1.ok, false, JSON.stringify(r1));
      assert.equal(r1.error.code, 'same_as_current');
      assert.ok(r1.last_error && r1.last_error.code === 'action_failed' && r1.last_error.step === 1, JSON.stringify(r1.last_error));
      assert.ok(/环境|改版/.test(r1.error.message));
      assert.equal(fs.existsSync(path.join(ws, '.lens', 'flows', '_drafts', 'repair2.json')), false, '不生成草稿');
      assert.equal(fs.readFileSync(seed.filePath, 'utf8'), flowBytesBefore, 'flows 字节不变');
      assert.equal(fs.readFileSync(ledgerFilePath(home, workspaceKeyFor(ws)), 'utf8'), ledgerBytesBefore, '账本文件不被改写');

      // ② 不等价（多 1 步 click）→ 生成 v2 草稿 + diff
      handle.manager.onActSuccess({
        sessionId: 's_e8',
        toolName: 'lens_act',
        actions: [
          { action: 'click', find: '另一个锚点' },
          { action: 'click', find: '追加按钮' },
          { action: 'type', text: '不一样的文字' },
        ],
        results: [{ ok: true }, { ok: true }, { ok: true }],
        ok: true,
        callId: 'call_e8_neq',
        workspace: ws,
      });
      const r2 = await host.callTool('lens_flow', { action: 'draft', name: 'repair2', scenario: { process: 'msedge' }, overwrite: true }, 's_e8');
      assert.equal(r2.ok, true, JSON.stringify(r2));
      assert.equal(r2.version, 2);
      assert.ok('diff' in r2 && 'diff_summary' in r2);
      assert.equal(fs.existsSync(path.join(ws, '.lens', 'flows', '_drafts', 'repair2.json')), true);
      assert.equal(bridge.calls.length, 0, 'draft 零 bridge 请求');
    } finally {
      host.dispose();
    }
  });

  suite.test('[E09] 手改/删除清单 → needs_reapproval 与恢复路径', async () => {
    const home = freshDir('e09-home');
    const ws = freshDir('e09-ws');
    const sT = await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'tamper', description: '原始 tamper 流程说明文字；用于手改测试' }) });
    await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'other', description: '对照流程 other 的说明文字；保持不动' }) });
    const sT2 = await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'tamper2', description: 'tamper2 原始说明文字；用于删除测试' }) });

    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    const handle = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger: makeSilentLogger() });
    handle.manager.syncNow(null, ws);
    try {
      const cachedTamperDef = host.tools.get('lens_flow_tamper');
      assert.ok(cachedTamperDef);

      // ① 直接编辑 tamper.json 改 1 字
      const edited = baseManifest({ name: 'tamper', description: '手改后的 tamper 流程说明文字（改了一个字）；用于手改测试' });
      fs.writeFileSync(sT.filePath, JSON.stringify(edited, null, 2), 'utf8');

      // ③ 注销前用旧缓存调用 → flow_hash_changed、零 bridge 请求
      const bBefore = bridge.calls.length;
      const rCached = await cachedTamperDef.execute({ text: 'x' }, host.execFor('s_e9'));
      assert.equal(rCached.ok, false);
      assert.equal(rCached.error.code, 'flow_hash_changed');
      assert.equal('steps' in rCached, false);
      assertSchemaValid(rCached, 'flow_result');
      assert.equal(bridge.calls.length, bBefore);

      // ② sync/status 后
      const st1 = await host.callTool('lens_flow', { action: 'status' }, 's_e9');
      assert.equal(host.tools.has('lens_flow_tamper'), false);
      assert.equal(host.tools.has('lens_flow_other'), true);
      let lg = readLedgerValidated(home, workspaceKeyFor(ws));
      assert.equal(lg.flows.tamper.state, 'needs_reapproval');
      assert.equal(lg.flows.tamper.approved_sha256, sT.sha256, 'approved_sha256 不变');
      assert.equal(st1.flows.needs_reapproval.find((x) => x.name === 'tamper')?.reason, 'flow_hash_changed');

      // ④ 不重新审批直接多次 sync 仍不注册
      handle.manager.syncNow(null, ws);
      assert.equal(host.tools.has('lens_flow_tamper'), false);

      // ⑤a 文件已变 version 未升 → version_not_incremented 且账本/flows 不变
      const flowBytesBefore = fs.readFileSync(sT.filePath, 'utf8');
      const ledgerBytesBefore = fs.readFileSync(ledgerFilePath(home, workspaceKeyFor(ws)), 'utf8');
      const rSameVer = await host.callTool('lens_flow', { action: 'install', name: 'tamper', user_confirmed: true }, 's_e9');
      assert.equal(rSameVer.ok, false);
      assert.equal(rSameVer.error.code, 'version_not_incremented');
      assert.equal(fs.readFileSync(sT.filePath, 'utf8'), flowBytesBefore);
      assert.equal(fs.readFileSync(ledgerFilePath(home, workspaceKeyFor(ws)), 'utf8'), ledgerBytesBefore);
      assert.equal(host.tools.has('lens_flow_tamper'), false);

      // ⑤b 升版 > max(账本, _history 最大) 后 install → 成功、归档 reapprove
      const upgraded = { ...edited, version: 2 };
      fs.writeFileSync(sT.filePath, JSON.stringify(upgraded, null, 2), 'utf8');
      const upBytes = fs.readFileSync(sT.filePath);
      const rUp = await host.callTool('lens_flow', { action: 'install', name: 'tamper', user_confirmed: true }, 's_e9');
      assert.equal(rUp.ok, true, JSON.stringify(rUp));
      assert.equal(rUp.version, 2);
      assert.equal(host.tools.has('lens_flow_tamper'), true);
      assert.deepEqual(fs.readFileSync(path.join(ws, '.lens', 'flows', '_history', 'tamper@v2.json')), upBytes);
      const rowT = readLedgerValidated(home, workspaceKeyFor(ws)).flows.tamper;
      assert.equal(rowT.version, 2);
      assert.equal(rowT.approved_sha256, sha256Hex(upBytes));
      assert.equal(rowT.state, 'active');
      assert.equal(rowT.history[rowT.history.length - 1].reason, 'reapprove');

      // ⑥ manifest_missing：删除 tamper2.json → status 原因 manifest_missing → 无草稿 no_draft → 草稿 install 恢复
      fs.rmSync(sT2.filePath);
      const stMissing = await host.callTool('lens_flow', { action: 'status' }, 's_e9');
      assert.equal(host.tools.has('lens_flow_tamper2'), false);
      assert.equal(readLedgerValidated(home, workspaceKeyFor(ws)).flows.tamper2.state, 'needs_reapproval');
      assert.equal(stMissing.flows.needs_reapproval.find((x) => x.name === 'tamper2')?.reason, 'manifest_missing');

      const ledgerBeforeNoDraft = fs.readFileSync(ledgerFilePath(home, workspaceKeyFor(ws)), 'utf8');
      const rNoDraft = await host.callTool('lens_flow', { action: 'install', name: 'tamper2', user_confirmed: true }, 's_e9');
      assert.equal(rNoDraft.ok, false);
      assert.equal(rNoDraft.error.code, 'no_draft');
      assert.equal(fs.readFileSync(ledgerFilePath(home, workspaceKeyFor(ws)), 'utf8'), ledgerBeforeNoDraft);

      const draftM = baseManifest({ name: 'tamper2', version: 2, description: 'tamper2 恢复草稿说明文字；走草稿安装恢复；不提交表单' });
      const draftP = writeFlowFile(ws, 'tamper2.json', draftM, '_drafts');
      const draftBytes = fs.readFileSync(draftP);
      const rDraftInst = await host.callTool('lens_flow', { action: 'install', name: 'tamper2', user_confirmed: true }, 's_e9');
      assert.equal(rDraftInst.ok, true, JSON.stringify(rDraftInst));
      assert.equal(rDraftInst.version, 2);
      assert.equal(readLedgerValidated(home, workspaceKeyFor(ws)).flows.tamper2.state, 'active');
      assert.equal(host.tools.has('lens_flow_tamper2'), true);
      assert.equal(fs.existsSync(draftP), false);
      assert.deepEqual(fs.readFileSync(sT2.filePath), draftBytes);
      assert.equal(envAuditNoneAutoDisable(home, ws), true, '非连败停用不写 auto_disable');
    } finally {
      host.dispose();
    }

    function envAuditNoneAutoDisable(h, w) {
      return !readAuditLines(h, workspaceKeyFor(w)).some((l) => l.event === 'auto_disable');
    }
  });

  suite.test('[E10] 外发 unknown 矩阵与注入前拒绝反例全量', async () => {
    const baseExtSteps = [
      { do: { action: 'click', find: '输入消息' } },
      { do: { action: 'type', text: '{{text}}' } },
      { do: { action: 'key', key: 'enter' } },
      { expect: { text: 'NEVER' }, expect_ms: 300 },
    ];
    const mkExtManifest = (over = {}) => {
      const steps = over.steps ?? baseExtSteps;
      const usesText = JSON.stringify(steps).includes('{{text}}');
      return baseManifest({
        name: 'ext_u',
        risk: 'external_effect',
        confirm_mode: 'every',
        scenario: { process: 'msedge', title_contains: '选课系统' },
        steps,
        params: usesText
          ? { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 1000 } }, required: ['text'], additionalProperties: false }
          : { type: 'object', properties: {}, required: [], additionalProperties: false },
        example: usesText ? { text: '样例' } : {},
        ...(over.timeout_ms ? { timeout_ms: over.timeout_ms } : {}),
      });
    };

    // 通用「必须 unknown + locked + 不计健康计数 + 立即注销」子例执行器
    async function expectUnknownLock(label, { manifest, handler, args, callExtra = {}, expectedCode, expectedExecuted, detailReason, tookOver, paused }) {
      const effM = mkExtManifest(manifest);
      const callArgs = args ?? (JSON.stringify(effM.steps).includes('{{text}}') ? { text: '测试文本' } : {});
      const env = await makeEnv({ manifest: effM, bridgeHandler: handler });
      try {
        assert.equal(env.host.tools.has('lens_flow_ext_u'), true, `${label} 前置工具已注册`);
        const res = await env.runFlow(callArgs, 's_e10', callExtra);
        assert.equal(res.ok, false, `${label} ok:false`);
        assertSchemaValid(res, 'flow_result');
        assert.equal(res.unknown, true, `${label} 应 unknown:true，实际 ${JSON.stringify(res.error)}`);
        assert.equal(res.error.code, expectedCode, `${label} 根因码期望 ${expectedCode} 实际 ${res.error.code}`);
        assert.equal(res.failed_step.code, res.error.code, `${label} failed_step.code==error.code`);
        if (expectedExecuted !== undefined) assert.equal(res.executed_actions, expectedExecuted, `${label} executed_actions`);
        if (detailReason !== undefined) assert.equal(res.error.detail?.reason, detailReason, `${label} detail.reason`);
        if (tookOver !== undefined) assert.equal(Boolean(res.took_over), tookOver, `${label} took_over`);
        if (paused !== undefined) assert.equal(Boolean(res.paused), paused, `${label} paused`);

        const row = env.row();
        assert.equal(row.state, 'locked', `${label} state=locked`);
        assert.equal(row.locked_reason, 'unknown', `${label} locked_reason=unknown`);
        assert.equal(row.unknown_count, 1, `${label} unknown_count=1`);
        assert.equal(row.consecutive_fail, 0, `${label} consecutive_fail 不增`);
        assert.equal(row.env_fails, 0, `${label} env_fails 不增`);
        assert.equal(row.gate_block, 0, `${label} gate_block 不增`);
        assert.equal(row.runs, 1);
        assert.equal(row.ok, 0);
        assert.equal(row.fail, 1);
        assert.ok(row.last_error && row.last_error.code === expectedCode, `${label} last_error 写入`);
        assert.equal(env.host.tools.has('lens_flow_ext_u'), false, `${label} 工具立即注销`);
        assert.equal(fs.existsSync(inflightFilePath(env.home, env.wsKey)), false, `${label} inflight 已清除`);
        assert.equal(fs.existsSync(env.seed.filePath), true);
        assert.equal(fs.existsSync(path.join(env.ws, '.lens', 'flows', '_history', 'ext_u@v1.json')), true);

        const lines = env.audit();
        assert.ok(lines.some((l) => l.outcome === 'unknown' && l.error_code === expectedCode), `${label} 审计 outcome:unknown error_code 根因`);
        assert.equal(lines.some((l) => l.event === 'auto_disable'), false, `${label} unknown 不记 auto_disable`);

        // 后续调用被拒（工具已注销；直接调 manager.executeFlowTool 也返回 flow_disabled 最小形状且零新请求）
        const bBefore = env.bridge.calls.length;
        const rAgain = await env.handle.manager.executeFlowTool('ext_u', callArgs, env.host.execFor('s_e10'));
        assertMinimalReject(rAgain, 'flow_disabled');
        assert.equal(env.bridge.calls.length, bBefore, 'locked 后再调零 bridge 请求');
        // 成功一次也不自动解 unknown 锁（纯 reducer 断言）
        assert.equal(reduce(row, { type: 'run_ok', risk: 'external_effect' }, Date.now(), {}).state, 'locked');
        return { env: label, row };
      } finally {
        env.close();
      }
    }

    // (a) 发送后 expect_failed
    await expectUnknownLock('(a) expect_failed', { expectedCode: 'expect_failed', expectedExecuted: 3 });

    // (b) 发送后 wait 桥超时 → engine_timeout；wait 返回/抛非超时 engine_error → wait_error
    await expectUnknownLock('(b1) wait 桥超时', {
      manifest: { steps: [{ do: { action: 'click', find: '保存' } }, { expect: { text: '好了' }, expect_ms: 500 }] },
      handler: (op, payload) => { if (op === 'wait') throw timeoutErr('wait bridge timeout'); return defaultStubResponse(op, payload); },
      expectedCode: 'engine_timeout', expectedExecuted: 1,
    });
    await expectUnknownLock('(b2) wait engine_error 返回', {
      manifest: { steps: [{ do: { action: 'click', find: '保存' } }, { expect: { text: '好了' }, expect_ms: 500 }] },
      handler: (op, payload) => { if (op === 'wait') return { ok: false, error: { code: 'engine_error', message: '引擎错误' } }; return defaultStubResponse(op, payload); },
      expectedCode: 'wait_error', expectedExecuted: 1,
    });
    await expectUnknownLock('(b3) wait engine_error 抛出', {
      manifest: { steps: [{ do: { action: 'click', find: '保存' } }, { expect: { text: '好了' }, expect_ms: 500 }] },
      handler: (op, payload) => { if (op === 'wait') throw codedErr('engine_error', 'wait boom'); return defaultStubResponse(op, payload); },
      expectedCode: 'wait_error', expectedExecuted: 1,
    });

    // (c) 已执行 ≥1 后 interrupted / took_over / paused(panic) / 运行中 cancelled
    const twoClicksSteps = [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }];
    let actN = 0;
    await expectUnknownLock('(c1) interrupted', {
      manifest: { steps: twoClicksSteps },
      handler: (op, payload) => {
        if (op === 'act') { actN += 1; if (actN === 2) throw codedErr('interrupted', '引擎中断'); }
        return defaultStubResponse(op, payload);
      },
      expectedCode: 'user_paused', expectedExecuted: 1, detailReason: 'bridge_interrupted', paused: true,
    });
    actN = 0;
    await expectUnknownLock('(c2) took_over', {
      handler: (op, payload) => {
        if (op === 'act') {
          actN += 1;
          if (actN === 2) return { ok: false, took_over: true, results: [], error: { code: 'user_paused', message: '真人接管' } };
        }
        return defaultStubResponse(op, payload);
      },
      expectedCode: 'user_paused', expectedExecuted: 1, tookOver: true,
    });
    actN = 0;
    await expectUnknownLock('(c3) paused panic', {
      handler: (op, payload) => {
        if (op === 'act') {
          actN += 1;
          if (actN === 2) return { ok: false, paused: true, results: [], error: { code: 'user_paused', message: '急停暂停' } };
        }
        return defaultStubResponse(op, payload);
      },
      expectedCode: 'user_paused', expectedExecuted: 1, paused: true,
    });
    {
      const ctrl = new AbortController();
      let aborted = false;
      await expectUnknownLock('(c4) 运行中 cancelled', {
        manifest: { steps: twoClicksSteps },
        handler: (op, payload) => {
          if (op === 'act' && !aborted) { aborted = true; ctrl.abort(); }
          return defaultStubResponse(op, payload);
        },
        callExtra: { signal: ctrl.signal },
        expectedCode: 'user_paused', expectedExecuted: 1, detailReason: 'cancelled', paused: true,
      });
    }

    // (d) 已执行 ≥1 后下一步 scope_mismatch（切窗）
    {
      let pw = 0;
      await expectUnknownLock('(d) scope_mismatch', {
        manifest: { steps: twoClicksSteps },
        handler: (op, payload) => {
          if (op === 'probe' && payload.kind === 'windows') { pw += 1; return { ok: true, windows: [edgeWindow({ hwnd: pw === 1 ? 199406 : 200002, foreground: true })], count: 1 }; }
          return defaultStubResponse(op, payload);
        },
        expectedCode: 'scope_mismatch', expectedExecuted: 1,
      });
    }

    // (e) 已执行 ≥1 后 flow_timeout / engine_error / internal_error / 下一步 action_failed(not_found, guard_blocked, input_blocked)
    // 显式 now 注入版 flow_timeout：
    {
      let fakeNow = Date.UTC(2026, 1, 1);
      const env = await makeEnv({
        manifest: mkExtManifest({ steps: twoClicksSteps, timeout_ms: 10000 }),
        nowFn: () => fakeNow,
        bridgeHandler: (op, payload) => { if (op === 'act') fakeNow += 8000; return defaultStubResponse(op, payload); },
      });
      try {
        const res = await env.runFlow({});
        assert.equal(res.error.code, 'flow_timeout');
        assert.equal(res.unknown, true);
        assert.equal(res.executed_actions, 1);
        assert.equal(res.steps[1].status, 'not_run');
        assertSchemaValid(res, 'flow_result');
        const row = env.row();
        assert.equal(row.state, 'locked');
        assert.equal(row.locked_reason, 'unknown');
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.env_fails, 0);
        assert.equal(env.host.tools.has('lens_flow_ext_u'), false);
      } finally { env.close(); }
    }
    {
      let a2 = 0;
      await expectUnknownLock('(e2) engine_error throw', {
        manifest: { steps: twoClicksSteps },
        handler: (op, payload) => { if (op === 'act') { a2 += 1; if (a2 === 2) throw codedErr('engine_error', '引擎断连'); } return defaultStubResponse(op, payload); },
        expectedCode: 'engine_error', expectedExecuted: 1,
      });
    }
    {
      let pwC = 0;
      await expectUnknownLock('(e3) internal_error 第 2 步（对象 getter 抛异常）', {
        manifest: { steps: twoClicksSteps },
        handler: (op, payload) => {
          if (op === 'probe' && payload.kind === 'windows') {
            pwC += 1;
            if (pwC >= 2) {
              const badWin = new Proxy(edgeWindow({ foreground: true }), { get(t, k) { if (k === 'process') throw new Error('进程信息读取内部异常'); return Reflect.get(t, k); } });
              return { ok: true, windows: [badWin], count: 1 };
            }
          }
          return defaultStubResponse(op, payload);
        },
        expectedCode: 'internal_error', expectedExecuted: 1,
      });
    }
    for (const [sub, findText] of [['not_found', '不存在'], ['guard_blocked', '顶层失败'], ['input_blocked', '输入阻塞']]) {
      let aN = 0;
      await expectUnknownLock(`(e4) 第 2 步 action_failed(${sub})`, {
        manifest: { steps: twoClicksSteps },
        handler: (op, payload) => {
          if (op === 'act') {
            aN += 1;
            if (aN === 2) return defaultStubResponse('act', { ...payload, actions: [{ action: 'click', find: findText }] });
          }
          return defaultStubResponse(op, payload);
        },
        expectedCode: 'action_failed', expectedExecuted: 1,
      });
    }

    // (f) executed_actions=0 但首个 act 已发出而结果不确定 → 全部 unknown + 锁
    await expectUnknownLock('(f1) 首 act 桥超时', {
      handler: (op, payload) => { if (op === 'act') throw timeoutErr('act timeout'); return defaultStubResponse(op, payload); },
      expectedCode: 'engine_timeout', expectedExecuted: 0,
    });
    await expectUnknownLock('(f2) 首 act 被中断', {
      handler: (op, payload) => { if (op === 'act') throw codedErr('interrupted', 'act interrupted'); return defaultStubResponse(op, payload); },
      expectedCode: 'user_paused', expectedExecuted: 0, detailReason: 'bridge_interrupted', paused: true,
    });
    await expectUnknownLock('(f3) 首 act 暂停 paused', {
      handler: (op, payload) => { if (op === 'act') return { ok: false, paused: true, results: [], error: { code: 'user_paused', message: '暂停' } }; return defaultStubResponse(op, payload); },
      expectedCode: 'user_paused', expectedExecuted: 0, paused: true,
    });
    await expectUnknownLock('(f4) 首 act took_over', {
      handler: (op, payload) => { if (op === 'act') return { ok: false, took_over: true, results: [], error: { code: 'user_paused', message: '接管' } }; return defaultStubResponse(op, payload); },
      expectedCode: 'user_paused', expectedExecuted: 0, tookOver: true,
    });
    await expectUnknownLock('(f5) 首 act cancelled', {
      handler: (op, payload) => { if (op === 'act') throw codedErr('cancelled', 'act cancelled'); return defaultStubResponse(op, payload); },
      expectedCode: 'user_paused', expectedExecuted: 0, detailReason: 'cancelled', paused: true,
    });
    await expectUnknownLock('(f6) 首 act input_blocked', {
      manifest: { steps: [{ do: { action: 'click', find: '输入阻塞' } }] },
      handler: (op, payload) => defaultStubResponse(op, payload),
      expectedCode: 'action_failed', expectedExecuted: 0,
    });
    await expectUnknownLock('(f7) 首 act 响应缺 results', {
      handler: (op, payload) => { if (op === 'act') return { ok: true }; return defaultStubResponse(op, payload); },
      expectedCode: 'engine_error', expectedExecuted: 0,
    });
    await expectUnknownLock('(f8) 首 act engine_error throw', {
      handler: (op, payload) => { if (op === 'act') throw codedErr('engine_error', 'act engine_error'); return defaultStubResponse(op, payload); },
      expectedCode: 'engine_error', expectedExecuted: 0,
    });
    await expectUnknownLock('(f9) 首 act 发出后 internal_error（results.length getter 抛）', {
      handler: (op, payload) => {
        if (op === 'act') {
          const results = new Proxy([{ index: 0, action: 'click', ok: true }], {
            get(t, k) { if (k === 'length') throw new Error('results length internal glitch'); return Reflect.get(t, k); },
          });
          return { ok: true, results };
        }
        return defaultStubResponse(op, payload);
      },
      expectedCode: 'internal_error', expectedExecuted: 0,
    });
    // input_blocked chunk 剥离校验（R-14）
    {
      const env = await makeEnv({
        manifest: mkExtManifest({ steps: [{ do: { action: 'click', find: '输入阻塞' } }] }),
      });
      try {
        const res = await env.runFlow({});
        assert.equal(res.unknown, true);
        assert.equal(res.error.code, 'action_failed');
        assert.equal(res.failed_step.action_code, 'input_blocked');
        assert.ok((res.error.detail?.chunk_len ?? 0) > 0);
        assert.equal(JSON.stringify(res).includes('机密正文XYZ'), false, '结果不含 input_blocked chunk 原文');
        assert.equal(env.audit().every((l) => !JSON.stringify(l).includes('机密正文XYZ')), true, '审计不含 chunk 原文');
      } finally { env.close(); }
    }

    // (g) 反例：明确注入前拒绝且 executed=0 → 不锁，按码分流
    // not_found 连续 2 次 → consecutive_fail 1→2（阈值 2 停用见 E11，此处 1 次验证计数与不锁）
    {
      const envRefBox = {};
      const env = await makeEnv({
        manifest: mkExtManifest({ steps: [{ do: { action: 'click', find: '确定' } }] }),
        bridgeHandler: (op, payload) => {
          if (op === 'act' && envRefBox.b.bridge.state.__timeoutOnce !== false) {
            envRefBox.b.bridge.state.__timeoutOnce = false;
            throw timeoutErr('first timeout for lock');
          }
          return defaultStubResponse(op, payload);
        },
      });
      envRefBox.b = env;
      try {
        // 预置一个 legacy inflight（run_id 不属本进程 activeRuns）以便批准成功后删除
        const infP = inflightFilePath(env.home, env.wsKey);
        const writeInf = () => fs.writeFileSync(infP, JSON.stringify({
          run_id: 'r_legacy_unlock_test', ws_key: env.wsKey, flow: 'ext_u', version: 1,
          params_sha8: 'a'.repeat(16), started_at: Date.now(),
        }), 'utf8');
        writeInf();
        // 注意 syncNow 会因 legacy inflight 把 flow 置 locked(inflight)；为单独测 unknown 锁，先跑 unknown 再加 legacy inflight
        fs.rmSync(infP, { force: true });
        env.bridge.state.__timeoutOnce = true;
        const rLock = await env.runFlow({});
        assert.equal(rLock.unknown, true);
        assert.equal(env.row().state, 'locked');
        assert.equal(env.row().locked_reason, 'unknown');
        writeInf(); // 放入遗留 inflight 文件（run_id 不属 activeRuns）

        // rollback 不带 unlock → 状态仍 locked
        const rRbNoUnlock = await env.host.callTool('lens_flow', { action: 'rollback', name: 'ext_u', version: 1, user_confirmed: true }, 's_e10');
        assert.equal(rRbNoUnlock.ok, true);
        assert.equal(env.row().state, 'locked', 'rollback 默认不清 unknown 锁');
        assert.equal(fs.existsSync(infP), false || true, '保留测试只看批准分支（rollback 非 unlock 未调 cleanLegacyInflight）');

        // 恢复遗留 inflight 文件（上一步非 unlock 不删它；若已删则补写）并测 ask 拒绝保留
        if (!fs.existsSync(infP)) writeInf();
        env.host.ask.setMode('reject');
        const rRbReject = await env.host.callTool('lens_flow', { action: 'rollback', name: 'ext_u', version: 1, user_confirmed: true, unlock: true }, 's_e10');
        assert.ok(!rRbReject || rRbReject.ok !== true);
        assert.equal(env.row().state, 'locked', 'ask 拒绝后锁不变');
        assert.equal(fs.existsSync(infP), true, 'ask 拒绝后遗留 inflight 文件仍在');
        env.host.ask.setMode('approve');

        // rollback(unlock:true) + ask 批准 → 解锁 active、工具恢复、遗留 inflight 删除
        const rUnlock = await env.host.callTool('lens_flow', { action: 'rollback', name: 'ext_u', version: 1, user_confirmed: true, unlock: true }, 's_e10');
        assert.equal(rUnlock.ok, true, JSON.stringify(rUnlock));
        assert.equal(env.row().state, 'active');
        assert.equal(env.row().locked_reason, null);
        assert.equal(fs.existsSync(infP), false, '批准后遗留 inflight 被删除');
        assert.equal(env.host.tools.has('lens_flow_ext_u'), true);

        // install（新草稿）解锁路径：再锁一次后走 install 草稿
        env.bridge.state.__timeoutOnce = true;
        await env.runFlow({});
        assert.equal(env.row().state, 'locked');
        writeInf();
        const draftM = mkExtManifest({ steps: [{ do: { action: 'click', find: '确定' } }] });
        draftM.version = 2;
        writeFlowFile(env.ws, 'ext_u.json', draftM, '_drafts');
        const rInstUnlock = await env.host.callTool('lens_flow', { action: 'install', name: 'ext_u', user_confirmed: true }, 's_e10');
        assert.equal(rInstUnlock.ok, true, JSON.stringify(rInstUnlock));
        assert.equal(env.row().state, 'active');
        assert.equal(env.row().version, 2);
        assert.equal(fs.existsSync(infP), false, 'install 批准后遗留 inflight 删除');
        assert.equal(env.host.tools.has('lens_flow_ext_u'), true);

        // retire 解锁路径：再锁一次后 retire → state retired、工具不恢复、inflight 删除
        // 手动用 reducer 置 locked 测 retire（等价 unknown 锁）
        const curLg = readLedger(env.home, env.wsKey);
        const lockedRow = reduce(curLg.flows.ext_u, { type: 'run_unknown', code: 'engine_error', step: 1 }, Date.now(), {});
        writeLedgerAtomic(env.home, env.wsKey, { ...curLg, flows: { ...curLg.flows, ext_u: lockedRow } });
        handleSync(env);
        writeInf();
        const rRet = await env.host.callTool('lens_flow', { action: 'retire', name: 'ext_u', user_confirmed: true }, 's_e10');
        assert.equal(rRet.ok, true);
        assert.equal(env.row().state, 'retired');
        assert.equal(fs.existsSync(infP), false, 'retire 批准后遗留 inflight 删除');
        assert.equal(env.host.tools.has('lens_flow_ext_u'), false, 'retire 后工具不恢复');
      } finally {
        env.close();
      }
    }
  });
}

function handleSync(env) { env.handle.manager.syncNow(null, env.ws); }

export function registerGroupEPart3(suite) {
  suite.group('E');

  suite.test('[E11] 外发健康失败 2 → 停用（对比非外发 3）', async () => {
    const extFailManifest = baseManifest({
      name: 'ext_f',
      risk: 'external_effect',
      confirm_mode: 'every',
      scenario: { process: 'msedge', title_contains: '选课系统' },
      params: flowArgs({ target: { type: 'string', minLength: 1, maxLength: 100 } }),
      example: { target: '按钮' },
      steps: [{ do: { action: 'click', find: '{{target}}' } }],
    });
    const missHandler = (op, payload) => {
      if (op === 'act') {
        const f = payload.actions?.[0]?.find;
        if (typeof f === 'string' && f.startsWith('miss')) {
          return { ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'not_found', message: '未找到目标' } }] };
        }
      }
      return defaultStubResponse(op, payload);
    };

    // ① 外发 2 次 not_found → disabled_failed
    {
      const env = await makeEnv({ manifest: extFailManifest, bridgeHandler: missHandler });
      try {
        const r1 = await env.runFlow({ target: 'miss_1' });
        assert.equal(r1.error.code, 'action_failed');
        assert.equal(r1.failed_step.action_code, 'not_found');
        assert.equal(env.row().consecutive_fail, 1);
        assert.equal(env.row().state, 'active');
        assert.equal(env.row().locked_reason, undefined);
        assert.equal(env.host.tools.has('lens_flow_ext_f'), true);
        assert.equal(r1.fallback_hint, undefined);

        const r2 = await env.runFlow({ target: 'miss_2' });
        assert.equal(r2.error.code, 'action_failed');
        assertSchemaValid(r2, 'flow_result');
        assert.equal(env.row().consecutive_fail, 2);
        assert.equal(env.row().state, 'disabled_failed');
        assert.equal(env.host.tools.has('lens_flow_ext_f'), false);
        assert.ok(typeof r2.fallback_hint === 'string' && r2.fallback_hint.includes('已连续 2 次失败'), String(r2.fallback_hint));
        assert.equal(fs.existsSync(env.seed.filePath), true);
        assert.equal(fs.existsSync(path.join(env.ws, '.lens', 'flows', '_history', 'ext_f@v1.json')), true);
        assert.ok(env.row().last_error && env.row().last_error.code === 'action_failed');
      } finally { env.close(); }
    }

    // ② 外发纯等待首步 expect NEVER（executed=0，不属 unknown）→ 连败计 2 → disabled_failed
    {
      const pureWaitExt = baseManifest({
        name: 'ext_f',
        risk: 'external_effect',
        confirm_mode: 'every',
        scenario: { process: 'msedge' },
        params: { type: 'object', properties: {}, required: [], additionalProperties: false },
        example: {},
        steps: [{ expect: { text: 'NEVER' }, expect_ms: 300 }, { do: { action: 'click', find: '保存' } }],
      });
      const env = await makeEnv({ manifest: pureWaitExt });
      try {
        const r1 = await env.runFlow({});
        assert.equal(r1.error.code, 'expect_failed');
        assert.equal(r1.executed_actions, 0);
        assert.ok(!r1.unknown);
        assert.equal(env.row().consecutive_fail, 1);
        assert.equal(env.row().state, 'active');
        const r2 = await env.runFlow({});
        assert.equal(r2.error.code, 'expect_failed');
        assertSchemaValid(r2, 'flow_result');
        assert.equal(env.row().consecutive_fail, 2);
        assert.equal(env.row().state, 'disabled_failed');
        assert.equal(env.host.tools.has('lens_flow_ext_f'), false);
        assert.ok(typeof r2.fallback_hint === 'string' && r2.fallback_hint.length > 0);
      } finally { env.close(); }
    }

    // ③ 非外发 loc_f 2 次仍 active（阈值 3）；3 次才停用
    {
      const locManifest = baseManifest({
        name: 'loc_f',
        params: flowArgs({ target: { type: 'string', minLength: 1, maxLength: 100 } }),
        example: { target: '按钮' },
        steps: [{ do: { action: 'click', find: '{{target}}' } }],
      });
      const env = await makeEnv({ manifest: locManifest, bridgeHandler: missHandler });
      try {
        await env.runFlow({ target: 'miss_a' });
        await env.runFlow({ target: 'miss_b' });
        assert.equal(env.row().consecutive_fail, 2);
        assert.equal(env.row().state, 'active');
        assert.equal(env.host.tools.has('lens_flow_loc_f'), true);
        const r3 = await env.runFlow({ target: 'miss_c' });
        assert.equal(env.row().consecutive_fail, 3);
        assert.equal(env.row().state, 'disabled_failed');
        assert.equal(env.host.tools.has('lens_flow_loc_f'), false);
        assert.ok(r3.fallback_hint);
      } finally { env.close(); }
    }

    // 对照：guard_blocked / ocr_unavailable 2 次均不触发停用；ambiguous 同 not_found；input_blocked 1 次即 unknown 锁
    for (const [label, findKey, expectedAc] of [['guard_blocked', '顶层失败', 'guard_blocked'], ['ocr_unavailable', '定位失败', 'ocr_unavailable']]) {
      const env = await makeEnv({ manifest: extFailManifest, bridgeHandler: (op, p) => defaultStubResponse(op, p) });
      try {
        // extFailManifest 用参数 find，包一层按 target 分流
        const env2 = env;
        void env2;
      } finally { env.close(); }
      const e2 = await makeEnv({
        manifest: extFailManifest,
        bridgeHandler: (op, p) => {
          if (op === 'act') return defaultStubResponse('act', { ...p, actions: [{ action: 'click', find: findKey }] });
          return defaultStubResponse(op, p);
        },
      });
      try {
        await e2.runFlow({ target: 'x1' });
        await e2.runFlow({ target: 'x2' });
        const row = e2.row();
        assert.equal(row.env_fails, 2, `${label} env_fails=2`);
        assert.equal(row.consecutive_fail, 0, `${label} consecutive_fail 不增`);
        assert.equal(row.state, 'active');
        assert.equal(row.locked_reason, undefined);
        assert.equal(e2.host.tools.has('lens_flow_ext_f'), true);
        void expectedAc;
      } finally { e2.close(); }
    }
    // ambiguous 同 not_found
    {
      const e2 = await makeEnv({
        manifest: extFailManifest,
        bridgeHandler: (op, p) => {
          if (op === 'act') return { ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'not_found', message: '多命中', detail: { ambiguous: true } } }] };
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await e2.runFlow({ target: 'dup' });
        assert.equal(r.failed_step.action_code, 'not_found');
        assert.equal(r.error.detail?.ambiguous, true);
        assert.equal(e2.row().consecutive_fail, 1);
        assert.equal(e2.row().state, 'active');
      } finally { e2.close(); }
    }
    // input_blocked 对照：不增连败而置 locked(unknown)
    {
      const e2 = await makeEnv({
        manifest: extFailManifest,
        bridgeHandler: (op, p) => {
          if (op === 'act') return defaultStubResponse('act', { ...p, actions: [{ action: 'click', find: '输入阻塞' }] });
          return defaultStubResponse(op, p);
        },
      });
      try {
        const r = await e2.runFlow({ target: 'ib' });
        assert.equal(r.unknown, true);
        assert.equal(r.error.code, 'action_failed');
        assert.equal(r.failed_step.action_code, 'input_blocked');
        assert.equal(e2.row().consecutive_fail, 0);
        assert.equal(e2.row().state, 'locked');
        assert.equal(e2.row().locked_reason, 'unknown');
        assert.equal(e2.host.tools.has('lens_flow_ext_f'), false);
      } finally { e2.close(); }
    }
  });

  suite.test('[E12] inflight 落盘顺序/写失败/遗留判定/只清自己/ask 批准后清理', async () => {
    const mkM = () => baseManifest({
      name: 'ext_i',
      risk: 'external_effect',
      confirm_mode: 'every',
      scenario: { process: 'msedge', title_contains: '选课系统' },
      params: flowArgs({ text: { type: 'string', minLength: 1, maxLength: 100 } }),
      example: { text: '样例文字' },
      steps: [{ do: { action: 'type', text: '{{text}}' } }],
    });

    // ① + ④d 正常成功顺序观测：入 activeRuns → 写 inflight → act → 删 inflight → 移出 activeRuns；并发两调用不交错
    {
      const home = freshDir('e12-home');
      const ws = freshDir('e12-ws');
      await seedApprovedFlow({ home, workspace: ws, manifest: mkM() });
      const wsKey = workspaceKeyFor(ws);
      const infPath = inflightFilePath(home, wsKey);
      const order = [];
      let activeSet = new Set();
      const trackingActive = {
        add(r) { order.push({ ev: 'active_add', run: r }); return activeSet.add(r); },
        delete(r) { order.push({ ev: 'active_delete', run: r }); return activeSet.delete(r); },
        has(r) { return activeSet.has(r); },
        get size() { return activeSet.size; },
      };
      const wrapFs = (overrides) => new Proxy(fs, {
        get(t, k) {
          if (Object.prototype.hasOwnProperty.call(overrides, k)) return overrides[k];
          const v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      const fsImpl = wrapFs({
        writeFileSync(target, data, opts) {
          if (String(target).includes(`inflight-${wsKey}.json`)) {
            let rid = null;
            try { rid = JSON.parse(String(data)).run_id; } catch {}
            order.push({ ev: 'inflight_write', run: rid });
          }
          return fs.writeFileSync(target, data, opts);
        },
        renameSync(from, to) {
          if (String(to) === infPath) {
            let rid = null;
            try { rid = JSON.parse(fs.readFileSync(to === infPath && fs.existsSync(from) ? from : to, 'utf8')).run_id; } catch {}
            try { if (!rid) rid = JSON.parse(fs.readFileSync(from, 'utf8')).run_id; } catch {}
            order.push({ ev: 'inflight_rename', run: rid });
          }
          return fs.renameSync(from, to);
        },
        rmSync(target, opts) {
          if (String(target) === infPath) {
            let rid = null;
            try { rid = JSON.parse(fs.readFileSync(target, 'utf8')).run_id; } catch {}
            order.push({ ev: 'inflight_rm', run: rid });
          }
          return fs.rmSync(target, opts);
        },
      });
      const host = createMockHost({ workspaceDir: ws });
      const bridge = makeStubBridge((op, payload) => {
        if (op === 'act') {
          // act 发出瞬间：inflight 文件已存在、字段齐全、run_id 已在 activeRuns、无参数原文
          assert.equal(fs.existsSync(infPath), true, 'act 瞬间 inflight 文件已存在');
          const infObj = JSON.parse(fs.readFileSync(infPath, 'utf8'));
          assert.equal(infObj.ws_key, wsKey);
          assert.equal(infObj.flow, 'ext_i');
          assert.equal(infObj.version, 1);
          assert.ok(/^[0-9a-f]{16}$/.test(infObj.params_sha8));
          assert.ok(Number.isInteger(infObj.started_at) && infObj.started_at >= 0);
          assert.ok(activeSet.has(infObj.run_id), 'act 瞬间 run_id 已在 activeRuns');
          assert.equal(fs.readFileSync(infPath, 'utf8').includes('机密注入文本ABC'), false, 'inflight 无参数原文');
          order.push({ ev: 'act_dispatch', run: infObj.run_id });
        }
        return defaultStubResponse(op, payload);
      });
      const handle = installFlows(host.ctx, {
        config: normalizeConfig({ home, flowsEnabled: true, takeover: true }), home, bridge, logger: makeSilentLogger(), fsImpl,
      });
      handle.manager.fsImpl = fsImpl;
      handle.manager.activeRuns = trackingActive;
      handle.manager.syncNow(null, ws);

      try {
        const res = await host.callTool('lens_flow_ext_i', { text: '机密注入文本ABC' }, 's_e12');
        assert.equal(res.ok, true, JSON.stringify(res));
        assertSchemaValid(res, 'flow_result');
        assert.equal(fs.existsSync(infPath), false, '结束后 inflight 文件已删');
        assert.equal(trackingActive.size, 0, '结束后 activeRuns 已清空');

        const idxOf = (ev, nth = 0) => {
          let c = -1;
          for (let i = 0; i < order.length; i += 1) {
            if (order[i].ev === ev) { c += 1; if (c === nth) return i; }
          }
          return -1;
        };
        const iAdd = idxOf('active_add');
        const iWrite = idxOf('inflight_write');
        const iRename = idxOf('inflight_rename');
        const iAct = idxOf('act_dispatch');
        const iRm = idxOf('inflight_rm');
        const iDel = idxOf('active_delete');
        assert.ok(iAdd >= 0 && iAdd < iWrite && iWrite < iRename && iRename < iAct && iAct < iRm && iRm < iDel,
          `顺序断言失败：${JSON.stringify(order.map((o) => o.ev))}`);

        // ④d 并发两调用（不同参数避免去重）成对操作不交错
        order.length = 0;
        const p1 = host.callTool('lens_flow_ext_i', { text: '并发甲' }, 's_e12');
        const p2 = host.callTool('lens_flow_ext_i', { text: '并发乙' }, 's_e12');
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.ok, true);
        assert.equal(r2.ok, true);
        const runSeq = order.filter((o) => o.ev === 'active_add').map((o) => o.run);
        assert.equal(runSeq.length, 2);
        assert.notEqual(runSeq[0], runSeq[1]);
        // 所有属于 run1 的事件下标都在任何 run2 事件下标之前（成对不交错）
        const eventsWithRun = order.filter((o) => o.run && (o.ev.startsWith('inflight_') || o.ev.startsWith('active_')));
        const runsTouched = eventsWithRun.map((o) => o.run);
        const firstR = runsTouched[0];
        const switchIdx = runsTouched.findIndex((r) => r !== firstR);
        assert.ok(switchIdx > 0);
        assert.ok(runsTouched.slice(switchIdx).every((r) => r !== firstR), '同一 run 的 inflight 成对操作不交错');
        assert.equal(trackingActive.size, 0);

        // ② 失败/暂停路径后 inflight 也不残留
        bridge.state.paused = true;
        bridge.state.pausedKind = 'panic';
        const rPaused = await host.callTool('lens_flow_ext_i', { text: '暂停测试词' }, 's_e12');
        assert.equal(rPaused.ok, false);
        assert.equal(rPaused.error.code, 'user_paused');
        assert.equal(fs.existsSync(infPath), false);
        assert.equal(trackingActive.size, 0);
        bridge.state.paused = false;
      } finally {
        host.dispose();
      }
    }

    // ③ inflight 写失败 → internal_error、0 act、env_fails++、不增连败、移出 activeRuns
    {
      const home = freshDir('e12f-home');
      const ws = freshDir('e12f-ws');
      await seedApprovedFlow({ home, workspace: ws, manifest: mkM() });
      const wsKey = workspaceKeyFor(ws);
      const realSet = new Set();
      const trackingActive = { add: (r) => realSet.add(r), delete: (r) => realSet.delete(r), has: (r) => realSet.has(r), get size() { return realSet.size; } };
      const fsImpl = new Proxy(fs, {
        get(t, k) {
          if (k === 'writeFileSync') {
            return (target, ...rest) => {
              if (String(target).includes(`inflight-${wsKey}.json`)) {
                const e = new Error('模拟 inflight 磁盘写入失败 EACCES');
                e.code = 'EACCES';
                throw e;
              }
              return fs.writeFileSync(target, ...rest);
            };
          }
          const v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      const host = createMockHost({ workspaceDir: ws });
      const bridge = makeStubBridge();
      const handle = installFlows(host.ctx, {
        config: normalizeConfig({ home, flowsEnabled: true, takeover: true }), home, bridge, logger: makeSilentLogger(), fsImpl,
      });
      handle.manager.fsImpl = fsImpl;
      handle.manager.activeRuns = trackingActive;
      handle.manager.syncNow(null, ws);
      try {
        const res = await host.callTool('lens_flow_ext_i', { text: '不会发出的文字' }, 's_e12');
        assert.equal(res.ok, false);
        assert.equal(res.error.code, 'internal_error', JSON.stringify(res.error));
        assertSchemaValid(res, 'flow_result');
        assert.equal(bridge.calls.filter((c) => c.op === 'act').length, 0, 'inflight 写失败 0 act');
        assert.equal(trackingActive.size, 0, '失败后移出 activeRuns');
        assert.equal(realSet.size, 0);
        const row = readLedgerValidated(home, wsKey).flows.ext_i;
        assert.equal(row.env_fails, 1, 'env_fails+1');
        assert.equal(row.consecutive_fail, 0, '不增连败');
        assert.equal(row.state, 'active', '不置锁');
      } finally { host.dispose(); }
    }

    // ④ 遗留判定 A（run_id 不属 activeRuns → locked(inflight)、保留文件、其它 flow 正常、零引擎请求）与 ④b（在跑 run 不算遗留）
    {
      const home = freshDir('e12l-home');
      const ws = freshDir('e12l-ws');
      await seedApprovedFlow({ home, workspace: ws, manifest: mkM() });
      await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'other_ok', description: '同工作区正常流程；不受遗留 inflight 影响' }) });
      const wsKey = workspaceKeyFor(ws);
      const infPath = inflightFilePath(home, wsKey);
      fs.mkdirSync(path.dirname(infPath), { recursive: true });
      fs.writeFileSync(infPath, JSON.stringify({
        ws_key: wsKey, run_id: 'r_foreign_legacy_001', flow: 'ext_i', version: 1,
        params_sha8: 'c'.repeat(16), started_at: Date.now(),
      }), 'utf8');

      const host = createMockHost({ workspaceDir: ws });
      const bridge = makeStubBridge();
      const handle = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true, takeover: true }), home, bridge, logger: makeSilentLogger() });
      try {
        handle.manager.syncNow(null, ws);
        const st = await host.callTool('lens_flow', { action: 'status' }, 's_e12');
        const lg = readLedgerValidated(home, wsKey);
        assert.equal(lg.flows.ext_i.state, 'locked');
        assert.equal(lg.flows.ext_i.locked_reason, 'inflight');
        assert.equal(fs.existsSync(infPath), true, '遗留 inflight 文件保留不自动删');
        assert.equal(host.tools.has('lens_flow_ext_i'), false);
        assert.equal(lg.flows.other_ok.state, 'active');
        assert.equal(host.tools.has('lens_flow_other_ok'), true);
        assert.equal(st.inflight.length, 1);
        assert.ok(st.warnings.some((w) => /遗留 inflight|inflight/.test(w)));
        assert.equal(bridge.calls.length, 0, '遗留判定零引擎请求');

        // 清理遗留：经 ask 批准 install 就地重审（locked 允许就地）→ 解锁 + 删除遗留文件
        const rInst = await host.callTool('lens_flow', { action: 'install', name: 'ext_i', user_confirmed: true }, 's_e12');
        assert.equal(rInst.ok, true, JSON.stringify(rInst));
        assert.equal(readLedgerValidated(home, wsKey).flows.ext_i.state, 'active');
        assert.equal(fs.existsSync(infPath), false, 'install 批准后遗留文件删除');
        assert.equal(host.tools.has('lens_flow_ext_i'), true);

        // ④b 本进程在跑 run：act 延迟挂起时 status/sync 不判遗留
        let releaseAct = null;
        const gate = new Promise((resolve) => { releaseAct = resolve; });
        bridge.calls.length = 0;
        // 替换 bridge handler 行为：包一层 request
        const origReq = bridge.request.bind(bridge);
        let actEntered = false;
        bridge.request = async (op, payload, opts) => {
          if (op === 'act' && !actEntered) {
            actEntered = true;
            await gate;
          }
          return origReq(op, payload, opts);
        };
        const pRun = host.callTool('lens_flow_ext_i', { text: '本进程在跑文本' }, 's_run');
        for (let i = 0; i < 100 && !fs.existsSync(infPath); i += 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(fs.existsSync(infPath), true, '在跑 run 已写 inflight');
        assert.equal(actEntered, true);
        const infMid = JSON.parse(fs.readFileSync(infPath, 'utf8'));
        assert.equal(handle.manager.activeRuns.has(infMid.run_id), true, '在跑 run_id ∈ activeRuns');

        const stMid = await host.callTool('lens_flow', { action: 'status' }, 's_other');
        assert.equal(stMid.inflight.length, 0, '本进程在跑 run 不计入 status.inflight 遗留');
        assert.equal(stMid.warnings.some((w) => w.includes('发现遗留 inflight')), false);
        assert.equal(readLedgerValidated(home, wsKey).flows.ext_i.state, 'active', '在跑 run 不置 locked');
        assert.equal(host.tools.has('lens_flow_ext_i'), true, '在跑 flow 工具仍注册');
        assert.equal(fs.existsSync(infPath), true, '在跑 inflight 文件未被删');

        releaseAct();
        const rDone = await pRun;
        assert.equal(rDone.ok, true, JSON.stringify(rDone));
        assert.equal(fs.existsSync(infPath), false, 'run 结束后自己 inflight 已删');

        // ④c finally 只清自己：act 内把 inflight 文件改写成别的 run_id → 结束不被误删
        const origReq2 = bridge.request.bind(bridge);
        bridge.request = async (op, payload, opts) => {
          if (op === 'act') {
            fs.writeFileSync(infPath, JSON.stringify({
              ws_key: wsKey, run_id: 'r_other_active_run_999', flow: 'ext_i', version: 1,
              params_sha8: 'd'.repeat(16), started_at: Date.now(),
            }), 'utf8');
          }
          return origReq2(op, payload, opts);
        };
        const rMine = await host.callTool('lens_flow_ext_i', { text: '只清自己测试文本' }, 's_mine');
        assert.equal(rMine.ok, true);
        assert.equal(fs.existsSync(infPath), true, '他人 run_id 的 inflight 文件未被误删');
        assert.equal(JSON.parse(fs.readFileSync(infPath, 'utf8')).run_id, 'r_other_active_run_999');
        assert.equal(handle.manager.activeRuns.size, 0, '本进程 activeRuns 已清空（run_id 不相符也不卡 activeRuns）');
        fs.rmSync(infPath, { force: true });
      } finally {
        host.dispose();
      }
    }

    // ④d 补充同 wsKey 并发串行已在 ① 验证；这里测 ⑤ 拒绝/缺 ask 保留与 retire 不恢复
    {
      const env = await makeEnv({ manifest: mkM() });
      try {
        const infP = inflightFilePath(env.home, env.wsKey);
        const writeLegacy = () => fs.writeFileSync(infP, JSON.stringify({
          run_id: 'r_legacy_for_lock_mgmt', ws_key: env.wsKey, flow: 'ext_i', version: 1,
          params_sha8: 'e'.repeat(16), started_at: Date.now(),
        }), 'utf8');
        writeLegacy();
        handleLegacySync(env);
        assert.equal(env.row().state, 'locked');
        assert.equal(env.row().locked_reason, 'inflight');

        // ask 拒绝 → 文件仍在、锁不变、无 flow 结果码
        env.host.ask.setMode('reject');
        const rRej = await env.host.callTool('lens_flow', { action: 'rollback', name: 'ext_i', version: 1, user_confirmed: true, unlock: true }, 's_e12');
        assert.ok(!rRej || rRej.ok !== true);
        assert.equal(rRej?.error?.code, 'user_rejected', '宿主拒绝走宿主拒绝码而非 flow 码');
        assert.equal(env.row().state, 'locked');
        assert.equal(fs.existsSync(infP), true);

        // 缺 ask 能力 → host_approval_unavailable、文件仍在、锁不变、ask 增量 0
        env.host.ask.setMode('approve');
        env.host.ask.setAvailable(false);
        const askBefore = env.host.ask.calls.length;
        const rNoAsk = await env.host.callTool('lens_flow', { action: 'rollback', name: 'ext_i', version: 1, user_confirmed: true, unlock: true }, 's_e12');
        assert.equal(rNoAsk.error?.code, 'host_approval_unavailable');
        assert.equal(env.host.ask.calls.length - askBefore, 0);
        assert.equal(env.row().state, 'locked');
        assert.equal(fs.existsSync(infP), true);
        env.host.ask.setAvailable(true);

        // retire + ask 批准 → state retired、工具不恢复、遗留文件删除
        const rRet = await env.host.callTool('lens_flow', { action: 'retire', name: 'ext_i', user_confirmed: true }, 's_e12');
        assert.equal(rRet.ok, true);
        assert.equal(env.row().state, 'retired');
        assert.equal(fs.existsSync(infP), false);
        assert.equal(env.host.tools.has('lens_flow_ext_i'), false);
        // 再调 executeFlowTool 返回 flow_disabled（retired）
        const rDis = await env.handle.manager.executeFlowTool('ext_i', { text: 'x' }, env.host.execFor('s_e12'));
        assert.equal(rDis.error.code, 'flow_disabled');
        // 再启用走 install 就地重新审批（无草稿但 flows 文件在且 retired ∈ inPlaceStates）
        const rRe = await env.host.callTool('lens_flow', { action: 'install', name: 'ext_i', user_confirmed: true }, 's_e12');
        assert.equal(rRe.ok, true, JSON.stringify(rRe));
        assert.equal(env.row().state, 'active');
        assert.equal(env.host.tools.has('lens_flow_ext_i'), true);

        // locked_reason 取值恒在 unknown / inflight 之内
        const lgNow = readLedgerValidated(env.home, env.wsKey);
        for (const r of Object.values(lgNow.flows)) {
          if (r.locked_reason !== undefined && r.locked_reason !== null) assert.ok(['unknown', 'inflight'].includes(r.locked_reason));
        }
      } finally { env.close(); }
    }

    function handleLegacySync(env) { env.handle.manager.syncNow(null, env.ws); }
  });

  suite.test('[E13] install 就地重新审批复位语义与草稿优先', async () => {
    const home = freshDir('e13-home');
    const ws = freshDir('e13-ws');
    const mkNamed = (name, version = 2) => baseManifest({
      name,
      version,
      description: `流程 ${name} 的原版说明文字；用于就地重审测试；不提交表单`,
    });
    const states = ['locked', 'hidden', 'stale', 'retired'];
    const seeds = {};
    const now = Date.now();
    for (const st of states) {
      const name = `s_${st}`;
      const s = await seedApprovedFlow({
        home, workspace: ws, manifest: mkNamed(name, 2), state: st, now,
        extraRow: {
          consecutive_fail: 2, env_fails: 3, consecutive_gate_block: 2, runs: 10, ok: 8, fail: 2,
          last_error: { code: 'action_failed', step: 1, at: now - 1000 },
        },
      });
      seeds[name] = s;
    }
    // 额外 locked + 遗留 inflight
    await seedApprovedFlow({
      home, workspace: ws, manifest: mkNamed('s_lkinf', 2), state: 'locked', now,
      extraRow: { locked_reason: 'inflight', locked_at: now - 5000 },
    });
    seeds.s_lkinf = { filePath: path.join(ws, '.lens', 'flows', 's_lkinf.json') };

    // 已变升版 needs_reapproval
    const mUp = mkNamed('s_up', 2);
    await seedApprovedFlow({
      home, workspace: ws, manifest: mUp, state: 'needs_reapproval', now,
      extraRow: { consecutive_fail: 2, env_fails: 1 },
    });
    const upPath = path.join(ws, '.lens', 'flows', 's_up.json');
    const mUpNew = { ...mUp, version: 3, description: 's_up 修改后升版到 v3 的新说明文字；验证升版就地重审' };
    fs.writeFileSync(upPath, JSON.stringify(mUpNew, null, 2), 'utf8');
    const upNewBytes = fs.readFileSync(upPath);

    // 草稿优先 draft_first（flows 为 needs_reapproval 可就地，但 _drafts 有更高版本草稿）
    const mDfFlow = mkNamed('draft_first', 2);
    await seedApprovedFlow({
      home, workspace: ws, manifest: mDfFlow, state: 'needs_reapproval', now,
      extraRow: { consecutive_fail: 1 },
    });
    const mDfDraft = { ...mkNamed('draft_first', 4), description: 'draft_first 全新草稿说明文字版本四；草稿优先验证用' };
    const dfDraftPath = writeFlowFile(ws, 'draft_first.json', mDfDraft, '_drafts');
    const dfDraftBytes = fs.readFileSync(dfDraftPath);

    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    const e13Handle = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true, takeover: true }), home, bridge, logger: makeSilentLogger() });
    e13Handle.manager.syncNow(null, ws);
    const wsKey = workspaceKeyFor(ws);
    const historyDir = path.join(ws, '.lens', 'flows', '_history');
    const histCount = () => fs.readdirSync(historyDir).filter((f) => f.endsWith('.json')).length;

    try {
      for (const st of states) {
        const name = `s_${st}`;
        const p = path.join(ws, '.lens', 'flows', `${name}.json`);
        const bytesBefore = fs.readFileSync(p);
        const mtimeBefore = fs.statSync(p).mtimeMs;
        const hcBefore = histCount();
        const histLenBefore = readLedgerValidated(home, wsKey).flows[name].history.length;
        const askBefore = host.ask.calls.length;

        const res = await host.callTool('lens_flow', { action: 'install', name, user_confirmed: true }, 's_e13');
        assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
        assert.equal(host.ask.calls.length - askBefore, 1, `${name} install 恰 1 次 ask`);
        assert.equal(res.registered_as, `lens_flow_${name}`);
        assert.equal(res.version, 2, 'version 保持原值不 +1');
        assert.equal(res.risk, 'local_write');
        assert.equal(typeof res.active_count, 'number');
        assert.equal(res.confirm_mode, null);

        assert.deepEqual(fs.readFileSync(p), bytesBefore, '文件字节不变');
        assert.equal(fs.statSync(p).mtimeMs, mtimeBefore, 'mtime 不变（不重写文件）');
        assert.equal(histCount(), hcBefore, '_history 文件数不增');
        const row = readLedgerValidated(home, wsKey).flows[name];
        assert.equal(row.history.length, histLenBefore, 'history[] 无新增');
        assert.equal(row.approved_sha256, sha256Hex(bytesBefore));
        assert.equal(row.state, 'active');
        assert.equal(row.version, 2);
        assert.equal(row.confirmed_runs, 0);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.consecutive_gate_block, 0);
        assert.equal(row.env_fails, 0);
        assert.equal(row.locked_reason, null);
        assert.equal(row.stale_reason, null);
        assert.equal(row.confirm_mode, null);

        assert.equal(host.tools.has(`lens_flow_${name}`), true, `${name} 工具恢复`);
        assert.deepEqual(host.tools.get(`lens_flow_${name}`).parameters, mkNamed(name, 2).params);

        const instAudits = readAuditLines(home, wsKey).filter((l) => l.event === 'install' && l.flow === name);
        assert.equal(instAudits.length, 1);
        assert.ok(instAudits[0].outcome && String(instAudits[0].outcome).includes('in_place'), `审计可辨识就地来源：${JSON.stringify(instAudits[0])}`);
      }

      // ② 已变升版 s_up（version 3）
      {
        const hcBefore = histCount();
        const askBefore = host.ask.calls.length;
        const res = await host.callTool('lens_flow', { action: 'install', name: 's_up', user_confirmed: true }, 's_e13');
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(host.ask.calls.length - askBefore, 1);
        assert.equal(res.version, 3);
        assert.deepEqual(fs.readFileSync(upPath), upNewBytes, '就地重审不改写文件本身');
        assert.deepEqual(fs.readFileSync(path.join(historyDir, 's_up@v3.json')), upNewBytes, '被批准字节归档 @v3');
        assert.equal(histCount(), hcBefore + 1);
        const row = readLedgerValidated(home, wsKey).flows.s_up;
        assert.equal(row.version, 3);
        assert.equal(row.approved_sha256, sha256Hex(upNewBytes));
        assert.equal(row.state, 'active');
        assert.equal(row.history[row.history.length - 1].reason, 'reapprove');
        assert.equal(row.history[row.history.length - 1].version, 3);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.env_fails, 0);
        assert.equal(host.tools.has('lens_flow_s_up'), true);
      }

      // ③ locked + 遗留 inflight：install 后文件删除、清锁、工具恢复
      {
        const infP = inflightFilePath(home, wsKey);
        // 注意同一 ws 只能有一个 inflight 文件；先确认其它流程已 active
        fs.writeFileSync(infP, JSON.stringify({
          run_id: 'r_legacy_e13_inf', ws_key: wsKey, flow: 's_lkinf', version: 2,
          params_sha8: 'f'.repeat(16), started_at: Date.now(),
        }), 'utf8');
        e13Handle.manager.syncNow(null, ws);
        assert.equal(readLedgerValidated(home, wsKey).flows.s_lkinf.state, 'locked');
        const res = await host.callTool('lens_flow', { action: 'install', name: 's_lkinf', user_confirmed: true }, 's_e13');
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(fs.existsSync(infP), false, '遗留 inflight 已删除');
        const row = readLedgerValidated(home, wsKey).flows.s_lkinf;
        assert.equal(row.state, 'active');
        assert.equal(row.locked_reason, null);
        assert.equal(host.tools.has('lens_flow_s_lkinf'), true);
      }

      // ④ 草稿优先 draft_first
      {
        const res = await host.callTool('lens_flow', { action: 'install', name: 'draft_first', user_confirmed: true }, 's_e13');
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.version, 4, '安装草稿版本而非 flows 旧版本');
        assert.equal(fs.existsSync(dfDraftPath), false, '_drafts 草稿移走');
        assert.deepEqual(fs.readFileSync(path.join(ws, '.lens', 'flows', 'draft_first.json')), dfDraftBytes);
        const row = readLedgerValidated(home, wsKey).flows.draft_first;
        assert.equal(row.version, 4);
        assert.equal(row.state, 'active');
        assert.equal(row.history[row.history.length - 1].reason, 'install');
        assert.equal(host.tools.has('lens_flow_draft_first'), true);
      }
    } finally {
      host.dispose();
    }
    void seeds;
  });

  suite.test('[E14] 账本损坏 .bak 恢复 / 全坏 fail-closed / 原子写失败保旧 / 审计失败不阻断与轮转', async () => {
    const home = freshDir('e14-home');
    const ws = freshDir('e14-ws');
    const m = baseManifest({ name: 'demo', description: 'E14 账本容错验证流程说明；主备恢复测试用；不提交' });
    const seed = await seedApprovedFlow({ home, workspace: ws, manifest: m });
    const wsKey = workspaceKeyFor(ws);
    const mainP = ledgerFilePath(home, wsKey);
    const bakP = `${mainP}.bak`;

    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    const logger = makeSilentLogger();
    const handle = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger });
    handle.manager.syncNow(null, ws);

    try {
      // 先产生一次合法写入让主/备都存在，再明确构造 .bak 内容
      const lgA = readLedger(home, wsKey);
      const lgBakContent = JSON.parse(JSON.stringify(lgA));
      lgBakContent.flows.demo.runs = 5;
      lgBakContent.flows.demo.ok = 5;
      lgBakContent.flows.demo.fail = 0;
      writeLedgerAtomic(home, wsKey, lgBakContent, { now: Date.now() });
      // 再写一次使 .bak 等于 lgBakContent
      const lgNext = JSON.parse(JSON.stringify(readLedger(home, wsKey)));
      lgNext.flows.demo.runs = 8;
      lgNext.flows.demo.ok = 8;
      writeLedgerAtomic(home, wsKey, lgNext, { now: Date.now() + 1 });
      assert.equal(fs.existsSync(bakP), true, '.bak 已生成');
      assert.equal(JSON.parse(fs.readFileSync(bakP, 'utf8')).flows.demo.runs, 5, '.bak 是上一版合法账本');

      // ① 主账本写坏（截断非法 JSON）→ .bak 恢复
      fs.writeFileSync(mainP, '{"schema":1,"ws_key":"broken', 'utf8');
      const stRec = await host.callTool('lens_flow', { action: 'status' }, 's_e14');
      assert.equal(host.tools.has('lens_flow_demo'), true, '按 .bak 恢复注册');
      assert.equal(stRec.ledger_error, null, 'status 不报账本损坏错误');
      const recLg = readLedger(home, wsKey);
      assertSchemaValid(recLg, 'flow_ledger');
      assert.equal(recLg.flows.demo.runs, 5, 'readLedger 从 .bak 恢复到 runs=5');
      const rRun = await host.callTool('lens_flow_demo', { text: '恢复后跑通' }, 's_e14');
      assert.equal(rRun.ok, true, JSON.stringify(rRun));
      assertSchemaValid(rRun, 'flow_result');
      assert.equal(readLedgerValidated(home, wsKey).flows.demo.runs, 6, '下次写账本已修复主文件且 runs 5→6');

      // ② 主与 .bak 都坏 → fail-closed
      const corruptMain = '{"schema":1,"flows":{"demo":{"broken":';
      const corruptBak = 'NOT JSON AT ALL {{{';
      fs.writeFileSync(mainP, corruptMain, 'utf8');
      fs.writeFileSync(bakP, corruptBak, 'utf8');
      handle.manager.syncNow(null, ws);
      const stBad = await host.callTool('lens_flow', { action: 'status' }, 's_e14');
      assert.equal(host.tools.has('lens_flow_demo'), false, '全坏时不注册任何 flow');
      assert.deepEqual([...host.tools.keys()].filter((k) => k.startsWith('lens_flow_')), []);
      assert.ok(host.tools.has('lens_flow'), 'lens_flow 管理工具仍可调用');
      assert.equal(stBad.ledger_error !== null || stBad.errors.length > 0, true, 'status 返回明确错误');
      assert.equal(fs.readFileSync(mainP, 'utf8'), corruptMain, '不覆盖损坏主文件（保留现场）');
      assert.equal(fs.readFileSync(bakP, 'utf8'), corruptBak, '不覆盖损坏 .bak');
      const bBefore = bridge.calls.length;
      const rDis = await handle.manager.executeFlowTool('demo', { text: 'x' }, host.execFor('s_e14'));
      assert.equal(rDis.ok, false);
      assert.equal(bridge.calls.length, bBefore, '全坏零引擎请求');

      // ③ 原子写注入失败不破坏旧主账本（先恢复一个合法主账本）
      const goodLedger = JSON.parse(JSON.stringify(lgA));
      writeLedgerAtomic(home, wsKey, goodLedger, { now: Date.now() });
      handle.manager.syncNow(null, ws);
      const beforeGood = fs.readFileSync(mainP, 'utf8');
      const modLedger = JSON.parse(JSON.stringify(goodLedger));
      modLedger.flows.demo.runs = 99;
      const wFail1 = writeLedgerAtomic(home, wsKey, modLedger, {
        now: Date.now() + 10,
        failAfterTmp: () => { throw new Error('模拟 tmp 写入后、rename 前中断'); },
      });
      assert.equal(wFail1.ok, false, '注入 failAfterTmp 后原子写返回失败');
      assert.equal(fs.readFileSync(mainP, 'utf8'), beforeGood, '主账本仍是旧内容完整可读');

      // 模拟 renameSync 抛错（注入 fsImpl）
      const fsFailRename = new Proxy(fs, {
        get(t, k) {
          if (k === 'renameSync') {
            return (from, to) => {
              if (String(to) === mainP) throw new Error('模拟 rename 失败 EPERM');
              return fs.renameSync(from, to);
            };
          }
          const v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      const wFail2 = writeLedgerAtomic(home, wsKey, modLedger, { now: Date.now() + 20, fsImpl: fsFailRename });
      assert.equal(wFail2.ok, false);
      assert.equal(fs.readFileSync(mainP, 'utf8'), beforeGood, 'rename 失败后主账本字节未变（无半截 JSON）');
      assert.ok(JSON.parse(fs.readFileSync(mainP, 'utf8')).flows.demo);
      // 残留 tmp 不影响读取
      const lgRead = readLedger(home, wsKey);
      assert.ok(lgRead.flows.demo);

      // ④a 审计写失败（appendFileSync 抛 EACCES）不阻断 run：run 仍 ok、账本照常更新、日志记 warn
      handle.manager.syncNow(null, ws);
      const warnCountBefore = logger.items.filter((l) => l.level === 'warn').length;
      const rowsBefore = readLedgerValidated(home, wsKey).flows.demo.runs;
      const fsAuditFail = new Proxy(fs, {
        get(t, k) {
          if (k === 'appendFileSync') {
            return (target, ...rest) => {
              if (String(target).endsWith('.audit.jsonl')) {
                const err = new Error('模拟审计文件只读 EACCES');
                err.code = 'EACCES';
                throw err;
              }
              return fs.appendFileSync(target, ...rest);
            };
          }
          const v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      handle.manager.fsImpl = fsAuditFail;
      const rAuditOk = await host.callTool('lens_flow_demo', { text: '审计失败也照常跑通' }, 's_e14');
      assert.equal(rAuditOk.ok, true, `审计写失败不阻断 run：${JSON.stringify(rAuditOk)}`);
      assert.equal(readLedgerValidated(home, wsKey).flows.demo.runs, rowsBefore + 1, '账本正常累加');
      assert.ok(logger.items.filter((l) => l.level === 'warn').length > warnCountBefore, '审计失败记 warn 日志');
      handle.manager.fsImpl = fs;

      // ④b 审计轮转（小 maxBytes → 生成 .audit.jsonl.1，主文件仍是合法 JSONL）
      const directAuditPath = auditFilePath(home, wsKey);
      fs.rmSync(directAuditPath, { force: true });
      fs.rmSync(`${directAuditPath}.1`, { force: true });
      for (let i = 0; i < 8; i += 1) {
        const r = appendAudit(home, wsKey, {
          ts: Date.now() + i,
          run_id: `r_rot_${i}`,
          flow: 'demo',
          event: 'run',
          risk: 'local_write',
          confirm_mode: null,
          outcome: 'ok',
          steps_total: 2,
          steps_done: 2,
          elapsed_ms: 123,
          params: { text: { len: 12, sha8: '0123456789abcdef' } },
        }, { maxBytes: 300 });
        assert.equal(r.ok, true);
      }
      assert.equal(fs.existsSync(`${directAuditPath}.1`), true, '审计超过阈值轮转出 .1 文件');
      const mainLines = fs.readFileSync(directAuditPath, 'utf8').trim().split('\n').filter(Boolean);
      assert.ok(mainLines.length >= 1);
      for (const line of mainLines) {
        const obj = JSON.parse(line);
        assertSchemaValid(obj, 'flow_audit_line');
        assert.equal(JSON.stringify(obj).includes('恢复后跑通'), false);
      }
      void seed;
    } finally {
      handle.manager.fsImpl = fs;
      host.dispose();
    }
  });
}
