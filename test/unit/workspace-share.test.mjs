import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyUpdate, emptyMap, startDiscussion } from '../../extension/lib/enterprise-map.js';
import { docUrl } from '../../extension/lib/gdocs.js';
import { diffText, findTeamNotes, movePos, rebase, teamNotesRequests } from '../../extension/lib/team-notes.js';
import {
  HOST_RANGE, MAX_SNAPSHOT, WORKSPACE_KIND, WORKSPACE_LINK, WorkspaceLink, WorkspacePublisher, buildSnapshot, commentsAbout,
  createWorkspace, decodeRegion, elementTag, encodeRegion, firstTabBody, fitBytes, locateWorkspace, mirrorSharing, readWorkspace,
  shareWorkspace, snapshotMap, splitTag, trackPresence, unshareWorkspace, workspaceShares,
} from '../../extension/lib/workspace-share.js';
import { FakeApiError, FakeDrive } from '../mocks/fake-docs-client.mjs';

const T0 = 1765115100000;
const SLOW = { notesIdleMs: 60000 }; // tests save team notes themselves

// ---------------------------------------------------------------------------
// Two calls on one map: the second must never reach the first call's followers.

const EMPTY = {
  enterprises: [], org_units: [], relationships: [], capabilities: [], value_streams: [], remove: [],
  boundary: { scope: '', enterprises: [], inside: [], outside: [], depth: 'level_1', horizon: 'unclear' }, questions: [],
};
const cap = (id, name, enterprise) => ({
  id, name, enterprise, level: 1, parent: '', tier: 'core', description: '', org_units: [], concern_level: 'none', concern_note: '', status: 'stated',
});

function twoCalls() {
  let map = startDiscussion(emptyMap(T0), { id: 'd-1', title: 'Call 1', host: 'meet', startedAt: T0 });
  map = applyUpdate(map, { ...EMPTY, enterprises: [{ id: 'ent-acme', name: 'Acme', description: '' }], capabilities: [cap('cap-credit-check', 'Credit Check', 'ent-acme')] }, { discussionId: 'd-1', at: T0 + 1000 }).map;
  map = startDiscussion(map, { id: 'd-2', title: 'Board call', host: 'zoom', startedAt: T0 + 5000 });
  map = applyUpdate(map, { ...EMPTY, enterprises: [{ id: 'ent-globex', name: 'Globex', description: '' }], capabilities: [cap('cap-merger', 'Secret Merger', 'ent-globex')] }, { discussionId: 'd-2', at: T0 + 6000 }).map;
  return map;
}

const LINES = [
  { at: T0 + 100, id: 'c1', speakerLabel: 'Dana', original: 'This is garbage, fix the credit check.', polite: 'Could we look at the credit check?', heat: 0.7 },
  { at: T0 + 200, id: 'c2', speakerLabel: 'Me', original: 'Sure.', polite: 'Sure.', self: true },
];

/** A host with a call notes doc and its workspace doc. */
async function hosted() {
  const drive = new FakeDrive();
  const host = drive.client('host@example.com');
  const { documentId: notesId, title } = await host.createCallDoc({ title: 'Call notes · meet · 7 Dec 2026', subtitle: 'Written live by Smile & Wave.' });
  const workspaceId = await createWorkspace(host, { notesId, notesTitle: title });
  return { drive, host, notesId, workspaceId, title };
}

function publisher({ host, notesId, workspaceId, title }, call, clock) {
  return new WorkspacePublisher({
    client: host,
    notesId,
    workspaceId,
    now: () => clock.t,
    emit: (e) => (clock.events ||= []).push(e),
    snapshot: () => buildSnapshot({
      doc: { id: notesId, url: docUrl(notesId), title },
      host: { name: 'Hana' },
      call: { state: 'live', startedAt: T0, title: 'Call 1', discussionId: 'd-1', notes: true },
      notes: call.notes,
      lines: call.lines,
      map: call.map,
      now: clock.t,
    }),
  });
}

const link = (client, notesId, extra = {}) => new WorkspaceLink({ client, notesId, me: { id: 'p-anon', name: 'Anon' }, timing: SLOW, ...extra });
const hostedSnapshot = (drive, workspaceId) => readWorkspace(drive.docs.get(workspaceId).toJSON()).snapshot;

// ---------------------------------------------------------------------------

test('a workspace part is one line of JSON that a Google Doc keeps as it is', () => {
  const v = { v: 1, kind: WORKSPACE_KIND, notes: 'a\u2028b\u2029c\nd', at: 5 };
  const text = encodeRegion(v);
  assert.ok(!/[\n\u2028\u2029]/.test(text));
  assert.deepEqual(decodeRegion(text, WORKSPACE_KIND), v);
  assert.equal(decodeRegion(text, 'saw-here'), null, 'another kind of part');
  assert.equal(decodeRegion('not json', WORKSPACE_KIND), null);
  assert.equal(decodeRegion('[1]', WORKSPACE_KIND), null);
});

test('the host makes a workspace doc for the call notes, and either doc\'s link finds the call', async () => {
  const w = await hosted();
  const { drive, host, notesId, workspaceId, title } = w;
  const ws = drive.docs.get(workspaceId);
  assert.equal(ws.title, `${title} · Smile & Wave workspace`);
  assert.equal(readWorkspace(ws.toJSON()).snapshot.at, 0, 'nothing shared until the first publish');
  assert.deepEqual(drive.docs.get(notesId).namedText(`${WORKSPACE_LINK}${workspaceId}`), [title], 'the pointer sits on the title');
  assert.deepEqual(await locateWorkspace(host, docUrl(notesId)), { notesId, workspaceId, title });

  await publisher(w, { notes: '', lines: [], map: null }, { t: T0 }).tick();
  assert.deepEqual(await locateWorkspace(host, docUrl(workspaceId)), { notesId, workspaceId, title });

  const other = await host.createCallDoc({ title: 'Older call', subtitle: '' });
  assert.equal(await locateWorkspace(host, other.documentId), null);
  await assert.rejects(locateWorkspace(host, 'https://example.com/page'), /doesn't look like a Google Docs link/);
  await assert.rejects(locateWorkspace(drive.client('eve@example.com'), notesId), (e) => e.status === 404);
});

test('the host publishes the call only when it changed, and a last time when it ends', async () => {
  const w = await hosted();
  const { drive, workspaceId } = w;
  const call = { notes: 'First notes', lines: LINES.slice(0, 1), map: twoCalls() };
  const clock = { t: T0 + 10000 };
  const pub = publisher(w, call, clock);
  const writes = () => drive.calls.filter((c) => c.what === 'update' && c.id === workspaceId).length;

  await pub.tick();
  let snap = hostedSnapshot(drive, workspaceId);
  assert.equal(snap.notes, 'First notes');
  assert.equal(snap.at, clock.t);
  assert.equal(snap.host.name, 'Hana');
  assert.equal(snap.lines[0].polite, 'Could we look at the credit check?');
  const n = writes();

  clock.t += 6000;
  await pub.tick();
  assert.equal(writes(), n, 'nothing changed, nothing written');

  call.notes = 'Second notes';
  clock.t += 6000;
  await pub.tick();
  assert.equal(writes(), n + 1);
  snap = hostedSnapshot(drive, workspaceId);
  assert.equal(snap.notes, 'Second notes');

  await pub.finish();
  assert.equal(writes(), n + 2, 'one last publish as the call ends');
  await pub.tick();
  assert.equal(writes(), n + 2, 'and nothing after');
  assert.ok(clock.events.length >= 3 && clock.events.every((e) => e.kind === 'workspace' && e.state === 'published'));
});

test('the host writes its part again when someone deletes it, and stops once the doc is gone', async () => {
  const w = await hosted();
  const { drive, workspaceId } = w;
  const clock = { t: T0 };
  const pub = publisher(w, { notes: 'Notes', lines: [], map: null }, clock);
  await pub.tick();
  const ws = drive.docs.get(workspaceId);
  ws.named = ws.named.filter((r) => r.name !== HOST_RANGE); // as if someone deleted it in Google Docs
  assert.equal(hostedSnapshot(drive, workspaceId), null);

  clock.t += 60000; // time for the regular check
  await pub.tick();
  assert.equal(hostedSnapshot(drive, workspaceId).notes, 'Notes');

  drive.docs.delete(workspaceId);
  clock.t += 6000;
  await pub.tick({ force: true });
  assert.equal(pub.lost, true);
  assert.match(clock.events.at(-1).message, /Lost access/);
  const before = drive.calls.length;
  await pub.tick({ force: true });
  assert.equal(drive.calls.length, before, 'no more tries');
});

test("followers get this call's part of the map and what the doc shows of the call, nothing more", () => {
  const map = twoCalls();
  const live = { state: 'updating', message: '', at: T0 + 9, lastChanges: { added: ['cap-credit-check'], touched: [], removed: [], at: T0 + 9 } };
  const snap = buildSnapshot({ call: { discussionId: 'd-1' }, map, live, lines: LINES, now: T0 });
  const shared = snapshotMap(snap);
  assert.deepEqual(shared.discussions.map((d) => d.id), ['d-1']);
  assert.ok(shared.capabilities.some((c) => c.name === 'Credit Check'));
  const text = JSON.stringify(snap);
  for (const secret of ['Secret Merger', 'Globex', 'Board call']) assert.ok(!text.includes(secret), `${secret} stays private`);
  assert.ok(!text.includes('garbage'), 'what was really said stays private unless the doc shows it too');
  assert.deepEqual(snap.live.lastChanges.added, ['cap-credit-check']);
  assert.equal(snap.lines[0].id, 'c1');
  assert.equal(snap.lines[1].self, true);

  const withOriginals = buildSnapshot({ call: { discussionId: 'd-1' }, lines: LINES, includeOriginals: true, now: T0 });
  assert.equal(withOriginals.lines[0].original, 'This is garbage, fix the credit check.');
  assert.equal(withOriginals.lines[1].original, undefined, 'your own lines say nothing more');

  const noCall = buildSnapshot({ call: {}, map, live, now: T0 });
  assert.equal(noCall.map, null);
  assert.equal(noCall.live, null);
  assert.equal(noCall.call.discussionId, '');
});

test('a snapshot keeps under what a doc can hold: the oldest lines go first', () => {
  const many = Array.from({ length: 300 }, (_, i) => ({ at: T0 + i, speakerLabel: 'Dana', polite: `${i} `.padEnd(3000, 'x') }));
  const snap = buildSnapshot({ call: { discussionId: 'd-1' }, lines: many, map: twoCalls(), now: T0 });
  assert.ok(encodeRegion(snap).length <= MAX_SNAPSHOT);
  assert.ok(snap.lines.length > 0 && snap.lines.length < 300);
  assert.ok(snap.lines.at(-1).polite.startsWith('299 '), 'the newest line stays');
  assert.equal(snap.linesTotal, 300);
  assert.ok(snap.map, 'the map stays');
});

test('people the call is shared with follow it live and see who else has it open', async () => {
  const w = await hosted();
  const { drive, host, notesId, workspaceId } = w;
  drive.grant(notesId, 'bob@example.com', 'writer');
  drive.grant(notesId, 'cat@example.com', 'reader');
  const clock = { t: T0 + 20000 };
  await publisher(w, { notes: 'First notes', lines: LINES, map: twoCalls() }, clock).tick();
  const ws = drive.docs.get(workspaceId);
  assert.equal(ws.roleOf('bob@example.com'), 'writer', 'the workspace doc is shared like the notes');
  assert.equal(ws.roleOf('cat@example.com'), 'reader');

  const bob = link(drive.client('bob@example.com'), notesId, { me: { id: 'p-bob', name: 'Bob' }, now: () => clock.t });
  const hana = link(host, notesId, { workspaceId, role: 'host', me: { id: 'p-hana', name: 'Hana' }, now: () => clock.t });
  const cat = link(drive.client('cat@example.com'), notesId, { me: { id: 'p-cat', name: 'Cat' }, now: () => clock.t });
  try {
  await bob.start();
  assert.equal(bob.state.status, 'live');
  assert.equal(bob.state.workspace.id, workspaceId);
  assert.equal(bob.state.notes.title, w.title);
  assert.equal(bob.state.snapshot.notes, 'First notes');
  assert.deepEqual(snapshotMap(bob.state.snapshot).capabilities.map((c) => c.name), ['Credit Check']);
  assert.deepEqual(bob.state.people.map((p) => [p.name, p.me]), [['Bob', true]]);

  await hana.start();
  assert.deepEqual(hana.state.people.map((p) => [p.name, p.role, p.me]), [['Hana', 'host', true], ['Bob', 'guest', false]]);

  await cat.start();
  assert.equal(cat.state.status, 'live');
  assert.equal(cat.state.snapshot.notes, 'First notes', 'a reader follows too');
  assert.equal(cat.state.canEdit, false);
  await hana.read();
  assert.ok(!hana.state.people.some((p) => p.name === 'Cat'), 'but cannot say they are here');

  await bob.stop();
  await hana.read();
  assert.deepEqual(hana.state.people.map((p) => p.name), ['Hana'], 'Bob left');
  } finally {
    await Promise.all([bob.stop(), hana.stop(), cat.stop()]);
  }
});

test('presence counts from when this page saw it change, so a wrong clock elsewhere does no harm', () => {
  const now = T0;
  const ann = { id: 'a', name: 'Ann', at: now + 3600000 }; // her clock is an hour fast
  const ben = { id: 'b', name: 'Ben', at: now - 10000 };
  const cy = { id: 'c', name: 'Cy', at: now - 80000 }; // too long ago
  const di = { id: 'd', name: 'Di', at: now, left: true };
  let r = trackPresence(new Map(), [ann, ben, cy, di], { now, me: 'b' });
  assert.deepEqual(r.people.map((p) => p.name), ['Ben', 'Ann']);

  r = trackPresence(r.seen, [ann, ben, cy, di], { now: now + 76000, me: 'b' });
  assert.deepEqual(r.people, [], 'nobody renewed for 75 seconds');

  r = trackPresence(r.seen, [ann, { ...ben, at: now + 70000 }], { now: now + 76000, me: 'b' });
  assert.deepEqual(r.people.map((p) => p.name), ['Ben'], 'Ben renewed');
});

test("comments are the call notes doc's own threads, about the call or about one map element", async () => {
  const { drive, host, notesId, workspaceId, title } = await hosted();
  drive.grant(notesId, 'bob@example.com', 'commenter');
  const bob = link(drive.client('bob@example.com'), notesId, { workspaceId, me: { id: 'p-bob', name: 'Bob' } });
  await bob.readNotes();
  assert.equal(bob.state.canComment, true);
  await bob.comment({ text: 'Credit checks take a week, not a day.', target: { type: 'capability', name: 'Credit Check' } });
  await bob.comment({ text: 'Great call!' });
  await assert.rejects(bob.comment({ text: '  ' }), /Write a comment/);

  const notes = drive.docs.get(notesId);
  assert.equal(notes.comments.length, 2);
  assert.equal(notes.comments[0].headPost.content, '[Capability: Credit Check] Credit checks take a week, not a day.', 'Google Docs shows what it is about');
  assert.equal(notes.comments[0].plainTextQuote, title, 'anchored on the title');

  const hana = link(host, notesId, { workspaceId, role: 'host', me: { id: 'p-hana', name: 'Hana' } });
  await hana.readNotes();
  const [about, general] = hana.state.comments;
  assert.deepEqual(about.target, { type: 'capability', name: 'Credit Check' });
  assert.equal(about.text, 'Credit checks take a week, not a day.');
  assert.equal(about.author, 'Bob');
  assert.equal(about.me, false);
  assert.equal(about.status, 'open');
  assert.equal(general.target, null);
  assert.equal(general.text, 'Great call!');
  assert.deepEqual(commentsAbout(hana.state.comments, { type: 'capability', name: 'credit check' }).map((c) => c.id), [about.id]);
  assert.deepEqual(commentsAbout(hana.state.comments, { type: 'stage', name: 'Credit Check' }), [], 'another kind of element');

  await hana.reply(about.id, 'Noted, the map is fixed.');
  await hana.resolve(about.id);
  assert.equal(notes.comments[0].status, 'RESOLVED');
  await bob.readNotes();
  const thread = bob.state.comments[0];
  assert.equal(thread.status, 'resolved');
  assert.deepEqual(thread.replies.map((r) => [r.author, r.text, r.action]), [['Host', 'Noted, the map is fixed.', ''], ['Host', '', 'resolve']]);
  await bob.resolve(about.id, { reopen: true });
  assert.equal(notes.comments[0].status, 'OPEN');
  assert.equal(bob.state.comments[0].status, 'open');

  // A comment left in Google Docs on an element's name is about that element too.
  assert.equal(commentsAbout([{ target: null, quote: 'Credit Check' }], { type: 'capability', name: 'Credit Check' }).length, 1);
});

test("someone who may only read is told they can't comment, and a moved title is found again", async () => {
  const { drive, notesId, workspaceId } = await hosted();
  drive.grant(notesId, 'cat@example.com', 'reader');
  drive.grant(notesId, 'bob@example.com', 'commenter');
  const cat = link(drive.client('cat@example.com'), notesId, { workspaceId });
  await assert.rejects(cat.comment({ text: 'Hello?' }), /not comment on it/);
  assert.equal(cat.state.canComment, false);

  const bob = link(drive.client('bob@example.com'), notesId, { workspaceId });
  await bob.comment({ text: 'One' });
  bob.anchor = { startIndex: 5000, endIndex: 5010 }; // the title moved since
  await bob.comment({ text: 'Two' });
  assert.deepEqual(drive.docs.get(notesId).comments.map((c) => c.headPost.content), ['One', 'Two']);
});

test('comments are read in whichever view Google accepts, and their absence is said', async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  await link(host, notesId, { workspaceId }).comment({ text: 'Hi' });

  drive.fail = (what, _who, params) => (what === 'get' && params?.commentsViewMode === 'COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS' ? new FakeApiError(400, 'Invalid value') : null);
  const a = link(host, notesId, { workspaceId });
  await a.readNotes();
  assert.equal(a.state.comments.length, 1);
  assert.equal(a.commentsMode, 1);

  drive.fail = (what, _who, params) => (what === 'get' && params?.commentsViewMode ? new FakeApiError(400, 'Invalid value') : null);
  const b = link(host, notesId, { workspaceId });
  await b.readNotes();
  assert.equal(b.state.commentsOn, false);
  assert.equal(b.state.teamNotes.found, true, 'team notes still come through');
});

test('sharing a call shares both docs alike; the workspace doc is shared without emails', async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  await shareWorkspace(host, { notesId, workspaceId }, { email: 'bob@example.com', role: 'commenter', notify: true, message: 'Join' });
  assert.equal(drive.docs.get(notesId).roleOf('bob@example.com'), 'commenter');
  assert.equal(drive.docs.get(workspaceId).roleOf('bob@example.com'), 'commenter');
  assert.equal(drive.count('share'), 1, 'one invitation, for the call notes');
  assert.equal(drive.count('addPermission'), 1, 'the workspace doc follows quietly');

  const shares = await workspaceShares(host, notesId);
  assert.deepEqual(shares.map((p) => [p.emailAddress, p.role]), [['host@example.com', 'owner'], ['bob@example.com', 'commenter']]);

  // A change made in Google Docs reaches the workspace doc at the host's next check.
  drive.docs.get(notesId).permissions.find((p) => p.emailAddress === 'bob@example.com').role = 'writer';
  drive.grant(notesId, 'cat@example.com', 'reader');
  assert.equal(await mirrorSharing(host, notesId, workspaceId), 2);
  assert.equal(drive.docs.get(workspaceId).roleOf('bob@example.com'), 'writer');
  assert.equal(drive.docs.get(workspaceId).roleOf('cat@example.com'), 'reader');
  assert.equal(await mirrorSharing(host, notesId, workspaceId), 0, 'nothing more to do');

  await unshareWorkspace(host, { notesId, workspaceId }, shares.find((p) => p.emailAddress === 'bob@example.com').id);
  assert.equal(drive.docs.get(notesId).roleOf('bob@example.com'), '');
  assert.equal(drive.docs.get(workspaceId).roleOf('bob@example.com'), '');

  await assert.rejects(shareWorkspace(host, { notesId, workspaceId }, { email: 'not an address' }), /valid email/);
  drive.grant(notesId, 'dan@example.com', 'writer');
  await assert.rejects(shareWorkspace(drive.client('dan@example.com'), { notesId, workspaceId }, { email: 'eve@example.com' }), /Only the owner/);
});

test('a doc without a workspace has nothing to follow, yet its comments and team notes work', async () => {
  const drive = new FakeDrive();
  const host = drive.client('host@example.com');
  const { documentId } = await host.createCallDoc({ title: 'An older call', subtitle: '' });
  const l = link(host, documentId);
  const eve = link(drive.client('eve@example.com'), documentId);
  try {
    await l.start();
    assert.equal(l.state.status, 'missing');
    assert.equal(l.state.teamNotes.editable, true);
    await l.comment({ text: 'Still works' });
    assert.equal(l.state.comments.length, 1);
    await eve.start();
    assert.equal(eve.state.status, 'error');
    assert.match(eve.state.error, /do not have access/);
  } finally {
    await Promise.all([l.stop(), eve.stop()]);
  }
});

// ---------------------------------------------------------------------------
// Team notes: "Your notes" in the call notes doc, typed in together

test('team notes are the paragraphs under “Your notes”, up to the next heading', async () => {
  const drive = new FakeDrive();
  const host = drive.client('host@example.com');
  const { documentId } = await host.createCallDoc({ title: 'Call notes', subtitle: 'Live' });
  const doc = drive.docs.get(documentId);
  let found = findTeamNotes(doc.toJSON().body);
  assert.deepEqual([found.text, found.editable], ['', true]);

  doc.apply(teamNotesRequests(found.start, found.text, 'Decisions:\n- ship on Friday'));
  found = findTeamNotes(doc.toJSON().body);
  assert.equal(found.text, 'Decisions:\n- ship on Friday');
  assert.ok(doc.text.includes('Your notes\nEveryone on the doc can type here.'), 'the heading and hint are untouched');
  assert.ok(doc.text.includes('- ship on Friday\nLive transcript\n'), 'so is the next heading');
  assert.deepEqual(findTeamNotes(firstTabBody(doc.toJSON({ tabs: true }))), found, 'read with tabs, the same');

  assert.equal(findTeamNotes({ content: [] }), null);
  const para = (start, text, style = 'NORMAL_TEXT') => ({
    startIndex: start, endIndex: start + text.length,
    paragraph: { paragraphStyle: { namedStyleType: style }, elements: [{ startIndex: start, endIndex: start + text.length, textRun: { content: text } }] },
  });
  const withTable = { content: [para(1, 'Your notes\n', 'HEADING_2'), para(12, 'a\n'), { startIndex: 14, endIndex: 30, table: {} }, para(30, 'Live transcript\n', 'HEADING_2')] };
  assert.deepEqual([findTeamNotes(withTable).editable, findTeamNotes(withTable).why], [false, 'These notes have a table or other layout: edit them in the Google Doc.']);
  const empty = { content: [para(1, 'Your notes\n', 'HEADING_2'), para(12, 'Live transcript\n', 'HEADING_2')] };
  assert.equal(findTeamNotes(empty).editable, false);
});

test('an edit is sent as the one stretch that changed, never splitting a character', () => {
  assert.deepEqual(diffText('hello world', 'hello brave world'), { at: 6, remove: 0, insert: 'brave ' });
  assert.deepEqual(diffText('same', 'same'), { at: 4, remove: 0, insert: '' });
  assert.deepEqual(diffText('a😀b', 'a😃b'), { at: 1, remove: 2, insert: '😃' });
  assert.deepEqual(teamNotesRequests(10, 'hello', 'help'), [
    { deleteContentRange: { range: { startIndex: 13, endIndex: 15 } } },
    { insertText: { location: { index: 13 }, text: 'p' } },
  ]);
  assert.deepEqual(teamNotesRequests(10, 'same', 'same'), []);
  assert.equal(movePos(5, 'hello world', 'hello brave world'), 5);
  assert.equal(movePos(7, 'hello world', 'hello brave world'), 13);
  assert.equal(rebase('Hello', 'Hello Bob', 'Alice: Hello'), 'Alice: Hello Bob');
  assert.equal(rebase('Hello', 'Hello', 'Hi'), 'Hi', 'nothing typed: theirs');
  assert.equal(rebase('one two three', 'one 2 three', 'one two three four'), 'one 2 three four');
});

test('team notes typed in two workspaces at once both land, merged by the doc', async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  drive.grant(notesId, 'bob@example.com', 'writer');
  const hana = link(host, notesId, { workspaceId, role: 'host' });
  const bob = link(drive.client('bob@example.com'), notesId, { workspaceId });
  await Promise.all([hana.readNotes(), bob.readNotes()]);
  assert.equal(hana.state.teamNotes.editable, true);
  assert.equal(bob.state.teamNotes.editable, true);

  hana.editNotes('Hello');
  assert.equal(hana.state.teamNotes.text, 'Hello', 'shown as typed');
  await hana.flushNotes();
  assert.ok(hana.state.teamNotes.savedAt > 0);
  await bob.readNotes();
  assert.equal(bob.state.teamNotes.text, 'Hello');

  hana.editNotes('Alice: Hello'); // both type before either saves
  bob.editNotes('Hello Bob');
  await hana.flushNotes();
  await bob.flushNotes();
  assert.equal(findTeamNotes(drive.docs.get(notesId).toJSON().body).text, 'Alice: Hello Bob');
  await hana.readNotes();
  assert.equal(hana.state.teamNotes.text, 'Alice: Hello Bob');
  assert.equal(bob.state.teamNotes.text, 'Alice: Hello Bob');
});

test('what is typed while a save is on its way is saved next, on top of what the doc holds then', async () => {
  const drive = new FakeDrive();
  const host = drive.client('host@example.com', { delay: 5 });
  const { documentId: notesId } = await host.createCallDoc({ title: 'Call notes', subtitle: '' });
  const l = link(host, notesId, { role: 'host' });
  await l.readNotes();
  l.editNotes('Draft');
  const saving = l.flushNotes();
  await new Promise((r) => setTimeout(r, 1)); // the save is on its way
  l.editNotes('Draft two');
  const doc = drive.docs.get(notesId);
  const now = findTeamNotes(doc.toJSON().body);
  doc.apply(teamNotesRequests(now.start, now.text, `X ${now.text}`), { author: 'dan@example.com' }); // someone types in Google Docs
  await saving;
  assert.equal(findTeamNotes(doc.toJSON().body).text, 'X Draft two');
  assert.deepEqual([l.state.teamNotes.text, l.state.teamNotes.saving, l.state.teamNotes.error], ['X Draft two', false, '']);
});

test('people who may not edit the call notes see the team notes but cannot type in them', async () => {
  const { drive, notesId, workspaceId } = await hosted();
  drive.grant(notesId, 'bob@example.com', 'commenter');
  const bob = link(drive.client('bob@example.com'), notesId, { workspaceId });
  await bob.readNotes();
  assert.equal(bob.state.teamNotes.found, true);
  assert.equal(bob.state.teamNotes.editable, false);
  assert.match(bob.state.teamNotes.why, /Only people who can edit/);
  bob.editNotes('Sneaky');
  assert.equal(bob.state.teamNotes.text, '');
  await bob.flushNotes();
  assert.equal(drive.count('update', 'bob@example.com'), 0);
});

test('a comment about a map element starts with a tag that reads well in Google Docs', () => {
  assert.equal(elementTag({ type: 'valueStream', name: 'Onboard [new] Shipper' }), '[Value stream: Onboard new Shipper] ');
  assert.equal(elementTag({ type: 'capability', name: '' }), '');
  assert.deepEqual(splitTag('[Stage: Check Credit] Too slow'), { target: { type: 'stage', name: 'Check Credit' }, text: 'Too slow' });
  assert.deepEqual(splitTag('[Note: hi] text'), { target: null, text: '[Note: hi] text' });
  const long = fitBytes('é'.repeat(1500));
  assert.ok(new TextEncoder().encode(long).length <= 2000);
  assert.ok(long.endsWith('…'));
  assert.ok(!fitBytes('😀'.repeat(700)).includes('�'), 'never half a character');
  assert.equal(fitBytes('short'), 'short');
});
