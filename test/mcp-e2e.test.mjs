import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BridgeHub } from '../server/bridge-hub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.resolve(__dirname, '../server/mcp-server.mjs');
const TEST_TOKEN = 'e2e-mcp-token-999';
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('MCP stdio server end-to-end tool calls over BridgeHub + Mock Extension WS', async (t) => {
  const hub = new BridgeHub({ host: '127.0.0.1', port: 0, token: TEST_TOKEN });
  const addr = await hub.listen();
  t.after(() => hub.close());

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/extension?token=${TEST_TOKEN}`, {
    headers: { Origin: 'chrome-extension://mock-ext' },
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  t.after(() => ws.close());

  const calls = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8'));
    if (msg.type !== 'request') return;
    calls.push({ method: msg.method, params: msg.params });

    const reply = (result) => {
      ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
    };

    switch (msg.method) {
      case 'tabs.list':
        return reply({
          activePilotTabId: 42,
          tabs: [
            { tabId: 42, windowId: 1, title: 'Docs', url: 'https://example.com', active: true, attached: true, groupTitle: 'Pilot', attachable: true },
          ],
        });
      case 'tabs.open':
        return reply({
          tabId: 43,
          windowId: 1,
          title: 'New Page',
          url: msg.params.url,
          attached: true,
          snapshotText: msg.params.returnSnapshot ? 'Page: New Page\n@e1 [textbox] "Query"' : null,
        });
      case 'tabs.select':
        return reply({
          tabId: msg.params.tabId,
          windowId: 1,
          title: 'Docs',
          url: 'https://example.com',
          attached: true,
          snapshotText: msg.params.returnSnapshot ? 'Page: Docs\n@e1 [button] "Save"' : null,
        });
      case 'tabs.close':
        return reply({ closedTabId: msg.params.tabId || 42 });
      case 'tabs.release':
        return reply({ released: true, tabId: msg.params.tabId ?? null });
      case 'page.snapshot':
        return reply(
          msg.params.interactiveOnly === false
            ? { tabId: 42, text: 'Page: Full Docs\n@e1 [button] "Search"' }
            : {
                tabId: 42,
                axNodes: [
                  { nodeId: '1', role: { value: 'textbox' }, name: { value: 'Query' }, backendDOMNodeId: 11 },
                  { nodeId: '2', role: { value: 'button' }, name: { value: 'Search' }, backendDOMNodeId: 12 },
                ],
                meta: { title: 'Docs', url: 'https://example.com', viewport: { width: 1280, height: 800 }, scroll: { x: 0, y: 0, height: 1000 } },
              }
        );
      case 'action.click':
        return reply({ tabId: 42, ref: msg.params.ref || null, label: 'Search', x: 100, y: 200 });
      case 'action.hover':
        return reply({ tabId: 42, ref: msg.params.ref || null, x: 100, y: 200 });
      case 'action.fill':
        return reply({
          tabId: 42,
          ref: msg.params.ref,
          snapshotText: msg.params.returnSnapshot ? 'Page: Results\n@e1 [link] "Result 1"' : null,
        });
      case 'action.type':
        return reply({ tabId: 42, ref: msg.params.ref || null });
      case 'action.pressKey':
        return reply({ tabId: 42, key: msg.params.key });
      case 'action.scroll':
        return reply({ tabId: 42, scrollX: 0, scrollY: 450 });
      case 'action.wait':
        return reply({
          tabId: 42,
          reason: msg.params.goneText
            ? `goneText="${msg.params.goneText}"`
            : (msg.params.goneSelector ? `goneSelector="${msg.params.goneSelector}"` : 'ms=10'),
        });
      case 'action.screenshot':
        return reply({ tabId: 42, data: TINY_PNG_BASE64, mimeType: 'image/png' });
      case 'action.eval':
        return reply({ tabId: 42, value: { title: 'Docs' } });
      case 'action.batch':
        return reply({
          tabId: 42,
          completed: ['#1 fill @e1', '#2 click @e2'],
          failedError: null,
          snapshotText: 'Page: Filtered\n@e1 [link] "Result"',
        });
      default:
        return reply({});
    }
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER_PATH],
    env: {
      ...process.env,
      BROWSER_PILOT_PORT: String(addr.port),
      BROWSER_PILOT_TOKEN: TEST_TOKEN,
      BROWSER_PILOT_NO_SPAWN: '1',
    },
  });

  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());

  const instructions = client.getInstructions();
  assert.match(instructions || '', /browser_batch/);
  assert.match(instructions || '', /browser_release/);

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'browser_batch',
    'browser_click',
    'browser_close_tab',
    'browser_eval',
    'browser_fill',
    'browser_hover',
    'browser_list_tabs',
    'browser_open_tab',
    'browser_press_key',
    'browser_release',
    'browser_screenshot',
    'browser_scroll',
    'browser_select_tab',
    'browser_snapshot',
    'browser_type',
    'browser_upload_file',
    'browser_wait',
  ]);

  const skillText = fs.readFileSync(path.resolve(__dirname, '../skills/browser-pilot/SKILL.md'), 'utf8');
  const documentedNames = [...skillText.matchAll(/^- `(browser_[a-z0-9_]+)\(/gm)].map((m) => m[1]).sort();
  assert.deepEqual(documentedNames, names);

  const tabsRes = await client.callTool({ name: 'browser_list_tabs', arguments: {} });
  assert.match(tabsRes.content[0].text, /tabId=42/);
  assert.match(tabsRes.content[0].text, /group="Pilot"/);

  const snapRes = await client.callTool({ name: 'browser_snapshot', arguments: { filter: 'Search' } });
  assert.match(snapRes.content[0].text, /@e2 \[button\] "Search"/);
  assert.doesNotMatch(snapRes.content[0].text, /Query/);

  const clickRes = await client.callTool({ name: 'browser_click', arguments: { ref: '@e2' } });
  assert.match(clickRes.content[0].text, /Clicked @e2/);

  const fillRes = await client.callTool({
    name: 'browser_fill',
    arguments: { ref: '@e1', value: 'hello', submit: true, returnSnapshot: true },
  });
  assert.match(fillRes.content[0].text, /Filled @e1/);
  assert.match(fillRes.content[0].text, /Page: Results/);

  const openRes = await client.callTool({
    name: 'browser_open_tab',
    arguments: { url: 'https://example.com', returnSnapshot: true },
  });
  assert.match(openRes.content[0].text, /Opened tabId=43/);
  assert.match(openRes.content[0].text, /Page: New Page/);

  const shotRes = await client.callTool({ name: 'browser_screenshot', arguments: {} });
  assert.equal(shotRes.content[0].type, 'image');
  assert.equal(shotRes.content[0].mimeType, 'image/png');
  assert.equal(shotRes.content[0].data, TINY_PNG_BASE64);

  const evalRes = await client.callTool({ name: 'browser_eval', arguments: { expression: '({ title: document.title })' } });
  assert.match(evalRes.content[0].text, /"title": "Docs"/);

  const selectRes = await client.callTool({
    name: 'browser_select_tab',
    arguments: { tabId: 42, returnSnapshot: true },
  });
  assert.match(selectRes.content[0].text, /Selected tabId=42/);
  assert.match(selectRes.content[0].text, /@e1 \[button\] "Save"/);

  const prodSnapRes = await client.callTool({
    name: 'browser_snapshot',
    arguments: { interactiveOnly: false },
  });
  assert.match(prodSnapRes.content[0].text, /Page: Full Docs/);

  const hoverRes = await client.callTool({ name: 'browser_hover', arguments: { ref: '@e2' } });
  assert.match(hoverRes.content[0].text, /Hovered @e2/);

  const typeRes = await client.callTool({ name: 'browser_type', arguments: { ref: '@e1', text: 'a b' } });
  assert.match(typeRes.content[0].text, /Typed 3 chars into @e1/);

  const keyRes = await client.callTool({ name: 'browser_press_key', arguments: { key: 'Enter' } });
  assert.match(keyRes.content[0].text, /Pressed "Enter"/);

  const scrollRes = await client.callTool({ name: 'browser_scroll', arguments: { direction: 'down', amount: 450 } });
  assert.match(scrollRes.content[0].text, /scroll=\(0, 450\)/);

  const emptyWaitRes = await client.callTool({ name: 'browser_wait', arguments: {} });
  assert.equal(emptyWaitRes.isError, true);
  assert.match(emptyWaitRes.content[0].text, /requires at least one/i);

  const waitGoneRes = await client.callTool({
    name: 'browser_wait',
    arguments: { goneText: '正在查询' },
  });
  assert.match(waitGoneRes.content[0].text, /goneText="正在查询"/);

  const batchRes = await client.callTool({
    name: 'browser_batch',
    arguments: {
      steps: [
        { action: 'fill', ref: '@e1', value: 'Harness' },
        { action: 'click', ref: '@e2' },
        { action: 'wait', goneText: '正在查询' },
      ],
      returnSnapshot: true,
    },
  });
  assert.equal(batchRes.isError, false);
  assert.match(batchRes.content[0].text, /Batch completed \(2 steps\)/);
  assert.match(batchRes.content[0].text, /Page: Filtered/);

  const specialBatchRes = await client.callTool({
    name: 'browser_batch',
    arguments: {
      steps: [
        { action: 'press_key', key: 'Meta+a' },
      ],
      returnSnapshot: true,
    },
  });
  assert.equal(specialBatchRes.isError, false);
  assert.match(specialBatchRes.content[0].text, /@e2 \[button\] "Search"/);
  assert.ok(calls.some((c) => c.method === 'page.snapshot'));
  assert.ok(!calls.some((c) => c.method === 'snapshot'));

  const closeRes = await client.callTool({ name: 'browser_close_tab', arguments: { tabId: 43 } });
  assert.match(closeRes.content[0].text, /Closed tabId=43/);

  const releaseRes = await client.callTool({
    name: 'browser_release',
    arguments: { tabId: 42 },
  });
  assert.match(releaseRes.content[0].text, /Released tabId=42/);

  // Verify graceful error when extension disconnects
  ws.close();
  await new Promise((r) => setTimeout(r, 40));
  const disconnRes = await client.callTool({ name: 'browser_list_tabs', arguments: {} });
  assert.equal(disconnRes.isError, true);
  assert.match(disconnRes.content[0].text, /not connected/i);
});
