import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTE_HEADINGS, CONTINUE_MS, noteHeading, isNoneText, parseNotes, splitOwner, sameWords, heatBand, heatLabel,
  clockTime, formatCount, transcriptRows, callSummary, callMismatch, docLink,
} from '../../extension/map/call-panel.js';
import { localSource, callSource, SNAPSHOT_KEYS } from '../../extension/map/workspace-source.js';
import { MAP_KEY, MAP_LIVE_KEY } from '../../extension/lib/enterprise-map.js';

// Local times, so the tests read the same in any time zone.
const at = (h, m, s = 0, day = 7) => new Date(2026, 11, day, h, m, s).getTime();

const NOTES = `Summary
Harvest Foods reported damaged pallets
and was billed for the full load.

Decisions
• Hold the invoice for the damaged shipment.

Action items
• Claims desk: send the photos to the insurer (today)
• You: confirm the credit (Wednesday)

Open questions
• None yet

Mood
Frustrated at first; calmer once the hold was agreed.`;

test('notes: the five headings, in order, with paragraphs and bullets', () => {
  const secs = parseNotes(NOTES);
  assert.deepEqual(secs.map((s) => s.heading), NOTE_HEADINGS);
  assert.deepEqual(secs[0].paragraphs, ['Harvest Foods reported damaged pallets and was billed for the full load.']);
  assert.deepEqual(secs[1].bullets, ['Hold the invoice for the damaged shipment.']);
  assert.deepEqual(secs[2].items.map((i) => i.kind), ['li', 'li']);
  assert.equal(secs[3].bullets[0], 'None yet');
  assert.ok(isNoneText(secs[3].bullets[0]));
  assert.deepEqual(secs[4].paragraphs, ['Frustrated at first; calmer once the hold was agreed.']);
});

test('notes: tolerant of markdown-ish headings, dashes, CRLF and text before the first heading', () => {
  const secs = parseNotes('Quick note first.\r\n\r\n## Summary:\r\nShort.\r\n\r\n**Decisions**\r\n- One\r\n* Two\r\n1. Three\r\n\r\nOpen Questions\r\n');
  assert.deepEqual(secs.map((s) => s.heading), ['', 'Summary', 'Decisions', 'Open questions']);
  assert.deepEqual(secs[0].paragraphs, ['Quick note first.']);
  assert.deepEqual(secs[2].bullets, ['One', 'Two', 'Three']);
  assert.deepEqual(secs[3].items, [], 'an empty heading is kept so it can say "None yet"');
  assert.deepEqual(parseNotes(''), []);
  assert.deepEqual(parseNotes(undefined), []);
  assert.deepEqual(parseNotes('-5 degrees at the dock'), [{ heading: '', items: [{ kind: 'p', text: '-5 degrees at the dock' }], paragraphs: ['-5 degrees at the dock'], bullets: [] }]);
});

test('notes: only the five headings count as headings', () => {
  assert.equal(noteHeading('action ITEMS'), 'Action items');
  assert.equal(noteHeading('Summary of the call'), '');
  assert.equal(noteHeading('Mood:'), 'Mood');
  for (const t of ['None yet', 'none', '(none)', 'None yet.']) assert.ok(isNoneText(t), t);
  assert.ok(!isNoneText('None of the pallets were insured'));
});

test('action items: who, then what', () => {
  assert.deepEqual(splitOwner('Claims desk: send the photos (today)'), { owner: 'Claims desk', rest: 'send the photos (today)' });
  assert.deepEqual(splitOwner('Priya (Claims Desk): call back'), { owner: 'Priya (Claims Desk)', rest: 'call back' });
  for (const t of ['Meeting at 10:30 tomorrow', 'See https://example.com/x', 'Done. Next: invoice', 'No owner here']) {
    assert.equal(splitOwner(t).owner, '', t);
  }
});

test('sameWords ignores case, punctuation and spacing only', () => {
  assert.ok(sameWords('Okay. That would help.', 'okay that would help'));
  assert.ok(sameWords('I’ve got it', "I've got it!"));
  assert.ok(!sameWords('A credit is fine', "A credit's fine"));
  assert.ok(!sameWords('I need this taken seriously.', 'Are you people completely incompetent?'));
});

test('heat bands match the rest of the app', () => {
  assert.deepEqual([null, undefined, Number.NaN, 0, 2.4, 2.5, 4.9, 5, 7.4, 7.5, 10].map(heatBand),
    ['', '', '', '', '', 'tense', 'tense', 'heated', 'heated', 'hot', 'hot']);
  assert.equal(heatLabel('hot'), 'Very heated');
  assert.equal(heatLabel(''), '');
});

test('clock, counts', () => {
  assert.equal(clockTime(at(9, 5)), '09:05');
  assert.equal(clockTime(0), '');
  assert.equal(clockTime('nope'), '');
  assert.equal(formatCount(2000), '2,000');
  assert.equal(formatCount(-3), '0');
});

test('transcript rows: what you heard, what was said, your own words, continuations', () => {
  const entries = [
    { at: at(14, 5, 4), id: 'c1', speakerLabel: 'Speaker 1', original: 'Right, so the pallets were damaged.', polite: 'Right, so the pallets were damaged.', heat: 0.5 },
    { at: at(14, 5, 30), id: 'c2', speakerLabel: 'Speaker 1', original: 'Are you completely incompetent?', polite: 'I need this taken seriously.', heat: 8.6 },
    { at: at(14, 5, 50), id: 'c3', speakerLabel: 'Speaker 1', original: 'Okay.', polite: 'Okay.', heat: 0 },
    { at: at(14, 6, 10), id: 'm1', speakerLabel: 'You', original: 'Let us hold the invoice.', polite: 'Let us hold the invoice.', heat: null, self: true },
    { at: at(14, 9, 0), id: 'm2', speakerLabel: 'You', original: 'Anything else?', polite: 'Anything else?', heat: null, self: true },
    { at: at(14, 9, 20), id: 'c4', speakerLabel: 'Speaker 2', original: 'Fine by me', polite: '', heat: 0.2 },
    { at: at(14, 9, 30), id: 'c5', speakerLabel: 'Speaker 2', original: '   ', polite: '' },
    null, 'junk',
  ];
  const { rows, total, cut } = transcriptRows(entries);
  assert.equal(total, 7);
  assert.equal(cut, 0);
  assert.deepEqual(rows.map((r) => r.key), ['c1', 'c2', 'c3', 'm1', 'm2', 'c4'], 'a line with no words is left out');
  assert.equal(rows[0].said, '', 'no "Said" when the words are the same');
  assert.equal(rows[1].text, 'I need this taken seriously.');
  assert.equal(rows[1].said, 'Are you completely incompetent?');
  assert.equal(rows[1].band, 'hot');
  assert.equal(rows[1].cont, false, 'a heated line gets its own heading');
  assert.equal(rows[2].cont, true, 'same speaker within a minute and a half continues');
  assert.equal(rows[3].self, true);
  assert.equal(rows[3].text, 'Let us hold the invoice.');
  assert.equal(rows[3].band, '', 'your own lines are not rated');
  assert.equal(rows[3].cont, false, 'a new speaker starts a new heading');
  assert.equal(rows[4].cont, false, `a gap over ${CONTINUE_MS / 1000} s starts a new heading`);
  assert.equal(rows[5].text, 'Fine by me', 'no polite version: what was said');
  assert.equal(rows[5].said, '');
  assert.equal(rows[0].time, '14:05');
});

test('transcript rows: only the last ones, with stable keys', () => {
  const entries = Array.from({ length: 450 }, (_, i) => ({ at: at(14, 0) + i * 3000, speakerLabel: `Speaker ${1 + (i % 2)}`, original: `Line ${i}`, polite: `Line ${i}` }));
  const { rows, total, cut } = transcriptRows(entries, 400);
  assert.equal(rows.length, 400);
  assert.equal(total, 450);
  assert.equal(cut, 50);
  assert.equal(rows[0].text, 'Line 50');
  assert.equal(rows.at(-1).text, 'Line 449');
  const again = transcriptRows([...entries, { at: entries.at(-1).at + 3000, speakerLabel: 'Speaker 1', original: 'Line 450', polite: 'Line 450' }], 400);
  assert.equal(again.rows.at(-2).key, rows.at(-1).key, 'keys hold as lines come in');
  const twins = transcriptRows([{ at: 5, speakerLabel: 'A', original: 'Same' }, { at: 5, speakerLabel: 'A', original: 'Same' }]);
  assert.equal(new Set(twins.rows.map((r) => r.key)).size, 2, 'identical lines still get their own keys');
  assert.deepEqual(transcriptRows(undefined), { rows: [], total: 0, cut: 0 });
});

test('call status line', () => {
  const now = at(14, 20);
  assert.deepEqual(callSummary(null, now), { state: 'none', text: 'No call yet', title: '' });
  const cv = { state: 'live', startedAt: at(14, 5), endedAt: 0, title: 'Call · 7 Dec 2026, 14:05', host: 'meet.google.com' };
  assert.equal(callSummary(cv, now).text, 'Live · since 14:05 · meet.google.com');
  assert.equal(callSummary({ ...cv, state: 'paused' }, now).text, 'Paused · since 14:05 · meet.google.com');
  assert.equal(callSummary({ ...cv, state: 'ended', endedAt: at(14, 52) }, now).text, 'Ended · 14:05–14:52 · meet.google.com');
  assert.equal(callSummary({ ...cv, state: 'ended', endedAt: at(14, 52) }, at(9, 0, 0, 9)).text, 'Ended · 7 Dec 2026, 14:05–14:52 · meet.google.com');
  assert.equal(callSummary({ ...cv, state: 'odd', host: '' }, now).state, 'ended');
  assert.equal(callSummary(cv, now).title, 'Call · 7 Dec 2026, 14:05');
});

test('the map showing another discussion than the call', () => {
  const known = new Set(['d-1', 'd-2']);
  assert.equal(callMismatch({ discussionId: 'd-2', state: 'live' }, 'd-2', known), null);
  assert.deepEqual(callMismatch({ discussionId: 'd-2', state: 'live' }, 'd-1', known), { id: 'd-2', live: true });
  assert.deepEqual(callMismatch({ discussionId: 'd-2', state: 'ended' }, 'd-1', ['d-1', 'd-2']), { id: 'd-2', live: false });
  assert.equal(callMismatch({ discussionId: 'd-9', state: 'live' }, 'd-1', known), null, 'a discussion the map does not know');
  assert.equal(callMismatch({ discussionId: '', state: 'live' }, 'd-1', known), null, 'the map is off for this call');
  assert.equal(callMismatch(null, 'd-1', known), null);
});

test('the Google Doc link: Google Docs only', () => {
  assert.deepEqual(docLink({ doc: { url: 'https://docs.google.com/document/d/abc/edit', title: 'Call notes' } }), { url: 'https://docs.google.com/document/d/abc/edit', title: 'Call notes' });
  assert.equal(docLink({ doc: { url: 'https://docs.google.com/document/d/abc/edit' } }).title, 'Google Doc');
  for (const url of ['javascript:alert(1)', 'http://docs.google.com/x', '', 'https://bad host/x', 'https://example.com/doc', 'https://docs.google.com.example.com/x']) assert.equal(docLink({ doc: { url } }), null, url);
  assert.equal(docLink({ doc: null }), null);
  assert.equal(docLink(null), null);
});

test('the local source: one full snapshot, then only what changed', async () => {
  const listeners = new Set();
  const data = { local: { [MAP_KEY]: { discussions: [] } }, session: { [MAP_LIVE_KEY]: { state: 'listening' }, lastNotes: 'Summary\nHi', transcript: [{ at: 1 }] } };
  const area = (name) => ({
    async get(keys) { return Object.fromEntries([].concat(keys).filter((k) => k in data[name]).map((k) => [k, data[name][k]])); },
    async set(items) { Object.assign(data[name], items); },
  });
  const storage = { local: area('local'), session: area('session'), onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) } };
  const got = [];
  const src = localSource(storage);
  await src.start((u, info) => got.push([u, info]));
  assert.deepEqual(Object.keys(got[0][0]).sort(), [...SNAPSHOT_KEYS].sort());
  assert.deepEqual(got[0][1], { initial: true });
  assert.equal(got[0][0].callView, null, 'a key that is not stored arrives as null');
  assert.equal(got[0][0].live.state, 'listening');

  for (const fn of listeners) fn({ transcript: { newValue: [{ at: 1 }, { at: 2 }] }, unrelated: { newValue: 1 } }, 'session');
  for (const fn of listeners) fn({ [MAP_KEY]: { newValue: { discussions: [{ id: 'd' }] } } }, 'local');
  for (const fn of listeners) fn({ settings: { newValue: {} } }, 'local');
  assert.equal(got.length, 3, 'changes to other keys are not passed on');
  assert.deepEqual(Object.keys(got[1][0]), ['transcript']);
  assert.deepEqual(got[1][1], { initial: false });
  assert.deepEqual(Object.keys(got[2][0]), ['map']);

  await src.saveMap({ discussions: [] });
  assert.deepEqual(data.local[MAP_KEY], { discussions: [] });
  src.stop();
  assert.equal(listeners.size, 0);
  assert.equal(callSource().kind, 'local');
});

test('a stopped local source stays quiet, even when its listener cannot be removed', async () => {
  // As in the desktop app, where each listener crosses the context bridge as a
  // fresh proxy and removeListener finds nothing to remove.
  const listeners = [];
  const area = { async get() { return {}; }, async set() {} };
  const storage = { local: area, session: area, onChanged: { addListener: (fn) => listeners.push(fn), removeListener() {} } };
  const got = [];
  const src = localSource(storage);
  await src.start((u) => got.push(u));
  src.stop();
  for (const fn of listeners) fn({ transcript: { newValue: [{ at: 1 }] } }, 'session');
  assert.equal(got.length, 1, 'only the first snapshot arrived');

  // Stopped before its first read came back: nothing arrives at all.
  const late = [];
  const slow = localSource(storage);
  const started = slow.start((u) => late.push(u));
  slow.stop();
  await started;
  assert.equal(late.length, 0);
});

test('the local source without storage still answers once', async () => {
  const got = [];
  await localSource(null).start((u, info) => got.push([u, info]));
  assert.deepEqual(got, [[{}, { initial: true }]]);
});
