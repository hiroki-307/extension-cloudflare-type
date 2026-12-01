const $ = (id) => document.getElementById(id);

async function load() {
  const { workerUrl, secret } = await chrome.storage.sync.get({ workerUrl: '', secret: '' });
  $('workerUrl').value = workerUrl || '';
  $('secret').value = secret || '';
  const { lastSync } = await chrome.storage.local.get({ lastSync: null });
  renderLast(lastSync);
}

function renderLast(lastSync) {
  if (!lastSync) {
    $('status').textContent = '未同期';
    return;
  }
  const at = lastSync.at ? new Date(lastSync.at).toLocaleString() : '';
  $('status').textContent = lastSync.ok
    ? `同期成功 ${at}\n${lastSync.detail || ''}`
    : `同期失敗 ${at}\n${lastSync.error || ''}`;
}

$('save').addEventListener('click', async () => {
  await chrome.storage.sync.set({
    workerUrl: $('workerUrl').value.trim().replace(/\/+$/, ''),
    secret: $('secret').value.trim(),
  });
  $('status').textContent = '保存しました';
});

$('sync').addEventListener('click', async () => {
  await chrome.storage.sync.set({
    workerUrl: $('workerUrl').value.trim().replace(/\/+$/, ''),
    secret: $('secret').value.trim(),
  });
  $('status').textContent = '送信中...';
  await chrome.runtime.sendMessage({ type: 'sync-now' });
  const { lastSync } = await chrome.storage.local.get({ lastSync: null });
  renderLast(lastSync);
});

load();
