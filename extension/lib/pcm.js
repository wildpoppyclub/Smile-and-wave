// Small PCM helpers shared by the TTS player and tests.

/**
 * If `bytes` starts with a RIFF/WAVE header, returns the offset of the sample
 * data; 0 if it is raw PCM; -1 if more bytes are needed to decide.
 */
export function wavDataOffset(bytes) {
  if (bytes.length < 4) return -1;
  const isRiff = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
  if (!isRiff) return 0;
  if (bytes.length < 12) return -1;
  let off = 12;
  while (off + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
    const size = bytes[off + 4] | (bytes[off + 5] << 8) | (bytes[off + 6] << 16) | (bytes[off + 7] << 24);
    if (id === 'data') return off + 8;
    if (size < 0) return -1;
    off += 8 + size + (size & 1);
  }
  return -1;
}

/** Signed 16-bit little-endian PCM bytes -> Float32 samples. Handles any alignment. */
export function int16leToFloat32(bytes) {
  const n = bytes.length >> 1;
  const out = new Float32Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

/** Float32 samples -> Int16 samples (clipped). */
export function float32ToInt16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}
