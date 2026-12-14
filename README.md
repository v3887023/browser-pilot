# Browser Copilot (MV3 Extension + Local MCP Server)

Edge / Chrome Manifest V3 browser-takeover extension + local MCP server for Antigravity and `dsh`.

## Features

- **Zero manual tab-picking**: `browser_list_tabs` lists every open tab (`tabId`, `title`, `url`, `active`, `windowId`, `groupTitle`), `browser_open_tab` opens a fresh tab into a dedicated cyan `Copilot` tab group, and `browser_select_tab` claims an existing tab without moving it out of its user tab group.
- **Visual page overlay (`pointer-events: none`)**:
  - Smoothly animated virtual cursor gliding to target `(x, y)` before clicks/hovers.
  - Click ripple + element bounding-box highlight and input-box highlight during typing/filling.
  - Compact bottom-right status pill (`Browser Copilot 正在操作…`) and transparent active tab favicon badge that auto-clean on `browser_release` or detach.
- **Token-efficient CDP Accessibility Snapshots**: `browser_snapshot` assigns `@e1`, `@e2`, ... refs to interactive elements and supports keyword `filter` + incremental `diff` mode.
- **Multi-client in-process local Hub & session isolation**: `BridgeClient` (`server/bridge-client.mjs`) hosts `BridgeHub` in-process on `127.0.0.1:19222` (or proxies to an existing peer via HTTP `/rpc`), isolates each client's default active tab & `browser_release()` scope with a unique `clientId`, and enforces exclusive per-tab leases so Antigravity and `dsh` can run concurrent tabs without clashing. `server/config.mjs` auto-syncs `extension/config.local.json` for zero-config unpacked extension pairing.

## MCP Tools (16)

- `browser_list_tabs`, `browser_open_tab`, `browser_select_tab`, `browser_close_tab`, `browser_release`
- `browser_snapshot`, `browser_batch`
- `browser_click`, `browser_hover`, `browser_fill`, `browser_type`, `browser_press_key`
- `browser_scroll`, `browser_wait`, `browser_screenshot`, `browser_eval`

## Quick Start (2 Steps)

1. **Install & auto-configure MCP + Skill**:
   ```bash
   npm install
   npm run setup
   ```
   This generates a local `.copilot-token` + `extension/config.local.json`, installs `skills/browser-copilot/` into `~/.agents/skills/browser-copilot/`, and configures Antigravity (`~/.gemini/config/mcp_config.json`) and/or `dsh` (`~/.dsh/profiles/desktop/cordis.patch.yml`) using your local `node` path. Restart Antigravity / `dsh` afterwards.
2. **Load unpacked extension in Edge / Chrome** (first time only):
   - Open `edge://extensions/` -> enable **Developer mode** -> **Load unpacked** -> select the `extension/` folder in this repo.

To pull updates later:
```bash
git pull && npm run update
```

## Repo Layout

- `server/` — Local MCP Server + in-process multi-client `BridgeHub`
- `extension/` — Edge / Chrome Manifest V3 extension
- `skills/browser-copilot/` — Fast-workflow `SKILL.md`
- `scripts/setup.mjs` & `scripts/live-regression.mjs` — One-command installer & live browser regression

## Tests

```bash
npm test
npm run test:live
```
