// 附录 B · F 信号与动态段（F01–F07，共 7 例）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { installFlows, skeletonForActions } from '../../lib/flows.js';
import { registerTools } from '../../lib/tools.js';
import { normalizeConfig } from '../../lib/config.js';
import { workspaceKeyFor, sha256Hex16 } from '../../lib/flowSchema.js';
import { writeSignalsAtomic, readLedger, ledgerFilePath } from '../../lib/flowLedger.js';
import { createMockHost } from '../mock-host.mjs';
import {
  freshDir,
  baseManifest,
  makeStubBridge,
  defaultStubResponse,
  makeSilentLogger,
  seedApprovedFlow,
  assertSchemaValid,
  edgeWindow,
} from './harness.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

function signalsFilePath(ws) {
  return path.join(ws, '.lens', 'flows', '_signals.json');
}

async function makeFEnv({ cfg = {}, nowFn, withCoreTools = true, manifest = null, bridgeHandler = null } = {}) {
  const home = freshDir('f-home');
  const ws = freshDir('f-ws');
  const host = createMockHost({ workspaceDir: ws });
  const bridge = makeStubBridge(bridgeHandler ?? ((op, p) => {
    if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
    return defaultStubResponse(op, p);
  }));
  const config = normalizeConfig({ home, flowsEnabled: true, flowSignals: true, takeover: true, ...cfg });
  const logger = makeSilentLogger();
  logger.warnings = [];
  const origWarn = logger.warn;
  logger.warn = (...a) => { logger.warnings.push(a.map(String).join(' ')); origWarn?.(...a); };

  const handle = installFlows(host.ctx, { config, home, bridge, logger, ...(nowFn ? { now: nowFn } : {}) });
  if (nowFn) handle.manager.now = nowFn;
  let disposeCore = () => {};
  if (withCoreTools) {
    disposeCore = registerTools(host.ctx, { bridge, config, home, engineSpec: null, logger, hotkeys: null });
  }
  if (manifest) {
    await seedApprovedFlow({ home, workspace: ws, manifest });
  }
  handle.manager.syncNow(null, ws);

  const p = signalsFilePath(ws);
  return {
    home, ws, wsKey: workspaceKeyFor(ws), host, bridge, config, logger, handle, manager: handle.manager,
    sigRaw() { return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; },
    sig() {
      if (!fs.existsSync(p)) return null;
      const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
      assertSchemaValid(obj, 'flow_signals', '信号文件');
      assert.ok(Buffer.byteLength(JSON.stringify(obj), 'utf8') <= 8192, '信号文件 ≤8192 B');
      assert.ok(obj.signals.length <= 64, '信号 ≤64 条');
      return obj;
    },
    writeSig(obj) { writeSignalsAtomic(ws, obj, { now: nowFn ? nowFn() : Date.now(), logger }); },
    ctxFor(sid = 's_f', workspace = ws) { return { agent: { session: { id: sid } }, sessionId: sid, workspace }; },
    section() {
      const s = host.sections.find((x) => x.name === 'dsh-lens-flows');
      assert.ok(s, '动态段已注册');
      assert.equal(s.order, 123);
      return s;
    },
    close() {
      try { handle.manager.dispose(); } catch {}
      try { disposeCore(); } catch {}
      host.dispose();
      host.cleanup();
    },
  };
}

const resultsOk = (actions) => actions.map((a, i) => ({ index: i, action: a.action, ok: true }));

function feedBatch(manager, { sessionId = 's_f', actions, results = null, ok = true, workspace, noProgress = false, toolName = 'lens_act', extra = {} }) {
  manager.onActSuccess({
    sessionId,
    workspace,
    actions,
    results: results ?? resultsOk(actions),
    ok,
    noProgress,
    toolName,
    ...extra,
  });
}

function collectAllFileTexts(dir) {
  let out = '';
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        try { out += `\n/*FILE:${full}*/\n` + fs.readFileSync(full, 'utf8'); } catch {}
      }
    }
  };
  walk(dir);
  return out;
}

export function registerGroupF(suite) {
  suite.group('F');

  suite.test('[F01] 只记骨架、不含原文；lens_flow_* 不触发', async () => {
    let clock = Date.UTC(2026, 11, 25, 4, 0, 0);
    const nowFn = () => clock;
    const m = baseManifest({
      name: 'f1_flow',
      params: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['text'], additionalProperties: false },
      example: { text: '常规' },
    });
    const env = await makeFEnv({
      nowFn,
      manifest: m,
      bridgeHandler: (op, p) => {
        if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow({ title: '选课系统 秘密窗口标题ABC' })], count: 1 };
        if (op === 'act') {
          return {
            ok: true,
            results: p.actions.map((a, i) => ({ index: i, action: a.action, ok: true })),
            post: { shot: 12, image: null, texts: [{ text: 'OCR机密行999' }] },
          };
        }
        return defaultStubResponse(op, p);
      },
    });
    try {
      const batch = [
        { action: 'click', find: '机密正文XYZ' },
        { action: 'type', text: '提交订单' },
      ];
      // ① 两次成功多步 lens_act（真走 lens_act 工具与记录器）+ ② 每次 turn 结束结算
      for (let i = 0; i < 2; i += 1) {
        const r = await env.host.callTool('lens_act', { actions: batch }, 's_f01');
        assert.equal(r.ok, true, JSON.stringify(r));
        await env.host.endTurn('s_f01');
        clock += 1000;
      }
      const sig = env.sig();
      assert.ok(sig, '_signals.json 在工作区生成');
      assert.ok(!fs.existsSync(signalsFilePath(env.home)), '不在 home 生成 _signals.json');
      assert.equal(sig.schema, 1);
      assert.equal(sig.signals.length, 1);
      assert.equal(sig.signals[0].count, 2, '两次成功批次计数 2');
      assert.equal(sig.signals[0].first_at, Date.UTC(2026, 11, 25, 4, 0, 0));
      assert.equal(sig.signals[0].last_at, Date.UTC(2026, 11, 25, 4, 0, 1));

      const raw = env.sigRaw();
      assert.ok(Buffer.byteLength(raw, 'utf8') <= 8192);
      for (const secret of ['机密正文XYZ', '提交订单', '秘密窗口标题ABC', 'OCR机密行999']) {
        assert.ok(!raw.includes(secret), `_signals.json 不含 ${secret}`);
      }

      // ③ 调一次 lens_flow_<name>（active flow）后再结算 → 指纹计数不变、账本 runs 增加
      const runsBefore = env.manager.status(null, env.ws).flows.active.find((x) => x.name === 'f1_flow')?.runs ?? 0;
      void runsBefore;
      const ledgerBefore = readLedger(env.home, env.wsKey).flows.f1_flow;
      const rFlow = await env.host.callTool('lens_flow_f1_flow', { text: '流程参数秘密值' }, 's_f01');
      assert.equal(rFlow.ok, true, JSON.stringify(rFlow));
      await env.host.endTurn('s_f01');
      const sigAfter = env.sig();
      assert.deepEqual(sigAfter.signals.map((s) => [s.fp, s.count]), sig.signals.map((s) => [s.fp, s.count]), 'lens_flow_* 不改变信号计数');
      const ledgerAfter = readLedger(env.home, env.wsKey).flows.f1_flow;
      assert.equal(ledgerAfter.runs, ledgerBefore.runs + 1, 'lens_flow_* 只计账本用量');
      assert.equal(ledgerAfter.ok, (ledgerBefore.ok ?? 0) + 1);

      // lastSuccessfulAct 只存在内存：flow 框架写入范围（.lens/flows 与 home/flows）不含键入原文
      const flowFilesText = collectAllFileTexts(path.join(env.ws, '.lens', 'flows')) + collectAllFileTexts(path.join(env.home, 'flows'));
      assert.ok(!flowFilesText.includes('流程参数秘密值') && !flowFilesText.includes('提交订单'), '磁盘 flow 目录无参数/键入原文');
    } finally {
      env.close();
    }
  });

  suite.test('[F02] 单动作/失败/refused/paused/观察类不计', async () => {
    let actMode = 'ok';
    const env = await makeFEnv({
      bridgeHandler: (op, p) => {
        if (op === 'act') {
          const n = p.actions.length;
          if (actMode === 'fail_one') {
            return { ok: false, results: p.actions.map((a, i) => (i === n - 1 ? { index: i, action: a.action, ok: false, error: { code: 'not_found' } } : { index: i, action: a.action, ok: true })) };
          }
          if (actMode === 'refused') {
            return { ok: false, results: p.actions.map((a, i) => ({ index: i, action: a.action, ok: false, refused: true, error: { code: 'guard_blocked' } })) };
          }
          if (actMode === 'paused') {
            return { ok: false, paused: true, took_over: true, results: p.actions.map((a, i) => ({ index: i, action: a.action, ok: false })) };
          }
          return { ok: true, results: p.actions.map((a, i) => ({ index: i, action: a.action, ok: true })) };
        }
        if (op === 'see') return { ok: true, shot: 1, image: null, texts: [], windows: [], controls: [] };
        if (op === 'probe') return { ok: true, windows: [edgeWindow()], count: 1 };
        if (op === 'wait') return { ok: true, met: true };
        return defaultStubResponse(op, p);
      },
    });
    const sigSignals = () => env.sig()?.signals ?? [];
    try {
      // ① 单动作成功
      await env.host.callTool('lens_act', { actions: [{ action: 'click', find: '甲' }] }, 's_f02');
      await env.host.endTurn('s_f02');
      assert.deepEqual(sigSignals(), [], '① 单动作成功不计');

      // ② 多动作但 results 含 ok:false / 顶层 ok:false
      actMode = 'fail_one';
      await env.host.callTool('lens_act', { actions: [{ action: 'click', find: '甲' }, { action: 'click', find: '乙' }] }, 's_f02');
      await env.host.endTurn('s_f02');
      assert.deepEqual(sigSignals(), [], '② 失败批次不计');

      // ③ refused (guard_blocked)
      actMode = 'refused';
      await env.host.callTool('lens_act', { actions: [{ action: 'click', find: '甲' }, { action: 'click', find: '乙' }] }, 's_f02');
      await env.host.endTurn('s_f02');
      assert.deepEqual(sigSignals(), [], '③ refused 不计');

      // ④ paused / took_over
      actMode = 'paused';
      await env.host.callTool('lens_act', { actions: [{ action: 'click', find: '甲' }, { action: 'click', find: '乙' }] }, 's_f02');
      await env.host.endTurn('s_f02');
      assert.deepEqual(sigSignals(), [], '④ paused 不计');

      // ⑤ 观察类 lens_screenshot / lens_probe / lens_wait 各 1 次
      actMode = 'ok';
      await env.host.callTool('lens_screenshot', {}, 's_f02');
      await env.host.endTurn('s_f02');
      await env.host.callTool('lens_probe', { kind: 'windows' }, 's_f02');
      await env.host.endTurn('s_f02');
      await env.host.callTool('lens_wait', { condition: 'time', timeout_ms: 60 }, 's_f02');
      await env.host.endTurn('s_f02');
      assert.deepEqual(sigSignals(), [], '⑤ 观察类不计');
      assert.deepEqual(env.manager.getCandidatesForWorkspace(env.ws), [], '①–⑤ 不产生候选');

      // ⑥ 正对照：2 动作全 ok 批次计 1 次（无候选）
      const rPos = await env.host.callTool('lens_act', { actions: [{ action: 'click', find: '正对照甲' }, { action: 'key', key: 'tab' }] }, 's_f02');
      assert.equal(rPos.ok, true);
      await env.host.endTurn('s_f02');
      const s6 = sigSignals();
      assert.equal(s6.length, 1, '⑥ 新指纹 1 条');
      assert.equal(s6[0].count, 1, '⑥ 计数=1');
      assert.deepEqual(env.manager.getCandidatesForWorkspace(env.ws), [], '⑥ 未达阈值无候选');
    } finally {
      env.close();
    }
  });

  suite.test('[F03] 不同 text 同形状同指纹；形状不同则异指纹', async () => {
    const t0 = Date.UTC(2026, 11, 20, 8, 0, 0);
    let clock = t0;
    const env = await makeFEnv({ nowFn: () => clock, withCoreTools: false });
    try {
      const A = [{ action: 'click', find: '输入消息' }, { action: 'type', text: '你好' }, { action: 'key', key: 'enter' }];
      const B = [{ action: 'click', find: '搜索框' }, { action: 'type', text: '今天天气怎么样' }, { action: 'key', key: 'enter' }];
      const C = [{ action: 'click', find: '输入消息' }, { action: 'type', text: '你好' }, { action: 'key', key: 'ctrl+enter' }];
      const D = [{ action: 'click', find: '输入消息' }, { action: 'type', text: '你好', replace: true }, { action: 'key', key: 'enter' }];
      const E = [{ action: 'double_click', find: '输入消息' }, { action: 'type', text: '你好' }, { action: 'key', key: 'enter' }];

      const fpA = skeletonForActions(A).fp;
      assert.equal(skeletonForActions(B).fp, fpA, 'A 与 B 同指纹');
      for (const [label, X] of [['C', C], ['D', D], ['E', E]]) {
        assert.notEqual(skeletonForActions(X).fp, fpA, `${label} 与 A 异指纹`);
      }
      const fps = new Set([fpA, ...[C, D, E].map((x) => skeletonForActions(x).fp)]);
      assert.equal(fps.size, 4, '4 个不同指纹');

      const seq = [A, B, C, D, E];
      for (const [i, actions] of seq.entries()) {
        feedBatch(env.manager, { sessionId: 's_f03', actions, workspace: env.ws });
        await env.host.endTurn('s_f03');
        clock += 1000;
      }
      const sig = env.sig();
      assert.equal(sig.signals.length, 4, '共 4 条指纹');
      const byFp = new Map(sig.signals.map((s) => [s.fp, s]));
      assert.equal(byFp.get(fpA).count, 2, 'A/B 同条计数 2');
      for (const X of [C, D, E]) assert.equal(byFp.get(skeletonForActions(X).fp).count, 1, 'C/D/E 各计数 1');
      for (const secret of ['你好', '今天天气', '输入消息', '搜索框']) {
        assert.ok(!env.sigRaw().includes(secret), `不含 ${secret}`);
      }
    } finally {
      env.close();
    }
  });

  suite.test('[F04] 候选阈值（跨 2 会话各 2 / 会话内 5 / ≥3 步 ≥2 动作 3 次）与卡死熔断', async () => {
    const t0 = Date.UTC(2026, 11, 1, 0, 0, 0);
    let clock = t0;
    const env = await makeFEnv({ nowFn: () => clock, withCoreTools: false });
    const findFpByActions = (actions) => skeletonForActions(actions).fp;
    const candsFor = (fp) => env.manager.getCandidatesForWorkspace(env.ws, clock).filter((c) => c.fp === fp);
    try {
      // ① 跨会话阈值：s1×2 + s2×2
      const sk1 = [{ action: 'click', find: '甲一' }, { action: 'scroll', find: '列表一', direction: 'down', amount: 2 }];
      const fp1 = findFpByActions(sk1);
      for (const [sid, n] of [['s1', 2], ['s2', 2]]) {
        for (let i = 0; i < n; i += 1) {
          feedBatch(env.manager, { sessionId: sid, actions: sk1, workspace: env.ws });
          await env.host.endTurn(sid);
        }
      }
      assert.equal(candsFor(fp1).length, 1, '① 跨 2 会话各 2 产生 1 条候选（去重）');
      assert.ok(candsFor(fp1)[0].cost_estimate.includes('token') || candsFor(fp1)[0].cost, '① 含成本估计');

      // ② 会话内阈值：s3 同骨架 5 次
      const sk2 = [{ action: 'type', text: '甲二' }, { action: 'click', find: '按钮二' }];
      const fp2 = findFpByActions(sk2);
      for (let i = 0; i < 5; i += 1) feedBatch(env.manager, { sessionId: 's3', actions: sk2, workspace: env.ws });
      assert.equal(candsFor(fp2).length, 1, '② 会话内 5 次产生候选');

      // ④ 长序列阈值：3 步 ≥2 种动作 同会话 3 次 → 候选
      const sk4 = [{ action: 'click', find: '四甲' }, { action: 'type', text: '四乙' }, { action: 'click', find: '四丙' }];
      const fp4 = findFpByActions(sk4);
      for (let i = 0; i < 3; i += 1) feedBatch(env.manager, { sessionId: 's4_long', actions: sk4, workspace: env.ws });
      assert.equal(candsFor(fp4).length, 1, '④ 3 步 ≥2 动作 3 次产生候选');

      // ⑤ 14 天窗口边界（14 天整计入）与 15 天旧记录不计（在独立子环境精确测 14d 边界，避免①②干扰）
      {
        const e5 = await makeFEnv({ nowFn: () => clock, withCoreTools: false });
        try {
          const sk5 = [{ action: 'click', find: '五甲' }, { action: 'click', find: '五乙' }];
          const fp5 = findFpByActions(sk5);
          let now5 = t0;
          e5.manager.now = () => now5;
          feedBatch(e5.manager, { sessionId: 'w_s1', actions: sk5, workspace: e5.ws }); // T0（s1 第 1 次）
          now5 = t0 + 7 * DAY_MS;
          feedBatch(e5.manager, { sessionId: 'w_s1', actions: sk5, workspace: e5.ws }); // T0+7d（s1 第 2 次）
          now5 = t0 + 14 * DAY_MS;
          feedBatch(e5.manager, { sessionId: 'w_s2', actions: sk5, workspace: e5.ws }); // T0+14d（s2 第 1 次）
          feedBatch(e5.manager, { sessionId: 'w_s2', actions: sk5, workspace: e5.ws }); // T0+14d（s2 第 2 次）
          const c5 = e5.manager.getCandidatesForWorkspace(e5.ws, now5).filter((c) => c.fp === fp5);
          assert.equal(c5.length, 1, '⑤ 14 天整边界含等号计入窗口');
          now5 = t0 + 15 * DAY_MS;
          feedBatch(e5.manager, { sessionId: 'w_s2', actions: sk5, workspace: e5.ws }); // 保持新鲜事件但 s1 旧事件均超 7 天且第 1 条超 14 天
          // 此时窗口内：s2 有 3 次（单会话 3 <5），s1 只有 T0+7d 1 次（不足 2）→ 不达任何阈值
          const c5after = e5.manager.getCandidatesForWorkspace(e5.ws, now5).filter((c) => c.fp === fp5);
          assert.equal(c5after.length, 0, '⑤ 15 天旧事件出窗后不再满足阈值');
        } finally { e5.close(); }
      }
    } finally {
      env.close();
    }

    // ③ 未达门槛（独立环境断言候选为空且动态段空串）
    {
      const e3 = await makeFEnv({ nowFn: () => t0, withCoreTools: false });
      try {
        const sk3 = [{ action: 'click', find: '三左' }, { action: 'key', key: 'tab' }];
        for (let i = 0; i < 3; i += 1) feedBatch(e3.manager, { sessionId: 's3', actions: sk3, workspace: e3.ws });
        feedBatch(e3.manager, { sessionId: 's_other1', actions: sk3, workspace: e3.ws });
        feedBatch(e3.manager, { sessionId: 's_other2', actions: sk3, workspace: e3.ws });
        await e3.host.endTurn('s3');
        assert.deepEqual(e3.manager.getCandidatesForWorkspace(e3.ws), [], '③ 单会话 3 次/各会话不足 2 次不产生候选');
        assert.equal(e3.section().text(e3.ctxFor('s3')), '', '③ 动态段无提示');
      } finally { e3.close(); }
    }

    // ⑥ 卡死熔断（独立环境）
    {
      let now6 = t0;
      const e6 = await makeFEnv({ nowFn: () => now6, withCoreTools: false });
      try {
        e6.manager.now = () => now6;
        const sk6 = [{ action: 'click', find: '六甲' }, { action: 'click', find: '六乙' }];
        const fp6 = findFpByActions(sk6);
        for (let i = 0; i < 4; i += 1) {
          feedBatch(e6.manager, { sessionId: 'st_s', actions: sk6, workspace: e6.ws, noProgress: true });
        }
        // 再补足够多的成功批次使普通阈值早已满足
        for (let i = 0; i < 6; i += 1) {
          feedBatch(e6.manager, { sessionId: i % 2 ? 'st_a' : 'st_b', actions: sk6, workspace: e6.ws });
        }
        await e6.host.endTurn('st_s');
        assert.deepEqual(e6.manager.getCandidatesForWorkspace(e6.ws), [], '⑥ 卡死骨架永不产生候选');
        const line = e6.section().text(e6.ctxFor('st_s'));
        assert.ok(line.length > 0 && line.includes('停手换方法'), `⑥ 动态段提示停手换方法：${line}`);
        assert.equal(line.split('\n').length, 1);
        assert.ok(Array.from(line).length <= 120);
        assert.ok(!line.includes('draft') && !line.includes('install') && !line.includes('lens_flow'), '⑥ 不提 draft/install/lens_flow');
        void fp6;
      } finally { e6.close(); }
    }
  });

  suite.test('[F05] 动态段：平时空串；有事件只 1 行 ≤120 字；flowSignals:false 全关', async () => {
    const env = await makeFEnv({
      manifest: baseManifest({
        name: 'f5_dis',
        params: { type: 'object', properties: {}, required: [], additionalProperties: false },
        example: {},
        steps: [{ do: { action: 'click', find: '不存在按钮F5' } }, { do: { action: 'click', find: '兜底按钮F5' } }],
      }),
      bridgeHandler: (op, p) => {
        if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
        if (op === 'act') {
          if (p.actions[0]?.find === '不存在按钮F5') {
            return { ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'not_found', message: '未找到' } }] };
          }
          return defaultStubResponse(op, p);
        }
        return defaultStubResponse(op, p);
      },
    });
    try {
      const ctxArg = env.ctxFor('s_f5');
      // ① 平时空串且字节稳定
      const t1 = env.section().text(ctxArg);
      const t2 = env.section().text(ctxArg);
      assert.equal(t1, '');
      assert.equal(t1, t2, '两次调用字节相同');

      // ② 存在候选 → 单行 ≤120 含成本估计与先问用户 draft 指引
      const candActions = [{ action: 'click', find: '候选秘密锚点Q' }, { action: 'type', text: '候选秘密正文R' }];
      for (const sid of ['fa', 'fb']) {
        for (let i = 0; i < 2; i += 1) {
          feedBatch(env.manager, { sessionId: sid, actions: candActions, workspace: env.ws });
          await env.host.endTurn(sid);
        }
      }
      const line2 = env.section().text(ctxArg);
      assert.ok(line2.length > 0, '有候选时非空');
      assert.equal(line2.split(String.fromCharCode(10)).length, 1, '单行无换行');
      assert.ok(Array.from(line2).length <= 120, `≤120 码点：${Array.from(line2).length}`);
      assert.ok(line2.includes('token') && (line2.includes('省') || line2.includes('2–3')), '含成本估计');
      assert.ok(line2.includes('先问用户') && line2.includes('draft'), '含先问用户再 draft 指引');
      assert.ok(!line2.includes('候选秘密锚点Q') && !line2.includes('候选秘密正文R'), '不含 find/text 原文');

      // ③ 刚发生 auto_disable 事件（已装 local flow 连跑 3 次 not_found → disabled_failed）
      for (let k = 1; k <= 3; k += 1) {
        await env.host.callTool('lens_flow_f5_dis', {}, `s_f5_fail_${k}`);
      }
      assert.equal(readLedger(env.home, env.wsKey).flows.f5_dis.state, 'disabled_failed');
      const line3 = env.section().text(ctxArg);
      assert.ok(line3.length > 0, 'auto_disable 后有动态段输出');
      assert.equal(line3.split(String.fromCharCode(10)).length, 1);
      assert.ok(Array.from(line3).length <= 120, `③ ≤120 码点：${line3}`);
      assert.ok(line3.includes('自动停用') && /(重起草|status|恢复|回滚)/.test(line3), `③ 指向自动停用与恢复指引：${line3}`);

      // ④ flowSignals:false → ②③ 均空串
      env.manager.config.flowSignals = false;
      assert.equal(env.section().text(ctxArg), '', '④ flowSignals:false 返回空串');
      env.manager.pendingAutoDisableByWs.set(env.ws, [{ name: 'x', code: 'action_failed', i: 1, action: 'click', k: 1, shown: false }]);
      assert.equal(env.section().text(ctxArg), '', '④ flowSignals:false 连自动停用事件也不提示');
    } finally {
      env.close();
    }
  });

  suite.test('[F06] 冷却 7 天、静音 30 天、拒绝/沉默 30 天、提示限额（轮/会话/日）', async () => {
    const t0 = Date.UTC(2026, 10, 1, 8, 0, 0);

    // ① 7 天冷却：+6d 空、+7d 非空；_signals 中 notified_at 与注入时钟一致
    {
      let now = t0;
      const env = await makeFEnv({ nowFn: () => now, withCoreTools: false });
      try {
        env.manager.now = () => now;
        const A = [{ action: 'click', find: '冷甲' }, { action: 'key', key: 'tab' }];
        for (const sid of ['c1', 'c2']) for (let i = 0; i < 2; i += 1) feedBatch(env.manager, { sessionId: sid, actions: A, workspace: env.ws });
        const l0 = env.section().text(env.ctxFor('c1'));
        assert.ok(l0.length > 0);
        const fpA = env.manager.unresolvedNotice.fp;
        assert.equal(env.manager.readSignalItem(env.ws, fpA).notified_at, t0);
        now = t0 + 6 * DAY_MS;
        assert.equal(env.section().text(env.ctxFor('c1')), '', '+6d 冷却中不提示');
        assert.equal(env.manager.readSignalItem(env.ws, fpA).notified_at, t0, '未提示不更新 notified_at');
        now = t0 + 7 * DAY_MS;
        assert.ok(env.section().text(env.ctxFor('c1')).length > 0, '+7d 冷却满可再提示');
        assert.equal(env.manager.readSignalItem(env.ws, fpA).notified_at, t0 + 7 * DAY_MS);
        assert.ok(env.sigRaw().length > 0);
      } finally { env.close(); }
    }

    // ② 被忽略 2 次 → 静音 30 天（+29d 不提示、+30d 恢复），ignored_count/muted_until 落盘
    {
      let now = t0;
      const env = await makeFEnv({ nowFn: () => now, withCoreTools: false });
      try {
        env.manager.now = () => now;
        const A = [{ action: 'click', find: '忽甲' }, { action: 'key', key: 'tab' }];
        const feedFresh = () => { for (const sid of ['i1', 'i2']) for (let i = 0; i < 2; i += 1) feedBatch(env.manager, { sessionId: sid, actions: A, workspace: env.ws }); };
        feedFresh();
        assert.ok(env.section().text(env.ctxFor('i1')).length > 0);
        const fpA = env.manager.unresolvedNotice.fp;
        // 忽略 #1
        env.manager.settleTurn();
        assert.equal(env.manager.readSignalItem(env.ws, fpA).ignored_count, 1);
        // 第 2 次提示（+7d 冷却满、跨日限额重置）
        now = t0 + 7 * DAY_MS;
        assert.ok(env.section().text(env.ctxFor('i1')).length > 0, '第二次提示发出');
        // 忽略 #2 → 静音 30 天
        env.manager.settleTurn();
        const tIgnore2 = now;
        const itemMuted = env.manager.readSignalItem(env.ws, fpA);
        assert.equal(itemMuted.ignored_count, 2);
        assert.equal(itemMuted.muted_until, tIgnore2 + 30 * DAY_MS, 'muted_until = 第2次忽略时刻 + 30d 落盘');
        assert.equal(env.manager.unresolvedNotice, null);
        // 到 +28d 补新鲜达标信号（保持候选窗口有效且不改动静音字段）
        now = tIgnore2 + 28 * DAY_MS;
        feedFresh();
        now = tIgnore2 + 29 * DAY_MS;
        assert.equal(env.section().text(env.ctxFor('i1')), '', '静音期 +29d 不提示');
        now = tIgnore2 + 30 * DAY_MS;
        assert.ok(env.section().text(env.ctxFor('i1')).length > 0, '静音满 +30d 恢复可提示');
      } finally { env.close(); }
    }

    // ③ 明确拒绝 rejectCandidate → 静音 30 天且不计 ignored_count；+29d 空、+30d 恢复
    {
      let now = t0;
      const env = await makeFEnv({ nowFn: () => now, withCoreTools: false });
      try {
        env.manager.now = () => now;
        const A = [{ action: 'click', find: '拒甲' }, { action: 'key', key: 'tab' }];
        const feedFresh = () => { for (const sid of ['r1', 'r2']) for (let i = 0; i < 2; i += 1) feedBatch(env.manager, { sessionId: sid, actions: A, workspace: env.ws }); };
        feedFresh();
        const fpA = skeletonForActions(A).fp;
        const rRej = env.manager.rejectCandidate(env.ws, fpA);
        assert.equal(rRej.ok, true);
        assert.equal(env.manager.readSignalItem(env.ws, fpA).muted_until, t0 + 30 * DAY_MS);
        assert.equal(env.manager.readSignalItem(env.ws, fpA).ignored_count, 0, '明确拒绝不增加 ignored_count');
        now = t0 + 28 * DAY_MS;
        feedFresh();
        now = t0 + 29 * DAY_MS;
        assert.equal(env.section().text(env.ctxFor('r1')), '', '拒绝静音 +29d 不提示');
        now = t0 + 30 * DAY_MS;
        assert.ok(env.section().text(env.ctxFor('r1')).length > 0, '拒绝静音 +30d 恢复');
      } finally { env.close(); }
    }

    // ④ 限额：每轮 ≤1、每会话每日 ≤1、每工作区每日 ≤1；⑤ A 冷却期间 B 是否可提示（按限额）
    {
      let now = t0;
      const env = await makeFEnv({ nowFn: () => now, withCoreTools: false });
      try {
        env.manager.now = () => now;
        // A count=5（单会话 5 次）→ 排第一；B count=4（2 会话各 2 次）→ 第二
        const A = [{ action: 'click', find: '限甲一' }, { action: 'click', find: '限甲二' }];
        const B = [{ action: 'key', key: 'ctrl+a' }, { action: 'type', text: '限乙文本' }];
        for (let i = 0; i < 5; i += 1) feedBatch(env.manager, { sessionId: 'la', actions: A, workspace: env.ws });
        for (const sid of ['lb1', 'lb2']) for (let i = 0; i < 2; i += 1) feedBatch(env.manager, { sessionId: sid, actions: B, workspace: env.ws });
        const fpA = skeletonForActions(A).fp;
        const fpB = skeletonForActions(B).fp;

        // 同轮第 1 次提示 A，之后同轮再调多次 → 全空串
        const first = env.section().text({ sessionId: 's_lim1', workspace: env.ws });
        assert.ok(first.length > 0);
        assert.equal(env.manager.unresolvedNotice.fp, fpA, '先提示计数更高的 A');
        assert.equal(env.section().text({ sessionId: 's_lim1', workspace: env.ws }), '', '同轮第 2 次为空');
        assert.equal(env.section().text({ sessionId: 's_lim_other_round', workspace: env.ws }), '', '同工作区同日即使换会话也不抢提示（ws 日限额）');

        // 同一会话内多次结算后 → 该会话当日仍不再提示（session 日限额）
        await env.host.endTurn('s_lim1');
        assert.equal(env.section().text({ sessionId: 's_lim1', workspace: env.ws }), '', '同会话当日结算后仍为空');

        // ⑤ 跨日限额重置 + A 仍在 7 天冷却期 → B 可提示（且提示的是 B）
        now = t0 + DAY_MS;
        feedBatch(env.manager, { sessionId: 'lb1', actions: B, workspace: env.ws }); // 补 B 窗口内事件
        const nextDay = env.section().text({ sessionId: 's_lim1', workspace: env.ws });
        assert.ok(nextDay.length > 0, '跨日限额重置后 B 可提示');
        assert.equal(env.manager.unresolvedNotice.fp, fpB, 'A 冷却期间提示的是 B');

        // 无原文泄露
        for (const sec of ['限甲一', '限乙文本']) assert.ok(!env.sigRaw().includes(sec));
      } finally { env.close(); }
    }
  });

  suite.test('[F07] 信号裁剪（≤64 条 / ≤8 KB）、TTL 14 天、损坏与写入失败容错', async () => {
    const t0 = Date.UTC(2026, 11, 10, 12, 0, 0);
    let now = t0;
    const env = await makeFEnv({
      nowFn: () => now,
      withCoreTools: true,
      bridgeHandler: (op, p) => {
        if (op === 'act') {
          return {
            ok: true,
            results: p.actions.map((a, i) => ({ index: i, action: a.action, ok: true })),
            post: { shot: 77, image: null, texts: [] },
          };
        }
        return defaultStubResponse(op, p);
      },
    });
    try {
      env.manager.now = () => now;
      // ① 写入 70 条不同骨架 → 触发写盘后 ≤64、≤8KB、JSON 合法、最新候选在列
      const initial = { schema: 1, updated_at: now, signals: [] };
      for (let i = 0; i < 70; i += 1) {
        const fp = sha256Hex16(`skeleton_item_${i}`);
        initial.signals.push({
          fp,
          skeleton: `skeleton_${i}_${'x'.repeat(40)}`,
          actions: ['click', 'type'],
          count: i + 1,
          sessions: 1,
          first_at: now - 100000,
          last_at: now - 10000 + i, // i=69 最新
          ignored_count: 0,
        });
      }
      // 用最新真实活跃骨架作为第 71 个候选并触发结算写盘
      env.writeSig(initial);
      const activeActions = [{ action: 'click', find: '活跃最新锚点' }, { action: 'type', text: '活跃文本' }];
      const activeFp = skeletonForActions(activeActions).fp;
      feedBatch(env.manager, { sessionId: 's_latest', actions: activeActions, workspace: env.ws });
      await env.host.endTurn('s_latest');
      const sig1 = env.sig();
      assert.ok(sig1.signals.length <= 64);
      assert.ok(Buffer.byteLength(env.sigRaw(), 'utf8') <= 8192);
      assert.ok(sig1.signals.some((s) => s.fp === activeFp), '最新活跃骨架保留在列');

      // ② TTL 14 天过期条目清除
      const withOld = env.sig();
      withOld.signals.push({
        fp: sha256Hex16('expired_fp_item'),
        skeleton: 'expired_skeleton_long_long_long',
        actions: ['click', 'click'],
        count: 99,
        sessions: 3,
        first_at: now - 20 * DAY_MS,
        last_at: now - 15 * DAY_MS,
        ignored_count: 0,
      });
      env.writeSig(withOld);
      const sig2 = env.sig();
      assert.ok(!sig2.signals.some((s) => s.fp === sha256Hex16('expired_fp_item')), '② now-15d 过期条目被清除');
      assert.ok(!env.manager.getCandidatesForWorkspace(env.ws).some((c) => c.fp === sha256Hex16('expired_fp_item')), '② 过期条目不参与候选');

      // ③ 手写非法 JSON → 成功批次不抛异常、能重建合法 _signals.json
      fs.writeFileSync(signalsFilePath(env.ws), '{ broken json ,,,', 'utf8');
      const actRes3 = await env.host.callTool('lens_act', { actions: activeActions }, 's_after_corrupt');
      assert.equal(actRes3.ok, true, '损坏信号文件不影响 lens_act 成功');
      await env.host.endTurn('s_after_corrupt');
      const sig3 = env.sig();
      assert.ok(sig3 && Array.isArray(sig3.signals), '③ 重建出合法 _signals.json');

      // ④ 注入写失败（fsImpl 对 _signals* 写入抛错）→ lens_act 仍 ok:true、logger.warn 有记录、不抛
      const origFsImpl = env.manager.fsImpl;
      const proxyFs = new Proxy(origFsImpl, {
        get(target, prop, receiver) {
          if (prop === 'writeFileSync') {
            return (file, ...rest) => {
              if (String(file).includes('_signals.json')) throw new Error('injected ENOSPC for _signals.json');
              return Reflect.get(target, prop, receiver).call(target, file, ...rest);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      env.manager.fsImpl = proxyFs;
      const beforeWarn = env.logger.warnings.length;
      let r4;
      r4 = await env.host.callTool('lens_act', { actions: activeActions }, 's_write_fail');
      assert.equal(r4.ok, true, `④ 写信号失败 lens_act 主路径仍 ok：${JSON.stringify(r4)}`);
      assert.ok(env.logger.warnings.slice(beforeWarn).some((w) => w.includes('信号') || w.includes('injected')), '④ 写入失败有 warn 日志');
      env.manager.fsImpl = origFsImpl;
    } finally {
      env.close();
    }
  });
}
