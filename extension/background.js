import { runBatch } from './batch.js';
// Agent Tab Bridge — service worker
// 连本地桥,按会话把命令路由到各自的标签组;所有 tab 后台创建,不抢用户焦点
//
// 【不用 chrome.debugger】只要 attach 一次调试器,Chrome 就会在页面顶部强制挂出
// 「"Agent Tab Bridge" 已开始调试此浏览器」黄条,而且没有任何 API 能关掉它。
// 所以截图走 tabs.captureVisibleTab、跑 JS 走 scripting.executeScript、
// console 走 MAIN world 注入的 console-hook.js —— 全程零提示。
// 代价:拿不到 isTrusted:true 的原生输入事件(极少数站点会查)。

const BRIDGE_URL = 'ws://127.0.0.1:8737/extension';
const COLORS = ['blue', 'green', 'red', 'yellow', 'purple', 'pink', 'cyan', 'orange'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ws = null;
let connected = false;
let reconnectDelay = 1000;
let pingTimer = null;
let connecting = false;
let browserIdentity = null;
const commandQueues = new Map();

function enqueue(key, fn) {
  const run = (commandQueues.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  commandQueues.set(key, tail);
  tail.then(() => { if (commandQueues.get(key) === tail) commandQueues.delete(key); });
  return run;
}

/** sid -> {id, name, color, groupId, tabIds:Set<number>, active} */
const sessions = new Map();
/** tabId -> sid */
const tabOwner = new Map();

// ---------- 持久化(SW 重启恢复) ----------
function persist() {
  const data = [...sessions.values()].map((s) => ({ ...s, tabIds: [...s.tabIds], adopted: [...(s.adopted || [])] }));
  chrome.storage.session.set({ atbState: data }).catch(() => {});
}
async function restore() {
  const { atbState } = await chrome.storage.session.get('atbState');
  if (!atbState) return;
  for (const raw of atbState) {
    const s = { ...raw, closing: false, tabIds: new Set(), adopted: new Set() };
    const wasAdopted = new Set(raw.adopted || []);
    for (const tid of raw.tabIds || []) {
      try {
        await chrome.tabs.get(tid);
        s.tabIds.add(tid);
        tabOwner.set(tid, s.id);
        if (wasAdopted.has(tid)) s.adopted.add(tid);
      } catch {}
    }
    sessions.set(s.id, s);
  }
}

// ---------- 桥连接 ----------
async function connect() {
  if (connecting || (ws && (ws.readyState === 0 || ws.readyState === 1))) return;
  connecting = true;
  try {
    if (!browserIdentity) {
      const stored = await chrome.storage.local.get('atbBrowserIdentity');
      browserIdentity = stored.atbBrowserIdentity;
      if (!browserIdentity || !/^[a-zA-Z0-9_-]{8,100}$/.test(browserIdentity.id)) {
        const id = crypto.randomUUID();
        browserIdentity = { id, name: `Chrome ${id.slice(-8)}` };
        await chrome.storage.local.set({ atbBrowserIdentity: browserIdentity });
      }
    }
    ws = new WebSocket(`${BRIDGE_URL}?browserId=${encodeURIComponent(browserIdentity.id)}`);
  } catch { scheduleReconnect(); return; }
  finally { connecting = false; }
  const socket = ws;
  let sessionSync = Promise.resolve();
  socket.onopen = () => {
    if (ws !== socket) return;
    connected = true;
    reconnectDelay = 1000;
    registerBrowser(socket);
    clearInterval(pingTimer);
    // WS 活动让 SW 保活(Chrome ≥116)
    pingTimer = setInterval(() => { try { socket.send('{"type":"ping"}'); } catch {} }, 20000);
  };
  socket.onmessage = (ev) => {
    if (ws !== socket) return;
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    if (m.type === 'sessions_sync') {
      sessionSync = handleBridgeMessage(m, socket);
    } else {
      sessionSync.then(() => handleBridgeMessage(m, socket)).catch(() => {});
    }
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    connected = false;
    clearInterval(pingTimer);
    scheduleReconnect();
  };
  socket.onerror = () => {};
}
function registerBrowser(socket = ws) {
  socket?.send(JSON.stringify({ type: 'register', role: 'extension', version: chrome.runtime.getManifest().version, name: browserIdentity?.name,
    capabilities: ['snapshot_layout_containers', 'nested_controls', 'native_window', 'screenshot_restore', 'screenshot_no_switch', 'atomic_batch', 'command_deadline', 'smooth_pointer', 'background_links', 'snapshot_match'] }));
}
function scheduleReconnect() {
  setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 1.7, 15000);
}
chrome.alarms.create('atb-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'atb-keepalive' && !connected) connect(); });

restore().then(connect);

// ---------- 会话 ----------
function ensureSession(sid, info = {}) {
  let s = sessions.get(sid);
  if (s) {
    if (!s.adopted) s.adopted = new Set();
    if (info.name) s.name = info.name;
    if (info.color) s.color = info.color;
    return s;
  }
  // Resume only the same MCP process after reconnect. Display names are not identity.
  for (const [oldId, old] of sessions) {
    if (!old.active && !old.closing && info.resumeKey && old.resumeKey === info.resumeKey) {
      sessions.delete(oldId);
      old.id = sid;
      old.active = true;
      if (!old.adopted) old.adopted = new Set();
      if (info.color) old.color = info.color;
      for (const tid of old.tabIds) tabOwner.set(tid, sid);
      sessions.set(sid, old);
      persist();
      return old;
    }
  }
  s = {
    id: sid,
    name: info.name || sid.slice(0, 8),
    resumeKey: info.resumeKey || null,
    color: info.color || COLORS[sessions.size % COLORS.length],
    groupId: null,
    tabIds: new Set(),
    adopted: new Set(), // 接管来的用户标签(不是本会话开的),清理时只还不关
    active: true,
  };
  sessions.set(sid, s);
  persist();
  return s;
}

async function handleBridgeMessage(m, connection = ws) {
  if (m.type === 'command') {
    const t0 = Date.now();
    let reply;
    try {
      const session = ensureSession(m.sessionId, m.session);
      const handler = Object.hasOwn(handlers, m.action) ? handlers[m.action] : null;
      if (!handler) throw new Error(`unknown action: ${m.action}`);
      let params = m.params || {};
      if (m.action === 'attach_tab') {
        const tab = await resolveTab(params);
        params = { ...params, tabId: tab.id };
      }
      const key = m.action === 'session_end' ? `session:${session.id}` : params.tabId ?? `session:${session.id}`;
      const data = await enqueue(key, async () => {
        if (!session.active) throw new Error('会话已结束,请重新连接');
        if (m.deadline && Date.now() >= m.deadline) throw new Error('command_expired: 排队命令已过期，操作未执行；请读取当前页面');
        if (m.action === 'session_end') {
          await Promise.all([...session.tabIds].map((id) => commandQueues.get(id)).filter(Boolean));
          if (m.deadline && Date.now() >= m.deadline) throw new Error('command_expired: 清理等待已过期，未关闭标签；请检查当前页面');
        }
        const timed = m.action === 'batch' || m.action === 'session_end';
        return handler(session, timed ? { ...params, deadline: m.deadline } : params);
      });
      reply = { type: 'result', id: m.id, ok: true, data, ms: Date.now() - t0 };
    } catch (e) {
      reply = { type: 'result', id: m.id, ok: false, error: String(e?.message || e) };
    }
    try { if (ws === connection) connection?.send(JSON.stringify(reply)); } catch {}
  } else if (m.type === 'session_closed') {
    const s = sessions.get(m.sessionId);
    if (s) await retireSession(s);
  } else if (m.type === 'sessions_sync') {
    const liveIds = new Set((m.sessions || []).map((info) => info.id));
    await Promise.all([...sessions.values()].filter((s) => !liveIds.has(s.id)).map(retireSession));
    for (const info of m.sessions || []) ensureSession(info.id, info).active = true;
    persist();
  }
}

async function retireSession(s) {
  s.active = false;
  s.closing = true;
  persist();
  try {
    await Promise.all([...s.adopted].map((id) => enqueue(id, () => releaseTab(s, id))));
  } finally { s.closing = false; persist(); }
}

// ---------- tab 归属 / 分组 ----------
function owned(s, tabId) {
  if (!s.active) throw new Error('会话已结束,请重新连接');
  if (tabOwner.get(tabId) !== s.id) {
    throw new Error(
      `tab ${tabId} 不属于会话 "${s.name}" — 要操作它先接管:attach_tab {tabId:${tabId}}(不会新开页面);` +
      `或用 list_tabs / list_all_tabs 看看有哪些标签`
    );
  }
}

async function pickWindow(s) {
  if (s.groupId != null) {
    try { return (await chrome.tabGroups.get(s.groupId)).windowId; } catch { s.groupId = null; }
  }
  const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  return w?.id;
}

async function addToGroup(s, tabId) {
  try {
    if (s.groupId != null) {
      try { await chrome.tabs.group({ tabIds: [tabId], groupId: s.groupId }); return; } catch { s.groupId = null; }
    }
    s.groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(s.groupId, { title: s.name, color: s.color });
  } catch { /* 分组是视觉标识,失败不影响命令本身 */ }
}

// group:false 用于接管用户已经打开的标签 —— chrome.tabs.group 会把 tab 挪到组旁边、
// 打乱用户的标签栏顺序,所以接管默认原地不动,只在内部记归属。
async function ownTab(s, tabId, { group = true, adopted = false } = {}) {
  if (!s.active) throw new Error('会话已结束,无法接管标签');
  tabOwner.set(tabId, s.id);
  s.tabIds.add(tabId);
  if (adopted) s.adopted.add(tabId);
  try { await chrome.tabs.update(tabId, { autoDiscardable: false }); } catch {}
  if (group) await addToGroup(s, tabId);
  persist();
}

// 放手:把标签还给用户。只有当初是我们把它拉进本会话分组的才 ungroup,
// 否则会把用户自己建的标签组给拆了。
async function releaseTab(s, tabId, ungroup = true) {
  if (tabOwner.get(tabId) !== s.id) {
    s.tabIds.delete(tabId);
    s.adopted.delete(tabId);
    return;
  }
  tabOwner.delete(tabId);
  s.tabIds.delete(tabId);
  s.adopted.delete(tabId);
  try { await chrome.tabs.update(tabId, { autoDiscardable: true }); } catch {}
  if (ungroup && s.groupId != null) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (t.groupId === s.groupId) await chrome.tabs.ungroup(tabId);
    } catch {}
  }
  persist();
}

// 受 Chrome 保护、注入不进去的页面
const RESTRICTED_URL = /^(chrome|chrome-untrusted|devtools|edge|about|view-source|chrome-extension|moz-extension|file):/i;
const WEBSTORE_URL = /chromewebstore\.google\.com|chrome\.google\.com\/webstore/i;
function controllable(t) {
  const u = t.url || t.pendingUrl || '';
  return !!u && !RESTRICTED_URL.test(u) && !WEBSTORE_URL.test(u);
}

function tabInfo(t) {
  const sid = tabOwner.get(t.id);
  return {
    tabId: t.id,
    windowId: t.windowId,
    url: t.url,
    title: t.title,
    status: t.status,
    active: t.active,
    owner: sid ? (sessions.get(sid)?.name || sid) : null,
  };
}

// 找出「要接管哪个标签」:显式 tabId / 当前活动标签 / 按标题或网址模糊匹配
async function resolveTab({ tabId, current, match }) {
  if (tabId != null) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error(`tab ${tabId} 不存在(可能已被关掉)— 用 list_all_tabs 看看现在开着什么`);
    return t;
  }
  if (current) {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    const q = win ? { active: true, windowId: win.id } : { active: true, lastFocusedWindow: true };
    const [t] = await chrome.tabs.query(q);
    if (!t) throw new Error('找不到当前活动标签页(Chrome 里没有普通窗口?)');
    return t;
  }
  if (match) {
    const q = String(match).toLowerCase();
    const cands = (await chrome.tabs.query({}))
      .filter(controllable)
      .filter((t) => (t.url || '').toLowerCase().includes(q) || (t.title || '').toLowerCase().includes(q));
    if (!cands.length) throw new Error(`没有标签页匹配 "${match}" — 用 list_all_tabs 看看都开着什么`);
    if (cands.length > 1) {
      throw new Error(
        `有 ${cands.length} 个标签页匹配 "${match}",改用 tabId 精确指定:\n` +
        cands.map((t) => `  tabId=${t.id}  ${t.title} — ${t.url}`).join('\n')
      );
    }
    return cands[0];
  }
  throw new Error('需要 tabId、current:true 或 match 三者之一,来指定接管哪个标签页');
}

function waitTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    let timer;
    const finish = async () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      try {
        const t = await chrome.tabs.get(tabId);
        resolve({ url: t.url, title: t.title, status: t.status });
      } catch { resolve({ url: '', title: '', status: 'closed' }); }
    };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') finish(); }).catch(finish);
    timer = setTimeout(finish, timeoutMs);
  });
}

// 会话 tab 里点开的新标签(target=_blank 等)自动收编进同一分组
chrome.tabs.onCreated.addListener(async (tab) => {
  const sid = tab.openerTabId != null ? tabOwner.get(tab.openerTabId) : null;
  if (!sid) return;
  const s = sessions.get(sid);
  if (s?.active) {
    await ownTab(s, tab.id, { adopted: s.adopted.has(tab.openerTabId) }).catch(() => {});
  }
});

function forgetClosedTab(tabId) {
  const sid = tabOwner.get(tabId);
  if (sid == null) return;
  tabOwner.delete(tabId);
  const s = sessions.get(sid);
  if (s) { s.tabIds.delete(tabId); s.adopted?.delete(tabId); persist(); }
}
chrome.tabs.onRemoved.addListener(forgetClosedTab);

// console 钩子必须赶在页面脚本之前跑,否则早期日志就丢了。
// 只注入本会话拥有的标签 —— 用户日常浏览的页面一律不碰。
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'loading' || !tabOwner.has(tabId)) return;
  chrome.scripting
    .executeScript({
      target: { tabId },
      files: ['console-hook.js'],
      world: 'MAIN',
      injectImmediately: true,
    })
    .catch(() => {}); // chrome:// 等受限页面注入失败,忽略
});

// ---------- content script 调用 ----------
async function installContent(tabId) {
  const target = { tabId };
  await chrome.scripting.executeScript({ target, files: ['popup-guard.js'], world: 'MAIN' });
  await chrome.scripting.executeScript({ target, files: ['content.js'] });
}

const inputOps = new Set(['click', 'smooth_click', 'hover', 'smooth_hover', 'submit', 'fill',
  'fill_form', 'select', 'press_key', 'scroll', 'upload']);

async function inForeground(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return tab.active && (await chrome.windows.get(tab.windowId)).focused;
}

async function requireBackground(tabId) {
  if (await inForeground(tabId)) throw new Error('tab_in_use: 当前页面正在前台使用，请等待标签回到后台');
}

async function callContent(tabId, msg, backgroundOnly = inputOps.has(msg.op)) {
  const send = async () => {
    if (backgroundOnly) await requireBackground(tabId);
    return chrome.tabs.sendMessage(tabId, { __atb: true, ...msg, backgroundOnly });
  };
  let response;
  try {
    response = await send();
  } catch (e) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(String(e?.message || e))) throw e;
    await installContent(tabId);
    response = await send();
  }
  if (msg.op.startsWith('smooth_') && response?.error === `unknown op: ${msg.op}`) {
    throw new Error('page_script_upgrade_required: 当前页使用旧版页面脚本，请先保留未保存内容，再刷新页面并重新读取快照');
  }
  return unwrap(response);
}
function unwrap(res) {
  if (!res) throw new Error('页面无响应(chrome:// 等受限页面无法控制)');
  if (!res.ok) throw new Error(res.error);
  return res.data;
}

// ---------- 截图(tabs.captureVisibleTab,无调试器) ----------
// captureVisibleTab 只吃 png/jpeg,且只能截「窗口里当前激活标签的可视区域」。
// 默认只截已经选中的标签；整页靠滚动分片再拼。
function capOpts(format, quality) {
  return format === 'jpeg' ? { format: 'jpeg', quality: quality || 85 } : { format: 'png' };
}

// 默认截图和允许临时切换的截图共享锁，避免相互干扰。
// 多会话并行时若不串行化,彼此的激活/恢复会互相踩(甚至把 chrome:// 页面截进来报错)。
// 全局链式锁:同一时刻只跑一个截图操作,其余排队。
let screenshotChain = Promise.resolve();
function withScreenshotLock(fn) {
  const run = screenshotChain.then(fn, fn);
  screenshotChain = run.then(() => {}, () => {}); // 吞掉结果/异常,只留"已完成"信号给下一个
  return run;
}

async function capture(windowId, format, quality, tabId) {
  // Chrome 对 captureVisibleTab 有每秒调用配额,撞上就退避重试
  for (let i = 0; i < 8; i++) {
    try {
      const checkActive = async () => {
        const [active] = await chrome.tabs.query({ active: true, windowId });
        if (active?.id !== tabId) throw new Error('截图期间活动标签已改变,请重试');
      };
      await checkActive();
      const result = await chrome.tabs.captureVisibleTab(windowId, capOpts(format, quality));
      await checkActive();
      return result;
    } catch (e) {
      const msg = String(e?.message || e);
      if (/quota|MAX_CAPTURE/i.test(msg)) { await sleep(550); continue; }
      throw e;
    }
  }
  throw new Error('截图被 Chrome 频率限制挡住 — 稍等一两秒再试');
}

function dataUrlToBlob(url) {
  const [head, b64] = url.split(',');
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: head.match(/:(.*?);/)[1] });
}

async function blobToBase64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

const MAX_FULLPAGE_SLICES = 12;

async function captureFullPage(tabId, windowId, format, quality) {
  const m = await callContent(tabId, { op: 'pageMetrics' });
  const shots = [];
  let hidFixed = false;
  try {
    for (let i = 0; i < MAX_FULLPAGE_SLICES; i++) {
      const target = Math.min(i * m.viewH, Math.max(0, m.height - m.viewH));
      const { scrollY } = await callContent(tabId, { op: 'scroll', to: target }, false);
      await sleep(200); // 等重绘 + 懒加载图片
      shots.push({ y: scrollY, url: await capture(windowId, format, quality, tabId) });
      if (scrollY + m.viewH >= m.height - 1) break;
      if (!hidFixed) { await callContent(tabId, { op: 'hideFixed' }); hidFixed = true; }
    }
  } finally {
    if (hidFixed) await callContent(tabId, { op: 'restoreFixed' }).catch(() => {});
    await callContent(tabId, { op: 'scroll', to: m.scrollY }, false).catch(() => {});
    await callContent(tabId, { op: 'restorePageMetrics' }).catch(() => {});
  }

  const covered = Math.min(m.height, shots[shots.length - 1].y + m.viewH);
  const canvas = new OffscreenCanvas(Math.round(m.viewW * m.dpr), Math.round(covered * m.dpr));
  const ctx = canvas.getContext('2d');
  for (const s of shots) {
    const bmp = await createImageBitmap(dataUrlToBlob(s.url));
    ctx.drawImage(bmp, 0, Math.round(s.y * m.dpr));
    bmp.close();
  }
  const blob = await canvas.convertToBlob(
    format === 'jpeg' ? { type: 'image/jpeg', quality: (quality || 85) / 100 } : { type: 'image/png' }
  );
  return {
    base64: await blobToBase64(blob),
    mimeType: blob.type,
    truncated: covered < m.height ? `页面高 ${m.height}px,只截了前 ${covered}px(上限 ${MAX_FULLPAGE_SLICES} 屏)` : undefined,
  };
}

// ---------- 命令处理器(均已限定会话) ----------
function webURL(url) {
  const target = new URL(url);
  if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) {
    throw new Error('handoff_required: 后台导航仅支持不含账号密码的 http/https 网址');
  }
  return target.href;
}

const handlers = {
  async batch(s, params) {
    owned(s, params.tabId);
    return runBatch(params, (action, args) => handlers[action](s, args));
  },
  async open_tab(s, { url, waitMs = 20000 }) {
    if (!url) throw new Error('url required');
    const windowId = await pickWindow(s);
    if (windowId == null) throw new Error('handoff_required: 当前没有可用于后台操作的 Chrome 窗口');
    const tab = await chrome.tabs.create({ url: webURL(url), active: false, windowId });
    try { await ownTab(s, tab.id); }
    catch (e) { await chrome.tabs.remove(tab.id).catch(() => {}); throw e; }
    const done = await waitTabComplete(tab.id, waitMs);
    return { tabId: tab.id, url: done.url, title: done.title, status: done.status };
  },

  async open_window(s, { url, focused = false, type = 'popup', waitMs = 20000 }) {
    const target = webURL(url);
    if (!['popup', 'normal'].includes(type)) throw new Error('窗口类型仅支持 popup/normal');
    if (!s.active) throw new Error('会话已结束');
    const win = await chrome.windows.create({ url: target, type, focused });
    const tab = win.tabs?.[0];
    if (!tab) throw new Error('新窗口没有返回标签页');
    try { await ownTab(s, tab.id, { group: type === 'normal' }); }
    catch (e) { await chrome.tabs.remove(tab.id).catch(() => {}); throw e; }
    const done = await waitTabComplete(tab.id, waitMs);
    return { tabId: tab.id, windowId: win.id, url: done.url, title: done.title, status: done.status, openedBy: 'extension', focused };
  },

  async list_tabs(s) {
    const out = [];
    for (const tid of s.tabIds) {
      try {
        const t = await chrome.tabs.get(tid);
        out.push({ tabId: tid, url: t.url, title: t.title, status: t.status, adopted: s.adopted.has(tid) });
      } catch {}
    }
    return { session: s.name, color: s.color, tabs: out };
  },

  // 列出 Chrome 里所有标签(不限本会话)—— 挑一个来 attach_tab 用
  async list_all_tabs(s, { match, windowId, includeRestricted = false } = {}) {
    const all = await chrome.tabs.query(windowId != null ? { windowId } : {});
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    const q = (match || '').toLowerCase();
    const tabs = all
      .filter((t) => includeRestricted || controllable(t))
      .filter((t) => !q || (t.url || '').toLowerCase().includes(q) || (t.title || '').toLowerCase().includes(q))
      .map((t) => ({
        ...tabInfo(t),
        mine: tabOwner.get(t.id) === s.id,
        current: !!(win && t.windowId === win.id && t.active),
      }));
    return { session: s.name, count: tabs.length, tabs };
  },

  // 接管一个已经存在的标签页 —— 全程不新建任何页面、不导航、不动标签栏顺序
  async attach_tab(s, { tabId, current = false, match, group = false, force = false, waitMs = 15000 } = {}) {
    const tab = await resolveTab({ tabId, current, match });
    if (!controllable(tab)) {
      throw new Error(`这个标签页无法被控制(Chrome 保护页面 / 本地文件): ${tab.url || '(未知地址)'}`);
    }

    const prevSid = tabOwner.get(tab.id);
    if (prevSid && prevSid !== s.id) {
      const prev = sessions.get(prevSid);
      if (prev?.active && !force) {
        throw new Error(`tab ${tab.id} 正被会话 "${prev.name}" 操作 — 确认要抢过来就传 force:true`);
      }
      if (prev) { prev.tabIds.delete(tab.id); prev.adopted?.delete(tab.id); }
    }

    await ownTab(s, tab.id, { group, adopted: true });

    // 页面若还在加载,等它稳定;已 complete 的不碰
    const done = tab.status === 'complete'
      ? { url: tab.url, title: tab.title, status: 'complete' }
      : await waitTabComplete(tab.id, waitMs);

    try {
      await installContent(tab.id);
    } catch (e) {
      await releaseTab(s, tab.id);
      throw new Error(`接管失败,脚本注入不进这个页面:${String(e?.message || e)}`);
    }
    // console 钩子本该在 document_start 跑;这里是半路接管,只能记录从现在起的日志
    let consoleNote;
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['console-hook.js'], world: 'MAIN' });
      consoleNote = 'console 从接管这一刻开始记录(此前的日志已经错过,要完整日志就 navigate reload 一次)';
    } catch {
      consoleNote = '此页面无法注入 console 钩子,console 命令读不到东西';
    }

    return {
      tabId: tab.id,
      url: done.url,
      title: done.title,
      status: done.status,
      windowId: tab.windowId,
      grouped: group,
      adopted: true,
      stolenFrom: prevSid && prevSid !== s.id ? (sessions.get(prevSid)?.name || prevSid) : undefined,
      note: consoleNote,
    };
  },

  // 放手:把接管来的标签还给用户(不关页面)
  async detach_tab(s, { tabId, ungroup = true } = {}) {
    owned(s, tabId);
    const wasAdopted = s.adopted.has(tabId);
    await releaseTab(s, tabId, ungroup);
    return { detached: tabId, wasAdopted };
  },

  async close_tab(s, { tabId, force = false }) {
    owned(s, tabId);
    if (s.adopted.has(tabId) && !force) {
      throw new Error(
        `tab ${tabId} 是接管来的用户标签页,不替用户关。放手用 detach_tab;真要关传 force:true`
      );
    }
    if (force !== true) await requireBackground(tabId);
    await chrome.tabs.remove(tabId);
    return { closed: tabId };
  },

  async navigate(s, { tabId, url, waitMs = 20000 }) {
    owned(s, tabId);
    await requireBackground(tabId);
    if (url === 'back') await chrome.tabs.goBack(tabId);
    else if (url === 'forward') await chrome.tabs.goForward(tabId);
    else if (url === 'reload') await chrome.tabs.reload(tabId);
    else if (url) await chrome.tabs.update(tabId, { url: webURL(url) });
    else throw new Error('url required(网址 | back | forward | reload)');
    const done = await waitTabComplete(tabId, waitMs);
    return { tabId, url: done.url, title: done.title, status: done.status };
  },

  async activate_tab(s, { tabId }) {
    owned(s, tabId);
    const t = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    return { activated: tabId };
  },

  async snapshot(s, { tabId, maxChars, selector, interactiveOnly, match }) {
    owned(s, tabId);
    const result = await callContent(tabId, { op: 'snapshot', maxChars, selector, interactiveOnly, match });
    // A source update does not replace a content script already in a live page.
    if (result.text && result.contentVersion !== chrome.runtime.getManifest().version) throw new Error('page_script_upgrade_required: 当前页仍使用旧快照脚本，请先保留未保存内容，再刷新页面或重新打开；不要把旧脚本的空快照当成页面没有内容');
    return result;
  },

  async click(s, { tabId, uid, dblClick = false, motion }) {
    owned(s, tabId);
    const result = await callContent(tabId, { op: motion === 'smooth' ? 'smooth_click' : 'click', uid, dblClick });
    if (result.status !== 'background_link') return result;
    owned(s, tabId);
    const opened = await handlers.open_tab(s, { url: result.url, waitMs: 10000 });
    return { status: 'opened_in_background', sourceTabId: tabId, tabId: opened.tabId, url: opened.url,
      nextAction: 'snapshot', note: '请用返回的 tabId 读取新页面。' };
  },

  async fill(s, { tabId, uid, text }) {
    owned(s, tabId);
    return callContent(tabId, { op: 'fill', uid, text });
  },

  async fill_form(s, { tabId, fields }) {
    owned(s, tabId);
    return callContent(tabId, { op: 'fill_form', fields });
  },

  async submit(s, { tabId, uid, waitMs = 20000 }) {
    owned(s, tabId);
    const r = await callContent(tabId, { op: 'submit', uid });
    const done = await waitTabComplete(tabId, waitMs);
    return { ...r, url: done.url, title: done.title };
  },

  async upload(s, { tabId, uid, selector, files }) {
    owned(s, tabId);
    return callContent(tabId, { op: 'upload', uid, selector, files });
  },

  async select(s, { tabId, uid, values }) {
    owned(s, tabId);
    return callContent(tabId, { op: 'select', uid, values });
  },

  async hover(s, { tabId, uid, motion }) {
    owned(s, tabId);
    return callContent(tabId, { op: motion === 'smooth' ? 'smooth_hover' : 'hover', uid });
  },

  async press_key(s, { tabId, key, uid }) {
    owned(s, tabId);
    return callContent(tabId, { op: 'press_key', key, uid });
  },

  async scroll(s, { tabId, uid, to, by }) {
    owned(s, tabId);
    return callContent(tabId, { op: 'scroll', uid, to, by });
  },

  async extract(s, { tabId, selector, format, maxChars }) {
    owned(s, tabId);
    return callContent(tabId, { op: 'extract', selector, format, maxChars });
  },

  async wait_for(s, { tabId, text, selector, gone, visible, timeoutMs = 15000 }) {
    const started = Date.now();
    const deadline = started + timeoutMs;
    for (;;) {
      owned(s, tabId);
      try {
        const result = await callContent(tabId, { op: 'wait_for', text, selector, gone, visible, timeoutMs: Math.max(0, deadline - Date.now()) });
        return { ...result, elapsedMs: Date.now() - started };
      } catch (e) {
        // 原生表单提交可能先回包再跳转,旧文档的等待随之断开。
        // 只恢复这个只读等待,不重放 click/submit 等可能已经完成的操作。
        if (!/message (?:channel|port) closed|frame.*(?:removed|not found)|No frame with id/i.test(String(e?.message || e))) throw e;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`等待超时(${timeoutMs}ms): ${selector || text}`);
        await sleep(Math.min(50, remaining));
        if (Date.now() >= deadline) throw new Error(`等待超时(${timeoutMs}ms): ${selector || text}`);
      }
    }
  },

  async screenshot(s, { tabId, fullPage = false, format = 'png', quality, restoreWindow = false, allowTabSwitch = false }) {
    owned(s, tabId);
    return withScreenshotLock(async () => {
      const tab = await chrome.tabs.get(tabId);
      if (!tab.active && allowTabSwitch !== true) {
        throw new Error('tab_inactive: 目标标签在后台，已保留当前标签。请用 browser_snapshot 或 browser_extract 继续。');
      }
      const win = await chrome.windows.get(tab.windowId);
      const wasMinimized = win.state === 'minimized';
      if (wasMinimized && restoreWindow !== true) {
        throw new Error('window_minimized: 窗口已最小化，Chrome 没有可读画面；请用 browser_snapshot 或 browser_extract 继续。用户明确允许临时显示窗口时可传 restoreWindow:true');
      }
      let prevActiveId = null;
      let restoredFocused = false;
      try {
        if (wasMinimized) {
          await chrome.windows.update(tab.windowId, { state: 'normal', focused: false });
          await sleep(200);
          restoredFocused = (await chrome.windows.get(tab.windowId)).focused;
        }
        if (!tab.active) {
          const [act] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
          prevActiveId = act?.id ?? null;
          await chrome.tabs.update(tabId, { active: true });
          await sleep(150);
        }
        if (fullPage) {
          const result = await captureFullPage(tabId, tab.windowId, format, quality);
          return { ...result, restoredWindow: wasMinimized };
        }
        const url = await capture(tab.windowId, format, quality, tabId);
        return { base64: url.split(',')[1], mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png', restoredWindow: wasMinimized };
      } finally {
        // 只在原来的标签仍存在时才恢复;别恢复到 chrome:// 之类无所谓,反正没截它
        if (prevActiveId != null && prevActiveId !== tabId) {
          try {
            const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
            if (active?.id === tabId) await chrome.tabs.update(prevActiveId, { active: true });
          } catch {}
        }
        if (wasMinimized) {
          try {
            const current = await chrome.windows.get(tab.windowId);
            // Don't re-minimize a window the user has started using.
            if (current.state === 'normal' && (!current.focused || restoredFocused)) await chrome.windows.update(tab.windowId, { state: 'minimized' });
          } catch {}
        }
      }
    });
  },

  async evaluate(s, { tabId, fn }) {
    owned(s, tabId);
    // MAIN world:能访问页面全局(jQuery、React 等),eval 受页面自身 CSP 管。
    // 不用 CDP,所以拿不到 CDP 那种"绕过 CSP"的能力 —— 强 CSP 页面 eval 会被拦。
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [String(fn)],
      func: async (src) => {
        try {
          const f = (0, eval)('(' + src + ')');
          const v = typeof f === 'function' ? await f() : await f;
          if (v === undefined) return { ok: true, value: null };
          try { return { ok: true, value: JSON.parse(JSON.stringify(v)) }; }
          catch { return { ok: true, value: String(v) }; } // 含 DOM 节点/循环引用等不可序列化的值
        } catch (e) {
          return { ok: false, error: String((e && (e.stack || e.message)) || e) };
        }
      },
    });
    const out = res?.result;
    if (!out) throw new Error('页面未返回结果(chrome:// 等受限页面无法执行)');
    if (!out.ok) {
      if (/unsafe-eval|EvalError|Content Security Policy/i.test(out.error)) {
        throw new Error(
          '此页面的 CSP 禁止 eval,无法执行任意 JS(不挂调试器就绕不过)。' +
          '改用 snapshot / extract / click / fill / select 这些不依赖 eval 的工具来完成同样的事。'
        );
      }
      throw new Error(out.error);
    }
    return { value: out.value };
  },

  async console(s, { tabId, limit = 50 }) {
    owned(s, tabId);
    return callContent(tabId, { op: 'console', limit });
  },

  // 改完扩展代码后让它自己重载,省得去 chrome://extensions 手点。
  // 注意 chrome.runtime.reload() 会连 storage.session 一起清掉 —— 标签页本身不受影响,
  // 但归属记录会丢,重载后需要重新 attach_tab / open_tab。
  async reload_extension() {
    setTimeout(() => chrome.runtime.reload(), 100);
    return {
      reloading: true,
      note: '扩展 1~2 秒内重连;期间的命令会报 extension_not_connected,重试即可。' +
        '标签页都还在,但归属记录被清空,重连后要重新 attach_tab。',
    };
  },

  async session_end(s, { closeTabs = true, deadline }) {
    if (typeof closeTabs !== 'boolean') throw new Error('invalid_params: closeTabs 必须为布尔值');
    const remaining = [];
    let closedTabs = 0;
    let releasedTabs = 0;
    await Promise.all([...s.tabIds].map((id) => enqueue(id, async () => {
      if (tabOwner.get(id) !== s.id) return;
      try {
        if (deadline && Date.now() >= deadline) throw new Error('command_expired');
        if (!closeTabs || s.adopted.has(id) || await inForeground(id)) {
          await releaseTab(s, id, s.adopted.has(id));
          releasedTabs++;
        } else {
          await chrome.tabs.remove(id);
          forgetClosedTab(id);
          closedTabs++;
        }
      } catch (error) {
        if (/No tab with id/i.test(String(error?.message))) forgetClosedTab(id);
        else remaining.push(id);
      }
    })));
    if (!s.tabIds.size) s.groupId = null;
    persist();
    if (remaining.length) {
      throw new Error(`cleanup_incomplete: 已关闭 ${closedTabs} 页，已归还 ${releasedTabs} 页。未完成的标签：${remaining.join(', ')}。请先用 list_tabs 核对。`);
    }
    return { closedTabs, releasedTabs };
  },
};

// ---------- popup 通信 ----------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.__atbPopup) return;
  handlePopup(msg).then(sendResponse).catch((e) => sendResponse({ error: String(e?.message || e) }));
  return true;
});
async function handlePopup(msg) {
  if (msg.op === 'status') {
    return {
      connected,
      browserId: browserIdentity?.id,
      browserName: browserIdentity?.name,
      sessions: [...sessions.values()].map((s) => ({
        id: s.id, name: s.name, color: s.color, active: s.active,
        tabs: s.tabIds.size, adopted: s.adopted?.size || 0,
      })),
    };
  }
  if (msg.op === 'rename_browser') {
    const name = typeof msg.name === 'string' ? msg.name.trim() : '';
    if (!name || name.length > 40) throw new Error('名称须为 1–40 个字符');
    if (!browserIdentity) throw new Error('浏览器尚未初始化，请稍后重试');
    browserIdentity = { ...browserIdentity, name };
    await chrome.storage.local.set({ atbBrowserIdentity: browserIdentity });
    if (connected) registerBrowser();
    return { ok: true, browserId: browserIdentity.id, browserName: name };
  }
  if (msg.op === 'end_session') {
    const s = sessions.get(msg.id);
    if (s) {
      await retireSession(s);
      await Promise.all([...s.tabIds].map((id) => commandQueues.get(id)).filter(Boolean));
      await handlers.session_end(s, {});
    }
    return { ok: true };
  }
  return { error: 'unknown op' };
}
