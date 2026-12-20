// dsh-cu-lens · 记忆卡片读取（系统提示动态段的数据源）
//
// 引擎每次成功的写操作后重建 <home>/memory.card.json；这里只负责同步读它的 `text` 字段。
// 关键约束：
//   - 缓存有界：默认 TTL 10 分钟，过期后重读文件；缓存按 home 区分，不再进程内永久冻结；
//   - 读侧过期：每次 text() 都按当前时间检查 activity.valid_until，过期就把 activity 行从
//     文本里整行删掉；卡片 generated 距今超过 30 天同样删（防止长期运行的进程永久留「进行中」）；
//   - 信任边界：卡片文本由引擎生成（首行声明、来源标签、指令过滤都在引擎侧），Node 原样注入，
//     只做上面这一处删除，不拼接、不解读；
//   - 缓存为空时每次 text() 重试（引擎可能晚一点才写出第一张卡）；
//   - 文件缺失 / JSON 坏 / 字段缺失 / 读失败 → 返回 ''，绝不 throw（抛会让整个系统提示组装失败）。
//
// 纯 node: 内置，零依赖。resetMemoryCard() 只给测试用。

import fs from 'node:fs';
import path from 'node:path';

/** 卡片文件名（与引擎侧一致）。 */
export const MEMORY_CARD_FILE = 'memory.card.json';

/** 默认缓存时长：10 分钟。 */
export const DEFAULT_TTL_MS = 10 * 60 * 1000;

/** 卡片 generated 超过这个天数，activity 行一律不注入。 */
export const ACTIVITY_MAX_AGE_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 卡片文件路径；没给 home 时返回 null。 */
export function memoryCardPath(home) {
  return home ? path.join(home, MEMORY_CARD_FILE) : null;
}

function toTime(value) {
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function resolveNow(now) {
  const value = typeof now === 'function' ? now() : now;
  const n = Number(value);
  return Number.isFinite(n) ? n : Date.now();
}

/**
 * 从文本里整行删掉 activity 行（精确匹配，去首尾空白后比较整行）。
 * 找不到就原样返回（引擎格式变了也不误删别的行）。
 */
function stripActivityLine(text, activityText) {
  const target = String(activityText).replace(/\r\n/g, '\n').trim();
  if (!target) return text;
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const kept = lines.filter((line) => line.trim() !== target);
  if (kept.length === lines.length) return text;
  return kept.join('\n');
}

/** 「- [进行中·…」整行（旧卡没有 activity 对象时，只能按行形状删）。 */
const ACTIVITY_LINE_RE = /^- \[进行中·/;

/**
 * 按行正则删掉所有「进行中」行（兼容 activity 缺失/valid_until 非法的旧 v2.0 卡片）。
 * 其它行原样保留；一行都没删时原样返回。
 */
function stripActivityLines(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const kept = lines.filter((line) => !ACTIVITY_LINE_RE.test(line.trim()));
  if (kept.length === lines.length) return text;
  return kept.join('\n');
}

/**
 * 把卡片数据变成当前该注入的文本（纯函数，不改缓存）。
 * activity 过期（valid_until < now）或卡片生成超过 30 天时，删掉 activity 那一行；
 * 旧卡没有 activity 对象、或 valid_until 缺失/非法时，只要 generated 超过 30 天，
 * 就按行正则删掉所有「进行中」行（generated 也缺失时无法判断年龄，不删）。
 * 删完只剩空白/页脚也照常返回，不报错。
 */
function renderCardText(card, nowMs) {
  if (!card || typeof card.text !== 'string' || !card.text.trim()) return '';
  let text = card.text;
  const { activity } = card;
  const hasActivityText = Boolean(activity && typeof activity.text === 'string' && activity.text.trim());
  const until = hasActivityText ? toTime(activity.valid_until) : null;
  const generatedAt = toTime(card.generated);
  const tooOld = generatedAt !== null && nowMs - generatedAt > ACTIVITY_MAX_AGE_DAYS * DAY_MS;
  if (hasActivityText && until !== null) {
    const expired = nowMs > until;
    if (expired || tooOld) text = stripActivityLine(text, activity.text);
  } else if (tooOld) {
    // activity 缺失/为 null/valid_until 非法：没有精确行可匹配，按「进行中」行形状删。
    text = stripActivityLines(text);
  }
  return text.trim();
}

/** 把 JSON 解析结果收敛成缓存用的卡片结构（只保留需要的字段）。 */
function toCard(data) {
  if (!data || typeof data !== 'object') return null;
  const text = typeof data.text === 'string' ? data.text : '';
  if (!text.trim()) return null;
  const activity = data.activity && typeof data.activity === 'object' && typeof data.activity.text === 'string'
    ? { text: data.activity.text, valid_until: data.activity.valid_until }
    : null;
  return { text, activity, generated: data.generated };
}

/**
 * 读一次卡片文件（不缓存）。仅供诊断/测试；系统提示请用 createMemoryCardReader。
 * @param {string|null} home
 * @param {{now?: number|Function}} [options] 固定时钟（测试用）
 * @returns {string} 卡片文本（已应用 activity 过期删除）；缺失/异常一律 ''
 */
export function readMemoryCardFile(home, options = {}) {
  const file = memoryCardPath(home);
  if (!file) return '';
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return renderCardText(toCard(data), resolveNow(options.now));
  } catch {
    return '';
  }
}

/**
 * 创建一个卡片读取器：缓存按 home 绑定，TTL 到期或缓存为空时重读文件。
 * 每次 text() 都用当前时间重新判断 activity 是否过期，所以缓存命中也能让「进行中」按时消失。
 *
 * @param {{home?: string|null, ttlMs?: number, now?: number|Function}} [options]
 * @returns {{home: string|null, ttlMs: number, text: () => string, reset: () => void}}
 */
export function createMemoryCardReader(options = {}) {
  const home = options.home ?? null;
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Math.max(0, Number(options.ttlMs)) : DEFAULT_TTL_MS;
  const file = memoryCardPath(home);
  /** 缓存：{card, at}；只缓存非空卡片。 */
  let cache = null;

  const readCard = () => {
    if (!file) return null;
    try {
      return toCard(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      return null;
    }
  };

  return {
    home,
    ttlMs,
    text() {
      const nowMs = resolveNow(options.now);
      if (cache && nowMs - cache.at < ttlMs) return renderCardText(cache.card, nowMs);
      const card = readCard();
      if (!card) {
        cache = null;
        return '';
      }
      cache = { card, at: nowMs };
      return renderCardText(card, nowMs);
    },
    reset() {
      cache = null;
    },
  };
}

/** 默认读取器（真实时钟 + 默认 TTL），按 home 分开缓存。 */
const defaultReaders = new Map();

function defaultReader(home) {
  const key = home ?? '';
  let reader = defaultReaders.get(key);
  if (!reader) {
    reader = createMemoryCardReader({ home });
    defaultReaders.set(key, reader);
  }
  return reader;
}

/**
 * 读卡片文本（默认 TTL 10 分钟，按 home 区分缓存）。
 * 第一次读到非空文本后缓存，TTL 到期重读；缓存为空则每次重试。
 */
export function readMemoryCard(home) {
  return defaultReader(home).text();
}

/** 清空默认缓存（测试用；不要在生产路径上调用）。 */
export function resetMemoryCard() {
  defaultReaders.clear();
}
