// 真实截图/窗口协议解析，HDC 和图像编解码使用内存桩。不会连接设备或保存图像。
import assert from 'node:assert/strict';
import { createDeviceScreen } from '../hostcore/app/dshm-device-screen.cjs';

const app = 'demo0 0 315 21 1 102 0 120 0 [ 300 300 2000 1400 ] [ 0 0 ] [ 1 1 0.5 0.5 ]';
const ball = 'DshFloatingBall 0 112 30 1 102 0 122 0 [ 1600 1200 300 160 ] [ 0 0 ] [ 1 1 0.5 0.5 ]';
const mic = 'dshmdebug1 0 4112 244 1 102 0 121 0 [ 2677 1228 76 76 ] [ 0 0 ] [ 1 1 0.5 0.5 ]';
const table = [
  'SCBDesktop5 0 123 8 2001 1 0 2 0 [ 0 0 3000 2000 ] [ 0 0 ] [ 1 1 0.5 0.5 ]',
  'SCBGestureBack20 0 123 25 2111 1 0 4102 0 [ 0 0 3000 2000 ] [ 0 0 ] [ 1 1 0.5 0.5 ]',
  'SCBScreenLock14 0 123 19 2110 1 0 -1 0 [ 0 0 3000 2000 ] [ 0 0 ] [ 1 1 0.5 0.5 ]',
  app, ball, 'Focus window: 21',
].join('\r\n');
const detail = [
  'WindowName: demo0', 'DisplayId: 0', 'WinId: 21', 'Pid: 315', 'Type: 1', 'Mode: 102', 'Flag: 0',
  'IsVisible: true', 'isRSVisible: true', 'Focusable: true', 'isPrivacyMode: false',
  'WindowRect: [ 300, 300, 2000, 1400 ]', 'scaleX: 1', 'scaleY: 1', 'Offset: [ 0, 0 ]', 'ParentWindowId: 0',
].join('\n');
const scope = { bundle: 'demo.ui', onDispatch: () => assert.fail('读取不应登记为输入') };

function fixture() {
  const state = { table, detail, pid: '315', calls: [], images: [], encoded: '/9j/2Q==' };
  function sharp(bytes, options) {
    let raw = options.raw;
    let size = raw || state.size;
    const image = {
      metadata() { return { ...state.size, format: 'jpeg' }; },
      clone() { return sharp(bytes, options); },
      resize(width, height, opts) {
        if (opts.fit === 'fill') size = { width, height };
        else if (opts.fit === 'inside') assert.ok(Math.max(size.width, size.height) <= 1284);
        return this;
      },
      extract(box) { state.crop = box; size = box; return this; },
      removeAlpha() { return this; }, toColourspace() { return this; }, raw() { return this; },
      greyscale() { this.gray = true; return this; },
      jpeg() { this.jpegOutput = true; return this; },
      async toBuffer() {
        const { width, height } = size;
        if (this.jpegOutput) {
          state.images.push({ bytes, width, height });
          return { data: Buffer.from([255, 216, 1, 255, 217]), info: { width, height } };
        }
        const channels = this.gray ? 1 : 3;
        return { info: { width, height, channels }, data: Buffer.alloc(width * height * channels, 73) };
      },
    };
    return image;
  }
  const io = createDeviceScreen({ loadSharp: () => sharp, observe: async () => state.layout, async runShell(_port, cmd, opts) {
    state.calls.push(cmd);
    state.readMarkedAsWrite ||= !!opts.onDispatch;
    const capture = /snapshot_display -w (\d+) -h (\d+)/.exec(cmd);
    const out = [];
    if (capture) {
      state.size = { width: Number(capture[1]), height: Number(capture[2]) };
      state.onCapture?.();
      out.push('process: display 0, file type: jpeg, width: 3000, height: 2000',
        'DSHM_SAMPLE', state.encoded, 'DSHM_WINDOWS');
    }
    if (cmd.includes("'-a'")) out.push(state.table);
    if (cmd.includes('echo DSHM_DETAIL')) out.push('DSHM_DETAIL');
    if (cmd.includes("'-w ")) out.push(state.detail);
    if (cmd.includes('echo DSHM_PID')) out.push('DSHM_PID', state.pid);
    return { ok: true, output: out.join('\r\n') };
  } });
  return { state, ...io };
}

{
  const api = fixture();
  api.state.table += '\nsoftKeyboard1 0 13281 9 2105 102 0 3902 0 [ 0 0 3000 2000 ] [ 0 0 ] [ 1 1 0 0 ]';
  assert.equal((await api.focusScreen(5010, scope)).keyboard, true);
  assert.equal((await api.captureScreen(5010, scope)).code, 'screen_keyboard');
  api.state.layout = { ok: true, window: { id: '21', focused: true, bounds: '[300,300][2300,1250]' } };
  const screen = await api.captureScreen(5010, scope);
  assert.ok(screen.ok && screen.top + screen.spanY <= 1231);
}

{
  const api = fixture(), { state } = api;
  const frame = await api.captureScreen(5010, scope);
  assert.equal(frame.ok, true, frame.code);
  assert.equal(frame.bundle, 'demo.ui');
  assert.equal(frame.window, '21');
  assert.equal(frame.masked, true);
  assert.equal(frame.samples.length, 60000);
  assert.deepEqual([frame.w, frame.h], [3000, 2000]);
  assert.equal(frame.samples[300 * 40 + 40], 73);
  assert.equal(frame.samples[300 * 125 + 165], 0);
  assert.equal(frame.samples[300 * 10 + 10], 0);
  assert.deepEqual([frame.left, frame.top, frame.spanX, frame.spanY], [300, 300, 2000, 1400]);
  assert.deepEqual([frame.width, frame.height], [1280, 896]);
  assert.deepEqual(state.crop, { left: 192, top: 192, width: 1280, height: 896 });
  assert.ok(Buffer.isBuffer(frame.image));
  const { bytes, width } = state.images[0];
  assert.equal(bytes[0], 73);
  assert.equal(bytes[(640 * width + 896) * 3], 0, '成图中也要遮住悬浮球');
  assert.equal(state.readMarkedAsWrite, false);
  const cmds = state.calls.filter(c => c.includes('snapshot_display'));
  assert.equal(cmds.length, 1, '同次截图复用缩小采样，不再发第二次截图');
  assert.match(cmds[0], /umask 077; trap .*dshm_screen_[0-9a-f]{32}\.jpeg.*EXIT/);
  assert.match(cmds[0], /toybox rm -f .* && echo && echo DSHM_WINDOWS/);
  const count = state.calls.length;
  const now = await api.focusScreen(5010, { ...scope, window: frame.window });
  assert.equal(state.calls.length, count + 1);
  assert.equal(now.geometry, frame.geometry);
  assert.deepEqual(now.ballRects, frame.ballRects);
  assert.equal(now.image, undefined);
  const small = await api.sampleScreen(5010, scope);
  assert.equal(small.geometry, frame.geometry);
  assert.deepEqual(small.samples, frame.samples);
  assert.equal(small.image, undefined);
}
console.log('OK  同一张原图生成焦点窗口 JPEG 与小图，排除悬浮球，三种读取的几何一致');

{
  const api = fixture(), { state } = api;
  const opts = { ...scope, window: '21' };
  assert.equal((await api.captureScreen(5010, opts)).window, '21');
  assert.equal(state.calls.length, 2, '同窗回图合并窗口表与详情查询');
  state.table = table.replace(' 21 1 102 ', ' 22 1 102 ').replace('Focus window: 21', 'Focus window: 22');
  state.detail = detail.replace('WinId: 21', 'WinId: 22');
  assert.equal((await api.captureScreen(5010, opts)).window, '22');
  assert.equal(state.calls.length, 5, '导航后重新查询新窗口详情');
  assert.ok(state.calls[3].includes("'-w 22'"));
  assert.equal((await api.focusScreen(5010, opts)).ok, false);
  const region = { left: 400, top: 500, right: 800, bottom: 900 };
  assert.equal((await api.captureScreen(5010, { ...opts, region })).ok, false);
  assert.equal(state.images.length, 2);
}
console.log('OK  同窗口回图少一次往返，切窗后可看全图，旧局部坐标失效');

{
  const api = fixture();
  api.state.table = table.replace('300 300 2000 1400', '300 300 50 50');
  const frame = await api.captureScreen(5010, scope);
  assert.ok(frame.ok && frame.image);
  assert.equal(frame.samples, undefined);
  assert.equal((await api.sampleScreen(5010, scope)).code, 'screen_region');
}
console.log('OK  小窗口摘要不足不妨碍正常截图');

{
  const api = fixture();
  const region = { left: 400, top: 500, right: 800, bottom: 900 };
  const frame = await api.captureScreen(5010, { ...scope, region });
  assert.equal(frame.ok, true, frame.code);
  assert.deepEqual([frame.left, frame.top, frame.spanX, frame.spanY], [400, 500, 400, 400]);
  assert.deepEqual([frame.width, frame.height], [400, 400]);
  assert.equal(api.state.images[0].bytes[0], 73, '区域以外的球不应涂到区域内');
  assert.ok(api.state.calls.some(c => c.includes('snapshot_display -w 3000 -h 2000')));
  for (const patch of [{ left: 25 }, { right: 2500 }, { bottom: NaN }, { right: 400 }, { top: '500' }]) {
    const result = await api.captureScreen(5010, { region: { ...region, ...patch } });
    assert.equal(result.ok, false);
  }
  assert.equal(api.state.calls.filter(c => c.includes('snapshot_display')).length, 1);
}
console.log('OK  局部放大使用物理坐标，越界或无效区域不截屏');

{
  const api = fixture();
  api.state.table = table.replace('300 300 2000 1400', '0 78 3000 1793') + '\n' + mic;
  api.state.detail = detail.replace('300, 300, 2000, 1400', '0, 78, 3000, 1793');
  const current = await api.focusScreen(5010, scope);
  assert.ok(current.ballRects.some(r => r.left === 2677 && r.top === 1228 && r.right === 2753 && r.bottom === 1304));
  const shot = await api.captureScreen(5010, scope);
  assert.equal(shot.ok, true, shot.code);
  assert.equal(shot.samples[126 * 300 + 270], 0);
  api.state.table = api.state.table.replace('Focus window: 21', 'Focus window: 244');
  assert.equal((await api.focusScreen(5010)).ok, false);
}
console.log('OK  语音小窗作为遮挡区域，不能作为操控目标');

{
  // GEM-W00 的全屏窗口，系统底部的矩形超出显示边界一个像素。
  const api = fixture();
  const top = 'SCBGestureBar55 0 9975 65 2109 1 0 819 0 [ 0 0 3000 17 ] [ 0 0 ] [ 1 1 0.5 0.5 ]';
  const bottom = 'SCBSmartDockMask6 0 9975 11 2116 1 0 901 0 [ 0 1990 3000 11 ] [ 0 0 ] [ 1 1 0.5 0.5 ]';
  api.state.table = table.replace('300 300 2000 1400', '0 0 3000 2000') + '\n' + top;
  api.state.detail = detail.replace('300, 300, 2000, 1400', '0, 0, 3000, 2000');
  api.state.onCapture = () => {
    api.state.table = api.state.table.replace(top, bottom) +
      '\nUnknownOverlay 0 212 200 1234 102 0 900 0 [ 900 900 200 100 ] [ 0 0 ] [ 1 1 0.5 0.5 ]';
  };
  const result = await api.captureScreen(5010, scope);
  assert.equal(result.ok, true, result.code);
  const { bytes, width, height } = api.state.images[0];
  const pixel = (x, y) => bytes[3 * (width * y + x)];
  assert.equal(pixel(25, 1), 0);
  assert.equal(pixel(25, height - 2), 0);
  assert.equal(pixel(428, 405), 0);
  assert.equal(pixel(25, 25), 73);
  assert.equal(pixel(550, 405), 73);
  assert.equal(result.ballRects.length, 1, '普通遮罩不参与悬浮球避让');
  assert.equal(result.samples[95 * 300 + 100], 0);
  assert.equal(api.state.calls.filter(c => c.includes('snapshot_display')).length, 1);
}
console.log('OK  全屏手势条、Dock 及未知上层区域仅局部遮挡，截图前后出现都能取图');

{
  const api = fixture();
  api.state.table = table.replace('demo0', 'Popup').replace(' 21 1 102 0 ', ' 21 1001 102 1 ');
  api.state.pid = '315 316';
  api.state.detail = 'WinId: 21\nPid: 315\nisPrivacyMode: false\nParentWindowId: 11';
  assert.ok((await api.captureScreen(5010, scope)).ok, '普通弹窗和非关键详情缺失不影响取图');
  api.state.table = table + '\n' + app.replace('demo0', 'Popup').replace(' 21 ', ' 22 ').replace(' 120 ', ' 121 ');
  assert.ok((await api.captureScreen(5010, scope)).ok, '同应用弹窗可见');
  api.state.table = table.replace(app, app.replace('[ 1 1 0.5 0.5 ]', '[ 0.9 1 0.5 0.5 ]'));
  const shot = await api.captureScreen(5010, scope);
  assert.ok(shot.ok);
  assert.ok(shot.left >= 400 && shot.left + shot.spanX <= 2200 && shot.spanX >= 1798,
    '缩放后以 JPEG 像素向内取整，裁剪不可带入窗外内容');
}
console.log('OK  多进程、同应用弹窗、缩放和详情附加字段不再拦截');

for (const mutate of [
  s => { s.pid = '316'; },
  s => { s.table = table.replace('Focus window: 21', 'Focus window: 19'); },
  s => { s.table = table.replace('SCBScreenLock14 0 123 19 2110 1 0 -1', 'SCBScreenLock14 0 123 19 2110 1 0 800'); },
  s => { s.table = table.replace('demo0', 'PasswordInput'); },
  s => { s.detail = detail.replace('isPrivacyMode: false', 'isPrivacyMode: true'); },
  s => { s.detail = detail.replace('isPrivacyMode: false', ''); },
  s => { s.detail = detail.replace('WinId: 21', 'WinId: 18'); },
  s => { s.detail = detail.replace('Pid: 315', 'Pid: 500'); },
]) {
  const api = fixture();
  mutate(api.state);
  assert.equal((await api.focusScreen(5010, scope)).ok, false);
  assert.equal((await api.captureScreen(5010, scope)).ok, false);
  assert.equal(api.state.calls.some(c => c.includes('snapshot_display')), false);
  const late = fixture();
  late.state.onCapture = () => mutate(late.state);
  assert.equal((await late.captureScreen(5010, scope)).ok, false);
  assert.equal(late.state.images.length, 0);
}
console.log('OK  锁屏、隐私窗和窗口归属不符时不返回图像');

{
  const api = fixture();
  assert.equal((await api.captureScreen(5010, { bundle: "a'; echo bad" })).ok, false);
  assert.equal(api.state.calls.length, 0);
  api.state.encoded = 'invalid';
  const failed = await api.captureScreen(5010, scope);
  assert.deepEqual(failed, { ok: false, code: 'screen_image' });
  const controller = new AbortController();
  api.state.onCapture = () => controller.abort();
  const aborted = await api.captureScreen(5010, { ...scope, signal: controller.signal });
  assert.deepEqual(aborted, { ok: false, code: 'screen_cancelled' });
  assert.equal(api.state.images.length, 0);
}
console.log('OK  非法包名不会进入命令，图片损坏和取消时只返回固定错误');
