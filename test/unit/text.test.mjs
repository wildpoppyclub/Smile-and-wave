import { test } from 'node:test';
import assert from 'node:assert/strict';
import { soften, isBackchannel, estimateHeat } from '../../extension/lib/softener.js';
import { SentenceStream, findSentenceEnd, cleanForSpeech } from '../../extension/lib/sentences.js';
import { RewriteParser, cleanRewrite } from '../../extension/lib/rewrite-parser.js';
import { buildSystemPrompt, buildUserMessage } from '../../extension/lib/prompt.js';

test('softener removes abuse but keeps the substance', () => {
  const r = soften("Are you guys completely incompetent? I told you three times the invoice was wrong. Fix it by Friday or I'm calling my lawyer.");
  assert.match(r.text, /invoice was wrong/);
  assert.match(r.text, /Friday/);
  assert.match(r.text, /lawyer/);
  assert.doesNotMatch(r.text, /incompetent/i);
  assert.ok(r.heat >= 4, `heat ${r.heat}`);
});

test('softener strips profanity and insults', () => {
  for (const s of ['What the hell is this? This is the worst fucking work!', "You're an idiot. Just do your damn job.", 'This is bullshit, you people are useless.']) {
    const r = soften(s);
    assert.doesNotMatch(r.text, /fuck|hell|damn|idiot|bullshit|useless/i, r.text);
    assert.ok(r.text.length > 5);
  }
});

test('softener leaves polite speech alone and never returns nothing for abuse', () => {
  assert.equal(soften('Could you send me the revised quote by Thursday?').text, 'Could you send me the revised quote by Thursday?');
  assert.equal(soften('fuck you').text, "I'm frustrated.");
  assert.equal(soften('WHY IS THIS STILL BROKEN').text, 'Why is this still broken');
  assert.equal(estimateHeat('Thanks so much, that is great.'), 0);
});

test('backchannel detection', () => {
  for (const s of ['yeah', 'Okay, sure.', 'uh huh', 'Mm-hmm right', 'Thank you.']) assert.ok(isBackchannel(s), s);
  for (const s of ['yes please do that', 'No, that is wrong', 'Fix it now']) assert.ok(!isBackchannel(s), s);
});

test('sentence stream emits sentences as they complete', () => {
  const out = [];
  const s = new SentenceStream((x) => out.push(x));
  for (const chunk of ["I've men", 'tioned it three times. ', 'Please fix it by Fri', 'day, Mr. Smith. Otherwise', ' I will escalate.']) s.push(chunk);
  assert.deepEqual(out, ["I've mentioned it three times.", 'Please fix it by Friday, Mr. Smith.']);
  s.end();
  assert.deepEqual(out.at(-1), 'Otherwise I will escalate.');
});

test('sentence boundaries skip decimals and abbreviations', () => {
  assert.equal(findSentenceEnd('It costs 3.5 million. Ok', 1), 'It costs 3.5 million.'.length);
  assert.equal(findSentenceEnd('Talk to Dr. Jones today', 1), -1);
  assert.equal(cleanForSpeech('<rewrite>**Hello** there</rewrite>'), 'Hello there');
});

test('long runs without punctuation are split at clauses', () => {
  const out = [];
  const s = new SentenceStream((x) => out.push(x), { maxLength: 60 });
  s.push('We need the numbers for the north region, the south region and the west region by the end of the week and ');
  assert.ok(out.length >= 1);
  assert.ok(out[0].length <= 60);
});

test('rewrite parser reads the rating then streams text', () => {
  const heats = [];
  const texts = [];
  const p = new RewriteParser({ onHeat: (h) => heats.push(h), onText: (d) => texts.push(d) });
  for (const d of ['[', '8', '] I', "'ve mentioned", ' it three times.']) p.push(d);
  const r = p.end();
  assert.deepEqual(heats, [8]);
  assert.equal(r.heat, 8);
  assert.equal(r.text, "I've mentioned it three times.");
  assert.equal(texts.join(''), "I've mentioned it three times.");
});

test('rewrite parser tolerates lead-ins, missing ratings and quotes', () => {
  let p = new RewriteParser();
  p.push('Reply: [3] Sure.');
  assert.deepEqual(p.end(), { heat: 3, text: 'Sure.' });
  p = new RewriteParser();
  p.push('Could we talk tomorrow?');
  assert.deepEqual(p.end(), { heat: null, text: 'Could we talk tomorrow?' });
  p = new RewriteParser();
  p.push('[10/10] "Please stop."');
  assert.deepEqual(p.end(), { heat: 10, text: 'Please stop.' });
  assert.equal(cleanRewrite('<utterance>Hi there</utterance>'), 'Hi there');
});

test('system prompt reflects settings and stays stable', () => {
  const a = buildSystemPrompt({ softening: 'gracious', perspective: 'third', outputLanguage: 'Spanish', customInstructions: 'Keep "Atlas" verbatim.' });
  assert.match(a, /warm, patient and gracious/);
  assert.match(a, /third-person summary/);
  assert.match(a, /in Spanish/);
  assert.match(a, /Keep "Atlas" verbatim\./);
  assert.equal(buildSystemPrompt({}), buildSystemPrompt({}));
  assert.match(buildSystemPrompt({}), /same language the speaker used/);
});

test('user message wraps context, delivery and utterance', () => {
  const m = buildUserMessage({
    text: 'Fix <it> now',
    speakerLabel: 'Speaker 2',
    context: [{ speakerLabel: 'Speaker 1', text: 'Hello' }],
    delivery: 'Vocal delivery: loud.',
  });
  assert.match(m, /<context>[\s\S]*Speaker 1: Hello[\s\S]*<\/context>/);
  assert.match(m, /<delivery>Vocal delivery: loud\.<\/delivery>/);
  assert.match(m, /<utterance speaker="Speaker 2">\nFix it now\n<\/utterance>/);
});

test('calm ElevenLabs voices are ranked first', async () => {
  const { rankVoices, calmScore } = await import('../../extension/lib/voice-rank.js');
  const voices = [
    { voice_id: 'a', name: 'Blaze', labels: { description: 'energetic', use_case: 'advertisement' } },
    { voice_id: 'b', name: 'Clara', labels: { description: 'calm, soft', gender: 'female', use_case: 'narration' } },
    { voice_id: 'c', name: 'Plain', labels: {} },
    { voice_id: 'd', name: 'Warm Will', description: 'A warm, reassuring voice.' },
  ];
  const ranked = rankVoices(voices);
  assert.deepEqual(ranked.map((v) => v.id), ['b', 'd', 'c', 'a']);
  assert.match(ranked[0].label, /^Clara \(calm, soft, female · narration\) · recommended$/);
  assert.ok(calmScore(voices[0]) < 0);
  assert.equal(rankVoices([{ voice_id: 'x', name: 'X' }])[0].label, 'X'); // nothing calm: no "recommended"
});

test('voice character shapes the ElevenLabs request', async () => {
  const { elevenlabsBody } = await import('../../extension/lib/tts.js');
  const mellow = elevenlabsBody({ voiceCharacter: 'mellow', speechRate: 1, elevenlabsModel: 'eleven_flash_v2_5' }, 'Hello there.', 'Before.');
  assert.deepEqual(mellow, {
    text: 'Hello there.',
    model_id: 'eleven_flash_v2_5',
    voice_settings: { stability: 0.82, similarity_boost: 0.7, style: 0, use_speaker_boost: true, speed: 0.93 },
    previous_text: 'Before.',
  });
  const bright = elevenlabsBody({ voiceCharacter: 'bright', speechRate: 1.3 }, 'Hi.');
  assert.equal(bright.voice_settings.speed, 1.2); // clamped to ElevenLabs' range
  assert.equal(bright.voice_settings.stability, 0.45);
  assert.ok(!('previous_text' in bright));
  assert.equal(elevenlabsBody({ voiceCharacter: 'nonsense' }, 'x').voice_settings.stability, 0.82); // defaults to mellow
});
