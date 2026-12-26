// 使用真实会话门禁、视觉帧管理及动作编码，替换设备传输。
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createDeviceFast } from '../hostcore/app/dshm-device-fast.cjs';

const click = { action: 'click', x: 140, y: 110 };
const all = { action: 'hotkey', keys: ['CTRL', 'A'] };
const type = { action: 'type', text: 'visual-test' };
const enter = { action: 'key', key: 'ENTER' };
const pixels = () => new Uint8Array(60000).fill(122);

async function scenario(test) {
  let listener, seq = 0;
  const sid = 'demo', log = [], writes = [], requests = [];
  const scene = { window: '24', geometry: '0,3000,2000,200,100,2200,1500', samples: pixels(), ballRects: [] };
  const view = () => ({ ok: true, ...scene, w: 3000, h: 2000 });
  const io = {
    createHdcSession: () => ({ close() {} }),
    diag: line => log.push(line),
    async captureScreen(_port, opts) {
      requests.push(opts.region);
      return { ...view(), image: Buffer.from('image-demo'), left: 200, top: 100,
        spanX: 2000, spanY: 1400, width: 1000, height: 700 };
    },
    async sampleScreen() { return scene.next ? scene.next() : view(); },
    async focusScreen() { return view(); },
    async runShell(_port, cmd, opts) {
      opts.signal.throwIfAborted();
      opts.onDispatch();
      writes.push(cmd);
      await scene.during?.();
      return { ok: true, output: scene.ack ?? 'No Error\n' };
    },
  };
  const fast = createDeviceFast({ on(_, fn) { listener = fn; } }, io);
  const emit = (type, data) => listener({ id: sid }, { type, data });
  const user = () => emit('user/message', { source: { kind: 'user', rpcId: 'ball-1' }, content: [] });
  const run = (action, p = {}) => {
    const callId = String(++seq);
    emit('tool/call', { callId, name: 'device_' + action });
    return fast.run(1200, { ...p, action, origin: { sessionId: sid, callId } }, {}, null,
      () => assert.fail('不得绕过视觉门禁'));
  };
  const screen = () => run('screen');
  const act = (frameId, ...actions) => run('actions', { frameId, actions });
  user();
  try {
    assert.equal((await fast.run(1200, { action: 'screen' }, {})).code, 'stale_call');
    await test({ screen, act, run, user, scene, fast, writes, requests, sid });
    assert.equal(fast.busy, false);
    assert.doesNotMatch(log.join('\n'), /visual-test|image-demo|aW1hZ2UtZGVtbw==/);
  } finally { fast.close(); }
}

await scenario(async ({ screen, act, run, requests, writes }) => {
  const first = await screen();
  assert.equal(first.image.data, Buffer.from('image-demo').toString('base64'));
  assert.equal(first.samples, undefined);
  const region = { left: 300, top: 130, right: 800, bottom: 340 };
  const zoom = await run('screen', { frameId: first.frameId, region });
  assert.deepEqual(requests[1], { left: 800, top: 360, right: 1800, bottom: 780 });
  assert.equal((await act(first.frameId, click)).code, 'stale_frame');
  const result = await act(zoom.frameId, click, all, type, enter);
  assert.equal(result.executed, 4);
  assert.ok(result.frameId && result.frameId !== first.frameId && result.frameId !== zoom.frameId);
  assert.deepEqual(writes, ['uitest uiInput click 481 321', 'uitest uiInput keyEvent 2072 2017',
    "uitest uiInput text 'visual-test'", 'uitest uiInput keyEvent 2054']);
  assert.equal((await act(zoom.frameId, click)).code, 'stale_frame');
  assert.equal((await act(result.frameId, click, all, type, enter)).code, 'repeat_blocked');
  assert.equal(writes.length, 4);
});
console.log('OK  真实会话归属、局部放大、物理坐标、四步顺序、动作后新图与重复提交拦截');

await scenario(async ({ screen, act, scene, writes }) => {
  const { frameId } = await screen();
  for (const plan of [[click, click], [enter, type], [click, { ...type, text: 'a;b' }],
    [{ ...click, x: 1000 }], [click, { ...all, keys: ['CTRL', 'F'] }, type],
    [{ action: 'scroll', x: 20, y: 80, dy: 99 }], Array(7).fill(type)]) {
    assert.equal((await act(frameId, ...plan)).code, 'invalid_plan');
  }
  scene.samples = pixels();
  for (let j = 24; j <= 40; j++) scene.samples.fill(240, j * 300 + 40, j * 300 + 56);
  assert.equal((await act(frameId, click)).code, 'target_changed');
  const fresh = await screen();
  scene.samples = pixels().fill(240);
  assert.equal((await act(fresh.frameId, click)).executed, 1, '远处像素变化不拦截落点');
  const before = await screen();
  scene.ballRects = [{ left: 476, top: 310, right: 510, bottom: 350 }];
  assert.equal((await act(before.frameId, click)).reason, 'floating_blocked');
  assert.equal(writes.length, 1);
});
console.log('OK  整组预检、越界、目标漂移、局部不变及浮层遮挡');

for (const mode of ['speech', 'steer', 'window', 'unknown']) {
  await scenario(async ({ screen, act, scene, user, fast, sid, writes }) => {
    const { frameId } = await screen();
    scene.during = () => {
      if (mode === 'speech') fast.holdSpeech(sid)();
      if (mode === 'steer') user();
      if (mode === 'window') scene.window = '25';
      if (mode === 'unknown') scene.ack = 'missing ack';
    };
    const result = await act(frameId, click, all, type, enter);
    assert.equal(result.action_sent, true);
    if (mode === 'window') assert.equal(result.reason, 'window_changed');
    else if (mode === 'unknown') assert.equal(result.reason, 'input_unknown');
    else assert.equal(result.code, 'interaction_cancelled');
    assert.equal(writes.length, 1);
    assert.equal((await act(frameId, click)).ok, false);
    assert.equal(writes.length, 1);
  });
}
await scenario(async ({ screen, act, scene, writes }) => {
  let samples = 0;
  scene.next = () => { samples++; return { ok: true, ...scene }; };
  const result = await screen();
  await wait(175);
  assert.equal(samples, 1);
  const updated = await act(result.frameId, click);
  assert.equal(updated.executed, 1);
  assert.equal(samples, 1, '复用模型思考期间预读的画面');
  assert.equal(writes.length, 1);
});
console.log('OK  插话、语音、切窗及异常回执均中止后续，模型推理期间预读可复用');
