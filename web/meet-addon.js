// The Google Meet add-on: the join page (web-shim.js + the workspace page,
// unchanged) inside Meet's side panel and main stage. scripts/build-web.mjs
// builds meet/side-panel.html and meet/main-stage.html with this module last,
// after the shim and map.js, and two meta tags:
//
//   saw-meet-frame     side-panel | main-stage
//   saw-meet-project   the Google Cloud project number passed to
//                      createAddonSession (it must match the project the
//                      add-on is deployed from, or Meet refuses the session)
//
// Side panel (opened from Meet's Activities panel; ~360px wide, so the
// workspace's phone layout): the person signs in with Google (the token
// model's popup: Meet add-ons may open sign-in windows from their iframe), then
// follows the call. Which call: the link's fragment (#<doc id>, as on the join
// page), else the activity's starting state, else the call linked earlier in
// this meeting (kept per getMeetingInfo().meetingId in this browser's
// storage, which Chrome keys to meet.google.com for an iframe), else it asks:
// "Paste the call's Google Doc link". "Show the map to everyone" starts an
// activity: every participant's main stage opens main-stage.html#<doc id>.
//
// Main stage: the same page with the map large and the call column hidden.
//
// The SDK is Google's, loaded from www.gstatic.com at a pinned version (the
// page's CSP allows exactly that file). Outside Meet (no meet_sdk parameter)
// the page still works as the join page and says where the button lives.
// test/web/meet.mjs routes that URL to a stand-in with the same functions.

import { docIdFromLink } from '../lib/gdocs.js';
import { LISTEN_LINK } from '../lib/join-link.js';
import { FOLLOW_KEY } from '../map/collab-view.js';
import { h } from '../map/dom.js';

export const MEET_SDK_VERSION = '1.2.0';
export const MEET_SDK_URL = `https://www.gstatic.com/meetjs/addons/${MEET_SDK_VERSION}/meet.addons.js`;
const CALLS_KEY = 'sawMeetCalls'; // { [meetingId]: { doc, at } }, newest few only
const KEEP_CALLS = 20;

const meta = (name) => String(document.querySelector(`meta[name="${name}"]`)?.content || '').trim();
const FRAME = meta('saw-meet-frame') === 'main-stage' ? 'main-stage' : 'side-panel';
// The Google Cloud project that owns the deployment Meet opened this page from.
// One set of pages serves several organizations' private add-ons: each
// deployment's sidePanelUrl names its project (?sawProject=<number>); without
// it, the project built into the page.
const PROJECT_PARAM = 'sawProject';
const projectFromUrl = () => {
  const p = new URLSearchParams(location.search).get(PROJECT_PARAM) || '';
  return /^\d{6,}$/.test(p) ? p : '';
};
const PROJECT = projectFromUrl() || meta('saw-meet-project');
const $ = (id) => document.getElementById(id);
const local = () => globalThis.chrome?.storage?.local;

document.documentElement.classList.add('saw-meet', FRAME === 'main-stage' ? 'saw-meet-stage' : 'saw-meet-side');

/** The doc id of the call this page follows, or ''. */
async function followedDocId() {
  try {
    const v = (await local()?.get(FOLLOW_KEY))?.[FOLLOW_KEY];
    return docIdFromLink(v?.link || '') || '';
  } catch {
    return '';
  }
}

/** Follow a call by its doc id: through the fragment, as a join link does (web-shim.js picks it up). */
function follow(docId) {
  if (docId && !location.hash.includes(docId)) location.hash = `#${docId}`;
}

// ---------- the call linked in this meeting ----------

export const meetingCalls = {
  read() {
    try { return JSON.parse(localStorage.getItem(CALLS_KEY) || '{}') || {}; } catch { return {}; }
  },
  get(meetingId) {
    const doc = this.read()[meetingId]?.doc;
    return meetingId && docIdFromLink(doc || '') ? doc : '';
  },
  set(meetingId, doc) {
    if (!meetingId) return;
    const all = this.read();
    if (doc) all[meetingId] = { doc, at: Date.now() };
    else delete all[meetingId];
    const kept = Object.fromEntries(Object.entries(all).sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0)).slice(0, KEEP_CALLS));
    try { localStorage.setItem(CALLS_KEY, JSON.stringify(kept)); } catch { /* storage off: it asks again next time */ }
  },
};

/** The doc id an activity was started with (additionalData), or ''. */
async function startingDoc(client) {
  try {
    const s = await client.getActivityStartingState();
    const fromUrl = (u) => docIdFromLink(decodeURIComponent(String(u || '').split('#')[1] || '')) || '';
    let data = {};
    try { data = JSON.parse(s?.additionalData || '{}') || {}; } catch { /* not ours */ }
    return docIdFromLink(String(data.doc || '')) || fromUrl(FRAME === 'main-stage' ? s?.mainStageUrl : s?.sidePanelUrl);
  } catch {
    return '';
  }
}

// ---------- the SDK ----------

function loadSdk() {
  if (globalThis.meet?.addon) return Promise.resolve(globalThis.meet);
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = MEET_SDK_URL;
    el.async = true;
    el.addEventListener('load', () => (globalThis.meet?.addon ? resolve(globalThis.meet) : reject(new Error('The Google Meet add-ons SDK did not load.'))));
    el.addEventListener('error', () => reject(new Error('Couldn’t reach the Google Meet add-ons SDK.')));
    document.head.append(el);
  });
}

const inMeet = () => new URLSearchParams(location.search).has('meet_sdk');

// Meet takes createAddonSession() as "the add-on has loaded": wait for the page first.
const loaded = () => (document.readyState === 'complete' ? Promise.resolve() : new Promise((r) => window.addEventListener('load', r, { once: true })));

async function connect() {
  await loaded();
  if (!inMeet()) throw new Error('not-in-meet');
  if (!PROJECT) throw new Error('This page has no Google Cloud project number for Google Meet.');
  const meet = await loadSdk();
  const session = await meet.addon.createAddonSession({ cloudProjectNumber: PROJECT });
  const client = FRAME === 'main-stage' ? await session.createMainStageClient() : await session.createSidePanelClient();
  return { session, client };
}

// ---------- side panel ----------

const ui = {};

function buildBar() {
  ui.stage = h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'meetStage', disabled: '' }, 'Show the map to everyone');
  ui.status = h('p', { class: 'meet-status', id: 'meetStatus', role: 'status', 'aria-live': 'polite' }, 'Connecting to Google Meet…');
  // Starts the desktop app listening to this call (it opens smileandwave://listen;
  // a real link, so the browser treats the click as the person's own).
  ui.listen = h('a', { class: 'btn btn-primary btn-small', id: 'meetListen', href: LISTEN_LINK, hidden: '' }, 'Start listening');
  ui.get = h('p', { class: 'meet-status', id: 'meetGet', hidden: '' },
    'Nothing happened? Smile & Wave for your computer does the listening: ',
    h('a', { href: 'https://github.com/wildpoppyclub/Smile-and-wave/releases/latest', target: '_blank', rel: 'noopener' }, 'get the desktop app'),
    ', open it once, then press Start listening again.');
  ui.listen.addEventListener('click', () => {
    ui.asked = Date.now();
    ui.status.textContent = 'Starting Smile & Wave on your computer… If your browser asks, allow it to open Smile & Wave.';
    setTimeout(() => { if (!ui.listen.hidden) ui.get.hidden = false; }, 12000);
  });
  ui.bar = h('div', { class: 'meet-bar', id: 'meetBar', role: 'region', 'aria-label': 'Google Meet' }, ui.listen, ui.stage, ui.status, ui.get);
  document.querySelector('header.head')?.after(ui.bar);
}

// In Meet the follow dialog is how the call gets linked: say so.
function wordFollowDialog() {
  const t = $('followDialogTitle');
  if (t) t.textContent = 'Paste the call’s Google Doc link';
  const l = $('followLede');
  if (l) l.textContent = 'Smile & Wave shows this meeting’s live AI notes, transcript, comments and map here. Paste the link to the call’s Google Doc that the host shared with you. It is remembered for this meeting.';
}

// If Google's sign-in window can't open in Meet, the join page in a tab of its own can sign in.
function signInFallback() {
  const add = (dialog) => {
    if (dialog.querySelector('.meet-signin-alt')) return;
    // In Meet nothing is pasted: signing in is all it takes.
    if (FRAME === 'side-panel' && dialog.dataset.mode !== 'continue') {
      const t = dialog.querySelector('#signInTitle');
      const l = dialog.querySelector('#signInLede');
      if (t && /Follow a shared call/.test(t.textContent)) {
        t.textContent = 'Open your call';
        if (l) l.textContent = 'Sign in with Google and this meeting’s call opens here by itself: its AI notes, transcript, comments and map. Nothing to paste, nothing to install.';
      }
    }
    const a = h('a', { href: '../join/', target: '_blank', rel: 'noopener', id: 'meetOpenTab' }, 'open Smile & Wave in a new tab');
    const refresh = async () => { const id = await followedDocId(); a.href = `../join/${id ? `#${id}` : ''}`; };
    a.addEventListener('pointerdown', refresh);
    a.addEventListener('focus', refresh);
    refresh();
    dialog.querySelector('.dialog-body')?.append(h('p', { class: 'meet-signin-alt' }, 'Sign-in window didn’t open? Allow pop-ups for meet.google.com, or ', a, '.'));
  };
  const now = $('signInDialog');
  if (now) { add(now); return; }
  const mo = new MutationObserver(() => {
    const d = $('signInDialog');
    if (d) { mo.disconnect(); add(d); }
  });
  mo.observe(document.body, { childList: true });
}

function pageUrl(file, docId) {
  const u = new URL(file, location.href); // only our own parameter: Meet adds its own
  u.search = '';
  if (projectFromUrl()) u.searchParams.set(PROJECT_PARAM, PROJECT);
  u.hash = docId;
  return u.href;
}

async function sidePanel() {
  buildBar();
  wordFollowDialog();
  signInFallback();
  let client = null;
  let meetingId = '';
  let linked = '';

  const paint = async () => {
    const id = await followedDocId();
    ui.stage.disabled = !client || !id;
    ui.stage.hidden = !client || (!id && !ui.listen.hidden);
    return id;
  };
  globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !(FOLLOW_KEY in changes)) return;
    const id = docIdFromLink(changes[FOLLOW_KEY].newValue?.link || '') || '';
    meetingCalls.set(meetingId, id);
    paint();
  });

  ui.stage.addEventListener('click', async () => {
    const id = await followedDocId();
    if (!client || !id) return;
    ui.stage.disabled = true;
    try {
      await client.startActivity({
        mainStageUrl: pageUrl('main-stage.html', id),
        sidePanelUrl: pageUrl('side-panel.html', id),
        additionalData: JSON.stringify({ v: 1, doc: id }),
      });
      ui.status.textContent = 'The map is on the main stage for everyone in the call. Each person signs in to see it.';
    } catch (e) {
      ui.status.textContent = `Google Meet didn’t start it: ${String(e?.message || e)}`;
    } finally {
      paint();
    }
  });

  try {
    ({ client } = await connect());
    try { meetingId = String((await client.getMeetingInfo())?.meetingId || ''); } catch { meetingId = ''; }
    // Which call: the fragment (already followed), the activity, or the one linked in this meeting.
    let id = await followedDocId();
    if (!id) {
      id = (await startingDoc(client)) || meetingCalls.get(meetingId);
      if (id) follow(id);
      linked = id;
    } else {
      meetingCalls.set(meetingId, id);
    }
    ui.status.textContent = id ? 'Follow the call here, then put its map on everyone’s main stage.' : 'Looking for your call…';
  } catch (e) {
    ui.status.textContent = e?.message === 'not-in-meet'
      ? 'Open Smile & Wave from Google Meet’s Activities panel to show the map to everyone in a call.'
      : `Google Meet isn’t connected: ${String(e?.message || e)}`;
  }
  await paint();

  // No call linked yet: find it. After sign-in the newest live call this
  // person owns or was given opens by itself; until one is on, the panel waits
  // and looks again. Pasting a link stays possible from Follow.
  // Always: a call remembered from earlier may have ended, and the one on now wins.
  findCall();
}

const FIND_EVERY_MS = 8000;
const FIND_SOON_MS = 2500; // just after Start listening: the call is about to appear

/** No call is on: Start listening takes the place of Show the map to everyone. */
function waiting(on) {
  if (ui.listen) ui.listen.hidden = !on;
  if (!on && ui.get) ui.get.hidden = true;
}

async function findCall() {
  const web = globalThis.sawWeb;
  if (!web?.findCalls) { $('follow')?.click(); return; }
  const say = (t) => { if (ui.status) ui.status.textContent = t; };
  try {
    const me = await web.google.status(); // the sign-in dialog, once
    if (!me.connected) { say(me.error || 'Google sign-in isn’t set up.'); return; }
    for (;;) {
      const now = await followedDocId();
      let calls = [];
      try {
        calls = await web.findCalls();
      } catch (e) {
        // Drive refused (the box wasn't ticked, or the API is off): the link still works.
        if (now) return;
        say(`Couldn’t look for your call: ${String(e?.message || e)}`);
        if (!$('followDialog')?.open) $('follow')?.click();
        return;
      }
      const lives = calls.filter((c) => c.live);
      if (lives.length) {
        waiting(false);
        // The call that is on now wins over one linked or remembered earlier
        // (it may have ended, or be another account's). One of several live
        // calls that is already open stays.
        if (!lives.some((c) => c.id === now)) {
          say(`Opening ${lives[0].title || 'your call'}…`);
          follow(lives[0].id);
        } else if (/^(Opening|Starting|Not listening|Looking)/.test(ui.status.textContent)) {
          say('Follow the call here, then put its map on everyone’s main stage.');
        }
        await new Promise((r) => setTimeout(r, FIND_EVERY_MS));
        continue;
      }
      waiting(true);
      const justAsked = Date.now() - (ui.asked || 0) < 60000;
      if (!justAsked) say(now ? `The call shown has ended. Press Start listening for this one (${me.email}).` : `Not listening to this call yet (${me.email}). Press Start listening.`);
      await new Promise((r) => setTimeout(r, justAsked ? FIND_SOON_MS : FIND_EVERY_MS));
    }
  } catch (e) {
    say(String(e?.message || e));
  }
}

// ---------- main stage ----------

async function mainStage() {
  document.body.dataset.pane = 'map';
  signInFallback();
  try {
    const { client } = await connect();
    if (!(await followedDocId())) follow(await startingDoc(client));
  } catch {
    // Outside Meet it is the join page with a large map; the fragment says which call.
  }
}

if (FRAME === 'main-stage') mainStage();
else sidePanel();
