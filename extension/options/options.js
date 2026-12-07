import { listChromeVoices, speakWithChrome, stopChromeSpeech } from '../lib/chrome-tts.js';
import {
  DEEPGRAM_VOICES,
  DEFAULT_BASE_URLS,
  ELEVENLABS_MODELS,
  MODELS,
  OUTPUT_LANGUAGES,
  PERSPECTIVES,
  SOFTENING_LEVELS,
  STT_LANGUAGES,
  TTS_PROVIDERS,
  VOICE_CHARACTERS,
} from '../lib/constants.js';
import { Pipeline } from '../lib/pipeline.js';
import { moodLabel } from '../lib/pipeline-utils.js';
import { buildSystemPrompt } from '../lib/prompt.js';
import { classifyError, Rewriter } from '../lib/rewriter.js';
import { SentenceStream } from '../lib/sentences.js';
import { loadSettings, normalizeSettings, saveSettings } from '../lib/settings.js';
import { soften } from '../lib/softener.js';
import { SpeechQueue } from '../lib/tts.js';
import { createVoiceChain } from '../lib/voice-tone.js';
import { rankVoices } from '../lib/voice-rank.js';
import { paintRanges } from '../ui/controls.js';

const $ = (id) => document.getElementById(id);
// The desktop app reuses this page; its voices are the system's, not Chrome's.
const APP = Boolean(window.__sawAppMode);
let settings = null;
let saveTimer = null;
let pendingPatch = {};
let audioCtx = null;
let previewQueue = null;
let previewChain = null;
let micPipeline = null;
let seq = 0;

// ---------------------------------------------------------------------------
// Rendering

function option(value, label) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  return o;
}

function fillSelect(id, items) {
  const sel = $(id);
  sel.replaceChildren(...items.map((i) => option(i.id, i.label)));
}

function choiceCards(containerId, name, items) {
  $(containerId).replaceChildren(
    ...items.map((item) => {
      const label = document.createElement('label');
      label.className = 'choice';
      label.innerHTML = `<input type="radio" name="${name}" value="${item.id}" data-setting="${name}"><strong></strong><small></small>`;
      label.querySelector('strong').textContent = item.label;
      label.querySelector('small').textContent = item.note || '';
      return label;
    }),
  );
}

function formatOutput(key, value) {
  switch (key) {
    case 'speechRate':
      return `${Number(value).toFixed(2)}×`;
    case 'maxBacklogSec':
      return `${value} s`;
    case 'originalVolume':
      return Number(value) > 0 ? `${Math.round(value * 100)}%` : 'Off';
    case 'endpointingMs':
      return `${value} ms`;
    case 'captionSize':
      return `${value}px`;
    case 'captionCount':
      return String(value);
    default:
      return String(value);
  }
}

function renderValues() {
  for (const node of document.querySelectorAll('[data-setting]')) {
    const key = node.dataset.setting;
    const value = settings[key];
    if (node.classList.contains('segmented')) {
      for (const b of node.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === value));
    } else if (node.type === 'checkbox') {
      node.checked = Boolean(value);
    } else if (node.type === 'radio') {
      node.checked = node.value === value;
    } else if (node.type === 'range') {
      const scale = Number(node.dataset.scale || 1);
      node.value = String(value * scale);
    } else if (document.activeElement !== node) {
      node.value = value ?? '';
    }
  }
  for (const out of document.querySelectorAll('output[data-for]')) {
    out.textContent = formatOutput(out.dataset.for, settings[out.dataset.for]);
  }
  for (const block of document.querySelectorAll('[data-provider]')) block.hidden = block.dataset.provider !== settings.ttsProvider;
  $('ttsProviderNote').textContent = TTS_PROVIDERS.find((p) => p.id === settings.ttsProvider)?.note || '';
  $('softeningNote').textContent = SOFTENING_LEVELS.find((l) => l.id === settings.softening)?.note || '';
  $('characterNote').textContent = VOICE_CHARACTERS.find((c) => c.id === settings.voiceCharacter)?.note || '';
  $('mapModelNote').textContent = MAP_MODELS.find((m) => m.id === settings.mapModel)?.note || '';
  $('mapKeyNote').hidden = !settings.enterpriseMap || Boolean(settings.anthropicApiKey);
  previewChain?.setCharacter(settings.voiceCharacter);
  paintRanges();
}

// The map step reads a whole stretch of the call at once, so Sonnet is the default here.
const MAP_MODELS = [
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (default)', note: 'A good sketch at a moderate cost.' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: 'The cheapest by far. A rougher sketch.' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'The most thorough sketch, and the most expensive.' },
].filter((m) => MODELS.some((x) => x.id === m.id));

async function openMap() {
  if (APP) {
    await window.sawApp?.openMap?.();
    return;
  }
  const r = await chrome.runtime.sendMessage({ target: 'background', type: 'open-map' }).catch((e) => ({ ok: false, error: e.message }));
  if (!r?.ok) toast(r?.error || 'Could not open the map');
}

// Highlight the sidebar link of the section being read.
function trackSections() {
  const links = new Map([...document.querySelectorAll('.nav a[href^="#"]')].map((a) => [a.getAttribute('href').slice(1), a]));
  const visible = new Set();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) visible.add(e.target.id);
        else visible.delete(e.target.id);
      }
      const current = [...links.keys()].find((id) => visible.has(id));
      for (const [id, a] of links) a.setAttribute('aria-current', String(id === current));
    },
    { root: $('content'), rootMargin: '0px 0px -55% 0px' },
  );
  for (const id of links.keys()) {
    const section = document.getElementById(id);
    if (section) observer.observe(section);
  }
}

function toast(text = 'Saved') {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    t.hidden = true;
  }, 1400);
}

// Saves run one at a time: saveSettings reads, merges and writes, so two
// overlapping saves could otherwise undo each other.
let saveChain = Promise.resolve();

function persist(patch) {
  saveChain = saveChain
    .then(() => saveSettings(patch))
    .then((next) => {
      settings = { ...next, ...pendingPatch }; // keep edits made while saving
      return next;
    });
  return saveChain;
}

function queueSave(patch) {
  Object.assign(pendingPatch, patch);
  Object.assign(settings, patch);
  renderValues();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const p = pendingPatch;
    pendingPatch = {};
    await persist(p);
    renderValues();
    toast();
  }, 350);
}

function readControl(node) {
  const key = node.dataset.setting;
  if (node.type === 'checkbox') return { [key]: node.checked };
  if (node.type === 'range') return { [key]: Number(node.value) / Number(node.dataset.scale || 1) };
  return { [key]: node.value };
}

function bindControls() {
  document.addEventListener('input', (e) => {
    const node = e.target.closest('[data-setting]');
    if (!node || node.classList.contains('segmented')) return;
    if (node.type === 'range') {
      const patch = readControl(node);
      const out = document.querySelector(`output[data-for="${node.dataset.setting}"]`);
      if (out) out.textContent = formatOutput(node.dataset.setting, Object.values(patch)[0]);
      return;
    }
    if (node.type === 'text' || node.type === 'password' || node.type === 'url' || node.tagName === 'TEXTAREA') queueSave(readControl(node));
  });
  document.addEventListener('change', (e) => {
    const node = e.target.closest('[data-setting]');
    if (!node || node.classList.contains('segmented')) return;
    queueSave(readControl(node));
  });
  for (const seg of document.querySelectorAll('.segmented[data-setting]')) {
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-value]');
      if (b) queueSave({ [seg.dataset.setting]: b.dataset.value });
    });
  }
  for (const btn of document.querySelectorAll('.reveal-key')) {
    btn.addEventListener('click', () => {
      const input = $(btn.dataset.for);
      input.type = input.type === 'password' ? 'text' : 'password';
      btn.textContent = input.type === 'password' ? 'Show' : 'Hide';
    });
  }
}

// ---------------------------------------------------------------------------
// Key tests

function status(id, text, kind = '') {
  const el = $(id);
  el.textContent = text;
  el.className = `key-status ${kind}`;
}

async function flushSave() {
  clearTimeout(saveTimer);
  if (Object.keys(pendingPatch).length) {
    const p = pendingPatch;
    pendingPatch = {};
    persist(p);
  }
  await saveChain;
}

async function testDeepgram() {
  await flushSave();
  if (!settings.deepgramApiKey) return status('deepgramStatus', 'Paste a key first.', 'bad');
  status('deepgramStatus', 'Checking…');
  try {
    const base = (settings.deepgramBaseUrl || DEFAULT_BASE_URLS.deepgram).replace(/\/+$/, '').replace(/^ws(s?):/, 'http$1:');
    const res = await fetch(`${base}/v1/projects`, { headers: { Authorization: `Token ${settings.deepgramApiKey}` } });
    if (res.ok) status('deepgramStatus', '✓ Key works.', 'ok');
    else if (res.status === 401 || res.status === 403) status('deepgramStatus', 'Deepgram rejected this key.', 'bad');
    else status('deepgramStatus', `Deepgram answered with HTTP ${res.status}.`, 'bad');
  } catch (e) {
    status('deepgramStatus', `Could not reach Deepgram: ${e.message}`, 'bad');
  }
}

function makeRewriter() {
  return new Rewriter({
    apiKey: settings.anthropicApiKey,
    baseURL: settings.anthropicBaseUrl,
    model: settings.model,
    systemPrompt: buildSystemPrompt(settings),
  });
}

async function testClaude() {
  await flushSave();
  if (!settings.anthropicApiKey) return status('claudeStatus', 'Paste a key first.', 'bad');
  status('claudeStatus', 'Asking Claude to rewrite a test line…');
  try {
    const r = await makeRewriter().rewrite({ text: 'This is taking way too damn long, sort it out today.', speakerLabel: 'Speaker 1' });
    if (r.refusal) status('claudeStatus', 'Claude declined the test line. The key works.', 'ok');
    else status('claudeStatus', `✓ Works (${r.model}, first words after ${r.firstTokenMs ?? r.totalMs} ms): “${r.text}”`, 'ok');
  } catch (e) {
    status('claudeStatus', classifyError(e).message || e.message, 'bad');
  }
}

async function fetchElevenVoices() {
  const base = (settings.elevenlabsBaseUrl || DEFAULT_BASE_URLS.elevenlabs).replace(/\/+$/, '');
  const res = await fetch(`${base}/v1/voices`, { headers: { 'xi-api-key': settings.elevenlabsApiKey } });
  if (!res.ok) throw new Error(res.status === 401 ? 'ElevenLabs rejected this key.' : `ElevenLabs answered with HTTP ${res.status}.`);
  const data = await res.json();
  return rankVoices(data.voices || []);
}

async function loadElevenVoices({ quiet = false } = {}) {
  await flushSave();
  if (!settings.elevenlabsApiKey) {
    if (!quiet) status('elevenStatus', 'Paste a key first.', 'bad');
    return;
  }
  try {
    const voices = await fetchElevenVoices();
    const sel = $('elevenVoiceSelect');
    sel.replaceChildren(option('', voices.length ? 'Choose a voice' : 'No voices found'), ...voices.map((v) => option(v.id, v.label)));
    // No voice picked yet: take the calmest one.
    if (!settings.elevenlabsVoiceId && voices.length) {
      queueSave({ elevenlabsVoiceId: voices[0].id });
    }
    sel.value = voices.some((v) => v.id === settings.elevenlabsVoiceId) ? settings.elevenlabsVoiceId : '';
    if (!quiet) status('elevenStatus', `✓ Key works. ${voices.length} voices available; the calmest is selected.`, 'ok');
  } catch (e) {
    if (!quiet) status('elevenStatus', e.message, 'bad');
  }
}

// ---------------------------------------------------------------------------
// Voice preview + "Try it"

function ensureAudio() {
  if (!audioCtx) audioCtx = new AudioContext({ latencyHint: 'interactive' });
  audioCtx.resume();
  return audioCtx;
}

function newPreviewQueue() {
  const ctx = ensureAudio();
  previewQueue?.clear();
  previewChain ??= createVoiceChain(ctx, ctx.destination, settings.voiceCharacter);
  previewChain.setCharacter(settings.voiceCharacter);
  previewQueue = new SpeechQueue({
    ctx,
    output: previewChain.input,
    settings: { ...settings, speak: true },
    speakBrowser: speakWithChrome,
    stopBrowser: stopChromeSpeech,
    onWarn: (m) => setMeta([m]),
  });
  return previewQueue;
}

function heatColor(v) {
  if (v >= 7.5) return 'var(--hot)';
  if (v >= 5) return 'var(--heated)';
  if (v >= 2.5) return 'var(--tense)';
  return 'var(--calm)';
}

function setMeta(items, heat) {
  const meta = $('tryMeta');
  meta.replaceChildren();
  if (Number.isFinite(heat)) {
    const chip = document.createElement('span');
    chip.className = 'chip heat';
    chip.style.background = heatColor(heat);
    chip.textContent = `Hostility ${heat}/10 · ${moodLabel(heat)}`;
    meta.append(chip);
  }
  for (const text of items) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = text;
    meta.append(chip);
  }
}

async function tryRewrite() {
  await flushSave();
  const text = $('tryText').value.trim();
  if (!text) return;
  const result = $('tryResult');
  const queue = newPreviewQueue();
  const id = ++seq;
  queue.open(id, { speaker: 0 });
  const sentences = new SentenceStream((s) => queue.push(id, s));
  result.classList.remove('empty');
  result.textContent = '…';
  setMeta([]);
  $('tryBtn').disabled = true;
  try {
    if (!settings.anthropicApiKey) {
      const r = soften(text);
      result.textContent = r.text;
      sentences.push(r.text);
      setMeta(['Basic softening (no Claude key)'], r.heat);
      return;
    }
    let heat = null;
    const r = await makeRewriter().rewrite({
      text,
      speakerLabel: 'Speaker 1',
      onHeat: (h) => {
        heat = h;
        setMeta(['Rewriting…'], h);
      },
      onText: (delta, snapshot) => {
        result.textContent = snapshot;
        sentences.push(delta);
      },
    });
    if (r.refusal || !r.text) {
      const fb = soften(text);
      result.textContent = fb.text;
      sentences.push(fb.text);
      setMeta(['Claude declined; basic softening used'], fb.heat);
      return;
    }
    result.textContent = r.text;
    setMeta([r.model, `first words ${r.firstTokenMs ?? '?'} ms`, `done ${r.totalMs} ms`], r.heat ?? heat);
  } catch (e) {
    const fb = soften(text);
    result.textContent = fb.text;
    sentences.push(fb.text);
    setMeta([classifyError(e).message || e.message], fb.heat);
  } finally {
    sentences.end();
    queue.close(id);
    $('tryBtn').disabled = false;
  }
}

async function previewVoice() {
  await flushSave();
  const queue = newPreviewQueue();
  const id = ++seq;
  queue.open(id, { speaker: 0 });
  queue.push(id, "Thanks for your patience. I'd really appreciate it if we could get the revised invoice by Friday.");
  queue.close(id);
}

// ---------------------------------------------------------------------------
// Microphone test: the full call pipeline on your own voice

function micLine(caption) {
  const log = $('micLog');
  let line = log.querySelector(`[data-id="${caption.id}"]`);
  if (!line) {
    line = document.createElement('div');
    line.className = 'mic-line';
    line.dataset.id = caption.id;
    line.innerHTML = '<span class="polite"></span><small></small>';
    log.prepend(line);
  }
  line.querySelector('.polite').textContent = caption.polite || 'Rewriting…';
  const heat = Number.isFinite(caption.heat) ? ` · hostility ${caption.heat}/10` : '';
  line.querySelector('small').textContent = `You said: ${caption.original}${heat}`;
}

async function toggleMic() {
  if (micPipeline) {
    const p = micPipeline;
    micPipeline = null;
    await p.stop();
    $('micBtn').textContent = 'Test with my microphone';
    return;
  }
  await flushSave();
  if (!settings.deepgramApiKey) {
    setMeta(['Add a Deepgram key above first']);
    return;
  }
  $('micBtn').disabled = true;
  const log = $('micLog');
  log.hidden = false;
  log.replaceChildren();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const p = new Pipeline({
      stream,
      settings: { ...settings, diarize: false },
      monitorOriginal: false,
      halfDuplex: true,
      host: {
        emit: (ev) => {
          if (ev.kind === 'caption') micLine(ev.caption);
          else if (ev.kind === 'notice' || ev.kind === 'fatal') setMeta([ev.message]);
          else if (ev.kind === 'status' && ev.status === 'listening') setMeta(['Listening to your microphone. Say something rude!']);
        },
        speakBrowser: speakWithChrome,
        stopBrowser: stopChromeSpeech,
        workletUrl: chrome.runtime.getURL('lib/pcm-worklet.js'),
      },
    });
    await p.start();
    micPipeline = p;
    $('micBtn').textContent = 'Stop microphone test';
  } catch (e) {
    for (const t of stream?.getTracks() || []) t.stop();
    setMeta([e.name === 'NotAllowedError' ? 'Microphone access was blocked.' : e.message]);
  } finally {
    $('micBtn').disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Transcript

async function exportTranscript() {
  const r = await chrome.runtime.sendMessage({ target: 'background', type: 'export-transcript' });
  if (!r?.ok) return;
  if (!r.count) {
    toast('No transcript yet');
    return;
  }
  const url = URL.createObjectURL(new Blob([r.text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = r.filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------------------------------------------------------------------------
// Live notes: Google connection and microphone permission

async function renderGoogle() {
  const r = await chrome.runtime.sendMessage({ target: 'background', type: 'google-status' }).catch(() => null);
  if (!r) return;
  $('redirectUrl').textContent = r.redirectUrl;
  const row = document.querySelector('.google-row');
  row.classList.toggle('ok', r.connected);
  $('googleState').textContent = r.connected ? `Connected as ${r.email || 'your Google account'}` : 'Google account not connected';
  $('googleHint').textContent = r.connected
    ? 'Start a live doc from the popup during a call, or turn on automatic docs below.'
    : r.configured
      ? 'Connect the Google account whose Drive should hold the call docs.'
      : 'Do the one-time setup below, paste the client ID, then connect.';
  $('googleConnect').hidden = r.connected;
  $('googleDisconnect').hidden = !r.connected;
  $('googleConnect').disabled = !r.configured;
  if (!r.configured) $('googleSetup').open = true;
}

async function connectGoogle() {
  await flushSave();
  $('googleConnect').disabled = true;
  $('googleHint').textContent = 'Waiting for Google…';
  const r = await chrome.runtime.sendMessage({ target: 'background', type: 'google-connect' }).catch((e) => ({ ok: false, error: e.message }));
  if (!r?.ok) toast(r?.error || 'Google sign-in failed');
  await renderGoogle();
}

async function renderMic() {
  try {
    const p = await navigator.permissions.query({ name: 'microphone' });
    $('micState').textContent = p.state === 'granted' ? '✓ Microphone allowed' : p.state === 'denied' ? 'Microphone blocked in Chrome site settings' : 'Not allowed yet';
    $('allowMic').hidden = p.state === 'granted';
  } catch {
    $('micState').textContent = '';
  }
}

async function allowMic() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of stream.getTracks()) t.stop();
  } catch (e) {
    $('micState').textContent = e.name === 'NotAllowedError' ? 'Microphone access was blocked.' : e.message;
    return;
  }
  await renderMic();
}

// ---------------------------------------------------------------------------

async function init() {
  settings = await loadSettings();
  choiceCards('modelChoices', 'model', MODELS);
  choiceCards('perspectiveChoices', 'perspective', PERSPECTIVES);
  fillSelect('outputLanguage', OUTPUT_LANGUAGES);
  fillSelect('ttsProvider', APP ? TTS_PROVIDERS.map((p) => (p.id === 'browser' ? { ...p, label: 'System voices' } : p)) : TTS_PROVIDERS);
  fillSelect('sttLanguage', STT_LANGUAGES);
  fillSelect('mapModel', MAP_MODELS);
  fillSelect('elevenlabsModel', ELEVENLABS_MODELS);
  fillSelect(
    'deepgramVoice',
    DEEPGRAM_VOICES.map((v) => ({ id: v, label: v.replace(/^aura-2-|-en$/g, '').replace(/^./, (c) => c.toUpperCase()) })),
  );
  const voices = await listChromeVoices();
  fillSelect('browserVoice', [
    { id: '', label: APP ? 'System default' : 'Chrome default' },
    ...voices.map((v) => ({ id: v.voiceName, label: `${v.voiceName}${v.lang ? ` (${v.lang})` : ''}${v.remote ? ' · online' : ''}` })),
  ]);

  renderValues();
  bindControls();

  $('testDeepgram').addEventListener('click', testDeepgram);
  $('testClaude').addEventListener('click', testClaude);
  $('testEleven').addEventListener('click', () => loadElevenVoices());
  $('loadEleven').addEventListener('click', () => loadElevenVoices());
  $('elevenVoiceSelect').addEventListener('change', (e) => {
    if (e.target.value) queueSave({ elevenlabsVoiceId: e.target.value });
  });
  // Saving an ElevenLabs key switches the voice over to it and picks a calm voice.
  let elevenKeyLoaded = settings.elevenlabsApiKey;
  $('elevenlabsApiKey').addEventListener('change', async () => {
    const key = $('elevenlabsApiKey').value.trim();
    if (!key || key === elevenKeyLoaded) return;
    elevenKeyLoaded = key;
    if (settings.ttsProvider === 'browser') {
      queueSave({ ttsProvider: 'elevenlabs', speak: true });
      toast('Voice switched to ElevenLabs');
    }
    await flushSave();
    await loadElevenVoices();
  });
  $('tryBtn').addEventListener('click', tryRewrite);
  $('openMap').addEventListener('click', openMap);
  $('micBtn').addEventListener('click', toggleMic);
  $('previewVoice').addEventListener('click', previewVoice);
  $('exportTranscript').addEventListener('click', exportTranscript);
  $('clearTranscript').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ target: 'background', type: 'clear-transcript' });
    toast('Transcript cleared');
  });
  $('shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  trackSections();
  $('googleConnect').addEventListener('click', connectGoogle);
  $('googleDisconnect').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ target: 'background', type: 'google-disconnect' });
    await renderGoogle();
  });
  $('copyRedirect').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('redirectUrl').textContent).catch(() => {});
    toast('Copied');
  });
  $('allowMic').addEventListener('click', allowMic);
  $('googleClientId').addEventListener('change', () => setTimeout(renderGoogle, 500));
  renderGoogle();
  renderMic();

  if (settings.ttsProvider === 'elevenlabs' && settings.elevenlabsApiKey) loadElevenVoices({ quiet: true });

  // Settings changed elsewhere (popup, overlay, or our own save): apply them now,
  // keeping any edits on this page that are still waiting to be saved.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    settings = { ...normalizeSettings(changes.settings.newValue), ...pendingPatch };
    renderValues();
  });
}

init();
