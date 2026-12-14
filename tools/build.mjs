// 拡張として読み込むのに要るファイルだけを dist/meet-caption-transcript/ へ写す。
// 許可リスト方式。tests/ や .claude/ は入れない。
// 使い方: node tools/build.mjs               拡張フォルダだけ（モデルがあれば一緒に写す）
//         node tools/build.mjs --zip         配布用 zip（コードと vendor だけ。モデルなし。コードの更新を配るとき用）
//         node tools/build.mjs --zip --full  モデルも入れた zip（初めて渡すとき用。展開してそのまま読み込める）
//         node tools/build.mjs --zip --full --models small   small だけを入れた標準版の zip（-standard.zip）
// vendor/ と models/ は先に node tools/fetch-assets.mjs で取っておく。
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, utimesSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const out = join(dist, 'meet-caption-transcript');
const guide = 'share/はじめにお読みください.txt';

const code = [
  'manifest.json',
  'src/align.js',
  'src/background.js',
  'src/page.css',
  'src/pcm-worklet.js',
  'src/popup.css',
  'src/popup.html',
  'src/popup.js',
  'src/recorder.css',
  'src/recorder.html',
  'src/recorder.js',
  'src/recstore.js',
  'src/transcribe.html',
  'src/transcribe.js',
  'src/transcript.js',
  'src/vad.js',
  'src/whisper-client.js',
  'src/whisper-worker.js',
];
const vendor = [
  'vendor/transformers.min.js',
  'vendor/ort-wasm-simd-threaded.asyncify.mjs',
  'vendor/ort-wasm-simd-threaded.asyncify.wasm',
];
const MODEL_FILES = ['config.json', 'generation_config.json', 'preprocessor_config.json', 'tokenizer.json', 'tokenizer_config.json'];
const MODELS = {
  turbo: [...MODEL_FILES, 'onnx/encoder_model_q4.onnx', 'onnx/decoder_model_merged_q4.onnx'].map((f) => 'models/whisper-large-v3-turbo/' + f),
  small: [...MODEL_FILES, 'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'].map((f) => 'models/whisper-small/' + f),
};

const zipMode = process.argv.includes('--zip');
const full = process.argv.includes('--full');
// --models small: small だけを入れる（標準版の zip）。既定は全部
const modelsIdx = process.argv.indexOf('--models');
const modelSet = modelsIdx > 0 ? process.argv[modelsIdx + 1] : null;
if (modelSet && !MODELS[modelSet]) {
  console.error('--models には ' + Object.keys(MODELS).join(' / ') + ' を指定してください');
  process.exit(1);
}
const models = modelSet ? MODELS[modelSet] : Object.values(MODELS).flat();
const zipSuffix = !full ? '' : modelSet === 'small' ? '-standard' : modelSet ? `-${modelSet}` : '-full';
const haveModels = models.every((f) => existsSync(join(root, f)));

const required = [...code, ...vendor, ...(zipMode ? [guide] : []), ...(full ? models : [])];
const missing = required.filter((f) => !existsSync(join(root, f)));
if (missing.length) {
  console.error('見つからないファイル: ' + missing.join(', '));
  if (missing.some((f) => f.startsWith('vendor/') || f.startsWith('models/'))) console.error('先に node tools/fetch-assets.mjs を実行してください');
  process.exit(1);
}

// 拡張フォルダ。code は毎回作り直し、vendor と models は大きいので変わったものだけ写す
rmSync(join(out, 'src'), { recursive: true, force: true });
const toCopy = [...code, ...vendor, ...(haveModels ? models : [])];
for (const f of toCopy) {
  const src = join(root, f);
  const dest = join(out, f);
  mkdirSync(dirname(dest), { recursive: true });
  const s = statSync(src);
  if (existsSync(dest)) {
    const d = statSync(dest);
    if (!code.includes(f) && d.size === s.size && d.mtimeMs === s.mtimeMs) continue;
  }
  copyFileSync(src, dest);
  utimesSync(dest, s.atime, s.mtime);
}
console.log('作成: ' + out + (haveModels ? '（モデル入り）' : '（モデルなし）'));

if (zipMode) {
  const { version } = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  const zipPath = join(dist, `meet-caption-transcript-v${version}${zipSuffix}.zip`);
  const entries = [
    { name: 'はじめにお読みください.txt', path: join(root, guide) },
    ...[...code, ...vendor, ...(full ? models : [])].map((f) => ({ name: 'meet-caption-transcript/' + f, path: join(root, f) })),
  ];
  writeZip(zipPath, entries);
  console.log(`作成: ${zipPath}（${(statSync(zipPath).size / 1048576).toFixed(1)}MB）`);
}

// zip をファイルごとに書き出す（1GB を超えてもメモリに全部は持たない）。
// ファイル名は UTF-8 フラグ付きにし、Windows / Mac どちらでも化けないようにする。
// .onnx と .wasm はほとんど縮まないので圧縮せずに格納する（作る時間が短く、展開も速い）
function writeZip(zipPath, entries) {
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const UTF8 = 0x0800;
  const LIMIT = 0xffffffff;   // zip64 を使わない上限
  const BUF = Buffer.alloc(8 * 1024 * 1024);

  const fd = openSync(zipPath, 'w');
  const centrals = [];
  let offset = 0;
  const write = (buf) => {
    writeSync(fd, buf, 0, buf.length, offset);
    offset += buf.length;
  };

  try {
    for (const { name, path } of entries) {
      const nameBuf = Buffer.from(name, 'utf8');
      const size = statSync(path).size;
      const store = /\.(onnx|wasm)$/.test(name);
      const headerAt = offset;
      let crc = 0;
      let compSize = size;

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(UTF8, 6);
      local.writeUInt16LE(store ? 0 : 8, 8);
      local.writeUInt16LE(dosTime, 10);
      local.writeUInt16LE(dosDate, 12);
      local.writeUInt16LE(nameBuf.length, 26);
      write(local);
      write(nameBuf);

      if (store) {
        const src = openSync(path, 'r');
        try {
          let n;
          while ((n = readSync(src, BUF, 0, BUF.length, null)) > 0) {
            const part = BUF.subarray(0, n);
            crc = crc32(part, crc);
            write(part);
          }
        } finally {
          closeSync(src);
        }
      } else {
        const data = readFileSync(path);
        crc = crc32(data);
        const body = deflateRawSync(data);
        compSize = body.length;
        write(body);
      }
      if (offset > LIMIT) throw new Error('zip が 4GB を超えます');

      // 中身を書いたあとで、ヘッダーの CRC と大きさを埋める
      const fix = Buffer.alloc(12);
      fix.writeUInt32LE(crc >>> 0, 0);
      fix.writeUInt32LE(compSize, 4);
      fix.writeUInt32LE(size, 8);
      writeSync(fd, fix, 0, 12, headerAt + 14);

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(UTF8, 8);
      central.writeUInt16LE(store ? 0 : 8, 10);
      central.writeUInt16LE(dosTime, 12);
      central.writeUInt16LE(dosDate, 14);
      central.writeUInt32LE(crc >>> 0, 16);
      central.writeUInt32LE(compSize, 20);
      central.writeUInt32LE(size, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(headerAt, 42);
      centrals.push(central, nameBuf);
    }

    const centralAt = offset;
    const centralBuf = Buffer.concat(centrals);
    write(centralBuf);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBuf.length, 12);
    end.writeUInt32LE(centralAt, 16);
    write(end);
  } finally {
    closeSync(fd);
  }
}
