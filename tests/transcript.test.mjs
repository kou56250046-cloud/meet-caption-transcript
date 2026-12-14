import test from 'node:test';
import assert from 'node:assert/strict';
import T from '../src/transcript.js';

const at = (h, m, s = 0) => new Date(2026, 11, 8, h, m, s).getTime();

test('mergeCaption: 追記はそのまま伸ばす', () => {
  assert.equal(T.mergeCaption('今日の議題は', '今日の議題は売上です'), '今日の議題は売上です');
});

test('mergeCaption: 直近の語の書き換えは新しい方を採る', () => {
  assert.equal(T.mergeCaption('今日のぎだいは', '今日の議題は'), '今日の議題は');
  assert.equal(T.mergeCaption('今日のぎだいは', '今日の議題は売上と'), '今日の議題は売上と');   // 書き出し近くの書き換え
  assert.equal(T.mergeCaption('今日の会議と今日のぎだい', '今日の会議と今日の議題'), '今日の会議と今日の議題');   // 同じ語の繰り返しに惑わされない
  assert.equal(T.mergeCaption('let us start the meating', 'let us start the meeting'), 'let us start the meeting');
});

test('mergeCaption: 語の取り消しで短くなったら短い方を採る', () => {
  assert.equal(T.mergeCaption('今日の議題はえっと', '今日の議題は'), '今日の議題は');
});

test('mergeCaption: 先頭が切り捨てられても前の部分を失わない', () => {
  const prev = '最初に売上の報告をします。先月は前年比で一割伸びました';
  const next = '先月は前年比で一割伸びました。次に採用です';
  assert.equal(T.mergeCaption(prev, next), '最初に売上の報告をします。先月は前年比で一割伸びました。次に採用です');
});

test('mergeCaption: 切り捨てと末尾の書き換えが同時に起きても重ならない', () => {
  const prev = 'はじめに全体の連絡です。来週の定例は休みにしまう';
  const next = '来週の定例は休みにします';
  assert.equal(T.mergeCaption(prev, next), 'はじめに全体の連絡です。来週の定例は休みにします');
});

test('mergeCaption: 繋がらない文は後ろに足す（英数字の間だけ空白）', () => {
  assert.equal(T.mergeCaption('はい', 'わかりました'), 'はいわかりました');
  assert.equal(T.mergeCaption('ok', 'thanks'), 'ok thanks');
  assert.equal(T.mergeCaption('あいうえおかきくけこ', 'かきくけ'), 'あいうえおかきくけ');
});

test('upsertCaption: 同じブロックは1発言にまとめ、話者が違えば分ける', () => {
  const s = T.newSession({ code: 'abc-defg-hij', title: '', now: at(14, 0) });
  let r = T.upsertCaption(s, null, '山田', 'こんにちは', at(14, 0, 5));
  assert.equal(r.changed, true);
  const id = r.id;
  r = T.upsertCaption(s, id, '山田', 'こんにちは皆さん', at(14, 0, 6));
  assert.equal(r.id, id);
  assert.equal(s.entries.length, 1);
  assert.equal(s.entries[0].text, 'こんにちは皆さん');
  assert.equal(s.entries[0].time, at(14, 0, 5));   // 時刻は言い始め

  r = T.upsertCaption(s, id, '山田', 'こんにちは皆さん', at(14, 0, 7));
  assert.equal(r.changed, false);

  r = T.upsertCaption(s, id, '佐藤', 'はい', at(14, 0, 8));   // 要素の使い回し
  assert.notEqual(r.id, id);
  assert.equal(s.entries.length, 2);
});

test('upsertCaption: 空の字幕では発言を作らない', () => {
  const s = T.newSession({ code: '', title: '', now: 0 });
  const r = T.upsertCaption(s, null, '山田', '   ', 1);
  assert.equal(r.id, null);
  assert.equal(s.entries.length, 0);
});

test('addChat: 同じメッセージ id は1回だけ', () => {
  const s = T.newSession({ code: 'x', title: '', now: 0 });
  assert.equal(T.addChat(s, 'm1', '佐藤', '資料です', 10), true);
  assert.equal(T.addChat(s, 'm1', '佐藤', '資料です', 20), false);
  assert.equal(T.addChat(s, 'm2', '佐藤', '', 20), false);
  assert.equal(s.entries.length, 1);
});

test('parseClock: 24時間・午前午後・AM/PM', () => {
  const base = at(9, 0);
  assert.equal(T.parseClock('14:03', base), at(14, 3));
  assert.equal(T.parseClock('午後2:03', base), at(14, 3));
  assert.equal(T.parseClock('2:03 PM', base), at(14, 3));
  assert.equal(T.parseClock('午前12:10', base), at(0, 10));
  assert.equal(T.parseClock('たった今', base), null);
});

test('formatTranscript: 見出し・時刻順・話者・チャット（md と txt）', () => {
  const s = T.newSession({ code: 'abc-defg-hij', title: '定例ミーティング', now: at(14, 0) });
  T.upsertCaption(s, null, '山田', '今日の議題は売上です', at(14, 3, 21));
  T.addChat(s, 'm1', '佐藤', '資料はこちらです', at(14, 3, 0));   // 先に送られたチャットは前に並ぶ
  T.upsertCaption(s, null, '', '聞こえますか', at(14, 4, 0));
  s.endedAt = at(15, 2);

  const md = T.formatTranscript(s, 'md');
  assert.equal(md, [
    '# 定例ミーティング',
    '',
    '- 会議コード: abc-defg-hij',
    '- 開始: 2026-12-08 14:00 / 終了: 15:02',
    '',
    '[14:03:00] (チャット) 佐藤: 資料はこちらです',
    '',
    '[14:03:21] 山田: 今日の議題は売上です',
    '',
    '[14:04:00] （不明）: 聞こえますか',
    '',
  ].join('\n'));

  const txt = T.formatTranscript(s, 'txt');
  assert.equal(txt.split('\n')[0], '定例ミーティング');
  assert.match(txt, /\[14:03:00\] \(チャット\) 佐藤: 資料はこちらです\n\[14:03:21\] 山田/);
});

test('formatTranscript: 終了していなければ記録途中、日をまたげば日付つき', () => {
  const s = T.newSession({ code: 'abc-defg-hij', title: '', now: at(23, 50) });
  assert.match(T.formatTranscript(s, 'md'), /終了: （記録途中）/);
  assert.match(T.formatTranscript(s, 'md'), /^# abc-defg-hij/);
  s.endedAt = new Date(2026, 11, 9, 0, 20).getTime();
  assert.match(T.formatTranscript(s, 'md'), /終了: 2026-12-09 00:20/);
});

test('fileName: 開始日時と会議コード', () => {
  const s = T.newSession({ code: 'abc-defg-hij', title: '', now: at(14, 5) });
  assert.equal(T.fileName(s, 'md'), 'meet_20261208-1405_abc-defg-hij.md');
  assert.equal(T.fileName(s, 'txt'), 'meet_20261208-1405_abc-defg-hij.txt');
  s.code = '';
  assert.equal(T.fileName(s, 'md'), 'meet_20261208-1405_nocode.md');
});
