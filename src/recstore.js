// 録音の置き場（IndexedDB）。録音の画面が書き、文字起こしのページが読む。拡張の中だけで使う。
// recs:   { id, mode, tabId, title, startedAt, endedAt, mime, bytes, micOk, saved, live: { me, them }, liveModel, liveDevice }
//         live は会議中に逐次で起こした結果（Whisper の chunks。秒は録音開始から）。
//         以前の Meet の録音は mode が無く、code と sessionKey を持つ
// chunks: { recId, seq, blob }  MediaRecorder が 10 秒ごとに出す断片。seq 順につなぐと1本の webm になる
(function () {
  'use strict';

  const DB = 'meet-audio';
  const VER = 1;
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('recs', { keyPath: 'id' });
        const ch = db.createObjectStore('chunks', { keyPath: ['recId', 'seq'] });
        ch.createIndex('recId', 'recId');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }

  function done(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('aborted'));
    });
  }

  function result(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function putRec(rec) {
    const db = await open();
    const tx = db.transaction('recs', 'readwrite');
    tx.objectStore('recs').put(rec);
    await done(tx);
  }

  async function getRec(id) {
    const db = await open();
    return result(db.transaction('recs').objectStore('recs').get(id));
  }

  async function listRecs() {
    const db = await open();
    const all = await result(db.transaction('recs').objectStore('recs').getAll());
    return all.sort((a, b) => b.startedAt - a.startedAt);
  }

  async function updateRec(id, patch) {
    const db = await open();
    const tx = db.transaction('recs', 'readwrite');
    const store = tx.objectStore('recs');
    const rec = await result(store.get(id));
    if (rec) store.put({ ...rec, ...patch });
    await done(tx);
    return rec ? { ...rec, ...patch } : null;
  }

  // 断片を足し、録音の合計バイト数も同じトランザクションで更新する
  async function addChunk(recId, seq, blob) {
    const db = await open();
    const tx = db.transaction(['chunks', 'recs'], 'readwrite');
    tx.objectStore('chunks').put({ recId, seq, blob });
    const recs = tx.objectStore('recs');
    const rec = await result(recs.get(recId));
    if (rec) recs.put({ ...rec, bytes: (rec.bytes || 0) + blob.size, updatedAt: Date.now() });
    await done(tx);
  }

  async function getBlob(recId) {
    const db = await open();
    const rec = await getRec(recId);
    const chunks = await result(db.transaction('chunks').objectStore('chunks').index('recId').getAll(recId));
    chunks.sort((a, b) => a.seq - b.seq);
    return new Blob(chunks.map((c) => c.blob), { type: (rec && rec.mime) || 'audio/webm' });
  }

  async function deleteRec(recId) {
    const db = await open();
    const tx = db.transaction(['chunks', 'recs'], 'readwrite');
    const idx = tx.objectStore('chunks').index('recId');
    const keys = await result(idx.getAllKeys(recId));
    for (const k of keys) tx.objectStore('chunks').delete(k);
    tx.objectStore('recs').delete(recId);
    await done(tx);
  }

  globalThis.MeetRecStore = { putRec, getRec, listRecs, updateRec, addChunk, getBlob, deleteRec };
})();
