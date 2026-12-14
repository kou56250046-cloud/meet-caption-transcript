// 録音の一覧と、Whisper での文字起こし。重い処理は whisper-worker.js に任せ、ここは画面と段取りだけ。
(function () {
  'use strict';

  const T = globalThis.MeetTranscript;
  const A = globalThis.MeetAlign;
  const V = globalThis.MeetVad;
  const R = globalThis.MeetRecStore;
  const W = globalThis.MeetWhisper;
  const $ = (id) => document.getElementById(id);
  const SR = 16000;
  const FOLDER = 'meet-transcripts/';

  const MODELS = [
    { id: 'whisper-large-v3-turbo', label: 'large-v3-turbo', desc: '精度が高い。GPU（WebGPU）向け' },
    { id: 'whisper-small', label: 'small', desc: '速い。GPU が無い PC 向け' },
  ];

  let gpu = false;
  let busy = false;
  let lastSave = null;   // { body, filename }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const pad = (n) => String(n).padStart(2, '0');
  function dur(sec) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return h ? `${h}時間${m}分` : m ? `${m}分${pad(sec % 60)}秒` : `${sec}秒`;
  }

  // ---- 環境とモデル ----

  async function renderModels() {
    gpu = await W.detectGpu();
    const { settings } = await chrome.storage.local.get('settings');
    const avail = {};
    for (const m of MODELS) avail[m.id] = await W.hasModel(m.id);
    const usable = MODELS.filter((m) => avail[m.id]);
    let current = settings && settings.whisperModel;
    if (!usable.some((m) => m.id === current)) {
      current = (gpu ? usable[0] : usable.find((m) => m.id === 'whisper-small') || usable[0] || {}).id;
    }

    const box = $('models');
    box.replaceChildren(...MODELS.map((m) => {
      const lab = el('label', 'model' + (avail[m.id] ? '' : ' off'));
      const r = el('input');
      r.type = 'radio';
      r.name = 'model';
      r.value = m.id;
      r.disabled = !avail[m.id];
      r.checked = m.id === current;
      r.onchange = async () => {
        const { settings: s } = await chrome.storage.local.get('settings');
        await chrome.storage.local.set({ settings: { ...(s || {}), whisperModel: m.id } });
      };
      const txt = el('span');
      txt.append(el('b', null, m.label), el('small', null, avail[m.id] ? m.desc : 'この拡張に入っていません'));
      lab.append(r, txt);
      return lab;
    }));

    const env = $('env');
    env.replaceChildren();
    env.append(el('span', 'tag ' + (gpu ? 'ok' : 'ng'), gpu ? 'GPU（WebGPU）: 使えます' : 'GPU（WebGPU）: 使えません'));
    env.append(el('span', 'tag ' + (self.crossOriginIsolated ? 'ok' : 'ng'), self.crossOriginIsolated ? 'CPU: 複数スレッド' : 'CPU: 1スレッド'));
    if (!gpu && current === 'whisper-large-v3-turbo') {
      env.append(el('span', 'tag warn', 'GPU が無いと large-v3-turbo はとても遅くなります。small をおすすめします'));
    }
    if (!usable.length) {
      env.append(el('span', 'tag ng', 'モデルが入っていません。配布された zip（full 版）を使ってください'));
    }
  }

  function selectedModel() {
    const r = document.querySelector('input[name="model"]:checked');
    return r ? r.value : null;
  }

  // ---- 一覧 ----

  async function renderList() {
    const recs = await R.listRecs();
    const { recState } = await chrome.storage.local.get('recState');
    $('list').replaceChildren(...recs.map((rec) => item(rec, recState)));
    $('empty').hidden = recs.length > 0;
    $('total').textContent = recs.length ? String(recs.length) : '';
  }

  function item(rec, recState) {
    const li = el('li');
    const d = new Date(rec.startedAt);
    const date = el('div', 'date');
    date.append(el('b', null, `${d.getMonth() + 1}/${d.getDate()}`), el('span', null, `${pad(d.getHours())}:${pad(d.getMinutes())}`));

    const live = recState && recState.recId === rec.id;
    const body = el('div', 'body');
    const title = el('div', 'title', recTitle(rec));
    const meta = el('div', 'meta');
    const len = rec.endedAt ? (rec.endedAt - rec.startedAt) / 1000 : null;
    if (A.MODES[rec.mode]) meta.append(el('span', 'pill', A.MODES[rec.mode].label));
    meta.append(el('span', null, len != null ? dur(len) : '—'));
    meta.append(el('span', null, (rec.bytes / 1048576).toFixed(1) + 'MB'));
    if (live) meta.append(el('span', 'pill rec', '録音中'));
    else if (!rec.endedAt) meta.append(el('span', 'pill warn', '中断（途中まで）'));
    if (rec.whisperDone) meta.append(el('span', 'pill ok', '文字起こし済み'));
    if (!rec.micOk && rec.mode !== 'mic') meta.append(el('span', 'pill', '相手の声のみ'));

    const acts = el('div', 'acts');
    const go = el('button', 'go', 'Whisper で起こす');
    go.type = 'button';
    go.disabled = live || busy || !rec.bytes;
    go.onclick = () => runJob({ rec });
    // 録音の画面で逐次に起こした分（ウィンドウが途中で閉じても残っている）
    const liveCount = rec.live ? rec.live.me.length + rec.live.them.length : 0;
    const partial = el('button', null, '逐次の結果を保存');
    partial.type = 'button';
    partial.hidden = !liveCount || live;
    partial.onclick = async () => {
      const body = A.buildWhisperMarkdown({
        meta: metaOf(rec, rec.liveModel || 'whisper', rec.liveDevice || ''),
        meChunks: rec.live.me,
        themChunks: rec.live.them,
      });
      await download(new Blob([body], { type: 'text/markdown;charset=utf-8' }), A.whisperFileName(rec));
      partial.textContent = '保存しました';
    };
    const audio = el('button', null, '音声を保存');
    audio.type = 'button';
    audio.disabled = live || !rec.bytes;
    audio.onclick = async () => {
      const blob = await R.getBlob(rec.id);
      await download(blob, A.audioFileName(rec));
      await R.updateRec(rec.id, { saved: true });
      audio.textContent = '保存しました';
    };
    const del = el('button', 'danger', '削除');
    del.type = 'button';
    del.disabled = live;
    del.onclick = async () => {
      if (!del.classList.contains('armed')) {
        del.classList.add('armed');
        del.textContent = 'もう一度で削除';
        setTimeout(() => { del.classList.remove('armed'); del.textContent = '削除'; }, 3000);
        return;
      }
      await R.deleteRec(rec.id);
      await renderList();
    };
    acts.append(go, partial, audio, del);
    body.append(title, meta, acts);
    li.append(date, body);
    return li;
  }

  function recTitle(rec) {
    return rec.title || (A.MODES[rec.mode] ? A.MODES[rec.mode].label : rec.code || 'Google Meet');
  }

  function metaOf(rec, model, device) {
    return {
      mode: rec.mode, title: rec.title || '', code: rec.code || '',
      startedAt: rec.startedAt, endedAt: rec.endedAt || rec.updatedAt || null, model, device,
    };
  }

  // ---- 保存 ----

  async function download(blob, name) {
    const url = URL.createObjectURL(blob);
    try {
      await chrome.downloads.download({ url, filename: FOLDER + name, conflictAction: 'uniquify', saveAs: false });
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  // ---- 文字起こし ----

  function setStage(text) { $('stage').textContent = text; }
  function setBar(ratio) {
    const pct = Math.round(Math.min(1, Math.max(0, ratio)) * 100);
    $('barFill').style.width = pct + '%';
    document.querySelector('.bar').setAttribute('aria-valuenow', String(pct));
  }

  async function decode(blob) {
    const ctx = new AudioContext({ sampleRate: SR });
    try {
      return await ctx.decodeAudioData(await blob.arrayBuffer());
    } finally {
      ctx.close().catch(() => {});
    }
  }

  async function captionEntries(rec) {
    if (!rec || !rec.sessionKey) return { entries: [], title: '' };
    const got = await chrome.storage.local.get(rec.sessionKey);
    const s = got[rec.sessionKey];
    return { entries: s ? s.entries : [], title: s ? s.title : '' };
  }

  async function runJob({ rec, file }) {
    if (busy) return;
    const model = selectedModel();
    if (!model) {
      alertBox('モデルが選べません。full 版の zip を使ってください。');
      return;
    }
    busy = true;
    lastSave = null;
    window.onbeforeunload = () => true;
    $('job').hidden = false;
    $('jobDone').hidden = true;
    $('jobWarn').hidden = false;
    $('eta').textContent = '';
    $('jobTitle').textContent = '文字起こし: ' + (rec ? recTitle(rec) : file.name);
    $('job').scrollIntoView({ behavior: 'smooth', block: 'start' });
    await renderList();

    let worker = null;
    try {
      setStage('音声を読み込んでいます…');
      setBar(0);
      const blob = rec ? await R.getBlob(rec.id) : file;
      const buf = await decode(blob);
      const stereo = buf.numberOfChannels >= 2;
      const tracks = [];
      if (rec && rec.mode === 'mic') {
        tracks.push({ channel: 'me', data: buf.getChannelData(0) });   // マイクだけの録音は左だけに音がある
      } else {
        if (stereo && (!rec || rec.micOk)) tracks.push({ channel: 'me', data: buf.getChannelData(0) });
        tracks.push({ channel: 'them', data: buf.getChannelData(stereo ? 1 : 0) });
      }

      const plan = tracks.map((t) => ({ ...t, windows: V.speechWindows(t.data, SR) }));
      const voiced = plan.reduce((a, t) => a + t.windows.reduce((b, w) => b + (w.end - w.start), 0), 0) / SR;
      if (!voiced) throw new Error('声が見つかりませんでした（無音の録音です）');

      setStage(`モデル（${model}）を読み込んでいます…`);
      worker = W.startWorker();
      const device = await worker.load(model, gpu ? 'webgpu' : 'wasm', (p) => {
        if (p.total) setStage(`モデルを読み込んでいます… ${p.file.split('/').pop()} ${Math.round((p.loaded / p.total) * 100)}%`);
      });
      const deviceLabel = device === 'webgpu' ? 'WebGPU' : 'WASM';

      const result = { me: [], them: [] };
      let doneSec = 0;
      const t0 = performance.now();
      const nWin = plan.reduce((a, t) => a + t.windows.length, 0);
      let k = 0;
      for (const t of plan) {
        for (const w of t.windows) {
          k++;
          setStage(`文字にしています（${t.channel === 'me' ? '自分' : '相手'}）… ${k} / ${nWin}`);
          const chunks = await worker.run(t.data.slice(w.start, w.end), w.start / SR);
          result[t.channel].push(...chunks);
          doneSec += (w.end - w.start) / SR;
          setBar(doneSec / voiced);
          const spent = (performance.now() - t0) / 1000;
          const rest = (spent / doneSec) * (voiced - doneSec);
          $('eta').textContent = `声のある部分 ${dur(voiced)} のうち ${dur(doneSec)} 済み・残り およそ ${dur(rest)}（${deviceLabel}）`;
        }
      }

      const cap = await captionEntries(rec);
      const startedAt = rec ? rec.startedAt : (file.lastModified || Date.now()) - buf.duration * 1000;
      const meta = {
        mode: rec ? rec.mode : undefined,
        title: (rec && rec.title) || cap.title || (file ? file.name.replace(/\.[^.]+$/, '') : ''),
        code: rec ? rec.code : '',
        startedAt,
        endedAt: rec && rec.endedAt ? rec.endedAt : startedAt + buf.duration * 1000,
        model,
        device: deviceLabel,
      };
      const body = A.buildWhisperMarkdown({ meta, meChunks: result.me, themChunks: result.them, captionEntries: cap.entries });
      lastSave = { body, filename: A.whisperFileName(meta) };
      await saveMarkdown();
      if (rec) await R.updateRec(rec.id, { whisperDone: true });

      const spent = (performance.now() - t0) / 1000;
      setBar(1);
      setStage('終わりました');
      $('eta').textContent = `処理時間 ${dur(spent)}（声のある部分 ${dur(voiced)}・${deviceLabel}）`;
      $('doneText').textContent = `保存しました: ダウンロード / meet-transcripts / ${lastSave.filename}`;
      $('jobDone').hidden = false;
    } catch (e) {
      setStage('失敗しました: ' + (e && e.message || e));
    } finally {
      if (worker) worker.stop();   // モデルを手放してメモリを空ける
      busy = false;
      window.onbeforeunload = null;
      $('jobWarn').hidden = true;
      await renderList();
    }
  }

  async function saveMarkdown() {
    if (!lastSave) return;
    await download(new Blob([lastSave.body], { type: 'text/markdown;charset=utf-8' }), lastSave.filename);
  }

  function alertBox(text) {
    $('job').hidden = false;
    $('jobDone').hidden = true;
    $('jobWarn').hidden = true;
    $('eta').textContent = '';
    setStage(text);
  }

  $('saveAgain').onclick = async () => {
    const b = $('saveAgain');
    await saveMarkdown();
    b.textContent = '保存しました';
    setTimeout(() => { b.textContent = 'もう一度保存'; }, 2000);
  };

  $('file').onchange = (ev) => {
    const f = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (f) runJob({ file: f });
  };

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.recState && !busy) renderList();
  });

  // 録音の画面から ?rec=<id>&auto=1 で開かれたら、その録音をすぐ起こす（会議中に起こしきれなかったとき）
  (async () => {
    await renderModels();
    await renderList();
    const q = new URLSearchParams(location.search);
    if (q.get('auto') !== '1' || !q.get('rec')) return;
    const rec = await R.getRec(q.get('rec'));
    if (rec) runJob({ rec });
  })();
})();
