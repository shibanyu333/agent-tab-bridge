# Agent Tab Bridge

[中文说明](#中文说明) · [Installation](#install-3-steps) · [Agent skill](skills/agent-tab-bridge/SKILL.md) · [Protocol](docs/PROTOCOL.md)

Control your local Chrome from Codex, Claude Code or another MCP client. An agent can pick up an already-open page with its sign-in and form state, or open a background tab for a new task. Each session tracks the tabs it owns.

![Agent Tab Bridge extension popup in a test profile, showing two Catalog tabs and one Reports tab](docs/images/extension-overview.png)

The MCP server sends commands through a local bridge to the Chrome extension. Operations on one tab run in order. Independent tabs can work concurrently. Use a scoped snapshot to find controls, batch a known sequence of actions, then read the result. Default screenshots preserve the selected tab. Once a lookup is complete, the agent closes its temporary tab or releases the page it adopted. Pending work and pages requested for handoff stay open.

### Local benchmark

![Median local MCP timings for full and scoped snapshots, four calls and one batch, and serial and concurrent reads across four tabs](docs/images/local-benchmark.png)

| Task | Baseline | Optimized |
|---|---:|---:|
| Find form controls on a 1,000-row page | Full snapshot · 7.6 ms · 29,136 characters | Form controls only · 0.7 ms · 259 characters |
| Fill, click, wait and read the result | Four MCP calls · 2.5 ms | One batch · 1.7 ms |
| Read four tabs with a 200 ms response delay each | Serial · 817.9 ms | Concurrent · 206.9 ms |

One v0.6.2 run on a local fixture in headless Chrome for Testing. Each pair was warmed up, then run in alternating order for 21, 31 and 5 rounds respectively. The table reports median client-call time, excluding model inference. Chrome recorded zero tab activations during the measured workflow. Site performance and machine load affect the timings.

After installing dependencies, run `npx playwright install chromium` and `node scripts/benchmark.js` to repeat the measurements in a temporary Chrome profile.

## Install (3 steps)

### 1. Dependencies
```bash
git clone https://github.com/shibanyu333/agent-tab-bridge.git
cd agent-tab-bridge
npm ci
```

### 2. Load the extension into Chrome
> ⚠️ Branded Google Chrome has disabled the `--load-extension` command-line flag, so you **must load it through the UI**:

1. Open `chrome://extensions/`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked**
4. Select the folder: `extension/` inside the cloned repository

Start your MCP client (or `npm run bridge`). The extension connects automatically without a pairing key; **● 已连接本地桥** means success.

### 3. Connect your agent

**Claude Code:**
```bash
claude mcp add tab-bridge -- node "$PWD/mcp/index.js"
```

**Codex** (run from the repository directory)
```bash
codex mcp add tab-bridge -- node "$PWD/mcp/index.js"
codex mcp get tab-bridge
```
Start a new Codex chat and call `browser_list_browsers` to verify the extension is online. The MCP server exposes the tools directly. For guidance on profiles, batching and tab handoff, install the optional [Agent Tab Bridge skill](skills/agent-tab-bridge/SKILL.md). With Codex, ask `$skill-installer` to install `skills/agent-tab-bridge` from `shibanyu333/agent-tab-bridge`.

**Clients that accept JSON MCP configuration**
```json
{ "mcpServers": { "tab-bridge": { "command": "node",
  "args": ["/absolute/path/to/agent-tab-bridge/mcp/index.js"],
  "env": { "AGENT_NAME": "codex" } } } }
```
`AGENT_NAME` sets the tab-group name (defaults to the client's name).

In v0.6.2, `browser_session_end {closeTabs:false}` keeps pages open and releases them for another agent. If Chrome refuses to close a tab, cleanup reports the remaining tab IDs. Use `browser_list_tabs` to inspect them.

## Upgrade to v0.4.1

Stop the old bridge after its current tasks finish, start the updated bridge, reload the extension in `chrome://extensions`. It connects automatically without pairing. Already-injected pages need a reload before using the updated content script. New snapshots use opaque UIDs that must be copied exactly; older UIDs are rejected. Form submission returns `submissionRequested` and a status (`requested` or `handled_by_page`), rather than claiming the server saved the form.

## Agent operation loop (v0.6.0)

The optimized path keeps the existing 28 tools and reduces the calls needed to use them:

1. When profiles may be ambiguous, `browser_list_browsers` → choose a `browserId`.
2. `browser_attach_tab {tabId, browserId, snapshot:true}` adopts an existing page and returns its first usable snapshot in one MCP call. `browser_open_tab` supports the same flag. If observation fails, the successful tab identity is retained as `tabId` with `snapshotError`; retry the read instead of opening a duplicate tab.
3. Use a short `browser_batch` with known UIDs and put a snapshot/extract last. It now sends **one bridge command** and holds the tab queue for the whole sequence; other tabs remain concurrent. All steps validate before execution. A batch cannot use old UIDs after a snapshot, switch tab/profile mid-sequence, or run later steps beyond its 120-second budget. Errors report partial progress; effects are not rolled back.
4. Use `browser_wait_for {selector, visible:true}` when a control must be visibly ready. Without `visible`, existence checking keeps its previous behavior; with `gone:true`, it waits until no matching control is visible.
5. Errors provide `code`, `nextAction`, `recovery`, `retrySafe` and `outcome`. An interrupted write has an unknown outcome: inspect before retrying. Successful click/submit dispatch also needs page feedback to establish the business result.

Snapshots read visible dialogs before long navigation. Disabled/readonly/covered controls report clear failures. Form filling validates all references before touching a field; invalid select choices leave selection unchanged. Password and hidden field values are redacted from snapshot/fill output; hidden fields remain in the actual form and are included by native submission. Same-name agents cannot inherit each other’s pages: reconnect inheritance uses a per-MCP-process identity. Expired queued commands do not start late.

Install/update dependencies with `npm install`. Restart the bridge, reload each profile’s extension, and reconnect MCP to activate this version. Existing sessions are not forcibly interrupted by editing source code.

## Complex admin pages (v0.5.1)

- Snapshots traverse `display:contents` and visible descendants of zero-sized layout wrappers. Truly hidden/collapsed clipped panels remain excluded. Scoped snapshots include the root control itself; focusable containers no longer hide nested controls.
- Clickable detection includes anchors without `href` when they have a click handler, programmatic `onclick` handlers and non-inherited pointer-cursor targets. This is a heuristic, not access to every framework listener.
- `browser_open_window {url, browserId?, focused?, type?}` opens a known HTTP(S) URL through the extension window API. It does not provide a page with a trusted gesture or a `window.opener` handshake; a complex Tag Assistant flow may still need the user to start it.
- A screenshot of a minimized window reports `window_minimized`. With `restoreWindow:true`, the extension temporarily restores it and returns it to minimized state after capture. The window may briefly appear. Existing focus/active-tab protection remains in place.
- `npm run doctor` and `browser_bridge_status` distinguish source code, running bridge, each profile’s extension and each connected MCP client. MCP tools are cached by the client; reconnect MCP to load the new process and tool schemas; start a fresh chat if the current one still caches old definitions. New MCP clients reject an incompatible old daemon instead of silently attaching to it. A stale content script reports `page_script_upgrade_required` rather than presenting an empty snapshot as reliable evidence.

## Multiple Chrome profiles (v0.5.0)

Load the **same `extension/` directory** separately in each Chrome profile. Each installation generates a persistent ID in `chrome.storage.local` (never synced) and connects independently to the same local bridge. Open the extension popup and give each profile a recognizable name, such as “Work” and “Personal”.

- `browser_list_browsers` lists connected profiles and their `browserId`.
- `browser_select_browser {browserId}` selects this MCP session’s default profile.
- Every browser tool accepts an optional `browserId` for per-call routing, including parallel calls and batches.
- With one profile online, existing workflows work unchanged. With multiple profiles and no selection, commands stop and ask for a choice. A selected profile going offline never redirects work to another one.
- IDs, login sessions, tabs and tab ownership are separate per Chrome profile. Use the returned `browserId` together with tab IDs; tab IDs alone are not globally unique.
- `ATB_BROWSER_ID` may pin an MCP process to a profile. Per-call IDs and explicit selection take precedence. Reconnecting the bridge retains the MCP process’s chosen default; a fresh MCP process must choose again when multiple profiles are online.

After upgrading, restart the bridge, reload the extension in **each** Chrome profile, and reconnect the MCP client to load the new tools. Finish any pending browser operation before restarting the bridge.

## Tools (29, all scoped to the calling session)

| | | |
|---|---|---|
| `browser_list_browsers` | `browser_select_browser` | `browser_bridge_status` |
| `browser_open_window` | | |
| `browser_open_tab` | `browser_list_tabs` | `browser_close_tab` |
| `browser_attach_tab` | `browser_detach_tab` | |
| `browser_navigate` | `browser_snapshot` | `browser_screenshot` |
| `browser_click` | `browser_fill` | `browser_fill_form` |
| `browser_select` | `browser_hover` | `browser_press_key` |
| `browser_submit_form` | `browser_upload_file` | `browser_scroll` |
| `browser_evaluate` | `browser_wait_for` | `browser_console` |
| `browser_extract` | `browser_activate_tab` | `browser_session_end` |
| `browser_batch` | `browser_read_tabs` | |

Typical flow: `open_tab` → `snapshot` (get uids) → `click`/`fill` (by uid) → `submit_form` → `wait_for` → `snapshot`.

### Focused snapshots and parallel reads in v0.7.0

Use `snapshot: {selector: "form", match: "Save"}` on `browser_open_tab`, `browser_attach_tab`, `browser_navigate` or `browser_click` to get the matching controls and their UIDs in one call. A string in `match` filters control names by case-insensitive substring. For a snapshot after attaching, the outer `match` locates the tab and the nested `snapshot.match` filters its controls. A failed follow-up read returns `snapshotError` alongside the action receipt. Retry only the read.

Use `browser_read_tabs` to read up to eight distinct owned tabs in one Chrome profile in parallel. Each item takes `tabId`, `action` (`extract` or `snapshot`), an optional `selector`, `maxChars` (default 4000, maximum 12000) and optional `waitFor: {selector, visible, timeoutMs}`. Results follow input order. Check each item's `ok`. A successful snapshot replaces that tab's previous UIDs. Use `extract` for text when you need to keep those UIDs.

### Background input in v0.6.3

Pass `motion:"smooth"` to `browser_click`, `browser_hover` or either action in `browser_batch` for a short synthetic pointer path inside the control. Points are dispatched in one task. The OS cursor stays in place. Omit the option for direct interaction.

- Ordinary HTTP(S) links with `target="_blank"` open in an inactive tab. Pass `snapshot:true` to `browser_click` to receive the new `tabId` and snapshot together. A batch with more steps pauses and returns `nextTabId`.
- Inputs, navigation and ordinary close requests return `tab_in_use` when the user has the target selected in a focused window. Snapshots and extracts remain available.
- A guarded popup, a form targeting another window or a recognized verification prompt returns `handoff_required`. Keep the page and inspect the result before resuming. Partial batches report `completed` and, for a failed step, `failedStepOutcome`.

For fast Agent workflows, use `browser_snapshot {tabId, selector:"form", interactiveOnly:true}` to get controls without page prose, then `browser_batch` to run known steps in one MCP tool call. For example, `fill_form → submit → wait_for → extract` takes one Agent call instead of four. Each step uses its normal parameters plus `action` (without the `browser_` prefix); `tabId` is shared. Up to 20 steps run in order. The default response includes step statuses and only the final result; `returnAll:true` includes every result. A failed step or field stops the batch, with the failed step and completed count reported. Completed actions are not rolled back: inspect before retrying. Batches hold one extension tab queue across every step; they do not roll back already-completed effects.

These additions require reconnecting the MCP client; `interactiveOnly` also requires reloading the extension and refreshing previously injected pages.

**Highlights added in v0.3.0 — take over an existing tab**
- `browser_attach_tab {current:true | tabId | match}` — hand an agent a page **the user already has open** (logged-in admin panel, half-filled form, a tab deep in some flow). It opens nothing, navigates nowhere, doesn't reorder the tab bar and doesn't steal focus; every other tool then works on that `tabId`.
- `browser_list_tabs {all:true}` — see every tab in Chrome with `owner` (which agent holds it, `null` = free) and `current` (the one the user is looking at), so you can pick what to attach.
- `browser_detach_tab {tabId}` — release it, page untouched. Taken-over tabs are **released, never closed** by `session_end`, and `close_tab` refuses them unless `force:true`.
- Ownership is still enforced: an agent can only drive tabs it opened or explicitly attached, and attaching a tab another live session holds needs `force:true`.

**Highlights added in v0.2.0**
- `browser_upload_file` — feeds file bytes straight into `<input type=file>` via `DataTransfer`; **no OS file-picker dialog** pops up. Works even when the input is CSS-hidden, and handles drag-and-drop dropzones.
- `browser_submit_form` — native `requestSubmit`, so **hidden fields (nonce / CSRF) are carried automatically** and HTML validation fires. Use this for admin forms (WordPress/WooCommerce) instead of hand-rolled `fetch` POSTs.
- `browser_snapshot` — now lists hidden inputs (`type=hidden`/`type=file`) too, and takes a `selector` to scope large admin pages; avoids the "site is blocking automation" misdiagnosis caused by fields falling outside a truncated snapshot.

## Test

```bash
# Requires bridge + extension online (Chrome for Testing can load the extension via CLI for automated tests)
node scripts/smoke.js          # 3 agents in parallel + isolation + full flow (upload/submit/console/full-page)
node scripts/smoke.js --keep   # keep the tabs so you can eyeball the colored groups
npm run doctor                # read-only source/runtime/profile/MCP version diagnostics
npm run test:agent            # Agent feedback, privacy, input and dialog regressions
npm run test:complex          # complex-layout snapshot/click regressions
npm test                      # isolated bridge/MCP/extension API regression tests
npm run test:browser          # real DOM regression tests
npm run test:extension        # real unpacked extension + automatic connection/upload/form/screenshot checks
# Browser checks require npx playwright install chromium; CHROME_EXECUTABLE can select Chrome for Testing.
```

## Screenshots & interruption

- Popup protection covers synchronous calls to the page's current `window.open` during DOM input. Delayed site scripts, saved references to browser functions and arbitrary `browser_evaluate` code can still affect the UI. Use `browser_open_tab` for known destinations.
- Screenshots capture the selected tab in its own window, including an unfocused window. An inactive target returns `tab_inactive`. Continue with a snapshot or extract. Set `allowTabSwitch:true` only when the user explicitly permits a temporary switch. Restoring a minimized window requires separate permission via `restoreWindow:true`.
  - `fullPage:true` scrolls and stitches slices (up to 12 viewport heights), hiding fixed/sticky elements after the first slice.

## Known limits

- `chrome://` and Chrome Web Store pages can't be controlled (platform restriction).
- Strict-CSP pages block `eval`, so `browser_evaluate` can't run there — use `snapshot`/`extract`/`click`/`fill` instead.
- No `isTrusted` native input events (that required the debugger). Synthetic events cover the vast majority of sites.
- Coexists with chrome-devtools MCP, but don't drive the same tab from both.

See [docs/PROTOCOL.md](docs/PROTOCOL.md) for the WS/REST protocol (for non-MCP clients).

---

<a name="中文说明"></a>
# 中文说明

Agent Tab Bridge 让 Codex、Claude Code 等 MCP 客户端操作本机 Chrome。Agent 可以接管已经登录、表单填到一半的页面，也可以在后台打开新标签。每个会话单独管理标签归属。MCP 服务通过本地桥接进程与 Chrome 扩展通信。Agent 查完一页就关闭自己开的临时标签，接管来的页面用完即归还。正在提交、下载、保有待用草稿或需要留给你查看的页面会保留。

![测试配置中的真实扩展面板，Catalog 会话管理两个标签，Reports 会话管理一个标签](docs/images/extension-overview.png)

### 本机性能实测

| 场景 | 常规调用 | 优化调用 |
|---|---:|---:|
| 在 1,000 行表格里定位表单 | 整页快照 7.6 ms，29,136 字符 | 局部控件快照 0.7 ms，259 字符 |
| 填写、点击、等待、读取结果 | 四次 MCP 调用 2.5 ms | 一次批量调用 1.7 ms |
| 四个标签各等 200 ms 响应 | 串行 817.9 ms | 并行 206.9 ms |

以上是 v0.6.2 在独立 Chrome for Testing 配置和本地测试页上的一次测量。三组场景预热后，分别交替运行 21、31、5 轮，取 MCP 客户端耗时中位数，测量范围不含模型推理。该轮记录到 0 次标签激活。安装依赖后，执行 `npx playwright install chromium` 和 `node scripts/benchmark.js` 可在临时配置中复测。

## 安装（三步）

### 1. 装依赖
```bash
git clone https://github.com/shibanyu333/agent-tab-bridge.git
cd agent-tab-bridge
npm ci
```

### 2. 加载扩展到 Chrome
> ⚠️ 品牌版 Google Chrome 已禁用 `--load-extension` 命令行，**必须走界面加载**：

1. 地址栏打开 `chrome://extensions/`
2. 右上角打开 **开发者模式**
3. 点 **加载已解压的扩展程序**
4. 选择刚克隆仓库里的 `extension/` 目录

启动 MCP 客户端（或运行 `npm run bridge`）后，扩展会自动连接，无需输入密钥。看到 **● 已连接本地桥** 即成功。

### 3. 接入你的 agent 工具

**Claude Code：**
```bash
claude mcp add tab-bridge -- node "$PWD/mcp/index.js"
```

**Codex**（在仓库根目录执行）
```bash
codex mcp add tab-bridge -- node "$PWD/mcp/index.js"
codex mcp get tab-bridge
```
在新聊天中调用 `browser_list_browsers` 可确认扩展在线。MCP 服务直接提供工具，[配套 Skill](skills/agent-tab-bridge/SKILL.md) 提供多配置、批量操作和标签交接的用法。可在 Codex 中输入「用 $skill-installer 从 shibanyu333/agent-tab-bridge 安装 skills/agent-tab-bridge」。

**使用 JSON 配置 MCP 的客户端**
```json
{ "mcpServers": { "tab-bridge": { "command": "node",
  "args": ["/absolute/path/to/agent-tab-bridge/mcp/index.js"],
  "env": { "AGENT_NAME": "codex" } } } }
```
`AGENT_NAME` 决定标签组的名字（不填则用客户端名）。

从 v0.6.2 开始，`browser_session_end {closeTabs:false}` 保留页面并归还全部标签，另一会话可直接接管。如果 Chrome 拒绝关闭某些标签，清理会返回剩余编号，可通过 `browser_list_tabs` 核对。

## 升级到 v0.4.1

等旧桥的当前任务结束后，停止旧桥并启动新版；在 `chrome://extensions` 重载扩展即可自动连接，无需配对。之前已经注入脚本的页面需刷新后才能使用新版内容脚本。快照 UID 必须原样复制，新快照和页面导航后旧 UID 都会失效。提交表单只返回 `submissionRequested` 和状态，不再把触发提交事件当作服务端保存成功。

## Agent 日常操作优化（v0.6.0）

保留现有 28 个工具，常用流程减少重复调用：

1. 可能有多套配置时先 `browser_list_browsers`，明确目标 `browserId`。
2. `browser_attach_tab {tabId, browserId, snapshot:true}` 一次调用完成接管并返回可用 UID；`browser_open_tab` 也支持 `snapshot:true`。读取失败仍返回已成功打开/接管的 tabId 与 snapshotError，下一步只重试读取，不重开页面。
3. `browser_batch` 使用已知 UID，把快照/提取放在末尾。整批只发送一条桥接命令，持有同一标签队列，其他调用不能插入，其他标签仍可并行。参数和 UID 生命周期在执行前校验，不能中途更换浏览器/标签，时间预算为 120 秒。部分失败不回滚、不自动重放。
4. 等待控件真正显示时用 `browser_wait_for {selector,visible:true}`；默认仍检查是否存在，配合 gone:true 可等到控件不可见。
5. 错误带 code、nextAction、recovery、retrySafe、outcome。断线/超时的写操作先检查页面结果，避免重复提交。点击触发、表单提交事件和业务完成状态分别判断。

快照优先读取可见对话框，禁用/只读/被遮挡的控件不会虚报成功；整组填写先检查引用，无效选项不改动原选择。快照和填写返回值对密码与隐藏字段脱敏，原表单的隐藏字段仍由浏览器正常携带提交。同名 Agent 不再自动继承彼此的标签，只有同一 MCP 进程重连可续接；排队过期的命令不再迟到执行。

安装更新依赖后，重启桥、在各配置重载扩展，并重连 MCP 才会生效。编辑源码不会强行打断现有会话。

## 复杂后台改进（v0.5.1）

- 修复 Google Ads 一类页面的 `display: contents` 容器被误判隐藏、默认快照空白的问题；保留真正隐藏/折叠区域的过滤。指定范围时会读取范围本身，嵌套按钮不会再被外层可聚焦容器吞掉。
- 补充无 href 但可点击的链接、程序绑定 onclick 和独立手形光标目标识别；这些是补充线索，不能保证识别所有自绘组件或框架事件。
- `browser_open_window` 用扩展原生接口打开**已确定网址**，默认不抢焦点。不改变全局弹窗设置，也不模拟真实用户手势；依赖 window.opener/用户手势的 Tag Assistant 等流程仍可能需要人工启动。
- 最小化截图先提示明确原因；显式传 `restoreWindow:true` 可临时恢复窗口、截图后还原。窗口可能短暂显示。
- `npm run doctor` / `browser_bridge_status` 分别核对源码、运行服务、各配置扩展和 MCP 客户端。升级后先重连 MCP 加载新进程，当前聊天仍缓存旧定义时再新开聊天；仅重载扩展无效。旧页面脚本会提示需更新，不把旧脚本产生的空快照当作页面无内容。

## 多套 Chrome 用户配置同时使用（v0.5.0）

在两套 Chrome 用户配置中分别打开 `chrome://extensions/`，加载**同一个 `extension/` 目录**。每套配置会生成独立、持久的浏览器标识，同时连接同一个本地桥，不会互相踢下线。点扩展图标，可分别命名为「工作」「个人」。名称用于辨认，真正的路由使用唯一 `browserId`，重名也不会串用。

1. `browser_list_browsers`：查看在线配置与 `browserId`。
2. `browser_select_browser {browserId}`：选择当前会话默认操作哪套配置。
3. 每个工具也可传 `browserId`，同时处理不同配置；批量操作全程固定在同一套配置。

只有一套在线时沿用原来的调用方式；多套在线且未选择时会要求明确目标。一套断线后，指令报错停止，不会切去另一套。每套的登录状态、标签页和归属独立；标签编号要结合 `browserId` 使用。

升级时，先完成当前浏览器任务，再重启本地桥，在**每套** Chrome 中重载扩展，并重新连接 MCP 客户端加载新增工具。这里只修改了扩展和桥，不会自动安装进另一套真实 Chrome 配置。

## agent 能用的工具（29 个，均限本会话）

`browser_list_browsers` `browser_select_browser` `browser_bridge_status` `browser_open_window`
`browser_open_tab` `browser_list_tabs` `browser_close_tab` `browser_attach_tab` `browser_detach_tab` `browser_navigate`
`browser_snapshot` `browser_screenshot` `browser_click` `browser_fill` `browser_fill_form`
`browser_select` `browser_hover` `browser_press_key` `browser_submit_form` `browser_upload_file`
`browser_scroll` `browser_evaluate` `browser_wait_for` `browser_console` `browser_extract`
`browser_activate_tab` `browser_session_end`
`browser_batch` `browser_read_tabs`

典型流程：`open_tab` → `snapshot`（拿 uid）→ `click`/`fill`（用 uid）→ `submit_form` → `wait_for` → `snapshot`。

### v0.7.0 精简快照和并行读取

打开、接管、导航或点击时，传 `snapshot: {selector: "form", match: "保存"}` 即可同时取得表单中名称含“保存”的控件和 UID。`match` 忽略大小写。接管时外层 `match` 用来找标签，`snapshot.match` 用来找控件。后续读取失败会保留操作回执与 `snapshotError`，只需重试读取。

`browser_read_tabs` 一次并行读取同一 Chrome 配置下已持有的 1–8 个不同标签。下例从两个标签分别查找按钮和读取正文，调用时替换为实际标签编号。

```json
{
  "reads": [
    {"tabId": 101, "action": "snapshot", "selector": "form", "match": "保存"},
    {"tabId": 102, "action": "extract", "selector": "#result", "waitFor": {"selector": "#result", "visible": true}}
  ]
}
```

每页 `maxChars` 默认 4000，最多 12000。结果按输入顺序返回，逐项检查 `ok`，只重试失败项。成功取得快照会更新该标签的 UID。只需正文时用 `extract` 即可保留已有 UID。

### v0.6.3 后台输入

在 `browser_click`、`browser_hover` 或 `browser_batch` 的 `click`、`hover` 步骤传入 `motion:"smooth"`，扩展会在控件内一次派发一小段合成轨迹，系统光标留在原位。普通点击可省略此参数。

- 普通 HTTP(S) 新标签链接会在后台打开，返回 `opened_in_background` 和新 `tabId`。给 `browser_click` 加上 `snapshot:true` 可同时取得结果页快照。批量操作还有后续步骤时会暂停，使用 `nextTabId` 读取新快照。
- 用户正在前台操作目标标签时，输入、导航和普通关闭请求返回 `tab_in_use`，仍可读取快照和正文。
- 弹窗、另开窗口的表单和识别到的真人验证提示会返回 `handoff_required`。保留页面交给用户，恢复前先核对结果。批量中断时检查 `completed` 和失败步骤的 `failedStepOutcome`。

## Agent 快速调用

找控件时，用 `browser_snapshot {tabId, selector:"form", interactiveOnly:true}` 省略正文，只读取交互控件。读取成功提示等正文信息仍用普通快照、`wait_for` 或 `extract`。

拿到 UID 后，把已确定的连续动作交给 `browser_batch`：

```json
{
  "tabId": 123,
  "steps": [
    {"action":"fill_form","fields":[{"uid":"<快照里的输入框UID>","value":"示例内容"}]},
    {"action":"submit","uid":"<快照里的提交按钮UID>"},
    {"action":"wait_for","text":"已保存"},
    {"action":"extract","selector":"#wpbody-content"}
  ]
}
```

上面四个动作只需一次 Agent 工具调用。每批最多 20 步，按顺序执行；默认返回各步状态和最后一步结果，调试时可加 `returnAll:true`。某一步报错或批量填表中任一字段失败，就停止后续动作，并返回失败位置和已完成步数。已经执行的操作不会回滚，重试前应检查页面。整批持有同一扩展标签队列，其他调用不能插入；已完成效果不回滚。UID 须来自最新快照；批次中生成新快照后，不能继续使用旧 UID。

使用新工具需重连 MCP 客户端；精简快照还需重载扩展，并刷新此前已注入脚本的页面。

**v0.3.0 新增亮点 —— 接管已有标签页**
- `browser_attach_tab {current:true | tabId | match}` —— 把**用户已经开着的页面**直接交给 agent（登录态的后台、填了一半的表单、走到流程中间的页面）。全程不新建标签、不导航、不打乱标签栏顺序、不抢焦点；接管后其余工具照常用这个 `tabId`。
- `browser_list_tabs {all:true}` —— 列出 Chrome 里所有标签，带 `owner`（被哪个 agent 占着，`null` = 没人管）和 `current`（用户当前正看的那一页），据此挑一个接管。
- `browser_detach_tab {tabId}` —— 放手，页面原封不动。接管来的标签在 `session_end` 时**只归还、不关闭**，`close_tab` 也会拒绝关它（除非 `force:true`）。
- 归属约束仍在：agent 只能操作自己开的或明确接管的标签；抢别的活跃会话手里的标签要 `force:true`。

**v0.2.0 新增亮点**
- `browser_upload_file` —— 经 `DataTransfer` 把文件字节直接投喂进 `<input type=file>`，**不弹系统文件对话框**。input 被 CSS 藏起来也能用，还支持拖拽上传区。
- `browser_submit_form` —— 原生 `requestSubmit`，**自动携带隐藏字段（nonce / CSRF）** 并触发 HTML 校验。后台表单（WordPress/WooCommerce）用它，别手搓 `fetch` POST。
- `browser_snapshot` —— 现在也会列出隐藏输入框（`type=hidden`/`type=file`），并支持 `selector` 限定大型后台页的抓取范围；避免字段落在截断部分之外时误判"站点在拦截自动化"。

## 测试

```bash
# 前提：bridge + 扩展在线（Chrome for Testing 可命令行加载扩展做自动化测试）
node scripts/smoke.js          # 三个 agent 并行 + 隔离验证 + 全链路(上传/提交/console/整页)
node scripts/smoke.js --keep   # 保留标签，肉眼看彩色分组
npm run doctor                # 只读检查源码/服务/各配置扩展/MCP 版本
npm run test:agent            # Agent 操作反馈、字段校验、脱敏、弹窗优先回归
npm run test:complex          # 复杂布局与点击识别回归测试
npm test                      # 独立端口的桥/MCP/扩展 API 回归测试
npm run test:browser          # 真实浏览器 DOM 回归测试
npm run test:extension        # 临时配置的真实扩展、自动连接、上传、表单和截图测试
# 浏览器测试先运行 npx playwright install chromium，也可用 CHROME_EXECUTABLE 指向 Chrome for Testing。
```

## 关于"截图"与打扰

- 弹窗保护覆盖 DOM 输入期间同步调用的 `window.open`。网站延时脚本、预先保存的函数引用和任意 `browser_evaluate` 代码仍可能影响界面。访问已知网址可使用 `browser_open_tab`。
- 截图默认只截目标窗口已选中的标签，后台窗口也适用。遇到 `tab_inactive` 或 `window_minimized` 时，用快照或提取继续。只有用户明确允许临时切标签时才传 `allowTabSwitch:true`。临时显示最小化窗口须单独设置 `restoreWindow:true`。
  - `fullPage:true` 滚动分片再拼接（最多 12 屏），第一片之后隐藏固定/粘性元素。

## 已知边界

- `chrome://`、Chrome 应用商店页面无法控制（平台限制）。
- 强 CSP 页面禁止 `eval`，`browser_evaluate` 无法在其上运行 —— 改用 `snapshot`/`extract`/`click`/`fill`。
- 没有 `isTrusted` 原生输入事件（那需要调试器）。合成事件覆盖绝大多数站点。
- 与 chrome-devtools MCP 可共存，但别让两者操作同一个标签。

详见 [docs/PROTOCOL.md](docs/PROTOCOL.md)（WS/REST 协议，给非 MCP 工具对接用）。
