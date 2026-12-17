export const DEFAULT_IDLE_RELEASE_MS = 30000;
const NETWORK_INFLIGHT_STALE_MS = 15000;
const ACTIVITY_STORAGE_THROTTLE_MS = 3000;
const FAVICON_MARKER = 'browser-pilot-favicon';
const LEGACY_FAVICON_MARKER = 'browser-copilot-favicon';
const idleTimers = new Map();
const lastActivityWriteAt = new Map(); // tabId -> timestamp
const networkState = new Map(); // tabId -> { inFlight: Map<string, number>, lastActivityAt: number }
const overlayPorts = new Map(); // tabId -> Set<chrome.runtime.Port>
const originalFaviconCache = new Map(); // tabId -> dataUrl
const tabSessionEpoch = new Map(); // tabId -> number
const detachingTabs = new Set(); // tabId
const attachingPromises = new Map(); // tabId -> Promise

export function markTabDetaching(tabId) {
  if (!Number.isInteger(tabId)) return;
  detachingTabs.add(tabId);
  tabSessionEpoch.set(tabId, (tabSessionEpoch.get(tabId) || 0) + 1);
}

export function clearTabDetaching(tabId) {
  if (!Number.isInteger(tabId)) return;
  detachingTabs.delete(tabId);
}

export function isTabDetaching(tabId) {
  return Number.isInteger(tabId) && detachingTabs.has(tabId);
}

export async function getTabLease(tabId) {
  if (!Number.isInteger(tabId)) return null;
  const key = `lease_${tabId}`;
  const stored = await chrome.storage.session.get(key);
  return stored[key] || null;
}

export async function assertTabLeaseAvailable(tabId, clientId) {
  if (!Number.isInteger(tabId) || !clientId) return;
  const attached = await getAttachedTabIds();
  if (!attached.has(tabId)) return;
  const lease = await getTabLease(tabId);
  if (lease?.clientId && lease.clientId !== clientId) {
    throw new Error(
      `Tab ${tabId} is currently controlled by another session (${lease.clientId}). Open a new tab with browser_open_tab or wait until it is released.`
    );
  }
}

export async function clearTabLease(tabId) {
  if (!Number.isInteger(tabId)) return;
  const leaseKey = `lease_${tabId}`;
  const stored = await chrome.storage.session.get([leaseKey, 'activeTabId']);
  const lease = stored[leaseKey];
  const keysToRemove = [leaseKey];
  if (stored.activeTabId === tabId) {
    keysToRemove.push('activeTabId');
  }
  if (lease?.clientId) {
    const clientKey = `activeTab_${lease.clientId}`;
    const clientStored = await chrome.storage.session.get(clientKey);
    if (clientStored[clientKey] === tabId) {
      keysToRemove.push(clientKey);
    }
  }
  await chrome.storage.session.remove(keysToRemove);
}

export function isPilotFaviconUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('data:image/svg+xml')) {
    return false;
  }
  try {
    const decoded = decodeURIComponent(url);
    return (
      url.includes(FAVICON_MARKER) ||
      decoded.includes(FAVICON_MARKER) ||
      url.includes(LEGACY_FAVICON_MARKER) ||
      decoded.includes(LEGACY_FAVICON_MARKER)
    );
  } catch {
    return false;
  }
}

export function clearFaviconCache(tabId) {
  originalFaviconCache.delete(tabId);
  tabSessionEpoch.delete(tabId);
  detachingTabs.delete(tabId);
  lastActivityWriteAt.delete(tabId);
}

export function registerOverlayPort(tabId, port) {
  if (!Number.isInteger(tabId) || !port) return;
  let set = overlayPorts.get(tabId);
  if (!set) {
    set = new Set();
    overlayPorts.set(tabId, set);
  }
  set.add(port);
  port.onDisconnect.addListener(() => {
    const current = overlayPorts.get(tabId);
    if (!current) return;
    current.delete(port);
    if (current.size === 0) {
      overlayPorts.delete(tabId);
    }
  });
}

export function disconnectOverlayPorts(tabId) {
  const set = overlayPorts.get(tabId);
  if (!set) return;
  overlayPorts.delete(tabId);
  for (const port of set) {
    try {
      port.disconnect();
    } catch {
      // Ignore
    }
  }
}

function withTimeout(promise, ms, fallbackValue) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), ms);
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer);
    }),
    timeout,
  ]);
}

async function forceCleanupOverlayDom(tabId) {
  try {
    await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          for (const el of document.querySelectorAll('#__browser-pilot-root__, #__browser-copilot-root__')) {
            el.remove();
          }
          const marker = 'browser-pilot-favicon';
          const legacyMarker = 'browser-copilot-favicon';
          const isBadgeHref = (href) => {
            if (typeof href !== 'string' || !href.startsWith('data:image/svg+xml')) return false;
            try {
              const decoded = decodeURIComponent(href);
              return (
                href.includes(marker) ||
                decoded.includes(marker) ||
                href.includes(legacyMarker) ||
                decoded.includes(legacyMarker)
              );
            } catch {
              return false;
            }
          };
          const pending = [];
          const seen = new Set();
          for (const link of document.querySelectorAll('link[data-bc-badge="1"], link[rel~="icon"], link[rel="shortcut icon"]')) {
            if (seen.has(link)) continue;
            seen.add(link);
            const cur = link.getAttribute('href') || '';
            if (link.dataset.bcBadge !== '1' && !isBadgeHref(cur)) continue;
            const created =
              link.dataset.bcCreated === '1' ||
              (!link.dataset.bcOrigHref && link.dataset.bcNoOrigHref !== '1' && isBadgeHref(cur));
            const origRel = link.dataset.bcOrigRel || link.getAttribute('rel') || 'icon';
            pending.push({ link, origRel, created });
            link.rel = 'apple-touch-icon';
            if (!created) {
              if (link.dataset.bcNoOrigHref === '1') {
                link.removeAttribute('href');
              } else if (typeof link.dataset.bcOrigHref === 'string') {
                link.href = link.dataset.bcOrigHref;
              }
              if (link.dataset.bcNoOrigType === '1') {
                link.removeAttribute('type');
              } else if (typeof link.dataset.bcOrigType === 'string') {
                link.type = link.dataset.bcOrigType;
              }
            }
            delete link.dataset.bcBadge;
            delete link.dataset.bcCreated;
            delete link.dataset.bcOrigHref;
            delete link.dataset.bcNoOrigHref;
            delete link.dataset.bcOrigType;
            delete link.dataset.bcNoOrigType;
            delete link.dataset.bcOrigRel;
          }
          if (pending.length > 0) {
            return new Promise((resolve) => {
              setTimeout(() => {
                for (const item of pending) {
                  if (item.created || isBadgeHref(item.link.getAttribute('href'))) {
                    item.link.remove();
                  } else if (item.link.rel === 'apple-touch-icon') {
                    item.link.rel = item.origRel;
                  }
                }
                resolve();
              }, 0);
            });
          }
        },
      }),
      2000,
      null
    );
  } catch {
    // Tab may already be closed or restricted
  }
}

export async function cleanupOverlayForTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  let cleaned = false;
  try {
    const res = await withTimeout(
      chrome.tabs.sendMessage(tabId, {
        channel: 'browser-pilot-overlay',
        action: 'cleanup',
      }),
      1500,
      null
    );
    cleaned = Boolean(res?.ok);
  } catch {
    cleaned = false;
  }
  disconnectOverlayPorts(tabId);
  if (!cleaned) {
    await forceCleanupOverlayDom(tabId);
  }
}

export function clearNetworkState(tabId) {
  networkState.delete(tabId);
}

export function handleDebuggerEvent(source, method, params) {
  const tabId = source?.tabId;
  if (!Number.isInteger(tabId)) return;

  if (method === 'Network.requestWillBeSent') {
    const type = params?.type;
    if ((type === 'XHR' || type === 'Fetch') && params?.requestId) {
      let entry = networkState.get(tabId);
      if (!entry) {
        entry = { inFlight: new Map(), lastActivityAt: Date.now() };
        networkState.set(tabId, entry);
      }
      const now = Date.now();
      entry.inFlight.set(params.requestId, now);
      entry.lastActivityAt = now;
    }
  } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
    const entry = networkState.get(tabId);
    if (entry && params?.requestId) {
      entry.inFlight.delete(params.requestId);
      entry.lastActivityAt = Date.now();
    }
  }
}

export function isTabNetworkIdle(tabId, quietMs = 250) {
  const entry = networkState.get(tabId);
  if (!entry) return true;
  const now = Date.now();
  for (const [reqId, startedAt] of entry.inFlight.entries()) {
    if (now - startedAt >= NETWORK_INFLIGHT_STALE_MS) {
      entry.inFlight.delete(reqId);
    }
  }
  if (entry.inFlight.size > 0) return false;
  return now - entry.lastActivityAt >= quietMs;
}

const RESTRICTED_PREFIXES = [
  'chrome://',
  'edge://',
  'about:',
  'devtools://',
  'chrome-extension://',
  'extension://',
  'view-source:',
  'data:',
];

const RESTRICTED_HOSTS = [
  'chromewebstore.google.com',
  'chrome.google.com/webstore',
  'microsoftedge.microsoft.com/addons',
];

export function isAttachableUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const lower = url.toLowerCase();
  for (const prefix of RESTRICTED_PREFIXES) {
    if (lower.startsWith(prefix)) return false;
  }
  for (const host of RESTRICTED_HOSTS) {
    if (lower.includes(host)) return false;
  }
  return true;
}

export async function getAttachedTabIds() {
  const targets = await chrome.debugger.getTargets();
  const set = new Set();
  for (const target of targets) {
    if (target.attached && Number.isInteger(target.tabId)) {
      set.add(target.tabId);
    }
  }
  return set;
}

function iconSet(prefix) {
  return {
    16: `../icons/${prefix}-16.png`,
    32: `../icons/${prefix}-32.png`,
    48: `../icons/${prefix}-48.png`,
    128: `../icons/${prefix}-128.png`,
  };
}

export async function updateBadge() {
  const { wsStatus = 'disconnected' } = await chrome.storage.session.get('wsStatus');
  if (wsStatus === 'auth_error') {
    await chrome.action.setIcon({ path: iconSet('icon') });
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    }
    await chrome.action.setTitle({ title: 'Browser Pilot · Token 校验失败' });
    return;
  }
  if (wsStatus !== 'connected') {
    await chrome.action.setIcon({ path: iconSet('icon') });
    await chrome.action.setBadgeText({ text: '' });
    await chrome.action.setTitle({ title: 'Browser Pilot · 等待 AI 客户端连接' });
    return;
  }
  const attached = await getAttachedTabIds();
  await chrome.action.setBadgeText({ text: '' });
  if (attached.size > 0) {
    await chrome.action.setIcon({ path: iconSet('icon-active') });
    await chrome.action.setTitle({
      title: `Browser Pilot · 正在接管 ${attached.size} 个标签页`,
    });
  } else {
    await chrome.action.setIcon({ path: iconSet('icon-on') });
    await chrome.action.setTitle({ title: 'Browser Pilot · 已连接（待命）' });
  }
}

export function clearIdleTimer(tabId) {
  const existing = idleTimers.get(tabId);
  if (existing) {
    clearTimeout(existing);
    idleTimers.delete(tabId);
  }
}

export async function touchTabActivity(tabId, idleReleaseMs = DEFAULT_IDLE_RELEASE_MS) {
  if (!Number.isInteger(tabId)) return;
  const now = Date.now();
  const lastWrite = lastActivityWriteAt.get(tabId) || 0;
  if (now - lastWrite >= ACTIVITY_STORAGE_THROTTLE_MS) {
    lastActivityWriteAt.set(tabId, now);
    await chrome.storage.session.set({ [`lastActivity_${tabId}`]: now });
  }
  clearIdleTimer(tabId);
  const timer = setTimeout(() => {
    idleTimers.delete(tabId);
    detachTab(tabId).catch(() => {});
  }, idleReleaseMs);
  idleTimers.set(tabId, timer);
}

export async function sweepIdleTabs(idleReleaseMs = DEFAULT_IDLE_RELEASE_MS) {
  const attached = await getAttachedTabIds();
  if (attached.size === 0) return;
  const now = Date.now();
  const keys = Array.from(attached).map((id) => `lastActivity_${id}`);
  const stored = await chrome.storage.session.get(keys);
  for (const tabId of attached) {
    const last = stored[`lastActivity_${tabId}`];
    if (typeof last === 'number' && now - last >= idleReleaseMs) {
      await detachTab(tabId);
    }
  }
}

export async function sendCdp(tabId, method, params = {}) {
  await touchTabActivity(tabId);
  return await chrome.debugger.sendCommand({ tabId }, method, params);
}

function escapeXmlAttr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function composeActiveFaviconHref(originalDataUrl) {
  const pointerPath =
    'M3.04536 4.45259C2.7582 3.60299 3.60299 2.7582 4.45259 3.04536L14.1828 6.33403C15.1637 6.66558 15.0872 8.08006 14.0715 8.39045L10.2994 9.54319C9.93919 9.65327 9.65327 9.93919 9.54319 10.2994L8.39046 14.0715C8.08007 15.0872 6.66558 15.1637 6.33404 14.1828L3.04536 4.45259Z';
  const bg = originalDataUrl
    ? `<image href="${escapeXmlAttr(originalDataUrl)}" width="32" height="32" opacity="0.34" />`
    : '';
  const cursor = `<path d="${pointerPath}" fill="#0ea5e9" stroke="#ffffff" stroke-width="2" stroke-linejoin="round" paint-order="stroke fill" transform="translate(-1 -1) scale(2.05)" />`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><metadata>browser-pilot-favicon</metadata>${bg}${cursor}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

async function fetchFaviconDataUrl(favIconUrl) {
  if (!favIconUrl || typeof favIconUrl !== 'string' || isPilotFaviconUrl(favIconUrl)) return null;
  if (favIconUrl.startsWith('data:')) {
    return favIconUrl.length <= 256 * 1024 ? favIconUrl : null;
  }
  if (!favIconUrl.startsWith('http://') && !favIconUrl.startsWith('https://')) {
    return null;
  }
  try {
    const res = await fetch(favIconUrl, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > 256 * 1024) return null;
    const contentType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) {
      bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    }
    return `data:${contentType};base64,${btoa(bin)}`;
  } catch {
    return null;
  }
}

export async function applyTabFaviconBadge(tabId, favIconUrl) {
  if (detachingTabs.has(tabId)) return;
  const myEpoch = tabSessionEpoch.get(tabId) || 0;
  let originalDataUrl = null;
  if (favIconUrl && !isPilotFaviconUrl(favIconUrl)) {
    originalDataUrl = await fetchFaviconDataUrl(favIconUrl);
    if (originalDataUrl) {
      originalFaviconCache.set(tabId, originalDataUrl);
    }
  }
  if (!originalDataUrl) {
    originalDataUrl = originalFaviconCache.get(tabId) || null;
  }
  if (!originalDataUrl) {
    // Pages with no real favicon (e.g. file:// or 404 /favicon.ico) cannot be reset by Blink once replaced
    return;
  }
  if (detachingTabs.has(tabId) || (tabSessionEpoch.get(tabId) || 0) !== myEpoch) {
    return;
  }
  const attached = await getAttachedTabIds();
  if (!attached.has(tabId) || detachingTabs.has(tabId) || (tabSessionEpoch.get(tabId) || 0) !== myEpoch) {
    return;
  }
  const href = composeActiveFaviconHref(originalDataUrl);
  await sendOverlayMessage(tabId, { action: 'setFavicon', href });
}

export async function ensureAttached(tabId, { clientId } = {}) {
  await assertTabLeaseAvailable(tabId, clientId);
  if (attachingPromises.has(tabId)) {
    const tab = await attachingPromises.get(tabId);
    await assertTabLeaseAvailable(tabId, clientId);
    return tab;
  }
  const promise = ensureAttachedImpl(tabId, { clientId });
  attachingPromises.set(tabId, promise);
  try {
    return await promise;
  } finally {
    if (attachingPromises.get(tabId) === promise) {
      attachingPromises.delete(tabId);
    }
  }
}

async function ensureAttachedImpl(tabId, { clientId } = {}) {
  detachingTabs.delete(tabId);
  const tab = await chrome.tabs.get(tabId);
  if (!tab) {
    throw new Error(`Tab ${tabId} does not exist.`);
  }
  const effectiveUrl = tab.url || tab.pendingUrl || '';
  if (!isAttachableUrl(effectiveUrl)) {
    throw new Error(
      `Cannot attach debugger to restricted browser page (${effectiveUrl || 'unknown'}). Open or select a normal http(s) tab.`
    );
  }

  const attached = await getAttachedTabIds();
  await assertTabLeaseAvailable(tabId, clientId);
  if (!attached.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (err) {
      const msg = err?.message || String(err);
      // Probe in case our own session is already attached; fail clearly if another debugger (e.g. DevTools) owns it
      try {
        await sendCdp(tabId, 'Runtime.evaluate', { expression: '0', returnByValue: true });
      } catch {
        if (msg.includes('Another debugger is already attached')) {
          throw new Error(`Another debugger (e.g. DevTools) is already attached to tab ${tabId}. Close DevTools and retry.`);
        }
        throw new Error(`Failed to attach chrome.debugger to tab ${tabId}: ${msg}`);
      }
    }
    await sendCdp(tabId, 'Page.enable');
    await sendCdp(tabId, 'DOM.enable');
    await sendCdp(tabId, 'Accessibility.enable');
    await sendCdp(tabId, 'Runtime.enable');
    try {
      await sendCdp(tabId, 'Network.enable');
    } catch {
      // Optional
    }
    tabSessionEpoch.set(tabId, (tabSessionEpoch.get(tabId) || 0) + 1);
    await sendOverlayMessage(tabId, { action: 'showFrame' });
    applyTabFaviconBadge(tabId, tab.favIconUrl).catch(() => {});
  }

  const existingLease = await getTabLease(tabId);
  const sessionUpdate = {
    [`lease_${tabId}`]: {
      clientId: clientId || existingLease?.clientId || 'default',
      claimedAt: existingLease?.claimedAt || Date.now(),
    },
  };
  if (clientId) {
    sessionUpdate[`activeTab_${clientId}`] = tabId;
  } else {
    sessionUpdate.activeTabId = tabId;
  }
  await chrome.storage.session.set(sessionUpdate);
  await touchTabActivity(tabId);
  await updateBadge();
  return tab;
}

const BACKGROUND_SKIP_OVERLAY_ACTIONS = new Set([
  'moveAndClick',
  'hover',
  'showStatus',
  'highlightInput',
  'clearHighlight',
  'setVisibility',
]);

export async function sendOverlayMessage(tabId, payload) {
  const message = { channel: 'browser-pilot-overlay', ...payload };
  if (BACKGROUND_SKIP_OVERLAY_ACTIONS.has(payload?.action)) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && tab.active === false) {
      if (payload.action === 'setVisibility') {
        chrome.tabs.sendMessage(tabId, message).catch(() => {});
      }
      return { ok: true, skipped: true, reason: 'background_tab' };
    }
  }
  try {
    const res = await withTimeout(chrome.tabs.sendMessage(tabId, message), 1500, { ok: false, skipped: true });
    if (res && res.skipped) return res;
    return res;
  } catch {
    try {
      const injected = await withTimeout(
        (async () => {
          await chrome.scripting.executeScript({
            target: { tabId },
            files: ['content/overlay.js'],
          });
          return await chrome.tabs.sendMessage(tabId, message);
        })(),
        2000,
        { ok: false, skipped: true }
      );
      return injected || { ok: false, skipped: true };
    } catch {
      return { ok: false, skipped: true };
    }
  }
}

export async function detachTab(tabId, { clientId, force = false } = {}) {
  if (!force && clientId) {
    const lease = await getTabLease(tabId);
    if (lease?.clientId && lease.clientId !== clientId) {
      throw new Error(`Cannot release tab ${tabId}: it is controlled by another session (${lease.clientId}).`);
    }
  }
  markTabDetaching(tabId);
  try {
    clearIdleTimer(tabId);
    clearNetworkState(tabId);
    await cleanupOverlayForTab(tabId);

    const attached = await getAttachedTabIds();
    if (attached.has(tabId)) {
      try {
        await chrome.debugger.detach({ tabId });
      } catch {
        // Ignore if already detached
      }
    }

    await clearTabLease(tabId);
    await chrome.storage.session.remove([`refs_${tabId}`, `snap_${tabId}`, `baseUrl_${tabId}`, `lastActivity_${tabId}`]);
    await updateBadge();
  } finally {
    clearTabDetaching(tabId);
  }
}

export async function detachClientTabs(clientId) {
  const attached = await getAttachedTabIds();
  const releasedTabIds = [];
  for (const tabId of attached) {
    const lease = await getTabLease(tabId);
    if (lease?.clientId === clientId) {
      await detachTab(tabId, { force: true });
      releasedTabIds.push(tabId);
    }
  }
  return { releasedTabIds };
}

export async function detachAll() {
  const attached = await getAttachedTabIds();
  for (const tabId of attached) {
    await detachTab(tabId, { force: true });
  }
}
