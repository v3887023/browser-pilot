import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { WebSocket } from 'ws';
import { BridgeClient } from '../server/bridge-client.mjs';

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

test('BridgeClient hosts in-process hub, deduplicates concurrent ensureHub, shares with peers, and closes fast', async (t) => {
  const port = await getFreePort();
  const token = 'bridge-client-test-token';

  const clientA = new BridgeClient({
    host: '127.0.0.1',
    port,
    token,
    noSpawn: false,
  });
  t.after(() => clientA.close());

  // Concurrent ensureHub() calls must share a single in-process BridgeHub
  const [h1, h2] = await Promise.all([clientA.ensureHub(), clientA.ensureHub()]);
  assert.equal(h1.ok, true);
  assert.equal(h2.ok, true);
  assert.ok(clientA.localHub);

  // Connect mock extension to clientA's in-process hub
  const ws = new WebSocket(`ws://127.0.0.1:${port}/extension?token=${token}`, {
    headers: { Origin: 'chrome-extension://mock-client-test' },
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  t.after(() => ws.close());

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8'));
    if (msg.type === 'request') {
      ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { echo: msg.method, params: msg.params } }));
    }
  });

  // Client A calls directly over in-process localHub and forwards unique _clientId
  const resA = await clientA.call('tabs.list', { from: 'A' });
  assert.equal(resA.echo, 'tabs.list');
  assert.equal(resA.params.from, 'A');
  assert.equal(resA.params._clientId, clientA.clientId);

  // Client B discovers Client A's hub via /health and proxies over HTTP /rpc with its own _clientId
  const clientB = new BridgeClient({
    host: '127.0.0.1',
    port,
    token,
    noSpawn: false,
  });
  assert.notEqual(clientB.clientId, clientA.clientId);
  await clientB.ensureHub();
  assert.equal(clientB.localHub, null);
  const resB = await clientB.call('tabs.list', { from: 'B' });
  assert.equal(resB.echo, 'tabs.list');
  assert.equal(resB.params.from, 'B');
  assert.equal(resB.params._clientId, clientB.clientId);
  await clientB.close();

  // Closing Client A after keep-alive HTTP requests from Client B must finish rapidly (<500ms)
  const t0 = Date.now();
  await clientA.close();
  assert.ok(Date.now() - t0 < 500, `BridgeClient.close() took too long: ${Date.now() - t0}ms`);
});

test('BridgeClient throws clear error when noSpawn=true and hub is unreachable', async () => {
  const port = await getFreePort();
  const client = new BridgeClient({
    host: '127.0.0.1',
    port,
    token: 'unused-token',
    noSpawn: true,
  });
  await assert.rejects(() => client.ensureHub(), /not reachable/i);
});
