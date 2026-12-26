// 附录 B · G 兼容与回归（G01–G04，共 4 例）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { installFlows, FLOW_TOOL_DESCRIPTION, FLOW_PROMPT_SENTENCE } from '../../lib/flows.js';
import { injectSystemPrompt, USAGE_TEXT, COMPACT_USAGE_TEXT } from '../../lib/prompt.js';
import { registerTools } from '../../lib/tools.js';
import { installToolkit, PROTECTED_TOOL_NAMES, isProtectedToolName } from '../../lib/toolkits.js';
import { normalizeConfig } from '../../lib/config.js';
import { workspaceKeyFor } from '../../lib/flowSchema.js';
import { createMockHost } from '../mock-host.mjs';
import {
  freshDir,
  baseManifest,
  externalManifest,
  REPO_ROOT,
  makeStubBridge,
  defaultStubResponse,
  makeSilentLogger,
  seedApprovedFlow,
  readLedgerValidated,
  edgeWindow,
} from './harness.mjs';

const S88 = '重复多步流程（≥2 步、还会再做）用 lens_flow 固化：先问用户，draft→test→install，成 lens_flow_<name>；失败即停不重试；用进废退。';
const DESC195 = '管理流程工具：status 看状态/额度/错误；example 看模板；draft 从刚成功的 lens_act 生成草稿（写 _drafts）；validate 校验；test 只读预演；install 经用户同意启用；retire 停用；rollback 回滚。流程在 .lens/flows/<name>.json，启用为 lens_flow_<name>；不会自己启用/试跑/删除。';

function toolSnapshot(host) {
  const list = [...host.tools.values()].map((d) => ({
    name: d.name,
    description: d.description,
    parameters: d.parameters,
    timeoutMs: d.timeoutMs,
    outputSchema: d.output?.schema ?? null,
  }));
  list.sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify(list);
}

function buildPromptFromSections(host, ctxArg) {
  return host.sections
    .slice()
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.name).localeCompare(String(b.name)))
    .map((s) => (typeof s.text === 'function' ? s.text(ctxArg) : String(s.text ?? '')))
    .join('\n\n');
}

function makeGEnv({ cfg = {}, manifest = null } = {}) {
  return (async () => {
    const home = freshDir('g-home');
    const ws = freshDir('g-ws');
    const host = createMockHost({ workspaceDir: ws });
    const bridge = makeStubBridge((op, p) => {
      if (op === 'probe' && p.kind === 'windows') return { ok: true, windows: [edgeWindow()], count: 1 };
      if (op === 'act') {
        if (p.actions[0]?.find === 'F_G_FAIL_ANCHOR') {
          return { ok: true, results: [{ index: 0, action: 'click', ok: false, error: { code: 'not_found' } }] };
        }
        return defaultStubResponse(op, p);
      }
      return defaultStubResponse(op, p);
    });
    const config = normalizeConfig({ home, flowsEnabled: true, flowSignals: true, takeover: true, ...cfg });
    const logger = makeSilentLogger();
    const disposePrompt = injectSystemPrompt(host.ctx, {
      enabled: true, systemPrompt: true, compact: config.compactTools === true, memoryCard: false, home, logger,
    });
    const disposeCore = registerTools(host.ctx, { bridge, config, home, engineSpec: null, logger, hotkeys: null });
    const handle = installFlows(host.ctx, { config, home, bridge, logger });
    if (manifest) await seedApprovedFlow({ home, workspace: ws, manifest, now: Date.now() - 60_000 });
    handle.manager.syncNow(null, ws);
    return {
      home, ws, wsKey: workspaceKeyFor(ws), host, bridge, config, logger, handle, manager: handle.manager,
      close() {
        try { handle.manager.dispose(); } catch {}
        try { disposeCore(); } catch {}
        try { disposePrompt(); } catch {}
        host.dispose();
        host.cleanup();
      },
    };
  })();
}

export function registerGroupG(suite) {
  suite.group('G');

  suite.test('[G01] 动态段空串时字节稳定；不热改工具描述', async () => {
    const m = baseManifest({
      name: 'g1_flow',
      steps: [{ do: { action: 'click', find: '按钮甲' } }, { do: { action: 'click', find: '{{anchor}}' } }],
      params: { type: 'object', properties: { anchor: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['anchor'], additionalProperties: false },
      example: { anchor: '按钮乙' },
      description: '点击指定两个按钮完成录入；当需要按顺序点两个已知按钮时用；不提交表单',
    });
    const env = await makeGEnv({ manifest: m });
    try {
      const dyn = env.host.sections.find((s) => s.name === 'dsh-lens-flows');
      assert.ok(dyn && dyn.order === 123);
      const ctxArg = { agent: { session: { id: 's_g01' } }, sessionId: 's_g01', workspace: env.ws };
      assert.equal(dyn.text(ctxArg), '', '无候选/无刚停用时动态段为空串');
      const p1 = buildPromptFromSections(env.host, ctxArg);
      const p2 = buildPromptFromSections(env.host, ctxArg);
      assert.equal(p1, p2, '① 两次完整 prompt 字节全等');

      const toolsBefore = toolSnapshot(env.host);
      const descBefore = env.host.tools.get('lens_flow_g1_flow').description;
      assert.ok(descBefore.endsWith('[流程 v1]') && !descBefore.includes('｜'), '非外发轻标 [流程 v1]');

      // ② 调一次成功（runs/ok 递增、last_used_at 更新）
      const r1 = await env.host.callTool('lens_flow_g1_flow', { anchor: '按钮乙' }, 's_g01');
      assert.equal(r1.ok, true, JSON.stringify(r1));
      const row1 = readLedgerValidated(env.home, env.wsKey).flows.g1_flow;
      assert.equal(row1.runs, 1);
      assert.equal(row1.ok, 1);
      assert.ok(row1.last_used_at && row1.last_used_at > row1.installed_at, 'last_used_at 更新');
      assert.equal(toolSnapshot(env.host), toolsBefore, '② 运行成功后工具定义不变');
      assert.ok(typeof r1.footer === 'string' && r1.footer.includes('累计 1') && r1.footer.includes('成功 1'), `页脚文本随运行变化：${r1.footer}`);
      const rendered1 = env.host.tools.get('lens_flow_g1_flow').output.render({ anchor: '按钮乙' }, r1);
      assert.ok(rendered1.map((b) => b.text ?? '').join('\n').includes(r1.footer), 'render 含页脚');
      const descAfter1 = env.host.tools.get('lens_flow_g1_flow').description;
      assert.ok(!descAfter1.includes('累计') && !descAfter1.includes('成功') && !descAfter1.includes('连败'));

      // ③ 再调一次失败（用不同参数避开成功去重窗口）后同样比对
      const r2 = await env.host.callTool('lens_flow_g1_flow', { anchor: 'F_G_FAIL_ANCHOR' }, 's_g01');
      assert.equal(r2.ok, false, JSON.stringify(r2));
      assert.equal(toolSnapshot(env.host), toolsBefore, '③ 失败后工具定义仍不变');
      assert.equal(env.host.tools.get('lens_flow_g1_flow').description, descBefore);
      assert.equal(dyn.text(ctxArg), '', '动态段仍为空串（仅 1 次失败未达自动停用）');
      assert.equal(buildPromptFromSections(env.host, ctxArg), p1, '运行与失败后完整 prompt 仍字节全等');
    } finally {
      env.close();
    }
  });

  suite.test('[G02] compact 下 lens_flow 与 flow 工具仍在', async () => {
    const m1 = baseManifest({ name: 'g2_one' });
    const m2 = baseManifest({ name: 'g2_two', steps: [{ do: { action: 'click', find: '保存' } }, { do: { action: 'click', find: '确定' } }] });
    const envNormal = await makeGEnv({ manifest: m1 });
    const envCompact = await makeGEnv({ manifest: m1, cfg: { compactTools: true } });
    try {
      // 两边都注册第二个 flow（seed 后直接 sync）
      for (const e of [envNormal, envCompact]) {
        await seedApprovedFlow({ home: e.home, workspace: e.ws, manifest: m2 });
        e.manager.syncNow(null, e.ws);
      }

      for (const e of [envNormal, envCompact]) {
        assert.equal(e.host.tools.has('lens_flow'), true);
        assert.equal(e.host.tools.has('lens_flow_g2_one'), true);
        assert.equal(e.host.tools.has('lens_flow_g2_two'), true);
      }

      const cmpCompact = await envCompact.host.callTool('lens_flow', { action: 'status' }, 's_g02');
      assert.equal(cmpCompact.ok, true, JSON.stringify(cmpCompact));
      const runCompact = await envCompact.host.callTool('lens_flow_g2_one', { text: '你好' }, 's_g02');
      assert.equal(runCompact.ok, true, JSON.stringify(runCompact));

      // compact prompt 含 88 字句与 lens_flow / lens_flow_
      const usageCompact = envCompact.host.sections.find((s) => s.name === 'dsh-lens-usage');
      assert.ok(usageCompact && typeof usageCompact.text === 'string');
      assert.equal(usageCompact.text, COMPACT_USAGE_TEXT);
      assert.ok(usageCompact.text.includes('lens_flow') && usageCompact.text.includes('lens_flow_'));
      assert.ok(usageCompact.text.includes(S88), 'compact prompt 与完整版同步 88 字句');
      assert.ok(USAGE_TEXT.includes(S88));

      // 工具 definition 与常规模式深相等
      for (const name of ['lens_flow', 'lens_flow_g2_one', 'lens_flow_g2_two']) {
        const a = envNormal.host.tools.get(name);
        const b = envCompact.host.tools.get(name);
        assert.equal(b.description, a.description, `${name} description 不被 compact 裁剪改写`);
        assert.deepEqual(b.parameters, a.parameters, `${name} parameters 不被 compact 裁剪改写`);
        assert.equal(b.timeoutMs, a.timeoutMs);
      }
    } finally {
      envNormal.close();
      envCompact.close();
    }
  });

  suite.test('[G03] prompt 第 13 条为指定 88 字句；lens_flow 工具描述为 195 字符版（完整与 compact 同步）', async () => {
    assert.equal(Array.from(S88).length, 88, '88 字句码点数恰 88');
    assert.equal(FLOW_PROMPT_SENTENCE, S88, 'flows.js 常量与定稿逐字符相等');
    assert.equal(Array.from(FLOW_TOOL_DESCRIPTION).length, 195, `lens_flow 描述恰 195 字符（实际 ${Array.from(FLOW_TOOL_DESCRIPTION).length}）`);
    assert.equal(FLOW_TOOL_DESCRIPTION, DESC195, '与定稿 §6.4 195 字符版逐字符全等');

    // 行级比对：USAGE_TEXT 第 13 条末尾追加 S88，其余行不变；COMPACT_USAGE_TEXT 放权层条末尾追加 S88，其余行不变
    const line13 = USAGE_TEXT.split('\n').find((l) => l.startsWith('13. '));
    assert.ok(line13 && line13.includes(S88) && line13.endsWith(S88));
    for (const sub of ['重复多步流程（≥2 步、还会再做）', 'lens_flow', 'lens_flow_', 'draft→test→install', '失败即停不重试', '用进废退']) {
      assert.ok(line13.includes(sub), `第 13 条含 ${sub}`);
    }
    const compactLine = COMPACT_USAGE_TEXT.split('\n').find((l) => l.includes('放权层（软规则）'));
    assert.ok(compactLine && compactLine.endsWith(S88));

    // 工具实注册 description 与常量一致，无被否决的禁止式措辞
    const home = freshDir('g03-home');
    const ws = freshDir('g03-ws');
    const host = createMockHost({ workspaceDir: ws });
    const handle = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge: makeStubBridge(), logger: makeSilentLogger() });
    try {
      const def = host.tools.get('lens_flow');
      assert.equal(def.description, DESC195);
      assert.ok(Array.from(def.description).length <= 200);
      assert.ok(!def.description.includes('禁止') && !def.description.includes('不许'));
      assert.ok(!line13.includes('禁止') && !line13.includes('不许'));
    } finally {
      handle.manager.dispose();
      host.dispose();
      host.cleanup();
    }
  });

  suite.test('[G04] 既有 4 套测试全绿 + package.json 接线', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.scripts.test.includes('flows.test.mjs'), 'package.json test 脚本含 flows.test.mjs');
    assert.equal(pkg.version, '1.14.0', '版本号保持 1.14.0 不改');

    assert.ok(PROTECTED_TOOL_NAMES.includes('lens_flow') && isProtectedToolName('lens_flow'));

    // lens_toolkit inspect 路径含保护名 lens_flow，且覆盖尝试后管理工具不变
    const home = freshDir('g04-home');
    const ws = freshDir('g04-ws');
    const host = createMockHost({ workspaceDir: ws });
    const tk = installToolkit(host.ctx, { config: normalizeConfig({ home, toolkitEnabled: true }) });
    const flows = installFlows(host.ctx, { config: normalizeConfig({ home, flowsEnabled: true }), home, bridge: makeStubBridge(), logger: makeSilentLogger() });
    try {
      const mgmtBefore = host.tools.get('lens_flow');
      const rInsp = await host.callTool('lens_toolkit', { action: 'status' }, 's_g04');
      const val = rInsp && typeof rInsp === 'object' ? (rInsp.ok !== undefined || rInsp.protected_tools ? rInsp : rInsp.value) : rInsp;
      assert.ok(val?.blacklist && Array.isArray(val.blacklist.protected_tools) && val.blacklist.protected_tools.includes('lens_flow'), 'lens_toolkit inspect/status 含保护名 lens_flow');
      fs.mkdirSync(path.join(ws, '.lens', 'tools'), { recursive: true });
      fs.writeFileSync(path.join(ws, '.lens', 'tools', 'lens_flow.json'), JSON.stringify({
        name: 'lens_flow', description: '试图覆盖管理工具的工作区工具', command: 'echo should_not_overwrite',
      }), 'utf8');
      const rReload = await host.callTool('lens_toolkit', { action: 'reload' }, 's_g04');
      assert.ok(rReload, 'reload 返回');
      assert.equal(host.tools.get('lens_flow'), mgmtBefore, '覆盖尝试后管理工具引用与定义未变');
    } finally {
      flows.manager.dispose();
      tk.dispose();
      host.dispose();
      host.cleanup();
    }

    // 84 例 ID 计数核对（注册阶段已全部完成）
    const ids = suite.tests.map((t) => /^\[([A-H]\d{2})\]/.exec(t.name)?.[1]).filter(Boolean);
    assert.equal(ids.length, 84, `84 个 [A-H] 编号用例，实际 ${ids.length}`);
    assert.equal(new Set(ids).size, 84, '84 个 ID 不重复');

    // spawn 既有 4 套测试（绝不 spawn flows.test.mjs 自身或 npm test，防递归）
    for (const f of ['test/harness.test.mjs', 'test/hotkeys.test.mjs', 'test/plugin.test.mjs', 'test/toolkits.test.mjs']) {
      const r = spawnSync(process.execPath, [f], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 150_000, maxBuffer: 32 * 1024 * 1024 });
      assert.equal(r.status, 0, `${f} exit=${r.status} stderr=${String(r.stderr).slice(0, 400)}\nstdout tail=${String(r.stdout).slice(-600)}`);
      assert.ok(String(r.stdout).includes('fail=0'), `${f} 输出含 fail=0`);
    }
  }, { timeout: 0 });
}
