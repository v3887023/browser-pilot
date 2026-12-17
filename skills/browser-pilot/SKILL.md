---
name: browser-pilot
description: >
  Fast, low-turn browser automation for the user's live Edge/Chrome browser using the `browser-pilot` MCP server.
  Trigger whenever the user asks to control their active browser, reuse existing logins/sessions or open tabs,
  navigate/filter/click/fill pages in Edge or Chrome, or explicitly mentions `browser-pilot` / `browser-copilot`.
  Prefer Antigravity's built-in `/browser` only for isolated localhost/public previews that do not need the user's browser sessions.
---

# Browser Pilot — Fast Workflow Guide

`browser-pilot` connects directly to the user's live Edge/Chrome browser with automatic `chrome.debugger` attach,
a smooth visual cursor overlay, and token-efficient `@eN` accessibility snapshots.

## Core Speed Rules (Target: 2–4 Turns Total)

1. **Tab policy (don't disturb user's existing tabs)**:
   - By default, open a fresh tab with `browser_open_tab({ url, returnSnapshot: true })` (new tabs go into the dedicated `Pilot` group).
   - Only use `browser_list_tabs` + `browser_select_tab({ tabId, returnSnapshot: true })` when the user explicitly asks to inspect or operate an already-open tab (which leaves the user's tab in its existing group).
2. **Do NOT probe all schema files one-by-one** — use the quick reference below directly (read only the specific `.json` schema if needed by your host).
3. **Always combine action + snapshot**: pass `returnSnapshot: true` on `browser_open_tab`, `browser_select_tab`, `browser_click`, `browser_fill`, `browser_type`, `browser_press_key`, and `browser_batch`. Never spend a separate turn calling `browser_snapshot` right after an action. Both `browser_snapshot` and `returnSnapshot: true` automatically include same-origin iframe elements as `@f1`, `@f2`... (which work directly in `click`, `hover`, `fill`, `type`, `scroll`, and `batch`).
4. **Use `@eN`/`@fN` refs directly instead of repeated `browser_eval` DOM scans**: only use `browser_eval` for compact read-only extraction (never `.click()` or silent state mutations).
5. **Cross-platform select-all & overwrite**: `browser_fill` and `browser_type({ clear: true })` select all existing text and overwrite it directly without pressing `Backspace` when replacing with non-empty text (avoiding controlled-input reset bugs on macOS/Windows). `browser_press_key` also handles `Meta+a` / `Control+a` cross-platform.
6. **Batch multi-step UI flows with `browser_batch`**:
   - Whenever you have 2+ consecutive actions whose target `@eN` refs (or coordinates) are already visible in the current snapshot (e.g., filling start date + end date + opening a dropdown), execute them in **one** `browser_batch` call!
   - Example:
     ```json
     {
       "tabId": 123,
       "steps": [
         { "action": "fill", "ref": "@e12", "value": "2026-11-01" },
         { "action": "fill", "ref": "@e13", "value": "2026-11-30" },
         { "action": "click", "ref": "@e18" }
       ],
       "returnSnapshot": true
     }
     ```
5. **Wait on real conditions, not arbitrary `waitMs: 1500+` guesses — and NEVER exit on an unverified empty table**:
   - After clicking Search/Query, use `wait` with concrete `goneText` (e.g. `{ "action": "wait", "goneText": "正在查询" }`), `goneSelector` (e.g. `".ant-spin-spinning"`), or `selector: "table tbody tr"` instead of guessing fixed `ms` delays. Do not blindly wait on generic `[aria-busy="true"]` without confirming it is an active spinner.
   - **Never** treat `tbody` having 0 rows as "no results" unless the page explicitly displays a visible empty-state message (e.g. `"暂无数据"`, `"暂无议题"`, `"No results"`) OR you have waited via `browser_wait({ selector: "table tbody tr", timeoutMs: 8000 })` / confirmed the query finished. Only call `browser_release` after verifying the final rendered results.
6. **Keep `browser_eval` concise**:
   - Extract only the exact table rows/fields you need (e.g., `rows.slice(0, 20)`). Never return `document.body.innerText` dumps that overflow output limits.
7. **Always release when done**:
   - Call `browser_release({ tabId })` as your final browser action so the glowing overlay fades out and `chrome.debugger` detaches immediately.

## Quick Tool Reference

- `browser_list_tabs({ windowId? })` — List all open tabs (`tabId`, `title`, `url`, `active`, `attached`, `group`).
- `browser_open_tab({ url, active?, attach?, waitUntil?, returnSnapshot?, snapshotFilter?, maxElements?, diff? })` — Open URL and auto-attach (`waitUntil` defaults to `"domcontentloaded"`).
- `browser_select_tab({ tabId, focus?, attach?, returnSnapshot?, snapshotFilter?, maxElements?, diff? })` — Switch to and attach an existing tab.
- `browser_snapshot({ tabId?, filter?, interactiveOnly?, maxElements?, diff? })` — Compact `@e1`/`@e2` accessibility tree (`diff: true` returns only `+/-` changes).
- `browser_batch({ tabId?, steps, returnSnapshot?, diff?, waitMs?, snapshotFilter?, maxElements? })` — Run up to 20 sequential `steps` (`click`, `hover`, `fill`, `type`, `press_key`, `scroll`, `wait`) in 1 turn.
- `browser_click({ tabId?, ref?, x?, y?, button?, clickCount?, returnSnapshot?, diff?, waitMs?, snapshotFilter?, maxElements? })`
- `browser_hover({ tabId?, ref?, x?, y? })` — Move visual cursor to element or `(x, y)` and hover.
- `browser_fill({ tabId?, ref, value, clear?, submit?, returnSnapshot?, diff?, waitMs?, snapshotFilter?, maxElements? })`
- `browser_type({ tabId?, ref?, text, delayMs?, clear?, submit?, returnSnapshot?, diff?, waitMs?, maxElements? })`
- `browser_press_key({ tabId?, key, modifiers?, returnSnapshot?, diff?, waitMs?, maxElements? })`
- `browser_scroll({ tabId?, direction?, amount?, ref?, x?, y? })` — Scroll page or bring `@eN` into view.
- `browser_wait({ tabId?, ms?, text?, selector?, goneText?, goneSelector?, timeoutMs? })` — Supports same-origin iframes automatically.
- `browser_upload_file({ tabId?, selector?, index?, filePath })` — Attach a local file directly to `<input type="file">` (including inside same-origin iframes / shadow DOM) via CDP without opening an OS file dialog.
- `browser_eval({ tabId?, expression, awaitPromise? })`
- `browser_screenshot({ tabId?, fullPage?, format?, quality?, includeOverlay? })`
- `browser_release({ tabId? })` — Clean up overlay and detach `chrome.debugger` (omit `tabId` to release all).
- `browser_close_tab({ tabId? })`
