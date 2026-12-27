# Agent Tab Bridge — 协议(给非 MCP 工具对接)

bridge 默认监听 `127.0.0.1:8737`。鉴权 token 在 `~/.agent-tab-bridge/token`(0600)。

两种接入方式,命令集完全一致。

## 方式 A:WebSocket(推荐,支持长连接会话)

连接 `ws://127.0.0.1:8737/agent?token=<TOKEN>&name=<AGENT_NAME>`

- 连上后收到 `{ "type":"registered", "sessionId", "name", "color" }`。
- 发命令:`{ "type":"command", "id":"<任意>", "action":"open_tab", "params":{...} }`
- 收结果:`{ "type":"result", "id":"<对应>", "ok":true, "data":{...} }`(失败 `ok:false, error`)
- 断开连接 = 会话结束；接管来的用户标签立即归还，自己开的标签默认保留，除非先调 `session_end` 清理。
- 心跳:发 `{"type":"ping"}` 收 `{"type":"pong"}`。

## 方式 B:REST(一次性/无状态脚本)

所有请求带 `Authorization: Bearer <TOKEN>`。

| 方法 | 路径 | body | 说明 |
|---|---|---|---|
| GET  | `/healthz` | — | 无需鉴权;返回扩展是否在线、会话数 |
| POST | `/v1/session` | `{name}` | 建会话,返回 `{sessionId,name,color}` |
| GET  | `/v1/status` | — | 桥版本、配置能力、MCP 版本与重连提示，需 Bearer 鉴权 |
| GET  | `/v1/browsers` | — | 列出在线 Chrome 配置，需 Bearer 鉴权 |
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
| `batch` | `{tabId,steps,returnAll?}` | `{ok,completed,steps,result?}`；失败还带 failedStep/action/error/nextAction，整批持有标签队列，须 atomic_batch 能力 |
| `bridge_status` | — | `{bridgeVersion,protocolVersion,browsers,clients,schemaRefresh}`，无需目标浏览器在线 |
| `open_window` | `{url,focused?,type?,waitMs?}` | 原生新窗口，默认 popup、不抢焦点；仅 http/https，不提供页面用户手势/opener 握手 |
| `list_browsers` | — | `{browsers:[{browserId,name,version,connected}],selectedBrowserId}` |
| `select_browser` | `{browserId}` | 当前会话默认浏览器信息 |
| `open_tab` | `{url, waitMs?}` | `{tabId,url,title,status}` |
| `list_tabs` | — | `{session,color,tabs:[{tabId,url,title,status,adopted}]}` |
| `list_all_tabs` | `{match?, windowId?, includeRestricted?}` | `{count,tabs:[{tabId,url,title,owner,mine,current,...}]}` — 浏览器里所有标签 |
| `attach_tab` | `{tabId?｜current?｜match?, group?, force?, waitMs?}` | `{tabId,url,title,adopted:true}` — 接管已有标签,不新建页面 |
| `detach_tab` | `{tabId, ungroup?}` | `{detached,wasAdopted}` — 还给用户,页面不关 |
| `close_tab` | `{tabId, force?}` | `{closed}` — 接管来的标签需 `force:true` |
| `navigate` | `{tabId, url}`(url=网址\|back\|forward\|reload) | `{tabId,url,title,status}` |
| `snapshot` | `{tabId, maxChars?, selector?, interactiveOnly?, match?}` | `{text,elements,truncated}`，每个控件带不透明 UID。`interactiveOnly:true` 省略正文，`match` 仅返回名称包含关键词的控件，忽略大小写 |
| `screenshot` | `{tabId, fullPage?, format?, quality?, allowTabSwitch?, restoreWindow?}` | `{base64, mimeType}` |
| `click` | `{tabId, uid, dblClick?, motion?}` | 通常返回 `{clicked,status}`，新标签链接返回 `{status:"opened_in_background",sourceTabId,tabId,url}` |
| `fill` | `{tabId, uid, text}` | `{filled,value}` |
| `fill_form` | `{tabId, fields:[{uid,value}]}` | 每字段结果数组 |
| `select` | `{tabId, uid, values:[...]}` | `{selected}` |
| `hover` | `{tabId, uid, motion?}` | `{hovered}` |
| `press_key` | `{tabId, key, uid?}` | `{pressed}` |
| `submit` | `{tabId, uid, waitMs?}` | `{submissionRequested:true,status,action,method,fields,url,title}`；校验失败报错，status 为 `requested` 或 `handled_by_page`，不确认服务端保存成功 |
| `upload` | `{tabId, uid?｜selector?, files:[{name,type,b64}]}` | `{uploaded,via}` |
| `scroll` | `{tabId, uid?|to?|by?}` | `{scrollY,maxY}` |
| `evaluate` | `{tabId, fn}`(fn 为函数声明字符串) | `{value}` |
| `wait_for` | `{tabId, text?|selector?, gone?, visible?, timeoutMs?}` | `{found,elapsedMs}` |
| `console` | `{tabId, limit?}` | `{messages:[{level,text}]}` |
| `extract` | `{tabId, selector?, format?, maxChars?}` | `{content,truncated,totalChars}` |
| `activate_tab` | `{tabId}` | `{activated}` — 唯一会抢焦点的命令 |
| `session_end` | `{closeTabs?}` | `{closedTabs,releasedTabs}` — 默认关闭自己创建的后台标签，归还接管页和当前前台页。closeTabs:false 归还全部页面。部分失败返回 cleanup_incomplete 和剩余编号 |
| `reload_extension` | — | `{reloading:true}` — 改完扩展代码让它自己重载(归属记录会清空) |

## 多浏览器路由

扩展连接 `/extension?browserId=<安装标识>`；标识为 `chrome.storage.local` 保存的 UUID，每套 Chrome 用户配置独立生成。注册消息可带 `name`、`version`、`capabilities`。0.5.1 扩展报告 snapshot_layout_containers、nested_controls、native_window、screenshot_restore；涉及新能力的命令不会派给不支持的旧扩展。相同 ID 重连只替换自己的旧连接，不会断开其他 ID；旧连接不能回答新连接的命令。旧扩展不带 ID 时分配临时 `legacy-...` 标识，更新扩展后获得持久标识。

所有 action 的 `params` 均可附加 `browserId`，只影响本次调用。`select_browser` 设置会话默认值；没有选择时，只有一套在线才自动绑定。默认浏览器离线时报 `browser_not_connected`，多套在线且未选择时报 `browser_selection_required`；不会默默更换目标。普通对象响应附带 `browserId` 和 `browserName`，标签编号只在所属配置内有意义。断开 agent 会话会通知所有在线扩展释放其接管标签。

MCP 提供 `browser_list_browsers` 和 `browser_select_browser`，所有工具增加可选 `browserId`；多步 batch 固定首次实际使用的浏览器，避免并发修改默认选择时中途跨配置。

## 标签归属

MCP 的 `browser_batch {tabId, steps, returnAll?}` 对应 WS/REST 的 `batch` action，在扩展内同一次标签排队中执行全部步骤。步骤的 `action` 支持 `fill`、`fill_form`、`click`、`hover`、`select`、`press_key`、`submit`、`wait_for`、`snapshot`、`extract`、`scroll`，参数直接放在同一个步骤对象内。最多 20 步，出错停止；默认只返回最后一步数据及各步状态，`returnAll:true` 保留全部数据。失败返回 `failedStep`（从 1 起）、`completed`、`action`、`error` 和已完成的 `steps`，MCP 的 `isError:true`。批量填表的单字段错误也会停止后续步骤。已执行的操作不会回滚，不自动重试；同一标签的其他调用不能插入批次；其他标签仍可并行。

命令只能作用于本会话**自己 `open_tab` 打开**或**明确 `attach_tab` 接管**的标签,其余一律报错。

- `attach_tab` 是接管已有页面的唯一入口:不新建标签、不导航、默认 `group:false` 不把标签挪进彩色分组(免得打乱用户的标签栏顺序)。
- 定位方式三选一:`tabId`(精确)、`current:true`(用户当前正看的那一页)、`match`(标题/网址关键字,命中多个会报错并列出候选)。
- 接管来的标签会记为 `adopted`,`session_end` 只归还不关闭,`close_tab` 需要 `force:true`。
- 一个标签同时只属于一个会话;抢别的**活跃**会话手里的标签要 `force:true`,已结束会话的直接接管。
- `console` 钩子本该在 `document_start` 注入,接管是半路进场,所以只能拿到接管之后的日志。

## uid 机制

`snapshot` 的 UID 包含随机文档标识、快照版本和元素编号，必须原样传给 `click/fill/...`，不要自己构造或按纯数字解析。新快照会替换上一版映射，导航后的文档有独立标识；旧 UID 和已经移除的元素会返回“元素已失效”，需要重新 `snapshot`。

## 并发语义

v0.6.3 的 `background_links` 能力适用于点击、悬停和表单提交。后台输入前检查 Chrome 窗口与标签状态，前台标签返回 `tab_in_use`。普通新标签链接以目标地址直接打开。命名窗口、需要 opener 的链接、新窗口表单和同步脚本弹窗会触发人工接管。MCP 对已执行过部分步骤的批次返回 `errorInfo.outcome="partial"`，失败步骤的结果另见 `failedStepOutcome`。批次遇到新标签且有剩余步骤时，返回 `nextTabId` 并暂停，使用新快照继续。

- 同一标签的命令在扩展侧**串行**排队;不同标签 / 不同会话**并行**。
- `motion:"smooth"` 需要扩展的 `smooth_pointer` 能力，支持点击、悬停和对应的批量步骤。扩展只向目标控件派发少量 `pointermove` 和 `mousemove`，整段在同一次页面任务内完成。轨迹在目标内弯曲，微抖在落点前收敛。参考 [HumanMoveMouse 的位移曲线](https://github.com/Tomotsugu-dev/HumanMoveMouse/blob/main/src/humanmouse/models/trajectory_model.py) 和 [Peekaboo 的微抖设计](https://github.com/openclaw/Peekaboo/blob/main/docs/human-mouse-move.md)。
- 全程不挂 `chrome.debugger`,所以没有"正在调试此浏览器"横条,代价是拿不到 `isTrusted:true` 的原生输入事件。
- 合成 `press_key` 的 Enter 不触发浏览器默认提交,要提交表单用 `submit`(原生 `requestSubmit`,自动带 nonce)。
- `screenshot` 默认保留当前选中的标签。非活动目标返回 `tab_inactive`，可用 snapshot/extract 继续。只有用户允许临时切换时才传 `allowTabSwitch:true`。扩展声明 `screenshot_no_switch` 能力；新版桥在截图前检查此能力。

## 安全

- bridge 只绑 `127.0.0.1`。
- `/agent` 与 REST 仍使用自动读取的本机 `token` 鉴权，不需要用户输入。
- `/extension` 无需配对密钥，只接受本扩展的精确 `chrome-extension://<ID>` Origin。默认 ID 从本机扩展目录计算，也可用 `ATB_EXTENSION_ID` 指定。空 Origin、`null`、网页和其他扩展均拒绝。
- 桥只监听本机回环地址。来源校验用于阻止浏览器网页和其他扩展；它不防御能够自行构造 Origin 的本地进程。
- `ATB_STATE_DIR` 可指定独立状态目录，供隔离测试使用，默认仍是 `~/.agent-tab-bridge`。

## 版本与页面状态诊断（0.5.1）

`/healthz` 增加 `protocolVersion:1`；MCP 连接 query 的 `clientVersion` 用于识别旧进程，`/v1/status` 的 clients 会标明 needsReconnect。MCP 客户端缓存工具列表，服务端不能保证旧聊天自动刷新；应先重连 MCP 加载新进程，聊天仍保留旧定义时再新开聊天。新客户端碰到未支持协议的旧桥会返回 bridge_upgrade_required，不自动终止其他会话。

`snapshot` 返回 contentVersion。新版扩展若收到旧页面脚本返回的快照，会提示 page_script_upgrade_required，先保留页面未保存内容，再重开或刷新。`display:contents` 等没有自身盒子的容器仍遍历其可见子元素，真正 display:none/aria-hidden/折叠裁剪区域仍过滤。点击线索包括角色、可聚焦状态、onclick 与独立 cursor:pointer，并不保证覆盖所有框架自绘控件。

最小化截图默认返回 window_minimized。restoreWindow:true 允许临时恢复、截图并还原最小化；Chrome 恢复时可能短暂显示窗口。截图失败也走还原流程。原生 open_window 适用于已经确认的网址，不能替代站点要求的可信用户手势、opener 通信或复杂检测握手，也不会自动修改浏览器弹窗权限。

## Agent 操作语义（0.6.0）

MCP 的 open_tab、attach_tab、navigate、click 支持 `snapshot:true` 或 `snapshot:{selector?,match?,interactiveOnly?,maxChars?}`，默认 12000 字符。快照读取失败保留原操作回执、tabId 与 snapshotError。该组合在 MCP 层完成，快照反映读取时的页面状态。异步更新可用 wait_for 等待成功条件。

MCP `browser_read_tabs` 在同一配置并行发出 1–8 个不同标签的 snapshot 或纯文本 extract。每项可选 `waitFor:{selector,visible?,timeoutMs?}`，等待时间最多 30000 毫秒。等待与读取共用一条 batch。返回 `{browserId,succeeded,failed,results}`，按输入顺序保留各项的 tabId、action、ok 和结果或 error。所有项失败时 MCP 返回 isError。WS/REST 客户端可以直接并发调用已有命令。

batch 的全部步骤先验证，失败不执行任何步骤；执行期间同标签不插入其他命令，整体预算 120 秒，每一步等待会受剩余预算限制。失败返回已完成步骤，失败步骤可能已有部分效果，不自动重放。所有桥接命令带 deadline，扩展不会启动已经过期的排队命令。已开始的操作仍须核实结果。

MCP 错误提供 code、nextAction、recovery、retrySafe、outcome，断线/超时的写操作 outcome 为 unknown。快照与 fill 返回值隐藏 password/hidden 字段值，浏览器的真实表单值不变；原生 requestSubmit 仍携带隐藏字段。visible:true 的 wait_for 检查至少一个匹配元素真正可见，gone:true 则检查不再可见。

MCP 进程连接 query 增加随机 resumeKey，命令 session 和 sessions_sync 携带该标识，扩展只凭相同标识继承已结束会话的自建标签，不再凭显示名称继承。新聊天/新 MCP 进程使用新标识；接管的用户标签在断开后仍归还。
