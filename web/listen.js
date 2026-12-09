// The Start listening window (listen.html): a page of our own, in a window of
// its own, that hands the desktop app's link to the browser.
//
// The Google Meet side panel can't do that itself. Meet only lets the add-on's
// frame show https pages of the add-on's own origins, so a link to the app
// there replaces the whole panel with the browser's "This content is blocked"
// page and the app never starts. A top-level window has no such limit: the
// panel opens this page in the click on Start listening (meet-addon.js) and
// closes it once the call is on.
//
//   listen.html#as=<the Google account the panel is signed in as>&m=<the meeting's code>
//
// Both are optional, and after the #, so they never reach a server. They become
// a link only through ../lib/listen-link.js (the one place for its format, which
// keeps nothing that isn't exactly an address and a code), and text only
// through textContent.
//
// Opened by the panel's own Start listening it asks the browser for the app by
// itself: once, after the page has loaded, and not again on a reload. The panel
// vouches for the window: just before it opens it (the button, or its plain
// link) it leaves a mark on its own window, { href: this window's exact
// address, at: when }, which only a page of this site can read or write, and
// this page takes it (one press, one window that asks). An opener that is a
// page of this site is not enough by itself: an opener is a window, not a page,
// and whoever opened this window can send their own window to any page of this
// site before sending this one here. Opened any other way (a bookmark, a link
// someone sent, another site's window.open, a page of this site that didn't
// ask, a browser that gave the new window no opener) it shows its button and
// waits for a click: a browser told to "always allow" this site to open
// Smile & Wave would otherwise start the app for any page that sent someone
// here. Inside a frame it does nothing but offer a tab of its own. Without its
// script it offers nothing at all (listen.html has no link to the app in it).
//
// Every two seconds it tells a panel of this site that it is there
// ({ type: 'saw-listen-here', account }, to this origin only; account says
// whether the Google account it was given could go into the link), so a panel
// that holds no handle to it (it came from the panel's plain link) can still
// close it. It listens to no messages, signs nobody in and keeps nothing: the
// copy of the panel's kept sign-in that a browser may hand a new window is
// removed.
//
// Test seam: globalThis.__sawListenTest = { open(link, how) } takes the link in
// place of the browser (how is 'auto' or 'button'), so no test starts the real
// app.

import { buildListenLink, cleanAccount, cleanMeeting } from '../lib/listen-link.js';

const SESSION_KEY = 'sawWebSession'; // where web-shim.js keeps the Meet pages' sign-in
const HERE_MS = 2000;
const FONTS_MS = 1500; // the longest the page's fonts may hold up asking for the app
const ASK_MS = 30000; // how long the panel's mark vouches for the window it opens
const OPENING = 'Opening Smile & Wave on your computer…';

const test = globalThis.__sawListenTest || null;
const $ = (id) => document.getElementById(id);
const put = (id, text) => { const el = $(id); if (el.textContent !== text) el.textContent = text; };

// A window opened from the panel can start with a copy of the panel's
// sessionStorage. Nothing here needs the sign-in in it.
try { sessionStorage.removeItem(SESSION_KEY); } catch { /* storage is off */ }

/** The page of this site that opened this window and is still there, or null. Only told that this window is here. */
function panel() {
  try {
    const o = window.opener;
    return o && o !== window && !o.closed && o.location.origin === location.origin ? o : null;
  } catch {
    return null; // another site's window
  }
}

/**
 * Did the panel's Start listening open this very window, just now? It leaves
 * { href, at } on its own window right before (meet-addon.js): this window's
 * exact address, and when. A mark for another address (another account, or
 * none) is left for the window it was meant for; the one for this address is
 * taken, so a second window, or this one loaded again, finds none. Read in the
 * same try as the origin check: another site's window throws.
 */
function askedByPanel() {
  try {
    const o = window.opener;
    if (!o || o === window || o.closed || o.location.origin !== location.origin) return false;
    const mark = o.sawListenAsk;
    if (!mark || mark.href !== location.href) return false;
    delete o.sawListenAsk; // one press, one window that asks
    return typeof mark.at === 'number' && Math.abs(Date.now() - mark.at) < ASK_MS;
  } catch {
    return false; // another site's window
  }
}

const asked = new URLSearchParams(location.hash.replace(/^#/, ''));
const given = asked.get('as') || '';
const as = cleanAccount(given);
const m = cleanMeeting(asked.get('m') || '');
const link = buildListenLink({ as, m });
const open = $('listenOpen');

if (window.top !== window) {
  // Never from inside a frame: there the app's link is what gets a page
  // blocked, and a page that framed this one could put the button under
  // someone's click. All that is left is the way to a tab of its own.
  open.href = location.href;
  open.target = '_blank';
  open.rel = 'noopener';
  open.textContent = 'Open in a new tab';
  open.hidden = false;
  put('listenSay', 'Smile & Wave is started from a tab of its own.');
  for (const id of ['listenAllow', 'listenFor', 'listenGetLine', 'listenClose']) $(id).hidden = true;
} else {
  const byPanel = askedByPanel();
  // By itself only for the panel, and only for a first load (not a reload, not
  // coming back to the page).
  const how = performance.getEntriesByType?.('navigation')?.[0]?.type || 'navigate';
  const auto = byPanel && how === 'navigate';
  // The page as written holds no link to the app and says only what is true
  // without this script: the button and what goes with it come from here.
  open.href = link;
  open.addEventListener('click', (e) => {
    // The link itself goes to the browser, as the person's own click.
    if (test?.open) { e.preventDefault(); test.open(link, 'button'); }
    put('listenSay', OPENING);
  });
  for (const id of ['listenOpen', 'listenAllow', 'listenGetLine', 'listenClose']) $(id).hidden = false;
  put('listenSay', auto ? OPENING : 'Press Open Smile & Wave to start listening.');
  if (as) {
    put('listenFor', byPanel
      ? `For ${as} in Google Meet. If Smile & Wave on your computer uses another Google account, it asks once whether to share your calls with this one.`
      : `This link asks Smile & Wave to share your calls with ${as}. Go on only if that is your own Google account.`);
    $('listenFor').hidden = false;
  } else if (given.trim()) {
    // An address the link can't carry (an apostrophe, say): the app is asked
    // without one, so it asks nobody about sharing. Said without repeating it.
    put('listenFor', 'Smile & Wave can’t be told this Google account’s address, so it won’t ask to share your calls with it.');
    $('listenFor').hidden = false;
  }
  const here = () => {
    const p = panel(); // it may have been reloaded, or closed first
    put('listenClose', byPanel && p ? 'This window closes by itself when the call opens in Google Meet.' : 'You can close this window once Smile & Wave is listening.');
    try { p?.postMessage({ type: 'saw-listen-here', account: Boolean(as) }, location.origin); } catch { /* the panel is gone */ }
  };
  here();
  setInterval(here, HERE_MS);
  // After the load event: going to the link earlier stops whatever of the page
  // is still on its way, its load event included.
  if (auto) {
    const go = () => { if (test?.open) test.open(link, 'auto'); else location.assign(link); };
    const ready = async () => {
      try { await Promise.race([document.fonts?.ready, new Promise((r) => setTimeout(r, FONTS_MS))]); } catch { /* no fonts to wait for */ }
      setTimeout(go, 0);
    };
    if (document.readyState === 'complete') ready();
    else window.addEventListener('load', ready, { once: true });
  }
}
