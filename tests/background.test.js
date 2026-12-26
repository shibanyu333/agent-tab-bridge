import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { runBatch } from '../extension/batch.js';

const source = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const event = () => {
  const listeners = new Set();
  return { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn),
    emit: (...args) => Promise.all([...listeners].map((fn) => fn(...args))) };
};

function fixture({ height = 1500, viewH = 1000, message, capture, windowState = 'normal' } = {}) {
  const tabs = new Map([
    [1, { id: 1, url: 'https://test.invalid', status: 'complete', active: true, windowId: 7 }],
    [2, { id: 2, url: 'https://other.invalid', status: 'complete', active: false, windowId: 7 }],
  ]);
  const trace = [];
  const deleted = [];
  const replies = [];
  const shots = [];
  let scrollY = 0;
  const browserWindow = { id: 7, state: windowState, focused: false };
  const windowUpdates = [];
  const chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} },
      onChanged: event() },
    alarms: { create() {}, onAlarm: event() },
    runtime: { getManifest: () => ({ version: 'test' }), onMessage: event() },
    windows: { getLastFocused: async () => ({ ...browserWindow }), get: async () => ({ ...browserWindow }),
      update: async (_id, props) => { windowUpdates.push(props); Object.assign(browserWindow, props); return { ...browserWindow }; } },
    tabGroups: { get: async () => ({ windowId: 7 }), update: async () => {} },
    scripting: { executeScript: async () => [] },
    tabs: {
      onCreated: event(), onRemoved: event(), onUpdated: event(),
      get: async (id) => { if (!tabs.has(id)) throw new Error('Tab missing'); return tabs.get(id); },
      query: async (q) => [...tabs.values()].filter((t) => (!q.active || t.active) && (q.windowId == null || t.windowId === q.windowId)),
      update: async (id, props) => {
        if (props.active) for (const t of tabs.values()) t.active = false;
        Object.assign(tabs.get(id), props); return tabs.get(id);
      },
      group: async () => 9, ungroup: async () => {},
      remove: async (ids) => {
        for (const id of Array.isArray(ids) ? ids : [ids]) {
          deleted.push(id); tabs.delete(id); await chrome.tabs.onRemoved.emit(id);
        }
      },
      captureVisibleTab: async () => {
        shots.push(scrollY); await capture?.(chrome);
        return 'data:image/png;base64,AA==';
      },
      sendMessage: async (id, msg) => {
        trace.push([id, msg.op]);
        const custom = await message?.(id, msg);
        if (custom) return custom;
        if (msg.op === 'pageMetrics') return { ok: true, data: { height, viewH, viewW: 100, dpr: 1, scrollY } };
        if (msg.op === 'scroll') { scrollY = Math.min(msg.to, Math.max(0, height - viewH)); return { ok: true, data: { scrollY } }; }
        return { ok: true, data: { found: true } };
      },
    },
  };
  class WS { constructor() { this.readyState = 1; } send(raw) { replies.push(JSON.parse(raw)); } }
  class Canvas {
    getContext() { return { drawImage() {} }; }
    async convertToBlob() { return new Blob([new Uint8Array([1])], { type: 'image/png' }); }
  }
  const timers = new Set();
  const context = vm.createContext({ chrome, URL, runBatch, crypto: webcrypto, WebSocket: WS, console, Blob, Uint8Array, atob, btoa,
    OffscreenCanvas: Canvas, createImageBitmap: async () => ({ close() {} }),
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => 0, clearInterval });
  vm.runInContext(source + '\nglobalThis.api = { handlers, ensureSession, handleBridgeMessage, tabOwner, captureFullPage, handlePopup };', context);
  const api = context.api;
  const cmd = async (sessionId, action, params = {}, extra = {}) => {
    const id = `test-${Math.random()}`;
    await api.handleBridgeMessage({ type: 'command', id, sessionId, session: { name: sessionId }, action, params, ...extra });
    return replies.find((r) => r.id === id);
  };
  return { api, chrome, tabs, trace, deleted, shots, cmd, browserWindow, windowUpdates, cleanup: () => { for (const t of timers) clearTimeout(t); } };
}

test('foreground tabs keep their selection and contents when an agent tries to write or clean up', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.browserWindow.focused = true;
  const s = f.api.ensureSession('s1', { name: 's1' });
  f.chrome.windows.create = async () => ({ id: 7, tabs: [f.tabs.get(1)] });
  await f.api.handlers.open_window(s, { url: 'https://test.invalid' });
  await f.api.handlers.attach_tab(s, { tabId: 2 });
  for (const action of ['fill', 'click', 'hover', 'submit', 'scroll', 'navigate', 'close_tab']) {
    const reply = await f.cmd('s1', action, { tabId: 1, uid: 'opaque' });
    assert.match(reply.error, /tab_in_use/);
  }
  assert.equal(f.trace.length, 0);
  assert.equal((await f.cmd('s1', 'snapshot', { tabId: 1 })).ok, true);
  assert.equal((await f.cmd('s1', 'click', { tabId: 2, uid: 'opaque' })).ok, true);
  const cleanup = await f.cmd('s1', 'session_end');
  assert.equal(cleanup.data.releasedTabs, 2);
  assert.deepEqual(f.deleted, []);
  assert.equal(f.tabs.get(1).active, true);
});

test('same-tab commands serialize, different tabs remain concurrent', async (t) => {
  const gate = deferred();
  const started = deferred();
  const f = fixture({ message: async (_id, msg) => {
    if (msg.op === 'wait_for') { started.resolve(); await gate.promise; }
  } });
  t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  await f.api.handlers.attach_tab(s, { tabId: 2 });
  const wait = f.cmd('s1', 'wait_for', { tabId: 1, text: 'ready' });
  await started.promise;
  const queued = f.cmd('s1', 'snapshot', { tabId: 1 });
  const parallel = await f.cmd('s1', 'snapshot', { tabId: 2 });
  assert.equal(parallel.ok, true);
  assert.equal(f.trace.some(([id, op]) => id === 1 && op === 'snapshot'), false);
  gate.resolve();
  assert.equal((await wait).ok, true);
  assert.equal((await queued).ok, true);
});

test('disconnect returns adopted tabs and does not capture later user tabs', async (t) => {
  const f = fixture(); t.after(f.cleanup);
  const s = f.api.ensureSession('old', { name: 'old' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  await f.api.handleBridgeMessage({ type: 'session_closed', sessionId: 'old' });
  assert.equal(f.api.tabOwner.has(1), false);
  f.tabs.set(3, { id: 3, url: 'https://child.invalid', openerTabId: 1, windowId: 7 });
  await f.chrome.tabs.onCreated.emit(f.tabs.get(3));
  assert.equal(f.api.tabOwner.has(3), false);
  await f.api.handlers.session_end(s, {});
  assert.deepEqual(f.deleted, []);
  assert.equal((await f.cmd('old', 'snapshot', { tabId: 1 })).ok, false);
});

test('bridge reconciliation retires absent sessions and releases user tabs', async (t) => {
  const f = fixture(); t.after(f.cleanup);
  const s = f.api.ensureSession('lost', { name: 'lost' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  await f.api.handleBridgeMessage({ type: 'sessions_sync', sessions: [] });
  assert.equal(s.active, false);
  assert.equal(f.api.tabOwner.has(1), false);
});

test('commands queued before disconnect cannot mutate a released user tab', async (t) => {
  const gate = deferred(); const started = deferred();
  const f = fixture({ message: async (_id, msg) => {
    if (msg.op === 'wait_for') { started.resolve(); await gate.promise; }
  } }); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  const wait = f.cmd('s1', 'wait_for', { tabId: 1, text: 'ready' });
  await started.promise;
  const queued = f.cmd('s1', 'fill', { tabId: 1, uid: 'old', text: 'unwanted' });
  const closed = f.api.handleBridgeMessage({ type: 'session_closed', sessionId: 's1' });
  gate.resolve();
  await wait;
  assert.equal((await queued).ok, false);
  await closed;
  assert.equal(f.trace.some(([, op]) => op === 'fill'), false);
  assert.equal(f.api.tabOwner.has(1), false);
});

test('children of adopted user tabs are also protected during cleanup', async (t) => {
  const f = fixture(); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  f.tabs.set(3, { id: 3, url: 'https://child.invalid', openerTabId: 1, windowId: 7 });
  await f.chrome.tabs.onCreated.emit(f.tabs.get(3));
  assert.equal(s.adopted.has(3), true);
  const result = await f.api.handlers.session_end(s, {});
  assert.equal(result.releasedTabs, 2);
  assert.deepEqual(f.deleted, []);
});

test('session cleanup ignores an extraneous tabId without waiting on itself', async (t) => {
  const f = fixture(); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  const response = await f.cmd('s1', 'session_end', { tabId: 1 });
  assert.equal(response.ok, true);
  assert.equal(response.data.releasedTabs, 1);
});

for (const [height, expected, truncated] of [[500, 1, false], [1500, 2, false], [2500, 3, false], [12000, 12, false], [13000, 12, true]]) {
  test(`full-page screenshot covers ${height}px with correct slice limit`, async (t) => {
    const f = fixture({ height }); t.after(f.cleanup);
    const result = await f.api.captureFullPage(1, 7, 'png');
    assert.equal(f.shots.length, expected);
    assert.equal(Boolean(result.truncated), truncated);
    if (!truncated) assert.equal(f.shots.at(-1), Math.max(0, height - 1000));
    assert.equal(f.trace.at(-1)[1], 'restorePageMetrics');
  });
}

test('default background screenshots leave the selected tab and window untouched', async (t) => {
  for (const state of ['normal', 'minimized']) {
    const f = fixture({ windowState: state }); t.after(f.cleanup);
    const updates = [];
    const update = f.chrome.tabs.update;
    f.chrome.tabs.update = async (id, props) => {
      if (props.active) updates.push(id);
      return update(id, props);
    };
    const s = f.api.ensureSession('s1', { name: 's1' });
    await f.api.handlers.attach_tab(s, { tabId: 2 });
    for (const fullPage of [false, true]) {
      await assert.rejects(f.api.handlers.screenshot(s, { tabId: 2, fullPage, restoreWindow: true }), /tab_inactive/);
    }
    assert.deepEqual(updates, []);
    assert.deepEqual(f.windowUpdates, []);
    assert.deepEqual(f.shots, []);
    assert.deepEqual(f.trace, []);
  }
});

test('screenshot aborts on user tab switch and preserves their selection', async (t) => {
  const f = fixture({ capture: async (chrome) => chrome.tabs.update(1, { active: true }) }); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 2 });
  await assert.rejects(f.api.handlers.screenshot(s, { tabId: 2, allowTabSwitch: true }), /活动标签已改变/);
  assert.equal(f.tabs.get(1).active, true);
});

test('page operation errors are returned without retrying side effects', async (t) => {
  let attempts = 0;
  const f = fixture({ message: async (_id, msg) => {
    if (msg.op === 'submit') { attempts++; return { ok: false, error: '表单校验失败' }; }
  } }); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  await assert.rejects(f.api.handlers.submit(s, { tabId: 1, uid: 'expired' }), /校验失败/);
  assert.equal(attempts, 1);
});

test('wait_for follows a document transition with the original timeout budget', async (t) => {
  const budgets = [];
  const f = fixture({ message: async (_id, msg) => {
    if (msg.op !== 'wait_for') return;
    budgets.push(msg.timeoutMs);
    if (budgets.length === 1) throw new Error('A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received');
  } }); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  const result = await f.api.handlers.wait_for(s, { tabId: 1, text: 'Submitted', timeoutMs: 1000 });
  assert.equal(result.found, true);
  assert.equal(budgets.length, 2);
  assert.ok(budgets[1] < budgets[0]);
});

test('wait_for does not retry page errors or reset its budget on repeated navigation', async (t) => {
  let attempts = 0;
  let navigation = false;
  const f = fixture({ message: async (_id, msg) => {
    if (msg.op !== 'wait_for') return;
    attempts++;
    if (navigation) throw new Error('The message port closed before a response was received.');
    return { ok: false, error: 'invalid selector' };
  } }); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  await assert.rejects(f.api.handlers.wait_for(s, { tabId: 1, selector: '[', timeoutMs: 1000 }), /invalid selector/);
  assert.equal(attempts, 1);
  navigation = true;
  await assert.rejects(f.api.handlers.wait_for(s, { tabId: 1, text: 'Submitted', timeoutMs: 80 }), /等待超时/);
  assert.ok(attempts < 10);
});


test('minimized screenshots explain how to restore instead of returning image readback failed', async (t) => {
  const f = fixture({ windowState: 'minimized' }); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  await assert.rejects(f.api.handlers.screenshot(s, { tabId: 1 }), /window_minimized.*restoreWindow/);
  assert.equal(f.shots.length, 0);
  assert.equal(f.windowUpdates.length, 0);
});

test('opt-in screenshot restores a minimized window and puts it back even after failure', async (t) => {
  let fail = false;
  const f = fixture({ windowState: 'minimized', capture: async () => { if (fail) throw new Error('capture failed'); } }); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  const shot = await f.api.handlers.screenshot(s, { tabId: 1, restoreWindow: true });
  assert.equal(shot.restoredWindow, true);
  assert.equal(f.shots.length, 1);
  assert.equal(f.browserWindow.state, 'minimized');
  assert.equal(f.windowUpdates.some((p) => p.focused === true), false);
  fail = true;
  await assert.rejects(f.api.handlers.screenshot(s, { tabId: 1, restoreWindow: true }), /capture failed/);
  assert.equal(f.browserWindow.state, 'minimized');
});

test('restored screenshot leaves a window alone if the user has focused it', async (t) => {
  let f;
  f = fixture({ windowState: 'minimized', capture: async () => { f.browserWindow.focused = true; } }); t.after(f.cleanup);
  const s = f.api.ensureSession('s1', { name: 's1' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  await f.api.handlers.screenshot(s, { tabId: 1, restoreWindow: true });
  assert.equal(f.browserWindow.state, 'normal');
});

test('native windows use a known HTTP URL without granting global popup permissions', async (t) => {
  const f = fixture(); t.after(f.cleanup);
  const created = [];
  f.chrome.windows.create = async (options) => {
    created.push(options);
    const tab = { id: 9, windowId: 8, url: options.url, status: 'complete' };
    f.tabs.set(9, tab);
    return { id: 8, tabs: [tab] };
  };
  const s = f.api.ensureSession('s1', { name: 's1' });
  const opened = await f.api.handlers.open_window(s, { url: 'https://test.invalid/diagnostic' });
  assert.equal(created[0].focused, false);
  assert.equal(created[0].type, 'popup');
  assert.equal(opened.tabId, 9);
  assert.equal(f.api.tabOwner.get(9), s.id);
  assert.equal(s.adopted.has(9), false);
  for (const url of ['javascript:alert(1)', 'file:///tmp/x', 'https://name:password@test.invalid']) {
    await assert.rejects(f.api.handlers.open_window(s, { url }), /http\/https/);
  }
  assert.equal(created.length, 1);
});

test('an entire batch holds the tab queue while other tabs remain usable', async (t) => {
  const gate=deferred();const started=deferred();
  const f=fixture({message:async(_id,msg)=>{if(msg.op==='wait_for'){started.resolve();await gate.promise;}}});t.after(f.cleanup);
  const s=f.api.ensureSession('s1',{name:'s1'});
  await f.api.handlers.attach_tab(s,{tabId:1});await f.api.handlers.attach_tab(s,{tabId:2});
  const batch=f.cmd('s1','batch',{tabId:1,steps:[{action:'wait_for',text:'ready'},{action:'click',uid:'opaque'}]});
  await started.promise;
  const queued=f.cmd('s1','snapshot',{tabId:1});
  const other=await f.cmd('s1','snapshot',{tabId:2});assert.equal(other.ok,true);
  assert.equal(f.trace.some(([id,op])=>id===1&&op==='snapshot'),false);
  gate.resolve();assert.equal((await batch).data.completed,2);await queued;
  assert.deepEqual(f.trace.filter(([id])=>id===1).map(([,op])=>op),['wait_for','click','snapshot']);
});

test('same display names cannot inherit old tabs; only the original reconnect identity can resume',async(t)=>{
  const f=fixture();t.after(f.cleanup);
  f.chrome.windows.create=async(options)=>({id:7,tabs:[{...f.tabs.get(1),url:options.url}]});
  const original=f.api.ensureSession('original',{name:'Codex',resumeKey:'original-process-key'});
  await f.api.handlers.open_window(original,{url:'https://test.invalid'});
  await f.api.handleBridgeMessage({type:'session_closed',sessionId:'original'});
  const unrelated=f.api.ensureSession('unrelated',{name:'Codex',resumeKey:'different-process-key'});
  assert.equal(unrelated.tabIds.size,0);assert.equal(f.api.tabOwner.get(1),'original');
  const resumed=f.api.ensureSession('resumed',{name:'Codex',resumeKey:'original-process-key'});
  assert.equal(resumed.tabIds.has(1),true);assert.equal(f.api.tabOwner.get(1),'resumed');
});

test('expired queued writes never run after the calling agent has timed out',async(t)=>{
  const gate=deferred();const started=deferred();
  const f=fixture({message:async(_id,msg)=>{if(msg.op==='wait_for'){started.resolve();await gate.promise;}}});t.after(f.cleanup);
  const s=f.api.ensureSession('s1',{name:'s1'});await f.api.handlers.attach_tab(s,{tabId:1});
  const waiting=f.cmd('s1','wait_for',{tabId:1,text:'ready'});await started.promise;
  const expired=f.cmd('s1','click',{tabId:1,uid:'opaque'},{deadline:Date.now()-1});
  gate.resolve();await waiting;
  const reply=await expired;assert.equal(reply.ok,false);assert.match(reply.error,/command_expired/);
  assert.equal(f.trace.some(([,op])=>op==='click'),false);
});

test('session cleanup cannot close tabs after its deadline while waiting for a busy tab',async(t)=>{
  const gate=deferred();const started=deferred();
  const f=fixture({message:async(_id,msg)=>{if(msg.op==='wait_for'){started.resolve();await gate.promise;}}});t.after(f.cleanup);
  f.chrome.windows.create=async(options)=>({id:7,tabs:[{...f.tabs.get(1),url:options.url}]});
  const s=f.api.ensureSession('s1',{name:'s1'});await f.api.handlers.open_window(s,{url:'https://test.invalid'});
  const waiting=f.cmd('s1','wait_for',{tabId:1,text:'ready'});await started.promise;
  const cleanup=f.cmd('s1','session_end',{}, {deadline:Date.now()+30});
  await new Promise((resolve)=>setTimeout(resolve,50));gate.resolve();await waiting;
  const result=await cleanup;assert.equal(result.ok,false);assert.match(result.error,/command_expired/);assert.equal(f.tabs.has(1),true);
});

test('keeping tabs releases ownership so another session can take over', async (t) => {
  const f = fixture(); t.after(f.cleanup);
  f.chrome.windows.create = async () => ({ id: 7, tabs: [f.tabs.get(2)] });
  const s = f.api.ensureSession('first');
  await f.api.handlers.open_window(s, { url: 'https://other.invalid' });
  await f.api.handlers.attach_tab(s, { tabId: 1 });
  const invalid = await f.cmd('first', 'session_end', { closeTabs: 'false' });
  assert.match(invalid.error, /invalid_params/);
  const result = await f.cmd('first', 'session_end', { closeTabs: false });
  assert.equal(result.ok, true);
  assert.equal(result.data.closedTabs, 0);
  assert.equal(result.data.releasedTabs, 2);
  assert.deepEqual(f.deleted, []);
  assert.equal(f.api.tabOwner.size, 0);
  assert.equal((await f.cmd('next', 'attach_tab', { tabId: 2 })).ok, true);
  assert.equal((await f.cmd('first', 'close_tab', { tabId: 2 })).ok, false);
});

test('partial cleanup reports the remaining tab and a retry touches only that tab', async (t) => {
  const f = fixture(); t.after(f.cleanup);
  const s = f.api.ensureSession('s');
  for (const id of [1, 2]) {
    f.chrome.windows.create = async () => ({ id: 7, tabs: [f.tabs.get(id)] });
    await f.api.handlers.open_window(s, { url: 'https://test.invalid' });
  }
  const remove = f.chrome.tabs.remove;
  f.chrome.tabs.remove = async (id) => {
    if ([id].flat().includes(2)) throw new Error('Tab cannot be edited');
    return remove(id);
  };
  const partial = await f.cmd('s', 'session_end');
  assert.equal(partial.ok, false);
  assert.match(partial.error, /cleanup_incomplete.*2/);
  assert.deepEqual([...s.tabIds], [2]);
  assert.deepEqual(f.deleted, [1]);
  f.chrome.tabs.remove = remove;
  const retry = await f.cmd('s', 'session_end');
  assert.equal(retry.data.closedTabs, 1);
  assert.deepEqual(f.deleted, [1, 2]);
});
