// A small processing chain for the cloud voices (Deepgram, ElevenLabs) that
// makes them easier on the ears: a touch of low-end warmth, softened highs
// (less sibilance and "edge") and gentle compression so nothing jumps out.
// Chrome's built-in voices play outside Web Audio, so they get rate/pitch
// changes instead (see tts.js).

const WARM = { low: 2.5, high: -5, ratio: 2.5 };
const FLAT = { low: 0, high: 0, ratio: 1 };

export function createVoiceChain(ctx, destination, character = 'mellow') {
  const input = ctx.createGain();
  const low = ctx.createBiquadFilter();
  low.type = 'lowshelf';
  low.frequency.value = 220;
  const high = ctx.createBiquadFilter();
  high.type = 'highshelf';
  high.frequency.value = 4800;
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -22;
  comp.knee.value = 14;
  comp.attack.value = 0.008;
  comp.release.value = 0.25;
  const makeup = ctx.createGain();
  input.connect(low);
  low.connect(high);
  high.connect(comp);
  comp.connect(makeup);
  makeup.connect(destination);

  function setCharacter(id) {
    const p = id === 'mellow' ? WARM : FLAT;
    const t = ctx.currentTime;
    low.gain.setTargetAtTime(p.low, t, 0.05);
    high.gain.setTargetAtTime(p.high, t, 0.05);
    comp.ratio.setTargetAtTime(p.ratio, t, 0.05);
    makeup.gain.setTargetAtTime(id === 'mellow' ? 1.12 : 1, t, 0.05);
  }
  setCharacter(character);

  return {
    input,
    setCharacter,
    disconnect() {
      for (const n of [input, low, high, comp, makeup]) {
        try {
          n.disconnect();
        } catch {
          /* already disconnected */
        }
      }
    },
  };
}
