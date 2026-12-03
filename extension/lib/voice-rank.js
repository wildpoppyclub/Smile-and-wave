// Sorts ElevenLabs voices so calm, soft, warm ones come first, using the
// descriptions and labels that the /v1/voices endpoint returns.

const CALM = /\b(calm|calming|soothing|soft|soft[- ]spoken|gentle|mellow|relaxed|relaxing|warm|smooth|pleasant|meditative|meditation|serene|quiet|reassuring|kind|friendly|velvety|silky|husky|comforting|chill)\b/gi;
const HARSH = /\b(energetic|upbeat|intense|excited|exciting|aggressive|loud|shouty|shouting|raspy|gravelly|harsh|dramatic|angry|villain|villainous|scary|hyped|hyper|crisp|sharp|announcer)\b/gi;

function voiceText(v) {
  const labels = v.labels && typeof v.labels === 'object' ? Object.values(v.labels) : [];
  return [v.name, v.description, ...labels].filter(Boolean).join(' ');
}

// Count each descriptive word once, wherever it appears (name, description, labels).
function distinct(text, re) {
  return new Set((text.match(re) || []).map((w) => w.toLowerCase().replace(/[- ]+/g, ' '))).size;
}

export function calmScore(v) {
  const text = voiceText(v);
  let score = distinct(text, CALM) * 2 - distinct(text, HARSH) * 2;
  const useCase = String(v.labels?.use_case || v.labels?.['use case'] || '').toLowerCase();
  if (/narrat|conversation|meditat|audiobook|asmr/.test(useCase)) score += 1;
  if (/news|ad|commercial|game|character|animation/.test(useCase)) score -= 1;
  return score;
}

/** Short human description from the labels, e.g. "calm, warm · narration". */
export function describeVoice(v) {
  const l = v.labels || {};
  const parts = [l.description, l.gender, l.accent].filter((x) => typeof x === 'string' && x.trim());
  const useCase = l.use_case || l['use case'];
  return [parts.join(', '), useCase].filter(Boolean).join(' · ');
}

/** @returns {Array<{id:string, label:string, score:number}>} best (calmest) first */
export function rankVoices(voices) {
  const ranked = (voices || [])
    .filter((v) => v && v.voice_id)
    .map((v, i) => ({ id: v.voice_id, name: v.name || v.voice_id, score: calmScore(v), info: describeVoice(v), i }))
    .sort((a, b) => b.score - a.score || a.i - b.i);
  return ranked.map((v, idx) => ({
    id: v.id,
    score: v.score,
    label: `${v.name}${v.info ? ` (${v.info})` : ''}${idx === 0 && v.score > 0 ? ' · recommended' : ''}`,
  }));
}
