// The Google Meet add-on (dist-web/meet/side-panel.html and main-stage.html),
// end to end, against stand-ins for Google and for Google Meet.
//
//   node test/web/meet.mjs [screenshotDir]      (part of npm run test:web)
//
// Builds the site with scripts/build-web.mjs (the OAuth client ID set to one of
// project 1021267606448, so the project number comes from it) and serves it as
// run-web.mjs does, with the same fake Google (sign-in, userinfo, Docs API over
// the in-memory docs) and the same host's call. Meet's add-ons SDK
// (https://www.gstatic.com/meetjs/addons/1.2.0/meet.addons.js) is routed to a
// stand-in exposing the same functions, which records each call and answers
// getMeetingInfo() with a fixed meeting. Meet appends ?meet_sdk=… to the pages;
// so does the test.
//
// Checks: the session is created with the project number, the side panel asks
// for the call's Google Doc link and follows it at 360px wide (phone layout,
// no horizontal scroll), the link is remembered for the meeting, "Show the map
// to everyone" calls startActivity with the main stage and side panel URLs
// carrying the doc id, and the main stage shows the map large, from the URL's
// fragment or from the activity's additionalData. Fails on any page error.

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { docUrl } from '../../extension/lib/gdocs.js';
import { build, serve, hostCall, installGoogle, PREFIX, GUEST } from './run-web.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'screenshots-tmp', 'web'));
const PROJECT = '1021267606448';
const CLIENT_ID = `${PROJECT}-meettest.apps.googleusercontent.com`;
const SDK_URL = 'https://www.gstatic.com/meetjs/addons/1.2.0/meet.addons.js';
const MEETING = { meetingId: 'spaces/meetTest123', meetingCode: 'abc-defg-hij' };
const MEET_SDK_PARAM = 'meet_sdk=eyJ0ZXN0Ijp0cnVlfQ';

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
  const browser = await chromium.launch();
  const errors = [];
  const failures = [];
  const check = (ok, what) => { if (!ok) failures.push(what); console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
  const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const text = (page, sel) => page.$eval(sel, (e) => e.textContent);
  const meetCalls = (page) => page.evaluate(() => window.__meetCalls || null);

  async function newContext({ width, height }) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    const log = [];
    await installGoogle(context, call.drive, log);
    await context.route(`${SDK_URL}**`, (route) => {
      log.push({ what: 'meet-sdk' });
      return route.fulfill({ status: 200, headers: { 'content-type': 'text/javascript' }, body: FAKE_SDK });
    });
    await context.addInitScript((u) => { window.__fakeGoogleUser = u; }, GUEST);
    return { context, log };
  }
  async function open(context, url, tag, init = null) {
    const page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${tag}] ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`[${tag}] ${e.message}`));
    if (init) await page.addInitScript(init.fn, init.arg);
    await page.goto(url);
    return page;
  }
  const signIn = async (page) => {
    await page.waitForSelector('#signInDialog[open]', { timeout: 10000 });
    await page.click('#signInGo');
    await page.waitForSelector('#signInDialog', { state: 'hidden', timeout: 10000 });
  };
  const followed = async (page) => {
    await page.waitForFunction(() => document.getElementById('followWho')?.textContent.includes('Priya'), null, { timeout: 15000 });
  };
  const VS = 'Resolve Damage Claim';

  try {
    // 1. The side panel, ~360px wide: no call linked yet.
    const { context, log } = await newContext({ width: 360, height: 720 });
    const side = await open(context, `${site}meet/side-panel.html?${MEET_SDK_PARAM}`, 'side 360');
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
    await side.evaluate(() => document.fonts.ready);
    await shot(side, 'meet-side-signin-360');
    // Signed in with no call on: it waits, and asks for nothing.
    call.drive.liveCalls = false;
    await signIn(side);
    await side.waitForFunction(() => /Not listening to this call yet/.test(document.getElementById('meetStatus')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
    check(/Not listening to this call yet \(.+@/.test(await text(side, '#meetStatus')), `side panel: signed in with no call on, it says so (${await text(side, '#meetStatus')})`);
    const listen = await side.$eval('#meetListen', (a) => ({ hidden: a.hidden, href: a.getAttribute('href'), text: a.textContent }));
    check(!listen.hidden && listen.href === 'smileandwave://listen' && listen.text === 'Start listening', `side panel: Start listening opens the desktop app (${JSON.stringify(listen)})`);
    check(!(await side.$eval('#followDialog', (d) => d.open)), 'side panel: no link is asked for');
    await shot(side, 'meet-side-waiting-360');
    // The host's call starts: it opens by itself.
    call.drive.liveCalls = true;
    await followed(side);
    check(await side.$eval('#meetListen', (el) => el.hidden), 'side panel: once the call is on, Start listening is gone');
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
    await shot(side, 'meet-side-following-360');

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
    check(/main stage/.test(await text(side, '#meetStatus')), `side panel: says the map is on the main stage (${await text(side, '#meetStatus')})`);
    await side.close();

    // 3. The side panel opened again in the same meeting: it follows the linked call by itself.
    const again = await open(context, `${site}meet/side-panel.html?${MEET_SDK_PARAM}`, 'side again');
    await signIn(again);
    const back = await again.waitForFunction(() => document.getElementById('followWho')?.textContent.includes('Priya'), null, { timeout: 15000 }).then(() => true, () => false);
    check(back, 'side panel again: the call linked in this meeting is followed without asking');
    check(!(await again.$eval('#followDialog', (d) => d.open)), 'side panel again: no link dialog');
    await again.close();

    // 3b. Opened on a call linked earlier (here by its notes doc): the call that is on now takes over.
    const stale = await open(context, `${site}meet/side-panel.html?${MEET_SDK_PARAM}#${call.notesId}`, 'side stale');
    await signIn(stale);
    const took = await stale.waitForFunction((id) => location.hash === `#${id}`, call.workspaceId, { timeout: 15000 }).then(() => true, () => false);
    check(took, `side panel: the live call replaces one linked earlier (${new URL(stale.url()).hash})`);
    await followed(stale);
    await stale.close();

    // 4. The main stage, from startActivity's URL, wide.
    const stageCtx = await newContext({ width: 1280, height: 720 });
    const stage = await open(stageCtx.context, `${s.mainStageUrl.replace('#', `?${MEET_SDK_PARAM}#`)}`, 'stage');
    await stage.waitForFunction(() => (window.__meetCalls?.mainStage || 0) > 0, null, { timeout: 10000 }).catch(() => {});
    c = await meetCalls(stage);
    check(c?.sessions[0]?.cloudProjectNumber === PROJECT && c.mainStage === 1 && c.sidePanel === 0, 'main stage: createAddonSession with the project number, then createMainStageClient()');
    await signIn(stage);
    await followed(stage);
    await stage.waitForFunction((vs) => document.getElementById('view')?.textContent.includes(vs), VS, { timeout: 10000 }).catch(() => {});
    check((await text(stage, '#view')).includes(VS), `main stage: the map shows “${VS}”`);
    const box = await stage.evaluate(() => ({ call: getComputedStyle(document.getElementById('call')).display, view: Math.round(document.getElementById('view').getBoundingClientRect().width), bar: !!document.getElementById('meetBar') }));
    check(box.call === 'none' && box.view >= 900, `main stage: the map is large, the call column hidden (map ${box.view}px wide, call ${box.call})`);
    check(!box.bar, 'main stage: no side-panel controls');
    await stage.evaluate(() => document.fonts.ready);
    await shot(stage, 'meet-stage-1280');
    await stageCtx.context.close();

    // 5. The main stage without the fragment: the doc id from the activity's additionalData.
    const st2 = await newContext({ width: 1000, height: 600 });
    const stage2 = await open(st2.context, `${site}meet/main-stage.html?${MEET_SDK_PARAM}`, 'stage data', {
      fn: (d) => { window.__meetStartingState = { additionalData: JSON.stringify({ v: 1, doc: d }) }; },
      arg: call.notesId,
    });
    await signIn(stage2);
    const ok2 = await stage2.waitForFunction(() => document.getElementById('followWho')?.textContent.includes('Priya'), null, { timeout: 15000 }).then(() => true, () => false);
    check(ok2 && new URL(stage2.url()).hash === `#${call.notesId}`, 'main stage: follows the call from the activity’s starting state');
    await st2.context.close();

    const blocked = log.filter((l) => l.what === 'blocked').map((l) => l.url);
    check(!blocked.length, `nothing else is fetched from the internet (${blocked.join(', ') || 'none'})`);
    await context.close();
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
  console.log('\nAll Google Meet add-on checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
