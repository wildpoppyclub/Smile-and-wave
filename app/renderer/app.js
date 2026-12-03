// Main window of the desktop app: picks the audio devices, runs the same
// Pipeline as the Chrome extension, and feeds the floating captions window.

import { speakWithChrome, stopChromeSpeech } from '/extension/lib/chrome-tts.js';
import { MODELS, TTS_PROVIDERS, VOICE_CHARACTERS } from '/extension/lib/constants.js';
import { buildOdt, odtFilename } from '/extension/lib/odt.js';
import { Pipeline } from '/extension/lib/pipeline.js';
import { loadSettings, missingKeys, normalizeSettings, overlayPrefs, saveSettings } from '/extension/lib/settings.js';
import { formatTranscript, transcriptFilename } from '/extension/lib/transcript.js';

const $ = (id) => document.getElementById(id);
const CABLE = /blackhole|cable output|vb-audio|virtual[ _-]?cable|loopback|soundflower|background music|voicemeeter|ishowu/i;
const PREFS_KEY = 'appDevices';

let settings = null;
let info = { platform: '', shortcut: 'Alt+Shift+S' };
let prefs = { input: '', output: '', captions: true };
let pipeline = null;
let session = null;
let transcript = [];
let busy = false;
let preview = null;

// ---------------------------------------------------------------------------
// Small helpers

function showError(message) {
  $('errorBox').textContent = message || '';
  $('errorBox').hidden = !message;
}

let noticeTimer = null;
function showNotice(message, ms = 9000) {
  $('noticeBox').textContent = message || '';
  $('noticeBox').hidden = !message;
  clearTimeout(noticeTimer);
  if (message) noticeTimer = setTimeout(() => showNotice(''), ms);
}

function band(v) {
  if (v >= 7.5) return 'var(--hot)';
  if (v >= 5) return 'var(--heated)';
  if (v >= 2.5) return 'var(--tense)';
  return 'var(--calm)';
}

function selectedLabel(sel) {
  return sel.selectedOptions[0]?.textContent || '';
}

let saveChain = Promise.resolve();
function update(patch) {
  saveChain = saveChain.then(() => saveSettings(patch)).then((next) => {
    settings = next;
    render();
  });
  return saveChain;
}

async function savePrefs(patch) {
  prefs = { ...prefs, ...patch };
  await chrome.storage.local.set({ [PREFS_KEY]: prefs });
}

// ---------------------------------------------------------------------------
// Devices and the input level meter

async function unlockDeviceLabels() {
  await sawApp.mediaAccess().catch(() => false);
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of s.getTracks()) t.stop();
  } catch {
    /* labels stay generic until access is granted */
  }
}

function fillSelect(sel, list, chosen) {
  sel.replaceChildren(
    ...list.map((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `${d.kind === 'audioinput' ? 'Input' : 'Output'} ${i + 1}`;
      return o;
    }),
  );
  if (chosen && list.some((d) => d.deviceId === chosen)) sel.value = chosen;
}

async function refreshDevices() {
  const all = await navigator.mediaDevices.enumerateDevices();
  const inputs = all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
  const outputs = all.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'communications');
  const cable = inputs.find((d) => CABLE.test(d.label));
  fillSelect($('inputDevice'), inputs, prefs.input || cable?.deviceId || 'default');
  const headphones = outputs.find((d) => d.deviceId === 'default' && !CABLE.test(d.label)) || outputs.find((d) => !CABLE.test(d.label));
  fillSelect($('outputDevice'), outputs, prefs.output || headphones?.deviceId || 'default');
  renderRouting();
  if (!pipeline) startPreview();
}

function renderRouting() {
  const hint = $('routingHint');
  const input = selectedLabel($('inputDevice'));
  const output = selectedLabel($('outputDevice'));
  hint.classList.remove('warn');
  if (CABLE.test(output)) {
    hint.textContent = '“Play to” is the virtual cable, so you would hear nothing. Choose your headphones.';
    hint.classList.add('warn');
  } else if (CABLE.test(input)) {
    hint.textContent = `Listening to ${input}. Set your call app's speaker to it, and wear headphones.`;
  } else {
    hint.textContent = 'Listening to a microphone. To filter Zoom or Teams, send their sound through a virtual cable (see “Connect Zoom or Teams”).';
    hint.classList.add('warn');
  }
}

function stopPreview() {
  if (!preview) return;
  cancelAnimationFrame(preview.raf);
  for (const t of preview.stream.getTracks()) t.stop();
  preview.ctx.close().catch(() => {});
  preview = null;
  $('levelFill').style.width = '0';
}

async function openInput() {
  const id = $('inputDevice').value;
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: id && id !== 'default' ? { exact: id } : undefined,
      // Raw call audio: no echo cancellation or noise suppression on a cable.
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });
}

async function startPreview() {
  stopPreview();
  try {
    const stream = await openInput();
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    preview = { stream, ctx, raf: 0 };
    const tick = () => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const x of buf) sum += x * x;
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
      $('levelFill').style.width = `${Math.max(0, Math.min(100, ((db + 60) / 55) * 100))}%`;
      preview.raf = requestAnimationFrame(tick);
    };
    tick();
  } catch (e) {
    showError(`Could not open “${selectedLabel($('inputDevice'))}”: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Engine

function meta() {
  return { host: selectedLabel($('inputDevice')) || 'desktop app', startedAt: session?.startedAt || transcript[0]?.at || Date.now() };
}

function publish() {
  sawApp.sessionState({
    running: Boolean(pipeline),
    paused: Boolean(session?.paused),
    session,
    recent: transcript.slice(-3),
  });
}

function onEvent(ev) {
  sawApp.relay({ type: 'saw:event', event: ev });
  if (!session) return;
  switch (ev.kind) {
    case 'status':
      session.status = ev.status;
      session.paused = ev.status === 'paused';
      publish();
      break;
    case 'mood':
      session.mood = ev.value;
      session.moodLabel = ev.label;
      publish();
      break;
    case 'caption':
      if (ev.final) {
        const c = ev.caption;
        if (settings?.keepTranscript !== false) {
          transcript.push({ at: c.startedAt || Date.now(), id: c.id, speakerLabel: c.speakerLabel, original: c.original, polite: c.polite, heat: c.heat, temperature: c.temperature, source: c.source });
          if (transcript.length > 2000) transcript.splice(0, transcript.length - 2000);
        }
        session.lastCaption = { polite: c.polite, speakerLabel: c.speakerLabel };
        publish();
      }
      break;
    case 'notice':
      showNotice(ev.message);
      break;
    case 'fatal':
      stop('error', ev.message);
      return;
    default:
      return;
  }
  render();
}

async function start() {
  if (busy || pipeline) return;
  busy = true;
  showError('');
  render();
  try {
    settings = await loadSettings();
    if (!settings.deepgramApiKey) throw new Error('Add your Deepgram API key in Settings first. It powers the live transcription.');
    if (!preview) await startPreview();
    if (!preview) throw new Error('No audio input.');
    const outputId = $('outputDevice').value;
    const p = new Pipeline({
      stream: preview.stream.clone(), // the level meter keeps the original
      settings,
      monitorOriginal: true,
      host: {
        emit: onEvent,
        speakBrowser: speakWithChrome,
        stopBrowser: stopChromeSpeech,
        workletUrl: new URL('/extension/lib/pcm-worklet.js', location.href).href,
        sinkId: outputId && outputId !== 'default' ? outputId : '',
      },
    });
    await p.start();
    pipeline = p;
    transcript = [];
    session = {
      startedAt: Date.now(),
      status: 'listening',
      paused: false,
      mood: 0,
      moodLabel: 'Calm',
      host: selectedLabel($('inputDevice')),
      basicMode: !settings.anthropicApiKey,
      lastCaption: null,
    };
    publish();
    if (prefs.captions) await sawApp.showCaptions(true);
    sawApp.relay({ type: 'saw:session', session, prefs: overlayPrefs(settings), recent: [] });
  } catch (e) {
    showError(e.message);
  } finally {
    busy = false;
    render();
  }
}

async function stop(reason = 'user', message = '') {
  const p = pipeline;
  pipeline = null;
  if (p) await p.stop().catch(() => {});
  stopChromeSpeech();
  if (session) sawApp.relay({ type: 'saw:ended', reason, message });
  session = null;
  publish();
  if (reason === 'error' && message) showError(message);
  setTimeout(() => {
    if (!pipeline) sawApp.showCaptions(false);
  }, reason === 'error' ? 6500 : 1600);
  render();
}

function togglePause() {
  if (!pipeline) return;
  if (session?.paused) pipeline.resume();
  else pipeline.pause();
}

// ---------------------------------------------------------------------------
// Exports

async function exportTxt() {
  const m = meta();
  const r = await sawApp.saveFile(transcriptFilename(m.host, m.startedAt), formatTranscript(transcript, m));
  if (r?.ok) showNotice(`Saved to ${r.path}`, 5000);
}

async function exportOdt() {
  const m = meta();
  const bytes = buildOdt({
    title: 'Call notes · Smile & Wave',
    subtitle: `${m.host} · ${new Date(m.startedAt).toLocaleString()}`,
    notes: '',
    entries: transcript,
    includeOriginals: settings?.liveNotesOriginals,
  });
  const r = await sawApp.saveFile(odtFilename('desktop', m.startedAt), bytes);
  if (r?.ok) showNotice(`Saved to ${r.path}`, 5000);
}

// ---------------------------------------------------------------------------
// Rendering

function engineLine() {
  if (!settings) return '';
  const model = MODELS.find((m) => m.id === settings.model)?.label || settings.model;
  const voice = TTS_PROVIDERS.find((p) => p.id === settings.ttsProvider)?.label || settings.ttsProvider;
  const character = VOICE_CHARACTERS.find((c) => c.id === settings.voiceCharacter)?.label || '';
  const rewrite = settings.anthropicApiKey ? `Rewriting with ${model}` : 'Basic softening (no Claude key)';
  return settings.speak ? `${rewrite} · ${voice}, ${character.toLowerCase()}` : `${rewrite} · captions only`;
}

function render() {
  const running = Boolean(pipeline);
  const missing = settings ? missingKeys(settings) : [];
  $('setupBanner').hidden = !missing.includes('deepgram');
  if (missing.includes('deepgram')) {
    $('setupText').textContent = missing.includes('anthropic')
      ? 'Add a Deepgram key (live transcription) and a Claude key (rewriting) in Settings.'
      : 'Add a Deepgram key in Settings. It powers the live transcription.';
  }
  $('startBtn').hidden = running;
  $('startBtn').disabled = busy || missing.includes('deepgram');
  $('startLabel').textContent = busy ? 'Starting…' : 'Start';
  $('runningActions').hidden = !running;
  $('inputDevice').disabled = running;
  $('outputDevice').disabled = running;
  $('statusCard').hidden = !running;
  if (running && session) {
    const status = session.paused ? 'paused' : session.status;
    $('statusDot').className = `dot ${status === 'paused' ? 'paused' : status === 'reconnecting' ? 'warn' : 'live'}`;
    $('statusText').textContent = status === 'paused' ? 'Paused: you hear the call as-is' : status === 'reconnecting' ? 'Reconnecting…' : 'Listening';
    $('pauseBtn').textContent = session.paused ? 'Resume' : 'Pause';
    $('moodFill').style.width = `${Math.max(4, Math.min(100, (session.mood || 0) * 10))}%`;
    $('moodFill').style.background = band(session.mood || 0);
    $('moodLabel').textContent = session.moodLabel || 'Calm';
    const last = session.lastCaption;
    $('lastCaption').hidden = !last?.polite;
    if (last?.polite) $('lastCaption').textContent = `${last.speakerLabel}: “${last.polite}”`;
    $('engineLine').textContent = engineLine();
  }
  if (settings) {
    for (const b of $('tone').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === settings.softening));
    for (const b of $('character').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === settings.voiceCharacter));
    $('speak').checked = settings.speak;
    $('origVol').value = String(Math.round(settings.originalVolume * 100));
    $('origVolOut').textContent = `${Math.round(settings.originalVolume * 100)}%`;
  }
  $('captions').checked = prefs.captions;
  $('exportTxt').hidden = !transcript.length;
  $('exportOdt').hidden = !transcript.length;
}

// ---------------------------------------------------------------------------

function wire() {
  $('startBtn').addEventListener('click', start);
  $('stopBtn').addEventListener('click', () => stop('user'));
  $('pauseBtn').addEventListener('click', togglePause);
  $('openSettings').addEventListener('click', () => sawApp.openSettings());
  $('setupBtn').addEventListener('click', () => sawApp.openSettings());
  $('helpToggle').addEventListener('click', () => {
    $('routingHelp').hidden = !$('routingHelp').hidden;
  });
  $('inputDevice').addEventListener('change', async () => {
    await savePrefs({ input: $('inputDevice').value });
    renderRouting();
    startPreview();
  });
  $('outputDevice').addEventListener('change', async () => {
    await savePrefs({ output: $('outputDevice').value });
    renderRouting();
  });
  $('tone').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-value]');
    if (b) update({ softening: b.dataset.value });
  });
  $('character').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-value]');
    if (b) update({ voiceCharacter: b.dataset.value });
  });
  $('speak').addEventListener('change', (e) => update({ speak: e.target.checked }));
  $('captions').addEventListener('change', async (e) => {
    await savePrefs({ captions: e.target.checked });
    if (pipeline) sawApp.showCaptions(e.target.checked);
  });
  $('origVol').addEventListener('input', (e) => {
    $('origVolOut').textContent = `${e.target.value}%`;
  });
  $('origVol').addEventListener('change', (e) => update({ originalVolume: Number(e.target.value) / 100 }));
  $('exportTxt').addEventListener('click', exportTxt);
  $('exportOdt').addEventListener('click', exportOdt);
  navigator.mediaDevices.addEventListener('devicechange', () => refreshDevices());

  // Settings changed in the settings window (or by this window).
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    settings = normalizeSettings(changes.settings.newValue);
    pipeline?.updateSettings(settings);
    render();
  });

  sawApp.onCommand(({ type }) => {
    if (type === 'toggle') return pipeline ? stop('user') : start();
    if (type === 'stop') return stop('user');
    if (type === 'pause' && pipeline && !session?.paused) return pipeline.pause();
    if (type === 'resume' && pipeline && session?.paused) return pipeline.resume();
    return undefined;
  });

  // The settings window asks for the transcript through the main process.
  sawApp.onRequest(({ id, msg }) => {
    const m = meta();
    let value;
    switch (msg.type) {
      case 'export-transcript':
        value = { ok: true, count: transcript.length, text: formatTranscript(transcript, m), filename: transcriptFilename(m.host, m.startedAt) };
        break;
      case 'export-data':
        value = { ok: true, entries: transcript, notes: '', meta: m, includeOriginals: settings?.liveNotesOriginals };
        break;
      case 'clear-transcript':
        transcript = [];
        render();
        value = { ok: true };
        break;
      case 'get-state':
        value = { ok: true, session, missing: settings ? missingKeys(settings) : [], transcriptCount: transcript.length };
        break;
      default:
        value = { ok: false, error: 'Unknown request' };
    }
    sawApp.reply(id, value);
  });
}

async function init() {
  wire();
  info = await sawApp.info();
  for (const block of document.querySelectorAll('.help-os')) {
    block.hidden = ['darwin', 'win32', 'linux'].includes(info.platform) && block.dataset.os !== info.platform;
  }
  const stored = await chrome.storage.local.get(PREFS_KEY);
  prefs = { ...prefs, ...(stored[PREFS_KEY] || {}) };
  settings = await loadSettings();
  render();
  await unlockDeviceLabels();
  await refreshDevices();
  publish();
}

init();
