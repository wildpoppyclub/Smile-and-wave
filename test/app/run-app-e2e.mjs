// PROVE COPY: THROWAWAY, NOT THE REPO'S TEST (see make-prove.mjs in the e2e engineer's scratch).
// End-to-end test for the desktop app: launches the real Electron app with a
// fake audio input (standing in for BlackHole / VB-CABLE) that plays speech,
// points the AI and voice APIs at the local mock services, and checks the
// whole loop plus the captions window, pause/stop, exports and settings, and
// the Start listening links of the Google Meet add-on (handed to the running
// app by a second copy of it or as macOS's open-url event, and at a cold start)
// with the Google Meet pointer, the doc that tells the add-on which call is on.
//
//   npm run test:app            (Linux needs a display: xvfb-run -a npm run test:app)
//   SHOTS=dir npm run test:app  (also save screenshots)
//   SAW_APP_BIN=dist-app/linux-unpacked/smile-and-wave npm run test:app
//                               (test a packaged build instead of the source tree)
//   WIZARD_SHOTS=dir npm run test:app
//                               (also save a screenshot of each setup wizard screen)

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSpeechWav } from '../e2e/helpers.mjs';
import { KEYS, startMockServer, U1 } from '../e2e/mock-server.mjs';
import { buildListenLink, LISTEN_LINK } from '../../extension/lib/listen-link.js';
import { POINTER_TITLE, readPointer } from '../../extension/lib/meet-pointer.js';
import { readWorkspace } from '../../extension/lib/workspace-share.js';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright');
const electronPath = require('electron');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
const WIZARD_SHOTS = process.env.WIZARD_SHOTS ? path.resolve(process.env.WIZARD_SHOTS) : null;
// The speaker the call app is set to, as the wizard names it on each system (no installer here).
const CABLE_SPEAKER = { darwin: 'BlackHole 2ch', win32: 'CABLE Input' }[process.platform] || 'Virtual_Cable';

// A page screenshot leaves out the window buttons, which the native frame draws over the
// title bar, so docs shots of a whole window are cut from a grab of the (virtual) display.
async function windowShot(app, title, file) {
  const { bounds, scale } = await app.evaluate(({ BrowserWindow, screen }, t) => ({
    bounds: BrowserWindow.getAllWindows().find((w) => w.getTitle() === t).getBounds(),
    scale: screen.getPrimaryDisplay().scaleFactor,
  }), title);
  const px = (n) => Math.round(n * scale);
  const grab = `${file}.screen.png`;
  execFileSync('import', ['-window', 'root', grab]);
  execFileSync('convert', [grab, '-crop', `${px(bounds.width)}x${px(bounds.height)}+${px(bounds.x)}+${px(bounds.y)}`, '+repage', file]);
  rmSync(grab);
}
const tmp = mkdtempSync(path.join(os.tmpdir(), 'saw-app-e2e-'));
const HOSTS = ['api.anthropic.com', 'api.deepgram.com', 'api.elevenlabs.io', 'accounts.google.com', 'oauth2.googleapis.com', 'docs.googleapis.com', 'www.googleapis.com'];
const MIC_LINE = /\d\d:\d\d {2}You {2}Are you guys completely incompetent\?/; // your own microphone, as said
const FIRST_POLITE = "I've mentioned three times now that the invoice is wrong";
// Start listening links (smileandwave://listen?as=<Google account>&m=<meeting>), as the Google Meet add-on opens them.
const OWNER = 'sam@example.com'; // the Google account the app connects as: it writes the calls
const MEET_ACCOUNT = 'sam.meet@example.org'; // another account of the same person, the one Google Meet uses: answered Share
const STRANGER = 'eve@example.net'; // an account nobody here approves: answered Don't share
const HOME_ACCOUNT = 'sam.home@example.org'; // a third account of the same person: Share is chosen only after its call was stopped, and Google later refuses it a call
const OTHER_OWNER = 'sam.private@gmail.com'; // another Google account the app is connected as near the end: public mail, with calls of its own
const MEET_CODE = 'abc-defg-hij';
const CABLE_INPUT = 'Fake Audio Input 1'; // the fake input that stands in for the virtual cable
const LINK_STARTED = 'Listening: started by a Start listening link.';
const LINK_RESUMED = 'Listening again: a Start listening link resumed this call.';
// What the main window says when a link's account needs the question but another account's is open.
const NOT_ASKED_OPEN = "Smile & Wave did not ask about this link's account: another question is open. Answer that one first (Share only if that account is yours), then press Start listening in Meet again.";
const SHARED_WITH = "Each call's docs are also shared with:"; // the Google Meet add-on row, while calls are shared

// PROVE COPY (throwaway): each check added for 1.6.15 runs softly.
const softResults = [];
async function soft(what, fn) {
  try {
    const v = await fn();
    softResults.push([what, 'passed']);
    console.log(`      soft check passed: ${what}`);
    return v;
  } catch (e) {
    softResults.push([what, 'FAILED']);
    console.log(`      soft check FAILED (caught): ${what} :: ${String(e.message).replace(/\s+/g, ' ').slice(0, 260)}`);
    return undefined;
  }
}

let step = 0;
function log(msg) {
  step += 1;
  console.log(`  ${String(step).padStart(2)}. ${msg}`);
}

async function waitFor(fn, { timeout = 15000, interval = 100, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

async function windowByPath(app, suffix) {
  return waitFor(() => app.windows().find((w) => w.url().endsWith(suffix)), { what: `window ${suffix}` });
}

// The setup wizard shows one screen at a time: wait for this one, and check it is the only one.
async function onScreen(page, name) {
  await page.locator(`#wizard .wz-screen[data-screen="${name}"]`).waitFor({ state: 'visible', timeout: 10000 });
  const shown = await page.locator('#wizard .wz-screen').evaluateAll((els) => els.filter((e) => !e.hidden).map((e) => e.dataset.screen));
  assert.deepEqual(shown, [name], 'one wizard screen at a time');
}

let shotCount = 0;
async function wizardShot(page, name) {
  if (!WIZARD_SHOTS) return;
  mkdirSync(WIZARD_SHOTS, { recursive: true });
  await new Promise((r) => setTimeout(r, 250)); // let the screen's picture settle
  shotCount += 1;
  await page.screenshot({ path: path.join(WIZARD_SHOTS, `e2e-${String(shotCount).padStart(2, '0')}-${name}.png`) });
}

const prefsOf = (page) => page.evaluate(async () => (await chrome.storage.local.get('appDevices')).appDevices || {});
const settingsOf = (page) => page.evaluate(async () => (await chrome.storage.local.get('settings')).settings || {});
// Settings changed as the Settings window saves them: every window hears the change.
const setSettings = (page, patch) => page.evaluate(async (p) => {
  const { settings: now } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...now, ...p } });
}, patch);
const noticeOf = (page) => page.locator('#noticeBox').textContent();

// From here on, note each time setup opens over the main window (the screen it opens at); setupShown
// takes the list. Setup that opens by itself covers the call, as it did in the recording of 10 Dec 2026.
const watchSetup = (page) => page.evaluate(() => {
  const wizard = document.getElementById('wizard');
  window.__sawSetup = [];
  new MutationObserver(() => {
    if (!wizard.hidden) window.__sawSetup.push([...wizard.querySelectorAll('.wz-screen')].find((s) => !s.hidden)?.dataset.screen || '?');
  }).observe(wizard, { attributes: true, attributeFilter: ['hidden'] });
});
const setupShown = (page) => page.evaluate(() => window.__sawSetup);

// The organisation domains a map or AI notes request was given: the <org_domains> block its user
// message starts with (speech recognition mishears names; these say how the organisations spell
// theirs), or null when it was given none.
function orgDomainsOf(request) {
  const m = String(request.body.messages?.[0]?.content || '').match(/^<org_domains>\n[^\n]*: ([^\n]*)\n<\/org_domains>\n\n/);
  return m ? m[1].split(', ') : null;
}

// The Google Meet add-on row of the main window: what it says above its list, and whether it is green.
const meetRow = async (page) => ({
  says: await page.locator('#connMeetState').textContent(),
  green: await page.locator('#connMeet').evaluate((row) => row.classList.contains('ok')),
});

// The three things a link from an account of your own turns on, as they are saved.
async function linkSettings(page) {
  const { liveNotesWorkspace, enterpriseMap } = await settingsOf(page);
  return { liveNotes: (await prefsOf(page)).liveNotes, workspace: liveNotesWorkspace, map: enterpriseMap };
}

// What the main process tells the main window about each Start listening link. It sends every
// request three times with one number (at once, after 1.5 s and after 4 s); this hears them
// beside the app's own listener.
const hearLinks = (page) => page.evaluate(() => {
  window.__sawLinks = [];
  sawApp.onCommand((cmd) => {
    if (cmd?.type === 'listen') window.__sawLinks.push({ ...cmd, heardAt: Date.now() });
  });
});
const linksHeard = (page) => page.evaluate(() => window.__sawLinks);

/** The requests numbered above `after`, each once, as the main window was sent them. */
async function requestsAfter(page, after) {
  const byId = new Map();
  for (const { type, heardAt, ...request } of await linksHeard(page)) {
    if (request.id > after) byId.set(request.id, request);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

// Every "Share your calls with …?" question the main process raised in this run of the app. With a
// test profile and SAW_MEET_CONFIRM set, it notes each question and answers it without a dialog.
const askedBy = (app) => app.evaluate(() => globalThis.__sawMeetAsked || []);

// Outside tests the question is a system dialog. A native dialog can't be pressed from here, so
// Electron's message box is replaced by one that notes what the app asks, and on which window,
// and waits for an answer (the number of the button). What leads to it and what follows is the app's own.
const holdQuestions = (app) => app.evaluate(({ dialog }) => {
  globalThis.__sawQuestions = [];
  dialog.showMessageBox = (win, options) => new Promise((resolve) => {
    globalThis.__sawQuestions.push({ on: win.webContents.getURL(), options, answer: (response) => resolve({ response }) });
  });
});
const questionsBy = (app) => app.evaluate(() => (globalThis.__sawQuestions || []).map(({ on, options }) => ({ on, options })));
const answerQuestion = (app, button) => app.evaluate((_, response) => globalThis.__sawQuestions.at(-1).answer(response), button);

// macOS hands a link to the app as an open-url event, not as an argument. No Mac runs this test,
// so the app's handler for that event is given the link by hand. Returns whether the app took it.
const openUrlEvent = (app, url) => app.evaluate(({ app: a }, link) => {
  let taken = false;
  a.emit('open-url', { preventDefault: () => { taken = true; } }, link);
  return taken;
}, url);

// The main window as the main process has it: 'hide' it (what closing it to the tray does), or ask whether it is 'shown'.
const mainWindow = (app, what) => app.evaluate(({ BrowserWindow }, w) => {
  const win = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith('/app/renderer/index.html'));
  return w === 'hide' ? win.hide() : win.isVisible();
}, what);

async function hideMain(app) {
  await mainWindow(app, 'hide');
  await waitFor(async () => !(await mainWindow(app, 'shown')), { what: 'the main window to be hidden' });
}

// From here on, note each time the main process brings the main window up without taking the
// keyboard (showInactive) or to the front (show, then focus). A virtual display has no window
// manager to ask which window is in front, so the app's own calls are what is checked.
// frontCalls takes what was noted since the last look.
const watchFront = (app) => app.evaluate(({ BrowserWindow }) => {
  const win = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith('/app/renderer/index.html'));
  globalThis.__sawFront = [];
  for (const name of ['showInactive', 'show', 'focus']) {
    const real = win[name];
    win[name] = function noted(...args) {
      globalThis.__sawFront.push(name);
      return real.apply(this, args);
    };
  }
});
const frontCalls = (app) => app.evaluate(() => globalThis.__sawFront.splice(0));

async function stopCall(page, { doc = false } = {}) {
  await page.locator('#stopBtn').click();
  await page.locator('#statusText', { hasText: 'Ready' }).waitFor({ timeout: 10000 });
  // A call that went into a Google Doc: its last lines are written before the next thing happens.
  if (doc) await page.locator('#docText', { hasText: 'Saved in Google Docs' }).waitFor({ timeout: 40000 });
}

async function main() {
  console.log('Smile & Wave desktop app end-to-end test');
  mkdirSync(path.join(tmp, 'fixtures'), { recursive: true });
  mkdirSync(path.join(tmp, 'saved'), { recursive: true });
  const wav = path.join(tmp, 'fixtures', 'speech.wav');
  writeSpeechWav(wav);
  writeFileSync(path.join(tmp, 'fixtures', 'call.html'), '<!doctype html><title>unused</title>');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem'),
    '-subj', '/CN=smile-and-wave-test', '-addext', `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(',')}`,
  ], { stdio: 'ignore' });
  const mock = await startMockServer({
    cert: readFileSync(path.join(tmp, 'cert.pem')),
    key: readFileSync(path.join(tmp, 'key.pem')),
    fixturesDir: path.join(tmp, 'fixtures'),
  });
  log(`mock services on 127.0.0.1:${mock.port}`);

  const packaged = process.env.SAW_APP_BIN ? path.resolve(process.env.SAW_APP_BIN) : null;
  if (packaged) log(`testing the packaged app: ${path.relative(root, packaged)}`);
  let launchEnv = {}; // the environment of the copy that is running
  // With a link: the app is not running and is started for it, the way the operating system
  // starts the installed app ("--", then the link).
  const launchApp = (env = {}, link = '') => {
    launchEnv = { ...process.env, SAW_USER_DATA: path.join(tmp, 'userdata'), SAW_SAVE_DIR: path.join(tmp, 'saved'), SAW_CHROME_HAS_EXTENSION: '1', SAW_NO_LINK: '1', ...env };
    return _electron.launch({
      executablePath: packaged || electronPath,
      args: [
        ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), // containers run as root
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        `--use-file-for-fake-audio-capture=${wav}`,
        `--host-resolver-rules=${HOSTS.map((h) => `MAP ${h} 127.0.0.1:${mock.port}`).join(', ')}`,
        '--no-proxy-server', // talk to the local mocks directly, not through a system proxy
        '--ignore-certificate-errors',
        '--autoplay-policy=no-user-gesture-required',
        ...(SHOTS ? ['--force-device-scale-factor=2'] : []), // sharp screenshots for the docs
        ...(packaged ? [] : [root]),
        ...(link ? ['--', link] : []),
      ],
      env: launchEnv,
      timeout: 30000,
    });
  };
  // A link opened while the app is running: the operating system starts a second copy (same
  // program, same environment, same profile) with the link as its argument. That copy hands its
  // arguments to the running one and exits by itself. 1.6.14 registers the link with "--"
  // before it ("…\Smile & Wave.exe" -- "%1"); 1.6.13 had none.
  const copies = new Set();
  const openLink = (link, { dashes = true } = {}) => new Promise((resolve, reject) => {
    const copy = spawn(packaged || electronPath, [
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []), // as Playwright starts the first copy on Linux
      ...(packaged ? [] : [root]),
      ...(dashes ? ['--'] : []),
      link,
    ], { env: launchEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    copies.add(copy);
    let said = '';
    for (const out of [copy.stdout, copy.stderr]) out.on('data', (d) => { said = (said + d).slice(-2000); });
    const timer = setTimeout(() => copy.kill('SIGKILL'), 20000); // it stayed open, as an app of its own
    copy.on('error', reject);
    copy.on('exit', (code, signal) => {
      clearTimeout(timer);
      copies.delete(copy);
      if (code === 0) resolve();
      else reject(new Error(`The second copy did not hand over ${link} and exit by itself (exit code ${code}, signal ${signal}):\n${said}`));
    });
  });
  const pageErrors = [];
  const consoleLines = [];
  const watch = (w) => {
    w.on('response', (r) => {
      if (r.status() >= 400) consoleLines.push(`[http ${r.status()}] ${r.request().method()} ${r.url()}`);
    });
    w.on('pageerror', (e) => pageErrors.push(`${w.url()}: ${e.message}`));
    w.on('console', (m) => consoleLines.push(`[${m.type()}] ${w.url().split('/').pop()}: ${m.text()}`));
  };
  const watchApp = (a) => {
    for (const w of a.windows()) watch(w);
    a.on('window', watch);
    a.on('console', (m) => consoleLines.push(`[${m.type()}] main process: ${m.text()}`));
    return a;
  };

  // A call is one stream to Deepgram (the call, told apart by speaker) and, when it comes in
  // through the cable, a second one for your own microphone. With a microphone as the input
  // (the test that says your own words back) there is no second stream.
  const streamsOpened = () => ({
    calls: mock.log.listen.filter((c) => c.url.searchParams.get('diarize') === 'true').length,
    mics: mock.log.listen.filter((c) => !c.url.searchParams.has('diarize')).length,
  });

  /** One call more than `before` is on, and it listens to the cable. */
  async function listeningOnCable(page, before) {
    await page.locator('#statusText', { hasText: 'Listening' }).waitFor({ timeout: 20000 });
    await waitFor(() => streamsOpened().mics === before.mics + 1, { what: 'your microphone to be written down beside the call (the call is on the cable)' });
    assert.deepEqual(streamsOpened(), { calls: before.calls + 1, mics: before.mics + 1 }, 'one call was started');
    assert.equal(await page.locator('#inputDevice option:checked').textContent(), CABLE_INPUT);
  }

  /** The two Google Docs of a call made after `known` was noted: the call notes, and the workspace doc beside them. */
  async function callDocs(known) {
    const fresh = () => [...mock.google.docs.values()].filter((d) => !known.has(d.documentId));
    const notes = await waitFor(() => fresh().find((d) => d.title.startsWith('Call notes ·') && !d.title.endsWith('· Smile & Wave workspace')), { what: "the call's Google Doc" });
    const workspace = await waitFor(() => fresh().find((d) => d.title === `${notes.title} · Smile & Wave workspace`), { what: "the call's workspace doc" });
    return { notes, workspace };
  }

  // Both docs of a call went to the account as an editor: one permission request each, the call
  // notes first, and each told Google to send no email (left out, Drive sends one). The workspace
  // doc was shared once it said which call it is: the Google Meet add-on finds calls by it.
  async function sharedQuietly({ notes, workspace }, account) {
    await waitFor(() => notes.roleOf(account) === 'writer' && workspace.roleOf(account) === 'writer', { timeout: 20000, what: `the call's two docs to be shared with ${account}` });
    const sent = mock.log.docsCalls;
    const requests = sent.filter((c) => c.op === 'share' && c.to === account && [notes.documentId, workspace.documentId].includes(c.id));
    assert.deepEqual(
      requests.map((c) => [c.id, c.email, c.role, c.sendNotificationEmail]),
      [[notes.documentId, OWNER, 'writer', 'false'], [workspace.documentId, OWNER, 'writer', 'false']],
      'one permission request per doc, the call notes first, each with sendNotificationEmail=false',
    );
    const published = sent.findIndex((c) => c.op === 'batchUpdate' && c.id === workspace.documentId && c.kinds.includes('replaceNamedRangeContent'));
    assert.ok(published >= 0 && published < sent.indexOf(requests[0]), 'shared once the workspace doc held its first snapshot of the call');
    const { snapshot } = readWorkspace(workspace.toJSON());
    assert.ok(snapshot.at > 0);
    assert.deepEqual([snapshot.doc.id, snapshot.call.host], [notes.documentId, CABLE_INPUT], 'the workspace doc names the call notes, and the call was heard on the cable');
  }

  // The Google Meet pointer (extension/lib/meet-pointer.js): one doc per Google account the app is
  // connected as, saying which call is on, which the add-on reads by its id (Drive's search lists a
  // new call's docs a minute or two late). pointerWrites: what each write left in a pointer, in
  // order, with the place of that write in mock.log.docsCalls.
  const pointersOf = (owner) => [...mock.google.docs.values()].filter((d) => d.title === POINTER_TITLE && d.owner === owner);
  const pointerSays = (pointer) => readPointer(pointer.toJSON());
  const pointerWrites = [];
  mock.google.onWrite = (doc) => {
    if (doc.title === POINTER_TITLE) pointerWrites.push({ id: doc.documentId, said: readPointer(doc.toJSON()), at: mock.log.docsCalls.length - 1 });
  };
  /** The states a pointer was written with for one call, in order. */
  const statesWritten = (pointer, { workspace }) => pointerWrites
    .filter((w) => w.id === pointer.documentId && w.said?.call?.workspaceId === workspace.documentId)
    .map((w) => w.said.call.state);
  /** Where the first write that named the call stands in mock.log.docsCalls. */
  const namedAt = (pointer, { workspace }) => pointerWrites.find((w) => w.id === pointer.documentId && w.said?.call?.workspaceId === workspace.documentId)?.at ?? -1;

  /** The one pointer of an account, once it is made. */
  async function pointerOf(owner) {
    const [pointer, ...more] = await waitFor(() => pointersOf(owner).length > 0 && pointersOf(owner), { what: `the Google Meet pointer of ${owner}` });
    assert.deepEqual(more, [], `one Google Meet pointer for ${owner}`);
    return pointer;
  }

  /** The pointer comes to say that this call is in `state`: its workspace doc, its call notes, their title, when it started. */
  async function pointsAt(pointer, { notes, workspace }, state) {
    const said = await waitFor(() => {
      const p = pointerSays(pointer);
      return p?.call?.workspaceId === workspace.documentId && p.call.state === state && p;
    }, { timeout: 20000, what: `the Google Meet pointer to say that the call is ${state}` });
    const { startedAt } = readWorkspace(workspace.toJSON()).snapshot.call;
    assert.deepEqual(said.call, { workspaceId: workspace.documentId, notesId: notes.documentId, title: notes.title, startedAt, state });
    assert.ok(startedAt > 0);
    assert.equal(said.owner, pointer.owner, 'written as the account it belongs to');
    return said;
  }
  let pointer = null; // the pointer of OWNER, once it is made

  let app = watchApp(await launchApp({ SAW_CHROME_HAS_EXTENSION: '0' })); // Chrome here, without the extension

  try {
    const control = await windowByPath(app, '/app/renderer/index.html');
    const captions = await windowByPath(app, '/app/renderer/captions.html');
    // First run: the setup wizard fills the window, one screen at a time, and can't be closed
    // before the Deepgram key is in.
    await control.locator('#wizard').waitFor({ state: 'visible', timeout: 10000 });
    await onScreen(control, 'welcome');
    assert.equal(await control.locator('#appwin').isVisible(), false, 'the wizard takes the whole window');
    assert.equal(await control.locator('#openSetup').isVisible(), false);
    assert.equal(await control.locator('#startBtn').isDisabled(), true, 'Start waits for a Deepgram key');
    assert.equal(await control.locator('#wzBack').isVisible(), false, 'no Back on the first screen');
    assert.equal(await control.locator('#wzClose').isVisible(), false, 'setup cannot be closed before the Deepgram key');
    assert.match(await control.locator('#wzCount').textContent(), /^1 of 12$/);
    await wizardShot(control, 'welcome');
    log('app started: main window and (hidden) captions window; the setup wizard opens on first run, one screen at a time');

    const served = await control.evaluate(async () => ({
      inside: (await fetch('/extension/manifest.json')).status,
      outside: (await fetch('/app/..%2fpackage.json')).status,
    }));
    assert.deepEqual(served, { inside: 200, outside: 404 });
    log('the app serves only its own app/ and extension/ files');

    // A copy run by a test (its own profile, and SAW_NO_LINK=1) must not take the computer's
    // smileandwave:// links for itself: the system would open this copy for them from then on.
    assert.equal((await control.evaluate(() => sawApp.info())).link, false);
    log('this run leaves smileandwave:// links alone: app:info says it does not take them (only the installed app registers the link)');

    // Deepgram key: required (no Skip, no close, Esc does nothing); Back works; a key in the
    // wrong box is caught; a good key is saved and the next screen comes up by itself.
    await control.locator('#wzNext').click();
    await onScreen(control, 'deepgram');
    assert.match(await control.locator('#wzCount').textContent(), /^2 of 12$/);
    assert.equal(await control.locator('#wzSkip').isVisible(), false, 'the Deepgram key cannot be skipped');
    await control.keyboard.press('Escape');
    await onScreen(control, 'deepgram');
    await wizardShot(control, 'deepgram');
    await control.locator('#wzBack').click();
    await onScreen(control, 'welcome');
    await control.locator('#wzNext').click();
    await onScreen(control, 'deepgram');
    await control.locator('#wzDeepgramKey').fill(KEYS.anthropic);
    await control.locator('#wzNext').click();
    await control.locator('#wzDeepgramError', { hasText: 'Claude key' }).waitFor({ timeout: 5000 });
    await onScreen(control, 'deepgram');
    await wizardShot(control, 'deepgram-wrong-key');
    await control.locator('#wzDeepgramKey').fill(KEYS.deepgram);
    await control.locator('#wzDeepgramKey').press('Enter');
    await onScreen(control, 'claude');
    assert.equal(await control.locator('#startBtn').isDisabled(), false, 'Start is enabled once Deepgram is set');
    assert.equal(await control.locator('#wzClose').isVisible(), true, 'setup can be closed once the Deepgram key is in');
    const savedKey = await control.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.deepgramApiKey);
    assert.equal(savedKey, KEYS.deepgram);
    log('Deepgram key screen: required, Back works, a Claude key pasted there is caught, a good key is saved and the Claude screen comes up');

    // Claude key: optional (Skip), checked, and pasting a good key is enough to go on.
    assert.equal(await control.locator('#wzSkip').isVisible(), true, 'the Claude key can be skipped');
    await wizardShot(control, 'claude');
    await control.locator('#wzClaudeKey').fill(KEYS.deepgram);
    await control.locator('#wzNext').click();
    await control.locator('#wzClaudeError', { hasText: 'sk-ant-' }).waitFor({ timeout: 5000 });
    await onScreen(control, 'claude');
    await control.locator('#wzClaudeKey').fill('');
    await app.evaluate(({ clipboard }, k) => clipboard.writeText(k), KEYS.anthropic);
    await control.locator('#wzClaudeKey').focus();
    await control.keyboard.press('Control+V');
    await onScreen(control, 'cable');
    assert.equal(await control.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.anthropicApiKey), KEYS.anthropic);
    log('Claude key screen: a Deepgram key there is caught; pasting a good key saves it and moves on by itself');

    // Settings as version 1.2 saved them (no settings version, Opus, original audio on):
    // 1.3 moves them to the fast model and mutes the original, and keeps every key.
    await control.evaluate(async (keys) => {
      await chrome.storage.local.set({
        settings: {
          deepgramApiKey: keys.deepgram,
          anthropicApiKey: keys.anthropic,
          elevenlabsApiKey: keys.elevenlabs,
          ttsProvider: 'elevenlabs',
          elevenlabsVoiceId: 'voice-calm',
          voiceCharacter: 'mellow',
          model: 'claude-opus-5-5',
          originalVolume: 0.6,
        },
      });
    }, KEYS);
    await control.locator('#origVolOut', { hasText: 'Off' }).waitFor({ state: 'attached', timeout: 5000 });
    await control.locator('#wzBack').click();
    await onScreen(control, 'claude');
    await control.locator('#wzClaudeSaved').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await control.locator('#wzSkip').isVisible(), false, 'nothing to skip once the Claude key is saved');
    await control.locator('#wzNext').click(); // empty box, key saved: just go on
    await onScreen(control, 'cable');
    const inputs = await waitFor(async () => {
      const list = await control.locator('#inputDevice option').allTextContents();
      return list.some((t) => /Fake/.test(t)) && list;
    }, { what: 'audio inputs to be listed' });

    // No virtual cable on a test machine: the cable screen says how to make one, can't be
    // passed with Next, and can be skipped for now; so can the screens that need it.
    assert.equal(await control.locator('#wzNext').isDisabled(), true, 'Next waits for the cable');
    assert.equal(await control.locator('#wzSkip').textContent(), 'Skip for now');
    if (process.platform === 'linux') {
      assert.equal(await control.locator('#wzCableTitle').textContent(), 'Create the virtual cable');
      assert.equal(await control.locator('#wzCableCopy').isVisible(), true);
      assert.match(await control.locator('#wzCableCmd').textContent(), /pactl load-module module-null-sink/);
    }
    await wizardShot(control, 'cable-missing');
    await control.locator('#wzSkip').click();
    await onScreen(control, 'speaker');
    assert.equal(await control.locator('.wz-screen[data-screen="speaker"] h1 .cable-speaker').textContent(), CABLE_SPEAKER);
    assert.equal(await control.locator('#wzTab-zoom').getAttribute('aria-selected'), 'true', 'Zoom first');
    assert.match(await control.locator('#wzSpkPath').textContent(), /Settings.*Audio.*Speaker/);
    await wizardShot(control, 'speaker-zoom');
    await control.locator('#wzTab-teams').click();
    await control.locator('#wzSpkPath', { hasText: 'Devices' }).waitFor({ timeout: 5000 });
    assert.equal(await control.locator('#wzTab-teams').getAttribute('aria-selected'), 'true');
    await wizardShot(control, 'speaker-teams');
    await control.locator('#wzTab-meet').click();
    await control.locator('#wzMeetHint').waitFor({ state: 'visible', timeout: 5000 });
    await wizardShot(control, 'speaker-meet');
    await control.locator('#wzTab-zoom').click();
    await control.locator('#wzMeetHint').waitFor({ state: 'hidden', timeout: 5000 });
    assert.equal(await control.locator('#wzSkip').textContent(), 'Not now');
    await control.locator('#wzSkip').click();
    await onScreen(control, 'test');
    assert.equal(await control.locator('#wzTestNoCable').isVisible(), true);
    assert.equal(await control.locator('#wzNext').isDisabled(), true, 'no tick without the cable');
    assert.equal(await control.locator('#wzSkip').textContent(), 'Skip test');
    await wizardShot(control, 'test-no-cable');
    await control.locator('#wzSkip').click();
    await onScreen(control, 'output');
    assert.ok((await control.locator('#wzOutput option').count()) > 0, 'outputs listed');
    await wizardShot(control, 'output');
    await control.locator('#wzNext').click();
    await onScreen(control, 'chrome-open');
    assert.equal(await control.locator('#wzSkip').textContent(), 'Skip Chrome');
    await control.locator('#wzSkip').click();
    await onScreen(control, 'done');
    assert.equal(await control.locator('#wzNext').textContent(), 'Finish');
    assert.ok((await control.locator('#wzShortcut').textContent()).trim(), 'the shortcut is shown');
    await control.locator('#wzBack').click();
    await onScreen(control, 'chrome-pin');
    await control.locator('#wzNext').click();
    await onScreen(control, 'done');
    await wizardShot(control, 'done');
    await control.locator('#wzNext').click();
    await control.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    assert.equal(await control.locator('#appwin').isVisible(), true);
    assert.equal(await control.locator('#openSetup').isVisible(), true, 'Setup in the title bar');
    assert.equal((await prefsOf(control)).wizard?.finished, true);
    assert.ok(!(await prefsOf(control)).callDone, 'skipping the speaker screen does not count it as set');
    await waitFor(async () => Number(await control.locator('#wave').getAttribute('data-level')) > 5, { what: 'the waveform to show sound coming in' });
    log(`keys saved; devices listed (${inputs.length} inputs); no cable here, so the cable, speaker and test screens are skipped, Chrome too; Finish shows the main window, where the waveform shows sound coming in`);

    await control.locator('#helpToggle').click();
    await onScreen(control, 'speaker');
    assert.equal(await control.locator('.wz-screen[data-screen="speaker"] h1 .cable-speaker').textContent(), CABLE_SPEAKER);
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    if (SHOTS) await control.screenshot({ path: path.join(SHOTS, 'app-routing-help.png') });
    await control.keyboard.press('Escape');
    await control.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    log(`"How" (Zoom & Teams) opens the wizard at the speaker screen (${CABLE_SPEAKER} on ${process.platform}); Esc closes it`);

    // Chrome has no Smile & Wave here, and setup showed its Chrome steps (skipped above): Start does
    // not offer them again (1.6.14 opened them over the call at every run of the app).
    await watchSetup(control);
    await control.locator('#startBtn').click();
    await control.locator('#statusText', { hasText: 'Listening' }).waitFor({ state: 'attached', timeout: 15000 });
    log('Start: the engine is listening to the chosen input');

    await waitFor(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.getTitle() === 'Smile & Wave captions' && w.isVisible())), { what: 'captions window to show' });
    const overlay = captions.locator('smile-and-wave-overlay');
    await overlay.locator('.root.app').waitFor({ timeout: 10000 });
    await overlay.locator('.polite', { hasText: FIRST_POLITE }).waitFor({ timeout: 25000 });
    log('floating captions window shows the polite version of the rude line');
    await soft("assert.deepEqual(await setupShown(control), [], 'Start opened nothing over the call');", async () => { assert.deepEqual(await setupShown(control), [], 'Start opened nothing over the call'); });
    assert.ok(await control.locator('#statusText', { hasText: 'Listening' }).count(), 'listening carries on');
    await soft("assert.equal((await prefsOf(control)).wizard?.chromeShown, true, 'setup kept that its Chrome steps were shown');", async () => { assert.equal((await prefsOf(control)).wizard?.chromeShown, true, 'setup kept that its Chrome steps were shown'); });
    if (await control.locator('#wizard').isVisible()) { console.log('      (prove: setup was open over the call; Esc)'); await control.keyboard.press('Escape'); await control.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 }); }
    log('Start does not offer the Chrome extension again: setup showed its steps once (they were skipped), and that is kept');

    // Engine traffic, through the app's CORS bridge for api.* hosts
    const conn = mock.log.listen.at(-1);
    assert.equal(conn.protocols, `token, ${KEYS.deepgram}`);
    await waitFor(() => conn.bytes / 32000 > 2.5, { what: 'more than 2.5 s of 16 kHz audio to reach Deepgram' });
    const req = mock.log.anthropic.find((r) => r.utterance === U1);
    assert.ok(req, 'rude line sent to Claude');
    assert.equal(req.headers.authorization, `Bearer ${KEYS.anthropic}`, 'key passes through the app\'s CORS bridge');
    assert.equal(req.headers['anthropic-version'], '2026-10-21');
    assert.equal(req.body.model, 'claude-haiku-5-5', 'settings saved by 1.2 move to the fast model');
    assert.deepEqual(req.body.thinking, { type: 'disabled' }, 'no thinking before the reply');
    assert.equal(req.body.output_config.effort, 'low');
    assert.ok(!('fallbacks' in req.body) && !/server-side-fallback/.test(req.headers['anthropic-beta'] || ''), 'no fallback beta on Haiku');
    await waitFor(() => mock.log.eleven.some((e) => /involve my lawyer/.test(e.body.text)), { what: 'ElevenLabs voice requests' });
    const sentences = mock.log.eleven.filter((e) => e.voice === 'voice-calm');
    assert.ok(sentences.length >= 2, 'spoken sentence by sentence');
    assert.deepEqual(sentences[0].body.voice_settings, { stability: 0.82, similarity_boost: 0.7, style: 0, use_speaker_boost: true, speed: 0.93 });
    const second = mock.log.eleven.find((e) => /involve my lawyer/.test(e.body.text));
    assert.match(second.body.previous_text || '', /three times now/, 'previous sentence passed for a smooth delivery');
    log(`Deepgram, Claude and ElevenLabs calls all work from the app (${sentences.length} mellow ElevenLabs sentences)`);

    const bounds = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Smile & Wave captions').getBounds());
    assert.ok(bounds.height > 80 && bounds.height < 500, `captions window fits its content (${bounds.height}px)`);
    await control.locator('#lastCaption', { hasText: FIRST_POLITE }).waitFor({ timeout: 5000 });
    log(`main window shows the last line and mood; captions window sized to fit (${bounds.width}×${bounds.height})`);
    if (SHOTS) {
      // Screenshots for the docs: wait for the whole exchange, label the fake devices the way a
      // Mac with BlackHole shows them (the hint is the app's own text for a virtual cable), and
      // let the captions window finish resizing to its content.
      await overlay.locator('.polite', { hasText: "I'm not happy with this version" }).waitFor({ timeout: 20000 });
      await control.evaluate(() => {
        document.getElementById('inputDevice').selectedOptions[0].textContent = 'BlackHole 2ch';
        document.getElementById('outputDevice').selectedOptions[0].textContent = 'AirPods Pro';
        const hint = document.getElementById('routingHint');
        hint.classList.remove('warn');
        hint.textContent = "Set your call app's speaker to BlackHole 2ch, and wear headphones.";
      });
      await waitFor(async () => {
        const content = await overlay.locator('.root').evaluate((el) => Math.ceil(el.getBoundingClientRect().height + 2));
        const win = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Smile & Wave captions').getBounds().height);
        return Math.abs(content - win) <= 1;
      }, { what: 'captions window to fit its content' });
      await new Promise((r) => setTimeout(r, 400));
      mkdirSync(SHOTS, { recursive: true });
      // Side by side, so the captions window doesn't cover the main window in the screen grab.
      await app.evaluate(({ BrowserWindow }) => {
        const all = BrowserWindow.getAllWindows();
        all.find((w) => w.getTitle() === 'Smile & Wave').setPosition(0, 0);
        all.find((w) => w.getTitle() === 'Smile & Wave captions').setPosition(440, 20);
      });
      await new Promise((r) => setTimeout(r, 400));
      await windowShot(app, 'Smile & Wave', path.join(SHOTS, 'app-main-running.png'));
      await captions.screenshot({ path: path.join(SHOTS, 'app-captions.png'), omitBackground: true });
    }

    // Pause from the captions window, resume from the main window
    await overlay.locator('.btn.pause').click();
    await control.locator('#statusText', { hasText: 'Paused' }).waitFor({ timeout: 5000 });
    await control.locator('#pauseBtn', { hasText: 'Resume' }).click();
    await control.locator('#statusText', { hasText: 'Listening' }).waitFor({ timeout: 5000 });
    log('pause from the captions window, resume from the main window');

    // Settings window: the extension's settings page, running in the app
    await control.locator('#openSettings').click();
    const settings = await windowByPath(app, '/extension/options/options.html');
    await settings.waitForLoadState('domcontentloaded');
    await waitFor(async () => (await settings.locator('#deepgramApiKey').inputValue()) === KEYS.deepgram, { what: 'settings to load keys' });
    assert.equal(await settings.locator('#notes').isVisible(), true, 'live notes settings show in the app');
    assert.equal(await settings.locator('#googleConnect').isVisible(), false, "the extension's Google sign-in is hidden (the app connects from its main window)");
    assert.equal(await settings.locator('#googleClientId').isVisible(), false);
    assert.equal(await settings.locator('[data-setting="liveNotesOriginals"]').isVisible(), true);
    assert.equal(await settings.locator('[data-setting="liveNotesWorkspace"]').isChecked(), true, 'sharing a call shares its workspace too, by default');
    assert.equal(await settings.locator('.page-head p[data-app-only]').isVisible(), true, 'app-only text is shown in the app');
    assert.equal(await settings.locator('.page-head p[data-ext-only]').isVisible(), false, 'extension-only text is hidden in the app');
    await settings.locator('.segmented[data-setting="voiceCharacter"] button[data-value="natural"]').click();
    await waitFor(async () => (await control.locator('#character button[data-value="natural"]').getAttribute('aria-checked')) === 'true', { what: 'main window to pick up the change' });
    await settings.locator('.segmented[data-setting="voiceCharacter"] button[data-value="mellow"]').click();
    log('settings window shares settings with the main window live (voice character Natural → Mellow)');
    if (SHOTS) await settings.screenshot({ path: path.join(SHOTS, 'app-settings.png') });

    // Stop, then exports
    await control.locator('#stopBtn').click();
    await control.locator('#startBtn').waitFor({ state: 'visible', timeout: 5000 });
    await waitFor(() => app.evaluate(({ BrowserWindow }) => !BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Smile & Wave captions').isVisible()), { what: 'captions window to hide' });
    await waitFor(() => conn.closeStream || mock.log.listen.at(-1).closeStream, { what: 'Deepgram stream closed' });
    log('Stop closes the stream and hides the captions window');

    await control.locator('#exportTxt').click();
    await control.locator('#exportOdt').click();
    const saved = path.join(tmp, 'saved');
    const txt = await waitFor(() => {
      const f = execFileSync('ls', [saved], { encoding: 'utf8' }).split('\n').find((n) => n.endsWith('.txt'));
      return f ? path.join(saved, f) : null;
    }, { what: '.txt export' });
    assert.match(readFileSync(txt, 'utf8'), /Heard: {4}I've mentioned three times now/);
    const odtName = await waitFor(() => execFileSync('ls', [saved], { encoding: 'utf8' }).split('\n').find((n) => n.endsWith('.odt')), { what: '.odt export' });
    const odtCheck = execFileSync('python3', ['-I', '-c', 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(z.infolist()[0].filename)', path.join(saved, odtName)], { encoding: 'utf8' }).trim();
    assert.equal(odtCheck, 'mimetype');
    log('exports: transcript .txt and LibreOffice .odt saved');

    // Keys on disk
    const info = await control.evaluate(() => sawApp.info());
    const store = readFileSync(path.join(tmp, 'userdata', 'smile-and-wave.json'), 'utf8');
    if (info.encrypted) {
      assert.ok(!store.includes(KEYS.deepgram) && !store.includes(KEYS.anthropic), 'API keys are encrypted at rest');
      log('API keys are encrypted with the system keychain');
    } else {
      assert.ok(existsSync(path.join(tmp, 'userdata', 'smile-and-wave.json')));
      log('no system keychain in this test machine, so keys are stored unencrypted here (encrypted on macOS/Windows)');
    }

    const { version } = info;
    await app.close();

    // Someone who closed setup before its Chrome steps, on a computer whose Chrome has no Smile &
    // Wave (a profile of its own): Start offers the Chrome extension once, and never again, not even
    // after the app is opened again. 1.6.14 offered it at every run of the app, over the call.
    const chromeless = { SAW_USER_DATA: path.join(tmp, 'userdata-chromeless'), SAW_CHROME_HAS_EXTENSION: '0' };
    app = watchApp(await launchApp(chromeless));
    let fresh = await windowByPath(app, '/app/renderer/index.html');
    await onScreen(fresh, 'welcome');
    await fresh.locator('#wzNext').click();
    await onScreen(fresh, 'deepgram');
    await fresh.locator('#wzDeepgramKey').fill(KEYS.deepgram);
    await fresh.locator('#wzDeepgramKey').press('Enter');
    await onScreen(fresh, 'claude');
    await fresh.locator('#wzClose').click();
    await fresh.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    assert.deepEqual((await prefsOf(fresh)).wizard, { step: 'claude', closed: true }, 'setup closed before its Chrome steps');
    await fresh.locator('#startBtn').click();
    await fresh.locator('#statusText', { hasText: 'Listening' }).waitFor({ state: 'attached', timeout: 15000 }); // the Chrome steps may already cover it
    await onScreen(fresh, 'chrome-open');
    await fresh.keyboard.press('Escape');
    await fresh.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    assert.ok(await fresh.locator('#statusText', { hasText: 'Listening' }).count(), 'listening carries on under the Chrome steps');
    await soft("assert.equal((await prefsOf(fresh)).wizard?.chromeShown, true, 'kept: the Chrome steps were offered');", async () => { assert.equal((await prefsOf(fresh)).wizard?.chromeShown, true, 'kept: the Chrome steps were offered'); });
    await stopCall(fresh);
    await app.close();
    app = watchApp(await launchApp(chromeless));
    fresh = await windowByPath(app, '/app/renderer/index.html');
    await fresh.locator('#startBtn:not([disabled])').waitFor({ state: 'attached', timeout: 10000 });
    await watchSetup(fresh);
    await soft("assert.deepEqual([await fresh.locator('#wizard').isVisible(), await fresh.locator('#appwin').isVisible()], [false, true], 'setup stays closed at the s", async () => { assert.deepEqual([await fresh.locator('#wizard').isVisible(), await fresh.locator('#appwin').isVisible()], [false, true], 'setup stays closed at the start'); });
    const streamsBefore = mock.log.listen.length;
    await fresh.locator('#startBtn').click();
    await fresh.locator('#statusText', { hasText: 'Listening' }).waitFor({ state: 'attached', timeout: 15000 });
    await waitFor(() => mock.log.listen[streamsBefore]?.bytes / 32000 > 2.5, { what: 'the call to run for a while (2.5 s of audio to Deepgram)' });
    await soft("assert.deepEqual(await setupShown(fresh), [], 'Start opened nothing over the call');", async () => { assert.deepEqual(await setupShown(fresh), [], 'Start opened nothing over the call'); });
    if (await fresh.locator('#wizard').isVisible()) { console.log('      (prove: setup was open over the call; Esc)'); await fresh.keyboard.press('Escape'); await fresh.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 }); }
    await stopCall(fresh);
    await app.close();
    log('Chrome extension, for someone who closed setup before its Chrome steps: Start offers it once (listening carries on), and after the app is opened again Start opens nothing over the call');

    // Setup was finished: the next open goes straight to the main window, and Setup in the
    // title bar brings the wizard back (at the start, since it was finished).
    app = watchApp(await launchApp());
    const plain = await windowByPath(app, '/app/renderer/index.html');
    await plain.locator('#startBtn:not([disabled])').waitFor({ state: 'attached', timeout: 10000 });
    await plain.locator('#appwin').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await plain.locator('#wizard').isVisible(), false, 'the wizard does not come back once done');
    await plain.locator('#openSetup').click();
    await onScreen(plain, 'welcome');
    assert.equal(await plain.locator('#appwin').isVisible(), false);
    await plain.locator('#wzNext').click();
    await onScreen(plain, 'deepgram');
    await plain.locator('#wzDeepgramSaved').waitFor({ state: 'visible', timeout: 5000 });
    await wizardShot(plain, 'deepgram-saved');
    await plain.locator('#wzClose').click();
    await plain.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    assert.equal(await plain.locator('#appwin').isVisible(), true);
    log('reopened: setup was finished, so the main window opens; Setup in the title bar brings the wizard back, and it closes again');

    // An update: the new version opens the same user data. Nothing to re-enter, and on
    // Windows the first open installs VB-CABLE by itself (faked here: no network, no PowerShell).
    await app.close();
    app = watchApp(await launchApp({ SAW_CABLE_FAKE: '1', SAW_CABLE_FAKE_WAIT_MS: '1500' }));
    const reopened = await windowByPath(app, '/app/renderer/index.html');
    await reopened.locator('#startBtn:not([disabled])').waitFor({ state: 'attached', timeout: 10000 });
    const kept = await reopened.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
    assert.deepEqual(
      [kept.deepgramApiKey, kept.anthropicApiKey, kept.elevenlabsApiKey, kept.settingsVersion, kept.model, kept.originalVolume],
      [KEYS.deepgram, KEYS.anthropic, KEYS.elevenlabs, 2, 'claude-haiku-5-5', 0],
    );
    log('reopened as after an update: every key kept, nothing to re-enter; settings saved as version 2 (fast model, original muted)');

    // The install shows its progress on the wizard's cable screen.
    await onScreen(reopened, 'cable');
    await reopened.locator('#wzCableBusy').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await reopened.locator('#wzCableCredit').isVisible(), true, 'VB-Audio is credited');
    await wizardShot(reopened, 'cable-installing');
    await reopened.locator('#wzCableText', { hasText: 'Restart your PC to finish' }).waitFor({ timeout: 20000 });
    assert.equal(await reopened.locator('#wzCableTitle').textContent(), 'Restart your PC');
    assert.equal(await reopened.locator('#wzCableBusy').isVisible(), false);
    await wizardShot(reopened, 'cable-restart');
    const calls = await app.evaluate(() => globalThis.__sawCableCalls);
    assert.deepEqual(calls, [['fetch', 'https://vb-audio.com/Cable/'], ['powershell', 'install', 'VBCABLE_Setup_x64.exe']]);
    const record = await reopened.evaluate(async () => (await sawApp.cable.info()).record);
    assert.equal(record.autoTried, version);
    assert.equal(record.installedPack, 46);
    log('first open of the new version installs VB-CABLE by itself (checks vb-audio.com, runs the bundled Pack 46 setup), showing it on the wizard\'s cable screen, then asks for a restart');

    await app.close();
    app = watchApp(await launchApp({ SAW_CABLE_FAKE: '1', SAW_CABLE_FAKE_DRIVER: '3.3.1.7' }));
    const third = await windowByPath(app, '/app/renderer/index.html');
    await onScreen(third, 'cable');
    await third.locator('#wzCableText', { hasText: 'Restart your PC to finish' }).waitFor({ timeout: 10000 });
    assert.equal(await third.locator('#wzCableInstall').isVisible(), false);
    const check = await third.evaluate(() => sawApp.cable.check());
    assert.deepEqual(check, { latest: 46, installedVersion: '3.3.1.7', updateAvailable: true });
    assert.equal((await app.evaluate(() => globalThis.__sawCableCalls)).filter((c) => c[1] === 'install').length, 0, 'no second permission prompt');
    await third.keyboard.press('Escape');
    await third.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    log('the next open does not install again (the cable screen still asks for the restart; Esc closes it); an older VB-CABLE driver is offered the update');

    // A computer with the cable (one fake input stands in for CABLE Output), Google sign-in
    // built in, a browser that is already signed in to Google, and an update waiting. For the
    // Start listening links further down, the app's question "Share your calls with …?" (a
    // system dialog) is answered by the app's own stand-in in this run: Share for one account,
    // Don't share for any other.
    const withCable = {
      SAW_TEST_CABLE_LABEL: CABLE_INPUT,
      SAW_GOOGLE_CLIENT_ID: 'mock-desktop.apps.googleusercontent.com',
      SAW_GOOGLE_CLIENT_SECRET: 'mock-secret',
      SAW_FAKE_BROWSER: '1',
      SAW_UPDATE_FAKE: 'ready:9.9.9',
      SAW_FAST_MAP: '1',
    };
    await app.close();
    app = watchApp(await launchApp({ ...withCable, SAW_MEET_CONFIRM: MEET_ACCOUNT }));
    const main = await windowByPath(app, '/app/renderer/index.html');
    await main.locator('#startBtn:not([disabled])').waitFor({ state: 'attached', timeout: 10000 });
    await main.locator('#appwin').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await main.locator('#wizard').isVisible(), false, 'setup was closed: it stays closed');
    // Through setup with the cable in: it is found, and the test screen ticks when sound arrives on it.
    await main.locator('#openSetup').click();
    await onScreen(main, 'welcome');
    for (const next of ['deepgram', 'claude', 'cable']) {
      await main.locator('#wzNext').click();
      await onScreen(main, next);
    }
    await main.locator('#wzCableTitle', { hasText: 'The virtual cable is ready' }).waitFor({ timeout: 10000 });
    assert.equal(await main.locator('#wzCableFound').textContent(), 'Fake Audio Input 1');
    assert.equal(await main.locator('#wzNext').isDisabled(), false);
    assert.equal(await main.locator('#wzSkip').isVisible(), false, 'nothing to skip once the cable is found');
    await wizardShot(main, 'cable-found');
    await main.locator('#wzNext').click();
    await onScreen(main, 'speaker');
    await main.locator('#wzSkip').click(); // "Not now": Zoom/Teams is then found connected by its sound
    await onScreen(main, 'test');
    await main.locator('#wzTestOk').waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await main.locator('#wzNext').isDisabled(), false, 'Next once sound came through');
    assert.equal(await main.locator('#wzSkip').isVisible(), false);
    assert.ok((await main.locator('#wzMeter i').count()) > 0);
    await wizardShot(main, 'test-heard');
    await main.locator('#wzNext').click();
    await onScreen(main, 'output');
    await main.locator('#wzNext').click();
    await onScreen(main, 'chrome-open');
    await main.locator('#wzSkip').click();
    await onScreen(main, 'done');
    await main.locator('#wzNext').click();
    await main.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    log('with the cable in: setup stays closed on open; through Setup, the cable screen finds it and the test screen ticks when sound comes through');

    await main.locator('#connCall .conn-text small', { hasText: /Connected through Fake Audio Input 1|Last step/ }).waitFor({ timeout: 10000 });
    assert.equal(await main.locator('#connectAll').isVisible(), true);
    assert.match(await main.locator('#connGoogleState').textContent(), /Google Doc/);
    // The fake call audio is playing into the "cable", so Zoom/Teams counts as connected by itself.
    await main.locator('#connCall.ok', { hasText: 'Connected through Fake Audio Input 1' }).waitFor({ timeout: 10000 });
    await main.locator('#connectAll', { hasText: 'Connect Google' }).click();
    await main.locator('#connGoogleState', { hasText: 'Connected as sam@example.com' }).waitFor({ timeout: 10000 });
    assert.equal(await main.locator('#connectAll').isVisible(), false, 'everything connected: the button goes away');
    const auth = mock.log.auth.at(-1);
    assert.equal(auth.code_challenge_method, 'S256');
    assert.equal(auth.access_type, 'offline');
    assert.equal(auth.client_id, 'mock-desktop.apps.googleusercontent.com');
    assert.deepEqual(mock.google.tokenCalls.map((c) => c.grant_type), ['authorization_code']);
    const stored = JSON.parse(readFileSync(path.join(tmp, 'userdata', 'smile-and-wave.json'), 'utf8'));
    assert.equal(stored.google.account.email, 'sam@example.com');
    assert.equal(JSON.stringify(stored.local).includes('refresh'), false, 'the Google sign-in is kept away from page storage');
    assert.equal(await main.locator('#liveNotes').isChecked(), true);
    log('one Connect button: Zoom/Teams counts as connected once call sound arrives on the cable, and Google signs in through the browser (PKCE, refresh token kept by the app)');

    // "How" opens the speaker screen; "I've set it" counts the call app as set up, then the sound test.
    await main.locator('#helpToggle').click();
    await onScreen(main, 'speaker');
    await main.locator('#wzNext', { hasText: "I've set it" }).click();
    await onScreen(main, 'test');
    await main.locator('#wzTestOk').waitFor({ state: 'visible', timeout: 15000 });
    assert.equal((await prefsOf(main)).callDone, true);
    await main.keyboard.press('Escape');
    await main.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    log('"How" → "I\'ve set it" marks the call app set and goes on to the sound test, which ticks');

    assert.equal(await main.locator('#micOn').isChecked(), true, 'your microphone is written down by default');
    assert.equal(await main.locator('#micDevice').inputValue(), 'default');
    await soft("assert.deepEqual(pointersOf(OWNER), [], 'no Google Meet pointer yet: no account is approved, and no call has had its docs');", async () => { assert.deepEqual(pointersOf(OWNER), [], 'no Google Meet pointer yet: no account is approved, and no call has had its docs'); });
    const mapsBefore = mock.log.map.length; // the first call may have been mapped too, without Google
    await main.locator('#startBtn').click();
    await main.locator('#statusText', { hasText: 'Listening' }).waitFor({ timeout: 15000 });
    const streams = await waitFor(() => {
      const recent = mock.log.listen.slice(-2);
      return recent.length === 2 && recent.some((c) => c.url.searchParams.get('diarize') === 'true') && recent.some((c) => !c.url.searchParams.has('diarize')) && recent;
    }, { what: 'two Deepgram streams: the call and your microphone' });
    const doc = await waitFor(() => [...mock.google.docs.values()].find((d) => d.title.startsWith('Call notes ·')), { what: 'the live Google Doc' });
    await waitFor(() => MIC_LINE.test(doc.text) && doc.text.includes(FIRST_POLITE), { timeout: 30000, what: 'both sides of the call in the doc' });
    await waitFor(() => doc.text.includes('Fix the invoice (Friday)'), { timeout: 30000, what: 'AI notes in the doc' });
    await main.locator('#docText', { hasText: /Live notes: \d+ lines/ }).waitFor({ timeout: 10000 });
    await main.locator('#lastMine', { hasText: /incompetent|okay|deck/ }).waitFor({ timeout: 10000 }); // your latest line
    // The enterprise map: Claude sketches the business from both sides' own words, the main
    // window says what it holds, and the doc gets it under the AI notes.
    const mapReq = await waitFor(() => mock.log.map[mapsBefore], { timeout: 30000, what: 'an enterprise map request' });
    assert.equal(mapReq.body.model, 'claude-sonnet-5-5', 'the map uses Sonnet 5.5 by default');
    assert.equal(mapReq.body.stream, true);
    assert.equal(mapReq.body.output_config.format, undefined, 'plain JSON: the API refuses a strict grammar for the whole sketch');
    assert.deepEqual(mapReq.body.thinking, { type: 'between_tools' }, 'no thinking before the reply, so it comes back quickly');
    assert.equal(mapReq.headers.authorization, `Bearer ${KEYS.anthropic}`);
    assert.match(mapReq.body.messages[0].content, /<new_lines>\n[\s\S]*(incompetent|worst work)[\s\S]*<\/new_lines>/, 'the speakers\' own words, not the softened ones');
    // Speech recognition mishears names ("Vault Capital Asia" for Volt Capital Asia): the map and the
    // AI notes are told the mail domain of the account the app is connected as (no account is
    // approved yet), at the start of the user message. The system prompts, which are cached, never.
    const notesReq = await waitFor(() => mock.log.notes[0], { what: 'an AI notes request' });
    await soft("assert.deepEqual([orgDomainsOf(mapReq), orgDomainsOf(notesReq)], [['example.com'], ['example.com']], 'the map and the AI notes are told the organisati", async () => { assert.deepEqual([orgDomainsOf(mapReq), orgDomainsOf(notesReq)], [['example.com'], ['example.com']], 'the map and the AI notes are told the organisation domains'); });
    await soft("assert.ok(![mapReq, notesReq].some((r) => JSON.stringify(r.body.system).includes('example.com')), 'in the user message only, never in a system prompt'", async () => { assert.ok(![mapReq, notesReq].some((r) => JSON.stringify(r.body.system).includes('example.com')), 'in the user message only, never in a system prompt'); });
    await main.locator('#mapText', { hasText: 'Enterprise map: 1 value stream · 1 capability · 2 units' }).waitFor({ timeout: 15000 });
    await waitFor(() => doc.text.includes('Enterprise map\nBoundary\nFixing a disputed invoice'), { timeout: 30000, what: 'the enterprise map in the doc' });
    assert.match(doc.text, /Bill Customer: Work is delivered by Customer → The customer pays a correct invoice/);
    assert.match(doc.text, /\nAsk next\n• Who signs off a corrected invoice\?/);
    assert.equal(doc.owner, 'sam@example.com');
    // Ask the map: a request typed in the workspace (chrome.storage.session) reaches the
    // running map at once, goes to Claude in its own section, and comes back as done.
    const mapCalls = mock.log.map.length;
    await main.evaluate(() => chrome.storage.session.set({ enterpriseMapAsks: [{ id: 'h:test-ask', who: 'Sam', text: 'Add a capability for Dispute Handling', at: Date.now() }] }));
    const askReq = await waitFor(() => mock.log.map.slice(mapCalls).find((r) => /<requests>\n.*Sam: Add a capability for Dispute Handling\n<\/requests>/.test(r.body.messages[0].content)), { timeout: 15000, what: 'the request to Claude' });
    assert.match(askReq.body.messages[0].content, /Carry out the requests/);
    await waitFor(async () => {
      const live = (await main.evaluate(() => chrome.storage.session.get('enterpriseMapLive'))).enterpriseMapLive;
      return live?.asks?.some((a) => a.id === 'h:test-ask' && a.status === 'done');
    }, { timeout: 15000, what: 'the request marked done in the map\'s live state' });
    log('Ask the map: a request from the workspace goes to the running map at once, in its own section for Claude, and comes back done');
    // The shared workspace: a second doc, made with the notes, that carries the call (both
    // sides, the AI notes and this call's part of the map) to the people it is shared with.
    const wsDoc = await waitFor(() => [...mock.google.docs.values()].find((d) => d.title === `${doc.title} · Smile & Wave workspace`), { what: 'the shared workspace doc' });
    assert.equal(wsDoc.owner, 'sam@example.com');
    assert.deepEqual(doc.namedText(`saw-workspace:${wsDoc.documentId}`), [doc.title], 'the call notes point to it');
    const snapshotOf = () => readWorkspace(wsDoc.toJSON()).snapshot;
    await waitFor(() => {
      const snap = snapshotOf();
      return snap?.lines?.some((l) => l.self) && snap.lines.some((l) => l.polite.includes(FIRST_POLITE)) && /Fix the invoice \(Friday\)/.test(snap.notes) && snap.map?.valueStreams?.length;
    }, { timeout: 30000, what: 'the call, its notes and its map in the workspace doc' });
    {
      const snap = snapshotOf();
      assert.equal(snap.call.state, 'live');
      assert.equal(snap.doc.id, doc.documentId);
      assert.equal(snap.host.name, 'sam', 'named after the account when no name is set');
      assert.equal(snap.map.discussions.length, 1, "only this call's part of the map");
      assert.ok(!snap.lines.some((l) => 'original' in l), 'no original wording unless the notes keep it');
    }
    // The Google Meet pointer of the account: made at the latest with a call's docs (nothing made it
    // sooner: no account is approved), and with nobody to share the call with, it says the call is
    // on once the workspace doc holds it (for the account's own Google Meet). Its id is kept per
    // Google account in the local settings.
    pointer = (await soft('the pointer of the account is made with the first call', () => pointerOf(OWNER))) ?? null;
    await soft("await pointsAt(pointer, { notes: doc, workspace: wsDoc }, 'live');", async () => { await pointsAt(pointer, { notes: doc, workspace: wsDoc }, 'live'); });
    await soft("first call: pointer made with the call's docs, written after the first snapshot, shared with nobody, id kept", async () => {
      const sent = mock.log.docsCalls;
      const created = (id) => sent.findIndex((c) => c.op === 'create' && c.id === id);
      const published = sent.findIndex((c) => c.op === 'batchUpdate' && c.id === wsDoc.documentId && c.kinds.includes('replaceNamedRangeContent'));
      assert.ok(created(pointer.documentId) > created(wsDoc.documentId), "made with the call's docs");
      assert.ok(namedAt(pointer, { workspace: wsDoc }) > published, 'written once the workspace doc held the call');
      assert.deepEqual(pointer.permissions.map((p) => [p.emailAddress, p.role]), [[OWNER, 'owner']], 'shared with nobody: no account is approved');
      assert.deepEqual(await main.evaluate(async () => (await chrome.storage.local.get('meetPointers')).meetPointers), { [OWNER]: pointer.documentId });
    });
    if (SHOTS) {
      // The main window for the docs: name the fake devices the way Windows shows them, and
      // leave out the (fake) update banner.
      await main.evaluate(() => {
        document.getElementById('inputDevice').selectedOptions[0].textContent = 'CABLE Output (VB-Audio Virtual Cable)';
        document.getElementById('micDevice').selectedOptions[0].textContent = 'Headset Microphone';
        document.getElementById('outputDevice').selectedOptions[0].textContent = 'Headphones';
        document.getElementById('updateBanner').style.display = 'none';
        document.getElementById('noticeBox').style.display = 'none';
        const rename = () => {
          for (const el of document.querySelectorAll('#connCallState, #routingHint, #micHint')) {
            const t = el.textContent.replace('Fake Audio Input 1', 'CABLE Output').replace('Virtual_Cable', 'CABLE Input');
            if (t !== el.textContent) el.textContent = t;
          }
          // The fake microphone plays the same file as the call; show a line you might say.
          const mine = document.getElementById('lastMineText');
          if (mine.textContent !== "Understood. I'll send the corrected invoice today.") mine.textContent = "Understood. I'll send the corrected invoice today.";
        };
        rename();
        window.__shotNames = new MutationObserver(rename); // the app re-renders during the call
        window.__shotNames.observe(document.body, { subtree: true, childList: true, characterData: true });
      });
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Smile & Wave').setPosition(0, 0));
      await new Promise((r) => setTimeout(r, 400));
      await windowShot(app, 'Smile & Wave', path.join(SHOTS, 'app-main.png'));
      await main.evaluate(() => {
        window.__shotNames.disconnect();
        document.getElementById('updateBanner').style.removeProperty('display');
        document.getElementById('noticeBox').style.removeProperty('display');
      });
    }
    {
      // Nothing in the main window is wider than the window, even with long lines in it.
      const overflow = await main.evaluate(() => {
        const box = document.querySelector('.appwin');
        return box.scrollWidth - box.clientWidth;
      });
      assert.ok(overflow <= 0, `main window content fits its width (${overflow}px too wide)`);
    }
    log(`Start: your microphone is a second stream (${streams.length} to Deepgram); the call goes into a new Google Doc with both sides ("You" as said, them softened) and AI notes, and into the shared workspace doc`);

    await main.locator('#updateBanner', { hasText: 'Smile & Wave 9.9.9 is ready' }).waitFor({ timeout: 10000 });
    assert.equal(await main.locator('#updateBtn').isDisabled(), true, 'no restart in the middle of a call');
    await main.locator('#docOpen').click();
    await waitFor(async () => (await app.evaluate(() => globalThis.__sawOpened || [])).includes(`https://docs.google.com/document/d/${doc.documentId}/edit`), { what: 'the doc to open in the browser' });
    await main.locator('#stopBtn').click();
    await main.locator('#docText', { hasText: 'Saved in Google Docs' }).waitFor({ timeout: 40000 });
    await waitFor(() => snapshotOf()?.call?.state === 'ended', { timeout: 15000, what: 'the end of the call in the workspace doc' });
    log('Open doc opens it in the browser; Stop writes the last lines and the doc stays one click away; the update waits for the call to end');
    await soft("await pointsAt(pointer, { notes: doc, workspace: wsDoc }, 'ended');", async () => { await pointsAt(pointer, { notes: doc, workspace: wsDoc }, 'ended'); });
    await soft("assert.deepEqual(statesWritten(pointer, { workspace: wsDoc }), ['live', 'ended']);", async () => { assert.deepEqual(statesWritten(pointer, { workspace: wsDoc }), ['live', 'ended']); });
    log(`the Google Meet pointer ("${POINTER_TITLE}", one doc of the account's): made with the first call's docs, since no account is approved; it says the call is on once the workspace doc holds it, then that it ended; its id is kept in the local settings. The map and the AI notes are told the account's mail domain (example.com), in the user message only`);
    await main.locator('#mapText', { hasText: 'Enterprise map of this call: 1 value stream' }).waitFor({ timeout: 20000 });
    {
      const stored = await main.evaluate(async () => (await chrome.storage.local.get('enterpriseMap')).enterpriseMap);
      const call = stored.discussions.at(-1);
      assert.match(call.title, /^Call · /);
      assert.ok(call.endedAt >= call.startedAt && call.endedAt > 0, 'the call is marked ended');
      assert.ok(call.lines >= 2 && call.updates >= 1);
      assert.match(call.boundary.scope, /^Fixing a disputed invoice/);
      assert.deepEqual(call.boundary.outside.map((o) => o.id), ['org-legal']);
      assert.ok(stored.valueStreams.some((v) => v.id === 'vs-bill-customer' && v.stages.length === 3));
      // The first call of this test may or may not have run long enough to be mapped too.
      assert.match(await main.locator('#mapSummary').textContent(), /^1 value stream · 2 capabilities · 3 units · [12] calls?$/);
      assert.equal(await main.locator('#mapOn').isChecked(), true);
    }
    log('Enterprise map: sketched from both sides\' own words while the call runs (value streams, capabilities, organization, the call\'s boundary), written under the AI notes, and kept with every call');

    await main.locator('#mapOpen').click();
    const mapWin = await windowByPath(app, '/extension/map/map.html');
    await mapWin.locator('#view', { hasText: 'Bill Customer' }).waitFor({ timeout: 15000 });
    // The workspace: the call's AI notes and transcript beside the map, and Share for its doc,
    // which shares the workspace doc alike.
    await mapWin.locator('#calltab-notes').click();
    await mapWin.locator('#callNotes', { hasText: 'Fix the invoice (Friday)' }).waitFor({ timeout: 15000 });
    await mapWin.locator('#calltab-transcript').click();
    await mapWin.locator('#callTranscript', { hasText: FIRST_POLITE }).waitFor({ timeout: 15000 });
    await mapWin.locator('#share').click();
    await mapWin.locator('#shareList', { hasText: 'sam@example.com' }).waitFor({ timeout: 15000 });
    await mapWin.locator('#shareEmail').fill('marco@example.com');
    await mapWin.locator('#shareRole').selectOption('writer');
    await mapWin.locator('#shareSend').click();
    await waitFor(() => doc.roleOf('marco@example.com') === 'writer' && wsDoc.roleOf('marco@example.com') === 'writer', { what: 'the call and its workspace shared from the desktop app', timeout: 15000 });
    await mapWin.locator('#shareList', { hasText: 'marco@example.com' }).waitFor({ timeout: 15000 });
    await mapWin.keyboard.press('Escape');
    assert.match(await mapWin.locator('#stats').textContent(), /1 value stream/);
    assert.match(await mapWin.locator('#side').textContent(), /Fixing a disputed invoice/);
    assert.equal(await mapWin.evaluate(() => document.documentElement.classList.contains('saw-app')), true);
    for (const tab of ['capabilities', 'organization', 'crossmaps', 'boundary']) {
      await mapWin.locator(`#tab-${tab}`).click();
      await mapWin.locator(`#view.view-${tab}`).waitFor({ timeout: 5000 });
    }
    await mapWin.locator('#view', { hasText: 'Legal counsel' }).waitFor({ timeout: 5000 }); // outside the boundary, with its reason
    await mapWin.locator('#tab-streams').click();
    if (SHOTS) {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/extension/map/map.html')).setBounds({ x: 0, y: 0, width: 1280, height: 860 }));
      await new Promise((r) => setTimeout(r, 600));
      await windowShot(app, await mapWin.title(), path.join(SHOTS, 'app-map.png'));
    }
    await mapWin.locator('#exportMd').click();
    const md = await waitFor(() => {
      const f = execFileSync('ls', ['-t', saved], { encoding: 'utf8' }).split('\n').find((n) => n.endsWith('.md'));
      return f && readFileSync(path.join(saved, f), 'utf8');
    }, { what: 'a Markdown export of the map' });
    assert.match(md, /Bill Customer/);
    await main.locator('#mapOpenAll').click(); // a second click brings the same window back
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(app.windows().filter((w) => w.url().endsWith('/extension/map/map.html')).length, 1, 'one map window');
    await mapWin.close();
    log('Open workspace: its own window with the call\'s AI notes and transcript beside its value streams, capabilities, organization, cross-maps and boundary; Share shares the doc and its workspace; Markdown export saved through the app');

    await main.locator('#exportTxt').click();
    const txt2 = await waitFor(() => {
      const f = execFileSync('ls', ['-t', saved], { encoding: 'utf8' }).split('\n').find((n) => n.endsWith('.txt'));
      return f && readFileSync(path.join(saved, f), 'utf8').includes('Said:') ? readFileSync(path.join(saved, f), 'utf8') : null;
    }, { what: 'a .txt export with your own lines' });
    assert.match(txt2, /\] You\n {2}Said: {5}Are you guys completely incompetent\?/);
    log('the transcript export has your own lines too');

    // Chrome extension (optional): its four wizard screens, from the footer link.
    await main.locator('#addChrome').click();
    await onScreen(main, 'chrome-open');
    await wizardShot(main, 'chrome-open');
    await main.locator('#wzChromeOpen').click();
    await onScreen(main, 'chrome-dev');
    assert.equal(await main.locator('#wzChromeError').isVisible(), false);
    await wizardShot(main, 'chrome-dev');
    const folder = path.join(tmp, 'userdata', 'Chrome extension');
    assert.match(JSON.parse(readFileSync(path.join(folder, 'manifest.json'), 'utf8')).name, /^Smile & Wave/);
    assert.ok(existsSync(path.join(folder, 'background.js')) && existsSync(path.join(folder, 'lib', 'pipeline.js')));
    assert.ok((await app.evaluate(() => globalThis.__sawOpened)).includes('chrome://extensions/'));
    assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), 'chrome://extensions/', 'the page address, to paste if Chrome did not open it');
    await main.locator('#wzNext').click();
    await onScreen(main, 'chrome-drag');
    await waitFor(async () => (await app.evaluate(({ clipboard }) => clipboard.readText())) === folder, { what: 'the folder path on the clipboard at the folder step' });
    assert.equal(await main.locator('#wzChromeFolder').textContent(), folder);
    assert.equal(await main.locator('#wzChromePathBox').isVisible(), true);
    await wizardShot(main, 'chrome-drag');
    await main.locator('#wzNext').click();
    await onScreen(main, 'chrome-pin');
    await wizardShot(main, 'chrome-pin');
    await main.locator('#wzNext').click();
    await onScreen(main, 'done');
    await main.locator('#wzNext').click();
    await main.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    log('Chrome extension (optional): its wizard screens copy it to a folder, open Chrome\'s extensions page (its address on the clipboard), then put the folder path on the clipboard and show it');

    // Only the switch turns live notes, or the map, on or off: the words beside it and the row
    // do nothing, and the line under the map's title opens the workspace. (The map's row was one
    // label, so a click on that line switched the map off for the whole call.) Every move of a
    // switch is counted: two clicks inside one label would put it back where it was.
    await main.evaluate(() => {
      window.__sawFlips = [];
      for (const id of ['liveNotes', 'mapOn']) document.getElementById(id).addEventListener('change', () => window.__sawFlips.push(id));
    });
    await main.locator('#notesLabel').click();
    await main.locator('#notesRow').click({ position: { x: 4, y: 4 } }); // the row itself, beside its words
    await main.locator('#mapLabel').click();
    await main.locator('#mapSummary').click();
    const opened = await windowByPath(app, '/extension/map/map.html');
    await opened.locator('#view', { hasText: 'Bill Customer' }).waitFor({ timeout: 15000 });
    await opened.close();
    assert.deepEqual(await main.evaluate(() => window.__sawFlips), [], 'no click beside a switch moves it');
    assert.deepEqual(
      [await main.locator('#liveNotes').isChecked(), (await prefsOf(main)).liveNotes, await main.locator('#mapOn').isChecked(), (await settingsOf(main)).enterpriseMap],
      [true, true, true, true],
      'live notes and the map stay on',
    );
    await main.locator('#liveNotes').click();
    await main.locator('#mapOn').click();
    await waitFor(async () => (await prefsOf(main)).liveNotes === false && (await settingsOf(main)).enterpriseMap === false, { what: 'the switches to turn live notes and the map off' });
    assert.deepEqual(await main.evaluate(() => window.__sawFlips), ['liveNotes', 'mapOn'], 'each switch moved once, at its own click');
    assert.deepEqual([await main.locator('#liveNotes').isChecked(), await main.locator('#mapOn').isChecked()], [false, false]);
    log("only the switches turn live notes and the map on or off: a click on their words or their rows does not, and the line under the map's title opens the workspace");

    // Start listening links. The Google Meet add-on's Start listening opens
    // smileandwave://listen?as=<the account it is signed in as>&m=<the meeting>, and the
    // operating system hands that to the app. Any web page can open such a link, so the main
    // process reads it and decides alone what it may do. Live notes and the map are off from the
    // step above; the shared workspace goes off too (as the Settings window saves it), so that
    // what a link turns on can be seen.
    await setSettings(main, { liveNotesWorkspace: false });
    const storeFile = path.join(tmp, 'userdata', 'smile-and-wave.json');
    await hearLinks(main);

    // A link as 1.6.13 registered it (no "--"; its add-on's link named no account), handed over
    // while the main window is closed to the tray.
    await hideMain(app);
    let before = streamsOpened();
    await openLink(LISTEN_LINK, { dashes: false });
    await listeningOnCable(main, before);
    assert.equal(await mainWindow(app, 'shown'), true, 'the hidden main window comes up: a call nobody pressed Start for is not left out of sight');
    await waitFor(async () => (await noticeOf(main)) === LINK_STARTED, { what: 'the main window to say that a link started the call' });
    assert.deepEqual(await requestsAfter(main, 0), [{ id: 1, as: '', m: '', trusted: false, dropped: false }]);
    assert.deepEqual(await askedBy(app), [], 'no account in the link: nothing to ask');
    assert.deepEqual(await linkSettings(main), { liveNotes: false, workspace: false, map: false }, 'and nothing is turned on');
    log(`a Start listening link handed over by a second copy of the app, as 1.6.13 registered it (no "--"): the copy exits by itself, the hidden main window comes up and listening starts on the cable (${CABLE_INPUT}); it names no account, so nothing is asked or turned on`);

    // The main process sends each request again after 1.5 s and 4 s (the window may still be
    // loading), and the window takes each number once: after Stop, a repeat starts nothing.
    // Meanwhile, two links that are not Start listening links start nothing either.
    await stopCall(main);
    const stoppedAt = Date.now();
    await openLink('smileandwave://other');
    await openLink(`${LISTEN_LINK}?as=${encodeURIComponent(STRANGER)}&m=${'a'.repeat(600)}`.slice(0, 600));
    await waitFor(async () => (await linksHeard(main)).length >= 3, { timeout: 10000, what: 'the first link to have been sent three times' });
    await new Promise((r) => setTimeout(r, 300)); // long enough for a call to start, had a repeat been taken for a new link
    const heard = await linksHeard(main);
    assert.deepEqual(heard.map((c) => c.id), [1, 1, 1], 'the first link was sent three times with one number; the other two are not Start listening links and were not passed on');
    assert.equal(await main.locator('#statusText').textContent(), 'Ready', 'the call that was stopped stays stopped');
    assert.deepEqual(streamsOpened(), { calls: before.calls + 1, mics: before.mics + 1 }, 'the link started one call, once');
    assert.deepEqual(await askedBy(app), []);
    log(`the link was sent to the main window three times and taken once: Stop is not undone (${heard.filter((c) => c.heardAt > stoppedAt).length} of the repeats came after it); smileandwave://other and a 600-character link start nothing and ask nothing`);

    // An account nobody approved: the main process asks (here the answer is Don't share), and
    // does not wait for the answer to start listening. An untrusted link gets nothing else.
    before = streamsOpened();
    const docsMade = mock.google.docs.size;
    await openLink(buildListenLink({ as: STRANGER, m: MEET_CODE }));
    await listeningOnCable(main, before);
    assert.deepEqual(await askedBy(app), [{ as: STRANGER, owner: OWNER }], 'asked once, by the main process, naming the account and the one the calls are written as');
    assert.deepEqual(await requestsAfter(main, 1), [{ id: 2, as: '', m: MEET_CODE, trusted: false, dropped: false }], 'the main window is told to listen, and not for whom');
    assert.equal(await noticeOf(main), LINK_STARTED);
    assert.deepEqual(await linkSettings(main), { liveNotes: false, workspace: false, map: false }, 'nothing is turned on for an account nobody approved');
    assert.deepEqual(await main.evaluate(() => sawApp.meet.accounts()), []);
    assert.equal(await main.locator('#meetAccounts').isVisible(), false);
    const told = await main.evaluate(async (who) => document.documentElement.outerHTML.includes(who)
      || JSON.stringify([await chrome.storage.local.get(null), await chrome.storage.session.get(null)]).includes(who), STRANGER);
    assert.equal(told, false, 'the address reaches neither the main window nor the storage the windows share');
    assert.equal(readFileSync(storeFile, 'utf8').includes(STRANGER), false, 'and a refusal is not kept');
    await stopCall(main);
    assert.equal(mock.google.docs.size, docsMade, 'no doc was made, so nothing was shared');
    log(`a link for an account nobody approved (${STRANGER}), answered Don't share: asked once, by the main process; listening starts all the same, but nothing is turned on, nothing is shared, and the main window never learns the address`);

    // Another account of yours, answered Share: it is approved from here on. Listening started
    // before the answer; with it, the three settings go on and the call's docs go to the account.
    before = streamsOpened();
    let known = new Set(mock.google.docs.keys());
    await openLink(buildListenLink({ as: MEET_ACCOUNT, m: MEET_CODE }));
    await listeningOnCable(main, before);
    await waitFor(async () => (await noticeOf(main)) === `${LINK_STARTED} Turned on for it: live notes, the shared workspace and the map.`, { what: 'the main window to say what the link turned on' });
    assert.deepEqual(await askedBy(app), [{ as: STRANGER, owner: OWNER }, { as: MEET_ACCOUNT, owner: OWNER }], 'asked once');
    assert.deepEqual(await requestsAfter(main, 2), [
      { id: 3, as: '', m: MEET_CODE, trusted: false, dropped: false }, // at once: listening does not wait for the answer
      // After Share, marked as the answer: it shares the call that is on, and never starts or resumes one.
      { id: 4, as: MEET_ACCOUNT, m: MEET_CODE, trusted: true, dropped: false, answered: true },
    ]);
    assert.deepEqual(await linkSettings(main), { liveNotes: true, workspace: true, map: true }, 'live notes, the shared workspace and the map are on, and saved');
    assert.deepEqual([await main.locator('#liveNotes').isChecked(), await main.locator('#mapOn').isChecked()], [true, true], 'the switches moved');
    await main.locator('#mapText', { hasText: 'Enterprise map' }).waitFor({ timeout: 5000 });
    const shared = await callDocs(known);
    await sharedQuietly(shared, MEET_ACCOUNT);
    assert.deepEqual(await meetRow(main), { says: SHARED_WITH, green: true });
    assert.deepEqual(
      await main.locator('#meetAccounts li').evaluateAll((items) => items.map((li) => [li.querySelector('span').textContent, li.querySelector('button').textContent, li.querySelector('button').dataset.forget])),
      [[MEET_ACCOUNT, 'Stop sharing', MEET_ACCOUNT]],
    );
    assert.equal(await main.locator('#meetAccounts button').isVisible(), true);
    assert.deepEqual(await main.evaluate(() => sawApp.meet.accounts()), [MEET_ACCOUNT]);
    const onDisk = JSON.parse(readFileSync(storeFile, 'utf8'));
    assert.deepEqual(onDisk.meet, { owner: OWNER, accounts: [MEET_ACCOUNT] }, 'kept by the main process, beside the Google sign-in');
    assert.equal(JSON.stringify(onDisk.local).includes(MEET_ACCOUNT), false, 'and not in the storage the windows can write');
    log(`a link for another account of yours (${MEET_ACCOUNT}), answered Share: asked once; listening starts on the cable, live notes, the shared workspace and the map are turned on, and the call's two docs go to the account as an editor with no email; the Google Meet add-on row lists it with Stop sharing`);
    // The Google Meet pointer goes to the account too, as a reader and with no email. Once the call's
    // docs are the account's, the pointer says that this call is on: the add-on opens it at once.
    await soft("await waitFor(() => pointer.roleOf(MEET_ACCOUNT) === 'reader', { what: 'the Google Meet pointer to be shared with the approved account' });", async () => { await waitFor(() => pointer.roleOf(MEET_ACCOUNT) === 'reader', { what: 'the Google Meet pointer to be shared with the approved account' }); });
    await soft("the pointer shared with the approved account: one request, reader, no email", async () => {
    assert.deepEqual(
      mock.log.docsCalls.filter((c) => c.op === 'share' && c.id === pointer.documentId).map((c) => [c.to, c.role, c.sendNotificationEmail, c.notified]),
      [[MEET_ACCOUNT, 'reader', 'false', false]],
      'one permission request, as a reader, with sendNotificationEmail=false',
    );
    });
    await soft("await pointsAt(pointer, shared, 'live');", async () => { await pointsAt(pointer, shared, 'live'); });
    await soft("the pointer names the call only after both of its docs are shared", async () => {
      const sharedAt = mock.log.docsCalls.findLastIndex((c) => c.op === 'share' && c.to === MEET_ACCOUNT && [shared.notes.documentId, shared.workspace.documentId].includes(c.id));
      assert.ok(sharedAt > 0 && namedAt(pointer, shared) > sharedAt, "the pointer names the call only once both of the call's docs are shared with the account");
    });
    await soft("assert.deepEqual(pointersOf(OWNER), [pointer], 'the same pointer as before: one per Google account');", async () => { assert.deepEqual(pointersOf(OWNER), [pointer], 'the same pointer as before: one per Google account'); });
    log(`the account approved gets the Google Meet pointer as a reader, with no email; the call writes itself into it (its workspace doc, its call notes, live) once both of its docs are shared`);

    // A paused call. Any web page can open a link: one that is not from an account of yours leaves
    // the pause alone and says so. The approved account is not asked about again, and its link
    // resumes the call. A link that names the connected account itself (in any letter case) is never
    // asked about: it owns the calls. That one arrives the way macOS delivers links.
    const during = streamsOpened();
    await main.locator('#pauseBtn').click();
    await main.locator('#statusText', { hasText: 'Paused' }).waitFor({ timeout: 5000 });
    await soft("await pointsAt(pointer, shared, 'paused');", async () => { await pointsAt(pointer, shared, 'paused'); }); // the add-on shows it paused too
    await openLink(LISTEN_LINK);
    await waitFor(async () => (await noticeOf(main)) === 'A Start listening link came in while the call is paused: press Resume to go on.', { what: 'the main window to say that a link came in while the call is paused' });
    assert.deepEqual([await main.locator('#statusText').textContent(), await main.locator('#pauseBtn').textContent()], ['Paused', 'Resume'], 'the call stays paused');
    await openLink(buildListenLink({ as: MEET_ACCOUNT, m: MEET_CODE }));
    await main.locator('#statusText', { hasText: 'Listening' }).waitFor({ timeout: 10000 });
    await waitFor(async () => (await noticeOf(main)) === LINK_RESUMED, { what: 'the main window to say that the link resumed the call' });
    await soft("await pointsAt(pointer, shared, 'live');", async () => { await pointsAt(pointer, shared, 'live'); });
    assert.equal(await openUrlEvent(app, `${LISTEN_LINK}?as=${encodeURIComponent('Sam@Example.com')}&m=${MEET_CODE}`), true, 'the app takes a Start listening link for its own');
    await waitFor(async () => (await noticeOf(main)) === LINK_STARTED, { what: 'the link that names the connected account to reach the main window' });
    assert.equal(await openUrlEvent(app, 'smileandwave://other'), false, 'and leaves any other link alone');
    assert.deepEqual(await requestsAfter(main, 4), [
      { id: 5, as: '', m: '', trusted: false, dropped: false },
      { id: 6, as: MEET_ACCOUNT, m: MEET_CODE, trusted: true, dropped: false },
      { id: 7, as: OWNER, m: MEET_CODE, trusted: true, dropped: false },
    ]);
    assert.equal((await askedBy(app)).length, 2, 'none of them is asked about');
    assert.deepEqual(streamsOpened(), during, 'the call that is on carries on');
    assert.deepEqual(await main.evaluate(() => sawApp.meet.accounts()), [MEET_ACCOUNT], 'the connected account is never on the list');
    await sharedQuietly(shared, MEET_ACCOUNT); // still one request per doc
    assert.equal(mock.log.docsCalls.some((c) => c.op === 'share' && String(c.to).toLowerCase() === OWNER), false, 'and nothing is ever shared with the account that owns the calls');
    log('a link that is not from an account of yours leaves a paused call paused, and says so; the approved account is not asked about again, and its link resumes the call; a link that names the connected account itself, handed over as an open-url event (the macOS way), is never asked about or shared with');

    // Between calls: the Google Meet add-on row says the docs are shared, and is green, only while
    // they are. With following off in Settings a call gets no workspace doc, so Google Meet has
    // nothing to open; with live notes off it gets no doc at all. The list is kept meanwhile.
    await stopCall(main, { doc: true });
    await soft("await pointsAt(pointer, shared, 'ended');", async () => { await pointsAt(pointer, shared, 'ended'); });
    await soft("assert.deepEqual(statesWritten(pointer, shared), ['live', 'paused', 'live', 'ended'], 'one write each: on, paused, on again, ended');", async () => { assert.deepEqual(statesWritten(pointer, shared), ['live', 'paused', 'live', 'ended'], 'one write each: on, paused, on again, ended'); });
    log('the Google Meet pointer follows the call: Pause writes paused, the link that resumed it writes live, and Stop writes ended');
    assert.deepEqual(await meetRow(main), { says: SHARED_WITH, green: true });
    await setSettings(main, { liveNotesWorkspace: false });
    await waitFor(async () => (await meetRow(main)).says === 'Not shared while following is off in Settings:', { timeout: 5000, what: 'the Google Meet add-on row to say that calls are not shared while following is off' });
    assert.equal((await meetRow(main)).green, false, 'and it is not green');
    await setSettings(main, { liveNotesWorkspace: true });
    await main.locator('#liveNotes').click();
    await waitFor(async () => (await meetRow(main)).says === 'Not shared while live notes are off:', { timeout: 5000, what: 'the Google Meet add-on row to say that calls are not shared while live notes are off' });
    assert.equal((await meetRow(main)).green, false, 'and it is not green');
    assert.deepEqual(await main.locator('#meetAccounts li span').allTextContents(), [MEET_ACCOUNT], 'the list is kept');
    await main.locator('#liveNotes').click();
    await waitFor(async () => (await meetRow(main)).green, { timeout: 5000, what: 'the row to be green again with live notes and following on' });
    assert.deepEqual(await meetRow(main), { says: SHARED_WITH, green: true });
    assert.deepEqual(await linkSettings(main), { liveNotes: true, workspace: true, map: true });
    log('the Google Meet add-on row says when calls are not shared: with following off in Settings (no workspace doc for Google Meet to open) or with live notes off, it says so and is not green, and the list is kept');

    // Links whose details cannot be read: something that is not an address, and two accounts at
    // once (one of them approved). Each still starts or keeps the call, untrusted, and nobody is asked.
    before = streamsOpened();
    known = new Set(mock.google.docs.keys());
    const unread = `${LINK_STARTED} The link's account details could not be read, so this call was not shared with anyone new.`;
    await openLink(`${LISTEN_LINK}?as=not-an-address`);
    await listeningOnCable(main, before);
    await waitFor(async () => (await noticeOf(main)) === unread, { what: 'the main window to say that the link could not be read' });
    await openLink(`${LISTEN_LINK}?as=${encodeURIComponent(MEET_ACCOUNT)}&as=${encodeURIComponent(STRANGER)}`);
    await waitFor(async () => (await requestsAfter(main, 7)).length === 2, { what: 'the link with two accounts to reach the main window' });
    assert.deepEqual(await requestsAfter(main, 7), [
      { id: 8, as: '', m: '', trusted: false, dropped: true },
      { id: 9, as: '', m: '', trusted: false, dropped: true },
    ], 'neither is trusted, not even the one that names an approved account beside another');
    assert.equal(await noticeOf(main), unread);
    assert.equal((await askedBy(app)).length, 2, 'nobody is asked about a link that cannot be read');
    assert.deepEqual(await main.evaluate(() => sawApp.meet.accounts()), [MEET_ACCOUNT]);
    const unreadCall = await callDocs(known);
    await sharedQuietly(unreadCall, MEET_ACCOUNT);
    assert.deepEqual([unreadCall.notes, unreadCall.workspace].map((d) => d.permissions.map((p) => p.emailAddress)), [[OWNER, MEET_ACCOUNT], [OWNER, MEET_ACCOUNT]], 'the call went to the approved account, as every call does, and to nobody new');
    await stopCall(main, { doc: true });
    log('links whose details cannot be read (as=not-an-address, two as= values): the call starts, nobody is asked, and it is shared with nobody new: only the approved account gets it, as it gets every call');

    // Cold start: the app is not running, and the system starts it for a link. It waits for its
    // devices before it listens (or it would open the default microphone), and the account that
    // was approved before the restart gets the call without a new question, through the same
    // Google Meet pointer (its id is kept). Setup was left open at its Chrome step, step 8 of 12,
    // as in the recording of 10 Dec 2026: the Deepgram key and the cable are here, so it does not
    // open at the start (1.6.14 opened it over the main window at every start until it was finished
    // or closed). This copy runs without the app's stand-in for the question: Electron's message
    // box is held instead.
    await main.evaluate(async () => {
      const { appDevices } = await chrome.storage.local.get('appDevices');
      await chrome.storage.local.set({ appDevices: { ...appDevices, wizard: { step: 'chrome-open', closed: false } } });
    });
    await app.close();
    before = streamsOpened();
    known = new Set(mock.google.docs.keys());
    app = watchApp(await launchApp(withCable, buildListenLink({ as: MEET_ACCOUNT, m: MEET_CODE })));
    const cold = await windowByPath(app, '/app/renderer/index.html');
    await hearLinks(cold);
    await holdQuestions(app);
    await waitFor(async () => (await noticeOf(cold)) === LINK_STARTED && (await cold.locator('#noticeBox').isVisible()), { timeout: 20000, what: 'the main window to show that a link started the call' });
    await listeningOnCable(cold, before);
    await soft("assert.deepEqual([await cold.locator('#wizard').isVisible(), await cold.locator('#appwin').isVisible()], [false, true], 'setup stays closed');", async () => { assert.deepEqual([await cold.locator('#wizard').isVisible(), await cold.locator('#appwin').isVisible()], [false, true], 'setup stays closed'); });
    await soft("assert.equal(await cold.locator('#wizard .wz-screen').evaluateAll((els) => els.length > 1 && els.every((e) => !e.hidden)), true, 'setup did not open i", async () => { assert.equal(await cold.locator('#wizard .wz-screen').evaluateAll((els) => els.length > 1 && els.every((e) => !e.hidden)), true, 'setup did not open in this run (once open, it shows one screen at a time)'); });
    await soft("assert.deepEqual((await prefsOf(cold)).wizard, { step: 'chrome-open', closed: false }, 'and it is left where it was');", async () => { assert.deepEqual((await prefsOf(cold)).wizard, { step: 'chrome-open', closed: false }, 'and it is left where it was'); });
    const coldCall = await callDocs(known);
    await sharedQuietly(coldCall, MEET_ACCOUNT);
    assert.deepEqual([await askedBy(app), await questionsBy(app)], [[], []], 'approved before the restart: not asked about again');
    await waitFor(async () => (await linksHeard(cold)).length > 0, { timeout: 10000, what: 'the request to be sent to the main window again' });
    assert.deepEqual(await requestsAfter(cold, 0), [{ id: 1, as: MEET_ACCOUNT, m: MEET_CODE, trusted: true, dropped: false }]);
    assert.deepEqual(await cold.locator('#meetAccounts li span').allTextContents(), [MEET_ACCOUNT]);
    await soft("await pointsAt(pointer, coldCall, 'live');", async () => { await pointsAt(pointer, coldCall, 'live'); });
    await soft("assert.deepEqual(pointersOf(OWNER), [pointer], 'the pointer it had before the restart');", async () => { assert.deepEqual(pointersOf(OWNER), [pointer], 'the pointer it had before the restart'); });
    log('cold start: started by a link while it was not running, the app waits for its devices and listens on the cable; setup, left open at its Chrome step (step 8 of 12, as in the recording), does not open: the key and the cable are here; the account approved before the restart gets the call, and nothing is asked; the call writes itself into the same Google Meet pointer');

    // Stop sharing takes the account off the list. The call that is on stays shared, and the account
    // no longer reads the Google Meet pointer, which would tell it which calls come next.
    await cold.locator(`#meetAccounts button[data-forget="${MEET_ACCOUNT}"]`).click();
    await waitFor(async () => (await noticeOf(cold)) === `New calls are no longer shared with ${MEET_ACCOUNT}. Calls already shared stay shared: to change that, use Share in the workspace, or in Google Docs.`, { what: 'the main window to say what Stop sharing does' });
    assert.deepEqual(await cold.evaluate(() => sawApp.meet.accounts()), []);
    assert.equal(await cold.locator('#meetAccounts').isVisible(), false);
    assert.deepEqual(JSON.parse(readFileSync(storeFile, 'utf8')).meet, { owner: OWNER, accounts: [] });
    assert.deepEqual([coldCall.notes.roleOf(MEET_ACCOUNT), coldCall.workspace.roleOf(MEET_ACCOUNT)], ['writer', 'writer'], 'the call that is on stays shared');
    await soft("await waitFor(() => !pointer.roleOf(MEET_ACCOUNT), { what: 'the account taken off the list to no longer read the Google Meet pointer' });", async () => { await waitFor(() => !pointer.roleOf(MEET_ACCOUNT), { what: 'the account taken off the list to no longer read the Google Meet pointer' }); });
    await stopCall(cold, { doc: true });
    await soft("await pointsAt(pointer, coldCall, 'ended');", async () => { await pointsAt(pointer, coldCall, 'ended'); });
    log('Stop sharing takes the account off the list: new calls no longer go to it, the call that is on stays shared, and the account no longer reads the Google Meet pointer');

    // The account's next link is asked about again, and this time by the app's own question:
    // on the main window, which comes up for it, while the call it started is already on.
    await hideMain(app);
    await watchFront(app);
    before = streamsOpened();
    known = new Set(mock.google.docs.keys());
    await openLink(buildListenLink({ as: MEET_ACCOUNT, m: MEET_CODE }));
    await listeningOnCable(cold, before);
    assert.deepEqual(await askedBy(app), [{ as: MEET_ACCOUNT, owner: OWNER }], 'asked again');
    const [question, ...more] = await questionsBy(app);
    assert.deepEqual(more, [], 'one question');
    assert.ok(question.on.endsWith('/app/renderer/index.html'), 'on the main window');
    assert.equal(await mainWindow(app, 'shown'), true, 'which is brought up for it');
    assert.deepEqual(await frontCalls(app), ['showInactive', 'show', 'focus'], 'up without the keyboard for the link, then to the front for the question');
    assert.deepEqual(
      { message: question.options.message, buttons: question.options.buttons, defaultId: question.options.defaultId, cancelId: question.options.cancelId, noLink: question.options.noLink },
      { message: `Share your calls with ${MEET_ACCOUNT}?`, buttons: ['Share', "Don't share"], defaultId: 1, cancelId: 1, noLink: true },
      "Enter and Esc both choose Don't share",
    );
    assert.equal(question.options.detail.split('\n')[0], MEET_ACCOUNT, 'the address stands on a line of its own');
    assert.ok(question.options.detail.includes(`writes your calls into Google Docs as ${OWNER}.`) && question.options.detail.includes('No email is sent.'));
    // While the question is open, the same account's next link is answered with it: it is not
    // asked twice, and its question comes to the front again (by now it may be behind the call).
    await openLink(buildListenLink({ as: MEET_ACCOUNT, m: MEET_CODE }));
    await waitFor(async () => (await requestsAfter(cold, 2)).length === 1, { what: 'the second link to reach the main window' });
    assert.deepEqual([(await questionsBy(app)).length, (await askedBy(app)).length], [1, 1], 'not asked twice');
    assert.deepEqual(await frontCalls(app), ['show', 'focus'], 'the question is brought to the front again');
    // A link for another account is not asked about while that question is open, and does not pull
    // it to the front. The main window says why no question came, without naming the account.
    await openLink(buildListenLink({ as: STRANGER, m: MEET_CODE }));
    await waitFor(async () => (await noticeOf(cold)) === `${LINK_STARTED} ${NOT_ASKED_OPEN}`, { what: 'the main window to say why the other account was not asked about' });
    assert.deepEqual(await requestsAfter(cold, 1), [
      ...[2, 3].map((id) => ({ id, as: '', m: MEET_CODE, trusted: false, dropped: false })),
      { id: 4, as: '', m: MEET_CODE, trusted: false, dropped: false, unasked: 'open' },
    ], 'unanswered, none of them is trusted; the third says why it was not asked about, and not who');
    assert.deepEqual([(await questionsBy(app)).length, (await askedBy(app)).length], [1, 1], 'one question at a time');
    assert.deepEqual(await frontCalls(app), [], 'nothing is brought forward for it');
    // Don't share: nothing is approved, and the call that is on (it has its docs) goes to nobody.
    const waiting = await callDocs(known);
    await waitFor(() => readWorkspace(waiting.workspace.toJSON()).snapshot?.at > 0, { what: "the call's first snapshot" });
    await answerQuestion(app, 1);
    await openLink(buildListenLink({ as: MEET_ACCOUNT, m: MEET_CODE }));
    await waitFor(async () => (await questionsBy(app)).length === 2, { what: 'the account to be asked about again after a refusal' });
    assert.deepEqual(await cold.evaluate(() => sawApp.meet.accounts()), []);
    assert.deepEqual([waiting.notes, waiting.workspace].map((d) => d.permissions.map((p) => p.emailAddress)), [[OWNER], [OWNER]], 'nothing was shared on a refusal');
    // Share, chosen while the call is paused: the account is approved and the call that is on goes
    // to it at once, but it stays paused. Choosing Share never takes a call off Pause.
    await cold.locator('#pauseBtn').click();
    await cold.locator('#statusText', { hasText: 'Paused' }).waitFor({ timeout: 5000 });
    await answerQuestion(app, 0);
    await waitFor(async () => (await noticeOf(cold)) === 'This call is paused: press Resume to go on.', { what: 'the main window to say that the call is still paused' });
    assert.deepEqual([await cold.locator('#statusText').textContent(), await cold.locator('#pauseBtn').textContent()], ['Paused', 'Resume'], 'the call stays paused');
    await cold.locator('#meetAccounts li', { hasText: MEET_ACCOUNT }).waitFor({ timeout: 10000 });
    await sharedQuietly(waiting, MEET_ACCOUNT);
    // The pointer said this call was on from its first snapshot (nobody was approved then: for the
    // account's own Google Meet), and that it is paused; approved again, the account reads it again.
    await soft("await pointsAt(pointer, waiting, 'paused');", async () => { await pointsAt(pointer, waiting, 'paused'); });
    await soft("await waitFor(() => pointer.roleOf(MEET_ACCOUNT) === 'reader', { what: 'the Google Meet pointer to be shared with the account approved again' });", async () => { await waitFor(() => pointer.roleOf(MEET_ACCOUNT) === 'reader', { what: 'the Google Meet pointer to be shared with the account approved again' }); });
    assert.deepEqual(await requestsAfter(cold, 4), [
      { id: 5, as: '', m: MEET_CODE, trusted: false, dropped: false },
      { id: 6, as: MEET_ACCOUNT, m: MEET_CODE, trusted: true, dropped: false, answered: true },
    ]);
    assert.deepEqual(await askedBy(app), [{ as: MEET_ACCOUNT, owner: OWNER }, { as: MEET_ACCOUNT, owner: OWNER }]);
    assert.deepEqual(JSON.parse(readFileSync(storeFile, 'utf8')).meet, { owner: OWNER, accounts: [MEET_ACCOUNT] });
    assert.deepEqual(streamsOpened(), { calls: before.calls + 1, mics: before.mics + 1 }, 'one call all along');
    await stopCall(cold, { doc: true });
    log(`the account's next link is asked about again, by the app's own question (Electron's message box stands in for the dialog): on the main window, with Don't share for Enter and Esc; listening does not wait for the answer; one question is open at a time: the same account's next link brings it to the front again and is not asked twice, and another account's link is not asked about, pulls nothing forward and is told why; a refusal shares nothing; Share chosen while the call is paused sends it to the account and leaves it paused`);

    // Share chosen only after the call its link started was stopped (the answer can come long after
    // the link): the account is approved for the calls to come, and nothing starts.
    before = streamsOpened();
    known = new Set(mock.google.docs.keys());
    await openLink(buildListenLink({ as: HOME_ACCOUNT, m: MEET_CODE }));
    await listeningOnCable(cold, before);
    await waitFor(async () => (await questionsBy(app)).length === 3, { what: 'the question about a third account' });
    await callDocs(known);
    await stopCall(cold, { doc: true });
    const stopped = { streams: streamsOpened(), docs: mock.google.docs.size };
    await cold.evaluate(() => {
      // Each status the main window shows from now on other than Ready: a start says "Starting…" at once.
      const status = document.getElementById('statusText');
      window.__sawStatuses = [];
      new MutationObserver(() => status.textContent !== 'Ready' && window.__sawStatuses.push(status.textContent))
        .observe(status, { childList: true, characterData: true, subtree: true });
    });
    await answerQuestion(app, 0);
    await waitFor(async () => (await requestsAfter(cold, 7)).length === 1, { what: 'the request that follows Share to reach the main window' });
    await new Promise((r) => setTimeout(r, 1000)); // the window acts on a request at once: a start would be under way
    assert.deepEqual(await requestsAfter(cold, 6), [
      { id: 7, as: '', m: MEET_CODE, trusted: false, dropped: false },
      { id: 8, as: HOME_ACCOUNT, m: MEET_CODE, trusted: true, dropped: false, answered: true },
    ]);
    assert.deepEqual([await cold.evaluate(() => window.__sawStatuses), await cold.locator('#statusText').textContent()], [[], 'Ready'], 'nothing starts: the main window stays Ready');
    assert.deepEqual([streamsOpened(), mock.google.docs.size], [stopped.streams, stopped.docs], 'no call, no doc');
    assert.deepEqual(await cold.evaluate(() => sawApp.meet.accounts()), [MEET_ACCOUNT, HOME_ACCOUNT], 'the account is approved for the calls to come');
    assert.deepEqual(await cold.locator('#meetAccounts li span').allTextContents(), [MEET_ACCOUNT, HOME_ACCOUNT]);
    await soft("await waitFor(() => pointer.roleOf(HOME_ACCOUNT) === 'reader', { what: 'the Google Meet pointer to be shared with the account approved between calls' ", async () => { await waitFor(() => pointer.roleOf(HOME_ACCOUNT) === 'reader', { what: 'the Google Meet pointer to be shared with the account approved between calls' }); });
    log(`Share chosen only after the call was stopped (${HOME_ACCOUNT}): the account is approved for the calls to come, and nothing starts: the main window stays Ready, with no new call and no new doc; the account gets the Google Meet pointer at once (reader)`);

    // Google refuses one of the approved accounts a call (an organisation that keeps its files in).
    // The call carries on and goes to the other account; the main window comes forward to say so,
    // once, and the row says it under that account, not green, while the call is on.
    const refusal = 'Sharing outside of the organization is turned off.';
    mock.google.refuseShare.set(HOME_ACCOUNT, refusal);
    before = streamsOpened();
    known = new Set(mock.google.docs.keys());
    await frontCalls(app); // only what comes from here on
    await cold.locator('#startBtn').click(); // a call started by hand is shared like any other
    await listeningOnCable(cold, before);
    const refusedCall = await callDocs(known);
    await sharedQuietly(refusedCall, MEET_ACCOUNT);
    await waitFor(async () => (await noticeOf(cold)) === `Couldn't share this call with ${HOME_ACCOUNT}, so Google Meet can't open it as that account: ${refusal}`, { what: 'the main window to say that Google refused the call to one account' });
    const front = [];
    await waitFor(async () => front.push(...(await frontCalls(app))) >= 2, { timeout: 5000, what: 'the main window to come forward for it' });
    assert.deepEqual(front, ['show', 'focus'], 'the main window comes forward for it');
    const refusedRow = async () => ({ ...(await meetRow(cold)), accounts: await cold.locator('#meetAccounts li').evaluateAll((items) => items.map((li) => [li.querySelector('span').textContent, li.querySelector('.meet-refused')?.textContent || ''])) });
    await waitFor(async () => (await refusedRow()).accounts[1]?.[1], { timeout: 5000, what: 'the row to say that Google refused the call to the account' });
    assert.deepEqual(await refusedRow(), { says: SHARED_WITH, green: false, accounts: [[MEET_ACCOUNT, ''], [HOME_ACCOUNT, `Couldn't share this call with it: ${refusal}`]] }, 'said under that account, and the row is not green');
    assert.deepEqual(mock.log.docsCalls.filter((c) => c.op === 'share-refused').map((c) => [c.id, c.to]), [[refusedCall.notes.documentId, HOME_ACCOUNT]], 'asked once, for the call notes (the workspace doc follows them)');
    assert.deepEqual([refusedCall.notes, refusedCall.workspace].map((d) => d.permissions.map((p) => p.emailAddress)), [[OWNER, MEET_ACCOUNT], [OWNER, MEET_ACCOUNT]]);
    assert.equal(await cold.locator('#statusText').textContent(), 'Listening', 'the call carries on');
    await soft("await pointsAt(pointer, refusedCall, 'live');", async () => { await pointsAt(pointer, refusedCall, 'live'); }); // after the share run, refusal and all
    await stopCall(cold, { doc: true });
    assert.deepEqual(await refusedRow(), { says: SHARED_WITH, green: true, accounts: [[MEET_ACCOUNT, ''], [HOME_ACCOUNT, '']] }, 'once the call is over, the row is as before');
    await soft("await pointsAt(pointer, refusedCall, 'ended');", async () => { await pointsAt(pointer, refusedCall, 'ended'); });
    mock.google.refuseShare.clear();
    log("Google refuses a call to one approved account: the call carries on and goes to the other, the main window comes forward once to say so, and the Google Meet add-on row says it under that account, not green, until the call is over");

    // Disconnect keeps the approved accounts (nothing is shared while Google is not connected),
    // and a link for an account nobody approved is not asked about then. Nothing is written into the
    // Google Meet pointer meanwhile: it still says that the last call ended.
    const pointerBefore = await soft('read the pointer before Disconnect', async () => ({ said: pointerSays(pointer), writes: pointerWrites.length }));
    await cold.locator('#googleBtn', { hasText: 'Disconnect' }).click();
    await cold.locator('#googleBtn', { hasText: /^Connect$/ }).waitFor({ timeout: 5000 });
    await waitFor(() => mock.google.revoked.length > 0, { what: 'the Google sign-in to be revoked' });
    assert.deepEqual(mock.google.revoked, ['1//mock-refresh-1']);
    assert.deepEqual(await meetRow(cold), { says: 'Not shared while Google is not connected:', green: false });
    assert.deepEqual(await cold.evaluate(() => sawApp.meet.accounts()), [MEET_ACCOUNT, HOME_ACCOUNT], 'the approved accounts are kept across Disconnect');
    before = streamsOpened();
    await openLink(buildListenLink({ as: STRANGER, m: MEET_CODE }));
    await listeningOnCable(cold, before);
    await waitFor(async () => (await noticeOf(cold)) === `${LINK_STARTED} To see this call in Google Meet, connect Google here, then press Start listening in Meet again.`, { what: 'the main window to say that Google is not connected' });
    assert.deepEqual([(await questionsBy(app)).length, (await askedBy(app)).length], [3, 3], 'nothing is asked while Google is not connected');
    await stopCall(cold);
    await cold.locator('#mapText', { hasText: /^Enterprise map(?: of this call|: nothing was mapped)/ }).waitFor({ timeout: 20000 }); // its last map update is done
    await soft("assert.deepEqual({ said: pointerSays(pointer), writes: pointerWrites.length }, pointerBefore, 'nothing was written into the Google Meet pointer');", async () => { assert.deepEqual({ said: pointerSays(pointer), writes: pointerWrites.length }, pointerBefore, 'nothing was written into the Google Meet pointer'); });
    log('Disconnect revokes the Google sign-in and keeps the approved accounts (nothing is shared meanwhile); a link is not asked about while Google is not connected, and the main window says to connect it; the Google Meet pointer is left as it was');

    // Connected again as the same account: the approved accounts are there, and so is its pointer
    // (its id is kept in the local settings): the next call is written into that one, not a new one.
    // The map is told the domains of the account and of the approved accounts, each once.
    await cold.locator('#googleBtn', { hasText: /^Connect$/ }).click();
    await cold.locator('#connGoogleState', { hasText: `Connected as ${OWNER}` }).waitFor({ timeout: 10000 });
    assert.deepEqual(await cold.evaluate(() => sawApp.meet.accounts()), [MEET_ACCOUNT, HOME_ACCOUNT]);
    before = streamsOpened();
    known = new Set(mock.google.docs.keys());
    let maps = mock.log.map.length;
    await cold.locator('#startBtn').click();
    await listeningOnCable(cold, before);
    const backCall = await callDocs(known);
    await sharedQuietly(backCall, MEET_ACCOUNT);
    await sharedQuietly(backCall, HOME_ACCOUNT);
    await soft("await pointsAt(pointer, backCall, 'live');", async () => { await pointsAt(pointer, backCall, 'live'); });
    await soft("assert.deepEqual(pointersOf(OWNER), [pointer], 'the pointer it had: no second one');", async () => { assert.deepEqual(pointersOf(OWNER), [pointer], 'the pointer it had: no second one'); });
    const backMap = await waitFor(() => mock.log.map[maps], { timeout: 20000, what: 'a map request in the call' });
    await soft("assert.deepEqual(orgDomainsOf(backMap), ['example.com', 'example.org'], \"the connected account's domain, then the approved accounts' (one domain for t", async () => { assert.deepEqual(orgDomainsOf(backMap), ['example.com', 'example.org'], "the connected account's domain, then the approved accounts' (one domain for two accounts)"); });
    await soft("assert.equal(JSON.stringify(backMap.body.system).includes('example.org'), false, 'never in the system prompt');", async () => { assert.equal(JSON.stringify(backMap.body.system).includes('example.org'), false, 'never in the system prompt'); });
    await stopCall(cold, { doc: true });
    await soft("await pointsAt(pointer, backCall, 'ended');", async () => { await pointsAt(pointer, backCall, 'ended'); });
    log(`connected again as ${OWNER}: the approved accounts get the call, and it writes itself into the Google Meet pointer the account had (no second one); the map is told example.com and example.org`);

    // Another Google account: the accounts approved for the first one's calls are not its own (the
    // list is cleared), and its calls get a pointer of its own, made with its first call's docs and
    // shared with nobody; the first account's pointer is left as it was. Its address is public mail,
    // which names no organisation, and nobody is approved for it: the map is told no domains.
    await cold.locator('#googleBtn', { hasText: 'Disconnect' }).click();
    await cold.locator('#googleBtn', { hasText: /^Connect$/ }).waitFor({ timeout: 5000 });
    mock.google.nextEmail = OTHER_OWNER;
    await cold.locator('#googleBtn').click();
    await cold.locator('#connGoogleState', { hasText: `Connected as ${OTHER_OWNER}` }).waitFor({ timeout: 10000 });
    assert.deepEqual(await cold.evaluate(() => sawApp.meet.accounts()), [], "the accounts approved for the other account's calls are not this one's");
    const firstAccount = await soft('read the first account\'s pointer', async () => ({ said: pointerSays(pointer), readers: pointer.permissions.map((p) => `${p.emailAddress} ${p.role}`).sort() }));
    before = streamsOpened();
    known = new Set(mock.google.docs.keys());
    maps = mock.log.map.length;
    await cold.locator('#startBtn').click();
    await listeningOnCable(cold, before);
    const otherCall = await callDocs(known);
    await soft("assert.deepEqual([otherCall.notes.owner, otherCall.workspace.owner], [OTHER_OWNER, OTHER_OWNER]);", async () => { assert.deepEqual([otherCall.notes.owner, otherCall.workspace.owner], [OTHER_OWNER, OTHER_OWNER]); });
    const theirs = await soft('another account gets a pointer of its own', () => pointerOf(OTHER_OWNER));
    await soft("await pointsAt(theirs, otherCall, 'live');", async () => { await pointsAt(theirs, otherCall, 'live'); });
    await soft("assert.deepEqual(theirs.permissions.map((p) => [p.emailAddress, p.role]), [[OTHER_OWNER, 'owner']], 'shared with nobody: nobody is approved for this a", async () => { assert.deepEqual(theirs.permissions.map((p) => [p.emailAddress, p.role]), [[OTHER_OWNER, 'owner']], 'shared with nobody: nobody is approved for this account'); });
    await soft("assert.deepEqual({ said: pointerSays(pointer), readers: pointer.permissions.map((p) => `${p.emailAddress} ${p.role}`).sort() }, firstAccount, \"the fir", async () => { assert.deepEqual({ said: pointerSays(pointer), readers: pointer.permissions.map((p) => `${p.emailAddress} ${p.role}`).sort() }, firstAccount, "the first account's pointer is left as it was"); });
    await soft("assert.deepEqual(await cold.evaluate(async () => (await chrome.storage.local.get('meetPointers')).meetPointers), { [OWNER]: pointer.documentId, [OTHER", async () => { assert.deepEqual(await cold.evaluate(async () => (await chrome.storage.local.get('meetPointers')).meetPointers), { [OWNER]: pointer.documentId, [OTHER_OWNER]: theirs.documentId }, 'one pointer id kept per Google account'); });
    const otherMap = await waitFor(() => mock.log.map[maps], { timeout: 20000, what: 'a map request in the call' });
    await soft("assert.equal(orgDomainsOf(otherMap), null, 'public mail names no organisation');", async () => { assert.equal(orgDomainsOf(otherMap), null, 'public mail names no organisation'); });
    await soft("assert.match(otherMap.body.messages[0].content, /^<sketch>\\n/, 'the user message is as it was before there were domains to tell');", async () => { assert.match(otherMap.body.messages[0].content, /^<sketch>\n/, 'the user message is as it was before there were domains to tell'); });
    await stopCall(cold, { doc: true });
    await soft("await pointsAt(theirs, otherCall, 'ended');", async () => { await pointsAt(theirs, otherCall, 'ended'); });
    await soft("assert.deepEqual(statesWritten(theirs, otherCall), ['live', 'ended']);", async () => { assert.deepEqual(statesWritten(theirs, otherCall), ['live', 'ended']); });
    log(`another Google account (${OTHER_OWNER}): the approved accounts were the other account's, so the list is empty; its first call's docs come with a Google Meet pointer of its own, shared with nobody, which says the call is on, then that it ended; the first account's pointer is left as it was, and both ids are kept; on public mail, the map is told no domains`);

    // A link never starts the test that says your own words back: with a microphone as
    // "Listen to", nothing starts and the main window says what to choose. (Last of the links:
    // the choice of input is kept.)
    await cold.locator('#inputDevice').selectOption('default');
    before = streamsOpened();
    await openLink(LISTEN_LINK);
    await waitFor(async () => (await cold.locator('#errorBox').textContent()) === `Not started from the link: “Listen to” is a microphone, and Smile & Wave would rewrite what you say. Choose ${CABLE_INPUT} there, then press Start listening.`, { what: 'the main window to say why the link did not start a call' });
    assert.equal(await cold.locator('#statusText').textContent(), 'Ready');
    assert.deepEqual(streamsOpened(), before, 'nothing was started');
    log('with a microphone as "Listen to", a link starts nothing (it would say your own words back): the main window says to choose the cable');

    await cold.locator('#updateBtn:not([disabled])').click();
    await waitFor(() => app.evaluate(() => globalThis.__sawInstalled === true), { what: 'the update to install' });
    const notes = await app.evaluate(() => globalThis.__sawNotified || []);
    assert.equal(notes.length, 1, 'one system notification per downloaded update');
    assert.match(notes[0].title, /Smile & Wave 9\.9\.9 is ready/);
    assert.match(notes[0].body, /restart/i);
    log('a system notification says the update is ready; after the call, Restart to update installs it');

    // Over the whole run, calls were shared with the approved accounts only (and with marco, by
    // hand, in the workspace's Share dialog), and so were the Google Meet pointers: as a reader,
    // with no email, once per account (and once more after Stop sharing and a new Share).
    const pointerIds = new Set([...mock.google.docs.values()].filter((d) => d.title === POINTER_TITLE).map((d) => d.documentId));
    await soft("assert.equal(pointerIds.size, 2, 'one Google Meet pointer per Google account the app was connected as');", async () => { assert.equal(pointerIds.size, 2, 'one Google Meet pointer per Google account the app was connected as'); });
    const shares = mock.log.docsCalls.filter((c) => c.op === 'share');
    assert.deepEqual([...new Set(shares.filter((c) => !pointerIds.has(c.id)).map((c) => c.to))].sort(), [HOME_ACCOUNT, 'marco@example.com', MEET_ACCOUNT].sort());
    await soft("over the run: the pointers went to the approved accounts only, as readers, no email", async () => {
    assert.deepEqual(shares.filter((c) => pointerIds.has(c.id)).map((c) => [c.id, c.to, c.role, c.sendNotificationEmail]), [
      [pointer.documentId, MEET_ACCOUNT, 'reader', 'false'],
      [pointer.documentId, MEET_ACCOUNT, 'reader', 'false'], // approved again after Stop sharing
      [pointer.documentId, HOME_ACCOUNT, 'reader', 'false'],
    ]);
    });
    assert.deepEqual(pageErrors, [], 'no page errors');
    const failed = softResults.filter(([, r]) => r === 'FAILED');
    console.log(`\nPROVE SUMMARY: the flow ran to the end (${step} steps); ${softResults.length} soft checks, ${failed.length} failed (caught), ${softResults.length - failed.length} passed.`);
    for (const [what, r] of softResults) console.log(`  ${r === 'FAILED' ? 'FAILED' : 'passed'}  ${what}`);
    process.exitCode = failed.length ? 1 : 0;
  } catch (e) {
    const control = app.windows().find((w) => w.url().endsWith('/app/renderer/index.html'));
    if (control) {
      const shown = await control.evaluate(() => ({ error: document.getElementById('errorBox').textContent, notice: document.getElementById('noticeBox').textContent, status: document.getElementById('statusText').textContent, statuses: window.__sawStatuses, setup: !document.getElementById('wizard').hidden, links: window.__sawLinks })).catch(() => null);
      if (shown) console.error('Main window error box:', JSON.stringify(shown));
    }
    const asked = await askedBy(app).catch(() => []);
    if (asked.length) console.error('Asked to share with:', JSON.stringify(asked));
    const front = await app.evaluate(() => globalThis.__sawFront).catch(() => null);
    if (front) console.error('Main window brought up since the last look:', JSON.stringify(front));
    if (consoleLines.length) console.error('Console:\n' + consoleLines.slice(-30).join('\n'));
    if (pageErrors.length) console.error('Page errors:\n' + pageErrors.join('\n'));
    throw e;
  } finally {
    for (const copy of copies) copy.kill('SIGKILL');
    await app.close().catch(() => {});
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('\nAPP E2E FAILED:', e);
  process.exitCode = 1;
});
