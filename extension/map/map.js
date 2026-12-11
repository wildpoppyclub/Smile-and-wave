// The workspace window: one page for the desktop app and the Chrome extension.
// The call's AI notes and live transcript sit beside the enterprise map, so
// nobody has to switch between the Google Doc and the map during a call.
// It shows what its source sends (callSource() in workspace-source.js: this
// device's chrome.storage, or the host's snapshot of a call being followed):
// the map, the live state and the call, and re-renders the part that changed,
// keeping scroll, selection and the organization map's positions and zoom.
// The call column is call-column.js; who else is here, sharing, comments,
// team notes and following someone else's call are collab.js.
//
// Everything in the map was written by a model reading other people's words,
// so the DOM is built with createElement/textContent only, never innerHTML.

import {
  LABELS, EXTERNAL_KINDS,
  normalizeMap, indexMap, boundaryOf, mapStats, statsLine, removeDiscussion,
} from '../lib/enterprise-map.js';
import { SETTINGS_KEY, normalizeSettings } from '../lib/settings.js';
import { layoutOrg, outlineAround, edgeAnchor, nodeLabel, boundsOf } from './map-layout.js';
import { mapToMarkdown, mapToJson, exportFilename, formatDate } from './map-export.js';
import { h, s, SVG_NS, plain } from './dom.js';
import { createCallColumn, openSettings } from './call-column.js';
import { createCollab } from './collab.js';
import { createAskBar } from './ask-bar.js';
import { createLibrary } from './library.js';
// By namespace, not by name: the site is cached module by module for ten minutes, so for a while
// after an update a browser can pair this file with the collab-view.js from before mapOffView
// existed. A named import of a missing export would stop this whole page from loading; a missing
// name in a namespace is only undefined.
import * as collabView from './collab-view.js';

const { commentTarget } = collabView;
const mapOffView = collabView.mapOffView || (() => null); // an older collab-view.js: no map-off words

const FRESH_MS = 6000;
// While Claude's reply streams in, the map is saved several times a second;
// storage-driven re-renders wait at least this long after the last one.
const MIN_RENDER_GAP_MS = 250;
const TIERS = ['strategic', 'core', 'supporting'];
const TYPE_LABEL = { enterprise: 'Enterprise', orgUnit: 'Organization unit', capability: 'Capability', valueStream: 'Value stream', stage: 'Value stream stage', relationship: 'Relationship' };
const DIRECTED = new Set(['serves', 'supplies', 'regulates', 'oversees', 'reports_to', 'hands_off_to']);
const arr = (v) => (Array.isArray(v) ? v : []);
const label = (group, key) => LABELS?.[group]?.[key] || String(key || '').replace(/_/g, ' ');

const state = {
  map: normalizeMap(null),
  live: null,
  tab: 'streams',
  scope: 'inside',
  pinned: null,          // a discussion the user picked; null follows the live call
  selected: null,        // element id
  positions: new Map(),  // organization map: id → { x, y }
  view: null,            // organization map: { x, y, k }
  viewKey: '',
  scroll: new Map(),     // scroll positions by key
  renderedTab: null,
  confirmDelete: null,
  confirmRemove: null,  // map-only: an element asked to be removed (asks again)
  loaded: false,
};

const $ = (id) => document.getElementById(id);

// Smile & Wave Map (map.html?only=map): the map alone, with the questions to ask
// next at the top of the side panel. No call column, sharing, following or Google
// Doc (map.css hides them; the call column is told to stay closed).
const MAP_ONLY = new URLSearchParams(location.search).get('only') === 'map';
if (MAP_ONLY) {
  document.documentElement.classList.add('map-only');
  document.title = 'Enterprise map · Smile & Wave Map';
  const title = document.querySelector('.titlebar h1');
  if (title) title.textContent = 'Enterprise map';
  try { localStorage.setItem('sawCallShown', '0'); } catch { /* private mode */ }
}

// Working together on the call (Google Docs carries it): comments, team
// notes, who is here, sharing, and following someone else's call.
const collab = createCollab({
  onSource: (next) => connect(next),
  findElement,
  selectElement: (id) => { select(id); revealSelected(); },
  refreshCall: (tabs) => call.refresh(tabs),
  toast,
});

// The call's notes, transcript and comments, beside the map.
const call = createCallColumn({
  shownDiscussionId: () => (state.loaded ? currentDiscussionId() : null),
  discussionIds: () => state.map.discussions.map((d) => d.id),
  onLiveChange: () => renderLive(),
  extraTabs: [collab.commentsTab],
  notesExtra: () => collab.teamNotesNode(),
  noCall: () => collab.noCall(),
  noCallKey: () => collab.noCallKey(),
});

// A call that is on with nothing mapping it (the map is off, has no Claude key,
// or didn't start): what the title bar and the empty views say then, or null.
// The wording, and how it is told from a map with nothing in it yet, are
// mapOffView's (collab-view.js).
// Map-only: the maps (library.js): sidebar, sessions, switcher, Ask the map between calls.
const library = MAP_ONLY ? createLibrary({
  connect: (src) => connect(src),
  view: () => ({ map: state.map, discussionId: currentDiscussionId(), liveDiscussionId: liveDiscussionId(), callView: call.view }),
  pin: (id) => pickDiscussion(id),
  saveMap: async (map) => {
    if (!source?.saveMap) throw new Error('this map is read-only');
    await source.saveMap(map);
    state.map = normalizeMap(map);
    render();
  },
  toast,
}) : null;

let mapOwn = null; // this device's map setting once read, { on, keyed }: why its own map isn't running
let offDrawn = ''; // what the views, as last drawn, say about it ('' when nothing)
function mapOff() {
  if (MAP_ONLY) return null; // keys and the map's switch live in the control window
  return mapOffView({ callView: call.view, live: state.live, following: collab.following, own: mapOwn });
}

/** A map element's id from its kind and name (how comments name them), or null. */
function findElement(type, name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return null;
  const m = state.map;
  const lists = { enterprise: m.enterprises, orgUnit: m.orgUnits, capability: m.capabilities, valueStream: m.valueStreams, stage: m.valueStreams.flatMap((v) => v.stages) };
  return arr(lists[type]).find((x) => String(x.name || '').trim().toLowerCase() === n)?.id || null;
}

// The selected element as something to comment on.
function selectedTarget(ctx) {
  const id = state.selected;
  const item = id && ctx.idx.get(id);
  return item ? commentTarget(ctx.idx.type(id), item.name) : null;
}

// After a comment's element link selects it: bring it into view.
function revealSelected() {
  if (!state.selected || state.tab === 'organization') return;
  document.querySelector(`#view [data-id="${CSS.escape(state.selected)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// ---------- context for one render ----------

function newestDiscussion(map) {
  return [...map.discussions].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0] || null;
}

function liveDiscussionId() {
  if (state.live?.offline) return null; // a request answered between calls: nothing is live
  const id = state.live?.discussionId;
  return id && state.live?.state !== 'ended' && state.map.discussions.some((d) => d.id === id) ? id : null;
}

function currentDiscussionId() {
  const ds = state.map.discussions;
  if (state.pinned && ds.some((d) => d.id === state.pinned)) return state.pinned;
  const live = state.live?.discussionId;
  if (live && ds.some((d) => d.id === live)) return live;
  return newestDiscussion(state.map)?.id || null;
}

function makeCtx() {
  const map = state.map;
  const idx = indexMap(map);
  const discId = currentDiscussionId();
  const b = boundaryOf(map, discId);
  const disc = discId ? b.discussion : null;
  const whole = state.scope === 'whole' || !disc;
  const fresh = new Map();
  const lc = state.live?.lastChanges;
  const age = lc?.at ? Date.now() - lc.at : Infinity;
  if (age >= 0 && age < FRESH_MS) for (const id of arr(lc.added)) fresh.set(id, age);
  const inB = (id) => !!disc && !!b.inside && b.inside.has(id);
  const inCtx = (id) => !!disc && b.context.has(id);
  return {
    map, idx, disc, b, whole, fresh,
    off: mapOff(),
    inside: inB,
    // Shown at all in the current mode?
    visible: (id) => whole || inB(id) || inCtx(id),
    // How to draw it: emphasised inside the boundary, faded as context or outside.
    klass: (id) => (!disc ? '' : inB(id) ? 'is-in' : inCtx(id) ? 'is-ctx' : 'is-out'),
    enterprises: whole ? map.enterprises : map.enterprises.filter((e) => b.enterprises.has(e.id)),
    name: (id) => idx.get(id)?.name || id,
  };
}

// Classes, data-id and highlight shared by every drawn element.
function decorate(el, ctx, item, extra = []) {
  const cls = [el.getAttribute('class'), 'el', ctx.klass(item.id), ...extra];
  if (item.status === 'inferred') cls.push('is-inferred');
  const c = item.concern?.level;
  if (c && c !== 'none') cls.push(`heat-${c}`);
  if (state.selected === item.id) cls.push('is-selected');
  if (ctx.fresh.has(item.id)) {
    cls.push('is-fresh');
    el.style.animationDelay = `-${ctx.fresh.get(item.id)}ms`;
  }
  el.setAttribute('class', cls.filter(Boolean).join(' '));
  el.dataset.id = item.id;
  if (!el.hasAttribute('tabindex') && el.tagName !== 'BUTTON') el.setAttribute('tabindex', '0');
  return el;
}

function chip(ctx, id, extra = '') {
  const item = ctx.idx.get(id);
  if (!item) return null;
  const b = h('button', { type: 'button', class: ['chip', extra], title: `${TYPE_LABEL[ctx.idx.type(id)] || ''}: ${item.name || id}` }, item.name || id);
  return decorate(b, ctx, item);
}

function heatDot(level, title) {
  if (!level || level === 'none') return null;
  return h('span', { class: `heat-dot heat-${level}`, title: title || label('concern', level), 'aria-label': label('concern', level) });
}

function badge(text, cls = '') {
  return h('span', { class: ['badge', cls] }, text);
}

function empty(title, text) {
  return h('div', { class: 'empty' }, h('h2', {}, title), h('p', {}, text));
}

// A view with nothing in it yet. While nothing is mapping the call it says that
// instead of what would fill it, and where to change it when that is here.
function emptyYet(ctx, title, text) {
  const off = ctx.off;
  if (!off) return empty(title, text);
  const fix = off.settings ? [' ', h('button', { type: 'button', class: 'link', 'data-settings': off.settings.hash }, off.settings.text)] : null;
  return h('div', { class: 'empty' }, h('h2', {}, off.title), h('p', {}, off.text, fix));
}

function legend(ctx, { heat = true, org = false } = {}) {
  const items = [];
  if (heat) {
    items.push(h('span', { class: 'lg-title' }, 'Concern'));
    for (const [lv, text] of [['low', 'Minor'], ['medium', 'Medium'], ['high', 'Major']]) items.push(h('span', { class: 'lg' }, h('span', { class: `swatch heat-${lv}` }), text));
  }
  if (org) {
    items.push(h('span', { class: 'lg' }, h('span', { class: 'swatch unit' }), 'Unit'));
    items.push(h('span', { class: 'lg' }, h('span', { class: 'swatch party' }), 'Outside party'));
  }
  items.push(h('span', { class: 'lg' }, h('span', { class: 'swatch inferred' }), 'Inferred'));
  if (ctx.disc) {
    if (org) items.push(h('span', { class: 'lg' }, h('span', { class: 'swatch boundary' }), 'Boundary'));
    else items.push(h('span', { class: 'lg' }, h('span', { class: 'swatch in' }), 'Inside the boundary'));
    items.push(h('span', { class: 'lg' }, h('span', { class: 'swatch ctx' }), 'Context'));
  }
  return h('div', { class: 'legend', 'aria-label': 'Legend' }, items);
}

// ---------- header ----------

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `at ${formatDate(ms).split(', ')[1]}`;
}

function renderLive() {
  const live = state.live;
  const callState = call.view?.state;
  const off = mapOff();
  const el = $('live');
  const dot = el.querySelector('.dot');
  let text = 'Not listening'; let cls = '';
  // The call's own state wins when it is paused, or when the map is off for it.
  if (live?.offline) {
    // Map-only: "Ask the map" between calls.
    text = live.state === 'updating' ? 'Working on your request…' : live.state === 'listening' ? 'Request waiting…' : 'Not listening';
    cls = ['updating', 'listening'].includes(live.state) ? 'live' : '';
  } else if (callState === 'paused') {
    text = 'Paused'; cls = 'paused';
  } else if (off) {
    text = off.pill; cls = 'live';
  } else if ((!live || !live.state || live.state === 'ended') && callState === 'live') {
    text = 'Listening'; cls = 'live';
  } else if (live && live.state) {
    const at = live.lastChanges?.at || live.at;
    switch (live.state) {
      case 'listening': text = 'Listening'; cls = 'live'; break;
      case 'updating': text = 'Updating…'; cls = 'live'; break;
      case 'updated': text = at ? `Updated ${ago(at)}` : 'Updated'; cls = 'live'; break;
      case 'error': text = 'Map not updating'; cls = 'warn'; break;
      case 'ended': text = 'Call ended'; break;
      default: text = String(live.state);
    }
  } else if (callState === 'ended') {
    text = 'Call ended';
  }
  dot.className = `dot ${cls}`;
  $('liveText').textContent = text;
  const reason = live?.state === 'error' && live.message ? plain(live.message) : '';
  el.title = reason || (off ? off.title : '');
  el.dataset.state = live?.state || 'none';
  const msg = $('liveMsg');
  if (msg.textContent !== reason) msg.textContent = reason;
  msg.hidden = !reason;
  // The empty views say it too. They are drawn again when only this changed:
  // the call's state without the map's, or the call's first seconds passing.
  if (state.loaded && (off ? off.title : '') !== offDrawn) scheduleRender();
}

function renderHeader(ctx) {
  renderLive();
  $('stats').textContent = statsLine(mapStats(ctx.map, ctx.whole ? null : ctx.disc.id));
  const sel = $('discussion');
  const ds = [...ctx.map.discussions].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const liveId = liveDiscussionId();
  const sig = JSON.stringify([ds.map((d) => [d.id, d.title]), liveId, ctx.disc?.id]);
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    const opts = ds.length
      ? ds.map((d) => h('option', { value: d.id }, `${d.title || formatDate(d.startedAt) || d.id}${d.id === liveId ? ' (live)' : ''}`))
      : [h('option', { value: '' }, 'No discussions yet')];
    sel.replaceChildren(...opts);
    sel.disabled = !ds.length;
  }
  sel.value = ctx.disc?.id || '';
  for (const btn of $('scope').querySelectorAll('button')) {
    btn.setAttribute('aria-checked', String((ctx.whole ? 'whole' : 'inside') === btn.dataset.scope));
    btn.disabled = !ctx.disc;
  }
  const hasAny = ctx.map.discussions.length || ctx.map.enterprises.length || ctx.map.orgUnits.length || ctx.map.capabilities.length || ctx.map.valueStreams.length;
  $('exportMd').disabled = !hasAny;
  $('exportJson').disabled = !hasAny;
}

// ---------- value streams ----------

function streamLooksUnfinished(v) {
  const last = v.stages[v.stages.length - 1];
  return !last || !last.exit || !v.valueProposition || v.stages.length < 3;
}

function renderStreams(ctx) {
  const streams = ctx.map.valueStreams.filter((v) => ctx.visible(v.id) || v.stages.some((st) => ctx.visible(st.id)));
  if (!streams.length) {
    return ctx.map.valueStreams.length
      ? empty('No value streams inside this boundary', 'This discussion has not talked about how the enterprise delivers something from start to finish. Switch to “Whole map” to see the value streams from other calls.')
      : emptyYet(ctx, 'No value streams yet', 'A value stream appears when people describe how the enterprise delivers something to a customer or stakeholder, from what starts it to the value they get. Its stages fill in as the call goes on.');
  }
  const multi = new Set(ctx.map.valueStreams.map((v) => v.enterprise)).size > 1;
  const bands = streams.map((v) => {
    const head = h('div', { class: 'band-head' },
      h('h2', {}, v.name || 'Unnamed value stream'),
      v.status === 'inferred' ? badge('Inferred', 'b-inferred') : null,
      multi && v.enterprise ? badge(ctx.name(v.enterprise), 'b-ent') : null,
      ctx.disc && ctx.inside(v.id) ? badge('Inside', 'b-in') : null);
    const flow = h('p', { class: 'flow' },
      h('span', { class: 'flow-k' }, 'Trigger'),
      h('span', {}, v.trigger || 'Not stated'),
      v.triggerStakeholder ? h('span', { class: 'flow-who' }, chip(ctx, v.triggerStakeholder)) : null,
      h('span', { class: 'flow-arrow', 'aria-hidden': 'true' }, '→'),
      h('span', { class: 'flow-k' }, 'Value'),
      h('span', {}, v.valueProposition || 'Not stated yet'));
    const stages = v.stages.map((st, i) => {
      const shown = ctx.visible(st.id) || ctx.inside(v.id);
      const li = h('li', { class: ['stage', shown ? '' : 'is-out'], 'aria-label': `Stage ${i + 1}: ${st.name || ''}` },
        h('div', { class: 'chev' }, h('span', { class: 'chev-n' }, String(i + 1)), h('span', { class: 'chev-name' }, st.name || 'Unnamed stage'), heatDot(st.concern?.level, st.concern?.note)),
        h('dl', { class: 'facts' },
          st.entrance ? [h('dt', {}, 'Entrance'), h('dd', {}, st.entrance)] : null,
          st.exit ? [h('dt', {}, 'Exit'), h('dd', {}, st.exit)] : null,
          st.valueItem ? [h('dt', {}, 'Value item'), h('dd', {}, st.valueItem)] : null),
        arr(st.capabilities).length ? h('div', { class: 'chips' }, h('span', { class: 'chips-k' }, 'Capabilities'), arr(st.capabilities).map((id) => chip(ctx, id))) : null,
        arr(st.stakeholders).length ? h('div', { class: 'chips' }, h('span', { class: 'chips-k' }, 'Stakeholders'), arr(st.stakeholders).map((id) => chip(ctx, id, 'chip-unit'))) : null,
        st.concern?.note && st.concern.level !== 'none' ? h('p', { class: 'note' }, st.concern.note) : null);
      return decorate(li, ctx, st, shown ? [] : ['is-out']);
    });
    if (streamLooksUnfinished(v)) {
      stages.push(h('li', { class: 'stage placeholder', 'aria-label': 'Not discussed yet' },
        h('div', { class: 'chev' }, h('span', { class: 'chev-n' }, '…'), h('span', { class: 'chev-name' }, 'Not discussed yet')),
        h('p', { class: 'note' }, v.stages.length ? 'The stream does not reach its value yet; later stages have not come up.' : 'No stages have come up yet.')));
    }
    const sec = h('section', { class: 'band' }, head, flow, h('ol', { class: 'stages' }, stages));
    decorate(sec, ctx, v);
    sec.removeAttribute('tabindex');
    delete sec.dataset.id;
    head.setAttribute('tabindex', '0');
    head.dataset.id = v.id;
    return sec;
  });
  return h('div', { class: 'streams' }, legend(ctx), bands);
}

// ---------- capabilities ----------

function renderCapabilities(ctx) {
  const caps = ctx.map.capabilities.filter((c) => ctx.visible(c.id));
  if (!caps.length) {
    return ctx.map.capabilities.length
      ? empty('No capabilities inside this boundary', 'This discussion has not named what the enterprise is able to do. Switch to “Whole map” to see capabilities from other calls.')
      : emptyYet(ctx, 'No capabilities yet', 'Capabilities appear when people talk about what the enterprise does or struggles to do: broad areas first, then detail. Concerns raised in the call colour them as a heat map.');
  }
  const ids = new Set(caps.map((c) => c.id));
  const kids = (id) => caps.filter((c) => c.parent === id);
  const entIds = [...ctx.enterprises.map((e) => e.id)];
  for (const c of caps) if (!entIds.includes(c.enterprise || '')) entIds.push(c.enterprise || '');

  const capBox = (c, lvl) => {
    const head = h('div', { class: 'cap-head' }, h('span', { class: 'cap-name' }, c.name || 'Unnamed'), heatDot(c.concern?.level, c.concern?.note));
    const box = h('div', { class: `cap cap-l${lvl}` }, head);
    if (lvl === 1) {
      const l2 = kids(c.id);
      if (l2.length) box.append(h('div', { class: 'cap-kids' }, l2.map((k) => capBox(k, 2))));
    } else if (lvl === 2) {
      const l3 = kids(c.id);
      if (l3.length) box.append(h('div', { class: 'cap-chips' }, l3.map((k) => decorate(h('span', { class: 'cap cap-l3' }, k.name || 'Unnamed', heatDot(k.concern?.level, k.concern?.note)), ctx, k))));
    }
    return decorate(box, ctx, c);
  };

  const sections = [];
  for (const ent of entIds) {
    const mine = caps.filter((c) => (c.enterprise || '') === ent);
    if (!mine.length) continue;
    const bands = [];
    for (const tier of [...TIERS, '']) {
      const inTier = mine.filter((c) => (tier ? c.tier === tier : !TIERS.includes(c.tier)));
      if (!inTier.length) continue;
      const roots = inTier.filter((c) => c.level === 1 || !c.level);
      const orphans = inTier.filter((c) => c.level > 1 && !ids.has(c.parent));
      const body = roots.map((c) => capBox(c, 1));
      if (orphans.length) {
        const o2 = orphans.filter((c) => c.level === 2);
        const o3 = orphans.filter((c) => c.level >= 3);
        body.push(h('div', { class: 'cap cap-l1 cap-orphan' },
          h('div', { class: 'cap-head' }, h('span', { class: 'cap-name' }, 'Broader area not named yet')),
          o2.length ? h('div', { class: 'cap-kids' }, o2.map((k) => capBox(k, 2))) : null,
          o3.length ? h('div', { class: 'cap-chips' }, o3.map((k) => decorate(h('span', { class: 'cap cap-l3' }, k.name || 'Unnamed', heatDot(k.concern?.level)), ctx, k))) : null));
      }
      bands.push(h('div', { class: `tier tier-${tier || 'other'}` },
        h('div', { class: 'tier-label' }, tier ? label('tier', tier) : 'Other'),
        h('div', { class: 'tier-body' }, body)));
    }
    sections.push(h('section', { class: 'ent' }, h('h2', { class: 'ent-name' }, ent ? ctx.name(ent) : 'Enterprise not named'), bands));
  }
  return h('div', { class: 'caps' }, legend(ctx), sections);
}

// ---------- organization ----------

function renderOrganization(ctx) {
  const units = ctx.map.orgUnits;
  const wrap = h('div', { class: 'org' });
  if (!units.length) {
    wrap.append(emptyYet(ctx, 'No organization yet', 'Business units, teams, roles and outside parties such as customers, partners, suppliers and regulators appear here as people mention them, with lines for how they work together.'));
    return wrap;
  }
  const layout = layoutOrg(ctx.map, { prev: state.positions });
  for (const n of layout.nodes) state.positions.set(n.id, { x: n.x, y: n.y });
  const nodes = layout.nodes.filter((n) => ctx.visible(n.id));
  if (!nodes.length) {
    wrap.append(empty('No units inside this boundary', 'This discussion has not named who does the work. Switch to “Whole map” to see the organization from other calls.'));
    return wrap;
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const defs = s('defs', {},
    s('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' },
      s('path', { d: 'M0,1 L9,5 L0,9 z', class: 'arrowhead' })));
  const gClusters = s('g', { class: 'clusters' });
  const gBoundary = s('g', { class: 'boundary-layer' });
  const gEdges = s('g', { class: 'edges' });
  const gNodes = s('g', { class: 'nodes' });
  const gTop = s('g', { class: 'top-labels' });

  for (const c of layout.clusters) {
    const members = nodes.filter((n) => n.enterprise === c.id && !n.external);
    if (!members.length) continue;
    const o = outlineAround(members, 30, 26);
    const top = o.points.reduce((m, p) => (p.y < m.y ? p : m), o.points[0]);
    const ent = ctx.map.enterprises.find((e) => e.id === c.id);
    const g = s('g', { class: ['cluster', ctx.disc && !ctx.b.enterprises.has(c.id) ? 'is-out' : ''] },
      s('path', { d: o.path }),
      s('text', { x: top.x, y: top.y - 9, 'text-anchor': 'middle', class: 'cluster-label' }, ent?.name || (c.id ? c.id : 'Enterprise not named')));
    gClusters.append(g);
  }

  if (ctx.disc) {
    const inside = nodes.filter((n) => ctx.inside(n.id));
    if (inside.length) {
      const o = outlineAround(inside, 16, 18);
      const top = o.points.reduce((m, p) => (p.y < m.y ? p : m), o.points[0]);
      gBoundary.append(s('path', { d: o.path, class: 'boundary' }));
      gTop.append(s('text', { x: top.x, y: top.y - 6, 'text-anchor': 'middle', class: 'boundary-label' }, 'Boundary'));
    }
  }

  for (const n of nodes) {
    const u = ctx.idx.get(n.id);
    const p = u.parent && byId.get(u.parent);
    if (p) {
      const a = edgeAnchor(p, n, 2); const b = edgeAnchor(n, p, 2);
      gEdges.append(s('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: ['part-of', ctx.klass(n.id)] }));
    }
  }
  const pairCount = new Map();
  const gLabels = s('g', { class: 'edge-labels' });
  // Labels go where they cover no unit and no other label; otherwise they are
  // left out (the tooltip and the details panel still have them).
  const taken = nodes.map((n) => ({ x: n.x, y: n.y, w: n.w + 6, h: n.h + 4 }));
  const free = (box) => !taken.some((t) => Math.abs(t.x - box.x) * 2 < t.w + box.w && Math.abs(t.y - box.y) * 2 < t.h + box.h);
  for (const r of ctx.map.relationships) {
    const A = byId.get(r.from); const B = byId.get(r.to);
    if (!A || !B || A === B) continue;
    if (!ctx.whole && !(ctx.visible(r.id) || (ctx.visible(r.from) && ctx.visible(r.to)))) continue;
    const key = [r.from, r.to].sort().join('|');
    const k = pairCount.get(key) || 0;
    pairCount.set(key, k + 1);
    const a = edgeAnchor(A, B, 3); const b = edgeAnchor(B, A, DIRECTED.has(r.kind) ? 5 : 3);
    // Second edge between the same pair bends to the side.
    const mx = (a.x + b.x) / 2; const my = (a.y + b.y) / 2;
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const bend = k ? 26 * k : 0;
    const cx = mx - ((b.y - a.y) / len) * bend; const cy = my + ((b.x - a.x) / len) * bend;
    const full = [label('rel', r.kind), r.label].filter(Boolean).join(': ');
    const text = full.length <= 28 ? full : label('rel', r.kind);
    const tip = `${ctx.name(r.from)} ${label('rel', r.kind)} ${ctx.name(r.to)}${r.label ? ` (${r.label})` : ''}`;
    const g = s('g', { class: 'edge' },
      s('path', { d: `M${a.x},${a.y} Q${cx},${cy} ${b.x},${b.y}`, class: 'edge-line', 'marker-end': DIRECTED.has(r.kind) ? 'url(#arrow)' : null }),
      s('path', { d: `M${a.x},${a.y} Q${cx},${cy} ${b.x},${b.y}`, class: 'edge-hit' }),
      s('title', {}, tip));
    gEdges.append(decorate(g, ctx, r));
    g.removeAttribute('tabindex');
    const w = text.length * 5.6 + 8; const hgt = 14;
    for (const t of [0.5, 0.38, 0.62, 0.28, 0.72]) {
      const box = { x: (1 - t) ** 2 * a.x + 2 * (1 - t) * t * cx + t * t * b.x, y: (1 - t) ** 2 * a.y + 2 * (1 - t) * t * cy + t * t * b.y, w, h: hgt };
      if (!free(box)) continue;
      taken.push(box);
      const lbl = s('text', { x: box.x, y: box.y + 3.5, 'text-anchor': 'middle', class: 'edge-label' }, text, s('title', {}, tip));
      gLabels.append(decorate(lbl, ctx, r));
      lbl.removeAttribute('tabindex');
      break;
    }
  }

  for (const n of nodes) {
    const u = ctx.idx.get(n.id);
    const ext = EXTERNAL_KINDS.has(u.kind);
    const g = s('g', { class: ['node', ext ? 'is-party' : 'is-unit', `kind-${u.kind}`], transform: `translate(${n.x},${n.y})`, role: 'button', 'aria-label': `${u.name} (${label('org', u.kind)})` },
      s('rect', { x: -n.w / 2, y: -n.h / 2, width: n.w, height: n.h, rx: ext ? n.h / 2 : 7 }),
      s('text', { x: 0, y: 4.5, 'text-anchor': 'middle' }, nodeLabel(u.name)),
      s('title', {}, `${u.name} · ${label('org', u.kind)}${u.description ? ` · ${u.description}` : ''}`));
    gNodes.append(decorate(g, ctx, u));
  }

  const viewport = s('g', { class: 'viewport' }, gClusters, gBoundary, gEdges, gNodes, gLabels, gTop);
  const svg = s('svg', { class: 'org-svg', role: 'group', 'aria-label': 'Organization map' }, defs, viewport);
  const zoomBtn = (id, title, d) => h('button', { type: 'button', class: 'icon-btn', 'data-zoom': id, title, 'aria-label': title },
    s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('path', { d })));
  const controls = h('div', { class: 'org-controls' },
    zoomBtn('in', 'Zoom in', 'M12 5v14M5 12h14'),
    zoomBtn('out', 'Zoom out', 'M5 12h14'),
    zoomBtn('fit', 'Fit to window', 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'));
  wrap.append(svg, controls, legend(ctx, { heat: false, org: true }));
  wrap._fitBounds = boundsOf(nodes, 66);
  const focus = ctx.disc ? nodes.filter((n) => ctx.inside(n.id) || ctx.b.context.has(n.id)) : [];
  wrap._focusBounds = focus.length ? boundsOf(focus, 70) : null;
  return wrap;
}

function applyView(svg) {
  const v = state.view;
  svg.querySelector('.viewport')?.setAttribute('transform', `translate(${v.x},${v.y}) scale(${v.k})`);
}

function fitOrg(wrap) {
  const svg = wrap.querySelector('.org-svg');
  if (!svg || !wrap._fitBounds) return;
  const r = svg.getBoundingClientRect();
  let bb = wrap._fitBounds;
  if (!r.width || !r.height || !bb.w) return;
  // Keep clear of the legend along the bottom.
  const legendH = (wrap.querySelector('.legend')?.offsetHeight || 0) + 14;
  const availH = Math.max(80, r.height - legendH);
  const fit = (b) => Math.min(r.width / b.w, availH / b.h);
  let k = Math.min(1.25, fit(bb));
  // Too small to read: zoom to the discussion's part of the map instead.
  if (k < 0.8 && wrap._focusBounds) { bb = wrap._focusBounds; k = Math.min(1.1, Math.max(0.8, fit(bb))); }
  k = Math.max(0.2, k);
  state.view = { k, x: r.width / 2 - (bb.x + bb.w / 2) * k, y: availH / 2 - (bb.y + bb.h / 2) * k };
  applyView(svg);
}

function zoomOrg(factor, cx, cy) {
  const svg = document.querySelector('.org-svg');
  if (!svg || !state.view) return;
  const r = svg.getBoundingClientRect();
  const px = cx ?? r.width / 2; const py = cy ?? r.height / 2;
  const v = state.view;
  const k = Math.min(3, Math.max(0.15, v.k * factor));
  state.view = { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
  applyView(svg);
}

let pan = null;
function installOrgPointer(view) {
  view.addEventListener('pointerdown', (e) => {
    const svg = e.target.closest?.('.org-svg');
    if (!svg || e.button !== 0) return;
    pan = { x: e.clientX, y: e.clientY, vx: state.view.x, vy: state.view.y, moved: false, id: e.pointerId, onNode: !!e.target.closest('.node') };
  });
  window.addEventListener('pointermove', (e) => {
    if (!pan || e.pointerId !== pan.id) return;
    const dx = e.clientX - pan.x; const dy = e.clientY - pan.y;
    if (!pan.moved && Math.hypot(dx, dy) < 4) return;
    if (!pan.moved) { pan.moved = true; document.querySelector('.org')?.classList.add('is-panning'); }
    state.view = { ...state.view, x: pan.vx + dx, y: pan.vy + dy };
    const svg = document.querySelector('.org-svg');
    if (svg) applyView(svg);
  });
  window.addEventListener('pointerup', () => {
    if (pan?.moved) suppressClick = true;
    pan = null;
    document.querySelector('.org')?.classList.remove('is-panning');
    setTimeout(() => { suppressClick = false; }, 0);
  });
  view.addEventListener('wheel', (e) => {
    const svg = e.target.closest?.('.org-svg');
    if (!svg || !state.view) return;
    e.preventDefault();
    const r = svg.getBoundingClientRect();
    zoomOrg(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
}
let suppressClick = false;

// ---------- cross-maps ----------

function matrix({ corner = '', caption, rows, cols, has, rowLabel, colLabel, rowItem, colItem, ctx, emptyText }) {
  if (!rows.length || !cols.length) return h('section', { class: 'matrix' }, h('h2', {}, caption), h('p', { class: 'muted' }, emptyText));
  const selRow = rows.findIndex((r) => rowItem(r).id === state.selected);
  const selCol = cols.findIndex((c) => colItem(c).id === state.selected);
  const head = h('tr', {}, h('th', { class: 'corner', scope: 'col' }, corner),
    cols.map((c, j) => decorate(h('th', { scope: 'col', class: ['col-h', j === selCol ? 'hl' : ''] }, h('span', {}, colLabel(c))), ctx, colItem(c))));
  const body = rows.map((r, i) => h('tr', { class: i === selRow ? 'hl' : '' },
    decorate(h('th', { scope: 'row', class: 'row-h' }, rowLabel(r)), ctx, rowItem(r)),
    cols.map((c, j) => {
      const on = has(r, c);
      return h('td', { class: [on ? 'on' : '', j === selCol ? 'hl' : ''], title: on ? `${rowItem(r).name} · ${colItem(c).name}` : null },
        on ? h('span', { class: 'mark', 'aria-label': 'yes' }, '●') : '');
    })));
  return h('section', { class: 'matrix' }, h('h2', {}, caption),
    h('div', { class: 'matrix-wrap', 'data-scroll-key': `mx-${caption}` }, h('table', {}, h('thead', {}, head), h('tbody', {}, body))));
}

function renderCrossmaps(ctx) {
  const stages = [];
  for (const v of ctx.map.valueStreams) for (const st of v.stages) if (ctx.visible(st.id) || ctx.inside(v.id)) stages.push({ st, v });
  const caps = ctx.map.capabilities.filter((c) => ctx.visible(c.id));
  const units = ctx.map.orgUnits.filter((u) => ctx.visible(u.id));
  if (!stages.length && !caps.length) {
    return emptyYet(ctx, 'Nothing to cross-map yet', 'Once the call has named value stream stages, capabilities and organization units, these grids show which capabilities enable which stages and which units carry out which capabilities.');
  }
  const stageCaps = caps.filter((c) => stages.some(({ st }) => arr(st.capabilities).includes(c.id)));
  const capUnits = units.filter((u) => caps.some((c) => arr(c.orgUnits).includes(u.id)));
  const unitCaps = caps.filter((c) => arr(c.orgUnits).some((id) => capUnits.some((u) => u.id === id)));
  const multiStream = new Set(stages.map(({ v }) => v.id)).size > 1;
  return h('div', { class: 'cross' },
    matrix({ ctx, corner: 'Stage ↓  Capability →', caption: 'Value stream stages × capabilities', rows: stages, cols: stageCaps,
      has: ({ st }, c) => arr(st.capabilities).includes(c.id),
      rowLabel: ({ st, v }) => [multiStream ? h('span', { class: 'row-stream' }, v.name) : null, st.name],
      colLabel: (c) => c.name, rowItem: ({ st }) => st, colItem: (c) => c,
      emptyText: 'No stage has been linked to a capability yet.' }),
    matrix({ ctx, corner: 'Capability ↓  Unit →', caption: 'Capabilities × organization units', rows: unitCaps, cols: capUnits,
      has: (c, u) => arr(c.orgUnits).includes(u.id),
      rowLabel: (c) => c.name, colLabel: (u) => u.name, rowItem: (c) => c, colItem: (u) => u,
      emptyText: 'No capability has been linked to a unit yet.' }));
}

// ---------- boundary ----------

function renderBoundary(ctx) {
  const parts = [];
  const d = ctx.disc;
  if (!d) {
    parts.push(emptyYet(ctx, 'No discussions yet', 'Each call becomes a discussion with its own boundary: what it was really about, what it only touched, how broad and deep it went, and what to ask next. Start Smile & Wave on a call with the enterprise map turned on.'));
  } else {
    const bd = d.boundary || {};
    parts.push(h('section', { class: 'bd-head' },
      h('p', { class: 'eyebrow' }, [d.title || formatDate(d.startedAt) || 'Discussion', d.host].filter(Boolean).join(' · ')),
      h('blockquote', { class: 'scope' }, bd.scope || 'No scope statement yet. It appears once the call has said enough to tell what it is about.')));
    parts.push(h('dl', { class: 'bd-facts' },
      h('div', {}, h('dt', {}, 'Breadth'), h('dd', {}, [...ctx.b.enterprises].map((id) => ctx.name(id)).join(', ') || 'Not stated')),
      h('div', {}, h('dt', {}, 'Depth'), h('dd', {}, bd.depth ? label('depth', bd.depth) : 'Not stated')),
      h('div', {}, h('dt', {}, 'Time'), h('dd', {}, bd.horizon ? label('horizon', bd.horizon) : 'Not stated')),
      h('div', {}, h('dt', {}, 'Domain'), h('dd', {}, 'Business architecture'))));
    const groups = { valueStream: 'Value streams', stage: 'Stages', capability: 'Capabilities', orgUnit: 'Organization units', relationship: 'Relationships', enterprise: 'Enterprises' };
    const inside = [...(ctx.b.inside || [])];
    const grouped = Object.entries(groups).map(([type, title]) => {
      let ids = inside.filter((id) => ctx.idx.type(id) === type);
      if (type === 'stage') ids = ids.filter((id) => !ctx.b.inside.has(ctx.idx.streamOf(id)?.id));
      if (!ids.length) return null;
      return h('div', { class: 'bd-group' }, h('h3', {}, title), h('div', { class: 'chips' },
        ids.map((id) => (type === 'relationship'
          ? decorate(h('button', { type: 'button', class: 'chip' }, `${ctx.name(ctx.idx.get(id).from)} ${label('rel', ctx.idx.get(id).kind)} ${ctx.name(ctx.idx.get(id).to)}`), ctx, ctx.idx.get(id))
          : chip(ctx, id)))));
    }).filter(Boolean);
    parts.push(h('section', { class: 'bd-sec' }, h('h2', {}, 'Inside'), grouped.length ? grouped : h('p', { class: 'muted' }, 'Nothing is inside the boundary yet.')));
    parts.push(h('section', { class: 'bd-sec' }, h('h2', {}, 'Outside'),
      ctx.b.outside.length
        ? h('ul', { class: 'outside' }, ctx.b.outside.map((o) => h('li', {},
          o.id && ctx.idx.get(o.id) ? chip(ctx, o.id) : h('strong', {}, o.name || o.id || 'Unnamed'),
          o.reason ? h('span', { class: 'reason' }, o.reason) : null)))
        : h('p', { class: 'muted' }, 'Nothing was touched on and set aside.')));
    parts.push(h('section', { class: 'bd-sec' }, h('h2', {}, 'Ask next'), questionsList(d)));
  }
  parts.push(h('section', { class: 'bd-sec' }, h('h2', {}, 'Discussions'), discussionsList(ctx)));
  return h('div', { class: 'bd' }, parts);
}

// When each question was first shown, so a new one stands out for a while (map-only).
const questionSeen = new Map();
const questionsShown = new Set(); // discussions whose questions were shown at least once
const QUESTION_NEW_MS = 30000;
let questionTimer = 0;

function questionsList(d) {
  const qs = arr(d?.questions);
  const now = Date.now();
  // The questions a discussion already has when it is first shown here are not new;
  // the ones that come after are (a call's map starts with none).
  const first = Boolean(d?.id) && !questionsShown.has(d.id);
  if (first) questionsShown.add(d.id);
  let fresh = 0;
  const items = qs.map((q) => {
    const key = `${d?.id || ''}\n${q}`;
    if (!questionSeen.has(key)) questionSeen.set(key, first ? 0 : now);
    const isNew = MAP_ONLY && now - questionSeen.get(key) < QUESTION_NEW_MS;
    if (isNew) fresh += 1;
    return h('li', isNew ? { class: 'q-new' } : {}, q, isNew ? h('span', { class: 'q-tag' }, 'New') : null);
  });
  // Take the highlight off once it is old, even if nothing else changes.
  if (fresh) {
    clearTimeout(questionTimer);
    questionTimer = setTimeout(() => render(), QUESTION_NEW_MS + 200);
  }
  return qs.length ? h('ol', { class: 'questions' }, items)
    : h('p', { class: 'muted' }, 'Questions to ask next appear here when Claude spots gaps in what has been said.');
}

function discussionsList(ctx) {
  const ds = [...ctx.map.discussions].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  if (!ds.length) return h('p', { class: 'muted' }, 'None yet. Every call with the map turned on adds one.');
  const liveId = liveDiscussionId();
  return h('ul', { class: 'discs' }, ds.map((d) => {
    const isCur = ctx.disc?.id === d.id;
    const isLive = d.id === liveId;
    const confirming = state.confirmDelete === d.id;
    return h('li', { class: ['disc', isCur ? 'is-current' : ''] },
      h('div', { class: 'disc-main' },
        h('div', { class: 'disc-title' }, h('strong', {}, d.title || d.id), isLive ? badge('Live', 'b-live') : null, isCur ? badge('Showing', 'b-in') : null),
        h('p', { class: 'disc-meta' }, [formatDate(d.startedAt), d.host, d.lines ? `${d.lines} lines` : ''].filter(Boolean).join(' · ')),
        d.boundary?.scope ? h('p', { class: 'disc-scope' }, d.boundary.scope) : null,
        h('p', { class: 'disc-stats' }, statsLine(mapStats(ctx.map, d.id)))),
      h('div', { class: 'disc-actions' },
        isCur ? null : h('button', { type: 'button', class: 'btn btn-secondary btn-small', 'data-pick': d.id }, 'Show'),
        isLive ? h('span', { class: 'muted small' }, 'In progress')
          : !source?.saveMap ? null
          : confirming
            ? [h('button', { type: 'button', class: 'btn btn-danger btn-small', 'data-delete-confirm': d.id }, 'Delete for good'),
              h('button', { type: 'button', class: 'btn btn-ghost btn-small', 'data-delete-cancel': '' }, 'Cancel')]
            : h('button', { type: 'button', class: 'btn btn-ghost btn-small', 'data-delete': d.id, title: 'Delete this discussion and anything only it mentioned' }, 'Delete…')));
  }));
}

// ---------- side panel ----------

function renderSide(ctx) {
  const parts = [];
  const d = ctx.disc;
  const bd = d?.boundary || {};
  // Map-only: the questions first, where they are seen during the call.
  if (MAP_ONLY) parts.push(h('section', { class: 'side-sec ask-next' }, h('h2', {}, 'Ask next'), questionsList(d)));
  parts.push(h('section', { class: 'side-sec' },
    h('h2', {}, 'Boundary'),
    d ? [
      h('p', { class: 'side-scope' }, bd.scope || 'No scope statement yet.'),
      h('p', { class: 'side-facts' }, [
        [...ctx.b.enterprises].map((id) => ctx.name(id)).join(', '),
        bd.depth ? label('depth', bd.depth) : '',
        bd.horizon ? label('horizon', bd.horizon) : '',
      ].filter(Boolean).join(' · ')),
    ] : h('p', { class: 'muted' }, 'Each call draws its own boundary inside the map. It appears here once a call has started.')));
  if (!MAP_ONLY) parts.push(h('section', { class: 'side-sec' }, h('h2', {}, 'Ask next'), questionsList(d)));
  parts.push(h('section', { class: 'side-sec details', 'aria-live': 'polite' }, h('h2', {}, 'Details'), details(ctx)));
  return parts;
}

function details(ctx) {
  const id = state.selected;
  const item = id && ctx.idx.get(id);
  if (!item) return h('p', { class: 'muted' }, 'Select a stage, capability or unit to see what it maps to.');
  const type = ctx.idx.type(id);
  const rows = [];
  const row = (k, ...v) => { if (v.flat().filter(Boolean).length) rows.push(h('dt', {}, k), h('dd', {}, v)); };
  const chips = (ids) => (arr(ids).length ? h('div', { class: 'chips' }, arr(ids).map((x) => chip(ctx, x))) : null);
  const map = ctx.map;
  const allStages = map.valueStreams.flatMap((v) => v.stages);

  if (item.enterprise && type !== 'enterprise') row('Enterprise', ctx.name(item.enterprise));
  if (type === 'capability') {
    row('Level', `Level ${item.level || '?'}${item.tier ? ` · ${label('tier', item.tier)}` : ''}`);
    row('Part of', item.parent ? chips([item.parent]) : null);
    row('Contains', chips(map.capabilities.filter((c) => c.parent === id).map((c) => c.id)));
    row('Carried out by', chips(item.orgUnits));
    row('Enables stages', chips(allStages.filter((st) => arr(st.capabilities).includes(id)).map((st) => st.id)));
  } else if (type === 'stage') {
    const v = ctx.idx.streamOf(id);
    row('Value stream', chips([v?.id]));
    row('Entrance', item.entrance); row('Exit', item.exit); row('Value item', item.valueItem);
    row('Capabilities', chips(item.capabilities));
    row('Stakeholders', chips(item.stakeholders));
  } else if (type === 'valueStream') {
    row('Trigger', item.trigger);
    row('Triggered by', chips([item.triggerStakeholder].filter(Boolean)));
    row('Value', item.valueProposition);
    row('Stages', chips(item.stages.map((st) => st.id)));
  } else if (type === 'orgUnit') {
    row('Kind', label('org', item.kind));
    row('Part of', item.parent ? chips([item.parent]) : null);
    row('Contains', chips(map.orgUnits.filter((u) => u.parent === id).map((u) => u.id)));
    row('Capabilities', chips(map.capabilities.filter((c) => arr(c.orgUnits).includes(id)).map((c) => c.id)));
    row('Takes part in', chips(allStages.filter((st) => arr(st.stakeholders).includes(id)).map((st) => st.id)));
    const rels = map.relationships.filter((r) => r.from === id || r.to === id);
    if (rels.length) {
      row('Works with', h('ul', { class: 'rels' }, rels.map((r) => h('li', {},
        r.from === id ? `${label('rel', r.kind)} ` : '', chip(ctx, r.from === id ? r.to : r.from),
        r.to === id ? ` ${label('rel', r.kind)} this unit` : '', r.label ? h('span', { class: 'muted' }, ` (${r.label})`) : null))));
    }
  } else if (type === 'relationship') {
    row('From', chips([item.from])); row('Kind', label('rel', item.kind)); row('To', chips([item.to])); row('Label', item.label);
  }
  const mention = arr(item.discussions).map((did) => map.discussions.find((x) => x.id === did)).filter(Boolean);
  row('Mentioned in', mention.length ? h('ul', { class: 'mentions' }, mention.map((x) => h('li', {}, h('button', { type: 'button', class: 'link', 'data-pick': x.id }, x.title || formatDate(x.startedAt))))) : null);
  const where = !ctx.disc ? '' : ctx.inside(id) ? 'Inside the boundary' : ctx.b.context.has(id) ? 'Context for this boundary' : 'Outside this boundary';
  const c = item.concern;
  return h('div', { class: 'det' },
    h('p', { class: 'eyebrow' }, TYPE_LABEL[type] || type),
    h('h3', { class: 'det-name' }, type === 'relationship' ? `${ctx.name(item.from)} → ${ctx.name(item.to)}` : (item.name || id)),
    h('div', { class: 'det-badges' },
      badge(item.status === 'inferred' ? 'Inferred' : 'Stated', item.status === 'inferred' ? 'b-inferred' : 'b-stated'),
      where ? badge(where, ctx.inside(id) ? 'b-in' : '') : null,
      c?.level && c.level !== 'none' ? h('span', { class: `badge b-heat heat-${c.level}` }, label('concern', c.level)) : null),
    c?.note && c.level !== 'none' ? h('p', { class: 'det-concern' }, c.note) : null,
    item.description ? h('p', { class: 'det-desc' }, item.description) : null,
    h('dl', { class: 'det-rows' }, rows),
    item.status === 'inferred' ? h('p', { class: 'muted small' }, 'Claude added this to make the sketch hang together; nobody said it in so many words.') : null,
    MAP_ONLY && source?.saveMap && type !== 'relationship' ? h('div', { class: 'el-actions' },
      h('button', { type: 'button', class: 'btn btn-ghost btn-small', 'data-el-act': 'rename', 'data-el-id': id }, 'Rename'),
      state.confirmRemove === id
        ? h('button', { type: 'button', class: 'btn btn-danger btn-small', 'data-el-act': 'remove-confirm', 'data-el-id': id }, 'Remove from the whole map')
        : h('button', { type: 'button', class: 'btn btn-ghost btn-small', 'data-el-act': 'remove', 'data-el-id': id }, 'Remove')) : null);
}

/**
 * Map-only: rename or remove an element by hand (between calls or during one). The change is made
 * by the main process on the newest copy of the map (sawApp.maps.edit), never from this window's copy.
 */
async function elementAction(kind, id) {
  const item = indexMap(state.map).get(id);
  const edit = window.sawApp?.maps?.edit;
  const mapId = library?.mapId();
  if (!item || !edit || !mapId) return;
  try {
    if (kind === 'rename') {
      const name = await library.askName({ title: 'Rename', value: item.name || '', ok: 'Rename' });
      if (!name) return;
      const r = await edit(mapId, { kind: 'rename-element', id, name });
      if (!r?.ok && !r?.unchanged) toast(r?.error || 'Couldn’t rename it.');
    } else if (kind === 'remove') {
      state.confirmRemove = id;
      setTimeout(() => { if (state.confirmRemove === id) { state.confirmRemove = null; render(); } }, 6000);
    } else if (kind === 'remove-confirm') {
      state.confirmRemove = null;
      const r = await edit(mapId, { kind: 'delete-element', id });
      if (r?.ok) {
        state.selected = null;
        toast(`“${item.name}” is off the map.`);
      } else toast(r?.unchanged ? 'Remove what belongs to it first.' : r?.error || 'Couldn’t remove it.');
    }
  } catch (err) {
    toast(`Couldn’t change the map: ${err?.message || err}`);
  }
  render();
}

// ---------- render ----------

const VIEWS = { streams: renderStreams, capabilities: renderCapabilities, organization: renderOrganization, crossmaps: renderCrossmaps, boundary: renderBoundary };

function scrollKey(el) {
  const k = el.dataset.scrollKey;
  return k === 'side' ? k : `${state.renderedTab}:${k}`;
}

function saveScroll() {
  if (!state.renderedTab) return;
  for (const el of document.querySelectorAll('[data-scroll-key]')) state.scroll.set(scrollKey(el), [el.scrollLeft, el.scrollTop]);
}

function restoreScroll() {
  for (const el of document.querySelectorAll('[data-scroll-key]')) {
    const v = state.scroll.get(scrollKey(el));
    if (v) { el.scrollLeft = v[0]; el.scrollTop = v[1]; }
  }
}

function render() {
  saveScroll();
  const active = document.activeElement;
  const focusId = active?.dataset?.id;
  const focusIn = active && $('side').contains(active) ? 'side' : active && $('view').contains(active) ? 'view' : null;

  const ctx = makeCtx();
  offDrawn = ctx.off ? ctx.off.title : '';
  if (state.selected && !ctx.idx.get(state.selected)) state.selected = null;
  renderHeader(ctx);

  for (const b of $('tabs').querySelectorAll('[role="tab"]')) {
    const on = b.dataset.tab === state.tab;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
  }
  const view = $('view');
  view.setAttribute('aria-labelledby', `tab-${state.tab}`);
  view.className = `view view-${state.tab}`;
  const built = VIEWS[state.tab](ctx);
  view.replaceChildren(built);
  state.renderedTab = state.tab;

  if (state.tab === 'organization' && built.querySelector?.('.org-svg')) {
    const key = `${ctx.disc?.id || ''}|${ctx.whole}`;
    if (!state.view || state.viewKey !== key) { state.viewKey = key; fitOrg(built); }
    else applyView(built.querySelector('.org-svg'));
  }
  // The side panel is redrawn, except its comments (collab.js), which are kept
  // as they are so nobody loses what they were typing.
  const side = $('side');
  const keep = collab.sideNode;
  for (const el of [...side.children]) if (el !== keep) el.remove();
  if (keep.parentNode !== side) side.append(keep);
  const parts = document.createDocumentFragment();
  parts.append(...renderSide(ctx));
  side.insertBefore(parts, keep);
  if (!MAP_ONLY) collab.showTarget(selectedTarget(ctx));
  restoreScroll();
  library?.afterRender(ctx);

  if (focusId && focusIn) {
    const again = $(focusIn).querySelector(`[data-id="${CSS.escape(focusId)}"]`);
    if (again) again.focus({ preventScroll: true });
  }
  call.renderNote();
  lastRenderAt = performance.now();
}

// Storage-driven renders: at most one per frame, and spaced out while the
// map streams in, so a burst of saves costs a few renders, not dozens.
let raf = 0;
let renderTimer = 0;
let lastRenderAt = 0;
function scheduleRender() {
  if (raf || renderTimer) return;
  const go = () => {
    renderTimer = 0;
    raf = requestAnimationFrame(() => { raf = 0; render(); });
  };
  const wait = MIN_RENDER_GAP_MS - (performance.now() - lastRenderAt);
  if (wait > 0) renderTimer = setTimeout(go, wait);
  else go();
}

// ---------- actions ----------

function select(id) {
  state.selected = id;
  render();
  panes.selected(id);
}

function pickDiscussion(id) {
  state.pinned = id && id !== state.live?.discussionId ? id : null;
  state.confirmDelete = null;
  state.selected = state.selected; // keep
  render();
}

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 4000);
}

async function saveText(filename, text, mime) {
  if (window.sawApp?.saveFile) {
    try {
      const r = await window.sawApp.saveFile(filename, text);
      if (r?.ok) toast(r.path ? `Saved to ${r.path}` : 'Saved');
      else if (r && r.error) toast(`Could not save: ${r.error}`);
    } catch (err) {
      toast(`Could not save: ${err?.message || err}`);
    }
    return;
  }
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = h('a', { href: url, download: filename, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function deleteDiscussion(id) {
  if (library) {
    // Map-only: made by the main process on the newest copy of the map.
    state.confirmDelete = null;
    const r = await window.sawApp.maps.edit(library.mapId(), { kind: 'delete-session', id }).catch((e) => ({ ok: false, error: e?.message || String(e) }));
    if (r?.ok) {
      if (state.pinned === id) state.pinned = null;
      toast('Session deleted');
    } else toast(`Could not delete: ${r?.error || 'unknown error'}`);
    render();
    return;
  }
  const next = removeDiscussion(state.map, id);
  state.confirmDelete = null;
  if (state.pinned === id) state.pinned = null;
  try {
    if (!source?.saveMap) throw new Error('this map is read-only');
    await source.saveMap(next);
    state.map = normalizeMap(next);
    toast('Discussion deleted');
  } catch (err) {
    toast(`Could not delete: ${err?.message || err}`);
  }
  render();
}

function installEvents() {
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!(t instanceof Element)) return;
    if (t.closest('.side-comments, dialog')) return; // collab.js handles its own
    const zoom = t.closest('[data-zoom]');
    if (zoom) {
      if (zoom.dataset.zoom === 'fit') fitOrg(document.querySelector('.org'));
      else zoomOrg(zoom.dataset.zoom === 'in' ? 1.25 : 0.8);
      return;
    }
    const pick = t.closest('[data-pick]');
    if (pick) { if (library) library.pickSession(pick.dataset.pick); else pickDiscussion(pick.dataset.pick); return; }
    const elAct = t.closest('[data-el-act]');
    if (elAct && library) { elementAction(elAct.dataset.elAct, elAct.dataset.elId); return; }
    const fix = t.closest('#view [data-settings]'); // an empty view's way to Settings (see emptyYet)
    if (fix) { openSettings(fix.dataset.settings); return; }
    const del = t.closest('[data-delete]');
    if (del) { state.confirmDelete = del.dataset.delete; render(); return; }
    const delOk = t.closest('[data-delete-confirm]');
    if (delOk) { deleteDiscussion(delOk.dataset.deleteConfirm); return; }
    if (t.closest('[data-delete-cancel]')) { state.confirmDelete = null; render(); return; }
    const el = t.closest('[data-id]');
    if (el && (($('view').contains(el)) || $('side').contains(el))) {
      if (suppressClick) return;
      select(el.dataset.id);
    }
  });
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    const typing = t instanceof Element && t.closest('dialog, textarea, input, select');
    if (e.key === 'Escape' && state.selected && !typing) { state.selected = null; render(); return; }
    if ((e.key === 'Enter' || e.key === ' ') && t instanceof Element && t.dataset?.id && t.tagName !== 'BUTTON') {
      e.preventDefault();
      select(t.dataset.id);
    }
    if (t instanceof Element && t.closest('.org') && !t.closest('button')) {
      const step = 40;
      const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (moves[e.key] && state.view && !t.dataset?.id) {
        e.preventDefault();
        state.view = { ...state.view, x: state.view.x + moves[e.key][0], y: state.view.y + moves[e.key][1] };
        applyView(document.querySelector('.org-svg'));
      }
      if (e.key === '+' || e.key === '=') zoomOrg(1.25);
      if (e.key === '-') zoomOrg(0.8);
    }
  });

  const tabs = [...$('tabs').querySelectorAll('[role="tab"]')];
  $('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[role="tab"]');
    if (b) setTab(b.dataset.tab);
  });
  $('tabs').addEventListener('keydown', (e) => {
    const i = tabs.findIndex((b) => b.dataset.tab === state.tab);
    let j = null;
    if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
    if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
    if (e.key === 'Home') j = 0;
    if (e.key === 'End') j = tabs.length - 1;
    if (j === null) return;
    e.preventDefault();
    setTab(tabs[j].dataset.tab);
    tabs[j].focus();
  });

  $('discussion').addEventListener('change', (e) => (library ? library.pickSession(e.target.value || null) : pickDiscussion(e.target.value || null)));
  $('scope').addEventListener('click', (e) => {
    const b = e.target.closest('[data-scope]');
    if (!b || b.disabled) return;
    state.scope = b.dataset.scope;
    try { localStorage.setItem('sawMapScope', state.scope); } catch { /* private mode */ }
    render();
  });
  $('scope').addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    state.scope = state.scope === 'inside' ? 'whole' : 'inside';
    render();
    $('scope').querySelector(`[data-scope="${state.scope}"]`).focus();
  });
  $('exportMd').addEventListener('click', () => {
    const ctx = makeCtx();
    const id = ctx.whole ? null : ctx.disc.id;
    saveText(exportFilename(state.map, id, 'md'), mapToMarkdown(state.map, id), 'text/markdown');
  });
  $('exportJson').addEventListener('click', () => {
    if (library) {
      const name = library.title();
      const d = new Date();
      const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const file = `${name.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'map'} ${ymd}.json`;
      saveText(file, `${JSON.stringify({ version: 1, kind: 'smile-and-wave-map', name, exportedAt: Date.now(), map: state.map }, null, 2)}\n`, 'application/json');
      return;
    }
    saveText(exportFilename(state.map, null, 'json'), mapToJson(state.map), 'application/json');
  });
  installOrgPointer($('view'));
  call.install();
  collab.install();
  panes.install();
  window.addEventListener('resize', () => {
    if (state.tab === 'organization' && state.view) applyView(document.querySelector('.org-svg') || document.createElementNS(SVG_NS, 'svg'));
  });
  setInterval(renderLive, 5000);
}

// ---------- phone width: one pane at a time ----------
// Below PHONE_MAX (map.css draws the same line) the call, the map and the
// details take turns, picked in the bar at the bottom (#panes). The call's
// own tabs pick Notes, Transcript or Comments; the bar mirrors their counts
// and dots. body[data-pane] says which pane shows: call, map or side.

const PHONE_MAX = 640;
const panes = (() => {
  const CALL = ['notes', 'transcript', 'comments'];
  const phone = () => window.matchMedia(`(max-width: ${PHONE_MAX}px)`).matches;
  const bar = () => $('panes');
  let pane = 'call';

  function sync() {
    const callTab = $('callTabs').querySelector('[aria-selected="true"]')?.dataset.calltab;
    for (const b of bar().querySelectorAll('[data-pane]')) {
      const id = b.dataset.pane;
      const on = CALL.includes(id) ? pane === 'call' && callTab === id : pane === id;
      b.setAttribute('aria-pressed', String(on));
      const tab = $(`calltab-${id}`);
      const count = b.querySelector('.pane-count');
      if (count) count.textContent = tab?.querySelector('.tab-count')?.textContent || '';
      const dot = b.querySelector('.pane-dot');
      if (dot && tab) dot.hidden = on || !!tab.querySelector('.tab-dot')?.hidden;
      else if (dot && on) dot.hidden = true;
    }
  }

  function show(next) {
    const was = pane;
    pane = next;
    document.body.dataset.pane = next;
    sync();
    // The organization map measures its box: let it fit the pane it now has.
    if (next === 'map' && was !== 'map') window.dispatchEvent(new Event('resize'));
  }

  function go(id) {
    if (CALL.includes(id)) {
      if ($('call').hidden) $('toggleCall').click();
      $(`calltab-${id}`)?.click();
      show('call');
    } else {
      show(id);
    }
  }

  function install() {
    bar().addEventListener('click', (e) => {
      const b = e.target.closest('[data-pane]');
      if (b) go(b.dataset.pane);
    });
    new MutationObserver(sync).observe($('callTabs'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['aria-selected', 'hidden'] });
    // From the call (a comment's element, “Show its map”) to the map.
    document.addEventListener('click', (e) => {
      if (!phone() || !(e.target instanceof Element)) return;
      if (e.target.closest('#call [data-pick], #call .c-target[data-select]')) show('map');
    });
    show($('call').hidden ? 'map' : 'call');
  }

  /** An element was picked on the map: the Details button says there is something to see. */
  function selected(id) {
    const dot = bar()?.querySelector('[data-pane="side"] .pane-dot');
    if (dot) dot.hidden = !id || pane === 'side';
  }

  return { install, selected, show };
})();

function setTab(tab) {
  if (!VIEWS[tab] || tab === state.tab) return;
  saveScroll();
  state.tab = tab;
  try { localStorage.setItem('sawMapTab', tab); } catch { /* private mode */ }
  render();
}

// ---------- source ----------

let source = null;

// Shows a source's map, live state and call; the first snapshot draws at once.
function applySnapshot(u, { initial = false } = {}) {
  let dirty = false;
  if ('map' in u) { state.map = normalizeMap(u.map); dirty = true; }
  if ('live' in u) { state.live = u.live || null; dirty = true; }
  if (initial) {
    state.loaded = true;
    call.load(u);
    render();
  } else {
    // The call column redraws itself; the map does not re-render for it.
    call.update(u);
    if (dirty) scheduleRender();
  }
  // This device's own call decides which Google Doc comments and team notes come from.
  if ('callView' in u && source?.kind === 'local') collab.setCallView(call.view);
  if ('map' in u && !MAP_ONLY) collab.mapChanged();
  if ('live' in u || 'callView' in u || initial) paintAsk();
}

// "Ask the map": what people type to the live map (see ask-bar.js).
let askBar = null;
function paintAsk() {
  askBar ||= createAskBar({ send: (text) => (library ? library.ask(text) : collab.ask(text)), always: Boolean(library) });
  askBar.update({ live: state.live, callView: call.view, following: collab.following });
}

/** Switch what the workspace shows (collab.js picks it with callSource()). */
async function connect(next) {
  source?.stop();
  source = next;
  state.loaded = false;
  state.pinned = null;
  state.confirmDelete = null;
  await next.start((u, info) => {
    if (source === next) applySnapshot(u, info);
  });
}

// Whether this device's own map is switched on and has its Claude key: read
// once and kept in step, for what an own call that isn't being mapped says
// (mapOff). Only those two answers are kept, never the key.
async function watchMapSetting() {
  const storage = globalThis.chrome?.storage;
  if (!storage?.local) return;
  let changed = false;
  const take = (stored) => {
    const saved = normalizeSettings(stored);
    mapOwn = { on: Boolean(saved.enterpriseMap), keyed: Boolean(saved.anthropicApiKey) };
    renderLive(); // draws the views again too when what they say has changed
  };
  try {
    storage.onChanged?.addListener((changes, area) => {
      if (area !== 'local' || !changes[SETTINGS_KEY]) return;
      changed = true;
      take(changes[SETTINGS_KEY].newValue);
    });
    const got = await storage.local.get(SETTINGS_KEY);
    if (!changed) take(got?.[SETTINGS_KEY]);
  } catch { /* unread: the views say what they can without it */ }
}

async function load() {
  try {
    const t = localStorage.getItem('sawMapTab');
    if (VIEWS[t]) state.tab = t;
    const sc = localStorage.getItem('sawMapScope');
    if (sc === 'whole' || sc === 'inside') state.scope = sc;
  } catch { /* private mode */ }
  installEvents();
  watchMapSetting();
  if (library) await library.start(); // the maps, not the shared call
  else await collab.start();
}

load();
