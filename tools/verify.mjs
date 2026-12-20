/**
 * tools/verify.mjs · 集成验证（不经过 DSH 宿主）
 *
 * 直接拉起真实的 `engine/server.py`（真实 Python / 真实截图 / 真实 Windows OCR），
 * 再启动 fixtures/fixture_app.py 自测窗口，按 PROTOCOL §A 跑一套断言：
 *
 *   hello / see(target=window) / see.anchors / probe.find / probe.pixel / probe.pixel_region /
 *   probe.image / probe.status / wait(text|time) / memory CRUD / vis / act(假输入，含 image/anchor
 *   目标) / 审计落盘 / shutdown
 *
 * 安全约束：
 *   - 引擎固定以 CU_LENS_FAKE_INPUT=1 启动：act 只走记录型假后端，**绝不注入真实键鼠**；
 *   - 只对自建的 `CU-LENS TESTBED` 窗口截图（运行期间 --topmost），结束时关掉它并清理临时 home；
 *   - 临时 home 在 `test-engine/.tmp/verify-home`，护栏策略只在该临时目录里放宽窗口黑名单
 *     （热键黑名单保留默认值，供 win+r 拒绝用例）。
 *
 * 用法：  node tools/verify.mjs
 * 末行：  VERIFY pass=<N> fail=<M>      失败退出码 1
 * 调试：  CU_LENS_VERIFY_KEEP=1 保留临时 home；CU_LENS_VERIFY_STDERR=1 透传引擎 stderr。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  Engine,
  FIXTURE_TITLE,
  REPO_ROOT,
  cleanupHome,
  ensureForeground,
  killTree,
  localDateStamp,
  prepareHome,
  samePath,
  sleep,
  startFixture,
  waitFixtureWindow,
  writeVerifyGuardPolicy,
} from './_harness.mjs';

// ---------------------------------------------------------------------------
// 断言
// ---------------------------------------------------------------------------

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

function eq(label, actual, expected) {
  return check(label, Object.is(actual, expected), `期望 ${brief(expected)}，实际 ${brief(actual)}`);
}

function isNum(label, value, min = 0) {
  return check(label, typeof value === 'number' && Number.isFinite(value) && value >= min, value);
}

function section(title) {
  console.log(`\n[${title}]`);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

const HOME = prepareHome('verify-home');
const FIXTURE_STATE = path.join(HOME, 'fixture.state.json');
const SESSION = 'verify';
let engine = null;
let fixture = null;
let exitInfo = null;

async function main() {
  writeVerifyGuardPolicy(HOME);

  console.log('cu-lens verify');
  console.log(`  仓库      ${REPO_ROOT}`);
  console.log(`  临时 home ${HOME}`);

  engine = new Engine({ home: HOME, session: SESSION }).start();

  // ------------------------------------------------------------------ hello
  section('hello');
  const hello = await engine.rpc('hello', {}, 120000);
  check('hello 返回 ok', hello.ok === true, hello.error);
  check('version 是字符串', typeof hello.version === 'string' && hello.version.length > 0, hello.version);
  check('home 与启动参数一致', samePath(hello.home, HOME), hello.home);
  check('python 版本可读', /^\d+\.\d+/.test(String(hello.python || '')), hello.python);
  check(
    'screen 完整',
    isNum('screen.width > 0', hello.screen?.width, 1) &&
      isNum('screen.height > 0', hello.screen?.height, 1) &&
      Array.isArray(hello.screen?.monitors) &&
      hello.screen.monitors.length > 0,
    hello.screen,
  );
  check(
    'OCR 可用',
    hello.ocr?.available === true && typeof hello.ocr?.engine_lang === 'string' && Array.isArray(hello.ocr?.langs),
    hello.ocr,
  );
  check('input 字段齐全', typeof hello.input?.available === 'boolean' && typeof hello.input?.note === 'string', hello.input);
  check('input 是假后端（不注入真实键鼠）', String(hello.input?.note || '').includes('CU_LENS_FAKE_INPUT'), hello.input);
  const caps = Array.isArray(hello.capabilities) ? hello.capabilities : [];
  check(
    'capabilities 齐全',
    ['see', 'act', 'wait', 'probe', 'vis', 'memory', 'hear'].every((cap) => caps.includes(cap)),
    caps,
  );
  check('stdout 没有协议外噪声', engine.protocolNoise.length === 0, engine.protocolNoise);

  // -------------------------------------------------------- fixture 生命周期
  section('fixture 窗口');
  const before = await engine.rpc('probe', { kind: 'windows', title_contains: FIXTURE_TITLE });
  check('启动前没有同名 fixture 窗口', (before.windows || []).length === 0, before);

  fixture = startFixture(FIXTURE_STATE);
  const win = await waitFixtureWindow(engine, 20000);
  check('fixture 窗口出现', Boolean(win), '20s 内未出现 CU-LENS TESTBED');
  if (!win) throw new Error('fixture 窗口没有出现，后续断言无意义');
  eq('窗口标题', win.title, FIXTURE_TITLE);
  check('窗口可见且未最小化', win.visible === true && win.minimized === false, win);
  check('窗口有 hwnd/pid/进程名', Number.isInteger(win.hwnd) && Number.isInteger(win.pid) && Boolean(win.process), win);

  const focused = await ensureForeground(engine);
  check('fixture 已在前台（截图不被遮挡）', Boolean(focused?.foreground), focused);

  // fixture 刚 map 的头 ~0.5s 内 DWM/DPI 还在做窗口缩放：此时拍到的内容比稳定后
  // 小约 4%，拿它当锚点/图片模板会让后续帧的 ZNCC 掉到 0.85 左右（实测）。
  // 锚点与图片目标都是逐像素比对，先等画面稳定再拍首帧。
  await sleep(900);

  // -------------------------------------------------------------------- see
  section('see · target=window');
  const seeArgs = {
    target: 'window',
    window: { title_contains: FIXTURE_TITLE },
    marks: true,
    max_width: 1280,
  };
  // 共享桌面上可能有其它置顶窗口盖住 fixture：按 OCR/控件数量判断截图是否完整，
  // 不完整就重新聚焦并补一张（最多 3 次），避免把“被遮挡”误报成引擎缺陷。
  let see = null;
  let seeWallMs = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) {
      await ensureForeground(engine);
      await sleep(300);
    }
    const started = Date.now();
    see = await engine.rpc('see', seeArgs, 120000);
    seeWallMs = Date.now() - started;
    if (see.ok !== true) break;
    if ((see.texts || []).length >= 8 && (see.controls || []).length >= 3) break;
    console.log(
      `  … 截图疑似被遮挡（texts=${(see.texts || []).length}, controls=${(see.controls || []).length}），重试 ${attempt}/3`,
    );
  }
  check('see 返回 ok', see.ok === true, see.error);
  check('see 用时合理（< 15s）', seeWallMs < 15000, seeWallMs);
  isNum('shot 编号 >= 1', see.shot, 1);
  check('image.path 存在', typeof see.image?.path === 'string' && existsSync(see.image.path), see.image?.path);
  let imageBytes = 0;
  try {
    imageBytes = statSync(see.image.path).size;
  } catch {
    imageBytes = 0;
  }
  check('image.bytes 与磁盘一致', imageBytes > 1000 && see.image.bytes === imageBytes, `${see.image?.bytes}/${imageBytes}`);
  check('图像宽高 > 0', isNum('image.width', see.image?.width, 1) && isNum('image.height', see.image?.height, 1), see.image);
  check(
    'capture 宽高 > 0',
    isNum('capture.w', see.capture?.w, 1) && isNum('capture.h', see.capture?.h, 1),
    see.capture,
  );
  check(
    'capture 落在 screen 内',
    see.capture.x >= see.screen.x &&
      see.capture.y >= see.screen.y &&
      see.capture.x + see.capture.w <= see.screen.x + see.screen.width + 1 &&
      see.capture.y + see.capture.h <= see.screen.y + see.screen.height + 1,
    { capture: see.capture, screen: see.screen },
  );
  check('scale 自洽', isNum('scale', see.scale, 0.01) && Math.abs(see.scale * see.capture.w - see.image.width) <= 1.5, {
    scale: see.scale,
    capture: see.capture,
    image: see.image,
  });
  eq('downsampled 与尺寸一致', see.downsampled, see.image.width < see.capture.w);
  eq('window.title 一致', see.window?.title, FIXTURE_TITLE);
  check('window.foreground / hwnd', see.window?.foreground === true && Number.isInteger(see.window?.hwnd), see.window);
  check(
    'notes 没有“窗口不在前台”降级说明',
    Array.isArray(see.notes) && !see.notes.some((n) => String(n).includes('不在前台')),
    see.notes,
  );
  check('OCR 元数据 ok', see.ocr?.ok === true && see.ocr?.lines >= 5, see.ocr);
  check(
    'timings 齐全',
    ['capture_ms', 'ocr_ms', 'cv_ms', 'annotate_ms', 'total_ms'].every(
      (key) => typeof see.timings?.[key] === 'number' && see.timings[key] >= 0,
    ),
    see.timings,
  );

  // texts
  const texts = Array.isArray(see.texts) ? see.texts : [];
  check('texts 非空（>=5 行）', texts.length >= 5, `count=${texts.length}`);
  check(
    'texts 编号 1..N 连续',
    texts.every((t, idx) => t.i === idx + 1 && typeof t.text === 'string'),
    texts.map((t) => t.i),
  );
  check(
    'texts 坐标齐全',
    texts.every((t) => ['x', 'y', 'w', 'h'].every((k) => typeof t[k] === 'number') && t.w > 0 && t.h > 0),
    texts,
  );
  const titleLine = texts.find((t) => String(t.text).toUpperCase().includes('TESTBED'));
  check('OCR 实际读到了窗口标题', Boolean(titleLine), texts.map((t) => t.text));

  // controls / marks
  const controls = Array.isArray(see.controls) ? see.controls : [];
  const marks = Array.isArray(see.marks) ? see.marks : [];
  check(
    '截图内容完整（fixture 未被其它窗口遮挡）',
    texts.length >= 8 && controls.length >= 3,
    { texts: texts.length, controls: controls.length, notes: see.notes },
  );
  check('controls 非空（>=3）', controls.length >= 3, `count=${controls.length}`);
  check(
    'controls 字段齐全',
    controls.every(
      (c) =>
        Number.isInteger(c.id) &&
        ['x', 'y', 'w', 'h', 'cx', 'cy', 'ix', 'iy'].every((k) => typeof c[k] === 'number') &&
        typeof c.border === 'number' &&
        typeof c.fill === 'number',
    ),
    controls,
  );
  check(
    'controls id 从 1 连续',
    controls.every((c, idx) => c.id === idx + 1),
    controls.map((c) => c.id),
  );
  check(
    'controls 中心点在自身矩形内（±1px 取整）',
    controls.every(
      (c) => c.cx >= c.x - 1 && c.cx <= c.x + c.w + 1 && c.cy >= c.y - 1 && c.cy <= c.y + c.h + 1,
    ),
    controls,
  );
  check('marks 与 controls 数量一致', marks.length === controls.length, `${marks.length}/${controls.length}`);
  check(
    'marks id 与 controls 对齐',
    marks.every((m, idx) => m.id === controls[idx]?.id),
    marks.map((m) => m.id),
  );
  check(
    'marks 的 (cx,cy) 落在 capture 内',
    marks.every(
      (m) =>
        m.cx >= see.capture.x &&
        m.cx <= see.capture.x + see.capture.w &&
        m.cy >= see.capture.y &&
        m.cy <= see.capture.y + see.capture.h,
    ),
    { capture: see.capture, marks },
  );
  check(
    'marks 的 ix/iy 落在图像内',
    marks.every((m) => m.ix >= 0 && m.ix < see.image.width && m.iy >= 0 && m.iy < see.image.height),
    { image: see.image, marks },
  );
  const ixyErrors = controls.map((c) => ({
    id: c.id,
    ex: Math.abs(c.ix - (c.cx - see.capture.x) * see.scale),
    ey: Math.abs(c.iy - (c.cy - see.capture.y) * see.scale),
  }));
  check(
    'ix/iy 与 (cx,cy) 换算误差 <= 2px',
    ixyErrors.every((e) => e.ex <= 2 && e.ey <= 2),
    ixyErrors,
  );

  // -------------------------------------------------------- anchors / image
  section('anchors / image');
  // 锚点模板取首帧里稳定的「外观」：优先 OCR 的 TESTBED 标题行（静态、无光标闪烁），
  // 没有就退回 controls[0]。坐标都是屏幕物理像素（见 PROTOCOL §A.2）。
  const anchorTarget = titleLine || controls[0];
  const anchorBox = anchorTarget
    ? { x: anchorTarget.x, y: anchorTarget.y, w: anchorTarget.w, h: anchorTarget.h }
    : null;
  check('锚点/图片用例有可用的目标框', Boolean(anchorBox && anchorBox.w > 0 && anchorBox.h > 0), anchorTarget);

  const anchored = await engine.rpc(
    'see',
    {
      target: 'window',
      window: { title_contains: FIXTURE_TITLE },
      marks: true,
      anchors: [{ id: 'a1', shot: see.shot, x: anchorBox.x, y: anchorBox.y, w: anchorBox.w, h: anchorBox.h }],
    },
    120000,
  );
  check('带 anchors 的 see 返回 ok', anchored.ok === true, anchored.error);
  const a1 = Array.isArray(anchored.anchors) ? anchored.anchors[0] : null;
  check('anchors 长度 1（只注册 a1）', Array.isArray(anchored.anchors) && anchored.anchors.length === 1, anchored.anchors);
  check('锚点 a1 命中且 id 一致', a1?.id === 'a1' && a1?.found === true, a1);
  check('锚点 score >= 0.9', typeof a1?.score === 'number' && a1.score >= 0.9, a1);
  check(
    '锚点位移 <= 2px（moved.dx/dy）',
    Math.abs(a1?.moved?.dx ?? 999) <= 2 && Math.abs(a1?.moved?.dy ?? 999) <= 2,
    a1?.moved,
  );
  const statusAfterAnchor = await engine.rpc('probe', { kind: 'status' }, 30000);
  check(
    'probe.status 的 anchors.ids 含 a1',
    Array.isArray(statusAfterAnchor.anchors?.ids) && statusAfterAnchor.anchors.ids.includes('a1'),
    statusAfterAnchor.anchors,
  );

  const plain = await engine.rpc(
    'see',
    { target: 'window', window: { title_contains: FIXTURE_TITLE }, marks: true },
    120000,
  );
  check(
    '不带 anchors 的 see 仍有 anchors: []',
    plain.ok === true && Array.isArray(plain.anchors) && plain.anchors.length === 0,
    plain.anchors,
  );
  check(
    '不带 anchors 时 controls/marks 数量与首帧一致',
    (plain.controls || []).length === controls.length && (plain.marks || []).length === marks.length,
    {
      before: { controls: controls.length, marks: marks.length },
      after: { controls: plain.controls?.length, marks: plain.marks?.length },
    },
  );
  check(
    '不带 anchors 时 controls 字段不减',
    (plain.controls || []).every((c) =>
      ['id', 'x', 'y', 'w', 'h', 'cx', 'cy', 'ix', 'iy', 'border', 'fill'].every((k) => typeof c[k] === 'number'),
    ),
    plain.controls,
  );

  // probe kind=image：模板来自首帧 box，在当前帧里按外观重新定位（不落盘、不回图）。
  const imageProbe = await engine.rpc('probe', { kind: 'image', shot: see.shot, box: anchorBox }, 60000);
  check('probe kind=image 返回 ok', imageProbe.ok === true, imageProbe);
  check('图片探针命中 best', imageProbe.best !== null && imageProbe.count >= 1, imageProbe);
  check('图片探针 score >= 0.9', typeof imageProbe.best?.score === 'number' && imageProbe.best.score >= 0.9, imageProbe.best);
  check(
    '图片探针 best 左上与 box 误差 <= 4px',
    Math.abs((imageProbe.best?.x ?? -999) - anchorBox.x) <= 4 && Math.abs((imageProbe.best?.y ?? -999) - anchorBox.y) <= 4,
    { best: imageProbe.best, box: anchorBox },
  );
  const searched = imageProbe.searched || {};
  check(
    '图片探针 searched 落在当前 capture 内',
    searched.w > 0 &&
      searched.h > 0 &&
      searched.x >= plain.capture.x - 1 &&
      searched.y >= plain.capture.y - 1 &&
      searched.x + searched.w <= plain.capture.x + plain.capture.w + 1 &&
      searched.y + searched.h <= plain.capture.y + plain.capture.h + 1,
    { searched, capture: plain.capture },
  );
  check('图片探针 threshold 在 (0,1]', imageProbe.threshold > 0 && imageProbe.threshold <= 1, imageProbe.threshold);

  // 负对照：纯色背景模板没有任何可区分特征，不能命中（PROTOCOL §A.5：无命中 → best:null）。
  const bgBox = pickBackgroundBox(plain, 60, 30);
  const bgProbe = await engine.rpc('probe', { kind: 'image', shot: plain.shot, box: bgBox }, 60000);
  check(
    '负对照（纯背景 60×30）不命中',
    bgProbe.ok === true && (bgProbe.best === null || bgProbe.count === 0),
    { box: bgBox, probe: bgProbe },
  );

  // act 的两种视觉目标：image（重新定位后点匹配框中心）/ anchor（注册时的位置）。
  const imageClick = await engine.rpc(
    'act',
    { actions: [{ action: 'click', image: { shot: plain.shot, box: anchorBox } }], foreground_required: false },
    60000,
  );
  const ic = (imageClick.results || [])[0];
  check('act image 顶层 ok', imageClick.ok === true, imageClick);
  check('act image 假输入执行成功', ic?.ok === true, ic);
  check('act image 目标解析为 image', ic?.target?.kind === 'image', ic?.target);
  check(
    'act image 点击点是匹配框中心（±4px）',
    Math.abs((ic?.target?.x ?? -999) - (anchorBox.x + anchorBox.w / 2)) <= 4 &&
      Math.abs((ic?.target?.y ?? -999) - (anchorBox.y + anchorBox.h / 2)) <= 4,
    { target: ic?.target, box: anchorBox },
  );

  const anchorClick = await engine.rpc(
    'act',
    { actions: [{ action: 'click', anchor: 'a1' }], foreground_required: false },
    60000,
  );
  const ac = (anchorClick.results || [])[0];
  check('act anchor 顶层 ok', anchorClick.ok === true, anchorClick);
  check(
    'act anchor 目标解析为 anchor（id=a1）',
    ac?.ok === true && ac?.target?.kind === 'anchor' && ac?.target?.id === 'a1',
    ac?.target,
  );

  // 参数错误：顶层 bad_args，且绝不产生截图 / 键鼠（fixture 状态在后面统一复核）。
  const shotsBeforeBad = (await engine.rpc('probe', { kind: 'status' }, 30000)).shots;
  const nineAnchors = Array.from({ length: 9 }, (_, i) => ({ id: `x${i}`, ...anchorBox }));
  const badAnchorsCount = await engine.rpc('see', { ...seeArgs, anchors: nineAnchors }, 30000);
  check('anchors 9 条 → bad_args', badAnchorsCount.ok === false && badAnchorsCount.error?.code === 'bad_args', badAnchorsCount);
  const badAnchorsShape = await engine.rpc(
    'see',
    { ...seeArgs, anchors: [{ id: 'a9', x: anchorBox.x, y: anchorBox.y, h: anchorBox.h }] },
    30000,
  );
  check('anchors 缺 w/h → bad_args', badAnchorsShape.ok === false && badAnchorsShape.error?.code === 'bad_args', badAnchorsShape);
  const badImageBox = await engine.rpc(
    'act',
    { actions: [{ action: 'click', image: { shot: plain.shot } }], foreground_required: false },
    30000,
  );
  check('act image 缺 box → bad_args', badImageBox.ok === false && badImageBox.error?.code === 'bad_args', badImageBox);
  const bothTargets = await engine.rpc(
    'act',
    { actions: [{ action: 'click', image: { shot: plain.shot, box: anchorBox }, anchor: 'a1' }], foreground_required: false },
    30000,
  );
  check('act anchor+image 同给 → bad_args', bothTargets.ok === false && bothTargets.error?.code === 'bad_args', bothTargets);
  const shotsAfterBad = (await engine.rpc('probe', { kind: 'status' }, 30000)).shots;
  check('参数错误没有产生新截图', shotsBeforeBad === shotsAfterBad, { before: shotsBeforeBad, after: shotsAfterBad });

  // --------------------------------------------------------------- probe find
  section('probe · find / pixel / status');
  const query = 'TESTBED';
  const find = await engine.rpc(
    'probe',
    {
      kind: 'find',
      query,
      // 限定窗口：last_shot 过期时会重新截图+OCR，不能假设前台还是 fixture
      target: 'window',
      window: { title_contains: FIXTURE_TITLE },
    },
    30000,
  );
  check('probe.find 返回 ok', find.ok === true, find.error);
  check('find 命中 >= 1', find.count >= 1 && Array.isArray(find.matches), find);
  check('find scope 合法', ['last_shot', 'ocr'].includes(find.scope), find.scope);
  const hit = (find.matches || [])[0];
  if (titleLine && hit) {
    check('find.match.text 含查询词', String(hit.text || '').toUpperCase().includes(query), hit.text);
    check(
      'find 命中框与 texts 同一行一致',
      hit.x >= titleLine.x - 4 &&
        hit.y >= titleLine.y - 4 &&
        hit.x + hit.w <= titleLine.x + titleLine.w + 4 &&
        hit.y + hit.h <= titleLine.y + titleLine.h + 4,
      { hit, line: titleLine },
    );
    check(
      'find 命中中心落在 texts 行框内',
      hit.x + hit.w / 2 >= titleLine.x &&
        hit.x + hit.w / 2 <= titleLine.x + titleLine.w &&
        hit.y + hit.h / 2 >= titleLine.y &&
        hit.y + hit.h / 2 <= titleLine.y + titleLine.h,
      { hit, line: titleLine },
    );
  } else {
    check('find 命中框可校验', false, { titleLine: Boolean(titleLine), hit });
  }

  // ------------------------------------------------------------- probe pixel
  // 选一个离所有控件/文本框都远的背景点，避免把红色徽章或字形像素当颜色基准。
  // see 的图像与 probe.pixel 的实时屏幕必须对应同一帧：中途失去前台就重新 see 再取点（最多 3 次）。
  let pixelSee = see;
  let pixel = pickBackgroundPoint(pixelSee);
  let screenX = Math.round(pixelSee.capture.x + (pixel.x + 0.5) / pixelSee.scale - 0.5);
  let screenY = Math.round(pixelSee.capture.y + (pixel.y + 0.5) / pixelSee.scale - 0.5);
  let fromImage = null;
  let fromScreen = null;
  let rgbDelta = 999;

  async function fixtureIsForeground(hwnd) {
    const res = await engine.rpc('probe', { kind: 'windows', title_contains: FIXTURE_TITLE }, 15000);
    const win = (res.windows || []).find((item) => item.hwnd === hwnd);
    return Boolean(win && win.foreground);
  }

  async function probePixelPair() {
    fromImage = await engine.rpc(
      'probe',
      { kind: 'pixel', image: pixelSee.image.path, x: pixel.x, y: pixel.y },
      30000,
    );
    fromScreen = await engine.rpc('probe', { kind: 'pixel', x: screenX, y: screenY }, 30000);
    rgbDelta =
      Array.isArray(fromImage.rgb) && Array.isArray(fromScreen.rgb)
        ? Math.max(...[0, 1, 2].map((i) => Math.abs(fromImage.rgb[i] - fromScreen.rgb[i])))
        : 999;
  }

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) {
      // 中途被别的窗口抢前台：重新聚焦 + 重新 see，保证图像与屏幕是同一帧
      await ensureForeground(engine);
      const fresh = await engine.rpc('see', seeArgs, 120000);
      if (fresh.ok !== true || (fresh.texts || []).length < 8 || (fresh.controls || []).length < 3) {
        continue;
      }
      pixelSee = fresh;
      pixel = pickBackgroundPoint(pixelSee);
      screenX = Math.round(pixelSee.capture.x + (pixel.x + 0.5) / pixelSee.scale - 0.5);
      screenY = Math.round(pixelSee.capture.y + (pixel.y + 0.5) / pixelSee.scale - 0.5);
    }
    if (pixelSee.window?.foreground !== true) continue;
    if (!(await fixtureIsForeground(pixelSee.window.hwnd))) continue;
    await probePixelPair();
    if (fromImage.ok === true && fromScreen.ok === true && rgbDelta <= 2) break;
    await sleep(200);
  }
  if (fromScreen === null) {
    // 3 次都没拿到稳定前台：仍然取一帧做诊断，让断言把原因说清楚
    await probePixelPair();
  }
  check('probe.pixel（读返回图）返回 ok', fromImage.ok === true, fromImage.error);
  check('probe.pixel（读屏幕）返回 ok', fromScreen.ok === true, fromScreen.error);
  check(
    `probe.pixel 与 see 坐标颜色一致（±2/通道，点 ${pixel.x},${pixel.y}）`,
    rgbDelta <= 2,
    { image: fromImage, screen: fromScreen, delta: rgbDelta, see_foreground: pixelSee.window?.foreground },
  );
  check(
    'probe.pixel 的 color 与 rgb 一致',
    /^#[0-9a-f]{6}$/i.test(String(fromScreen.color || '')) &&
      `#${fromScreen.rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}` ===
        String(fromScreen.color).toLowerCase(),
    fromScreen,
  );

  // -------------------------------------------------------- probe pixel_region
  const region = {
    x: see.capture.x + Math.round(see.capture.w * 0.05),
    y: see.capture.y + Math.round(see.capture.h * 0.05),
    w: Math.min(240, Math.max(40, Math.round(see.capture.w * 0.2))),
    h: Math.min(120, Math.max(24, Math.round(see.capture.h * 0.1))),
  };
  const regionProbe = await engine.rpc('probe', { kind: 'pixel_region', region }, 30000);
  check('probe.pixel_region 返回 ok', regionProbe.ok === true, regionProbe.error);
  check(
    'pixel_region avg/colors/samples 结构齐全',
    /^#[0-9a-f]{6}$/i.test(String(regionProbe.avg || '')) &&
      Array.isArray(regionProbe.colors) &&
      regionProbe.colors.length > 0 &&
      Number.isInteger(regionProbe.samples) &&
      regionProbe.samples > 0,
    regionProbe,
  );

  // ------------------------------------------------------------------- wait
  section('wait');
  await ensureForeground(engine); // wait.text 读的是前台窗口，先确认还是 fixture
  const waitText = await engine.rpc('wait', { condition: 'text', text: query, timeout_ms: 6000, interval_ms: 300 }, 20000);
  check('wait text（出现）命中', waitText.ok === true && waitText.matched === true, waitText);
  check('wait text 轮询次数 >= 1', Number.isInteger(waitText.polls) && waitText.polls >= 1, waitText.polls);
  check('wait text elapsed 合理', isNum('elapsed_ms', waitText.elapsed_ms, 0) && waitText.elapsed_ms < 15000, waitText.elapsed_ms);

  const waitTime = await engine.rpc('wait', { condition: 'time', timeout_ms: 350 }, 20000);
  check('wait time 返回 matched', waitTime.ok === true && waitTime.matched === true, waitTime);
  check('wait time 确实等了 >=300ms', isNum('elapsed_ms', waitTime.elapsed_ms, 300), waitTime.elapsed_ms);
  check('wait time elapsed < 5s', waitTime.elapsed_ms < 5000, waitTime.elapsed_ms);

  // §A.4：超时必须是 ok:false + timeout:true（不是工具异常，也不是 ok:true）
  const waitMiss = await engine.rpc(
    'wait',
    { condition: 'text', text: `verify-不可能出现-${Date.now()}`, timeout_ms: 800, interval_ms: 250 },
    20000,
  );
  check(
    'wait text（不存在）超时返回 ok:false',
    waitMiss.ok === false && waitMiss.timeout === true && waitMiss.error?.code === 'timeout',
    waitMiss,
  );
  check('wait 超时 elapsed >= 800ms 且轮询 >= 1', waitMiss.elapsed_ms >= 790 && waitMiss.polls >= 1, waitMiss);

  // ------------------------------------------------------------------ memory
  section('memory');
  const memoText = `verify 记忆往返 ${Date.now()}`;
  const remembered = await engine.rpc(
    'memory',
    { action: 'remember', text: memoText, scope: 'global', tags: ['verify'] },
    20000,
  );
  const memoId =
    remembered.memory_id ||
    (typeof remembered.id === 'string' && remembered.id.startsWith('m_') ? remembered.id : null);
  check('remember 返回 ok 且带回记忆 id（m_...）', remembered.ok === true && Boolean(memoId), remembered);
  eq('remember scope', remembered.scope, 'global');
  check('remember created 字段', typeof remembered.created === 'string' && remembered.created.length > 0, remembered.created);
  const recalled = await engine.rpc('memory', { action: 'recall', query: 'verify 记忆往返', limit: 5 }, 20000);
  check(
    'recall 命中刚写入的记忆',
    recalled.ok === true && recalled.count >= 1 && (recalled.entries || []).some((e) => e.id === memoId),
    recalled,
  );
  const forgotten = await engine.rpc('memory', { action: 'forget', id: memoId }, 20000);
  check('forget 删除成功', forgotten.ok === true && forgotten.deleted === true, forgotten);
  const recalled2 = await engine.rpc('memory', { action: 'recall', query: 'verify 记忆往返', limit: 20 }, 20000);
  check('forget 后 recall 不再出现', recalled2.ok === true && !(recalled2.entries || []).some((e) => e.id === memoId), recalled2);

  // --------------------------------------------------------------------- vis
  section('vis');
  const vis0 = await engine.rpc('vis', { action: 'status' }, 20000);
  check('vis status 返回 enabled/source', vis0.ok === true && typeof vis0.enabled === 'boolean' && ['env', 'session', 'global', 'default'].includes(vis0.source), vis0);
  if (vis0.source === 'env') {
    check('环境变量锁定 vis（跳过开关断言）', true, vis0.source);
  } else {
    const visOff = await engine.rpc('vis', { action: 'off' }, 20000);
    check('vis off 后 enabled=false', visOff.ok === true && visOff.enabled === false, visOff);
    const visOff2 = await engine.rpc('vis', { action: 'status' }, 20000);
    check('vis status 反映关闭', visOff2.enabled === false, visOff2);
    const visOn = await engine.rpc('vis', { action: 'on' }, 20000);
    check('vis on 后 enabled=true', visOn.ok === true && visOn.enabled === true, visOn);
  }

  // --------------------------------------------------------------------- act
  section('act（CU_LENS_FAKE_INPUT=1，只验证调度与回执）');
  const markId = marks[0]?.id;
  const click = await engine.rpc(
    'act',
    { actions: [{ action: 'click', mark: markId }], foreground_required: false },
    60000,
  );
  check('act click 顶层 ok', click.ok === true, click);
  const cr = (click.results || [])[0];
  check(
    'act click 回执结构（index/action/ok/elapsed_ms）',
    Boolean(cr) && cr.index === 0 && cr.action === 'click' && typeof cr.ok === 'boolean' && typeof cr.elapsed_ms === 'number',
    cr,
  );
  check('act click 假输入执行成功', cr?.ok === true, cr);
  check('act click 目标解析为 mark', cr?.target?.kind === 'mark' && cr.target.id === markId, cr?.target);
  check('act click 有光标回执', Number.isInteger(cr?.cursor?.x) && Number.isInteger(cr?.cursor?.y), cr?.cursor);
  check('act click changed 三态合法', [true, false, null].includes(cr?.changed), cr?.changed);

  // fixture 状态没变 = 没有任何真实点击落到窗口上
  let fixtureState = null;
  try {
    fixtureState = JSON.parse(readFileSync(FIXTURE_STATE, 'utf8'));
  } catch {
    fixtureState = null;
  }
  check(
    'fixture 状态未被真实点击（submitted/clicks 仍为 0）',
    fixtureState && fixtureState.submitted === 0 && fixtureState.clicks === 0,
    fixtureState,
  );

  const guard = await engine.rpc(
    'act',
    { actions: [{ action: 'key', key: 'win+r' }], foreground_required: false },
    30000,
  );
  const gr = (guard.results || [])[0];
  check(
    'act win+r 被护栏拒绝（顶层 ok=true，拒绝在 results[0]）',
    guard.ok === true && gr?.ok === false && gr?.refused === true,
    guard,
  );
  eq('act win+r 错误码', gr?.error?.code, 'guard_blocked');

  const badArgs = await engine.rpc('act', { actions: [{ action: 'click' }] }, 20000);
  check('act 参数错误返回 bad_args', badArgs.ok === false && badArgs.error?.code === 'bad_args', badArgs);

  // ------------------------------------------------------------ status / 审计
  section('probe · status / audit');
  const status = await engine.rpc('probe', { kind: 'status' }, 30000);
  check('probe.status 返回 ok', status.ok === true, status.error);
  check('status.home 一致', samePath(status.home, HOME), status.home);
  check('status.shots >= 1', Number.isInteger(status.shots) && status.shots >= 1, status.shots);
  check('status.ocr.available=true', status.ocr?.available === true, status.ocr);
  check('status.last_shot 指向最近一次 see', Number.isInteger(status.last_shot?.shot) && status.last_shot.shot >= 1, status.last_shot);
  check('status.memory / vis 结构存在', Boolean(status.memory) && Boolean(status.vis), status);

  const auditPath = path.join(HOME, 'audit', `${localDateStamp()}.jsonl`);
  check('审计文件存在', existsSync(auditPath), auditPath);
  let auditEvents = [];
  if (existsSync(auditPath)) {
    const lines = readFileSync(auditPath, 'utf8').split('\n').filter((line) => line.trim());
    let badLines = 0;
    auditEvents = [];
    for (const line of lines) {
      try {
        auditEvents.push(JSON.parse(line));
      } catch {
        badLines += 1;
      }
    }
    check('审计文件非空且每行合法 JSON', lines.length > 0 && badLines === 0, { lines: lines.length, badLines });
  }
  check('审计含 engine_start', auditEvents.some((e) => e.event === 'engine_start'), auditEvents.map((e) => e.event || e.op));
  check('审计含 see 事件', auditEvents.some((e) => e.op === 'see'), auditEvents.map((e) => e.event || e.op));

  // ---------------------------------------------------------------- shutdown
  section('shutdown');
  const bye = await engine.rpc('shutdown', {}, 15000);
  check('shutdown 返回 ok', bye.ok === true, bye);
  exitInfo = await engine.shutdown();
  check('引擎正常退出（code=0）', exitInfo?.code === 0, exitInfo);
  check('引擎 stderr 无未捕获异常', !engine.stderr.includes('Traceback (most recent call last)'), engine.stderr.slice(-1500));
}

/**
 * 在页面里挑一个 w×h 的纯背景框（**屏幕坐标**，供 probe kind=image 当负对照），
 * 与所有 controls/texts 的框保持 12px 以上距离。
 *
 * 扫描方向与 pickBackgroundPoint 一致（从右上角的空白带开始），只是这里要求
 * 整个矩形都干净——纯色模板没有方差，引擎无法做归一化互相关，理应返回 best:null。
 */
function pickBackgroundBox(see, w = 60, h = 30) {
  const { capture, controls, texts } = see;
  const boxes = [];
  for (const item of controls) boxes.push({ x: item.x, y: item.y, w: item.w, h: item.h });
  for (const item of texts) boxes.push({ x: item.x, y: item.y, w: item.w, h: item.h });
  const margin = 12;
  const edge = 24;
  for (let py = capture.y + edge; py + h <= capture.y + capture.h - edge; py += 12) {
    for (let px = capture.x + capture.w - edge - w; px >= capture.x + edge; px -= 12) {
      const blocked = boxes.some(
        (b) =>
          px < b.x + b.w + margin && px + w > b.x - margin && py < b.y + b.h + margin && py + h > b.y - margin,
      );
      if (!blocked) return { x: px, y: py, w, h };
    }
  }
  return {
    x: capture.x + Math.round(capture.w * 0.75),
    y: capture.y + Math.round(capture.h * 0.08),
    w,
    h,
  };
}

/**
 * 在返回图里挑一个“背景点”：离所有 controls / texts 的框至少 16px，
 * 避免标注红框、编号徽章或字形抗锯齿影响像素比对。
 */
function pickBackgroundPoint(see) {
  const { capture, image, controls, texts, scale } = see;
  const boxes = [];
  for (const item of controls) {
    boxes.push({
      x: (item.x - capture.x) * scale,
      y: (item.y - capture.y) * scale,
      w: item.w * scale,
      h: item.h * scale,
    });
  }
  for (const item of texts) {
    boxes.push({
      x: (item.x - capture.x) * scale,
      y: (item.y - capture.y) * scale,
      w: item.w * scale,
      h: item.h * scale,
    });
  }
  const margin = 24;
  const edge = 80; // 远离窗口圆角/状态栏边界（Lanczos 缩放在边缘会混色）
  // 从右上角（标题栏下方的空白带）开始找，避开常见的底部终端/任务栏遮挡
  for (let y = edge; y < image.height - edge; y += 12) {
    for (let x = image.width - edge; x > edge; x -= 12) {
      const blocked = boxes.some(
        (b) =>
          x >= b.x - margin && x <= b.x + b.w + margin && y >= b.y - margin && y <= b.y + b.h + margin,
      );
      if (!blocked) return { x: Math.round(x), y: Math.round(y) };
    }
  }
  return { x: Math.round(image.width * 0.85), y: Math.round(image.height * 0.35) };
}

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

function finish() {
  if (fixture && fixture.pid) killTree(fixture.pid);
  if (engine && engine.alive) killTree(engine.pid);
  const kept = !cleanupHome(HOME);
  if (kept) console.log(`\n临时 home 已保留：${HOME}`);
  console.log(`\nVERIFY pass=${pass} fail=${fail}`);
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
