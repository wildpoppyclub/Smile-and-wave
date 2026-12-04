// Text-to-speech: an ordered queue of polite sentences, spoken one at a time.
//
// Rewrites for several utterances can stream in parallel, but they must be
// spoken in the order people said them. Each utterance gets a "slot"; slots
// play strictly in order, sentences within a slot as soon as they arrive. If
// the backlog grows too long (someone rants faster than we can speak), the
// oldest queued sentences are skipped; they stay visible in the captions.

import { characterProfile, DEFAULT_BASE_URLS, ELEVENLABS_FALLBACK_VOICE } from './constants.js';
import { PcmStreamPlayer } from './pcm-player.js';

const CHARS_PER_SECOND = 15; // rough speaking speed at rate 1.0
const PREFETCH_AHEAD = 2;
const ALT_DEEPGRAM_VOICES = [
  'aura-2-apollo-en',
  'aura-2-helena-en',
  'aura-2-orion-en',
  'aura-2-luna-en',
  'aura-2-arcas-en',
  'aura-2-athena-en',
];
const BROWSER_PITCHES = [1, 0.86, 1.14, 0.93, 1.07];
const LANG_CODES = {
  English: 'en-US', Spanish: 'es-ES', French: 'fr-FR', German: 'de-DE', Italian: 'it-IT',
  Portuguese: 'pt-BR', Dutch: 'nl-NL', Japanese: 'ja-JP', Hindi: 'hi-IN',
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const trimBase = (url, fallback) => String(url || fallback).replace(/\/+$/, '');

export function estimateSeconds(text, rate = 1) {
  return String(text || '').length / (CHARS_PER_SECOND * (rate || 1));
}

export function deepgramTtsUrl({ voice, baseUrl }) {
  const base = trimBase(baseUrl, DEFAULT_BASE_URLS.deepgram).replace(/^ws(s?):/, 'http$1:');
  const q = new URLSearchParams({ model: voice, encoding: 'linear16', container: 'none', sample_rate: '24000' });
  return `${base}/v1/speak?${q}`;
}

export function elevenlabsTtsUrl({ voiceId, baseUrl }) {
  const base = trimBase(baseUrl, DEFAULT_BASE_URLS.elevenlabs);
  return `${base}/v1/text-to-speech/${encodeURIComponent(voiceId || ELEVENLABS_FALLBACK_VOICE)}/stream?output_format=pcm_24000`;
}

/** ElevenLabs request body: voice settings follow the chosen voice character. */
export function elevenlabsBody(settings, text, previousText) {
  const p = characterProfile(settings.voiceCharacter);
  const body = {
    text,
    model_id: settings.elevenlabsModel || 'eleven_flash_v2_5',
    voice_settings: {
      stability: p.stability,
      similarity_boost: p.similarity,
      style: p.style,
      use_speaker_boost: true,
      speed: Math.round(clamp((settings.speechRate || 1) * p.speed, 0.7, 1.2) * 100) / 100,
    },
  };
  // The sentence before this one, so the voice carries its tone across sentences.
  if (previousText) body.previous_text = previousText.slice(-400);
  return body;
}

function startCloudRequest(settings, text, voice, signal, previousText) {
  if (settings.ttsProvider === 'deepgram') {
    return fetch(deepgramTtsUrl({ voice: voice.voice, baseUrl: settings.deepgramBaseUrl }), {
      method: 'POST',
      headers: { Authorization: `Token ${settings.deepgramApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal,
    });
  }
  return fetch(elevenlabsTtsUrl({ voiceId: voice.voiceId, baseUrl: settings.elevenlabsBaseUrl }), {
    method: 'POST',
    headers: { 'xi-api-key': settings.elevenlabsApiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(elevenlabsBody(settings, text, previousText)),
    signal,
  });
}

/** Buffers a streaming HTTP body so it can be prefetched and replayed from the start. */
export class ChunkBuffer {
  constructor(responsePromise, abortController, { firstByteTimeoutMs = 10000 } = {}) {
    this.chunks = [];
    this.done = false;
    this.error = null;
    this.waiters = [];
    this.abortController = abortController;
    // Never let a hung voice request stall the queue.
    this.watchdog = setTimeout(() => {
      this.error ??= new Error('voice service did not answer in time');
      abortController?.abort();
    }, firstByteTimeoutMs);
    this.pump(responsePromise);
  }

  async pump(responsePromise) {
    try {
      const res = await responsePromise;
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`voice service HTTP ${res.status}${body ? `: ${body.slice(0, 160)}` : ''}`);
      }
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value?.length) {
          clearTimeout(this.watchdog);
          this.chunks.push(value);
          this.notify();
        }
      }
    } catch (e) {
      this.error ??= e;
    } finally {
      clearTimeout(this.watchdog);
      this.done = true;
      this.notify();
    }
  }

  notify() {
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }

  async *read() {
    let i = 0;
    for (;;) {
      if (i < this.chunks.length) {
        yield this.chunks[i++];
        continue;
      }
      if (this.error) throw this.error;
      if (this.done) return;
      await new Promise((r) => this.waiters.push(r));
    }
  }

  cancel() {
    clearTimeout(this.watchdog);
    this.abortController?.abort();
  }
}

export class SpeechQueue {
  /**
   * @param {object} o
   * @param {AudioContext} o.ctx
   * @param {AudioNode} o.output
   * @param {(text:string, opts:object)=>Promise<string>} o.speakBrowser
   * @param {()=>void} o.stopBrowser
   */
  constructor({ ctx, output, settings, speakBrowser, stopBrowser, onSpeaking, onDrop, onWarn }) {
    this.ctx = ctx;
    this.player = ctx && output ? new PcmStreamPlayer(ctx, output) : null;
    this.settings = settings;
    this.speakBrowser = speakBrowser;
    this.stopBrowser = stopBrowser;
    this.onSpeaking = onSpeaking;
    this.onDrop = onDrop;
    this.onWarn = onWarn;
    this.slots = new Map();
    this.order = [];
    this.running = false;
    this.speaking = false;
    this.waiters = [];
    this.warned = new Set();
    this.generation = 0;
  }

  setSettings(settings) {
    const providerChanged = settings.ttsProvider !== this.settings.ttsProvider;
    this.settings = settings;
    if (!settings.speak || providerChanged) this.clear();
  }

  get enabled() {
    return Boolean(this.settings.speak);
  }

  open(seq, { speaker = 0 } = {}) {
    if (this.slots.has(seq) || !this.enabled) return; // captions-only: nothing to queue
    this.slots.set(seq, { seq, speaker, items: [], closed: false, dropped: false, openedAt: Date.now() });
    this.order.push(seq);
    this.order.sort((a, b) => a - b);
    this.wake();
  }

  push(seq, text) {
    const slot = this.slots.get(seq);
    if (!slot || !this.enabled || !text) return;
    const previous = slot.items.at(-1)?.text || '';
    slot.items.push({ text, previous, state: 'queued', prefetch: null });
    this.enforceBacklog();
    this.prefetch();
    this.wake();
    this.kick();
  }

  close(seq) {
    const slot = this.slots.get(seq);
    if (slot) slot.closed = true;
    this.wake();
    this.kick();
  }

  /** Drop everything queued and stop speaking now. */
  clear() {
    this.generation += 1;
    for (const slot of this.slots.values()) {
      for (const item of slot.items) item.prefetch?.cancel();
    }
    this.slots.clear();
    this.order = [];
    this.player?.stop();
    this.stopBrowser?.();
    this.setSpeaking(false);
    this.wake();
  }

  queuedItems() {
    const out = [];
    for (const seq of this.order) {
      const slot = this.slots.get(seq);
      for (const item of slot.items) if (item.state === 'queued') out.push({ slot, item });
    }
    return out;
  }

  enforceBacklog() {
    const rate = this.settings.speechRate || 1;
    const max = this.settings.maxBacklogSec || 12;
    const queued = this.queuedItems();
    let total = queued.reduce((s, q) => s + estimateSeconds(q.item.text, rate), 0);
    const newest = this.order[this.order.length - 1];
    for (const q of queued) {
      if (total <= max) break;
      if (q.slot.seq === newest) break; // never drop what was just said
      q.item.state = 'dropped';
      q.item.prefetch?.cancel();
      total -= estimateSeconds(q.item.text, rate);
      if (!q.slot.dropped) {
        q.slot.dropped = true;
        this.onDrop?.(q.slot.seq);
      }
    }
  }

  voiceFor(speaker) {
    const s = this.settings;
    const idx = Number.isInteger(speaker) ? speaker : 0;
    if (s.ttsProvider === 'deepgram') {
      if (!s.voicePerSpeaker || idx === 0) return { voice: s.deepgramVoice };
      const pool = ALT_DEEPGRAM_VOICES.filter((v) => v !== s.deepgramVoice);
      return { voice: pool[(idx - 1) % pool.length] };
    }
    if (s.ttsProvider === 'elevenlabs') return { voiceId: s.elevenlabsVoiceId || ELEVENLABS_FALLBACK_VOICE };
    const lang = s.outputLanguage && s.outputLanguage !== 'same'
      ? LANG_CODES[s.outputLanguage]
      : s.sttLanguage && s.sttLanguage !== 'multi' ? s.sttLanguage : undefined;
    const p = characterProfile(s.voiceCharacter);
    return {
      voiceName: s.browserVoice || undefined,
      lang: s.browserVoice ? undefined : lang,
      pitch: (s.voicePerSpeaker ? BROWSER_PITCHES[idx % BROWSER_PITCHES.length] : 1) * p.pitch,
      rate: (s.speechRate || 1) * p.speed,
    };
  }

  /** Open the connection to a cloud voice ahead of the first line (a free metadata call). */
  warmUp() {
    const s = this.settings;
    if (!s.speak || !this.isCloud() || typeof fetch !== 'function') return;
    const [url, headers] = s.ttsProvider === 'deepgram'
      ? [`${trimBase(s.deepgramBaseUrl, DEFAULT_BASE_URLS.deepgram).replace(/^ws(s?):/, 'http$1:')}/v1/projects`, { Authorization: `Token ${s.deepgramApiKey}` }]
      : [`${trimBase(s.elevenlabsBaseUrl, DEFAULT_BASE_URLS.elevenlabs)}/v1/models`, { 'xi-api-key': s.elevenlabsApiKey }];
    if (!Object.values(headers)[0].replace(/^Token /, '')) return;
    fetch(url, { headers, signal: AbortSignal.timeout(8000) })
      .then((r) => r.body?.cancel())
      .catch(() => {});
  }

  isCloud() {
    return this.settings.ttsProvider === 'deepgram' || this.settings.ttsProvider === 'elevenlabs';
  }

  prefetch() {
    if (!this.isCloud() || !this.player) return;
    let ahead = 0;
    for (const { slot, item } of this.queuedItems()) {
      if (ahead >= PREFETCH_AHEAD) break;
      ahead += 1;
      if (!item.prefetch) {
        const ac = new AbortController();
        item.prefetch = new ChunkBuffer(startCloudRequest(this.settings, item.text, this.voiceFor(slot.speaker), ac.signal, item.previous), ac);
      }
    }
  }

  wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }

  waitForChange(ms = 400) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.waiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  setSpeaking(on) {
    if (this.speaking === on) return;
    this.speaking = on;
    this.onSpeaking?.(on);
  }

  kick() {
    if (this.running) return;
    this.running = true;
    this.loop()
      .catch((e) => this.onWarn?.(`Voice playback stopped: ${e.message}`))
      .finally(() => {
        this.running = false;
        this.setSpeaking(false);
        // A sentence may have arrived between the loop returning and this callback.
        if (this.enabled && this.queuedItems().length) this.kick();
      });
  }

  async loop() {
    for (;;) {
      // Retire finished slots at the head of the line.
      while (this.order.length) {
        const head = this.slots.get(this.order[0]);
        const busy = head.items.some((i) => i.state === 'queued' || i.state === 'playing');
        if (head.closed && !busy) {
          this.slots.delete(head.seq);
          this.order.shift();
        } else break;
      }
      if (!this.order.length || !this.enabled) return;
      const head = this.slots.get(this.order[0]);
      const item = head.items.find((i) => i.state === 'queued');
      if (!item && !head.closed && Date.now() - head.openedAt > 30000) {
        head.closed = true; // safety valve: never let one stuck rewrite block the line
        continue;
      }
      if (!item) {
        // Head utterance is still being rewritten: wait for its next sentence.
        this.setSpeaking(false);
        await this.waitForChange();
        continue;
      }
      item.state = 'playing';
      this.setSpeaking(true);
      const gen = this.generation;
      try {
        await this.speakItem(item, head.speaker);
      } catch (e) {
        this.warnOnce('tts', `Voice error (${e.message}). Falling back to Chrome's built-in voice.`);
        if (gen === this.generation) await this.speakBrowserSafe(item.text, head.speaker);
      }
      item.state = 'done';
      this.prefetch();
    }
  }

  async speakItem(item, speaker) {
    if (this.isCloud() && this.player) {
      if (!item.prefetch) {
        const ac = new AbortController();
        item.prefetch = new ChunkBuffer(startCloudRequest(this.settings, item.text, this.voiceFor(speaker), ac.signal, item.previous), ac);
      }
      await this.player.play(item.prefetch.read(), { sampleRate: 24000 });
      return;
    }
    await this.speakBrowserSafe(item.text, speaker);
  }

  async speakBrowserSafe(text, speaker) {
    if (!this.speakBrowser) return;
    const v = this.voiceFor(speaker);
    const p = characterProfile(this.settings.voiceCharacter);
    const browserVoice = this.settings.ttsProvider === 'browser'
      ? v
      : { voiceName: this.settings.browserVoice || undefined, pitch: p.pitch, rate: (this.settings.speechRate || 1) * p.speed };
    const result = await this.speakBrowser(text, browserVoice);
    if (result === 'error') this.warnOnce('browser-tts', "Chrome's built-in voice failed to speak. Check the voice in Settings.");
  }

  warnOnce(key, message) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.onWarn?.(message);
  }
}
