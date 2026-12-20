/**
 * tools/verify_hear.mjs · 语音能力的非 GUI、不出声、不花钱验证
 *
 * 拉起真实的 `engine/server.py`，走 JSON 行 RPC：
 *   hello（capabilities 里有 hear）→ hear devices → hear 静音路径 → 坏设备 → 坏参数
 *
 * 安全边界：**不开窗口、不播声音、不采真实音频、不上传、不裁前台**。
 * 静音路径用 `threshold_db:0` 强制判「没声音」，只等 1.5 秒就返回，不会把系统声录进来。
 * 真正花钱的识别验收在 `tools/asr_smoke.py`（默认不跑）。
 *
 * 用法：  node tools/verify_hear.mjs
 * 末行：  VERIFY-HEAR pass=<N> fail=<M>      失败退出码 1
 */

import { Engine, cleanupHome, prepareHome } from './_harness.mjs';

let pass = 0;
let fail = 0;
const failures = [];

function brief(value, max = 300) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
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

const HOME = prepareHome('verify-hear-home');
const engine = new Engine({ home: HOME, session: 'verify-hear' });
engine.start();

async function main() {
  console.log('语音能力验证（真实引擎，无音频、无上传）\n');

  const hello = await engine.rpc('hello', {}, 20000);
  check('hello 正常', hello?.ok === true, hello);
  check('capabilities 含 hear', Array.isArray(hello?.capabilities) && hello.capabilities.includes('hear'), hello?.capabilities);

  const devices = await engine.rpc('hear', { devices: true }, 20000);
  check('设备列表可用', devices?.ok === true && Array.isArray(devices.devices), devices);
  check('至少一个渲染端点', Array.isArray(devices?.devices) && devices.devices.length >= 1, devices?.devices);
  check('设备有名字与默认标记',
    Array.isArray(devices?.devices)
      && devices.devices.every((item) => typeof item.name === 'string' && item.name.length > 0
        && typeof item.default === 'boolean'),
    devices?.devices);

  const silent = await engine.rpc('hear', {
    seconds: 2, wait_timeout_ms: 1500, threshold_db: 0,
  }, 30000);
  check('静音时返回 heard:false（不是错误）', silent?.ok === true && silent.heard === false, silent);
  check('静音原因正确', silent?.reason === 'silence', silent?.reason);
  check('静音不产生费用', !silent?.usage || Number(silent.usage.total_cost_yuan) === 0, silent?.usage);
  check('静音回执带等待毫秒', typeof silent?.waited_ms === 'number' && silent.waited_ms >= 1000, silent?.waited_ms);

  const badDevice = await engine.rpc('hear', { device: 'no-such-device' }, 20000);
  check('坏设备报 audio_no_device', badDevice?.ok === false && badDevice?.error?.code === 'audio_no_device', badDevice);

  const badArg = await engine.rpc('hear', { seconds: 999 }, 20000);
  check('seconds 越界报 bad_args', badArg?.ok === false && badArg?.error?.code === 'bad_args', badArg);

  const noKey = await engine.rpc('hear', { seconds: 1, wait_timeout_ms: 0, threshold_db: 0 }, 20000);
  check('无声音时不因缺 Key 报错', noKey?.ok === true && noKey.heard === false, noKey);

  return true;
}

function finish() {
  const kept = !cleanupHome(HOME);
  if (kept) console.log(`\n临时 home 已保留：${HOME}`);
  console.log(`\nVERIFY-HEAR pass=${pass} fail=${fail}`);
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
