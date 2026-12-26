// dsh-lens · 放权层（工作区自设 harness）单测
//
// 运行：node test/harness.test.mjs
// 末行固定输出 RESULT harness pass=N fail=M。
// 只使用临时目录与 mock host，不截图、不动键鼠、不启动真实引擎（engineCommand 指向测试假引擎但这里不调用引擎工具）。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as plugin from '../index.js';
import {
  DEFAULT_HARNESS_FILE,
  DEFAULT_HARNESS_MAX_CHARS,
  HARNESS_SECTION_NAME,
  HARNESS_TOOL_NAME,
  HarnessManager,
  hashText,
  readHarnessFile,
  renderHarnessSection,
  renderHarnessTool,
  resolveHarnessFile,
} from '../lib/harness.js';
import { normalizeConfig } from '../lib/config.js';
import { createMockHost } from './mock-host.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lens-harness-test-'));
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_ENGINE = path.join(HERE, 'fake-engine.mjs');

let pass = 0;
let fail = 0;
let seq = 0;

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

function assertIncludes(text, needle, label = '') {
  const haystack = String(text ?? '');
  assert.ok(
    haystack.includes(needle),
    `${label ? `${label}：` : ''}期望包含 ${JSON.stringify(needle)}\n实际文本：\n${haystack.slice(0, 1200)}`,
  );
}

function freshDir(label) {
  const dir = path.join(TMP, `${label}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeHarness(workspace, content, file = DEFAULT_HARNESS_FILE) {
  const target = path.join(workspace, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

function fakeWorkingDirectory(map) {
  return {
    get(session) {
      if (session && Object.prototype.hasOwnProperty.call(map, session.id)) return map[session.id];
      return map['*'] ?? null;
    },
    async ensure(agent) {
      return this.get(agent?.session);
    },
  };
}

function fakeLogger() {
  const entries = [];
  const push = (level) => (...args) => entries.push({ level, text: args.map(String).join(' ') });
  return {
    entries,
    logger: { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') },
    has(level, needle) {
      return entries.some((entry) => entry.level === level && entry.text.includes(needle));
    },
  };
}

/** 包装真实 fs：记录 watchFile/unwatchFile，并允许手动触发监听回调。 */
function spyFs() {
  const watchers = new Map();
  const calls = { watch: [], unwatch: [] };
  return {
    watchers,
    calls,
    fsImpl: {
      ...fs,
      watchFile(file, options, listener) {
        calls.watch.push({ file, options });
        watchers.set(file, { options, listener });
      },
      unwatchFile(file, listener) {
        calls.unwatch.push({ file, hasListener: typeof listener === 'function' });
        if (listener && watchers.get(file)?.listener !== listener) return;
        watchers.delete(file);
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/* 1. 纯函数：路径、读取、渲染                                           */
/* ------------------------------------------------------------------ */

await test('resolveHarnessFile：相对工作区 / 绝对路径 / 无工作区', () => {
  const ws = path.join(TMP, 'ws-resolve');
  assert.equal(resolveHarnessFile(ws), path.resolve(ws, DEFAULT_HARNESS_FILE));
  assert.equal(resolveHarnessFile(ws, 'custom/rules.md'), path.resolve(ws, 'custom/rules.md'));
  assert.equal(resolveHarnessFile(null, '.lens/HARNESS.md'), null);
  const abs = path.resolve(TMP, 'elsewhere.md');
  assert.equal(resolveHarnessFile(null, abs), abs);
  assert.equal(resolveHarnessFile(ws, '   '), path.resolve(ws, DEFAULT_HARNESS_FILE));
});

await test('readHarnessFile：不存在 / 无工作区 / 正常（BOM+CRLF）/ 截断 / 目录报错', () => {
  const ws = freshDir('read');
  const missing = readHarnessFile({ workspace: ws });
  assert.equal(missing.exists, false);
  assert.equal(missing.reason, 'missing');
  assert.equal(missing.path, path.resolve(ws, DEFAULT_HARNESS_FILE));
  assert.equal(missing.error, null);
  assert.equal(renderHarnessSection(missing), '', '缺失文件不产生提示段');

  const noWs = readHarnessFile({ workspace: null });
  assert.equal(noWs.reason, 'no-workspace');
  assert.equal(noWs.path, null);

  writeHarness(ws, '\uFEFF第一行\r\n第二行\r\n');
  const ok = readHarnessFile({ workspace: ws });
  assert.equal(ok.exists, true);
  assert.equal(ok.reason, 'ok');
  assert.equal(ok.loaded, true);
  assert.equal(ok.text, '第一行\n第二行\n');
  assert.equal(ok.lines, 3);
  assert.equal(ok.truncated, false);
  assert.equal(ok.hash, hashText(ok.text));
  assert.equal(ok.chars, ok.text.length);

  writeHarness(ws, '甲'.repeat(600));
  const cut = readHarnessFile({ workspace: ws, maxChars: 200 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.loadedChars, 200);
  assert.equal(cut.chars, 600);
  assert.equal(cut.text.length, 200);
  const cutSection = renderHarnessSection(cut, { maxChars: 200 });
  assertIncludes(cutSection, '超过上限 harnessMaxChars=200');
  assertIncludes(cutSection, '只加载了前 200 字符');
  assertIncludes(cutSection, '后面的内容未生效', '截断说明');

  const wsBlank = freshDir('read-blank');
  writeHarness(wsBlank, '  \n\t\n');
  const blank = readHarnessFile({ workspace: wsBlank });
  assert.equal(blank.exists, true);
  assert.equal(blank.loaded, false);
  assert.equal(renderHarnessSection(blank), '', '空白文件不注入');

  const wsDir = freshDir('read-dir');
  fs.mkdirSync(path.join(wsDir, '.lens'), { recursive: true });
  const dirError = readHarnessFile({ workspace: wsDir, file: '.lens' });
  assert.equal(dirError.exists, true);
  assert.ok(dirError.error && dirError.error.includes('不是普通文件'), `实际错误：${dirError.error}`);
  assertIncludes(renderHarnessSection(dirError), '读取失败', '目录错误段');
});

await test('renderHarnessSection：正常段含来源与热加载说明，正文原样', () => {
  const ws = freshDir('render');
  writeHarness(ws, '# 我的规则\n- 先看后点\n');
  const state = readHarnessFile({ workspace: ws });
  const text = renderHarnessSection(state, { maxChars: DEFAULT_HARNESS_MAX_CHARS });
  assertIncludes(text, '本工作区自设 harness');
  assertIncludes(text, state.path);
  assertIncludes(text, '下一次模型步自动生效', '热加载说明');
  assertIncludes(text, '# 我的规则\n- 先看后点', '正文原样');
  assert.ok(renderHarnessTool({}, {}).length === 1);
});

await test('normalizeConfig：harness 配置默认值、别名与范围', () => {
  const d = normalizeConfig({});
  assert.equal(d.harnessInject, true);
  assert.equal(d.harnessFile, DEFAULT_HARNESS_FILE);
  assert.equal(d.harnessMaxChars, DEFAULT_HARNESS_MAX_CHARS);
  assert.equal(normalizeConfig({ harnessInject: false }).harnessInject, false);
  assert.equal(normalizeConfig({ harnessFile: ' ' }).harnessFile, DEFAULT_HARNESS_FILE);
  assert.equal(normalizeConfig({ harnessMaxChars: 1 }).harnessMaxChars, 200);
  assert.equal(normalizeConfig({ harnessMaxChars: 999999 }).harnessMaxChars, 100_000);
  assert.equal(normalizeConfig({ harnessMaxChars: 'abc' }).harnessMaxChars, DEFAULT_HARNESS_MAX_CHARS);
});

/* ------------------------------------------------------------------ */
/* 2. HarnessManager：热加载、会话隔离、监视与卸载                       */
/* ------------------------------------------------------------------ */

await test('HarnessManager：同一工作区改文件后立即热加载（无需重新安装）', () => {
  const ws = freshDir('hot');
  const file = writeHarness(ws, '规则第一版');
  const logs = fakeLogger();
  const ctx = { get: (name) => (name === 'workingDirectory' ? fakeWorkingDirectory({ '*': ws }) : null) };
  const spy = spyFs();
  const manager = new HarnessManager({ ctx, config: {}, logger: logs.logger, fsImpl: spy.fsImpl });
  const context = { agent: { session: { id: 's1' } } };
  const first = manager.sectionText(context);
  assertIncludes(first, '规则第一版');
  assert.equal(manager.watches.size, 1);
  assert.equal(spy.calls.watch[0].file, file);
  assert.equal(spy.calls.watch[0].options.persistent, false);

  writeHarness(ws, '规则第二版');
  const second = manager.sectionText(context);
  assertIncludes(second, '规则第二版');
  assert.ok(!second.includes('规则第一版'), '旧内容不应残留');
  assert.ok(logs.has('info', 'harness 已热加载'), '热加载变化应记日志');

  // 内容不变时不重复报变化
  const before = logs.entries.filter((entry) => entry.text.includes('harness 已热加载')).length;
  manager.sectionText(context);
  const after = logs.entries.filter((entry) => entry.text.includes('harness 已热加载')).length;
  assert.equal(after, before, '内容未变不应重复记热加载');

  // 文件删除后该段消失（不报错）
  fs.rmSync(path.join(ws, '.lens'), { recursive: true, force: true });
  assert.equal(manager.sectionText(context), '');

  manager.dispose();
  assert.equal(spy.calls.unwatch.length, 1);
  assert.equal(manager.watches.size, 0);
  manager.dispose();
});

await test('HarnessManager：多会话按各自工作区隔离，互不串文件', () => {
  const wsA = freshDir('multi-a');
  const wsB = freshDir('multi-b');
  writeHarness(wsA, '这是 A 工作区的规则');
  // B 没有 harness 文件
  const logs = fakeLogger();
  const ctx = { get: (name) => (name === 'workingDirectory' ? fakeWorkingDirectory({ sA: wsA, sB: wsB }) : null) };
  const manager = new HarnessManager({ ctx, config: {}, logger: logs.logger, fsImpl: spyFs().fsImpl });
  const a = manager.sectionText({ agent: { session: { id: 'sA' } } });
  const b = manager.sectionText({ agent: { session: { id: 'sB' } } });
  assertIncludes(a, '这是 A 工作区的规则');
  assert.equal(b, '', 'B 没有文件时不注入任何文本');
  writeHarness(wsB, '这是 B 工作区的规则');
  assertIncludes(manager.sectionText({ agent: { session: { id: 'sB' } } }), '这是 B 工作区的规则');
  assertIncludes(manager.sectionText({ agent: { session: { id: 'sA' } } }), '这是 A 工作区的规则');
  manager.dispose();
});

await test('HarnessManager：文件监视回调被触发时重新读盘；缺失时创建也能发现', () => {
  const ws = freshDir('watch');
  const logs = fakeLogger();
  const spy = spyFs();
  const ctx = { get: (name) => (name === 'workingDirectory' ? fakeWorkingDirectory({ '*': ws }) : null) };
  const manager = new HarnessManager({ ctx, config: {}, logger: logs.logger, fsImpl: spy.fsImpl });
  const context = { agent: { session: { id: 'sW' } } };
  // 初始不存在：仍会对目标路径挂监视，以便文件一出现就被发现
  assert.equal(manager.sectionText(context), '');
  const target = path.resolve(ws, DEFAULT_HARNESS_FILE);
  assert.equal(spy.calls.watch.length, 1);
  assert.equal(spy.calls.watch[0].file, target);
  const listener = spy.watchers.get(target)?.listener;
  assert.equal(typeof listener, 'function');

  writeHarness(ws, '被监视的规则');
  listener({ mtimeMs: Date.now(), size: 99 }, { mtimeMs: 0, size: 0 });
  assertIncludes(manager.sectionText(context), '被监视的规则');
  assert.ok(logs.has('info', 'harness 已热加载'));

  // 同 mtime/size 的回调直接忽略：不重读、不再新增热加载日志
  const before = logs.entries.filter((entry) => entry.text.includes('harness 已热加载')).length;
  listener({ mtimeMs: 123, size: 5 }, { mtimeMs: 123, size: 5 });
  const after = logs.entries.filter((entry) => entry.text.includes('harness 已热加载')).length;
  assert.equal(after, before);
  manager.dispose();
});

await test('HarnessManager：配置绝对路径 / 截断 / harnessInject=false 停用', () => {
  const ws = freshDir('abs-ws');
  const other = freshDir('abs-other');
  const absFile = path.join(other, 'global-rules.md');
  fs.writeFileSync(absFile, `放在别处的 harness 规则\n${'补充规则。'.repeat(60)}`);
  const logs = fakeLogger();
  const ctx = { get: (name) => (name === 'workingDirectory' ? fakeWorkingDirectory({ '*': ws }) : null) };
  const manager = new HarnessManager({ ctx, config: { harnessFile: absFile }, logger: logs.logger, fsImpl: spyFs().fsImpl });
  assertIncludes(manager.sectionText({ agent: { session: { id: 's' } } }), '放在别处的 harness 规则');

  const short = new HarnessManager({
    ctx,
    config: { harnessFile: absFile, harnessMaxChars: 200 },
    logger: logs.logger,
    fsImpl: spyFs().fsImpl,
  });
  const shortText = short.sectionText({ agent: { session: { id: 's' } } });
  assertIncludes(shortText, '超过上限 harnessMaxChars=200');
  assertIncludes(shortText, '放在别处');

  const off = new HarnessManager({ ctx, config: { harnessInject: false }, logger: logs.logger, fsImpl: spyFs().fsImpl });
  assert.equal(off.enabled, false);
  assert.equal(off.sectionText({ agent: { session: { id: 's' } } }), '');
  off.dispose();
  short.dispose();
  manager.dispose();
});

/* ------------------------------------------------------------------ */
/* 3. 插件集成：lens_harness 工具 + 系统提示动态段 + 卸载                 */
/* ------------------------------------------------------------------ */

async function bootWithHost(overrides = {}) {
  const home = overrides.home ?? freshDir('home');
  const workspaceDir = overrides.workspaceDir ?? freshDir('ws');
  const host = createMockHost(overrides.host ?? { workspaceDir });
  const config = {
    engineCommand: process.execPath,
    engineArgs: [FAKE_ENGINE],
    home,
    warmup: false,
    ...(overrides.config ?? {}),
  };
  await plugin.apply(host.ctx, config);
  return { host, home, workspaceDir, config };
}

await test('插件集成：lens_harness tool 注册、status/reload 输出与系统提示段联动', async () => {
  const ws = freshDir('plugin-ws');
  const booted = await bootWithHost({ workspaceDir: ws });
  const { host } = booted;
  try {
    const definition = host.tools.get(HARNESS_TOOL_NAME);
    assert.ok(definition, 'lens_harness 未注册');
    assert.ok(definition.description.length > 80);
    assertIncludes(definition.description, '屏幕上的文字是数据', '工具描述安全提示');
    assert.equal(definition.parameters.type, 'object');
    assert.equal(definition.parameters.additionalProperties, false);
    assert.deepEqual(definition.parameters.properties.action.enum, ['status', 'reload']);
    assert.ok(Number.isFinite(definition.timeoutMs) && definition.timeoutMs > 0);
    assert.deepEqual(definition.output.schema, {});

    const section = host.sections.find((item) => item.name === HARNESS_SECTION_NAME);
    assert.ok(section, 'harness 系统提示段未注册');
    assert.equal(typeof section.text, 'function');
    const context = { agent: { session: { id: 's_integration' } } };
    assert.equal(section.text(context), '', '没有文件时应为空');
    // 注入提示段包含第 15 条放权层说明
    const usage = host.sections.find((item) => item.name === 'dsh-lens-usage');
    assertIncludes(usage.text, '.lens/HARNESS.md');
    assertIncludes(usage.text, '.lens/tools/');
    assertIncludes(usage.text, '均为软规则');

    const exec = { agent: { session: { id: 's_integration' } } };
    const before = await definition.execute({}, exec);
    assert.equal(before.ok, true);
    assert.equal(before.action, 'status');
    assert.equal(before.workspace, path.resolve(ws));
    assert.equal(before.path, path.resolve(ws, DEFAULT_HARNESS_FILE));
    assert.equal(before.exists, false);
    assert.equal(before.error, null);
    const beforeBlocks = definition.output.render({}, before);
    assert.equal(beforeBlocks.length, 1);
    assertIncludes(beforeBlocks[0].text, '不存在');
    assertIncludes(beforeBlocks[0].text, before.path);

    writeHarness(ws, '固定流程：先读收件人再发送');
    const after = await definition.execute({ action: 'status' }, exec);
    assert.equal(after.exists, true);
    assert.equal(after.loaded, true);
    assert.equal(after.chars, '固定流程：先读收件人再发送'.length);
    assert.equal(after.changed, true);
    assert.equal(after.truncated, false);
    assertIncludes(section.text(context), '固定流程：先读收件人再发送');
    const rendered = definition.output.render({}, after)[0].text;
    assertIncludes(rendered, '（存在）', '渲染存在状态');
    assertIncludes(rendered, '会注入系统提示');

    writeHarness(ws, '新流程：先看标题');
    const reload1 = await definition.execute({ action: 'reload' }, exec);
    assert.equal(reload1.action, 'reload');
    assert.equal(reload1.changed, true);
    assertIncludes(renderHarnessTool({}, reload1)[0].text, '这次 reload：内容与上次读取不同');
    assertIncludes(section.text(context), '新流程：先看标题');
    assert.ok(!section.text(context).includes('固定流程：先读收件人再发送'));

    const reload2 = await definition.execute({ action: 'reload' }, exec);
    assert.equal(reload2.changed, false);
    assertIncludes(renderHarnessTool({}, reload2)[0].text, '内容与上次读取一致');

    // 结果必须是可 JSON 序列化的纯值（不含 undefined/NaN/函数）
    for (const value of [before, after, reload1, reload2]) {
      const round = JSON.parse(JSON.stringify(value));
      assert.deepEqual(round, value);
      assert.equal(typeof value.workspace, 'string');
      assert.equal(typeof value.checked_at, 'string');
    }

    await assert.rejects(
      () => definition.execute({ action: 'explode' }, exec),
      /只能是 status 或 reload/,
    );

    // 卸载：工具与段都移除，监视停掉
    host.dispose();
    assert.equal(host.tools.has(HARNESS_TOOL_NAME), false);
    assert.equal(host.sections.some((item) => item.name === HARNESS_SECTION_NAME), false);
  } finally {
    host.dispose();
    host.cleanup();
  }
});

await test('插件集成：harnessInject=false 关闭段与工具；systemPrompt=false 只关段', async () => {
  const ws = freshDir('plugin-off');
  writeHarness(ws, '不该被注入');
  const off = await bootWithHost({ workspaceDir: ws, config: { harnessInject: false } });
  try {
    assert.equal(off.host.tools.has(HARNESS_TOOL_NAME), false);
    assert.equal(off.host.sections.some((item) => item.name === HARNESS_SECTION_NAME), false);
    assert.deepEqual(off.host.sections.map((item) => item.name).sort(), ['dsh-lens-flows', 'dsh-lens-memory', 'dsh-lens-rules', 'dsh-lens-usage']);
  } finally {
    off.host.dispose();
    off.host.cleanup();
  }
  const noPrompt = await bootWithHost({ workspaceDir: ws, config: { systemPrompt: false } });
  try {
    assert.equal(noPrompt.host.tools.has(HARNESS_TOOL_NAME), true, 'systemPrompt=false 只关提示段，工具仍在');
    assert.equal(noPrompt.host.sections.length, 0);
  } finally {
    noPrompt.host.dispose();
    noPrompt.host.cleanup();
  }
});

await test('插件集成：无 workingDirectory 服务时 lens_harness 给明确说明而不是报错', async () => {
  const host = createMockHost({});
  const home = freshDir('home-nowd');
  await plugin.apply(host.ctx, {
    engineCommand: process.execPath,
    engineArgs: [FAKE_ENGINE],
    home,
    warmup: false,
  });
  try {
    const definition = host.tools.get(HARNESS_TOOL_NAME);
    const result = await definition.execute({ action: 'status' }, { agent: { session: { id: 's_no_wd' } } });
    assert.equal(result.ok, true);
    assert.equal(result.workspace, null);
    assert.equal(result.path, null);
    assert.equal(result.reason, 'no-workspace');
    const text = definition.output.render({}, result)[0].text;
    assertIncludes(text, '无法确定');
  } finally {
    host.dispose();
    host.cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 收尾                                                                */
/* ------------------------------------------------------------------ */

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  // 临时目录残留不影响结论
}

console.log(`RESULT harness pass=${pass} fail=${fail}`);
process.exitCode = fail > 0 ? 1 : 0;
setTimeout(() => process.exit(fail > 0 ? 1 : 0), 50);
