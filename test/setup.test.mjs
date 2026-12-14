import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  installSkill,
  runDoctor,
  runSetup,
  upsertAntigravityMcpConfig,
  upsertClaudeCodeMcpConfig,
  upsertCursorMcpConfig,
  upsertDshCordisPatch,
} from '../scripts/setup.mjs';
import { PROJECT_ROOT } from '../server/config.mjs';

test('installSkill copies SKILL.md into target directory', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-skill-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const targetDir = path.join(tmp, '.agents', 'skills', 'browser-pilot');
  const res = installSkill({
    sourceDir: path.join(PROJECT_ROOT, 'skills', 'browser-pilot'),
    targetDir,
  });

  assert.equal(res.status, 'installed');
  assert.equal(fs.existsSync(path.join(targetDir, 'SKILL.md')), true);
});

test('upsertAntigravityMcpConfig preserves existing servers and omits hardcoded token', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-ag-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const missingPath = path.join(tmp, 'no-gemini', 'config', 'mcp_config.json');
  assert.equal(
    upsertAntigravityMcpConfig(missingPath, { nodePath: 'node', serverPath: 's.mjs', port: 19222 }).status,
    'skipped'
  );

  const cfgPath = path.join(tmp, '.gemini', 'config', 'mcp_config.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      mcpServers: {
        pencil: { command: 'pencil.exe', args: [] },
        'browser-copilot': { command: 'old-node', args: ['old.mjs'] },
      },
    }, null, 2),
    'utf8'
  );

  const res = upsertAntigravityMcpConfig(cfgPath, {
    nodePath: 'D:\\nodejs\\node.exe',
    serverPath: 'G:\\repo\\server\\mcp-server.mjs',
    port: 19222,
  });
  assert.equal(res.status, 'updated');

  const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(parsed.mcpServers.pencil, { command: 'pencil.exe', args: [] });
  assert.equal('browser-copilot' in parsed.mcpServers, false);
  assert.deepEqual(parsed.mcpServers['browser-pilot'], {
    command: 'D:\\nodejs\\node.exe',
    args: ['G:\\repo\\server\\mcp-server.mjs'],
    env: { BROWSER_PILOT_PORT: '19222' },
  });
  assert.equal('BROWSER_PILOT_TOKEN' in parsed.mcpServers['browser-pilot'].env, false);
});

test('upsertDshCordisPatch inserts, updates idempotently, and preserves comments & other entries', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-dsh-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const patchPath = path.join(tmp, 'cordis.patch.yml');
  assert.equal(
    upsertDshCordisPatch(patchPath, { nodePath: 'node', serverPath: 's.mjs', port: 19222 }).status,
    'skipped'
  );

  // Case 1: existing - insert: section with pencil + comment
  fs.writeFileSync(
    patchPath,
    [
      '# Keep this comment',
      '- id: ui-chat',
      '  config:',
      '    enabled: true',
      '- insert:',
      '    - id: cc-switch-mcp-pencil',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: pencil',
      '',
    ].join('\n'),
    'utf8'
  );

  upsertDshCordisPatch(patchPath, {
    nodePath: 'D:\\nodejs\\node.exe',
    serverPath: 'G:\\repo\\server\\mcp-server.mjs',
    port: 19222,
  });

  const first = fs.readFileSync(patchPath, 'utf8');
  assert.match(first, /# Keep this comment/);
  assert.match(first, /id: cc-switch-mcp-pencil/);
  assert.match(first, /id: browser-pilot-mcp/);
  assert.doesNotMatch(first, /BROWSER_PILOT_TOKEN/);

  // Case 2: updating existing block replaces it cleanly without duplicating
  upsertDshCordisPatch(patchPath, {
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    serverPath: 'C:\\tools\\server\\mcp-server.mjs',
    port: 19333,
  });
  const second = fs.readFileSync(patchPath, 'utf8');
  assert.equal(second.match(/id: browser-pilot-mcp/g)?.length, 1);
  assert.match(second, /BROWSER_PILOT_PORT: '19333'/);
  assert.match(second, /id: cc-switch-mcp-pencil/);

  // Case 3: legacy browser-copilot-mcp entry is migrated in-place to browser-pilot-mcp
  fs.writeFileSync(
    patchPath,
    [
      '- insert:',
      '    - id: browser-copilot-mcp',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: browser-copilot',
      '',
    ].join('\n'),
    'utf8'
  );
  upsertDshCordisPatch(patchPath, {
    nodePath: 'node',
    serverPath: 's.mjs',
    port: 19444,
  });
  const migrated = fs.readFileSync(patchPath, 'utf8');
  assert.doesNotMatch(migrated, /browser-copilot-mcp/);
  assert.equal(migrated.match(/id: browser-pilot-mcp/g)?.length, 1);
  assert.match(migrated, /BROWSER_PILOT_PORT: '19444'/);
});

test('runSetup provisions token, local config, skill, and MCP entries in isolated homeDir', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-runsetup-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, 'home');
  fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.dsh', 'profiles', 'desktop'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), '- id: ui-chat\n', 'utf8');

  const legacySkillDir = path.join(homeDir, '.agents', 'skills', 'browser-copilot');
  fs.mkdirSync(legacySkillDir, { recursive: true });
  fs.writeFileSync(path.join(legacySkillDir, 'SKILL.md'), '# legacy', 'utf8');

  const tokenFile = path.join(tmp, '.pilot-token');
  const extensionConfigFile = path.join(tmp, 'config.local.json');

  const res = await runSetup({
    homeDir,
    nodePath: process.execPath,
    port: 19222,
    tokenFile,
    extensionConfigFile,
  });

  assert.equal(res.skill.status, 'installed');
  assert.equal(fs.existsSync(legacySkillDir), false);
  assert.equal(res.antigravity.status, 'updated');
  assert.equal(res.dsh.status, 'updated');
  assert.equal(fs.existsSync(tokenFile), true);
  assert.equal(fs.existsSync(extensionConfigFile), true);

  const extCfg = JSON.parse(fs.readFileSync(extensionConfigFile, 'utf8'));
  assert.equal(extCfg.port, 19222);
  assert.equal(extCfg.token, fs.readFileSync(tokenFile, 'utf8').trim());

  const doc = await runDoctor({
    homeDir,
    tokenFile,
    extensionConfigFile,
    skipNetwork: true,
  });
  assert.equal(doc.ok, true);
});

test('upsertCursorMcpConfig and upsertClaudeCodeMcpConfig preserve existing entries', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-other-clients-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cursorPath = path.join(tmp, '.cursor', 'mcp.json');
  assert.equal(upsertCursorMcpConfig(cursorPath, { nodePath: 'node', serverPath: 's.mjs', port: 19222 }).status, 'skipped');
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
  assert.equal(upsertCursorMcpConfig(cursorPath, { nodePath: 'node', serverPath: 's.mjs', port: 19222 }).status, 'updated');
  const cursorParsed = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
  assert.equal(cursorParsed.mcpServers['browser-pilot'].env.BROWSER_PILOT_PORT, '19222');

  const claudePath = path.join(tmp, '.claude.json');
  assert.equal(upsertClaudeCodeMcpConfig(claudePath, { nodePath: 'node', serverPath: 's.mjs', port: 19222 }).status, 'skipped');
  fs.writeFileSync(claudePath, JSON.stringify({ theme: 'dark', mcpServers: {} }), 'utf8');
  assert.equal(upsertClaudeCodeMcpConfig(claudePath, { nodePath: 'node', serverPath: 's.mjs', port: 19222 }).status, 'updated');
  const claudeParsed = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
  assert.equal(claudeParsed.theme, 'dark');
  assert.equal(claudeParsed.mcpServers['browser-pilot'].env.BROWSER_PILOT_PORT, '19222');
});
