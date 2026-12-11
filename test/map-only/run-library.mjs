// Smile & Wave Map, version 2: the map library and live switching, end to end and offline
// (phase 1: the engine and the library, no map-window UI). See harness.mjs for the stand-ins;
// the map window opens on Start and is closed again at once (KEEP_MAP_WINDOW=1 leaves it open).
// The checks drive sawApp.maps and chrome.storage.session from the control window and read the
// files on disk.
//
//   npm install --no-save --no-audit --no-fund playwright-core@1.65.2
//   node test/map-only/run-library.mjs           (KEEP=1 keeps the temp folder)
//
// 1. An empty profile starts with "My map"; a version-1 profile's map becomes the first map
//    (and, with keys, the installed app's map comes in beside it, once).
// 2. The key copy brings in the installed app's map (named from its enterprises), only once;
//    the app's own empty "My map" makes way for it, a map you named or made does not.
// 3. A call: lines reach the active map's session; "mapFeed" moves the call to another map (the
//    session it left is finished and kept), to a named session (kept even with nothing in it) and
//    back to an earlier session (re-opened: same id, same start, same name, line count kept). The
//    map and the session a call draws on can't be deleted. Stop finishes cleanly; the files are
//    valid JSON and the index's stats match them.
// 3b. A session prepared between calls (mapView) is fed at Start; an edit and a switch while an
//    update is still streaming in.
// 4. Between calls: "Ask the map" for a map is answered (offline: true) and written to that map.
// 5. Library operations: create, duplicate (independent), rename, archive, delete (to the trash),
//    edits (sawApp.maps.edit), a relaunch that keeps all of it, map files that can't be read, and
//    quitting during a call (it waits for the last update).
//
// Every check runs and is reported; the run fails (exit 1) when any check fails.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { statsOf } from '../../app/map-library.js';
import { normalizeMap } from '../../extension/lib/enterprise-map.js';
import {
  Abort, callHelpers, check, contentOf, disc, finish, ipcMessage, KEYS, launch, libraryOnDisk, mapsDir, part, readJson,
  SAMPLE, SAMPLE_NAME, say, settledOnDisk, setUp, sleep, tagOf, unsayAll, waitFor,
} from './harness.mjs';

const KEEP_MAP_WINDOW = process.env.KEEP_MAP_WINDOW === '1';

async function main() {
  console.log('Smile & Wave Map: the map library and live switching (offline)');
  const env = await setUp('saw-map-library-');
  const { claude } = env;
  const userData = path.join(env.tmp, 'profile-a');
  let a = null;
  const ids = {}; // the maps the parts share: M0 (brought in), B (second), C (between calls), D (race)
  const call = {}; // the first call: { sid, title, named }
  const unreadable = []; // [id, bytes] of map files made unreadable on purpose (and not deleted yet)
  const garbled = []; // every id made unreadable on purpose: left out of the on-disk checks, in the trash too

  try {
    // -----------------------------------------------------------------------
    await part('1. A new profile', async () => {
      a = await check('the app starts with an empty profile', () => launch(env, { userData }), { must: true });
      const l = await check('it has one map, “My map”, active and empty; nothing brought in yet, but a map to bring in', async () => {
        const x = await a.maps.list();
        assert.deepEqual(x.maps.map((m) => m.name), ['My map']);
        assert.equal(x.active, x.maps[0].id);
        assert.equal(x.importedFromMainApp, false);
        assert.equal(x.mainAppMap, true, 'the installed app has a map to bring in');
        assert.deepEqual(x.maps[0].stats, { sessions: 0, enterprises: 0, units: 0, capabilities: 0, streams: 0 });
        return x;
      });
      ids.myMap = l?.maps[0]?.id;
      await check('on disk: maps/index.json and the map’s own file', async () => {
        const { index, files } = await settledOnDisk(userData);
        assert.equal(index.maps.length, 1);
        assert.equal(files[ids.myMap].name, 'My map');
      });
      await check('the control window offers “Bring in my map from Smile & Wave” and names the map', async () => {
        await waitFor(() => a.control.evaluate(() => document.getElementById('importMap').hidden === false), { what: '#importMap to show' });
        await waitFor(async () => /My map/.test(await a.control.locator('#feedText').textContent()), { what: '#feedText to name the map' });
      });
    });

    // -----------------------------------------------------------------------
    await part('2. The key copy brings in the installed Smile & Wave’s map, once', async () => {
      if (!a) throw new Abort('the app');
      await check('one click copies the keys and brings the map in', async () => {
        await a.control.locator('#importBtn').waitFor({ state: 'visible', timeout: 15000 });
        await a.control.locator('#importBtn').click();
        const notice = a.control.locator('#notice', { hasText: 'Your keys are in' });
        await notice.waitFor({ timeout: 30000 });
        assert.match(await notice.textContent(), new RegExp(`your map from Smile & Wave too: “${SAMPLE_NAME}”`));
      }, { must: true });
      const l = await check(`it is a map of its own, “${SAMPLE_NAME}” (from its enterprises), active; importedFromMainApp is true`, async () => {
        const x = await a.maps.list();
        const m = x.maps.find((e) => e.name === SAMPLE_NAME);
        assert.ok(m, `a map named “${SAMPLE_NAME}” (have: ${x.maps.map((e) => e.name).join(', ')})`);
        assert.equal(x.active, m.id);
        assert.equal(x.importedFromMainApp, true);
        assert.equal(x.mainAppMap, false, 'nothing left to bring in');
        assert.deepEqual(m.stats, statsOf(SAMPLE));
        assert.deepEqual((await a.maps.get(m.id)).map, normalizeMap(SAMPLE), 'the map as it was there');
        ids.M0 = m.id;
        return x;
      }, { must: true });
      await check('the app’s own empty “My map” made way for it (moved to the trash, not left on the list)', async () => {
        assert.ok(!l.maps.some((x) => x.name === 'My map'), 'My map is off the list');
        assert.ok(existsSync(path.join(mapsDir(userData), 'trash', `${ids.myMap}.json`)), 'in maps/trash');
      });
      await check('on disk: importedFromMainApp is true and the files agree with the index', async () => {
        const { index, files } = await settledOnDisk(userData);
        assert.equal(index.importedFromMainApp, true);
        assert.equal(index.active, ids.M0);
        assert.deepEqual(statsOf(files[ids.M0].map), statsOf(SAMPLE));
      });
      await check('“Bring in my map” is gone from the control window', async () => {
        await waitFor(() => a.control.evaluate(() => document.getElementById('importMap').hidden === true), { what: '#importMap to hide' });
      });
      await check('copying the keys again brings no second copy of the map', async () => {
        const r = await a.maps.importKeys();
        assert.equal(r?.ok, true);
        assert.equal(r.map, null);
        assert.equal((await a.maps.list()).maps.length, 1);
      });
      await check('sawApp.maps.importFromMainApp() a second time brings no second copy either', async () => {
        const before = await a.maps.list();
        const r = await a.maps.importMap();
        const after = await a.maps.list();
        const copies = after.maps.filter((x) => x.name === SAMPLE_NAME);
        if (copies.length > 1) {
          // Put things back for the parts after this one.
          for (const x of copies) if (x.id !== ids.M0) await a.maps.remove(x.id).catch(() => {});
          await a.maps.setActive(ids.M0).catch(() => {});
        }
        assert.ok(copies.length === 1, `importFromMainApp() answered ${JSON.stringify({ ok: r?.ok, error: r?.error, name: r?.entry?.name })} and the list went from ${before.maps.length} to ${after.maps.length} maps (${copies.length} named “${SAMPLE_NAME}”)`);
        assert.equal(r?.ok, false, 'it says so');
      });
    });

    // -----------------------------------------------------------------------
    await part('3. A call, and switching what it feeds', async () => {
      if (!a || !ids.M0) throw new Abort('the map brought in');
      const { control, maps } = a;
      const { live, view, quiet, startCall, stopCall } = callHelpers(a, claude);
      const B = await check('a second map “Second client”, made without taking over (activate: false)', async () => {
        const e = await maps.create({ name: 'Second client', activate: false });
        assert.equal(e.name, 'Second client');
        assert.equal((await maps.list()).active, ids.M0, 'the active map stays');
        return e;
      }, { must: true });
      ids.B = B.id;

      const v = await check('Start listens and feeds the active map: callView names it and the call’s own session d-<start>', async () => {
        const x = await startCall({ closeMap: !KEEP_MAP_WINDOW });
        assert.equal(x.mapId, ids.M0);
        assert.equal(x.discussionId, `d-${x.startedAt}`);
        await waitFor(async () => (await control.locator('#feedText').textContent()).startsWith(`Feeding: ${SAMPLE_NAME} ▸ Call · `), { what: '#feedText “Feeding: <map> ▸ Call · …”' });
        return x;
      }, { must: true });
      call.sid = v.discussionId;

      try {
        const first = await check('lines reach that map’s session: a request with the call’s lines, the map’s own sketch, and an update in its file', async () => {
          const req = await waitFor(() => claude.log.find((r) => /\] (Speaker \d|You): /.test(tagOf(r, 'new_lines'))), { timeout: 40000, what: 'a map request with the call’s lines' });
          assert.match(tagOf(req, 'sketch'), /Northline Freight/, 'the sketch is the active map’s');
          const d = await waitFor(async () => {
            const x = disc(await maps.get(ids.M0), call.sid);
            return x?.updates >= 1 ? x : null;
          }, { timeout: 30000, what: 'an update in the session' });
          assert.equal(d.endedAt, 0, 'open while the call feeds it');
          const l = await live();
          assert.equal(l.mapId, ids.M0);
          assert.equal(l.discussionId, call.sid);
          return d;
        }, { must: true });
        call.title = first.title;
        await check('map requests carry the Claude key copied from Smile & Wave', async () => {
          assert.ok(claude.log.every((r) => r.keyIn.length), `requests without the key: ${claude.log.filter((r) => !r.keyIn.length).length}`);
        });

        const lineCount = await quiet('the first lines to be mapped');
        const m0 = disc(await maps.get(ids.M0), call.sid);
        await check(`every line heard so far is mapped into it (${Math.floor(lineCount)} lines, ${m0.updates} update(s))`, async () => {
          assert.ok(lineCount >= 2, 'both sides were heard');
          assert.equal(m0.lines, Math.floor(lineCount));
        });

        // --- to the second map ---------------------------------------------
        const r0 = claude.log.length;
        await maps.setSession({ mapFeed: { mapId: ids.B, at: Date.now() } });
        await check('mapFeed {mapId: second map}: callView, the live state and #feedText follow; the call’s session is made there', async () => {
          await waitFor(async () => {
            const x = await view();
            return x?.mapId === ids.B && x.discussionId === call.sid;
          }, { what: 'callView to name the second map' });
          const d = await waitFor(async () => disc(await maps.get(ids.B), call.sid), { what: 'the session in the second map' });
          assert.equal(d.endedAt, 0);
          assert.equal(d.title, call.title);
          await waitFor(async () => (await live())?.mapId === ids.B, { what: 'the live state to name the second map' });
          await waitFor(async () => (await control.locator('#feedText').textContent()).startsWith('Feeding: Second client ▸ Call · '), { what: '#feedText' });
        });
        await check('the first map’s session is finished (endedAt set) and kept, with its updates', async () => {
          const d = await waitFor(async () => {
            const x = disc(await maps.get(ids.M0), call.sid);
            return x?.endedAt > 0 ? x : null;
          }, { what: 'endedAt in the first map' });
          assert.equal(d.updates, m0.updates, 'no update after the switch (nothing was waiting)');
          assert.equal(d.lines, m0.lines);
        });

        say('Fleet maintenance is outsourced to a dealer network.');
        say('Spare parts are ordered by the depot managers.');
        await check('new lines go to the second map (its own sketch; the lines before the switch only as context)', async () => {
          const req = await waitFor(() => claude.log.slice(r0).find((r) => /Fleet maintenance/.test(tagOf(r, 'new_lines'))), { timeout: 30000, what: 'a request with the new lines' });
          assert.doesNotMatch(tagOf(req, 'sketch'), /Northline Freight/, 'not the first map’s sketch');
          assert.match(tagOf(req, 'earlier_lines'), /incompetent|invoice/i, 'what was said just before, as context');
          assert.doesNotMatch(tagOf(req, 'new_lines'), /incompetent/i, 'earlier lines are not mapped again');
          await waitFor(async () => (disc(await maps.get(ids.B), call.sid)?.updates || 0) >= 1, { timeout: 30000, what: 'an update in the second map' });
          assert.ok(statsOf((await maps.get(ids.B)).map).enterprises >= 1, 'the second map has content now');
          assert.equal(disc(await maps.get(ids.M0), call.sid).updates, m0.updates, 'the first map’s session got none of it');
          assert.ok(!claude.log.slice(r0).some((r) => /Fleet maintenance/.test(contentOf(r)) && /Northline Freight/.test(tagOf(r, 'sketch'))), 'no request for the first map with the new lines');
        });
        await quiet('the second map’s lines to be mapped');
        const bCall = disc(await maps.get(ids.B), call.sid);
        await check('the map the call draws on can’t be deleted: sawApp.maps.remove answers { ok: false, error } and the map stays', async () => {
          const r = await maps.remove(ids.B);
          assert.equal(r?.ok, false, `remove() answered ${JSON.stringify(r)}`);
          assert.ok(r.error, 'with a reason');
          assert.ok((await maps.list()).maps.some((x) => x.id === ids.B));
          assert.ok(existsSync(path.join(mapsDir(userData), `${ids.B}.json`)));
        });

        // While the call is elsewhere, its session in the first map is renamed (as the map window does).
        await check('edit rename-session on the session the call left: done', async () => {
          const r = await maps.edit(ids.M0, { kind: 'rename-session', id: call.sid, title: 'Pricing call' });
          assert.equal(r?.ok, true, JSON.stringify(r));
          assert.equal(disc(await maps.get(ids.M0), call.sid).title, 'Pricing call');
        });

        // --- to a named session in the second map ---------------------------
        call.named = `s-${Date.now().toString(36)}`;
        await maps.setSession({ mapFeed: { mapId: ids.B, sessionId: call.named, title: 'Vendor landscape', keep: true, at: Date.now() } });
        await check('mapFeed {sessionId, title: “Vendor landscape”, keep}: the call feeds that new session', async () => {
          await waitFor(async () => {
            const x = await view();
            return x?.mapId === ids.B && x.discussionId === call.named;
          }, { what: 'callView to name the new session' });
          const d = await waitFor(async () => disc(await maps.get(ids.B), call.named), { what: 'the new session in the map' });
          assert.equal(d.title, 'Vendor landscape');
          assert.equal(d.endedAt, 0);
          await waitFor(async () => (await live())?.discussionId === call.named, { what: 'the live state' });
          await waitFor(async () => (await control.locator('#feedText').textContent()) === 'Feeding: Second client ▸ Vendor landscape', { what: '#feedText “Feeding: Second client ▸ Vendor landscape”' });
        });
        await check('the call’s session in the second map is finished and kept', async () => {
          const d = await waitFor(async () => {
            const x = disc(await maps.get(ids.B), call.sid);
            return x?.endedAt > 0 ? x : null;
          }, { what: 'endedAt' });
          assert.equal(d.updates, bCall.updates);
        });
        await check('the session a call draws into can’t be deleted (edit delete-session is refused)', async () => {
          const r = await maps.edit(ids.B, { kind: 'delete-session', id: call.named });
          assert.equal(r?.ok, false, JSON.stringify(r));
          assert.ok(r.error, 'with a reason');
          assert.ok(disc(await maps.get(ids.B), call.named), 'still there');
        });
        await sleep(1500);

        // --- back to the first map's session -------------------------------
        await maps.setSession({ mapFeed: { mapId: ids.M0, at: Date.now() } });
        const reopened = await check('mapFeed {mapId: first map}: the call’s session there is re-opened (same id, same start)', async () => {
          await waitFor(async () => {
            const x = await view();
            return x?.mapId === ids.M0 && x.discussionId === call.sid;
          }, { what: 'callView to name the first map again' });
          const d = await waitFor(async () => {
            const x = disc(await maps.get(ids.M0), call.sid);
            return x && x.endedAt === 0 ? x : null;
          }, { what: 'the session to be open again' });
          assert.equal(d.startedAt, first.startedAt, 'its start is kept');
          assert.ok(d.updates >= m0.updates);
          return d;
        });
        await check('… and it keeps the name it was given while the call was elsewhere', async () => {
          assert.equal(reopened?.title, 'Pricing call', `re-opened as “${reopened?.title}”`);
        });
        await check('the named session it left is finished and kept, though nothing was mapped into it', async () => {
          const d = await waitFor(async () => {
            const x = disc(await maps.get(ids.B), call.named);
            return x?.endedAt > 0 ? x : null;
          }, { what: 'the named session to be finished' });
          assert.equal(d.updates, 0);
          assert.equal(d.title, 'Vendor landscape');
        });

        const r1 = claude.log.length;
        say('Returns go back through the Perth depot.');
        await check('lines go to the re-opened session (the first map’s sketch)', async () => {
          const req = await waitFor(() => claude.log.slice(r1).find((r) => /Perth depot/.test(tagOf(r, 'new_lines'))), { timeout: 30000, what: 'a request with the line' });
          assert.match(tagOf(req, 'sketch'), /Northline Freight/);
          await waitFor(async () => (disc(await maps.get(ids.M0), call.sid)?.updates || 0) > m0.updates, { what: 'an update in the re-opened session' });
        });
        const r2 = claude.log.length;
        await maps.setSession({ enterpriseMapAsks: [{ id: 'h:live-1', who: 'Tester', text: 'Add a value stream for onboarding new depots', at: Date.now(), mapId: ids.M0, discussionId: call.sid }] });
        await check('“Ask the map” for the fed session goes to the call’s session and is done', async () => {
          const req = await waitFor(() => claude.log.slice(r2).find((r) => /onboarding new depots/.test(tagOf(r, 'requests'))), { timeout: 30000, what: 'the request to reach Claude' });
          assert.match(tagOf(req, 'sketch'), /Northline Freight/);
          await waitFor(async () => (await live())?.asks?.find((x) => x.id === 'h:live-1')?.status === 'done', { what: 'the request to be done' });
        });
        await quiet('the last lines to be mapped');
        await check('the re-opened session keeps counting its lines (its line count never goes down)', async () => {
          const d = disc(await maps.get(ids.M0), call.sid);
          assert.ok(d.lines >= m0.lines, `its lines went from ${m0.lines} to ${d.lines} once it was re-opened`);
        });
      } finally {
        // --- Stop --------------------------------------------------------
        await check('Stop: ready again, no error, callView says the call ended', async () => {
          await stopCall();
          assert.equal(await control.locator('#error').isHidden(), true, `no error (${await control.locator('#error').textContent()})`);
          assert.doesNotMatch(await control.locator('#mapText').textContent(), /problem|Couldn’t/);
          const x = await view();
          assert.equal(x.mapId, ids.M0);
          assert.equal(x.discussionId, call.sid);
        });
        unsayAll();
      }
      await check('after Stop the live state says the session ended (the map window’s live pill reads it)', async () => {
        try {
          await waitFor(async () => (await live())?.state === 'ended', { timeout: 8000, what: 'enterpriseMapLive.state “ended”' });
        } catch (e) {
          const l = await live();
          throw new Error(`${e.message}: it still says ${JSON.stringify({ state: l?.state, mapId: l?.mapId === ids.M0 ? '(the first map)' : l?.mapId, discussionId: l?.discussionId === call.sid ? '(the call’s session)' : l?.discussionId })}`);
        }
      });
      await check('after Stop: every session the call touched is ended and kept, the named one too', async () => {
        const m = await maps.get(ids.M0);
        const b = await maps.get(ids.B);
        const d0 = disc(m, call.sid);
        assert.ok(d0?.endedAt > 0 && d0.updates >= 2, `first map: ${JSON.stringify(d0 && { endedAt: d0.endedAt, updates: d0.updates })}`);
        assert.ok(disc(b, call.sid)?.endedAt > 0, 'second map: the call’s session');
        const n = disc(b, call.named);
        assert.ok(n, 'second map: “Vendor landscape” is still there');
        assert.ok(n.endedAt > 0);
        // The first map's sessions from before are as they were.
        for (const s of SAMPLE.discussions) {
          const d = disc(m, s.id);
          assert.ok(d, `${s.id} kept`);
          assert.equal(d.updates, s.updates);
          assert.equal(d.lines, s.lines);
        }
      });
      await check('on disk: valid JSON, the index’s stats match every file, no *.tmp left', async () => {
        const { files } = await settledOnDisk(userData);
        assert.ok(disc(files[ids.B], call.named), 'the named session is in the second map’s file');
        assert.ok(disc(files[ids.M0], call.sid)?.endedAt > 0);
      });
    });

    // -----------------------------------------------------------------------
    await part('3b. A session prepared between calls; an edit and a switch while an update is streaming in', async () => {
      if (!a) throw new Abort('the app');
      const { control, maps } = a;
      const { view, quiet, startCall, stopCall } = callHelpers(a, claude);
      const sPrep = `s-${Date.now().toString(36)}`;
      const D = await check('a new map with a session made for the next call (as the map window makes one between calls), shown there', async () => {
        const e = await maps.create({ name: 'Race track' });
        const r = await maps.edit(e.id, { kind: 'new-session', id: sPrep, title: 'Prepared session' });
        assert.equal(r?.ok, true, `edit new-session answered ${JSON.stringify(r)}`);
        await maps.setSession({ mapView: { mapId: e.id, sessionId: sPrep, title: 'Prepared session', fresh: true } });
        assert.equal((await maps.list()).active, e.id);
        return e;
      }, { must: true });
      ids.D = D.id;
      await check('Start feeds the prepared session (mapView, fresh), not a new call session', async () => {
        const x = await startCall({ closeMap: !KEEP_MAP_WINDOW });
        assert.equal(x.mapId, D.id);
        assert.equal(x.discussionId, sPrep);
        await waitFor(async () => (await control.locator('#feedText').textContent()) === 'Feeding: Race track ▸ Prepared session', { what: '#feedText “Feeding: Race track ▸ Prepared session”' });
        assert.deepEqual((await maps.get(D.id)).map.discussions.map((d) => d.id), [sPrep], 'no other session made');
      }, { must: true });
      const sRace = `s-${Date.now().toString(36)}r`;
      try {
        await quiet('the opening lines to be mapped');
        claude.ctl.delayMs = 350; // each reply now streams in over 4 s or so
        const r0 = claude.log.length;
        const u0 = disc(await maps.get(D.id), sPrep).updates;
        say('Prices are set by the regional managers.');
        const slow = await check('an update is streaming in, its first part already on the map', async () => {
          const req = await waitFor(() => claude.log.slice(r0).find((r) => /regional managers/.test(tagOf(r, 'new_lines'))), { timeout: 20000, what: 'the request' });
          await waitFor(async () => disc(await maps.get(D.id), sPrep).updates > u0, { timeout: 10000, what: 'its first part on the map' });
          assert.equal(req.done, false, 'still streaming');
          return req;
        }, { must: true });
        await check('edit rename-session on the fed session meanwhile: done', async () => {
          const r = await maps.edit(D.id, { kind: 'rename-session', id: sPrep, title: 'Pricing, prepared' });
          assert.equal(r?.ok, true, JSON.stringify(r));
        });
        await maps.setSession({ mapFeed: { mapId: D.id, sessionId: sRace, title: 'Pricing deep dive', keep: true, at: Date.now() } });
        await check('mapFeed to a new named session meanwhile: the call feeds it, and it is on the map', async () => {
          await waitFor(async () => (await view())?.discussionId === sRace, { what: 'callView to name it' });
          await waitFor(async () => disc(await maps.get(D.id), sRace), { what: 'the session on the map' });
          assert.equal(slow.done, false, 'the reply was still streaming in when the session was made');
        });
        await waitFor(() => claude.log.slice(r0).every((r) => r.done), { timeout: 40000, what: 'the slow replies to end' });
        await sleep(1500);
        claude.ctl.delayMs = 2;
        await check('once that reply has landed: the new session is still on the map, and the rename made meanwhile stands', async () => {
          const m = await maps.get(D.id);
          assert.ok(disc(m, sRace), `“Pricing deep dive” is gone from the map (sessions now: ${m.map.discussions.map((d) => `“${d.title}”`).join(', ')})`);
          assert.equal(disc(m, sPrep)?.title, 'Pricing, prepared');
        });
      } finally {
        claude.ctl.delayMs = 2;
        await check('Stop', stopCall);
        unsayAll();
      }
      await check('… and the new session survives Stop (named and kept, though nothing was mapped into it)', async () => {
        const m = await maps.get(D.id);
        assert.ok(disc(m, sRace), `not on the map after Stop (sessions: ${m.map.discussions.map((d) => `“${d.title}”`).join(', ')})`);
      });
      await check('the prepared session the call left is finished and kept, with its new name', async () => {
        const d = disc(await maps.get(D.id), sPrep);
        assert.ok(d?.endedAt > 0 && d.updates >= 1);
        assert.equal(d.title, 'Pricing, prepared');
      });
      await check('on disk: whole and consistent', () => settledOnDisk(userData));
    });

    // -----------------------------------------------------------------------
    await part('4. “Ask the map” between calls', async () => {
      if (!a) throw new Abort('the app');
      const { maps } = a;
      const C = await check('an empty map for it', () => maps.create({ name: 'Between calls', activate: false }), { must: true });
      ids.C = C.id;
      const before = (await maps.session('enterpriseMapAsks')) || [];
      const r0 = claude.log.length;
      await maps.setSession({ enterpriseMapAsks: [...before, { id: 'h:offline-1', who: 'Tester', text: 'Add a value stream for onboarding new clients', at: Date.now(), mapId: C.id, discussionId: '' }] });
      await check('the request reaches Claude in <requests>, with that map’s sketch', async () => {
        const req = await waitFor(() => claude.log.slice(r0).find((r) => /onboarding new clients/.test(tagOf(r, 'requests'))), { timeout: 30000, what: 'a map request with the request' });
        assert.doesNotMatch(tagOf(req, 'sketch'), /Northline Freight/);
      });
      await check('the answer is written to that map, in a notes session of its own (ended)', async () => {
        const rec = await waitFor(async () => {
          const r = await maps.get(C.id);
          return statsOf(r.map).enterprises > 0 ? r : null;
        }, { timeout: 30000, what: 'the map to change' });
        const notes = rec.map.discussions.find((d) => d.id.startsWith('s-'));
        assert.ok(notes, 'a session for it');
        assert.match(notes.title, /^Notes · /);
        assert.equal(notes.updates, 1);
        assert.ok(notes.endedAt > 0, 'nothing stays live between calls');
      });
      await check('the live state says offline: true for that map, and the request is done', async () => {
        await waitFor(async () => {
          const l = await maps.session('enterpriseMapLive');
          return l?.offline === true && l.mapId === C.id && l.asks?.find((x) => x.id === 'h:offline-1')?.status === 'done';
        }, { timeout: 20000, what: 'offline: true and status done' });
      });
      if (!call.named) throw new Abort('the named session from part 3');
      const r1 = claude.log.length;
      const asks = (await maps.session('enterpriseMapAsks')) || [];
      await maps.setSession({ enterpriseMapAsks: [...asks, { id: 'h:offline-2', who: 'Tester', text: 'List the truck vendors', at: Date.now(), mapId: ids.B, discussionId: call.named }] });
      await check('a request for a named session of another map lands in that session', async () => {
        await waitFor(() => claude.log.slice(r1).some((r) => /truck vendors/.test(tagOf(r, 'requests'))), { timeout: 30000, what: 'the request' });
        const d = await waitFor(async () => {
          const x = disc(await maps.get(ids.B), call.named);
          return x?.updates === 1 ? x : null;
        }, { timeout: 30000, what: 'an update in “Vendor landscape”' });
        assert.ok(d.endedAt > 0);
        await waitFor(async () => {
          const l = await maps.session('enterpriseMapLive');
          return l?.offline && l.mapId === ids.B && l.discussionId === call.named && l.asks?.find((x) => x.id === 'h:offline-2')?.status === 'done';
        }, { what: 'the live state for it' });
      });
      await check('on disk: the files and the index agree', async () => {
        const { index, files } = await settledOnDisk(userData);
        assert.ok(index.maps.find((e) => e.id === C.id).stats.enterprises > 0);
        assert.equal(disc(files[ids.B], call.named)?.updates, 1);
      });
    });

    // -----------------------------------------------------------------------
    const expected = {}; // what a relaunch must find
    await part('5. Library operations through sawApp.maps', async () => {
      if (!a) throw new Abort('the app');
      const { maps } = a;
      const activeBefore = (await maps.list()).active;
      const ops = await check('create: a new empty map, without taking over when activate is false', async () => {
        const e = await maps.create({ name: 'Ops test', activate: false });
        const l = await maps.list();
        assert.ok(l.maps.some((x) => x.id === e.id && x.name === 'Ops test' && !x.archived));
        assert.equal(l.active, activeBefore);
        assert.ok(existsSync(path.join(mapsDir(userData), `${e.id}.json`)));
        return e;
      }, { must: true });
      const src = await check('create with a map: it holds that map and becomes the active one', async () => {
        const e = await maps.create({ name: 'Ops source', map: SAMPLE });
        const l = await maps.list();
        assert.equal(l.active, e.id);
        assert.deepEqual(e.stats, statsOf(SAMPLE));
        return e;
      }, { must: true });
      const copy = await check('duplicate: a copy under its own id and name, with the same content', async () => {
        const e = await maps.duplicate(src.id, 'Ops copy');
        assert.notEqual(e.id, src.id);
        assert.equal(e.name, 'Ops copy');
        assert.deepEqual(e.stats, statsOf(SAMPLE));
        const [x, y] = [await maps.get(src.id), await maps.get(e.id)];
        assert.deepEqual(y.map, x.map);
        return e;
      }, { must: true });
      await check('the copy is independent: changing it leaves the original (and its file) as it was', async () => {
        const srcFile = path.join(mapsDir(userData), `${src.id}.json`);
        await settledOnDisk(userData);
        const bytes = readFileSync(srcFile, 'utf8');
        const c = await maps.get(copy.id);
        c.map.enterprises.push({ id: 'ent-extra', name: 'Extra Co', description: '' });
        c.map.discussions = c.map.discussions.slice(0, 1);
        c.map.updatedAt = Date.now();
        await maps.save(copy.id, c.map);
        const [x, y] = [await maps.get(src.id), await maps.get(copy.id)];
        assert.equal(y.map.enterprises.length, SAMPLE.enterprises.length + 1);
        assert.equal(y.map.discussions.length, 1);
        assert.deepEqual(x.map.enterprises.map((e) => e.id), SAMPLE.enterprises.map((e) => e.id));
        assert.equal(x.map.discussions.length, SAMPLE.discussions.length);
        await settledOnDisk(userData);
        assert.equal(readFileSync(srcFile, 'utf8'), bytes, 'the original’s file is untouched');
      });
      await check('rename: the list and the file carry the new name', async () => {
        await maps.update(ops.id, { name: 'Ops renamed' });
        assert.equal((await maps.list()).maps.find((x) => x.id === ops.id).name, 'Ops renamed');
        assert.equal((await maps.get(ops.id)).name, 'Ops renamed');
        const { files } = await settledOnDisk(userData);
        assert.equal(files[ops.id].name, 'Ops renamed');
      });
      await check('archive: still listed (archived: true) and still on disk', async () => {
        await maps.update(ops.id, { archived: true });
        const e = (await maps.list()).maps.find((x) => x.id === ops.id);
        assert.equal(e.archived, true);
        const { index } = await settledOnDisk(userData);
        assert.equal(index.maps.find((x) => x.id === ops.id).archived, true);
      });
      await check('delete the active map: { ok: true }, its file moves to maps/trash, it leaves the list, another (unarchived) map is active', async () => {
        await maps.setActive(copy.id);
        const removed = await maps.remove(copy.id);
        assert.equal(removed?.ok, true, `remove() answered ${JSON.stringify(removed)}`);
        const l = await maps.list();
        assert.ok(!l.maps.some((x) => x.id === copy.id));
        assert.ok(l.active && l.active !== copy.id, 'another map is active');
        assert.equal(l.maps.find((x) => x.id === l.active).archived, false, 'not an archived one');
        assert.equal(await maps.get(copy.id), null);
        const { trash } = await settledOnDisk(userData);
        assert.ok(trash.includes(`${copy.id}.json`), 'in the trash');
        assert.ok(!existsSync(path.join(mapsDir(userData), `${copy.id}.json`)), 'not in the maps folder');
        const again = await maps.remove(copy.id);
        assert.equal(again?.ok, false, `deleting it again does nothing (answered ${JSON.stringify(again)})`);
      });

      // Edits, as the map window makes them (applied in the main process to the newest copy).
      const stage = SAMPLE.valueStreams[0].stages[0];
      const cap = SAMPLE.capabilities.find((c) => !SAMPLE.capabilities.some((x) => x.parent === c.id)) || SAMPLE.capabilities[0];
      await check('edit new-session: made with its id and title; the same id again changes nothing; a bad id is refused', async () => {
        const r = await maps.edit(src.id, { kind: 'new-session', id: 's-edit0001', title: 'Edit session' });
        assert.equal(r?.ok, true, JSON.stringify(r));
        const d = disc(await maps.get(src.id), 's-edit0001');
        assert.equal(d?.title, 'Edit session');
        const same = await maps.edit(src.id, { kind: 'new-session', id: 's-edit0001', title: 'Again' });
        assert.ok(same?.ok === false && same.unchanged, JSON.stringify(same));
        const bad = await maps.edit(src.id, { kind: 'new-session', id: 'not a session id', title: 'x' });
        assert.ok(bad?.ok === false && bad.error, JSON.stringify(bad));
      });
      await check('edit rename-session: renamed', async () => {
        const r = await maps.edit(src.id, { kind: 'rename-session', id: 's-edit0001', title: 'Edit session, renamed' });
        assert.equal(r?.ok, true, JSON.stringify(r));
        assert.equal(disc(await maps.get(src.id), 's-edit0001').title, 'Edit session, renamed');
      });
      await check(`edit rename-element (stage “${stage.name}”): renamed; the same name again changes nothing`, async () => {
        const r = await maps.edit(src.id, { kind: 'rename-element', id: stage.id, name: 'Renamed stage' });
        assert.equal(r?.ok, true, JSON.stringify(r));
        const m = (await maps.get(src.id)).map;
        assert.equal(m.valueStreams.flatMap((v) => v.stages).find((s) => s.id === stage.id)?.name, 'Renamed stage');
        const same = await maps.edit(src.id, { kind: 'rename-element', id: stage.id, name: 'Renamed stage' });
        assert.ok(same?.ok === false && same.unchanged, JSON.stringify(same));
      });
      await check(`edit delete-element (capability “${cap.name}”): off the whole map`, async () => {
        const r = await maps.edit(src.id, { kind: 'delete-element', id: cap.id });
        assert.equal(r?.ok, true, JSON.stringify(r));
        assert.ok(!(await maps.get(src.id)).map.capabilities.some((c) => c.id === cap.id));
      });
      await check('edit delete-session: the session goes', async () => {
        const r = await maps.edit(src.id, { kind: 'delete-session', id: 's-edit0001' });
        assert.equal(r?.ok, true, JSON.stringify(r));
        assert.equal(disc(await maps.get(src.id), 's-edit0001'), null);
      });
      await check('an unknown edit is refused, and an edit of a map that is gone too', async () => {
        const r = await maps.edit(src.id, { kind: 'paint-it-blue' });
        assert.ok(r?.ok === false && r.error, JSON.stringify(r));
        const gone = await maps.edit(copy.id, { kind: 'rename-session', id: 'x', title: 'y' });
        assert.ok(gone?.ok === false, JSON.stringify(gone));
      });
      await check('on disk after the edits: whole and consistent', () => settledOnDisk(userData));
      const l = await maps.list();
      Object.assign(expected, { list: l, deleted: [ids.myMap, copy.id].filter(Boolean), archived: ops.id, edited: src.id });
    });

    // -----------------------------------------------------------------------
    await part('5b. After a relaunch, with two map files that can’t be read', async () => {
      if (!a || !expected.list) throw new Abort('the library operations');
      await settledOnDisk(userData);
      await a.app.close();
      a = null;
      // One file is not JSON any more; another holds a map from a newer version (map.version 2).
      if (ids.C) {
        const f = path.join(mapsDir(userData), `${ids.C}.json`);
        writeFileSync(f, '{ "version": 1, "id": "garbled');
        unreadable.push([ids.C, readFileSync(f, 'utf8')]);
        garbled.push(ids.C);
      }
      if (expected.archived) {
        const f = path.join(mapsDir(userData), `${expected.archived}.json`);
        const rec = JSON.parse(readFileSync(f, 'utf8'));
        rec.map.version = 2;
        writeFileSync(f, JSON.stringify(rec));
        unreadable.push([expected.archived, readFileSync(f, 'utf8')]);
        garbled.push(expected.archived);
      }
      a = await check('the app starts again with the same profile', () => launch(env, { userData }), { must: true });
      await check('the same maps (names, archived, stats), the same active map, nothing brought in again, nothing deleted back', async () => {
        const l = await a.maps.list();
        const pick = (x) => ({ id: x.id, name: x.name, archived: x.archived, stats: x.stats });
        const byId = (x, y) => x.id.localeCompare(y.id);
        assert.deepEqual(l.maps.map(pick).sort(byId), expected.list.maps.map(pick).sort(byId));
        assert.equal(l.active, expected.list.active);
        assert.equal(l.importedFromMainApp, true);
        assert.equal(l.mainAppMap, false);
        for (const id of expected.deleted) assert.ok(!l.maps.some((x) => x.id === id), `${id} stays deleted`);
      });
      await check('an edited map reads back as edited', async () => {
        const m = (await a.maps.get(expected.edited)).map;
        assert.equal(m.valueStreams.flatMap((v) => v.stages).find((s) => s.id === SAMPLE.valueStreams[0].stages[0].id)?.name, 'Renamed stage');
      });
      for (const [id, bytes] of unreadable) {
        const what = id === ids.C ? 'not JSON' : 'map.version 2';
        await check(`a map file that can’t be read (${what}): get() is refused; rename, duplicate and edits change nothing, on disk or in the list`, async () => {
          const before = (await a.maps.list()).maps.find((x) => x.id === id);
          assert.ok(before, 'still listed');
          await assert.rejects(() => a.maps.get(id), 'get() is refused');
          const e = await a.maps.edit(id, { kind: 'new-session', id: 's-nope0001', title: 'Nope' });
          assert.equal(e?.ok, false, `edit answered ${JSON.stringify(e)}`);
          const dup = await a.maps.duplicate(id, 'A copy of nothing').then(() => 'made', (err) => ipcMessage(err));
          assert.notEqual(dup, 'made', 'no copy is made');
          const ren = await a.maps.update(id, { name: 'Renamed while unreadable', archived: !before.archived }).then(() => 'done', (err) => ipcMessage(err));
          assert.notEqual(ren, 'done', 'the rename is refused');
          const after = (await a.maps.list()).maps.find((x) => x.id === id);
          assert.equal(readFileSync(path.join(mapsDir(userData), `${id}.json`), 'utf8'), bytes, 'the file is untouched');
          assert.deepEqual({ name: after.name, archived: after.archived }, { name: before.name, archived: before.archived }, 'the list shows it as it was, after the refused rename');
          assert.ok(!(await a.maps.list()).maps.some((x) => x.name === 'A copy of nothing'));
        });
      }
      await check('on disk: whole and consistent (the unreadable files aside)', () => settledOnDisk(userData, { except: garbled }));
      await check('an unreadable map can still be deleted (to the trash)', async () => {
        const [id] = unreadable[0] || [];
        if (!id) throw new Error('no unreadable map');
        const r = await a.maps.remove(id);
        assert.equal(r?.ok, true, JSON.stringify(r));
        assert.ok(existsSync(path.join(mapsDir(userData), 'trash', `${id}.json`)));
        unreadable.shift();
      });
    });

    // -----------------------------------------------------------------------
    await part('5c. Quitting during a call waits for the map’s last update', async () => {
      if (!a) throw new Abort('the app');
      const { maps } = a;
      const { quiet, startCall } = callHelpers(a, claude);
      const x = await check('a call on the active map', () => startCall({ closeMap: true }), { must: true });
      await quiet('the opening lines to be mapped');
      const u0 = disc(await maps.get(x.mapId), x.discussionId)?.updates || 0;
      claude.ctl.delayMs = 350;
      const r0 = claude.log.length;
      say('The depots close at six on Saturdays.');
      await check('an update is streaming in', () => waitFor(() => claude.log.slice(r0).some((r) => /depots close/.test(tagOf(r, 'new_lines')) && !r.done), { what: 'the request' }), { must: true });
      const t0 = Date.now();
      const exited = new Promise((r) => a.app.process().once('exit', () => r(Date.now())));
      await a.app.evaluate(({ app }) => app.quit()).catch(() => {});
      const gone = await Promise.race([exited, sleep(70000).then(() => 0)]);
      claude.ctl.delayMs = 2;
      unsayAll();
      await check('the app quits by itself once the last update is in (within a minute, not before)', async () => {
        assert.ok(gone, 'still running after 70 s');
        assert.ok(gone - t0 >= 1000, `it quit after ${gone - t0} ms, with the reply still streaming`);
      });
      a = null;
      await check('on disk: the call’s session is ended, the update that was streaming in is in, the library whole', async () => {
        const rec = await readJson(path.join(mapsDir(userData), `${x.mapId}.json`));
        const d = rec.map.discussions.find((s) => s.id === x.discussionId);
        assert.ok(d, 'the session is there');
        assert.ok(d.endedAt > 0, 'ended');
        assert.ok(d.updates > u0, `updates ${u0} → ${d.updates}`);
        await libraryOnDisk(userData, { except: garbled });
      });
    });
  } finally {
    await a?.app.close().catch(() => {});
    a = null;
    claude.ctl.delayMs = 2;
    unsayAll();
  }

  // -------------------------------------------------------------------------
  await part('1b. A profile from the first version (one map in smile-and-wave-map.json)', async () => {
    const v1 = structuredClone(SAMPLE);
    v1.enterprises[0].name = 'Acme Mining';
    v1.enterprises[1].name = 'Bolt Logistics';
    v1.enterprises.push({ id: 'ent-cobalt-bank', name: 'Cobalt Bank', description: '', discussions: [], firstSeen: 0, lastSeen: 0 });
    const v1Name = 'Acme Mining, Bolt Logistics and more';
    const ud = path.join(env.tmp, 'profile-v1');
    mkdirSync(ud, { recursive: true });
    writeFileSync(path.join(ud, 'smile-and-wave-map.json'), JSON.stringify({ version: 1, local: { enterpriseMap: v1 } }, null, 2));
    let b = null;
    try {
      b = await check('the app starts with it (no installed Smile & Wave here)', () => launch(env, { userData: ud, mainDir: env.noMainApp }), { must: true });
      await check(`its map is the first library map, “${v1Name}” (named from its enterprises), active, whole; no “My map”`, async () => {
        const l = await b.maps.list();
        assert.deepEqual(l.maps.map((m) => m.name), [v1Name]);
        assert.equal(l.active, l.maps[0].id);
        assert.deepEqual(l.maps[0].stats, statsOf(v1));
        assert.deepEqual((await b.maps.get(l.maps[0].id)).map, normalizeMap(v1), 'the map as it was');
      });
      await check('on disk: whole', () => settledOnDisk(ud));
      await b.app.close();
      b = await launch(env, { userData: ud, mainDir: env.noMainApp });
      await check('a second start does not bring it in again', async () => {
        assert.deepEqual((await b.maps.list()).maps.map((m) => m.name), [v1Name]);
      });
    } finally {
      await b?.app.close().catch(() => {});
    }
  });

  await part('1c. A first-version profile with keys, and Smile & Wave installed with a map', async () => {
    const v1 = structuredClone(SAMPLE);
    v1.enterprises[0].name = 'Acme Mining';
    v1.enterprises[1].name = 'Bolt Logistics';
    const ud = path.join(env.tmp, 'profile-v1-keys');
    mkdirSync(ud, { recursive: true });
    // Keys in plain text: the first version sealed them, and they read the same either way.
    writeFileSync(path.join(ud, 'smile-and-wave-map.json'), JSON.stringify({ version: 1, local: { settings: { deepgramApiKey: KEYS.deepgram, anthropicApiKey: KEYS.anthropic, enterpriseMap: true }, enterpriseMap: v1 } }, null, 2));
    let b = null;
    try {
      b = await check('the app starts with it', () => launch(env, { userData: ud }), { must: true });
      await check('its own map stays and the installed app’s map is brought in once, beside it', async () => {
        const l = await b.maps.list();
        assert.deepEqual(l.maps.map((m) => m.name).sort(), ['Acme Mining, Bolt Logistics', SAMPLE_NAME].sort());
        assert.equal(l.importedFromMainApp, true);
        assert.equal(l.mainAppMap, false);
      });
      await check('on disk: whole', () => settledOnDisk(ud));
      await b.app.close();
      b = await launch(env, { userData: ud });
      await check('a second start brings nothing in again', async () => {
        assert.equal((await b.maps.list()).maps.length, 2);
      });
    } finally {
      await b?.app.close().catch(() => {});
    }
  });

  await part('2b. Only the app’s own empty “My map” makes way: one you renamed stays', async () => {
    const ud = path.join(env.tmp, 'profile-renamed');
    let b = null;
    try {
      b = await check('a new profile; “My map” renamed to “Client X” (still empty)', async () => {
        const x = await launch(env, { userData: ud });
        const my = (await x.maps.list()).maps[0];
        await x.maps.update(my.id, { name: 'Client X' });
        return x;
      }, { must: true });
      await check('the key copy brings the map in beside it; “Client X” stays', async () => {
        await b.control.locator('#importBtn').click();
        await b.control.locator('#notice', { hasText: 'Your keys are in' }).waitFor({ timeout: 30000 });
        const l = await b.maps.list();
        assert.deepEqual(l.maps.map((m) => m.name).sort(), ['Client X', SAMPLE_NAME].sort());
        assert.equal(l.importedFromMainApp, true);
      });
    } finally {
      await b?.app.close().catch(() => {});
    }
  });

  await part('2c. … and one you made stays too', async () => {
    const ud = path.join(env.tmp, 'profile-made');
    let b = null;
    try {
      b = await check('a new profile; a map “Made by me” made and active (empty)', async () => {
        const x = await launch(env, { userData: ud });
        await x.maps.create({ name: 'Made by me' });
        return x;
      }, { must: true });
      await check('sawApp.maps.importFromMainApp() brings the map in; “Made by me” stays', async () => {
        const r = await b.maps.importMap();
        assert.equal(r?.ok, true, JSON.stringify({ ok: r?.ok, error: r?.error }));
        const names = (await b.maps.list()).maps.map((m) => m.name);
        assert.ok(names.includes('Made by me') && names.includes(SAMPLE_NAME), names.join(', '));
      });
    } finally {
      await b?.app.close().catch(() => {});
    }
  });

  await env.tearDown();
  finish(env);
}

main().catch((e) => {
  console.error(`\n  ✗ ${e.stack || e.message}`);
  process.exit(1);
});
