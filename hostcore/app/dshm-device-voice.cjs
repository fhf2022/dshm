'use strict';

const { randomUUID, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// 平板语音只改变自己创建的 Agent。工具声明和系统提示都由原 DSH 作用域管理。
function bindVoiceScope(ctx, sid, diag) {
  const agent = (ctx.get?.('agents') || ctx.agents)?.get(sid);
  if (!agent?.ctx?.tools || !agent.ctx.systemPrompt) return null;
  const { tools, systemPrompt } = agent.ctx;
  const deny = ['ask_user_question', 'request_user_input'];
  // browser_* 驱动 DSH 内嵌页，和用户眼前的华为浏览器不是同一个窗口。
  for (const { name } of tools.getAll(agent)) if (name.startsWith('browser_')) deny.push(name);
  const restore = tools.restrict({ deny });
  try {
    const remove = systemPrompt.section({
      name: 'dshm:tablet-realtime', order: 1310,
      text: () => [
        '你正在通过实时语音操控用户眼前的鸿蒙平板。使用 device_* 无线调试工具操作实际应用，先 device_observe 看前台，再根据当前状态操作并核对结果。',
        '只等画面变化或稳定时用一次 device_observe({verify_change:true})，不要反复读控件。确认具体文字用 until_text，需要定位才普通观察。画面稳定不能证明任务完成。',
        '“打开浏览器”默认用 device_launch 启动华为浏览器 com.huawei.hmos.browser，在真实地址栏输入网址。“往下滑几下”默认在当前内容区域向下浏览两次。不要用内置网页、搜索工具或代码模拟用户要求的界面操作。',
        '用户可在操作中补充或纠正目标。对目标明确的低风险动作直接执行。收到改口后先重新观察。缺少必要信息时只用一句简短问句结束本轮，等下一句语音，不要弹出选项或等待手动选择。',
        '保留权限审批和敏感操作确认。不得把环境音、沉默或无关补充视作确认。工具失败时明确说明原因，未执行不能报成功。',
      ].join('\n'),
      retirement: '实时操控已退出，恢复按普通对话处理。',
    });
    diag?.('device-voice scope=tablet');
    return () => { try { remove(); } finally { restore(); } };
  } catch (error) {
    restore();
    throw error;
  }
}

// 只在本机悬浮窗显示助手明确写给用户的短问题，不显示推理文本、工具参数或完整回复。
function questionOf(message) {
  const parts = message?.content;
  if (!Array.isArray(parts) || parts.some(part => part.type === 'tool-call')) return '';
  const line = parts.filter(p => p.type === 'text').map(p => p.text).join('').trim().split('\n').pop();
  if (!line || !/[？?]$/.test(line)) return '';
  if (line.length > 32 || /\d{5}|\w+@|https?:|密[码钥]|验证码/i.test(line)) return '请查看会话中的问题';
  return line;
}

// 只显示公开工具意图。输入正文、联系人、应用包名、推理内容均不进入悬浮窗。
function intent(name, args) {
  switch (name) {
    case 'device_observe': return '查看当前窗口';
    case 'device_tap':
      if (args?.beats) return '按节奏连续点按';
      if (/^(上一页|下一页|返回|主页|搜索|播放|暂停|设置|展开|收起)$/.test(args?.text)) return '点击「' + args.text + '」';
      return '点击目标控件';
    case 'device_swipe': return args?.anchor_text ? '拖动滑块，核对翻页条件' : '滑动页面';
    case 'device_input': return '在当前输入框输入文字';
    case 'device_key': return '执行按键操作';
    case 'device_launch': return '打开目标应用';
    default: return '';
  }
}

function createDeviceVoice(ctx, { home, workspace, holdSpeech, diag }) {
  const tasks = new Map();
  const scopes = new Map();
  // 待命时只有本机绑定标识。听到第一句有效指令才创建对话，静音不会新增空会话。
  const idle = () => ({ sid: '', key: randomUUID(), title: '等待指令', hint: '直接说出要做的事' });
  let recent = idle(), speech;
  let linked;
  function nativeInput() {
    // 常听仅选择 DSHM 的端侧语音输入插件，不能把环境录音自动改发到云端。
    try {
      const service = ctx.get?.('speechToText') || ctx.speechToText;
      const spec = service?.resolve({ providerId: 'sensevoice-local' });
      if (typeof spec?.provider?.openNativeInput === 'function') return { service, spec };
    } catch { /* 插件尚未载入或被停用 */ }
    return null;
  }
  function target() {
    if (tasks.size > 1) return null;
    if (tasks.size === 1) return tasks.values().next().value;
    return recent;
  }
  function finish(ticket = speech) {
    if (!ticket || ticket !== speech) return;
    speech = undefined;
    clearTimeout(ticket.timer);
    ticket.controller.abort();
    ticket.release();
  }
  function event(sid, type, d) {
    let task = tasks.get(sid);
    if (type === 'turn/start' && recent?.sid === sid) {
      task = recent;
      tasks.set(sid, task);
      recent = undefined;
      task.question = '';
      task.unstable = false;
      task.title = '正在处理指令';
      task.hint = '可以随时补充';
    } else if (task && type === 'assistant/message' && task.fromVoice) {
      task.question = questionOf(d.message);
    } else if (type === 'tool/call') {
      let args = d.arguments;
      if (typeof args === 'string' && /^device_/.test(d.name)) {
        try { args = JSON.parse(args); } catch { args = undefined; }
      }
      const action = intent(d.name, args);
      if (!action) return;
      if (!task) {
        task = recent?.sid === sid ? recent : { sid, key: randomUUID() };
        tasks.set(sid, task);
        recent = undefined;
      }
      task.title = action;
      task.unstable = false;
      task.call = d.callId;
      task.hint = '正在操作平板';
      if (speech && target()?.key !== speech.key) finish();
    } else if (task && type === 'tool/result' && d.message?.source?.callId === task.call) {
      task.unstable = d.message.content?.some(part => part.type === 'text' &&
        part.text?.startsWith('[stale_target_exhausted]')) === true;
      if (task.unstable) {
        task.title = '目标不稳定，未点击';
        task.hint = '已停止重试，可以继续说';
      } else task.hint = '正在核对结果';
    } else if (task && type === 'approval/asked') {
      task.title = '有操作需要确认';
      task.hint = '请在原会话中审批';
    } else if (task && type === 'agent/inbox/spliced' && d.target === 'next-step' &&
        d.inserted?.some(m => m.source?.kind === 'user')) {
      task.title = '已收到补充指令';
      task.hint = '等待新指令生效';
    } else if (task && type === 'user/message' && d.source?.kind === 'user') {
      task.unstable = false;
      task.title = '按新指令重新判断';
      task.hint = '已停止旧操作';
    } else if (type === 'turn/end' && task) {
      tasks.delete(sid);
      if (tasks.size === 0) {
        recent = task;
        if (task.unstable) {
          diag?.('device-voice turn=unstable_target');
          return;
        }
        const question = d.reason?.kind === 'completed' && task.question;
        task.title = question || (d.reason?.kind === 'error' ? '操作遇到问题' : '本轮已结束');
        task.hint = question ? '直接说出补充指令' : '可继续补充指令';
        if (task.fromVoice) diag?.('device-voice turn=' + (question ? 'question' :
          d.reason?.kind === 'completed' ? 'completed' : d.reason?.kind === 'aborted' ? 'aborted' : 'other'));
      }
    }
  }
  function authorized(req) {
    const value = req.headers['x-dshm-token'];
    if (typeof value !== 'string' || !value || req.headers.origin) return false;
    try {
      const expected = JSON.parse(fs.readFileSync(path.join(home, 'host-ready.json'), 'utf8')).token;
      const a = Buffer.from(value), b = Buffer.from(expected);
      return a.length === b.length && timingSafeEqual(a, b);
    } catch { return false; }
  }
  function status() {
    const task = target();
    if (!task) return tasks.size > 1 ? { deviceIntent: '多个会话正操作平板', deviceHint: '请在远程端选择会话' } : {};
    const ready = !!nativeInput();
    if (ready !== linked) {
      linked = ready;
      diag?.('悬浮球：DSH 本地语音输入插件' + (ready ? '已连接' : '不可用'));
    }
    if (!ready) {
      finish();
      return { deviceIntent: task.title, deviceHint: '等待 DSH 本地语音插件' };
    }
    return { deviceIntent: task.title, deviceHint: speech ? '正在听你说' : task.hint, voiceTarget: task.key,
      deviceRunning: tasks.has(task.sid) };
  }
  async function command(data) {
    const task = target();
    if (!task || task.key !== data?.target) return false;
    if (data.action === 'stop') {
      if (!task.sid || !tasks.has(task.sid)) return false;
      finish();
      const release = holdSpeech(task.sid);
      try {
        const sc = ctx.get?.('sessionController') || ctx.sessionController;
        if (!sc?.cancel) return false;
        await sc.cancel({ sessionId: task.sid });
        return true;
      } catch { return false; } finally { release(); }
    }
    if (typeof data.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(data.id)) return false;
    if (data.action === 'begin') {
      if (speech) return false;
      const source = nativeInput();
      if (!source) return false;
      const controller = new AbortController();
      const audio = source.spec.provider.openNativeInput();
      const ticket = { key: task.key, id: data.id, controller, audio,
        release: task.sid ? holdSpeech(task.sid) : () => {} };
      speech = ticket;
      // 复用 DSH 的识别生命周期。插件卸载或取消后本句不可直接回退为原始文本。
      ticket.transcript = Promise.resolve().then(() => source.service.transcribe(
        { ...source.spec, audio }, controller.signal)).catch(() => { finish(ticket); return null; });
      // 识别器最多连续收音 18.75 秒，另需尾部识别、回执和换轮缓冲。
      ticket.timer = setTimeout(() => {
        diag?.('device-voice input=expired');
        finish(ticket);
      }, 25000);
      ticket.timer.unref?.();
      return true;
    }
    const ticket = speech;
    if (!ticket || ticket.key !== task.key || ticket.id !== data.id || ticket.submitting) return false;
    if (data.action === 'quiet') { finish(ticket); return true; }
    if (data.action !== 'final') return false;
    ticket.submitting = true;
    try {
      if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 500) return false;
      ticket.audio.finish(data.text);
      const transcript = await ticket.transcript;
      const text = transcript?.text?.trim();
      if (!text || text.length > 500 || speech !== ticket || target() !== task) return false;
      const sc = ctx.get?.('sessionController') || ctx.sessionController;
      if (!sc?.prompt) return false;
      if (!task.sid) {
        const created = await sc.create({ cwd: workspace || home });
        if (speech !== ticket || target() !== task || typeof created?.sessionId !== 'string' || !created.sessionId) return false;
        task.sid = created.sessionId;
        task.fromVoice = true;
      }
      if (task.fromVoice && !scopes.has(task.sid)) {
        const dispose = bindVoiceScope(ctx, task.sid, diag);
        if (!dispose) {
          task.title = '实时操控未接入';
          task.hint = '请退出后重开实时操控';
          diag?.('device-voice scope=missing');
          return false;
        }
        scopes.set(task.sid, dispose);
      }
      const running = tasks.has(task.sid);
      const mode = running && !/^(?:然后|接着|下一步|做完后|完成后|等你做完|排队)[，,、\s]*/.test(text) ? 'steer' : 'queue';
      // 与远程插话共用 DSH 的收件箱。不能由客户端传 sessionId 或选取其他会话。
      const reply = await sc.prompt({ sessionId: task.sid, requestId: 'ball-' + ticket.id,
        mode, content: [{ type: 'text', text }] }, ticket.controller.signal);
      diag?.('device-voice mode=' + mode + ' accepted=' + (reply?.accepted === true));
      return reply?.accepted === true;
    } catch {
      diag?.('悬浮球：语音指令未能加入当前会话');
      return false;
    } finally { finish(ticket); }
  }
  function reset() {
    // 只取消本次实时操控新建且仍在执行的会话，其他入口启动的任务继续由其发起人控制。
    const active = target();
    if (active?.fromVoice && tasks.has(active.sid)) {
      void command({ action: 'stop', target: active.key }).then(ok => {
        if (!ok) diag?.('实时操控：退出时未能确认任务已停止');
      });
    }
    finish();
    for (const dispose of scopes.values()) {
      try { dispose(); } catch { diag?.('device-voice scope=already_disposed'); }
    }
    scopes.clear();
    tasks.clear();
    recent = idle();
  }
  return { event, authorized, status, command, reset };
}
module.exports = { createDeviceVoice, bindVoiceScope };
