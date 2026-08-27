#!/usr/bin/env node
// 接管已有标签页的冒烟测试:验证 attach_tab 全程不新建任何标签页
// 前提:bridge 在跑、扩展已加载、浏览器里已经开着 example.com 和 iana.org 两个"用户标签"
// 用法: node scripts/attach-smoke.js
import WebSocket from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.ATB_PORT || 8737);
const TOKEN = fs.readFileSync(path.join(os.homedir(), '.agent-tab-bridge', 'token'), 'utf8').trim();

function agent(name) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/agent?token=${TOKEN}&name=${encodeURIComponent(name)}`);
  let seq = 0;
  const pending = new Map();
  const ready = new Promise((res, rej) => {
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'registered') res(m);
      if (m.type === 'result') {
        const p = pending.get(m.id);
        if (p) { pending.delete(m.id); m.ok ? p.resolve(m.data) : p.reject(new Error(m.error)); }
      }
    });
    ws.on('error', rej);
  });
  const cmd = (action, params = {}) =>
    new Promise((resolve, reject) => {
      const id = 'q' + (++seq);
      pending.set(id, { resolve, reject });
      setTimeout(() => { if (pending.delete(id)) reject(new Error('timeout: ' + action)); }, 60000);
      ws.send(JSON.stringify({ type: 'command', id, action, params }));
    });
  return { ws, ready, cmd };
}

const ok = (l, x = '') => console.log(`✅ ${l}${x ? ' — ' + x : ''}`);
const bad = (l, e) => { console.error(`❌ ${l}: ${e.message || e}`); process.exitCode = 1; };

const a = agent('tester');
await a.ready;

const countAll = async () => (await a.cmd('list_all_tabs', { includeRestricted: true })).count;

try {
  // 可重复运行:同名会话会继承上一轮的归属,先全部放手
  const inherited = await a.cmd('list_tabs');
  for (const t of inherited.tabs) await a.cmd('detach_tab', { tabId: t.tabId });
  if (inherited.tabs.length) ok('清理上一轮遗留', `放手 ${inherited.tabs.length} 个标签`);

  const before = await countAll();
  ok('list_all_tabs', `浏览器里现有 ${before} 个标签`);

  const all = await a.cmd('list_all_tabs');
  const unowned = all.tabs.filter((t) => t.owner === null).length;
  if (unowned !== all.count) throw new Error('起点不干净:已有标签被别的会话占着');
  ok('起点', `${all.count} 个可控标签,全部无主`);

  // 1) 接管用户当前正在看的那一页
  const cur = await a.cmd('attach_tab', { current: true });
  ok('attach_tab current:true', `tab ${cur.tabId} "${cur.title}"`);
  const afterCur = await countAll();
  if (afterCur !== before) throw new Error(`接管竟然多开了页面:${before} → ${afterCur}`);
  ok('没有新开任何标签页', `${before} → ${afterCur}`);

  // 2) 接管后所有工具照常能用
  const snap = await a.cmd('snapshot', { tabId: cur.tabId });
  ok('接管后 snapshot 可用', `${snap.elements} 个交互元素`);
  const ev = await a.cmd('evaluate', { tabId: cur.tabId, fn: '() => location.href' });
  ok('接管后 evaluate 可用', JSON.stringify(ev.value));

  // 3) 按关键字接管另一个已有标签
  const second = await a.cmd('attach_tab', { match: 'example.com' });
  if (second.tabId === cur.tabId) throw new Error('match 命中了同一个标签,测试用例本身要换关键字');
  ok('attach_tab match:"example.com"', `tab ${second.tabId} "${second.title}"`);
  const after2 = await countAll();
  if (after2 !== before) throw new Error(`接管第二个时多开了页面:${before} → ${after2}`);
  ok('仍然没有新开标签页', `${before} → ${after2}`);

  // 4) 本会话视角
  const mine = await a.cmd('list_tabs');
  if (mine.tabs.length !== 2 || !mine.tabs.every((t) => t.adopted)) {
    throw new Error('list_tabs 没把两个标签标成 adopted:' + JSON.stringify(mine.tabs));
  }
  ok('list_tabs', `本会话 2 个标签,均标记 adopted`);

  // 5) 用户的标签不许被代关
  try {
    await a.cmd('close_tab', { tabId: cur.tabId });
    throw new Error('居然把用户的标签关掉了');
  } catch (e) {
    if (!/接管来的/.test(e.message)) throw e;
    ok('close_tab 拒绝关闭接管来的标签', e.message.slice(0, 46) + '…');
  }

  // 6) 单独放手
  await a.cmd('detach_tab', { tabId: second.tabId });
  const afterDetach = await a.cmd('list_all_tabs');
  const s2 = afterDetach.tabs.find((t) => t.tabId === second.tabId);
  if (!s2) throw new Error('detach 之后标签页没了(不该关掉)');
  if (s2.owner !== null) throw new Error('detach 之后归属没清空');
  ok('detach_tab', '页面还在,归属已还给用户');

  // 7) 会话结束:自己开的才关,接管的只还
  const own = await a.cmd('open_tab', { url: 'https://example.com/#agent-own' });
  ok('open_tab(自己开的)', `tab ${own.tabId}`);
  const end = await a.cmd('session_end', { closeTabs: true });
  ok('session_end', JSON.stringify(end));
  if (end.closedTabs !== 1 || end.releasedTabs !== 1) throw new Error('session_end 关/还的数量不对');
  const final = await countAll();
  if (final !== before) throw new Error(`收尾后标签数不对:${before} → ${final}(用户的页面被误关?)`);
  ok('收尾', `用户原有 ${before} 个标签一个没少,agent 自己开的已关掉`);
} catch (e) {
  bad('测试失败', e);
} finally {
  a.ws.close();
}
