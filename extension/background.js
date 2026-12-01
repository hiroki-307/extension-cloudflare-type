// note auto-like token sync
// note.com のクッキーを読み込んで15分に1度 Workers へ POST する拡張機能。

const ALARM_NAME = 'note-token-sync';
const SYNC_PERIOD_MINUTES = 15;

// インストール時にアラームを仕込み、即座に1回同期する
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: SYNC_PERIOD_MINUTES });
  syncNow('install');
});

// ブラウザ起動時にも同期
chrome.runtime.onStartup.addListener(() => {
  syncNow('startup');
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) syncNow('alarm');
});

// ツールバーのアイコンクリックで設定画面を開く
chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

// 設定画面の「今すぐ送信」ボタンからの要求
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'sync-now') {
    syncNow('manual').then(sendResponse);
    return true; // 非同期で sendResponse する
  }
});

async function getConfig() {
  const { workerUrl, secret } = await chrome.storage.sync.get({ workerUrl: '', secret: '' });
  return {
    workerUrl: String(workerUrl || '').replace(/\/+$/, ''),
    secret: String(secret || ''),
  };
}

/** note のクッキーを読み込んで Workers へ POST する */
async function syncNow(trigger) {
  const config = await getConfig();
  if (!config.workerUrl) {
    await recordResult({ ok: false, at: Date.now(), error: 'workerUrl が未設定です。拡張機能の設定画面で入力してください。' });
    return { ok: false, error: 'workerUrl not configured' };
  }

  try {
    // note.com (とそのサブドメイン) のクッキーをすべて読み込む
    const cookies = await chrome.cookies.getAll({ domain: 'note.com' });

    const res = await fetch(config.workerUrl + '/token', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-extension-secret': config.secret,
      },
      body: JSON.stringify({ cookies, trigger }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${data.error || res.statusText}`);
    }
    await recordResult({
      ok: true,
      at: Date.now(),
      detail: `クッキー ${cookies.length} 件を送信 / token expires: ${
        data.expiresAt ? new Date(data.expiresAt).toLocaleString() : 'セッションクッキー(期限なし)'
      }`,
    });
    return { ok: true };
  } catch (err) {
    await recordResult({ ok: false, at: Date.now(), error: String((err && err.message) || err) });
    return { ok: false, error: String(err) };
  }
}

async function recordResult(result) {
  await chrome.storage.local.set({ lastSync: result });
}
