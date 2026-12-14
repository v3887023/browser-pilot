import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../server/config.mjs';

const args = new Set(process.argv.slice(2));
const skipReload = args.has('--no-reload');

const config = loadConfig({ syncExtension: false });
const BASE_URL = `http://${config.host}:${config.port}`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getHealth() {
  const res = await fetch(`${BASE_URL}/health`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`GET /health returned ${res.status}`);
  }
  return await res.json();
}

async function rpc(method, params = {}, timeoutMs = 30000) {
  const res = await fetch(`${BASE_URL}/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ method, params, timeoutMs }),
    signal: AbortSignal.timeout(timeoutMs + 5000),
  });
  const data = await res.json();
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `RPC ${method} failed with HTTP ${res.status}`);
  }
  return data.result;
}

async function waitUntil(fn, { timeoutMs = 3000, intervalMs = 120, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastResult;
  while (Date.now() < deadline) {
    lastResult = await fn();
    if (lastResult?.done) {
      return lastResult.value;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(lastResult?.value ?? null)}`);
}

function startFixtureServer() {
  const iconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#22c55e"/></svg>';
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/icon.svg' || urlPath === '/favicon.ico') {
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(iconSvg);
      return;
    }

    if (urlPath === '/app' || urlPath === '/app/detail') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Copilot Live Fixture</title>
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
</head>
<body>
  <main>
    <h1>Copilot Live Regression</h1>
    <input id="q" aria-label="Search Query" placeholder="Type here">
    <textarea id="notes" aria-label="Notes"></textarea>
    <button id="go" type="button">Apply</button>
    <button id="asyncBtn" type="button">Run Query</button>
    <button id="nav" type="button">Navigate</button>
    <div id="out">idle</div>
    <div id="hoverState">no-hover</div>
    <div style="height: 1600px;">spacer</div>
  </main>
  <script>
    document.getElementById('go').addEventListener('click', () => {
      document.getElementById('out').textContent = 'applied:' + document.getElementById('q').value;
    });
    document.getElementById('go').addEventListener('mouseenter', () => {
      document.getElementById('hoverState').textContent = 'hovered';
    });
    document.getElementById('asyncBtn').addEventListener('click', () => {
      const out = document.getElementById('out');
      out.textContent = '正在查询';
      setTimeout(() => { out.textContent = 'query-done'; }, 350);
    });
    document.getElementById('nav').addEventListener('click', () => {
      history.pushState({}, '', '/app/detail');
    });
  </script>
</body>
</html>`);
      return;
    }

    if (urlPath === '/no-link-icon') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>No Link Icon Fixture</title>
</head>
<body><h1>No Link Icon</h1></body>
</html>`);
      return;
    }

    if (urlPath === '/slow') {
      setTimeout(() => {
        if (res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Slow Fixture</title>
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
</head>
<body><h1>Slow Page Ready</h1></body>
</html>`);
      }, 2000);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        origin: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

function startNoIconFixtureServer() {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/bare') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>Bare No Icon</title></head><body><h1>Bare</h1></body></html>');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        origin: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

function findRef(snapshotText, role, name) {
  const lines = String(snapshotText || '').split('\n');
  for (const line of lines) {
    const match = line.match(/^(@e\d+)\s+\[([^\]]+)\]\s+"([^"]*)"/);
    if (match && match[2] === role && match[3] === name) {
      return match[1];
    }
  }
  return null;
}

function assertTransparentBadgeSvg(favIconUrl) {
  if (!favIconUrl) return;
  let decoded = favIconUrl;
  try {
    decoded = decodeURIComponent(favIconUrl);
  } catch {
    // Keep raw
  }
  assert.equal(decoded.includes('#0f172a'), false, `Active badge must not render dark #0f172a background: ${decoded}`);
}

async function main() {
  const healthBefore = await getHealth();
  if (!healthBefore.extensionConnected) {
    throw new Error(`Local Hub (${BASE_URL}) is up, but Edge extension is not connected.`);
  }

  if (!skipReload) {
    const beforeConnectedAt = healthBefore.extensionInfo?.connectedAt || '';
    console.log('[1/7] Reloading extension via extension.reload...');
    try {
      await rpc('extension.reload');
    } catch (err) {
      if (String(err?.message || err).includes('Unknown RPC method: extension.reload')) {
        console.error(
          '\n[NEED_MANUAL_REFRESH] 当前 Edge 加载的扩展版本尚未包含 `extension.reload` / `tabs.inspectOverlay`。\n' +
          '请在 `edge://extensions/` 点击一次 **Browser Copilot** 的刷新按钮，之后即可全自动原地重载并自测。\n'
        );
        process.exit(2);
      }
      throw err;
    }

    await waitUntil(
      async () => {
        try {
          const h = await getHealth();
          const nextAt = h.extensionInfo?.connectedAt || '';
          return {
            done: Boolean(h.extensionConnected && nextAt && nextAt !== beforeConnectedAt),
            value: h,
          };
        } catch {
          return { done: false, value: null };
        }
      },
      { timeoutMs: 10000, intervalMs: 150, label: 'extension reconnect after reload' }
    );
    console.log('  -> Extension reloaded and reconnected.');
  } else {
    console.log('[1/7] Skipping extension.reload (--no-reload).');
  }

  const { server, origin } = await startFixtureServer();
  const { server: noIconServer, origin: noIconOrigin } = await startNoIconFixtureServer();
  const openedTabIds = [];
  let originalActiveTabId = null;
  let attachedExistingTabId = null;

  try {
    const initialList = await rpc('tabs.list');
    const aiTabIdsBefore = initialList.tabs
      .filter((t) => t.groupTitle === 'AI')
      .map((t) => t.tabId)
      .sort((a, b) => a - b);
    originalActiveTabId = initialList.tabs.find((t) => t.active)?.tabId ?? null;

    // 2. Normal page + full action suite + active favicon + release cleanup
    console.log('[2/7] Testing new tab (/app): Copilot group, fill/type/hover/scroll/pressKey/wait/batch/screenshot, and release...');
    const appOpen = await rpc('tabs.open', {
      url: `${origin}/app`,
      active: true,
      attach: true,
      waitUntil: 'load',
      returnSnapshot: true,
    });
    openedTabIds.push(appOpen.tabId);
    assert.equal(appOpen.attached, true);

    const activeInspect = await waitUntil(
      async () => {
        const info = await rpc('tabs.inspectOverlay', { tabId: appOpen.tabId });
        return {
          done: Boolean(info.attached && info.rootCount === 1 && info.hasBadgeFavicon),
          value: info,
        };
      },
      { timeoutMs: 2500, intervalMs: 100, label: 'active overlay & badge on /app' }
    );
    assert.equal(activeInspect.groupTitle, 'Pilot');
    assert.equal(activeInspect.groupColor, 'cyan');
    assertTransparentBadgeSvg(activeInspect.favIconUrl);

    const inputRef = findRef(appOpen.snapshotText, 'textbox', 'Search Query');
    const notesRef = findRef(appOpen.snapshotText, 'textbox', 'Notes');
    const applyRef = findRef(appOpen.snapshotText, 'button', 'Apply');
    const asyncRef = findRef(appOpen.snapshotText, 'button', 'Run Query');
    const navRef = findRef(appOpen.snapshotText, 'button', 'Navigate');
    assert.ok(inputRef && notesRef && applyRef && asyncRef && navRef, `Missing refs in snapshot:\n${appOpen.snapshotText}`);

    // Test browser_type with spaces + punctuation + "+"
    await rpc('action.type', { tabId: appOpen.tabId, ref: inputRef, text: 'hello world + a.b(c)', clear: true });
    const typedVal = await rpc('action.eval', { tabId: appOpen.tabId, expression: 'document.getElementById("q").value' });
    assert.equal(typedVal.value, 'hello world + a.b(c)');

    // Test fill(clear: false) appends instead of overwriting, plus hover, scroll, pressKey, batch, wait, screenshot
    await rpc('action.fill', { tabId: appOpen.tabId, ref: notesRef, value: 'line1', clear: true });
    await rpc('action.fill', { tabId: appOpen.tabId, ref: notesRef, value: '-line2', clear: false });
    const notesVal = await rpc('action.eval', { tabId: appOpen.tabId, expression: 'document.getElementById("notes").value' });
    assert.equal(notesVal.value, 'line1-line2');

    await rpc('action.hover', { tabId: appOpen.tabId, ref: applyRef });
    const hoverText = await rpc('action.eval', { tabId: appOpen.tabId, expression: 'document.getElementById("hoverState").textContent' });
    assert.equal(hoverText.value, 'hovered');

    const batchRes = await rpc('action.batch', {
      tabId: appOpen.tabId,
      steps: [
        { action: 'click', ref: asyncRef },
        { action: 'wait', goneText: '正在查询', timeoutMs: 3000 },
        { action: 'wait', text: 'query-done', timeoutMs: 3000 },
      ],
      returnSnapshot: true,
    });
    assert.equal(batchRes.failedError, null);
    assert.equal(batchRes.completed.length, 3);

    await rpc('action.pressKey', { tabId: appOpen.tabId, key: 'Escape' });
    const scrollRes = await rpc('action.scroll', { tabId: appOpen.tabId, direction: 'down', amount: 400 });
    assert.ok(scrollRes.scrollY > 0, `Expected scrollY > 0, got ${scrollRes.scrollY}`);

    const shotRes = await rpc('action.screenshot', { tabId: appOpen.tabId, format: 'png' });
    assert.equal(shotRes.mimeType, 'image/png');
    assert.ok(typeof shotRes.data === 'string' && shotRes.data.length > 100);

    // Same-origin SPA navigation must keep debugger attached and update URL
    await rpc('action.click', { tabId: appOpen.tabId, ref: navRef });
    const afterSpa = await rpc('tabs.inspectOverlay', { tabId: appOpen.tabId });
    assert.equal(afterSpa.attached, true);
    assert.ok(afterSpa.url.endsWith('/app/detail'), `Expected /app/detail, got ${afterSpa.url}`);

    await rpc('tabs.release', { tabId: appOpen.tabId });
    const releasedApp = await waitUntil(
      async () => {
        const info = await rpc('tabs.inspectOverlay', { tabId: appOpen.tabId });
        return {
          done: !info.attached && info.rootCount === 0 && !info.hasBadgeFavicon && !info.tabFavIconIsBadge,
          value: info,
        };
      },
      { timeoutMs: 2500, intervalMs: 100, label: 'clean release on /app' }
    );
    assert.equal(releasedApp.rootCount, 0);
    assert.equal(releasedApp.hasBadgeFavicon, false);

    // Verify openTab({ attach: false }) does NOT attach debugger
    const unattachedOpen = await rpc('tabs.open', {
      url: `${origin}/no-link-icon`,
      active: false,
      attach: false,
      waitUntil: 'domcontentloaded',
    });
    openedTabIds.push(unattachedOpen.tabId);
    assert.equal(unattachedOpen.attached, false);
    const unattachedInspect = await rpc('tabs.inspectOverlay', { tabId: unattachedOpen.tabId });
    assert.equal(unattachedInspect.attached, false);
    assert.equal(unattachedInspect.rootCount, 0);
    console.log('  -> /app + full action suite + attach:false passed.');

    // 3. No-<link> page favicon restore + 404-favicon bare page (like file://)
    console.log('[3/7] Testing no-<link> & 404-favicon bare page restore...');
    const noLinkOpen = await rpc('tabs.open', {
      url: `${origin}/no-link-icon`,
      active: true,
      attach: true,
      waitUntil: 'load',
    });
    openedTabIds.push(noLinkOpen.tabId);

    const noLinkActive = await waitUntil(
      async () => {
        const info = await rpc('tabs.inspectOverlay', { tabId: noLinkOpen.tabId });
        return {
          done: Boolean(info.attached && info.rootCount === 1 && info.hasBadgeFavicon),
          value: info,
        };
      },
      { timeoutMs: 2500, intervalMs: 100, label: 'active overlay & badge on /no-link-icon' }
    );
    assert.equal(noLinkActive.groupTitle, 'Pilot');
    assert.equal(noLinkActive.groupColor, 'cyan');
    assertTransparentBadgeSvg(noLinkActive.favIconUrl);

    await rpc('tabs.release', { tabId: noLinkOpen.tabId });
    const noLinkReleased = await waitUntil(
      async () => {
        const info = await rpc('tabs.inspectOverlay', { tabId: noLinkOpen.tabId });
        return {
          done: !info.attached && info.rootCount === 0 && !info.hasBadgeFavicon && !info.tabFavIconIsBadge,
          value: info,
        };
      },
      { timeoutMs: 2500, intervalMs: 100, label: 'clean release on /no-link-icon' }
    );
    assert.equal(noLinkReleased.rootCount, 0);

    const bareOpen = await rpc('tabs.open', {
      url: `${noIconOrigin}/bare`,
      active: true,
      attach: true,
      waitUntil: 'load',
    });
    openedTabIds.push(bareOpen.tabId);
    const bareActive = await waitUntil(
      async () => {
        const info = await rpc('tabs.inspectOverlay', { tabId: bareOpen.tabId });
        return { done: Boolean(info.attached && info.rootCount === 1), value: info };
      },
      { timeoutMs: 2500, intervalMs: 100, label: 'active overlay on /bare' }
    );
    assert.equal(bareActive.hasBadgeFavicon, false, 'Pages with no real favicon must not install SVG badge');
    await rpc('tabs.release', { tabId: bareOpen.tabId });
    const bareReleased = await waitUntil(
      async () => {
        const info = await rpc('tabs.inspectOverlay', { tabId: bareOpen.tabId });
        return {
          done: !info.attached && info.rootCount === 0 && !info.hasBadgeFavicon && !info.tabFavIconIsBadge,
          value: info,
        };
      },
      { timeoutMs: 2500, intervalMs: 100, label: 'clean release on /bare' }
    );
    assert.equal(bareReleased.rootCount, 0);
    console.log('  -> /no-link-icon & /bare passed.');

    // 4. Slow-commit page pendingUrl attach + immediate Copilot grouping
    console.log('[4/7] Testing slow-commit pendingUrl attach (/slow)...');
    const slowOpen = await rpc('tabs.open', {
      url: `${origin}/slow`,
      active: true,
      attach: true,
      waitUntil: 'none',
    });
    openedTabIds.push(slowOpen.tabId);
    assert.equal(slowOpen.attached, true);

    const slowInspect = await rpc('tabs.inspectOverlay', { tabId: slowOpen.tabId });
    assert.equal(slowInspect.groupTitle, 'Pilot');
    assert.equal(slowInspect.groupColor, 'cyan');

    await sleep(2300);
    await rpc('tabs.release', { tabId: slowOpen.tabId });
    const slowReleased = await waitUntil(
      async () => {
        const info = await rpc('tabs.inspectOverlay', { tabId: slowOpen.tabId });
        return {
          done: !info.attached && info.rootCount === 0 && !info.hasBadgeFavicon && !info.tabFavIconIsBadge,
          value: info,
        };
      },
      { timeoutMs: 2500, intervalMs: 100, label: 'clean release on /slow' }
    );
    assert.equal(slowReleased.rootCount, 0);
    console.log('  -> /slow passed.');

    // 5. Existing tab group preservation + clean release
    console.log('[5/7] Testing existing tab group preservation & clean release...');
    const nonCopilotAttachable = initialList.tabs.filter(
      (t) =>
        t.attachable &&
        t.groupTitle !== 'Pilot' &&
        !t.discarded &&
        t.status !== 'unloaded' &&
        !String(t.url || '').startsWith('http://127.0.0.1') &&
        !String(t.url || '').startsWith('file://')
    );
    let existingCandidate = null;
    for (const cand of nonCopilotAttachable) {
      const probe = await rpc('tabs.inspectOverlay', { tabId: cand.tabId });
      if (!probe.scriptError) {
        existingCandidate = cand;
        break;
      }
    }
    if (existingCandidate) {
      const beforeGroupId = existingCandidate.groupId;
      const beforeGroupTitle = existingCandidate.groupTitle || '';
      attachedExistingTabId = existingCandidate.tabId;
      const selectRes = await rpc('tabs.select', {
        tabId: existingCandidate.tabId,
        focus: true,
        attach: true,
        returnSnapshot: true,
        maxElements: 15,
      });
      assert.equal(selectRes.attached, true);
      assert.ok(typeof selectRes.snapshotText === 'string' && selectRes.snapshotText.length > 0);
      const activeExisting = await waitUntil(
        async () => {
          const info = await rpc('tabs.inspectOverlay', { tabId: existingCandidate.tabId });
          return {
            done: Boolean(info.attached && info.rootCount === 1),
            value: info,
          };
        },
        { timeoutMs: 4000, intervalMs: 120, label: 'attach existing tab' }
      );
      assert.equal(activeExisting.groupId, beforeGroupId);
      assert.equal(activeExisting.groupTitle, beforeGroupTitle);

      await rpc('tabs.release', { tabId: existingCandidate.tabId });
      attachedExistingTabId = null;
      const releasedExisting = await waitUntil(
        async () => {
          const info = await rpc('tabs.inspectOverlay', { tabId: existingCandidate.tabId });
          return {
            done: !info.attached && info.rootCount === 0 && !info.hasBadgeFavicon && !info.tabFavIconIsBadge,
            value: info,
          };
        },
        { timeoutMs: 2500, intervalMs: 100, label: 'clean release on existing tab' }
      );
      assert.equal(releasedExisting.groupId, beforeGroupId);
      assert.equal(releasedExisting.groupTitle, beforeGroupTitle);
      console.log(`  -> Existing tab (${existingCandidate.tabId}) preserved group "${beforeGroupTitle || 'none'}" and released cleanly.`);
    } else {
      console.log('  -> Skipped (no non-Copilot attachable existing tab found).');
    }

    // 6. Verify AI group untouched
    console.log('[6/7] Verifying user "AI" tab group remained untouched...');
    const finalList = await rpc('tabs.list');
    const aiTabIdsAfter = finalList.tabs
      .filter((t) => t.groupTitle === 'AI')
      .map((t) => t.tabId)
      .sort((a, b) => a - b);
    assert.deepEqual(aiTabIdsAfter, aiTabIdsBefore, 'User "AI" tab group changed unexpectedly');
    console.log('  -> "AI" group untouched.');

    // 7. Multi-client session isolation, exclusive per-tab lease, and per-window group lock
    console.log('[7/7] Testing multi-client concurrent isolation & exclusive per-tab leases...');
    const clientA = 'live-client-A';
    const clientB = 'live-client-B';
    const [openA, openB] = await Promise.all([
      rpc('tabs.open', { url: `${origin}/app`, active: false, attach: true, waitUntil: 'load', _clientId: clientA }),
      rpc('tabs.open', { url: `${origin}/app`, active: false, attach: true, waitUntil: 'load', _clientId: clientB }),
    ]);
    openedTabIds.push(openA.tabId, openB.tabId);

    const [inspectA, inspectB] = await Promise.all([
      rpc('tabs.inspectOverlay', { tabId: openA.tabId }),
      rpc('tabs.inspectOverlay', { tabId: openB.tabId }),
    ]);
    assert.equal(inspectA.groupTitle, 'Pilot');
    assert.equal(inspectB.groupTitle, 'Pilot');
    assert.equal(inspectA.groupId, inspectB.groupId, 'Concurrent openTab must share a single Pilot group');

    await rpc('action.eval', { tabId: openA.tabId, _clientId: clientA, expression: 'window.__who = "A"' });
    await rpc('action.eval', { tabId: openB.tabId, _clientId: clientB, expression: 'window.__who = "B"' });

    // Omitting tabId must route to each client's own active tab
    const whoA = await rpc('action.eval', { _clientId: clientA, expression: 'window.__who' });
    const whoB = await rpc('action.eval', { _clientId: clientB, expression: 'window.__who' });
    assert.equal(whoA.value, 'A');
    assert.equal(whoB.value, 'B');

    // Cross-client access to another client's leased tab must reject
    await assert.rejects(
      () => rpc('action.eval', { tabId: openA.tabId, _clientId: clientB, expression: '1' }),
      /another session/i
    );

    // Releasing client A (without tabId) must release ONLY tab A while leaving tab B attached
    await rpc('tabs.release', { _clientId: clientA });
    const afterReleaseA = await waitUntil(
      async () => {
        const info = await rpc('tabs.inspectOverlay', { tabId: openA.tabId });
        return { done: !info.attached && info.rootCount === 0 && !info.hasBadgeFavicon, value: info };
      },
      { timeoutMs: 2500, intervalMs: 100, label: 'client A scoped release' }
    );
    assert.equal(afterReleaseA.attached, false);

    const checkB = await rpc('tabs.inspectOverlay', { tabId: openB.tabId });
    assert.equal(checkB.attached, true, 'Releasing client A must NOT detach client B tab');

    await rpc('tabs.release', { _clientId: clientB });
    await waitUntil(
      async () => {
        const info = await rpc('tabs.inspectOverlay', { tabId: openB.tabId });
        return { done: !info.attached && info.rootCount === 0 && !info.hasBadgeFavicon, value: info };
      },
      { timeoutMs: 2500, intervalMs: 100, label: 'client B scoped release' }
    );
    console.log('  -> Multi-client isolation & exclusive leases passed.');

    console.log('\nALL LIVE REGRESSION CHECKS PASSED.');
  } finally {
    if (attachedExistingTabId != null) {
      try {
        await rpc('tabs.release', { tabId: attachedExistingTabId });
      } catch {
        // Ignore
      }
    }
    for (const tabId of openedTabIds) {
      try {
        await rpc('tabs.close', { tabId });
      } catch {
        // Ignore if already closed
      }
    }
    if (originalActiveTabId != null) {
      try {
        await rpc('tabs.select', { tabId: originalActiveTabId, focus: true, attach: false });
      } catch {
        // Ignore if original tab was closed
      }
    }
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => noIconServer.close(resolve));
  }
}

main().catch((err) => {
  console.error('\nLIVE REGRESSION FAILED:', err?.stack || err?.message || err);
  process.exit(1);
});
