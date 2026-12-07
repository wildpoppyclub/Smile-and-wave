// Google for the workspace page (the map window), in the Chrome extension and
// in the desktop app: a Docs client that asks for short-lived access tokens,
// and who this person is, for presence. Pages never see a refresh token.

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
 * @returns {Promise<{client: GoogleDocsClient, me: {id: string, name: string}, email: string, canFollow: boolean, followWhy: string, platform: 'desktop'|'extension'}>}
 * @throws {NotConnectedError} when no Google account is connected
 */
export async function pageGoogle({ docsBase, driveBase } = {}) {
  const app = globalThis.sawApp;
  const bases = { ...(docsBase ? { docsBase } : {}), ...(driveBase ? { driveBase } : {}) };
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
      followWhy: "Following someone else's call needs the Smile & Wave Chrome extension: the desktop app can only open Google Docs it made.",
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
