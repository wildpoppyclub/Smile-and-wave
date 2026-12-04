import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Segmenter, groupBySpeaker } from '../../extension/lib/segmenter.js';
import { ToneTracker, scoreDelivery } from '../../extension/lib/tone.js';
import { wavDataOffset, int16leToFloat32, float32ToInt16 } from '../../extension/lib/pcm.js';
import { normalizeSettings, missingKeys, overlayPrefs, DEFAULT_SETTINGS, SETTINGS_VERSION } from '../../extension/lib/settings.js';
import { buildListenUrl } from '../../extension/lib/stt-deepgram.js';
import { deepgramTtsUrl, elevenlabsTtsUrl, estimateSeconds } from '../../extension/lib/tts.js';
import { temperature, moodLabel, speakerLabel } from '../../extension/lib/pipeline-utils.js';

const w = (word, start, end, speaker = 0) => ({ word, start, end, speaker });

test('segmenter flushes on pauses and speaker changes', () => {
  const out = [];
  const s = new Segmenter({ onUtterance: (u) => out.push(u), idleFlushMs: 10_000 });
  s.pushFinal({ text: 'Are you guys', words: [w('Are', 0.1, 0.3), w('you', 0.3, 0.4), w('guys', 0.4, 0.6)], start: 0, end: 0.7, speechFinal: false });
  assert.equal(out.length, 0);
  s.pushFinal({ text: 'serious?', words: [w('serious?', 0.7, 1.1)], start: 0.7, end: 1.2, speechFinal: true });
  assert.equal(out.length, 1);
  assert.equal(out[0].text, 'Are you guys serious?');
  assert.equal(out[0].speaker, 0);
  assert.equal(out[0].wordCount, 4);
  // speaker change inside one segment splits it
  s.pushFinal({ text: 'Yes. No.', words: [w('Yes.', 2, 2.3, 0), w('No.', 2.5, 2.8, 1)], start: 2, end: 3, speechFinal: true });
  assert.equal(out.length, 3);
  assert.deepEqual(out.slice(1).map((u) => [u.speaker, u.text]), [[0, 'Yes.'], [1, 'No.']]);
  s.dispose();
});

test('segmenter caps long rants', () => {
  const out = [];
  const s = new Segmenter({ onUtterance: (u) => out.push(u), softMaxWords: 5, hardMaxWords: 8, idleFlushMs: 10_000 });
  const words = Array.from({ length: 9 }, (_, i) => w(`w${i}`, i, i + 0.5));
  s.pushFinal({ text: words.map((x) => x.word).join(' '), words, start: 0, end: 9, speechFinal: false });
  assert.equal(out.length, 1);
  assert.equal(out[0].reason, 'max-words');
  assert.equal(out[0].wordCount, 9);
  // past the soft limit, a finished sentence is sent without waiting for a pause
  const more = ['One', 'two', 'three', 'four', 'five', 'six.'].map((x, i) => w(x, 10 + i, 10.4 + i));
  s.pushFinal({ text: 'One two three four five six.', words: more, start: 10, end: 16, speechFinal: false });
  assert.equal(out.length, 2);
  assert.equal(out[1].reason, 'sentence');
  s.utteranceEnd();
  assert.equal(out.length, 2);
  s.dispose();
});

test('groupBySpeaker falls back to transcript text', () => {
  const g = groupBySpeaker({ text: 'Hello there.', words: [], start: 0, end: 1 }, 2);
  assert.deepEqual(g.map((x) => [x.speaker, x.text]), [[2, 'Hello there.']]);
});

test('tone tracker scores a loud, high-pitched, fast line above a calm one', () => {
  const t = new ToneTracker({ frameSeconds: 0.032 });
  const calm = Array.from({ length: 60 }, () => ({ db: -28, f0: 120 }));
  const loud = Array.from({ length: 60 }, (_, i) => ({ db: -14, f0: 190 + (i % 7) * 25 }));
  t.addFrames(calm);
  t.addFrames(loud);
  const a = t.measure(0, 1.9, 0, 5);
  const b = t.measure(1.92, 3.8, 0, 14);
  assert.equal(a.intensity, 0);
  assert.ok(b.intensity >= 5, JSON.stringify(b));
  assert.ok(b.labels.length > 0);
  assert.match(b.description, /Vocal delivery/);
  assert.equal(scoreDelivery({ loudness: -28, pitch: 120, pitchVar: 1, rate: 2.5 }, { db: -28, f0: 120 }).intensity, 0);
});

test('pcm helpers', () => {
  const wav = new Uint8Array(44 + 4);
  wav.set([0x52, 0x49, 0x46, 0x46], 0);
  wav.set([0x57, 0x41, 0x56, 0x45], 8);
  wav.set([0x66, 0x6d, 0x74, 0x20, 16, 0, 0, 0], 12);
  wav.set([0x64, 0x61, 0x74, 0x61, 4, 0, 0, 0], 36);
  assert.equal(wavDataOffset(wav), 44);
  assert.equal(wavDataOffset(new Uint8Array([1, 2, 3, 4, 5])), 0);
  assert.equal(wavDataOffset(wav.subarray(0, 20)), -1);
  const pcm = float32ToInt16(new Float32Array([0, 0.5, -1, 1]));
  const bytes = new Uint8Array(pcm.buffer);
  const odd = new Uint8Array(bytes.length + 1);
  odd.set(bytes, 1);
  const back = int16leToFloat32(odd.subarray(1)); // unaligned view
  assert.deepEqual(Array.from(back).map((x) => Math.round(x * 100) / 100), [0, 0.5, -1, 1]);
});

test('settings normalisation clamps and drops junk', () => {
  const s = normalizeSettings({ settingsVersion: SETTINGS_VERSION, originalVolume: 7, speechRate: 'x', bogus: 1, deepgramApiKey: '  key  ', diarize: 0 });
  assert.equal(s.originalVolume, 1);
  assert.equal(s.speechRate, DEFAULT_SETTINGS.speechRate);
  assert.equal(s.deepgramApiKey, 'key');
  assert.equal(s.diarize, false);
  assert.ok(!('bogus' in s));
  assert.deepEqual(missingKeys(normalizeSettings({})), ['deepgram', 'anthropic']);
  assert.deepEqual(missingKeys(normalizeSettings({ deepgramApiKey: 'a', anthropicApiKey: 'b', ttsProvider: 'elevenlabs' })), ['elevenlabs']);
  assert.ok(!JSON.stringify(overlayPrefs(normalizeSettings({ anthropicApiKey: 'secret' }))).includes('secret'));
});

test('new installs get the fast model and no original audio', () => {
  const s = normalizeSettings(undefined);
  assert.equal(s.model, 'claude-haiku-5-5');
  assert.equal(s.originalVolume, 0);
  assert.equal(s.settingsVersion, SETTINGS_VERSION);
});

test('settings saved by 1.2 move to the fast model and keep every key', () => {
  const old = {
    anthropicApiKey: 'sk-ant-abc',
    deepgramApiKey: 'dg-123',
    elevenlabsApiKey: 'el-456',
    model: 'claude-opus-5-5',
    originalVolume: 0.1,
    ttsProvider: 'elevenlabs',
    elevenlabsVoiceId: 'voice-1',
    softening: 'gracious',
    myName: 'Sam',
  };
  const s = normalizeSettings(old);
  assert.equal(s.anthropicApiKey, 'sk-ant-abc');
  assert.equal(s.deepgramApiKey, 'dg-123');
  assert.equal(s.elevenlabsApiKey, 'el-456');
  assert.equal(s.model, 'claude-haiku-5-5');
  assert.equal(s.originalVolume, 0);
  assert.equal(s.ttsProvider, 'elevenlabs');
  assert.equal(s.elevenlabsVoiceId, 'voice-1');
  assert.equal(s.softening, 'gracious');
  assert.equal(s.myName, 'Sam');
  assert.equal(s.settingsVersion, SETTINGS_VERSION);
  // A deliberate choice made after the upgrade sticks.
  const later = normalizeSettings({ ...s, model: 'claude-opus-5-5', originalVolume: 0.2 });
  assert.equal(later.model, 'claude-opus-5-5');
  assert.equal(later.originalVolume, 0.2);
  // Sonnet users keep Sonnet.
  assert.equal(normalizeSettings({ model: 'claude-sonnet-5-5' }).model, 'claude-sonnet-5-5');
});

test('segmenter sends a finished sentence while the speaker keeps going', () => {
  const out = [];
  const s = new Segmenter({ onUtterance: (u) => out.push(u), idleFlushMs: 10_000 });
  const words = 'I told you three times the invoice was wrong.'.split(' ').map((x, i) => w(x, i * 0.3, i * 0.3 + 0.25));
  s.pushFinal({ text: 'I told you three times the invoice was wrong.', words, start: 0, end: 3, speechFinal: false });
  assert.equal(out.length, 1);
  assert.equal(out[0].reason, 'sentence');
  s.dispose();
});

test('service URLs', () => {
  const u = new URL(buildListenUrl({ language: 'en-GB', diarize: true, endpointingMs: 250 }));
  assert.equal(u.origin, 'wss://api.deepgram.com');
  assert.equal(u.pathname, '/v1/listen');
  assert.equal(u.searchParams.get('model'), 'nova-3');
  assert.equal(u.searchParams.get('encoding'), 'linear16');
  assert.equal(u.searchParams.get('sample_rate'), '16000');
  assert.equal(u.searchParams.get('endpointing'), '250');
  assert.equal(u.searchParams.get('diarize'), 'true');
  assert.equal(u.searchParams.get('language'), 'en-GB');
  assert.equal(new URL(buildListenUrl({ baseUrl: 'http://127.0.0.1:9/' })).origin, 'ws://127.0.0.1:9');
  const tts = new URL(deepgramTtsUrl({ voice: 'aura-2-thalia-en' }));
  assert.equal(tts.href, 'https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&container=none&sample_rate=24000');
  assert.match(elevenlabsTtsUrl({ voiceId: 'abc' }), /\/v1\/text-to-speech\/abc\/stream\?output_format=pcm_24000$/);
  assert.ok(Math.abs(estimateSeconds('x'.repeat(30), 1) - 2) < 1e-9);
});

test('mood helpers', () => {
  assert.equal(speakerLabel(0), 'Speaker 1');
  assert.equal(speakerLabel(undefined), 'Speaker 1');
  assert.equal(moodLabel(0), 'Calm');
  assert.equal(moodLabel(8), 'Very heated');
  assert.equal(temperature(null, 3), 3);
  assert.equal(temperature(8, 2), 7);
  assert.equal(temperature(0, 0), 0);
});

test('Deepgram timestamps map back to the stream clock across gaps', async () => {
  const { DeepgramSTT } = await import('../../extension/lib/stt-deepgram.js');
  globalThis.WebSocket ??= { OPEN: 1 };
  const stt = new DeepgramSTT({ apiKey: 'k', sampleRate: 16000 });
  const sent = [];
  stt.ws = { readyState: 1, send: (b) => sent.push(b) };
  const chunk = () => new ArrayBuffer(1600 * 2); // 100 ms
  stt.sendAudio(chunk(), 0); // stream 0.0-0.1
  stt.sendAudio(chunk(), 1600); // stream 0.1-0.2 (continuous)
  stt.sendAudio(chunk(), 16000); // after a pause: stream 1.0-1.1, Deepgram 0.2-0.3
  assert.equal(sent.length, 3);
  assert.equal(stt.toStreamTime(0.05), 0.05);
  assert.equal(stt.toStreamTime(0.15), 0.15);
  assert.ok(Math.abs(stt.toStreamTime(0.25) - 1.05) < 1e-9);
  const finals = [];
  stt.o.onFinal = (s) => finals.push(s);
  stt.handleMessage({ type: 'Results', is_final: true, speech_final: true, start: 0.2, duration: 0.1, channel: { alternatives: [{ transcript: 'Hi.', words: [{ word: 'hi', punctuated_word: 'Hi.', start: 0.21, end: 0.29, speaker: 1 }] }] } });
  assert.ok(Math.abs(finals[0].start - 1.0) < 1e-9);
  assert.ok(Math.abs(finals[0].words[0].start - 1.01) < 1e-9);
  assert.equal(finals[0].words[0].speaker, 1);
});
