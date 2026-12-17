import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuditHook } from '../server/audit-hook.mjs';

test('default mode is off and performs no file IO', async () => {
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {});
  assert.equal(hook.mode, 'off');
  assert.equal(hook.resolveTarget(), null);

  const fn = hook.wrap('browser_click', async (args) => ({
    content: [{ type: 'text', text: `clicked ${args.selector}` }],
  }));
  const res = await fn({ selector: '#ok' });
  assert.equal(res.content[0].text, 'clicked #ok');
});

test('control file mode skips when missing, disabled, or expired, and logs when enabled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-audit-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');

  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  assert.equal(hook.mode, 'control');

  const wrappedClick = hook.wrap('browser_click', async () => ({
    content: [
      { type: 'image', data: 'A'.repeat(1000), mimeType: 'image/png' },
      { type: 'text', text: 'Clicked 提交审核' },
    ],
  }));

  await wrappedClick({ text: '提交审核', password: 'secret' });
  assert.equal(fs.existsSync(logPath), false);

  fs.writeFileSync(ctrlPath, JSON.stringify({ enabled: false, log_path: logPath }), 'utf8');
  await wrappedClick({ text: '提交审核' });
  assert.equal(fs.existsSync(logPath), false);

  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, log_path: logPath, expires_at: new Date(Date.now() - 10000).toISOString() }),
    'utf8'
  );
  await wrappedClick({ text: '提交审核' });
  assert.equal(fs.existsSync(logPath), false);

  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({
      enabled: true,
      run_id: 'run-test-1',
      log_path: logPath,
      expires_at: new Date(Date.now() + 60000).toISOString(),
    }),
    'utf8'
  );
  await wrappedClick({ text: '提交审核', password: 'my-secret-password' });
  assert.equal(fs.existsSync(logPath), true);
  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.run_id, 'run-test-1');
  assert.equal(entry.tool, 'browser_click');
  assert.equal(entry.ok, true);
  assert.equal(entry.args.password, '***REDACTED***');
  assert.ok(entry.result_summary.includes('[image/image/png 1000 chars]'));
  assert.ok(!entry.result_summary.includes('AAAA'));
  assert.ok(entry.risk_flags.includes('high_risk_keyword'));
});

test('fixed --audit-log flag logs directly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-audit-fixed-'));
  const logPath = path.join(dir, 'fixed.jsonl');
  const hook = createAuditHook(['node', 'mcp-server.mjs', '--audit-log', logPath], {});
  assert.equal(hook.mode, 'fixed');

  const wrappedEval = hook.wrap('browser_eval', async () => ({
    content: [{ type: 'text', text: 'ok' }],
  }));
  await wrappedEval({ expression: '1+1' });
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.tool, 'browser_eval');
  assert.ok(entry.risk_flags.includes('eval'));
});

test('wrapBridge captures pre-click frame and exact percentage marker when enabled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-bridge-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-bridge-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );

  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });

  const fakeBridge = {
    async call(method, params) {
      if (method === 'action.screenshot') {
        return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      }
      if (method === 'action.eval') {
        return { value: { w: 1200, h: 800 } };
      }
      if (method === 'action.click') {
        return { tabId: 1, x: 600, y: 200, label: '版本升级', ref: '@e5' };
      }
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedClick = hook.wrap('browser_click', async (args) => {
    const res = await bridged.call('action.click', args, 30000);
    return { content: [{ type: 'text', text: `Clicked ${res.ref}` }] };
  });

  await wrappedClick({ ref: '@e5' });
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.frame_file, 'audit_frames/0001_browser_click.jpg');
  assert.equal(fs.existsSync(path.join(dir, entry.frame_file)), true);
  assert.equal(entry.marker.x_pct, 50);
  assert.equal(entry.marker.y_pct, 25);
  assert.equal(entry.marker.label, '版本升级');
  assert.equal(entry.post_frame_file, 'audit_frames/0002_browser_click_after.jpg');
  assert.equal(fs.existsSync(path.join(dir, entry.post_frame_file)), true);
});

test('browser_upload_file risk flag and audit frame capture on DOM.setFileInputFiles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-upload-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-upload-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  const fakeBridge = {
    async call(method) {
      if (method === 'action.screenshot') {
        return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      }
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedUpload = hook.wrap('browser_upload_file', async (args) => {
    await bridged.call('debugger.cdp', { tabId: 1, method: 'DOM.setFileInputFiles', params: { nodeId: 10, files: [args.filePath] } });
    return { content: [{ type: 'text', text: 'Attached' }] };
  });
  await wrappedUpload({ filePath: '/tmp/test.apk' });
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.ok(entry.risk_flags.includes('file_upload'));
  assert.equal(entry.marker.kind, 'upload');
  assert.equal(entry.marker.label, 'test.apk');
  assert.equal(entry.frame_file, 'audit_frames/0001_browser_upload_file.jpg');
});

test('pure-scroll action.batch splits into chunks and records extra_frames', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-batch-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-batch-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  let batchCalls = 0;
  const fakeBridge = {
    async call(method, params) {
      if (method === 'action.batch') {
        batchCalls += 1;
        return { tabId: 1, count: params.steps.length };
      }
      if (method === 'action.screenshot') {
        return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      }
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedBatch = hook.wrap('browser_batch', async (args) => {
    await bridged.call('action.batch', args, 30000);
    return { content: [{ type: 'text', text: 'Batch done' }] };
  });

  await wrappedBatch({
    tabId: 1,
    steps: [
      { action: 'scroll', direction: 'down', amount: 600 },
      { action: 'scroll', direction: 'down', amount: 600 },
      { action: 'scroll', direction: 'down', amount: 600 },
      { action: 'scroll', direction: 'down', amount: 600 },
      { action: 'scroll', direction: 'down', amount: 600 },
    ],
  });

  assert.equal(batchCalls, 3);
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.extra_frames.length, 3);
  assert.equal(entry.extra_frames[0].marker.kind, 'scroll');
  assert.equal(entry.extra_frames[0].marker.label, '向下滚动页面');
  assert.equal(fs.existsSync(path.join(dir, entry.extra_frames[2].frame_file)), true);
});

test('tabs.open waits through mid-redirect eval error and loading state before screenshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-open-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-open-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  let evalCount = 0;
  let shotEvalCount = 0;
  const fakeBridge = {
    async call(method) {
      if (method === 'tabs.open') return { tabId: 9, url: 'https://portal-b.example.com/apps/list' };
      if (method === 'action.eval') {
        evalCount += 1;
        if (evalCount === 1) throw new Error('Execution context was destroyed');
        if (evalCount === 2) return { value: false };
        return { value: true };
      }
      if (method === 'action.screenshot') {
        shotEvalCount = evalCount;
        return { tabId: 9, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      }
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedOpen = hook.wrap('browser_open_tab', async (args) => {
    await bridged.call('tabs.open', args, 30000);
    return { content: [{ type: 'text', text: 'Opened' }] };
  });

  await wrappedOpen({ url: 'https://portal-b.example.com/apps/list' });
  assert.equal(shotEvalCount, 3);
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.frame_file, 'audit_frames/0001_browser_open_tab.jpg');
});

test('coordinate click without ref produces valid eval expression, x_pct, y_pct, and label', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-coord-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-coord-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  const fakeBridge = {
    async call(method, params) {
      if (method === 'action.screenshot') {
        return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      }
      if (method === 'action.eval') {
        // Validate JS syntax of injected expression (catches unescaped regexes)
        new Function('return ' + params.expression);
        return { value: { w: 1680, h: 868, lbl: '应用详情' } };
      }
      if (method === 'action.click') {
        return { tabId: 1, x: params.x, y: params.y };
      }
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedClick = hook.wrap('browser_click', async (args) => {
    await bridged.call('action.click', args, 30000);
    return { content: [{ type: 'text', text: 'Clicked' }] };
  });

  await wrappedClick({ tabId: 1, x: 100, y: 200 });
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.marker.x_pct, 5.95);
  assert.equal(entry.marker.y_pct, 23.04);
  assert.equal(entry.marker.label, '应用详情');
});

test('action.fill preserves full multiline text without 80-char truncation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-fill-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-fill-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  const fakeBridge = {
    async call(method) {
      if (method === 'action.hover') return { x: 400, y: 500 };
      if (method === 'action.eval') return { value: { vw: 1680, vh: 868, rect: null } };
      if (method === 'action.screenshot') return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      if (method === 'action.fill') return { tabId: 1 };
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedFill = hook.wrap('browser_fill', async (args) => {
    await bridged.call('action.fill', args, 30000);
    return { content: [{ type: 'text', text: 'Filled' }] };
  });

  const val = "1. 第一行更新内容说明比较长用来测试不会截断\n2. 第二行优化比赛画面流畅度与界面交互体验\n3. 第三行修复已知问题，提升整体稳定性超过一百字符";
  await wrappedFill({ tabId: 1, ref: '@e23', value: val });
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.marker.label, val);
  assert.equal(entry.marker.label.includes('\n'), true);
});

test('large single action.scroll splits into <=600px chunks and records extra_frames', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-scroll-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-scroll-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  const amounts = [];
  const fakeBridge = {
    async call(method, params) {
      if (method === 'action.scroll') {
        amounts.push(params.amount);
        return { tabId: 1 };
      }
      if (method === 'action.screenshot') {
        return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      }
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedScroll = hook.wrap('browser_scroll', async (args) => {
    await bridged.call('action.scroll', args, 30000);
    return { content: [{ type: 'text', text: 'Scrolled' }] };
  });

  await wrappedScroll({ tabId: 1, direction: 'down', amount: 1500 });
  assert.deepEqual(amounts, [500, 500, 500]);
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.extra_frames.length, 3);
  assert.equal(entry.extra_frames[0].marker.kind, 'scroll');
  assert.equal(entry.extra_frames[0].marker.label, '向下滚动页面');
});

test('browser_press_key selectAll (__bpSelectAll) records frame_file and pressKey marker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-selall-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-sel-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  const fakeBridge = {
    async call(method) {
      if (method === 'action.screenshot') return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      return { ok: true };
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedPress = hook.wrap('browser_press_key', async () => {
    await bridged.call('debugger.cdp', { tabId: 1, method: 'Input.dispatchKeyEvent', params: {} }, 5000);
    await bridged.call('action.eval', { tabId: 1, expression: '(() => { /* __bpSelectAll */ return true; })()' }, 3000);
    return { content: [{ type: 'text', text: 'Pressed "Meta+a" on tabId=1' }] };
  });

  await wrappedPress({ tabId: 1, key: 'Meta+a' });
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.ok(entry.frame_file);
  assert.deepEqual(entry.marker, { kind: 'pressKey', label: '全选 (Meta+a)', ref: null });
});

test('non-scroll action.batch produces descriptive batch marker label', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-batch-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-batch-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  const fakeBridge = {
    async call(method, params) {
      if (method === 'action.screenshot') return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      if (method === 'action.pressKey') return { tabId: 1, key: params.key };
      if (method === 'action.type') return { tabId: 1 };
      if (method === 'page.snapshot') return { tabId: 1, text: 'Page: Done' };
      return { ok: true };
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedBatch = hook.wrap('browser_batch', async (args) => {
    await bridged.call('action.eval', { tabId: 1, expression: '(() => { /* __bpSelectAll */ return true; })()' }, 3000);
    await bridged.call('action.batch', { tabId: 1, steps: args.steps.slice(1) }, 90000);
    return { content: [{ type: 'text', text: 'Batch completed' }] };
  });

  await wrappedBatch({
    tabId: 1,
    steps: [
      { action: 'press_key', key: 'Meta+a' },
      { action: 'press_key', key: 'Backspace' },
      { action: 'type', text: '11:00' },
    ],
  });
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.marker.kind, 'batch');
  assert.equal(entry.marker.label, '全选 → 按键 Backspace → 输入「11:00」');
  assert.equal(entry.frame_file, undefined);
  assert.equal(entry.extra_frames.length, 3);
  assert.equal(entry.extra_frames[0].marker.kind, 'pressKey');
  assert.equal(entry.extra_frames[1].marker.kind, 'pressKey');
  assert.equal(entry.extra_frames[2].marker.kind, 'type');
});

test('action.type records type marker with active element coordinates and full multiline text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-type-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-type-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], {
    BROWSER_PILOT_AUDIT_CONTROL: ctrlPath,
  });
  const fakeBridge = {
    async call(method) {
      if (method === 'action.eval') return { value: { vw: 1680, vh: 868, rect: { x: 840, y: 434 } } };
      if (method === 'action.screenshot') return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      if (method === 'action.type') return { tabId: 1 };
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedType = hook.wrap('browser_type', async (args) => {
    await bridged.call('action.type', args, 30000);
    return { content: [{ type: 'text', text: 'Typed' }] };
  });

  const text = '第一行\n第二行';
  await wrappedType({ tabId: 1, text });
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.marker.kind, 'type');
  assert.equal(entry.marker.label, text);
  assert.equal(entry.marker.x_pct, 50);
  assert.equal(entry.marker.y_pct, 50);
});

test('multi-session audit-control routes concurrent tabs strictly to their own log_path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-multi-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logAlpha = path.join(dir, 'alpha', 'browser_actions.jsonl');
  const logBeta = path.join(dir, 'beta', 'browser_actions.jsonl');
  const future = new Date(Date.now() + 60000).toISOString();
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({
      enabled: true,
      sessions: {
        'run-alpha': { enabled: true, run_id: 'run-alpha', log_path: logAlpha, url_hosts: ['alpha.example.com'], capture_frames: true, expires_at: future },
        'run-beta': { enabled: true, run_id: 'run-beta', log_path: logBeta, url_hosts: ['beta.example.com'], capture_frames: true, expires_at: future },
      },
    }),
    'utf8'
  );

  const hook = createAuditHook(['node', 'mcp-server.mjs'], { BROWSER_PILOT_AUDIT_CONTROL: ctrlPath });
  const fakeBridge = {
    async call(method, params) {
      if (method === 'tabs.open') {
        return { tabId: params.url.includes('alpha.example.com') ? 101 : 202, url: params.url };
      }
      if (method === 'action.eval') return { value: { vw: 1680, vh: 868, rect: null, label: 'Btn' } };
      if (method === 'action.screenshot') return { tabId: params.tabId, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      if (method === 'action.click') return { tabId: params.tabId, x: 10, y: 20 };
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const openTab = hook.wrap('browser_open_tab', async (args) => {
    const d = await bridged.call('tabs.open', args, 5000);
    return { content: [{ type: 'text', text: `Opened ${d.tabId}` }] };
  });
  const clickTab = hook.wrap('browser_click', async (args) => {
    await bridged.call('action.click', args, 5000);
    return { content: [{ type: 'text', text: 'Clicked' }] };
  });

  await openTab({ url: 'https://alpha.example.com/console' });
  await openTab({ url: 'http://beta.example.com/' });
  await clickTab({ tabId: 101, x: 10, y: 20 });
  await clickTab({ tabId: 202, x: 10, y: 20 });

  const alphaEntries = fs.readFileSync(logAlpha, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const betaEntries = fs.readFileSync(logBeta, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(alphaEntries.length, 2);
  assert.equal(betaEntries.length, 2);
  assert.ok(alphaEntries[0].frame_file.startsWith('audit_frames/0001_'));
  assert.ok(betaEntries[0].frame_file.startsWith('audit_frames/0001_'));
  assert.equal(alphaEntries[1].args.tabId, 101);
  assert.equal(betaEntries[1].args.tabId, 202);
});

test('action.click records marker.box_pct from capturePreFrame element bounding box', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-box-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-box-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], { BROWSER_PILOT_AUDIT_CONTROL: ctrlPath });
  const fakeBridge = {
    async call(method) {
      if (method === 'action.eval') return { value: { w: 1680, h: 868, lbl: '上传', box: { x: 922, y: 688, w: 96, h: 36 } } };
      if (method === 'action.screenshot') return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      if (method === 'action.click') return { tabId: 1, x: 970, y: 706 };
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedClick = hook.wrap('browser_click', async (args) => {
    await bridged.call('action.click', args, 5000);
    return { content: [{ type: 'text', text: 'Clicked' }] };
  });

  await wrappedClick({ tabId: 1, x: 970, y: 706 });
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.deepEqual(entry.marker.box_pct, { x: 54.88, y: 79.26, w: 5.71, h: 4.15 });
});

test('multi-session audit-control routes newly listed tab via browser_list_tabs + browser_select_tab', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-list-route-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logAlpha = path.join(dir, 'alpha', 'browser_actions.jsonl');
  const logBeta = path.join(dir, 'beta', 'browser_actions.jsonl');
  const future = new Date(Date.now() + 60000).toISOString();
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({
      enabled: true,
      sessions: {
        'run-alpha': { enabled: true, run_id: 'run-alpha', log_path: logAlpha, url_hosts: ['alpha.example.com'], capture_frames: true, expires_at: future },
        'run-beta': { enabled: true, run_id: 'run-beta', log_path: logBeta, url_hosts: ['beta.example.com'], capture_frames: true, expires_at: future },
      },
    }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], { BROWSER_PILOT_AUDIT_CONTROL: ctrlPath });
  const fakeBridge = {
    async call(method, params) {
      if (method === 'tabs.list') {
        return {
          tabs: [
            { tabId: 301, windowId: 1, title: 'Alpha Popup', url: 'https://alpha.example.com/popup', active: true, attached: false, attachable: true },
          ],
        };
      }
      if (method === 'tabs.select') return { tabId: params.tabId, url: 'https://alpha.example.com/popup', attached: true };
      if (method === 'action.screenshot') return { tabId: params.tabId, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      if (method === 'action.eval') return { value: true };
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const listTabs = hook.wrap('browser_list_tabs', async () => {
    await bridged.call('tabs.list', {}, 5000);
    return { content: [{ type: 'text', text: 'Listed' }] };
  });
  const selectTab = hook.wrap('browser_select_tab', async (args) => {
    await bridged.call('tabs.select', args, 5000);
    return { content: [{ type: 'text', text: 'Selected' }] };
  });

  await listTabs({});
  await selectTab({ tabId: 301 });
  const alphaEntries = fs.readFileSync(logAlpha, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(alphaEntries.length, 1);
  assert.equal(alphaEntries[0].tool, 'browser_select_tab');
  assert.equal(fs.existsSync(logBeta), false);
});

test('action.fill records marker.box_pct and browser_fill on @fN skips internal click frames', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-fill-box-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-fill-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], { BROWSER_PILOT_AUDIT_CONTROL: ctrlPath });
  const fakeBridge = {
    async call(method) {
      if (method === 'action.eval') {
        return { value: { vw: 1680, vh: 868, rect: { x: 500, y: 300 }, box: { x: 400, y: 280, w: 200, h: 40 } } };
      }
      if (method === 'action.screenshot') return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      if (method === 'action.fill') return { tabId: 1, ref: '@e3' };
      if (method === 'action.click') return { tabId: 1, x: 500, y: 300 };
      if (method === 'action.type') return { tabId: 1, ref: null };
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedFill = hook.wrap('browser_fill', async (args) => {
    if (args.ref === '@f1') {
      await bridged.call('action.click', { tabId: args.tabId, x: 500, y: 300 }, 5000);
      await bridged.call('action.type', { tabId: args.tabId, text: args.value }, 5000);
    } else {
      await bridged.call('action.fill', args, 5000);
    }
    return { content: [{ type: 'text', text: 'Filled' }] };
  });

  await wrappedFill({ tabId: 1, ref: '@e3', value: 'hello' });
  await wrappedFill({ tabId: 1, ref: '@f1', value: 'world' });
  const entries = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(entries.length, 2);
  assert.equal(entries[0].marker.kind, 'fill');
  assert.deepEqual(entries[0].marker.box_pct, { x: 23.81, y: 32.26, w: 11.9, h: 4.61 });
  assert.equal(entries[1].marker.kind, 'type');
  assert.equal(entries[1].post_frame_file, undefined);
});

test('large action.scroll stops early when scrollY stops advancing at bottom', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-scroll-stop-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-scroll-stop-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], { BROWSER_PILOT_AUDIT_CONTROL: ctrlPath });
  let scrollCalls = 0;
  let shotCalls = 0;
  const fakeBridge = {
    async call(method) {
      if (method === 'action.scroll') {
        scrollCalls += 1;
        return { tabId: 1, scrollX: 0, scrollY: 11039 };
      }
      if (method === 'action.screenshot') {
        shotCalls += 1;
        return { tabId: 1, data: Buffer.from(`FAKEJPEG_${shotCalls}`).toString('base64'), mimeType: 'image/jpeg' };
      }
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedScroll = hook.wrap('browser_scroll', async (args) => {
    await bridged.call('action.scroll', args, 30000);
    return { content: [{ type: 'text', text: 'Scrolled' }] };
  });

  await wrappedScroll({ tabId: 1, direction: 'down', amount: 10000 });
  assert.equal(scrollCalls, 2);
  assert.equal(shotCalls, 1);
  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.extra_frames.length, 1);
});

test('mixed action.batch unrolls scroll, fill, and click into separate frames with box_pct and labels', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-unroll-'));
  const ctrlPath = path.join(dir, 'audit-control.json');
  const logPath = path.join(dir, 'browser_actions.jsonl');
  fs.writeFileSync(
    ctrlPath,
    JSON.stringify({ enabled: true, run_id: 'run-unroll-1', log_path: logPath, capture_frames: true }),
    'utf8'
  );
  const hook = createAuditHook(['node', 'mcp-server.mjs'], { BROWSER_PILOT_AUDIT_CONTROL: ctrlPath });
  const fakeBridge = {
    async call(method, params) {
      if (method === 'action.scroll') return { tabId: 1, scrollX: 0, scrollY: 500 };
      if (method === 'action.fill') return { tabId: 1, ref: params.ref };
      if (method === 'action.hover') return { tabId: 1, ref: params.ref, x: 400, y: 300 };
      if (method === 'action.click') return { tabId: 1, ref: params.ref, x: 400, y: 300, label: '平台更新' };
      if (method === 'action.eval') {
        const expr = String(params?.expression || '');
        if (expr.includes('elementFromPoint')) {
          return { value: { w: 1680, h: 868, lbl: '平台更新', box: { x: 350, y: 280, w: 100, h: 40 } } };
        }
        return { value: { vw: 1680, vh: 868, rect: { x: 600, y: 400 }, box: { x: 450, y: 360, w: 300, h: 80 } } };
      }
      if (method === 'action.screenshot') {
        return { tabId: 1, data: Buffer.from('FAKEJPEG').toString('base64'), mimeType: 'image/jpeg' };
      }
      if (method === 'page.snapshot') return { tabId: 1, text: 'Page: Updated' };
      return {};
    },
  };
  const bridged = hook.wrapBridge(fakeBridge);
  const wrappedBatch = hook.wrap('browser_batch', async (args) => {
    const res = await bridged.call('action.batch', args, 90000);
    return { content: [{ type: 'text', text: `Batch completed (${res.completed.length} steps)` }] };
  });

  await wrappedBatch({
    tabId: 1,
    steps: [
      { action: 'scroll', ref: '@e23' },
      { action: 'fill', ref: '@e23', value: '测试说明' },
      { action: 'click', ref: '@e60' },
    ],
    returnSnapshot: true,
  });

  const entry = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
  assert.equal(entry.frame_file, undefined);
  assert.equal(entry.extra_frames.length, 4);
  assert.equal(entry.extra_frames[0].marker.kind, 'scroll');
  assert.equal(entry.extra_frames[1].marker.kind, 'fill');
  assert.equal(entry.extra_frames[1].marker.label, '测试说明');
  assert.deepEqual(entry.extra_frames[1].marker.box_pct, { x: 26.79, y: 41.47, w: 17.86, h: 9.22 });
  assert.equal(entry.extra_frames[2].marker.kind, 'click');
  assert.equal(entry.extra_frames[2].marker.label, '平台更新');
  assert.deepEqual(entry.extra_frames[2].marker.box_pct, { x: 20.83, y: 32.26, w: 5.95, h: 4.61 });
  assert.equal(entry.extra_frames[3].marker.kind, 'after');
});
