// dsh-cu-lens · DSH Host 插件入口
//
// 这是「视觉/OCR 路线」的 computer-use 插件：看靠截图 + Windows OCR + CV 候选，
// 动靠 SendInput；不使用 UIA / 可访问性树。Node 层只做三件事：
//   1. 注册 11 个基础 lens_* 工具（lib/tools.js）、lens_harness（lib/harness.js）、lens_toolkit（lib/toolkits.js）；
//   2. 管理常驻 Python 引擎子进程（lib/bridge.js）；
//   3. 往系统提示里注入一小段使用规矩（lib/prompt.js，可关）；
//   4. 放权层 A：读取会话工作区的自设 harness 文件并热加载进系统提示；
//   5. 放权层 B：扫描会话工作区 .lens/tools/*.json，按 Agent 作用域热注册工作区自造工具（执行走 DSH 沙箱）。
//
// 零依赖：不 import 任何 @deepseek-ai/*；只用 node: 内置模块。
// 卸载时 kill 引擎，并摘掉 process 'exit' 兜底监听。

import process from 'node:process';
import { EngineBridge } from './lib/bridge.js';
import { engineEnv, normalizeConfig, resolveEngine, resolveHome } from './lib/config.js';
import { injectSystemPrompt } from './lib/prompt.js';
import { installHarness } from './lib/harness.js';
import { installToolkit } from './lib/toolkits.js';
import { registerTools } from './lib/tools.js';

export const name = 'dsh-cu-lens';

/**
 * 需要宿主注入的服务。
 *
 * `systemPrompt` 必须声明：Cordis 只有在依赖就绪后才调用 apply()。以前只声明
 * `tools`，apply 跑的时候 systemPrompt 服务还没就绪，`ctx.get('systemPrompt')`
 * 拿到 undefined，整段使用规矩（含「任务结束把 DSH 调回前台」）和记忆卡片就被
 * 静默跳过——表现是「提示词没生效」，其实是压根没注册。
 */
export const inject = ['tools', 'systemPrompt'];

/** 统一日志：宿主 logger 有什么就用什么，没有就安静。 */
function makeLogger(ctx) {
  const sink = ctx?.logger;
  const emit = (level, message) => {
    try {
      const target = sink?.[level] ?? sink?.log;
      if (typeof target === 'function') target.call(sink, `[dsh-cu-lens] ${message}`);
    } catch {
      // 日志失败不影响主流程
    }
  };
  return {
    debug: (message) => emit('debug', message),
    info: (message) => emit('info', message),
    warn: (message) => emit('warn', message),
    error: (message) => emit('error', message),
  };
}

/** 预热：装上后异步握一次手，把 Python 路径/引擎问题尽早写进日志（失败不抛）。 */
async function warmUp(bridge, logger) {
  try {
    const hello = await bridge.hello({ timeoutMs: 20_000 });
    if (hello?.ok) {
      logger.info(`引擎就绪：v${hello.version ?? '?'} · Python ${hello.python ?? '?'} · home ${hello.home ?? '?'}`);
    } else {
      logger.warn(`引擎握手失败：${hello?.error?.message ?? '未知原因'}（工具调用时会再试）`);
    }
  } catch (error) {
    logger.warn(`引擎启动失败：${error?.message ?? error}（工具调用时会再试；检查 pythonPath / CU_LENS_PYTHON）`);
  }
}

/**
 * 插件入口。
 * @param {object} ctx DSH 宿主上下文
 * @param {object} [rawConfig] cordis.patch.yml 里这一行的 config
 */
export function apply(ctx, rawConfig = {}) {
  const logger = makeLogger(ctx);
  const config = normalizeConfig(rawConfig);
  const home = resolveHome(config);

  // 1) 引擎规格：显式配置了不存在的 Python 时这里会抛，但只记录不阻断——
  //    工具照样注册，lens_status 会把原因说清楚，用户还能改配置重载。
  let engineSpec = null;
  let engineSpecError = null;
  try {
    engineSpec = resolveEngine(config);
  } catch (error) {
    engineSpecError = error;
    logger.error(`引擎配置不可用：${error?.message ?? error}`);
  }

  let bridge = null;
  if (engineSpec) {
    try {
      bridge = new EngineBridge({
        command: engineSpec.command,
        args: engineSpec.args,
        cwd: engineSpec.cwd,
        home,
        session: config.session ?? 'default',
        env: engineEnv(config),
        timeoutMs: config.engineTimeoutMs,
        maxRestarts: config.maxRestarts,
        logger,
      });
    } catch (error) {
      engineSpecError = error;
      logger.error(`创建引擎桥失败：${error?.message ?? error}`);
    }
  }

  // 2) 工具（失败也只是一条 warn，不影响其它工具）
  try {
    registerTools(ctx, { bridge, config, home, engineSpec, logger });
  } catch (error) {
    logger.error(`注册 lens_* 工具失败：${error?.message ?? error}`);
  }

  // 3) 系统提示（静态规矩 + 动态记忆卡片；memoryInject/systemPrompt/memoryCard 可分别关）
  //    注册返回的 disposer 挂到 effect 上，卸载时两段一起摘掉。
  const effect = typeof ctx?.effect === 'function'
    ? (fn, label) => ctx.effect(fn, label)
    : (fn) => {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    };

  try {
    const disposePrompt = injectSystemPrompt(ctx, {
      enabled: config.memoryInject !== false,
      systemPrompt: config.systemPrompt !== false,
      memoryCard: config.memoryCard !== false,
      memoryCardTtlMs: config.memoryCardTtlMs,
      home,
      logger,
    });
    effect(() => disposePrompt, 'dsh-cu-lens:prompt');
  } catch (error) {
    logger.warn(`注入系统提示失败（工具不受影响）：${error?.message ?? error}`);
  }

  // 3b) 工作区自造工具层（.lens/tools/*.json 清单 → 按 Agent 作用域热注册 lens_ws_*；执行走 DSH shell 沙箱）
  let toolkit = null;
  let disposeToolkit = () => {};
  try {
    toolkit = installToolkit(ctx, { config, logger });
    disposeToolkit = toolkit.dispose;
  } catch (error) {
    logger.warn(`安装工作区自造工具层失败（不影响其它功能）：${error?.message ?? error}`);
  }
  effect(() => disposeToolkit, 'dsh-cu-lens:toolkit');

  // 3c) 放权层：工作区自设 harness（.lens/HARNESS.md，Agent 用标准文件工具改，下一次模型步热加载）
  //     组装提示看到工作区时通知工具层调度一次异步重扫（不阻塞当前提示/工具表收集）。
  let disposeHarness = () => {};
  try {
    const harness = installHarness(ctx, {
      config,
      logger,
      onWorkspaceSeen: (context, workspace) => toolkit?.manager?.scheduleSync(context?.agent, workspace, 'auto'),
    });
    disposeHarness = harness.dispose;
  } catch (error) {
    logger.warn(`安装工作区 harness 放权层失败（工具不受影响）：${error?.message ?? error}`);
  }
  effect(() => disposeHarness, 'dsh-cu-lens:harness');

  // 4) 生命周期：卸载时停引擎；进程退出时强杀兜底

  const stopEngine = () => {
    if (!bridge) return;
    try {
      // 不 await：宿主卸载不一定等异步清理；stop 内部会等 3 秒再强杀
      void bridge.stop().catch((error) => logger.warn(`停止引擎时出错：${error?.message ?? error}`));
    } catch (error) {
      logger.warn(`停止引擎时出错：${error?.message ?? error}`);
    }
  };
  effect(() => () => stopEngine(), 'dsh-cu-lens:engine');

  const onProcessExit = () => {
    try {
      bridge?.killSync();
    } catch {
      // 退出阶段不再抛
    }
  };
  process.once('exit', onProcessExit);
  effect(() => () => process.removeListener('exit', onProcessExit), 'dsh-cu-lens:exit-guard');

  // 5) 预热（异步，不阻塞插件加载）
  if (bridge && config.warmup) {
    void warmUp(bridge, logger);
  } else if (engineSpecError) {
    logger.warn('引擎未创建：工具会在调用时把配置问题报给模型。');
  }

  return undefined;
}
