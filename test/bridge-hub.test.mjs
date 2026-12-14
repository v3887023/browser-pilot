import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { BridgeHub } from '../server/bridge-hub.mjs';

const TEST_TOKEN = 'test-secret-token-12345';

function connectWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP_${res.statusCode}`));
    });
    ws.once('error', (err) => reject(err));
  });
}

test('BridgeHub enforces loopback auth, origin checks, and RPC roundtrip', async (t) => {
  const hub = new BridgeHub({ host: '127.0.0.1', port: 0, token: TEST_TOKEN });
  const addr = await hub.listen();
  t.after(() => hub.close());

  const baseHttp = `http://127.0.0.1:${addr.port}`;
  const baseWs = `ws://127.0.0.1:${addr.port}/extension`;

  // 1. /health works and does not leak token
  const healthRes = await fetch(`${baseHttp}/health`);
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.extensionConnected, false);
  assert.equal(JSON.stringify(healthBody).includes(TEST_TOKEN), false);

  // 2. Reject invalid token on WS
  await assert.rejects(
    () => connectWs(`${baseWs}?token=wrong-token`, { Origin: 'chrome-extension://abcdef' }),
    /HTTP_401/
  );

  // 3. Reject web page Origin (CSWSH protection)
  await assert.rejects(
    () => connectWs(`${baseWs}?token=${TEST_TOKEN}`, { Origin: 'https://evil.example' }),
    /HTTP_403/
  );

  // 4. Reject /rpc without valid Bearer token
  const unauthRpc = await fetch(`${baseHttp}/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer bad' },
    body: JSON.stringify({ method: 'tabs.list' }),
  });
  assert.equal(unauthRpc.status, 401);

  // 5. Connect valid extension WS
  const ws = await connectWs(`${baseWs}?token=${TEST_TOKEN}`, {
    Origin: 'chrome-extension://test-extension-id',
  });
  t.after(() => ws.close());

  ws.send(JSON.stringify({ type: 'hello', browser: 'msedge', extensionVersion: '1.0.0' }));
  await new Promise((r) => setTimeout(r, 30));

  const health2 = await (await fetch(`${baseHttp}/health`)).json();
  assert.equal(health2.extensionConnected, true);
  assert.equal(health2.extensionInfo.browser, 'msedge');

  // 6. Echo RPC requests on mock extension
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8'));
    if (msg.type === 'request') {
      if (msg.method === 'slow.op') {
        return; // Intentionally never reply to test timeout
      }
      ws.send(
        JSON.stringify({
          type: 'response',
          id: msg.id,
          ok: true,
          result: { echoMethod: msg.method, echoParams: msg.params },
        })
      );
    }
  });

  // Concurrent RPC calls correlate correctly
  const [r1, r2] = await Promise.all([
    fetch(`${baseHttp}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify({ method: 'tabs.list', params: { windowId: 1 } }),
    }).then((r) => r.json()),
    fetch(`${baseHttp}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify({ method: 'action.click', params: { ref: '@e1' } }),
    }).then((r) => r.json()),
  ]);

  assert.equal(r1.ok, true);
  assert.equal(r1.result.echoMethod, 'tabs.list');
  assert.equal(r2.ok, true);
  assert.equal(r2.result.echoParams.ref, '@e1');

  // Timeout works
  const timeoutRes = await fetch(`${baseHttp}/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_TOKEN}` },
    body: JSON.stringify({ method: 'slow.op', params: {}, timeoutMs: 550 }),
  }).then((r) => r.json());
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /timed out/i);
});
