// dsh-lens · 语音目标选择（用户点选优先）与浏览器接口
//
// 背景：Ctrl+Alt+Z 的语音插话由宿主按规则挑会话；本文件提供用户显式点选：
//   - 点会话行上的麦克风按钮一下 = 下一条语音发给它（once）；
//   - 2 秒内连点两下同一个按钮 = 锁定（locked），后面的语音都发给它；
//   - 再点已选中的会话（once 或 locked）= 取消；点别的会话 = 改选它（单次）。
//
// 状态由 VoiceTargetSelector 保存：locked 会写到 <home>/voice_target.json（重启仍在，
// 直到用户取消或该会话不存在）；once 只在内存里，重启不残留。
// 浏览器端（lib/client.js）只通过 HTTP 路由 GET/POST /lens/voice-target 读写，
// 路由挂在宿主 webServer 上（owner only，具体鉴权由 webServer 的 auth:'required' 承担）。
// 界面只显示会话标题；sessionId 只用于匹配「哪一行被选中」，不展示给用户。
//
// 零第三方依赖；不 import 任何 @deepseek-ai/*。

import fs from 'node:fs';
import path from 'node:path';

/** 浏览器端读写语音目标的路由路径。 */
export const VOICE_TARGET_ROUTE_PATH = '/lens/voice-target';
/** 同一会话两次点击在这个窗口内算「双击 = 锁定」。 */
export const VOICE_TARGET_DOUBLE_CLICK_MS = 2000;
/** 锁定状态文件名（放在 Lens home 下）。 */
export const VOICE_TARGET_FILE = 'voice_target.json';

export const EMPTY_VOICE_TARGET = Object.freeze({ mode: 'none', sessionId: null, title: '', at: 0 });

/** 清洗会话标题：去控制字符/折行/多余空白，限长；只用于展示与匹配，不做 HTML。 */
export function sanitizeVoiceTitle(value, maxLen = 200) {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

function normalizeMode(value) {
  return value === 'once' || value === 'locked' ? value : 'none';
}

/** 把任意输入归一成合法的语音目标快照（未知值一律视为 none）。 */
export function normalizeVoiceTarget(value) {
  if (!value || typeof value !== 'object') return { ...EMPTY_VOICE_TARGET };
  const mode = normalizeMode(value.mode);
  if (mode === 'none') return { ...EMPTY_VOICE_TARGET };
  const sessionId = typeof value.sessionId === 'string' && value.sessionId.trim()
    ? value.sessionId.trim().slice(0, 200)
    : null;
  if (!sessionId) return { ...EMPTY_VOICE_TARGET };
  const at = Number.isFinite(Number(value.at)) ? Number(value.at) : 0;
  return { mode, sessionId, title: sanitizeVoiceTitle(value.title), at };
}

/**
 * 用户点选状态机（单会话选择）：
 *   none → 单击 A → once(A) →（2 秒内再点 A）→ locked(A)
 *   once(A) →（2 秒后）单击 A → none；locked(A) → 单击 A → none（双击锁定行取消后保持 none）
 *   任意选中态下单击别的会话 B → once(B)（替换原选择，原锁定随之解除）
 * once 在成功发送给 A 后自动消耗为 none；locked 保持到用户取消 / 会话不存在。
 */
export class VoiceTargetSelector {
  constructor({ persistPath = null, logger = null } = {}) {
    this.persistPath = persistPath || null;
    this.logger = logger;
    this.state = { ...EMPTY_VOICE_TARGET };
    this.pending = null; // { sessionId, at, kind: 'arm' | 'unlock' }；仅内存，用于判双击
    this._load();
  }

  snapshot() {
    return { ...this.state };
  }

  _load() {
    if (!this.persistPath) return;
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      if (!raw || raw.mode !== 'locked') return;
      const restored = normalizeVoiceTarget(raw);
      if (restored.mode === 'locked') this.state = restored;
    } catch (error) {
      this.logger?.warn?.(`读取语音目标状态失败（忽略）：${error?.message ?? error}`);
    }
  }

  _persist() {
    if (!this.persistPath) return;
    const locked = this.state.mode === 'locked';
    const payload = locked
      ? { version: 1, mode: 'locked', sessionId: this.state.sessionId, title: this.state.title, at: this.state.at }
      : { version: 1, mode: 'none' };
    const tmp = `${this.persistPath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.persistPath);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // 清理失败不影响本次选择（只在内存生效）
      }
      this.logger?.warn?.(`保存语音目标状态失败（不影响本次选择）：${error?.message ?? error}`);
    }
  }

  /**
   * 会话行按钮的一次点击（单击 / 双击由服务端按 2 秒窗口判定）。
   * @param {{sessionId?: string, title?: string}} input
   * @param {number} [now] 毫秒时间戳（测试注入用）
   * @returns {{ok: boolean, action?: 'armed'|'cancelled'|'locked'|'unlocked', target?: object, error?: object}}
   */
  click({ sessionId, title } = {}, now = Date.now()) {
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) {
      return { ok: false, error: { code: 'bad_request', message: 'sessionId 不合法' } };
    }
    const id = sessionId.trim();
    const titleText = sanitizeVoiceTitle(title);
    const time = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const pending = this.pending;
    const withinDouble = pending
      && pending.sessionId === id
      && time >= pending.at
      && (time - pending.at) <= VOICE_TARGET_DOUBLE_CLICK_MS;
    if (withinDouble) {
      this.pending = null;
      if (pending.kind === 'unlock') {
        // 刚取消锁定后的第二击忽略：双击锁定行 = 解除，不会又变成一次「下一条」
        return { ok: true, action: 'cancelled', target: this.snapshot() };
      }
      this.state = {
        mode: 'locked',
        sessionId: id,
        title: titleText || (this.state.sessionId === id ? this.state.title : ''),
        at: time,
      };
      this._persist();
      return { ok: true, action: 'locked', target: this.snapshot() };
    }
    if (this.state.mode !== 'none' && this.state.sessionId === id) {
      const wasLocked = this.state.mode === 'locked';
      this.pending = wasLocked ? { sessionId: id, at: time, kind: 'unlock' } : null;
      this.state = { ...EMPTY_VOICE_TARGET, at: time };
      this._persist();
      return { ok: true, action: wasLocked ? 'unlocked' : 'cancelled', target: this.snapshot() };
    }
    this.state = { mode: 'once', sessionId: id, title: titleText, at: time };
    this.pending = { sessionId: id, at: time, kind: 'arm' };
    this._persist();
    return { ok: true, action: 'armed', target: this.snapshot() };
  }

  /** 清空选择（目标会话不存在 / 界面清除）。 */
  clear() {
    this.pending = null;
    this.state = { ...EMPTY_VOICE_TARGET, at: Date.now() };
    this._persist();
  }

  /** 成功发送到该会话后调用：只消耗 once，locked 保持。 */
  consumeOnce(sessionId) {
    if (this.state.mode !== 'once' || this.state.sessionId !== String(sessionId)) return false;
    this.pending = null;
    this.state = { ...EMPTY_VOICE_TARGET, at: Date.now() };
    this._persist();
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* 当前生效的 HotkeyController（由 lib/hotkeys.js 在 start/dispose 时登记） */
/* ------------------------------------------------------------------ */

let activeVoiceController = null;

export function setActiveVoiceController(controller) {
  activeVoiceController = controller ?? null;
}

export function getActiveVoiceController() {
  return activeVoiceController;
}

/* ------------------------------------------------------------------ */
/* Host HTTP 接口：GET/POST /lens/voice-target（owner only）              */
/* ------------------------------------------------------------------ */

const MAX_VOICE_TARGET_BODY_BYTES = 8 * 1024;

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
 * 创建语音目标接口 handler（Node http 风格 (req, res, peer) => Promise<void>）。
 * - owner 校验同 /lens/settings（非 owner 403）；
 * - GET：{ ok, available, target: { mode, sessionId, title }, doubleClickMs }；
 * - POST：application/json（≤ 8 KiB）：
 *     { action: 'click', sessionId, title } → 走控制器的单击/双击状态机
 *     { action: 'clear' }                    → 清空选择
 * - 没有已启用的热键控制器时：GET available:false；POST 409 unavailable。
 */
export function createVoiceTargetHandler(options = {}) {
  const logger = options.logger ?? {};
  return async function lensVoiceTargetHandler(req, res, peer) {
    if (peer?.principal?.kind !== 'owner') {
      sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'owner access required' } });
      return;
    }
    const controller = getActiveVoiceController();
    const emptyTarget = { mode: 'none', sessionId: null, title: '' };
    const method = String(req?.method ?? '').toUpperCase();
    if (method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        available: Boolean(controller),
        target: controller ? controller.voiceTargetView() : emptyTarget,
        doubleClickMs: VOICE_TARGET_DOUBLE_CLICK_MS,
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
        text = await readBoundedBody(req, MAX_VOICE_TARGET_BODY_BYTES);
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
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'request body must be a JSON object' } });
        return;
      }
      if (!controller) {
        sendJson(res, 409, { ok: false, available: false, error: { code: 'unavailable', message: '语音热键未启用' } });
        return;
      }
      const action = typeof body.action === 'string' ? body.action : '';
      try {
        if (action === 'click') {
          const result = controller.clickVoiceTarget({ sessionId: body.sessionId, title: body.title });
          if (!result?.ok) {
            sendJson(res, 400, {
              ok: false,
              available: true,
              target: controller.voiceTargetView(),
              error: result?.error ?? { code: 'bad_request', message: 'sessionId 不合法' },
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            available: true,
            target: controller.voiceTargetView(),
            action: result.action,
            doubleClickMs: VOICE_TARGET_DOUBLE_CLICK_MS,
          });
          return;
        }
        if (action === 'clear') {
          controller.clearVoiceTarget('界面清除');
          sendJson(res, 200, { ok: true, available: true, target: controller.voiceTargetView(), action: 'cleared' });
          return;
        }
      } catch (error) {
        logger.warn?.(`语音目标接口处理失败：${error?.message ?? error}`);
        sendJson(res, 500, { ok: false, error: { code: 'internal_error', message: '语音目标接口处理失败' } });
        return;
      }
      sendJson(res, 400, { ok: false, error: { code: 'bad_request', message: 'action 只能是 click 或 clear' } });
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
      logger.warn?.(`移除 Lens 语音目标接口失败：${error?.message ?? error}`);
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
      path: VOICE_TARGET_ROUTE_PATH,
      auth: 'required',
      handler,
    });
  } catch (error) {
    logger.warn?.(`注册 Lens 语音目标接口失败（会话行语音按钮可能不可用）：${error?.message ?? error}`);
    return () => {};
  }
  routeRegistry.set(webServer, {
    refs: 1,
    dispose: typeof disposeRoute === 'function' ? disposeRoute : () => {},
  });
  logger.info?.(`已注册 Lens 语音目标接口：${VOICE_TARGET_ROUTE_PATH}`);
  return makeRelease(webServer, logger);
}

/**
 * 安装语音目标 HTTP 路由（同 installSettingsRoutes 的注入/回退/引用计数写法）。
 * @returns {() => void} disposer
 */
export function installVoiceTargetRoute(ctx, options = {}) {
  const logger = options.logger ?? {};
  if (!ctx) return () => {};
  const handler = createVoiceTargetHandler({ logger });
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
            scope.effect(() => mount(scope), 'dsh-lens:voice-target-route');
          } catch (error) {
            logger.warn?.(`安装 Lens 语音目标接口失败：${error?.message ?? error}`);
          }
        } else {
          manualReleases.push(mount(scope));
        }
      });
      if (typeof ret === 'function') injectDisposer = ret;
      else if (ret && typeof ret.dispose === 'function') injectDisposer = () => ret.dispose();
    } catch (error) {
      logger.warn?.(`等待 webServer 服务失败（语音目标接口可能不可用）：${error?.message ?? error}`);
    }
  } else {
    const webServer = ctx.webServer ?? ctx.get?.('webServer') ?? null;
    if (webServer) {
      if (typeof ctx.effect === 'function') {
        try {
          ctx.effect(() => mount(ctx), 'dsh-lens:voice-target-route');
        } catch (error) {
          logger.warn?.(`安装 Lens 语音目标接口失败：${error?.message ?? error}`);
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
