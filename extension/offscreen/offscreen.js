// Offscreen document: the only extension context that can hold the captured
// tab stream and run Web Audio during a call. It hosts the Pipeline, the live
// Google Doc sync and the optional microphone scribe, and talks to the service
// worker by message (offscreen documents only get chrome.runtime).

import { GoogleDocsClient } from '../lib/gdocs.js';
import { LiveDoc } from '../lib/live-doc.js';
import { MicScribe } from '../lib/mic-scribe.js';
import { NotesComposer } from '../lib/notes-composer.js';
import { Pipeline } from '../lib/pipeline.js';

let pipeline = null;
let settings = null;
let liveDoc = null;
let mic = null;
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
    onLine: (line) => liveDoc?.addLine({ ...line, speaker: settings.myName || 'Me' }),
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
}

async function stop() {
  const p = pipeline;
  pipeline = null;
  if (p) await p.stop();
  await stopLiveDoc({ finish: true });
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
