import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { HUB_VERSION, timingSafeTokenEqual } from './config.mjs';
import { MSG_TYPES, isAllowedWsOrigin, formatErrorMessage } from './protocol.mjs';

const HEARTBEAT_INTERVAL_MS = 20000;
const HEARTBEAT_STALE_MS = 45000;
const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10MB for screenshots

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function extractBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return '';
  return auth.slice(7).trim();
}

export class BridgeHub {
  constructor({ host = '127.0.0.1', port = 19222, token } = {}) {
    if (!token) {
      throw new Error('BridgeHub requires a non-empty token');
    }
    this.host = host;
    this.port = port;
    this.token = token;

    this.extensionWs = null;
    this.extensionInfo = null;
    this.lastPongAt = 0;
    this.pending = new Map();
    this.closed = false;

    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES });
    this.server = http.createServer((req, res) => {
      this._handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: formatErrorMessage(err) });
        }
      });
    });

    this.server.on('upgrade', (req, socket, head) => {
      this._handleUpgrade(req, socket, head);
    });

    this.heartbeatTimer = setInterval(() => this._tickHeartbeat(), HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  async listen() {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        this.server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.port, this.host);
    });
    return this.getAddress();
  }

  getAddress() {
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') {
      return { host: this.host, port: this.port };
    }
    return { host: addr.address, port: addr.port };
  }

  isExtensionConnected() {
    return Boolean(this.extensionWs && this.extensionWs.readyState === WebSocket.OPEN);
  }

  async _handleHttp(req, res) {
    const url = new URL(req.url || '/', `http://${this.host}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'browser-copilot-hub',
        version: HUB_VERSION,
        pid: process.pid,
        extensionConnected: this.isExtensionConnected(),
        extensionInfo: this.extensionInfo,
      });
    }

    if (req.method === 'POST' && url.pathname === '/rpc') {
      const provided = extractBearerToken(req);
      if (!timingSafeTokenEqual(provided, this.token)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid bearer token' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: formatErrorMessage(err) });
      }
      const { method, params = {}, timeoutMs = 30000 } = body || {};
      if (!method || typeof method !== 'string') {
        return sendJson(res, 400, { ok: false, error: 'Missing RPC method' });
      }
      try {
        const result = await this.callExtension(method, params, timeoutMs);
        return sendJson(res, 200, { ok: true, result });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: formatErrorMessage(err) });
      }
    }

    if (req.method === 'POST' && url.pathname === '/shutdown') {
      const provided = extractBearerToken(req);
      if (!timingSafeTokenEqual(provided, this.token)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid bearer token' });
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(JSON.stringify({ ok: true, shuttingDown: true }));
      setTimeout(() => {
        this.close().catch(() => {});
      }, 20);
      return;
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  _handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url || '/', `http://${this.host}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname !== '/extension') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (!isAllowedWsOrigin(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const queryToken = url.searchParams.get('token') || '';
    const headerToken = extractBearerToken(req);
    const provided = queryToken || headerToken;
    if (!timingSafeTokenEqual(provided, this.token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this._attachExtensionSocket(ws);
    });
  }

  _attachExtensionSocket(ws) {
    if (this.extensionWs && this.extensionWs !== ws) {
      const stale = this.extensionWs;
      this.extensionWs = null;
      this._rejectAllPending('Extension reconnected; previous socket replaced');
      try {
        stale.close(1000, 'Replaced by newer extension connection');
      } catch {
        // Ignore close error
      }
    }

    this.extensionWs = ws;
    this.extensionInfo = null;
    this.lastPongAt = Date.now();

    ws.on('message', (raw) => {
      if (this.extensionWs !== ws) return;
      this.lastPongAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === MSG_TYPES.HELLO) {
        this.extensionInfo = {
          browser: msg.browser || 'chromium',
          extensionVersion: msg.extensionVersion || 'unknown',
          connectedAt: new Date().toISOString(),
        };
        return;
      }

      if (msg.type === MSG_TYPES.PING) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: MSG_TYPES.PONG, ts: Date.now() }));
        }
        return;
      }

      if (msg.type === MSG_TYPES.PONG) {
        return;
      }

      if (msg.type === MSG_TYPES.RESPONSE && msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(new Error(msg.error || 'Extension call failed'));
        }
      }
    });

    ws.on('close', () => {
      if (this.extensionWs === ws) {
        this.extensionWs = null;
        this.extensionInfo = null;
        this._rejectAllPending('Browser Copilot extension disconnected');
      }
    });

    ws.on('error', () => {
      // Handled by close
    });
  }

  _tickHeartbeat() {
    if (!this.isExtensionConnected()) return;
    if (Date.now() - this.lastPongAt > HEARTBEAT_STALE_MS) {
      try {
        this.extensionWs.terminate();
      } catch {
        // Ignore
      }
      this.extensionWs = null;
      this.extensionInfo = null;
      this._rejectAllPending('Browser Copilot extension heartbeat timed out');
      return;
    }
    try {
      this.extensionWs.send(JSON.stringify({ type: MSG_TYPES.PING, ts: Date.now() }));
    } catch {
      // Ignore send failure; close listener will clean up
    }
  }

  _rejectAllPending(reason) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  callExtension(method, params = {}, timeoutMs = 30000) {
    if (!this.isExtensionConnected()) {
      return Promise.reject(
        new Error(
          'Browser Copilot extension is not connected. Open Edge/Chrome and verify the Browser Copilot extension is enabled in edge://extensions/.'
        )
      );
    }

    const id = crypto.randomUUID();
    const safeTimeout = Math.max(500, Math.min(Number(timeoutMs) || 30000, 120000));

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Extension RPC "${method}" timed out after ${safeTimeout}ms`));
      }, safeTimeout);

      this.pending.set(id, { resolve, reject, timer });

      try {
        this.extensionWs.send(
          JSON.stringify({
            type: MSG_TYPES.REQUEST,
            id,
            method,
            params,
          })
        );
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Failed to send RPC "${method}": ${formatErrorMessage(err)}`));
      }
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeatTimer);
    this._rejectAllPending('BridgeHub closed');
    if (this.extensionWs) {
      try {
        this.extensionWs.close(1000, 'Hub shutting down');
      } catch {
        // Ignore
      }
      this.extensionWs = null;
    }
    this.server.closeIdleConnections?.();
    await new Promise((resolve) => {
      this.wss.close(() => {
        this.server.close(() => resolve());
      });
      this.server.closeAllConnections?.();
    });
  }
}
