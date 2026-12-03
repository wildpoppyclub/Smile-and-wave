// Shared by the extension and desktop-app end-to-end tests.

import { writeFileSync } from 'node:fs';

/** A speech-like WAV: three bursts of voiced sound with pauses, looping every 8 s. */
export function writeSpeechWav(file, seconds = 8, rate = 24000) {
  const n = seconds * rate;
  const data = Buffer.alloc(n * 2);
  const bursts = [
    { from: 0.2, to: 2.4, f0: 230, amp: 0.55, wobble: 40 }, // agitated
    { from: 2.45, to: 2.85, f0: 120, amp: 0.2, wobble: 5 },
    { from: 3.0, to: 4.3, f0: 210, amp: 0.5, wobble: 30 },
  ];
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const b = bursts.find((x) => t >= x.from && t < x.to);
    let s = (Math.random() - 0.5) * 0.002;
    if (b) {
      const f = b.f0 + b.wobble * Math.sin(2 * Math.PI * 1.7 * t);
      phase += (2 * Math.PI * f) / rate;
      const syllables = 0.55 + 0.45 * Math.abs(Math.sin(Math.PI * 4.5 * (t - b.from)));
      const edge = Math.min(1, (t - b.from) * 30, (b.to - t) * 30);
      let v = 0;
      for (let h = 1; h <= 6; h++) v += Math.sin(phase * h) / h;
      s += v * 0.45 * b.amp * syllables * edge;
    }
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([header, data]));
}
