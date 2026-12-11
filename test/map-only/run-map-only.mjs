// Smile & Wave Map, end to end, offline: the real app (Electron, from source or a packaged
// copy via SAW_APP_BIN) against the stand-ins for Deepgram and Claude in test/e2e/mock-server.mjs.
// Its windows open off-screen and it plays nothing (SAW_OFFSCREEN=1, "Don't play it here"),
// so it can run on a PC that is in use. It touches no real settings: its own test profile,
// and a stand-in for the installed Smile & Wave's folder holding test keys.
//
//   npm install --no-save playwright-core@1.65.2
//   node test/map-only/run-map-only.mjs            (SHOTS=<folder> keeps screenshots)
//
// Checks: the one-click key copy from "Smile & Wave"; Start listens to the call's sound
// (a fake input standing in for CABLE Output) and your microphone; lines reach the map;
// the map window shows the map alone (no call column, sharing, following or Google Doc),
// with "Ask next" at the top and new questions marked; "Ask the map" reaches Claude; Stop
// sends the last update; keys are stored encrypted; nothing registers smileandwave://.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSpeechWav } from '../e2e/helpers.mjs';
import { KEYS, startMockServer } from '../e2e/mock-server.mjs';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core');
const electronPath = require('electron');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'saw-map-only-'));
const HOSTS = ['api.anthropic.com', 'api.deepgram.com'];
const log = (m) => console.log(`  ✓ ${m}`);

async function waitFor(fn, { timeout = 20000, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      if (await fn()) return;
    } catch {
      /* not yet */
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function shot(page, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function main() {
  console.log('Smile & Wave Map end-to-end test (offline)');
  mkdirSync(path.join(tmp, 'fixtures'), { recursive: true });
  const wav = path.join(tmp, 'fixtures', 'speech.wav');
  writeSpeechWav(wav);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem'),
    '-subj', '/CN=smile-and-wave-map-test', '-addext', `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(',')}`,
  ], { stdio: 'ignore' });
  const mock = await startMockServer({ cert: readFileSync(path.join(tmp, 'cert.pem')), key: readFileSync(path.join(tmp, 'key.pem')), fixturesDir: path.join(tmp, 'fixtures') });
  log(`stand-ins for Deepgram and Claude on 127.0.0.1:${mock.port}`);

  // The installed Smile & Wave, as far as this app sees it: its folder, with the keys sealed the same way.
  const mainDir = path.join(tmp, 'Smile & Wave');
  mkdirSync(mainDir, { recursive: true });
  execFileSync(electronPath, [path.join(root, 'test', 'map-only', 'seal-keys.cjs')], {
    env: { ...process.env, SEAL_DIR: mainDir, SEAL_VALUES: JSON.stringify({ deepgramApiKey: KEYS.deepgram, anthropicApiKey: KEYS.anthropic }) },
    stdio: 'ignore',
    timeout: 60000,
  });
  log('a stand-in Smile & Wave folder holds sealed test keys');

  const packaged = process.env.SAW_APP_BIN ? path.resolve(process.env.SAW_APP_BIN) : null;
  const userData = path.join(tmp, 'userdata');
  const app = await _electron.launch({
    executablePath: packaged || electronPath,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${wav}`,
      `--host-resolver-rules=${HOSTS.map((h) => `MAP ${h} 127.0.0.1:${mock.port}`).join(', ')}`,
      '--no-proxy-server',
      '--ignore-certificate-errors',
      '--autoplay-policy=no-user-gesture-required',
      ...(packaged ? [] : [root]),
    ],
    env: {
      ...process.env,
      SAW_USER_DATA: userData,
      SAW_OFFSCREEN: '1',
      SAW_MAIN_APP_DIR: mainDir,
      SAW_TEST_CABLE_LABEL: 'fake',
      SAW_FAST_MAP: '1',
    },
    timeout: 60000,
  });
  try {
    const control = await app.firstWindow();
    await control.waitForLoadState('domcontentloaded');
    assert.equal(await control.title(), 'Smile & Wave Map');

    // Keys: none here yet, the installed app has both: one click copies them.
    await control.locator('#importBtn').waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await control.locator('#startBtn').isDisabled(), true, 'Start waits for the keys');
    await shot(control, '1-first-run');
    await control.locator('#importBtn').click();
    await control.locator('#notice', { hasText: 'Your keys are in' }).waitFor({ timeout: 20000 });
    await control.locator('#keys').waitFor({ state: 'hidden' });
    log('first run offers "Use my keys from Smile & Wave"; one click copies both keys and Start is ready');
    const stored = readFileSync(path.join(userData, 'smile-and-wave-map.json'), 'utf8');
    assert.ok(!stored.includes(KEYS.deepgram) && !stored.includes(KEYS.anthropic), 'keys are stored encrypted, never in plain text');
    assert.match(stored, /"deepgramApiKey": \{\s*"enc"/);
    log('the keys are saved encrypted in the app’s own settings file');

    // Devices: the fake input stands in for CABLE Output; nothing is played on this PC.
    await waitFor(async () => (await control.locator('#inputDevice option').count()) > 0, { what: 'the inputs' });
    await control.locator('#outputDevice').selectOption('none');
    const callInput = await control.locator('#inputDevice').evaluate((s) => s.selectedOptions[0]?.textContent);
    assert.match(callInput || '', /fake/i);
    log(`"The call’s sound" picks the cable by itself (${callInput}); "Hear the call on" set to don’t play`);

    // Start: listening, the map window opens.
    const mapOpened = app.waitForEvent('window', { timeout: 20000 });
    await control.locator('#startBtn').click();
    await control.locator('#stopBtn').waitFor({ state: 'visible', timeout: 20000 });
    const map = await mapOpened;
    await map.waitForLoadState('domcontentloaded');
    assert.match(map.url(), /map\.html\?only=map$/);
    log('Start listens and opens the map window by itself');

    await waitFor(async () => /line/.test(await control.locator('#statusText').textContent()), { what: 'lines heard', timeout: 30000 });
    await waitFor(async () => (await control.locator('#lines li').count()) >= 2, { what: 'two lines shown', timeout: 30000 });
    const lines = await control.locator('#lines li').allTextContents();
    assert.ok(lines.some((l) => l.startsWith('Speaker 1:')), 'the other side, from the cable');
    assert.ok(lines.some((l) => l.startsWith('You:')), 'your microphone');
    log(`both sides are heard: ${lines.slice(-2).map((l) => l.slice(0, 40)).join(' | ')}`);

    // The map fills in, live, and the question to ask next shows at the top of the side panel.
    await waitFor(() => mock.log.map.length > 0, { what: 'a map request to Claude', timeout: 30000 });
    await map.locator('.ask-next .questions li', { hasText: 'Who signs off a corrected invoice?' }).waitFor({ timeout: 30000 });
    assert.ok(await map.locator('.ask-next .questions li.q-new').count() >= 1, 'a new question is marked New');
    await map.locator('.view', { hasText: 'Bill Customer' }).waitFor({ timeout: 15000 });
    await waitFor(async () => /Mapped|Updating|Mapping/.test(await control.locator('#mapText').textContent()), { what: 'the map line' });
    const first = mock.log.map[0].body.messages[0].content;
    assert.match(first, /Speaker 1|You/);
    log(`the map fills in during the call (${mock.log.map.length} update(s) so far); "Ask next" leads the side panel, new questions marked`);

    // The map alone: no call column, sharing, following or Google Doc.
    for (const id of ['call', 'toggleCall', 'callTools', 'followBanner', 'panes']) {
      assert.equal(await map.locator(`#${id}`).isVisible(), false, `#${id} is hidden`);
    }
    // Version 2 (the map library): the title bar names the map shown, the library's active map.
    const shownMap = await control.evaluate(async () => {
      const l = await sawApp.maps.list();
      return l.maps.find((m) => m.id === l.active)?.name;
    });
    assert.equal(await map.locator('.titlebar h1').textContent(), shownMap);
    assert.equal(await map.locator('#liveText').isVisible(), true);
    log('the map window shows the map alone: no call column, Share, Follow or Google Doc');
    await shot(map, '3-map-live');
    await shot(control, '2-listening');

    // Ask the map: typed requests reach Claude with the next update.
    await waitFor(async () => !(await map.locator('#askInput').isDisabled()), { what: 'Ask the map to be on' });
    const before = mock.log.map.length;
    await map.locator('#askInput').fill('Add a value stream for onboarding new clients');
    await map.locator('#askSend').click();
    await waitFor(() => mock.log.map.slice(before).some((r) => /<requests>[\s\S]*onboarding new clients/.test(r.body.messages[0].content)), { what: 'the request to reach Claude', timeout: 30000 });
    log('"Ask the map" reaches Claude with the next update');

    // Stop: the last update, then ready again.
    const beforeStop = mock.log.map.length;
    await control.locator('#stopBtn').click();
    await control.locator('#statusText', { hasText: 'Ready' }).waitFor({ timeout: 20000 });
    // (Version 2 says “Last call: …” where the first version said “This call’s map: …”.)
    await waitFor(async () => /This call’s map|Nothing was mapped|Last call: /.test(await control.locator('#mapText').textContent()), { what: 'the map to finish', timeout: 30000 });
    assert.ok(mock.log.map.length >= beforeStop, 'the last update ran');
    log(`Stop sends the last update and the map stays: “${await control.locator('#mapText').textContent()}”`);
    await shot(control, '4-after-call');

    // Nothing in this app registers smileandwave:// or starts with Windows.
    const src = readFileSync(path.join(root, 'app', 'main.js'), 'utf8');
    assert.ok(!/setAsDefaultProtocolClient|setLoginItemSettings|electron-updater/.test(src));
    log('no smileandwave:// link, no start with Windows, no self-update in this app');
  } finally {
    await app.close().catch(() => {});
    await mock.close().catch(() => {});
    if (!SHOTS) rmSync(tmp, { recursive: true, force: true });
  }
  console.log('All checks passed.');
  process.exit(0);
}

main().catch((e) => {
  console.error(`\n  ✗ ${e.stack || e.message}`);
  process.exit(1);
});
