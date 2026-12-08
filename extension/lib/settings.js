// Settings live in chrome.storage.local under one key. This module has no
// chrome.* calls at import time so it can be used from the offscreen document
// (which only receives settings by message) and from Node unit tests.

import { MODELS } from './constants.js';
import { DEFAULT_JOIN_BASE_URL, normalizeJoinBase } from './join-link.js';

export const SETTINGS_KEY = 'settings';

// Bumped when a default changes in a way that should also reach people who
// already saved their settings (see migrate() below).
export const SETTINGS_VERSION = 2;

export const DEFAULT_SETTINGS = Object.freeze({
  // API keys (stored locally on this device only, never synced).
  anthropicApiKey: '',
  deepgramApiKey: '',
  elevenlabsApiKey: '',

  settingsVersion: SETTINGS_VERSION,

  // Rewrite (Claude). Haiku 5.5 with thinking off answers fastest, so the
  // polite voice starts with the least lag.
  model: 'claude-haiku-5-5',
  softening: 'polite', // light | polite | gracious
  perspective: 'first', // first | third
  outputLanguage: 'same',
  customInstructions: '',

  // Listening (Deepgram speech-to-text)
  sttModel: 'nova-3',
  sttLanguage: 'en',
  diarize: true,
  endpointingMs: 300,

  // Voice (text-to-speech)
  speak: true,
  ttsProvider: 'browser', // browser | deepgram | elevenlabs
  browserVoice: '',
  deepgramVoice: 'aura-2-thalia-en',
  elevenlabsVoiceId: '',
  elevenlabsModel: 'eleven_flash_v2_5',
  voicePerSpeaker: true,
  voiceCharacter: 'mellow', // mellow | natural | bright
  speechRate: 1,
  maxBacklogSec: 12,

  // Mix
  originalVolume: 0, // 0..1, how loud the real call audio stays underneath (0 = only the polite voice)

  // Overlay
  showCaptions: true,
  captionSize: 18,
  captionCount: 3,
  showMood: true,
  allowReveal: true,

  // Video
  softenVideo: 'off', // off | heated | always

  // Transcript
  keepTranscript: true,

  // Live notes (shared Google Doc)
  googleClientId: '', // OAuth client of type "Web application" (see README)
  liveNotesAuto: false, // create a doc every time you press Start
  liveNotesSummary: true, // keep the AI notes block up to date (doc owner only)
  liveNotesOriginals: false, // also write the original wording under each line
  liveNotesMic: false, // add your own voice from the microphone
  liveNotesWorkspace: true, // a second doc lets the people the notes are shared with follow the call in Smile & Wave
  myName: '', // how your own lines are labelled, e.g. "Sam"

  // Your own voice: in Google Meet, what you say is rewritten and spoken into the call instead of your microphone
  voiceOut: false,

  // Enterprise map: sketch value streams, capabilities and the organization map while listening
  enterpriseMap: true,
  mapModel: 'claude-sonnet-5-5', // one of MODELS

  // Advanced: alternative endpoints (e.g. a company gateway). Empty = default.
  anthropicBaseUrl: '',
  deepgramBaseUrl: '',
  elevenlabsBaseUrl: '',
  joinBaseUrl: DEFAULT_JOIN_BASE_URL, // where "Join in the browser" links point (https, ends in '/')
});

const NUMBER_RANGES = {
  endpointingMs: [100, 2000],
  speechRate: [0.5, 2],
  maxBacklogSec: [4, 60],
  originalVolume: [0, 1],
  captionSize: [12, 40],
  captionCount: [1, 6],
};

/**
 * Version 1 settings (up to app 1.2) defaulted to Claude Opus 5.5, which always
 * thinks before it answers, and kept the real call audio playing underneath.
 * Version 2 moves Opus users to Haiku 5.5 (thinking off, far less lag) and turns
 * the original audio off. API keys and every other choice are kept.
 */
function migrate(out, from) {
  if (from < 2) {
    if (out.model === 'claude-opus-5-5') out.model = 'claude-haiku-5-5';
    out.originalVolume = 0;
  }
  out.settingsVersion = SETTINGS_VERSION;
  return out;
}

/** Merge stored values over the defaults, dropping unknown keys and fixing types. */
export function normalizeSettings(stored) {
  const out = { ...DEFAULT_SETTINGS };
  if (!stored || typeof stored !== 'object') return out;
  const from = Number(stored.settingsVersion) || 1;
  for (const [key, def] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(key in stored)) continue;
    const v = stored[key];
    if (typeof def === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n)) continue;
      const range = NUMBER_RANGES[key];
      out[key] = range ? Math.min(range[1], Math.max(range[0], n)) : n;
    } else if (typeof def === 'boolean') {
      out[key] = Boolean(v);
    } else if (typeof def === 'string') {
      out[key] = typeof v === 'string' ? v : String(v ?? '');
    }
  }
  for (const k of ['anthropicApiKey', 'deepgramApiKey', 'elevenlabsApiKey', 'googleClientId']) out[k] = out[k].trim();
  out.joinBaseUrl = normalizeJoinBase(out.joinBaseUrl);
  out.myName = out.myName.replace(/[\r\n<>]/g, ' ').trim().slice(0, 40);
  if (!['mellow', 'natural', 'bright'].includes(out.voiceCharacter)) out.voiceCharacter = 'mellow';
  if (!MODELS.some((m) => m.id === out.mapModel)) out.mapModel = DEFAULT_SETTINGS.mapModel;
  return migrate(out, from);
}

/** Which keys are needed for the current configuration but missing. */
export function missingKeys(settings) {
  const missing = [];
  if (!settings.deepgramApiKey) missing.push('deepgram');
  if (!settings.anthropicApiKey) missing.push('anthropic');
  if (settings.speak && settings.ttsProvider === 'elevenlabs' && !settings.elevenlabsApiKey) missing.push('elevenlabs');
  return missing;
}

/** The subset of settings the in-page overlay needs (never includes keys). */
export function overlayPrefs(settings) {
  return {
    showCaptions: settings.showCaptions,
    captionSize: settings.captionSize,
    captionCount: settings.captionCount,
    showMood: settings.showMood,
    allowReveal: settings.allowReveal,
    softenVideo: settings.softenVideo,
  };
}

export async function loadSettings() {
  const { [SETTINGS_KEY]: stored } = await chrome.storage.local.get(SETTINGS_KEY);
  const settings = normalizeSettings(stored);
  // Save a migrated copy once, so every page and window sees the same values.
  if (stored && typeof stored === 'object' && stored.settingsVersion !== settings.settingsVersion) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {});
  }
  return settings;
}

export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = normalizeSettings({ ...current, ...patch });
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

/** Keys that only affect playback/overlay and can be applied without reconnecting. */
export const LIVE_KEYS = new Set([
  'speak', 'ttsProvider', 'browserVoice', 'deepgramVoice', 'elevenlabsVoiceId', 'elevenlabsModel', 'voiceCharacter',
  'voicePerSpeaker', 'speechRate', 'maxBacklogSec', 'originalVolume',
  'showCaptions', 'captionSize', 'captionCount', 'showMood', 'allowReveal', 'softenVideo', 'keepTranscript',
  'googleClientId', 'liveNotesAuto', 'liveNotesSummary', 'liveNotesOriginals', 'liveNotesWorkspace', 'myName',
  'enterpriseMap', 'mapModel', 'voiceOut',
]);
