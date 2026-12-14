const brandLogo = document.getElementById('brand-logo');
const statusPill = document.getElementById('status-pill');
const portInput = document.getElementById('port-input');
const tokenInput = document.getElementById('token-input');
const toggleTokenBtn = document.getElementById('toggle-token-btn');
const autoGroupInput = document.getElementById('autogroup-input');
const advancedSummary = document.getElementById('advanced-summary');
const noticeBox = document.getElementById('notice-box');
const saveBtn = document.getElementById('save-btn');
const reconnectBtn = document.getElementById('reconnect-btn');
const refreshBtn = document.getElementById('refresh-btn');
const detachAllBtn = document.getElementById('detach-all-btn');
const attachedCount = document.getElementById('attached-count');
const attachedList = document.getElementById('attached-list');
const versionLabel = document.getElementById('version-label');

const STATUS_LABELS = {
  connected: '已连接待命',
  connecting: '连接中…',
  auth_error: 'Token 错误',
  disconnected: '等待客户端',
};

function renderStatus(res) {
  const wsStatus = res.wsStatus || 'disconnected';
  const tabs = Array.isArray(res.attachedTabs) ? res.attachedTabs : [];

  statusPill.className = `pill ${wsStatus}`;
  statusPill.textContent = wsStatus === 'connected' && tabs.length > 0
    ? `接管中 (${tabs.length})`
    : (STATUS_LABELS[wsStatus] || '等待客户端');

  if (brandLogo) {
    if (wsStatus !== 'connected') {
      brandLogo.src = '../icons/icon-48.png';
    } else if (tabs.length > 0) {
      brandLogo.src = '../icons/icon-active-48.png';
    } else {
      brandLogo.src = '../icons/icon-on-48.png';
    }
  }

  if (advancedSummary) {
    advancedSummary.textContent = res.paired
      ? '高级设置（已自动配对本地 Token）'
      : '高级设置（未配对，请先运行 npm run setup）';
  }

  if (versionLabel && res.version) {
    versionLabel.textContent = `Browser Pilot v${res.version}`;
  }

  if (res.lastError && wsStatus !== 'connected') {
    noticeBox.textContent = res.lastError;
    noticeBox.className = `notice-box ${wsStatus === 'auth_error' ? 'error' : 'info'}`;
  } else {
    noticeBox.textContent = '';
    noticeBox.className = 'notice-box hidden';
  }

  attachedCount.textContent = String(tabs.length);
  detachAllBtn.className = tabs.length > 0 ? 'btn-danger' : 'btn-link';
  detachAllBtn.disabled = tabs.length === 0;
  attachedList.innerHTML = '';

  if (tabs.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = '暂无已附着标签页（AI 操作时会自动接管）';
    attachedList.appendChild(empty);
    return;
  }

  for (const tab of tabs) {
    const li = document.createElement('li');
    li.className = 'tab-item';

    const meta = document.createElement('div');
    meta.className = 'tab-meta';
    meta.title = '点击切换到此标签页';
    meta.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ type: 'FOCUS_TAB', tabId: tab.tabId });
    });

    const title = document.createElement('div');
    title.className = 'tab-title';
    title.textContent = `#${tab.tabId} ${tab.title || 'Untitled'}`;

    const url = document.createElement('div');
    url.className = 'tab-url';
    url.textContent = tab.url || '';

    meta.appendChild(title);
    meta.appendChild(url);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-secondary';
    btn.textContent = '断开';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      await chrome.runtime.sendMessage({ type: 'DETACH_TAB', tabId: tab.tabId });
      await loadStatus(false);
    });

    li.appendChild(meta);
    li.appendChild(btn);
    attachedList.appendChild(li);
  }
}

async function loadStatus(populateFields = true) {
  const res = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
  if (!res?.ok) return;
  if (populateFields && res.settings) {
    portInput.value = String(res.settings.port || 19222);
    tokenInput.value = res.settings.token || '';
    autoGroupInput.checked = res.settings.autoGroup !== false;
  }
  renderStatus(res);
}

autoGroupInput.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_AUTO_GROUP',
    autoGroup: autoGroupInput.checked,
  });
});

toggleTokenBtn.addEventListener('click', () => {
  const isPwd = tokenInput.type === 'password';
  tokenInput.type = isPwd ? 'text' : 'password';
  toggleTokenBtn.textContent = isPwd ? '隐藏' : '显示';
});

saveBtn.addEventListener('click', async () => {
  saveBtn.disabled = true;
  saveBtn.textContent = '重连中…';
  try {
    await chrome.runtime.sendMessage({
      type: 'SAVE_SETTINGS',
      port: Number(portInput.value) || 19222,
      token: tokenInput.value.trim(),
      autoGroup: autoGroupInput.checked,
    });
    await new Promise((r) => setTimeout(r, 450));
    await loadStatus(true);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = '保存并重连';
  }
});

reconnectBtn.addEventListener('click', async () => {
  reconnectBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'RECONNECT' });
    await new Promise((r) => setTimeout(r, 400));
    await loadStatus(false);
  } finally {
    reconnectBtn.disabled = false;
  }
});

refreshBtn.addEventListener('click', async () => {
  refreshBtn.disabled = true;
  try {
    await loadStatus(false);
  } finally {
    refreshBtn.disabled = false;
  }
});

detachAllBtn.addEventListener('click', async () => {
  detachAllBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'DETACH_ALL' });
    await loadStatus(false);
  } finally {
    detachAllBtn.disabled = false;
  }
});

document.addEventListener('DOMContentLoaded', async () => {
  await loadStatus(true);
});
