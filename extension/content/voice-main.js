// Runs inside Google Meet's own page (the MAIN world), before Meet's code.
//
// "Soften my voice for others": Meet asks for your microphone; when the
// setting is on, it gets a track that Smile & Wave controls instead.
//   off (or no session running): your real microphone, passed straight through
//   on: your words, rewritten politely and spoken by Smile & Wave's voice
// The switch works mid-call, without Meet asking again. With the setting off
// at the time Meet asks, nothing here touches Meet's microphone at all.
//
// It talks only to Smile & Wave's content script in this tab (voice.js), by
// window messages marked saw:'voice' (in) and saw:'voice-main' (out). It holds
// no keys and makes no requests.

(() => {
  if (window.__sawVoiceMain) return;
  window.__sawVoiceMain = true;
  const md = navigator.mediaDevices;
  if (!md || typeof md.getUserMedia !== 'function') return;

  const VOICE_RATE = 24000;
  const original = md.getUserMedia.bind(md);
  let wrap = false;
  let softened = false;
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  setTimeout(() => resolveReady(), 2000); // never hold Meet up for long

  let ctx = null;
  let voiceBus = null;
  let nextAt = 0;
  const outs = new Set(); // one per microphone track handed to Meet
  let lastMuted = null;

  const tell = (m) => window.postMessage({ saw: 'voice-main', ...m }, location.origin);

  function ensureCtx() {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'interactive' });
      voiceBus = ctx.createGain();
      voiceBus.gain.value = softened ? 1 : 0;
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
  // Chrome starts audio only after a click or key press in the page (Join now is one).
  const wake = () => { if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {}); };
  window.addEventListener('pointerdown', wake, true);
  window.addEventListener('keydown', wake, true);

  function applyMode() {
    if (!ctx) return;
    const t = ctx.currentTime;
    voiceBus.gain.setTargetAtTime(softened ? 1 : 0, t, 0.03);
    for (const o of outs) o.rawGain.gain.setTargetAtTime(softened ? 0 : 1, t, 0.03);
    if (!softened) nextAt = 0;
  }

  function play(buf) {
    if (!ctx || !softened || !outs.size) return;
    const pcm = new Int16Array(buf);
    if (!pcm.length) return;
    const ab = ctx.createBuffer(1, pcm.length, VOICE_RATE);
    const ch = ab.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = ab;
    src.connect(voiceBus);
    const now = ctx.currentTime;
    // A small buffer against uneven delivery; start over if we fell behind or drifted ahead.
    if (nextAt < now + 0.01 || nextAt > now + 0.6) nextAt = now + 0.08;
    src.start(nextAt);
    nextAt += pcm.length / VOICE_RATE;
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.saw !== 'voice') return;
    const m = e.data;
    if (m.type === 'config') {
      wrap = Boolean(m.wrap);
      resolveReady();
    } else if (m.type === 'mode') {
      softened = Boolean(m.on) && wrap;
      applyMode();
      tell({ type: 'state', wrapped: outs.size > 0, softened });
    } else if (m.type === 'pcm' && m.data instanceof ArrayBuffer) {
      play(m.data);
    } else if (m.type === 'ask') {
      tell({ type: 'state', wrapped: outs.size > 0, softened });
    }
  });

  // Meet mutes by turning the track off: tell Smile & Wave, so it stops listening too.
  setInterval(() => {
    if (!outs.size) return;
    const muted = [...outs].every((o) => !o.track.enabled || o.track.readyState === 'ended');
    if (muted !== lastMuted) {
      lastMuted = muted;
      tell({ type: 'muted', muted });
    }
  }, 400);

  async function getUserMedia(constraints) {
    if (!constraints || !constraints.audio) return original(constraints);
    await ready;
    const stream = await original(constraints);
    if (!wrap) return stream;
    const raw = stream.getAudioTracks();
    if (!raw.length) return stream;
    try {
      const c = ensureCtx();
      const src = c.createMediaStreamSource(new MediaStream(raw));
      const rawGain = c.createGain();
      rawGain.gain.value = softened ? 0 : 1;
      const dest = c.createMediaStreamDestination();
      src.connect(rawGain);
      rawGain.connect(dest);
      voiceBus.connect(dest);
      const track = dest.stream.getAudioTracks()[0];
      const o = { raw, rawGain, dest, src, track };
      outs.add(o);
      // Look like the microphone Meet picked (its device menu reads these).
      const first = raw[0];
      try {
        Object.defineProperty(track, 'label', { get: () => first.label });
        track.getSettings = () => first.getSettings();
        if (first.getCapabilities) track.getCapabilities = () => first.getCapabilities();
        track.getConstraints = () => first.getConstraints();
      } catch { /* cosmetic only */ }
      const stop = track.stop.bind(track);
      track.stop = () => {
        stop();
        for (const r of raw) r.stop();
        try { src.disconnect(); voiceBus.disconnect(dest); } catch { /* already gone */ }
        outs.delete(o);
      };
      for (const r of raw) stream.removeTrack(r);
      stream.addTrack(track);
      tell({ type: 'state', wrapped: true, softened });
      return stream;
    } catch {
      return stream; // anything odd: Meet keeps the real microphone
    }
  }

  try {
    Object.defineProperty(md, 'getUserMedia', { value: getUserMedia, configurable: true, writable: true });
  } catch {
    md.getUserMedia = getUserMedia;
  }
})();
