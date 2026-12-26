// 附录 B · C 管理与安装（C01–C12，共 12 例）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { installFlows } from '../../lib/flows.js';
import { normalizeConfig } from '../../lib/config.js';
import { validateFlow, sha256Hex, workspaceKeyFor } from '../../lib/flowSchema.js';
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
  readOnlyManifest,
  writeFlowFile,
  flowsDir,
  makeStubBridge,
  defaultStubResponse,
  makeSilentLogger,
  seedApprovedFlow,
  assertSchemaValid,
  readAuditLines,
  readLedgerValidated,
  snapshotTree,
  diffSnapshots,
} from './harness.mjs';

const EMPTY_PARAMS = { type: 'object', properties: {}, required: [], additionalProperties: false };
const TEXT_PARAM = (max = 1000) => ({
  type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: max } }, required: ['text'], additionalProperties: false,
});
const SEVEN_HOST_KEYS = ['action', 'confirm_mode', 'event', 'flow', 'risk', 'ts'];

function shaFile(p) {
  return sha256Hex(fs.readFileSync(p));
}

function listDirSafe(dir) {
  try { return fs.readdirSync(dir).sort(); } catch { return []; }
}

function assertHostSimpleAuditLines(lines, expectedEvents, expectedAction) {
  assert.equal(lines.length, expectedEvents.length, `审计行数不符：${JSON.stringify(lines.map((l) => l.event))}`);
  lines.forEach((l, idx) => {
    assert.equal(l.event, expectedEvents[idx]);
    assert.equal(l.action, expectedAction);
    assert.ok(!('reason' in l), '7 键简式不含 reason 全文');
    const keys = Object.keys(l).sort();
    for (const k of keys) assert.ok(SEVEN_HOST_KEYS.includes(k) || k === 'run_id', `简式审计含未知键 ${k}`);
    assertSchemaValid(l, 'flow_audit_line', '简式审计 schema');
  });
}

function makeCEnv(opts = {}) {
  return (async () => {
    const home = opts.home ?? freshDir('c-home');
    const ws = opts.ws ?? freshDir('c-ws');
    const host = createMockHost({
      workspaceDir: ws,
      ...(opts.ask !== undefined ? { ask: opts.ask } : {}),
      ...(opts.services ? { services: opts.services } : {}),
    });
    const bridge = makeStubBridge(opts.bridgeHandler);
    const config = normalizeConfig({ home, flowsEnabled: true, takeover: true, ...(opts.cfg ?? {}) });
    const logger = makeSilentLogger();
    const handle = installFlows(host.ctx, {
      config, home, bridge, logger,
      ...(opts.nowFn ? { now: opts.nowFn } : {}),
    });
    if (opts.nowFn) handle.manager.now = opts.nowFn;
    for (const m of opts.manifests ?? []) {
      await seedApprovedFlow({
        home, workspace: ws, manifest: m,
        state: opts.seedState ?? 'active',
        confirmMode: m.risk === 'external_effect' ? (m.confirm_mode ?? 'every') : null,
        confirmFirstN: m.confirm_first_n ?? null,
        extraRow: m.risk !== 'external_effect' ? {} : {},
      });
    }
    if (!opts.skipSync) handle.manager.syncNow(null, ws);
    return {
      home, ws, wsKey: workspaceKeyFor(ws), host, bridge, config, logger, handle, manager: handle.manager,
      call(args, sessionId = 's_c1', extra = {}) { return host.callTool('lens_flow', args, sessionId, extra); },
      ledger() { return readLedgerValidated(home, workspaceKeyFor(ws)); },
      ledgerHash() {
        const p = ledgerFilePath(home, workspaceKeyFor(ws));
        return fs.existsSync(p) ? shaFile(p) : null;
      },
      audit() { return readAuditLines(home, workspaceKeyFor(ws)); },
      close() {
        try { handle.manager.dispose(); } catch {}
        host.dispose();
        host.cleanup();
      },
    };
  })();
}

export function registerGroupC(suite) {
  suite.group('C');

  suite.test('[C01] status 全量视图、遗留 inflight 判定与 example 模板', async () => {
    const now = Date.now();
    const mk = (name, risk = 'local_write') => baseManifest({
      name, risk,
      ...(risk === 'external_effect' ? { confirm_mode: 'every' } : {}),
      steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'type', text: '{{text}}' } }],
      params: TEXT_PARAM(),
      example: { text: '参数原文秘密XYZ' },
      description: `状态分组测试流程 ${name}；用于核对分组与额度显示；不提交表单`,
    });
    const env = await makeCEnv({
      manifests: [
        mk('active_a'), mk('active_b'), mk('active_uns'), mk('hidden_h'), mk('stale_s'),
        mk('locked_l'), mk('dis_fail', 'local_write'), mk('retired_r'), mk('ext_run', 'external_effect'),
      ],
    });
    try {
      // 调整各状态（保持 schema 合法）
      const lgPath = ledgerFilePath(env.home, env.wsKey);
      const lg = JSON.parse(fs.readFileSync(lgPath, 'utf8'));
      const patchRow = (n, patch) => Object.assign(lg.flows[n], patch);
      patchRow('active_a', { runs: 3, ok: 2, consecutive_fail: 1, last_error: { code: 'not_found', step: 1, at: now - 1000 } });
      patchRow('active_uns', { env_fails: 5 });
      patchRow('hidden_h', { state: 'hidden', last_ok_at: now - 15 * 86400000 });
      patchRow('stale_s', { state: 'stale', stale_reason: 'gate_block', consecutive_gate_block: 3 });
      patchRow('locked_l', { state: 'locked', locked_reason: 'unknown', locked_at: now });
      patchRow('dis_fail', { state: 'disabled_failed', consecutive_fail: 3 });
      patchRow('retired_r', { state: 'retired', retired_at: now });
      fs.writeFileSync(lgPath, JSON.stringify(lg, null, 2), 'utf8');

      // needs_reapproval 三种原因：flow_hash_changed（改 1 字节）、not_approved（有清单无账本行）、manifest_missing（账本行有、文件删）
      const changedPath = path.join(flowsDir(env.ws), 'active_b.json');
      const mChanged = JSON.parse(fs.readFileSync(changedPath, 'utf8'));
      mChanged.description = `${mChanged.description}（改）`;
      fs.writeFileSync(changedPath, JSON.stringify(mChanged, null, 2), 'utf8');
      writeFlowFile(env.ws, 'fresh_unap.json', mk('fresh_unap'));
      fs.rmSync(path.join(flowsDir(env.ws), 'active_a.json'), { force: true });
      // active_a 已删文件 → 不能再当 active；补种一个干净的 active 计数行供额度核对（active_uns 与 ext_run）
      // 期望账本 state=active：active_uns（unstable 计入）、ext_run、locked_l 原 active 已改 locked；hidden/stale/dis/retired 不计
      // 再补 1 个干净的 active_c 使 active 总数恰为 3（含 unstable 1 个）
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('active_c'), extraRow: { last_ok_at: now, last_used_at: now } });

      // 坏草稿 1 个
      writeFlowFile(env.ws, 'bad_draft.json', '{ "name": "bad_draft", "version": 0 }', '_drafts');

      // 候选信号 1 条（两会话各 2 次、同一骨架）
      const skActions = [{ action: 'click', find: '候选秘密锚点甲' }, { action: 'click', find: '候选秘密锚点乙' }];
      const skResults = skActions.map((a) => ({ action: a.action, ok: true }));
      for (const [sid, n] of [['s_cand_1', 2], ['s_cand_2', 2]]) {
        for (let i = 0; i < n; i += 1) {
          env.manager.onActSuccess({ sessionId: sid, workspace: env.ws, actions: skActions, results: skResults, ok: true, toolName: 'lens_act' });
        }
      }

      env.manager.syncNow(null, env.ws);
      env.bridge.calls.length = 0;
      // 先跑一次 status 让所有同步迁移（hash 不符/文件缺失等）落盘稳定，再核对后续 status 幂等零写入
      const warm = await env.call({ action: 'status' });
      assert.equal(warm.ok, true);
      const ledgerBefore = env.ledgerHash();

      // 先核对分组与额度（此时 active 组恰为 active_uns（unstable）+ ext_run + active_c 共 3 个）
      const stBase = warm;
      {
        const namesIn = (g) => stBase.flows[g].map((x) => x.name);
        assert.ok(namesIn('active').includes('active_uns') && namesIn('active').includes('active_c') && namesIn('active').includes('ext_run'));
        assert.ok(!namesIn('active').includes('hidden_h'));
        assert.ok(namesIn('hidden').includes('hidden_h'));
        assert.ok(namesIn('stale').includes('stale_s'));
        assert.ok(namesIn('locked').includes('locked_l'));
        assert.ok(namesIn('disabled_failed').includes('dis_fail'));
        assert.ok(namesIn('retired').includes('retired_r'));
        assert.ok(namesIn('needs_reapproval').includes('active_b'));
        assert.ok(namesIn('needs_reapproval').includes('fresh_unap'));
        assert.ok(namesIn('needs_reapproval').includes('active_a'));
        assert.equal(stBase.flows.needs_reapproval.find((x) => x.name === 'active_b').reason, 'flow_hash_changed');
        assert.equal(stBase.flows.needs_reapproval.find((x) => x.name === 'fresh_unap').reason, 'not_approved');
        assert.equal(stBase.flows.needs_reapproval.find((x) => x.name === 'active_a').reason, 'manifest_missing');
        assert.equal(stBase.flows.active.find((x) => x.name === 'active_uns').unstable, true);
        assert.equal(stBase.quota.active, 3, 'unstable active 计入额度');
        assert.equal(stBase.quota.max, 8);
        assert.equal(stBase.quota.active_text, '3/8');
        assert.ok(stBase.quota.desc_chars > 0 && stBase.quota.desc_max === 1200);
        assert.ok(stBase.drafts_errors.some((d) => d.file === '_drafts/bad_draft.json'));
        assert.ok(Array.isArray(stBase.candidates) && stBase.candidates.length >= 1);
        for (const g of ['active', 'hidden', 'stale', 'locked', 'disabled_failed', 'retired']) {
          for (const it of stBase.flows[g]) {
            if (it.risk === 'external_effect') assert.ok(['every', 'first_n', 'auto'].includes(it.confirm_mode));
            else assert.equal(it.confirm_mode, null, '非外发 confirm_mode 为 null');
            assert.ok('consecutive_fail' in it && 'env_fails' in it && 'last_error' in it && 'runs' in it);
          }
        }
        assert.equal(stBase.flows.active.find((x) => x.name === 'ext_run').confirm_mode, 'every');
        assert.ok(!JSON.stringify(stBase).includes('参数原文秘密XYZ'));
        assert.ok(!JSON.stringify(stBase).includes('候选秘密锚点甲'));
        assert.equal(env.ledgerHash(), ledgerBefore);
        assert.equal(env.bridge.calls.length, 0);
      }

      // 场景 B（先测，避免场景 A 置锁改动 active_c 状态）：inflight run_id ∈ activeRuns → 不遗留、不置锁、不注销、不删文件
      const liveId = 'r_live_c01_bbbb2222';
      writeInflightAtomic(env.home, env.wsKey, { run_id: liveId, flow: 'active_c', version: 1, started_at: now });
      env.manager.activeRuns.add(liveId);
      try {
        const stB = await env.call({ action: 'status' });
        assert.equal(stB.inflight.length, 0, '场景 B 不列遗留 inflight');
        assert.equal(stB.inflight_notice, null, '场景 B 无遗留提示');
        assert.ok(fs.existsSync(inflightFilePath(env.home, env.wsKey)), '场景 B 不删 inflight 文件');
        const cInActive = stB.flows.active.find((x) => x.name === 'active_c');
        assert.ok(cInActive && cInActive.state === 'active' && cInActive.registered === true, '场景 B 对应 flow 不置 locked、不注销');
        assert.equal(env.ledgerHash(), ledgerBefore, '场景 B status 不改账本');
      } finally {
        env.manager.activeRuns.delete(liveId);
        fs.rmSync(inflightFilePath(env.home, env.wsKey), { force: true });
      }

      // 场景 A：inflight run_id 不属 activeRuns → 提示遗留（并按 T10 由同步迁移将对应 flow 置 locked）
      const legacyId = 'r_legacy_c01_aaaa1111';
      writeInflightAtomic(env.home, env.wsKey, { run_id: legacyId, flow: 'active_c', version: 1, started_at: now });
      const stA = await env.call({ action: 'status' });
      assert.equal(stA.ok, true);
      assert.equal(env.bridge.calls.length, 0, 'status 零 bridge 请求');
      assert.equal(stA.inflight.length, 1, '场景 A 列出遗留 inflight');
      assert.ok(stA.inflight_notice && stA.inflight_notice.includes('遗留 inflight'));
      assert.ok(stA.warnings.some((w) => w.includes('inflight')));
      const stA2 = await env.call({});
      assert.equal(stA2.ok, true);
      assert.equal(stA2.inflight.length, 1, '缺省 action 等价 status');

      // example 两份模板可过 validateFlow
      const ex = await env.call({ action: 'example' });
      assert.equal(ex.ok, true);
      assert.equal(typeof ex.templates.local_write, 'string');
      assert.equal(typeof ex.templates.external_effect, 'string');
      const v1 = validateFlow(ex.templates.local_write);
      const v2 = validateFlow(ex.templates.external_effect);
      assert.equal(v1.ok, true, JSON.stringify(v1.errors));
      assert.equal(v2.ok, true, JSON.stringify(v2.errors));
      assert.equal(v2.normalized.risk, 'external_effect');
      assert.ok(v2.normalized.scenario.process, 'external 模板含 scenario.process');
      assert.equal(v2.normalized.confirm_mode, 'every');
      assert.equal(env.bridge.calls.length, 0);
    } finally {
      env.close();
    }
  });

  suite.test('[C02] draft(last_act) 机械转换、参数化与 type.submit 拆分', async () => {
    const env = await makeCEnv();
    const feed = (actions, sessionId = 's_c2') => {
      env.manager.onActSuccess({
        sessionId, workspace: env.ws, toolName: 'lens_act',
        actions, results: actions.map((a) => ({ action: a.action, ok: true })), ok: true,
      });
    };
    const draft = (name, extra = {}, sessionId = 's_c2') => env.call({ action: 'draft', name, scenario: { process: 'msedge' }, ...extra }, sessionId);
    const draftFile = (name) => path.join(flowsDir(env.ws), '_drafts', `${name}.json`);
    const readDraft = (name) => JSON.parse(fs.readFileSync(draftFile(name), 'utf8'));

    try {
      // 变体 A：[click find:'输入消息', type text:'你好', key:'enter']
      feed([{ action: 'click', find: '输入消息' }, { action: 'type', text: '你好' }, { action: 'key', key: 'enter' }]);
      const rA = await draft('chat_send');
      assert.equal(rA.ok, true, JSON.stringify(rA));
      assertSchemaValid(rA.manifest, 'flow_manifest');
      assert.equal(validateFlow(rA.manifest).ok, true);
      assert.ok(fs.existsSync(draftFile('chat_send')));
      assert.ok(!fs.existsSync(path.join(flowsDir(env.ws), 'chat_send.json')), '不改 flows/');
      assert.equal(rA.version, 1, '无记录 version=1');
      assert.deepEqual(rA.manifest.params.required, ['find', 'text']);
      assert.equal(rA.manifest.params.properties.find.maxLength, 100);
      assert.equal(rA.manifest.params.properties.find.minLength, 1);
      assert.equal(rA.manifest.params.properties.text.minLength, 1);
      assert.equal(rA.manifest.params.properties.text.maxLength, 1000);
      assert.deepEqual(rA.manifest.example, { find: '输入消息', text: '你好' });
      assert.ok(JSON.stringify(rA.manifest.example).length <= 60);
      assert.ok(Array.isArray(rA.next) && rA.next.length > 0 && rA.manifest && rA.errors !== undefined);
      assert.ok(rA.next.join('').includes('install') || JSON.stringify(rA.next).includes('install'));
      assert.deepEqual(validateFlow(readDraft('chat_send')).errors, []);

      // 变体 B：type 带 submit:true → 拆成 type（无 submit）+ key:'enter'，risk 自动 external_effect
      feed([{ action: 'type', text: '你好呀', submit: true }]);
      const rB = await draft('chat_send_b');
      assert.equal(rB.ok, true, JSON.stringify(rB));
      assert.equal(rB.manifest.steps.length, 2);
      assert.equal(rB.manifest.steps[0].do.action, 'type');
      assert.equal('submit' in rB.manifest.steps[0].do, false);
      assert.deepEqual(rB.manifest.steps[1], { do: { action: 'key', key: 'enter' } });
      assert.equal(rB.manifest.risk, 'external_effect');
      assert.equal(rB.manifest.confirm_mode, 'every');
      assert.deepEqual(validateFlow(rB.manifest).errors, []);

      // 变体 C：两次 find 同值复用 / 不同值 find_2
      feed([{ action: 'click', find: '同一按钮' }, { action: 'click', find: '同一按钮' }]);
      const rC1 = await draft('chat_send_c1');
      assert.equal(rC1.ok, true);
      assert.deepEqual(Object.keys(rC1.manifest.params.properties), ['find']);
      assert.equal(rC1.manifest.steps[0].do.find, '{{find}}');
      assert.equal(rC1.manifest.steps[1].do.find, '{{find}}');

      feed([{ action: 'click', find: '甲按钮' }, { action: 'click', find: '乙按钮' }]);
      const rC2 = await draft('chat_send_c2');
      assert.equal(rC2.ok, true);
      assert.deepEqual(Object.keys(rC2.manifest.params.properties), ['find', 'find_2']);
      assert.equal(rC2.manifest.steps[0].do.find, '{{find}}');
      assert.equal(rC2.manifest.steps[1].do.find, '{{find_2}}');

      // 变体 D：两次 type.text 同值 vs 不同值
      feed([{ action: 'type', text: '同一段' }, { action: 'type', text: '同一段' }]);
      const rD1 = await draft('chat_send_d1');
      assert.equal(rD1.ok, true);
      assert.deepEqual(Object.keys(rD1.manifest.params.properties), ['text']);
      feed([{ action: 'type', text: '第一段' }, { action: 'type', text: '第二段' }]);
      const rD2 = await draft('chat_send_d2');
      assert.equal(rD2.ok, true);
      assert.deepEqual(Object.keys(rD2.manifest.params.properties), ['text', 'text_2']);
      assert.equal(rD2.manifest.params.properties.text.maxLength, 1000);

      // 变体 E：9 个不同参数 → draft_unsupported 不落盘
      const nine = Array.from({ length: 9 }, (_, i) => ({ action: 'type', text: `不同值${i}` }));
      feed(nine);
      const rE = await draft('chat_send_e');
      assert.equal(rE.ok, false);
      assert.equal(rE.error.code, 'draft_unsupported');
      assert.ok(!fs.existsSync(draftFile('chat_send_e')));

      // 变体 F1：捕获值 >20 字 → example 值截断 ≤20 字且落盘可过校验
      const longVal = '超长的参数值文字用于验证截断规则一二三四五六七八九十';
      feed([{ action: 'type', text: longVal }]);
      const rF1 = await draft('chat_send_f1');
      assert.equal(rF1.ok, true, JSON.stringify(rF1));
      assert.equal(Array.from(rF1.manifest.example.text).length <= 20, true);
      assert.ok(JSON.stringify(rF1.manifest.example).length <= 60);

      // 变体 F2：多个长值截断后 example 紧凑仍 >60 字 → 不落盘返回带 path 的 errors
      const fourLong = Array.from({ length: 4 }, (_, i) => ({ action: 'type', text: `第${i}个长文本参数值abcdefghij${i}klmnopqrstuv` }));
      feed(fourLong);
      const rF2 = await draft('chat_send_f2');
      assert.equal(rF2.ok, false, '紧凑 >60 字不落盘');
      assert.ok(Array.isArray(rF2.errors) && rF2.errors.length > 0 && typeof rF2.errors[0].path === 'string');
      assert.ok(!fs.existsSync(draftFile('chat_send_f2')));

      // version = 账本/_history 已见最大 + 1（预置 _history 最大 v5，无 flows 同名）
      const histDir = path.join(flowsDir(env.ws), '_history');
      fs.mkdirSync(histDir, { recursive: true });
      fs.writeFileSync(path.join(histDir, 'ver_check@v5.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(histDir, 'ver_check@v3.json'), '{}', 'utf8');
      feed([{ action: 'type', text: 'abc' }]);
      const rVer = await draft('ver_check');
      assert.equal(rVer.ok, true);
      assert.equal(rVer.version, 6, 'version = max(_history 5) + 1 = 6');
      assert.equal(rVer.manifest.scenario.process, 'msedge', 'scenario 用调用方传入');
      assert.ok(env.bridge.calls.length === 0, 'draft 全程零 bridge 请求');
    } finally {
      env.close();
    }
  });

  suite.test('[C03] draft 遇 mark/x/expect/禁用项：draft_unsupported 不落盘并给原因', async () => {
    const env = await makeCEnv();
    const draftsDir = path.join(flowsDir(env.ws), '_drafts');
    const okBatch = (actions, extra = {}) => ({
      sessionId: 's_c3', workspace: env.ws, toolName: 'lens_act',
      actions, results: actions.map((a) => ({ action: a.action, ok: true })), ok: true, ...extra,
    });
    const cases = [
      ['mark', okBatch([{ action: 'click', mark: 1 }]), 'mark'],
      ['xy', okBatch([{ action: 'click', x: 100, y: 200 }]), 'x'],
      ['move', okBatch([{ action: 'move', find: '位置' }]), 'move'],
      ['drag', okBatch([{ action: 'drag', from: [1, 2], to: [3, 4] }]), 'drag'],
      ['focus', okBatch([{ action: 'focus_window', title_contains: '记事本' }]), 'focus_window'],
      ['scroll_nofind', okBatch([{ action: 'scroll', direction: 'down', amount: 2 }]), 'scroll'],
      ['scroll_neg', okBatch([{ action: 'scroll', find: '列表', direction: 'down', amount: -1 }]), 'amount'],
      ['scroll_left', okBatch([{ action: 'scroll', find: '列表', direction: 'left' }]), 'direction'],
      ['exp', { ...okBatch([{ action: 'click', find: '保存', expect: { text: '好' } }]) }, 'expect'],
      ['skip', { sessionId: 's_c3', workspace: env.ws, toolName: 'lens_act', ok: true, actions: [{ action: 'click', find: '甲' }, { action: 'click', find: '乙' }], results: [{ action: 'click', ok: true }, { action: 'click', ok: false, skipped: true }] }, 'skipped'],
      ['resfail', { sessionId: 's_c3', workspace: env.ws, toolName: 'lens_act', ok: false, actions: [{ action: 'click', find: '甲' }], results: [{ action: 'click', ok: false, error: { code: 'not_found' } }] }, 'ok'],
      ['match_index', okBatch([{ action: 'click', find: '保存', match_index: 2 }]), 'match_index'],
      ['match_text', okBatch([{ action: 'click', find: '保存', match_text: '保存按钮' }]), 'match_text'],
      ['anchor', okBatch([{ action: 'click', anchor: 'a1' }]), 'anchor'],
      ['image', okBatch([{ action: 'click', image: { box: [0, 0, 10, 10] } }]), 'image'],
      ['near', okBatch([{ action: 'click', find: '保存', near: [10, 20] }]), 'near'],
    ];
    try {
      for (const [key, batch, expectWord] of cases) {
        env.manager.onActSuccess(batch);
        const name = `cap_${key}`.slice(0, 24);
        const before = listDirSafe(draftsDir);
        const r = await env.call({ action: 'draft', name, scenario: { process: 'msedge' } }, 's_c3');
        assert.equal(r.ok, false, `${key} 应拒`);
        assert.equal(r.error.code, 'draft_unsupported', `${key} code=${r.error.code}`);
        assert.ok(Array.isArray(r.error.reasons) && r.error.reasons.length > 0, `${key} 原因数组`);
        assert.ok(r.error.reasons.some((s) => s.includes(expectWord)), `${key} 原因含字段/动作名 ${expectWord}：${r.error.reasons.join(' | ')}`);
        assert.ok(r.error.hint && r.suggestions.length > 0, '给改写建议');
        assert.deepEqual(listDirSafe(draftsDir), before, `${key} _drafts 无新增`);
        assert.ok(!fs.existsSync(path.join(flowsDir(env.ws), `${name}.json`)), 'flows/ 无变化');

        // 不带 manifest 的后续 draft 仍逐条返回上次原因（不清空）
        env.manager.lastBatchBySession.delete('s_c3'); // 连内存批次过期/清掉后也走保留原因回放
        const r2 = await env.call({ action: 'draft', name: `cap_${key}_again`.slice(0, 24), scenario: { process: 'msedge' } }, 's_c3');
        assert.equal(r2.ok, false);
        assert.equal(r2.error.code, 'draft_unsupported');
        assert.deepEqual(r2.error.reasons, r.error.reasons, '保留原因逐条一致');
        env.manager.lastUnsupportedBySession.clear();
      }
      assert.equal(env.bridge.calls.length, 0, '零 bridge 请求');
    } finally {
      env.close();
    }
  });

  suite.test('[C04] draft(manifest) 非法不落盘 + validate 纯静态', async () => {
    const env = await makeCEnv();
    const draftsDir = path.join(flowsDir(env.ws), '_drafts');
    try {
      const okM = baseManifest({ name: 'ok', params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '保存' } }] });
      const rOk = await env.call({ action: 'draft', name: 'ok', manifest: okM });
      assert.equal(rOk.ok, true);
      const okBytes = fs.readFileSync(path.join(draftsDir, 'ok.json'));

      // ⑤ 对照之外先测④：在用 active flow `live`
      const liveM = baseManifest({ name: 'live' });
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: liveM });
      env.manager.syncNow(null, env.ws);
      const liveBytes = fs.readFileSync(path.join(flowsDir(env.ws), 'live.json'));
      const toolDefBefore = env.host.tools.get('lens_flow_live');

      // ① focus_window 清单
      const badM = baseManifest({
        name: 'bad', params: EMPTY_PARAMS, example: {},
        steps: [{ do: { action: 'focus_window', title_contains: '记事本' } }],
      });
      const r1 = await env.call({ action: 'draft', name: 'bad', manifest: badM });
      assert.equal(r1.ok, false);
      assert.equal(r1.error.code, 'E_DO');
      assert.ok(r1.errors.some((e) => e.path === 'steps[0].do.action' && e.code === 'E_DO'), JSON.stringify(r1.errors));
      assert.ok(!fs.existsSync(path.join(draftsDir, 'bad.json')));

      // ② manifest.name !== name
      const r2 = await env.call({ action: 'draft', name: 'other_name', manifest: { ...okM, name: 'mismatch_name' } });
      assert.equal(r2.ok, false);
      assert.ok(Array.isArray(r2.errors) && r2.errors.length > 0 && r2.errors[0].path);
      assert.ok(!fs.existsSync(path.join(draftsDir, 'other_name.json')));

      // ③ 已有草稿不带 overwrite → 拒且原字节不变
      const r3 = await env.call({ action: 'draft', name: 'ok', manifest: { ...okM, version: 2 } });
      assert.equal(r3.ok, false);
      assert.ok(r3.error.code === 'draft_exists' || r3.error.code === 'overwrite_required');
      assert.ok(fs.readFileSync(path.join(draftsDir, 'ok.json')).equals(okBytes));

      // ④ 同名在用流程不带 overwrite → 拒
      const r4 = await env.call({ action: 'draft', name: 'live', manifest: { ...liveM, version: 2 } });
      assert.equal(r4.ok, false);
      assert.ok(r4.error.code === 'overwrite_required' || r4.error.code === 'draft_exists');
      assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), 'live.json')).equals(liveBytes));
      assert.equal(env.host.tools.get('lens_flow_live'), toolDefBefore);

      // ⑤ 合法 manifest + overwrite:true → 只覆盖 _drafts/ok.json
      const newOk = { ...okM, description: '覆盖后的草稿描述；用于验证 overwrite 覆盖路径；不提交表单' };
      const r5 = await env.call({ action: 'draft', name: 'ok', manifest: newOk, overwrite: true });
      assert.equal(r5.ok, true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(draftsDir, 'ok.json'), 'utf8')).description, newOk.description);

      // ⑥ validate {manifest} 与 {name}（指向草稿与在用清单）：validate 前取快照核对零写入
      const snapWs0 = snapshotTree(env.ws);
      const snapHome0 = snapshotTree(env.home);
      const beforeLedger = env.ledgerHash();
      const callsBefore = env.bridge.calls.length;
      const vM = await env.call({ action: 'validate', manifest: newOk });
      assert.equal(vM.ok, true, JSON.stringify(vM));
      assert.equal(vM.summary.steps, newOk.steps.length);
      assert.ok(vM.summary.assembled_desc_len <= 200 && typeof vM.summary.assembled_desc_preview === 'string');
      const vNameDraft = await env.call({ action: 'validate', name: 'ok' });
      assert.equal(vNameDraft.ok, true);
      const vNameFlow = await env.call({ action: 'validate', name: 'live' });
      assert.equal(vNameFlow.ok, true);

      // ⑦ 同时传 name 与 manifest → 参数互斥错误
      const vBoth = await env.call({ action: 'validate', name: 'ok', manifest: newOk });
      assert.equal(vBoth.ok, false);
      assert.equal(vBoth.error.code, 'bad_args');

      // ⑧ 什么都不传 → 错误
      const vNone = await env.call({ action: 'validate' });
      assert.equal(vNone.ok, false);

      // 快照哈希（排除 mtime 抖动只比 sha）零变化、账本不变、0 bridge 请求
      const shaMap = (snap) => Object.fromEntries(Object.entries(snap).map(([k, v]) => [k, v.sha256]));
      assert.deepEqual(shaMap(snapshotTree(env.ws)), shaMap(snapWs0), 'validate/draft 失败前后工作区文件哈希零变化（除预期的 ok 覆盖在快照前已完成）');
      assert.deepEqual(shaMap(snapshotTree(env.home)), shaMap(snapHome0), 'home 文件哈希零变化');
      assert.equal(env.ledgerHash(), beforeLedger);
      assert.equal(env.bridge.calls.length, callsBefore);
      assert.ok(!fs.existsSync(path.join(flowsDir(env.ws), 'bad.json')));
      void diffSnapshots;
    } finally {
      env.close();
    }
  });

  suite.test('[C05] no_recent_act 与无记录边界', async () => {
    let nowMs = Date.now();
    const env = await makeCEnv({ nowFn: () => nowMs });
    const draftsDir = path.join(flowsDir(env.ws), '_drafts');
    const callDraft = (extra = {}, sid = 's_self') => env.call({ action: 'draft', name: 'x_cap', scenario: { process: 'msedge' }, ...extra }, sid);
    try {
      const ledgerBefore = env.ledgerHash();
      // 1) 无任何记录 → no_recent_act
      const r0 = await callDraft();
      assert.equal(r0.ok, false);
      assert.equal(r0.error.code, 'no_recent_act');
      assert.ok(!listDirSafe(draftsDir).length, '_drafts 无文件');

      // 2) 其它会话的记录不计入本会话（每会话隔离）
      env.manager.onActSuccess({
        sessionId: 's_other', workspace: env.ws, toolName: 'lens_act',
        actions: [{ action: 'click', find: '按钮' }, { action: 'click', find: '确认' }],
        results: [{ ok: true }, { ok: true }], ok: true,
      });
      const rOther = await callDraft({}, 's_self');
      assert.equal(rOther.ok, false);
      assert.equal(rOther.error.code, 'no_recent_act');
      assert.ok(!listDirSafe(draftsDir).length);

      // 3) 单动作成功批次按定稿可作最近记录 → draft 可转换（不静默丢错）
      env.manager.onActSuccess({
        sessionId: 's_self', workspace: env.ws, toolName: 'lens_act',
        actions: [{ action: 'click', find: '唯一按钮' }], results: [{ action: 'click', ok: true }], ok: true,
      });
      const rSingle = await callDraft({ name: 'single_cap' });
      assert.equal(rSingle.ok, true, JSON.stringify(rSingle));
      assert.equal(rSingle.manifest.steps.length, 1);

      // 4) 失败批次 / 带 expect 批次 / skipped / refused / paused → draft_unsupported
      const badBatches = [
        { ok: false, actions: [{ action: 'click', find: '甲' }], results: [{ ok: false, error: { code: 'not_found' } }] },
        { ok: true, hasExpect: true, actions: [{ action: 'click', find: '甲' }], results: [{ ok: true }] },
        { ok: true, actions: [{ action: 'click', find: '甲' }], results: [{ ok: false, skipped: true }] },
        { ok: false, refused: true, actions: [{ action: 'click', find: '甲' }], results: [{ ok: false, refused: true }] },
        { ok: false, paused: true, took_over: true, actions: [{ action: 'click', find: '甲' }], results: [{ ok: false }] },
      ];
      for (const [i, b] of badBatches.entries()) {
        env.manager.onActSuccess({ sessionId: 's_self', workspace: env.ws, toolName: 'lens_act', ...b });
        const rb = await callDraft({ name: `bad_b${i}` });
        assert.equal(rb.ok, false, `bad batch ${i}`);
        assert.equal(rb.error.code, 'draft_unsupported', `bad batch ${i} code=${rb.error.code}`);
        assert.ok(rb.error.reasons.length > 0);
      }

      // 5) TTL >30min 过期 → 回到 no_recent_act
      env.manager.onActSuccess({
        sessionId: 's_self', workspace: env.ws, toolName: 'lens_act',
        actions: [{ action: 'click', find: '按钮甲' }, { action: 'click', find: '按钮乙' }],
        results: [{ ok: true }, { ok: true }], ok: true,
      });
      nowMs += 31 * 60 * 1000;
      env.manager.lastUnsupportedBySession.delete('s_self'); // 排除 C03 保留原因，纯测批次 TTL
      const rTtl = await callDraft({ name: 'ttl_cap' });
      assert.equal(rTtl.ok, false);
      assert.equal(rTtl.error.code, 'no_recent_act');
      assert.ok(!fs.existsSync(path.join(draftsDir, 'ttl_cap.json')));

      // 6) validate {name:'none'} → ok:false + 明确错误码/提示
      const rVal = await env.call({ action: 'validate', name: 'none' });
      assert.equal(rVal.ok, false);
      assert.ok(rVal.error?.code && (rVal.error.hint || rVal.error.message));

      // 7) draft 既不传 scenario 也不传 manifest → 参数错误不落盘
      const rNoBoth = await env.call({ action: 'draft', name: 'noboth' });
      assert.equal(rNoBoth.ok, false);
      assert.equal(rNoBoth.error.code, 'bad_args');

      assert.equal(env.bridge.calls.length, 0);
      assert.equal(env.ledgerHash(), ledgerBefore);
      assert.ok(!fs.existsSync(path.join(draftsDir, 'x_cap.json')));
    } finally {
      env.close();
    }
  });

  suite.test('[C06] install/retire/rollback 缺 user_confirmed 拒且零写入', async () => {
    const env = await makeCEnv();
    try {
      const mOk = baseManifest({ name: 'ok', params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '保存' } }] });
      writeFlowFile(env.ws, 'ok.json', mOk, '_drafts');
      const mDemo = baseManifest({ name: 'demo' });
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mDemo });
      // v0 归档
      fs.writeFileSync(path.join(flowsDir(env.ws), '_history', 'demo@v0.json'), JSON.stringify({ ...mDemo, version: 0 }), 'utf8');
      env.manager.syncNow(null, env.ws);

      const ledgerBefore = env.ledgerHash();
      const draftBytes = fs.readFileSync(path.join(flowsDir(env.ws), '_drafts', 'ok.json'));
      const toolsBefore = [...env.host.tools.keys()].sort();
      const callsBefore = env.host.ask.calls.length;
      assert.equal(env.host.tools.has('lens_flow_demo'), true);

      const badCalls = [
        { action: 'install', name: 'ok' },
        { action: 'install', name: 'ok', user_confirmed: false },
        { action: 'retire', name: 'demo' },
        { action: 'rollback', name: 'demo', version: 1 },
      ];
      for (const c of badCalls) {
        const r = await env.call(c);
        assert.equal(r?.ok, false, JSON.stringify(c));
        assert.equal(r.error.code, 'user_confirmation_required', `${c.action} 缺 user_confirmed`);
        assert.equal(env.ledgerHash(), ledgerBefore, `${c.action} 账本字节不变`);
        assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), '_drafts', 'ok.json')).equals(draftBytes));
        assert.deepEqual([...env.host.tools.keys()].sort(), toolsBefore, '工具表不变');
      }
      assert.ok(env.host.ask.calls.length - callsBefore <= 4, '①–④ 每例 ask 至多 1 次');
      // user_confirmed 非 boolean（字符串）按参数校验拒
      const rStr = await env.call({ action: 'install', name: 'ok', user_confirmed: 'yes' });
      assert.equal(rStr?.ok, false);
      assert.equal(rStr.error.code, 'bad_args');
      assert.equal(env.ledgerHash(), ledgerBefore);

      // 审计无 install/retire/rollback/run 行（只可能有 host_ask）
      const audit = env.audit();
      assert.ok(!audit.some((l) => ['install', 'retire', 'rollback', 'run'].includes(l.event)), `审计多出执行行：${JSON.stringify(audit.map((l) => l.event))}`);

      // ⑤ 其它 action 传 user_confirmed:true 不报错（忽略该字段）
      assert.equal((await env.call({ action: 'status', user_confirmed: true })).ok, true);
      assert.equal((await env.call({ action: 'validate', name: 'ok', user_confirmed: true })).ok, true);
      assert.equal((await env.call({ action: 'draft', name: 'uc_draft', manifest: baseManifest({ name: 'uc_draft' }), user_confirmed: true })).ok, true);
      const rTest = await env.call({ action: 'test', name: 'ok', user_confirmed: true });
      assert.equal(rTest.ok, true, JSON.stringify(rTest));
      assert.equal(env.ledgerHash(), ledgerBefore);
    } finally {
      env.close();
    }
  });
  registerGroupCPart2(suite);
}

export function registerGroupCPart2(suite) {
  suite.group('C');

  suite.test('[C07] 外发 install 六场景（takeover/缺 ask/拒绝/超时/批准/非外发也 ask）', async () => {
    const extDraft = externalManifest({
      name: 'ext', params: EMPTY_PARAMS, example: {},
      steps: [{ do: { action: 'click', find: '发送按钮' } }],
      confirm_mode: 'every',
    });
    delete extDraft.confirm_mode; // confirm_mode 缺省 every
    const locDraft = baseManifest({ name: 'local' });

    const prepDrafts = (env) => {
      writeFlowFile(env.ws, 'ext.json', extDraft, '_drafts');
      writeFlowFile(env.ws, 'local.json', locDraft, '_drafts');
    };

    // A：takeover:false + 有 ask → takeover_required
    {
      const env = await makeCEnv({ cfg: { takeover: false } });
      try {
        prepDrafts(env);
        const ledger0 = env.ledgerHash();
        const r = await env.call({ action: 'install', name: 'ext', user_confirmed: true });
        assert.equal(r?.ok, false);
        assert.equal(r.error.code, 'takeover_required');
        assert.equal(env.host.tools.has('lens_flow_ext'), false);
        assert.equal(env.ledgerHash(), ledger0);
        assert.ok(fs.existsSync(path.join(flowsDir(env.ws), '_drafts', 'ext.json')));
      } finally { env.close(); }
    }

    // B：缺 ask 能力 → host_approval_unavailable（ask 增量 0、零写入、草稿保留）
    {
      const env = await makeCEnv();
      try {
        prepDrafts(env);
        env.host.ask.setAvailable(false);
        const ledger0 = env.ledgerHash();
        const ask0 = env.host.ask.calls.length;
        const r = await env.call({ action: 'install', name: 'ext', user_confirmed: true });
        assert.equal(r?.ok, false);
        assert.equal(r.error.code, 'host_approval_unavailable');
        assert.equal(env.host.ask.calls.length - ask0, 0);
        assert.equal(env.ledgerHash(), ledger0);
        assert.equal(env.host.tools.has('lens_flow_ext'), false);
        assert.ok(fs.existsSync(path.join(flowsDir(env.ws), '_drafts', 'ext.json')));
        assert.ok(!env.audit().some((l) => l.event === 'install'));
      } finally { env.close(); }
    }

    // C：宿主拒绝 → 无 flow 结果码 + host_ask / host_approval_denied 7 键简式
    {
      const env = await makeCEnv();
      try {
        prepDrafts(env);
        env.host.ask.setMode('reject');
        const ledger0 = env.ledgerHash();
        const audit0 = env.audit().length;
        const ask0 = env.host.ask.calls.length;
        const r = await env.call({ action: 'install', name: 'ext', user_confirmed: true });
        assert.ok(!r || r.ok === undefined, '无 flow 结果码');
        assert.notEqual(r?.error?.code, 'host_approval_unavailable');
        assert.equal(env.host.ask.calls.length - ask0, 1);
        const lines = env.audit().slice(audit0);
        const sortedEvents = lines.map((l) => l.event).sort();
        assert.deepEqual(sortedEvents, ['host_approval_denied', 'host_ask']);
        for (const l of lines) {
          assert.equal(l.action, 'install');
          assert.equal(l.risk, 'external_effect');
          assert.equal(l.confirm_mode, 'every');
          assert.ok(!('reason' in l));
          assertSchemaValid(l, 'flow_audit_line');
        }
        assert.ok(!JSON.stringify(lines).includes('user_confirmed') || true); // reason 未记即可
        assert.ok(!lines.some((l) => JSON.stringify(l).includes('user_confirmed')), '审计不记 args/reason 全文');
        assert.equal(env.ledgerHash(), ledger0);
        assert.equal(env.host.tools.has('lens_flow_ext'), false);
      } finally { env.close(); }
    }

    // D：宿主超时/无人应答（timeout 纯超时无 decided；timeout_with_denied 宿主回报 cancelled）
    for (const [mode, wantDenied] of [['timeout', false], ['timeout_with_denied', true]]) {
      const env = await makeCEnv();
      try {
        prepDrafts(env);
        env.host.ask.setMode(mode);
        const ledger0 = env.ledgerHash();
        const audit0 = env.audit().length;
        const r = await env.call({ action: 'install', name: 'ext', user_confirmed: true });
        assert.ok(r === undefined || r?.ok === undefined, `${mode} 无 flow 结果码`);
        assert.notEqual(r?.error?.code, 'host_approval_unavailable');
        const lines = env.audit().slice(audit0);
        assert.deepEqual(lines.map((l) => l.event).sort(), wantDenied ? ['host_approval_denied', 'host_ask'] : ['host_ask']);
        for (const l of lines) {
          assert.equal(l.action, 'install');
          assert.ok(!('reason' in l));
          assertSchemaValid(l, 'flow_audit_line');
        }
        assert.equal(env.ledgerHash(), ledger0);
        assert.equal(env.host.tools.has('lens_flow_ext'), false);
      } finally { env.close(); }
    }

    // E：批准 → 启用成功；另测 auto 未显式选降 every + 显式选 auto 生效
    {
      const env = await makeCEnv();
      try {
        prepDrafts(env);
        const rAutoUnchosen = await env.call({ action: 'install', name: 'ext', user_confirmed: true, confirm_mode: 'auto' });
        assert.equal(rAutoUnchosen.ok, true, JSON.stringify(rAutoUnchosen));
        assert.equal(rAutoUnchosen.registered_as, 'lens_flow_ext');
        assert.equal(rAutoUnchosen.version, 1);
        assert.equal(rAutoUnchosen.risk, 'external_effect');
        assert.equal(rAutoUnchosen.active_count, 1);
        assert.equal(rAutoUnchosen.confirm_mode, 'every', '未在 ask 显式选 auto → 降 every');
        assert.ok(rAutoUnchosen.warnings.some((w) => w.includes('every')));
        assert.equal(env.host.tools.has('lens_flow_ext'), true);
        const def = env.host.tools.get('lens_flow_ext');
        assert.ok(def.description.endsWith('[流程 v1｜外发]'), `description 尾轻标：${def.description}`);
        assert.deepEqual(def.parameters, validateFlow(extDraft).normalized.params);
        assert.ok(!('user_confirmed' in def.parameters.properties));
        assert.equal(env.ledger().flows.ext.confirm_mode, 'every');

        // retire 后用显式 ask.choice 重选 auto → 生效 auto
        await env.call({ action: 'retire', name: 'ext', user_confirmed: true });
        env.host.ask.choice = { confirm_mode: 'auto' };
        const rAutoExplicit = await env.call({ action: 'install', name: 'ext', user_confirmed: true, confirm_mode: 'auto' });
        assert.equal(rAutoExplicit.ok, true);
        assert.equal(rAutoExplicit.confirm_mode, 'auto', 'ask 显式选 auto 生效');
        env.host.ask.choice = null;
      } finally { env.close(); }
    }

    // F：非外发 install 同样 1 次 ask，confirm_mode null，尾 [流程 v1]
    {
      const env = await makeCEnv();
      try {
        prepDrafts(env);
        const ask0 = env.host.ask.calls.length;
        const r = await env.call({ action: 'install', name: 'local', user_confirmed: true });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(env.host.ask.calls.length - ask0, 1, '非外发 install 恰 1 次 ask');
        assert.equal(r.confirm_mode, null);
        assert.equal(env.ledger().flows.local.confirm_mode, null);
        const def = env.host.tools.get('lens_flow_local');
        assert.ok(def && def.description.endsWith('[流程 v1]'));
        assert.ok(!def.description.endsWith('外发]'));
        assert.deepEqual(def.parameters, validateFlow(locDraft).normalized.params);
        const reason = env.host.ask.reasons[env.host.ask.reasons.length - 1];
        assert.ok(reason.includes('"name":"local"'), 'reason 含本次参数全文');
        assert.ok(reason.includes('click('), 'reason 含展开动作计划');
        assert.ok(reason.includes('"process":"msedge"') && reason.includes('pin'), 'reason 含 scenario+pin');
        assert.ok(reason.includes('不可撤回'), 'reason 含不可撤回提示');
        const audit = env.audit();
        assert.ok(audit.some((l) => l.event === 'host_ask' && l.action === 'install' && l.confirm_mode === null));
        assert.ok(audit.some((l) => l.event === 'install' && l.flow === 'local' && l.confirm_mode === null));
      } finally { env.close(); }
    }
  });

  suite.test('[C08] install 成功记账、注册、归档（local_write 与 external every；均经 ask）', async () => {
    const env = await makeCEnv({ cfg: { takeover: true } });
    try {
      const demoM = baseManifest({
        name: 'demo', params: TEXT_PARAM(), example: { text: '示例备注' },
        description: '把指定文字填入备注框；当需要重复录入同类备注时用；不提交表单',
      });
      const extM = externalManifest({
        name: 'ext', params: EMPTY_PARAMS, example: {},
        description: '点击发送按钮提交表单；当用户确认要发送当前内容时用；会真实发送不可撤回',
        steps: [{ do: { action: 'click', find: '发送' } }],
      });
      const demoDraftPath = writeFlowFile(env.ws, 'demo.json', demoM, '_drafts');
      const extDraftPath = writeFlowFile(env.ws, 'ext.json', extM, '_drafts');
      const demoBytes = fs.readFileSync(demoDraftPath);
      const extBytes = fs.readFileSync(extDraftPath);
      assert.equal(env.host.tools.has('lens_flow_demo'), false, '未 install 前工具表无该工具');

      const ask0 = env.host.ask.calls.length;
      const rD = await env.call({ action: 'install', name: 'demo', user_confirmed: true });
      assert.equal(rD.ok, true, JSON.stringify(rD));
      assert.equal(env.host.ask.calls.length - ask0, 1, 'demo install 1 次 ask');
      const askDemoReason = env.host.ask.reasons[env.host.ask.reasons.length - 1];

      const ask1 = env.host.ask.calls.length;
      const rE = await env.call({ action: 'install', name: 'ext', user_confirmed: true });
      assert.equal(rE.ok, true, JSON.stringify(rE));
      assert.equal(env.host.ask.calls.length - ask1, 1, 'ext install 1 次 ask');

      // 文件移动非复制、归档逐字节等于 flows
      assert.ok(!fs.existsSync(demoDraftPath) && !fs.existsSync(extDraftPath), '_drafts 无残留');
      assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), 'demo.json')).equals(demoBytes));
      assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), 'ext.json')).equals(extBytes));
      assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), '_history', 'demo@v1.json')).equals(demoBytes));
      assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), '_history', 'ext@v1.json')).equals(extBytes));

      // 账本逐项
      const lg = env.ledger();
      const dRow = lg.flows.demo;
      const eRow = lg.flows.ext;
      assert.equal(dRow.state, 'active');
      assert.equal(dRow.version, 1);
      assert.equal(dRow.approved_sha256, sha256Hex(demoBytes));
      assert.equal(dRow.runs, 0);
      assert.equal(dRow.ok, 0);
      assert.equal(dRow.consecutive_fail, 0);
      assert.equal(dRow.consecutive_gate_block, 0);
      assert.equal(dRow.env_fails, 0);
      assert.equal(dRow.confirmed_runs, 0);
      assert.ok(dRow.installed_at > 0);
      assert.equal(dRow.confirm_mode, null);
      assert.ok(dRow.confirm_first_n === null || !('confirm_first_n' in dRow));
      assert.equal(dRow.history[0].reason, 'install');
      assert.equal(dRow.history[0].version, 1);
      assert.equal(dRow.history[0].sha256, sha256Hex(demoBytes));
      assert.equal(eRow.state, 'active');
      assert.equal(eRow.confirm_mode, 'every');
      assert.equal(eRow.approved_sha256, sha256Hex(extBytes));
      assert.equal(eRow.history[0].reason, 'install');

      // 工具定义
      assert.equal(rD.registered_as, 'lens_flow_demo');
      assert.equal(rD.risk, 'local_write');
      assert.ok(typeof rD.active_count === 'number');
      const dDef = env.host.tools.get('lens_flow_demo');
      assert.deepEqual(dDef.parameters, validateFlow(demoM).normalized.params);
      assert.deepEqual(dDef.parameters.properties, demoM.params.properties);
      assert.ok(dDef.description.length <= 200);
      assert.ok(dDef.description.endsWith('；[流程 v1]'));
      assert.ok(!dDef.description.includes('｜'));
      assert.ok(!dDef.description.includes('[工作区自造工具]') && !dDef.description.includes('[流程工具]'));
      const eDef = env.host.tools.get('lens_flow_ext');
      assert.deepEqual(eDef.parameters, validateFlow(extM).normalized.params);
      assert.ok(eDef.description.endsWith('[流程 v1｜外发]') && eDef.description.length <= 200);

      // demo ask reason 四要素
      assert.ok(askDemoReason.includes('user_confirmed') && askDemoReason.includes('click(') && askDemoReason.includes('scenario=') && askDemoReason.includes('不可撤回'));

      // 审计 host_ask + install（含 user_confirmed 审计标记、confirm_mode、sha8），不含参数/标题原文
      const audit = env.audit();
      assert.ok(audit.some((l) => l.event === 'host_ask' && l.flow === 'demo' && l.action === 'install' && l.confirm_mode === null));
      assert.ok(audit.some((l) => l.event === 'host_ask' && l.flow === 'ext' && l.action === 'install' && l.confirm_mode === 'every'));
      const insD = audit.find((l) => l.event === 'install' && l.flow === 'demo');
      const insE = audit.find((l) => l.event === 'install' && l.flow === 'ext');
      assert.ok(insD && insD.params?.user_confirmed && insD.sha8 === dRow.approved_sha256.slice(0, 16) && insD.confirm_mode === null);
      assert.ok(insE && insE.params?.user_confirmed && insE.confirm_mode === 'every');
      assert.ok(!JSON.stringify(audit).includes('示例备注'), '审计不含参数 example 原文');

      // status 可见 active 且 registered
      const st = await env.call({ action: 'status' });
      assert.ok(st.flows.active.some((x) => x.name === 'demo' && x.registered) && st.flows.active.some((x) => x.name === 'ext' && x.registered));
      assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 0);
    } finally {
      env.close();
    }
  });

  suite.test('[C09] install 就地重新审批全分支与草稿优先', async () => {
    const env = await makeCEnv();
    const now = Date.now();
    const mk = (name, version = 1, descTag = '') => baseManifest({
      name, version,
      description: `就地重审测试流程 ${name}${descTag}；验证 install 分支；不提交表单`,
    });
    try {
      // ① 四状态未变
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('lk_same'), state: 'locked', extraRow: { locked_reason: 'unknown' } });
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('hid_same'), state: 'hidden', extraRow: { last_ok_at: now - 15 * 86400000 } });
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('stl_same'), state: 'stale', extraRow: { stale_reason: 'gate_block', consecutive_gate_block: 3 } });
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('ret_same'), state: 'retired', extraRow: { retired_at: now } });

      writeInflightAtomic(env.home, env.wsKey, { run_id: 'r_legacy_c09_lk', flow: 'lk_same', version: 1, started_at: now });
      const infPath = inflightFilePath(env.home, env.wsKey);
      assert.ok(fs.existsSync(infPath));

      for (const n of ['lk_same', 'hid_same', 'stl_same', 'ret_same']) {
        const fp = path.join(flowsDir(env.ws), `${n}.json`);
        const bytes0 = fs.readFileSync(fp);
        const mtime0 = fs.statSync(fp).mtimeMs;
        const hdir = path.join(flowsDir(env.ws), '_history');
        const histCount0 = fs.readdirSync(hdir).filter((f) => f.startsWith(`${n}@`)).length;
        const row0 = env.ledger().flows[n];
        const ask0 = env.host.ask.calls.length;
        const r = await env.call({ action: 'install', name: n, user_confirmed: true });
        assert.equal(r.ok, true, `${n}: ${JSON.stringify(r)}`);
        assert.equal(env.host.ask.calls.length - ask0, 1, `${n} ask 1 次`);
        assert.ok(fs.readFileSync(fp).equals(bytes0), `${n} 文件字节不变`);
        assert.equal(fs.statSync(fp).mtimeMs, mtime0, `${n} mtime 不变`);
        assert.equal(fs.readdirSync(hdir).filter((f) => f.startsWith(`${n}@`)).length, histCount0, `${n} _history 文件数不变`);
        const row = env.ledger().flows[n];
        assert.equal(row.history.length, row0.history.length, `${n} history[] 无新增`);
        assert.equal(row.version, row0.version);
        assert.equal(row.approved_sha256, sha256Hex(bytes0));
        assert.equal(row.state, 'active');
        assert.equal(row.consecutive_fail, 0);
        assert.equal(env.host.tools.has(`lens_flow_${n}`), true, `${n} 工具恢复注册`);
      }
      assert.ok(!fs.existsSync(infPath), 'locked 批准成功后遗留 inflight 被删除');

      // ② 文件已变 version 未升 → version_not_incremented，零写入
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('nr_same'), state: 'needs_reapproval' });
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('hid_chg'), state: 'hidden', extraRow: { last_ok_at: now - 15 * 86400000 } });
      for (const n of ['nr_same', 'hid_chg']) {
        const fp = path.join(flowsDir(env.ws), `${n}.json`);
        const mNew = { ...JSON.parse(fs.readFileSync(fp, 'utf8')), description: `${mk(n).description}（已改一字节内容）` };
        fs.writeFileSync(fp, JSON.stringify(mNew, null, 2), 'utf8');
        const bytes0 = fs.readFileSync(fp);
        const ledger0 = env.ledgerHash();
        const r = await env.call({ action: 'install', name: n, user_confirmed: true });
        assert.equal(r?.ok, false, `${n} 应拒`);
        assert.equal(r.error.code, 'version_not_incremented', `${n} code=${r.error.code}`);
        assert.ok(r.error.hint.includes('version'));
        assert.ok(fs.readFileSync(fp).equals(bytes0), '插件未改写文件');
        assert.equal(env.ledgerHash(), ledger0, '账本不变');
        assert.equal(env.host.tools.has(`lens_flow_${n}`), false);
      }

      // ③ 文件已变且 version 升 → 通过并归档 reapprove
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('nr_ok', 1), state: 'needs_reapproval' });
      const fpOk = path.join(flowsDir(env.ws), 'nr_ok.json');
      fs.writeFileSync(fpOk, JSON.stringify(mk('nr_ok', 2, 'v2'), null, 2), 'utf8');
      const okBytes2 = fs.readFileSync(fpOk);
      const rOk = await env.call({ action: 'install', name: 'nr_ok', user_confirmed: true });
      assert.equal(rOk.ok, true, JSON.stringify(rOk));
      assert.equal(rOk.version, 2);
      assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), '_history', 'nr_ok@v2.json')).equals(okBytes2));
      const rowOk = env.ledger().flows.nr_ok;
      assert.equal(rowOk.version, 2);
      assert.equal(rowOk.approved_sha256, sha256Hex(okBytes2));
      assert.equal(rowOk.state, 'active');
      assert.equal(rowOk.history.at(-1).reason, 'reapprove');
      assert.equal(rowOk.history.at(-1).version, 2);

      // ③b hist_ver：账本 2、_history 最大 5 → v3 拒、v6 过
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('hist_ver', 1), state: 'needs_reapproval' });
      const lPath = ledgerFilePath(env.home, env.wsKey);
      const lg = JSON.parse(fs.readFileSync(lPath, 'utf8'));
      lg.flows.hist_ver.version = 2;
      lg.flows.hist_ver.history.push({ version: 5, sha256: 'a'.repeat(64), archived_at: now, reason: 'install' });
      fs.writeFileSync(lPath, JSON.stringify(lg, null, 2), 'utf8');
      fs.writeFileSync(path.join(flowsDir(env.ws), '_history', 'hist_ver@v5.json'), JSON.stringify(mk('hist_ver', 5, 'v5'), null, 2), 'utf8');
      fs.writeFileSync(path.join(flowsDir(env.ws), 'hist_ver.json'), JSON.stringify(mk('hist_ver', 3, 'v3'), null, 2), 'utf8');
      const rV3 = await env.call({ action: 'install', name: 'hist_ver', user_confirmed: true });
      assert.equal(rV3?.ok, false);
      assert.equal(rV3.error.code, 'version_not_incremented');
      fs.writeFileSync(path.join(flowsDir(env.ws), 'hist_ver.json'), JSON.stringify(mk('hist_ver', 6, 'v6'), null, 2), 'utf8');
      const rV6 = await env.call({ action: 'install', name: 'hist_ver', user_confirmed: true });
      assert.equal(rV6.ok, true, JSON.stringify(rV6));
      assert.ok(fs.existsSync(path.join(flowsDir(env.ws), '_history', 'hist_ver@v6.json')));
      assert.equal(env.ledger().flows.hist_ver.history.at(-1).version, 6);

      // ④ disabled_failed 无草稿 → no_draft
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('dis_no_d'), state: 'disabled_failed' });
      const ledgerDis0 = env.ledgerHash();
      const rDis = await env.call({ action: 'install', name: 'dis_no_d', user_confirmed: true });
      assert.equal(rDis?.ok, false);
      assert.equal(rDis.error.code, 'no_draft');
      assert.equal(env.ledgerHash(), ledgerDis0);

      // ⑤ 改坏清单 → errors 带 path、不启用、state 保持 needs_reapproval
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('brok_m'), state: 'needs_reapproval' });
      const badM = mk('brok_m');
      badM.steps = [{ do: { action: 'focus_window', title_contains: '记事本' } }];
      fs.writeFileSync(path.join(flowsDir(env.ws), 'brok_m.json'), JSON.stringify(badM, null, 2), 'utf8');
      env.manager.syncNow(null, env.ws);
      assert.equal(env.ledger().flows.brok_m.state, 'needs_reapproval', '改坏后保持 needs_reapproval');
      const ledgerB0 = env.ledgerHash();
      const rB = await env.call({ action: 'install', name: 'brok_m', user_confirmed: true });
      assert.equal(rB?.ok, false);
      assert.ok(Array.isArray(rB.errors) && rB.errors.some((e) => e.path === 'steps[0].do.action'));
      assert.equal(env.ledgerHash(), ledgerB0);
      assert.equal(env.ledger().flows.brok_m.state, 'needs_reapproval');
      assert.equal(env.host.tools.has('lens_flow_brok_m'), false);

      // ⑥ 草稿优先于就地重审
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mk('draft_win', 1, '旧版'), state: 'needs_reapproval' });
      const dWinM = mk('draft_win', 4, '草稿版');
      const draftP = writeFlowFile(env.ws, 'draft_win.json', dWinM, '_drafts');
      const draftBytes = fs.readFileSync(draftP);
      const rDw = await env.call({ action: 'install', name: 'draft_win', user_confirmed: true });
      assert.equal(rDw.ok, true, JSON.stringify(rDw));
      assert.equal(rDw.version, 4);
      assert.ok(!fs.existsSync(draftP));
      assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), 'draft_win.json')).equals(draftBytes));
      const rowDw = env.ledger().flows.draft_win;
      assert.equal(rowDw.version, 4);
      assert.equal(rowDw.history.at(-1).reason, 'install');
    } finally {
      env.close();
    }
  });

  suite.test('[C10] retire / rollback 经宿主 ask（非外发也 ask；拒绝/超时无结果码）', async () => {
    const env = await makeCEnv();
    const now = Date.now();
    try {
      const m1 = baseManifest({ name: 'demo', version: 1, steps: [{ do: { action: 'click', find: '旧按钮' } }, { do: { action: 'type', text: '{{text}}' } }] });
      const m2 = baseManifest({ name: 'demo', version: 2 });
      const text1 = JSON.stringify(m1, null, 2);
      const text2 = JSON.stringify(m2, null, 2);
      const b1 = Buffer.from(text1, 'utf8');
      const b2 = Buffer.from(text2, 'utf8');
      writeFlowFile(env.ws, 'demo.json', b2, '');
      fs.mkdirSync(path.join(flowsDir(env.ws), '_history'), { recursive: true });
      fs.writeFileSync(path.join(flowsDir(env.ws), '_history', 'demo@v1.json'), b1);
      fs.writeFileSync(path.join(flowsDir(env.ws), '_history', 'demo@v2.json'), b2);
      const sha1 = sha256Hex(b1);
      const sha2 = sha256Hex(b2);
      const seed = await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: m2, rawText: text2, writeHistory: false });
      void seed;
      const lPath = ledgerFilePath(env.home, env.wsKey);
      const lg = JSON.parse(fs.readFileSync(lPath, 'utf8'));
      lg.flows.demo.history = [
        { version: 1, sha256: sha1, archived_at: now - 1000, reason: 'install' },
        { version: 2, sha256: sha2, archived_at: now, reason: 'install' },
      ];
      fs.writeFileSync(lPath, JSON.stringify(lg, null, 2), 'utf8');
      env.manager.syncNow(null, env.ws);
      assert.ok(env.host.tools.has('lens_flow_demo'));
      assert.equal(env.ledger().flows.demo.risk ?? 'local_write', 'local_write');

      const sliceAudit = (n) => env.audit().slice(n);

      // ① retire ask 拒绝
      {
        const l0 = env.ledgerHash(), a0 = env.audit().length, q0 = env.host.ask.calls.length;
        env.host.ask.setMode('reject');
        const r = await env.call({ action: 'retire', name: 'demo', user_confirmed: true });
        assert.ok(!r || r.ok === undefined, '拒绝无 flow 结果码');
        assert.notEqual(r?.error?.code, 'host_approval_unavailable');
        assert.equal(env.host.ask.calls.length - q0, 1);
        assertHostSimpleAuditLines(sliceAudit(a0), ['host_ask', 'host_approval_denied'], 'retire');
        assert.equal(env.ledgerHash(), l0);
        assert.equal(env.host.tools.has('lens_flow_demo'), true);
      }
      // ①b reject_no_result：仅 host_ask
      {
        const l0 = env.ledgerHash(), a0 = env.audit().length;
        env.host.ask.setMode('reject_no_result');
        const r = await env.call({ action: 'retire', name: 'demo', user_confirmed: true });
        assert.equal(r, undefined);
        assertHostSimpleAuditLines(sliceAudit(a0), ['host_ask'], 'retire');
        assert.equal(env.ledgerHash(), l0);
      }
      // ③ rollback 拒绝
      {
        const l0 = env.ledgerHash(), a0 = env.audit().length, q0 = env.host.ask.calls.length;
        env.host.ask.setMode('reject');
        const r = await env.call({ action: 'rollback', name: 'demo', version: 1, user_confirmed: true });
        assert.ok(!r || r.ok === undefined);
        assert.equal(env.host.ask.calls.length - q0, 1);
        assertHostSimpleAuditLines(sliceAudit(a0), ['host_ask', 'host_approval_denied'], 'rollback');
        assert.equal(env.ledgerHash(), l0);
      }
      // ⑨ rollback 超时（纯 timeout 无 denied；timeout_with_denied 有 denied）
      for (const [mode, events] of [['timeout', ['host_ask']], ['timeout_with_denied', ['host_ask', 'host_approval_denied']]]) {
        const l0 = env.ledgerHash(), a0 = env.audit().length, q0 = env.host.ask.calls.length;
        env.host.ask.setMode(mode);
        const r = await env.call({ action: 'rollback', name: 'demo', version: 1, user_confirmed: true });
        assert.equal(r, undefined, `${mode} 无 handler 返回`);
        assert.equal(env.host.ask.calls.length - q0, 1);
        const lines = sliceAudit(a0);
        assert.deepEqual(lines.map((l) => l.event).sort(), [...events].sort());
        for (const l of lines) { assert.equal(l.action, 'rollback'); assert.ok(!('reason' in l)); }
        assert.equal(env.ledgerHash(), l0);
      }

      // ④ rollback 批准 → 恢复 v1
      env.host.ask.reset();
      {
        const a0 = env.audit().length, q0 = env.host.ask.calls.length;
        const r = await env.call({ action: 'rollback', name: 'demo', version: 1, user_confirmed: true });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.version, 1);
        assert.equal(r.state, 'active');
        assert.equal(env.host.ask.calls.length - q0, 1);
        assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), 'demo.json')).equals(b1));
        const lines = sliceAudit(a0);
        assert.ok(lines.some((l) => l.event === 'host_ask' && l.action === 'rollback'));
        assert.ok(lines.some((l) => l.event === 'rollback' && l.confirm_mode === null));
        assert.ok(lines.some((l) => l.event === 'rollback' && l.outcome), 'rollback 审计含 outcome');
      }

      // ⑥ retire 不存在 → not_found
      {
        const l0 = env.ledgerHash();
        const r = await env.call({ action: 'retire', name: 'nope', user_confirmed: true });
        assert.equal(r?.ok, false);
        assert.equal(r.error.code, 'not_found');
        assert.equal(env.ledgerHash(), l0);
      }
      // ⑦ rollback 版本不存在 → target_invalid（不是 not_found）
      {
        const l0 = env.ledgerHash();
        const r = await env.call({ action: 'rollback', name: 'demo', version: 99, user_confirmed: true });
        assert.equal(r?.ok, false);
        assert.equal(r.error.code, 'target_invalid');
        assert.equal(env.ledgerHash(), l0);
      }
      // ⑤ status/validate/draft/test ask 增量 0
      {
        const q0 = env.host.ask.calls.length;
        assert.equal((await env.call({ action: 'status' })).ok, true);
        assert.equal((await env.call({ action: 'validate', name: 'demo' })).ok, true);
        assert.equal((await env.call({ action: 'draft', name: 'ro_d', manifest: baseManifest({ name: 'ro_d' }) })).ok, true);
        assert.equal((await env.call({ action: 'test', name: 'demo' })).ok, true);
        assert.equal(env.host.ask.calls.length - q0, 0, '只读/草稿类 action 不触发 ask');
      }
      // ⑧ 缺 ask 能力 → host_approval_unavailable，ask 增量 0
      {
        const l0 = env.ledgerHash(), q0 = env.host.ask.calls.length;
        env.host.ask.setAvailable(false);
        const r1 = await env.call({ action: 'retire', name: 'demo', user_confirmed: true });
        const r2 = await env.call({ action: 'rollback', name: 'demo', version: 2, user_confirmed: true });
        assert.equal(r1?.error?.code, 'host_approval_unavailable');
        assert.equal(r2?.error?.code, 'host_approval_unavailable');
        assert.equal(env.host.ask.calls.length - q0, 0);
        assert.equal(env.ledgerHash(), l0);
        env.host.ask.setAvailable(true);
      }
      // ② retire 批准 → state retired、注销、清单与 _history 保留
      {
        const a0 = env.audit().length;
        const r = await env.call({ action: 'retire', name: 'demo', user_confirmed: true });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(r.state, 'retired');
        assert.equal(env.ledger().flows.demo.state, 'retired');
        assert.equal(env.host.tools.has('lens_flow_demo'), false);
        assert.ok(fs.existsSync(path.join(flowsDir(env.ws), 'demo.json')), 'flows/demo.json 永不 delete');
        assert.ok(fs.existsSync(path.join(flowsDir(env.ws), '_history', 'demo@v1.json')));
        assert.ok(fs.existsSync(path.join(flowsDir(env.ws), '_history', 'demo@v2.json')));
        const lines = sliceAudit(a0);
        assert.ok(lines.some((l) => l.event === 'host_ask' && l.action === 'retire') && lines.some((l) => l.event === 'retire'));
      }
      assert.ok(!JSON.stringify(env.audit()).includes('"user_confirmed":true'), '审计不含 ask args 全文');
    } finally {
      env.close();
    }
  });

  suite.test('[C11] test dry-run：只读探针、不调 act/wait', async () => {
    const planM = baseManifest({
      name: 'plan', params: TEXT_PARAM(), example: { text: '样板' },
      steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'type', text: '{{text}}' } }, { expect: { text: '保存完成' }, expect_ms: 800 }],
    });
    const findM = baseManifest({
      name: 'plan_find',
      steps: [{ do: { action: 'click', find: '{{kw}}' } }],
      params: { type: 'object', properties: { kw: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['kw'], additionalProperties: false },
      example: { kw: '锚点' },
    });
    const extM = externalManifest({ name: 'ext', params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '发送' } }] });

    let winMismatch = false;
    const env = await makeCEnv({
      bridgeHandler: (op, p) => {
        if (op === 'probe' && p.kind === 'windows') {
          const wins = winMismatch ? [{ hwnd: 77, title: '无标题 - 记事本', process: 'notepad.exe', foreground: true }] : [envWin()];
          return { ok: true, windows: wins, count: wins.length };
        }
        if (op === 'probe' && p.kind === 'find') return { ok: true, query: p.query, count: winMismatch ? 0 : 2, matches: winMismatch ? [] : [{}, {}] };
        return defaultStubResponse(op, p);
      },
    });
    function envWin() {
      return { hwnd: 199406, title: '选课系统 · 浏览器', process: 'msedge', class: 'Chrome_WidgetWin_1', foreground: true };
    }
    try {
      writeFlowFile(env.ws, 'plan.json', planM, '_drafts');
      writeFlowFile(env.ws, 'plan_find.json', findM, '_drafts');
      writeFlowFile(env.ws, 'ext.json', extM, '_drafts');
      env.manager.syncNow(null, env.ws);

      const shaMap = (snap) => Object.fromEntries(Object.entries(snap).map(([k, v]) => [k, v.sha256]));
      const ws0 = shaMap(snapshotTree(env.ws));
      const home0 = shaMap(snapshotTree(env.home));

      // ① 省略 args 用 example
      env.bridge.calls.length = 0;
      const r1 = await env.call({ action: 'test', name: 'plan' });
      assert.equal(r1.ok, true, JSON.stringify(r1));
      assert.equal(r1.dry_run, true);
      assert.ok(env.bridge.calls.length >= 2);
      assert.ok(env.bridge.calls.every((c) => c.op === 'probe'), 'op 集合 ⊆ {probe}');
      assert.equal(env.bridge.calls.filter((c) => ['act', 'wait', 'see'].includes(c.op)).length, 0);
      const wProbe = env.bridge.calls.find((c) => c.payload.kind === 'windows');
      assert.ok(wProbe && wProbe.payload.session);
      const fProbe = env.bridge.calls.find((c) => c.payload.kind === 'find');
      assert.equal(fProbe.payload.query, '保存');
      assert.equal(fProbe.payload.use_last_shot, false);
      assert.ok(fProbe.payload.session);
      assert.equal(r1.plan.risk, 'local_write');
      assert.ok(r1.plan.est_ms > 0 && r1.plan.steps.length === 3);
      assert.ok(Array.isArray(r1.probes.find_hits) && r1.probes.find_hits[0].count === 2);

      // ② args 实参 + 字面单遍替换（{{x}} 原样保留）
      const lit = '{{kw}}';
      const r2 = await env.call({ action: 'test', name: 'plan_find', args: { kw: lit } });
      assert.equal(r2.ok, true, JSON.stringify(r2));
      const litProbe = env.bridge.calls.filter((c) => c.op === 'probe' && c.payload.kind === 'find').pop();
      assert.equal(litProbe.payload.query, '{{kw}}', '代入后含 {{kw}} 原样保留不二次展开');

      // ③ 缺必填 args → bad_args 且零探针
      env.bridge.calls.length = 0;
      const r3 = await env.call({ action: 'test', name: 'plan', args: {} });
      assert.equal(r3.ok, false);
      assert.equal(r3.error.code, 'bad_args');
      assert.equal(env.bridge.calls.length, 0, '③ 零探针');

      // ④ 场景不匹配仍返回计划与命中数信息不报错
      winMismatch = true;
      env.bridge.calls.length = 0;
      const r4 = await env.call({ action: 'test', name: 'plan' });
      assert.equal(r4.ok, true, JSON.stringify(r4));
      assert.equal(r4.probes.windows_match, false);
      assert.equal(r4.probes.foreground_match, false);
      assert.ok(r4.plan.steps.length === 3 && Array.isArray(r4.probes.find_hits));
      assert.ok(r4.warnings.some((w) => w.includes('windows_match=false')));

      // ⑤ external test 同样只 dry-run
      env.bridge.calls.length = 0;
      const r5 = await env.call({ action: 'test', name: 'ext' });
      assert.equal(r5.ok, true);
      assert.equal(r5.plan.risk, 'external_effect');
      assert.ok(env.bridge.calls.every((c) => c.op === 'probe'));

      assert.deepEqual(shaMap(snapshotTree(env.ws)), ws0, '工作区文件哈希不变');
      assert.deepEqual(shaMap(snapshotTree(env.home)), home0, 'home 文件哈希不变');
      assert.equal(env.host.tools.has('lens_flow_plan'), false, 'test 不注册草稿工具');
    } finally {
      env.close();
    }
  });

  suite.test('[C12] rollback 语义（锁/模式/target_invalid/history_full/inflight）', async () => {
    const setupExt = async (state = 'active', extraCfg = {}) => {
      const env = await makeCEnv({ cfg: extraCfg });
      const now = Date.now();
      const m1 = externalManifest({ name: 'ext', version: 1, confirm_mode: 'first_n', confirm_first_n: 3, params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '发送甲' } }] });
      const m2 = externalManifest({ name: 'ext', version: 2, confirm_mode: 'auto', params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '发送乙' } }] });
      const m3 = externalManifest({ name: 'ext', version: 3, confirm_mode: 'auto', params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '发送丙' } }] });
      const b1 = Buffer.from(JSON.stringify(m1, null, 2), 'utf8');
      const b2 = Buffer.from(JSON.stringify(m2, null, 2), 'utf8');
      const b3 = Buffer.from(JSON.stringify(m3, null, 2), 'utf8');
      writeFlowFile(env.ws, 'ext.json', b3, '');
      const hdir = path.join(flowsDir(env.ws), '_history');
      fs.mkdirSync(hdir, { recursive: true });
      fs.writeFileSync(path.join(hdir, 'ext@v1.json'), b1);
      fs.writeFileSync(path.join(hdir, 'ext@v2.json'), b2);
      fs.writeFileSync(path.join(hdir, 'ext@v3.json'), b3);
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: m3, rawText: b3.toString('utf8'), confirmMode: 'auto', state, writeHistory: false,
        extraRow: { confirm_mode: 'auto', confirm_first_n: null, ...(state === 'locked' ? { locked_at: now, locked_reason: 'unknown' } : {}) } });
      const lPath = ledgerFilePath(env.home, env.wsKey);
      const lg = JSON.parse(fs.readFileSync(lPath, 'utf8'));
      lg.flows.ext.history = [
        { version: 1, sha256: sha256Hex(b1), archived_at: now - 3000, reason: 'install' },
        { version: 2, sha256: sha256Hex(b2), archived_at: now - 2000, reason: 'install' },
        { version: 3, sha256: sha256Hex(b3), archived_at: now - 1000, reason: 'install' },
      ];
      fs.writeFileSync(lPath, JSON.stringify(lg, null, 2), 'utf8');
      env.manager.syncNow(null, env.ws);
      return { env, b1, b2, b3, hdir, sha1: sha256Hex(b1), sha2: sha256Hex(b2), sha3: sha256Hex(b3) };
    };
    const histCount = (hdir) => fs.readdirSync(hdir).filter((f) => f.endsWith('.json')).length;

    // ① 非 locked rollback：first_n/auto 未显式重选降 every、history 追加 rollback、_history 文件数 +0
    {
      const { env, b1, b3, hdir } = await setupExt('active');
      try {
        fs.rmSync(path.join(hdir, 'ext@v3.json')); // 顺便验证当前批准版未归档先归档
        assert.ok(env.host.tools.has('lens_flow_ext'));
        const n0 = histCount(hdir);
        const a0 = env.audit().length, q0 = env.host.ask.calls.length;
        const r = await env.call({ action: 'rollback', name: 'ext', version: 1, user_confirmed: true });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(env.host.ask.calls.length - q0, 1);
        const row = env.ledger().flows.ext;
        assert.equal(row.version, 1);
        assert.equal(row.approved_sha256, sha256Hex(b1));
        assert.equal(row.confirm_mode, 'every');
        assert.ok(row.confirm_first_n === null || !('confirm_first_n' in row));
        assert.equal(row.confirmed_runs, 0);
        assert.equal(row.consecutive_fail, 0);
        assert.equal(row.consecutive_gate_block, 0);
        assert.equal(row.env_fails, 0);
        assert.equal(row.state, 'active');
        assert.equal(row.history.at(-1).reason, 'rollback');
        assert.equal(row.history.at(-1).version, 1);
        assert.equal(histCount(hdir), n0 + 1, '_history 文件数：目标 v1 复用 +0、未归档的当前 v3 补归档 +1');
        assert.ok(fs.existsSync(path.join(hdir, 'ext@v3.json')) && fs.existsSync(path.join(hdir, 'ext@v1.json')) && fs.existsSync(path.join(hdir, 'ext@v2.json')));
        assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), 'ext.json')).equals(b1));
        void b3;
        const lines = env.audit().slice(a0);
        assert.ok(lines.some((l) => l.event === 'host_ask' && l.action === 'rollback'));
        const rbLine = lines.find((l) => l.event === 'rollback');
        assert.ok(rbLine && rbLine.outcome === 'rolled_back' && rbLine.confirm_mode === 'every');
      } finally { env.close(); }
    }

    // ② locked 无 unlock → 仍 locked、不注册；③ unlock 拒绝不变；④ unlock 批准清锁并删遗留 inflight（⑨）
    {
      const { env } = await setupExt('locked');
      try {
        writeInflightAtomic(env.home, env.wsKey, { run_id: 'r_legacy_c12_ext', flow: 'ext', version: 3, started_at: Date.now() });
        const infPath = inflightFilePath(env.home, env.wsKey);

        const r2 = await env.call({ action: 'rollback', name: 'ext', version: 1, user_confirmed: true });
        assert.equal(r2.ok, true);
        assert.equal(r2.state, 'locked');
        assert.equal(r2.unlocked, false);
        assert.equal(env.ledger().flows.ext.state, 'locked');
        assert.equal(env.host.tools.has('lens_flow_ext'), false);
        assert.ok(fs.existsSync(infPath), '未 unlock 不清遗留 inflight');

        // ③ unlock:true + ask 拒绝
        env.host.ask.setMode('reject');
        const l0 = env.ledgerHash();
        const f0 = fs.readFileSync(path.join(flowsDir(env.ws), 'ext.json'));
        const r3 = await env.call({ action: 'rollback', name: 'ext', version: 1, user_confirmed: true, unlock: true });
        assert.ok(!r3 || r3.ok === undefined);
        assert.equal(env.ledgerHash(), l0);
        assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), 'ext.json')).equals(f0));
        assert.ok(fs.existsSync(infPath), 'ask 拒绝时遗留 inflight 仍在');
        env.host.ask.reset();

        // ④ unlock:true + ask 批准
        const a0 = env.audit().length;
        const r4 = await env.call({ action: 'rollback', name: 'ext', version: 1, user_confirmed: true, unlock: true });
        assert.equal(r4.ok, true);
        assert.equal(r4.state, 'active');
        assert.equal(r4.unlocked, true);
        assert.equal(env.ledger().flows.ext.state, 'active');
        assert.equal(env.host.tools.has('lens_flow_ext'), true);
        assert.ok(!fs.existsSync(infPath), '④/⑨ 遗留 inflight 已删除');
        const lines = env.audit().slice(a0);
        assert.ok(lines.some((l) => l.event === 'rollback' && l.outcome === 'rollback_unlocked' && l.confirm_mode === 'every'));
      } finally { env.close(); }
    }

    // ⑤ unlock:true 的 rollback 显式 ask 重选 first_n N=2；及 v2 auto 未显式选降 every
    {
      const { env } = await setupExt('locked');
      try {
        env.host.ask.choice = { confirm_mode: 'first_n', confirm_first_n: 2 };
        const r5 = await env.call({ action: 'rollback', name: 'ext', version: 2, user_confirmed: true, unlock: true });
        assert.equal(r5.ok, true);
        assert.equal(r5.confirm_mode, 'first_n');
        const row = env.ledger().flows.ext;
        assert.equal(row.confirm_mode, 'first_n');
        assert.equal(row.confirm_first_n, 2);
        assert.ok(env.audit().some((l) => l.event === 'rollback' && l.confirm_mode === 'first_n'));
        env.host.ask.choice = null;

        // 非 unlock 对非 locked 回滚忽略 unlock 字段于其它 action（status 忽略 unlock 不报错）
        const rSt = await env.call({ action: 'status', unlock: true });
        assert.equal(rSt.ok, true);
      } finally { env.close(); }
    }
    {
      const { env } = await setupExt('active');
      try {
        const rAuto = await env.call({ action: 'rollback', name: 'ext', version: 2, user_confirmed: true });
        assert.equal(rAuto.ok, true);
        assert.equal(rAuto.confirm_mode, 'every', 'v2 auto 未显式重选降 every');
      } finally { env.close(); }
    }

    // ⑥ 目标版本不存在 target_invalid；⑦ sha 不符 / 过不了校验器 target_invalid
    {
      const { env, hdir } = await setupExt('active');
      try {
        const l0 = env.ledgerHash(), f0 = fs.readFileSync(path.join(flowsDir(env.ws), 'ext.json'));
        const r6 = await env.call({ action: 'rollback', name: 'ext', version: 99, user_confirmed: true });
        assert.equal(r6?.error?.code, 'target_invalid');

        fs.appendFileSync(path.join(hdir, 'ext@v1.json'), ' ', 'utf8'); // 改 sha
        const r7a = await env.call({ action: 'rollback', name: 'ext', version: 1, user_confirmed: true });
        assert.equal(r7a?.error?.code, 'target_invalid', 'sha 不符 target_invalid');

        // 过不了当前校验器的归档（sha 写进账本 history 匹配，但清单 focus_window 非法）
        const badArchive = Buffer.from(JSON.stringify({ ...externalManifest({ name: 'ext', version: 4 }), steps: [{ do: { action: 'focus_window', title_contains: 'x' } }] }, null, 2));
        fs.writeFileSync(path.join(hdir, 'ext@v4.json'), badArchive);
        const lPath = ledgerFilePath(env.home, env.wsKey);
        const lg = JSON.parse(fs.readFileSync(lPath, 'utf8'));
        lg.flows.ext.history.push({ version: 4, sha256: sha256Hex(badArchive), archived_at: Date.now(), reason: 'install' });
        fs.writeFileSync(lPath, JSON.stringify(lg, null, 2), 'utf8');
        const l1 = env.ledgerHash();
        const r7b = await env.call({ action: 'rollback', name: 'ext', version: 4, user_confirmed: true });
        assert.equal(r7b?.error?.code, 'target_invalid', '过不了校验器 target_invalid');
        assert.equal(env.ledgerHash(), l1);
        assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), 'ext.json')).equals(f0));
        void l0;
      } finally { env.close(); }
    }

    // ⑧ _history 满 32 且需新建归档（非标准命名归档被 findTargetArchive 找到但 inspectArchive 需新建）→ history_full 零改动
    {
      const { env, hdir, b1 } = await setupExt('active');
      try {
        // 让 v1 归档用非标准命名 ext@v1_custom.json（内容仍为 v1 字节），findTargetArchive 能找但 inspectArchive 判需新建
        fs.rmSync(path.join(hdir, 'ext@v1.json'));
        fs.writeFileSync(path.join(hdir, 'ext@v1_custom.json'), b1);
        let k = 0;
        while (histCount(hdir) < 32) { k += 1; fs.writeFileSync(path.join(hdir, `zz_dummy_${k}.json`), '{}', 'utf8'); }
        assert.equal(histCount(hdir), 32);
        const l0 = env.ledgerHash(), f0 = fs.readFileSync(path.join(flowsDir(env.ws), 'ext.json'));
        const r8 = await env.call({ action: 'rollback', name: 'ext', version: 1, user_confirmed: true });
        assert.equal(r8?.ok, false, JSON.stringify(r8));
        assert.equal(r8.error.code, 'history_full');
        assert.equal(env.ledgerHash(), l0);
        assert.ok(fs.readFileSync(path.join(flowsDir(env.ws), 'ext.json')).equals(f0));
        assert.equal(histCount(hdir), 32);
      } finally { env.close(); }
    }

    // ⑩ 满 32 但目标 v1 与当前 v3 均已有标准归档可复用 → 成功且文件数不变
    {
      const { env, hdir } = await setupExt('active');
      try {
        let k = 0;
        while (histCount(hdir) < 32) { k += 1; fs.writeFileSync(path.join(hdir, `zz_pad_${k}.json`), '{}', 'utf8'); }
        assert.equal(histCount(hdir), 32);
        const r10 = await env.call({ action: 'rollback', name: 'ext', version: 1, user_confirmed: true, unlock: true });
        assert.equal(r10.ok, true, JSON.stringify(r10));
        assert.equal(r10.version, 1);
        assert.equal(histCount(hdir), 32, '可复用时不新建归档文件');
        assert.ok(fs.existsSync(path.join(hdir, 'ext@v1.json')) && fs.existsSync(path.join(hdir, 'ext@v2.json')) && fs.existsSync(path.join(hdir, 'ext@v3.json')));
      } finally { env.close(); }
    }
  });
}
