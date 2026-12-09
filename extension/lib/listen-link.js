// The link that starts the desktop app listening: smileandwave://listen, with the Google
// account the Meet add-on is signed in as and the meeting's code when it comes from there:
//
//   smileandwave://listen?as=ty%40example.com&m=abc-defg-hij
//
// One place for its format. The Start listening window (web/listen.js) builds it, the desktop
// app (app/main.js) reads it from its command line. Any web page can open such a link, so the
// reader trusts nothing in it: a link that isn't exactly this shape is not a listen link at
// all, and one whose details are in any way odd keeps none of them. Pure: no Electron, no
// chrome.* and no DOM, so the app's main process, the web pages and Node tests all use it.

export const LISTEN_SCHEME = 'smileandwave';
export const LISTEN_LINK = 'smileandwave://listen';

const MAX_LINK = 512; // ours are under 150 characters
const MAX_EMAIL = 254;
const MAX_LOCAL = 64;

// Plain ASCII, tested after lower-casing. Before the @: letters, digits and . _ + - (a dot is
// never first, last or doubled). After it: two or more labels of letters, digits and inner
// hyphens, the last one starting with a letter. No quotes, spaces, commas, brackets, control
// characters or other alphabets: the address is shown to the person in a question.
const EMAIL = /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;
// A Google Meet code (abc-defg-hij) or another short name: letters, digits, - and _.
const MEETING = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A Google account's address as the link may carry it, in lower case, or '' for anything else. */
export function cleanAccount(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!s || s.length > MAX_EMAIL || s.indexOf('@') > MAX_LOCAL || !EMAIL.test(s)) return '';
  return s;
}

/** A meeting code as the link may carry it, in lower case, or '' for anything else. */
export function cleanMeeting(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return MEETING.test(s) ? s : '';
}

/** The link for this account and meeting. Only cleaned values go in; neither is needed. */
export function buildListenLink({ as = '', m = '' } = {}) {
  const account = cleanAccount(as);
  const meeting = cleanMeeting(m);
  const q = [account ? `as=${encodeURIComponent(account)}` : '', meeting ? `m=${encodeURIComponent(meeting)}` : ''].filter(Boolean).join('&');
  return q ? `${LISTEN_LINK}?${q}` : LISTEN_LINK;
}

/**
 * What a link asks for.
 *   null                 not a listen link: leave it alone
 *   { as, m, dropped }   a listen link. as and m are '' unless the link's details are exactly
 *                        as=<address> and/or m=<code>; when they hold anything else, dropped
 *                        is true and BOTH are '' (never half a link).
 */
export function parseListenLink(link) {
  if (typeof link !== 'string' || link.length < LISTEN_LINK.length || link.length > MAX_LINK) return null;
  // Printable ASCII with no spaces, checked first: new URL() would quietly drop tabs and newlines.
  if (!/^[\x21-\x7e]+$/.test(link) || link.includes('#')) return null;
  let u;
  try { u = new URL(link); } catch { return null; }
  if (u.protocol !== `${LISTEN_SCHEME}:` || u.hostname.toLowerCase() !== 'listen') return null;
  if (u.username || u.password || u.port || u.hash) return null;
  if (u.pathname !== '' && u.pathname !== '/') return null;
  const none = { as: '', m: '', dropped: true };
  const seen = new Set();
  let as = '';
  let m = '';
  for (const [key, value] of u.searchParams) {
    if ((key !== 'as' && key !== 'm') || seen.has(key) || !value) return none;
    seen.add(key);
    if (key === 'as') {
      // Exactly an address: one that only becomes one after trimming is not ours.
      as = cleanAccount(value);
      if (!as || value.toLowerCase() !== as) return none;
    } else {
      m = cleanMeeting(value);
      if (!m || value.toLowerCase() !== m) return none;
    }
  }
  return { as, m, dropped: false };
}

/**
 * The listen link in a command line (process.argv, or the argv a second copy hands over, where
 * Chromium moves switches to the front and adds its own), read like parseListenLink. Only
 * arguments that begin with the scheme count; switches, "--" and paths are never read. More
 * than one such argument is never ours: the details are dropped.
 */
export function listenLinkFromArgv(argv) {
  const mine = (Array.isArray(argv) ? argv : []).filter((a) => typeof a === 'string' && /^smileandwave:/i.test(a));
  let found = null;
  for (const a of mine) found = parseListenLink(a) || found;
  if (found && mine.length > 1) return { as: '', m: '', dropped: true };
  return found;
}
