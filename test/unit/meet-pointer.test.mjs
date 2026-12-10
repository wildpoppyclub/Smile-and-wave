import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanPointer, createPointer, fetchPointer, pointedCall, POINTER_FIELDS, POINTER_KIND, POINTER_NOTE, POINTER_QUERY,
  POINTER_RANGE, POINTER_TITLE, readPointer, sharePointer, writePointer, writePointerRequests,
} from '../../extension/lib/meet-pointer.js';
import { encodeRegion, regionsOf } from '../../extension/lib/workspace-share.js';
import { FakeDrive } from '../mocks/fake-docs-client.mjs';

const HOST = 'host@example.com';
const TY = 'ty@volt.example';
const WS = '1ceGMpCgTujeTiWPA-tJXbxdbMacezqC4dexahDWIyBM';
const NOTES = '1Nchbnz2r8R9fb7A9FiAi8McjBW0oo8WDxfMstQ9v-SY';
const CALL = { workspaceId: WS, notesId: NOTES, title: 'Call notes · Dec 10, 2026 14:03', startedAt: 1765335810000, state: 'live' };

test('a new pointer doc holds the note and an empty part, owned by the app’s account', async () => {
  const drive = new FakeDrive();
  const host = drive.client(HOST);
  const id = await createPointer(host, HOST);
  const doc = await host.getDoc(id, { fields: POINTER_FIELDS });
  assert.equal(doc.title, POINTER_TITLE);
  assert.ok(regionsOf(doc).length === 1 && regionsOf(doc)[0].name === POINTER_RANGE);
  assert.ok(JSON.stringify(doc.body).includes(POINTER_NOTE.slice(0, 40)), 'the note says what the doc is for');
  assert.deepEqual(readPointer(doc), { v: 1, kind: POINTER_KIND, at: 0, owner: HOST, call: null });
  assert.equal(pointedCall(readPointer(doc)), null);
  assert.equal(POINTER_QUERY, `mimeType = 'application/vnd.google-apps.document' and name = 'Smile & Wave · Google Meet calls' and trashed = false`);
});

test('the app writes the call that is on, then its pause and its end, always in one part', async () => {
  const drive = new FakeDrive();
  const host = drive.client(HOST);
  const id = await createPointer(host, HOST);
  await writePointer(host, id, { owner: HOST, call: CALL, now: 1000 });
  assert.deepEqual(await fetchPointer(host, id), { v: 1, kind: POINTER_KIND, at: 1000, owner: HOST, call: CALL });
  assert.deepEqual(pointedCall(await fetchPointer(host, id)), CALL);
  await writePointer(host, id, { owner: HOST, call: { ...CALL, state: 'paused' }, now: 2000 });
  assert.equal(pointedCall(await fetchPointer(host, id)).state, 'paused', 'a paused call is still the call that is on');
  await writePointer(host, id, { owner: HOST, call: { ...CALL, state: 'ended' }, now: 3000 });
  const ended = await fetchPointer(host, id);
  assert.equal(ended.call.state, 'ended');
  assert.equal(pointedCall(ended), null, 'an ended call is not one to open');
  await writePointer(host, id, { owner: HOST, call: null, now: 4000 });
  const doc = await host.getDoc(id, { fields: POINTER_FIELDS });
  assert.equal(regionsOf(doc).filter((r) => r.name === POINTER_RANGE).length, 1, 'never more than one part');
  assert.deepEqual(readPointer(doc), { v: 1, kind: POINTER_KIND, at: 4000, owner: HOST, call: null });
  assert.ok(JSON.stringify(doc.body).includes(POINTER_NOTE.slice(0, 40)), 'the note stays');
});

test('a part someone deleted is written again at the end; two parts become one', async () => {
  const drive = new FakeDrive();
  const host = drive.client(HOST);
  const id = await createPointer(host, HOST);
  const doc = await host.getDoc(id, { fields: POINTER_FIELDS });
  await host.batchUpdate(id, [{ deleteNamedRange: { name: POINTER_RANGE } }], doc.revisionId);
  assert.equal(await fetchPointer(host, id), null, 'no part: nothing to read');
  await writePointer(host, id, { owner: HOST, call: CALL, now: 5 });
  assert.deepEqual(pointedCall(await fetchPointer(host, id)), CALL);
  // A doc that somehow holds two parts: both are replaced by one.
  const twice = await host.getDoc(id, { fields: POINTER_FIELDS });
  const end = twice.body.content.at(-1).endIndex;
  const extra = encodeRegion({ v: 1, kind: POINTER_KIND, at: 1, owner: HOST, call: null });
  await host.batchUpdate(id, [
    { insertText: { location: { index: end - 1 }, text: `\n${extra}` } },
    { createNamedRange: { name: POINTER_RANGE, range: { startIndex: end, endIndex: end + extra.length } } },
  ], twice.revisionId);
  assert.equal(regionsOf(await host.getDoc(id, { fields: POINTER_FIELDS })).filter((r) => r.name === POINTER_RANGE).length, 2);
  await writePointer(host, id, { owner: HOST, call: { ...CALL, state: 'paused' }, now: 6 });
  const one = await host.getDoc(id, { fields: POINTER_FIELDS });
  assert.equal(regionsOf(one).filter((r) => r.name === POINTER_RANGE).length, 1);
  assert.equal(readPointer(one).call.state, 'paused');
  assert.ok(writePointerRequests({}, { owner: HOST, call: null }).some((r) => r.createNamedRange), 'an empty doc gets a part at the end');
});

test('an account the pointer is shared with reads it, with no email, and can’t write it', async () => {
  const drive = new FakeDrive();
  const host = drive.client(HOST);
  const ty = drive.client(TY);
  const id = await createPointer(host, HOST);
  await assert.rejects(fetchPointer(ty, id), (e) => e.status === 404, 'not shared yet: Google says not found');
  assert.equal(await sharePointer(host, id, ' Ty@Volt.example '), 'shared');
  assert.equal(await sharePointer(host, id, TY), 'had', 'once is enough');
  assert.equal(await sharePointer(host, id, HOST), 'owner');
  const shares = await host.listShares(id);
  assert.deepEqual(shares.filter((p) => p.emailAddress === TY).map((p) => p.role), ['reader']);
  assert.equal(drive.count('share'), 0, 'never the emailing share');
  await writePointer(host, id, { owner: HOST, call: CALL, now: 7 });
  assert.deepEqual(pointedCall(await fetchPointer(ty, id)), CALL);
  await assert.rejects(writePointer(ty, id, { owner: TY, call: null }), (e) => e.status === 403);
  await assert.rejects(sharePointer(host, id, 'not an address'), /valid email/);
});

test('what is read is cleaned: odd values never reach the panel as a call to open', () => {
  assert.equal(cleanPointer(null), null);
  assert.equal(cleanPointer([1]), null);
  assert.equal(cleanPointer({ at: 'x', call: { workspaceId: 'short', state: 'live' } }).call, null, 'not a doc id: no call');
  assert.equal(cleanPointer({ call: { workspaceId: 'javascript:alert(1)//aaaaaaaaaaaaaaaaaaaaaaaa' } }).call, null);
  const c = cleanPointer({ owner: ' Host@Example.COM ', at: -5, call: { workspaceId: `https://docs.google.com/document/d/${WS}/edit`, notesId: 'nope', title: 'A‮b\u0007c  d', startedAt: 'soon', state: 'gone' } });
  assert.deepEqual(c, { v: 1, kind: POINTER_KIND, at: 0, owner: 'host@example.com', call: { workspaceId: WS, notesId: '', title: 'A b c d', startedAt: 0, state: 'live' } });
  assert.equal(readPointer({ namedRanges: {}, body: { content: [] } }), null);
});
