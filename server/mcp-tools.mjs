import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { buildSnapshot } from './snapshot-format.mjs';
import { formatErrorMessage } from './protocol.mjs';
import {
  buildIframeSnapshotExpr,
  buildResolveIframeRefExpr,
  buildScrollIframeRefExpr,
  buildWaitConditionExpr,
  formatIframeSnapshotSection,
  isIframeRef,
} from './iframe-helpers.mjs';

function isSelectAllKey(key, modifiers) {
  const rawKey = String(key || '').trim();
  const mods = Array.isArray(modifiers) ? modifiers : [];
  return (
    /^(meta|control)\+a$/i.test(rawKey) ||
    (rawKey.toLowerCase() === 'a' && (mods.includes('Meta') || mods.includes('Control')))
  );
}

async function resolveTargetTabId(bridgeClient, tabId) {
  if (Number.isInteger(tabId)) return tabId;
  try {
    const tabsData = await bridgeClient.call('tabs.list', {}, 5000);
    const tabs = Array.isArray(tabsData?.tabs) ? tabsData.tabs : [];
    const activePilot = tabsData?.activePilotTabId ?? tabsData?.activeCopilotTabId;
    const picked =
      tabs.find((t) => t.tabId === activePilot) ||
      tabs.find((t) => t.attached) ||
      tabs.find((t) => t.active);
    if (picked) return picked.tabId;
  } catch {}
  return undefined;
}

async function performSelectAll(bridgeClient, targetTabId) {
  const selectAllMod = process.platform === 'darwin' ? 4 : 2;
  try {
    await bridgeClient.call('debugger.cdp', {
      tabId: targetTabId,
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'rawKeyDown',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        modifiers: selectAllMod,
        commands: ['selectAll'],
      },
    }, 5000);
    await bridgeClient.call('debugger.cdp', {
      tabId: targetTabId,
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyUp',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        modifiers: selectAllMod,
      },
    }, 5000);
  } catch {}
  try {
    await bridgeClient.call('action.eval', {
      tabId: targetTabId,
      expression: '(() => { /* __bpSelectAll */ let el = document.activeElement; while (el && (el.tagName === "IFRAME" || el.tagName === "FRAME")) { try { const nx = el.contentDocument && el.contentDocument.activeElement; if (!nx) break; el = nx; } catch { break; } } if (!el) return false; if (typeof el.select === "function") el.select(); else if (typeof el.setSelectionRange === "function" && typeof el.value === "string") el.setSelectionRange(0, el.value.length); else if (el.isContentEditable) { const d = el.ownerDocument || document; const s = (d.defaultView || window).getSelection?.(); if (s) { const r = d.createRange(); r.selectNodeContents(el); s.removeAllRanges(); s.addRange(r); } } return true; })()',
    }, 3000);
  } catch {}
}

async function appendIframeSnapshotToText(bridgeClient, tabId, text, args = {}) {
  if (!text || !Number.isInteger(tabId)) return text;
  try {
    const ev = await bridgeClient.call('action.eval', {
      tabId,
      expression: buildIframeSnapshotExpr({
        filter: args.snapshotFilter ?? args.filter,
        interactiveOnly: args.interactiveOnly,
        maxElements: args.maxElements,
      }),
    }, 8000);
    const iframeData = ev?.value ?? ev?.result?.value ?? ev;
    return text + formatIframeSnapshotSection(iframeData);
  } catch {
    return text;
  }
}

async function appendSnapshotWithIframes(bridgeClient, summary, data, args = {}) {
  if (typeof data?.snapshotText === 'string' && data.snapshotText.length > 0) {
    const fullSnap = await appendIframeSnapshotToText(bridgeClient, data.tabId, data.snapshotText, args);
    return `${summary}\n\n[tabId=${data.tabId}]\n${fullSnap}`;
  }
  return summary;
}

async function resolveIframeTarget(bridgeClient, tabId, ref) {
  const targetTabId = await resolveTargetTabId(bridgeClient, tabId);
  if (!Number.isInteger(targetTabId)) {
    throw new Error(`No target tab found for iframe ref "${ref}".`);
  }
  const ev = await bridgeClient.call('action.eval', {
    tabId: targetTabId,
    expression: buildResolveIframeRefExpr(ref),
  }, 8000);
  const res = ev?.value ?? ev?.result?.value ?? ev;
  if (!res || !res.ok) {
    throw new Error(res?.error || `Failed to resolve iframe ref "${ref}".`);
  }
  return { tabId: targetTabId, x: res.x, y: res.y, label: res.label || '' };
}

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

export function registerBrowserPilotTools(server, bridgeClient, { auditHook = null } = {}) {
  if (auditHook && auditHook.mode !== 'off') {
    const origTool = server.tool.bind(server);
    server.tool = (name, description, schema, handler) =>
      origTool(name, description, schema, auditHook.wrap(name, handler));
  }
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
        await appendSnapshotWithIframes(
          bridgeClient,
          `Opened tabId=${data.tabId} (attached=${Boolean(data.attached)}): "${data.title || 'Loading'}" ${data.url}`,
          data,
          args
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
        await appendSnapshotWithIframes(
          bridgeClient,
          `Selected tabId=${data.tabId} (attached=${Boolean(data.attached)}): "${data.title || ''}" ${data.url || ''}`,
          data,
          args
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
      try {
        await bridgeClient.call('action.eval', {
          tabId,
          expression: '(() => { window.onbeforeunload = null; for (const f of document.querySelectorAll("iframe")) { try { if (f.contentWindow) f.contentWindow.onbeforeunload = null; } catch {} } return true; })()',
        }, 3000);
      } catch {}

      let targetTabId = tabId;
      if (!Number.isInteger(targetTabId)) {
        try {
          const tabsData = await bridgeClient.call('tabs.list', {}, 5000);
          const tabs = Array.isArray(tabsData?.tabs) ? tabsData.tabs : [];
          const activePilot = tabsData?.activePilotTabId ?? tabsData?.activeCopilotTabId;
          const picked =
            tabs.find((t) => t.tabId === activePilot) ||
            tabs.find((t) => t.attached) ||
            tabs.find((t) => t.active);
          if (picked) targetTabId = picked.tabId;
        } catch {}
      }

      if (Number.isInteger(targetTabId)) {
        try {
          await bridgeClient.call('debugger.cdp', { tabId: targetTabId, method: 'Page.enable', params: {} }, 3000);
        } catch {}
        let dialogAccepted = false;
        const tryAcceptDialog = () => {
          bridgeClient.call('debugger.cdp', {
            tabId: targetTabId,
            method: 'Page.handleJavaScriptDialog',
            params: { accept: true },
          }, 2500).then(() => { dialogAccepted = true; }).catch(() => {});
        };
        const dialogTimer1 = setTimeout(tryAcceptDialog, 60);
        const dialogTimer2 = setTimeout(tryAcceptDialog, 250);
        try {
          await bridgeClient.call('debugger.cdp', { tabId: targetTabId, method: 'Page.close', params: {} }, 4000);
        } catch {}
        clearTimeout(dialogTimer1);
        clearTimeout(dialogTimer2);
        await new Promise((r) => setTimeout(r, 300));
        try {
          const tabsAfter = await bridgeClient.call('tabs.list', {}, 4000);
          const stillOpen = (tabsAfter?.tabs || []).some((t) => t.tabId === targetTabId);
          if (!stillOpen) {
            return textResult(
              dialogAccepted
                ? `Closed tabId=${targetTabId} (auto-accepted beforeunload dialog)`
                : `Closed tabId=${targetTabId}`
            );
          }
        } catch {}
      }

      try {
        const data = await bridgeClient.call('tabs.close', { tabId }, 6000);
        return textResult(`Closed tabId=${data.closedTabId}`);
      } catch {
        try {
          await bridgeClient.call('tabs.release', { tabId }, 4000);
        } catch {}
        return textResult(
          `Could not auto-close tabId=${targetTabId ?? 'current'} due to browser dialog; released control cleanly.`
        );
      }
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
      let baseText = '';
      if (typeof data?.text === 'string') {
        baseText = `[tabId=${data.tabId}]\n${data.text}`;
      } else {
        const formatted = buildSnapshot(data?.axNodes || [], data?.meta || {}, args);
        baseText = `[tabId=${data?.tabId ?? ''}]\n${formatted.text}`;
      }
      const targetTabId = data?.tabId ?? args.tabId;
      baseText = await appendIframeSnapshotToText(bridgeClient, targetTabId, baseText, args);
      return textResult(baseText);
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
      let callArgs = args;
      let usedRef = null;
      if (isIframeRef(args.ref)) {
        const resolved = await resolveIframeTarget(bridgeClient, args.tabId, args.ref);
        usedRef = args.ref;
        callArgs = { ...args, tabId: resolved.tabId, ref: undefined, x: resolved.x, y: resolved.y };
      }
      const data = await bridgeClient.call('action.click', callArgs, 30000);
      return textResult(
        await appendSnapshotWithIframes(
          bridgeClient,
          `Clicked ${usedRef || data.ref || `(${Math.round(data.x)}, ${Math.round(data.y)})`}${data.label ? ` "${data.label}"` : ''} on tabId=${data.tabId}`,
          data,
          args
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
      let callArgs = args;
      let usedRef = null;
      if (isIframeRef(args.ref)) {
        const resolved = await resolveIframeTarget(bridgeClient, args.tabId, args.ref);
        usedRef = args.ref;
        callArgs = { ...args, tabId: resolved.tabId, ref: undefined, x: resolved.x, y: resolved.y };
      }
      const data = await bridgeClient.call('action.hover', callArgs, 30000);
      return textResult(
        `Hovered ${usedRef || data.ref || `(${Math.round(data.x)}, ${Math.round(data.y)})`} on tabId=${data.tabId}`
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
      if (isIframeRef(args.ref)) {
        const resolved = await resolveIframeTarget(bridgeClient, args.tabId, args.ref);
        await bridgeClient.call('action.click', { tabId: resolved.tabId, x: resolved.x, y: resolved.y, returnSnapshot: false }, 15000);
        if (args.clear !== false) {
          await performSelectAll(bridgeClient, resolved.tabId);
        }
        const data = args.clear !== false && args.value.length === 0
          ? await bridgeClient.call('action.pressKey', {
              tabId: resolved.tabId,
              key: 'Backspace',
              returnSnapshot: args.returnSnapshot,
              waitMs: args.waitMs,
              snapshotFilter: args.snapshotFilter,
              maxElements: args.maxElements,
              diff: args.diff,
            }, 30000)
          : await bridgeClient.call('action.type', {
              tabId: resolved.tabId,
              text: args.value,
              clear: false,
              submit: Boolean(args.submit),
              returnSnapshot: args.returnSnapshot,
              waitMs: args.waitMs,
              snapshotFilter: args.snapshotFilter,
              maxElements: args.maxElements,
              diff: args.diff,
            }, 60000);
        return textResult(
          await appendSnapshotWithIframes(
            bridgeClient,
            `Filled ${args.ref} (${args.value.length} chars${args.submit ? ', submitted' : ''}) on tabId=${data.tabId}`,
            data,
            args
          )
        );
      }
      const data = await bridgeClient.call('action.fill', args, 30000);
      return textResult(
        await appendSnapshotWithIframes(
          bridgeClient,
          `Filled ${data.ref} (${args.value.length} chars${args.submit ? ', submitted' : ''}) on tabId=${data.tabId}`,
          data,
          args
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
      if (isIframeRef(args.ref)) {
        const resolved = await resolveIframeTarget(bridgeClient, args.tabId, args.ref);
        await bridgeClient.call('action.click', { tabId: resolved.tabId, x: resolved.x, y: resolved.y, returnSnapshot: false }, 15000);
        if (args.clear) {
          await performSelectAll(bridgeClient, resolved.tabId);
        }
        const data = await bridgeClient.call('action.type', {
          ...args,
          tabId: resolved.tabId,
          ref: undefined,
          clear: false,
        }, 60000);
        return textResult(
          await appendSnapshotWithIframes(
            bridgeClient,
            `Typed ${args.text.length} chars into ${args.ref}${args.submit ? ' + Enter' : ''} on tabId=${data.tabId}`,
            data,
            args
          )
        );
      }
      const data = await bridgeClient.call('action.type', args, 60000);
      return textResult(
        await appendSnapshotWithIframes(
          bridgeClient,
          `Typed ${args.text.length} chars${data.ref ? ` into ${data.ref}` : ''}${args.submit ? ' + Enter' : ''} on tabId=${data.tabId}`,
          data,
          args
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
      const rawKey = String(args.key || '').trim();
      if (isSelectAllKey(rawKey, args.modifiers)) {
        const targetTabId = await resolveTargetTabId(bridgeClient, args.tabId);
        if (Number.isInteger(targetTabId)) {
          await performSelectAll(bridgeClient, targetTabId);
          let snapData = { tabId: targetTabId };
          if (args.returnSnapshot) {
            if (args.waitMs > 0) {
              await new Promise((r) => setTimeout(r, Math.min(10000, args.waitMs)));
            }
            try {
              const snap = await bridgeClient.call('page.snapshot', {
                tabId: targetTabId,
                diff: Boolean(args.diff),
                filter: args.snapshotFilter,
                maxElements: args.maxElements,
              }, 20000);
              const snapText = typeof snap?.text === 'string'
                ? snap.text
                : (Array.isArray(snap?.axNodes) ? buildSnapshot(snap.axNodes, snap.meta || {}, { filter: args.snapshotFilter, maxElements: args.maxElements }).text : null);
              if (snapText) snapData = { tabId: targetTabId, snapshotText: snapText };
            } catch {}
          }
          return textResult(
            await appendSnapshotWithIframes(bridgeClient, `Pressed "${rawKey}" on tabId=${targetTabId}`, snapData, args)
          );
        }
      }
      const timeout = Math.max(20000, (args.waitMs || 0) + 15000);
      const data = await bridgeClient.call('action.pressKey', args, timeout);
      return textResult(
        await appendSnapshotWithIframes(bridgeClient, `Pressed "${data.key}" on tabId=${data.tabId}`, data, args)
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
      if (isIframeRef(args.ref)) {
        const targetTabId = await resolveTargetTabId(bridgeClient, args.tabId);
        if (!Number.isInteger(targetTabId)) {
          throw new Error(`No target tab found for iframe ref "${args.ref}".`);
        }
        const ev = await bridgeClient.call('action.eval', {
          tabId: targetTabId,
          expression: buildScrollIframeRefExpr(args.ref),
        }, 8000);
        const res = ev?.value ?? ev?.result?.value ?? ev;
        if (!res || !res.ok) {
          throw new Error(res?.error || `Failed to scroll iframe ref "${args.ref}".`);
        }
        return textResult(
          `Scrolled on tabId=${targetTabId} -> scroll=(${Math.round(res.scrollX || 0)}, ${Math.round(res.scrollY || 0)})`
        );
      }
      try {
        const data = await bridgeClient.call('action.scroll', args, 5000);
        return textResult(
          `Scrolled on tabId=${data.tabId} -> scroll=(${Math.round(data.scrollX || 0)}, ${Math.round(data.scrollY || 0)})`
        );
      } catch (err) {
        if (args.ref) throw err;
        const dir = args.direction || 'down';
        const amt = Number(args.amount) || 500;
        const dx = dir === 'right' ? amt : (dir === 'left' ? -amt : 0);
        const dy = dir === 'down' ? amt : (dir === 'up' ? -amt : 0);
        const expr = `(() => {
          const px = ${args.x !== undefined ? Number(args.x) : 'Math.round(window.innerWidth / 2)'};
          const py = ${args.y !== undefined ? Number(args.y) : 'Math.round(window.innerHeight / 2)'};
          let doc = document, win = window, lx = px, ly = py;
          let el = doc.elementFromPoint(lx, ly);
          while (el && el.tagName === 'IFRAME') {
            try {
              const r = el.getBoundingClientRect();
              if (!el.contentDocument || !el.contentWindow) break;
              lx -= r.left; ly -= r.top;
              doc = el.contentDocument; win = el.contentWindow;
              el = doc.elementFromPoint(lx, ly);
            } catch { break; }
          }
          let cur = el;
          while (cur && cur !== doc.body && cur !== doc.documentElement) {
            const st = win.getComputedStyle(cur);
            if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && cur.scrollHeight > cur.clientHeight + 4) {
              cur.scrollBy(${dx}, ${dy});
              return { scrollX: cur.scrollLeft, scrollY: cur.scrollTop };
            }
            cur = cur.parentElement;
          }
          const se = doc.scrollingElement || doc.documentElement || doc.body;
          if (se) se.scrollBy(${dx}, ${dy});
          else win.scrollBy(${dx}, ${dy});
          return { scrollX: win.scrollX || (se ? se.scrollLeft : 0), scrollY: win.scrollY || (se ? se.scrollTop : 0) };
        })()`;
        const ev = await bridgeClient.call('action.eval', { tabId: args.tabId, expression: expr }, 5000);
        const pos = ev?.value ?? ev?.result?.value ?? ev ?? {};
        return textResult(
          `Scrolled on tabId=${args.tabId ?? 'current'} -> scroll=(${Math.round(pos.scrollX || 0)}, ${Math.round(pos.scrollY || 0)})`
        );
      }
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
      const hasCondition = Boolean(args.text || args.selector || args.goneText || args.goneSelector);
      if (args.ms === undefined && !hasCondition) {
        throw new Error('browser_wait requires at least one of ms, text, selector, goneText, or goneSelector.');
      }
      if (!hasCondition) {
        const timeout = Math.max(15000, (args.ms || 0) + (args.timeoutMs || 10000) + 5000);
        const data = await bridgeClient.call('action.wait', args, timeout);
        return textResult(`Wait completed (${data.reason}) on tabId=${data.tabId}`);
      }
      const targetTabId = await resolveTargetTabId(bridgeClient, args.tabId);
      const timeoutMs = Math.max(100, Number(args.timeoutMs) || 10000);
      const deadline = Date.now() + timeoutMs;
      const expr = buildWaitConditionExpr(args);
      while (Date.now() < deadline) {
        try {
          const ev = await bridgeClient.call('action.eval', { tabId: targetTabId, expression: expr }, 5000);
          const res = ev?.value ?? ev?.result?.value ?? ev;
          if (res?.invalidSelector) {
            throw new Error(res.error || 'Invalid CSS selector');
          }
          if (typeof res?.matched !== 'boolean') {
            const timeout = Math.max(15000, (args.ms || 0) + (args.timeoutMs || 10000) + 5000);
            const data = await bridgeClient.call('action.wait', args, timeout);
            return textResult(`Wait completed (${data.reason}) on tabId=${data.tabId}`);
          }
          if (res.matched) {
            await bridgeClient.call('action.wait', { tabId: targetTabId, ms: 0 }, 5000).catch(() => {});
            return textResult(`Wait completed (${res.reason || 'condition'}) on tabId=${targetTabId ?? 'current'}`);
          }
        } catch (err) {
          if (String(err?.message || '').startsWith('Invalid CSS selector')) throw err;
        }
        await new Promise((r) => setTimeout(r, 180));
      }
      const targetDesc = args.text
        ? `text "${args.text}"`
        : args.selector
          ? `selector "${args.selector}"`
          : args.goneText
            ? `goneText "${args.goneText}"`
            : `goneSelector "${args.goneSelector}"`;
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${targetDesc}`);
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
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const hasSpecial = steps.some((s) => isIframeRef(s?.ref) || (s?.action === 'press_key' && isSelectAllKey(s.key, s.modifiers)));
      if (!hasSpecial) {
        const data = await bridgeClient.call('action.batch', args, 90000);
        const completedStr = (data.completed || []).join(' -> ');
        const header = data.failedError
          ? `Batch stopped on tabId=${data.tabId}: ${data.failedError}${completedStr ? ` (completed: ${completedStr})` : ''}`
          : `Batch completed (${(data.completed || []).length} steps) on tabId=${data.tabId}: ${completedStr}`;
        return {
          isError: Boolean(data.failedError),
          content: [{ type: 'text', text: await appendSnapshotWithIframes(bridgeClient, header, data, args) }],
        };
      }

      const targetTabId = await resolveTargetTabId(bridgeClient, args.tabId);
      if (!Number.isInteger(targetTabId)) {
        const data = await bridgeClient.call('action.batch', args, 90000);
        const completedStr = (data.completed || []).join(' -> ');
        const header = data.failedError
          ? `Batch stopped on tabId=${data.tabId}: ${data.failedError}${completedStr ? ` (completed: ${completedStr})` : ''}`
          : `Batch completed (${(data.completed || []).length} steps) on tabId=${data.tabId}: ${completedStr}`;
        return {
          isError: Boolean(data.failedError),
          content: [{ type: 'text', text: await appendSnapshotWithIframes(bridgeClient, header, data, args) }],
        };
      }

      const completed = [];
      let failedError = null;
      let lastData = { tabId: targetTabId };
      let idx = 0;
      const isSpecialStep = (s) => isIframeRef(s?.ref) || (s?.action === 'press_key' && isSelectAllKey(s.key, s.modifiers));
      while (idx < steps.length) {
        const cur = steps[idx];
        if (cur?.action === 'press_key' && isSelectAllKey(cur.key, cur.modifiers)) {
          await performSelectAll(bridgeClient, targetTabId);
          completed.push(`#${idx + 1} press_key "${cur.key}"`);
          idx += 1;
          continue;
        }
        if (isIframeRef(cur?.ref)) {
          if (cur.action === 'scroll') {
            const ev = await bridgeClient.call('action.eval', {
              tabId: targetTabId,
              expression: buildScrollIframeRefExpr(cur.ref),
            }, 8000);
            const res = ev?.value ?? ev?.result?.value ?? ev;
            if (!res || !res.ok) {
              failedError = res?.error || `Failed to scroll iframe ref "${cur.ref}".`;
              break;
            }
            completed.push(`#${idx + 1} scroll ${cur.ref}`);
            idx += 1;
            continue;
          }
          const resolved = await resolveIframeTarget(bridgeClient, targetTabId, cur.ref);
          if (cur.action === 'hover') {
            await bridgeClient.call('action.hover', { tabId: targetTabId, x: resolved.x, y: resolved.y }, 15000);
            completed.push(`#${idx + 1} hover ${cur.ref}`);
          } else if (cur.action === 'click') {
            await bridgeClient.call('action.click', { tabId: targetTabId, x: resolved.x, y: resolved.y, button: cur.button, clickCount: cur.clickCount, returnSnapshot: false }, 15000);
            completed.push(`#${idx + 1} click ${cur.ref}`);
          } else if (cur.action === 'fill' || cur.action === 'type') {
            await bridgeClient.call('action.click', { tabId: targetTabId, x: resolved.x, y: resolved.y, returnSnapshot: false }, 15000);
            if ((cur.action === 'fill' && cur.clear !== false) || (cur.action === 'type' && cur.clear)) {
              await performSelectAll(bridgeClient, targetTabId);
            }
            const txt = String(cur.value ?? cur.text ?? '');
            if (cur.action === 'fill' && cur.clear !== false && txt.length === 0) {
              await bridgeClient.call('action.pressKey', { tabId: targetTabId, key: 'Backspace', returnSnapshot: false }, 15000);
            } else {
              await bridgeClient.call('action.type', { tabId: targetTabId, text: txt, delayMs: cur.delayMs || 0, clear: false, submit: Boolean(cur.submit), returnSnapshot: false }, 30000);
            }
            completed.push(`#${idx + 1} ${cur.action} ${cur.ref}`);
          } else {
            completed.push(`#${idx + 1} ${cur.action} ${cur.ref}`);
          }
          idx += 1;
          continue;
        }
        const chunk = [];
        const startIdx = idx;
        while (idx < steps.length && !isSpecialStep(steps[idx])) {
          chunk.push(steps[idx]);
          idx += 1;
        }
        const isLast = idx === steps.length;
        const chunkData = await bridgeClient.call('action.batch', {
          ...args,
          tabId: targetTabId,
          steps: chunk,
          returnSnapshot: isLast ? args.returnSnapshot : false,
        }, 90000);
        lastData = chunkData || lastData;
        const chunkCompleted = Array.isArray(chunkData?.completed) ? chunkData.completed : [];
        for (let k = 0; k < chunkCompleted.length; k += 1) {
          const renamed = String(chunkCompleted[k]).replace(/^#\d+/, `#${startIdx + k + 1}`);
          completed.push(renamed);
        }
        if (chunkData?.failedError) {
          failedError = chunkData.failedError;
          break;
        }
      }

      if (!failedError && args.returnSnapshot !== false && isSpecialStep(steps[steps.length - 1])) {
        if (args.waitMs > 0) {
          await new Promise((r) => setTimeout(r, Math.min(10000, args.waitMs)));
        }
        try {
          const snap = await bridgeClient.call('page.snapshot', {
            tabId: targetTabId,
            diff: Boolean(args.diff),
            filter: args.snapshotFilter,
            maxElements: args.maxElements,
          }, 20000);
          const snapText = typeof snap?.text === 'string'
            ? snap.text
            : (Array.isArray(snap?.axNodes) ? buildSnapshot(snap.axNodes, snap.meta || {}, { filter: args.snapshotFilter, maxElements: args.maxElements }).text : null);
          if (snapText) lastData = { ...lastData, snapshotText: snapText };
        } catch {}
      }

      const completedStr = completed.join(' -> ');
      const header = failedError
        ? `Batch stopped on tabId=${targetTabId}: ${failedError}${completedStr ? ` (completed: ${completedStr})` : ''}`
        : `Batch completed (${completed.length} steps) on tabId=${targetTabId}: ${completedStr}`;
      return {
        isError: Boolean(failedError),
        content: [{ type: 'text', text: await appendSnapshotWithIframes(bridgeClient, header, lastData, args) }],
      };
    })
  );

  server.tool(
    'browser_upload_file',
    'Attach a local file directly to an <input type="file"> element via CDP DOM.setFileInputFiles without opening the OS file picker dialog.',
    {
      tabId: z.number().int().optional(),
      selector: z.string().optional().default('input[type="file"]').describe('CSS selector for the file input element.'),
      index: z.number().int().min(0).optional().default(0).describe('0-based index when multiple file inputs match.'),
      filePath: z.string().min(1).describe('Absolute path to the local file to attach.'),
    },
    wrap(async ({ tabId, selector = 'input[type="file"]', index = 0, filePath }) => {
      const absPath = path.resolve(filePath);
      if (!fs.existsSync(absPath)) {
        throw new Error(`File does not exist: ${absPath}`);
      }
      const stat = fs.statSync(absPath);
      let targetTabId = tabId;
      if (!Number.isInteger(targetTabId)) {
        const tabsData = await bridgeClient.call('tabs.list', {});
        const tabs = Array.isArray(tabsData?.tabs) ? tabsData.tabs : [];
        const activePilot = tabsData?.activePilotTabId ?? tabsData?.activeCopilotTabId;
        const picked =
          tabs.find((t) => t.tabId === activePilot) ||
          tabs.find((t) => t.attached) ||
          tabs.find((t) => t.active);
        if (!picked) {
          throw new Error('No attached or active browser tab found; pass tabId explicitly.');
        }
        targetTabId = picked.tabId;
      }
      const docRes = await bridgeClient.call('debugger.cdp', {
        tabId: targetTabId,
        method: 'DOM.getDocument',
        params: { depth: -1, pierce: true },
      }, 15000);
      const rootNodeId = docRes?.result?.root?.nodeId ?? docRes?.root?.nodeId;
      if (!rootNodeId) {
        throw new Error('Failed to resolve DOM root nodeId.');
      }
      const collectDocumentNodeIds = (node, out = [], seen = new Set()) => {
        if (!node || typeof node !== 'object') return out;
        if ((node.nodeType === 9 || node.nodeType === 11) && Number.isInteger(node.nodeId) && !seen.has(node.nodeId)) {
          seen.add(node.nodeId);
          out.push(node.nodeId);
        }
        if (node.contentDocument) collectDocumentNodeIds(node.contentDocument, out, seen);
        if (Array.isArray(node.shadowRoots)) {
          for (const sr of node.shadowRoots) collectDocumentNodeIds(sr, out, seen);
        }
        if (Array.isArray(node.children)) {
          for (const ch of node.children) collectDocumentNodeIds(ch, out, seen);
        }
        return out;
      };
      const rootObj = docRes?.result?.root ?? docRes?.root;
      const docIds = collectDocumentNodeIds(rootObj);
      if (!docIds.length) docIds.push(rootNodeId);
      const nodeIds = [];
      const seenNodes = new Set();
      for (const dId of docIds) {
        try {
          const qRes = await bridgeClient.call('debugger.cdp', {
            tabId: targetTabId,
            method: 'DOM.querySelectorAll',
            params: { nodeId: dId, selector },
          }, 15000);
          for (const nid of (qRes?.result?.nodeIds ?? qRes?.nodeIds ?? [])) {
            if (!seenNodes.has(nid)) {
              seenNodes.add(nid);
              nodeIds.push(nid);
            }
          }
        } catch {}
      }
      if (!Array.isArray(nodeIds) || nodeIds.length <= index) {
        throw new Error(`No <input type="file"> matched selector="${selector}" at index=${index} (found ${nodeIds?.length || 0}).`);
      }
      await bridgeClient.call('debugger.cdp', {
        tabId: targetTabId,
        method: 'DOM.setFileInputFiles',
        params: { nodeId: nodeIds[index], files: [absPath] },
      }, 30000);
      return textResult(
        `Attached file ${path.basename(absPath)} (${stat.size} bytes) to ${selector}[${index}] on tabId=${targetTabId}`
      );
    })
  );
}
