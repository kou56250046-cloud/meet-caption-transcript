// Whisper の文字起こし結果を整えて .md にする純粋ロジック。
// 過去の Meet の録音（字幕記録がある）だけは、字幕の話者名と突き合わせる。
// DOM と chrome API には触らない。録音の画面・transcribe ページと Node のテストで共有する。
(function () {
  'use strict';

  const T = globalThis.MeetTranscript || require('./transcript.js');

  const SELF = '自分';
  const OTHER = '相手';
  // 録音の種類。mode が無い録音は以前の Meet の録音
  const MODES = {
    tab: { label: 'このタブ', me: SELF, them: OTHER },
    pc: { label: 'PC の音', me: SELF, them: OTHER },
    mic: { label: 'マイクだけ', me: 'マイク', them: OTHER },
  };
  const CAPTION_LEAD_MS = 2500;   // 字幕は話し始めより遅れて出るので、字幕の時刻をこれだけ前へずらして重ねる
  const CAPTION_MAX_MS = 60000;   // 次の字幕が来ないとき、1つの字幕が続いたとみなす上限
  const JOIN_GAP_MS = 1500;       // 同じ話者の区切りがこれ以内に続けば1つの発言にまとめる
  const JOIN_MAX_CHARS = 300;     // まとめた発言の長さの上限

  // Meet が自分の字幕に付ける名前。相手のチャンネルの突き合わせからは外す
  const SELF_CAPTION_NAMES = ['あなた', 'You'];

  // 無音や雑音のときに Whisper が出しがちな定番の文。区切り全体がこれだけなら捨てる
  const HALLUCINATIONS = [
    /^ご視聴ありがとうございました[。！!]?$/,
    /^最後までご視聴(いただき)?ありがとうございました[。！!]?$/,
    /^チャンネル登録(よろしくお願いします|お願いします)?[。！!]?$/,
    /^(字幕|翻訳)(は|:|：)/,
    /^(おやすみなさい|ありがとうございました)[。！!]?$/,   // 単独で、しかも前後と離れているときだけ捨てる（下で判定）
    /^[\s。、…・♪]*$/,
  ];
  const WEAK = 4;   // HALLUCINATIONS のうち、この番号の正規表現は前後が無音のときだけ捨てる

  function clean(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  // pipeline の chunks（[{ text, timestamp: [開始秒, 終了秒|null] }]）を、絶対時刻つきの区切りにする。
  // 空・定番の幻聴・直前と同じ文の繰り返しを除く
  function toSegments(chunks, channel, recStartMs) {
    const out = [];
    const list = (chunks || [])
      .map((c) => {
        const [s, e] = c.timestamp || [];
        const start = Number.isFinite(s) ? s : null;
        return { text: clean(c.text), start, end: Number.isFinite(e) ? e : start };
      })
      .filter((c) => c.text && c.start != null);

    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const hit = HALLUCINATIONS.findIndex((re) => re.test(c.text));
      if (hit >= 0 && hit !== WEAK) continue;
      if (hit === WEAK) {
        const prev = list[i - 1];
        const next = list[i + 1];
        const isolated = (!prev || c.start - prev.end > 5) && (!next || next.start - c.end > 5);
        if (isolated) continue;
      }
      const last = out[out.length - 1];
      if (last && last.text === c.text) {   // 同じ文の繰り返しは1つにして、時刻だけ伸ばす
        last.end = recStartMs + c.end * 1000;
        continue;
      }
      out.push({
        channel,
        start: recStartMs + c.start * 1000,
        end: recStartMs + c.end * 1000,
        text: c.text,
      });
    }
    return out;
  }

  // 字幕記録の発言を、話者と時間の範囲にする（相手のチャンネルとの突き合わせ用）
  function captionSpans(entries) {
    const caps = (entries || [])
      .filter((e) => e.kind !== 'chat' && e.speaker && !SELF_CAPTION_NAMES.includes(e.speaker))
      .slice()
      .sort((a, b) => a.time - b.time);
    const all = (entries || []).filter((e) => e.kind !== 'chat').map((e) => e.time).sort((a, b) => a - b);
    return caps.map((e) => {
      const nextT = all.find((t) => t > e.time);
      const end = Math.min(nextT ?? e.time + CAPTION_MAX_MS, e.time + CAPTION_MAX_MS);
      return { speaker: e.speaker, start: e.time - CAPTION_LEAD_MS, end };
    });
  }

  function overlap(a0, a1, b0, b1) {
    return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  }

  // 区切りに話者名を付ける。自分のチャンネルは「自分」。相手は字幕の話者と最も長く重なる名前、無ければ「相手」
  // labels で名前を変えられる（マイクだけの録音は { me: 'マイク' }）
  function assignSpeakers(segments, entries, labels) {
    const me = (labels && labels.me) || SELF;
    const other = (labels && labels.them) || OTHER;
    const spans = captionSpans(entries);
    return segments.map((seg) => {
      if (seg.channel === 'me') return { ...seg, speaker: me };
      const score = new Map();
      const end = Math.max(seg.end, seg.start + 500);
      for (const sp of spans) {
        const o = overlap(seg.start, end, sp.start, sp.end);
        if (o > 0) score.set(sp.speaker, (score.get(sp.speaker) || 0) + o);
      }
      let best = other;
      let bestScore = 0;
      for (const [name, sc] of score) {
        if (sc > bestScore) {
          best = name;
          bestScore = sc;
        }
      }
      return { ...seg, speaker: best };
    });
  }

  // 両チャンネルを時刻順に並べ、同じ話者が続く短い区切りを1つの発言にまとめる
  function mergeTurns(segments) {
    const sorted = segments.slice().sort((a, b) => a.start - b.start);
    const out = [];
    for (const s of sorted) {
      const last = out[out.length - 1];
      if (last && last.speaker === s.speaker && s.start - last.end <= JOIN_GAP_MS
        && last.text.length + s.text.length <= JOIN_MAX_CHARS) {
        last.text += (/[A-Za-z0-9]$/.test(last.text) && /^[A-Za-z0-9]/.test(s.text) ? ' ' : '') + s.text;
        last.end = Math.max(last.end, s.end);
        continue;
      }
      out.push({ ...s });
    }
    return out;
  }

  // meta: { mode, title, code, startedAt, endedAt, model, device }
  function formatWhisper(meta, turns) {
    const mode = MODES[meta.mode];
    const title = (meta.title || (mode ? '会議の録音' : meta.code || 'Google Meet')) + '（Whisper 文字起こし）';
    const end = meta.endedAt
      ? (T.fmtDate(meta.endedAt) === T.fmtDate(meta.startedAt) ? T.fmtClock(meta.endedAt) : T.fmtDateTime(meta.endedAt))
      : '不明';
    const head = [
      mode ? `種類: ${mode.label}` : `会議コード: ${meta.code || '不明'}`,
      `開始: ${T.fmtDateTime(meta.startedAt)} / 終了: ${end}`,
      `モデル: ${meta.model}${meta.device ? `（${meta.device}）` : ''}`,
    ];
    const lines = turns.map((t) => `[${T.fmtClock(t.start, true)}] ${t.speaker}: ${t.text}`);
    return [`# ${title}`, '', ...head.map((h) => `- ${h}`), '', lines.join('\n\n')].join('\n') + '\n';
  }

  // 拡張子なしの名前。新しい録音は rec_YYYYMMDD-HHmm_<種類>、以前の Meet の録音は meet_YYYYMMDD-HHmm_<会議コード>
  function baseName(meta) {
    const old = T.fileName({ startedAt: meta.startedAt, code: meta.code }, 'md').replace(/\.md$/, '');
    return MODES[meta.mode] ? old.replace(/^meet_(\d{8}-\d{4})_.*$/, `rec_$1_${meta.mode}`) : old;
  }

  function whisperFileName(meta) {
    return baseName(meta) + '_whisper.md';
  }

  function audioFileName(meta) {
    return baseName(meta) + '.webm';
  }

  function labelsFor(mode) {
    const m = MODES[mode];
    return m ? { me: m.me, them: m.them } : null;
  }

  // 全部まとめて: 左右の chunks（と、あれば字幕記録）から .md の本文を作る
  function buildWhisperMarkdown({ meta, meChunks, themChunks, captionEntries }) {
    const segs = [
      ...toSegments(meChunks, 'me', meta.startedAt),
      ...toSegments(themChunks, 'them', meta.startedAt),
    ];
    const turns = mergeTurns(assignSpeakers(segs, captionEntries, labelsFor(meta.mode)));
    return formatWhisper(meta, turns);
  }

  const api = {
    toSegments, captionSpans, assignSpeakers, mergeTurns, formatWhisper,
    whisperFileName, audioFileName, buildWhisperMarkdown, labelsFor, SELF, OTHER, MODES,
  };
  globalThis.MeetAlign = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
