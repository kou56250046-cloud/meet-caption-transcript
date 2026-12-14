import test from 'node:test';
import assert from 'node:assert/strict';
import V from '../src/vad.js';

const SR = 16000;

// 区間ごとに音量を決めた合成音。tone は 200Hz の正弦波（振幅 amp）、それ以外は小さな雑音
function synth(parts) {
  const total = parts.reduce((a, p) => a + p.sec, 0);
  const out = new Float32Array(Math.round(total * SR));
  let i = 0;
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (const p of parts) {
    const n = Math.round(p.sec * SR);
    for (let k = 0; k < n; k++, i++) {
      out[i] = p.amp ? p.amp * Math.sin((2 * Math.PI * 200 * k) / SR) : 0.001 * rnd();
    }
  }
  return out;
}

const sec = (x) => x / SR;

test('voicedRegions: 無音に挟まれた声の区間を見つけ、前後に余白を付ける', () => {
  const s = synth([{ sec: 2 }, { sec: 1.5, amp: 0.2 }, { sec: 3 }, { sec: 1, amp: 0.2 }, { sec: 2 }]);
  const r = V.voicedRegions(s, SR);
  assert.equal(r.length, 2);
  assert.ok(Math.abs(sec(r[0].start) - 1.8) < 0.05, `start ${sec(r[0].start)}`);
  assert.ok(Math.abs(sec(r[0].end) - 3.7) < 0.05, `end ${sec(r[0].end)}`);
  assert.ok(Math.abs(sec(r[1].start) - 6.3) < 0.05);
});

test('voicedRegions: 短い切れ目はつなぎ、短すぎる音は捨てる', () => {
  const s = synth([{ sec: 1 }, { sec: 1, amp: 0.2 }, { sec: 0.3 }, { sec: 1, amp: 0.2 }, { sec: 2 }, { sec: 0.1, amp: 0.3 }, { sec: 2 }]);
  const r = V.voicedRegions(s, SR);
  assert.equal(r.length, 1);
});

test('voicedRegions: 全部が無音（デジタルのゼロ）なら区間なし', () => {
  assert.deepEqual(V.voicedRegions(new Float32Array(SR * 5), SR), []);
});

test('voicedRegions: 小さすぎる音（-48dB 未満）は声とみなさない', () => {
  const s = synth([{ sec: 2 }, { sec: 1, amp: 0.003 }, { sec: 2 }]);
  assert.deepEqual(V.voicedRegions(s, SR), []);
});

// 合成音を step サンプルずつ push して、返った区間を全部集める
function feed(seg, s, step = 1234) {
  const out = [];
  for (let i = 0; i < s.length; i += step) out.push(...seg.push(s.slice(i, i + step)));
  return out;
}

test('createSegmenter: 声が止まったところで区間を返す。余白を付け、音も切り出す', () => {
  const s = synth([{ sec: 2 }, { sec: 1.5, amp: 0.2 }, { sec: 3 }, { sec: 1, amp: 0.2 }, { sec: 2 }]);
  const seg = V.createSegmenter();
  const r = [...feed(seg, s), ...seg.flush()];
  assert.equal(r.length, 2);
  assert.ok(Math.abs(sec(r[0].start) - 1.8) < 0.06, `start ${sec(r[0].start)}`);
  assert.ok(Math.abs(sec(r[0].end) - 3.7) < 0.06, `end ${sec(r[0].end)}`);
  assert.ok(Math.abs(sec(r[1].start) - 6.3) < 0.06, `start2 ${sec(r[1].start)}`);
  assert.equal(r[0].audio.length, r[0].end - r[0].start);
  assert.deepEqual(Array.from(r[0].audio.slice(0, 50)), Array.from(s.slice(r[0].start, r[0].start + 50)));
});

test('createSegmenter: 区間は止まった直後に返り、続きの音を待たない', () => {
  const s = synth([{ sec: 1 }, { sec: 1, amp: 0.2 }, { sec: 1 }]);
  const seg = V.createSegmenter();
  assert.equal(feed(seg, s).length, 1);
});

test('createSegmenter: 28 秒を超える発言は 28 秒で区切り、重ならない', () => {
  const s = synth([{ sec: 1 }, { sec: 40, amp: 0.2 }, { sec: 2 }]);
  const seg = V.createSegmenter();
  const r = [...feed(seg, s, 4096), ...seg.flush()];
  assert.equal(r.length, 2);
  assert.ok(sec(r[0].end - r[0].start) <= 28.01, `len ${sec(r[0].end - r[0].start)}`);
  assert.equal(r[1].start, r[0].end);
});

test('createSegmenter: 無音と短すぎる音は返さない。flush で開いている区間を閉じる', () => {
  const seg = V.createSegmenter();
  assert.deepEqual(feed(seg, synth([{ sec: 3 }, { sec: 0.1, amp: 0.3 }, { sec: 2 }])), []);
  assert.deepEqual(seg.flush(), []);
  const seg2 = V.createSegmenter();
  assert.equal(feed(seg2, synth([{ sec: 1 }, { sec: 2, amp: 0.2 }])).length, 0);
  assert.equal(seg2.flush().length, 1);
});

test('packWindows: 近い区間は 28 秒以内の窓にまとめ、離れた区間は分ける', () => {
  const R = (a, b) => ({ start: a * SR, end: b * SR });
  const w = V.packWindows([R(0, 5), R(6, 10), R(11, 27), R(27.5, 31), R(40, 45), R(45.5, 100)], SR);
  assert.deepEqual(w.map((x) => [sec(x.start), sec(x.end)]), [[0, 27], [27.5, 31], [40, 45], [45.5, 100]]);
});
