// The browser join page (join/index.html, built by scripts/build-web.mjs): the
// workspace page from the extension, unchanged, following a shared call with
// nothing installed. This module runs before map.js and gives it what the
// extension or the desktop app would:
//
//   chrome.*      an in-memory chrome.storage (local and session, onChanged),
//                 chrome.tabs.create that opens a new tab, and nothing else.
//                 The followed call (workspaceFollow) comes from the link's
//                 fragment, #<doc id or Google Docs link>, and is kept in step
//                 with it: the doc id never reaches a server log.
//   sawWeb        Google sign-in with Google Identity Services' token model,
//                 for pageGoogle() (../lib/workspace-page.js). Access tokens
//                 live in this module's memory only (this origin is shared with
//                 other github.io pages, so nothing is stored but the address
//                 last signed in with, as a hint). When a token runs out it is
//                 asked for again without a prompt; a browser that blocks that
//                 popup gets a Continue button, whose click is allowed to.
//
// Only the follower's side of the workspace runs here: hosting a call stays in
// the extension and the desktop app.
//
// Test seam: globalThis.__sawWebTest = { gis, userinfo, docsBase, driveBase },
// set before this module loads, stands in for Google Identity Services (gis:
// an object shaped like google.accounts.oauth2) and the profile request
// (userinfo(token) → { email, name }); docsBase/driveBase redirect the APIs.
//
// Paths are as published (dist-web/web/ beside dist-web/map/ and dist-web/lib/).

import { docIdFromLink, docUrl } from '../lib/gdocs.js';
import { FOLLOW_KEY } from '../map/collab-view.js';
import { h } from '../map/dom.js';

const GIS_URL = 'https://accounts.google.com/gsi/client';
const USERINFO = 'https://www.googleapis.com/oauth2/v3/userinfo';
// Following reads and writes Google Docs other people shared with this person
// (the notes doc and the workspace doc). Only per-file access is asked for
// (drive.file, not all of the person's Docs): the first time a call's doc is
// opened, the person hands it over in Google's file picker (grant.html, in a
// window of its own: the picker needs more room than Meet's side panel has).
// Google remembers that, so it is once per call. openid, email and profile say
// who is here.
export const DOCS_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const WEB_SCOPES = ['openid', 'email', 'profile', DOCS_SCOPE];
const HINT_KEY = 'sawWebHint';
const GRANT_PAGE = '../web/grant.html';
const GRANT_WINDOW = 'popup,width=820,height=660';
const EARLY_MS = 60000; // a token this close to running out is asked for again
const POPUP_ERRORS = new Set(['popup_failed_to_open', 'popup_closed']);

const test = globalThis.__sawWebTest || null;
const clientId = String(document.querySelector('meta[name="saw-web-client-id"]')?.content || '').trim();
// Google's file picker: the Cloud project the OAuth client belongs to (its
// leading digits; drive.file access is granted to that app) and its API key.
const APP_ID = clientId.match(/^(\d{6,})-/)?.[1] || '';
const PICKER_KEY = String(document.querySelector('meta[name="saw-web-picker-key"]')?.content || '').trim();
const hint = {
  get() { try { return localStorage.getItem(HINT_KEY) || ''; } catch { return ''; } },
  set(v) { try { if (v) localStorage.setItem(HINT_KEY, v); else localStorage.removeItem(HINT_KEY); } catch { /* private mode */ } },
};

document.documentElement.classList.add('saw-web');

// ---------- chrome.* ----------

/** A chrome.storage stand-in kept in memory: local and session areas, get/set/remove, onChanged. */
export function memoryStorage(seed = {}) {
  const data = { local: { ...(seed.local || {}) }, session: { ...(seed.session || {}) } };
  const listeners = new Set();
  const copy = (v) => (v === undefined ? v : structuredClone(v));
  const tell = (changes, name) => setTimeout(() => { for (const fn of listeners) fn(copy(changes), name); }, 0);
  const area = (name) => ({
    async get(keys) {
      const all = data[name];
      if (keys == null) return copy(all);
      const defaults = typeof keys === 'object' && !Array.isArray(keys) ? keys : {};
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const out = {};
      for (const k of list) {
        if (k in all) out[k] = copy(all[k]);
        else if (k in defaults) out[k] = copy(defaults[k]);
      }
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items || {})) {
        changes[k] = { oldValue: copy(data[name][k]), newValue: copy(v) };
        data[name][k] = copy(v);
      }
      tell(changes, name);
    },
    async remove(keys) {
      const changes = {};
      for (const k of [].concat(keys)) {
        if (!(k in data[name])) continue;
        changes[k] = { oldValue: copy(data[name][k]) };
        delete data[name][k];
      }
      if (Object.keys(changes).length) tell(changes, name);
    },
  });
  return {
    data,
    local: area('local'),
    session: area('session'),
    onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn), hasListener: (fn) => listeners.has(fn) },
  };
}

/** The call a join link's fragment names: the canonical Docs link, or ''. */
export function linkFromFragment(hash) {
  let raw = String(hash || '').replace(/^#/, '').trim();
  try { raw = decodeURIComponent(raw); } catch { /* not encoded */ }
  const id = docIdFromLink(raw);
  return id ? docUrl(id) : '';
}

const first = linkFromFragment(location.hash);
const storage = memoryStorage({ local: first ? { [FOLLOW_KEY]: { link: first, title: '', at: Date.now() } } : {} });

const chromeShim = {
  runtime: {
    id: 'saw-web',
    getURL: () => '', // there are no extension pages here (settings links are hidden)
    sendMessage: async () => ({ ok: false, error: 'Not available on the join page.' }),
  },
  tabs: {
    // Only Google Docs links are opened (openDocsUrl in collab.js checks).
    async create({ url } = {}) {
      window.open(String(url || ''), '_blank', 'noopener,noreferrer');
      return {};
    },
  },
  storage,
};
Object.defineProperty(window, 'chrome', { value: chromeShim, configurable: true, writable: true });

// The fragment and the followed call stay in step: following another call (or
// stopping) changes the address, and a new fragment follows that call.
storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !(FOLLOW_KEY in changes)) return;
  const id = docIdFromLink(changes[FOLLOW_KEY].newValue?.link || '');
  const want = id ? `#${id}` : '';
  if (location.hash !== want) history.replaceState(history.state, '', `${location.pathname}${location.search}${want}`);
});
window.addEventListener('hashchange', () => {
  const link = linkFromFragment(location.hash);
  const now = storage.data.local[FOLLOW_KEY]?.link || '';
  if (link && docIdFromLink(link) !== docIdFromLink(now)) storage.local.set({ [FOLLOW_KEY]: { link, title: '', at: Date.now() } });
  else if (!link && now && !location.hash) storage.local.remove(FOLLOW_KEY);
});

// ---------- Google Identity Services ----------

let gisLoading = null;
function loadGis() {
  if (test?.gis) return Promise.resolve(test.gis);
  if (globalThis.google?.accounts?.oauth2) return Promise.resolve(globalThis.google.accounts.oauth2);
  gisLoading ||= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = GIS_URL;
    el.async = true;
    el.addEventListener('load', () => {
      const o = globalThis.google?.accounts?.oauth2;
      if (o) resolve(o); else reject(new Error('Google sign-in did not load. Reload the page to try again.'));
    });
    el.addEventListener('error', () => reject(new Error('Couldn’t reach Google sign-in. Check your connection, then try again.')));
    document.head.append(el);
  }).catch((e) => { gisLoading = null; throw e; });
  return gisLoading;
}

const auth = {
  token: '',
  exp: 0,
  email: '',
  name: '',
  client: null,
  oauth2: null,
  waiting: [],       // { resolve, reject } for the request on its way
  next: [],          // token() calls waiting for the person to press Continue
  signedIn: null,    // resolves once there is a token and an address
  refreshing: null,
};
let markSignedIn;
auth.signedIn = new Promise((resolve) => { markSignedIn = resolve; });

class SignInError extends Error {
  constructor(message, type = '') {
    super(message);
    this.name = 'SignInError';
    this.type = type;
  }
}

async function whoIs(token) {
  if (test?.userinfo) return test.userinfo(token);
  const res = await fetch(USERINFO, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new SignInError(`Google didn’t say who you are (HTTP ${res.status}).`);
  return res.json();
}

function settle(fn) {
  const list = auth.waiting;
  auth.waiting = [];
  for (const w of list) fn(w);
}

async function onToken(resp) {
  try {
    if (!resp || resp.error || !resp.access_token) {
      throw new SignInError(resp?.error_description || resp?.error || 'Google didn’t sign you in.', resp?.error || '');
    }
    if (auth.oauth2.hasGrantedAllScopes && !auth.oauth2.hasGrantedAllScopes(resp, DOCS_SCOPE)) {
      throw new SignInError('Following a call needs access to the Google Docs you choose for it. Sign in again and leave “See, edit, create and delete only the specific Google Drive files you use with this app” ticked.', 'scope');
    }
    if (!auth.email) {
      const me = await whoIs(resp.access_token);
      const email = String(me?.email || '').trim();
      if (!email) throw new SignInError('Google didn’t share your email address, which the call uses to show you are here.', 'email');
      auth.email = email;
      auth.name = String(me?.name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      hint.set(email);
    }
    auth.token = resp.access_token;
    auth.exp = Date.now() + (Number(resp.expires_in) || 3600) * 1000;
    settle((w) => w.resolve(auth.token));
    const next = auth.next;
    auth.next = [];
    for (const w of next) w.resolve(auth.token);
    markSignedIn();
    closeDialog();
    showAccount();
  } catch (e) {
    settle((w) => w.reject(e));
  }
}

function onTokenError(err) {
  const type = String(err?.type || '');
  const msg = type === 'popup_failed_to_open'
    ? 'Your browser blocked Google’s sign-in window. Allow pop-ups for this page, then try again.'
    : type === 'popup_closed' ? 'The sign-in window was closed before you signed in.'
      : String(err?.message || 'Google sign-in didn’t work. Try again.');
  settle((w) => w.reject(new SignInError(msg, type)));
}

/** Ask Google for a token. Without a click in the page, browsers may block its window (a SignInError with a popup type). */
async function ask({ select = false } = {}) {
  if (!clientId) throw new SignInError(NOT_SET_UP, 'not_configured');
  auth.oauth2 ||= await loadGis();
  auth.client ||= auth.oauth2.initTokenClient({
    client_id: clientId,
    scope: WEB_SCOPES.join(' '),
    prompt: '',
    callback: onToken,
    error_callback: onTokenError,
  });
  return new Promise((resolve, reject) => {
    auth.waiting.push({ resolve, reject });
    if (auth.waiting.length > 1) return; // one request at a time; this one shares it
    const loginHint = auth.email || hint.get();
    auth.client.requestAccessToken({ prompt: select || !loginHint ? 'select_account' : '', ...(loginHint && !select ? { login_hint: loginHint } : {}) });
  });
}

const NOT_SET_UP = 'This page isn’t set up for Google sign-in yet. Ask the person who sent you the link to follow it in the Smile & Wave Chrome extension instead.';

// A fresh token without a click; when the browser blocks that, the Continue
// button asks, and every caller waits for it.
function freshToken() {
  auth.refreshing ||= (async () => {
    try {
      return await ask();
    } catch (e) {
      if (!POPUP_ERRORS.has(e?.type)) throw e;
      openDialog('continue');
      return new Promise((resolve, reject) => auth.next.push({ resolve, reject }));
    }
  })().finally(() => { auth.refreshing = null; });
  return auth.refreshing;
}

export const sawWeb = {
  clientId,
  google: {
    bases: { ...(test?.docsBase ? { docsBase: test.docsBase } : {}), ...(test?.driveBase ? { driveBase: test.driveBase } : {}) },
    /** Who is signed in; waits for the person to sign in first. */
    async status() {
      if (!clientId) return { connected: false, configured: false, error: NOT_SET_UP };
      if (!auth.token) openDialog('signin');
      await auth.signedIn;
      return { connected: true, configured: true, email: auth.email, name: auth.name };
    },
    async token({ force = false } = {}) {
      try {
        if (!force && auth.token && auth.exp - EARLY_MS > Date.now()) return { ok: true, token: auth.token };
        return { ok: true, token: await freshToken() };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },
    /** Google won't open this doc for the app yet: ask the person to hand it over. True: try again. */
    grant(docId) {
      return grantDoc(docId);
    },
  },
  /** Forget this account and sign in again (a page reload starts the call afresh). */
  switchAccount() {
    const token = auth.token;
    hint.set('');
    try { if (token) auth.oauth2?.revoke?.(token, () => {}); } catch { /* best effort */ }
    location.reload();
  },
};
Object.defineProperty(window, 'sawWeb', { value: sawWeb, configurable: true, writable: true });

// ---------- the sign-in dialog ----------

const ui = {};

function buildDialog() {
  if (ui.dialog) return;
  ui.title = h('h2', { id: 'signInTitle' });
  ui.lede = h('p', { class: 'dialog-lede', id: 'signInLede' });
  ui.go = h('button', { type: 'button', class: 'btn btn-primary', id: 'signInGo' });
  ui.error = h('p', { class: 'dialog-status is-error', id: 'signInError', role: 'alert' });
  ui.fine = h('p', { class: 'sign-in-fine' },
    'Use the Google account the call was shared with. There is no Smile & Wave server: this page reads the call’s Google Docs straight from Google, and forgets your sign-in when you close the tab.');
  ui.dialog = h('dialog', { id: 'signInDialog', class: 'dialog sign-in', 'aria-labelledby': 'signInTitle', 'aria-describedby': 'signInLede' },
    h('div', { class: 'dialog-in' },
      h('div', { class: 'dialog-head' }, ui.title),
      ui.lede,
      h('div', { class: 'dialog-body dialog-end' }, ui.go, ui.error, ui.fine)));
  // Nothing of the call shows without Google: the dialog stays until then.
  ui.dialog.addEventListener('cancel', (e) => e.preventDefault());
  ui.go.addEventListener('click', signInClicked);
  document.body.append(ui.dialog);
}

function openDialog(mode) {
  buildDialog();
  const following = Boolean(storage.data.local[FOLLOW_KEY]);
  ui.dialog.dataset.mode = mode;
  ui.title.textContent = mode === 'continue' ? 'Still following?' : following ? 'Join the call' : 'Follow a shared call';
  ui.lede.textContent = mode === 'continue'
    ? 'Your Google sign-in for this tab ran out. Continue to keep following the call.'
    : following
      ? 'Sign in with Google to follow this call as it happens: its AI notes, transcript, comments, team notes and map. Nothing to install.'
      : 'Sign in with Google to follow a call someone shared with you: its AI notes, transcript, comments, team notes and map. Nothing to install.';
  ui.go.textContent = mode === 'continue' ? 'Continue' : 'Sign in with Google';
  ui.go.disabled = false;
  ui.error.textContent = '';
  if (!ui.dialog.open) ui.dialog.showModal();
  ui.go.focus();
}

function closeDialog() {
  if (ui.dialog?.open) ui.dialog.close();
}

async function signInClicked() {
  ui.go.disabled = true;
  ui.error.textContent = '';
  try {
    await ask(); // onToken closes the dialog and wakes whoever waits
  } catch (e) {
    ui.error.textContent = String(e?.message || e);
    if (e?.type === 'email' || e?.type === 'scope') auth.email = ''; // ask who it is again next time
  } finally {
    ui.go.disabled = false;
  }
}

// ---------- handing a call's docs over (Google's file picker) ----------

// Each doc is asked for once per page: what the person picked is tried again
// once; a doc they didn't pick (or Google still won't open) fails as before.
const grants = new Map(); // doc id → Promise<boolean>, or false once used

function grantDoc(docId) {
  const id = String(docId || '');
  if (!id) return Promise.resolve(false);
  const had = grants.get(id);
  if (had) return had;
  if (had === false) return Promise.resolve(false);
  const p = askGrant(id).then((picked) => {
    for (const d of picked) if (!grants.has(d) || d === id) grants.set(d, Promise.resolve(true));
    const ok = picked.includes(id);
    // Tried again once: after that, a refusal is about the doc, not the picker.
    setTimeout(() => { for (const d of new Set([id, ...picked])) grants.set(d, false); }, 0);
    return ok;
  });
  grants.set(id, p);
  return p;
}

const grantUi = {};
let grantJob = null; // { id, resolve } while the dialog or the picker window is open

function buildGrantDialog() {
  if (grantUi.dialog) return;
  grantUi.go = h('button', { type: 'button', class: 'btn btn-primary', id: 'grantGo' }, 'Choose the doc');
  grantUi.not = h('button', { type: 'button', class: 'btn btn-secondary', id: 'grantNot' }, 'Not now');
  grantUi.error = h('p', { class: 'dialog-status is-error', id: 'grantError', role: 'alert' });
  grantUi.dialog = h('dialog', { id: 'grantDialog', class: 'dialog sign-in', 'aria-labelledby': 'grantTitle', 'aria-describedby': 'grantLede' },
    h('div', { class: 'dialog-in' },
      h('div', { class: 'dialog-head' }, h('h2', { id: 'grantTitle' }, 'Open the call’s Google Doc')),
      h('p', { class: 'dialog-lede', id: 'grantLede' },
        'Smile & Wave only opens the Google Docs you hand it, not the rest of your Drive. Google’s file picker opens in a small window with the call’s doc already there: select it and press Select. You do this once per call.'),
      h('div', { class: 'dialog-body dialog-end' },
        h('div', { class: 'grant-buttons' }, grantUi.go, grantUi.not),
        grantUi.error,
        h('p', { class: 'sign-in-fine' }, 'Nothing shows in the picker? The call’s doc hasn’t been shared with this Google account: ask the host to share it.'))));
  grantUi.dialog.addEventListener('cancel', () => endGrant([]));
  grantUi.not.addEventListener('click', () => endGrant([]));
  grantUi.go.addEventListener('click', openPicker);
  document.body.append(grantUi.dialog);
}

function askGrant(id) {
  return new Promise((resolve) => {
    // One at a time: a second doc waits for the first.
    const start = () => {
      grantJob = { id, resolve, win: null, timer: 0 };
      buildGrantDialog();
      grantUi.error.textContent = '';
      grantUi.go.disabled = false;
      if (!grantUi.dialog.open) grantUi.dialog.showModal();
      grantUi.go.focus();
    };
    if (!grantJob) start();
    else grantQueue.push(start);
  });
}
const grantQueue = [];

function endGrant(picked) {
  const job = grantJob;
  if (!job) return;
  grantJob = null;
  clearInterval(job.timer);
  try { if (job.win && !job.win.closed) job.win.close(); } catch { /* gone */ }
  if (grantUi.dialog?.open) grantUi.dialog.close();
  job.resolve(Array.isArray(picked) ? picked.map(String) : []);
  grantQueue.shift()?.();
}

async function openPicker() {
  const job = grantJob;
  if (!job) return;
  grantUi.error.textContent = '';
  if (test?.picker) { endGrant(await test.picker(job.id)); return; } // unit-test seam
  // Opened at once, in the click: a window opened later is blocked.
  const win = window.open(GRANT_PAGE, 'sawGrant', GRANT_WINDOW);
  if (!win) {
    grantUi.error.textContent = 'Your browser blocked the file picker’s window. Allow pop-ups for this page, then press Choose the doc again.';
    return;
  }
  job.win = win;
  grantUi.go.disabled = true;
  clearInterval(job.timer);
  job.timer = setInterval(() => { if (grantJob === job && win.closed) endGrant([]); }, 500);
}

// The picker window (grant.html) says it is ready, then what was picked.
window.addEventListener('message', async (e) => {
  const job = grantJob;
  if (!job?.win || e.source !== job.win || e.origin !== location.origin) return;
  const m = e.data || {};
  if (m.type === 'saw-grant-ready') {
    const t = await sawWeb.google.token();
    if (!t.ok) { endGrant([]); return; }
    job.win.postMessage({ type: 'saw-grant-start', doc: job.id, token: t.token, appId: APP_ID, key: PICKER_KEY }, location.origin);
  } else if (m.type === 'saw-grant-done') {
    endGrant(m.picked);
  }
});

// Who is signed in, and a way to switch: a guest signed in with the wrong account sees nothing of the call.
function showAccount() {
  let el = document.getElementById('webAccount');
  if (!el) {
    el = h('span', { class: 'web-account', id: 'webAccount' },
      h('span', { class: 'web-account-email' }),
      h('button', { type: 'button', class: 'link', title: 'Sign in with another Google account' }, 'Switch account'));
    el.querySelector('button').addEventListener('click', () => sawWeb.switchAccount());
    document.querySelector('.titlebar')?.append(el);
  }
  el.querySelector('.web-account-email').textContent = auth.email;
}
