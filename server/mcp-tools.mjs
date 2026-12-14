import { z } from 'zod';
import { buildSnapshot } from './snapshot-format.mjs';
import { formatErrorMessage } from './protocol.mjs';

function textResult(text) {
  return {
    content: [{ type: 'text', text: String(text) }],
  };
}

function appendSnapshot(summary, data) {
  if (typeof data?.snapshotText === 'string' && data.snapshotText.length > 0) {
    return `${summary}\n\n[tabId=${data.tabId}]\n${data.snapshotText}`;
  }
  return summary;
}

const FOLLOWUP_SNAPSHOT_SCHEMA = {
  returnSnapshot: z
    .boolean()
    .optional()
    .default(false)
    .describe('If true, automatically capture and return a compact page snapshot after this action (saves a round-trip).'),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(10000)
    .optional()
    .describe('Optional delay in ms before capturing the follow-up snapshot.'),
  snapshotFilter: z
    .string()
    .optional()
    .describe('Optional keyword filter applied to the follow-up snapshot.'),
  maxElements: z
    .number()
    .int()
    .min(1)
    .max(400)
    .optional()
    .describe('Max elements in the follow-up snapshot.'),
  diff: z
    .boolean()
    .optional()
    .default(false)
    .describe('If true, return an incremental diff against the previous snapshot on this tab.'),
};

function errorResult(err) {
  return {
    isError: true,
    content: [{ type: 'text', text: formatErrorMessage(err) }],
  };
}

function formatTabsOutput(data) {
  const tabs = Array.isArray(data?.tabs) ? data.tabs : [];
  if (tabs.length === 0) {
    return 'No open browser tabs found.';
  }
  const activePilot = data.activePilotTabId ?? data.activeCopilotTabId;
  const activeSuffix = activePilot ? ` | attachedActive=${activePilot}` : '';
  const lines = [`Open tabs: ${tabs.length}${activeSuffix}`];
  for (const t of tabs) {
    const flags = [];
    if (t.active) flags.push('active');
    if (t.attached) flags.push('attached');
    if (t.pinned) flags.push('pinned');
    if (typeof t.groupTitle === 'string' && t.groupTitle) flags.push(`group="${t.groupTitle}"`);
    if (!t.attachable) flags.push('restricted');
    const flagStr = flags.length ? ` [${flags.join(', ')}]` : '';
    lines.push(`- tabId=${t.tabId} (win=${t.windowId})${flagStr}: "${t.title || 'Untitled'}" ${t.url || ''}`);
  }
  return lines.join('\n');
}

export function registerBrowserPilotTools(server, bridgeClient) {
  const wrap = (handler) => async (args) => {
    try {
      return await handler(args || {});
    } catch (err) {
      return errorResult(err);
    }
  };

  server.tool(
    'browser_list_tabs',
    'List all currently open browser tabs (tabId, title, url, active, windowId, attached) without requiring manual tab selection.',
    {
      windowId: z.number().int().optional().describe('Optional browser windowId to filter tabs.'),
    },
    wrap(async ({ windowId }) => {
      const data = await bridgeClient.call('tabs.list', { windowId });
      return textResult(formatTabsOutput(data));
    })
  );

  server.tool(
    'browser_open_tab',
    'Open a new browser tab to a URL and automatically attach debugger + optional Pilot tab group.',
    {
      url: z.string().min(1).describe('URL to open (e.g. https://example.com).'),
      active: z.boolean().optional().default(true).describe('Whether to activate the new tab.'),
      attach: z.boolean().optional().default(true).describe('Whether to auto-attach chrome.debugger.'),
      waitUntil: z.enum(['none', 'domcontentloaded', 'load']).optional().default('domcontentloaded'),
      ...FOLLOWUP_SNAPSHOT_SCHEMA,
    },
    wrap(async (args) => {
      const data = await bridgeClient.call('tabs.open', args, 30000);
      return textResult(
        appendSnapshot(
          `Opened tabId=${data.tabId} (attached=${Boolean(data.attached)}): "${data.title || 'Loading'}" ${data.url}`,
          data
        )
      );
    })
  );

  server.tool(
    'browser_select_tab',
    'Select a browser tab by tabId, optionally focus it, and auto-attach chrome.debugger.',
    {
      tabId: z.number().int().describe('Target tabId from browser_list_tabs.'),
      focus: z.boolean().optional().default(true).describe('Activate tab and focus its window.'),
      attach: z.boolean().optional().default(true).describe('Auto-attach chrome.debugger.'),
      ...FOLLOWUP_SNAPSHOT_SCHEMA,
    },
    wrap(async (args) => {
      const data = await bridgeClient.call('tabs.select', args, 30000);
      return textResult(
        appendSnapshot(
          `Selected tabId=${data.tabId} (attached=${Boolean(data.attached)}): "${data.title || ''}" ${data.url || ''}`,
          data
        )
      );
    })
  );

  server.tool(
    'browser_close_tab',
    'Close a browser tab (defaults to the current Pilot target tab) and clean up debugger state.',
    {
      tabId: z.number().int().optional().describe('Tab ID to close. Omit to close the current active Pilot tab.'),
    },
    wrap(async ({ tabId }) => {
      const data = await bridgeClient.call('tabs.close', { tabId });
      return textResult(`Closed tabId=${data.closedTabId}`);
    })
  );

  server.tool(
    'browser_release',
    'Release AI control of a browser tab (or all attached tabs), gracefully hiding the visual cursor/glow overlay and detaching chrome.debugger. Always call this once a browser task is finished so control returns cleanly to the user.',
    {
      tabId: z.number().int().optional().describe('Tab ID to release. Omit to release all attached tabs.'),
    },
    wrap(async ({ tabId }) => {
      const data = await bridgeClient.call('tabs.release', { tabId });
      return textResult(
        data.tabId != null
          ? `Released tabId=${data.tabId} (overlay cleaned & debugger detached)`
          : 'Released all attached tabs (overlay cleaned & debugger detached)'
      );
    })
  );

  server.tool(
    'browser_snapshot',
    'Capture a compact, token-efficient accessibility snapshot with @e1/@e2 interactive element refs. Supports keyword filtering and incremental diff mode.',
    {
      tabId: z.number().int().optional().describe('Target tabId (defaults to current Pilot tab or active tab).'),
      filter: z.string().optional().describe('Case-insensitive keyword filter across role, name, and value.'),
      interactiveOnly: z.boolean().optional().default(true).describe('Keep interactive elements and key headings/dialogs.'),
      maxElements: z.number().int().min(1).max(400).optional().default(150).describe('Max elements to return.'),
      diff: z.boolean().optional().default(false).describe('Return incremental diff against the previous snapshot on this tab.'),
    },
    wrap(async (args) => {
      const data = await bridgeClient.call('page.snapshot', args, 30000);
      if (typeof data?.text === 'string') {
        return textResult(`[tabId=${data.tabId}]\n${data.text}`);
      }
      const formatted = buildSnapshot(data?.axNodes || [], data?.meta || {}, args);
      return textResult(`[tabId=${data?.tabId ?? ''}]\n${formatted.text}`);
    })
  );

  server.tool(
    'browser_click',
    'Move the visible virtual cursor to an element (@eN ref) or (x, y) coordinates, play click ripple animation, and dispatch a real CDP mouse click.',
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional().describe('Element ref from browser_snapshot, e.g. "@e1".'),
      x: z.number().optional().describe('Viewport X coordinate (used if ref is omitted).'),
      y: z.number().optional().describe('Viewport Y coordinate (used if ref is omitted).'),
      button: z.enum(['left', 'right', 'middle']).optional().default('left'),
      clickCount: z.number().int().min(1).max(3).optional().default(1),
      ...FOLLOWUP_SNAPSHOT_SCHEMA,
    },
    wrap(async (args) => {
      if (!args.ref && (args.x === undefined || args.y === undefined)) {
        throw new Error('browser_click requires either "ref" (e.g. "@e1") or both "x" and "y".');
      }
      const data = await bridgeClient.call('action.click', args, 30000);
      return textResult(
        appendSnapshot(
          `Clicked ${data.ref || `(${Math.round(data.x)}, ${Math.round(data.y)})`}${data.label ? ` "${data.label}"` : ''} on tabId=${data.tabId}`,
          data
        )
      );
    })
  );

  server.tool(
    'browser_hover',
    'Move the visible virtual cursor to an element (@eN ref) or (x, y) coordinates and hover over it.',
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional().describe('Element ref from browser_snapshot, e.g. "@e1".'),
      x: z.number().optional(),
      y: z.number().optional(),
    },
    wrap(async (args) => {
      if (!args.ref && (args.x === undefined || args.y === undefined)) {
        throw new Error('browser_hover requires either "ref" or both "x" and "y".');
      }
      const data = await bridgeClient.call('action.hover', args, 30000);
      return textResult(
        `Hovered ${data.ref || `(${Math.round(data.x)}, ${Math.round(data.y)})`} on tabId=${data.tabId}`
      );
    })
  );

  server.tool(
    'browser_fill',
    'Highlight an input element (@eN), clear its existing content, and fill text (compatible with React/Vue controlled inputs).',
    {
      tabId: z.number().int().optional(),
      ref: z.string().min(1).describe('Input element ref from browser_snapshot, e.g. "@e1".'),
      value: z.string().describe('Text value to fill into the element.'),
      clear: z.boolean().optional().default(true).describe('Clear existing text before filling.'),
      submit: z.boolean().optional().default(false).describe('Press Enter after filling.'),
      ...FOLLOWUP_SNAPSHOT_SCHEMA,
    },
    wrap(async (args) => {
      const data = await bridgeClient.call('action.fill', args, 30000);
      return textResult(
        appendSnapshot(
          `Filled ${data.ref} (${args.value.length} chars${args.submit ? ', submitted' : ''}) on tabId=${data.tabId}`,
          data
        )
      );
    })
  );

  server.tool(
    'browser_type',
    'Type text key-by-key (optionally focusing an @eN ref first), supporting Unicode/IME text and optional delay.',
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional().describe('Optional element ref to focus first.'),
      text: z.string().describe('Text to type.'),
      delayMs: z.number().int().min(0).max(500).optional().default(0),
      clear: z.boolean().optional().default(false),
      submit: z.boolean().optional().default(false),
      ...FOLLOWUP_SNAPSHOT_SCHEMA,
    },
    wrap(async (args) => {
      const data = await bridgeClient.call('action.type', args, 60000);
      return textResult(
        appendSnapshot(
          `Typed ${args.text.length} chars${data.ref ? ` into ${data.ref}` : ''}${args.submit ? ' + Enter' : ''} on tabId=${data.tabId}`,
          data
        )
      );
    })
  );

  server.tool(
    'browser_press_key',
    'Press a keyboard key or shortcut combination (e.g. "Enter", "Escape", "Tab", "Control+a", "Shift+Tab").',
    {
      tabId: z.number().int().optional(),
      key: z.string().min(1).describe('Key name or combo, e.g. "Enter", "Control+a".'),
      modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional(),
      ...FOLLOWUP_SNAPSHOT_SCHEMA,
    },
    wrap(async (args) => {
      const timeout = Math.max(20000, (args.waitMs || 0) + 15000);
      const data = await bridgeClient.call('action.pressKey', args, timeout);
      return textResult(
        appendSnapshot(`Pressed "${data.key}" on tabId=${data.tabId}`, data)
      );
    })
  );

  server.tool(
    'browser_scroll',
    'Scroll the page or bring an @eN element into view.',
    {
      tabId: z.number().int().optional(),
      direction: z.enum(['down', 'up', 'left', 'right']).optional().default('down'),
      amount: z.number().int().min(1).max(10000).optional().default(500),
      ref: z.string().optional().describe('Optional element ref to scroll into view.'),
      x: z.number().optional(),
      y: z.number().optional(),
    },
    wrap(async (args) => {
      const data = await bridgeClient.call('action.scroll', args, 15000);
      return textResult(
        `Scrolled on tabId=${data.tabId} -> scroll=(${Math.round(data.scrollX || 0)}, ${Math.round(data.scrollY || 0)})`
      );
    })
  );

  server.tool(
    'browser_wait',
    'Wait for a fixed duration (ms), until text/selector appears, or until loading text/selector disappears (goneText / goneSelector).',
    {
      tabId: z.number().int().optional(),
      ms: z.number().int().min(0).max(30000).optional().describe('Fixed wait duration in milliseconds.'),
      text: z.string().optional().describe('Wait until document.body.innerText includes this text.'),
      selector: z.string().optional().describe('Wait until document.querySelector(selector) matches an element.'),
      goneText: z.string().optional().describe('Wait until document.body.innerText no longer includes this text (e.g. "正在查询").'),
      goneSelector: z.string().optional().describe('Wait until document.querySelector(selector) no longer matches (e.g. ".ant-spin").'),
      timeoutMs: z.number().int().min(100).max(60000).optional().default(10000),
    },
    wrap(async (args) => {
      if (args.ms === undefined && !args.text && !args.selector && !args.goneText && !args.goneSelector) {
        throw new Error('browser_wait requires at least one of ms, text, selector, goneText, or goneSelector.');
      }
      const timeout = Math.max(15000, (args.ms || 0) + (args.timeoutMs || 10000) + 5000);
      const data = await bridgeClient.call('action.wait', args, timeout);
      return textResult(`Wait completed (${data.reason}) on tabId=${data.tabId}`);
    })
  );

  server.tool(
    'browser_screenshot',
    'Capture a screenshot of the target tab (defaults to hiding the Pilot overlay for a clean capture).',
    {
      tabId: z.number().int().optional(),
      fullPage: z.boolean().optional().default(false),
      format: z.enum(['png', 'jpeg']).optional().default('png'),
      quality: z.number().int().min(10).max(100).optional().default(85),
      includeOverlay: z.boolean().optional().default(false),
    },
    wrap(async (args) => {
      const data = await bridgeClient.call('action.screenshot', args, 30000);
      const mimeType = data.mimeType || (args.format === 'jpeg' ? 'image/jpeg' : 'image/png');
      return {
        content: [
          {
            type: 'image',
            data: data.data,
            mimeType,
          },
          {
            type: 'text',
            text: `Screenshot captured from tabId=${data.tabId} (${mimeType}, fullPage=${Boolean(args.fullPage)})`,
          },
        ],
      };
    })
  );

  server.tool(
    'browser_eval',
    'Evaluate a JavaScript expression in the target page context via CDP Runtime.evaluate.',
    {
      tabId: z.number().int().optional(),
      expression: z.string().min(1).describe('JavaScript expression to evaluate in the page.'),
      awaitPromise: z.boolean().optional().default(true),
    },
    wrap(async (args) => {
      const data = await bridgeClient.call('action.eval', args, 30000);
      const rendered = typeof data.value === 'string'
        ? data.value
        : JSON.stringify(data.value, null, 2);
      return textResult(rendered ?? 'undefined');
    })
  );

  server.tool(
    'browser_batch',
    'Execute a sequence of browser actions (fill, click, type, press_key, scroll, wait, hover) in a single round-trip and return one final snapshot.',
    {
      tabId: z.number().int().optional(),
      steps: z
        .array(
          z.object({
            action: z.enum(['click', 'hover', 'fill', 'type', 'press_key', 'scroll', 'wait']),
            ref: z.string().optional(),
            x: z.number().optional(),
            y: z.number().optional(),
            value: z.string().optional(),
            text: z.string().optional(),
            key: z.string().optional(),
            modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional(),
            clear: z.boolean().optional(),
            submit: z.boolean().optional(),
            delayMs: z.number().int().min(0).max(500).optional(),
            button: z.enum(['left', 'right', 'middle']).optional(),
            clickCount: z.number().int().min(1).max(3).optional(),
            direction: z.enum(['down', 'up', 'left', 'right']).optional(),
            amount: z.number().int().min(1).max(10000).optional(),
            ms: z.number().int().min(0).max(30000).optional(),
            selector: z.string().optional(),
            goneText: z.string().optional(),
            goneSelector: z.string().optional(),
            timeoutMs: z.number().int().min(100).max(60000).optional(),
          })
        )
        .min(1)
        .max(20)
        .describe('Ordered list of actions to run sequentially in one round-trip.'),
      returnSnapshot: z.boolean().optional().default(true),
      diff: z.boolean().optional().default(false),
      waitMs: z.number().int().min(0).max(10000).optional(),
      snapshotFilter: z.string().optional(),
      maxElements: z.number().int().min(1).max(400).optional(),
    },
    wrap(async (args) => {
      const data = await bridgeClient.call('action.batch', args, 90000);
      const completedStr = (data.completed || []).join(' -> ');
      const header = data.failedError
        ? `Batch stopped on tabId=${data.tabId}: ${data.failedError}${completedStr ? ` (completed: ${completedStr})` : ''}`
        : `Batch completed (${(data.completed || []).length} steps) on tabId=${data.tabId}: ${completedStr}`;
      return {
        isError: Boolean(data.failedError),
        content: [{ type: 'text', text: appendSnapshot(header, data) }],
      };
    })
  );
}
