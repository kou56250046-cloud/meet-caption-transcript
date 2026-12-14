// 録音の画面（recorder.html）を開き、録音中の印（storage.local の recState）を見張る。外部とは通信しない。
// 録音と文字起こしそのものは録音の画面が行う。service worker は止まることがあるので、状態は変数に持たない。
// 以前の版で Meet の字幕を記録したもの（storage.local の s:*）の保存もここで行う。
importScripts('transcript.js', 'recstore.js');

const T = globalThis.MeetTranscript;
const R = globalThis.MeetRecStore;
const FOLDER = 'meet-transcripts/';   // ダウンロードフォルダの中のサブフォルダ
const RECORDER = 'src/recorder.html';
const WINDOW = { width: 440, height: 660 };

async function getFormat() {
  const { settings } = await chrome.storage.local.get('settings');
  return settings && settings.format === 'txt' ? 'txt' : 'md';
}

// 以前の字幕記録を保存する
async function save(key) {
  const got = await chrome.storage.local.get(key);
  const s = got[key];
  if (!s) throw new Error('記録が見つかりません');
  const fmt = await getFormat();
  const body = T.formatTranscript(s, fmt);
  const url = 'data:text/plain;charset=utf-8,' + encodeURIComponent(body);
  await chrome.downloads.download({
    url,
    filename: FOLDER + T.fileName(s, fmt),
    conflictAction: 'uniquify',
    saveAs: false,
  });
  s.saved = true;
  await chrome.storage.local.set({ [key]: s });
  return {};
}

// ---- 録音 ----

async function recState() {
  const { recState: st } = await chrome.storage.local.get('recState');
  return st || null;
}

async function windowAlive(id) {
  if (id == null) return false;
  try {
    await chrome.windows.get(id);
    return true;
  } catch (e) {
    return false;
  }
}

// 録音の画面が閉じられた・消えたのに印が残っていたら片付ける。録音には終了時刻を付ける（断片は IndexedDB に残っている）
async function cleanupStaleRec() {
  const st = await recState();
  if (!st || await windowAlive(st.windowId)) return;
  const rec = await R.getRec(st.recId).catch(() => null);
  if (rec && !rec.endedAt) await R.updateRec(st.recId, { endedAt: rec.updatedAt || Date.now() }).catch(() => {});
  await chrome.storage.local.remove('recState');
}

async function openRecorder({ mode, tabId, title }) {
  await cleanupStaleRec();
  const st = await recState();
  if (st) {
    await chrome.windows.update(st.windowId, { focused: true });
    return { existing: true };
  }
  const q = new URLSearchParams({ mode });
  if (mode === 'tab') {
    q.set('tabId', String(tabId));
    q.set('title', title || '');
  }
  await chrome.windows.create({ url: chrome.runtime.getURL(RECORDER) + '?' + q, type: 'popup', ...WINDOW });
  return { existing: false };
}

// タブの音を録るための ID。ポップアップを押したときの許可で取れる。使えるのは録音の画面（consumerTabId）だけ
async function streamId(msg, sender) {
  if (!sender.tab) throw new Error('録音の画面からだけ使えます');
  const id = await chrome.tabCapture.getMediaStreamId({ targetTabId: msg.tabId, consumerTabId: sender.tab.id });
  return { streamId: id };
}

chrome.windows.onRemoved.addListener(async (windowId) => {
  const st = await recState();
  if (st && st.windowId === windowId) cleanupStaleRec().catch(() => {});
});

// ブラウザの再起動・拡張の再読み込みの後は録音の画面が消えている
chrome.runtime.onStartup.addListener(() => { cleanupStaleRec().catch(() => {}); });
chrome.runtime.onInstalled.addListener(() => { cleanupStaleRec().catch(() => {}); });

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const run = {
    save: () => save(msg.key),
    'rec-open': () => openRecorder(msg),
    'rec-stream-id': () => streamId(msg, sender),
    'rec-cleanup': () => cleanupStaleRec().then(() => ({})),
  }[msg.type];
  if (!run) return false;   // rec-stop などは録音の画面が受ける
  run().then((r) => reply({ ok: true, ...r }), (e) => reply({ ok: false, error: String(e && e.message || e) }));
  return true;
});
