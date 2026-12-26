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

  release();
  assert.deepEqual(await inspect(voice.agent), before);
  assert.deepEqual(await inspect(normal.agent), before);
  await voice.dispose();
  await normal.dispose();
  console.log('OK  实时语音会话隐藏阻塞提问和内嵌浏览器，保留平板工具，普通会话隔离，退出后恢复工具和系统提示');
} finally {
  await ctx.fiber.dispose();
}
