import { MODELS, TTS_PROVIDERS } from '../lib/constants.js';
import { loadSettings, missingKeys, saveSettings } from '../lib/settings.js';

const $ = (id) => document.getElementById(id);
let tab = null;
let session = null;
let settings = null;

function send(type, extra = {}) {
  return chrome.runtime.sendMessage({ target: 'background', type, ...extra });
}

function isCapturable(url = '') {
  return /^(https?|file):/i.test(url) && !/^https:\/\/chromewebstore\.google\.com/i.test(url) && !/^https:\/\/chrome\.google\.com\/webstore/i.test(url);
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function showError(message) {
  const box = $('errorBox');
  box.textContent = message || '';
  box.hidden = !message;
}

function explainCaptureError(message = '') {
  if (/not been invoked|activeTab/i.test(message)) return 'Click the Smile & Wave icon while you are on the call tab, then press Start.';
  if (/Chrome pages cannot be captured|cannot be captured/i.test(message)) return "This page can't be captured. Switch to the tab with your call.";
  if (/active stream/i.test(message)) return 'This tab is already being captured, perhaps by a recording or another extension.';
  return message || 'Chrome would not share this tab’s audio.';
}

function band(v) {
  if (v >= 7.5) return 'var(--hot)';
  if (v >= 5) return 'var(--heated)';
  if (v >= 2.5) return 'var(--tense)';
  return 'var(--calm)';
}

function setMood(value = 0, label = 'Calm') {
  $('moodFill').style.width = `${Math.max(4, Math.min(100, value * 10))}%`;
  $('moodFill').style.background = band(value);
  $('moodLabel').textContent = label;
}

function engineLine() {
  if (!settings) return '';
  const model = MODELS.find((m) => m.id === settings.model)?.label || settings.model;
  const voice = TTS_PROVIDERS.find((p) => p.id === settings.ttsProvider)?.label || settings.ttsProvider;
  const rewrite = settings.anthropicApiKey ? `Rewriting with ${model}` : 'Basic softening (no Claude key)';
  return settings.speak ? `${rewrite} · ${voice}` : `${rewrite} · captions only`;
}

function render() {
  const here = session && tab && session.tabId === tab.id;
  const elsewhere = session && !here;
  const missing = settings ? missingKeys(settings) : [];

  const needsSetup = missing.includes('deepgram');
  $('setupBanner').hidden = !needsSetup;
  if (needsSetup) {
    $('setupText').textContent = missing.includes('anthropic')
      ? 'Add a Deepgram key (live transcription) and a Claude key (rewriting) in Settings.'
      : 'Add a Deepgram key in Settings. It powers the live transcription.';
  }

  $('statusCard').hidden = !here;
  $('runningActions').hidden = !here;
  $('startBtn').hidden = Boolean(here);
  $('startBtn').disabled = needsSetup || !tab || !isCapturable(tab.url);
  $('startLabel').textContent = elsewhere ? 'Switch to this tab' : 'Start on this tab';

  $('otherTab').hidden = Boolean(here) || (!elsewhere && (!tab || isCapturable(tab.url)));
  if (elsewhere) $('otherTab').textContent = `Running on ${session.host || 'another tab'}. Starting here stops it there.`;
  else if (tab && !isCapturable(tab.url)) $('otherTab').textContent = 'Open the tab with your call, then click the icon again.';

  if (here) {
    const status = session.paused ? 'paused' : session.status;
    const dot = $('statusDot');
    dot.className = `dot ${status === 'paused' ? 'paused' : status === 'reconnecting' ? 'warn' : 'live'}`;
    $('statusText').textContent =
      status === 'paused' ? 'Paused: you hear the call as-is' : status === 'reconnecting' ? 'Reconnecting…' : `Listening on ${session.host || 'this tab'}`;
    $('pauseBtn').textContent = session.paused ? 'Resume' : 'Pause';
    setMood(session.mood, session.moodLabel);
    const last = session.lastCaption;
    $('lastCaption').hidden = !last?.polite;
    if (last?.polite) $('lastCaption').textContent = `${last.speakerLabel}: “${last.polite}”`;
    $('engineLine').textContent = engineLine();
  }

  if (settings) {
    for (const b of $('tone').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === settings.softening));
    $('speak').checked = settings.speak;
    $('origVol').value = String(Math.round(settings.originalVolume * 100));
    $('origVolOut').textContent = `${Math.round(settings.originalVolume * 100)}%`;
  }
}

async function refresh() {
  const [state, s] = await Promise.all([send('get-state').catch(() => null), loadSettings()]);
  settings = s;
  session = state?.session || null;
  $('exportBtn').hidden = !state?.transcriptCount;
  render();
}

function start() {
  if (!tab?.id) return;
  showError('');
  $('startBtn').disabled = true;
  // getMediaStreamId must run straight from the click, before any await.
  chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, async (streamId) => {
    const err = chrome.runtime.lastError;
    if (err || !streamId) {
      showError(explainCaptureError(err?.message));
      $('startBtn').disabled = false;
      return;
    }
    $('startLabel').textContent = 'Starting…';
    const r = await send('start', { tabId: tab.id, streamId, host: hostOf(tab.url) }).catch((e) => ({ ok: false, error: e.message }));
    if (!r?.ok) {
      showError(r?.error || 'Could not start.');
      if (r?.code === 'missing-keys') $('setupBanner').hidden = false;
    }
    await refresh();
  });
}

async function exportTranscript() {
  const r = await send('export-transcript');
  if (!r?.ok) return;
  const url = URL.createObjectURL(new Blob([r.text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = r.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function update(patch) {
  settings = await saveSettings(patch);
  render();
}

function wire() {
  $('startBtn').addEventListener('click', start);
  $('stopBtn').addEventListener('click', async () => {
    await send('stop');
    await refresh();
  });
  $('pauseBtn').addEventListener('click', async () => {
    await send(session?.paused ? 'resume' : 'pause');
    setTimeout(refresh, 150);
  });
  const openSettings = () => chrome.runtime.openOptionsPage();
  $('openSettings').addEventListener('click', openSettings);
  $('setupBtn').addEventListener('click', openSettings);
  $('exportBtn').addEventListener('click', exportTranscript);
  $('tone').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-value]');
    if (b) update({ softening: b.dataset.value });
  });
  $('speak').addEventListener('change', (e) => update({ speak: e.target.checked }));
  $('origVol').addEventListener('input', (e) => {
    $('origVolOut').textContent = `${e.target.value}%`;
  });
  $('origVol').addEventListener('change', (e) => update({ originalVolume: Number(e.target.value) / 100 }));

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.target !== 'ui') return undefined;
    if (msg.type === 'saw:state') {
      session = msg.session;
      if (msg.endedReason === 'error' && msg.message) showError(msg.message);
      refresh();
    } else if (msg.type === 'saw:event' && session) {
      const ev = msg.event;
      if (ev.kind === 'mood') {
        session.mood = ev.value;
        session.moodLabel = ev.label;
      } else if (ev.kind === 'status') {
        session.status = ev.status;
        session.paused = ev.status === 'paused';
      } else if (ev.kind === 'caption-final') {
        session.lastCaption = ev.caption;
        $('exportBtn').hidden = false;
      } else if (ev.kind === 'notice' && ev.level === 'error') {
        showError(ev.message);
      }
      render();
    }
    return undefined;
  });
}

async function init() {
  wire();
  // ?tab=<id> targets a specific tab (useful when the popup is opened in its own window).
  const forced = Number(new URLSearchParams(location.search).get('tab'));
  if (forced) tab = await chrome.tabs.get(forced).catch(() => null);
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await refresh();
}

init();
