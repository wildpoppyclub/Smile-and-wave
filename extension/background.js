// Service worker: owns the session lifecycle and relays messages between the
// popup, the offscreen document (where the audio pipeline runs) and the
// caption overlay in the call tab.

import { loadSettings, missingKeys, normalizeSettings, overlayPrefs, saveSettings, SETTINGS_KEY } from './lib/settings.js';
import { formatTranscript, transcriptFilename } from './lib/transcript.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const MAX_TRANSCRIPT = 2000;

// ---------------------------------------------------------------------------
// State (mirrored to chrome.storage.session so it survives worker restarts)

let session = null;
let transcript = [];
let lastMeta = null;
let stateReady = null;
let persistTimer = null;
let cachedSettings = null;

function loadState() {
  stateReady ??= chrome.storage.session.get(['session', 'transcript', 'lastMeta']).then((r) => {
    session = r.session || null;
    transcript = r.transcript || [];
    lastMeta = r.lastMeta || null;
  });
  return stateReady;
}

function persist(immediate = false) {
  clearTimeout(persistTimer);
  const write = () => chrome.storage.session.set({ session, transcript, lastMeta });
  if (immediate) return write();
  persistTimer = setTimeout(write, 400);
  return Promise.resolve();
}

async function settings() {
  cachedSettings ??= await loadSettings();
  return cachedSettings;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Offscreen document

async function offscreenExists() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return contexts.length > 0;
}

let creatingOffscreen = null;
async function ensureOffscreen() {
  if (await offscreenExists()) return;
  creatingOffscreen ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['USER_MEDIA'],
      justification: 'Captures the call tab audio, transcribes it and plays back the polite version.',
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  await creatingOffscreen;
}

async function closeOffscreen() {
  try {
    if (await offscreenExists()) await chrome.offscreen.closeDocument();
  } catch {
    /* already closed */
  }
}

async function toOffscreen(type, payload = {}, { retries = 20 } = {}) {
  for (let i = 0; ; i++) {
    try {
      return await chrome.runtime.sendMessage({ target: 'offscreen', type, ...payload });
    } catch (e) {
      const notReady = /Receiving end does not exist|Could not establish connection/i.test(e?.message || '');
      if (!notReady || i >= retries) throw e;
      await sleep(50);
    }
  }
}

// ---------------------------------------------------------------------------
// UI fan-out

function notifyTab(tabId, msg) {
  if (tabId == null) return;
  chrome.tabs.sendMessage(tabId, msg).catch(() => {});
}

function broadcast(msg) {
  chrome.runtime.sendMessage({ target: 'ui', ...msg }).catch(() => {});
}

function moodColor(mood) {
  if (mood >= 7.5) return '#dc2626';
  if (mood >= 5) return '#ea580c';
  if (mood >= 2.5) return '#d97706';
  return '#0d9488';
}

function updateBadge() {
  if (!session) {
    chrome.action.setBadgeText({ text: '' });
    return;
  }
  const text = session.paused ? 'II' : session.status === 'reconnecting' ? '…' : 'ON';
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: session.paused ? '#64748b' : moodColor(session.mood || 0) });
  chrome.action.setBadgeTextColor?.({ color: '#ffffff' });
}

async function flashBadgeError() {
  chrome.action.setBadgeText({ text: '!' });
  chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
  await sleep(2500);
  updateBadge();
}

async function injectOverlay(tabId, s) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content/overlay.js'] });
  } catch {
    // Restricted page (chrome://, Web Store) or no permission after navigation.
  }
  notifyTab(tabId, { type: 'saw:session', session, prefs: overlayPrefs(s), recent: recentCaptions() });
}

function recentCaptions() {
  return transcript.slice(-3);
}

// ---------------------------------------------------------------------------
// Session lifecycle

function friendlyStartError(message = '') {
  if (/NotAllowedError|Permission denied/i.test(message)) return 'Chrome blocked audio capture for this tab. Click the Smile & Wave icon on the call tab and press Start again.';
  if (/active stream/i.test(message)) return 'This tab is already being captured. Stop the other capture first.';
  return message || 'Could not start listening on this tab.';
}

async function startSession(tabId, streamId, pageHost = '') {
  await loadState();
  const s = await settings();
  if (!s.deepgramApiKey) {
    return { ok: false, code: 'missing-keys', error: 'Add your Deepgram API key in Settings first. It powers the live transcription.' };
  }
  if (session) await stopSession('switch');
  const tab = await chrome.tabs.get(tabId).catch(() => null);

  await ensureOffscreen();
  let resp;
  try {
    resp = await toOffscreen('start', { streamId, settings: s, tabId });
  } catch (e) {
    resp = { ok: false, error: e.message };
  }
  if (!resp?.ok) {
    await closeOffscreen();
    return { ok: false, error: friendlyStartError(resp?.error) };
  }

  session = {
    tabId,
    startedAt: Date.now(),
    status: 'listening',
    paused: false,
    mood: 0,
    moodLabel: 'Calm',
    host: hostOf(tab?.url) || pageHost,
    title: tab?.title || '',
    basicMode: !s.anthropicApiKey,
    lastCaption: null,
  };
  transcript = [];
  lastMeta = { host: session.host, startedAt: session.startedAt };
  await persist(true);
  await injectOverlay(tabId, s);
  updateBadge();
  broadcast({ type: 'saw:state', session });
  return { ok: true, session };
}

async function stopSession(reason = 'user', message = '') {
  await loadState();
  const old = session;
  session = null;
  await persist(true);
  try {
    await toOffscreen('stop', {}, { retries: 0 });
  } catch {
    /* offscreen already gone */
  }
  await closeOffscreen();
  try {
    chrome.tts.stop();
  } catch {
    /* ignore */
  }
  if (old) notifyTab(old.tabId, { type: 'saw:ended', reason, message });
  updateBadge();
  broadcast({ type: 'saw:state', session: null, endedReason: reason, message });
}

async function onPipelineEvent(event) {
  await loadState();
  if (!session) return;
  const s = await settings();
  switch (event.kind) {
    case 'status':
      session.status = event.status;
      session.paused = event.status === 'paused';
      if ('basicMode' in event) session.basicMode = event.basicMode;
      persist();
      updateBadge();
      broadcast({ type: 'saw:event', event });
      break;
    case 'mood':
      session.mood = event.value;
      session.moodLabel = event.label;
      persist();
      updateBadge();
      broadcast({ type: 'saw:event', event });
      break;
    case 'caption':
      if (event.final) {
        const c = event.caption;
        const entry = {
          at: c.startedAt || Date.now(),
          id: c.id,
          speakerLabel: c.speakerLabel,
          original: c.original,
          polite: c.polite,
          heat: c.heat,
          temperature: c.temperature,
          source: c.source,
        };
        session.lastCaption = { polite: c.polite, speakerLabel: c.speakerLabel, heat: c.heat };
        if (s.keepTranscript) {
          transcript.push(entry);
          if (transcript.length > MAX_TRANSCRIPT) transcript.splice(0, transcript.length - MAX_TRANSCRIPT);
        }
        persist();
        broadcast({ type: 'saw:event', event: { kind: 'caption-final', caption: session.lastCaption } });
      }
      break;
    case 'notice':
      broadcast({ type: 'saw:event', event });
      break;
    case 'fatal':
      notifyTab(session.tabId, { type: 'saw:event', event: { kind: 'notice', level: 'error', message: event.message } });
      await stopSession('error', event.message);
      return;
    case 'ended':
      await stopSession('ended', 'The tab stopped sharing audio.');
      return;
    default:
      break;
  }
  notifyTab(session.tabId, { type: 'saw:event', event });
}

// ---------------------------------------------------------------------------
// Chrome's built-in TTS (the offscreen document cannot call chrome.tts itself)

function speak(msg) {
  const reply = (eventType, errorMessage) =>
    toOffscreen('tts-event', { id: msg.id, eventType, errorMessage }, { retries: 0 }).catch(() => {});
  const opts = {
    enqueue: true,
    rate: Math.min(2, Math.max(0.5, msg.rate ?? 1)),
    pitch: Math.min(1.5, Math.max(0.5, msg.pitch ?? 1)),
    onEvent: (ev) => {
      if (['end', 'interrupted', 'cancelled', 'error'].includes(ev.type)) reply(ev.type, ev.errorMessage);
    },
  };
  if (msg.voiceName) opts.voiceName = msg.voiceName;
  if (msg.lang) opts.lang = msg.lang;
  try {
    chrome.tts.speak(msg.text, opts, () => {
      if (chrome.runtime.lastError) reply('error', chrome.runtime.lastError.message);
    });
  } catch (e) {
    reply('error', e.message);
  }
}

// ---------------------------------------------------------------------------
// Message router

async function getState() {
  await loadState();
  if (session && !(await offscreenExists())) {
    session = null; // the offscreen document went away without telling us
    await persist(true);
    updateBadge();
  }
  const s = await settings();
  return {
    ok: true,
    session,
    missing: missingKeys(s),
    transcriptCount: transcript.length,
    quick: {
      speak: s.speak,
      originalVolume: s.originalVolume,
      softening: s.softening,
      model: s.model,
      ttsProvider: s.ttsProvider,
    },
  };
}

async function handle(msg, sender) {
  switch (msg.type) {
    case 'start':
      return startSession(msg.tabId, msg.streamId, typeof msg.host === 'string' ? msg.host.slice(0, 200) : '');
    case 'stop':
      await stopSession('user');
      return { ok: true };
    case 'pause':
    case 'resume':
      await loadState();
      if (!session) return { ok: false, error: 'Not running.' };
      return toOffscreen(msg.type, {}, { retries: 2 });
    case 'get-state':
      return getState();
    case 'export-transcript': {
      await loadState();
      const meta = lastMeta || {};
      return { ok: true, count: transcript.length, text: formatTranscript(transcript, meta), filename: transcriptFilename(meta.host, meta.startedAt) };
    }
    case 'clear-transcript':
      transcript = [];
      await persist(true);
      return { ok: true };
    case 'pipeline-event':
      await onPipelineEvent(msg.event);
      return { ok: true };
    case 'tts-speak':
      speak(msg);
      return { ok: true };
    case 'tts-stop':
      chrome.tts.stop();
      return { ok: true };
    case 'overlay-hello': {
      await loadState();
      const active = Boolean(session && sender.tab && sender.tab.id === session.tabId);
      if (!active) return { active: false };
      return { active: true, session, prefs: overlayPrefs(await settings()), recent: recentCaptions() };
    }
    case 'overlay-get-pos': {
      const { overlayPos } = await chrome.storage.local.get('overlayPos');
      return { ok: true, pos: overlayPos || null };
    }
    case 'save-overlay-pos':
      if (msg.pos && Number.isFinite(msg.pos.x) && Number.isFinite(msg.pos.y)) {
        await chrome.storage.local.set({ overlayPos: { x: msg.pos.x, y: msg.pos.y } });
      }
      return { ok: true };
    case 'set-caption-size':
      cachedSettings = await saveSettings({ captionSize: msg.captionSize });
      return { ok: true };
    case 'open-options':
      await chrome.runtime.openOptionsPage();
      return { ok: true };
    default:
      return { ok: false, error: `Unknown message ${msg.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'background') return undefined;
  handle(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, error: e?.message || String(e) }));
  return true;
});

// ---------------------------------------------------------------------------
// Browser events

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'toggle-filter' || !tab?.id) return;
  // Ask for the stream id straight away, while the shortcut's activeTab grant is fresh.
  chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, async (streamId) => {
    const err = chrome.runtime.lastError;
    await loadState();
    if (session && session.tabId === tab.id) {
      await stopSession('user');
      return;
    }
    if (err || !streamId) {
      flashBadgeError();
      return;
    }
    const r = await startSession(tab.id, streamId);
    if (!r.ok) {
      flashBadgeError();
      if (r.code === 'missing-keys') chrome.runtime.openOptionsPage();
    }
  });
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await loadState();
  if (session?.tabId === tabId) await stopSession('tab-closed');
});

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete') return;
  await loadState();
  if (session?.tabId !== tabId) return;
  if (tab?.url) session.host = hostOf(tab.url);
  persist();
  await injectOverlay(tabId, await settings());
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes[SETTINGS_KEY]) return;
  cachedSettings = normalizeSettings(changes[SETTINGS_KEY].newValue);
  await loadState();
  if (!session) return;
  toOffscreen('settings', { settings: cachedSettings }, { retries: 0 }).catch(() => {});
  notifyTab(session.tabId, { type: 'saw:prefs', prefs: overlayPrefs(cachedSettings) });
});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') chrome.runtime.openOptionsPage();
});

// Keep API keys out of reach of content scripts: only extension pages and this
// worker may read extension storage. The overlay gets what it needs by message.
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {});

chrome.runtime.onStartup.addListener(async () => {
  // A browser restart ends any capture; clear leftovers.
  await chrome.storage.session.remove('session');
  chrome.action.setBadgeText({ text: '' });
});
