// End-to-end test for the desktop app: launches the real Electron app with a
// fake audio input (standing in for BlackHole / VB-CABLE) that plays speech,
// points the AI and voice APIs at the local mock services, and checks the
// whole loop plus the captions window, pause/stop, exports and settings.
//
//   npm run test:app            (Linux needs a display: xvfb-run -a npm run test:app)
//   SHOTS=dir npm run test:app  (also save screenshots)
//   SAW_APP_BIN=dist-app/linux-unpacked/smile-and-wave npm run test:app
//                               (test a packaged build instead of the source tree)

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSpeechWav } from '../e2e/helpers.mjs';
import { KEYS, startMockServer, U1 } from '../e2e/mock-server.mjs';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright');
const electronPath = require('electron');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;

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
const HOSTS = ['api.anthropic.com', 'api.deepgram.com', 'api.elevenlabs.io'];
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
    env: { ...process.env, SAW_USER_DATA: path.join(tmp, 'userdata'), SAW_SAVE_DIR: path.join(tmp, 'saved'), ...env },
    timeout: 30000,
  });
  const pageErrors = [];
  const consoleLines = [];
  const watch = (w) => {
    w.on('pageerror', (e) => pageErrors.push(`${w.url()}: ${e.message}`));
    w.on('console', (m) => consoleLines.push(`[${m.type()}] ${w.url().split('/').pop()}: ${m.text()}`));
  };
  const watchApp = (a) => {
    for (const w of a.windows()) watch(w);
    a.on('window', watch);
    return a;
  };
  let app = watchApp(await launchApp());

  try {
    const control = await windowByPath(app, '/app/renderer/index.html');
    const captions = await windowByPath(app, '/app/renderer/captions.html');
    await control.locator('#setupCard').waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await control.locator('#startBtn').isDisabled(), true, 'Start waits for a Deepgram key');
    assert.equal(await control.locator('#setupHide').isVisible(), false, 'the required key step cannot be skipped');
    log('app started: main window and (hidden) captions window; the setup checklist asks for keys');

    const served = await control.evaluate(async () => ({
      inside: (await fetch('/extension/manifest.json')).status,
      outside: (await fetch('/app/..%2fpackage.json')).status,
    }));
    assert.deepEqual(served, { inside: 200, outside: 404 });
    log('the app serves only its own app/ and extension/ files');

    // Keys can be pasted straight into the checklist; a key in the wrong box is caught.
    const dgStep = control.locator('#stepDeepgram');
    await dgStep.locator('input').fill(KEYS.anthropic);
    await dgStep.locator('button[type="submit"]').click();
    await dgStep.locator('.step-error', { hasText: 'Claude key' }).waitFor({ timeout: 5000 });
    await dgStep.locator('input').fill(KEYS.deepgram);
    await dgStep.locator('input').press('Enter');
    await control.locator('#stepDeepgram.done').waitFor({ timeout: 5000 });
    await control.locator('#stepClaude.open input').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await control.locator('#startBtn').isDisabled(), false, 'Start is enabled once Deepgram is set');
    const savedKey = await control.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.deepgramApiKey);
    assert.equal(savedKey, KEYS.deepgram);
    log('a Deepgram key pasted into the checklist is saved (a Claude key pasted there is caught); the next step opens');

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
    await control.locator('#stepClaude.done').waitFor({ timeout: 5000 });
    await control.locator('#origVolOut', { hasText: 'Off' }).waitFor({ timeout: 5000 });
    const inputs = await waitFor(async () => {
      const list = await control.locator('#inputDevice option').allTextContents();
      return list.some((t) => /Fake/.test(t)) && list;
    }, { what: 'audio inputs to be listed' });
    // No virtual cable on a test machine: that step stays open, and can be hidden.
    assert.equal(await control.locator('#stepCable.done').count(), 0);
    assert.match(await control.locator('#setupCount').textContent(), /2 of 3/);
    await control.locator('#setupHide').click();
    await control.locator('#setupCard').waitFor({ state: 'hidden', timeout: 5000 });
    await waitFor(async () => Number(await control.locator('#wave').getAttribute('data-level')) > 5, { what: 'the waveform to show sound coming in' });
    log(`keys saved; devices listed (${inputs.length} inputs); the waveform shows sound coming in; setup can be hidden once Deepgram is set`);

    await control.locator('#helpToggle').click();
    const os = { darwin: 'darwin', win32: 'win32' }[process.platform] || 'linux';
    await control.locator(`#routingHelp .help-os[data-os="${os}"]`).waitFor({ state: 'visible', timeout: 5000 });
    const shownHelp = await control.locator('#routingHelp .help-os:visible').count();
    assert.equal(shownHelp, 1, 'only this computer\'s routing steps are shown');
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    if (SHOTS) await control.locator('#routingHelp').screenshot({ path: path.join(SHOTS, 'app-routing-help.png') });
    await control.locator('#helpToggle').click();
    log(`"Connect Zoom or Teams" shows the ${os} routing steps`);

    await control.locator('#startBtn').click();
    await control.locator('#statusText', { hasText: 'Listening' }).waitFor({ timeout: 15000 });
    log('Start: the engine is listening to the chosen input');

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
    assert.equal(await settings.locator('#notes').isVisible(), false, 'Google live notes are extension-only');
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

    // An update: the new version opens the same user data. Nothing to re-enter, and on
    // Windows the first open installs VB-CABLE by itself (faked here: no network, no PowerShell).
    const { version } = info;
    await app.close();
    app = watchApp(await launchApp({ SAW_CABLE_FAKE: '1', SAW_CABLE_FAKE_WAIT_MS: '1500' }));
    const reopened = await windowByPath(app, '/app/renderer/index.html');
    await reopened.locator('#stepDeepgram.done').waitFor({ timeout: 10000 });
    await reopened.locator('#stepClaude.done').waitFor({ timeout: 5000 });
    assert.equal(await reopened.locator('#startBtn').isDisabled(), false, 'Start works without entering keys again');
    const kept = await reopened.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
    assert.deepEqual(
      [kept.deepgramApiKey, kept.anthropicApiKey, kept.elevenlabsApiKey, kept.settingsVersion, kept.model, kept.originalVolume],
      [KEYS.deepgram, KEYS.anthropic, KEYS.elevenlabs, 2, 'claude-haiku-5-5', 0],
    );
    log('reopened as after an update: every key kept, nothing to re-enter; settings saved as version 2 (fast model, original muted)');

    await reopened.locator('#setupCard').waitFor({ state: 'visible', timeout: 5000 });
    await reopened.locator('#cableProgress').waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await reopened.locator('#cableCredit').isVisible(), true, 'VB-Audio is credited');
    await reopened.locator('#cableText', { hasText: 'Restart your PC to finish' }).waitFor({ timeout: 20000 });
    const calls = await app.evaluate(() => globalThis.__sawCableCalls);
    assert.deepEqual(calls, [['fetch', 'https://vb-audio.com/Cable/'], ['powershell', 'install', 'VBCABLE_Setup_x64.exe']]);
    const record = await reopened.evaluate(async () => (await sawApp.cable.info()).record);
    assert.equal(record.autoTried, version);
    assert.equal(record.installedPack, 46);
    log('first open of the new version installs VB-CABLE by itself (checks vb-audio.com, runs the bundled Pack 46 setup), then asks for a restart');

    await app.close();
    app = watchApp(await launchApp({ SAW_CABLE_FAKE: '1', SAW_CABLE_FAKE_DRIVER: '3.3.1.7' }));
    const third = await windowByPath(app, '/app/renderer/index.html');
    await third.locator('#cableText', { hasText: 'Restart your PC to finish' }).waitFor({ timeout: 10000 });
    assert.equal(await third.locator('#cableInstall').isVisible(), false);
    const check = await third.evaluate(() => sawApp.cable.check());
    assert.deepEqual(check, { latest: 46, installedVersion: '3.3.1.7', updateAvailable: true });
    assert.equal((await app.evaluate(() => globalThis.__sawCableCalls)).filter((c) => c[1] === 'install').length, 0, 'no second permission prompt');
    log('the next open does not install again (still asks for the restart); an older VB-CABLE driver is offered the update');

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
