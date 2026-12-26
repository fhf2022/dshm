// 内存对端。只替换套接字和密钥读取，测试真实的 HDC 分帧、调度与布局解析。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../hostcore/app/dshm-device-control.cjs', import.meta.url), 'utf8');
const require = createRequire(new URL('../hostcore/app/dshm-device-control.cjs', import.meta.url));
const sandbox = {
  module: { exports: {} }, AbortController, Buffer, clearTimeout, setTimeout,
  require(name) {
    if (name === 'node:net') return { connect: (_, ready) => new Peer(ready) };
    if (name === 'node:fs') return {
      readFileSync: file => 'BEGIN ' + (file.endsWith('public.pem') ? 'PUBLIC' : 'PRIVATE') + ' KEY',
    };
    return require(name);
  },
};
const wire = runInNewContext(source + '\n;({ makeFrame, decodeProtect, encodeHandshake, tlv, createDeviceScreen })', sandbox);
const hdc = sandbox.module.exports;
const commands = [];
{
  const raw = Buffer.alloc(60000, 56);
  const sharp = () => ({
    greyscale() { return this; }, raw() { return this; },
    toBuffer() { return { info: { width: 300, height: 200, channels: 1 }, data: raw }; },
  });
  let pid = '315', count = 0;
  const session = { async exec(_port, cmd) {
    count++;
    assert.match(cmd, /toybox pidof 'demo.ui'/);
    assert.match(cmd, /umask 077; trap .*dshm_screen_[0-9a-f]{32}\.jpeg/);
    const output = ['process: display 0, file type: jpeg, width: 3000, height: 2000',
      'DSHM_SAMPLE', '/9j/2Q==', 'DSHM_WINDOWS',
      'demo0 0 315 21 1 102 0 120 0 [ 300 300 2000 1400 ] [ 0 0 ] [ 1 1 0.5 0.5 ]',
      'DshFloatingBall 0 112 30 1 102 0 122 0 [ 1600 1200 300 160 ] [ 0 0 ] [ 1 1 0.5 0.5 ]',
      'Focus window: 21', 'DSHM_PID', pid].join('\r\n');
    return { ok: true, output };
  } };
  const screen = wire.createDeviceScreen({ runShell: hdc.runShell, loadSharp: () => sharp });
  const sample = bundle => screen.sampleScreen(5010, { session, bundle });
  assert.equal((await sample('demo.ui;exit')).ok, false);
  assert.equal(count, 0);
  const result = await sample('demo.ui');
  assert.equal(result.window, '21');
  assert.equal(result.samples[300 * 45 + 48], 56);
  assert.equal(result.samples[300 * 125 + 165], 0);
  assert.equal(result.samples[300 * 10 + 80], 0);
  for (pid of ['112', '315 112', '']) assert.equal((await sample('demo.ui')).ok, false);
}
let opens = 0, closes = 0, acks = 0;
let layout, failure;

class Peer extends EventEmitter {
  channels = new Set();
  destroyed = false;
  constructor(ready) {
    super();
    opens++;
    queueMicrotask(() => { if (!this.destroyed) ready(); });
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    closes++;
    this.emit('close');
  }
  write(frame) {
    assert(!this.destroyed);
    const start = 11 + frame.readUInt16BE(5);
    const { channelId: id, commandFlag: flag } = wire.decodeProtect(frame.subarray(11, start));
    const send = (type, payload) => wire.makeFrame(id, type, payload);
    if (flag === 1) {
      this.emit('data', send(1, wire.encodeHandshake({
        authType: 4, sessionId: 1, buf: wire.tlv('daemonauthstatus', 'SUCCESS'),
      })));
      return;
    }
    if (flag === 2) {
      assert.equal(frame[start], 0);
      acks++;
      return;
    }
    assert.equal(flag, 1001);
    assert(!this.channels.has(id), '同一连接不能复用旧通道');
    this.channels.add(id);
    const command = frame.subarray(start).toString();
    commands.push(command);
    if (failure === 'timeout') return;
    if (failure === 'disconnect') return this.destroy();
    const text = command.startsWith('uitest dumpLayout') ? JSON.stringify(layout)
      : command.startsWith('uinput -T -c') ? (failure || 'click coordinate: (5, 10)\nclick interval time: 55ms\n')
      : command.startsWith('uinput -T -m') ? (failure || 'startX:5, startY:10, endX:75, endY:10\nfingerCount:1\n')
      : command.startsWith('uitest uiInput') ? (failure || 'No Error\n') : command;
    const bytes = Buffer.from(text);
    const cut = bytes.indexOf('样') + 1;
    // 在“样”字的第一个字节后拆出两帧，再切开 TCP 帧头。先响应后发出的命令。
    this.emit('data', send(10, bytes.subarray(0, cut)));
    const reply = Buffer.concat([send(10, bytes.subarray(cut)), send(2, Buffer.from([1]))]);
    const complete = () => {
      this.emit('data', reply.subarray(0, 5));
      this.emit('data', reply.subarray(5));
    };
    if (id === 2) setImmediate(complete);
    else queueMicrotask(complete);
  }
}

const session = hdc.createHdcSession();
const opts = { keyDir: 'mock', session, timeoutMs: 1000, commandTimeoutMs: 1000 };
const port = 10001;
const shell = command => hdc.runShell(port, command, opts);
const parallel = await Promise.all(['样本甲', '样本乙'].map(shell));
assert.deepEqual(parallel.map(r => r.output), ['样本甲', '样本乙']);
assert.equal(opens, 1);
assert.equal(acks, 2);
assert.equal((await hdc.runShell(port + 1, 'wrong port', opts)).ok, false);

const bundle = 'com.example.test';
const active = {
  attributes: { type: 'root', bundleName: bundle, focused: 'true', hostWindowId: '144', bounds: '[0,78][3000,1871]' },
  children: [
    { attributes: { type: 'Text', text: '样本', id: 'target', accessibilityId: '9' } },
    { attributes: { type: 'Text', text: '异窗', hostWindowId: '145' } },
    { attributes: { type: 'Text', text: '异包', bundleName: 'other.app' } },
  ],
};
layout = { children: [{ attributes: { type: 'root', text: '其他窗口' } }, active] };
const observe = extra => hdc.observe(port, { ...opts, bundle, includeWindow: true, ...extra });
const snap = await observe();
assert.equal(snap.window.id, '144');
assert.equal(snap.window.bundle, bundle);
assert.equal(snap.window.focused, true);
assert.equal(snap.window.bounds, active.attributes.bounds);
assert.deepEqual(Array.from(snap.nodes, n => n.text), ['', '样本']);
assert.equal(snap.nodes[1].componentId, 'target');
assert.equal(snap.nodes[1].id, '9');
assert.match(commands.at(-1), /^uitest dumpLayout -b com\.example\.test -p /);
const count = commands.length;
assert.equal((await observe({ snapshotId: snap.snapshotId })).snapshotId, snap.snapshotId);
assert.equal((await observe({ bundle: 'other.app', snapshotId: snap.snapshotId })).ok, false);
assert.equal((await observe({ bundle: 'app; invalid' })).ok, false);
assert.equal(commands.length, count);
layout.children.push(active);
assert.equal((await observe()).ok, false);
assert.equal((await observe({ bundle: undefined })).window, null);
layout = active;
active.attributes.focused = 'false';
assert.equal((await observe()).ok, false);
active.attributes.focused = 'true';
assert.equal((await observe()).window.id, '144');
assert.equal(opens, 1);

const tap = () => hdc.tap(port, { x: 5, y: 10, doubleClick: false }, opts);
assert.ok((await tap()).ok);
assert.equal(commands.at(-1), 'uitest uiInput click 5 10');
const hot = { ...opts, fastInput: true };
const click = () => hdc.tap(port, { x: 5, y: 10, doubleClick: false }, hot);
assert.ok((await click()).ok);
assert.equal(commands.at(-1), 'uinput -T -c 5 10 55');
assert.ok((await hdc.swipe(port, { x1: 5, y1: 10, x2: 75, y2: 10 }, hot)).ok);
assert.equal(commands.at(-1), 'uinput -T -m 5 10 75 10 250');
assert.ok((await hdc.tap(port, { x: 5, y: 10, doubleClick: true }, hot)).ok);
assert.equal(commands.at(-1), 'uitest uiInput doubleClick 5 10');
for (failure of ['parameter error, unable to run', 'click coordinate: (6, 10)', 'Permission denied']) {
  const before = commands.length;
  assert.equal((await click()).ok, false);
  assert.equal(commands.length, before + 1, '没有有效快速点击回执时不能再点击一次');
}
for (failure of ['Error: input failed', 'disconnect', 'timeout']) {
  const before = commands.length;
  if (failure === 'timeout') opts.commandTimeoutMs = 20;
  assert.equal((await tap()).ok, false);
  assert.equal(commands.length, before + 1, '执行结果不明时不允许重放输入');
}
session.close();
failure = undefined;
assert.equal((await tap()).ok, false);
assert.equal(opens, closes);
const idle = hdc.createHdcSession({ idleMs: 10 });
assert.ok((await hdc.runShell(port, 'idle', { keyDir: 'mock', session: idle })).ok);
await sleep(40);
assert.equal(opens, closes);
idle.close();

// 复用会话接口，检查查询和启动实参，不要将包详情返回给模型。
const start = 'aa start -b ' + bundle;
const query = 'bm dump -n ' + bundle;
const metadata = (name, main, abilities) => bundle + ':\n' + JSON.stringify({
  name, entryModuleName: 'phone',
  hapModuleInfos: [{ moduleName: 'phone', mainElementName: main, abilityInfos: abilities }],
});
const visible = name => ({ name, visible: true });
const main = bundle + '.TestAbility';
const launchWith = async (data, ability, result, expected) => {
  const calls = [];
  const session = { async exec(_, command) {
    calls.push(command);
    return command === query ? { ok: true, output: data } : result;
  } };
  const reply = await hdc.launch(port, bundle, ability, { session });
  assert.deepEqual(calls, expected);
  return reply;
};
const success = { ok: true, output: 'start ability successfully.' };
for (const actual of ['TestAbility', main]) {
  const data = metadata(bundle, main, [visible('OtherAbility'), visible(actual)]);
  assert.ok((await launchWith(data, undefined, success, [query, start + ' -a ' + actual])).ok);
}
for (const data of ['malformed', metadata('other', main, [visible(main)]),
  metadata(bundle, main, [{ name: main, visible: false }]),
  metadata(bundle, main, [visible(main), visible('TestAbility')]),
  metadata(bundle, 'Bad;cmd', [visible('Bad;cmd')])]) {
  assert.ok((await launchWith(data, undefined, success, [query, start])).ok);
}
assert.ok((await launchWith('', 'Explicit', success, [start + ' -a Explicit'])).ok);
assert.equal((await launchWith('', undefined, { ok: false, error: 'timeout' }, [query, start])).ok, false);
assert.equal((await launchWith('', undefined, { ok: true, output: 'Error Code:10103101' },
  [query, start, start + ' -a EntryAbility', start + ' -a MainAbility'])).ok, false);
for (const system of [false, true]) {
  const calls = [];
  const candidate = 'com.huawei.hmos.test';
  const session = { async exec(_, cmd) {
    calls.push(cmd);
    if (cmd === 'bm dump -n com.ohos.test') return { ok: true, output: 'error: failed to get information and the parameters may be wrong.' };
    if (cmd === 'bm dump -n ' + candidate) return { ok: true, output: JSON.stringify({
      name: candidate, applicationInfo: { isSystemApp: system }, isPreInstallApp: true, entryModuleName: 'phone',
      hapModuleInfos: [{ moduleName: 'phone', mainAbility: 'App', abilityInfos: [visible('App')] }],
    }) };
    return { ok: false, error: 'no such application' };
  } };
  const result = await hdc.launch(port, 'com.ohos.test', undefined, { session });
  assert.equal(result.ok, false);
  assert.equal(result.error.includes(candidate), system);
  assert.ok(!calls.some(c => c.startsWith('aa start -b ' + candidate)));
  if (system) assert.equal(calls.length, 2);
}
console.log('OK  HDC 并发复用、跨包中文、窗口隔离、输入失败不重试、空闲断开、应用入口解析');
