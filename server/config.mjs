import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const TOKEN_FILE = path.join(PROJECT_ROOT, '.pilot-token');
const LEGACY_TOKEN_FILE = path.join(PROJECT_ROOT, '.copilot-token');
export const EXTENSION_LOCAL_CONFIG_FILE = path.join(PROJECT_ROOT, 'extension', 'config.local.json');
export const HUB_VERSION = '1.0.0';
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 19222;

export function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export function timingSafeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function readOrCreateTokenFile(tokenFilePath = TOKEN_FILE) {
  try {
    if (fs.existsSync(tokenFilePath)) {
      const existing = fs.readFileSync(tokenFilePath, 'utf8').trim();
      if (existing.length > 0) return existing;
    }
    if (tokenFilePath === TOKEN_FILE && fs.existsSync(LEGACY_TOKEN_FILE)) {
      const legacy = fs.readFileSync(LEGACY_TOKEN_FILE, 'utf8').trim();
      if (legacy.length > 0) {
        fs.writeFileSync(tokenFilePath, `${legacy}\n`, { encoding: 'utf8', mode: 0o600 });
        return legacy;
      }
    }
  } catch {
    // Fall through to generate new token
  }
  const token = generateToken();
  try {
    fs.writeFileSync(tokenFilePath, `${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return token;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const existing = fs.readFileSync(tokenFilePath, 'utf8').trim();
      if (existing.length > 0) return existing;
    }
    throw err;
  }
}

export function loadConfig(overrides = {}) {
  const host = overrides.host || DEFAULT_HOST;
  const envPort = (process.env.BROWSER_PILOT_PORT || process.env.BROWSER_COPILOT_PORT)?.trim();
  const rawPort = overrides.port !== undefined
    ? overrides.port
    : (envPort ? envPort : DEFAULT_PORT);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid BROWSER_PILOT_PORT: ${rawPort}`);
  }

  const tokenFile = overrides.tokenFile || TOKEN_FILE;
  const envToken = (process.env.BROWSER_PILOT_TOKEN || process.env.BROWSER_COPILOT_TOKEN)?.trim();
  const token = overrides.token !== undefined
    ? String(overrides.token)
    : (envToken || readOrCreateTokenFile(tokenFile));

  const noSpawn = overrides.noSpawn !== undefined
    ? Boolean(overrides.noSpawn)
    : (process.env.BROWSER_PILOT_NO_SPAWN === '1' || process.env.BROWSER_COPILOT_NO_SPAWN === '1');

  if (overrides.syncExtension !== false && port > 0 && token && !noSpawn) {
    syncExtensionLocalConfig({ port, token });
  }

  return {
    host,
    port,
    token,
    noSpawn,
    tokenFile,
  };
}

export function syncExtensionLocalConfig({ port, token }, filePath = EXTENSION_LOCAL_CONFIG_FILE) {
  if (!port || port <= 0 || !token) return;
  try {
    const nextContent = `${JSON.stringify({ port, token }, null, 2)}\n`;
    if (fs.existsSync(filePath)) {
      const existing = fs.readFileSync(filePath, 'utf8');
      if (existing === nextContent) return;
    }
    fs.writeFileSync(filePath, nextContent, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Ignore if extension folder is read-only
  }
}
