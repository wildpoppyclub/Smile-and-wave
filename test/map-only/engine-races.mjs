// Smile & Wave Map: minimal repros, in plain Node (no Electron, a second or two), for what happens
// when the sessions of one map overlap, as they do when the map window switches session during a
// call: the real MapSession (extension/lib/map-session.js) and MapLibrary (app/map-library.js),
// with a stand-in Claude whose replies take a while and stream in, and an in-memory store that
// behaves like the control window's (load and save whole copies of the map).
//
//   node test/map-only/engine-races.mjs
//
// ✓ = behaves as it should, ✗ = the problem is there. Exit 1 when any ✗.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MapLibrary } from '../../app/map-library.js';
import { emptyMap, indexMap, normalizeMap } from '../../extension/lib/enterprise-map.js';
import { MapSession } from '../../extension/lib/map-session.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

async function repro(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    results.push(false);
    console.log(`  ✗ ${name}\n      ${String(e?.message || e).split('\n')[0]}`);
  }
}

/** One map, as the control window's storeFor() keeps it: whole copies in and out. */
function memoryStore() {
  let stored = emptyMap();
  return {
    get map() {
      return stored;
    },
    load: async () => structuredClone(stored),
    save: async (m) => {
      stored = structuredClone(normalizeMap(m));
    },
    live: () => {},
  };
}

const REPLY = { enterprises: [{ id: 'ent-a', name: 'Acme' }], org_units: [{ id: 'org-ops', name: 'Operations', enterprise: 'ent-a', kind: 'team' }], questions: ['Who runs the depots?'] };

/** Claude: the reply's first part (its enterprises) streams in at once (onPartial), the whole of it `ms` later. */
function slowClaude(ms, calls = []) {
  return {
    calls,
    update: async ({ userContent, onPartial }) => {
      const lines = userContent.match(/<new_lines>\n([\s\S]*?)\n<\/new_lines>/)?.[1] || '';
      calls.push({ lines, final: /The call has ended/.test(userContent) });
      const reply = /Volvo/.test(lines) ? { ...REPLY, org_units: [...REPLY.org_units, { id: 'org-volvo', name: 'Volvo', enterprise: 'ent-a', kind: 'supplier' }] } : REPLY;
      onPartial?.({ enterprises: reply.enterprises });
      await sleep(ms);
      return { update: reply, refusal: false, error: null };
    },
  };
}

const FAST = { minLines: 1, minIntervalMs: 10, maxWaitMs: 20, partialGapMs: 0 };
const ids = (store) => store.map.discussions.map((d) => d.id);

console.log('Map sessions that overlap in one map');

await repro('a session started while another session’s reply is still streaming in stays on the map, and a named one survives its finish', async () => {
  const store = memoryStore();
  const claude = slowClaude(300);
  const call = new MapSession({ mapper: claude, store, discussion: { id: 'd-call', title: 'Call' }, timing: FAST });
  await call.start();
  call.addLine({ speaker: 'Them', text: 'Operations runs the depots.' });
  await sleep(100); // its reply is streaming in; the first part is on the map
  // The map window: New session "Vendor landscape" -> mapFeed -> feed(): the new one starts, the old one finishes.
  const named = new MapSession({ mapper: claude, store, discussion: { id: 's-vendors', title: 'Vendor landscape', keep: true }, timing: FAST });
  await named.start();
  assert.deepEqual(ids(store), ['d-call', 's-vendors']);
  await call.finish();
  assert.ok(ids(store).includes('s-vendors'), `once the earlier reply landed the map has only ${JSON.stringify(ids(store))}`);
  await named.finish(); // Stop: nothing was said into it
  assert.ok(ids(store).includes('s-vendors'), 'gone after Stop');
});

await repro('a session that ended while another session’s reply was streaming in stays ended', async () => {
  const store = memoryStore();
  const quick = slowClaude(5);
  const a = new MapSession({ mapper: quick, store, discussion: { id: 'd-call', title: 'Call' }, timing: FAST });
  await a.start();
  a.addLine({ speaker: 'Them', text: 'Operations runs the depots.' });
  await sleep(40);
  await a.running;
  const b = new MapSession({ mapper: slowClaude(300), store, discussion: { id: 's-vendors', title: 'Vendor landscape', keep: true }, timing: FAST });
  await b.start();
  b.addLine({ speaker: 'Them', text: 'We buy our trucks from Volvo.' });
  await sleep(100); // b's reply is streaming in
  await a.finish(); // a ends meanwhile
  assert.ok(store.map.discussions.find((d) => d.id === 'd-call').endedAt > 0);
  await b.running;
  assert.ok(store.map.discussions.find((d) => d.id === 'd-call').endedAt > 0, 'd-call is open again (endedAt 0) after the other session’s reply landed');
  b.stop();
});

await repro('Stop while an update is in flight: a line said meanwhile is still mapped, and the final update is sent', async () => {
  const store = memoryStore();
  const claude = slowClaude(300);
  // The app's MAP_TIMING for a live call (minLines 2, 8 s apart, a lone line waits 10 s), 40 times faster.
  const s = new MapSession({ mapper: claude, store, discussion: { id: 'd-call', title: 'Call' }, timing: { minLines: 2, minIntervalMs: 200, maxWaitMs: 250, partialGapMs: 0 } });
  await s.start();
  s.addLine({ speaker: 'Them', text: 'Operations runs the depots.' });
  s.addLine({ speaker: 'You', text: 'Who runs them day to day?' });
  await sleep(50); // the update for those two is on its way (and takes longer than 200 ms)
  s.addLine({ speaker: 'Them', text: 'We buy all our trucks from Volvo.' });
  await s.finish(); // Stop
  await sleep(500);
  const sent = claude.calls.map((c) => `${c.final ? 'final' : 'update'}${/Volvo/.test(c.lines) ? ' (with the Volvo line)' : ''}`).join(', ');
  assert.ok(indexMap(store.map).get('org-volvo'), `the Volvo line never reached the map (requests: ${sent})`);
  assert.ok(claude.calls.some((c) => c.final), `no final update (requests: ${sent})`);
});

await repro('a session re-opened later keeps counting its lines (lines never goes down)', async () => {
  const store = memoryStore();
  const quick = slowClaude(5);
  const first = new MapSession({ mapper: quick, store, discussion: { id: 'd-call', title: 'Call' }, timing: FAST });
  await first.start();
  for (const t of ['Operations runs the depots.', 'Billing sits in Perth.', 'Returns go through the depots.']) first.addLine({ speaker: 'Them', text: t });
  await sleep(60);
  await first.finish();
  const before = store.map.discussions[0].lines;
  // The call comes back to this session (mapFeed to its map again): a new MapSession for the same id.
  const again = new MapSession({ mapper: quick, store, discussion: { id: 'd-call', title: 'Call' }, timing: FAST });
  await again.start();
  again.addLine({ speaker: 'Them', text: 'And the vans are leased.' });
  await sleep(60);
  await again.finish();
  const d = store.map.discussions[0];
  assert.ok(d.lines >= before + 1, `lines went from ${before} to ${d.lines}`);
});

console.log('\nThe map library (app/map-library.js)');

await repro('a map deleted while saves of it are still queued stays deleted (no file comes back, not listed after a restart)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'saw-engine-races-'));
  try {
    for (let i = 0; i < 10; i += 1) {
      const lib = await new MapLibrary({ dir }).init();
      const e = await lib.create({ name: `Doomed ${i}` });
      const m = { ...emptyMap(), enterprises: [{ id: 'ent-a', name: 'A' }] };
      lib.save(e.id, m).catch(() => {}); // one on its way
      lib.save(e.id, { ...m, updatedAt: Date.now() + 1 }).catch(() => {}); // one queued behind it
      const removing = lib.remove(e.id);
      lib.save(e.id, m).catch(() => {}); // and one arriving while it is deleted (a call still feeding it)
      await removing;
      await sleep(80);
      await lib.flush();
      assert.ok(!existsSync(path.join(dir, `${e.id}.json`)), `round ${i}: ${e.id}.json is back in the maps folder`);
      const again = await new MapLibrary({ dir }).init();
      assert.ok(!again.list().some((x) => x.id === e.id), `round ${i}: listed again after a restart`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const bad = results.filter((ok) => !ok).length;
console.log(`\n${results.length - bad} as they should be, ${bad} problem(s)`);
process.exit(bad ? 1 : 0);
