// dsh-cu-lens · 伪 DSH 宿主
//
// 只实现本插件用到的宿主面，用来在 Node 里加载 index.js：
//   ctx.tools.register / ctx.effect / ctx.systemPrompt.section / ctx.get(name) / ctx.logger
// attachments.saveImage 会把 data 真的写进临时文件，并按 PNG IHDR 读宽高（和真服务一致地「有文件、有尺寸」）。
//
// 用法：
//   const host = createMockHost();
//   await apply(host.ctx, config);
//   host.tools.get('lens_screenshot').execute(args, exec);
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cu-lens-host-'));
  const attachmentsDir = path.join(root, 'attachments');
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const tools = new Map();
  const effects = [];
  const sections = [];
  const logs = [];
  const savedImages = [];
  let attachmentCounter = 0;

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
  if (options.services && typeof options.services === 'object') {
    for (const [serviceName, value] of Object.entries(options.services)) services.set(serviceName, value);
  }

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
        return () => tools.delete(definition.name);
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
    get(name) {
      return services.get(name) ?? null;
    },
  };

  const host = {
    ctx,
    tools,
    sections,
    logs,
    savedImages,
    attachmentsDir,
    root,
    get savedImagesCount() {
      return savedImages.length;
    },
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
    /** 跑一遍所有 effect disposer（模拟插件卸载）。 */
    dispose() {
      for (const entry of effects.splice(0).reverse()) {
        try {
          entry.dispose();
        } catch (error) {
          logs.push({ level: 'error', args: [`dispose ${entry.label ?? ''} 失败：${error?.message ?? error}`], at: Date.now() });
        }
      }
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
