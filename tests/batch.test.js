import test from 'node:test';
import assert from 'node:assert/strict';
import { runBatch, validateBatch } from '../extension/batch.js';

test('batch validates every step and reference lifetime before any write', async () => {
  let writes = 0;
  for (const steps of [
    [{action:'fill',uid:'a',text:'x'},{action:'wait_for'}],
    [{action:'fill',uid:'a',text:'x'},{action:'click',uid:'b',tabId:2}],
    [{action:'fill',uid:'a',text:'x'},{action:'snapshot'},{action:'click',uid:'b'}],
    [{action:'close_tab'}],
  ]) {
    await assert.rejects(runBatch({tabId:1,steps}, async () => {writes++;}));
  }
  assert.equal(writes,0);
  assert.doesNotThrow(()=>validateBatch({tabId:1,steps:[{action:'select',uid:'a',values:[]}]}));
});

test('batch stops after a field failure and returns partial progress instead of replaying a submit', async () => {
  const actions=[];
  const result=await runBatch({tabId:1,steps:[{action:'fill',uid:'a',text:'x'},{action:'fill_form',fields:[{uid:'b',value:'x'}]},{action:'submit',uid:'c'}]},async(action)=>{
    actions.push(action);return action==='fill_form'?[{uid:'b',error:'readonly'}]:{filled:true};
  });
  assert.deepEqual(actions,['fill','fill_form']);
  assert.equal(result.ok,false);assert.equal(result.completed,1);assert.equal(result.failedStep,2);
  assert.equal(result.nextAction,'inspect_before_retry');
});

test('batch time budget prevents later writes after a slow step', async () => {
  let now=0;const actions=[];
  const result=await runBatch({tabId:1,steps:[{action:'wait_for',text:'ready'},{action:'click',uid:'b'}]},async(action)=>{
    actions.push(action);now=130000;return {found:true};
  },()=>now);
  assert.equal(result.ok,false);assert.deepEqual(actions,['wait_for']);assert.match(result.error,/batch_timeout/);
});
