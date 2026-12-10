// The browser join page (dist-web/join/), end to end, against a stand-in for
// Google.
//
//   node test/web/run-web.mjs [screenshotDir]      (npm run test:web)
//
// Builds the page with scripts/build-web.mjs, serves dist-web/ on a local
// origin under a path prefix (as GitHub Pages does), and opens
// …/join/#<notes doc id> in Playwright Chromium at 1280x800 and 390x844.
//
// Google is faked at the network edge, so the page's own code runs unchanged:
//   https://accounts.google.com/gsi/client    a Google Identity Services stand-in
//                                             that hands out a token for the
//                                             test's Google account
//   https://oauth2.googleapis.com/revoke      where that stand-in, like Google's
//                                             script, would send a token to be
//                                             ended: no page does (Switch account
//                                             doesn't revoke), and each request is
//                                             logged so a test can say so
//   https://www.googleapis.com/oauth2/v3/userinfo   who that token belongs to
//   https://www.googleapis.com/drive/v3/files       the searches the Meet side panel
//                                             finds calls and the desktop app's
//                                             Meet pointers with (test/web/meet.mjs),
//                                             late for a new doc if a test says so
//   https://docs.googleapis.com/v1/documents/**     the Docs API, answered by
//                                             test/mocks/fake-docs-client.mjs over
//                                             the in-memory Google Doc model, so
//                                             each doc's sharing decides who may
//                                             read and write it
//
// The host's call is made with the repo's own code: createWorkspace for the
// workspace doc, WorkspacePublisher + buildSnapshot (test/map/sample-map.json,
// test/map/sample-call.json) for the snapshot, the presence format for the
// host being here. The follower signs in, and the test checks the AI notes,
// the transcript, the map's value stream and capability names, who is here, a
// comment from the notes doc, that a new snapshot from the host shows within
// the follow interval, no horizontal scroll at 390px, and a clear message for
// a doc that doesn't exist or isn't shared. Fails on any page error.
//
// Skips (exit 0, with a message) when scripts/build-web.mjs is missing or the
// build fails. Screenshots go to screenshots-tmp/web/ unless a directory is
// given. SAW_WEB_OUT overrides the build directory (default dist-web/).

import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { docUrl } from '../../extension/lib/gdocs.js';
import {
  HERE_KIND, HERE_PREFIX, SHARE_TIMING, WorkspaceLink, WorkspacePublisher, appendRegionRequests, buildSnapshot,
  createWorkspace, encodeRegion, mirrorSharing, readWorkspace,
} from '../../extension/lib/workspace-share.js';
import { MapSession } from '../../extension/lib/map-session.js';
import { POINTER_TITLE } from '../../extension/lib/meet-pointer.js';
import { FakeApiError, FakeDrive } from '../mocks/fake-docs-client.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'screenshots-tmp', 'web'));
export const DIST = path.resolve(process.env.SAW_WEB_OUT || path.join(ROOT, 'dist-web'));
const BUILD = path.join(ROOT, 'scripts', 'build-web.mjs');
export const PREFIX = '/Smile-and-wave/'; // served under a prefix, as on GitHub Pages
const CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain',
};

export const HOST = { email: 'priya.shah@example.com', name: 'Priya Shah' };
export const GUEST = { email: 'sam.lee@example.com', name: 'Sam Lee' };
const FOLLOW_MS = SHARE_TIMING.followMs;

export function skip(why) {
  console.log(`skip: ${why}`);
  process.exit(0);
}

// ---------- build and serve ----------

export function build(env = { SAW_WEB_CLIENT_ID: CLIENT_ID }) {
  if (!existsSync(BUILD)) skip('scripts/build-web.mjs is not there yet, so there is no join page to test.');
  const r = spawnSync(process.execPath, [BUILD, DIST], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120000,
  });
  if (r.status !== 0) {
    console.log(r.stdout || '');
    console.log(r.stderr || '');
    skip(`could not build dist-web (scripts/build-web.mjs exited ${r.status ?? r.signal}).`);
  }
  if (!existsSync(path.join(DIST, 'join', 'index.html'))) skip(`the build made no ${path.relative(ROOT, path.join(DIST, 'join', 'index.html'))}.`);
}

export function serve() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let rel = decodeURIComponent(url.pathname);
    if (!rel.startsWith(PREFIX)) { res.writeHead(404).end('Not found'); return; }
    rel = rel.slice(PREFIX.length);
    let file = path.join(DIST, rel);
    if (file !== DIST && !file.startsWith(DIST + path.sep)) { res.writeHead(403).end(); return; }
    try {
      if ((await stat(file)).isDirectory()) file = path.join(file, 'index.html');
      const body = await readFile(file);
      // No CSP header: the page's own meta CSP is what's tested.
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---------- the host's call, in the fake Drive ----------

export async function hostCall() {
  const sample = JSON.parse(await readFile(path.join(ROOT, 'test', 'map', 'sample-map.json'), 'utf8'));
  const callFix = JSON.parse(await readFile(path.join(ROOT, 'test', 'map', 'sample-call.json'), 'utf8'));
  const LIVE = [...sample.discussions].sort((a, b) => b.startedAt - a.startedAt)[0];
  const entry = (l, i) => (l.self
    ? { at: LIVE.startedAt + l.t * 1000, id: `mic-${i + 1}`, speakerLabel: l.speaker, original: l.original, polite: l.original, heat: null, self: true }
    : { at: LIVE.startedAt + l.t * 1000, id: `cap-${i + 1}`, speakerLabel: l.speaker, original: l.original, polite: l.polite, heat: l.heat });

  const drive = new FakeDrive();
  const host = drive.client(HOST.email);
  const { documentId: notesId, title } = await host.createCallDoc({ title: callFix.callView.doc.title, subtitle: 'Written live by Smile & Wave.' });
  const workspaceId = await createWorkspace(host, { notesId, notesTitle: title });
  // Shared with the guest (who may edit, so their presence shows too), and the workspace doc mirrored.
  await host.share(notesId, { email: GUEST.email, role: 'writer' });
  await mirrorSharing(host, notesId, workspaceId);
  // A comment on the notes doc, as someone would leave in Google Docs.
  const titleEnd = 1 + title.length;
  await host.batchUpdate(notesId, [{ insertComment: { range: { startIndex: 1, endIndex: titleEnd }, content: 'Can someone own the $5,000 sign-off?' } }]);
  // A doc the guest may not open, and an id no doc has.
  const { documentId: privateId } = await host.createCallDoc({ title: 'Someone else’s call', subtitle: '' });

  const call = {
    notes: callFix.lastNotes,
    lines: callFix.lines.map(entry),
    state: 'live',
    map: sample, // the host's map (Ask the map changes it)
    live: { discussionId: LIVE.id, state: 'updated', message: '', at: Date.now(), lastChanges: { added: [], touched: [], removed: [], at: Date.now() } },
  };
  const snapshot = () => buildSnapshot({
    doc: { id: notesId, url: docUrl(notesId), title },
    host: { name: HOST.name },
    call: { ...callFix.callView, state: call.state, startedAt: LIVE.startedAt, discussionId: LIVE.id },
    notes: call.notes,
    lines: call.lines,
    map: call.map,
    live: call.live,
    includeOriginals: false,
  });
  // The publisher's own timer stays off: the test publishes when the host's call changes.
  const pub = new WorkspacePublisher({ client: host, notesId, workspaceId, snapshot, timing: { publishMs: 3600000 } });
  await pub.tick({ force: true });
  if (!readWorkspace(drive.docs.get(workspaceId).toJSON()).snapshot?.lines?.length) throw new Error('the host’s snapshot was not written');

  // The host is here (what their workspace page writes every 30 seconds).
  const hostId = 'phostpriya000000';
  const here = async () => {
    const text = encodeRegion({ v: 1, kind: HERE_KIND, name: HOST.name, role: 'host', at: Date.now() });
    const name = `${HERE_PREFIX}${hostId}`;
    const doc = drive.docs.get(workspaceId);
    if (doc.named.some((r) => r.name === name)) await host.batchUpdate(workspaceId, [{ replaceNamedRangeContent: { namedRangeName: name, text } }]);
    else {
      const json = doc.toJSON();
      const end = json.body.content.at(-1).endIndex;
      await host.batchUpdate(workspaceId, appendRegionRequests(end, name, text), json.revisionId);
    }
  };
  await here();

  const MISSING_ID = '1sAwNoSuchDoc000000000000000000000000000000';
  return { drive, host, notesId, workspaceId, privateId, missingId: MISSING_ID, title, call, pub, here, sample, LIVE, callFix, hostId };
}

// ---------- Google, at the network edge ----------

// Runs in the page as https://accounts.google.com/gsi/client. Each token is a
// new one, across page loads too (the counter starts from the clock), as
// Google's are: a test can have one refused and see it replaced. revoke() posts
// the token where Google's own script does (the pages' policy refuses that
// address: none of them may revoke).
const FAKE_GIS = `(() => {
  const user = window.__fakeGoogleUser || { email: 'nobody@example.com' };
  const enc = (s) => btoa(s).replace(/=+$/, '').replace(/\\+/g, '-').replace(/\\//g, '_');
  let n = Date.now() % 1000000000;
  window.__gis = { inits: [], requests: [] };
  window.google = window.google || {};
  window.google.accounts = window.google.accounts || {};
  window.google.accounts.oauth2 = {
    initTokenClient(cfg) {
      window.__gis.inits.push({ client_id: cfg.client_id, scope: cfg.scope });
      return {
        requestAccessToken(over = {}) {
          window.__gis.requests.push(over);
          setTimeout(() => {
            if (window.__gisBlockPopup) { cfg.error_callback && cfg.error_callback({ type: 'popup_failed_to_open' }); return; }
            n += 1;
            cfg.callback({ access_token: 'fake.' + enc(user.email) + '.' + n, expires_in: 3599, scope: cfg.scope, token_type: 'Bearer' });
          }, 40);
        },
      };
    },
    hasGrantedAllScopes(resp, ...scopes) {
      const have = String(resp && resp.scope || '').split(' ');
      return scopes.every((s) => have.includes(s));
    },
    revoke(token, done) {
      fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'token=' + encodeURIComponent(token) })
        .then(() => { if (done) done({ successful: true }); }, () => { if (done) done({ successful: false, error: 'not sent' }); });
    },
  };
})();`;

const emailOf = (auth) => {
  const m = String(auth || '').match(/^Bearer fake\.([A-Za-z0-9_-]+)\.\d+$/);
  if (!m) return '';
  return Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
};

// Google's APIs also let a page read their Date header (Google's clock), as these do.
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-expose-headers': 'date' };

/**
 * No test may hand a real smileandwave: link to the browser: on a developer's
 * machine that starts the installed desktop app. Every context gets this before
 * any page of it runs (installGoogle calls it). The Start listening window's
 * own seam takes the link: window.__sawListenTest.launched is [[link, how], …].
 * Should a page get past the seam, the navigation is stopped before the browser
 * is asked, and kept in window.__sawRealNav for the test to fail on.
 */
export async function noRealLaunch(context) {
  await context.addInitScript(() => {
    window.__sawListenTest = { launched: [], open(link, how) { this.launched.push([link, how]); } };
    window.__sawRealNav = [];
    window.navigation?.addEventListener('navigate', (e) => {
      const to = String(e.destination?.url || '');
      if (/^smileandwave:/i.test(to)) { window.__sawRealNav.push(to); e.preventDefault(); }
    });
  });
}

// What Google Drive answers a search made with a token that was not given the Drive scope.
const NO_DRIVE_SCOPE = {
  error: {
    code: 403,
    message: 'Request had insufficient authentication scopes.',
    errors: [{ message: 'Insufficient Permission', domain: 'global', reason: 'insufficientPermissions' }],
    status: 'PERMISSION_DENIED',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', domain: 'googleapis.com', metadata: { service: 'drive.googleapis.com', method: 'google.apps.drive.v3.DriveFiles.List' } }],
  },
};

export async function installGoogle(context, drive, log) {
  const json = (route, status, body) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const fail = (route, e) => {
    const status = e instanceof FakeApiError ? e.status : 500;
    return json(route, status, { error: { code: status, message: String(e?.message || e) } });
  };
  await noRealLaunch(context);

  // Nothing else leaves the machine (registered first: Playwright tries the last route added first).
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => {
    log.push({ what: 'blocked', url: route.request().url() });
    return route.abort();
  });
  // Where Google's script sends a token to be ended (Switch account).
  await context.route('https://oauth2.googleapis.com/revoke**', (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    log.push({ what: 'revoke', token: new URLSearchParams(route.request().postData() || '').get('token') || '' });
    return json(route, 200, {});
  });
  await context.route('https://accounts.google.com/gsi/client**', (route) => {
    log.push({ what: 'gsi' });
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/javascript' }, body: FAKE_GIS });
  });
  await context.route('https://www.googleapis.com/oauth2/v3/userinfo**', (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const email = emailOf(route.request().headers().authorization);
    log.push({ what: 'userinfo', email });
    if (!email) return json(route, 401, { error: { code: 401, message: 'Invalid Credentials' } });
    const name = [HOST, GUEST].find((u) => u.email === email)?.name || '';
    return json(route, 200, { sub: email, email, email_verified: true, name });
  });
  await context.route('https://docs.googleapis.com/**', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const email = emailOf(req.headers().authorization);
    const url = new URL(req.url());
    log.push({ what: 'docs', method: req.method(), path: url.pathname, email });
    if (!email) return json(route, 401, { error: { code: 401, message: 'Request had invalid authentication credentials.' } });
    const client = drive.client(email);
    try {
      const m = url.pathname.match(/^\/v1\/documents\/([^/:]+)(:batchUpdate)?$/);
      if (m && m[2] && req.method() === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        return json(route, 200, await client.batchUpdate(decodeURIComponent(m[1]), body.requests || [], body.writeControl?.targetRevisionId || ''));
      }
      if (m && req.method() === 'GET') {
        return json(route, 200, await client.getDoc(decodeURIComponent(m[1]), Object.fromEntries(url.searchParams)));
      }
      return json(route, 404, { error: { code: 404, message: `fake Docs API: no route for ${req.method()} ${url.pathname}` } });
    } catch (e) {
      return fail(route, e);
    }
  });
  // Drive: only the two searches the Meet side panel makes, by name: for the
  // workspace docs the person can open (names and dates), and for the desktop
  // app's Meet pointers (names; ../../extension/lib/meet-pointer.js). Every
  // workspace doc is listed as changed 20 seconds ago, as a doc is while anyone
  // has its call open (each open page writes that it is here every 30 seconds,
  // long after the call has ended): whether a call is on is for the page to
  // find out. The answer carries Google's clock in its Date header, as Google's
  // does. Each search is logged with what it was for (`search`) and what it
  // listed (`listed`). What a test can set on the drive:
  //   liveCalls = false   nothing changed for an hour: no call is on, and none
  //                       ended lately
  //   clockAhead = ms     time has gone this far forward for Google too (a page
  //                       whose clock was wound forward with page.clock): "now"
  //                       and "20 seconds ago" are that much later. A page whose
  //                       clock is merely off leaves this at 0.
  //   searchFails = n     the next n searches answer 503
  //   noDriveScope = true the token was not given the Drive scope: 403, as
  //                       Google words it
  //   searchLagMs = ms    a doc made or shared a moment ago is listed late, as
  //                       Google Drive's search lists it (seen in a real call:
  //                       a minute and a half to two minutes): a doc an account
  //                       can open shows in its searches only this long after
  //                       a search of it first found it there (made or shared
  //                       since its last search), by Google's clock. Once
  //                       listed, always. Default 0. Reading a doc by its id
  //                       (the Docs API) is never late.
  await context.route('https://www.googleapis.com/drive/**', (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    const email = emailOf(req.headers().authorization);
    const q = url.searchParams.get('q') || '';
    const search = q.includes(`name = '${POINTER_TITLE}'`) ? 'pointer' : q.includes("name contains 'Smile & Wave workspace'") ? 'workspace' : '';
    const entry = { what: 'drive', method: req.method(), path: url.pathname, email, search, listed: [] };
    log.push(entry);
    if (req.method() === 'GET' && url.pathname === '/drive/v3/files' && email) {
      if (drive.noDriveScope) return json(route, 403, NO_DRIVE_SCOPE);
      if (drive.searchFails > 0) {
        drive.searchFails -= 1;
        return json(route, 503, { error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } });
      }
      const googleNow = Date.now() + (drive.clockAhead || 0);
      const at = new Date(googleNow - (drive.liveCalls === false ? 3600000 : 20000)).toISOString();
      // Searched for by name: when this account's search first found each doc, and the ones it has listed.
      drive.foundAt ||= new Map();
      drive.listedTo ||= new Set();
      const listed = (d) => {
        const key = `${d.documentId} ${email}`;
        if (!drive.foundAt.has(key)) drive.foundAt.set(key, googleNow);
        if (!drive.listedTo.has(key) && googleNow - drive.foundAt.get(key) < (drive.searchLagMs || 0)) return false;
        drive.listedTo.add(key);
        return true;
      };
      // Any other search (a test's own, for the Date header) finds nothing.
      const files = [...drive.docs.values()]
        .filter((d) => search && d.roleOf(email) && (search === 'pointer' ? d.title === POINTER_TITLE : / · Smile & Wave workspace$/.test(d.title)))
        .filter(listed)
        .map((d) => (search === 'pointer' ? { id: d.documentId, name: d.title } : { id: d.documentId, name: d.title, modifiedTime: at }));
      entry.listed = files.map((f) => f.id);
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json', date: new Date(googleNow).toUTCString() }, body: JSON.stringify({ files }) });
    }
    return json(route, 403, { error: { code: 403, message: 'Insufficient Permission: the join page only searches Drive.' } });
  });
}

// ---------- the test ----------

async function main() {
  build();
  await mkdir(OUT, { recursive: true });
  const { chromium } = require('playwright');
  const call = await hostCall();
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const join = (frag) => `${origin}${PREFIX}join/#${frag}`;
  const browser = await chromium.launch();
  const errors = [];
  const failures = [];
  const check = (ok, what) => { if (!ok) failures.push(what); console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
  const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });

  async function open({ width, height, frag, scheme = 'light', user = GUEST }) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: scheme });
    const log = [];
    await installGoogle(context, call.drive, log);
    await context.addInitScript((u) => { window.__fakeGoogleUser = u; }, user);
    const page = await context.newPage();
    const tag = `[${width}x${height} ${frag.slice(0, 12)}]`;
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      // A 403/404 from the fake API is what the bad-link case is about; the browser logs those itself.
      if (/^Failed to load resource: the server responded with a status of (403|404)/.test(m.text())) return;
      errors.push(`${tag} ${m.text()}`);
    });
    page.on('pageerror', (e) => errors.push(`${tag} ${e.message}`));
    await page.goto(join(frag));
    return { context, page, log };
  }

  const signIn = async (page) => {
    await page.waitForSelector('#signInDialog[open]', { timeout: 10000 });
    await page.click('#signInGo');
    await page.waitForSelector('#signInDialog', { state: 'hidden', timeout: 10000 });
  };
  const text = (page, sel) => page.$eval(sel, (e) => e.textContent);
  const texts = (page, sel) => page.$$eval(sel, (els) => els.map((e) => e.textContent));
  const noSideScroll = (page) => page.evaluate(() => {
    const d = document.documentElement;
    return { ok: d.scrollWidth <= window.innerWidth && document.body.scrollWidth <= window.innerWidth, doc: d.scrollWidth, body: document.body.scrollWidth, vw: window.innerWidth };
  });
  // The phone layout's pane bar (Notes, Transcript, Comments, Map, Details).
  const pane = async (page, name) => {
    await page.click(`[data-pane="${name}"]`);
    await page.waitForSelector(`[data-pane="${name}"][aria-pressed="true"]`, { timeout: 3000 });
    await page.waitForTimeout(120);
  };
  // What the title bar and banner look like: overlapping controls, and whether "Following …" fits.
  const layout = (page) => page.evaluate(() => {
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
    const units = [...document.querySelectorAll('header.head :is(button, select, h1, .face, .live-badge, .web-account-email, .stats, a)')].filter(vis);
    const name = (e) => (e.id ? `#${e.id}` : `${e.tagName.toLowerCase()}${e.classList.length ? `.${[...e.classList].join('.')}` : ''}`) + (e.textContent.trim() ? ` “${e.textContent.trim().slice(0, 20)}”` : '');
    const overlaps = [];
    for (let i = 0; i < units.length; i++) {
      for (let j = i + 1; j < units.length; j++) {
        if (units[i].contains(units[j]) || units[j].contains(units[i])) continue;
        const a = units[i].getBoundingClientRect();
        const b = units[j].getBoundingClientRect();
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 2 && h > 2) overlaps.push(`${name(units[i])} × ${name(units[j])}`);
      }
    }
    // "Following …'s call" must fit in its line (the doc title after it may be cut short).
    const who = document.getElementById('followWho');
    const box = who?.closest('.fb-main');
    const shown = who && box ? Math.round(Math.min(box.getBoundingClientRect().right, who.getBoundingClientRect().right) - who.getBoundingClientRect().left) : 0;
    const full = who ? Math.round(who.getBoundingClientRect().width) : 0;
    return { overlaps, who: { text: who?.textContent || '', shown, full, ok: Boolean(who) && full > 0 && shown >= full - 1 } };
  });
  const followed = async (page) => {
    await page.waitForSelector('#callNotes .notes-sec h3', { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('followWho')?.textContent.includes('Priya'), null, { timeout: 15000 });
  };

  const VS = 'Resolve Damage Claim'; // the followed call's value stream (sample-map.json)
  const CAP = 'Claim Settlement'; // one of its capabilities
  const firstLine = call.callFix.lines.find((l) => !l.self).polite;

  try {
    // 1. Wide: sign in, then the followed call.
    {
      const { context, page, log } = await open({ width: 1280, height: 800, frag: call.notesId });
      await page.waitForSelector('#signInDialog[open]', { timeout: 10000 });
      check(await page.evaluate(() => document.documentElement.classList.contains('saw-web')), 'wide: the page is the web build (html.saw-web)');
      check((await text(page, '#signInTitle')) === 'Join the call' && (await text(page, '#signInGo')) === 'Sign in with Google', `wide: a join link asks to sign in first (${await text(page, '#signInTitle')})`);
      check(/straight from Google, and forgets your sign-in when you close the tab\.$/.test(await text(page, '.sign-in-fine')), `wide: the small print says the sign-in is forgotten with the tab (${await text(page, '.sign-in-fine')})`);
      check(await page.evaluate(() => !/saw-meet/.test(document.documentElement.className)), 'wide: the join page is no Meet page (no saw-meet class)');
      await page.evaluate(() => document.fonts.ready);
      await shot(page, 'join-signin-1280');
      await signIn(page);
      check(await page.evaluate(() => window.__gis?.inits?.[0]?.scope.split(' ').includes('https://www.googleapis.com/auth/documents')), 'wide: sign-in asks for the Google Docs scope');
      check(await page.evaluate((id) => window.__gis?.inits?.[0]?.client_id === id, CLIENT_ID), 'wide: sign-in uses the built-in client id');
      await followed(page);
      check(/Following Priya Shah’s call/.test(await text(page, '#followWho')), `wide: the banner says whose call (${await text(page, '#followWho')})`);
      const heads = await texts(page, '#callNotes .notes-sec h3');
      check(heads.includes('Summary') && heads.includes('Action items'), `wide: the host’s AI notes show (${heads.join('|')})`);
      check((await text(page, '#callNotes')).includes('Harvest Foods'), 'wide: the AI notes’ text shows');
      check((await text(page, '#webAccount')).includes(GUEST.email), 'wide: the signed-in account shows');
      // The join page keeps no sign-in: only the Meet add-on's pages keep theirs, for the tab.
      const stored = await page.evaluate(() => ({ session: Object.keys(sessionStorage), local: Object.keys(localStorage), token: [...Object.values(sessionStorage), ...Object.values(localStorage)].some((v) => String(v).includes('fake.')) }));
      check(!stored.session.includes('sawWebSession') && !stored.token, `wide: the join page keeps no token in the browser's storage (session: ${stored.session.join(', ') || 'nothing'}; local: ${stored.local.join(', ') || 'nothing'})`);
      const lay = await layout(page);
      check(!lay.overlaps.length, `wide: nothing in the title bar overlaps (${lay.overlaps.join('; ') || 'none'})`);
      check(lay.who.ok, `wide: “${lay.who.text}” is readable in the banner (${lay.who.shown}/${lay.who.full}px)`);

      // Who is here: the host, and this person (they may edit, so they write their part).
      await page.waitForFunction(() => document.querySelectorAll('#presence .face').length >= 2, null, { timeout: 10000 }).catch(() => {});
      const faces = await page.$$eval('#presence .face', (els) => els.map((e) => ({ host: e.classList.contains('is-host'), label: e.getAttribute('title') || e.getAttribute('aria-label') || e.textContent })));
      check(!(await page.$eval('#presence', (e) => e.hidden)) && faces.length >= 2 && faces.some((f) => f.host), `wide: who is here shows the host and me (${JSON.stringify(faces)})`);
      const ws = readWorkspace(call.drive.docs.get(call.workspaceId).toJSON());
      check(ws.presence.some((p) => p.name === GUEST.name && p.role === 'guest'), 'wide: the guest’s presence was written to the workspace doc');

      // The map: the followed call's value stream, then a capability.
      await page.waitForFunction((vs) => document.getElementById('view')?.textContent.includes(vs), VS, { timeout: 10000 }).catch(() => {});
      check((await text(page, '#view')).includes(VS), `wide: the map shows the value stream “${VS}”`);
      await shot(page, 'join-following-1280');
      await page.click('[role="tab"][data-tab="capabilities"]');
      await page.waitForSelector('#view.view-capabilities');
      await page.waitForTimeout(150);
      check((await text(page, '#view')).includes(CAP), `wide: the map shows the capability “${CAP}”`);
      await shot(page, 'join-capabilities-1280');
      await page.click('[role="tab"][data-tab="streams"]');

      // The transcript.
      await page.click('#calltab-transcript');
      await page.waitForSelector('#callTranscript .tl-row', { timeout: 10000 });
      const rows = await page.$$eval('#callTranscript .tl-row', (els) => els.length);
      check(rows >= call.call.lines.length - 2 && (await text(page, '#callTranscript')).includes(firstLine), `wide: the transcript shows the host’s lines (${rows} rows)`);
      await shot(page, 'join-transcript-1280');

      // Comments from the notes doc.
      const count = await page.waitForFunction(() => document.querySelector('#calltab-comments .tab-count')?.textContent === '1', null, { timeout: 10000 }).then(() => true, () => false);
      check(count, 'wide: the notes doc’s comment is counted');

      // The host's call goes on: a new snapshot shows within the follow interval.
      const NEW_LINE = 'The insurer has confirmed the pallets are covered, so the credit note can go out on Friday.';
      call.call.lines.push({ at: Date.now(), id: 'cap-new-1', speakerLabel: 'Speaker 1', original: NEW_LINE, polite: NEW_LINE, heat: 1 });
      call.call.notes = call.call.notes.replace('Summary\n', 'Summary\nUpdate: the insurer confirmed cover. ');
      await call.here();
      await call.pub.tick({ force: true });
      const t0 = Date.now();
      const arrived = await page.waitForFunction((t) => document.getElementById('callTranscript')?.textContent.includes(t), NEW_LINE, { timeout: FOLLOW_MS + 3000 }).then(() => true, () => false);
      const took = Date.now() - t0;
      check(arrived && took <= FOLLOW_MS + 1500, `wide: the host’s update shows within the ${FOLLOW_MS / 1000}s follow interval (${arrived ? `${took} ms` : 'never'})`);
      await page.click('#calltab-notes');
      const notesNew = await page.waitForFunction(() => document.getElementById('callNotes')?.textContent.includes('the insurer confirmed cover'), null, { timeout: 3000 }).then(() => true, () => false);
      check(notesNew, 'wide: the updated AI notes show');
      await shot(page, 'join-updated-1280');

      // Ask the map: the follower types a request; the host's page reads it from
      // the shared call and hands it to its map (a MapSession with a stand-in for
      // Claude), whose answer and status come back in the next snapshot.
      {
        const ASKED = 'Add a value stream Onboard New Shipper';
        check(!(await page.$eval('#askInput', (e) => e.disabled)), 'wide: Ask the map is open while the call is live');
        await page.fill('#askInput', ASKED);
        await page.click('#askSend');
        await page.waitForFunction((t) => document.getElementById('askList')?.textContent.includes(t), ASKED, { timeout: 5000 }).catch(() => {});
        check(/Sending/.test(await text(page, '#askList')), `wide: the request shows as sent (${(await text(page, '#askList')).trim()})`);
        const seen = [];
        const mapper = {
          update: async ({ userContent }) => {
            seen.push(userContent);
            const asked = /<requests>[\s\S]*Onboard New Shipper[\s\S]*<\/requests>/.test(userContent);
            return {
              refusal: false,
              error: null,
              update: asked ? {
                value_streams: [{
                  id: 'vs-onboard-new-shipper', name: 'Onboard New Shipper', trigger: 'A shipper signs up', value_proposition: 'The shipper can book',
                  stages: [{ id: 'stg-sign-up', name: 'Sign Up' }, { id: 'stg-first-booking', name: 'First Booking' }],
                }],
              } : {},
            };
          },
        };
        const store = { load: async () => call.call.map, save: async (m) => { call.call.map = m; }, live: (st) => { call.call.live = st; } };
        const session = new MapSession({ mapper, store, discussion: { id: call.LIVE.id, title: call.LIVE.title, host: 'meet', startedAt: call.LIVE.startedAt } });
        await session.start();
        const hostLink = new WorkspaceLink({ client: call.host, notesId: call.notesId, workspaceId: call.workspaceId, role: 'host', me: { id: call.hostId, name: HOST.name } });
        let passed = 0;
        for (let i = 0; i < 20 && !passed; i++) {
          await hostLink.read();
          for (const a of hostLink.state.asks) if (session.ask(a)) passed += 1;
          if (!passed) await new Promise((r) => setTimeout(r, 250));
        }
        check(passed === 1 && hostLink.state.asks[0]?.who === GUEST.name, `wide: the host’s page gets the request under the follower’s name (${JSON.stringify(hostLink.state.asks)})`);
        for (let i = 0; i < 40 && session.asksState().some((a) => a.status !== 'done' && a.status !== 'failed'); i++) await new Promise((r) => setTimeout(r, 50));
        check(seen.length === 1 && session.asksState()[0]?.status === 'done', `wide: the map carried it out (${JSON.stringify(session.asksState())})`);
        await call.pub.tick({ force: true });
        const t0 = Date.now();
        const done = await page.waitForFunction(() => /Done/.test(document.getElementById('askList')?.textContent || '') && document.getElementById('view')?.textContent.includes('Onboard New Shipper'), null, { timeout: FOLLOW_MS + 3000 }).then(() => true, () => false);
        check(done, `wide: the follower sees it done and the new value stream on the map (${done ? `${Date.now() - t0} ms` : (await text(page, '#askList')).trim()})`);
        await shot(page, 'join-ask-1280');
        await session.finish();
        await hostLink.stop();
      }

      check(!log.some((l) => l.what === 'drive'), `wide: the follower never calls Drive (${log.filter((l) => l.what === 'drive').length})`);
      const blocked = log.filter((l) => l.what === 'blocked').map((l) => l.url);
      check(!blocked.length, `wide: nothing else is fetched from the internet (${blocked.join(', ') || 'none'})`);
      check(log.some((l) => l.what === 'gsi'), 'wide: Google Identity Services is loaded from accounts.google.com');
      // Loaded again, the join page asks again: its sign-in lived in the page's memory, nowhere else.
      await page.reload();
      const asksAgain = await page.waitForSelector('#signInDialog[open]', { timeout: 10000 }).then(() => true, () => false);
      check(asksAgain && (await text(page, '#signInTitle')) === 'Join the call', 'wide: loaded again, the join page asks to sign in again');
      await context.close();
    }

    // 2. A phone: 390x844, light and dark.
    for (const scheme of ['light', 'dark']) {
      const { context, page } = await open({ width: 390, height: 844, frag: call.notesId, scheme });
      await page.waitForSelector('#signInDialog[open]', { timeout: 10000 });
      const dlg = await page.$eval('#signInDialog', (d) => { const r = d.getBoundingClientRect(); return { left: r.left, right: r.right }; });
      check(dlg.left >= 0 && dlg.right <= 390, `phone ${scheme}: the sign-in dialog fits (${Math.round(dlg.left)}–${Math.round(dlg.right)})`);
      await page.evaluate(() => document.fonts.ready);
      await shot(page, `join-signin-390-${scheme}`);
      await signIn(page);
      await followed(page);
      check((await texts(page, '#callNotes .notes-sec h3')).includes('Summary'), `phone ${scheme}: the AI notes show`);
      let s = await noSideScroll(page);
      check(s.ok, `phone ${scheme}: no horizontal scroll (page ${s.doc}px, body ${s.body}px, viewport ${s.vw}px)`);
      await shot(page, `join-following-390-${scheme}`);
      const lay = await layout(page);
      check(!lay.overlaps.length, `phone ${scheme}: nothing in the title bar overlaps (${lay.overlaps.join('; ') || 'none'})`);
      check(lay.who.ok, `phone ${scheme}: “${lay.who.text}” is readable in the banner (${lay.who.shown}/${lay.who.full}px)`);
      await pane(page, 'transcript');
      await page.waitForSelector('#callTranscript .tl-row', { state: 'visible', timeout: 10000 });
      check((await text(page, '#callTranscript')).includes(firstLine), `phone ${scheme}: the transcript shows`);
      s = await noSideScroll(page);
      check(s.ok, `phone ${scheme}: no horizontal scroll on the transcript (${s.doc}px)`);
      await shot(page, `join-transcript-390-${scheme}`);
      await pane(page, 'comments');
      await page.waitForTimeout(150);
      check((await text(page, '#callComments')).includes('$5,000 sign-off'), `phone ${scheme}: the comment shows`);
      await shot(page, `join-comments-390-${scheme}`);
      await pane(page, 'map');
      await page.waitForFunction((vs) => document.getElementById('view')?.textContent.includes(vs), VS, { timeout: 5000 }).catch(() => {});
      check(await page.$eval('#view', (v) => v.getBoundingClientRect().width > 0) && (await text(page, '#view')).includes(VS), `phone ${scheme}: the map pane shows the value stream “${VS}”`);
      // The right column is the Details pane here: the call's scope and its questions to ask next go above the map.
      const strip = await page.evaluate(() => {
        const el = document.getElementById('askNext');
        const shown = Boolean(el) && !el.hidden && el.getBoundingClientRect().height > 0;
        return { shown, above: shown && el.getBoundingClientRect().bottom <= document.getElementById('tabs').getBoundingClientRect().top + 0.5, scope: el?.querySelector('.an-scope-text')?.textContent || '', questions: [...(el?.querySelectorAll('.an-q') || [])].map((q) => q.textContent) };
      });
      const liveNow = call.call.map.discussions.find((d) => d.id === call.LIVE.id); // as the host's map has it now
      check(strip.shown && strip.above && strip.scope === liveNow?.boundary?.scope && JSON.stringify(strip.questions) === JSON.stringify((liveNow?.questions || []).slice(0, 3)) && strip.questions.length > 0, `phone ${scheme}: the call’s scope and questions to ask next show above the map (${JSON.stringify(strip)})`);
      s = await noSideScroll(page);
      check(s.ok, `phone ${scheme}: no horizontal scroll on the map (${s.doc}px)`);
      await shot(page, `join-map-390-${scheme}`);
      await context.close();
    }

    // 3. Links that can't be followed: a doc not shared with this account, and an id no doc has.
    for (const [what, id] of [['a doc not shared with you', call.privateId], ['an id no doc has', call.missingId]]) {
      for (const [width, height] of [[1280, 800], [390, 844]]) {
        const { context, page } = await open({ width, height, frag: id });
        await signIn(page);
        const shown = await page.waitForFunction(() => /Can’t follow this call/.test(document.querySelector('.call-empty h3')?.textContent || ''), null, { timeout: 10000 }).then(() => true, () => false);
        const msg = shown ? await text(page, '.call-empty') : await text(page, 'body');
        check(shown && /Couldn.t open that doc/.test(msg) && /share/.test(msg), `${width}px, ${what}: a clear message (${msg.replace(/\s+/g, ' ').slice(0, 160)})`);
        const note = await page.$eval('#followState', (e) => (e.hidden ? '' : e.textContent));
        check(/Couldn.t open that doc/.test(note), `${width}px, ${what}: the banner says so too`);
        check(!(await page.$('#callNotes .notes-sec h3')), `${width}px, ${what}: nothing of another call shows`);
        if (width === 390) {
          const s = await noSideScroll(page);
          const wide = s.ok ? [] : await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 0.5 && getComputedStyle(e).position !== 'fixed').slice(0, 4).map((e) => `${e.id ? `#${e.id}` : `${e.tagName.toLowerCase()}.${[...e.classList].join('.')}`} → ${Math.round(e.getBoundingClientRect().right)}px`));
          check(s.ok, `390px, ${what}: no horizontal scroll (${s.doc}px${wide.length ? `; past the edge: ${wide.join(', ')}` : ''})`);
        }
        await shot(page, `join-bad-${id === call.privateId ? 'unshared' : 'missing'}-${width}`);
        await context.close();
      }
    }

    // 4. A fragment that isn't a doc: nothing to follow, and the page says how to join.
    {
      const { context, page } = await open({ width: 1280, height: 800, frag: 'hello' });
      const ok = await page.waitForFunction(() => /No call to follow yet/.test(document.querySelector('.call-empty h3')?.textContent || ''), null, { timeout: 10000 }).then(() => true, () => false);
      check(ok, 'a fragment that isn’t a doc: the page says there is no call to follow');
      // The page itself never listens: its pill says no call is open (the extension's and the app's say "Not listening").
      check((await text(page, '#liveText')) === 'No call open', `a fragment that isn’t a doc: the pill says no call is open (${await text(page, '#liveText')})`);
      await shot(page, 'join-no-doc-1280');
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }

  check(errors.length === 0, `no page errors${errors.length ? `:\n  ${errors.join('\n  ')}` : ''}`);
  console.log(`\nScreenshots: ${OUT}`);
  if (failures.length) {
    console.log(`\n${failures.length} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll web join checks passed.');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
