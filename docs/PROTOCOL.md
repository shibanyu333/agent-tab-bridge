# Agent Tab Bridge — 协议(给非 MCP 工具对接)

bridge 默认监听 `127.0.0.1:8737`。鉴权 token 在 `~/.agent-tab-bridge/token`(0600)。

两种接入方式,命令集完全一致。

## 方式 A:WebSocket(推荐,支持长连接会话)

连接 `ws://127.0.0.1:8737/agent?token=<TOKEN>&name=<AGENT_NAME>`

- 连上后收到 `{ "type":"registered", "sessionId", "name", "color" }`。
- 发命令:`{ "type":"command", "id":"<任意>", "action":"open_tab", "params":{...} }`
- 收结果:`{ "type":"result", "id":"<对应>", "ok":true, "data":{...} }`(失败 `ok:false, error`)
- 断开连接 = 会话结束(标签默认保留,除非先调 `session_end`)。
- 心跳:发 `{"type":"ping"}` 收 `{"type":"pong"}`。

## 方式 B:REST(一次性/无状态脚本)

所有请求带 `Authorization: Bearer <TOKEN>`。

| 方法 | 路径 | body | 说明 |
|---|---|---|---|
| GET  | `/healthz` | — | 无需鉴权;返回扩展是否在线、会话数 |
| POST | `/v1/session` | `{name}` | 建会话,返回 `{sessionId,name,color}` |
| GET  | `/v1/sessions` | — | 列出所有会话 |
| POST | `/v1/session/:sid/command` | `{action,params}` | 执行命令,返回 `{ok,data}` |
| DELETE | `/v1/session/:sid` | — | 结束会话 |

```bash
TOKEN=$(cat ~/.agent-tab-bridge/token)
SID=$(curl -s -X POST localhost:8737/v1/session -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"name":"my-bot"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["sessionId"])')
curl -s -X POST localhost:8737/v1/session/$SID/command -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"action":"open_tab","params":{"url":"https://example.com"}}'
```

## action 一览

| action | params | 返回 |
|---|---|---|
| `open_tab` | `{url, waitMs?}` | `{tabId,url,title,status}` |
| `list_tabs` | — | `{session,color,tabs:[{tabId,url,title,status,adopted}]}` |
| `list_all_tabs` | `{match?, windowId?, includeRestricted?}` | `{count,tabs:[{tabId,url,title,owner,mine,current,...}]}` — 浏览器里所有标签 |
| `attach_tab` | `{tabId?｜current?｜match?, group?, force?, waitMs?}` | `{tabId,url,title,adopted:true}` — 接管已有标签,不新建页面 |
| `detach_tab` | `{tabId, ungroup?}` | `{detached,wasAdopted}` — 还给用户,页面不关 |
| `close_tab` | `{tabId, force?}` | `{closed}` — 接管来的标签需 `force:true` |
| `navigate` | `{tabId, url}`(url=网址\|back\|forward\|reload) | `{tabId,url,title,status}` |
| `snapshot` | `{tabId, maxChars?}` | `{text,elements,truncated}` — text 里每个可交互元素带 `[e<N>]` uid |
| `screenshot` | `{tabId, fullPage?, format?, quality?}` | `{base64, mimeType}` |
| `click` | `{tabId, uid, dblClick?, realEvents?}` | `{clicked}` |
| `fill` | `{tabId, uid, text, realEvents?}` | `{filled,value}` |
| `fill_form` | `{tabId, fields:[{uid,value}]}` | 每字段结果数组 |
| `select` | `{tabId, uid, values:[...]}` | `{selected}` |
| `hover` | `{tabId, uid}` | `{hovered}` |
| `press_key` | `{tabId, key, uid?, realEvents?}` | `{pressed}` |
| `scroll` | `{tabId, uid?|to?|by?}` | `{scrollY,maxY}` |
| `evaluate` | `{tabId, fn}`(fn 为函数声明字符串) | `{value}` |
| `wait_for` | `{tabId, text?|selector?, gone?, timeoutMs?}` | `{found,elapsedMs}` |
| `console` | `{tabId, limit?}` | `{messages:[{level,text}]}` |
| `extract` | `{tabId, selector?, format?, maxChars?}` | `{content,truncated,totalChars}` |
| `activate_tab` | `{tabId}` | `{activated}` — 唯一会抢焦点的命令 |
| `session_end` | `{closeTabs?}` | `{closedTabs,releasedTabs}` — 只关自己开的,接管来的归还 |
| `reload_extension` | — | `{reloading:true}` — 改完扩展代码让它自己重载(归属记录会清空) |

## 标签归属

命令只能作用于本会话**自己 `open_tab` 打开**或**明确 `attach_tab` 接管**的标签,其余一律报错。

- `attach_tab` 是接管已有页面的唯一入口:不新建标签、不导航、默认 `group:false` 不把标签挪进彩色分组(免得打乱用户的标签栏顺序)。
- 定位方式三选一:`tabId`(精确)、`current:true`(用户当前正看的那一页)、`match`(标题/网址关键字,命中多个会报错并列出候选)。
- 接管来的标签会记为 `adopted`,`session_end` 只归还不关闭,`close_tab` 需要 `force:true`。
- 一个标签同时只属于一个会话;抢别的**活跃**会话手里的标签要 `force:true`,已结束会话的直接接管。
- `console` 钩子本该在 `document_start` 注入,接管是半路进场,所以只能拿到接管之后的日志。

## uid 机制

`snapshot` 每次重新编号页面上的可交互元素为 `e1 e2 …`,后续 `click/fill/...` 用这些 uid 定位。**页面变化后 uid 失效**,需重新 `snapshot`(操作失效元素会返回"元素已失效"错误)。

## 并发语义

- 同一标签的命令在扩展侧**串行**排队;不同标签 / 不同会话**并行**。
- 全程不挂 `chrome.debugger`,所以没有"正在调试此浏览器"横条,代价是拿不到 `isTrusted:true` 的原生输入事件。
- 合成 `press_key` 的 Enter 不触发浏览器默认提交,要提交表单用 `submit`(原生 `requestSubmit`,自动带 nonce)。
- `screenshot` 需要瞬时激活目标标签(`captureVisibleTab` 只能截当前激活标签),全局串行执行;`snapshot`/`click`/`fill` 零打扰。

## 安全

- bridge 只绑 `127.0.0.1`。
- `/agent` 与 REST 用 token 鉴权;`/extension`(给扩展)拒绝任何 http/https Origin(挡网页 JS 越权连接)。
