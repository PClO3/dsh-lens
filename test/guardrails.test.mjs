// dsh-lens · 工程护栏静态自检（红线 / 打包 / 测试配套自包含）
//
// 运行：node test/guardrails.test.mjs
// 末行：RESULT guardrails pass=N fail=M；有失败时退出码 1。
//
// 为什么有这套：放权 2.0 的安全红线（flow 模块不得直接 spawn/shell、外发硬门默认必须 true、
// 发布配置不得关硬门、打包关键文件齐全）此前只写在验收报告里靠人工 grep 核对。
// 这里改成跟随 npm test 自动跑的机械检查，改动越界/被误改时第一时间失败。
// 纯静态：不启引擎、不联网、不动键鼠与工作区文件。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULTS, normalizeConfig } from '../lib/config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOCAL_SCHEMA_DIR = path.join(HERE, 'flows', 'schemas');
const SCHEMA_FILES = [
  'flow_audit_line.schema.json',
  'flow_inflight.schema.json',
  'flow_ledger.schema.json',
  'flow_manifest.schema.json',
  'flow_result.schema.json',
  'flow_signals.schema.json',
  'README.md',
];

let pass = 0;
let fail = 0;

function test(name, fn) {
  const started = Date.now();
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL ${name}`);
    console.log(error?.stack ?? String(error));
  }
}

function listFiles(dir, filter) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && filter(e.name))
    .map((e) => path.join(dir, e.name))
    .sort();
}

function nodeCheck(files) {
  const bad = [];
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(`${path.relative(ROOT, f)}: ${String(r.stderr).slice(0, 300)}`);
  }
  assert.deepEqual(bad, [], `node --check 失败：\n${bad.join('\n')}`);
}

const FLOW_MODULES = listFiles(path.join(ROOT, 'lib'), (n) => /^flow.*\.js$/.test(n));

test('流程模块红线：lib/flow*.js 不含 child_process / ctx.shell / shell:', () => {
  assert.ok(FLOW_MODULES.length >= 4, `至少应有 4 个 flow 模块，实际 ${FLOW_MODULES.length}`);
  const hits = [];
  for (const f of FLOW_MODULES) {
    const text = fs.readFileSync(f, 'utf8');
    if (/child_process|ctx\.shell|shell:/.test(text)) hits.push(path.basename(f));
  }
  assert.deepEqual(hits, [], `红线命中：${hits.join(', ')}`);
});

test('流程模块语法：lib/flow*.js 逐个 node --check 通过', () => {
  assert.ok(FLOW_MODULES.length >= 4);
  nodeCheck(FLOW_MODULES);
});

test('外发硬门默认：DEFAULTS.flowExternalRequireHostApproval === true 且 normalizeConfig({}) 仍 true', () => {
  assert.equal(DEFAULTS.flowExternalRequireHostApproval, true);
  assert.equal(normalizeConfig({}).flowExternalRequireHostApproval, true);
});

test('发布配置不得关闭外发硬门（cordis.patch.yml / presets/*.yml）', () => {
  const configs = [
    path.join(ROOT, 'cordis.patch.yml'),
    ...listFiles(path.join(ROOT, 'presets'), (n) => /.ya?ml$/.test(n)),
  ];
  assert.ok(configs.length >= 2, '应至少含 cordis.patch.yml 与 presets 模板');
  for (const f of configs) {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(!/flowExternalRequireHostApproval\s*:\s*false/.test(text), `${path.relative(ROOT, f)} 把 flowExternalRequireHostApproval 设成了 false`);
  }
});

test('打包关键文件齐全（package.json files 列出的运行时目录/文件存在）', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const required = ['index.js', 'cordis.patch.yml', 'lib', 'engine', 'locale', 'docs', 'presets', 'icon.svg', 'README.md', 'LICENSE', 'NOTICE.md', 'tools', 'fixtures'];
  for (const name of required) {
    assert.ok(fs.existsSync(path.join(ROOT, name)), `缺少打包项：${name}`);
  }
  assert.ok(pkg.files.includes('lib') && pkg.files.includes('engine'));
  assert.ok(fs.existsSync(path.join(ROOT, 'engine', 'server.py')), 'engine/server.py 存在');
  assert.ok(fs.existsSync(path.join(ROOT, 'fixtures', 'fixture_app.py')), 'fixtures/fixture_app.py 存在');
  assert.ok(fs.existsSync(path.join(ROOT, 'locale', 'zh.json')) && fs.existsSync(path.join(ROOT, 'locale', 'en.json')));
});

test('package.json 元信息与测试接线：private/semver/test 脚本接齐全部 Node 套件', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true, 'private 必须保持 true');
  assert.equal(pkg.type, 'module');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, `版本号应为 semver：${pkg.version}`);
  const script = String(pkg.scripts?.test ?? '');
  for (const f of ['test/plugin.test.mjs', 'test/harness.test.mjs', 'test/toolkits.test.mjs', 'test/hotkeys.test.mjs', 'test/flows.test.mjs', 'test/guardrails.test.mjs']) {
    assert.ok(script.includes(f), `scripts.test 缺少 ${f}`);
  }
  assert.ok(String(pkg.scripts?.['test:all'] ?? '').includes('tools/run_tests.mjs'), 'scripts.test:all 应指向统一测试编排器');
});

test('仓库内 JS/MJS 语法全部可过 node --check', () => {
  const files = [
    path.join(ROOT, 'index.js'),
    ...listFiles(path.join(ROOT, 'lib'), (n) => n.endsWith('.js')),
    ...listFiles(path.join(ROOT, 'test'), (n) => n.endsWith('.mjs')),
    ...listFiles(path.join(ROOT, 'test', 'flows'), (n) => n.endsWith('.mjs')),
    ...listFiles(path.join(ROOT, 'tools'), (n) => n.endsWith('.mjs')),
  ];
  assert.ok(files.length >= 25, `待检查文件数异常：${files.length}`);
  nodeCheck(files);
});

test('流程 schema 夹具随仓库自带：6 份 schema + README 存在且可解析', () => {
  for (const name of SCHEMA_FILES) {
    const p = path.join(LOCAL_SCHEMA_DIR, name);
    assert.ok(fs.existsSync(p), `缺少仓库内夹具：test/flows/schemas/${name}`);
    if (name.endsWith('.json')) {
      const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
      assert.equal(typeof obj, 'object');
    } else {
      assert.ok(fs.readFileSync(p, 'utf8').length > 0);
    }
  }
});

test('流程测试不依赖调用者 cwd（A 组 Python 对照用 REPO_ROOT/engine）', () => {
  const groupA = fs.readFileSync(path.join(HERE, 'flows', 'groupA.mjs'), 'utf8');
  assert.ok(!groupA.includes("path.join(process.cwd(), 'engine')"), 'A04 又改回 process.cwd() 了');
  assert.ok(groupA.includes("path.join(REPO_ROOT, 'engine')"), 'A04 应使用 REPO_ROOT 定位 engine');
});

test('流程测试运行器带单条用例看门狗（超时不挂死）', () => {
  const harness = fs.readFileSync(path.join(HERE, 'flows', 'harness.mjs'), 'utf8');
  assert.ok(harness.includes('CU_LENS_TEST_TIMEOUT_MS'), '应支持环境变量覆盖看门狗时长');
  assert.ok(harness.includes('runWithTimeout'), 'createSuite 应通过 runWithTimeout 执行用例');
  assert.ok(harness.includes('LOCAL_SCHEMA_DIR'), 'schema 应优先从仓库内读取');
});

test('验证工具 Python 探测与插件一致（tools/_harness.mjs 复用 resolvePython）', () => {
  const text = fs.readFileSync(path.join(ROOT, 'tools', '_harness.mjs'), 'utf8');
  assert.ok(text.includes("from '../lib/config.js'"), 'tools/_harness.mjs 应从 lib/config.js 引入探测逻辑');
  assert.ok(text.includes('resolvePython'), 'tools/_harness.mjs 应调用 resolvePython');
});

console.log(`RESULT guardrails pass=${pass} fail=${fail}`);
process.exitCode = fail > 0 ? 1 : 0;
