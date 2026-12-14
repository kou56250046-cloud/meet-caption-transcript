import test from 'node:test';
import assert from 'node:assert/strict';
import A from '../src/align.js';

const at = (h, m, s = 0) => new Date(2026, 11, 8, h, m, s).getTime();
const REC = at(14, 0, 0);   // 録音の開始
const ch = (text, s, e) => ({ text, timestamp: [s, e] });

test('toSegments: 秒を絶対時刻にし、空白を整える', () => {
  const segs = A.toSegments([ch('  今日の議題は ', 3, 5.5)], 'them', REC);
  assert.deepEqual(segs, [{ channel: 'them', start: REC + 3000, end: REC + 5500, text: '今日の議題は' }]);
});

test('toSegments: 終了が null なら開始と同じにする', () => {
  const [s] = A.toSegments([ch('最後の文', 10, null)], 'me', REC);
  assert.equal(s.end, REC + 10000);
});

test('toSegments: 定番の幻聴と空の区切りを捨てる', () => {
  const segs = A.toSegments([
    ch('ご視聴ありがとうございました', 0, 2),
    ch('。', 3, 4),
    ch('チャンネル登録お願いします', 5, 7),
    ch('本題に入ります', 8, 10),
  ], 'them', REC);
  assert.deepEqual(segs.map((s) => s.text), ['本題に入ります']);
});

test('toSegments: 「ありがとうございました」は会話の中なら残し、孤立していれば捨てる', () => {
  const inTalk = A.toSegments([ch('資料を送ります', 0, 2), ch('ありがとうございました', 2.5, 4)], 'them', REC);
  assert.equal(inTalk.length, 2);
  const alone = A.toSegments([ch('資料を送ります', 0, 2), ch('ありがとうございました', 30, 32)], 'them', REC);
  assert.deepEqual(alone.map((s) => s.text), ['資料を送ります']);
});

test('toSegments: 同じ文の繰り返しは1つにまとめ、終了時刻を伸ばす', () => {
  const segs = A.toSegments([ch('はい', 0, 1), ch('はい', 1, 2), ch('はい', 2, 3), ch('次です', 4, 5)], 'them', REC);
  assert.deepEqual(segs.map((s) => s.text), ['はい', '次です']);
  assert.equal(segs[0].end, REC + 3000);
});

test('assignSpeakers: 自分のチャンネルは「自分」', () => {
  const [s] = A.assignSpeakers([{ channel: 'me', start: REC, end: REC + 1000, text: 'x' }], []);
  assert.equal(s.speaker, '自分');
});

test('assignSpeakers: 相手は時刻の重なる字幕の話者名。字幕は遅れて出る分を前へずらす', () => {
  const entries = [
    { kind: 'caption', speaker: '山田', time: REC + 4000, text: '…' },
    { kind: 'caption', speaker: '佐藤', time: REC + 20000, text: '…' },
  ];
  const segs = [
    { channel: 'them', start: REC + 2000, end: REC + 8000, text: 'a' },    // 字幕（4秒）より少し前に話し始める
    { channel: 'them', start: REC + 21000, end: REC + 25000, text: 'b' },
  ];
  assert.deepEqual(A.assignSpeakers(segs, entries).map((s) => s.speaker), ['山田', '佐藤']);
});

test('assignSpeakers: 重なる字幕が無い・自分の字幕・チャットは使わず「相手」', () => {
  const entries = [
    { kind: 'caption', speaker: 'あなた', time: REC + 1000, text: '…' },
    { kind: 'chat', speaker: '山田', time: REC + 1000, text: '…' },
  ];
  const [s] = A.assignSpeakers([{ channel: 'them', start: REC, end: REC + 3000, text: 'a' }], entries);
  assert.equal(s.speaker, '相手');
});

test('assignSpeakers: 複数の字幕にまたがるときは長く重なる方', () => {
  const entries = [
    { kind: 'caption', speaker: '山田', time: REC + 2500, text: '…' },
    { kind: 'caption', speaker: '佐藤', time: REC + 4000, text: '…' },
  ];
  // 山田: [0, 4000]、佐藤: [1500, 64000]。区切り [3000, 12000] は佐藤と長く重なる
  const [s] = A.assignSpeakers([{ channel: 'them', start: REC + 3000, end: REC + 12000, text: 'a' }], entries);
  assert.equal(s.speaker, '佐藤');
});

test('mergeTurns: 時刻順に並べ、同じ話者の続く区切りをまとめる', () => {
  const turns = A.mergeTurns([
    { speaker: '山田', start: REC + 7000, end: REC + 8000, text: '次に' },   // 3秒あくので別の発言
    { speaker: '山田', start: REC + 0, end: REC + 4000, text: '最初に' },
    { speaker: '自分', start: REC + 10000, end: REC + 11000, text: 'はい' },
    { speaker: '山田', start: REC + 12000, end: REC + 13000, text: '以上' },
  ]);
  assert.deepEqual(turns.map((t) => `${t.speaker}:${t.text}`), ['山田:最初に', '山田:次に', '自分:はい', '山田:以上']);
  const joined = A.mergeTurns([
    { speaker: '山田', start: REC, end: REC + 4000, text: '最初に' },
    { speaker: '山田', start: REC + 5000, end: REC + 6000, text: '次に' },
  ]);
  assert.deepEqual(joined.map((t) => t.text), ['最初に次に']);
});

test('buildWhisperMarkdown: 見出しと行の形', () => {
  const md = A.buildWhisperMarkdown({
    meta: { title: '定例ミーティング', code: 'abc-defg-hij', startedAt: REC, endedAt: at(15, 2), model: 'whisper-large-v3-turbo', device: 'WebGPU' },
    meChunks: [ch('はい、まず先週の件ですが', 19, 22)],
    themChunks: [ch('今日の議題は', 1, 3)],
    captionEntries: [{ kind: 'caption', speaker: '山田', time: REC + 2000, text: '今日の議題は' }],
  });
  assert.equal(md, [
    '# 定例ミーティング（Whisper 文字起こし）',
    '',
    '- 会議コード: abc-defg-hij',
    '- 開始: 2026-12-08 14:00 / 終了: 15:02',
    '- モデル: whisper-large-v3-turbo（WebGPU）',
    '',
    '[14:00:01] 山田: 今日の議題は',
    '',
    '[14:00:19] 自分: はい、まず先週の件ですが',
    '',
  ].join('\n'));
});

test('buildWhisperMarkdown: 新しい録音（字幕なし）は種類を見出しにし、マイクだけなら話者は「マイク」', () => {
  const md = A.buildWhisperMarkdown({
    meta: { mode: 'mic', title: '', startedAt: REC, endedAt: at(15, 2), model: 'whisper-small', device: 'WASM' },
    meChunks: [ch('では始めます', 1, 3)],
    themChunks: [],
  });
  assert.equal(md, [
    '# 会議の録音（Whisper 文字起こし）',
    '',
    '- 種類: マイクだけ',
    '- 開始: 2026-12-08 14:00 / 終了: 15:02',
    '- モデル: whisper-small（WASM）',
    '',
    '[14:00:01] マイク: では始めます',
    '',
  ].join('\n'));
  const tab = A.buildWhisperMarkdown({
    meta: { mode: 'tab', title: 'Zoom 会議', startedAt: REC, endedAt: at(15, 2), model: 'whisper-small' },
    meChunks: [ch('はい', 5, 6)],
    themChunks: [ch('こんにちは', 1, 2)],
  });
  assert.match(tab, /^# Zoom 会議（Whisper 文字起こし）\n\n- 種類: このタブ\n/);
  assert.match(tab, /\[14:00:01\] 相手: こんにちは\n\n\[14:00:05\] 自分: はい\n$/);
});

test('ファイル名: 新しい録音は rec_<日時>_<種類>', () => {
  const meta = { startedAt: at(14, 0), mode: 'pc' };
  assert.equal(A.whisperFileName(meta), 'rec_20261208-1400_pc_whisper.md');
  assert.equal(A.audioFileName(meta), 'rec_20261208-1400_pc.webm');
});

test('ファイル名: 字幕版と並ぶ _whisper.md と .webm', () => {
  const meta = { startedAt: at(14, 0), code: 'abc-defg-hij' };
  assert.equal(A.whisperFileName(meta), 'meet_20261208-1400_abc-defg-hij_whisper.md');
  assert.equal(A.audioFileName(meta), 'meet_20261208-1400_abc-defg-hij.webm');
});
