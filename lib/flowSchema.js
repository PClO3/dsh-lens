// dsh-lens · 放权 2.0 流程工具通用框架 · 清单校验与编译（纯函数、不碰 IO、永不抛）
//
// 依据：《放权 2.0 · 通用「流程工具」框架 —— 最终方案》§3 / §5.1 与附录 A §A1 / §A2.4 / §A5.1 / §A7.3。
// 校验与运行共用同一个编译器（validate / draft / dry-run / install / run 五处共用）。

import crypto from 'node:crypto';

export const FLOW_TOOL_NAME = 'lens_flow';
export const FLOW_TOOL_PREFIX = 'lens_flow_';
export const FLOW_NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_PARAMS_SCHEMA_BYTES = 16 * 1024;
export const MAX_ASSEMBLED_DESC = 200;
export const MAX_TAG_LEN = 12;
export const DEFAULT_TIMEOUT_MS = 90_000;
export const MIN_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 180_000;
export const DEFAULT_EXPECT_MS = 3_000;
export const MIN_EXPECT_MS = 300;
export const MAX_EXPECT_MS = 15_000;
export const FLOW_STEPS_MAX = 12;

export const RISKS = Object.freeze(['read', 'local_write', 'external_effect']);
export const CONFIRM_MODES = Object.freeze(['every', 'first_n', 'auto']);
export const CLICK_FAMILY = Object.freeze(['click', 'double_click', 'right_click']);
export const FLOW_ACTIONS = Object.freeze(['click', 'double_click', 'right_click', 'type', 'key', 'scroll']);
export const STEP_KEYS = Object.freeze(['do', 'when', 'expect', 'expect_ms', 'on_fail']);
export const TOP_KEYS = Object.freeze([
  'name', 'version', 'description', 'example', 'risk', 'confirm_mode',
  'confirm_first_n', 'scenario', 'params', 'timeout_ms', 'steps',
]);
export const REQUIRED_TOP_KEYS = Object.freeze([
  'name', 'version', 'description', 'example', 'risk', 'scenario', 'params', 'steps',
]);
export const EXPECT_KEYS = Object.freeze(['text', 'text_gone', 'window', 'window_gone']);

/** 引擎明确在注入前拒绝的码（外发此时若 executed==0 且未发 act 则不锁；not_found 含 ambiguous 同计数）。 */
export const PRE_INJECTION_REJECT_CODES = Object.freeze(new Set([
  'bad_args', 'not_found', 'foreground_required', 'guard_blocked', 'unsupported', 'ocr_unavailable',
]));
/** on_fail:continue 只容忍的软失败（action_failed 且引擎码 ∈ 此集合，或 expect_failed）。 */
export const SOFT_FAIL_ENGINE_CODES = Object.freeze(new Set(['not_found', 'foreground_required', 'input_blocked']));
/** 运行前一次性全步预检与运行期替换后均拒绝的控制字符（引擎会把换行/制表转成 VK_RETURN/VK_TAB）。 */
export const FORBIDDEN_TEXT_CONTROL_RE = /[\n\r\t]/;

export const FIXED_FLOW_HINT = '先看现场图；前序步骤可能已生效，不要盲目重跑；需要时用 lens_probe/lens_screenshot/lens_act 手动接续；若界面已改版，按修复闭环重起草';

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return true;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function byteLength(value) {
  return Buffer.byteLength(value, 'utf8');
}

function errItem(path, message, hint, code) {
  return {
    path: path || '',
    message: String(message ?? ''),
    hint: String(hint ?? message ?? ''),
    ...(code ? { code } : {}),
  };
}

export function sha256Hex(textOrBytes) {
  return crypto.createHash('sha256').update(textOrBytes).digest('hex');
}

export function sha256Hex16(textOrBytes) {
  return sha256Hex(textOrBytes).slice(0, 16);
}

/** 工作区账本键：盘符小写 + 反斜杠 + 去尾分隔符后 sha256 前 16 位 hex。 */
export function normalizeWorkspacePath(workspacePath) {
  let p = String(workspacePath ?? '').trim().replace(/\//g, '\\');
  p = p.replace(/\\+$/, '');
  p = p.replace(/^([A-Z]):/, (m, letter) => `${letter.toLowerCase()}:`);
  return p;
}

export function workspaceKeyFor(workspacePath) {
  return sha256Hex16(normalizeWorkspacePath(workspacePath));
}

export function flowRegisteredName(name) {
  return `${FLOW_TOOL_PREFIX}${name}`;
}

/* ------------------------------------------------------------------ */
/* key 归一化与静态热键检查（复刻 guard.py:88-126 canonical_combo / 451-489 check_key） */
/* ------------------------------------------------------------------ */

const COMBO_ALIASES = Object.freeze({
  control: 'ctrl', ctl: 'ctrl',
  meta: 'win', super: 'win', windows: 'win', cmd: 'win', lwin: 'win', rwin: 'win',
  menu: 'alt',
  escape: 'esc',
  delete: 'del',
  return: 'enter',
  spacebar: 'space',
  arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
  pgup: 'pageup', pgdn: 'pagedown',
  prtsc: 'printscreen',
});
const MOD_ORDER = Object.freeze({ ctrl: 0, alt: 1, shift: 2, win: 3 });
const DEFAULT_BLOCKED_KEY_COMBOS = Object.freeze([
  'win+r', 'win+l', 'win+x', 'win+i',
  'ctrl+shift+esc', 'ctrl+shift+enter',
  'ctrl+alt+del', 'alt+f4', 'ctrl+esc',
]);

function comboParts(combo) {
  if (typeof combo !== 'string') return { canon: '', mods: [], key: '' };
  const parts = combo.split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
  const mods = [];
  const keys = [];
  for (const part of parts) {
    const alias = COMBO_ALIASES[part] ?? part;
    if (hasOwn(MOD_ORDER, alias)) {
      if (!mods.includes(alias)) mods.push(alias);
    } else {
      keys.push(alias);
    }
  }
  mods.sort((a, b) => MOD_ORDER[a] - MOD_ORDER[b]);
  const canon = [...mods, ...keys].join('+');
  const toks = canon ? canon.split('+') : [];
  const modSet = toks.filter((t) => hasOwn(MOD_ORDER, t));
  const mainKey = toks.filter((t) => !hasOwn(MOD_ORDER, t)).join('+');
  return { canon, mainKey, key: mainKey, mods: modSet, modsSorted: mods };
}

/** Python guard.canonical_combo 的 JS 等价。 */
export function canonicalCombo(key) {
  try {
    const { canon, mainKey, modsSorted } = comboParts(key);
    if (!canon) return { ok: false };
    return { ok: true, combo: canon, mainKey, mods: [...modsSorted] };
  } catch {
    return { ok: false };
  }
}

function parseComboBlockedParts(combo) {
  const { canon, mods, key } = comboParts(combo);
  return { canon, modSet: new Set(mods), key };
}

/**
 * Python guard.Policy.check_key（默认策略）的 JS 等价；默认叠加流程层「禁任何含 win 组合」的静态规则。
 * opts.flowWinBan === false 时只做 guard.py 原生检查（供 Py/JS parity 对照）。
 */
export function checkKey(key, opts = {}) {
  try {
    if (typeof key !== 'string') return { ok: false, reason: 'empty', code: 'guard_blocked', message: 'key 需要字符串' };
    const { canon, modSet, key: mainKey } = parseComboBlockedParts(key);
    if (!canon) {
      return { ok: false, reason: 'empty', code: 'guard_blocked', message: `热键无法解析（规范化结果为空）：${key}` };
    }
    if (!mainKey) {
      return { ok: false, reason: 'bare_modifier', code: 'guard_blocked', message: `裸修饰键 tap 禁止单独发送：${canon}（请改用组合键如 ctrl+a）` };
    }
    for (const blockedCombo of DEFAULT_BLOCKED_KEY_COMBOS) {
      const b = parseComboBlockedParts(blockedCombo);
      if (mainKey !== b.key) continue;
      let subset = true;
      for (const m of b.modSet) {
        if (!modSet.has(m)) { subset = false; break; }
      }
      if (subset) {
        return { ok: false, reason: 'blocked_combo', code: 'guard_blocked', message: `命中 guard 默认热键黑名单 ${blockedCombo}（规范化 ${canon}）` };
      }
    }
    if (opts.flowWinBan !== false && modSet.has('win')) {
      return { ok: false, reason: 'win_modifier', code: 'guard_blocked', message: `流程 DSL 禁止含 win 的组合键（${canon}）` };
    }
    return { ok: true, combo: canon, mainKey, mods: [...modSet].sort((a, b) => MOD_ORDER[a] - MOD_ORDER[b]) };
  } catch {
    return { ok: false, reason: 'exception', code: 'guard_blocked', message: 'key 归一化异常' };
  }
}

/** 对应 input.py parse_key 的静态可解析性：无空分段、非修饰键名合法、主键恰 1 个。 */
const SPECIAL_KEYS = new Set([
  'enter', 'tab', 'esc', 'space', 'backspace', 'bksp', 'del', 'insert', 'ins', 'home', 'end',
  'pageup', 'pagedown', 'up', 'down', 'left', 'right', 'capslock', 'numlock', 'scrolllock',
  'printscreen', 'pause', 'apps', 'semicolon', 'equals', 'equal', 'comma', 'minus', 'period', 'dot',
  'slash', 'grave', 'backtick', 'leftbracket', 'openbracket', 'backslash', 'rightbracket',
  'closebracket', 'quote', 'apostrophe', 'volumeup', 'volumedown', 'volumemute', 'medianext',
  'mediaprev', 'mediastop', 'mediaplay', 'sleep',
]);

function isParseableKey(key) {
  if (typeof key !== 'string' || key.trim() === '') return false;
  const rawSegs = key.trim().split('+');
  if (rawSegs.some((seg) => seg.trim() === '')) return false;
  let mainCount = 0;
  for (const raw of rawSegs) {
    const low = raw.trim().toLowerCase();
    const alias = COMBO_ALIASES[low] ?? low;
    if (hasOwn(MOD_ORDER, alias)) continue;
    const okSpecial = SPECIAL_KEYS.has(alias) || SPECIAL_KEYS.has(low);
    const okChar = low.length === 1 && /[a-z0-9]/.test(low);
    const okFn = /^f([1-9]|1[0-9]|2[0-4])$/.test(low);
    if (!okSpecial && !okChar && !okFn) return false;
    mainCount += 1;
  }
  return mainCount === 1;
}

/* ------------------------------------------------------------------ */
/* 参数 schema 与实参值校验                                              */
/* ------------------------------------------------------------------ */

const PARAM_TYPES = Object.freeze(['string', 'number', 'integer', 'boolean']);
const PARAM_PROP_KEYS = Object.freeze(['type', 'description', 'enum', 'minLength', 'maxLength', 'minimum', 'maximum']);
const PARAM_ROOT_KEYS = Object.freeze(['type', 'properties', 'required', 'additionalProperties']);

function valueMatchesType(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    default: return false;
  }
}

function typeLabel(type) {
  return { string: 'string', number: 'number', integer: 'integer', boolean: 'boolean' }[type] ?? String(type);
}

/** 按已校验的 params schema 校验一组实参（返回 errors 数组，path 以 prefix 开头）。 */
export function validateParamsValues(paramsSchema, values, prefix = 'example') {
  const errors = [];
  if (!isPlainObject(values)) {
    errors.push(errItem(prefix, `${prefix} 必须是对象（按 params 传参）`, `传一个符合 params 的对象`));
    return errors;
  }
  if (!isPlainObject(paramsSchema) || !isPlainObject(paramsSchema.properties)) {
    errors.push(errItem(`${prefix}`, 'params schema 非法，无法校验实参', '先修正 params'));
    return errors;
  }
  const props = paramsSchema.properties;
  const required = Array.isArray(paramsSchema.required) ? paramsSchema.required : Object.keys(props);
  for (const k of Object.keys(values)) {
    if (!hasOwn(props, k)) {
      errors.push(errItem(`${prefix}.${k}`, `未知参数 ${k}（additionalProperties:false）`, '只传 params.properties 里声明的参数'));
    }
  }
  for (const k of required) {
    if (!hasOwn(values, k) || values[k] === undefined) {
      errors.push(errItem(`${prefix}.${k}`, `缺少必填参数 ${k}（params 全部必填）`, `补上参数 ${k}`));
    }
  }
  for (const [k, spec] of Object.entries(props)) {
    if (!hasOwn(values, k) || values[k] === undefined) continue;
    const v = values[k];
    const p = `${prefix}.${k}`;
    if (!valueMatchesType(v, spec.type)) {
      errors.push(errItem(p, `参数 ${k} 类型应为 ${typeLabel(spec.type)}，收到 ${typeof v}`, `改成 ${typeLabel(spec.type)} 类型`));
      continue;
    }
    if (Array.isArray(spec.enum) && !spec.enum.some((item) => item === v)) {
      errors.push(errItem(p, `参数 ${k} 不在 enum 允许值内`, `取值限于 enum（长度 ${spec.enum.length}）`));
    }
    if (spec.type === 'string') {
      if (Number.isInteger(spec.minLength) && v.length < spec.minLength) {
        errors.push(errItem(p, `参数 ${k} 长度 ${v.length} 小于 minLength=${spec.minLength}`, `长度至少 ${spec.minLength} 字`));
      }
      if (Number.isInteger(spec.maxLength) && v.length > spec.maxLength) {
        errors.push(errItem(p, `参数 ${k} 长度 ${v.length} 超过 maxLength=${spec.maxLength}`, `缩短到 ${spec.maxLength} 字以内`));
      }
    }
    if (spec.type === 'number' || spec.type === 'integer') {
      if (typeof spec.minimum === 'number' && v < spec.minimum) {
        errors.push(errItem(p, `参数 ${k} 小于 minimum=${spec.minimum}`, `不小于 ${spec.minimum}`));
      }
      if (typeof spec.maximum === 'number' && v > spec.maximum) {
        errors.push(errItem(p, `参数 ${k} 大于 maximum=${spec.maximum}`, `不大于 ${spec.maximum}`));
      }
    }
  }
  return errors;
}

function validateParamsSchema(params, errors) {
  if (!isPlainObject(params)) {
    errors.push(errItem('params', 'params 必须是对象（JSON Schema 子集）', '写 {"type":"object","properties":{},"required":[],"additionalProperties":false}'));
    return false;
  }
  let ok = true;
  try {
    if (byteLength(JSON.stringify(params)) > MAX_PARAMS_SCHEMA_BYTES) {
      errors.push(errItem('params', 'params schema 超过 16 KB 体积上限（schema >16 KB，16384 B）', '精简参数个数与 description'));
      ok = false;
    }
  } catch {
    errors.push(errItem('params', 'params schema 无法 JSON 序列化（可能存在循环引用）', 'params 必须是纯 JSON 对象'));
    return false;
  }
  for (const k of Object.keys(params)) {
    if (!PARAM_ROOT_KEYS.includes(k)) {
      errors.push(errItem(`params.${k}`, `params 根不支持关键字 ${k}`, '根只允许 type/properties/required/additionalProperties'));
      ok = false;
    }
  }
  for (const k of PARAM_ROOT_KEYS) {
    if (!hasOwn(params, k)) {
      errors.push(errItem(k === 'type' ? 'params.type' : `params.${k}`, `params 缺少必填键 ${k}`, '补齐 type:"object"、properties、required、additionalProperties:false'));
      ok = false;
    }
  }
  if (params.type !== 'object') {
    errors.push(errItem('params.type', 'params.type 必须是 "object"', '根 type 写 "object"'));
    ok = false;
  }
  if (params.additionalProperties !== false) {
    errors.push(errItem('params.additionalProperties', 'params.additionalProperties 必须恰为 false', '写 "additionalProperties": false'));
    ok = false;
  }
  if (!Array.isArray(params.required)) {
    errors.push(errItem('params.required', 'params.required 必须是字符串数组，且等于全部属性键', '把 properties 的全部键都列入 required'));
    ok = false;
  }
  if (!isPlainObject(params.properties)) {
    errors.push(errItem('params.properties', 'params.properties 必须是对象', '给 properties 对象（无参数写 {}）'));
    return false;
  }
  const propKeys = Object.keys(params.properties);
  if (propKeys.length > 8) {
    errors.push(errItem('params.properties', `params 属性最多 8 个（当前 ${propKeys.length} 个）`, '精简到 ≤8 个参数'));
    ok = false;
  }
  if (Array.isArray(params.required)) {
    const reqSet = new Set(params.required);
    const allStrings = params.required.every((x) => typeof x === 'string');
    if (!allStrings || reqSet.size !== params.required.length
      || reqSet.size !== propKeys.length
      || propKeys.some((k) => !reqSet.has(k))) {
      errors.push(errItem('params.required', 'params 全部必填：required 必须恰好等于 properties 的全部键（无重复、无额外键）', '令 required = Object.keys(properties)'));
      ok = false;
    }
  }

  for (const [k, spec] of Object.entries(params.properties)) {
    const base = `params.properties.${k}`;
    if (!isPlainObject(spec)) {
      errors.push(errItem(base, `参数 ${k} 的 schema 必须是对象`, '写 {"type":"string", ...}'));
      ok = false;
      continue;
    }
    for (const key of Object.keys(spec)) {
      if (!PARAM_PROP_KEYS.includes(key)) {
        errors.push(errItem(`${base}.${key}`, `参数 ${k} 不支持关键字 ${key}（白名单外）`, '只允许 type/description/enum/minLength/maxLength/minimum/maximum'));
        ok = false;
      }
    }
    if (!PARAM_TYPES.includes(spec.type)) {
      errors.push(errItem(`${base}.type`, `参数 ${k} 的 type 只允许 string / number / integer / boolean`, '去掉 array/object/null 等类型，改用基本类型'));
      ok = false;
      continue;
    }
    if (spec.description !== undefined && (typeof spec.description !== 'string' || spec.description.length > 80)) {
      errors.push(errItem(`${base}.description`, `参数 ${k} description 必须是 ≤80 字字符串`, '缩短 description 到 80 字以内'));
      ok = false;
    }
    if (spec.enum !== undefined) {
      if (spec.type === 'boolean' || !Array.isArray(spec.enum) || spec.enum.length === 0
        || !spec.enum.every((item) => valueMatchesType(item, spec.type))) {
        errors.push(errItem(`${base}.enum`, `参数 ${k} enum 必须是非空同型数组（boolean 不可用 enum）`, '给非空且元素类型与 type 一致的数组'));
        ok = false;
      }
    }
    if (spec.minLength !== undefined || spec.maxLength !== undefined) {
      if (spec.type !== 'string') {
        errors.push(errItem(`${base}.${spec.minLength !== undefined ? 'minLength' : 'maxLength'}`, `minLength/maxLength 只用于 string 参数（${k} 是 ${spec.type}）`, '去掉长度约束或改 string 类型'));
        ok = false;
      } else {
        if (spec.minLength !== undefined && (!Number.isInteger(spec.minLength) || spec.minLength < 1)) {
          errors.push(errItem(`${base}.minLength`, `minLength 必须是 ≥1 的整数（收到 ${JSON.stringify(spec.minLength)}）`, 'minLength ≥ 1'));
          ok = false;
        }
        if (spec.maxLength !== undefined && (!Number.isInteger(spec.maxLength) || spec.maxLength < 1 || spec.maxLength > 1000)) {
          errors.push(errItem(`${base}.maxLength`, `maxLength 必须是 1..1000 的整数（收到 ${JSON.stringify(spec.maxLength)}）`, 'maxLength ≤ 1000'));
          ok = false;
        }
        if (Number.isInteger(spec.minLength) && Number.isInteger(spec.maxLength) && spec.minLength > spec.maxLength) {
          errors.push(errItem(`${base}.minLength`, `minLength(${spec.minLength}) 大于 maxLength(${spec.maxLength})`, '令 minLength ≤ maxLength'));
          ok = false;
        }
      }
    }
    if (spec.minimum !== undefined || spec.maximum !== undefined) {
      if (spec.type !== 'number' && spec.type !== 'integer') {
        errors.push(errItem(`${base}.${spec.minimum !== undefined ? 'minimum' : 'maximum'}`, 'minimum/maximum 只用于 number/integer 参数', '去掉数值边界或改数值类型'));
        ok = false;
      } else {
        if (spec.minimum !== undefined && (typeof spec.minimum !== 'number' || !Number.isFinite(spec.minimum))) {
          errors.push(errItem(`${base}.minimum`, 'minimum 必须是有限数值', '写有限数字'));
          ok = false;
        }
        if (spec.maximum !== undefined && (typeof spec.maximum !== 'number' || !Number.isFinite(spec.maximum))) {
          errors.push(errItem(`${base}.maximum`, 'maximum 必须是有限数值', '写有限数字'));
          ok = false;
        }
        if (typeof spec.minimum === 'number' && typeof spec.maximum === 'number' && spec.minimum > spec.maximum) {
          errors.push(errItem(`${base}.minimum`, `minimum(${spec.minimum}) 大于 maximum(${spec.maximum})`, '令 minimum ≤ maximum'));
          ok = false;
        }
      }
    }
  }
  return ok;
}

/* ------------------------------------------------------------------ */
/* 占位符（A1.6：语法、白名单、转义与单遍替换）                          */
/* ------------------------------------------------------------------ */

const PLACEHOLDER_NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;

/** 模板字符串静态检查；返回 { ok, errors }（错误不带 path，调用方补 path）。 */
function checkTemplateString(template, properties) {
  const localErrors = [];
  let i = 0;
  while (i < template.length) {
    if (template.startsWith('{{{{', i)) {
      i += 4;
      continue;
    }
    if (!template.startsWith('{{', i)) {
      i += 1;
      continue;
    }
    const close = template.indexOf('}}', i + 2);
    if (close < 0) {
      localErrors.push({ message: `占位符未闭合（含残留 "{{"）：位置 ${i} 附近片段 ${JSON.stringify(template.slice(i, i + 16))}`, code: 'E_PLACEHOLDER' });
      break;
    }
    const name = template.slice(i + 2, close);
    if (!PLACEHOLDER_NAME_RE.test(name)) {
      localErrors.push({ message: `占位符名字非法（仅允许 [a-z][a-z0-9_]{0,23}）：{{${name}}}`, code: 'E_PLACEHOLDER' });
    } else if (!isPlainObject(properties) || !hasOwn(properties, name)) {
      localErrors.push({ message: `占位符参数未声明：{{${name}}} 不在 params.properties 中`, code: 'E_PLACEHOLDER' });
    } else if (properties[name]?.type !== 'string') {
      localErrors.push({ message: `占位符参数必须是 string 类型（仅 string 可作占位符）：{{${name}}}`, code: 'E_PLACEHOLDER' });
    }
    i = close + 2;
  }
  return localErrors;
}

/** 单遍、非递归、字面量替换（参数值写入输出缓冲后不再扫描，$& 等不经过 replace 替换串语义）。 */
export function substituteWhitelistString(template, args) {
  let out = '';
  let i = 0;
  while (i < template.length) {
    if (template.startsWith('{{{{', i)) {
      out += '{{';
      i += 4;
      continue;
    }
    if (template.startsWith('{{', i)) {
      const close = template.indexOf('}}', i + 2);
      if (close < 0) {
        // 静态校验已拦；这里兜底按原文输出，不抛
        out += template.slice(i);
        break;
      }
      const name = template.slice(i + 2, close);
      out += String(args?.[name] ?? '');
      i = close + 2;
      continue;
    }
    out += template[i];
    i += 1;
  }
  return out;
}

function walkStringLeaves(node, visit, trail = '', depth = 0, seen = new WeakSet()) {
  if (depth > 40) {
    visit(undefined, trail || '', { tooDeep: true });
    return;
  }
  if (typeof node === 'string') {
    visit(node, trail || '', {});
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) {
    visit(undefined, trail || '', { circular: true });
    return;
  }
  seen.add(node);
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      walkStringLeaves(node[i], visit, `${trail}[${i}]`, depth + 1, seen);
    }
  } else {
    for (const key of Object.keys(node)) {
      const childPath = trail ? `${trail}.${key}` : key;
      walkStringLeaves(node[key], visit, childPath, depth + 1, seen);
    }
  }
  seen.delete(node);
}

/* ------------------------------------------------------------------ */
/* risk 下界（A1.7）                                                    */
/* ------------------------------------------------------------------ */

const RISK_RANK = Object.freeze({ read: 0, local_write: 1, external_effect: 2 });

function stepsOf(raw) {
  return Array.isArray(raw?.steps) ? raw.steps : [];
}

function stepDo(step) {
  return isPlainObject(step) && isPlainObject(step.do) ? step.do : null;
}

export function hasAnyDo(raw) {
  return stepsOf(raw).some((s) => stepDo(s) !== null);
}

export function minRisk(raw) {
  const steps = stepsOf(raw);
  if (!hasAnyDo(raw)) return 'read';
  let sawType = false;
  for (const step of steps) {
    const d = stepDo(step);
    if (!d) continue;
    if (d.action === 'type') {
      sawType = true;
      continue;
    }
    if (d.action === 'key') {
      const c = canonicalCombo(d.key);
      if (c.ok && c.mainKey === 'enter') return 'external_effect';
    }
    if (sawType && (d.action === 'key' || CLICK_FAMILY.includes(d.action))) {
      return 'external_effect';
    }
  }
  return 'local_write';
}

function riskLowerReason(raw, min) {
  const steps = stepsOf(raw);
  if (min === 'external_effect') {
    let sawType = false;
    for (const step of steps) {
      const d = stepDo(step);
      if (!d) continue;
      if (d.action === 'type') { sawType = true; continue; }
      if (d.action === 'key') {
        const c = canonicalCombo(d.key);
        if (c.ok && c.mainKey === 'enter') {
          return 'key 归一化后主键为 enter（含组合），risk 必须 external_effect';
        }
      }
      if (sawType && (d.action === 'key' || CLICK_FAMILY.includes(d.action))) {
        return '存在 type 步且其后出现任意 key 或 click 族步（click/double_click/right_click），risk 必须 external_effect';
      }
    }
    return 'risk 必须 external_effect';
  }
  if (min === 'read') return 'read ⇔ 无 do：没有任何 do 步骤时 risk 只能为 read';
  return '含 do（动作）步骤时 risk 至少为 local_write（read ⇔ 无 do）';
}

export function enforceRiskLowerBound(raw) {
  const declared = raw?.risk;
  const min = minRisk(raw);
  if (!RISKS.includes(declared)) {
    return {
      ok: false,
      risk: declared,
      raised: false,
      errors: [errItem('risk', `risk 必须是 read / local_write / external_effect（收到 ${JSON.stringify(declared)}）`, `写 "${min}" 或更高档`, 'E_RISK')],
    };
  }
  const tooLow = RISK_RANK[declared] < RISK_RANK[min];
  const readViolation = min === 'read' && declared !== 'read';
  if (tooLow || readViolation) {
    const reason = riskLowerReason(raw, min);
    return {
      ok: false,
      risk: declared,
      raised: true,
      errors: [errItem('risk', `${reason}（当前 risk=${declared}）`, `把 risk 改为 "${min}"（作者只能自愿调高，不能低于下界）`, 'E_RISK')],
    };
  }
  return { ok: true, risk: declared, raised: false, errors: [] };
}

/* ------------------------------------------------------------------ */
/* scenario / matcher 归一与匹配（A1.2）                                */
/* ------------------------------------------------------------------ */

export function normalizeProcessName(name) {
  if (name === null || name === undefined) return '';
  let text = String(name).trim().toLowerCase().replace(/\\/g, '/');
  if (text.includes('/')) text = text.slice(text.lastIndexOf('/') + 1);
  if (text.endsWith('.exe')) text = text.slice(0, -4);
  return text;
}

export function normalizeWindowClass(name) {
  return name === null || name === undefined ? '' : String(name).trim().toLowerCase();
}

export function normalizeWindowTitle(title) {
  if (title === null || title === undefined) return '';
  return String(title).replace(/\s+/g, ' ').trim().toLowerCase();
}

export function windowMatchesMatcher(win, matcher) {
  if (!win || typeof win !== 'object' || !matcher || typeof matcher !== 'object') return false;
  const keys = Object.keys(matcher);
  if (keys.length === 0) return false;
  if (matcher.title_contains !== undefined) {
    if (!normalizeWindowTitle(win.title).includes(normalizeWindowTitle(matcher.title_contains))) return false;
  }
  if (matcher.process !== undefined) {
    if (normalizeProcessName(win.process) !== normalizeProcessName(matcher.process)) return false;
  }
  if (matcher.class !== undefined) {
    if (normalizeWindowClass(win.class) !== normalizeWindowClass(matcher.class)) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* when / expect 静态校验                                               */
/* ------------------------------------------------------------------ */

function validateMatcher(matcher, basePath, errors, label) {
  if (!isPlainObject(matcher)) {
    errors.push(errItem(basePath, `${label} matcher 必须是对象`, '写 {process|title_contains|class}'));
    return;
  }
  const keys = Object.keys(matcher);
  const known = keys.filter((k) => ['title_contains', 'process', 'class'].includes(k));
  for (const k of keys) {
    if (!['title_contains', 'process', 'class'].includes(k)) {
      errors.push(errItem(`${basePath}.${k}`, `${label} 含未知键 ${k}`, '只用 title_contains / process / class'));
    }
  }
  if (known.length === 0) {
    errors.push(errItem(basePath, `${label} matcher 至少要有 1 个键（title_contains/process/class）`, '至少给一个匹配条件'));
  }
  for (const k of ['title_contains', 'process', 'class']) {
    if (!hasOwn(matcher, k)) continue;
    const v = matcher[k];
    const p = `${basePath}.${k}`;
    if (typeof v !== 'string' || v.trim().length === 0 || v.length > 60) {
      errors.push(errItem(p, `${label}.${k} 必须是非空且 ≤60 字的字符串`, '填 1..60 字匹配文本'));
      continue;
    }
    if (k !== 'title_contains' && v.includes('{{')) {
      errors.push(errItem(p, `占位符仅允许出现在白名单字段：${p} 不可替换`, 'process/class 写固定字面量'));
    }
  }
}

function validateWhen(when, basePath, properties, errors) {
  if (!isPlainObject(when)) {
    errors.push(errItem(basePath, 'when 必须是对象（4 模板之一）', 'C1 参数选支 / C2 window / C3 foreground / C4 text'));
    return;
  }
  const branchKeys = ['param', 'window', 'foreground', 'text'].filter((k) => hasOwn(when, k));
  if (branchKeys.length !== 1) {
    errors.push(errItem(basePath, 'when 必须匹配 C1(param) / C2(window) / C3(foreground) / C4(text) 之一且互斥（不可多模板混写或为空）', '每步 when 只选一种模板'));
    return;
  }
  const branch = branchKeys[0];
  if (branch === 'param') {
    const allowed = ['param', 'equals', 'in'];
    for (const k of Object.keys(when)) {
      if (!allowed.includes(k)) errors.push(errItem(`${basePath}.${k}`, `when C1 含未知键 ${k}`, 'C1 只写 param + equals 或 param + in'));
    }
    const hasEq = hasOwn(when, 'equals');
    const hasIn = hasOwn(when, 'in');
    if (hasEq === hasIn) {
      errors.push(errItem(`${basePath}.${hasEq ? 'in' : 'equals'}`, 'when C1 必须且只能给 equals 或 in 之一', '写 {param:"x", equals:…} 或 {param:"x", in:[…]}'));
    }
    const pName = when.param;
    const pSpec = typeof pName === 'string' ? properties?.[pName] : undefined;
    if (typeof pName !== 'string' || pName.length === 0 || !isPlainObject(properties) || !hasOwn(properties, pName)) {
      errors.push(errItem(`${basePath}.param`, `when.param 参数未声明：${JSON.stringify(pName)}`, 'param 必须是 params.properties 中已声明的参数名'));
    }
    if (hasEq) {
      if (pSpec && !valueMatchesType(when.equals, pSpec.type)) {
        errors.push(errItem(`${basePath}.equals`, `when.equals 类型必须与参数声明类型一致（${pSpec.type}）`, `改为 ${typeLabel(pSpec.type)} 字面量`));
      } else if (when.equals !== null && typeof when.equals === 'object') {
        errors.push(errItem(`${basePath}.equals`, 'when.equals 只能是 string/number/integer/boolean 字面量', '写基本类型字面量'));
      }
    }
    if (hasIn) {
      if (!Array.isArray(when.in) || when.in.length === 0) {
        errors.push(errItem(`${basePath}.in`, 'when.in 必须是非空数组', '给非空枚举子集数组'));
      } else if (!pSpec || pSpec.type === 'boolean' || !Array.isArray(pSpec.enum)) {
        errors.push(errItem(`${basePath}.in`, 'when.in 仅用于带 enum 的 string/number/integer 参数', '给参数加 enum 或改用 equals'));
        if (Array.isArray(when.in) && when.in.some((it) => typeof it === 'string' && it.includes('{{'))) {
          errors.push(errItem(`${basePath}.in`, 'when.in 不含占位符（非白名单字段）', 'when.in 写固定枚举字面量'));
        }
      } else {
        for (const item of when.in) {
          if (!valueMatchesType(item, pSpec.type) || !pSpec.enum.some((ev) => ev === item)) {
            errors.push(errItem(`${basePath}.in`, `when.in 的值必须 ⊆ 参数 enum（收到不符合项）`, '只放参数 enum 中已有的值'));
            break;
          }
        }
      }
    }
    return;
  }
  if (branch === 'window') {
    for (const k of Object.keys(when)) {
      if (!['window', 'state'].includes(k)) errors.push(errItem(`${basePath}.${k}`, `when C2 含未知键 ${k}`, 'C2 只允许 window + state?'));
    }
    validateMatcher(when.window, `${basePath}.window`, errors, 'when.window');
    if (hasOwn(when, 'state') && !['appear', 'gone'].includes(when.state)) {
      errors.push(errItem(`${basePath}.state`, 'when.state 只能是 appear 或 gone', '写 appear（缺省）或 gone'));
    }
    return;
  }
  if (branch === 'foreground') {
    for (const k of Object.keys(when)) {
      if (k !== 'foreground') errors.push(errItem(`${basePath}.${k}`, `when C3 恰一键 foreground，不支持键 ${k}`, '只保留 foreground 键'));
    }
    validateMatcher(when.foreground, `${basePath}.foreground`, errors, 'when.foreground');
    return;
  }
  // C4 text
  for (const k of Object.keys(when)) {
    if (!['text', 'state'].includes(k)) errors.push(errItem(`${basePath}.${k}`, `when C4 含未知键 ${k}`, 'C4 只允许 text + state?'));
  }
  if (typeof when.text !== 'string' || when.text.length === 0 || when.text.length > 100) {
    errors.push(errItem(`${basePath}.text`, 'when.text 必须是非空且 ≤100 字的字符串（可含占位符）', '给 1..100 字文字模板'));
  }
  if (hasOwn(when, 'state') && !['appear', 'gone'].includes(when.state)) {
    errors.push(errItem(`${basePath}.state`, 'when.state 只能是 appear 或 gone', '写 appear（缺省）或 gone'));
  }
}

/* ------------------------------------------------------------------ */
/* do 静态校验                                                          */
/* ------------------------------------------------------------------ */

const DO_ALLOWED_KEYS = Object.freeze({
  click: ['action', 'find'],
  double_click: ['action', 'find'],
  right_click: ['action', 'find'],
  type: ['action', 'text', 'replace'],
  key: ['action', 'key'],
  scroll: ['action', 'find', 'amount', 'direction'],
});

function validateDo(d, basePath, errors, risk) {
  if (!isPlainObject(d)) {
    errors.push(errItem(basePath, 'do 必须是动作对象', '写 {"action":"click","find":"…"}'));
    return;
  }
  const action = d.action;
  if (!FLOW_ACTIONS.includes(action)) {
    const isFocus = action === 'focus_window';
    errors.push(errItem(
      `${basePath}.action`,
      isFocus
        ? '不支持的动作 focus_window：DSL 不含 focus_window，flow 内不换窗'
        : `不支持的动作 ${JSON.stringify(action)}：动作白名单只有 click/double_click/right_click/type/key/scroll 六种`,
      isFocus
        ? 'DSL 不含 focus_window，flow 内不换窗；先用 lens_act focus_window 或手动把目标窗口切到前台再调用 flow'
        : '改用 6 种动作之一，只用 find 文字锚点；move/drag/坐标等交回手动 lens_act',
      'E_DO',
    ));
    return;
  }
  const allowed = DO_ALLOWED_KEYS[action];
  for (const k of Object.keys(d)) {
    if (allowed.includes(k)) continue;
    const p = `${basePath}.${k}`;
    if (action === 'type') {
      const isTarget = ['x', 'y', 'ix', 'iy', 'find', 'mark', 'click', 'target', 'anchor', 'image', 'near', 'match_index', 'match_text'].includes(k);
      const fullMsg = `type 禁 submit/目标字段；发送必须拆为独立 key 或 click 步（type 步 + 发送步）—— 不支持字段 ${k}`;
      errors.push(errItem(
        p,
        fullMsg,
        isTarget || k === 'submit'
          ? `${fullMsg}；type 只写 action + text + replace?`
          : `type 只写 action + text + replace?（禁用 pace/cps/submit）：不支持字段 ${k}`,
      ));
    } else {
      const targetLike = ['x', 'y', 'ix', 'iy', 'mark', 'anchor', 'image', 'near', 'match_index', 'match_text', 'text', 'submit', 'key'].includes(k);
      const fullMsg = targetLike
        ? `不支持字段 ${k}：只用 find 文字锚点（禁坐标 x/y/ix/iy、mark、anchor、image、near、match_index、match_text）`
        : `不支持字段 ${k}（${action} 未知字段或禁用字段）`;
      errors.push(errItem(
        p,
        fullMsg,
        targetLike
          ? `只用 find 文字锚点；${action} 合法字段：${allowed.join(', ')}（多命中会失败交回手动 lens_act）`
          : `只允许字段：${allowed.join(', ')}`,
      ));
    }
  }

  if (action === 'click' || action === 'double_click' || action === 'right_click' || action === 'scroll') {
    if (!hasOwn(d, 'find') || typeof d.find !== 'string' || d.find.length < 1 || d.find.length > 100) {
      errors.push(errItem(
        `${basePath}.find`,
        action === 'scroll'
          ? 'scroll 必须带 find，且为 1..100 字（禁裸滚）'
          : `${action}.find 必填且为 1..100 字（可含占位符）`,
        action === 'scroll'
          ? 'scroll 必须带 find，amount 1..100，direction 仅 up/down'
          : '写 1..100 字文字锚点，或 {{string参数}}',
      ));
    }
  }

  if (action === 'type') {
    if (!hasOwn(d, 'text') || typeof d.text !== 'string' || d.text.length < 1 || d.text.length > 1000) {
      errors.push(errItem(`${basePath}.text`, 'type.text 必填且模板长 1..1000 字', '写文字或 {{string参数}}（1..1000 字）'));
    }
    if (hasOwn(d, 'replace') && typeof d.replace !== 'boolean') {
      errors.push(errItem(`${basePath}.replace`, 'type.replace 必须是 boolean（true/false）', '写 true 或 false'));
    }
  }

  if (action === 'key') {
    if (typeof d.key !== 'string' || d.key.length < 1 || d.key.length > 40) {
      errors.push(errItem(`${basePath}.key`, `key 必须是 1..40 字的字面量字符串（当前长度 ${typeof d.key === 'string' ? d.key.length : '非字符串'}）`, '写 1..40 字按键如 "enter"、"ctrl+a"'));
    } else {
      if (d.key.includes('{{')) {
        errors.push(errItem(`${basePath}.key`, 'key 不可占位符（占位符仅允许出现在白名单字段，key 写固定字面量）', '把 key 写成固定按键字面量'));
      }
      const c = canonicalCombo(d.key);
      const ck = checkKey(d.key);
      if (!c.ok || !ck.ok || !isParseableKey(d.key)) {
        const msg = !ck.ok
          ? `key 被静态拒绝（${ck.reason}）：${ck.message}`
          : `key 不可解析（归一化或 parse_key 校验失败）：${d.key.slice(0, 40)}`;
        errors.push(errItem(
          `${basePath}.key`,
          msg,
          '裸修饰键、空键、含 win 组合与 guard 默认黑名单（alt+f4/ctrl+esc/win+r 等）一律禁；用如 ctrl+a / enter / esc / tab',
        ));
      }
    }
  }

  if (action === 'scroll') {
    if (hasOwn(d, 'amount') && (!Number.isInteger(d.amount) || d.amount < 1 || d.amount > 100)) {
      errors.push(errItem(`${basePath}.amount`, `scroll.amount 必须是 1..100 整数（收到 ${JSON.stringify(d.amount)}）`, 'scroll 必须带 find，amount 1..100，direction 仅 up/down'));
    }
    if (hasOwn(d, 'direction') && !['up', 'down'].includes(d.direction)) {
      errors.push(errItem(`${basePath}.direction`, `scroll.direction 只能是 up / down（收到 ${JSON.stringify(d.direction)}）`, 'scroll 必须带 find，amount 1..100，direction 仅 up/down'));
    }
  }

  void risk;
}

/* ------------------------------------------------------------------ */
/* 描述拼装（A7.3）                                                     */
/* ------------------------------------------------------------------ */

export function flowTag(version, risk) {
  return risk === 'external_effect' ? `[流程 v${version}｜外发]` : `[流程 v${version}]`;
}

/**
 * 拼装工具描述：`<description>；例 <example 紧凑 JSON>；<轻标>`。
 * 支持 assembleFlowDescription(manifest) 或 assembleFlowDescription(descriptionString, { example, version, risk, tag })。
 */
export function assembleFlowDescription(input, opts = {}) {
  const m = typeof input === 'string' ? null : (input && typeof input === 'object' ? input : {});
  const description = m ? m.description : input;
  const example = opts.example !== undefined ? opts.example : m?.example;
  const version = opts.version !== undefined ? opts.version : m?.version;
  const risk = opts.risk !== undefined ? opts.risk : m?.risk;
  const tag = opts.tag !== undefined ? opts.tag : flowTag(version, risk);
  let exampleText = '';
  try {
    exampleText = JSON.stringify(example);
  } catch {
    exampleText = '';
  }
  return `${String(description ?? '')}；例 ${exampleText ?? ''}；${tag}`;
}

export function checkAssembledDescription(description, example, tag) {
  let assembled = '';
  try {
    assembled = `${String(description ?? '')}；例 ${JSON.stringify(example)}；${tag}`;
  } catch {
    assembled = '';
  }
  const errors = [];
  if (typeof tag === 'string' && tag.length > MAX_TAG_LEN) {
    errors.push(errItem('description', `拼装描述的轻标超过 ${MAX_TAG_LEN} 字（当前 ${tag.length} 字）`, '轻标只用 [流程 v<N>] 或 [流程 v<N>｜外发]（N=1..999）'));
  }
  if (assembled.length > MAX_ASSEMBLED_DESC) {
    errors.push(errItem('description', `拼装描述超过 ${MAX_ASSEMBLED_DESC} 字硬顶（当前 ${assembled.length} 字）`, '缩短 description 或 example'));
  }
  return { ok: errors.length === 0, errors, assembled };
}

/* ------------------------------------------------------------------ */
/* 主校验入口 validateFlow                                              */
/* ------------------------------------------------------------------ */

export function validateFlow(rawInput, options = {}) {
  const errors = [];
  const warnings = [];
  let raw = rawInput;
  try {
    if (typeof rawInput === 'string') {
      const stripped = rawInput.charCodeAt(0) === 0xFEFF ? rawInput.slice(1) : rawInput;
      if (byteLength(stripped) > MAX_MANIFEST_BYTES) {
        return { ok: false, errors: [errItem('', '清单超过 64 KB 体积上限（>64 KB，65536 B）', '精简清单内容到 64 KB 以内')], warnings: [] };
      }
      try {
        raw = JSON.parse(stripped);
      } catch (e) {
        return { ok: false, errors: [errItem('', `清单不是合法 JSON：${String(e?.message ?? e).slice(0, 120)}`, '修正 JSON 语法后再试')], warnings: [] };
      }
    } else if (isPlainObject(rawInput) || Array.isArray(rawInput)) {
      // 深嵌套 / 循环引用预检：JSON 序列化失败或超深直接拒（不抛）
      try {
        walkStringLeaves(rawInput, (_s, _p, info) => {
          if (info.tooDeep) errors.push(errItem('', '清单嵌套过深（>40 层），超出 DSL 结构范围', '按扁平步骤清单结构书写'));
          if (info.circular) errors.push(errItem('', '清单包含循环引用，不是纯 JSON 对象', '去掉循环引用'));
        }, '', 0, new WeakSet());
        if (errors.length > 0) return { ok: false, errors, warnings: [] };
        if (byteLength(JSON.stringify(rawInput)) > MAX_MANIFEST_BYTES) {
          return { ok: false, errors: [errItem('', '清单超过 64 KB 体积上限（>64 KB，65536 B）', '精简清单内容到 64 KB 以内')], warnings: [] };
        }
      } catch {
        return { ok: false, errors: [errItem('', '清单无法 JSON 序列化（可能存在循环引用或特殊对象）', '只传纯 JSON 对象')], warnings: [] };
      }
    }

    if (!isPlainObject(raw)) {
      return { ok: false, errors: [errItem('', `清单必须是 JSON 对象（收到 ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}）`, '传清单对象或 JSON 文本')], warnings: [] };
    }

    // 1. 顶层键闭集与必填
    for (const k of Object.keys(raw)) {
      if (!TOP_KEYS.includes(k)) {
        errors.push(errItem(k, `未知键 "${k}"（未知顶层键，严格 11 键闭集）`, '删除该键；合法顶层字段为：name, version, description, example, risk, confirm_mode, confirm_first_n, scenario, params, timeout_ms, steps（enabled/pin/hwnd/foreground_required 等状态或运行参数不允许写进清单）'));
      }
    }
    for (const k of REQUIRED_TOP_KEYS) {
      if (!hasOwn(raw, k)) {
        errors.push(errItem(k, `缺少必填顶层字段 ${k}`, `补上 ${k} 字段`));
      }
    }

    // 2. 元信息
    if (!hasOwn(raw, 'name') || typeof raw.name !== 'string' || !FLOW_NAME_RE.test(raw.name)) {
      errors.push(errItem('name', `name 必须匹配 [a-z][a-z0-9_]{0,23}（1..24 位小写字母开头）`, '改成如 note_search、chat_send 的小写下划线名'));
    }
    if (options.fileName !== undefined && options.fileName !== null) {
      const base = String(options.fileName).replace(/^.*[\\/]/, '');
      if (typeof raw.name === 'string' && FLOW_NAME_RE.test(raw.name) && base !== `${raw.name}.json`) {
        errors.push(errItem('name', `文件名 ${base} 必须等于 ${raw.name}.json（文件名必须 = name.json）`, `重命名为 ${raw.name}.json`));
      }
    }
    if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1 || raw.version > 999) {
      errors.push(errItem('version', `version 必须是 1..999 的整数（收到 ${JSON.stringify(raw.version)}）`, 'version 写 1..999 整数'));
    }
    if (typeof raw.description !== 'string' || raw.description.length < 1 || raw.description.length > 110) {
      errors.push(errItem('description', `description 必须是 1..110 字的字符串（当前 ${typeof raw.description === 'string' ? raw.description.length : '非字符串'} 字）`, '结果动词开头 + when + 边界，控制在 1..110 字'));
    } else {
      if (raw.description.startsWith('[')) {
        errors.push(errItem('description', 'description 不得以 "[" 开头（不要实验品/标签前缀）', '去掉开头的 "["，直接以结果动词开头'));
      }
      if (raw.description.includes('{{')) {
        errors.push(errItem('description', 'description 不含占位符（非白名单字段出现 {{）', 'description 写固定说明文字'));
      }
    }
    if (hasOwn(raw, 'timeout_ms') && (typeof raw.timeout_ms !== 'number' || !Number.isInteger(raw.timeout_ms) || raw.timeout_ms < MIN_TIMEOUT_MS || raw.timeout_ms > MAX_TIMEOUT_MS)) {
      errors.push(errItem('timeout_ms', `timeout_ms 必须是 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 的整数（缺省 ${DEFAULT_TIMEOUT_MS}）`, `写 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 整数或省略`));
    }

    // 3. params
    const paramsOk = validateParamsSchema(raw.params, errors);
    try {
    if (isPlainObject(raw.params) && JSON.stringify(raw.params).includes('{{')) {
      errors.push(errItem('params', 'params 内字符串不含占位符（非白名单字段）', 'params 只写 JSON Schema 约束，不写 {{}}'));
    }
  } catch {}
  const properties = paramsOk && isPlainObject(raw.params?.properties) ? raw.params.properties : null;

    // 4. example
    if (!hasOwn(raw, 'example') || !isPlainObject(raw.example)) {
      errors.push(errItem('example', 'example 必须是对象，且通过本清单 params 校验', '写一组符合 params 的示例实参对象'));
    } else {
      if (properties) {
        const exErrs = validateParamsValues(raw.params, raw.example, 'example');
        for (const e of exErrs) {
          errors.push(errItem(e.path === 'example' ? 'example' : e.path, e.message, e.hint));
        }
      }
      try {
        const compact = JSON.stringify(raw.example);
        if (byteLength(compact) > 0 && compact.length > 60) {
          errors.push(errItem('example', `example 紧凑 JSON 超过 60 字（当前 ${compact.length} 字，紧凑 ≤60 字）`, '缩短 example 里的示例值文字'));
        }
      } catch {
        errors.push(errItem('example', 'example 无法 JSON 序列化', 'example 用纯 JSON 值'));
      }
      try {
        if (JSON.stringify(raw.example).includes('{{')) {
          errors.push(errItem('example', 'example 不含占位符（非白名单字段出现 {{）', 'example 填实际示例值，不写 {{}} 模板'));
        }
      } catch {}
    }

    // 5. risk 下界 + confirm 规则
    const enforced = enforceRiskLowerBound(raw);
    for (const e of enforced.errors) errors.push(e);
    if (hasOwn(raw, 'confirm_mode')) {
      if (raw.risk !== 'external_effect' || !CONFIRM_MODES.includes(raw.confirm_mode)) {
        errors.push(errItem('confirm_mode', `confirm_mode 只在 risk=external_effect 时允许，且取值 ∈ every|first_n|auto（当前 risk=${JSON.stringify(raw.risk)}, confirm_mode=${JSON.stringify(raw.confirm_mode)}）`, raw.risk === 'external_effect' ? 'confirm_mode 写 every / first_n / auto' : '非外发流程删掉 confirm_mode 字段'));
      }
    }
    if (hasOwn(raw, 'confirm_first_n')) {
      if (raw.confirm_mode !== 'first_n' || !Number.isInteger(raw.confirm_first_n) || raw.confirm_first_n < 1 || raw.confirm_first_n > 10) {
        errors.push(errItem('confirm_first_n', 'confirm_first_n 只在 confirm_mode=first_n 时允许，且为 1..10 整数（缺省 1）', '改 confirm_mode="first_n" 并写 1..10，或删掉 confirm_first_n'));
      }
    }

    // 6. scenario
    if (!isPlainObject(raw.scenario)) {
      errors.push(errItem('scenario', 'scenario 必须是对象，键取自 {title_contains, process, class} 至少 1 个', '给 scenario.process（含 do 必填）或 title_contains/class'));
    } else {
      const sKeys = Object.keys(raw.scenario);
      const knownS = sKeys.filter((k) => ['title_contains', 'process', 'class'].includes(k));
      for (const k of sKeys) {
        if (!['title_contains', 'process', 'class'].includes(k)) {
          errors.push(errItem(`scenario.${k}`, `scenario 未知键 ${k}（只允许 title_contains / process / class）`, '只保留 title_contains/process/class'));
        }
      }
      if (knownS.length === 0) {
        errors.push(errItem('scenario', 'scenario 至少要给 1 个匹配键（title_contains/process/class）', '至少给一个非空匹配条件'));
      }
      for (const k of knownS) {
        const v = raw.scenario[k];
        if (typeof v !== 'string' || v.trim().length === 0 || v.length > 60) {
          errors.push(errItem(`scenario.${k}`, `scenario.${k} 必须是非空且 ≤60 字的字符串（当前长度 ${typeof v === 'string' ? v.length : '非字符串'}）`, '写 1..60 字非空匹配串'));
        } else if (v.includes('{{')) {
          errors.push(errItem(`scenario.${k}`, `scenario.${k} 不含占位符（非白名单字段）`, 'scenario 写固定字面量'));
        }
      }
      if (hasAnyDo(raw) && !(typeof raw.scenario.process === 'string' && raw.scenario.process.trim().length > 0)) {
        errors.push(errItem('scenario.process', '所有含 do 的流程必须含非空 scenario.process（强制 scenario.process + 固定 pin）', '给 scenario.process 填目标进程名，如 "msedge"'));
      }
    }

    // 7. steps 结构
    const steps = raw.steps;
    if (!Array.isArray(steps)) {
      errors.push(errItem('steps', `steps 必须是数组（1..${FLOW_STEPS_MAX} 步，上限 ${FLOW_STEPS_MAX}，当前非数组）`, '给 1..12 个步骤组成的数组'));
    } else {
      if (steps.length < 1 || steps.length > FLOW_STEPS_MAX) {
        errors.push(errItem('steps', `steps 步数范围 1..${FLOW_STEPS_MAX}（上限 ${FLOW_STEPS_MAX}，当前 ${steps.length} 步，不符上限 12）`, `增删步骤使步数落在 1..${FLOW_STEPS_MAX} 之间`));
      }
      for (let i = 0; i < steps.length; i += 1) {
        const s = steps[i];
        const sp = `steps[${i}]`;
        if (!isPlainObject(s)) {
          errors.push(errItem(sp, `步骤必须是对象（收到 ${Array.isArray(s) ? 'array' : typeof s}）`, '每步是 {do?, when?, expect?, expect_ms?, on_fail?} 对象'));
          continue;
        }
        for (const k of Object.keys(s)) {
          if (!STEP_KEYS.includes(k)) {
            errors.push(errItem(`${sp}.${k}`, `步骤未知键 ${JSON.stringify(k)}（闭集 {do, when, expect, expect_ms, on_fail}）`, `删除 ${sp}.${k}；合法步骤字段为：do, when, expect, expect_ms, on_fail`));
          }
        }
        const hasDo = hasOwn(s, 'do') && s.do !== undefined;
        const hasExpect = hasOwn(s, 'expect') && s.expect !== undefined;
        if (!hasDo && !hasExpect) {
          errors.push(errItem(`${sp}.do`, `步骤 ${i} 的 do 与 expect 至少给一个（纯等待步写 expect + 显式 expect_ms）`, '写 do（动作）或 expect（断言/纯等待）'));
        }
        if (hasOwn(s, 'expect_ms')) {
          if (!hasExpect) {
            errors.push(errItem(`${sp}.expect_ms`, 'expect_ms 只在带 expect 时允许（不随单独 do 出现）', '补上 expect 或删掉 expect_ms'));
          }
          if (typeof s.expect_ms !== 'number' || !Number.isInteger(s.expect_ms) || s.expect_ms < MIN_EXPECT_MS || s.expect_ms > MAX_EXPECT_MS) {
            errors.push(errItem(`${sp}.expect_ms`, `expect_ms 必须是 ${MIN_EXPECT_MS}..${MAX_EXPECT_MS} 的整数（含两端；收到 ${JSON.stringify(s.expect_ms)}）`, `写 ${MIN_EXPECT_MS}..${MAX_EXPECT_MS} 整数；带 do 步可省略默认 ${DEFAULT_EXPECT_MS}`));
          }
        }
        if (!hasDo && hasExpect && !hasOwn(s, 'expect_ms')) {
          errors.push(errItem(`${sp}.expect_ms`, `纯等待步（无 do 只有 expect）必须显式写 expect_ms（不套默认 ${DEFAULT_EXPECT_MS}）`, `给纯等待步显式加 expect_ms（${MIN_EXPECT_MS}..${MAX_EXPECT_MS}）`));
        }
        if (hasOwn(s, 'on_fail')) {
          if (!['abort', 'continue'].includes(s.on_fail)) {
            errors.push(errItem(`${sp}.on_fail`, `on_fail 只能是 abort 或 continue（收到 ${JSON.stringify(s.on_fail)}）`, '写 "abort"（默认）或 "continue"'));
          } else if (s.on_fail === 'continue' && (!hasDo || raw.risk === 'external_effect')) {
            errors.push(errItem(
              `${sp}.on_fail`,
              !hasDo ? '纯等待步禁止 on_fail:continue' : 'external_effect 外发流程禁止 on_fail:continue',
              '把 on_fail 改为 "abort"（或省略），外发与纯等待步必须失败即停',
            ));
          }
        }
        if (hasDo) validateDo(s.do, `${sp}.do`, errors, raw.risk);
        if (hasOwn(s, 'when') && s.when !== undefined) {
          validateWhen(s.when, `${sp}.when`, properties, errors);
        }
        if (hasExpect) {
          if (!isPlainObject(s.expect) || Object.keys(s.expect).length !== 1 || !EXPECT_KEYS.includes(Object.keys(s.expect)[0])) {
            errors.push(errItem(`${sp}.expect`, 'expect 必须是 4 模板之一且恰一键（text / text_gone / window / window_gone）', '如 {"text":"完成"} 或 {"window":"对话框"}'));
          } else {
            const k = Object.keys(s.expect)[0];
            const v = s.expect[k];
            if (typeof v !== 'string' || v.length < 1 || v.length > 100) {
              errors.push(errItem(`${sp}.expect.${k}`, `expect.${k} 必须是非空且 ≤100 字的字符串（可占位符；当前长度 ${typeof v === 'string' ? v.length : '非字符串'}）`, '写 1..100 字文本或 {{string参数}}'));
            }
          }
        }
      }

      // 占位符检查（只查模板字符串本身）：
      // - 白名单叶走模板语法/声明/string 校验
      // - 其余一切字符串叶（含非白名单的 {{{{）只要含 "{{" 即报错
      const whitelistPaths = new Set();
      for (let i = 0; i < steps.length; i += 1) {
        const s = steps[i];
        if (!isPlainObject(s)) continue;
        if (isPlainObject(s.do)) {
          if (s.do.action === 'type') whitelistPaths.add(`steps[${i}].do.text`);
          if (CLICK_FAMILY.includes(s.do.action) || s.do.action === 'scroll') whitelistPaths.add(`steps[${i}].do.find`);
        }
        if (isPlainObject(s.when)) {
          if (typeof s.when.text === 'string' && hasOwn(s.when, 'text') && !hasOwn(s.when, 'param') && !hasOwn(s.when, 'window') && !hasOwn(s.when, 'foreground')) {
            whitelistPaths.add(`steps[${i}].when.text`);
          }
          if (isPlainObject(s.when.window) && hasOwn(s.when.window, 'title_contains')) {
            whitelistPaths.add(`steps[${i}].when.window.title_contains`);
          }
          if (isPlainObject(s.when.foreground) && hasOwn(s.when.foreground, 'title_contains')) {
            whitelistPaths.add(`steps[${i}].when.foreground.title_contains`);
          }
        }
        if (isPlainObject(s.expect)) {
          for (const k of EXPECT_KEYS) {
            if (hasOwn(s.expect, k) && Object.keys(s.expect).length === 1) whitelistPaths.add(`steps[${i}].expect.${k}`);
          }
        }
      }
      // 非 steps 区域单独全量扫一遍（params 内部字符串同样禁 {{）
      const checkNonWhitelistRoot = (rootVal, rootPath) => {
        walkStringLeaves(rootVal, (val, leafPath) => {
          if (typeof val === 'string' && val.includes('{{')) {
            errors.push(errItem(leafPath || rootPath, '占位符仅允许出现在白名单字段（非白名单字段出现 {{ 即报错，{{{{ 也不转义）', '删除该处的 {{，或把文字放到 type.text/do.find/when.text/expect 白名单位置'));
          }
        }, rootPath, 0, new WeakSet());
      };
      for (const k of Object.keys(raw)) {
        if (k === 'steps') continue;
        checkNonWhitelistRoot(raw[k], k);
      }
      for (let i = 0; i < steps.length; i += 1) {
        walkStringLeaves(steps[i], (val, leafPath) => {
          if (typeof val !== 'string') return;
          if (whitelistPaths.has(leafPath)) {
            for (const le of checkTemplateString(val, properties ?? {})) {
              errors.push(errItem(leafPath, le.message, '占位符语法 {{name}}，name 须为已声明的 string 参数；字面 {{ 用 {{{{ 转义（仅白名单有效）', le.code));
            }
          } else if (val.includes('{{')) {
            errors.push(errItem(leafPath, '占位符仅允许出现在白名单字段（非白名单字段含 {{ 即报错）', '把该处改为字面量（不含 {{）'));
          }
        }, `steps[${i}]`, 0, new WeakSet());
      }
    }

    // 8. 拼装描述与 warning
    const tag = flowTag(raw.version, raw.risk);
    const checkedDesc = checkAssembledDescription(raw.description, raw.example, tag);
    for (const ce of checkedDesc.errors) {
      errors.push(errItem(ce.path, ce.message, ce.hint));
    }
    const assembled = checkedDesc.assembled;

    // W_ENTER_THEN_DO（不阻断）
    const okSteps = Array.isArray(steps) ? steps : [];
    for (let i = 0; i < okSteps.length; i += 1) {
      const s = okSteps[i];
      const d = stepDo(s);
      if (!d || d.action !== 'key' || typeof d.key !== 'string') continue;
      const c = canonicalCombo(d.key);
      if (!c.ok || c.mainKey !== 'enter') continue;
      let hasLaterUnconditionalDo = false;
      for (let j = i + 1; j < okSteps.length; j += 1) {
        const sj = okSteps[j];
        if (stepDo(sj) && !(isPlainObject(sj) && hasOwn(sj, 'when') && sj.when !== undefined)) {
          hasLaterUnconditionalDo = true;
          break;
        }
      }
      if (hasLaterUnconditionalDo) {
        warnings.push({
          code: 'W_ENTER_THEN_DO',
          path: `steps[${i}].do.key`,
          message: 'key 归一化主键含 enter 的步之后仍有无条件 do 步（发送步后建议只保留纯等待/断言，或互斥 when 分支）',
          hint: '把后续 do 放到互斥 when 分支里，或删掉多余的后置动作',
        });
      }
    }

    const normalized = errors.length === 0
      ? buildNormalizedManifest(raw)
      : undefined;
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      ...(normalized ? { normalized } : {}),
      assembledDescription: assembled,
    };
  } catch (e) {
    return {
      ok: false,
      errors: [errItem('', `清单校验异常（已安全收敛，未抛错）：${String(e?.message ?? e).slice(0, 120)}`, '检查清单是否为纯 JSON 对象且结构符合规范')],
      warnings: [],
    };
  }
}

function buildNormalizedManifest(raw) {
  const steps = (raw.steps ?? []).map((s) => {
    const out = { ...s };
    if (hasOwn(s, 'on_fail') === false) out.on_fail = 'abort';
    if (hasOwn(s, 'expect')) out.expect_ms = s.expect_ms ?? DEFAULT_EXPECT_MS;
    if (s.when && s.when.window && s.when.state === undefined) out.when = { ...s.when, state: 'appear' };
    if (s.when && s.when.text && s.when.state === undefined) out.when = { ...out.when, state: 'appear' };
    if (s.do && (s.do.action === 'click' || s.do.action === 'double_click' || s.do.action === 'right_click' || s.do.action === 'scroll')) {
      if (s.do.action === 'scroll') out.do = { ...s.do, amount: s.do.amount ?? 1, direction: s.do.direction ?? 'down' };
    }
    if (s.do && s.do.action === 'type' && s.do.replace === undefined) out.do = { ...s.do, replace: false };
    return out;
  });
  const out = {
    name: raw.name,
    version: raw.version,
    description: raw.description,
    example: { ...raw.example },
    risk: raw.risk,
    scenario: { ...raw.scenario },
    params: raw.params,
    timeout_ms: raw.timeout_ms ?? DEFAULT_TIMEOUT_MS,
    steps,
  };
  if (raw.risk === 'external_effect') {
    out.confirm_mode = raw.confirm_mode ?? 'every';
    if (out.confirm_mode === 'first_n') out.confirm_first_n = raw.confirm_first_n ?? 1;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* compileFlow：入口实参校验 + 全步替换预检 + 计划生成                    */
/* ------------------------------------------------------------------ */

function singleActionPayload(doObj, args) {
  const action = doObj.action;
  if (CLICK_FAMILY.includes(action)) {
    return { action, find: substituteWhitelistString(doObj.find, args) };
  }
  if (action === 'type') {
    const out = { action: 'type', text: substituteWhitelistString(doObj.text, args) };
    if (doObj.replace !== undefined) out.replace = Boolean(doObj.replace);
    return out;
  }
  if (action === 'key') {
    const c = canonicalCombo(doObj.key);
    return { action: 'key', key: c.ok ? c.combo : doObj.key };
  }
  if (action === 'scroll') {
    return {
      action: 'scroll',
      find: substituteWhitelistString(doObj.find, args),
      amount: doObj.amount ?? 1,
      direction: doObj.direction ?? 'down',
    };
  }
  return { action };
}

function targetLabelForAction(payload) {
  if (payload.action === 'click' || payload.action === 'double_click' || payload.action === 'right_click' || payload.action === 'scroll') {
    return `find:${payload.find}`;
  }
  if (payload.action === 'key') return `key:${payload.key}`;
  return undefined;
}

/** expect 4 模板 → 独立 wait payload（不含 session，调用方补 session）。 */
export function buildFlowWaitPayload(expectObj, timeoutMs, args) {
  const k = Object.keys(expectObj)[0];
  const value = substituteWhitelistString(expectObj[k], args);
  switch (k) {
    case 'text': return { condition: 'text', text: value, text_state: 'appear', timeout_ms: timeoutMs };
    case 'text_gone': return { condition: 'text', text: value, text_state: 'disappear', timeout_ms: timeoutMs };
    case 'window': return { condition: 'window', window_title_contains: value, window_state: 'appear', timeout_ms: timeoutMs };
    case 'window_gone': return { condition: 'window', window_title_contains: value, window_state: 'disappear', timeout_ms: timeoutMs };
    default: return { condition: 'time', timeout_ms: timeoutMs };
  }
}

function hasBadControl(s) {
  return FORBIDDEN_TEXT_CONTROL_RE.test(s);
}

/** 预检/校验一份已代入字符串叶的长度与控制字符。返回错误数组。 */
function checkSubstitutedFields(manifest, args) {
  const errors = [];
  (manifest.steps ?? []).forEach((s, i) => {
    const sp = `steps[${i}]`;
    const addErr = (path, msg, hint) => errors.push(errItem(path, msg, hint, 'bad_args'));
    if (isPlainObject(s.when)) {
      if (typeof s.when.text === 'string' && s.when.text.length > 0 && !hasOwn(s.when, 'param') && !hasOwn(s.when, 'window')) {
        const v = substituteWhitelistString(s.when.text, args);
        if (v.length < 1 || v.length > 100 || hasBadControl(v)) {
          addErr(`${sp}.when.text`, `第 ${i + 1} 步 when.text 替换后须为 1..100 字且不含 \\n/\\r/\\t（当前长度 ${v.length}${hasBadControl(v) ? '，含换行/制表控制符' : ''}）`, '调整参数值使替换后的文字在 1..100 字且不含换行/回车/制表');
        }
      }
      if (isPlainObject(s.when.window) && typeof s.when.window.title_contains === 'string') {
        const v = substituteWhitelistString(s.when.window.title_contains, args);
        if (v.length < 1 || v.length > 60 || hasBadControl(v)) {
          addErr(`${sp}.when.window.title_contains`, `第 ${i + 1} 步 when.window.title_contains 替换后长度须 1..60 且不含控制字符（当前长度 ${v.length}）`, '缩短参数值并去掉换行/制表');
        }
      }
      if (isPlainObject(s.when.foreground) && typeof s.when.foreground.title_contains === 'string') {
        const v = substituteWhitelistString(s.when.foreground.title_contains, args);
        if (v.length < 1 || v.length > 60 || hasBadControl(v)) {
          addErr(`${sp}.when.foreground.title_contains`, `第 ${i + 1} 步 when.foreground.title_contains 替换后长度须 1..60 且不含控制字符（当前长度 ${v.length}）`, '缩短参数值并去掉换行/制表');
        }
      }
    }
    if (isPlainObject(s.do)) {
      const d = s.do;
      if (d.action === 'type' && typeof d.text === 'string') {
        const v = substituteWhitelistString(d.text, args);
        if (v.length < 1 || v.length > 1000 || hasBadControl(v)) {
          addErr(`${sp}.do.text`, `第 ${i + 1} 步 type.text 替换后须为 1..1000 字且不含 \\n/\\r/\\t（当前长度 ${v.length}${hasBadControl(v) ? '，含换行/回车/制表' : ''}）`, '把多行文字拆成多次输入或清理换行/制表后再传参');
        }
      }
      if ((CLICK_FAMILY.includes(d.action) || d.action === 'scroll') && typeof d.find === 'string') {
        const v = substituteWhitelistString(d.find, args);
        if (v.length < 1 || v.length > 100 || hasBadControl(v)) {
          addErr(`${sp}.do.find`, `第 ${i + 1} 步 do.find 替换后须为 1..100 字且不含 \\n/\\r/\\t（当前长度 ${v.length}）`, '缩短锚点参数到 100 字内并去掉换行/制表');
        }
      }
    }
    if (isPlainObject(s.expect)) {
      const k = Object.keys(s.expect)[0];
      if (EXPECT_KEYS.includes(k) && typeof s.expect[k] === 'string') {
        const v = substituteWhitelistString(s.expect[k], args);
        if (v.length < 1 || v.length > 100 || hasBadControl(v)) {
          addErr(`${sp}.expect.${k}`, `第 ${i + 1} 步 expect.${k} 替换后须为 1..100 字且不含 \\n/\\r/\\t（当前长度 ${v.length}）`, '调整参数值使断言文本在 1..100 字且不含换行/制表');
        }
      }
    }
  });
  return errors;
}

/** 入口实参 + 全步替换预检（validate / dry-run / run 共用；只校验不改写清单）。 */
export function preflightFlowArgs(manifest, args) {
  const v = validateFlow(manifest);
  if (!v.ok) return { ok: false, code: 'invalid_manifest', errors: v.errors, warnings: v.warnings };
  const actualArgs = args === undefined || args === null ? {} : args;
  const argErrors = validateParamsValues(manifest.params, actualArgs, 'args');
  if (argErrors.length > 0) {
    return { ok: false, code: 'bad_args', errors: argErrors.map((e) => ({ ...e, code: 'bad_args' })), warnings: v.warnings };
  }
  const preErrors = checkSubstitutedFields(manifest, actualArgs);
  if (preErrors.length > 0) {
    return { ok: false, code: 'bad_args', errors: preErrors, warnings: v.warnings };
  }
  return { ok: true, args: actualArgs, warnings: v.warnings };
}

/** 单步 when / do / expect 在各自时机单遍替换（不提前改清单）。 */
export function substituteWhenForStep(when, args) {
  if (!isPlainObject(when)) return undefined;
  if (hasOwn(when, 'param')) return { ...when, in: Array.isArray(when.in) ? [...when.in] : when.in };
  if (hasOwn(when, 'window')) {
    const w = { ...when.window };
    if (typeof w.title_contains === 'string') w.title_contains = substituteWhitelistString(w.title_contains, args);
    return { window: w, state: when.state ?? 'appear' };
  }
  if (hasOwn(when, 'foreground')) {
    const f = { ...when.foreground };
    if (typeof f.title_contains === 'string') f.title_contains = substituteWhitelistString(f.title_contains, args);
    return { foreground: f };
  }
  if (typeof when.text === 'string') {
    return { text: substituteWhitelistString(when.text, args), state: when.state ?? 'appear' };
  }
  return { ...when };
}

export function compileFlow(raw, args) {
  try {
    const v = validateFlow(raw);
    if (!v.ok) return { ok: false, errors: v.errors, warnings: v.warnings };
    const pf = preflightFlowArgs(raw, args);
    if (!pf.ok) return { ok: false, code: pf.code ?? 'bad_args', errors: pf.errors, warnings: pf.warnings };
    const actualArgs = pf.args;
    const minR = minRisk(raw);
    const planSteps = raw.steps.map((s, idx) => {
      const hasDo = isPlainObject(s.do);
      const hasExpect = isPlainObject(s.expect);
      const expectMs = hasExpect ? (s.expect_ms ?? DEFAULT_EXPECT_MS) : undefined;
      const payload = hasDo ? singleActionPayload(s.do, actualArgs) : buildFlowWaitPayload(s.expect, expectMs, actualArgs);
      const target = hasDo ? targetLabelForAction(payload) : undefined;
      return {
        i: idx + 1,
        kind: hasDo ? 'act' : 'wait',
        action: hasDo ? s.do.action : null,
        payload,
        ...(target ? { target } : {}),
        ...(hasOwn(s, 'when') ? { when: substituteWhenForStep(s.when, actualArgs) } : {}),
        ...(hasExpect ? { expect: buildFlowWaitPayload(s.expect, expectMs, actualArgs) } : {}),
        ...(hasExpect ? { expect_ms: expectMs } : {}),
        on_fail: s.on_fail ?? 'abort',
      };
    });
    return {
      ok: true,
      plan: {
        flow: raw.name,
        version: raw.version,
        risk: raw.risk,
        timeout_ms: raw.timeout_ms ?? DEFAULT_TIMEOUT_MS,
        scenario: { ...raw.scenario },
        steps: planSteps,
        riskRaised: RISK_RANK[raw.risk] > RISK_RANK[minR],
        hash: sha256Hex(JSON.stringify(raw)),
        warnings: v.warnings.map((w) => w.message ?? String(w)),
      },
      warnings: v.warnings,
    };
  } catch (e) {
    return {
      ok: false,
      code: 'bad_args',
      errors: [errItem('', `编译失败（已安全收敛）：${String(e?.message ?? e).slice(0, 120)}`, '检查清单与参数格式')],
    };
  }
}

/* ------------------------------------------------------------------ */
/* example 两份可直接过校验的模板（附录 A §A7.7 原样）                    */
/* ------------------------------------------------------------------ */

export const EXAMPLE_LOCAL_WRITE = Object.freeze({
  name: 'note_search',
  version: 1,
  description: '在记事本搜索框填入关键字但不提交；当需要在记事本内定位于某段文字且窗口已打开时用；不发送、不新建窗口',
  example: { query: '会议纪要' },
  risk: 'local_write',
  scenario: { process: 'notepad' },
  params: {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 50, description: '要填入搜索框的关键字' },
    },
    required: ['query'],
    additionalProperties: false,
  },
  steps: [
    { do: { action: 'click', find: '搜索' } },
    { do: { action: 'type', text: '{{query}}' } },
  ],
});

export const EXAMPLE_EXTERNAL_EFFECT = Object.freeze({
  name: 'chatapp_send',
  version: 1,
  description: '在当前聊天窗口发送一条文字消息；当用户让你在该窗口发消息且窗口已打开时用；不新建会话、不发附件、不代替登录',
  example: { text: '你好' },
  risk: 'external_effect',
  confirm_mode: 'every',
  scenario: { title_contains: 'ChatApp', process: 'chatapp' },
  params: {
    type: 'object',
    properties: {
      text: { type: 'string', minLength: 1, maxLength: 1000, description: '要发送的消息原文' },
    },
    required: ['text'],
    additionalProperties: false,
  },
  timeout_ms: 60_000,
  steps: [
    { do: { action: 'click', find: '输入消息' } },
    { do: { action: 'type', text: '{{text}}' }, expect: { text_gone: '输入消息' }, expect_ms: 2000 },
    { do: { action: 'key', key: 'enter' }, expect: { text: '输入消息' }, expect_ms: 3000 },
  ],
});

export function exampleManifests() {
  return {
    local_write: JSON.parse(JSON.stringify(EXAMPLE_LOCAL_WRITE)),
    external_effect: JSON.parse(JSON.stringify(EXAMPLE_EXTERNAL_EFFECT)),
  };
}
