// 録音の画面（小さな拡張のウィンドウ）。音を取り、webm に録り、会議中に Whisper で逐次に文字にする。
// 種類: tab＝このタブの音＋マイク / pc＝PC の音（Chrome の選択画面か、ステレオミキサーなどの入力）＋マイク / mic＝マイクだけ
// 左＝マイク（自分）、右＝相手。音も文字も外へは送らない。
(function () {
  'use strict';

  const A = globalThis.MeetAlign;
  const V = globalThis.MeetVad;
  const R = globalThis.MeetRecStore;
  const W = globalThis.MeetWhisper;
  const T = globalThis.MeetTranscript;
  const $ = (id) => document.getElementById(id);

  const SR = 16000;
  const FOLDER = 'meet-transcripts/';
  const SLICE_MS = 10000;                 // 10 秒ごとに IndexedDB へ書く
  const MIME = 'audio/webm;codecs=opus';
  const BITRATE = 64000;                  // 左右合わせて。1時間でおよそ 28MB
  const JOIN_GAP = 4 * SR;                // 順番待ちで、これ以内に続く同じチャンネルの区間はまとめて起こす
  const MAX_LEN = 28 * SR;                // まとめる長さの上限（Whisper の 1 窓 30 秒に収める）
  const AUTOPLAY_WAIT_MS = 1000;          // 音を扱う許可が自動で下りるのを待つ時間
  const MODELS = [
    { id: 'whisper-small', label: 'small（速い・CPU 向け）' },
    { id: 'whisper-large-v3-turbo', label: 'large-v3-turbo（精度が高い・GPU 向け）' },
  ];
  const STEREO_MIX = /ステレオ\s*ミキサー|stereo\s*mix|what\s*u\s*hear|wave\s*out|loopback/i;

  const q = new URLSearchParams(location.search);
  const mode = A.MODES[q.get('mode')] ? q.get('mode') : 'mic';
  const tabId = Number(q.get('tabId')) || null;
  const tabTitle = mode === 'tab' ? (q.get('title') || '') : '';
  const labels = A.labelsFor(mode);

  let phase = 'idle';          // idle → rec → finishing → done
  let mic = null;
  let cur = null;              // { rec, recorder, ctx, streams, seq, writing }
  let gpu = false;
  let liveOn = true;
  let liveComplete = true;     // 録音の最初から最後まで逐次で起こしたか（途中でオフにしたら全体をあとで起こす）
  const live = { me: [], them: [] };
  const queues = { me: [], them: [] };
  let segs = null;
  let worker = null;
  let ready = false;
  let modelFailed = false;
  let modelId = '';
  let deviceLabel = '';
  let running = null;
  let liveWrites = Promise.resolve();
  let timer = null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const pad = (n) => String(n).padStart(2, '0');
  function elapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
  }
  function setStatus(text) { $('status').textContent = text; }
  function setPhase(p) {
    phase = p;
    $('head').dataset.state = p;
  }
  function note(text) {
    $('note').textContent = text || '';
    $('note').hidden = !text;
  }
  function engine(text) { $('engine').textContent = text; }
  function withTimeout(p, ms) {
    return Promise.race([p, new Promise((resolve) => setTimeout(resolve, ms))]);
  }

  async function getSettings() {
    const { settings } = await chrome.storage.local.get('settings');
    return settings || {};
  }
  async function saveSetting(patch) {
    const s = await getSettings();
    await chrome.storage.local.set({ settings: { ...s, ...patch } });
  }

  async function download(blob, name) {
    const url = URL.createObjectURL(blob);
    try {
      await chrome.downloads.download({ url, filename: FOLDER + name, conflictAction: 'uniquify', saveAs: false });
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  function metaOf(rec) {
    return {
      mode, title: rec.title || '', startedAt: rec.startedAt, endedAt: rec.endedAt,
      model: modelId || 'whisper', device: deviceLabel,
    };
  }

  // ---- モデルと逐次の文字起こし ----

  async function renderModels(settings) {
    const avail = [];
    for (const m of MODELS) if (await W.hasModel(m.id)) avail.push(m);
    const sel = $('model');
    sel.replaceChildren(...avail.map((m) => {
      const o = el('option', null, m.label);
      o.value = m.id;
      return o;
    }));
    const want = avail.some((m) => m.id === settings.liveModel) ? settings.liveModel : (avail[0] || {}).id;
    if (want) sel.value = want;
    $('modelRow').hidden = avail.length < 2;
    sel.onchange = async () => {
      await saveSetting({ liveModel: sel.value });
      if (liveOn) loadModel();
    };
    return avail.length > 0;
  }

  async function loadModel() {
    if (worker) worker.stop();
    worker = null;
    ready = false;
    modelFailed = false;
    modelId = $('model').value;
    if (!modelId) {
      modelFailed = true;
      engine('モデルが入っていません（full 版の zip を使ってください）');
      return;
    }
    const w = W.startWorker();
    worker = w;
    engine('モデルを読み込んでいます…');
    try {
      const dev = await w.load(modelId, gpu ? 'webgpu' : 'wasm', (p) => {
        if (p.total && w === worker) engine(`モデルを読み込んでいます… ${Math.round((p.loaded / p.total) * 100)}%`);
      });
      if (w !== worker) return;
      deviceLabel = dev === 'webgpu' ? 'WebGPU' : 'WASM';
      ready = true;
      engine(`${modelId.replace('whisper-', '')}（${deviceLabel}）`);
      pump();
    } catch (e) {
      if (w !== worker) return;
      modelFailed = true;
      liveComplete = false;
      queues.me.length = 0;
      queues.them.length = 0;
      updateLag();
      engine('モデルを読み込めませんでした: ' + (e && e.message || e));
    }
  }

  function stopModel() {
    if (worker) worker.stop();
    worker = null;
    ready = false;
  }

  function queuedSec() {
    const n = queues.me.reduce((a, s) => a + s.end - s.start, 0) + queues.them.reduce((a, s) => a + s.end - s.start, 0);
    return n / SR + (running ? running.sec : 0);
  }

  function updateLag() {
    const lag = $('lag');
    if (!liveOn) {
      lag.textContent = '';
      return;
    }
    const sec = Math.round(queuedSec());
    lag.textContent = sec ? `文字起こし待ち 約 ${sec} 秒分` : '';
    lag.classList.toggle('behind', sec > 30);
  }

  function enqueue(channel, s) {
    queues[channel].push({ channel, ...s });
    updateLag();
    pump();
  }

  // 一番早く始まった区間と、同じチャンネルで続く区間を 28 秒までまとめて取り出す。
  // 空いていれば1区間ずつすぐ起こし（遅れ優先）、溜まっていればまとめて1回で起こす（Whisper は短くても 30 秒分の計算をするため）
  function take() {
    const chans = ['me', 'them'].filter((c) => queues[c].length);
    if (!chans.length) return null;
    const ch = chans.sort((a, b) => queues[a][0].start - queues[b][0].start)[0];
    const list = queues[ch];
    const first = list[0];
    let end = first.end;
    let n = 1;
    while (n < list.length && list[n].start - end <= JOIN_GAP && list[n].end - first.start <= MAX_LEN) {
      end = list[n].end;
      n++;
    }
    const items = list.splice(0, n);
    const audio = new Float32Array(end - first.start);
    for (const it of items) audio.set(it.audio, it.start - first.start);
    return { channel: ch, start: first.start, end, audio, sec: (end - first.start) / SR };
  }

  async function pump() {
    if (running || !ready || !worker) return;
    const job = take();
    if (!job) return;
    running = job;
    updateLag();
    const w = worker;
    try {
      const chunks = await w.run(job.audio, job.start / SR);
      addResult(job.channel, chunks);
    } catch (e) {
      if (w === worker) note('文字起こしに失敗した区間があります: ' + (e && e.message || e));
    }
    running = null;
    updateLag();
    pump();
  }

  function addResult(channel, chunks) {
    if (!chunks || !chunks.length || !cur) return;
    live[channel].push(...chunks);
    const id = cur.rec.id;
    const snapshot = { me: live.me.slice(), them: live.them.slice() };
    liveWrites = liveWrites.then(() => R.updateRec(id, { live: snapshot, liveModel: modelId, liveDevice: deviceLabel })).catch(() => {});
    for (const s of A.toSegments(chunks, channel, cur.rec.startedAt)) renderLine(channel, s);
  }

  function renderLine(channel, s) {
    const box = $('lines');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    const li = el('li', channel);
    li.dataset.start = String(s.start);
    const t = el('time', null, T.fmtClock(s.start, true));
    li.append(t, el('b', null, (channel === 'me' ? labels.me : labels.them) + ':'), document.createTextNode(s.text));
    // 時刻順に差し込む（左右のチャンネルの結果は前後して届く）
    let after = box.lastElementChild;
    while (after && Number(after.dataset.start) > s.start) after = after.previousElementSibling;
    if (after) after.after(li);
    else box.prepend(li);
    $('emptyLines').hidden = true;
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  // 順番待ちが空になるまで待つ。モデルが使えなければ false
  function drain(onTick) {
    return new Promise((resolve) => {
      const check = () => {
        if (modelFailed) return resolve(false);
        if (!running && !queues.me.length && !queues.them.length) return resolve(true);
        onTick(queuedSec());
        setTimeout(check, 500);
      };
      check();
    });
  }

  function setLive(on) {
    liveOn = on;
    saveSetting({ liveTranscribe: on });
    if (!on) {
      if (phase === 'rec') liveComplete = false;
      queues.me.length = 0;
      queues.them.length = 0;
      engine('会議中の文字起こしはオフです（停止後にまとめて起こします）');
      if (phase !== 'rec') stopModel();
    } else if (!worker) {
      loadModel();
    } else if (ready) {
      engine(`${modelId.replace('whisper-', '')}（${deviceLabel}）`);
    }
    updateLag();
  }

  // ---- 音の取得 ----

  async function getMic() {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      return null;
    }
  }

  async function renderSources(settings) {
    const devs = (await navigator.mediaDevices.enumerateDevices())
      .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
    const opts = [{ value: 'display', text: '画面全体＋システムの音声（Chrome の選択画面）' }]
      .concat(devs.map((d) => ({ value: d.deviceId, text: (d.label || 'マイク入力') + (STEREO_MIX.test(d.label) ? '（PC の音）' : '') })));
    const sel = $('src');
    sel.replaceChildren(...opts.map((o) => {
      const e = el('option', null, o.text);
      e.value = o.value;
      return e;
    }));
    if (opts.some((o) => o.value === settings.pcSource)) sel.value = settings.pcSource;
    const mix = devs.find((d) => STEREO_MIX.test(d.label));
    const hint = () => {
      $('srcHint').textContent = sel.value === 'display'
        ? '開始すると Chrome の選択画面が出ます。「画面全体」を選び、「システムの音声を共有」をオンにしてください。会議の参加者には何も届きません。映像は保存しません。'
          + (mix ? `（「${mix.label}」を選ぶと、選択画面なしで録れます）` : '')
        : 'この入力の音を「相手」として録ります。ステレオミキサーなら PC で鳴っている音がそのまま入ります。';
    };
    sel.onchange = hint;
    hint();
    $('srcRow').hidden = false;
    $('srcHint').hidden = false;
  }

  async function getDisplayAudio() {
    const s = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      monitorTypeSurfaces: 'include',
    });
    const audio = s.getAudioTracks();
    if (!audio.length) {
      s.getTracks().forEach((t) => t.stop());
      throw new Error('音が共有されませんでした。選択画面で「画面全体」を選び、「システムの音声を共有」をオンにしてください');
    }
    s.getVideoTracks().forEach((t) => t.stop());   // 映像は使わない
    return new MediaStream(audio);
  }

  async function getOther() {
    if (mode === 'tab') {
      const r = await chrome.runtime.sendMessage({ type: 'rec-stream-id', tabId });
      if (!r || !r.ok) throw new Error((r && r.error) || 'タブの音を取れませんでした');
      return navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: r.streamId } },
        video: false,
      });
    }
    if (mode === 'pc') {
      const src = $('src').value;
      await saveSetting({ pcSource: src });
      if (src === 'display') return getDisplayAudio();
      return navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: src }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    }
    return null;
  }

  // ---- 録音 ----

  // auto: 画面を開いた直後の自動開始。音を扱う許可が下りていなければ開始ボタンを出して待つ
  async function start(auto) {
    if (phase !== 'idle') return;
    $('startBtn').disabled = true;
    note('');
    setStatus('録音を始めています…');
    const ctx = new AudioContext();
    if (ctx.state !== 'running') await withTimeout(ctx.resume(), AUTOPLAY_WAIT_MS);
    if (ctx.state !== 'running') {
      ctx.close().catch(() => {});
      if (auto) {
        $('startBtn').hidden = false;
        $('startBtn').disabled = false;
        setStatus('「録音を開始」を押してください');
        return;
      }
    }
    let other = null;
    try {
      if (mode === 'mic' && !mic) throw new Error('マイクを使えません。アドレスバー左のアイコンからマイクを許可して、この画面を開き直してください');
      other = await getOther();
      await begin(ctx, other);
    } catch (e) {
      if (other) other.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});
      const msg = e && e.name === 'NotAllowedError' && mode === 'pc' ? '選択画面が閉じられたか、許可されませんでした' : (e && e.message || String(e));
      note('録音を始められませんでした: ' + msg);
      setStatus('開始できませんでした');
      $('startBtn').hidden = false;
      $('startBtn').disabled = false;
    }
  }

  async function begin(ctx, other) {
    const merger = ctx.createChannelMerger(2);
    const mono = () => {
      const g = ctx.createGain();
      g.channelCount = 1;
      g.channelCountMode = 'explicit';
      g.channelInterpretation = 'speakers';
      return g;
    };
    if (other) {
      const src = ctx.createMediaStreamSource(other);
      if (mode === 'tab') src.connect(ctx.destination);   // タブの音は録ると聞こえなくなるので、スピーカーにも流す
      const right = mono();
      src.connect(right);
      right.connect(merger, 0, 1);
    }
    if (mic) {
      const left = mono();
      ctx.createMediaStreamSource(mic).connect(left);
      left.connect(merger, 0, 0);
    }
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    merger.connect(dest);

    await ctx.audioWorklet.addModule(chrome.runtime.getURL('src/pcm-worklet.js'));
    const node = new AudioWorkletNode(ctx, 'pcm-down', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'discrete',
    });
    merger.connect(node);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(ctx.destination);   // 出力をつないでおくと確実に処理が回る

    const now = Date.now();
    const rec = {
      id: mode + '_' + now, mode, tabId, title: tabTitle,
      startedAt: now, endedAt: null, updatedAt: now,
      mime: MIME, bytes: 0, micOk: !!mic, saved: false, live: { me: [], them: [] },
    };
    await R.putRec(rec);

    const recorder = new MediaRecorder(dest.stream, { mimeType: MIME, audioBitsPerSecond: BITRATE });
    cur = { rec, recorder, ctx, streams: [other, mic].filter(Boolean), seq: 0, writing: Promise.resolve() };
    const c = cur;
    recorder.ondataavailable = (ev) => {
      if (!ev.data || !ev.data.size) return;
      const seq = c.seq++;
      c.writing = c.writing.then(() => R.addChunk(c.rec.id, seq, ev.data)).catch(() => {});
    };

    segs = { me: V.createSegmenter(), them: V.createSegmenter() };
    node.port.onmessage = (ev) => {
      if (phase !== 'rec') return;
      const { l, r } = ev.data;
      // オフの間も区切りは進めて、時刻を録音と合わせておく
      const a = segs.me.push(l);
      const b = mode === 'mic' ? [] : segs.them.push(r);
      if (!liveOn) return;
      if (modelFailed) {   // モデルが使えないなら音を溜めない。停止後に一覧のページで起こし直す
        liveComplete = false;
        return;
      }
      for (const s of a) enqueue('me', s);
      for (const s of b) enqueue('them', s);
    };

    // 相手の音が止まった（タブを閉じた・共有を停止した）ら録音も止める
    if (other) {
      other.getAudioTracks()[0].addEventListener('ended', () => stop());
    }

    recorder.start(SLICE_MS);
    liveComplete = liveOn;
    setPhase('rec');
    const win = await chrome.windows.getCurrent();
    await chrome.storage.local.set({
      recState: { recId: rec.id, mode, tabId, windowId: win.id, startedAt: now, micOk: !!mic, phase: 'rec' },
    });

    $('setup').hidden = false;
    $('srcRow').hidden = true;
    $('srcHint').hidden = true;
    $('modelRow').hidden = true;
    $('startBtn').hidden = true;
    $('stopBtn').hidden = false;
    $('stopBtn').disabled = false;
    if (!mic && mode !== 'mic') note('マイクを使えないため、相手の音だけを録っています。');
    const tick = () => setStatus('録音中 ' + elapsed(Date.now() - now));
    tick();
    timer = setInterval(tick, 1000);
  }

  async function stop() {
    if (phase !== 'rec') return;
    setPhase('finishing');
    clearInterval(timer);
    $('stopBtn').disabled = true;
    $('setup').hidden = true;
    setStatus('録音を止めています…');
    const c = cur;

    if (liveOn) {
      for (const s of segs.me.flush()) enqueue('me', s);
      for (const s of segs.them.flush()) enqueue('them', s);
    }
    await new Promise((resolve) => {
      c.recorder.addEventListener('stop', resolve, { once: true });
      if (c.recorder.state !== 'inactive') c.recorder.stop();
      else resolve();
    });
    await c.writing;
    c.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    await c.ctx.close().catch(() => {});

    const rec = await R.updateRec(c.rec.id, { endedAt: Date.now() });
    const { recState } = await chrome.storage.local.get('recState');
    if (recState) await chrome.storage.local.set({ recState: { ...recState, phase: 'finishing' } });

    const done = [];
    try {
      if (rec && rec.bytes) {
        const name = A.audioFileName(metaOf(rec));
        await download(await R.getBlob(rec.id), name);
        await R.updateRec(rec.id, { saved: true });
        done.push('音声: ' + name);
      } else {
        done.push('音声は空でした（何も録れていません）');
      }

      const finished = liveOn && liveComplete
        && await drain((sec) => setStatus(`残りを文字にしています… 約 ${Math.round(sec)} 秒分`));
      await liveWrites;
      if (finished) {
        const meta = metaOf(rec || c.rec);
        const body = A.buildWhisperMarkdown({ meta, meChunks: live.me, themChunks: live.them });
        const name = A.whisperFileName(meta);
        await download(new Blob([body], { type: 'text/markdown;charset=utf-8' }), name);
        await R.updateRec(c.rec.id, { whisperDone: true });
        done.push('文字起こし: ' + name);
      } else if (rec && rec.bytes) {
        // 会議中に起こしていない部分がある。録音全体を一覧のページで起こし直す
        await chrome.tabs.create({ url: chrome.runtime.getURL('src/transcribe.html') + '?rec=' + encodeURIComponent(rec.id) + '&auto=1' });
        done.push('文字起こしは「録音と Whisper 文字起こし」のタブで続けています');
      }
    } catch (e) {
      done.push('保存に失敗しました: ' + (e && e.message || e));
    } finally {
      stopModel();
      await chrome.storage.local.remove('recState');
      setPhase('done');
      setStatus('終わりました');
      $('lag').textContent = '';
      $('doneText').textContent = 'ダウンロード / meet-transcripts に保存しました。' + done.join(' / ');
      $('done').hidden = false;
    }
  }

  // ---- 画面 ----

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.type !== 'rec-stop') return false;
    stop();
    reply({ ok: true });
    return false;
  });

  window.addEventListener('beforeunload', (ev) => {
    if (phase === 'rec' || phase === 'finishing') {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });

  $('startBtn').onclick = () => start(false);
  $('stopBtn').onclick = () => stop();
  $('closeBtn').onclick = () => window.close();
  $('liveOn').onchange = (ev) => setLive(ev.target.checked);

  async function init() {
    const settings = await getSettings();
    liveOn = settings.liveTranscribe !== false;
    $('liveOn').checked = liveOn;
    $('modeLabel').textContent = A.MODES[mode].label + (tabTitle ? '：' + tabTitle : '');
    document.title = A.MODES[mode].label + ' の録音';
    $('setup').hidden = false;

    gpu = await W.detectGpu();
    const haveModel = await renderModels(settings);
    if (!haveModel) {
      modelFailed = true;
      engine('モデルが入っていません（録音だけ行います）');
    } else if (liveOn) {
      loadModel();   // 録音の準備と並行して読み込む
    } else {
      engine('会議中の文字起こしはオフです（停止後にまとめて起こします）');
    }

    setStatus('マイクの許可を確認しています…');
    mic = await getMic();
    if (!mic) {
      note(mode === 'mic'
        ? 'マイクを使えません。アドレスバー左のアイコンからマイクを許可して、この画面を開き直してください。'
        : 'マイクを使えないため、相手の音だけを録ります。');
    }
    if (mode === 'pc') {
      await renderSources(settings);   // マイクの許可の後なら入力の名前が出る
      $('startBtn').hidden = false;
      $('startBtn').disabled = false;
      setStatus('相手の音の入力元を選んで「録音を開始」を押してください');
      return;
    }
    if (mode === 'mic' && !mic) {
      setStatus('開始できません');
      return;
    }
    await start(true);
  }

  init();
})();
