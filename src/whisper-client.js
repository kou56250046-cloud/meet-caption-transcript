// whisper-worker.js を Promise で使えるように包む。録音の画面（逐次）と transcribe ページ（まとめて）で共有する。
(function () {
  'use strict';

  function startWorker() {
    const w = new Worker(chrome.runtime.getURL('src/whisper-worker.js'), { type: 'module' });
    const pending = new Map();
    let onProgress = null;
    let readyWait = null;
    let seq = 0;
    w.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === 'progress' && onProgress) onProgress(m);
      else if (m.type === 'ready' && readyWait) readyWait.resolve(m.device);
      else if (m.type === 'result' && pending.has(m.id)) {
        pending.get(m.id).resolve(m.chunks);
        pending.delete(m.id);
      } else if (m.type === 'error') {
        const err = new Error(m.message);
        if (m.id != null && pending.has(m.id)) {
          pending.get(m.id).reject(err);
          pending.delete(m.id);
        } else if (readyWait) readyWait.reject(err);
      }
    };
    w.onerror = (ev) => {
      const err = new Error(ev.message || 'worker のエラー');
      if (readyWait) readyWait.reject(err);
      for (const p of pending.values()) p.reject(err);
      pending.clear();
    };
    return {
      load(model, prefer, progress) {
        onProgress = progress;
        return new Promise((resolve, reject) => {
          readyWait = { resolve, reject };
          w.postMessage({ type: 'load', model, prefer });
        });
      },
      // audio は 16kHz モノラルの Float32Array（中身は worker へ移すので、呼んだ側では使えなくなる）。offset は開始秒
      run(audio, offset) {
        const id = ++seq;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          w.postMessage({ type: 'run', id, audio, offset }, [audio.buffer]);
        });
      },
      stop() { w.terminate(); },
    };
  }

  async function detectGpu() {
    try {
      return !!(navigator.gpu && await navigator.gpu.requestAdapter());
    } catch (e) {
      return false;
    }
  }

  async function hasModel(id) {
    try {
      const r = await fetch(chrome.runtime.getURL(`models/${id}/config.json`), { method: 'HEAD' });
      return r.ok;
    } catch (e) {
      return false;
    }
  }

  globalThis.MeetWhisper = { startWorker, detectGpu, hasModel };
})();
