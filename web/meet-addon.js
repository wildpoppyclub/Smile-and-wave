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
// storage, which Chrome keys to meet.google.com for an iframe). Whichever it
// starts on, the call that is on now for this Google account takes over
// (findCall: sawWeb.findCalls() in web-shim.js, asked every few seconds for as
// long as the panel is open; the call the desktop app's Meet pointer names
// opens at the next look, where Drive's search lists a new call a minute or two
// late). While no call is on, "Start listening" starts the
// desktop app. "Show the map to everyone" starts an activity: every
// participant's main stage opens main-stage.html#<doc id>.
//
// Start listening never takes this frame anywhere. Meet lets the add-on's frame
// show nothing but https pages of the add-on's own origins, and a link to the
// desktop app in here replaces the whole panel with the browser's "This content
// is blocked" page. So the button opens a small window of our own, listen.html
// (listen.js), with the signed-in address and the meeting's code after its #,
// and that page hands the app's link to the browser. It does so by itself only
// for a window this panel vouches for (vouch()). Nothing in this module knows
// that link, sets location (but its own #<doc id>), or makes a link or a frame
// that leads anywhere but an https page.
//
// Main stage: the same page with the map large and the call column hidden.
//
// The SDK is Google's, loaded from www.gstatic.com at a pinned version (the
// page's CSP allows exactly that file). Outside Meet (no meet_sdk parameter)
// the page still works as the join page and says where the button lives.
// test/web/meet.mjs routes that URL to a stand-in with the same functions.

import { docIdFromLink } from '../lib/gdocs.js';
import { FOLLOW_KEY } from '../map/collab-view.js';
import { h } from '../map/dom.js';

export const MEET_SDK_VERSION = '1.2.0';
export const MEET_SDK_URL = `https://www.gstatic.com/meetjs/addons/${MEET_SDK_VERSION}/meet.addons.js`;
const CALLS_KEY = 'sawMeetCalls'; // { [meetingId]: { doc, at } }, newest few only
const KEEP_CALLS = 20;
// The Start listening window: our own page beside this one, in a small window of its own.
const LISTEN_PAGE = '../web/listen.html';
const LISTEN_WINDOW = 'popup,width=560,height=660';
const GET_APP = 'https://github.com/wildpoppyclub/Smile-and-wave/releases/latest';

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

const STARTING = 'Starting Smile & Wave on your computer… If the small window asks, choose Open Smile & Wave.';
const FOLLOWING = 'Follow the call here, then put its map on everyone’s main stage.';
// After a press, while this account has no Meet pointer yet (findCall says when).
const FIRST_WAIT = (email) => `Waiting for your call. The first time, Google can take a minute or two to show Smile & Wave’s calls to ${email}.`;

/**
 * The bar's line about finding the call. What it said last is kept, so that
 * once the call is found only that gives way, not what another button has said
 * since (the map is on the main stage; Meet refused).
 */
function say(text) {
  ui.said = text;
  // Written again unchanged, a screen reader would read it out again.
  if (ui.status && ui.status.textContent !== text) ui.status.textContent = text;
}

function buildBar() {
  ui.stage = h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'meetStage', disabled: '' }, 'Show the map to everyone');
  ui.status = h('p', { class: 'meet-status', id: 'meetStatus', role: 'status', 'aria-live': 'polite' }, 'Connecting to Google Meet…');
  // Starts the desktop app listening to this call. A button, never a link to
  // the app: its click opens the Start listening window (startListening).
  ui.listen = h('button', { type: 'button', class: 'btn btn-primary btn-small', id: 'meetListen', hidden: '' }, 'Start listening');
  // The way round a window the browser didn't open: a plain link to the same
  // page. rel="opener", so that page knows this panel sent it (a
  // target="_blank" link has no opener otherwise) and can say it is there.
  ui.listenTab = h('a', { href: LISTEN_PAGE, target: '_blank', rel: 'opener', id: 'meetListenTab' }, 'open it in a new tab');
  ui.blocked = h('p', { class: 'meet-status meet-more', id: 'meetListenBlocked', hidden: '' },
    'If no Smile & Wave window opened, allow pop-ups for meet.google.com and press Start listening again, or ', ui.listenTab, '.');
  // For a press that has brought no call after a while (started() words its
  // first part, which names the signed-in address).
  ui.getLead = h('span', {});
  ui.get = h('p', { class: 'meet-status meet-more', id: 'meetGet', hidden: '' },
    ui.getLead,
    h('a', { href: GET_APP, target: '_blank', rel: 'noopener' }, 'Get the desktop app'),
    ', open it once, then press Start listening again.');
  ui.listen.addEventListener('click', startListening);
  // The tab it opens is vouched for as the window is (the link's href is its exact address).
  ui.listenTab.addEventListener('click', () => { vouch(ui.listenTab.href); started(); });
  // The Start listening window says it is there (this origin only). One that
  // came from the plain link was not opened by window.open: its window is
  // taken from the message, so that it can be closed too.
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || e.data?.type !== 'saw-listen-here' || !e.source) return;
    if (!ui.helper || ui.helper.closed) ui.helper = e.source;
    // Whether the signed-in address could go to the app with the link (an
    // address with an apostrophe can't): if not, the app asks nobody about
    // sharing, and the hint doesn't say it will. A window that doesn't say: it could.
    ui.passed = e.data.account !== false;
    if (ui.live) closeHelper(); // the call is on already
  });
  ui.bar = h('div', { class: 'meet-bar', id: 'meetBar', role: 'region', 'aria-label': 'Google Meet' }, ui.listen, ui.stage, ui.status, ui.blocked, ui.get);
  document.querySelector('header.head')?.after(ui.bar);
}

/** The Start listening window's address. Who asks and for which meeting go after the #: they never reach a server. */
function listenPageUrl() {
  const u = new URL(LISTEN_PAGE, location.href);
  u.search = ''; // our own page only: none of Meet's parameters go along
  const q = new URLSearchParams();
  if (ui.me) q.set('as', ui.me);
  if (ui.meetingCode) q.set('m', ui.meetingCode);
  u.hash = q.toString();
  return u.href;
}

function closeHelper() {
  const w = ui.helper;
  ui.helper = null;
  try { if (w && !w.closed) w.close(); } catch { /* gone already */ }
}

/**
 * Vouch for the Start listening window about to open at `href`: a mark on this
 * page's own window, which only a page of this site can read or write.
 * listen.js asks for the app by itself only when its opener carries a mark for
 * its own exact address, less than 30 s old, and takes it (one press, one
 * window that asks). That its opener is a page of this site proves nothing: an
 * opener is a window, and whoever opened a window can send their own to any
 * page of this site first.
 */
function vouch(href) {
  window.sawListenAsk = { href, at: Date.now() };
}

function startListening() {
  const url = listenPageUrl();
  ui.listenTab.href = url;
  closeHelper(); // a fresh window each press: one that is already on that page would not ask for the app again
  vouch(url);
  // Opened here and now, in the click: after an await the browser would block it.
  let win = null;
  try { win = window.open(url, '_blank', LISTEN_WINDOW); } catch { win = null; }
  ui.helper = win;
  // No window in hand is no proof that none opened (under some pages' opener
  // policy the window opens and nothing is handed back). So the panel carries
  // on as started, and says what to do in case there is none.
  ui.blocked.hidden = Boolean(win);
  started();
}

/** Start listening was pressed: say so, and look for the call more often for a while. */
function started() {
  ui.asked = Date.now();
  say(STARTING);
  setTimeout(() => {
    if (ui.listen.hidden) return; // the call came
    // The question about sharing comes only if the window could pass the address on (ui.passed).
    const asks = ui.passed === false ? '' : `: the first time, it asks whether to share your calls with ${ui.me || 'this account'}`;
    ui.getLead.textContent = `Nothing yet? Look at Smile & Wave on your computer${asks}. It needs Smile & Wave 1.6.14 or later (open the app and press Restart to update). No Smile & Wave on this computer? `;
    ui.get.hidden = false;
  }, HINT_MS);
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
  ui.repaint = paint; // for waiting(): the two buttons take each other's place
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
    try {
      const info = await client.getMeetingInfo();
      meetingId = String(info?.meetingId || '');
      ui.meetingCode = String(info?.meetingCode || ''); // goes along with Start listening
    } catch { meetingId = ''; }
    // Which call: the fragment (already followed), the activity, or the one linked in this meeting.
    let id = await followedDocId();
    if (!id) {
      id = (await startingDoc(client)) || meetingCalls.get(meetingId);
      if (id) follow(id);
      linked = id;
    } else {
      meetingCalls.set(meetingId, id);
    }
    ui.status.textContent = id ? FOLLOWING : 'Looking for your call…';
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
const FIND_SOON_MS = 2500; // just after Start listening, or while a call is starting: it is about to appear
const ASKED_MS = 60000; // how long "just after Start listening" lasts
const FIRST_WAIT_MS = 5 * 60 * 1000; // how long after a press FIRST_WAIT may be said
// How long a call that was on may go unread (its doc couldn't be read) before
// it counts as over: as long as it counts as on without a word from its host
// (LIVE_MS in web-shim.js).
const UNREAD_MS = 4 * 60 * 1000;
const HINT_MS = 12000; // a press that has brought no call for this long gets the hint (#meetGet)
const RETRY_MS = 5000; // after a search that failed; doubled each time it fails again,
const RETRY_MAX_MS = 60000; // up to this

/** No call is on: Start listening takes the place of Show the map to everyone. */
function waiting(on) {
  ui.live = !on;
  if (ui.listen) ui.listen.hidden = !on;
  if (!on) {
    if (ui.get) ui.get.hidden = true;
    if (ui.blocked) ui.blocked.hidden = true;
    closeHelper(); // the call is on: the Start listening window has done its job
  }
  ui.repaint?.();
}

async function findCall() {
  const web = globalThis.sawWeb;
  if (!web?.findCalls) { $('follow')?.click(); return; }
  let me = null;
  try {
    me = await web.google.status(); // the sign-in dialog, once
  } catch (e) {
    say(String(e?.message || e));
    return;
  }
  if (!me?.connected) { say(me?.error || 'Google sign-in isn’t set up.'); return; }
  ui.me = me.email;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  let fails = 0; // searches that failed, in a row
  let offered = false; // the paste-a-link dialog: once
  let startingSince = 0; // when a call was first seen starting
  let seen = { ids: new Set(), at: 0 }; // the calls that were on at the last look that found one, and when
  let unread = 0; // looks in a row that left the bar as it was (a call's doc couldn't be read)
  // The panel never stops looking. A call lasts an hour, the search runs every
  // few seconds, and one that fails (offline for a moment, Google busy, the
  // sign-in on its way out) must not leave the panel deaf to the next call.
  for (;;) {
    let wait = FIND_EVERY_MS;
    const now = await followedDocId();
    try {
      const calls = await web.findCalls();
      fails = 0;
      const lives = calls.filter((c) => c.live);
      // The call the bar shows as on could not be read this time (Google
      // busy, the network gone for a moment): that is no sign it has ended.
      // Nor, before the bar has said whether a call is on (the panel's first
      // answers), is a call that could not be read a sign that none is: the
      // bar keeps the line it opened with, for two looks at most.
      const unsure = !lives.length && ((ui.live === true && Date.now() - seen.at < UNREAD_MS
        && calls.some((c) => c.state === 'unread' && (c.id === now || seen.ids.has(c.id))))
        || (ui.live === undefined && unread < 2 && calls.some((c) => c.state === 'unread')));
      unread = unsure ? unread + 1 : 0;
      if (unsure) {
        // The bar and its line stay as they are; look again soon (then at the usual pace).
        wait = unread > 1 ? FIND_EVERY_MS : FIND_SOON_MS;
      } else if (lives.length) {
        seen = { ids: new Set(lives.map((c) => c.id)), at: Date.now() };
        waiting(false);
        startingSince = 0;
        // The call that is on now wins over one linked or remembered earlier
        // (it may have ended, or be another account's). One of several live
        // calls that is already open stays.
        if (!lives.some((c) => c.id === now)) {
          say(`Opening ${lives[0].title || 'your call'}…`);
          follow(lives[0].id);
        } else if (ui.status.textContent === ui.said || /^Looking/.test(ui.status.textContent)) {
          say(FOLLOWING);
        }
      } else {
        waiting(true);
        const sincePress = ui.asked ? Date.now() - ui.asked : Infinity;
        const justAsked = sincePress < ASKED_MS;
        // No Meet pointer known yet (web-shim.js counts them): the call the press brings is found by Drive's
        // search alone, which lists a new doc a minute or two late, so "No call is on" would be false. With a
        // pointer the call opens at the next look, and the usual lines are true.
        const firstWait = sincePress < FIRST_WAIT_MS && !(calls.pointers > 0);
        // Its doc is there with nothing from the host in it yet: the app has only just begun.
        const starting = calls.some((c) => c.state === 'starting');
        startingSince = starting ? startingSince || Date.now() : 0;
        if (starting) say('Smile & Wave is starting this call…');
        else if (justAsked) say(STARTING);
        else if (firstWait) say(FIRST_WAIT(me.email));
        // Only of a call this account's search knows: one opened by a link may be on without being listed.
        else if (now && calls.some((c) => c.id === now)) say('That call has ended. Press Start listening for this one.');
        else say(`No call is on for ${me.email} yet.`);
        // Soon again while the call is about to appear (not for ever: a doc may be left with nothing in it).
        if (justAsked || (starting && Date.now() - startingSince < ASKED_MS)) wait = FIND_SOON_MS;
      }
    } catch (e) {
      fails += 1;
      // Nothing says a call is on: Start listening stays within reach.
      if (ui.live !== true) waiting(true);
      const refused = Boolean(e?.scope); // Google Drive itself, at sign-in (a box left unticked)
      // Said once: say() leaves a line that hasn't changed alone. A press of
      // Start listening keeps its own line for its minute.
      const pressed = ui.said === STARTING && Date.now() - (ui.asked || 0) < ASKED_MS;
      if (!pressed) say(`Couldn’t look for your call${refused ? '' : ', trying again'}: ${String(e?.message || e)}`);
      // Refused, looking again can't help until the person signs in afresh, and
      // the call's link still works: ask for it, once.
      if (refused && !offered && !now) {
        offered = true;
        if (!$('followDialog')?.open) $('follow')?.click();
      }
      wait = refused ? RETRY_MAX_MS : Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (fails - 1));
    }
    await pause(wait);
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
