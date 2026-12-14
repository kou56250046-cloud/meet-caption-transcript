// Whisper を動かす worker（module）。拡張に同梱したモデルと wasm だけを読み、外部には取りに行かない。
// 受け取る: { type: 'load', model, prefer }      prefer は 'webgpu' | 'wasm'
//           { type: 'run', id, audio, offset }   audio は 16kHz モノラルの Float32Array、offset は窓の開始秒
// 返す:     { type: 'progress', file, loaded, total } / { type: 'ready', device } / { type: 'result', id, chunks }
//           { type: 'error', id?, message }
import { env, pipeline } from '../vendor/transformers.min.js';

env.allowRemoteModels = false;
env.allowLocalModels = true;
// プロトコルなしの絶対パスにする。transformers.js 4.3 は http(s):// で始まる置き場所だと
// tokenizer などの有無を確かめずに読み飛ばすため（拡張では chrome-extension://<id>/models/ を指す）
env.localModelPath = '/models/';
env.useBrowserCache = false;   // 拡張の中のファイルなので、Cache Storage に写す必要がない
env.backends.onnx.wasm.wasmPaths = new URL('../vendor/', import.meta.url).href;

// モデルごとの量子化（同梱したファイルの名前と対応: q4 → *_q4.onnx、q8 → *_quantized.onnx）
const DTYPES = {
  'whisper-large-v3-turbo': { encoder_model: 'q4', decoder_model_merged: 'q4' },
  'whisper-small': { encoder_model: 'q8', decoder_model_merged: 'q8' },
};

const CPU_ONLY = new Set(['whisper-small']);

let asr = null;

async function load(model, prefer, deviceOverride) {
  if (asr) {
    await asr.dispose?.();
    asr = null;
  }
  const progress_callback = (p) => {
    if (p.status === 'progress') self.postMessage({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
  };
  // small は 8bit 量子化（CPU 向け）なので、GPU があっても WASM で動かす方が速い
  const order = deviceOverride ? [deviceOverride]
    : prefer === 'webgpu' && !CPU_ONLY.has(model) ? ['webgpu', 'wasm'] : ['wasm'];
  let lastErr = null;
  for (const device of order) {
    try {
      asr = await pipeline('automatic-speech-recognition', model, { device, dtype: DTYPES[model], progress_callback });
      return device;
    } catch (e) {
      lastErr = e;   // WebGPU で読めなければ WASM で読み直す
    }
  }
  throw lastErr;
}

async function run(audio, offset) {
  const out = await asr(audio, {
    language: 'japanese',
    task: 'transcribe',
    return_timestamps: true,
    chunk_length_s: 30,
    stride_length_s: 5,
  });
  return (out.chunks || [{ text: out.text, timestamp: [0, audio.length / 16000] }]).map((c) => ({
    text: c.text,
    timestamp: [
      c.timestamp[0] == null ? null : c.timestamp[0] + offset,
      c.timestamp[1] == null ? null : c.timestamp[1] + offset,
    ],
  }));
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'load') {
      const device = await load(msg.model, msg.prefer, msg.device);
      self.postMessage({ type: 'ready', device: typeof device === 'string' ? device : 'webgpu' });
    } else if (msg.type === 'run') {
      const chunks = await run(msg.audio, msg.offset);
      self.postMessage({ type: 'result', id: msg.id, chunks });
    }
  } catch (e) {
    self.postMessage({ type: 'error', id: msg.id, message: String(e && e.message || e) });
  }
};
