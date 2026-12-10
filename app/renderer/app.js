// Main window of the desktop app: picks the audio devices, runs the same
// Pipeline as the Chrome extension, and feeds the floating captions window.
// It also writes down your own microphone, keeps the live Google Doc of the
// call, and connects Zoom/Teams and Google with one button.

import { meetAddonUrl } from '/extension/lib/join-link.js';
import { speakWithChrome, stopChromeSpeech } from '/extension/lib/chrome-tts.js';
import { MODELS, TTS_PROVIDERS, VOICE_CHARACTERS } from '/extension/lib/constants.js';
import { MAP_ASKS_KEY, MAP_KEY, MAP_LIVE_KEY, mapStats, normalizeMap, statsLine } from '/extension/lib/enterprise-map.js';
import { EnterpriseMapper } from '/extension/lib/enterprise-mapper.js';
import { docIdFromLink, docUrl, GoogleDocsClient } from '/extension/lib/gdocs.js';
import { LiveDoc } from '/extension/lib/live-doc.js';
import { MapSession } from '/extension/lib/map-session.js';
import { createPointer, sharePointer, writePointer } from '/extension/lib/meet-pointer.js';
import { MicScribe } from '/extension/lib/mic-scribe.js';
import { NotesComposer } from '/extension/lib/notes-composer.js';
import { buildOdt, odtFilename } from '/extension/lib/odt.js';
import { WorkspacePublisher, buildSnapshot, createWorkspace, shareWithAccount } from '/extension/lib/workspace-share.js';
import { Pipeline } from '/extension/lib/pipeline.js';
import { loadSettings, missingKeys, normalizeSettings, overlayPrefs, saveSettings } from '/extension/lib/settings.js';
import { formatTranscript, transcriptFilename } from '/extension/lib/transcript.js';
import { paintRanges } from '/extension/ui/controls.js';

const $ = (id) => document.getElementById(id);
let CABLE = /blackhole|cable output|vb-audio|virtual[ _-]?cable|loopback|soundflower|background music|voicemeeter|ishowu/i;
const PREFS_KEY = 'appDevices';

// The free virtual audio driver that carries the call app's sound to us, per OS.
const CABLE_HELP = {
  win32: {
    label: 'Download VB-CABLE',
    url: 'https://vb-audio.com/Cable/',
    todo: 'Carries Zoom or Teams sound into Smile & Wave. Smile & Wave installs it for you: Windows asks for permission, then whether to install the device software.',
    speaker: 'CABLE Input',
    installer: true,
  },
  darwin: {
    label: 'Download BlackHole',
    url: 'https://existential.audio/blackhole/',
    todo: 'Carries Zoom or Teams sound into Smile & Wave. Install BlackHole 2ch, then choose it as the speaker in your call app.',
    speaker: 'BlackHole 2ch',
  },
  linux: {
    command: 'pactl load-module module-null-sink sink_name=virtual_cable sink_properties=device.description=Virtual_Cable',
    todo: 'Carries the call app\'s sound into Smile & Wave. Copy the command, run it in a terminal, then choose Virtual_Cable as the speaker in your call app.',
    speaker: 'Virtual_Cable',
  },
};

let settings = null;
let info = { platform: '', shortcut: 'Alt+Shift+S', version: '' };
// micOn: write down your own microphone too; liveNotes: a Google Doc for each call;
// callDone/callSeen: Zoom or Teams sends its sound to the cable (you said so / we heard it).
// wizard: { step, app, closed, finished }, where the setup wizard got to.
let prefs = { input: '', output: '', captions: true, wizard: null, mic: '', micOn: true, liveNotes: true, callDone: false, callSeen: false };
let pipeline = null;
let session = null;
let transcript = [];
let busy = false;
let preview = null;
let previewing = Promise.resolve(); // the input preview being opened: Start waits for it (see startPreview)
let markReady = null;
// init() is done: prefs, settings, Google's status and the device list are in. Start waits for it.
const ready = new Promise((resolve) => {
  markReady = resolve;
});
let cableLabel = null; // the virtual cable's input label, once one is found
let timerId = 0;
let cableInfo = null; // what the main process knows about VB-CABLE (Windows)
let cableUi = { stage: 'idle', message: '', pack: 0 }; // install progress shown in the cable step
let cableUpdate = null; // { latest, installedVersion } when a newer VB-CABLE is out
let deviceIssue = ''; // a default Windows device that points at the cable
let mic = null; // writes down your own microphone during a call (MicScribe)
let micSeq = 0;
let liveDoc = null; // the call's Google Doc (LiveDoc)
let docState = null; // { documentId, state, title, url, lines, message } for the doc line
let docStarting = Promise.resolve(); // the call's Google Doc being made (see startDoc)
let mapSession = null; // the call's enterprise map (MapSession)
let lastNotes = ''; // the call's latest AI notes (from its Google Doc)
let lastCall = null; // { startedAt, endedAt, host, discussionId } of the call that ended
let callLines = []; // the call's final lines, both sides, for the shared workspace (whatever keepTranscript says)
let publisher = null; // the shared workspace that people the doc is shared with follow (WorkspacePublisher)
let mapState = null; // { state, message, stats } for the map line
let mapShown = null; // the MapSession the map line follows (the last call's while it finishes)
let mapSummary = ''; // what the whole stored map holds, for the Enterprise map row
let google = { configured: false, connected: false, email: '', signingIn: false };
let connecting = false; // the Connect button is working through its steps
let showGoogleSetup = false;
let updateState = { state: 'idle', version: '', percent: 0 };
let updateAsked = false; // the version was clicked: say what the check found
let loudFrames = 0; // the cable carried sound for this many frames in a row
let listenSeen = 0; // the number of the last Start listening link taken (the main process sends each a few times)
let listenChain = Promise.resolve(); // one link at a time
// Your other Google accounts that every call is shared with, so the Google Meet add-on can open
// calls as them. The list is the main process's: an account gets on it only through its system dialog.
let meetAccounts = [];
// Who this call's docs went to, and whom Google refused them (with Google's message).
let meetShared = { key: '', done: new Set(), failed: new Map() };
let shareChain = Promise.resolve(); // one share run at a time (see shareWithMeet)
// The Google Meet pointer of each Google account (see "The Google Meet pointer" below): its doc id
// per connected address, as kept in the local settings; the jobs that make, share and write it,
// one at a time, from when init has read the kept ids; and the call it was last pointed at.
let pointerIds = {};
let pointerChain = ready;
let pointed = null; // { run, owner, notesId, workspaceId, title, startedAt }

// ---------------------------------------------------------------------------
// Small helpers

function showError(message) {
  $('errorBox').textContent = message || '';
  $('errorBox').hidden = !message;
}

let noticeTimer = null;
function showNotice(message, ms = 9000) {
  $('noticeBox').textContent = message || '';
  $('noticeBox').hidden = !message;
  clearTimeout(noticeTimer);
  if (message) noticeTimer = setTimeout(() => showNotice(''), ms);
}

function band(v) {
  if (v >= 7.5) return 'var(--hot)';
  if (v >= 5) return 'var(--heated)';
  if (v >= 2.5) return 'var(--tense)';
  return 'var(--calm)';
}

/** The original-audio slider reads Off at zero. */
function volumeLabel(percent) {
  const n = Math.round(Number(percent));
  return n > 0 ? `${n}%` : 'Off';
}

function selectedLabel(sel) {
  return sel.selectedOptions[0]?.textContent || '';
}

function cableHelp() {
  // The VB-CABLE installer path (Windows; the tests fake it on other systems).
  if (cableInfo?.supported) return CABLE_HELP.win32;
  return CABLE_HELP[info.platform] || CABLE_HELP.linux;
}

let saveChain = Promise.resolve();
function update(patch) {
  saveChain = saveChain.then(() => saveSettings(patch)).then((next) => {
    settings = next;
    render();
  });
  return saveChain;
}

async function savePrefs(patch) {
  prefs = { ...prefs, ...patch };
  await chrome.storage.local.set({ [PREFS_KEY]: prefs });
}

// ---------------------------------------------------------------------------
// Live waveform of the chosen input (grey while idle, green while filtering)

const wave = { levels: [], lastPush: 0, level: 0 };
const BAR = 2;
const GAP = 2;

function sizeWave() {
  const c = $('wave');
  const dpr = window.devicePixelRatio || 1;
  c.width = Math.round(c.clientWidth * dpr);
  c.height = Math.round(c.clientHeight * dpr);
  drawWave();
}

function pushLevel(level) {
  wave.level = level;
  $('wave').dataset.level = String(Math.round(level * 100));
  const now = performance.now();
  if (now - wave.lastPush < 45) return;
  wave.lastPush = now;
  wave.levels.push(level);
  if (wave.levels.length > 400) wave.levels.splice(0, wave.levels.length - 400);
  drawWave();
}

function drawWave() {
  const c = $('wave');
  const ctx = c.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = c.width;
  const h = c.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = getComputedStyle(c).color;
  const step = (BAR + GAP) * dpr;
  const count = Math.floor(w / step);
  const levels = wave.levels.slice(-count);
  const pad = count - levels.length;
  for (let i = 0; i < count; i++) {
    const v = i < pad ? 0 : levels[i - pad];
    const bh = Math.max(2 * dpr, v * (h - 4 * dpr));
    const x = w - (count - i) * step + GAP * dpr;
    ctx.beginPath();
    ctx.roundRect(x, (h - bh) / 2, BAR * dpr, bh, BAR * dpr);
    ctx.fill();
  }
}

// ---------------------------------------------------------------------------
// Devices and the input preview

async function unlockDeviceLabels() {
  await sawApp.mediaAccess().catch(() => false);
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of s.getTracks()) t.stop();
  } catch {
    /* labels stay generic until access is granted */
  }
}

function fillSelect(sel, list, chosen) {
  sel.replaceChildren(
    ...list.map((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `${d.kind === 'audioinput' ? 'Input' : 'Output'} ${i + 1}`;
      return o;
    }),
  );
  if (chosen && list.some((d) => d.deviceId === chosen)) sel.value = chosen;
}

async function refreshDevices() {
  const all = await navigator.mediaDevices.enumerateDevices();
  const inputs = all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
  const outputs = all.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'communications');
  const cable = inputs.find((d) => CABLE.test(d.label));
  cableLabel = cable?.label || null;
  fillSelect($('inputDevice'), inputs, prefs.input || cable?.deviceId || 'default');
  const headphones = outputs.find((d) => d.deviceId === 'default' && !CABLE.test(d.label)) || outputs.find((d) => !CABLE.test(d.label));
  fillSelect($('outputDevice'), outputs, prefs.output || headphones?.deviceId || 'default');
  fillSelect($('wzOutput'), outputs, $('outputDevice').value);
  // Your real microphone: never the cable (the system default, unless that is the cable).
  const mics = inputs.filter((d) => !CABLE.test(d.label));
  fillSelect($('micDevice'), mics, prefs.mic || mics.find((d) => d.deviceId === 'default')?.deviceId || mics[0]?.deviceId || '');
  // Installing a cable can make it the system default, which silences your
  // speakers (and the built-in voice) or your microphone in the call.
  const defaultOut = outputs.find((d) => d.deviceId === 'default');
  const defaultIn = all.find((d) => d.kind === 'audioinput' && d.deviceId === 'default');
  if (defaultOut && CABLE.test(defaultOut.label)) {
    deviceIssue = `${info.platform === 'win32' ? 'Windows' : 'Your computer'} is sending all sound to the virtual cable, so you would hear nothing. In Sound settings, choose your headphones or speakers as the output.`;
  } else if (defaultIn && CABLE.test(defaultIn.label)) {
    deviceIssue = 'Your default microphone is the virtual cable, so people on the call may not hear you. In Sound settings, choose your real microphone as the input.';
  } else {
    deviceIssue = '';
  }
  renderRouting();
  render();
  if (!pipeline) startPreview();
}

function renderRouting() {
  const hint = $('routingHint');
  const input = selectedLabel($('inputDevice'));
  const output = selectedLabel($('outputDevice'));
  hint.classList.remove('warn');
  if (CABLE.test(output)) {
    hint.textContent = 'Play to is the virtual cable, so you would hear nothing. Choose your headphones.';
    hint.classList.add('warn');
  } else if (CABLE.test(input)) {
    hint.textContent = `Set your call app's speaker to ${cableHelp().speaker}, and wear headphones.`;
  } else {
    hint.textContent = cableLabel
      ? `This is a microphone, so Smile & Wave would rewrite what you say (a test). To filter Zoom or Teams, listen to ${cableLabel}.`
      : 'This is a microphone, so Smile & Wave would rewrite what you say (a test). To filter Zoom or Teams, it needs the virtual cable: click Setup at the top.';
    hint.classList.add('warn');
  }
  $('inputName').textContent = input;
  renderMic();
}

function listeningToCable() {
  return CABLE.test(selectedLabel($('inputDevice')));
}

function renderMic() {
  const cable = listeningToCable();
  const usable = cable && $('micDevice').options.length > 0;
  $('micRow').classList.toggle('off', !usable);
  $('micDevice').disabled = !usable || Boolean(pipeline);
  $('micOn').disabled = !usable;
  $('micOn').checked = usable && prefs.micOn;
  const name = settings?.myName || 'You';
  $('micHint').textContent = !cable
    ? 'Your microphone is written down when you listen to Zoom or Teams through the cable.'
    : prefs.micOn
      ? `What you say goes into the transcript and live notes as “${name}”. It is never rewritten or played back.`
      : 'Turn on to put what you say in the transcript and live notes too.';
}

/** Zoom or Teams is evidently playing into the cable: that side is connected. */
function noticeCallSound(level) {
  if (prefs.callSeen || !listeningToCable()) return;
  loudFrames = level > 0.25 ? loudFrames + 1 : 0;
  if (loudFrames > 30) {
    savePrefs({ callSeen: true }).then(render);
  }
}

/**
 * During a call: if nothing has come in through the cable yet, the call app
 * isn't playing into it (its speaker is still your speakers or headset), so
 * nothing from the other side can be rewritten, voiced, written down or mapped.
 * Your own microphone still is. Say so, and only that. Once the cable has
 * carried sound in this call it is connected: a quiet stretch after that is
 * nobody else talking, and the warning does not come back.
 */
const SILENT_CALL_MS = 20000;
function watchCallSound(level) {
  if (!session || session.paused || !listeningToCable()) return;
  const now = Date.now();
  if (level > 0.12) {
    session.callHeardAt = now;
    if (session.callSilent) {
      session.callSilent = false;
      render();
    }
    return;
  }
  if (session.callSilent || session.callHeardAt || now - session.startedAt < SILENT_CALL_MS) return;
  session.callSilent = true;
  const mine = mic ? ` What you say is still written down${mapSession ? ' and mapped' : ''}.` : '';
  showNotice(`No sound from the other side yet, so there is nothing to rewrite.${mine} If they are talking, set your call app's speaker to ${cableHelp().speaker} (Google Meet: ⋮ ▸ Settings ▸ Audio ▸ Speaker), and wear headphones. For Google Meet in Chrome, the Chrome extension needs no cable.`, 30000);
  render();
}

function stopPreview() {
  if (!preview) return;
  cancelAnimationFrame(preview.raf);
  for (const t of preview.stream.getTracks()) t.stop();
  preview.ctx.close().catch(() => {});
  preview = null;
  pushLevel(0);
}

async function openInput() {
  const id = $('inputDevice').value;
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: id && id !== 'default' ? { exact: id } : undefined,
      // Raw call audio: no echo cancellation or noise suppression on a cable.
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });
}

/**
 * Open the input preview (the waveform). One at a time, and Start waits for the one being
 * opened: two opened at once would leave an input stream open that nothing ever closes.
 */
function startPreview() {
  previewing = previewing.catch(() => {}).then(openPreview);
  return previewing;
}

async function openPreview() {
  stopPreview();
  try {
    const stream = await openInput();
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    preview = { stream, ctx, raf: 0 };
    const tick = () => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const x of buf) sum += x * x;
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
      const level = Math.max(0, Math.min(1, (db + 58) / 52));
      pushLevel(level ** 1.3);
      noticeCallSound(level);
      wzLevel(level);
      watchCallSound(level);
      preview.raf = requestAnimationFrame(tick);
    };
    tick();
  } catch (e) {
    showError(`Could not open “${selectedLabel($('inputDevice'))}”: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Setup wizard: full-window screens, one instruction each, with a picture of
// what to click. Shown on first run and whenever the Deepgram key is missing;
// where you got to is kept in prefs.wizard, so it picks up where you left it.

function keyProblem(field, key) {
  if (!key) return 'Paste a key first.';
  if (/\s/.test(key)) return 'Keys have no spaces. Check that you copied all of it.';
  if (field === 'deepgramApiKey' && key.startsWith('sk-ant-')) return 'That is a Claude key. Paste it in the next step.';
  if (field === 'anthropicApiKey' && !key.startsWith('sk-ant-') && !settings?.anthropicBaseUrl) return 'Claude keys start with sk-ant-.';
  return '';
}

const WZ_STEPS = ['welcome', 'deepgram', 'claude', 'cable', 'speaker', 'test', 'output', 'chrome-open', 'chrome-dev', 'chrome-drag', 'chrome-pin', 'done'];
const WZ_CHAPTERS = { welcome: 'Welcome', deepgram: 'Your keys', claude: 'Your keys', cable: 'Call sound', speaker: 'Call sound', test: 'Call sound', output: 'Call sound', done: 'All set' };
const WZ_KEYS = { deepgram: { field: 'deepgramApiKey', id: 'Deepgram' }, claude: { field: 'anthropicApiKey', id: 'Claude' } };
const CALL_APPS = {
  zoom: { title: 'Zoom · Settings', side: ['General', 'Video', 'Audio', 'Share screen'], on: 'Audio', path: ['Settings', 'Audio', 'Speaker'] },
  teams: { title: 'Teams · Settings', side: ['General', 'Accounts', 'Privacy', 'Devices'], on: 'Devices', path: ['Settings', 'Devices', 'Speaker'] },
  meet: { title: 'Meet · Settings', side: ['Audio', 'Video', 'General'], on: 'Audio', path: ['⋮', 'Settings', 'Audio', 'Speaker'] },
  other: { title: 'Settings', side: ['General', 'Audio', 'Video'], on: 'Audio', path: ['Settings', 'Audio', 'Speaker'] },
};
const OS_SPEAKERS = { win32: 'Speakers (Realtek Audio)', darwin: 'MacBook Speakers', linux: 'Built-in Audio' };
const METER_BARS = 28;

let wz = { open: false, step: 'welcome', heard: false, frames: 0, lit: -1, chrome: null, poll: 0 };
let wizardArt = null; // app/renderer/wizard-art.js, when it is there: drawn pictures for some screens

function keyReady() {
  return Boolean(settings?.deepgramApiKey);
}

/**
 * The cable is how this app hears calls here: the call app was set to play into it (you said
 * so, or its sound came through it), or setup was left at the cable step; and "Listen to" is not
 * a microphone you chose (one that is here). Then a missing cable is what setup is for, and setup
 * comes back by itself at the start (see init).
 */
function cableExpected() {
  const w = wzSaved();
  const micChosen = Boolean(prefs.input) && !listeningToCable() && [...$('inputDevice').options].some((o) => o.value === prefs.input);
  return !micChosen && Boolean(prefs.callDone || prefs.callSeen || (w.step === 'cable' && !w.closed && !w.finished));
}

function wzSaved() {
  return prefs.wizard || {};
}

function saveWizard(patch) {
  return savePrefs({ wizard: { ...wzSaved(), ...patch } });
}

/** Open the wizard at a step: by default where you left it (or the start, once finished). */
function openWizard(step) {
  const saved = wzSaved();
  let s = step || (saved.finished ? 'welcome' : saved.step) || 'welcome';
  if (!WZ_STEPS.includes(s)) s = 'welcome';
  if (!keyReady() && WZ_STEPS.indexOf(s) > WZ_STEPS.indexOf('deepgram')) s = 'deepgram';
  wz.open = true;
  goStep(s);
}

function closeWizard({ finished = false } = {}) {
  if (!keyReady()) return;
  wz.open = false;
  saveWizard({ closed: true, ...(finished ? { finished: true } : {}) });
  render();
  $('openSetup').focus();
}

function goStep(step) {
  wz.step = step;
  wz.lit = -1;
  if (step === 'test') {
    wz.heard = false;
    wz.frames = 0;
    useCableInput();
  }
  for (const k of Object.values(WZ_KEYS)) $(`wz${k.id}Error`).hidden = true;
  // The Chrome steps, once shown (in setup, offered at a start, or asked for), are never offered again.
  saveWizard({ step, closed: false, ...(step.startsWith('chrome-') ? { chromeShown: true } : {}) });
  render();
  const h = document.querySelector(`.wz-screen[data-screen="${step}"] h1`);
  h?.focus({ preventScroll: true });
  $('wzBody').scrollTop = 0;
}

/** The test listens to the cable: pick it as the input if something else is chosen. */
async function useCableInput() {
  if (!cableLabel || listeningToCable()) return;
  const opt = [...$('inputDevice').options].find((o) => o.textContent === cableLabel);
  if (!opt) return;
  $('inputDevice').value = opt.value;
  await savePrefs({ input: opt.value });
  renderRouting();
  if (!pipeline) startPreview();
}

function wzFoot() {
  switch (wz.step) {
    case 'welcome': return { next: 'Start' };
    case 'deepgram': return { next: 'Continue' };
    case 'claude': return { next: 'Continue', skip: settings?.anthropicApiKey ? '' : 'Skip' };
    case 'cable': return { next: 'Next', disabled: !cableLabel, skip: cableLabel ? '' : 'Skip for now' };
    case 'speaker': return { next: "I've set it", skip: 'Not now' };
    case 'test': return { next: 'Next', disabled: !wz.heard, skip: wz.heard ? '' : 'Skip test' };
    case 'chrome-pin': return { next: 'Next', skip: '' };
    case 'done': return { next: 'Finish' };
    default: return wz.step.startsWith('chrome-') ? { next: 'Next', skip: 'Skip Chrome' } : { next: 'Next' };
  }
}

function stepAfter(step) {
  return WZ_STEPS[Math.min(WZ_STEPS.length - 1, WZ_STEPS.indexOf(step) + 1)];
}

/** Save the key pasted on this screen (checked as before); true when there is one to go on with. */
async function wzSaveKey(step) {
  const { field, id } = WZ_KEYS[step];
  const input = $(`wz${id}Key`);
  const error = $(`wz${id}Error`);
  const key = input.value.trim();
  if (!key && settings?.[field]) return true;
  const problem = keyProblem(field, key);
  error.textContent = problem;
  error.hidden = !problem;
  if (problem) {
    input.focus();
    return false;
  }
  input.value = '';
  await update({ [field]: key });
  return true;
}

let wzBusy = false;
async function wzNext() {
  if (wzBusy) return;
  wzBusy = true;
  try {
    const s = wz.step;
    if (WZ_KEYS[s] && !(await wzSaveKey(s))) return;
    if (s === 'cable' && !cableLabel) return;
    if (s === 'test' && !wz.heard) return;
    if (s === 'speaker') await savePrefs({ callDone: true });
    if (s === 'done') return closeWizard({ finished: true });
    goStep(stepAfter(s));
  } finally {
    wzBusy = false;
  }
}

function wzSkip() {
  goStep(wz.step.startsWith('chrome-') ? 'done' : stepAfter(wz.step));
}

function wzBack() {
  const i = WZ_STEPS.indexOf(wz.step);
  if (i > 0) goStep(WZ_STEPS[i - 1]);
}

/** The cable's live level on the test screen (fed by the input preview). */
function wzLevel(level) {
  if (!wz.open || wz.step !== 'test') return;
  const cable = listeningToCable();
  const lit = cable ? Math.round(Math.min(1, level * 1.15) * METER_BARS) : 0;
  if (lit !== wz.lit) {
    wz.lit = lit;
    $('wzMeter').querySelectorAll('i').forEach((b, i) => b.classList.toggle('on', i < lit));
  }
  if (!cable || wz.heard) return;
  wz.frames = level > 0.25 ? wz.frames + 1 : 0;
  if (wz.frames > 20) {
    wz.heard = true;
    render();
  }
}

function renderWizard() {
  const open = wz.open;
  $('wizard').hidden = !open;
  $('appwin').hidden = open;
  $('openSetup').hidden = open;
  if (!open) return;
  const step = wz.step;
  const i = WZ_STEPS.indexOf(step);
  for (const el of document.querySelectorAll('.wz-screen')) el.hidden = el.dataset.screen !== step;
  const bar = $('wzBar');
  if (bar.children.length !== WZ_STEPS.length) bar.replaceChildren(...WZ_STEPS.map(() => document.createElement('i')));
  [...bar.children].forEach((b, n) => (b.className = n < i ? 'done' : n === i ? 'now' : ''));
  bar.setAttribute('aria-valuemax', String(WZ_STEPS.length));
  bar.setAttribute('aria-valuenow', String(i + 1));
  $('wzChapter').textContent = WZ_CHAPTERS[step] || 'Chrome extension · optional';
  $('wzCount').textContent = `${i + 1} of ${WZ_STEPS.length}`;
  $('wzClose').hidden = !keyReady();
  const foot = wzFoot();
  $('wzBack').hidden = i === 0;
  $('wzNext').textContent = foot.next;
  $('wzNext').disabled = Boolean(foot.disabled);
  $('wzSkip').textContent = foot.skip || '';
  $('wzSkip').hidden = !foot.skip;

  for (const [s, k] of Object.entries(WZ_KEYS)) $(`wz${k.id}Saved`).hidden = !settings?.[k.field] || s !== step;
  for (const el of document.querySelectorAll('.cable-speaker')) el.textContent = cableHelp().speaker;
  if (step === 'cable') renderWizardCable();
  if (step === 'speaker') renderWizardSpeaker();
  if (step === 'test') {
    const meter = $('wzMeter');
    if (!meter.children.length) {
      meter.replaceChildren(...Array.from({ length: METER_BARS }, (_, n) => {
        const b = document.createElement('i');
        b.style.height = `${Math.round(22 + 74 * Math.sin(Math.PI * ((n + 0.5) / METER_BARS)) ** 1.4)}%`;
        return b;
      }));
    }
    const cable = Boolean(cableLabel);
    $('wzTestNoCable').hidden = cable;
    $('wzTestOk').hidden = !wz.heard;
    $('wzMeterState').textContent = !cable ? 'No virtual cable yet' : wz.heard ? 'Sound is coming through' : `Listening to ${shortCable(cableLabel)}…`;
    meter.parentElement.classList.toggle('heard', wz.heard);
    meter.parentElement.classList.toggle('off', !cable);
  }
  if (step === 'chrome-dev') $('wzChromeNotOpened').hidden = !wz.chrome || wz.chrome.opened;
  if (step === 'chrome-drag') {
    if (wz.chrome?.folder) sawApp.chrome.copyFolder().catch(() => {}); // for Load unpacked
    $('wzChromePathBox').hidden = !wz.chrome?.folder;
    $('wzChromeFolder').textContent = wz.chrome?.folder || '';
  }
  pollCable();
  if (wizardArt) drawWizardArt();
}

function renderWizardCable() {
  const help = cableHelp();
  const installer = cableInstallerOn();
  const busyNow = CABLE_BUSY.includes(cableUi.stage);
  const os = installer || info.platform === 'win32' ? 'win' : info.platform === 'darwin' ? 'mac' : 'linux';
  const restart = !cableLabel && installer && cableUi.stage === 'restart';
  const pic = cableLabel ? 'found' : restart ? 'restart' : os;
  for (const v of document.querySelectorAll('.wz-screen[data-screen="cable"] .pic-variant')) v.classList.toggle('on', v.dataset.pic === pic);
  $('wzCableFound').textContent = cableLabel || '';
  let title;
  let text;
  if (cableLabel) {
    title = 'The virtual cable is ready';
    text = `Found ${shortCable(cableLabel)}. Next, your call app sends its sound into it.`;
  } else if (restart) {
    title = 'Restart your PC';
    text = cableStepText();
  } else if (os === 'win') {
    title = 'Install VB-CABLE';
    text = ['declined', 'failed', 'missing'].includes(cableUi.stage)
      ? cableStepText()
      : 'A free audio driver that carries your call\'s sound into Smile & Wave. Windows asks for permission: click Yes, then Install.';
  } else if (os === 'mac') {
    title = 'Download BlackHole 2ch';
    text = 'A free audio driver that carries your call\'s sound into Smile & Wave. Download it, open the installer and click Install.';
  } else {
    title = 'Create the virtual cable';
    text = 'Copy this command, paste it in a terminal and press Enter. It makes a Virtual_Cable speaker for your call app.';
  }
  $('wzCableTitle').textContent = title;
  $('wzCableText').textContent = text;
  $('wzCableText').hidden = busyNow && !cableLabel;
  $('wzCableBusy').hidden = !busyNow || Boolean(cableLabel);
  $('wzCableStage').textContent = CABLE_STAGES[cableUi.stage] || '';
  $('wzCableInstall').hidden = cableLabel || !installer || busyNow || restart;
  $('wzCableInstall').textContent = ['declined', 'failed', 'missing'].includes(cableUi.stage) ? 'Try again' : 'Install VB-CABLE';
  // BlackHole's download page; on Windows, VB-Audio's, as a fallback after a failure.
  const link = !cableLabel && help.url && (!installer || cableUi.stage === 'failed');
  $('wzCableLink').hidden = !link;
  if (help.url) {
    $('wzCableLink').href = help.url;
    $('wzCableLinkLabel').textContent = installer ? help.label : os === 'mac' ? 'Download BlackHole 2ch' : help.label;
  }
  $('wzCableCopy').hidden = cableLabel || !help.command;
  $('wzCableCmdBox').hidden = cableLabel || !help.command;
  $('wzCableCmd').textContent = help.command || '';
  const waiting = !cableLabel && !busyNow && !restart && (!installer || cableUi.stage !== 'idle');
  $('wzCableWait').hidden = !waiting || installer;
  $('wzCableWaitText').textContent = `Waiting for ${help.speaker === 'Virtual_Cable' ? 'Virtual_Cable' : help.speaker}… this screen moves on by itself.`;
  $('wzCableCredit').hidden = !installer && info.platform !== 'win32';
}

function renderWizardSpeaker() {
  const appId = CALL_APPS[wzSaved().app] ? wzSaved().app : 'zoom';
  const a = CALL_APPS[appId];
  for (const t of document.querySelectorAll('.wz-tabs [role="tab"]')) {
    const on = t.dataset.app === appId;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
  }
  $('wzSpeakerPic').setAttribute('aria-labelledby', `wzTab-${appId}`);
  const sep = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 6.5 5.5 5.5-5.5 5.5"/></svg>';
  $('wzSpkPath').innerHTML = a.path.map((p) => `<span class="crumb">${p}</span>`).join(sep);
  $('wzSpkPath').setAttribute('aria-label', `Click ${a.path.join(', then ')}`);
  $('wzMeetHint').hidden = appId !== 'meet';
  if (!$('mkSpkTitle')) return; // wizard-art.js drew this picture
  $('mkSpkTitle').textContent = a.title;
  $('mkSpkSide').replaceChildren(...a.side.map((name) => {
    const li = document.createElement('li');
    li.textContent = name;
    if (name === a.on) li.className = 'on';
    return li;
  }));
  const usual = OS_SPEAKERS[info.platform] || OS_SPEAKERS.linux;
  $('mkSpkNow').textContent = usual;
  $('mkSpkOther1').textContent = usual;
}

/** While the cable screen waits (Mac, Linux, after an install), look for the cable now and then. */
function pollCable() {
  const want = wz.open && wz.step === 'cable' && !cableLabel && !CABLE_BUSY.includes(cableUi.stage);
  if (want && !wz.poll) {
    wz.poll = setInterval(async () => {
      if (await cablePresent()) refreshDevices();
    }, 2500);
  } else if (!want && wz.poll) {
    clearInterval(wz.poll);
    wz.poll = 0;
  }
}

/** Pictures from wizard-art.js replace the built-in ones where it has them. */
let artDrawn = '';
function drawWizardArt() {
  const a = wizardArt;
  const device = cableHelp().speaker;
  const appId = CALL_APPS[wzSaved().app] ? wzSaved().app : 'zoom';
  const key = `${wz.step}|${appId}|${device}`;
  if (key === artDrawn) return;
  artDrawn = key;
  const put = (id, fn, ...args) => {
    if (typeof fn !== 'function') return;
    try {
      const svg = fn(...args);
      if (svg) $(id).innerHTML = svg;
    } catch (e) {
      console.warn('wizard art:', e);
    }
  };
  if (wz.step === 'speaker') put('wzSpeakerPic', a.speakerArt, { app: appId, device });
  if (wz.step === 'cable') put('wzArtCable', a.cableInstallArt);
  if (wz.step === 'chrome-dev') put('wzArtDev', a.devModeArt);
  if (wz.step === 'chrome-drag') put('wzArtDrag', a.dragFolderArt);
  if (wz.step === 'chrome-pin') put('wzArtPin', a.pinArt);
}

/** A short chime on the chosen output, to check you hear the polite voice there. */
async function playTestSound() {
  const ctx = new AudioContext();
  const id = $('outputDevice').value;
  if (id && id !== 'default' && ctx.setSinkId) await ctx.setSinkId(id).catch(() => {});
  const t = ctx.currentTime;
  for (const [i, f] of [660, 880].entries()) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0, t + i * 0.18);
    g.gain.linearRampToValueAtTime(0.18, t + i * 0.18 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.18 + 0.5);
    o.connect(g).connect(ctx.destination);
    o.start(t + i * 0.18);
    o.stop(t + i * 0.18 + 0.55);
  }
  setTimeout(() => ctx.close().catch(() => {}), 1200);
}

function wireWizard() {
  $('openSetup').addEventListener('click', () => openWizard());
  $('wzNext').addEventListener('click', wzNext);
  $('wzBack').addEventListener('click', wzBack);
  $('wzSkip').addEventListener('click', wzSkip);
  $('wzClose').addEventListener('click', () => closeWizard());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && wz.open && keyReady() && !e.defaultPrevented) closeWizard();
  });
  for (const [step, k] of Object.entries(WZ_KEYS)) {
    $(`wz${k.id}Form`).addEventListener('submit', (e) => {
      e.preventDefault();
      wzNext();
    });
    // Pasting the key is enough: it's checked and saved, and the next screen comes up.
    $(`wz${k.id}Key`).addEventListener('paste', () => setTimeout(() => wz.step === step && $(`wz${k.id}Key`).value.trim() && wzNext(), 0));
  }
  $('wzCableInstall').addEventListener('click', () => installCable());
  $('wzCableCopy').addEventListener('click', async () => {
    await navigator.clipboard.writeText(cableHelp().command || '').catch(() => {});
    $('wzCableCopy').textContent = 'Copied';
    setTimeout(() => ($('wzCableCopy').textContent = 'Copy command'), 1500);
  });
  const tabs = [...document.querySelectorAll('.wz-tabs [role="tab"]')];
  for (const t of tabs) {
    t.addEventListener('click', async () => {
      await saveWizard({ app: t.dataset.app });
      render();
    });
    t.addEventListener('keydown', (e) => {
      const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      const next = tabs[(tabs.indexOf(t) + d + tabs.length) % tabs.length];
      next.focus();
      next.click();
    });
  }
  $('wzOutput').addEventListener('change', async () => {
    $('outputDevice').value = $('wzOutput').value;
    await savePrefs({ output: $('wzOutput').value });
    renderRouting();
  });
  $('wzTone').addEventListener('click', () => playTestSound().catch(() => {}));
  $('wzChromeOpen').addEventListener('click', async () => {
    if (await addChrome()) goStep('chrome-dev');
  });
  $('wzChromeShow').addEventListener('click', () => sawApp.chrome.showFolder());
  $('wzChromeCopyUrl').addEventListener('click', async () => {
    await navigator.clipboard.writeText('chrome://extensions/').catch(() => {});
    $('wzChromeCopyUrl').textContent = 'Copied';
    setTimeout(() => { $('wzChromeCopyUrl').textContent = 'Copy'; }, 2000);
  });
  import('./wizard-art.js').then((m) => {
    wizardArt = m;
    render();
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// VB-CABLE (Windows): installed by the app itself, from the copy it ships with
// or a newer one from vb-audio.com.

const CABLE_STAGES = {
  checking: 'Checking vb-audio.com for the newest VB-CABLE…',
  downloading: 'Downloading VB-CABLE from vb-audio.com…',
  verifying: "Checking VB-Audio's signature…",
  installing: 'Installing VB-CABLE. Windows asks for permission: click Yes, then Install.',
  waiting: 'Installed. Waiting for Windows to add the CABLE devices…',
};

function cableInstallerOn() {
  return Boolean(cableInfo?.supported && cableHelp().installer);
}

function cableStepText() {
  if (cableLabel) return `Found ${cableLabel}. In Zoom or Teams, set the speaker to ${cableHelp().speaker}.`;
  if (!cableInstallerOn()) return cableHelp().todo;
  switch (cableUi.stage) {
    case 'restart':
      return 'VB-CABLE is installed. Restart your PC to finish, then open Smile & Wave again.';
    case 'declined':
      return "Windows didn't get permission to install VB-CABLE. Click Install and choose Yes.";
    case 'failed':
      return `Couldn't install VB-CABLE${cableUi.message ? `: ${cableUi.message}` : '.'} Try again, or install it yourself from vb-audio.com.`;
    case 'missing':
      return "VB-CABLE still isn't showing after the restart. Install it again.";
    default:
      return cableHelp().todo;
  }
}

async function cablePresent() {
  const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  return all.some((d) => d.kind === 'audioinput' && CABLE.test(d.label));
}

/** Watch for the CABLE devices after an install. Windows often adds them within seconds. */
async function waitForCable(ms = 30000) {
  ms ||= 30000;
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await cablePresent()) return true;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

async function installCable() {
  if (!cableInstallerOn() || ['checking', 'downloading', 'verifying', 'installing', 'waiting'].includes(cableUi.stage)) return;
  cableUi = { stage: 'checking', message: '', pack: 0 };
  if (!cableLabel && !(wz.open && wz.step === 'cable')) openWizard('cable'); // show how it's going
  render();
  const updating = Boolean(cableLabel); // the old cable stays in use until the PC restarts
  const r = await sawApp.cable.install();
  if (r?.ok && updating) {
    cableUi = { stage: 'restart', message: '', pack: r.pack };
    render();
  } else if (r?.ok) {
    cableUi = { stage: 'waiting', message: '', pack: r.pack };
    render();
    const found = await waitForCable(cableInfo?.waitMs);
    cableUi = { stage: found ? 'done' : 'restart', message: '', pack: r.pack };
    if (found) {
      prefs.input = ''; // pick the new CABLE Output automatically
      await savePrefs({ input: '' });
      cableUpdate = null;
      showNotice(`VB-CABLE is installed. In Zoom or Teams, set the speaker to ${cableHelp().speaker}.`, 15000);
    }
    await refreshDevices();
  } else {
    cableUi = { stage: r?.reason === 'declined' ? 'declined' : 'failed', message: r?.message || '', pack: 0 };
    render();
  }
}

/** First open of this version: install VB-CABLE if it's missing, or look for a newer one. */
async function autoCable() {
  if (!cableInstallerOn()) return;
  cableInfo = await sawApp.cable.info();
  const rec = cableInfo.record || {};
  if (!cableLabel) {
    // Mid-setup, the wizard's cable screen installs it when you get there.
    if (wz.open && wz.step !== 'cable') return;
    if (rec.autoTried !== info.version) {
      await sawApp.cable.remember({ autoTried: info.version });
      installCable();
    } else if (rec.installedAt) {
      cableUi = { stage: rec.installedAt > cableInfo.bootedAt ? 'restart' : 'missing', message: '', pack: rec.installedPack || 0 };
      if (!wz.open) openWizard('cable');
      render();
    }
    return;
  }
  if (rec.checkedFor === info.version) {
    cableUpdate = rec.update || null;
  } else {
    const c = await sawApp.cable.check();
    cableUpdate = c?.updateAvailable ? { latest: c.latest, installedVersion: c.installedVersion } : null;
  }
  render();
}

function renderCableBanners() {
  const busy = ['checking', 'downloading', 'verifying', 'installing', 'waiting'].includes(cableUi.stage);
  const showUpdate = Boolean(cableUpdate && cableLabel);
  $('cableUpdate').hidden = !showUpdate;
  if (showUpdate) {
    $('cableUpdateText').textContent = busy
      ? CABLE_STAGES[cableUi.stage]
      : cableUi.stage === 'restart'
        ? 'VB-CABLE is updated. Restart your PC to finish.'
        : `A newer VB-CABLE is out${cableUpdate.latest ? ` (package ${cableUpdate.latest})` : ''}. You have version ${cableUpdate.installedVersion}.`;
    $('cableUpdateBtn').hidden = busy || cableUi.stage === 'restart';
  }
  $('deviceWarning').hidden = !deviceIssue;
  if (deviceIssue) {
    $('deviceWarningText').textContent = deviceIssue;
    $('deviceWarningBtn').textContent = 'Open Sound settings';
  }
}

// ---------------------------------------------------------------------------
// Connect: one button for Zoom/Teams (the cable) and Google (live notes)

const CABLE_BUSY = ['checking', 'downloading', 'verifying', 'installing', 'waiting'];

function callReady() {
  return Boolean(cableLabel) && (prefs.callDone || prefs.callSeen);
}

function shortCable(label) {
  return String(label || '').replace(/\s*\(.*\)\s*$/, '') || label;
}

function showConnectError(message) {
  $('connectError').textContent = message || '';
  $('connectError').hidden = !message;
}

function connectLabel() {
  const call = !callReady();
  const g = !google.connected;
  if (call && g) return 'Connect Zoom, Teams & Google';
  return g ? 'Connect Google' : 'Connect Zoom & Teams';
}

/** The one button: VB-CABLE if missing, then Google, then the one setting in Zoom or Teams. */
async function connectAll() {
  if (connecting) return;
  connecting = true;
  showConnectError('');
  render();
  try {
    if (!cableLabel && cableInstallerOn() && !['restart', ...CABLE_BUSY].includes(cableUi.stage)) await installCable();
    if (!google.connected) {
      if (google.configured) await connectGoogle();
      else showGoogleSetup = true;
    }
    if (!callReady() && !(wz.open && wz.step === 'cable')) openWizard(cableLabel ? 'speaker' : 'cable');
  } finally {
    connecting = false;
    render();
  }
}

async function refreshGoogle() {
  google = { ...google, ...(await sawApp.google.status()) };
  render();
}

async function connectGoogle() {
  showConnectError('');
  google = { ...google, signingIn: true };
  render();
  const r = await sawApp.google.connect();
  google = { configured: r.configured, connected: r.connected, email: r.email || '', signingIn: false };
  if (r.ok) {
    showGoogleSetup = false;
    await savePrefs({ liveNotes: true });
    showNotice(pipeline ? 'Google is connected: this call is going into a Google Doc.' : 'Google is connected: each call goes into a Google Doc.');
    if (pipeline) startDoc();
  } else if (r.reason === 'not_configured') {
    showGoogleSetup = true;
  } else if (r.reason !== 'cancelled') {
    showConnectError(r.error);
  }
  render();
}

async function googleButton() {
  if (google.signingIn) {
    google = { ...google, ...(await sawApp.google.cancel()), signingIn: false };
  } else if (google.connected) {
    await stopDoc();
    google = { ...google, ...(await sawApp.google.disconnect()) };
  } else if (!google.configured) {
    showGoogleSetup = !showGoogleSetup;
  } else {
    await connectGoogle();
    return;
  }
  render();
}

async function saveGoogleClient(e) {
  e.preventDefault();
  const error = $('googleClientError');
  const r = await sawApp.google.setClient($('googleClientId').value, $('googleClientSecret').value);
  error.textContent = r.ok ? '' : r.error;
  error.hidden = r.ok;
  if (!r.ok) return;
  $('googleClientId').value = '';
  $('googleClientSecret').value = '';
  google = { ...google, ...r };
  showGoogleSetup = false;
  await connectGoogle();
}

function renderConnect() {
  const busyCable = CABLE_BUSY.includes(cableUi.stage);
  const callOk = callReady();
  let callText;
  if (busyCable) callText = CABLE_STAGES[cableUi.stage];
  else if (!cableLabel && cableUi.stage === 'restart') callText = 'Restart your PC to finish installing VB-CABLE';
  else if (!cableLabel) callText = cableInstallerOn() ? 'Needs VB-CABLE, a free audio driver' : 'Needs a virtual audio cable';
  else if (!callOk) callText = `Last step: in Zoom or Teams, set the speaker to ${cableHelp().speaker}`;
  else callText = `Connected through ${shortCable(cableLabel)}`;
  $('connCallState').textContent = callText;
  $('connCallState').title = callText;
  $('connCall').className = `row conn ${callOk ? 'ok' : 'todo'}`;

  let text = 'Live notes of every call in a Google Doc';
  let button = google.configured ? 'Connect' : 'Set up';
  if (google.signingIn) {
    text = 'Finish signing in in your browser…';
    button = 'Cancel';
  } else if (google.connected) {
    text = `Connected as ${google.email || 'your Google account'}`;
    button = 'Disconnect';
  }
  $('connGoogleState').textContent = text;
  $('connGoogleState').title = text;
  $('googleBtn').textContent = button;
  $('connGoogle').className = `row conn ${google.connected ? 'ok' : ''}`;
  $('notesRow').hidden = !google.connected;
  $('liveNotes').checked = prefs.liveNotes;
  $('googleSetup').hidden = !showGoogleSetup || google.connected;

  $('connectAll').hidden = callOk && google.connected;
  $('connectAll').disabled = connecting || busyCable || google.signingIn;
  $('connectAll').textContent = connecting || google.signingIn ? 'Connecting…' : connectLabel();
}

// ---------------------------------------------------------------------------
// Google Meet add-on: your other Google accounts that every call is shared with,
// so the add-on can open your calls when it is signed in as one of them

function setMeetAccounts(list) {
  meetAccounts = Array.isArray(list) ? list.filter((a) => a && typeof a === 'string') : [];
}

/** The approved accounts Google refused the call that is on (account → Google's message). */
function meetRefused() {
  const d = docState;
  if (!session || !d?.documentId || meetShared.key !== `${d.documentId} ${d.workspaceId}`) return new Map();
  // Only accounts still on the list: one taken off (Stop sharing) no longer keeps the row grey.
  return new Map([...meetShared.failed].filter(([account]) => meetAccounts.includes(account)));
}

let meetDrawn = null; // what the row last showed: render() runs with every caption, the list is only rebuilt when it changed
function renderMeet() {
  // A call is only shared when it is written into a Google Doc with the workspace doc the add-on
  // follows: the row says so when a setting keeps that from happening (a call started by hand is
  // made as the settings say; Start listening in Meet turns them on). The list is kept meanwhile.
  // While a call is on, the row speaks of that call: shared once its doc has a workspace doc,
  // whatever following says now; not shared while it has none and none is being made (following
  // was off, or Google could not make it), which Start listening in Meet puts right.
  let off = '';
  if (!google.connected) off = 'Not shared while Google is not connected:';
  else if (!prefs.liveNotes) off = 'Not shared while live notes are off:';
  else if (settings?.liveNotesWorkspace === false && !(session && docState?.workspaceId)) off = 'Not shared while following is off in Settings:';
  else if (session && docState?.documentId && !docState.workspaceId && !docState.makingWorkspace) off = "This call isn't shared: press Start listening in Meet to share it with:";
  const refused = meetRefused();
  const drawn = JSON.stringify([off, meetAccounts, [...refused]]);
  if (drawn === meetDrawn) return;
  meetDrawn = drawn;
  const n = meetAccounts.length;
  let text = 'wildpoppy.ai: follow calls inside Meet, no install';
  if (n) text = off || "Each call's docs are also shared with:";
  $('connMeetState').textContent = text;
  $('connMeetState').title = text;
  // Green only while calls really go to every account on the list.
  $('connMeet').className = `row conn ${n && !off && !refused.size ? 'ok' : ''}`;
  $('meetAccounts').hidden = !n;
  $('meetAccounts').replaceChildren(...meetAccounts.map((email) => {
    const li = document.createElement('li');
    const who = document.createElement('span');
    who.textContent = email;
    who.title = email;
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'link';
    stop.dataset.forget = email;
    stop.textContent = 'Stop sharing';
    stop.setAttribute('aria-label', `Stop sharing with ${email}`); // one such button per account
    stop.title = `Stop sharing new calls with ${email}. Calls already shared stay shared: to change that, use Share in the workspace, or in Google Docs.`;
    li.append(who);
    if (refused.has(email)) {
      // Google said no to this call for this account: it stays said after the notice has gone.
      const why = document.createElement('small');
      why.className = 'meet-refused';
      const message = refused.get(email);
      why.textContent = message ? `Couldn't share this call with it: ${message}` : "Couldn't share this call with it.";
      li.append(why);
    }
    li.append(stop);
    return li;
  }));
}

/** Stop sharing: new calls no longer go to this account. What it already has, it keeps. */
async function forgetMeetAccount(email) {
  setMeetAccounts(await sawApp.meet.forget(email));
  showNotice(`New calls are no longer shared with ${email}. Calls already shared stay shared: to change that, use Share in the workspace, or in Google Docs.`, 15000);
  render();
}

// Public mail: an address there says nothing about the organisation behind a name.
const PUBLIC_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'yahoo.com', 'proton.me', 'protonmail.com',
  'me.com', 'mac.com', 'msn.com', 'aol.com', 'ymail.com', 'pm.me', 'gmx.com', 'gmx.de', 'gmx.net', 'web.de', 'mail.com', 'yandex.com', 'yandex.ru', 'mail.ru', 'qq.com', '163.com', '126.com', 'naver.com', 'fastmail.com', 'zoho.com', 'hey.com',
  'hotmail.co.uk', 'outlook.co.uk', 'yahoo.co.uk', 'yahoo.co.jp', 'yahoo.fr', 'yahoo.de', 'yahoo.com.au', 'bigpond.com', 'btinternet.com',
]);

/**
 * The organisations of the people using the app, as mail domains: the connected Google account's
 * and the approved Google Meet accounts', public mail left out. Speech recognition mishears a
 * name ("Vault Capital Asia" for Volt Capital Asia): the map and the AI notes spell a name that
 * sounds like one of these as the domain does.
 */
function orgDomains() {
  const out = [];
  for (const address of [google.email, ...meetAccounts]) {
    const domain = String(address || '').trim().toLowerCase().split('@')[1] || '';
    if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(domain) && !PUBLIC_MAIL.has(domain) && !out.includes(domain)) out.push(domain);
  }
  return out;
}

// What the map and the AI notes are told about who uses the app (MapSession's and NotesComposer's
// `context`). A getter: they read it for each update, so an account approved during a call counts
// from the next update on.
const callContext = { get orgDomains() { return orgDomains(); } };

// ---------------------------------------------------------------------------
// Your own microphone, written down as "You" (never rewritten, never played)

async function startMic() {
  if (mic || !pipeline || !prefs.micOn || !listeningToCable() || !$('micDevice').value) return;
  const m = new MicScribe({
    settings,
    workletUrl: new URL('/extension/lib/pcm-worklet.js', location.href).href,
    deviceId: $('micDevice').value,
    onLine: addMine,
    onLevel: micMeter,
    onError: (e) => {
      showNotice(`Stopped writing down your microphone: ${e.message}`);
      stopMic();
    },
  });
  mic = m;
  try {
    await m.start();
    if (session?.paused) m.pause(true);
  } catch (e) {
    if (mic === m) mic = null;
    await m.stop().catch(() => {});
    showNotice(`Could not open your microphone: ${e.message}`);
  }
  render();
}

async function stopMic() {
  const m = mic;
  mic = null;
  micMeter(0);
  if (m) await m.stop().catch(() => {});
}

function micMeter(v) {
  $('micLevel').style.height = `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%`;
}

function addMine({ at, text }) {
  if (!session || !text?.trim()) return;
  const entry = { at, id: `mic-${++micSeq}`, speakerLabel: settings?.myName || 'You', original: text, polite: text, heat: null, source: 'mic', self: true };
  shareLine(entry);
  if (settings?.keepTranscript !== false) {
    transcript.push(entry);
    if (transcript.length > 2000) transcript.splice(0, transcript.length - 2000);
  }
  session.lastMine = text;
  liveDoc?.addLine(docLine(entry));
  mapSession?.addLine(mapLine(entry));
  render();
}

// ---------------------------------------------------------------------------
// The live Google Doc of the call (the same LiveDoc as the Chrome extension)

function pad2(n) {
  return String(n).padStart(2, '0');
}

function docLine(e) {
  return {
    at: e.at,
    speaker: e.speakerLabel,
    text: e.polite || e.original,
    original: !e.self && settings?.liveNotesOriginals ? e.original : undefined,
  };
}

async function googleToken({ force = false } = {}) {
  const r = await sawApp.google.token({ force });
  if (!r?.ok) {
    if (r?.reason === 'expired') refreshGoogle();
    throw new Error(r?.error || 'Connect Google first.');
  }
  return r.token;
}

/**
 * Start the call's Google Doc, unless it has one or can't have one. Resolves once the doc that
 * is being made (by this call or an earlier one) is ready, or could not be made.
 */
function startDoc() {
  if (liveDoc || docState?.state === 'creating' || !pipeline || !session || !google.connected || !prefs.liveNotes) return docStarting;
  docStarting = makeDoc();
  return docStarting;
}

async function makeDoc() {
  const run = session;
  const started = new Date(run.startedAt);
  const when = `${started.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} ${pad2(started.getHours())}:${pad2(started.getMinutes())}`;
  const title = `Call notes · ${when}`;
  const subtitle = `Written live by Smile & Wave${google.email ? ` for ${google.email}` : ''}. Started ${started.toLocaleString()}.`;
  docState = { documentId: '', state: 'creating', title, url: '', lines: 0, message: '' };
  render();
  try {
    const client = new GoogleDocsClient({ getToken: googleToken });
    const { documentId } = await client.createCallDoc({ title, subtitle });
    const url = docUrl(documentId);
    if (session !== run) {
      // The call ended while the doc was being made: keep the link.
      docState = { documentId, state: 'stopped', title, url, lines: 0, message: '' };
      return;
    }
    const keepNotes = settings?.liveNotesSummary !== false;
    const composer = keepNotes && settings?.anthropicApiKey
      ? new NotesComposer({ apiKey: settings.anthropicApiKey, baseURL: settings.anthropicBaseUrl, model: settings.model, myName: settings.myName, context: callContext })
      : null;
    // The doc the people it is shared with follow the call from (see workspace-share.js).
    let workspaceId = '';
    if (settings?.liveNotesWorkspace !== false) {
      workspaceId = await createWorkspace(client, { notesId: documentId, notesTitle: title }).catch((e) => {
        showNotice(`The shared workspace could not be made, so people can't follow the call in Smile & Wave (${e.message}). The doc works as usual.`);
        return '';
      });
    }
    if (session !== run) {
      docState = { documentId, state: 'stopped', title, url, lines: 0, message: '' };
      return;
    }
    // The pointer is made at the latest now, beside the call's first snapshot, so it is there when the call is shared.
    if (workspaceId) preparePointer('docs', { share: false });
    const notes = Boolean(composer && keepNotes);
    docState = { documentId, state: 'ready', title, url, lines: 0, message: '', workspaceId, notes };
    liveDoc = new LiveDoc({ client, documentId, url, title, role: 'owner', composer, keepNotes, emit: onDocEvent });
    liveDoc.start(transcript.map(docLine)); // everything said so far
    if (mapSession) liveDoc.setAppendix(mapSession.docText());
    if (workspaceId) startPublisher({ client, run, documentId, url, title, workspaceId, notes });
  } catch (e) {
    docState = { documentId: '', state: 'error', title, url: '', lines: 0, message: `Could not start the Google Doc: ${e.message}` };
  } finally {
    render();
  }
}

function onDocEvent(ev) {
  if (!docState || (ev.documentId && ev.documentId !== docState.documentId)) return;
  if (ev.kind === 'doc') {
    docState = { ...docState, state: ev.state, lines: ev.lines ?? docState.lines, message: ev.message || '' };
  } else if (ev.kind === 'notes') {
    docState = { ...docState, notesAt: ev.at };
    lastNotes = ev.text || '';
  }
  render();
}

function shareLine(entry) {
  callLines.push(entry);
  if (callLines.length > 600) callLines.splice(0, callLines.length - 600);
}

// The owner shares the call as it goes: people the doc is shared with follow it in Smile & Wave.
function startPublisher({ client, run, documentId, url, title, workspaceId, notes }) {
  publisher?.stop();
  let warned = false;
  publisher = new WorkspacePublisher({
    client,
    notesId: documentId,
    workspaceId,
    emit: (ev) => {
      if (ev.state === 'published' && docState?.documentId === documentId && docState.workspaceId === workspaceId && !docState.published) {
        // The workspace doc now says which call it is: the accounts approved for Google Meet get the
        // call (every call, however it was started). Opened earlier, the doc could not be followed.
        // Then the pointer says it is on (with no account approved, at once: for your own Meet).
        docState = { ...docState, published: true };
        shareWithMeet().then(() => pointAt(run, { notesId: documentId, workspaceId, title }));
      }
      if (ev.state === 'error' && !warned) {
        warned = true; // once: it keeps trying
        showNotice(ev.message);
      }
      // The workspace page shows it to the host until it's over.
      const trouble = ev.state === 'error' ? String(ev.message || '') : '';
      if (docState && docState.documentId === documentId && (docState.trouble || '') !== trouble) {
        docState = { ...docState, trouble };
        mirrorCall();
      }
    },
    snapshot: () => {
      const live = session === run;
      const m = mapShown;
      return buildSnapshot({
        doc: { id: documentId, url, title },
        host: { name: settings?.myName || google.email.split('@')[0] },
        call: {
          state: live ? (run.paused ? 'paused' : 'live') : 'ended',
          startedAt: run.startedAt,
          endedAt: live ? 0 : lastCall?.endedAt || Date.now(),
          title: callTitle(run.startedAt),
          host: run.host || 'desktop app',
          discussionId: m?.id || '',
          notes,
          transcript: true,
        },
        notes: lastNotes,
        lines: callLines,
        map: m?.map || null,
        live: m && mapState ? { state: mapState.state, message: mapState.message, at: mapState.at, lastChanges: m.lastChanges, asks: m.asksState() } : null,
        includeOriginals: Boolean(settings?.liveNotesOriginals),
      });
    },
  });
  publisher.start();
}

/**
 * A call whose doc has no workspace doc gets one now (the doc was made with following off, or
 * the workspace doc could not be made then): the Google Meet add-on finds calls by it.
 */
async function ensureWorkspace() {
  const d = docState;
  const run = session;
  const client = liveDoc?.client;
  if (!client || !run || !d?.documentId || d.workspaceId || d.makingWorkspace) return;
  docState = { ...d, makingWorkspace: true };
  render(); // the Google Meet add-on row: being made now, no longer "press Start listening"
  try {
    const workspaceId = await createWorkspace(client, { notesId: d.documentId, notesTitle: d.title });
    if (session !== run || !liveDoc || docState?.documentId !== d.documentId) return; // the call or its doc ended meanwhile
    docState = { ...docState, workspaceId };
    startPublisher({ client, run, documentId: d.documentId, url: d.url, title: d.title, workspaceId, notes: Boolean(d.notes) });
  } catch (e) {
    showNotice(`The shared workspace could not be made, so Google Meet can't open this call (${e.message}).`, 20000);
    sawApp.show();
  } finally {
    if (docState?.documentId === d.documentId) docState = { ...docState, makingWorkspace: false };
    render();
  }
}

/**
 * Share this call's two docs with the accounts approved for the Google Meet add-on (your other
 * Google accounts, which the add-on opens calls as): as an editor, with no email, once per call
 * and account, and only once the workspace doc holds its first snapshot. The accounts are the
 * main process's list and nothing else: an address from a link is never shared with here.
 * One run at a time, each after the one before: two runs at once would write permissions to the
 * same doc together, and Drive keeps only the last of changes made together, so an account could
 * be counted as shared and never get the call.
 * @param {boolean} [o.again] try the accounts again that Google refused before (a new link asked)
 */
function shareWithMeet(o) {
  shareChain = shareChain.then(() => shareRun(o)).catch((e) => console.warn('Sharing for Google Meet:', e));
  return shareChain;
}

async function shareRun({ again = false } = {}) {
  const d = docState;
  const client = liveDoc?.client;
  if (!session || !client || !google.connected || !d?.documentId || !d.workspaceId || !d.published) return;
  const key = `${d.documentId} ${d.workspaceId}`;
  if (meetShared.key !== key) meetShared = { key, done: new Set(), failed: new Map() };
  const s = meetShared;
  const mine = String(google.email || '').toLowerCase();
  for (const account of [...meetAccounts]) {
    // Not the connected account (it owns the call), and not one taken off the list a moment ago.
    if (account === mine || !meetAccounts.includes(account)) continue;
    if (s.done.has(account) || (s.failed.has(account) && !again)) continue;
    try {
      // Google's client has no timeout: a request that never answers must not hold up every share
      // after it. Not answered in time counts as refused: said as below, and a new link tries again.
      await Promise.race([
        shareWithAccount(client, { notesId: d.documentId, workspaceId: d.workspaceId }, account),
        sleep(60000).then(() => { throw new Error('Google did not answer in time.'); }),
      ]);
      s.done.add(account);
      s.failed.delete(account);
    } catch (e) {
      // Google said no (an organisation that keeps its files in, a limit): the call carries on. Said
      // where it is seen, as when the workspace doc can't be made, and the row keeps it (renderMeet).
      s.failed.set(account, String(e?.message || ''));
      showNotice(`Couldn't share this call with ${account}, so Google Meet can't open it as that account: ${e.message}`, 20000);
      sawApp.show();
    }
  }
  render();
}

// ---------------------------------------------------------------------------
// The Google Meet pointer (extension/lib/meet-pointer.js): one Google Doc per connected Google
// account that says which call is on, shared with the approved accounts (reader, no email). The
// add-on finds calls by Drive's search for their workspace docs, and Drive lists a doc made or
// shared a moment ago only a minute or two later, so every new call waited that long. The add-on
// finds this one doc once, then reads it by its id, which is never late: a new call opens at once.

const POINTERS_KEY = 'meetPointers'; // chrome.storage.local: { [connected Google address]: the pointer doc's id }

/** Whose pointer it is: the connected Google address in lower case ('' while Google is not connected). */
function pointerOwner() {
  return google.connected ? String(google.email || '').trim().toLowerCase() : '';
}

/** The kept ids, as far as they can be used: a doc id for each address, for the last ten accounts. */
function keptPointers(value) {
  const all = value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
  return Object.fromEntries(all.filter(([owner, id]) => owner.includes('@') && typeof id === 'string' && docIdFromLink(id) === id).slice(-10));
}

/** Google is connected as `owner` right now: the main process knows at once, this window a moment later. */
async function connectedAs(owner) {
  const g = await sawApp.google.status().catch(() => null);
  return Boolean(g?.connected) && String(g.email || '').trim().toLowerCase() === owner;
}

/**
 * Run a pointer job after the one before: one doc made per account, and writes in the order they
 * were asked for. Each is bounded, as each share is (Google's client has no timeout). One that
 * fails is only logged: the pointer makes Meet quicker to open a call, and never stops or delays it.
 */
function pointerJob(what, job) {
  const done = pointerChain.then(() => {
    const live = { on: true };
    return Promise.race([job(live), sleep(60000).then(() => { live.on = false; throw new Error('Google did not answer in time.'); })]);
  });
  pointerChain = done.catch((e) => console.warn(`Google Meet pointer (${what}):`, e?.message || e));
  return pointerChain;
}

/** Make `owner`'s pointer and keep its id. Made as that account or not at all: Google may have changed account. */
async function makePointer(client, owner, live) {
  if (!(await connectedAs(owner))) throw new Error('Google is no longer connected as the account the pointer is for.');
  const id = await createPointer(client, owner);
  if (!live.on) throw new Error('Google made the pointer too late: it is not used.');
  const others = Object.entries(pointerIds).filter(([o]) => o !== owner);
  pointerIds = keptPointers(Object.fromEntries([...others, [owner, id]]));
  await chrome.storage.local.set({ [POINTERS_KEY]: pointerIds });
  return id;
}

/**
 * Let every approved account read the pointer (reader, no email; one that can already is left as
 * it is), and no other: a reader no longer approved (Stop sharing, or approved before another
 * Google account was connected) would go on learning which calls come next. A pointer Google says
 * is not there is made again, once. Returns its id.
 */
async function sharePointerAll(client, owner, id, live, remade = false) {
  const accounts = [...meetAccounts];
  for (const account of accounts) {
    if (!live.on) return id;
    if (account === owner) continue;
    try {
      await sharePointer(client, id, account);
    } catch (e) {
      if (e?.status === 404 && !remade) return sharePointerAll(client, owner, await makePointer(client, owner, live), live, true);
      // Google refused this one account (an organisation that keeps its files in): the others still get it.
      console.warn(`Google Meet pointer: not shared with ${account}:`, e?.message || e);
    }
  }
  try {
    for (const share of live.on ? await client.listShares(id) : []) {
      const who = String(share.emailAddress || '').toLowerCase();
      if (share.type === 'user' && share.role === 'reader' && who !== owner && !accounts.includes(who)) await client.unshare(id, share.id);
    }
  } catch (e) {
    console.warn('Google Meet pointer: readers not checked:', e?.message || e);
  }
  return id;
}

/** `owner`'s pointer, made (and shared at once) if there is none yet, and shared again with `share`. Returns its id. */
async function ensurePointer(client, owner, live, { share = false } = {}) {
  const kept = pointerIds[owner];
  const id = kept || (await makePointer(client, owner, live));
  return kept && !share ? id : sharePointerAll(client, owner, id, live, !kept);
}

/**
 * Get the pointer ready before a call needs it: at the start when accounts are approved, when the
 * list changes, when Google connects, when a call's docs are made. Shared as the list says with
 * `share` (and whenever it is new); made when there is none, unless `make` is false.
 */
function preparePointer(why, { share = true, make = true } = {}) {
  return pointerJob(why, async (live) => {
    const owner = pointerOwner();
    // Google not connected, or this window has not heard yet that it is connected as another account.
    if (!owner || (!make && !pointerIds[owner]) || !(await connectedAs(owner))) return;
    await ensurePointer(new GoogleDocsClient({ getToken: googleToken }), owner, live, { share });
  });
}

/**
 * The call's docs went to the approved accounts (its first share run): the pointer says this call
 * is on, after it is shared with every approved account again (once per call). Pointed at sooner,
 * the add-on would be sent to docs its account can't open yet.
 */
function pointAt(run, { notesId, workspaceId, title }) {
  const owner = pointerOwner();
  if (!owner || !workspaceId || !run) return pointerChain;
  pointed = { run, owner, notesId, workspaceId, title, startedAt: run.startedAt };
  return writePointed('call', { share: true });
}

/** The pointed call was paused, resumed or stopped: the pointer says so too. */
function pointerFollows(run) {
  if (!run || pointed?.run !== run) return pointerChain;
  return writePointed(session === run ? (run.paused ? 'paused' : 'live') : 'ended');
}

/** Write the pointed call as it is when the write is made (live, paused or ended). One that is gone is made, shared and written again. */
function writePointed(why, { share = false, tries = 0 } = {}) {
  const p = pointed;
  return pointerJob(why, async (live) => {
    // A later call has the pointer now; or Google is not connected, or as another account: not this pointer's.
    if (pointed !== p || pointerOwner() !== p.owner || !(await connectedAs(p.owner))) return;
    const client = new GoogleDocsClient({ getToken: googleToken });
    const value = () => ({
      owner: p.owner,
      call: { workspaceId: p.workspaceId, notesId: p.notesId, title: p.title, startedAt: p.startedAt, state: session === p.run ? (p.run.paused ? 'paused' : 'live') : 'ended' },
    });
    let id = await ensurePointer(client, p.owner, live, { share });
    try {
      await writePointer(client, id, value());
    } catch (e) {
      // A passing refusal (Google busy, a network blip): written again a little later, twice at most.
      // Without it, a call whose first write failed is found only by Drive's slow search.
      if (e?.status !== 404 && e?.status !== 403 && tries < 2) setTimeout(() => { if (pointed === p) writePointed(why, { share, tries: tries + 1 }); }, (tries + 1) * 5000);
      if (!(e?.status === 404 || e?.status === 403) || !live.on) throw e;
      // Gone (deleted, or no longer this account's to write): a new one, shared, then written.
      id = await sharePointerAll(client, p.owner, await makePointer(client, p.owner, live), live, true);
      await writePointer(client, id, value());
    }
  });
}

/** @param {Promise<string>} mapDone the call's final map text, written under the AI notes before the doc closes */
async function stopDoc(mapDone = Promise.resolve('')) {
  const d = liveDoc;
  const p = publisher;
  liveDoc = null;
  publisher = null;
  if (!d) {
    await mapDone.catch(() => '');
    await p?.finish().catch(() => {});
    return;
  }
  docState = { ...docState, state: 'finishing' };
  render();
  const text = await mapDone.catch(() => '');
  if (text) d.setAppendix(text);
  await d.finish().catch(() => {}); // the last lines and a last notes pass
  await p?.finish().catch(() => {}); // followers get the final notes and map too
}

function renderDoc() {
  const d = docState;
  $('docBox').hidden = !d;
  if (!d) return;
  const lines = `${d.lines} line${d.lines === 1 ? '' : 's'}`;
  const text = {
    creating: 'Starting the live Google Doc…',
    ready: `Live notes: writing to “${d.title}”`,
    synced: `Live notes: ${lines} in “${d.title}”${d.notesAt ? ', AI notes up to date' : ''}`,
    finishing: 'Live notes: writing the last lines…',
    stopped: `Saved in Google Docs: “${d.title}”`,
  }[d.state] || d.message || `Live notes: “${d.title}”`;
  $('docText').textContent = ['error', 'notes-error', 'notes-removed'].includes(d.state) ? d.message || text : text;
  $('docText').title = $('docText').textContent;
  $('docDot').className = `dot ${['error', 'notes-error', 'notes-removed'].includes(d.state) ? 'warn' : ['ready', 'synced'].includes(d.state) && pipeline ? 'live' : ''}`;
  $('docOpen').hidden = !d.url;
}

// ---------------------------------------------------------------------------
// The enterprise map: value streams, capabilities and the organization map of
// the business the call is about (MapSession, the same as the Chrome extension)

function mapLine(e) {
  // The speaker's own words: the softened version can drop facts the map needs.
  return { at: e.at, speaker: e.speakerLabel, text: e.original || e.polite };
}

const mapStore = {
  load: async () => (await chrome.storage.local.get(MAP_KEY))[MAP_KEY] || null,
  save: (map) => chrome.storage.local.set({ [MAP_KEY]: map }),
  live: (state) => {
    chrome.storage.session.set({ [MAP_LIVE_KEY]: state }).catch(() => {});
  },
};

function callTitle(startedAt) {
  const d = new Date(startedAt);
  return `Call · ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

async function startMap() {
  if (mapSession || !pipeline || !session || !settings?.enterpriseMap || !settings?.anthropicApiKey) return;
  const run = session;
  const m = new MapSession({
    mapper: new EnterpriseMapper({ apiKey: settings.anthropicApiKey, baseURL: settings.anthropicBaseUrl, model: settings.mapModel }),
    // The map's live state is one stored value, for the call shown. The last call can still be making
    // its final update when a new call starts: from then on what it says is dropped, or its "ended"
    // would read as "map off" for the new call (as onMapEvent drops its events).
    store: { ...mapStore, live: (state) => { if (!mapShown || mapShown === m) mapStore.live(state); } },
    discussion: { id: `d-${run.startedAt}`, title: callTitle(run.startedAt), host: run.host || 'desktop app' },
    emit: (ev) => onMapEvent(m, ev),
    timing: info.fastMap ? { minLines: 2, minIntervalMs: 1500, maxWaitMs: 3000 } : {},
    context: callContext, // names sound like the organisations of the people using the app (orgDomains)
  });
  mapSession = m;
  mapShown = m;
  mapState = { state: 'listening', message: '', stats: null };
  render();
  try {
    await m.start();
    if (mapSession !== m) return;
    for (const e of transcript) m.addLine(mapLine(e)); // switched on mid-call: what was said so far
  } catch (e) {
    if (mapSession === m) mapSession = null;
    mapState = { state: 'error', message: `Could not start the enterprise map: ${e.message}`, stats: null };
    render();
  }
}

function onMapEvent(m, ev) {
  if (m !== mapShown) return; // an earlier call finishing after a new one started
  mapState = { state: ev.state, message: ev.message || '', stats: ev.stats, at: ev.at };
  if (ev.state === 'updated' && m === mapSession) liveDoc?.setAppendix(m.docText());
  render();
}

/** Finish the call's map (its last update); resolves to its text for the doc. */
async function stopMap({ abandon = false } = {}) {
  const m = mapSession;
  mapSession = null;
  if (!m) return '';
  if (abandon) {
    m.stop();
    return '';
  }
  if (m === mapShown) mapState = { ...mapState, state: 'finishing' };
  render();
  await m.finish().catch(() => {});
  return m.docText();
}

async function refreshMapSummary(raw) {
  const map = normalizeMap(raw === undefined ? await mapStore.load() : raw);
  const calls = map.discussions.length;
  mapSummary = calls ? `${statsLine(mapStats(map, null))} · ${calls} call${calls === 1 ? '' : 's'}` : '';
  renderMapRow();
}

function renderMapRow() {
  const on = Boolean(settings?.enterpriseMap);
  const keyed = Boolean(settings?.anthropicApiKey);
  $('mapOn').checked = on;
  $('mapOn').disabled = !keyed;
  $('mapRow').className = `row conn ${on && keyed ? 'ok' : ''}`;
  let text;
  if (!keyed) text = 'Needs your Claude key (Settings)';
  else if (mapSummary) text = mapSummary;
  else text = 'Value streams, capabilities and who does what';
  // A button (see openMapSummary): it opens what it describes, and never moves the switch.
  $('mapSummary').textContent = text;
  $('mapSummary').title = keyed ? `${text}. Opens the workspace.` : `${text}. Opens Settings at the API keys.`;
}

/** A click on the line under "Map the business as people talk": the map itself, or the missing key. */
function openMapSummary() {
  if (settings?.anthropicApiKey) sawApp.openMap();
  else sawApp.openSettings('#setup'); // the API keys section of the settings page
}

function renderMap() {
  renderMapRow();
  const m = mapState;
  $('mapBox').hidden = !m;
  if (!m) return;
  const stats = m.stats ? statsLine(m.stats) : '';
  const mapped = stats && stats !== 'Nothing mapped yet' ? stats : '';
  const text = {
    listening: mapped ? `Enterprise map: ${mapped}` : 'Enterprise map: listening for the business…',
    updating: `Enterprise map: updating…${mapped ? ` ${mapped}` : ''}`,
    updated: `Enterprise map: ${mapped || 'nothing to map yet'}`,
    finishing: 'Enterprise map: finishing the sketch…',
    ended: mapped ? `Enterprise map of this call: ${mapped}` : 'Enterprise map: nothing was mapped in this call',
  }[m.state];
  $('mapText').textContent = m.state === 'error' ? m.message || 'Enterprise map: something went wrong' : text || 'Enterprise map';
  $('mapText').title = $('mapText').textContent;
  $('mapDot').className = `dot ${m.state === 'error' ? 'warn' : pipeline && ['listening', 'updating', 'updated'].includes(m.state) ? 'live' : ''}`;
}

// ---------------------------------------------------------------------------
// Updates (Windows): downloaded in the background, installed on restart

function renderUpdate() {
  const u = updateState;
  const show = u.state === 'downloading' || u.state === 'ready';
  $('updateBanner').hidden = !show;
  if (!show) return;
  if (u.state === 'downloading') {
    $('updateText').textContent = `Downloading Smile & Wave ${u.version}… ${u.percent || 0}%`;
    $('updateBtn').hidden = true;
    return;
  }
  $('updateText').textContent = pipeline
    ? `Smile & Wave ${u.version} is ready. Restart after this call: your keys and settings stay.`
    : `Smile & Wave ${u.version} is ready. Your keys and settings stay as they are.`;
  $('updateBtn').hidden = false;
  $('updateBtn').disabled = Boolean(pipeline);
}

function onUpdate(u) {
  updateState = u;
  if (updateAsked && ['none', 'error'].includes(u.state)) {
    updateAsked = false;
    showNotice(u.state === 'none' ? `Smile & Wave is up to date (${info.version}).` : `Couldn't check for updates: ${u.error || 'no connection'}.`, 6000);
  }
  render();
}

async function checkUpdates() {
  updateAsked = true;
  const u = await sawApp.updates.check();
  if (u.state === 'idle') {
    updateAsked = false;
    showNotice('Updates install by themselves in the Windows app.', 6000);
  } else if (u.state === 'ready' || u.state === 'downloading') {
    updateAsked = false;
  } else {
    onUpdate(u);
  }
}

// ---------------------------------------------------------------------------
// The Chrome extension (optional, added separately)

let chromeOffered = false; // asked Chrome in this run (the answer is not kept when nothing was shown)
/**
 * Start listening by hand offers the Chrome extension, once ever: when Chrome
 * is here but none of its profiles has the extension, the Chrome steps of the
 * setup open (listening carries on underneath). Never again once the Chrome
 * steps have been shown, whether they were offered here, reached in setup or
 * asked for, and whether they were skipped or closed: it is optional, and
 * setup coming back over a call at every start hid the call.
 */
async function offerChrome() {
  if (chromeOffered || wz.open || chromeSeen()) return;
  chromeOffered = true;
  try {
    const st = await sawApp.chrome.status();
    if (st?.chrome && !st.installed && !wz.open) openWizard('chrome-open'); // goStep keeps that it was shown
  } catch {
    /* not worth stopping a call for */
  }
}

/** The Chrome steps were shown once: setup got to them or past them (before 1.6.15 nothing else kept it). */
function chromeSeen() {
  const w = wzSaved();
  return Boolean(w.chromeShown || w.finished || w.step === 'done' || String(w.step || '').startsWith('chrome-'));
}

/** Copies the extension to its folder (path on the clipboard) and opens chrome://extensions. */
async function addChrome() {
  const r = await sawApp.chrome.add();
  $('wzChromeError').hidden = Boolean(r?.ok);
  if (!r?.ok) {
    $('wzChromeError').textContent = `Couldn't prepare the Chrome extension: ${r?.error || 'unknown error'}`;
    return false;
  }
  wz.chrome = { folder: r.folder, opened: r.opened };
  return true;
}

// ---------------------------------------------------------------------------
// Engine

function meta() {
  return { host: selectedLabel($('inputDevice')) || 'desktop app', startedAt: session?.startedAt || transcript[0]?.at || Date.now() };
}

function publish() {
  sawApp.sessionState({
    running: Boolean(pipeline),
    paused: Boolean(session?.paused),
    session,
    recent: transcript.slice(-3),
  });
}

function onEvent(ev) {
  sawApp.relay({ type: 'saw:event', event: ev });
  if (!session) return;
  switch (ev.kind) {
    case 'status': {
      const was = Boolean(session.paused);
      session.status = ev.status;
      session.paused = ev.status === 'paused';
      mic?.pause(session.paused);
      if (session.paused !== was) pointerFollows(session); // Meet reads paused, or on again, from the pointer too
      publish();
      break;
    }
    case 'mood':
      session.mood = ev.value;
      session.moodLabel = ev.label;
      publish();
      break;
    case 'caption':
      if (ev.final) {
        const c = ev.caption;
        const entry = { at: c.startedAt || Date.now(), id: c.id, speakerLabel: c.speakerLabel, original: c.original, polite: c.polite, heat: c.heat, temperature: c.temperature, source: c.source };
        shareLine(entry);
        if (settings?.keepTranscript !== false) {
          transcript.push(entry);
          if (transcript.length > 2000) transcript.splice(0, transcript.length - 2000);
        }
        liveDoc?.addLine(docLine(entry));
        mapSession?.addLine(mapLine(entry));
        session.lastCaption = { polite: c.polite, speakerLabel: c.speakerLabel };
        publish();
      }
      break;
    case 'notice':
      showNotice(ev.message);
      break;
    case 'fatal':
      stop('error', ev.message);
      return;
    default:
      return;
  }
  render();
}

/** @param {{fromLink?: boolean}} [opts] fromLink: a Start listening link asked (see listenFromMeet) */
async function start(opts) {
  if (busy || pipeline) return;
  busy = true;
  showError('');
  render();
  try {
    // A start right after the app opens (a link that opened it, a quick press): wait for the device
    // list, or "Listen to" is still empty and the system's default microphone would be opened; and
    // for the preview being opened, or a second one would leave an input open for good.
    await ready;
    await previewing;
    settings = await loadSettings();
    if (!settings.deepgramApiKey) throw new Error('Add your Deepgram key first. It powers the live transcription.');
    if (!preview) await startPreview();
    if (!preview) throw new Error('No audio input.');
    const outputId = $('outputDevice').value;
    // A microphone is a test: never play your own voice back to you, and don't
    // transcribe while the polite voice is speaking (speakers would loop it).
    const fromCable = CABLE.test(selectedLabel($('inputDevice')));
    // Checked again where the mode is decided ("Listen to" may have changed since the link was looked at).
    if (opts?.fromLink && !fromCable) throw new Error(`Not started from the link: ${linkBlocked()}`);
    const p = new Pipeline({
      stream: preview.stream.clone(), // the waveform keeps the original
      settings,
      monitorOriginal: fromCable,
      halfDuplex: !fromCable,
      host: {
        emit: onEvent,
        speakBrowser: speakWithChrome,
        stopBrowser: stopChromeSpeech,
        workletUrl: new URL('/extension/lib/pcm-worklet.js', location.href).href,
        sinkId: outputId && outputId !== 'default' ? outputId : '',
      },
    });
    await p.start();
    pipeline = p;
    transcript = [];
    callLines = [];
    lastNotes = '';
    lastCall = null;
    session = {
      startedAt: Date.now(),
      status: 'listening',
      paused: false,
      mood: 0,
      moodLabel: 'Calm',
      host: selectedLabel($('inputDevice')),
      basicMode: !settings.anthropicApiKey,
      lastCaption: null,
    };
    docState = null;
    publish();
    clearInterval(timerId);
    timerId = setInterval(renderTimer, 1000);
    if (prefs.captions) await sawApp.showCaptions(true);
    sawApp.relay({ type: 'saw:session', session, prefs: overlayPrefs(settings), recent: [] });
    // Both sides of the call: your microphone too (through the cable you only hear them).
    if (fromCable) startMic();
    if (google.connected && prefs.liveNotes) startDoc();
    mapShown = null;
    mapState = null;
    startMap();
    // Not for a start from a link: the Chrome steps would cover the window that says what the link did.
    if (!opts?.fromLink) offerChrome();
  } catch (e) {
    showError(e.message);
  } finally {
    busy = false;
    render();
  }
}

async function stop(reason = 'user', message = '') {
  const p = pipeline;
  const run = session;
  pipeline = null;
  clearInterval(timerId);
  if (p) await p.stop().catch(() => {});
  await stopMic(); // its last sentence still reaches the transcript and the doc
  stopChromeSpeech();
  if (session) lastCall = { startedAt: session.startedAt, endedAt: Date.now(), host: session.host || '', discussionId: mapShown?.id || '' };
  stopDoc(stopMap()).then(render);
  if (session) sawApp.relay({ type: 'saw:ended', reason, message });
  session = null;
  publish();
  pointerFollows(run); // the pointer says this call has ended
  if (reason === 'error' && message) showError(message);
  setTimeout(() => {
    if (!pipeline) sawApp.showCaptions(false);
  }, reason === 'error' ? 6500 : 1600);
  render();
}

function togglePause() {
  if (!pipeline) return;
  if (session?.paused) pipeline.resume();
  else pipeline.pause();
}

// ---------------------------------------------------------------------------
// A Start listening link (smileandwave://listen). The Google Meet add-on's Start listening
// opens one, and so can any other web page, so the main process reads the link and passes on
// only what is safe to act on: { id, as, m, trusted, dropped } (and answered, unasked: see
// takeListen). trusted: the link named the Google account connected here, or one approved in the
// main process's system dialog. Only then are settings turned on, a paused call resumed and the
// call's docs given out, and only to the approved accounts (see shareWithMeet). m, the meeting's
// code, is a label nobody checked: nothing is decided by it.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listenFromMeet(cmd) {
  const id = cmd?.id;
  // Each link is sent a few times while the window loads; an older one never comes back.
  if (!Number.isSafeInteger(id) || id <= listenSeen) return;
  listenSeen = id;
  listenChain = listenChain.then(() => takeListen(cmd)).catch((e) => {
    showError(e?.message || String(e));
    sawApp.show();
  });
}

/**
 * Why a link can't start a call now ('' when it can). Listening to a microphone is the test that
 * says your own words back to you: a link never starts that.
 */
function linkBlocked(listed = true) {
  if (listeningToCable()) return '';
  if (!listed) return 'Smile & Wave is still waiting for its audio devices. If your computer asks, allow the microphone, then press Start listening.';
  if (cableLabel) return `“Listen to” is a microphone, and Smile & Wave would rewrite what you say. Choose ${cableLabel} there, then press Start listening.`;
  return 'Smile & Wave needs the virtual cable to hear a call. Click Setup at the top.';
}

/**
 * Setup open over the main window hides everything a link did or why it was refused (the status,
 * the notice, the error): it steps aside, without being saved as closed (that is the person's to
 * choose). Without a Deepgram key or a cable, setup is what is needed, and it stays.
 */
function uncoverForLink() {
  if (!wz.open || !keyReady() || !cableLabel) return;
  wz.open = false;
  render();
}

// Why main.js did not ask about the link's account (it never says which account).
const UNASKED = {
  open: "Smile & Wave did not ask about this link's account: another question is open. Answer that one first (Share only if that account is yours), then press Start listening in Meet again.",
  many: "Smile & Wave did not ask about this link's account: it has already asked about five other accounts since it was opened. Quit Smile & Wave and reopen it, then press Start listening in Meet again.",
};

/**
 * @param {object} cmd from main.js: trusted (the link's account is yours), dropped (its details
 *   could not be read), answered (the request that follows Share in the question: it can come long
 *   after the link) and unasked (why the question the link's account needs was not asked)
 */
async function takeListen({ trusted = false, dropped = false, answered = false, unasked = '' }) {
  // A link that opened the app arrives before the prefs, Google's status and the device list are in.
  const listed = await Promise.race([ready.then(() => true), sleep(20000).then(() => false)]);
  while (busy) await sleep(100); // a start already on its way (the button, the shortcut)
  // Share was chosen after the call the link started was stopped: the account is approved for the
  // calls to come, and nothing starts now.
  if (answered === true && !pipeline) return;
  const blocked = pipeline ? '' : linkBlocked(listed);
  if (blocked) {
    uncoverForLink();
    showError(`Not started from the link: ${blocked}`);
    sawApp.show();
    return;
  }
  const on = [];
  if (trusted === true) {
    // An account of yours asked: the call should be one Google Meet can show, so it is written into
    // a Google Doc, with the workspace doc the add-on follows, and mapped. Saved: the switches show it.
    if (!prefs.liveNotes) {
      await savePrefs({ liveNotes: true });
      on.push('live notes');
    }
    const patch = {};
    if (settings?.liveNotesWorkspace === false) {
      patch.liveNotesWorkspace = true;
      on.push('the shared workspace');
    }
    if (!settings?.enterpriseMap) {
      patch.enterpriseMap = true;
      on.push(settings?.anthropicApiKey ? 'the map' : 'the map (it still needs your Claude key, in Settings)');
    }
    if (Object.keys(patch).length) await update(patch);
  }
  const turnedOn = on.length > 1 ? `${on.slice(0, -1).join(', ')} and ${on.at(-1)}` : on[0] || '';
  const said = [];
  if (!pipeline) {
    await start({ fromLink: true });
    while (busy) await sleep(100);
    if (!pipeline) {
      // It could not start: the error box says why (no Deepgram key, no audio input).
      uncoverForLink();
      if (turnedOn) showNotice(`A Start listening link turned on ${turnedOn}.`, 20000);
      sawApp.show();
      return;
    }
    if (session) session.fromLink = true;
    said.push('Listening: started by a Start listening link.');
  } else if (session?.paused) {
    // Only a link from an account of yours takes a call off Pause. Any web page can open a link, and
    // choosing Share approves an account: neither resumes a call by itself.
    if (trusted === true && answered !== true) {
      pipeline.resume();
      said.push('Listening again: a Start listening link resumed this call.');
    } else {
      said.push(answered === true ? 'This call is paused: press Resume to go on.' : 'A Start listening link came in while the call is paused: press Resume to go on.');
    }
  } else {
    said.push(session?.fromLink ? 'Listening: started by a Start listening link.' : 'Already listening when a Start listening link came in.');
  }
  const notAsked = Object.hasOwn(UNASKED, unasked) ? UNASKED[unasked] : '';
  if (notAsked) said.push(notAsked);
  if (turnedOn) said.push(`Turned on for it: ${turnedOn}.`);
  if (dropped) said.push("The link's account details could not be read, so this call was not shared with anyone new.");
  if (!google.connected) {
    said.push('To see this call in Google Meet, connect Google here, then press Start listening in Meet again.');
    sawApp.show();
  }
  uncoverForLink();
  // Not brought forward for a question that was not asked (a page could keep doing that): it is
  // there for longer instead, since Meet's panel tells the person to look here after 12 s.
  showNotice(said.join(' '), notAsked ? 60000 : 20000);
  render();
  // Not waited for: Google can be slow, and the next link must not queue behind it.
  if (trusted === true && google.connected) openInMeet();
}

/**
 * The call a trusted link asked for becomes one the Google Meet add-on can open: its Google Doc
 * (if live notes were off until now), the workspace doc the add-on follows (if this call's doc
 * has none), and both shared with the approved accounts.
 */
async function openInMeet() {
  try {
    await startDoc(); // nothing new when the call has its doc, or it is being made
    if (docState?.state === 'error') {
      sawApp.show(); // the doc line says why
      return;
    }
    await ensureWorkspace();
    setMeetAccounts(await sawApp.meet.accounts());
    render();
    await shareWithMeet({ again: true });
  } catch (e) {
    console.warn('Start listening link:', e);
  }
}

// ---------------------------------------------------------------------------
// Exports

async function exportTxt() {
  const m = meta();
  const r = await sawApp.saveFile(transcriptFilename(m.host, m.startedAt), formatTranscript(transcript, m));
  if (r?.ok) showNotice(`Saved to ${r.path}`, 5000);
}

async function exportOdt() {
  const m = meta();
  const bytes = buildOdt({
    title: 'Call notes · Smile & Wave',
    subtitle: `${m.host} · ${new Date(m.startedAt).toLocaleString()}`,
    notes: lastNotes,
    entries: transcript,
    includeOriginals: settings?.liveNotesOriginals,
  });
  const r = await sawApp.saveFile(odtFilename('desktop', m.startedAt), bytes);
  if (r?.ok) showNotice(`Saved to ${r.path}`, 5000);
}

// ---------------------------------------------------------------------------
// Rendering

function engineLine() {
  if (!settings) return '';
  const model = MODELS.find((m) => m.id === settings.model)?.label || settings.model;
  const voice = settings.ttsProvider === 'browser' ? 'System voice' : TTS_PROVIDERS.find((p) => p.id === settings.ttsProvider)?.label || settings.ttsProvider;
  const character = VOICE_CHARACTERS.find((c) => c.id === settings.voiceCharacter)?.label || '';
  const rewrite = settings.anthropicApiKey ? model : 'Basic softening, no Claude key';
  return settings.speak ? `${rewrite} · ${voice}, ${character.toLowerCase()}` : `${rewrite} · captions only`;
}

function renderTimer() {
  if (!session) return;
  const s = Math.max(0, Math.floor((Date.now() - session.startedAt) / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
  $('timer').textContent = `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
}

function shortcutKeys() {
  const keys = info.platform === 'darwin' ? ['⌥', '⇧', 'S'] : ['Alt', 'Shift', 'S'];
  return keys.map((k) => {
    const kbd = document.createElement('kbd');
    kbd.textContent = k;
    return kbd;
  });
}

// ---------------------------------------------------------------------------
// The workspace window reads the call from chrome.storage.session, as in the
// Chrome extension: the transcript, the AI notes and the call's status.

function callView() {
  const c = session || lastCall;
  if (!c?.startedAt) return null;
  const d = docState?.url ? docState : null;
  return {
    state: session ? (session.paused ? 'paused' : 'live') : 'ended',
    startedAt: c.startedAt,
    endedAt: session ? 0 : lastCall?.endedAt || 0,
    title: callTitle(c.startedAt),
    host: c.host || 'desktop app',
    discussionId: mapShown?.id || lastCall?.discussionId || '',
    doc: d ? { url: d.url, title: d.title, documentId: d.documentId, workspaceId: d.workspaceId || '', role: 'owner', trouble: d.trouble || '' } : null,
    notes: Boolean(d?.notes),
    transcript: settings?.keepTranscript !== false,
  };
}

let mirrorTimer = null;
const mirrored = {}; // key → JSON last written
function mirrorCall() {
  if (mirrorTimer) return;
  mirrorTimer = setTimeout(() => {
    mirrorTimer = null;
    const changed = {};
    for (const [key, value] of Object.entries({ transcript, lastNotes, callView: callView() })) {
      const json = JSON.stringify(value);
      if (json === mirrored[key]) continue;
      mirrored[key] = json;
      changed[key] = value;
    }
    if (Object.keys(changed).length) chrome.storage.session.set(changed).catch(() => {});
  }, 300);
}

function render() {
  mirrorCall();
  const running = Boolean(pipeline);
  const missing = settings ? missingKeys(settings) : [];
  renderWizard();
  renderCableBanners();
  renderConnect();
  renderMeet();
  renderMic();
  renderDoc();
  renderMap();
  renderUpdate();

  const status = !running ? (busy ? 'starting' : 'idle') : session?.paused ? 'paused' : session?.status || 'listening';
  $('stage').dataset.state = running ? (status === 'paused' ? 'paused' : 'running') : 'idle';
  const silent = running && session?.callSilent && status !== 'paused';
  $('statusDot').className = `dot ${status === 'paused' ? 'paused' : status === 'reconnecting' || silent ? 'warn' : running ? 'live' : ''}`;
  // What stays on screen after the notice has gone: it keeps the instruction.
  $('statusText').textContent = silent
    ? `No sound from the other side yet: is the call's speaker ${cableHelp().speaker}?`
    : { idle: 'Ready', starting: 'Starting…', paused: 'Paused', reconnecting: 'Reconnecting…' }[status] || 'Listening';
  $('timer').hidden = !running;
  $('inputName').hidden = running;
  $('moodBox').hidden = !running;
  $('startBtn').hidden = running;
  $('startBtn').disabled = busy || missing.includes('deepgram');
  $('startLabel').textContent = busy ? 'Starting…' : 'Start listening';
  $('runningActions').hidden = !running;
  $('inputDevice').disabled = running;
  $('outputDevice').disabled = running;
  if (running && session) {
    renderTimer();
    $('pauseBtn').textContent = session.paused ? 'Resume' : 'Pause';
    $('moodFill').style.width = `${Math.max(4, Math.min(100, (session.mood || 0) * 10))}%`;
    $('moodFill').style.background = band(session.mood || 0);
    $('moodLabel').textContent = session.moodLabel || 'Calm';
  }
  const last = running ? session?.lastCaption : null;
  $('lastBox').hidden = !last?.polite;
  if (last?.polite) {
    $('lastWho').textContent = last.speakerLabel || 'Speaker';
    $('lastCaption').textContent = last.polite;
  }
  const mine = running ? session?.lastMine : '';
  $('lastMine').hidden = !mine;
  if (mine) {
    $('lastMine').querySelector('b').textContent = settings?.myName || 'You';
    $('lastMineText').textContent = mine;
  }
  $('engineLine').textContent = engineLine();
  if (settings) {
    for (const b of $('tone').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === settings.softening));
    for (const b of $('character').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === settings.voiceCharacter));
    $('speak').checked = settings.speak;
    $('origVol').value = String(Math.round(settings.originalVolume * 100));
    $('origVolOut').textContent = volumeLabel(settings.originalVolume * 100);
  }
  $('captions').checked = prefs.captions;
  $('exports').hidden = !transcript.length;
  paintRanges();
  drawWave(); // colour follows the state
}

// ---------------------------------------------------------------------------

function wire() {
  $('startBtn').addEventListener('click', () => start());
  $('stopBtn').addEventListener('click', () => stop('user'));
  $('pauseBtn').addEventListener('click', togglePause);
  $('openSettings').addEventListener('click', () => sawApp.openSettings());
  wireWizard();
  $('cableUpdateBtn').addEventListener('click', () => installCable());
  $('deviceWarningBtn').addEventListener('click', () => sawApp.openSoundSettings());
  sawApp.cable.onProgress(({ stage, pack }) => {
    if (!CABLE_STAGES[stage]) return;
    cableUi = { stage, message: '', pack: pack || cableUi.pack };
    render();
  });
  $('helpToggle').addEventListener('click', () => openWizard('speaker'));
  $('connectAll').addEventListener('click', connectAll);
  $('googleBtn').addEventListener('click', googleButton);
  $('googleClientForm').addEventListener('submit', saveGoogleClient);
  $('liveNotes').addEventListener('change', async (e) => {
    await savePrefs({ liveNotes: e.target.checked });
    if (e.target.checked) startDoc();
    else await stopDoc();
    render();
  });
  $('micOn').addEventListener('change', async (e) => {
    await savePrefs({ micOn: e.target.checked });
    if (e.target.checked) startMic();
    else await stopMic();
    render();
  });
  $('micDevice').addEventListener('change', () => savePrefs({ mic: $('micDevice').value }));
  $('docOpen').addEventListener('click', () => docState?.url && sawApp.openUrl(docState.url));
  $('updateBtn').addEventListener('click', () => sawApp.updates.install());
  $('version').addEventListener('click', checkUpdates);
  $('addChrome').addEventListener('click', () => openWizard('chrome-open'));
  $('meetAddonBtn').addEventListener('click', () => sawApp.openUrl(meetAddonUrl(google.email)));
  $('meetAccounts').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-forget]');
    if (b) forgetMeetAccount(b.dataset.forget);
  });
  // An account was approved in the main process's dialog, or taken off the list: one just approved gets the call that is on,
  // and the pointer (made first if there is none); one taken off stops reading the pointer.
  sawApp.meet.onChange((list) => {
    setMeetAccounts(list);
    render();
    shareWithMeet();
    preparePointer('accounts', { make: meetAccounts.length > 0 });
  });
  sawApp.google.onChange((g) => {
    const was = pointerOwner();
    google = { ...google, ...g };
    render();
    // Connected (again, or as another account): its pointer, if it has one or accounts are approved, is shared as its list says.
    if (pointerOwner() && pointerOwner() !== was) preparePointer('connected', { make: meetAccounts.length > 0 });
  });
  sawApp.updates.onChange(onUpdate);
  $('inputDevice').addEventListener('change', async () => {
    await savePrefs({ input: $('inputDevice').value });
    renderRouting();
    startPreview();
  });
  $('outputDevice').addEventListener('change', async () => {
    await savePrefs({ output: $('outputDevice').value });
    renderRouting();
  });
  $('tone').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-value]');
    if (b) update({ softening: b.dataset.value });
  });
  $('character').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-value]');
    if (b) update({ voiceCharacter: b.dataset.value });
  });
  $('speak').addEventListener('change', (e) => update({ speak: e.target.checked }));
  $('captions').addEventListener('change', async (e) => {
    await savePrefs({ captions: e.target.checked });
    if (pipeline) sawApp.showCaptions(e.target.checked);
  });
  $('origVol').addEventListener('input', (e) => {
    $('origVolOut').textContent = volumeLabel(e.target.value);
  });
  $('origVol').addEventListener('change', (e) => update({ originalVolume: Number(e.target.value) / 100 }));
  $('mapOn').addEventListener('change', (e) => update({ enterpriseMap: e.target.checked }));
  $('mapSummary').addEventListener('click', openMapSummary);
  for (const id of ['mapOpen', 'mapOpenAll']) $(id).addEventListener('click', () => sawApp.openMap());
  $('exportTxt').addEventListener('click', exportTxt);
  $('exportOdt').addEventListener('click', exportOdt);
  navigator.mediaDevices.addEventListener('devicechange', () => refreshDevices());
  new ResizeObserver(sizeWave).observe($('wave'));
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => drawWave());

  // Settings changed in the settings window (or by this window).
  chrome.storage.onChanged.addListener((changes, area) => {
    // "Ask the map" in the workspace window (and passed on from people following): MapSession skips ones it has.
    if (area === 'session' && changes[MAP_ASKS_KEY] && mapSession) {
      const s = mapSession;
      for (const a of changes[MAP_ASKS_KEY].newValue || []) if (!a?.discussionId || a.discussionId === s.id) s.ask(a);
    }
    if (area !== 'local') return;
    if (changes[MAP_KEY]) refreshMapSummary(changes[MAP_KEY].newValue ?? null);
    if (!changes.settings) return;
    const wasFollowing = settings?.liveNotesWorkspace !== false;
    settings = normalizeSettings(changes.settings.newValue);
    pipeline?.updateSettings(settings);
    // Following turned on during a call whose doc has no workspace doc: the call gets one now and is
    // shared, as the Google Meet add-on row then says (ensureWorkspace checks the call and its doc).
    if (!wasFollowing && settings.liveNotesWorkspace !== false) ensureWorkspace();
    if (!settings.deepgramApiKey && !wz.open) openWizard('deepgram'); // the key was taken out
    if (liveDoc) liveDoc.keepNotes = Boolean(liveDoc.composer) && settings.liveNotesSummary !== false;
    // The map follows its switch mid-call; a new model applies from the next update.
    if (settings.enterpriseMap && settings.anthropicApiKey) {
      if (mapSession) mapSession.mapper.model = settings.mapModel;
      else startMap();
    } else if (mapSession) {
      stopMap({ abandon: true });
      mapShown = null;
      mapState = null;
      // Said here, so it is said whichever window's switch did it: a call that stops being mapped
      // without a word is how a whole call went unmapped.
      showNotice(settings.enterpriseMap
        ? 'This call is no longer mapped: the map needs your Claude key (Settings).'
        : 'The map is off: this call is no longer mapped. Turn it on again to carry on.');
    }
    render();
  });

  sawApp.onCommand((cmd) => {
    const type = cmd?.type;
    if (type === 'toggle') return pipeline ? stop('user') : start();
    if (type === 'listen') return listenFromMeet(cmd); // a Start listening link (the Google Meet add-on's button)
    if (type === 'stop') return stop('user');
    if (type === 'pause' && pipeline && !session?.paused) return pipeline.pause();
    if (type === 'resume' && pipeline && session?.paused) return pipeline.resume();
    if (type === 'add-chrome') return openWizard('chrome-open');
    return undefined;
  });

  // The settings window asks for the transcript through the main process.
  sawApp.onRequest(({ id, msg }) => {
    const m = meta();
    let value;
    switch (msg.type) {
      case 'export-transcript':
        value = { ok: true, count: transcript.length, text: formatTranscript(transcript, m), filename: transcriptFilename(m.host, m.startedAt) };
        break;
      case 'export-data':
        value = { ok: true, entries: transcript, notes: lastNotes, meta: m, includeOriginals: settings?.liveNotesOriginals };
        break;
      case 'clear-transcript':
        transcript = [];
        render();
        value = { ok: true };
        break;
      case 'get-state':
        value = { ok: true, session, missing: settings ? missingKeys(settings) : [], transcriptCount: transcript.length };
        break;
      default:
        value = { ok: false, error: 'Unknown request' };
    }
    sawApp.reply(id, value);
  });
}

async function init() {
  wire();
  info = await sawApp.info();
  if (info.testCable) CABLE = new RegExp(`${CABLE.source}|^${info.testCable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  $('shortcutHint').replaceChildren(...shortcutKeys());
  $('wzShortcut').replaceChildren(...shortcutKeys());
  $('version').textContent = info.version ? `v${info.version}` : '';
  const stored = await chrome.storage.local.get([PREFS_KEY, POINTERS_KEY]);
  prefs = { ...prefs, ...(stored[PREFS_KEY] || {}) };
  pointerIds = keptPointers(stored[POINTERS_KEY]);
  settings = await loadSettings();
  // Setup comes back by itself only for what listening can't do without: the Deepgram key (first
  // run too), and the cable once the devices are listed (below). Never for an optional step: left
  // at the Chrome extension, setup came back over every call.
  if (!settings.deepgramApiKey) openWizard();
  refreshMapSummary().catch(() => {});
  cableInfo = await sawApp.cable.info();
  google = { ...google, ...(await sawApp.google.status()) };
  setMeetAccounts(await sawApp.meet.accounts().catch(() => []));
  // Accounts are approved: their pointer is made now if there is none, and shared, before a call needs it.
  if (pointerOwner() && meetAccounts.length) preparePointer('start');
  updateState = await sawApp.updates.state();
  render();
  await unlockDeviceLabels();
  await refreshDevices();
  if (!wz.open && keyReady() && !cableLabel && cableExpected()) openWizard('cable');
  publish();
  autoCable().catch((e) => console.warn('VB-CABLE check failed:', e));
}

// Start (the button, the shortcut, a link) waits for this; if init stops half way it still goes on.
init().finally(markReady);
