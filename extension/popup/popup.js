const statusPill = document.getElementById('status-pill');
const portInput = document.getElementById('port-input');
const tokenInput = document.getElementById('token-input');
const toggleTokenBtn = document.getElementById('toggle-token-btn');
const autoGroupInput = document.getElementById('autogroup-input');
const errorBox = document.getElementById('error-box');
const saveBtn = document.getElementById('save-btn');
const refreshBtn = document.getElementById('refresh-btn');
const detachAllBtn = document.getElementById('detach-all-btn');
const attachedCount = document.getElementById('attached-count');
const attachedList = document.getElementById('attached-list');

const STATUS_LABELS = {
  connected: '已连接 Hub',
  connecting: '连接中…',
  auth_error: 'Token 错误',
  disconnected: '未连接',
};

function renderStatus(res) {
  const wsStatus = res.wsStatus || 'disconnected';
  statusPill.className = `pill ${wsStatus}`;
  statusPill.textContent = STATUS_LABELS[wsStatus] || '未连接';

  if (res.lastError && wsStatus !== 'connected') {
    errorBox.textContent = res.lastError;
    errorBox.classList.remove('hidden');
  } else {
    errorBox.textContent = '';
    errorBox.classList.add('hidden');
  }

  const tabs = Array.isArray(res.attachedTabs) ? res.attachedTabs : [];
  attachedCount.textContent = String(tabs.length);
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
    await loadStatus(false);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = '保存并重连';
  }
});

refreshBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'RECONNECT' });
  await new Promise((r) => setTimeout(r, 350));
  await loadStatus(false);
});

detachAllBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'DETACH_ALL' });
  await loadStatus(false);
});

document.addEventListener('DOMContentLoaded', async () => {
  await loadStatus(true);
});
