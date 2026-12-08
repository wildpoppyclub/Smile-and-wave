// Audio routing for one capture session.
//
//   captured stream ─┬─> [playback ctx] originalGain ─> speakers   (the real call, turned down)
//                    │                  ttsOut ─> voice tone ─> speakers   (the polite voice)
//                    └─> [16 kHz ctx]  pcm-tap worklet ─> PCM chunks for STT + tone features
//
// Capturing a tab mutes it for the user, so the original audio is only heard
// through originalGain, at whatever level the user picked.
//
// Capture mode (your own voice, softened for the others in the call): the
// polite voice goes nowhere audible; it is tapped as 24 kHz 16-bit PCM and
// handed to onVoice, which sends it into the call as your microphone.

import { createVoiceChain } from './voice-tone.js';

/** Sample rate of the softened voice sent into the call. */
export const VOICE_RATE = 24000;

export class AudioGraph {
  constructor(stream, { originalVolume = 0.1, monitor = true, character = 'mellow', sinkId = '', onVoice = null } = {}) {
    this.onVoice = onVoice;
    this.stream = stream;
    this.originalVolume = originalVolume;
    this.monitor = monitor;
    this.character = character;
    this.sinkId = sinkId;
    this.ducked = false;
    this.bypass = false;
    this.onChunk = null;
  }

  async init(workletUrl) {
    this.playCtx = new AudioContext(this.onVoice ? { sampleRate: VOICE_RATE, latencyHint: 'interactive' } : { latencyHint: 'interactive' });
    this.sttCtx = new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' });

    this.originalGain = this.playCtx.createGain();
    this.originalGain.gain.value = this.monitor ? this.originalVolume : 0;
    // Desktop app: play on the chosen output device (e.g. your headphones).
    if (this.sinkId && typeof this.playCtx.setSinkId === 'function') {
      await this.playCtx.setSinkId(this.sinkId).catch(() => {});
    }
    let voiceDest = this.playCtx.destination;
    if (this.onVoice) {
      await this.playCtx.audioWorklet.addModule(workletUrl);
      this.voiceTap = new AudioWorkletNode(this.playCtx, 'pcm-tap', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { chunkSize: VOICE_RATE / 25, frameSize: 480 }, // 40 ms chunks
      });
      this.voiceTap.port.onmessage = (e) => {
        if (e.data?.type === 'chunk') this.onVoice?.(e.data.pcm);
      };
      const quiet = this.playCtx.createGain();
      quiet.gain.value = 0; // in the graph, but nothing is heard here
      this.voiceTap.connect(quiet);
      quiet.connect(this.playCtx.destination);
      voiceDest = this.voiceTap;
    }
    this.voiceChain = createVoiceChain(this.playCtx, voiceDest, this.character);
    this.ttsOut = this.voiceChain.input;
    if (!this.onVoice) this.originalGain.connect(this.playCtx.destination);
    this.playSource = this.playCtx.createMediaStreamSource(this.stream);
    this.playSource.connect(this.originalGain);

    await this.sttCtx.audioWorklet.addModule(workletUrl);
    this.sttSource = this.sttCtx.createMediaStreamSource(this.stream);
    this.tap = new AudioWorkletNode(this.sttCtx, 'pcm-tap', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { chunkSize: 1600, frameSize: 512 },
    });
    this.tap.port.onmessage = (e) => {
      if (e.data?.type === 'chunk') this.onChunk?.(e.data);
    };
    // Keep the worklet in the rendering graph without making any sound.
    const sink = this.sttCtx.createGain();
    sink.gain.value = 0;
    this.sttSource.connect(this.tap);
    this.tap.connect(sink);
    sink.connect(this.sttCtx.destination);

    await Promise.all([this.playCtx.resume(), this.sttCtx.resume()]);
  }

  get sttSampleRate() {
    return this.sttCtx?.sampleRate || 16000;
  }

  applyGain() {
    if (!this.originalGain) return;
    let target = this.monitor ? this.originalVolume : 0;
    if (this.bypass) target = 1;
    else if (this.ducked) target *= 0.35;
    this.originalGain.gain.setTargetAtTime(target, this.playCtx.currentTime, 0.08);
  }

  setOriginalVolume(v) {
    this.originalVolume = Math.max(0, Math.min(1, v));
    this.applyGain();
  }

  setCharacter(id) {
    this.character = id;
    this.voiceChain?.setCharacter(id);
  }

  /** Lower the original further while the polite voice is talking. */
  duck(on) {
    this.ducked = on;
    this.applyGain();
  }

  /** Paused: hear the call as-is. */
  setBypass(on) {
    this.bypass = on;
    this.applyGain();
  }

  async close() {
    try {
      this.tap?.port.postMessage('stop');
    } catch {
      /* ignore */
    }
    this.voiceChain?.disconnect();
    try {
      this.voiceTap?.port.postMessage('stop');
    } catch {
      /* ignore */
    }
    for (const n of [this.playSource, this.sttSource, this.tap, this.voiceTap, this.originalGain]) {
      try {
        n?.disconnect();
      } catch {
        /* ignore */
      }
    }
    await Promise.allSettled([this.playCtx?.close(), this.sttCtx?.close()]);
  }
}
