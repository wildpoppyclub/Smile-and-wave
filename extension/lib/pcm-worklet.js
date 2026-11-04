// AudioWorklet that taps the call audio (in a 16 kHz AudioContext), converts it
// to 16-bit PCM chunks for speech-to-text, and computes a level + pitch
// estimate for every 32 ms frame for the tone analysis.

/* global sampleRate, registerProcessor, AudioWorkletProcessor */

class PcmTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.chunkSize = o.chunkSize || Math.round(sampleRate / 10); // 100 ms
    this.frameSize = o.frameSize || 512;
    this.pcm = new Int16Array(this.chunkSize);
    this.pcmLen = 0;
    this.frame = new Float32Array(this.frameSize);
    this.frameLen = 0;
    this.features = [];
    this.posted = 0;
    this.minLag = Math.floor(sampleRate / 400); // 400 Hz
    this.maxLag = Math.min(this.frameSize - 64, Math.ceil(sampleRate / 70)); // 70 Hz
    this.corr = new Float32Array(this.maxLag + 2);
    this.active = true;
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.active = false;
    };
  }

  analyze(x) {
    const n = x.length;
    let energy = 0;
    for (let i = 0; i < n; i++) energy += x[i] * x[i];
    const rms = Math.sqrt(energy / n);
    const db = 20 * Math.log10(rms + 1e-9);
    let f0 = 0;
    if (db > -50) {
      // Normalised autocorrelation; take the shortest lag close to the best peak
      // to avoid octave errors.
      let best = 0;
      for (let lag = this.minLag; lag <= this.maxLag; lag++) {
        let num = 0;
        let e1 = 0;
        let e2 = 0;
        for (let i = 0, m = n - lag; i < m; i++) {
          const a = x[i];
          const b = x[i + lag];
          num += a * b;
          e1 += a * a;
          e2 += b * b;
        }
        const r = num / Math.sqrt(e1 * e2 + 1e-12);
        this.corr[lag] = r;
        if (r > best) best = r;
      }
      if (best > 0.55) {
        const threshold = best * 0.9;
        for (let lag = this.minLag + 1; lag < this.maxLag; lag++) {
          const r = this.corr[lag];
          if (r >= threshold && r >= this.corr[lag - 1] && r >= this.corr[lag + 1]) {
            // Parabolic interpolation around the peak.
            const a = this.corr[lag - 1];
            const c = this.corr[lag + 1];
            const denom = a - 2 * r + c;
            const shift = denom !== 0 ? (0.5 * (a - c)) / denom : 0;
            f0 = sampleRate / (lag + Math.max(-0.5, Math.min(0.5, shift)));
            break;
          }
        }
      }
    }
    return { db: Math.round(db * 10) / 10, f0: Math.round(f0) };
  }

  flush() {
    const out = this.pcm;
    const len = this.pcmLen;
    const buffer = len === out.length ? out.buffer : out.slice(0, len).buffer;
    this.port.postMessage({ type: 'chunk', pcm: buffer, startSample: this.posted, features: this.features }, [buffer]);
    this.posted += len;
    this.pcm = new Int16Array(this.chunkSize);
    this.pcmLen = 0;
    this.features = [];
  }

  process(inputs) {
    if (!this.active) return false;
    const input = inputs[0];
    if (!input || !input.length || !input[0]) return true;
    const ch0 = input[0];
    const ch1 = input[1];
    const n = ch0.length;
    for (let i = 0; i < n; i++) {
      const s = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      this.frame[this.frameLen++] = s;
      if (this.frameLen === this.frameSize) {
        this.features.push(this.analyze(this.frame));
        this.frameLen = 0;
      }
      const c = s > 1 ? 1 : s < -1 ? -1 : s;
      this.pcm[this.pcmLen++] = c < 0 ? c * 0x8000 : c * 0x7fff;
      if (this.pcmLen === this.chunkSize) this.flush();
    }
    return true;
  }
}

registerProcessor('pcm-tap', PcmTap);
