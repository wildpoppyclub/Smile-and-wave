// Service worker: owns the session lifecycle and relays messages between the
// popup, the offscreen document (where the audio pipeline runs) and the
// caption overlay in the call tab.

import { MAP_ASKS_KEY, MAP_KEY, MAP_LIVE_KEY, normalizeMap } from './lib/enterprise-map.js';
import { docIdFromLink, docUrl, GoogleDocsClient, ROLES } from './lib/gdocs.js';
import { createWorkspace, mirrorSharing } from './lib/workspace-share.js';
import { getAccessToken, googleStatus, redirectUrl, signIn, signOut } from './lib/google-auth.js';
import { loadSettings, missingKeys, normalizeSettings, overlayPrefs, saveSettings, SETTINGS_KEY } from './lib/settings.js';
import { formatTranscript, transcriptFilename } from './lib/transcript.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const MAP_PATH = 'map/map.html';
const MAX_TRANSCRIPT = 2000;

// ---------------------------------------------------------------------------
// State (mirrored to chrome.storage.session so it survives worker restarts)

let session = null;
let transcript = [];
let lastMeta = null;
let lastDoc = null; // most recent live doc, kept after the call for sharing/opening
let lastNotes = ''; // latest AI notes text, for the .odt export
let stateReady = null;
let persistTimer = null;
let cachedSettings = null;
let stopping = null; // the previous call's offscreen document finishing its last updates

function loadState() {
  stateReady ??= chrome.storage.session.get(['session', 'transcript', 'lastMeta', 'lastDoc', 'lastNotes']).then((r) => {
    session = r.session || null;
    transcript = r.transcript || [];
    lastMeta = r.lastMeta || null;
    lastDoc = r.lastDoc || null;
    lastNotes = r.lastNotes || '';
  });
  return stateReady;
}

function callTitle(startedAt) {
  const d = new Date(startedAt);
  return `Call · ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// Why the people following the call aren't getting updates, or '' (the publisher's last word).
function workspaceTrouble(doc) {
  return doc?.workspace?.state === 'error' ? String(doc.workspace.message || '') : '';
}

// The call as the workspace window shows it ('callView' in chrome.storage.session).
function callView() {
  if (!lastMeta?.startedAt) return null;
  const doc = session?.doc || lastDoc;
  return {
    state: session ? (session.paused ? 'paused' : 'live') : 'ended',
    startedAt: lastMeta.startedAt,
    endedAt: session ? 0 : Number(lastMeta.endedAt) || 0,
    title: callTitle(lastMeta.startedAt),
    host: lastMeta.host || '',
    discussionId: session?.map?.discussionId || lastMeta.discussionId || '',
    doc: doc ? { url: doc.url, title: doc.title, documentId: doc.documentId, workspaceId: doc.workspaceId || '', role: doc.role, trouble: workspaceTrouble(doc) } : null,
    notes: Boolean(doc?.notes),
    transcript: cachedSettings ? Boolean(cachedSettings.keepTranscript) : true,
  };
}

function persist(immediate = false) {
  clearTimeout(persistTimer);
  const write = () => chrome.storage.session.set({ session, transcript, lastMeta, lastDoc, lastNotes, callView: callView() });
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
  await stopping; // don't start in an offscreen document that is about to close
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const startedAt = Date.now();
  const host = hostOf(tab?.url) || pageHost;

  await ensureOffscreen();
  let resp;
  try {
    resp = await toOffscreen('start', { streamId, settings: s, tabId, startedAt, host, url: tab?.url || '' });
  } catch (e) {
    resp = { ok: false, error: e.message };
  }
  if (!resp?.ok) {
    await closeOffscreen();
    return { ok: false, error: friendlyStartError(resp?.error) };
  }

  session = {
    tabId,
    startedAt,
    status: 'listening',
    paused: false,
    mood: 0,
    moodLabel: 'Calm',
    host,
    title: tab?.title || '',
    basicMode: !s.anthropicApiKey,
    lastCaption: null,
    doc: null,
    map: null,
  };
  notifyTab(tabId, { type: 'saw:voice-connect' }); // Meet's page links up for "Soften my voice for others"
  transcript = [];
  lastNotes = '';
  lastMeta = { host: session.host, startedAt: session.startedAt };
  await persist(true);
  await injectOverlay(tabId, s);
  updateBadge();
  broadcast({ type: 'saw:state', session });
  if (s.liveNotesAuto && s.googleClientId && (await googleStatus()).connected) {
    startDoc().catch((e) => reportDocError(e));
  }
  return { ok: true, session };
}

async function stopSession(reason = 'user', message = '') {
  await loadState();
  const old = session;
  session = null;
  if (old && lastMeta) lastMeta = { ...lastMeta, endedAt: Date.now() };
  await persist(true);
  try {
    chrome.tts.stop();
  } catch {
    /* ignore */
  }
  // Show the call as ended straight away: the offscreen document's last steps
  // (the enterprise map's and the AI notes' final Claude calls) can take a while.
  if (old) notifyTab(old.tabId, { type: 'saw:ended', reason, message });
  updateBadge();
  broadcast({ type: 'saw:state', session: null, endedReason: reason, message });
  const done = (async () => {
    try {
      await toOffscreen('stop', {}, { retries: 0 });
    } catch {
      /* offscreen already gone */
    }
    await closeOffscreen();
  })();
  stopping = done;
  try {
    await done;
  } finally {
    if (stopping === done) stopping = null;
  }
}

async function onPipelineEvent(event) {
  await loadState();
  if (!session) {
    // The final notes pass runs while the session is already winding down.
    if (event.kind === 'notes') {
      lastNotes = event.text || '';
      await persist(true);
      broadcast({ type: 'saw:event', event: { kind: 'notes', at: event.at, doc: null } });
    }
    return;
  }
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
    case 'mine':
      // What you said, as the others heard it (Soften my voice for others).
      if (s.keepTranscript) {
        transcript.push({ at: Date.now(), id: `me-${Date.now()}`, speakerLabel: s.myName || 'Me', original: event.original || '', polite: event.text || '', heat: 0, self: true });
        if (transcript.length > MAX_TRANSCRIPT) transcript.splice(0, transcript.length - MAX_TRANSCRIPT);
        persist();
      }
      break;
    case 'voice-out':
      session.voiceOut = Boolean(event.on);
      persist();
      broadcast({ type: 'saw:event', event: { kind: 'notice', level: 'info', message: event.on ? 'The others now hear your words softened, in Smile & Wave’s voice.' : 'The others hear your own voice again.' } });
      break;
    case 'doc': {
      if (event.state === 'stopped') {
        if (session.doc?.documentId === event.documentId) session.doc = null;
      } else if (session.doc?.documentId === event.documentId) {
        session.doc = { ...session.doc, state: event.state, lines: event.lines, notes: event.notes, message: event.message || '', lastSyncAt: event.lastSyncAt || session.doc.lastSyncAt || null };
      }
      persist();
      broadcast({ type: 'saw:event', event: { ...event, doc: session.doc } });
      break;
    }
    case 'map':
      // What the enterprise map has sketched of this call, for the popup.
      session.map = { state: event.state, message: event.message || '', stats: event.stats || null, discussionId: event.discussionId, at: event.at || Date.now() };
      if (lastMeta && event.discussionId && lastMeta.discussionId !== event.discussionId) lastMeta = { ...lastMeta, discussionId: event.discussionId };
      persist();
      broadcast({ type: 'saw:event', event: { kind: 'map', map: session.map } });
      return; // the call page's overlay has no use for it
    case 'workspace': {
      // The shared workspace doc (followers' copy of the call). The workspace
      // page shows its trouble (callView.doc.trouble); the call page hears of it once.
      const was = session.doc?.workspace?.state;
      if (session.doc) session.doc.workspace = { state: event.state, message: event.message || '', at: event.at || Date.now() };
      if (event.state === 'error' && was !== 'error' && event.message) {
        notifyTab(session.tabId, { type: 'saw:event', event: { kind: 'notice', level: 'error', message: event.message } });
      }
      persist();
      broadcast({ type: 'saw:event', event: { kind: 'workspace', state: event.state, message: event.message || '', doc: session.doc } });
      return;
    }
    case 'notes':
      lastNotes = event.text || '';
      if (session.doc) session.doc.notesAt = event.at;
      persist();
      broadcast({ type: 'saw:event', event: { kind: 'notes', at: event.at, doc: session.doc } });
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
// Live notes (shared Google Doc)

function pad2(n) {
  return String(n).padStart(2, '0');
}

function docsClient(s) {
  return new GoogleDocsClient({ getToken: ({ force } = {}) => getAccessToken({ clientId: s.googleClientId, force }) });
}

function reportDocError(e) {
  const message = `Live notes: ${e?.message || e}`;
  broadcast({ type: 'saw:event', event: { kind: 'notice', level: 'error', message } });
  if (session) notifyTab(session.tabId, { type: 'saw:event', event: { kind: 'notice', level: 'error', message } });
}

async function attachDoc(doc, { keepNotes }) {
  const resp = await toOffscreen('live-doc-start', { ...doc, keepNotes }, { retries: 2 });
  if (!resp?.ok) throw new Error(resp?.error || 'Could not start the live doc.');
  session.doc = { ...doc, state: 'ready', lines: 0, notes: keepNotes, message: '', lastSyncAt: null, notesAt: null };
  lastDoc = { documentId: doc.documentId, url: doc.url, title: doc.title, role: doc.role, workspaceId: doc.workspaceId || '', notes: Boolean(keepNotes) };
  await persist(true);
  const event = { kind: 'doc', state: 'ready', ...session.doc };
  broadcast({ type: 'saw:event', event: { ...event, doc: session.doc } });
  notifyTab(session.tabId, { type: 'saw:event', event });
  return session.doc;
}

async function startDoc() {
  await loadState();
  if (!session) throw new Error('Start Smile & Wave on the call tab first.');
  if (session.doc) return session.doc;
  const s = await settings();
  if (!s.googleClientId) throw new Error('Add your Google OAuth client ID in Settings ▸ Live notes first.');
  const started = new Date(session.startedAt);
  const when = `${started.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} ${pad2(started.getHours())}:${pad2(started.getMinutes())}`;
  const title = `Call notes · ${session.host || 'call'} · ${when}`;
  const { email } = await googleStatus();
  const subtitle = `Written live by Smile & Wave${email ? ` for ${email}` : ''}. Started ${started.toLocaleString()}.`;
  const client = docsClient(s);
  const { documentId } = await client.createCallDoc({ title, subtitle });
  // The doc the people it is shared with follow the call from (see workspace-share.js).
  let workspaceId = '';
  if (s.liveNotesWorkspace) {
    try {
      workspaceId = await createWorkspace(client, { notesId: documentId, notesTitle: title });
    } catch (e) {
      reportDocError(new Error(`the shared workspace could not be made, so people can't follow the call in Smile & Wave (${e?.message || e}). The doc works as usual.`));
    }
  }
  const hostName = s.myName || String(email || '').split('@')[0];
  return attachDoc({ documentId, url: docUrl(documentId), title, role: 'owner', workspaceId, hostName }, { keepNotes: s.liveNotesSummary });
}

async function joinDoc(link, keepNotes) {
  await loadState();
  if (!session) throw new Error('Start Smile & Wave on the call tab first.');
  const id = docIdFromLink(link);
  if (!id) throw new Error("That doesn't look like a Google Docs link.");
  const s = await settings();
  if (!s.googleClientId) throw new Error('Add your Google OAuth client ID in Settings ▸ Live notes first.');
  if (session.doc) await stopDoc();
  let title;
  try {
    title = await docsClient(s).getTitle(id);
  } catch (e) {
    if (e?.status === 403 || e?.status === 404) throw new Error('You do not have edit access to that doc. Ask its owner to share it with your Google account.');
    throw e;
  }
  return attachDoc({ documentId: id, url: docUrl(id), title, role: 'contributor' }, { keepNotes: Boolean(keepNotes) });
}

async function stopDoc() {
  await loadState();
  try {
    await toOffscreen('live-doc-stop', {}, { retries: 0 });
  } catch {
    /* engine already gone */
  }
  if (session) {
    session.doc = null;
    await persist(true);
    broadcast({ type: 'saw:event', event: { kind: 'doc', state: 'stopped', doc: null } });
    notifyTab(session.tabId, { type: 'saw:event', event: { kind: 'doc', state: 'stopped' } });
  }
}

function currentDoc() {
  return session?.doc || lastDoc;
}

async function shareDoc({ email, role, notify }) {
  const doc = currentDoc();
  if (!doc) throw new Error('There is no live doc to share yet.');
  const address = String(email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new Error('Enter a valid email address.');
  const s = await settings();
  const who = s.myName || (await googleStatus()).email || 'A colleague';
  try {
    const client = docsClient(s);
    const permission = await client.share(doc.documentId, {
      email: address,
      role: ROLES[role] ? role : 'writer',
      notify: notify !== false,
      message: doc.workspaceId
        ? `${who} shared the live notes for this call with you. To follow the call live in Smile & Wave, open its workspace, choose “Follow a shared call” and paste this doc's link.`
        : `${who} shared the live notes for this call with you (Smile & Wave).`,
    });
    if (doc.workspaceId) await mirrorSharing(client, doc.documentId, doc.workspaceId).catch(() => {}); // the host's next check does it otherwise
    return { ok: true, permission };
  } catch (e) {
    if (e?.status === 403 || e?.status === 404) {
      throw new Error('Smile & Wave can only share docs it created. Use the Share button in Google Docs for this one.');
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Enterprise map: the offscreen document's MapSession stores the map through
// these messages; the map page reads the two keys itself.

async function loadMap() {
  const r = await chrome.storage.local.get(MAP_KEY);
  return normalizeMap(r[MAP_KEY]);
}

async function saveMap(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('Not a map.');
  await chrome.storage.local.set({ [MAP_KEY]: map });
}

async function setMapLive(state) {
  if (!state || typeof state !== 'object') await chrome.storage.session.remove(MAP_LIVE_KEY);
  else await chrome.storage.session.set({ [MAP_LIVE_KEY]: state });
}

// One map tab: focus it when it is already open.
async function openMap() {
  const base = chrome.runtime.getURL(MAP_PATH);
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] }).catch(() => []);
  const open = contexts.find((c) => c.tabId >= 0 && typeof c.documentUrl === 'string' && c.documentUrl.startsWith(base));
  if (open) {
    const tab = await chrome.tabs.update(open.tabId, { active: true }).catch(() => null);
    if (tab) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      return { ok: true, tabId: tab.id, reused: true };
    }
  }
  const tab = await chrome.tabs.create({ url: base });
  return { ok: true, tabId: tab.id, reused: false };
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
  const google = await googleStatus();
  return {
    ok: true,
    session,
    missing: missingKeys(s),
    transcriptCount: transcript.length,
    lastDoc,
    hasNotes: Boolean(lastNotes),
    google: { ...google, configured: Boolean(s.googleClientId) },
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

    // Google + live notes
    case 'google-status': {
      const s = await settings();
      return { ok: true, ...(await googleStatus()), configured: Boolean(s.googleClientId), redirectUrl: redirectUrl() };
    }
    case 'google-connect': {
      const s = await settings();
      await signIn({ clientId: s.googleClientId, interactive: true });
      return { ok: true, ...(await googleStatus()) };
    }
    case 'google-disconnect':
      await signOut();
      return { ok: true };
    case 'google-token': {
      const s = await settings();
      try {
        return { ok: true, accessToken: await getAccessToken({ clientId: s.googleClientId, force: Boolean(msg.force) }) };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }
    case 'doc-start':
      return { ok: true, doc: await startDoc() };
    case 'doc-join':
      return { ok: true, doc: await joinDoc(msg.link, msg.keepNotes) };
    case 'doc-stop':
      await stopDoc();
      return { ok: true };
    case 'doc-share':
      return shareDoc(msg);
    case 'doc-shares': {
      const doc = currentDoc();
      if (!doc) return { ok: true, shares: [] };
      return { ok: true, shares: await docsClient(await settings()).listShares(doc.documentId) };
    }
    case 'doc-unshare': {
      const doc = currentDoc();
      if (!doc) return { ok: false, error: 'No doc.' };
      const client = docsClient(await settings());
      await client.unshare(doc.documentId, String(msg.permissionId));
      if (doc.workspaceId) await mirrorSharing(client, doc.documentId, doc.workspaceId).catch(() => {});
      return { ok: true };
    }
    case 'open-doc': {
      const doc = currentDoc();
      if (!doc) return { ok: false, error: 'No doc yet.' };
      await chrome.tabs.create({ url: doc.url });
      return { ok: true };
    }
    case 'map-load':
      return { ok: true, map: await loadMap() };
    case 'map-save':
      await saveMap(msg.map);
      return { ok: true };
    case 'map-live':
      await setMapLive(msg.state);
      return { ok: true };
    case 'open-map':
      return openMap();
    case 'export-data': {
      await loadState();
      const s = await settings();
      return { ok: true, entries: transcript, notes: lastNotes, meta: lastMeta || {}, includeOriginals: s.liveNotesOriginals };
    }
    default:
      return { ok: false, error: `Unknown message ${msg.type}` };
  }
}

// Messages a content script (the overlay inside a web page) may send. Anything
// else, such as Google tokens or transcripts, is only for extension pages.
const CONTENT_SCRIPT_MESSAGES = new Set([
  'overlay-hello', 'overlay-get-pos', 'save-overlay-pos', 'set-caption-size', 'pause', 'resume', 'stop', 'open-doc',
]);

function fromExtensionPage(sender) {
  return sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'background') return undefined;
  if (!fromExtensionPage(sender) && !CONTENT_SCRIPT_MESSAGES.has(msg.type)) {
    sendResponse({ ok: false, error: 'Not allowed from a web page.' });
    return undefined;
  }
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

// "Ask the map" in the workspace: the map runs in the offscreen document.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes[MAP_ASKS_KEY] || !session) return;
  const asks = changes[MAP_ASKS_KEY].newValue;
  if (Array.isArray(asks) && asks.length) toOffscreen('map-ask', { asks }, { retries: 0 }).catch(() => {});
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
