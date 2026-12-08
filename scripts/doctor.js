#!/usr/bin/env node
// Read-only diagnostics. Never print the local API token, page contents or URLs.
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from '../bridge/credentials.js';

const source = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const port = Number(process.env.ATB_PORT || 8737);
const base = `http://127.0.0.1:${port}`;
async function read(route, authenticated = false) {
  const headers = authenticated ? { authorization: 'Bearer ' + fs.readFileSync(path.join(stateDir, 'token'), 'utf8').trim() } : {};
  const response = await fetch(base + route, { headers, signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
try {
  const health = await read('/healthz');
  if (health.service !== 'agent-tab-bridge') throw new Error('端口上不是 Agent Tab Bridge');
  console.log(`本机代码：${source.version}；运行中的桥：${health.version}；在线配置：${health.browserCount ?? (health.extension ? 1 : 0)}`);
  if (health.version !== source.version) console.log('需要重启桥接服务：只改源码不会更新已经运行的进程。');
  const { browsers = [] } = await read('/v1/browsers', true);
  for (const b of browsers) {
    console.log(`Chrome「${b.name}」：${b.version || '未知版本'}；browserId=${b.browserId}`);
    if (b.version !== source.version) console.log('  需要重载这套配置的扩展；旧版已注入页面还需要刷新或重新打开。');
  }
  const { sessions = [] } = await read('/v1/sessions', true);
  for (const s of sessions.filter((s) => s.transport === 'ws')) {
    console.log(`MCP「${s.name}」：${s.clientVersion || '旧版或未报告版本'}`);
    if (s.clientVersion !== source.version) console.log('  需要先重新连接 MCP 加载新进程；当前聊天仍缓存旧定义时再新开聊天，扩展重载不能刷新旧工具。');
  }
} catch (error) {
  console.error('诊断未完成：' + (error.cause?.code || error.message));
  process.exitCode = 1;
}
