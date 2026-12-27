---
name: agent-tab-bridge
description: Operate Chrome tabs through the Agent Tab Bridge browser_* MCP tools. Use for tasks that need an existing signed-in page, background form interaction, scoped DOM reads, or concurrent work across independent tabs or Chrome profiles.
---

# Agent Tab Bridge

Use the registered MCP tools to work in the user's local Chrome profile. The extension tracks which session owns each tab.

## Find the page

- Call `browser_list_browsers` when multiple profiles may be online. Carry the chosen `browserId` through related calls. A tab ID is local to its profile.
- For a page the user already has open, find it with `browser_list_tabs {all:true, match:"…"}`. Inspect the title, URL, owner and current selection. Use `browser_attach_tab {tabId, snapshot:true}` to keep its navigation and form state.
- For a new page, `browser_open_tab {url, snapshot:true}` opens it in the background and returns the first snapshot. If the result includes a tab ID and a snapshot error, retry the read on that ID.

## Read and act

- In v0.7.0+, pass `snapshot:{selector:"form",match:"Save"}` on open, attach, navigate or click to get matching UIDs in the same MCP call. Use `match` on snapshots to select controls by a case-insensitive name fragment. For a general overview use `snapshot:true`.
- Use `browser_read_tabs` for 1–8 distinct owned tabs in the same profile. Each item in `reads` needs a `tabId` and an `action` of `extract` or `snapshot`. Add `selector`, `maxChars` or `waitFor:{selector,visible:true}` as needed. Only snapshot reads refresh UIDs. Check each result's `ok` and retry only failed reads.
- Use `browser_snapshot` to locate controls. On a large page, set `selector` to the relevant form or panel and `interactiveOnly:true` when only controls are needed. For text or table contents, use `browser_extract` with a selector.
- Copy element UIDs from the latest snapshot for that tab. Refresh them after navigation or a change to the target controls. Taking another snapshot invalidates earlier UIDs.
- Use `browser_fill_form` for several fields and `browser_submit_form` when the site uses native form submission. Verify the site's response with `browser_wait_for` and an extract or snapshot. A dispatched click alone does not establish success.
- In v0.6.3+, use `motion:"smooth"` on `browser_click` or `browser_hover` for a short synthetic pointer path. Batch steps `click` and `hover` accept the same option. Omit it for direct interactions.
- For 1–20 known steps on one tab, use `browser_batch`. For example, fill the form, submit, wait for the result and extract it. Put any new snapshot after steps that use existing UIDs. On a partial failure, inspect the result and failed step before retrying a write.
- Independent tabs can run concurrently. Keep dependent operations on the same tab in order. For separate profiles specify `browserId` on each call.

## Keep the user's selection

Use DOM reads for background work. On `tab_inactive` or `window_minimized`, continue with snapshot or extract. Full-page capture scrolls the target page. Open windows, switch tabs or restore a minimized window only when the user explicitly requests it.

- On `tab_in_use` the user is working in the tab. Defer input until the user leaves it. Keep other tabs running independently.
- Ordinary HTTP(S) links targeting `_blank` return `opened_in_background`. Pass `snapshot:true` to `browser_click` to get the resulting tab and fresh UIDs in one call. On `snapshotError`, retry only the read. If a batch pauses at a new tab, use `nextTabId`. Keep the source tab for pending work.
- On `handoff_required` or a verification page, preserve the page and report what needs manual input. After handoff read the current state before resuming. On partial failure check `completed`, `failedStepOutcome` and the page before continuing. Never replay the entire batch automatically.

## Clean up as you go

Close each agent-created tab with `browser_close_tab` as soon as its current work is done. For a lookup, capture the needed result and source URL, then close the tab before moving on. Reopen by URL if needed later. In a parallel task, clean up each tab as its branch finishes.

Keep a tab while a submission or download is pending, while it holds needed unsaved state, or when the user wants the page left open for inspection or handoff. If ownership is unclear, use the session’s `browser_list_tabs` result: release an adopted page with `browser_detach_tab`; close an agent-created page with `browser_close_tab`. Use `browser_session_end` for remaining tabs at the end.

## Hand back the page

- `browser_detach_tab` returns an adopted tab to the user.
- `browser_session_end` closes agent-created tabs and releases adopted ones. In v0.6.2+, `{closeTabs:false}` leaves all pages open and releases ownership so another session can adopt them.
- On `cleanup_incomplete`, list remaining tabs before retrying. On a disconnect after a write, inspect the page before resubmitting.

If the tools are missing, check the MCP registration in the client. If the tools exist but Chrome is offline, check the extension popup and `browser_bridge_status`. Installation commands and protocol details are in the [public project](https://github.com/shibanyu333/agent-tab-bridge).
