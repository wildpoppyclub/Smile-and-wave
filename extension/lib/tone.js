// Vocal-intensity estimate from loudness, pitch and speaking rate.
//
// The PCM worklet reports one feature frame (RMS level in dBFS and an F0 pitch
// estimate) every 32 ms. For an utterance we compare its frames against that
// speaker's running baseline: raised voice, raised or erratic pitch and fast
// delivery all push the score up. It is a heuristic, shown as "vocal heat" and
// passed to Claude as a hint; the words themselves matter more.

const SPEECH_DB = -48; // frames quieter than this are treated as silence

function mean(a) {
  return a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
}
function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function std(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2)));
}
const round1 = (x) => Math.round(x * 10) / 10;

/** Score an utterance against a baseline. Pure function, exported for tests. */
export function scoreDelivery({ loudness, pitch, pitchVar, rate }, baseline) {
  const loudDelta = loudness - baseline.db;
  const pitchDelta = pitch && baseline.f0 ? 12 * Math.log2(pitch / baseline.f0) : 0;
  let score =
    0.45 * Math.max(0, loudDelta - 1) +
    0.7 * Math.max(0, pitchDelta - 0.5) +
    0.9 * Math.max(0, pitchVar - 2.5) +
    1.6 * Math.max(0, rate - 3.3) +
    (loudness > -12 ? 1.5 : 0);
  score = Math.max(0, Math.min(10, score));
  const labels = [];
  if (loudDelta > 7 && pitchDelta > 2.5) labels.push('shouting');
  else if (loudDelta > 5 || loudness > -12) labels.push('loud');
  if (!labels.includes('shouting') && pitchDelta > 2.5) labels.push('raised pitch');
  if (pitchVar > 4) labels.push('agitated');
  if (rate > 3.7) labels.push('fast');
  return { intensity: round1(score), labels, loudDelta: round1(loudDelta), pitchDelta: round1(pitchDelta) };
}

export class ToneTracker {
  constructor({ frameSeconds = 512 / 16000, keepSeconds = 180 } = {}) {
    this.frameSeconds = frameSeconds;
    this.keepSeconds = keepSeconds;
    this.frames = [];
    this.frameCount = 0;
    this.baselines = new Map();
  }

  /** Append feature frames in stream order: [{db, f0}, ...]. */
  addFrames(features) {
    for (const f of features) {
      this.frames.push({ t: this.frameCount * this.frameSeconds, db: f.db, f0: f.f0 });
      this.frameCount += 1;
    }
    const cutoff = this.frameCount * this.frameSeconds - this.keepSeconds;
    if (this.frames.length && this.frames[0].t < cutoff) {
      const i = this.frames.findIndex((f) => f.t >= cutoff);
      this.frames.splice(0, i < 0 ? this.frames.length : i);
    }
  }

  /** Measure an utterance spanning [start, end] seconds of stream time. */
  measure(start, end, speaker = 0, wordCount = 0) {
    const none = { intensity: 0, labels: [], description: '', loudness: null, pitchHz: null, rate: null };
    if (!(end > start)) return none;
    const frames = this.frames.filter((f) => f.t >= start - 0.05 && f.t <= end + 0.05);
    const speech = frames.filter((f) => f.db > SPEECH_DB);
    if (speech.length < 5) return none;

    const loudness = mean(speech.map((f) => f.db));
    const voiced = speech.filter((f) => f.f0 > 0).map((f) => f.f0);
    const pitch = voiced.length >= 3 ? median(voiced) : 0;
    const pitchVar = pitch ? std(voiced.map((f) => 12 * Math.log2(f / pitch))) : 0;
    const speakingSecs = Math.max(0.4, speech.length * this.frameSeconds);
    const rate = wordCount ? wordCount / Math.max(speakingSecs, (end - start) * 0.85) : 0;

    const key = speaker ?? 0;
    let base = this.baselines.get(key);
    const first = !base;
    if (!base) base = { db: Math.min(loudness, -22), f0: pitch || 0, n: 0 };
    if (!base.f0 && pitch) base.f0 = pitch;

    const s = scoreDelivery({ loudness, pitch, pitchVar, rate }, base);

    // Slowly adapt the baseline; heated utterances move it less.
    const alpha = first ? 1 : s.intensity > 4 ? 0.05 : 0.2;
    if (!first) {
      base.db += alpha * (loudness - base.db);
      if (pitch) base.f0 = base.f0 ? base.f0 * (pitch / base.f0) ** alpha : pitch;
    }
    base.n += 1;
    this.baselines.set(key, base);

    const description = s.labels.length
      ? `Vocal delivery: ${s.labels.join(', ')} (intensity ${Math.round(s.intensity)}/10).`
      : '';
    return {
      intensity: s.intensity,
      labels: s.labels,
      description,
      loudness: round1(loudness),
      pitchHz: Math.round(pitch),
      rate: round1(rate),
    };
  }
}
