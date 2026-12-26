/** 真宿主、真工具转发、临时文件桥。只模拟会话、模型和设备，不接入真机。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import companion from '../hostcore/app/dshm-companion.cjs';
import control from '../hostcore/app/dshm-computer-control.cjs';
import { earlyApp, followPlan, sampleDelay, speechKind } from '../hostcore/app/dshm-interaction.cjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshm-interaction-'));
const home = path.join(root, 'dsh', 'home');
const write = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj));
Object.assign(process.env, { DSHM_ENTRY_MODULE: 'entry', DSHM_DEVICE_FORM: 'desktop', DSHM_HOME: home });
const routes = new Map();
const prompts = [], cancelled = [], commands = [], predictions = [];
let seq = 0, onEvent, beforeCreate, scene, simulate, modelOutput, modelDelay = 5;
const ctx = {
  webServer: { register: r => routes.set(r.path, r.handler) },
  on(type, fn) { if (type === 'session/event') onEvent = fn; },
  sessionController: {
    async create() {
      const sessionId = 's' + (++seq);
      if (beforeCreate) await beforeCreate();
      return { sessionId };
    },
    async prompt(request, signal) { prompts.push({ ...request, signal }); },
    cancel({ sessionId }) { cancelled.push(sessionId); },
  },
  llm: {
    async prepareCall(config, signal) {
      assert.deepEqual(config, { provider: 'local', model: 'fixture', maxTokens: 96 });
      return { config, async *stream(options) {
        assert.equal(options.signal, signal);
        assert.equal(options.tools, undefined);
        predictions.push(options);
        await sleep(modelDelay, undefined, { signal });
        yield { type: 'reasoning-delta', text: '' };
        yield { type: 'text-delta', text: modelOutput };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } };
    },
  },
};
const bridge = companion.registerCompanion(ctx, { home });
const { bridgeDir } = control.registerComputerControl(ctx, {
  home, companionGate: bridge.toolGate, interaction: bridge.interaction,
});
assert.equal(bridgeDir, path.join(root, 'computer-control'));
const settings = path.join(home, 'computer-control', 'settings.json');
fs.mkdirSync(path.dirname(settings), { recursive: true });
fs.mkdirSync(bridgeDir);
write(settings, { enabled: true, timeouts: { actionMs: 3000 } });
write(path.join(bridgeDir, 'token.json'), { token: 'simulated' });
const permission = granted => write(path.join(bridgeDir, 'status.json'), { permission: granted ? 'granted' : 'needs-grant' });
permission(true);

const server = http.createServer((req, res) => routes.get(req.url)(req, res));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = 'http://127.0.0.1:' + server.address().port;
write(path.join(home, 'host-ready.json'), { token: 'fixture', baseUrl });

async function post(url, body) {
  const res = await fetch(baseUrl + url, { method: 'POST', headers: {
    'x-dshm-token': 'fixture', 'content-type': 'application/json',
  }, body: JSON.stringify(body) });
  return res.json();
}
const command = (action, opts) => post('/dshm-companion/control', { action, ...opts });
const tool = (tool, args, origin) => post('/dshm-computer-control/tool', { tool, args, origin });
function event(type, data, id = bridge.status().sessionId) {
  onEvent({ header: { id } }, { type, data });
}
function origin(name) {
  const callId = 'c' + (++seq);
  event('tool/call', { name, callId });
  return { sessionId: bridge.status().sessionId, callId };
}
const invoke = (name, args) => tool(name, args, origin(name));
const watch = { include_screenshot: true, skip_window_layout: true };
const click = x => ({ target: { x, y: 600 } });
const drag = { from_target: { x: 5, y: 5 }, to: { x: 80, y: 5 }, duration_ms: 900 };
const inline = { anchor_text: '报告.pdf', when_text: '125%', page_button: '下一页' };
const zoom = '把文档预览缩放拖到125%，然后点击下一页';
function speech() {
  const body = { streamId: bridge.status().streamId, utterance: ++seq };
  return {
    start: () => command('speech-start', body),
    partial: (seq, text) => command('partial', { ...body, seq, text }),
    finish: text => command('ask', { ...body, mode: bridge.status().mode, text }),
  };
}
async function say(text) {
  const s = speech();
  assert.ok((await s.start()).ok);
  return s.finish(text);
}
async function until(fn) {
  for (let i = 0; i < 250 && !fn(); i++) await sleep(10);
  assert.ok(fn(), '未收到预期事件');
}
const execs = () => commands.filter(c => c.type === 'exec');
const launches = () => commands.filter(c => c.type === 'launch');
const line = (text, x, y = 30) => ({ text, x, y, width: 60, height: 20 });
function preview(value = '100%', page = 2, x = 900) {
  return [line('报告.pdf', 100), line(value, 240), line(page + '/12', 650), line('下一页', x)];
}
// 用 Node 24 去掉类型，直接运行仓库里的 ArkTS 命令消费和输入清理逻辑。
// 系统 Kit 只用内存替身。这里能检查操作顺序，不能代替 InputKit 真机验证。
async function checkNativeCancellation() {
  const source = fs.readFileSync(new URL('../entry/src/main/ets/computercontrol/ComputerControlService.ets', import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace('export class ComputerControlService', 'class ComputerControlService');
  const io = {
    listFileSync: fs.readdirSync, readTextSync: file => fs.readFileSync(file, 'utf8'),
    accessSync: fs.existsSync, unlinkSync: fs.unlinkSync,
  };
  const keys = new Proxy({}, { get: (_, key) => key });
  const create = new Function('fs', 'Button', 'KeyCode', 'hilog',
    stripTypeScriptTypes(source) + '\nreturn ComputerControlService.getInstance();');
  const service = create(io, { LEFT: 0 }, keys, { info() {}, warn() {} });
  const events = [];
  let ack;
  service.bridgeDir = fs.mkdtempSync(path.join(root, 'native-'));
  service.token = 'native-fixture';
  service.writeAck = (id, ok, data) => { ack = { id, ok, data }; };
  service.mouse = {
    moveTo: async () => events.push('move'), pressButton: async () => events.push('down'),
    releaseButton: async () => events.push('up'),
  };
  service.keyboard = {
    pressKey: async () => events.push('key-down'), releaseKey: async () => events.push('key-up'),
  };
  const send = (id, ops) => {
    write(path.join(service.bridgeDir, 'cmd-' + id + '.json'), { id, type: 'exec', token: service.token, args: { ops } });
    return service.consumeNextCommand();
  };
  const cancel = id => write(path.join(service.bridgeDir, 'cancel-' + id + '.json'), { cancel: true });
  const mouseDown = { op: 'button_down', button: 0 };
  const drag = send('drag', [{ op: 'key_down', key: 'enter' }, mouseDown, { op: 'sleep', ms: 1000 }, { op: 'move' }]);
  await until(() => events.includes('down'));
  cancel('drag');
  await drag;
  assert.equal(ack.data.code, 'interaction_cancelled');
  assert.deepEqual(events, ['key-down', 'down', 'up', 'key-up']);
  cancel('stale');
  await send('stale', [mouseDown]);
  assert.equal(ack.data.code, 'interaction_cancelled');
  assert.equal(events.length, 4);
  await send('error', [mouseDown, { op: 'bad' }]);
  assert.equal(ack.data.code, 'invalid_request');
  assert.deepEqual(events.slice(-2), ['down', 'up']);
  await send('hold', [mouseDown]);
  assert.equal(events.at(-1), 'down');
  const release = service.mouse.releaseButton;
  service.mouse.releaseButton = async () => { throw new Error('denied'); };
  await send('failed', [{ op: 'reset' }]);
  assert.equal(ack.data.code, 'release_failed');
  service.mouse.releaseButton = release;
  await send('retry', [{ op: 'reset' }]);
  assert.equal(ack.ok, true);
  assert.equal(events.at(-1), 'up');
  assert.equal(service.heldButtons.size + service.heldKeys.size, 0);
  console.log('OK  ArkTS 动作解释器中途取消、按下前取消、异常松键、释放失败和重试');
}

// 只去掉 ArkUI 视图声明。用假录音输入跑同一个悬浮条的状态机、转写和真实控制路由。
async function checkOverlay() {
  const logic = fs.readFileSync(new URL('../entry/src/main/ets/pages/CompanionOverlay.ets', import.meta.url), 'utf8')
    .split('  @Builder')[0].replace(/^import .*;$/gm, '')
    .replace(/@Entry\s+@Component\s+struct/, 'class').replaceAll('@State ', '') + '}';
  const cap = { on() {}, off() {}, async start() {}, async stop() {}, async release() {} };
  const mocks = {
    http: { RequestMethod: { POST: 'POST' } },
    LocalPrefs: class {}, ReadAloud: { sharedInstance: () => ({ stop() {} }) }, tintedMaterial() {},
    forceReleaseSystemSpeech() {}, HeadsetVoiceController: { sharedInstance: () => ({ isEnabled: () => false }) },
    SystemSpeechRecognizer: class {
      constructor(_, events) { this.events = events; }
      async start() {}
      async finish() { return this.text || ''; }
      cancel() {}
    },
    audio: new Proxy({ createAudioCapturer: async () => cap }, { get: (o, p) => o[p] || {} }),
  };
  const overlay = new Function(...Object.keys(mocks), stripTypeScriptTypes(logic) +
    '\nreturn new CompanionOverlay();')(...Object.values(mocks));
  overlay.origin = () => baseUrl;
  overlay.httpJson = (url, method, body) => post(url, JSON.parse(body));
  overlay.ensureMicPermission = async () => true;
  overlay.connected = true;
  beforeCreate = null;
  try {
    overlay.applyStatus(await command('mode', { mode: 'drive' }));
    if (!overlay.realtime) await overlay.toggleRealtime();
    await overlay.startTalk();
    const first = overlay.recognizer;
    first.events.onState('onEvent', 'code=1 begin');
    first.text = '看看当前屏幕';
    first.events.onTranscript('屏幕', first.text);
    await overlay.finishTalk();
    assert.equal(overlay.phase, 'thinking');
    await until(() => overlay.listening);
    const second = overlay.recognizer;
    assert.notEqual(first, second);
    first.events.onState('onEvent', 'code=1 late');
    assert.equal(overlay.speechStart, null);
    second.events.onState('onEvent', 'code=1 begin');
    await until(() => overlay.paused);
    assert.equal(bridge.status().paused, true);
    second.text = '改成看下一个窗口';
    await overlay.finishTalk();
    assert.equal(bridge.status().userText, second.text);
    await overlay.stopTurn();
    assert.equal(overlay.phase, 'stopped');
    assert.equal(overlay.listening, false);
    console.log('OK  悬浮条执行期间自动收音、旧 ASR 隔离、VAD 暂停、纠偏和停止');
  } finally {
    overlay.stopTimers();
    overlay.cancelRecording();
  }
}

let version = 1;
const frames = new Map();
function display(lines) { version++; scene = lines; }
function setup(handler) {
  commands.length = 0;
  simulate = handler;
  display(preview());
}
function respond(q, data, error) {
  write(path.join(bridgeDir, 'ack-' + q.id + '.json'), { id: q.id, ok: !error, data, error });
}
const seen = new Set();
const timer = setInterval(() => {
  for (const file of fs.readdirSync(bridgeDir)) {
    if (!/^cmd-.*\.json$/.test(file) || seen.has(file)) continue;
    seen.add(file);
    const q = JSON.parse(fs.readFileSync(path.join(bridgeDir, file), 'utf8'));
    commands.push(q);
    if (simulate?.(q) === false) continue;
    const dim = { width: 1280, height: 720 };
    const digest = { width: 2560, height: 1440, hash: String(version) };
    if (q.type === 'screenshot') {
      const picture = path.join(root, 'shot-' + q.id + '.jpeg');
      fs.writeFileSync(picture, 'mock');
      frames.set(picture, scene);
      respond(q, { ...dim, display_width: 2560, display_height: 1440, path: picture, digest: q.args.digest ? digest : undefined });
    } else if (q.type === 'ocr_locate') {
      respond(q, { ...dim, lines: frames.get(q.args.imagePath) });
    } else respond(q, q.type === 'screen_digest' ? digest : {});
  }
}, 3);

async function checkVerifyCadence() {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(n => sampleDelay(n, false)), [80, 140, 200, 260, 320, 320]);
  assert.equal(sampleDelay(2, true, 40), 80);
  assert.equal(sampleDelay(2, true, 240), 24);
  const verify = (x, ms) => tool('computer_click', { ...click(x), verify_change: true, verify_timeout_ms: ms });
  const digestCount = () => commands.filter(q => q.type === 'screen_digest').length;

  setup();
  const idle = (await verify(701, 560)).data.verification;
  assert.equal(idle.reason, 'timeout_no_change');
  assert.ok(idle.polls > 0 && idle.polls <= 3, '无变化时应退避，截止时间不补拍');
  assert.equal(digestCount(), 1 + idle.polls);
  assert.equal(commands.some(q => q.type === 'screenshot'), false);

  setup(q => {
    if (q.type === 'exec') display(preview('125%'));
    if (q.type === 'screen_digest' && digestCount() === 3) {
      respond(q, {}, { code: 'screenshot_unavailable', message: 'missing frame' });
      return false;
    }
  });
  const gap = (await verify(702, 560)).data.verification;
  assert.equal(gap.last_error, 'missing frame');
  assert.equal(gap.stable, false, '缺帧前的停留时间不能计入连续稳定时间');
  assert.equal(gap.timed_out, true);

  // 基线有回执，动作后的摘要永不回执。验证不能另等桥的 5 秒默认超时。
  const stall = q => q.type === 'screen_digest' && execs().length ? false : undefined;
  setup(stall);
  const lost = (await verify(703, 300)).data.verification;
  assert.ok(lost.wait_ms < 750 && lost.timed_out && !lost.changed && !lost.stable);
  assert.equal(digestCount(), 2);
  assert.ok(lost.last_error);

  setup(stall);
  const pending = verify(704, 2000);
  await until(() => digestCount() === 2);
  assert.ok((await tool('computer_stop')).ok);
  const cancelled = await pending;
  assert.equal(cancelled.code, 'interaction_cancelled');
  assert.equal(cancelled.action_sent, true);
  await sleep(150);
  assert.equal(digestCount(), 2, '取消后不能后台补拍');
  assert.ok(!fs.readdirSync(bridgeDir).some(name => name.startsWith('cmd-')));
  console.log('OK  原生验证按帧耗时退避、缺帧重计稳定时间、失联限时、取消即停');
}

try {
  await checkNativeCancellation();
  for (const phrase of ['不要打开微信', '打开微信支付', '如果打开微信', '打开微信还是QQ', '怎么打开设置', '打开 https://example.org']) {
    assert.equal(earlyApp(phrase), '');
  }
  assert.equal(earlyApp('帮我打开微信，然后'), '微信');
  assert.equal(speechKind('嗯。'), 'resume');
  assert.equal(speechKind('等一下，改成150%'), 'ask');
  for (const text of ['不要' + zoom, zoom + '吗', '发送消息', '下一页', zoom + '并确认支付']) {
    assert.equal(followPlan(text, 'computer_drag', { ...drag, follow_up: inline }), null);
  }

  setup(q => { if (q.type === 'exec') display(preview()); });
  assert.ok((await tool('computer_get_state', watch)).ok);
  const first = await tool('computer_click', { ...click(1200), verify_change: true });
  assert.deepEqual(first.data.verification.region, { x: 0, y: 21, width: 2560, height: 1412 });
  assert.equal(first.data.verification.reason, 'changed_and_stable');
  assert.ok(first.data.verification.wait_ms >= 380, '首帧 80ms 后至少连续稳定 300ms');
  assert.deepEqual(execs()[0].args.ops[0], { op: 'move', x: 2400, y: 1200 });
  commands.length = 0;
  const race = await Promise.all([1, 2, 3].map(() => tool('computer_click', click(200))));
  assert.equal(race.filter(r => r.code === 'control_busy').length, 2);
  assert.equal(execs().length, 1);
  await tool('computer_get_state', watch);
  assert.ok((await tool('computer_click', click(200))).ok);
  await tool('computer_get_state', watch);
  assert.equal((await tool('computer_click', click(200))).code, 'repeat_action_denied');
  await checkVerifyCadence();

  let running;
  setup(q => { if (q.type === 'exec') { running = q; return false; } });
  const batch = tool('computer_actions', { actions: [310, 320].map(x => ({ kind: 'click', ...click(x) })) });
  await until(() => running);
  await command('mode', { mode: 'guide' });
  respond(running, {});
  const blocked = await batch;
  assert.equal(blocked.code, 'companion_readonly');
  assert.ok(blocked.action_sent);
  assert.equal(execs().length, 1);
  for (const key of ['app_ref', 'app', 'target_app', 'app_id', 'bundle_id']) {
    assert.equal((await tool('computer_get_state', { [key]: 'com.example.mock' })).code, 'companion_readonly');
  }
  assert.equal(launches().length, 0);
  console.log('OK  单一输入、跨截图去重、两倍缩放、逐步门禁、观察工具隐式启动');

  setup();
  await command('realtime', { enabled: true });
  const s0 = speech();
  await s0.start();
  await s0.partial(1, '打开微信');
  await s0.partial(2, '打开微信然后');
  await sleep(380);
  assert.equal(launches().length, 0);
  await command('mode', { mode: 'drive' });
  assert.equal((await s0.finish('打开微信')).code, 'stale_speech');
  const revised = speech();
  await revised.start();
  await revised.partial(1, '打开微信');
  await revised.partial(2, '打开微信然后');
  await revised.partial(3, '不要打开微信');
  assert.equal((await revised.partial(2, '打开微信')).code, 'stale_speech');
  await sleep(380);
  assert.equal(launches().length, 0);
  await revised.finish('停止');
  const s = speech();
  await s.start();
  await s.partial(1, '打开微信');
  await s.partial(2, '打开微信然后');
  await until(() => launches().length);
  await s.partial(3, '打开微信然后看');
  assert.equal(launches()[0].args.bundleName, 'com.tencent.wechat.pc');
  assert.equal(prompts.length, 0);
  assert.ok((await s.finish('打开微信然后看一下')).ok);
  assert.equal(launches().length, 1);
  assert.match(prompts[0].content[0].text, /提前尝试启动微信/);
  const duplicate = await invoke('computer_get_state', { app_ref: { name: '微信' }, ...watch });
  assert.ok(duplicate.data.launch_skipped);
  assert.equal(launches().length, 1);
  assert.equal((await s.finish('打开微信')).code, 'stale_speech');
  console.log('OK  转写稳定、改口、只读不启动、提前启动一次、最终指令去重');

  // 保留实际插件的 HTTP、AbortSignal 和工具实现。只替换开发仓未安装的 defineTool 注册函数。
  const source = fs.readFileSync(new URL('../hostcore/plugins/dshm-computer-control-tools/lib/index.js', import.meta.url), 'utf8')
    .replace("import { defineTool } from '@deepseek-ai/dsh-tools';", 'const defineTool = spec => spec;');
  const plugin = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const registered = new Map();
  plugin.apply({ tools: { register: r => registered.set(r.name, r) } });
  async function runPlugin(name, args, signal) {
    const { sessionId, callId } = origin(name);
    return registered.get(name).execute(args, { callId, agent: { session: { id: sessionId } }, signal });
  }
  setup();
  event('step/start', {});
  const observed = await runPlugin('computer_get_state', watch);
  assert.ok(observed.ok, observed.text);
  assert.equal((await invoke('computer_click', click(123))).code, 'interaction_rejected');
  event('step/start', {});
  const reused = origin('computer_request_access');
  assert.ok((await tool('computer_request_access', {}, reused)).ok);
  assert.equal((await tool('computer_request_access', {}, reused)).code, 'interaction_rejected');
  assert.equal((await tool('computer_click', { ...click(40), origin: reused })).code, 'interaction_rejected');
  display(preview('110%'));
  assert.equal((await invoke('computer_click', click(40))).code, 'stale_frame');
  assert.equal(execs().length, 0);
  event('turn/end', { reason: { kind: 'completed' } }, 'unrelated');
  assert.ok((await say('嗯')).ok);
  assert.ok((await say('进度怎么样了')).ok);
  assert.equal(prompts.length, 1);
  assert.ok((await say('等等')).paused);
  assert.equal((await invoke('computer_click', click(41))).code, 'interaction_rejected');
  assert.equal((await say('继续')).paused, false);
  event('step/start', {});
  assert.equal((await invoke('computer_click', click(42))).code, 'fresh_frame_required');

  running = null;
  setup(q => { if (q.type === 'exec') { running = q; return false; } });
  await invoke('computer_get_state', watch);
  event('step/start', {});
  const old = bridge.status().sessionId;
  const oldCall = origin('computer_click');
  const dragging = invoke('computer_drag', drag);
  await until(() => running);
  const correction = speech();
  assert.ok((await correction.start()).paused);
  assert.ok(fs.existsSync(path.join(bridgeDir, 'cancel-' + running.id + '.json')));
  respond(running, {}, { code: 'interaction_cancelled', message: 'released' });
  const interrupted = await dragging;
  assert.equal(interrupted.code, 'interaction_cancelled');
  assert.ok(interrupted.action_sent);
  assert.ok((await correction.finish('等一下，改成150%')).ok);
  assert.ok(prompts[0].signal.aborted);
  assert.ok(cancelled.includes(old));
  assert.notEqual(old, bridge.status().sessionId);
  event('turn/end', { reason: { kind: 'completed' } }, old);
  assert.equal(bridge.status().phase, 'thinking');
  assert.match(prompts.at(-1).content[0].text, /结果待重新观察/);
  assert.equal((await tool('computer_click', click(50), oldCall)).code, 'interaction_rejected');

  running = null;
  await invoke('computer_get_state', watch);
  const abort = new AbortController();
  const request = runPlugin('computer_drag', drag, abort.signal);
  await until(() => running);
  abort.abort();
  assert.equal((await request).ok, false);
  await until(() => fs.existsSync(path.join(bridgeDir, 'cancel-' + running.id + '.json')));
  respond(running, {}, { code: 'interaction_cancelled' });
  await until(() => !fs.existsSync(path.join(bridgeDir, 'cmd-' + running.id + '.json')));
  console.log('OK  工具归属、旧画面、暂停与恢复、进度、插话取消、旧会话回执、HTTP 中止');

  await say(zoom);
  event('request/context', { provider: 'local', model: 'fixture' });
  async function attempt(follow, next, duration = 900) {
    setup(q => {
      if (q.type === 'exec') display(execs().length === 1 ? next : preview('125%', 3));
    });
    assert.ok((await invoke('computer_get_state', watch)).ok);
    const r = await invoke('computer_drag', { ...drag, duration_ms: duration, follow_up: follow });
    assert.ok(r.ok, JSON.stringify(r));
    return r.data.follow_up;
  }
  assert.equal((await attempt(inline, preview('125%'), 120)).status, 'page_verified');
  assert.equal(execs().length, 2);
  assert.equal(predictions.length, 0);
  assert.equal(commands.filter(q => q.type === 'ocr_locate').length, 3);
  assert.deepEqual(execs()[1].args.ops[0], { op: 'move', x: 1860, y: 80 });
  assert.equal((await attempt(inline, preview('115%'))).status, 'condition_missed');
  assert.equal(execs().length, 1);
  assert.equal((await attempt(inline, preview('125%', 2, 970))).status, 'target_changed');
  assert.equal((await attempt(inline, [...preview('125%'), line('下一页', 800)])).status, 'target_changed');
  assert.equal((await attempt(inline, [...preview('125%'), line('授权', 800)])).status, 'observation_required');
  assert.equal(predictions.length, 0);
  const hint = { anchor_text: inline.anchor_text };
  modelOutput = JSON.stringify({ when_text: '125%', page_button: '下一页' });
  assert.equal((await attempt(hint, preview('125%'))).status, 'page_verified');
  assert.equal(predictions.length, 1);
  modelOutput = '{"when_text":"125%","page_button":"删除"}';
  assert.equal((await attempt(hint, preview('125%'))).status, 'prediction_missed');
  assert.equal(execs().length, 1);
  modelDelay = 9000;
  assert.equal((await attempt(hint, preview('125%'))).status, 'prediction_missed');
  assert.equal(execs().length, 1);
  assert.ok(predictions.at(-1).signal.aborted);
  console.log('OK  短条件、长动作单路预测、同帧 OCR、页码复核、弹窗/重名/位移/超时退出');

  assert.ok((await say('等等')).paused);
  assert.ok((await say('嗯')).paused);
  assert.ok((await say('进度如何')).paused);
  assert.equal((await say('继续')).paused, false);

  modelDelay = 5;
  await say('等待文档加载完成，然后点击下一页');
  event('request/context', { provider: 'local', model: 'fixture' });
  modelOutput = JSON.stringify({ when_text: '加载完成', page_button: '下一页' });
  setup(q => {
    if (q.type === 'screen_digest' && commands.filter(c => c.type === 'screen_digest').length === 2) {
      display(preview('加载完成'));
    }
    if (q.type === 'exec') display(preview('加载完成', 3));
  });
  display(preview('加载中'));
  await invoke('computer_get_state', watch);
  const waited = await invoke('computer_wait', { timeout_ms: 2000, follow_up: hint });
  assert.equal(waited.data?.follow_up.status, 'page_verified', JSON.stringify(waited));
  assert.equal(execs().length, 1);
  assert.equal(predictions.length, 4);
  await say(zoom);
  setup(q => { if (q.type === 'exec') display(preview('125%', execs().length === 1 ? 2 : 3)); });
  await invoke('computer_get_state', watch);
  const short = await invoke('computer_click', { ...click(98), follow_up: inline });
  assert.equal(short.data?.follow_up.status, 'page_verified', JSON.stringify(short));
  assert.equal(predictions.length, 4);
  assert.equal(execs().length, 2);
  console.log('OK  明确暂停期间语气词不解锁、加载并行预测、短点击只跑本地条件');

  await say('向下滚动找到报价单');
  setup(q => { if (q.type === 'exec') display([line('报价单', 20)]); });
  await invoke('computer_get_state', watch);
  const scroll = { kind: 'scroll', target: { x: 300, y: 250 }, scroll_direction: 'down' };
  const search = await invoke('computer_actions', {
    actions: [scroll, scroll, scroll], follow_up: { until_text: '报价单' },
  });
  assert.equal(search.data?.stopped_reason, 'found', JSON.stringify(search));
  assert.equal(execs().length, 1);
  await invoke('computer_get_state', watch);
  assert.equal((await invoke('computer_scroll', { ...scroll, follow_up: { until_text: '报价单' } })).data.action_sent, false);
  assert.equal(execs().length, 1);
  setup(q => { if (q.type === 'screen_digest') permission(false); });
  await invoke('computer_get_state', watch);
  assert.equal((await invoke('computer_click', click(572))).code, 'permission_needed');
  assert.equal(execs().length, 0);
  permission(true);
  running = null;
  setup(q => { if (q.type === 'exec') { running = q; return false; } });
  await invoke('computer_get_state', watch);
  const timedOut = await invoke('computer_drag', drag);
  assert.equal(timedOut.code, 'timeout');
  assert.equal(timedOut.action_sent, true);
  assert.ok(fs.existsSync(path.join(bridgeDir, 'cancel-' + running.id + '.json')));
  respond(running, {}); // 迟到的 ACK 既不能复用，也不能自动解锁。
  setup();
  await invoke('computer_get_state', watch);
  assert.equal((await invoke('computer_click', click(573))).code, 'input_state_unknown');
  assert.equal(execs().length, 0);
  assert.ok((await tool('computer_stop')).ok);
  assert.equal(execs()[0].args.ops[0].op, 'reset');
  await invoke('computer_get_state', watch);
  assert.ok((await invoke('computer_click', click(573))).ok);
  const journal = fs.readFileSync(path.join(home, 'computer-control', 'audit.jsonl'), 'utf8');
  assert.match(journal, /"source":"early"/);
  assert.match(journal, /"source":"follow_up"/);
  assert.doesNotMatch(journal, /报告\.pdf|打开微信|缩放|报价单|fixture/);
  console.log('OK  派发前撤权、失联锁定、迟到回执、清理后恢复、审计不记录正文');
  const prior = origin('computer_click');
  await command('close');
  assert.equal((await tool('computer_click', click(111), prior)).code, 'interaction_rejected');
  assert.ok((await tool('computer_get_state', watch)).ok);

  await command('mode', { mode: 'drive' });
  await command('realtime', { enabled: true });
  let unblock;
  beforeCreate = () => new Promise(resolve => { unblock = resolve; });
  const count = prompts.length;
  const delayed = say('创建慢会话');
  await until(() => unblock);
  await command('stop');
  unblock();
  await delayed;
  assert.equal(prompts.length, count);
  assert.equal(bridge.status().sessionId, '');
  console.log('OK  逐帧查找命中即停、退出归还控制、停止拦截迟到的会话创建');
  await checkOverlay();
} finally {
  bridge.dispose();
  clearInterval(timer);
  server.closeAllConnections();
  server.close();
  if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('dshm-interaction-')) {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
