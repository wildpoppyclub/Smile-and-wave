// Smile & Wave Map, version 2: the map window's library UI, end to end and offline (phase 2).
// The real app with the stand-ins of harness.mjs; the map window (extension/map/map.html?only=map)
// is driven through its DOM: the sidebar (#library: #libList li.lib-item[data-map], [data-open],
// [data-act=rename|duplicate|archive|unarchive|delete|delete-confirm], #libSearch, #newMap,
// #libArchived, #libImport, #libImportJson), the toolbar (#discussion, #newSession, #renameSession,
// #openSwitcher), the name dialog (#nameDialog, #nameInput, #nameForm, #nameCancel), the switcher
// (#switcher, #switchInput, #switchList li[data-action]), Ctrl+K and Ctrl+Shift+N, "Ask the map"
// (#askInput, #askSend) and the details panel's element actions ([data-el-act]). What the UI does
// is checked through sawApp.maps, chrome.storage.session and the files on disk.
//
//   npm install --no-save --no-audit --no-fund playwright-core@1.65.2
//   node test/map-only/run-map-window.mjs        (KEEP=1 keeps the temp folder)

import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  Abort, callHelpers, check, disc, finish, launch, mapsDir, part, SAMPLE, SAMPLE_NAME, settledOnDisk, setUp, sleep, tagOf, unsayAll, waitFor, watchPage,
} from './harness.mjs';

/** The map window, and small ways to drive it. */
function mapWindow(page) {
  const $ = (sel) => page.locator(sel);
  const w = {
    page,
    $,
    title: async () => (await $('.titlebar h1').textContent())?.trim(),
    /** Names in the open list (#libList), in order. */
    names: () => page.$$eval('#libList li.lib-item .lib-name', (els) => els.map((e) => (e.firstChild?.textContent || e.textContent || '').trim())),
    /** The id of the map shown (the item marked .is-active, in either list). */
    activeId: () => page.evaluate(() => document.querySelector('#libList li.lib-item.is-active, #libArchivedList li.lib-item.is-active')?.dataset.map || ''),
    liveId: () => page.evaluate(() => document.querySelector('#libList li.lib-item.is-live, #libArchivedList li.lib-item.is-live')?.dataset.map || ''),
    dialogOpen: (id) => page.evaluate((i) => Boolean(document.getElementById(i)?.open), id),
    /** Every toast shown since the last call (the page keeps them: see watchToasts). */
    toasts: () => page.evaluate(() => (window.__toasts || []).splice(0)),
    async toast(re, what = `a toast like ${re}`) {
      const seen = [];
      try {
        return await waitFor(async () => {
          seen.push(...(await w.toasts()));
          return seen.find((t) => re.test(t));
        }, { timeout: 15000, what });
      } catch (e) {
        throw new Error(`${e.message}; toasts seen: ${JSON.stringify(seen)}`);
      }
    },
    /** Answer the name dialog: wait for it, type, press Save. */
    async name(text, { title } = {}) {
      await waitFor(() => w.dialogOpen('nameDialog'), { what: 'the name dialog' });
      if (title) assert.equal((await $('#nameTitle').textContent()).trim(), title);
      await $('#nameInput').fill(text);
      await $('#nameOk').click();
      await waitFor(async () => !(await w.dialogOpen('nameDialog')), { what: 'the name dialog to close' });
    },
    async act(kind) {
      await $(`#libList li.lib-item.is-active [data-act="${kind}"], #libArchivedList li.lib-item.is-active [data-act="${kind}"]`).click();
    },
    async open(id) {
      await $(`[data-open="${id}"]`).click();
      await waitFor(async () => (await w.activeId()) === id, { what: 'the map to be shown' });
    },
    async shows(name) {
      await waitFor(async () => (await w.title()) === name, { what: `the title bar to say “${name}”` });
    },
    async key(combo) {
      await $('#view').focus();
      await page.keyboard.press(combo);
    },
    /** The options of the session picker: [{ value, text }]. */
    sessions: () => page.$$eval('#discussion option', (os) => os.map((o) => ({ value: o.value, text: o.textContent.trim() }))),
  };
  return w;
}

/** Keep every toast the page shows (they replace each other within seconds). */
async function watchToasts(page) {
  await page.evaluate(() => {
    if (window.__toastWatch) return;
    window.__toasts = [];
    const t = document.getElementById('toast');
    window.__toastWatch = new MutationObserver(() => {
      if (!t.hidden && t.textContent) window.__toasts.push(t.textContent);
    });
    window.__toastWatch.observe(t, { childList: true, characterData: true, subtree: true, attributes: true });
  });
}

async function main() {
  console.log('Smile & Wave Map: the map window’s library UI (offline)');
  const env = await setUp('saw-map-window-');
  const { claude } = env;
  const userData = path.join(env.tmp, 'profile-w');
  let a = null;
  let w = null;
  const ids = {};

  try {
    // -----------------------------------------------------------------------
    await part('A. The map window, before any keys', async () => {
      a = await check('the app starts with a new profile', () => launch(env, { userData }), { must: true });
      w = await check('“Open the maps” opens the map window with its sidebar', async () => {
        const opened = a.app.waitForEvent('window', { timeout: 20000 });
        await a.control.locator('#openMap').click();
        const page = await opened;
        watchPage(page, 'map');
        await page.waitForLoadState('domcontentloaded');
        assert.match(page.url(), /map\.html\?only=map$/);
        const x = mapWindow(page);
        await waitFor(async () => (await page.locator('#library').isVisible()) && (await x.names()).length > 0, { what: 'the sidebar' });
        await watchToasts(page);
        return x;
      }, { must: true });
      await check('it lists “My map”, shown (.is-active), named in the title bar; the toolbar has the session buttons', async () => {
        assert.deepEqual(await w.names(), ['My map']);
        ids.myMap = (await a.maps.list()).maps[0].id;
        assert.equal(await w.activeId(), ids.myMap);
        await w.shows('My map');
        assert.match(await w.page.title(), /^My map · Smile & Wave Map$/);
        for (const id of ['newSession', 'renameSession', 'openSwitcher']) assert.equal(await w.$(`#${id}`).isVisible(), true, `#${id}`);
      });
      await check('#libImport (“Bring in my map from Smile & Wave”) is offered', async () => {
        await waitFor(() => w.$('#libImport').isVisible(), { what: '#libImport' });
      });
      await check(`#libImport brings it in: “${SAMPLE_NAME}” is shown, the empty “My map” made way, the button goes`, async () => {
        await w.$('#libImport').click();
        await w.toast(/Your map from Smile & Wave is here: “Northline Freight, Harvest Foods”/);
        const l = await a.maps.list();
        ids.M0 = l.maps.find((x) => x.name === SAMPLE_NAME)?.id;
        assert.ok(ids.M0);
        assert.equal(l.importedFromMainApp, true);
        await waitFor(async () => (await w.activeId()) === ids.M0, { what: 'the map shown' });
        await w.shows(SAMPLE_NAME);
        await waitFor(async () => !(await w.names()).includes('My map'), { what: '“My map” to leave the list' });
        assert.ok(existsSync(path.join(mapsDir(userData), 'trash', `${ids.myMap}.json`)), 'My map is in the trash');
        await waitFor(() => w.$('#libImport').isHidden(), { what: '#libImport to hide' });
      }, { must: true });
      await check('the session picker lists its three sessions, newest first', async () => {
        await waitFor(async () => (await w.sessions()).length === 3, { what: 'three sessions' });
        const s = await w.sessions();
        assert.deepEqual(s.map((x) => x.value), [...SAMPLE.discussions].sort((x, y) => y.startedAt - x.startedAt).map((d) => d.id));
      });
    });

    // -----------------------------------------------------------------------
    await part('B. The sidebar: new, search, open, rename, duplicate, archive, delete, open a file', async () => {
      if (!w || !ids.M0) throw new Abort('the map window');
      const { maps } = a;
      await check('+ New map: the name dialog, then the new map is shown and active', async () => {
        await w.$('#newMap').click();
        await w.name('UI client', { title: 'New map' });
        await w.shows('UI client');
        const l = await maps.list();
        const e = l.maps.find((x) => x.name === 'UI client');
        assert.ok(e);
        assert.equal(l.active, e.id);
        assert.equal(await w.activeId(), e.id);
        ids.ui = e.id;
      }, { must: true });
      await check('Cancel in the name dialog makes nothing', async () => {
        await w.$('#newMap').click();
        await waitFor(() => w.dialogOpen('nameDialog'), { what: 'the name dialog' });
        await w.$('#nameInput').fill('Never made');
        await w.$('#nameCancel').click();
        await waitFor(async () => !(await w.dialogOpen('nameDialog')), { what: 'the dialog to close' });
        await sleep(300);
        assert.ok(!(await maps.list()).maps.some((x) => x.name === 'Never made'));
      });
      await check('search narrows the list (and says when nothing matches)', async () => {
        await w.$('#libSearch').fill('north');
        await waitFor(async () => JSON.stringify(await w.names()) === JSON.stringify([SAMPLE_NAME]), { what: 'only the matching map' });
        await w.$('#libSearch').fill('zzz');
        await waitFor(async () => /No map has that name/.test(await w.$('#libList').textContent()), { what: 'the empty message' });
        await w.$('#libSearch').fill('');
        await waitFor(async () => (await w.names()).length === 2, { what: 'the whole list again' });
      });
      await check('opening a map from the list shows it and makes it the active map', async () => {
        await w.open(ids.M0);
        await w.shows(SAMPLE_NAME);
        assert.equal((await maps.list()).active, ids.M0);
      });
      await check('Rename (on the map shown): the dialog has its name; the list, title bar and file take the new one', async () => {
        await w.open(ids.ui);
        await w.act('rename');
        await waitFor(() => w.dialogOpen('nameDialog'), { what: 'the dialog' });
        assert.equal(await w.$('#nameInput').inputValue(), 'UI client');
        await w.name('UI client, renamed', { title: 'Rename map' });
        await w.shows('UI client, renamed');
        await waitFor(async () => (await w.names()).includes('UI client, renamed'), { what: 'the list' });
        const { files } = await settledOnDisk(userData);
        assert.equal(files[ids.ui].name, 'UI client, renamed');
      });
      await check('Duplicate: “(copy)” offered; the copy is shown, with the same content', async () => {
        await w.open(ids.M0);
        await w.act('duplicate');
        await waitFor(() => w.dialogOpen('nameDialog'), { what: 'the dialog' });
        assert.equal(await w.$('#nameInput').inputValue(), `${SAMPLE_NAME} (copy)`);
        await w.name('UI copy', { title: 'Duplicate map' });
        await w.shows('UI copy');
        await w.toast(/is a copy of/);
        const l = await maps.list();
        ids.copy = l.maps.find((x) => x.name === 'UI copy')?.id;
        assert.ok(ids.copy);
        assert.deepEqual((await maps.get(ids.copy)).map, (await maps.get(ids.M0)).map);
      }, { must: true });
      await check('Archive: it moves to “Archived (1)”, folded away; unfolded, Unarchive brings it back', async () => {
        await w.act('archive');
        await w.toast(/is archived/);
        await waitFor(async () => !(await w.names()).includes('UI copy'), { what: 'it to leave the open list' });
        await waitFor(async () => /Archived \(1\)/.test(await w.$('#libArchived').textContent()) && (await w.$('#libArchived').isVisible()), { what: '“Archived (1)”' });
        assert.equal((await maps.list()).maps.find((x) => x.id === ids.copy).archived, true);
        assert.equal(await w.$('#libArchivedList').isVisible(), false, 'folded');
        await w.$('#libArchived').click();
        await waitFor(() => w.$(`#libArchivedList li.lib-item[data-map="${ids.copy}"]`).isVisible(), { what: 'the archived list' });
        await w.act('unarchive');
        await w.toast(/is back/);
        await waitFor(async () => (await w.names()).includes('UI copy'), { what: 'it back in the list' });
        assert.equal((await maps.list()).maps.find((x) => x.id === ids.copy).archived, false);
        await waitFor(() => w.$('#libArchived').isHidden(), { what: '“Archived” to go' });
      });
      await check('Delete asks again (“Delete for good”); then the map goes to the trash and another is shown', async () => {
        await w.act('delete');
        await waitFor(() => w.$('#libList li.lib-item.is-active [data-act="delete-confirm"]').isVisible(), { what: 'the second ask' });
        assert.ok((await maps.list()).maps.some((x) => x.id === ids.copy), 'nothing deleted yet');
        await w.act('delete-confirm');
        await w.toast(/“UI copy” is deleted/);
        await waitFor(async () => !(await w.names()).includes('UI copy') && (await w.title()) !== 'UI copy', { what: 'it to go' });
        assert.ok(!(await maps.list()).maps.some((x) => x.id === ids.copy));
        assert.ok(existsSync(path.join(mapsDir(userData), 'trash', `${ids.copy}.json`)));
      });
      await check('“Open a map file…”: a saved map comes in under its name and is shown; a file that isn’t JSON is turned away', async () => {
        const good = path.join(env.tmp, 'From a file.json');
        const v = structuredClone(SAMPLE);
        v.enterprises[0].name = 'Filed Freight';
        writeFileSync(good, JSON.stringify({ version: 1, kind: 'smile-and-wave-map', name: 'From a file', map: v }));
        const bad = path.join(env.tmp, 'notes.json');
        writeFileSync(bad, 'these are not the maps you are looking for');
        const pick = async (file) => {
          // The button opens the file picker (#libImportFile); the test answers it.
          const chooser = w.page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null);
          await w.$('#libImportJson').click();
          const fc = await chooser;
          if (fc) await fc.setFiles(file);
          else await w.page.setInputFiles('#libImportFile', file);
        };
        await pick(good);
        await w.toast(/“From a file” is in/);
        await w.shows('From a file');
        const e = (await maps.list()).maps.find((x) => x.name === 'From a file');
        assert.ok(e);
        assert.equal((await maps.get(e.id)).map.enterprises[0].name, 'Filed Freight');
        await pick(bad);
        await w.toast(/isn’t a map/);
      });
      await check('on disk: whole and consistent', () => settledOnDisk(userData));
    });

    // -----------------------------------------------------------------------
    await part('C. Sessions and the switcher (between calls)', async () => {
      if (!w || !ids.M0) throw new Abort('the map window');
      const { maps } = a;
      await w.open(ids.M0);
      await check('+ Session: the “New session” dialog; the session is made in the map shown and picked', async () => {
        await w.$('#newSession').click();
        await w.name('UI session', { title: 'New session' });
        await w.toast(/New session “UI session”/);
        const d = await waitFor(async () => (await maps.get(ids.M0)).map.discussions.find((x) => x.title === 'UI session'), { what: 'the session in the map' });
        assert.match(d.id, /^s-/);
        ids.uiSession = d.id;
        await waitFor(async () => (await w.$('#discussion').inputValue()) === d.id, { what: 'the picker to show it' });
      }, { must: true });
      await check('Rename session: the dialog has its title; the picker and the map take the new one', async () => {
        await w.$('#renameSession').click();
        await waitFor(() => w.dialogOpen('nameDialog'), { what: 'the dialog' });
        assert.equal(await w.$('#nameInput').inputValue(), 'UI session');
        await w.name('UI session, renamed', { title: 'Rename session' });
        await waitFor(async () => disc(await maps.get(ids.M0), ids.uiSession)?.title === 'UI session, renamed', { what: 'the map' });
        await waitFor(async () => (await w.sessions()).some((o) => o.value === ids.uiSession && o.text.startsWith('UI session, renamed')), { what: 'the picker' });
      });
      await check('Ctrl+K opens the switcher: this map’s sessions and the other maps', async () => {
        await w.key('Control+k');
        await waitFor(() => w.dialogOpen('switcher'), { what: 'the switcher' });
        assert.equal(await w.page.evaluate(() => document.activeElement?.id), 'switchInput', 'the search has the focus');
        const actions = await w.page.$$eval('#switchList li[data-action]', (ls) => ls.map((l) => l.dataset.action));
        assert.ok(actions.filter((x) => x === 'session').length >= 4, `sessions: ${actions.join(', ')}`);
        assert.ok(actions.includes('map'), 'other maps');
      });
      await check('typing a map’s name and Enter switches to it', async () => {
        await w.$('#switchInput').fill('UI client');
        await waitFor(async () => (await w.page.$$eval('#switchList li[aria-selected="true"]', (ls) => ls.map((l) => l.dataset.action)))[0] === 'map', { what: 'the map first' });
        await w.page.keyboard.press('Enter');
        await waitFor(async () => !(await w.dialogOpen('switcher')), { what: 'the switcher to close' });
        await w.shows('UI client, renamed');
        assert.equal((await maps.list()).active, ids.ui);
      });
      await check('a new name: “New map …” makes and shows that map', async () => {
        await w.key('Control+k');
        await w.$('#switchInput').fill('Fresh topic');
        await w.$('#switchList li[data-action="new-map"]').click();
        await w.shows('Fresh topic');
        ids.fresh = (await maps.list()).maps.find((x) => x.name === 'Fresh topic')?.id;
        assert.ok(ids.fresh);
      }, { must: true });
      await check('a new name: “New session …” makes that session in the map shown', async () => {
        await w.key('Control+k');
        await w.$('#switchInput').fill('Deep dive');
        await w.$('#switchList li[data-action="new-session"]').click();
        const d = await waitFor(async () => (await maps.get(ids.fresh)).map.discussions.find((x) => x.title === 'Deep dive'), { what: 'the session' });
        ids.deepDive = d.id;
        await waitFor(async () => (await w.$('#discussion').inputValue()) === d.id, { what: 'the picker to show it' });
      });
      await check('Escape closes the switcher; the Switch button opens it too', async () => {
        await w.key('Control+k');
        await waitFor(() => w.dialogOpen('switcher'), { what: 'the switcher' });
        await w.page.keyboard.press('Escape');
        await waitFor(async () => !(await w.dialogOpen('switcher')), { what: 'it to close' });
        await w.$('#openSwitcher').click();
        await waitFor(() => w.dialogOpen('switcher'), { what: 'the switcher from the button' });
        await w.page.keyboard.press('Escape');
        await waitFor(async () => !(await w.dialogOpen('switcher')), { what: 'it to close' });
      });
      await check('Ctrl+Shift+N opens the “New session” dialog (Cancel makes nothing)', async () => {
        const before = (await maps.get(ids.fresh)).map.discussions.length;
        await w.key('Control+Shift+N');
        await waitFor(() => w.dialogOpen('nameDialog'), { what: 'the dialog' });
        assert.equal((await w.$('#nameTitle').textContent()).trim(), 'New session');
        await w.$('#nameCancel').click();
        await waitFor(async () => !(await w.dialogOpen('nameDialog')), { what: 'it to close' });
        await sleep(300);
        assert.equal((await maps.get(ids.fresh)).map.discussions.length, before);
      });
    });

    // -----------------------------------------------------------------------
    await part('D. “Ask the map” with no call, and the details panel', async () => {
      if (!w || !ids.fresh) throw new Abort('the map “Fresh topic”');
      const { maps } = a;
      await check('the keys are copied in the control window (the map is not brought in twice)', async () => {
        await a.control.locator('#importBtn').click();
        await a.control.locator('#notice', { hasText: 'Your keys are in' }).waitFor({ timeout: 30000 });
        assert.equal((await maps.list()).maps.filter((x) => x.name === SAMPLE_NAME).length, 1);
      }, { must: true });
      await check('#askInput works with no call: the request reaches Claude with this map, and the answer is drawn', async () => {
        assert.equal(await w.$('#askInput').isEnabled(), true, 'the box is on');
        const r0 = claude.log.length;
        await w.$('#askInput').fill('Add a value stream for billing customers');
        await w.$('#askSend').click();
        const req = await waitFor(() => claude.log.slice(r0).find((r) => /billing customers/.test(tagOf(r, 'requests'))), { timeout: 30000, what: 'the request' });
        assert.doesNotMatch(tagOf(req, 'sketch'), /Northline Freight/, 'the sketch of the map shown');
        await waitFor(async () => (await maps.get(ids.fresh)).map.valueStreams.some((v) => v.name === 'Bill Customer'), { timeout: 30000, what: 'the map to change' });
        await waitFor(async () => /Bill Customer/.test(await w.$('#view').textContent()), { timeout: 15000, what: 'the view to show it' });
        await waitFor(async () => {
          const l = await maps.session('enterpriseMapLive');
          return l?.offline && l.mapId === ids.fresh && l.asks?.some((x) => /billing customers/.test(x.text) && x.status === 'done');
        }, { what: 'the request to be done' });
        await waitFor(async () => (await w.$('#liveText').textContent()) === 'Not listening', { what: 'the live pill to say “Not listening”' });
      }, { must: true });
      await check('selecting a stage shows Rename and Remove; Rename renames it on the map', async () => {
        await w.$('#view [data-id="stg-raise-invoice"]').first().click();
        await waitFor(() => w.$('#side [data-el-act="rename"]').isVisible(), { what: 'the element actions' });
        await w.$('#side [data-el-act="rename"]').click();
        await waitFor(() => w.dialogOpen('nameDialog'), { what: 'the dialog' });
        assert.equal(await w.$('#nameInput').inputValue(), 'Raise Invoice');
        await w.name('Issue Invoice', { title: 'Rename' });
        await waitFor(async () => (await maps.get(ids.fresh)).map.valueStreams.flatMap((v) => v.stages).some((s) => s.id === 'stg-raise-invoice' && s.name === 'Issue Invoice'), { what: 'the map' });
        await waitFor(async () => /Issue Invoice/.test(await w.$('#view').textContent()), { what: 'the view' });
      });
      await check('Remove asks again (“Remove from the whole map”), then the stage is off the map', async () => {
        await w.$('#view [data-id="stg-raise-invoice"]').first().click();
        await w.$('#side [data-el-act="remove"]').click();
        await waitFor(() => w.$('#side [data-el-act="remove-confirm"]').isVisible(), { what: 'the second ask' });
        assert.ok((await maps.get(ids.fresh)).map.valueStreams.flatMap((v) => v.stages).some((s) => s.id === 'stg-raise-invoice'), 'nothing removed yet');
        await w.$('#side [data-el-act="remove-confirm"]').click();
        await w.toast(/“Issue Invoice” is off the map/);
        await waitFor(async () => !(await maps.get(ids.fresh)).map.valueStreams.flatMap((v) => v.stages).some((s) => s.id === 'stg-raise-invoice'), { what: 'the map' });
      });
      await check('on disk: whole and consistent', () => settledOnDisk(userData));
    });

    // -----------------------------------------------------------------------
    await part('E. During a call', async () => {
      if (!w || !ids.fresh) throw new Abort('the map window and keys');
      const { maps } = a;
      const { live, view, quiet, startCall, stopCall } = callHelpers(a, claude);
      const v = await check('Start in the control window: the call draws on the map shown, which the list marks .is-live', async () => {
        const x = await startCall({ closeMap: false });
        assert.equal(x.mapId, ids.fresh);
        await waitFor(async () => (await w.liveId()) === ids.fresh, { what: '.is-live on the map shown' });
        await waitFor(async () => /Live/.test(await w.$(`#libList li.lib-item[data-map="${ids.fresh}"]`).textContent()), { what: 'its “Live” mark' });
        return x;
      }, { must: true });
      try {
        await quiet('the opening lines to be mapped');
        await check('the map the call draws on can’t be deleted or archived from the sidebar', async () => {
          await w.toasts();
          await w.act('delete');
          await w.toast(/The call is drawing on this map/);
          await sleep(300);
          assert.equal(await w.$('[data-act="delete-confirm"]').count(), 0, 'no “Delete for good”');
          await w.act('archive');
          await w.toast(/The call is drawing on this map/);
          const e = (await maps.list()).maps.find((x) => x.id === ids.fresh);
          assert.ok(e && !e.archived, 'still there, not archived');
        });
        await check('… nor through sawApp.maps.remove ({ ok: false, error })', async () => {
          const r = await maps.remove(ids.fresh);
          assert.equal(r?.ok, false, JSON.stringify(r));
          assert.ok(r.error);
          assert.ok((await maps.list()).maps.some((x) => x.id === ids.fresh));
        });
        await check('opening another map in the sidebar moves the call there (“The call now feeds …”)', async () => {
          await w.open(ids.M0);
          await w.toast(/The call now feeds “Northline Freight, Harvest Foods”/);
          await waitFor(async () => (await view())?.mapId === ids.M0, { what: 'callView to follow' });
          await waitFor(async () => (await w.liveId()) === ids.M0, { what: '.is-live to move' });
          const old = disc(await maps.get(ids.fresh), v.discussionId);
          await waitFor(async () => disc(await maps.get(ids.fresh), v.discussionId)?.endedAt > 0 || !old, { what: 'the session it left to be finished' });
        });
        await check('+ Session during the call: “Start session”; the call feeds the new session from then on', async () => {
          await w.$('#newSession').click();
          await waitFor(() => w.dialogOpen('nameDialog'), { what: 'the dialog' });
          assert.equal((await w.$('#nameOk').textContent()).trim(), 'Start session');
          await w.name('Live topic', { title: 'New session' });
          await w.toast(/New session “Live topic”: the call feeds it from now on/);
          const d = await waitFor(async () => (await maps.get(ids.M0)).map.discussions.find((x) => x.title === 'Live topic'), { what: 'the session on the map' });
          await waitFor(async () => (await view())?.discussionId === d.id, { what: 'callView to name it' });
          await waitFor(async () => (await w.sessions()).some((o) => o.value === d.id && /\(live\)/.test(o.text)), { what: 'the picker to mark it live' });
          ids.liveTopic = d.id;
        });
        await check('picking an earlier session in the toolbar moves the call to it', async () => {
          const earlier = SAMPLE.discussions[1].id;
          await w.$('#discussion').selectOption(earlier);
          await w.toast(/The call now feeds/);
          await waitFor(async () => (await view())?.discussionId === earlier, { what: 'callView to follow' });
          await waitFor(async () => (await live())?.discussionId === earlier, { what: 'the live state to follow' });
        });
        await check('“Ask the map” during the call goes to the session the call feeds', async () => {
          const r0 = claude.log.length;
          await w.$('#askInput').fill('Mark the claims process as a concern');
          await w.$('#askSend').click();
          const req = await waitFor(() => claude.log.slice(r0).find((r) => /claims process/.test(tagOf(r, 'requests'))), { timeout: 30000, what: 'the request' });
          assert.match(tagOf(req, 'sketch'), /Northline Freight/);
          await waitFor(async () => (await live())?.asks?.some((x) => /claims process/.test(x.text) && x.status === 'done'), { what: 'it to be done' });
        });
      } finally {
        await check('Stop in the control window: the list drops its live mark', async () => {
          await stopCall();
          await waitFor(async () => (await w.liveId()) === '', { what: '.is-live to go' });
        });
        unsayAll();
      }
      await check('after Stop the live pill no longer says the map is live (“Call ended” or “Not listening”)', async () => {
        try {
          await waitFor(async () => /^(Call ended|Not listening)$/.test(await w.$('#liveText').textContent()), { timeout: 8000, what: 'the live pill' });
        } catch (e) {
          throw new Error(`${e.message}: it says “${await w.$('#liveText').textContent()}” (enterpriseMapLive.state ${(await live())?.state})`);
        }
      });
      await check('on disk: whole and consistent', () => settledOnDisk(userData));
    });
  } finally {
    await a?.app.close().catch(() => {});
  }
  await env.tearDown();
  finish(env);
}

main().catch((e) => {
  console.error(`\n  ✗ ${e.stack || e.message}`);
  process.exit(1);
});
