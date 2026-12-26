// dsh-lens · 全局热键：语音插话 + 急停（v1.9.0）
//
// 两个全局热键（默认 Ctrl+Alt+Z 说话 / Ctrl+Alt+X 急停），由常驻的 Python 助手
// （engine/hotkey_helper.py）注册；助手只负责热键与麦克风录音，Node 侧负责：
//   - 语音：录音 WAV → DSH 官方 speechToText 识别 → 作为 user 消息以 steer 模式
//     插进「正在运行」的会话（下一步模型就能看到，不必等这一轮跑完）；
//   - 急停：冻结 lens 输入（bridge.paused）并打断正在执行的引擎操作，取消所有
//     正在运行的会话；再按一次解除冻结。
//
// 目标会话规则（语音插话；2026-12-26 用户定的优先级）：
//   1. 用户显式点选（会话行麦克风按钮：单击 = 下一条语音发它；2 秒内双击 = 锁定，之后每条都发它；
//      再点已选中的会话 = 取消）→ 发给它；
//   2. 有在运行中的普通会话 → 发给它（多个时：DSH 窗口标题对上的运行中会话 > 同预设 > 最近活跃）；
//   3. 没有在跑的 → DSH 窗口标题对应的当前会话（你开着哪个就发哪个）；
//   4. 上次语音成功发到的会话（记住上次）；
//   5. 最近活跃的普通会话（当作新一轮；急停后可以先说话再继续）；
//   6. 连普通会话都没有 → 不发。
// 急停则取消所有运行中的普通会话，不区分预设。

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeVoiceIndicator } from './config.js';
import { SETTINGS_DEFAULTS, SETTINGS_FILE } from './settings.js';
import {
  VOICE_TARGET_FILE,
  VoiceTargetSelector,
  getActiveVoiceController,
  setActiveVoiceController,
} from './voice-target.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 语音插话消息前缀：让模型知道这是用户中途补充，而不是新任务。 */
export const VOICE_PREFIX = '[用户语音插话] ';

/** 默认热键（与 config.js 的 DEFAULTS.hotkeys 保持一致）。 */
export const HOTKEY_DEFAULTS = Object.freeze({
  enabled: false,
  talk: 'Ctrl+Alt+Z',
  panic: 'Ctrl+Alt+X',
  maxSeconds: 60,
  doubleEsc: true,
  doubleEscMs: 450,
  voiceIndicator: true,
  voiceIndicatorPosition: 'top-center',
});

const HELPER_RESTART_LIMIT = 3;
const HELPER_RESTART_DELAY_MS = 1_500;
const TRANSCRIBE_TIMEOUT_MS = 120_000;
const PROMPT_TIMEOUT_MS = 15_000;

function silentLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

/** 先 ctx.get 再直接取属性；真实 Cordis 里未 inject 的服务直接读属性可能抛错。 */
export function getService(ctx, name) {
  let viaGet = null;
  try {
    viaGet = ctx?.get?.(name) ?? null;
  } catch {
    viaGet = null;
  }
  if (viaGet !== null && viaGet !== undefined) return viaGet;
  try {
    return ctx?.[name] ?? null;
  } catch {
    return null;
  }
}

/** 子代理会话不能从普通 Session 接口 steer，也不算「正在运行的普通会话」。 */
export function isSubagentAgent(agent) {
  const header = agent?.session?.header;
  if (!header) return false;
  return header.origin === 'subagent' || header.parentSession !== undefined;
}

export function presetOfAgent(agent) {
  const header = agent?.session?.header;
  return typeof header?.agentPreset === 'string' && header.agentPreset ? header.agentPreset : null;
}

function isOrdinaryItem(item) {
  return Boolean(item
    && item.sessionId !== undefined
    && item.parentSessionId === undefined
    && item.origin === undefined
    && item.blank !== true);
}

function titleOfItem(item) {
  const values = item?.projections?.values;
  return values && typeof values.title === 'string' ? values.title.trim() : '';
}

/** 浮窗/提示里显示的短标题（只给标题，不露 sessionId；过长截断）。 */
export function shortTargetTitle(title, max = 30) {
  const clean = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

/** 某个会话 id 是否在当前列表的普通会话里；列表不可用（null）返回 null（不知道）。 */
export function ordinarySessionExists(listItems, sessionId) {
  if (!Array.isArray(listItems)) return null;
  const id = String(sessionId);
  return listItems.some((item) => isOrdinaryItem(item) && String(item.sessionId) === id);
}

/**
 * 选语音插话的目标会话（纯函数，方便单测）。
 * 优先级：用户点选（once/locked）> 运行中会话 > 窗口标题对应的当前会话 > 上次语音目标 > 最近活跃。
 * @param {{
 *   agents?: object[], listItems?: object[]|null, ownPreset?: string|null,
 *   voiceTarget?: {mode?: string, sessionId?: string|null, title?: string}|null,
 *   windowTitle?: string|null, lastVoiceSessionId?: string|null,
 * }} input
 * @returns {{ok: boolean, sessionId?: string, reason?: string, candidates?: number, by?: string, title?: string}}
 */
export function pickSteerTarget({
  agents,
  listItems = null,
  ownPreset = null,
  voiceTarget = null,
  windowTitle = null,
  lastVoiceSessionId = null,
} = {}) {
  const running = (Array.isArray(agents) ? agents : [])
    .filter((agent) => agent && agent.status === 'running' && !isSubagentAgent(agent));
  const runningIds = new Set(running.map((agent) => String(agent.id)));
  const ordinary = Array.isArray(listItems) ? listItems.filter(isOrdinaryItem) : null;
  const itemOf = (sessionId) => (ordinary
    ? ordinary.find((item) => String(item.sessionId) === String(sessionId)) ?? null
    : null);
  const titleOf = (sessionId) => {
    const item = itemOf(sessionId);
    return item ? titleOfItem(item) : '';
  };
  const updatedAtMap = new Map();
  for (const item of Array.isArray(listItems) ? listItems : []) {
    if (item && item.sessionId !== undefined) updatedAtMap.set(String(item.sessionId), Number(item.updatedAt) || 0);
  }
  const matchWindow = (items) => {
    if (typeof windowTitle !== 'string' || !windowTitle.trim()) return null;
    const wt = windowTitle.trim();
    const matched = items.filter((item) => {
      const title = titleOfItem(item);
      return Boolean(title) && wt.startsWith(`${title} — `);
    });
    if (matched.length === 0) return null;
    if (matched.length === 1) return matched[0];
    // 同名标题：运行中 > 上次语音目标 > 最近活跃。
    const score = (item) => {
      const id = String(item.sessionId);
      let value = 0;
      if (runningIds.has(id)) value += 2;
      if (lastVoiceSessionId && String(lastVoiceSessionId) === id) value += 1;
      return value;
    };
    return [...matched].sort((a, b) => {
      const diff = score(b) - score(a);
      if (diff !== 0) return diff;
      return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
    })[0];
  };

  // 1) 用户显式点选（会话行按钮）。列表可用时要求会话仍存在；列表取不到时先信用户选择。
  const selected = voiceTarget && (voiceTarget.mode === 'once' || voiceTarget.mode === 'locked')
    ? (typeof voiceTarget.sessionId === 'string' && voiceTarget.sessionId ? voiceTarget.sessionId : null)
    : null;
  if (selected) {
    const exists = ordinary ? ordinary.some((item) => String(item.sessionId) === selected) : true;
    if (exists) {
      return {
        ok: true,
        sessionId: selected,
        candidates: running.length,
        by: voiceTarget.mode === 'locked' ? 'user_lock' : 'user_once',
        title: titleOf(selected) || (typeof voiceTarget.title === 'string' ? voiceTarget.title : ''),
      };
    }
  }

  // 2) 有运行中的普通会话：优先发它。
  if (running.length > 0) {
    if (running.length === 1) {
      const id = String(running[0].id);
      return { ok: true, sessionId: id, candidates: 1, by: 'only', title: titleOf(id) };
    }
    if (ordinary) {
      const runItems = ordinary.filter((item) => runningIds.has(String(item.sessionId)));
      const viaWindow = matchWindow(runItems);
      if (viaWindow) {
        return { ok: true, sessionId: String(viaWindow.sessionId), candidates: running.length, by: 'window', title: titleOfItem(viaWindow) };
      }
    }
    let pool = running;
    let byPreset = false;
    if (ownPreset) {
      const same = running.filter((agent) => presetOfAgent(agent) === ownPreset);
      if (same.length > 0) {
        pool = same;
        byPreset = same.length < running.length;
      }
    }
    if (pool.length === 1) {
      const id = String(pool[0].id);
      return { ok: true, sessionId: id, candidates: running.length, by: byPreset ? 'preset' : 'only', title: titleOf(id) };
    }
    const ordered = [...pool].sort((a, b) => {
      const ta = updatedAtMap.get(String(a.id)) ?? 0;
      const tb = updatedAtMap.get(String(b.id)) ?? 0;
      return tb - ta;
    });
    const id = String(ordered[0].id);
    return {
      ok: true,
      sessionId: id,
      candidates: running.length,
      by: byPreset ? 'preset+recent' : 'recent',
      title: titleOf(id),
    };
  }

  // 3) 没有运行中的：跟随 DSH 窗口标题对应的会话（当前打开的会话）。
  if (ordinary) {
    const viaWindow = matchWindow(ordinary);
    if (viaWindow) {
      return { ok: true, sessionId: String(viaWindow.sessionId), candidates: 0, by: 'window', title: titleOfItem(viaWindow) };
    }
  }

  // 4) 记住上次语音成功的会话（还存在时）。
  if (lastVoiceSessionId && ordinary && ordinary.some((item) => String(item.sessionId) === String(lastVoiceSessionId))) {
    const id = String(lastVoiceSessionId);
    return { ok: true, sessionId: id, candidates: 0, by: 'last_voice', title: titleOf(id) };
  }

  // 5) 交给最近活跃的普通会话（当作新一轮）。
  if (ordinary && ordinary.length > 0) {
    const sorted = [...ordinary].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    return { ok: true, sessionId: String(sorted[0].sessionId), candidates: 0, by: 'last_active', title: titleOfItem(sorted[0]) };
  }
  return { ok: false, reason: 'no_running', candidates: 0 };
}

/** 从插件的 ctx 读它所在的预设 id（拿不到就 null，不影响功能）。 */
export function ownPresetOf(ctx) {
  try {
    const service = getService(ctx, 'agentPresets');
    if (service && typeof service.composedPreset === 'function') {
      const id = service.composedPreset(ctx);
      if (typeof id === 'string' && id) return id;
    }
  } catch {
    // 读不到就退回「最近活跃」
  }
  return null;
}

function isAbortLike(error) {
  return error?.name === 'AbortError' || error?.name === 'TimeoutError';
}

/** 读 Lens 设置里的 voiceMuteOthers（说话时静音其他应用）；缺文件/坏 JSON 时用默认值（开）。 */
function readVoiceMuteOthers(settingsFile) {
  if (!settingsFile) return SETTINGS_DEFAULTS.voiceMuteOthers;
  try {
    const raw = JSON.parse(String(fs.readFileSync(settingsFile, 'utf8')).replace(/^\uFEFF/, ''));
    if (raw && typeof raw === 'object' && typeof raw.voiceMuteOthers === 'boolean') return raw.voiceMuteOthers;
  } catch {
    // 缺文件/坏 JSON：按默认值
  }
  return SETTINGS_DEFAULTS.voiceMuteOthers;
}

/**
 * 控制器：管理热键助手进程与事件。可单独实例化做测试（注入 spawnImpl / ctx）。
 */
export class HotkeyController {
  constructor(options = {}) {
    this.ctx = options.ctx ?? null;
    this.config = options.config ?? {};
    this.home = options.home ?? null;
    this.logger = { ...silentLogger(), ...(options.logger ?? {}) };
    this.bridge = options.bridge ?? null;
    this.python = options.python ?? null;
    this.helperPath = options.helperPath ?? path.join(PLUGIN_ROOT, 'engine', 'hotkey_helper.py');
    this.spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;

    const hotkeys = this.config.hotkeys ?? HOTKEY_DEFAULTS;
    this.enabled = Boolean(hotkeys.enabled);
    this.talk = hotkeys.talk ?? HOTKEY_DEFAULTS.talk;
    this.panic = hotkeys.panic ?? HOTKEY_DEFAULTS.panic;
    this.maxSeconds = Number.isFinite(Number(hotkeys.maxSeconds)) ? Number(hotkeys.maxSeconds) : HOTKEY_DEFAULTS.maxSeconds;
    this.doubleEsc = hotkeys.doubleEsc !== false;
    this.doubleEscMs = Number.isFinite(Number(hotkeys.doubleEscMs)) ? Number(hotkeys.doubleEscMs) : HOTKEY_DEFAULTS.doubleEscMs;

    // 语音输入状态小浮窗（v1.12.0）：默认开启；voiceIndicator 可写 bool 或 { enabled, position }。
    // 与 config.js 共用 normalizeVoiceIndicator：绕过 normalizeConfig 直接用原始对象构造时
    // （如 enabled:"false" / "off" 字符串）结果也一致。
    const indicator = normalizeVoiceIndicator(hotkeys.voiceIndicator, hotkeys.voiceIndicatorPosition);
    this.voiceIndicator = indicator.enabled;
    this.voiceIndicatorPosition = indicator.position;
    this.lastIndicator = null;

    this.voiceDir = this.home ? path.join(this.home, 'voice') : null;
    this.settingsFile = this.home ? path.join(this.home, SETTINGS_FILE) : null;
    this.logPath = this.home ? path.join(this.home, 'hotkeys.log') : null;
    this.audioDuckReady = false;
    this.ownPreset = ownPresetOf(this.ctx);

    this.helper = null;
    this.helperState = this.enabled ? 'stopped' : 'disabled';
    this.frozen = false;
    this.recording = false;
    this.sent = 0;
    this.processed = 0;
    this.pending = 0;
    this.state = 'idle';
    this.doubleEscReady = false;
    this.lastError = null;
    this.lastEvent = null;
    this.disposed = false;
    this.restarts = 0;
    this.restartTimer = null;
    this.queue = Promise.resolve();
    this.voiceEpoch = 0;

    // 语音目标：用户点选（once/locked）+ 上次语音目标；窗口标题探测（需要助手支持）。
    this.windowTitleReady = false;
    this.windowProbeSeq = 0;
    this.windowProbes = new Map();
    this.voiceTarget = new VoiceTargetSelector({
      persistPath: this.home ? path.join(this.home, VOICE_TARGET_FILE) : null,
      logger: this.logger,
    });
    this.lastVoiceSessionId = null;
    this.lastTarget = null;
  }

  /** 写一行日志到 <home>/hotkeys.log 并转给宿主 logger。 */
  log(message) {
    const line = `${new Date().toISOString()} ${message}`;
    this.lastEvent = line;
    try {
      if (this.logPath) {
        fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
        fs.appendFileSync(this.logPath, `${line}\n`, 'utf8');
      }
    } catch {
      // 日志失败不影响主流程
    }
    try {
      this.logger.info?.(`[hotkeys] ${message}`);
    } catch {
      // ignore
    }
  }

  setError(message) {
    this.lastError = String(message ?? '未知错误');
    this.log(`错误：${this.lastError}`);
  }

  /** 启动热键助手（只做一次；失败不抛）。 */
  start() {
    if (!this.enabled || this.disposed) return;
    setActiveVoiceController(this);
    if (this.helper) return;
    if (!this.python) {
      this.helperState = 'failed';
      this.setError('找不到可用的 Python，无法启动热键助手');
      return;
    }
    this._spawnHelper();
  }

  _spawnHelper() {
    this.restartTimer = null;
    if (this.disposed) return;
    const args = [
      '-u',
      this.helperPath,
      '--talk',
      this.talk,
      '--panic',
      this.panic,
      '--out-dir',
      this.voiceDir,
      '--max-seconds',
      String(this.maxSeconds),
      '--double-esc-ms',
      String(this.doubleEsc ? this.doubleEscMs : 0),
    ];
    if (this.settingsFile) args.push('--settings-file', this.settingsFile);
    if (this.voiceIndicator) args.push('--indicator-position', this.voiceIndicatorPosition);
    else args.push('--no-indicator');
    let child;
    try {
      child = this.spawnImpl(this.python, args, {
        cwd: PLUGIN_ROOT,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
    } catch (error) {
      this.helperState = 'failed';
      this.setError(`启动热键助手失败：${error?.message ?? error}`);
      return;
    }
    this.helper = child;
    this.helperState = 'starting';
    this.recording = false;
    this.talkReady = false;
    this.panicReady = false;
    this.doubleEscReady = false;
    this.log(`启动热键助手 pid=${child.pid ?? '?'}（说话 ${this.talk}，急停 ${this.panic}）`);

    let pending = '';
    const handleLine = (line) => {
      const text = String(line ?? '').trim();
      if (!text) return;
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        this.log(`忽略助手非 JSON 输出：${text.slice(0, 200)}`);
        return;
      }
      this._onEvent(event);
    };

    try {
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => {
        pending += String(chunk);
        let index;
        while ((index = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, index).replace(/\r$/, '');
          pending = pending.slice(index + 1);
          handleLine(line);
        }
        if (pending.length > 1_000_000) pending = '';
      });
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on('data', (chunk) => {
        for (const line of String(chunk).split(/\r?\n/)) {
          if (line.trim()) this.log(`helper: ${line.trim().slice(0, 500)}`);
        }
      });
      child.stdin?.on?.('error', (error) => this.log(`写入助手 stdin 失败：${error?.message ?? error}`));
      child.on?.('error', (error) => {
        this.setError(`热键助手进程错误：${error?.message ?? error}`);
        // spawn 失败（例如 python 不存在）时可能没有 exit 事件：按助手退出处理，触发重试/失败状态。
        this._onHelperExit(child, null, null);
      });
      child.on?.('exit', (code, signal) => this._onHelperExit(child, code, signal));
    } catch (error) {
      this.setError(`监听热键助手失败：${error?.message ?? error}`);
    }
  }

  _onHelperExit(child, code, signal) {
    if (this.helper !== child) return;
    this.helper = null;
    this.recording = false;
    this.talkReady = false;
    this.panicReady = false;
    this.doubleEscReady = false;
    this.windowTitleReady = false;
    this.audioDuckReady = false;
    for (const id of [...this.windowProbes.keys()]) {
      const finish = this.windowProbes.get(id);
      try {
        finish?.(null);
      } catch {
        // 忽略：探测回调自身不抛
      }
    }
    if (this.state === 'recording' || this.state === 'transcribing') {
      this.state = this.frozen ? 'frozen' : 'idle';
    }
    this.helperState = 'stopped';
    this.log(`热键助手退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`);
    if (this.disposed || !this.enabled) return;
    if (this.fatalHelperError) {
      this.helperState = 'failed';
      return;
    }
    if (this.restarts >= HELPER_RESTART_LIMIT) {
      this.helperState = 'failed';
      this.setError(`热键助手连续退出 ${this.restarts} 次，不再自动重启`);
      return;
    }
    this.restarts += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this._spawnHelper();
    }, HELPER_RESTART_DELAY_MS);
    if (typeof this.restartTimer.unref === 'function') this.restartTimer.unref();
  }

  _onEvent(event) {
    if (!event || typeof event !== 'object') return;
    switch (event.type) {
      case 'ready': {
        this.helperState = 'running';
        this.restarts = 0;
        this.fatalHelperError = false;
        const talkOk = event.talk_ok !== false && event.talk !== null;
        const panicOk = event.panic_ok !== false && event.panic !== null;
        this.talkReady = talkOk;
        this.panicReady = panicOk;
        this.doubleEscReady = event.double_esc === true;
        this.windowTitleReady = event.window_title === true;
        this.audioDuckReady = event.audio_duck === true;
        if (event.double_esc === true && typeof event.double_esc_ms === 'number'
          && Number.isFinite(event.double_esc_ms) && event.double_esc_ms > 0) {
          this.doubleEscMs = event.double_esc_ms;
        }
        if (!talkOk || !panicOk) {
          this.setError(`部分热键未注册成功（说话=${talkOk}，急停=${panicOk}）`);
        }
        this.log(`热键助手就绪（说话=${talkOk}，急停=${panicOk}，双击Esc=${this.doubleEscReady}）`);
        // 助手中途重启/就绪：把当前活动状态补显到小浮窗（录音中/识别中/冻结），或提示热键不可用。
        if (!talkOk) {
          this._indicateError('说话热键未注册', `可能被其它程序占用：${this.talk}`);
        } else if (this.frozen) {
          this._indicateFrozen();
        } else if (this.recording || this.state === 'recording') {
          this._indicateRecording();
        } else if (this.pending > 0 || this.state === 'transcribing') {
          this._indicateTranscribing();
        }
        break;
      }
      case 'talk': {
        if (event.state === 'recording') {
          if (this.frozen) {
            // 冻结期间不允许开录（若助手仍触发了说话键，立刻取消）
            this.recording = false;
            this.sendHelper({ cmd: 'cancel_recording' });
            this._indicateFrozen({ hint: `先按 ${this.panic} 解除冻结`, ttlMs: 3000 });
            break;
          }
          this.recording = true;
          this.state = 'recording';
          this.log('开始录音（再按一次说话键结束）');
          this._indicateRecording();
        } else {
          this.recording = false;
          if (this.state === 'recording') this.state = this.frozen ? 'frozen' : 'idle';
          // 不在这里改小浮窗：紧接着的 recorded / record_failed 会更新成「识别中…」或「录音失败」
        }
        break;
      }
      case 'recorded': {
        this.recording = false;
        this.processed += 1;
        this.state = this.frozen ? 'frozen' : 'transcribing';
        const epoch = this.voiceEpoch;
        this._enqueue(() => this._transcribeAndSteer(event.path, event.seconds, epoch));
        if (this.frozen) this._indicateFrozen({ text: '已冻结 · 语音已取消', ttlMs: 3500 });
        else this._indicateTranscribing();
        break;
      }
      case 'record_failed': {
        this.recording = false;
        this.state = this.pending > 0 ? 'transcribing' : 'idle';
        this.setError(`录音失败（${event.code ?? 'unknown'}）：${event.message ?? ''}`);
        this.beep('error');
        this._indicateError('录音失败', String(event.message || event.code || '未知错误'));
        break;
      }
      case 'panic': {
        // 急停/解除是控制通道，不能排在语音识别/steer 的串行队列后面（最长可等 120s+）。
        void this._handlePanic(event.source).catch((error) => {
          this.setError(`处理急停失败：${error?.message ?? error}`);
        });
        break;
      }
      case 'error': {
        this.setError(`${event.code ?? 'helper_error'}：${event.message ?? ''}`);
        if (event.code === 'hotkey_register_failed' || event.code === 'bad_hotkey') {
          // 单个热键注册失败：助手继续跑另一个；记录状态即可。
          if (event.which === 'talk') this.talkReady = false;
          if (event.which === 'panic') this.panicReady = false;
        }
        if (event.fatal) {
          if (event.code === 'already_running') {
            // 可能只是热重载时旧助手还没退干净：不当作永久失败，让退出处理重试几次（最多 3 次）。
            this.log('已有另一个热键助手在运行；稍后重试注册（若另一个 DSH 实例长期占用，会重试 3 次后放弃）。');
          } else {
            this.fatalHelperError = true;
            this.helperState = 'failed';
          }
        }
        break;
      }
      case 'window_title': {
        const finish = this.windowProbes.get(String(event.id ?? ''));
        if (finish) finish(event.title ?? null);
        break;
      }
      default:
        break;
    }
  }

  _enqueue(task) {
    this.pending += 1;
    this.queue = this.queue
      .then(task)
      .catch((error) => {
        const detail = String(error?.message ?? error);
        this.setError(`处理热键事件失败：${detail}`);
        this._indicateTerminalError('语音处理失败', detail);
      })
      .finally(() => {
        this.pending = Math.max(0, this.pending - 1);
        if (this.pending === 0 && !this.recording) {
          this.state = this.frozen ? 'frozen' : 'idle';
        } else if (this.pending > 0 && !this.recording && !this.frozen) {
          // 队列里还有下一条在识别/排队：回到「识别中…（排队 N）」
          this._indicateTranscribing();
        }
      });
    return this.queue;
  }

  /** 给助手发命令（beep 等）；助手不在就忽略。 */
  sendHelper(command) {
    const child = this.helper;
    if (!child?.stdin || child.stdin.destroyed) return false;
    try {
      child.stdin.write(`${JSON.stringify(command)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  beep(pattern) {
    this.sendHelper({ cmd: 'beep', pattern });
  }

  /** 语音状态小浮窗（v1.12.0）：把当前真实状态发给助手进程渲染；关闭时只记 lastIndicator。 */
  _indicate(spec) {
    if (!spec || typeof spec !== 'object') return;
    this.lastIndicator = spec;
    if (!this.voiceIndicator) return;
    this.sendHelper({ cmd: 'indicator', ...spec, position: this.voiceIndicatorPosition });
  }

  _indicateRecording() {
    this._indicate({ kind: 'recording', text: '录音中', hint: `再按 ${this.talk} 结束`, timer: true });
  }

  _indicateTranscribing() {
    const queued = Math.max(1, this.pending);
    if (queued > 1) {
      this._indicate({ kind: 'transcribing', text: `识别中…（排队 ${queued}）`, hint: '前面的说完会自动发送' });
    } else {
      this._indicate({ kind: 'transcribing', text: '识别中…', hint: '请稍候' });
    }
  }

  _indicateError(text, hint = '', ttlMs = 5000) {
    this._indicate({ kind: 'error', text, hint, ttlMs });
  }

  /**
   * 任务终态提示（已发送/失败/取消等）：若用户此时正在录下一条语音（this.recording），
   * 直接不发，避免上一条终态覆盖「录音中」并在 TTL 后让浮窗消失；助手侧保留原
   * recording spec 与本地计时（重发 recording 会重置计时，见 IndicatorState.show）。
   */
  _indicateTerminal(spec) {
    if (this.recording) return;
    this._indicate(spec);
  }

  _indicateTerminalError(text, hint = '', ttlMs = 5000) {
    this._indicateTerminal({ kind: 'error', text, hint, ttlMs });
  }

  _indicateFrozen(extra = {}) {
    const hint = extra.hint ?? `${this.panic} 解除`;
    this._indicate({ kind: 'frozen', text: extra.text ?? '已冻结', hint, ttlMs: extra.ttlMs ?? 4000 });
  }

  /** 急停/冻结期间在途语音被作废时的提示（冻结中 / 已解冻两种文案）。 */
  _indicateStale() {
    // 活跃录音优先：旧任务的取消提示不覆盖「录音中」。
    if (this.recording) return;
    if (this.frozen) {
      this._indicateFrozen({ text: '已冻结 · 语音已取消', ttlMs: 3500 });
    } else {
      this._indicate({ kind: 'info', text: '已取消（急停期间不发送）', ttlMs: 2600 });
    }
  }

  _staleVoice(epoch) {
    return this.frozen || (typeof epoch === 'number' && epoch !== this.voiceEpoch);
  }

  async _transcribeAndSteer(filePath, seconds, epoch) {
    if (!filePath) {
      this.setError('语音处理失败：缺少录音文件路径');
      this.beep('error');
      this._indicateTerminalError('语音处理失败', '缺少录音文件路径');
      return;
    }
    try {
      await this._transcribeAndSteerInner(filePath, seconds, epoch);
    } catch (error) {
      // 兜底：任何未预期异常（例如宿主 agents.list() 抛错）都必须给出错误终态，
      // 不能把「识别中…」永久留在浮窗上。
      const detail = String(error?.message ?? error);
      this.setError(`语音处理失败：${detail}`);
      this.beep('error');
      this._indicateTerminalError('语音处理失败', detail);
    }
  }

  async _transcribeAndSteerInner(filePath, seconds, epoch) {
    let audio;
    try {
      audio = await fsp.readFile(filePath);
    } catch (error) {
      this.setError(`读取录音失败：${error?.message ?? error}`);
      this.beep('error');
      this._indicateTerminalError('读取录音失败', String(error?.message ?? error));
      return;
    }
    // 隐私：读进内存后立刻删掉临时 WAV（和 DSH 语音输入一致，不留档）。
    try {
      await fsp.rm(filePath, { force: true });
    } catch {
      // 删不掉也不阻断
    }
    if (this._staleVoice(epoch)) {
      this.log('急停/冻结期间丢弃一条尚未识别的语音，不发送');
      this._indicateStale();
      return;
    }
    if (!audio || audio.length < 200) {
      this.setError('录音太短或为空，未发送');
      this.beep('error');
      this._indicateTerminalError('录音太短或为空', '未发送');
      return;
    }

    const speech = getService(this.ctx, 'speechToText');
    if (!speech || typeof speech.resolve !== 'function' || typeof speech.transcribe !== 'function') {
      this.setError('DSH 语音识别服务（speechToText）不可用：请在插件里启用 Voice input');
      this.beep('error');
      this._indicateTerminalError('语音识别服务不可用', '请在 DSH 里启用 Voice input');
      return;
    }
    let text = '';
    try {
      const spec = speech.resolve({ audio: new Uint8Array(audio) });
      const signal = AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS);
      const transcript = await speech.transcribe(spec, signal);
      text = String(transcript?.text ?? '').trim();
    } catch (error) {
      const detail = error?.code ? `${error.code}: ${error?.message ?? ''}` : (error?.message ?? String(error));
      this.setError(`语音识别失败：${detail}`);
      this.beep('error');
      this._indicateTerminalError('识别失败', detail);
      return;
    }
    if (this._staleVoice(epoch)) {
      this.log('急停/冻结期间丢弃已识别但未发送的语音');
      this._indicateStale();
      return;
    }
    if (!text) {
      this.setError('没有识别到文字，未发送');
      this.beep('error');
      this._indicateTerminalError('没有识别到文字', '未发送');
      return;
    }

    const target = await this._chooseTarget();
    if (this._staleVoice(epoch)) {
      this.log('急停/冻结期间取消语音插话，不发送');
      this._indicateStale();
      return;
    }
    if (!target.ok) {
      this.setError('当前没有可插话的会话，语音未发送');
      this.beep('no_session');
      this._indicateTerminalError('没有可插话的会话', '语音未发送');
      return;
    }
    const sessionController = getService(this.ctx, 'sessionController');
    if (!sessionController || typeof sessionController.prompt !== 'function') {
      this.setError('宿主没有 sessionController.prompt，无法插话');
      this.beep('error');
      this._indicateTerminalError('无法插话', '宿主没有 sessionController.prompt');
      return;
    }
    try {
      await sessionController.prompt({
        requestId: randomUUID(),
        sessionId: target.sessionId,
        mode: 'steer',
        content: [{ type: 'text', text: `${VOICE_PREFIX}${text}` }],
      }, AbortSignal.timeout(PROMPT_TIMEOUT_MS));
      this.sent += 1;
      this.lastError = null;
      this.beep('ok');
      const sentTitle = typeof target.title === 'string' ? target.title : '';
      const titleLabel = shortTargetTitle(sentTitle);
      this.lastVoiceSessionId = String(target.sessionId);
      this.lastTarget = {
        sessionId: String(target.sessionId),
        title: sentTitle,
        by: target.by,
        at: Date.now(),
      };
      // once 用掉即清；locked 保持（直到用户再点取消）。
      this.voiceTarget.consumeOnce(target.sessionId);
      this.log(`语音插话已发送到会话 ${target.sessionId}${titleLabel ? `「${titleLabel}」` : ''}（${text.length} 字；${seconds ?? '?'}s 录音；候选 ${target.candidates} 个；规则 ${target.by}）`);
      const fallbackHint = target.by === 'last_active' ? '已发到最近会话（开新一轮）' : '已插入运行中的会话';
      this._indicateTerminal({
        kind: 'success',
        text: '已发送',
        hint: titleLabel ? `→ 「${titleLabel}」` : fallbackHint,
        ttlMs: 2500,
      });
    } catch (error) {
      this.setError(`插话发送失败：${error?.message ?? error}`);
      this.beep('error');
      this._indicateTerminalError('插话发送失败', String(error?.message ?? error));
    }
  }

  /** 给 /lens/voice-target GET 用（含 sessionId 供界面行匹配；界面不显示它）。 */
  voiceTargetView() {
    const target = this.voiceTarget.snapshot();
    return { mode: target.mode, sessionId: target.sessionId, title: target.title };
  }

  /** 会话行按钮的一次点击（单击/双击由 VoiceTargetSelector 按 2 秒窗口判定）。 */
  clickVoiceTarget(input = {}) {
    if (!this.enabled) return { ok: false, error: { code: 'unavailable', message: '语音热键未启用' } };
    const result = this.voiceTarget.click(input);
    if (!result.ok) return result;
    const title = result.target?.title || '';
    const label = title ? `「${shortTargetTitle(title)}」` : '';
    if (result.action === 'armed') this.log(`语音目标：下一条语音发往${label || '所选会话'}`);
    else if (result.action === 'locked') this.log(`语音目标：已锁定到${label || '所选会话'}（之后每条语音都发它，再点取消）`);
    else if (result.action === 'unlocked') this.log(`语音目标：已取消锁定${label ? `（${label}）` : ''}`);
    else if (result.action === 'cancelled') this.log(`语音目标：已取消${label ? `（${label}）` : ''}`);
    return { ok: true, action: result.action, target: this.voiceTargetView() };
  }

  clearVoiceTarget(reason = '取消选择') {
    this.voiceTarget.clear();
    this.log(`语音目标：已清空（${reason}）`);
    return { ok: true, target: this.voiceTargetView() };
  }

  /** 问热键助手读 DSH 主窗口标题（只读；助手不支持/不在就立刻返回 null）。 */
  _probeWindowTitle(timeoutMs = 800) {
    if (!this.helper || !this.windowTitleReady) return Promise.resolve(null);
    const id = `w${++this.windowProbeSeq}`;
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        this.windowProbes.delete(id);
        if (timer) clearTimeout(timer);
        const text = typeof value === 'string' ? value.trim() : '';
        resolve(text || null);
      };
      timer = setTimeout(() => finish(null), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.windowProbes.set(id, finish);
      if (!this.sendHelper({ cmd: 'window_title', id })) finish(null);
    });
  }

  async _chooseTarget() {
    const agentsService = getService(this.ctx, 'agents');
    // 宿主 agents.list() 抛错时不吞：交给 _enqueue 的错误终态（方便定位宿主问题）。
    const agents = typeof agentsService?.list === 'function' ? agentsService.list() : [];
    const sessionController = getService(this.ctx, 'sessionController');
    const listPromise = sessionController && typeof sessionController.list === 'function'
      ? Promise.resolve()
        .then(() => sessionController.list({}, AbortSignal.timeout(2_000)))
        .then((result) => result?.items ?? null)
        .catch(() => null)
      : Promise.resolve(null);
    const [listItems, windowTitle] = await Promise.all([listPromise, this._probeWindowTitle()]);

    // 用户选中的目标 / 上次语音目标若已不存在（归档/删除）：清掉，避免一直挂在旧会话上。
    const selected = this.voiceTarget.snapshot();
    if (selected.mode !== 'none' && ordinarySessionExists(listItems, selected.sessionId) === false) {
      this.voiceTarget.clear();
      this.log(`语音目标：之前选中的会话「${shortTargetTitle(selected.title) || '?'}」已不存在，已取消选择`);
    }
    if (this.lastVoiceSessionId && ordinarySessionExists(listItems, this.lastVoiceSessionId) === false) {
      this.lastVoiceSessionId = null;
    }

    return pickSteerTarget({
      agents,
      listItems,
      ownPreset: this.ownPreset,
      voiceTarget: this.voiceTarget.snapshot(),
      windowTitle,
      lastVoiceSessionId: this.lastVoiceSessionId,
    });
  }

  /**
   * panic 事件（Ctrl+Alt+X 或双击 Esc）：
   *  * 双击 Esc 只做急停，已冻结时忽略（不能把别人的暂停解开）；
   *  * Ctrl+Alt+X 是急停/解除切换；
   *  * 事件不再排语音串行队列，避免转写/steer 卡住急停。
   */
  async _handlePanic(source = null) {
    if (source === 'double_esc') {
      if (this.frozen) {
        this.log('双击 Esc：lens 已处于冻结状态，忽略（双击 Esc 只急停，不解除）');
        this._indicateFrozen({ hint: `双击 Esc 只急停，按 ${this.panic} 解除`, ttlMs: 3000 });
        return;
      }
      await this.forcePanic('用户双击 Esc 急停');
      return;
    }
    if (this.frozen) {
      this.unfreeze();
      return;
    }
    await this.forcePanic();
  }

  /** 强制急停（屏上停止按钮等，不切换）：冻结 lens + 打断引擎 + 取消运行中会话。 */
  async forcePanic(reason = '用户按了急停', options = {}) {
    if (this.frozen) return;
    this.freeze(reason, options);
    await this._cancelRunning();
  }

  /** 与外部暂停状态同步（例如引擎侧检测到用户接管后由 Node 置暂停）。 */
  syncFrozen(frozen) {
    const flag = Boolean(frozen);
    const was = this.frozen;
    if (flag && !was) {
      // 进入冻结：作废在途语音转写/插话
      this.voiceEpoch += 1;
      this.recording = false;
      this._indicateFrozen({ ttlMs: 3500 });
    } else if (!flag && was) {
      this._indicate({ kind: 'success', text: '已解除冻结', ttlMs: 1800 });
    }
    this.frozen = flag;
    if (this.frozen) this.state = 'frozen';
    else if (this.state === 'frozen') this.state = 'idle';
  }

  /**
   * 冻结 lens：不再接受新的引擎请求，并打断正在执行的引擎操作。
   * options.interrupt === false 时只中断在途请求、保留引擎进程（屏上停止按钮需要
   * 继续存活并切换成「恢复」按钮；默认 Ctrl+Alt+X 急停仍会杀掉引擎进程）。
   */
  freeze(reason = '用户按了急停', options = {}) {
    this.frozen = true;
    this.voiceEpoch += 1;
    this.state = 'frozen';
    this.sendHelper({ cmd: 'cancel_recording' });
    this.recording = false;
    try {
      this.bridge?.setPaused?.(true, `${reason}：lens 的电脑操作已冻结，等用户解除。`, 'panic');
    } catch (error) {
      this.setError(`冻结 lens 失败：${error?.message ?? error}`);
    }
    try {
      this.bridge?.interrupt?.(reason, options?.interrupt === false ? { keepProcess: true } : undefined);
    } catch (error) {
      this.setError(`打断 lens 引擎失败：${error?.message ?? error}`);
    }
    this.beep('panic');
    this.log(`急停：${reason}；已冻结 lens 输入并中断正在执行的引擎操作`);
    const byButton = options?.interrupt === false || /屏上/.test(String(reason ?? ''));
    this._indicateFrozen({ hint: byButton ? `点「▶ 恢复」或 ${this.panic} 解除` : `${this.panic} 解除` });
  }

  unfreeze() {
    this.frozen = false;
    if (this.state === 'frozen') this.state = 'idle';
    try {
      this.bridge?.setPaused?.(false);
    } catch (error) {
      this.setError(`解除冻结失败：${error?.message ?? error}`);
    }
    // 若引擎还活着（例如用户接管而不是急停杀进程），同步解除引擎侧暂停状态
    try {
      if (this.bridge?.running && typeof this.bridge.request === 'function') {
        const bridge = this.bridge;
        void bridge.request('control', { action: 'resume' }, { timeoutMs: 5_000, noRestartOnTimeout: true })
          .catch((error) => {
            // 引擎被旧的长操作占住导致恢复同步超时：丢弃旧引擎连接，下次 lens 调用会起新引擎
            this.log(`恢复引擎 control resume 失败：${error?.message ?? error}；重置引擎连接`);
            try {
              if (bridge.running) bridge.interrupt?.('恢复引擎超时，重启引擎');
            } catch {
              // ignore
            }
          });
      }
    } catch {
      // 忽略：引擎可能已停
    }
    this.beep('unfreeze');
    this.log('急停已解除，lens 恢复可用');
    this._indicate({ kind: 'success', text: '已解除冻结', ttlMs: 1800 });
  }

  /** 外部恢复（lens_status action=resume）：解除冻结但不播放提示音。 */
  resume() {
    this.frozen = false;
    if (this.state === 'frozen') this.state = 'idle';
    try {
      this.bridge?.setPaused?.(false);
    } catch (error) {
      this.setError(`解除冻结失败：${error?.message ?? error}`);
    }
    this.log('已通过 lens_status 恢复 lens');
    this._indicate({ kind: 'success', text: '已解除冻结', ttlMs: 1800 });
  }

  /** 取消所有运行中的普通会话（保留待处理消息）。 */
  async _cancelRunning() {
    const sessionController = getService(this.ctx, 'sessionController');
    if (!sessionController || typeof sessionController.cancel !== 'function') {
      this.setError('宿主没有 sessionController.cancel，无法停止会话');
      return;
    }
    const agentsService = getService(this.ctx, 'agents');
    let targets = [];
    if (agentsService && typeof agentsService.list === 'function') {
      try {
        targets = agentsService.list()
          .filter((agent) => agent && agent.status === 'running' && !isSubagentAgent(agent))
          .map((agent) => String(agent.id));
      } catch (error) {
        this.setError(`读取运行中会话失败：${error?.message ?? error}`);
      }
    } else if (typeof sessionController.list === 'function') {
      try {
        const result = await sessionController.list({}, AbortSignal.timeout(2_000));
        targets = (result?.items ?? [])
          .filter((item) => item && item.running && item.parentSessionId === undefined && item.origin !== 'subagent')
          .map((item) => String(item.sessionId));
      } catch {
        targets = [];
      }
    }
    if (targets.length === 0) {
      this.log('急停：当前没有运行中的会话需要取消');
      return;
    }
    let cancelled = 0;
    for (const sessionId of targets) {
      try {
        sessionController.cancel({ sessionId });
        cancelled += 1;
      } catch (error) {
        this.setError(`取消会话 ${sessionId} 失败：${error?.message ?? error}`);
      }
    }
    this.log(`急停：已取消 ${cancelled}/${targets.length} 个运行中的会话`);
  }

  /** 给 lens_status 用的状态快照（必须是无损 JSON 可序列化的值；只给标题，不给 sessionId）。 */
  status() {
    const selected = this.voiceTarget.snapshot();
    return {
      enabled: this.enabled,
      talk: this.enabled ? this.talk : null,
      panic: this.enabled ? this.panic : null,
      max_seconds: this.maxSeconds,
      helper: this.helperState,
      frozen: this.frozen,
      recording: this.recording,
      state: this.state,
      pending: this.pending,
      talk_ready: this.enabled ? (this.talkReady ?? null) : null,
      panic_ready: this.enabled ? (this.panicReady ?? null) : null,
      double_esc: this.enabled ? this.doubleEsc : false,
      double_esc_ready: this.enabled ? this.doubleEscReady : false,
      double_esc_ms: this.doubleEscMs,
      voice_indicator: this.voiceIndicator,
      voice_indicator_position: this.voiceIndicator ? this.voiceIndicatorPosition : null,
      voice_mute_others: readVoiceMuteOthers(this.settingsFile),
      audio_duck_ready: this.enabled ? this.audioDuckReady : false,
      sent: this.sent,
      processed: this.processed,
      own_preset: this.ownPreset,
      voice_target: { mode: selected.mode, title: selected.mode === 'none' ? null : (selected.title || null) },
      last_target: this.lastTarget
        ? { title: this.lastTarget.title || null, by: this.lastTarget.by, at: this.lastTarget.at }
        : null,
      last_error: this.lastError,
      log_path: this.logPath,
    };
  }

  dispose() {
    this.disposed = true;
    if (getActiveVoiceController() === this) setActiveVoiceController(null);
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.helper;
    this.helper = null;
    this.helperState = 'stopped';
    if (!child) return;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify({ cmd: 'shutdown' })}\n`);
        child.stdin.end();
      }
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      try {
        child.kill?.('SIGKILL');
      } catch {
        // 已退出
      }
    }, 1_500);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

/**
 * 安装全局热键（由 index.js 调用）。热键关闭时也会返回一个控制器（状态可见，不启动进程）。
 * @returns {HotkeyController}
 */
export function installHotkeys(ctx, deps = {}) {
  const controller = new HotkeyController({
    ctx,
    config: deps.config ?? {},
    home: deps.home ?? null,
    bridge: deps.bridge ?? null,
    python: deps.python ?? null,
    logger: deps.logger ?? null,
    spawnImpl: deps.spawnImpl,
    helperPath: deps.helperPath,
  });
  controller.start();
  return controller;
}
