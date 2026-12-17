// AudioWorklet: collects mono 128-frame blocks into 100 ms chunks (at the
// context's sample rate, which is 16 kHz) and posts them to the main thread.
class PCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 1600; // 100 ms @ 16 kHz
    this.buf = new Float32Array(this.size);
    this.pos = 0;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.pos++] = ch[i];
      if (this.pos === this.size) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Float32Array(this.size);
        this.pos = 0;
      }
    }
    return true;
  }
}
registerProcessor("pcm-processor", PCMProcessor);
