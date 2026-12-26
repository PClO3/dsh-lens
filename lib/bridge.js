// dsh-lens · 引擎桥
//
// 职责：管理常驻 Python 引擎子进程，把「一次工具调用」变成一行 JSON 请求。
//
// 协议（PROTOCOL.md §A）：
//   stdin  每行 {"id":"r1","op":"see","args":{...}}
//   stdout 每行 {"id":"r1","ok":true,...} 或 {"id":"r1","ok":false,"error":{...}}
//
// 设计要点：
//   - 串行：同一时刻只有一个请求在途，引擎是单线程循环，并发写会把日志/状态搅乱；
//   - 每个请求自带超时，超时的请求 reject 并重启引擎（引擎可能卡在 OCR/SendInput 里）；
//   - 崩溃/超时自动重启，连续失败 ≤ maxRestarts 次，指数退避（250ms → 4s）；一次成功往返即清零；
//   - stderr 追加写到 <home>/engine.log，同时在内存里留尾部，用于报错时附上最后几行；
//   - 卸载时 stop()：先发 shutdown 再等退出，超时强杀。

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** 引擎 stdout 单行上限。超过视为异常（大图 OCR / max_texts 失控），进入丢弃模式。 */
const MAX_STDOUT_LINE = 4 * 1024 * 1024;

/** 支持引擎侧取消文件轮询的 op：abort 时可立即结束等待并通知引擎在安全点停止。 */
const CANCELLABLE_OPS = new Set(['wait', 'act', 'hear']);

/** 引擎/桥错误。code 与 PROTOCOL 的错误码对齐（timeout / engine_error / bad_args …）。 */
export class EngineError extends Error {
  /**
   * @param {string} code 错误码
   * @param {string} message 给人看的中文说明
   * @param {{detail?: object, cause?: unknown}} [options]
   */
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.detail = options.detail ?? null;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function sleep(ms) {
  // 不加 unref：崩溃重启的退避间隔必须让事件循环活着，否则等待中的请求会被挂死
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDeferred() {
  const deferred = { settled: false };
  deferred.promise = new Promise((resolve, reject) => {
    deferred.resolve = (value) => {
      if (deferred.settled) return;
      deferred.settled = true;
      resolve(value);
    };
    deferred.reject = (error) => {
      if (deferred.settled) return;
      deferred.settled = true;
      reject(error);
    };
  });
  // 避免启动失败时进程报 unhandledRejection；真正 await 的地方仍会拿到 reject。
  deferred.promise.catch(() => {});
  return deferred;
}

const SILENT_LOGGER = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * 杀掉进程树（Windows）。引擎会起 powershell OCR 子进程，只 TerminateProcess 引擎本身会留下孤儿
 * （R1-10）。`taskkill /T /F` 能带走整棵树；非 Windows 返回 false，由调用方退回 child.kill('SIGKILL')。
 * 不用 process.kill(-pid)：Windows 不支持进程组负 pid。
 * @returns {boolean} 是否已经通过 taskkill 处理（成功或进程已不存在）
 */
function killProcessTree(pid) {
  if (process.platform !== 'win32' || !pid) return false;
  try {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * 急停用的异步进程树强杀：不阻塞事件循环（taskkill 可能卡一两秒）。
 * spawn 同步抛错或异步 error 时退回单进程 SIGKILL。
 * @returns {boolean} 是否已经发起 taskkill
 */
function killProcessTreeAsync(pid, fallback) {
  if (process.platform !== 'win32' || !pid) return false;
  try {
    const proc = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    proc?.on?.('error', () => {
      try {
        fallback?.();
      } catch {
        // ignore
      }
    });
    return true;
  } catch {
    return false;
  }
}

export class EngineBridge {
  /**
   * @param {object} options
   * @param {string} options.command 引擎可执行文件（python / 测试用 node）
   * @param {string[]} [options.args] 引擎参数（--home/--session 由本类追加）
   * @param {string} [options.cwd] 子进程工作目录（插件根，便于相对路径）
   * @param {string} options.home 引擎工作目录（--home）
   * @param {string} [options.session] 会话 id（--session；请求里也会带）
   * @param {object} [options.env] 环境变量（默认 process.env）
   * @param {number} [options.timeoutMs] 默认每请求超时
   * @param {number} [options.maxRestarts] 连续崩溃重启上限
   * @param {string} [options.logPath] stderr 日志文件（默认 <home>/engine.log）
   * @param {object} [options.logger] {debug,info,warn,error}
   * @param {Function} [options.spawnImpl] 测试可注入 spawn
   */
  constructor(options) {
    const o = options ?? {};
    if (!o.command || typeof o.command !== 'string') throw new Error('EngineBridge 需要 command');
    if (!o.home || typeof o.home !== 'string') throw new Error('EngineBridge 需要 home');
    this.command = o.command;
    this.baseArgs = Array.isArray(o.args) ? o.args.map(String) : [];
    this.cwd = o.cwd ?? process.cwd();
    this.home = o.home;
    this.session = o.session || 'default';
    this.env = { ...(o.env ?? process.env) };
    this.defaultTimeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 30_000;
    this.maxRestarts = Number.isFinite(o.maxRestarts) ? Math.max(0, Number(o.maxRestarts)) : 3;
    this.logPath = o.logPath ?? path.join(this.home, 'engine.log');
    this.logger = { ...SILENT_LOGGER, ...(o.logger ?? {}) };
    this.spawnImpl = typeof o.spawnImpl === 'function' ? o.spawnImpl : spawn;

    this.nextId = 1;
    this.restarts = 0; // 连续重启次数：一次成功往返清零
    this.started = false; // 是否至少启动过一次
    this.stopped = false; // 显式停止（卸载）
    this.fatal = null; // 重启耗尽后的固定错误
    this.paused = false; // 用户急停/接管冻结：期间所有请求立即失败，也不启动/重启引擎
    this.pausedReason = null;
    this.pausedKind = null; // 'panic' | 'took_over'
    this.pausedAt = null;
    // 引擎主动事件（无 id 的 {event:...} 行；如 overlay 停止按钮点击）回调
    this.onEvent = typeof o.onEvent === 'function' ? o.onEvent : null;

    this._proc = null;
    this._ready = null;
    this._inflight = null;
    this._stale = new Map(); // 已取消请求的 id -> { path, op }：吞掉迟到响应并删除取消文件
    this._queue = [];
    this._pumping = false;
    this._restarting = false;
    this._restartPromise = null;
    this._logStream = null;
    this._logBroken = false;
    this._stderrTail = [];
  }

  /** 子进程真实参数：基础参数 + --home + --session。 */
  get spawnArgs() {
    return [...this.baseArgs, '--home', this.home, '--session', this.session];
  }

  get pid() {
    return this._proc?.pid ?? null;
  }

  get running() {
    const proc = this._proc;
    return Boolean(proc) && proc.exitCode === null && proc.signalCode === null;
  }

  /** 当前在途请求的 op（诊断用）。 */
  get pendingOp() {
    return this._inflight?.item?.op ?? null;
  }

  get queueLength() {
    return this._queue.length;
  }

  /** 主动启动（不发送任何请求）。 */
  async start() {
    if (this.stopped) throw new EngineError('engine_error', '引擎桥已停止（插件已卸载）');
    if (this.fatal) throw this.fatal;
    await this._ensureStarted();
    return this;
  }

  /**
   * 发一个请求，串行排队。
   * @returns {Promise<object>} 引擎原始响应（含 id/ok；调用方自己看 ok）
   */
  request(op, args = {}, options = {}) {
    if (this.stopped) return Promise.reject(new EngineError('engine_error', '引擎桥已停止（插件已卸载）'));
    if (this.fatal) return Promise.reject(this.fatal);
    const signal = options.signal ?? null;
    if (signal?.aborted) {
      return Promise.reject(new EngineError(
        'cancelled',
        `工具调用已取消（op=${op}），请求未提交到引擎。`,
        { detail: { op } },
      ));
    }
    // allowPaused：暂停期间仍允许对「已经活着的引擎」发只读查询（如 control status 看叠加层/活帧状态），
    // 不会因此启动/重启引擎。
    const allowPaused = Boolean(options.allowPaused) && this.running;
    if (this.paused && !allowPaused) {
      return Promise.reject(new EngineError(
        'user_paused',
        this.pausedReason || '用户已按急停暂停电脑操作（lens 输入已冻结），请等待用户解除后再继续。',
      ));
    }
    const timeoutMs = Number(options.timeoutMs) > 0 ? Math.round(Number(options.timeoutMs)) : this.defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const item = {
        op, args: args ?? {}, timeoutMs, allowPaused,
        noRestartOnTimeout: Boolean(options.noRestartOnTimeout),
        signal, settled: false, abortHandler: null, cancelPath: null,
      };
      const settle = (fn) => (value) => {
        if (item.settled) return;
        item.settled = true;
        this._detachAbort(item);
        fn(value);
      };
      item.resolve = settle(resolve);
      item.reject = settle(reject);
      if (signal && typeof signal.addEventListener === 'function') {
        item.abortHandler = () => this._onAbort(item);
        try {
          signal.addEventListener('abort', item.abortHandler, { once: true });
        } catch {
          item.abortHandler = null;
        }
      }
      this._queue.push(item);
      this._pump();
    });
  }

  /** 握手（也用于健康检查）。 */
  hello(options = {}) {
    return this.request('hello', {}, { timeoutMs: options.timeoutMs ?? 20_000 });
  }

  /** 卸载：尽量优雅地关引擎，超时强杀。可重复调用。 */
  async stop(options = {}) {
    if (this.stopped) return;
    this.stopped = true;
    const err = new EngineError('engine_error', '引擎桥已停止（插件已卸载）');
    this._rejectAll(err);
    this._cleanupStale();
    this._finalizeReady(err);

    const child = this._proc;
    this._proc = null;
    if (!child) {
      this._closeLog();
      return;
    }
    const exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    // 先礼貌地让引擎自己退出（它需要关 OCR 子进程、刷审计），再强杀。
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify({ id: 'shutdown', op: 'shutdown', args: {} })}\n`);
        child.stdin.end();
      }
    } catch {
      // stdin 已坏就直接进入强杀
    }
    await Promise.race([exited, sleep(options.graceMs ?? 3_000)]);
    if (child.exitCode === null && child.signalCode === null) {
      // 优雅退出没成功：强杀整棵进程树，别把 OCR 的 powershell 子进程留成孤儿
      if (!killProcessTree(child.pid)) {
        try {
          child.kill('SIGKILL');
        } catch {
          // 进程可能刚好自己退了
        }
      }
      await Promise.race([exited, sleep(1_000)]);
    }
    this._appendLog(`[bridge] 已停止引擎 pid=${child.pid ?? '?'}`);
    this._closeLog();
  }

  /** 进程退出时的兜底强杀（process.on('exit') 里调用，必须同步）。 */
  killSync() {
    this.stopped = true;
    this._cleanupStale();
    const child = this._proc;
    this._proc = null;
    // spawnSync 是同步的，能在 'exit' 钩子里跑；失败再退回单进程 kill
    if (child && !killProcessTree(child.pid)) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已经退出
      }
    }
    this._closeLog();
  }

  /**
   * 冻结/解冻（全局急停用）。
   * 冻结期间 request() 立即以 user_paused 失败；不会启动引擎，也不会自动重启。
   * @param {boolean} paused
   * @param {string|null} [reason]
   */
  setPaused(paused, reason = null, kind = 'panic') {
    this.paused = Boolean(paused);
    this.pausedReason = this.paused ? (reason || null) : null;
    this.pausedKind = this.paused ? (kind || 'panic') : null;
    this.pausedAt = this.paused ? Date.now() : null;
    const label = this.pausedKind === 'took_over' ? '用户接管' : '急停';
    this._appendLog(`[bridge] ${this.paused ? `已冻结（${label}）` : '已解除冻结'}${this.paused && reason ? `：${reason}` : ''}`);
  }

  /** 给 lens_status 用的暂停状态快照。 */
  pausedStatus() {
    return {
      paused: Boolean(this.paused),
      kind: this.pausedKind,
      reason: this.pausedReason,
      at: this.pausedAt,
    };
  }

  /**
   * 立即打断当前引擎操作（全局急停用）：在途/排队请求全部以 interrupted 失败，
   * 杀掉引擎进程树；桥本身保持可用，解冻后下一次请求会懒启动新引擎。
   * 不改变 stopped / fatal 标志。
   * @param {string} [reason]
   */
  interrupt(reason = '用户急停', options = {}) {
    const inflight = this._inflight;
    const pendingOp = inflight?.item?.op ?? null;
    const keepProcess = options?.keepProcess === true;
    const error = new EngineError(
      'interrupted',
      `${reason}：已中断当前引擎操作${pendingOp ? `（op=${pendingOp}）` : ''}。lens 输入已冻结，不要重试，等待用户解除。`,
      { detail: { op: pendingOp, log: this.logPath } },
    );
    this._rejectAll(error);
    if (!keepProcess) {
      this._cleanupStale();
      const child = this._proc;
      this._proc = null;
      this._finalizeReady(new EngineError('engine_error', '引擎进程已被急停中断'));
      if (child) {
        const fallback = () => {
          try {
            child.kill('SIGKILL');
          } catch {
            // 可能刚好自己退了
          }
        };
        if (!killProcessTreeAsync(child.pid, fallback)) {
          fallback();
        }
      }
      this._appendLog(`[bridge] ${reason}：中断在途 op=${pendingOp ?? '无'}，队列已清空`);
      return { interrupted: Boolean(inflight), op: pendingOp, killed: Boolean(child) };
    }
    // keepProcess：只丢弃在途/排队请求，保留引擎进程（屏上停止按钮要留着变成「恢复」）
    this._appendLog(`[bridge] ${reason}：中断在途 op=${pendingOp ?? '无'}，队列已清空（保留引擎进程）`);
    return { interrupted: Boolean(inflight), op: pendingOp, killed: false };
  }

  dispose() {
    return this.stop();
  }

  /* ------------------------------------------------------------------ */
  /* 内部：取消文件 / AbortSignal                                          */
  /* ------------------------------------------------------------------ */

  _makeCancelPath(id) {
    const stamp = `${process.pid}-${id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return path.join(this.home, 'tmp', `cancel-${stamp}.flag`);
  }

  _writeCancelFile(cancelPath) {
    try {
      fs.mkdirSync(path.dirname(cancelPath), { recursive: true });
      fs.writeFileSync(cancelPath, 'cancel\n', 'utf8');
      return true;
    } catch (error) {
      this.logger.warn?.(`写取消文件失败（${cancelPath}）：${error?.message ?? error}`);
      return false;
    }
  }

  _cleanupCancelFile(cancelPath) {
    if (!cancelPath) return;
    try {
      fs.rmSync(cancelPath, { force: true });
    } catch {
      // 删不掉也不影响主流程
    }
  }

  _cleanupStale() {
    if (!this._stale || this._stale.size === 0) return;
    for (const entry of this._stale.values()) this._cleanupCancelFile(entry?.path);
    this._stale.clear();
  }

  _detachAbort(item) {
    if (item?.abortHandler && item.signal && typeof item.signal.removeEventListener === 'function') {
      try {
        item.signal.removeEventListener('abort', item.abortHandler);
      } catch {
        // ignore
      }
    }
    if (item) item.abortHandler = null;
  }

  /**
   * 请求的 AbortSignal 触发：
   *  - 排队中/启动等待中：移出队列并立即 cancelled（尚未产生副作用）；
   *  - 在途且可文件取消（wait/act/hear）：写取消文件通知引擎安全停止，吞掉迟到响应后立即 cancelled；
   *  - 在途但不可文件取消（see/probe/…）：等引擎完成，避免「JS 已返回但引擎仍在动」的假取消。
   */
  _onAbort(item) {
    if (!item || item.settled || this.stopped) return;
    const op = item.op;
    const inflight = this._inflight;
    if (inflight && inflight.item === item) {
      if (!CANCELLABLE_OPS.has(op)) {
        this.logger.debug?.(`请求在途且不可文件取消，等引擎完成 op=${op} id=${inflight.id}`);
        return;
      }
      const key = String(inflight.id);
      const cancelPath = inflight.cancelPath || item.cancelPath;
      this._inflight = null;
      if (inflight.timer) clearTimeout(inflight.timer);
      const wrote = cancelPath ? this._writeCancelFile(cancelPath) : false;
      if (wrote) this._stale.set(key, { path: cancelPath, op });
      item.reject(new EngineError(
        'cancelled',
        `工具调用已取消（op=${op}），已停止等待并通知引擎取消。`,
        { detail: { op } },
      ));
      this._appendLog(`[bridge] 调用被取消 op=${op} id=${inflight.id}${wrote ? '（已写取消文件）' : '（取消文件写入失败）'}`);
      if (!wrote) this._beginRestart('写取消文件失败');
      this._pump();
      return;
    }
    const index = this._queue.indexOf(item);
    if (index >= 0) {
      this._queue.splice(index, 1);
      item.reject(new EngineError(
        'cancelled',
        `工具调用已取消（op=${op}），请求尚未派发给引擎。`,
        { detail: { op } },
      ));
      this._appendLog(`[bridge] 排队请求被取消 op=${op}`);
      return;
    }
    // 已被 _pump 取走、正在 _ensureStarted 等待：标记 settle，_pump 恢复后会跳过
    item.reject(new EngineError(
      'cancelled',
      `工具调用已取消（op=${op}），请求尚未派发给引擎。`,
      { detail: { op } },
    ));
    this._appendLog(`[bridge] 启动等待中的请求被取消 op=${op}`);
  }

  /* ------------------------------------------------------------------ */
  /* 内部：启动 / 重启 / 队列                                             */
  /* ------------------------------------------------------------------ */

  async _ensureStarted() {
    if (this.stopped) throw new EngineError('engine_error', '引擎桥已停止（插件已卸载）');
    if (this.fatal) throw this.fatal;
    if (this.paused) {
      throw new EngineError('user_paused', this.pausedReason || '用户已按急停暂停电脑操作（lens 输入已冻结），请等待用户解除后再继续。');
    }
    // 正在退避重启：等它结束，避免和重启流程抢着 spawn
    if (this._restartPromise) await this._restartPromise;
    if (this.stopped) throw new EngineError('engine_error', '引擎桥已停止（插件已卸载）');
    if (this.fatal) throw this.fatal;
    if (this._proc && this._ready) {
      await this._ready.promise;
      return;
    }
    this._spawnOnce();
    await this._ready.promise;
  }

  _spawnOnce() {
    const args = this.spawnArgs;
    let child;
    try {
      child = this.spawnImpl(this.command, args, {
        cwd: this.cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...this.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
    } catch (cause) {
      throw new EngineError('engine_error', `无法启动引擎进程：${cause?.message ?? cause}`, {
        detail: { command: this.command, args, log: this.logPath },
        cause,
      });
    }
    this._proc = child;
    this.started = true;
    const ready = createDeferred();
    this._ready = ready;
    this._attach(child, ready);
    this._appendLog(`[bridge] 启动引擎 pid=${child.pid ?? '?'} :: ${this.command} ${args.join(' ')}`);
    return child;
  }

  _attach(child, ready) {
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    child.once('spawn', () => {
      this.logger.debug?.(`引擎已启动 pid=${child.pid}`);
      ready.resolve();
    });

    child.once('error', (cause) => {
      const error = new EngineError('engine_error', `引擎进程启动/运行失败：${cause?.message ?? cause}`, {
        detail: { command: this.command, args: this.spawnArgs, log: this.logPath },
        cause,
      });
      ready.reject(error);
      this._onChildGone(child, null, null, cause);
    });

    // stdout 按行切分。大响应（几百 KB 的 texts/controls）会分成几十块到达：
    // 老写法 `buffer += chunk` + 每次全量 indexOf 每块都要把整段字符串摊平一遍，
    // 整体退化成 O(n²)（实测 400KB 分 8KB 块 ≈ 11ms，1MB ≈ 67ms）。
    // 改成「片段数组 + 只在真的出现行尾时拼一次」，每条消息只做一次 O(n) 拼接。
    let pending = []; // 还没见到 '\n' 的片段
    let pendingLen = 0;
    // 超长行（>4MiB）不能直接清空缓冲：那样响应就永久丢了，请求只能干等到超时。
    // 改为进入丢弃模式，丢到下一个 '\n' 再恢复解析；同时立刻以 engine_error 结束该请求。
    let discarding = false;
    child.stdout?.on('data', (chunk) => {
      let rest = chunk;
      let index;
      while (rest.length > 0 && (index = rest.indexOf('\n')) >= 0) {
        const head = rest.slice(0, index);
        rest = rest.slice(index + 1);
        let line;
        if (pendingLen > 0) {
          pending.push(head);
          line = pending.join('');
          pending = [];
          pendingLen = 0;
        } else {
          line = head;
        }
        if (discarding) {
          discarding = false; // 超长行的结尾：整行已丢弃，从这里恢复正常解析
          continue;
        }
        line = line.replace(/\r$/, '').trim();
        if (line) this._onLine(line);
      }
      if (rest.length > 0 && !discarding) {
        pending.push(rest);
        pendingLen += rest.length;
        // 引擎不该吐超长行；防止缓冲无限增长
        if (pendingLen > MAX_STDOUT_LINE) {
          discarding = true;
          pending = [];
          pendingLen = 0;
          this.logger.warn?.(`引擎 stdout 单行超过 ${MAX_STDOUT_LINE} 字节，进入丢弃模式直到下一个换行`);
          this._failOversized();
        }
      }
    });
    child.stdout?.on('error', (cause) => this.logger.debug?.(`读引擎 stdout 失败：${cause?.message ?? cause}`));

    child.stderr?.on('data', (chunk) => this._appendStderr(String(chunk)));
    child.stderr?.on('error', () => {});

    child.stdin?.on('error', (cause) => {
      // 引擎已退出时写 stdin 会 EPIPE；真正的错误由 exit 流程统一处理
      this.logger.debug?.(`引擎 stdin 错误：${cause?.message ?? cause}`);
    });

    child.once('exit', (code, signal) => this._onChildGone(child, code, signal, null));
  }

  _onChildGone(child, code, signal, cause) {
    if (this._proc !== child) return; // 旧进程（已被替换/主动 kill）
    this._proc = null;
    const detail = { code, signal, log: this.logPath };
    const tail = this._stderrTail.slice(-8).join('\n');
    const reason = cause?.message
      ? `引擎进程无法运行：${cause.message}`
      : `引擎进程意外退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`;
    const error = new EngineError('engine_error', `${reason}${tail ? `\n最后的 stderr：\n${tail}` : ''}`, { detail });
    this._finalizeReady(error);
    this._cleanupStale();
    this._appendLog(`[bridge] 引擎退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`);

    const inflight = this._inflight;
    this._clearInflight();
    inflight?.item.reject(error);
    if (this.stopped) {
      this._rejectAll(new EngineError('engine_error', '引擎桥已停止（插件已卸载）'));
      return;
    }
    // 只有还有人在排队时才自动重启；否则下一次请求会懒启动（对新会话更友好）
    if (this._queue.length > 0) this._beginRestart(reason);
  }

  /** 启动崩溃/超时后的重启流程（指数退避，最多 maxRestarts 次连续失败）。 */
  _beginRestart(reason) {
    if (this._restartPromise || this.stopped || this.fatal) return;
    const promise = (async () => {
      await this._killChild();
      while (!this.stopped && !this.fatal && !this.paused) {
        if (this.restarts >= this.maxRestarts) {
          this.fatal = new EngineError(
            'engine_error',
            `引擎连续 ${this.restarts} 次重启失败，已停止自动重启。`
              + `原因：${reason}。请查看日志 ${this.logPath}，修好后重载插件。`,
            { detail: { reason, log: this.logPath } },
          );
          this.logger.error?.(this.fatal.message);
          this._rejectAll(this.fatal);
          return;
        }
        this.restarts += 1;
        const delay = Math.min(4_000, 250 * 2 ** (this.restarts - 1));
        this.logger.warn?.(`引擎重启（第 ${this.restarts}/${this.maxRestarts} 次，${delay}ms 后）：${reason}`);
        await sleep(delay);
        if (this.stopped || this.fatal || this.paused) return;
        try {
          this._spawnOnce();
          await this._ready.promise;
          this.logger.info?.(`引擎已重启 pid=${this._proc?.pid ?? '?'}`);
          return;
        } catch (error) {
          this.logger.warn?.(`引擎重启失败（第 ${this.restarts}/${this.maxRestarts} 次）：${error?.message ?? error}`);
          await this._killChild();
        }
      }
    })();
    this._restartPromise = promise;
    this._restarting = true;
    promise
      .catch((error) => this.logger.error?.(`重启流程异常：${error?.message ?? error}`))
      .finally(() => {
        this._restarting = false;
        this._restartPromise = null;
        // 重启「成功」但引擎随即又退出：此时 exit 事件已被重启流程吞掉，再试一轮
        if (!this._proc && !this.stopped && !this.fatal && this._queue.length > 0) {
          this._beginRestart('重启后引擎再次退出');
          return;
        }
        this._pump();
      });
  }

  async _killChild() {
    this._cleanupStale();
    const child = this._proc;
    this._proc = null;
    this._finalizeReady(new EngineError('engine_error', '引擎重启中'));
    if (!child) return;
    const exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    // 先杀进程树再关 stdin：引擎如果一看到 stdin EOF 就自己退出，之后 taskkill 就找不到
    // 它的子进程了，OCR 的 powershell 会变成孤儿（R1-10）。
    if (!killProcessTree(child.pid)) {
      try {
        child.kill('SIGKILL');
      } catch {
        try {
          child.kill();
        } catch {
          // 已退出
        }
      }
    }
    await Promise.race([exited, sleep(2_000)]);
  }

  async _pump() {
    if (this._pumping || this.stopped || this.fatal) return;
    this._pumping = true;
    try {
      while (!this.stopped && !this.fatal && !this._inflight) {
        const item = this._queue.shift();
        if (!item) break;
        if (item.settled) continue; // 等启动期间已被取消
        try {
          if (item.allowPaused && this.paused && this.running) {
            // 暂停中只读查询：引擎进程还活着，直接派发，不触发 _ensureStarted 的 paused 拒绝
            if (!item.settled) this._dispatch(item);
            continue;
          }
          await this._ensureStarted();
        } catch (error) {
          item.reject(error instanceof EngineError ? error : new EngineError('engine_error', String(error?.message ?? error), { cause: error }));
          continue;
        }
        if (item.settled) continue; // 等启动期间被 abort：不再派发
        if (this.stopped || this.fatal) {
          item.reject(this.fatal ?? new EngineError('engine_error', '引擎桥已停止（插件已卸载）'));
          break;
        }
        this._dispatch(item);
      }
    } finally {
      this._pumping = false;
    }
  }

  _dispatch(item) {
    if (item.settled) return;
    if (!this._proc?.stdin) {
      item.reject(new EngineError('engine_error', '引擎进程不可写（stdin 缺失），请重载插件。', { detail: { log: this.logPath } }));
      this._beginRestart('stdin 缺失');
      return;
    }
    const id = `r${this.nextId++}`;
    let cancelPath = null;
    let args = item.args ?? {};
    if (CANCELLABLE_OPS.has(item.op)) {
      cancelPath = this._makeCancelPath(id);
      item.cancelPath = cancelPath;
      args = { ...args, _cancel_file: cancelPath };
    }
    // 不 unref：请求超时必须一定触发（unref 后若事件循环没有其它句柄，定时器永远不跑）
    const timer = setTimeout(() => this._onTimeout(id, item), item.timeoutMs);
    this._inflight = { id, item, timer, cancelPath };
    const line = `${JSON.stringify({ id, op: item.op, args })}\n`;
    try {
      this._proc?.stdin?.write(line, 'utf8', (error) => {
        if (error) this._onWriteError(id, error);
      });
    } catch (error) {
      this._onWriteError(id, error);
    }
  }

  /**
   * stdout 单行超限：该响应已无法解析，立刻用 engine_error 结束在途请求（不要干等超时）。
   * 引擎本身还活着，丢掉这条超长行后解析会在下一个换行处恢复，所以不重启。
   */
  _failOversized() {
    const inflight = this._inflight;
    if (!inflight) return;
    this._clearInflight();
    const error = new EngineError(
      'engine_error',
      `引擎响应单行超过 4MiB（${MAX_STDOUT_LINE} 字节），已丢弃该响应（多半是 max_texts / 截图区域过大）。`
        + '请缩小请求范围后重试；若持续出现请查看日志。',
      { detail: { op: inflight.item.op, limit: MAX_STDOUT_LINE, log: this.logPath } },
    );
    this._appendLog(`[bridge] 引擎响应过大 op=${inflight.item.op}（>${MAX_STDOUT_LINE} 字节），已丢弃并结束该请求`);
    inflight.item.reject(error);
    this._pump();
  }

  _onTimeout(id, item) {
    if (this._inflight?.id !== id) return;
    this._clearInflight();
    const ms = item.timeoutMs;
    if (item.noRestartOnTimeout) {
      // 只读/辅助请求超时：只结束请求，不重启引擎（避免把暂停中的屏上停止按钮进程杀掉）
      item.reject(
        new EngineError('timeout', `引擎在 ${ms}ms 内没有响应（op=${item.op}）。`, {
          detail: { op: item.op, timeoutMs: ms, log: this.logPath },
        }),
      );
      this._pump();
      return;
    }
    this.logger.warn?.(`引擎请求超时 op=${item.op}（${ms}ms），重启引擎`);
    item.reject(
      new EngineError(
        'timeout',
        `引擎在 ${ms}ms 内没有响应（op=${item.op}），已自动重启引擎。可重试；若持续超时请查看日志 ${this.logPath}。`,
        { detail: { op: item.op, timeoutMs: ms, log: this.logPath } },
      ),
    );
    this._beginRestart(`请求超时 op=${item.op}`);
  }

  _onWriteError(id, cause) {
    if (this._inflight?.id !== id) return;
    const item = this._inflight.item;
    this._clearInflight();
    item.reject(
      new EngineError('engine_error', `写入引擎 stdin 失败：${cause?.message ?? cause}，已重启引擎。`, {
        detail: { log: this.logPath },
        cause,
      }),
    );
    this._beginRestart('写入 stdin 失败');
  }

  _onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.logger.debug?.(`忽略引擎非 JSON 输出：${line.slice(0, 200)}`);
      return;
    }
    if (!message || typeof message !== 'object') return;
    // 无 id 的主动事件行（overlay 停止按钮等）：交给 onEvent，不参与请求配对。
    if (typeof message.event === 'string' && (message.id === undefined || message.id === null)) {
      try {
        this.onEvent?.(message);
      } catch (error) {
        this.logger.warn?.(`处理引擎事件 ${message.event} 失败：${error?.message ?? error}`);
      }
      return;
    }
    if (message.id !== undefined && message.id !== null) {
      const key = String(message.id);
      const stale = this._stale.get(key);
      if (stale) {
        this._stale.delete(key);
        this._cleanupCancelFile(stale.path);
        this.logger.debug?.(`忽略已取消请求的迟到响应 id=${key} op=${stale.op}`);
        return;
      }
    }
    const inflight = this._inflight;
    if (!inflight) {
      this.logger.debug?.(`忽略无人等待的引擎输出：${line.slice(0, 200)}`);
      return;
    }
    const same = message.id === inflight.id || String(message.id) === String(inflight.id);
    if (!same) {
      this.logger.warn?.(`引擎响应 id 不匹配（期望 ${inflight.id}，收到 ${message.id}），已丢弃`);
      return;
    }
    this._clearInflight();
    this.restarts = 0; // 一次成功往返即视为恢复
    inflight.item.resolve(message);
    this._pump();
  }

  _clearInflight() {
    const inflight = this._inflight;
    this._inflight = null;
    if (inflight?.timer) clearTimeout(inflight.timer);
    return inflight;
  }

  _finalizeReady(error) {
    const ready = this._ready;
    this._ready = null;
    ready?.reject(error);
  }

  _rejectAll(error) {
    const queued = this._queue.splice(0);
    for (const item of queued) item.reject(error);
    const inflight = this._clearInflight();
    inflight?.item.reject(error);
  }

  /* ------------------------------------------------------------------ */
  /* 内部：日志                                                          */
  /* ------------------------------------------------------------------ */

  _appendStderr(chunk) {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line) continue;
      this._stderrTail.push(line);
      if (this._stderrTail.length > 40) this._stderrTail.shift();
    }
    this._appendLog(chunk);
  }

  _appendLog(text) {
    if (this._logBroken) return;
    try {
      if (!this._logStream) {
        fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
        this._logStream = fs.createWriteStream(this.logPath, { flags: 'a' });
        this._logStream.on('error', () => {
          this._logBroken = true;
          this._logStream = null;
        });
      }
      const stamp = new Date().toISOString();
      const body = String(text).replace(/\s+$/, '');
      if (body) this._logStream.write(`[${stamp}] ${body}\n`);
    } catch {
      this._logBroken = true;
    }
  }

  _closeLog() {
    try {
      this._logStream?.end();
    } catch {
      // ignore
    }
    this._logStream = null;
  }
}
