// Offscreen document: the only extension context that can hold the captured
// tab stream and run Web Audio during a call. It hosts the Pipeline, the live
// Google Doc sync, the optional microphone scribe and the enterprise map
// session, and talks to the service worker by message (offscreen documents
// only get chrome.runtime).

import { EnterpriseMapper } from '../lib/enterprise-mapper.js';
import { GoogleDocsClient } from '../lib/gdocs.js';
import { LiveDoc } from '../lib/live-doc.js';
import { MapSession } from '../lib/map-session.js';
import { MicScribe } from '../lib/mic-scribe.js';
import { NotesComposer } from '../lib/notes-composer.js';
import { Pipeline } from '../lib/pipeline.js';

let pipeline = null;
let settings = null;
let liveDoc = null;
let mic = null;
let mapSession = null;
let mapStarting = null; // a MapSession still loading the map
let mapper = null;
let call = null; // { startedAt, host } of the call being listened to
let finals = []; // every finished caption of this session, to backfill a doc started mid-call
let ttsSeq = 0;
const pendingTts = new Map();

function send(type, extra = {}) {
  return chrome.runtime.sendMessage({ target: 'background', type, ...extra });
}

function emitRaw(event) {
  send('pipeline-event', { event }).catch(() => {});
}

function captionToLine(c) {
  const contributor = liveDoc?.role === 'contributor' && settings?.myName;
  return {
    at: c.startedAt || Date.now(),
    speaker: contributor ? `${settings.myName} · ${c.speakerLabel}` : c.speakerLabel,
    text: c.polite || c.original,
    original: settings?.liveNotesOriginals ? c.original : undefined,
  };
}

function emit(event) {
  if (event.kind === 'caption' && event.final) {
    finals.push(event.caption);
    if (finals.length > 2000) finals.splice(0, finals.length - 2000);
    liveDoc?.addLine(captionToLine(event.caption));
    mapSession?.addLine(captionToMapLine(event.caption));
  }
  emitRaw(event);
}

function speakBrowser(text, voice = {}) {
  const id = ++ttsSeq;
  return new Promise((resolve) => {
    const finish = (result) => {
      clearTimeout(timer);
      pendingTts.delete(id);
      resolve(result);
    };
    // Safety net in case an end event is lost.
    const timer = setTimeout(() => finish('timeout'), 5000 + text.length * 130);
    pendingTts.set(id, finish);
    send('tts-speak', { id, text, ...voice }).catch(() => finish('error'));
  });
}

function stopBrowser() {
  send('tts-stop').catch(() => {});
  for (const finish of [...pendingTts.values()]) finish('cancelled');
}

const host = {
  emit,
  speakBrowser,
  stopBrowser,
  workletUrl: chrome.runtime.getURL('lib/pcm-worklet.js'),
};

// ---------------------------------------------------------------------------
// Enterprise map: Claude sketches the business architecture being discussed.
// The map is stored by the service worker (this document has no chrome.storage).

function pad2(n) {
  return String(n).padStart(2, '0');
}

function discussionTitle(startedAt) {
  const d = new Date(startedAt);
  const date = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return `Call · ${date}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// The map reads what was really said, not the polite rewrite.
function captionToMapLine(c) {
  return { at: c.startedAt || Date.now(), speaker: c.speakerLabel, text: c.original };
}

const mapStore = {
  load: async () => {
    const r = await send('map-load');
    if (!r?.ok) throw new Error(r?.error || 'Could not read the enterprise map.');
    return r.map;
  },
  save: async (map) => {
    const r = await send('map-save', { map });
    if (!r?.ok) throw new Error(r?.error || 'Could not save the enterprise map.');
  },
  live: (state) => {
    send('map-live', { state }).catch(() => {});
  },
};

function mapWanted() {
  return Boolean(pipeline && call && settings?.enterpriseMap && settings?.anthropicApiKey);
}

async function startMap() {
  if (mapSession || mapStarting || !mapWanted()) return;
  mapper = new EnterpriseMapper({ apiKey: settings.anthropicApiKey, baseURL: settings.anthropicBaseUrl, model: settings.mapModel });
  const s = new MapSession({
    mapper,
    store: mapStore,
    discussion: { id: `d-${call.startedAt}`, title: discussionTitle(call.startedAt), host: call.host || '' },
    emit: (event) => {
      emitRaw(event);
      if (mapSession === s) liveDoc?.setAppendix(s.docText());
    },
  });
  mapStarting = s;
  try {
    await s.start();
  } catch (e) {
    if (mapStarting === s) mapStarting = null;
    s.stop();
    emitRaw({ kind: 'notice', level: 'warn', message: `Enterprise map stopped: ${e.message}` });
    return;
  }
  if (mapStarting !== s) {
    s.stop(); // turned off or the call ended while it was starting
    return;
  }
  mapStarting = null;
  // What was said so far (when turned on mid-call, or while it was starting).
  for (const c of finals.slice(-300)) if (c.original) s.addLine(captionToMapLine(c));
  mapSession = s;
}

async function stopMap({ finish = true } = {}) {
  const s = mapSession;
  mapSession = null;
  mapStarting = null;
  mapper = null;
  if (!s) return;
  if (!finish) {
    s.stop();
    return;
  }
  try {
    await s.finish();
    liveDoc?.setAppendix(s.docText());
  } catch (e) {
    emitRaw({ kind: 'notice', level: 'warn', message: `Enterprise map: ${e.message}` });
  }
}

async function googleToken({ force = false } = {}) {
  const r = await send('google-token', { force });
  if (!r?.ok) throw new Error(r?.error || 'Google sign-in needed.');
  return r.accessToken;
}

// ---------------------------------------------------------------------------
// Live doc + microphone scribe

async function startMic() {
  if (mic || !settings?.liveNotesMic || !liveDoc) return;
  const m = new MicScribe({
    settings,
    workletUrl: host.workletUrl,
    onLine: (line) => {
      const mine = { ...line, speaker: settings.myName || 'Me' };
      liveDoc?.addLine(mine);
      mapSession?.addLine({ at: mine.at, speaker: mine.speaker, text: mine.text });
    },
    onError: (e) => emitRaw({ kind: 'notice', level: 'warn', message: `Microphone notes stopped: ${e.message}` }),
  });
  mic = m;
  try {
    await m.start();
    if (pipeline?.paused) m.pause(true);
  } catch (e) {
    mic = null;
    await m.stop().catch(() => {});
    const blocked = e?.name === 'NotAllowedError' || e?.name === 'NotFoundError';
    emitRaw({
      kind: 'notice',
      level: 'warn',
      message: blocked
        ? 'Your own voice is not in the notes: allow the microphone in Settings ▸ Live notes first.'
        : `Could not add your microphone to the notes: ${e.message}`,
    });
  }
}

async function stopMic() {
  const m = mic;
  mic = null;
  if (m) await m.stop().catch(() => {});
}

function startLiveDoc({ documentId, url, title, role, keepNotes }) {
  stopLiveDoc({ finish: false });
  const composer = keepNotes && settings?.anthropicApiKey
    ? new NotesComposer({ apiKey: settings.anthropicApiKey, baseURL: settings.anthropicBaseUrl, model: settings.model, myName: settings.myName })
    : null;
  liveDoc = new LiveDoc({
    client: new GoogleDocsClient({ getToken: googleToken }),
    documentId,
    url,
    title,
    role,
    composer,
    keepNotes,
    emit: emitRaw,
  });
  // The owner's doc gets the whole call so far; a contributor only adds from now on.
  liveDoc.start(role === 'owner' ? finals.map(captionToLine).filter((l) => l.text) : []);
  const mapText = mapSession?.docText();
  if (mapText) liveDoc.setAppendix(mapText);
  startMic();
}

async function stopLiveDoc({ finish = true } = {}) {
  const d = liveDoc;
  liveDoc = null;
  await stopMic();
  if (!d) return;
  if (finish) await d.finish();
  else d.stop();
}

// ---------------------------------------------------------------------------
// Session

async function start(msg) {
  if (pipeline) await stop();
  settings = msg.settings;
  finals = [];
  call = { startedAt: Number(msg.startedAt) || Date.now(), host: typeof msg.host === 'string' ? msg.host : '' };
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId } },
    video: false,
  });
  const track = stream.getAudioTracks()[0];
  track?.addEventListener('ended', () => emitRaw({ kind: 'ended' }));
  const p = new Pipeline({ stream, settings, host });
  try {
    await p.start();
  } catch (e) {
    await p.stop().catch(() => {});
    throw e;
  }
  pipeline = p;
  startMap();
}

async function stop() {
  const p = pipeline;
  pipeline = null;
  if (p) await p.stop();
  await stopMic(); // its last lines reach the map before the map's last update
  // The map's last update goes into the doc before the doc finishes.
  await stopMap({ finish: true });
  await stopLiveDoc({ finish: true });
  call = null;
}

function applySettings(next) {
  const prev = settings;
  settings = next;
  pipeline?.updateSettings(next);
  if (liveDoc && liveDoc.role === 'owner' && prev?.liveNotesSummary !== next.liveNotesSummary) {
    liveDoc.keepNotes = Boolean(liveDoc.composer) && next.liveNotesSummary;
  }
  if (prev?.liveNotesMic !== next.liveNotesMic) {
    if (next.liveNotesMic) startMic();
    else stopMic();
  }
  if ((mapSession || mapStarting) && !mapWanted()) stopMap({ finish: false });
  else if (!mapSession && !mapStarting && mapWanted()) startMap();
  else if (mapper && prev?.mapModel !== next.mapModel) mapper.model = next.mapModel;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return undefined;
  const reply = (promise) => {
    promise.then(
      (value) => sendResponse({ ok: true, ...(value || {}) }),
      (err) => sendResponse({ ok: false, error: err?.message || String(err) }),
    );
    return true;
  };
  const done = () => {
    sendResponse({ ok: true });
    return undefined;
  };
  switch (msg.type) {
    case 'start':
      return reply(start(msg));
    case 'stop':
      return reply(stop());
    case 'pause':
      pipeline?.pause();
      mic?.pause(true);
      return done();
    case 'resume':
      pipeline?.resume();
      mic?.pause(false);
      return done();
    case 'settings':
      applySettings(msg.settings);
      return done();
    case 'live-doc-start':
      if (!pipeline) {
        sendResponse({ ok: false, error: 'Not running.' });
        return undefined;
      }
      startLiveDoc(msg);
      return done();
    case 'live-doc-stop':
      return reply(stopLiveDoc({ finish: true }));
    case 'tts-event':
      pendingTts.get(msg.id)?.(msg.eventType === 'end' ? 'end' : msg.eventType);
      return done();
    default:
      return undefined;
  }
});
