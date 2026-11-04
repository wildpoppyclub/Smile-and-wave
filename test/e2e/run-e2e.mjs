// End-to-end test: loads the unpacked extension in Chromium, captures a fake
// meeting tab and checks the whole loop: tab audio -> Deepgram (mock) ->
// Claude (mock) -> polite captions in the overlay + Deepgram voice (mock).
//
//   npm run test:e2e            (headless)
//   HEADED=1 npm run test:e2e   (watch it, needs a display)
//   SHOTS=dir npm run test:e2e  (also save screenshots to dir)

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEYS, startMockServer, U1, U2, U3a, U3b } from './mock-server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXT = path.join(root, 'extension');
const FIXTURES = path.join(root, 'test/e2e/fixtures');
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'saw-e2e-'));

let step = 0;
function log(msg) {
  step += 1;
  console.log(`  ${String(step).padStart(2)}. ${msg}`);
}

// Chromium derives an unpacked extension's id from its absolute path.
function extensionIdForPath(p) {
  const hex = createHash('sha256').update(p).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function writeSpeechWav(file, seconds = 8, rate = 24000) {
  const n = seconds * rate;
  const data = Buffer.alloc(n * 2);
  const bursts = [
    { from: 0.2, to: 2.4, f0: 230, amp: 0.55, wobble: 40 }, // agitated
    { from: 2.45, to: 2.85, f0: 120, amp: 0.2, wobble: 5 },
    { from: 3.0, to: 4.3, f0: 210, amp: 0.5, wobble: 30 },
  ];
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const b = bursts.find((x) => t >= x.from && t < x.to);
    let s = (Math.random() - 0.5) * 0.002;
    if (b) {
      const f = b.f0 + b.wobble * Math.sin(2 * Math.PI * 1.7 * t);
      phase += (2 * Math.PI * f) / rate;
      const syllables = 0.55 + 0.45 * Math.abs(Math.sin(Math.PI * 4.5 * (t - b.from)));
      const edge = Math.min(1, (t - b.from) * 30, (b.to - t) * 30);
      let v = 0;
      for (let h = 1; h <= 6; h++) v += Math.sin(phase * h) / h;
      s += v * 0.45 * b.amp * syllables * edge;
    }
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([header, data]));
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

// Reload an extension page that may still be finishing its first load.
async function freshLoad(page) {
  await page.waitForLoadState('load').catch(() => {});
  for (let attempt = 0; ; attempt++) {
    try {
      await page.goto(page.url(), { waitUntil: 'domcontentloaded', timeout: 15000 });
      return;
    } catch (e) {
      if (attempt >= 2) throw e;
    }
  }
}

async function shot(page, name, opts = {}) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), ...opts });
}

async function main() {
  console.log('Smile & Wave end-to-end test');

  // Certificates for the impersonated hosts, and the audio the fake call plays.
  const fixtures = path.join(tmp, 'fixtures');
  mkdirSync(fixtures, { recursive: true });
  writeFileSync(path.join(fixtures, 'call.html'), readFileSync(path.join(FIXTURES, 'call.html')));
  writeSpeechWav(path.join(fixtures, 'speech.wav'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem'),
    '-subj', '/CN=smile-and-wave-test',
    '-addext', 'subjectAltName=DNS:meet.google.com,DNS:api.anthropic.com,DNS:api.deepgram.com,DNS:api.elevenlabs.io',
  ], { stdio: 'ignore' });
  const mock = await startMockServer({
    cert: readFileSync(path.join(tmp, 'cert.pem')),
    key: readFileSync(path.join(tmp, 'key.pem')),
    fixturesDir: fixtures,
  });
  log(`mock services on 127.0.0.1:${mock.port}`);

  const extId = extensionIdForPath(EXT);
  const hosts = ['meet.google.com', 'api.anthropic.com', 'api.deepgram.com', 'api.elevenlabs.io'];
  const launch = (profile, extraArgs = []) =>
    chromium.launchPersistentContext(path.join(tmp, profile), {
      channel: 'chromium',
      headless: !process.env.HEADED,
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: SHOTS ? 2 : 1,
      args: [
        `--disable-extensions-except=${EXT}`,
        `--load-extension=${EXT}`,
        `--allowlisted-extension-id=${extId}`, // lets the test call tabCapture without clicking the toolbar
        `--host-resolver-rules=${hosts.map((h) => `MAP ${h} 127.0.0.1:${mock.port}`).join(', ')}`,
        '--ignore-certificate-errors',
        '--no-proxy-server',
        '--autoplay-policy=no-user-gesture-required',
        ...extraArgs,
      ],
    });
  // Note: --use-fake-device-for-media-stream breaks tab capture ("Requested device
  // not found"), so the microphone test runs in a second browser further down.
  let context = await launch('profile');

  try {
    const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 15000 }));
    const actualId = new URL(sw.url()).host;
    assert.equal(actualId, extId, 'extension id matches the allowlisted id');
    log(`extension loaded (${extId})`);

    // First install opens the settings page.
    const options = await waitFor(() => context.pages().find((p) => p.url().includes('/options/options.html')), { what: 'settings page on install' });
    await options.waitForLoadState('domcontentloaded');
    log('settings page opened on install');

    await sw.evaluate(async (keys) => {
      await chrome.storage.local.set({
        settings: {
          deepgramApiKey: keys.deepgram,
          anthropicApiKey: keys.anthropic,
          ttsProvider: 'deepgram',
          model: 'claude-opus-5-5',
          softenVideo: 'off',
        },
      });
    }, KEYS);
    log('test keys saved (all API hosts are mocked)');

    const call = await context.newPage();
    await call.goto('https://meet.google.com/abc-defg-hij');
    await call.waitForFunction(() => document.getElementById('call').currentTime > 0.3, null, { timeout: 15000 });
    await call.bringToFront();
    log('fake Meet call is playing audio');

    // The extension has no "tabs" permission, so find the call tab as the active one.
    const tabId = await sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tabs.length === 1 ? tabs[0].id : null;
    });
    assert.ok(Number.isInteger(tabId), 'found the call tab');

    // Same message the popup sends after chrome.tabCapture.getMediaStreamId().
    const startResp = await options.evaluate(async (id) => {
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: id });
      return chrome.runtime.sendMessage({ target: 'background', type: 'start', tabId: id, streamId, host: 'meet.google.com' });
    }, tabId);
    assert.equal(startResp?.ok, true, `start failed: ${JSON.stringify(startResp)}`);
    log('session started on the call tab');

    const overlay = call.locator('smile-and-wave-overlay');
    await overlay.locator('.root').waitFor({ timeout: 10000 });
    log('caption overlay appeared');

    const firstPolite = "I've mentioned three times now that the invoice is wrong";
    await overlay.locator('.polite', { hasText: firstPolite }).waitFor({ timeout: 20000 });
    log('first rude line arrived as a polite caption');

    await overlay.locator('.polite', { hasText: "I'm not happy with this version" }).waitFor({ timeout: 20000 });
    log('second rude line (spoken across two segments) arrived as one polite caption');

    // Speech-to-text connection
    const conn = mock.log.listen[0];
    assert.ok(conn, 'Deepgram streaming connection opened');
    assert.equal(conn.protocols, `token, ${KEYS.deepgram}`, 'key sent via the token subprotocol');
    assert.equal(conn.url.searchParams.get('encoding'), 'linear16');
    assert.equal(conn.url.searchParams.get('sample_rate'), '16000');
    assert.equal(conn.url.searchParams.get('model'), 'nova-3');
    assert.equal(conn.url.searchParams.get('diarize'), 'true');
    assert.ok(conn.bytes / 32000 > 4, `streamed ${(conn.bytes / 32000).toFixed(1)} s of tab audio`);
    log(`tab audio streamed to Deepgram (${(conn.bytes / 32000).toFixed(1)} s of 16 kHz PCM)`);

    // Claude requests
    const sentToClaude = mock.log.anthropic.map((r) => r.utterance);
    assert.ok(sentToClaude.includes(U1), 'first line sent to Claude');
    assert.ok(sentToClaude.includes(`${U3a} ${U3b}`), 'second line sent to Claude as one utterance');
    assert.ok(!sentToClaude.includes(U2), '"Yeah, okay." is passed through without an API call');
    const req = mock.log.anthropic.find((r) => r.utterance === U1);
    assert.equal(req.body.model, 'claude-opus-5-5');
    assert.equal(req.body.stream, true);
    assert.equal(req.body.fallbacks, 'default');
    assert.match(req.headers['anthropic-beta'] || '', /server-side-fallback-2026-07-01/);
    assert.equal(req.headers['anthropic-version'], '2026-10-21');
    assert.equal(req.headers.authorization, `Bearer ${KEYS.anthropic}`);
    assert.equal(req.body.output_config.effort, 'low');
    assert.equal(req.body.system[0].cache_control.type, 'ephemeral');
    assert.ok(!('temperature' in req.body));
    const second = mock.log.anthropic.find((r) => r.utterance === `${U3a} ${U3b}`);
    assert.match(second.body.messages[0].content, /<context>[\s\S]*Speaker 2: Yeah, okay\./, 'earlier lines are sent as context');
    log(`Claude got ${mock.log.anthropic.length} rewrite requests with the expected parameters`);

    const passthrough = overlay.locator('.cap', { hasText: 'Yeah, okay.' });
    await passthrough.waitFor({ timeout: 5000 });
    assert.equal(await passthrough.locator('.who').textContent(), 'Speaker 2');
    assert.equal(await passthrough.locator('.reveal').isVisible(), false, 'no "Original" link when nothing was changed');
    log('backchannel from a second speaker shown as-is, labelled Speaker 2');

    // Voice
    await waitFor(() => mock.log.speak.some((s) => /involve my lawyer/.test(s.text)), { what: 'TTS of the first rewrite' });
    const spoken = mock.log.speak.map((s) => s.text);
    assert.ok(spoken.some((t) => t.startsWith("I've mentioned three times now")), 'first sentence voiced');
    assert.ok(!spoken.some((t) => /incompetent|worst work/i.test(t)), 'nothing rude is voiced');
    const s0 = mock.log.speak.find((s) => s.text.startsWith("I've mentioned"));
    assert.equal(s0.query.model, 'aura-2-thalia-en');
    assert.equal(s0.query.encoding, 'linear16');
    assert.equal(s0.query.container, 'none');
    assert.equal(s0.auth, `Token ${KEYS.deepgram}`);
    const s1 = mock.log.speak.find((s) => s.text === 'Yeah, okay.');
    assert.ok(s1 && s1.query.model !== 'aura-2-thalia-en', 'second speaker gets a different voice');
    log(`polite version voiced sentence by sentence (${mock.log.speak.length} TTS requests)`);

    // Mood + heat chips
    const heatChip = overlay.locator('.cap', { hasText: firstPolite }).locator('.heat');
    assert.match(await heatChip.textContent(), /^\d+\/10$/);
    const moodLabel = await overlay.locator('.mood-label').textContent();
    assert.notEqual(moodLabel, 'Calm', 'mood meter moved');
    log(`heat shown per line; mood meter reads "${moodLabel}"`);

    // Reveal original
    const cap1 = overlay.locator('.cap', { hasText: firstPolite });
    assert.equal(await cap1.locator('.orig').isVisible(), false, 'original hidden by default');
    await cap1.locator('.reveal').click();
    assert.match(await cap1.locator('.orig').textContent(), /incompetent/);
    assert.equal(await cap1.locator('.orig').isVisible(), true);
    await cap1.locator('.reveal').click();
    log('original wording is hidden until "Original" is clicked');

    await call.waitForTimeout(500);
    await shot(call, 'call-overlay');

    // Popup, opened in a tab and pointed at the call tab
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 360, height: 640 });
    await popup.goto(`chrome-extension://${extId}/popup/popup.html?tab=${tabId}`);
    await popup.locator('#statusText', { hasText: 'Listening on meet.google.com' }).waitFor({ timeout: 5000 });
    assert.equal(await popup.locator('#stopBtn').isVisible(), true);
    log('popup shows the live session');
    await shot(popup, 'popup', { fullPage: true });

    // Pause / resume from the popup
    await popup.locator('#pauseBtn').click();
    await overlay.locator('.status-text', { hasText: 'Paused' }).waitFor({ timeout: 5000 });
    await popup.locator('#pauseBtn', { hasText: 'Resume' }).waitFor({ timeout: 5000 });
    await popup.locator('#pauseBtn').click();
    await overlay.locator('.status-text', { hasText: 'Listening' }).waitFor({ timeout: 5000 });
    log('pause and resume work from the popup');

    // Live settings: soften video
    await sw.evaluate(async () => {
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, softenVideo: 'always' } });
    });
    await call.waitForFunction(() => document.documentElement.classList.contains('saw-soften'), null, { timeout: 5000 });
    log('changing a setting mid-call applies immediately (video softening on)');

    // Transcript export
    const exported = await popup.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'export-transcript' }));
    assert.ok(exported.count >= 3, `transcript entries: ${exported.count}`);
    assert.match(exported.text, /Heard: {4}I've mentioned three times now/);
    assert.match(exported.text, /Original: Are you guys completely incompetent/);
    assert.match(exported.filename, /^smile-and-wave_meet\.google\.com_.*\.txt$/);
    log(`transcript export has ${exported.count} entries (heard vs. original)`);

    // Stop
    await popup.locator('#stopBtn').click();
    await waitFor(async () => (await overlay.count()) === 0, { what: 'overlay to close' });
    const offscreenLeft = await sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length);
    assert.equal(offscreenLeft, 0, 'offscreen document closed');
    await waitFor(() => conn.closeStream, { what: 'CloseStream to Deepgram' });
    assert.equal(await call.evaluate(() => document.documentElement.classList.contains('saw-soften')), false);
    log('stop closes the overlay, the audio engine and the Deepgram stream');
    await popup.close();

    // Settings page: key test and "Try it"
    await options.bringToFront();
    await freshLoad(options);
    await options.locator('#testDeepgram').click();
    await options.locator('#deepgramStatus', { hasText: 'Key works' }).waitFor({ timeout: 5000 });
    await options.locator('#tryBtn').click();
    await options.locator('#tryResult', { hasText: firstPolite }).waitFor({ timeout: 10000 });
    await options.locator('#tryMeta .chip.heat', { hasText: 'Hostility 8/10' }).waitFor({ timeout: 5000 });
    await options.locator('#tryMeta .chip', { hasText: /^done \d+ ms$/ }).waitFor({ timeout: 10000 });
    assert.match(await options.locator('#tryResult').textContent(), /involve my lawyer\.$/);
    log('settings page: Deepgram key test and "Try it" rewrite work');
    await options.setViewportSize({ width: 1280, height: 900 });
    await options.evaluate(() => window.scrollTo(0, 0));
    await shot(options, 'settings', { fullPage: true });

    // Microphone test, in a fresh browser with Chrome's fake microphone.
    await context.close();
    context = await launch('profile-mic', ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']);
    const sw2 = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 15000 }));
    await sw2.evaluate(async (keys) => {
      await chrome.storage.local.set({ settings: { deepgramApiKey: keys.deepgram, anthropicApiKey: keys.anthropic, ttsProvider: 'deepgram' } });
    }, KEYS);
    const opts2 = await waitFor(() => context.pages().find((p) => p.url().includes('/options/options.html')), { what: 'settings page' });
    await freshLoad(opts2);
    const listenBefore = mock.log.listen.length;
    await opts2.locator('#micBtn').click();
    await opts2.locator('.mic-line', { hasText: firstPolite }).waitFor({ timeout: 20000 });
    await opts2.locator('#micBtn', { hasText: 'Stop microphone test' }).click();
    await waitFor(() => mock.log.listen.length > listenBefore && mock.log.listen.at(-1).closeStream, { what: 'mic test to close its stream' });
    log('microphone test runs the full pipeline in the settings page');

    console.log(`\nAll checks passed (${step} steps).`);
  } finally {
    await context.close().catch(() => {});
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('\nE2E FAILED:', e);
  process.exitCode = 1;
});
