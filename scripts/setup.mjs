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
    `${i0}- id: browser-copilot-mcp`,
    `${i1}name: '@deepseek-ai/dsh-mcp-client'`,
    `${i1}config:`,
    `${i2}args:`,
    `${i3}- ${yamlSingleQuote(serverPath)}`,
    `${i2}command: ${yamlSingleQuote(nodePath)}`,
    `${i2}env:`,
    `${i3}BROWSER_COPILOT_PORT: ${yamlSingleQuote(String(port))}`,
    `${i2}serverName: browser-copilot`,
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

export function upsertAntigravityMcpConfig(configPath, { nodePath, serverPath, port, force = false }) {
  const geminiRoot = path.dirname(path.dirname(configPath));
  if (!force && !fs.existsSync(configPath) && !fs.existsSync(geminiRoot)) {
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

  data.mcpServers['browser-copilot'] = {
    command: nodePath,
    args: [serverPath],
    env: {
      BROWSER_COPILOT_PORT: String(port),
    },
  };

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return { status: 'updated', path: configPath };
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

  const existingIdx = lines.findIndex((line) => /^\s*-\s*id:\s*['"]?browser-copilot-mcp['"]?\s*$/.test(line));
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

export async function runSetup(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const projectRoot = options.projectRoot || PROJECT_ROOT;
  const nodePath = options.nodePath || process.execPath;
  const serverPath = path.join(projectRoot, 'server', 'mcp-server.mjs');
  const extensionDir = path.join(projectRoot, 'extension');

  const config = loadConfig({
    port: options.port,
    tokenFile: options.tokenFile,
    syncExtension: false,
  });

  if (options.syncExtension !== false) {
    const localCfgPath = options.extensionConfigFile || path.join(extensionDir, 'config.local.json');
    const content = `${JSON.stringify({ port: config.port, token: config.token }, null, 2)}\n`;
    fs.writeFileSync(localCfgPath, content, { encoding: 'utf8', mode: 0o600 });
  }

  const skillResult = installSkill({
    sourceDir: path.join(projectRoot, 'skills', 'browser-copilot'),
    targetDir: path.join(homeDir, '.agents', 'skills', 'browser-copilot'),
  });

  const antigravityResult = upsertAntigravityMcpConfig(
    path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    { nodePath, serverPath, port: config.port }
  );

  const dshResult = upsertDshCordisPatch(
    path.join(homeDir, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    { nodePath, serverPath, port: config.port }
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
    reload: reloadResult,
  };
}

function parseCliArgs(argv) {
  const opts = { reload: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--reload') {
      opts.reload = true;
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
  runSetup(parseCliArgs(process.argv.slice(2)))
    .then((res) => {
      console.log('Browser Copilot 安装完成：');
      console.log(`- Node: ${res.nodePath}`);
      console.log(`- 本机 Hub 端口: ${res.port} (Token 已自动写入 .copilot-token 与 extension/config.local.json)`);
      console.log(`- SKILL: [${res.skill.status}] ${res.skill.path}`);
      console.log(`- Antigravity MCP: [${res.antigravity.status}] ${res.antigravity.path}`);
      console.log(`- dsh MCP: [${res.dsh.status}] ${res.dsh.path}`);
      if (res.reload.reason !== 'not_requested') {
        console.log(`- 扩展热重载: ${res.reload.reloaded ? '已自动重载' : `跳过 (${res.reload.reason})`}`);
      }
      console.log('\n下一步（仅首次需要）：');
      console.log(`1. 打开 edge://extensions/ -> 开启「开发人员模式」-> 点击「加载解压缩的扩展」`);
      console.log(`2. 选择目录: ${res.extensionDir}`);
      console.log('3. 重启 Antigravity / dsh 使 MCP 配置生效。');
    })
    .catch((err) => {
      console.error('Setup failed:', err?.stack || err?.message || err);
      process.exit(1);
    });
}
