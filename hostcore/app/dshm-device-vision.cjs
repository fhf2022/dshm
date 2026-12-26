'use strict';

// 一张图只授权一次计划。模型使用图片坐标，设备使用物理坐标。
const { randomBytes, createHash } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { validateAction, performAction } = require('./dshm-device-input.cjs');

function sameWindow(frame, other) {
  return !!other?.ok && frame.window === other.window && frame.geometry === other.geometry;
}

function regionOf(frame, r) {
  if (!r || ![r.left, r.right, r.top, r.bottom].every(Number.isSafeInteger) ||
      r.left < 0 || r.top < 0 || r.right > frame.width || r.bottom > frame.height ||
      r.right <= r.left || r.bottom <= r.top) return null;
  return {
    left: frame.left + Math.floor(r.left * frame.spanX / frame.width),
    top: frame.top + Math.floor(r.top * frame.spanY / frame.height),
    right: frame.left + Math.ceil(r.right * frame.spanX / frame.width),
    bottom: frame.top + Math.ceil(r.bottom * frame.spanY / frame.height),
  };
}

function physical(frame, op) {
  const px = v => frame.left + Math.floor((v + 0.5) * frame.spanX / frame.width);
  const py = v => frame.top + Math.floor((v + 0.5) * frame.spanY / frame.height);
  const inside = (x, y) => Number.isSafeInteger(x) && x >= 0 && x < frame.width &&
    Number.isSafeInteger(y) && y >= 0 && y < frame.height;
  if (!op || typeof op !== 'object' || Array.isArray(op)) return null;
  const result = { ...op };
  if ('x' in op || 'y' in op) {
    if (!inside(op.x, op.y)) return null;
    result.x = px(op.x);
    result.y = py(op.y);
  }
  if (op.action === 'drag') {
    if (!inside(op.to_x, op.to_y)) return null;
    result.to_x = px(op.to_x);
    result.to_y = py(op.to_y);
  } else if (op.action === 'scroll') {
    if ('dx' in op) {
      if (!Number.isSafeInteger(op.dx) || !inside(op.x - op.dx, op.y)) return null;
      result.dx = px(op.x) - px(op.x - op.dx);
    } else {
      if (!Number.isSafeInteger(op.dy) || !inside(op.x, op.y - op.dy)) return null;
      result.dy = py(op.y) - py(op.y - op.dy);
    }
  }
  return validateAction(result) ? result : null;
}

function planFor(frame, actions) {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 6) return null;
  const plan = actions.map(op => physical(frame, op));
  for (const [i, op] of plan.entries()) {
    if (!op || (i && !['type', 'hotkey', 'key'].includes(op.action))) return null;
    if (i + 1 === plan.length) continue;
    // 只有单击聚焦、编辑和光标移动能与下一步共用同一焦点。
    if (!['click', 'type', 'hotkey', 'key'].includes(op.action) ||
        (op.action === 'hotkey' && op.keys.join('+') === 'CTRL+F') ||
        (op.action === 'key' && ['ENTER', 'TAB', 'ESC', 'HOME', 'BACK'].includes(op.key))) return null;
  }
  return plan;
}

function covered(op, rects) {
  if (!('x' in op)) return false;
  const x2 = op.to_x ?? (op.x - (op.dx || 0)), y2 = op.to_y ?? (op.y - (op.dy || 0));
  return rects?.some(r => Math.max(op.x, x2) >= r.left && Math.min(op.x, x2) < r.right &&
    Math.max(op.y, y2) >= r.top && Math.min(op.y, y2) < r.bottom);
}

// 复核指针落点附近的像素。时钟、视频、广告等远离落点的变化不阻止操作。
function targetStable(frame, sample, op) {
  if (!sameWindow(frame, sample) || !frame.samples || !sample.samples) return false;
  const point = Number.isInteger(op.x);
  const x = point ? Math.floor(op.x * 300 / frame.w) : 0;
  const y = point ? Math.floor(op.y * 200 / frame.h) : 0;
  const radius = point ? 5 : 300;
  let count = 0, changed = 0;
  for (let j = Math.max(0, y - radius); j <= Math.min(199, y + radius); j++) {
    for (let i = Math.max(0, x - radius); i <= Math.min(299, x + radius); i++) {
      const k = 300 * j + i;
      const a = frame.samples[k], b = sample.samples[k];
      if (!a || !b) continue;
      count++;
      if (Math.abs(a - b) > 36) changed++;
    }
  }
  return count >= 12 && changed <= count * (point ? 0.19 : 0.08);
}

function failure(code, error) {
  return { ok: false, code, error, action_sent: false };
}

function createVision(io) {
  let active;
  function clear(sid) {
    if (!active || (sid && active.sid !== sid)) return;
    clearTimeout(active.timer);
    clearTimeout(active.expire);
    active.controller.abort();
    active = undefined;
  }
  function stage(frame, state, sid, port, opts) {
    clear();
    const id = randomBytes(10).toString('hex');
    const { image, ...view } = frame;
    const controller = new AbortController();
    const job = active = { id, sid, state, port, host: opts.host, view, controller, at: Date.now() };
    job.expire = setTimeout(() => { if (active === job) clear(); }, 30000);
    job.expire.unref?.();
    // 与模型推理重叠。仅保留最新小图，一次至多一个 HDC 读取，空闲后停止。
    let count = 0;
    const tick = async () => {
      if (active !== job || job.claimed || Date.now() - job.at > 3500) return;
      const start = Date.now();
      const next = job.pending = Promise.resolve().then(() => io.sampleScreen(port, {
        ...opts, signal: controller.signal,
      })).catch(() => null);
      const sample = await next;
      if (active !== job) return;
      job.pending = null;
      job.sample = sample;
      job.sampleAt = Date.now();
      job.samplingMs = job.sampleAt - start;
      if (sample?.ok && !sameWindow(view, sample)) job.switched = true;
      if (!sample?.ok || job.switched || job.claimed || ++count >= 3) return;
      job.timer = setTimeout(tick, 100);
      job.timer.unref?.();
    };
    job.timer = setTimeout(tick, 120);
    job.timer.unref?.();
    return { ok: true, frameId: id, width: frame.width, height: frame.height,
      image: { mediaType: 'image/jpeg', data: image.toString('base64'), width: frame.width, height: frame.height } };
  }

  async function run(port, opts, p, state, lease, blocked) {
    const { sid } = lease;
    const signal = lease.controller.signal;
    const started = Date.now();
    const timing = lease.times = {};
    const job = active;
    const scoped = job && job.state === state && job.sid === sid && job.port === port &&
      job.host === opts.host && job.id === p.frameId && Date.now() - job.at < 30000;
    const stale = () => failure('stale_frame', '请使用最新图片的 frameId，不能复用旧坐标。');
    const options = { ...opts, signal };
    async function capture(region, expected) {
      signal.throwIfAborted();
      const begin = Date.now();
      const frame = await io.captureScreen(port, { ...options, region, window: expected?.window });
      signal.throwIfAborted();
      timing.capture_ms = Date.now() - begin;
      if (!frame?.ok) return failure(frame?.code || 'screen_unavailable', '当前窗口无法安全截图，请使用 device_observe。');
      if (expected && !sameWindow(expected, frame)) return failure('window_changed', '窗口已变化，请重新观察。');
      state.needsObservation = false;
      return stage(frame, state, sid, port, opts);
    }
    if (p.action === 'screen') {
      if (p.wait_ms !== undefined) {
        if (!Number.isSafeInteger(p.wait_ms) || p.wait_ms < 0 || p.wait_ms > 3000) {
          return failure('invalid_wait', '等待范围为 0–3000 毫秒。');
        }
        if (p.wait_ms) await wait(p.wait_ms, undefined, { signal });
      }
      if (p.region !== undefined || p.frameId !== undefined) {
        if (!scoped || job.switched) return stale();
        const region = regionOf(job.view, p.region);
        if (!region) return failure('invalid_region', '放大区域超出图片范围。');
        clear();
        return capture(region, job.view);
      }
      clear();
      return capture();
    }
    if (!scoped) return stale();
    const frame = job.view;
    const plan = planFor(frame, p.actions);
    if (!plan) return failure('invalid_plan', '请一次提交 1–6 个同焦点动作，只能在首步定位，切换焦点后重新观察。');
    job.claimed = true;
    clearTimeout(job.timer);
    const pending = job.pending;
    try {
      if (pending) await pending;
      signal.throwIfAborted();
      const prefetch = job.sample && Date.now() - job.sampleAt <= 400;
      const current = prefetch ? job.sample : await io.sampleScreen(port, options);
      signal.throwIfAborted();
      timing.overlap_sample_ms = prefetch ? job.samplingMs : 0;
      timing.checked_ms = Date.now() - started;
      if (job.switched || !sameWindow(frame, current)) return failure('window_changed', '前台已变化，未执行。');
      if (covered(plan[0], frame.ballRects)) return failure('floating_blocked', '目标被浮层遮挡，未执行。');
      if (!targetStable(frame, current, plan[0])) return failure('target_changed', '目标画面已变，未执行。请看新截图。');
    } finally {
      if (active === job) clear();
    }
    const key = createHash('sha256').update(JSON.stringify([frame.geometry, plan])).digest('hex');
    const prev = state.lastVisual;
    if (prev?.key === key && Date.now() - prev.at < 8000 &&
        (prev.uncertain || (plan.some(op => op.action === 'type' || op.key === 'ENTER') &&
          targetStable(prev.frame, frame, {})))) {
      return failure('repeat_blocked', '相同输入已经派发，不能在相同画面重复输入或提交。');
    }
    let executed = 0, reason;
    const attempt = { key, at: Date.now(), frame, uncertain: true };
    const dispatch = () => { lease.sent = true; state.lastVisual = attempt; };
    for (const op of plan) {
      signal.throwIfAborted();
      if (Date.now() - started > 10000) { reason = 'expired'; break; }
      const focus = await io.focusScreen(port, { ...options, window: frame.window });
      signal.throwIfAborted();
      if (!sameWindow(frame, focus)) { reason = 'window_changed'; break; }
      if ('x' in op && focus.keyboard !== frame.keyboard) { reason = 'viewport_changed'; break; }
      if (covered(op, focus.ballRects)) {
        const r = focus.ballRects.find(rect => covered(op, [rect]));
        blocked({ contains: () => true }, r.left, r.top);
        reason = 'floating_blocked';
        break;
      }
      const result = await performAction(io, port, { ...options, onDispatch: dispatch }, op);
      signal.throwIfAborted();
      if (!result?.ok) { reason = 'input_unknown'; break; }
      dispatch();
      executed++;
      timing['step_' + executed] = Date.now() - started;
    }
    attempt.uncertain = executed !== plan.length;
    const receipt = { ok: true, executed, total: plan.length, action_sent: lease.sent, reason };
    if (reason || !executed) return receipt;
    await wait(120, undefined, { signal });
    const after = await capture(undefined, frame);
    if (!after.ok) return { ...receipt, reason: after.code };
    return { ...after, ...receipt };
  }
  return { run, clear };
}

module.exports = { createVision };
