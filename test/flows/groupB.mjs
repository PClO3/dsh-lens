// 附录 B · B 加载/隔离（B01–B09，共 9 例）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createMockHost } from '../mock-host.mjs';
import { normalizeConfig } from '../../lib/config.js';
import { workspaceKeyFor, FLOW_NAME_RE } from '../../lib/flowSchema.js';
import { ledgerFilePath, DAY_MS } from '../../lib/flowLedger.js';
import { PROTECTED_TOOL_NAMES, isProtectedToolName, registeredNameFor } from '../../lib/toolkits.js';
import { installFlows, FLOW_TOOL_DESCRIPTION } from '../../lib/flows.js';
import {
  baseManifest,
  freshDir,
  writeFlowFile,
  makeStubBridge,
  makeSilentLogger,
  seedApprovedFlow,
  assertSchemaValid,
  readAuditLines,
  readLedgerValidated,
} from './harness.mjs';

const agentFor = (sessionId) => ({ session: { id: sessionId } });

function ledgerPathOf(home, ws) {
  return ledgerFilePath(home, workspaceKeyFor(ws));
}

function readRawLedger(home, ws) {
  const p = ledgerPathOf(home, ws);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

export function registerGroupB(suite) {
  suite.group('B');

  suite.test('[B01] 两工作区各自注册互不可见', async () => {
    const home = freshDir('b01-home');
    const dirA = freshDir('b01-wsA');
    const dirB = freshDir('b01-wsB');
    await seedApprovedFlow({ home, workspace: dirA, manifest: baseManifest({ name: 'a', description: '工作区 A 的演示流程；做 A 的事时用；不提交' }) });
    await seedApprovedFlow({ home, workspace: dirB, manifest: baseManifest({ name: 'b', description: '工作区 B 的演示流程；做 B 的事时用；不提交' }) });

    const hA = createMockHost({ workspaces: { s_a: dirA } });
    const hB = createMockHost({ workspaces: { s_b: dirB } });
    const bridgeA = makeStubBridge();
    const bridgeB = makeStubBridge();
    const logger = makeSilentLogger();
    try {
      installFlows(hA.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge: bridgeA, logger });
      installFlows(hB.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge: bridgeB, logger });
      // 分别触发 sync
      hA.emitSessionEvent({ id: 's_a' }, 'noop/ping', {});
      await hA.callTool('lens_flow', { action: 'status' }, 's_a');
      await hB.callTool('lens_flow', { action: 'status' }, 's_b');

      assert.equal(hA.tools.has('lens_flow'), true);
      assert.equal(hA.tools.has('lens_flow_a'), true);
      assert.equal(hA.tools.has('lens_flow_b'), false, 'hA 不应有 lens_flow_b');
      assert.equal(hB.tools.has('lens_flow'), true);
      assert.equal(hB.tools.has('lens_flow_b'), true);
      assert.equal(hB.tools.has('lens_flow_a'), false, 'hB 不应有 lens_flow_a');

      const stA = await hA.callTool('lens_flow', { action: 'status' }, 's_a');
      const stB = await hB.callTool('lens_flow', { action: 'status' }, 's_b');
      assert.deepEqual(stA.flows.active.map((f) => f.name), ['a']);
      assert.deepEqual(stB.flows.active.map((f) => f.name), ['b']);

      const rA = await hA.callTool('lens_flow_a', { text: 'A 的文本' }, 's_a');
      assert.equal(rA.ok, true, JSON.stringify(rA));
      assertSchemaValid(rA, 'flow_result');
      const rB = await hB.callTool('lens_flow_b', { text: 'B 的文本' }, 's_b');
      assert.equal(rB.ok, true, JSON.stringify(rB));

      const ledgerAPath = path.join(home, 'flows', `${workspaceKeyFor(dirA)}.json`);
      const ledgerBPath = path.join(home, 'flows', `${workspaceKeyFor(dirB)}.json`);
      assert.ok(fs.existsSync(ledgerAPath) && fs.existsSync(ledgerBPath));
      assert.notEqual(workspaceKeyFor(dirA), workspaceKeyFor(dirB));
      readLedgerValidated(home, workspaceKeyFor(dirA));
      readLedgerValidated(home, workspaceKeyFor(dirB));

      // hA 侧拿不到 lens_flow_b（工具表隔离，hA 调用零 bridge 请求）；
      // 跨会话直接拿 hB 工具定义也只作用于 hB 绑定工作区与 bridgeB，绝不触碰 hA 的 bridge 或账本
      const aBridgeBefore = bridgeA.calls.length;
      const bLedgerBeforeCross = fs.readFileSync(ledgerBPath, 'utf8');
      const aLedgerBeforeCross = fs.readFileSync(ledgerAPath, 'utf8');
      const crossDef = hB.tools.get('lens_flow_b');
      const crossRes = await crossDef.execute({ text: '越界' }, hA.execFor('s_a'));
      assert.equal(crossRes.ok, true);
      assertSchemaValid(crossRes, 'flow_result');
      assert.equal(bridgeA.calls.length, aBridgeBefore, 'hA bridge 零请求（hA 无此工具）');
      assert.equal(fs.readFileSync(ledgerAPath, 'utf8'), aLedgerBeforeCross, 'A 账本不受越界调用影响');
      assert.notEqual(fs.readFileSync(ledgerBPath, 'utf8'), bLedgerBeforeCross, '只作用于 B 自身账本');

      // A 侧失败统计不影响 B 的账本字节
      const bLedgerBefore = fs.readFileSync(ledgerBPath, 'utf8');
      await hA.callTool('lens_flow_a', { text: '触发失败' }, 's_a');
      assert.equal(fs.readFileSync(ledgerBPath, 'utf8'), bLedgerBefore);
    } finally {
      hA.dispose();
      hB.dispose();
    }
  });

  suite.test('[B02] _drafts/_history/下划线/点开头/非直接子级忽略', async () => {
    const home = freshDir('b02-home');
    const ws = freshDir('b02-ws');
    const validX = baseManifest({ name: 'x', description: '直接子级正式流程 x；用于 B02 对照；不提交' });
    await seedApprovedFlow({ home, workspace: ws, manifest: validX });
    const validDraft = baseManifest({ name: 'x', version: 2, description: '草稿目录里的同名文件不应被当成正式流程；测试用' });
    writeFlowFile(ws, 'x.json', validDraft, '_drafts');
    writeFlowFile(ws, 'x@v1.json', validX, '_history');
    writeFlowFile(ws, '_signals.json', '{"schema":1,"signals":[]}');
    writeFlowFile(ws, '_note.txt', '备注忽略');
    writeFlowFile(ws, '.hidden.json', JSON.stringify(validX));
    writeFlowFile(ws, 'y.json', baseManifest({ name: 'y' }), '_dir');
    writeFlowFile(ws, 'z.json', baseManifest({ name: 'z' }), 'sub');
    writeFlowFile(ws, 'badname.json', baseManifest({ name: 'other' }));
    writeFlowFile(ws, 'x.txt', '{}');

    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    try {
      const handle = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger: makeSilentLogger() });
      handle.manager.syncNow(null, ws);
      assert.deepEqual([...host.tools.keys()].sort(), ['lens_flow', 'lens_flow_x']);

      const st = await host.callTool('lens_flow', { action: 'status' }, 's_b02');
      assert.deepEqual(st.flows.active.map((f) => f.name), ['x']);
      assert.ok(!host.tools.has('lens_flow_other'));
      assert.ok(!host.tools.has('lens_flow_y'));
      assert.ok(!host.tools.has('lens_flow_z'));

      const badEntry = st.errors.find((e) => e.file === 'badname.json' || String(e.file ?? '').includes('badname'));
      assert.ok(badEntry, `status.errors 应含 badname.json：${JSON.stringify(st.errors)}`);
      assert.ok(badEntry.path, '错误带 path');
      assert.ok(!String(badEntry.path).startsWith('_drafts'));

      // 下划线/点/子目录/txt/_signals 不产生校验错误噪音（_drafts 校验错误单列 drafts_errors）
      const noise = st.errors.filter((e) => /_signals|_note\.txt|\.hidden|_drafts|_dir|sub[\\/]|x\.txt/.test(String(e.file ?? '') + String(e.path ?? '')));
      assert.deepEqual(noise, [], `不应产生忽略文件噪音：${JSON.stringify(noise)}`);
      assert.equal(fs.existsSync(path.join(ws, '.lens', 'flows', '_drafts', 'x.json')), true);
      assert.equal(bridge.calls.length, 0);
    } finally {
      host.dispose();
    }
  });

  suite.test('[B03] 无审批哈希不注册（A 无账本行 / B sha 空 / C sha 不符）', async () => {
    const logger = makeSilentLogger();

    // 情形 A：完全无账本条目
    {
      const home = freshDir('b03a-home');
      const ws = freshDir('b03a-ws');
      const f = writeFlowFile(ws, 'demo.json', baseManifest({ name: 'demo' }));
      const beforeBytes = fs.readFileSync(f, 'utf8');
      const host = createMockHost({ workspaceDir: ws });
      const bridge = makeStubBridge();
      try {
        installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger });
        assert.equal(host.tools.has('lens_flow_demo'), false);
        const st = await host.callTool('lens_flow', { action: 'status' }, 's_b03a');
        assert.equal(host.tools.has('lens_flow_demo'), false);
        const item = st.flows.needs_reapproval.find((x) => x.name === 'demo');
        assert.ok(item, 'status needs_reapproval 含 demo');
        assert.equal(item.reason, 'not_approved');
        assert.equal(fs.existsSync(ledgerPathOf(home, ws)), false, '情形 A 不新建账本审批文件');
        assert.equal(fs.readFileSync(f, 'utf8'), beforeBytes);
        assert.equal(bridge.calls.length, 0);
      } finally { host.dispose(); }
    }

    // 情形 B：有 demo 条目但 approved_sha256 为空（手工写入非规范行，测试后不改写）
    {
      const home = freshDir('b03b-home');
      const ws = freshDir('b03b-ws');
      writeFlowFile(ws, 'demo.json', baseManifest({ name: 'demo' }));
      const wsKey = workspaceKeyFor(ws);
      const ledgerFile = path.join(home, 'flows', `${wsKey}.json`);
      fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
      const row = {
        state: 'active', version: 1, approved_sha256: '', approved_at: Date.now(), installed_at: Date.now(),
        confirm_mode: null, confirm_first_n: null, confirmed_runs: 0, runs: 0, ok: 0, fail: 0,
        gate_block: 0, paused_abort: 0, unknown: 0, trials: 0, consecutive_fail: 0,
        consecutive_gate_block: 0, env_fails: 0, unknown_count: 0, last_error: null,
        last_success: null, history: [],
      };
      fs.writeFileSync(ledgerFile, JSON.stringify({ schema: 1, ws_key: wsKey, updated_at: Date.now(), flows: { demo: row } }), 'utf8');
      const ledgerBytesBefore = fs.readFileSync(ledgerFile, 'utf8');
      const host = createMockHost({ workspaceDir: ws });
      const bridge = makeStubBridge();
      try {
        installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger });
        assert.equal(host.tools.has('lens_flow_demo'), false);
        const st = await host.callTool('lens_flow', { action: 'status' }, 's_b03b');
        assert.equal(host.tools.has('lens_flow_demo'), false);
        const item = st.flows.needs_reapproval.find((x) => x.name === 'demo');
        assert.ok(item && item.reason === 'not_approved', JSON.stringify(st.flows.needs_reapproval));
        assert.equal(fs.readFileSync(ledgerFile, 'utf8'), ledgerBytesBefore, '坏 sha 账本不被自动改写/补审批');
        assert.equal(bridge.calls.length, 0);
      } finally { host.dispose(); }
    }

    // 情形 C：approved_sha256 与文件不符
    {
      const home = freshDir('b03c-home');
      const ws = freshDir('b03c-ws');
      const seed = await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'demo' }) });
      const modified = JSON.stringify(baseManifest({ name: 'demo', description: '被改动过但未重新审批的流程说明；仅测试' }), null, 2);
      fs.writeFileSync(seed.filePath, modified, 'utf8');
      const host = createMockHost({ workspaceDir: ws });
      const bridge = makeStubBridge();
      try {
        installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger });
        const st = await host.callTool('lens_flow', { action: 'status' }, 's_b03c');
        assert.equal(host.tools.has('lens_flow_demo'), false);
        const item = st.flows.needs_reapproval.find((x) => x.name === 'demo');
        assert.ok(item && item.reason === 'flow_hash_changed', JSON.stringify(st.flows.needs_reapproval));
        const lg = readLedgerValidated(home, seed.wsKey);
        assert.equal(lg.flows.demo.state, 'needs_reapproval');
        assert.equal(lg.flows.demo.approved_sha256, seed.sha256, 'approved_sha256 保留旧值');
        assert.equal(fs.readFileSync(seed.filePath, 'utf8'), modified);
        assert.equal(bridge.calls.length, 0);
      } finally { host.dispose(); }
    }
  });

  suite.test('[B04] 改清单字节 → 立即调用 flow_hash_changed + sync 注销 + 恢复路径自洽', async () => {
    const home = freshDir('b04-home');
    const ws = freshDir('b04-ws');
    const seed = await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'demo' }) });
    await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'other', description: '对照流程 other；不被改动影响；不提交' }) });
    const origBytes = fs.readFileSync(seed.filePath);

    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    try {
      installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger: makeSilentLogger() });
      await host.callTool('lens_flow', { action: 'status' }, 's_init');
      assert.equal(host.tools.has('lens_flow_demo'), true);
      assert.equal(host.tools.has('lens_flow_other'), true);

      // 改 1 字节（description 加一个汉字）
      const tampered = JSON.stringify(baseManifest({ name: 'demo', description: '把备注文字填写到当前窗口的备注栏里；当需要录入一段备注时用；不提交表单' }), null, 2);
      assert.notEqual(Buffer.byteLength(tampered), origBytes.length - Buffer.byteLength(origBytes.toString('utf8')) + origBytes.length); // 确认内容已改
      fs.writeFileSync(seed.filePath, tampered, 'utf8');

      // ① 赶在 sync 前直接调用
      const bridgeBefore = bridge.calls.length;
      const r1 = await host.tools.get('lens_flow_demo').execute({ text: '你好' }, host.execFor('s_b04'));
      assert.equal(r1.ok, false);
      assert.equal(r1.error.code, 'flow_hash_changed');
      assert.equal('steps' in r1, false);
      assert.equal('failed_step' in r1, false);
      assert.equal('post' in r1, false);
      assertSchemaValid(r1, 'flow_result');
      assert.equal(bridge.calls.length, bridgeBefore, '① 零 bridge 请求');
      assert.equal(readLedgerValidated(home, seed.wsKey).flows.demo.consecutive_fail, 0, '不记 fail');

      // ② status / sync 后注销，other 不受影响
      const st = await host.callTool('lens_flow', { action: 'status' }, 's_b04');
      assert.equal(host.tools.has('lens_flow_demo'), false);
      assert.equal(host.tools.has('lens_flow_other'), true);
      const lg = readLedgerValidated(home, seed.wsKey);
      assert.equal(lg.flows.demo.state, 'needs_reapproval');
      assert.equal(lg.flows.demo.approved_sha256, seed.sha256);
      assert.equal(lg.flows.other.state, 'active');
      const item = st.flows.needs_reapproval.find((x) => x.name === 'demo');
      assert.ok(item && item.reason === 'flow_hash_changed');

      // 多次 sync 也不会自动接受新字节
      await host.callTool('lens_flow', { action: 'status' }, 's_b04');
      assert.equal(host.tools.has('lens_flow_demo'), false);

      // 自洽路径：改回原字节 + install 就地重审（哈希复符后文件未变，version 不变）
      fs.writeFileSync(seed.filePath, origBytes);
      const rInst = await host.callTool('lens_flow', { action: 'install', name: 'demo', user_confirmed: true }, 's_b04');
      assert.equal(rInst.ok, true, JSON.stringify(rInst));
      assert.equal(rInst.version, 1);
      assert.equal(host.tools.has('lens_flow_demo'), true);
      assert.equal(readLedgerValidated(home, seed.wsKey).flows.demo.state, 'active');
    } finally {
      host.dispose();
    }
  });

  suite.test('[B05] 注册名冲突不注册（lens_ws_ 不算冲突）', async () => {
    const home = freshDir('b05-home');
    const ws = freshDir('b05-ws');
    await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'demo' }) });
    await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'ok1', description: '正常注册的流程 ok1；验证共存用；不提交' }) });

    const toolsDir = path.join(ws, '.lens', 'tools');
    fs.mkdirSync(toolsDir, { recursive: true });
    fs.writeFileSync(path.join(toolsDir, 'demo.json'), JSON.stringify({ name: 'demo', command: 'echo demo' }), 'utf8');

    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    let dummyCalls = 0;
    const dummyDef = {
      name: 'lens_flow_demo',
      description: '预注册 dummy 工具，不可被覆盖',
      parameters: { type: 'object', properties: {}, additionalProperties: true },
      output: { schema: {}, render: () => [] },
      execute: async () => { dummyCalls += 1; return { ok: true, dummy: true }; },
    };
    host.ctx.tools.register(dummyDef);
    host.ctx.tools.register({
      name: registeredNameFor('demo'),
      description: '工作区 toolkit 工具 lens_ws_demo',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: {}, render: () => [] },
      execute: async () => ({ ok: true }),
    });
    try {
      assert.equal(registeredNameFor('demo'), 'lens_ws_demo');
      installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge, logger: makeSilentLogger() });
      await host.callTool('lens_flow', { action: 'status' }, 's_b05'); // 触发首次 sync

      assert.equal(host.tools.get('lens_flow_demo'), dummyDef, 'dummy 定义未被替换');
      const rDummy = await host.tools.get('lens_flow_demo').execute({}, host.execFor('s_b05'));
      assert.deepEqual(rDummy, { ok: true, dummy: true });
      assert.equal(dummyCalls, 1, 'dummy execute 调用计数=1');

      assert.equal(host.tools.has('lens_flow_ok1'), true);
      assert.equal(host.tools.has('lens_ws_demo'), true);
      const rOk = await host.callTool('lens_flow_ok1', { text: '测试' }, 's_b05');
      assert.equal(rOk.ok, true);

      const st = await host.callTool('lens_flow', { action: 'status' }, 's_b05');
      assert.ok(!st.flows.active.some((f) => f.name === 'demo'), 'status active 不显示冲突 demo');
      assert.ok(st.conflicts.some((c) => c.name === 'demo'), 'status.conflicts 含 demo 冲突原因');
      assert.ok(st.errors.some((e) => e.name === 'demo' || String(e.file).includes('demo.json')));

      const lg = readLedgerValidated(home, workspaceKeyFor(ws));
      assert.equal(lg.flows.demo.runs, 0);
      assert.equal(lg.flows.demo.consecutive_fail, 0);
      assert.equal(lg.flows.demo.state, 'active');
    } finally {
      host.dispose();
    }
  });

  suite.test('[B06] 保留名不可占与非法 name 不注册', async () => {
    assert.equal(PROTECTED_TOOL_NAMES.includes('lens_flow'), true);
    assert.equal(isProtectedToolName('lens_flow'), true);
    assert.equal(isProtectedToolName('lens_flow_demo'), false);
    assert.equal(registeredNameFor('flow'), 'lens_ws_flow');

    const home = freshDir('b06-home');
    const ws = freshDir('b06-ws');
    const long25 = 'a'.repeat(25);
    assert.equal(FLOW_NAME_RE.test(long25), false);
    const illegalNames = [
      ['Flow.json', 'Flow'],
      ['9x.json', '9x'],
      [`${long25}.json`, long25],
      ['a-b.json', 'a-b'],
    ];
    for (const [fn, nm] of illegalNames) {
      writeFlowFile(ws, fn, baseManifest({ name: nm }));
    }
    writeFlowFile(ws, '_a.json', baseManifest({ name: '_a' }));
    await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'lens_flow', description: '名为 lens_flow 的合法流程清单；测试命名空间隔离用' }) });
    fs.mkdirSync(path.join(ws, '.lens', 'tools'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.lens', 'tools', 'flow.json'), JSON.stringify({ name: 'flow' }), 'utf8');

    const host = createMockHost({ workspaceDir: ws });
    try {
      const handle = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge: makeStubBridge(), logger: makeSilentLogger() });
      const mgmtDef = host.tools.get('lens_flow');
      assert.ok(mgmtDef);
      handle.manager.syncNow(null, ws);

      // 管理工具原样未被覆盖/替代
      assert.equal(host.tools.get('lens_flow'), mgmtDef);
      assert.equal(host.tools.get('lens_flow').description, FLOW_TOOL_DESCRIPTION);
      assert.equal(host.tools.has('lens_flow_lens_flow'), true, 'name=lens_flow 注册为 lens_flow_lens_flow');
      assert.equal(host.tools.has('lens_flow_Flow'), false);
      assert.equal(host.tools.has('lens_flow_9x'), false);
      assert.equal(host.tools.has(`lens_flow_${long25}`), false);
      assert.equal(host.tools.has('lens_flow_a-b'), false);
      assert.equal(host.tools.has('lens_flow__a'), false);

      const st = await host.callTool('lens_flow', { action: 'status' }, 's_b06');
      assert.equal(host.tools.get('lens_flow'), mgmtDef);
      for (const [fn] of illegalNames) {
        const errItem = st.errors.find((e) => e.file === fn);
        assert.ok(errItem, `非法 name 文件 ${fn} 在 status.errors 报错`);
        assert.equal(errItem.path, 'name', `${fn} 错误 path 为 name`);
      }
      // _a.json 按 B02 下划线规则忽略且不注册（也不作为 active）
      assert.ok(!st.flows.active.some((f) => String(f.name).startsWith('_')));
    } finally {
      host.dispose();
    }
  });

  suite.test('[B07] 第 9 个 install → active_limit（非外发 install 同样经宿主 ask）', async () => {
    const home = freshDir('b07-home');
    const ws = freshDir('b07-ws');
    const now = Date.now();
    const names = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8'];
    // f1 最久未用（last_used_at 最小）
    for (let i = 0; i < names.length; i += 1) {
      const nm = names[i];
      const extraRow = {
        last_used_at: now - (names.length - i) * DAY_MS,
        last_ok_at: now - 5 * DAY_MS,
        installed_at: now - 5 * DAY_MS,
      };
      if (nm === 'f3') extraRow.env_fails = 5; // unstable active 仍计入 active 额度
      await seedApprovedFlow({
        home, workspace: ws, manifest: baseManifest({ name: nm, description: `流程 ${nm} 用途说明；用于额度测试；不提交表单` }),
        now: now - 20 * DAY_MS, extraRow,
      });
    }
    await seedApprovedFlow({
      home, workspace: ws, state: 'stale',
      manifest: baseManifest({ name: 'old_stale', description: '已 stale 的流程说明；不计入活跃额度；测试' }),
      now: now - 65 * DAY_MS, extraRow: { last_used_at: now - 65 * DAY_MS },
    });
    await seedApprovedFlow({
      home, workspace: ws, state: 'hidden',
      manifest: baseManifest({ name: 'old_hid', description: '已 hidden 的流程说明；不计入活跃额度；测试' }),
      now: now - 20 * DAY_MS, extraRow: { last_used_at: now - 20 * DAY_MS },
    });

    const ninthManifest = baseManifest({ name: 'ninth', description: '第九个新流程说明；等待 retire 后装入；不提交' });
    const draftPath = writeFlowFile(ws, 'ninth.json', ninthManifest, '_drafts');
    const draftBytes = fs.readFileSync(draftPath, 'utf8');

    const host = createMockHost({ workspaceDir: ws });
    try {
      installFlows(host.ctx, {
        config: normalizeConfig({ home, flowsEnabled: true }),
        home, bridge: makeStubBridge(), logger: makeSilentLogger(),
      });
      const st0 = await host.callTool('lens_flow', { action: 'status' }, 's_b07');
      assert.equal(st0.quota.active, 8, `活跃计数应为 8（含 unstable active，不含 stale/hidden）：${JSON.stringify(st0.quota)}`);
      assert.equal(st0.quota.max, 8);
      assert.ok(st0.quota.text.includes('8/8') && st0.quota.text.includes('/1200'), st0.quota.text);
      for (const nm of names) assert.equal(host.tools.has(`lens_flow_${nm}`), true, `应注册 ${nm}`);
      assert.equal(host.tools.has('lens_flow_old_stale'), false);
      assert.equal(host.tools.has('lens_flow_old_hid'), false);
      const f3Item = st0.flows.active.find((f) => f.name === 'f3');
      assert.equal(f3Item.unstable, true, 'f3 带 unstable 标签但仍是 active');

      const ledgerFile = ledgerPathOf(home, ws);
      const ledgerBefore = fs.readFileSync(ledgerFile, 'utf8');
      const wsKey = workspaceKeyFor(ws);
      const auditBefore = readAuditLines(home, wsKey).length;
      const askBefore = host.ask.calls.length;

      // ① 第一次 install ninth：先 1 次 ask → active_limit
      const r1 = await host.callTool('lens_flow', { action: 'install', name: 'ninth', user_confirmed: true }, 's_b07');
      assert.equal(r1.ok, false);
      assert.equal(r1.error.code, 'active_limit');
      assert.ok(r1.error.message.includes('f1'), `message 含最久未用者 f1：${r1.error.message}`);
      assert.equal(r1.error.suggest_retire, 'f1');
      assert.equal(host.ask.calls.length - askBefore, 1, '首次 install 恰 1 次 ask');
      assert.equal(host.tools.has('lens_flow_ninth'), false);
      for (const nm of names) assert.equal(host.tools.has(`lens_flow_${nm}`), true);
      assert.equal(fs.readFileSync(draftPath, 'utf8'), draftBytes, '草稿保留且未改');
      assert.equal(fs.readFileSync(ledgerFile, 'utf8'), ledgerBefore, 'active_limit 拒绝零账本写入');
      const auditAfter1 = readAuditLines(home, wsKey);
      assert.equal(auditAfter1.length - auditBefore, 1, '除 host_ask 外无其它审计行');
      assert.equal(auditAfter1[auditAfter1.length - 1].event, 'host_ask');
      assert.equal(auditAfter1[auditAfter1.length - 1].action, 'install');

      // ② retire 最久未用者 f1（同样经 ask 批准）
      const askBeforeRetire = host.ask.calls.length;
      const rRet = await host.callTool('lens_flow', { action: 'retire', name: 'f1', user_confirmed: true }, 's_b07');
      assert.equal(rRet.ok, true);
      assert.equal(rRet.state, 'retired');
      assert.equal(host.ask.calls.length - askBeforeRetire, 1, 'retire 恰 1 次 ask');
      assert.equal(host.tools.has('lens_flow_f1'), false);
      assert.equal(fs.existsSync(path.join(ws, '.lens', 'flows', 'f1.json')), true, 'retire 不删清单文件');

      // ③ 再 install ninth 成功
      const askBefore2 = host.ask.calls.length;
      const r2 = await host.callTool('lens_flow', { action: 'install', name: 'ninth', user_confirmed: true }, 's_b07');
      assert.equal(r2.ok, true, JSON.stringify(r2));
      assert.equal(r2.registered_as, 'lens_flow_ninth');
      assert.equal(host.ask.calls.length - askBefore2, 1, '第二次 install 再 +1 次 ask');
      assert.equal(host.tools.has('lens_flow_ninth'), true);
      assert.equal(fs.existsSync(draftPath), false, '草稿已移入 flows/');
      const stEnd = await host.callTool('lens_flow', { action: 'status' }, 's_b07');
      assert.equal(stEnd.quota.active, 8);
    } finally {
      host.dispose();
    }
  });

  suite.test('[B08] 坏清单不拖垮其它 + 32 硬顶 quota_exceeded', async () => {
    const home = freshDir('b08-home');
    const ws = freshDir('b08-ws');
    await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'good', description: '好流程 good；必须始终可执行；不提交' }) });
    writeFlowFile(ws, 'bad1.json', '{"name":"bad1","steps":[');
    writeFlowFile(ws, 'bad2.json', baseManifest({
      name: 'bad2',
      description: '含 focus_window 的坏流程说明；校验应报 E_DO；仅测试',
      steps: [{ do: { action: 'focus_window', find: '记事本' } }],
    }));
    writeFlowFile(ws, 'bad3.json', baseManifest({ name: 'mismatch_name', description: '文件名与清单名不一致的坏流程；测试用' }));
    for (let i = 1; i <= 28; i += 1) {
      const nm = `f${String(i).padStart(2, '0')}`;
      writeFlowFile(ws, `${nm}.json`, baseManifest({ name: nm, description: `占位流程 ${nm}（未审批不注册但占文件数）；测试用` }));
    }
    const overflowSeed = await seedApprovedFlow({
      home, workspace: ws, manifest: baseManifest({ name: 'zz_overflow', description: '第 33 个排序靠后的流程；应报 quota_exceeded；测试' }),
    });

    const host = createMockHost({ workspaceDir: ws });
    const logger = makeSilentLogger();
    try {
      const handle = installFlows(host.ctx, {
        config: normalizeConfig({ home, flowsEnabled: true }), home, bridge: makeStubBridge(), logger,
      });
      handle.manager.syncNow(null, ws);
      assert.equal(host.tools.has('lens_flow_good'), true);
      assert.equal(host.tools.has('lens_flow_bad1'), false);
      assert.equal(host.tools.has('lens_flow_bad2'), false);
      assert.equal(host.tools.has('lens_flow_bad3'), false);
      assert.equal(host.tools.has('lens_flow_zz_overflow'), false, '第 33 个不注册');

      const st = await host.callTool('lens_flow', { action: 'status' }, 's_b08');
      assert.ok(st.errors.some((e) => e.file === 'bad1.json'), 'bad1 解析错误入 errors');
      assert.ok(st.errors.some((e) => e.file === 'bad2.json' && (JSON.stringify(e).includes('E_DO'))), 'bad2 E_DO 入 errors');
      assert.ok(st.errors.some((e) => e.file === 'bad3.json' && e.path === 'name'), 'bad3 文件名错误入 errors 带 path');
      const qErr = st.errors.find((e) => e.code === 'quota_exceeded' || e.path === 'quota_exceeded' || /quota_exceeded/.test(String(e.message)));
      assert.ok(qErr, `status.errors 含 quota_exceeded：${JSON.stringify(st.errors.filter((e) => e.path === 'quota_exceeded'))}`);
      assert.equal(qErr.name, 'zz_overflow');
      assert.ok(st.errors.every((e) => e.path !== undefined));

      // good 可执行且账本正常
      const rGood = await host.callTool('lens_flow_good', { text: '顺畅执行' }, 's_b08');
      assert.equal(rGood.ok, true, JSON.stringify(rGood));
      assertSchemaValid(rGood, 'flow_result');
      const lg = readLedgerValidated(home, overflowSeed.wsKey);
      assert.equal(lg.flows.good.ok, 1);
      assert.equal(lg.flows.zz_overflow.runs, 0);

      // 删掉一个多余文件后 zz_overflow 进入前 32 恢复注册
      fs.rmSync(path.join(ws, '.lens', 'flows', 'f01.json'), { force: true });
      handle.manager.syncNow(null, ws);
      assert.equal(host.tools.has('lens_flow_zz_overflow'), true, '删除后 zz_overflow 进入前 32 恢复注册');
      assert.equal(host.tools.has('lens_flow_good'), true);
      const st2 = await host.callTool('lens_flow', { action: 'status' }, 's_b08');
      assert.equal(st2.errors.some((e) => e.path === 'quota_exceeded'), false);
      assert.equal(logger.items.filter((l) => l.level === 'error').length, 0, 'sync 全程无 error 级日志崩溃');
    } finally {
      host.dispose();
    }
  });

  suite.test('[B09] dispose 清工具、监听与监视（幂等，不动工作区与账本）', async () => {
    const home = freshDir('b09-home');
    const ws = freshDir('b09-ws');
    const seed = await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'demo', description: 'dispose 测试流程说明；用于验证卸载清理；不提交' }) });
    const host = createMockHost({ workspaceDir: ws });
    const handle = installFlows(host.ctx, {
      config: normalizeConfig({ home, flowsEnabled: true }), home, bridge: makeStubBridge(), logger: makeSilentLogger(),
    });
    try {
      handle.manager.syncNow(null, ws);
      assert.equal(host.tools.has('lens_flow'), true);
      assert.equal(host.tools.has('lens_flow_demo'), true);
      assert.ok(handle.manager.liveStates.size > 0);
      const stateObj = [...handle.manager.liveStates][0];
      assert.ok(stateObj.watchers.size > 0, '已建立 watchFile 监视');
      assert.ok(host.listenerCount > 0, '已注册事件监听');
      const ledgerBytesBefore = readRawLedger(home, ws);
      const flowBytesBefore = fs.readFileSync(seed.filePath, 'utf8');

      host.dispose();
      assert.equal(host.tools.size, 0, 'dispose 后 host.tools.size===0');
      assert.equal(host.effects.length, 0, 'dispose 后 host.effects.length===0');
      assert.equal(host.listenerCount, 0, 'dispose 后事件监听全部清除');
      assert.equal(handle.manager.liveStates.size, 0, 'state 集合清空');

      // dispose 后改 flows 与 _drafts 等 1.5s 不再注册、无异常日志
      const errBefore = host.logsOf('error').length;
      writeFlowFile(ws, 'demo.json', baseManifest({ name: 'demo', version: 2, description: '卸载后修改的流程内容不应触发任何重新注册；测试' }));
      writeFlowFile(ws, 'fresh_draft.json', baseManifest({ name: 'fresh_draft' }), '_drafts');
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(host.tools.size, 0, '1.5s 后工具表仍为空');
      assert.equal(host.logsOf('error').length, errBefore, '无新增 error 日志');

      // 工作区与账本文件不被 dispose 破坏
      assert.equal(fs.readFileSync(ledgerPathOf(home, ws), 'utf8'), ledgerBytesBefore);
      assert.ok(fs.existsSync(seed.filePath));
      assert.ok(flowBytesBefore.length > 0);
      assert.equal(fs.existsSync(path.join(ws, '.lens', 'flows', '_drafts', 'fresh_draft.json')), true);

      // 幂等再 dispose
      handle.dispose();
      handle.manager.dispose();
      host.dispose();
      assert.equal(host.tools.size, 0);
    } finally {
      host.dispose();
      host.cleanup();
    }
    assert.equal(fs.existsSync(host.root), false, 'host.cleanup() 可删临时目录');
  });
}
