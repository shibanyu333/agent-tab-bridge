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
  await page.setContent(`<button disabled>Disabled save</button><fieldset disabled><button>Disabled by fieldset</button></fieldset>
    <input aria-label="Read only" readonly value="original"><input aria-label="Password" type="password" value="synthetic-password">
    <input type="hidden" name="nonce" value="synthetic-secret"><input aria-label="Normal" value="original">
    <input aria-label="Radio" type="radio" name="r" checked>
    <select aria-label="Choices" multiple><option selected value="a">Alpha</option><option value="b">Beta</option></select>
    <button id="covered">Covered action</button><div style="position:fixed;inset:0;background:white;z-index:5" id="overlay">Overlay</div>`);
  await page.evaluate(() => {
    window.chrome = { runtime: { onMessage: { addListener(fn) { window.handler = fn; } } } };
    window.call = (op, args = {}) => new Promise((resolve) => handler({ __atb: true, op, ...args }, {}, resolve));
  });
  await page.addScriptTag({ path: fileURLToPath(new URL('../extension/content.js', import.meta.url)) });
  const results = await page.evaluate(async () => {
    const snap = (await call('snapshot')).data;
    const uid = (name) => snap.text.split('\n').find((line) => line.includes('[') && line.includes('"' + name + '"')).match(/\[([^\]]+)\]/)[1];
    const disabled = await call('click', { uid: uid('Disabled save') });
    const fieldset = await call('click', { uid: uid('Disabled by fieldset') });
    const readonly = await call('fill', { uid: uid('Read only'), text: 'should-not-change' });
    const covered = await call('click', { uid: uid('Covered action') });
    document.getElementById('overlay').remove();
    const password = await call('fill', { uid: uid('Password'), text: 'replacement-password' });
    const radio = await call('fill', { uid: uid('Radio'), text: 'false' });
    const multi = await call('select', { uid: uid('Choices'), values: ['missing'] });
    const selected = [...document.querySelector('select').selectedOptions].map((o) => o.value);
    const normal = document.querySelector('[aria-label="Normal"]');
    const form = await call('fill_form', { fields: [{ uid:uid('Normal'), value:'should-not-change' }, { uid:'expired-reference', value:'x' }] });
    return { snap, disabled, fieldset, readonly, covered, password, radio, multi, selected, form,
      readonlyValue:document.querySelector('[readonly]').value, normalValue:normal.value };
  });
  const checks = [
    ['disabled controls report failure', () => { assert.equal(results.disabled.ok,false);assert.equal(results.fieldset.ok,false); }],
    ['readonly fill does not modify the DOM', () => { assert.equal(results.readonly.ok,false);assert.equal(results.readonlyValue,'original'); }],
    ['covered controls are not clicked behind an overlay', () => assert.equal(results.covered.ok,false)],
    ['password and hidden values are absent from observations', () => {
      assert.doesNotMatch(results.snap.text,/synthetic-password|synthetic-secret/);
      assert.doesNotMatch(JSON.stringify(results.password),/replacement-password/);
    }],
    ['radio uncheck reports that the requested state cannot be applied', () => assert.equal(results.radio.ok,false)],
    ['invalid multi-select preserves the prior selection', () => { assert.equal(results.multi.ok,false);assert.deepEqual(results.selected,['a']); }],
    ['fill_form validates stale fields before modifying another field', () => assert.equal(results.normalValue,'original')],
  ];
  const failures=[];
  for (const [name,check] of checks) { try {check();console.log('PASS: '+name);} catch(error){failures.push(error);console.error('FAIL: '+name);} }
  await page.setContent('<nav>'+Array.from({length:100},(_,i)=>`<a href="#${i}">Navigation ${i}</a>`).join('')+'</nav><div role="dialog" aria-label="Settings"><button>Confirm dialog</button></div>');
  const modal = await page.evaluate(async () => (await call('snapshot',{maxChars:1500})).data);
  try {assert.match(modal.text,/Confirm dialog/);console.log('PASS: visible dialogs are read before lengthy page navigation');} catch(error){failures.push(error);console.error('FAIL: visible dialogs are read before lengthy page navigation');}
  await page.setContent('<button id="double">Double action</button><input id="number" type="number" value="7"><form><button disabled>Disabled submit</button></form><button id="later" hidden>Later action</button>');
  const extra=await page.evaluate(async()=>{
    let clicks=0;let detail=0;let submitted=false;
    document.getElementById('double').onclick=()=>clicks++;
    document.getElementById('double').ondblclick=(event)=>{detail=event.detail;};
    document.querySelector('form').onsubmit=(event)=>{event.preventDefault();submitted=true;};
    const snap=(await call('snapshot')).data;
    const uid=(label)=>snap.text.split('\n').find((line)=>line.includes('[')&&line.includes('"'+label+'"')).match(/\[([^\]]+)\]/)[1];
    await call('click',{uid:uid('Double action'),dblClick:true});
    const submit=await call('submit',{uid:uid('Disabled submit')});
    const numberUid=(await call('snapshot',{selector:'#number'})).data.text.match(/\[([^\]]+)\]/)[1];
    const number=await call('fill',{uid:numberUid,text:'invalid-number'});
    const later=document.getElementById('later');
    const attached=await call('wait_for',{selector:'#later',timeoutMs:1000});
    setTimeout(()=>{later.hidden=false;},30);
    const visible=await call('wait_for',{selector:'#later',visible:true,timeoutMs:1000});
    const wasVisible=!later.hidden;
    setTimeout(()=>{later.hidden=true;},30);
    const hidden=await call('wait_for',{selector:'#later',visible:true,gone:true,timeoutMs:1000});
    return {clicks,detail,submit,submitted,number,numberValue:document.getElementById('number').value,attached,visible,wasVisible,hidden,wasHidden:later.hidden};
  });
  assert.equal(extra.clicks,2);assert.equal(extra.detail,2);
  assert.equal(extra.submit.ok,false);assert.equal(extra.submitted,false);
  assert.equal(extra.number.ok,false);assert.equal(extra.numberValue,'7');
  assert.equal(extra.attached.ok,true);assert.equal(extra.visible.ok,true);assert.equal(extra.wasVisible,true);
  assert.equal(extra.hidden.ok,true);assert.equal(extra.wasHidden,true);
  console.log('PASS: double-click count, disabled submit, invalid input rollback and visibility-aware waiting');
  await page.setContent('<button id="verbose"></button>');
  const bounded=await page.evaluate(async()=>{
    const button=document.getElementById('verbose');
    button.setAttribute('aria-label','A very long label\n'.repeat(10000));
    button.setAttribute('role','button '+ 'x'.repeat(10000));
    return (await call('snapshot',{maxChars:1000})).data;
  });
  assert.ok(bounded.text.length<2000);assert.equal(bounded.elements,1);
  console.log('PASS: long multiline attributes cannot flood the observation budget');
  if(failures.length)throw new AggregateError(failures,'Agent flow regressions failed');
} finally {await browser.close();}
