import { buildSnapshot, diffSnapshot, findUniqueMatchingNode } from '../shared/snapshot-core.js';
import { ensureAttached, isTabNetworkIdle, sendCdp, sendOverlayMessage } from './debugger-manager.js';
import { resolveTargetTabId } from './tab-manager.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeRef(ref) {
  if (!ref || typeof ref !== 'string') return '';
  const trimmed = ref.trim();
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

export async function captureSnapshot(params = {}) {
  const clientId = params._clientId || '';
  const tabId = await resolveTargetTabId(params.tabId, clientId);
  const tab = await ensureAttached(tabId, { clientId });

  await sendOverlayMessage(tabId, {
    action: 'showStatus',
    text: 'Browser Pilot 正在读取页面结构…',
    autoHideMs: 1800,
  });

  const [axRes, metaRes] = await Promise.all([
    sendCdp(tabId, 'Accessibility.getFullAXTree'),
    sendCdp(tabId, 'Runtime.evaluate', {
      expression: `({
        url: location.href,
        title: document.title,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        scroll: {
          x: window.scrollX,
          y: window.scrollY,
          height: document.documentElement ? document.documentElement.scrollHeight : 0
        }
      })`,
      returnByValue: true,
    }),
  ]);

  const meta = metaRes?.result?.value || {
    url: tab.url || '',
    title: tab.title || '',
  };

  const snapshot = buildSnapshot(axRes?.nodes || [], meta, {
    filter: params.filter,
    interactiveOnly: params.interactiveOnly,
    maxElements: params.maxElements,
  });

  const snapKey = `snap_${tabId}`;
  let text = snapshot.text;
  if (params.diff) {
    const prev = await chrome.storage.session.get(snapKey);
    text = diffSnapshot(prev[snapKey] || [], snapshot, { filter: params.filter });
  }

  const nextStorage = {
    [`refs_${tabId}`]: snapshot.refs,
  };
  if (!params.filter) {
    nextStorage[snapKey] = snapshot.items;
  }
  await chrome.storage.session.set(nextStorage);

  return {
    tabId,
    url: meta.url,
    title: meta.title,
    text,
    totalInteractive: snapshot.totalInteractive,
    shownCount: snapshot.shownCount,
    truncated: snapshot.truncated,
  };
}

function quadToRect(quad) {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  return {
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export async function resolveRefTarget(tabId, rawRef) {
  const ref = normalizeRef(rawRef);
  if (!ref) {
    throw new Error('Element ref is required (e.g. "@e1").');
  }

  const key = `refs_${tabId}`;
  const stored = await chrome.storage.session.get(key);
  const refMap = stored[key];
  if (!refMap || !refMap[ref]) {
    throw new Error(
      `Ref "${ref}" not found for tab ${tabId}. Call browser_snapshot first to get fresh element refs.`
    );
  }

  let info = refMap[ref];
  try {
    await sendCdp(tabId, 'DOM.scrollIntoViewIfNeeded', {
      backendNodeId: info.backendDOMNodeId,
    });
  } catch {
    let rebound = null;
    if (info.name) {
      try {
        const axRes = await sendCdp(tabId, 'Accessibility.getFullAXTree');
        const match = findUniqueMatchingNode(axRes?.nodes || [], {
          role: info.role,
          name: info.name,
        });
        if (match) {
          await sendCdp(tabId, 'DOM.scrollIntoViewIfNeeded', {
            backendNodeId: match.backendDOMNodeId,
          });
          rebound = match;
        }
      } catch {
        // Fall through to standard detached error
      }
    }
    if (!rebound) {
      throw new Error(
        `Element ${ref} ("${info.name || info.role}") is no longer attached to the DOM. Run browser_snapshot again.`
      );
    }
    info = { ...info, backendDOMNodeId: rebound.backendDOMNodeId };
    refMap[ref] = info;
    await chrome.storage.session.set({ [key]: refMap }).catch(() => {});
  }

  let rect = null;
  try {
    const box = await sendCdp(tabId, 'DOM.getBoxModel', {
      backendNodeId: info.backendDOMNodeId,
    });
    rect = quadToRect(box?.model?.border || box?.model?.content);
  } catch {
    // Fallback to getBoundingClientRect
  }

  if (!rect || rect.width === 0 || rect.height === 0) {
    const resolved = await sendCdp(tabId, 'DOM.resolveNode', {
      backendNodeId: info.backendDOMNodeId,
    });
    if (resolved?.object?.objectId) {
      try {
        const rectRes = await sendCdp(tabId, 'Runtime.callFunctionOn', {
          objectId: resolved.object.objectId,
          functionDeclaration: `function() {
            const r = this.getBoundingClientRect();
            return { left: r.left, top: r.top, width: r.width, height: r.height };
          }`,
          returnByValue: true,
        });
        rect = rectRes?.result?.value || null;
      } finally {
        await sendCdp(tabId, 'Runtime.releaseObject', { objectId: resolved.object.objectId }).catch(() => {});
      }
    }
  }

  if (!rect || rect.width <= 0 || rect.height <= 0) {
    throw new Error(`Element ${ref} has zero size or is not visible in viewport.`);
  }

  return {
    ref,
    backendDOMNodeId: info.backendDOMNodeId,
    role: info.role,
    name: info.name,
    rect,
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  };
}

export async function waitForNavigationSettle(tabId, maxMs = 4500) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (!isTabNetworkIdle(tabId, 250)) {
      await sleep(140);
      continue;
    }
    try {
      const res = await sendCdp(tabId, 'Runtime.evaluate', {
        expression: `(() => {
          if (document.readyState !== 'interactive' && document.readyState !== 'complete') return false;
          const isVis = (el) => {
            if (!el) return false;
            const s = getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const spinners = document.querySelectorAll('.ant-spin-spinning, .el-loading-mask, [role="progressbar"]');
          for (const sp of spinners) {
            if (isVis(sp)) return false;
          }
          const loadingTexts = new Set(['正在查询', '正在加载', '加载中', '加载中...', '加载中…', 'Loading...', 'Loading…']);
          for (const el of document.querySelectorAll('span, div, p')) {
            if (el.children.length === 0) {
              const t = (el.textContent || '').trim();
              if (loadingTexts.has(t) && isVis(el)) return false;
            }
          }
          return true;
        })()`,
        returnByValue: true,
      });
      if (res?.result?.value === true) {
        return;
      }
    } catch {
      // Page may be mid-navigation; retry briefly
    }
    await sleep(140);
  }
}

export async function maybeCaptureFollowupSnapshot(tabId, params = {}) {
  if (!params?.returnSnapshot) return null;

  if (params.waitMs !== undefined && params.waitMs > 0) {
    await sleep(Math.min(10000, Number(params.waitMs) || 0));
  } else if (params.waitForSettle) {
    await sleep(350);
    await waitForNavigationSettle(tabId, 4000);
  }

  const snap = await captureSnapshot({
    tabId,
    filter: params.snapshotFilter,
    interactiveOnly: params.interactiveOnly,
    maxElements: params.maxElements ?? 80,
    diff: Boolean(params.diff),
    _clientId: params._clientId,
  });

  return {
    snapshotText: snap.text,
    url: snap.url,
    title: snap.title,
  };
}
