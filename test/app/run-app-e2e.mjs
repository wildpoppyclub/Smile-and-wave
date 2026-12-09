// End-to-end test for the desktop app: launches the real Electron app with a
// fake audio input (standing in for BlackHole / VB-CABLE) that plays speech,
// points the AI and voice APIs at the local mock services, and checks the
// whole loop plus the captions window, pause/stop, exports and settings.
//
//   npm run test:app            (Linux needs a display: xvfb-run -a npm run test:app)
//   SHOTS=dir npm run test:app  (also save screenshots)
//   SAW_APP_BIN=dist-app/linux-unpacked/smile-and-wave npm run test:app
//                               (test a packaged build instead of the source tree)
//   WIZARD_SHOTS=dir npm run test:app
//                               (also save a screenshot of each setup wizard screen)

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSpeechWav } from '../e2e/helpers.mjs';
import { KEYS, startMockServer, U1 } from '../e2e/mock-server.mjs';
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
  const launchApp = (env = {}) => _electron.launch({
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
    ],
    env: { ...process.env, SAW_USER_DATA: path.join(tmp, 'userdata'), SAW_SAVE_DIR: path.join(tmp, 'saved'), SAW_CHROME_HAS_EXTENSION: '1', SAW_NO_LINK: '1', ...env },
    timeout: 30000,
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
    return a;
  };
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

    await control.locator('#startBtn').click();
    await control.locator('#statusText', { hasText: 'Listening' }).waitFor({ state: 'attached', timeout: 15000 }); // the Chrome steps may already cover it
    log('Start: the engine is listening to the chosen input');
    await onScreen(control, 'chrome-open');
    await control.keyboard.press('Escape');
    await control.locator('#wizard').waitFor({ state: 'hidden', timeout: 5000 });
    assert.ok(await control.locator('#statusText', { hasText: 'Listening' }).count(), 'listening carries on under the Chrome steps');
    log('Start also opens the Chrome extension steps when Chrome has no Smile & Wave (once per run); listening carries on');

    await waitFor(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.getTitle() === 'Smile & Wave captions' && w.isVisible())), { what: 'captions window to show' });
    const overlay = captions.locator('smile-and-wave-overlay');
    await overlay.locator('.root.app').waitFor({ timeout: 10000 });
    await overlay.locator('.polite', { hasText: FIRST_POLITE }).waitFor({ timeout: 25000 });
    log('floating captions window shows the polite version of the rude line');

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

    // Setup was finished: the next open goes straight to the main window, and Setup in the
    // title bar brings the wizard back (at the start, since it was finished).
    const { version } = info;
    await app.close();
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
    // built in, a browser that is already signed in to Google, and an update waiting.
    await app.close();
    app = watchApp(await launchApp({
      SAW_TEST_CABLE_LABEL: 'Fake Audio Input 1',
      SAW_GOOGLE_CLIENT_ID: 'mock-desktop.apps.googleusercontent.com',
      SAW_GOOGLE_CLIENT_SECRET: 'mock-secret',
      SAW_FAKE_BROWSER: '1',
      SAW_UPDATE_FAKE: 'ready:9.9.9',
      SAW_FAST_MAP: '1',
    }));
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
    const mapReq = await waitFor(() => mock.log.map[0], { timeout: 30000, what: 'an enterprise map request' });
    assert.equal(mapReq.body.model, 'claude-sonnet-5-5', 'the map uses Sonnet 5.5 by default');
    assert.equal(mapReq.body.stream, true);
    assert.equal(mapReq.body.output_config.format, undefined, 'plain JSON: the API refuses a strict grammar for the whole sketch');
    assert.deepEqual(mapReq.body.thinking, { type: 'between_tools' }, 'no thinking before the reply, so it comes back quickly');
    assert.equal(mapReq.headers.authorization, `Bearer ${KEYS.anthropic}`);
    assert.match(mapReq.body.messages[0].content, /<new_lines>\n[\s\S]*(incompetent|worst work)[\s\S]*<\/new_lines>/, 'the speakers\' own words, not the softened ones');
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

    await main.locator('#googleBtn', { hasText: 'Disconnect' }).click();
    await main.locator('#googleBtn', { hasText: 'Connect' }).waitFor({ timeout: 5000 });
    assert.deepEqual(mock.google.revoked, ['1//mock-refresh-1']);
    await main.locator('#updateBtn:not([disabled])').click();
    await waitFor(() => app.evaluate(() => globalThis.__sawInstalled === true), { what: 'the update to install' });
    const notes = await app.evaluate(() => globalThis.__sawNotified || []);
    assert.equal(notes.length, 1, 'one system notification per downloaded update');
    assert.match(notes[0].title, /Smile & Wave 9\.9\.9 is ready/);
    assert.match(notes[0].body, /restart/i);
    log('Disconnect revokes the Google sign-in; a system notification says the update is ready; after the call, Restart to update installs it');

    assert.deepEqual(pageErrors, [], 'no page errors');
    console.log(`\nAll checks passed (${step} steps).`);
  } catch (e) {
    const control = app.windows().find((w) => w.url().endsWith('/app/renderer/index.html'));
    if (control) {
      const shown = await control.evaluate(() => ({ error: document.getElementById('errorBox').textContent, notice: document.getElementById('noticeBox').textContent })).catch(() => null);
      if (shown) console.error('Main window error box:', JSON.stringify(shown));
    }
    if (consoleLines.length) console.error('Console:\n' + consoleLines.slice(-30).join('\n'));
    if (pageErrors.length) console.error('Page errors:\n' + pageErrors.join('\n'));
    throw e;
  } finally {
    await app.close().catch(() => {});
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('\nAPP E2E FAILED:', e);
  process.exitCode = 1;
});
