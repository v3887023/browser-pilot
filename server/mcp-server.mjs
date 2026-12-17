#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { HUB_VERSION, loadConfig } from './config.mjs';
import { BridgeClient } from './bridge-client.mjs';
import { registerBrowserPilotTools } from './mcp-tools.mjs';
import { createAuditHook } from './audit-hook.mjs';

const SERVER_INSTRUCTIONS = [
  'Browser Pilot controls the user\'s live Edge/Chrome browser with automatic tab attachment and a visual cursor.',
  'Fast workflow rules (aim for 2-4 total tool turns):',
  '1. By default, open a fresh tab with browser_open_tab({ url, returnSnapshot: true }) so user tabs are untouched. Only call browser_list_tabs + browser_select_tab when the user explicitly asks to use an existing tab.',
  '2. Combine multi-step form fills, clicks, and waits into ONE browser_batch({ tabId, steps: [...], returnSnapshot: true }) call instead of separate turns.',
  '3. Use returnSnapshot: true (and diff: true on large unchanged pages) on action tools instead of calling browser_snapshot separately.',
  '4. Do NOT add arbitrary waitMs: 1500+ delays; rely on built-in settle or use a wait step with goneText / goneSelector / text / selector. Never treat an empty table (0 rows) as "no results" unless a visible empty-state message is shown or browser_wait({ selector: "table tbody tr" }) / query completion is confirmed.',
  '5. Keep browser_eval outputs compact and structured (return only the needed rows/fields, never dump multi-KB document.body.innerText).',
  '6. Always call browser_release({ tabId }) when the browser task is complete so the visual overlay fades out and chrome.debugger detaches immediately.',
].join('\n');

async function main() {
  const config = loadConfig();
  const bridgeClient = new BridgeClient(config);
  const auditHook = createAuditHook(process.argv, process.env);

  const server = new McpServer(
    {
      name: 'browser-pilot',
      version: HUB_VERSION,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  registerBrowserPilotTools(server, auditHook.wrapBridge(bridgeClient), { auditHook });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    `[browser-pilot-mcp] v${HUB_VERSION} stdio ready (hub ${config.host}:${config.port}, audit=${auditHook.describe()})\n`
  );

  if (!config.noSpawn) {
    bridgeClient.ensureHub().catch((err) => {
      process.stderr.write(`[browser-pilot-mcp] hub pre-start warning: ${err?.message || err}\n`);
    });
  }

  let closing = false;
  const cleanup = async () => {
    if (closing) return;
    closing = true;
    try {
      await bridgeClient.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.stdin.on('end', () => {
    cleanup().catch(() => process.exit(0));
  });
}

main().catch((err) => {
  process.stderr.write(`[browser-pilot-mcp] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
