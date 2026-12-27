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
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { VERSION } from '../bridge/version.js';
import { extensionIdForPath } from '../bridge/extension-identity.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atb-benchmark-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let context, bridge, site, mcpClient;
try {
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const extensionPath = path.join(await fs.realpath(dir), 'extension');
  await fs.cp(path.join(root, 'extension'), extensionPath, { recursive: true });
  const bg = path.join(extensionPath, 'background.js');
  await fs.writeFile(
    bg,
    (await fs.readFile(bg, 'utf8')).replace(
      'ws://127.0.0.1:8737/extension',
      `ws://127.0.0.1:${port}/extension`,
    ),
  );
  bridge = spawn(process.execPath, [path.join(root, 'bridge/server.js')], {
    env: {
      ...process.env,
      ATB_PORT: String(port),
      ATB_STATE_DIR: path.join(dir, 'state'),
      ATB_EXTENSION_ID: extensionIdForPath(extensionPath),
    },
    stdio: 'ignore',
  });
  const health = async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  for (let i = 0; i < 100; i++) {
    try {
      await health();
      break;
    } catch {
      await sleep(30);
    }
  }
  context = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
    executablePath: process.env.CHROME_EXECUTABLE || chromium.executablePath(),
    headless: true,
    viewport: null,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      '--window-size=1000,1000',
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  assert.equal(new URL(worker.url()).host, extensionIdForPath(extensionPath));
  await context.newPage(); // Keep a foreground tab selected throughout the benchmark.
  for (let i = 0; i < 100 && !(await health()).extension; i++) await sleep(100);
  assert.equal((await health()).extension, true);
  assert.equal((await health()).extensionVersion, VERSION);
  console.log('PASS: real extension connects automatically without pairing or a key');

  const rows = Array.from({ length: 1000 }, (_, i) => `<tr><td>Item ${i}</td><td>Ready</td></tr>`).join('');
  const html = `<main><div id="form"><input aria-label="Query"><button onclick="document.querySelector('#result').textContent=document.querySelector('input').value">Apply</button><output id="result"></output></div><table>${rows}</table></main>`;
  site = http.createServer((req, res) => {
    if (req.url.startsWith('/delay')) return setTimeout(() => res.end('ready'), 200);
    res.setHeader('content-type', 'text/html;charset=utf-8');
    res.end(html);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const url = 'http://127.0.0.1:' + site.address().port;
  mcpClient = new Client({ name: 'local-benchmark', version: '1' });
  await mcpClient.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, 'mcp/index.js')],
      env: { ...process.env, ATB_PORT: String(port), ATB_STATE_DIR: path.join(dir, 'state') },
      stderr: 'pipe',
    }),
  );
  async function tool(name, args) {
    const r = await mcpClient.callTool({ name: 'browser_' + name, arguments: args });
    assert.ok(!r.isError, r.content[0].text);
    return r.content[0].text;
  }
  await worker.evaluate(() => {
    globalThis.activations = [];
    chrome.tabs.onActivated.addListener((a) => globalThis.activations.push(a.tabId));
  });
  const tabs = [];
  for (let i = 0; i < 4; i++) tabs.push(JSON.parse(await tool('open_tab', { url })).tabId);
  const tabId = tabs[0];
  async function measure(baseline, optimized, rounds) {
    await baseline();
    await optimized();
    const cases = [baseline, optimized];
    const samples = [[], []];
    for (let round = 0; round < rounds; round++) {
      for (const variant of round % 2 ? [1, 0] : [0, 1]) {
        const start = performance.now();
        await cases[variant]();
        samples[variant].push(performance.now() - start);
      }
    }
    return samples.map((times) => {
      times.sort((a, b) => a - b);
      return Number(times[Math.floor(times.length / 2)].toFixed(1));
    });
  }
  const chars = {};
  async function snapshot(local) {
    const s = await tool('snapshot', {
      tabId,
      maxChars: 200000,
      ...(local ? { selector: '#form', interactiveOnly: true } : {}),
    });
    assert.match(s, /Apply/);
    chars[local ? 'local' : 'full'] = s.length;
    return s;
  }
  const snapshots = await measure(
    () => snapshot(false),
    () => snapshot(true),
    21,
  );
  const snap = await snapshot(true);
  const input = snap.match(/\[([^\]]+)\] input\(text\)/)[1],
    button = snap.match(/\[([^\]]+)\] button "Apply"/)[1];
  let seq = 0;
  async function flow(batch) {
    const value = 'query-' + ++seq;
    const steps = [
      { action: 'fill', uid: input, text: value },
      { action: 'click', uid: button },
      { action: 'wait_for', text: value, selector: '#result' },
      { action: 'extract', selector: '#result' },
    ];
    let result;
    if (batch) {
      result = JSON.parse(await tool('batch', { tabId, steps })).result;
    } else {
      for (const { action, ...args } of steps) {
        result = JSON.parse(await tool(action, { tabId, ...args }));
      }
    }
    assert.equal(result.content, value);
  }
  const form = await measure(
    () => flow(false),
    () => flow(true),
    31,
  );
  const reads = tabs.map(tabId => ({ tabId, action: 'extract', selector: '#form' }));
  const readTabs = await measure(
    async () => {
      for (const { action, ...args } of reads) {
        const data = JSON.parse(await tool(action, args));
        assert.match(data.content, /Apply/);
      }
    },
    async () => {
      const data = JSON.parse(await tool('read_tabs', { reads }));
      assert.equal(data.succeeded, tabs.length);
      assert.deepEqual(data.results.map(result => result.tabId), tabs);
      for (const result of data.results) assert.match(result.content, /Apply/);
    },
    31,
  );
  async function read(id) {
    const r = JSON.parse(
      await tool('evaluate', {
        tabId: id,
        fn: "async () => (await fetch('/delay',{cache:'no-store'})).text()",
      }),
    );
    assert.equal(r.value, 'ready');
  }
  const read4 = await measure(
    async () => {
      for (const id of tabs) await read(id);
    },
    () => Promise.all(tabs.map(read)),
    5,
  );
  const activations = await worker.evaluate(() => globalThis.activations);
  console.log(
    JSON.stringify(
      {
        version: VERSION,
        rows: 1000,
        medianMs: {
          snapshot: { fullPage: snapshots[0], scopedForm: snapshots[1] },
          formFlow: { fourCalls: form[0], oneBatch: form[1] },
          fourTabExtracts: { fourCalls: readTabs[0], oneReadTabs: readTabs[1] },
          fourTabs: { serial: read4[0], concurrent: read4[1] },
        },
        snapshotChars: chars,
        tabActivations: activations.length,
      },
      null,
      2,
    ),
  );
  await tool('session_end', {});
} finally {
  await mcpClient?.close();
  await context?.close();
  if (site) await new Promise((resolve) => site.close(resolve));
  if (bridge?.exitCode === null) {
    const exited = once(bridge, 'exit');
    bridge.kill();
    await exited;
  }
  await fs.rm(dir, { recursive: true, force: true });
}
