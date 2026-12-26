'use strict';

// 调用方负责帧、焦点窗口和遮挡检查。本层只接受物理像素和有限的输入语义。
// 键码来自 HarmonyOS SDK @ohos.multimodalInput.keyCode。HOME 返回桌面，MOVE_HOME 为行首。
const KEYS = new Map(Object.entries({
  ENTER: 2054, TAB: 2049, BACK: 'Back', ESC: 2070, HOME: 'Home', BACKSPACE: 2055,
  DELETE: 2071, SPACE: 2050, LEFT: 2014, RIGHT: 2015, UP: 2012, DOWN: 2013,
  MOVE_HOME: 2081, END: 2082, PAGE_UP: 2068, PAGE_DOWN: 2069,
}));
const CHORDS = new Map([
  ['CTRL+A', '2072 2017'], ['CTRL+C', '2072 2019'], ['CTRL+X', '2072 2040'],
  ['CTRL+V', '2072 2038'], ['CTRL+Z', '2072 2042'], ['CTRL+Y', '2072 2041'],
  ['CTRL+SHIFT+Z', '2072 2047 2042'], ['CTRL+F', '2072 2022'],
]);
for (const name of ['LEFT', 'RIGHT', 'UP', 'DOWN', 'HOME', 'END']) {
  const key = KEYS.get(name === 'HOME' ? 'MOVE_HOME' : name);
  CHORDS.set('CTRL+' + name, '2072 ' + key);
  CHORDS.set('SHIFT+' + name, '2047 ' + key);
  CHORDS.set('CTRL+SHIFT+' + name, '2072 2047 ' + key);
}
const pixel = n => Number.isSafeInteger(n) && n >= 0 && n <= 65535;
const denied = (code, error) => ({ ok: false, code, error });

function validateAction(op) {
  if (!op || typeof op !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(op))) return false;
  const fields = Reflect.ownKeys(op);
  if (!fields.includes('action') || fields.some(k => !Object.hasOwn(Object.getOwnPropertyDescriptor(op, k), 'value'))) return false;
  const exact = (...keys) => fields.length === keys.length + 1 && keys.every(k => fields.includes(k));
  const point = pixel(op.x) && pixel(op.y);
  switch (op.action) {
    case 'click': case 'double_click': case 'right_click': case 'move': case 'long_press':
      return exact('x', 'y') && point;
    case 'scroll':
      return point && ((exact('x', 'y', 'dy') && Number.isSafeInteger(op.dy) && op.dy !== 0 && pixel(op.y - op.dy)) ||
        (exact('x', 'y', 'dx') && Number.isSafeInteger(op.dx) && op.dx !== 0 && pixel(op.x - op.dx)));
    case 'drag':
      return point && pixel(op.to_x) && pixel(op.to_y) && (op.x !== op.to_x || op.y !== op.to_y) &&
        (exact('x', 'y', 'to_x', 'to_y') || (exact('x', 'y', 'to_x', 'to_y', 'duration_ms') &&
          Number.isSafeInteger(op.duration_ms) && op.duration_ms >= 1 && op.duration_ms <= 15000));
    case 'key':
      return exact('key') && KEYS.has(op.key);
    case 'hotkey':
      return exact('keys') && Array.isArray(op.keys) && [2, 3].includes(op.keys.length) &&
        op.keys.every(k => typeof k === 'string' && /^[A-Z]+$/.test(k)) && CHORDS.has(op.keys.join('+'));
    case 'type':
      // 与 inputText 的单引号字符串约束一致，另拒绝控制符、换行及无效代理项。
      return exact('text') && typeof op.text === 'string' && op.text.length > 0 && op.text.length <= 500 &&
        !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}'"\x60;&|$<>\\]/u.test(op.text);
    default: return false;
  }
}

// 仅接受与这一次指针动作完全相符的回显。uinput 成功及失败都可能正常关闭 HDC 通道。
function mouse(op) {
  const { x, y } = op;
  const lines = ['start coordinate: (' + x + ', ' + y + ')'];
  if (op.action === 'drag') {
    const ms = op.duration_ms ?? 400;
    lines.push(`end coordinate: (${op.to_x}, ${op.to_y})`, `total time: ${ms}ms`);
    return { command: `uinput -M -g ${x} ${y} ${op.to_x} ${op.to_y} ${ms}`, lines };
  }
  // --trace 明确以屏幕为坐标系。定位与按钮按下、抬起必须属于同一条命令。
  let command = `uinput -M -m ${x} ${y} ${x} ${y} 10 --trace`;
  lines.push(`end coordinate: (${x}, ${y})`, 'smooth time: 10 ms', 'trace mode: true');
  if (op.action === 'right_click') {
    command += ' -c 1';
    lines.push('click 1');
  }
  return { command, lines };
}

async function performAction(io, port, opts, op) {
  if (!validateAction(op)) return denied('invalid_action', '动作名称或参数不受支持，未执行');
  const cancelled = () => denied('interaction_cancelled', '输入已中断，请重新观察后再决定');
  const unknown = () => denied('input_unknown', '输入回执未确认，请重新观察，不要重复操作');
  if (opts.signal?.aborted) return cancelled();
  const { action, x, y } = op;
  const send = args => io.runShell(port, 'uitest uiInput ' + args, opts);
  let result, lines;
  try {
    switch (action) {
      case 'move': case 'right_click': case 'drag': {
        const spec = mouse(op);
        lines = spec.lines;
        result = await io.runShell(port, spec.command, opts);
        break;
      }
      case 'click': case 'double_click': {
        const doubleClick = action === 'double_click';
        // 显式传入单双击，禁止根据辅助模式更改动作。保留原始回执以供校验。
        result = io.tap ? await io.tap(port, { x, y, doubleClick }, { ...opts, fastInput: false })
          : await send(`${doubleClick ? 'doubleClick' : 'click'} ${x} ${y}`);
        if ((result?.doubleClick !== undefined && result.doubleClick !== doubleClick) ||
            (result?.x !== undefined && result.x !== x) || (result?.y !== undefined && result.y !== y)) return unknown();
        break;
      }
      case 'long_press':
        result = await send(`longClick ${x} ${y}`);
        break;
      case 'scroll': {
        const x2 = x - (op.dx || 0), y2 = y - (op.dy || 0);
        result = io.swipe ? await io.swipe(port, { x1: x, y1: y, x2, y2 }, { ...opts, fastInput: false })
          : await send(`swipe ${x} ${y} ${x2} ${y2}`);
        break;
      }
      case 'key': {
        const code = KEYS.get(op.key);
        result = io.key && typeof code === 'string' ? await io.key(port, code, opts) : await send('keyEvent ' + code);
        break;
      }
      case 'hotkey':
        // 单次组合键事件交给 uitest 成对释放，禁止拆成可被中断的多次 keyDown/keyUp。
        result = await send('keyEvent ' + CHORDS.get(op.keys.join('+')));
        break;
      case 'type':
        result = io.inputText ? await io.inputText(port, op.text, opts) : await send(`text '${op.text}'`);
        break;
    }
    if (opts.signal?.aborted) return cancelled();
    if (result?.ok !== true || result.error || typeof result.output !== 'string') return unknown();
    const output = result.output.replace(/\0+$/, '').trim();
    if (lines) {
      const actual = output.split(/\r?\n/).map(line => line.trim());
      if (actual.length !== lines.length || actual.some((line, i) => line !== lines[i])) return unknown();
    } else if (!/^No Error[.!]?$/i.test(output)) return unknown();
    return { ok: true };
  } catch {
    // 可能已经派发，不能重试或向上层回传包含输入正文的 HDC 异常。
    return opts.signal?.aborted ? cancelled() : unknown();
  }
}

module.exports = { validateAction, performAction };
