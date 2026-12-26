'use strict';
/*
 * 设备操控 —— HDC 授权认证连接（宿主侧，纯 JS）。
 *
 * 端侧 hdcd 在 127.0.0.1:<port> 上监听；本模块用与官方 hdc 相同的线协议完成：
 *   帧头("HW", 11B) + protobuf PayloadProtect + protobuf SessionHandShake。
 * 认证流程（与 daemon.cpp / server.cpp 对齐）：
 *   1. 主机先发 AUTH_NONE，携带 authtype=1(RSA_3072_SHA512) 的 ASCII TLV；
 *   2. daemon 回 AUTH_PUBLICKEY，主机发 hostname + '\f' + SPKI PEM 公钥；
 *   3. daemon 回 AUTH_SIGNATURE，buf 为 20B token，主机用 RSA-SHA512 签名后 base64 回传；
 *   4. daemon 回 AUTH_OK（已信任/免认证设备可能直接回 AUTH_OK）。
 * 私钥只落应用沙箱（0700/0600），不写日志、不返回给网页。
 */
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const HANDSHAKE_CMD = 1;
const AUTH_NONE = 0;
const AUTH_SIGNATURE = 2;
const AUTH_PUBLICKEY = 3;
const AUTH_OK = 4;
const AUTH_FAIL = 5;
const FRAME_HEADER_SIZE = 11;
const VERSION = 'Ver: 3.0.0b';
const DEFAULT_TIMEOUT_MS = 60000;

function varint(value) {
  const out = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function pbKey(field, wireType) {
  return varint(((field << 3) | wireType) >>> 0);
}

function pbVarint(field, value) {
  return Buffer.concat([pbKey(field, 0), varint(value)]);
}

function pbBytes(field, buffer) {
  const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8');
  return Buffer.concat([pbKey(field, 2), varint(body.length), body]);
}

function encodeHandshake(fields) {
  const parts = [];
  if (fields.banner) parts.push(pbBytes(1, fields.banner));
  parts.push(pbVarint(2, fields.authType));
  parts.push(pbVarint(3, fields.sessionId >>> 0));
  if (fields.connectKey) parts.push(pbBytes(4, fields.connectKey));
  if (fields.buf && fields.buf.length > 0) parts.push(pbBytes(5, fields.buf));
  if (fields.version) parts.push(pbBytes(6, fields.version));
  return Buffer.concat(parts);
}

function encodeProtect(channelId, commandFlag) {
  return Buffer.concat([
    pbVarint(1, channelId),
    pbVarint(2, commandFlag),
    pbVarint(3, 0),
    pbVarint(4, 9),
  ]);
}

function makeFrame(channelId, commandFlag, payload) {
  const protect = encodeProtect(channelId, commandFlag);
  const head = Buffer.alloc(FRAME_HEADER_SIZE);
  head.write('HW', 0, 'latin1');
  head[2] = 0;
  head[3] = 0;
  head[4] = 1;
  head.writeUInt16BE(protect.length, 5);
  head.writeUInt32BE(payload.length, 7);
  return Buffer.concat([head, protect, payload]);
}

function tlv(tagText, value) {
  const tag = String(tagText).padEnd(16, ' ').slice(0, 16);
  const len = String(String(value).length).padEnd(16, ' ').slice(0, 16);
  return Buffer.from(tag + len + value, 'utf8');
}

function readVarint(buffer, offset) {
  let result = 0;
  let shift = 0;
  while (offset < buffer.length) {
    const byte = buffer[offset++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result >>> 0, offset];
    shift += 7;
    if (shift > 35) return [null, offset];
  }
  return [null, offset];
}

function decodeHandshake(buffer) {
  const out = { banner: '', authType: 0, sessionId: 0, connectKey: '', buf: Buffer.alloc(0), version: '' };
  let offset = 0;
  while (offset < buffer.length) {
    let key;
    [key, offset] = readVarint(buffer, offset);
    if (key === null) break;
    const field = key >>> 3;
    const wireType = key & 7;
    if (wireType === 0) {
      let value;
      [value, offset] = readVarint(buffer, offset);
      if (field === 2) out.authType = value;
      else if (field === 3) out.sessionId = value;
    } else if (wireType === 2) {
      let length;
      [length, offset] = readVarint(buffer, offset);
      if (length === null || offset + length > buffer.length) break;
      const value = buffer.subarray(offset, offset + length);
      offset += length;
      if (field === 1) out.banner = value.toString('utf8');
      else if (field === 4) out.connectKey = value.toString('utf8');
      else if (field === 5) out.buf = Buffer.from(value);
      else if (field === 6) out.version = value.toString('utf8');
    } else {
      break;
    }
  }
  return out;
}

function decodeProtect(buffer) {
  const out = { channelId: 0, commandFlag: 0, checkSum: 0, vCode: 0 };
  let offset = 0;
  while (offset < buffer.length) {
    let key;
    [key, offset] = readVarint(buffer, offset);
    if (key === null) break;
    const field = key >>> 3;
    const wireType = key & 7;
    if (wireType === 0) {
      let value;
      [value, offset] = readVarint(buffer, offset);
      if (field === 1) out.channelId = value;
      else if (field === 2) out.commandFlag = value;
      else if (field === 3) out.checkSum = value;
      else if (field === 4) out.vCode = value;
    } else {
      break;
    }
  }
  return out;
}

function ensureKeyPair(keyDir) {
  const privatePath = path.join(keyDir, 'private.pem');
  const publicPath = path.join(keyDir, 'public.pem');
  try {
    const publicKey = fs.readFileSync(publicPath, 'utf8');
    const privateKey = fs.readFileSync(privatePath, 'utf8');
    if (publicKey.includes('BEGIN PUBLIC KEY') && privateKey.includes('BEGIN PRIVATE KEY')) {
      return { publicKey, privateKey };
    }
  } catch (e) {
    /* 首次运行或文件不完整：重新生成 */
  }
  const pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(keyDir, 0o700); } catch (e) { /* 忽略不支持 chmod 的挂载 */ }
  fs.writeFileSync(privatePath, pair.privateKey, { mode: 0o600 });
  fs.writeFileSync(publicPath, pair.publicKey, { mode: 0o644 });
  try { fs.chmodSync(privatePath, 0o600); } catch (e) { /* 同上 */ }
  return pair;
}

function signToken(privateKey, token) {
  // daemon 用 RSA_PKCS1_PSS_PADDING + SHA512 + SALTLEN_AUTO 校验。
  return crypto.sign('sha512', token, {
    key: privateKey,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  }).toString('base64');
}

/** 解析握手 buf 里的 ASCII TLV（tag 16B + len 16B + value）。 */
function parseTlvMap(buffer) {
  const text = buffer.toString('latin1');
  const map = new Map();
  let offset = 0;
  while (offset + 32 <= text.length) {
    const tag = text.slice(offset, offset + 16).trim();
    const len = Number.parseInt(text.slice(offset + 16, offset + 32).trim(), 10);
    offset += 32;
    if (!Number.isFinite(len) || len < 0 || offset + len > text.length) break;
    map.set(tag, Buffer.from(text.slice(offset, offset + len), 'latin1'));
    offset += len;
  }
  return map;
}

/**
 * 连接并完成认证；成功时返回仍然存活的 connection（可用于后续 shell）。
 * AUTH_OK 只有 daemonauthstatus=SUCCESS 才算最终成功；DAEMON_UNAUTH 是
 * “等待用户在手机上确认”的中间通知，必须继续等 SIGNATURE 挑战。
 */
function connectAndAuth(port, options) {
  const opts = options || {};
  const keyDir = opts.keyDir;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const keyPair = ensureKeyPair(keyDir);
  const hostname = os.hostname() || 'dshm';
  const sessionId = crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  const channelId = 1;

  return new Promise((resolve) => {
    let settled = false;
    let authed = false;
    let closed = false;
    let stage = 'connect';
    let buffer = Buffer.alloc(0);
    // 认证使用通道 1。每个 shell 命令独占新通道，迟到的回包不能算到下一条命令。
    let nextChannel = 2;
    const pending = new Map();
    let socket = null;
    let timer = null;
    const finish = (result) => {
      if (closed) return;
      settled = true;
      closed = true;
      if (timer !== null) clearTimeout(timer);
      for (const request of pending.values()) request.end(result.error || '连接已关闭');
      try { if (socket) socket.destroy(); } catch (e) { /* ignore */ }
      resolve(result);
    };
    const connection = {
      get closed() { return closed || socket.destroyed; },
      exec(command, execTimeoutMs, onDispatch) {
        return new Promise((execResolve) => {
          if (connection.closed) { execResolve({ ok: false, error: '会话已关闭' }); return; }
          const cmdChannel = nextChannel++;
          const chunks = [];
          const end = (error) => {
            if (!pending.delete(cmdChannel)) return;
            clearTimeout(execTimer);
            // UTF-8 字符可能横跨两条 CMD_KERNEL_ECHO_RAW。
            const output = Buffer.concat(chunks).toString('utf8');
            execResolve(error ? { ok: false, error, output } : { ok: true, output });
          };
          const execTimer = setTimeout(() => {
            end('命令执行超时');
            connection.close();
          }, Number.isFinite(execTimeoutMs) ? execTimeoutMs : 30000);
          pending.set(cmdChannel, { chunks, end });
          const data = Buffer.isBuffer(command) ? command : Buffer.from(String(command), 'utf8');
          socket.write(makeFrame(cmdChannel, 1001, data));
          onDispatch?.();
        });
      },
      close() {
        finish({ ok: false, error: '会话已关闭' });
      },
    };

    socket = net.connect({ host: opts.host || '127.0.0.1', port }, () => {
      stage = 'handshake';
      const handshake = encodeHandshake({
        banner: 'OHOS HDC',
        authType: AUTH_NONE,
        sessionId,
        connectKey: `dshm:${port}`,
        buf: tlv('authtype', '1'),
        version: VERSION,
      });
      socket.write(makeFrame(channelId, HANDSHAKE_CMD, handshake));
    });
    timer = setTimeout(() => {
      finish({ ok: false, stage, error: '认证超时：请确认已在手机上允许调试' });
    }, timeoutMs);
    if (opts.signal) {
      const abort = () => connection.close();
      opts.signal.addEventListener('abort', abort, { once: true });
      socket.once('close', () => opts.signal.removeEventListener('abort', abort));
      if (opts.signal.aborted) abort();
    }

    const sendHandshake = (authType, payload) => {
      const handshake = encodeHandshake({
        banner: 'OHOS HDC',
        authType,
        sessionId,
        connectKey: `dshm:${port}`,
        buf: payload,
        version: VERSION,
      });
      socket.write(makeFrame(channelId, HANDSHAKE_CMD, handshake));
    };

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= FRAME_HEADER_SIZE) {
        if (buffer.subarray(0, 2).toString('latin1') !== 'HW') {
          finish({ ok: false, stage, error: 'hdc 帧头不匹配' });
          return;
        }
        const headSize = buffer.readUInt16BE(5);
        const dataSize = buffer.readUInt32BE(7);
        const total = FRAME_HEADER_SIZE + headSize + dataSize;
        if (buffer.length < total) return;
        const protect = decodeProtect(buffer.subarray(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + headSize));
        const payload = buffer.subarray(FRAME_HEADER_SIZE + headSize, total);
        buffer = buffer.subarray(total);
        if (authed) {
          const request = pending.get(protect.channelId);
          if (protect.commandFlag === 10) request?.chunks.push(payload);
          if (protect.commandFlag === 9 && payload[0] === 0) request?.end('HDC 命令失败');
          if (protect.commandFlag === 2) {
            // 与 hdc server 一致，确认关闭本通道，让连接可以继续服务其他命令。
            if (payload[0] > 0 && !connection.closed) {
              socket.write(makeFrame(protect.channelId, 2, Buffer.from([payload[0] - 1])));
            }
            request?.end();
          }
          continue;
        }
        // 认证阶段只看握手命令；通道关闭/状态帧一律忽略。
        if (protect.commandFlag !== HANDSHAKE_CMD) continue;
        const handshake = decodeHandshake(payload);
        if (handshake.authType === AUTH_PUBLICKEY) {
          stage = 'publickey';
          const body = Buffer.concat([
            Buffer.from(hostname, 'utf8'),
            Buffer.from('\f', 'utf8'),
            Buffer.from(keyPair.publicKey, 'utf8'),
          ]);
          sendHandshake(AUTH_PUBLICKEY, body);
        } else if (handshake.authType === AUTH_SIGNATURE) {
          stage = 'signature';
          const signature = signToken(keyPair.privateKey, handshake.buf);
          sendHandshake(AUTH_SIGNATURE, Buffer.from(signature, 'utf8'));
        } else if (handshake.authType === AUTH_OK) {
          const status = parseTlvMap(handshake.buf).get('daemonauthstatus');
          const statusText = status ? status.toString('utf8') : '';
          if (statusText === 'SUCCESS') {
            authed = true;
            stage = 'ok';
            if (timer !== null) clearTimeout(timer);
            timer = null;
            if (settled) return;
            settled = true;
            resolve({ ok: true, stage: 'ok', connection });
          } else {
            // DAEMON_UNAUTH：等待用户点“允许”，继续等 SIGNATURE。
            stage = 'waiting-user';
          }
        } else if (handshake.authType === AUTH_FAIL) {
          const message = handshake.buf.toString('utf8').trim();
          finish({ ok: false, stage: 'auth', error: message || '设备未授权' });
          return;
        }
      }
    });
    socket.on('error', (error) => {
      finish({ ok: false, stage, error: `连接失败：${error.code || error.message}` });
    });
    socket.on('close', () => {
      finish({ ok: false, stage, error: authed ? '命令执行时连接断开' : '连接被对端关闭（未完成认证）' });
    });
  });
}

/** 仅完成认证，随后关闭连接。 */
async function authenticate(port, options) {
  const result = await connectAndAuth(port, options);
  if (result.ok) {
    result.connection.close();
    return { ok: true, stage: 'ok' };
  }
  return result;
}

/**
 * 只在同一轮实时交互内显式共享认证。主机、端口和密钥目录首次使用后固定。
 * 断开或超时会结束此连接上所有尚未完成的命令，不能重发可能已生效的输入。
 */
function createHdcSession({ idleMs = 3000 } = {}) {
  const ttl = Number.isFinite(idleMs) ? Math.min(10000, Math.max(1, idleMs)) : 3000;
  let endpoint;
  let connected;
  let opening;
  let active = 0;
  let timer;
  const lifetime = new AbortController();
  return {
    close() {
      clearTimeout(timer);
      lifetime.abort();
      connected = null;
    },
    async exec(port, command, opts) {
      const identity = JSON.stringify([opts.host || '127.0.0.1', port, opts.keyDir]);
      if (lifetime.signal.aborted || opts.signal?.aborted) return { ok: false, error: '会话已取消' };
      if (!endpoint) endpoint = identity;
      if (identity !== endpoint) return { ok: false, error: 'HDC 连接目标已变化，请重新授权' };
      clearTimeout(timer);
      active++;
      try {
        if (!connected || connected.closed) {
          if (!opening) {
            opening = connectAndAuth(port, { ...opts, signal: lifetime.signal })
              .finally(() => { opening = null; });
          }
          const result = await opening;
          if (!result.ok) return result;
          connected = result.connection;
        }
        if (lifetime.signal.aborted || opts.signal?.aborted) return { ok: false, error: '会话已取消' };
        return await connected.exec(command, opts.commandTimeoutMs, opts.onDispatch);
      } finally {
        active--;
        if (!active && connected && !lifetime.signal.aborted) {
          timer = setTimeout(() => {
            connected.close();
            connected = null;
          }, ttl);
          timer.unref?.();
        }
      }
    },
  };
}

/** 默认仍用独立短连接。快速执行可传入本轮专用的 session。 */
async function runShell(port, command, options) {
  const opts = options || {};
  let reply;
  if (opts.session) {
    reply = await opts.session.exec(port, command, opts);
  } else {
    const result = await connectAndAuth(port, opts);
    if (!result.ok) return result;
    try {
      reply = await result.connection.exec(command, opts.commandTimeoutMs);
    } finally {
      result.connection.close();
    }
  }
  // 通道关闭只表示收完响应。uitest 也会用普通输出报告注入失败。
  if (reply.ok && /^uitest\s+uiInput\s/.test(command)) {
    const status = reply.output.replace(/\0+$/, '').trim().replace(/^no error[.!]?\s*$/gim, '');
    if (/\berror(?:code)?\b|\bfail(?:ed|ure)?\b|invalid\s|permission denied|not found|usage:|失败|错误/i.test(status)) {
      return { ok: false, error: 'uitest 输入未成功，请重新观察界面' };
    }
  }
  return reply;
}

const observations = new Map();

function parseBounds(bounds) {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(String(bounds || ''));
  if (match === null) return null;
  const x1 = Number(match[1]);
  const y1 = Number(match[2]);
  const x2 = Number(match[3]);
  const y2 = Number(match[4]);
  return { x1, y1, x2, y2, cx: Math.floor((x1 + x2) / 2), cy: Math.floor((y1 + y2) / 2) };
}

function findLayoutAttribute(node, key) {
  if (node === null || typeof node !== 'object') return '';
  const attributes = node.attributes && typeof node.attributes === 'object' ? node.attributes : {};
  if (typeof attributes[key] === 'string' && attributes[key].length > 0) return attributes[key];
  const children = Array.isArray(node.children) ? node.children : [];
  for (const child of children) {
    const found = findLayoutAttribute(child, key);
    if (found.length > 0) return found;
  }
  return '';
}

// dumpLayout 可能在窗口 root 外额外包装一层容器。只接受唯一聚焦的窗口。
function activeLayoutWindow(tree, bundle) {
  const roots = tree?.attributes?.type === 'root' ? [tree] :
    (Array.isArray(tree?.children) ? tree.children : []);
  const focused = roots.filter(node => {
    const a = node?.attributes;
    return a?.type === 'root' && a.focused === 'true' && (!bundle || a.bundleName === bundle);
  });
  if (focused.length !== 1) return null;
  const root = focused[0];
  const a = root.attributes;
  const rect = parseBounds(a.bounds);
  if (typeof a.bundleName !== 'string' || !a.bundleName || !/^\d+$/.test(String(a.hostWindowId)) ||
      !rect || rect.x1 >= rect.x2 || rect.y1 >= rect.y2) return null;
  return { root, bundle: a.bundleName, id: String(a.hostWindowId), focused: true, bounds: a.bounds };
}

function flattenLayout(node, out, selected, includeIds, webRootId) {
  if (node === null || typeof node !== 'object') return out;
  const attributes = node.attributes && typeof node.attributes === 'object' ? node.attributes : {};
  if (selected && node !== selected.root &&
      (attributes.type === 'root' || (attributes.bundleName && attributes.bundleName !== selected.bundle) ||
        (attributes.hostWindowId && String(attributes.hostWindowId) !== selected.id))) return out;
  const text = typeof attributes.text === 'string' ? attributes.text : '';
  if (includeIds && selected?.bundle === 'com.huawei.hmos.browser' && attributes.type === 'rootWebArea') {
    webRootId = attributes.accessibilityId;
  }
  const label = [attributes.accessibilityText, attributes.description, attributes.contentDescription, attributes['content-desc']]
    .find((value) => typeof value === 'string' && value.length > 0) || '';
  if (text.length > 0 || attributes.type || attributes.accessibilityId || label) {
    out.push({
      text,
      label,
      type: typeof attributes.type === 'string' ? attributes.type : '',
      id: typeof attributes.accessibilityId === 'string' ? attributes.accessibilityId : '',
      ...(webRootId ? { webRootId, webState: [attributes.enabled, attributes.checked, attributes.selected,
        attributes.focused, attributes.visible, attributes.hint] } : {}),
      ...(includeIds && typeof attributes.id === 'string' && attributes.id ? { componentId: attributes.id } : {}),
      ...(includeIds && !webRootId && /^(TextInput|TextField|Search)$/.test(attributes.type)
        ? { focused: attributes.focused } : {}),
      ...(includeIds ? { enabled: attributes.enabled, visible: attributes.visible, selected: attributes.selected } : {}),
      bounds: typeof attributes.bounds === 'string' ? attributes.bounds : '',
      clickable: String(attributes.clickable).toLowerCase() === 'true',
    });
  }
  const children = Array.isArray(node.children) ? node.children : [];
  for (const child of children) flattenLayout(child, out, selected, includeIds, webRootId);
  return out;
}

/** 读取当前界面布局树（可见节点）。 */
function validBundleFilter(filter) {
  return filter === undefined || (typeof filter === 'string' && filter.length <= 128 &&
    /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/.test(filter));
}

async function observe(port, options) {
  const opts = options || {};
  const filter = opts.bundle;
  const includeWindow = opts.includeWindow === true;
  if (!validBundleFilter(filter)) {
    return { ok: false, error: '布局 bundleName 非法' };
  }
  const host = opts.host || '127.0.0.1';
  const now = Date.now();
  for (const [id, entry] of observations) {
    if (now - entry.capturedAt > 30000) observations.delete(id);
  }
  if (opts.snapshotId) {
    const entry = observations.get(opts.snapshotId);
    if (!entry || entry.port !== port || entry.host !== host || entry.filter !== filter ||
        entry.includeWindow !== includeWindow) {
      return { ok: false, error: '界面快照已过期，请重新读取第一页' };
    }
    return entry.result;
  }
  const snapshotId = crypto.randomBytes(16).toString('hex');
  const layoutPath = `/data/local/tmp/dshm_layout_${snapshotId}.json`;
  const scope = filter ? ` -b ${filter}` : '';
  const cat = await runShell(port,
    `uitest dumpLayout${scope} -p ${layoutPath} > /dev/null && toybox cat ${layoutPath}; toybox rm -f ${layoutPath}`, opts);
  if (!cat.ok) return cat;
  let root;
  try { root = JSON.parse(cat.output); } catch (e) { return { ok: false, error: '布局 JSON 解析失败' }; }
  const selected = filter || includeWindow ? activeLayoutWindow(root, filter) : null;
  if (filter && !selected) return { ok: false, error: '未找到指定应用唯一的前台窗口' };
  const layout = selected?.root || root;
  const nodes = flattenLayout(layout, [], selected, includeWindow).filter((node) => node.text.length > 0 || node.clickable || node.id.length > 0 || node.label.length > 0 || node.type.length > 0);
  const capturedAt = Date.now();
  const bundle = selected?.bundle || findLayoutAttribute(layout, 'bundleName');
  const page = findLayoutAttribute(layout, 'pagePath');
  /* 无障碍“单击聚焦、双击执行”模式：界面会带「单指双击即可执行」提示。
     这种模式下 uitest click 只聚焦不激活，必须改用 doubleClick。 */
  const doubleTapHint = /单指双击即可执行|双击即可执行|双击激活|double[ -]?tap/i;
  const accessibilityDoubleTap = nodes.some((node) =>
    doubleTapHint.test(node.text) || doubleTapHint.test(node.label) || doubleTapHint.test(node.id));
  const result = { ok: true, bundle, page, nodes, snapshotId, capturedAt, accessibilityDoubleTap };
  if (includeWindow) {
    result.window = selected ? { bundle: selected.bundle, id: selected.id, focused: true, bounds: selected.bounds } : null;
  }
  if (!opts.transient && !opts.signal?.aborted) rememberFrame(port, opts, result);
  return result;
}

// 预读、校验的中间帧不挤掉模型仍在翻页的快照。只有实际交回的完整帧才可分页。
function rememberFrame(port, opts, result) {
  if (observations.size >= 8) observations.delete(observations.keys().next().value);
  observations.set(result.snapshotId, { port, host: opts.host || '127.0.0.1', filter: opts.bundle,
    includeWindow: opts.includeWindow === true, capturedAt: result.capturedAt, result });
}

// 仅供动作后变化检测。截图尺寸与物理屏幕尺寸不同，按同一轮回执中的显示器映射窗口。
const SAMPLE_WIDTH = 300, SAMPLE_HEIGHT = 200;
function screenRegion(header, windows, bundlePid) {
  const display = /^process: display (\d+), file type: jpeg, width: (\d+), height: (\d+)\s*$/m.exec(header);
  const focus = [...windows.matchAll(/^Focus window:[ \t]*(\d+)[ \t]*\r?$/gm)];
  if (!display || focus.length !== 1) return null;
  const id = focus[0][1], w = Number(display[2]), h = Number(display[3]);
  if (!(w > 0 && h > 0 && w <= 32768 && h <= 32768)) return null;
  const balls = [];
  let rect;
  // WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [x y w h] [offset] [scale pivot]
  for (const line of windows.split('\n')) {
    const row = /^\s*(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+\s+\d+\s+\S+\s+-?\d+\s+-?\d+\s+\[\s*(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s*\](.*)$/.exec(line.trimEnd());
    if (!row || row[2] !== display[1] || (row[4] !== id && row[1] !== 'DshFloatingBall')) continue;
    const [x, y, width, height] = row.slice(5, 9).map(Number);
    if (!width || !height) continue;
    const box = { left: x, top: y, right: x + width, bottom: y + height };
    if (row[1] === 'DshFloatingBall') { balls.push(box); continue; }
    // 变换中的窗口无法靠原始矩形可靠定位，交回布局读取。
    if (bundlePid !== undefined && row[3] !== bundlePid) return null;
    if (rect || !/^\s*\[\s*0\s+0\s*\]\s*\[\s*1(?:\.0+)?\s+1(?:\.0+)?\s+/.test(row[9])) return null;
    rect = box;
  }
  if (!rect) return null;
  const geometry = [display[1], w, h, rect.left, rect.top, rect.right, rect.bottom].join(',');
  return { id, w, h, rect, balls, geometry };
}

function screenSamples(gray, region) {
  const { id, w, h, rect, balls, geometry } = region;
  const sx = w / SAMPLE_WIDTH, sy = h / SAMPLE_HEIGHT;
  const samples = new Uint8Array(SAMPLE_WIDTH * SAMPLE_HEIGHT);
  const left = Math.max(3, Math.ceil(rect.left / sx) + 1);
  const top = Math.max(7, Math.ceil(rect.top / sy) + 1);
  const right = Math.min(SAMPLE_WIDTH - 3, Math.floor(rect.right / sx) - 1);
  const bottom = Math.min(SAMPLE_HEIGHT - 7, Math.floor(rect.bottom / sy) - 1);
  let valid = 0;
  // 0 表示遮罩，真实黑色映射为 1。比较相邻两帧时只使用两帧都有效的位置。
  for (let y = top; y < bottom; y++) {
    const row = y * SAMPLE_WIDTH;
    for (let i = row + left; i < row + right; i++) {
      samples[i] = gray[i] || 1;
      valid++;
    }
  }
  for (const ball of balls) {
    const x1 = Math.max(left, Math.floor(ball.left / sx) - 2);
    const x2 = Math.min(right, Math.ceil(ball.right / sx) + 2);
    const y1 = Math.max(top, Math.floor(ball.top / sy) - 2);
    const y2 = Math.min(bottom, Math.ceil(ball.bottom / sy) + 2);
    for (let y = y1; y < y2; y++) {
      const row = y * SAMPLE_WIDTH;
      for (let i = row + x1; i < row + x2; i++) {
        if (samples[i]) valid--;
        samples[i] = 0;
      }
    }
  }
  if (valid < 64) return { ok: false, code: 'screen_region' };
  return { ok: true, window: id, geometry, masked: true, samples };
}

async function sampleScreen(port, opts, loadSharp) {
  try {
    opts.signal?.throwIfAborted();
    if (!validBundleFilter(opts.bundle)) return { ok: false, code: 'screen_scope' };
    const sharp = loadSharp();
    if (typeof sharp !== 'function' || sharp.dshmSharpLoadError) return { ok: false, code: 'screen_decoder' };
    const file = '/data/local/tmp/dshm_screen_' + crypto.randomBytes(16).toString('hex') + '.jpeg';
    // 从窗口表核对请求包名对应的唯一进程。子进程、多实例或不确定时回退真实布局。
    const scope = opts.bundle ? " && echo DSHM_PID && toybox pidof '" + opts.bundle + "'" : '';
    // HDC 只返回 UTF-8 文本。退出或中断时只清理本次的随机文件。
    const cmd = "umask 077; trap 'toybox rm -f " + file + "' EXIT; trap 'exit 1' HUP INT TERM; " +
      'snapshot_display -w 300 -h 200 -f ' + file + ' && test -s ' + file +
      ' && test "$(toybox wc -c < ' + file + ')" -le 131072' +
      ' && echo DSHM_SAMPLE && toybox base64 ' + file + ' && toybox rm -f ' + file +
      " && echo && echo DSHM_WINDOWS && hidumper -s WindowManagerService -a '-a'" + scope;
    const reply = await runShell(port, cmd, { ...opts, onDispatch: undefined });
    opts.signal?.throwIfAborted();
    if (!reply.ok) return { ok: false, code: 'screen_capture' };
    const parts = reply.output.split(/^DSHM_(?:SAMPLE|WINDOWS|PID)\r?$/m);
    if (parts.length !== (scope ? 4 : 3)) return { ok: false, code: 'screen_capture' };
    const region = screenRegion(parts[0], parts[2], parts[3]?.trim());
    if (!region) return { ok: false, code: 'screen_window' };
    const encoded = parts[1].replace(/\s/g, '');
    if (!encoded.length || encoded.length > 174764 || encoded.length % 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return { ok: false, code: 'screen_image' };
    const image = Buffer.from(encoded, 'base64');
    if (image[0] !== 0xff || image[1] !== 0xd8 || image.at(-2) !== 0xff || image.at(-1) !== 0xd9) {
      return { ok: false, code: 'screen_image' };
    }
    const { data, info } = await sharp(image, { limitInputPixels: SAMPLE_WIDTH * SAMPLE_HEIGHT })
      .greyscale().raw().toBuffer({ resolveWithObject: true });
    opts.signal?.throwIfAborted();
    if (info.width !== SAMPLE_WIDTH || info.height !== SAMPLE_HEIGHT || info.channels !== 1 ||
        data.length !== SAMPLE_WIDTH * SAMPLE_HEIGHT) return { ok: false, code: 'screen_size' };
    return screenSamples(data, region);
  } catch {
    return { ok: false, code: opts.signal?.aborted ? 'screen_cancelled' : 'screen_unavailable' };
  }
}

// 仅在宿主核对过布局和窗口后使用。未知回执不能降级重试，避免重复输入。
async function quickTouch(port, command, receipt, opts) {
  const reply = await runShell(port, command, { ...opts, commandTimeoutMs: 2500 });
  if (!reply.ok) return reply;
  if (!reply.output.includes(receipt) || /error|failed|denied|invalid|usage:|失败|错误/i.test(reply.output)) {
    return { ok: false, error: '快速触摸回执异常，请重新观察，不要重复操作', action_sent: true };
  }
  return { ok: true, output: '' };
}

/** 点击：优先按坐标；否则按文本模糊匹配可点击节点的中心。 */
async function tap(port, target, options) {
  const opts = options || {};
  const explicitDouble = typeof target.doubleClick === 'boolean' ? target.doubleClick : undefined;
  let observation = null;
  let x = 0;
  let y = 0;
  let hitText = '';
  if (Number.isInteger(target.x) && Number.isInteger(target.y)) {
    x = target.x;
    y = target.y;
    /* 自动模式（未显式指定 doubleClick）需要读当前界面判断是否处于双击激活模式。 */
    if (explicitDouble === undefined) {
      const snap = await observe(port, opts);
      if (snap.ok) observation = snap;
    }
  } else {
    const wanted = typeof target.text === 'string' ? target.text.trim() : '';
    if (wanted.length === 0) return { ok: false, error: '缺少 text 或坐标' };
    observation = await observe(port, opts);
    if (!observation.ok) return observation;
    /* 布局树里文字可能落在 text，也可能只在 label/accessibilityText（弹窗按钮很常见）。
       旧实现只匹配 node.text，导致 observe 能看到的「知道了」按钮 tap 却报未找到文本。 */
    const normalized = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const wantedText = normalized(wanted);
    const wantedLower = wantedText.toLowerCase();
    const matchNode = (node) => {
      const haystack = [normalized(node.text), normalized(node.label), normalized(node.id)].join('\n');
      return haystack.includes(wanted) || haystack.toLowerCase().includes(wantedLower);
    };
    const matches = observation.nodes.filter(matchNode);
    const hit = matches.find((node) => node.clickable)
      || matches.find((node) => normalized(node.text) === wantedText || normalized(node.label) === wantedText)
      || matches[0];
    if (!hit) return { ok: false, error: `未找到文本：${wanted}（当前界面 ${observation.nodes.length} 个节点）` };
    const bounds = parseBounds(hit.bounds);
    if (bounds === null) return { ok: false, error: '目标节点没有坐标' };
    x = bounds.cx;
    y = bounds.cy;
    hitText = hit.text;
  }
  const obstacle = opts.blocked?.(x, y);
  if (obstacle) return obstacle;
  const useDouble = explicitDouble === true
    || (explicitDouble === undefined && observation !== null && observation.accessibilityDoubleTap === true);
  const verb = useDouble ? 'doubleClick' : 'click';
  const result = opts.fastInput && !useDouble
    ? await quickTouch(port, `uinput -T -c ${x} ${y} 55`, `click coordinate: (${x}, ${y})`, opts)
    : await runShell(port, `uitest uiInput ${verb} ${x} ${y}`, opts);
  return {
    ...result,
    ...(hitText.length > 0 ? { hit: hitText } : {}),
    x,
    y,
    doubleClick: useDouble,
    accessibilityDoubleTap: observation !== null && observation.accessibilityDoubleTap === true,
  };
}

/** 滑动：方向式（up/down/left/right）或显式起止坐标。 */
async function swipe(port, params, options) {
  const opts = options || {};
  const screenWidth = 1280;
  const screenHeight = 2832;
  let x1, y1, x2, y2;
  if ([params.x1, params.y1, params.x2, params.y2].every((v) => Number.isInteger(v))) {
    ({ x1, y1, x2, y2 } = params);
  } else {
    const cx = Math.floor(screenWidth / 2);
    const cy = Math.floor(screenHeight / 2);
    const dx = Math.floor(screenWidth / 4);
    const dy = Math.floor(screenHeight / 5);
    const direction = String(params.direction || '').toLowerCase();
    if (direction === 'up') { x1 = cx; y1 = cy + dy; x2 = cx; y2 = cy - dy; }
    else if (direction === 'down') { x1 = cx; y1 = cy - dy; x2 = cx; y2 = cy + dy; }
    else if (direction === 'left') { x1 = cx + dx; y1 = cy; x2 = cx - dx; y2 = cy; }
    else if (direction === 'right') { x1 = cx - dx; y1 = cy; x2 = cx + dx; y2 = cy; }
    else return { ok: false, error: 'direction 必须是 up/down/left/right' };
  }
  const obstacle = opts.blocked?.(x1, y1) || opts.blocked?.(x2, y2);
  if (obstacle) return obstacle;
  if (opts.fastInput) {
    return quickTouch(port, `uinput -T -m ${x1} ${y1} ${x2} ${y2} 250`,
      `startX:${x1}, startY:${y1}, endX:${x2}, endY:${y2}`, opts);
  }
  return runShell(port, `uitest uiInput swipe ${x1} ${y1} ${x2} ${y2}`, opts);
}

const ALLOWED_KEYS = new Set(['Back', 'Home', 'Power']);
/** 按键。 */
async function key(port, name, options) {
  if (!ALLOWED_KEYS.has(name)) return { ok: false, error: 'key 只允许 Back/Home/Power' };
  return runShell(port, `uitest uiInput keyEvent ${name}`, options || {});
}

/** 向当前焦点输入文本（禁止引号/组合符，避免命令注入）。 */
async function inputText(port, text, options) {
  const value = String(text || '');
  if (value.length === 0) return { ok: false, error: '文本为空' };
  if (/['"`;&|$<>]/.test(value)) return { ok: false, error: '文本含不支持的字符' };
  return runShell(port, `uitest uiInput text '${value}'`, options || {});
}

// bm 可能把主入口写成包名限定的名称，而 aa 需要 abilityInfos 中的实际名称。
// 只取目标包入口模块中唯一、可见的主入口，不从其他模块猜测。
function declaredLauncher(output, bundleName, systemOnly = false) {
  let info;
  try {
    const text = String(output).replace(/\0+$/, '').trim();
    info = JSON.parse(text.slice(text.indexOf('{')));
  } catch { return null; }
  if (info?.name !== bundleName || !info.entryModuleName || !Array.isArray(info.hapModuleInfos)) return null;
  if (systemOnly && (info.applicationInfo?.isSystemApp !== true || info.isPreInstallApp !== true)) return null;
  const entries = info.hapModuleInfos.filter(m => m?.moduleName === info.entryModuleName);
  if (entries.length !== 1 || !Array.isArray(entries[0].abilityInfos)) return null;
  const entry = entries[0];
  const main = entry.mainElementName || entry.mainAbility;
  const matches = entry.abilityInfos.filter(a => a?.visible === true && typeof a.name === 'string'
    && /^[A-Za-z][A-Za-z0-9_.]*$/.test(a.name) && (main === a.name || main === bundleName + '.' + a.name));
  return matches.length === 1 ? matches[0].name : null;
}

/** 拉起应用。 */
async function launch(port, bundleName, abilityName, options) {
  if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(String(bundleName || ''))) return { ok: false, error: 'bundleName 非法' };
  if (abilityName !== undefined && !/^[A-Za-z][A-Za-z0-9_.]*$/.test(String(abilityName))) {
    return { ok: false, error: 'abilityName 非法' };
  }
  const opts = options || {};
  const run = async (ability) => {
    if (opts.signal?.aborted) return { ok: false, error: '启动已取消' };
    const result = await runShell(port, `aa start -b ${bundleName}${ability ? ` -a ${ability}` : ''}`, opts);
    if (result.ok && /Failed to start ability|Failed to find a matching application|error code:|^error:/im.test(result.output)) {
      return { ok: false, error: String(result.output).trim() };
    }
    return result;
  };
  if (abilityName) return run(abilityName);
  const metadata = await runShell(port, `bm dump -n ${bundleName}`, opts);
  const declared = metadata.ok && declaredLauncher(metadata.output, bundleName);
  if (declared) return run(declared);
  // 模型偶尔使用其他系统的包名。只提示已核实的预装系统应用，不擅自改换目标。
  const alias = /^com\.(?:ohos|huawei|android)\.([a-z][a-z0-9_]*)$/.exec(bundleName);
  if (alias && metadata.ok && /failed to get information/i.test(metadata.output) && !opts.signal?.aborted) {
    const candidate = 'com.huawei.hmos.' + alias[1];
    const check = await runShell(port, `bm dump -n ${candidate}`, opts);
    if (check.ok && declaredLauncher(check.output, candidate, true)) {
      return { ok: false, error: `未查到 ${bundleName}，尚未启动。已安装的同名系统应用候选为 ${candidate}，请根据用户要求核对目标和重试限制。` };
    }
  }
  // 仅在系统明确表示没有匹配入口时回退。断连、超时或权限失败都不重放启动。
  const noMatch = (r) => !r.ok && /10103101|Failed to find a matching application|ability (?:does not exist|not found)/i.test(r.error);
  const implicit = await run('');
  if (!noMatch(implicit)) return implicit;
  /* 多数鸿蒙应用没有隐式 launcher 入口；按常见入口名显式回退。 */
  for (const fallback of ['EntryAbility', 'MainAbility']) {
    const result = await run(fallback);
    if (!noMatch(result)) return result;
  }
  return implicit;
}

function sendJson(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(text);
}

/*
 * 本机无线调试端口自动发现（2026-12-07）。
 *
 * 【为什么要有它】端侧 hdcd 的 TCP 端口**每次开关无线调试都会变**，用户不可能自己记。
 * 旧实现只走原生桥（网页回调注入 + 原生 fork toybox），任一环失效就查不到；这里在宿主
 * 侧直接做：
 *   1) 执行 `toybox netstat -lnt` 取出所有 LISTEN 端口（**不再要求 0.0.0.0**：真机上
 *      hdcd 可能绑在回环或 Wi-Fi 地址上，正是旧逻辑查不到的根因之一）；
 *   2) 对每个候选端口做一次**最小 hdc 握手**（发 AUTH_NONE 握手帧、等回帧头 "HW"）
 *      ⇒ 只有真正的 hdcd 会应答，不会把 DSH 宿主(3120/3121) 之类的监听误认成调试端口；
 *   3) 返回第一个通过握手的端口。
 * 全程只连 127.0.0.1，不读凭据、不写日志中的端口以外信息。
 */

/** 执行 toybox netstat -lnt，返回 stdout；失败返回空串。 */
function readListenTable(timeoutMs) {
  const candidates = [
    { file: '/bin/toybox', args: ['netstat', '-lnt'] },
    { file: '/system/bin/toybox', args: ['netstat', '-lnt'] },
    { file: 'toybox', args: ['netstat', '-lnt'] },
  ];
  return new Promise((resolve) => {
    let index = 0;
    const attempt = () => {
      if (index >= candidates.length) { resolve(''); return; }
      const item = candidates[index++];
      let output = '';
      let settled = false;
      const child = spawn(item.file, item.args, { stdio: ['ignore', 'pipe', 'ignore'] });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
        attempt();
      }, timeoutMs);
      child.on('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        attempt();
      });
      child.stdout.on('data', (chunk) => { if (output.length < 65536) output += chunk.toString('utf8'); });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0 && output.length > 0) resolve(output);
        else attempt();
      });
    };
    attempt();
  });
}

/** 从 netstat 文本里取所有 LISTEN 端口（任意本地地址形式，去重保序）。 */
function parseListenPorts(text) {
  const seen = new Set();
  const ports = [];
  const re = /\btcp6?\s+\d+\s+\d+\s+(\S+)\s+\S+\s+LISTEN\b/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const local = match[1];
    const colon = local.lastIndexOf(':');
    if (colon <= 0) continue;
    const value = Number(local.slice(colon + 1));
    if (!Number.isInteger(value) || value < 1 || value > 65535 || seen.has(value)) continue;
    seen.add(value);
    ports.push(value);
  }
  return ports;
}

/** 对一个候选端口做最小 hdc 握手：回帧头必须是 "HW"。 */
function probeHdcPort(port, timeoutMs, host) {
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (socket !== null) socket.destroy(); } catch (e) { /* ignore */ }
      resolve(ok);
    };
    const sessionId = crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff;
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      socket = net.connect({ host: host || '127.0.0.1', port }, () => {
        const handshake = encodeHandshake({
          banner: 'OHOS HDC',
          authType: AUTH_NONE,
          sessionId,
          connectKey: `dshm-discover:${port}`,
          buf: tlv('authtype', '1'),
          version: VERSION,
        });
        try { socket.write(makeFrame(1, HANDSHAKE_CMD, handshake)); } catch (e) { finish(false); }
      });
      socket.on('data', (chunk) => finish(chunk.length >= 2 && chunk.subarray(0, 2).toString('latin1') === 'HW'));
      socket.on('error', () => finish(false));
      socket.on('close', () => finish(false));
    } catch (e) {
      finish(false);
    }
  });
}

/**
 * 自动发现本机无线调试端口。
 * @returns {Promise<{ok:boolean, port?:number, stage:number, candidates?:number}>}
 *   stage 30 = 找到；31 = 无监听候选或全部未通过握手。
 */
/** 回环连通探测（50ms 超时）：只判定端口是否开着，不做任何握手。 */
function probeLoopbackPort(port, timeoutMs, host) {
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (socket !== null) socket.destroy(); } catch (e) { /* ignore */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      socket = net.connect({ host: host || '127.0.0.1', port });
      socket.on('connect', () => finish(true));
      socket.on('error', () => finish(false));
    } catch (e) {
      finish(false);
    }
  });
}

/**
 * 回环端口扫描 + hdc 握手识别（2026-12-07 真机结论：应用沙箱里
 * `/proc/net/tcp` EACCES、`toybox netstat` 只输出表头并 exit 1 ⇒ 只能主动扫）。
 *
 * 端口按 **65535 → 1024 倒序**扫描（无线调试端口是随机高端口），一旦某个端口
 * 连上并完成最小 hdc 握手就立即结束，不再扫剩下的。总预算 9s；失败返回 port=0。
 */
function scanAndIdentifyHdc(options, hostList) {
  const opts = options || {};
  const hosts = Array.isArray(hostList) && hostList.length > 0 ? hostList : ['127.0.0.1'];
  /*
   * 【2026-12-13 真机口径】原值 256/120ms/9s 在端侧扫不完：从 65535 递减到无线调试端口
   * （常见 30000–50000）本应几秒，但应用沙箱里每次 connect 都要过一遍网络策略，实测
   * 稀疏时接近 1ms/个 ⇒ 9 s 只走完两万多个端口，随机落在 30000 以下就必然错过。
   * 现在：并发 512、单次 80 ms、总预算 22 s，并把「探到的开放端口」带回去做诊断。
   */
  const concurrency = Number.isFinite(opts.concurrency) ? opts.concurrency : 512;
  const connectTimeoutMs = Number.isFinite(opts.connectTimeoutMs) ? opts.connectTimeoutMs : 80;
  const probeTimeoutMs = Number.isFinite(opts.probeTimeoutMs) ? opts.probeTimeoutMs : 900;
  const budgetMs = Number.isFinite(opts.budgetMs) ? opts.budgetMs : 22000;
  const minPort = 1024;
  const openPorts = [];
  return new Promise((resolve) => {
    let finished = false;
    let next = 65535;
    let active = 0;
    let scanned = 0;
    let candidates = 0;
    const finish = (port) => {
      if (finished) return;
      finished = true;
      clearTimeout(budget);
      resolve({ port, scanned, candidates, openPorts });
    };
    const budget = setTimeout(() => finish(0), budgetMs);
    const pump = () => {
      while (!finished && active < concurrency && next >= minPort) {
        const port = next--;
        active += 1;
        scanned += 1;
        probeLoopbackPort(port, connectTimeoutMs, hosts[0]).then((ok) => {
          active -= 1;
          if (ok) {
            candidates += 1;
            if (openPorts.length < 8) openPorts.push(port);
            void probeHdcPort(port, probeTimeoutMs, hosts[0]).then((hit) => { if (hit) finish(port); });
          }
          if (!finished) {
            if (next < minPort && active === 0) finish(0);
            else pump();
          }
        });
      }
    };
    pump();
  });
}

/**
 * 从系统参数取无线调试端口（2026-12-13）。
 *
 * 端侧 hdcd 把自己监听的端口写进 `persist.hdc.port`（真机 `param get` 可读），
 * 这是**唯一不需要扫描**的权威来源；读不到（权限/参数未设）才退回扫描。
 */
function readSystemHdcPort(timeoutMs) {
  const candidates = [
    { file: '/system/bin/param', args: ['get', 'persist.hdc.port'] },
    { file: '/bin/param', args: ['get', 'persist.hdc.port'] },
    { file: 'param', args: ['get', 'persist.hdc.port'] },
  ];
  return new Promise((resolve) => {
    let index = 0;
    const attempt = () => {
      if (index >= candidates.length) { resolve(0); return; }
      const item = candidates[index++];
      let output = '';
      let settled = false;
      let child = null;
      try {
        child = spawn(item.file, item.args, { stdio: ['ignore', 'pipe', 'ignore'] });
      } catch (e) { attempt(); return; }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
        attempt();
      }, timeoutMs);
      child.stdout.on('data', (chunk) => { if (output.length < 4096) output += chunk.toString('utf8'); });
      child.on('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        attempt();
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const match = /(?:^|\s)(\d{1,5})(?:\s|$)/.exec(output.trim());
        const value = match === null ? 0 : Number(match[1]);
        if (code === 0 && Number.isInteger(value) && value >= 1 && value <= 65535) resolve(value);
        else attempt();
      });
    };
    attempt();
  });
}

/** 本机非回环 IPv4 地址（最多 3 个）：用于 hdcd 只绑定 Wi-Fi 网卡时的兜底扫描。 */
function localIpv4Addresses() {
  const list = [];
  try {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      const entries = ifaces[name] || [];
      for (const info of entries) {
        if (!info || info.internal) continue;
        if (info.family === 'IPv4' || info.family === 4) list.push(info.address);
      }
    }
  } catch (e) { /* 忽略 */ }
  return Array.from(new Set(list)).slice(0, 3);
}

async function discoverDebugPort(options) {
  const opts = options || {};
  /*
   * 0) 系统参数优先（2026-12-13）：`persist.hdc.port` 就是无线调试端口的权威值。
   *    读得到就用一次 hdc 握手确认它还活着（关闭无线调试后参数可能残留）。
   */
  const declared = await readSystemHdcPort(Number.isFinite(opts.paramTimeoutMs) ? opts.paramTimeoutMs : 1200);
  if (declared > 0 && await probeHdcPort(declared, Number.isFinite(opts.probeTimeoutMs) ? opts.probeTimeoutMs : 900)) {
    return { ok: true, port: declared, stage: 30, via: 'param' };
  }
  /* 1) 快路径：能跑 netstat 时直接按表定位（PC 等权限较宽的场合）。 */
  const table = await readListenTable(Number.isFinite(opts.tableTimeoutMs) ? opts.tableTimeoutMs : 1500);
  const ports = parseListenPorts(table);
  for (const port of ports) {
    if (await probeHdcPort(port, Number.isFinite(opts.probeTimeoutMs) ? opts.probeTimeoutMs : 800)) {
      return { ok: true, port, stage: 30, candidates: ports.length };
    }
  }
  /* 2) 主路径：回环扫描 + hdc 握手识别（应用沙箱里唯一可用的发现方式）。 */
  const scan = await scanAndIdentifyHdc(opts);
  if (scan.port > 0) {
    return { ok: true, port: scan.port, stage: 30, candidates: scan.candidates };
  }
  /* 3) 兜底：部分设备/版本的 hdcd 只绑定 Wi-Fi 网卡地址而非 0.0.0.0，
   * 回环扫不到 ⇒ 再用本机各非回环 IPv4 地址重扫一遍。 */
  const localIps = localIpv4Addresses();
  if (localIps.length > 0) {
    const scanLocal = await scanAndIdentifyHdc(opts, localIps);
    if (scanLocal.port > 0) {
      return { ok: true, port: scanLocal.port, stage: 30, candidates: scanLocal.candidates, via: 'local-ip' };
    }
    return { ok: false, stage: 31, candidates: scan.candidates + scanLocal.candidates, triedLocalIps: localIps.length };
  }
  return { ok: false, stage: 31, candidates: scan.candidates, scanned: scan.scanned, openPorts: scan.openPorts };
}

/**
 * 注册 /dshm-device-control/auth。
 * 只接受本机回环页面的 POST，body 只允许 { port }。
 */
function registerDeviceControl(ctx, options) {
  const opts = options || {};
  const home = typeof opts.home === 'string' && opts.home.length > 0 ? opts.home : '';
  const readHostToken = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(home, 'host-ready.json'), 'utf8'));
      return parsed && typeof parsed.token === 'string' ? parsed.token : '';
    } catch { return ''; }
  };
  const requestToken = (request) => {
    const header = request.headers && typeof request.headers['x-dshm-token'] === 'string'
      ? request.headers['x-dshm-token'] : '';
    if (header.length > 0) return header;
    try {
      return new URL(request.url || '/', 'http://localhost').searchParams.get('token') || '';
    } catch { return ''; }
  };
  const hostTokenOk = (request) => {
    const expected = readHostToken();
    const provided = requestToken(request);
    if (expected.length === 0 || provided.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
    return diff === 0;
  };
  const keyDir = path.join(home || os.tmpdir(), 'device-control', 'hdc');
  const portFile = path.join(home || os.tmpdir(), 'device-control', 'port');
  const settingsFile = path.join(home || os.tmpdir(), 'device-control', 'settings.json');
  let settings = { draftPort: 0, publicPort: 8798, autoReconnect: false };
  let authenticatedPort = 0;
  let reconnecting = false;
  let authEpoch = 0;
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    settings = {
      draftPort: Number.isInteger(saved.draftPort) && saved.draftPort > 0 && saved.draftPort <= 65535 ? saved.draftPort : 0,
      autoReconnect: saved.autoReconnect === true,
      publicPort: Number.isInteger(saved.publicPort) && saved.publicPort > 0 && saved.publicPort <= 65535 ? saved.publicPort : 8798,
    };
  } catch {}
  const saveSettings = () => {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile + '.tmp', JSON.stringify(settings), { mode: 0o600 });
    fs.renameSync(settingsFile + '.tmp', settingsFile);
  };
  const rememberPort = (port) => {
    try {
      fs.mkdirSync(path.dirname(portFile), { recursive: true });
      fs.writeFileSync(portFile, String(port), { mode: 0o600 });
    } catch (e) { /* 端口缓存失败不影响本次调用 */ }
  };
  const savedPort = () => {
    try {
      const value = Number(fs.readFileSync(portFile, 'utf8').trim());
      return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : 0;
    } catch (e) { return 0; }
  };
  const diag = typeof opts.diag === 'function' ? opts.diag : () => {};
  try {
    if (!ctx || !ctx.webServer || typeof ctx.webServer.register !== 'function') {
      diag('设备操控：ctx.webServer 不可用，跳过注册');
      return null;
    }
    const fast = require('./dshm-device-fast.cjs').createDeviceFast(ctx, {
      observe, rememberFrame, swipe, tap, runShell, createHdcSession, diag,
      ...(typeof opts.loadSharp === 'function' && {
        sampleScreen: (port, options) => sampleScreen(port, options, opts.loadSharp),
      }),
      refreshFrame: require('./dshm-device-inspector.cjs').refreshFrame,
    });
    ctx.webServer.register({
      kind: 'exact', path: '/dshm-device-control/state', auth: 'required',
      handler: async (request, response) => {
        const host = String(request.headers.host || '');
        if (!/^127\.0\.0\.1:\d+$/.test(host)
          || !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(request.socket.remoteAddress)
          || (request.headers.origin && request.headers.origin !== `http://${host}`)
          || ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site'])) {
          sendJson(response, 403, { ok: false, error: 'forbidden' }); return;
        }
        if (request.method === 'POST') {
          if (request.headers.origin !== `http://${host}` || !String(request.headers['content-type'] || '').startsWith('application/json')) {
            sendJson(response, 403, { ok: false, error: 'forbidden' }); return;
          }
          try {
            let body = '';
            for await (const chunk of request) {
              body += chunk.toString('utf8');
              if (Buffer.byteLength(body) > 1024) { sendJson(response, 413, { ok: false }); return; }
            }
            const parsed = JSON.parse(body || '{}');
            const next = { ...settings };
            if (typeof parsed.autoReconnect === 'boolean') next.autoReconnect = parsed.autoReconnect;
            if (Number.isInteger(parsed.publicPort) && parsed.publicPort > 0 && parsed.publicPort <= 65535) next.publicPort = parsed.publicPort;
            if (Number.isInteger(parsed.draftPort) && parsed.draftPort >= 0 && parsed.draftPort <= 65535) next.draftPort = parsed.draftPort;
            const prior = settings;
            settings = next;
            try { saveSettings(); } catch (error) { settings = prior; throw error; }
            if (prior.autoReconnect && !settings.autoReconnect) authEpoch++;
          } catch {
            sendJson(response, 500, { ok: false, error: '连接设置保存失败，请重试' }); return;
          }
        } else if (request.method !== 'GET') {
          sendJson(response, 405, { ok: false }); return;
        }
        sendJson(response, 200, { ok: true, ...settings, port: savedPort(), authenticated: authenticatedPort > 0, reconnecting });
      },
    });
    ctx.webServer.register({
      kind: 'exact',
      path: '/dshm-device-control/auth',
      auth: 'required',
      handler: async (request, response) => {
        try {
          const host = request.headers.host || '';
          /* 诊断（2026-12-13）：面板点「查找端口」后请求到底有没有到、被哪条判据挡住。 */
          diag(`设备操控：discover 请求 host=${host} origin=${request.headers.origin || '-'} sfs=${request.headers['sec-fetch-site'] || '-'} ra=${request.socket && request.socket.remoteAddress} method=${request.method}`);
          if (!/^127\.0\.0\.1:\d+$/.test(host)) { sendJson(response, 403, { ok: false, error: 'forbidden' }); return; }
          if (!['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(request.socket.remoteAddress)) {
            sendJson(response, 403, { ok: false, error: 'forbidden' });
            return;
          }
          if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method' }); return; }
          if (!String(request.headers['content-type'] || '').startsWith('application/json')) {
            sendJson(response, 415, { ok: false, error: 'content-type' });
            return;
          }
          let body = '';
          for await (const chunk of request) {
            body += chunk.toString('utf8');
            if (Buffer.byteLength(body) > 1024) { sendJson(response, 413, { ok: false, error: 'body too large' }); return; }
          }
          let parsed;
          try { parsed = JSON.parse(body || '{}'); } catch (e) { sendJson(response, 400, { ok: false, error: 'bad json' }); return; }
          const port = Number(parsed.port);
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            sendJson(response, 400, { ok: false, error: 'invalid port' });
            return;
          }
          diag(`设备操控：开始 HDC 授权认证 127.0.0.1:${port}`);
          const result = await authenticate(port, { keyDir, timeoutMs: DEFAULT_TIMEOUT_MS });
          if (result.ok) {
            fast.close();
            rememberPort(port);
            authenticatedPort = port;
            settings.draftPort = port;
            try { saveSettings(); } catch {}
          }
          diag(`设备操控：认证结果 ok=${result.ok} stage=${result.stage}${result.ok ? '' : ' error=' + result.error}`);
          sendJson(response, result.ok ? 200 : 502, result);
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error && error.message ? error.message : error) });
        }
      },
    });
    /*
     * 本机无线调试端口发现（2026-12-07）：宿主侧 netstat + hdc 握手识别。
     * 与 /auth 同口径：只接受本机回环页面的 POST，不接收参数、不落任何凭据。
     */
    ctx.webServer.register({
      kind: 'exact',
      path: '/dshm-device-control/discover',
      auth: 'required',
      handler: async (request, response) => {
        try {
          const host = request.headers.host || '';
          if (!/^127\.0\.0\.1:\d+$/.test(host)
              || !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(request.socket.remoteAddress)
              || (request.headers.origin && request.headers.origin !== `http://${host}`)
              || ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site'])) {
            sendJson(response, 403, { ok: false, error: 'forbidden' }); return;
          }
          if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method' }); return; }
          /* 优先验证已保存/已授权端口，命中即秒回；端口变化时才走完整扫描。 */
          const knownPorts = [];
          for (const value of [authenticatedPort, savedPort(), settings.draftPort]) {
            if (Number.isInteger(value) && value >= 1 && value <= 65535 && !knownPorts.includes(value)) {
              knownPorts.push(value);
            }
          }
          for (const known of knownPorts) {
            if (await probeHdcPort(known, 1200, '127.0.0.1')) {
              rememberPort(known);
              const knownResult = { ok: true, port: known, stage: 30, via: 'known', candidates: 1 };
              diag(`设备操控：端口发现命中已知端口 ${known}`);
              sendJson(response, 200, knownResult);
              return;
            }
          }
          const result = await discoverDebugPort({});
          diag(`设备操控：端口发现 ok=${result.ok} stage=${result.stage} via=${result.via || '-'} candidates=${result.candidates === undefined ? '?' : result.candidates} scanned=${result.scanned === undefined ? '?' : result.scanned} open=${(result.openPorts || []).join(',') || '-'} port=${result.ok ? result.port : 0}`);
          sendJson(response, 200, result);
        } catch (error) {
          sendJson(response, 500, { ok: false, stage: 31, error: String(error && error.message ? error.message : error) });
        }
      },
    });
    /*
     * 受控命令执行（观察/点击/输入的基础）：只允许结构化调试命令前缀，
     * 且禁止 shell 组合符，避免页面注入任意 shell。
     */
    /* 【安全收紧】只放行设备操控真正用到的结构化子命令；toybox/aa/bm/echo/id 等
       整个子命令空间会以 shell 权限落到 hdcd（rm/chmod/bm uninstall 都能过），一律移除。 */
    const ALLOWED_PREFIXES = ['uitest uiInput ', 'uitest dumpLayout ', 'snapshot_display '];
    ctx.webServer.register({
      kind: 'exact',
      path: '/dshm-device-control/exec',
      auth: 'required',
      handler: async (request, response) => {
        try {
          const host = request.headers.host || '';
          if (!/^127\.0\.0\.1:\d+$/.test(host)
              || !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(request.socket.remoteAddress)) {
            sendJson(response, 403, { ok: false, error: 'forbidden' });
            return;
          }
          if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method' }); return; }
          if (!String(request.headers['content-type'] || '').startsWith('application/json')) {
            sendJson(response, 415, { ok: false, error: 'content-type' });
            return;
          }
          let body = '';
          for await (const chunk of request) {
            body += chunk.toString('utf8');
            if (Buffer.byteLength(body) > 4096) { sendJson(response, 413, { ok: false, error: 'body too large' }); return; }
          }
          let parsed;
          try { parsed = JSON.parse(body || '{}'); } catch (e) { sendJson(response, 400, { ok: false, error: 'bad json' }); return; }
          /* 端口只能来自本进程认证成功的端口或上次认证成功落盘的端口，绝不接受请求体指定 */
          const port = authenticatedPort > 0 ? authenticatedPort : savedPort();
          const command = typeof parsed.command === 'string' ? parsed.command.trim() : '';
          if (port === 0) { sendJson(response, 400, { ok: false, error: '请先在“操控设备”完成端口确认或授权连接' }); return; }
          if (/[\r\n\0]/.test(command)) { sendJson(response, 400, { ok: false, error: 'command not allowed' }); return; }
          if (!ALLOWED_PREFIXES.some((prefix) => command === prefix.trim() || command.startsWith(prefix))) {
            sendJson(response, 400, { ok: false, error: 'command not allowed' });
            return;
          }
          if (/[;&|`$<>]/.test(command)) { sendJson(response, 400, { ok: false, error: 'command not allowed' }); return; }
          /* 只记命令前缀与长度，避免 uitest uiInput text 的输入内容（密码等）明文落盘 */
          const commandPrefix = command.split(/\s+/).slice(0, 2).join(' ');
          diag(`设备操控：执行 ${commandPrefix.slice(0, 40)} len=${command.length}`);
          const result = await fast.run(port, { action: 'exec' },
            { keyDir, timeoutMs: DEFAULT_TIMEOUT_MS, commandTimeoutMs: 30000 },
            response, options => runShell(port, command, options));
          sendJson(response, result.ok ? 200 : 502, result);
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error && error.message ? error.message : error) });
        }
      },
    });
    /*
     * 结构化工具入口：{ port, action, ...params }。
     * 只在本机回环页面可用；具体动作全部走受控命令。
     */
    ctx.webServer.register({
      kind: 'exact',
      path: '/dshm-device-control/tool',
      auth: 'anonymous',
      handler: async (request, response) => {
        try {
          if (!hostTokenOk(request)) { sendJson(response, 401, { ok: false, error: 'token required' }); return; }
          const host = request.headers.host || '';
          if (!/^127\.0\.0\.1:\d+$/.test(host)
              || !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(request.socket.remoteAddress)) {
            sendJson(response, 403, { ok: false, error: 'forbidden' });
            return;
          }
          if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method' }); return; }
          if (!String(request.headers['content-type'] || '').startsWith('application/json')) {
            sendJson(response, 415, { ok: false, error: 'content-type' });
            return;
          }
          let body = '';
          for await (const chunk of request) {
            body += chunk.toString('utf8');
            if (Buffer.byteLength(body) > 16384) { sendJson(response, 413, { ok: false, error: 'body too large' }); return; }
          }
          let parsed;
          try { parsed = JSON.parse(body || '{}'); } catch (e) { sendJson(response, 400, { ok: false, error: 'bad json' }); return; }
          const port = authenticatedPort > 0 ? authenticatedPort : savedPort();
          if (port === 0) { sendJson(response, 400, { ok: false, error: '请先在“操控设备”完成端口确认或授权连接' }); return; }
          const options = { keyDir, timeoutMs: DEFAULT_TIMEOUT_MS, commandTimeoutMs: 30000 };
          const result = await fast.run(port, parsed, options, response, original => {
            switch (parsed.action) {
              case 'tap': return tap(port, parsed, original);
              case 'swipe': return swipe(port, parsed, original);
              case 'key': return key(port, parsed.name, original);
              case 'input': return inputText(port, parsed.text, original);
              case 'launch': return launch(port, parsed.bundle, parsed.ability, original);
              default: return { ok: false, error: 'unknown action' };
            }
          });
          if (result.ok) rememberPort(port);
          sendJson(response, result.ok ? 200 : 502, result);
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error && error.message ? error.message : error) });
        }
      },
    });
    /*
     * 端口回退： 只在**认证成功**后写；用户手填过端口但上次没走完认证时
     * 它是 0，重启后自动重连就永远不触发（用户看到「每次都要重新授权」）。
     * 这里退回用户在面板里保存的 draftPort，让「记住的选择」真正生效。
     */
    const bootPort = savedPort() > 0 ? savedPort() : (Number.isInteger(settings.draftPort) ? settings.draftPort : 0);
    if (settings.autoReconnect && bootPort > 0) {
      reconnecting = true;
      const revision = authEpoch;
      const port = bootPort;
      void authenticate(port, { keyDir, timeoutMs: 10000 }).then((result) => {
        if (revision === authEpoch && settings.autoReconnect && result.ok) authenticatedPort = port;
      }).catch(() => {}).finally(() => { reconnecting = false; });
    }
    return { keyDir, close: fast.close, holdSpeech: fast.holdSpeech, takeBallMove: fast.takeBallMove };
  } catch (error) {
    diag('设备操控：注册失败 ' + String(error && error.message ? error.message : error));
    return null;
  }
}

module.exports = {
  registerDeviceControl, authenticate, runShell, createHdcSession,
  observe, tap, swipe, key, inputText, launch,
  /* 供门禁/宿主自检直接调用（2026-12-07 无线调试端口发现）。 */
  discoverDebugPort, probeHdcPort, scanAndIdentifyHdc,
};
