// Live speech-to-text over Deepgram's streaming WebSocket.
//
// Browsers cannot set an Authorization header on a WebSocket, so the key is
// passed with Deepgram's documented subprotocol form: ["token", <key>].
// Audio is 16 kHz mono linear16. Timestamps from Deepgram restart at zero on
// every connection; we translate them back to our own stream clock so they
// line up with the tone analysis frames.

import { DEFAULT_BASE_URLS } from './constants.js';

export function buildListenUrl({ baseUrl, model = 'nova-3', language = 'en', diarize = true, endpointingMs = 300, sampleRate = 16000 }) {
  const base = String(baseUrl || DEFAULT_BASE_URLS.deepgram)
    .replace(/\/+$/, '')
    .replace(/^http(s?):/, 'ws$1:');
  const p = new URLSearchParams({
    model,
    encoding: 'linear16',
    sample_rate: String(sampleRate),
    channels: '1',
    interim_results: 'true',
    smart_format: 'true',
    punctuate: 'true',
    endpointing: String(endpointingMs),
    utterance_end_ms: '1000',
    vad_events: 'true',
  });
  if (language) p.set('language', language);
  if (diarize) p.set('diarize', 'true');
  return `${base}/v1/listen?${p}`;
}

const MAX_QUEUED_CHUNKS = 40; // ~4 s of audio kept while reconnecting
const RECONNECT_DELAYS = [300, 1000, 2000, 4000, 8000];

export class DeepgramSTT {
  /**
   * @param {object} o
   * @param {string} o.apiKey
   * @param {(seg:object)=>void} o.onFinal
   * @param {(seg:object)=>void} [o.onInterim]
   * @param {(e:{lastWordEnd:number})=>void} [o.onUtteranceEnd]
   * @param {(e:{t:number})=>void} [o.onSpeechStarted]
   * @param {(state:string)=>void} [o.onState] connecting | open | reconnecting | closed
   * @param {(err:Error)=>void} [o.onFatal]
   */
  constructor(o) {
    this.o = { sampleRate: 16000, ...o };
    this.ws = null;
    this.queue = [];
    this.resetTimeline();
    this.closedByUser = false;
    this.attempt = 0;
    this.everOpened = false;
    this.lastSendAt = 0;
    this.keepAliveTimer = null;
    this.reconnectTimer = null;
  }

  // Deepgram timestamps count only the audio it received on this connection.
  // Pauses, reconnects and skipped chunks make that drift from our own stream
  // clock, so we remember where each continuous run of audio started.
  resetTimeline() {
    this.sentSamples = 0;
    this.expectedNext = null;
    this.timeline = [];
  }

  /** Convert a time on Deepgram's clock (seconds) to our stream clock (seconds). */
  toStreamTime(t) {
    const sr = this.o.sampleRate;
    let seg = null;
    for (const s of this.timeline) {
      if (s.dgStart <= t + 1e-6) seg = s;
      else break;
    }
    seg ??= this.timeline[0];
    return seg ? seg.streamStart / sr + (t - seg.dgStart) : t;
  }

  get url() {
    return buildListenUrl({
      baseUrl: this.o.baseUrl,
      model: this.o.model,
      language: this.o.language,
      diarize: this.o.diarize,
      endpointingMs: this.o.endpointingMs,
      sampleRate: this.o.sampleRate,
    });
  }

  /** Resolves once the first connection is open; rejects if it cannot connect. */
  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.close();
        reject(new Error('Timed out connecting to Deepgram.'));
      }, timeoutMs);
      this.firstOpen = { resolve, reject, timer, isSettled: () => settled, settle: () => (settled = true) };
      this.open();
    });
  }

  open() {
    this.o.onState?.(this.everOpened ? 'reconnecting' : 'connecting');
    let ws;
    try {
      ws = new WebSocket(this.url, ['token', this.o.apiKey]);
    } catch (e) {
      this.failFirst(e);
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    let opened = false;

    ws.onopen = () => {
      opened = true;
      this.everOpened = true;
      this.attempt = 0;
      this.resetTimeline();
      this.o.onState?.('open');
      const queued = this.queue;
      this.queue = [];
      for (const q of queued) this.sendAudio(q.buf, q.startSample);
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = setInterval(() => this.keepAlive(), 4000);
      if (this.firstOpen && !this.firstOpen.isSettled()) {
        this.firstOpen.settle();
        clearTimeout(this.firstOpen.timer);
        this.firstOpen.resolve();
      }
    };

    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      try {
        this.handleMessage(JSON.parse(e.data));
      } catch {
        /* ignore malformed frames */
      }
    };

    ws.onclose = (e) => {
      clearInterval(this.keepAliveTimer);
      if (this.ws === ws) this.ws = null;
      if (this.closedByUser) {
        this.o.onState?.('closed');
        return;
      }
      if (!this.everOpened && !opened) {
        // Never connected: almost always a bad key, a blocked network, or bad parameters.
        if (this.attempt >= 1) {
          this.failFirst(new Error('Could not connect to Deepgram. Check your Deepgram API key and network.'));
          return;
        }
      }
      this.scheduleReconnect(e);
    };

    ws.onerror = () => {
      /* onclose follows with the details we can get */
    };
  }

  failFirst(err) {
    if (this.firstOpen && !this.firstOpen.isSettled()) {
      this.firstOpen.settle();
      clearTimeout(this.firstOpen.timer);
      this.closedByUser = true;
      this.firstOpen.reject(err);
    } else {
      this.o.onFatal?.(err);
    }
  }

  scheduleReconnect(closeEvent) {
    if (this.attempt >= RECONNECT_DELAYS.length) {
      this.o.onFatal?.(new Error(`Lost the connection to Deepgram (code ${closeEvent?.code ?? '?'}).`));
      return;
    }
    const delay = RECONNECT_DELAYS[this.attempt++];
    this.o.onState?.('reconnecting');
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (!this.closedByUser) this.open();
    }, delay);
  }

  /** @param {ArrayBuffer} buf Int16 PCM. @param {number} startSample stream position of its first sample. */
  sendAudio(buf, startSample) {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const samples = buf.byteLength >> 1;
      if (this.expectedNext !== startSample) {
        this.timeline.push({ dgStart: this.sentSamples / this.o.sampleRate, streamStart: startSample });
        if (this.timeline.length > 4000) this.timeline.splice(0, this.timeline.length - 2000);
      }
      ws.send(buf);
      this.sentSamples += samples;
      this.expectedNext = startSample + samples;
      this.lastSendAt = Date.now();
      return;
    }
    if (this.closedByUser) return;
    this.queue.push({ buf, startSample });
    if (this.queue.length > MAX_QUEUED_CHUNKS) this.queue.splice(0, this.queue.length - MAX_QUEUED_CHUNKS);
  }

  keepAlive() {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN && Date.now() - this.lastSendAt > 3500) {
      ws.send(JSON.stringify({ type: 'KeepAlive' }));
    }
  }

  /** Ask Deepgram to finalize whatever audio it has buffered. */
  finalize() {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'Finalize' }));
  }

  handleMessage(msg) {
    const at = (t) => this.toStreamTime(t ?? 0);
    switch (msg.type) {
      case 'Results': {
        const alt = msg.channel?.alternatives?.[0];
        if (!alt) return;
        const words = (alt.words || []).map((w) => ({
          word: w.punctuated_word || w.word,
          start: at(w.start),
          end: at(w.end),
          speaker: Number.isInteger(w.speaker) ? w.speaker : undefined,
          confidence: w.confidence,
        }));
        const seg = {
          text: alt.transcript || '',
          words,
          start: at(msg.start),
          end: at((msg.start ?? 0) + (msg.duration ?? 0)),
          isFinal: Boolean(msg.is_final),
          speechFinal: Boolean(msg.speech_final),
        };
        if (seg.isFinal) this.o.onFinal?.(seg);
        else this.o.onInterim?.(seg);
        break;
      }
      case 'UtteranceEnd':
        this.o.onUtteranceEnd?.({ lastWordEnd: at(msg.last_word_end) });
        break;
      case 'SpeechStarted':
        this.o.onSpeechStarted?.({ t: at(msg.timestamp) });
        break;
      case 'Error':
        this.o.onError?.(new Error(msg.description || msg.message || 'Deepgram reported an error.'));
        break;
      default:
        break;
    }
  }

  close() {
    this.closedByUser = true;
    clearInterval(this.keepAliveTimer);
    clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        ws.close(1000);
      } catch {
        /* ignore */
      }
    }, 250);
  }
}
