import test from 'node:test';
import assert from 'node:assert/strict';
import { errorInfo } from '../mcp/errors.js';
test('errors provide a specific next action without authorizing write retries',()=>{
  const stale=errorInfo('元素 e123 已失效','browser_click');
  assert.equal(stale.code,'stale_reference');assert.equal(stale.nextAction,'snapshot');assert.equal(stale.retrySafe,false);
  const lost=errorInfo('扩展连接断开','browser_submit_form');
  assert.equal(lost.outcome,'unknown');assert.equal(lost.retrySafe,false);assert.equal(lost.nextAction,'inspect_result');
  assert.equal(errorInfo('bridge 连接断开','browser_snapshot').retrySafe,true);
  assert.equal(errorInfo('element_disabled','browser_evaluate').outcome,'unknown');
});

test('partial cleanup guides the caller to inspect the remaining tabs', () => {
  const error = errorInfo('cleanup_incomplete: partial', 'browser_session_end');
  assert.equal(error.nextAction, 'list_tabs');
  assert.equal(error.outcome, 'unknown');
  assert.equal(error.retrySafe, false);
});
