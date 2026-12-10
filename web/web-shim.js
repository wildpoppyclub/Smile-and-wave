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
//                 for pageGoogle() (../lib/workspace-page.js). On the join page
//                 access tokens live in this module's memory only (this origin
//                 is shared with other github.io pages, so nothing is stored
//                 but the address last signed in with, as a hint). When a token
//                 runs out it is asked for again without a prompt; a browser
//                 that blocks that popup gets a Continue button, whose click is
//                 allowed to.
//
//                 The Google Meet add-on's pages (the ones built with a
//                 saw-meet-frame meta tag) also keep the sign-in for the
//                 browser tab: Meet makes the panel's page anew every time the
//                 panel is opened, and it would ask each time. What is kept is
//                 the one-hour access token with its expiry, the address and
//                 the name, in sessionStorage (sawWebSession), never
//                 localStorage and never anything that renews itself. It is
//                 dropped by Switch account, when Google refuses it and when it
//                 runs out; closing the tab ends it. Where storage is off the
//                 token stays in memory, as on the join page.
//
//                 sawWeb.findCalls(), for the Meet side panel: the calls this
//                 account can open, and which of them is on now. The call
//                 the desktop app's Meet pointer names comes first: Google
//                 Drive's search lists a new call's doc a minute or two late,
//                 and the pointer, read by id, never is (see "the Meet
//                 pointer" below).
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

// From the older modules, only names every published copy of them exports: a
// browser keeps each module for ten minutes, so for a while after an update it
// can pair this file with the copies from before. meet-pointer.js is new.
import { DOCS_BASE, docIdFromLink, docUrl } from '../lib/gdocs.js';
import { WORKSPACE_FIELDS, readWorkspace } from '../lib/workspace-share.js';
import { POINTER_QUERY, POINTER_TITLE, fetchPointer, pointedCall } from '../lib/meet-pointer.js';
import { FOLLOW_KEY } from '../map/collab-view.js';
import { h } from '../map/dom.js';

const GIS_URL = 'https://accounts.google.com/gsi/client';
const USERINFO = 'https://www.googleapis.com/oauth2/v3/userinfo';
// Following reads and writes Google Docs other people shared with this person
// (the notes doc and the workspace doc, by id), which drive.file can't: it only
// opens files this app made or was handed through Google's file picker. The
// follower never calls Drive (sharing stays with the host), so `documents` is
// the one Google Docs scope; openid, email and profile say who is here.
export const DOCS_SCOPE = 'https://www.googleapis.com/auth/documents';
// Finding the call without a link: the newest live call among the docs this
// person owns or was given (names and dates only; the docs are read with the
// scope above).
export const FIND_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly';
export const WEB_SCOPES = ['openid', 'email', 'profile', DOCS_SCOPE, FIND_SCOPE];
const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';
const WORKSPACE_NAME = 'Smile & Wave workspace'; // createWorkspace's title ends with it
export const LIVE_MS = 4 * 60 * 1000; // the host writes at least once a minute while a call is on
const HINT_KEY = 'sawWebHint';
const SESSION_KEY = 'sawWebSession'; // the Meet pages' sign-in, kept for the tab: { v, client, token, exp, email, name }
const EARLY_MS = 60000; // a token this close to running out is asked for again
const POPUP_ERRORS = new Set(['popup_failed_to_open', 'popup_closed']);

const test = globalThis.__sawWebTest || null;
const clientId = String(document.querySelector('meta[name="saw-web-client-id"]')?.content || '').trim();
// The Google Meet add-on's pages say which they are in a meta tag (scripts/build-web.mjs): '' on the join page.
const meetFrame = String(document.querySelector('meta[name="saw-meet-frame"]')?.content || '').trim();
const hint = {
  get() { try { return localStorage.getItem(HINT_KEY) || ''; } catch { return ''; } },
  set(v) { try { if (v) localStorage.setItem(HINT_KEY, v); else localStorage.removeItem(HINT_KEY); } catch { /* private mode */ } },
};

// In Meet the page is worded and laid out by its classes, and they go on here,
// before map.js draws anything: web/meet-addon.js only runs after the first
// render, and what was drawn by then (the join page's empty state) stays.
document.documentElement.classList.add('saw-web', ...(meetFrame ? ['saw-meet', meetFrame === 'main-stage' ? 'saw-meet-stage' : 'saw-meet-side'] : []));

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

// The sign-in, kept for the tab on the Google Meet add-on's pages. Meet makes
// the side panel's page anew whenever the panel is opened, and the main stage
// is one more page in the same tab: without this, each of them asks to sign in.
// sessionStorage lasts as long as the tab and no other tab sees it. Every use is
// guarded: where storage is off (a browser set to block it in embedded pages)
// the token stays in memory and the page asks as it always did.
const KEEP = Boolean(meetFrame);
let leaving = false; // Switch account is on its way to the reload: nothing is kept from here on
const kept = {
  /** The stored copy if this page may use it (made for this client, good for a while yet), else null. */
  read() {
    if (!KEEP) return null;
    try {
      const v = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
      const ok = v && v.v === 1 && v.client === clientId && typeof v.token === 'string' && v.token
        && typeof v.email === 'string' && v.email && Number(v.exp) - EARLY_MS > Date.now();
      return ok ? { token: v.token, exp: Number(v.exp), email: v.email, name: String(v.name || '').slice(0, 60) } : null;
    } catch {
      return null;
    }
  },
  save() {
    if (!KEEP || leaving) return;
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ v: 1, client: clientId, token: auth.token, exp: auth.exp, email: auth.email, name: auth.name }));
    } catch { /* storage is off: memory only */ }
  },
  clear() {
    if (!KEEP) return;
    try { sessionStorage.removeItem(SESSION_KEY); } catch { /* storage is off */ }
  },
  /**
   * Drop the stored copy only if it is still `token`, this page's own. The
   * other Meet frame of the tab may have stored a newer sign-in since (the
   * person signed in again there): removing that would send that frame back
   * to the sign-in dialog (its storage listener), and again at every refusal.
   */
  drop(token) {
    if (token && kept.read()?.token === token) kept.clear();
  },
};
const restored = clientId ? kept.read() : null;
if (restored) {
  Object.assign(auth, restored);
  markSignedIn();
} else {
  kept.clear(); // about to run out, another build's, or not ours at all
}
// The side panel and the main stage of one Meet tab are two pages with one kept
// sign-in. When the other one signs out, or signs in as someone else, this one
// starts again from what is kept: it would otherwise carry on as the account
// that was left, and put it back with its next new token.
if (KEEP) {
  window.addEventListener('storage', (e) => {
    if (leaving || (e.key !== SESSION_KEY && e.key !== null)) return; // null: the whole storage was emptied
    try { if (e.storageArea !== sessionStorage) return; } catch { return; }
    if ((kept.read()?.email || '') !== auth.email) location.reload();
  });
}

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
      throw new SignInError('Following a call needs access to your Google Docs. Sign in again and leave every box ticked.', 'scope');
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
    kept.save();
    settle((w) => w.resolve(auth.token));
    const next = auth.next;
    auth.next = [];
    for (const w of next) w.resolve(auth.token);
    markSignedIn();
    closeDialog();
    showAccount();
  } catch (e) {
    // Google no longer gives what following needs: a page opened later in this tab must ask afresh.
    if (e?.type === 'scope' || e?.type === 'email') kept.clear();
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

/** A GET as this Google account. A request that never got there becomes words a person can act on. */
async function googleGet(url, token) {
  try {
    return await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    throw new Error('Google couldn’t be reached. Check your connection.');
  }
}

// The hosts' heartbeats as this page last saw them: workspace doc id → { at, changedAt }.
const beats = new Map();

/**
 * Is this call's host still writing? `at` is the time in its snapshot, by the
 * host's own clock; the host writes one at least every minute while the call
 * is on. Seen for the first time it counts from that time, moved onto this
 * page's clock by `gap` (how far this page's clock is ahead of Google's, from
 * the search's Date header), and never from the future; after that, from when
 * this page saw it move. So a host whose clock is off neither makes its call
 * flicker on and off nor keeps it "on" after the host has stopped, and a
 * computer whose clock is off still tells at its first look whether the host
 * is writing.
 */
function hostAlive(id, at, now, gap = 0) {
  const before = beats.get(id);
  const changedAt = !before ? Math.min(now, at + gap) : before.at === at ? before.changedAt : now;
  beats.set(id, { at, changedAt });
  return now - changedAt < LIVE_MS;
}

// ---------- the Meet pointer ----------

// The desktop app (1.6.15 and later) writes which call is on into one Google
// Doc of its own, its Meet pointer (../lib/meet-pointer.js), shared with each
// account it shares calls with. Google Drive's search lists a doc made or
// shared a moment ago only a minute or two later, and every call is a new doc:
// found by name, each new call waited that long. The pointer is found by name
// once (that first time it is late too), its id kept in this browser, and read
// by id from then on, which is never late: the call it names opens at the
// panel's next look. It is only read here, never written.
const POINTERS_KEY = 'sawMeetPointers'; // { [address]: [pointer doc ids, newest first] }
const KEEP_POINTERS = 5;
const KEEP_POINTER_ACCOUNTS = 10;
// With a pointer known, Drive is still asked for pointers now and then: the
// app may have made a new one (its old one deleted, or another Google account
// connected to it), and a known one that still reads well would hide it.
const POINTERS_AGAIN_MS = 10 * 60 * 1000;

const pointers = {
  memo: new Map(),       // address → ids, for a browser that keeps nothing (storage off)
  searchedAt: new Map(), // address → when this page last asked Drive for pointers
  said: new Map(),       // pointer id → its value as last read, for a read that fails for a moment
  key: (email) => String(email || '').trim().toLowerCase(),
  stored() {
    const v = JSON.parse(localStorage.getItem(POINTERS_KEY) || 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  },
  /** The pointer ids known for this address, newest first. */
  get(email) {
    const k = pointers.key(email);
    let list = pointers.memo.get(k);
    try { list = pointers.stored()[k]; } catch { /* storage off: this page's own list */ }
    return [...new Set((Array.isArray(list) ? list : []).map((id) => docIdFromLink(String(id ?? '')) || ''))].filter(Boolean).slice(0, KEEP_POINTERS);
  },
  set(email, ids) {
    const k = pointers.key(email);
    const list = [...new Set(ids)].slice(0, KEEP_POINTERS);
    pointers.memo.set(k, list);
    try {
      const all = pointers.stored();
      delete all[k]; // put back last: the accounts kept are the ones seen latest
      if (list.length) all[k] = list;
      localStorage.setItem(POINTERS_KEY, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-KEEP_POINTER_ACCOUNTS))));
    } catch { /* storage off: known to this page only */ }
  },
};

/** Drive's search for this account's Meet pointers: their ids, newest first ([] when it fails: the search for calls goes on). */
async function searchPointers(token) {
  const q = new URLSearchParams({ q: POINTER_QUERY, orderBy: 'modifiedTime desc', pageSize: '5', fields: 'files(id,name)' });
  try {
    const res = await googleGet(`${test?.driveBase ? `${test.driveBase}/files` : DRIVE_FILES}?${q}`, token);
    if (!res.ok) return [];
    return ((await res.json())?.files || []).filter((f) => f?.name === POINTER_TITLE).map((f) => docIdFromLink(String(f.id ?? '')) || '').filter(Boolean);
  } catch {
    return [];
  }
}

/** What fetchPointer() reads a doc with: this page's token; a refusal throws with Google's status. */
const docsReader = (token) => ({
  async getDoc(id, { fields = '' } = {}) {
    const r = await googleGet(`${test?.docsBase || DOCS_BASE}/v1/documents/${encodeURIComponent(id)}${fields ? `?fields=${encodeURIComponent(fields)}` : ''}`, token);
    if (!r.ok) throw Object.assign(new Error(`Google Docs answered HTTP ${r.status}.`), { status: r.status });
    return r.json();
  },
});

/**
 * The calls this account's Meet pointers name, newest first, as findCalls()
 * candidates `at` Google's `now`: a call that is on (state '', read and judged
 * as any other), or one the app has ended (state 'ended': there is nothing to
 * read). Drive is asked for pointers while none is known (and every
 * POINTERS_AGAIN_MS besides). A pointer Google says is gone (403, 404) is
 * forgotten; one that can't be read just now says what it said last.
 * Returns { calls, known }, `known` the number of pointers known after this.
 */
async function pointedCalls(token, now) {
  const email = auth.email;
  if (!email) return { calls: [], known: 0 };
  const k = pointers.key(email);
  let ids = pointers.get(email);
  if (!ids.length || Date.now() - (pointers.searchedAt.get(k) || 0) >= POINTERS_AGAIN_MS) {
    pointers.searchedAt.set(k, Date.now());
    const found = await searchPointers(token);
    if (found.some((id) => !ids.includes(id))) {
      ids = [...new Set([...found, ...ids])].slice(0, KEEP_POINTERS);
      pointers.set(email, ids);
    }
  }
  const gone = [];
  const read = await Promise.all(ids.map(async (id) => {
    try {
      const value = await fetchPointer(docsReader(token), id);
      pointers.said.set(id, value);
      return value;
    } catch (e) {
      if (e?.status === 403 || e?.status === 404) {
        gone.push(id); // deleted, or no longer shared with this account
        pointers.said.delete(id);
        return null;
      }
      return pointers.said.get(id) || null;
    }
  }));
  if (gone.length) pointers.set(email, pointers.get(email).filter((id) => !gone.includes(id)));
  const calls = [];
  for (const p of read.filter((v) => v?.call).sort((a, b) => (b.call.startedAt - a.call.startedAt) || (b.at - a.at))) {
    const on = pointedCall(p); // null once the app has ended it
    if (calls.some((c) => c.id === p.call.workspaceId)) continue;
    calls.push({ id: p.call.workspaceId, title: p.call.title, at: now, live: false, state: on ? '' : 'ended' });
  }
  return { calls, known: pointers.get(email).length };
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
        // Refused by Google (force) or run out: a page opened later in this tab must not start from it.
        // Only this page's own copy goes (a copy run out is never taken up anyway).
        kept.drop(auth.token);
        return { ok: true, token: await freshToken() };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },
  },
  /**
   * The calls this person can open: [{ id, title, at, live, state }], with
   * `pointers` on the list: how many Meet pointers this account has (0 while
   * none is known: then a new call is found by Drive's search alone, which
   * lists it a minute or two late).
   *
   * First come the calls the account's Meet pointers name (pointedCalls), then
   * the workspace docs Drive's search finds, newest first (for calls without a
   * pointer: a guest following someone else's call, a desktop app before
   * 1.6.15).
   *
   * `live` says the call is on now, by its host's own word. Google Drive only
   * says which workspace docs changed lately, and that is not the same thing:
   * everyone who has a call open keeps writing "I'm here" into its doc after it
   * has ended, and a doc made a moment ago has no call in it yet. So each doc
   * that changed in the last few minutes is read. `state` is 'starting' while
   * the host has written nothing into it, else the host's own 'live', 'paused'
   * or 'ended' ('' for a doc that wasn't looked at); and a call is live only
   * while its host's heartbeat keeps coming (hostAlive). A doc that can't be
   * read just now is not live this time round: its state is 'unread', which
   * says nothing about the call.
   *
   * "Changed in the last few minutes" is by Google's clock: the search's own
   * Date header against the docs' modifiedTime, both Google's, so a computer
   * whose clock is off still finds the call.
   *
   * Throws when the search itself fails, with Google's reason, its HTTP
   * `status`, and `scope: true` when Google Drive wasn't allowed at sign-in.
   */
  async findCalls() {
    const t = await sawWeb.google.token();
    if (!t.ok) throw new Error(t.error);
    let { token } = t;
    const q = new URLSearchParams({
      q: `mimeType = 'application/vnd.google-apps.document' and name contains '${WORKSPACE_NAME}' and trashed = false`,
      orderBy: 'modifiedTime desc',
      pageSize: '10',
      fields: 'files(id,name,modifiedTime)',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const url = `${test?.driveBase ? `${test.driveBase}/files` : DRIVE_FILES}?${q}`;
    let res = await googleGet(url, token);
    if (res.status === 401) {
      // Refused: kept from an earlier open of the page and ended since, most likely. Once more, with a new one.
      const again = await sawWeb.google.token({ force: true });
      if (!again.ok) throw new Error(again.error);
      token = again.token;
      res = await googleGet(url, token);
    }
    if (!res.ok) {
      let err = {};
      try { err = (await res.json())?.error || {}; } catch { /* no body */ }
      const reasons = [err.errors, err.details].flatMap((list) => (Array.isArray(list) ? list : [])).map((x) => String(x?.reason || ''));
      const scope = res.status === 403 && (reasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') || reasons.includes('insufficientPermissions')
        || /insufficient (authentication )?scopes?/i.test(String(err.message || '')));
      if (scope) {
        // The Google Drive box was left unticked at sign-in. Kept, this sign-in would bring the same refusal
        // back every time the panel is opened; dropped, the next one asks again and the box can be ticked.
        // Only if the copy is still this token: one the main stage stored since is the person's new sign-in.
        kept.drop(token);
        throw Object.assign(new Error('Google Drive wasn’t allowed at sign-in. Press Switch account and tick every box, or paste the call’s link.'), { status: 403, scope: true });
      }
      throw Object.assign(new Error(String(err.message || '') || `Google Drive answered HTTP ${res.status}.`), { status: res.status });
    }
    // Google's "now" (its Date header, which Google's APIs let a page read) against Google's modifiedTime:
    // this computer's clock four minutes fast would otherwise find no call ever changed lately. It also
    // ages a host's snapshot the first time this page sees it (hostAlive).
    const listed = Date.parse(res.headers.get('date') || '') || Date.now();
    const found = ((await res.json())?.files || [])
      .filter((f) => f?.id && String(f.name || '').endsWith(WORKSPACE_NAME))
      .map((f) => ({ id: String(f.id), title: String(f.name).slice(0, -WORKSPACE_NAME.length).replace(/[\s·]+$/, ''), at: Date.parse(f.modifiedTime) || 0, live: false, state: '' }));
    // The pointers' calls first (one the search found too is theirs), each as changed just now: it is read.
    const pointed = await pointedCalls(token, listed);
    for (const p of pointed.calls) p.title ||= found.find((c) => c.id === p.id)?.title || '';
    const calls = [...pointed.calls, ...found.filter((c) => !pointed.calls.some((p) => p.id === c.id))];
    // A call whose state is known already (one a pointer says has ended) has nothing to read.
    await Promise.all(calls.filter((c) => !c.state && listed - c.at < LIVE_MS).map(async (c) => {
      try {
        const r = await googleGet(`${test?.docsBase || DOCS_BASE}/v1/documents/${encodeURIComponent(c.id)}?fields=${encodeURIComponent(WORKSPACE_FIELDS)}`, token);
        if (!r.ok) {
          c.state = 'unread'; // Google busy, or refusing just now: not live this time round
          return;
        }
        const snap = readWorkspace(await r.json()).snapshot;
        if (!snap || !(Number(snap.at) > 0) || !docIdFromLink(snap.doc?.id || '')) {
          c.state = 'starting';
          return;
        }
        c.state = snap.call.state;
        c.live = c.state !== 'ended' && hostAlive(c.id, Number(snap.at), Date.now(), Date.now() - listed);
      } catch {
        c.state = 'unread'; // offline for a moment: not live this time round
      }
    }));
    return Object.assign(calls, { pointers: pointed.known });
  },
  /**
   * Forget this account and sign in again (a page reload starts the call afresh).
   *
   * Google is not asked to revoke the token. Google's revoke ends everything
   * the account granted this OAuth app (every scope, and by Google's rules for
   * clients of one Cloud project possibly the desktop app's sign-in too, in the
   * middle of a call), not this one token. Forgotten here, the token runs out
   * by itself within the hour.
   */
  switchAccount() {
    if (leaving) return;
    leaving = true;
    kept.clear(); // first: the reload would bring this account straight back
    hint.set('');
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
  // What it says about the sign-in is what this page does with it: kept for the tab in Meet, in memory elsewhere.
  ui.fine = h('p', { class: 'sign-in-fine' }, KEEP
    ? 'Use the Google account the call was shared with. There is no Smile & Wave server: this page reads the call’s Google Docs straight from Google. Your sign-in is kept in this browser tab only, for up to an hour, and is forgotten when you close the tab.'
    : 'Use the Google account the call was shared with. There is no Smile & Wave server: this page reads the call’s Google Docs straight from Google, and forgets your sign-in when you close the tab.');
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

// Who is signed in, and a way to switch: a guest signed in with the wrong account sees nothing of the call.
function showAccount() {
  let el = document.getElementById('webAccount');
  if (!el) {
    el = h('span', { class: 'web-account', id: 'webAccount' },
      h('span', { class: 'web-account-email' }),
      h('button', { type: 'button', class: 'link', title: 'Sign in with another Google account' }, 'Switch account'));
    el.querySelector('button').addEventListener('click', (e) => {
      e.currentTarget.disabled = true; // the page reloads in a moment
      sawWeb.switchAccount();
    });
    document.querySelector('.titlebar')?.append(el);
  }
  el.querySelector('.web-account-email').textContent = auth.email;
}

// A sign-in taken from the tab: who it is shows from the start, with the way to switch.
if (restored) showAccount();
