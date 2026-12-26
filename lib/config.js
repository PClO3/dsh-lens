// dsh-lens · 配置解析
//
// 只做「把用户/宿主给的配置变成确定值」这一件事：
//   - 默认值补全与范围裁剪（非法值不抛错，退回默认值；只有显式配置的路径不存在才抛）；
//   - home 解析：config.home → CU_LENS_HOME → $DSH_HOME/storages/cu-lens → %USERPROFILE%\.dsh\storages\cu-lens；
//   - Python 探测：config.pythonPath → CU_LENS_PYTHON → DSH 运行时目录里最新的 python.exe → PATH 里的 python；
//   - 引擎进程规格：command / args / cwd（测试可用 engineCommand + engineArgs 换成假引擎）。
//
// 依赖全部通过 deps 注入，便于单测，不直接读全局 process.env / fs。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 插件根目录（lib/ 的上一级）。 */
export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 一次 cu_act 批量最多多少个动作（PROTOCOL A.3 固定 20）。 */
export const MAX_ACTIONS = 20;

/** 配置默认值。null 表示「自动探测/未配置」。 */
export const DEFAULTS = Object.freeze({
  pythonPath: null,
  home: null,
  // v1.14.0 提速：截图与动作后默认统一 1024 宽（实测 DeepSeek 图 token：1024≈730、640≈470 但有最低约 450 地板价；
  // 640 省 ~250 token 却常逼模型再花一轮 3 秒补截 1280，净亏）。统一 1024 也让截图与 post 共用同一热缓存档位，免重画。
  // 要看清细小文字时调用里传 max_width=1280（命中缓存只重画展示图，不重跑 OCR）。
  maxWidth: 1024,
  // 动作后（post）截图宽度：默认与 maxWidth 同为 1024（统一图宽，模型不必换 scale 心算）。
  postMaxWidth: 1024,
  // 引擎后台热缓存/预计算（engine/hotcache.py）：静态画面命中后 lens_screenshot 降至毫秒级。
  // 关闭后所有 see 都走冷路径（不后台抓屏/OCR）；也可用环境变量 CU_LENS_HOTCACHE=0 关闭。
  hotCache: true,
  ocrLang: '',
  visDefault: true,
  memoryInject: true,
  // 系统提示里的动态记忆卡片段（<home>/memory.card.json）；与静态段的 memoryInject 分开控制。
  memoryCard: true,
  // 卡片缓存时长（毫秒，默认 10 分钟）；到期后重读文件，避免进程内永久冻结旧卡片。
  memoryCardTtlMs: 600_000,
  // ---- 放权层（lib/harness.js）----
  // 是否启用工作区自设 harness（.lens/HARNESS.md）：动态注入系统提示 + lens_harness 工具。
  harnessInject: true,
  // 相对会话工作区（或绝对路径）的 harness 文件；Agent 用标准文件工具修改，下一次模型步热加载。
  harnessFile: '.lens/HARNESS.md',
  // 注入系统提示的字符上限；超过只加载前 N 字符并在提示里说明已截断。
  harnessMaxChars: 16_000,
  // ---- 工作区自造工具层（lib/toolkits.js，v1.8.0）----
  // 是否启用工作区 `.lens/tools/*.json` 自造工具（按 Agent 作用域热注册 lens_ws_* + lens_toolkit 管理工具）。
  toolkitInject: true,
  // 相对会话工作区（或绝对路径）的工具清单目录。
  toolsDir: '.lens/tools',
  // ---- 流程工具通用框架（放权 2.0，lib/flows.js / flowExec.js / flowLedger.js）----
  flowsEnabled: true,
  flowMaxActive: 8,
  flowMaxSteps: 12,
  flowMaxMs: 90_000,
  flowMaxMsCap: 180_000,
  flowFailThreshold: 3,
  flowExternalFailThreshold: 2,
  flowEnvUnstableThreshold: 5,
  flowHideDays: 14,
  flowStaleDays: 60,
  flowRetireDays: 90,
  flowSignals: true,
  flowAuditMaxBytes: 1_048_576,
  // 用户手改调试开关：真宿主 ask 实测通过前必须保持 true（默认不开放外发）。
  flowExternalRequireHostApproval: true,
  flowFreshFrameMs: 500,
  // 护栏策略文件（默认 <home>/guard.policy.json）：四张黑名单并集追加；
  // 另支持 cross_app_drag_targets 白名单（默认空 = 跨应用 drag 全拒绝）。
  guardPolicyPath: null,
  engineTimeoutMs: 30_000,
  actTimeoutMs: 120_000,
  waitMaxMs: 1_200_000,
  maxRestarts: 3,
  // 测试/调试用：直接把引擎命令换掉（配 engineArgs）。
  engineCommand: null,
  engineArgs: null,
  engineScript: null,
  // 测试用固定 session；正常运行时由每次工具调用的 exec.agent.session.id 决定。
  session: null,
  warmup: true,
  logLevel: 'info',
  systemPrompt: true,
  // 省 token（v1.12.0）：把 12 个基础 lens_* 工具收成单个 lens 元工具（参数 {tool, args}），
  // 工具 schema 从约 2 万字压到千字级；full 预设里开 true，默认 false 保持经典 12 工具模式。
  compactTools: false,
  // 仅设置面板/接口模式（2026-12-26）：profile 根层全局行写 true 时只注册 /lens/settings 路由，
  // 不建引擎、不注册工具、不注入提示、不启热键/流程层；预设里的 Lens 行照常工作。
  settingsOnly: false,
  // ---- 听声音（lens_hear / engine/audio.py）----
  // ASR 密钥：可以直接写这里，也可以留空用环境变量 CU_LENS_ASR_KEY / DEEPSEEK_API_KEY。
  asrApiKey: null,
  asrEndpoint: null,
  asrPricePerHour: 0.39,
  // 月度预算（元）：0 = 不限；超了直接拒绝识别。
  audioBudgetYuan: 0,
  // 是否保留录音 wav（默认不保留，识别完即删）。
  audioKeep: false,
  // lens_hear 整体超时上限（毫秒）：等声音 + 最长 10 分钟录音 + 分段上传/识别。
  hearMaxMs: 900_000,
  // ---- 类 Skydive（v1.10.0）----
  // 活帧缓存（engine/liveframe.py）：后台内存里保留最新一帧；空闲自动暂停。
  liveFrames: true,
  liveFps: 8,
  liveIdleMs: 15_000,
  // 鼠标/键盘速度档：fast / default / slow（影响 move 轨迹、drag 默认时长、打字节奏、动作间隔）。
  speed: 'default',
  // 用户接管检测（engine/takeover.py）：默认关闭——用户动鼠标/键盘不会打断 Agent，
  // 只有显式急停（Ctrl+Alt+X / 双击 Esc / 屏上停止按钮）才暂停；设 true 才启用
  // 「批量动作中检测到真人键鼠输入立即中止并暂停」。
  takeover: false,
  // lens_act 动作后同轮回帧（默认 true）；关闭后 act 不再附动作后截图。
  actReturnImage: true,
  // 动作后等画面稳定的超时（毫秒）；静止画面约 2 帧就返回，动态画面最多等这么久。
  actStableTimeoutMs: 300,
  // 屏上叠加层（engine/overlay.py）：默认标注 TTL 与屏上「停止」按钮。
  overlayStopButton: true,
  overlayStopPosition: 'top-right',
  overlayDefaultTtlMs: 6000,
  // ---- 全局热键（lib/hotkeys.js + engine/hotkey_helper.py，v1.9.0）----
  // 默认关闭：只有显式配置了 hotkeys（对象或 true）的预设才会启动热键助手。
  // 例如：hotkeys: { talk: 'Ctrl+Alt+Z', panic: 'Ctrl+Alt+X', maxSeconds: 60 }
  hotkeys: {
    enabled: false,
    talk: 'Ctrl+Alt+Z',
    panic: 'Ctrl+Alt+X',
    maxSeconds: 60,
    doubleEsc: true,
    doubleEscMs: 450,
    // 语音输入状态小浮窗（v1.12.0）：录音中/识别中/已发送/失败/冻结 的屏上胶囊提示。
    // 默认开启；voiceIndicator 可写 true/false 或 { enabled, position }；位置见 VOICE_INDICATOR_POSITIONS。
    voiceIndicator: true,
    voiceIndicatorPosition: 'top-center',
  },
});

/** 需要向下传递给引擎的配置键（其余键忽略，避免引擎收到噪声）。 */
const KNOWN_KEYS = Object.keys(DEFAULTS);

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function asBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
  }
  return fallback;
}

const OVERLAY_STOP_POSITIONS = Object.freeze(['top-right', 'top-left', 'bottom-right', 'bottom-left']);

export function normalizeStopPosition(value, fallback = DEFAULTS.overlayStopPosition) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return OVERLAY_STOP_POSITIONS.includes(v) ? v : fallback;
}

/** 语音状态小浮窗允许的位置（与 engine/voice_indicator.py 的 POSITIONS 保持一致）。 */
export const VOICE_INDICATOR_POSITIONS = Object.freeze([
  'top-center', 'top-left', 'top-right',
  'bottom-center', 'bottom-left', 'bottom-right',
]);

export function normalizeVoiceIndicatorPosition(value, fallback = DEFAULTS.hotkeys.voiceIndicatorPosition) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (VOICE_INDICATOR_POSITIONS.includes(v)) return v;
  const fb = typeof fallback === 'string' ? fallback.trim().toLowerCase() : '';
  return VOICE_INDICATOR_POSITIONS.includes(fb) ? fb : 'top-center';
}

/**
 * 归一化语音状态小浮窗配置：voiceIndicator 可写 bool 或 { enabled, position }；
 * 顶层 positionRaw（voiceIndicatorPosition）优先于对象里的 position，缺省用 DEFAULTS.hotkeys。
 * config.js 与 HotkeyController 共用，保证绕过 normalizeConfig 直接用原始对象构造控制器时结果一致。
 */
export function normalizeVoiceIndicator(voiceIndicator, positionRaw) {
  const defaults = DEFAULTS.hotkeys;
  let enabled = defaults.voiceIndicator;
  let rawPosition = positionRaw;
  if (voiceIndicator !== undefined) {
    if (typeof voiceIndicator === 'object' && voiceIndicator !== null && !Array.isArray(voiceIndicator)) {
      enabled = asBool(voiceIndicator.enabled, true);
      if (rawPosition === undefined) rawPosition = voiceIndicator.position;
    } else {
      enabled = asBool(voiceIndicator, defaults.voiceIndicator);
    }
  }
  return {
    enabled,
    position: normalizeVoiceIndicatorPosition(rawPosition, defaults.voiceIndicatorPosition),
  };
}

function asString(value, fallback = null) {
  if (typeof value !== 'string') return fallback;
  const s = value.trim();
  return s === '' ? fallback : s;
}

/**
 * 归一化全局热键配置：
 *   - 缺省 / false → 关闭（默认热键值仍保留在状态里）；
 *   - true → 用默认热键开启；
 *   - 对象 → 只要出现就视为开启（除非显式 enabled:false），缺省字段用默认值。
 * 热键字符串本身不做语法校验：非法值由 Python 助手启动时上报（lens_status 可见）。
 */
function normalizeHotkeys(value) {
  const defaults = DEFAULTS.hotkeys;
  if (value === true) return { ...defaults, enabled: true };
  if (value === false || value === undefined || value === null) return { ...defaults };
  if (typeof value !== 'object' || Array.isArray(value)) return { ...defaults };
  // 语音状态小浮窗：voiceIndicator 可写 bool 或 { enabled, position }；
  // 顶层 voiceIndicatorPosition 次之，对象里的 position 再次之，缺省 top-center。
  const indicator = normalizeVoiceIndicator(value.voiceIndicator, value.voiceIndicatorPosition);
  return {
    enabled: asBool(value.enabled, true),
    talk: asString(value.talk) ?? defaults.talk,
    panic: asString(value.panic) ?? defaults.panic,
    maxSeconds: clampNumber(value.maxSeconds, defaults.maxSeconds, 5, 120),
    doubleEsc: asBool(value.doubleEsc, defaults.doubleEsc),
    doubleEscMs: clampNumber(value.doubleEscMs, defaults.doubleEscMs, 300, 600),
    voiceIndicator: indicator.enabled,
    voiceIndicatorPosition: indicator.position,
  };
}

export const SPEEDS = Object.freeze(['fast', 'default', 'slow']);

function normalizeSpeed(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SPEEDS.includes(text) ? text : DEFAULTS.speed;
}

/**
 * 归一化配置：补默认值、裁剪数字范围、吞掉未知键。
 * 不抛错——插件应尽量装上，坏配置在日志/工具结果里说明。
 */
export function normalizeConfig(raw = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of KNOWN_KEYS) out[key] = input[key] ?? DEFAULTS[key];
  // 也接受少数别名，降低配置出错概率。
  if (input.python_path !== undefined && input.pythonPath === undefined) out.pythonPath = input.python_path;
  if (input.max_width !== undefined && input.maxWidth === undefined) out.maxWidth = input.max_width;
  if (input.post_max_width !== undefined && input.postMaxWidth === undefined) out.postMaxWidth = input.post_max_width;
  if (input.ocr_lang !== undefined && input.ocrLang === undefined) out.ocrLang = input.ocr_lang;
  if (input.guard_policy_path !== undefined && input.guardPolicyPath === undefined) out.guardPolicyPath = input.guard_policy_path;

  return {
    ...out,
    pythonPath: asString(out.pythonPath),
    home: asString(out.home),
    ocrLang: typeof out.ocrLang === 'string' ? out.ocrLang.trim() : '',
    guardPolicyPath: asString(out.guardPolicyPath),
    engineCommand: asString(out.engineCommand),
    engineArgs: Array.isArray(out.engineArgs) ? out.engineArgs.map(String) : null,
    engineScript: asString(out.engineScript),
    session: asString(out.session),
    maxWidth: clampNumber(out.maxWidth, DEFAULTS.maxWidth, 0, 8192),
    postMaxWidth: clampNumber(out.postMaxWidth, DEFAULTS.postMaxWidth, 0, 8192),
    engineTimeoutMs: clampNumber(out.engineTimeoutMs, DEFAULTS.engineTimeoutMs, 3_000, 600_000),
    actTimeoutMs: clampNumber(out.actTimeoutMs, DEFAULTS.actTimeoutMs, 5_000, 600_000),
    waitMaxMs: clampNumber(out.waitMaxMs, DEFAULTS.waitMaxMs, 1_000, 3_600_000),
    maxRestarts: clampNumber(out.maxRestarts, DEFAULTS.maxRestarts, 0, 10),
    memoryCardTtlMs: clampNumber(out.memoryCardTtlMs, DEFAULTS.memoryCardTtlMs, 1_000, 3_600_000),
    asrApiKey: asString(out.asrApiKey),
    asrEndpoint: asString(out.asrEndpoint),
    asrPricePerHour: (() => {
      const value = Number(out.asrPricePerHour);
      return Number.isFinite(value) && value >= 0 ? value : DEFAULTS.asrPricePerHour;
    })(),
    audioBudgetYuan: (() => {
      const value = Number(out.audioBudgetYuan);
      return Number.isFinite(value) && value >= 0 ? value : DEFAULTS.audioBudgetYuan;
    })(),
    audioKeep: asBool(out.audioKeep, DEFAULTS.audioKeep),
    hearMaxMs: clampNumber(out.hearMaxMs, DEFAULTS.hearMaxMs, 10_000, 1_800_000),
    visDefault: asBool(out.visDefault, DEFAULTS.visDefault),
    hotCache: asBool(out.hotCache, DEFAULTS.hotCache),
    memoryInject: asBool(out.memoryInject, DEFAULTS.memoryInject),
    memoryCard: asBool(out.memoryCard, DEFAULTS.memoryCard),
    systemPrompt: asBool(out.systemPrompt, DEFAULTS.systemPrompt),
    compactTools: asBool(out.compactTools, DEFAULTS.compactTools),
    settingsOnly: asBool(out.settingsOnly, DEFAULTS.settingsOnly),
    harnessInject: asBool(out.harnessInject, DEFAULTS.harnessInject),
    harnessFile: asString(out.harnessFile) ?? DEFAULTS.harnessFile,
    harnessMaxChars: clampNumber(out.harnessMaxChars, DEFAULTS.harnessMaxChars, 200, 100_000),
    toolkitInject: asBool(out.toolkitInject, DEFAULTS.toolkitInject),
    toolsDir: asString(out.toolsDir) ?? DEFAULTS.toolsDir,
    flowsEnabled: asBool(out.flowsEnabled, DEFAULTS.flowsEnabled),
    flowMaxActive: clampNumber(out.flowMaxActive, DEFAULTS.flowMaxActive, 1, 64),
    flowMaxSteps: clampNumber(out.flowMaxSteps, DEFAULTS.flowMaxSteps, 1, 12),
    flowMaxMs: clampNumber(out.flowMaxMs, DEFAULTS.flowMaxMs, 10_000, 180_000),
    flowMaxMsCap: clampNumber(out.flowMaxMsCap, DEFAULTS.flowMaxMsCap, 10_000, 600_000),
    flowFailThreshold: clampNumber(out.flowFailThreshold, DEFAULTS.flowFailThreshold, 1, 100),
    flowExternalFailThreshold: clampNumber(out.flowExternalFailThreshold, DEFAULTS.flowExternalFailThreshold, 1, 100),
    flowEnvUnstableThreshold: clampNumber(out.flowEnvUnstableThreshold, DEFAULTS.flowEnvUnstableThreshold, 1, 1000),
    flowHideDays: clampNumber(out.flowHideDays, DEFAULTS.flowHideDays, 1, 3650),
    flowStaleDays: clampNumber(out.flowStaleDays, DEFAULTS.flowStaleDays, 1, 3650),
    flowRetireDays: clampNumber(out.flowRetireDays, DEFAULTS.flowRetireDays, 1, 3650),
    flowSignals: asBool(out.flowSignals, DEFAULTS.flowSignals),
    flowAuditMaxBytes: clampNumber(out.flowAuditMaxBytes, DEFAULTS.flowAuditMaxBytes, 4_096, 100_000_000),
    flowExternalRequireHostApproval: asBool(out.flowExternalRequireHostApproval, DEFAULTS.flowExternalRequireHostApproval),
    flowFreshFrameMs: clampNumber(out.flowFreshFrameMs, DEFAULTS.flowFreshFrameMs, 0, 60_000),
    warmup: asBool(out.warmup, DEFAULTS.warmup),
    logLevel: asString(out.logLevel, DEFAULTS.logLevel),
    hotkeys: normalizeHotkeys(out.hotkeys),
    liveFrames: asBool(out.liveFrames, DEFAULTS.liveFrames),
    liveFps: clampNumber(out.liveFps, DEFAULTS.liveFps, 1, 30),
    liveIdleMs: clampNumber(out.liveIdleMs, DEFAULTS.liveIdleMs, 1_000, 600_000),
    speed: normalizeSpeed(out.speed),
    takeover: asBool(out.takeover, DEFAULTS.takeover),
    actReturnImage: asBool(out.actReturnImage, DEFAULTS.actReturnImage),
    actStableTimeoutMs: clampNumber(out.actStableTimeoutMs, DEFAULTS.actStableTimeoutMs, 20, 3_000),
    overlayStopButton: asBool(out.overlayStopButton, DEFAULTS.overlayStopButton),
    overlayStopPosition: normalizeStopPosition(out.overlayStopPosition),
    overlayDefaultTtlMs: clampNumber(out.overlayDefaultTtlMs, DEFAULTS.overlayDefaultTtlMs, 200, 600_000),
  };
}

/** DSH 用户目录（`...\.dsh`）。 */
export function dshHome(env = process.env) {
  if (env.DSH_HOME) return path.resolve(env.DSH_HOME);
  const profile = env.USERPROFILE || env.HOME || os.homedir();
  return path.join(profile, '.dsh');
}

/**
 * home 解析（引擎的 --home）。
 * config.home > CU_LENS_HOME > $DSH_HOME/storages/cu-lens > %USERPROFILE%\.dsh\storages\cu-lens
 */
export function resolveHome(config = {}, env = process.env) {
  const configured = asString(config.home) ?? asString(env.CU_LENS_HOME);
  if (configured) return path.resolve(configured);
  return path.join(dshHome(env), 'storages', 'cu-lens');
}

/** DSH 自带运行时目录（`<.dsh>/dsh-runtimes`）。 */
export function runtimesDir(env = process.env) {
  return path.join(dshHome(env), 'dsh-runtimes');
}

/** 运行时目录下某个版本对应的 python 可执行文件路径。 */
export function runtimePythonPath(env, versionDir) {
  const exe = process.platform === 'win32' ? 'python.exe' : 'python';
  return path.join(runtimesDir(env), versionDir, 'dependencies', 'python', exe);
}

/**
 * 比较两个「版本样」目录名：抽出数字段逐个比，数字相同再按字符串比。
 * 返回 >0 表示 a 比 b 新。目录名通常就是运行时版本号（如 0.2.2-rc.5）。
 */
export function compareVersionish(a, b) {
  const seg = (s) => String(s).match(/\d+/g)?.map(Number) ?? [];
  const sa = seg(a);
  const sb = seg(b);
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i += 1) {
    const d = (sa[i] ?? 0) - (sb[i] ?? 0);
    if (d !== 0) return d;
  }
  return String(a).localeCompare(String(b), 'en');
}

/**
 * 在 `<.dsh>/dsh-runtimes/<version>/dependencies/python/python.exe` 里挑最新的一个。
 * 「最新」先按目录名里的版本号，解析不出时按文件 mtime。找不到返回 null（不抛错）。
 */
export function findRuntimePython(deps = {}) {
  const env = deps.env ?? process.env;
  const readdirSync = deps.readdirSync ?? fs.readdirSync;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const statSync = deps.statSync ?? fs.statSync;
  const root = deps.root ?? runtimesDir(env);
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null; // 目录不存在：正常情况（没装过 DSH 运行时）
  }
  const candidates = [];
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    const isDir = typeof entry === 'string' ? true : Boolean(entry.isDirectory?.());
    if (!isDir) continue;
    const exe = path.join(root, name, 'dependencies', 'python', process.platform === 'win32' ? 'python.exe' : 'python');
    if (!existsSync(exe)) continue;
    let mtime = 0;
    try {
      mtime = statSync(exe).mtimeMs ?? 0;
    } catch {
      mtime = 0;
    }
    candidates.push({ exe, name, mtime });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareVersionish(b.name, a.name) || b.mtime - a.mtime || a.name.localeCompare(b.name, 'en'));
  return candidates[0].exe;
}

/** 在 PATH 里找 python（找不到返回 null）。 */
export function findPathPython(deps = {}) {
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const names = process.platform === 'win32' ? ['python.exe', 'python3.exe', 'python'] : ['python3', 'python'];
  const dirs = String(env.PATH ?? env.Path ?? '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (existsSync(candidate)) return candidate;
      } catch {
        // 单个目录不可读就跳过
      }
    }
  }
  return null;
}

/**
 * 解析 Python 解释器。
 * 顺序：config.pythonPath → CU_LENS_PYTHON → DSH 运行时 → PATH。
 * 显式配置（配置项或环境变量）但文件不存在时抛错——静默换成别的 Python 会让人查半天。
 */
export function resolvePython(config = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const explicit = asString(config.pythonPath) ?? asString(env.CU_LENS_PYTHON);
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!existsSync(resolved)) {
      throw new Error(`配置的 Python 解释器不存在：${resolved}。请修正 config.pythonPath 或环境变量 CU_LENS_PYTHON。`);
    }
    return resolved;
  }
  const runtime = findRuntimePython(deps);
  if (runtime) return runtime;
  const pathPython = findPathPython(deps);
  if (pathPython) return pathPython;
  throw new Error(
    `找不到 Python 解释器。请设置 config.pythonPath，或环境变量 CU_LENS_PYTHON，`
      + `或确认 DSH 运行时目录里有 ${path.join(runtimesDir(env), '<version>', 'dependencies', 'python', 'python.exe')}。`,
  );
}

/**
 * 引擎进程规格：{command, args, cwd}。
 * 默认：<python> -u <pluginRoot>/engine/server.py；测试：engineCommand + engineArgs。
 * 注意：--home / --session 由 bridge 统一追加，不在这里拼。
 */
export function resolveEngine(config = {}, deps = {}) {
  const cwd = deps.pluginRoot ?? PLUGIN_ROOT;
  if (config.engineCommand) {
    return { command: config.engineCommand, args: [...(config.engineArgs ?? [])], cwd };
  }
  const python = resolvePython(config, deps);
  const script = config.engineScript ? path.resolve(config.engineScript) : path.join(cwd, 'engine', 'server.py');
  return { command: python, args: ['-u', script], cwd };
}

/**
 * 引擎子进程环境变量。
 * 协议里 argv 只有 --home/--session，其余开关用非冲突的 CU_LENS_* 环境变量传给引擎：
 *   CU_LENS_GUARD_POLICY  护栏策略文件（config.guardPolicyPath；引擎不读也不影响默认策略；
 *                          跨应用拖放白名单 cross_app_drag_targets 也写在这个文件里）
 *   CU_LENS_VIS_DEFAULT   画面比对默认值（config.visDefault；和 CU_LENS_VIS 的硬覆盖区分开）
 *   CU_LENS_OCR_LANG      OCR 默认语言（config.ocrLang）
 *   CU_LENS_HOME / CU_LENS_SESSION  便于引擎写日志与审计时标注
 */
export function engineEnv(config = {}, env = process.env) {
  const out = {
    ...env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    CU_LENS_HOME: resolveHome(config, env),
    CU_LENS_SESSION: config.session ?? 'default',
    CU_LENS_VIS_DEFAULT: config.visDefault === false ? 'off' : 'on',
  };
  // 测试后门（CU_LENS_FAKE_INPUT=1 会跳过窗口层落点校验、改用记录型假后端）只允许
  // 直接拉起 server.py 的验证脚本设置；插件启动的引擎永不继承，避免环境残留导致
  // 真实桌面动作被静默降级（也防止有人靠环境变量绕开真实注入的自检）。
  delete out.CU_LENS_FAKE_INPUT;
  if (config.hotCache === false) out.CU_LENS_HOTCACHE = 'off';
  if (config.guardPolicyPath) out.CU_LENS_GUARD_POLICY = config.guardPolicyPath;
  if (config.ocrLang) out.CU_LENS_OCR_LANG = config.ocrLang;
  // ---- 类 Skydive（v1.10.0）：活帧/速度/接管/叠加层 ----
  if (config.liveFrames === false) out.CU_LENS_LIVE = 'off';
  if (Number.isFinite(Number(config.liveFps))) out.CU_LENS_LIVE_FPS = String(config.liveFps);
  if (Number.isFinite(Number(config.liveIdleMs))) out.CU_LENS_LIVE_IDLE_MS = String(config.liveIdleMs);
  if (config.speed) out.CU_LENS_SPEED = String(config.speed);
  out.CU_LENS_TAKEOVER = config.takeover === true ? 'on' : 'off';
  if (Number.isFinite(Number(config.actStableTimeoutMs))) out.CU_LENS_ACT_STABLE_MS = String(config.actStableTimeoutMs);
  if (config.overlayStopButton === false) out.CU_LENS_STOP_BUTTON = 'off';
  out.CU_LENS_STOP_POSITION = normalizeStopPosition(config.overlayStopPosition);
  if (Number.isFinite(Number(config.overlayDefaultTtlMs))) out.CU_LENS_OVERLAY_TTL = String(config.overlayDefaultTtlMs);
  // ---- 语音：密钥只走环境变量，不进 argv（进程列表里看不到） ----
  const key = (config.asrApiKey || env.CU_LENS_ASR_KEY || env.DEEPSEEK_API_KEY || '').trim();
  if (key) out.CU_LENS_ASR_KEY = key;
  if (config.asrEndpoint) out.CU_LENS_ASR_ENDPOINT = config.asrEndpoint;
  if (Number.isFinite(Number(config.asrPricePerHour))) out.CU_LENS_ASR_PRICE = String(config.asrPricePerHour);
  if (Number(config.audioBudgetYuan) > 0) out.CU_LENS_AUDIO_BUDGET = String(config.audioBudgetYuan);
  if (config.audioKeep === true) out.CU_LENS_AUDIO_KEEP = '1';
  return out;
}
