// 附录 B · A 组 静态校验（A01–A14，共 14 例）

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  validateFlow,
  compileFlow,
  minRisk,
  enforceRiskLowerBound,
  canonicalCombo,
  checkKey,
  sha256Hex,
  assembleFlowDescription,
  checkAssembledDescription,
  exampleManifests,
  FLOW_ACTIONS,
} from '../../lib/flowSchema.js';
import { normalizeConfig, resolvePython } from '../../lib/config.js';
import { createMockHost } from '../mock-host.mjs';
import {
  baseManifest,
  externalManifest,
  readOnlyManifest,
  freshDir,
  writeFlowFile,
  importMaybe,
  assertHasErrorAt,
  REPO_ROOT,
} from './harness.mjs';

const clone = (x) => structuredClone(x);

export function registerGroupA(suite) {
  suite.group('A');

  suite.test('[A01] 最小合法清单与 example 双模板过校验', async () => {
    const local = baseManifest();
    const r1 = validateFlow(local);
    assert.equal(r1.ok, true, JSON.stringify(r1.errors));
    assert.deepEqual(r1.errors, []);

    const ro = readOnlyManifest();
    const r2 = validateFlow(ro);
    assert.equal(r2.ok, true, JSON.stringify(r2.errors));
    assert.equal(ro.risk, 'read');
    assert.ok(!ro.scenario.process && ro.scenario.title_contains);

    const tpl = exampleManifests();
    assert.ok(tpl.local_write.scenario.process);
    assert.ok(tpl.external_effect.scenario.process && tpl.external_effect.confirm_mode);
    for (const m of [tpl.local_write, tpl.external_effect]) {
      const r = validateFlow(m);
      assert.equal(r.ok, true, `example 模板未过 validate：${JSON.stringify(r.errors)}`);
      assert.ok(assembleFlowDescription(m).length <= 200);
      assert.ok(assembleFlowDescription(m).length <= 186);
      assert.ok(JSON.stringify(m.example).length <= 60);
    }
    // 紧凑 60 字最大拼装 = 186（在 A14 ⑬ 也测）
    assert.ok(tpl.external_effect.confirm_mode === 'every');

    // 纯静态：不写磁盘、不发任何 bridge 请求
    const ws = freshDir('a01-ws');
    const fpath = writeFlowFile(ws, 'demo.json', local);
    const before = requireFsSnapshot(ws);
    const rAgain = validateFlow(require('node:fs').readFileSync(fpath, 'utf8'));
    assert.equal(rAgain.ok, true);
    assert.deepEqual(requireFsSnapshot(ws), before);

    // P3 接入后联动 lens_flow 管理工具（lib/flows.js 存在时必跑；P0 阶段只跑纯校验）
    const flowsMod = await importMaybe('lib/flows.js');
    if (flowsMod) {
      const host = createMockHost({ workspaceDir: ws });
      try {
        const { installFlows } = flowsMod;
        const handle = installFlows(host.ctx, { config: normalizeConfig({ flowsEnabled: true }), logger: console, bridge: null, hotkeys: null });
        const mgmt = host.tools.get('lens_flow');
        assert.ok(mgmt, 'lens_flow 已注册');
        const exRes = await mgmt.execute({ action: 'example' }, host.execFor('s_a01'));
        assert.equal(exRes.ok, true);
        const rawTexts = [exRes.templates.local_write, exRes.templates.external_effect];
        for (const t of rawTexts) {
          const parsed = typeof t === 'string' ? JSON.parse(t) : t;
          const vr = await mgmt.execute({ action: 'validate', manifest: parsed }, host.execFor('s_a01'));
          assert.equal(vr.ok, true, JSON.stringify(vr));
          assert.ok(vr.summary && vr.summary.steps >= 1);
          assert.ok(typeof vr.summary.assembled_desc_len === 'number' && vr.summary.assembled_desc_len <= 200);
          assert.ok(typeof vr.summary.assembled_desc_preview === 'string' && vr.summary.assembled_desc_preview.length > 0);
        }
        handle.dispose();
      } finally {
        host.dispose();
        host.cleanup();
      }
    }
  });

  suite.test('[A02] 输入闭集与鲁棒性（未知顶层/步骤键拒 + 垃圾输入不抛）', () => {
    for (const [k, v] of [['enabled', false], ['pin', 199406], ['hwnd', 1], ['after', []], ['foreground_required', false]]) {
      const r = validateFlow(baseManifest({ [k]: v }));
      assert.equal(r.ok, false, k);
      assertHasErrorAt(r.errors, k, (e) => e.message.includes('未知键'));
    }
    for (const k of ['after', 'id', 'retry', 'expect_timeout_ms']) {
      const m = baseManifest();
      m.steps[1] = { ...m.steps[1], [k]: k === 'after' ? [] : 1 };
      const r = validateFlow(m);
      assert.equal(r.ok, false, k);
      assertHasErrorAt(r.errors, `steps[1].${k}`, (e) => e.message.includes('未知键'));
    }

    const circular = { name: 'demo' };
    circular.self = circular;
    const protoObj = JSON.parse('{"__proto__":{"polluted":true},"name":"demo"}');
    const deep = { name: 'demo' };
    let cur = deep;
    for (let i = 0; i < 120; i += 1) {
      cur.next = { v: 'x' };
      cur = cur.next;
    }
    const tooBig = baseManifest({ description: '字'.repeat(70000) });
    const bigParams = baseManifest();
    bigParams.params.properties.text.description = 'd'.repeat(17000);
    bigParams.example = { text: 'hi' };
    const bomText = `﻿${JSON.stringify(baseManifest())}`;

    const garbageInputs = [
      '{bad', 'null', '[]', '42', '"str"', null, undefined, [], 42, 'str', true, {},
      deep, circular, protoObj, tooBig, bigParams,
    ];
    for (const g of garbageInputs) {
      let r;
      assert.doesNotThrow(() => { r = validateFlow(g); }, 'validateFlow 永不抛');
      assert.equal(r.ok, false, `应拒绝垃圾输入：${typeof g}`);
      assert.ok(Array.isArray(r.errors) && r.errors.length >= 1);
      for (const e of r.errors) {
        assert.equal(typeof e.path, 'string');
        assert.equal(typeof e.message, 'string');
        assert.ok('hint' in e);
      }
    }
    // 超深嵌套永不抛（即使递归结构本身很深）
    let veryDeep = {};
    let dCur = veryDeep;
    for (let i = 0; i < 3000; i += 1) {
      dCur.a = {};
      dCur = dCur.a;
    }
    assert.doesNotThrow(() => validateFlow(veryDeep));
    assert.equal(validateFlow(veryDeep).ok, false);

    // >64 KB 与 >16 KB 各自明确报体积
    const rBig = validateFlow(tooBig);
    assert.ok(rBig.errors.some((e) => e.message.includes('>64 KB') || e.message.includes('64 KB')), JSON.stringify(rBig.errors));
    const rBigP = validateFlow(bigParams);
    assert.ok(rBigP.errors.some((e) => e.path === 'params' && (e.message.includes('>16 KB') || e.message.includes('16 KB'))), JSON.stringify(rBigP.errors));

    // BOM 合法 JSON 正常通过
    const rBom = validateFlow(bomText);
    assert.equal(rBom.ok, true, JSON.stringify(rBom.errors));

    // 路径精确到 steps[2].do.find 形态
    const mPath = baseManifest({ steps: [
      { do: { action: 'click', find: 'a' } },
      { do: { action: 'click', find: 'b' } },
      { do: { action: 'click', find: '' } },
    ] });
    assertHasErrorAt(validateFlow(mPath).errors, 'steps[2].do.find');
  });

  suite.test('[A03] 禁用目标/动作字段报错并给改写', () => {
    const forbiddenOnClick = {
      x: 10, y: 20, ix: 1, iy: 2, mark: 3, anchor: 'a1',
      image: { box: { x: 1, y: 1, w: 2, h: 2 } },
      near: { text: 'x' }, match_index: 1, match_text: 'x',
    };
    for (const [k, v] of Object.entries(forbiddenOnClick)) {
      const m = baseManifest({ steps: [{ do: { action: 'click', find: '按钮', [k]: v } }] });
      const r = validateFlow(m);
      assert.equal(r.ok, false, k);
      assertHasErrorAt(r.errors, `steps[0].do.${k}`, (e) =>
        e.message.includes('不支持') && (e.hint + e.message).includes('find 文字锚点'));
    }
    for (const badAction of ['move', 'drag']) {
      const m = baseManifest({ steps: [{ do: { action: badAction, from: { find: 'a' }, to: { find: 'b' } } }] });
      const r = validateFlow(m);
      assert.equal(r.ok, false);
      assertHasErrorAt(r.errors, 'steps[0].do.action', (e) => e.code === 'E_DO' && e.message.includes('不支持'));
    }
    assertHasErrorAt(validateFlow(baseManifest({ steps: [{ do: { action: 'scroll' } }] })).errors, 'steps[0].do.find', (e) => (e.message + e.hint).includes('scroll 必须带 find'));
    for (const amount of [-5, 0, 101]) {
      const r = validateFlow(baseManifest({ steps: [{ do: { action: 'scroll', find: '列表', amount } }] }));
      assert.equal(r.ok, false);
      assertHasErrorAt(r.errors, 'steps[0].do.amount');
    }
    assertHasErrorAt(validateFlow(baseManifest({ steps: [{ do: { action: 'scroll', find: '列表', direction: 'left' } }] })).errors, 'steps[0].do.direction');

    const pos = validateFlow(baseManifest({ steps: [{ do: { action: 'scroll', find: '列表', amount: 3, direction: 'up' } }] }));
    assert.equal(pos.ok, true, JSON.stringify(pos.errors));
    assert.deepEqual([...FLOW_ACTIONS].sort(), ['click', 'double_click', 'key', 'right_click', 'scroll', 'type'].sort());
  });

  suite.test('[A04] type 禁 submit/目标字段与 key 静态热键拒绝（含 key 归一化与 Py/JS parity）', () => {
    assertHasErrorAt(validateFlow(baseManifest({ steps: [{ do: { action: 'type', text: 'hi', submit: true } }] })).errors,
      'steps[0].do.submit', (e) => (e.message + e.hint).includes('type 禁 submit') && (e.message + e.hint).includes('发送必须拆为独立 key 或 click 步'));
    for (const extra of [{ x: 1, y: 2 }, { find: '输入框' }, { mark: 2 }, { click: {} }, { target: 'x' }, { pace: 'swift' }, { cps: 100 }]) {
      const r = validateFlow(baseManifest({ steps: [{ do: { action: 'type', text: 'hi', ...extra } }] }));
      assert.equal(r.ok, false, JSON.stringify(extra));
      for (const p of Object.keys(extra)) assertHasErrorAt(r.errors, `steps[0].do.${p}`);
    }

    for (const k of ['ctrl', 'shift', 'alt', 'win']) {
      const r = validateFlow(externalManifest({ steps: [{ do: { action: 'key', key: k } }] }));
      assert.equal(r.ok, false, k);
      assertHasErrorAt(r.errors, 'steps[0].do.key', (e) => (e.message + e.hint).includes('裸修饰键'));
    }
    for (const k of ['win+r', 'win+l', 'win+x', 'win+i', 'alt+f4', 'ctrl+esc', 'ctrl+shift+esc', 'ctrl+shift+enter', 'ctrl+alt+del', 'control+shift+esc', 'super+r', 'menu+f4', 'control+alt+del']) {
      const r = validateFlow(externalManifest({ steps: [{ do: { action: 'key', key: k } }] }));
      assert.equal(r.ok, false, k);
      assertHasErrorAt(r.errors, 'steps[0].do.key', (e) => (e.message + e.hint).includes('黑名单'));
    }
    for (const k of ['', '+', 'ctrl++', 'ctrl+', 'ctrl+alt', '   ', 'control', 'meta', 'super', `${'a'.repeat(41)}`, 'a+b']) {
      const r = validateFlow(baseManifest({ steps: [{ do: { action: 'key', key: k } }] }));
      assert.equal(r.ok, false, `key=${JSON.stringify(k)}`);
      assertHasErrorAt(r.errors, 'steps[0].do.key');
    }

    const expectedAliases = {
      enter: 'enter', esc: 'esc', tab: 'tab', 'ctrl+a': 'ctrl+a', 'shift+enter': 'shift+enter',
      return: 'enter', escape: 'esc', spacebar: 'space', delete: 'del', arrowup: 'up', pgdn: 'pagedown',
      prtsc: 'printscreen', 'control+a': 'ctrl+a', 'control+tab': 'ctrl+tab',
    };
    for (const [input, expectCombo] of Object.entries(expectedAliases)) {
      const cc = canonicalCombo(input);
      assert.equal(cc.ok, true);
      assert.equal(cc.combo, expectCombo, `canonicalCombo(${input})`);
      const risk = expectCombo.split('+').includes('enter') ? 'external_effect' : 'local_write';
      const r = validateFlow(baseManifest({ risk, steps: [{ do: { action: 'key', key: input } }] }));
      assert.equal(r.ok, true, `${input} 应通过：${JSON.stringify(r.errors)}`);
    }

    // Py/JS parity：同一组用例在 Python guard.canonical_combo / Policy.check_key 与 JS 完全一致
    const parityCases = [
      '', ' ', '+', '++', 'ctrl++', 'ctrl+', 'ctrl+alt', 'ctrl', 'shift', 'alt', 'win', 'control', 'meta', 'super', 'menu',
      'win+r', 'win+l', 'win+x', 'win+i', 'alt+f4', 'ctrl+esc', 'ctrl+shift+esc', 'ctrl+shift+enter', 'ctrl+alt+del',
      'control+shift+esc', 'super+r', 'menu+f4', 'control+alt+del', 'shift+win+r', 'Win + R', 'Control+Shift+Escape',
      'enter', 'return', 'shift+enter', 'ctrl+enter', 'shift+return', 'control+enter', 'escape', 'spacebar', 'delete',
      'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'pgdn', 'pgup', 'prtsc', 'ctrl+a', 'control+a', 'control+tab',
      'tab', 'esc', 'a', 'A', '0', 'f1', 'f24', 'f25', 'backspace', 'ctrl+v', 'CTRL+ALT+DEL', 'Alt+F4', 'ctrl+ALT+f4',
      'shift+CONTROL+Enter', 'Menu + Escape', 'Cmd+R', 'Super+Shift+R', 'Ctl+A', 'LWin+R', 'RWin+L',
    ];
    const py = resolvePython(normalizeConfig({}));
    const pyScript = [
      'import sys, json',
      `sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'engine'))})`,
      'import guard',
      'pol = guard.Policy(guard.DEFAULT_POLICY)',
      'cases = json.loads(sys.argv[1])',
      'out = []',
      'for c in cases:',
      '    canon = guard.canonical_combo(c)',
      '    res = pol.check_key(c)',
      '    out.append({"canon": canon, "guardOk": res is None})',
      'print(json.dumps(out, ensure_ascii=False))',
    ].join('\n');
    const r = spawnSync(py, ['-c', pyScript, JSON.stringify(parityCases)], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', CU_LENS_HOME: freshDir('a04-pyhome') },
    });
    assert.equal(r.status, 0, `Python guard 对照脚本失败：${r.stderr}`);
    const pyOut = JSON.parse(r.stdout.trim());
    assert.equal(pyOut.length, parityCases.length);
    parityCases.forEach((c, i) => {
      const cc = canonicalCombo(c);
      const ck = checkKey(c, { flowWinBan: false });
      assert.equal(cc.ok ? cc.combo : '', pyOut[i].canon, `canonical 不一致：${c}`);
      assert.equal(ck.ok, pyOut[i].guardOk, `check_key 不一致：${c}`);
    });
    // 流程层额外禁任何含 win 组合（win+e 在 guard 默认黑名单外，但 flow 静态拒）
    assert.equal(checkKey('win+e').ok, false);
    assert.equal(checkKey('win+e', { flowWinBan: false }).ok, true);
  });

  suite.test('[A05] risk 下界：key 主键 enter（含别名/组合归一）与 read 规则', () => {
    for (const k of ['enter', 'shift+enter', 'ctrl+enter', 'return', 'shift+return', 'control+enter']) {
      const r = validateFlow(baseManifest({ risk: 'local_write', steps: [{ do: { action: 'key', key: k } }] }));
      assert.equal(r.ok, false, k);
      assertHasErrorAt(r.errors, 'risk', (e) => e.code === 'E_RISK' && e.message.includes('必须 external_effect'));
      assert.ok(!r.errors.some((e) => e.code === 'E_RISK_LOWER'));
      assert.ok(!r.errors.some((e) => e.code === 'E_RISK' && e.path.startsWith('steps[')));
    }
    const rClickRead = validateFlow(baseManifest({ risk: 'read' }));
    assert.equal(rClickRead.ok, false);
    assertHasErrorAt(rClickRead.errors, 'risk', (e) => e.code === 'E_RISK' && e.message.includes('read'));

    const roLow = readOnlyManifest({ risk: 'local_write' });
    const rRoLow = validateFlow(roLow);
    assert.equal(rRoLow.ok, false);
    assertHasErrorAt(rRoLow.errors, 'risk', (e) => e.code === 'E_RISK' && e.message.includes('read'));
    assert.equal(validateFlow(readOnlyManifest({ risk: 'read' })).ok, true);

    assert.equal(validateFlow(baseManifest({ risk: 'local_write', steps: [{ do: { action: 'click', find: '保存' } }] })).ok, true);
    assert.equal(validateFlow(baseManifest({ risk: 'external_effect', steps: [{ do: { action: 'click', find: '保存' } }] })).ok, true);

    assertHasErrorAt(validateFlow(baseManifest({ risk: 'local_write', confirm_mode: 'every' })).errors, 'confirm_mode');
    assertHasErrorAt(validateFlow(externalManifest({ confirm_mode: 'first_n', confirm_first_n: 11 })).errors, 'confirm_first_n');
    assertHasErrorAt(validateFlow(externalManifest({ confirm_mode: 'every', confirm_first_n: 2 })).errors, 'confirm_first_n');
    assert.equal(validateFlow(externalManifest({ confirm_mode: 'first_n', confirm_first_n: 10 })).ok, true);

    assert.equal(minRisk(readOnlyManifest()), 'read');
    assert.equal(enforceRiskLowerBound(baseManifest({ risk: 'read' })).ok, false);
    assert.equal(sha256Hex('abc').length, 64);
  });

  suite.test('[A06] risk 下界：type 后接 key 或 click 族（click/double_click/right_click）', () => {
    const typeStep = { do: { action: 'type', text: '{{text}}' } };
    for (const after of [
      { action: 'key', key: 'enter' },
      { action: 'key', key: 'esc' },
      { action: 'click', find: '发送' },
      { action: 'double_click', find: '发送' },
      { action: 'right_click', find: '发送' },
    ]) {
      const r = validateFlow(baseManifest({ risk: 'local_write', steps: [typeStep, { do: after }] }));
      assert.equal(r.ok, false, JSON.stringify(after));
      assertHasErrorAt(r.errors, 'risk', (e) => e.code === 'E_RISK');
      if (after.action !== 'key' || after.key === 'enter') {
        // R-b 或 R-c：enter 先命中 R-b；click 族与非 enter key 命中 R-c 措辞
        if (after.action !== 'key') {
          assertHasErrorAt(r.errors, 'risk', (e) => e.message.includes('存在 type 步且其后出现任意 key 或 click 族步（click/double_click/right_click）'));
        }
      }
    }
    // ④ type + when 分支内 click → local_write 仍报错（结构规则不看 when）
    const rWhen = validateFlow(baseManifest({
      risk: 'local_write',
      params: {
        type: 'object',
        properties: { text: { type: 'string' }, b: { type: 'boolean' } },
        required: ['text', 'b'],
        additionalProperties: false,
      },
      example: { text: 'x', b: true },
      steps: [typeStep, { when: { param: 'b', equals: true }, do: { action: 'click', find: '发送' } }],
    }));
    assert.equal(rWhen.ok, false);
    assertHasErrorAt(rWhen.errors, 'risk', (e) => e.code === 'E_RISK' && e.message.includes('存在 type 步且其后出现任意 key 或 click 族步（click/double_click/right_click）'));

    // ③ [click]+[type] local_write 过；⑤ [type]+纯等待 local_write 过
    assert.equal(validateFlow(baseManifest({
      steps: [{ do: { action: 'click', find: '框' } }, { do: { action: 'type', text: '{{text}}' } }],
    })).ok, true);
    assert.equal(validateFlow(baseManifest({
      steps: [{ do: { action: 'type', text: '{{text}}' } }, { expect: { text: '完成' }, expect_ms: 1000 }],
    })).ok, true);

    // ⑥ key enter 之后仍有无条件 do → 通过但 warnings 含提示
    const m6 = externalManifest({
      risk: 'external_effect',
      steps: [{ do: { action: 'key', key: 'enter' } }, { do: { action: 'click', find: '确定' } }],
    });
    const r6 = validateFlow(m6);
    assert.equal(r6.ok, true, JSON.stringify(r6.errors));
    assert.ok(r6.warnings.some((w) => w.code === 'W_ENTER_THEN_DO' || w.message.includes('enter')));

    // ⑦ key enter 之后仅 when 分支的另一发送步 → 无该 warning
    const m7 = externalManifest({
      risk: 'external_effect',
      params: {
        type: 'object',
        properties: { text: { type: 'string' }, useBtn: { type: 'boolean' } },
        required: ['text', 'useBtn'],
        additionalProperties: false,
      },
      example: { text: 'a', useBtn: false },
      steps: [
        { do: { action: 'key', key: 'enter' } },
        { when: { param: 'useBtn', equals: true }, do: { action: 'click', find: '发送' } },
      ],
    });
    const r7 = validateFlow(m7);
    assert.equal(r7.ok, true, JSON.stringify(r7.errors));
    assert.ok(!r7.warnings.some((w) => w.code === 'W_ENTER_THEN_DO'), JSON.stringify(r7.warnings));

    // ⑧ 自愿调高通过
    assert.equal(validateFlow(externalManifest({
      risk: 'external_effect',
      steps: [typeStep, { do: { action: 'click', find: '发送' } }],
    })).ok, true);
  });

  suite.test('[A07] 任何含 do 流程缺 scenario.process 拒', () => {
    for (const risk of ['local_write', 'external_effect']) {
      const r = validateFlow(baseManifest({ risk, scenario: { title_contains: 'CU-LENS TESTBED' } }));
      assert.equal(r.ok, false, risk);
      assertHasErrorAt(r.errors, 'scenario.process', (e) => (e.message + e.hint).includes('process'));
    }
    assert.equal(validateFlow(baseManifest({ scenario: { process: 'fixture_app' } })).ok, true);
    assert.equal(validateFlow(readOnlyManifest({ scenario: { title_contains: 'CU-LENS TESTBED' } })).ok, true);

    for (const badSc of [
      {},
      { process: '' },
      { process: 'x'.repeat(61) },
      { process: '{{p}}' },
      { process: 'a', pid: 1 },
    ]) {
      const r = validateFlow(baseManifest({ scenario: badSc }));
      assert.equal(r.ok, false, JSON.stringify(badSc));
      assert.ok(r.errors.some((e) => e.path === 'scenario' || e.path.startsWith('scenario.')));
    }
    assert.equal(validateFlow(baseManifest({ scenario: { title_contains: '选课', process: 'msedge', class: 'Chrome_WidgetWin_1' } })).ok, true);
  });

  suite.test('[A08] focus_window 报 E_DO（不分风险）', () => {
    for (const risk of ['read', 'local_write', 'external_effect']) {
      const r = validateFlow(baseManifest({ risk, scenario: { process: 'msedge' }, steps: [{ do: { action: 'focus_window', find: '记事本' } }] }));
      assert.equal(r.ok, false, risk);
      assertHasErrorAt(r.errors, 'steps[0].do.action', (e) =>
        e.code === 'E_DO'
        && (e.message + e.hint).includes('DSL 不含 focus_window')
        && (e.message + e.hint).includes('lens_act focus_window')
        && !['bad_args', 'action_failed', 'unsupported'].includes(e.code));
    }
    const rExtra = validateFlow(baseManifest({ steps: [{ do: { action: 'focus_window', mark: 1, x: 3, hwnd: 5 } }] }));
    assert.equal(rExtra.ok, false);
    assert.ok(rExtra.errors.some((e) => e.code === 'E_DO' && e.path === 'steps[0].do.action'));

    const okCtrl = validateFlow(baseManifest({
      steps: [
        { do: { action: 'click', find: '输入框' } },
        { do: { action: 'type', text: '{{text}}' } },
        { do: { action: 'scroll', find: '列表', direction: 'down', amount: 1 } },
      ],
    }));
    assert.equal(okCtrl.ok, true, JSON.stringify(okCtrl.errors));
  });

  suite.test('[A09] expect_ms 边界与纯等待步必填', () => {
    for (const bad of [299, 15001, 300.5, '300', NaN]) {
      const r = validateFlow(baseManifest({ steps: [{ do: { action: 'click', find: '保存' }, expect: { text: '好' }, expect_ms: bad }] }));
      assert.equal(r.ok, false, String(bad));
      assertHasErrorAt(r.errors, 'steps[0].expect_ms');
    }
    for (const good of [300, 15000]) {
      assert.equal(validateFlow(baseManifest({ steps: [{ do: { action: 'click', find: '保存' }, expect: { text: '好' }, expect_ms: good }] })).ok, true);
    }
    assertHasErrorAt(validateFlow(baseManifest({ steps: [{ do: { action: 'click', find: '保存' }, expect_ms: 500 }] })).errors, 'steps[0].expect_ms');
    // 纯等待缺 expect_ms
    assertHasErrorAt(validateFlow(baseManifest({
      steps: [{ do: { action: 'click', find: '保存' } }, { expect: { text: '完成' } }],
    })).errors, 'steps[1].expect_ms');
    assert.equal(validateFlow(baseManifest({
      steps: [{ do: { action: 'click', find: '保存' }, expect: { text: '完成' } }],
    })).ok, true);

    const pureCont = readOnlyManifest({ risk: 'read', steps: [{ expect: { text: '完成' }, expect_ms: 500, on_fail: 'continue' }] });
    assertHasErrorAt(validateFlow(pureCont).errors, 'steps[0].on_fail');
    assertHasErrorAt(validateFlow(externalManifest({ steps: [{ do: { action: 'click', find: '保存' }, on_fail: 'continue' }] })).errors, 'steps[0].on_fail');
    assert.equal(validateFlow(baseManifest({ steps: [{ do: { action: 'click', find: '保存' }, on_fail: 'continue' }] })).ok, true);
    assertHasErrorAt(validateFlow(baseManifest({ steps: [{ do: { action: 'click', find: '保存' }, on_fail: 'skip' }] })).errors, 'steps[0].on_fail');
  });

  suite.test('[A10] 占位符声明、非白名单与非 string 参数拒（模板残留只查模板）', () => {
    // base 默认声明了 text(string)，所以 find:'{{text}}' 合法；未声明名必须拒
    const rUndecl = validateFlow(baseManifest({ steps: [{ do: { action: 'type', text: '{{missing}}' } }] }));
    assertHasErrorAt(rUndecl.errors, 'steps[0].do.text', (e) => e.message.includes('未声明'));

    const p2 = {
      type: 'object',
      properties: { num: { type: 'integer' }, flag: { type: 'boolean' }, text: { type: 'string' } },
      required: ['num', 'flag', 'text'],
      additionalProperties: false,
    };
    assertHasErrorAt(validateFlow(baseManifest({ params: p2, example: { num: 1, flag: true, text: 'a' }, steps: [{ do: { action: 'click', find: '{{num}}' } }] })).errors,
      'steps[0].do.find', (e) => e.message.includes('string'));
    assertHasErrorAt(validateFlow(baseManifest({ params: p2, example: { num: 1, flag: true, text: 'a' }, steps: [{ do: { action: 'type', text: '{{flag}}' } }] })).errors,
      'steps[0].do.text', (e) => e.message.includes('string'));

    for (const bad of ['{{T}}', '{{1x}}', '{{a-b}}', '{{}}', `{{${'a'.repeat(25)}}}`]) {
      const r = validateFlow(baseManifest({ steps: [{ do: { action: 'type', text: bad } }] }));
      assert.equal(r.ok, false, bad);
      assertHasErrorAt(r.errors, 'steps[0].do.text');
    }

    // 非白名单位置（逐一验证 path）
    const nonWlCases = [
      ['do.action', (m) => { m.steps = [{ do: { action: '{{text}}', find: 'x' } }]; }, 'steps[0].do.action'],
      ['do.key', (m) => { m.steps = [{ do: { action: 'key', key: '{{text}}' } }]; }, 'steps[0].do.key'],
      ['do.replace', (m) => { m.steps = [{ do: { action: 'type', text: 'a', replace: '{{text}}' } }]; }, 'steps[0].do.replace'],
      ['do.amount', (m) => { m.steps = [{ do: { action: 'scroll', find: 'x', amount: '{{text}}' } }]; }, 'steps[0].do.amount'],
      ['do.direction', (m) => { m.steps = [{ do: { action: 'scroll', find: 'x', direction: '{{text}}' } }]; }, 'steps[0].do.direction'],
      ['when.param', (m) => { m.steps = [{ when: { param: '{{text}}', equals: 'a' }, do: { action: 'click', find: 'x' } }]; }, 'steps[0].when.param'],
      ['when.equals', (m) => { m.steps = [{ when: { param: 'text', equals: '{{text}}' }, do: { action: 'click', find: 'x' } }]; }, 'steps[0].when.equals'],
      ['when.in', (m) => {
        m.params = { type: 'object', properties: { text: { type: 'string', enum: ['a', '{{text}}'] } }, required: ['text'], additionalProperties: false };
        m.steps = [{ when: { param: 'text', in: ['{{text}}'] }, do: { action: 'click', find: 'x' } }];
      }, 'steps[0].when.in'],
      ['when.window.process', (m) => { m.steps = [{ when: { window: { process: '{{text}}' } }, do: { action: 'click', find: 'x' } }]; }, 'steps[0].when.window.process'],
      ['when.window.class', (m) => { m.steps = [{ when: { window: { class: '{{text}}' } }, do: { action: 'click', find: 'x' } }]; }, 'steps[0].when.window.class'],
      ['when.foreground.process', (m) => { m.steps = [{ when: { foreground: { process: '{{text}}' } }, do: { action: 'click', find: 'x' } }]; }, 'steps[0].when.foreground.process'],
      ['when.foreground.class', (m) => { m.steps = [{ when: { foreground: { class: '{{text}}' } }, do: { action: 'click', find: 'x' } }]; }, 'steps[0].when.foreground.class'],
      ['when.state', (m) => { m.steps = [{ when: { text: 'a', state: '{{text}}' }, do: { action: 'click', find: 'x' } }]; }, 'steps[0].when.state'],
      ['scenario.process', (m) => { m.scenario = { process: '{{text}}' }; }, 'scenario.process'],
      ['expect_ms', (m) => { m.steps = [{ do: { action: 'click', find: 'x' }, expect: { text: 'a' }, expect_ms: '{{text}}' }]; }, 'steps[0].expect_ms'],
      ['on_fail', (m) => { m.steps = [{ do: { action: 'click', find: 'x' }, on_fail: '{{text}}' }]; }, 'steps[0].on_fail'],
      ['description', (m) => { m.description = '包含{{text}}的描述'; }, 'description'],
      ['example', (m) => { m.example = { text: '{{text}}' }; }, 'example'],
      ['params 内', (m) => { m.params.properties.text.description = '{{text}}'; }, 'params'],
    ];
    for (const [label, mutate, expectedPath] of nonWlCases) {
      const m = baseManifest();
      mutate(m);
      const r = validateFlow(m);
      assert.equal(r.ok, false, `非白名单 ${label} 应拒`);
      assert.ok(r.errors.some((e) => e.path === expectedPath || e.path.startsWith(expectedPath + '.') || e.path.startsWith(expectedPath + '[')),
        `${label} 期望路径 ${expectedPath}，实际：${JSON.stringify(r.errors.map((e) => e.path))}`);
    }

    // 白名单位置全过（C2/C3 title_contains 长度受 matcher ≤60 限制，用短参数名）
    const pWl = {
      type: 'object',
      properties: { text: { type: 'string' }, q: { type: 'string' } },
      required: ['text', 'q'],
      additionalProperties: false,
    };
    const wlManifest = baseManifest({
      risk: 'external_effect',
      params: pWl,
      example: { text: '你好', q: 'a' },
      steps: [
        { do: { action: 'click', find: '{{q}}' } },
        { do: { action: 'scroll', find: '列表{{q}}' } },
        { do: { action: 'type', text: '{{text}}' } },
        { when: { text: '{{text}}' }, do: { action: 'key', key: 'esc' } },
        { when: { window: { title_contains: '{{q}}', process: 'msedge' } }, do: { action: 'click', find: 'a' } },
        { when: { foreground: { title_contains: '{{q}}' } }, do: { action: 'click', find: 'b' } },
        { do: { action: 'click', find: 'c' }, expect: { text: '{{text}}', } },
        { expect: { text_gone: '{{text}}' }, expect_ms: 500 },
        { expect: { window: '{{q}}' }, expect_ms: 500 },
        { expect: { window_gone: '{{q}}' }, expect_ms: 500 },
        { expect: { text: '{{text}}' }, expect_ms: 500 },
      ],
    });
    const rWl = validateFlow(wlManifest);
    assert.equal(rWl.ok, true, JSON.stringify(rWl.errors));
    // 纯等待步 expect 含占位符
    assert.equal(validateFlow(readOnlyManifest({
      params: { type: 'object', properties: { done: { type: 'string' } }, required: ['done'], additionalProperties: false },
      example: { done: '完成' },
      steps: [{ expect: { text: '{{done}}' }, expect_ms: 800 }],
    })).ok, true);

    // ⑦ {{{{ 转义仅白名单
    assert.equal(validateFlow(baseManifest({ steps: [{ do: { action: 'type', text: '{{{{text}}' } }] })).ok, true);
    assert.equal(validateFlow(baseManifest({ steps: [{ do: { action: 'key', key: '{{{{a}}' } }] })).ok, false);
  });

  suite.test('[A11] {{{{ 转义（仅白名单字段）与残留非法 {{（模板残留只查模板；实参按字面）', () => {
    const m1 = baseManifest({ steps: [{ do: { action: 'type', text: '前缀 {{{{ 后缀' } }] });
    assert.equal(validateFlow(m1).ok, true);
    assert.equal(compileFlow(m1, { text: '任意' }).plan.steps[0].payload.text, '前缀 {{ 后缀');

    const m2 = baseManifest({ steps: [{ do: { action: 'type', text: '{{text}} 字面 {{{{x}}' } }] });
    assert.equal(validateFlow(m2).ok, true);
    assert.equal(compileFlow(m2, { text: '正文' }).plan.steps[0].payload.text, '正文 字面 {{x}}');

    // ③ 各白名单字段 {{{{x}} → 字面 {{x}}
    const m3 = baseManifest({
      risk: 'external_effect',
      steps: [
        { when: { text: '{{{{x}}', state: 'appear' }, do: { action: 'type', text: '{{{{x}}' } },
        { do: { action: 'click', find: '{{{{x}}' } },
        { expect: { text: '{{{{x}}' }, expect_ms: 500 },
      ],
    });
    assert.equal(validateFlow(m3).ok, true, JSON.stringify(validateFlow(m3).errors));
    const c3 = compileFlow(m3, { text: 'unused' }).plan;
    assert.equal(c3.steps[0].when.text, '{{x}}');
    assert.equal(c3.steps[0].payload.text, '{{x}}');
    assert.equal(c3.steps[1].payload.find, '{{x}}');
    assert.equal(c3.steps[2].expect.text, '{{x}}');

    // ④ 非法残留拒；孤立 }} 合法
    for (const bad of ['{{text', '{{ text }}', 'a{{1b}}', '{{']) {
      const r = validateFlow(baseManifest({ steps: [{ do: { action: 'type', text: bad } }] }));
      assert.equal(r.ok, false, bad);
      assertHasErrorAt(r.errors, 'steps[0].do.text');
    }
    const mClose = baseManifest({ steps: [{ do: { action: 'type', text: '正常}}文本' } }] });
    assert.equal(validateFlow(mClose).ok, true);
    assert.equal(compileFlow(mClose, { text: 'x' }).plan.steps[0].payload.text, '正常}}文本');

    // ⑤ 非白名单 {{{{x}} 不转义 → 报错
    const nonWlDouble = [
      [(m) => { m.steps = [{ do: { action: '{{{{x}}', find: 'a' } }]; }, 'steps[0].do.action'],
      [(m) => { m.steps = [{ do: { action: 'key', key: '{{{{x}}' } }]; }, 'steps[0].do.key'],
      [(m) => { m.steps = [{ do: { action: 'scroll', find: 'a', amount: '{{{{x}}' } }]; }, 'steps[0].do.amount'],
      [(m) => { m.steps = [{ when: { param: '{{{{x}}', equals: 1 }, do: { action: 'click', find: 'a' } }]; }, 'steps[0].when.param'],
      [(m) => { m.description = '前{{{{x}}后'; }, 'description'],
      [(m) => { m.example = { text: '{{{{x}}' }; }, 'example'],
      [(m) => { m.scenario.process = '{{{{x}}'; }, 'scenario.process'],
    ];
    for (const [fn, p] of nonWlDouble) {
      const m = baseManifest();
      fn(m);
      const r = validateFlow(m);
      assert.equal(r.ok, false, p);
      assert.ok(r.errors.some((e) => e.path === p), `${p} 未报错：${JSON.stringify(r.errors)}`);
    }

    // ⑥ 仅 {{{{ 后接普通文本
    const m6 = baseManifest({ steps: [{ do: { action: 'click', find: '{{{{' } }] });
    assert.equal(validateFlow(m6).ok, true);
    assert.equal(compileFlow(m6, { text: 'x' }).plan.steps[0].payload.find, '{{');

    // ⑦ 实参含 {{x}} 合法、原样字面、不二次展开；$& 等不特殊
    const m7 = baseManifest({ steps: [{ do: { action: 'type', text: '{{text}}' } }] });
    assert.equal(validateFlow(m7).ok, true);
    for (const val of ['A{{x}}B', '{{text}}', '$$&$1$\'x"\\`']) {
      const c = compileFlow(m7, { text: val });
      assert.equal(c.ok, true);
      assert.equal(c.plan.steps[0].payload.text, val);
    }

    // ⑧ 纯等待步 expect 占位符替换
    const m8 = baseManifest({
      params: { type: 'object', properties: { done: { type: 'string' } }, required: ['done'], additionalProperties: false },
      example: { done: '完成' },
      risk: 'read',
      scenario: { title_contains: '选课系统' },
      steps: [{ expect: { text: '{{done}}' }, expect_ms: 500 }],
    });
    const c8 = compileFlow(m8, { done: '已完成' });
    assert.equal(c8.ok, true, JSON.stringify(c8.errors));
    assert.equal(c8.plan.steps[0].kind, 'wait');
    assert.equal(c8.plan.steps[0].payload.text, '已完成');
    assert.equal(c8.plan.steps[0].payload.text_state, 'appear');
  });

  suite.test('[A12] 步数上限与步骤结构闭集', () => {
    const mkSteps = (n) => Array.from({ length: n }, (_, i) => ({ do: { action: 'click', find: `按钮${i + 1}` } }));
    const r13 = validateFlow(baseManifest({ steps: mkSteps(13) }));
    assert.equal(r13.ok, false);
    assertHasErrorAt(r13.errors, 'steps', (e) => e.message.includes('12') && e.message.includes('13'));

    for (const badSteps of [[], undefined, '三步', { 0: { do: { action: 'click', find: 'a' } } }]) {
      const m = baseManifest();
      if (badSteps === undefined) delete m.steps;
      else m.steps = badSteps;
      const r = validateFlow(m);
      assert.equal(r.ok, false);
      assertHasErrorAt(r.errors, 'steps');
    }
    assert.equal(validateFlow(baseManifest({ steps: [{}] })).ok, false);
    const mOnlyWhen = baseManifest({
      params: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'], additionalProperties: false },
      example: { a: 1 },
      steps: [{ when: { param: 'a', equals: 1 } }],
    });
    assert.equal(validateFlow(mOnlyWhen).ok, false);

    assert.equal(validateFlow(baseManifest({ steps: mkSteps(12) })).ok, true);
    assert.equal(validateFlow(baseManifest({ steps: [{ do: { action: 'click', find: 'a' }, expect: { text: 'b' } }] })).ok, true);
    assert.equal(validateFlow(baseManifest({ steps: [{ do: { action: 'click', find: 'a' } }] })).ok, true);
    assert.equal(validateFlow(baseManifest({
      steps: [{ do: { action: 'click', find: 'a' } }, { expect: { text: 'b' }, expect_ms: 600 }],
    })).ok, true);
  });

  suite.test('[A13] params 非全必填/闭集/上限拒', () => {
    const withParams = (p, example = {}) => validateFlow(baseManifest({
      params: p,
      example,
      steps: [{ do: { action: 'click', find: '保存' } }],
    }));

    assertHasErrorAt(withParams({
      type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a'], additionalProperties: false,
    }).errors, 'params.required');

    assertHasErrorAt(withParams({ type: 'object', properties: {} , additionalProperties: false }).errors, 'params.required');
    assertHasErrorAt(withParams({ type: 'object', properties: {}, required: [], additionalProperties: true }).errors, 'params.additionalProperties');
    const pOmitAdd = { type: 'object', properties: {}, required: [] };
    assertHasErrorAt(withParams(pOmitAdd).errors, 'params.additionalProperties');

    const nineProps = {};
    const nineReq = [];
    for (let i = 0; i < 9; i += 1) { nineProps[`p${i}`] = { type: 'string' }; nineReq.push(`p${i}`); }
    assertHasErrorAt(withParams({ type: 'object', properties: nineProps, required: nineReq, additionalProperties: false }).errors, 'params.properties');

    for (const t of ['array', 'object', 'null']) {
      assertHasErrorAt(withParams({
        type: 'object', properties: { a: { type: t } }, required: ['a'], additionalProperties: false,
      }).errors, 'params.properties.a.type');
    }
    for (const [kw, val] of [['pattern', '^a'], ['default', 'a'], ['items', {}], ['oneOf', []], ['minItems', 1]]) {
      assertHasErrorAt(withParams({
        type: 'object', properties: { tag: { type: 'string', [kw]: val } }, required: ['tag'], additionalProperties: false,
      }).errors, `params.properties.tag.${kw}`);
    }

    for (const badEnum of [[], ['a', 1], [1.5], [true]]) {
      assertHasErrorAt(withParams({
        type: 'object', properties: { n: { type: 'integer', enum: badEnum } }, required: ['n'], additionalProperties: false,
      }).errors, 'params.properties.n.enum');
    }
    assertHasErrorAt(withParams({
      type: 'object', properties: { b: { type: 'boolean', enum: [true] } }, required: ['b'], additionalProperties: false,
    }).errors, 'params.properties.b.enum');

    assertHasErrorAt(withParams({
      type: 'object', properties: { s: { type: 'string', minLength: 0 } }, required: ['s'], additionalProperties: false,
    }).errors, 'params.properties.s.minLength');
    assertHasErrorAt(withParams({
      type: 'object', properties: { s: { type: 'string', maxLength: 1001 } }, required: ['s'], additionalProperties: false,
    }).errors, 'params.properties.s.maxLength');
    assertHasErrorAt(withParams({
      type: 'object', properties: { s: { type: 'string', description: 'd'.repeat(81) } }, required: ['s'], additionalProperties: false,
    }).errors, 'params.properties.s.description');
    assertHasErrorAt(withParams({
      type: 'object', properties: { n: { type: 'number', minimum: 10, maximum: 5 } }, required: ['n'], additionalProperties: false,
    }).errors, 'params.properties.n.minimum');

    assertHasErrorAt(withParams({ type: 'array', properties: {}, required: [], additionalProperties: false }).errors, 'params.type');
    assertHasErrorAt(withParams({
      type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'ghost'], additionalProperties: false,
    }).errors, 'params.required');

    // 合法正例
    assert.equal(withParams({
      type: 'object',
      properties: {
        s: { type: 'string', minLength: 1, maxLength: 1000, enum: ['a', 'b'], description: '短说明' },
        n: { type: 'number', minimum: 0.5, maximum: 10 },
        i: { type: 'integer', enum: [1, 2, 3] },
        b: { type: 'boolean' },
      },
      required: ['s', 'n', 'i', 'b'],
      additionalProperties: false,
    }, { s: 'a', n: 1.5, i: 2, b: false }).ok, true);
  });

  suite.test('[A14] 拼装描述与元信息边界（含轻标 R-12；按公式最大 186 字符）', () => {
    assertHasErrorAt(validateFlow(baseManifest({ description: '字'.repeat(120) })).errors, 'description');
    assertHasErrorAt(validateFlow(baseManifest({ description: '[实验] 测试描述' })).errors, 'description');
    assertHasErrorAt(validateFlow(baseManifest({ description: '包含{{text}}的描述' })).errors, 'description');
    for (const d of ['', undefined]) {
      const m = baseManifest();
      if (d === undefined) delete m.description;
      else m.description = d;
      assertHasErrorAt(validateFlow(m).errors, 'description');
    }

    for (const badEx of [{ text: 'ok', extra: 1 }, { text: 123 }, {}, [], 'str', null]) {
      const r = validateFlow(baseManifest({ example: badEx }));
      assert.equal(r.ok, false, JSON.stringify(badEx));
      assert.ok(r.errors.some((e) => e.path === 'example' || e.path.startsWith('example.')));
    }
    // example 紧凑 JSON 61 字
    const ex61 = { text: `${'a'.repeat(53)}` }; // {"text":"..."} = 11 + 53 = 64；精确构造 61 字：
    // JSON.stringify({text:'x'.repeat(n)}) 长度 = 11 + n → n = 50 得 61
    ex61.text = 'a'.repeat(50);
    assert.equal(JSON.stringify(ex61).length, 61);
    assertHasErrorAt(validateFlow(baseManifest({ example: ex61 })).errors, 'example');

    // ⑦ 部件超限负例：description 111、example 61、轻标 13 字
    assertHasErrorAt(validateFlow(baseManifest({ description: '字'.repeat(111) })).errors, 'description');
    assertHasErrorAt(validateFlow(baseManifest({ example: ex61 })).errors, 'example');
    const chkTag = checkAssembledDescription('描述', { a: 1 }, '[流程 v1000｜外发]');
    assert.equal(chkTag.ok, false);
    assert.ok(chkTag.errors.some((e) => e.message.includes('轻标') && e.message.includes('12')));
    const longTagDesc = assembleFlowDescription({ description: 'x'.repeat(195), example: { a: 1 }, version: 1, risk: 'read', tag: 'x'.repeat(14) });
    assert.ok(longTagDesc.length > 200);
    assert.equal(checkAssembledDescription('x'.repeat(195), { a: 1 }, 'x'.repeat(14)).ok, false);

    // ⑧ name 非法
    for (const badName of ['Abc', '1a', '_a', 'a-b', '', 'a'.repeat(25)]) {
      const r = validateFlow(baseManifest({ name: badName }));
      assert.equal(r.ok, false, badName);
      assertHasErrorAt(r.errors, 'name');
    }
    // ⑨ version / timeout_ms 越界
    for (const v of [0, 1000, 1.5, '1']) {
      assertHasErrorAt(validateFlow(baseManifest({ version: v })).errors, 'version');
    }
    for (const t of [9999, 180001, 10000.5]) {
      assertHasErrorAt(validateFlow(baseManifest({ timeout_ms: t })).errors, 'timeout_ms');
    }
    assert.equal(validateFlow(baseManifest({ timeout_ms: 10000, version: 1 })).ok, true);
    assert.equal(baseManifest({}).timeout_ms, 30000);
    assert.equal(validateFlow(baseManifest()).normalized.timeout_ms, 30000);
    assert.equal(validateFlow({ ...baseManifest(), timeout_ms: undefined }).normalized?.timeout_ms ?? 90000, 90000);

    // ⑩ 文件名 ≠ name.json
    const rFile = validateFlow(baseManifest(), { fileName: 'other.json' });
    assert.equal(rFile.ok, false);
    assert.ok(rFile.errors.some((e) => (e.message + e.hint).includes('name.json') || e.message.includes('文件名')));
    assert.equal(validateFlow(baseManifest(), { fileName: 'demo.json' }).ok, true);

    // ⑪ 轻标精确形态
    const dLocal = assembleFlowDescription(baseManifest({ version: 2 }));
    assert.ok(dLocal.endsWith('[流程 v2]'));
    assert.ok(!dLocal.slice(-20).includes('｜'));
    assert.ok(!dLocal.includes('[工作区自造工具]') && !dLocal.includes('[流程工具]'));
    const dExt = assembleFlowDescription(externalManifest({ version: 2 }));
    assert.ok(dExt.endsWith('[流程 v2｜外发]'));

    // ⑫ 不产出非法轻标
    assert.ok(!dLocal.includes('[流程 v2｜local_write]'));
    assert.equal(assembleFlowDescription(baseManifest({ version: 1, risk: 'read' })).endsWith('[流程 v1]'), true);

    // ⑬ 最大拼装正例：description 110 + example 紧凑 60 + 外发轻标 12 → 恰 186 字
    const ex60 = { text: 'x'.repeat(49) }; // {"text":"..."} = 11 + 49 = 60
    assert.equal(JSON.stringify(ex60).length, 60);
    const maxM = externalManifest({
      description: '字'.repeat(110),
      example: ex60,
      version: 999,
      risk: 'external_effect',
      confirm_mode: 'every',
    });
    const rMax = validateFlow(maxM);
    assert.equal(rMax.ok, true, JSON.stringify(rMax.errors));
    const assembledMax = assembleFlowDescription(maxM);
    assert.equal(assembledMax.length, 186);
    assert.ok(assembledMax.endsWith('[流程 v999｜外发]'));
  });
}

function requireFsSnapshot(dir) {
  // 简单文件快照（用于 A01 校验不落盘断言）
  const fsMod = require('node:fs');
  const out = {};
  const walk = (d) => {
    for (const ent of fsMod.readdirSync(d, { withFileTypes: true })) {
      const p = `${d}/${ent.name}`;
      if (ent.isDirectory()) walk(p);
      else out[p] = fsMod.readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
