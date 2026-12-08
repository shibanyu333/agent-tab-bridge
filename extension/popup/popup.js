const GROUP_COLORS = {
  blue: '#1a73e8', green: '#188038', red: '#d93025', yellow: '#f9ab00',
  purple: '#9334e6', pink: '#e52592', cyan: '#12b5cb', orange: '#fa903e', grey: '#5f6368',
};

async function refresh() {
  const st = await chrome.runtime.sendMessage({ __atbPopup: true, op: 'status' }).catch(() => null);
  const dot = document.getElementById('connDot');
  const txt = document.getElementById('connText');
  const list = document.getElementById('list');
  if (!st) { txt.textContent = '后台未响应'; return; }
  const profileName = document.getElementById('browserName');
  if (document.activeElement !== profileName && profileName.dataset.dirty !== 'true') profileName.value = st.browserName || '';
  document.getElementById('browserId').textContent = st.browserId ? `浏览器标识：${st.browserId}` : '正在初始化浏览器标识';
  dot.className = 'dot ' + (st.connected ? 'ok' : 'bad');
  txt.textContent = st.connected ? '已连接本地桥' : '正在自动连接本地桥';
  if (!st.sessions.length) {
    list.innerHTML = '<div class="empty">没有活跃的 agent 会话</div>';
    return;
  }
  list.innerHTML = '';
  for (const s of st.sessions) {
    const row = document.createElement('div');
    row.className = 'sess';
    const dot = document.createElement('span');
    dot.className = 'cdot';
    dot.style.background = GROUP_COLORS[s.color] || '#888';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = s.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${s.tabs} 页${s.adopted ? ` · 接管 ${s.adopted}` : ''}${s.active ? '' : ' · 已结束'}`;
    const btn = document.createElement('button');
    btn.textContent = '清理';
    btn.title = '关闭该会话自己开的标签页(接管来的只归还,不关)';
    btn.onclick = async () => {
      btn.disabled = true;
      const status = document.getElementById('profileMessage');
      try {
        const result = await chrome.runtime.sendMessage({ __atbPopup: true, op: 'end_session', id: s.id });
        status.textContent = result?.ok ? '清理完成' : result?.error || '清理未完成';
      } catch (error) { status.textContent = error.message; }
      await refresh();
    };
    row.append(dot, name, meta, btn);
    list.append(row);
  }
}
document.getElementById('browserName').addEventListener('input', (e) => { e.target.dataset.dirty = 'true'; });
document.getElementById('profileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('browserName');
  const status = document.getElementById('profileMessage');
  try {
    const result = await chrome.runtime.sendMessage({ __atbPopup: true, op: 'rename_browser', name: input.value });
    if (!result?.ok) throw new Error(result?.error || '保存失败');
    input.dataset.dirty = 'false';
    input.value = result.browserName;
    status.textContent = '名称已保存';
    await refresh();
  } catch (error) { status.textContent = error.message; }
});
refresh();
setInterval(refresh, 1500);
