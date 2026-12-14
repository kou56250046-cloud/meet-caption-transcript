// 試験用の「会議の録音」を作る。左＝自分（me.wav）、右＝相手（them.wav）を時間をずらして置いたステレオ WAV。
// me.wav / them.wav は Windows の読み上げ（Haruka）で作った合成音声で、会議の中身ではない。
// 使い方: node tests/fixtures/make-stereo.mjs   → tests/fixtures/audio/meeting-stereo.wav
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'audio');
const SR = 16000;

function readPcm16Mono(path) {
  const b = readFileSync(path);
  let p = 12;
  while (p < b.length) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    if (id === 'fmt ') {
      const ch = b.readUInt16LE(p + 10);
      const sr = b.readUInt32LE(p + 12);
      const bits = b.readUInt16LE(p + 22);
      if (ch !== 1 || sr !== SR || bits !== 16) throw new Error(`${path}: 16kHz/16bit/mono ではありません`);
    }
    if (id === 'data') return new Int16Array(b.buffer.slice(b.byteOffset + p + 8, b.byteOffset + p + 8 + size));
    p += 8 + size + (size & 1);
  }
  throw new Error('data がありません');
}

// --repeat N で、相手→自分 のやりとりを N 回くり返した長い録音を作る（速さを計る用）
const ri = process.argv.indexOf('--repeat');
const repeat = ri > 0 ? Math.max(1, Number(process.argv[ri + 1]) || 1) : 1;
const outName = repeat > 1 ? `meeting-stereo-x${repeat}.wav` : 'meeting-stereo.wav';

const them = readPcm16Mono(join(dir, 'them.wav'));
const me = readPcm16Mono(join(dir, 'me.wav'));
const THEM_AT = 1 * SR;                              // 相手が 1 秒から話す
const ME_AT = THEM_AT + them.length + 2 * SR;        // 相手が話し終えて 2 秒後に自分が話す
const ROUND = ME_AT + me.length + 3 * SR;
const total = ROUND * repeat;

const pcm = new Int16Array(total * 2);
for (let r = 0; r < repeat; r++) {
  const base = r * ROUND;
  for (let i = 0; i < them.length; i++) pcm[(base + THEM_AT + i) * 2 + 1] = them[i];
  for (let i = 0; i < me.length; i++) pcm[(base + ME_AT + i) * 2] = me[i];
  // 自分のマイクには、相手の声がごく小さく回り込む（エコーキャンセルの残り）
  for (let i = 0; i < them.length; i++) pcm[(base + THEM_AT + i) * 2] += Math.round(them[i] * 0.003);
}

const data = Buffer.from(pcm.buffer);
const h = Buffer.alloc(44);
h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
h.write('data', 36); h.writeUInt32LE(data.length, 40);
writeFileSync(join(dir, outName), Buffer.concat([h, data]));
console.log(`${outName}: ${(total / SR).toFixed(1)} 秒（相手 ${THEM_AT / SR}s〜、自分 ${(ME_AT / SR).toFixed(1)}s〜）`);
