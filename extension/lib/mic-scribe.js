// Transcribes your own microphone for the live doc, so the notes contain both
// sides of the conversation (tab capture only hears the other people).
// Your words are written as said: they are not rewritten or spoken.
//
// Offscreen documents cannot show a permission prompt, so the microphone must
// have been allowed once from the settings page ("Allow microphone").

import { AudioGraph } from './audio-graph.js';
import { Segmenter } from './segmenter.js';
import { DeepgramSTT } from './stt-deepgram.js';

export class MicScribe {
  constructor({ settings, workletUrl, onLine, onError }) {
    this.settings = settings;
    this.workletUrl = workletUrl;
    this.onLine = onLine;
    this.onError = onError;
    this.stopped = false;
  }

  async start() {
    const s = this.settings;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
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
