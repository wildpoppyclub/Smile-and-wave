// Smile & Wave Map: the maps in the map window (map.html?only=map).
//
// A sidebar with every map (most recent first, search, archived ones folded
// away), the map's sessions in the toolbar, a quick switcher (Ctrl+K, or
// Ctrl+Alt+K from anywhere) and small name dialogs. The maps live in the main
// process (app/map-library.js, sawApp.maps); this page shows one at a time
// through librarySource().
//
// During a call, what is shown is what is drawn: switching to another map or
// session here (or making a new session) asks the control window to feed it
// from that moment (the "mapFeed" request in chrome.storage.session). Between
// calls a switch only changes what is shown.
//
// Everything named here was typed by the user or written by Claude from other
// people's words: text goes in through textContent only (dom.js).

import { MAP_LIVE_KEY, normalizeMap } from '../lib/enterprise-map.js';
import { loadSettings } from '../lib/settings.js';
import { h, plain } from './dom.js';
import { postAsks } from './workspace-source.js';

const $ = (id) => document.getElementById(id);
const storage = () => globalThis.chrome?.storage;
const maps = () => window.sawApp?.maps;
const cleanTitle = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();

function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}

function when(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// One listener for map changes from the main process, handed to the source on show.
let mapChangeSink = null;

/**
 * One map of the library as a workspace source (see workspace-source.js for the shape). A map
 * that can't be read shows empty and says why; changes go to the main process (sawApp.maps.edit),
 * which applies them to the newest copy, so an empty view is never saved over the map.
 */
export function librarySource(mapId, { onError = () => {} } = {}) {
  let run = 0;
  let listener = null;
  const liveFor = (l) => (l && l.mapId === mapId ? l : null);
  return {
    kind: 'library',
    mapId,
    async start(onUpdate) {
      const mine = ++run;
      const [got, sess] = await Promise.all([
        maps().get(mapId).catch((e) => {
          onError(`Couldn’t open this map: ${String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`);
          return null;
        }),
        storage()?.session?.get([MAP_LIVE_KEY, 'callView']).catch(() => ({})),
      ]);
      if (mine !== run) return;
      onUpdate({ map: got?.map ?? null, live: liveFor(sess?.[MAP_LIVE_KEY]), callView: sess?.callView ?? null }, { initial: true });
      mapChangeSink = (c) => {
        if (mine === run && c?.id === mapId) onUpdate({ map: c.map ?? null }, { initial: false });
      };
      listener = (changes, area) => {
        if (mine !== run || area !== 'session') return;
        const u = {};
        if (changes[MAP_LIVE_KEY]) u.live = liveFor(changes[MAP_LIVE_KEY].newValue);
        if (changes.callView) u.callView = changes.callView.newValue ?? null;
        if (Object.keys(u).length) onUpdate(u, { initial: false });
      };
      storage()?.onChanged?.addListener(listener);
    },
    stop() {
      run += 1;
      if (listener) storage()?.onChanged?.removeListener?.(listener);
      listener = null;
    },
    async saveMap(map) {
      await maps().save(mapId, map);
    },
  };
}

/**
 * @param {object} o
 * @param {(source: object) => Promise<void>} o.connect   show a source (map.js)
 * @param {() => {map: object, discussionId: string|null, liveDiscussionId: string|null, callView: object|null}} o.view
 * @param {(id: string|null) => void} o.pin              show this session (null: follow the call)
 * @param {(map: object) => Promise<void>} o.saveMap     save the shown map
 * @param {(text: string) => void} o.toast
 */
export function createLibrary({ connect, view, pin, saveMap, toast }) {
  const st = { maps: [], active: '', mainAppMap: false, mapId: '', query: '', showArchived: false, confirmDelete: '', switcher: { items: [], at: 0 } };
  let feedSeq = 0;
  let viewSig = '';

  const entry = (id) => st.maps.find((m) => m.id === id) || null;
  const callLive = () => ['live', 'paused'].includes(view().callView?.state);
  const liveMapId = () => (callLive() ? view().callView?.mapId || '' : '');

  function title() {
    return entry(st.mapId)?.name || 'Enterprise map';
  }

  function takeIndex(i) {
    if (!i || !Array.isArray(i.maps)) return;
    st.maps = i.maps;
    st.active = i.active || st.active;
    st.mainAppMap = Boolean(i.mainAppMap);
  }

  async function refresh() {
    takeIndex(await maps().list().catch(() => null));
    paint();
  }

  /** Ask the call to feed { mapId, sessionId?, title?, keep? } from now on. */
  function requestFeed(f) {
    storage()?.session?.set({ mapFeed: { ...f, at: Date.now(), n: ++feedSeq } }).catch(() => {});
  }

  /** Show a map. During a call, the call feeds it from now on (its own session there). */
  async function show(mapId, { feedCall = true } = {}) {
    if (!mapId || !entry(mapId)) return;
    const changed = mapId !== st.mapId;
    st.mapId = mapId;
    st.active = mapId;
    st.confirmDelete = '';
    paint();
    if (changed) await connect(librarySource(mapId, { onError: toast }));
    if (st.mapId !== mapId) return; // another map was picked meanwhile
    maps().setActive(mapId).catch(() => {});
    if (feedCall && callLive() && liveMapId() !== mapId) {
      requestFeed({ mapId });
      toast(`The call now feeds “${title()}”.`);
    }
    paint();
  }

  /** A session picked in the toolbar or the switcher. During a call the call feeds it from now on. */
  function pickSession(id) {
    if (!id) {
      pin(null);
      return;
    }
    const d = view().map.discussions.find((x) => x.id === id);
    if (callLive() && id !== view().liveDiscussionId) {
      requestFeed({ mapId: st.mapId, sessionId: id, title: d?.title || '', keep: true });
      toast(`The call now feeds “${d?.title || 'this session'}”.`);
    }
    pin(id);
  }

  async function newSession(name) {
    const t = cleanTitle(name);
    if (!t) return;
    const id = `s-${Date.now().toString(36)}`;
    if (callLive()) {
      requestFeed({ mapId: st.mapId, sessionId: id, title: t, keep: true });
      pin(id); // shown as soon as the call has made it
      toast(`New session “${t}”: the call feeds it from now on.`);
      return;
    }
    const r = await maps().edit(st.mapId, { kind: 'new-session', id, title: t });
    if (!r?.ok) {
      toast(r?.error || 'Couldn’t make the session.');
      return;
    }
    pin(id);
    toast(`New session “${t}”. Press Start in Smile & Wave Map to draw into it during a call.`);
  }

  async function renameSession(id) {
    const d = view().map.discussions.find((x) => x.id === id);
    if (!d) return;
    const name = await askName({ title: 'Rename session', value: d.title || '', ok: 'Rename' });
    if (!name) return;
    const r = await maps().edit(st.mapId, { kind: 'rename-session', id, title: name });
    if (!r?.ok && !r?.unchanged) toast(r?.error || 'Couldn’t rename the session.');
  }

  // ---------- maps ----------

  async function newMap(name) {
    const t = cleanTitle(name);
    if (!t) return;
    const e = await maps().create({ name: t });
    await refresh();
    await show(e.id);
    toast(`New map “${e.name}”.`);
  }

  async function act(kind, id) {
    const m = entry(id);
    if (!m) return;
    if (kind === 'rename') {
      const name = await askName({ title: 'Rename map', value: m.name, ok: 'Rename' });
      if (name) await maps().update(id, { name });
    } else if (kind === 'duplicate') {
      const name = await askName({ title: 'Duplicate map', hint: 'A copy to take somewhere else. The original stays as it is.', value: `${m.name} (copy)`, ok: 'Duplicate' });
      if (!name) return;
      const e = await maps().duplicate(id, name);
      await refresh();
      await show(e.id);
      toast(`“${e.name}” is a copy of “${m.name}”.`);
    } else if (kind === 'archive' || kind === 'unarchive') {
      if (kind === 'archive' && liveMapId() === id) {
        toast('The call is drawing on this map. Switch to another map first.');
        return;
      }
      await maps().update(id, { archived: kind === 'archive' });
      toast(kind === 'archive' ? `“${m.name}” is archived (bottom of the list).` : `“${m.name}” is back.`);
    } else if (kind === 'delete') {
      if (liveMapId() === id) {
        toast('The call is drawing on this map. Switch to another map first.');
        return;
      }
      st.confirmDelete = id;
      paint();
      setTimeout(() => {
        if (st.confirmDelete === id) {
          st.confirmDelete = '';
          paint();
        }
      }, 6000);
      return;
    } else if (kind === 'delete-confirm') {
      st.confirmDelete = '';
      if (liveMapId() === id) {
        toast('The call is drawing on this map. Switch to another map first.');
        paint();
        return;
      }
      const r = await maps().remove(id);
      if (!r?.ok) {
        toast(r?.error || 'Couldn’t delete the map.');
        await refresh();
        return;
      }
      await refresh();
      toast(`“${m.name}” is deleted.`);
      if (st.mapId === id) await show(st.active || st.maps.find((x) => !x.archived)?.id || st.maps[0]?.id, { feedCall: false });
    }
    await refresh();
  }

  async function importMainApp() {
    $('libImport').disabled = true;
    try {
      const r = await maps().importFromMainApp();
      if (!r?.ok) {
        toast(r?.error || 'Couldn’t bring the map in.');
        return;
      }
      await refresh();
      await show(r.entry.id, { feedCall: false });
      toast(`Your map from Smile & Wave is here: “${r.entry.name}”.`);
    } finally {
      $('libImport').disabled = false;
    }
  }

  /** A map file: one saved here ({ name, map }), a plain map, or a whole-map export. */
  async function importJson(file) {
    if (!file) return;
    let raw;
    try {
      raw = JSON.parse(await file.text());
    } catch {
      toast('That file isn’t a map (it isn’t JSON).');
      return;
    }
    const map = raw?.map && typeof raw.map === 'object' ? raw.map : raw;
    const m = normalizeMap(map);
    const any = m.discussions.length + m.enterprises.length + m.orgUnits.length + m.capabilities.length + m.valueStreams.length;
    if (!any) {
      toast('That file has no map in it.');
      return;
    }
    const name = cleanTitle(raw?.name) || cleanTitle(String(file.name || '').replace(/\.json$/i, '')) || 'Imported map';
    const e = await maps().create({ name, map: m });
    await refresh();
    await show(e.id, { feedCall: false });
    toast(`“${e.name}” is in.`);
  }

  // ---------- sidebar ----------

  function item(m, live) {
    const active = m.id === st.mapId;
    const s = m.stats || {};
    const meta = [plural(s.sessions || 0, 'session'), ago(m.updatedAt)].filter(Boolean).join(' · ');
    const actions = active
      ? h('div', { class: 'lib-actions' },
        h('button', { type: 'button', class: 'btn btn-ghost btn-small', 'data-act': 'rename' }, 'Rename'),
        h('button', { type: 'button', class: 'btn btn-ghost btn-small', 'data-act': 'duplicate', title: 'A copy to take somewhere else' }, 'Duplicate'),
        h('button', { type: 'button', class: 'btn btn-ghost btn-small', 'data-act': m.archived ? 'unarchive' : 'archive' }, m.archived ? 'Unarchive' : 'Archive'),
        st.confirmDelete === m.id
          ? h('button', { type: 'button', class: 'btn btn-danger btn-small', 'data-act': 'delete-confirm' }, 'Delete for good')
          : h('button', { type: 'button', class: 'btn btn-ghost btn-small', 'data-act': 'delete' }, 'Delete'))
      : null;
    return h('li', { class: ['lib-item', active && 'is-active', live === m.id && 'is-live'], 'data-map': m.id },
      h('button', { type: 'button', class: 'lib-open', 'data-open': m.id, 'aria-current': active ? 'true' : false },
        h('span', { class: 'lib-name' }, m.name, live === m.id ? h('span', { class: 'lib-live' }, 'Live') : null),
        h('span', { class: 'lib-meta' }, meta)),
      actions);
  }

  function paint() {
    const q = norm(st.query);
    const live = liveMapId();
    const hit = (m) => !q || norm(m.name).includes(q);
    const open = st.maps.filter((m) => !m.archived && hit(m));
    const archived = st.maps.filter((m) => m.archived && hit(m));
    $('libList').replaceChildren(...open.map((m) => item(m, live)));
    if (!open.length) $('libList').append(h('li', { class: 'lib-empty muted' }, q ? 'No map has that name.' : 'No maps yet.'));
    $('libArchived').hidden = !archived.length;
    $('libArchived').textContent = `${st.showArchived ? '▾' : '▸'} Archived (${archived.length})`;
    $('libArchived').setAttribute('aria-expanded', String(st.showArchived));
    $('libArchivedList').hidden = !st.showArchived || !archived.length;
    $('libArchivedList').replaceChildren(...archived.map((m) => item(m, live)));
    $('libImport').hidden = !st.mainAppMap;
    const t = document.querySelector('.titlebar h1');
    if (t && t.textContent !== title()) t.textContent = title();
    document.title = `${title()} · Smile & Wave Map`;
  }

  // ---------- name dialog ----------

  let nameResolve = null;
  function askName({ title: heading, hint = '', value = '', ok = 'Save', placeholder = '' }) {
    const d = $('nameDialog');
    $('nameTitle').textContent = heading;
    $('nameHint').textContent = hint;
    $('nameHint').hidden = !hint;
    $('nameInput').value = value;
    $('nameInput').placeholder = placeholder;
    $('nameOk').textContent = ok;
    if (nameResolve) nameResolve(null);
    if (!d.open) d.showModal();
    $('nameInput').focus();
    $('nameInput').select();
    return new Promise((resolve) => {
      nameResolve = resolve;
    });
  }

  function closeName(value) {
    const r = nameResolve;
    nameResolve = null;
    if ($('nameDialog').open) $('nameDialog').close();
    r?.(value ? cleanTitle(value) || null : null);
  }

  function newSessionDialog() {
    const during = callLive();
    return askName({
      title: 'New session',
      hint: during
        ? `In “${title()}”. The call feeds it from the moment you press Enter.`
        : `In “${title()}”. Then press Start in Smile & Wave Map to draw into it during a call.`,
      placeholder: 'Scope, Operations level 2, Vendor landscape…',
      ok: during ? 'Start session' : 'Create',
    }).then((name) => (name ? newSession(name) : null));
  }

  // ---------- switcher (Ctrl+K) ----------

  function switcherItems(query) {
    const q = norm(query);
    const v = view();
    const liveId = v.liveDiscussionId;
    const sessions = [...v.map.discussions].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .map((d) => ({ action: 'session', id: d.id, label: d.title || when(d.startedAt) || 'Session', sub: d.id === liveId ? 'The call is drawing here now' : `Session in ${title()}${d.startedAt ? ` · ${when(d.startedAt)}` : ''}` }));
    const others = st.maps.filter((m) => m.id !== st.mapId && (!m.archived || q))
      .map((m) => ({ action: 'map', id: m.id, label: m.name, sub: `Map · ${plural(m.stats?.sessions || 0, 'session')} · ${ago(m.updatedAt)}` }));
    if (!q) return [...sessions, ...others];
    const starts = (x) => norm(x.label).startsWith(q);
    const has = (x) => norm(x.label).includes(q);
    const all = [...sessions, ...others];
    const first = all.filter(starts);
    const rest = all.filter((x) => !starts(x) && has(x));
    const exact = all.some((x) => norm(x.label) === q);
    const make = exact ? [] : [{ action: 'new-session', label: `New session “${query.trim()}”`, sub: `in ${title()}${callLive() ? ': the call feeds it from now on' : ''}` }];
    const newMapItem = exact ? [] : [{ action: 'new-map', label: `New map “${query.trim()}”`, sub: 'An empty map with this name' }];
    return first.length ? [...first, ...make, ...rest, ...newMapItem] : [...make, ...rest, ...newMapItem];
  }

  function paintSwitcher() {
    const sw = st.switcher;
    sw.items = switcherItems($('switchInput').value).slice(0, 40);
    sw.at = Math.min(sw.at, Math.max(0, sw.items.length - 1));
    $('switchList').replaceChildren(...sw.items.map((x, i) => h('li', {
      role: 'option', 'data-action': x.action, 'data-id': x.id || false, 'data-i': String(i), 'aria-selected': String(i === sw.at), class: ['sw-item', `sw-${x.action}`],
    }, h('span', { class: 'sw-label' }, x.label), h('span', { class: 'sw-sub' }, x.sub || ''))));
    if (!sw.items.length) $('switchList').append(h('li', { class: 'sw-empty muted' }, 'Type a name for a new session or map.'));
    $('switchList').querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  function openSwitcher() {
    if (nameResolve) closeName(null);
    const d = $('switcher');
    $('switchInput').value = '';
    st.switcher.at = 0;
    paintSwitcher();
    if (!d.open) d.showModal();
    $('switchInput').focus();
  }

  async function runSwitch(i) {
    const x = st.switcher.items[i];
    if (!x) return;
    const typed = $('switchInput').value.trim();
    $('switcher').close();
    if (x.action === 'session') pickSession(x.id);
    else if (x.action === 'map') await show(x.id);
    else if (x.action === 'new-session') await newSession(typed);
    else if (x.action === 'new-map') await newMap(typed);
  }

  // ---------- Ask the map ----------

  /** "Ask the map": with a call, to its session; between calls, answered by the control window. */
  async function ask(text) {
    let who = '';
    try {
      who = String((await loadSettings()).myName || '').trim();
    } catch {
      /* settings unavailable */
    }
    who = who || 'You';
    const id = `h:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await postAsks(storage(), [{ id, who, text: String(text).slice(0, 500), at: Date.now(), mapId: st.mapId, discussionId: view().discussionId || '' }]);
    return { ok: true, id, who };
  }

  // ---------- what is shown, for the control window's Start ----------

  /** After each render: the map and session shown, and whether that session is new and empty. */
  function afterRender(ctx) {
    const d = ctx.disc;
    const v = { mapId: st.mapId, sessionId: d?.id || '', title: d?.title || '', fresh: Boolean(d && !d.updates && d.id?.startsWith('s-')) };
    const sig = JSON.stringify(v);
    if (sig === viewSig) return;
    viewSig = sig;
    storage()?.session?.set({ mapView: v }).catch(() => {});
    $('renameSession').disabled = !d;
    linkCall(v.mapId, v.sessionId);
  }

  // The call that fed the session shown (the newest, when there were several): a link to it.
  let linkSeq = 0;
  async function linkCall(mapId, sessionId) {
    const mine = ++linkSeq;
    const b = $('sessionCall');
    let found = null;
    if (mapId && sessionId) found = (await window.sawApp?.calls?.forSession?.(mapId, sessionId).catch(() => []))?.[0] || null;
    if (mine !== linkSeq) return;
    b.hidden = !found;
    b.dataset.call = found?.id || '';
    b.title = found ? 'Open the call that fed this session: its transcript and speakers' : '';
  }

  // ---------- wiring ----------

  function wire() {
    $('library').hidden = false;
    for (const id of ['newSession', 'renameSession', 'openSwitcher']) $(id).hidden = false;
    if (window.sawApp?.platform === 'darwin') {
      $('openSwitcher').title = 'Switch map or session (⌘K)';
      $('openSwitcher').querySelector('kbd').textContent = '⌘K';
    }
    $('library').addEventListener('click', async (e) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      const open = t.closest('[data-open]');
      if (open) {
        await show(open.dataset.open);
        return;
      }
      const a = t.closest('[data-act]');
      if (a) {
        await act(a.dataset.act, a.closest('[data-map]')?.dataset.map).catch((err) => toast(`Couldn’t do that: ${err?.message || err}`));
      }
    });
    $('newMap').addEventListener('click', async () => {
      const name = await askName({ title: 'New map', hint: 'One map per client, solution landscape or question.', placeholder: 'Client X: solution landscape', ok: 'Create' });
      if (name) await newMap(name);
    });
    $('libSearch').addEventListener('input', (e) => {
      st.query = e.target.value;
      paint();
    });
    $('libArchived').addEventListener('click', () => {
      st.showArchived = !st.showArchived;
      paint();
    });
    $('libImport').addEventListener('click', importMainApp);
    $('libImportJson').addEventListener('click', () => $('libImportFile').click());
    $('libImportFile').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      await importJson(f).catch((err) => toast(`Couldn’t bring that file in: ${err?.message || err}`));
    });
    $('newSession').addEventListener('click', () => newSessionDialog());
    $('renameSession').addEventListener('click', () => renameSession(view().discussionId));
    $('openSwitcher').addEventListener('click', () => openSwitcher());
    // Name dialog
    $('nameForm').addEventListener('submit', (e) => {
      e.preventDefault();
      closeName($('nameInput').value);
    });
    $('nameCancel').addEventListener('click', () => closeName(null));
    $('nameDialog').addEventListener('close', () => {
      if (nameResolve) closeName(null);
    });
    // Switcher
    $('switchInput').addEventListener('input', () => {
      st.switcher.at = 0;
      paintSwitcher();
    });
    $('switchInput').addEventListener('keydown', (e) => {
      const n = st.switcher.items.length;
      if (e.key === 'ArrowDown' && n) {
        e.preventDefault();
        st.switcher.at = (st.switcher.at + 1) % n;
        paintSwitcher();
      } else if (e.key === 'ArrowUp' && n) {
        e.preventDefault();
        st.switcher.at = (st.switcher.at - 1 + n) % n;
        paintSwitcher();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        runSwitch(st.switcher.at).catch((err) => toast(`Couldn’t switch: ${err?.message || err}`));
      }
    });
    $('switchList').addEventListener('click', (e) => {
      const li = e.target instanceof Element ? e.target.closest('[data-i]') : null;
      if (li) runSwitch(Number(li.dataset.i)).catch((err) => toast(`Couldn’t switch: ${err?.message || err}`));
    });
    $('switcher').addEventListener('click', (e) => {
      if (e.target === $('switcher')) $('switcher').close(); // a click on the backdrop
    });
    // Keyboard: Ctrl+K switches, Ctrl+Shift+N makes a new session.
    document.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey; // ⌘ on a Mac
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openSwitcher();
      } else if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        newSessionDialog();
      }
    });
    // From anywhere (Ctrl+Alt+K, registered by the app): the switcher.
    window.sawApp?.onMapCommand?.(async (c) => {
      if (c?.type === 'switcher') openSwitcher();
      // From the Calls window: a map's session to look at. It doesn't move a call's feed.
      else if (c?.type === 'session' && entry(c.mapId)) {
        if (st.mapId !== c.mapId) await show(c.mapId, { feedCall: false });
        if (st.mapId === c.mapId && c.sessionId) pin(c.sessionId);
      }
    });
    // A call's feeds change while it runs: the link to the session's call follows.
    window.sawApp?.calls?.onChanged?.((c) => {
      if (c?.feeds || c?.removed || c?.call) linkCall(st.mapId, view().discussionId || '');
    });
    $('sessionCall').addEventListener('click', () => {
      const id = $('sessionCall').dataset.call;
      if (id) window.sawApp?.openCalls?.({ callId: id });
    });
  }

  async function start() {
    maps().onChanged((c) => mapChangeSink?.(c));
    maps().onIndex((i) => {
      takeIndex(i);
      // The shown map was deleted elsewhere, or another window chose a map: follow.
      if (st.mapId && !entry(st.mapId)) show(st.active || st.maps[0]?.id, { feedCall: false });
      else if (i?.active && i.active !== st.mapId && entry(i.active)) show(i.active, { feedCall: false });
      else paint();
    });
    wire();
    await refresh();
    await show(st.active || st.maps.find((m) => !m.archived)?.id || st.maps[0]?.id, { feedCall: false });
  }

  return { start, title, ask, afterRender, pickSession, askName, callLive, newSessionDialog, openSwitcher, liveMapId, mapId: () => st.mapId };
}

export { plain };
