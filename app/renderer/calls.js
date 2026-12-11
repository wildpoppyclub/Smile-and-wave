// Smile & Wave Map: the Calls window. Every call is kept as a file
// (app/call-library.js, reached through sawApp.calls): the list on the left,
// newest first, with a search box; the call picked on the right: its title
// (rename it in place), when and how long, who spoke (a name for each voice,
// which the map uses from then on), which maps and sessions it fed (links to
// them) and what was said. A call that is still on is live here too: its lines
// come in as they are heard. calls.html?call=<id> opens on that call.
//
// Everything shown is other people's words, or names and titles typed here: text
// goes in through textContent only (dom.js).

import { h } from '/extension/map/dom.js';

const $ = (id) => document.getElementById(id);
const app = () => window.sawApp;
const pad2 = (n) => String(n).padStart(2, '0');
const FOLLOW_SLACK = 64; // this close to the bottom (px), the transcript follows new lines
const SAME_TURN_MS = 5 * 60000; // a speaker's lines this close together read as one turn

const st = {
  entries: [], // the list, newest first
  query: '',
  selected: '', // the call shown
  call: null, // that call, whole: { id, title, startedAt, endedAt, host, speakers, lines, feeds }
  loadSeq: 0,
  voices: new Map(), // label -> { label, count, mine, sample } for the call shown
  maps: new Map(), // mapId -> name
  mapsKnown: false, // the maps have been listed: a map not among them was deleted
  sessions: new Map(), // mapId -> Map(sessionId -> title), null when the map couldn't be read
  sessionsLoading: new Set(),
  confirming: false,
  listSig: '',
  refetching: null,
  refetchAgain: false,
};
const rows = []; // the transcript shown, in time order: { line, el, who }
const speakerRows = new Map(); // label -> { el, input, heard, saved, timer }

// ---------------------------------------------------------------------------
// Words for times

const clock = (ms) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const clockLong = (ms) => `${clock(ms)}:${pad2(new Date(ms).getSeconds())}`;
const longDate = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const shortDate = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

/** What a call is called until it is given a title: the words its session on the map has. */
function defaultTitle(ms) {
  const t = Number(ms) || 0;
  return `Call · ${new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}, ${clock(t)}`;
}

const titleOf = (e) => (e?.title ? e.title : defaultTitle(e?.startedAt));
const isLive = (e) => Boolean(e) && !e.endedAt;
const lengthOf = (e) => Math.max(0, (e.endedAt || Date.now()) - (e.startedAt || 0));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const fold = (v) => String(v ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const words = (t) => String(t || '').split(/\s+/).filter(Boolean).length;
const cut = (t, max) => (t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t);

/** An error's own words, without Electron's "Error invoking remote method …" in front. */
const why = (err) => String(err?.message || err || 'something went wrong').replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '');

function iso(ms) {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** "42 min", "1 h 5 min". */
function duration(ms) {
  const min = Math.round(ms / 60000);
  if (min < 1) return 'under 1 min';
  if (min < 60) return `${min} min`;
  const hours = Math.floor(min / 60);
  return min % 60 ? `${hours} h ${min % 60} min` : `${hours} h`;
}

function dayStart(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** The heading a call is listed under: Today, Yesterday, or its month. */
function groupOf(ms, now) {
  const today = dayStart(now);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const day = dayStart(ms);
  if (day === today) return 'Today';
  if (day === yesterday.getTime()) return 'Yesterday';
  return new Date(ms).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

// ---------------------------------------------------------------------------
// The list

const entryById = (id) => st.entries.find((e) => e.id === id) || null;
const validEntry = (e) => e && typeof e.id === 'string' && e.id;

function sortEntries() {
  st.entries.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0) || (a.id < b.id ? 1 : -1));
}

function upsertEntry(e) {
  if (!validEntry(e)) return;
  const i = st.entries.findIndex((x) => x.id === e.id);
  if (i >= 0) st.entries[i] = e;
  else st.entries.push(e);
  sortEntries();
}

/** What a search can find a call by: its title, its date, the names given to its voices, the maps it fed. */
function haystack(e) {
  const mapNames = (e.targets || []).map((t) => st.maps.get(t.mapId) || '');
  return fold([titleOf(e), longDate(e.startedAt), shortDate(e.startedAt), clock(e.startedAt), e.host, ...(e.names || []), ...mapNames].join(' \n '));
}

function shownEntries() {
  const q = fold(st.query).split(/\s+/).filter(Boolean);
  if (!q.length) return st.entries;
  return st.entries.filter((e) => {
    const hay = haystack(e);
    return q.every((w) => hay.includes(w));
  });
}

function rowModel(e, now) {
  const group = groupOf(e.startedAt, now);
  const maps = new Set((e.targets || []).map((t) => t.mapId)).size;
  const parts = [];
  // A call with a title of its own says when it was; the date-and-time title already does.
  if (e.title) parts.push(group === 'Today' || group === 'Yesterday' ? clock(e.startedAt) : `${shortDate(e.startedAt)}, ${clock(e.startedAt)}`);
  parts.push(isLive(e) ? `Live · ${duration(lengthOf(e))}` : duration(lengthOf(e)));
  if (maps) parts.push(plural(maps, 'map'));
  return { id: e.id, group, title: titleOf(e), meta: parts.join(' · '), live: isLive(e) };
}

function renderList({ force = false } = {}) {
  const now = Date.now();
  const shown = shownEntries();
  const models = shown.map((e) => rowModel(e, now));
  const sig = JSON.stringify([st.selected, st.query, models]);
  if (!force && sig === st.listSig) return;
  st.listSig = sig;

  const list = $('list');
  const focused = document.activeElement?.closest?.('.row')?.dataset.id || '';
  const tabbable = models.some((m) => m.id === st.selected) ? st.selected : models[0]?.id;
  const nodes = [];
  let group = '';
  for (const m of models) {
    if (m.group !== group) {
      group = m.group;
      nodes.push(h('li', { class: 'group', role: 'presentation' }, group));
    }
    const row = h(
      'button',
      { type: 'button', class: 'row', 'data-id': m.id, 'aria-current': m.id === st.selected ? 'true' : null, tabindex: m.id === tabbable ? '0' : '-1', title: m.title },
      h('span', { class: 'row-title' }, m.title),
      h('span', { class: 'row-meta' }, m.live ? h('span', { class: 'dot live', 'aria-hidden': 'true' }) : null, h('span', {}, m.meta)),
    );
    nodes.push(h('li', {}, row));
  }
  list.replaceChildren(...nodes);
  if (focused) list.querySelector(`.row[data-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });

  const empty = $('listEmpty');
  empty.hidden = models.length > 0;
  empty.textContent = st.entries.length ? `No calls match “${st.query.trim()}”.` : 'Calls show up here once you press Start in Smile & Wave Map.';
}

let listQueued = false;
function scheduleList() {
  if (listQueued) return;
  listQueued = true;
  requestAnimationFrame(() => {
    listQueued = false;
    renderList();
  });
}

function onListKey(e) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const all = [...$('list').querySelectorAll('.row')];
  if (!all.length) return;
  const at = all.indexOf(document.activeElement);
  let i = at < 0 ? 0 : at;
  if (e.key === 'ArrowDown') i = Math.min(all.length - 1, i + 1);
  else if (e.key === 'ArrowUp') i = Math.max(0, i - 1);
  else if (e.key === 'Home') i = 0;
  else i = all.length - 1;
  e.preventDefault();
  all[i].focus();
  select(all[i].dataset.id);
}

// ---------------------------------------------------------------------------
// The call picked

function showEmpty(title, text) {
  $('call').hidden = true;
  $('empty').hidden = false;
  $('emptyTitle').textContent = title;
  $('emptyText').textContent = text;
  $('follow').hidden = true;
  document.title = 'Calls · Smile & Wave Map';
}

function showNothing() {
  if (st.entries.length) showEmpty('Pick a call', 'Choose a call on the left to see what was said, who said it and which maps it fed.');
  else showEmpty('No calls yet', 'Press Start in Smile & Wave Map when a call begins. Each call is kept here: what was said, who said it, and which maps it fed.');
}

async function select(id, { force = false } = {}) {
  if (!id || (id === st.selected && st.call && !force)) return;
  const entry = entryById(id);
  st.selected = id;
  st.confirming = false;
  st.call = null;
  try {
    history.replaceState(null, '', `?call=${encodeURIComponent(id)}`);
  } catch {
    /* the address is only a convenience */
  }
  renderList();
  if (!entry) {
    showEmpty('That call isn’t here', 'It may have been deleted. Pick another call on the left.');
    return;
  }
  const seq = ++st.loadSeq;
  // What the list knows shows at once; the rest when the call is read.
  $('empty').hidden = true;
  $('call').hidden = false;
  showMsg('');
  clearSections();
  renderHead();
  $('detail').scrollTop = 0;
  const call = await app().calls.get(id).catch(() => null);
  if (seq !== st.loadSeq) return; // another call was picked meanwhile
  if (!call) {
    showMsg('This call couldn’t be opened. Its file may be damaged.');
    return;
  }
  takeCall(call);
}

function clearSections() {
  rows.length = 0;
  $('transcript').replaceChildren();
  $('feeds').replaceChildren();
  $('speakers').replaceChildren();
  speakerRows.clear();
  st.voices = new Map();
  for (const id of ['speakersEmpty', 'speakersNote', 'feedsEmpty', 'transcriptEmpty']) $(id).hidden = true;
  $('follow').hidden = true;
}

/** A whole call to show (when picked, or read again after lines went missing). */
function takeCall(call) {
  st.call = { ...call, speakers: call.speakers && typeof call.speakers === 'object' ? { ...call.speakers } : {}, lines: Array.isArray(call.lines) ? [...call.lines] : [], feeds: Array.isArray(call.feeds) ? call.feeds : [] };
  st.voices = new Map();
  addVoices(st.call.lines);
  renderHead();
  renderSpeakers();
  renderFeeds();
  renderTranscript();
  renderFollow();
}

function renderHead() {
  const e = entryById(st.selected) || st.call;
  if (!e) return;
  const live = isLive(e);
  const input = $('title');
  input.dataset.call = st.selected;
  input.placeholder = defaultTitle(e.startedAt);
  if (document.activeElement !== input) input.value = titleOf(e);
  $('liveBadge').hidden = !live;
  $('when').textContent = `${longDate(e.startedAt)} · ${live ? `since ${clock(e.startedAt)}` : `${clock(e.startedAt)}–${clock(e.endedAt)}`}`;
  $('length').textContent = live ? `${duration(lengthOf(e))} so far` : duration(lengthOf(e));
  const del = $('deleteBtn');
  del.hidden = st.confirming;
  del.disabled = live;
  del.title = live ? 'The call is still on. Stop it in Smile & Wave Map first.' : 'Delete this call';
  $('confirm').hidden = !st.confirming;
  document.title = `${titleOf(e)} · Calls`;
}

function showMsg(text) {
  clearTimeout(showMsg.timer);
  $('msg').textContent = text || '';
  $('msg').hidden = !text;
  if (text) showMsg.timer = setTimeout(() => showMsg(''), 10000);
}

// ---------------------------------------------------------------------------
// Rename

async function saveTitle() {
  const input = $('title');
  const id = input.dataset.call;
  const e = entryById(id);
  if (!e) return;
  const typed = input.value.replace(/\s+/g, ' ').trim();
  // Empty, or the date-and-time title as it was: no title of its own.
  const next = !typed || typed === defaultTitle(e.startedAt) ? '' : typed;
  if (next === (e.title || '')) {
    if (document.activeElement !== input) input.value = titleOf(e);
    return;
  }
  const before = e.title || '';
  e.title = next; // shown at once
  renderList();
  if (id === st.selected) renderHead();
  try {
    const saved = await app().calls.update(id, { title: next });
    if (validEntry(saved)) upsertEntry(saved);
  } catch (err) {
    e.title = before;
    showMsg(`Couldn’t rename the call: ${why(err)}`);
  }
  renderList();
  if (id === st.selected) renderHead();
}

// ---------------------------------------------------------------------------
// Speakers: one row per voice heard, in the order they first spoke

const nameOf = (call, label) => (call?.speakers && Object.hasOwn(call.speakers, label) && typeof call.speakers[label] === 'string' ? call.speakers[label] : '');
const shownName = (label) => nameOf(st.call, label) || label;

function addVoices(lines) {
  for (const l of lines) {
    let v = st.voices.get(l.speaker);
    if (!v) st.voices.set(l.speaker, (v = { label: l.speaker, count: 0, mine: false, sample: '' }));
    v.count += 1;
    if (l.mine) v.mine = true;
    // Something they said, to tell who it is: their first line of a few words.
    if (!v.sample || (words(v.sample) < 5 && words(l.text) > words(v.sample))) v.sample = l.text;
  }
}

function speakerRow(v) {
  const input = h('input', {
    type: 'text',
    maxlength: '60',
    spellcheck: 'false',
    autocomplete: 'off',
    placeholder: v.mine ? 'Your name' : 'Who is this?',
    'aria-label': `Name for ${v.label}`,
    'data-label': v.label,
    'data-call': st.selected,
  });
  const saved = h('span', { class: 'saved', 'aria-hidden': 'true' }, 'Saved');
  const heard = h('span', { class: 'heard' });
  const el = h('div', { class: 'speaker' }, h('span', { class: 'voice', title: v.label }, v.label), h('span', { class: 'name-field' }, input, saved), heard);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveName(input);
      // On to the next voice, or done.
      const all = [...$('speakers').querySelectorAll('input')];
      const next = all[all.indexOf(input) + 1];
      if (next) next.focus();
      else input.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      input.value = nameOf(st.call, v.label);
      input.blur();
    }
  });
  input.addEventListener('blur', () => saveName(input));
  return { el, input, heard, saved, timer: 0 };
}

function renderSpeakers() {
  const box = $('speakers');
  for (const v of st.voices.values()) {
    let r = speakerRows.get(v.label);
    if (!r) {
      r = speakerRow(v);
      speakerRows.set(v.label, r);
      box.append(r.el); // new voices only ever come last: nothing moves under the cursor
    }
    if (document.activeElement !== r.input) r.input.value = nameOf(st.call, v.label);
    r.input.placeholder = v.mine ? 'Your name' : 'Who is this?';
    // The count first: in a narrow window the quote is what gets cut short.
    r.heard.textContent = v.mine ? `Your microphone · ${plural(v.count, 'line')}` : `${plural(v.count, 'line')} · “${cut(v.sample, 90)}”`;
    r.heard.title = v.mine ? '' : v.sample;
  }
  const live = isLive(entryById(st.selected) || st.call);
  const none = st.voices.size === 0;
  $('speakersEmpty').hidden = !none || !st.call;
  $('speakersEmpty').textContent = live ? 'Each voice shows up here once it speaks.' : 'No one was heard on this call.';
  $('speakersNote').hidden = none;
  $('speakersNote').textContent = live ? 'The map uses these names from now on.' : 'The transcript below shows these names.';
}

async function saveName(input) {
  const id = input.dataset.call;
  const label = input.dataset.label;
  const call = st.call && st.call.id === id ? st.call : null;
  const value = input.value.replace(/\s+/g, ' ').trim().slice(0, 60);
  const before = nameOf(call, label);
  if (!call || value === before) {
    if (call && document.activeElement !== input) input.value = before;
    return;
  }
  setName(call, label, value); // shown at once, on every line
  renderNames();
  try {
    await app().calls.update(id, { speakers: { [label]: value } });
    flashSaved(label);
  } catch (err) {
    setName(call, label, before);
    renderNames();
    if (document.activeElement !== input) input.value = before;
    showMsg(`Couldn’t save the name: ${why(err)}`);
  }
}

function setName(call, label, value) {
  if (value) call.speakers[label] = value;
  else delete call.speakers[label];
}

function flashSaved(label) {
  const r = speakerRows.get(label);
  if (!r) return;
  clearTimeout(r.timer);
  r.saved.classList.add('on');
  r.timer = setTimeout(() => r.saved.classList.remove('on'), 1600);
}

/** Names on the transcript's lines (after a name is given or changed). */
function renderNames() {
  for (const r of rows) r.who.textContent = shownName(r.line.speaker);
}

// ---------------------------------------------------------------------------
// Fed: each map ▸ session the call fed, and when

const titlesOf = (map) => new Map((Array.isArray(map?.discussions) ? map.discussions : []).filter((d) => d?.id).map((d) => [d.id, String(d.title || '')]));

function takeMaps(info) {
  if (!info || !Array.isArray(info.maps)) return false;
  st.maps = new Map(info.maps.filter((m) => m?.id).map((m) => [m.id, String(m.name || '')]));
  st.mapsKnown = true;
  return true;
}

async function loadSessions(mapId) {
  if (st.sessionsLoading.has(mapId) || !app().maps?.get) return;
  st.sessionsLoading.add(mapId);
  const got = await app().maps.get(mapId).catch(() => null);
  st.sessionsLoading.delete(mapId);
  st.sessions.set(mapId, got?.map ? titlesOf(got.map) : null);
  if (st.call?.feeds.some((f) => f.mapId === mapId)) renderFeeds();
}

function feedGroups(call) {
  const groups = [];
  for (const f of call.feeds) {
    let g = groups.find((x) => x.mapId === f.mapId && x.sessionId === f.sessionId);
    if (!g) groups.push((g = { mapId: f.mapId, sessionId: f.sessionId, title: '', spans: [] }));
    if (f.title) g.title = f.title;
    g.spans.push([f.from, f.to]);
  }
  return groups;
}

function feedRow(g) {
  const gone = st.mapsKnown && !st.maps.has(g.mapId);
  const mapName = st.maps.get(g.mapId) || (gone ? 'A deleted map' : 'A map');
  const sessions = st.sessions.get(g.mapId);
  const session = (g.sessionId && sessions?.get(g.sessionId)) || g.title || (g.sessionId ? 'A session' : '');
  const sessionGone = Boolean(!gone && sessions && g.sessionId && !sessions.has(g.sessionId));
  const label = session ? `${mapName} ▸ ${session}` : mapName;
  const when = g.spans.map(([from, to]) => `${clock(from)}–${to ? clock(to) : 'now'}`).join(', ');
  let name;
  if (gone) name = h('span', { class: 'feed-name gone' }, label);
  else {
    name = h('button', { type: 'button', class: 'feed-link', title: 'Open it in the map window' }, label);
    name.addEventListener('click', () => {
      app().openMap?.({ mapId: g.mapId, sessionId: g.sessionId })?.catch?.((e) => showMsg(`Couldn’t open the map: ${why(e)}`));
    });
  }
  return h('li', { class: 'feed' }, name, sessionGone ? h('span', { class: 'feed-note' }, 'no longer on the map') : null, h('span', { class: 'feed-times' }, when));
}

function renderFeeds() {
  const call = st.call;
  if (!call) return;
  const groups = feedGroups(call);
  $('feeds').replaceChildren(...groups.map(feedRow));
  const live = isLive(entryById(st.selected) || call);
  $('feedsEmpty').hidden = groups.length > 0;
  $('feedsEmpty').textContent = live ? 'Not feeding a map yet.' : 'This call didn’t feed a map.';
  for (const g of groups) if (!st.sessions.has(g.mapId)) loadSessions(g.mapId);
}

// ---------------------------------------------------------------------------
// Transcript

const sameTurn = (a, b) => Boolean(a && b) && a.speaker === b.speaker && b.at - a.at < SAME_TURN_MS;

function lineRow(line) {
  const who = h('span', { class: 'who' }, shownName(line.speaker));
  const el = h(
    'li',
    { class: line.mine ? 'line mine' : 'line' },
    h('time', { class: 'at', datetime: iso(line.at), title: clockLong(line.at) }, clock(line.at)),
    who,
    h('span', { class: 'said' }, line.text),
  );
  return { line, el, who };
}

function restyle(i) {
  const r = rows[i];
  if (r) r.el.classList.toggle('same', sameTurn(rows[i - 1]?.line, r.line));
}

function renderTranscript() {
  const sorted = [...st.call.lines].sort((a, b) => (a.at || 0) - (b.at || 0)); // in the order they were said
  rows.length = 0;
  for (const line of sorted) rows.push(lineRow(line));
  rows.forEach((_, i) => restyle(i));
  $('transcript').replaceChildren(...rows.map((r) => r.el));
  renderTranscriptEmpty();
}

function renderTranscriptEmpty() {
  const live = isLive(entryById(st.selected) || st.call);
  $('transcriptEmpty').hidden = rows.length > 0;
  $('transcriptEmpty').textContent = live ? 'Waiting for someone to speak…' : 'Nothing was written down in this call.';
}

/** New lines of the call shown, as they are heard. */
function addLines(lines) {
  const following = nearBottom();
  const list = $('transcript');
  for (const line of lines) {
    st.call.lines.push(line);
    // Lines from both sides can come in out of order: each goes where it was said.
    let i = rows.length;
    while (i > 0 && (rows[i - 1].line.at || 0) > (line.at || 0)) i -= 1;
    const r = lineRow(line);
    list.insertBefore(r.el, rows[i]?.el || null);
    rows.splice(i, 0, r);
    restyle(i);
    restyle(i + 1);
  }
  addVoices(lines);
  renderSpeakers();
  renderTranscriptEmpty();
  if (following && isLive(entryById(st.selected))) toEnd();
  renderFollow();
}

/** Lines went missing on the way (or came before the call was read): read the call again. */
async function refetch() {
  if (st.refetching) {
    st.refetchAgain = true;
    return;
  }
  const id = st.selected;
  const seq = st.loadSeq;
  st.refetching = app().calls.get(id).catch(() => null);
  const call = await st.refetching;
  st.refetching = null;
  if (call && seq === st.loadSeq && id === st.selected) {
    const following = nearBottom();
    const top = $('detail').scrollTop;
    takeCall(call);
    if (following && isLive(entryById(id))) toEnd();
    else $('detail').scrollTop = top;
  }
  if (st.refetchAgain) {
    st.refetchAgain = false;
    refetch();
  }
}

function nearBottom() {
  const p = $('detail');
  return p.scrollHeight - p.scrollTop - p.clientHeight < FOLLOW_SLACK;
}

function toEnd() {
  const p = $('detail');
  p.scrollTop = p.scrollHeight;
}

/** "Follow the call": while a call is on and the newest line is out of sight. */
function renderFollow() {
  const live = Boolean(st.call) && isLive(entryById(st.selected));
  $('follow').hidden = !live || rows.length === 0 || nearBottom();
}

// ---------------------------------------------------------------------------
// Delete (asks again)

async function deleteCall() {
  const id = st.selected;
  const btn = $('confirmDelete');
  btn.disabled = true;
  try {
    const r = await app().calls.remove(id); // { ok, error? } (true from older versions)
    if (!(r === true || r?.ok === true)) throw new Error(r?.error || 'it wasn’t found');
    st.confirming = false;
    dropEntry(id);
  } catch (err) {
    showMsg(`Couldn’t delete the call: ${why(err)}`);
  } finally {
    btn.disabled = false;
  }
}

/** A call gone from the list (deleted here or elsewhere): the next one is shown in its place. */
function dropEntry(id) {
  const shown = shownEntries();
  const at = shown.findIndex((e) => e.id === id);
  const i = st.entries.findIndex((e) => e.id === id);
  if (i < 0) return;
  st.entries.splice(i, 1);
  if (id !== st.selected) {
    scheduleList();
    return;
  }
  const rest = shownEntries();
  const next = rest[Math.min(Math.max(at, 0), rest.length - 1)];
  st.selected = '';
  st.call = null;
  st.confirming = false;
  if (next) select(next.id);
  else {
    try {
      history.replaceState(null, '', location.pathname);
    } catch {
      /* fine */
    }
    renderList({ force: true });
    showNothing();
  }
}

// ---------------------------------------------------------------------------
// Changes from the main process

function onChanged(c) {
  if (!c || typeof c.id !== 'string') return;
  if (c.removed || !c.entry) {
    dropEntry(c.id);
    return;
  }
  const wasEmpty = !st.entries.length;
  upsertEntry(c.entry);
  if (c.id === st.selected) {
    if (st.call) {
      if (Array.isArray(c.lines)) {
        const have = st.call.lines.length;
        if (have + c.lines.length === c.total) addLines(c.lines);
        else if (c.total > have) refetch();
      }
      if (c.speakers && typeof c.speakers === 'object') {
        st.call.speakers = { ...c.speakers };
        renderSpeakers();
        renderNames();
      }
      if (Array.isArray(c.feeds)) {
        st.call.feeds = c.feeds;
        renderFeeds();
      }
      st.call.title = c.entry.title;
      const ended = !isLive(c.entry) && isLive(st.call);
      st.call.endedAt = c.entry.endedAt;
      if (ended) {
        renderSpeakers();
        renderFeeds();
        renderTranscriptEmpty();
        renderFollow();
      }
    }
    renderHead();
  } else if (!st.selected && wasEmpty) {
    select(c.id); // the first call ever: show it
    return;
  }
  scheduleList();
}

// ---------------------------------------------------------------------------

function wire() {
  $('search').addEventListener('input', () => {
    st.query = $('search').value;
    renderList();
  });
  $('search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('search').value) {
      e.preventDefault();
      $('search').value = '';
      st.query = '';
      renderList();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      ($('list').querySelector('.row[tabindex="0"]') || $('list').querySelector('.row'))?.focus();
    }
  });
  $('list').addEventListener('click', (e) => {
    const row = e.target.closest('.row');
    if (row) select(row.dataset.id);
  });
  $('list').addEventListener('keydown', onListKey);

  const title = $('title');
  title.addEventListener('focus', () => {
    // A call with no title of its own: typing replaces the date-and-time.
    if (!entryById(title.dataset.call)?.title) title.select();
  });
  title.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      title.blur(); // saves
    } else if (e.key === 'Escape') {
      e.preventDefault();
      title.value = titleOf(entryById(title.dataset.call));
      title.blur();
    }
  });
  title.addEventListener('blur', () => saveTitle());

  $('deleteBtn').addEventListener('click', () => {
    st.confirming = true;
    renderHead();
    $('cancelDelete').focus();
  });
  $('cancelDelete').addEventListener('click', () => {
    st.confirming = false;
    renderHead();
    $('deleteBtn').focus();
  });
  $('confirmDelete').addEventListener('click', deleteCall);
  $('confirm').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('cancelDelete').click();
  });

  $('follow').addEventListener('click', () => {
    toEnd();
    renderFollow();
  });
  let scrollQueued = false;
  $('detail').addEventListener('scroll', () => {
    if (scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(() => {
      scrollQueued = false;
      renderFollow();
    });
  }, { passive: true });

  document.addEventListener('keydown', (e) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      $('search').focus();
      $('search').select();
    } else if (e.key === '/' && !typing) {
      e.preventDefault();
      $('search').focus();
    } else if (e.key === 'F2' && !typing && st.call) {
      e.preventDefault();
      $('title').focus();
    }
  });

  app().calls.onChanged?.(onChanged);
  // Opened again on one call (the window was open already).
  app().calls.onShow?.((m) => {
    const id = typeof m === 'string' ? m : m?.id;
    if (!id) return;
    if (st.query) {
      st.query = '';
      $('search').value = '';
    }
    select(id, { force: !st.call });
  });
  app().maps?.onIndex?.((i) => {
    if (!takeMaps(i)) return;
    renderList({ force: true });
    if (st.call) renderFeeds();
  });
  app().maps?.onChanged?.((c) => {
    // A session renamed (or gone): only for maps this window has read.
    if (!c?.id || !c.map || !st.sessions.has(c.id)) return;
    const next = titlesOf(c.map);
    const prev = st.sessions.get(c.id);
    if (prev && prev.size === next.size && [...next].every(([k, v]) => prev.get(k) === v)) return;
    st.sessions.set(c.id, next);
    if (st.call?.feeds.some((f) => f.mapId === c.id)) renderFeeds();
  });

  // Live calls: their length goes on.
  setInterval(() => {
    if (!st.entries.some(isLive)) return;
    renderList();
    if (isLive(entryById(st.selected))) renderHead();
  }, 15000);
}

async function init() {
  if (!app()?.calls?.list) {
    showEmpty('Calls aren’t available', 'This version of Smile & Wave Map can’t keep calls yet.');
    return;
  }
  wire();
  const [entries, maps] = await Promise.all([app().calls.list().catch((e) => e), app().maps?.list?.().catch(() => null)]);
  if (!Array.isArray(entries)) {
    showEmpty('Couldn’t read the calls', String(entries?.message || 'Something went wrong. Close this window and open it again.'));
    return;
  }
  st.entries = entries.filter(validEntry);
  sortEntries();
  takeMaps(maps);
  const wanted = new URLSearchParams(location.search).get('call') || '';
  if (wanted) select(wanted, { force: true });
  else if (st.entries.length) select(st.entries[0].id);
  else {
    renderList({ force: true });
    showNothing();
  }
}

init();
