// Offscreen document: the only extension context that can hold the captured
// tab stream and run Web Audio during a call. It hosts the Pipeline, the live
// Google Doc sync, the optional microphone scribe, the enterprise map session
// and the shared workspace that people the doc is shared with follow, and talks
// to the service worker by message (offscreen documents only get chrome.runtime).

import { EnterpriseMapper } from '../lib/enterprise-mapper.js';
import { GoogleDocsClient } from '../lib/gdocs.js';
import { LiveDoc } from '../lib/live-doc.js';
import { MapSession } from '../lib/map-session.js';
import { MicScribe } from '../lib/mic-scribe.js';
import { NotesComposer } from '../lib/notes-composer.js';
import { Pipeline } from '../lib/pipeline.js';
import { VOICE_OUT_PORT, pcmToBase64, voiceOutProblem, voiceOutSettings } from '../lib/voice-out.js';
import { WorkspacePublisher, buildSnapshot } from '../lib/workspace-share.js';

let pipeline = null;
let settings = null;
let liveDoc = null;
let mic = null;
let mapSession = null;
let mapStarting = null; // a MapSession still loading the map
let mapper = null;
let call = null; // { startedAt, host } of the call being listened to
let finals = []; // every finished caption of this session, to backfill a doc started mid-call
let publisher = null; // the owner's shared workspace (WorkspacePublisher)
// What followers of the call see, kept up to date as the call goes on.
let shared = null; // { state, endedAt, map, live, discussionId, notes, lines }
let ttsSeq = 0;
// Your own voice, softened for the others (Google Meet): a second Pipeline on your microphone.
let voiceOut = null;
let voiceOutStarting = null;
let callTabId = null;
const voicePorts = new Set(); // ports from the call tab's content script (content/voice.js)
let meetMuted = false;
let incomingSpeaking = false;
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
  if (event.kind === 'speaking') {
    incomingSpeaking = Boolean(event.on);
    holdVoiceOut();
  }
  if (event.kind === 'caption' && event.final) {
    finals.push(event.caption);
    if (finals.length > 2000) finals.splice(0, finals.length - 2000);
    liveDoc?.addLine(captionToLine(event.caption));
    mapSession?.addLine(captionToMapLine(event.caption));
    const c = event.caption;
    shareLine({ at: c.startedAt || Date.now(), id: c.id, speakerLabel: c.speakerLabel, original: c.original, polite: c.polite, heat: c.heat });
  }
  emitRaw(event);
}

function shareLine(line) {
  if (!shared) return;
  shared.lines.push(line);
  if (shared.lines.length > 600) shared.lines.splice(0, shared.lines.length - 600);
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
      if (shared && (mapSession === s || mapStarting === s || event.state === 'ended')) {
        shared.map = s.map;
        shared.discussionId = s.id;
        shared.live = { state: event.state, message: event.message || '', at: event.at, lastChanges: s.lastChanges, asks: s.asksState() };
      }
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
  if (mic || voiceOut || voiceOutStarting || !settings?.liveNotesMic || !liveDoc) return; // the softened voice writes your lines itself
  const m = new MicScribe({
    settings,
    workletUrl: host.workletUrl,
    onLine: (line) => {
      const mine = { ...line, speaker: settings.myName || 'Me' };
      liveDoc?.addLine(mine);
      mapSession?.addLine({ at: mine.at, speaker: mine.speaker, text: mine.text });
      shareLine({ at: mine.at, speakerLabel: mine.speaker, original: mine.text, polite: mine.text, self: true });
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

function startLiveDoc({ documentId, url, title, role, keepNotes, workspaceId, hostName }) {
  stopLiveDoc({ finish: false });
  const composer = keepNotes && settings?.anthropicApiKey
    ? new NotesComposer({ apiKey: settings.anthropicApiKey, baseURL: settings.anthropicBaseUrl, model: settings.model, myName: settings.myName })
    : null;
  const client = new GoogleDocsClient({ getToken: googleToken });
  liveDoc = new LiveDoc({
    client,
    documentId,
    url,
    title,
    role,
    composer,
    keepNotes,
    emit: (event) => {
      if (event.kind === 'notes' && shared) shared.notes = event.text || '';
      emitRaw(event);
    },
  });
  // The owner's doc gets the whole call so far; a contributor only adds from now on.
  liveDoc.start(role === 'owner' ? finals.map(captionToLine).filter((l) => l.text) : []);
  const mapText = mapSession?.docText();
  if (mapText) liveDoc.setAppendix(mapText);
  if (role === 'owner' && workspaceId) startPublisher({ client, documentId, url, title, workspaceId, hostName, notes: Boolean(composer && keepNotes) });
  startMic();
}

// The owner shares the call as it goes: people the doc is shared with follow it in Smile & Wave.
function startPublisher({ client, documentId, url, title, workspaceId, hostName, notes }) {
  publisher?.stop();
  const call0 = call;
  const p = new WorkspacePublisher({
    client,
    notesId: documentId,
    workspaceId,
    emit: emitRaw,
    snapshot: () => shared && buildSnapshot({
      doc: { id: documentId, url, title },
      host: { name: hostName || settings?.myName || '' },
      call: {
        state: shared.state,
        startedAt: call0?.startedAt,
        endedAt: shared.endedAt,
        title: discussionTitle(call0?.startedAt || Date.now()),
        host: call0?.host || '',
        discussionId: shared.discussionId,
        notes,
        transcript: true,
      },
      notes: shared.notes,
      lines: shared.lines,
      map: shared.map,
      live: shared.live,
      includeOriginals: Boolean(settings?.liveNotesOriginals),
    }),
  });
  publisher = p;
  p.start();
}

async function stopLiveDoc({ finish = true } = {}) {
  const d = liveDoc;
  const p = publisher;
  liveDoc = null;
  publisher = null;
  await stopMic();
  if (d) {
    if (finish) await d.finish();
    else d.stop();
  }
  // Last, so followers get the final notes and map too.
  if (p) {
    if (finish) await p.finish().catch(() => {});
    else p.stop();
  }
}

// ---------------------------------------------------------------------------
// Your own voice, softened for the others (see content/voice-main.js)

function voicePortsOfCall() {
  return [...voicePorts].filter((p) => p.sender?.tab?.id === callTabId);
}

function tellVoiceMode() {
  for (const p of voicePortsOfCall()) {
    try { p.postMessage({ type: 'mode', on: Boolean(voiceOut) && !voiceOut.paused }); } catch { /* gone */ }
  }
}

function holdVoiceOut() {
  voiceOut?.hold(meetMuted || incomingSpeaking);
}

function sendVoice(pcm) {
  const ports = voicePortsOfCall();
  if (!ports.length) return;
  const data = pcmToBase64(pcm);
  for (const p of ports) {
    try { p.postMessage({ type: 'pcm', data }); } catch { /* gone */ }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== VOICE_OUT_PORT) return;
  voicePorts.add(port);
  port.onDisconnect.addListener(() => voicePorts.delete(port));
  port.onMessage.addListener((m) => {
    if (m?.type !== 'page' || port.sender?.tab?.id !== callTabId) return;
    meetMuted = Boolean(m.muted);
    holdVoiceOut();
    if (voiceOut && !m.wrapped) {
      emitRaw({ kind: 'notice', level: 'warn', message: 'To send your softened voice, Meet needs to pick up the microphone again: switch the microphone off and on in Meet’s settings, or rejoin the call.' });
    }
  });
  tellVoiceMode();
});

const voiceHost = {
  emit(event) {
    if (event.kind === 'notice') emitRaw({ ...event, message: `Your softened voice: ${event.message}` });
    if (event.kind === 'fatal') {
      emitRaw({ kind: 'notice', level: 'error', message: `Your softened voice stopped: ${event.message}` });
      stopVoiceOut();
    }
    if (event.kind === 'caption' && event.final) {
      const c = event.caption;
      const me = settings?.myName || 'Me';
      liveDoc?.addLine({ at: c.startedAt || Date.now(), speaker: me, text: c.polite || c.original, original: settings?.liveNotesOriginals ? c.original : undefined });
      mapSession?.addLine({ at: c.startedAt || Date.now(), speaker: me, text: c.original });
      shareLine({ at: c.startedAt || Date.now(), id: `me-${c.id}`, speakerLabel: me, original: c.original, polite: c.polite, heat: c.heat, self: true });
      emitRaw({ kind: 'mine', text: c.polite || c.original, original: c.original });
    }
  },
  speakBrowser: null, // never Chrome's voices: they can't go into the call
  stopBrowser: null,
  workletUrl: chrome.runtime.getURL('lib/pcm-worklet.js'),
};

async function startVoiceOut() {
  if (voiceOut || voiceOutStarting || !pipeline || !settings) return;
  const problem = voiceOutProblem(settings, call?.url || '');
  if (problem) {
    if (problem !== 'off') emitRaw({ kind: 'notice', level: 'warn', message: problem });
    return;
  }
  voiceOutStarting = (async () => {
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      const blocked = e?.name === 'NotAllowedError' || e?.name === 'NotFoundError';
      emitRaw({ kind: 'notice', level: 'warn', message: blocked
        ? 'Your voice isn’t softened: allow the microphone in Settings ▸ Live notes first.'
        : `Could not open your microphone to soften your voice: ${e.message}` });
      return;
    }
    const p = new Pipeline({ stream, settings: voiceOutSettings(settings), host: voiceHost, monitorOriginal: false, onVoice: sendVoice });
    try {
      await p.start();
    } catch (e) {
      await p.stop().catch(() => {});
      for (const t of stream.getTracks()) t.stop();
      emitRaw({ kind: 'notice', level: 'warn', message: `Could not soften your voice: ${e.message}` });
      return;
    }
    if (!pipeline || !settings?.voiceOut) {
      await p.stop().catch(() => {});
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    p.micStream = stream;
    voiceOut = p;
    await stopMic(); // the softened voice writes your lines in the notes now
    if (pipeline.paused) p.pause();
    holdVoiceOut();
    tellVoiceMode();
    emitRaw({ kind: 'voice-out', on: true });
  })().finally(() => { voiceOutStarting = null; });
  return voiceOutStarting;
}

async function stopVoiceOut() {
  const p = voiceOut;
  voiceOut = null;
  tellVoiceMode(); // Meet gets your real microphone back first
  if (!p) return;
  await p.stop().catch(() => {});
  for (const t of p.micStream?.getTracks() || []) t.stop();
  emitRaw({ kind: 'voice-out', on: false });
  if (pipeline && liveDoc) startMic();
}

// ---------------------------------------------------------------------------
// Session

async function start(msg) {
  if (pipeline) await stop();
  settings = msg.settings;
  finals = [];
  call = { startedAt: Number(msg.startedAt) || Date.now(), host: typeof msg.host === 'string' ? msg.host : '', url: typeof msg.url === 'string' ? msg.url : '' };
  callTabId = Number.isInteger(msg.tabId) ? msg.tabId : null;
  shared = { state: 'live', endedAt: 0, map: null, live: null, discussionId: '', notes: '', lines: [] };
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
  startVoiceOut();
}

async function stop() {
  const p = pipeline;
  pipeline = null;
  if (shared) Object.assign(shared, { state: 'ended', endedAt: Date.now() });
  await stopVoiceOut();
  if (p) await p.stop();
  await stopMic(); // its last lines reach the map before the map's last update
  // The map's last update goes into the doc before the doc finishes.
  await stopMap({ finish: true });
  await stopLiveDoc({ finish: true });
  call = null;
  shared = null;
}

function applySettings(next) {
  const prev = settings;
  settings = next;
  pipeline?.updateSettings(next);
  if (liveDoc && liveDoc.role === 'owner' && prev?.liveNotesSummary !== next.liveNotesSummary) {
    liveDoc.keepNotes = Boolean(liveDoc.composer) && next.liveNotesSummary;
  }
  voiceOut?.updateSettings(voiceOutSettings(next));
  if (Boolean(prev?.voiceOut) !== Boolean(next.voiceOut)) {
    if (next.voiceOut) startVoiceOut();
    else stopVoiceOut();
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
    case 'map-ask': {
      // Requests typed in the workspace (and passed on from people following): MapSession skips ones it has.
      const s = mapSession;
      if (s) for (const a of Array.isArray(msg.asks) ? msg.asks : []) if (!a?.discussionId || a.discussionId === s.id) s.ask(a);
      return done();
    }
    case 'stop':
      return reply(stop());
    case 'pause':
      pipeline?.pause();
      voiceOut?.pause();
      tellVoiceMode();
      mic?.pause(true);
      if (shared) shared.state = 'paused';
      publisher?.tick();
      return done();
    case 'resume':
      pipeline?.resume();
      voiceOut?.resume();
      tellVoiceMode();
      mic?.pause(false);
      if (shared) shared.state = 'live';
      publisher?.tick();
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
