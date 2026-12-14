// 拡張に同梱する transformers.js・ORT の wasm・Whisper のモデルを、一度だけダウンロードする。
// 会社の PC では外から取れないので、この PC で取って zip に入れる（node tools/build.mjs --zip --full）。
// 取ったファイルのサイズと sha256 を tools/assets.lock.json に残し、2回目以降は照合だけする。
// 使い方: node tools/fetch-assets.mjs            全部
//         node tools/fetch-assets.mjs --only small   small のモデルと vendor だけ（試作用）
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const lockPath = join(root, 'tools', 'assets.lock.json');

const TJS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/';
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.0-dev.20260914-8d85527a0/dist/';
const HF = (repo) => `https://huggingface.co/onnx-community/${repo}/resolve/main/`;

const COMMON_MODEL_FILES = [
  'config.json', 'generation_config.json', 'preprocessor_config.json',
  'tokenizer.json', 'tokenizer_config.json',
];

const groups = {
  vendor: [
    { url: TJS + 'transformers.min.js', to: 'vendor/transformers.min.js' },
    { url: ORT + 'ort-wasm-simd-threaded.asyncify.mjs', to: 'vendor/ort-wasm-simd-threaded.asyncify.mjs' },
    { url: ORT + 'ort-wasm-simd-threaded.asyncify.wasm', to: 'vendor/ort-wasm-simd-threaded.asyncify.wasm' },
  ],
  turbo: [...COMMON_MODEL_FILES, 'onnx/encoder_model_q4.onnx', 'onnx/decoder_model_merged_q4.onnx']
    .map((f) => ({ url: HF('whisper-large-v3-turbo') + f, to: 'models/whisper-large-v3-turbo/' + f })),
  small: [...COMMON_MODEL_FILES, 'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx']
    .map((f) => ({ url: HF('whisper-small') + f, to: 'models/whisper-small/' + f })),
};

const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx > 0 ? process.argv[onlyIdx + 1] : null;
if (only && !groups[only]) {
  console.error('--only には ' + Object.keys(groups).join(' / ') + ' を指定してください');
  process.exit(1);
}
const targets = only ? [...groups.vendor, ...(only === 'vendor' ? [] : groups[only])] : Object.values(groups).flat();

const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : {};

async function sha256(path) {
  const h = createHash('sha256');
  await pipeline(createReadStream(path), h);
  return h.digest('hex');
}

const mb = (n) => (n / 1048576).toFixed(1) + 'MB';

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  // 圧縮して送られると content-length は圧縮後の大きさになり、展開後の大きさと比べられない
  const encoded = !!res.headers.get('content-encoding');
  const total = encoded ? 0 : Number(res.headers.get('content-length')) || 0;
  const tmp = dest + '.part';
  let got = 0;
  let shown = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (c) => {
    got += c.length;
    if (total > 50e6 && got - shown > 50e6) {
      shown = got;
      process.stdout.write(`  ${mb(got)} / ${mb(total)}\r`);
    }
  });
  await pipeline(body, createWriteStream(tmp));
  if (total && got !== total) throw new Error(`途中で切れました: ${url}`);
  renameSync(tmp, dest);
}

let failed = 0;
for (const { url, to } of targets) {
  const dest = join(root, to);
  mkdirSync(dirname(dest), { recursive: true });
  try {
    if (!existsSync(dest)) {
      console.log('取得: ' + to);
      await download(url, dest);
    }
    const size = statSync(dest).size;
    const hash = await sha256(dest);
    const known = lock[to];
    if (known && (known.sha256 !== hash || known.size !== size)) {
      throw new Error(`記録と違います（壊れているか、配布元が変わった）: ${to}。消してから取り直してください`);
    }
    lock[to] = { url, size, sha256: hash };
    console.log(`  OK ${mb(size)} ${to}`);
  } catch (e) {
    failed++;
    console.error('  失敗: ' + e.message);
  }
}

writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
if (failed) {
  console.error(`${failed} 件失敗しました`);
  process.exit(1);
}
console.log('すべて揃いました');
