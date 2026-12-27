#!/usr/bin/env node
// Agent Tab Bridge — 本地桥接守护进程
// 扩展连 ws://127.0.0.1:8737/extension,agent 连 /agent?token=..&name=..
// 单例:端口即锁;token 存 ~/.agent-tab-bridge/token (0600)
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { stateDir, readOrCreateKey } from './credentials.js';
import { fileURLToPath } from 'node:url';
import { extensionIdForPath } from './extension-identity.js';
import { validateBatch, usesSmoothPointer, usesSnapshotMatch, BATCH_BUDGET_MS } from '../extension/batch.js';
import { VERSION, PROTOCOL_VERSION } from './version.js';

const PORT = Number(process.env.ATB_PORT || 8737);
const LOG_FILE = path.join(stateDir, 'bridge.log');
const TOKEN = readOrCreateKey('token');
const EXTENSION_ID = process.env.ATB_EXTENSION_ID || extensionIdForPath(fileURLToPath(new URL('../extension', import.meta.url)));

function validKey(value, expected) {
  if (typeof value !== 'string') return false;
  const supplied = Buffer.from(value);
  const required = Buffer.from(expected);
  return supplied.length === required.length && crypto.timingSafeEqual(supplied, required);
}

function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
}

const COLORS = ['blue', 'green', 'red', 'yellow', 'purple', 'pink', 'cyan', 'orange'];
let colorIdx = 0;
let seq = 0;
const browsers = new Map(); // profile-local installation id -> connection
const sessions = new Map(); // sid -> {id, name, color, ws|null}
const pending = new Map();  // bridgeId -> {resolve, reject}

function browserInfo(b) {
  return { browserId: b.id, name: b.name, version: b.version, capabilities: b.capabilities, connected: b.ws.readyState === 1 };
}

function onlineBrowsers() {
  return [...browsers.values()].filter((b) => b.ws.readyState === 1);
}

function resolveBrowser(session, browserId) {
  const id = browserId ?? session.browserId;
  if (id != null) {
    if (typeof id !== 'string' || !id) throw new Error('invalid_browser_id');
    const b = browsers.get(id);
    if (!b || b.ws.readyState !== 1) throw new Error(`browser_not_connected: ${id} — 不会自动切换到其他 Chrome 配置`);
    return b;
  }
  const online = onlineBrowsers();
  if (!online.length) throw new Error('extension_not_connected: Chrome 扩展未连接 — 确认 Chrome 已打开且 Agent Tab Bridge 扩展已加载(chrome://extensions)');
  if (online.length > 1) throw new Error('browser_selection_required: 多套 Chrome 配置在线，请先 list_browsers，再指定 browserId 或 select_browser');
  session.browserId = online[0].id;
  return online[0];
}

// ---------- 命令转发:agent → 扩展 ----------
function execute(session, action, params = {}) {
  if (typeof action !== 'string' || !action || !params || typeof params !== 'object' || Array.isArray(params)) throw new Error('invalid_params: action 须为字符串，params 须为对象');
  for (const name of ['timeoutMs', 'waitMs']) {
    if (params[name] !== undefined && (!Number.isInteger(params[name]) || params[name] < 0 || params[name] > 120000)) throw new Error('invalid_params: timeoutMs/waitMs 须为 0–120000 的整数');
  }
  if (action === 'bridge_status') return Promise.resolve({
    bridgeVersion: VERSION, protocolVersion: PROTOCOL_VERSION,
    browsers: onlineBrowsers().map(browserInfo),
    clients: [...sessions.values()].filter((s) => s.ws).map((s) => ({ name: s.name, clientVersion: s.clientVersion, needsReconnect: s.clientVersion !== VERSION })),
    schemaRefresh: 'MCP 工具列表由客户端缓存；更新后先重连 MCP 加载新进程；聊天仍缓存旧定义时再新开聊天，扩展重载不会刷新旧工具列表。',
  });
  if (action === 'list_browsers') return Promise.resolve({ browsers: onlineBrowsers().map(browserInfo), selectedBrowserId: session.browserId || null });
  if (action === 'select_browser') {
    const b = resolveBrowser(session, params.browserId);
    session.browserId = b.id;
    return Promise.resolve(browserInfo(b));
  }
  return new Promise((resolve, reject) => {
    const browser = resolveBrowser(session, params.browserId);
    if (action === 'batch') validateBatch(params);
    if (action === 'snapshot' && params.match !== undefined &&
        (typeof params.match !== 'string' || !params.match.trim() || params.match.length > 200)) {
      throw new Error('invalid_params: match 需要 1–200 字符的控件名称关键词');
    }
    const directMotion = (action === 'click' || action === 'hover') && params.motion !== undefined;
    if (directMotion && params.motion !== 'smooth') throw new Error('invalid_params: motion 仅支持 smooth');
    const required = [];
    if (action === 'batch') required.push('atomic_batch');
    if (action === 'open_window') required.push('native_window');
    if (action === 'screenshot') required.push('screenshot_no_switch');
    if (usesSmoothPointer(action, params)) required.push('smooth_pointer');
    if (usesSnapshotMatch(action, params)) required.push('snapshot_match');
    const operations = action === 'batch' ? params.steps.map((step) => step.action) : [action];
    if (operations.some((op) => ['click', 'hover', 'submit'].includes(op))) required.push('background_links');
    for (const feature of required) {
      if (!browser.capabilities.includes(feature)) throw new Error(`browser_upgrade_required: ${browser.name} 缺少 ${feature}，请重载该配置的扩展`);
    }
    const id = 'b' + (++seq);
    const extra = Number(params.timeoutMs || params.waitMs || 0);
    const slow = ['screenshot', 'snapshot', 'open_tab', 'attach_tab', 'navigate', 'upload', 'submit'];
    const timeoutMs = action === 'batch' ? BATCH_BUDGET_MS + 10000 : extra + (slow.includes(action) ? 45000 : 20000);
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`命令超时(${timeoutMs}ms): ${action}`));
    }, timeoutMs);
    const connection = browser.ws;
    pending.set(id, {
      connection,
      resolve: (d) => {
        clearTimeout(timer);
        resolve(d && typeof d === 'object' && !Array.isArray(d) ? { ...d, browserId: browser.id, browserName: browser.name } : d);
      },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    connection.send(JSON.stringify({
      type: 'command', id,
      sessionId: session.id,
      session: { name: session.name, color: session.color, resumeKey: session.resumeKey },
      action, params,
      deadline: Date.now() + timeoutMs,
    }), (e) => {
      if (e) { const p = pending.get(id); pending.delete(id); p?.reject(e); }
    });
  });
}

function newSession(name, ws = null, clientVersion = null, resumeKey = null) {
  const id = 's' + crypto.randomBytes(4).toString('hex');
  const s = { id, name: String(name).slice(0, 20) || 'agent', color: COLORS[colorIdx++ % COLORS.length], ws, clientVersion, resumeKey };
  sessions.set(id, s);
  log(`+session ${id} "${s.name}" (${s.color})${ws ? '' : ' [rest]'}`);
  return s;
}

function endSession(s) {
  if (!sessions.has(s.id)) return;
  sessions.delete(s.id);
  log(`-session ${s.id} "${s.name}"`);
  for (const b of onlineBrowsers()) {
    b.ws.send(JSON.stringify({ type: 'session_closed', sessionId: s.id }));
  }
}

// ---------- WebSocket ----------
// maxPayload 要装得下 upload 的 base64 文件字节(30MB 文件 → 约 40MB base64)
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

function onExtension(ws, id) {
  ws.on('error', () => ws.terminate());
  const previous = browsers.get(id);
  const b = { id, name: previous?.name || `Chrome ${id.slice(-8)}`, version: null, capabilities: [], ws };
  browsers.set(id, b);
  if (previous) { try { previous.ws.close(); } catch {} }
  log(`extension connected ${id}`);
  ws.send(JSON.stringify({
    type: 'sessions_sync',
    sessions: [...sessions.values()].map((s) => ({ id: s.id, name: s.name, color: s.color, resumeKey: s.resumeKey })),
  }));
  ws.on('message', (raw) => {
    if (browsers.get(id)?.ws !== ws) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    if (m.type === 'register') {
      b.version = typeof m.version === 'string' ? m.version.slice(0, 40) : null;
      b.capabilities = Array.isArray(m.capabilities) ? m.capabilities.filter((c) => typeof c === 'string' && /^[a-z_]{1,50}$/.test(c)).slice(0, 20) : [];
      if (typeof m.name === 'string' && m.name.trim()) b.name = m.name.trim().slice(0, 40);
    }
    if (m.type === 'ping') return ws.send('{"type":"pong"}');
    if (m.type === 'result') {
      const p = pending.get(m.id);
      if (p?.connection === ws) { pending.delete(m.id); m.ok ? p.resolve(m.data) : p.reject(new Error(m.error)); }
    }
  });
  ws.on('close', () => {
    if (browsers.get(id)?.ws === ws) browsers.delete(id);
    for (const [id, p] of pending) {
      if (p.connection === ws) { pending.delete(id); p.reject(new Error('扩展连接断开')); }
    }
    log(`extension disconnected ${id}`);
  });
}

function onAgent(ws, name, clientVersion, resumeKey) {
  ws.on('error', () => ws.terminate());
  const s = newSession(name, ws, clientVersion, resumeKey);
  ws.send(JSON.stringify({ type: 'registered', sessionId: s.id, name: s.name, color: s.color, capabilities: ['smooth_pointer', 'snapshot_match'] }));
  ws.on('message', async (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    if (m.type === 'ping') return ws.send('{"type":"pong"}');
    if (m.type === 'command') {
      try {
        const data = await execute(s, m.action, m.params);
        ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, data }));
      } catch (e) {
        ws.send(JSON.stringify({ type: 'result', id: m.id, ok: false, error: String(e?.message || e) }));
      }
    }
  });
  ws.on('close', () => endSession(s));
}

// ---------- HTTP(healthz + REST) ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  try {
    if (url.pathname === '/healthz') {
      return send(200, {
        ok: true, service: 'agent-tab-bridge', version: VERSION, protocolVersion: PROTOCOL_VERSION,
        extension: onlineBrowsers().length > 0,
        extensionVersion: onlineBrowsers().length === 1 ? onlineBrowsers()[0].version : null,
        browserCount: onlineBrowsers().length,
        sessions: sessions.size,
      });
    }
    if (!url.pathname.startsWith('/v1/')) return send(404, { error: 'not found' });
    const authorization = req.headers.authorization || '';
    if (!authorization.startsWith('Bearer ') || !validKey(authorization.slice(7), TOKEN)) return send(401, { error: 'unauthorized(带上 Authorization: Bearer <~/.agent-tab-bridge/token>)' });

    let body = '';
    let bodyBytes = 0;
    for await (const chunk of req) {
      bodyBytes += chunk.length;
      if (bodyBytes > 64 * 1024 * 1024) return send(413, { error: 'request too large' });
      body += chunk;
    }
    let json = {};
    if (body) { try { json = JSON.parse(body); } catch { return send(400, { error: 'invalid json' }); } }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return send(400, { error: 'invalid_params: JSON body must be an object' });

    if (req.method === 'GET' && url.pathname === '/v1/browsers') {
      return send(200, { browsers: onlineBrowsers().map(browserInfo) });
    }
    if (req.method === 'GET' && url.pathname === '/v1/status') return send(200, await execute(null, 'bridge_status'));

    // POST /v1/session {name} → 建会话
    if (req.method === 'POST' && url.pathname === '/v1/session') {
      const s = newSession(json.name || 'rest-agent');
      return send(200, { sessionId: s.id, name: s.name, color: s.color });
    }
    // GET /v1/sessions
    if (req.method === 'GET' && url.pathname === '/v1/sessions') {
      return send(200, { sessions: [...sessions.values()].map((s) => ({ id: s.id, name: s.name, color: s.color, browserId: s.browserId || null, clientVersion: s.clientVersion, transport: s.ws ? 'ws' : 'rest' })) });
    }
    // POST /v1/session/:sid/command {action, params}
    const mCmd = url.pathname.match(/^\/v1\/session\/([^/]+)\/command$/);
    if (req.method === 'POST' && mCmd) {
      const s = sessions.get(mCmd[1]);
      if (!s) return send(404, { error: 'session not found' });
      try {
        const data = await execute(s, json.action, json.params || {});
        return send(200, { ok: true, data });
      } catch (e) {
        return send(500, { ok: false, error: String(e?.message || e) });
      }
    }
    // DELETE /v1/session/:sid
    const mDel = url.pathname.match(/^\/v1\/session\/([^/]+)$/);
    if (req.method === 'DELETE' && mDel) {
      const s = sessions.get(mDel[1]);
      if (s) endSession(s);
      return send(200, { ok: true });
    }
    return send(404, { error: 'not found' });
  } catch (e) {
    return send(500, { error: String(e?.message || e) });
  }
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/extension') {
    const origin = req.headers.origin || '';
    if (origin !== `chrome-extension://${EXTENSION_ID}`) {
      log('拒绝非 Agent Tab Bridge 来源的扩展连接');
      socket.destroy();
      return;
    }
    const browserId = url.searchParams.get('browserId');
    if (browserId != null && !/^[a-zA-Z0-9_-]{8,100}$/.test(browserId)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => onExtension(ws, browserId || `legacy-${crypto.randomUUID()}`));
  } else if (url.pathname === '/agent') {
    if (!validKey(url.searchParams.get('token'), TOKEN)) { socket.destroy(); return; }
    const name = url.searchParams.get('name') || 'agent';
    const clientVersion = (url.searchParams.get('clientVersion') || '').slice(0, 40) || null;
    const suppliedResumeKey = url.searchParams.get('resumeKey') || '';
    const resumeKey = /^[a-zA-Z0-9_-]{16,100}$/.test(suppliedResumeKey) ? suppliedResumeKey : null;
    wss.handleUpgrade(req, socket, head, (ws) => onAgent(ws, name, clientVersion, resumeKey));
  } else {
    socket.destroy();
  }
});

server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE') {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      const j = await r.json();
      if (j.service === 'agent-tab-bridge') { log('已有实例在运行,本进程退出'); process.exit(0); }
    } catch {}
    log(`端口 ${PORT} 被其他程序占用`);
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, '127.0.0.1', () => log(`bridge listening on 127.0.0.1:${PORT}`));
