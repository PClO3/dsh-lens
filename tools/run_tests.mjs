#!/usr/bin/env node
// dsh-lens · 统一测试编排器（Node 套件 + Python 引擎单测）
//
// 以前：npm test 只串 5 个 Node 套件，&& 一失败就停，Python 696 条单测不在里面，
//       PATH 里的 python 未必带 Pillow（本机 python 3.14 缺 numpy/Pillow），还得手工设 CU_LENS_PYTHON。
// 现在：一条命令按固定顺序跑完所有套件，单个套件失败也继续跑完其余套件；
//       每个套件有超时看门狗（挂死会被杀并记 TIMEOUT）；Python 解释器自动按插件同一套规则探测
//       （CU_LENS_PYTHON → DSH 运行时最新 python → PATH）；全部输出实时落一份日志文件。
//
// 用法：
//   node tools/run_tests.mjs                 # Node 全部套件 + Python 引擎单测
//   node tools/run_tests.mjs --only node     # 只跑 Node 套件
//   node tools/run_tests.mjs --only py       # 只跑 Python 引擎单测
//   node tools/run_tests.mjs --suite flows,guardrails
//   node tools/run_tests.mjs --python <python.exe>
//   node tools/run_tests.mjs --timeout-ms 600000 --log-dir <dir>
//   npm run test:all / npm run test:node / npm run test:py
//
// 末行：RUN-TESTS suites=<N> ok=<N> failed=<N> timedOut=<N> totalPass=<N> totalFail=<N>  （有失败退出码 1）

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { resolvePython as resolvePluginPython } from '../lib/config.js';
import { findDshAppPythons, probePython } from './_python.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ts = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function parseArgs(argv) {
  const opts = {
    only: 'all',
    suites: null,
    python: null,
    timeoutMs: 600_000,
    logDir: path.join(ROOT, 'test-engine', '.tmp'),
    help: false,
  };
  const envTimeout = Number(process.env.CU_LENS_SUITE_TIMEOUT_MS);
  if (Number.isFinite(envTimeout) && envTimeout > 0) opts.timeoutMs = envTimeout;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--only') opts.only = String(next() ?? '').toLowerCase();
    else if (a.startsWith('--only=')) opts.only = a.slice(7).toLowerCase();
    else if (a === '--suite' || a === '--suites') opts.suites = String(next() ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--suite=') || a.startsWith('--suites=')) opts.suites = a.slice(a.indexOf('=') + 1).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--python') opts.python = String(next() ?? '');
    else if (a.startsWith('--python=')) opts.python = a.slice(9);
    else if (a === '--timeout-ms') opts.timeoutMs = Number(next());
    else if (a.startsWith('--timeout-ms=')) opts.timeoutMs = Number(a.slice(13));
    else if (a === '--log-dir') opts.logDir = path.resolve(String(next() ?? ''));
    else if (a.startsWith('--log-dir=')) opts.logDir = path.resolve(a.slice(10));
    else {
      console.error(`未知参数：${a}（--help 看用法）`);
      process.exit(2);
    }
  }
  if (!['all', 'node', 'py'].includes(opts.only)) {
    console.error(`--only 只能是 all / node / py，实际：${opts.only}`);
    process.exit(2);
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) opts.timeoutMs = 600_000;
  return opts;
}

const HELP = `用法：node tools/run_tests.mjs [选项]
  --only all|node|py     跑全部（默认）/ 只跑 Node / 只跑 Python
  --suites a,b           只跑指定套件（Node 套件 id 或 py）
  --python <路径>         指定 Python 解释器（默认按插件规则自动探测）
  --timeout-ms <毫秒>     单个套件超时（默认 600000，可用 CU_LENS_SUITE_TIMEOUT_MS 覆盖）
  --log-dir <目录>        日志输出目录（默认 test-engine/.tmp）`;

const NODE_SUITES = [
  { id: 'plugin', kind: 'node', label: 'Node 插件层（mock host + 假引擎）', args: ['test/plugin.test.mjs'], resultRe: /^RESULT plugin pass=(\d+) fail=(\d+)/m },
  { id: 'harness', kind: 'node', label: '放权层 harness', args: ['test/harness.test.mjs'], resultRe: /^RESULT harness pass=(\d+) fail=(\d+)/m },
  { id: 'toolkits', kind: 'node', label: '工作区自造工具层', args: ['test/toolkits.test.mjs'], resultRe: /^RESULT toolkits pass=(\d+) fail=(\d+)/m },
  { id: 'hotkeys', kind: 'node', label: '全局热键（离线）', args: ['test/hotkeys.test.mjs'], resultRe: /^RESULT hotkeys pass=(\d+) fail=(\d+)/m },
  { id: 'flows', kind: 'node', label: '放权 2.0 流程工具（84 例 + FI 14 例）', args: ['test/flows.test.mjs'], resultRe: /^RESULT flows pass=(\d+) fail=(\d+)/m },
  { id: 'settings', kind: 'node', label: 'Lens 设置面板（存储/授权门/HTTP/规则段/打字 pace/客户端）', args: ['test/settings.test.mjs'], resultRe: /^RESULT settings pass=(\d+) fail=(\d+)/m },
  { id: 'guardrails', kind: 'node', label: '工程护栏静态自检（红线/打包/夹具）', args: ['test/guardrails.test.mjs'], resultRe: /^RESULT guardrails pass=(\d+) fail=(\d+)/m },
];

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // 进程可能已退出
    }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
  }
}

function runSuite(suite, opts) {
  return new Promise((resolve) => {
    const cmd = suite.command;
    const args = suite.args;
    const started = Date.now();
    const startedAt = new Date().toISOString();
    let output = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: ROOT,
        env: { ...process.env, ...suite.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ...suite, ok: false, code: null, timedOut: false, ms: 0, startedAt, output: '', pass: null, fail: null, error: String(error?.message ?? error) });
      return;
    }
    const feed = (chunk, stream) => {
      const text = chunk.toString('utf8');
      output += text;
      (stream === 'stderr' ? process.stderr : process.stdout).write(text);
    };
    child.stdout.on('data', (c) => feed(c, 'stdout'));
    child.stderr.on('data', (c) => feed(c, 'stderr'));
    const timer = setTimeout(() => {
      timedOut = true;
      const note = `\n[run_tests] 套件 ${suite.id} 超过 ${opts.timeoutMs}ms 未结束，强制结束进程树\n`;
      output += note;
      process.stderr.write(note);
      killTree(child.pid);
    }, opts.timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ...suite, ok: false, code: null, timedOut, ms: Date.now() - started, startedAt, output: output + String(error), pass: null, fail: null, error: String(error?.message ?? error) });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      let pass = null;
      let fail = null;
      if (suite.resultRe) {
        const m = suite.resultRe.exec(output);
        if (m) { pass = Number(m[1]); fail = Number(m[2]); }
      } else if (suite.kind === 'py') {
        const ran = /^Ran (\d+) tests? in ([\d.]+)s/m.exec(output);
        const failed = /^FAILED \(([^)]*)\)/m.exec(output);
        const okLine = /^OK(?: \(([^)]*)\))?/m.exec(output.split('\n').filter((l) => l.trim()).slice(-1)[0] ?? '');
        if (ran) {
          pass = okLine || /\bOK\b/.test(output) ? Number(ran[1]) : 0;
          if (failed) {
            const f = /failures=(\d+)/.exec(failed[1]);
            const e = /errors=(\d+)/.exec(failed[1]);
            fail = (f ? Number(f[1]) : 0) + (e ? Number(e[1]) : 0);
            pass = Number(ran[1]) - fail;
          } else {
            fail = 0;
          }
        }
      }
      const ok = !timedOut && code === 0 && (fail === null || fail === 0);
      resolve({ ...suite, ok, code, signal: signal ?? null, timedOut, ms: Date.now() - started, startedAt, output, pass, fail });
    });
  });
}

function choosePython(explicit) {
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      console.error(`--python 指定的解释器不存在：${explicit}`);
      process.exit(2);
    }
    return { python: explicit, note: '（--python 指定）' };
  }
  const envPy = process.env.CU_LENS_PYTHON;
  if (envPy && envPy.trim()) return { python: envPy.trim(), note: '（CU_LENS_PYTHON 指定）' };
  // 自动探测：PATH python → DSH 桌面端自带 Python（Medium IL）→ 插件同款 resolvePython。
  // 只看「能不能 import PIL + numpy」，避开 PATH 上缺依赖的 python 与受限的 Low IL 运行时。
  const candidates = [];
  const pathPy = process.platform === 'win32' ? 'python' : 'python3';
  candidates.push({ cmd: pathPy, note: 'PATH python' });
  for (const p of findDshAppPythons()) candidates.push({ cmd: p, note: 'DSH 桌面端自带 Python（Medium IL）' });
  try {
    const p = resolvePluginPython({});
    if (!candidates.some((c) => c.cmd === p)) candidates.push({ cmd: p, note: '插件 resolvePython' });
  } catch {
    // 插件探测找不到就跳过，后面还有回退
  }
  for (const c of candidates) {
    if (probePython(c.cmd)) return { python: c.cmd, note: `（自动探测：${c.note}）` };
  }
  return { python: pathPy, note: '（自动探测均未通过 PIL/numpy 探测，回退 PATH python）' };
}

function buildSuites(opts) {
  const list = [];
  if (opts.only === 'all' || opts.only === 'node') {
    list.push(...NODE_SUITES.map((s) => ({
      ...s,
      command: process.execPath,
      args: s.args,
      env: { ...(opts.suiteEnv ?? {}) },
      label: s.label,
    })));
  }
  if (opts.only === 'all' || opts.only === 'py') {
    const picked = choosePython(opts.python);
    const py = picked.python;
    const pyNote = picked.note;
    list.push({
      id: 'py',
      kind: 'py',
      label: `Python 引擎单测（unittest discover）${pyNote}`,
      command: py,
      args: ['-m', 'unittest', 'discover', '-s', 'test-engine', '-p', 'test_*.py'],
      env: { PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
      resultRe: null,
      pythonPath: py,
    });
  }
  if (opts.suites && opts.suites.length) {
    const want = new Set(opts.suites);
    return list.filter((s) => want.has(s.id));
  }
  return list;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(HELP);
  process.exit(0);
}
const suites = buildSuites(opts);
if (!suites.length) {
  console.error('没有匹配的测试套件（--suites 写对了吗？可用：plugin, harness, toolkits, hotkeys, flows, guardrails, py）');
  process.exit(2);
}

fs.mkdirSync(opts.logDir, { recursive: true });
const logPath = path.join(opts.logDir, `run-tests-${ts()}.log`);
const logChunks = [];
const log = (line) => {
  logChunks.push(line);
  fs.writeFileSync(logPath, logChunks.join(''), 'utf8');
};

console.log(`[run_tests] 仓库：${ROOT}`);
console.log(`[run_tests] 套件：${suites.map((s) => s.id).join(', ')}；单套件超时 ${opts.timeoutMs}ms；日志：${logPath}`);
log(`# run_tests ${new Date().toISOString()} repo=${ROOT} suites=${suites.map((s) => s.id).join(',')}\n`);

const results = [];
for (const suite of suites) {
  console.log(`\n[run_tests] ▶ ${suite.id}：${suite.label}`);
  log(`\n===== [${suite.id}] ${suite.label} @ ${new Date().toISOString()} =====\n`);
  const t0 = Date.now();
  const r = await runSuite(suite, opts);
  results.push(r);
  log(r.output.endsWith('\n') ? r.output : `${r.output}\n`);
  log(`----- [${suite.id}] exit=${r.code} signal=${r.signal} timedOut=${r.timedOut} ms=${r.ms} count=${r.pass ?? '?'}/${r.fail ?? '?'} -----\n`);
  logChunks.length = 0;
  logChunks.push(fs.readFileSync(logPath, 'utf8'));
  console.log(`[run_tests] ◀ ${suite.id}：${r.ok ? 'OK' : (r.timedOut ? 'TIMEOUT' : 'FAIL')}（${((Date.now() - t0) / 1000).toFixed(1)}s，${r.pass ?? '?'}${r.fail !== null ? `/${r.fail}` : ''}）`);
}

const okCount = results.filter((r) => r.ok).length;
const failedCount = results.length - okCount;
const timedOutCount = results.filter((r) => r.timedOut).length;
const totalPass = results.reduce((n, r) => n + (r.ok ? (r.pass ?? 1) : 0), 0);
const totalFail = results.reduce((n, r) => n + (r.fail ?? (r.ok ? 0 : 1)), 0);

const summary = [
  '',
  '==================== run_tests 汇总 ====================',
  ...results.map((r) => `  ${r.ok ? 'OK     ' : (r.timedOut ? 'TIMEOUT' : 'FAIL   ')} ${r.id.padEnd(10)} ${String(r.pass ?? '?').padStart(4)}/${r.fail ?? '?'}  ${(r.ms / 1000).toFixed(1)}s`),
  `  日志：${logPath}`,
  `RUN-TESTS suites=${results.length} ok=${okCount} failed=${failedCount} timedOut=${timedOutCount} totalPass=${totalPass} totalFail=${totalFail}`,
  '',
].join('\n');
console.log(summary);
log(`\n${summary}`);
process.exit(failedCount > 0 ? 1 : 0);
