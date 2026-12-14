// AudioWorklet。左右の音を 16kHz に落として、約 0.5 秒ごとに録音の画面へ送る（逐次の文字起こし用）。
// 落とし方は「出力1サンプル分の入力を平均する」だけ。声の認識には十分で、低い周波数だけを残す働きもある。
class PcmDown extends AudioWorkletProcessor {
  constructor() {
    super();
    this.out = 16000;
    this.sendLen = 8000;
    this.bufs = [new Float32Array(this.sendLen), new Float32Array(this.sendLen)];
    this.len = 0;
    this.sums = [0, 0];
    this.count = 0;
    this.acc = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const L = input[0];
    const R = input[1] || input[0];
    for (let i = 0; i < L.length; i++) {
      this.sums[0] += L[i];
      this.sums[1] += R[i];
      this.count++;
      this.acc += this.out;
      if (this.acc < sampleRate) continue;
      this.acc -= sampleRate;
      this.bufs[0][this.len] = this.sums[0] / this.count;
      this.bufs[1][this.len] = this.sums[1] / this.count;
      this.sums[0] = this.sums[1] = 0;
      this.count = 0;
      if (++this.len === this.sendLen) {
        const [l, r] = this.bufs;
        this.port.postMessage({ l, r }, [l.buffer, r.buffer]);
        this.bufs = [new Float32Array(this.sendLen), new Float32Array(this.sendLen)];
        this.len = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-down', PcmDown);
