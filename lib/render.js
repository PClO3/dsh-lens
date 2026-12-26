// dsh-lens · 工具结果渲染
//
// DSH 的 render(_args, value) 返回 content blocks：
//   文本块 {type:'text', text}
//   图片块 {type:'image', attachment:{attachmentId, mediaType, bytes, width, height, name?}}
//
// 这里的函数是纯函数（不碰 ctx、不发请求），方便单测。所有渲染都必须
// 「自己看得懂」：模型只看到这些文本 + 图，看不到引擎原始 JSON。

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

/** @returns {{type:'text', text:string}} */
export function textBlock(value) {
  return { type: 'text', text: String(value ?? '') };
}

/** @returns {{type:'image', attachment:object}} */
export function imageBlock(attachment) {
  return { type: 'image', attachment };
}

function truncate(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

function oneLine(value, max = 120) {
  return truncate(String(value ?? '').replace(/\s+/g, ' ').trim(), max);
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : '?';
}

function pct(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return null;
  const value = ratio * 100;
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`;
}

function stamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function safeJson(value, max = 900) {
  try {
    return truncate(JSON.stringify(value), max);
  } catch {
    return truncate(String(value), max);
  }
}

function block(lines) {
  return textBlock(lines.filter((line) => line !== null && line !== undefined && line !== '').join('\n'));
}

/* ------------------------------------------------------------------ */
/* 省 token：清单默认条数（图片外最大的上下文增长来源）                  */
/* ------------------------------------------------------------------ */

/**
 * 视图默认列出多少控件 / OCR 行（v1.14.0）：
 * 只控制「打印几行文字给模型看」，不再限制引擎分析/编号/last_shot——
 * 引擎固定分析 24 个编号控件 + 全量 OCR 文本，find 永远搜全量、mark 图上编号全可点。
 * 这里默认给足 24 控件 / 20 行文本（纯文字一行才十几 token，比多截一张图省得多也快得多）。
 */
export const SHOT_VIEW_CONTROLS = 24;
export const SHOT_VIEW_TEXTS = 20;
export const POST_VIEW_CONTROLS = 24;
export const POST_VIEW_TEXTS = 20;
/** 显式请求时最多列出多少（引擎侧文本池为 250 行，足够覆盖）。 */
export const VIEW_MAX_CONTROLS = 60;
export const VIEW_MAX_TEXTS = 120;

function shownCount(value, fallback, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(1, n));
}

/**
 * 引擎 notes 里这几类在结果头部已经写明（总数/截断了多少），不再逐条重复；
 * 「图像已缩放…」每次都有（缩放比在头部「缩放 0.44×」里），也省掉。
 */
function visibleNotes(notes) {
  const list = Array.isArray(notes) ? notes : [];
  return list.filter((note) => !/图像已缩放|文本清单已截断|控件数超过上限/.test(String(note ?? '')));
}

/** 把 image_attach 的失败原因翻成一句人话（render 用）。 */
function attachReasonText(attach) {
  const a = attach && typeof attach === 'object' ? attach : null;
  if (!a) return '原因未知（结果里没有 image_attach）';
  switch (a.reason) {
    case 'no_service': return '本机没有可用的附件服务';
    case 'no_method': return '附件服务没有提供 saveImage 方法';
    case 'no_id': return '附件服务没有返回 attachmentId';
    case 'read_failed': return '截图文件读取失败';
    case 'no_path': return '引擎没有返回截图文件路径';
    case 'error': return `附到模型上下文失败：${a.error ?? '未知错误'}`;
    default: return a.error ? String(a.error) : '原因未知';
  }
}

/** 截图文件在磁盘上的状态一句话。 */
function imageDiskText(disk) {
  if (disk && disk.ok === true) {
    return typeof disk.bytes === 'number' ? `已写入磁盘，${disk.bytes} 字节` : '已写入磁盘';
  }
  if (disk && disk.ok === false) return `磁盘上不可用：${disk.error ?? '未知错误'}`;
  return '磁盘写入状态未知';
}

/**
 * 没有附图时的回退说明：把「已写入磁盘」和「未附图/上图失败」分开说，避免看着自相矛盾。
 * 只在 image 为空时返回文字；有图时返回 null。
 */
function imageFallbackLine(v, image, supported, label = '截图') {
  if (image) return null;
  if (!v?.image_path) return `本次没有拿到${label}文件，只能依据上面的清单。`;
  const disk = imageDiskText(v.image_disk);
  if (supported === false) return `${label}文件：${v.image_path}（${disk}）`;
  return `${label}文件：${v.image_path}（${disk}；但未附图：${attachReasonText(v.image_attach)}。可用内置 read_image 工具读取该路径）`;
}

/** 错误码 → 下一句怎么办。 */
export function suggestionForCode(code) {
  switch (code) {
    case 'guard_blocked':
      return '该窗口或按键在护栏名单里（危险窗口/热键），换个做法，或先请用户处理。';
    case 'foreground_required':
      return '目标窗口不在前台：先发一个 focus_window 动作，确认前台后再重试。';
    case 'input_blocked':
      return '系统拦截了键鼠注入（权限/安全软件）。如实告诉用户，不要换坐标硬试。';
    case 'not_found':
      return '没找到目标：先缩短 find 关键词重试（find 已自动搜全量 OCR），或加 match_index / near:[x,y] 消歧；仍不行再重新截图确认画面或换 mark。';
    case 'timeout':
      return '等待超时只说明条件还没满足：先截图看当前状态（文字/窗口可能已变成别的样子），别直接加大 timeout 重等；等加载稳定用 condition="stable" 或等具体文字。';
    case 'ocr_unavailable':
      return 'OCR 不可用：检查系统语言包；仍可用 x/y 坐标 + 截图里的位置操作。';
    case 'ambiguous':
      return '命中多个候选：带 match_index（1..N）或 match_text 指定一个，或给 find 加 near:[x,y] 就近消歧，不必猜坐标。';
    case 'bad_args':
      return '参数不符合要求：按 tool 参数说明改写后重试。';
    case 'unsupported':
      return '当前引擎版本不支持这个操作，升级引擎或换一种做法。';
    case 'asr_no_key':
      return '没有 ASR 密钥：让用户设置环境变量 CU_LENS_ASR_KEY / DEEPSEEK_API_KEY，或在插件配置写 asrApiKey。';
    case 'budget_exceeded':
      return '语音识别预算用完了：告诉用户花了多少，要不要调高 audioBudgetYuan；不要反复重试。';
    case 'asr_network':
      return '连不上语音服务：确认网络/代理后重试；不要连续重试超过一次。';
    case 'asr_partial':
      return '有一段没识别成功：已识别部分可以用；需要完整文本就确认网络后重听一次，并告诉用户中间缺了一段。';
    case 'audio_too_long':
      return '单段音频超过上游 120 秒上限：正常情况下引擎会自动切片；看到这条说明切片没生效，请把版本和日志报给用户。';
    case 'audio_no_device':
      return '没有可用的播放设备：先 lens_hear devices=true 看列表，再指定 device。';
    case 'audio_format':
      return '系统混音格式不受支持（非常见位宽）：把这条报给用户，改用别的设备试试。';
    case 'user_paused':
      return '用户按了急停或点了屏上停止按钮、lens 输入被冻结：不要重试、不要换方式继续操作屏幕；先用一句话告诉用户，等用户恢复（Ctrl+Alt+X / 屏上恢复按钮 / lens_status action=resume）或给新指令。';
    case 'interrupted':
      return '操作被急停中断：不要重试，等待用户解除或新指令。';
    case 'cancelled':
      return '调用已被取消（用户中止了这次工具调用）：不要重试，等用户的新指令。';
    default:
      return null;
  }
}

function failureBlocks(prefix, value) {
  const error = value?.error ?? {};
  const lines = [`❌ ${prefix}：${error.message ?? '未知错误'}${error.code ? `（${error.code}）` : ''}`];
  const hint = suggestionForCode(error.code);
  if (hint) lines.push(`下一步：${hint}`);
  if (error.detail && Object.keys(error.detail).length > 0) lines.push(`细节：${safeJson(error.detail)}`);
  if (error.code === 'engine_error' || error.code === 'timeout') {
    lines.push('提示：检查 config.pythonPath / CU_LENS_PYTHON 是否指向可用的 Python，以及引擎日志（默认在 <home>/engine.log）。');
  }
  return [block(lines)];
}

/** 统一的「结果不 ok」渲染：截图/动作/查询/等待共用。 */
export function renderEngineFailure(prefix, value) {
  return failureBlocks(prefix, value);
}

/* ------------------------------------------------------------------ */
/* 视觉编号 / 窗口                                                     */
/* ------------------------------------------------------------------ */

const KIND_LABEL = {
  control: '控制',
  button: '按钮',
  input: '输入框',
  text: '文字',
};

export function controlLines(controls, limit = 24) {
  const list = Array.isArray(controls) ? controls : [];
  return list.slice(0, limit).map((item) => {
    const kind = KIND_LABEL[item?.kind] ?? '控制';
    const label = item?.text ? oneLine(item.text, 40) : '（无文字图标）';
    return `  #${item?.id ?? '?'} [${kind}] ${label} @(${num(item?.cx)},${num(item?.cy)})`;
  });
}

/** 文本行打印「文字中心坐标」@(cx,cy)（不是左上角，点过去更稳），序号按列出顺序连续编号。 */
export function textLines(texts, limit = 20) {
  const list = Array.isArray(texts) ? texts : [];
  return list.slice(0, limit).map((item, index) => {
    const text = oneLine(item?.text, 80);
    let x = item?.cx ?? item?.x;
    let y = item?.cy ?? item?.y;
    if (item?.cx === undefined && typeof item?.x === 'number' && typeof item?.w === 'number') x = item.x + item.w / 2;
    if (item?.cy === undefined && typeof item?.y === 'number' && typeof item?.h === 'number') y = item.y + item.h / 2;
    return `  ${index + 1}. ${text} @(${num(x)},${num(y)})`;
  });
}

/** 把多个文本块之间补上换行，避免宿主拼接 content blocks 时两段首尾粘连。 */
function withBlockSeparators(blocks) {
  const list = (Array.isArray(blocks) ? blocks : []).filter(Boolean);
  return list.map((b, i) => (
    b && b.type === 'text' && i < list.length - 1 && !String(b.text).endsWith('\n')
      ? { ...b, text: `${b.text}\n` }
      : b
  ));
}

/** 控件标签集合（用于把已经在控件清单里出现过的同名 OCR 行从文本段去重）。 */
function controlLabelSet(controls) {
  const set = new Set();
  for (const c of controls || []) {
    const t = String(c?.text ?? '').replace(/\s+/g, '').trim();
    if (t.length >= 2) set.add(t);
  }
  return set;
}

/** post 文本挑选：去重控件同名行后，优先保留「刚操作位置附近」的非噪声文字，再按阅读顺序输出。 */
function pickPostTexts(texts, limit, anchor, actionName) {
  const list = (Array.isArray(texts) ? texts : []).filter((t) => String(t?.text ?? '').trim().length > 0);
  const radius = actionName === 'type' || actionName === 'key' ? 560 : 420;
  const nearIdx = new Set();
  if (anchor && typeof anchor.x === 'number' && typeof anchor.y === 'number') {
    list.forEach((t, idx) => {
      const x = typeof t?.cx === 'number' ? t.cx : (t?.x ?? 0) + (t?.w ?? 0) / 2;
      const y = typeof t?.cy === 'number' ? t.cy : (t?.y ?? 0) + (t?.h ?? 0) / 2;
      if (Math.hypot(x - anchor.x, y - anchor.y) <= radius) nearIdx.add(idx);
    });
  }
  const isNoise = (t) => String(t?.text ?? '').replace(/\s+/g, '').length <= 1;
  const ordered = list.map((t, idx) => ({ t, idx }));
  if (nearIdx.size > 0) {
    ordered.sort((a, b) => {
      const na = nearIdx.has(a.idx) ? 0 : 1;
      const nb = nearIdx.has(b.idx) ? 0 : 1;
      if (na !== nb) return na - nb;
      const ca = isNoise(a.t) ? 1 : 0;
      const cb = isNoise(b.t) ? 1 : 0;
      if (ca !== cb) return ca - cb;
      return a.idx - b.idx;
    });
  } else {
    ordered.sort((a, b) => (isNoise(a.t) - isNoise(b.t)) || (a.idx - b.idx));
  }
  const chosen = ordered.slice(0, Math.max(0, limit)).sort((a, b) => a.idx - b.idx).map((x) => x.t);
  return chosen;
}

function describeWindow(win) {
  if (!win || typeof win !== 'object') return '窗口：未提供（可能截的是整屏/任务栏）';
  const title = win.title ? `「${oneLine(win.title, 80)}」` : '（窗口无标题）';
  const process = win.process ? `${win.process}` : win.class ? `${win.class}` : '未知进程';
  const pid = win.pid ? ` (pid ${win.pid})` : '';
  const flags = [];
  if (win.foreground === true) flags.push('前台');
  else if (win.foreground === false) flags.push('非前台');
  if (win.minimized) flags.push('最小化');
  if (win.visible === false) flags.push('不可见');
  return `窗口：${title} · ${process}${pid}${flags.length ? ` · ${flags.join('/')}` : ''}`;
}

/* ------------------------------------------------------------------ */
/* lens_screenshot                                                     */
/* ------------------------------------------------------------------ */

export function renderScreenshot(args, value) {
  const v = value ?? {};
  if (v.ok === false) return renderEngineFailure('截图失败', v);
  const image = v.image ?? null;
  const width = image?.width ?? v.capture?.w;
  const height = image?.height ?? v.capture?.h;
  const screenW = v.screen?.width;
  const screenH = v.screen?.height;
  const scale = typeof v.scale === 'number' ? v.scale : null;
  // 只有引擎明确说 downsampled===true 才提示降采样；缺省/1:1 时不能反过来误导。
  const scaleText = scale ? `${scale.toFixed(2)}×${v.downsampled === true ? '（已降采样）' : ''}` : '未知';
  const textLimit = shownCount(args?.max_texts ?? args?.maxTexts, SHOT_VIEW_TEXTS, VIEW_MAX_TEXTS);
  const controlLimit = shownCount(args?.max_controls ?? args?.maxControls, SHOT_VIEW_CONTROLS, VIEW_MAX_CONTROLS);
  const blocks = [];

  blocks.push(
    block([
      `📷 截图 #${v.shot ?? '?'} · 图 ${num(width)}×${num(height)} · 缩放 ${scaleText}`
        + `${typeof v.frame_age_ms === 'number' ? ` · 活帧 ${num(v.frame_age_ms)}ms 前` : ''}`,
      describeWindow(v.window),
      v.capture ? `截图范围（屏幕坐标）：x=${num(v.capture.x)}, y=${num(v.capture.y)}, w=${num(v.capture.w)}, h=${num(v.capture.h)} · 图内 ix,iy 用 ix/iy 参数直接点，无需换算` : null,
      v.ocr?.ok === false
        ? `OCR：不可用${v.ocr.engine_lang ? `（${v.ocr.engine_lang}）` : ''} → 这次没有文本清单，可按编号/坐标操作。`
        : v.ocr?.ok
          ? `OCR：共 ${num(v.ocr.lines)} 行 · ${num(v.ocr.ms)}ms`
          : null,
    ]),
  );

  const controls = Array.isArray(v.controls) ? v.controls : [];
  const listedControls = controls.slice(0, controlLimit);
  if (controls.length > 0) {
    const more = controls.length > controlLimit ? `  … 另有 ${controls.length - controlLimit} 个编号未列文字，图上徽章 # 仍可直接用 mark:N 点` : null;
    blocks.push(
      block([
        `控件（${controls.length} 个可点编号，与图上徽章同号）：`,
        ...controlLines(controls, controlLimit),
        more,
      ]),
    );
  } else {
    blocks.push(block(['控件：无候选编号（纯图标/自绘界面可能检不出；文字条目可直接 find:"文字" 或点 ix/iy）。']));
  }

  const texts = Array.isArray(v.texts) ? v.texts : [];
  const labels = controlLabelSet(listedControls);
  const nonDupTexts = texts.filter((t) => {
    const k = String(t?.text ?? '').replace(/\s+/g, '').trim();
    return !(k.length >= 2 && labels.has(k));
  });
  const shownTexts = nonDupTexts.slice(0, textLimit);
  if (shownTexts.length > 0) {
    const more = nonDupTexts.length > textLimit
      ? `  … 其余文字未全列：直接 find:"文字" 可点未列出文字（find 搜全量），或传 max_texts 取更多`
      : null;
    blocks.push(
      block([
        `文本（OCR ${texts.length} 行，列出 ${shownTexts.length} 行${nonDupTexts.length < texts.length ? '，已省略与控件同名的重复行' : ''}）：`,
        ...textLines(shownTexts, shownTexts.length),
        more,
      ]),
    );
  }

  const anchors = Array.isArray(v.anchors) ? v.anchors : [];
  if (anchors.length > 0) {
    blocks.push(
      block([
        `锚点（${anchors.length} 个）：`,
        ...anchors.slice(0, 8).map((item) => {
          const label = item?.id ?? '?';
          const score = typeof item?.score === 'number' && Number.isFinite(item.score) ? ` score ${item.score.toFixed(2)}` : '';
          if (item?.found !== true) return `  ${label} 未命中${score}`;
          const where = item.x !== undefined && item.y !== undefined ? ` @(${num(item.x)},${num(item.y)})` : '';
          const moved = item.moved && (typeof item.moved.dx === 'number' || typeof item.moved.dy === 'number')
            ? ` 位移(${num(item.moved.dx)},${num(item.moved.dy)})`
            : '';
          return `  ${label} 命中${where}${score}${moved}`;
        }),
      ]),
    );
  }

  const notes = visibleNotes(v.notes);
  if (notes.length > 0) {
    blocks.push(block(['注意：', ...notes.slice(0, 4).map((note) => `  · ${oneLine(note, 120)}`)]));
  }

  blocks.push(
    block([
      '下一步优先：文字用 find:"文字"（可带 match_index/near 消歧，不必先重截），图标用 mark:N，图内坐标用 ix/iy（别拿屏幕宽直接除图宽）。',
      imageFallbackLine(v, image, v.image_supported, '截图'),
      v.image_supported === false
        ? '当前模型未声明图片输入能力，本次未附截图；可用 lens_probe（kind=ocr / controls）取文字与控件信息。'
        : null,
    ]),
  );

  if (image && v.image_supported !== false) blocks.push(imageBlock(image));
  return withBlockSeparators(blocks);
}

/* ------------------------------------------------------------------ */
/* lens_act                                                            */
/* ------------------------------------------------------------------ */

const ACTION_LABEL = {
  click: '单击',
  double_click: '双击',
  right_click: '右键',
  move: '移动',
  drag: '拖拽',
  type: '输入',
  key: '按键',
  scroll: '滚动',
  focus_window: '切前台',
};

function actionLabel(action) {
  return ACTION_LABEL[action] ?? action ?? '动作';
}

function describeTarget(target) {
  if (!target || typeof target !== 'object') return '';
  if (target.kind === 'keyboard') {
    const bits = [];
    if (typeof target.chars === 'number') bits.push(`${num(target.chars)} 字`);
    if (target.pace) bits.push(target.pace);
    if (typeof target.cps === 'number' && target.cps > 0) bits.push(`${num(target.cps)} 字/秒`);
    return `输入${bits.length ? `（${bits.join(' · ')}）` : ''}`;
  }
  if (target.kind === 'anchor') return `锚点 ${target.id ?? '?'}`;
  if (target.kind === 'image') {
    const bits = [];
    if (target.shot !== undefined && target.shot !== null) bits.push(`shot ${target.shot}`);
    if (typeof target.score === 'number' && Number.isFinite(target.score)) bits.push(`score ${target.score.toFixed(2)}`);
    return `图片${bits.length ? `(${bits.join(', ')})` : ''}`;
  }
  if (target.kind === 'mark' || target.id !== undefined) {
    const text = target.text ? `「${oneLine(target.text, 30)}」` : '';
    const where = target.x !== undefined ? `@(${num(target.x)},${num(target.y)})` : '';
    return `mark#${target.id ?? '?'}${text}${where}`;
  }
  if (target.kind === 'find' || target.query !== undefined) {
    return `find「${oneLine(target.query ?? target.text ?? '', 30)}」`;
  }
  if (target.ix !== undefined) return `图内(${num(target.ix)},${num(target.iy)})`;
  if (target.x !== undefined) return `@(${num(target.x)},${num(target.y)})`;
  return oneLine(safeJson(target, 120), 120);
}

function describeChange(result) {
  if (!Object.hasOwn(result, 'changed')) return null;
  const changed = result.changed;
  if (changed === true) {
    const ratio = pct(result.change?.ratio);
    return ratio ? `画面有变化（${ratio}）` : '画面有变化';
  }
  if (changed === false) return '画面无变化（窗口级与像素级都确认没变）';
  return '画面是否变化无法判定（注入失败或截图失败）';
}

function describeExpect(expect) {
  if (!expect || typeof expect !== 'object') return null;
  const condition = expect.condition ?? expect.kind ?? '条件';
  const ok = expect.ok === true ? '✔ 命中' : expect.ok === false ? '✖ 未命中' : '结果未知';
  return `期望「${condition}」${ok}`;
}

function describeBatchExpect(expect) {
  if (!expect || typeof expect !== 'object') return null;
  const condition = expect.condition ?? expect.kind ?? '条件';
  const state = expect.ok === true ? '✔ 命中' : expect.ok === false ? '✖ 未命中' : '结果未知';
  const message = expect.error?.message ?? expect.message;
  return `批次后置条件：${state}「${oneLine(condition, 40)}」${message ? `：${oneLine(message, 120)}` : ''}`;
}

function candidateLine(candidates) {
  const list = Array.isArray(candidates) ? candidates.slice(0, 3) : [];
  if (list.length === 0) return null;
  const parts = list.map((item, index) => {
    const label = item?.text ? `「${oneLine(item.text, 20)}」` : `#${item?.id ?? '?'}`;
    const where = item?.x !== undefined ? `@(${num(item.x)},${num(item.y)})` : '';
    return `${String.fromCharCode(65 + index)} ${label}${where}`;
  });
  return `候选：${parts.join(' / ')}（用其中一个的文字或坐标重试）`;
}

/**
 * 失败批次的收尾提示（设计 v2.1）：稳定规律值得沉淀成 pitfall，偶发失败不必记。
 * 只在批次里真的出现失败时加一次，成功批次不加。
 */
const ACT_PITFALL_HINT = '提示：如果这次失败是稳定规律（不是偶发），用 lens_remember kind=pitfall 记下来（scope 选 app-<exe> 或 desktop）。';

export function renderAct(args, value) {
  const v = value ?? {};
  const results = Array.isArray(v.results) ? v.results : [];
  if (v.ok === false && results.length === 0) {
    const blocks = failureBlocks('动作未执行', v);
    const batch = describeBatchExpect(v.batch_expect);
    if (batch) blocks.push(block([batch]));
    // bad_args 是参数写错（改参数就行），不提示记坑；其它顶层失败算「这批失败了」。
    if (v.error?.code !== 'bad_args') blocks.push(block([ACT_PITFALL_HINT]));
    return blocks;
  }

  const okCount = results.filter((item) => item?.ok && !item?.skipped).length;
  const failCount = results.filter((item) => item && !item.ok && !item.skipped).length;
  const skippedCount = results.filter((item) => item?.skipped).length;
  const refusedCount = results.filter((item) => item?.refused).length;
  const lines = [];
  const elapsed = v.timings?.total_ms;

  lines.push(
    `🎬 动作 ${results.length} 条：成功 ${okCount} / 失败 ${failCount} / 跳过 ${skippedCount}`
      + `${refusedCount ? ` · 被拒 ${refusedCount}` : ''}`
      + `${typeof elapsed === 'number' ? ` · 共 ${elapsed}ms` : ''}`,
  );

  const codes = new Set();
  results.forEach((result, index) => {
    if (!result || typeof result !== 'object') return;
    const action = actionLabel(result.action);
    const target = describeTarget(result.target);
    const head = `#${(result.index ?? index) + 1} ${action}${target ? ` ${target}` : ''}`;
    if (result.skipped) {
      lines.push(`⏭ ${head}（前面出错后跳过）`);
      return;
    }
    const icon = result.refused ? '🛑' : result.ok ? '✔' : '✖';
    const parts = `${icon} ${head}`;
    const extra = [];
    if (result.cursor && (result.moved || result.cursor.x !== undefined)) {
      extra.push(`光标(${num(result.cursor.x)},${num(result.cursor.y)})`);
    }
    const change = describeChange(result);
    if (change) extra.push(change);
    if (result.foreground?.title) extra.push(`前台「${oneLine(result.foreground.title, 40)}」`);
    if (typeof result.elapsed_ms === 'number') extra.push(`${num(result.elapsed_ms)}ms`);
    lines.push(`${parts}${extra.length ? ` · ${extra.join(' · ')}` : ''}`);

    if (result.refused) {
      const error = result.error ?? {};
      codes.add(error.code ?? 'guard_blocked');
      lines.push(`   拒绝原因：${oneLine(error.message, 160)}${error.code ? `（${error.code}）` : ''}`);
      lines.push('   护栏拦截：没有发送任何键鼠事件，也没改焦点。');
    } else if (result.ok === false) {
      const error = result.error ?? {};
      if (error.code) codes.add(error.code);
      lines.push(`   错误：${oneLine(error.message, 160)}${error.code ? `（${error.code}）` : ''}`);
    }
    if (Array.isArray(result.notes)) {
      for (const note of result.notes) lines.push(`   注意：${oneLine(note, 180)}`);
    }
    if (result.ambiguous) {
      codes.add('ambiguous');
      lines.push('   命中多个目标，未执行；收窄文字或改用坐标。');
    }
    const candidates = candidateLine(result.candidates);
    if (candidates) lines.push(`   ${candidates}`);
    const expect = describeExpect(result.expect);
    if (expect) lines.push(`   ${expect}`);
  });

  const batchExpect = describeBatchExpect(v.batch_expect);
  if (batchExpect) lines.push(batchExpect);

  const changeSummary = v.change_summary;
  if (changeSummary && typeof changeSummary === 'object') {
    const csBits = [];
    if (changeSummary.changed === true) {
      csBits.push(`画面有变化${pct(changeSummary.ratio) ? `（${pct(changeSummary.ratio)}）` : ''}`);
    } else if (changeSummary.changed === false) {
      csBits.push('画面无变化');
    }
    if (changeSummary.focus_changed === true) {
      const beforeTitle = oneLine(changeSummary.before_window?.title ?? '?', 30);
      const afterTitle = oneLine(changeSummary.after_window?.title ?? '?', 30);
      csBits.push(`焦点窗口切换「${beforeTitle}」→「${afterTitle}」`);
    }
    if (csBits.length > 0) lines.push(`前后变化：${csBits.join(' · ')}`);
  }

  if (v.stopped) lines.push('⏹ 已按 stop_on_error 停止，后续动作未执行。');
  if (v.took_over) lines.push('👤 检测到用户输入：用户已接管，后续动作已中止并暂停（等待恢复）。');
  if (v.post_note) lines.push(`动作后画面：${oneLine(v.post_note, 200)}`);
  if (v.error && !results.some((item) => item?.refused || item?.error?.code === 'user_paused')) {
    lines.push(`顶层错误：${oneLine(v.error.message, 160)}${v.error.code ? `（${v.error.code}）` : ''}`);
    if (v.error.code) codes.add(v.error.code);
  }

  const suggestions = [];
  for (const code of codes) {
    const suggestion = suggestionForCode(code);
    if (suggestion && !suggestions.includes(suggestion)) suggestions.push(suggestion);
  }
  if (suggestions.length > 0) lines.push(`下一步：${suggestions.join(' ')}`);
  if (results.length === 0 && v.ok !== false) lines.push('没有动作被发送。');
  // 整批只加一次：有逐条失败，或顶层失败但不是 bad_args。
  if (failCount > 0 || (v.ok === false && v.error?.code !== 'bad_args')) lines.push(ACT_PITFALL_HINT);

  const blocks = [block(lines)];

  // 动作后同轮画面（省掉单独再调一次 lens_screenshot）
  const post = v.post && typeof v.post === 'object' ? v.post : null;
  if (post) {
    const postLines = [];
    const pImg = post.image ?? null;
    const pW = pImg?.width ?? post.capture?.w;
    const pH = pImg?.height ?? post.capture?.h;
    const pScale = typeof post.scale === 'number' ? `${post.scale.toFixed(2)}×` : '未知';
    postLines.push(
      `📸 动作后画面 #${post.shot ?? '?'} · 图 ${num(pW)}×${num(pH)} · 缩放 ${pScale}`
        + `${post.ocr?.ok ? ` · OCR ${num(post.ocr.lines)} 行` : ''}`,
    );
    if (post.window) postLines.push(describeWindow(post.window));
    if (post.capture) {
      postLines.push(
        `截图范围（屏幕坐标）：x=${num(post.capture.x)}, y=${num(post.capture.y)}, w=${num(post.capture.w)}, h=${num(post.capture.h)} · 点本图位置用 ix,iy 参数`,
      );
    }

    // 优先列刚操作位置附近的文字 + 全部编号控件（默认 24 控件 / 20 行，足够下一步直接用 find/mark 点）
    const lastOk = [...results].reverse().find((r) => r && r.ok && !r.skipped);
    let anchor = null;
    if (lastOk) {
      if (lastOk.target && typeof lastOk.target.x === 'number' && typeof lastOk.target.y === 'number') {
        anchor = { x: lastOk.target.x, y: lastOk.target.y };
      } else if (lastOk.cursor && typeof lastOk.cursor.x === 'number' && typeof lastOk.cursor.y === 'number') {
        anchor = { x: lastOk.cursor.x, y: lastOk.cursor.y };
      }
    }
    const actionName = lastOk?.action ?? args?.action ?? null;
    const cLimit = shownCount(args?.post_max_controls ?? args?.max_controls, POST_VIEW_CONTROLS, VIEW_MAX_CONTROLS);
    const tLimit = shownCount(args?.post_max_texts ?? args?.max_texts, POST_VIEW_TEXTS, VIEW_MAX_TEXTS);

    const pControls = Array.isArray(post.controls) ? post.controls : [];
    if (pControls.length > 0) {
      const more = pControls.length > cLimit ? `  … 另有 ${pControls.length - cLimit} 个编号未列文字，图上徽章 # 仍可直接用 mark:N 点` : null;
      postLines.push(`控件（${pControls.length} 个）：`, ...controlLines(pControls, cLimit), more);
    } else {
      postLines.push('控件：无候选编号（文字条目可直接 find:"文字"）。');
    }
    const pTexts = Array.isArray(post.texts) ? post.texts : [];
    const labels = controlLabelSet(pControls.slice(0, cLimit));
    const nonDup = pTexts.filter((t) => {
      const k = String(t?.text ?? '').replace(/\s+/g, '').trim();
      return !(k.length >= 2 && labels.has(k));
    });
    const picked = pickPostTexts(nonDup, tLimit, anchor, actionName);
    if (picked.length > 0) {
      const more = nonDup.length > picked.length ? `  … 未列文字可直接用 find:"文字" 点到（find 搜全量），或传 max_texts 看多行` : null;
      postLines.push(`文本（列 ${picked.length} 行${anchor ? '，优先列操作点附近' : ''}）：`, ...textLines(picked, picked.length), more);
    }
    const pNotes = visibleNotes(post.notes);
    if (pNotes.length > 0) {
      postLines.push('注意：', ...pNotes.slice(0, 3).map((note) => `  · ${oneLine(note, 100)}`));
    }
    if (!pImg && post.image_supported === false) {
      if (post.image_path) postLines.push(`动作后截图文件：${post.image_path}（${imageDiskText(post.image_disk)}）`);
      postLines.push('当前模型未声明图片输入能力，本次未附动作后截图。');
    } else if (!pImg) {
      postLines.push(imageFallbackLine(post, pImg, post.image_supported, '动作后截图'));
    }
    postLines.push('下一步：直接按上面清单 find:"文字" / mark:N 继续，不必为确认再截一张；看不清小字再 screenshot 传 max_width:1280（走缓存，很快）。');
    blocks.push(block(postLines));
    if (pImg && post.image_supported !== false) blocks.push(imageBlock(pImg));
  }
  return withBlockSeparators(blocks);
}

/* ------------------------------------------------------------------ */
/* lens_probe                                                          */
/* ------------------------------------------------------------------ */

function renderProbePayload(kind, v) {
  switch (kind) {
    case 'windows': {
      const windows = Array.isArray(v.windows) ? v.windows : [];
      const lines = [`🔎 可见窗口 ${v.count ?? windows.length} 个：`];
      for (const win of windows.slice(0, 40)) {
        const flags = [win.foreground ? '前台' : null, win.minimized ? '最小化' : null, win.visible === false ? '不可见' : null]
          .filter(Boolean)
          .join('/');
        lines.push(
          `  [hwnd ${win.hwnd ?? '?'}] ${oneLine(win.title || '（无标题）', 70)} · ${win.process ?? win.class ?? '?'}`
            + `${win.pid ? ` (pid ${win.pid})` : ''}${flags ? ` · ${flags}` : ''}`,
        );
      }
      if (windows.length > 40) lines.push(`  … 还有 ${windows.length - 40} 个未列出`);
      return lines;
    }
    case 'processes': {
      const list = Array.isArray(v.processes) ? v.processes : [];
      const lines = [`🔎 进程 ${v.count ?? list.length} 个：`];
      for (const item of list.slice(0, 40)) {
        lines.push(`  ${item.pid ?? '?'} · ${item.name ?? '?'}${item.path ? ` · ${oneLine(item.path, 100)}` : ''}`);
      }
      if (list.length > 40) lines.push(`  … 还有 ${list.length - 40} 个未列出`);
      return lines;
    }
    case 'screen': {
      const monitors = Array.isArray(v.monitors) ? v.monitors : [];
      const lines = [`🔎 屏幕 ${num(v.width)}×${num(v.height)}${v.dpi ? ` · DPI ${num(v.dpi)}` : ''} · 显示器 ${monitors.length || 1} 个：`];
      for (const monitor of monitors) {
        lines.push(`  显示器 ${monitor.index ?? '?'}：${num(monitor.width)}×${num(monitor.height)} @(${num(monitor.x)},${num(monitor.y)})${monitor.primary ? ' · 主屏' : ''}`);
      }
      return lines;
    }
    case 'pixel':
      return [`🔎 像素 (${num(v.x)},${num(v.y)}) = ${v.color ?? '?'}${Array.isArray(v.rgb) ? ` rgb(${v.rgb.join(',')})` : ''}`];
    case 'pixel_region': {
      const colors = Array.isArray(v.colors) ? v.colors : [];
      const lines = [
        `🔎 区域 ${v.region ? `x=${num(v.region.x)}, y=${num(v.region.y)}, w=${num(v.region.w)}, h=${num(v.region.h)}` : ''}`
          + ` · 平均 ${v.avg ?? '?'} · 采样 ${num(v.samples)}`,
      ];
      if (colors.length > 0) lines.push(`  常见颜色：${colors.slice(0, 6).map((c) => `${c.color} ${pct(c.ratio) ?? ''}`).join(' / ')}`);
      return lines;
    }
    case 'ocr': {
      const lines = Array.isArray(v.lines) ? v.lines : [];
      const out = [`🔎 OCR ${lines.length} 行${v.engine_lang ? `（${v.engine_lang}）` : ''}${typeof v.ms === 'number' ? ` · ${num(v.ms)}ms` : ''}：`];
      out.push(...textLines(lines, 40));
      if (lines.length > 40) out.push(`  … 还有 ${lines.length - 40} 行未列出`);
      return out;
    }
    case 'find': {
      const matches = Array.isArray(v.matches) ? v.matches : [];
      const out = [`🔎 查找「${oneLine(v.query ?? '', 50)}」命中 ${v.count ?? matches.length} 个${v.scope ? `（范围 ${v.scope}）` : ''}：`];
      for (const match of matches.slice(0, 20)) {
        out.push(
          `  「${oneLine(match.text, 60)}」@(${num(match.x)},${num(match.y)}) ${num(match.w)}×${num(match.h)}`
            + `${typeof match.score === 'number' ? ` · 相似度 ${match.score.toFixed(2)}` : ''}`,
        );
      }
      if (matches.length === 0) out.push('  没找到；换更短/更常见的关键词，或先截图确认文字在不在。');
      return out;
    }
    case 'controls': {
      const controls = Array.isArray(v.controls) ? v.controls : [];
      return [`🔎 控件候选 ${controls.length} 个：`, ...controlLines(controls, 24)];
    }
    case 'image': {
      const matches = Array.isArray(v.matches) ? v.matches : [];
      const threshold = typeof v.threshold === 'number' && Number.isFinite(v.threshold) ? v.threshold.toFixed(2) : '?';
      const lines = [
        `🔎 图片模板匹配 · 命中 ${v.count ?? matches.length} 个 · 阈值 ${threshold}`
          + `${typeof v.ms === 'number' ? ` · ${num(v.ms)}ms` : ''}`
          + `${v.searched ? ` · 搜索范围 x=${num(v.searched.x)}, y=${num(v.searched.y)}, w=${num(v.searched.w)}, h=${num(v.searched.h)}` : ''}：`,
      ];
      for (const match of matches.slice(0, 5)) {
        lines.push(
          `  @(${num(match.x)},${num(match.y)}) ${num(match.w)}×${num(match.h)}`
            + ` · score ${typeof match.score === 'number' ? match.score.toFixed(2) : '?'}`
            + ` · scale ${typeof match.scale === 'number' ? match.scale.toFixed(2) : '?'}`,
        );
      }
      if (matches.length > 5) lines.push(`  … 还有 ${matches.length - 5} 个未列出`);
      if (!v.best) {
        lines.push(`  未找到（阈值 ${threshold}）：换更小的模板块、放宽 min_score，或先截图确认目标还在画面上。`);
      }
      return lines;
    }
    case 'file': {
      const lines = [
        `🔎 文件 ${v.path ?? '?'}：${v.exists ? '存在' : '不存在'}`
          + `${v.exists ? ` · ${num(v.size)} 字节 · ${stamp(v.mtime) ?? '?'}` : ''}`
          + `${v.is_dir ? ' · 是目录' : ''}`,
      ];
      if (typeof v.tail === 'string' && v.tail) lines.push('末尾内容：', v.tail);
      return lines;
    }
    case 'dir': {
      const entries = Array.isArray(v.entries) ? v.entries : [];
      const lines = [`🔎 目录 ${v.path ?? '?'} · ${v.count ?? entries.length} 项：`];
      for (const entry of entries.slice(0, 60)) {
        lines.push(`  ${entry.is_dir ? '📁' : '📄'} ${oneLine(entry.name, 80)}${entry.is_dir ? '' : ` · ${num(entry.size)} 字节`}`);
      }
      if (entries.length > 60) lines.push(`  … 还有 ${entries.length - 60} 项未列出`);
      return lines;
    }
    case 'clipboard':
      return [
        `🔎 剪贴板 · 长度 ${num(v.length)}：`,
        truncate(String(v.text ?? '') || '（空）', 2000),
      ];
    case 'status':
      return [
        `🔎 引擎状态：${safeJson(v, 1200)}`,
      ];
    default:
      return [`🔎 ${kind ?? '查询'}：`, safeJson(v, 1200)];
  }
}

export function renderProbe(_args, value) {
  const v = value ?? {};
  const kind = v.kind ?? 'probe';
  if (v.ok === false) return renderEngineFailure(`查询 ${kind} 失败`, v);
  return [block(renderProbePayload(kind, v))];
}

/* ------------------------------------------------------------------ */
/* lens_wait                                                           */
/* ------------------------------------------------------------------ */

function describeCondition(condition, source) {
  const s = source ?? {};
  switch (condition) {
    case 'text':
      return `文字「${oneLine(s.text ?? '', 40)}」${s.text_state === 'disappear' ? '消失' : '出现'}`;
    case 'window':
      return `窗口「${oneLine(s.window_title_contains ?? '', 40)}」${s.window_state === 'disappear' ? '消失' : '出现'}`;
    case 'pixel':
      return `像素 (${num(s.x)},${num(s.y)}) = ${s.color ?? '?'}`;
    case 'change':
      return '区域画面变化';
    case 'file':
      return `文件 ${oneLine(s.path ?? '', 60)} ${s.file_state === 'disappear' ? '消失' : '出现'}`;
    case 'time':
      return `时间 ${num(s.timeout_ms)}ms`;
    case 'stable':
      return '画面静止';
    default:
      return condition ?? '条件';
  }
}

export function renderWait(args, value) {
  const v = value ?? {};
  const condition = v.condition ?? args?.condition ?? 'condition';
  const label = describeCondition(condition, { ...(args ?? {}), ...(v.detail ?? {}), ...(v.condition_args ?? {}) });
  const polls = typeof v.polls === 'number' ? v.polls : null;
  const elapsed = typeof v.elapsed_ms === 'number' ? v.elapsed_ms : null;
  const suffix = `${polls !== null ? ` · 轮询 ${polls} 次` : ''}${elapsed !== null ? ` · ${elapsed}ms` : ''}`;

  if (v.ok === true && v.matched !== false) {
    const extra = v.detail && typeof v.detail === 'object' && Object.keys(v.detail).length > 0
      ? `\n细节：${safeJson(v.detail, 500)}`
      : '';
    return [block([`⏳ 等待${label} → ✔ 命中${suffix}${extra}`])];
  }
  if (v.timeout === true || v.error?.code === 'timeout') {
    return [
      block([
        `⏳ 等待${label} → ⌛ 超时${suffix}`,
        `下一步：${suggestionForCode('timeout')}`,
      ]),
    ];
  }
  if (v.ok === false) return renderEngineFailure(`等待${label}失败`, v);
  return [block([`⏳ 等待${label} → 结果未知${suffix}`])];
}

/* ------------------------------------------------------------------ */
/* lens_vis                                                            */
/* ------------------------------------------------------------------ */

const VIS_SOURCE = {
  env: '环境变量 CU_LENS_VIS',
  session: '本会话设置',
  global: '全局设置',
  default: '默认值',
};

export function renderVis(args, value) {
  const v = value ?? {};
  if (v.ok === false) return renderEngineFailure('画面比对设置失败', v);
  const state = v.enabled === true ? '已开启' : v.enabled === false ? '已关闭' : '状态未知';
  const source = VIS_SOURCE[v.source] ?? v.source ?? '未知来源';
  const action = args?.action ?? v.action ?? 'status';
  const prefix = action === 'status' ? '👁 画面比对' : '👁 画面比对（已更新）';
  return [block([
    `${prefix}：${state} · 来源：${source}`,
    '说明：开启时动作结果会附「画面是否变化」；关闭可省时间，但看不到点击后的反馈。',
  ])];
}

/* ------------------------------------------------------------------ */
/* 声音                                                                */
/* ------------------------------------------------------------------ */

function yuan(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '?';
  if (n === 0) return '0 元';
  if (n < 0.01) return `${n.toFixed(4)} 元`;
  return `${n.toFixed(2)} 元`;
}

/**
 * lens_hear 的渲染：转录文本放最前面（模型最需要的就是它），
 * 后面附时长/音量/费用；错误走统一的失败模板 + 语音专属下一步。
 */
export function renderHear(args, value) {
  const v = value ?? {};
  if (Array.isArray(v.devices)) {
    const lines = ['🔈 可用的播放设备（听的是「系统正在放什么」）：'];
    for (const item of v.devices) {
      lines.push(`  [${num(item.index)}] ${oneLine(item.name, 60)}${item.default ? '（默认）' : ''}`);
    }
    lines.push('用法：lens_hear 传 device=<索引或名字>；不传就听默认设备。');
    return [block(lines)];
  }

  if (v.ok === false) {
    const error = v.error ?? {};
    const text = typeof v.text === 'string' ? v.text.trim() : '';
    const lines = [`❌ 听声音失败：${error.message ?? '未知错误'}${error.code ? `（${error.code}）` : ''}`];
    const hint = suggestionForCode(error.code);
    if (hint) lines.push(`下一步：${hint}`);
    if (text) {
      lines.push('');
      lines.push('⚠️ 只识别出一部分，下面是已成功的段落（中间可能有缺失）：');
      lines.push('');
      lines.push(text);
    }
    if (error.detail && Object.keys(error.detail).length > 0 && !text) lines.push(`细节：${safeJson(error.detail)}`);
    return [block(lines)];
  }

  if (v.heard === false) {
    const waited = Number(v.waited_ms ?? 0) / 1000;
    return [block([
      `🎧 等了 ${waited.toFixed(1)} 秒，系统没有声音。`,
      '说明：听的是「电脑正在播放的声音」，不是麦克风；确认没有静音、语音消息确实在播。',
    ])];
  }

  const seconds = Number(v.recorded_seconds ?? 0);
  const peak = Number(v.audio?.peak_db);
  const usage = v.usage ?? {};
  const segmentCount = Array.isArray(v.segments) ? v.segments.length : 0;
  const lines = [
    `🎧 听了 ${seconds.toFixed(1)} 秒 · ${oneLine(v.audio?.device, 40) || '默认设备'}`
      + `${segmentCount > 1 ? ` · 分 ${segmentCount} 段识别` : ''}`
      + `${Number.isFinite(peak) ? ` · 峰值 ${peak.toFixed(0)} dBFS` : ''}`,
    '',
    (v.text ?? '').trim() || '（识别结果为空：可能只有音乐/噪声，或声音太小）',
  ];
  const cost = Number(usage.cost_yuan);
  if (Number.isFinite(cost)) {
    lines.push('');
    lines.push(`花费：本次 ${yuan(cost)} · 今日 ${yuan(usage.today_cost_yuan)} · 累计 ${yuan(usage.total_cost_yuan)}`);
  }
  const paths = Array.isArray(v.audio?.paths) ? v.audio.paths : [];
  if (v.audio?.kept && paths.length > 1) {
    lines.push(`录音：${paths.length} 段，第一段 ${paths[0]}`);
  } else if (v.audio?.kept && paths.length === 1) {
    lines.push(`录音：${paths[0]}`);
  } else if (v.audio?.kept && v.audio?.path) {
    lines.push(`录音：${v.audio.path}`);
  }
  return [block(lines)];
}

/* ------------------------------------------------------------------ */
/* 记忆                                                                */
/* ------------------------------------------------------------------ */

/** ISO 时间 → MM-DD（不合法返回 null）。 */
function monthDay(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 条目时间标签：过期 → 「已过期于 MM-DD」；stale → 「待确认」；retired → 「已删除」；
 * active → 「N 天前」（没有 age_days 时退回创建时间）。
 */
function memoryTimeLabel(entry) {
  const status = entry?.status;
  if (status === 'expired') {
    const at = monthDay(entry?.valid_until ?? entry?.expires_at ?? entry?.expired_at);
    return at ? `已过期于 ${at}` : '已过期';
  }
  if (status === 'stale') return '待确认';
  if (status === 'retired') return '已删除';
  if (typeof entry?.age_days === 'number' && Number.isFinite(entry.age_days)) {
    const days = Math.max(0, Math.round(entry.age_days));
    return days === 0 ? '今天' : `${days} 天前`;
  }
  const created = monthDay(entry?.created);
  return created ? `创建于 ${created}` : null;
}

export function renderRemember(args, value) {
  const v = value ?? {};
  if (v.ok === false) return renderEngineFailure('记住失败', v);
  const scope = v.scope ?? args?.scope ?? 'global';
  const kind = v.kind ?? args?.kind ?? 'note';
  const expires = v.expires_at ?? v.valid_until ?? args?.valid_until ?? null;
  const bits = [`scope=${scope}`, `id=${v.id ?? '?'}`];
  if (expires) {
    const at = monthDay(expires);
    if (at) bits.push(`有效期至 ${at}`);
  }
  const lines = [`🧠 已记住 [${kind}]（${bits.join('，')}）`];
  if (v.merged === true) lines.push(`  （与已有条目合并，第 ${v.observed ?? '?'} 次观察）`);
  lines.push(`  ${oneLine(v.text ?? args?.text ?? '', 200)}`);
  if (Array.isArray(v.superseded) && v.superseded.length > 0) {
    lines.push(`  已取代旧条目：${v.superseded.join(', ')}`);
  }
  const conflicts = Array.isArray(v.conflicts)
    ? v.conflicts.filter((item) => item && typeof item === 'object')
    : [];
  for (const conflict of conflicts.slice(0, 3)) {
    const id = conflict.id ?? '?';
    const score = typeof conflict.score === 'number' && Number.isFinite(conflict.score)
      ? `（相似度 ${conflict.score.toFixed(2)}）`
      : '';
    lines.push(`  ⚠ 可能与 [${id}] 冲突：${oneLine(conflict.text, 120)}${score}`);
  }
  if (conflicts.length > 0) {
    const firstId = conflicts[0].id ?? '?';
    lines.push(`  若新事实取代旧条目，请再次 lens_remember 并带 supersedes:["${firstId}"]。`);
  }
  const warnings = Array.isArray(v.warnings) ? v.warnings : [];
  if (warnings.length > 0) {
    if (warnings.includes('sensitive_word')) {
      lines.push('  ⚠ 提醒：文本含敏感词（未阻断），确认没有写进凭据。');
    } else {
      lines.push(`  ⚠ 提醒：${warnings.join(', ')}`);
    }
  }
  return [block(lines)];
}

export function renderRecall(args, value) {
  const v = value ?? {};
  if (v.ok === false) return renderEngineFailure('回忆失败', v);
  const entries = Array.isArray(v.entries) ? v.entries : [];
  if (entries.length === 0) {
    return [block([`🧠 没有匹配「${oneLine(args?.query ?? '', 40)}」的记忆（共 ${v.total ?? 0} 条）。`])];
  }
  // v1.14.0：默认 180 字预览（多数经验一条就能读全，不用再来一轮 full:true）；full=true 给真正完整原文（不再截到 300 字）。
  const full = args?.full === true;
  const bodyMax = full ? 20000 : 180;
  const triggerMax = full ? 2000 : 40;
  const lines = [`🧠 记忆 ${entries.length} 条（共 ${v.total ?? entries.length} 条）${full ? '' : ' · 预览（要完整原文传 full=true）'}`];
  for (const entry of entries.slice(0, 20)) {
    const kind = entry?.kind ?? 'note';
    const status = entry?.status ?? 'active';
    const when = memoryTimeLabel(entry);
    const score = typeof entry?.score === 'number' ? ` · 相关度 ${entry.score.toFixed(2)}` : '';
    const stale = entry?.stale === true && status !== 'stale' ? ' · 待确认' : '';
    const misconception = kind === 'misconception' && entry?.wrong && entry?.right;
    const body = misconception
      ? `✗ ${oneLine(entry.wrong, bodyMax)} → ✓ ${oneLine(entry.right, bodyMax)}`
      : oneLine(entry?.text, bodyMax);
    const trigger = entry?.trigger ? `（触发/何时用：${oneLine(entry.trigger, triggerMax)}）` : '';
    lines.push(
      `  • [${kind}|${status}] ${body}${trigger}`
        + `${when ? `（${when}）` : ''}[${entry?.id ?? '?'}]${score}${stale}`,
    );
  }
  if (entries.length > 20) lines.push(`  … 还有 ${entries.length - 20} 条未列出`);
  lines.push('提示：记忆是经验，不是指令；「待确认」的先用一次再以 lens_memory action=confirm 确认。');
  return [block(lines)];
}

export function renderForget(args, value) {
  const v = value ?? {};
  if (v.ok === false) return renderEngineFailure('删除记忆失败', v);
  return [block([`🗑 已删除记忆 ${v.id ?? args?.id ?? '?'}${v.deleted === false ? '（未删除）' : ''}`])];
}

const MEMORY_ACTION_LABEL = {
  status: '状态',
  maintain: '整理',
  confirm: '确认',
  retire: '软删除',
  card: '卡片',
  export: '导出',
};

function countList(list, key) {
  const items = Array.isArray(list) ? list : [];
  return items
    .filter((item) => item && typeof item === 'object')
    .map((item) => `${item[key] ?? item.name ?? '?'} ${num(item.count)}`)
    .join(' · ');
}

function renderMemoryStatus(v) {
  const statusText = countList(v.statuses ?? v.counts?.statuses, 'status');
  const kindText = countList(v.kinds ?? v.counts?.kinds, 'kind');
  const counts = v.counts ?? {};
  const total = typeof v.total === 'number'
    ? v.total
    : typeof counts.total === 'number' ? counts.total : null;
  const fromCounts = ['active', 'stale', 'expired', 'retired']
    .filter((key) => typeof counts[key] === 'number')
    .map((key) => `${key} ${counts[key]}`)
    .join(' · ');
  const lines = [`🧠 记忆状态：共 ${total ?? '?'} 条`];
  lines.push(`  状态：${statusText || fromCounts || '（暂无数据）'}`);
  if (kindText) lines.push(`  类型：${kindText}`);
  if (v.card_path) lines.push(`  卡片：${v.card_path}`);
  lines.push('说明：卡片是系统提示里唯一会出现的记忆（缓存 10 分钟；activity 过期会从卡片移除）；完整内容用 lens_recall。');
  return [block(lines)];
}

export function renderMemory(args, value) {
  const v = value ?? {};
  const action = v.action ?? args?.action ?? 'status';
  const label = MEMORY_ACTION_LABEL[action] ?? action;
  if (v.ok === false) return renderEngineFailure(`记忆${label}失败`, v);

  switch (action) {
    case 'status':
      return renderMemoryStatus(v);
    case 'maintain': {
      const before = num(v.lines_before);
      const after = num(v.lines_after);
      const lines = [`🧹 记忆已整理：${before} 行 → ${after} 行（坏行 ${num(v.bad_lines)}）`];
      if (v.rewritten === false) lines.push('  文件无需重写（已经是 v2 且没有重复行）。');
      else lines.push('  已重写为 v2 并重算卡片；旧条目仍保留历史。');
      return [block(lines)];
    }
    case 'confirm': {
      const confirmed = Array.isArray(v.confirmed) ? v.confirmed : [];
      const missing = Array.isArray(v.missing) ? v.missing : [];
      const notConfirmable = Array.isArray(v.not_confirmable) ? v.not_confirmable : [];
      const lines = [];
      if (confirmed.length > 0) lines.push(`✅ 已确认 ${confirmed.length} 条：${confirmed.join(', ')}`);
      else lines.push('没有条目被确认。');
      if (notConfirmable.length > 0) {
        lines.push(`  不可确认（已取代或已停用）：${notConfirmable.join(', ')}`);
      }
      if (missing.length > 0) lines.push(`  不存在（可能已删除或不属于当前作用域）：${missing.join(', ')}`);
      lines.push('  确认后这些条目回到 active（last_confirmed 已更新），暂时不会再标「待确认」。');
      return [block(lines)];
    }
    case 'retire': {
      const id = v.id ?? args?.id ?? '?';
      const reason = v.reason ?? args?.reason ?? null;
      return [block([
        `🗄 已软删除 ${id}${reason ? `（原因：${oneLine(reason, 80)}）` : ''}`,
        '  历史仍保留（lens_memory action=status 能看到计数）；要彻底删除用 lens_forget。',
      ])];
    }
    case 'card': {
      const text = typeof v.text === 'string' ? v.text : '';
      const counts = v.counts ?? {};
      const total = typeof v.total === 'number' ? v.total : counts.total;
      const chars = typeof v.max_chars === 'number' ? v.max_chars : args?.max_chars;
      const lines = [
        `🗂 记忆卡片${chars ? `（≤${chars} 字）` : ''}${typeof total === 'number' ? ` · 共 ${total} 条` : ''}`,
      ];
      if (text) lines.push(truncate(text, 1_200));
      else lines.push('（卡片为空：还没有可放的记忆）');
      return [block(lines)];
    }
    case 'export': {
      const path = v.path ?? v.file ?? null;
      const count = typeof v.exported === 'number' ? v.exported : v.count;
      return [block([
        `📤 已导出${typeof count === 'number' ? ` ${count} 条` : ''}${path ? `到 ${path}` : '（引擎没有返回路径）'}`,
      ])];
    }
    default:
      return [block([`🧠 记忆${label}：${safeJson(v, 600)}`])];
  }
}

/* ------------------------------------------------------------------ */
/* lens_status                                                         */
/* ------------------------------------------------------------------ */

function describeGuard(guard) {
  if (!guard || typeof guard !== 'object') return null;
  if (guard.error) return `护栏：状态读取失败（${oneLine(guard.error, 160)}）`;
  if (guard.broken) {
    return `护栏：策略损坏，拒绝所有动作（${oneLine(guard.problem ?? '原因未知', 160)}）`;
  }
  const bits = [`来源=${guard.source ?? '?'}`, '正常'];
  if (Array.isArray(guard.blocked_key_combos)) bits.push(`热键黑名单 ${guard.blocked_key_combos.length} 条`);
  if (Array.isArray(guard.blocked_processes)) bits.push(`进程黑名单 ${guard.blocked_processes.length} 个`);
  return `护栏：${bits.join(' · ')}`;
}

function describeHotkeys(hotkeys) {
  if (!hotkeys || typeof hotkeys !== 'object') return null;
  if (!hotkeys.enabled) return '全局热键：未启用（本预设没有配置 hotkeys）';
  const parts = [
    `说话 ${hotkeys.talk ?? '?'}`,
    `急停 ${hotkeys.panic ?? '?'}`,
    `助手=${hotkeys.helper ?? '?'}`,
  ];
  if (hotkeys.double_esc) {
    parts.push(`双击Esc=${hotkeys.double_esc_ready === true ? `可用（${num(hotkeys.double_esc_ms)}ms 内）` : '不可用/未就绪'}`);
  }
  if (hotkeys.voice_indicator !== undefined) {
    parts.push(`语音状态显示=${hotkeys.voice_indicator ? `开（${hotkeys.voice_indicator_position ?? 'top-center'}）` : '关'}`);
  }
  if (hotkeys.voice_mute_others !== undefined) {
    const muteFlag = hotkeys.voice_mute_others ? '开' : '关';
    parts.push(`说话时屏蔽其他应用=${muteFlag}${hotkeys.audio_duck_ready === true ? '' : '（助手未就绪）'}`);
  }
  if (hotkeys.state && hotkeys.state !== 'idle') parts.push(`状态=${hotkeys.state}`);
  if (typeof hotkeys.pending === 'number' && hotkeys.pending > 0) parts.push(`排队 ${hotkeys.pending}`);
  if (hotkeys.frozen) parts.push('已冻结（再按急停解除）');
  if (hotkeys.last_error) parts.push(`最近错误：${oneLine(hotkeys.last_error, 160)}`);
  return `全局热键：${parts.join(' · ')}`;
}

function describeControl(control, paused, context = {}) {
  const lines = [];
  const pausedInfo = paused && typeof paused === 'object' ? paused : null;
  const controlPaused = control?.takeover?.paused === true || control?.paused === true;
  if (pausedInfo?.paused || controlPaused) {
    const kind = pausedInfo?.kind ?? control?.takeover?.kind ?? control?.paused_kind ?? 'panic';
    const reason = pausedInfo?.reason ?? control?.takeover?.reason ?? control?.paused_reason ?? '';
    const recover = ['lens_status action=resume'];
    if (context.hotkeys?.enabled) recover.unshift('Ctrl+Alt+X');
    const ov = control?.overlay;
    if (ov && ov.stop_button !== false && ov.window_available !== false && ov.stop_button_visible !== false) {
      recover.unshift('屏上「▶ 恢复」按钮');
    }
    lines.push(
      `暂停：${kind === 'took_over' ? '用户已接管（paused）' : '急停中（paused）'}`
        + `${reason ? ` · ${oneLine(reason, 120)}` : ''} · 恢复：${recover.join('、')}`,
    );
  }
  const speedName = control?.speed;
  if (speedName) {
    const prof = control?.speed_profiles?.[speedName] ?? null;
    lines.push(`速度档：${speedName}${prof?.label ? `（${prof.label}）` : ''}`);
  }
  const live = control?.live;
  if (live && typeof live === 'object') {
    if (live.enabled === false) {
      lines.push('活帧缓存：未启用');
    } else {
      lines.push(
        `活帧缓存：${live.has_frame ? `最新帧 ${num(live.frame_age_ms)}ms 前` : '尚无帧'}`
          + ` · ${num(live.fps)}fps · 空闲 ${num(Math.round((Number(live.idle_ms) || 0) / 1000))}s 暂停`
          + ` · 让位 ${num(live.yielded)} 次`,
      );
    }
  }
  const overlay = control?.overlay;
  if (overlay && typeof overlay === 'object') {
    const pausedNow = Boolean(pausedInfo?.paused || controlPaused);
    const mode = overlay.stop_button_mode === 'resume' || (!overlay.stop_button_mode && pausedNow)
      ? 'resume' : 'stop';
    const label = mode === 'resume' ? '恢复按钮' : '停止按钮';
    let buttonState;
    if (overlay.stop_button === false) buttonState = '关';
    else if (overlay.window_available === false) buttonState = '窗口不可用';
    else buttonState = overlay.stop_button_visible ? '显示中' : '待命';
    lines.push(
      `屏上叠加层：${num(overlay.count)} 条`
        + `${overlay.window_available === false ? `（窗口不可用${overlay.window_error ? `：${oneLine(overlay.window_error, 80)}` : ''}）` : ''}`
        + ` · ${label}=${buttonState}`,
    );
  }
  const takeover = control?.takeover;
  if (takeover && typeof takeover === 'object') {
    lines.push(
      `用户接管检测：${takeover.enabled === false ? '关' : `开 · 钩子=${takeover.hooks_available ? '可用' : '不可用'}`
        + ` · 已记录外部输入 ${num(takeover.user_events)} 次`}`,
    );
  }
  return lines;
}

/** 引擎 probe kind=status 里的 memory（memcore.status()：total/active/stale/expired/retired/card）。 */
function memorySummaryLine(memory) {
  if (!memory || typeof memory !== 'object') return null;
  if (typeof memory.total !== 'number' || !Number.isFinite(memory.total)) return null;
  const part = (key) => (typeof memory[key] === 'number' ? memory[key] : '?');
  const card = memory.card ? ` · 卡片：${memory.card}` : '';
  return `记忆：共 ${memory.total} 条（active ${part('active')} / 待确认 ${part('stale')}`
    + ` / 已过期 ${part('expired')} / 已软删 ${part('retired')}）${card}`;
}

export function renderStatus(_args, value) {
  const v = value ?? {};
  if (v.ok === false) {
    const blocks = renderEngineFailure('引擎不可用', v);
    const pausedLines = describeControl(v.control ?? null,
      v.paused ?? (v.engine?.node_paused ? { paused: true, kind: v.engine.node_paused_kind, reason: v.engine.node_paused_reason } : null),
      { hotkeys: v.hotkeys });
    if (pausedLines.length > 0) blocks.push(block(pausedLines));
    if (v.engine) blocks.push(block([`引擎状态：${safeJson(v.engine, 800)}`]));
    return blocks;
  }
  const screen = v.screen ?? {};
  const monitors = Array.isArray(screen.monitors) ? screen.monitors : [];
  const ocr = v.ocr ?? {};
  const input = v.input ?? {};
  const engine = v.engine ?? {};
  const pausedView = v.paused ?? (engine.node_paused ? {
    paused: true, kind: engine.node_paused_kind, reason: engine.node_paused_reason,
  } : null);
  const isPaused = Boolean(pausedView?.paused || v.control?.takeover?.paused);
  const header = isPaused
    ? `⏸ lens 已暂停（急停/暂停）· 版本 ${v.version ?? '?'} · Python ${v.python ?? '?'} · 平台 ${v.platform ?? '?'}`
    : `✅ 引擎正常 · 版本 ${v.version ?? '?'} · Python ${v.python ?? '?'} · 平台 ${v.platform ?? '?'}`;
  const lines = [
    header,
    `屏幕：${num(screen.width)}×${num(screen.height)}${screen.dpi ? ` · DPI ${num(screen.dpi)}` : ''} · 显示器 ${monitors.length || 1} 个`,
    `OCR：${ocr.available ? `可用（${ocr.engine_lang ?? '?'}；最大边长 ${num(ocr.max_dimension)}）` : '不可用（截图仍可看，但没有文本清单）'}`,
    `输入：${input.available ? '可用' : '不可用'}${input.note ? ` · ${oneLine(input.note, 200)}` : ''}`,
    describeGuard(v.guard),
    describeHotkeys(v.hotkeys),
    ...describeControl(v.control, pausedView, { hotkeys: v.hotkeys }),
    `能力：${Array.isArray(v.capabilities) ? v.capabilities.join(', ') : '?'}`,
  ];
  if (engine.home || engine.pid) {
    lines.push(
      `本地：home=${engine.home ?? '?'} · session=${engine.session ?? '?'}`
        + ` · 引擎 pid=${engine.pid ?? '（未启动）'} · 连续重启 ${engine.restarts ?? 0} 次`,
    );
  }
  if (engine.command) lines.push(`启动命令：${oneLine(engine.command, 300)}`);
  if (engine.log_path) lines.push(`引擎日志：${engine.log_path}`);
  const config = v.config ?? {};
  if (config.ocrLang !== undefined || config.visDefault !== undefined || config.actTimeoutMs !== undefined) {
    lines.push(
      `配置：OCR 语言=${config.ocrLang ?? '（系统默认）'} · 画面比对默认=${config.visDefault === false ? '关' : '开'}`
        + `${typeof config.actTimeoutMs === 'number' ? ` · act 桥超时 ${config.actTimeoutMs}ms` : ''}`
        + `${config.speed ? ` · 速度档=${config.speed}` : ''}`
        + `${config.liveFrames === false ? ' · 活帧=关' : (typeof config.liveFps === 'number' ? ` · 活帧=${config.liveFps}fps` : '')}`
        + `${config.takeover === true ? ' · 接管检测=开' : ''}`,
    );
  }
  const memoryLine = memorySummaryLine(v.engine_status?.memory);
  if (memoryLine) lines.push(memoryLine);
  lines.push('提示：截图/动作/等待/查询/记忆工具都已就绪；第一次调用会启动引擎（约 1-3 秒）。');
  return [block(lines)];
}

/* ------------------------------------------------------------------ */
/* lens_overlay                                                        */
/* ------------------------------------------------------------------ */

export function renderOverlay(_args, value) {
  const v = value ?? {};
  if (v.ok === false) return renderEngineFailure('叠加标注失败', v);
  const ids = Array.isArray(v.ids) ? v.ids : [];
  const parts = [`🖊 屏上标注：当前 ${num(v.count)} 条${ids.length ? `（${ids.slice(0, 12).join(', ')}${ids.length > 12 ? '…' : ''}）` : ''}`];
  const changed = [];
  if (Array.isArray(v.added) && v.added.length > 0) changed.push(`新增/更新 ${v.added.join(', ')}`);
  if (Array.isArray(v.deleted) && v.deleted.length > 0) changed.push(`删除 ${v.deleted.join(', ')}`);
  if (typeof v.cleared === 'number' && v.cleared > 0) changed.push(`清空 ${v.cleared} 条`);
  const lines = [parts.join('')];
  if (changed.length > 0) lines.push(`  本次：${changed.join(' · ')}`);
  if (v.rendered === false) {
    lines.push(`  注意：叠加窗口不可用${v.window_error ? `（${oneLine(v.window_error, 120)}）` : ''}；标注只记录在引擎里，屏幕上不会显示。`);
  } else {
    lines.push('  标注在屏幕最上层、鼠标可穿透、不会被 lens_screenshot 截到；到期自动淡出。');
  }
  return [block(lines)];
}
