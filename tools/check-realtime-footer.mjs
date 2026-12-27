/** 执行实际插件注册的侧栏按钮，模拟 React 钩子、宿主 HTTP 和轮询时钟。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';

const source = readFileSync(new URL('../hostcore/plugins/dshm-remote-pc-entry/lib/client.js', import.meta.url), 'utf8');
const endpoint = '/dshm-floating/api/realtime';
const web = readFileSync(new URL('../tablet/src/main/ets/pages/WebApp.ets', import.meta.url), 'utf8');
assert.match(web, /methodList: \[[^\]]*'blockRealtimeMic'/);
const native = web.slice(web.indexOf("'blockRealtimeMic':"), web.indexOf(",'openExternal':", web.indexOf("'blockRealtimeMic':")));
const makeBridge = new Function('AppStorage', 'return ' + stripTypeScriptTypes('({' + native + '});'));

async function mount({ hostname = '127.0.0.1', available = true, status = 200, trusted = true } = {}) {
  const window = Object.assign(new EventTarget(), { location: { hostname } });
  const hooks = [], requests = [], timers = new Set();
  const host = { enabled: false, status };
  const actions = [];
  const bridge = makeBridge.call({ isTrustedBridgeCaller: () => trusted }, {
    setOrCreate(key, blocked) { actions.push([key, blocked]); },
  });
  let cursor, Footer;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.filter(Boolean) }),
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useState(initial) {
      const ref = react.useRef(initial);
      return [ref.current, value => { ref.current = value; }];
    },
    useEffect(setup, deps) {
      const ref = react.useRef();
      if (ref.current && deps.every((dep, i) => Object.is(dep, ref.current.deps[i]))) return;
      ref.current?.cleanup?.();
      ref.current = { deps, cleanup: setup() };
    },
  };
  window.__ModuleLoader__ = { load(module) {
    module.factory(() => react).apply({
      effect: setup => setup(),
      slots: {
        inject: (_, setup) => setup(),
        register(spec, component) {
          if (spec.id !== 'dshm-realtime') return;
          assert.equal(spec.name, 'sidebar.footer.action');
          assert.equal(Footer, undefined, '实时操控入口只能注册一次');
          Footer = component;
        },
      },
    });
  } };
  runInNewContext(source, {
    __DSHM_BRIDGES__: bridge,
    window, document: new EventTarget(), AbortController, setTimeout, clearTimeout,
    setInterval(fn) { timers.add(fn); return fn; },
    clearInterval(fn) { timers.delete(fn); },
    async fetch(url, { method, mode, body }) {
      requests.push({ url, method, mode, body: body && JSON.parse(body) });
      if (method === 'POST') {
        const desired = JSON.parse(body).enabled;
        actions.push(['post', desired]);
        if (host.status === 200) host.enabled = desired;
      }
      return Response.json({ ok: true, available, enabled: host.enabled }, { status: host.status });
    },
  });
  function render(wide = true) { cursor = 0; return Footer({ wide }); }
  assert.equal(render(), null, '确认可用前不能展示入口');
  await flush();
  return { render, host, requests, timers, window, actions };
}

const { render, host, requests, timers, window, actions } = await mount();
const wide = render(), rail = render(false);
assert.equal(wide.type, 'button');
assert.ok(wide.children.some(node => node.type === 'span' && node.children[0] === '实时操控'));
assert.equal(rail.props['data-rail'], '');
assert.deepEqual(rail.children.map(node => node.type), ['svg']);
assert.equal(rail.props['aria-label'], '开启实时操控');
assert.deepEqual(requests.map(r => r.method), ['GET'], '渲染和收折只读');
window.dispatchEvent(new Event('focus'));
await flush();
assert.ok(requests.every(r => r.method === 'GET'), '重新聚焦不能启动实时操控');

await rail.props.onClick();
assert.equal(render().props['aria-pressed'], true);
assert.equal(render().props['aria-label'], '退出实时操控');
await render().props.onClick();
assert.equal(render(false).props['aria-pressed'], false);
assert.equal(timers.size, 0);
assert.deepEqual(actions, [
  ['post', true], ['dshRealtimeMicBlocked', false],
  ['dshRealtimeMicBlocked', true], ['post', false],
], '点击退出先切断原生收音，点击开启只在宿主确认后解锁');
console.log('OK  展开和收折共用一个入口，首次渲染只读，显式点击开启和退出');

await render().props.onClick();
assert.equal(render().props['aria-pressed'], true);
assert.equal(timers.size, 1);
host.enabled = false; // 置顶窗退出时，主窗口不会收到 focus。
for (const tick of timers) tick();
await flush();
assert.equal(render().props['aria-pressed'], false);
assert.equal(timers.size, 0);
assert.deepEqual(requests.filter(r => r.method === 'POST').map(r => r.body),
  [{ enabled: true }, { enabled: false }, { enabled: true }]);
assert.ok(requests.every(r => r.url === endpoint && r.mode === 'same-origin'));
console.log('OK  外部退出自动同步并停止轮询，全程未写普通悬浮球设置');

const failed = await mount();
await failed.render().props.onClick();
failed.host.status = 503;
await failed.render().props.onClick();
failed.window.dispatchEvent(new Event('focus'));
await flush();
assert.deepEqual(failed.actions.slice(2), [['dshRealtimeMicBlocked', true], ['post', false]]);
const untrusted = await mount({ trusted: false });
await untrusted.render().props.onClick();
await untrusted.render().props.onClick();
assert.deepEqual(untrusted.actions, [['post', true], ['post', false]]);
console.log('OK  退出请求失败仍停麦，被动刷新不解锁，非可信页面不能修改原生收音状态');

for (const options of [{ available: false }, { status: 404 }, { hostname: 'remote.example' }]) {
  const page = await mount(options);
  page.window.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(page.render(), null);
  assert.equal(page.render(false), null);
  assert.equal(page.timers.size, 0);
  if (options.hostname) assert.equal(page.requests.length, 0);
  else assert.ok(page.requests.length && page.requests.every(r => r.method === 'GET'));
}
console.log('OK  不可用、接口缺失和远程页面隐藏入口，远程页面不请求本机状态');
