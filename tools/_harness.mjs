/**
 * tools/_harness.mjs · verify.mjs / bench.mjs 共用的小工具。
 *
 * 职责很窄：找到真实的 Python / 引擎入口，把 `python -u engine/server.py`
 * 拉起来，按 PROTOCOL §A 用 JSON 行做 RPC，再提供 fixture 窗口的生命周期与
 * 少量统计函数。**不碰产品逻辑、不向桌面注入键鼠**。
 *
 * 环境约定（与 docs/INSTALL.md 一致）：
 *   - Python：$CU_LENS_PYTHON → 运行中的 DSH 桌面端自带 Python（Medium IL，优先）
 *     → 插件同一套 resolvePython（~/.dsh/dsh-runtimes 最新 python → PATH）；
 *     注意 ~/.dsh/dsh-runtimes 下那份带 Low IL 标签：写不了本工作区临时目录（WinError 5），
 *     真实键鼠也会被拦，所以验证工具优先用桌面端自带那份；
 *   - 引擎一律用 CU_LENS_FAKE_INPUT=1 启动，act 只走记录型假后端。
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolvePython as resolvePluginPython } from '../lib/config.js';
import { findDshAppPythons, probePython } from './_python.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ENGINE_ENTRY = path.join(REPO_ROOT, 'engine', 'server.py');
export const FIXTURE_ENTRY = path.join(REPO_ROOT, 'fixtures', 'fixture_app.py');
export const FIXTURE_TITLE = 'CU-LENS TESTBED';
export const TMP_ROOT = path.join(REPO_ROOT, 'test-engine', '.tmp');

export function resolvePython() {
  // 显式设了 CU_LENS_PYTHON 但文件不存在时由 resolvePluginPython 抛错，不静默换解释器。
  const fromEnv = process.env.CU_LENS_PYTHON;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  // 候选逐个探测（能 import PIL + numpy 才用）：profile/进程路径里可能混着别的 Python 或不完整路径。
  for (const p of findDshAppPythons()) {
    if (probePython(p)) return p;
  }
  // 与插件运行时一致：DSH 运行时（<.dsh>/dsh-runtimes 最新 python.exe）→ PATH 里的 python。
  return resolvePluginPython({});
}

export const PYTHON = resolvePython();

/** 子进程环境：保留现有 PYTHONPATH + 强制假输入（绝不发真实键鼠）。 */
export function childEnv(extra = {}) {
  const env = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    CU_LENS_FAKE_INPUT: '1',
    ...extra,
  };
  if (process.env.PYTHONPATH) env.PYTHONPATH = process.env.PYTHONPATH;
  return env;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询直到 fn() 返回真值或超时；返回该值或 null。 */
export async function until(fn, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

export function killTree(pid) {
  if (!pid) return;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    // 进程可能已经退出，忽略
  }
}

/** 准备一个干净的临时 home（只在项目内 test-engine/.tmp 下）。 */
export function prepareHome(name) {
  const home = path.join(TMP_ROOT, name);
  const rel = path.relative(REPO_ROOT, home);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`拒绝清理项目外的目录：${home}`);
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  mkdirSync(home, { recursive: true });
  return home;
}

export function cleanupHome(home) {
  if (process.env.CU_LENS_VERIFY_KEEP) return false;
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch {
    return false;
  }
}

/**
 * 验证用的护栏策略：清空窗口黑名单，保留默认热键黑名单。
 *
 * 目的：act 的点击用例要在任意前台窗口下都能稳定走完“调度 → 假输入 → 回执”，
 * 不被当前终端/编辑器窗口的进程名误伤；热键黑名单（win+r 等）仍然按默认策略
 * 生效，供护栏用例断言。文件只写在一次性临时 home 里。
 */
export function writeVerifyGuardPolicy(home) {
  const file = path.join(home, 'guard.policy.json');
  writeFileSync(
    file,
    JSON.stringify(
      { version: 1, blocked_processes: [], blocked_titles: [], blocked_classes: [] },
      null,
      2,
    ),
    'utf8',
  );
  return file;
}

// ---------------------------------------------------------------------------
// 引擎 RPC
// ---------------------------------------------------------------------------

export class Engine {
  constructor({ home, session = 'verify', env } = {}) {
    this.home = home;
    this.session = session;
    this.env = env || childEnv();
    this.proc = null;
    this.stderr = '';
    this.protocolNoise = [];
    this.exitInfo = null;
    this._buf = '';
    this._seq = 0;
    this._pending = new Map();
    this._done = new Promise((resolve) => {
      this._resolveDone = resolve;
    });
  }

  start() {
    this.proc = spawn(
      PYTHON,
      ['-u', ENGINE_ENTRY, '--home', this.home, '--session', this.session],
      {
        cwd: REPO_ROOT,
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    this.proc.stdout.setEncoding('utf8');
    this.proc.stderr.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this._onStdout(chunk));
    this.proc.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-20000);
      if (process.env.CU_LENS_VERIFY_STDERR) process.stderr.write(chunk);
    });
    this.proc.on('error', (err) => {
      this.exitInfo = { code: null, signal: null, error: err.message };
      this._rejectAll(new Error(`引擎启动失败：${err.message}`));
      this._resolveDone(this.exitInfo);
    });
    this.proc.on('exit', (code, signal) => {
      if (this.exitInfo) return;
      this.exitInfo = { code, signal };
      this._rejectAll(new Error(`引擎已退出（code=${code}, signal=${signal}）`));
      this._resolveDone(this.exitInfo);
    });
    return this;
  }

  get alive() {
    return Boolean(this.proc) && this.exitInfo === null;
  }

  get pid() {
    return this.proc ? this.proc.pid : null;
  }

  _onStdout(chunk) {
    this._buf += chunk;
    let index;
    while ((index = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, index).trim();
      this._buf = this._buf.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        // 协议要求 stdout 只有 JSON；留证据但别打断整个验证
        this.protocolNoise.push(line.slice(0, 300));
        continue;
      }
      const waiter = message && this._pending.get(message.id);
      if (!waiter) continue;
      this._pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  }

  _rejectAll(error) {
    for (const [, waiter] of this._pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this._pending.clear();
  }

  rpc(op, args = {}, timeoutMs = 60000) {
    if (!this.alive) {
      return Promise.reject(new Error(`引擎不可用（${op}）`));
    }
    const id = `r${++this._seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`RPC 超时（op=${op}, ${timeoutMs}ms）`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(`${JSON.stringify({ id, op, args })}\n`, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  async shutdown(timeoutMs = 6000) {
    if (!this.proc) return null;
    if (!this.exitInfo) {
      try {
        await this.rpc('shutdown', {}, 5000);
      } catch {
        // 引擎可能已经自行退出
      }
    }
    const exited = await Promise.race([
      this._done.then(() => true),
      sleep(timeoutMs).then(() => false),
    ]);
    if (!exited) {
      killTree(this.pid);
      await Promise.race([this._done, sleep(2000)]);
    }
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    return this.exitInfo;
  }
}

// ---------------------------------------------------------------------------
// fixture 窗口
// ---------------------------------------------------------------------------

export function startFixture(statePath, { topmost = true } = {}) {
  const args = [FIXTURE_ENTRY, '--state', statePath];
  // 测试期间临时置顶，避免 IDE/终端等窗口盖住 fixture 让屏幕截图对不上；
  // 手工冒烟（tools/smoke.md）默认不加 --topmost。
  if (topmost) args.push('--topmost');
  return spawn(PYTHON, args, {
    cwd: REPO_ROOT,
    env: childEnv(),
    stdio: 'ignore',
  });
}

export async function findFixtureWindow(engine) {
  const res = await engine.rpc('probe', { kind: 'windows', title_contains: FIXTURE_TITLE });
  const windows = Array.isArray(res.windows) ? res.windows : [];
  return windows.find((win) => win.visible && !win.minimized) || windows[0] || null;
}

export async function waitFixtureWindow(engine, timeoutMs = 20000) {
  return until(() => findFixtureWindow(engine), timeoutMs, 200);
}

/**
 * 需要截图/OCR 时确保 fixture 在前台（只切我们自己的测试窗口）。
 *
 * 共享桌面上 SetForegroundWindow 可能被系统策略挡下：这里最多轮询 5 秒、
 * 期间重复尝试 focus；拿到 foreground===true 才返回。拿不到时打印明确提示
 * 并把窗口信息返回给调用方，由断言失败暴露环境问题（不静默继续）。
 */
export async function ensureForeground(engine, timeoutMs = 8000) {
  let win = await waitFixtureWindow(engine, timeoutMs);
  if (!win) return null;
  if (win.foreground) return win;

  const deadline = Date.now() + 5000;
  let lastFocusAt = 0;
  while (Date.now() < deadline) {
    if (Date.now() - lastFocusAt >= 800) {
      try {
        await engine.rpc(
          'act',
          {
            actions: [{ action: 'focus_window', title_contains: FIXTURE_TITLE }],
            foreground_required: false,
          },
          15000,
        );
      } catch {
        // 切不过去继续轮询，最终由返回的 foreground 字段说明结果
      }
      lastFocusAt = Date.now();
    }
    await sleep(200);
    const current = await findFixtureWindow(engine);
    if (!current) return null;
    win = current;
    if (win.foreground) return win;
  }
  console.log(
    `  ! 无法把 fixture 置顶/前台（等待 5s）：${FIXTURE_TITLE}；` +
      '请检查是否有其它置顶窗口或系统焦点策略拦截。',
  );
  return win;
}

// ---------------------------------------------------------------------------
// 杂项
// ---------------------------------------------------------------------------

export function samePath(a, b) {
  try {
    return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
  } catch {
    return false;
  }
}

export function localDateStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** count/min/P50/P95/max（毫秒）。P50/P95 用线性插值。 */
export function stats(samples) {
  const values = samples.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!values.length) return { count: 0, min: 0, p50: 0, p95: 0, max: 0 };
  const at = (percent) => {
    const pos = ((values.length - 1) * percent) / 100;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return values[lo] + (values[hi] - values[lo]) * (pos - lo);
  };
  return {
    count: values.length,
    min: Math.round(values[0]),
    p50: Math.round(at(50)),
    p95: Math.round(at(95)),
    max: Math.round(values[values.length - 1]),
  };
}

export function formatStats(label, s) {
  return `${label.padEnd(5)} n=${String(s.count).padStart(2)}  min=${String(s.min).padStart(5)}  p50=${String(s.p50).padStart(5)}  p95=${String(s.p95).padStart(5)}  max=${String(s.max).padStart(5)}`;
}
