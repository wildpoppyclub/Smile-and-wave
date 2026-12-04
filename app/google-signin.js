// "Connect Google" for the desktop app's live notes. You sign in in your normal
// browser, which hands a one-time code back to a short-lived server on
// 127.0.0.1 (the loopback flow for desktop apps, RFC 8252). PKCE ties the code
// to this sign-in. The refresh token is kept by main.js, encrypted at rest.
//
// It needs a Google OAuth client of type "Desktop app". For desktop apps Google
// does not treat the client secret as a secret, so it may ship inside the app
// (see README ▸ Google sign-in). Only one scope beyond your email: drive.file,
// which covers the docs Smile & Wave creates and nothing else in your Drive.

import crypto from 'node:crypto';
import http from 'node:http';

export const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/drive.file'];
export const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
export const ENDPOINTS = Object.freeze({
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
});

const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

/** reason: not_configured | denied | timeout | cancelled | scope | expired | failed */
export class SignInError extends Error {
  constructor(reason, message) {
    super(message || messageFor(reason));
    this.name = 'SignInError';
    this.reason = reason;
  }
}

function messageFor(reason) {
  switch (reason) {
    case 'not_configured':
      return 'Google sign-in is not set up in this copy of Smile & Wave yet.';
    case 'denied':
      return 'Google sign-in was cancelled.';
    case 'timeout':
      return 'Google sign-in took too long. Press Connect to try again.';
    case 'cancelled':
      return 'Google sign-in was cancelled.';
    case 'scope':
      return 'Smile & Wave needs permission to create Google Docs. Connect again and leave the Google Drive box ticked.';
    case 'expired':
      return 'Your Google sign-in has expired. Press Connect Google to sign in again.';
    default:
      return 'Google sign-in failed.';
  }
}

export function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildAuthUrl({ authUrl = ENDPOINTS.auth, clientId, redirectUri, challenge, state, loginHint }) {
  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    access_type: 'offline', // a refresh token, so you sign in once
    prompt: 'consent',
  });
  if (loginHint) p.set('login_hint', loginHint);
  return `${authUrl}?${p}`;
}

/** The email in the ID token Google returns with the tokens (read only, for display). */
export function emailFromIdToken(idToken) {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.email === 'string' ? payload.email : '';
  } catch {
    return '';
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** The page your browser shows after signing in. */
export function donePage(ok, detail = '') {
  const title = ok ? 'Google is connected' : 'Google is not connected';
  const text = ok ? 'You can close this tab and go back to Smile &amp; Wave.' : escapeHtml(detail || 'Go back to Smile & Wave and press Connect Google to try again.');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Smile &amp; Wave</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f7f8;color:#18181b;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
@media (prefers-color-scheme:dark){body{background:#0b0b0c;color:#ececef}}main{max-width:420px;padding:32px;text-align:center}
.face{width:64px;height:64px;margin:0 auto 16px;border-radius:50%;background:#ffd23f;position:relative}
.face:before,.face:after{content:"";position:absolute;top:20px;width:7px;height:12px;border-radius:4px;background:#18181b}.face:before{left:20px}.face:after{right:20px}
h1{font-size:22px;margin:0 0 8px}p{margin:0;opacity:.75}</style></head>
<body><main><div class="face" aria-hidden="true"></div><h1>${title}</h1><p>${text}</p></main></body></html>`;
}

/**
 * Start the loopback server. Resolves once it listens, with the redirect URI to
 * send to Google and a promise of the authorization code.
 */
export function listenForCode({ state, timeoutMs = SIGN_IN_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let settle;
    const code = new Promise((res, rej) => {
      settle = { res, rej };
    });
    code.catch(() => {}); // handled by whoever awaits it
    let done = false;
    let timer = null;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const q = url.searchParams;
      // Only Google's redirect for this sign-in counts; anything else (a favicon,
      // a stale tab, another program) is turned away and the wait goes on.
      if (url.pathname !== '/' || done || q.get('state') !== state) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('Not found');
      }
      const error = q.get('error');
      const got = q.get('code');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(donePage(!error && Boolean(got), error === 'access_denied' ? 'You cancelled the sign-in.' : ''));
      if (error || !got) finish(new SignInError(error === 'access_denied' ? 'denied' : 'failed', error && error !== 'access_denied' ? `Google sign-in failed (${error}).` : undefined));
      else finish(null, got);
    });
    function finish(err, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections?.();
      if (err) settle.rej(err);
      else settle.res(value);
    }
    server.on('error', (e) => {
      if (!server.listening) reject(e);
      else finish(e);
    });
    server.listen(0, '127.0.0.1', () => {
      timer = setTimeout(() => finish(new SignInError('timeout')), timeoutMs);
      resolve({
        redirectUri: `http://127.0.0.1:${server.address().port}/`,
        code,
        cancel: () => finish(new SignInError('cancelled')),
      });
    });
  });
}

async function postForm(fetchFn, url, params) {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new SignInError(data.error === 'invalid_grant' ? 'expired' : 'failed', data.error === 'invalid_grant' ? undefined : `Google sign-in failed: ${data.error_description || data.error || `HTTP ${res.status}`}.`);
    e.status = res.status;
    e.code = data.error || '';
    throw e;
  }
  return data;
}

/**
 * @param {object} o
 * @param {(url:string, init?:object)=>Promise<Response>} o.fetch
 * @param {(url:string)=>Promise<void>} o.openBrowser
 * @param {()=>({clientId:string, clientSecret:string}|null)} o.getClient
 * @param {()=>({refreshToken:string, email:string, scope:string}|null)} o.load the saved account
 * @param {(account:object|null)=>Promise<void>|void} o.save
 */
export class GoogleSignIn {
  constructor({ fetch, openBrowser, getClient, load, save, endpoints = ENDPOINTS, now = () => Date.now() }) {
    this.fetch = fetch;
    this.openBrowser = openBrowser;
    this.getClient = getClient;
    this.load = load;
    this.save = save;
    this.endpoints = { ...ENDPOINTS, ...endpoints };
    this.now = now;
    this.cached = null; // { token, expiresAt }
    this.refreshing = null;
    this.pending = null; // the sign-in in progress
  }

  status() {
    const account = this.load();
    return {
      configured: Boolean(this.getClient()),
      connected: Boolean(account?.refreshToken),
      email: account?.email || '',
      signingIn: Boolean(this.pending),
    };
  }

  /** Open the browser and wait for the user to sign in. */
  async signIn() {
    const client = this.getClient();
    if (!client) throw new SignInError('not_configured');
    this.pending?.cancel(); // a second press starts over
    const { verifier, challenge } = pkcePair();
    const state = crypto.randomBytes(16).toString('hex');
    const listener = await listenForCode({ state });
    this.pending = listener;
    try {
      const url = buildAuthUrl({
        authUrl: this.endpoints.auth,
        clientId: client.clientId,
        redirectUri: listener.redirectUri,
        challenge,
        state,
        loginHint: this.load()?.email,
      });
      await this.openBrowser(url);
      const code = await listener.code;
      if (this.pending === listener) this.pending = null; // back from the browser
      const t = await postForm(this.fetch, this.endpoints.token, {
        code,
        client_id: client.clientId,
        client_secret: client.clientSecret,
        redirect_uri: listener.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      });
      // Google lets people untick permissions on the consent screen.
      if (!String(t.scope || '').split(' ').includes(DRIVE_FILE)) throw new SignInError('scope');
      if (!t.access_token) throw new SignInError('failed');
      const previous = this.load();
      const account = {
        refreshToken: t.refresh_token || previous?.refreshToken || '',
        email: emailFromIdToken(t.id_token) || previous?.email || '',
        scope: t.scope,
        connectedAt: this.now(),
      };
      this.cached = { token: t.access_token, expiresAt: this.now() + (Number(t.expires_in) || 3600) * 1000 - 120000 };
      await this.save(account);
      return this.status();
    } finally {
      listener.cancel();
      if (this.pending === listener) this.pending = null;
    }
  }

  cancel() {
    this.pending?.cancel();
  }

  /** Drop the cached access token (the client changed). */
  forget() {
    this.cached = null;
  }

  /** A valid access token, refreshed when needed. */
  async accessToken({ force = false } = {}) {
    if (!force && this.cached && this.cached.expiresAt > this.now()) return this.cached.token;
    if (this.refreshing) return this.refreshing;
    const account = this.load();
    if (!account?.refreshToken) throw new SignInError('expired', 'Connect Google first.');
    const client = this.getClient();
    if (!client) throw new SignInError('not_configured');
    this.refreshing = (async () => {
      try {
        const t = await postForm(this.fetch, this.endpoints.token, {
          client_id: client.clientId,
          client_secret: client.clientSecret,
          refresh_token: account.refreshToken,
          grant_type: 'refresh_token',
        });
        this.cached = { token: t.access_token, expiresAt: this.now() + (Number(t.expires_in) || 3600) * 1000 - 120000 };
        return t.access_token;
      } catch (e) {
        if (e.reason === 'expired') {
          // Revoked, expired or from another client: sign in again.
          this.cached = null;
          await this.save(null);
        }
        throw e;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  async signOut() {
    const account = this.load();
    this.cached = null;
    await this.save(null);
    if (account?.refreshToken) {
      // Revoking the refresh token also ends every access token made from it.
      await this.fetch(`${this.endpoints.revoke}?${new URLSearchParams({ token: account.refreshToken })}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      }).catch(() => {});
    }
    return this.status();
  }
}
