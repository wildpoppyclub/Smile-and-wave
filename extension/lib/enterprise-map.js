// The enterprise map: a live business architecture sketch of the enterprise
// (or enterprises) people talk about on calls, in the business architecture
// terms of the TOGAF Standard: value streams and their stages, business
// capabilities in levels, an organization map of units and outside parties,
// and how they map onto each other.
//
// Every call is a discussion with its own boundary (what it was really about,
// what it only touched, what to ask next) inside a map that keeps growing
// across calls. Pure data and text, no I/O: the desktop app, the extension and
// the tests share it. See docs/enterprise-map.md.

export const MAP_KEY = 'enterpriseMap';
export const MAP_LIVE_KEY = 'enterpriseMapLive';
// chrome.storage.session: requests to the live map ("Ask the map"), for whoever runs it: [{ id, who, text, at, discussionId }]
export const MAP_ASKS_KEY = 'enterpriseMapAsks';
export const MAP_VERSION = 1;

export const ORG_KINDS = ['business_unit', 'team', 'role', 'customer', 'partner', 'supplier', 'regulator', 'other_external'];
export const EXTERNAL_KINDS = new Set(['customer', 'partner', 'supplier', 'regulator', 'other_external']);
export const REL_KINDS = ['serves', 'supplies', 'partners_with', 'regulates', 'oversees', 'reports_to', 'hands_off_to', 'collaborates_with'];
export const TIERS = ['strategic', 'core', 'supporting'];
export const CONCERNS = ['none', 'low', 'medium', 'high'];
export const DEPTHS = ['level_1', 'level_2', 'level_3'];
export const HORIZONS = ['current', 'target', 'both', 'unclear'];

export const LABELS = {
  org: {
    business_unit: 'Business unit', team: 'Team', role: 'Role', customer: 'Customer', partner: 'Partner',
    supplier: 'Supplier', regulator: 'Regulator', other_external: 'Outside party',
  },
  rel: {
    serves: 'serves', supplies: 'supplies', partners_with: 'partners with', regulates: 'regulates',
    oversees: 'oversees', reports_to: 'reports to', hands_off_to: 'hands off to', collaborates_with: 'works with',
  },
  tier: { strategic: 'Strategic', core: 'Core', supporting: 'Supporting' },
  depth: { level_1: 'Level 1, broad areas', level_2: 'Level 2', level_3: 'Level 3, detail' },
  horizon: { current: 'How things are now', target: 'How things should be', both: 'Now and target', unclear: 'Not said yet' },
  concern: { none: '', low: 'Minor concern', medium: 'Concern', high: 'Major concern' },
};

const MAX = {
  enterprises: 60, orgUnits: 500, relationships: 1000, capabilities: 1000, valueStreams: 200, stages: 20,
  discussions: 300, questions: 6, outside: 30, refs: 30, discussionsPerElement: 60,
};
const PREFIX = { enterprise: 'ent', orgUnit: 'org', capability: 'cap', valueStream: 'vs', stage: 'stg' };
const COLLECTION = { enterprise: 'enterprises', orgUnit: 'orgUnits', capability: 'capabilities', valueStream: 'valueStreams' };

// ---------------------------------------------------------------------------
// Small helpers

/** One line of plain text: no control characters (bidi ones included) or angle brackets, trimmed and capped. */
export function clean(v, max = 300) {
  return String(v ?? '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

/** A name reduced to what matters for spotting duplicates. */
export function normName(v) {
  return clean(v, 200)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^(the|a|an) /, '');
}

function slug(v) {
  return normName(v).replace(/ /g, '-').slice(0, 48).replace(/-+$/, '');
}

function cleanId(v) {
  return String(v ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
}

function oneOf(list, v, fallback) {
  return list.includes(v) ? v : fallback;
}

function uniq(list) {
  return [...new Set(list)];
}

function arr(v, n = 200) {
  return Array.isArray(v) ? v.slice(0, n) : [];
}

// ---------------------------------------------------------------------------
// The map

export function emptyMap(now = Date.now()) {
  return { version: MAP_VERSION, createdAt: now, updatedAt: now, enterprises: [], orgUnits: [], relationships: [], capabilities: [], valueStreams: [], discussions: [] };
}

function emptyBoundary() {
  return { scope: '', enterprises: [], inside: [], outside: [], depth: 'level_1', horizon: 'unclear' };
}

function concernOf(c) {
  return { level: oneOf(CONCERNS, c?.level, 'none'), note: clean(c?.note, 200) };
}

const strings = (v) => arr(v, 300).filter((x) => typeof x === 'string' && x);

// What an element shows when the call it is shared from did not say it: other
// calls' descriptions, concerns and links stay private (see discussionShare).
const PRIVATE_FIELDS = {
  enterprise: { description: '' },
  orgUnit: { description: '', kind: 'business_unit', parent: '' },
  capability: { description: '', concern: { level: 'none', note: '' }, level: 1, tier: 'core', parent: '', orgUnits: [] },
  valueStream: { trigger: '', valueProposition: '', triggerStakeholder: '' },
  stage: { description: '', entrance: '', exit: '', valueItem: '', concern: { level: 'none', note: '' }, stakeholders: [], capabilities: [] },
  relationship: { label: '' },
};
const BY_KEYS = new Set(Object.values(PRIVATE_FIELDS).flatMap((f) => Object.keys(f)));

// Which discussion last set each of those fields.
function byOf(v) {
  const out = {};
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) if (BY_KEYS.has(k) && typeof x === 'string' && x) out[k] = x.slice(0, 200);
  }
  return out;
}

/** A stored value made safe to use: an empty map if it is missing or broken. */
export function normalizeMap(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== MAP_VERSION) return emptyMap();
  const m = emptyMap(Number(raw.createdAt) || Date.now());
  m.updatedAt = Number(raw.updatedAt) || m.createdAt;
  const ok = (x) => x && typeof x === 'object' && typeof x.id === 'string' && x.id;
  const base = (x) => ({
    discussions: strings(x.discussions),
    firstSeen: Number(x.firstSeen) || 0,
    lastSeen: Number(x.lastSeen) || 0,
    by: byOf(x.by),
  });
  m.enterprises = arr(raw.enterprises, MAX.enterprises).filter(ok).map((e) => ({ id: e.id, name: clean(e.name, 90) || e.id, description: clean(e.description), ...base(e) }));
  m.orgUnits = arr(raw.orgUnits, MAX.orgUnits).filter(ok).map((o) => ({
    id: o.id, name: clean(o.name, 90) || o.id, enterprise: String(o.enterprise || ''), kind: oneOf(ORG_KINDS, o.kind, 'business_unit'),
    parent: String(o.parent || ''), description: clean(o.description), status: o.status === 'inferred' ? 'inferred' : 'stated', ...base(o),
  }));
  m.relationships = arr(raw.relationships, MAX.relationships).filter(ok).map((r) => ({
    id: r.id, from: String(r.from || ''), to: String(r.to || ''), kind: oneOf(REL_KINDS, r.kind, 'collaborates_with'), label: clean(r.label, 120), ...base(r),
  }));
  m.capabilities = arr(raw.capabilities, MAX.capabilities).filter(ok).map((c) => ({
    id: c.id, name: clean(c.name, 90) || c.id, enterprise: String(c.enterprise || ''), level: [1, 2, 3].includes(c.level) ? c.level : 1,
    parent: String(c.parent || ''), tier: oneOf(TIERS, c.tier, 'core'), description: clean(c.description), orgUnits: strings(c.orgUnits),
    concern: concernOf(c.concern), status: c.status === 'inferred' ? 'inferred' : 'stated', ...base(c),
  }));
  m.valueStreams = arr(raw.valueStreams, MAX.valueStreams).filter(ok).map((v) => ({
    id: v.id, name: clean(v.name, 90) || v.id, enterprise: String(v.enterprise || ''), trigger: clean(v.trigger, 200),
    triggerStakeholder: String(v.triggerStakeholder || ''), valueProposition: clean(v.valueProposition, 200),
    status: v.status === 'inferred' ? 'inferred' : 'stated', ...base(v),
    stages: arr(v.stages, MAX.stages).filter(ok).map((s) => ({
      id: s.id, name: clean(s.name, 90) || s.id, description: clean(s.description), entrance: clean(s.entrance, 200), exit: clean(s.exit, 200),
      valueItem: clean(s.valueItem, 200), stakeholders: strings(s.stakeholders), capabilities: strings(s.capabilities),
      concern: concernOf(s.concern), status: s.status === 'inferred' ? 'inferred' : 'stated', ...base(s),
    })),
  }));
  m.discussions = arr(raw.discussions, MAX.discussions).filter(ok).map((d) => {
    const b = d.boundary || {};
    return {
      id: d.id, title: clean(d.title, 120), host: clean(d.host, 120), startedAt: Number(d.startedAt) || 0, endedAt: Number(d.endedAt) || 0,
      updatedAt: Number(d.updatedAt) || 0, updates: Number(d.updates) || 0, lines: Number(d.lines) || 0,
      boundary: {
        scope: clean(b.scope), enterprises: strings(b.enterprises), inside: strings(b.inside),
        outside: arr(b.outside, MAX.outside).filter((o) => o && typeof o === 'object').map((o) => ({ id: String(o.id || ''), name: clean(o.name, 90), reason: clean(o.reason, 160) })),
        depth: oneOf(DEPTHS, b.depth, 'level_1'), horizon: oneOf(HORIZONS, b.horizon, 'unclear'),
      },
      questions: strings(d.questions).map((q) => clean(q, 200)).filter(Boolean).slice(0, MAX.questions),
    };
  });
  return m;
}

/** Look-ups by id across every kind of element. */
export function indexMap(map) {
  const byId = new Map();
  const put = (type, item, stream = null) => byId.set(item.id, { type, item, stream });
  for (const e of map.enterprises) put('enterprise', e);
  for (const o of map.orgUnits) put('orgUnit', o);
  for (const c of map.capabilities) put('capability', c);
  for (const v of map.valueStreams) {
    put('valueStream', v);
    for (const s of v.stages) put('stage', s, v);
  }
  for (const r of map.relationships) put('relationship', r);
  return {
    byId,
    put,
    get: (id) => byId.get(id)?.item || null,
    type: (id) => byId.get(id)?.type || '',
    streamOf: (id) => byId.get(id)?.stream || null,
  };
}

function findByName(map, type, name, enterprise) {
  const key = normName(name);
  if (!key || !COLLECTION[type]) return null;
  return map[COLLECTION[type]].find((x) => normName(x.name) === key && (type === 'enterprise' || !enterprise || x.enterprise === enterprise)) || null;
}

function uniqueId(idx, id) {
  let out = id;
  for (let n = 2; idx.byId.has(out); n += 1) out = `${id.slice(0, 58)}-${n}`;
  return out;
}

function wantedId(type, rawId, name) {
  const p = PREFIX[type];
  let id = cleanId(rawId);
  if (!id) id = slug(name);
  if (!id.startsWith(`${p}-`)) id = `${p}-${id}`;
  return id.slice(0, 64).replace(/-+$/, '');
}

function wouldCycle(byId, id, parentId) {
  const seen = new Set();
  for (let cur = parentId; cur; cur = byId.get(cur)?.parent || '') {
    if (cur === id || seen.has(cur)) return true;
    seen.add(cur);
  }
  return false;
}

// The heat on a capability or stage. "none" with no reason keeps what is stored
// (a reply that just repeats an element); "none" with a reason clears it.
function concernFrom(raw, prev) {
  const level = raw?.concern_level;
  if (!CONCERNS.includes(level)) return prev;
  const note = clean(raw.concern_note, 200);
  if (level === 'none') return note || prev.level === 'none' ? { level: 'none', note: '' } : prev;
  return { level, note: note || (prev.level !== 'none' ? prev.note : '') };
}

function findAnyByName(map, name) {
  for (const type of ['valueStream', 'capability', 'orgUnit']) {
    const hit = findByName(map, type, name);
    if (hit) return hit;
  }
  for (const v of map.valueStreams) {
    const stage = v.stages.find((x) => normName(x.name) === normName(name));
    if (stage) return stage;
  }
  return null;
}

function discussionRecord(id, at) {
  return { id, title: '', host: '', startedAt: at, endedAt: 0, updatedAt: at, updates: 0, lines: 0, boundary: emptyBoundary(), questions: [] };
}

function ensureDiscussion(m, id, at) {
  let d = m.discussions.find((x) => x.id === id);
  if (!d) {
    d = discussionRecord(id, at);
    m.discussions.push(d);
    if (m.discussions.length > MAX.discussions) m.discussions.splice(0, m.discussions.length - MAX.discussions);
  }
  return d;
}

export function startDiscussion(map, { id, title = '', host = '', startedAt = Date.now() }) {
  const m = structuredClone(normalizeMap(map));
  const d = ensureDiscussion(m, id, startedAt);
  d.title = clean(title, 120) || d.title;
  d.host = clean(host, 120) || d.host;
  d.startedAt = startedAt;
  d.endedAt = 0;
  // A new version of the map: a reply streaming in for another session sees the change and merges into it.
  m.updatedAt = Math.max(Date.now(), (m.updatedAt || 0) + 1);
  return m;
}

export function endDiscussion(map, id, at = Date.now()) {
  const m = structuredClone(normalizeMap(map));
  const d = m.discussions.find((x) => x.id === id);
  if (d) d.endedAt = at;
  m.updatedAt = Math.max(Date.now(), (m.updatedAt || 0) + 1);
  return m;
}

// ---------------------------------------------------------------------------
// Edits by hand (Smile & Wave Map): rename or remove an element, rename a
// discussion (a session). Each returns a new map, or null when nothing changed.

export function renameElement(map, id, name, at = Date.now()) {
  const m = structuredClone(normalizeMap(map));
  const item = indexMap(m).get(id);
  const n = clean(name, 90);
  if (!item || !n || item.name === n) return null;
  item.name = n;
  m.updatedAt = at;
  return m;
}

/** Off the whole map (every session); an enterprise only once nothing belongs to it. */
export function deleteElement(map, id, at = Date.now()) {
  const m = structuredClone(normalizeMap(map));
  const idx = indexMap(m);
  if (!removeElement(m, idx, id)) return null;
  tidy(m);
  m.updatedAt = at;
  return m;
}

export function renameDiscussion(map, id, title, at = Date.now()) {
  const m = structuredClone(normalizeMap(map));
  const d = m.discussions.find((x) => x.id === id);
  const t = clean(title, 120);
  if (!d || !t) return null;
  d.title = t;
  m.updatedAt = at;
  return m;
}

/** Fix references to things that are gone, levels and tiers after a change. */
function tidy(m) {
  const idx = indexMap(m);
  const is = (id, type) => idx.type(id) === type;
  for (const o of m.orgUnits) {
    if (!is(o.enterprise, 'enterprise')) o.enterprise = m.enterprises[0]?.id || '';
    if (o.parent && !is(o.parent, 'orgUnit')) o.parent = '';
  }
  for (const c of m.capabilities) {
    if (!is(c.enterprise, 'enterprise')) c.enterprise = m.enterprises[0]?.id || '';
    if (c.parent && !is(c.parent, 'capability')) c.parent = '';
    c.orgUnits = c.orgUnits.filter((id) => is(id, 'orgUnit'));
  }
  for (const v of m.valueStreams) {
    if (!is(v.enterprise, 'enterprise')) v.enterprise = m.enterprises[0]?.id || '';
    if (v.triggerStakeholder && !is(v.triggerStakeholder, 'orgUnit')) v.triggerStakeholder = '';
    for (const s of v.stages) {
      s.stakeholders = s.stakeholders.filter((id) => is(id, 'orgUnit'));
      s.capabilities = s.capabilities.filter((id) => is(id, 'capability'));
    }
  }
  m.relationships = m.relationships.filter((r) => is(r.from, 'orgUnit') && is(r.to, 'orgUnit') && r.from !== r.to);
  for (const d of m.discussions) {
    d.boundary.inside = d.boundary.inside.filter((id) => idx.byId.has(id) && !is(id, 'relationship'));
    d.boundary.enterprises = d.boundary.enterprises.filter((id) => is(id, 'enterprise'));
    for (const o of d.boundary.outside) if (o.id && !idx.byId.has(o.id)) o.id = '';
  }
  // Levels follow the parents (1, 2, 3); children share their level 1 root's tier.
  const caps = new Map(m.capabilities.map((c) => [c.id, c]));
  const memo = new Map();
  const place = (c, seen = new Set()) => {
    if (memo.has(c.id)) return memo.get(c.id);
    const p = c.parent && !seen.has(c.id) ? caps.get(c.parent) : null;
    seen.add(c.id);
    const r = p ? place(p, seen) : null;
    const out = r ? { level: Math.min(3, r.level + 1), tier: r.tier } : { level: Math.min(3, Math.max(1, c.level || 1)), tier: c.tier };
    memo.set(c.id, out);
    return out;
  };
  for (const c of m.capabilities) Object.assign(c, place(c));
  return m;
}

function removeElement(m, idx, id) {
  const hit = idx.byId.get(id);
  if (!hit) return false;
  switch (hit.type) {
    case 'enterprise': {
      // Only an enterprise nothing belongs to any more.
      if ([m.orgUnits, m.capabilities, m.valueStreams].some((c) => c.some((x) => x.enterprise === id))) return false;
      m.enterprises = m.enterprises.filter((x) => x.id !== id);
      break;
    }
    case 'orgUnit':
      for (const o of m.orgUnits) if (o.parent === id) o.parent = hit.item.parent || '';
      m.orgUnits = m.orgUnits.filter((x) => x.id !== id);
      break;
    case 'capability':
      for (const c of m.capabilities) if (c.parent === id) c.parent = hit.item.parent || '';
      m.capabilities = m.capabilities.filter((x) => x.id !== id);
      break;
    case 'valueStream':
      m.valueStreams = m.valueStreams.filter((x) => x.id !== id);
      for (const s of hit.item.stages) idx.byId.delete(s.id);
      break;
    case 'stage':
      hit.stream.stages = hit.stream.stages.filter((s) => s.id !== id);
      break;
    case 'relationship':
      m.relationships = m.relationships.filter((x) => x.id !== id);
      break;
    default:
      return false;
  }
  idx.byId.delete(id);
  return true;
}

// ---------------------------------------------------------------------------
// Merging one reply from Claude (see enterprise-mapper.js for its schema)

/**
 * @returns {{ map: object, changes: { added: string[], touched: string[], removed: string[] } }}
 */
export function applyUpdate(map, update, { discussionId, at = Date.now() } = {}) {
  const m = structuredClone(normalizeMap(map));
  const u = update && typeof update === 'object' ? update : {};
  const d = ensureDiscussion(m, discussionId || `d-${at}`, at);
  const idx = indexMap(m);
  const alias = new Map(); // ids as Claude wrote them -> ids on the map
  const touched = new Set();
  const added = new Set();
  const removed = new Set();
  const pending = [];

  const remember = (rawId, id) => {
    const k = cleanId(rawId);
    if (k) alias.set(k, id);
    alias.set(id, id);
  };
  const refOf = (type, v) => {
    const k = cleanId(v);
    if (!k) return '';
    for (const cand of [alias.get(k), k, `${PREFIX[type]}-${k}`]) if (cand && idx.type(cand) === type) return cand;
    return findByName(m, type, v)?.id || '';
  };
  // The stored name of an element a reply names only by its id.
  const storedName = (type, rawId) => {
    const k = cleanId(rawId);
    if (!k) return '';
    for (const cand of [alias.get(k), k, `${PREFIX[type]}-${k}`]) {
      const hit = cand ? idx.byId.get(cand) : null;
      if (hit && hit.type === type) return hit.item.name;
    }
    return '';
  };
  const refAny = (v) => {
    const k = cleanId(v);
    if (!k) return '';
    const id = alias.get(k) || k;
    return idx.byId.has(id) && idx.type(id) !== 'relationship' ? id : '';
  };
  // Existing element (same id, or same name in the same enterprise), or a fresh id.
  const resolve = (type, rawId, name, enterprise) => {
    const id = wantedId(type, rawId, name);
    const hit = idx.byId.get(id);
    if (hit && hit.type === type) return { id, existing: hit.item };
    const twin = findByName(m, type, name, enterprise);
    if (twin) return { id: twin.id, existing: twin };
    return { id: hit ? uniqueId(idx, id) : id, existing: null };
  };
  const statusOf = (v, prev) => {
    if (v !== 'stated' && v !== 'inferred') return prev || 'stated';
    return prev === 'stated' ? 'stated' : v;
  };
  // Provenance: this discussion set `key` on `item` (see discussionShare).
  const mark = (item, key) => {
    if (!item.by || typeof item.by !== 'object') item.by = {};
    item.by[key] = d.id;
  };
  const setText = (item, key, v, max = 300) => {
    const t = clean(v, max);
    if (t) {
      item[key] = t;
      mark(item, key);
    }
  };
  const setConcern = (item, raw) => {
    const next = concernFrom(raw, item.concern);
    if (next !== item.concern) mark(item, 'concern');
    item.concern = next;
  };

  // Enterprises first: everything else belongs to one.
  for (const raw of arr(u.enterprises, 20)) {
    const name = clean(raw?.name, 90) || storedName('enterprise', raw?.id);
    if (!name) continue;
    const { id, existing } = resolve('enterprise', raw.id, name);
    if (!existing && m.enterprises.length >= MAX.enterprises) continue;
    const e = existing || { id, name, description: '', discussions: [], firstSeen: at, lastSeen: at };
    if (!existing) {
      m.enterprises.push(e);
      idx.put('enterprise', e);
      added.add(id);
    }
    e.name = name;
    setText(e, 'description', raw.description);
    remember(raw.id, id);
    touched.add(id);
  }
  const boundaryEnterprises = arr(u.boundary?.enterprises, 10).map((x) => refOf('enterprise', x)).filter(Boolean);
  let fallback = '';
  const defaultEnterprise = () => {
    if (fallback) return fallback;
    const recent = [...m.enterprises].sort((a, b) => b.lastSeen - a.lastSeen)[0];
    fallback = boundaryEnterprises[0] || d.boundary.enterprises.find((id) => idx.type(id) === 'enterprise') || [...touched].find((id) => idx.type(id) === 'enterprise') || recent?.id || '';
    if (!fallback) {
      const e = { id: 'ent-main', name: 'The enterprise', description: '', discussions: [], firstSeen: at, lastSeen: at };
      m.enterprises.push(e);
      idx.put('enterprise', e);
      added.add(e.id);
      touched.add(e.id);
      fallback = e.id;
    }
    return fallback;
  };
  // An element keeps its enterprise unless the reply names another one.
  const placed = (type, raw, name) => {
    const given = refOf('enterprise', raw.enterprise);
    const { id, existing } = resolve(type, raw.id, name, given || defaultEnterprise());
    return { id, existing, enterprise: given || existing?.enterprise || defaultEnterprise() };
  };

  for (const raw of arr(u.org_units, 60)) {
    const name = clean(raw?.name, 90) || storedName('orgUnit', raw?.id);
    if (!name) continue;
    const { id, existing, enterprise } = placed('orgUnit', raw, name);
    if (!existing && m.orgUnits.length >= MAX.orgUnits) continue;
    const o = existing || { id, name, enterprise, kind: 'business_unit', parent: '', description: '', status: 'stated', discussions: [], firstSeen: at, lastSeen: at };
    if (!existing) {
      m.orgUnits.push(o);
      idx.put('orgUnit', o);
      added.add(id);
    }
    o.name = name;
    o.enterprise = enterprise;
    if (ORG_KINDS.includes(raw.kind)) {
      o.kind = raw.kind;
      mark(o, 'kind');
    }
    setText(o, 'description', raw.description);
    o.status = statusOf(raw.status, existing?.status);
    remember(raw.id, id);
    touched.add(id);
    pending.push(['orgParent', o, raw.parent]);
  }

  for (const raw of arr(u.capabilities, 80)) {
    const name = clean(raw?.name, 90) || storedName('capability', raw?.id);
    if (!name) continue;
    const { id, existing, enterprise } = placed('capability', raw, name);
    if (!existing && m.capabilities.length >= MAX.capabilities) continue;
    const c = existing || {
      id, name, enterprise, level: 1, parent: '', tier: 'core', description: '', orgUnits: [],
      concern: { level: 'none', note: '' }, status: 'stated', discussions: [], firstSeen: at, lastSeen: at,
    };
    if (!existing) {
      m.capabilities.push(c);
      idx.put('capability', c);
      added.add(id);
    }
    c.name = name;
    c.enterprise = enterprise;
    if ([1, 2, 3].includes(Number(raw.level))) {
      c.level = Number(raw.level);
      mark(c, 'level');
    }
    if (TIERS.includes(raw.tier)) {
      c.tier = raw.tier;
      mark(c, 'tier');
    }
    setText(c, 'description', raw.description);
    setConcern(c, raw);
    c.status = statusOf(raw.status, existing?.status);
    remember(raw.id, id);
    touched.add(id);
    pending.push(['capParent', c, raw.parent], ['capUnits', c, raw.org_units]);
  }

  for (const raw of arr(u.value_streams, 20)) {
    const name = clean(raw?.name, 90) || storedName('valueStream', raw?.id);
    if (!name) continue;
    const { id, existing, enterprise } = placed('valueStream', raw, name);
    if (!existing && m.valueStreams.length >= MAX.valueStreams) continue;
    const v = existing || {
      id, name, enterprise, trigger: '', triggerStakeholder: '', valueProposition: '', stages: [],
      status: 'stated', discussions: [], firstSeen: at, lastSeen: at,
    };
    if (!existing) {
      m.valueStreams.push(v);
      idx.put('valueStream', v);
      added.add(id);
    }
    v.name = name;
    v.enterprise = enterprise;
    setText(v, 'trigger', raw.trigger, 200);
    setText(v, 'valueProposition', raw.value_proposition, 200);
    v.status = statusOf(raw.status, existing?.status);
    remember(raw.id, id);
    touched.add(id);
    pending.push(['trigger', v, raw.trigger_stakeholder]);
    // Stages, when sent, are the stream's full list in order.
    const next = [];
    for (const rs of arr(raw.stages, MAX.stages)) {
      const sname = clean(rs?.name, 90) || (rs?.id ? v.stages.find((x) => x.id === wantedId('stage', rs.id, ''))?.name : '') || '';
      if (!sname) continue;
      let sid = wantedId('stage', rs.id, sname);
      let s = v.stages.find((x) => x.id === sid) || v.stages.find((x) => normName(x.name) === normName(sname)) || null;
      if (s) sid = s.id;
      else {
        if (idx.byId.has(sid)) sid = uniqueId(idx, sid);
        s = {
          id: sid, name: sname, description: '', entrance: '', exit: '', valueItem: '', stakeholders: [], capabilities: [],
          concern: { level: 'none', note: '' }, status: 'stated', discussions: [], firstSeen: at, lastSeen: at,
        };
        idx.put('stage', s, v);
        added.add(sid);
      }
      if (next.includes(s)) continue;
      s.name = sname;
      setText(s, 'description', rs.description);
      setText(s, 'entrance', rs.entrance, 200);
      setText(s, 'exit', rs.exit, 200);
      setText(s, 'valueItem', rs.value_item, 200);
      setConcern(s, rs);
      s.status = statusOf(rs.status, added.has(sid) ? undefined : s.status);
      remember(rs.id, sid);
      touched.add(sid);
      pending.push(['stageWho', s, rs.stakeholders], ['stageCaps', s, rs.capabilities]);
      next.push(s);
    }
    if (next.length) {
      for (const s of v.stages) {
        if (!next.includes(s)) {
          idx.byId.delete(s.id);
          removed.add(s.id);
        }
      }
      v.stages = next;
    }
  }

  // References, now that everything this reply mentions exists.
  const units = new Map(m.orgUnits.map((o) => [o.id, o]));
  const caps = new Map(m.capabilities.map((c) => [c.id, c]));
  const refList = (type, raw) => uniq(arr(raw, 60).map((x) => refOf(type, x)).filter(Boolean)).slice(0, MAX.refs);
  for (const [kind, item, raw] of pending) {
    if (kind === 'orgParent' || kind === 'capParent') {
      const type = kind === 'orgParent' ? 'orgUnit' : 'capability';
      const byId = type === 'orgUnit' ? units : caps;
      const p = refOf(type, raw);
      if (p && p !== item.id && byId.get(p)?.enterprise === item.enterprise && !wouldCycle(byId, item.id, p)) {
        item.parent = p;
        mark(item, 'parent');
      }
    } else {
      const [key, value] = kind === 'capUnits' ? ['orgUnits', refList('orgUnit', raw)]
        : kind === 'trigger' ? ['triggerStakeholder', refOf('orgUnit', raw)]
          : kind === 'stageWho' ? ['stakeholders', refList('orgUnit', raw)]
            : ['capabilities', refList('capability', raw)];
      if (value.length) {
        item[key] = value;
        mark(item, key);
      }
    }
  }

  for (const raw of arr(u.relationships, 80)) {
    const from = refOf('orgUnit', raw?.from);
    const to = refOf('orgUnit', raw?.to);
    if (!from || !to || from === to) continue;
    const kind = oneOf(REL_KINDS, raw.kind, 'collaborates_with');
    let r = m.relationships.find((x) => x.kind === kind && ((x.from === from && x.to === to) || (!directed(kind) && x.from === to && x.to === from)));
    if (!r) {
      if (m.relationships.length >= MAX.relationships) continue;
      r = { id: `rel-${from}--${kind}--${to}`, from, to, kind, label: '', discussions: [], firstSeen: at, lastSeen: at };
      m.relationships.push(r);
      idx.put('relationship', r);
      added.add(r.id);
    }
    setText(r, 'label', raw.label, 120);
    touched.add(r.id);
  }

  // Removals. An element other calls also mention is kept for them: this call
  // drops its mention and puts it outside its boundary with the reason.
  const disowned = [];
  for (const raw of arr(u.remove, 40)) {
    const rawId = typeof raw === 'string' ? raw : raw?.id;
    const k = cleanId(rawId);
    const id = alias.get(k) || k;
    if (!id || touched.has(id)) continue; // never drop what this same reply adds or changes
    const hit = idx.byId.get(id);
    if (!hit || hit.type === 'enterprise') continue;
    const reason = clean(raw?.reason, 160);
    const others = (hit.item.discussions || []).filter((x) => x !== d.id);
    if (others.length) {
      hit.item.discussions = others;
      disowned.push({ id, name: hit.item.name || '', reason: reason || 'Said to be wrong or gone in this call' });
    } else if (removeElement(m, idx, id)) {
      removed.add(id);
    }
  }

  // Provenance: which discussions mention each element.
  for (const id of touched) {
    const item = idx.get(id);
    if (!item) continue;
    item.lastSeen = at;
    if (!item.discussions.includes(d.id)) item.discussions.push(d.id);
    if (item.discussions.length > MAX.discussionsPerElement) item.discussions.splice(0, item.discussions.length - MAX.discussionsPerElement);
  }

  // The boundary of this discussion. Inside only grows, except for what the
  // conversation puts outside; outside entries stay until moved back inside.
  const b = u.boundary && typeof u.boundary === 'object' ? u.boundary : {};
  d.boundary.scope = clean(b.scope) || d.boundary.scope;
  d.boundary.depth = oneOf(DEPTHS, b.depth, d.boundary.depth);
  if (b.horizon !== 'unclear' || d.boundary.horizon === 'unclear') d.boundary.horizon = oneOf(HORIZONS, b.horizon, d.boundary.horizon);
  const askedIn = new Set(arr(b.inside, 400).map(refAny).filter(Boolean));
  const fresh = [...arr(b.outside, MAX.outside), ...disowned].map((o) => {
    let id = refAny(o?.id);
    const name = clean(o?.name, 90) || idx.get(id)?.name || '';
    if (!id && name) id = findAnyByName(m, name)?.id || '';
    return { id, name, reason: clean(o?.reason, 160) };
  }).filter((o) => o.name);
  const sentOut = new Set(fresh.map((o) => o.id).filter(Boolean));
  const outside = d.boundary.outside.map((o) => ({ ...o }));
  for (const o of fresh) {
    const same = outside.find((x) => (o.id && x.id === o.id) || normName(x.name) === normName(o.name));
    if (same) {
      if (o.id) same.id = o.id;
      same.name = o.name;
      if (o.reason) same.reason = o.reason;
    } else {
      outside.push(o);
    }
  }
  const askedInNames = new Set([...askedIn].map((id) => normName(idx.get(id)?.name)).filter(Boolean));
  d.boundary.outside = outside
    .filter((o) => !removed.has(o.id))
    .filter((o) => sentOut.has(o.id) || (o.id ? !askedIn.has(o.id) : !askedInNames.has(normName(o.name))))
    .slice(-MAX.outside);
  const outsideIds = new Set(d.boundary.outside.map((o) => o.id).filter(Boolean));
  const inside = new Set(d.boundary.inside);
  for (const id of askedIn) inside.add(id);
  // What this reply says or changes is inside, except inferred scaffolding,
  // which shows as context around the inside elements.
  for (const id of touched) {
    const t = idx.type(id);
    if (t && t !== 'relationship' && t !== 'enterprise' && idx.get(id)?.status !== 'inferred') inside.add(id);
  }
  d.boundary.inside = [...inside].filter((id) => !outsideIds.has(id) && !removed.has(id));
  d.boundary.enterprises = uniq([...d.boundary.enterprises, ...boundaryEnterprises, ...d.boundary.inside.map((id) => idx.get(id)?.enterprise || idx.streamOf(id)?.enterprise).filter(Boolean)]);
  if (Array.isArray(u.questions)) d.questions = u.questions.map((q) => clean(q, 200)).filter(Boolean).slice(0, MAX.questions);
  d.updatedAt = at;
  d.updates += 1;
  m.updatedAt = at;
  tidy(m);
  return {
    map: m,
    changes: { added: [...added].filter((id) => !removed.has(id)), touched: [...touched].filter((id) => !removed.has(id)), removed: [...removed] },
  };
}

export function directed(kind) {
  return kind !== 'partners_with' && kind !== 'collaborates_with';
}

// The map with only the discussions `wanted(id)` accepts; elements none of them mention go too.
function keepDiscussions(map, wanted) {
  const m = structuredClone(normalizeMap(map));
  m.discussions = m.discussions.filter((d) => wanted(d.id));
  const keep = (x) => {
    x.discussions = x.discussions.filter(wanted);
    return x.discussions.length > 0;
  };
  m.enterprises = m.enterprises.filter(keep);
  m.orgUnits = m.orgUnits.filter(keep);
  m.capabilities = m.capabilities.filter(keep);
  m.relationships = m.relationships.filter(keep);
  m.valueStreams = m.valueStreams.filter(keep);
  for (const v of m.valueStreams) v.stages = v.stages.filter((s) => keep(s));
  return tidy(m);
}

/** The map without one discussion; elements no other discussion mentions go too. */
export function removeDiscussion(map, id) {
  const m = keepDiscussions(map, (dId) => dId !== id);
  m.updatedAt = Date.now();
  return m;
}

/** Only what one discussion mentions (with everything the map knows about it). */
export function discussionOnly(map, id) {
  return keepDiscussions(map, (dId) => dId === id);
}

/**
 * The part of the map to share with the people on one call: the elements it
 * mentions, with only what this call said about them. A description, concern,
 * link or level another call gave stays private, and so do when other calls
 * first and last mentioned an element.
 */
export function discussionShare(map, id) {
  const m = keepDiscussions(map, (dId) => dId === id);
  const d = m.discussions[0];
  const start = d?.startedAt || 0;
  const end = Math.max(start, d?.updatedAt || 0, d?.endedAt || 0);
  const within = (t, lo) => Math.min(end, Math.max(lo, Number(t) || 0));
  const scrub = (type, x) => {
    for (const [key, empty] of Object.entries(PRIVATE_FIELDS[type])) {
      if (x.by?.[key] !== id) x[key] = structuredClone(empty);
    }
    x.by = {};
    x.firstSeen = within(x.firstSeen, start);
    x.lastSeen = within(x.lastSeen, x.firstSeen);
  };
  for (const x of m.enterprises) scrub('enterprise', x);
  for (const x of m.orgUnits) scrub('orgUnit', x);
  for (const x of m.capabilities) scrub('capability', x);
  for (const x of m.relationships) scrub('relationship', x);
  for (const v of m.valueStreams) {
    scrub('valueStream', v);
    for (const s of v.stages) scrub('stage', s);
  }
  m.createdAt = start || m.createdAt;
  m.updatedAt = d?.updatedAt || m.updatedAt;
  return tidy(m);
}

// ---------------------------------------------------------------------------
// Reading the map

/** What a discussion's boundary covers. See docs/enterprise-map.md. */
export function boundaryOf(map, discussionId) {
  const d = discussionId ? map.discussions.find((x) => x.id === discussionId) : null;
  if (!d) return { discussion: null, inside: null, context: new Set(), enterprises: new Set(map.enterprises.map((e) => e.id)), outside: [] };
  const idx = indexMap(map);
  const outsideIds = new Set(d.boundary.outside.map((o) => o.id).filter(Boolean));
  const inside = new Set(d.boundary.inside.filter((id) => idx.byId.has(id) && !outsideIds.has(id)));
  for (const v of map.valueStreams) {
    if (inside.has(v.id)) for (const s of v.stages) if (!outsideIds.has(s.id)) inside.add(s.id);
  }
  const context = new Set();
  const add = (id) => {
    if (id && !inside.has(id) && idx.byId.has(id)) context.add(id);
  };
  for (const v of map.valueStreams) {
    const anyStage = v.stages.some((s) => inside.has(s.id));
    if (anyStage) add(v.id);
    if (inside.has(v.id) || anyStage) add(v.triggerStakeholder);
    for (const s of v.stages) if (inside.has(s.id)) for (const r of [...s.stakeholders, ...s.capabilities]) add(r);
  }
  for (const c of map.capabilities) if (inside.has(c.id)) for (const o of c.orgUnits) add(o);
  const ancestors = (id) => {
    const seen = new Set();
    for (let cur = idx.get(id)?.parent; cur && !seen.has(cur); cur = idx.get(cur)?.parent) {
      seen.add(cur);
      add(cur);
    }
  };
  for (const id of [...inside, ...context]) {
    const t = idx.type(id);
    if (t === 'capability' || t === 'orgUnit') ancestors(id);
  }
  const enterprises = new Set(d.boundary.enterprises.filter((id) => idx.type(id) === 'enterprise'));
  for (const id of [...inside, ...context]) {
    const e = idx.get(id)?.enterprise || idx.streamOf(id)?.enterprise;
    if (e) enterprises.add(e);
  }
  return { discussion: d, inside, context, enterprises, outside: d.boundary.outside };
}

export function mapStats(map, discussionId = null) {
  const b = boundaryOf(map, discussionId);
  const has = (id) => !b.inside || b.inside.has(id);
  return {
    enterprises: b.enterprises.size,
    valueStreams: map.valueStreams.filter((v) => has(v.id) || v.stages.some((s) => has(s.id))).length,
    stages: map.valueStreams.reduce((n, v) => n + v.stages.filter((s) => has(s.id)).length, 0),
    capabilities: map.capabilities.filter((c) => has(c.id)).length,
    orgUnits: map.orgUnits.filter((o) => has(o.id)).length,
    relationships: map.relationships.filter((r) => has(r.from) && has(r.to)).length,
  };
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

export function statsLine(s) {
  const parts = [];
  if (s.valueStreams) parts.push(plural(s.valueStreams, 'value stream'));
  if (s.capabilities) parts.push(plural(s.capabilities, 'capability', 'capabilities'));
  if (s.orgUnits) parts.push(plural(s.orgUnits, 'unit'));
  return parts.join(' · ') || 'Nothing mapped yet';
}

const q = (s) => JSON.stringify(String(s ?? ''));

/**
 * The map as Claude sees it while updating one discussion: everything this
 * discussion covers in full, plus a short index of the rest of the map so it
 * can reuse ids instead of creating duplicates.
 */
export function promptView(map, discussionId, { maxIndex = 250 } = {}) {
  const idx = indexMap(map);
  const b = boundaryOf(map, discussionId);
  const d = b.discussion;
  const full = new Set([...(b.inside || []), ...b.context]);
  for (const c of [map.orgUnits, map.capabilities, map.valueStreams]) for (const x of c) if (x.discussions.includes(discussionId)) full.add(x.id);
  for (const c of map.capabilities) {
    // A capability in full brings its parents, so the tree reads right.
    if (!full.has(c.id)) continue;
    const seen = new Set();
    for (let p = c.parent; p && !seen.has(p); p = idx.get(p)?.parent) {
      seen.add(p);
      full.add(p);
    }
  }
  const out = [];
  const status = (x) => (x.status === 'inferred' ? ' [inferred]' : '');
  const concern = (c) => (c.concern.level !== 'none' ? `; concern ${c.concern.level}${c.concern.note ? ` ${q(c.concern.note)}` : ''}` : '');

  out.push('Enterprises');
  if (!map.enterprises.length) out.push('- (none yet)');
  for (const e of map.enterprises) out.push(`- ${e.id} ${q(e.name)}${e.description ? `: ${e.description}` : ''}`);

  const units = map.orgUnits.filter((o) => full.has(o.id));
  out.push('', 'Organization units');
  if (!units.length) out.push('- (none yet)');
  for (const o of units) {
    out.push(`- ${o.id} ${q(o.name)} (${o.kind}, ${o.enterprise}${o.parent ? `, part of ${o.parent}` : ''})${status(o)}${o.description ? `: ${o.description}` : ''}`);
  }
  const rels = map.relationships.filter((r) => full.has(r.from) || full.has(r.to));
  if (rels.length) {
    out.push('', 'Relationships');
    for (const r of rels) out.push(`- ${r.from} ${r.kind} ${r.to}${r.label ? `: ${q(r.label)}` : ''}`);
  }

  out.push('', 'Business capabilities');
  const caps = map.capabilities.filter((c) => full.has(c.id));
  if (!caps.length) out.push('- (none yet)');
  const kids = new Map();
  for (const c of caps) {
    const key = c.parent && full.has(c.parent) ? c.parent : '';
    if (!kids.has(key)) kids.set(key, []);
    kids.get(key).push(c);
  }
  const walk = (c, depth) => {
    out.push(`${'  '.repeat(depth)}- ${c.id} ${q(c.name)} (level ${c.level}, ${c.tier}, ${c.enterprise}${c.orgUnits.length ? `; by ${c.orgUnits.join(', ')}` : ''}${concern(c)})${status(c)}${c.description ? `: ${c.description}` : ''}`);
    for (const k of kids.get(c.id) || []) walk(k, depth + 1);
  };
  for (const c of kids.get('') || []) walk(c, 0);

  out.push('', 'Value streams');
  const streams = map.valueStreams.filter((v) => full.has(v.id));
  if (!streams.length) out.push('- (none yet)');
  for (const v of streams) {
    out.push(`- ${v.id} ${q(v.name)} (${v.enterprise}) trigger ${q(v.trigger)} by ${v.triggerStakeholder || '?'}; value ${q(v.valueProposition)}${status(v)}`);
    v.stages.forEach((s, i) => {
      const bits = [`entrance ${q(s.entrance)}`, `exit ${q(s.exit)}`, `value item ${q(s.valueItem)}`];
      if (s.stakeholders.length) bits.push(`who ${s.stakeholders.join(', ')}`);
      if (s.capabilities.length) bits.push(`capabilities ${s.capabilities.join(', ')}`);
      out.push(`  ${i + 1}. ${s.id} ${q(s.name)}: ${bits.join('; ')}${concern(s)}${status(s)}`);
    });
  }

  const rest = [...map.orgUnits, ...map.capabilities, ...map.valueStreams]
    .filter((x) => !full.has(x.id))
    .sort((a, c) => c.lastSeen - a.lastSeen)
    .slice(0, maxIndex);
  if (rest.length) {
    out.push('', 'Elsewhere on the map (from other calls; reuse these ids if the conversation comes back to them)');
    for (const x of rest) out.push(`- ${x.id} ${q(x.name)} (${idx.type(x.id)}, ${x.enterprise})`);
  }

  out.push('', "This call's boundary");
  if (d) {
    const bd = d.boundary;
    out.push(`Scope: ${bd.scope ? q(bd.scope) : '(not set yet)'}`);
    out.push(`Breadth: ${bd.enterprises.join(', ') || '(not set)'}; depth: ${bd.depth}; time: ${bd.horizon}`);
    out.push(`Inside: ${bd.inside.join(', ') || '(nothing yet)'}`);
    out.push(`Outside: ${bd.outside.map((o) => `${o.id ? `${o.id} ` : ''}${q(o.name)} (${o.reason || 'no reason given'})`).join('; ') || '(nothing yet)'}`);
    out.push('Questions so far:', ...(d.questions.length ? d.questions.map((x) => `- ${x}`) : ['- (none)']));
  } else {
    out.push('(new discussion)');
  }
  return out.join('\n');
}

/** The discussion's map as plain text, for the call's Google Doc. */
export function docText(map, discussionId) {
  const b = boundaryOf(map, discussionId);
  const d = b.discussion;
  if (!d) return '';
  const idx = indexMap(map);
  const name = (id) => idx.get(id)?.name || '';
  const has = (id) => b.inside.has(id);
  const streams = map.valueStreams.filter((v) => has(v.id) || v.stages.some((s) => has(s.id)));
  const caps = map.capabilities.filter((c) => has(c.id));
  const units = map.orgUnits.filter((o) => has(o.id));
  if (!d.boundary.scope && !streams.length && !caps.length && !units.length) return '';
  const lines = ['Enterprise map', 'Boundary', d.boundary.scope || 'Not clear yet.'];
  const ents = [...b.enterprises].map(name).filter(Boolean);
  lines.push(`Breadth: ${ents.join(', ') || 'not said yet'} · Depth: ${LABELS.depth[d.boundary.depth]} · Time: ${LABELS.horizon[d.boundary.horizon]}`);
  const heat = (c) => (c.concern.level !== 'none' ? ` (${LABELS.concern[c.concern.level].toLowerCase()}${c.concern.note ? `: ${c.concern.note}` : ''})` : '');
  if (streams.length) {
    lines.push('', 'Value streams');
    for (const v of streams) {
      const from = [v.trigger, name(v.triggerStakeholder) && `by ${name(v.triggerStakeholder)}`].filter(Boolean).join(' ');
      lines.push(`• ${v.name}${from || v.valueProposition ? `: ${from || 'trigger not said'} → ${v.valueProposition || 'value not said'}` : ''}`);
      if (v.stages.length) lines.push(`   ${v.stages.map((s, i) => `${i + 1}. ${s.name}${heat(s)}`).join(' › ')}`);
    }
  }
  if (caps.length) {
    lines.push('', 'Business capabilities');
    const roots = new Map();
    for (const c of caps) {
      let root = c;
      const seen = new Set();
      while (root.parent && idx.get(root.parent) && !seen.has(root.id)) {
        seen.add(root.id);
        root = idx.get(root.parent);
      }
      if (!roots.has(root.id)) roots.set(root.id, { root, parts: [] });
      if (root.id !== c.id) roots.get(root.id).parts.push(c);
    }
    for (const { root, parts } of roots.values()) {
      lines.push(`• ${root.name} (${LABELS.tier[root.tier].toLowerCase()})${heat(root)}${parts.length ? `: ${parts.map((c) => `${c.name}${heat(c)}`).join(', ')}` : ''}`);
    }
  }
  if (units.length) {
    lines.push('', 'Organization');
    for (const e of [...b.enterprises]) {
      const mine = units.filter((o) => o.enterprise === e);
      if (!mine.length) continue;
      const inner = mine.filter((o) => !EXTERNAL_KINDS.has(o.kind)).map((o) => o.name);
      const outer = mine.filter((o) => EXTERNAL_KINDS.has(o.kind)).map((o) => `${o.name} (${LABELS.org[o.kind].toLowerCase()})`);
      lines.push(`• ${name(e) || 'Enterprise'}: ${[inner.join(', '), outer.length ? `outside: ${outer.join(', ')}` : ''].filter(Boolean).join(' · ')}`);
    }
    const rels = map.relationships.filter((r) => has(r.from) && has(r.to));
    if (rels.length) lines.push(`• ${rels.slice(0, 12).map((r) => `${name(r.from)} ${LABELS.rel[r.kind]} ${name(r.to)}`).join(' · ')}`);
  }
  if (d.boundary.outside.length) {
    lines.push('', 'Outside the boundary');
    for (const o of d.boundary.outside) lines.push(`• ${o.name}${o.reason ? `: ${o.reason}` : ''}`);
  }
  if (d.questions.length) {
    lines.push('', 'Ask next');
    for (const x of d.questions) lines.push(`• ${x}`);
  }
  return lines.join('\n');
}
