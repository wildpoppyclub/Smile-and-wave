// Google for the workspace page (the map window), in the Chrome extension, in
// the desktop app and on the browser join page (web/): a Docs client that asks
// for short-lived access tokens, and who this person is, for presence. Pages
// never see a refresh token.

import { GoogleDocsClient } from './gdocs.js';
import { loadSettings } from './settings.js';

export class NotConnectedError extends Error {
  constructor(configured) {
    super(configured
      ? 'Connect your Google account in Settings ▸ Live notes to share calls and comment together.'
      : 'Set up Google in Settings ▸ Live notes to share calls and comment together.');
    this.name = 'NotConnectedError';
    this.code = 'not-connected';
  }
}

// A stable id per person that doesn't put their address in the workspace doc.
async function presenceId(email) {
  const s = String(email || '').trim().toLowerCase();
  if (!s || !globalThis.crypto?.subtle) return '';
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`saw-presence:${s}`)));
  return `p${[...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

async function myName(email) {
  let name = '';
  try {
    name = String((await loadSettings()).myName || '').trim();
  } catch {
    /* settings unavailable */
  }
  return name || String(email || '').split('@')[0] || 'Someone';
}

function background(type, extra = {}) {
  return chrome.runtime.sendMessage({ target: 'background', type, ...extra });
}

/**
 * The person's Google access, for the workspace page.
 * @returns {Promise<{client: GoogleDocsClient, me: {id: string, name: string}, email: string, canFollow: boolean, followWhy: string, platform: 'desktop'|'extension'|'web'}>}
 * @throws {NotConnectedError} when no Google account is connected
 */
export async function pageGoogle({ docsBase, driveBase } = {}) {
  const app = globalThis.sawApp;
  const web = globalThis.sawWeb;
  const bases = { ...(docsBase ? { docsBase } : {}), ...(driveBase ? { driveBase } : {}) };
  if (web?.google) {
    // The join page (web/web-shim.js): Google Identity Services in this tab.
    // status() waits until the person has signed in; it never stores a token.
    const st = await web.google.status();
    if (!st?.connected) throw new Error(st?.error || 'Sign in with Google to follow this call.');
    const getToken = async ({ force = false } = {}) => {
      const r = await web.google.token({ force });
      if (!r?.ok) throw new Error(r?.error || 'Google sign-in needed.');
      return r.token;
    };
    return {
      // Per-file access (drive.file): a call's docs are handed over in Google's file picker the first time.
      client: new GoogleDocsClient({ getToken, ...(web.google.bases || {}), ...bases, ...(web.google.grant ? { grant: (id) => web.google.grant(id) } : {}) }),
      me: { id: await presenceId(st.email), name: String(st.name || '').trim().slice(0, 60) || (await myName(st.email)) },
      email: st.email || '',
      canFollow: true,
      followWhy: '',
      platform: 'web',
    };
  }
  if (app?.google) {
    const st = await app.google.status();
    if (!st?.connected) throw new NotConnectedError(st?.configured);
    const getToken = async ({ force = false } = {}) => {
      const r = await app.google.token({ force });
      if (!r?.ok) throw new Error(r?.error || 'Google sign-in needed.');
      return r.token;
    };
    return {
      client: new GoogleDocsClient({ getToken, ...bases }),
      me: { id: await presenceId(st.email), name: await myName(st.email) },
      email: st.email || '',
      // The desktop app may only open docs it made itself.
      canFollow: false,
      followWhy: "Following someone else's call needs the Smile & Wave Chrome extension: the desktop app can only open Google Docs it made. Or open the “Join in the browser” link they sent you, in any browser.",
      followFix: app.chrome?.setup ? { label: 'Add the Chrome extension', run: () => app.chrome.setup() } : null,
      platform: 'desktop',
    };
  }
  const st = await background('google-status');
  if (!st?.connected) throw new NotConnectedError(st?.configured);
  const getToken = async ({ force = false } = {}) => {
    const r = await background('google-token', { force });
    if (!r?.ok) throw new Error(r?.error || 'Google sign-in needed.');
    return r.accessToken;
  };
  return {
    client: new GoogleDocsClient({ getToken, ...bases }),
    me: { id: await presenceId(st.email), name: await myName(st.email) },
    email: st.email || '',
    canFollow: true,
    followWhy: '',
    platform: 'extension',
  };
}
