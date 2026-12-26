/** 真实 HDC 动作封装，替换 session.exec，绝不连接设备。 */
import assert from 'node:assert/strict';
import { validateAction, performAction } from '../hostcore/app/dshm-device-input.cjs';
import { tap, swipe, key, inputText, runShell } from '../hostcore/app/dshm-device-control.cjs';

const point = { x: 50, y: 400 };
const click = { action: 'click', ...point };
const drag = { action: 'drag', ...point, to_x: 80, to_y: 90 };
const hotkey = (...keys) => ({ action: 'hotkey', keys });
const type = text => ({ action: 'type', text });
const io = { tap, swipe, key, inputText, runShell };
const success = { ok: true, output: 'No Error\r\n' };
const position = 'start coordinate: (50, 400)\n  end coordinate: (50, 400)\n     smooth time: 10 ms\n      trace mode: true\n';
const dragged = ms => `start coordinate: (50, 400)\n  end coordinate: (80, 90)\n      total time: ${ms}ms\n`;

async function run(op, reply = success, api = io, controller = new AbortController()) {
  const commands = [];
  let sent = 0;
  const port = 5010;
  const session = {
    async exec(target, command, opts) {
      assert.equal(target, port);
      assert.equal(opts.signal, controller.signal);
      commands.push(command);
      opts.onDispatch();
      return typeof reply === 'function' ? reply(controller) : reply;
    },
  };
  const result = await performAction(api, port, {
    session, signal: controller.signal, onDispatch() { sent++; },
  }, op);
  assert.equal(sent, commands.length);
  assert.ok(sent <= 1, '每个动作只能派发一次');
  return { commands, result };
}

for (const op of [
  null, [], 'click', {}, { action: 'shell' }, { ...click, cmd: 'other' }, { ...click, doubleClick: true },
  { ...click, x: '1' }, { ...click, y: -1 }, { ...click, x: 1.2 }, { ...click, y: Infinity },
  { ...click, x: 2 ** 32 }, { ...click, get y() { throw Error('不应执行属性访问器'); } },
  { action: 'scroll', ...point, dy: 0 }, { action: 'scroll', ...point, dy: 401 },
  { action: 'scroll', ...point, dy: '10' }, { ...drag, duration_ms: 0 }, { ...drag, duration_ms: 15001 },
  { ...drag, to_x: 50, to_y: 400 }, { ...drag, to_y: '5 -c 1' }, { ...drag, duration_ms: 0.5 },
  { action: 'key', key: 'POWER' }, { action: 'key', key: 2054 }, { action: 'key', key: 'ENTER 1' },
  hotkey('CTRL'), hotkey('CTRL', 'ALT', 'DELETE'), hotkey('ALT', 'TAB'), hotkey('CTRL', 'W'),
  hotkey('CTRL', 'SHIFT+Z'), hotkey('META', 'L'), hotkey('CTRL', 'A', 'A'),
  type(''), type('x'.repeat(501)), type('a\nb'), type('\u0000'), type('a\u202eb'), type('\ud800'),
  type("' ; echo test"), type('$(echo test)'), type('a|b'), type('a\\b'), type({}),
]) {
  assert.equal(validateAction(op), false);
  const { result, commands } = await run(op);
  assert.equal(result.code, 'invalid_action');
  assert.equal(commands.length, 0);
}
console.log('OK  动作、物理坐标、位移、时间、文本及组合键白名单，拒绝未声明字段');

const ui = 'uitest uiInput ';
const cases = [
  [click, ui + 'click 50 400'],
  [{ ...point, action: 'double_click' }, ui + 'doubleClick 50 400'],
  [{ ...point, action: 'long_press' }, ui + 'longClick 50 400'],
  [{ ...point, action: 'scroll', dy: 120 }, ui + 'swipe 50 400 50 280'],
  [{ ...point, action: 'scroll', dx: 35 }, ui + 'swipe 50 400 15 400'],
  [{ ...point, action: 'scroll', dy: -20 }, ui + 'swipe 50 400 50 420'],
  [{ ...point, action: 'move' }, 'uinput -M -m 50 400 50 400 10 --trace', position],
  [{ ...point, action: 'right_click' }, 'uinput -M -m 50 400 50 400 10 --trace -c 1', position + 'click 1\n'],
  [drag, 'uinput -M -g 50 400 80 90 400', dragged(400)],
  [{ ...drag, duration_ms: 650 }, 'uinput -M -g 50 400 80 90 650', dragged(650)],
  [type('文档标题 123🙂'), ui + "text '文档标题 123🙂'"],
  [hotkey('CTRL', 'A'), ui + 'keyEvent 2072 2017'],
  [hotkey('CTRL', 'SHIFT', 'Z'), ui + 'keyEvent 2072 2047 2042'],
  [hotkey('SHIFT', 'HOME'), ui + 'keyEvent 2047 2081'],
];
for (const [key, code] of Object.entries({
  BACK: 'Back', HOME: 'Home', ENTER: 2054, TAB: 2049, ESC: 2070, BACKSPACE: 2055,
  DELETE: 2071, SPACE: 2050, LEFT: 2014, RIGHT: 2015, UP: 2012, DOWN: 2013, END: 2082,
})) cases.push([{ action: 'key', key }, ui + 'keyEvent ' + code]);
for (const [op, expected, output = success.output] of cases) {
  assert.equal(validateAction(op), true);
  for (const api of [io, { runShell }]) {
    const { result, commands } = await run(op, { ok: true, output }, api);
    assert.deepEqual(commands, [expected]);
    assert.deepEqual(result, { ok: true });
  }
}
console.log('OK  触控、鼠标、物理方向、键码和文本均单次派发，组合键不拆分按下与释放');

for (const altered of [{ doubleClick: true }, { x: 77 }]) {
  const { result, commands } = await run(click, success, {
    async tap(...args) { return { ...await tap(...args), ...altered }; },
  });
  assert.equal(commands.length, 1);
  assert.equal(result.code, 'input_unknown');
}
for (const [op, reply] of [
  [drag, { ok: true, output: dragged(401) }],
  [{ ...point, action: 'right_click' }, { ok: true, output: position + 'click 0' }],
  [hotkey('CTRL', 'V'), { ok: true, output: 'No Error\nusage: unexpected' }],
  [type('private text'), { ok: false, error: 'private text' }],
  [type('private text'), () => { throw Error('private text'); }],
  [click, { ok: true }], [click, { ok: true, output: '' }],
]) {
  const { result, commands } = await run(op, reply);
  assert.equal(commands.length, 1);
  assert.equal(result.code, 'input_unknown');
  assert.ok(!JSON.stringify(result).includes('private text'));
}
const aborted = new AbortController();
aborted.abort();
const before = await run(click, success, io, aborted);
assert.equal(before.commands.length, 0);
assert.equal(before.result.code, 'interaction_cancelled');
const after = await run(click, controller => { controller.abort(); return success; });
assert.equal(after.commands.length, 1);
assert.equal(after.result.code, 'interaction_cancelled');
console.log('OK  改义、缺失或异常回执不重发，取消前后检查，错误不包含输入正文');
