// The call's sound, for the control window (map-only.js): opened, its level read, and played to you
// when you would not hear it otherwise. Three kinds:
//
//   this PC       what the computer plays, whichever app and speaker it comes from: nothing to set
//                 up in the call. Windows, and a Mac from macOS 14.2 on (it asks the person first).
//   a cable       VB-CABLE's "CABLE Output" alone; the engine plays it to your headphones
//   a microphone  this room
//
// "This PC" is Chromium's loopback of every app but this one (main.js gives nothing else, and never
// a picture), so what is played here does not come round again. A call whose speaker is still set to
// the cable ("CABLE Input") works as well: the cable is opened too, and while it carries sound it
// alone is listened to. That is the call, without the PC's other sounds (Smile & Wave's polite voice
// among them); play() lets you hear it.

export const THIS_PC = 'this-pc';

// The sound as it is: no echo cancellation or noise suppression.
const PLAIN = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
const QUIET_DB = -65; // nobody plays into it: digital silence, or a call app's own faint noise
// The cable stays "the call" through pauses: until it has been quiet this long and the PC plays
// something, as when the call was moved to another speaker.
const CABLE_HOLD_MS = 15000;
const TICK_MS = 100;

const openInput = (id) => navigator.mediaDevices.getUserMedia({ audio: { deviceId: id && id !== 'default' ? { exact: id } : undefined, ...PLAIN } });

function loudness(analyser, buf) {
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (const x of buf) sum += x * x;
  return 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
}

export class CallSound {
  /**
   * @param {object} o
   * @param {string} o.id THIS_PC, or an input's device id
   * @param {string} [o.cableId] with THIS_PC: the cable's output, when there is one
   * @param {(level: number) => void} o.onLevel the level of what is listened to, 0 to 1, ten times a second
   * @param {(on: boolean) => void} [o.onCable] with THIS_PC: the call began, or stopped, coming through the cable
   */
  constructor({ id, cableId = '', onLevel, onCable = () => {} }) {
    this.id = id;
    this.cableId = cableId;
    this.onLevel = onLevel;
    this.onCable = onCable;
    this.stream = null; // what the engine listens to
    this.cableOn = false;
    this.cableAt = -Infinity;
    this.opened = []; // the streams to let go of
    this.player = null;
    this.playing = null; // the output the cable is played on ('' the default one), null for none
    this.closed = false;
  }

  async open() {
    this.ctx = new AudioContext();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.buf = new Float32Array(this.analyser.fftSize);
    try {
      if (this.id === THIS_PC) await this.openPc();
      else {
        this.stream = this.keep(await openInput(this.id));
        this.ctx.createMediaStreamSource(this.stream).connect(this.analyser);
      }
    } catch (e) {
      this.close();
      throw e;
    }
    this.timer = setInterval(() => this.tick(), TICK_MS);
    return this;
  }

  keep(stream) {
    this.opened.push(stream);
    if (this.closed) this.release();
    return stream;
  }

  async openPc() {
    const mix = this.ctx.createMediaStreamDestination();
    this.pcGain = this.ctx.createGain();
    this.pcGain.connect(mix);
    this.pcGain.connect(this.analyser);
    this.pcAnalyser = this.ctx.createAnalyser();
    this.pcAnalyser.fftSize = this.analyser.fftSize;
    await this.hearPc();
    this.cable = this.cableId ? this.keep(await openInput(this.cableId).catch(() => new MediaStream())) : null;
    if (this.cable?.getAudioTracks().length) {
      const source = this.ctx.createMediaStreamSource(this.cable);
      this.cableAnalyser = this.ctx.createAnalyser();
      this.cableAnalyser.fftSize = this.analyser.fftSize;
      source.connect(this.cableAnalyser);
      source.connect(mix);
      source.connect(this.analyser);
    } else this.cable = null;
    this.stream = mix.stream;
  }

  /** What the PC plays, into the mix; opened again when Windows ends it (its sound service restarted). */
  async hearPc() {
    const pc = this.keep(await navigator.mediaDevices.getDisplayMedia({ video: false, audio: PLAIN }));
    // A Mac that was told no (or not yet told yes) gives a track that has ended already, and no error.
    if (pc.getAudioTracks()[0]?.readyState !== 'live') throw new Error('it isn’t allowed yet');
    const source = this.ctx.createMediaStreamSource(pc);
    source.connect(this.pcGain);
    source.connect(this.pcAnalyser);
    const again = () => {
      source.disconnect();
      const retry = () => {
        if (!this.closed) this.hearPc().catch(() => setTimeout(retry, 3000));
      };
      setTimeout(retry, 500);
    };
    pc.getAudioTracks()[0].addEventListener('ended', again, { once: true });
  }

  tick() {
    if (this.cableAnalyser) {
      const now = performance.now();
      if (loudness(this.cableAnalyser, this.buf) > QUIET_DB) this.cableAt = now;
      const lately = now - this.cableAt < CABLE_HOLD_MS;
      const on = lately || (this.cableOn && loudness(this.pcAnalyser, this.buf) < QUIET_DB);
      if (on !== this.cableOn) {
        this.cableOn = on;
        this.pcGain.gain.setTargetAtTime(on ? 0 : 1, this.ctx.currentTime, 0.02);
        this.onCable(on);
      }
    }
    this.onLevel(Math.max(0, Math.min(1, (loudness(this.analyser, this.buf) + 58) / 52)));
  }

  /** Plays what comes through the cable on an output ('' the default one); null stops that. */
  async play(output) {
    if (!this.cable || this.closed || output === this.playing) return;
    this.playing = output;
    this.player?.close().catch(() => {});
    this.player = null;
    if (output === null) return;
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.player = ctx;
    if (output) await ctx.setSinkId(output).catch(() => {});
    if (this.player !== ctx) return; // another output was chosen meanwhile
    ctx.createMediaStreamSource(this.cable).connect(ctx.destination);
    await ctx.resume();
  }

  release() {
    for (const s of this.opened.splice(0)) for (const t of s.getTracks()) t.stop();
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.release();
    this.player?.close().catch(() => {});
    this.player = null;
    this.ctx?.close().catch(() => {});
  }
}
