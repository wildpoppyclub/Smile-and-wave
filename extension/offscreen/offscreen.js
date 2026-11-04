// Offscreen document: the only extension context that can hold the captured
// tab stream and run Web Audio during a call. It hosts the Pipeline and talks
// to the service worker by message (offscreen documents only get chrome.runtime).

import { Pipeline } from '../lib/pipeline.js';

let pipeline = null;
let ttsSeq = 0;
const pendingTts = new Map();

function emit(event) {
  chrome.runtime.sendMessage({ target: 'background', type: 'pipeline-event', event }).catch(() => {});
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
    chrome.runtime
      .sendMessage({ target: 'background', type: 'tts-speak', id, text, ...voice })
      .catch(() => finish('error'));
  });
}

function stopBrowser() {
  chrome.runtime.sendMessage({ target: 'background', type: 'tts-stop' }).catch(() => {});
  for (const finish of [...pendingTts.values()]) finish('cancelled');
}

const host = {
  emit,
  speakBrowser,
  stopBrowser,
  workletUrl: chrome.runtime.getURL('lib/pcm-worklet.js'),
};

async function start({ streamId, settings }) {
  if (pipeline) await stop();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false,
  });
  const track = stream.getAudioTracks()[0];
  track?.addEventListener('ended', () => emit({ kind: 'ended' }));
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
  switch (msg.type) {
    case 'start':
      return reply(start(msg));
    case 'stop':
      return reply(stop());
    case 'pause':
      pipeline?.pause();
      sendResponse({ ok: true });
      return undefined;
    case 'resume':
      pipeline?.resume();
      sendResponse({ ok: true });
      return undefined;
    case 'settings':
      pipeline?.updateSettings(msg.settings);
      sendResponse({ ok: true });
      return undefined;
    case 'tts-event':
      pendingTts.get(msg.id)?.(msg.eventType === 'end' ? 'end' : msg.eventType);
      sendResponse({ ok: true });
      return undefined;
    default:
      return undefined;
  }
});
