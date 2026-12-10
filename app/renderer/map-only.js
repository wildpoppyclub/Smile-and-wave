// Smile & Wave Map: the control window, and the engine of a call.
//
//   the call's sound (VB-CABLE "CABLE Output") ─┐
//                                               ├─ Deepgram (what is said) ─ MapSession ─ Claude ─ the map
//   your microphone ("You") ────────────────────┘
//
// The same building blocks as Smile & Wave (Pipeline, MicScribe, MapSession),
// with the polite rewriting and the voice switched off: the call's own sound is
// played to your headphones as it is, and every line goes to the map. The map
// window (extension/map/map.html?only=map) reads the map from storage and
// follows the call live; "Ask the map" there reaches the MapSession here.

import { MAP_ASKS_KEY, MAP_KEY, MAP_LIVE_KEY, mapStats, normalizeMap, statsLine } from '/extension/lib/enterprise-map.js';
import { EnterpriseMapper } from '/extension/lib/enterprise-mapper.js';
import { MapSession } from '/extension/lib/map-session.js';
import { MicScribe } from '/extension/lib/mic-scribe.js';
import { Pipeline } from '/extension/lib/pipeline.js';
import { loadSettings, normalizeSettings, saveSettings } from '/extension/lib/settings.js';

const $ = (id) => document.getElementById(id);
const CABLE = /blackhole|cable output|vb-audio|virtual[ _-]?cable|loopback|soundflower|background music|voicemeeter|ishowu/i;
// A virtual cable's input (tests name a fake input to stand in for one: SAW_TEST_CABLE_LABEL).
const isCable = (label) => CABLE.test(label || '') || Boolean(info.testCable && String(label || '').toLowerCase().includes(info.testCable.toLowerCase()));
const PREFS_KEY = 'mapOnlyDevices';
const NO_PLAY = 'none'; // "Hear the call on": don't play it here
const SILENT_CALL_MS = 20000;
// A first sketch as soon as two lines are in, then an update every 8 seconds while people talk
// (as in Smile & Wave); a lone line waits at most 10 seconds.
const MAP_TIMING = { minLines: 2, minIntervalMs: 8000, maxWaitMs: 10000 };

let info = { platform: '', version: '' };
let settings = null;
let prefs = { input: '', mic: '', output: '' };
let preview = null; // { stream, ctx, timer } the call's sound before and during a call (its level)
let previewing = Promise.resolve();
let pipeline = null;
let mic = null;
let mapSession = null;
let mapState = null; // { state, message, stats }
let call = null; // { startedAt, host, discussionId, heardAt, silent }
let lastCall = null; // { startedAt, endedAt, host, discussionId }
let busy = false;
let timerId = 0;
let heard = []; // the last few lines, for "Last heard"
let lineCount = 0;
let mainKeys = { found: false, deepgram: false, anthropic: false };
let editingKeys = false;
let noticeTimer = 0;

// ---------------------------------------------------------------------------
// Small helpers

function showError(message) {
  $('error').textContent = message || '';
  $('error').hidden = !message;
}

function showNotice(message, ms = 12000) {
  clearTimeout(noticeTimer);
  $('notice').textContent = message || '';
  $('notice').hidden = !message;
  if (message && ms) noticeTimer = setTimeout(() => showNotice(''), ms);
}

const pad2 = (n) => String(n).padStart(2, '0');
const labelOf = (sel) => sel.selectedOptions[0]?.textContent || '';

function callTitle(startedAt) {
  const d = new Date(startedAt);
  return `Call · ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function setMeter(id, v) {
  $(id).style.width = `${Math.round(Math.max(0.04, Math.min(1, v)) * 100)}%`;
}

async function savePrefs(patch) {
  prefs = { ...prefs, ...patch };
  await chrome.storage.local.set({ [PREFS_KEY]: prefs }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Keys

function keysReady() {
  return Boolean(settings?.deepgramApiKey && settings?.anthropicApiKey);
}

function renderKeys() {
  const ready = keysReady();
  $('keys').hidden = ready && !editingKeys;
  $('changeKeys').hidden = !ready || editingKeys;
  $('dgHave').hidden = !settings?.deepgramApiKey;
  $('anHave').hidden = !settings?.anthropicApiKey;
  // The installed app's keys: offered while one of ours is missing and it has that one.
  const useful = (mainKeys.deepgram && !settings?.deepgramApiKey) || (mainKeys.anthropic && !settings?.anthropicApiKey);
  $('importBox').hidden = !useful;
}

function keyMessage(text, kind = '') {
  $('keyMsg').textContent = text || '';
  $('keyMsg').className = `msg ${kind}`;
  $('keyMsg').hidden = !text;
}

/** Both keys are in: the keys card goes, and says so where it stays in sight. */
function keysDone(text) {
  editingKeys = false;
  keyMessage('');
  showNotice(text, 15000);
}

async function importKeys() {
  $('importBtn').disabled = true;
  keyMessage('Copying your keys from Smile & Wave…');
  try {
    const r = await sawApp.keys.importFromMainApp();
    if (!r?.ok) {
      keyMessage(r?.error || 'Couldn’t copy the keys. Paste them below instead.', 'error');
      return;
    }
    settings = await loadSettings();
    const missing = [!settings.deepgramApiKey && 'Deepgram', !settings.anthropicApiKey && 'Claude'].filter(Boolean);
    if (missing.length) keyMessage(`Copied. Still missing: your ${missing.join(' and ')} key. Paste it below.`, 'error');
    else keysDone('Your keys are in. Press Start when the call begins.');
  } finally {
    $('importBtn').disabled = false;
    render();
  }
}

async function saveKeys(e) {
  e.preventDefault();
  const dg = $('dgKey').value.trim();
  const an = $('anKey').value.trim();
  if (!dg && !an) {
    keyMessage('Paste a key first.', 'error');
    return;
  }
  if (an && !/^sk-ant-/.test(an)) {
    keyMessage('A Claude key starts with sk-ant-. Check that you pasted the whole key.', 'error');
    return;
  }
  const patch = { enterpriseMap: true };
  if (dg) patch.deepgramApiKey = dg;
  if (an) patch.anthropicApiKey = an;
  settings = await saveSettings(patch);
  $('dgKey').value = '';
  $('anKey').value = '';
  const missing = [!settings.deepgramApiKey && 'Deepgram', !settings.anthropicApiKey && 'Claude'].filter(Boolean);
  if (missing.length) keyMessage(`Saved. Still missing: your ${missing.join(' and ')} key.`, 'error');
  else keysDone('Your keys are saved. Press Start when the call begins.');
  render();
}

// ---------------------------------------------------------------------------
// Devices, and the level of the call's sound

async function unlockDeviceLabels() {
  await sawApp.mediaAccess().catch(() => false);
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of s.getTracks()) t.stop();
  } catch {
    /* labels stay generic until access is granted */
  }
}

function fill(sel, list, chosen, extra = []) {
  sel.replaceChildren(
    ...list.map((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `${d.kind === 'audioinput' ? 'Input' : 'Output'} ${i + 1}`;
      return o;
    }),
    ...extra.map(([value, text]) => {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = text;
      return o;
    }),
  );
  const values = [...sel.options].map((o) => o.value);
  if (chosen && values.includes(chosen)) sel.value = chosen;
}

async function refreshDevices() {
  const all = await navigator.mediaDevices.enumerateDevices();
  const inputs = all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
  const outputs = all.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'communications');
  const cable = inputs.find((d) => isCable(d.label));
  const before = $('inputDevice').value;
  fill($('inputDevice'), inputs, prefs.input || cable?.deviceId || 'default');
  const mics = inputs.filter((d) => !isCable(d.label) || info.testCable);
  fill($('micDevice'), mics, prefs.mic || mics.find((d) => d.deviceId === 'default')?.deviceId || mics[0]?.deviceId || '', [['', 'Don’t write down my microphone']]);
  const playable = outputs.filter((d) => !CABLE.test(d.label));
  const headphones = playable.find((d) => d.deviceId === 'default') || playable[0];
  fill($('outputDevice'), playable, prefs.output || headphones?.deviceId || 'default', [[NO_PLAY, 'Don’t play it here (I hear it already)']]);
  renderRouting();
  if (!pipeline && (!preview || before !== $('inputDevice').value)) startPreview();
}

function listeningToCable() {
  return isCable(labelOf($('inputDevice')));
}

function renderRouting() {
  const hint = $('routeHint');
  hint.classList.remove('warn');
  const cable = listeningToCable();
  $('micRow').classList.toggle('off', !cable);
  if (!cable) {
    hint.textContent = 'This is a microphone, not the call: the map will hear only this room. For Zoom or Teams, choose “CABLE Output” above, and set the call’s speaker to “CABLE Input”.';
    hint.classList.add('warn');
  } else if ($('outputDevice').value === NO_PLAY) {
    hint.textContent = 'The call isn’t played here. Choose your headphones if you hear nothing from the call.';
  } else {
    hint.textContent = 'In Zoom or Teams, set the speaker to “CABLE Input”. You hear the call here, on the device above.';
  }
}

function stopPreview() {
  if (!preview) return;
  clearInterval(preview.timer);
  for (const t of preview.stream.getTracks()) t.stop();
  preview.ctx.close().catch(() => {});
  preview = null;
  setMeter('callLevel', 0);
}

function startPreview() {
  previewing = previewing.catch(() => {}).then(openPreview);
  return previewing;
}

async function openPreview() {
  stopPreview();
  try {
    const id = $('inputDevice').value;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: id && id !== 'default' ? { exact: id } : undefined,
        // The call's sound as it is: no echo cancellation or noise suppression on a cable.
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const p = { stream, ctx, timer: 0 };
    p.timer = setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const x of buf) sum += x * x;
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
      const level = Math.max(0, Math.min(1, (db + 58) / 52));
      setMeter('callLevel', level ** 1.3);
      watchCallSound(level);
    }, 100);
    preview = p;
  } catch (e) {
    showError(`Couldn’t open “${labelOf($('inputDevice'))}”: ${e.message}`);
  }
}

/** No sound through the cable for a while into the call: the call app isn't playing into it. */
function watchCallSound(level) {
  if (!call || !listeningToCable()) return;
  const now = Date.now();
  if (level > 0.12) {
    call.heardAt = now;
    if (call.silent) {
      call.silent = false;
      render();
    }
    return;
  }
  if (call.silent || call.heardAt || now - call.startedAt < SILENT_CALL_MS) return;
  call.silent = true;
  showNotice('No sound from the call yet. In Zoom or Teams, set the speaker to “CABLE Input” (Zoom: Settings ▸ Audio ▸ Speaker. Teams: Settings ▸ Devices ▸ Speaker). What you say is still mapped.', 30000);
  render();
}

// ---------------------------------------------------------------------------
// Lines: both sides of the call go to the map

function addLine({ at, speaker, text, mine = false }) {
  const t = String(text || '').trim();
  if (!call || !t) return;
  lineCount += 1;
  heard.push({ speaker, text: t, mine });
  if (heard.length > 4) heard.splice(0, heard.length - 4);
  mapSession?.addLine({ at: at || Date.now(), speaker, text: t });
  renderHeard();
  render();
}

function onPipelineEvent(ev) {
  if (!call) return;
  switch (ev.kind) {
    case 'caption':
      if (ev.final && ev.caption) addLine({ at: ev.caption.startedAt, speaker: ev.caption.speakerLabel, text: ev.caption.original });
      break;
    case 'status':
      call.status = ev.status;
      render();
      break;
    case 'notice':
      // The pipeline's own words about rewriting and voices do not apply here.
      if (!/softening|rewrit|voice|Claude API key/i.test(ev.message || '')) showNotice(ev.message);
      break;
    case 'fatal':
      stop('error', ev.message);
      break;
    default:
      break;
  }
}

async function startMic() {
  const id = $('micDevice').value;
  if (mic || !pipeline || !id || !listeningToCable()) return;
  const m = new MicScribe({
    settings,
    workletUrl: new URL('/extension/lib/pcm-worklet.js', location.href).href,
    deviceId: id,
    onLine: ({ at, text }) => addLine({ at, speaker: settings?.myName || 'You', text, mine: true }),
    onLevel: (v) => setMeter('micLevel', v),
    onError: (e) => {
      showNotice(`Stopped writing down your microphone: ${e.message}`);
      stopMic();
    },
  });
  mic = m;
  try {
    await m.start();
  } catch (e) {
    if (mic === m) mic = null;
    await m.stop().catch(() => {});
    showNotice(`Couldn’t open your microphone: ${e.message}`);
  }
}

async function stopMic() {
  const m = mic;
  mic = null;
  setMeter('micLevel', 0);
  if (m) await m.stop().catch(() => {});
}

// ---------------------------------------------------------------------------
// The map

const mapStore = {
  load: async () => (await chrome.storage.local.get(MAP_KEY))[MAP_KEY] || null,
  save: (map) => chrome.storage.local.set({ [MAP_KEY]: map }),
  live: (state) => {
    chrome.storage.session.set({ [MAP_LIVE_KEY]: state }).catch(() => {});
  },
};

async function startMap() {
  if (mapSession || !call || !settings?.anthropicApiKey) return;
  const c = call;
  const m = new MapSession({
    mapper: new EnterpriseMapper({ apiKey: settings.anthropicApiKey, baseURL: settings.anthropicBaseUrl, model: settings.mapModel }),
    store: mapStore,
    discussion: { id: c.discussionId, title: callTitle(c.startedAt), host: c.host },
    emit: (ev) => {
      if (mapSession !== m && !(mapSession === null && m === lastMap)) return;
      mapState = { state: ev.state, message: ev.message || '', stats: ev.stats };
      render();
    },
    timing: info.fastMap ? { minLines: 1, minIntervalMs: 1500, maxWaitMs: 2500 } : MAP_TIMING,
  });
  mapSession = m;
  lastMap = m;
  mapState = { state: 'listening', message: '', stats: null };
  try {
    await m.start();
  } catch (e) {
    if (mapSession === m) mapSession = null;
    mapState = { state: 'error', message: `Couldn’t start the map: ${e.message}`, stats: null };
  }
  render();
}
let lastMap = null;

async function finishMap() {
  const m = mapSession;
  mapSession = null;
  if (!m) return;
  mapState = { ...(mapState || {}), state: 'finishing' };
  render();
  await m.finish().catch(() => {});
  render();
}

function renderMap() {
  const m = mapState;
  let text;
  if (!settings?.anthropicApiKey) text = 'The map needs your Claude key (above).';
  else if (!m) text = 'The map fills in as people talk. Press Start when the call begins.';
  else {
    const stats = m.stats ? statsLine(m.stats) : '';
    const mapped = stats && stats !== 'Nothing mapped yet' ? stats : '';
    text = m.state === 'error'
      ? m.message || 'The map ran into a problem.'
      : {
        listening: mapped ? `Mapping: ${mapped}` : 'Listening for the business…',
        updating: `Updating the map…${mapped ? ` ${mapped}` : ''}`,
        updated: mapped ? `Mapped: ${mapped}` : 'Nothing to map yet. It fills in as people describe the business.',
        finishing: 'Finishing the map…',
        ended: mapped ? `This call’s map: ${mapped}` : 'Nothing was mapped in this call.',
      }[m.state] || 'Enterprise map';
  }
  $('mapText').textContent = text;
  $('mapDot').className = `dot ${m?.state === 'error' ? 'warn' : pipeline && m && ['listening', 'updating', 'updated'].includes(m.state) ? 'live' : ''}`;
}

// ---------------------------------------------------------------------------
// The call as the map window sees it (its live badge, and "Ask the map")

function callView() {
  const c = call || lastCall;
  if (!c?.startedAt) return null;
  return {
    state: call ? 'live' : 'ended',
    startedAt: c.startedAt,
    endedAt: call ? 0 : c.endedAt || 0,
    title: callTitle(c.startedAt),
    host: c.host || 'desktop app',
    discussionId: c.discussionId || '',
    doc: null,
    notes: false,
    transcript: false,
  };
}

let mirrored = '';
function mirrorCall() {
  const view = callView();
  const json = JSON.stringify(view);
  if (json === mirrored) return;
  mirrored = json;
  chrome.storage.session.set({ callView: view }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Start and stop

async function start() {
  if (busy || pipeline) return;
  busy = true;
  showError('');
  render();
  try {
    await previewing;
    settings = await loadSettings();
    if (!settings.deepgramApiKey) throw new Error('Add your Deepgram key first (above). It writes down the call.');
    if (!settings.anthropicApiKey) throw new Error('Add your Claude key first (above). It draws the map.');
    if (!settings.enterpriseMap) settings = await saveSettings({ enterpriseMap: true });
    if (!preview) await startPreview();
    if (!preview) throw new Error('No sound input could be opened.');
    const fromCable = listeningToCable();
    const out = $('outputDevice').value;
    const play = fromCable && out !== NO_PLAY;
    // The engine without the polite parts: no rewriting (no Claude key here), no voice, and the
    // call's own sound at full volume to your headphones (only from a cable: a microphone would echo).
    const engine = normalizeSettings({ ...settings, anthropicApiKey: '', speak: false, originalVolume: 1 });
    engine.originalVolume = 1; // after normalizeSettings, which resets it for old settings
    const p = new Pipeline({
      stream: preview.stream.clone(),
      settings: engine,
      monitorOriginal: play,
      halfDuplex: false,
      host: {
        emit: onPipelineEvent,
        speakBrowser: async () => {},
        stopBrowser: () => {},
        workletUrl: new URL('/extension/lib/pcm-worklet.js', location.href).href,
        sinkId: play && out && out !== 'default' ? out : '',
      },
    });
    const startedAt = Date.now();
    call = { startedAt, host: labelOf($('inputDevice')) || 'desktop app', discussionId: `d-${startedAt}`, heardAt: 0, silent: false, status: 'starting' };
    heard = [];
    lineCount = 0;
    renderHeard();
    try {
      await p.start();
    } catch (e) {
      call = null;
      await p.stop().catch(() => {});
      throw e;
    }
    pipeline = p;
    call.status = 'listening';
    // Smile & Wave open too, and playing the call as well: you would hear it twice.
    if (play && (await sawApp.mainAppRunning?.().catch(() => false))) {
      showNotice('Smile & Wave is open too. If you hear the call twice, stop it there or quit it (right-click its icon by the clock ▸ Quit).', 25000);
    }
    lastCall = null;
    sawApp.sessionState({ running: true });
    clearInterval(timerId);
    timerId = setInterval(renderTimer, 1000);
    await startMap();
    startMic();
    sawApp.openMap();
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
  await stopMic();
  if (call) lastCall = { startedAt: call.startedAt, endedAt: Date.now(), host: call.host, discussionId: call.discussionId };
  call = null;
  sawApp.sessionState({ running: false });
  if (reason === 'error' && message) showError(message);
  render();
  await finishMap(); // the last update: what was said since the one before, and the call's boundary
  startPreview();
  render();
}

// ---------------------------------------------------------------------------
// Rendering

function renderTimer() {
  if (!call) return;
  const s = Math.floor((Date.now() - call.startedAt) / 1000);
  $('timer').textContent = `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}

function renderHeard() {
  $('heard').hidden = !heard.length;
  $('lines').replaceChildren(
    ...heard.map((l) => {
      const li = document.createElement('li');
      const b = document.createElement('b');
      b.textContent = `${l.speaker}:`;
      li.append(b, document.createTextNode(l.text.length > 220 ? `${l.text.slice(0, 219)}…` : l.text));
      return li;
    }),
  );
}

function render() {
  mirrorCall();
  renderKeys();
  renderMap();
  const running = Boolean(pipeline);
  const status = !running ? (busy ? 'starting' : 'idle') : call?.status || 'listening';
  $('dot').className = `dot ${running ? (status === 'reconnecting' || call?.silent ? 'warn' : 'live') : ''}`;
  $('statusText').textContent = running
    ? call?.silent
      ? 'Listening, but no sound from the call yet'
      : status === 'reconnecting'
        ? 'Reconnecting…'
        : `Listening${lineCount ? ` · ${lineCount} line${lineCount === 1 ? '' : 's'} heard` : ''}`
    : busy
      ? 'Starting…'
      : keysReady()
        ? 'Ready'
        : 'Add your keys to start';
  $('timer').hidden = !running;
  $('startBtn').hidden = running;
  $('startBtn').disabled = busy || !keysReady();
  $('startBtn').textContent = busy ? 'Starting…' : 'Start';
  $('stopBtn').hidden = !running;
  for (const id of ['inputDevice', 'micDevice', 'outputDevice']) $(id).disabled = running;
}

// ---------------------------------------------------------------------------

function wire() {
  $('startBtn').addEventListener('click', () => start());
  $('stopBtn').addEventListener('click', () => stop('user'));
  $('openMap').addEventListener('click', () => sawApp.openMap());
  $('importBtn').addEventListener('click', importKeys);
  $('keyForm').addEventListener('submit', saveKeys);
  $('changeKeys').addEventListener('click', () => {
    editingKeys = true;
    keyMessage('');
    render();
    $('dgKey').focus();
  });
  $('inputDevice').addEventListener('change', async () => {
    await savePrefs({ input: $('inputDevice').value });
    renderRouting();
    startPreview();
  });
  $('micDevice').addEventListener('change', () => savePrefs({ mic: $('micDevice').value }));
  $('outputDevice').addEventListener('change', async () => {
    await savePrefs({ output: $('outputDevice').value });
    renderRouting();
  });
  navigator.mediaDevices.addEventListener('devicechange', () => refreshDevices().catch(() => {}));
  // The tray's Start / Stop, and Stop when the app quits.
  sawApp.onCommand((cmd) => {
    if (cmd?.type === 'toggle') (pipeline ? stop('user') : start());
    else if (cmd?.type === 'stop' && pipeline) stop('user');
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    // "Ask the map" in the map window: MapSession skips the ones it has.
    if (area === 'session' && changes[MAP_ASKS_KEY] && mapSession) {
      const s = mapSession;
      for (const a of changes[MAP_ASKS_KEY].newValue || []) if (!a?.discussionId || a.discussionId === s.id) s.ask(a);
    }
    if (area === 'local' && changes.settings) {
      settings = normalizeSettings(changes.settings.newValue);
      render();
    }
  });
}

async function init() {
  wire();
  info = { ...info, ...(await sawApp.info().catch(() => ({}))) };
  $('version').textContent = info.version ? `v${info.version}` : '';
  settings = await loadSettings();
  if (!settings.enterpriseMap) settings = await saveSettings({ enterpriseMap: true });
  try {
    const stored = (await chrome.storage.local.get(PREFS_KEY))[PREFS_KEY];
    if (stored && typeof stored === 'object') prefs = { ...prefs, ...stored };
  } catch {
    /* first run */
  }
  // A map left from an earlier run shows its size on the card until a call starts.
  try {
    const map = normalizeMap(await mapStore.load());
    if (map.discussions.length) mapState = { state: 'ended', message: '', stats: mapStats(map, null) };
  } catch {
    /* nothing stored yet */
  }
  mainKeys = await sawApp.keys.mainApp().catch(() => mainKeys);
  render();
  await unlockDeviceLabels();
  await refreshDevices().catch((e) => showError(`Couldn’t list the sound devices: ${e.message}`));
  render();
}

init();
