// Google sign-in for the live doc, using chrome.identity.launchWebAuthFlow and
// the OAuth "token" response (no client secret, no refresh token stored).
//
// The access token lives in chrome.storage.session (memory only, cleared when
// the browser closes, never readable by web pages). When it expires we ask
// Google again with prompt=none, which succeeds silently while the user is
// signed in to Google in this browser.
//
// You need a Google Cloud OAuth client of type "Web application" with this
// extension's redirect URL (chrome.identity.getRedirectURL()) registered.

export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/documents', // write into docs, including ones a colleague shares with you
  'https://www.googleapis.com/auth/drive.file', // share the docs this extension creates
];

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const USERINFO = 'https://www.googleapis.com/oauth2/v3/userinfo';
const REVOKE = 'https://oauth2.googleapis.com/revoke';
const TOKEN_KEY = 'googleToken';
const ACCOUNT_KEY = 'googleAccount';

export function buildAuthUrl({ clientId, redirectUri, interactive, loginHint, state }) {
  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'token',
    scope: GOOGLE_SCOPES.join(' '),
    include_granted_scopes: 'true',
    state,
  });
  if (!interactive) p.set('prompt', 'none');
  if (loginHint) p.set('login_hint', loginHint);
  return `${AUTH_ENDPOINT}?${p}`;
}

/** Parse the redirect URL Google sends back. */
export function parseAuthResponse(url, expectedState) {
  const u = new URL(url);
  const params = new URLSearchParams(u.hash.replace(/^#/, '') || u.search.replace(/^\?/, ''));
  if (params.get('error')) return { error: params.get('error'), description: params.get('error_description') || '' };
  if (expectedState && params.get('state') !== expectedState) return { error: 'state_mismatch' };
  const accessToken = params.get('access_token');
  if (!accessToken) return { error: 'no_token' };
  const expiresIn = Number(params.get('expires_in')) || 3600;
  const scope = params.get('scope') || '';
  return { accessToken, expiresIn, scope };
}

function randomState() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function redirectUrl() {
  return chrome.identity.getRedirectURL();
}

async function account() {
  const { [ACCOUNT_KEY]: a } = await chrome.storage.local.get(ACCOUNT_KEY);
  return a || null;
}

/** Run the Google consent flow. interactive=false never shows UI. */
export async function signIn({ clientId, interactive }) {
  if (!clientId) throw new Error('Add your Google OAuth client ID in Settings ▸ Live notes first.');
  const state = randomState();
  const known = await account();
  const url = buildAuthUrl({ clientId, redirectUri: redirectUrl(), interactive, loginHint: known?.email, state });
  let responseUrl;
  try {
    responseUrl = await chrome.identity.launchWebAuthFlow({ url, interactive, abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 8000 });
  } catch (e) {
    throw new Error(interactive ? `Google sign-in did not finish: ${e.message}` : 'Google sign-in needed.');
  }
  const r = parseAuthResponse(responseUrl, state);
  if (r.error) throw new Error(r.error === 'access_denied' ? 'Google access was not granted.' : `Google sign-in failed (${r.error}).`);
  const token = { accessToken: r.accessToken, expiresAt: Date.now() + (r.expiresIn - 120) * 1000, scope: r.scope };
  await chrome.storage.session.set({ [TOKEN_KEY]: token });
  if (!known || interactive) {
    try {
      const res = await fetch(USERINFO, { headers: { Authorization: `Bearer ${token.accessToken}` } });
      if (res.ok) {
        const info = await res.json();
        await chrome.storage.local.set({ [ACCOUNT_KEY]: { email: info.email || '', name: info.name || '' } });
      }
    } catch {
      /* the email is only for display */
    }
  }
  return token.accessToken;
}

/** A valid access token, refreshing silently when possible. */
export async function getAccessToken({ clientId, force = false, interactive = false }) {
  if (!force) {
    const { [TOKEN_KEY]: t } = await chrome.storage.session.get(TOKEN_KEY);
    if (t?.accessToken && t.expiresAt > Date.now()) return t.accessToken;
  }
  try {
    return await signIn({ clientId, interactive: false });
  } catch (e) {
    if (!interactive) throw e;
    return signIn({ clientId, interactive: true });
  }
}

export async function googleStatus() {
  const a = await account();
  const { [TOKEN_KEY]: t } = await chrome.storage.session.get(TOKEN_KEY);
  return { connected: Boolean(a), email: a?.email || '', tokenValid: Boolean(t?.expiresAt > Date.now()) };
}

export async function signOut() {
  const { [TOKEN_KEY]: t } = await chrome.storage.session.get(TOKEN_KEY);
  if (t?.accessToken) {
    try {
      await fetch(REVOKE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: t.accessToken }),
      });
    } catch {
      /* best effort */
    }
  }
  await chrome.storage.session.remove(TOKEN_KEY);
  await chrome.storage.local.remove(ACCOUNT_KEY);
}
