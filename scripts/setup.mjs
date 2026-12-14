import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, PROJECT_ROOT, loadConfig } from '../server/config.mjs';

function yamlSingleQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function buildDshBlock({ indent = '    ', nodePath, serverPath, port }) {
  const i0 = indent;
  const i1 = `${indent}  `;
  const i2 = `${indent}    `;
  const i3 = `${indent}      `;
  return [
    `${i0}- id: browser-pilot-mcp`,
    `${i1}name: '@deepseek-ai/dsh-mcp-client'`,
    `${i1}config:`,
    `${i2}args:`,
    `${i3}- ${yamlSingleQuote(serverPath)}`,
    `${i2}command: ${yamlSingleQuote(nodePath)}`,
    `${i2}env:`,
    `${i3}BROWSER_PILOT_PORT: ${yamlSingleQuote(String(port))}`,
    `${i2}serverName: browser-pilot`,
    `${i2}transport: stdio`,
  ];
}

export function installSkill({ sourceDir, targetDir }) {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Skill source directory not found: ${sourceDir}`);
  }
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.cpSync(sourceDir, targetDir, { recursive: true, force: true });
  return { status: 'installed', path: targetDir };
}

function upsertJsonMcpServer(configPath, detectDir, { nodePath, serverPath, port, force = false }) {
  if (!force && !fs.existsSync(configPath) && !fs.existsSync(detectDir)) {
    return { status: 'skipped', path: configPath };
  }

  let data = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw) {
      data = JSON.parse(raw);
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    data = {};
  }
  if (!data.mcpServers || typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers)) {
    data.mcpServers = {};
  }

  delete data.mcpServers['browser-copilot'];
  data.mcpServers['browser-pilot'] = {
    command: nodePath,
    args: [serverPath],
    env: {
      BROWSER_PILOT_PORT: String(port),
    },
  };

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return { status: 'updated', path: configPath };
}

export function upsertAntigravityMcpConfig(configPath, opts) {
  return upsertJsonMcpServer(configPath, path.dirname(path.dirname(configPath)), opts);
}

export function upsertCursorMcpConfig(configPath, opts) {
  return upsertJsonMcpServer(configPath, path.dirname(configPath), opts);
}

export function upsertClaudeCodeMcpConfig(configPath, opts) {
  if (!opts.force && !fs.existsSync(configPath)) {
    return { status: 'skipped', path: configPath };
  }
  return upsertJsonMcpServer(configPath, path.dirname(configPath), opts);
}

export function upsertDshCordisPatch(patchPath, { nodePath, serverPath, port }) {
  if (!fs.existsSync(patchPath)) {
    return { status: 'skipped', path: patchPath };
  }

  const raw = fs.readFileSync(patchPath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.length > 0 ? raw.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const existingIdx = lines.findIndex((line) => /^\s*-\s*id:\s*['"]?(?:browser-pilot-mcp|browser-copilot-mcp)['"]?\s*$/.test(line));
  if (existingIdx !== -1) {
    const indentMatch = lines[existingIdx].match(/^(\s*)-\s*id:/);
    const indent = indentMatch ? indentMatch[1] : '    ';
    const itemRe = new RegExp(`^${indent}-\\s+`);
    let endIdx = existingIdx + 1;
    while (endIdx < lines.length) {
      const line = lines[endIdx];
      if (line.trim() === '' || line.trim().startsWith('#')) {
        endIdx += 1;
        continue;
      }
      if (/^-\s+/.test(line) || itemRe.test(line)) {
        break;
      }
      endIdx += 1;
    }
    const block = buildDshBlock({ indent, nodePath, serverPath, port });
    lines.splice(existingIdx, endIdx - existingIdx, ...block);
    fs.writeFileSync(patchPath, `${lines.join(eol)}${eol}`, 'utf8');
    return { status: 'updated', path: patchPath };
  }

  const insertIdx = lines.findIndex((line) => /^-\s*insert:\s*$/.test(line));
  if (insertIdx !== -1) {
    let endIdx = insertIdx + 1;
    let detectedIndent = null;
    while (endIdx < lines.length) {
      const line = lines[endIdx];
      if (/^-\s+/.test(line)) {
        break;
      }
      if (!detectedIndent) {
        const m = line.match(/^(\s+)-\s+id:/);
        if (m) detectedIndent = m[1];
      }
      endIdx += 1;
    }
    const block = buildDshBlock({ indent: detectedIndent || '    ', nodePath, serverPath, port });
    lines.splice(endIdx, 0, ...block);
    fs.writeFileSync(patchPath, `${lines.join(eol)}${eol}`, 'utf8');
    return { status: 'updated', path: patchPath };
  }

  const block = buildDshBlock({ indent: '    ', nodePath, serverPath, port });
  lines.push('- insert:', ...block);
  fs.writeFileSync(patchPath, `${lines.join(eol)}${eol}`, 'utf8');
  return { status: 'updated', path: patchPath };
}

export async function tryReloadExtension({ host = '127.0.0.1', port, token }) {
  const baseUrl = `http://${host}:${port}`;
  try {
    const healthRes = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (!healthRes.ok) return { reloaded: false, reason: 'hub_not_healthy' };
    const health = await healthRes.json();
    if (!health?.extensionConnected) {
      return { reloaded: false, reason: 'extension_not_connected' };
    }
    const rpcRes = await fetch(`${baseUrl}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ method: 'extension.reload', params: {}, timeoutMs: 5000 }),
      signal: AbortSignal.timeout(6000),
    });
    const rpcData = await rpcRes.json().catch(() => null);
    return { reloaded: Boolean(rpcRes.ok && rpcData?.ok), reason: rpcData?.error || 'ok' };
  } catch {
    return { reloaded: false, reason: 'hub_not_running' };
  }
}

export async function runDoctor(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const projectRoot = options.projectRoot || PROJECT_ROOT;
  const port = options.port || Number((process.env.BROWSER_PILOT_PORT || process.env.BROWSER_COPILOT_PORT)?.trim() || DEFAULT_PORT);
  const host = options.host || '127.0.0.1';
  const tokenFile = options.tokenFile || path.join(projectRoot, '.pilot-token');
  const extCfgFile = options.extensionConfigFile || path.join(projectRoot, 'extension', 'config.local.json');
  const checks = [];

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'Node.js 版本',
    status: nodeMajor >= 20 ? 'ok' : 'fail',
    detail: `v${process.versions.node}${nodeMajor >= 20 ? '' : ' (需要 >= 20)'}`,
  });

  const hasToken = fs.existsSync(tokenFile) && fs.readFileSync(tokenFile, 'utf8').trim().length > 0;
  let extPaired = false;
  let extPort = null;
  if (hasToken && fs.existsSync(extCfgFile)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(extCfgFile, 'utf8'));
      const rawToken = fs.readFileSync(tokenFile, 'utf8').trim();
      extPaired = cfg?.token === rawToken;
      extPort = cfg?.port;
    } catch {
      extPaired = false;
    }
  }
  checks.push({
    name: '本地 Token 与扩展配对文件',
    status: hasToken && extPaired ? 'ok' : 'fail',
    detail: hasToken && extPaired
      ? `已配对 (port=${extPort})`
      : '缺失或不匹配，请运行 npm run setup',
  });

  const installedSkill = path.join(homeDir, '.agents', 'skills', 'browser-pilot', 'SKILL.md');
  checks.push({
    name: 'SKILL.md 安装状态',
    status: fs.existsSync(installedSkill) ? 'ok' : 'warn',
    detail: fs.existsSync(installedSkill) ? installedSkill : '未安装，请运行 npm run setup',
  });

  const antigravityCfg = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
  const dshCfg = path.join(homeDir, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  const cursorCfg = path.join(homeDir, '.cursor', 'mcp.json');
  const claudeCfg = path.join(homeDir, '.claude.json');
  const configuredClients = [];
  if (fs.existsSync(antigravityCfg) && fs.readFileSync(antigravityCfg, 'utf8').includes('"browser-pilot"')) {
    configuredClients.push('Antigravity');
  }
  if (fs.existsSync(dshCfg) && fs.readFileSync(dshCfg, 'utf8').includes('browser-pilot-mcp')) {
    configuredClients.push('dsh');
  }
  if (fs.existsSync(cursorCfg) && fs.readFileSync(cursorCfg, 'utf8').includes('"browser-pilot"')) {
    configuredClients.push('Cursor');
  }
  if (fs.existsSync(claudeCfg) && fs.readFileSync(claudeCfg, 'utf8').includes('"browser-pilot"')) {
    configuredClients.push('Claude Code');
  }
  checks.push({
    name: 'MCP 客户端配置',
    status: configuredClients.length > 0 ? 'ok' : 'warn',
    detail: configuredClients.length > 0 ? configuredClients.join(', ') : '未检测到已配置的客户端，请运行 npm run setup',
  });

  if (options.skipNetwork) {
    return { ok: checks.every((c) => c.status !== 'fail'), checks };
  }

  let hubHealthy = false;
  let extConnected = false;
  let hubDetail = `127.0.0.1:${port} 未监听（启动 Antigravity / dsh 后会自动拉起）`;
  try {
    const res = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const h = await res.json();
      if (h?.service === 'browser-pilot-hub') {
        hubHealthy = true;
        extConnected = Boolean(h.extensionConnected);
        hubDetail = `运行中 v${h.version} (pid=${h.pid})`;
      } else if (h?.service === 'browser-copilot-hub') {
        hubDetail = `检测到旧版 Hub (pid=${h.pid})，请刷新/重启 AI 客户端以切换到新版 browser-pilot`;
      }
    }
  } catch {
    // Hub not running yet
  }
  checks.push({
    name: '本地 Hub 服务',
    status: hubHealthy ? 'ok' : 'warn',
    detail: hubDetail,
  });
  checks.push({
    name: '浏览器扩展连接',
    status: extConnected ? 'ok' : 'warn',
    detail: extConnected
      ? '已连接（可在 Edge 正常使用）'
      : '未连接（请在 edge://extensions/ 确认已加载并启用 Browser Pilot）',
  });

  return { ok: checks.every((c) => c.status !== 'fail'), checks };
}

export async function runSetup(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const projectRoot = options.projectRoot || PROJECT_ROOT;
  const nodePath = options.nodePath || process.execPath;
  const serverPath = path.join(projectRoot, 'server', 'mcp-server.mjs');
  const extensionDir = path.join(projectRoot, 'extension');

  const defaultTokenFile = path.join(projectRoot, '.pilot-token');
  const legacyTokenFile = path.join(projectRoot, '.copilot-token');
  if (!options.tokenFile && !fs.existsSync(defaultTokenFile) && fs.existsSync(legacyTokenFile)) {
    const legacy = fs.readFileSync(legacyTokenFile, 'utf8').trim();
    if (legacy) {
      fs.writeFileSync(defaultTokenFile, `${legacy}\n`, { encoding: 'utf8', mode: 0o600 });
    }
  }

  const config = loadConfig({
    port: options.port,
    tokenFile: options.tokenFile,
    syncExtension: false,
  });

  if (!options.tokenFile && fs.existsSync(defaultTokenFile) && fs.existsSync(legacyTokenFile)) {
    try {
      fs.rmSync(legacyTokenFile, { force: true });
    } catch {
      // Ignore legacy token cleanup failure
    }
  }

  if (options.syncExtension !== false) {
    const localCfgPath = options.extensionConfigFile || path.join(extensionDir, 'config.local.json');
    const content = `${JSON.stringify({ port: config.port, token: config.token }, null, 2)}\n`;
    fs.writeFileSync(localCfgPath, content, { encoding: 'utf8', mode: 0o600 });
  }

  const skillResult = installSkill({
    sourceDir: path.join(projectRoot, 'skills', 'browser-pilot'),
    targetDir: path.join(homeDir, '.agents', 'skills', 'browser-pilot'),
  });
  const legacySkillDir = path.join(homeDir, '.agents', 'skills', 'browser-copilot');
  if (fs.existsSync(legacySkillDir)) {
    fs.rmSync(legacySkillDir, { recursive: true, force: true });
  }

  const clientOpts = { nodePath, serverPath, port: config.port };
  const antigravityResult = upsertAntigravityMcpConfig(
    path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    clientOpts
  );
  const dshResult = upsertDshCordisPatch(
    path.join(homeDir, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    clientOpts
  );
  const cursorResult = upsertCursorMcpConfig(
    path.join(homeDir, '.cursor', 'mcp.json'),
    clientOpts
  );
  const claudeCodeResult = upsertClaudeCodeMcpConfig(
    path.join(homeDir, '.claude.json'),
    clientOpts
  );

  let reloadResult = { reloaded: false, reason: 'not_requested' };
  if (options.reload) {
    reloadResult = await tryReloadExtension({
      host: config.host,
      port: config.port,
      token: config.token,
    });
  }

  return {
    port: config.port,
    nodePath,
    extensionDir,
    skill: skillResult,
    antigravity: antigravityResult,
    dsh: dshResult,
    cursor: cursorResult,
    claudeCode: claudeCodeResult,
    reload: reloadResult,
  };
}

function parseCliArgs(argv) {
  const opts = { reload: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--reload') {
      opts.reload = true;
    } else if (arg === '--check' || arg === '--doctor') {
      opts.check = true;
    } else if (arg === '--port' && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p > 0 && p <= 65535) {
        opts.port = p;
      }
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  if (cliOpts.check) {
    runDoctor({ port: cliOpts.port })
      .then((res) => {
        console.log('Browser Pilot 自检结果：');
        for (const item of res.checks) {
          const tag = item.status === 'ok' ? '[OK]' : (item.status === 'warn' ? '[WARN]' : '[FAIL]');
          console.log(`- ${tag} ${item.name}: ${item.detail}`);
        }
        if (!res.ok) process.exit(1);
      })
      .catch((err) => {
        console.error('Doctor failed:', err?.stack || err?.message || err);
        process.exit(1);
      });
  } else {
    runSetup(cliOpts)
      .then((res) => {
        console.log('Browser Pilot 安装完成：');
        console.log(`- Node: ${res.nodePath}`);
        console.log(`- 本机 Hub 端口: ${res.port} (Token 已自动写入 .pilot-token 与 extension/config.local.json)`);
        console.log(`- SKILL: [${res.skill.status}] ${res.skill.path}`);
        console.log(`- Antigravity MCP: [${res.antigravity.status}] ${res.antigravity.path}`);
        console.log(`- dsh MCP: [${res.dsh.status}] ${res.dsh.path}`);
        console.log(`- Cursor MCP: [${res.cursor.status}] ${res.cursor.path}`);
        console.log(`- Claude Code MCP: [${res.claudeCode.status}] ${res.claudeCode.path}`);
        if (res.reload.reason !== 'not_requested') {
          console.log(`- 扩展热重载: ${res.reload.reloaded ? '已自动重载' : `跳过 (${res.reload.reason})`}`);
        }
        console.log('\n下一步（仅首次需要）：');
        console.log('1. 打开 edge://extensions/ -> 开启「开发人员模式」-> 点击「加载解压缩的扩展」');
        console.log(`2. 选择目录: ${res.extensionDir}`);
        console.log('3. 重启 Antigravity / dsh / Cursor 使 MCP 配置生效；遇到问题可运行 npm run doctor。');
      })
      .catch((err) => {
        console.error('Setup failed:', err?.stack || err?.message || err);
        process.exit(1);
      });
  }
}
