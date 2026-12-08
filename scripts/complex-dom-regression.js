#!/usr/bin/env node
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const localChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const executablePath = process.env.CHROME_EXECUTABLE || (fs.existsSync(chromium.executablePath()) ? undefined : localChrome);
const browser = await chromium.launch({ headless: true, executablePath });
try {
  const page = await browser.newPage();
  await page.setContent(`
    <style>.contents { display:contents }.flat { height:0;overflow:visible }.conversion { cursor:pointer }</style>
    <div class="contents"><main class="contents"><button>Save campaign</button></main></div>
    <div class="flat"><button style="position:absolute;top:70px">Floating action</button></div>
    <a id="no-href">Request quote</a>
    <div class="conversion"><span>Conversion details</span></div>
    <section tabindex="0" aria-label="Conversions panel"><button>Nested action</button></section>
    <div style="height:0;overflow:hidden"><button>Clipped hidden action</button></div>
    <button id="scoped">Scoped action</button>
    <div id="shadow" class="contents"></div>
    <div hidden><button>Secret hidden action</button><input type="hidden" name="nonce" value="synthetic"></div>
  `);
  await page.evaluate(() => {
    window.chrome = { runtime: { onMessage: { addListener(fn) { window.handler = fn; } } } };
    window.call = (op, args = {}) => new Promise((resolve) => handler({ __atb: true, op, ...args }, {}, resolve));
    document.querySelector('#no-href').onclick = () => { window.anchorClicked = true; };
    document.querySelector('.conversion').addEventListener('click', () => { window.conversionClicked = true; });
    document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML = '<button>Shadow action</button>';
  });
  await page.addScriptTag({ path: fileURLToPath(new URL('../extension/content.js', import.meta.url)) });
  const snapshot = await page.evaluate(async () => (await call('snapshot')).data);
  for (const label of ['Save campaign', 'Floating action', 'Request quote', 'Conversion details', 'Nested action', 'Shadow action']) {
    assert.ok(snapshot.text.includes(label), `Missing visible control: ${label}`);
  }
  assert.doesNotMatch(snapshot.text, /Secret hidden action|Clipped hidden action/);
  assert.match(snapshot.text, /name=nonce/);
  const clicked = await page.evaluate(async (text) => {
    const matchUid = (label) => text.split('\n').find((line) => line.includes('[') && line.includes(label))?.match(/\[([^\]]+)\]/)[1];
    const a = await call('click', { uid: matchUid('Request quote') });
    const b = await call('click', { uid: matchUid('Conversion details') });
    return { a, b, anchor: window.anchorClicked, conversion: window.conversionClicked };
  }, snapshot.text);
  assert.equal(clicked.a.ok, true);
  assert.equal(clicked.b.ok, true);
  assert.equal(clicked.anchor, true);
  assert.equal(clicked.conversion, true);
  const scoped = await page.evaluate(async () => (await call('snapshot', { selector:'#scoped' })).data);
  assert.equal(scoped.elements, 1);
  assert.match(scoped.text, /button "Scoped action"/);
  console.log('PASS: display:contents, zero-box containers, custom clickable names, nested controls, open shadow roots and scoped roots');
  await page.setContent('<style>body {display:contents}</style><app-root style="display:contents"><button>Ads root action</button></app-root>');
  const ads = await page.evaluate(async () => (await call('snapshot')).data);
  assert.match(ads.text, /Ads root action/);
  assert.equal(ads.elements, 1);
  console.log('PASS: a display:contents application root no longer produces an empty snapshot');
} finally { await browser.close(); }
