// 音量から「声のある区間」を見つけ、Whisper に渡す 28 秒以内の窓にまとめる純粋ロジック。
// 無音の部分を Whisper に渡すと定番の文を作り出しやすく、時間もかかるので、渡す前に除く。
(function () {
  'use strict';

  const DEFAULTS = {
    frameSec: 0.03,      // 音量を測る単位
    floorPct: 0.2,       // 雑音の大きさ＝音量の下から 20% の値
    marginDb: 12,        // 雑音よりこれだけ大きければ声とみなす
    minDb: -48,          // ただしこれより小さい音は声とみなさない
    joinGapSec: 0.6,     // これ以内の切れ目は同じ区間にする
    minSec: 0.25,        // これより短い区間は捨てる（咳・クリック音）
    padSec: 0.2,         // 区間の前後に足す余白
    windowSec: 28,       // Whisper に一度に渡す長さの上限
    windowGapSec: 4,     // 窓の中に含めてよい無音の長さ。Whisper は窓ごとに 30 秒分の計算をするので、詰めるほど速い
  };

  function frameDb(samples, sr, frameSec) {
    const n = Math.max(1, Math.round(sr * frameSec));
    const out = new Float32Array(Math.ceil(samples.length / n));
    for (let f = 0; f < out.length; f++) {
      let sum = 0;
      const s0 = f * n;
      const s1 = Math.min(samples.length, s0 + n);
      for (let i = s0; i < s1; i++) sum += samples[i] * samples[i];
      const rms = Math.sqrt(sum / Math.max(1, s1 - s0));
      out[f] = rms > 0 ? 20 * Math.log10(rms) : -120;
    }
    return { db: out, n };
  }

  // 声のある区間（サンプル番号の [start, end)）
  function voicedRegions(samples, sr, opts) {
    const o = { ...DEFAULTS, ...opts };
    const { db, n } = frameDb(samples, sr, o.frameSec);
    if (!db.length) return [];
    const sorted = Array.from(db).sort((a, b) => a - b);
    const floor = sorted[Math.floor((sorted.length - 1) * o.floorPct)];
    const th = Math.max(o.minDb, floor + o.marginDb);

    const regions = [];
    let cur = null;
    const gapFrames = Math.round(o.joinGapSec / o.frameSec);
    for (let f = 0; f < db.length; f++) {
      if (db[f] < th) continue;
      if (cur && f - cur.endF <= gapFrames) cur.endF = f + 1;
      else {
        cur = { startF: f, endF: f + 1 };
        regions.push(cur);
      }
    }
    const pad = Math.round(o.padSec * sr);
    return regions
      .filter((r) => (r.endF - r.startF) * o.frameSec >= o.minSec)
      .map((r) => ({
        start: Math.max(0, r.startF * n - pad),
        end: Math.min(samples.length, r.endF * n + pad),
      }));
  }

  // 区間を、長さ windowSec 以内・中の無音 windowGapSec 以内の窓にまとめる。
  // 1区間が windowSec より長いときはそのまま1つの窓にする（Whisper 側で 30 秒ずつに分けて読む）
  function packWindows(regions, sr, opts) {
    const o = { ...DEFAULTS, ...opts };
    const maxLen = o.windowSec * sr;
    const maxGap = o.windowGapSec * sr;
    const out = [];
    let w = null;
    for (const r of regions) {
      if (w && r.start - w.end <= maxGap && r.end - w.start <= maxLen) {
        w.end = Math.max(w.end, r.end);
      } else {
        w = { start: r.start, end: r.end };
        out.push(w);
      }
    }
    return out;
  }

  function speechWindows(samples, sr, opts) {
    return packWindows(voicedRegions(samples, sr, opts), sr, opts);
  }

  // 録音しながら使う区切り。音を少しずつ push すると、確定した区間を返す。
  // 区間は「声が joinGapSec 以上止まった」か「windowSec に達した」ところで閉じる。
  // 返す区間: { start, end, audio }  start/end は最初に push した音からのサンプル番号、audio はその間の音
  // 雑音の大きさは直近 historySec の音量の下から floorPct の値を追いかける（voicedRegions と同じ考え方）
  function createSegmenter(opts) {
    // maxThDb: 話し続けて雑音の見積もりが声の大きさまで上がっても、閾値はこれより上げない
    const o = { ...DEFAULTS, sampleRate: 16000, historySec: 30, maxThDb: -32, ...opts };
    const sr = o.sampleRate;
    const n = Math.max(1, Math.round(sr * o.frameSec));
    const gapF = Math.round(o.joinGapSec / o.frameSec);
    const padF = Math.ceil(o.padSec / o.frameSec);
    const maxF = Math.floor(o.windowSec / o.frameSec);
    const minF = Math.ceil(o.minSec / o.frameSec);
    const histMax = Math.round(o.historySec / o.frameSec);

    const hist = [];
    let th = o.minDb;
    let rest = new Float32Array(0);   // 1フレームに満たない残り
    const frames = [];                 // 残している音（フレーム単位）。frames[0] がフレーム番号 base
    let base = 0;
    let nextF = 0;                     // 次に入るフレームの番号
    let emittedUntil = 0;              // ここより前のフレームは返し済み
    let seg = null;                    // { startF, lastF }

    function updateThreshold() {
      const sorted = hist.slice().sort((a, b) => a - b);
      const floor = sorted[Math.floor((sorted.length - 1) * o.floorPct)];
      th = Math.max(o.minDb, Math.min(o.maxThDb, floor + o.marginDb));
    }

    function cut(f0, f1) {
      const a = Math.max(f0, base, emittedUntil);
      const b = Math.min(f1, nextF);
      const audio = new Float32Array(Math.max(0, b - a) * n);
      for (let f = a; f < b; f++) audio.set(frames[f - base], (f - a) * n);
      emittedUntil = b;
      return { start: a * n, end: b * n, audio };
    }

    function close(endF, padEnd, out) {
      const s = seg;
      seg = null;
      if (endF - s.startF < minF) return;
      out.push(cut(s.startF - padF, padEnd ? endF + padF : endF));
    }

    function trim() {
      // 区間が開いていなければ、前の余白に使う分だけ残して捨てる
      const keepFrom = seg ? Math.max(base, seg.startF - padF) : nextF - padF;
      const drop = Math.max(0, Math.min(frames.length, keepFrom - base));
      if (drop) {
        frames.splice(0, drop);
        base += drop;
      }
    }

    function frame(samples, out) {
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
      const rms = Math.sqrt(sum / samples.length);
      const db = rms > 0 ? 20 * Math.log10(rms) : -120;
      const f = nextF++;
      frames.push(samples);
      hist.push(db);
      if (hist.length > histMax) hist.shift();
      if (f % 10 === 0 || hist.length < 10) updateThreshold();

      const voiced = db >= th;
      if (voiced) {
        if (!seg) seg = { startF: f, lastF: f };
        else seg.lastF = f;
      }
      if (seg) {
        if (f - seg.lastF >= gapF) close(seg.lastF + 1, true, out);
        else if (f + 1 - Math.max(seg.startF - padF, base, emittedUntil) >= maxF) close(f + 1, false, out);   // 前の余白も含めて windowSec 以内
      }
      trim();
    }

    return {
      push(samples) {
        const out = [];
        let data = samples;
        if (rest.length) {
          data = new Float32Array(rest.length + samples.length);
          data.set(rest);
          data.set(samples, rest.length);
        }
        let i = 0;
        for (; i + n <= data.length; i += n) frame(data.slice(i, i + n), out);
        rest = data.slice(i);
        return out;
      },
      // 開いている区間を閉じて返す（録音の停止時）
      flush() {
        const out = [];
        if (seg) close(seg.lastF + 1, true, out);
        return out;
      },
      threshold: () => th,
    };
  }

  const api = { voicedRegions, packWindows, speechWindows, createSegmenter, DEFAULTS };
  globalThis.MeetVad = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
