// dsh-lens · 伪 DSH 宿主
//
// 只实现本插件用到的宿主面，用来在 Node 里加载 index.js：
//   ctx.tools.register / ctx.effect / ctx.systemPrompt.section / ctx.get(name) / ctx.logger
//   （向后兼容扩展：ctx.on / host.emit / tools/pre-execute waterfall / approval 服务与 session 事件 /
//     tools/result / agent/turn-stopping 模拟）
// attachments.saveImage 会把 data 真的写进临时文件，并按 PNG IHDR 读宽高（和真服务一致地「有文件、有尺寸」）。
//
// 用法：
//   const host = createMockHost();
//   await apply(host.ctx, config);
//   host.tools.get('lens_screenshot').execute(args, exec);
//   // 或带 tools/pre-execute ask 门完整走一遍：await host.callTool('lens_flow', {action:'status'});
//   host.dispose(); host.cleanup();

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 从 PNG 字节里读宽高（IHDR 固定在第 16/20 字节）。不是 PNG 就返回 null。 */
function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export function createMockHost(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lens-host-'));
  const attachmentsDir = path.join(root, 'attachments');
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const tools = new Map();
  const effects = [];
  const sections = [];
  const logs = [];
  const savedImages = [];
  const listeners = new Map();
  const sessionEvents = [];
  let attachmentCounter = 0;
  let callCounter = 0;
  let askCounter = 0;
  let sessionSeq = 0;
  let turnCounter = 0;

  const record = (level) => (...args) => {
    logs.push({ level, args: args.map(String), at: Date.now() });
  };

  const attachments = options.attachments === false
    ? null
    : options.attachments ?? {
      async saveImage({ data, mediaType = 'image/png', name = 'image.png' } = {}) {
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '');
        const attachmentId = `att_${++attachmentCounter}`;
        const baseName = path.basename(String(name || 'image.png')).replace(/[^\w.-]+/g, '_');
        const file = path.join(attachmentsDir, `${attachmentId}-${baseName}`);
        await fsp.writeFile(file, buffer);
        const size = pngSize(buffer);
        const ref = {
          attachmentId,
          mediaType,
          bytes: buffer.length,
          width: size?.width ?? 0,
          height: size?.height ?? 0,
          name: baseName,
        };
        savedImages.push({ ...ref, file });
        return ref;
      },
    };

  /** 可选：假的 llm 服务，让插件走「模型是否支持图片」探测。 */
  const llm = options.llm === false
    ? null
    : options.llm ?? null;

  const services = new Map();
  if (attachments) services.set('attachments', attachments);
  if (llm) services.set('llm', llm);
  if (options.workingDirectory) {
    services.set('workingDirectory', options.workingDirectory);
  } else if (options.workspaceDir || options.workspaces) {
    // 测试用：按 session.id 映射工作区，或所有会话共用一个 workspaceDir。
    const workspaces = options.workspaces ?? null;
    services.set('workingDirectory', {
      get(session) {
        if (workspaces && session && Object.prototype.hasOwnProperty.call(workspaces, session.id)) {
          return workspaces[session.id];
        }
        return options.workspaceDir ?? null;
      },
      async ensure(agent) {
        return this.get(agent?.session);
      },
    });
  }

  // 宿主 approval 服务（tools/pre-execute ask 的真实后端）：默认具备；options.ask === false 时不提供。
  const defaultApproval = {
    async request() {
      return 'allowed-once';
    },
  };
  const approvalService = options.approval !== undefined
    ? options.approval
    : (options.ask === false ? null : defaultApproval);
  if (approvalService) services.set('approval', approvalService);

  if (options.services && typeof options.services === 'object') {
    for (const [serviceName, value] of Object.entries(options.services)) {
      if (value === null || value === undefined) services.delete(serviceName);
      else services.set(serviceName, value);
    }
  }

  const emit = (eventName, ...args) => {
    const set = listeners.get(eventName);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try {
        const r = fn(...args);
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch (error) {
        logs.push({ level: 'error', args: [`listener(${eventName}) 异常：${error?.message ?? error}`], at: Date.now() });
      }
    }
  };

  const emitSessionEvent = (session, type, data) => {
    const ev = { type, seq: ++sessionSeq, time: Date.now(), data };
    sessionEvents.push({ sessionId: session?.id ?? null, event: ev });
    emit('session/event', session, ev);
    return ev;
  };

  const ctx = {
    logger: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    tools: {
      register(definition) {
        if (!definition || typeof definition.name !== 'string' || !definition.name) {
          throw new Error('tools.register 需要 name');
        }
        if (tools.has(definition.name)) throw new Error(`工具名重复：${definition.name}`);
        tools.set(definition.name, definition);
        return () => {
          if (tools.get(definition.name) === definition) tools.delete(definition.name);
        };
      },
      has(name) {
        return tools.has(name);
      },
      get(name) {
        return tools.get(name);
      },
    },
    systemPrompt: {
      section(definition) {
        if (!definition || typeof definition.name !== 'string') throw new Error('systemPrompt.section 需要 name');
        sections.push(definition);
        return () => {
          const index = sections.indexOf(definition);
          if (index >= 0) sections.splice(index, 1);
        };
      },
    },
    effect(fn, label) {
      const result = fn();
      const dispose = typeof result === 'function' ? result : () => {};
      const entry = { dispose, label };
      effects.push(entry);
      return () => {
        const index = effects.indexOf(entry);
        if (index >= 0) effects.splice(index, 1);
        try {
          dispose();
        } catch {
          // 记录在 logs 里就够
        }
      };
    },
    on(eventName, listener) {
      if (typeof listener !== 'function') throw new Error('ctx.on 需要函数 listener');
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(eventName);
      };
    },
    get(name) {
      return services.get(name) ?? null;
    },
  };

  // 可编程 ask 控制器（仅供 host.callTool 模拟宿主 tools/pre-execute → serviceAsk 流程）
  const askState = {
    available: Boolean(approvalService) && options.ask !== false,
    mode: 'approve',
    // mode: 'approve' | 'reject' | 'reject_no_result' | 'timeout' | 'timeout_with_denied'
    choice: null,
    calls: [],
    reasons: [],
    setAvailable(flag) {
      this.available = Boolean(flag);
      if (this.available) {
        if (!services.get('approval')) services.set('approval', options.approval ?? defaultApproval);
      } else {
        services.delete('approval');
      }
    },
    setMode(mode, extra = {}) {
      this.mode = mode;
      Object.assign(this, extra);
    },
    reset() {
      this.calls.length = 0;
      this.reasons.length = 0;
      this.mode = 'approve';
      this.choice = null;
    },
  };

  const host = {
    ctx,
    tools,
    sections,
    logs,
    effects,
    savedImages,
    attachmentsDir,
    root,
    services,
    sessionEvents,
    listeners,
    ask: askState,
    get savedImagesCount() {
      return savedImages.length;
    },
    get listenerCount() {
      let n = 0;
      for (const set of listeners.values()) n += set.size;
      return n;
    },
    emit,
    emitSessionEvent,
    /** 构造一个 exec（工具第二参数）。sessionId 默认 s_test。 */
    execFor(sessionId = 's_test', extra = {}) {
      return {
        agent: {
          session: {
            id: sessionId,
            requestHeader: () => ({ config: { provider: 'fake-provider', model: 'fake-model' } }),
          },
        },
        ...extra,
      };
    },
    /**
     * 模拟真实宿主调用一个工具：先跑 tools/pre-execute waterfall（含 ask 审批模拟），
     * 再调 execute，最后发 tools/result。拒绝/超时不调用 handler、不返回 flow 结果。
     */
    async callTool(name, args = {}, sessionId = 's_test', extra = {}) {
      const toolsMap = extra.toolsMap ?? tools;
      const def = toolsMap.get(name);
      if (!def) throw new Error(`工具不存在：${name}`);
      const callId = extra.callId ?? `call_${++callCounter}`;
      const controller = new AbortController();
      const signal = extra.signal ?? controller.signal;
      const agent = extra.agent ?? {
        session: {
          id: sessionId,
          requestHeader: () => ({ config: { provider: 'fake-provider', model: 'fake-model' } }),
        },
      };
      const exec = {
        name,
        arguments: args,
        agent,
        callId,
        signal,
        ...extra.execExtra,
      };

      const preSet = listeners.get('tools/pre-execute');
      const preListeners = preSet ? [...preSet] : [];
      let cursor = -1;
      const runWaterfall = async (index) => {
        if (index <= cursor) throw new Error('tools/pre-execute next() 被重复调用');
        cursor = index;
        if (index < preListeners.length) {
          const out = await preListeners[index](exec, () => runWaterfall(index + 1));
          return out === undefined ? { kind: 'allow' } : out;
        }
        return { kind: 'allow' };
      };
      const gate = preListeners.length > 0 ? await runWaterfall(0) : { kind: 'allow' };

      if (gate && gate.kind === 'deny') {
        const msg = gate.reason ?? '宿主拒绝执行该工具';
        return {
          isError: true,
          error: { code: gate.code ?? 'denied', message: msg },
          content: [{ type: 'text', text: `Error: ${msg}` }],
          __hostDenied: true,
        };
      }

      if (gate && gate.kind === 'ask') {
        const askId = `ap_${++askCounter}`;
        askState.calls.push({
          id: askId,
          name,
          args: structuredClone(args),
          reason: String(gate.reason ?? ''),
          callId,
          at: Date.now(),
        });
        askState.reasons.push(String(gate.reason ?? ''));

        if (!askState.available || !services.get('approval')) {
          // 模拟真实宿主 serviceAsk 在无 approval 服务时 fail-closed deny（正常不会发生：插件钩子缺 ask 会 next()）
          emitSessionEvent(agent.session, 'approval/asked', { id: askId, toolName: name, callId, reason: gate.reason });
          emitSessionEvent(agent.session, 'approval/decided', { id: askId, outcome: 'unavailable' });
          return {
            isError: true,
            error: { code: 'approval_unavailable', message: '宿主无 approval 服务，已拒绝' },
            content: [{ type: 'text', text: 'Error: approval unavailable' }],
            __hostDenied: true,
          };
        }

        emitSessionEvent(agent.session, 'approval/asked', { id: askId, toolName: name, callId, reason: gate.reason });
        const mode = askState.mode;
        if (mode === 'reject') {
          emitSessionEvent(agent.session, 'approval/decided', { id: askId, outcome: 'rejected' });
          return {
            isError: true,
            error: { code: 'user_rejected', message: `the user rejected tool ${name}` },
            content: [{ type: 'text', text: `Error: the user rejected tool ${name}` }],
            __hostDenied: true,
          };
        }
        if (mode === 'reject_no_result') {
          return undefined;
        }
        if (mode === 'timeout') {
          return undefined;
        }
        if (mode === 'timeout_with_denied') {
          emitSessionEvent(agent.session, 'approval/decided', { id: askId, outcome: 'cancelled' });
          return undefined;
        }

        // 默认 approve（可用 ask.choice 指定用户在弹窗里选的 confirm_mode）
        emitSessionEvent(agent.session, 'approval/decided', { id: askId, outcome: 'allowed-once' });
        try {
          exec.__flowAskApproved = true;
          if (askState.choice !== undefined && askState.choice !== null) {
            exec.__flowAskChoice = structuredClone(askState.choice);
          }
        } catch {
          // ignore frozen exec
        }
      }

      let res;
      try {
        res = await def.execute(args, exec);
      } catch (error) {
        res = {
          isError: true,
          error: { code: error?.code ?? 'tool_error', message: String(error?.message ?? error) },
          content: [{ type: 'text', text: `Error: ${String(error?.message ?? error)}` }],
          __thrown: true,
        };
      }

      const toolResult = {
        isError: Boolean(res?.isError === true || (res && res.ok === false)),
        value: res,
        content: Array.isArray(res?.content) ? res.content : [],
      };
      emit('tools/result', exec, toolResult);
      return res;
    },
    /** 触发 agent/turn-stopping 结算钩子。 */
    async endTurn(sessionId = 's_test', extra = {}) {
      const payload = {
        agent: extra.agent ?? { session: { id: sessionId } },
        turn: ++turnCounter,
        signal: extra.signal ?? new AbortController().signal,
        ...extra,
      };
      const set = listeners.get('agent/turn-stopping');
      if (set) {
        for (const fn of [...set]) await fn(payload);
      }
      return payload;
    },
    /** 跑一遍所有 effect disposer（模拟插件卸载）。 */
    dispose() {
      for (const entry of effects.splice(0).reverse()) {
        try {
          entry.dispose();
        } catch (error) {
          logs.push({ level: 'error', args: [`dispose ${entry.label ?? ''} 失败：${error?.message ?? error}`], at: Date.now() });
        }
      }
      for (const set of listeners.values()) set.clear();
      listeners.clear();
    },
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // 临时目录清不掉不影响测试结论
      }
    },
    logsOf(level) {
      return logs.filter((entry) => entry.level === level);
    },
  };

  return host;
}
