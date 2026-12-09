// "Join in the browser": the link to the browser join page (web/, on GitHub
// Pages) where a guest follows a shared call with nothing installed, on a
// phone too. The call notes doc's id goes in the fragment, which browsers never
// send to the server. Pure: no chrome.* or DOM, so settings.js, the Share
// dialog and Node tests can all use it.

/** The Google Meet add-on's Marketplace listing (published privately to wildpoppy.ai). */
export const MEET_ADDON_URL = 'https://workspace.google.com/marketplace/app/smile_wave/15879350240';

/**
 * The listing, opened as this Google account. Without it Google uses the
 * browser's first account, and answers 400 when that one is outside the
 * organization the add-on is published to.
 */
export function meetAddonUrl(email) {
  const e = String(email || '').trim();
  return /^[^\s@]+@[^\s@]+$/.test(e) ? `${MEET_ADDON_URL}?authuser=${encodeURIComponent(e)}` : MEET_ADDON_URL;
}

/** Opening this starts the desktop app listening (app/main.js registers the scheme). */
export const LISTEN_LINK = 'smileandwave://listen';

export const DEFAULT_JOIN_BASE_URL = 'https://wildpoppyclub.github.io/Smile-and-wave/join/';

const MAX_BASE = 200; // keeps the invitation note well inside Drive's message limit

// A Google Doc id: letters, digits, '-' and '_' (they are about 44 long).
const DOC_ID = /^[A-Za-z0-9_-]{20,128}$/;

/** Is this a Google Doc id (not a link, not anything else)? */
export function isDocId(id) {
  return typeof id === 'string' && DOC_ID.test(id);
}

/**
 * The join page's base URL from a setting: https only, no query or fragment,
 * ending in '/'. Anything else (empty, http, junk) gives the default.
 */
export function normalizeJoinBase(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > MAX_BASE) return DEFAULT_JOIN_BASE_URL;
  let url;
  try { url = new URL(raw); } catch { return DEFAULT_JOIN_BASE_URL; }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) return DEFAULT_JOIN_BASE_URL;
  if (/[\s<>"']/.test(raw)) return DEFAULT_JOIN_BASE_URL;
  const href = url.href;
  return href.endsWith('/') ? href : `${href}/`;
}

/** The "Join in the browser" link for a call notes doc id, or '' when the id isn't one. */
export function joinLink(docId, base = DEFAULT_JOIN_BASE_URL) {
  const id = String(docId ?? '').trim();
  if (!isDocId(id)) return '';
  return `${normalizeJoinBase(base)}#${id}`;
}
