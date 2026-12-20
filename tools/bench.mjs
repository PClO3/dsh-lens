/**
 * tools/bench.mjs · 引擎基准（真实 Python / 真实截图 / 真实 OCR）
 *
 * 同一个引擎、同一个 fixture 窗口（`CU-LENS TESTBED`）上测：
 *   - see          10 次：target=window，marks=true，max_width=1280（完整截图+OCR+CV+标注）
 *   - probe.find   20 次：use_last_shot=false（每次重新截图+OCR+检索，端到端）
 *   - probe.pixel_region 5 次：取 see 的 capture 内一块固定区域
 *   - probe.image  20 次：用首帧标题/按钮区域当模板，在当前帧重新定位（region 缺省 = box 外扩 3×）
 *
 * 输出每组 count/min/P50/P95/max（毫秒），末行：
 *   BENCH see=…p50 …p95 | find=… | diff=… | anchor=…
 *
 * 安全：引擎固定 CU_LENS_FAKE_INPUT=1（本脚本不调 act），只截自己的 fixture 窗口
 * （运行期间 --topmost）；结束 shutdown 引擎、杀掉 fixture、清理 test-engine/.tmp/bench-home。
 *
 * 用法：  node tools/bench.mjs
 * 调试：  CU_LENS_VERIFY_KEEP=1 保留临时 home；CU_LENS_VERIFY_STDERR=1 透传引擎 stderr。
 */

import path from 'node:path';

import {
  Engine,
  FIXTURE_TITLE,
  cleanupHome,
  ensureForeground,
  findFixtureWindow,
  formatStats,
  killTree,
  prepareHome,
  sleep,
  startFixture,
  stats,
  waitFixtureWindow,
} from './_harness.mjs';

const SEE_COUNT = 10;
const FIND_COUNT = 20;
const DIFF_COUNT = 5;
const ANCHOR_COUNT = 20;

const HOME = prepareHome('bench-home');
const FIXTURE_STATE = path.join(HOME, 'fixture.state.json');

let engine = null;
let fixture = null;
let exitCode = 0;

const samples = { see: [], find: [], diff: [], anchor: [] };
let failures = 0;

function fail(message) {
  failures += 1;
  console.error(`  \u2717 ${message}`);
}

async function timed(fn) {
  const started = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - started };
}

/**
 * 共享桌面上别的程序可能最小化我们的窗口（会让截图失败）。fixture 运行时是
 * --topmost，一般不会被盖住；每次采样前确认窗口还在、没被最小化即可。
 */
async function ensureUsable() {
  const win = await findFixtureWindow(engine);
  if (!win) throw new Error('fixture 窗口已消失');
  if (win.minimized) {
    await ensureForeground(engine, 3000);
    await sleep(250);
  }
}

/** 采样：失败时恢复窗口并重试（最多 3 次）；只把成功那次的墙钟时间计入统计。 */
async function measure(fn, accept, label) {
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await ensureUsable();
    const { value, ms } = await timed(fn);
    last = value;
    if (accept(value)) return ms;
    await sleep(200);
  }
  fail(`${label}: ${JSON.stringify(last?.error || last).slice(0, 240)}`);
  return null;
}

async function main() {
  engine = new Engine({ home: HOME, session: 'bench' }).start();

  const hello = await engine.rpc('hello', {}, 120000);
  if (hello.ok !== true) throw new Error(`hello 失败：${JSON.stringify(hello.error || hello)}`);
  if (hello.ocr?.available !== true) throw new Error('OCR 不可用，bench 结果无意义');
  console.log(`cu-lens bench · python ${hello.python} · ocr ${hello.ocr.engine_lang} · home ${HOME}`);

  fixture = startFixture(FIXTURE_STATE);
  const win = await waitFixtureWindow(engine, 20000);
  if (!win) throw new Error('fixture 窗口没有出现');
  const focused = await ensureForeground(engine);
  if (!focused?.foreground) throw new Error('fixture 不在前台，截图会被遮挡');
  // fixture 刚 map 的头 ~0.5s 内 DWM/DPI 还在缩放（首帧内容比稳定后小 ~4%），
  // 图片模板对 1px 级差异敏感，先等画面稳定再取模板。
  await sleep(900);

  const seeArgs = {
    target: 'window',
    window: { title_contains: FIXTURE_TITLE },
    marks: true,
    max_width: 1280,
  };

  // 预热一次：建立 last_shot、拿到 query/region，不计入统计。
  // 若画面被别的置顶窗口遮挡，重新聚焦补一张（共享桌面上偶发）。
  let warm = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) {
      await ensureForeground(engine);
      await sleep(300);
    }
    warm = await engine.rpc('see', seeArgs, 120000);
    if (warm.ok === true && (warm.texts || []).length >= 8) break;
    console.log(
      `  … 预热截图疑似被遮挡（texts=${(warm.texts || []).length}），重试 ${attempt}/3`,
    );
  }
  if (warm.ok !== true) throw new Error(`预热 see 失败：${JSON.stringify(warm.error || warm)}`);
  if ((warm.texts || []).length < 8) {
    throw new Error('fixture 画面不完整（可能被其它窗口遮挡），请关掉遮挡窗口后重试');
  }
  const texts = Array.isArray(warm.texts) ? warm.texts : [];
  const titleLine = texts.find((t) => String(t.text).toUpperCase().includes('TESTBED'));
  const query = titleLine ? 'TESTBED' : texts[0]?.text || 'TESTBED';
  const capture = warm.capture;
  // 图片模板：优先 OCR 的 TESTBED 标题行（静态），退回首个控件。
  const anchorTarget = titleLine || (warm.controls || [])[0];
  if (!anchorTarget) throw new Error('预热截图里没有可用的标题/控件框，无法做 image 探针');
  const anchorBox = { x: anchorTarget.x, y: anchorTarget.y, w: anchorTarget.w, h: anchorTarget.h };
  const region = {
    x: capture.x + Math.round(capture.w * 0.05),
    y: capture.y + Math.round(capture.h * 0.05),
    w: Math.min(400, Math.max(64, Math.round(capture.w * 0.25))),
    h: Math.min(200, Math.max(40, Math.round(capture.h * 0.12))),
  };
  console.log(`  see: target=window marks=true max_width=1280`);
  console.log(`  find: query=${JSON.stringify(query)} use_last_shot=false`);
  console.log(`  diff: region=${JSON.stringify(region)}`);
  console.log(`  image: shot=${warm.shot} box=${JSON.stringify(anchorBox)} region=box×3`);

  for (let i = 0; i < SEE_COUNT; i += 1) {
    const ms = await measure(
      () => engine.rpc('see', seeArgs, 120000),
      // 同时要求画面内容完整，避免把“被遮挡的残图”算进性能样本
      (value) => value.ok === true && (value.texts || []).length >= 8 && (value.controls || []).length >= 3,
      `see #${i + 1}`,
    );
    if (ms !== null) samples.see.push(ms);
  }

  for (let i = 0; i < FIND_COUNT; i += 1) {
    // 显式限定窗口：find 默认截前台，跑基准时如果有别的窗口抢了焦点会测到无关画面。
    const ms = await measure(
      () =>
        engine.rpc(
          'probe',
          {
            kind: 'find',
            query,
            use_last_shot: false,
            target: 'window',
            window: { title_contains: FIXTURE_TITLE },
          },
          60000,
        ),
      (value) => value.ok === true && value.count >= 1,
      `find #${i + 1}`,
    );
    if (ms !== null) samples.find.push(ms);
  }

  for (let i = 0; i < DIFF_COUNT; i += 1) {
    const ms = await measure(
      () => engine.rpc('probe', { kind: 'pixel_region', region }, 30000),
      (value) => value.ok === true,
      `pixel_region #${i + 1}`,
    );
    if (ms !== null) samples.diff.push(ms);
  }

  for (let i = 0; i < ANCHOR_COUNT; i += 1) {
    // region 缺省 = box 外扩 3×（引擎再夹到当前帧）；只统计「重新截图 + 模板匹配」的墙钟。
    const ms = await measure(
      () => engine.rpc('probe', { kind: 'image', shot: warm.shot, box: anchorBox }, 60000),
      (value) => value.ok === true && value.best !== null && value.count >= 1,
      `image #${i + 1}`,
    );
    if (ms !== null) samples.anchor.push(ms);
  }
}

console.log('cu-lens bench');
try {
  await main();
} catch (err) {
  failures += 1;
  console.error(`  \u2717 ${err?.stack || err}`);
  if (engine?.stderr) console.error(`引擎 stderr 尾部：\n${engine.stderr.slice(-2000)}`);
} finally {
  const seeStats = stats(samples.see);
  const findStats = stats(samples.find);
  const diffStats = stats(samples.diff);
  const anchorStats = stats(samples.anchor);

  console.log('');
  console.log(`  ${formatStats('see', seeStats)}`);
  console.log(`  ${formatStats('find', findStats)}`);
  console.log(`  ${formatStats('diff', diffStats)}`);
  console.log(`  ${formatStats('anch', anchorStats)}`);

  try {
    await engine?.shutdown(4000);
  } catch {
    // ignore
  }
  if (fixture?.pid) killTree(fixture.pid);
  if (engine?.alive) killTree(engine.pid);
  if (!cleanupHome(HOME)) console.log(`\n临时 home 已保留：${HOME}`);

  if (failures > 0) exitCode = 1;
  console.log(
    `\nBENCH see=${seeStats.p50}p50 ${seeStats.p95}p95 n=${seeStats.count} min=${seeStats.min} max=${seeStats.max}` +
      ` | find=${findStats.p50}p50 ${findStats.p95}p95 n=${findStats.count} min=${findStats.min} max=${findStats.max}` +
      ` | diff=${diffStats.p50}p50 ${diffStats.p95}p95 n=${diffStats.count} min=${diffStats.min} max=${diffStats.max}` +
      ` | anchor=${anchorStats.p50}p50 ${anchorStats.p95}p95 n=${anchorStats.count} min=${anchorStats.min} max=${anchorStats.max}` +
      `${failures > 0 ? ` fail=${failures}` : ''}`,
  );
  process.exitCode = exitCode;
}
