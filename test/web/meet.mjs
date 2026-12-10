// The Google Meet add-on (dist-web/meet/side-panel.html and main-stage.html,
// with the Start listening window dist-web/web/listen.html), end to end, against
// stand-ins for Google and for Google Meet.
//
//   node test/web/meet.mjs [screenshotDir]      (part of npm run test:web)
//
// Builds the site with scripts/build-web.mjs (the OAuth client ID set to one of
// project 1021267606448, so the project number comes from it) and serves it as
// run-web.mjs does, with the same fake Google (sign-in, userinfo, Docs API over
// the in-memory docs, the Drive search) and the same host's call. Meet's add-ons
// SDK (https://www.gstatic.com/meetjs/addons/1.2.0/meet.addons.js) is routed to
// a stand-in exposing the same functions, which records each call and answers
// getMeetingInfo() with a fixed meeting. Meet appends ?meet_sdk=… to the pages;
// so does the test.
//
// Google Meet itself is a second local server: a page of another origin that
// frames the side panel the way Meet does, with Meet's sandbox on the frame and
// Meet's kind of policy on the page (Content-Security-Policy: frame-src <this
// site>). That policy is what turned the panel into "This content is blocked"
// when Start listening was a link to the desktop app: the test presses the
// button inside that frame, and keeps the old link as a control.
//
// No test hands a real smileandwave: link to the browser (on a developer's
// machine it would start the installed app): run-web.mjs's noRealLaunch() gives
// every context the Start listening window's seam, which takes the link, and
// stops such a navigation should one get past it. The control uses a scheme
// nothing handles.
//
// Checks, in the order they run:
//   1-5   the session is created with the project number; the side panel is
//         Meet's from its first render, waits with Start listening while no call
//         is on (its pill: "No call open") and follows the call when it starts,
//         at 360px wide, where the map pane keeps the call's scope and its
//         questions to ask next in view above the map; "Show the map to
//         everyone" calls startActivity; the main stage shows the map large
//         (with the right column, no strip), from the URL's fragment or the
//         activity's additionalData
//   6     the empty state is Meet's in both tabs when meet-addon.js arrives late
//   7     Start listening inside Meet's frame: our own window opens, asks for
//         the app once, the frame stays, a second press replaces the window,
//         the hint, the window closes when the call is on; the panel opened
//         again in the same tab doesn't ask to sign in
//   8     the control: a link to a custom scheme in that frame gets it blocked
//   9     no window in hand (a blocked pop-up): the plain link, and its tab;
//         an address the link can't carry
//   10    the Start listening window by itself: opened directly, with a hostile
//         fragment, by a page of this site that didn't ask, by one that vouched
//         for it (and its mark: taken, stale, for another address), by another
//         site, by another site that first sent its own window to this site,
//         inside a frame, inside a frame that runs no script
//   11    the sign-in kept for the tab: reopen, Switch account (no revoke),
//         another tab, a token Google refuses, storage that throws, a copy about
//         to run out, a sign-in without Google Drive, the side panel and the
//         main stage (also without Google Drive, and at the hourly expiry)
//   12    which call is on: a doc with nothing in it yet, an ended call, a host
//         that stopped writing, a read of the call's doc that fails (also at a
//         panel's first look, once or every time), a computer clock five
//         minutes fast (also with a host that writes once a minute) or ten
//         minutes slow (with a host that stopped), a search that fails
//   13    the desktop app's Meet pointer, with Drive's search two minutes late
//         for every new doc (drive.searchLagMs): the first time, after a press,
//         the panel says it waits and why; once the pointer is known, each new
//         call opens at the panel's next look or the one after, and the usual
//         lines come back; a pointer that is gone is forgotten and looked for
// Fails on any page error.

import http from 'node:http';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { docUrl } from '../../extension/lib/gdocs.js';
import { LISTEN_LINK, buildListenLink } from '../../extension/lib/listen-link.js';
import { WorkspacePublisher, buildSnapshot, createWorkspace, mirrorSharing } from '../../extension/lib/workspace-share.js';
import { createPointer, sharePointer, writePointer } from '../../extension/lib/meet-pointer.js';
import { FakeDrive } from '../mocks/fake-docs-client.mjs';
import { build, serve, hostCall, installGoogle, PREFIX, GUEST, HOST } from './run-web.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'screenshots-tmp', 'web'));
const PROJECT = '1021267606448';
const CLIENT_ID = `${PROJECT}-meettest.apps.googleusercontent.com`;
const SDK_URL = 'https://www.gstatic.com/meetjs/addons/1.2.0/meet.addons.js';
const MEETING = { meetingId: 'spaces/meetTest123', meetingCode: 'abc-defg-hij' };
const MEET_SDK_PARAM = 'meet_sdk=eyJ0ZXN0Ijp0cnVlfQ';
// The add-on's iframe as Google Meet makes it (read off a real call).
const MEET_SANDBOX = 'allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-storage-access-by-user-activation';
// Chromium's remark, as a console error, each time a sandboxed frame of another
// origin moves the focus without a click. The sign-in dialog does when it opens
// (web-shim.js puts the focus on its button); the focus just stays where it was.
const SANDBOX_FOCUS = /^Permissions policy violation: focus-without-user-activation is not allowed in this document\.$/;
// What the old Start listening was, with a scheme nothing on any machine handles.
const NO_HANDLER_LINK = 'sawtest-nohandler://listen';
const RELEASES = 'https://github.com/wildpoppyclub/Smile-and-wave/releases/latest';
const KEPT_KEY = 'sawWebSession';

// What the panel and the Start listening window say.
const NO_CALL = `No call is on for ${GUEST.email} yet.`;
const STARTING = 'Starting Smile & Wave on your computer… If the small window asks, choose Open Smile & Wave.';
const STARTING_CALL = 'Smile & Wave is starting this call…';
const FOLLOWING = 'Follow the call here, then put its map on everyone’s main stage.';
const ENDED = 'That call has ended. Press Start listening for this one.';
// After a press, while the account has no Meet pointer yet and Drive doesn't list the new call.
const FIRST_WAIT = `Waiting for your call. The first time, Google can take a minute or two to show Smile & Wave’s calls to ${GUEST.email}.`;
const NO_CALL_PILL = 'No call open'; // the title bar's pill on a page that follows no call (the page itself never listens)
const BLOCKED = 'If no Smile & Wave window opened, allow pop-ups for meet.google.com and press Start listening again, or open it in a new tab.';
const HINT = `Nothing yet? Look at Smile & Wave on your computer: the first time, it asks whether to share your calls with ${GUEST.email}. It needs Smile & Wave 1.6.14 or later (open the app and press Restart to update). No Smile & Wave on this computer? Get the desktop app, open it once, then press Start listening again.`;
// The same, for an address the link can't carry: the app is asked without it, so no question comes.
const HINT_NO_QUESTION = 'Nothing yet? Look at Smile & Wave on your computer. It needs Smile & Wave 1.6.14 or later (open the app and press Restart to update). No Smile & Wave on this computer? Get the desktop app, open it once, then press Start listening again.';
const NO_DRIVE = 'Couldn’t look for your call: Google Drive wasn’t allowed at sign-in. Press Switch account and tick every box, or paste the call’s link.';
const KEPT_WORDS = 'Your sign-in is kept in this browser tab only, for up to an hour, and is forgotten when you close the tab.';
const MEET_EMPTY = 'Your call opens here|Open by link';
const JOIN_EMPTY = 'No call to follow yet';
const PRESS = 'Press Open Smile & Wave to start listening.';
const OPENING = 'Opening Smile & Wave on your computer…';
const NO_SCRIPT = 'Opening Smile & Wave from this page needs JavaScript.'; // listen.html as written
const CAREFUL = (who) => `This link asks Smile & Wave to share your calls with ${who}. Go on only if that is your own Google account.`;
const FOR_PANEL = (who) => `For ${who} in Google Meet. If Smile & Wave on your computer uses another Google account, it asks once whether to share your calls with this one.`;
const CLOSES = 'This window closes by itself when the call opens in Google Meet.';
const CLOSE_IT = 'You can close this window once Smile & Wave is listening.';
const REFUSED = 'Smile & Wave can’t be told this Google account’s address, so it won’t ask to share your calls with it.';
// A Google Workspace address Google allows and the link can't carry (cleanAccount refuses the apostrophe).
const PAT = { email: 'pat.o\'brien@example.com', name: 'Pat O’Brien' };

// Runs in the page as Google's SDK: window.meet.addon, recording what the add-on asks.
const FAKE_SDK = `(() => {
  const calls = window.__meetCalls = { sessions: [], sidePanel: 0, mainStage: 0, startActivity: [], meetingInfo: 0, startingState: 0 };
  const info = ${JSON.stringify(MEETING)};
  const client = (frame) => ({
    async getMeetingInfo() { calls.meetingInfo += 1; return { ...info }; },
    async getActivityStartingState() { calls.startingState += 1; return window.__meetStartingState || {}; },
    async setActivityStartingState() {},
    async getFrameOpenReason() { return window.__meetStartingState ? 'JOIN_ACTIVITY' : 'OPEN_ADDON'; },
    async startActivity(s) { calls.startActivity.push(JSON.parse(JSON.stringify(s || {}))); },
    async endActivity() {},
    async closeAddon() {},
    on() {},
  });
  window.meet = {
    addon: {
      getFrameType: () => (document.querySelector('meta[name="saw-meet-frame"]')?.content === 'main-stage' ? 'MAIN_STAGE' : 'SIDE_PANEL'),
      async createAddonSession(opts) {
        if (typeof opts?.cloudProjectNumber !== 'string') throw new Error('cloudProjectNumber must be a string');
        calls.sessions.push({ ...opts, loaded: document.readyState });
        return {
          async createSidePanelClient() { calls.sidePanel += 1; return client('SIDE_PANEL'); },
          async createMainStageClient() { calls.mainStage += 1; return client('MAIN_STAGE'); },
        };
      },
    },
  };
})();`;

async function main() {
  build({ SAW_WEB_CLIENT_ID: CLIENT_ID, SAW_MEET_PROJECT_NUMBER: PROJECT });
  await mkdir(OUT, { recursive: true });
  const { chromium } = require('playwright');
  const call = await hostCall();
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const site = `${origin}${PREFIX}`;
  const SIDE = `${site}meet/side-panel.html?${MEET_SDK_PARAM}`;
  const STAGE = `${site}meet/main-stage.html?${MEET_SDK_PARAM}`;
  const HELPER = `${site}web/listen.html`;
  // What Start listening asks for, for the test's guest in the test's meeting.
  const WANT_HASH = `#as=${encodeURIComponent(GUEST.email)}&m=${MEETING.meetingCode}`;
  const WANT_LINK = buildListenLink({ as: GUEST.email, m: MEETING.meetingCode });
  const browser = await chromium.launch();
  const errors = [];
  const failures = [];
  const logs = []; // every context's requests, for "nothing else is fetched"
  const meets = []; // the fake Meet servers, to close
  const check = (ok, what) => { if (!ok) failures.push(what); console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const text = (target, sel) => target.$eval(sel, (e) => e.textContent);
  const status = (target) => text(target, '#meetStatus');
  const hidden = (target, sel) => target.$eval(sel, (e) => e.hidden);
  const meetCalls = (page) => page.evaluate(() => window.__meetCalls || null);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const yes = (promise) => promise.then(() => true, () => false);
  /** Whether `test()` (here in Node, not in a page) comes true within `ms`. */
  const until = async (test, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await test()) return true;
    return Boolean(await test());
  };

  // The host's Smile & Wave writes its snapshot again at least once a minute
  // while a call is on, and that, not the doc's change time, is what the panel
  // takes for "the call is on". The test's host does the same.
  const beat = setInterval(() => { call.pub.tick({ force: true }); }, 10000);

  async function newContext({ width = 360, height = 720, drive = call.drive, init = null } = {}) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const log = [];
    logs.push(log);
    await installGoogle(context, drive, log); // and keeps every page of it away from the real smileandwave: scheme
    await context.route(`${SDK_URL}**`, (route) => {
      log.push({ what: 'meet-sdk' });
      return route.fulfill({ status: 200, headers: { 'content-type': 'text/javascript' }, body: FAKE_SDK });
    });
    await context.addInitScript((u) => { window.__fakeGoogleUser = u; }, GUEST);
    // Every heading the call column's empty state ever showed, from before the
    // page's first script: "from the first render", not "by the time the test looks".
    await context.addInitScript(() => {
      const seen = window.__emptyHeads = [];
      const note = (root) => { for (const el of root.querySelectorAll?.('.call-empty h3') || []) if (!seen.includes(el.textContent)) seen.push(el.textContent); };
      new MutationObserver((records) => {
        for (const r of records) for (const n of r.addedNodes) note(n); // what was put in, even if it is gone again by now
        note(document);
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    if (init) await context.addInitScript(init.fn, init.arg);
    return { context, log };
  }
  /** Page errors fail the run, but for the ones a test brings about itself (`allow`). */
  function watch(page, tag, allow = null) {
    page.on('console', (m) => { if (m.type() === 'error' && !(allow && allow.test(m.text()))) errors.push(`[${tag}] ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`[${tag}] ${e.message}`));
    return page;
  }
  async function open(context, url, tag, { init = null, allow = null, waitUntil = 'load' } = {}) {
    const page = watch(await context.newPage(), tag, allow);
    if (init) await page.addInitScript(init.fn, init.arg);
    await page.goto(url, { waitUntil });
    return page;
  }
  /** The window an action opens (a frame's window.open and a target="_blank" link alike). */
  async function opened(context, act, tag) {
    const [page] = await Promise.all([context.waitForEvent('page', { timeout: 10000 }), act()]);
    watch(page, tag);
    await page.waitForLoadState('load');
    return page;
  }
  // These work on a page and on a frame alike.
  const signIn = async (target) => {
    await target.waitForSelector('#signInDialog[open]', { timeout: 10000 });
    await target.click('#signInGo');
    await target.waitForSelector('#signInDialog', { state: 'hidden', timeout: 10000 });
  };
  const followed = async (target, timeout = 20000) => {
    await target.waitForFunction(() => document.getElementById('followWho')?.textContent.includes('Priya'), null, { timeout });
  };
  const says = (target, what, timeout = 15000) => yes(target.waitForFunction((t) => document.getElementById('meetStatus')?.textContent === t, what, { timeout }));
  const dialog = (target) => target.evaluate(() => {
    const d = document.getElementById('signInDialog');
    return { open: Boolean(d?.open), mode: d?.dataset.mode || '', title: document.getElementById('signInTitle')?.textContent || '' };
  });
  const kept = (target) => target.evaluate((k) => { try { return sessionStorage.getItem(k); } catch (e) { return `throws ${e.name}`; } }, KEPT_KEY);
  const emptyStates = (target) => target.$$eval('#callNotes .call-empty, #callTranscript .call-empty', (els) => els.map((e) => `${e.querySelector('h3')?.textContent}|${e.querySelector('button')?.textContent}`));
  const neverJoinWording = async (target, what) => {
    const heads = await target.evaluate(() => window.__emptyHeads);
    check(heads.length > 0 && !heads.includes(JOIN_EMPTY), `${what}: the join page’s empty state (“${JOIN_EMPTY}”) never showed (${JSON.stringify(heads)})`);
  };
  /** The Start listening window (a page, or the frame it was put in), as it stands. */
  const helperState = (target) => target.evaluate((key) => {
    const $ = (id) => document.getElementById(id);
    const stored = (k) => { try { return sessionStorage.getItem(k); } catch { return 'throws'; } };
    return {
      say: $('listenSay').textContent,
      open: $('listenOpen').getAttribute('href'),
      openText: $('listenOpen').textContent,
      target: $('listenOpen').getAttribute('target'),
      rel: $('listenOpen').getAttribute('rel'),
      get: $('listenGet').getAttribute('href'),
      forHidden: $('listenFor').hidden,
      forText: $('listenFor').textContent,
      close: $('listenClose').textContent,
      hidden: ['listenOpen', 'listenAllow', 'listenFor', 'listenGetLine', 'listenClose'].filter((id) => $(id).hidden),
      launched: window.__sawListenTest.launched,
      real: window.__sawRealNav,
      opener: Boolean(window.opener),
      top: window.top === window,
      kept: stored(key),
      probe: stored('sawProbe'),
      nav: performance.getEntriesByType('navigation')[0]?.type || '',
      markup: document.querySelectorAll('script:not([src]), img, b, i, iframe, form').length,
      body: document.body.textContent,
    };
  }, KEPT_KEY);
  /** …once it has asked for the app, if it is going to. */
  const helperAsked = async (page) => {
    await page.waitForFunction(() => window.__sawListenTest.launched.length > 0, null, { timeout: 5000 }).catch(() => {});
    return helperState(page);
  };

  /**
   * Google Meet: a page of another origin (a real server on another port; a page
   * answered by a route can't frame 127.0.0.1) with these frames in it, each
   * sandboxed as Meet's add-on frame is (or as f.sandbox says), and Meet's kind
   * of policy when asked. Returns its address.
   */
  async function fakeMeet(frames, { csp = '' } = {}) {
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Fake Meet</title></head><body style="margin:0;display:flex">
${frames.map((f) => `<iframe id="${f.id}" src="${f.src}" sandbox="${f.sandbox ?? MEET_SANDBOX}" style="width:${f.width || 360}px;height:720px;border:0"></iframe>`).join('\n')}
<script>
  window.__violations = [];
  document.addEventListener('securitypolicyviolation', (e) => window.__violations.push({ effectiveDirective: e.effectiveDirective, blockedURI: e.blockedURI }));
</script></body></html>`;
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...(csp ? { 'content-security-policy': csp } : {}) });
      res.end(html);
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    meets.push(srv);
    return `http://127.0.0.1:${srv.address().port}/call`;
  }
  /** Another site, with these pages ({ '/path': html }). Returns its origin. */
  async function otherSite(pages) {
    const srv = http.createServer((req, res) => {
      const html = pages[new URL(req.url, 'http://x').pathname];
      if (!html) { res.writeHead(204).end(); return; } // a favicon, say: nothing, and nothing in the console
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    meets.push(srv);
    return `http://127.0.0.1:${srv.address().port}`;
  }
  /** Whether a window's opener is a page of this site now (what the opener check alone would go by). */
  const openerIsOurs = (target) => target.evaluate(() => { try { return window.opener.location.origin === location.origin; } catch { return false; } });
  const frameOf = async (page, re, not = null) => {
    for (let i = 0; i < 100; i++) {
      const f = page.frames().find((x) => x !== page.mainFrame() && x !== not && !x.isDetached() && re.test(x.url()));
      if (f) return f;
      await page.waitForTimeout(100);
    }
    throw new Error(`no frame matching ${re}; frames: ${page.frames().map((f) => f.url()).join(' | ')}`);
  };
  const violations = (page) => page.evaluate(() => window.__violations);
  /** The side panel inside Meet's frame, under Meet's policy, signed in, no call on: Start listening shows. */
  async function framedPanel(context, tag, { watched = true } = {}) {
    const url = await fakeMeet([{ id: 'addon', src: SIDE }], { csp: `frame-src ${origin}` });
    const page = await context.newPage();
    if (watched) watch(page, tag, SANDBOX_FOCUS);
    call.drive.liveCalls = false;
    await page.goto(url);
    const frame = await frameOf(page, /side-panel\.html/);
    await signIn(frame);
    await frame.waitForFunction((t) => !document.getElementById('meetListen')?.hidden && document.getElementById('meetStatus')?.textContent === t, NO_CALL, { timeout: 15000 });
    // A mark on the panel's document: it is the same document for as long as the mark is there.
    await frame.evaluate(() => { window.__sameDocument = true; });
    const before = frame.url().split('#')[0];
    const untouched = async () => !frame.isDetached() && frame.url().split('#')[0] === before
      && await frame.evaluate(() => window.__sameDocument === true && Boolean(document.getElementById('meetBar'))).catch(() => false);
    return { page, frame, untouched };
  }
  /**
   * A call by the test's host in this drive, shared with the guest: its two docs, and nothing of the call in
   * them yet. Its snapshot says `state` ('live'; 'ended' once the app has stopped it).
   */
  async function newCall(drive, name) {
    const host = drive.client(HOST.email);
    const { documentId: notesId, title } = await host.createCallDoc({ title: name, subtitle: 'Written live by Smile & Wave.' });
    const workspaceId = await createWorkspace(host, { notesId, notesTitle: title });
    await host.share(notesId, { email: GUEST.email, role: 'writer' });
    await mirrorSharing(host, notesId, workspaceId);
    const made = { notesId, workspaceId, title, state: 'live', pub: null };
    made.pub = new WorkspacePublisher({
      client: host,
      notesId,
      workspaceId,
      timing: { publishMs: 3600000 },
      snapshot: () => buildSnapshot({
        doc: { id: notesId, url: docUrl(notesId), title },
        host: { name: HOST.name },
        call: { state: made.state, startedAt: Date.now(), notes: true },
        notes: 'Summary\nThe call has begun.',
        lines: [{ at: Date.now(), speakerLabel: 'Speaker 1', polite: 'Hello.' }],
      }),
    });
    return made;
  }
  const VS = 'Resolve Damage Claim';

  try {
    // 1. The side panel, ~360px wide: no call linked yet.
    const { context, log } = await newContext({ width: 360, height: 720 });
    const side = await open(context, SIDE, 'side 360');
    await side.waitForFunction(() => (window.__meetCalls?.sessions.length || 0) > 0, null, { timeout: 10000 }).catch(() => {});
    let c = await meetCalls(side);
    check(c?.sessions.length === 1 && c.sessions[0].cloudProjectNumber === PROJECT, `side panel: createAddonSession({ cloudProjectNumber: "${PROJECT}" }) (${JSON.stringify(c?.sessions)})`);
    check(c?.sessions[0]?.loaded === 'complete', 'side panel: the session is created once the page has loaded');
    check(c?.sidePanel === 1 && c.mainStage === 0, 'side panel: createSidePanelClient(), not the main stage’s');
    {
      // Another organization's private add-on: its deployment's URL names its own project.
      const other = await open(context, `${site}meet/side-panel.html?sawProject=987654321012&${MEET_SDK_PARAM}`, 'side other org');
      await other.waitForFunction(() => (window.__meetCalls?.sessions.length || 0) > 0, null, { timeout: 10000 }).catch(() => {});
      const oc = await meetCalls(other);
      check(oc?.sessions[0]?.cloudProjectNumber === '987654321012', `side panel: ?sawProject= picks the project Meet is told (${JSON.stringify(oc?.sessions)})`);
      await other.close();
    }
    check(log.some((l) => l.what === 'meet-sdk'), 'side panel: the SDK is loaded from www.gstatic.com at 1.2.0');
    // Meet's wording from the start, in both of the call column's tabs.
    await side.waitForSelector('#signInDialog[open]', { timeout: 10000 });
    const cls = await side.evaluate(() => document.documentElement.className);
    check(['saw-web', 'saw-meet', 'saw-meet-side'].every((x) => cls.split(/\s+/).includes(x)), `side panel: <html> says it is Meet’s side panel (${cls})`);
    let empties = await emptyStates(side);
    check(empties.length === 2 && empties.every((t) => t === MEET_EMPTY), `side panel: the empty state is Meet’s in both tabs before sign-in (${empties.join(' ; ')})`);
    check((await text(side, '#signInTitle')) === 'Open your call', `side panel: the sign-in dialog is worded for Meet (${await text(side, '#signInTitle')})`);
    check((await text(side, '.sign-in-fine')).endsWith(` ${KEPT_WORDS}`), `side panel: the small print says the sign-in is kept for the tab (${await text(side, '.sign-in-fine')})`);
    await side.evaluate(() => document.fonts.ready);
    await shot(side, 'meet-side-signin-360');
    // Signed in with no call on: it waits, and asks for nothing.
    call.drive.liveCalls = false;
    await signIn(side);
    await says(side, NO_CALL, 10000);
    check((await status(side)) === NO_CALL, `side panel: signed in with no call on, it says so (${await status(side)})`);
    check((await text(side, '#liveText')) === NO_CALL_PILL, `side panel: with no call open its pill says so, not “Not listening”: the page itself never listens (${await text(side, '#liveText')})`);
    const listen = await side.$eval('#meetListen', (b) => ({ tag: b.tagName, type: b.getAttribute('type'), href: b.getAttribute('href'), hidden: b.hidden, text: b.textContent }));
    check(listen.tag === 'BUTTON' && listen.type === 'button' && listen.href === null && !listen.hidden && listen.text === 'Start listening', `side panel: Start listening is a button with no link of its own (${JSON.stringify(listen)})`);
    const elsewhere = await side.$$eval('a[href]', (as) => as.map((a) => a.href).filter((u) => !/^https?:\/\//.test(u)));
    check(elsewhere.length === 0, `side panel: it has no link to anything but web pages (${JSON.stringify(elsewhere)})`);
    check(await hidden(side, '#meetStage'), 'side panel: with no call on, Show the map to everyone gives way to Start listening');
    check(!(await side.$eval('#followDialog', (d) => d.open)), 'side panel: no link is asked for');
    check(await side.evaluate(() => document.getElementById('askNext')?.hidden !== false), 'side panel: with no call shown, no scope or questions above the map');
    await shot(side, 'meet-side-waiting-360');
    // The host's call starts: it opens by itself.
    call.drive.liveCalls = true;
    await followed(side);
    check(await hidden(side, '#meetListen') && !(await hidden(side, '#meetStage')), 'side panel: once the call is on, Show the map to everyone takes Start listening’s place');
    await side.waitForSelector('#callNotes .notes-sec h3', { timeout: 15000 });
    check((await side.$$eval('#callNotes .notes-sec h3', (els) => els.map((e) => e.textContent))).includes('Summary'), 'side panel: the followed call’s AI notes show');
    check(await side.$eval('#panes', (e) => getComputedStyle(e).display !== 'none'), 'side panel: the phone layout (the pane bar shows)');
    const scroll = await side.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: window.innerWidth }));
    check(scroll.doc <= scroll.vw && scroll.body <= scroll.vw, `side panel: no horizontal scroll at 360px (${scroll.doc}/${scroll.vw})`);
    check(new URL(side.url()).search.includes('meet_sdk='), 'side panel: Meet’s query parameter is kept');
    const stored = await side.evaluate(() => JSON.parse(localStorage.getItem('sawMeetCalls') || '{}'));
    const linkedId = stored[MEETING.meetingId]?.doc || '';
    check([call.notesId, call.workspaceId].includes(linkedId), `side panel: the call it found is remembered for meeting ${MEETING.meetingId} (${linkedId})`);
    check(log.some((l) => l.what === 'drive' && l.path === '/drive/v3/files'), 'side panel: the call was found by searching Drive, not by a pasted link');
    await side.waitForFunction(() => !document.getElementById('meetStage')?.disabled, null, { timeout: 5000 }).catch(() => {});
    await says(side, FOLLOWING, 12000);
    check((await status(side)) === FOLLOWING, `side panel: it says what to do with the call (${await status(side)})`);
    await shot(side, 'meet-side-following-360');
    await neverJoinWording(side, 'side panel');

    // 1b. The map at 360px. The right column (the call's boundary and what to ask next) is the Details pane
    // here, out of sight while the map shows: the scope (one line, the rest on a tap or on hover) and up to
    // three questions stay in view above the map's tabs, and a question that comes in is lit up.
    {
      const { LIVE } = call;
      await side.click('[data-pane="map"]');
      await side.waitForSelector('[data-pane="map"][aria-pressed="true"]', { timeout: 3000 });
      await side.waitForSelector('#askNext:not([hidden])', { timeout: 5000 }).catch(() => {});
      const strip = () => side.evaluate(() => {
        const el = document.getElementById('askNext');
        if (!el) return null;
        const box = (e) => e.getBoundingClientRect();
        const scope = el.querySelector('.an-scope');
        return {
          shown: !el.hidden && getComputedStyle(el).display !== 'none' && box(el).height > 0,
          top: Math.round(box(el).top),
          above: box(el).bottom <= box(document.getElementById('tabs')).top + 0.5,
          scope: scope.hidden ? null : scope.querySelector('.an-scope-text').textContent,
          title: scope.getAttribute('title'),
          expanded: scope.getAttribute('aria-expanded'),
          // Lines the scope takes (its height less its padding, over its line height), and whether it is cut short.
          scopeLines: Math.round((box(scope).height - parseFloat(getComputedStyle(scope).paddingTop) - parseFloat(getComputedStyle(scope).paddingBottom)) / parseFloat(getComputedStyle(scope).lineHeight)),
          tall: Math.round(box(scope).height),
          cut: scope.scrollWidth > scope.clientWidth + 1,
          first: scope.hidden || box(scope).top < box(el.querySelector('.an-qs')).top,
          questions: [...el.querySelectorAll('.an-q')].map((q) => q.textContent),
          fresh: [...el.querySelectorAll('.an-q')].map((q) => q.classList.contains('is-fresh')),
          // Lines each question takes, and whether any is cut short.
          lines: [...el.querySelectorAll('.an-q-text')].map((q) => Math.round(box(q).height / parseFloat(getComputedStyle(q).lineHeight))),
          qCut: [...el.querySelectorAll('.an-q-text')].some((q) => q.scrollHeight > q.clientHeight + 1),
          strip: Math.round(box(el).height),
          doc: document.documentElement.scrollWidth,
          body: document.body.scrollWidth,
          vw: window.innerWidth,
        };
      });
      let st = await strip();
      check(st?.shown && st.above, `360px, the map: the scope and questions show above the map’s tabs (${JSON.stringify(st && { shown: st.shown, above: st.above })})`);
      check(st?.scope === LIVE.boundary.scope && st.title === LIVE.boundary.scope && st.first, `360px, the map: the call’s scope statement comes first, the whole of it on hover (${st?.scope})`);
      check(st?.expanded === 'false' && st.scopeLines === 1 && st.cut && st.tall >= 24, `360px, the map: the scope takes one line, cut short, and is big enough to tap (${st?.scopeLines} line, ${st?.tall}px tall; cut: ${st?.cut})`);
      check(same(st?.questions, LIVE.questions.slice(0, 3)), `360px, the map: the questions to ask next, up to three (${JSON.stringify(st?.questions)})`);
      // In a panel 720px tall the map needs the room: a line a question, the rest on hover (title) or a tap.
      check(same(st?.lines, [1, 1, 1]) && st.qCut && st.strip <= 130, `360x720, the map: compact, a line a question (${JSON.stringify(st?.lines)}; the strip ${st?.strip}px tall)`);
      check(st?.doc <= st?.vw && st?.body <= st?.vw, `360px, the map: no horizontal scroll with them (${st?.doc}/${st?.body}/${st?.vw})`);
      await shot(side, 'meet-side-map-360');
      if (st?.shown) {
        const scrolled = await side.$eval('#view', (v) => { v.scrollTop = 300; return v.scrollTop; });
        const after = await strip();
        check(scrolled > 0 && after.top === st.top && after.shown, `360px, the map: they stay in view while the map scrolls (scrolled ${scrolled}px; strip at ${st.top} → ${after.top}px)`);
        await side.$eval('#view', (v) => { v.scrollTop = 0; });
        // A tap shows the rest of the scope, and the questions in full; another, one line again.
        await side.click('#askNext .an-scope');
        st = await strip();
        check(st.expanded === 'true' && st.scopeLines > 1 && !st.cut && st.doc <= st.vw, `360px, the map: a tap on the scope shows the rest of it (${st.scopeLines} lines; cut: ${st.cut})`);
        check(!st.qCut && st.lines.some((n) => n > 1), `360px, the map: and the questions in full (${JSON.stringify(st.lines)})`);
        await shot(side, 'meet-side-map-scope-360');
        await side.click('#askNext .an-scope');
        // The Boundary view starts with the scope: shown once, there; the questions stay above the tabs.
        await side.click('[role="tab"][data-tab="boundary"]');
        await side.waitForSelector('#view.view-boundary');
        st = await strip();
        const inView = await side.$$eval('#view .scope', (els) => els.map((e) => e.textContent));
        check(st.shown && st.scope === null && same(inView, [LIVE.boundary.scope]) && st.questions.length === 3, `360px, the Boundary view: the scope once, in the view; the questions stay above the tabs (${JSON.stringify({ strip: st.scope, view: inView.length })})`);
        await side.click('[role="tab"][data-tab="streams"]');
        await side.waitForSelector('#view.view-streams');
      }
      // The map's questions change as they get answered: one that comes in goes up, lit up as new.
      const had = [...LIVE.questions];
      const NEW_Q = 'Who signs off a settlement above the $5,000 limit?';
      LIVE.questions = [NEW_Q, ...had];
      await call.pub.tick({ force: true });
      const came = await yes(side.waitForFunction((q) => document.querySelector('#askNext .an-q')?.textContent === q, NEW_Q, { timeout: 12000 }));
      st = await strip();
      check(came && same(st?.questions, [NEW_Q, ...had.slice(0, 2)]) && same(st?.fresh, [true, false, false]), `360px, the map: a new question shows first, lit up, and three at most (${JSON.stringify(st?.questions)} ${JSON.stringify(st?.fresh)})`);
      await shot(side, 'meet-side-map-new-question-360');
      LIVE.questions = had;
      await call.pub.tick({ force: true });
    }

    // 2. Show the map to everyone.
    await side.click('#meetStage');
    await side.waitForFunction(() => window.__meetCalls.startActivity.length > 0, null, { timeout: 5000 }).catch(() => {});
    c = await meetCalls(side);
    const s = c?.startActivity[0] || {};
    const wantStage = `${site}meet/main-stage.html#${linkedId}`;
    const wantSide = `${site}meet/side-panel.html#${linkedId}`;
    check(s.mainStageUrl === wantStage, `startActivity: mainStageUrl ${s.mainStageUrl}`);
    check(s.sidePanelUrl === wantSide, `startActivity: sidePanelUrl ${s.sidePanelUrl}`);
    check(JSON.parse(s.additionalData || '{}').doc === linkedId, 'startActivity: additionalData carries the doc id');
    check(s.mainStageUrl.length < 512 && s.sidePanelUrl.length < 512, 'startActivity: URLs under 512 characters');
    check(/main stage/.test(await status(side)), `side panel: says the map is on the main stage (${await status(side)})`);
    // The search goes on every few seconds, and leaves what another button said alone.
    await wait(9000);
    check(/^The map is on the main stage/.test(await status(side)), `side panel: the next look for the call doesn’t take that line away (${await status(side)})`);
    await side.close();

    // 3. The side panel opened again in the same meeting, in another tab: it asks
    // to sign in (the sign-in is kept per tab), then follows the linked call by itself.
    const again = await open(context, SIDE, 'side again');
    await signIn(again);
    const back = await yes(followed(again, 15000));
    check(back, 'side panel again: the call linked in this meeting is followed without asking');
    check(!(await again.$eval('#followDialog', (d) => d.open)), 'side panel again: no link dialog');
    await again.close();

    // 3b. Opened on a call linked earlier (here by its notes doc): the call that is on now takes over.
    const stale = await open(context, `${SIDE}#${call.notesId}`, 'side stale');
    await signIn(stale);
    const took = await yes(stale.waitForFunction((id) => location.hash === `#${id}`, call.workspaceId, { timeout: 15000 }));
    check(took, `side panel: the live call replaces one linked earlier (${new URL(stale.url()).hash})`);
    await followed(stale);
    await stale.close();

    // 4. The main stage, from startActivity's URL, wide.
    const stageCtx = await newContext({ width: 1280, height: 720 });
    const stage = await open(stageCtx.context, `${s.mainStageUrl.replace('#', `?${MEET_SDK_PARAM}#`)}`, 'stage');
    await stage.waitForFunction(() => (window.__meetCalls?.mainStage || 0) > 0, null, { timeout: 10000 }).catch(() => {});
    c = await meetCalls(stage);
    check(c?.sessions[0]?.cloudProjectNumber === PROJECT && c.mainStage === 1 && c.sidePanel === 0, 'main stage: createAddonSession with the project number, then createMainStageClient()');
    const stageCls = await stage.evaluate(() => document.documentElement.className);
    check(['saw-web', 'saw-meet', 'saw-meet-stage'].every((x) => stageCls.split(/\s+/).includes(x)) && !/saw-meet-side/.test(stageCls), `main stage: <html> says it is Meet’s main stage (${stageCls})`);
    await signIn(stage);
    await followed(stage);
    await stage.waitForFunction((vs) => document.getElementById('view')?.textContent.includes(vs), VS, { timeout: 10000 }).catch(() => {});
    check((await text(stage, '#view')).includes(VS), `main stage: the map shows “${VS}”`);
    const box = await stage.evaluate(() => ({ call: getComputedStyle(document.getElementById('call')).display, view: Math.round(document.getElementById('view').getBoundingClientRect().width), bar: !!document.getElementById('meetBar') }));
    check(box.call === 'none' && box.view >= 900, `main stage: the map is large, the call column hidden (map ${box.view}px wide, call ${box.call})`);
    check(!box.bar, 'main stage: no side-panel controls');
    // Wide, the right column keeps the scope and what to ask next, as it was: no strip above the map.
    const wideAsk = await stage.evaluate(() => {
      const el = document.getElementById('askNext');
      return { strip: Boolean(el) && !el.hidden && getComputedStyle(el).display !== 'none', side: document.getElementById('side')?.textContent || '' };
    });
    check(!wideAsk.strip && wideAsk.side.includes(call.LIVE.boundary.scope) && call.LIVE.questions.every((q) => wideAsk.side.includes(q)), `main stage: wide, the scope and the questions are in the right column, with no strip above the map (strip shown: ${wideAsk.strip})`);
    await stage.evaluate(() => document.fonts.ready);
    await shot(stage, 'meet-stage-1280');
    await stageCtx.context.close();

    // 5. The main stage without the fragment: the doc id from the activity's additionalData.
    const st2 = await newContext({ width: 1000, height: 600 });
    const stage2 = await open(st2.context, STAGE, 'stage data', {
      init: { fn: (d) => { window.__meetStartingState = { additionalData: JSON.stringify({ v: 1, doc: d }) }; }, arg: call.notesId },
    });
    await signIn(stage2);
    const ok2 = await yes(followed(stage2, 15000));
    check(ok2 && new URL(stage2.url()).hash === `#${call.notesId}`, 'main stage: follows the call from the activity’s starting state');
    await st2.context.close();
    await context.close();

    // 6. The empty state when web/meet-addon.js, the page's last script, arrives
    // late (a slow network, nothing cached): the page has drawn itself long
    // before, and what it drew then stays. Once with the tab a new profile
    // shows (Notes), once with Transcript saved as the tab to show, and once
    // with a page a browser still holds from before this build, whose <html>
    // tag has no classes: there the first script puts them on, from the meta tag.
    call.drive.liveCalls = false;
    for (const { savedTab, oldPage } of [{ savedTab: '' }, { savedTab: 'transcript' }, { savedTab: 'transcript', oldPage: true }]) {
      const what = `late meet-addon.js, ${savedTab || 'notes'} tab${oldPage ? ', a page built before the classes' : ''}`;
      const late = await newContext({ width: 360, height: 720, init: { fn: (tab) => { try { if (tab) localStorage.setItem('sawCallTab', tab); } catch { /* storage off */ } }, arg: savedTab } });
      await late.context.route('**/web/meet-addon.js', async (route) => {
        await wait(2500);
        await route.continue();
      });
      let stripped = false;
      if (oldPage) {
        await late.context.route('**/meet/side-panel.html*', async (route) => {
          const response = await route.fetch();
          const html = await response.text();
          stripped = html.includes('<html lang="en" class="saw-meet saw-meet-side">');
          await route.fulfill({ response, body: html.replace('<html lang="en" class="saw-meet saw-meet-side">', '<html lang="en">') });
        });
      }
      const page = await open(late.context, SIDE, `side ${what}`, { waitUntil: 'commit' });
      await page.waitForSelector('#callNotes .call-empty', { state: 'attached', timeout: 10000 }); // drawn, whichever tab shows
      await page.evaluate(() => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); })); // the page's own first redraw has run
      const early = await page.evaluate(() => ({ bar: Boolean(document.getElementById('meetBar')), sdk: Boolean(window.__meetCalls), tab: document.querySelector('#callTabs [aria-selected="true"]')?.dataset.calltab || '' }));
      empties = await emptyStates(page);
      if (oldPage) check(stripped, `${what}: the page was served without the classes`);
      check(!early.bar && !early.sdk && early.tab === (savedTab || 'notes'), `${what}: the page has drawn itself before meet-addon.js ran (${JSON.stringify(early)})`);
      check(empties.length === 2 && empties.every((t) => t === MEET_EMPTY), `${what}: the empty state is Meet’s in both tabs from the first render (${empties.join(' ; ')})`);
      await signIn(page); // meet-addon.js has arrived: it asks to sign in
      await says(page, NO_CALL, 10000);
      empties = await emptyStates(page);
      check(empties.length === 2 && empties.every((t) => t === MEET_EMPTY), `${what}: and stays Meet’s once signed in (${empties.join(' ; ')})`);
      await neverJoinWording(page, what);
      await late.context.close();
    }

    // 7. Start listening, pressed inside Meet's frame under Meet's policy.
    {
      const meetCtx = await newContext({ width: 420, height: 760 });
      const { page, frame, untouched } = await framedPanel(meetCtx.context, 'meet');
      check(await frame.evaluate(() => window.top !== window && window.origin !== 'null'), 'in Meet’s frame: the panel runs framed by another origin, in Meet’s sandbox');
      await frame.evaluate(() => sessionStorage.setItem('sawProbe', 'from the panel'));
      const helper = await opened(meetCtx.context, () => frame.click('#meetListen'), 'listen window');
      const u = new URL(helper.url());
      check(u.origin === origin && u.pathname === `${PREFIX}web/listen.html` && u.search === '' && u.hash === WANT_HASH, `in Meet’s frame: Start listening opens our own page in a window, who and which meeting after its # (${helper.url()})`);
      let h = await helperAsked(helper);
      check(same(h.launched, [[WANT_LINK, 'auto']]), `in Meet’s frame: that window asks for the app by itself, with the link for this account and meeting (${JSON.stringify(h.launched)})`);
      check(await frame.evaluate(() => !('sawListenAsk' in window)), 'in Meet’s frame: the window took the mark the panel left for it (one press, one window that asks)');
      await helper.waitForTimeout(1500);
      h = await helperState(helper);
      check(h.launched.length === 1 && h.real.length === 0 && new URL(helper.url()).pathname === `${PREFIX}web/listen.html`, `in Meet’s frame: once, and it stays our page (${JSON.stringify(h.launched)}; past the seam: ${JSON.stringify(h.real)})`);
      check(await untouched(), `in Meet’s frame: the panel’s frame went nowhere: the same document, the bar still there (${frame.url().slice(0, 90)})`);
      check(same(await violations(page), []), `in Meet’s frame: Meet’s policy was not violated (${JSON.stringify(await violations(page))})`);
      check((await status(frame)) === STARTING, `in Meet’s frame: the panel says it is starting the app (${await status(frame)})`);
      check(h.open === WANT_LINK && h.openText === 'Open Smile & Wave' && h.get === RELEASES, `the Start listening window: its button is the same link, and it links to the download (${h.open}, ${h.get})`);
      check(h.say === OPENING && !h.forHidden && h.forText === FOR_PANEL(GUEST.email) && h.close === CLOSES && h.hidden.length === 0, `the Start listening window: it says what it is doing, for whom, and that it closes by itself (${h.say} | ${h.forText} | ${h.close} | hidden: ${h.hidden.join(', ') || 'none'})`);
      check(h.opener && h.top, 'the Start listening window: a window of its own, opened by the panel');
      // Playwright's Chromium hands a new window a copy of its opener's sessionStorage (a person's Chrome keeps
      // an embedded page's apart, and hands over nothing). Handed over or not, the window holds no sign-in, and
      // taking it out of the copy leaves the panel's own where it was.
      check(h.kept === null && (await kept(frame)) !== null, `the Start listening window: it holds no copy of the panel’s sign-in, and the panel keeps its own (a copy of the panel’s storage was handed over: ${h.probe === 'from the panel'})`);
      await helper.evaluate(() => document.fonts.ready);
      await shot(helper, 'meet-listen-window');
      // Pressed again: the first window goes, a fresh one asks again.
      const gone = yes(helper.waitForEvent('close', { timeout: 5000 }));
      const helper2 = await opened(meetCtx.context, () => frame.click('#meetListen'), 'listen window 2');
      check(await gone, 'pressed again: the first window is closed');
      h = await helperAsked(helper2);
      check(same(h.launched, [[WANT_LINK, 'auto']]) && meetCtx.context.pages().length === 2, `pressed again: one new window, which asks once (${JSON.stringify(h.launched)}, ${meetCtx.context.pages().length} pages)`);
      // No call after 12 seconds: where to look, which app it takes, where to get it.
      const hinted = await yes(frame.waitForSelector('#meetGet:not([hidden])', { timeout: 16000 }));
      const hint = await frame.evaluate(() => ({ text: document.getElementById('meetGet').textContent, link: [...document.querySelectorAll('#meetGet a')].map((a) => `${a.textContent}|${a.getAttribute('href')}|${a.target}|${a.rel}`) }));
      check(hinted && hint.text === HINT && same(hint.link, [`Get the desktop app|${RELEASES}|_blank|noopener`]), `in Meet’s frame: after 12 s with no call, the hint (${hint.text} ${JSON.stringify(hint.link)})`);
      const wide = await frame.evaluate(() => ({ doc: document.documentElement.scrollWidth, vw: window.innerWidth }));
      check(wide.doc <= wide.vw, `in Meet’s frame: the bar with its hint fits the panel (${wide.doc}/${wide.vw})`);
      await shot(page, 'meet-side-starting-360');
      // The app has started the call: the panel opens it and closes the window.
      const closed = yes(helper2.waitForEvent('close', { timeout: 25000 }));
      call.drive.liveCalls = true;
      await followed(frame);
      check(await closed, 'once the call is on, the panel closes the Start listening window');
      check(await hidden(frame, '#meetListen') && !(await hidden(frame, '#meetStage')) && await hidden(frame, '#meetGet') && await hidden(frame, '#meetListenBlocked'), 'once the call is on, Start listening and its hint give way to Show the map to everyone');
      check(await untouched() && same(await violations(page), []), 'once the call is on: still the same panel, and Meet’s policy untouched');
      // A Start listening window that turns up while the call is on (left over from before the panel was reloaded) is closed too.
      const [stray] = await Promise.all([meetCtx.context.waitForEvent('page', { timeout: 10000 }), frame.evaluate((url) => { window.open(url); }, `${HELPER}${WANT_HASH}`)]);
      check(stray.isClosed() || await yes(stray.waitForEvent('close', { timeout: 8000 })), 'a Start listening window that says it is there while the call is on is closed by the panel');
      await neverJoinWording(frame, 'in Meet’s frame');
      // The panel closed and opened again in the same Meet tab: Meet makes its frame anew, and it doesn't ask to sign in.
      await page.evaluate(() => { const old = document.getElementById('addon'); const el = old.cloneNode(); old.remove(); document.body.prepend(el); });
      const frame2 = await frameOf(page, /side-panel\.html/, frame);
      const reopened = await yes(followed(frame2, 15000));
      const d2 = await dialog(frame2);
      check(reopened && !d2.open && await frame2.evaluate(() => window.__gis === undefined), `the panel opened again in the same Meet tab: the call is back with no sign-in (dialog open: ${d2.open})`);
      await meetCtx.context.close();
    }

    // 8. The control: what Start listening was. A link to a custom scheme in the
    // same frame under the same policy takes the frame itself there, and Meet's
    // policy puts the browser's error page in the panel's place. Its console
    // error is the point, so this page is not watched for errors.
    {
      const ctl = await newContext({ width: 420, height: 760 });
      const said = [];
      ctl.context.on('console', (m) => { if (m.type() === 'error' && !SANDBOX_FOCUS.test(m.text())) said.push(m.text()); });
      const { page, frame } = await framedPanel(ctl.context, 'control', { watched: false });
      await frame.evaluate((href) => {
        const a = document.createElement('a');
        a.id = 'oldListen';
        a.href = href;
        a.textContent = 'Start listening, as it was';
        document.getElementById('meetBar').prepend(a);
      }, NO_HANDLER_LINK);
      await frame.click('#oldListen');
      await page.waitForFunction(() => window.__violations.length > 0, null, { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      const child = page.frames().find((f) => f !== page.mainFrame());
      const v = await violations(page);
      check(child?.url() === 'chrome-error://chromewebdata/', `control: a link to a custom scheme replaces the panel with the browser’s error page (${child?.url()})`);
      check(v.length === 1 && v[0].effectiveDirective === 'frame-src', `control: Meet’s frame-src is what stopped it (${JSON.stringify(v)})`);
      check(said.length === 1 && /violates the following Content Security Policy directive: "frame-src /.test(said[0]), `control: the one console error is the policy’s (${said.join(' || ').replace(/\s+/g, ' ').slice(0, 200)})`);
      await ctl.context.close();
    }

    // 9. No window in hand: the browser blocked it, or opened it without
    // handing it back. The panel can't tell which, so it carries on and says
    // what to do if there is none; its plain link opens the same page in a tab.
    {
      const blk = await newContext({ width: 420, height: 760 });
      const { page, frame, untouched } = await framedPanel(blk.context, 'meet no window');
      // Another origin (Meet itself, here) claiming to be a Start listening window is not believed:
      // the panel would hold Meet's own window as the one to close when the call comes.
      await page.evaluate(() => document.getElementById('addon').contentWindow.postMessage({ type: 'saw-listen-here' }, '*'));
      await frame.evaluate(() => { window.open = () => null; });
      await frame.click('#meetListen');
      await frame.waitForSelector('#meetListenBlocked:not([hidden])', { timeout: 3000 }).catch(() => {});
      const alt = await frame.evaluate(() => {
        const p = document.getElementById('meetListenBlocked');
        const a = document.getElementById('meetListenTab');
        return { hidden: p.hidden, text: p.textContent, link: a.textContent, href: a.href, target: a.target, rel: a.rel, status: document.getElementById('meetStatus').textContent };
      });
      check(!alt.hidden && alt.text === BLOCKED && alt.link === 'open it in a new tab', `no window: the panel says what to do if none opened (${alt.text})`);
      check(alt.target === '_blank' && alt.rel === 'opener' && alt.href === `${HELPER}${WANT_HASH}`, `no window: its link is the same page, in a tab that knows the panel sent it (${JSON.stringify({ href: alt.href, target: alt.target, rel: alt.rel })})`);
      check(alt.status === STARTING, `no window: and carries on as started, for a window may have opened all the same (${alt.status})`);
      check(await untouched() && same(await violations(page), []) && blk.context.pages().length === 1, 'no window: the panel’s frame is untouched');
      await shot(page, 'meet-side-no-window-360');
      const tab = await opened(blk.context, () => frame.click('#meetListenTab'), 'listen tab');
      const t = await helperAsked(tab);
      check(t.opener && same(t.launched, [[WANT_LINK, 'auto']]) && t.real.length === 0 && /closes by itself/.test(t.close), `no window: the link’s tab knows the panel sent it and asks for the app by itself (${JSON.stringify({ opener: t.opener, launched: t.launched, close: t.close })})`);
      check(await untouched(), 'no window: still the panel after the link');
      // The panel holds no handle to that tab: it takes it from the tab's own "I am here".
      const closed = yes(tab.waitForEvent('close', { timeout: 25000 }));
      call.drive.liveCalls = true;
      await followed(frame);
      check(await closed, 'no window: once the call is on, the panel closes that tab too (it said it was there)');
      check(!page.isClosed() && await untouched(), 'no window: and not Meet’s own window, which had claimed to be one from another origin');
      check(await hidden(frame, '#meetListenBlocked') && await hidden(frame, '#meetListen'), 'no window: and its line about pop-ups is gone');
      await blk.context.close();
    }
    {
      // Signed in as an address Google allows and the link can't carry (an apostrophe): the app is
      // asked without it, so it asks nobody about sharing. The window says so without repeating the
      // address, and the panel's hint doesn't promise the question.
      const apo = await newContext({ width: 420, height: 760, drive: new FakeDrive(), init: { fn: (u) => { window.__fakeGoogleUser = u; }, arg: PAT } });
      const p = await open(apo.context, SIDE, 'side apostrophe');
      await signIn(p);
      await says(p, `No call is on for ${PAT.email} yet.`);
      const win = await opened(apo.context, () => p.click('#meetListen'), 'listen apostrophe');
      const h = await helperAsked(win);
      const bare = buildListenLink({ m: MEETING.meetingCode });
      const asked = new URL(win.url()).hash;
      check(asked === `#${new URLSearchParams({ as: PAT.email, m: MEETING.meetingCode })}` && same(h.launched, [[bare, 'auto']]) && bare === 'smileandwave://listen?m=abc-defg-hij', `an address the link can't carry: the panel passes it on, and the window asks for the app without it (${asked}; ${JSON.stringify(h.launched)})`);
      check(!h.forHidden && h.forText === REFUSED && !/brien/i.test(h.body), `an address the link can't carry: the window says the app won't ask to share, without repeating the address (${h.forText})`);
      const hinted = await yes(p.waitForSelector('#meetGet:not([hidden])', { timeout: 16000 }));
      const hint = await text(p, '#meetGet');
      check(hinted && hint === HINT_NO_QUESTION, `an address the link can't carry: the panel's hint doesn't promise a question (${hint})`);
      await apo.context.close();
    }

    // 10. The Start listening window by itself.
    {
      const lone = await newContext({ width: 560, height: 660 });
      // Opened directly (a bookmark, a link someone sent): nothing starts without a click.
      const direct = await open(lone.context, `${HELPER}${WANT_HASH}`, 'listen direct');
      await direct.waitForTimeout(1000);
      let h = await helperState(direct);
      check(h.launched.length === 0 && h.real.length === 0 && !h.opener && h.top, `opened directly: nothing is asked of the browser by itself (${JSON.stringify(h.launched)})`);
      check(h.open === WANT_LINK && h.say === PRESS && !h.forHidden && h.forText === `This link asks Smile & Wave to share your calls with ${GUEST.email}. Go on only if that is your own Google account.` && h.close === 'You can close this window once Smile & Wave is listening.', `opened directly: it shows its button and says whose account the link names (${h.say} | ${h.forText})`);
      await direct.evaluate(() => document.fonts.ready);
      await shot(direct, 'meet-listen-window-direct');
      await direct.click('#listenOpen');
      h = await helperState(direct);
      check(same(h.launched, [[WANT_LINK, 'button']]) && h.real.length === 0 && h.say === OPENING && new URL(direct.url()).pathname === `${PREFIX}web/listen.html`, `opened directly: the button hands the link over, as the person’s own click (${JSON.stringify(h.launched)})`);
      await direct.reload();
      await direct.waitForTimeout(1000);
      h = await helperState(direct);
      check(h.nav === 'reload' && h.launched.length === 0 && h.open === WANT_LINK, `opened directly: a reload starts nothing (${JSON.stringify(h.launched)})`);
      await direct.close();
      // A fragment someone made up: none of it becomes a link or markup. Its "address" can't go into the
      // link, and the page says so without repeating any of it.
      const hostile = await open(lone.context, `${HELPER}#as=${encodeURIComponent('"><img src=x onerror=alert(1)><script>alert(2)</script>@evil.example')}&m=${encodeURIComponent('abc defg"><b>x</b>')}&x=<i>1</i>`, 'listen hostile');
      await hostile.waitForTimeout(700);
      h = await helperState(hostile);
      check(h.open === LISTEN_LINK && !h.forHidden && h.forText === REFUSED && h.launched.length === 0, `a hostile fragment: the bare link, and no account named (${h.open} | ${h.forText})`);
      check(h.markup === 0 && !/evil|alert|onerror/.test(h.body), `a hostile fragment: none of it reaches the page (${h.markup} elements)`);
      await hostile.click('#listenOpen');
      h = await helperState(hostile);
      check(same(h.launched, [[LISTEN_LINK, 'button']]) && h.real.length === 0, `a hostile fragment: its button is the bare link (${JSON.stringify(h.launched)})`);
      await hostile.close();
      // Opened by a page of this site. (An address in capitals with a +, a code in capitals, a key it
      // doesn't know.) With a mark, it is what the panel's Start listening does (meet-addon.js vouch():
      // the window's exact address and the time, on the opener's own window, just before window.open).
      const home = await open(lone.context, `${site}index.html`, 'site front page');
      const asIs = `${HELPER}#as=${encodeURIComponent('Ty+Meet@Volt-Capital.asia')}&m=ABC-DEFG-HIJ&x=1`;
      const mixed = buildListenLink({ as: 'ty+meet@volt-capital.asia', m: 'abc-defg-hij' });
      const popup = (url, mark = null) => home.evaluate(({ url, mark }) => {
        if (mark) window.sawListenAsk = { href: new URL(mark.href || url).href, at: Date.now() - (mark.ago || 0) };
        window.open(url, '_blank', 'popup,width=560,height=660');
      }, { url, mark });
      // A page of this site that didn't ask (no mark): that its opener is ours proves nothing (see the
      // attack below). It waits for a click.
      let w = await opened(lone.context, () => popup(asIs), 'listen by this site, unasked');
      h = await helperAsked(w);
      check(h.opener && await openerIsOurs(w) && h.launched.length === 0 && h.real.length === 0 && h.say === PRESS && h.open === mixed, `opened by a page of this site that didn’t ask: nothing is asked of the browser by itself (${JSON.stringify(h.launched)}, ${h.say})`);
      check(h.forText === CAREFUL('ty+meet@volt-capital.asia') && h.close === CLOSE_IT, `opened by a page of this site that didn’t ask: it says whose account the link names, not that it closes by itself (${h.forText} | ${h.close})`);
      await w.close();
      // Vouched for: once, by itself, and not again (a second window, a reload).
      const ours = await opened(lone.context, () => popup(asIs, {}), 'listen by this site');
      h = await helperAsked(ours);
      check(same(h.launched, [[mixed, 'auto']]) && mixed === 'smileandwave://listen?as=ty%2Bmeet%40volt-capital.asia&m=abc-defg-hij', `vouched for by the page of this site that opened it: it asks by itself, the address and code in lower case (${JSON.stringify(h.launched)})`);
      check(h.say === OPENING && h.forText === FOR_PANEL('ty+meet@volt-capital.asia') && h.close === CLOSES, `vouched for: it says what it is doing, for whom, and that it closes by itself (${h.forText} | ${h.close})`);
      check(await home.evaluate(() => !('sawListenAsk' in window)), 'vouched for: the window took the mark');
      w = await opened(lone.context, () => popup(asIs), 'listen by this site, second window');
      h = await helperAsked(w);
      check(h.launched.length === 0 && h.say === PRESS && h.forText === CAREFUL('ty+meet@volt-capital.asia') && h.close === CLOSE_IT, `vouched for once: a second window to the same address, with no new press, doesn’t ask by itself (${JSON.stringify(h.launched)})`);
      await w.close();
      await ours.reload();
      h = await helperAsked(ours);
      check(h.nav === 'reload' && h.launched.length === 0 && h.opener && h.say === PRESS && h.open === mixed, `vouched for: a reload doesn’t ask again (${JSON.stringify(h.launched)}, ${h.say})`);
      await ours.close();
      // A mark more than 30 s old, and a mark for another address (the person's own press, while another
      // window goes to an address of someone else's choosing): nothing by itself.
      w = await opened(lone.context, () => popup(asIs, { ago: 31000 }), 'listen by this site, stale mark');
      h = await helperAsked(w);
      check(h.launched.length === 0 && h.say === PRESS && h.forText === CAREFUL('ty+meet@volt-capital.asia'), `a mark more than 30 s old: nothing is asked by itself (${JSON.stringify(h.launched)})`);
      await w.close();
      const theirsUrl = `${HELPER}#as=${encodeURIComponent('mallory@example.net')}&m=zzz-zzzz-zzz`;
      w = await opened(lone.context, () => popup(theirsUrl, { href: `${HELPER}${WANT_HASH}` }), 'listen by this site, mark for another address');
      h = await helperAsked(w);
      const left = await home.evaluate(() => window.sawListenAsk?.href || '');
      check(h.launched.length === 0 && h.forText === CAREFUL('mallory@example.net') && left === `${HELPER}${WANT_HASH}`, `a mark for another address: nothing is asked by itself, and the mark is left for the window it was meant for (${JSON.stringify(h.launched)}; left: …${left.slice(-40)})`);
      await w.close();
      await home.close();
      // The attack: another site opens a window of its own, sends its own window (that window's opener) to
      // a page of this site, then sends the window here with an address of its choosing. By then the
      // opener is a page of this site, so an opener check alone would ask for the app by itself, with our
      // words: the mark is what it can't have.
      for (const [what, land] of [['this site’s front page', `${site}index.html`], ['the Meet side panel’s page', SIDE]]) {
        const evil = await otherSite({
          '/': `<!doctype html><meta charset="utf-8"><title>Another site</title><button id="go">Read more</button><script>
            document.getElementById('go').addEventListener('click', () => {
              window.open('/two', '_blank', 'popup,width=560,height=660');
              location.href = ${JSON.stringify(land)};
            });
          </script>`,
          '/two': `<!doctype html><meta charset="utf-8"><title>Their window</title><script>
            setTimeout(() => { location.href = ${JSON.stringify(theirsUrl)}; }, 1500);
          </script>`,
        });
        const tab = await open(lone.context, `${evil}/`, `another site, then ${what}`);
        const [win] = await Promise.all([lone.context.waitForEvent('page', { timeout: 10000 }), tab.click('#go')]);
        watch(win, `their window, opener sent to ${what}`);
        await win.waitForURL(/listen\.html/, { timeout: 15000 });
        await win.waitForLoadState('load');
        h = await helperAsked(win);
        const oursNow = await openerIsOurs(win);
        check(oursNow && new URL(tab.url()).origin === origin && h.launched.length === 0 && h.real.length === 0 && h.say === PRESS, `another site that sent its own window to ${what} first: nothing is asked of the browser by itself, though the opener is a page of this site by then (opener ours: ${oursNow}; ${JSON.stringify(h.launched)})`);
        check(h.forText === CAREFUL('mallory@example.net') && h.close === CLOSE_IT, `another site that sent its own window to ${what} first: the window says whose account the link names, and not that it closes by itself (${h.forText} | ${h.close})`);
        await win.close();
        await tab.close();
      }
      // Opened by another site, with an address of its choosing: nothing starts, and the page says whose account it is.
      const other = await open(lone.context, await fakeMeet([]), 'another site');
      const theirs = await opened(lone.context, () => other.evaluate((url) => { window.open(url); }, `${HELPER}#as=${encodeURIComponent('mallory@example.net')}&m=zzz-zzzz-zzz`), 'listen by another site');
      await theirs.waitForTimeout(1000);
      h = await helperState(theirs);
      check(h.opener && h.launched.length === 0 && h.real.length === 0 && h.say === PRESS, `opened by another site: nothing is asked of the browser by itself (${JSON.stringify(h.launched)})`);
      check(h.open === buildListenLink({ as: 'mallory@example.net', m: 'zzz-zzzz-zzz' }) && h.forText === 'This link asks Smile & Wave to share your calls with mallory@example.net. Go on only if that is your own Google account.' && h.close === 'You can close this window once Smile & Wave is listening.', `opened by another site: it says whose account the link names (${h.forText})`);
      await theirs.close();
      await other.close();
      // Put in a frame (by Meet, by anyone): it does nothing but offer a tab of its own.
      const outer = await open(lone.context, await fakeMeet([{ id: 'addon', src: `${HELPER}${WANT_HASH}`, width: 420 }], { csp: `frame-src ${origin}` }), 'listen framed');
      const inner = await frameOf(outer, /listen\.html/);
      await inner.waitForFunction(() => document.getElementById('listenOpen').textContent === 'Open in a new tab', null, { timeout: 5000 }).catch(() => {});
      await outer.waitForTimeout(1000);
      h = await helperState(inner);
      check(!h.top && h.launched.length === 0 && h.real.length === 0 && h.say === 'Smile & Wave is started from a tab of its own.', `in a frame: nothing is asked of the browser (${JSON.stringify(h.launched)}, ${h.say})`);
      check(h.openText === 'Open in a new tab' && h.open === `${HELPER}${WANT_HASH}` && h.target === '_blank' && h.rel === 'noopener' && h.hidden.length === 4, `in a frame: all it offers is itself in a new tab (${JSON.stringify({ open: h.open, target: h.target, rel: h.rel, hidden: h.hidden })})`);
      check(same(await violations(outer), []), 'in a frame: no policy violated');
      const own = await opened(lone.context, () => inner.click('#listenOpen'), 'listen from a frame');
      await own.waitForTimeout(1000);
      h = await helperState(own);
      check(h.top && !h.opener && h.launched.length === 0 && h.open === WANT_LINK && h.say === PRESS, `in a frame: that tab has no opener and waits for a click (${JSON.stringify({ opener: h.opener, launched: h.launched })})`);
      // Put in a frame that runs no script (sandboxed without allow-scripts), where nothing of listen.js
      // runs: the page as written. It holds no link to the app to put under someone's click, shows no
      // button, and what it says is true without its script.
      const noJs = await open(lone.context, await fakeMeet([{ id: 'noscript', src: theirsUrl, width: 420, sandbox: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox' }]), 'listen framed, no script', { allow: /^Blocked script execution in .* because the document's frame is sandboxed and the 'allow-scripts' permission is not set\.$/ });
      const fl = noJs.frameLocator('#noscript');
      await fl.locator('#listenSay').waitFor({ state: 'attached', timeout: 10000 });
      const said = await fl.locator('#listenSay').textContent();
      const links = [];
      for (let i = 0, n = await fl.locator('a[href]').count(); i < n; i++) links.push(await fl.locator('a[href]').nth(i).getAttribute('href'));
      const shown = [];
      for (const id of ['listenOpen', 'listenAllow', 'listenFor', 'listenGetLine', 'listenClose']) if (await fl.locator(`#${id}`).isVisible()) shown.push(id);
      check(said === NO_SCRIPT && same(links, [RELEASES]) && shown.length === 0 && (await fl.locator('#listenOpen').getAttribute('href')) === null, `in a frame that runs no script: no link to the app and no button to click, and it says only what is true there (${said} | links: ${JSON.stringify(links)} | shown: ${shown.join(', ') || 'nothing'})`);
      await lone.context.close();
    }

    // 11. The sign-in is kept for the tab (the Meet add-on's pages only).
    {
      // Reopened in the same tab; Switch account; another tab.
      call.drive.liveCalls = true;
      const keep = await newContext();
      const auths = [];
      keep.context.on('request', (r) => { const a = r.headers().authorization; if (a && /googleapis\.com/.test(r.url())) auths.push(a); });
      const count = (what) => keep.log.filter((l) => l.what === what).length;
      const p = await open(keep.context, SIDE, 'side reopen');
      await signIn(p);
      await followed(p);
      const first = JSON.parse((await kept(p)) || 'null');
      check(first && Object.keys(first).sort().join() === 'client,email,exp,name,token,v' && first.v === 1 && first.client === CLIENT_ID && first.email === GUEST.email && first.name === GUEST.name
        && `Bearer ${first.token}` === auths.at(-1) && first.exp > Date.now() + 50 * 60000 && first.exp < Date.now() + 61 * 60000, `kept sign-in: the token, its expiry, who and for which client, in the tab’s sessionStorage (${first ? JSON.stringify({ ...first, token: '…' }) : 'nothing'})`);
      check(await p.evaluate(() => Object.values(localStorage).every((v) => !String(v).includes('fake.'))), 'kept sign-in: never in localStorage');
      const gsi = count('gsi');
      let n = auths.length;
      await p.reload(); // the panel closed and opened again in the same tab
      const again2 = await yes(followed(p, 15000));
      let d = await dialog(p);
      check(again2 && !d.open, `reopened in the same tab: the call opens, no sign-in dialog (open: ${d.open})`);
      check(count('gsi') === gsi && await p.evaluate(() => window.__gis === undefined), 'reopened in the same tab: Google’s sign-in script is not even loaded');
      check(auths.length > n && auths.slice(n).every((a) => a === `Bearer ${first.token}`), `reopened in the same tab: the kept token is used (${auths.length - n} requests)`);
      check((await text(p, '#webAccount .web-account-email')) === GUEST.email && (await text(p, '#webAccount button')) === 'Switch account', 'reopened in the same tab: who is signed in shows, with Switch account');
      await neverJoinWording(p, 'reopened in the same tab');
      // Switch account, on a page that took its sign-in from the tab. Google is not asked to revoke the
      // token: that would end everything the account granted the app (the desktop app's sign-in too,
      // maybe, mid-call). The page forgets it and starts again at once; it runs out within the hour.
      const revokes = count('revoke');
      const t0 = Date.now();
      await p.click('#webAccount button');
      await p.waitForSelector('#signInDialog[open]', { timeout: 10000 });
      const took2 = Date.now() - t0;
      check(count('revoke') === revokes && count('gsi') === gsi, `Switch account: nothing is sent to Google’s revoke address, nor is Google’s script loaded for it (${count('revoke') - revokes} sent, script loaded ${count('gsi') - gsi} times)`);
      check((await kept(p)) === null && took2 < 2000, `Switch account: nothing is kept, and the page starts again at once (${took2} ms; kept: ${await kept(p)})`);
      await p.click('#signInGo');
      await p.waitForSelector('#signInDialog', { state: 'hidden', timeout: 10000 });
      const req = await p.evaluate(() => window.__gis.requests.at(-1));
      check(req?.prompt === 'select_account' && !req.login_hint, `Switch account: Google is asked to choose an account (${JSON.stringify(req)})`);
      await followed(p);
      // Again, on a page that signed in itself (Google's script is loaded): still no revoke.
      await p.click('#webAccount button');
      await p.waitForSelector('#signInDialog[open]', { timeout: 10000 });
      check(count('revoke') === revokes && (await kept(p)) === null, `Switch account with Google’s script at hand: still nothing sent to the revoke address (${count('revoke') - revokes} sent)`);
      // Another tab has no sign-in of its own yet.
      const tab2 = await open(keep.context, SIDE, 'side other tab');
      check(await yes(tab2.waitForSelector('#signInDialog[open]', { timeout: 10000 })) && (await kept(tab2)) === null, 'another tab still asks to sign in');
      await keep.context.close();
    }
    {
      // A kept token that Google refuses (ended elsewhere, or by Google): the
      // search for the call asks once more with a new one, and goes on.
      call.drive.liveCalls = false;
      const ref = await newContext();
      const refused = new Set();
      let refusals = 0; // searches answered 401
      await ref.context.route(/^https:\/\/(www|docs)\.googleapis\.com\//, (route) => {
        const req = route.request();
        if (req.method() === 'OPTIONS' || !refused.has(req.headers().authorization || '')) return route.fallback();
        if (new URL(req.url()).pathname === '/drive/v3/files') refusals += 1;
        return route.fulfill({ status: 401, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } }) });
      });
      const p = await open(ref.context, SIDE, 'side refused token', { allow: /status of 401/ });
      await signIn(p);
      await says(p, NO_CALL);
      const old = JSON.parse(await kept(p)).token;
      refused.add(`Bearer ${old}`);
      const searches = () => ref.log.filter((l) => l.what === 'drive').length; // the ones that got through
      const before = searches();
      await p.reload();
      const waitingAgain = await says(p, NO_CALL);
      const now = JSON.parse((await kept(p)) || 'null');
      const d = await dialog(p);
      const asked = await p.evaluate(() => window.__gis?.requests || null);
      check(waitingAgain && !d.open && !(await hidden(p, '#meetListen')) && !(await p.$eval('#followDialog', (x) => x.open)), `a kept token Google refuses: the panel is back to waiting, with no dialog (${await status(p)})`);
      check(now && now.token !== old && asked?.length === 1 && asked[0].prompt === '' && asked[0].login_hint === GUEST.email, `a kept token Google refuses: it is replaced by one new token, asked for without a prompt (${JSON.stringify(asked)})`);
      check(refusals === 1 && searches() - before >= 1, `a kept token Google refuses: the search was refused once and made again with the new one (${refusals} refused, ${searches() - before} answered)`);
      call.drive.liveCalls = true;
      check(await yes(followed(p)), 'a kept token Google refuses: the call then opens by itself');
      await ref.context.close();
    }
    {
      // Storage that throws (a browser set to block it in embedded pages): the page works as it did before.
      call.drive.liveCalls = true;
      const off = await newContext({ init: { fn: () => { Object.defineProperty(window, 'sessionStorage', { configurable: true, get() { throw new DOMException('Access is denied for this document.', 'SecurityError'); } }); }, arg: null } });
      const p = await open(off.context, SIDE, 'side no storage');
      await signIn(p);
      const ok = await yes(followed(p));
      await p.reload();
      const asks = await yes(p.waitForSelector('#signInDialog[open]', { timeout: 10000 }));
      check(ok && asks && /^throws/.test(await kept(p)), 'sessionStorage that throws: sign-in works, and a reopen asks again');
      await off.context.close();
    }
    {
      // A copy with less than a minute left is not taken up.
      const low = await newContext();
      const p = await open(low.context, SIDE, 'side copy running out');
      await signIn(p);
      await followed(p);
      await p.evaluate((k) => { const v = JSON.parse(sessionStorage.getItem(k)); v.exp = Date.now() + 30000; sessionStorage.setItem(k, JSON.stringify(v)); }, KEPT_KEY);
      await p.reload();
      await p.waitForSelector('#signInDialog[open]', { timeout: 10000 }).catch(() => {});
      const d = await dialog(p);
      check(d.open && d.mode === 'signin' && (await kept(p)) === null, `a copy about to run out: dropped, and the sign-in dialog shows (open: ${d.open}, kept: ${await kept(p)})`);
      await low.context.close();
    }
    {
      // Signed in with the Google Drive box left unticked: the search is refused.
      // Kept, that sign-in would bring the refusal back at every open of the panel.
      const drive = new FakeDrive();
      drive.noDriveScope = true;
      const nod = await newContext({ drive });
      const p = await open(nod.context, SIDE, 'side no Drive', { allow: /status of 403/ });
      await signIn(p);
      await says(p, NO_DRIVE);
      check((await status(p)) === NO_DRIVE && !(await hidden(p, '#meetListen')), `no Google Drive at sign-in: the panel says what to do, and Start listening is there (${await status(p)})`);
      check(await p.$eval('#followDialog', (x) => x.open), 'no Google Drive at sign-in: the call’s link is asked for');
      check((await kept(p)) === null, `no Google Drive at sign-in: that sign-in is not kept (${await kept(p)})`);
      drive.noDriveScope = false; // next time, every box is ticked
      await p.reload();
      const asks = await yes(p.waitForSelector('#signInDialog[open]', { timeout: 10000 }));
      await signIn(p);
      check(asks && await says(p, NO_CALL), 'no Google Drive at sign-in: the next open asks to sign in again, and then the search works');
      await nod.context.close();
    }
    {
      // The side panel and the main stage of one Meet tab: two frames, one kept sign-in.
      call.drive.liveCalls = true;
      const two = await newContext({ width: 1100, height: 760 });
      const page = await open(two.context, await fakeMeet([{ id: 'side', src: SIDE }, { id: 'stage', src: `${STAGE}#${call.workspaceId}`, width: 700 }], { csp: `frame-src ${origin}` }), 'meet two frames', { allow: SANDBOX_FOCUS });
      const sideF = await frameOf(page, /side-panel\.html/);
      const stageF = await frameOf(page, /main-stage\.html/);
      await stageF.waitForSelector('#signInDialog[open]', { timeout: 10000 });
      await signIn(sideF);
      await followed(sideF);
      const tookIt = await yes(followed(stageF, 15000));
      let d = await dialog(stageF);
      check(tookIt && !d.open && await stageF.evaluate(() => window.__gis === undefined), `two frames: signing in on the side panel signs the main stage of the same tab in (dialog open: ${d.open})`);
      // Switch account in one: the other must not carry on as the account that was left.
      await sideF.click('#webAccount button');
      const out = await yes(stageF.waitForFunction(() => document.getElementById('signInDialog')?.open && !document.getElementById('webAccount'), null, { timeout: 10000 }));
      await sideF.waitForSelector('#signInDialog[open]', { timeout: 10000 }).catch(() => {});
      d = await dialog(sideF);
      check(out && d.open && (await kept(stageF)) === null, 'two frames: Switch account in the side panel signs the main stage out too');
      await two.context.close();
    }
    {
      // The same two frames, signed in with the Google Drive box left unticked. The side panel's search
      // is refused and drops the sign-in it kept, which sends the main stage to sign in again (once: that
      // sign-in can't find calls). The person signs in there. The panel, still holding its old token,
      // is refused again a minute later: it must leave the main stage's new sign-in alone.
      const nd = await hostCall();
      nd.drive.noDriveScope = true;
      const two = await newContext({ width: 1100, height: 760, drive: nd.drive });
      const page = watch(await two.context.newPage(), 'meet two frames, no Drive', new RegExp(`${SANDBOX_FOCUS.source}|status of 403`));
      await page.clock.install(); // every frame of the context runs on it: a minute goes by in a moment
      await page.goto(await fakeMeet([{ id: 'side', src: SIDE }, { id: 'stage', src: `${STAGE}#${nd.workspaceId}`, width: 700 }], { csp: `frame-src ${origin}` }));
      const sideF = await frameOf(page, /side-panel\.html/);
      const stageF = await frameOf(page, /main-stage\.html/);
      await stageF.waitForSelector('#signInDialog[open]', { timeout: 10000 });
      const searches = () => two.log.filter((l) => l.what === 'drive' && l.path === '/drive/v3/files').length;
      await signIn(sideF);
      const refused = await says(sideF, NO_DRIVE);
      await page.waitForTimeout(1500); // the main stage takes up that sign-in, then is sent back by its refusal
      const back = await yes(stageF.waitForFunction(() => document.getElementById('signInDialog')?.open && document.readyState === 'complete', null, { timeout: 10000 }));
      check(refused && back && (await kept(stageF)) === null, `two frames without Google Drive: the panel’s refused sign-in is dropped, and the main stage asks to sign in again (${await status(sideF)})`);
      await signIn(stageF);
      await followed(stageF);
      const mine = JSON.parse((await kept(stageF)) || 'null')?.token;
      await stageF.evaluate(() => { window.__sameDocument = true; });
      const before = searches();
      await page.clock.fastForward(61000); // the panel's next look, a minute after a refusal
      const looked = await until(() => searches() > before, 10000);
      await page.waitForTimeout(2000); // a reload, if one were coming
      const same2 = await stageF.evaluate(() => window.__sameDocument === true && !document.getElementById('signInDialog')?.open).catch(() => false);
      const now2 = JSON.parse((await kept(stageF)) || 'null')?.token;
      check(looked && (await status(sideF)) === NO_DRIVE && same2 && now2 && now2 === mine, `two frames without Google Drive: the panel, refused again a minute later, leaves the main stage’s new sign-in alone (searched again: ${looked}; main stage not reloaded: ${same2}; its sign-in kept: ${now2 === mine})`);
      await two.context.close();
    }
    {
      // The same two frames an hour on: each page's token is about to run out and each asks Google for a
      // new one by itself. Neither sends the other back to its sign-in dialog on the way.
      call.drive.liveCalls = true;
      const hour = await newContext({ width: 1100, height: 760 });
      const page = watch(await hour.context.newPage(), 'meet two frames, an hour on', SANDBOX_FOCUS);
      await page.clock.install();
      await page.goto(await fakeMeet([{ id: 'side', src: SIDE }, { id: 'stage', src: `${STAGE}#${call.workspaceId}`, width: 700 }], { csp: `frame-src ${origin}` }));
      const sideF = await frameOf(page, /side-panel\.html/);
      const stageF = await frameOf(page, /main-stage\.html/);
      await stageF.waitForSelector('#signInDialog[open]', { timeout: 10000 });
      await signIn(sideF);
      await followed(sideF);
      await followed(stageF, 15000); // it took up the side panel's sign-in
      const first = JSON.parse((await kept(sideF)) || 'null')?.token;
      for (const f of [sideF, stageF]) await f.evaluate(() => { window.__sameDocument = true; });
      const asked = async (f) => f.evaluate(() => window.__gis?.requests.length || 0).catch(() => -1);
      const sideAsked = await asked(sideF);
      await page.clock.fastForward(59 * 60000); // a minute before the hour's tokens run out
      const renewed = await until(async () => (await asked(sideF)) > sideAsked && (await asked(stageF)) > 0, 15000);
      await page.waitForTimeout(2000); // a reload, if one were coming
      const stayed = [];
      for (const f of [sideF, stageF]) stayed.push(await f.evaluate(() => window.__sameDocument === true && !document.getElementById('signInDialog')?.open).catch(() => false));
      const latest = JSON.parse((await kept(sideF)) || 'null')?.token;
      check(renewed && stayed.every(Boolean) && latest && latest !== first, `two frames an hour on: each asks for a new token by itself, and neither is reloaded nor asked to sign in (asked: ${renewed}; side panel stayed: ${stayed[0]}, main stage stayed: ${stayed[1]}; kept renewed: ${latest !== first})`);
      await hour.context.close();
    }

    // 12. Which call is on: the host's own word, not the doc's change time.
    {
      // A new call's workspace doc, with nothing of the call in it yet: the app
      // has made its docs and shared them, and is about to write its first snapshot.
      const drive = new FakeDrive();
      const fresh = await newContext({ drive });
      const p = await open(fresh.context, SIDE, 'side starting');
      await signIn(p);
      await says(p, NO_CALL);
      const made = await newCall(drive, 'Call notes · the new call');
      const begun = await says(p, STARTING_CALL, 12000);
      await p.waitForTimeout(6000); // two more looks: it goes on waiting
      const mid = await p.evaluate(() => ({ hash: location.hash, status: document.getElementById('meetStatus').textContent, listen: !document.getElementById('meetListen').hidden, body: document.body.textContent }));
      check(begun && mid.status === STARTING_CALL && mid.listen, `a call that is starting: the panel says so, Start listening still there (${mid.status})`);
      check(mid.hash === '' && !/can’t be followed|Can’t follow/.test(mid.body), `a call that is starting: its doc is not followed before the host has written into it (${mid.hash || 'not followed'})`);
      await made.pub.tick({ force: true }); // the first snapshot lands
      const opens = await yes(followed(p));
      check(opens && (await p.evaluate(() => location.hash)) === `#${made.workspaceId}` && (await text(p, '#callNotes')).includes('The call has begun.'), 'a call that is starting: it opens by itself once the first snapshot is there');
      check(await hidden(p, '#meetListen'), 'a call that is starting: and Start listening gives way');
      await neverJoinWording(p, 'a call that is starting');
      await fresh.context.close();
    }
    {
      // A call the host ended, still open on people's screens: its doc keeps
      // changing (everyone who has it open writes that they are here).
      const old = await hostCall();
      old.call.state = 'ended';
      await old.pub.tick({ force: true });
      const over = await newContext({ drive: old.drive });
      const p = await open(over.context, `${SIDE}#${old.workspaceId}`, 'side ended');
      await signIn(p);
      await followed(p);
      const said = await says(p, ENDED);
      check(said && !(await hidden(p, '#meetListen')), `an ended call: not “on”, though its doc changed 20 seconds ago: Start listening is there (${await status(p)})`);
      await old.here(); // and it changes again; even its snapshot is written again, still saying "ended"
      await old.pub.tick({ force: true });
      await p.waitForTimeout(9000); // one more look
      check((await status(p)) === ENDED && !(await hidden(p, '#meetListen')) && (await p.evaluate(() => location.hash)) === `#${old.workspaceId}`, `an ended call: it stays that way while the doc keeps changing (${await status(p)})`);
      // The next call starts: it takes the ended one's place.
      const next = await newCall(old.drive, 'Call notes · the next call');
      await next.pub.tick({ force: true });
      const moved = await yes(p.waitForFunction((id) => location.hash === `#${id}`, next.workspaceId, { timeout: 15000 }));
      await p.waitForFunction(() => document.getElementById('meetListen')?.hidden, null, { timeout: 5000 }).catch(() => {});
      check(moved && await hidden(p, '#meetListen'), 'an ended call: the next call takes its place by itself');
      await over.context.close();
    }
    {
      // A host that stops writing without a word (the app crashed, the laptop's
      // lid was shut). The doc goes on changing as long as anyone has the call
      // open, so Google Drive goes on listing it as just changed: only the
      // host's own time stamp, which no longer moves, says the call is over.
      // This page's clock is wound forward to get there.
      const live = await hostCall();
      const quiet = await newContext({ drive: live.drive });
      const p = watch(await quiet.context.newPage(), 'side host stopped');
      if (!p.clock) throw new Error('This check winds a page’s clock forward (page.clock): it needs Playwright 1.45 or later.');
      await p.clock.install();
      await p.goto(SIDE);
      await signIn(p);
      await followed(p);
      await p.waitForFunction(() => document.getElementById('meetListen')?.hidden && !document.getElementById('meetStage')?.hidden, null, { timeout: 10000 }).catch(() => {});
      check(await hidden(p, '#meetListen'), 'a host that stops writing: first, the call is on');
      const AHEAD = 4.5 * 60 * 1000;
      const looks = () => quiet.log.filter((l) => l.what === 'drive').length;
      const before = looks();
      live.drive.clockAhead = AHEAD; // Drive: still "changed 20 seconds ago", by the page's clock
      await p.clock.fastForward(AHEAD);
      const over2 = await yes(p.waitForFunction((t) => document.getElementById('meetStatus')?.textContent === t && !document.getElementById('meetListen').hidden, ENDED, { timeout: 25000 }));
      check(over2 && looks() > before, `a host that stops writing: four and a half minutes on, the call is no longer “on”, though Drive still lists its doc as just changed (${await status(p)})`);
      // The host is back and writes again. Its time stamps now read four and a
      // half minutes behind this page's clock: what counts is that they move.
      await live.pub.tick({ force: true });
      const back2 = await yes(p.waitForFunction(() => document.getElementById('meetListen')?.hidden, null, { timeout: 25000 }));
      check(back2, `a host that stops writing: when it writes again the call is on again, whatever its clock says (${await status(p)})`);
      await quiet.context.close();
    }
    {
      // A live call followed in the side panel. The reads the panel makes of the call's doc, to see
      // whether it is on, fail for a few seconds (Google busy) while the search itself still answers.
      // That says nothing about the call: the bar stays as it is, and the call is on when it can be read.
      call.drive.liveCalls = true;
      const blip = await newContext();
      let outage = false;
      let failed = 0;
      await blip.context.route('https://docs.googleapis.com/**', (route) => {
        const req = route.request();
        // findCalls() asks for the workspace doc's fields through encodeURIComponent (the brackets stay as
        // they are); the call column's own reads go through URLSearchParams, and are left alone.
        if (!outage || req.method() !== 'GET' || !req.url().includes(`/v1/documents/${call.workspaceId}?fields=title%2CrevisionId%2CnamedRanges%2Cbody(`)) return route.fallback();
        failed += 1;
        return route.fulfill({ status: 429, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 429, message: 'Quota exceeded for quota metric \'Read requests\'.', status: 'RESOURCE_EXHAUSTED' } }) });
      });
      const p = await open(blip.context, SIDE, 'side unread', { allow: /status of 429/ });
      await signIn(p);
      await followed(p);
      await says(p, FOLLOWING, 15000);
      outage = true;
      const said = new Set();
      let listenShown = false;
      // Two looks in a row that can't read it (the panel looks again soon after the first), and a moment more.
      for (let end = Date.now() + 25000; Date.now() < end; await wait(100)) {
        const s = await p.evaluate(() => ({ status: document.getElementById('meetStatus').textContent, listen: !document.getElementById('meetListen').hidden }));
        said.add(s.status);
        listenShown ||= s.listen;
        if (failed >= 2) end = Math.min(end, Date.now() + 1000);
      }
      outage = false;
      check(failed >= 2 && !listenShown && [...said].every((t) => t === FOLLOWING), `a read of the call’s doc that fails, twice in a row: the bar stays as it is, with no “ended” and no Start listening (${failed} reads failed; said: ${[...said].join(' | ')})`);
      const still = await says(p, FOLLOWING, 12000);
      check(still && await hidden(p, '#meetListen') && !(await hidden(p, '#meetStage')), 'a read of the call’s doc that fails: once it can be read again, the call is on as before');
      await blip.context.close();
    }
    {
      // The side panel opened anew while a call is on (Meet makes the panel's page afresh each time it is
      // opened), and its first read of the call's doc fails while the search answers. The panel has said
      // nothing about any call yet, and a read that fails says nothing either: the bar keeps the line it
      // opened with, with no "ended", no "no call" and no Start listening, and looks again soon. With the
      // call in the fragment (as an activity's side panel URL has it), and with no call known to it yet.
      call.drive.liveCalls = true;
      const READ = `/v1/documents/${call.workspaceId}?fields=title%2CrevisionId%2CnamedRanges%2Cbody(`; // findCalls()' read
      const busy = (route) => route.fulfill({ status: 429, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 429, message: 'Quota exceeded for quota metric \'Read requests\'.', status: 'RESOURCE_EXHAUSTED' } }) });
      for (const known of [true, false]) {
        const what = `a panel opened anew whose first read of the call’s doc fails${known ? '' : ', no call known to it yet'}`;
        const fresh = await newContext();
        let reads = 0;
        await fresh.context.route('https://docs.googleapis.com/**', (route) => {
          const req = route.request();
          if (req.method() !== 'GET' || !req.url().includes(READ)) return route.fallback();
          reads += 1;
          return reads === 1 ? busy(route) : route.fallback();
        });
        const p = await open(fresh.context, known ? `${SIDE}#${call.workspaceId}` : SIDE, what, { allow: /status of 429/ });
        await signIn(p);
        const said = new Set();
        let listenShown = false;
        // From sign-in to a moment after the next look, which can read the call.
        for (let end = Date.now() + 15000; Date.now() < end; await wait(100)) {
          const s = await p.evaluate(() => ({ status: document.getElementById('meetStatus').textContent, listen: !document.getElementById('meetListen').hidden }));
          said.add(s.status);
          listenShown ||= s.listen;
          if (reads >= 2) end = Math.min(end, Date.now() + 1000);
        }
        const lines = [...said];
        const steady = lines.every((t) => (known ? t === FOLLOWING : /^(Looking for your call…|Opening .+…)$/.test(t)));
        check(reads >= 2 && steady && !listenShown, `${what}: the bar keeps its line, with no “ended”, no “no call” and no Start listening (${reads} reads; said: ${lines.join(' | ')})`);
        const on = await yes(followed(p, 10000));
        check(on && await hidden(p, '#meetListen') && !(await hidden(p, '#meetStage')), `${what}: the next look finds the call on (${await status(p)})`);
        await fresh.context.close();
      }
      {
        // Every read failing (a longer outage): the line is kept for two looks at most, and Start listening
        // is in reach again at the third.
        const out = await newContext();
        let reads = 0;
        await out.context.route('https://docs.googleapis.com/**', (route) => {
          const req = route.request();
          if (req.method() !== 'GET' || !req.url().includes(READ)) return route.fallback();
          reads += 1;
          return busy(route);
        });
        const p = await open(out.context, `${SIDE}#${call.workspaceId}`, 'side reads keep failing', { allow: /status of 429/ });
        await signIn(p);
        let shownAt = 0; // the reads made by the time Start listening showed
        for (let end = Date.now() + 20000; Date.now() < end && !shownAt; await wait(100)) if (!(await hidden(p, '#meetListen'))) shownAt = reads;
        check(shownAt === 3, `a panel opened anew whose reads of the call’s doc keep failing: the line is kept for two looks at most, then Start listening is in reach (shown after ${shownAt || 'no'} failed reads: ${await status(p)})`);
        await out.context.close();
      }
    }
    {
      // A computer whose clock is five minutes fast. Google Drive's change times are by Google's clock,
      // and so is the Date header of its answer, which the page reads (Google's APIs let a page read it).
      call.drive.liveCalls = true;
      call.drive.clockAhead = 0; // Google's clock is right
      const fast = await newContext();
      const p = watch(await fast.context.newPage(), 'side clock fast');
      await p.clock.install({ time: new Date(Date.now() + 5 * 60000) });
      await p.goto(SIDE);
      await signIn(p);
      const found = await yes(followed(p, 40000));
      check(found && await hidden(p, '#meetListen'), `a computer clock five minutes fast: the call that is on still opens by itself (${await status(p)})`);
      const told = await p.evaluate(async (k) => {
        const { token } = JSON.parse(sessionStorage.getItem(k));
        const r = await fetch('https://www.googleapis.com/drive/v3/files?pageSize=1', { headers: { Authorization: `Bearer ${token}` } });
        return { date: r.headers.get('date'), mine: Date.now() };
      }, KEPT_KEY);
      const ahead = told.mine - Date.parse(told.date || '');
      check(ahead > 4 * 60000 && ahead < 6 * 60000, `a computer clock five minutes fast: the page reads Google’s time in the search’s Date header (${told.date}; the page’s clock is ${Math.round(ahead / 1000)} s ahead of it)`);
      await fast.context.close();
    }
    {
      // The computer's clock is off; Google's and the host's are right. Meet makes the side panel's page
      // afresh each time it is opened, so each time the panel sees the host's snapshot for the first time:
      // it ages it by Google's clock (the search's Date header), not by its own. Each case with the call in
      // the fragment, and with no call known to the panel yet.
      //  - Five minutes fast, and a host that writes once a minute (nobody is talking), last 40 seconds
      //    ago: the call is on at the panel's first look, with no "ended", no "no call", no Start listening.
      //  - Ten minutes slow, and a host that stopped five minutes ago without a word (its app quit), while
      //    Google Drive still lists the doc as just changed (someone still has the call open): not on.
      const READ = '?fields=title%2CrevisionId%2CnamedRanges%2Cbody('; // findCalls()' read of a call's doc
      for (const [minutes, lastWrite, on] of [[5, 40000, true], [-10, 5 * 60000, false]]) {
        for (const known of [true, false]) {
          const what = `a computer clock ${Math.abs(minutes)} minutes ${minutes > 0 ? 'fast' : 'slow'} and a host that ${on ? 'writes once a minute' : 'stopped five minutes ago'}${known ? '' : ', no call known to the panel yet'}`;
          const host = await hostCall();
          host.pub.now = () => Date.now() - lastWrite; // its last write, stamped by its own clock
          await host.pub.tick({ force: true });
          const off = await newContext({ drive: host.drive });
          let reads = 0;
          await off.context.route('https://docs.googleapis.com/**', (route) => {
            if (route.request().method() === 'GET' && route.request().url().includes(READ)) reads += 1;
            return route.fallback();
          });
          const p = watch(await off.context.newPage(), what);
          await p.clock.install({ time: new Date(Date.now() + minutes * 60000) });
          await p.goto(known ? `${SIDE}#${host.workspaceId}` : SIDE);
          await signIn(p);
          const bar = () => p.evaluate(() => ({ status: document.getElementById('meetStatus').textContent, listen: !document.getElementById('meetListen').hidden, hash: location.hash }));
          // What the first look's answer changes on the bar (a followed call that is on changes nothing).
          const answered = (s) => (on ? !known && s.hash === `#${host.workspaceId}` : s.listen);
          const said = new Set();
          let listenShown = false;
          // From sign-in until the first look's answer shows, or a moment after it (the next look is eight seconds on).
          for (let end = Date.now() + 10000; Date.now() < end; await wait(100)) {
            const s = await bar();
            said.add(s.status);
            listenShown ||= s.listen;
            if (answered(s)) break;
            if (reads >= 1) end = Math.min(end, Date.now() + 3000);
          }
          const looks = off.log.filter((l) => l.what === 'drive' && l.path === '/drive/v3/files' && l.search === 'workspace').length;
          const after = await bar();
          const lines = [...said];
          if (on) {
            const opened = known ? after.status === FOLLOWING : after.hash === `#${host.workspaceId}`;
            check(looks === 1 && reads === 1 && opened && !listenShown && !lines.some((t) => t === ENDED || t === NO_CALL), `${what}: the call is on at the panel’s first look (searches: ${looks}; said: ${lines.join(' | ')})`);
          } else {
            check(looks === 1 && after.listen && after.status === (known ? ENDED : NO_CALL) && after.hash === (known ? `#${host.workspaceId}` : ''), `${what}: the call is not shown as on, Start listening is there at the panel’s first look (searches: ${looks}; ${after.status})`);
          }
          await off.context.close();
        }
      }
    }
    {
      // A search that fails (Google busy, then the network gone for a moment):
      // said once, tried again, Start listening still there, and the panel still
      // finds the call when it starts.
      call.drive.liveCalls = false;
      const flaky = await newContext();
      let drop = 0;
      await flaky.context.route('https://www.googleapis.com/drive/**', (route) => {
        if (drop <= 0 || route.request().method() === 'OPTIONS') return route.fallback();
        drop -= 1;
        return route.abort();
      });
      const p = await open(flaky.context, SIDE, 'side search fails', { allow: /status of 503|net::ERR_FAILED/ });
      await signIn(p);
      await says(p, NO_CALL);
      call.drive.searchFails = 1;
      const BUSY = 'Couldn’t look for your call, trying again: The service is currently unavailable.';
      const busy = await says(p, BUSY, 12000);
      check(busy && !(await hidden(p, '#meetListen')) && !(await p.$eval('#followDialog', (x) => x.open)), `a search that fails: said, with Start listening still there and no link asked for (${await status(p)})`);
      check(await says(p, NO_CALL, 12000), `a search that fails: it looks again, and the line goes (${await status(p)})`);
      drop = 1;
      const GONE = 'Couldn’t look for your call, trying again: Google couldn’t be reached. Check your connection.';
      const gone = await says(p, GONE, 12000);
      check(gone && !(await hidden(p, '#meetListen')), `a search that never got to Google: said in plain words (${await status(p)})`);
      check(await says(p, NO_CALL, 12000), 'a search that never got to Google: it looks again');
      call.drive.liveCalls = true;
      check(await yes(followed(p)), 'a search that fails: the call still opens by itself when it starts');
      await flaky.context.close();
    }

    // 13. The desktop app's Meet pointer. Google Drive's search lists a doc made or shared a moment ago a
    // minute or two late (seen in a real call: about 1.5 to 2 minutes), and every call is a new doc, so a
    // panel that finds calls by name alone waited that long for each. The app (1.6.15) writes which call is
    // on into one doc of its own, shared once with the panel's account: the panel finds that doc by name
    // once (late too, that first time), keeps its id, and reads it by id from then on, which is never late.
    // Here Drive's search is two minutes late for every new doc, but where the test says Google caught up.
    {
      const drive = new FakeDrive();
      drive.searchLagMs = 120000;
      const host = drive.client(HOST.email);
      const pc = await newContext({ drive });
      const searches = (kind) => pc.log.filter((l) => l.what === 'drive' && l.search === kind);
      const keptPointers = async () => JSON.parse((await p.evaluate(() => localStorage.getItem('sawMeetPointers'))) || '{}');
      const pointing = (made, state = 'live') => ({ workspaceId: made.workspaceId, notesId: made.notesId, title: made.title, startedAt: Date.now(), state });
      // The browser's own note of the 404 a deleted pointer brings (the last check here) is expected.
      const p = watch(await pc.context.newPage(), 'side pointer', /status of 404/);
      await p.clock.install(); // the minutes after a press go by in a moment
      await p.goto(SIDE);
      await signIn(p);
      check(await says(p, NO_CALL), `pointer: signed in with no call on and nothing pressed, the usual line (${await status(p)})`);
      check(searches('pointer').length >= 1, 'pointer: while it knows none, the panel asks Drive for the app’s Meet pointer by its name');
      // The first time. Start listening; the app makes its pointer and shares it with this account, then the
      // call's two docs, shares them, writes the call's first snapshot and points at the call.
      const win = await opened(pc.context, () => p.click('#meetListen'), 'listen window, pointer');
      const pointerId = await createPointer(host, HOST.email);
      await sharePointer(host, pointerId, GUEST.email);
      const first = await newCall(drive, 'Call notes · the first call');
      await first.pub.tick({ force: true });
      await writePointer(host, pointerId, { owner: HOST.email, call: pointing(first) });
      check(await says(p, STARTING), `pointer, the first time: the press’s own line for its minute (${await status(p)})`);
      await p.clock.fastForward(61000);
      const waits = await says(p, FIRST_WAIT, 15000);
      check(waits && !(await hidden(p, '#meetListen')) && (await p.evaluate(() => location.hash)) === '', `pointer, the first time: Drive lists neither the pointer nor the call yet, and the panel says it is waiting and why, not that no call is on (${await status(p)})`);
      check(!pc.log.some((l) => l.listed?.length), `pointer, the first time: Drive’s searches have listed nothing (${searches('workspace').length} for calls, ${searches('pointer').length} for pointers)`);
      await shot(p, 'meet-side-first-wait-360');
      await p.clock.fastForward(4 * 60000); // five minutes after the press
      check(await says(p, NO_CALL, 15000), `pointer, the first time: five minutes after the press, the usual line again (${await status(p)})`);
      // Google has caught up: Drive lists the pointer and the call. The panel keeps the pointer's id and opens the call.
      drive.searchLagMs = 0;
      const one = await yes(p.waitForFunction((id) => location.hash === `#${id}`, first.workspaceId, { timeout: 20000 }));
      check(one && same(await keptPointers(), { [GUEST.email]: [pointerId] }), `pointer: once Drive lists it, its id is kept for this account, and the call opens (${JSON.stringify(await keptPointers())})`);
      await followed(p);
      check(win.isClosed() || await yes(win.waitForEvent('close', { timeout: 10000 })), 'pointer: and the Start listening window is closed');
      // From here on Drive is two minutes late again, for every new doc. Stop, then Start: the app ends the
      // first call (its last snapshot and the pointer say so), makes the next one's docs and points at it.
      drive.searchLagMs = 120000;
      first.state = 'ended';
      await first.pub.tick({ force: true });
      await writePointer(host, pointerId, { owner: HOST.email, call: pointing(first, 'ended') });
      const second = await newCall(drive, 'Call notes · the second call');
      await second.pub.tick({ force: true });
      const looked = searches('workspace').length;
      const t0 = Date.now();
      await writePointer(host, pointerId, { owner: HOST.email, call: pointing(second) });
      const two = await yes(p.waitForFunction((id) => location.hash === `#${id}`, second.workspaceId, { timeout: 25000 }));
      const looks = searches('workspace').length - looked;
      check(two && looks <= 2, `pointer: the next call opens at the panel’s next look or the one after (${two ? `${looks} looks, ${Date.now() - t0} ms` : 'never'})`);
      check(!pc.log.some((l) => l.listed?.includes(second.workspaceId) || l.listed?.includes(second.notesId)), 'pointer: Drive’s search had not listed that call: the pointer opened it');
      await followed(p);
      check(await says(p, FOLLOWING) && await hidden(p, '#meetListen'), `pointer: the call is followed, Start listening gives way (${await status(p)})`);
      // The app stops it. With a pointer known, the lines are the usual ones, a press's own minute too.
      second.state = 'ended';
      await second.pub.tick({ force: true });
      await writePointer(host, pointerId, { owner: HOST.email, call: pointing(second, 'ended') });
      check(await says(p, ENDED, 20000) && !(await hidden(p, '#meetListen')), `pointer: the call the pointer says has ended is not on (${await status(p)})`);
      const win2 = await opened(pc.context, () => p.click('#meetListen'), 'listen window, pointer again');
      await p.clock.fastForward(61000);
      const usual = await says(p, ENDED, 15000);
      const lines = await p.evaluate(() => document.getElementById('meetStatus').textContent);
      check(usual && lines !== FIRST_WAIT, `pointer: pressed again with a pointer known, after the press’s minute the usual line, not the first time’s (${lines})`);
      await win2.close();
      // The panel only reads the pointer: it never writes it, and asks Drive nothing but its searches.
      check(!pc.log.some((l) => (l.what === 'docs' && l.method !== 'GET' && l.path.includes(pointerId)) || (l.what === 'drive' && (l.method !== 'GET' || !l.search))), 'pointer: the panel never writes the pointer, and only searches Drive');
      // Gone (deleted; Google answers 404): its id is forgotten, and the panel asks Drive for one by name again.
      const asked = searches('pointer').length;
      drive.docs.delete(pointerId);
      const forgot = await until(async () => !((await keptPointers())[GUEST.email] || []).includes(pointerId), 25000);
      const again = await until(() => searches('pointer').length > asked, 25000);
      check(forgot && again, `pointer: one Google says is gone is forgotten (${JSON.stringify(await keptPointers())}), and looked for by name again (${searches('pointer').length - asked} searches)`);
      await pc.context.close();
    }

    const blocked = logs.flat().filter((l) => l.what === 'blocked').map((l) => l.url);
    check(!blocked.length, `nothing else is fetched from the internet (${blocked.join(', ') || 'none'})`);
    const revoked = logs.flat().filter((l) => l.what === 'revoke').length;
    check(revoked === 0, `no page ever sent a token to Google’s revoke address (${revoked})`);
  } finally {
    clearInterval(beat);
    await browser.close();
    server.close();
    for (const m of meets) m.close();
  }

  check(errors.length === 0, `no page errors${errors.length ? `:\n  ${errors.join('\n  ')}` : ''}`);
  console.log(`\nScreenshots: ${OUT}`);
  if (failures.length) {
    console.log(`\n${failures.length} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll Google Meet add-on checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
