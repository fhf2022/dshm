'use strict';

const { randomUUID } = require('node:crypto');

// 一条语音、一个主会话、最多一个只读预测。所有实际输入仍经过 CUA 的门禁和审计。
const REALTIME_PROMPT = [
  '实时伴随开启。以本次语音及最新截图为准。收到暂停、过期、已发送或结果未知时不要原样重试，先重新观察。',
  '每次改变画面后都要重新观察。不要批量提交依赖前一步结果的坐标。若已提前启动应用，先观察，不要重复启动。',
  '仅当用户明确要求在文档预览中翻页，且有固定标题、页码和文字按钮时，用 computer_click、computer_drag 或 computer_wait 附带 follow_up。',
  '例如 {"anchor_text":"报告.pdf","when_text":"125%","page_button":"下一页"}。短动作给完整条件，长拖动或等待可只填 anchor_text。',
  '滚动查找可用 computer_scroll 的 follow_up.until_text，或 computer_actions 中同方向的小步滚动加顶层 follow_up.until_text。命中只停，不自动点击。',
  '先检查返回的 follow_up。已发送的翻页禁止重放。未验证成功时用最新画面确认。',
].join('\n');

function compact(text) {
  return String(text || '').normalize('NFKC').replace(/[\s，,。!！?？“”"、]/g, '').replace(/\.$/, '');
}

function earlyApp(text) {
  const input = compact(text);
  if (/[?？]/.test(text) || /别|不|等等|等一下|取消|停止|算了|改成|还是|或者|如果|能否|吗|怎么|如何|是否|先别/.test(input)) return '';
  const match = /^(?:请)?(?:帮我)?(?:先)?(?:打开|启动)(微信|QQ|计算器|记事本|文件管理|设置|浏览器)(?:$|然后|接着|再)/i.exec(input);
  return match ? (match[1] === '文件管理' ? '文件' : match[1]) : '';
}

function speechKind(text) {
  const t = compact(text);
  if (/^(?:请)?(?:停|停下|停止|别动了?|取消|算了|不要了|结束)(?:吧|操作|执行|任务|了)?$/.test(t)) return 'stop';
  if (/^(?:现在)?(?:进度|进度如何|进度怎么样了?|怎么样了|到哪了|到哪一步了|做完了吗|做得怎么样了)$/.test(t)) return 'progress';
  if (/^(?:嗯+|呃+|哦+|啊+|继续|继续吧|接着做)$/.test(t)) return 'resume';
  if (!t || /^(?:等会儿?|等一下|等等|先等一下|先停一下|暂停|那个|不是|先别|不对)$/.test(t)) return 'pause';
  return 'ask';
}

function createInteraction(ctx, state) {
  let streamId = '';
  let lastUtterance = 0;
  let speech = null;
  let revision = 0;
  let paused = false;
  let progress = '';
  let route = null;
  let executor = null;
  let pendingEarly = null;
  let preparedBundle = '';
  let step = null;
  let early = null;
  const calls = new Map();
  const retired = new Set();

  function invalidate(reason) {
    revision++;
    calls.clear();
    executor?.interrupt(reason);
  }

  function cancelSpeech() {
    if (speech) clearTimeout(speech.timer);
    speech = null;
  }

  function reset(reason, disable = false) {
    invalidate(reason);
    cancelSpeech();
    paused = false;
    early = null;
    preparedBundle = '';
    step = null;
    progress = '';
    route = null;
    // 使停止前仍在网络中的 VAD/临时文本/最终文本全部过期。
    if (streamId) streamId = disable ? '' : randomUUID();
    lastUtterance = 0;
  }

  function retire(sid) {
    if (sid) retired.add(sid);
    route = null;
    step = null;
    calls.clear();
  }

  function event(event) {
    if (!streamId) return;
    const d = event.data || {};
    if (event.type === 'request/context' && typeof d.provider === 'string' && typeof d.model === 'string') {
      route = { provider: d.provider, model: d.model };
    }
    if (event.type === 'step/start') {
      // DSH 同一次推理可给出多个调用。刚执行的 get_state 不能替旧决定换一张“合法”截图。
      step = { turn: d.turn, number: d.step, frame: executor?.frame(), revision };
    }
    if (event.type === 'tool/call' && !paused && state.phase === 'thinking' && typeof d.callId === 'string' &&
        typeof d.name === 'string' && d.name.startsWith('computer_')) {
      if (!step || (step.turn === d.turn && step.number === d.step && step.revision === revision)) {
        calls.set(d.callId, { name: d.name, frame: step ? step.frame : executor?.frame() });
      }
    }
    if (event.type === 'tool/result') calls.delete(d.message?.source?.callId);
    if (event.type === 'turn/end') {
      calls.clear();
      step = null;
    }
  }

  // 仅注册时传给 CUA 的闭包能调用提前启动。HTTP 的 origin 无法声明 early。
  function admit(name, origin, internal) {
    if (name === 'computer_stop') return null;
    if (origin?.sessionId && retired.has(origin.sessionId)) return '旧会话已终止';
    if (!streamId) return null;
    if (internal && internal === speech && paused && state.armed && state.mode === 'drive') return null;
    if (paused) return '检测到新语音，已暂停操作';
    const call = calls.get(origin?.callId);
    if (!state.armed || state.phase !== 'thinking' || !state.sessionId || state.sessionId !== origin?.sessionId ||
        !origin?.callId || call?.name !== name) return '缺少当前伴随会话的有效工具调用或调用已消费';
    calls.delete(origin.callId);
    if (call.frame !== executor?.frame() && name !== 'computer_get_state') return '调用依据的画面已过期，请以新截图重新推理';
    return null;
  }

  function valid(body) {
    return !!streamId && streamId === body.streamId && Number.isSafeInteger(body.utterance) && body.utterance > 0;
  }

  function start(body) {
    if (!valid(body) || !state.armed || body.utterance <= lastUtterance) return false;
    cancelSpeech();
    if (state.phase !== 'thinking' && !paused) preparedBundle = '';
    lastUtterance = body.utterance;
    speech = { id: lastUtterance, seq: 0, app: '', count: 0, timer: null,
      wasPaused: paused, busy: state.phase === 'thinking' || paused };
    paused = true;
    invalidate('speech');
    return true;
  }

  function partial(body) {
    if (!valid(body) || speech?.id !== body.utterance || !Number.isSafeInteger(body.seq) || body.seq <= speech.seq) return false;
    const s = speech;
    s.seq = body.seq;
    const app = earlyApp(body.text);
    if (app !== s.app) {
      clearTimeout(s.timer);
      if (pendingEarly) executor?.interrupt('partial-revised');
      s.app = app;
      s.count = 0;
      s.since = Date.now();
    }
    if (!app || s.busy || early || pendingEarly || !executor || state.mode !== 'drive') return true;
    s.count++;
    if (s.count !== 2) return true;
    s.timer = setTimeout(() => {
      if (s !== speech || app !== s.app || early || !state.armed || state.mode !== 'drive') return;
      const attempt = { app, status: '启动中' };
      early = attempt;
      pendingEarly = executor.launch(app, s).then(() => { attempt.status = '启动请求已完成，待核对'; },
        e => { attempt.status = e.actionSent ? '启动结果未知，先核对' : '未启动'; })
        .finally(() => { pendingEarly = null; });
    }, Math.max(0, 320 - (Date.now() - s.since)));
    return true;
  }

  function finish(body) {
    if (!valid(body) || speech?.id !== body.utterance) return 'stale';
    const wasPaused = speech.wasPaused;
    cancelSpeech();
    const kind = speechKind(body.text);
    if (pendingEarly && early?.app !== earlyApp(body.text)) executor?.interrupt('partial-revised');
    paused = kind === 'pause' || (wasPaused && (kind === 'progress' ||
      (kind === 'resume' && !/继续|接着做/.test(body.text))));
    return kind;
  }

  return {
    get active() { return !!streamId; },
    get revision() { return revision; },
    get paused() { return paused; },
    get route() { return route; },
    get goal() { return state.userText; },
    get progress() { return progress; },
    get pendingEarly() { return pendingEarly; },
    get preparedBundle() { return preparedBundle; },
    prepared: bundle => { preparedBundle = bundle; },
    bind: bridge => { executor = bridge; },
    enable: () => { streamId = randomUUID(); },
    snapshot: () => ({ realtime: !!streamId, streamId, paused, revision, progress,
      early: early ? early.app + ' ' + early.status : '' }),
    prompt() {
      const note = early ? '\n本次语音中提前尝试启动' + early.app + '，' + early.status + '。' : '';
      early = null;
      return REALTIME_PROMPT + note;
    },
    record: value => { progress = value; },
    predict: (action, signal) => predict(ctx, state.sessionId, state.userText, route, action, signal),
    reset, retire, event, admit, start, partial, finish, invalidate,
  };
}

const OFF_EFFORTS = new Set(['off', 'none', 'disabled']);

function reasoningUnavailable() {
  return Object.assign(new Error('当前模型无法关闭思考，跳过快速预测'), { code: 'fast_reasoning_unavailable' });
}

// 在绑定本次请求的适配器上选档，不改用户的模型或会话设置。
async function prepareFastCall(llm, route, signal, maxTokens = 96) {
  const config = { provider: route.provider, model: route.model, maxTokens };
  let selected;
  const call = await llm.prepareCall(config, signal, (controls, info) => {
    if (!info?.reasoning) return controls;
    selected = info.reasoning.efforts?.find(e => OFF_EFFORTS.has(e.id))?.id;
    if (!selected) throw reasoningUnavailable();
    return { ...controls, reasoningEffort: selected };
  });
  signal.throwIfAborted();
  // 旧版宿主可能不调用 configure。允许无推理选项的普通模型，拒绝宿主仍开启的推理。
  const effective = call.config.reasoningEffort;
  if ((selected && effective !== selected) || (effective !== undefined && !OFF_EFFORTS.has(effective))) {
    throw reasoningUnavailable();
  }
  return call;
}

// 读取主会话实际使用的路由。不发送截图、工具或历史消息，超时/取消/非完整 JSON 一律弃用。
async function predict(ctx, sessionId, goal, route, action, signal, onStreamStart) {
  if (!route || !sessionId || signal.aborted) return null;
  const llm = ctx.get?.('llm') || ctx.llm;
  if (!llm?.prepareCall) return null;
  let call;
  try {
    call = await prepareFastCall(llm, route, signal);
  } catch (error) {
    if (error?.code === 'fast_reasoning_unavailable') return null;
    throw error;
  }
  const input = JSON.stringify({ instruction: goal.slice(0, 500), action });
  const messages = [{ id: randomUUID(), role: 'user', source: { kind: 'dshm-interaction' },
    content: [{ type: 'text', text: input }] }];
  const system = '从 instruction 提取当前操作完成后翻页的条件，输出 JSON 对象。when_text 是要求出现的原文（如“就绪”“加载完成”或指定的缩放百分比），page_button 只取“下一页”或“上一页”。滑块位置和等待的状态文字分开，前者不作为文字条件。两项缺少任一项时只输出 null。不要执行操作或解释。';
  let answer = '';
  onStreamStart?.(call.config.reasoningEffort);
  for await (const chunk of call.stream({ ...call.config, messages, system, sessionId, purpose: 'dshm-interaction', signal })) {
    signal.throwIfAborted();
    if (chunk.type === 'reasoning-delta' && chunk.text) return null;
    if (chunk.type === 'text-delta') answer += chunk.text;
    if (answer.length > 256 || chunk.type === 'tool-call-delta') return null;
    if (chunk.type === 'finish') return chunk.reason?.kind === 'stop' ? JSON.parse(answer) : null;
  }
  return null;
}

// 明确的预览翻页指令才有资格走快捷分支。预测只能补全条件，不能扩大用户给的权限。
function pageIntent(text) {
  const t = compact(text);
  if (/[?？]/.test(text) || !/(预览|文档|阅读|幻灯片|PDF|缩放)/i.test(t) || /别|不|禁止|拒绝|勿|无需|无须|仅|避免|暂停|暂缓|取消|等一下|停止|算了|改成|还是|或者|如果|吗|怎么|如何|是否|提交|授权|支付|发送|删除|购买|密码|登录|表单|下单|确认/.test(t)) return null;
  const page = t.match(/下一页|上一页/g);
  if (page?.length !== 1 || !/(?:然后|再|接着|点(?:击)?(?:一下)?|翻到|切到|进入|打开|前往|转到)(?:上一页|下一页)$/.test(t)) return null;
  if (/能否|可否|能不能|如何|为什么|请问|举例|解释/.test(t)) return null;
  const values = t.match(/\d+(?:\.\d+)?%|加载完成|加载成功|就绪/g);
  if (values?.length !== 1) return null;
  return { page_button: page[0], when_text: values[0] };
}

function followPlan(goal, name, args) {
  const spec = args?.follow_up;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  if (name === 'computer_scroll') {
    const target = typeof spec.until_text === 'string' ? spec.until_text.trim() : '';
    return compact(target) && target.length <= 80 && compact(goal).includes(compact(target)) &&
      !/[?？]|不要|别|不再|停止滚动/.test(goal) ? { target } : null;
  }
  if (!['computer_click', 'computer_drag', 'computer_wait'].includes(name)) return null;
  if (args.modifiers || (args.mouse_button && args.mouse_button !== 'left') || (args.click_count ?? 1) !== 1) return null;
  const intent = pageIntent(goal);
  const anchor = typeof spec.anchor_text === 'string' ? spec.anchor_text.trim() : '';
  if (!intent || anchor.length < 2 || anchor.length > 80 || [intent.when_text, intent.page_button].includes(anchor)) return null;
  if (spec.when_text || spec.page_button) {
    return accepts(intent, spec) ? { anchor, intent, parallel: false } : null;
  }
  if (name === 'computer_click') return null;
  const duration = name === 'computer_wait' ? (args.timeout_ms ?? 3000) : args.duration_ms;
  return Number(duration) >= 600 ? { anchor, intent, parallel: true } : null;
}

function accepts(intent, candidate) {
  return candidate?.page_button === intent.page_button && candidate.when_text === intent.when_text;
}

function pageNumber(raw) {
  const pages = (raw?.lines || []).map(l => String(l.text || '').normalize('NFKC').replace(/\s/g, ''))
    .map(t => /^(?:第)?(\d{1,5})(?:页|\/(\d{1,5}))$/.exec(t)).filter(Boolean);
  return pages.length === 1 ? Number(pages[0][1]) : 0;
}

function sameTarget(a, b) {
  return !!a && !!b && Math.abs(a.x - b.x) <= 3 && Math.abs(a.y - b.y) <= 3;
}

// 按两次采样的开始时刻计时。慢设备上一帧没回来就不启动下一帧，避免请求堆积。
function sampleDelay(polls, changed, readMs = 0) {
  const interval = polls === 0 ? 80 : changed ? 120 : Math.min(320, 80 + 60 * polls);
  return Math.max(24, interval - Math.max(0, readMs));
}

module.exports = {
  createInteraction, earlyApp, speechKind, followPlan, accepts, pageNumber, sameTarget,
  prepareFastCall, predict, pageIntent, sampleDelay,
};
