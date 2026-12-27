import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { runBatch } from '../extension/batch.js';
import { VERSION } from '../bridge/version.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'chrome-extension://' + 'a'.repeat(32);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atb-test-'));
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const env = { ...process.env, ATB_PORT: String(port), ATB_STATE_DIR: dir, ATB_EXTENSION_ID: 'a'.repeat(32) };
  const child = spawn(process.execPath, [path.join(root, 'bridge/server.js')], { env, stdio: 'ignore' });
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    await fs.rm(dir, { recursive: true, force: true });
  });
  const health = async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { await health(); ready = true; break; } catch { await sleep(30); }
  }
  assert.equal(ready, true, 'isolated bridge did not start');
  const token = (await fs.readFile(path.join(dir, 'token'), 'utf8')).trim();
  const connect = async (url, options) => {
    const socket = new WebSocket(url, options); sockets.push(socket);
    const first = once(socket, 'message');
    await once(socket, 'open');
    return { socket, registered: JSON.parse((await first)[0]) };
  };
  return { dir, env, port, token, sockets, connect, health };
}

test('extension connects without a key but requires the exact pinned Origin', async (t) => {
  const f = await setup(t);
  for (const suppliedOrigin of ['null', undefined, 'https://evil.invalid', 'chrome-extension://' + 'b'.repeat(32)]) {
    const socket = new WebSocket(`ws://127.0.0.1:${f.port}/extension`, { origin: suppliedOrigin });
    f.sockets.push(socket);
    const denied = await new Promise((resolve) => { socket.on('open', () => resolve(false)); socket.on('error', () => resolve(true)); });
    assert.equal(denied, true, 'untrusted extension was accepted');
  }
  assert.equal((await f.health()).extension, false);
  const ext = await f.connect(`ws://127.0.0.1:${f.port}/extension`, { origin });
  assert.equal(ext.registered.type, 'sessions_sync');
  assert.equal((await f.health()).extension, true);
  ext.socket.send(JSON.stringify({ type: 'register', version: '0.4.1' }));
  for (let i = 0; i < 20 && (await f.health()).extensionVersion !== '0.4.1'; i++) await sleep(10);
  assert.equal((await f.health()).extensionVersion, '0.4.1');
  await assert.rejects(fs.access(path.join(f.dir, 'extension-token')));
});

test('replacing an extension cannot let the old socket settle new commands', async (t) => {
  const f = await setup(t);
  await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=same-profile`, { origin });
  const ext = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=same-profile`, { origin });
  const agent = await f.connect(`ws://127.0.0.1:${f.port}/agent?token=${f.token}&name=regression`);
  const routed = once(ext.socket, 'message');
  const result = once(agent.socket, 'message');
  agent.socket.send(JSON.stringify({ type: 'command', id: 'q1', action: 'snapshot', params: { tabId: 1 } }));
  const command = JSON.parse((await routed)[0]);
  await sleep(20);
  ext.socket.send(JSON.stringify({ type: 'result', id: command.id, ok: true, data: { text: 'new extension' } }));
  const response = JSON.parse((await result)[0]);
  assert.equal(response.ok, true);
  assert.equal(response.data.text, 'new extension');
});

test('REST requires the Bearer scheme and a valid agent key', async (t) => {
  const f = await setup(t);
  const request = (authorization) => fetch(`http://127.0.0.1:${f.port}/v1/sessions`, {
    headers: authorization ? { authorization } : {},
  });
  assert.equal((await request()).status, 401);
  assert.equal((await request(f.token)).status, 401);
  assert.equal((await request('Bearer invalid')).status, 401);
  assert.equal((await request('Bearer ' + f.token)).status, 200);
});

test('concurrent initial MCP tool calls share one real bridge session', async (t) => {
  const f = await setup(t);
  const ext = await f.connect(`ws://127.0.0.1:${f.port}/extension`, { origin });
  const sessionIds = [];
  ext.socket.on('message', (raw) => {
    const command = JSON.parse(raw);
    if (command.type !== 'command') return;
    sessionIds.push(command.sessionId);
    ext.socket.send(JSON.stringify({ type: 'result', id: command.id, ok: true, data: { session: 'regression', tabs: [] } }));
  });
  const client = new Client({ name: 'regression', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'mcp/index.js')], env: f.env, stderr: 'pipe' });
  t.after(() => client.close());
  await client.connect(transport);
  const results = await Promise.all(Array.from({ length: 6 }, () => client.callTool({ name: 'browser_list_tabs', arguments: {} })));
  assert.equal(results.every((r) => !r.isError), true);
  assert.equal(sessionIds.length, 6);
  assert.equal(new Set(sessionIds).size, 1);
  assert.equal((await f.health()).sessions, 1);
});

test('MCP batch runs ordered steps, returns compact results and stops before unsafe follow-up', async (t) => {
  const f = await setup(t);
  const ext = await f.connect(`ws://127.0.0.1:${f.port}/extension`, { origin });
  const commands = [];
  let wireCalls = 0;
  ext.socket.send(JSON.stringify({ type: 'register', version: VERSION, capabilities: ['atomic_batch', 'background_links'] }));
  let failure;
  ext.socket.on('message', async (raw) => {
    const command = JSON.parse(raw);
    if (command.type !== 'command') return;
    wireCalls++;
    const data = await runBatch(command.params, async (action, params) => {
      commands.push({ action, params });
      if (failure === action) throw new Error('synthetic failure');
      return action === 'fill_form'
        ? [{ uid: 'known', ...(failure === 'field' ? { error: '字段已失效' } : { filled: true }) }]
        : action === 'snapshot' ? { text: 'final snapshot', elements: 1 } : { done: action };
    });
    ext.socket.send(JSON.stringify({ type: 'result', id: command.id, ok: true, data }));
  });
  const client = new Client({ name: 'batch-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'mcp/index.js')], env: f.env, stderr: 'pipe' });
  t.after(() => client.close());
  await client.connect(transport);
  const steps = [
    { action: 'fill_form', fields: [{ uid: 'known', value: 'example' }] },
    { action: 'submit', uid: 'known-submit' },
    { action: 'wait_for', text: 'Saved' },
    { action: 'snapshot', interactiveOnly: true },
  ];
  const callBatch = (args) => client.callTool({ name: 'browser_batch', arguments: { tabId: 7, steps, ...args } });
  let response = await callBatch();
  let data = JSON.parse(response.content[0].text);
  assert.equal(Boolean(response.isError), false);
  assert.equal(data.completed, 4);
  assert.equal(wireCalls, 1, 'the entire batch uses one bridge command');
  assert.deepEqual(commands.map((c) => c.action), steps.map((s) => s.action));
  assert.equal(commands.every((c) => c.params.tabId === 7), true);
  assert.equal(commands.at(-1).params.interactiveOnly, true);
  assert.equal(data.result.text, 'final snapshot');
  assert.equal(data.steps.every((step) => !('data' in step)), true);

  commands.length = 0;
  response = await callBatch({ returnAll: true });
  data = JSON.parse(response.content[0].text);
  assert.equal(data.steps[0].data[0].filled, true);
  assert.equal('result' in data, false);

  commands.length = 0;
  failure = 'submit';
  response = await callBatch(); data = JSON.parse(response.content[0].text);
  assert.equal(response.isError, true);
  assert.equal(data.completed, 1);
  assert.equal(data.failedStep, 2);
  assert.deepEqual(commands.map((c) => c.action), ['fill_form', 'submit']);

  commands.length = 0;
  failure = 'field';
  response = await callBatch(); data = JSON.parse(response.content[0].text);
  assert.equal(response.isError, true);
  assert.match(data.error, /字段已失效/);
  assert.deepEqual(commands.map((c) => c.action), ['fill_form']);

  commands.length = 0;
  response = await callBatch({ steps: [steps[0], { action: 'wait_for' }] });
  assert.equal(response.isError, true);
  assert.equal(commands.length, 0, 'invalid later steps must fail before the first write');
  response = await callBatch({ steps: [{ action: 'close_tab' }] });
  assert.equal(response.isError, true);
  assert.equal(commands.length, 0);
});

function mockBrowser(extension, label) {
  const received = [];
  extension.socket.send(JSON.stringify({ type: 'register', version: VERSION, name: label, capabilities: ['atomic_batch', 'background_links'] }));
  extension.socket.on('message', async (raw) => {
    const m = JSON.parse(raw);
    if (m.type !== 'command') return;
    const perform = async (action, params) => {
      received.push({ ...m, action, params });
      return { text: label, elements: 0, tabId: params.tabId ?? 1, tabs: [] };
    };
    const data = m.action === 'batch' ? await runBatch(m.params, perform) : await perform(m.action, m.params);
    extension.socket.send(JSON.stringify({ type: 'result', id: m.id, ok: true, data }));
  });
  return received;
}

async function mcpFixture(t, f) {
  const client = new Client({ name: 'multi-profile-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'mcp/index.js')], env: f.env, stderr: 'pipe' }));
  t.after(() => client.close());
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { error: Boolean(r.isError), text: r.content[0].text };
  };
  return { client, call };
}

test('two Chrome profiles coexist and concurrent MCP calls route identical tab IDs independently', async (t) => {
  const f = await setup(t);
  const a = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-work`, { origin });
  const b = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-personal`, { origin });
  const receivedA = mockBrowser(a, '工作');
  const receivedB = mockBrowser(b, '个人');
  const { call, client } = await mcpFixture(t, f);
  assert.equal((await f.health()).browserCount, 2);
  assert.equal(a.socket.readyState, WebSocket.OPEN);
  const tools = await client.listTools();
  assert.ok(tools.tools.every((tool) => tool.inputSchema.properties.browserId));
  const inventory = JSON.parse((await call('browser_list_browsers')).text);
  assert.deepEqual(new Set(inventory.browsers.map((x) => x.name)), new Set(['工作', '个人']));
  const ambiguous = await call('browser_click', { tabId: 1, uid: 'opaque' });
  assert.equal(ambiguous.error, true);
  assert.match(ambiguous.text, /browser_selection_required/);
  assert.equal(receivedA.length + receivedB.length, 0);
  const results = await Promise.all([
    call('browser_snapshot', { tabId: 1, browserId: 'profile-work' }),
    call('browser_snapshot', { tabId: 1, browserId: 'profile-personal' }),
  ]);
  assert.ok(results.every((r) => !r.error));
  assert.match(results[0].text, /profile-work/);
  assert.match(results[1].text, /profile-personal/);
  assert.equal(receivedA.length, 1);
  assert.equal(receivedB.length, 1);
  await call('browser_select_browser', { browserId: 'profile-work' });
  const selected = JSON.parse((await call('browser_list_tabs')).text);
  assert.equal(selected.browserId, 'profile-work');
  assert.equal(receivedA.length, 2);
  assert.equal(receivedB.length, 1);
  const beforeA = receivedA.length;
  const beforeB = receivedB.length;
  const missing = await call('browser_click', { tabId: 1, uid: 'opaque', browserId: 'not-connected' });
  assert.equal(missing.error, true);
  assert.match(missing.text, /browser_not_connected/);
  assert.equal(receivedA.length, beforeA);
  assert.equal(receivedB.length, beforeB);
  const reads = [{ action: 'snapshot', tabId: 1 }, { action: 'snapshot', tabId: 2 }];
  const multi = JSON.parse((await call('browser_read_tabs', { reads, browserId: 'profile-personal' })).text);
  assert.equal(multi.succeeded, 2);
  assert.equal(multi.browserId, 'profile-personal');
  assert.deepEqual(multi.results.map(r => r.text), ['个人', '个人']);
  assert.equal(receivedA.length, beforeA);
  assert.equal(receivedB.length, beforeB + 2);
  const duplicate = await call('browser_read_tabs', { reads: [reads[0], reads[0]] });
  assert.equal(duplicate.error, true);
  assert.equal(receivedA.length, beforeA);
  const invalid = await call('browser_read_tabs', { reads: [reads[0], { action: 'click', tabId: 2 }] });
  assert.equal(invalid.error, true);
  assert.equal(receivedA.length, beforeA);
});

test('a bound profile disconnect cannot silently redirect to another and reconnect preserves its identity', async (t) => {
  const f = await setup(t);
  const a = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-work`, { origin });
  const receivedA = mockBrowser(a, '工作');
  const { call } = await mcpFixture(t, f);
  assert.equal((await call('browser_list_tabs')).error, false); // auto-binds when only one is online
  const b = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-personal`, { origin });
  const receivedB = mockBrowser(b, '个人');
  await call('browser_list_tabs');
  assert.equal(receivedA.length, 2);
  assert.equal(receivedB.length, 0);
  const closed = once(a.socket, 'close'); a.socket.close(); await closed;
  for (let i = 0; i < 30 && (await f.health()).browserCount !== 1; i++) await sleep(10);
  const failed = await call('browser_click', { tabId: 1, uid: 'opaque' });
  assert.equal(failed.error, true);
  assert.match(failed.text, /browser_not_connected/);
  assert.equal(receivedB.length, 0);
  const reconnected = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-work`, { origin });
  const resumed = mockBrowser(reconnected, '工作');
  assert.equal((await call('browser_list_tabs')).error, false);
  assert.equal(resumed.length, 1);
  assert.equal(receivedB.length, 0);
});

test('parallel multi-step batches stay in their requested Chrome profiles', async (t) => {
  const f = await setup(t);
  const a = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-work`, { origin });
  const b = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-personal`, { origin });
  const receivedA = mockBrowser(a, '工作');
  const receivedB = mockBrowser(b, '个人');
  const { call } = await mcpFixture(t, f);
  const steps = [{ action: 'fill', uid: 'known', text: 'example' }, { action: 'click', uid: 'known-button' }];
  const results = await Promise.all([
    call('browser_batch', { tabId: 1, steps, browserId: 'profile-work' }),
    call('browser_batch', { tabId: 1, steps, browserId: 'profile-personal' }),
  ]);
  assert.ok(results.every((r) => !r.error));
  assert.deepEqual(receivedA.map((m) => m.action), ['fill', 'click']);
  assert.deepEqual(receivedB.map((m) => m.action), ['fill', 'click']);
});

test('changing the session default cannot split an already-running implicit batch across profiles', async (t) => {
  const f = await setup(t);
  const a = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-work`, { origin });
  const b = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-personal`, { origin });
  const receivedB = mockBrowser(b, '个人');
  const receivedA = [];
  a.socket.send(JSON.stringify({ type:'register', version:VERSION, capabilities:['atomic_batch', 'background_links'] }));
  let releaseFirst;
  const first = new Promise((resolve) => {
    a.socket.on('message', async (raw) => {
      const m = JSON.parse(raw);
      if (m.type !== 'command') return;
      const data = await runBatch(m.params, async (action) => {
        receivedA.push(action);
        if (action === 'fill') await new Promise((release) => {releaseFirst=release;resolve();});
        return {done:true};
      });
      a.socket.send(JSON.stringify({type:'result',id:m.id,ok:true,data}));
    });
  });
  const { call } = await mcpFixture(t, f);
  await call('browser_select_browser', { browserId: 'profile-work' });
  const batch = call('browser_batch', { tabId: 1, steps: [
    { action: 'fill', uid: 'known', text: 'example' }, { action: 'click', uid: 'known-button' },
  ] });
  await first;
  await call('browser_select_browser', { browserId: 'profile-personal' });
  releaseFirst();
  assert.equal((await batch).error, false);
  assert.deepEqual(receivedA, ['fill', 'click']);
  assert.equal(receivedB.length, 0);
  const next = JSON.parse((await call('browser_list_tabs')).text);
  assert.equal(next.browserId, 'profile-personal');
});

test('version diagnostics identify stale MCP clients and reject unsupported browser features before dispatch', async (t) => {
  const f = await setup(t);
  const extension = await f.connect(`ws://127.0.0.1:${f.port}/extension?browserId=profile-work`, { origin });
  const received = mockBrowser(extension, '工作');
  await f.connect(`ws://127.0.0.1:${f.port}/agent?token=${f.token}&name=old-client`);
  const { call } = await mcpFixture(t, f);
  const status = JSON.parse((await call('browser_bridge_status')).text);
  assert.equal(status.bridgeVersion, VERSION);
  assert.equal(status.clients.find((c) => c.name === 'old-client').needsReconnect, true);
  assert.equal(status.clients.find((c) => c.clientVersion === VERSION).needsReconnect, false);
  const unsupported = await call('browser_open_window', { url: 'https://test.invalid/diagnostic' });
  assert.equal(unsupported.error, true);
  assert.match(unsupported.text, /browser_upgrade_required/);
  const shot = await call('browser_screenshot', { tabId: 1 });
  assert.equal(shot.error, true);
  assert.match(shot.text, /screenshot_no_switch/);
  const filtered = await call('browser_snapshot', { tabId: 1, match: 'Save' });
  assert.equal(filtered.error, true);
  assert.match(filtered.text, /browser_upgrade_required:.*snapshot_match/);
  for (const [name, args] of [
    ['browser_click', { tabId: 1, uid: 'known', motion: 'smooth' }],
    ['browser_batch', { tabId: 1, steps: [{ action: 'click', uid: 'known', motion: 'smooth' }] }],
  ]) {
    const smooth = await call(name, args);
    assert.equal(smooth.error, true);
    assert.match(smooth.text, /browser_upgrade_required:.*smooth_pointer/);
  }
  assert.equal(received.length, 0);
  const unauthorized = await fetch(`http://127.0.0.1:${f.port}/v1/status`);
  assert.equal(unauthorized.status, 401);
});

test('open/attach plus snapshot returns usable references in one MCP call without duplicating tabs after read failure',async(t)=>{
  const f=await setup(t);const ext=await f.connect(`ws://127.0.0.1:${f.port}/extension`,{origin});
  ext.socket.send(JSON.stringify({ type: 'register', version: VERSION, capabilities: ['background_links'] }));
  const actions=[];let failRead=false;
  ext.socket.on('message',(raw)=>{
    const m=JSON.parse(raw);if(m.type!=='command')return;actions.push(m.action);
    const fail=(failRead&&m.action==='snapshot')||m.action==='click';
    ext.socket.send(JSON.stringify({type:'result',id:m.id,ok:!fail,...(fail?{error:m.action==='click'?'元素 old 已失效':'read failed'}:{data:m.action==='snapshot'?{text:'[uid-ready] button Save',elements:1}:{tabId:42}})}));
  });
  const {call,client}=await mcpFixture(t,f);
  const first=JSON.parse((await call('browser_open_tab',{url:'https://test.invalid',snapshot:true})).text);
  assert.equal(first.tabId,42);assert.match(first.snapshot.text,/uid-ready/);assert.deepEqual(actions,['open_tab','snapshot']);
  failRead=true;actions.length=0;
  const adopted=JSON.parse((await call('browser_attach_tab',{tabId:42,snapshot:true})).text);
  assert.equal(adopted.tabId,42);assert.equal(adopted.snapshotError.nextAction,'inspect_result');assert.deepEqual(actions,['attach_tab','snapshot']);
  const bad=await client.callTool({name:'browser_click',arguments:{tabId:42,uid:'old'}});
  assert.equal(Boolean(bad.isError),true);
  assert.equal(bad.structuredContent.error.code,'stale_reference');
  assert.equal(bad.structuredContent.error.nextAction,'snapshot');
});

test('malformed protocol frames and REST bodies cannot take down the shared bridge',async(t)=>{
  const f=await setup(t);const ext=await f.connect(`ws://127.0.0.1:${f.port}/extension`,{origin});
  const agent=await f.connect(`ws://127.0.0.1:${f.port}/agent?token=${f.token}&name=validation`);
  for(const {socket} of [ext,agent]){
    socket.send('null');socket.send('[]');socket.send('{bad');
    const pong=once(socket,'message');socket.send(JSON.stringify({type:'ping'}));assert.equal(JSON.parse((await pong)[0]).type,'pong');
  }
  const response=await fetch(`http://127.0.0.1:${f.port}/v1/session`,{method:'POST',headers:{authorization:'Bearer '+f.token,'content-type':'application/json'},body:'null'});
  assert.equal(response.status,400);assert.equal((await f.health()).ok,true);
});

test('invalid WebSocket wire frames close their own connection without crashing the shared daemon',async(t)=>{
  const f=await setup(t);
  for(const endpoint of [`/extension?browserId=wire-profile`,`/agent?token=${f.token}&name=wire-test`]){
    const {socket}=await f.connect(`ws://127.0.0.1:${f.port}${endpoint}`,endpoint.startsWith('/extension')?{origin}:undefined);
    socket.on('error',()=>{});const closed=once(socket,'close');
    socket._socket.write(Buffer.from([0x81,0x01,0x61])); // invalid, unmasked client frame
    await closed;assert.equal((await f.health()).ok,true);
  }
});
