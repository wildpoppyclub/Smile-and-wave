// Static option lists shared by the popup, options page and pipeline.

export const APP_NAME = 'Smile & Wave';

// Claude models offered for the rewrite step. Haiku 5.5 is the default: with
// thinking off it starts answering fastest, so the polite voice lags least.
// Opus 5.5 always thinks before it answers, which adds a noticeable pause.
export const MODELS = [
  {
    id: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    note: 'Fastest. Near-instant replies, best for live calls.',
  },
  {
    id: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    note: 'A little slower, a little sharper.',
  },
  {
    id: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    note: 'Best at sarcasm and subtext, but it thinks first: about a second more lag.',
  },
];

// Per-model request settings for a latency-sensitive, short-output route.
//  - Opus 5.5: thinking is always on and cannot be disabled; `low` effort keeps it short.
//  - Sonnet 5.5: `between_tools` is its lowest thinking setting (allowed at effort <= high).
//  - Haiku 5.5: thinking can be disabled at effort <= high.
// Opus and Sonnet opt into server-side refusal fallbacks; Haiku 5.5 has none.
export const MODEL_PROFILES = {
  'claude-opus-5-5': { effort: 'low', thinking: null, fallbacks: true },
  'claude-sonnet-5-5': { effort: 'low', thinking: { type: 'between_tools' }, fallbacks: true },
  'claude-haiku-5-5': { effort: 'low', thinking: { type: 'disabled' }, fallbacks: false },
};

export const SOFTENING_LEVELS = [
  { id: 'light', label: 'Light', note: 'Strip insults and swearing, keep their directness.' },
  { id: 'polite', label: 'Polite', note: 'Courteous and professional. Firm stays firm.' },
  { id: 'gracious', label: 'Gracious', note: 'Warm, gentle and patient.' },
];

export const PERSPECTIVES = [
  { id: 'first', label: 'As them (first person)', note: '“I’d really like this fixed by Friday.”' },
  { id: 'third', label: 'As a summary (third person)', note: '“They’d like this fixed by Friday.”' },
];

export const OUTPUT_LANGUAGES = [
  { id: 'same', label: 'Same as the speaker' },
  { id: 'English', label: 'English' },
  { id: 'Spanish', label: 'Spanish' },
  { id: 'French', label: 'French' },
  { id: 'German', label: 'German' },
  { id: 'Italian', label: 'Italian' },
  { id: 'Portuguese', label: 'Portuguese' },
  { id: 'Dutch', label: 'Dutch' },
  { id: 'Japanese', label: 'Japanese' },
  { id: 'Hindi', label: 'Hindi' },
];

// Deepgram Nova-3 language codes.
export const STT_LANGUAGES = [
  { id: 'en', label: 'English' },
  { id: 'en-US', label: 'English (US)' },
  { id: 'en-GB', label: 'English (UK)' },
  { id: 'en-AU', label: 'English (Australia)' },
  { id: 'en-IN', label: 'English (India)' },
  { id: 'en-NZ', label: 'English (New Zealand)' },
  { id: 'multi', label: 'Multilingual (code-switching)' },
  { id: 'es', label: 'Spanish' },
  { id: 'fr', label: 'French' },
  { id: 'de', label: 'German' },
  { id: 'it', label: 'Italian' },
  { id: 'pt', label: 'Portuguese' },
  { id: 'nl', label: 'Dutch' },
  { id: 'ja', label: 'Japanese' },
  { id: 'hi', label: 'Hindi' },
];

export const TTS_PROVIDERS = [
  { id: 'browser', label: 'Chrome built-in voices', note: 'Free, no key needed.' },
  { id: 'deepgram', label: 'Deepgram Aura-2', note: 'Natural voices, uses your Deepgram key.' },
  { id: 'elevenlabs', label: 'ElevenLabs', note: 'Most natural voices, needs an ElevenLabs key.' },
];

// How the polite voice sounds. Applied on top of the chosen voice and speed.
export const VOICE_CHARACTERS = [
  { id: 'mellow', label: 'Mellow', note: 'Slower, steadier and warmer. Easy to listen to for a whole call.' },
  { id: 'natural', label: 'Natural', note: 'The voice as it was designed.' },
  { id: 'bright', label: 'Bright', note: 'A little quicker and livelier.' },
];

// speed/pitch multiply the user's speaking speed; stability/similarity/style are
// ElevenLabs voice settings (higher stability = calmer, more even delivery);
// warmth turns on a gentle EQ that rounds off harsh high frequencies.
export const CHARACTER_PROFILES = {
  mellow: { speed: 0.93, pitch: 0.94, stability: 0.82, similarity: 0.7, style: 0, warmth: true },
  natural: { speed: 1, pitch: 1, stability: 0.6, similarity: 0.75, style: 0, warmth: false },
  bright: { speed: 1.05, pitch: 1.06, stability: 0.45, similarity: 0.8, style: 0.2, warmth: false },
};

export function characterProfile(id) {
  return CHARACTER_PROFILES[id] || CHARACTER_PROFILES.mellow;
}

export const DEEPGRAM_VOICES = [
  'aura-2-thalia-en',
  'aura-2-athena-en',
  'aura-2-helena-en',
  'aura-2-luna-en',
  'aura-2-asteria-en',
  'aura-2-andromeda-en',
  'aura-2-cora-en',
  'aura-2-apollo-en',
  'aura-2-arcas-en',
  'aura-2-orion-en',
  'aura-2-hermes-en',
  'aura-2-zeus-en',
];

export const ELEVENLABS_MODELS = [
  { id: 'eleven_flash_v2_5', label: 'Flash v2.5 (lowest latency)' },
  { id: 'eleven_turbo_v2_5', label: 'Turbo v2.5' },
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2 (highest quality, slower)' },
];

// Used when ElevenLabs is selected but no voice has been picked yet.
export const ELEVENLABS_FALLBACK_VOICE = 'EXAVITQu4vr4xnSDxMaL';

export const DEFAULT_BASE_URLS = {
  anthropic: 'https://api.anthropic.com',
  deepgram: 'https://api.deepgram.com',
  elevenlabs: 'https://api.elevenlabs.io',
};

// Sites where the caption overlay is auto-injected. Any other tab still works:
// the overlay is injected when you press Start.
export const KNOWN_CALL_SITES = [
  'meet.google.com',
  'zoom.us',
  'teams.microsoft.com',
  'teams.live.com',
  'teams.cloud.microsoft',
  'webex.com',
];
