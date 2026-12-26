// dsh-lens · DSH Host 插件入口
//
// 这是「视觉/OCR 路线」的 computer-use 插件：看靠截图 + Windows OCR + CV 候选，
// 动靠 SendInput；不使用 UIA / 可访问性树。Node 层只做三件事：
//   1. 注册 12 个基础 lens_* 工具（compactTools=true 时合并为单个 lens 元工具，lib/tools.js）、lens_harness（lib/harness.js）、lens_toolkit（lib/toolkits.js）；
//   2. 管理常驻 Python 引擎子进程（lib/bridge.js）；
//   3. 往系统提示里注入一小段使用规矩（lib/prompt.js，可关）；
//   4. 放权层 A：读取会话工作区的自设 harness 文件并热加载进系统提示；
//   5. 放权层 B：扫描会话工作区 .lens/tools/*.json，按 Agent 作用域热注册工作区自造工具（执行走 DSH 沙箱）。
//
// 零依赖：不 import 任何 @deepseek-ai/*；只用 node: 内置模块。
// 卸载时 kill 引擎，并摘掉 process 'exit' 兜底监听。

import process from 'node:process';
import { EngineBridge } from './lib/bridge.js';
import { engineEnv, normalizeConfig, resolveEngine, resolveHome, resolvePython } from './lib/config.js';
import { installHotkeys } from './lib/hotkeys.js';
import { injectSystemPrompt } from './lib/prompt.js';
import { installHarness } from './lib/harness.js';
import { installToolkit } from './lib/toolkits.js';
import { installFlows } from './lib/flows.js';
import { registerTools } from './lib/tools.js';
import { createSettingsStore, installSettingsRoutes, installToolGate } from './lib/settings.js';
import { installVoiceTargetRoute } from './lib/voice-target.js';

export const name = 'dsh-lens';

/**
 * 需要宿主注入的服务。
 *
 * `systemPrompt` 必须声明：Cordis 只有在依赖就绪后才调用 apply()。以前只声明
 * `tools`，apply 跑的时候 systemPrompt 服务还没就绪，`ctx.get('systemPrompt')`
 * 拿到 undefined，整段使用规矩和记忆卡片就被
 * 静默跳过——表现是「提示词没生效」，其实是压根没注册。
 */
export const inject = ['tools', 'systemPrompt'];

/** 统一日志：宿主 logger 有什么就用什么，没有就安静。 */
function makeLogger(ctx) {
  const sink = ctx?.logger;
  const emit = (level, message) => {
    try {
      const target = sink?.[level] ?? sink?.log;
      if (typeof target === 'function') target.call(sink, `[dsh-lens] ${message}`);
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

  const effect = typeof ctx?.effect === 'function'
    ? (fn, label) => ctx.effect(fn, label)
    : (fn) => {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    };

  // 0) 设置存储（<home>/settings.json）：设置面板、预设里的 Lens 实例共享同一份文件。
  const settings = createSettingsStore({ home, logger });

  // 0b) 仅设置接口模式（全局 settingsOnly 行）：只注册 /lens/settings 路由后返回——
  //     不建引擎、不注册工具、不注入提示、不启热键/流程层；真正的操控能力仍由预设里的 Lens 行提供。
  if (config.settingsOnly === true) {
    effect(() => installSettingsRoutes(ctx, { settings, logger }), 'dsh-lens:settings');
    effect(() => installVoiceTargetRoute(ctx, { logger }), 'dsh-lens:voice-target');
    logger.info?.('settingsOnly 模式：只注册 Lens 设置接口，不加载工具/引擎/流程');
    return undefined;
  }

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
  //    全局热键（语音插话 + 急停）：v1.9.0，默认关闭，只在配置了 hotkeys 的预设里启用。
  //    助手只需要 Python；找不到就记一条错误，不影响工具本身。
  let hotkeys = null;
  const hotkeysConfig = config.hotkeys ?? {};
  if (hotkeysConfig.enabled) {
    let hotkeyPython = null;
    try {
      hotkeyPython = resolvePython(config);
    } catch (error) {
      logger.error(`全局热键无法启动：找不到 Python（${error?.message ?? error}）`);
    }
    try {
      hotkeys = installHotkeys(ctx, { config, home, bridge, logger, python: hotkeyPython });
    } catch (error) {
      logger.error(`全局热键启动失败：${error?.message ?? error}`);
    }
  } else {
    // 关闭时也保留一个轻量状态对象，lens_status 里能看到「未启用」。
    try {
      hotkeys = installHotkeys(ctx, { config, home, bridge, logger, python: null });
    } catch {
      hotkeys = null;
    }
  }

  // 2b) 引擎主动事件：屏上停止/恢复按钮
  //     停止：与急停同路径（冻结 lens + 中断在途操作 + 取消运行中会话），但保留引擎进程，
  //           这样屏上按钮能继续显示并变成「▶ 恢复」。
  //     恢复：解除冻结（与 Ctrl+Alt+X 再按一次/ lens_status resume 同一路径）。
  if (bridge) {
    bridge.onEvent = (event) => {
      if (!event || event.event !== 'stop_button') return;
      const action = event.action === 'resume' ? 'resume' : 'stop';
      try {
        if (action === 'resume') {
          logger.info('收到屏上恢复按钮：解除急停');
          if (typeof hotkeys?.unfreeze === 'function') hotkeys.unfreeze();
          else bridge?.setPaused?.(false);
        } else {
          logger.info('收到屏上停止按钮：触发急停');
          if (typeof hotkeys?.forcePanic === 'function') {
            void hotkeys.forcePanic('用户按了屏上停止按钮', { interrupt: false });
          } else {
            bridge?.setPaused?.(true, '用户按了屏上停止按钮：lens 的电脑操作已冻结，等用户解除。', 'panic');
            bridge?.interrupt?.('用户按了屏上停止按钮', { keepProcess: true });
          }
        }
      } catch (error) {
        logger.warn(`处理屏上停止/恢复按钮失败：${error?.message ?? error}`);
      }
    };
  }

  // 2a) Lens 设置接口（兜底）：正常情况下由 profile 根层的 settingsOnly 全局行注册；
  //     这里也装一份（同一 webServer 上按引用计数只注册一次），只装预设行时接口也可用。
  try {
    const disposeSettingsRoute = installSettingsRoutes(ctx, { settings, logger });
    effect(() => disposeSettingsRoute, 'dsh-lens:settings');
  } catch (error) {
    logger.warn(`安装 Lens 设置接口失败（设置面板可能不可用）：${error?.message ?? error}`);
  }

  // 2a-2) 语音目标接口（会话行麦克风按钮读写「下一条/锁定发哪个会话」）：与设置接口同样装一份。
  try {
    const disposeVoiceTargetRoute = installVoiceTargetRoute(ctx, { logger });
    effect(() => disposeVoiceTargetRoute, 'dsh-lens:voice-target');
  } catch (error) {
    logger.warn(`安装 Lens 语音目标接口失败（会话行语音按钮可能不可用）：${error?.message ?? error}`);
  }

  // 2b) 工具授权门：三档（每次询问 / 本会话询问一次 / 直接允许）。置顶授权弹窗由独立 Python/tkinter 子进程显示
  //     （engine/auth_prompt.py）；这里解析一次 Python 路径，失败时只记 warn，真正需要弹窗时按拒绝处理（fail-closed）。
  //     先于流程层安装，瀑布里先 next() 让流程层既有 ask（install/外发）保持原有更具体的提示；
  //     approval/request 监听用 prepend 抢在 DSH 页面审批面板前接管 lens / lens_* 的审批并改走置顶弹窗。
  let authPython = null;
  try {
    authPython = resolvePython(config);
  } catch (error) {
    logger.warn(`找不到 Python，置顶授权弹窗不可用（「每次询问」/「本会话」档位会按拒绝处理）：${error?.message ?? error}`);
  }
  try {
    const disposeGate = installToolGate(ctx, {
      settings,
      logger,
      python: authPython,
      session: config.session ?? 'default',
    });
    effect(() => disposeGate, 'dsh-lens:tool-gate');
  } catch (error) {
    logger.warn(`安装 Lens 工具授权门失败（工具不受影响）：${error?.message ?? error}`);
  }

  try {
    registerTools(ctx, { bridge, config, home, engineSpec, logger, hotkeys, settings });
  } catch (error) {
    logger.error(`注册 lens_* 工具失败：${error?.message ?? error}`);
  }

  // 3) 系统提示（静态规矩 + 动态记忆卡片 + 设置面板段；memoryInject/systemPrompt/memoryCard 可分别关）
  //    注册返回的 disposer 挂到 effect 上，卸载时各段一起摘掉。
  try {
    const disposePrompt = injectSystemPrompt(ctx, {
      enabled: config.memoryInject !== false,
      systemPrompt: config.systemPrompt !== false,
      compact: config.compactTools === true,
      memoryCard: config.memoryCard !== false,
      memoryCardTtlMs: config.memoryCardTtlMs,
      home,
      settings,
      logger,
    });
    effect(() => disposePrompt, 'dsh-lens:prompt');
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
  effect(() => disposeToolkit, 'dsh-lens:toolkit');

  // 3b-2) 放权 2.0：流程工具（lens_flow 管理工具 + 工作区 .lens/flows/*.json → lens_flow_<name>）
  let flowsHandle = null;
  try {
    flowsHandle = installFlows(ctx, { config, home, bridge, hotkeys, logger, settings });
  } catch (error) {
    logger.warn(`安装流程工具层失败（不影响其它功能）：${error?.message ?? error}`);
  }
  effect(() => () => {
    try {
      flowsHandle?.dispose();
    } catch (error) {
      logger.warn(`卸载流程工具层时出错：${error?.message ?? error}`);
    }
  }, 'dsh-lens:flows');

  // 3c) 放权层：工作区自设 harness（.lens/HARNESS.md，Agent 用标准文件工具改，下一次模型步热加载）
  //     组装提示看到工作区时通知工具层调度一次异步重扫（不阻塞当前提示/工具表收集）。
  let disposeHarness = () => {};
  try {
    const harness = installHarness(ctx, {
      config,
      logger,
      onWorkspaceSeen: (context, workspace) => {
        toolkit?.manager?.scheduleSync(context?.agent, workspace, 'auto');
        flowsHandle?.scheduleSync(context?.agent, workspace, 'auto');
      },
    });
    disposeHarness = harness.dispose;
  } catch (error) {
    logger.warn(`安装工作区 harness 放权层失败（工具不受影响）：${error?.message ?? error}`);
  }
  effect(() => disposeHarness, 'dsh-lens:harness');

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
  effect(() => () => stopEngine(), 'dsh-lens:engine');

  effect(() => () => {
    try {
      hotkeys?.dispose();
    } catch (error) {
      logger.warn(`停止全局热键助手时出错：${error?.message ?? error}`);
    }
  }, 'dsh-lens:hotkeys');

  const onProcessExit = () => {
    try {
      bridge?.killSync();
    } catch {
      // 退出阶段不再抛
    }
  };
  process.once('exit', onProcessExit);
  effect(() => () => process.removeListener('exit', onProcessExit), 'dsh-lens:exit-guard');

  // 5) 预热（异步，不阻塞插件加载）
  if (bridge && config.warmup) {
    void warmUp(bridge, logger);
  } else if (engineSpecError) {
    logger.warn('引擎未创建：工具会在调用时把配置问题报给模型。');
  }

  return undefined;
}
