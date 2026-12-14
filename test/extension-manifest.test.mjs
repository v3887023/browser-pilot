import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(buf.subarray(0, 8).equals(sig), true, `${filePath} must have valid PNG signature`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test('extension manifest.json is valid MV3 with real icons and no CSP violations', () => {
  const manifestPath = path.join(EXT_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.type, 'module');
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.action.default_popup)));

  for (const [sizeStr, relPath] of Object.entries(manifest.icons)) {
    const full = path.join(EXT_DIR, relPath);
    assert.ok(fs.existsSync(full), `Missing icon ${relPath}`);
    const dims = readPngDimensions(full);
    const expected = Number(sizeStr);
    assert.equal(dims.width, expected);
    assert.equal(dims.height, expected);
  }

  for (const prefix of ['icon', 'icon-on', 'icon-active']) {
    for (const size of [16, 32, 48, 128]) {
      const p = path.join(EXT_DIR, 'icons', `${prefix}-${size}.png`);
      assert.ok(fs.existsSync(p), `Missing dynamic icon ${prefix}-${size}.png`);
      const dims = readPngDimensions(p);
      assert.equal(dims.width, size);
      assert.equal(dims.height, size);
    }
  }

  // Popup HTML must have no inline scripts or inline on* handlers
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, manifest.action.default_popup), 'utf8');
  assert.doesNotMatch(popupHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(popupHtml, /\son[a-z]+\s*=/i);

  // Syntax check all JS/MJS files
  const filesToCheck = [
    'server/config.mjs',
    'server/protocol.mjs',
    'server/snapshot-format.mjs',
    'server/bridge-hub.mjs',
    'server/bridge-client.mjs',
    'server/mcp-tools.mjs',
    'server/mcp-server.mjs',
    'extension/shared/snapshot-core.js',
    'extension/content/overlay.js',
    'extension/background/debugger-manager.js',
    'extension/background/tab-manager.js',
    'extension/background/snapshot-engine.js',
    'extension/background/action-executor.js',
    'extension/background/service-worker.js',
    'extension/popup/popup.js',
    'scripts/generate-icons.mjs',
    'scripts/live-regression.mjs',
    'scripts/setup.mjs',
  ];

  for (const rel of filesToCheck) {
    execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'pipe' });
  }
});
