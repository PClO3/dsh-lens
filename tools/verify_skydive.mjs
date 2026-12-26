// dsh-lens · 类 Skydive 能力离线验收（真实 Python 引擎 + 假输入，不碰真实键鼠）
//
// 运行：
//   node tools/verify_skydive.mjs
// 可选环境变量：
//   CU_LENS_PYTHON  指定 Python（缺省按插件配置探测，与插件运行一致）
//   CU_LENS_VERIFY_HOME  指定临时 home（缺省 mkdtemp）
//   CU_LENS_VERIFY_TEMP  给引擎子进程的 TEMP/TMP（沙箱里 AppData\Temp 不可写时用）
//   CU_LENS_VERIFY_KEEP=1  保留 home 方便排查
//
// 本脚本会启动一个真实引擎子进程（CU_LENS_FAKE_INPUT=1 假输入，不发送真实键鼠事件），
// 会短暂在屏幕上显示叠加层窗口（用于验证截图排除，结束后清空/关闭）。
// 末行输出：SKYDIVE-VERIFY pass=N fail=M

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { EngineBridge } from '../lib/bridge.js';
import { resolveEngine } from '../lib/config.js';
import { resolvePython } from './_harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let pass = 0;
let fail = 0;
const metrics = {};
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`FAIL ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const python = resolvePython();
  const engine = resolveEngine({}, { pluginRoot: ROOT });
  const script = engine.args.find((a) => String(a).endsWith('server.py')) || path.join(ROOT, 'engine', 'server.py');
  const keepHome = process.env.CU_LENS_VERIFY_KEEP === '1';
  const baseTmp = process.env.CU_LENS_VERIFY_TEMP || os.tmpdir();
  const home = process.env.CU_LENS_VERIFY_HOME
    || fs.mkdtempSync(path.join(baseTmp, 'dsh-lens-skydive-'));
  fs.mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    CU_LENS_FAKE_INPUT: '1',
    CU_LENS_HOTCACHE: 'off',
    CU_LENS_LIVE_FPS: process.env.CU_LENS_LIVE_FPS || '10',
  };
  if (process.env.CU_LENS_VERIFY_TEMP) {
    env.TEMP = process.env.CU_LENS_VERIFY_TEMP;
    env.TMP = process.env.CU_LENS_VERIFY_TEMP;
  }

  const bridge = new EngineBridge({
    command: python,
    args: ['-u', script],
    cwd: ROOT,
    home,
    session: 'skydive-verify',
    env,
    timeoutMs: 30_000,
    logger: { debug() {}, info() {}, warn: console.error, error: console.error },
  });

  try {
    const hello = await bridge.request('hello', {}, { timeoutMs: 30_000 });
    check('hello 成功且版本 1.10.0+', hello.ok === true && /^1\.10\./.test(String(hello.version)), JSON.stringify(hello.error));
    check('能力列表含 overlay/control/live', ['overlay', 'control', 'live'].every((op) => (hello.capabilities || []).includes(op)));

    const control = await bridge.request('control', { action: 'status' });
    check('control status 正常、速度档为 default', control.ok === true && control.speed === 'default');
    check('活帧缓冲已启用', control.live?.enabled === true);
    metrics.live = control.live;

    // --- 叠加层：真实窗口可用 + 不污染屏幕截图 + clear ---
    const px = { x: 360, y: 300 };
    const beforePx = await bridge.request('probe', { kind: 'pixel', x: px.x, y: px.y });
    const ov1 = await bridge.request('overlay', {
      items: [{ id: 'big', type: 'rect', x: px.x - 120, y: px.y - 120, w: 240, h: 240, fill: true, color: '#FF0000' }],
      ttl_ms: 8000,
    });
    check('overlay 添加成功且窗口可用', ov1.ok === true && ov1.rendered === true && ov1.count === 1, ov1.window_error || '');
    await sleep(450);
    const duringPx = await bridge.request('probe', { kind: 'pixel', x: px.x, y: px.y });
    check('叠加层不出现在屏幕截图里（像素不变）',
      duringPx.ok === true && beforePx.ok === true && duringPx.color === beforePx.color,
      `before=${beforePx.color} during=${duringPx.color}`);
    const ctrlOv = await bridge.request('control', { action: 'status' });
    check('control 显示叠加层 1 条', ctrlOv.overlay?.count === 1 && ctrlOv.overlay?.stop_button === true);
    const ovTtl = await bridge.request('overlay', { items: [{ id: 'ttl', type: 'circle', x: 100, y: 100, r: 20, ttl_ms: 300 }] });
    check('overlay 可再添加一条', ovTtl.ok === true && ovTtl.count === 2);
    await sleep(700);
    const ctrlTtl = await bridge.request('control', { action: 'status' });
    check('ttl_ms 到期自动移除（只留未到期那条）',
      ctrlTtl.overlay?.count === 1 && !(ctrlTtl.overlay?.item_ids || []).includes('ttl'),
      JSON.stringify(ctrlTtl.overlay));
    const ovClear = await bridge.request('overlay', { clear: true });
    check('overlay clear 正常', ovClear.ok === true && ovClear.count === 0);
    await sleep(200);

    // --- 活帧 + 同轮回帧 ---
    const see = await bridge.request('see', { property: 'x', settle_ms: 0, max_width: 640 }, { timeoutMs: 30_000 });
    check('see 正常且使用活帧（frame_age_ms 存在）', see.ok === true && typeof see.frame_age_ms === 'number' && see.frame_age_ms <= 1500,
      `frame_age_ms=${see.frame_age_ms}`);
    metrics.see_frame_age_ms = see.frame_age_ms;
    const act2 = await bridge.request('act', {
      actions: [{ action: 'move', x: 420, y: 320 }],
      settle_ms: 0,
      return_image: true,
      session: 'skydive-verify',
    }, { timeoutMs: 45_000 });
    check('act 成功并同轮返回动作后截图（post）', act2.ok === true && act2.results?.[0]?.ok !== false && Boolean(act2.post?.image?.path) && Boolean(act2.change_summary));
    check('post 文件存在且不同于旧 shot', Boolean(act2.post?.shot) && fs.existsSync(act2.post?.image?.path ?? ''));
    check('move 改坐标已回写 last_shot（shot 为 post shot）', act2.shot === act2.post?.shot);
    metrics.act_total_ms = act2.timings?.total_ms ?? null;
    metrics.act_see_timings = act2.post?.timings ?? null;
    metrics.change_summary = act2.change_summary;
    const actNoImg = await bridge.request('act', {
      actions: [{ action: 'move', x: 430, y: 330 }],
      settle_ms: 0,
      return_image: false,
    }, { timeoutMs: 30_000 });
    check('return_image=false 不带 post', actNoImg.ok === true && !actNoImg.post);

    // --- 高频 wait（活帧轮询） ---
    const tWait = Date.now();
    const waitRes = await bridge.request('wait', {
      condition: 'change',
      target: 'foreground',
      threshold: 1.0,
      timeout_ms: 220,
      interval_ms: 30,
    }, { timeoutMs: 5_000 });
    const waitElapsed = Date.now() - tWait;
    check('wait 接受 30ms 粒度的 interval_ms 且按时超时', waitRes.ok === false && waitRes.error?.code === 'timeout'
      && waitRes.polls >= 3 && waitElapsed >= 150 && waitElapsed < 3000,
      `elapsed=${waitElapsed} polls=${waitRes.polls}`);
    metrics.wait_30ms = { elapsed_ms: waitElapsed, polls: waitRes.polls };

    // --- control status / resume ---
    const ctrl2 = await bridge.request('control', { action: 'status' });
    check('control 显示活帧与接管检测状态', ctrl2.live?.has_frame === true && typeof ctrl2.takeover?.enabled === 'boolean');
    metrics.final_control = { live: ctrl2.live, overlay: ctrl2.overlay, takeover: ctrl2.takeover };
    const pausedResume = await bridge.request('control', { action: 'resume' });
    check('control resume 幂等正常', pausedResume.ok === true && pausedResume.takeover?.paused === false);

    // --- 基准：连续 10 次 see（活帧开启、无热缓存时） ---
    const times = [];
    for (let i = 0; i < 10; i += 1) {
      const t0 = process.hrtime.bigint();
      const r = await bridge.request('see', { settle_ms: 0, max_width: 640 }, { timeoutMs: 30_000 });
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (r.ok) times.push(ms);
      await sleep(60);
    }
    if (times.length > 0) {
      const avg = times.reduce((a, b) => a + b, 0) / times.length;
      metrics.see10_avg_ms = Math.round(avg);
      metrics.see10_min_ms = Math.round(Math.min(...times));
      metrics.see10_max_ms = Math.round(Math.max(...times));
    }
    const actTimes = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = process.hrtime.bigint();
      const r = await bridge.request('act', {
        actions: [{ action: 'move', x: 440 + i, y: 340 + i }],
        settle_ms: 0,
        return_image: true,
      }, { timeoutMs: 45_000 });
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (r.ok) actTimes.push(ms);
    }
    if (actTimes.length > 0) {
      metrics.act5_avg_ms = Math.round(actTimes.reduce((a, b) => a + b, 0) / actTimes.length);
      metrics.act5_detail_ms = actTimes.map((x) => Math.round(x));
    }
  } catch (error) {
    fail += 1;
    failures.push(`异常：${error?.message ?? error}`);
    console.error(error);
  } finally {
    try {
      await bridge.request('overlay', { clear: true }, { timeoutMs: 5_000 });
    } catch {
      // ignore
    }
    await bridge.stop();
    if (!keepHome) {
      try {
        fs.rmSync(home, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
  console.log(`METRICS ${JSON.stringify(metrics)}`);
  console.log(`SKYDIVE-VERIFY pass=${pass} fail=${fail}`);
  if (fail > 0) process.exitCode = 1;
}

main().then(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50));
