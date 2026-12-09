import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyUpdate, emptyMap, startDiscussion } from '../../extension/lib/enterprise-map.js';
import { docUrl } from '../../extension/lib/gdocs.js';
import { diffRegions, diffText, findTeamNotes, movePos, rebase, teamNotesRequests } from '../../extension/lib/team-notes.js';
import {
  HOST_RANGE, MAX_SNAPSHOT, WORKSPACE_KIND, WORKSPACE_LINK, WorkspaceLink, WorkspacePublisher, buildSnapshot, commentsAbout,
  backoff, commentContent, createWorkspace, decodeRegion, elementTag, encodeRegion, firstTabBody, locateWorkspace, mirrorSharing, readWorkspace,
  shareWorkspace, snapshotMap, splitTag, trackPresence, unshareWorkspace, workspaceShares, asksIn, cleanAsks,
  linkWorkspace, shareWithAccount, workspaceTemplateRequests,
} from '../../extension/lib/workspace-share.js';
import { notesStatus } from '../../extension/map/collab-view.js';
import { FakeApiError, FakeDrive } from '../mocks/fake-docs-client.mjs';

const T0 = 1765115100000;
const SLOW = { notesIdleMs: 60000, notesWriteMs: 0 }; // tests save team notes themselves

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
// Who Google emailed about a doc (the fake Drive keeps that on each permission).
const emailed = (drive, id) => drive.docs.get(id).permissions.filter((p) => p.notified).map((p) => p.emailAddress);
// Waits for something a timer brings about, a few seconds at most.
const until = async (ok, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  return Boolean(ok());
};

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
  assert.match(clock.events.at(-1).message, /workspace doc was deleted/);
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

test("what other calls said about an element this call mentions stays private too", () => {
  // A private call describes Invoicing, links it under Finance and flags it.
  let map = startDiscussion(emptyMap(T0), { id: 'd-old', title: 'Private', host: 'meet', startedAt: T0 });
  map = applyUpdate(map, {
    ...EMPTY,
    enterprises: [{ id: 'ent-acme', name: 'Acme', description: 'Being sold to Globex' }],
    org_units: [{ id: 'org-finance', name: 'Finance', enterprise: 'ent-acme', kind: 'department', parent: '', description: 'Layoffs planned', status: 'stated' }],
    capabilities: [
      { ...cap('cap-finance', 'Finance Ops', 'ent-acme'), tier: 'strategic' },
      { ...cap('cap-invoicing', 'Invoicing', 'ent-acme'), parent: 'cap-finance', description: 'Being outsourced quietly', org_units: ['org-finance'], concern_level: 'high', concern_note: 'Fraud suspected' },
    ],
    value_streams: [{ id: 'vs-o2c', name: 'Order to Cash', enterprise: 'ent-acme', trigger: 'Secret trigger', trigger_stakeholder: 'org-finance', value_proposition: 'Secret value', status: 'stated', stages: [
      { id: 'stg-bill', name: 'Bill', description: 'Secret stage', entrance: 'Secret in', exit: 'Secret out', value_item: 'Secret item', stakeholders: ['org-finance'], capabilities: ['cap-invoicing'], concern_level: 'medium', concern_note: 'Secret worry', status: 'stated' },
    ] }],
  }, { discussionId: 'd-old', at: T0 + 1000 }).map;
  // The shared call, a day later, mentions the same things by name only.
  const later = T0 + 86_400_000;
  map = startDiscussion(map, { id: 'd-new', title: 'Shared', host: 'zoom', startedAt: later });
  map = applyUpdate(map, {
    ...EMPTY,
    enterprises: [{ id: 'ent-acme', name: 'Acme', description: '' }],
    org_units: [{ id: 'org-finance', name: 'Finance', enterprise: 'ent-acme', status: 'stated' }],
    capabilities: [{ id: 'cap-invoicing', name: 'Invoicing', enterprise: 'ent-acme', status: 'stated' }],
    value_streams: [{ id: 'vs-o2c', name: 'Order to Cash', enterprise: 'ent-acme', status: 'stated', stages: [{ id: 'stg-bill', name: 'Bill', status: 'stated' }] }],
  }, { discussionId: 'd-new', at: later + 1000 }).map;
  assert.equal(map.capabilities.find((c) => c.id === 'cap-invoicing').description, 'Being outsourced quietly', 'the host still has it');

  const snap = buildSnapshot({ call: { discussionId: 'd-new' }, map, now: later + 2000 });
  const text = JSON.stringify(snap);
  for (const secret of ['Being sold', 'Layoffs', 'outsourced', 'Fraud', 'Secret', 'd-old', 'Finance Ops']) assert.ok(!text.includes(secret), `${secret} stays private`);
  const shared = snapshotMap(snap);
  const inv = shared.capabilities.find((c) => c.id === 'cap-invoicing');
  assert.deepEqual(inv.concern, { level: 'none', note: '' });
  assert.equal(inv.parent, '');
  assert.deepEqual(inv.orgUnits, []);
  assert.ok(inv.firstSeen >= later, 'when another call first mentioned it stays private');
  assert.equal(shared.valueStreams[0].stages[0].concern.level, 'none');
  assert.equal(shared.orgUnits[0].kind, 'business_unit');

  // What this call says itself is shared.
  map = applyUpdate(map, {
    ...EMPTY,
    capabilities: [{ id: 'cap-invoicing', name: 'Invoicing', enterprise: 'ent-acme', description: 'Sends the bills', concern_level: 'low', concern_note: 'Slow', status: 'stated' }],
  }, { discussionId: 'd-new', at: later + 3000 }).map;
  const again = snapshotMap(buildSnapshot({ call: { discussionId: 'd-new' }, map, now: later + 4000 }));
  const inv2 = again.capabilities.find((c) => c.id === 'cap-invoicing');
  assert.equal(inv2.description, 'Sends the bills');
  assert.deepEqual(inv2.concern, { level: 'low', note: 'Slow' });
  // ...and the private call's own share still has its own words.
  const old = snapshotMap(buildSnapshot({ call: { discussionId: 'd-old' }, map, now: later + 4000 }));
  assert.equal(old.orgUnits.find((o) => o.id === 'org-finance').description, 'Layoffs planned');
  assert.equal(old.capabilities.find((c) => c.id === 'cap-invoicing').parent, 'cap-finance');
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
  await assert.rejects(cat.comment({ text: 'Hello?' }), /can't comment on this call/);
  assert.equal(cat.state.canComment, false);
  // Reading the doc first, Google's answer says so before they try: no comments to see, none to add.
  const viewer = link(drive.client('cat@example.com'), notesId, { workspaceId });
  await link(drive.client('bob@example.com'), notesId, { workspaceId }).comment({ text: 'Bob was here' });
  await viewer.readNotes();
  assert.deepEqual([viewer.state.commentsOn, viewer.state.canComment, viewer.state.comments.length], [false, false, 0]);
  assert.equal(viewer.state.teamNotes.found, true, 'they still read the team notes');

  const bob = link(drive.client('bob@example.com'), notesId, { workspaceId });
  await bob.comment({ text: 'One' });
  bob.anchor = { startIndex: 5000, endIndex: 5010 }; // the title moved since
  await bob.comment({ text: 'Two' });
  assert.deepEqual(drive.docs.get(notesId).comments.map((c) => c.headPost.content), ['Bob was here', 'One', 'Two']);
});

test('comments are read in whichever view Google accepts, and their absence is said', async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  await link(host, notesId, { workspaceId }).comment({ text: 'Hi' });

  const first = link(host, notesId, { workspaceId });
  await first.readNotes();
  assert.deepEqual([first.state.comments.length, first.commentsMode, first.state.commentsOn], [1, 0, true]);

  drive.fail = (what, _who, params) => (what === 'get' && params?.commentsViewMode === 'COMMENTS_VIEW_MODE_INCLUDED' ? new FakeApiError(400, 'Invalid value') : null);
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
  assert.deepEqual([emailed(drive, notesId), emailed(drive, workspaceId)], [['bob@example.com'], []], 'Google emails about the notes only');
  const invited = drive.calls.find((c) => c.what === 'share');
  assert.deepEqual([invited.notify, invited.notified], [true, true]);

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
  assert.deepEqual(drive.calls.filter((c) => c.what === 'share').map((c) => [c.who, c.notify, c.notified]), [['host@example.com', true, true], ['dan@example.com', true, false]], 'a share Google refused emails nobody');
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
    assert.match(eve.state.error, /Check the link/);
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
  await l.flushNotes(); // what was typed meanwhile goes next (here at once; on its own a few seconds later)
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
  assert.equal(commentContent('short'), 'short');
  assert.equal(commentContent('a'.repeat(2000)), 'a'.repeat(2000));
  assert.throws(() => commentContent('a'.repeat(3050)), /Shorten it by about 1050 characters/, 'refused, never cut short');
  assert.throws(() => commentContent('é'.repeat(1500)), /too long for a Google Docs comment/, 'Google counts bytes');
});

// ---------------------------------------------------------------------------
// What the audit of 1.6.0 found, kept fixed.

const notesText = (drive, notesId) => findTeamNotes(drive.docs.get(notesId).toJSON().body).text;
const without = (drive, id, email) => {
  const d = drive.docs.get(id);
  d.permissions = d.permissions.filter((p) => p.emailAddress !== email);
};

test('edits in two places at once are sent as two changes, so an edit in between survives', async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  drive.grant(notesId, 'bob@example.com', 'writer');
  const hana = link(host, notesId, { workspaceId, role: 'host' });
  const bob = link(drive.client('bob@example.com'), notesId, { workspaceId });
  await hana.readNotes();
  hana.editNotes('Agenda\nBudget\nHiring');
  await hana.flushNotes();
  await Promise.all([hana.readNotes(), bob.readNotes()]);
  hana.editNotes('Agenda\nBudget 2027\nHiring'); // the middle
  bob.editNotes('Agenda: Q1\nBudget\nHiring plan'); // both ends, in one save, before reading Hana's
  await hana.flushNotes();
  await bob.flushNotes();
  assert.equal(notesText(drive, notesId), 'Agenda: Q1\nBudget 2027\nHiring plan');
  await hana.readNotes();
  assert.equal(hana.state.teamNotes.text, 'Agenda: Q1\nBudget 2027\nHiring plan');

  // One request per changed stretch, the last first, so the indexes before it hold.
  assert.deepEqual(diffRegions('the cat sat on the mat', 'the dog sat on the hat'), [{ at: 4, remove: 3, insert: 'dog' }, { at: 19, remove: 1, insert: 'h' }]);
  assert.deepEqual(teamNotesRequests(10, 'the cat sat on the mat', 'the dog sat on the hat'), [
    { deleteContentRange: { range: { startIndex: 29, endIndex: 30 } } },
    { insertText: { location: { index: 29 }, text: 'h' } },
    { deleteContentRange: { range: { startIndex: 14, endIndex: 17 } } },
    { insertText: { location: { index: 14 }, text: 'dog' } },
  ]);
  assert.deepEqual(diffRegions('a😀b😀c', 'a😃b😃c'), [{ at: 1, remove: 2, insert: '😃' }, { at: 4, remove: 2, insert: '😃' }], 'never half a character');
  // What was typed is replayed region by region on top of what came in.
  assert.equal(rebase('one two three', 'ONE two three', 'one two THREE'), 'ONE two THREE');
  assert.equal(rebase('one two three', 'one two three!', 'zero one two three'), 'zero one two three!');
});

test('a save that landed but whose answer was lost is not typed a second time', async () => {
  const drive = new FakeDrive();
  const host = drive.client('host@example.com');
  const { documentId: notesId } = await host.createCallDoc({ title: 'Call notes', subtitle: '' });
  const l = link(host, notesId, { role: 'host' });
  await l.readNotes();
  const typedAt = Date.now();
  l.editNotes('Hello');
  const real = host.batchUpdate.bind(host);
  host.batchUpdate = async (...a) => { await real(...a); throw new TypeError('Failed to fetch'); }; // it landed; the answer didn't come
  await l.flushNotes();
  host.batchUpdate = real;
  assert.match(l.state.teamNotes.error, /^Could not save the notes: Google Docs isn't answering/);
  assert.equal(l.unsaved(), true, 'as far as the page knows, closing now could lose it');
  await l.readNotes(); // the doc has it
  assert.equal(l.state.teamNotes.text, 'Hello');
  assert.equal(l.state.teamNotes.error, '', 'nothing is left to save, so the trouble is over');
  assert.equal(notesStatus(l.state.teamNotes, { typedAt }).text, 'Saved', 'not "Saving…" until the next save');
  assert.equal(l.unsaved(), false);
  await l.flushNotes({ urgent: true });
  assert.equal(notesText(drive, notesId), 'Hello', 'not "HelloHello"');
  l.stopJobs();
});

test("team notes are saved at most once every few seconds, within Google's write budget", async () => {
  const drive = new FakeDrive();
  const host = drive.client('host@example.com');
  const { documentId: notesId } = await host.createCallDoc({ title: 'Call notes', subtitle: '' });
  const l = link(host, notesId, { role: 'host', timing: { notesIdleMs: 60000, notesWriteMs: 60000 } });
  await l.readNotes();
  const writes = () => drive.count('update', 'host@example.com');
  const before = writes();
  l.editNotes('One');
  await l.flushNotes();
  assert.equal(writes(), before + 1);
  l.editNotes('One two');
  await l.flushNotes(); // too soon after the last: it waits its turn
  assert.equal(writes(), before + 1);
  assert.equal(l.state.teamNotes.text, 'One two', 'shown as typed meanwhile');
  await l.flushNotes({ urgent: true }); // closing or switching calls doesn't wait
  assert.equal(writes(), before + 2);
  assert.equal(notesText(drive, notesId), 'One two');
  l.stopJobs();
});

test('once the call ends the docs are read less often, and lost access stops the reading', async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  drive.grant(notesId, 'bob@example.com', 'writer');
  await mirrorSharing(host, notesId, workspaceId);
  const bob = link(drive.client('bob@example.com'), notesId, { workspaceId });
  assert.equal(bob.wsDelay(), 5000);
  bob.state.snapshot = { at: 1, call: { state: 'ended' } };
  assert.equal(bob.wsDelay(), 30000, 'only who is here still changes');
  assert.equal(bob.notesDelay(), 10000);
  bob.quiet = 6;
  assert.equal(bob.notesDelay(), 20000, 'slower while nothing changes');
  bob.quiet = 60;
  assert.equal(bob.notesDelay(), 60000, 'but at least once a minute');
  bob.fails.ws = 3;
  assert.equal(bob.wsDelay(), 120000, 'and later after errors');
  assert.equal(backoff(5000, 20, 300000), 300000, 'never more than five minutes apart');
  bob.fails.ws = 0;
  bob.state.snapshot = null;

  await Promise.all([bob.read(), bob.readNotes()]);
  assert.equal(bob.state.status, 'live');
  without(drive, notesId, 'bob@example.com');
  without(drive, workspaceId, 'bob@example.com');
  await bob.read(); // the workspace doc is gone, and so is the call notes doc
  assert.equal(bob.state.status, 'lost');
  assert.match(bob.state.error, /no longer have access to this call/);
  assert.deepEqual([bob.state.snapshot, bob.state.comments, bob.state.teamNotes.editable], [null, [], false], 'nothing of the call is left on screen');
  assert.deepEqual(['ws', 'here', 'mirror', 'notes'].filter((j) => bob.off.has(j)), ['ws', 'here', 'mirror', 'notes']);
  const gets = drive.count('get', 'bob@example.com');
  await Promise.all([bob.read(), bob.readNotes()]);
  assert.equal(drive.count('get', 'bob@example.com'), gets, 'Google is asked no more');

  // Only the workspace doc deleted: a follower can't follow any more, but keeps the comments and team notes.
  drive.grant(notesId, 'cy@example.com', 'writer');
  await mirrorSharing(host, notesId, workspaceId);
  const cy = link(drive.client('cy@example.com'), notesId, { workspaceId });
  await Promise.all([cy.read(), cy.readNotes()]);
  const ws = drive.docs.get(workspaceId);
  drive.docs.delete(workspaceId);
  await cy.read();
  assert.equal(cy.state.status, 'missing');
  assert.match(cy.state.error, /can't be followed any more/);
  assert.deepEqual([cy.state.snapshot, cy.state.commentsOn, cy.state.teamNotes.editable], [null, true, true]);
  assert.deepEqual([cy.off.has('ws'), cy.off.has('notes')], [true, false]);
  drive.docs.set(workspaceId, ws);

  // The host whose workspace doc is gone keeps the notes doc (comments, team notes) and is told.
  const hana = link(host, notesId, { workspaceId, role: 'host' });
  await Promise.all([hana.read(), hana.readNotes()]);
  drive.docs.delete(workspaceId);
  await hana.read();
  assert.match(hana.state.error, /workspace doc for this call was deleted/);
  assert.notEqual(hana.state.status, 'lost');
  assert.equal(hana.off.has('notes'), false);
  assert.equal(hana.off.has('ws'), true);
});

test('the workspace doc is kept shared like the call notes, removals and role changes included', async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  drive.grant(notesId, 'bob@example.com', 'writer');
  drive.grant(notesId, 'cy@example.com', 'commenter');
  const who = (id) => drive.docs.get(id).permissions.filter((p) => p.role !== 'owner').map((p) => `${p.emailAddress}:${p.role}`).sort();
  // Shared in Google Docs after the call: opening Share brings the workspace doc in step.
  await workspaceShares(host, notesId, workspaceId);
  assert.deepEqual(who(workspaceId), ['bob@example.com:writer', 'cy@example.com:commenter']);
  // Removed in Google Docs: the host's page takes them off the workspace doc too.
  without(drive, notesId, 'bob@example.com');
  const hana = link(host, notesId, { workspaceId, role: 'host' });
  await hana.mirror();
  assert.deepEqual(who(workspaceId), ['cy@example.com:commenter']);
  // Sharing again with someone who has it changes their access, with no second invitation.
  const p = await shareWorkspace(host, { notesId, workspaceId }, { email: 'CY@example.com', role: 'writer' });
  assert.equal(p.role, 'writer');
  assert.deepEqual([who(notesId), who(workspaceId)], [['cy@example.com:writer'], ['cy@example.com:writer']]);
  assert.equal(drive.count('share', 'host@example.com'), 0);
  await assert.rejects(shareWorkspace(host, { notesId, workspaceId }, { email: 'host@example.com' }), /owns these notes/);
});

test('closing the page sends what was typed and says this person left, without waiting', async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  drive.grant(notesId, 'bob@example.com', 'writer');
  await mirrorSharing(host, notesId, workspaceId);
  const bob = link(drive.client('bob@example.com'), notesId, { workspaceId, me: { id: 'p-bob', name: 'Bob' } });
  await Promise.all([bob.read(), bob.readNotes()]);
  await bob.here();
  bob.editNotes('Typed just before closing');
  assert.equal(bob.unsaved(), false, 'the page can send it as it closes');
  bob.leave();
  await new Promise((r) => setTimeout(r, 5)); // the browser finishes the requests
  assert.equal(notesText(drive, notesId), 'Typed just before closing');
  const me = readWorkspace(drive.docs.get(workspaceId).toJSON()).presence.find((p) => p.id === 'p-bob');
  assert.equal(me.left, true);
  bob.editNotes('more'); // gone: nothing more happens
  assert.equal(bob.state.teamNotes.text, 'Typed just before closing');
});

test("a snapshot is read with the host's caps whoever wrote it, and outlives a deleted range", async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  const lines = Array.from({ length: 400 }, (_, i) => ({ at: i, speakerLabel: 'S', polite: 'p', heat: 9 }));
  lines[399].polite = 'q'.repeat(5000);
  const hostile = {
    v: 1, kind: WORKSPACE_KIND, at: 5, host: { name: `Mallory‮${'x'.repeat(100)}` },
    notes: 'n'.repeat(70000), lines, linesTotal: 1e12, call: { state: 'weird' },
  };
  await host.batchUpdate(workspaceId, [{ replaceNamedRangeContent: { namedRangeName: HOST_RANGE, text: encodeRegion(hostile) } }]);
  const snap = hostedSnapshot(drive, workspaceId);
  assert.deepEqual([snap.lines.length, snap.lines[0].at, snap.lines[0].heat], [300, 100, 1], 'the latest lines, heat in range');
  assert.equal(snap.lines.at(-1).polite.length, 4000);
  assert.equal(snap.notes.length, 60000);
  assert.equal(snap.linesTotal, 1e7);
  assert.equal(snap.call.state, 'live');
  assert.equal(snap.host.name.length, 60);
  assert.ok(!snap.host.name.includes('‮'));

  // Someone deletes the snapshot's range: followers keep the last one until the host writes it again.
  const l = link(host, notesId, { workspaceId });
  await l.read();
  assert.equal(l.state.snapshot.at, 5);
  await host.batchUpdate(workspaceId, [{ deleteNamedRange: { name: HOST_RANGE } }]);
  await l.read();
  assert.equal(l.state.snapshot?.at, 5);
});

test('element names with brackets still find their comments', () => {
  assert.equal(elementTag({ type: 'capability', name: 'Claims [EU]' }), '[Capability: Claims EU] ');
  const threads = [
    { id: '1', target: { type: 'capability', name: 'Claims EU' }, quote: '' },
    { id: '2', target: null, quote: 'Claims [EU]' },
    { id: '3', target: null, quote: '' },
  ];
  assert.deepEqual(commentsAbout(threads, { type: 'capability', name: 'Claims [EU]' }).map((c) => c.id), ['1', '2']);
  assert.deepEqual(commentsAbout(threads, { type: 'capability', name: '[ ]' }), [], 'a name that is all brackets is about nothing');
});

test('Ask the map: a follower’s request reaches the host through the shared call, and how it went comes back', async () => {
  const w = await hosted();
  const { drive, host, notesId, workspaceId } = w;
  drive.grant(notesId, 'bob@example.com', 'writer');
  drive.grant(notesId, 'cat@example.com', 'reader');
  const clock = { t: T0 + 20000 };
  const bob = link(drive.client('bob@example.com'), notesId, { me: { id: 'p-bob', name: 'Bob' }, now: () => clock.t });
  const hana = link(host, notesId, { workspaceId, role: 'host', me: { id: 'p-hana', name: 'Hana' }, now: () => clock.t });
  const cat = link(drive.client('cat@example.com'), notesId, { me: { id: 'p-cat', name: 'Cat' }, now: () => clock.t });
  try {
    await publisher(w, { notes: '', lines: LINES, map: twoCalls() }, clock).tick();
    await Promise.all([bob.start(), hana.start(), cat.start()]);
    assert.deepEqual(await bob.ask('   '), { ok: false, error: 'Type what the map should do.' });
    const r = await bob.ask('  add a value stream   for onboarding ');
    assert.equal(r.ok, true);
    assert.match(r.id, /^p-bob:/);
    const no = await cat.ask('remove everything');
    assert.equal(no.ok, false);
    assert.match(no.error, /needs edit access/);
    assert.equal((await hana.ask('x')).ok, false, 'the host asks its own map');

    await hana.read();
    assert.deepEqual(hana.state.asks, [{ id: r.id, who: 'Bob', text: 'add a value stream for onboarding', at: clock.t }]);
    await bob.read();
    assert.deepEqual(bob.state.asks, [], 'only the host gets what people ask');

    // Nobody can ask under someone else's name: an id must start with its writer's presence id.
    assert.deepEqual(asksIn([{ id: 'p-eve', name: 'Eve', asks: [{ id: 'p-bob:x', text: 'pretend to be Bob', at: 1 }, { id: 'p-eve:y', text: 'mine', at: 2 }] }]).map((a) => a.text), ['mine']);
    assert.deepEqual(asksIn([{ id: 'p-hana', name: 'Hana', role: 'host', asks: [{ id: 'p-hana:z', text: 'host', at: 1 }] }]), []);

    // The host's map says how it went, in the snapshot's live state.
    const snap = buildSnapshot({
      call: { state: 'live', discussionId: 'd-1' }, map: twoCalls(),
      live: { state: 'updating', message: 'Working on: “add a value stream for onboarding”', at: 1, asks: [{ id: r.id, who: 'Bob', text: 'add a value stream for onboarding', at: 1, status: 'working', note: '', tries: 1 }] },
    });
    assert.deepEqual(snap.live.asks, [{ id: r.id, who: 'Bob', text: 'add a value stream for onboarding', at: 1, status: 'working', note: '' }]);
    assert.deepEqual(cleanAsks([{ id: 'a', text: 'b', status: 'bogus' }, { id: '', text: 'c' }]).map((a) => a.status), ['queued']);
  } finally {
    await Promise.all([bob.stop(), hana.stop(), cat.stop()]);
  }
});

// ---------------------------------------------------------------------------
// 1.6.14: a call started from the Google Meet add-on. The add-on is signed in
// as whichever account the meeting uses, and looks for the call as it starts.

test("another account of the host's is let into a call without an email: the notes doc, then the workspace doc alike", async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  const ids = { notesId, workspaceId };
  const notes = drive.docs.get(notesId);
  const ws = drive.docs.get(workspaceId);
  // Every change to who a doc is shared with that the host's Smile & Wave asked Google for, in order.
  const sharing = () => drive.calls.filter((c) => c.who === 'host@example.com' && ['share', 'addPermission', 'updatePermission', 'unshare'].includes(c.what))
    .map((c) => `${c.what}:${c.id === notesId ? 'notes' : 'workspace'}`);

  assert.equal(await shareWithAccount(host, ids, ' Ty@Volt.Example '), 'shared');
  assert.deepEqual([notes.roleOf('ty@volt.example'), ws.roleOf('ty@volt.example')], ['writer', 'writer']);
  assert.deepEqual(sharing(), ['addPermission:notes', 'addPermission:workspace'], 'the notes doc first, and never the request that emails');
  assert.deepEqual([emailed(drive, notesId), emailed(drive, workspaceId)], [[], []], 'nobody is emailed');

  assert.equal(await shareWithAccount(host, ids, 'ty@volt.example'), 'had');
  assert.deepEqual(sharing(), ['addPermission:notes', 'addPermission:workspace'], 'a second time writes nothing');
  assert.equal(await shareWithAccount(host, ids, 'HOST@example.com'), 'owner');
  assert.equal(sharing().length, 2, 'nor does the account that owns the call');

  // An account that has the notes keeps the access it has; the workspace doc is brought in step.
  drive.grant(notesId, 'cat@example.com', 'commenter');
  assert.equal(await shareWithAccount(host, ids, 'cat@example.com'), 'had');
  assert.deepEqual([notes.roleOf('cat@example.com'), ws.roleOf('cat@example.com')], ['commenter', 'commenter']);
  assert.deepEqual(sharing().slice(2), ['addPermission:workspace']);

  // Only the owner can share: Google's own refusal comes back, with its status.
  await assert.rejects(shareWithAccount(drive.client('ty@volt.example'), ids, 'eve@example.com'), (e) => e.status === 403 && /sufficient permissions/.test(e.message));
  assert.equal(notes.roleOf('eve@example.com'), '');
  await assert.rejects(shareWithAccount(host, ids, 'not an address'), /valid email/);
  await assert.rejects(shareWithAccount(host, ids, ''), /valid email/);
  assert.equal(sharing().length, 3, 'a bad address reaches nobody');

  // The workspace doc can't be shared just now: that is said, not swallowed, and the next try finishes it.
  let refuse = true;
  drive.fail = (what, _who, _params, id) => (refuse && what === 'listShares' && id === workspaceId ? new FakeApiError(403, 'Sharing rate limit exceeded') : null);
  await assert.rejects(shareWithAccount(host, ids, 'dan@example.com'), (e) => e.status === 403 && e.message === 'Sharing rate limit exceeded');
  assert.deepEqual([notes.roleOf('dan@example.com'), ws.roleOf('dan@example.com')], ['writer', '']);
  refuse = false;
  assert.equal(await shareWithAccount(host, ids, 'dan@example.com'), 'had');
  assert.equal(ws.roleOf('dan@example.com'), 'writer');

  // A call nobody can follow has only its notes doc.
  const { documentId: alone } = await host.createCallDoc({ title: 'A call with no workspace', subtitle: '' });
  assert.equal(await shareWithAccount(host, { notesId: alone }, 'ty@volt.example'), 'shared');
  assert.equal(drive.docs.get(alone).roleOf('ty@volt.example'), 'writer');
  assert.equal(drive.count('share'), 0);
});

test("an account is let in while the host's own check mirrors the sharing: one permission each, and the call goes on", async () => {
  const w = await hosted();
  const { drive, host, notesId, workspaceId } = w;
  const clock = { t: T0 };
  const pub = publisher(w, { notes: 'First notes', lines: [], map: null }, clock);
  const who = (id) => drive.docs.get(id).permissions.filter((p) => p.role !== 'owner').map((p) => `${p.emailAddress}:${p.role}`).sort();
  // The publisher's first publish checks (and mirrors) first, at the same moment as the share.
  const [how] = await Promise.all([shareWithAccount(host, { notesId, workspaceId }, 'ty@volt.example'), pub.tick()]);
  assert.equal(how, 'shared');
  assert.deepEqual([who(notesId), who(workspaceId)], [['ty@volt.example:writer'], ['ty@volt.example:writer']]);
  assert.equal(pub.lost, false);
  assert.equal(hostedSnapshot(drive, workspaceId).notes, 'First notes');
  // Two mirrors that both find someone missing each add them: Drive keeps one permission for a person.
  drive.grant(notesId, 'eve@example.com', 'reader');
  await Promise.all([mirrorSharing(host, notesId, workspaceId), mirrorSharing(host, notesId, workspaceId)]);
  assert.deepEqual(who(workspaceId), ['eve@example.com:reader', 'ty@volt.example:writer']);
  assert.equal(await mirrorSharing(host, notesId, workspaceId), 0);
});

test("Drive refusing to list who a doc is shared with doesn't end the call for followers: sharing waits for the next check", async () => {
  const w = await hosted();
  const { drive, notesId, workspaceId } = w;
  drive.grant(notesId, 'bob@example.com', 'writer');
  const clock = { t: T0 };
  const call = { notes: 'First notes', lines: [], map: null };
  const pub = publisher(w, call, clock);
  let refuse = 1; // Drive answers 403 for its rate limits too
  drive.fail = (what) => (what === 'listShares' && refuse-- > 0 ? new FakeApiError(403, 'Sharing rate limit exceeded') : null);
  await pub.tick(); // the first publish checks first
  assert.ok(drive.count('listShares') > 0, 'the check did ask');
  assert.equal(pub.lost, false);
  assert.equal(hostedSnapshot(drive, workspaceId).notes, 'First notes', 'the snapshot is written all the same');
  assert.deepEqual(clock.events.map((e) => e.state), ['published'], 'and the host hears of no trouble');
  assert.equal(drive.docs.get(workspaceId).roleOf('bob@example.com'), '', 'only the sharing waits');

  call.notes = 'Second notes';
  clock.t += 6000;
  await pub.tick();
  assert.equal(hostedSnapshot(drive, workspaceId).notes, 'Second notes', 'it goes on publishing');
  assert.equal(drive.docs.get(workspaceId).roleOf('bob@example.com'), '');
  clock.t += 60000; // time for the next check
  await pub.tick();
  assert.equal(drive.docs.get(workspaceId).roleOf('bob@example.com'), 'writer', 'the next check brings the sharing in step');

  // Its own doc refused is lost access, as before: then it stops.
  drive.fail = (what, _who, _params, id) => (what === 'get' && id === workspaceId ? new FakeApiError(403, 'The caller does not have permission') : null);
  clock.t += 60000;
  await pub.tick();
  assert.equal(pub.lost, true);
  assert.match(clock.events.at(-1).message, /workspace doc was deleted, or you lost access/);
});

test("a new workspace doc names its call notes doc, so the call is found before the host's first snapshot", async () => {
  const w = await hosted();
  const { drive, host, notesId, workspaceId, title } = w;
  const first = hostedSnapshot(drive, workspaceId);
  assert.deepEqual([first.at, first.doc], [0, { id: notesId, url: docUrl(notesId), title }]);
  // Written without the id (as Smile & Wave before 1.6.14 did), the first part names no doc.
  const older = workspaceTemplateRequests(title)[0].insertText.text.split('\n')[1];
  assert.deepEqual(decodeRegion(older, WORKSPACE_KIND), { v: 1, kind: WORKSPACE_KIND, at: 0 });

  // Someone the call is shared with opens the workspace doc before anything is published.
  drive.grant(notesId, 'bob@example.com', 'writer');
  await mirrorSharing(host, notesId, workspaceId);
  const client = drive.client('bob@example.com');
  assert.deepEqual(await locateWorkspace(client, docUrl(workspaceId)), { notesId, workspaceId, title });
  const clock = { t: T0 + 20000 };
  const bob = link(client, workspaceId, { me: { id: 'p-bob', name: 'Bob' }, now: () => clock.t });
  try {
    await bob.start();
    assert.deepEqual([bob.state.status, bob.state.error], ['live', '']);
    assert.deepEqual([bob.state.notes.id, bob.state.notes.title, bob.state.workspace.id], [notesId, title, workspaceId]);
    assert.equal(bob.state.snapshot.at, 0, 'connected, and waiting for the host');
    assert.equal(bob.state.teamNotes.editable, true, 'the call notes doc is the one read for comments and team notes');
    await publisher(w, { notes: 'First notes', lines: LINES, map: null }, clock).tick();
    await bob.read();
    assert.deepEqual([bob.state.snapshot.at, bob.state.snapshot.notes], [clock.t, 'First notes']);
  } finally {
    await bob.stop();
  }
});

test('a follower who opens a workspace doc before its call has started keeps looking, and is in once the host publishes', async () => {
  const drive = new FakeDrive();
  const host = drive.client('host@example.com');
  const quick = { ...SLOW, maxBackoffMs: 15 }; // looks again every 15 ms here; from 5 s up in real use
  const { documentId: notesId, title } = await host.createCallDoc({ title: 'Call notes · meet · 9 Dec 2026', subtitle: '' });
  // createWorkspace's first request has made the doc, under the name it is found by. Nothing is in it yet.
  const { documentId: workspaceId } = await host.createDoc(`${title} · Smile & Wave workspace`);
  assert.equal(await locateWorkspace(host, workspaceId), null);
  const statuses = [];
  const early = link(drive.client('host@example.com'), workspaceId, { timing: quick, emit: (s) => statuses.push(s.status) });
  // A host on Smile & Wave before 1.6.14: its workspace doc names the call notes only in its first snapshot.
  const { documentId: notes2, title: title2 } = await host.createCallDoc({ title: 'An earlier version’s call', subtitle: '' });
  const { documentId: workspace2 } = await host.createDoc('Renamed since');
  await host.batchUpdate(workspace2, workspaceTemplateRequests(title2));
  await linkWorkspace(host, notes2, workspace2);
  assert.equal(await locateWorkspace(host, workspace2), null);
  const older = link(drive.client('host@example.com'), workspace2, { timing: quick });
  try {
    await Promise.all([early.start(), older.start()]);
    for (const l of [early, older]) assert.deepEqual([l.state.status, l.state.error, l.jobs.has('start')], ['connecting', '', true], 'not "can\'t be followed": it looks again');
    assert.ok(await until(() => early.fails.start >= 3 && older.fails.start >= 3), 'and again, while the call is not there');
    // Hiding the page and showing it again reschedules what a link reads: the look for the call survives that.
    early.setVisible(false);
    assert.equal(early.jobs.has('start'), true);
    early.setVisible(true);
    assert.deepEqual([...early.jobs.keys()], ['start']);

    // The rest of createWorkspace, then each host's first snapshot.
    await host.batchUpdate(workspaceId, workspaceTemplateRequests(title, notesId));
    await linkWorkspace(host, notesId, workspaceId);
    await publisher({ host, notesId, workspaceId, title }, { notes: 'First notes', lines: LINES, map: null }, { t: T0 }).tick();
    await publisher({ host, notesId: notes2, workspaceId: workspace2, title: title2 }, { notes: 'Other notes', lines: [], map: null }, { t: T0 }).tick();
    assert.ok(await until(() => early.state.snapshot?.at > 0 && older.state.snapshot?.at > 0), 'both are in');
    assert.deepEqual([early.state.status, early.state.notes.id, early.state.workspace.id, early.state.snapshot.notes], ['live', notesId, workspaceId, 'First notes']);
    assert.deepEqual([older.state.status, older.state.notes.id, older.state.workspace.id, older.state.snapshot.notes], ['live', notes2, workspace2, 'Other notes']);
    assert.ok(!statuses.includes('missing') && !statuses.includes('error'), `never told it can't be followed (${[...new Set(statuses)].join(', ')})`);
    assert.equal(early.jobs.has('start'), false, 'found: the usual reading takes over');
    assert.ok(early.jobs.has('ws') && early.jobs.has('notes'));
  } finally {
    await Promise.all([early.stop(), older.stop()]);
  }
});

test("a workspace doc whose call never starts is said to have nothing to follow, after a while", async () => {
  const drive = new FakeDrive();
  const host = drive.client('host@example.com');
  const { documentId: workspaceId } = await host.createDoc('Call notes · meet · 9 Dec 2026 · Smile & Wave workspace');
  const l = link(host, workspaceId, { timing: { ...SLOW, maxBackoffMs: 10, startingMs: 80 } }); // a minute in real use
  try {
    await l.start();
    assert.equal(l.state.status, 'connecting');
    assert.ok(await until(() => l.state.status === 'missing'));
    assert.match(l.state.error, /^Nothing has been shared here yet: the host's Smile & Wave hasn't started this call\./);
    assert.equal(l.jobs.has('start'), false, 'it stops looking');
    assert.ok(drive.count('get', 'host@example.com') >= 3, 'having looked more than once');
  } finally {
    await l.stop();
  }
});

test('a page hidden and shown again goes on finding its call, and looks at once when it is back', async () => {
  const { drive, host, notesId, workspaceId } = await hosted();
  // Google doesn't answer the first look: the link says so and tries again by itself (5 s later, at these real paces).
  let down = true;
  drive.fail = (what) => (down && what === 'get' ? new FakeApiError(503, 'The service is currently unavailable.') : null);
  const l = link(host, notesId);
  // The same for a workspace doc whose call hasn't started.
  const { documentId: unstarted } = await host.createDoc('Call notes · Smile & Wave workspace');
  const waiting = link(host, unstarted);
  try {
    await l.start();
    assert.deepEqual([l.state.status, l.jobs.has('start')], ['error', true]);
    assert.match(l.state.error, /^Could not open the shared call: Google Docs isn't answering right now/);
    down = false;
    await waiting.start();
    assert.deepEqual([waiting.state.status, waiting.jobs.has('start')], ['connecting', true]);
    const looks = () => drive.calls.filter((c) => c.what === 'get' && c.id === unstarted).length;
    const before = looks();
    for (const x of [l, waiting]) {
      x.setVisible(false);
      assert.deepEqual([...x.jobs.keys()], ['start'], 'hidden: still on its way, and nothing else is read meanwhile');
      x.setVisible(true);
    }
    assert.ok(await until(() => l.state.status === 'live', 1000), 'back on screen it looks at once, and is in');
    assert.equal(l.state.workspace.id, workspaceId);
    assert.ok(await until(() => looks() > before, 1000), 'the other looked at once too');
    assert.deepEqual([waiting.state.status, waiting.jobs.has('start')], ['connecting', true], 'and goes on waiting');
  } finally {
    await Promise.all([l.stop(), waiting.stop()]);
  }
});
