// 附录 B · H 安全（H01–H07，共 7 例）+ 0.4.0 宿主桩回归 1 例（不计入 84 例编号）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { installFlows } from '../../lib/flows.js';
import { installToolkit, PROTECTED_TOOL_NAMES, isProtectedToolName, registeredNameFor, validateManifest } from '../../lib/toolkits.js';
import { registerTools } from '../../lib/tools.js';
import { normalizeConfig, DEFAULTS } from '../../lib/config.js';
import { validateFlow, workspaceKeyFor, sha256Hex } from '../../lib/flowSchema.js';
import { ledgerFilePath } from '../../lib/flowLedger.js';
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
  snapshotTree,
  diffSnapshots,
  edgeWindow,
  REPO_ROOT,
  SCHEMA_DIR,
} from './harness.mjs';

const EMPTY_PARAMS = { type: 'object', properties: {}, required: [], additionalProperties: false };

async function makeHEnv({
  cfg = {}, manifests = [], bridgeHandler = null, seedOpts = {}, ask = undefined, nowFn = null,
} = {}) {
  const home = freshDir('h-home');
  const ws = freshDir('h-ws');
  const host = createMockHost({ workspaceDir: ws, ...(ask !== undefined ? { ask } : {}) });
  const bridge = makeStubBridge(bridgeHandler ?? ((op, p) => {
    if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
    return defaultStubResponse(op, p);
  }));
  const config = normalizeConfig({ home, flowsEnabled: true, takeover: true, flowExternalRequireHostApproval: true, ...cfg });
  const logger = makeSilentLogger();
  const handle = installFlows(host.ctx, {
    config, home, bridge, logger, ...(nowFn ? { now: nowFn } : {}),
  });
  if (nowFn) handle.manager.now = nowFn;
  for (const item of manifests) {
    const m = item.manifest ?? item;
    await seedApprovedFlow({
      home, workspace: ws, manifest: m,
      ...(item.seed ? item.seed : {
        confirmMode: m.risk === 'external_effect' ? (m.confirm_mode ?? 'every') : null,
        confirmFirstN: m.confirm_first_n ?? null,
      }),
      ...(item.extraRow ? { extraRow: item.extraRow } : {}),
      ...(seedOpts[item.m?.name ?? m.name] ?? {}),
    });
  }
  handle.manager.syncNow(null, ws);
  const wsKey = workspaceKeyFor(ws);
  return {
    home, ws, wsKey, host, bridge, config, logger, handle, manager: handle.manager,
    call(args, sid = 's_h', extra = {}) { return host.callTool('lens_flow', args, sid, extra); },
    run(name, args = {}, sid = 's_h', extra = {}) { return host.callTool(`lens_flow_${name}`, args, sid, extra); },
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

export function registerGroupH(suite) {
  suite.group('H');

  suite.test('[H01] flow 不走 ctx.shell / sandboxPolicy / 子进程', async () => {
    const home = freshDir('h01-home');
    const ws = freshDir('h01-ws');
    let shellCalls = 0;
    const mkSpyProxy = (label) => {
      const fn = (..._a) => { shellCalls += 1; throw new Error(`${label} 被调用（禁止）`); };
      return new Proxy(fn, {
        get(t, prop) {
          shellCalls += 1;
          if (prop === 'then') return undefined;
          return fn;
        },
        apply() { shellCalls += 1; throw new Error(`${label} 被 apply`); },
      });
    };
    const host = createMockHost({ workspaceDir: ws });
    const shellProxy = mkSpyProxy('shell');
    const sandboxProxy = mkSpyProxy('sandboxPolicy');
    host.ctx.services?.set?.('shell', shellProxy);
    // mock host services 不在 ctx 上暴露时经 options.services 注入：用 ctx.get 包装 + defineProperty 双保险
    const origGet = host.ctx.get.bind(host.ctx);
    host.ctx.get = (name) => {
      if (name === 'shell') { shellCalls += 1; return shellProxy; }
      if (name === 'sandboxPolicy') { shellCalls += 1; return sandboxProxy; }
      return origGet(name);
    };
    Object.defineProperty(host.ctx, 'shell', { configurable: true, get() { shellCalls += 1; return shellProxy; } });
    Object.defineProperty(host.ctx, 'sandboxPolicy', { configurable: true, get() { shellCalls += 1; return sandboxProxy; } });

    const bridge = makeStubBridge((op, p) => {
      if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
      return defaultStubResponse(op, p);
    });
    const config = normalizeConfig({ home, flowsEnabled: true, takeover: true, flowExternalRequireHostApproval: true });
    const handle = installFlows(host.ctx, { config, home, bridge, logger: makeSilentLogger() });
    try {
      const locM = baseManifest({ name: 'h1_loc' });
      const extM = externalManifest({ name: 'h1_ext', confirm_mode: 'every', params: { type: 'object', properties: {}, required: [], additionalProperties: false }, example: {}, steps: [{ do: { action: 'click', find: '发送H1' } }] });
      writeFlowFile(ws, 'h1_loc.json', locM, '_drafts');
      writeFlowFile(ws, 'h1_ext.json', extM, '_drafts');

      assert.equal((await host.callTool('lens_flow', { action: 'status' })).ok, true);
      assert.equal((await host.callTool('lens_flow', { action: 'example' })).ok, true);
      assert.equal((await host.callTool('lens_flow', { action: 'validate', name: 'h1_loc' })).ok, true); // 先 draft 后 validate 见下
      // 顺序完整跑一轮
      assert.equal((await host.callTool('lens_flow', { action: 'draft', name: 'h1_ok', manifest: baseManifest({ name: 'h1_ok' }) })).ok, true);
      assert.equal((await host.callTool('lens_flow', { action: 'validate', manifest: baseManifest({ name: 'h1_ok' }) })).ok, true);
      assert.equal((await host.callTool('lens_flow', { action: 'test', name: 'h1_ok' })).ok, true);
      assert.equal((await host.callTool('lens_flow', { action: 'install', name: 'h1_ok', user_confirmed: true })).ok, true);
      assert.equal((await host.callTool('lens_flow', { action: 'install', name: 'h1_ext', user_confirmed: true })).ok, true);
      assert.equal((await host.callTool('lens_flow_h1_ok', { text: '测试输入A' })).ok, true);
      assert.equal((await host.callTool('lens_flow_h1_ext', {})).ok, true);
      assert.equal((await host.callTool('lens_flow', { action: 'retire', name: 'h1_ext', user_confirmed: true })).ok, true);
      assert.equal((await host.callTool('lens_flow', { action: 'rollback', name: 'h1_ext', version: 1, user_confirmed: true })).ok, true);

      // 含 command/exec/shell/script 字段清单全部拒绝且带 path
      for (const k of ['command', 'exec', 'shell', 'script']) {
        const mTop = { ...baseManifest({ name: 'bad_top' }), [k]: 'calc.exe' };
        const rTop = await host.callTool('lens_flow', { action: 'validate', manifest: mTop });
        assert.equal(rTop.ok, false, `顶层 ${k} 应拒`);
        assert.ok(rTop.errors.some((e) => e.path === k), `顶层 ${k} 错误带 path`);
        const mDo = baseManifest({ name: 'bad_do' });
        mDo.steps = [{ do: { action: 'click', find: '保存', [k]: 'calc.exe' } }];
        const rDo = await host.callTool('lens_flow', { action: 'validate', manifest: mDo });
        assert.equal(rDo.ok, false, `do 内 ${k} 应拒`);
        assert.ok(rDo.errors.some((e) => e.path === `steps[0].do.${k}`), `do 内 ${k} 错误带 path`);
      }

      assert.equal(shellCalls, 0, `shell/sandboxPolicy 调用计数必须为 0，实际 ${shellCalls}`);
      assert.ok(bridge.calls.length > 0);
      assert.ok(bridge.calls.every((c) => ['probe', 'see', 'act', 'wait'].includes(c.op)), 'bridge op 仅 probe/see/act/wait');
      const lg = readLedgerValidated(home, workspaceKeyFor(ws));
      assert.ok(!('exec' in lg) && Object.values(lg.flows).every((r) => !('exec' in r)), '账本无 exec 字段');
      for (const r of [lg.flows.h1_ok]) assert.ok(r && !('shell' in r));

      // 静态 grep 新 lib/flow*.js（全文含注释，比「注释除外」更严）
      const libDir = path.join(REPO_ROOT, 'lib');
      const flowFiles = fs.readdirSync(libDir).filter((f) => /^flow.*\.js$/.test(f) || f === 'flows.js');
      assert.ok(flowFiles.includes('flows.js') && flowFiles.includes('flowExec.js') && flowFiles.includes('flowSchema.js') && flowFiles.includes('flowLedger.js'));
      for (const fn of flowFiles) {
        const txt = fs.readFileSync(path.join(libDir, fn), 'utf8');
        assert.ok(!/child_process/.test(txt), `${fn} 不含 child_process`);
        assert.ok(!/ctx\.shell/.test(txt), `${fn} 不含 ctx.shell`);
        assert.ok(!/shell:/.test(txt), `${fn} 不含 shell:`);
      }
    } finally {
      handle.manager.dispose();
      host.dispose();
      host.cleanup();
    }
  });

  suite.test('[H02] lens_flow 在保护名；Toolkit 不可覆盖', async () => {
    assert.ok(PROTECTED_TOOL_NAMES.includes('lens_flow'));
    assert.equal(isProtectedToolName('lens_flow'), true);
    for (const p of PROTECTED_TOOL_NAMES) assert.equal(isProtectedToolName(p), true);
    assert.equal(typeof registeredNameFor, 'function');
    assert.equal(typeof validateManifest, 'function');
    assert.ok(isProtectedToolName(registeredNameFor('lens_flow')) || registeredNameFor('lens_flow')?.startsWith('lens_ws_'));

    const home = freshDir('h02-home');
    const ws = freshDir('h02-ws');
    const mX = baseManifest({ name: 'x' });
    await seedApprovedFlow({ home, workspace: ws, manifest: mX });

    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge();
    const config = normalizeConfig({ home, flowsEnabled: true, toolkitInject: true });
    const logger = makeSilentLogger();
    const disposeCore = registerTools(host.ctx, { bridge, config, home, engineSpec: null, logger, hotkeys: null });
    const tk = installToolkit(host.ctx, { config, logger });
    const handle = installFlows(host.ctx, { config, home, bridge, logger });
    try {
      handle.manager.syncNow(null, ws);
      assert.ok(host.tools.has('lens_flow') && host.tools.has('lens_flow_x'));
      const mgmtBefore = host.tools.get('lens_flow');
      const fxBefore = host.tools.get('lens_flow_x');
      const mgmtExec = mgmtBefore.execute;

      // toolkit 的 registeredNames 与 FlowManager 的 registeredNames 查重接口
      assert.ok(tk.registeredNames().includes('lens_flow'), 'toolkit registeredNames() 含 lens_flow');
      assert.ok(handle.manager.registeredNames().includes('lens_flow') && handle.manager.registeredNames().includes('lens_flow_x'), 'FlowManager.registeredNames() 含 lens_flow 与 flow 名');

      // 工作区 .lens/tools/ 放占用/覆盖意图的清单并 reload
      const toolsDir = path.join(ws, '.lens', 'tools');
      fs.mkdirSync(toolsDir, { recursive: true });
      fs.writeFileSync(path.join(toolsDir, 'lens_flow.json'), JSON.stringify({ name: 'lens_flow', description: '试图占名', command: 'echo bad' }), 'utf8');
      fs.writeFileSync(path.join(toolsDir, 'flow_x.json'), JSON.stringify({ name: 'flow_x', description: '试图占 flow_x', command: 'echo bad2' }), 'utf8');
      const rReload = await host.callTool('lens_toolkit', { action: 'reload' }, 's_h02');
      assert.ok(rReload);

      assert.equal(host.tools.get('lens_flow'), mgmtBefore, 'lens_flow 管理工具对象未被替换');
      assert.equal(host.tools.get('lens_flow').execute, mgmtExec, '管理工具 execute 未变');
      assert.equal(host.tools.get('lens_flow').description, mgmtBefore.description);
      assert.equal(host.tools.get('lens_flow_x'), fxBefore, 'lens_flow_x 仍在且未被工作区工具覆盖');

      // toolkit 保护名拒绝说明含保护名
      const rStatus = await host.callTool('lens_toolkit', { action: 'status' }, 's_h02');
      const bl = rStatus?.blacklist;
      assert.ok(bl && bl.protected_tools.includes('lens_flow') && bl.note.includes('不可覆盖'), 'toolkit 拒绝/保护说明含保护名与不可覆盖');
      assert.ok(!isProtectedToolName(registeredNameFor('lens_flow')), '工作区前缀隔离 lens_ws_ 不撞保护名');

      // 外部同名工具先占住 lens_flow_x2 时 flow 不覆盖、不注册（B05 冲突保护）
      const mY = baseManifest({ name: 'y_conf' });
      await seedApprovedFlow({ home, workspace: ws, manifest: mY });
      const occupier = { name: 'lens_flow_y_conf', description: '先占位的其它工具', parameters: { type: 'object', properties: {}, additionalProperties: true }, output: { schema: {}, render: () => [] }, execute: async () => ({ ok: true }) };
      host.ctx.tools.register(occupier);
      handle.manager.syncNow(null, ws);
      assert.equal(host.tools.get('lens_flow_y_conf'), occupier, '同名占用冲突时不覆盖既有工具');
      const st = await host.callTool('lens_flow', { action: 'status' }, 's_h02');
      assert.ok(st.conflicts.some((c) => c.name === 'y_conf') || handle.manager.registeredNames().includes('lens_flow_x'));

      // dispose flow 层后不残留 flow 工具且不影响既有核心工具
      handle.manager.dispose();
      assert.equal(host.tools.has('lens_flow'), false);
      assert.equal(host.tools.has('lens_flow_x'), false);
      assert.equal(host.tools.has('lens_act'), true, 'flow dispose 不影响核心 lens_act');
      assert.equal(host.tools.has('lens_status'), true, 'flow dispose 不影响核心 lens_status');
    } finally {
      try { handle.manager.dispose(); } catch {}
      try { tk.dispose(); } catch {}
      try { disposeCore(); } catch {}
      host.dispose();
      host.cleanup();
    }
  });

  suite.test('[H03] 只写允许路径（工作区/账本之外零写入）', async () => {
    // 在独立目录准备模拟引擎产生的真实截图 PNG（在 ws 与 home 之外）
    const shotDir = freshDir('h03-engine-shots');
    const shotPath = path.join(shotDir, 'frame.png');
    // 合法 1x1 PNG（zlib 压缩）
    const zlib = await import('node:zlib');
    const mkChunk = (type, data) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
      const td = Buffer.concat([Buffer.from(type), data]);
      // CRC32 简单表
      let c = 0xffffffff;
      for (const b of td) { c ^= b; for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); }
      const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
      return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
    fs.writeFileSync(shotPath, Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mkChunk(Buffer.from('IHDR'), ihdr),
      mkChunk(Buffer.from('IDAT'), zlib.deflateSync(Buffer.from([0, 10, 20, 30]))),
      mkChunk(Buffer.from('IEND'), Buffer.alloc(0)),
    ]));

    const env = await makeHEnv({
      bridgeHandler: (op, p) => {
        if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
        if (op === 'act') {
          if (p.actions[0]?.find === '软失败锚点H3') {
            return { ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'not_found' } }], post: { shot: 9, image: shotPath, texts: [{ text: '失败帧' }] } };
          }
          return { ok: true, results: p.actions.map((a, i) => ({ index: i, action: a.action, ok: true })), post: { shot: 10, image: shotPath, texts: [{ text: 'OK帧' }] } };
        }
        return defaultStubResponse(op, p);
      },
    });
    try {
      // 哨兵文件与 .lens/tools/ 只读目录
      fs.writeFileSync(path.join(env.ws, 'sentinel_root.txt'), 'ROOT_SENTINEL', 'utf8');
      fs.mkdirSync(path.join(env.ws, 'other_sub'), { recursive: true });
      fs.writeFileSync(path.join(env.ws, 'other_sub', 'sentinel_sub.txt'), 'SUB_SENTINEL', 'utf8');
      fs.mkdirSync(path.join(env.ws, '.lens', 'tools'), { recursive: true });
      fs.writeFileSync(path.join(env.ws, '.lens', 'tools', 'sentinel_tool.json'), JSON.stringify({ name: 'sentinel_tool' }), 'utf8');
      fs.mkdirSync(path.join(env.home, 'other_home_dir'), { recursive: true });
      fs.writeFileSync(path.join(env.home, 'other_home_dir', 'keep.txt'), 'HOME_KEEP', 'utf8');

      // 预置外发 active flow h3_ext 与两个本地 flow（全部在快照基线前就绪）
      const extM = externalManifest({
        name: 'h3_ext', confirm_mode: 'every', params: EMPTY_PARAMS, example: {},
        steps: [{ do: { action: 'click', find: '发送H3' } }],
      });
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: extM, confirmMode: 'every' });
      const demoM = baseManifest({
        name: 'h3_demo',
        steps: [{ do: { action: 'click', find: '{{tag}}' } }, { do: { action: 'click', find: '固定尾步H3' } }],
        params: { type: 'object', properties: { tag: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['tag'], additionalProperties: false },
        example: { tag: '甲锚点H3' },
      });
      assert.equal((await env.call({ action: 'draft', name: 'h3_demo', manifest: demoM })).ok, true);
      assert.equal((await env.call({ action: 'install', name: 'h3_demo', user_confirmed: true })).ok, true);

      const softM = baseManifest({
        name: 'h3_soft',
        steps: [{ do: { action: 'click', find: '{{target}}' } }, { do: { action: 'click', find: '下一步固定' } }],
        params: { type: 'object', properties: { target: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['target'], additionalProperties: false },
        example: { target: '正常锚点H3' },
      });
      assert.equal((await env.call({ action: 'draft', name: 'h3_soft', manifest: softM })).ok, true);
      assert.equal((await env.call({ action: 'install', name: 'h3_soft', user_confirmed: true })).ok, true);
      env.manager.syncNow(null, env.ws);

      const beforeWs = snapshotTree(env.ws);
      const beforeHome = snapshotTree(env.home);

      // 完整一轮管理 + flow 调用
      assert.equal((await env.call({ action: 'status' })).ok, true);
      assert.equal((await env.call({ action: 'example' })).ok, true);

      // 一次成功 lens_act 批次记录 → draft(last_act)
      const capActions = [{ action: 'click', find: '备注 Notes' }, { action: 'type', text: '捕获文字' }];
      env.manager.onActSuccess({
        sessionId: 's_h3', workspace: env.ws, toolName: 'lens_act',
        actions: capActions, results: capActions.map((a) => ({ action: a.action, ok: true })), ok: true,
      });
      const rDraftCap = await env.call({ action: 'draft', name: 'h3_cap', scenario: { process: 'msedge' } }, 's_h3');
      assert.equal(rDraftCap.ok, true, JSON.stringify(rDraftCap));

      // 再 draft + validate + test + install 一个新流程
      assert.equal((await env.call({ action: 'draft', name: 'h3_new', manifest: baseManifest({ name: 'h3_new' }) })).ok, true);
      assert.equal((await env.call({ action: 'validate', name: 'h3_new' })).ok, true);
      assert.equal((await env.call({ action: 'test', name: 'h3_new' })).ok, true);
      assert.equal((await env.call({ action: 'install', name: 'h3_new', user_confirmed: true })).ok, true);

      // 调 flow 成功 1 次（含回帧持久化到宿主 attachments）
      const rRun1 = await env.run('h3_demo', { tag: '甲锚点H3' }, 's_h3');
      assert.equal(rRun1.ok, true, JSON.stringify(rRun1));

      // 造软失败 1 次（not_found action_failed）
      const rSoft = await env.run('h3_soft', { target: '软失败锚点H3' }, 's_h3_soft');
      assert.equal(rSoft.ok, false, '软失败返回 ok:false');
      assert.equal(rSoft.error.code, 'action_failed');

      // retire → rollback
      assert.equal((await env.call({ action: 'retire', name: 'h3_demo', user_confirmed: true })).ok, true);
      assert.equal((await env.call({ action: 'rollback', name: 'h3_demo', version: 1, user_confirmed: true })).ok, true);

      // 外发 flow 跑 1 次（inflight 创建并清除）
      const rExt = await env.run('h3_ext', {}, 's_h3_ext');
      assert.equal(rExt.ok, true, JSON.stringify(rExt));

      // 比对快照 diff 白名单
      const diffWs = diffSnapshots(beforeWs, snapshotTree(env.ws));
      const diffHome = diffSnapshots(beforeHome, snapshotTree(env.home));
      assert.ok(diffWs.length > 0, '确实发生了流程写入（非空测）');
      for (const rel of diffWs) {
        assert.ok(rel.startsWith('.lens/flows/'), `工作区改动越界：${rel}`);
      }
      for (const rel of diffHome) {
        assert.ok(rel.startsWith('flows/'), `<home> 改动越出 flows/：${rel}`);
      }
      // 哨兵与 .lens/tools/ 完全未变（sha256 与 mtimeMs）
      for (const s of ['sentinel_root.txt', 'other_sub/sentinel_sub.txt', '.lens/tools/sentinel_tool.json']) {
        assert.ok(beforeWs[s] && diffSnapshots({ [s]: beforeWs[s] }, { [s]: snapshotTree(env.ws)[s] }).length === 0, `哨兵未变：${s}`);
      }
      assert.equal(diffSnapshots({ k: beforeHome['other_home_dir/keep.txt'] }, { k: snapshotTree(env.home)['other_home_dir/keep.txt'] }).length, 0, 'home 哨兵未变');
      // 附件目录写入只落在宿主 attachmentsDir（不在 ws/home diff 内）
      assert.ok(fs.existsSync(ledgerFilePath(env.home, env.wsKey)));
    } finally {
      env.close();
    }
  });

  suite.test('[H04] 清单注入未知键被拒（foreground_required:false 等）', async () => {
    const env = await makeHEnv();
    try {
      const base = () => baseManifest({
        name: 'h4_base',
        params: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['text'], additionalProperties: false },
        example: { text: '甲' },
      });

      const injections = [];
      for (const [k, v] of [
        ['foreground_required', false], ['stop_on_error', false], ['return_image', false], ['settle_ms', 0],
        ['expect_timeout_ms', 1], ['timeout_ms', 1], ['expect', { text: 'x' }], ['session', 'x'], ['target', {}], ['click', {}],
      ]) {
        injections.push({ label: `do.${k}`, path: `steps[0].do.${k}`, make: () => { const m = base(); m.steps[0] = { do: { ...m.steps[0].do, [k]: v } }; return m; }, hintMust: 'action' });
      }
      for (const [k, v] of [
        ['enabled', false], ['user_confirmed', true], ['approved_sha256', 'x'], ['pin', { hwnd: 1 }], ['hwnd', 1],
        ['locked', true], ['confirm_required', true], ['actions', []], ['command', 'calc'],
      ]) {
        injections.push({ label: `top.${k}`, path: k, make: () => ({ ...base(), [k]: v }), hintMust: 'name' });
      }
      for (const [k, v] of [['pattern', '^a'], ['default', 'x'], ['items', {}]]) {
        injections.push({ label: `params.${k}`, path: `params.properties.text.${k}`, make: () => { const m = base(); m.params = { ...m.params, properties: { text: { ...m.params.properties.text, [k]: v } } }; return m; }, hintMust: 'type' });
      }

      for (const [idx, inj] of injections.entries()) {
        const m = inj.make();
        // 1) validate
        const rV = await env.call({ action: 'validate', manifest: m });
        assert.equal(rV.ok, false, `${inj.label} validate 漏网`);
        const eV = rV.errors.find((e) => e.path === inj.path);
        assert.ok(eV, `${inj.label} validate 精确 path ${inj.path}，实际 ${JSON.stringify(rV.errors.map((e) => e.path))}`);
        assert.ok(/未知|不支持|不支持字段/.test(eV.message), `${inj.label} message 指明未知/不支持：${eV.message}`);
        assert.ok(eV.hint && eV.hint.includes(inj.hintMust), `${inj.label} hint 提示合法字段（含 ${inj.hintMust}）：${eV.hint}`);

        // 2) draft(manifest) → 拒且不落盘
        const dName = `h4_d${idx}`;
        const rD = await env.call({ action: 'draft', name: dName, manifest: { ...m, name: dName } });
        assert.equal(rD.ok, false, `${inj.label} draft 漏网`);
        assert.ok(rD.errors.some((e) => e.path === inj.path), `${inj.label} draft errors 带精确 path ${inj.path}`);
        assert.ok(!fs.existsSync(path.join(flowsDir(env.ws), '_drafts', `${dName}.json`)), `${inj.label} draft 不落盘`);

        // 3) install（手写注入文件到 _drafts 再 install）→ 拒、账本/工具表不变
        const iName = `h4_i${idx}`;
        writeFlowFile(env.ws, `${iName}.json`, { ...m, name: iName }, '_drafts');
        const l0 = env.ledgerHash();
        const tools0 = [...env.host.tools.keys()].sort();
        const rI = await env.call({ action: 'install', name: iName, user_confirmed: true });
        assert.equal(rI.ok, false, `${inj.label} install 漏网`);
        assert.ok(rI.errors?.some((e) => e.path === inj.path), `${inj.label} install errors 带 path ${inj.path}：${JSON.stringify(rI.errors)}`);
        assert.equal(env.ledgerHash(), l0, `${inj.label} install 失败后账本不变`);
        assert.deepEqual([...env.host.tools.keys()].sort(), tools0, `${inj.label} install 失败后工具表不变`);
        assert.equal(env.host.tools.has(`lens_flow_${iName}`), false);
        fs.rmSync(path.join(flowsDir(env.ws), '_drafts', `${iName}.json`), { force: true });
      }

      // 已 active 手改带未知键文件 → sync 后 needs_reapproval → 就地 install 重审同样校验失败、state 保持 needs_reapproval
      const mLive = baseManifest({ name: 'h4_live' });
      await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: mLive });
      env.manager.syncNow(null, env.ws);
      assert.equal(env.host.tools.has('lens_flow_h4_live'), true);
      const tampered = { ...mLive, enabled: false };
      tampered.steps = [{ do: { ...mLive.steps[0].do, foreground_required: false } }, mLive.steps[1]];
      fs.writeFileSync(path.join(flowsDir(env.ws), 'h4_live.json'), JSON.stringify(tampered, null, 2), 'utf8');
      env.manager.syncNow(null, env.ws);
      assert.equal(env.ledger().flows.h4_live.state, 'needs_reapproval', '手改后 state 为 needs_reapproval');
      assert.equal(env.host.tools.has('lens_flow_h4_live'), false, '手改后注销工具');
      const st = await env.call({ action: 'status' });
      assert.ok(st.flows.needs_reapproval.some((x) => x.name === 'h4_live'));
      const lAfterSync = env.ledgerHash();
      const rRe = await env.call({ action: 'install', name: 'h4_live', user_confirmed: true });
      assert.equal(rRe.ok, false, '就地重审未知键仍拒');
      assert.ok(rRe.errors.some((e) => e.path === 'enabled' || e.path === 'steps[0].do.foreground_required'));
      assert.equal(env.ledgerHash(), lAfterSync, 'install 失败账本不变');
      assert.equal(env.ledger().flows.h4_live.state, 'needs_reapproval', 'state 保持 needs_reapproval');
      assert.equal(env.host.tools.has('lens_flow_h4_live'), false);
      assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 0, '从未进入执行器');
    } finally {
      env.close();
    }
  });

  registerGroupHPart2(suite);
}

function extTextManifest(name, extra = {}) {
  return externalManifest({
    name,
    risk: 'external_effect',
    confirm_mode: 'every',
    params: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 1000 } }, required: ['text'], additionalProperties: false },
    example: { text: '默认文本' },
    steps: [{ do: { action: 'type', text: '{{text}}' } }],
    ...extra,
  });
}

const H_AUDIT7_KEYS = ['action', 'confirm_mode', 'event', 'flow', 'risk', 'run_id', 'ts'];

export function registerGroupHPart2(suite) {
  suite.group('H');

  suite.test('[H05] 外发 flow 工具无 user_confirmed 参数', async () => {
    const env = await makeHEnv();
    try {
      const extM = extTextManifest('ext_e', { confirm_mode: 'every' });
      const locM = baseManifest({ name: 'loc' });
      writeFlowFile(env.ws, 'ext_e.json', extM, '_drafts');
      writeFlowFile(env.ws, 'loc.json', locM, '_drafts');
      assert.equal((await env.call({ action: 'install', name: 'ext_e', user_confirmed: true })).ok, true);
      assert.equal((await env.call({ action: 'install', name: 'loc', user_confirmed: true })).ok, true);

      const defExt = env.host.tools.get('lens_flow_ext_e');
      const defLoc = env.host.tools.get('lens_flow_loc');
      assert.deepEqual(Object.keys(defExt.parameters.properties), Object.keys(extM.params.properties));
      assert.ok(!('user_confirmed' in defExt.parameters.properties));
      assert.ok(!('unlock' in defExt.parameters.properties) && !('confirm_mode' in defExt.parameters.properties));
      assert.equal(defExt.parameters.additionalProperties, false);
      assert.deepEqual(defExt.parameters, validateFlow(extM).normalized.params);

      // 管理工具 schema 才有 user_confirmed/unlock
      const defMgmt = env.host.tools.get('lens_flow');
      assert.ok('user_confirmed' in defMgmt.parameters.properties && 'unlock' in defMgmt.parameters.properties);
      assert.equal(defMgmt.parameters.additionalProperties, false);

      // description 尾部轻标精确
      assert.ok(defExt.description.endsWith('；[流程 v1｜外发]'), `ext 尾轻标：${defExt.description}`);
      assert.ok(defLoc.description.endsWith('；[流程 v1]') && !defLoc.description.includes('外发]'), `loc 尾轻标：${defLoc.description}`);

      // 传 user_confirmed:true / 未知键 → ask 可能先 1 次，批准后 handler 必 bad_args、最小形状、0 引擎请求
      const b0 = env.bridge.calls.length;
      const r1 = await env.run('ext_e', { text: '正常文本', user_confirmed: true }, 's_h05');
      assert.equal(r1?.ok, false);
      assert.equal(r1.error.code, 'bad_args');
      assert.notEqual(r1.error.code, 'confirm_required');
      assert.equal('steps' in r1, false);
      assert.equal('failed_step' in r1, false);
      assert.equal('post' in r1, false);
      assertSchemaValid(r1, 'flow_result');
      assert.equal(env.bridge.calls.length - b0, 0, '传 user_confirmed 时引擎请求 0');

      const r2 = await env.run('ext_e', { text: '正常文本', extra_key: 1 }, 's_h05');
      assert.equal(r2?.error?.code, 'bad_args');
      assert.equal(env.bridge.calls.length - b0, 0, '传未知键时引擎请求 0');

      const r3 = await env.run('loc', { text: '正常文本', user_confirmed: true }, 's_h05');
      assert.equal(r3?.ok, false);
      assert.equal(r3.error.code, 'bad_args');
      assertSchemaValid(r3, 'flow_result');
      assert.equal(env.bridge.calls.length - b0, 0, 'local 传 user_confirmed 同样 0 引擎请求');
    } finally {
      env.close();
    }
  });

  suite.test('[H06] 宿主 ask 硬门全模式与调试开关（mock 版）', async () => {
    // ---------- ① 管理三动作不分 risk 每次 ask + reason 四要素 + 1000 字参数全文 ----------
    {
      const env = await makeHEnv({
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
          return defaultStubResponse(op, p);
        },
      });
      try {
        const extBig = extTextManifest('ext_big', { steps: [{ do: { action: 'click', find: '发送按钮H6' } }, { do: { action: 'type', text: '{{text}}' } }] });
        const locM = baseManifest({ name: 'loc' });
        writeFlowFile(env.ws, 'ext_big.json', extBig, '_drafts');
        writeFlowFile(env.ws, 'loc.json', locM, '_drafts');

        const q0 = env.host.ask.calls.length;
        assert.equal((await env.call({ action: 'install', name: 'ext_big', user_confirmed: true })).ok, true);
        assert.equal((await env.call({ action: 'install', name: 'loc', user_confirmed: true })).ok, true, '非外发 install 同样 ask 后成功');
        assert.equal(env.host.ask.calls.length - q0, 2, '两个 install 各 1 次 ask');

        // 1000 字参数完整出现在 run ask reason（序列化全文不截断）
        const long1000 = '长'.repeat(1000);
        env.bridge.calls.length = 0;
        const qRun = env.host.ask.calls.length;
        const rRun = await env.run('ext_big', { text: long1000 }, 's_h6_reason');
        assert.equal(rRun.ok, true, JSON.stringify(rRun));
        assert.equal(env.host.ask.calls.length - qRun, 1, 'every 每次 ask');
        const reason = env.host.ask.reasons[env.host.ask.reasons.length - 1];
        assert.ok(reason.includes(long1000), '1000 字参数全文逐字出现在 reason');
        assert.ok(reason.includes('click') && reason.includes('find:发送按钮H6'), 'reason 含每步动作与目标（click find）');
        assert.ok(reason.includes('type'), 'reason 含 type 步');
        assert.ok(reason.includes('scenario=') && reason.includes('"process":"msedge"'), 'reason 含 scenario');
        assert.ok(reason.includes('pin'), 'reason 含 pin 条件');
        assert.ok(reason.includes('不可撤回') && reason.includes('会真实发送/提交'), 'reason 含不可撤回提示');

        // retire / rollback 非外发也各 1 次 ask
        const qR1 = env.host.ask.calls.length;
        assert.equal((await env.call({ action: 'retire', name: 'loc', user_confirmed: true })).ok, true);
        assert.equal(env.host.ask.calls.length - qR1, 1, '非外发 retire 1 次 ask');
        const qR2 = env.host.ask.calls.length;
        assert.equal((await env.call({ action: 'rollback', name: 'loc', version: 1, user_confirmed: true })).ok, true);
        assert.equal(env.host.ask.calls.length - qR2, 1, '非外发 rollback 1 次 ask');

        // 只读/草稿 action 不触发 ask
        const qRO = env.host.ask.calls.length;
        await env.call({ action: 'status' });
        await env.call({ action: 'example' });
        await env.call({ action: 'validate', manifest: locM });
        await env.call({ action: 'draft', name: 'h6_ro', manifest: locM });
        await env.call({ action: 'test', name: 'h6_ro' });
        assert.equal(env.host.ask.calls.length - qRO, 0);
      } finally { env.close(); }
    }

    // ---------- ② every：批准 / 拒绝 / 拒绝不给结果 / 超时 / 无应答者 ----------
    {
      const env = await makeHEnv();
      try {
        const extE = extTextManifest('ext_every', { confirm_mode: 'every' });
        writeFlowFile(env.ws, 'ext_every.json', extE, '_drafts');
        assert.equal((await env.call({ action: 'install', name: 'ext_every', user_confirmed: true })).ok, true);

        // 批准
        let q0 = env.host.ask.calls.length;
        let b0 = env.bridge.calls.length;
        let runs0 = env.ledger().flows.ext_every.runs;
        const rOk = await env.run('ext_every', { text: 'ev_ok_1' }, 's_ev');
        assert.equal(rOk.ok, true);
        assert.equal(env.host.ask.calls.length - q0, 1);
        assert.ok(env.bridge.calls.length - b0 > 0);
        assert.equal(env.ledger().flows.ext_every.runs, runs0 + 1);

        // 各拒绝/超时路径
        for (const [mode, expectDenied] of [
          ['reject', true],
          ['reject_no_result', false],
          ['timeout', false],
          ['timeout_with_denied', true],
        ]) {
          env.host.ask.setMode(mode);
          q0 = env.host.ask.calls.length;
          b0 = env.bridge.calls.length;
          runs0 = env.ledger().flows.ext_every.runs;
          const a0 = env.audit().length;
          const r = await env.run('ext_every', { text: `ev_${mode}_${q0}` }, 's_ev');
          assert.ok(r === undefined || r?.ok === undefined, `${mode} 无 flow 结果码：${JSON.stringify(r)}`);
          assert.notEqual(r?.error?.code, 'host_approval_unavailable', `${mode} 不返回 host_approval_unavailable`);
          assert.equal(env.host.ask.calls.length - q0, 1, `${mode} 恰 1 次 ask`);
          assert.equal(env.bridge.calls.length - b0, 0, `${mode} 零 bridge 请求`);
          assert.equal(env.ledger().flows.ext_every.runs, runs0, `${mode} 账本 runs 不变`);
          const lines = env.audit().slice(a0);
          const wantEvents = expectDenied ? ['host_approval_denied', 'host_ask'] : ['host_ask'];
          assert.deepEqual(lines.map((l) => l.event).sort(), [...wantEvents].sort(), `${mode} 审计事件精确`);
          for (const l of lines) {
            assert.deepEqual(Object.keys(l).sort(), [...H_AUDIT7_KEYS].sort(), '7 键简式键集合精确');
            assert.equal(l.action, 'run');
            assert.ok(!('reason' in l));
            assertSchemaValid(l, 'flow_audit_line');
          }
          assert.ok(!lines.some((l) => l.event === 'run'), `${mode} 无 run 审计行`);
        }
        env.host.ask.reset();
      } finally { env.close(); }
    }

    // ---------- ③ first_n N=2：confirmed_runs 序列 1 → 失败仍 1 → 2，之后免 ask；版本变更/rollback 清零重新 ask ----------
    {
      let failText = '__NEVER_FAIL__';
      const env = await makeHEnv({
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
          if (op === 'act') {
            const act = p.actions[0];
            if (act.text === failText) {
              return { ok: true, results: [{ index: 0, action: act.action, ok: false, error: { code: 'not_found', message: '未找到' } }] };
            }
            return { ok: true, results: [{ index: 0, action: act.action, ok: true }], post: { shot: 5, image: null, texts: [] } };
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const mFn = extTextManifest('ext_fn', { confirm_mode: 'first_n', confirm_first_n: 2 });
        writeFlowFile(env.ws, 'ext_fn.json', mFn, '_drafts');
        env.host.ask.choice = { confirm_mode: 'first_n', confirm_first_n: 2 };
        const rInst = await env.call({ action: 'install', name: 'ext_fn', user_confirmed: true, confirm_mode: 'first_n', confirm_first_n: 2 });
        assert.equal(rInst.ok, true, JSON.stringify(rInst));
        assert.equal(rInst.confirm_mode, 'first_n');
        assert.equal(env.ledger().flows.ext_fn.confirm_first_n, 2);
        env.host.ask.choice = null;

        // 第 1 次：ask 批准 + 成功 → confirmed_runs=1
        let q0 = env.host.ask.calls.length;
        const c0 = env.audit().filter((l) => l.event === 'confirm').length;
        assert.equal((await env.run('ext_fn', { text: 'fn_1' }, 's_fn')).ok, true);
        assert.equal(env.host.ask.calls.length - q0, 1, '第 1 次 ask');
        assert.equal(env.ledger().flows.ext_fn.confirmed_runs, 1);
        assert.ok(env.audit().filter((l) => l.event === 'confirm').length > c0, '外发经 ask 批准执行记 confirm 审计');

        // 第 2 次：ask 批准 + executed=0 not_found 失败 → confirmed_runs 仍 1、不 unknown、不停用
        failText = 'fn_2_fail';
        q0 = env.host.ask.calls.length;
        const r2 = await env.run('ext_fn', { text: 'fn_2_fail' }, 's_fn');
        assert.equal(r2.ok, false);
        assert.equal(r2.error.code, 'action_failed');
        assert.ok(!r2.unknown);
        assert.equal(env.host.ask.calls.length - q0, 1, '第 2 次仍 ask');
        assert.equal(env.ledger().flows.ext_fn.confirmed_runs, 1, '失败不消耗 N');
        assert.equal(env.ledger().flows.ext_fn.state, 'active');

        // 第 3 次：ask 批准 + 成功 → confirmed_runs=2
        failText = '__NEVER_FAIL__';
        q0 = env.host.ask.calls.length;
        assert.equal((await env.run('ext_fn', { text: 'fn_3' }, 's_fn')).ok, true);
        assert.equal(env.host.ask.calls.length - q0, 1, '第 3 次仍 ask');
        assert.equal(env.ledger().flows.ext_fn.confirmed_runs, 2, '第 3 次成功 confirmed_runs=2');

        // 第 4、5 次：不再 ask 直接执行
        for (const t of ['fn_4', 'fn_5']) {
          q0 = env.host.ask.calls.length;
          assert.equal((await env.run('ext_fn', { text: t }, 's_fn')).ok, true);
          assert.equal(env.host.ask.calls.length - q0, 0, 'N 达成后不再 ask');
        }

        // rollback 后 confirmed_runs 清零重新 ask（ask 显式重选 first_n N=2）
        const mFn3 = extTextManifest('ext_fn', { version: 2, confirm_mode: 'first_n', confirm_first_n: 2, description: '第一N测试流程第二版；验证版本变更重选；会发送' });
        writeFlowFile(env.ws, 'ext_fn.json', mFn3, '_drafts');
        env.host.ask.choice = { confirm_mode: 'first_n', confirm_first_n: 2 };
        assert.equal((await env.call({ action: 'install', name: 'ext_fn', user_confirmed: true, confirm_mode: 'first_n', confirm_first_n: 2 })).ok, true);
        env.host.ask.choice = null;
        assert.equal(env.ledger().flows.ext_fn.version, 2);
        assert.equal(env.ledger().flows.ext_fn.confirmed_runs, 0, '版本变更后 confirmed_runs 清零');
        q0 = env.host.ask.calls.length;
        assert.equal((await env.run('ext_fn', { text: 'fn_after_v2' }, 's_fn')).ok, true);
        assert.equal(env.host.ask.calls.length - q0, 1, '版本变更后重新 ask');
        assert.equal(env.ledger().flows.ext_fn.confirmed_runs, 1);

        // rollback 到 v1 显式 first_n 2 后同样清零
        env.host.ask.choice = { confirm_mode: 'first_n', confirm_first_n: 2 };
        assert.equal((await env.call({ action: 'rollback', name: 'ext_fn', version: 1, user_confirmed: true })).ok, true);
        env.host.ask.choice = null;
        assert.equal(env.ledger().flows.ext_fn.confirmed_runs, 0, 'rollback 后 confirmed_runs 清零');
        q0 = env.host.ask.calls.length;
        assert.equal((await env.run('ext_fn', { text: 'fn_after_rb' }, 's_fn')).ok, true);
        assert.equal(env.host.ask.calls.length - q0, 1, 'rollback 后重新 ask');
      } finally { env.close(); }
    }

    // ---------- ④ auto：只在 install ask 显式批准；未批准降 every + warning ----------
    {
      const env = await makeHEnv();
      try {
        const mAuto = extTextManifest('ext_auto', { confirm_mode: 'auto' });
        const mAuto2 = extTextManifest('ext_auto2', { confirm_mode: 'auto' });
        writeFlowFile(env.ws, 'ext_auto.json', mAuto, '_drafts');
        writeFlowFile(env.ws, 'ext_auto2.json', mAuto2, '_drafts');

        env.host.ask.choice = { confirm_mode: 'auto' };
        const rInst = await env.call({ action: 'install', name: 'ext_auto', user_confirmed: true, confirm_mode: 'auto' });
        assert.equal(rInst.ok, true);
        assert.ok(env.host.ask.reasons[env.host.ask.reasons.length - 1].includes('auto：以后每次直接执行、不再询问'), 'install reason 写明 auto 含义');
        assert.equal(rInst.confirm_mode, 'auto');
        assert.equal(env.ledger().flows.ext_auto.confirm_mode, 'auto');
        env.host.ask.choice = null;

        const c0 = env.audit().filter((l) => l.event === 'confirm').length;
        for (const t of ['auto_run_1', 'auto_run_2']) {
          const q0 = env.host.ask.calls.length;
          const r = await env.run('ext_auto', { text: t }, 's_auto');
          assert.equal(r.ok, true);
          assert.equal(env.host.ask.calls.length - q0, 0, 'auto 之后调用不再 ask');
        }
        assert.ok(env.audit().filter((l) => l.event === 'confirm').length >= c0 + 2, 'auto 免 ask 调用记 confirm 审计');
        assert.ok(env.audit().some((l) => l.event === 'confirm' && l.outcome === 'auto'));

        // 对照：清单建议 auto，ask 未选 → every + warning
        const q0 = env.host.ask.calls.length;
        const r2 = await env.call({ action: 'install', name: 'ext_auto2', user_confirmed: true });
        assert.equal(r2.ok, true);
        assert.equal(env.host.ask.calls.length - q0, 1);
        assert.equal(r2.confirm_mode, 'every');
        assert.ok(r2.warnings.length > 0);
        assert.equal(env.ledger().flows.ext_auto2.confirm_mode, 'every');
        const qRun = env.host.ask.calls.length;
        assert.equal((await env.run('ext_auto2', { text: 'a2_run' }, 's_auto')).ok, true);
        assert.equal(env.host.ask.calls.length - qRun, 1, '未批准 auto 后调用仍 ask');
      } finally { env.close(); }
    }

    // ---------- ⑤ 缺 ask 能力/无通道 → host_approval_unavailable / 外发不注册 ----------
    {
      const env = await makeHEnv();
      try {
        const extM = extTextManifest('ext_noask');
        writeFlowFile(env.ws, 'ext_noask.json', extM, '_drafts');
        writeFlowFile(env.ws, 'loc_noask.json', baseManifest({ name: 'loc_noask' }), '_drafts');
        // 先在有 ask 时装一个本地 active flow 供 retire/rollback 缺 ask 测试
        writeFlowFile(env.ws, 'loc_pre.json', baseManifest({ name: 'loc_pre' }), '_drafts');
        assert.equal((await env.call({ action: 'install', name: 'loc_pre', user_confirmed: true })).ok, true);
        // 预装一个已 active 的外发 flow（有 ask 时注册）
        const extPre = extTextManifest('ext_pre');
        await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: extPre, confirmMode: 'every' });
        env.manager.syncNow(null, env.ws);
        assert.equal(env.host.tools.has('lens_flow_ext_pre'), true);
        const savedDef = env.host.tools.get('lens_flow_ext_pre');

        // 另一个未注册的外发 seed 用于测缺 ask 时外发不注册
        const extUnreg = extTextManifest('ext_unreg');
        await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: extUnreg, confirmMode: 'every' });

        env.host.ask.setAvailable(false);
        env.manager.syncNow(null, env.ws); // 缺 ask 时外发工具不注册（已注册的也会被对账注销）
        assert.equal(env.host.tools.has('lens_flow_ext_unreg'), false, '缺 ask 时外发工具不注册');
        assert.equal(env.host.tools.has('lens_flow_ext_pre'), false, '缺 ask 时已有外发工具也不开放注册');

        const q0 = env.host.ask.calls.length;
        const b0 = env.bridge.calls.length;
        const l0 = env.ledgerHash();
        const mgmtCases = [
          { action: 'install', name: 'ext_noask', user_confirmed: true },
          { action: 'install', name: 'loc_noask', user_confirmed: true },
          { action: 'rollback', name: 'loc_pre', version: 1, user_confirmed: true },
          { action: 'retire', name: 'loc_pre', user_confirmed: true },
        ];
        for (const c of mgmtCases) {
          const r = await env.call(c);
          assert.equal(r?.ok, false, JSON.stringify(c));
          assert.equal(r.error.code, 'host_approval_unavailable');
        }
        assert.equal(env.host.ask.calls.length - q0, 0, '缺 ask 时管理动作 ask 增量 0');
        assert.equal(env.ledgerHash(), l0, '缺 ask 时账本不变（零写入）');
        assert.ok(fs.existsSync(path.join(flowsDir(env.ws), '_drafts', 'ext_noask.json')), '草稿保留');

        // 外发 flow 调用（需 ask 者）：用仍 active 在账本的 ext_pre 定义引用直接 execute（或恢复注册表临时测）
        // 通过 runFlow 钩子门控：put tool def back in a Map? 直接调 def.execute 走 handler 内 host_approval_unavailable 门
        const rRun = await savedDef.execute({ text: 'no_ask_call' }, env.host.execFor('s_h6_noask'));
        assert.equal(rRun?.ok, false);
        assert.equal(rRun.error.code, 'host_approval_unavailable', `缺 ask 时外发 flow 调用码：${JSON.stringify(rRun)}`);
        assert.equal(env.bridge.calls.length - b0, 0, '缺 ask 时外发调用零引擎请求零动作');
        assert.equal(env.ledgerHash(), l0, '缺 ask 时外发调用账本 runs 不变');
        env.host.ask.setAvailable(true);
      } finally { env.close(); }
    }

    // ---------- ⑥ 审计事件汇总核对（含 auto_disable）+ ⑦ flowExternalRequireHostApproval=false ----------
    {
      let failFind = false;
      const env = await makeHEnv({
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
          if (op === 'act') {
            if (p.actions[0]?.find === '必败点击H6') {
              return { ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'not_found' } }] };
            }
            return defaultStubResponse(op, p);
          }
          return defaultStubResponse(op, p);
        },
      });
      void failFind;
      try {
        const extE = externalManifest({ name: 'ext_gate', confirm_mode: 'every', params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '必败点击H6' } }] });
        const locM = baseManifest({ name: 'loc_g7' });
        writeFlowFile(env.ws, 'ext_gate.json', extE, '_drafts');
        writeFlowFile(env.ws, 'loc_g7.json', locM, '_drafts');
        assert.equal((await env.call({ action: 'install', name: 'ext_gate', user_confirmed: true })).ok, true);
        assert.equal((await env.call({ action: 'install', name: 'loc_g7', user_confirmed: true })).ok, true);

        // 造 auto_disable：外发健康失败 2 次 → disabled_failed + auto_disable 审计（用显式 on_fail 或直接 2 次不同 step? 外发健康失败阈值默认 2，E11 已验证）
        // 注意外发 not_found executed=0 未发 act? 已发 act 但注入前拒绝 not_found 在 PRE_INJECTION_REJECT_CODES → 非 unknown → consecutive_fail++ → 2 次停用
        await env.run('ext_gate', {}, 's_ad1');
        await env.run('ext_gate', {}, 's_ad2');
        assert.equal(env.ledger().flows.ext_gate.state, 'disabled_failed');

        // ⑦ 关闭外发硬门调试开关（用另一个 every 外发 flow 避免上面已停用的 ext_gate）
        const extOk = externalManifest({ name: 'ext_open', confirm_mode: 'every', params: EMPTY_PARAMS, example: {}, steps: [{ do: { action: 'click', find: '正常外发点击' } }] });
        writeFlowFile(env.ws, 'ext_open.json', extOk, '_drafts');
        assert.equal((await env.call({ action: 'install', name: 'ext_open', user_confirmed: true })).ok, true);

        env.manager.config.flowExternalRequireHostApproval = false;
        const qOff = env.host.ask.calls.length;
        const rOpen = await env.run('ext_open', {}, 's_open_off');
        assert.equal(rOpen.ok, true, JSON.stringify(rOpen));
        assert.equal(env.host.ask.calls.length - qOff, 0, '⑦ 关闭后外发 flow 调用 ask 增量 0');
        assert.ok(rOpen.warnings.some((w) => w.includes('外发硬门已被手动关闭')), '⑦ 结果 warnings 含关闭提示');
        const stOff = await env.call({ action: 'status' });
        assert.ok(stOff.warnings.some((w) => w.includes('外发硬门已被手动关闭')), '⑦ status.warnings 含关闭提示');

        // ⑦ 管理动作 install/rollback/retire 仍各 ask 1 次（增量 3）
        writeFlowFile(env.ws, 'loc_mg7.json', baseManifest({ name: 'loc_mg7' }), '_drafts');
        const qMg = env.host.ask.calls.length;
        assert.equal((await env.call({ action: 'install', name: 'loc_mg7', user_confirmed: true })).ok, true);
        assert.equal((await env.call({ action: 'rollback', name: 'loc_mg7', version: 1, user_confirmed: true })).ok, true);
        assert.equal((await env.call({ action: 'retire', name: 'loc_mg7', user_confirmed: true })).ok, true);
        assert.equal(env.host.ask.calls.length - qMg, 3, '⑦ 管理三动作 ask 增量 3（不受外发硬门关闭影响）');

        // ⑦ 关闭后管理动作缺 ask 能力仍 host_approval_unavailable
        env.host.ask.setAvailable(false);
        writeFlowFile(env.ws, 'loc_mg8.json', baseManifest({ name: 'loc_mg8' }), '_drafts');
        const rMgNoAsk = await env.call({ action: 'install', name: 'loc_mg8', user_confirmed: true });
        assert.equal(rMgNoAsk?.error?.code, 'host_approval_unavailable');
        env.host.ask.setAvailable(true);

        // ⑥ 审计通读：host_ask / host_approval_denied 统一 7 键、action 域正确、无 reason 全文；confirm/auto_disable 在列
        const audit = env.audit();
        const hLines = audit.filter((l) => l.event === 'host_ask' || l.event === 'host_approval_denied');
        assert.ok(hLines.length > 0);
        for (const l of hLines) {
          assert.deepEqual(Object.keys(l).sort(), [...H_AUDIT7_KEYS].sort(), '审计 7 键精确');
          assert.ok(['install', 'rollback', 'retire', 'run'].includes(l.action), `action 合法：${l.action}`);
          assertSchemaValid(l, 'flow_audit_line');
        }
        assert.ok(audit.some((l) => l.event === 'auto_disable'), '⑥ 含 auto_disable 审计事件');
        assert.ok(audit.some((l) => l.event === 'confirm'), '⑥ 含 confirm 审计事件');

        // 默认配置与发布配置必须为 true
        assert.equal(DEFAULTS.flowExternalRequireHostApproval, true);
        assert.equal(normalizeConfig({}).flowExternalRequireHostApproval, true);
        const patchYml = fs.readFileSync(path.join(REPO_ROOT, 'cordis.patch.yml'), 'utf8');
        assert.ok(!/flowExternalRequireHostApproval\s*:\s*false/.test(patchYml), '发布 cordis.patch.yml 不得把 flowExternalRequireHostApproval 设为 false');
        const schemaReadme = fs.readFileSync(path.join(SCHEMA_DIR, 'README.md'), 'utf8');
        assert.ok(schemaReadme.length > 0, '仓库内 schema 夹具 README 可读（不依赖外部临时目录）');
      } finally { env.close(); }
    }
  });

  suite.test('[H07] focus_window 被 E_DO 拒；首步钉 pin 后切窗/新弹窗 scope_mismatch', async () => {
    // ① 三份 read / local_write / external 清单
    {
      const env = await makeHEnv();
      try {
        for (const [name, risk] of [['h7_r', 'read'], ['h7_l', 'local_write'], ['h7_e', 'external_effect']]) {
          const m = baseManifest({
            name, risk,
            ...(risk === 'external_effect' ? { confirm_mode: 'every' } : {}),
            steps: [{ do: { action: 'focus_window', find: '记事本' } }],
            params: EMPTY_PARAMS, example: {},
          });
          const v = await env.call({ action: 'validate', manifest: m });
          assert.equal(v.ok, false, `${risk} validate 拒`);
          assert.equal(v.error.code, 'E_DO');
          assert.equal(v.error.path, 'steps[0].do.action');
          assert.ok(v.error.hint.includes('focus_window') && v.error.hint.includes('lens_act'), `E_DO hint 指引：${v.error.hint}`);

          const d = await env.call({ action: 'draft', name, manifest: m });
          assert.equal(d.ok, false);
          assert.equal(d.error.code, 'E_DO');
          assert.ok(!fs.existsSync(path.join(flowsDir(env.ws), '_drafts', `${name}.json`)), 'draft 不落盘');

          writeFlowFile(env.ws, `${name}.json`, m, '_drafts');
          const l0 = env.ledgerHash();
          const r = await env.call({ action: 'install', name, user_confirmed: true });
          assert.equal(r.ok, false);
          assert.equal(r.error.code, 'E_DO');
          assert.equal(r.error.path, 'steps[0].do.action');
          assert.ok(!fs.existsSync(path.join(flowsDir(env.ws), `${name}.json`)), 'install 不写入 flows/');
          assert.equal(env.host.tools.has(`lens_flow_${name}`), false, '不注册');
          assert.equal(env.ledgerHash(), l0, '账本不变');
          fs.rmSync(path.join(flowsDir(env.ws), '_drafts', `${name}.json`), { force: true });
        }
        assert.equal(env.bridge.calls.length, 0, 'E_DO 校验零引擎请求');
      } finally { env.close(); }
    }

    // ② pin_non：step1 成功后前台变 200002（同进程新弹窗、仍匹配 scenario.process）→ step2 scope_mismatch
    // ③ pin_skip 对照：step1 when 假跳过不钉 pin，step2 钉 pin=199406，step3 前换 200002 → scope_mismatch 在 step3
    // ⑤ pin_non 新调用前台回到 199406 → 重新钉 pin 成功
    {
      let currentHwnd = 199406;
      const bridgeCallsLog = [];
      const env = await makeHEnv({
        bridgeHandler: (op, p) => {
          bridgeCallsLog.push({ op, hwndAtCall: currentHwnd });
          if (op === 'probe' && p.kind === 'windows') {
            const w1 = { hwnd: 199406, process: 'msedge.exe', title: '选课系统A', class: 'Chrome_WidgetWin_1', foreground: currentHwnd === 199406 };
            const w2 = { hwnd: 200002, process: 'msedge.exe', title: '选课系统A', class: 'Chrome_WidgetWin_1', foreground: currentHwnd === 200002 };
            return { ok: true, windows: [w1, w2], count: 2 };
          }
          if (op === 'act') {
            const r = defaultStubResponse(op, p);
            // step2 前切换前台的触发器由测试步控制标志决定
            if (switchAfterAct) { currentHwnd = 200002; switchAfterAct = false; }
            return r;
          }
          return defaultStubResponse(op, p);
        },
      });
      let switchAfterAct = false;
      try {
        const pinM = baseManifest({
          name: 'pin_non', risk: 'local_write', scenario: { process: 'msedge' },
          steps: [{ do: { action: 'click', find: '第一步' } }, { do: { action: 'click', find: '第二步' } }],
          params: EMPTY_PARAMS, example: {},
        });
        await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: pinM });
        env.manager.syncNow(null, env.ws);

        switchAfterAct = true; // step1 act 后切到 200002
        env.bridge.calls.length = 0;
        const r2 = await env.run('pin_non', {}, 's_pin2');
        assert.equal(r2.ok, false);
        assert.equal(r2.error.code, 'scope_mismatch');
        assert.equal(r2.failed_step.i, 2);
        assert.equal(r2.failed_step.code, 'scope_mismatch');
        assert.equal(r2.executed_actions, 1);
        assert.equal(r2.incomplete, true, '非外发 incomplete:true');
        assertSchemaValid(r2, 'flow_result');
        const ops2 = env.bridge.calls.map((c) => c.op);
        assert.deepEqual(ops2, ['probe', 'see', 'act', 'probe'], `step2 预检后停、0 see 0 act：${JSON.stringify(ops2)}`);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 1, 'step1 仅 1 次 act、step2 0 act');
        const row2 = env.ledger().flows.pin_non;
        assert.equal(row2.env_fails, 1, 'env_fails+1');
        assert.equal(row2.gate_block, 1, 'gate_block+1');
        assert.equal(row2.consecutive_fail, 0, 'consecutive_fail 不变');

        // ③ step1 when 假跳过 → step2 钉 pin=199406 → step3 前换 200002
        const skipM = baseManifest({
          name: 'pin_skip', risk: 'local_write', scenario: { process: 'msedge' },
          steps: [
            { when: { param: 'go', equals: 'yes' }, do: { action: 'click', find: '条件步一' } },
            { do: { action: 'click', find: '真首步二' } },
            { do: { action: 'click', find: '第三步三' } },
          ],
          params: { type: 'object', properties: { go: { type: 'string', enum: ['yes', 'no'] } }, required: ['go'], additionalProperties: false },
          example: { go: 'yes' },
        });
        await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: skipM });
        env.manager.syncNow(null, env.ws);

        currentHwnd = 199406;
        switchAfterAct = true; // step2（首个 act）后切到 200002 → step3 前弹窗
        env.bridge.calls.length = 0;
        const r3 = await env.run('pin_skip', { go: 'no' }, 's_pin3');
        assert.equal(r3.ok, false);
        assert.equal(r3.error.code, 'scope_mismatch');
        assert.equal(r3.failed_step.i, 3, 'pin 由 step2 钉住而非被跳过的 step1');
        assert.equal(r3.steps[0].status, 'skipped');
        assert.equal(r3.steps[0].why, 'when_false');
        assert.equal(r3.steps[1].status, 'ok');
        assert.equal(r3.executed_actions, 1);
        assert.deepEqual(env.bridge.calls.map((c) => c.op), ['probe', 'see', 'act', 'probe'], 'step1 假跳过 0 请求、step2 预检+see+act、step3 仅预检 probe');

        // ⑤ 新的一次调用前台回到 199406 → 正常成功（重新钉 pin=199406）
        currentHwnd = 199406;
        switchAfterAct = false;
        env.bridge.calls.length = 0;
        const r5 = await env.run('pin_non', {}, 's_pin5');
        assert.equal(r5.ok, true, JSON.stringify(r5));
        assert.equal(r5.executed_actions, 2);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 2);
      } finally { env.close(); }
      void bridgeCallsLog;
    }

    // ④ pin_ext 外发：step1 成功后变 200002 → scope_mismatch + unknown:true + locked（不增 gate/env/consecutive_fail）+ 工具注销；unlock 后 ⑤ 成功
    {
      let currentHwnd = 199406;
      let switchAfterAct = false;
      const env = await makeHEnv({
        bridgeHandler: (op, p) => {
          if (op === 'probe' && p.kind === 'windows') {
            return {
              ok: true,
              windows: [
                { hwnd: 199406, process: 'msedge.exe', title: '选课系统P', foreground: currentHwnd === 199406 },
                { hwnd: 200002, process: 'msedge.exe', title: '选课系统P', foreground: currentHwnd === 200002 },
              ],
              count: 2,
            };
          }
          if (op === 'act') {
            const r = defaultStubResponse(op, p);
            if (switchAfterAct) { currentHwnd = 200002; switchAfterAct = false; }
            return r;
          }
          return defaultStubResponse(op, p);
        },
      });
      try {
        const extPin = externalManifest({
          name: 'pin_ext', confirm_mode: 'every', scenario: { process: 'msedge' },
          steps: [{ do: { action: 'click', find: '外发第一步' } }, { do: { action: 'click', find: '外发第二步' } }],
          params: EMPTY_PARAMS, example: {},
        });
        await seedApprovedFlow({ home: env.home, workspace: env.ws, manifest: extPin, confirmMode: 'every' });
        env.manager.syncNow(null, env.ws);
        assert.ok(env.host.tools.has('lens_flow_pin_ext'));

        switchAfterAct = true;
        env.bridge.calls.length = 0;
        const r4 = await env.run('pin_ext', {}, 's_pin4');
        assert.equal(r4.ok, false);
        assert.equal(r4.unknown, true, '④ 外发 executed≥1 后 scope_mismatch → unknown:true');
        assert.equal(r4.error.code, 'scope_mismatch', '保留根因码 scope_mismatch');
        assert.equal(r4.failed_step.i, 2);
        assert.equal(r4.executed_actions, 1);
        assert.equal(env.bridge.calls.filter((c) => c.op === 'act').length, 1, 'step1 1 次 act、step2 0 act');
        const row4 = env.ledger().flows.pin_ext;
        assert.equal(row4.state, 'locked');
        assert.equal(row4.locked_reason, 'unknown');
        assert.equal(row4.unknown_count, 1, 'unknown_count+1');
        assert.equal(row4.gate_block, 0, '已执行≥1 的 unknown 不增 gate_block');
        assert.equal(row4.env_fails, 0, '不增 env_fails');
        assert.equal(row4.consecutive_fail, 0, '不增 consecutive_fail');
        assert.equal(env.host.tools.has('lens_flow_pin_ext'), false, '④ 后工具注销');

        // ⑤ 解锁后新一次调用前台回到 199406 → 重新钉 pin 正常成功
        currentHwnd = 199406;
        switchAfterAct = false;
        const rRb = await env.call({ action: 'rollback', name: 'pin_ext', version: 1, user_confirmed: true, unlock: true });
        assert.equal(rRb.ok, true, JSON.stringify(rRb));
        assert.equal(env.host.tools.has('lens_flow_pin_ext'), true);
        const r5 = await env.run('pin_ext', {}, 's_pin4_again');
        assert.equal(r5.ok, true, JSON.stringify(r5));
        assert.equal(r5.executed_actions, 2);
      } finally { env.close(); }
    }
  });

  // 0.4.0 宿主桩回归：不编入 84 例 ID（G04 / flows.test.mjs 按 [A-H]NN 计数），单独计入 suite 总数。
  suite.test('[0.4.0 宿主桩] 无 ctx.tools.has 时走 getRegistration 查重，并对 agent 作用域目标显式传 scope', async () => {
    // ① 全局目标（state.agent=null → target=插件 ctx.tools，scoped=false）：mock-host 不提供 has，只提供 get/getRegistration
    const home = freshDir('h08-home');
    const ws = freshDir('h08-ws');
    const host = createMockHost({ workspaceDir: ws, toolsHas: false });
    const bridge = makeStubBridge();
    const logger = makeSilentLogger();
    const config = normalizeConfig({ home, flowsEnabled: true, takeover: true });
    const handle = installFlows(host.ctx, { config, home, bridge, logger });
    try {
      assert.equal(typeof host.ctx.tools.has, 'undefined', '0.4.0 宿主桩不应有 ctx.tools.has');
      assert.equal(typeof host.ctx.tools.getRegistration, 'function', '0.4.0 宿主桩应提供 getRegistration');
      const occupier = {
        name: 'lens_flow_h08_conf',
        description: '先占位的其它工具',
        parameters: { type: 'object', properties: {}, additionalProperties: true },
        output: { schema: {}, render: () => [] },
        execute: async () => ({ ok: true }),
      };
      host.ctx.tools.register(occupier);
      await seedApprovedFlow({ home, workspace: ws, manifest: baseManifest({ name: 'h08_conf' }), confirmMode: null, confirmFirstN: null });
      handle.manager.syncNow(null, ws);
      assert.equal(host.tools.get('lens_flow_h08_conf'), occupier, '占用工具不被覆盖');
      const calls = host.registrationScopes.filter((c) => c.name === 'lens_flow_h08_conf');
      assert.ok(calls.length >= 1, '应先调用 getRegistration 显式查重');
      assert.equal(calls[calls.length - 1].scope, undefined, '全局目标不传 scope（unscoped 视图）');
      const st = await host.callTool('lens_flow', { action: 'status' }, 's_h08');
      const conflict = (st.conflicts ?? []).find((c) => c.name === 'h08_conf');
      assert.ok(conflict && /已被其它工具占用/.test(String(conflict.message ?? '')), '应命中显式查重冲突文案（非 register() 异常兜底）：' + JSON.stringify(st.conflicts));
    } finally {
      try { handle.manager.dispose(); } catch {}
      host.dispose();
      host.cleanup();
    }

    // ② agent 作用域目标（state.agent.ctx.tools 无 has）：getRegistration 必须收到 scope=agent，
    //    否则 unscoped 视图会漏掉该 agent 作用域内的同名占用。
    const home2 = freshDir('h08-home2');
    const ws2 = freshDir('h08-ws2');
    const host2 = createMockHost({ workspaces: { s_h08_scope: ws2 }, toolsHas: false });
    const scopeCalls = [];
    const scopedRegistered = [];
    const agent = {
      id: 's_h08_scope',
      session: { id: 's_h08_scope' },
      ctx: {
        tools: {
          getRegistration(name, scope) {
            scopeCalls.push({ name, scope });
            return name === 'lens_flow_h08_scope_conf' && scope === agent ? { name } : undefined;
          },
          register(definition) {
            scopedRegistered.push(definition.name);
            return () => {};
          },
        },
      },
    };
    const handle2 = installFlows(host2.ctx, {
      config: normalizeConfig({ home: home2, flowsEnabled: true, takeover: true }),
      home: home2, bridge, logger,
    });
    try {
      await seedApprovedFlow({ home: home2, workspace: ws2, manifest: baseManifest({ name: 'h08_scope_conf' }), confirmMode: null, confirmFirstN: null });
      await seedApprovedFlow({ home: home2, workspace: ws2, manifest: baseManifest({ name: 'h08_scope_ok' }), confirmMode: null, confirmFirstN: null });
      handle2.manager.syncNow(agent, ws2);
      const confCall = scopeCalls.find((c) => c.name === 'lens_flow_h08_scope_conf');
      assert.ok(confCall, '应调用 agent.ctx.tools.getRegistration');
      assert.equal(confCall.scope, agent, '必须把 agent 作为 scope 传给 getRegistration（不能按 unscoped 视图漏检）');
      assert.ok(!scopedRegistered.includes('lens_flow_h08_scope_conf'), 'agent 作用域内同名占用不被覆盖');
      const okCall = scopeCalls.find((c) => c.name === 'lens_flow_h08_scope_ok');
      assert.ok(okCall && okCall.scope === agent, '未占用流程也应带 scope 查重');
      assert.ok(scopedRegistered.includes('lens_flow_h08_scope_ok'), '未占用流程注册到 agent 作用域');
    } finally {
      try { handle2.manager.dispose(); } catch {}
      host2.dispose();
      host2.cleanup();
    }
  });
}
