import crypto from 'node:crypto';
import { HUB_VERSION } from './config.mjs';
import { BridgeHub } from './bridge-hub.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class BridgeClient {
  constructor(config) {
    this.config = config;
    this.clientId = config.clientId || `client-${crypto.randomUUID().slice(0, 8)}`;
    this.localHub = null;
    this._ensurePromise = null;
  }

  get baseUrl() {
    return `http://${this.config.host}:${this.config.port}`;
  }

  async checkHealth() {
    try {
      const res = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(1200),
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data?.service !== 'browser-copilot-hub') return null;
      return data;
    } catch {
      return null;
    }
  }

  async shutdownExistingHub() {
    try {
      await fetch(`${this.baseUrl}/shutdown`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.token}`,
        },
        signal: AbortSignal.timeout(1200),
      });
    } catch {
      // Ignore shutdown error
    }
  }

  async waitForExtensionIfFresh(maxMs = 2500) {
    if (!this.localHub || this.localHub.isExtensionConnected()) return;
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      if (this.localHub.isExtensionConnected()) return;
      await sleep(150);
    }
  }

  async ensureHub() {
    if (this.localHub) {
      return {
        ok: true,
        service: 'browser-copilot-hub',
        version: HUB_VERSION,
        pid: process.pid,
        extensionConnected: this.localHub.isExtensionConnected(),
      };
    }

    if (this._ensurePromise) {
      return await this._ensurePromise;
    }

    this._ensurePromise = this._ensureHubImpl();
    try {
      return await this._ensurePromise;
    } finally {
      this._ensurePromise = null;
    }
  }

  async _ensureHubImpl() {
    const existing = await this.checkHealth();
    if (existing) {
      if (existing.version === HUB_VERSION || this.config.noSpawn) {
        return existing;
      }
      await this.shutdownExistingHub();
      await sleep(250);
    }

    if (this.config.noSpawn) {
      throw new Error(
        `BridgeHub is not reachable at ${this.baseUrl} and BROWSER_COPILOT_NO_SPAWN=1 is set.`
      );
    }

    // Host BridgeHub in-process so it lives inside Antigravity's process tree (survives Job Objects)
    const hub = new BridgeHub({
      host: this.config.host,
      port: this.config.port,
      token: this.config.token,
    });

    try {
      await hub.listen();
      this.localHub = hub;
      await this.waitForExtensionIfFresh(2500);
      return {
        ok: true,
        service: 'browser-copilot-hub',
        version: HUB_VERSION,
        pid: process.pid,
        extensionConnected: hub.isExtensionConnected(),
      };
    } catch (err) {
      await hub.close().catch(() => {});
      if (err?.code === 'EADDRINUSE') {
        const peer = await this.checkHealth();
        if (peer) {
          if (peer.version !== HUB_VERSION) {
            throw new Error(
              `Port ${this.config.port} is occupied by incompatible BridgeHub v${peer.version} (expected v${HUB_VERSION}).`
            );
          }
          return peer;
        }
      }
      throw err;
    }
  }

  async call(method, params = {}, timeoutMs = 30000) {
    await this.ensureHub();
    const callParams =
      params && typeof params === 'object'
        ? (params._clientId ? params : { ...params, _clientId: this.clientId })
        : { _clientId: this.clientId };

    if (this.localHub) {
      if (!this.localHub.isExtensionConnected()) {
        await this.waitForExtensionIfFresh(2000);
      }
      return await this.localHub.callExtension(method, callParams, timeoutMs);
    }

    const res = await fetch(`${this.baseUrl}/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.token}`,
      },
      body: JSON.stringify({ method, params: callParams, timeoutMs }),
      signal: AbortSignal.timeout(Math.max(5000, timeoutMs + 3000)),
    });

    const raw = await res.text();
    let data;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      throw new Error(`Hub RPC returned non-JSON response (HTTP ${res.status}): ${raw.slice(0, 200)}`);
    }
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `Hub RPC error (${res.status})`);
    }
    return data.result;
  }

  async close() {
    if (this.localHub) {
      const hub = this.localHub;
      this.localHub = null;
      await hub.close();
    }
  }
}
