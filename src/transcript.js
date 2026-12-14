// 字幕とチャットから文字起こしを組み立てる純粋ロジック。DOM と chrome API には触らない。
// content script・service worker・popup・Node のテストで共有する。
(function () {
  'use strict';

  const ANCHOR = 12;      // 先頭の切り捨てを探すときに使う、新しい字幕の先頭の文字数
  const MIN_ANCHOR = 4;   // これより短い字幕では切り捨ての照合をしない（誤一致を避ける）

  function clean(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  // 英数字どうしが接するときだけ空白を挟む。日本語は詰める
  function joiner(a, b) {
    return /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b) ? ' ' : '';
  }

  function commonPrefix(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a[i] === b[i]) i++;
    return i;
  }

  // 同じ字幕ブロックの前回の文字列と今回の文字列を1つの発言にまとめる。
  // Meet は直近の語を書き換え、長くなると先頭を切り捨てるので、単純な追記にしない。
  function mergeCaption(prev, next) {
    prev = clean(prev);
    next = clean(next);
    if (!prev) return next;
    if (!next) return prev;
    if (next.startsWith(prev)) return next;

    // 先頭の切り捨て: next の先頭が prev の途中に現れる。next は prev より先へ伸びていることが多いので、
    // 照合に使う先頭の長さを縮めながら探し、最初に見つかった位置で決める（位置 0 なら書き換え）
    for (let k = Math.min(ANCHOR, next.length); k >= MIN_ANCHOR; k--) {
      const i = prev.lastIndexOf(next.slice(0, k));
      if (i === 0) return next;
      if (i > 0) return prev.slice(0, i) + next;
    }

    // 語の書き換え・取り消し: 書き出しが同じなら同じ発言を言い直したものとして新しい方を採る
    if (commonPrefix(prev, next) >= Math.min(2, next.length)) return next;
    if (prev.includes(next)) return prev;
    return prev + joiner(prev, next) + next;
  }

  function newSession({ code, title, now }) {
    return {
      id: (code || 'meet') + '_' + now,
      code: code || '',
      title: title || '',
      startedAt: now,
      endedAt: null,
      updatedAt: now,
      nextId: 1,
      entries: [],
      chatIds: [],
      saved: false,
    };
  }

  function findEntry(session, id) {
    if (id == null) return null;
    for (let i = session.entries.length - 1; i >= 0; i--) {
      if (session.entries[i].id === id) return session.entries[i];
    }
    return null;
  }

  // 字幕ブロック1つ分の現在の文字列を反映する。id は前回このブロックに割り当てた発言 id（初回は null）。
  function upsertCaption(session, id, speaker, text, now) {
    speaker = clean(speaker);
    text = clean(text);
    let e = findEntry(session, id);
    if (e && e.speaker && speaker && e.speaker !== speaker) e = null;   // 同じ要素が別の話者に使い回された
    if (!e) {
      if (!text) return { id: null, changed: false };
      e = { id: session.nextId++, kind: 'caption', speaker, time: now, text };
      session.entries.push(e);
      return { id: e.id, changed: true };
    }
    const merged = mergeCaption(e.text, text);
    const changed = merged !== e.text || (!e.speaker && !!speaker);
    e.text = merged;
    if (!e.speaker) e.speaker = speaker;
    return { id: e.id, changed };
  }

  function addChat(session, msgId, speaker, text, time) {
    text = clean(text);
    if (!text || !msgId || session.chatIds.includes(msgId)) return false;
    session.chatIds.push(msgId);
    session.entries.push({ id: session.nextId++, kind: 'chat', speaker: clean(speaker), time, text });
    return true;
  }

  // チャットの表示時刻（「14:03」「午後2:03」「2:03 PM」）を base と同じ日の時刻にする。読めなければ null
  function parseClock(label, base) {
    const m = /(午前|午後|AM|PM)?\s*(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(label || '');
    if (!m) return null;
    let h = Number(m[2]);
    const ap = (m[1] || m[4] || '').toUpperCase();
    if ((ap === '午後' || ap === 'PM') && h < 12) h += 12;
    if ((ap === '午前' || ap === 'AM') && h === 12) h = 0;
    const d = new Date(base);
    d.setHours(h, Number(m[3]), 0, 0);
    return d.getTime();
  }

  const pad = (n) => String(n).padStart(2, '0');
  function fmtDate(t) {
    const d = new Date(t);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function fmtClock(t, sec) {
    const d = new Date(t);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}` + (sec ? `:${pad(d.getSeconds())}` : '');
  }
  function fmtDateTime(t) {
    return `${fmtDate(t)} ${fmtClock(t, false)}`;
  }

  function sortedEntries(session) {
    return session.entries
      .map((e, i) => [e, i])
      .sort((a, b) => a[0].time - b[0].time || a[1] - b[1])
      .map((x) => x[0])
      .filter((e) => e.text);
  }

  function formatTranscript(session, fmt) {
    const md = fmt !== 'txt';
    const title = session.title || session.code || 'Google Meet';
    const end = session.endedAt
      ? (fmtDate(session.endedAt) === fmtDate(session.startedAt) ? fmtClock(session.endedAt) : fmtDateTime(session.endedAt))
      : '（記録途中）';
    const head = [
      `会議コード: ${session.code || '不明'}`,
      `開始: ${fmtDateTime(session.startedAt)} / 終了: ${end}`,
    ];
    const lines = sortedEntries(session).map((e) => {
      const who = e.speaker || '（不明）';
      const tag = e.kind === 'chat' ? `(チャット) ${who}` : who;
      return `[${fmtClock(e.time, true)}] ${tag}: ${e.text}`;
    });
    const out = md
      ? [`# ${title}`, '', ...head.map((h) => `- ${h}`), '', lines.join('\n\n')]
      : [title, ...head, '', lines.join('\n')];
    return out.join('\n') + '\n';
  }

  function fileName(session, fmt) {
    const d = new Date(session.startedAt);
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    const code = (session.code || 'nocode').replace(/[^a-z0-9-]/gi, '');
    return `meet_${stamp}_${code}.${fmt === 'txt' ? 'txt' : 'md'}`;
  }

  const api = {
    clean, mergeCaption, newSession, upsertCaption, addChat, parseClock,
    formatTranscript, fileName, fmtDate, fmtClock, fmtDateTime, sortedEntries,
  };
  globalThis.MeetTranscript = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
