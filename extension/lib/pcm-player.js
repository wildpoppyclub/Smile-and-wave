// Plays streamed 16-bit PCM (raw, or WAV with a header) through Web Audio as it
// arrives, so a cloud voice starts speaking before the whole clip has downloaded.

import { int16leToFloat32, wavDataOffset } from './pcm.js';

export class PcmStreamPlayer {
  constructor(ctx, output) {
    this.ctx = ctx;
    this.output = output;
    this.sources = new Set();
    this.waiters = new Set();
    this.generation = 0;
  }

  /** Stop everything that is playing or scheduled. */
  stop() {
    this.generation += 1;
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.sources.clear();
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  /**
   * @param {AsyncIterable<Uint8Array>} chunks
   * @param {{sampleRate?:number, onStart?:Function}} opts
   * Resolves when playback has finished (or was stopped).
   */
  async play(chunks, { sampleRate = 24000, onStart } = {}) {
    const gen = this.generation;
    const ctx = this.ctx;
    const batch = Math.floor(sampleRate * 0.1);
    let leftover = null;
    let headerDone = false;
    let pending = [];
    let pendingLen = 0;
    let nextTime = 0;
    let started = false;

    const schedule = () => {
      if (!pendingLen || gen !== this.generation) return;
      const buf = ctx.createBuffer(1, pendingLen, sampleRate);
      const data = buf.getChannelData(0);
      let o = 0;
      for (const p of pending) {
        data.set(p, o);
        o += p.length;
      }
      pending = [];
      pendingLen = 0;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.output);
      const at = Math.max(nextTime, ctx.currentTime + 0.04);
      src.start(at);
      nextTime = at + buf.duration;
      this.sources.add(src);
      src.onended = () => this.sources.delete(src);
      if (!started) {
        started = true;
        onStart?.();
      }
    };

    for await (let chunk of chunks) {
      if (gen !== this.generation) return;
      if (!chunk?.length) continue;
      if (leftover) {
        const joined = new Uint8Array(leftover.length + chunk.length);
        joined.set(leftover);
        joined.set(chunk, leftover.length);
        chunk = joined;
        leftover = null;
      }
      if (!headerDone) {
        let off = wavDataOffset(chunk);
        if (off < 0 && chunk.length > 4096) off = 44; // malformed header: assume canonical size
        if (off < 0) {
          leftover = chunk;
          continue;
        }
        chunk = chunk.subarray(off);
        headerDone = true;
      }
      const even = chunk.length & ~1;
      if (even < chunk.length) leftover = chunk.slice(even);
      if (even) {
        const samples = int16leToFloat32(chunk.subarray(0, even));
        pending.push(samples);
        pendingLen += samples.length;
      }
      // Start the first buffer early to cut latency; later ones in bigger batches.
      if (pendingLen >= (started ? batch : batch >> 1)) schedule();
    }
    if (gen !== this.generation) return;
    schedule();

    const remainingMs = (nextTime - ctx.currentTime) * 1000;
    if (remainingMs > 0) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, remainingMs + 40);
        this.waiters.add(done);
      });
    }
  }
}
