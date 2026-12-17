import {
  applyTabFaviconBadge,
  cleanupOverlayForTab,
  clearFaviconCache,
  clearIdleTimer,
  clearNetworkState,
  clearTabDetaching,
  clearTabLease,
  detachAll,
  detachClientTabs,
  detachTab,
  ensureAttached,
  getAttachedTabIds,
  handleDebuggerEvent,
  isPilotFaviconUrl,
  isTabDetaching,
  markTabDetaching,
  registerOverlayPort,
  sendCdp,
  sendOverlayMessage,
  sweepIdleTabs,
  updateBadge,
} from './debugger-manager.js';
import {
  closeTab,
  inspectTabOverlay,
  listTabs,
  openTab,
  selectTab,
} from './tab-manager.js';
import { captureSnapshot } from './snapshot-engine.js';
import {
  batchAction,
  clickAction,
  evalAction,
  fillAction,
  hoverAction,
  pressKeyAction,
  screenshotAction,
  scrollAction,
  typeAction,
  waitAction,
} from './action-executor.js';

const KEEPALIVE_ALARM = 'pilot-keepalive';
const DEFAULT_SETTINGS = {
  port: 19222,
  token: '',
  autoGroup: true,
};

let ws = null;
let connecting = false;
let backoffMs = 1000;
let reconnectTimer = null;

async function readBundledLocalConfig() {
  try {
    const res = await fetch(chrome.runtime.getURL('config.local.json'));
    if (!res.ok) return null;
    const data = await res.json();
    const port = Number(data?.port);
    const token = typeof data?.token === 'string' ? data.token.trim() : '';
    if (!token) return null;
    return {
      port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_SETTINGS.port,
      token,
    };
  } catch {
    return null;
  }
}

async function getSettings() {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  if (settings.token && settings.token.trim()) {
    return settings;
  }
  const bundled = await readBundledLocalConfig();
  if (bundled) {
    const merged = {
      ...settings,
      port: bundled.port,
      token: bundled.token,
    };
    await chrome.storage.local.set({ port: merged.port, token: merged.token });
    return merged;
  }
  return settings;
}

async function setWsStatus(wsStatus, lastError = '') {
  await chrome.storage.session.set({ wsStatus, lastError });
  await updateBadge();
}

async function dispatchRpc(method, params) {
  switch (method) {
    case 'tabs.list':
      return await listTabs(params);
    case 'tabs.open':
      return await openTab(params);
    case 'tabs.select':
      return await selectTab(params);
    case 'tabs.close':
      return await closeTab(params);
    case 'tabs.inspectOverlay':
      return await inspectTabOverlay(params);
    case 'extension.reload':
      setTimeout(() => {
        chrome.runtime.reload();
      }, 60);
      return { reloading: true };
    case 'tabs.release': {
      const clientId = params?._clientId || '';
      if (Number.isInteger(params?.tabId)) {
        await detachTab(params.tabId, { clientId, force: Boolean(params.force) });
        return { released: true, tabId: params.tabId };
      }
      if (clientId) {
        const { releasedTabIds } = await detachClientTabs(clientId);
        return { released: true, tabId: null, releasedTabIds };
      }
      await detachAll();
      return { released: true, tabId: null };
    }
    case 'page.snapshot':
      return await captureSnapshot(params);
    case 'action.click':
      return await clickAction(params);
    case 'action.hover':
      return await hoverAction(params);
    case 'action.fill':
      return await fillAction(params);
    case 'action.type':
      return await typeAction(params);
    case 'action.pressKey':
      return await pressKeyAction(params);
    case 'action.scroll':
      return await scrollAction(params);
    case 'action.wait':
      return await waitAction(params);
    case 'action.screenshot':
      return await screenshotAction(params);
    case 'action.eval':
      return await evalAction(params);
    case 'action.batch':
      return await batchAction(params);
    case 'debugger.javascriptDialog': {
      const targetTabId = params?.tabId;
      const attachedIds = await getAttachedTabIds();
      if (!attachedIds.has(targetTabId)) {
        try {
          await chrome.debugger.attach({ tabId: targetTabId }, '1.3');
        } catch (err) {
          if (!String(err?.message || err).includes('Another debugger is already attached')) throw err;
        }
      }
      await sendCdp(targetTabId, 'Page.handleJavaScriptDialog', {
        accept: Boolean(params?.accept),
      });
      return { handled: true, tabId: targetTabId };
    }
    case 'debugger.cdp': {
      const targetTabId = params?.tabId;
      const attachedIds = await getAttachedTabIds();
      if (!attachedIds.has(targetTabId)) {
        try {
          await chrome.debugger.attach({ tabId: targetTabId }, '1.3');
        } catch (err) {
          if (!String(err?.message || err).includes('Another debugger is already attached')) throw err;
        }
      }
      const cdpResult = await sendCdp(targetTabId, params?.method, params?.params || {});
      return { result: cdpResult };
    }
    default:
      throw new Error(`Unknown RPC method: ${method}`);
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = backoffMs;
  backoffMs = Math.min(5000, backoffMs * 2);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureConnected();
  }, delay);
}

async function ensureConnected(forceReconnect = false) {
  if (forceReconnect && ws) {
    try {
      ws.close(1000, 'Reconnecting with updated settings');
    } catch {
      // Ignore
    }
    ws = null;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (connecting) return;

  connecting = true;
  let port = DEFAULT_SETTINGS.port;
  try {
    const settings = await getSettings();
    port = settings.port;
    const token = settings.token;
    if (!token || !token.trim()) {
      connecting = false;
      await setWsStatus('disconnected', '请先在扩展弹窗中填入 Token');
      return;
    }

    await setWsStatus('connecting', '');

    const wsUrl = `ws://127.0.0.1:${port}/extension?token=${encodeURIComponent(token.trim())}`;
    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.addEventListener('open', async () => {
      if (ws !== socket) return;
      connecting = false;
      backoffMs = 1000;
      await setWsStatus('connected', '');
      const manifest = chrome.runtime.getManifest();
      socket.send(
        JSON.stringify({
          type: 'hello',
          browser: navigator.userAgent.includes('Edg/') ? 'msedge' : 'chrome',
          extensionVersion: manifest.version,
        })
      );
    });

    socket.addEventListener('message', async (event) => {
      if (ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ping') {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
        return;
      }

      if (msg.type === 'request' && msg.id) {
        try {
          const result = await dispatchRpc(msg.method, msg.params || {});
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
          }
        } catch (err) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(
              JSON.stringify({
                type: 'response',
                id: msg.id,
                ok: false,
                error: err?.message || String(err),
              })
            );
          }
        }
      }
    });

    socket.addEventListener('close', async (event) => {
      if (ws !== socket) return;
      connecting = false;
      ws = null;
      const authFailed = event.code === 1008 || event.code === 4001;
      await setWsStatus(
        authFailed ? 'auth_error' : 'disconnected',
        authFailed
          ? 'Token 校验失败，请运行 npm run setup 或检查高级设置'
          : `等待 AI 客户端启动（127.0.0.1:${port}）：请打开或重启 Antigravity / dsh；首次安装请先运行 npm run setup`
      );
      scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      if (ws !== socket) return;
      connecting = false;
    });
  } catch (err) {
    connecting = false;
    await setWsStatus('disconnected', err?.message || String(err));
    scheduleReconnect();
  }
}

async function ensureKeepaliveAlarm() {
  const existing = await chrome.alarms.get(KEEPALIVE_ALARM);
  if (!existing) {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  }
}

// Top-level synchronous event listener registration (MV3 requirement)
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    const current = await chrome.storage.local.get(null);
    await chrome.storage.local.set({ ...DEFAULT_SETTINGS, ...current });
  }
  await ensureKeepaliveAlarm();
  await ensureConnected();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureKeepaliveAlarm();
  await ensureConnected();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    await sweepIdleTabs();
    await ensureConnected();
  }
});

function extractBasePath(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl || '';
  }
}

function extractOrigin(rawUrl) {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '';
  }
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  clearIdleTimer(tabId);
  clearNetworkState(tabId);
  clearFaviconCache(tabId);
  await clearTabLease(tabId);
  await chrome.storage.session.remove([`refs_${tabId}`, `snap_${tabId}`, `baseUrl_${tabId}`, `lastActivity_${tabId}`]);
  await updateBadge();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    clearNetworkState(tabId);
    const nextBase = extractBasePath(changeInfo.url || tab?.url || '');
    const key = `baseUrl_${tabId}`;
    const stored = await chrome.storage.session.get(key);
    if (stored[key] && nextBase && stored[key] !== nextBase && extractOrigin(stored[key]) !== extractOrigin(nextBase)) {
      clearFaviconCache(tabId);
    }
    await chrome.storage.session.remove([`refs_${tabId}`, `snap_${tabId}`]);
    if (nextBase) {
      await chrome.storage.session.set({ [key]: nextBase });
    }
  } else if (changeInfo.url) {
    // SPA history.pushState / replaceState without status='loading'
    const nextBase = extractBasePath(changeInfo.url);
    const key = `baseUrl_${tabId}`;
    const stored = await chrome.storage.session.get(key);
    if (stored[key] && nextBase && stored[key] !== nextBase) {
      await chrome.storage.session.remove([`refs_${tabId}`, `snap_${tabId}`]);
      await chrome.storage.session.set({ [key]: nextBase });
    }
  } else if (changeInfo.status === 'complete' || (changeInfo.favIconUrl && !isPilotFaviconUrl(changeInfo.favIconUrl))) {
    const attached = await getAttachedTabIds();
    if (attached.has(tabId)) {
      if (changeInfo.status === 'complete') {
        sendOverlayMessage(tabId, { action: 'showFrame' }).catch(() => {});
      }
      applyTabFaviconBadge(tabId, changeInfo.favIconUrl || tab?.favIconUrl).catch(() => {});
    }
  }
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  handleDebuggerEvent(source, method, params);
});

chrome.debugger.onDetach.addListener(async (source) => {
  if (Number.isInteger(source?.tabId)) {
    markTabDetaching(source.tabId);
    try {
      clearIdleTimer(source.tabId);
      clearNetworkState(source.tabId);
      await clearTabLease(source.tabId);
      await chrome.storage.session.remove([`refs_${source.tabId}`, `snap_${source.tabId}`, `baseUrl_${source.tabId}`, `lastActivity_${source.tabId}`]);
      await cleanupOverlayForTab(source.tabId);
    } finally {
      clearTabDetaching(source.tabId);
    }
  }
  await updateBadge();
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'browser-pilot-overlay' && Number.isInteger(port.sender?.tab?.id)) {
    registerOverlayPort(port.sender.tab.id, port);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === 'IS_TAB_ATTACHED') {
        const tabId = _sender?.tab?.id;
        const attachedSet = await getAttachedTabIds();
        sendResponse({
          ok: true,
          attached: Number.isInteger(tabId) && attachedSet.has(tabId) && !isTabDetaching(tabId),
        });
        return;
      }

      if (message?.type === 'GET_STATUS') {
        const settings = await getSettings();
        const session = await chrome.storage.session.get(['wsStatus', 'lastError', 'activeTabId']);
        const attachedSet = await getAttachedTabIds();
        const attachedTabs = [];
        for (const tabId of attachedSet) {
          try {
            const tab = await chrome.tabs.get(tabId);
            attachedTabs.push({ tabId, title: tab.title || 'Untitled', url: tab.url || '' });
          } catch {
            // Tab closed
          }
        }
        sendResponse({
          ok: true,
          version: chrome.runtime.getManifest().version,
          paired: Boolean(settings.token && settings.token.trim()),
          settings,
          wsStatus: session.wsStatus || 'disconnected',
          lastError: session.lastError || '',
          activeTabId: session.activeTabId || null,
          attachedTabs,
        });
        return;
      }

      if (message?.type === 'SAVE_AUTO_GROUP') {
        await chrome.storage.local.set({ autoGroup: Boolean(message.autoGroup) });
        sendResponse({ ok: true });
        return;
      }

      if (message?.type === 'FOCUS_TAB') {
        if (Number.isInteger(message.tabId)) {
          const tab = await chrome.tabs.get(message.tabId);
          await chrome.tabs.update(message.tabId, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        sendResponse({ ok: true });
        return;
      }

      if (message?.type === 'SAVE_SETTINGS') {
        const nextPort = Math.max(1, Math.min(65535, Number(message.port) || 19222));
        const nextToken = String(message.token || '').trim();
        const nextAutoGroup = Boolean(message.autoGroup);
        await chrome.storage.local.set({
          port: nextPort,
          token: nextToken,
          autoGroup: nextAutoGroup,
        });
        await ensureKeepaliveAlarm();
        await ensureConnected(true);
        sendResponse({ ok: true });
        return;
      }

      if (message?.type === 'RECONNECT') {
        await ensureKeepaliveAlarm();
        await ensureConnected(true);
        sendResponse({ ok: true });
        return;
      }

      if (message?.type === 'DETACH_TAB') {
        await detachTab(message.tabId);
        sendResponse({ ok: true });
        return;
      }

      if (message?.type === 'DETACH_ALL') {
        await detachAll();
        sendResponse({ ok: true });
        return;
      }

      sendResponse({ ok: false, error: 'Unknown message type' });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});

// Attempt initial connection when SW boots
ensureKeepaliveAlarm();
ensureConnected();
