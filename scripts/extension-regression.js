#!/usr/bin/env node
// Runs a real unpacked extension in an isolated Chrome for Testing profile.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { VERSION } from '../bridge/version.js';
import { extensionIdForPath } from '../bridge/extension-identity.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const executablePath = process.env.CHROME_EXECUTABLE || chromium.executablePath();
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atb-extension-test-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let context, context2, bridge, socket, site, mcpClient;
try {
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const extensionPath = path.join(await fs.realpath(dir), 'extension');
  await fs.cp(path.join(root, 'extension'), extensionPath, { recursive: true });
  const bg = path.join(extensionPath, 'background.js');
  await fs.writeFile(bg, (await fs.readFile(bg, 'utf8')).replace('ws://127.0.0.1:8737/extension', `ws://127.0.0.1:${port}/extension`));
  bridge = spawn(process.execPath, [path.join(root, 'bridge/server.js')], {
    env: { ...process.env, ATB_PORT: String(port), ATB_STATE_DIR: path.join(dir, 'state'), ATB_EXTENSION_ID: extensionIdForPath(extensionPath) }, stdio: 'ignore',
  });
  const health = async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  for (let i = 0; i < 100; i++) { try { await health(); break; } catch { await sleep(30); } }
  context = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
    executablePath,
    headless: true, viewport: null,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--window-size=1000,1000', `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  assert.equal(new URL(worker.url()).host, extensionIdForPath(extensionPath));
  const verificationPage = await context.newPage();
  for (let i = 0; i < 100 && !(await health()).extension; i++) await sleep(100);
  assert.equal((await health()).extension, true);
  assert.equal((await health()).extensionVersion, VERSION);
  console.log('PASS: real extension connects automatically without pairing or a key');

  site = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/complex') return res.end(`<style>.contents{display:contents}.conversion{cursor:pointer}</style><app-root class="contents"><main class="contents"><button>Save campaign</button><a href="/tall" target="_blank">View report</a><a onclick="this.textContent='Quote opened'">Request quote</a><div class="conversion" onclick="this.textContent='Conversion opened'"><span>Conversion details</span></div><section tabindex="0"><button>Nested action</button></section></main></app-root>`);
    if (req.url.startsWith('/submitted')) return res.end('<h1>Submitted</h1>');
    if (req.url === '/background') return res.end(`
      <base target="_blank">
      <a href="/tall"><span tabindex="0">Report</span></a>
      <a href="/tall" target="custom">Named link</a>
      <button id="popup">Popup</button>
      <button id="dynamic">Dynamic link</button>
      <button id="verify">Verify</button>
      <form target="_self"><input aria-label="Example"><button formtarget="_blank">New window</button></form>
      <script>
        window.originalOpen = window.open;
        document.querySelector('#popup').addEventListener('click', () => window.open('/tall'));
        document.querySelector('#dynamic').onclick = () => document.querySelector('a').click();
        document.querySelector('#verify').onclick = () => document.body.innerHTML = '<h1>请完成真人验证</h1>';
      </script>`);
    if (req.url === '/tall') return res.end('<style>html,body{margin:0;padding:0}header{height:1000px;background:red}footer{height:500px;background:lime}</style><header>Top</header><footer>Bottom</footer>');
    if (req.url === '/pointer') return res.end(`
      <button id="target" style="width:160px;height:48px">Pointer target</button>
      <div id="cover" hidden style="position:fixed;inset:0;z-index:1"></div>
      <script>
        window.pointerEvents = [];
        const target = document.getElementById('target');
        for (const type of ['pointerover','pointermove','mousemove','mouseenter','mousedown','click']) {
          target.addEventListener(type, (event) => {
            if (window.pointerEvents.length < 40) {
              window.pointerEvents.push({ type, x: event.clientX, y: event.clientY, trusted: event.isTrusted });
            }
            if (type === 'pointermove' && window.coverOnMove) document.getElementById('cover').hidden = false;
          });
        }
      </script>`);
    res.end('<form action="/submitted"><input name="title" required aria-label="Title"><input name="upload" type="file"><input type="hidden" name="_wpnonce" value="synthetic"><button>Submit</button></form>');
  });
  site.listen(0, '127.0.0.1'); await once(site, 'listening');
  const base = `http://127.0.0.1:${site.address().port}`;
  const token = (await fs.readFile(path.join(dir, 'state/token'), 'utf8')).trim();
  socket = new WebSocket(`ws://127.0.0.1:${port}/agent?token=${token}&name=extension-regression`);
  const registered = once(socket, 'message');
  await once(socket, 'open'); await registered;
  let seq = 0;
  const pending = new Map();
  socket.on('message', (raw) => {
    const message = JSON.parse(raw);
    const handler = pending.get(message.id);
    if (handler) { pending.delete(message.id); handler(message); }
  });
  const cmd = (action, params = {}) => new Promise((resolve, reject) => {
    const requestId = 't' + (++seq);
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('Command timeout: ' + action)); }, 30000);
    pending.set(requestId, (response) => { clearTimeout(timer); response.ok ? resolve(response.data) : reject(new Error(response.error)); });
    socket.send(JSON.stringify({ type: 'command', id: requestId, action, params }));
  });
  const tab = await cmd('open_tab', { url: base });
  const snap = await cmd('snapshot', { tabId: tab.tabId });
  const input = snap.text.match(/\[([^\]]+)\] input\(text\)/)[1];
  const submit = snap.text.match(/\[([^\]]+)\] button "Submit"/)[1];
  const fileInput = snap.text.match(/\[([^\]]+)\] input\(file\)/)[1];
  await cmd('upload', { tabId: tab.tabId, uid: fileInput, files: [{ name: 'test.txt', type: 'text/plain', b64: Buffer.from('synthetic-file').toString('base64') }] });
  const uploaded = await cmd('evaluate', { tabId: tab.tabId, fn: '() => { const f = document.querySelector("input[type=file]").files[0]; return {name:f.name,size:f.size}; }' });
  assert.deepEqual(uploaded.value, { name: 'test.txt', size: 14 });
  await assert.rejects(cmd('submit', { tabId: tab.tabId, uid: submit }), /校验失败/);
  await cmd('fill', { tabId: tab.tabId, uid: input, text: 'real extension test' });
  const submitted = await cmd('submit', { tabId: tab.tabId, uid: submit });
  await cmd('wait_for', { tabId: tab.tabId, text: 'Submitted' });
  const finalUrl = await cmd('evaluate', { tabId: tab.tabId, fn: '() => location.href' });
  assert.match(finalUrl.value, /_wpnonce=synthetic/);
  assert.equal(submitted.submissionRequested, true);
  console.log('PASS: real extension uploads bytes, rejects invalid form and submits valid fields with nonce');

  mcpClient = new Client({ name: 'batch-extension-test', version: '1.0.0' });
  await mcpClient.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'mcp/index.js')],
    env: { ...process.env, ATB_PORT: String(port), ATB_STATE_DIR: path.join(dir, 'state') }, stderr: 'pipe' }));
  const mcpCall = async (name, args) => {
    const response = await mcpClient.callTool({ name, arguments: args });
    assert.equal(Boolean(response.isError), false, response.content[0].text);
    return response.content[0].text;
  };
  await worker.evaluate(() => {
    globalThis.activated = [];
    chrome.tabs.onActivated.addListener(({ tabId }) => globalThis.activated.push(tabId));
  });
  const batchTab = JSON.parse(await mcpCall('browser_open_tab', { url: base, snapshot: true }));
  const lookup = JSON.parse(await mcpCall('browser_open_tab', {
    url: base + '/complex', snapshot: { selector: 'main', match: 'CAMPAIGN' },
  }));
  assert.equal(lookup.snapshot.elements, 1);
  assert.match(lookup.snapshot.text, /Save campaign/);
  assert.doesNotMatch(lookup.snapshot.text, /Conversion details/);
  const stale = lookup.snapshot.text.match(/\[([^\]]+)\] button "Save campaign"/)[1];
  const mixed = JSON.parse(await mcpCall('browser_read_tabs', { reads: [
    { action: 'snapshot', tabId: lookup.tabId, match: 'Conversion', waitFor: { selector: '.conversion', visible: true } },
    { action: 'extract', tabId: batchTab.tabId, selector: '#missing' },
    { action: 'extract', tabId: tab.tabId },
  ] }));
  assert.equal(mixed.succeeded, 1);
  assert.equal(mixed.failed, 2);
  assert.deepEqual(mixed.results.map(r => r.tabId), [lookup.tabId, batchTab.tabId, tab.tabId]);
  assert.equal(mixed.results[0].elements, 1);
  assert.equal(mixed.results[1].error.retrySafe, true);
  assert.equal(mixed.results[2].error.code, 'tab_not_owned');
  const expiredClick = await mcpClient.callTool({ name: 'browser_click', arguments: { tabId: lookup.tabId, uid: stale } });
  assert.equal(expiredClick.structuredContent.error.code, 'stale_reference');
  const fresh = mixed.results[0].text.match(/\[([^\]]+)\] div "Conversion details"/)[1];
  const updated = JSON.parse(await mcpCall('browser_click', {
    tabId: lookup.tabId, uid: fresh, snapshot: { selector: '.conversion', match: 'opened' },
  }));
  assert.equal(updated.snapshot.elements, 1);
  assert.match(updated.snapshot.text, /Conversion opened/);
  const navigated = JSON.parse(await mcpCall('browser_navigate', {
    tabId: lookup.tabId, url: base + '/pointer', snapshot: { selector: '#target', interactiveOnly: true },
  }));
  assert.match(navigated.snapshot?.text ?? '', /Pointer target/, JSON.stringify(navigated.snapshotError));
  const together = JSON.parse(await mcpCall('browser_read_tabs', { reads: [
    { action: 'extract', tabId: lookup.tabId, selector: 'button', maxChars: 4 },
    { action: 'extract', tabId: batchTab.tabId, selector: 'form' },
  ] }));
  assert.equal(together.succeeded, 2);
  assert.equal(together.results[0].content, 'Poin');
  assert.equal(together.results[0].truncated, true);
  assert.match(together.results[1].content, /Submit/);
  assert.deepEqual(await worker.evaluate(() => globalThis.activated), []);
  console.log('PASS: scoped post-action snapshots, parallel reads, tab ownership and partial failures');
  assert.match(await mcpCall('browser_extract', { tabId: lookup.tabId }), /Pointer target/);
  await mcpCall('browser_close_tab', { tabId: lookup.tabId });
  const remaining = JSON.parse(await mcpCall('browser_list_tabs', {})).tabs;
  assert.deepEqual(remaining.map((tab) => tab.tabId), [batchTab.tabId]);
  const stillOpen = await worker.evaluate(async (id) => (await chrome.tabs.query({})).some((tab) => tab.id === id), lookup.tabId);
  assert.equal(stillOpen, false);
  console.log('PASS: completed lookup closed while the session continues on its original form');

  const pointerTabs = await Promise.all([0, 1].map(async () => {
    const opened = JSON.parse(await mcpCall('browser_open_tab', { url: base + '/pointer', snapshot: true }));
    const uid = opened.snapshot.text.split('\n').find((line) => line.includes('button "Pointer target"')).split(']')[0].split('[')[1];
    return { tabId: opened.tabId, uid };
  }));
  const [clickTarget, hoverTarget] = pointerTabs;
  const selectedTab = () => worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);
  const foreground = await selectedTab();
  assert.ok(pointerTabs.every(({ tabId }) => tabId !== foreground));
  const pointerEvents = async ({ tabId }) => JSON.parse(await mcpCall('browser_evaluate', {
    tabId, fn: '() => window.pointerEvents.splice(0)',
  })).value;

  await mcpCall('browser_click', clickTarget);
  assert.deepEqual((await pointerEvents(clickTarget)).map(({ type }) => type), ['pointerover', 'mousedown', 'click']);
  await Promise.all([
    mcpCall('browser_click', { ...clickTarget, motion: 'smooth' }),
    mcpCall('browser_hover', { ...hoverTarget, motion: 'smooth' }),
  ]);
  const [clickEvents, hoverEvents] = await Promise.all(pointerTabs.map(pointerEvents));
  for (const events of [clickEvents, hoverEvents]) {
    assert.equal(events[0].type, 'pointerover');
    const moves = events.filter(({ type }) => type === 'pointermove');
    assert.ok(moves.length >= 3 && moves.length <= 10);
    assert.ok(new Set(moves.map(({ x, y }) => x + ',' + y)).size >= 3);
    assert.equal(moves.every(({ trusted }) => !trusted), true);
    assert.equal(events.filter(({ type }) => type === 'mousemove').length, moves.length);
  }
  assert.deepEqual(clickEvents.slice(-2).map(({ type }) => type), ['mousedown', 'click']);
  assert.equal(clickEvents.at(-3).type, 'mousemove');
  assert.deepEqual([clickEvents.at(-3).x, clickEvents.at(-3).y], [clickEvents.at(-2).x, clickEvents.at(-2).y]);
  assert.deepEqual([clickEvents.at(-1).x, clickEvents.at(-1).y], [clickEvents.at(-2).x, clickEvents.at(-2).y]);
  assert.equal(hoverEvents[1].type, 'mouseenter');
  assert.equal(hoverEvents.some(({ type }) => type === 'click'), false);

  await mcpCall('browser_batch', { tabId: clickTarget.tabId, steps: [{ action: 'click', uid: clickTarget.uid, motion: 'smooth' }] });
  assert.ok((await pointerEvents(clickTarget)).some(({ type }) => type === 'pointermove'));
  const elapsed = { direct: [], smooth: [] };
  for (let round = 0; round < 15; round++) {
    for (const mode of round % 2 ? ['smooth', 'direct'] : ['direct', 'smooth']) {
      const started = performance.now();
      await mcpCall('browser_click', mode === 'smooth' ? { ...clickTarget, motion: 'smooth' } : clickTarget);
      elapsed[mode].push(performance.now() - started);
    }
  }
  const median = (times) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(2);
  console.log('PASS: real Chrome background click and hover in parallel, smooth batch click, median MCP click over 15 pairs (ms): direct %s, smooth %s',
    median(elapsed.direct), median(elapsed.smooth));

  await pointerEvents(clickTarget);
  await mcpCall('browser_evaluate', { tabId: clickTarget.tabId, fn: '() => { window.coverOnMove = true; }' });
  const covered = await mcpClient.callTool({ name: 'browser_click', arguments: { ...clickTarget, motion: 'smooth' } });
  assert.equal(covered.isError, true);
  assert.equal(covered.structuredContent.error.outcome, 'unknown');
  assert.match(covered.content[0].text, /pointer_motion_interrupted: element_obscured/);
  const coveredEvents = await pointerEvents(clickTarget);
  assert.ok(coveredEvents.some(({ type }) => type === 'pointermove'));
  assert.equal(coveredEvents.some(({ type }) => type === 'click' || type === 'mousedown'), false);
  const evaluateTab = async (tabId, fn) => JSON.parse(await mcpCall('browser_evaluate', { tabId, fn })).value;
  await evaluateTab(hoverTarget.tabId, `() => {
    const target = document.querySelector('#target');
    target.onclick = () => { document.querySelector('#cover').hidden = false; };
  }`);
  const double = await mcpClient.callTool({ name: 'browser_click', arguments: { ...hoverTarget, motion: 'smooth', dblClick: true } });
  assert.equal(double.isError, true);
  assert.match(double.content[0].text, /first_click_only/);
  assert.equal((await pointerEvents(hoverTarget)).filter(({ type }) => type === 'click').length, 1);
  await evaluateTab(hoverTarget.tabId, `() => {
    document.querySelector('#cover').hidden = true;
    const target = document.querySelector('#target');
    target.onpointermove = () => { target.disabled = true; };
  }`);
  const disabled = await mcpClient.callTool({ name: 'browser_click', arguments: { ...hoverTarget, motion: 'smooth' } });
  assert.equal(disabled.structuredContent.error.outcome, 'unknown');
  assert.equal((await pointerEvents(hoverTarget)).some(({ type }) => type === 'click'), false);
  console.log('PASS: double-click stops at an overlay and motion interruption reports an uncertain outcome');
  assert.equal(await selectedTab(), foreground);
  assert.deepEqual(await worker.evaluate(() => globalThis.activated), []);
  await Promise.all(pointerTabs.map(({ tabId }) => mcpCall('browser_close_tab', { tabId })));
  console.log('PASS: a control covered during movement receives no click, and the foreground tab was never switched');

  const background = JSON.parse(await mcpCall('browser_open_tab', { url: base + '/background', snapshot: true }));
  const backgroundId = background.tabId;
  const control = (label) => {
    const line = background.snapshot.text.split('\n').find((row) => row.includes('[') && row.includes('"' + label + '"'));
    assert.ok(line, label);
    return { tabId: backgroundId, uid: line.match(/\[([^\]]+)\]/)[1] };
  };
  const pagesBefore = context.pages().length;
  const report = JSON.parse(await mcpCall('browser_click', { ...control('Report'), motion: 'smooth', snapshot: true }));
  assert.equal(report.status, 'opened_in_background');
  assert.equal(report.sourceTabId, backgroundId);
  assert.match(report.snapshot.text, /Bottom/);
  assert.match(await mcpCall('browser_extract', { tabId: report.tabId }), /Bottom/);
  await mcpCall('browser_close_tab', { tabId: report.tabId });
  const batchError = async (steps) => {
    const response = await mcpClient.callTool({ name: 'browser_batch', arguments: { tabId: backgroundId, steps } });
    assert.equal(response.isError, true);
    return JSON.parse(response.content[0].text);
  };
  const paused = await batchError([
    { action: 'hover', uid: control('Report').uid, motion: 'smooth' },
    { action: 'click', uid: control('Report').uid },
    { action: 'fill', uid: control('Example').uid, text: 'unexpected' },
  ]);
  assert.equal(paused.completed, 2);
  assert.equal(paused.errorInfo.outcome, 'partial');
  assert.equal(await evaluateTab(backgroundId, '() => document.querySelector("input").value'), '');
  await mcpCall('browser_close_tab', { tabId: paused.nextTabId });
  const partial = await batchError([
    { action: 'fill', uid: control('Example').uid, text: 'already written' },
    { action: 'submit', uid: control('New window').uid },
  ]);
  assert.equal(partial.completed, 1);
  assert.equal(partial.errorInfo.outcome, 'partial');
  assert.equal(partial.failedStepOutcome, 'not_started');
  assert.equal(partial.nextAction, 'handoff');
  assert.equal(await evaluateTab(backgroundId, '() => document.querySelector("input").value'), 'already written');
  for (const label of ['Named link', 'New window', 'Popup', 'Dynamic link', 'Verify']) {
    const response = await mcpClient.callTool({ name: 'browser_click', arguments: control(label) });
    assert.equal(response.isError, true, label);
    assert.equal(response.structuredContent.error.nextAction, 'handoff', label);
    assert.equal(await evaluateTab(backgroundId, '() => window.open === window.originalOpen'), true);
  }
  assert.match(await mcpCall('browser_extract', { tabId: backgroundId }), /请完成真人验证/);
  assert.equal(context.pages().length, pagesBefore);
  assert.equal(await selectedTab(), foreground);
  assert.deepEqual(await worker.evaluate(() => globalThis.activated), []);
  await mcpCall('browser_close_tab', { tabId: backgroundId });
  console.log('PASS: background links, popup and verification handoff, partial batches, zero tab activations');

  const batchSnap = batchTab.snapshot.text;
  const batchInput = batchSnap.match(/\[([^\]]+)\] input\(text\)/)[1];
  const batchSubmit = batchSnap.match(/\[([^\]]+)\] button "Submit"/)[1];
  const batchResult = JSON.parse(await mcpCall('browser_batch', { tabId: batchTab.tabId, steps: [
    { action: 'fill_form', fields: [{ uid: batchInput, value: 'batch integration test' }] },
    { action: 'submit', uid: batchSubmit },
    { action: 'wait_for', text: 'Submitted' },
    { action: 'extract' },
  ] }));
  assert.equal(batchResult.completed, 4);
  assert.match(batchResult.result.content, /Submitted/);
  for (const fullPage of [false, true]) {
    const result = await mcpClient.callTool({ name: 'browser_screenshot', arguments: { tabId: batchTab.tabId, fullPage } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /tab_inactive/);
  }
  await mcpCall('browser_snapshot', { tabId: batchTab.tabId });
  assert.deepEqual(await worker.evaluate(() => globalThis.activated), []);
  const kept = JSON.parse(await mcpCall('browser_session_end', { closeTabs: false }));
  assert.equal(kept.closedTabs, 0);
  assert.equal(kept.releasedTabs, 1);
  assert.deepEqual(JSON.parse(await mcpCall('browser_list_tabs', {})).tabs, []);
  const handoff = await cmd('attach_tab', { tabId: batchTab.tabId });
  assert.equal(handoff.adopted, true);
  assert.match((await cmd('extract', { tabId: batchTab.tabId })).content, /Submitted/);
  await cmd('detach_tab', { tabId: batchTab.tabId });
  assert.deepEqual(await worker.evaluate(() => globalThis.activated), []);
  console.log('PASS: a second session can adopt the kept page and read its submitted state without switching tabs');
  await mcpClient.close(); mcpClient = null;
  console.log('PASS: one real MCP batch fills, submits, waits and reads the result in 4 ordered steps');

  const tall = await cmd('open_tab', { url: base + '/tall' });
  await cmd('evaluate', { tabId: tall.tabId, fn: '() => { document.documentElement.style.setProperty("scroll-behavior","smooth","important"); window.scrollTo({top:100,behavior:"instant"}); return window.scrollY; }' });
  const before = (await cmd('list_all_tabs', { includeRestricted: true })).tabs.find((t) => t.current).tabId;
  assert.notEqual(before, tall.tabId);
  const shot = await cmd('screenshot', { tabId: tall.tabId, fullPage: true, allowTabSwitch: true });
  assert.equal((await cmd('list_all_tabs', { includeRestricted: true })).tabs.find((t) => t.current).tabId, before);
  const restored = await cmd('evaluate', { tabId: tall.tabId, fn: '() => ({y:window.scrollY,value:document.documentElement.style.getPropertyValue("scroll-behavior"),priority:document.documentElement.style.getPropertyPriority("scroll-behavior")})' });
  assert.deepEqual(restored.value, { y: 100, value: 'smooth', priority: 'important' });
  const decoded = await verificationPage.evaluate(async (data) => {
    const image = new Image(); image.src = 'data:image/png;base64,' + data;
    await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0);
    return { height: image.naturalHeight, bottom: [...ctx.getImageData(50, image.naturalHeight - 1, 1, 1).data] };
  }, shot.base64);
  assert.equal(decoded.height, 1500);
  assert.deepEqual(decoded.bottom, [0, 255, 0, 255]);
  assert.equal(Boolean(shot.truncated), false);
  console.log('PASS: real full-page screenshot includes all 1500px and green footer pixels');

  const complex = await cmd('open_tab', { url: base + '/complex' });
  const complexSnap = await cmd('snapshot', { tabId: complex.tabId });
  for (const label of ['Save campaign', 'Request quote', 'Conversion details', 'Nested action']) assert.ok(complexSnap.text.includes(label), label);
  assert.match(complexSnap.text, /View report.*target=_blank/);
  const conversionUid = complexSnap.text.split('\n').find((line) => line.includes('[') && line.includes('Conversion details')).match(/\[([^\]]+)\]/)[1];
  await cmd('click', { tabId: complex.tabId, uid: conversionUid });
  assert.match((await cmd('extract', { tabId: complex.tabId })).content, /Conversion opened/);
  const popup = await cmd('open_window', { url: base + '/complex', type: 'popup' });
  assert.equal(popup.openedBy, 'extension');
  assert.equal(popup.focused, false);
  assert.match((await cmd('snapshot', { tabId: popup.tabId })).text, /Save campaign/);
  const backgroundShot = await cmd('screenshot', { tabId: popup.tabId });
  assert.ok(backgroundShot.base64.length > 100);
  assert.equal((await cmd('list_all_tabs', { includeRestricted: true })).tabs.find((t) => t.current).tabId, before);
  await worker.evaluate((id) => chrome.windows.update(id, { state: 'minimized' }), popup.windowId);
  const minimized = await worker.evaluate((id) => chrome.windows.get(id), popup.windowId);
  assert.equal(minimized.state, 'minimized');
  await assert.rejects(cmd('screenshot', { tabId: popup.tabId }), /window_minimized/);
  const popupShot = await cmd('screenshot', { tabId: popup.tabId, restoreWindow: true });
  assert.ok(popupShot.base64.length > 100);
  assert.equal(popupShot.restoredWindow, true);
  assert.equal((await worker.evaluate((id) => chrome.windows.get(id), popup.windowId)).state, 'minimized');
  await cmd('close_tab', { tabId: popup.tabId });
  console.log('PASS: real extension handles display:contents/custom controls, opens a native window and restores minimized screenshots');

  const profileOptions = {
    executablePath,
    headless: true, viewport: null,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  };
  const identityA = await worker.evaluate(async () => (await chrome.storage.local.get('atbBrowserIdentity')).atbBrowserIdentity);
  context2 = await chromium.launchPersistentContext(path.join(dir, 'profile-2'), profileOptions);
  const worker2 = context2.serviceWorkers()[0] || await context2.waitForEvent('serviceworker');
  for (let i = 0; i < 100 && (await health()).browserCount !== 2; i++) await sleep(100);
  assert.equal((await health()).browserCount, 2);
  const identityB = await worker2.evaluate(async () => (await chrome.storage.local.get('atbBrowserIdentity')).atbBrowserIdentity);
  assert.notEqual(identityA.id, identityB.id);
  const popupA = await context.newPage();
  const popupB = await context2.newPage();
  for (const [popup, label] of [[popupA, '工作'], [popupB, '个人']]) {
    await popup.goto(`chrome-extension://${extensionIdForPath(extensionPath)}/popup/popup.html`);
    await popup.locator('#browserName').fill(label);
    await popup.getByRole('button', { name: '保存名称' }).click();
    await popup.getByRole('status').filter({ hasText: '名称已保存' }).waitFor();
  }
  const profileTabs = await Promise.all([
    cmd('open_tab', { url: base + '/#profile-a', browserId: identityA.id }),
    cmd('open_tab', { url: base + '/#profile-b', browserId: identityB.id }),
  ]);
  const urls = await Promise.all(profileTabs.map((tab, i) => cmd('evaluate', {
    tabId: tab.tabId, browserId: i ? identityB.id : identityA.id, fn: '() => location.href',
  })));
  assert.match(urls[0].value, /#profile-a$/);
  assert.match(urls[1].value, /#profile-b$/);
  assert.equal(urls[0].browserName, '工作');
  assert.equal(urls[1].browserName, '个人');
  const listA = await cmd('list_all_tabs', { browserId: identityA.id });
  const listB = await cmd('list_all_tabs', { browserId: identityB.id });
  assert.equal(listA.tabs.some((tab) => tab.url?.endsWith('#profile-b')), false);
  assert.equal(listB.tabs.some((tab) => tab.url?.endsWith('#profile-a')), false);
  await popupA.close();
  await context2.close(); context2 = null;
  for (let i = 0; i < 100 && (await health()).browserCount !== 1; i++) await sleep(50);
  await assert.rejects(cmd('list_tabs', { browserId: identityB.id }), /browser_not_connected/);
  assert.equal((await cmd('list_tabs')).browserId, identityA.id);
  context2 = await chromium.launchPersistentContext(path.join(dir, 'profile-2'), profileOptions);
  const restoredWorker = context2.serviceWorkers()[0] || await context2.waitForEvent('serviceworker');
  for (let i = 0; i < 100 && (await health()).browserCount !== 2; i++) await sleep(100);
  const restoredIdentity = await restoredWorker.evaluate(async () => (await chrome.storage.local.get('atbBrowserIdentity')).atbBrowserIdentity);
  assert.deepEqual(restoredIdentity, { id: identityB.id, name: '个人' });
  assert.equal((await cmd('list_tabs', { browserId: identityB.id })).browserName, '个人');
  await context2.close(); context2 = null;
  console.log('PASS: two real Chrome profiles connect together, save separate names, isolate tabs, and preserve identity on restart');

  const userPage = await context.newPage(); await userPage.goto(base + '/#user-page');
  const adopted = await cmd('attach_tab', { match: base + '/#user-page' });
  assert.equal(adopted.adopted, true);
  const userSnap = await cmd('snapshot', { tabId: adopted.tabId });
  const fieldUid = userSnap.text.match(/\[([^\]]+)\] input\(text\)/)[1];
  await userPage.locator('input[name=title]').fill('User draft');
  assert.equal(await selectedTab(), adopted.tabId);
  await assert.rejects(cmd('fill', { tabId: adopted.tabId, uid: fieldUid, text: 'agent write' }), /tab_in_use/);
  assert.equal(await userPage.locator('input[name=title]').inputValue(), 'User draft');
  console.log('PASS: foreground user input is preserved and reads stay available');
  const detached = once(socket, 'close'); socket.close(); await detached;
  for (let i = 0; i < 50; i++) {
    const sessions = await worker.evaluate(async () => (await chrome.storage.session.get('atbState')).atbState);
    if (sessions.every((s) => !s.active && !s.adopted.length)) break;
    await sleep(50);
  }
  assert.equal(userPage.isClosed(), false);
  const state = await worker.evaluate(async () => (await chrome.storage.session.get('atbState')).atbState);
  assert.equal(state.some((s) => s.adopted.length > 0), false);
  console.log('PASS: disconnect returns adopted user page without closing it');
} finally {
  await mcpClient?.close();
  socket?.terminate();
  await context2?.close();
  await context?.close();
  if (site) await new Promise((resolve) => site.close(resolve));
  if (bridge?.exitCode === null) { const exited = once(bridge, 'exit'); bridge.kill(); await exited; }
  await fs.rm(dir, { recursive: true, force: true });
}
