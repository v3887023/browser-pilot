import {
  assertTabLeaseAvailable,
  detachTab,
  ensureAttached,
  getAttachedTabIds,
  getTabLease,
  isAttachableUrl,
  isPilotFaviconUrl,
  sendCdp,
  sendOverlayMessage,
} from './debugger-manager.js';
import { maybeCaptureFollowupSnapshot } from './snapshot-engine.js';

const groupLocksByWindow = new Map();

export async function listTabs({ windowId } = {}) {
  const query = Number.isInteger(windowId) ? { windowId } : {};
  const tabs = await chrome.tabs.query(query);
  const attachedSet = await getAttachedTabIds();
  const { activeTabId = null } = await chrome.storage.session.get('activeTabId');

  const leaseKeys = Array.from(attachedSet).map((id) => `lease_${id}`);
  const leases = leaseKeys.length > 0 ? await chrome.storage.session.get(leaseKeys) : {};

  const groupTitleById = new Map();
  try {
    if (chrome.tabGroups) {
      const groups = await chrome.tabGroups.query(Number.isInteger(windowId) ? { windowId } : {});
      for (const g of groups) {
        groupTitleById.set(g.id, g.title || '');
      }
    }
  } catch {
    // Tab groups query optional
  }

  return {
    activePilotTabId: activeTabId,
    tabs: tabs.map((tab) => {
      const effectiveUrl = tab.url || tab.pendingUrl || '';
      const groupId = tab.groupId ?? -1;
      const attached = attachedSet.has(tab.id);
      const lease = attached ? leases[`lease_${tab.id}`] : null;
      return {
        tabId: tab.id,
        windowId: tab.windowId,
        title: tab.title || 'Untitled',
        url: effectiveUrl,
        active: Boolean(tab.active),
        pinned: Boolean(tab.pinned),
        discarded: Boolean(tab.discarded),
        status: tab.status || '',
        groupId,
        groupTitle: groupTitleById.get(groupId) || '',
        attached,
        ownerClientId: lease?.clientId || '',
        attachable: isAttachableUrl(effectiveUrl),
      };
    }),
  };
}

export async function resolveTargetTabId(explicitTabId, clientId = '') {
  if (Number.isInteger(explicitTabId)) {
    await chrome.tabs.get(explicitTabId);
    return explicitTabId;
  }

  if (clientId) {
    const clientKey = `activeTab_${clientId}`;
    const stored = await chrome.storage.session.get(clientKey);
    const clientTabId = stored[clientKey];
    if (Number.isInteger(clientTabId)) {
      try {
        const existing = await chrome.tabs.get(clientTabId);
        if (existing && isAttachableUrl(existing.url || existing.pendingUrl)) {
          return clientTabId;
        }
      } catch {
        await chrome.storage.session.remove(clientKey);
      }
    }
  } else {
    const { activeTabId } = await chrome.storage.session.get('activeTabId');
    if (Number.isInteger(activeTabId)) {
      try {
        const existing = await chrome.tabs.get(activeTabId);
        if (existing && isAttachableUrl(existing.url || existing.pendingUrl)) {
          return activeTabId;
        }
      } catch {
        await chrome.storage.session.remove('activeTabId');
      }
    }
  }

  const attachedSet = await getAttachedTabIds();
  const leaseKeys = Array.from(attachedSet).map((id) => `lease_${id}`);
  const leases = leaseKeys.length > 0 ? await chrome.storage.session.get(leaseKeys) : {};
  const isAvailableForClient = (t) => {
    if (!isAttachableUrl(t.url || t.pendingUrl)) return false;
    const owner = leases[`lease_${t.id}`]?.clientId;
    return !attachedSet.has(t.id) || !owner || !clientId || owner === clientId;
  };

  const lastFocused = await chrome.windows.getLastFocused({ populate: true });
  const activeInFocused = lastFocused?.tabs?.find((t) => t.active);
  if (activeInFocused && isAvailableForClient(activeInFocused)) {
    return activeInFocused.id;
  }

  const allTabs = await chrome.tabs.query({});
  const fallback =
    allTabs.find((t) => t.active && isAvailableForClient(t)) ||
    allTabs.find((t) => isAvailableForClient(t)) ||
    allTabs.find((t) => isAttachableUrl(t.url || t.pendingUrl));
  if (!fallback) {
    throw new Error('No attachable browser tab found. Open a normal http(s) tab or call browser_open_tab.');
  }
  return fallback.id;
}

export async function maybeGroupTab(tabId) {
  try {
    const { autoGroup = true } = await chrome.storage.local.get({ autoGroup: true });
    if (!autoGroup || !chrome.tabGroups) return;

    const tab = await chrome.tabs.get(tabId);
    if (!tab) return;

    const prevLock = groupLocksByWindow.get(tab.windowId) || Promise.resolve();
    const nextLock = prevLock
      .catch(() => {})
      .then(async () => {
        const currentTab = await chrome.tabs.get(tabId);
        if (!currentTab) return;

        const groupKey = `pilotGroupId_${currentTab.windowId}`;
        const stored = await chrome.storage.session.get(groupKey);
        let targetGroupId = null;

        if (Number.isInteger(stored[groupKey])) {
          try {
            const group = await chrome.tabGroups.get(stored[groupKey]);
            if (group && group.windowId === currentTab.windowId) {
              targetGroupId = group.id;
            }
          } catch {
            // Group no longer exists
          }
        }

        if (targetGroupId === null) {
          // Only reuse an existing dedicated "Pilot" group, never the user's "AI" group
          const existingGroups = await chrome.tabGroups.query({ windowId: currentTab.windowId, title: 'Pilot' });
          if (existingGroups.length > 0) {
            targetGroupId = existingGroups[0].id;
          }
        }

        if (targetGroupId !== null && currentTab.groupId === targetGroupId) {
          await chrome.storage.session.set({ [groupKey]: targetGroupId });
          return;
        }

        // If Edge auto-inherited the active tab's user group (e.g. "AI"), detach from it first
        if (currentTab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && currentTab.groupId !== targetGroupId) {
          await chrome.tabs.ungroup([tabId]);
        }

        let finalGroupId = targetGroupId;
        if (finalGroupId !== null) {
          await chrome.tabs.group({ tabIds: [tabId], groupId: finalGroupId });
        } else {
          finalGroupId = await chrome.tabs.group({
            tabIds: [tabId],
            createProperties: { windowId: currentTab.windowId },
          });
          await chrome.tabGroups.update(finalGroupId, { title: 'Pilot', color: 'cyan' });
        }

        await chrome.storage.session.set({ [groupKey]: finalGroupId });
      });

    groupLocksByWindow.set(tab.windowId, nextLock);
    await nextLock;
  } catch (err) {
    console.warn('[browser-pilot] maybeGroupTab failed:', err?.message || err);
  }
}

export async function selectTab({
  tabId,
  focus = true,
  attach = true,
  returnSnapshot = false,
  waitMs,
  snapshotFilter,
  maxElements,
  diff = false,
  interactiveOnly,
  _clientId: clientId = '',
} = {}) {
  if (!Number.isInteger(tabId)) {
    throw new Error('browser_select_tab requires a valid integer tabId.');
  }
  const tab = await chrome.tabs.get(tabId);
  if (attach && isAttachableUrl(tab.url || tab.pendingUrl)) {
    await assertTabLeaseAvailable(tabId, clientId);
  }
  if (focus) {
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  }

  let attached = false;
  let snapshot = null;
  if (attach && isAttachableUrl(tab.url || tab.pendingUrl)) {
    await ensureAttached(tabId, { clientId });
    // Do NOT move an existing user tab out of its current group when claimed
    await sendOverlayMessage(tabId, {
      action: 'showStatus',
      text: 'Browser Pilot 已接管此标签页',
      autoHideMs: 2500,
    });
    attached = true;
    snapshot = await maybeCaptureFollowupSnapshot(tabId, {
      returnSnapshot,
      waitMs,
      snapshotFilter,
      maxElements,
      diff,
      interactiveOnly,
      _clientId: clientId,
    });
  } else if (clientId) {
    await chrome.storage.session.set({ [`activeTab_${clientId}`]: tabId });
  } else {
    await chrome.storage.session.set({ activeTabId: tabId });
  }

  const updated = await chrome.tabs.get(tabId);
  return {
    tabId: updated.id,
    windowId: updated.windowId,
    title: snapshot?.title || updated.title || '',
    url: snapshot?.url || updated.url || updated.pendingUrl || '',
    attached,
    snapshotText: snapshot?.snapshotText || null,
  };
}

async function waitForTabLoad(tabId, waitUntil, { allowAttach = true, clientId = '' } = {}) {
  if (waitUntil === 'none') return;

  const initial = await chrome.tabs.get(tabId);
  if (initial.status === 'complete' && initial.url) return;

  const maxMs = waitUntil === 'load' ? 15000 : 10000;

  await new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let polling = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      if (pollTimer) clearInterval(pollTimer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve();
    };

    const onUpdated = (updatedId, changeInfo, updatedTab) => {
      if (updatedId === tabId && changeInfo.status === 'complete' && Boolean(updatedTab?.url || changeInfo.url)) {
        finish();
      }
    };

    const onRemoved = (removedId) => {
      if (removedId === tabId) finish();
    };

    const timeoutId = setTimeout(finish, maxMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    if (waitUntil === 'domcontentloaded') {
      // Check readyState once URL becomes attachable so we don't wait for slow third-party images
      pollTimer = setInterval(async () => {
        if (settled || polling) return;
        polling = true;
        try {
          const t = await chrome.tabs.get(tabId);
          if (Boolean(t.url) && t.status === 'complete') {
            finish();
            return;
          }
          if (allowAttach && isAttachableUrl(t.url)) {
            await ensureAttached(tabId, { clientId });
            const res = await sendCdp(tabId, 'Runtime.evaluate', {
              expression: 'document.readyState',
              returnByValue: true,
            });
            const readyState = res?.result?.value;
            if (readyState === 'interactive' || readyState === 'complete') {
              finish();
            }
          }
        } catch {
          // Ignore transient navigation errors
        } finally {
          polling = false;
        }
      }, 150);
    }
  });
}

export async function openTab({
  url,
  active = true,
  attach = true,
  waitUntil = 'domcontentloaded',
  returnSnapshot = false,
  waitMs,
  snapshotFilter,
  maxElements,
  diff = false,
  interactiveOnly,
  _clientId: clientId = '',
} = {}) {
  if (!url || typeof url !== 'string') {
    throw new Error('browser_open_tab requires a valid url.');
  }
  const createOpts = { url, active };
  try {
    const normalWins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
    const targetWin = normalWins.find((w) => w.focused) || normalWins[0];
    if (targetWin && Number.isInteger(targetWin.id) && Array.isArray(targetWin.tabs)) {
      createOpts.windowId = targetWin.id;
      createOpts.index = targetWin.tabs.length;
    }
  } catch {
    // Fallback to default createOpts
  }
  const tab = await chrome.tabs.create(createOpts);
  await maybeGroupTab(tab.id);
  await waitForTabLoad(tab.id, waitUntil, { allowAttach: attach, clientId });

  const updated = await chrome.tabs.get(tab.id);
  let attached = false;
  let snapshot = null;
  if (attach && isAttachableUrl(updated.url || updated.pendingUrl || url)) {
    await ensureAttached(tab.id, { clientId });
    await sendOverlayMessage(tab.id, {
      action: 'showStatus',
      text: 'Browser Pilot 已打开并接管',
      autoHideMs: 2500,
    });
    attached = true;
    snapshot = await maybeCaptureFollowupSnapshot(tab.id, {
      returnSnapshot,
      waitMs,
      snapshotFilter,
      maxElements,
      diff,
      interactiveOnly,
      _clientId: clientId,
    });
  }

  return {
    tabId: updated.id,
    windowId: updated.windowId,
    title: snapshot?.title || updated.title || '',
    url: snapshot?.url || updated.url || url,
    attached,
    snapshotText: snapshot?.snapshotText || null,
  };
}

export async function closeTab({ tabId, _clientId: clientId = '' } = {}) {
  const targetId = await resolveTargetTabId(tabId, clientId);
  await assertTabLeaseAvailable(targetId, clientId);
  const attached = await getAttachedTabIds();
  if (attached.has(targetId)) {
    await detachTab(targetId, { force: true });
  }
  await chrome.tabs.remove(targetId);
  return { closedTabId: targetId };
}

export async function inspectTabOverlay({ tabId } = {}) {
  if (!Number.isInteger(tabId)) {
    throw new Error('tabs.inspectOverlay requires a valid integer tabId.');
  }
  const tab = await chrome.tabs.get(tabId);
  const attachedSet = await getAttachedTabIds();
  const attached = attachedSet.has(tabId);
  const groupId = tab.groupId ?? -1;

  let groupTitle = '';
  let groupColor = '';
  if (chrome.tabGroups && groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
    try {
      const group = await chrome.tabGroups.get(groupId);
      groupTitle = group?.title || '';
      groupColor = group?.color || '';
    } catch {
      // Ignore missing group
    }
  }

  const favIconUrl = tab.favIconUrl || '';
  const tabFavIconIsBadge = isPilotFaviconUrl(favIconUrl);

  let dom = {
    rootCount: 0,
    badgeLinkCount: 0,
    hasBadgeFavicon: false,
    iconLinks: [],
  };
  let scriptError = null;

  if (tab.discarded || tab.status === 'unloaded') {
    scriptError = 'tab_discarded';
  } else if (isAttachableUrl(tab.url || '')) {
    try {
      const execPromise = chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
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
          const rootCount = document.querySelectorAll('#__browser-pilot-root__, #__browser-copilot-root__').length;
          const links = Array.from(
            document.querySelectorAll('link[data-bc-badge="1"], link[rel~="icon"], link[rel="shortcut icon"]')
          );
          const seen = new Set();
          const iconLinks = [];
          let badgeLinkCount = 0;
          for (const link of links) {
            if (seen.has(link)) continue;
            seen.add(link);
            const href = link.getAttribute('href') || '';
            const isBadge = link.dataset.bcBadge === '1' || isBadgeHref(href);
            if (isBadge) badgeLinkCount += 1;
            iconLinks.push({
              rel: link.getAttribute('rel') || '',
              type: link.getAttribute('type') || '',
              href: href.slice(0, 140),
              isBadge,
            });
          }
          return {
            rootCount,
            badgeLinkCount,
            hasBadgeFavicon: badgeLinkCount > 0,
            iconLinks,
          };
        },
      });
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('inspect_script_timeout')), 3000);
      });
      const [execRes] = await Promise.race([execPromise, timeoutPromise]);
      if (execRes?.result) {
        dom = execRes.result;
      }
    } catch (err) {
      scriptError = err?.message || String(err);
    }
  }

  return {
    tabId: tab.id,
    windowId: tab.windowId,
    title: tab.title || 'Untitled',
    url: tab.url || tab.pendingUrl || '',
    active: Boolean(tab.active),
    discarded: Boolean(tab.discarded),
    status: tab.status || '',
    attached,
    groupId,
    groupTitle,
    groupColor,
    favIconUrl,
    tabFavIconIsBadge,
    rootCount: dom.rootCount,
    hasBadgeFavicon: Boolean(dom.hasBadgeFavicon || tabFavIconIsBadge),
    badgeLinkCount: dom.badgeLinkCount,
    iconLinks: dom.iconLinks,
    scriptError,
  };
}
