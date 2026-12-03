// Main window of the desktop app: picks the audio devices, runs the same
// Pipeline as the Chrome extension, and feeds the floating captions window.

import { speakWithChrome, stopChromeSpeech } from '/extension/lib/chrome-tts.js';
import { MODELS, TTS_PROVIDERS, VOICE_CHARACTERS } from '/extension/lib/constants.js';
import { buildOdt, odtFilename } from '/extension/lib/odt.js';
import { Pipeline } from '/extension/lib/pipeline.js';
import { loadSettings, missingKeys, normalizeSettings, overlayPrefs, saveSettings } from '/extension/lib/settings.js';
import { formatTranscript, transcriptFilename } from '/extension/lib/transcript.js';
import { paintRanges } from '/extension/ui/controls.js';

const $ = (id) => document.getElementById(id);
const CABLE = /blackhole|cable output|vb-audio|virtual[ _-]?cable|loopback|soundflower|background music|voicemeeter|ishowu/i;
const PREFS_KEY = 'appDevices';

// The free virtual audio driver that carries the call app's sound to us, per OS.
const CABLE_HELP = {
  win32: {
    label: 'Download VB-CABLE',
    url: 'https://vb-audio.com/Cable/',
    todo: "Carries Zoom or Teams sound into Smile & Wave. Install VB-CABLE, restart your PC, then choose CABLE Input as the speaker in your call app.",
    speaker: 'CABLE Input',
  },
  darwin: {
    label: 'Download BlackHole',
    url: 'https://existential.audio/blackhole/',
    todo: 'Carries Zoom or Teams sound into Smile & Wave. Install BlackHole 2ch, then choose it as the speaker in your call app.',
    speaker: 'BlackHole 2ch',
  },
  linux: {
    command: 'pactl load-module module-null-sink sink_name=virtual_cable sink_properties=device.description=Virtual_Cable',
    todo: 'Carries the call app\'s sound into Smile & Wave. Copy the command, run it in a terminal, then choose Virtual_Cable as the speaker in your call app.',
    speaker: 'Virtual_Cable',
  },
};

let settings = null;
let info = { platform: '', shortcut: 'Alt+Shift+S', version: '' };
let prefs = { input: '', output: '', captions: true, setupHidden: false };
let pipeline = null;
let session = null;
let transcript = [];
let busy = false;
let preview = null;
let cableLabel = null; // the virtual cable's input label, once one is found
let timerId = 0;
let openStep = ''; // the setup step the user opened, if not the next one to do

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

function cableHelp() {
  return CABLE_HELP[info.platform] || CABLE_HELP.linux;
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
// Live waveform of the chosen input (grey while idle, green while filtering)

const wave = { levels: [], lastPush: 0, level: 0 };
const BAR = 2;
const GAP = 2;

function sizeWave() {
  const c = $('wave');
  const dpr = window.devicePixelRatio || 1;
  c.width = Math.round(c.clientWidth * dpr);
  c.height = Math.round(c.clientHeight * dpr);
  drawWave();
}

function pushLevel(level) {
  wave.level = level;
  $('wave').dataset.level = String(Math.round(level * 100));
  const now = performance.now();
  if (now - wave.lastPush < 45) return;
  wave.lastPush = now;
  wave.levels.push(level);
  if (wave.levels.length > 400) wave.levels.splice(0, wave.levels.length - 400);
  drawWave();
}

function drawWave() {
  const c = $('wave');
  const ctx = c.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = c.width;
  const h = c.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = getComputedStyle(c).color;
  const step = (BAR + GAP) * dpr;
  const count = Math.floor(w / step);
  const levels = wave.levels.slice(-count);
  const pad = count - levels.length;
  for (let i = 0; i < count; i++) {
    const v = i < pad ? 0 : levels[i - pad];
    const bh = Math.max(2 * dpr, v * (h - 4 * dpr));
    const x = w - (count - i) * step + GAP * dpr;
    ctx.beginPath();
    ctx.roundRect(x, (h - bh) / 2, BAR * dpr, bh, BAR * dpr);
    ctx.fill();
  }
}

// ---------------------------------------------------------------------------
// Devices and the input preview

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
  cableLabel = cable?.label || null;
  fillSelect($('inputDevice'), inputs, prefs.input || cable?.deviceId || 'default');
  const headphones = outputs.find((d) => d.deviceId === 'default' && !CABLE.test(d.label)) || outputs.find((d) => !CABLE.test(d.label));
  fillSelect($('outputDevice'), outputs, prefs.output || headphones?.deviceId || 'default');
  renderRouting();
  render();
  if (!pipeline) startPreview();
}

function renderRouting() {
  const hint = $('routingHint');
  const input = selectedLabel($('inputDevice'));
  const output = selectedLabel($('outputDevice'));
  hint.classList.remove('warn');
  if (CABLE.test(output)) {
    hint.textContent = 'Play to is the virtual cable, so you would hear nothing. Choose your headphones.';
    hint.classList.add('warn');
  } else if (CABLE.test(input)) {
    hint.textContent = `Set your call app's speaker to ${cableHelp().speaker}, and wear headphones.`;
  } else {
    hint.textContent = 'This is a microphone. To filter Zoom or Teams, listen to a virtual cable instead.';
    hint.classList.add('warn');
  }
  $('inputName').textContent = input;
}

function stopPreview() {
  if (!preview) return;
  cancelAnimationFrame(preview.raf);
  for (const t of preview.stream.getTracks()) t.stop();
  preview.ctx.close().catch(() => {});
  preview = null;
  pushLevel(0);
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
      const level = Math.max(0, Math.min(1, (db + 58) / 52));
      pushLevel(level ** 1.3);
      preview.raf = requestAnimationFrame(tick);
    };
    tick();
  } catch (e) {
    showError(`Could not open “${selectedLabel($('inputDevice'))}”: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Setup checklist (keys can be pasted right here)

function keyProblem(field, key) {
  if (!key) return 'Paste a key first.';
  if (/\s/.test(key)) return 'Keys have no spaces. Check that you copied all of it.';
  if (field === 'deepgramApiKey' && key.startsWith('sk-ant-')) return 'That is a Claude key. Paste it in the next step.';
  if (field === 'anthropicApiKey' && !key.startsWith('sk-ant-') && !settings?.anthropicBaseUrl) return 'Claude keys start with sk-ant-.';
  return '';
}

async function saveKey(form) {
  const input = form.querySelector('input');
  const error = form.parentElement.querySelector('.step-error');
  const key = input.value.trim();
  const problem = keyProblem(form.dataset.key, key);
  error.textContent = problem;
  error.hidden = !problem;
  if (problem) return;
  input.value = '';
  await update({ [form.dataset.key]: key });
}

function renderSetup() {
  if (!settings) return;
  const help = cableHelp();
  const steps = { stepDeepgram: Boolean(settings.deepgramApiKey), stepClaude: Boolean(settings.anthropicApiKey), stepCable: Boolean(cableLabel) };
  const next = Object.keys(steps).find((id) => !steps[id]);
  const open = openStep && !steps[openStep] ? openStep : next;
  for (const [id, done] of Object.entries(steps)) {
    $(id).classList.toggle('done', done);
    $(id).classList.toggle('open', id === open);
    $(id).querySelector('.step-head').setAttribute('aria-expanded', String(id === open));
  }
  const count = Object.values(steps).filter(Boolean).length;
  $('setupCount').textContent = `${count} of 3`;
  $('setupHide').hidden = !steps.stepDeepgram;
  $('setupCard').hidden = count === 3 || (steps.stepDeepgram && prefs.setupHidden);
  $('cableText').textContent = cableLabel ? `Found ${cableLabel}.` : help.todo;
  $('cableLink').hidden = !help.url;
  if (help.url) {
    $('cableLink').href = help.url;
    $('cableLinkLabel').textContent = help.label;
  }
  $('cableCopy').hidden = !help.command;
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
    if (!settings.deepgramApiKey) throw new Error('Add your Deepgram key first. It powers the live transcription.');
    if (!preview) await startPreview();
    if (!preview) throw new Error('No audio input.');
    const outputId = $('outputDevice').value;
    const p = new Pipeline({
      stream: preview.stream.clone(), // the waveform keeps the original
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
    clearInterval(timerId);
    timerId = setInterval(renderTimer, 1000);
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
  clearInterval(timerId);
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
  const voice = settings.ttsProvider === 'browser' ? 'System voice' : TTS_PROVIDERS.find((p) => p.id === settings.ttsProvider)?.label || settings.ttsProvider;
  const character = VOICE_CHARACTERS.find((c) => c.id === settings.voiceCharacter)?.label || '';
  const rewrite = settings.anthropicApiKey ? model : 'Basic softening, no Claude key';
  return settings.speak ? `${rewrite} · ${voice}, ${character.toLowerCase()}` : `${rewrite} · captions only`;
}

function renderTimer() {
  if (!session) return;
  const s = Math.max(0, Math.floor((Date.now() - session.startedAt) / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
  $('timer').textContent = `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
}

function shortcutKeys() {
  const keys = info.platform === 'darwin' ? ['⌥', '⇧', 'S'] : ['Alt', 'Shift', 'S'];
  return keys.map((k) => {
    const kbd = document.createElement('kbd');
    kbd.textContent = k;
    return kbd;
  });
}

function render() {
  const running = Boolean(pipeline);
  const missing = settings ? missingKeys(settings) : [];
  renderSetup();

  const status = !running ? (busy ? 'starting' : 'idle') : session?.paused ? 'paused' : session?.status || 'listening';
  $('stage').dataset.state = running ? (status === 'paused' ? 'paused' : 'running') : 'idle';
  $('statusDot').className = `dot ${status === 'paused' ? 'paused' : status === 'reconnecting' ? 'warn' : running ? 'live' : ''}`;
  $('statusText').textContent =
    { idle: 'Ready', starting: 'Starting…', paused: 'Paused', reconnecting: 'Reconnecting…' }[status] || 'Listening';
  $('timer').hidden = !running;
  $('inputName').hidden = running;
  $('moodBox').hidden = !running;
  $('startBtn').hidden = running;
  $('startBtn').disabled = busy || missing.includes('deepgram');
  $('startLabel').textContent = busy ? 'Starting…' : 'Start listening';
  $('runningActions').hidden = !running;
  $('inputDevice').disabled = running;
  $('outputDevice').disabled = running;
  if (running && session) {
    renderTimer();
    $('pauseBtn').textContent = session.paused ? 'Resume' : 'Pause';
    $('moodFill').style.width = `${Math.max(4, Math.min(100, (session.mood || 0) * 10))}%`;
    $('moodFill').style.background = band(session.mood || 0);
    $('moodLabel').textContent = session.moodLabel || 'Calm';
  }
  const last = running ? session?.lastCaption : null;
  $('lastBox').hidden = !last?.polite;
  if (last?.polite) {
    $('lastWho').textContent = last.speakerLabel || 'Speaker';
    $('lastCaption').textContent = last.polite;
  }
  $('engineLine').textContent = engineLine();
  if (settings) {
    for (const b of $('tone').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === settings.softening));
    for (const b of $('character').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === settings.voiceCharacter));
    $('speak').checked = settings.speak;
    $('origVol').value = String(Math.round(settings.originalVolume * 100));
    $('origVolOut').textContent = `${Math.round(settings.originalVolume * 100)}%`;
  }
  $('captions').checked = prefs.captions;
  $('exports').hidden = !transcript.length;
  paintRanges();
  drawWave(); // colour follows the state
}

// ---------------------------------------------------------------------------

function wire() {
  $('startBtn').addEventListener('click', start);
  $('stopBtn').addEventListener('click', () => stop('user'));
  $('pauseBtn').addEventListener('click', togglePause);
  $('openSettings').addEventListener('click', () => sawApp.openSettings());
  $('setupHide').addEventListener('click', async () => {
    await savePrefs({ setupHidden: true });
    render();
  });
  for (const step of document.querySelectorAll('.step')) {
    step.querySelector('.step-head').addEventListener('click', () => {
      if (step.classList.contains('done')) return;
      openStep = step.id;
      render();
      step.querySelector('input')?.focus();
    });
  }
  for (const form of document.querySelectorAll('.key-form')) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      saveKey(form);
    });
  }
  $('cableCopy').addEventListener('click', async () => {
    await navigator.clipboard.writeText(cableHelp().command || '').catch(() => {});
    $('cableCopy').textContent = 'Copied';
    setTimeout(() => ($('cableCopy').textContent = 'Copy command'), 1500);
  });
  $('helpToggle').addEventListener('click', () => {
    const open = $('routingHelp').hidden;
    $('routingHelp').hidden = !open;
    $('helpToggle').setAttribute('aria-expanded', String(open));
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
  new ResizeObserver(sizeWave).observe($('wave'));
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => drawWave());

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
  $('shortcutHint').replaceChildren(...shortcutKeys());
  $('version').textContent = info.version ? `v${info.version}` : '';
  const stored = await chrome.storage.local.get(PREFS_KEY);
  prefs = { ...prefs, ...(stored[PREFS_KEY] || {}) };
  settings = await loadSettings();
  render();
  await unlockDeviceLabels();
  await refreshDevices();
  publish();
}

init();
