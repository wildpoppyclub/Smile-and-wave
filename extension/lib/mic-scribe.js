// Transcribes your own microphone for the live doc, so the notes contain both
// sides of the conversation (tab capture only hears the other people).
// Your words are written as said: they are not rewritten or spoken.
//
// Offscreen documents cannot show a permission prompt, so the microphone must
// have been allowed once from the settings page ("Allow microphone"). The
// desktop app picks the microphone (deviceId) and shows its level (onLevel).

import { AudioGraph } from './audio-graph.js';
import { Segmenter } from './segmenter.js';
import { DeepgramSTT } from './stt-deepgram.js';

/** 0..1 loudness of a chunk of 16-bit PCM, for a level meter. */
export function level(pcm) {
  const samples = new Int16Array(pcm.buffer || pcm);
  if (!samples.length) return 0;
  let sum = 0;
  for (const x of samples) sum += x * x;
  const db = 20 * Math.log10(Math.sqrt(sum / samples.length) / 32768 + 1e-9);
  return Math.max(0, Math.min(1, (db + 58) / 52)) ** 1.3;
}

export class MicScribe {
  /**
   * `echo`: what is kept out of the microphone (the echoCancellation constraint). true: what this
   * app plays itself. { ideal: 'all' }: everything the computer plays, for a call in another app.
   */
  constructor({ settings, workletUrl, deviceId = '', echo = true, onLine, onError, onLevel }) {
    this.settings = settings;
    this.workletUrl = workletUrl;
    this.deviceId = deviceId;
    this.echo = echo;
    this.onLine = onLine;
    this.onError = onError;
    this.onLevel = onLevel;
    this.stopped = false;
  }

  async start() {
    const s = this.settings;
    const id = this.deviceId && this.deviceId !== 'default' ? { exact: this.deviceId } : undefined;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: id, echoCancellation: this.echo, noiseSuppression: true, autoGainControl: true },
    });
    this.audio = new AudioGraph(this.stream, { monitor: false });
    await this.audio.init(this.workletUrl);
    this.segmenter = new Segmenter({
      onUtterance: (u) => {
        if (!this.stopped) this.onLine?.({ at: Date.now(), text: u.text });
      },
    });
    this.stt = new DeepgramSTT({
      apiKey: s.deepgramApiKey,
      baseUrl: s.deepgramBaseUrl,
      model: s.sttModel,
      language: s.sttLanguage,
      diarize: false,
      endpointingMs: s.endpointingMs,
      sampleRate: this.audio.sttSampleRate,
      onFinal: (seg) => this.segmenter.pushFinal({ ...seg, words: seg.words.map((w) => ({ ...w, speaker: 0 })) }),
      onUtteranceEnd: () => this.segmenter.utteranceEnd(),
      onFatal: (e) => this.onError?.(e),
    });
    this.audio.onChunk = ({ pcm, startSample }) => {
      if (this.onLevel) this.onLevel(this.paused ? 0 : level(pcm));
      if (!this.paused) this.stt.sendAudio(pcm, startSample);
    };
    await this.stt.connect();
  }

  pause(on) {
    this.paused = on;
    if (on) this.segmenter?.dispose();
  }

  async stop() {
    if (this.stopped) return;
    this.segmenter?.flush('stop'); // send the last sentence before closing
    this.stopped = true;
    this.segmenter?.dispose();
    this.stt?.close();
    await this.audio?.close();
    for (const t of this.stream?.getTracks() || []) t.stop();
  }
}
