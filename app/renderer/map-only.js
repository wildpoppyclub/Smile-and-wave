// Smile & Wave Map: the control window, and the engine of a call.
//
//   the call's sound (what this PC plays) ─┐
//                                          ├─ Deepgram (what is said) ─ MapSession ─ Claude ─ the map
//   your microphone ("You") ───────────────┘
//
// The same building blocks as Smile & Wave (Pipeline, MicScribe, MapSession),
// with the polite rewriting and the voice switched off. You hear the call as you
// always do; one that plays into a virtual cable is played to your headphones
// from here (call-sound.js). Every line goes to the map. The map
// window (extension/map/map.html?only=map) reads the map from storage and
// follows the call live; "Ask the map" there reaches the MapSession here.

import { applyUpdate, MAP_ASKS_KEY, MAP_LIVE_KEY, normalizeMap, startDiscussion, statsLine } from '/extension/lib/enterprise-map.js';
import { buildMapUserMessage, EnterpriseMapper } from '/extension/lib/enterprise-mapper.js';
import { MapSession } from '/extension/lib/map-session.js';
import { MicScribe } from '/extension/lib/mic-scribe.js';
import { Pipeline } from '/extension/lib/pipeline.js';
import { loadSettings, normalizeSettings, saveSettings } from '/extension/lib/settings.js';
import { CallSound, THIS_PC } from './call-sound.js';

const $ = (id) => document.getElementById(id);
const CABLE = /blackhole|cable output|vb-audio|virtual[ _-]?cable|loopback|soundflower|background music|voicemeeter|ishowu/i;
// A virtual cable's input (tests name a fake input to stand in for one: SAW_TEST_CABLE_LABEL).
const isCable = (label) => CABLE.test(label || '') || Boolean(info.testCable && String(label || '').toLowerCase().includes(info.testCable.toLowerCase()));
const PREFS_KEY = 'mapOnlyDevices';
const NO_PLAY = 'none'; // "Hear the call on": don't play it here
const SILENT_CALL_MS = 20000;
// A first sketch as soon as two lines are in, or 3 seconds after the first one (firstWaitMs in
// map-session.js); then an update every 8 seconds while people talk, as in Smile & Wave. Once
// something is mapped, a lone line waits at most 10 seconds.
const MAP_TIMING = { minLines: 2, minIntervalMs: 8000, maxWaitMs: 10000 };

let info = { platform: '', version: '' };
// What this computer and its usual virtual cable are called.
const onMac = () => info.platform === 'darwin';
const here = () => (onMac() ? 'this Mac' : 'this PC');
const cableIn = () => (onMac() ? '“BlackHole 2ch”' : '“CABLE Input”'); // the call's speaker
const cableOut = () => (onMac() ? '“BlackHole 2ch”' : '“CABLE Output”'); // the same cable, as an input here
// macOS asks before an app may hear what the Mac plays, and keeps the answer there.
const MAC_SOUND = 'System Settings ▸ Privacy & Security ▸ Screen & System Audio Recording ▸ System Audio Recording Only';
let settings = null;
let prefs = { input: '', mic: '', output: '' };
let preview = null; // a CallSound: the call's sound, open before and during a call (its level)
let soundBlocked = false; // macOS has not let the app hear the Mac's sound
let macAsks = false; // macOS is asking whether it may: nothing goes on until that is answered
let cableId = ''; // the virtual cable's output, when this PC has one
let previewing = Promise.resolve();
let pipeline = null;
let mic = null;
let mapSession = null;
let mapState = null; // { state, message, stats }
let call = null; // { startedAt, host, heardAt, silent, status }
let lastCall = null; // { startedAt, endedAt, host, discussionId, mapId }
let busy = false;
let timerId = 0;
let heard = []; // the last few lines, for "Last heard"
let lineCount = 0;
let callSpeakers = new Map(); // names given to this call's voices in the Calls window ("Speaker 1" -> "Andrew, Volt")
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
    else keysDone(r.map ? `Your keys are in, and your map from Smile & Wave too: “${r.map.name}”. Press Start when the call begins.` : 'Your keys are in. Press Start when the call begins.');
    if (r.map) library = await sawApp.maps.list().catch(() => library);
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
  const before = $('inputDevice').value;
  const cableBefore = cableId;
  cableId = inputs.find((d) => isCable(d.label))?.deviceId || '';
  // Where the computer lets the app hear what it plays, there is nothing to set up, and that is the choice.
  const pc = info.pcSound ? [{ deviceId: THIS_PC, label: `${here().replace('this', 'This')}’s sound (nothing to set up)` }] : [];
  fill($('inputDevice'), [...pc, ...inputs], prefs.input || pc[0]?.deviceId || cableId || 'default');
  const mics = inputs.filter((d) => !isCable(d.label) || info.testCable);
  fill($('micDevice'), mics, prefs.mic || mics.find((d) => d.deviceId === 'default')?.deviceId || mics[0]?.deviceId || '', [['', 'Don’t write down my microphone']]);
  const playable = outputs.filter((d) => !CABLE.test(d.label));
  const headphones = playable.find((d) => d.deviceId === 'default') || playable[0];
  fill($('outputDevice'), playable, prefs.output || headphones?.deviceId || 'default', [[NO_PLAY, 'Don’t play it here (I hear it already)']]);
  renderRouting();
  if (!pipeline && (!preview || before !== $('inputDevice').value || (listeningToPc() && cableId !== cableBefore))) startPreview();
}

const listeningToPc = () => $('inputDevice').value === THIS_PC;
const listeningToCable = () => isCable(labelOf($('inputDevice')));
/** The call itself is listened to, not this room: your microphone is the other side of it. */
const listeningToCall = () => listeningToPc() || listeningToCable();

function renderRouting() {
  const hint = $('routeHint');
  hint.classList.remove('warn');
  const pc = listeningToPc();
  // With “This PC’s sound” you hear the call as you always do, unless it plays into the cable.
  const asAlways = pc && !preview?.cableOn;
  $('micRow').classList.toggle('off', !listeningToCall());
  $('outputRow').hidden = asAlways;
  if (asAlways) {
    hint.textContent = `Join the call as you always do. The map hears everything ${here()} plays, so music and other sounds too.`;
  } else if (!listeningToCall()) {
    hint.textContent = `This is a microphone, not the call: the map will hear only this room. ${info.pcSound ? `For a call on ${here()}, choose “${here().replace('this', 'This')}’s sound” above.` : `For Zoom, Teams or Google Meet, choose ${cableOut()} above, and set the call’s speaker to ${cableIn()}.`}`;
    hint.classList.add('warn');
  } else if ($('outputDevice').value === NO_PLAY) {
    hint.textContent = 'The call isn’t played here. Choose your headphones if you hear nothing from the call.';
  } else if (pc) {
    hint.textContent = `The call’s speaker is set to ${cableIn()}. That works too: you hear it here, on the device above.`;
  } else {
    hint.textContent = `In Zoom, Teams or Google Meet, set the speaker to ${cableIn()}. You hear the call here, on the device above.`;
  }
}

/**
 * With “This PC’s sound”, a call that plays into the cable would be silent to you: it is played here,
 * during a call and before it. Not before a call while Smile & Wave is open: it may be playing it.
 */
async function playCable() {
  const p = preview;
  if (!p || !listeningToPc()) return;
  const out = $('outputDevice').value;
  const wanted = out !== NO_PLAY && p.cableOn && (Boolean(pipeline) || !(await smileAndWaveOpen()));
  if (preview !== p) return;
  if (wanted) await p.play(out === 'default' ? '' : out);
  else if (out === NO_PLAY) await p.play(null);
  if (wanted && pipeline) warnTwice();
}

const smileAndWaveOpen = () => sawApp.mainAppRunning?.().catch(() => false) ?? Promise.resolve(false);

/** Smile & Wave is open too, and may be playing the call as well: you would hear it twice. */
async function warnTwice() {
  if (!call || call.warned || !(await smileAndWaveOpen()) || !call) return;
  call.warned = true;
  showNotice(`Smile & Wave is open too. If you hear the call twice, ${listeningToPc() ? 'choose “Don’t play it here” under “Hear the call on”' : `stop it there or quit it (${onMac() ? 'its icon in the menu bar' : 'right-click its icon by the clock'} ▸ Quit)`}.`, 25000);
}

function stopPreview() {
  if (!preview) return;
  preview.close();
  preview = null;
  setMeter('callLevel', 0);
}

function startPreview() {
  previewing = previewing.catch(() => {}).then(openPreview);
  return previewing;
}

async function openPreview() {
  stopPreview();
  // The first time, macOS puts a question on the screen and the sound opens only once it is answered.
  const asking = onMac() && listeningToPc() ? setTimeout(() => {
    macAsks = true;
    showNotice('macOS is asking whether Smile & Wave Map may record your system audio. That is how it hears the call: choose Allow.', 0);
    reportState();
  }, 1500) : 0;
  try {
    const p = new CallSound({
      id: $('inputDevice').value,
      cableId,
      onLevel: (level) => {
        setMeter('callLevel', level ** 1.3);
        watchCallSound(level);
      },
      onCable: () => {
        renderRouting();
        playCable();
      },
    });
    preview = await p.open();
    if (soundBlocked) showError('');
    soundBlocked = false;
  } catch (e) {
    soundBlocked = onMac() && listeningToPc();
    showError(soundBlocked
      ? `macOS doesn’t let this app hear the Mac’s sound yet. Turn on Smile & Wave Map in ${MAC_SOUND}, then press Start.`
      : `Couldn’t open “${labelOf($('inputDevice'))}”: ${e.message}`);
  }
  clearTimeout(asking);
  if (macAsks) {
    macAsks = false;
    showNotice('');
    reportState();
  }
  renderRouting();
}

/** No sound for a while into the call: nobody has spoken yet, or the call plays somewhere else. */
function watchCallSound(level) {
  if (!call || !listeningToCall()) return;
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
  if (listeningToPc()) showNotice(`No sound from ${here()} yet. That’s normal until the others speak. If they are speaking, check that the call is on ${here()} and not muted${onMac() ? `, and that Smile & Wave Map is on in ${MAC_SOUND}` : ''}. What you say is still mapped.`, 30000);
  else showNotice(`No sound from the call yet. In Zoom, Teams or Google Meet, set the speaker to ${cableIn()} (Zoom: Settings ▸ Audio ▸ Speaker. Teams: Settings ▸ Devices ▸ Speaker. Google Meet: ⋮ ▸ Settings ▸ Audio ▸ Speaker). What you say is still mapped.`, 30000);
  render();
}

// ---------------------------------------------------------------------------
// Lines: both sides of the call go to the map

function addLine({ at, speaker, text, mine = false }) {
  const t = String(text || '').trim();
  if (!call || !t) return;
  const when = at || Date.now();
  // The call's file keeps each line as heard; the map and "Last heard" get the name given to that voice.
  saveToCall((id) => sawApp.calls.appendLines(id, [{ at: when, speaker, text: t, mine }]));
  const who = callSpeakers.get(speaker) || speaker;
  lineCount += 1;
  heard.push({ speaker: who, text: t, mine });
  if (heard.length > 4) heard.splice(0, heard.length - 4);
  const line = { at: when, speaker: who, text: t };
  recent.push(line);
  if (recent.length > 12) recent.splice(0, recent.length - 12);
  mapSession?.addLine(line);
  renderHeard();
  render();
}

/** Something for this call's file (made at Start), in the order asked. */
function saveToCall(fn, c = call) {
  if (!c?.record) return Promise.resolve();
  return c.record.then((r) => (r ? fn(r.id) : null)).catch(() => {});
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
  if (mic || !pipeline || !id || !listeningToCall()) return;
  const m = new MicScribe({
    settings,
    workletUrl: new URL('/extension/lib/pcm-worklet.js', location.href).href,
    deviceId: id,
    // The call plays in another app, and a loud headset reaches its own microphone: without this,
    // what the others say is written down a second time, as yours.
    echo: { ideal: 'all' },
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
// The maps: many of them (app/map-library.js). A call feeds one map and one
// session in it at a time: the one shown in the map window. Switching there
// (another map, another session, or a new named one) switches the feed: from
// that moment new lines go to the new place, and the place it left gets its
// last update in the background.

let library = { maps: [], active: '', mainAppMap: false };
let target = null; // { mapId, sessionId, title } what the call feeds now
const callSessions = new Map(); // mapId -> this call's own session in that map
let recent = []; // the last lines, both sides: context for a session that takes over
const askedIds = new Set(); // "Ask the map" requests already taken
let finishing = 0; // maps still getting their last update (a stopped call, a session left mid-call, a request)
let closing = null; // the call's session getting its last update after Stop: it still speaks for the map window

/** What the main process needs to know: quitting waits while anything is still being finished. */
let reported = '';
function reportState() {
  const s = { running: Boolean(pipeline), busy: Boolean(pipeline) || (busy && !macAsks) || finishing > 0, mapId: target?.mapId || '', sessionId: target?.sessionId || '' };
  const sig = JSON.stringify(s);
  if (sig === reported) return;
  reported = sig;
  sawApp.sessionState(s);
}

/** Count something being finished while it runs. */
async function track(promise) {
  finishing += 1;
  reportState();
  try {
    return await promise;
  } finally {
    finishing -= 1;
    reportState();
  }
}
const offlineAsks = []; // requests answered between calls, and how they went
let offlineChain = Promise.resolve();

const mapNameOf = (id) => library.maps.find((m) => m.id === id)?.name || 'Untitled map';

function publishLive(state) {
  chrome.storage.session.set({ [MAP_LIVE_KEY]: state }).catch(() => {});
}

function storeFor(mapId, owns) {
  return {
    load: async () => (await sawApp.maps.get(mapId))?.map || null,
    save: (map) => sawApp.maps.save(mapId, map),
    // Only the session the call feeds speaks for the map window; one that is finishing keeps quiet.
    live: (state) => {
      if (owns()) publishLive({ ...state, mapId });
    },
  };
}

// What the map is told about who uses the app (MapSession's `context`): your companies' mail
// domains, so a name misheard on a call is spelled as they spell it. Read from the installed
// Smile & Wave at each Start, and before a request between calls; none without it.
const mapContext = { orgDomains: [] };
async function readOrgDomains() {
  mapContext.orgDomains = (await sawApp.mainAppDomains?.().catch(() => [])) || [];
}

function newMapSession({ mapId, sessionId, title, keep }) {
  const m = new MapSession({
    mapper: new EnterpriseMapper({ apiKey: settings.anthropicApiKey, baseURL: settings.anthropicBaseUrl, model: settings.mapModel }),
    store: storeFor(mapId, () => mapSession === m || closing === m),
    discussion: { id: sessionId, title, host: call?.host || '', keep },
    emit: (ev) => {
      if (mapSession !== m) return;
      mapState = { state: ev.state, message: ev.message || '', stats: ev.stats };
      render();
    },
    timing: info.fastMap ? { minLines: 1, minIntervalMs: 1500, maxWaitMs: 2500 } : MAP_TIMING,
    context: mapContext,
  });
  m.mapId = mapId;
  return m;
}

/**
 * From now on the call feeds { mapId, sessionId?, title?, keep? }. Without a session: this
 * call's own session in that map ("Call · date, time"), made the first time.
 */
async function feed(next = {}) {
  if (!call || !settings?.anthropicApiKey) return;
  const mapId = next.mapId || target?.mapId;
  if (!mapId) return;
  let { sessionId, title = '', keep = false } = next;
  if (!sessionId) {
    sessionId = callSessions.get(mapId) || `d-${call.startedAt}`;
    callSessions.set(mapId, sessionId);
    title = callTitle(call.startedAt);
  }
  if (target && target.mapId === mapId && target.sessionId === sessionId) return;
  const old = mapSession;
  const before = target;
  const from = Date.now();
  const m = newMapSession({ mapId, sessionId, title, keep });
  mapSession = m;
  target = { mapId, sessionId, title };
  mapState = { state: 'listening', message: '', stats: null };
  render();
  try {
    await m.start();
    if (mapSession === m) {
      m.addContext(recent); // what was said just before, so the new place starts in the conversation
      target.title = m.map.discussions.find((d) => d.id === sessionId)?.title || title;
    }
  } catch (e) {
    // The switch didn't happen: the call goes on feeding where it was, with the lines said meanwhile.
    if (mapSession === m) {
      m.stop();
      mapSession = old;
      target = before;
      if (!next.sessionId && callSessions.get(mapId) === sessionId && !old) callSessions.delete(mapId);
      for (const l of m.fresh.splice(0)) old?.addLine(l);
      showNotice(`Couldn’t switch to that map: ${e.message}. The call is still drawing where it was.`, 20000);
      render();
      return;
    }
  }
  // The call's file keeps where its lines went from now on (not when the switch failed: it returned above).
  if (mapSession === m) {
    const place = { mapId, sessionId, title: target.title, from };
    saveToCall((id) => sawApp.calls.addFeed(id, place));
  }
  // The place it left: its last lines and its boundary, in the background.
  if (old && old !== mapSession) track(old.finish().catch(() => {}));
  render();
}

async function finishMap() {
  const m = mapSession;
  mapSession = null;
  if (!m) return;
  closing = m;
  mapState = { ...(mapState || {}), state: 'finishing' };
  render();
  try {
    await m.finish().catch(() => {});
  } finally {
    if (closing === m) closing = null;
  }
  mapState = { ...(mapState || {}), state: 'ended' };
  render();
}

/** "Ask the map": to the call's session while it is fed, otherwise answered here between calls. */
function routeAsks(list) {
  for (const a of Array.isArray(list) ? list : []) {
    if (!a?.id || askedIds.has(a.id)) continue;
    askedIds.add(a.id);
    const fed = call && mapSession && target && (!a.mapId || a.mapId === target.mapId) && (!a.discussionId || a.discussionId === target.sessionId);
    if (fed) mapSession.ask(a);
    else if (a.mapId) askBetweenCalls(a);
  }
}

function publishOffline(mapId, discussionId, state, changes = null) {
  if (call) return; // a call's own live state wins
  publishLive({
    mapId, discussionId, state, message: '', at: Date.now(), offline: true,
    lastChanges: changes ? { ...changes, at: Date.now() } : { added: [], touched: [], removed: [], at: 0 },
    asks: offlineAsks.filter((x) => x.mapId === mapId).map(({ id, who, text, at, status, note }) => ({ id, who, text, at, status, note })),
  });
}

function askBetweenCalls(a) {
  const entry = { id: a.id, who: a.who || 'You', text: String(a.text || ''), at: Number(a.at) || Date.now(), status: 'queued', note: '', mapId: a.mapId };
  offlineAsks.push(entry);
  if (offlineAsks.length > 20) offlineAsks.splice(0, offlineAsks.length - 20);
  publishOffline(a.mapId, a.discussionId || '', 'listening');
  offlineChain = offlineChain.then(() => runOfflineAsk(a, entry)).catch(() => {});
}

function runOfflineAsk(a, entry) {
  return track(answerOffline(a, entry));
}

async function answerOffline(a, entry) {
  const fail = (note) => {
    entry.status = 'failed';
    entry.note = note;
    publishOffline(a.mapId, a.discussionId || '', 'updated');
  };
  settings = await loadSettings();
  if (!settings.anthropicApiKey) return fail('Add your Claude key first.');
  const got = await sawApp.maps.get(a.mapId).catch(() => null);
  if (!got) return fail('Couldn’t open that map. Nothing was changed.');
  let base = normalizeMap(got.map);
  let discId = a.discussionId && base.discussions.some((d) => d.id === a.discussionId) ? a.discussionId : '';
  let made = null;
  if (!discId) {
    // No session to put it in: a notes session of its own.
    const at = Date.now();
    discId = `s-${at}`;
    made = { id: discId, title: `Notes · ${callTitle(at).replace(/^Call · /, '')}`, startedAt: at };
    base = startDiscussion(base, made);
  }
  entry.status = 'working';
  publishOffline(a.mapId, discId, 'updating');
  const mapper = new EnterpriseMapper({ apiKey: settings.anthropicApiKey, baseURL: settings.anthropicBaseUrl, model: settings.mapModel });
  await readOrgDomains();
  const userContent = buildMapUserMessage({ map: base, discussionId: discId, requests: [{ at: entry.at, who: entry.who, text: entry.text }], context: mapContext });
  const { update, refusal, error } = await mapper.update({ userContent, effort: 'low' });
  if (error) return fail(error.message);
  if (refusal) return fail('Claude declined this request.');
  // Merged into the map as it is now (it may have changed meanwhile).
  const again = await sawApp.maps.get(a.mapId).catch(() => null);
  if (!again) return fail('Couldn’t read the map to add the answer. Nothing was changed.');
  let current = normalizeMap(again.map);
  if (made && !current.discussions.some((d) => d.id === discId)) current = startDiscussion(current, made);
  const at = Date.now();
  const { map: next, changes } = applyUpdate(current, update, { discussionId: discId, at });
  const d = next.discussions.find((x) => x.id === discId);
  if (d && !d.endedAt) d.endedAt = at; // between calls: nothing stays live
  await sawApp.maps.save(a.mapId, next);
  const changed = (changes.added?.length || 0) + (changes.touched?.length || 0) + (changes.removed?.length || 0);
  entry.status = 'done';
  entry.note = changed ? '' : 'Nothing on the map changed.';
  publishOffline(a.mapId, discId, 'updated', changes);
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
        ended: mapped ? `Last call: ${mapped}` : 'The map fills in as people talk. Press Start when the call begins.',
      }[m.state] || 'Enterprise map';
  }
  $('mapText').textContent = text;
  $('mapDot').className = `dot ${m?.state === 'error' ? 'warn' : pipeline && m && ['listening', 'updating', 'updated'].includes(m.state) ? 'live' : ''}`;
  // Which map, and while a call is on, which session it feeds.
  const feedTo = target && pipeline ? `${mapNameOf(target.mapId)} ▸ ${target.title || 'this call'}` : '';
  $('feedText').textContent = feedTo ? `Feeding: ${feedTo}` : library.active ? `Map: ${mapNameOf(library.active)}` : '';
  $('feedText').title = feedTo ? 'Switch maps or sessions in the map window (Ctrl+K): the call feeds what is shown there.' : '';
  $('importMap').hidden = !library.mainAppMap;
}

async function importMap() {
  $('importMap').disabled = true;
  try {
    const r = await sawApp.maps.importFromMainApp();
    if (r?.ok) {
      showNotice(`Your map from Smile & Wave is in: “${r.entry?.name || 'Map from Smile & Wave'}”. Open the map to see it.`, 15000);
      if (r.entry?.id && !pipeline) await sawApp.maps.setActive(r.entry.id).catch(() => {});
    } else showNotice(r?.error || 'Couldn’t bring the map in.', 15000);
  } finally {
    $('importMap').disabled = false;
    library = await sawApp.maps.list().catch(() => library);
    render();
  }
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
    discussionId: call ? target?.sessionId || '' : c.discussionId || '',
    mapId: call ? target?.mapId || '' : c.mapId || '',
    callId: call ? call.id || '' : c.callId || '',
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
    if (!preview) throw new Error(soundBlocked ? $('error').textContent : 'No sound input could be opened.');
    const out = $('outputDevice').value;
    const play = listeningToCable() && out !== NO_PLAY;
    // The engine without the polite parts: no rewriting (no Claude key here), no voice, and the
    // call's own sound at full volume to your headphones, from a cable only: a microphone would
    // echo, and what this PC plays you hear already (playCable does it for a call in the cable).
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
    call = { startedAt, host: listeningToPc() ? here().replace('this', 'This') : labelOf($('inputDevice')) || 'desktop app', heardAt: 0, silent: false, status: 'starting' };
    heard = [];
    recent = [];
    lineCount = 0;
    callSessions.clear();
    target = null;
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
    // The call as a file of its own (the Calls window): its lines and the maps it feeds go in as they come.
    callSpeakers = new Map();
    const made = call;
    made.record = sawApp.calls.create({ startedAt, host: made.host }).then((r) => {
      made.id = r?.id || '';
      return r;
    }).catch(() => null);
    if (play) await warnTwice();
    playCable();
    lastCall = null;
    reportState();
    clearInterval(timerId);
    timerId = setInterval(renderTimer, 1000);
    // The map shown in the map window. A session made there for this call (named, nothing in it
    // yet) is fed; otherwise the call gets its own session in that map.
    library = await sawApp.maps.list().catch(() => library);
    await readOrgDomains();
    let mapId = library.active || library.maps.find((x) => !x.archived)?.id || '';
    if (!mapId) mapId = (await sawApp.maps.create({ name: 'My map' })).id;
    const view = (await chrome.storage.session.get('mapView').catch(() => ({})))?.mapView;
    const prepared = view && view.mapId === mapId && view.sessionId && view.fresh ? view : null;
    await feed(prepared ? { mapId, sessionId: prepared.sessionId, title: prepared.title, keep: true } : { mapId });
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
  finishing += 1; // busy until the map's last update is in (quitting waits for it)
  try {
    await stopCall(reason, message);
  } finally {
    finishing -= 1;
    reportState();
  }
}

async function stopCall(reason, message) {
  const p = pipeline;
  pipeline = null;
  clearInterval(timerId);
  if (p) await p.stop().catch(() => {});
  await stopMic();
  if (call) {
    lastCall = { startedAt: call.startedAt, endedAt: Date.now(), host: call.host, discussionId: target?.sessionId || '', mapId: target?.mapId || '', callId: call.id || '' };
    const { endedAt } = lastCall;
    // The call's file: it ended now, and its feed with it (quitting waits for this).
    track(saveToCall((id) => sawApp.calls.end(id, endedAt)));
  }
  call = null;
  reportState();
  if (reason === 'error' && message) showError(message);
  render();
  await finishMap(); // the last update: what was said since the one before, and the session's boundary
  target = null;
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
  reportState();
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
  for (const id of ['inputDevice', 'micDevice']) $(id).disabled = running;
  $('outputDevice').disabled = running && !listeningToPc(); // a call in the cable can move to another device
}

// ---------------------------------------------------------------------------

function wire() {
  $('startBtn').addEventListener('click', () => start());
  $('stopBtn').addEventListener('click', () => stop('user'));
  $('openMap').addEventListener('click', () => sawApp.openMap());
  $('importMap').addEventListener('click', importMap);
  $('openCalls').addEventListener('click', () => sawApp.openCalls(call?.id ? { callId: call.id } : lastCall?.callId ? { callId: lastCall.callId } : {}));
  // Names given to this call's voices in the Calls window: the map uses them from the next line on.
  sawApp.calls.onChanged((c) => {
    if (call?.id && c?.id === call.id && c.speakers) callSpeakers = new Map(Object.entries(c.speakers));
  });
  sawApp.maps.onIndex((i) => {
    library = i || library;
    render();
  });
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
    playCable();
  });
  navigator.mediaDevices.addEventListener('devicechange', () => refreshDevices().catch(() => {}));
  // Back from System Settings, where the Mac's sound was allowed meanwhile.
  window.addEventListener('focus', () => {
    if (soundBlocked && !pipeline && !busy) startPreview();
  });
  // The tray's Start / Stop, and Stop when the app quits.
  sawApp.onCommand((cmd) => {
    if (cmd?.type === 'toggle') (pipeline ? stop('user') : start());
    else if (cmd?.type === 'stop' && pipeline) stop('user');
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    // "Ask the map" in the map window: to the call's session, or answered between calls.
    if (area === 'session' && changes[MAP_ASKS_KEY]) routeAsks(changes[MAP_ASKS_KEY].newValue);
    // The map window switched map or session (or made a new one): the call feeds that from now on.
    if (area === 'session' && changes.mapFeed?.newValue && call) feed(changes.mapFeed.newValue);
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
  library = await sawApp.maps.list().catch(() => library);
  // Requests already on the list from before this window opened are not taken again.
  try {
    const old = (await chrome.storage.session.get(MAP_ASKS_KEY))?.[MAP_ASKS_KEY];
    for (const a of Array.isArray(old) ? old : []) if (a?.id) askedIds.add(a.id);
  } catch {
    /* none */
  }
  mainKeys = await sawApp.keys.mainApp().catch(() => mainKeys);
  render();
  await unlockDeviceLabels();
  await refreshDevices().catch((e) => showError(`Couldn’t list the sound devices: ${e.message}`));
  render();
}

init();
