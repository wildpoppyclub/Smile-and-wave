// "Soften my voice for others": the shared helpers, and voice-main.js (the
// script that runs in Meet's page) in real Chromium with a fake microphone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pcmToBase64, voiceOutProblem, voiceOutSettings } from '../../extension/lib/voice-out.js';

test('the softened voice always speaks, with a voice that can go into the call', () => {
  const s = voiceOutSettings({ speak: false, ttsProvider: 'browser', voicePerSpeaker: true, diarize: true, originalVolume: 40 });
  assert.equal(s.speak, true);
  assert.equal(s.ttsProvider, 'deepgram');
  assert.equal(s.voicePerSpeaker, false);
  assert.equal(s.diarize, false);
  assert.equal(s.originalVolume, 0);
  assert.equal(voiceOutSettings({ ttsProvider: 'elevenlabs', elevenlabsApiKey: 'k' }).ttsProvider, 'elevenlabs');
  assert.equal(voiceOutSettings({ ttsProvider: 'elevenlabs', elevenlabsApiKey: '' }).ttsProvider, 'deepgram');
});

test('it says why the softened voice cannot start', () => {
  assert.equal(voiceOutProblem({ voiceOut: false }), 'off');
  assert.match(voiceOutProblem({ voiceOut: true }), /Deepgram key/);
  assert.match(voiceOutProblem({ voiceOut: true, deepgramApiKey: 'k' }, 'https://zoom.us/j/1'), /Google Meet only/);
  assert.equal(voiceOutProblem({ voiceOut: true, deepgramApiKey: 'k' }, 'https://meet.google.com/abc-defg-hij'), '');
});

test('PCM goes over extension messages as base64, byte for byte', () => {
  const pcm = new Int16Array(70000).map((_, i) => (i * 37) % 65536 - 32768);
  const b64 = pcmToBase64(pcm.buffer);
  assert.deepEqual(new Int16Array(Buffer.from(b64, 'base64').buffer.slice(0)), pcm);
});

let chromium = null;
try {
  chromium = createRequire(import.meta.url)('playwright').chromium;
} catch { /* no browser here */ }

test('in Meet, the microphone is passed through, then replaced by the softened voice and back', { skip: !chromium && 'playwright not installed' }, async () => {
  const main = await readFile(new URL('../../extension/content/voice-main.js', import.meta.url), 'utf8');
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  try {
    const ctx = await browser.newContext({ permissions: ['microphone'] });
    const page = await ctx.newPage();
    await page.route('https://meet.google.com/**', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Meet</title>' }));
    await page.addInitScript(main);
    await page.goto('https://meet.google.com/abc-defg-hij');

    const level = () => page.evaluate(() => new Promise((resolve) => {
      const a = new AudioContext();
      const an = a.createAnalyser();
      a.createMediaStreamSource(window.__meetStream).connect(an);
      const buf = new Float32Array(an.fftSize);
      let peak = 0;
      const t0 = performance.now();
      (function tick() {
        an.getFloatTimeDomainData(buf);
        for (const v of buf) peak = Math.max(peak, Math.abs(v));
        if (performance.now() - t0 < 600) setTimeout(tick, 30);
        else { a.close(); resolve(peak); }
      })();
    }));
    const states = [];
    await page.exposeFunction('__state', (m) => states.push(m));
    await page.evaluate(() => window.addEventListener('message', (e) => { if (e.data?.saw === 'voice-main') window.__state(e.data); }));

    // Meet asks for the microphone with the setting on.
    await page.evaluate(() => window.postMessage({ saw: 'voice', type: 'config', wrap: true }, location.origin));
    const info = await page.evaluate(async () => {
      window.__meetStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const t = window.__meetStream.getAudioTracks()[0];
      return { n: window.__meetStream.getAudioTracks().length, label: t.label };
    });
    await page.waitForTimeout(200); // window messages arrive in a later task
    assert.equal(info.n, 1);
    assert.ok(info.label, 'the track keeps the microphone’s name');
    assert.ok(states.some((m) => m.type === 'state' && m.wrapped), 'it reports that it holds Meet’s microphone');
    assert.ok(await level() > 0.01, 'off: the real microphone goes through');

    // On: the microphone is cut, and what Smile & Wave sends is what Meet hears.
    await page.evaluate(() => window.postMessage({ saw: 'voice', type: 'mode', on: true }, location.origin));
    await page.waitForTimeout(300);
    assert.ok(await level() < 0.005, 'on, silent: nothing of the microphone goes through');
    const sendTone = () => page.evaluate(() => {
      for (let k = 0; k < 20; k++) {
        const pcm = new Int16Array(960);
        for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(12000 * Math.sin(2 * Math.PI * 440 * (k * 960 + i) / 24000));
        window.postMessage({ saw: 'voice', type: 'pcm', data: pcm.buffer }, location.origin, [pcm.buffer]);
      }
    });
    const [heard] = await Promise.all([level(), sendTone()]);
    assert.ok(heard > 0.1, `on: the softened voice goes into the call (peak ${heard})`);

    // Off again (or the session ended): the microphone is back.
    await page.evaluate(() => window.postMessage({ saw: 'voice', type: 'mode', on: false }, location.origin));
    await page.waitForTimeout(300);
    assert.ok(await level() > 0.01, 'off again: the real microphone is back');

    // Meet mutes by disabling the track: Smile & Wave is told.
    await page.evaluate(() => { window.__meetStream.getAudioTracks()[0].enabled = false; });
    await page.waitForTimeout(900);
    assert.ok(states.some((m) => m.type === 'muted' && m.muted), 'mute is reported');
  } finally {
    await browser.close();
  }
});

test('with the setting off, Meet gets its microphone untouched', { skip: !chromium && 'playwright not installed' }, async () => {
  const main = await readFile(new URL('../../extension/content/voice-main.js', import.meta.url), 'utf8');
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const page = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
    await page.route('https://meet.google.com/**', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Meet</title>' }));
    await page.addInitScript(main);
    await page.goto('https://meet.google.com/abc-defg-hij');
    await page.evaluate(() => window.postMessage({ saw: 'voice', type: 'config', wrap: false }, location.origin));
    const same = await page.evaluate(async () => {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      return s.getAudioTracks()[0].constructor.name === 'MediaStreamTrack' && !/MediaStreamAudioDestination/.test(s.getAudioTracks()[0].label);
    });
    assert.ok(same);
  } finally {
    await browser.close();
  }
});
