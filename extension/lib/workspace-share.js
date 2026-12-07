// The shared call workspace: what everyone a call's notes are shared with sees
// in Smile & Wave while the call goes on (the AI notes, recent lines and the
// call's part of the enterprise map), who has it open, and the comments people
// leave. Nothing new is hosted anywhere: two Google Docs carry it.
//
//  - The call notes doc, the one people read and edit. Its own Google Docs
//    comment threads are the workspace's comments, and its "Your notes" are the
//    workspace's team notes (team-notes.js), whether written in Google Docs or
//    in Smile & Wave. A named range over its title, `saw-workspace:<id>`,
//    points to the second doc.
//  - The workspace doc, made with it by the host's Smile & Wave and shared with
//    the same people (the host keeps the two shared alike). Each part of it is a
//    named range holding one line of JSON, written only by its owner:
//      `saw-host`       the host's snapshot of the call (WORKSPACE_KIND)
//      `saw-here-<id>`  one per person with the workspace open (HERE_KIND)
//    A named range's content is replaced by name, so writers never read,
//    change and write back each other's parts, and never clash.
//
// What comes out of these docs was written by people with access to them:
// treat it as data (show it as text, normalize the map), never as markup.

import { discussionOnly, normalizeMap } from './enterprise-map.js';
import { docIdFromLink, docUrl } from './gdocs.js';
import { findTeamNotes, rebase, teamNotesRequests } from './team-notes.js';

export const WORKSPACE_LINK = 'saw-workspace:';
export const HOST_RANGE = 'saw-host';
export const HERE_PREFIX = 'saw-here-';
export const WORKSPACE_KIND = 'saw-workspace';
export const HERE_KIND = 'saw-here';

export const SHARE_TIMING = {
  publishMs: 6000, // the host's snapshot, at most this often and only when it changed
  followMs: 5000, // a follower reads the workspace doc this often while it is on screen
  hostMs: 15000, // the host's own page reads it (for who is here) this often
  hiddenMs: 30000, // either, while the page is hidden
  notesMs: 5000, // the call notes doc (comments and team notes) while the page is on screen
  notesIdleMs: 700, // team notes are saved once typing pauses this long
  hereMs: 30000, // "I'm here", while the page is open
  freshMs: 75000, // presence not renewed for this long is gone
  checkMs: 60000, // the host checks its snapshot's range is there and mirrors sharing
};

export const MAX_SHARED_LINES = 300;
export const MAX_SNAPSHOT = 450000; // UTF-16 code units of JSON
const COMMENT_BYTES = 2000; // the API takes up to 2048 UTF-8 bytes

export const WORKSPACE_FIELDS = 'title,revisionId,namedRanges,body(content(startIndex,endIndex,paragraph(elements(startIndex,endIndex,textRun(content)))))';
const NOTES_FIELDS = 'title,revisionId,comments,tabs(tabProperties(tabId,index),documentTab(body(content(startIndex,endIndex,table(rows),paragraph(paragraphStyle(namedStyleType),elements(startIndex,endIndex,textRun(content)))))))';
const GRAY = { color: { rgbColor: { red: 0.42, green: 0.47, blue: 0.47 } } };
const HINT = { italic: true, foregroundColor: GRAY, fontSize: { magnitude: 9, unit: 'PT' } };
const DATA = { foregroundColor: GRAY, fontSize: { magnitude: 6, unit: 'PT' } };

const clean = (v, max = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// ---------------------------------------------------------------------------
// Parts of the workspace doc

/** One line of JSON that a Google Doc keeps exactly (no line or paragraph separators). */
export function encodeRegion(value) {
  return JSON.stringify(value).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
}

/** The value of a part, or null when it is not one of `kind` (or not JSON at all). */
export function decodeRegion(text, kind) {
  try {
    const v = JSON.parse(String(text ?? '').trim());
    return v && typeof v === 'object' && !Array.isArray(v) && v.kind === kind ? v : null;
  } catch {
    return null;
  }
}

/** The text of a document body between two API indexes. */
export function textIn(body, start, end) {
  let out = '';
  for (const el of body?.content || []) {
    for (const pe of el.paragraph?.elements || []) {
      const t = pe.textRun?.content;
      const s = pe.startIndex ?? 0;
      const e = pe.endIndex ?? s;
      if (typeof t !== 'string' || e <= start || s >= end) continue;
      out += t.slice(Math.max(0, start - s), Math.min(t.length, end - s));
    }
  }
  return out;
}

/** Each paragraph of a body as { start, end, style } (index 0 is the section break). */
export function paragraphsOf(body) {
  const out = [];
  let prev = 0;
  for (const el of body?.content || []) {
    const start = el.startIndex ?? prev;
    const end = el.endIndex ?? start;
    if (el.paragraph) out.push({ start, end, style: el.paragraph.paragraphStyle?.namedStyleType || '' });
    prev = end;
  }
  return out;
}

/** The body's end index (just past its final newline). */
export function endOf(body) {
  const c = body?.content || [];
  return c.length ? Number(c[c.length - 1].endIndex) || 1 : 1;
}

/** The named ranges of a doc with their text, in document order. */
export function regionsOf(doc) {
  const out = [];
  for (const [name, group] of Object.entries(doc?.namedRanges || {})) {
    for (const nr of group?.namedRanges || []) {
      const r = (nr.ranges || []).find((x) => !x.segmentId);
      if (!r) continue;
      const start = r.startIndex ?? 0;
      out.push({ name, id: nr.namedRangeId || '', start, text: textIn(doc.body, start, r.endIndex ?? start) });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Requests that add a part at the end of a doc whose body ends at `endIndex`. */
export function appendRegionRequests(endIndex, name, text) {
  const at = endIndex - 1; // before the final newline
  const range = { startIndex: at + 1, endIndex: at + 1 + text.length };
  return [
    { insertText: { location: { index: at }, text: `\n${text}` } },
    { updateTextStyle: { range, textStyle: DATA, fields: 'bold,italic,foregroundColor,fontSize' } },
    { createNamedRange: { name, range } },
  ];
}

/** What a workspace doc says: the host's snapshot and everyone's presence. */
export function readWorkspace(doc) {
  const regions = regionsOf(doc);
  let snapshot = null;
  const here = new Map();
  for (const r of regions) {
    if (r.name === HOST_RANGE) {
      const v = decodeRegion(r.text, WORKSPACE_KIND);
      if (v && (!snapshot || (Number(v.at) || 0) > (Number(snapshot.at) || 0))) snapshot = v;
    } else if (r.name.startsWith(HERE_PREFIX)) {
      const id = r.name.slice(HERE_PREFIX.length);
      const v = decodeRegion(r.text, HERE_KIND);
      if (v && id && (!here.has(id) || (Number(v.at) || 0) > (Number(here.get(id).at) || 0))) here.set(id, { ...v, id });
    }
  }
  return {
    title: doc?.title || '',
    canEdit: Boolean(doc?.revisionId), // the API gives the revision to editors only
    revisionId: doc?.revisionId || '',
    snapshot,
    presence: [...here.values()],
    names: new Set(regions.map((r) => r.name)),
    endIndex: endOf(doc?.body),
  };
}

/**
 * Who has the workspace open. Presence counts from when this page saw it
 * change, so a wrong clock elsewhere can't keep someone here or away; a
 * presence seen for the first time counts from its own time.
 * @param {Map<string,{at:number, seenAt:number}>} seen  carried from the last call
 */
export function trackPresence(seen, presence, { now = Date.now(), freshMs = SHARE_TIMING.freshMs, me = '' } = {}) {
  const next = new Map();
  for (const p of presence) {
    const at = Number(p.at) || 0;
    const before = seen.get(p.id);
    const seenAt = before && before.at === at ? before.seenAt : before ? now : Math.min(now, at);
    next.set(p.id, { at, seenAt });
  }
  const people = presence
    .filter((p) => !p.left && now - next.get(p.id).seenAt < freshMs)
    .map((p) => ({ id: p.id, name: clean(p.name, 60) || 'Someone', role: p.role === 'host' ? 'host' : 'guest', me: p.id === me }))
    .sort((a, b) => Number(b.role === 'host') - Number(a.role === 'host') || Number(b.me) - Number(a.me) || a.name.localeCompare(b.name));
  return { seen: next, people };
}

// ---------------------------------------------------------------------------
// The host's snapshot

/**
 * The call as followers see it. Lines keep what the call notes doc shows:
 * what was said only when the doc shows it too (`includeOriginals`). The map
 * is this call's part only; other calls stay private.
 */
export function buildSnapshot({ doc = {}, host = {}, call = {}, notes = '', lines = [], map = null, live = null, includeOriginals = false, now = Date.now() }) {
  const all = Array.isArray(lines) ? lines : [];
  const shared = all.slice(-MAX_SHARED_LINES).map((e) => {
    const polite = String(e.polite || e.original || '');
    const line = { at: Number(e.at) || 0, speakerLabel: clean(e.speakerLabel, 60) || 'Speaker', polite };
    if (e.id) line.id = clean(e.id, 60);
    if (e.self) line.self = true;
    if (includeOriginals && !e.self && e.original && e.original !== polite) line.original = String(e.original);
    if (Number.isFinite(e.heat)) line.heat = e.heat;
    return line;
  });
  const discussionId = String(call.discussionId || '');
  let part = null;
  if (map && discussionId) {
    const m = discussionOnly(map, discussionId);
    if (m.discussions.length) part = m;
  }
  const snap = {
    v: 1,
    kind: WORKSPACE_KIND,
    at: now,
    doc: { id: String(doc.id || ''), url: String(doc.url || ''), title: String(doc.title || '') },
    host: { name: clean(host.name, 60) || 'The host' },
    call: {
      state: ['live', 'paused', 'ended'].includes(call.state) ? call.state : 'live',
      startedAt: Number(call.startedAt) || 0,
      endedAt: Number(call.endedAt) || 0,
      title: String(call.title || ''),
      host: String(call.host || ''),
      discussionId: part ? discussionId : '',
      notes: Boolean(call.notes),
      transcript: call.transcript !== false,
    },
    notes: String(notes || ''),
    lines: shared,
    linesTotal: all.length,
    map: part,
    live: part && live ? liveOf(live) : null,
  };
  // Within MAX_SNAPSHOT: the oldest lines go first, then the map.
  let size = encodeRegion(snap).length;
  while (size > MAX_SNAPSHOT && snap.lines.length) {
    snap.lines.splice(0, Math.max(1, Math.ceil(snap.lines.length / 4)));
    size = encodeRegion(snap).length;
  }
  if (size > MAX_SNAPSHOT) snap.map = null;
  return snap;
}

// The map's live state (MAP_LIVE_KEY's shape), as much as followers need.
function liveOf(live) {
  const ids = (a) => (Array.isArray(a) ? a.slice(0, 60).map((x) => clean(x, 120)) : []);
  const ch = live.lastChanges || {};
  return {
    state: clean(live.state, 20),
    message: clean(live.message, 300),
    at: Number(live.at) || 0,
    lastChanges: { added: ids(ch.added), touched: ids(ch.touched), removed: ids(ch.removed), at: Number(ch.at) || 0 },
  };
}

/** The map a follower shows: the snapshot's, cleaned like any stored map. */
export function snapshotMap(snapshot) {
  return snapshot?.map ? normalizeMap(snapshot.map) : null;
}

// ---------------------------------------------------------------------------
// Comments: the call notes doc's own comment threads

export const ELEMENT_LABELS = { enterprise: 'Enterprise', orgUnit: 'Unit', capability: 'Capability', valueStream: 'Value stream', stage: 'Stage' };
const LABEL_TYPES = Object.fromEntries(Object.entries(ELEMENT_LABELS).map(([type, label]) => [label.toLowerCase(), type]));

/** "[Capability: Credit Check] ": how a comment about a map element starts, in Google Docs too. */
export function elementTag({ type, name } = {}) {
  const n = clean(String(name || '').replace(/[[\]]/g, ' '), 100);
  return n ? `[${ELEMENT_LABELS[type] || 'Map'}: ${n}] ` : '';
}

/** A comment's text without its element tag, and the element it is about (or null). */
export function splitTag(text) {
  const s = String(text || '');
  const m = s.match(/^\s*\[([^\]:]{1,40}):\s*([^\]]{1,120})\]\s*/);
  const type = m && LABEL_TYPES[m[1].trim().toLowerCase()];
  if (!type) return { target: null, text: s };
  return { target: { type, name: m[2].trim() }, text: s.slice(m[0].length) };
}

function postOf(p) {
  if (!p || p.deleted) return null;
  const action = p.commentAction === 'RESOLVE' ? 'resolve' : p.commentAction === 'REOPEN' ? 'reopen' : '';
  return {
    id: String(p.postId || ''),
    author: clean(p.author?.displayName, 80) || (p.author?.anonymous ? 'Anonymous' : 'Someone'),
    me: Boolean(p.author?.me),
    at: Date.parse(p.createTime || '') || 0,
    text: String(p.content || ''),
    action,
  };
}

/** The doc's comment threads, oldest first. */
export function readComments(doc) {
  const out = [];
  for (const t of doc?.comments || []) {
    const head = postOf(t.headPost);
    if (!head || !t.commentId) continue;
    const { target, text } = splitTag(head.text);
    out.push({
      ...head,
      id: String(t.commentId),
      postId: head.id,
      status: t.status === 'RESOLVED' ? 'resolved' : 'open',
      quote: clean(t.plainTextQuote, 300),
      target,
      text,
      replies: (t.replies || []).map(postOf).filter(Boolean),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The threads about one map element: tagged with it, or left on its name in Google Docs. */
export function commentsAbout(comments, { type, name } = {}) {
  const n = clean(name).toLowerCase();
  if (!n) return [];
  return comments.filter((c) => (c.target ? c.target.type === type && c.target.name.toLowerCase() === n : c.quote.toLowerCase() === n));
}

/** At most `max` UTF-8 bytes, cut at a character. */
export function fitBytes(text, max = COMMENT_BYTES) {
  const s = String(text || '');
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= max) return s;
  let cut = new TextDecoder().decode(bytes.slice(0, Math.max(0, max - 3))); // room for the "…"
  if (cut.endsWith('\uFFFD')) cut = cut.slice(0, -1); // a character cut in two
  return `${cut}…`;
}

// ---------------------------------------------------------------------------
// Making, finding and sharing the workspace doc

/** Requests that turn a new, empty doc into a workspace doc. */
export function workspaceTemplateRequests(notesTitle) {
  const intro = `Smile & Wave keeps the live workspace of “${clean(notesTitle, 150) || 'the call'}” here (the AI notes, recent lines and the enterprise map), so the people the call notes are shared with can follow the call in Smile & Wave. Please leave this doc as it is; comment in the call notes instead.`;
  const host = encodeRegion({ v: 1, kind: WORKSPACE_KIND, at: 0 });
  const start = 2 + intro.length;
  const range = { startIndex: start, endIndex: start + host.length };
  return [
    { insertText: { location: { index: 1 }, text: `${intro}\n${host}` } },
    { updateTextStyle: { range: { startIndex: 1, endIndex: 1 + intro.length }, textStyle: HINT, fields: 'italic,foregroundColor,fontSize' } },
    { updateTextStyle: { range, textStyle: DATA, fields: 'bold,italic,foregroundColor,fontSize' } },
    { createNamedRange: { name: HOST_RANGE, range } },
  ];
}

/** Point the call notes doc at its workspace doc: a named range over its title. */
export async function linkWorkspace(client, notesId, workspaceId) {
  const doc = await client.getDoc(notesId, { fields: 'revisionId,body(content(startIndex,endIndex,paragraph(elements(startIndex,endIndex))))' });
  const first = paragraphsOf(doc.body).find((p) => p.end - p.start > 1);
  if (!first) throw new Error('The call notes doc is empty.');
  await client.batchUpdate(notesId, [{ createNamedRange: { name: `${WORKSPACE_LINK}${workspaceId}`, range: { startIndex: first.start, endIndex: first.end - 1 } } }], doc.revisionId);
}

/** Make the workspace doc of a call notes doc the host just made. Returns its id. */
export async function createWorkspace(client, { notesId, notesTitle }) {
  const { documentId } = await client.createDoc(`${clean(notesTitle, 150) || 'Call notes'} · Smile & Wave workspace`);
  await client.batchUpdate(documentId, workspaceTemplateRequests(notesTitle));
  await linkWorkspace(client, notesId, documentId);
  return documentId;
}

/**
 * The call behind a Google Docs link, the call notes doc's or the workspace
 * doc's: { notesId, workspaceId, title }, or null when it has no workspace.
 */
export async function locateWorkspace(client, link) {
  const id = docIdFromLink(link);
  if (!id) throw new Error("That doesn't look like a Google Docs link.");
  const doc = await client.getDoc(id, { fields: 'title,namedRanges' });
  const names = Object.keys(doc?.namedRanges || {});
  const pointer = names.find((n) => n.startsWith(WORKSPACE_LINK) && n.length > WORKSPACE_LINK.length);
  if (pointer) return { notesId: id, workspaceId: pointer.slice(WORKSPACE_LINK.length), title: doc.title || '' };
  if (names.includes(HOST_RANGE)) {
    const { snapshot } = readWorkspace(await client.getDoc(id, { fields: WORKSPACE_FIELDS }));
    const notesId = docIdFromLink(snapshot?.doc?.id || '');
    if (notesId) return { notesId, workspaceId: id, title: snapshot.doc.title || '' };
  }
  return null;
}

const shareKey = (p) => `${p.type}:${String(p.emailAddress || p.domain || '').toLowerCase()}`;

/**
 * Share the workspace doc exactly like the call notes doc (who and how; no
 * emails are sent). Only the owner of both can. Returns how many changes it made.
 */
export async function mirrorSharing(client, notesId, workspaceId) {
  const [want, have] = await Promise.all([client.listShares(notesId), client.listShares(workspaceId)]);
  const wanted = new Map(want.filter((p) => p.role !== 'owner').map((p) => [shareKey(p), p]));
  const had = new Map(have.map((p) => [shareKey(p), p]));
  let changes = 0;
  for (const [key, p] of wanted) {
    const h = had.get(key);
    if (!h) await client.addPermission(workspaceId, p);
    else if (h.role !== p.role && h.role !== 'owner') await client.updatePermission(workspaceId, h.id, p.role);
    else continue;
    changes += 1;
  }
  for (const [key, h] of had) {
    if (h.role === 'owner' || wanted.has(key)) continue;
    await client.unshare(workspaceId, h.id);
    changes += 1;
  }
  return changes;
}

/**
 * Share a call with someone: the call notes doc, then the workspace doc alike.
 * role: writer | commenter | reader. Returns the notes doc's new permission.
 */
export async function shareWorkspace(client, { notesId, workspaceId = '' }, { email, role = 'writer', notify = true, message = '' }) {
  const address = String(email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new Error('Enter a valid email address.');
  let permission;
  try {
    permission = await client.share(notesId, { email: address, role, notify, message });
  } catch (e) {
    if (lostAccess(e)) throw new Error('Only the owner of the call notes can share them from Smile & Wave. Use Share in Google Docs instead.');
    throw e;
  }
  if (workspaceId) await mirrorSharing(client, notesId, workspaceId).catch(() => {}); // the host's next check does it otherwise
  return permission;
}

/** Who the call notes are shared with (the owner included), for a Share dialog. */
export async function workspaceShares(client, notesId) {
  try {
    return await client.listShares(notesId);
  } catch (e) {
    if (lostAccess(e)) throw new Error('Only the owner of the call notes can see who they are shared with.');
    throw e;
  }
}

/** Stop sharing a call with someone (both docs). */
export async function unshareWorkspace(client, { notesId, workspaceId = '' }, permissionId) {
  await client.unshare(notesId, permissionId);
  if (workspaceId) await mirrorSharing(client, notesId, workspaceId).catch(() => {});
}

function lostAccess(e) {
  return e?.status === 403 || e?.status === 404;
}

// ---------------------------------------------------------------------------
// The host: keeps the snapshot in step with the call

export class WorkspacePublisher {
  /**
   * @param {object} o
   * @param {import('./gdocs.js').GoogleDocsClient} o.client
   * @param {string} o.notesId
   * @param {string} o.workspaceId
   * @param {() => object|null} o.snapshot  buildSnapshot(...) of the call as it is now
   * @param {(event: object) => void} [o.emit]  { kind: 'workspace', state: 'published'|'error', message, at }
   */
  constructor({ client, notesId, workspaceId, snapshot, emit = () => {}, timing = {}, now = () => Date.now() }) {
    this.client = client;
    this.notesId = notesId;
    this.workspaceId = workspaceId;
    this.snapshotFn = snapshot;
    this.emit = emit;
    this.t = { ...SHARE_TIMING, ...timing };
    this.now = now;
    this.timer = null;
    this.chain = Promise.resolve();
    this.busy = false;
    this.lastSent = '';
    this.checkedAt = 0;
    this.failures = 0;
    this.retryAt = 0;
    this.stopped = false;
    this.lost = false;
  }

  start() {
    this.timer = setInterval(() => this.tick(), this.t.publishMs);
    this.tick();
  }

  /** Publish now if the call changed (one publish at a time). */
  tick({ force = false } = {}) {
    if (this.lost || (this.busy && !force)) return this.chain;
    this.busy = true;
    this.chain = this.chain
      .then(() => this.publish(force))
      .catch(() => {})
      .finally(() => {
        this.busy = false;
      });
    return this.chain;
  }

  async publish(force) {
    if (this.lost || (this.stopped && !force)) return;
    const now = this.now();
    if (!force && now < this.retryAt) return;
    if (now - this.checkedAt >= this.t.checkMs) await this.check();
    if (this.lost) return;
    const snap = this.snapshotFn();
    if (!snap) return;
    const same = encodeRegion({ ...snap, at: 0 });
    if (!force && same === this.lastSent) return;
    try {
      await this.client.batchUpdate(this.workspaceId, [{ replaceNamedRangeContent: { namedRangeName: HOST_RANGE, text: encodeRegion({ ...snap, at: now }) } }]);
      this.lastSent = same;
      this.failures = 0;
      this.emit({ kind: 'workspace', state: 'published', message: '', at: now });
    } catch (e) {
      this.failed(e);
    }
  }

  /** The snapshot's range is still there (it is written again if not), and sharing matches the notes. */
  async check() {
    this.checkedAt = this.now();
    try {
      const doc = await this.client.getDoc(this.workspaceId, { fields: 'revisionId,namedRanges,body(content(startIndex,endIndex))' });
      if (!doc?.namedRanges?.[HOST_RANGE]) {
        const text = encodeRegion({ v: 1, kind: WORKSPACE_KIND, at: 0 });
        await this.client.batchUpdate(this.workspaceId, appendRegionRequests(endOf(doc?.body), HOST_RANGE, text), doc?.revisionId);
        this.lastSent = '';
      }
      await mirrorSharing(this.client, this.notesId, this.workspaceId);
    } catch (e) {
      this.failed(e);
    }
  }

  failed(e) {
    if (lostAccess(e)) {
      this.lost = true;
      clearInterval(this.timer);
      this.emit({ kind: 'workspace', state: 'error', message: 'Lost access to the shared workspace doc. Was it deleted?', at: this.now() });
      return;
    }
    this.failures += 1;
    this.retryAt = this.now() + Math.min(60000, 2000 * 2 ** Math.min(this.failures, 5));
    this.emit({ kind: 'workspace', state: 'error', message: `Could not update the shared workspace: ${e?.message || e}`, at: this.now() });
  }

  /** The last snapshot (the call ended), then stop. */
  async finish() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.chain;
    await this.tick({ force: true });
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }
}

// ---------------------------------------------------------------------------
// An open workspace page: following the call, presence, comments, team notes

/** The body of a doc's first tab (where the call notes are), read with or without tabs. */
export function firstTabBody(doc) {
  if (Array.isArray(doc?.tabs) && doc.tabs.length) {
    const tab = [...doc.tabs].sort((a, b) => (a.tabProperties?.index ?? 0) - (b.tabProperties?.index ?? 0))[0];
    return tab?.documentTab?.body || null;
  }
  return doc?.body || null;
}

export class WorkspaceLink {
  /**
   * @param {object} o
   * @param {import('./gdocs.js').GoogleDocsClient} o.client
   * @param {string} o.notesId        the call notes doc (comments, team notes)
   * @param {string} [o.workspaceId]  the workspace doc; found from the notes doc when not given
   * @param {{id: string, name: string}} o.me  presence id (stable per person) and display name
   * @param {'host'|'guest'} [o.role]  the host's page reads the workspace doc less often
   * @param {(state: object) => void} [o.emit]  called with a copy of `state` whenever it changes
   */
  constructor({ client, notesId, workspaceId = '', me, role = 'guest', emit = () => {}, timing = {}, now = () => Date.now() }) {
    this.client = client;
    this.notesId = notesId;
    this.workspaceId = workspaceId;
    this.me = { id: clean(me?.id, 40).replace(/[^\w-]/g, '') || `p${Math.random().toString(36).slice(2, 10)}`, name: clean(me?.name, 60) || 'Someone' };
    this.role = role === 'host' ? 'host' : 'guest';
    this.emitFn = emit;
    this.t = { ...SHARE_TIMING, ...timing };
    this.now = now;
    this.visible = true;
    this.timers = [];
    this.seen = new Map();
    this.hereAt = 0; // when this person last said they are here (0: not, or can't)
    this.regions = new Set();
    this.lastRead = null;
    this.anchor = null;
    this.stopped = false;
    this.reading = null;
    this.readingNotes = null;
    this.commentsMode = 0; // which comments view the API accepted (see readNotesDoc)
    // Team notes: `base` is the doc's notes as last read; `local` what this
    // person typed that isn't in the doc yet, edited from the text `basis`.
    this.base = null;
    this.local = null;
    this.basis = '';
    this.baseStale = true;
    this.flushing = null;
    this.notesTimer = null;
    this.state = {
      status: 'connecting', // connecting | live | missing (no workspace for this doc) | error
      notes: { id: notesId, url: docUrl(notesId), title: '' },
      workspace: workspaceId ? { id: workspaceId, url: docUrl(workspaceId) } : null,
      snapshot: null, // the host's latest snapshot (buildSnapshot), or null
      people: [], // who has the workspace open: { id, name, role, me }
      comments: [], // readComments(...)
      canEdit: false, // may say it is here (edit access to the workspace doc)
      canComment: true, // until Google says otherwise
      commentsOn: true, // false when this person can't see the doc's comments
      teamNotes: { text: '', found: false, editable: false, why: '', saving: false, savedAt: 0, error: '' },
      error: '',
      at: 0,
    };
  }

  set(patch) {
    Object.assign(this.state, patch);
    try {
      this.emitFn({ ...this.state });
    } catch {
      /* the page's trouble */
    }
  }

  setNotes(patch) {
    this.set({ teamNotes: { ...this.state.teamNotes, ...patch } });
  }

  async start() {
    if (!this.workspaceId) {
      try {
        const found = await locateWorkspace(this.client, this.notesId);
        if (!found) {
          // Nothing to follow, but its comments and team notes still work.
          this.set({ status: 'missing', error: 'This doc has no shared Smile & Wave workspace. One is made when the host starts live notes with Smile & Wave 1.6 or later.' });
          await this.readNotes();
          this.schedule();
          return;
        }
        this.notesId = found.notesId;
        this.workspaceId = found.workspaceId;
        this.set({ notes: { id: found.notesId, url: docUrl(found.notesId), title: found.title }, workspace: { id: found.workspaceId, url: docUrl(found.workspaceId) } });
      } catch (e) {
        this.set({ status: 'error', error: lostAccess(e) ? 'You do not have access to that doc. Ask the host to share it with your Google account.' : `Could not open the shared call: ${e?.message || e}` });
        return;
      }
    }
    if (this.stopped) return;
    await Promise.all([this.read(), this.readNotes()]);
    await this.here();
    this.schedule();
  }

  schedule() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.stopped) return;
    const workspaceEvery = !this.visible ? this.t.hiddenMs : this.role === 'host' ? this.t.hostMs : this.t.followMs;
    this.timers = [setInterval(() => this.readNotes(), this.visible ? this.t.notesMs : this.t.hiddenMs)];
    if (this.workspaceId) this.timers.push(setInterval(() => this.read(), workspaceEvery), setInterval(() => this.here(), this.t.hereMs));
  }

  /** Read less often while the page is hidden; read at once when it shows again. */
  setVisible(visible) {
    if (this.visible === Boolean(visible)) return;
    this.visible = Boolean(visible);
    this.schedule();
    if (this.visible) {
      this.read();
      this.readNotes();
    }
  }

  /** The workspace doc: the host's snapshot and who is here. */
  read() {
    if (this.reading || this.stopped || !this.workspaceId) return this.reading || Promise.resolve();
    this.reading = (async () => {
      try {
        const doc = await this.client.getDoc(this.workspaceId, { fields: WORKSPACE_FIELDS });
        const ws = readWorkspace(doc);
        this.lastRead = ws;
        this.regions = ws.names;
        this.set({ status: 'live', snapshot: ws.snapshot, people: this.peopleIn(ws.presence), canEdit: ws.canEdit, error: '', at: this.now() });
      } catch (e) {
        if (lostAccess(e)) {
          this.set({
            status: 'error',
            error: this.state.snapshot
              ? 'You no longer have access to this shared call.'
              : "You don't have access to this call's workspace yet. Ask the host to share the call with you from Smile & Wave.",
          });
        }
        else this.set({ error: `Could not refresh the shared call: ${e?.message || e}` });
      } finally {
        this.reading = null;
      }
    })();
    return this.reading;
  }

  // The call notes doc with its comment threads. Google takes the first view
  // for anyone who may see comments; the second is the explicit one for editors.
  async readNotesDoc() {
    const modes = [
      { commentsViewMode: 'COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS', suggestionsViewMode: 'DEFAULT_FOR_CURRENT_ACCESS' },
      { commentsViewMode: 'COMMENTS_VIEW_MODE_INCLUDED', suggestionsViewMode: 'SUGGESTIONS_INLINE' },
      null, // no comments at all
    ];
    for (let i = this.commentsMode; i < modes.length; i += 1) {
      try {
        const doc = await this.client.getDoc(this.notesId, { includeTabsContent: 'true', ...(modes[i] || {}), fields: NOTES_FIELDS });
        if (i !== this.commentsMode) this.commentsMode = i;
        if (!modes[i] && this.state.commentsOn) this.set({ commentsOn: false });
        return doc;
      } catch (e) {
        if (e?.status !== 400 || i === modes.length - 1) throw e;
      }
    }
    return null;
  }

  /** Take a fresh read of the call notes doc: comments, and team notes unless a save is on its way. */
  takeNotesDoc(doc) {
    const found = findTeamNotes(firstTabBody(doc));
    const canEdit = Boolean(doc?.revisionId);
    const comments = Array.isArray(doc?.comments) ? readComments(doc) : this.commentsMode < 2 ? [] : this.state.comments;
    const notes = { ...this.state.notes, title: doc?.title || this.state.notes.title };
    if (this.flushing) {
      this.set({ comments, notes });
      return found;
    }
    this.base = found ? { text: found.text, start: found.start, revisionId: doc.revisionId || '' } : null;
    this.baseStale = false;
    if (this.local !== null && found) this.local = rebase(this.basis, this.local, found.text); // others' edits, under what this person is typing
    this.basis = found?.text ?? '';
    const why = !found ? 'This doc has no “Your notes” section.' : !canEdit ? 'Only people who can edit the call notes can write here.' : found.why;
    this.set({ comments, notes });
    this.setNotes({ text: this.local ?? found?.text ?? '', found: Boolean(found), editable: Boolean(found?.editable && canEdit), why });
    return found;
  }

  readNotes() {
    if (this.readingNotes || this.stopped) return this.readingNotes || Promise.resolve();
    this.readingNotes = (async () => {
      try {
        this.takeNotesDoc(await this.readNotesDoc());
      } catch (e) {
        if (lostAccess(e)) this.set({ commentsOn: false, error: 'You can follow this call but not open its notes doc.' });
      } finally {
        this.readingNotes = null;
      }
    })();
    return this.readingNotes;
  }

  /** This person typed in the team notes: saved once they pause (or on flushNotes()). */
  editNotes(text) {
    if (!this.state.teamNotes.editable || this.stopped) return;
    const next = String(text ?? '').replace(/\r\n?/g, '\n');
    if (next === (this.local ?? this.basis)) return;
    this.local = next;
    this.setNotes({ text: next });
    clearTimeout(this.notesTimer);
    this.notesTimer = setTimeout(() => this.flushNotes(), this.t.notesIdleMs);
  }

  /** Save what was typed: the smallest change, merged by Google with everyone else's. */
  flushNotes() {
    clearTimeout(this.notesTimer);
    if (this.flushing) return this.flushing; // it saves anything typed meanwhile before it ends
    if (this.local === null || this.stopped) return Promise.resolve();
    this.flushing = (async () => {
      try {
        while (this.local !== null && !this.stopped) {
          if (!this.base || this.baseStale) {
            const doc = await this.readNotesDoc();
            const found = findTeamNotes(firstTabBody(doc));
            if (!found) throw new Error('“Your notes” is gone from the doc.');
            this.local = rebase(this.basis, this.local, found.text);
            this.basis = found.text;
            this.base = { text: found.text, start: found.start, revisionId: doc.revisionId || '' };
            this.baseStale = false;
          }
          const sent = this.local;
          const requests = teamNotesRequests(this.base.start, this.base.text, sent);
          if (requests.length) {
            this.setNotes({ saving: true });
            await this.client.batchUpdate(this.notesId, requests, this.base.revisionId);
          }
          // Saved: what is typed from now on is relative to `sent`.
          this.basis = sent;
          if (this.local === sent) this.local = null;
          this.baseStale = true;
          const doc = await this.readNotesDoc();
          const found = findTeamNotes(firstTabBody(doc));
          if (!found) throw new Error('“Your notes” is gone from the doc.');
          if (this.local !== null) this.local = rebase(this.basis, this.local, found.text);
          this.basis = found.text;
          this.base = { text: found.text, start: found.start, revisionId: doc.revisionId || '' };
          this.baseStale = false;
          this.set({ comments: Array.isArray(doc?.comments) ? readComments(doc) : this.state.comments });
          this.setNotes({ text: this.local ?? found.text, saving: false, savedAt: this.now(), error: '' });
        }
        clearTimeout(this.notesTimer); // what was typed meanwhile is saved already
      } catch (e) {
        this.baseStale = true; // read again before the next try
        const lost = lostAccess(e);
        this.setNotes({ saving: false, error: lost ? 'You can no longer edit these notes.' : `Could not save the notes: ${e?.message || e}`, ...(lost ? { editable: false } : {}) });
        if (!lost && !this.stopped) this.notesTimer = setTimeout(() => this.flushNotes(), 5000);
      } finally {
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  /** Who is here: the doc's presence, with this person as they last said (they know best). */
  peopleIn(presence) {
    const list = presence.filter((p) => p.id !== this.me.id);
    if (this.hereAt) list.push({ id: this.me.id, name: this.me.name, role: this.role, at: this.hereAt });
    const { seen, people } = trackPresence(this.seen, list, { now: this.now(), freshMs: this.t.freshMs, me: this.me.id });
    this.seen = seen;
    return people;
  }

  /** Renew this person's presence (when they may edit the workspace doc). */
  async here({ left = false } = {}) {
    if (this.stopped && !left) return;
    const ws = this.lastRead;
    if (!ws?.canEdit || !this.workspaceId) return;
    const name = `${HERE_PREFIX}${this.me.id}`;
    const at = this.now();
    const text = encodeRegion({ v: 1, kind: HERE_KIND, name: this.me.name, role: this.role, at, ...(left ? { left: true } : {}) });
    try {
      if (this.regions.has(name)) {
        await this.client.batchUpdate(this.workspaceId, [{ replaceNamedRangeContent: { namedRangeName: name, text } }]);
      } else {
        await this.client.batchUpdate(this.workspaceId, appendRegionRequests(ws.endIndex, name, text), ws.revisionId);
        this.regions.add(name);
      }
      this.hereAt = left ? 0 : at;
      if (!left) this.set({ people: this.peopleIn(ws.presence) });
    } catch {
      /* presence is best effort; the next read shows how things stand */
    }
  }

  /** Where new comments are anchored: the call notes doc's title. */
  async anchorRange() {
    if (this.anchor) return this.anchor;
    const doc = await this.client.getDoc(this.notesId, { fields: 'body(content(startIndex,endIndex,paragraph(paragraphStyle(namedStyleType))))' });
    const paras = paragraphsOf(doc.body).filter((x) => x.end - x.start > 1);
    const p = paras.find((x) => x.style === 'TITLE') || paras[0];
    if (!p) throw new Error('The call notes doc is empty.');
    this.anchor = { startIndex: p.start, endIndex: p.end - 1 };
    return this.anchor;
  }

  async commentRequest(requests) {
    try {
      const r = await this.client.batchUpdate(this.notesId, requests);
      if (r?.commentUpdateState === 'ALL_FAILED_UNKNOWN_REASON') throw new Error('Google Docs did not save the comment.');
      return r;
    } catch (e) {
      if (lostAccess(e)) {
        this.set({ canComment: false });
        throw new Error('You can follow this call but not comment on it. Ask the host for comment access.');
      }
      throw e;
    }
  }

  /** A new comment thread, about the call or about one map element ({ type, name }). */
  async comment({ text, target = null }) {
    const body = String(text || '').trim();
    if (!body) throw new Error('Write a comment first.');
    const content = fitBytes(`${target ? elementTag(target) : ''}${body}`);
    try {
      await this.commentRequest([{ insertComment: { range: await this.anchorRange(), content } }]);
    } catch (e) {
      if (e?.status !== 400 || !this.anchor) throw e;
      this.anchor = null; // the title moved: find it again, once
      await this.commentRequest([{ insertComment: { range: await this.anchorRange(), content } }]);
    }
    await this.readNotes();
  }

  async reply(commentId, text) {
    const body = String(text || '').trim();
    if (!body) throw new Error('Write a reply first.');
    await this.commentRequest([{ addCommentReply: { commentId, post: { content: fitBytes(body) } } }]);
    await this.readNotes();
  }

  async resolve(commentId, { reopen = false } = {}) {
    await this.commentRequest([{ addCommentReply: { commentId, post: { commentAction: reopen ? 'REOPEN' : 'RESOLVE' } } }]);
    await this.readNotes();
  }

  /** Stop: save what was typed, say this person left (best effort). */
  async stop() {
    if (this.stopped) return;
    if (this.local !== null) await this.flushNotes().catch(() => {});
    this.stopped = true;
    clearTimeout(this.notesTimer);
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await this.here({ left: true });
  }
}
