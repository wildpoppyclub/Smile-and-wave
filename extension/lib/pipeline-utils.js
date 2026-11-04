// Small pure helpers used by the pipeline and the UI.

export function speakerLabel(speaker) {
  return `Speaker ${(Number.isInteger(speaker) ? speaker : 0) + 1}`;
}

export function moodLabel(v) {
  if (v < 2.5) return 'Calm';
  if (v < 5) return 'A bit tense';
  if (v < 7.5) return 'Heated';
  return 'Very heated';
}

/** Combine the text rating with the vocal estimate into one 0-10 temperature. */
export function temperature(heat, vocal) {
  const v = Number.isFinite(vocal) ? vocal : 0;
  if (!Number.isFinite(heat)) return Math.round(v * 10) / 10;
  return Math.round(Math.min(10, 0.75 * heat + 0.25 * Math.max(v, heat * 0.5)) * 10) / 10;
}
