/** 在打包版 DSH 的两个内存会话上检查实时操控的工具及提示词，不执行工具或请求模型。 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bindVoiceScope } from '../hostcore/app/dshm-device-voice.cjs';

const work = fileURLToPath(new URL('../dist/core/work', import.meta.url));
const stages = readdirSync(work).filter(name => name.startsWith('dsh-core-'));
assert.equal(stages.length, 1, '需要一个已解包的 dist/core/work/dsh-core-*');
const base = join(work, stages[0], 'node_modules', '@deepseek-ai');
const load = (name, file = 'index.js') => import(pathToFileURL(join(base, name, 'lib', file)).href);
const { Context } = await load('cordis');
const { SessionDataService, ArraySessionData } = await load('dsh-session-data');
const { buildSessionHeader, checkSessionLog } = await load('dsh-session');
const { assembleContextFor } = await load('dsh-agent');
const { ToolStep } = await load('dsh-tools', 'pipeline.js');
const { createUserMessage, createAssistantMessage, createToolResultMessage } = await load('dsh-llm');

const ctx = new Context();
function createAgent(id) {
  const log = checkSessionLog(id, buildSessionHeader(id), [], 0, 'create');
  return ctx.agents.createFromData(new ArraySessionData(log, ctx.sessionData), { mode: 'create' });
}

// 与 AgentLoop.preStep 一样，先冻结该步的工具声明，再组装模型实际看到的系统提示。
const names = tools => tools.map(t => t.name).sort();
async function inspect(agent) {
  const toolStep = ToolStep.capture(ctx.tools, agent);
  const { tools, sections } = await ctx.systemPrompt.assemble({ ...assembleContextFor(agent), toolStep });
  assert.deepEqual(names(tools), names(ctx.tools.getAll(agent)));
  return { tools: names(tools), sections: sections.map(({ name, text }) => ({ name, text })) };
}

// 故意让用户图、文件工具和设备截图共用一个附件，验证按工具来源而非附件名或 ID 过滤。
const route = { provider: 'test', model: 'vision' };
const image = { type: 'image', attachment: {
  attachmentId: 'a'.repeat(64), name: 'screen.jpg', width: 640, height: 360, bytes: 2500, mediaType: 'image/jpeg',
} };
function addHistory(session) {
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [image] }), { surfaceOp: 'append' });
  const tools = ['device_screen', 'read_image', 'device_actions', 'device_screen', 'device_actions'];
  for (const [index, name] of tools.entries()) {
    const step = index + 1, callId = 'call-' + step, position = { turn: 1, step };
    const call = { type: 'tool-call', name, id: callId, arguments: '{}' };
    session.append('assistant/message', { ...position,
      message: createAssistantMessage({ source: route, content: [call] }) }, { surfaceOp: 'append' });
    const { seq } = session.append('tool/call', { ...position, callId, name, arguments: '{}' });
    const receipt = { ok: true, frameId: 'frame-' + step, width: 640, height: 360, coordinates: 'pixels',
      ...(step === 3 ? { executed: 1, total: 2, action_sent: true, reason: 'window_changed', wait_ms: 450 } : {}) };
    const content = step === 5 ? [{ type: 'text', text: '未派发，窗口已变化' }] : [
      { type: 'text', text: JSON.stringify(receipt) }, { type: 'text', text: '列表第 2 页' }, image,
    ];
    session.append('tool/result', { ...position, message: createToolResultMessage({ callId, content, isError: false }) },
      { surfaceOp: 'append', sourceEventSeqs: [seq] });
  }
}
const descriptor = session => Object.getOwnPropertyDescriptor(session, 'deriveMessages');
const requestMessages = agent => agent.buildRequest(route, undefined, [], { turn: 1, step: 6 }, false,
  new AbortController().signal).messages;
const imageOwners = messages => messages.filter(m => m.content.some(b => b.type === 'image'))
  .map(m => m.toolCallId ?? m.role);

process.env.DSHM_DEVICE_FORM = 'tablet';
process.env.DSHM_ENTRY_MODULE = 'tablet';
process.env.DSHM_BROWSER_TOOLS = 'on';
try {
  await ctx.plugin(SessionDataService).await();
  for (const name of [
    'dsh-session-store', 'dsh-session-projection', 'dsh-agent', 'dsh-llm', 'dsh-system-prompt',
    'dsh-tools', 'dsh-tool-registry-native', 'dsh-user-questions', 'dsh-tool-ask-user',
    'dshm-device-control-tools', 'dshm-tool-browser', 'dsh-agent-loop',
  ]) {
    const plugin = await load(name);
    await ctx.plugin(plugin.default ?? plugin).await();
  }
  // 此版 DSH 只注册 ask_user_question，用同一工具的别名覆盖兼容名称。
  const ask = ctx.tools.get('ask_user_question');
  assert.ok(ask);
  if (!ctx.tools.get('request_user_input')) ctx.tools.register({ ...ask, name: 'request_user_input' });

  const voice = await createAgent('voice');
  const normal = await createAgent('normal');
  const before = await inspect(voice.agent);
  assert.deepEqual(await inspect(normal.agent), before);
  for (const name of ['browser_click', 'browser_navigate', 'request_user_input', 'device_observe',
    'device_tap', 'device_swipe', 'device_key', 'device_input', 'device_launch']) {
    assert.ok(before.tools.includes(name), name);
  }
  assert.equal(bindVoiceScope(ctx, 'missing'), null);
  const hidden = before.tools.filter(name => name.startsWith('browser_') ||
    name === 'ask_user_question' || name === 'request_user_input');
  const session = voice.agent.session;
  addHistory(session);
  addHistory(normal.agent.session);
  const original = session.deriveMessages;
  const originalDescriptor = descriptor(session);
  const originalMessages = session.deriveMessages();
  const saved = structuredClone(originalMessages);
  const release = bindVoiceScope(ctx, voice.agent.id);
  assert.equal(typeof release, 'function');
  const active = await inspect(voice.agent);
  assert.deepEqual(active.tools, before.tools.filter(name => !hidden.includes(name)));
  for (const name of hidden) {
    assert.equal(ctx.tools.get(name, voice.agent), undefined);
    assert.equal(ctx.tools.get(name, normal.agent), ctx.tools.get(name));
  }
  const section = active.sections.find(s => s.name === 'dshm:tablet-realtime');
  assert.match(section.text, /device_observe/);
  assert.match(section.text, /语音/);
  assert.deepEqual(await inspect(normal.agent), before);

  const messages = requestMessages(voice.agent);
  assert.ok(Object.isFrozen(messages));
  assert.deepEqual(imageOwners(messages), ['user', 'call-2', 'call-4']);
  assert.deepEqual(imageOwners(requestMessages(normal.agent)), ['user', 'call-1', 'call-2', 'call-3', 'call-4']);
  assert.deepEqual(messages.map(m => m.id), saved.map(m => m.id));
  const prior = messages.find(m => m.toolCallId === 'call-3');
  assert.deepEqual(JSON.parse(prior.content[0].text), { ok: true, executed: 1, total: 2,
    action_sent: true, reason: 'window_changed', wait_ms: 450 });
  assert.equal(prior.content[1].text, '列表第 2 页');
  assert.equal(messages.at(-1).content[0].text, '未派发，窗口已变化');
  assert.equal(JSON.parse(messages.find(m => m.toolCallId === 'call-4').content[0].text).frameId, 'frame-4');
  assert.deepEqual(original.call(session), saved);
  const again = session.deriveMessages();
  assert.ok(messages.every((m, i) => m === again[i]), 'DSH 时间线比较同一消息的对象身份');
  release();
  assert.deepEqual(descriptor(session), originalDescriptor);
  assert.equal(session.deriveMessages, original);
  assert.deepEqual(requestMessages(voice.agent), saved);
  console.log('OK  AgentLoop 请求仅保留最新设备图，用户图、文件图、历史事实及原始会话完整');
  assert.deepEqual(await inspect(voice.agent), before);
  assert.deepEqual(await inspect(normal.agent), before);

  const bind = session => bindVoiceScope({ agents: new Map([['test', { ctx: voice.agent.ctx, session }]]) }, 'test');
  const custom = Object.defineProperty({}, 'deriveMessages', {
    value: () => originalMessages, writable: false, configurable: true, enumerable: true,
  });
  const own = descriptor(custom);
  const reset = bind(custom);
  assert.deepEqual(imageOwners(custom.deriveMessages()), ['user', 'call-2', 'call-4']);
  reset();
  assert.deepEqual(descriptor(custom), own);
  const frozen = Object.freeze({ deriveMessages: () => originalMessages });
  const resetFrozen = bind(frozen);
  assert.equal(frozen.deriveMessages(), originalMessages);
  resetFrozen();
  const changed = { deriveMessages: () => originalMessages };
  const resetChanged = bind(changed);
  const next = () => [];
  changed.deriveMessages = next;
  resetChanged();
  assert.equal(changed.deriveMessages, next);
  assert.deepEqual(await inspect(voice.agent), before);
  console.log('OK  退出恢复自有方法描述符，冻结会话可退化，其他插件后续更改不被覆盖');
  await voice.dispose();
  await normal.dispose();
  console.log('OK  实时语音会话隐藏阻塞提问和内嵌浏览器，保留平板工具，普通会话隔离，退出后恢复工具和系统提示');
} finally {
  await ctx.fiber.dispose();
}
