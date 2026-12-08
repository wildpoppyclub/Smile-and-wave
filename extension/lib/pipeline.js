// The real-time pipeline for one call:
//
//   tab audio -> PCM + tone features -> Deepgram (live transcript)
//             -> utterances -> Claude (streamed polite rewrite) -> sentences -> voice
//
// It runs in the offscreen document during a call, and in the options page for
// the microphone test. The host provides the environment-specific bits:
//   host.emit(event)                 send UI events (captions, mood, status...)
//   host.speakBrowser(text, voice)   Chrome built-in TTS, resolves when done
//   host.stopBrowser()               stop built-in TTS
//   host.workletUrl                  URL of lib/pcm-worklet.js

import { AudioGraph } from './audio-graph.js';
import { moodLabel, speakerLabel, temperature } from './pipeline-utils.js';
import { buildSystemPrompt } from './prompt.js';
import { classifyError, Rewriter } from './rewriter.js';
import { Segmenter } from './segmenter.js';
import { SentenceStream } from './sentences.js';
import { isBackchannel, soften } from './softener.js';
import { DeepgramSTT } from './stt-deepgram.js';
import { ToneTracker } from './tone.js';
import { SpeechQueue } from './tts.js';

const CONTEXT_TURNS = 6;
// Re-open idle connections to Claude and the voice service this often (free
// calls), so the first line after a quiet spell doesn't wait for a handshake.
const WARM_EVERY_MS = 30000;
const REWRITE_SETTING_KEYS = ['anthropicApiKey', 'anthropicBaseUrl', 'model', 'softening', 'perspective', 'outputLanguage', 'customInstructions'];
const STT_SETTING_KEYS = ['deepgramApiKey', 'deepgramBaseUrl', 'sttModel', 'sttLanguage', 'diarize', 'endpointingMs'];

export { moodLabel, speakerLabel, temperature };

export class Pipeline {
  constructor({ stream, settings, host, monitorOriginal = true, halfDuplex = false, onVoice = null }) {
    this.stream = stream;
    // Your own voice, softened for the others: the polite voice goes to onVoice (PCM), not the speakers.
    this.onVoice = onVoice;
    this.held = false;
    this.settings = settings;
    this.host = host;
    this.monitorOriginal = monitorOriginal;
    // Microphone test: don't transcribe while our own voice is playing, or it would hear itself.
    this.halfDuplex = halfDuplex;
    this.seq = 0;
    this.context = [];
    this.mood = 0;
    this.moodTimer = null;
    this.paused = false;
    this.stopped = false;
    this.rewriterDisabled = false;
    this.consecutiveFailures = 0;
    this.lastNotice = new Map();
    this.abort = new AbortController();
    this.lastNetAt = Date.now();
    this.warmTimer = null;
    this.sessionTag = Math.random().toString(36).slice(2, 7);
  }

  emit(event) {
    if (!this.stopped) this.host.emit({ ...event, at: Date.now() });
  }

  notice(level, message, key = message) {
    const now = Date.now();
    if (now - (this.lastNotice.get(key) || 0) < 20000) return; // don't spam the same notice
    this.lastNotice.set(key, now);
    this.emit({ kind: 'notice', level, message });
  }

  async start() {
    const s = this.settings;
    if (!s.deepgramApiKey) throw new Error('Add your Deepgram API key in Settings first: it powers the live transcription.');

    this.audio = new AudioGraph(this.stream, {
      originalVolume: s.originalVolume,
      monitor: this.monitorOriginal,
      character: s.voiceCharacter,
      sinkId: this.host.sinkId || '',
      onVoice: this.onVoice,
    });
    await this.audio.init(this.host.workletUrl);

    this.tone = new ToneTracker({ frameSeconds: 512 / this.audio.sttSampleRate });
    this.segmenter = new Segmenter({ onUtterance: (u) => this.handleUtterance(u) });
    this.speech = new SpeechQueue({
      ctx: this.audio.playCtx,
      output: this.audio.ttsOut,
      settings: s,
      speakBrowser: this.host.speakBrowser,
      stopBrowser: this.host.stopBrowser,
      onSpeaking: (on) => {
        this.audio.duck(on);
        this.emit({ kind: 'speaking', on });
      },
      onDrop: (seq) => this.emit({ kind: 'caption-skipped', id: this.captionId(seq) }),
      onWarn: (message) => this.notice('warn', message),
    });
    this.buildRewriter();
    this.speech.warmUp();

    this.stt = this.createStt();
    this.audio.onChunk = (chunk) => this.onAudioChunk(chunk);
    await this.stt.connect();

    this.moodTimer = setInterval(() => this.decayMood(), 5000);
    this.warmTimer = setInterval(() => this.keepWarm(), WARM_EVERY_MS);
    this.emit({ kind: 'status', status: 'listening', basicMode: !this.rewriter });
    if (!this.rewriter) this.notice('warn', 'No Claude API key: using basic built-in softening. Add a key in Settings for natural rewrites.');
  }

  buildRewriter() {
    const s = this.settings;
    this.rewriter = s.anthropicApiKey && !this.rewriterDisabled
      ? new Rewriter({ apiKey: s.anthropicApiKey, baseURL: s.anthropicBaseUrl, model: s.model, systemPrompt: buildSystemPrompt(s) })
      : null;
    this.rewriter?.warmUp();
  }

  keepWarm() {
    if (this.stopped || this.paused || Date.now() - this.lastNetAt < WARM_EVERY_MS) return;
    this.lastNetAt = Date.now();
    this.rewriter?.warmUp();
    this.speech?.warmUp();
  }

  createStt() {
    const s = this.settings;
    return new DeepgramSTT({
      apiKey: s.deepgramApiKey,
      baseUrl: s.deepgramBaseUrl,
      model: s.sttModel,
      language: s.sttLanguage,
      diarize: s.diarize,
      endpointingMs: s.endpointingMs,
      sampleRate: this.audio.sttSampleRate,
      onFinal: (seg) => this.segmenter.pushFinal(seg),
      onInterim: (seg) => this.onInterim(seg),
      onUtteranceEnd: () => this.segmenter.utteranceEnd(),
      onSpeechStarted: () => {},
      onState: (state) => {
        if (state === 'reconnecting') this.emit({ kind: 'status', status: 'reconnecting' });
        if (state === 'open' && !this.paused) this.emit({ kind: 'status', status: 'listening' });
      },
      onError: (err) => this.notice('warn', err.message),
      onFatal: (err) => this.emit({ kind: 'fatal', message: err.message }),
    });
  }

  onAudioChunk({ pcm, startSample, features }) {
    if (this.stopped) return;
    this.tone.addFrames(features);
    if (this.paused || this.held || (this.halfDuplex && this.speech?.speaking)) return;
    this.stt.sendAudio(pcm, startSample);
  }

  onInterim(seg) {
    if (!seg.text?.trim() || this.paused) return;
    const speakers = seg.words.map((w) => w.speaker).filter(Number.isInteger);
    const speaker = speakers.length ? speakers[speakers.length - 1] : 0;
    this.emit({ kind: 'interim', speaker, speakerLabel: speakerLabel(speaker) });
  }

  captionId(seq) {
    return `c-${this.sessionTag}-${seq}`;
  }

  handleUtterance(u) {
    if (this.stopped || this.paused) return;
    this.processUtterance(u).catch((e) => this.notice('error', `Something went wrong rewriting a line: ${e.message}`));
  }

  async processUtterance(u) {
    const seq = this.seq++;
    this.lastNetAt = Date.now();
    const label = speakerLabel(u.speaker);
    const vocal = this.tone.measure(u.start, u.end, u.speaker, u.wordCount);
    const caption = {
      id: this.captionId(seq),
      speaker: u.speaker,
      speakerLabel: label,
      original: u.text,
      polite: '',
      heat: null,
      vocal: vocal.intensity,
      vocalLabels: vocal.labels,
      status: 'rewriting',
      source: null,
      startedAt: Date.now(),
    };
    this.emit({ kind: 'caption', caption: { ...caption } });

    this.speech.open(seq, { speaker: u.speaker });
    let spokenAnything = false;
    const sentences = new SentenceStream((sentence) => {
      spokenAnything = true;
      this.speech.push(seq, sentence);
    });
    let lastEmit = 0;
    const emitPartial = () => {
      const now = Date.now();
      if (now - lastEmit < 60) return;
      lastEmit = now;
      this.emit({ kind: 'caption', caption: { ...caption } });
    };

    let result = null;
    try {
      if (isBackchannel(u.text)) {
        result = { text: u.text, heat: 0, source: 'passthrough' };
        sentences.push(u.text);
      } else if (this.rewriter) {
        const context = this.context.slice(-CONTEXT_TURNS);
        const rewriter = this.rewriter;
        try {
          const r = await rewriter.rewrite({
            text: u.text,
            speakerLabel: label,
            context,
            delivery: vocal.description,
            signal: this.abort.signal,
            onHeat: (heat) => {
              caption.heat = heat;
              emitPartial();
            },
            onText: (delta, snapshot) => {
              caption.polite = snapshot;
              sentences.push(delta);
              emitPartial();
            },
          });
          if (r.refusal) {
            result = { ...soften(u.text), source: 'fallback', reason: 'refusal' };
            if (!spokenAnything) sentences.push(result.text);
          } else if (!r.text) {
            result = { ...soften(u.text), source: 'fallback', reason: 'empty' };
            if (!spokenAnything) sentences.push(result.text);
          } else {
            result = { text: r.text, heat: r.heat, source: 'claude', model: r.model, firstTokenMs: r.firstTokenMs, totalMs: r.totalMs };
          }
          this.consecutiveFailures = 0;
        } catch (err) {
          const info = classifyError(err);
          if (info.kind === 'aborted' || this.stopped) return;
          this.consecutiveFailures += 1;
          if (info.fatal || this.consecutiveFailures >= 4) {
            this.rewriterDisabled = true;
            this.rewriter = null;
            this.notice('error', `${info.message || 'Claude keeps failing.'} Switched to basic softening for this call.`, 'rewriter-disabled');
          } else {
            this.notice('warn', info.message, `rewrite-${info.kind}`);
          }
          // Keep a partial rewrite if we already started speaking it.
          if (spokenAnything && caption.polite) {
            result = { text: `${caption.polite.trim()}…`, heat: caption.heat, source: 'partial' };
          } else {
            result = { ...soften(u.text), source: 'fallback', reason: info.kind };
            sentences.push(result.text);
          }
        }
      } else {
        result = { ...soften(u.text), source: 'basic' };
        sentences.push(result.text);
      }
    } finally {
      sentences.end();
      this.speech.close(seq);
    }

    caption.polite = result.text;
    if (result.heat !== null && result.heat !== undefined) caption.heat = result.heat;
    caption.status = 'done';
    caption.source = result.source;
    caption.model = result.model || null;
    caption.latencyMs = result.firstTokenMs ?? null;
    caption.temperature = temperature(caption.heat, caption.vocal);
    this.emit({ kind: 'caption', caption: { ...caption }, final: true });

    this.context.push({ speakerLabel: label, text: u.text });
    if (this.context.length > CONTEXT_TURNS * 2) this.context.splice(0, this.context.length - CONTEXT_TURNS);
    if (result.source !== 'passthrough') this.updateMood(caption.temperature);
  }

  updateMood(t) {
    this.mood = Math.round((this.mood * 0.55 + t * 0.45) * 10) / 10;
    this.lastMoodAt = Date.now();
    this.emit({ kind: 'mood', value: this.mood, label: moodLabel(this.mood) });
  }

  decayMood() {
    if (this.mood <= 0.2 || Date.now() - (this.lastMoodAt || 0) < 8000) return;
    this.mood = Math.round(this.mood * 0.85 * 10) / 10;
    this.emit({ kind: 'mood', value: this.mood, label: moodLabel(this.mood) });
  }

  /** Stop listening for a while without pausing (e.g. while another voice plays nearby). */
  hold(on) {
    this.held = Boolean(on);
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.speech.clear();
    this.segmenter.dispose();
    this.audio.setBypass(true);
    this.emit({ kind: 'status', status: 'paused' });
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.audio.setBypass(false);
    this.emit({ kind: 'status', status: 'listening' });
  }

  /** Apply new settings mid-call. Reconnects speech-to-text only when needed. */
  updateSettings(next) {
    const prev = this.settings;
    this.settings = next;
    this.audio?.setOriginalVolume(next.originalVolume);
    this.audio?.setCharacter(next.voiceCharacter);
    this.speech?.setSettings(next);
    if (REWRITE_SETTING_KEYS.some((k) => prev[k] !== next[k])) {
      if (prev.anthropicApiKey !== next.anthropicApiKey || prev.model !== next.model) {
        this.rewriterDisabled = false;
        this.consecutiveFailures = 0;
      }
      this.buildRewriter();
    }
    if (this.stt && STT_SETTING_KEYS.some((k) => prev[k] !== next[k]) && next.deepgramApiKey) {
      const old = this.stt;
      this.stt = this.createStt();
      old.close();
      this.stt.connect().catch((e) => this.emit({ kind: 'fatal', message: e.message }));
    }
  }

  async stop() {
    if (this.stopped) return;
    this.abort.abort();
    clearInterval(this.moodTimer);
    clearInterval(this.warmTimer);
    this.segmenter?.dispose();
    this.speech?.clear();
    this.stt?.close();
    this.stopped = true;
    await this.audio?.close();
    for (const t of this.stream.getTracks()) t.stop();
  }
}
