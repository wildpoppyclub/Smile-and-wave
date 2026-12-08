import { MODELS, TTS_PROVIDERS } from '../lib/constants.js';
import { statsLine } from '../lib/enterprise-map.js';
import { ROLES } from '../lib/gdocs.js';
import { buildOdt, odtFilename } from '../lib/odt.js';
import { loadSettings, missingKeys, saveSettings } from '../lib/settings.js';
import { paintRanges } from '../ui/controls.js';

/** The original-audio slider reads Off at zero. */
function volumeLabel(percent) {
  const n = Math.round(Number(percent));
  return n > 0 ? `${n}%` : 'Off';
}

const $ = (id) => document.getElementById(id);
let tab = null;
let session = null;
let settings = null;
let google = { connected: false, configured: false, email: '' };
let lastDoc = null;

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
      status === 'paused' ? 'Paused · you hear the call as-is' : status === 'reconnecting' ? 'Reconnecting…' : `Listening on ${session.host || 'this tab'}`;
    $('pauseBtn').textContent = session.paused ? 'Resume' : 'Pause';
    setMood(session.mood, session.moodLabel);
    const last = session.lastCaption;
    $('lastCaption').hidden = !last?.polite;
    if (last?.polite) $('lastCaption').textContent = `${last.speakerLabel}: “${last.polite}”`;
    $('engineLine').textContent = engineLine();
  }

  renderNotes(here);
  renderMap(here);

  if (settings) {
    for (const b of $('tone').querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.value === settings.softening));
    $('speak').checked = settings.speak;
    $('voiceOut').checked = Boolean(settings.voiceOut);
    $('origVol').value = String(Math.round(settings.originalVolume * 100));
    $('origVolOut').textContent = volumeLabel(settings.originalVolume * 100);
  }
  paintRanges();
}

function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  return `${Math.round(s / 60)} min ago`;
}

function renderNotes(here) {
  const doc = here ? session.doc : null;
  const shown = doc || (!here && lastDoc);
  const pill = $('docState');
  const show = (id, on) => {
    $(id).hidden = !on;
  };

  show('notesSetup', !google.configured);
  show('googleConnect', google.configured && !google.connected);
  show('notesIdle', Boolean(google.configured && google.connected && here && !doc));
  show('notesActive', Boolean(shown));
  show('notesIntro', !shown);
  if (!(google.configured && google.connected && here && !doc)) show('joinBox', false);
  if (!shown) show('shareBox', false);

  if (!google.configured) $('notesIntro').textContent = 'Write the call into a shared Google Doc that everyone can edit while you talk, with AI notes kept up to date at the top.';
  else if (!google.connected) $('notesIntro').textContent = 'Connect your Google account to write calls into a shared Google Doc.';
  else if (!here) $('notesIntro').textContent = `Signed in as ${google.email || 'your Google account'}. Start Smile & Wave on your call, then start a live doc.`;
  else $('notesIntro').textContent = `Signed in as ${google.email || 'your Google account'}.`;

  pill.className = 'pill';
  if (doc) {
    const bad = doc.state === 'error' || doc.state === 'notes-error' || doc.state === 'notes-removed';
    pill.textContent = bad ? 'Problem' : 'Live';
    pill.classList.add(bad ? 'warn' : 'live');
  } else pill.textContent = shown ? 'Ended' : 'Off';

  if (shown) {
    $('docLink').textContent = shown.title || 'Call notes';
    $('docLink').href = shown.url;
    $('docStop').hidden = !doc;
    $('docShareToggle').hidden = shown.role === 'contributor';
    if (doc) {
      const parts = [`${doc.lines || 0} line${doc.lines === 1 ? '' : 's'} written`];
      if (doc.lastSyncAt) parts.push(`synced ${ago(doc.lastSyncAt)}`);
      parts.push(doc.notes ? (doc.notesAt ? `AI notes updated ${ago(doc.notesAt)}` : 'AI notes on') : 'AI notes off');
      $('docMeta').textContent = doc.message && doc.state !== 'synced' ? doc.message : parts.join(' · ');
    } else {
      $('docMeta').textContent = 'The call has ended. The doc stays in your Google Drive.';
    }
  }
}

function renderMap(here) {
  const line = $('mapLine');
  const pill = $('mapState');
  const map = here ? session.map : null;
  pill.className = 'pill';
  pill.textContent = '';
  if (!settings) return;
  if (!settings.enterpriseMap) {
    pill.textContent = 'Off';
    line.textContent = 'Notes and transcript. The enterprise map is off (Settings ▸ Enterprise map).';
  } else if (!settings.anthropicApiKey) {
    pill.textContent = 'Off';
    pill.classList.add('warn');
    line.textContent = 'Notes and transcript. The map needs a Claude key (Settings ▸ API keys).';
  } else if (!here) {
    pill.textContent = 'On';
    line.textContent = 'Notes, transcript and the enterprise map in one window.';
  } else if (!map) {
    pill.textContent = 'Live';
    pill.classList.add('live');
    line.textContent = 'Listening for the business being discussed…';
  } else {
    const error = map.state === 'error';
    pill.textContent = error ? 'Problem' : 'Live';
    pill.classList.add(error ? 'warn' : 'live');
    const stats = map.stats ? statsLine(map.stats) : 'Nothing mapped yet';
    line.textContent = error && map.message ? map.message : map.state === 'updating' ? `${stats} · updating…` : stats;
  }
  line.title = line.textContent;
}

async function refresh() {
  const [state, s] = await Promise.all([send('get-state').catch(() => null), loadSettings()]);
  settings = s;
  session = state?.session || null;
  google = state?.google || google;
  lastDoc = state?.lastDoc || null;
  $('exportBtn').hidden = !state?.transcriptCount;
  $('odtBtn').hidden = !state?.transcriptCount;
  render();
}

async function act(button, fn) {
  showError('');
  button.disabled = true;
  try {
    const r = await fn();
    if (r && r.ok === false) showError(r.error || 'Something went wrong.');
    return r;
  } catch (e) {
    showError(e.message);
    return null;
  } finally {
    button.disabled = false;
  }
}

async function loadShares() {
  const r = await send('doc-shares').catch(() => null);
  const list = $('shareList');
  list.replaceChildren();
  for (const p of r?.shares || []) {
    if (p.type !== 'user' && p.type !== 'group') continue;
    const li = document.createElement('li');
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = p.emailAddress || p.displayName || p.type;
    const role = document.createElement('span');
    role.className = 'role';
    role.textContent = p.role === 'owner' ? 'Owner' : ROLES[p.role] || p.role;
    li.append(who, role);
    if (p.role !== 'owner') {
      const rm = document.createElement('button');
      rm.className = 'rm';
      rm.title = `Stop sharing with ${who.textContent}`;
      rm.textContent = '×';
      rm.addEventListener('click', () =>
        act(rm, async () => {
          const res = await send('doc-unshare', { permissionId: p.id });
          if (res?.ok) {
            $('shareMsg').hidden = false;
            $('shareMsg').textContent = `Stopped sharing with ${who.textContent}.`;
          }
          await loadShares();
          return res;
        }),
      );
      li.append(rm);
    }
    list.append(li);
  }
}

async function exportOdt() {
  const r = await send('export-data');
  if (!r?.ok) return;
  const started = r.meta?.startedAt || Date.now();
  const bytes = buildOdt({
    title: `Call notes · ${r.meta?.host || 'call'}`,
    subtitle: `Smile & Wave · ${new Date(started).toLocaleString()}`,
    notes: r.notes,
    entries: r.entries,
    includeOriginals: r.includeOriginals,
  });
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.oasis.opendocument.text' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = odtFilename(r.meta?.host, started);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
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
  $('voiceOut').addEventListener('change', (e) => update({ voiceOut: e.target.checked }));
  $('origVol').addEventListener('input', (e) => {
    $('origVolOut').textContent = volumeLabel(e.target.value);
  });
  $('origVol').addEventListener('change', (e) => update({ originalVolume: Number(e.target.value) / 100 }));

  // Live notes
  $('odtBtn').addEventListener('click', exportOdt);
  $('mapOpen').addEventListener('click', () => act($('mapOpen'), () => send('open-map')));
  $('notesSetup').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html#notes') }));
  $('googleConnect').addEventListener('click', () => act($('googleConnect'), async () => {
    const r = await send('google-connect');
    await refresh();
    return r;
  }));
  $('docStart').addEventListener('click', () => act($('docStart'), async () => {
    $('docStart').textContent = 'Creating…';
    const r = await send('doc-start');
    $('docStart').textContent = 'Start live doc';
    await refresh();
    return r;
  }));
  $('docJoinToggle').addEventListener('click', () => {
    $('joinBox').hidden = !$('joinBox').hidden;
    if (!$('joinBox').hidden) $('joinLink').focus();
  });
  $('docJoin').addEventListener('click', () => act($('docJoin'), async () => {
    const r = await send('doc-join', { link: $('joinLink').value, keepNotes: $('joinNotes').checked });
    if (r?.ok) $('joinBox').hidden = true;
    await refresh();
    return r;
  }));
  $('docOpen').addEventListener('click', () => send('open-doc'));
  $('docStop').addEventListener('click', () => act($('docStop'), async () => {
    const r = await send('doc-stop');
    await refresh();
    return r;
  }));
  $('docShareToggle').addEventListener('click', () => {
    $('shareBox').hidden = !$('shareBox').hidden;
    if (!$('shareBox').hidden) {
      $('shareEmail').focus();
      loadShares();
    }
  });
  $('shareBtn').addEventListener('click', () => act($('shareBtn'), async () => {
    const email = $('shareEmail').value.trim();
    const r = await send('doc-share', { email, role: $('shareRole').value, notify: $('shareNotify').checked });
    if (r?.ok) {
      $('shareEmail').value = '';
      $('shareMsg').hidden = false;
      $('shareMsg').textContent = `Shared with ${email} (${ROLES[$('shareRole').value]}).`;
      await loadShares();
    }
    return r;
  }));
  $('shareEmail').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('shareBtn').click();
  });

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
      } else if (ev.kind === 'map') {
        session.map = ev.map;
      } else if (ev.kind === 'doc' || ev.kind === 'notes') {
        session.doc = ev.doc ?? session.doc;
        if (ev.kind === 'doc' && ev.state === 'stopped') session.doc = null;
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
