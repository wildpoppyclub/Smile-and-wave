import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildAuthUrl, DRIVE_FILE, emailFromIdToken, GoogleSignIn, listenForCode, pkcePair, SCOPES } from '../../app/google-signin.js';

const CLIENT = { clientId: '123-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-test' };
const idToken = (email) => `x.${Buffer.from(JSON.stringify({ email, sub: '1' })).toString('base64url')}.sig`;

/**
 * A fake Google: the "browser" follows the consent page straight back to the
 * loopback address (like someone who clicks Allow), and the token endpoint
 * checks PKCE, the client and the redirect like the real one.
 */
function fakeGoogle({ email = 'sam@example.com', grantScope = SCOPES.join(' '), deny = false } = {}) {
  const g = { codes: new Map(), refresh: new Map(), calls: [], revoked: [], browsed: [] };
  g.openBrowser = async (url) => {
    const q = new URL(url).searchParams;
    g.browsed.push(Object.fromEntries(q));
    const back = new URL(q.get('redirect_uri'));
    if (deny) back.search = new URLSearchParams({ error: 'access_denied', state: q.get('state') });
    else {
      const code = `code-${g.codes.size + 1}`;
      g.codes.set(code, { challenge: q.get('code_challenge'), redirect: q.get('redirect_uri'), clientId: q.get('client_id') });
      back.search = new URLSearchParams({ code, state: q.get('state'), scope: grantScope });
    }
    const res = await fetch(back);
    g.page = await res.text();
  };
  g.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/revoke') {
      g.revoked.push(u.searchParams.get('token'));
      return new Response('{}', { status: 200 });
    }
    const p = new URLSearchParams(init.body);
    g.calls.push(Object.fromEntries(p));
    const bad = (error) => new Response(JSON.stringify({ error }), { status: 400 });
    if (p.get('client_id') !== CLIENT.clientId || p.get('client_secret') !== CLIENT.clientSecret) return bad('invalid_client');
    if (p.get('grant_type') === 'authorization_code') {
      const c = g.codes.get(p.get('code'));
      g.codes.delete(p.get('code'));
      if (!c || c.redirect !== p.get('redirect_uri')) return bad('invalid_grant');
      const challenge = crypto.createHash('sha256').update(p.get('code_verifier')).digest('base64url');
      if (challenge !== c.challenge) return bad('invalid_grant');
      const refresh = `1//refresh-${g.refresh.size + 1}`;
      g.refresh.set(refresh, email);
      return new Response(JSON.stringify({ access_token: 'ya29.first', expires_in: 3599, refresh_token: refresh, scope: grantScope, id_token: idToken(email), token_type: 'Bearer' }));
    }
    if (p.get('grant_type') === 'refresh_token') {
      if (!g.refresh.has(p.get('refresh_token'))) return bad('invalid_grant');
      return new Response(JSON.stringify({ access_token: `ya29.refreshed-${g.calls.length}`, expires_in: 3599, scope: grantScope, token_type: 'Bearer' }));
    }
    return bad('unsupported_grant_type');
  };
  return g;
}

function makeSignIn(g, { client = CLIENT, clock } = {}) {
  let account = null;
  const saves = [];
  const s = new GoogleSignIn({
    fetch: g.fetch,
    openBrowser: g.openBrowser,
    getClient: () => client,
    load: () => account,
    save: (a) => {
      account = a;
      saves.push(a);
    },
    endpoints: { token: 'https://oauth2.example/token', revoke: 'https://oauth2.example/revoke' },
    now: clock ? () => clock.t : undefined,
  });
  return { s, saves, account: () => account };
}

test('asks Google for a code with PKCE, a refresh token and only the docs it creates', () => {
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
  const q = new URL(buildAuthUrl({ clientId: 'id', redirectUri: 'http://127.0.0.1:5000/', challenge, state: 's1', loginHint: 'a@b.c' })).searchParams;
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.equal(q.get('code_challenge'), challenge);
  assert.equal(q.get('access_type'), 'offline');
  assert.equal(q.get('login_hint'), 'a@b.c');
  assert.deepEqual(q.get('scope').split(' '), ['openid', 'email', DRIVE_FILE]);
  assert.equal(emailFromIdToken(idToken('kim@example.com')), 'kim@example.com');
  assert.equal(emailFromIdToken('garbage'), '');
});

test('one sign-in in the browser, then tokens without asking again', async () => {
  const g = fakeGoogle();
  const clock = { t: 1_000_000 };
  const { s, account } = makeSignIn(g, { clock });
  assert.deepEqual(s.status(), { configured: true, connected: false, email: '', signingIn: false });
  const status = await s.signIn();
  assert.deepEqual(status, { configured: true, connected: true, email: 'sam@example.com', signingIn: false });
  assert.match(g.page, /Google is connected/);
  assert.match(g.browsed[0].redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(account().refreshToken, '1//refresh-1');
  assert.equal(await s.accessToken(), 'ya29.first'); // cached
  clock.t += 3600 * 1000; // an hour later
  assert.match(await s.accessToken(), /^ya29\.refreshed-/);
  assert.equal(g.calls.at(-1).grant_type, 'refresh_token');
  const forced = await s.accessToken({ force: true });
  assert.match(forced, /^ya29\.refreshed-/);
});

test('a revoked sign-in signs you out and says so', async () => {
  const g = fakeGoogle();
  const { s, account } = makeSignIn(g);
  await s.signIn();
  g.refresh.clear(); // revoked in the Google account
  await assert.rejects(s.accessToken({ force: true }), (e) => e.reason === 'expired' && /sign in again/i.test(e.message));
  assert.equal(account(), null);
  assert.equal(s.status().connected, false);
});

test('Disconnect revokes the refresh token', async () => {
  const g = fakeGoogle();
  const { s } = makeSignIn(g);
  await s.signIn();
  const status = await s.signOut();
  assert.equal(status.connected, false);
  assert.deepEqual(g.revoked, ['1//refresh-1']);
  await assert.rejects(s.accessToken(), (e) => e.reason === 'expired');
});

test('unticking the Google Drive permission is caught', async () => {
  const g = fakeGoogle({ grantScope: 'openid email' });
  const { s, account } = makeSignIn(g);
  await assert.rejects(s.signIn(), (e) => e.reason === 'scope');
  assert.equal(account(), null);
});

test('cancelling on Google\'s page, and no client set up', async () => {
  const { s } = makeSignIn(fakeGoogle({ deny: true }));
  await assert.rejects(s.signIn(), (e) => e.reason === 'denied');
  const none = makeSignIn(fakeGoogle(), { client: null });
  assert.equal(none.s.status().configured, false);
  await assert.rejects(none.s.signIn(), (e) => e.reason === 'not_configured');
});

test('the loopback server only takes the redirect for this sign-in', async () => {
  const l = await listenForCode({ state: 'right', timeoutMs: 5000 });
  assert.equal((await fetch(`${l.redirectUri}favicon.ico`)).status, 404);
  assert.equal((await fetch(`${l.redirectUri}?code=evil&state=wrong`)).status, 404);
  const ok = await fetch(`${l.redirectUri}?code=good&state=right`);
  assert.equal(ok.status, 200);
  assert.equal(await l.code, 'good');
});

test('pressing Connect again starts over; a sign-in left open times out', async () => {
  const l = await listenForCode({ state: 's', timeoutMs: 50 });
  await assert.rejects(l.code, (e) => e.reason === 'timeout');
  const l2 = await listenForCode({ state: 's', timeoutMs: 5000 });
  l2.cancel();
  await assert.rejects(l2.code, (e) => e.reason === 'cancelled');
});
