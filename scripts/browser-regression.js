#!/usr/bin/env node
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const localChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const executablePath = process.env.CHROME_EXECUTABLE || (fs.existsSync(chromium.executablePath()) ? undefined : fs.existsSync(localChrome) ? localChrome : undefined);
const browser = await chromium.launch({ headless: true, executablePath });
try {
  const page = await browser.newPage();
  await page.setContent('<button id="save">Save</button><button id="delete">Delete</button><form><input name="required" required><button type="submit">Submit</button></form>');
  const install = async () => {
    await page.evaluate(() => {
      window.chrome = { runtime: { onMessage: { addListener(fn) { window.reviewHandler = fn; } } } };
      window.call = (op, args = {}) => new Promise((resolve) => window.reviewHandler({ __atb: true, op, ...args }, {}, resolve));
    });
    await page.addScriptTag({ path: fileURLToPath(new URL('../extension/content.js', import.meta.url)) });
  };
  await install();
  const results = await page.evaluate(async () => {
    const first = await call('snapshot');
    const oldUid = first.data.text.match(/\[([^\]]+)\] button "Save"/)[1];
    document.getElementById('save').remove();
    let clickedDelete = false;
    document.getElementById('delete').onclick = () => { clickedDelete = true; };
    const second = await call('snapshot');
    const stale = await call('click', { uid: oldUid });
    const currentUid = second.data.text.match(/\[([^\]]+)\] button "Delete"/)[1];
    const current = await call('click', { uid: currentUid });
    const formUid = second.data.text.match(/\[([^\]]+)\] button "Submit"/)[1];
    const invalid = await call('submit', { uid: formUid });
    const form = document.querySelector('form');
    let submitted = 0;
    form.addEventListener('submit', (event) => { event.preventDefault(); submitted++; });
    form.querySelector('input').value = 'valid';
    const ajax = await call('submit', { uid: formUid });
    form.querySelector('input').value = '';
    form.querySelector('button').formNoValidate = true;
    const noValidate = await call('submit', { uid: formUid });
    document.documentElement.style.setProperty('scroll-behavior', 'smooth', 'important');
    await call('pageMetrics');
    await call('restorePageMetrics');
    return { stale, current, clickedDelete, invalid, ajax, noValidate, submitted, oldUid,
      style: document.documentElement.style.getPropertyValue('scroll-behavior'),
      priority: document.documentElement.style.getPropertyPriority('scroll-behavior') };
  });
  assert.equal(results.stale.ok, false);
  assert.match(results.stale.error, /已失效/);
  assert.equal(results.current.ok, true);
  assert.equal(results.clickedDelete, true);
  assert.equal(results.invalid.ok, false);
  assert.match(results.invalid.error, /校验失败/);
  assert.equal(results.ajax.data.status, 'handled_by_page');
  assert.equal(results.ajax.data.submissionRequested, true);
  assert.equal('submitted' in results.ajax.data, false);
  assert.equal(results.noValidate.ok, true);
  assert.equal(results.submitted, 2);
  assert.equal(results.style, 'smooth');
  assert.equal(results.priority, 'important');
  console.log('PASS: stale UIDs, current UIDs, invalid forms, AJAX submits, formnovalidate, style restoration');
  await page.goto('about:blank');
  await page.setContent('<button>Save</button>');
  await install();
  const afterNavigation = await page.evaluate(async (oldUid) => {
    await call('snapshot'); return call('click', { uid: oldUid });
  }, results.oldUid);
  assert.equal(afterNavigation.ok, false);
  console.log('PASS: UIDs from an earlier document are rejected');

  await page.setContent('<div hidden><div><input type="file" name="nested-upload"><input type="hidden" name="nested-nonce" value="synthetic"><button>Hidden action</button></div></div><div aria-hidden="true"><input type="file" name="aria-upload"></div><input aria-label="Keyboard target"><input aria-label="Other target">');
  const fixes = await page.evaluate(async () => {
    const snapshot = await call('snapshot');
    const uid = snapshot.data.text.match(/\[([^\]]+)\] input\(text\) "Keyboard target"/)[1];
    const input = document.querySelector('input[aria-label="Keyboard target"]');
    const other = document.querySelector('input[aria-label="Other target"]');
    let focusedDuringKey = false;
    input.addEventListener('keydown', () => { focusedDuringKey = document.activeElement === input; });
    other.focus();
    await call('press_key', { uid, key: 'Escape' });

    const intervals = new Set();
    const observers = new Set();
    const originalSet = window.setInterval;
    const originalClear = window.clearInterval;
    const OriginalObserver = window.MutationObserver;
    window.setInterval = (...args) => { const id = originalSet(...args); intervals.add(id); return id; };
    window.clearInterval = (id) => { intervals.delete(id); originalClear(id); };
    window.MutationObserver = class extends OriginalObserver {
      constructor(fn) { super(fn); observers.add(this); }
      disconnect() { observers.delete(this); super.disconnect(); }
    };
    const invalid = await call('wait_for', { selector: '[', timeoutMs: 50 });
    const leakedIntervals = intervals.size;
    const leakedObservers = observers.size;
    for (const id of intervals) originalClear(id);
    for (const observer of observers) observer.disconnect();
    window.setInterval = originalSet;
    window.clearInterval = originalClear;
    window.MutationObserver = OriginalObserver;
    const found = await call('wait_for', { selector: 'input' });
    const gone = await call('wait_for', { selector: '.missing', gone: true });
    const timeout = await call('wait_for', { selector: '.missing', timeoutMs: 30 });
    const missing = await call('wait_for');
    return { snapshot, focusedDuringKey, invalid, leakedIntervals, leakedObservers, found, gone, timeout, missing };
  });
  const failures = [];
  const verify = (name, fn) => { try { fn(); console.log('PASS: ' + name); } catch (error) { failures.push(error); console.error('FAIL: ' + name + ': ' + error.message); } };
  verify('hidden containers retain upload/nonce fields without exposing hidden buttons', () => {
    assert.match(fixes.snapshot.data.text, /name=nested-upload/);
    assert.match(fixes.snapshot.data.text, /name=nested-nonce/);
    assert.match(fixes.snapshot.data.text, /name=aria-upload/);
    assert.doesNotMatch(fixes.snapshot.data.text, /Hidden action/);
  });
  verify('press_key focuses the requested element before dispatch', () => assert.equal(fixes.focusedDuringKey, true));
  verify('invalid wait selectors release timers and observers', () => {
    assert.equal(fixes.invalid.ok, false);
    assert.equal(fixes.leakedIntervals, 0);
    assert.equal(fixes.leakedObservers, 0);
    assert.equal(fixes.found.ok, true);
    assert.equal(fixes.gone.ok, true);
    assert.equal(fixes.timeout.ok, false);
    assert.match(fixes.timeout.error, /等待超时/);
    assert.equal(fixes.missing.ok, false);
  });
  if (failures.length) throw new AggregateError(failures, 'Content script regressions failed');

  await page.setContent(Array.from({ length: 100 }, (_, i) => `<section><h2>Product ${i}</h2><p>${'Product description and details. '.repeat(10)}</p><button>Buy ${i}</button></section>`).join(''));
  const compact = await page.evaluate(async () => {
    const full = (await call('snapshot', { maxChars: 100000 })).data;
    const controls = (await call('snapshot', { maxChars: 100000, interactiveOnly: true })).data;
    const uid = controls.text.match(/\[([^\]]+)\] button "Buy 0"/)[1];
    let clicked = false;
    document.querySelector('button').onclick = () => { clicked = true; };
    await call('click', { uid });
    const filtered = (await call('snapshot', { match: 'BuY 99', maxChars: 200 })).data;
    const last = filtered.text.match(/\[([^\]]+)\] button "Buy 99"/)[1];
    const missing = await call('snapshot', { selector: '#missing' });
    const stillValid = await call('click', { uid: last });
    const noHits = (await call('snapshot', { match: 'does not exist' })).data;
    const stale = await call('click', { uid: last });
    return { full, controls, clicked, filtered, missing, stillValid, noHits, stale };
  });
  assert.equal(compact.controls.elements, 100);
  assert.equal(compact.clicked, true);
  assert.equal(compact.filtered.elements, 1);
  assert.equal(compact.filtered.truncated, false);
  assert.equal(compact.missing.ok, false);
  assert.equal(compact.stillValid.ok, true);
  assert.equal(compact.noHits.elements, 0);
  assert.equal(compact.stale.ok, false);
  console.log('PASS: 100 controls → one named match, ' + compact.controls.text.length + ' → ' + compact.filtered.text.length + ' chars');
  assert.doesNotMatch(compact.controls.text, /description|h2 "/);
  assert.ok(compact.controls.text.length < compact.full.text.length * 0.5);
  console.log(`PASS: interactiveOnly preserves 100 usable controls; snapshot ${compact.full.text.length} → ${compact.controls.text.length} chars (${Math.round((1 - compact.controls.text.length / compact.full.text.length) * 100)}% smaller on fixture)`);
} finally { await browser.close(); }
