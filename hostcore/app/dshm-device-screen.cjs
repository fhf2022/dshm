'use strict';

// HDC 的屏幕采样、视觉定位和派发前窗口复核。原图仅在内存中解码，不交给调用方。
const { randomBytes } = require('node:crypto');
const SAMPLE_WIDTH = 300, SAMPLE_HEIGHT = 200;
const WMS = 'hidumper -s WindowManagerService -a ';
const ALL_WINDOWS = WMS + "'-a'";
const MAX_PIXELS = 16 * 1024 * 1024;
const sensitive = /password|passcode|keyguard|screenlock|lockscreen|secureinput|securitydialog|pinentry|fingerprint|biometric|authdialog|permissionmanager|payment|wallet|密码|锁屏|支付|验证码/i;
const background = /^SCB(?:ScenePanel|Desktop|Wallpaper)\d*$/;
const transparent = /^SCB(?:CompanionView|FormCenter|GestureBack|GestureNavBar)\d*$/;
const fail = code => ({ ok: false, code });

function validBundleFilter(filter) {
  return filter === undefined || (typeof filter === 'string' && filter.length <= 128 &&
    /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/.test(filter));
}

function clipped(a, b) {
  const left = Math.max(a.left, b.left), top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right), bottom = Math.min(a.bottom, b.bottom);
  return left < right && top < bottom ? { left, top, right, bottom } : null;
}

function windowRow(line) {
  // WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [x y w h] [offset] [scale pivot]
  const m = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(-?\d+)\s+(-?\d+)\s+\[\s*(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s*\]\s*\[\s*(-?\d+)\s+(-?\d+)\s*\]\s*\[\s*([\d.]+)\s+([\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]$/.exec(line.trim());
  if (!m) return null;
  const [, name, display, pid, id, type, mode, flag, z, orientation] = m;
  const [x, y, w, h, dx, dy, sx, sy, px, py] = m.slice(10).map(Number);
  if (!w || !h || ![x, y, w, h, dx, dy, sx, sy, px, py].every(Number.isFinite)) return null;
  const left = x + dx + w * (1 - sx) * px, top = y + dy + h * (1 - sy) * py;
  const box = { left: Math.floor(left), top: Math.floor(top),
    right: Math.ceil(left + w * sx), bottom: Math.ceil(top + h * sy) };
  return { name, display, pid, id, type, mode, flag, z: Number(z), orientation, box,
    transformed: !!(dx || dy || sx !== 1 || sy !== 1) };
}

function floating(row) {
  if (row.name === 'DshFloatingBall' || row.type === '2145') return true;
  // 实时语音球有时是应用自己的小型自由窗。分进程时只给同名小窗遮罩，绝不当成目标。
  const { left, top, right, bottom } = row.box;
  return row.type === '1' && row.mode === '102' && right - left <= 240 && bottom - top <= 240 &&
    (row.pid === String(process.pid) || /^dshm(?:debug)?\d+$/i.test(row.name));
}

// 只有主应用窗口才可供模型定位。非焦点浮窗不进入图片，无法解释的高层窗口中止本次定位。
function screenRegion(windows, bundlePid, header, visual) {
  const focus = [...windows.matchAll(/^Focus window:[ \t]*(\d+)[ \t]*\r?$/gm)];
  if (focus.length !== 1) return null;
  const id = focus[0][1];
  const rows = windows.split('\n').map(windowRow).filter(Boolean);
  const hits = rows.filter(r => r.id === id);
  if (hits.length !== 1) return null;
  const win = hits[0], rect = win.box;
  if (win.transformed || win.z < 0 || (bundlePid !== undefined && win.pid !== bundlePid) ||
      sensitive.test(win.name) || win.type === '2110' || floating(win)) return null;
  if (visual && (win.type !== '1' || win.flag !== '0' || /dialog|popup/i.test(win.name))) return null;
  const same = rows.filter(r => r.display === win.display && r.z >= 0);
  const display = header && /^process: display (\d+), file type: jpeg, width: (\d+), height: (\d+)\s*$/m.exec(header);
  if (header !== undefined && (!display || display[1] !== win.display)) return null;
  const roots = same.filter(r => background.test(r.name) && !r.transformed && !r.box.left && !r.box.top);
  const w = display ? Number(display[2]) : roots[0]?.box.right;
  const h = display ? Number(display[3]) : roots[0]?.box.bottom;
  if (!(w > 0 && h > 0 && w * h <= MAX_PIXELS) ||
      roots.some(r => w !== r.box.right || h !== r.box.bottom)) return null;
  const bounds = clipped(rect, { left: 0, top: 0, right: w, bottom: h });
  if (!bounds) return null;
  const balls = [];
  let keyboard = false;
  for (const r of same) {
    if (r === win || background.test(r.name) || transparent.test(r.name)) continue;
    if (r.type === '2110' || /screenlock|lockscreen|keyguard/i.test(r.name)) return null;
    const ball = floating(r);
    if (r.z < win.z && !ball) continue;
    const box = clipped(r.box, bounds);
    if (!box) continue;
    if ((r.type === '2105' && /^softKeyboard\d*$/.test(r.name)) ||
        (r.type === '2134' && r.name === 'SCBKeyboardPanel')) {
      keyboard = true;
    } else if (ball || /^SCB(?:StatusBar|SmartDock)\d*$/.test(r.name)) {
      balls.push(box);
    } else if (visual) return null;
  }
  const geometry = [win.display, w, h, rect.left, rect.top, rect.right, rect.bottom,
    win.pid, win.mode, win.orientation].join(',');
  return { id, w, h, rect, bounds, balls, geometry, win, keyboard };
}

// -w 只取窗口元数据，不读取控件或页面正文。隐私位不可读、窗口动画中、父子窗切换均不截图。
function safeWindow(region, detail) {
  const fields = new Map();
  for (const line of detail.split('\n')) {
    const pair = /^(\w+):\s*(.*)$/.exec(line.trim());
    if (!pair) continue;
    if (fields.has(pair[1])) return false;
    fields.set(pair[1], pair[2]);
  }
  const { win, rect } = region;
  const required = { DisplayId: win.display, WinId: win.id, Pid: win.pid, Mode: win.mode,
    Type: '1', Flag: '0', IsVisible: 'true', isRSVisible: 'true', isPrivacyMode: 'false',
    ParentWindowId: '0', Focusable: 'true' };
  if (Object.entries(required).some(([k, v]) => fields.get(k) !== v)) return false;
  const expected = [rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top];
  return fields.get('WindowRect')?.replace(/\s+/g, '') === '[' + expected.join(',') + ']' &&
    fields.get('Offset')?.replace(/\s+/g, '') === '[0,0]' &&
    Number(fields.get('scaleX')) === 1 && Number(fields.get('scaleY')) === 1 &&
    !sensitive.test(fields.get('WindowName') || '');
}

function screenSamples(gray, region) {
  const { id, w, h, rect, balls, geometry } = region;
  const sx = w / SAMPLE_WIDTH, sy = h / SAMPLE_HEIGHT;
  const samples = new Uint8Array(SAMPLE_WIDTH * SAMPLE_HEIGHT);
  const left = Math.max(3, Math.ceil(rect.left / sx) + 1);
  const top = Math.max(7, Math.ceil(rect.top / sy) + 1);
  const right = Math.min(SAMPLE_WIDTH - 3, Math.floor(rect.right / sx) - 1);
  const bottom = Math.min(SAMPLE_HEIGHT - 7, Math.floor(rect.bottom / sy) - 1);
  let valid = 0;
  // 0 表示遮罩，真实黑色映射为 1。比较相邻两帧时只使用两帧都有效的位置。
  for (let y = top; y < bottom; y++) {
    const row = y * SAMPLE_WIDTH;
    for (let i = row + left; i < row + right; i++) {
      samples[i] = gray[i] || 1;
      valid++;
    }
  }
  for (const ball of balls) {
    const x1 = Math.max(left, Math.floor(ball.left / sx) - 2);
    const x2 = Math.min(right, Math.ceil(ball.right / sx) + 2);
    const y1 = Math.max(top, Math.floor(ball.top / sy) - 2);
    const y2 = Math.min(bottom, Math.ceil(ball.bottom / sy) + 2);
    for (let y = y1; y < y2; y++) {
      const row = y * SAMPLE_WIDTH;
      for (let i = row + x1; i < row + x2; i++) {
        if (samples[i]) valid--;
        samples[i] = 0;
      }
    }
  }
  if (valid < 64) return { ok: false, code: 'screen_region' };
  return { ok: true, window: id, geometry, w, h, masked: true, samples };
}

function areaOf(region, request) {
  if (request === undefined) return region.bounds;
  if (!request || !['left', 'top', 'right', 'bottom'].every(k => Number.isSafeInteger(request[k]))) return null;
  const area = clipped(request, region.bounds);
  if (!area || Object.keys(area).some(k => request[k] !== area[k])) return null;
  return area;
}

function metadata(r, bundle) {
  return { ok: true, window: r.id, geometry: r.geometry, w: r.w, h: r.h, keyboard: r.keyboard,
    ballRects: r.balls, ...(bundle ? { bundle } : {}) };
}

function scopeCommand(bundle) {
  return bundle ? " && echo DSHM_PID && toybox pidof '" + bundle + "'" : '';
}

function detailCommand(id) {
  return WMS + "'-w " + id + "'";
}

function captureCommand(width, height, limit) {
  // 唯一的临时路径由宿主生成。命令只输出 base64 到内存，正常和异常退出均清理当次文件。
  const file = '/data/local/tmp/dshm_screen_' + randomBytes(16).toString('hex') + '.jpeg';
  return "umask 077; trap 'toybox rm -f " + file + "' EXIT; trap 'exit 1' HUP INT TERM; " +
    'snapshot_display -w ' + width + ' -h ' + height + ' -f ' + file + ' && test -s ' + file +
    ' && test "$(toybox wc -c < ' + file + ')" -le ' + limit +
    ' && echo DSHM_SAMPLE && toybox base64 ' + file + ' && toybox rm -f ' + file +
    " && echo && echo DSHM_WINDOWS && " + ALL_WINDOWS;
}

function imageBuffer(encoded, limit) {
  const clean = encoded.replace(/\s/g, '');
  if (!clean || clean.length > 4 * Math.ceil(limit / 3) || clean.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  const image = Buffer.from(clean, 'base64');
  if (image[0] !== 0xff || image[1] !== 0xd8 || image.at(-2) !== 0xff || image.at(-1) !== 0xd9) return null;
  return image;
}

// 物理像素到缩图内向取整，严格裁到本窗口。遮罩向外多盖一圈，以免压缩边缘留下残影。
async function focusedJpeg(sharp, source, frame, area, width, height, balls) {
  const sx = width / frame.w, sy = height / frame.h;
  const left = Math.ceil(area.left * sx), top = Math.ceil(area.top * sy);
  const dx = Math.floor(area.right * sx) - left, dy = Math.floor(area.bottom * sy) - top;
  if (dx < 4 || dy < 4) return null;
  const { data, info } = await source.extract({ left, top, width: dx, height: dy })
    .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  if (info.width !== dx || info.height !== dy || info.channels !== 3 || data.length !== dx * dy * 3) return null;
  for (const ball of balls) {
    const x1 = Math.max(0, Math.floor(ball.left * sx) - left - 3);
    const x2 = Math.min(dx, Math.ceil(ball.right * sx) - left + 3);
    if (x2 <= x1) continue;
    const y1 = Math.max(0, Math.floor(ball.top * sy) - top - 3);
    const y2 = Math.min(dy, Math.ceil(ball.bottom * sy) - top + 3);
    for (let y = y1; y < y2; y++) data.fill(0, 3 * (y * dx + x1), 3 * (y * dx + x2));
  }
  const result = await sharp(data, { raw: { width: dx, height: dy, channels: 3 } })
    .resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 }).toBuffer({ resolveWithObject: true });
  const x = Math.round(left / sx), y = Math.round(top / sy);
  return { image: result.data, width: result.info.width, height: result.info.height,
    left: x, top: y, spanX: Math.round((left + dx) / sx) - x, spanY: Math.round((top + dy) / sy) - y };
}

function createDeviceScreen({ runShell, loadSharp, observe }) {
  async function shell(port, cmd, opts) {
    opts.signal?.throwIfAborted();
    const reply = await runShell(port, cmd, { ...opts, onDispatch: undefined });
    opts.signal?.throwIfAborted();
    if (!reply.ok || typeof reply.output !== 'string') throw Error('hdc_read');
    return reply.output;
  }

  async function inspect(port, opts) {
    // 可选窗口提示仅用于合并两次只读请求，仍以 -a 中唯一焦点为准。
    const id = typeof opts.window === 'string' && /^\d{1,10}$/.test(opts.window) ? opts.window : null;
    const report = await shell(port, ALL_WINDOWS + (id ? ' && echo DSHM_DETAIL && ' + detailCommand(id) : '') +
      scopeCommand(opts.bundle), opts);
    const [body, pid] = report.split(/^DSHM_PID\r?$/m);
    const [table, attached] = body.split(/^DSHM_DETAIL\r?$/m);
    const frame = screenRegion(table, opts.bundle ? pid?.trim() || '' : undefined, undefined, true);
    if (!frame || (id && id !== frame.id)) return null;
    const detail = id ? attached : await shell(port, detailCommand(frame.id), opts);
    return detail && safeWindow(frame, detail) ? frame : null;
  }

  async function read(port, opts, visual) {
    const sharp = loadSharp();
    if (typeof sharp !== 'function' || sharp.dshmSharpLoadError) return fail('screen_decoder');
    const before = visual ? await inspect(port, opts) : null;
    if (visual && !before) return fail('screen_window');
    // 系统键盘的 WMS 矩形可能占满整屏。仅在需要返回图片时定位可见应用区域，
    // 排除键盘、候选词和覆盖部分。连续按键只检查应用窗口，不反复读取布局。
    if (before?.keyboard) {
      const layout = await observe?.(port, { ...opts, transient: true, includeWindow: true });
      const window = layout?.window;
      const bounds = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(window?.bounds);
      if (!layout?.ok || !window?.focused || window.id !== before.id || !bounds) return fail('screen_keyboard');
      const [, left, top, right, bottom] = bounds.map(Number);
      const visible = clipped(before.bounds, { left, top, right, bottom: bottom - 20 });
      if (!visible || bottom >= before.bounds.bottom) return fail('screen_keyboard');
      before.bounds = visible;
    }
    const area = visual && areaOf(before, opts.region);
    if (visual && !area) return fail('screen_region');
    // 选择足够的物理分辨率，局部放大时增大源图。小图采样只读 300×200。
    const scale = visual && Math.min(1, 1280 / Math.max(area.right - area.left, area.bottom - area.top));
    const width = visual ? Math.ceil(before.w * scale / 4) * 4 : SAMPLE_WIDTH;
    const height = visual ? Math.ceil(before.h * scale / 4) * 4 : SAMPLE_HEIGHT;
    const limit = visual ? 5 * 1024 * 1024 : 131072;
    const cmd = captureCommand(width, height, limit) +
      (visual ? ' && echo DSHM_DETAIL && ' + detailCommand(before.id) : '') + scopeCommand(opts.bundle);
    const reply = await shell(port, cmd, opts);
    const parts = reply.split(/^DSHM_(?:SAMPLE|WINDOWS|DETAIL|PID)\r?$/m);
    if (parts.length !== 3 + Number(visual) + Number(!!opts.bundle)) return fail('screen_capture');
    const frame = screenRegion(parts[2], opts.bundle ? parts.at(-1).trim() : undefined, parts[0], visual);
    if (!frame || (visual && (frame.id !== before.id || frame.geometry !== before.geometry || frame.keyboard !== before.keyboard ||
        !safeWindow(frame, parts[3])))) return fail('screen_window');
    const image = imageBuffer(parts[1], limit);
    if (!image) return fail('screen_image');
    const source = sharp(image, { limitInputPixels: width * height });
    let gray = source;
    if (visual) {
      const info = await source.metadata();
      if (info.width !== width || info.height !== height || info.format !== 'jpeg') return fail('screen_size');
      gray = source.clone().resize(SAMPLE_WIDTH, SAMPLE_HEIGHT, { fit: 'fill' });
    }
    const { data, info } = await gray.greyscale().raw().toBuffer({ resolveWithObject: true });
    opts.signal?.throwIfAborted();
    if (info.width !== SAMPLE_WIDTH || info.height !== SAMPLE_HEIGHT || info.channels !== 1 ||
        data.length !== SAMPLE_WIDTH * SAMPLE_HEIGHT) return fail('screen_size');
    if (visual) frame.balls.push(...before.balls.filter(b => !frame.balls.some(r =>
      r.left === b.left && r.top === b.top && r.right === b.right && r.bottom === b.bottom)));
    const sample = screenSamples(data, frame);
    if (!visual || !sample.ok) return sample;
    const crop = await focusedJpeg(sharp, source, frame, area, width, height, frame.balls);
    opts.signal?.throwIfAborted();
    if (!crop) return fail('screen_region');
    return { ...metadata(frame, opts.bundle), ...sample, ...crop };
  }

  function protect(operation) {
    return async (port, opts = {}) => {
      try {
        opts.signal?.throwIfAborted();
        if (!validBundleFilter(opts.bundle) || sensitive.test(opts.bundle || '')) return fail('screen_scope');
        return await operation(port, opts);
      } catch {
        return fail(opts.signal?.aborted ? 'screen_cancelled' : 'screen_unavailable');
      }
    };
  }
  return {
    sampleScreen: protect((port, opts) => read(port, opts, false)),
    captureScreen: protect((port, opts) => read(port, opts, true)),
    focusScreen: protect(async (port, opts) => {
      const current = await inspect(port, opts);
      return current ? metadata(current, opts.bundle) : fail('screen_window');
    }),
  };
}

module.exports = { createDeviceScreen, validBundleFilter };
