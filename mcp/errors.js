const READ_ONLY = new Set(['browser_list_browsers', 'browser_bridge_status', 'browser_list_tabs', 'browser_snapshot', 'browser_extract', 'browser_console', 'browser_wait_for']);
const rules = [
  [/cleanup_incomplete/, 'cleanup_incomplete', 'list_tabs', '用 browser_list_tabs 核对剩余标签，再重试清理。'],
  [/command_expired/, 'command_expired', 'snapshot', '排队命令未执行；先读取当前页面再安排下一步。'],
  [/^tab_in_use:/, 'tab_in_use', 'wait', '用户正在使用该页面，等待页面回到后台，保留当前焦点。'],
  [/^handoff_required:/, 'handoff_required', 'handoff', '保留页面并告知用户需要人工处理。'],
  [/^(popup|verification)_interrupted:/, 'handoff_required', 'handoff', '页面已响应操作，请保留页面并交给用户检查。'],
  [/^batch_new_tab:/, 'batch_new_tab', 'snapshot', '已打开新页面，请读取 nextTabId 的快照。'],
  [/^first_click_only:/, 'first_click_only', 'inspect_result', '首次点击已执行，请读取页面后再决定下一步。'],
  [/pointer_motion_interrupted/, 'operation_interrupted', 'inspect_result', '页面可能已响应移动事件，请先检查当前页面。'],
  [/^部分字段填写失败/, 'input_not_applied', 'inspect_result', '请检查已经填写的字段。'],
  [/stale_reference|元素.*已失效|stale.*uid/i, 'stale_reference', 'snapshot', '重新获取快照，并使用新快照中的 UID。'],
  [/element_disabled/, 'element_disabled', 'wait', '等待控件启用后再读取页面；不要重复点击。'],
  [/element_readonly|element_not_editable|element_not_select/, 'invalid_target', 'snapshot', '读取页面，改用可填写或类型正确的控件。'],
  [/element_hidden|element_obscured/, 'element_unavailable', 'snapshot', '先处理弹窗或遮挡，再重新获取快照。'],
  [/invalid_params|invalid_option|validation_failed|需要.*参数|需要.*之一/, 'invalid_params', 'fix_arguments', '修正参数或目标选项，再执行操作。'],
  [/browser_selection_required/, 'browser_selection_required', 'list_browsers', '先列出浏览器配置，明确选择 browserId。'],
  [/browser_not_connected|extension_not_connected/, 'browser_not_connected', 'list_browsers', '检查目标配置连接；不要自动切换其他账号。'],
  [/upgrade_required/, 'upgrade_required', 'check_versions', '运行版本诊断，更新对应服务、扩展或页面脚本；先保留未保存内容。'],
  [/tab_inactive/, 'tab_inactive', 'snapshot', '标签在后台，请用 browser_snapshot 或 browser_extract 继续。'],
  [/window_minimized/, 'window_minimized', 'snapshot', '窗口已最小化，请用 browser_snapshot 或 browser_extract 继续。'],
  [/不属于会话|正被会话/, 'tab_not_owned', 'attach_tab', '先核对目标并接管标签，不要随意强制抢占。'],
  [/填.*失败|fill_not_applied|表单校验失败/, 'input_not_applied', 'snapshot', '读取字段和校验信息，再决定下一步。'],
  [/断开|连接.*超时|命令超时|batch_timeout|channel.*closed|port.*closed|timeout/i, 'operation_interrupted', 'inspect_result', '操作结果可能未返回；先核实页面，不要重放提交或整批步骤。'],
];

export function errorInfo(error, toolName) {
  const message = String(error?.message || error);
  const rule = rules.find(([pattern]) => pattern.test(message));
  const [, code = 'operation_failed', nextAction = 'inspect_result', recovery = '检查当前页面与操作结果，再决定是否继续。'] = rule || [];
  const rejected = !!rule && !['operation_interrupted', 'input_not_applied', 'cleanup_incomplete', 'first_click_only', 'batch_new_tab'].includes(code)
    && !/^(popup|verification)_interrupted:/.test(message);
  return { code, message, nextAction, recovery,
    retrySafe: READ_ONLY.has(toolName), outcome: rejected && toolName !== 'browser_evaluate' ? 'not_started' : 'unknown' };
}
