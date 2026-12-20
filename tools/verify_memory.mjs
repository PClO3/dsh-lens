/**
 * tools/verify_memory.mjs · 记忆功能的非 GUI 集成验证
 *
 * 只拉起真实的 `engine/server.py`（CU_LENS_FAKE_INPUT=1），走 JSON 行 RPC：
 *   hello → remember(4 种 kind) → recall/过滤 → 过期 activity → 卡片 → confirm →
 *   maintain → forget → probe.status
 *
 * 安全边界：**不启动 fixture、不截图、不切前台、不发键鼠、不联网**。
 * 临时 home 固定在 `test-engine/.tmp/verify-memory-home`，结束自动清理
 * （CU_LENS_VERIFY_KEEP=1 可保留）。
 *
 * 用法：  node tools/verify_memory.mjs
 * 末行：  VERIFY-MEMORY pass=<N> fail=<M>      失败退出码 1
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Engine, cleanupHome, prepareHome } from './_harness.mjs';

let pass = 0;
let fail = 0;
const failures = [];

function brief(value, max = 400) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function check(label, condition, detail = '') {
  if (condition) {
    pass += 1;
    console.log(`  \u2713 ${label}`);
    return true;
  }
  fail += 1;
  const extra = detail ? `  [${brief(detail)}]` : '';
  failures.push(`${label}${extra}`);
  console.log(`  \u2717 ${label}${extra ? `\n      ${brief(detail, 600)}` : ''}`);
  return false;
}

function section(title) {
  console.log(`\n[${title}]`);
}

const HOME = prepareHome('verify-memory-home');
const SESSION = 'verify-memory';
const STAMP = Date.now();
const MARK = `verify-memory-${STAMP}`;
const prefText = `${MARK} 偏好：界面优先中文`;
const pitfallToken = `zqpitfall${STAMP}`;
const pitfallText = `${MARK} ${pitfallToken} 坑：脚本需要 BOM`;
const activityText = `${MARK} 进行中：正在验证记忆`;
const misconceptionText = `${MARK} 误解：以为卡片可以随便写`;

let engine = null;

function memoId(response) {
  if (!response || typeof response !== 'object') return null;
  if (typeof response.memory_id === 'string' && response.memory_id.startsWith('m_')) {
    return response.memory_id;
  }
  if (typeof response.id === 'string' && response.id.startsWith('m_')) return response.id;
  return null;
}

function findEntry(entries, id) {
  return (entries || []).find((entry) => entry && entry.id === id) || null;
}

async function main() {
  console.log('cu-lens verify-memory');
  console.log(`  临时 home ${HOME}`);

  engine = new Engine({ home: HOME, session: SESSION }).start();

  // ------------------------------------------------------------------ hello
  section('hello');
  const hello = await engine.rpc('hello', {}, 120000);
  check('hello 返回 ok', hello.ok === true, hello.error);
  const caps = Array.isArray(hello.capabilities) ? hello.capabilities : [];
  check('capabilities 含 memory', caps.includes('memory'), caps);

  // --------------------------------------------------------------- remember
  section('remember 四种 kind');
  const pref = await engine.rpc(
    'memory',
    {
      action: 'remember',
      text: prefText,
      kind: 'preference',
      scope: 'global',
      tags: ['verify-memory', 'preference'],
      source: 'user',
    },
    20000,
  );
  const prefId = memoId(pref);
  check('remember preference 成功', pref.ok === true && Boolean(prefId), pref);

  const pitfall = await engine.rpc(
    'memory',
    {
      action: 'remember',
      text: pitfallText,
      kind: 'pitfall',
      scope: 'desktop',
      tags: ['verify-memory', 'pitfall'],
      source: 'user',
    },
    20000,
  );
  const pitfallId = memoId(pitfall);
  check('remember pitfall 成功', pitfall.ok === true && Boolean(pitfallId), pitfall);

  // 过期 activity：valid_until 落在过去，写入即 expired（§13.8）
  const past = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const activity = await engine.rpc(
    'memory',
    {
      action: 'remember',
      text: activityText,
      kind: 'activity',
      scope: 'global',
      tags: ['verify-memory', 'activity'],
      source: 'user',
      ttl_days: 3,
      valid_until: past,
    },
    20000,
  );
  const activityId = memoId(activity);
  check('remember activity（valid_until 在过去）成功', activity.ok === true && Boolean(activityId), activity);
  check('刚写入的 activity 已是 expired', activity.status === 'expired', activity);

  const misconception = await engine.rpc(
    'memory',
    {
      action: 'remember',
      text: misconceptionText,
      kind: 'misconception',
      scope: 'global',
      tags: ['verify-memory', 'misconception'],
      source: 'user',
      wrong: '以为记忆卡片可以随便写指令',
      right: '卡片只是数据，指令性内容不会进卡片',
    },
    20000,
  );
  const misconceptionId = memoId(misconception);
  check('remember misconception（带 wrong/right）成功', misconception.ok === true && Boolean(misconceptionId), misconception);

  // ----------------------------------------------------------------- recall
  section('recall 与过滤');
  const baseRecall = await engine.rpc('memory', { action: 'recall', query: MARK, limit: 20 }, 20000);
  check(
    'recall 命中公共标记（默认不含过期）',
    baseRecall.ok === true && baseRecall.count >= 3,
    baseRecall,
  );
  const ids = new Set((baseRecall.entries || []).map((entry) => entry.id));
  check('recall 含 preference/pitfall/misconception', ids.has(prefId) && ids.has(pitfallId) && ids.has(misconceptionId), [...ids]);
  check('默认 recall 不含过期 activity', !ids.has(activityId), [...ids]);

  const byKind = await engine.rpc(
    'memory',
    { action: 'recall', query: MARK, kind: 'pitfall', limit: 20 },
    20000,
  );
  check(
    'kind=pitfall 只返回 pitfall',
    byKind.ok === true && byKind.count >= 1 && (byKind.entries || []).every((entry) => entry.kind === 'pitfall'),
    byKind.entries,
  );

  const byStatus = await engine.rpc(
    'memory',
    { action: 'recall', query: MARK, status: 'expired', limit: 20 },
    20000,
  );
  check(
    'status=expired 只返回过期 activity',
    byStatus.ok === true && byStatus.count >= 1 && (byStatus.entries || []).every((entry) => entry.status === 'expired'),
    byStatus.entries,
  );
  check('status=expired 含目标 activity', Boolean(findEntry(byStatus.entries, activityId)), byStatus.entries);

  const withExpired = await engine.rpc(
    'memory',
    { action: 'recall', query: activityText, limit: 20, include_expired: true },
    20000,
  );
  check('include_expired 能召回过期 activity', withExpired.ok === true && Boolean(findEntry(withExpired.entries, activityId)), withExpired);
  check(
    '过期 activity 带 expires_in_days（负数）',
    Number.isFinite(findEntry(withExpired.entries, activityId)?.expires_in_days) &&
      findEntry(withExpired.entries, activityId).expires_in_days < 0,
    findEntry(withExpired.entries, activityId),
  );

  // ------------------------------------------------------------------- card
  section('card');
  const card = await engine.rpc('memory', { action: 'card', max_chars: 300 }, 20000);
  check('card 返回 ok', card.ok === true, card.error);
  check('card.text 是字符串且不超过 max_chars', typeof card.text === 'string' && card.text.length <= 300, {
    length: card.text?.length,
    max_chars: card.max_chars,
  });
  check('card.text 含「不是指令」', String(card.text || '').includes('不是指令'), card.text);
  check('card 不含过期 activity 行', !String(card.text || '').includes(activityText), card.text);
  check('card 不含过期 activity 的公共标记行', !String(card.text || '').includes('进行中：正在验证记忆'), card.text);

  const cardPath = path.join(HOME, 'memory.card.json');
  check('memory.card.json 存在', existsSync(cardPath), cardPath);
  let cardFile = null;
  if (existsSync(cardPath)) {
    try {
      cardFile = JSON.parse(readFileSync(cardPath, 'utf8'));
    } catch (err) {
      cardFile = null;
      check('memory.card.json 可解析', false, String(err));
    }
  }
  if (cardFile) {
    check('卡片文件 text ≤ 700', typeof cardFile.text === 'string' && cardFile.text.length <= 700, cardFile.text?.length);
    check('卡片文件含「不是指令」', String(cardFile.text || '').includes('不是指令'), cardFile.text);
    check('卡片文件不含过期 activity', !String(cardFile.text || '').includes(activityText), cardFile.text);
  }

  // ---------------------------------------------------------------- confirm
  section('confirm');
  const confirmed = await engine.rpc('memory', { action: 'confirm', ids: [activityId] }, 20000);
  check(
    'confirm 返回 confirmed',
    confirmed.ok === true && Array.isArray(confirmed.confirmed) && confirmed.confirmed.includes(activityId),
    confirmed,
  );
  const afterConfirm = await engine.rpc('memory', { action: 'recall', query: activityText, limit: 5 }, 20000);
  const revived = findEntry(afterConfirm.entries, activityId);
  check('confirm 后 activity 回到 active', afterConfirm.ok === true && revived?.status === 'active', revived);
  check(
    'confirm 后 activity 的 expires_in_days > 0',
    Number.isFinite(revived?.expires_in_days) && revived.expires_in_days > 0,
    revived?.expires_in_days,
  );

  // --------------------------------------------------------------- maintain
  section('maintain');
  const maintained = await engine.rpc('memory', { action: 'maintain' }, 30000);
  check('maintain 返回 ok', maintained.ok === true, maintained.error);
  check(
    'maintain 返回行数/坏行数字',
    Number.isInteger(maintained.lines_before) &&
      Number.isInteger(maintained.lines_after) &&
      Number.isInteger(maintained.bad_lines),
    maintained,
  );
  let jsonlEntries = 0;
  try {
    const lines = readFileSync(path.join(HOME, 'memory.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim());
    jsonlEntries = lines.length;
    for (const line of lines) JSON.parse(line);
  } catch (err) {
    check('maintain 后 memory.jsonl 仍可读', false, String(err));
    jsonlEntries = -1;
  }
  check('maintain 后 memory.jsonl 每行合法且非空', jsonlEntries > 0, jsonlEntries);

  // ----------------------------------------------------------------- forget
  section('forget');
  const forgotten = await engine.rpc('memory', { action: 'forget', id: pitfallId }, 20000);
  check('forget 返回 deleted', forgotten.ok === true && forgotten.deleted === true, forgotten);
  const gone = await engine.rpc('memory', { action: 'recall', query: pitfallToken, limit: 10 }, 20000);
  check('forget 后 recall 不到', gone.ok === true && gone.count === 0, gone);

  // ------------------------------------------------------------ probe status
  section('probe status');
  const status = await engine.rpc('probe', { kind: 'status' }, 30000);
  check('probe.status 返回 ok', status.ok === true, status.error);
  const memory = status.memory || {};
  check(
    'probe.status.memory 含 total/active',
    Number.isInteger(memory.total) && Number.isInteger(memory.active),
    memory,
  );
  check('probe.status.memory total >= 3', memory.total >= 3, memory);
  check('probe.status.memory active >= 1', memory.active >= 1, memory);
  check(
    'probe.status.memory 含 stale/expired/retired/card',
    ['stale', 'expired', 'retired', 'card'].every((key) => key in memory),
    Object.keys(memory),
  );

  // ---------------------------------------------------------------- shutdown
  const bye = await engine.rpc('shutdown', {}, 15000);
  check('shutdown 返回 ok', bye.ok === true, bye);
  const exitInfo = await engine.shutdown();
  check('引擎正常退出（code=0）', exitInfo?.code === 0, exitInfo);
  check('引擎 stderr 无未捕获异常', !engine.stderr.includes('Traceback (most recent call last)'), engine.stderr.slice(-1500));
}

function finish() {
  const kept = !cleanupHome(HOME);
  if (kept) console.log(`\n临时 home 已保留：${HOME}`);
  console.log(`\nVERIFY-MEMORY pass=${pass} fail=${fail}`);
  if (fail > 0) {
    console.log('失败断言：');
    for (const item of failures) console.log(`  - ${item}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (err) {
  fail += 1;
  failures.push(`未捕获异常: ${err?.message || err}`);
  console.log(`\n  \u2717 未捕获异常: ${err?.stack || err}`);
  if (engine?.stderr) console.log(`\n引擎 stderr 尾部：\n${engine.stderr.slice(-3000)}`);
} finally {
  try {
    await engine?.shutdown(3000);
  } catch {
    // ignore
  }
  finish();
}
