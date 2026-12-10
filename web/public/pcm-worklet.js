// AudioWorklet for Live G: mono mic audio → 16 kHz 16-bit PCM chunks (~40 ms) posted to the page.
class PcmDownsampler extends AudioWorkletProcessor {
  constructor() {
    super()
    this.ratio = sampleRate / 16000
    this.pos = 0
    this.out = new Int16Array(640)
    this.n = 0
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    // Simple decimation with averaging over each output sample's window.
    for (let i = 0; i < ch.length; i++) {
      this.acc = (this.acc || 0) + ch[i]
      this.cnt = (this.cnt || 0) + 1
      this.pos += 1
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio
        const v = Math.max(-1, Math.min(1, this.acc / this.cnt))
        this.acc = 0
        this.cnt = 0
        this.out[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff
        if (this.n === this.out.length) {
          this.port.postMessage(this.out.buffer.slice(0))
          this.n = 0
        }
      }
    }
    return true
  }
}

registerProcessor('pcm-downsampler', PcmDownsampler)
