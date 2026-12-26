// dsh-lens · 设置存储 / 工具授权门 / 设置 HTTP 接口（lib/settings.js）
//
// 设置文件：<home>/settings.json（与引擎 home 同目录，两个 Lens 实例共享同一份）：
//   {
//     "rules": "",                    // 用户在设置面板里给 Agent 定的规矩（≤20000 字符，注入系统提示）
//     "toolAuth": "allow",            // allow = 直接允许；session = 本会话询问一次；ask = 每次调用前弹窗（置顶通知）
//     "typingMode": "gradual",        // gradual = 逐字打（swift，默认）；instant = 一次性全输入（turbo）
//     "voiceMuteOthers": true         // 说话热键录音期间临时静音其他应用（默认开；结束自动恢复）
//   }
//
// 设计要点：
//   - 每次 get() 都重新读文件（小 JSON），设置面板保存后，预设里的 Lens 实例下一次组装提示/调用工具立即生效；
//   - 工具授权门挂在宿主 tools/pre-execute 瀑布上：先 next() 让流程层既有 ask 先说话，再按设置决定是否 ask；
//   - 置顶授权弹窗：插件在 approval/request 瀑布最前面（prepend）接管 lens / lens_* 的审批（含流程层 ask），
//     用独立 Python/tkinter 子进程（engine/auth_prompt.py）弹在所有窗口最上方，不需要切回 DSH 页面；
//   - 设置面板通过 Host 路由 GET/POST /lens/settings 读写（owner only，CSRF/认证由 webServer 承担）。
//   - 本模块只用 node: 内置模块与 Python 标准库，零 @deepseek-ai/* 依赖。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** 设置文件名（位于 <home> 下）。 */
export const SETTINGS_FILE = 'settings.json';

/** 规矩文本的字符上限（与前端 textarea maxLength、服务端校验同一口径）。 */
export const MAX_RULES_CHARS = 20_000;

/** 设置接口路径（Host webServer 精确路由）。 */
export const SETTINGS_ROUTE_PATH = '/lens/settings';

/** 设置接口请求体上限（字节）。 */
export const MAX_SETTINGS_BODY_BYTES = 64 * 1024;

/** 工具授权档位：ask 每次调用都询问；session 本会话询问一次；allow 直接允许（默认）。 */
export const TOOL_AUTH_VALUES = Object.freeze(['ask', 'session', 'allow']);

/** 打字档位。 */
export const TYPING_MODE_VALUES = Object.freeze(['gradual', 'instant']);

/** 默认设置（未保存过设置文件时生效，同时也是前端「恢复已保存」的基线）。 */
export const SETTINGS_DEFAULTS = Object.freeze({
  rules: '',
  toolAuth: 'allow',
  typingMode: 'gradual',
  voiceMuteOthers: true,
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** 宽容归一化（读文件/接收外部对象）：非法值退回默认，rules 超长截断。 */
export function normalizeSettings(raw) {
  const input = isPlainObject(raw) ? raw : {};
  const rules = typeof input.rules === 'string' ? input.rules.slice(0, MAX_RULES_CHARS) : SETTINGS_DEFAULTS.rules;
  const toolAuth = TOOL_AUTH_VALUES.includes(input.toolAuth) ? input.toolAuth : SETTINGS_DEFAULTS.toolAuth;
  const typingMode = TYPING_MODE_VALUES.includes(input.typingMode) ? input.typingMode : SETTINGS_DEFAULTS.typingMode;
  const voiceMuteOthers = typeof input.voiceMuteOthers === 'boolean' ? input.voiceMuteOthers : SETTINGS_DEFAULTS.voiceMuteOthers;
  return { rules, toolAuth, typingMode, voiceMuteOthers };
}

/**
 * 严格校验设置补丁（HTTP POST / settings.update 共用）。
 * 只接受 rules / toolAuth / typingMode / voiceMuteOthers；未知字段忽略；没有可更新字段也算错误。
 * @returns {{ok: true, patch: object} | {ok: false, code: string, message: string}}
 */
export function validateSettingsPatch(patch) {
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'bad_request', message: '设置必须是 JSON 对象' };
  }
  const clean = {};
  let count = 0;
  if (hasOwn(patch, 'rules')) {
    if (typeof patch.rules !== 'string') {
      return { ok: false, code: 'bad_request', message: 'rules 必须是字符串' };
    }
    if (patch.rules.length > MAX_RULES_CHARS) {
      return { ok: false, code: 'bad_request', message: `rules 超过 ${MAX_RULES_CHARS} 字符上限（收到 ${patch.rules.length}）` };
    }
    clean.rules = patch.rules;
    count += 1;
  }
  if (hasOwn(patch, 'toolAuth')) {
    if (!TOOL_AUTH_VALUES.includes(patch.toolAuth)) {
      return { ok: false, code: 'bad_request', message: `toolAuth 只能是 ${TOOL_AUTH_VALUES.join(' / ')}（收到 ${JSON.stringify(patch.toolAuth)}）` };
    }
    clean.toolAuth = patch.toolAuth;
    count += 1;
  }
  if (hasOwn(patch, 'typingMode')) {
    if (!TYPING_MODE_VALUES.includes(patch.typingMode)) {
      return { ok: false, code: 'bad_request', message: `typingMode 只能是 ${TYPING_MODE_VALUES.join(' / ')}（收到 ${JSON.stringify(patch.typingMode)}）` };
    }
    clean.typingMode = patch.typingMode;
    count += 1;
  }
  if (hasOwn(patch, 'voiceMuteOthers')) {
    if (typeof patch.voiceMuteOthers !== 'boolean') {
      return { ok: false, code: 'bad_request', message: `voiceMuteOthers 只能是 true / false（收到 ${JSON.stringify(patch.voiceMuteOthers)}）` };
    }
    clean.voiceMuteOthers = patch.voiceMuteOthers;
    count += 1;
  }
  if (count === 0) {
    return { ok: false, code: 'bad_request', message: '没有可更新的设置字段（rules / toolAuth / typingMode / voiceMuteOthers）' };
  }
  return { ok: true, patch: clean };
}

/**
 * 创建设置存储：file = <home>/settings.json。
 * - get()：每次读文件；缺失/坏 JSON 退回默认值（坏文件记一条 warn）；
 * - isExplicit(key)：最近一次 get() 读到的设置文件里是否显式写了该键（用于 typingMode 默认不覆盖 config.speed）；
 * - update(patch)：严格校验 → 合并当前设置 → 原子写（临时文件 + rename）→ 返回 {ok, settings} 或 {ok:false, error}。
 */
export function createSettingsStore(options = {}) {
  const fsImpl = options.fsImpl ?? fs;
  const home = options.home ?? null;
  const logger = options.logger ?? {};
  if (!home) throw new Error('createSettingsStore 需要 home');
  const file = options.file ?? path.join(home, SETTINGS_FILE);
  let lastExplicit = new Set();

  const readState = () => {
    let text;
    try {
      text = fsImpl.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn?.(`读取 Lens 设置失败（按默认值处理）：${error?.message ?? error}`);
      }
      return { settings: { ...SETTINGS_DEFAULTS }, explicit: new Set() };
    }
    try {
      const raw = JSON.parse(String(text).replace(/^\uFEFF/, ''));
      const settings = normalizeSettings(raw);
      const explicit = new Set(
        isPlainObject(raw)
          ? Object.keys(raw).filter((key) => hasOwn(SETTINGS_DEFAULTS, key))
          : [],
      );
      return { settings, explicit };
    } catch (error) {
      logger.warn?.(`Lens 设置文件格式错误（按默认值处理）：${error?.message ?? error}`);
      return { settings: { ...SETTINGS_DEFAULTS }, explicit: new Set() };
    }
  };

  const writeAtomic = (settings) => {
    try {
      fsImpl.mkdirSync(path.dirname(file), { recursive: true });
    } catch (error) {
      return { ok: false, error: { code: 'write_failed', message: `创建设置目录失败：${error?.message ?? error}` } };
    }
    const suffix = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const tmp = `${file}.tmp-${suffix}`;
    try {
      fsImpl.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
      fsImpl.renameSync(tmp, file);
    } catch (error) {
      try {
        fsImpl.rmSync(tmp, { force: true });
      } catch {
        // 清理临时文件失败不掩盖原始错误
      }
      logger.warn?.(`写入 Lens 设置失败：${error?.message ?? error}`);
      return { ok: false, error: { code: 'write_failed', message: `保存设置失败：${error?.message ?? error}` } };
    }
    return { ok: true };
  };

  return {
    file,
    home,
    defaults: SETTINGS_DEFAULTS,
    get() {
      const state = readState();
      lastExplicit = state.explicit;
      return state.settings;
    },
    isExplicit(key) {
      return lastExplicit.has(key);
    },
    update(patch) {
      const checked = validateSettingsPatch(patch);
      if (!checked.ok) {
        return { ok: false, error: { code: checked.code, message: checked.message } };
      }
      const current = readState().settings;
      const next = normalizeSettings({ ...current, ...checked.patch });
      const written = writeAtomic(next);
      if (!written.ok) return written;
      lastExplicit = new Set(Object.keys(next));
      return { ok: true, settings: next };
    },
  };
}

/**
 * 把「设置存储」或「设置快照」统一成纯设置对象。
 */
export function settingsSnapshot(source) {
  if (!source) return { ...SETTINGS_DEFAULTS };
  if (typeof source.get === 'function') {
    try {
      return normalizeSettings(source.get());
    } catch {
      return { ...SETTINGS_DEFAULTS };
    }
  }
  return normalizeSettings(source);
}

/** 打字档位 → 引擎 pace 值。 */
export function typingPaceForMode(mode) {
  return mode === 'instant' ? 'turbo' : 'swift';
}

/**
 * 当前设置下的默认打字 pace；返回 null 表示「不注入，沿用引擎/config.speed 默认」。
 * - 传入 settings store（带 get/isExplicit）：设置文件里没显式写过 typingMode 时返回 null，
 *   避免默认值无意覆盖用户在 profile 里配的 config.speed；
 * - 传入普通设置快照：直接按 typingMode 给出 swift / turbo。
 */
export function defaultTypePace(source) {
  if (!source) return null;
  if (typeof source.get === 'function') {
    const snap = settingsSnapshot(source);
    if (typeof source.isExplicit === 'function') {
      let explicit = true;
      try {
        explicit = source.isExplicit('typingMode');
      } catch {
        explicit = true;
      }
      if (!explicit) return null;
    }
    return typingPaceForMode(snap.typingMode);
  }
  return typingPaceForMode(normalizeSettings(source).typingMode);
}

/**
 * 给一批已净化的 lens_act 动作补默认 typing pace：
 * - 只处理 action === 'type' 且既没显式 pace 也没显式 cps 的动作（显式设置永远优先）；
 * - 不修改原数组/原对象（notifyActRecorders 的 draft 保持模型原样输入）。
 */
export function applyDefaultTypingPace(actions, source) {
  const pace = defaultTypePace(source);
  if (!pace || !Array.isArray(actions)) return actions;
  let changed = false;
  const out = actions.map((action) => {
    if (!action || typeof action !== 'object' || action.action !== 'type') return action;
    if (action.pace !== undefined || action.cps !== undefined) return action;
    changed = true;
    return { ...action, pace };
  });
  return changed ? out : actions;
}

/** 是否 Lens 系工具（经典 lens_*、紧凑模式 lens、lens_flow / lens_flow_*、lens_harness、lens_toolkit、lens_ws_* 等）。 */
export function isLensToolName(name) {
  return typeof name === 'string' && (name === 'lens' || name.startsWith('lens_'));
}

function safeToken(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  return /^[a-z0-9_-]{1,32}$/i.test(v) ? v : '';
}

/** 给审批弹窗用的一句话摘要（只带工具名与动作/数量，不带模型输入的文本，避免泄露内容）。 */
export function describeLensToolCall(exec) {
  const name = String(exec?.name ?? exec?.toolName ?? '');
  const args = isPlainObject(exec?.arguments) ? exec.arguments : (isPlainObject(exec?.args) ? exec.args : {});
  if (name === 'lens') {
    const sub = safeToken(args.tool) || safeToken(args.action);
    return sub ? `lens (${sub})` : 'lens';
  }
  if (name === 'lens_flow') {
    const action = safeToken(args.action);
    return action ? `lens_flow (${action})` : 'lens_flow';
  }
  if (name === 'lens_act' && Array.isArray(args.actions)) {
    return `lens_act ×${args.actions.length}`;
  }
  return name;
}

/** 工具授权门发出的 ask 文案前缀（用于把本插件的授权 ask 与流程层的 ask 区分开）。 */
export const TOOL_ASK_PREFIX_ZH = '模型想使用 Lens（';
export const TOOL_ASK_PREFIX_EN = 'The model wants to use Lens (';
export const SESSION_ASK_MARKER_ZH = '本会话';
export const SESSION_ASK_MARKER_EN = 'rest of this session';

/** 置顶授权弹窗脚本路径（插件 engine/auth_prompt.py）。 */
export const AUTH_PROMPT_SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'engine', 'auth_prompt.py');

/** 从 exec 取会话 id（没有时回退 fallback；都没有返回 null）。 */
export function sessionIdForExec(exec, fallback = null) {
  const id = exec?.agent?.session?.id ?? exec?.sessionId ?? null;
  if (id !== undefined && id !== null && String(id).trim() !== '') return String(id);
  return typeof fallback === 'string' && fallback.trim() !== '' ? fallback.trim() : null;
}

/**
 * 构造 tools/pre-execute 的 ask 决定（displayReason 提供 zh/en，宿主按当前语言选）。
 * mode='ask'（默认）每次调用都问；mode='session' 询问是否允许本会话往后使用 Lens 工具。
 */
export function buildToolAskDecision(exec, mode = 'ask') {
  const detail = describeLensToolCall(exec);
  const sessionMode = mode === 'session';
  const zh = sessionMode
    ? `模型想使用 Lens（${detail}）查看屏幕或操作这台电脑。是否允许本会话往后使用 Lens 工具（同意后本会话后续调用不再询问）？`
    : `模型想使用 Lens（${detail}）查看屏幕或操作这台电脑。允许这次调用吗？`;
  const en = sessionMode
    ? `The model wants to use Lens (${detail}) to view the screen or control this computer. Allow Lens tools for the rest of this session (no more prompts in this session)?`
    : `The model wants to use Lens (${detail}) to view the screen or control this computer. Allow this call?`;
  return { kind: 'ask', reason: zh, displayReason: { zh, en } };
}

/**
 * 判断一个 approval/request 是不是 Lens 工具授权门发出的 ask：
 * 返回 'ask'（每次）/ 'session'（本会话）/ null（流程层或其它来源的 ask）。
 */
export function classifyToolAskRequest(req) {
  const reason = typeof req?.reason === 'string' ? req.reason : '';
  const zh = typeof req?.displayReason?.zh === 'string' ? req.displayReason.zh : '';
  const en = typeof req?.displayReason?.en === 'string' ? req.displayReason.en : '';
  const candidates = [reason, zh, en];
  const ours = candidates.some((text) => text.startsWith(TOOL_ASK_PREFIX_ZH) || text.startsWith(TOOL_ASK_PREFIX_EN));
  if (!ours) return null;
  const session = candidates.some((text) => text.includes(SESSION_ASK_MARKER_ZH) || text.includes(SESSION_ASK_MARKER_EN));
  return session ? 'session' : 'ask';
}

function clipText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 构造置顶弹窗的展示载荷（不含模型输入正文；流程层 ask 使用其既有 reason）。 */
export function buildTopmostPromptPayload(req) {
  const toolName = typeof req?.toolName === 'string'
    ? req.toolName
    : (typeof req?.name === 'string' ? req.name : 'lens');
  const display = req?.displayReason;
  let message = '';
  if (display && typeof display === 'object') {
    message = clipText(display.zh, 4000) || clipText(display.en, 4000);
  }
  if (!message) message = clipText(req?.reason, 4000);
  if (!message) message = `模型请求使用 Lens 工具（${toolName}）。允许继续吗？`;
  const kind = classifyToolAskRequest(req);
  let allowLabel = '允许';
  let note = '这是一次单独的审批请求，仅对本次调用有效。';
  if (kind === 'ask') {
    allowLabel = '允许';
    note = '仅允许这一次；下次调用还会询问。';
  } else if (kind === 'session') {
    allowLabel = '允许（本会话不再询问）';
    note = '允许后，本会话后续调用 Lens 工具不再询问；新会话或重启后会重新询问。';
  }
  return {
    title: 'Lens 工具授权',
    message,
    note,
    allowLabel,
    denyLabel: '拒绝',
    toolName,
    kind: kind ?? 'other',
  };
}

/**
 * 置顶授权弹窗管理器：每次 ask 启动一个独立的 Python/tkinter 小窗（engine/auth_prompt.py），
 * 通过 stdin/stdout JSON 拿回 allow / deny；同时只显示一个窗口（FIFO 排队）。
 * 返回 { ask(payload, {signal}) -> Promise<'allow'|'deny'|'cancel'>, dispose() }。
 */
export function createTopmostPrompt(options = {}) {
  const spawnImpl = options.spawnImpl ?? options.spawn ?? spawn;
  const python = options.python ?? null;
  const scriptPath = options.scriptPath ?? AUTH_PROMPT_SCRIPT_PATH;
  const baseEnv = options.env ?? process.env;
  let disposed = false;
  let activeCancel = null;
  let queue = Promise.resolve();

  const runOne = (payload, signal) => new Promise((resolve, reject) => {
    if (disposed) {
      resolve('cancel');
      return;
    }
    if (signal?.aborted) {
      resolve('cancel');
      return;
    }
    if (!python) {
      reject(new Error('未找到 Python 解释器，无法显示置顶授权弹窗'));
      return;
    }
    if (!fs.existsSync(scriptPath)) {
      reject(new Error(`置顶授权弹窗脚本不存在：${scriptPath}`));
      return;
    }
    let child;
    try {
      child = spawnImpl(python, ['-u', scriptPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...baseEnv, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let stdout = '';
    let stderr = '';
    const killChild = () => {
      try {
        child?.kill();
      } catch {
        // 子进程可能已退出
      }
    };
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (activeCancel === cancelActive) activeCancel = null;
      if (settle === 'resolve') resolve(value);
      else reject(value);
    };
    const onAbort = () => {
      killChild();
      finish('resolve', 'cancel');
    };
    const cancelActive = () => {
      killChild();
      finish('resolve', 'cancel');
    };
    activeCancel = cancelActive;
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout?.on('data', (chunk) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (stdout.length > 128 * 1024) stdout = stdout.slice(-128 * 1024);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });
    child.on('error', (error) => finish('reject', error));
    child.on('close', (code, signalName) => {
      if (settled) return;
      let decision = null;
      const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(lines[i]);
          if (parsed?.decision === 'allow' || parsed?.decision === 'deny') {
            decision = parsed.decision;
            break;
          }
        } catch {
          // 忽略非 JSON 输出
        }
      }
      if (decision) {
        finish('resolve', decision);
        return;
      }
      const tail = stderr.trim().slice(0, 300);
      finish('reject', new Error(`授权弹窗异常退出（code ${code ?? signalName ?? '?'}）${tail ? `：${tail}` : ''}`));
    });
    try {
      if (!child.stdin) throw new Error('授权弹窗 stdin 不可用');
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(payload ?? {}), 'utf8');
    } catch (error) {
      killChild();
      finish('reject', error);
    }
  });

  return {
    ask(payload, askOptions = {}) {
      const signal = askOptions?.signal;
      const start = () => {
        if (disposed || signal?.aborted) return Promise.resolve('cancel');
        return runOne(payload, signal);
      };
      const result = queue.then(start, start);
      queue = result.then(() => undefined, () => undefined);
      return result;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        activeCancel?.();
      } catch {
        // 忽略
      }
    },
  };
}

/**
 * 安装 Lens 工具授权门：ctx.on('tools/pre-execute', ...) + ctx.on('approval/request', ..., { prepend: true, global: true })。
 * 规则：
 *   - tools/pre-execute：先等 next() 结果（流程层等既有 ask/deny 优先）；仅当结果是 allow、工具名是 lens / lens_* 时按设置决定：
 *     allow 直接放行；ask 每次返回 ask；session 首次/本会话未授权时返回 ask（询问是否允许本会话），授权后放行；
 *   - approval/request：prepend 抢在 DSH 会话 UI 前接管 lens / lens_* 的审批（含流程层 ask），
 *     用置顶弹窗询问并返回 allowed-once / rejected / cancelled / unavailable（失败按拒绝，fail-closed）。
 * 宿主无 ctx.on 时只 warn 并返回空 disposer（工具照常可用）。
 */
export function installToolGate(ctx, options = {}) {
  const settings = options.settings;
  const logger = options.logger ?? {};
  if (!settings || typeof settings.get !== 'function') return () => {};
  if (!ctx || typeof ctx.on !== 'function') {
    logger.warn?.('宿主没有 ctx.on，Lens 工具授权门未安装（工具照常可用）');
    return () => {};
  }
  const promptManager = typeof options.promptRunner === 'function'
    ? null
    : createTopmostPrompt({
      python: options.python ?? null,
      scriptPath: options.scriptPath,
      spawnImpl: options.spawnImpl,
      env: options.env,
      logger,
    });
  const runPrompt = typeof options.promptRunner === 'function'
    ? options.promptRunner
    : (payload, askOptions) => promptManager.ask(payload, askOptions);
  const fallbackSession = typeof options.session === 'string' && options.session.trim() ? options.session.trim() : 'default';
  const approvedSessions = new Set();
  let lastMode = null;
  const disposers = [];

  const readSettings = () => {
    try {
      return settings.get();
    } catch {
      return SETTINGS_DEFAULTS;
    }
  };

  const preExecute = async (exec, next) => {
    const decision = typeof next === 'function' ? await next() : { kind: 'allow' };
    const normalized = decision && typeof decision === 'object' ? decision : { kind: 'allow' };
    if (normalized.kind !== 'allow') return normalized;
    const name = exec?.name ?? exec?.toolName;
    if (!isLensToolName(name)) return normalized;
    const current = readSettings();
    const mode = TOOL_AUTH_VALUES.includes(current.toolAuth) ? current.toolAuth : 'allow';
    if (lastMode !== mode) {
      lastMode = mode;
      approvedSessions.clear();
    }
    if (mode === 'allow') return normalized;
    if (exec?.signal?.aborted) return { kind: 'cancel' };
    if (mode === 'session') {
      const sid = sessionIdForExec(exec, fallbackSession);
      if (sid && approvedSessions.has(sid)) return normalized;
      return buildToolAskDecision(exec, 'session');
    }
    return buildToolAskDecision(exec, 'ask');
  };

  const approvalRequest = async (req, next) => {
    const toolName = req?.toolName ?? req?.name;
    if (!isLensToolName(toolName)) {
      return typeof next === 'function' ? next() : Promise.resolve('unavailable');
    }
    const signal = req?.signal;
    if (signal?.aborted) return 'cancelled';
    const kind = classifyToolAskRequest(req);
    const payload = buildTopmostPromptPayload(req);
    let outcome;
    try {
      outcome = await runPrompt(payload, { signal });
    } catch (error) {
      logger.warn?.(`Lens 置顶授权弹窗失败（按拒绝处理）：${error?.message ?? error}`);
      return 'unavailable';
    }
    if (outcome === 'cancel' || signal?.aborted) return 'cancelled';
    if (outcome === 'allow') {
      if (kind === 'session') {
        const sid = sessionIdForExec(req, fallbackSession);
        if (sid) approvedSessions.add(sid);
      }
      return 'allowed-once';
    }
    return 'rejected';
  };

  try {
    const d1 = ctx.on('tools/pre-execute', preExecute);
    if (typeof d1 === 'function') disposers.push(d1);
    const d2 = ctx.on('approval/request', approvalRequest, { prepend: true, global: true });
    if (typeof d2 === 'function') disposers.push(d2);
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        // 清理失败忽略
      }
    }
    try {
      promptManager?.dispose();
    } catch {
      // 忽略
    }
    logger.warn?.(`安装 Lens 工具授权门失败（工具照常可用，但不会询问）：${error?.message ?? error}`);
    return () => {};
  }

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch {
        // 卸载阶段不再抛
      }
    }
    try {
      promptManager?.dispose();
    } catch {
      // 卸载阶段不再抛
    }
  };
}

/* ------------------------------------------------------------------ */
/* Host HTTP 接口：GET/POST /lens/settings                             */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  try {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(payload));
  } catch {
    // 响应已断开时不抛
  }
}

function sendMethodNotAllowed(res, allow) {
  try {
    res.statusCode = 405;
    res.setHeader('allow', allow);
    res.end();
  } catch {
    // 响应已断开时不抛
  }
}

async function readBoundedBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      try {
        if (typeof req.resume === 'function') req.resume();
      } catch {
        // 排空失败不影响 413 响应
      }
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/**
 * 创建设置接口 handler（Node http 风格 (req, res, peer) => Promise<void>）。
 * - owner 校验：peer.principal.kind 必须是 'owner'（401/403 由 webServer 的 auth:'required' 与这里共同守住）；
 * - GET：返回 {ok, settings, defaults, limits:{maxRulesChars}}；
 * - POST：content-type 必须是 application/json，body ≤ 64 KiB，严格校验三项设置后原子保存；
 * - 其它方法：405 + Allow: GET, POST。
 */
export function createSettingsHandler(settings, options = {}) {
  const logger = options.logger ?? {};
  return async function lensSettingsHandler(req, res, peer) {
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'owner access required' } });
      return;
    }
    const method = String(req?.method ?? '').toUpperCase();
    if (method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        settings: settings.get(),
        defaults: SETTINGS_DEFAULTS,
        limits: { maxRulesChars: MAX_RULES_CHARS },
      });
      return;
    }
    if (method === 'POST') {
      const headers = req?.headers ?? {};
      const essence = String(headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
      if (essence !== 'application/json') {
        sendJson(res, 415, { ok: false, error: { code: 'unsupported_media_type', message: 'content-type must be application/json' } });
        return;
      }
      let text;
      try {
        text = await readBoundedBody(req, MAX_SETTINGS_BODY_BYTES);
      } catch {
        sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'request body unreadable' } });
        return;
      }
      if (text === null) {
        sendJson(res, 413, { ok: false, error: { code: 'payload_too_large', message: 'request body is too large' } });
        return;
      }
      let body;
      try {
        body = JSON.parse(text.replace(/^\uFEFF/, ''));
      } catch {
        sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'request body must be JSON' } });
        return;
      }
      const checked = validateSettingsPatch(body);
      if (!checked.ok) {
        sendJson(res, 400, { ok: false, error: { code: checked.code, message: checked.message } });
        return;
      }
      let result;
      try {
        result = settings.update(checked.patch);
      } catch (error) {
        logger.warn?.(`保存 Lens 设置时异常：${error?.message ?? error}`);
        result = { ok: false, error: { code: 'write_failed', message: `保存设置失败：${error?.message ?? error}` } };
      }
      if (!result?.ok) {
        sendJson(res, 500, { ok: false, error: result?.error ?? { code: 'write_failed', message: '保存设置失败' } });
        return;
      }
      sendJson(res, 200, { ok: true, settings: result.settings });
      return;
    }
    sendMethodNotAllowed(res, 'GET, POST');
  };
}

/* ------------------------------------------------------------------ */
/* 路由安装：同一 webServer 上多个 Lens 实例共享同一条路由（引用计数）    */
/* ------------------------------------------------------------------ */

const routeRegistry = new WeakMap();

function makeRelease(webServer, logger) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const entry = routeRegistry.get(webServer);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    routeRegistry.delete(webServer);
    try {
      entry.dispose();
    } catch (error) {
      logger.warn?.(`移除 Lens 设置接口失败：${error?.message ?? error}`);
    }
  };
}

function registerRouteOn(webServer, handler, logger) {
  const existing = routeRegistry.get(webServer);
  if (existing) {
    existing.refs += 1;
    return makeRelease(webServer, logger);
  }
  let disposeRoute;
  try {
    disposeRoute = webServer.register({
      kind: 'exact',
      path: SETTINGS_ROUTE_PATH,
      auth: 'required',
      handler,
    });
  } catch (error) {
    logger.warn?.(`注册 Lens 设置接口失败（设置面板可能不可用）：${error?.message ?? error}`);
    return () => {};
  }
  routeRegistry.set(webServer, {
    refs: 1,
    dispose: typeof disposeRoute === 'function' ? disposeRoute : () => {},
  });
  logger.info?.(`已注册 Lens 设置接口：${SETTINGS_ROUTE_PATH}`);
  return makeRelease(webServer, logger);
}

/**
 * 安装设置 HTTP 路由（等待宿主 webServer 服务可用后注册；没有 webServer 的宿主安静跳过）。
 * - 优先 ctx.inject(['webServer'], scope => scope.effect(...))（真 Cordis）；
 * - 没有 ctx.inject 时退回 ctx.webServer / ctx.get('webServer') + ctx.effect（测试 mock host）；
 * - 同一 webServer 上被全局 settingsOnly 实例与预设实例重复安装时只注册一次（引用计数，全卸载才移除）。
 * @returns {() => void} disposer
 */
export function installSettingsRoutes(ctx, options = {}) {
  const settings = options.settings;
  const logger = options.logger ?? {};
  if (!settings || !ctx) return () => {};
  const handler = createSettingsHandler(settings, { logger });
  const manualReleases = [];
  let disposed = false;
  let injectDisposer = null;

  const mount = (scope) => {
    if (disposed) return () => {};
    const webServer = scope?.webServer ?? scope?.get?.('webServer') ?? null;
    if (!webServer || typeof webServer.register !== 'function') return () => {};
    return registerRouteOn(webServer, handler, logger);
  };

  if (typeof ctx.inject === 'function') {
    try {
      const ret = ctx.inject(['webServer'], (scope) => {
        if (scope && typeof scope.effect === 'function') {
          try {
            scope.effect(() => mount(scope), 'dsh-lens:settings-route');
          } catch (error) {
            logger.warn?.(`安装 Lens 设置接口失败：${error?.message ?? error}`);
          }
        } else {
          manualReleases.push(mount(scope));
        }
      });
      if (typeof ret === 'function') injectDisposer = ret;
      else if (ret && typeof ret.dispose === 'function') injectDisposer = () => ret.dispose();
    } catch (error) {
      logger.warn?.(`等待 webServer 服务失败（设置面板可能不可用）：${error?.message ?? error}`);
    }
  } else {
    const webServer = ctx.webServer ?? ctx.get?.('webServer') ?? null;
    if (webServer) {
      if (typeof ctx.effect === 'function') {
        try {
          ctx.effect(() => mount(ctx), 'dsh-lens:settings-route');
        } catch (error) {
          logger.warn?.(`安装 Lens 设置接口失败：${error?.message ?? error}`);
        }
      } else {
        manualReleases.push(mount(ctx));
      }
    }
  }

  return () => {
    if (disposed) return;
    disposed = true;
    for (const release of manualReleases.splice(0).reverse()) {
      try {
        release();
      } catch {
        // 卸载阶段不再抛
      }
    }
    if (injectDisposer) {
      try {
        injectDisposer();
      } catch {
        // 卸载阶段不再抛
      }
    }
  };
}
