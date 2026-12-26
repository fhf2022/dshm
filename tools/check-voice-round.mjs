/** 执行平板实际 ArkTS 的断句与发送队列，替换系统语音引擎和回环 HTTP，不启用麦克风。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

function source(name) {
  return readFileSync(new URL('../tablet/src/main/ets/' + name + '.ets', import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/^export /gm, '');
}

let listener, timeout = false, now = 0;
const speechRecognizer = {
  async createEngine() {
    return {
      setListener(value) { listener = value; },
      startListening() { listener.onStart('', ''); },
      finish() { if (!timeout) listener.onComplete('', ''); },
      cancel() {}, shutdown() {},
    };
  },
};
// 显式推进每次断句。引擎超时场景只推进虚拟时钟，避免真实等待。
const speech = source('speech/SystemSpeechRecognizer') + '\n' + source('speech/FloatingVoice');
const FloatingVoice = new Function('speechRecognizer', 'HeadsetVoiceController', 'Date', 'HMS_CHUNK_BYTES',
  stripTypeScriptTypes(speech) + '\nreturn FloatingVoice;')(
  speechRecognizer, { sharedInstance: () => ({ isEnabled: () => false }) },
  { now: () => timeout ? (now += 3000) : now++ }, 640);
const voice = new FloatingVoice();
const events = [], warnings = [];
const cb = voice.active = {
  speech: () => events.push('begin'), transcript() {}, quiet: () => events.push('quiet'),
  finalText: text => events.push(text), warning: reason => warnings.push(reason), error: assert.fail,
};
const frame = (result, isFinal = false) => listener.onResult('', { result, isFinal });
async function finish(...expected) {
  await voice.next(cb, voice.round);
  assert.deepEqual(events.splice(0), expected);
  assert.equal(voice.active, cb, '一句结束不重启麦克风');
}

await voice.arm(cb);
listener.onEvent('', 1, 'start');
frame('  ');
listener.onEvent('', 3, 'end');
await finish();
frame('打开');
assert.deepEqual(events, ['begin']);
frame('打开计算器');
frame('', true);
assert.equal(voice.round.finalText, '打开计算器');
await finish('begin', '打开计算器');
frame('下一页', true);
await finish('begin', '下一页');
console.log('OK  纯 VAD 和空白不打断任务，第一帧有效文字只通知一次，直接定稿也有句首');

frame('上一页', true);
frame('下一页');
listener.onComplete('', '');
await finish('begin', '上一页\n下一页');
frame('打开设置');
await finish('begin', '打开设置');
timeout = true;
frame('未确认的草稿');
await finish('begin', 'quiet');
timeout = false;
frame('中途失败的草稿');
listener.onError('', 1, 'error');
await finish('begin', 'quiet');
assert.equal(warnings.length, 2);
frame('继续', true);
await finish('begin', '继续');
frame('取消的草稿');
voice.stop();
frame('迟到的结果', true);
listener.onComplete('', '');
assert.deepEqual(events, ['begin', 'quiet']);
console.log('OK  正常完成收口累计文本，超时、识别失败和取消不提交草稿，下一句仍可处理');

const page = source('pages/FloatingBall').split('  build()')[0]
  .replace(/@Entry\s+@Component\s+struct/, 'class').replaceAll('@State ', '') + '}';
const calls = [];
const http = {
  RequestMethod: { POST: 'POST' },
  createHttp: () => ({
    async request(_, { extraData }) {
      const { id, action } = JSON.parse(extraData);
      calls.push(action + '-' + id);
      return { responseCode: id === 'a' && action === 'final' ? 409 : 200 };
    },
    destroy() {},
  }),
};
const overlay = new Function('FloatingVoice', 'http', 'AppStorage',
  stripTypeScriptTypes(page) + '\nreturn new FloatingBall();')(
  FloatingVoice, http, { get: key => key === 'dshLastHostUrl' ? 'http://127.0.0.1:3000/' : 'test' });
overlay.target = 'session';
overlay.listening = true;
for (const id of ['a', 'b']) {
  overlay.utteranceId = id;
  overlay.send('begin');
  overlay.send('final', id);
}
await overlay.pending;
assert.deepEqual(calls, ['begin-a', 'final-a', 'begin-b', 'final-b']);
assert.equal(overlay.listening, true);
assert.match(overlay.deliveryWarning, /未确认/);
overlay.aboutToDisappear();
console.log('OK  前一句提交失败不会清掉后一句或重启收音，后一句成功后仍能看到失败提示');
