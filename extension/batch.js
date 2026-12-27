// Shared by the MCP client, local bridge and extension. No browser/Node globals.
const ACTIONS = new Set(['fill', 'fill_form', 'click', 'hover', 'select', 'press_key', 'submit', 'wait_for', 'snapshot', 'extract', 'scroll']);
const needsUid = new Set(['fill', 'click', 'hover', 'select', 'submit']);
const text = (value) => typeof value === 'string' && value.length > 0;
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
export const BATCH_BUDGET_MS = 120000;

export function usesSmoothPointer(action, params) {
  if (action === 'click' || action === 'hover') return params.motion === 'smooth';
  return action === 'batch' && params.steps.some((step) => step.motion === 'smooth');
}

export function usesSnapshotMatch(action, params) {
  if (action === 'snapshot') return params.match !== undefined;
  return action === 'batch' && params.steps.some(step => step.action === 'snapshot' && step.match !== undefined);
}

export function validateBatch({ tabId, steps } = {}) {
  if (!integer(tabId, 1, Number.MAX_SAFE_INTEGER)) throw new Error('invalid_params: batch 需要有效 tabId');
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 20) throw new Error('invalid_params: batch 需要 1–20 步');
  let snapshotSeen = false;
  for (const [index, step] of steps.entries()) {
    const invalid = () => { throw new Error(`invalid_params: batch 第 ${index + 1} 步参数无效，尚未执行`); };
    if (!object(step) || !ACTIONS.has(step.action) || 'tabId' in step || 'browserId' in step) invalid();
    if (needsUid.has(step.action) && !text(step.uid)) invalid();
    if (step.uid !== undefined && !text(step.uid)) invalid();
    if (snapshotSeen && (step.uid || step.action === 'fill_form')) throw new Error('stale_reference: batch 中 snapshot 后不能继续使用原 UID；请先读取新快照再操作，尚未执行');
    if (step.action === 'snapshot') snapshotSeen = true;
    if (step.action === 'fill' && typeof step.text !== 'string') invalid();
    if (step.action === 'click' && step.dblClick !== undefined && typeof step.dblClick !== 'boolean') invalid();
    if (step.motion !== undefined && (!['click', 'hover'].includes(step.action) || step.motion !== 'smooth')) invalid();
    if (step.action === 'fill_form' && (!Array.isArray(step.fields) || !step.fields.length || step.fields.some((f) => !object(f) || !text(f.uid) || typeof f.value !== 'string'))) invalid();
    if (step.action === 'select' && (!Array.isArray(step.values) || step.values.some((v) => typeof v !== 'string'))) invalid();
    if (step.action === 'press_key' && !text(step.key)) invalid();
    if (step.action === 'wait_for' && !text(step.text) && !text(step.selector)) invalid();
    if (step.timeoutMs !== undefined && !integer(step.timeoutMs, 0, BATCH_BUDGET_MS)) invalid();
    if (step.maxChars !== undefined && !integer(step.maxChars, 1, 200000)) invalid();
    if (step.selector !== undefined && !text(step.selector)) invalid();
    if (step.match !== undefined && (step.action !== 'snapshot' || !text(step.match) || !step.match.trim() || step.match.length > 200)) invalid();
    if (step.interactiveOnly !== undefined && typeof step.interactiveOnly !== 'boolean') invalid();
    if (step.gone !== undefined && typeof step.gone !== 'boolean') invalid();
    if (step.visible !== undefined && typeof step.visible !== 'boolean') invalid();
    if (step.format !== undefined && !['text', 'html'].includes(step.format)) invalid();
    if (step.to !== undefined && !['top', 'bottom'].includes(step.to) && !Number.isFinite(step.to)) invalid();
    if (step.by !== undefined && !Number.isFinite(step.by)) invalid();
  }
}

export async function runBatch(params, runStep, now = Date.now) {
  validateBatch(params);
  const { tabId, steps, returnAll = false } = params;
  const deadline = Math.min(now() + BATCH_BUDGET_MS, params.deadline ?? Infinity);
  const completed = [];
  let result;
  for (const [index, step] of steps.entries()) {
    const { action, ...args } = step;
    try {
      const remaining = deadline - now();
      if (remaining <= 0) throw new Error('batch_timeout: 批量操作时间预算已用完，后续步骤未执行');
      if (action === 'wait_for') args.timeoutMs = Math.min(args.timeoutMs ?? 15000, remaining);
      if (action === 'submit') args.waitMs = Math.min(20000, remaining);
      result = await runStep(action, { ...args, tabId });
      if (action === 'click' && result?.status === 'first_click_only') {
        throw new Error('first_click_only: ' + result.note);
      }
      const errors = action === 'fill_form' && Array.isArray(result) ? result.filter((field) => field.error) : [];
      if (errors.length) throw new Error('部分字段填写失败: ' + errors.map((field) => `${field.uid}: ${field.error}`).join('; '));
      completed.push({ step: index + 1, action, ok: true, ...(returnAll ? { data: result } : {}) });
      if (action === 'click' && result?.status === 'opened_in_background' && index + 1 < steps.length) {
        return { ok: false, completed: completed.length, steps: completed, result,
          error: 'batch_new_tab: 已在后台打开链接，剩余步骤已暂停，请读取新标签并使用新 UID',
          nextAction: 'snapshot', nextTabId: result.tabId };
      }
    } catch (error) {
      return { ok: false, completed: completed.length, steps: completed, failedStep: index + 1, action,
        error: String(error?.message || error), nextAction: 'inspect_before_retry',
        note: '已完成步骤不会回滚；失败步骤可能已有部分效果，不要直接重放整批。' };
    }
  }
  return { ok: true, completed: completed.length, steps: completed, ...(returnAll ? {} : { result }) };
}
