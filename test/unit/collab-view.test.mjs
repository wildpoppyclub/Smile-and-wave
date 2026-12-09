import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_FACES, FOLLOW_KEY, initials, avatarHue, personHue, personTitle, faces, relTime, fullTime, lastActivity, threadGroups, isNewTo,
  unseenCount, newestActivity, replyAction, commentTarget, targetLabel, shareRows, shareMessage, isEmail, notesStatus,
  keepSelection, isDocsUrl, parseFollowLink, followOf, linkPlan, hostName, hasSnapshot, followBanner,
  shareCopy, hostQuiet, STALE_MS, mapOffView, MAP_START_MS,
} from '../../extension/map/collab-view.js';
import { snapshotParts, sharedSource, callSource, SNAPSHOT_KEYS } from '../../extension/map/workspace-source.js';
import { buildSnapshot } from '../../extension/lib/workspace-share.js';
import { docUrl } from '../../extension/lib/gdocs.js';

// Local times, so the tests read the same in any time zone.
const at = (h, m, s = 0, day = 7, month = 11, year = 2026) => new Date(year, month, day, h, m, s).getTime();
const NOTES_ID = '1sAwNotesDocTest000000000000000000000000ab';
const WS_ID = '1sAwWorkspaceDocTest0000000000000000000000';
const MIN = 60000;

// ---------- people ----------

test('initials: first and last word, letters only', () => {
  assert.equal(initials('Priya Shah'), 'PS');
  assert.equal(initials('priya'), 'P');
  assert.equal(initials('sam.lee'), 'SL');
  assert.equal(initials('Ana María de la Cruz'), 'AC');
  assert.equal(initials('  "Zoë"  Ångström '), 'ZÅ');
  assert.equal(initials(''), '?');
  assert.equal(initials('!!!'), '?');
  assert.equal(initials(null), '?');
});

test('colours: 0-359, spread out, and one per person wherever they show', () => {
  assert.equal(avatarHue('here-priya'), avatarHue('here-priya'));
  const hues = ['a', 'b', 'here-sam', 'here-priya', 'here-alex', ''].map(avatarHue);
  for (const h of hues) assert.ok(Number.isInteger(h) && h >= 0 && h < 360, `hue ${h}`);
  assert.ok(new Set(hues).size >= 5);
  // The toolbar, comments and Share know a person by name: the same name, the same colour.
  assert.equal(personHue('Priya Shah'), personHue(' priya  shah '));
  assert.notEqual(personHue('Priya Shah'), personHue('Sam Lee'));
  assert.equal(personHue(''), personHue(null));
});

test('who someone is, in a tooltip', () => {
  assert.equal(personTitle({ name: 'Priya Shah', role: 'host' }), 'Priya Shah · host');
  assert.equal(personTitle({ name: 'Sam Lee', role: 'guest', me: true }), 'Sam Lee (you)');
  assert.equal(personTitle({ name: 'Sam Lee', role: 'host', me: true }), 'Sam Lee · host (you)');
  assert.equal(personTitle({ name: '  ' }), 'Someone');
});

test('faces: everyone up to five, then four and "+n"', () => {
  const people = (n) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `Person ${String.fromCharCode(65 + i)}`, role: i === 0 ? 'host' : 'guest', me: i === 1 }));
  const three = faces(people(3));
  assert.equal(three.shown.length, 3);
  assert.equal(three.more, 0);
  assert.deepEqual(three.shown.map((f) => f.initials), ['PA', 'PB', 'PC']);
  assert.equal(three.shown[0].host, true);
  assert.equal(three.shown[1].me, true);
  assert.equal(three.shown[1].hue, personHue('Person B'));
  assert.equal(three.label, '3 people here: Person A · host, Person B (you), Person C');
  assert.equal(faces(people(MAX_FACES)).shown.length, MAX_FACES);
  const seven = faces(people(7));
  assert.equal(seven.shown.length, MAX_FACES - 1);
  assert.equal(seven.more, 3);
  assert.equal(seven.moreTitle, 'Person E, Person F, Person G');
  assert.equal(faces([{ id: 'x', name: 'Solo' }]).label, '1 person here: Solo');
  assert.deepEqual(faces(null), { shown: [], more: 0, moreTitle: '', label: '' });
  assert.equal(faces([{ name: 'no id' }]).shown.length, 0);
});

// ---------- times ----------

test('relative times', () => {
  const now = at(14, 30);
  assert.equal(relTime(now - 10000, now), 'just now');
  assert.equal(relTime(now + 5000, now), 'just now');
  assert.equal(relTime(now - 50000, now), '1 min ago');
  assert.equal(relTime(now - 12 * MIN, now), '12 min ago');
  assert.equal(relTime(now - 3 * 60 * MIN, now), '3 h ago');
  assert.equal(relTime(at(22, 0, 0, 6), now), 'yesterday');
  assert.equal(relTime(at(9, 0, 0, 2), now), '2 Dec');
  assert.equal(relTime(at(9, 0, 0, 2, 11, 2025), now), '2 Dec 2025');
  assert.equal(relTime(0, now), '');
  // Just after midnight: a few hours ago was yesterday.
  assert.equal(relTime(at(22, 0, 0, 6), at(0, 30)), 'yesterday');
  assert.equal(fullTime(at(14, 5)), '7 Dec 2026, 14:05');
  assert.equal(fullTime(0), '');
});

// ---------- comments ----------

const thread = (id, o = {}) => ({ id, postId: `${id}-p`, author: 'Priya Shah', me: false, at: 0, text: '', action: '', status: 'open', quote: '', target: null, replies: [], ...o });
const reply = (id, o = {}) => ({ id, author: 'Sam Lee', me: true, at: 0, text: '', action: '', ...o });

test('threads: open ones newest first, resolved ones by their latest activity', () => {
  const t0 = at(14, 0);
  const list = [
    thread('a', { at: t0 }),
    thread('b', { at: t0 + 5 * MIN }),
    thread('c', { at: t0 - 60 * MIN, status: 'resolved', replies: [reply('c1', { at: t0 + 9 * MIN, action: 'resolve' })] }),
    thread('d', { at: t0 - 30 * MIN, status: 'resolved' }),
    null,
    { text: 'no id' },
  ];
  const g = threadGroups(list);
  assert.deepEqual(g.open.map((t) => t.id), ['b', 'a']);
  assert.deepEqual(g.resolved.map((t) => t.id), ['c', 'd']);
  assert.equal(lastActivity(list[2]), t0 + 9 * MIN);
  assert.equal(newestActivity(list.filter((t) => t && t.id)), t0 + 9 * MIN);
  assert.equal(newestActivity([]), 0);
  assert.deepEqual(threadGroups(undefined), { open: [], resolved: [] });
});

test('what is new: other people’s comments and replies since then, not your own', () => {
  const t0 = at(14, 0);
  const mine = thread('m', { me: true, author: 'Sam Lee', at: t0 + MIN });
  const theirs = thread('t', { at: t0 + MIN });
  const theirReply = thread('r', { me: true, at: t0 - MIN, replies: [reply('r1', { me: false, author: 'Alex Kim', at: t0 + 2 * MIN })] });
  const myReply = thread('q', { at: t0 - MIN, replies: [reply('q1', { at: t0 + 2 * MIN })] });
  assert.equal(isNewTo(mine, t0), false);
  assert.equal(isNewTo(theirs, t0), true);
  assert.equal(isNewTo(theirs, t0 + MIN), false);
  assert.equal(isNewTo(theirReply, t0), true);
  assert.equal(isNewTo(myReply, t0), false);
  assert.equal(unseenCount([mine, theirs, theirReply, myReply], t0), 2);
  assert.equal(unseenCount([mine, theirs, theirReply, myReply], t0 + 2 * MIN), 0);
  assert.equal(unseenCount(null, 0), 0);
});

test('replies that resolve or reopen, and element chips', () => {
  assert.equal(replyAction({ action: 'resolve' }), 'marked resolved');
  assert.equal(replyAction({ action: 'reopen' }), 'reopened');
  assert.equal(replyAction({ action: '' }), '');
  assert.equal(replyAction(null), '');
  assert.deepEqual(commentTarget('capability', '  Claim  Settlement '), { type: 'capability', name: 'Claim Settlement' });
  assert.equal(commentTarget('relationship', 'Serves'), null);
  assert.equal(commentTarget('stage', '  '), null);
  assert.equal(targetLabel({ type: 'orgUnit', name: 'Returns Desk' }), 'Unit · Returns Desk');
  assert.equal(targetLabel({ type: 'stage', name: 'Settle Claim' }), 'Stage · Settle Claim');
  assert.equal(targetLabel(null), '');
});

// ---------- sharing ----------

test('share rows: the owner first, then by name, with Google’s role names', () => {
  const rows = shareRows([
    { id: 'p2', type: 'user', role: 'writer', emailAddress: 'priya@example.com', displayName: 'Priya Shah' },
    { id: 'p1', type: 'user', role: 'owner', emailAddress: 'sam@example.com', displayName: 'Sam Lee' },
    { id: 'p3', type: 'user', role: 'commenter', emailAddress: 'alex@example.com', displayName: '' },
    { id: 'p4', type: 'domain', role: 'reader', domain: 'example.com' },
    { id: 'p5', type: 'anyone', role: 'reader' },
    { id: 'p6', type: 'user', role: 'fileOrganizer', emailAddress: 'jo@example.com', displayName: 'Jo' },
    { type: 'user', role: 'reader' },
  ]);
  assert.deepEqual(rows.map((r) => r.who), ['Sam Lee', 'alex@example.com', 'Anyone at example.com', 'Anyone with the link', 'Jo', 'Priya Shah']);
  assert.deepEqual(rows.map((r) => r.roleLabel), ['Owner', 'Can comment', 'Can view', 'Can view', 'fileOrganizer', 'Can edit']);
  assert.deepEqual(rows.map((r) => r.removable), [false, true, true, true, true, true]);
  assert.equal(rows[0].email, 'sam@example.com');
  assert.equal(rows[1].email, '', 'no email twice when it is the name');
  assert.deepEqual(shareRows(null), []);
});

test('the note sent with an invitation, and email addresses', () => {
  assert.equal(shareMessage('Sam Lee'),
    'Sam Lee shared the live notes for this call with you. To follow it live in Smile & Wave, open the workspace, choose "Follow a shared call" and paste this doc\'s link.');
  assert.ok(shareMessage('').startsWith('Someone shared'));
  // A call nobody can follow live promises nothing about following.
  assert.equal(shareMessage('Sam Lee', { follow: false }), 'Sam Lee shared the live notes for this call with you (Smile & Wave).');
  assert.match(shareCopy(true).lede, /follow this call live/);
  assert.match(shareCopy(true).hint, /Follow a shared call/);
  assert.doesNotMatch(shareCopy(false).lede, /can follow/);
  assert.match(shareCopy(false).lede, /can’t be followed live/);
  assert.match(shareCopy(false).lede, /Settings ▸ Live notes/, 'and how to change that next time');
  assert.doesNotMatch(shareCopy(false).hint, /Follow a shared call/);
  assert.ok(isEmail(' jo@example.com '));
  assert.ok(!isEmail('jo'));
  assert.ok(!isEmail('jo@example'));
  assert.ok(!isEmail('jo smith@example.com'));
});

// ---------- team notes ----------

test('team notes status: trouble, read-only and why, saving, saved', () => {
  const tn = { text: 'x', found: true, editable: true, why: '', saving: false, savedAt: 0, error: '' };
  assert.deepEqual(notesStatus(tn), { kind: '', text: '' });
  assert.deepEqual(notesStatus({ ...tn, saving: true }), { kind: 'saving', text: 'Saving…' });
  assert.deepEqual(notesStatus({ ...tn, savedAt: 100 }, { typedAt: 200 }), { kind: 'saving', text: 'Saving…' });
  assert.deepEqual(notesStatus({ ...tn, savedAt: 300 }, { typedAt: 200 }), { kind: 'saved', text: 'Saved' });
  assert.deepEqual(notesStatus({ ...tn, error: 'Could not save: offline.' }), { kind: 'error', text: 'Could not save: offline.' });
  assert.deepEqual(notesStatus({ ...tn, editable: false, why: 'Only editors can type here.' }), { kind: 'readonly', text: 'Only editors can type here.' });
  assert.equal(notesStatus({ ...tn, editable: false }).kind, 'readonly');
  assert.deepEqual(notesStatus(null), { kind: '', text: '' });
});

test('the caret stays put in the text when someone else types', () => {
  const a = 'Agenda\nClaims desk: photos';
  // Someone adds a line at the top: the caret moves along with the text.
  const top = `Monday\n${a}`;
  assert.deepEqual(keepSelection({ start: a.length, end: a.length }, a, top), { start: top.length, end: top.length });
  // Someone types after the caret: it stays.
  const after = `${a} today`;
  assert.deepEqual(keepSelection({ start: 6, end: 6 }, a, after), { start: 6, end: 6 });
  // A selection keeps both ends.
  assert.deepEqual(keepSelection({ start: 7, end: 18 }, a, top), { start: 14, end: 25 });
  // Someone deletes the text around the caret: it goes to where the change ends.
  const cut = 'Agenda\nphotos';
  assert.deepEqual(keepSelection({ start: 10, end: 10 }, a, cut), { start: 7, end: 7 });
  // Out of range: clamped.
  assert.deepEqual(keepSelection({ start: 99, end: -3 }, 'abc', 'abc'), { start: 3, end: 0 });
  // Changes on both sides of the caret, at once: it stays with its own word.
  const both = 'one two three';
  const edited = 'zero one two three four';
  assert.deepEqual(keepSelection({ start: 4, end: 7 }, both, edited), { start: 9, end: 12 }, '"two" stays selected');
  assert.equal(edited.slice(9, 12), 'two');
  // A change far after the caret doesn't move it, however much changed before it elsewhere.
  const long = `${'a'.repeat(50)} caret ${'b'.repeat(50)}`;
  const changed = `X${long.slice(1, 40)}${long.slice(40, 90)}Y${long.slice(91)}`;
  assert.deepEqual(keepSelection({ start: 51, end: 56 }, long, changed), { start: 51, end: 56 });
  assert.equal(changed.slice(51, 56), 'caret');
});

// ---------- links and following ----------

test('only Google Docs links are opened', () => {
  assert.ok(isDocsUrl(docUrl(NOTES_ID)));
  assert.ok(!isDocsUrl('http://docs.google.com/document/d/x'));
  assert.ok(!isDocsUrl('https://docs.google.com.evil.example/x'));
  assert.ok(!isDocsUrl('javascript:alert(1)'));
  assert.ok(!isDocsUrl('https://docs.google.com/a b'));
  assert.ok(!isDocsUrl(null));
});

test('a pasted link to follow', () => {
  assert.deepEqual(parseFollowLink(` ${docUrl(NOTES_ID)} `), { id: NOTES_ID, link: docUrl(NOTES_ID) });
  assert.deepEqual(parseFollowLink(NOTES_ID), { id: NOTES_ID, link: NOTES_ID });
  assert.equal(parseFollowLink('').error, 'Paste the link to the call’s Google Doc.');
  assert.match(parseFollowLink('https://example.com/doc').error, /doesn’t look like a Google Docs link/);
  assert.match(parseFollowLink('https://docs.google.com/document/d/short/edit').error, /doesn’t look like/);
  assert.equal(FOLLOW_KEY, 'workspaceFollow');
  assert.deepEqual(followOf({ link: docUrl(NOTES_ID), title: ' Call  notes ', at: 5 }), { link: docUrl(NOTES_ID), title: 'Call notes', at: 5 });
  assert.equal(followOf({ link: 'nope' }), null);
  assert.equal(followOf('x'), null);
  assert.equal(followOf(null), null);
});

test('which link the page keeps', () => {
  const follow = { link: docUrl(NOTES_ID), title: '', at: 1 };
  assert.deepEqual(linkPlan({ follow }), { key: `follow|${NOTES_ID}`, notesId: NOTES_ID, workspaceId: '', role: 'guest', following: true });
  // Following wins over this device's own call.
  const own = { doc: { url: docUrl(WS_ID), documentId: NOTES_ID, workspaceId: WS_ID, role: 'owner' } };
  assert.equal(linkPlan({ follow, callView: own }).following, true);
  assert.deepEqual(linkPlan({ callView: own }), { key: `host|${NOTES_ID}|${WS_ID}`, notesId: NOTES_ID, workspaceId: WS_ID, role: 'host', following: false });
  const contributor = linkPlan({ callView: { doc: { documentId: NOTES_ID, role: 'contributor' } } });
  assert.equal(contributor.role, 'guest');
  assert.equal(contributor.workspaceId, '');
  assert.notEqual(contributor.key, linkPlan({ callView: own }).key);
  // The workspace doc turning up makes the link again.
  assert.notEqual(linkPlan({ callView: { doc: { documentId: NOTES_ID, role: 'owner' } } }).key, linkPlan({ callView: own }).key);
  assert.equal(linkPlan({ callView: { doc: { url: docUrl(NOTES_ID) } } }), null, 'no documentId, no link');
  assert.equal(linkPlan({ callView: { doc: null } }), null);
  assert.equal(linkPlan({ follow: { link: 'nope' } }), null);
  assert.equal(linkPlan(), null);
});

test('the following banner says who, which call and how it is going', () => {
  const follow = { link: docUrl(NOTES_ID), title: 'Saved title', at: 1 };
  const people = [{ id: 'h', name: 'Priya Shah', role: 'host', me: false }, { id: 'm', name: 'Sam Lee', role: 'guest', me: true }];
  const ok = { ok: true, canFollow: true, followWhy: '' };
  const snapshot = { v: 1, kind: 'saw-workspace', at: 5, doc: { title: 'Call notes · 7 Dec' }, host: { name: 'Priya Shah' } };

  let b = followBanner({ follow, state: null, google: null });
  assert.deepEqual(b, { who: 'Following a shared call', title: 'Saved title', note: 'Connecting…', kind: '' });
  b = followBanner({ follow, state: { status: 'live', people, snapshot: { v: 1, kind: 'saw-workspace', at: 0 } }, google: ok });
  assert.equal(b.who, 'Following Priya Shah’s call');
  assert.equal(b.note, 'Waiting for Priya Shah to share the call…');
  b = followBanner({ follow, state: { status: 'live', people: [], snapshot: null }, google: ok });
  assert.equal(b.note, 'Waiting for the host to share the call…');
  // A new workspace doc names its call notes before anything is shared: the call's name shows while waiting.
  b = followBanner({ follow, state: { status: 'live', people: [], snapshot: { v: 1, kind: 'saw-workspace', at: 0, doc: { id: NOTES_ID, title: 'Call notes · 7 Dec' } } }, google: ok });
  assert.deepEqual([b.title, b.note, b.kind], ['Call notes · 7 Dec', 'Waiting for the host to share the call…', '']);
  b = followBanner({ follow, state: { status: 'live', people, snapshot, notes: { title: 'Doc title' } }, google: ok });
  assert.deepEqual(b, { who: 'Following Priya Shah’s call', title: 'Call notes · 7 Dec', note: '', kind: '' });
  b = followBanner({ follow, state: { status: 'live', people, snapshot, error: 'Could not refresh: offline.' }, google: ok });
  assert.deepEqual([b.note, b.kind], ['Could not refresh: offline.', 'warn']);
  b = followBanner({ follow, state: { status: 'missing', people, snapshot: null, error: 'Nothing to follow yet.' }, google: ok });
  assert.deepEqual([b.note, b.kind], ['Nothing to follow yet.', 'error']);
  b = followBanner({ follow, state: { status: 'error', people: [] }, google: ok });
  assert.deepEqual([b.note, b.kind], ['Could not open the shared call.', 'error']);
  b = followBanner({ follow, state: null, google: { ok: false, error: 'Connect Google first.' } });
  assert.deepEqual([b.note, b.kind], ['Connect Google first.', 'error']);
  b = followBanner({ follow, state: null, google: { ok: true, canFollow: false, followWhy: 'Not in the desktop app.' } });
  assert.deepEqual([b.note, b.kind], ['Not in the desktop app.', 'error']);
  b = followBanner({ follow, state: { status: 'lost', people: [], snapshot: null, error: 'You no longer have access to this call.' }, google: ok });
  assert.deepEqual([b.note, b.kind], ['You no longer have access to this call.', 'error'], 'access gone is said as such');

  assert.equal(hostName({ people }), 'Priya Shah');
  assert.equal(hostName({ people: [{ name: 'Sam Lee', role: 'host', me: true }] }), '', 'not yourself');
  assert.equal(hostName({ snapshot, people: [] }), 'Priya Shah');
  assert.equal(hasSnapshot({ snapshot }), true);
  assert.equal(hasSnapshot({ snapshot: { at: 0 } }), false);
  assert.equal(hasSnapshot(null), false);
});

test('followers are told when the host has gone quiet mid-call, not when the call is just quiet', () => {
  const follow = { link: docUrl(NOTES_ID), title: '', at: 1 };
  const ok = { ok: true, canFollow: true, followWhy: '' };
  const t = at(10, 0);
  const snap = (state) => ({ v: 1, kind: 'saw-workspace', at: t - 10 * MIN, host: { name: 'Priya Shah' }, call: { state } });
  const live = (seenAt, state = 'live') => ({ status: 'live', people: [], snapshot: snap(state), seenAt });
  // The host writes at least once a minute, so a short silence is nothing.
  assert.equal(hostQuiet(live(t - MIN), t), 0);
  assert.equal(followBanner({ follow, state: live(t - MIN), google: ok, now: t }).note, '');
  // Past STALE_MS without a word: a warning that says how long.
  assert.equal(hostQuiet(live(t - STALE_MS - 1), t), STALE_MS + 1);
  const b = followBanner({ follow, state: live(t - 4 * MIN), google: ok, now: t });
  assert.equal(b.kind, 'warn');
  assert.equal(b.note, 'Nothing new from Priya Shah’s Smile & Wave for 4 minutes: their computer may be asleep or offline. This shows the call as it was.');
  assert.equal(hostQuiet(live(t - 9 * MIN, 'paused'), t), 9 * MIN, 'paused calls are written too');
  // An ended call has nothing more to say; nor does one not shared yet.
  assert.equal(hostQuiet(live(t - 30 * MIN, 'ended'), t), 0);
  assert.equal(hostQuiet({ status: 'live', snapshot: null, seenAt: 1 }, t), 0);
  assert.equal(hostQuiet({ status: 'live', snapshot: snap('live'), seenAt: 0 }, t), 0, 'not read yet');
  // A read error says more than the silence it causes.
  assert.equal(followBanner({ follow, state: { ...live(t - 9 * MIN), error: 'Updates from the call are paused: offline.' }, google: ok, now: t }).note,
    'Updates from the call are paused: offline.');
});

test('right-to-left overrides in names never reach the page', () => {
  const sneaky = 'Sam\u202Eevil\u202C Lee';
  assert.equal(personTitle({ name: sneaky, role: 'host' }), 'Samevil Lee · host');
  assert.equal(hostName({ snapshot: { host: { name: 'A\u2067B\u2069' } } }), 'AB');
  assert.equal(initials('\u202EPriya Shah'), 'PS');
  assert.equal(shareRows([{ id: 'p', type: 'user', role: 'writer', displayName: 'Jo\u202Dx', emailAddress: 'jo@example.com' }])[0].who, 'Jox');
});

// ---------- the followed call as the page's source ----------

const MAP = {
  version: 1,
  enterprises: [{ id: 'ent-a', name: 'Northline', description: '', status: 'stated', discussions: ['d-live'], firstSeen: 1, lastSeen: 1 }],
  orgUnits: [], capabilities: [
    { id: 'cap-a', name: 'Claim Settlement', enterprise: 'ent-a', parent: '', level: 1, description: '', orgUnits: [], status: 'stated', discussions: ['d-live'], firstSeen: 1, lastSeen: 1 },
    { id: 'cap-b', name: 'Private Thing', enterprise: 'ent-a', parent: '', level: 1, description: '', orgUnits: [], status: 'stated', discussions: ['d-old'], firstSeen: 1, lastSeen: 1 },
  ],
  valueStreams: [], relationships: [],
  discussions: [
    { id: 'd-live', title: 'Live call', startedAt: 10, endedAt: 0, source: 'meet', boundary: { enterprises: ['ent-a'], inside: ['cap-a'], scope: '' } },
    { id: 'd-old', title: 'Old call', startedAt: 1, endedAt: 2, source: 'meet', boundary: { enterprises: ['ent-a'], inside: ['cap-b'], scope: '' } },
  ],
};

function snap(now = at(14, 10), o = {}) {
  return buildSnapshot({
    doc: { id: 'not-the-followed-doc-0000000000', url: 'https://evil.example/doc', title: 'Call notes · 7 Dec' },
    host: { name: 'Priya Shah' },
    call: { state: 'live', startedAt: at(14, 5), title: 'Call · 7 Dec', host: 'meet.google.com', discussionId: 'd-live', notes: true },
    notes: 'Summary\nTwelve pallets.',
    lines: [
      { at: at(14, 6), id: 'cap-1', speakerLabel: 'Speaker 1', polite: 'Calm words.', original: 'Angry words!', heat: 5.6 },
      { at: at(14, 7), id: 'mic-1', speakerLabel: 'You', polite: 'My own words.', original: 'My own words.', self: true },
      { at: at(14, 8), id: 'mic-2', speakerLabel: 'Priya', polite: 'Named words.', original: 'Named words.', self: true },
    ],
    map: MAP,
    live: { discussionId: 'd-live', state: 'updated', message: '', at: now, lastChanges: { added: ['cap-a'], touched: [], removed: [], at: now } },
    includeOriginals: true,
    now,
    ...o,
  });
}

const linkState = (snapshot, o = {}) => ({ status: 'live', notes: { id: NOTES_ID, url: docUrl(NOTES_ID), title: 'Doc title' }, snapshot, people: [], comments: [], ...o });

test('a followed call as the page’s snapshot keys', () => {
  const p = snapshotParts(linkState(snap()));
  assert.deepEqual(Object.keys(p).sort(), [...SNAPSHOT_KEYS].sort());
  assert.deepEqual(p.map.discussions.map((d) => d.id), ['d-live'], 'only this call’s part of the map');
  assert.deepEqual(p.map.capabilities.map((c) => c.id), ['cap-a']);
  assert.equal(p.live.discussionId, 'd-live');
  assert.equal(p.live.state, 'updated');
  assert.equal(p.callView.state, 'live');
  assert.equal(p.callView.discussionId, 'd-live');
  assert.equal(p.callView.startedAt, at(14, 5));
  assert.equal(p.callView.notes, true);
  assert.equal(p.callView.transcript, true);
  assert.equal(p.callView.linesTotal, 3);
  // The doc is the one being followed, never the snapshot's own link.
  assert.deepEqual(p.callView.doc, { url: docUrl(NOTES_ID), title: 'Call notes · 7 Dec', documentId: NOTES_ID });
  assert.equal(p.lastNotes, 'Summary\nTwelve pallets.');
  assert.equal(p.transcript.length, 3);
  assert.equal(p.transcript[0].original, 'Angry words!');
  // The host's own lines are the host's, under their name, not "You".
  assert.equal(p.transcript.some((l) => l.self), false);
  assert.equal(p.transcript[1].speakerLabel, 'Priya Shah');
  assert.equal(p.transcript[2].speakerLabel, 'Priya');
});

test('nothing shared yet: an empty call', () => {
  const empty = { map: null, live: null, callView: null, lastNotes: '', transcript: [] };
  assert.deepEqual(snapshotParts(linkState({ v: 1, kind: 'saw-workspace', at: 0 })), empty);
  // A new workspace doc names its call notes doc from the start (at: 0): still nothing of the call to show.
  assert.deepEqual(snapshotParts(linkState({ v: 1, kind: 'saw-workspace', at: 0, doc: { id: NOTES_ID, url: docUrl(NOTES_ID), title: 'Call notes · 7 Dec' } })), empty);
  assert.deepEqual(snapshotParts(linkState(null)), empty);
  assert.deepEqual(snapshotParts(null), empty);
  // A snapshot without this call's map still shows its notes and lines.
  const p = snapshotParts(linkState(snap(at(14, 10), { map: null })));
  assert.equal(p.map, null);
  assert.equal(p.live, null);
  assert.equal(p.callView.discussionId, '');
  assert.equal(p.transcript.length, 3);
});

test('the shared source: everything once, then only what changed', async () => {
  let fn = null;
  let unsubscribed = 0;
  const subscribe = (f) => { fn = f; f(null); return () => { unsubscribed += 1; fn = null; }; };
  const src = sharedSource(subscribe);
  assert.equal(src.kind, 'shared');
  assert.equal(src.saveMap, undefined, 'read-only');
  const got = [];
  await src.start((u, info) => got.push([u, info.initial]));
  assert.equal(got.length, 1);
  assert.equal(got[0][1], true);
  assert.deepEqual(Object.keys(got[0][0]).sort(), [...SNAPSHOT_KEYS].sort());
  assert.equal(got[0][0].callView, null);

  // Connected, nothing shared yet: nothing changes.
  fn(linkState({ v: 1, kind: 'saw-workspace', at: 0 }));
  assert.equal(got.length, 1);

  const s1 = snap(at(14, 10));
  fn(linkState(s1));
  assert.equal(got.length, 2);
  assert.equal(got[1][1], false);
  assert.deepEqual(Object.keys(got[1][0]).sort(), [...SNAPSHOT_KEYS].sort());

  // The same snapshot again (people or comments changed): nothing for the page.
  fn(linkState(s1, { people: [{ id: 'x', name: 'X' }] }));
  assert.equal(got.length, 2);

  // A newer snapshot with one more line: only the transcript and call (its line count) change.
  const s2 = structuredClone(s1);
  s2.at += 5000;
  s2.lines.push({ at: at(14, 9), id: 'cap-2', speakerLabel: 'Speaker 1', polite: 'More.' });
  s2.linesTotal += 1;
  fn(linkState(s2));
  assert.equal(got.length, 3);
  assert.deepEqual(Object.keys(got[2][0]).sort(), ['callView', 'transcript']);

  // The link goes away: the call empties.
  fn(null);
  assert.equal(got.length, 4);
  assert.equal(got[3][0].callView, null);

  src.stop();
  assert.equal(unsubscribed, 1);
});

test('a stopped shared source stays quiet', async () => {
  const fns = [];
  const src = sharedSource((f) => { fns.push(f); return () => {}; });
  const got = [];
  await src.start((u) => got.push(u));
  src.stop();
  fns[0](linkState(snap()));
  assert.equal(got.length, 0);
});

test('callSource: the followed call while following, else this device’s own', () => {
  const subscribe = () => () => {};
  assert.equal(callSource().kind, 'local');
  assert.equal(callSource({ follow: null, subscribe }).kind, 'local');
  assert.equal(callSource({ follow: { link: docUrl(NOTES_ID) }, subscribe: null }).kind, 'local');
  assert.equal(callSource({ follow: { link: docUrl(NOTES_ID) }, subscribe }).kind, 'shared');
});

// ---------- a call nothing is mapping ----------

test('followers are told when the host’s map isn’t running, from what the snapshot already says', () => {
  const now = at(14, 10);
  const liveCall = { state: 'live', startedAt: at(14, 5), title: 'Call · 7 Dec', host: 'meet.google.com', discussionId: 'd-live', notes: true };
  const told = (s) => {
    const p = snapshotParts(linkState(s));
    return mapOffView({ callView: p.callView, live: p.live, following: true, now });
  };
  // The map is running: something mapped, or nothing yet.
  assert.equal(told(snap(now)), null);
  assert.equal(told(snap(now, { live: { discussionId: 'd-live', state: 'listening', message: '', at: now } })), null);
  // A desktop host whose map is off shares no map and no map state: the call is live all the same.
  const off = told(snap(now, { map: null, live: null }));
  assert.deepEqual(off, {
    pill: 'Listening · map off',
    title: 'The host’s map is off',
    text: 'The host’s enterprise map isn’t on for this call, so nothing is being mapped. The notes and the transcript still update.',
    settings: null,
  });
  // The extension host, switched off mid-call, goes on sharing the map as it was, with a state that ended.
  assert.deepEqual(told(snap(now, { live: { discussionId: 'd-live', state: 'ended', message: '', at: now } })), off);
  // Said from the first snapshot (the host's map is up before it shares anything), and while paused.
  assert.deepEqual(told(snap(at(14, 5) + 1000, { map: null, live: null })), off);
  assert.deepEqual(told(snap(now, { map: null, live: null, call: { ...liveCall, state: 'paused' } })), off);
  // A host without AI notes (no Claude key runs neither): only the transcript is still moving.
  assert.equal(told(snap(now, { map: null, live: null, call: { ...liveCall, notes: false } })).text,
    'The host’s enterprise map isn’t on for this call, so nothing is being mapped. The transcript still updates.');
  // Once the call has ended, or before anything is shared, there is nothing to say.
  assert.equal(told(snap(now, { map: null, live: null, call: { ...liveCall, state: 'ended', endedAt: now } })), null);
  assert.equal(told({ v: 1, kind: 'saw-workspace', at: 0 }), null);
  assert.equal(told(null), null);
});

test('the host’s own page says why its map isn’t running: off, no Claude key, or not started', () => {
  const started = at(14, 5);
  const callView = { state: 'live', startedAt: started, discussionId: '' };
  const later = started + MAP_START_MS;
  const say = (o) => mapOffView({ callView, live: null, now: later, ...o });
  // A call's map starts a moment after the call: in its first seconds nothing is said yet.
  assert.equal(say({ own: { on: false, keyed: true }, now: later - 1 }), null);
  const off = say({ own: { on: false, keyed: true } });
  assert.deepEqual([off.pill, off.title, off.settings], ['Listening · map off', 'The map is off', { hash: 'map', text: 'Open enterprise map settings' }]);
  assert.equal(off.text, 'The enterprise map is off, so this call isn’t being mapped. Turn it on in Settings ▸ Enterprise map.');
  // Switched on but without its key, "turn it on" would be a dead end.
  const key = say({ own: { on: true, keyed: false } });
  assert.deepEqual([key.pill, key.title, key.settings], ['Listening · map off', 'The map needs a Claude key', { hash: 'setup', text: 'Open API key settings' }]);
  assert.equal(key.text, 'This call isn’t being mapped: the enterprise map needs a Claude key. Add one in Settings ▸ API keys.');
  assert.equal(say({ own: { on: false, keyed: false } }).title, 'The map is off', 'the switch first: the key matters once it is on');
  // On, with a key, and still not running (it didn't start), or the settings aren't read yet.
  for (const own of [{ on: true, keyed: true }, null]) {
    const v = say({ own });
    assert.deepEqual([v.pill, v.title, v.settings.hash], ['Listening · map off', 'This call isn’t being mapped', 'map']);
    assert.match(v.text, /Settings ▸ Enterprise map.*Settings ▸ API keys/);
  }
  assert.equal(say({ callView: { ...callView, state: 'paused' }, own: { on: false, keyed: true } }).title, 'The map is off', 'paused, it still isn’t being mapped');
  // An earlier call's map state says nothing about this call; this call's own does.
  const mine = { ...callView, discussionId: 'd-2' };
  assert.equal(mapOffView({ callView: mine, live: { discussionId: 'd-1', state: 'updated' }, now: later }).pill, 'Listening · map off');
  assert.equal(mapOffView({ callView: mine, live: { discussionId: 'd-2', state: 'ended' }, now: later }).pill, 'Listening · map off');
  assert.equal(mapOffView({ callView: mine, live: { discussionId: 'd-2', state: 'listening' }, now: later }), null);
  assert.equal(mapOffView({ callView: mine, live: { discussionId: 'd-2', state: 'error', message: 'No credit left.' }, now: later }), null, 'a map in trouble says so itself');
  // No call on: nothing to say.
  assert.equal(say({ callView: { ...callView, state: 'ended' } }), null);
  assert.equal(say({ callView: null }), null);
  assert.equal(mapOffView(), null);
  // None of it uses a dash for a pause (house style for words on screen).
  for (const v of [off, key, say({ own: null }), mapOffView({ callView, live: null, following: true })]) assert.doesNotMatch(`${v.pill} ${v.title} ${v.text} ${v.settings?.text || ''}`, /[—–]/);
});
