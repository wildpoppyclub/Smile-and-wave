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

import { discussionShare, normalizeMap } from './enterprise-map.js';
import { docIdFromLink, docUrl } from './gdocs.js';
import { diffSize, findTeamNotes, rebase, teamNotesRequests } from './team-notes.js';

export const WORKSPACE_LINK = 'saw-workspace:';
export const HOST_RANGE = 'saw-host';
export const HERE_PREFIX = 'saw-here-';
export const WORKSPACE_KIND = 'saw-workspace';
export const HERE_KIND = 'saw-here';

export const SHARE_TIMING = {
  publishMs: 6000, // the host's snapshot, at most this often and only when it changed
  followMs: 5000, // a follower reads the workspace doc this often while it is on screen
  hostMs: 6000, // the host's own page reads it (who is here, what they ask the map) this often
  hiddenMs: 30000, // either, while the page is hidden
  notesMs: 5000, // the call notes doc (comments and team notes) while the page is on screen
  notesIdleMs: 700, // team notes are saved once typing pauses this long
  hereMs: 30000, // "I'm here", while the page is open
  freshMs: 75000, // presence not renewed for this long is gone
  checkMs: 60000, // the host checks its snapshot's range is there and mirrors sharing
  heartbeatMs: 60000, // the host writes the snapshot this often even when nothing changed, so followers can tell it's still there
  endedMs: 30000, // once the call ended, the workspace doc (only who is here still changes)
  endedNotesMs: 10000, // once the call ended, the call notes doc, slowing to once a minute while nothing changes
  notesWriteMs: 4000, // at most one team notes save this often (Google allows 60 writes a minute per person, for everything)
  maxBackoffMs: 300000, // the longest wait between tries after errors
  startingMs: 60000, // a followed workspace doc whose host hasn't started the call yet is looked at again for this long
};

export const MAX_SHARED_LINES = 300;
export const MAX_SNAPSHOT = 450000; // UTF-16 code units of JSON
const COMMENT_BYTES = 2000; // the API takes up to 2048 UTF-8 bytes

export const WORKSPACE_FIELDS = 'title,revisionId,namedRanges,body(content(startIndex,endIndex,paragraph(elements(startIndex,endIndex,textRun(content)))))';
const NOTES_FIELDS = 'title,revisionId,comments,tabs(tabProperties(tabId,index),documentTab(body(content(startIndex,endIndex,table(rows),paragraph(paragraphStyle(namedStyleType),elements(startIndex,endIndex,textRun(content)))))))';
const GRAY = { color: { rgbColor: { red: 0.42, green: 0.47, blue: 0.47 } } };
const HINT = { italic: true, foregroundColor: GRAY, fontSize: { magnitude: 9, unit: 'PT' } };
const DATA = { foregroundColor: GRAY, fontSize: { magnitude: 6, unit: 'PT' } };

// Bidi controls (right-to-left overrides) could make someone's text read as something else.
const clean = (v, max = 200) => String(v ?? '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

/** How long to wait after `fails` errors in a row: doubling from `base` (at least 5 s), up to `max`. */
export function backoff(base, fails, max = SHARE_TIMING.maxBackoffMs) {
  if (!fails) return base;
  return Math.min(max, Math.max(base, 5000) * 2 ** Math.min(fails - 1, 8));
}

// What went wrong with a request to Google, in plain words.
function trouble(e, what) {
  if (e?.status === 429) return `${what}: Google Docs asked Smile & Wave to slow down. Trying again shortly.`;
  if (!e?.status || e.status >= 500) return `${what}: Google Docs isn't answering right now. Trying again shortly.`;
  return `${what}: ${clean(e?.message || e, 160)}`;
}

// Google answered no, so the request did nothing (unlike a timeout or a 5xx).
const definite = (e) => e?.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;

export const NO_COMMENTING = "You can't comment on this call. Ask the host for comment access.";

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

// A snapshot as read: only what the page uses, capped as the host caps it.
// Anyone who can edit the workspace doc could have written it (the people the
// host lets edit the call notes, who could change the notes doc as much).
function cleanSnapshot(v) {
  if (!v || typeof v !== 'object') return null;
  const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  const text = (x, max) => String(x ?? '').slice(0, max);
  const call = obj(v.call);
  const lines = (Array.isArray(v.lines) ? v.lines : []).slice(-MAX_SHARED_LINES).filter((l) => l && typeof l === 'object').map((l) => {
    const line = { at: Number(l.at) || 0, speakerLabel: clean(l.speakerLabel, 60) || 'Speaker', polite: text(l.polite, 4000) };
    if (l.id) line.id = clean(l.id, 60);
    if (l.self) line.self = true;
    if (l.original) line.original = text(l.original, 4000);
    if (Number.isFinite(l.heat)) line.heat = Math.max(0, Math.min(1, l.heat));
    return line;
  });
  return {
    v: 1,
    kind: WORKSPACE_KIND,
    at: Number(v.at) || 0,
    doc: { id: clean(obj(v.doc).id, 200), url: clean(obj(v.doc).url, 300), title: clean(obj(v.doc).title, 200) },
    host: { name: clean(obj(v.host).name, 60) || 'The host' },
    call: {
      state: ['live', 'paused', 'ended'].includes(call.state) ? call.state : 'live',
      startedAt: Number(call.startedAt) || 0,
      endedAt: Number(call.endedAt) || 0,
      title: clean(call.title, 200),
      host: clean(call.host, 120),
      discussionId: clean(call.discussionId, 120),
      notes: Boolean(call.notes),
      transcript: call.transcript !== false,
    },
    notes: text(v.notes, 60000),
    lines,
    linesTotal: Math.max(lines.length, Math.min(1e7, Number(v.linesTotal) || 0)),
    map: v.map && typeof v.map === 'object' ? v.map : null, // cleaned by normalizeMap where it's used (snapshotMap)
    live: v.live && typeof v.live === 'object' ? liveOf(v.live) : null,
  };
}

/** What a workspace doc says: the host's snapshot and everyone's presence. */
export function readWorkspace(doc) {
  const regions = regionsOf(doc);
  let snapshot = null;
  const here = new Map();
  for (const r of regions) {
    if (r.name === HOST_RANGE) {
      const v = cleanSnapshot(decodeRegion(r.text, WORKSPACE_KIND));
      if (v && (!snapshot || v.at > snapshot.at)) snapshot = v;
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
    const m = discussionShare(map, discussionId);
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

export const ASK_STATUSES = ['sending', 'queued', 'working', 'done', 'failed'];
export const MAX_ASK_CHARS = 500;
const MAX_ASKS = 20;

/** Requests to the map ("Ask the map") and how they went, cleaned. */
export function cleanAsks(list, max = MAX_ASKS) {
  return (Array.isArray(list) ? list : []).filter((a) => a && typeof a === 'object' && a.id && a.text).slice(-max).map((a) => ({
    id: clean(a.id, 120),
    who: clean(a.who, 60) || 'Someone',
    text: clean(a.text, MAX_ASK_CHARS),
    at: Number(a.at) || 0,
    status: ASK_STATUSES.includes(a.status) ? a.status : 'queued',
    note: clean(a.note, 200),
  }));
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
    asks: cleanAsks(live.asks),
  };
}

/**
 * What the people following a call asked the map, from their presence: each
 * person's own requests, under their own name. An ask's id starts with its
 * writer's presence id, so nobody can stand in for someone else's.
 */
export function asksIn(presence) {
  const out = [];
  for (const p of presence || []) {
    if (!p?.id || p.role === 'host' || !Array.isArray(p.asks)) continue;
    for (const a of p.asks.slice(-10)) {
      const id = clean(a?.id, 120);
      const text = clean(a?.text, MAX_ASK_CHARS);
      if (!text || !id.startsWith(`${p.id}:`)) continue;
      out.push({ id, who: clean(p.name, 60) || 'Someone', text, at: Number(a.at) || 0 });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The map a follower shows: the snapshot's, cleaned like any stored map. */
export function snapshotMap(snapshot) {
  return snapshot?.map ? normalizeMap(snapshot.map) : null;
}

// ---------------------------------------------------------------------------
// Comments: the call notes doc's own comment threads

export const ELEMENT_LABELS = { enterprise: 'Enterprise', orgUnit: 'Unit', capability: 'Capability', valueStream: 'Value stream', stage: 'Stage' };
const LABEL_TYPES = Object.fromEntries(Object.entries(ELEMENT_LABELS).map(([type, label]) => [label.toLowerCase(), type]));

// An element's name as a tag carries it (no square brackets).
const tagName = (name) => clean(String(name || '').replace(/[[\]]/g, ' '), 100);

/** "[Capability: Credit Check] ": how a comment about a map element starts, in Google Docs too. */
export function elementTag({ type, name } = {}) {
  const n = tagName(name);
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
  const title = clean(doc?.title, 300);
  for (const t of doc?.comments || []) {
    const head = postOf(t.headPost);
    if (!head || !t.commentId) continue;
    const { target, text } = splitTag(head.text);
    out.push({
      ...head,
      id: String(t.commentId),
      postId: head.id,
      status: t.status === 'RESOLVED' ? 'resolved' : 'open',
      quote: clean(t.plainTextQuote, 300) === title ? '' : clean(t.plainTextQuote, 300), // new comments sit on the title
      target,
      text,
      replies: (t.replies || []).map(postOf).filter(Boolean),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The threads about one map element: tagged with it, or left on its name in Google Docs. */
export function commentsAbout(comments, { type, name } = {}) {
  const n = tagName(name).toLowerCase();
  const quoted = clean(name).toLowerCase();
  if (!n) return [];
  return comments.filter((c) => (c.target ? c.target.type === type && tagName(c.target.name).toLowerCase() === n : Boolean(c.quote) && c.quote.toLowerCase() === quoted));
}

/** A comment's text as Google takes it, or an error that says how much to cut. */
export function commentContent(text, max = COMMENT_BYTES) {
  const s = String(text || '');
  const bytes = new TextEncoder().encode(s).length;
  if (bytes <= max) return s;
  const over = Math.max(1, Math.ceil(((bytes - max) * s.length) / bytes));
  throw new Error(`That's too long for a Google Docs comment. Shorten it by about ${over} character${over === 1 ? '' : 's'}.`);
}

// ---------------------------------------------------------------------------
// Making, finding and sharing the workspace doc

// How a workspace doc's name ends. The Meet add-on finds the calls that are on by it (web/web-shim.js).
const WORKSPACE_TITLE = 'Smile & Wave workspace';

/**
 * Requests that turn a new, empty doc into a workspace doc. With `notesId` its
 * first part names the call notes doc already (`at: 0`: nothing shared yet), so
 * someone who opens the workspace doc before the host's first snapshot finds
 * the call and waits for it, instead of finding nothing to follow.
 */
export function workspaceTemplateRequests(notesTitle, notesId = '') {
  const intro = `Smile & Wave keeps the live workspace of “${clean(notesTitle, 150) || 'the call'}” here (the AI notes, recent lines and the enterprise map), so the people the call notes are shared with can follow the call in Smile & Wave. Please leave this doc as it is; comment in the call notes instead.`;
  const doc = notesId ? { doc: { id: notesId, url: docUrl(notesId), title: clean(notesTitle, 200) } } : {};
  const host = encodeRegion({ v: 1, kind: WORKSPACE_KIND, at: 0, ...doc });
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
  const { documentId } = await client.createDoc(`${clean(notesTitle, 150) || 'Call notes'} · ${WORKSPACE_TITLE}`);
  await client.batchUpdate(documentId, workspaceTemplateRequests(notesTitle, notesId));
  await linkWorkspace(client, notesId, documentId);
  return documentId;
}

/**
 * The call behind a Google Docs link, the call notes doc's or the workspace
 * doc's: { notesId, workspaceId, title }, or null when it has no workspace.
 */
export async function locateWorkspace(client, link) {
  return (await lookForWorkspace(client, link)).found;
}

// locateWorkspace's answer as `found`, and when it is null, `starting`: the doc
// is a workspace doc that doesn't say yet which call notes it belongs to (it
// has the host's part, or a workspace doc's name, and nothing more). A
// workspace doc is made in one request and filled in by the next, and Smile &
// Wave before 1.6.14 named the call notes only in its first snapshot: such a
// doc is a call about to start, not a doc with nothing to follow.
async function lookForWorkspace(client, link) {
  const id = docIdFromLink(link);
  if (!id) throw new Error("That doesn't look like a Google Docs link.");
  const doc = await client.getDoc(id, { fields: 'title,namedRanges' });
  const names = Object.keys(doc?.namedRanges || {});
  const pointer = names.find((n) => n.startsWith(WORKSPACE_LINK) && n.length > WORKSPACE_LINK.length);
  if (pointer) return { found: { notesId: id, workspaceId: pointer.slice(WORKSPACE_LINK.length), title: doc.title || '' }, starting: false };
  const hosted = names.includes(HOST_RANGE);
  if (hosted) {
    const { snapshot } = readWorkspace(await client.getDoc(id, { fields: WORKSPACE_FIELDS }));
    const notesId = docIdFromLink(snapshot?.doc?.id || '');
    if (notesId) return { found: { notesId, workspaceId: id, title: snapshot.doc.title || '' }, starting: false };
  }
  return { found: null, starting: hosted || String(doc?.title || '').trim().endsWith(WORKSPACE_TITLE) };
}

const shareKey = (p) => `${p.type}:${String(p.emailAddress || p.domain || '').toLowerCase()}`;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; // one address, roughly; Google has the last word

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
  if (!EMAIL.test(address)) throw new Error('Enter a valid email address.');
  let permission;
  try {
    // Someone who has the notes already gets the new role, not a second invitation.
    const had = (await client.listShares(notesId)).find((p) => p.type === 'user' && String(p.emailAddress || '').toLowerCase() === address.toLowerCase());
    if (had?.role === 'owner') throw new Error(`${address} owns these notes.`);
    if (had) permission = had.role === role ? had : { ...had, ...(await client.updatePermission(notesId, had.id, role)) };
    else permission = await client.share(notesId, { email: address, role, notify, message });
  } catch (e) {
    if (lostAccess(e)) throw new Error('Only the owner of the call notes can share them from Smile & Wave. Use Share in Google Docs instead.');
    throw e;
  }
  if (workspaceId) await mirrorSharing(client, notesId, workspaceId).catch(() => {}); // the host's next check does it otherwise
  return permission;
}

/**
 * Let another Google account of the host's open a call (the Google Meet add-on
 * is signed in as whichever account the meeting uses): it may edit the call
 * notes doc, and the workspace doc is shared alike. No email is sent, and an
 * account that has the notes already keeps the access it has. The notes doc
 * always goes first: mirroring takes off the workspace doc whoever the notes
 * doc doesn't have, and a follower who can open only the workspace doc is
 * told the call is gone.
 * Resolves to 'owner' (the account owns the notes: nothing to do), 'had' (it
 * had the notes; the workspace doc is brought in step) or 'shared'. Rejects
 * with Google's own error (its `status` too) when either doc can't be shared.
 */
export async function shareWithAccount(client, { notesId, workspaceId = '' }, email) {
  const address = String(email || '').trim().toLowerCase();
  if (!EMAIL.test(address)) throw new Error('Enter a valid email address.');
  const had = (await client.listShares(notesId)).find((p) => p.type === 'user' && String(p.emailAddress || '').toLowerCase() === address);
  if (had?.role === 'owner') return 'owner';
  if (!had) await client.addPermission(notesId, { type: 'user', role: 'writer', emailAddress: address }); // addPermission never sends an email
  if (workspaceId) await mirrorSharing(client, notesId, workspaceId);
  return had ? 'had' : 'shared';
}

/**
 * Who the call notes are shared with (the owner included), for a Share dialog.
 * With the workspace doc, its sharing is brought in step first: changes made
 * with Share in Google Docs reach it then even after the call.
 */
export async function workspaceShares(client, notesId, workspaceId = '') {
  try {
    if (workspaceId) await mirrorSharing(client, notesId, workspaceId).catch(() => {});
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
    this.sentAt = 0;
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
    // Unchanged: written again only now and then, so followers can tell the host is still there.
    if (!force && same === this.lastSent && now - this.sentAt < this.t.heartbeatMs) return;
    try {
      await this.client.batchUpdate(this.workspaceId, [{ replaceNamedRangeContent: { namedRangeName: HOST_RANGE, text: encodeRegion({ ...snap, at: now }) } }]);
      this.lastSent = same;
      this.sentAt = now;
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
    } catch (e) {
      this.failed(e);
      return;
    }
    // Sharing is another matter: Drive answers 403 when it is asked too often
    // as well, which says nothing about the workspace doc. A mirror that
    // failed is tried again at the next check, and the call goes on being
    // published meanwhile.
    await mirrorSharing(this.client, this.notesId, this.workspaceId).catch(() => {});
  }

  failed(e) {
    if (lostAccess(e)) {
      this.lost = true;
      clearInterval(this.timer);
      this.emit({ kind: 'workspace', state: 'error', message: "People following the call aren't getting updates: the workspace doc was deleted, or you lost access to it.", at: this.now() });
      return;
    }
    this.failures += 1;
    this.retryAt = this.now() + Math.min(60000, 2000 * 2 ** Math.min(this.failures, 5));
    if (e?.status === 400) this.checkedAt = 0; // its range may be gone: check (and make it again) first
    this.emit({ kind: 'workspace', state: 'error', message: trouble(e, "People following the call aren't getting updates"), at: this.now() });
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
   * @param {'host'|'guest'} [o.role]  the host's page reads the workspace doc less often, and keeps its sharing in step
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
    this.jobs = new Map(); // what runs again and again (see schedule): name → its next run
    this.off = new Set(); // jobs stopped for good: access lost, or not the owner
    this.fails = { ws: 0, notes: 0, start: 0 }; // errors in a row, for backing off
    this.quiet = 0; // reads of the call notes doc in a row in which nothing changed
    this.notesSig = '';
    this.lostAt = 0;
    this.finding = !workspaceId; // start() is still finding the call's workspace: it looks again by itself (see startAgain)
    this.startingAt = 0; // when this page first found the workspace doc with its call not started yet (see start)
    this.seen = new Map();
    this.hereAt = 0; // when this person last said they are here (0: not, or can't)
    this.regions = new Set();
    this.lastRead = null;
    this.snapAt = 0; // the snapshot's own time, and when this page saw it change
    this.anchor = null;
    this.stopped = false;
    this.reading = null;
    this.readingNotes = null;
    this.commentsMode = 0; // which comments view Google took (see readNotesDoc)
    this.commentsHidden = false; // Google won't show this person the comments (they may only view)
    // Team notes: `base` is the doc's notes as last read; `local` what this
    // person typed that isn't in the doc yet, edited from the text `basis`.
    this.base = null;
    this.local = null;
    this.basis = '';
    this.baseStale = true;
    this.unsure = null; // the text a save sent whose answer never came: it may have landed
    this.flushing = null;
    this.notesTimer = null;
    this.wroteAt = 0; // when the last save went out
    this.retryAt = 0; // no save before this, after errors
    this.notesFails = 0;
    this.state = {
      status: 'connecting', // connecting | live | missing (no workspace for this doc) | error | lost (access gone)
      notes: { id: notesId, url: docUrl(notesId), title: '' },
      workspace: workspaceId ? { id: workspaceId, url: docUrl(workspaceId) } : null,
      snapshot: null, // the host's latest snapshot (buildSnapshot), or null
      seenAt: 0, // when this page last saw the snapshot change (its own clock)
      people: [], // who has the workspace open: { id, name, role, me }
      asks: [], // what the people following asked the map (asksIn), for the host to pass on
      comments: [], // readComments(...)
      canEdit: false, // may say it is here (edit access to the workspace doc)
      canComment: true, // until Google says otherwise
      commentsOn: true, // false when Google won't show this person the doc's comments
      commentsWhy: '', // why not, when commentsOn is false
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
    if (this.stopped) return;
    if (!this.workspaceId) {
      this.finding = true;
      try {
        const { found, starting } = await lookForWorkspace(this.client, this.notesId);
        if (!found && starting) {
          // The workspace doc of a call its host hasn't started yet: the first
          // snapshot is a few requests away. Look again for a while, a little
          // later each time as after an error, before calling it unfollowable.
          const now = this.now();
          this.startingAt ||= now;
          const left = this.startingAt + this.t.startingMs - now;
          if (left > 0) {
            if (this.stopped) return;
            this.fails.start += 1;
            this.set({ status: 'connecting', error: '' });
            this.startAgain(Math.min(left, backoff(this.t.followMs, this.fails.start, this.t.maxBackoffMs)));
            return;
          }
        }
        this.fails.start = 0;
        this.finding = false;
        if (!found) {
          // Nothing to follow. A call notes doc's comments and team notes still work.
          this.set({
            status: 'missing',
            error: starting
              ? "Nothing has been shared here yet: the host's Smile & Wave hasn't started this call. Open the link again once the call is on."
              : "This call can't be followed: the host turned following off for it, or started it before Smile & Wave 1.6. Its comments and team notes still work here.",
          });
          await this.readNotes();
          this.schedule();
          return;
        }
        this.notesId = found.notesId;
        this.workspaceId = found.workspaceId;
        this.set({ notes: { id: found.notesId, url: docUrl(found.notesId), title: found.title }, workspace: { id: found.workspaceId, url: docUrl(found.workspaceId) } });
      } catch (e) {
        if (lostAccess(e)) {
          this.finding = false;
          this.set({ status: 'error', error: "Couldn't open that doc. Check the link, and ask the host to share the call with this Google account." });
          return;
        }
        this.fails.start += 1;
        this.set({ status: 'error', error: trouble(e, 'Could not open the shared call') });
        this.startAgain(backoff(this.t.followMs, this.fails.start, this.t.maxBackoffMs));
        return;
      }
    }
    if (this.stopped) return;
    await Promise.all([this.read(), this.readNotes()]);
    await this.here();
    await this.mirror();
    this.schedule();
  }

  // start() once more in `wait` ms: the call isn't there to find yet, or Google didn't answer.
  startAgain(wait) {
    clearTimeout(this.jobs.get('start'));
    this.jobs.delete('start');
    if (this.stopped) return;
    this.jobs.set('start', setTimeout(() => {
      this.jobs.delete('start');
      this.start().catch(() => {});
    }, Math.max(0, wait)));
  }

  /** (Re)start every repeating job, each at the pace things stand at now. */
  schedule() {
    for (const t of this.jobs.values()) clearTimeout(t);
    this.jobs.clear();
    if (this.stopped) return;
    this.loop('notes', () => this.readNotes(), () => this.notesDelay());
    if (!this.workspaceId) return;
    this.loop('ws', () => this.read(), () => this.wsDelay());
    this.loop('here', () => this.here(), () => this.t.hereMs);
    if (this.role === 'host') this.loop('mirror', () => this.mirror(), () => this.t.checkMs);
  }

  // One job: `fn`, again and again, `delay()` ms apart (read when each wait starts).
  loop(name, fn, delay) {
    if (this.stopped || this.off.has(name)) return;
    clearTimeout(this.jobs.get(name));
    this.jobs.set(name, setTimeout(async () => {
      this.jobs.delete(name);
      try {
        await fn();
      } catch {
        /* each job reports its own trouble */
      }
      if (!this.jobs.has(name)) this.loop(name, fn, delay);
    }, Math.max(0, delay())));
  }

  drop(name) {
    this.off.add(name);
    clearTimeout(this.jobs.get(name));
    this.jobs.delete(name);
  }

  ended() {
    return this.state.snapshot?.call?.state === 'ended';
  }

  // The workspace doc: every few seconds while the call is on; only for who is here once it ended.
  wsDelay() {
    const base = this.ended()
      ? (this.visible ? this.t.endedMs : this.t.hiddenMs * 4)
      : !this.visible ? this.t.hiddenMs : this.role === 'host' ? this.t.hostMs : this.t.followMs;
    return backoff(base, this.fails.ws, this.t.maxBackoffMs);
  }

  // The call notes doc: every few seconds while the call is on; after it, slower, and slower still while nothing changes.
  notesDelay() {
    let base = this.visible ? this.t.notesMs : this.t.hiddenMs;
    if (this.ended() || this.state.status === 'missing') {
      base = Math.min(60000, (this.visible ? this.t.endedNotesMs : this.t.hiddenMs * 2) * 2 ** Math.min(3, Math.floor(this.quiet / 6)));
    }
    return backoff(base, this.fails.notes, this.t.maxBackoffMs);
  }

  /** Read less often while the page is hidden; read at once when it shows again. */
  setVisible(visible) {
    if (this.visible === Boolean(visible)) return;
    this.visible = Boolean(visible);
    if (this.visible) {
      this.quiet = 0;
      if (this.commentsHidden) {
        // They may have been given comment access since: ask Google again.
        this.commentsHidden = false;
        this.commentsMode = 0;
      }
      if (this.state.status === 'lost') {
        if (this.now() - this.lostAt >= this.t.endedMs) this.retry();
        return;
      }
    }
    if (this.finding) {
      // Nothing to read yet: start() has its own timer, which scheduling the
      // jobs would end. Back on screen, it looks at once.
      if (this.visible && this.jobs.has('start')) this.startAgain(0);
      return;
    }
    this.schedule();
    if (this.visible) {
      this.read();
      this.readNotes();
    }
  }

  // Access was lost a while ago and the page is back on screen: look once more.
  retry() {
    this.off.clear();
    this.fails = { ws: 0, notes: 0, start: 0 };
    this.lostAt = 0;
    this.set({ status: 'connecting', error: '' });
    this.start().catch(() => {});
  }

  /**
   * Access to the call is gone: say so once, show nothing more of it, and stop
   * asking Google. When only the workspace doc went, the call notes doc
   * (comments, team notes) may still be there: it is read once more to see.
   */
  lose(which) {
    const host = this.role === 'host';
    const all = which !== 'ws' || this.off.has('notes');
    for (const name of all ? ['ws', 'here', 'mirror', 'notes'] : ['ws', 'here', 'mirror']) this.drop(name);
    this.hereAt = 0;
    this.lostAt = this.now();
    if (!all) {
      if (host) {
        this.set({ people: [], canEdit: false, error: 'The workspace doc for this call was deleted, or you can no longer open it, so people following the call get no more updates.' });
        return Promise.resolve();
      }
      this.set({
        status: 'missing',
        snapshot: null,
        people: [],
        canEdit: false,
        error: "This call can't be followed any more: its workspace doc was deleted, or the host stopped sharing it with you. Its comments and team notes still work here.",
      });
      return this.readNotes(); // gone too: then all of it is lost
    }
    clearTimeout(this.notesTimer);
    this.notesTimer = null;
    this.set({
      status: 'lost',
      ...(host ? {} : { snapshot: null }),
      people: [],
      comments: [],
      commentsOn: false,
      canComment: false,
      canEdit: false,
      error: host
        ? "This call's Google Doc was deleted, or you can no longer open it."
        : 'You no longer have access to this call: the host stopped sharing it with you, or deleted it.',
    });
    this.setNotes({ editable: false, saving: false, error: '', why: 'You no longer have access to these notes.' });
  }

  /** The workspace doc: the host's snapshot and who is here. */
  read() {
    if (this.reading || this.stopped || !this.workspaceId || this.off.has('ws')) return this.reading || Promise.resolve();
    this.reading = (async () => {
      try {
        const doc = await this.client.getDoc(this.workspaceId, { fields: WORKSPACE_FIELDS });
        if (this.off.has('ws')) return;
        const ws = readWorkspace(doc);
        this.lastRead = ws;
        this.regions = ws.names;
        this.fails.ws = 0;
        // A snapshot whose range was deleted keeps showing until the host writes it again.
        const snapshot = ws.snapshot || this.state.snapshot;
        const at = Number(snapshot?.at) || 0;
        const seenAt = at !== this.snapAt ? this.now() : this.state.seenAt;
        this.snapAt = at;
        this.set({ status: 'live', snapshot, seenAt, people: this.peopleIn(ws.presence), asks: this.role === 'host' ? asksIn(ws.presence) : [], canEdit: ws.canEdit, error: '', at: this.now() });
      } catch (e) {
        if (lostAccess(e) && (this.state.snapshot || this.state.status === 'live')) {
          await this.lose('ws');
          return;
        }
        this.fails.ws += 1;
        this.set(lostAccess(e)
          ? { status: 'error', error: "You don't have access to this call's workspace yet. Ask the host to share the call with you from Smile & Wave." }
          : { error: trouble(e, 'Updates from the call are paused') });
      } finally {
        this.reading = null;
      }
    })();
    return this.reading;
  }

  // The call notes doc with its comment threads. The first view is refused
  // (403) to people who may not see comments; the second is what each person's
  // access allows, for an API that doesn't take the first.
  async readNotesDoc() {
    const modes = [
      { commentsViewMode: 'COMMENTS_VIEW_MODE_INCLUDED', suggestionsViewMode: 'SUGGESTIONS_INLINE' },
      { commentsViewMode: 'COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS', suggestionsViewMode: 'DEFAULT_FOR_CURRENT_ACCESS' },
      null, // no comments at all
    ];
    let hidden = this.commentsHidden;
    for (let i = this.commentsMode; i < modes.length; i += 1) {
      try {
        const doc = await this.client.getDoc(this.notesId, { includeTabsContent: 'true', ...(modes[i] || {}), fields: NOTES_FIELDS });
        this.commentsMode = i;
        this.commentsHidden = hidden;
        return doc;
      } catch (e) {
        if (i === modes.length - 1) throw e;
        if (i === 0 && e?.status === 403) hidden = true; // may only view: read it as they see it
        else if (e?.status !== 400) throw e;
      }
    }
    return null;
  }

  /** A fresh read of the call notes doc: comments, and team notes unless a save is on its way. */
  takeNotesDoc(doc, { own = false } = {}) {
    const found = findTeamNotes(firstTabBody(doc));
    const canEdit = Boolean(doc?.revisionId);
    const hidden = this.commentsHidden || this.commentsMode === 2;
    const comments = hidden ? [] : readComments(doc); // asked for and none came: there are none
    const notes = { ...this.state.notes, title: doc?.title || this.state.notes.title };
    const commentsWhy = this.commentsHidden
      ? "You can only view this call's doc, so Google doesn't show you its comments. Ask the host for comment access."
      : hidden ? "Google Docs didn't send this doc's comments. Open the doc to see them." : '';
    const access = { commentsOn: !hidden, commentsWhy, ...(this.commentsHidden ? { canComment: false } : {}) };
    const sig = JSON.stringify([comments.map((c) => [c.id, c.status, c.text, c.replies.length]), found?.text ?? null]);
    this.quiet = sig === this.notesSig ? this.quiet + 1 : 0;
    this.notesSig = sig;
    if (this.flushing && !own) {
      this.set({ comments, notes, ...access });
      return found;
    }
    const pending = this.local !== null || this.unsure !== null;
    if (found) this.adopt(found, doc.revisionId);
    else {
      this.base = null;
      this.baseStale = true;
    }
    const why = !found ? 'This doc has no “Your notes” section.' : !canEdit ? 'Only people who can edit the call notes can write here.' : found.why;
    const settled = this.local === null && this.unsure === null; // nothing left to save: an old error is over
    if (settled) {
      this.notesFails = 0;
      this.retryAt = 0;
    }
    // What was waiting to be saved is in the doc already (a save whose answer was lost): it is saved.
    const landed = pending && settled ? { savedAt: this.now() } : {};
    this.set({ comments, notes, ...access });
    this.setNotes({ text: this.local ?? found?.text ?? '', found: Boolean(found), editable: Boolean(found?.editable && canEdit), why, ...(settled ? { error: '', ...landed } : {}) });
    return found;
  }

  // The doc's notes as just read become the base: what this person typed and
  // hasn't saved is replayed on top of them.
  adopt(found, revisionId) {
    if (this.unsure !== null) {
      // A save whose answer never came landed if the doc is closer to it than to the text before it.
      if (diffSize(this.unsure, found.text) < diffSize(this.basis, found.text)) this.basis = this.unsure;
      this.unsure = null;
    }
    if (this.local !== null) {
      this.local = rebase(this.basis, this.local, found.text);
      if (this.local === found.text) this.local = null;
    }
    this.basis = found.text;
    this.base = { text: found.text, start: found.start, revisionId: revisionId || '' };
    this.baseStale = false;
  }

  readNotes() {
    if (this.readingNotes || this.stopped || this.off.has('notes')) return this.readingNotes || Promise.resolve();
    this.readingNotes = (async () => {
      try {
        const doc = await this.readNotesDoc();
        if (this.off.has('notes')) return;
        this.takeNotesDoc(doc);
        this.fails.notes = 0;
      } catch (e) {
        if (lostAccess(e)) this.lose('notes');
        else this.fails.notes += 1; // read again later, a little later each time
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
    this.quiet = 0;
    this.setNotes({ text: next });
    this.saveSoon();
  }

  // A save once typing pauses: at most one every notesWriteMs (Google allows
  // 60 writes a minute per person, for everything), later after errors.
  saveSoon() {
    clearTimeout(this.notesTimer);
    const now = this.now();
    const wait = Math.max(this.t.notesIdleMs, this.wroteAt + this.t.notesWriteMs - now, this.retryAt - now);
    this.notesTimer = setTimeout(() => {
      this.notesTimer = null;
      this.flushNotes();
    }, wait);
  }

  /**
   * Save what was typed: the smallest change, merged by Google with everyone
   * else's. `urgent` (closing, switching calls) doesn't wait its turn.
   */
  flushNotes({ urgent = false } = {}) {
    clearTimeout(this.notesTimer);
    this.notesTimer = null;
    if (this.flushing) return this.flushing; // what is typed meanwhile is saved next
    if (this.local === null || this.stopped || !this.state.teamNotes.editable) return Promise.resolve();
    if (!urgent && this.now() < Math.max(this.wroteAt + this.t.notesWriteMs, this.retryAt)) {
      this.saveSoon();
      return Promise.resolve();
    }
    this.flushing = (async () => {
      let saved = false;
      let lost = false;
      try {
        if (!this.base || this.baseStale) {
          if (!this.takeNotesDoc(await this.readNotesDoc(), { own: true })) throw new Error('“Your notes” is gone from the doc.');
        }
        if (this.local === null) { // it was in the doc already (a save whose answer was lost)
          this.setNotes({ saving: false, savedAt: this.now(), error: '' });
          return;
        }
        const sent = this.local;
        const requests = teamNotesRequests(this.base.start, this.base.text, sent);
        if (requests.length) {
          this.setNotes({ saving: true });
          this.unsure = sent;
          this.wroteAt = this.now();
          // keepalive: a save on its way when the page closes still lands.
          await this.client.batchUpdate(this.notesId, requests, this.base.revisionId, { keepalive: true });
        }
        saved = true;
        this.unsure = null;
        this.basis = sent; // what is typed from now on is relative to `sent`
        if (this.local === sent) this.local = null;
        this.baseStale = true;
        this.notesFails = 0;
        this.retryAt = 0;
        this.setNotes({ saving: false, savedAt: this.now(), error: '' });
        // The merged text, and the revision the next save is based on.
        if (!this.takeNotesDoc(await this.readNotesDoc(), { own: true })) throw new Error('“Your notes” is gone from the doc.');
      } catch (e) {
        this.baseStale = true; // read again before the next try
        if (definite(e)) this.unsure = null; // Google refused it, so it didn't land
        if (saved) {
          this.setNotes({ saving: false }); // saved; only the read after it failed, and the next read catches up
        } else {
          lost = lostAccess(e);
          this.notesFails += 1;
          this.retryAt = this.now() + backoff(5000, this.notesFails, 60000);
          this.setNotes({
            saving: false,
            error: lost ? 'You can no longer edit these notes.' : trouble(e, 'Could not save the notes'),
            ...(lost ? { editable: false } : {}),
          });
        }
      } finally {
        this.flushing = null;
      }
      if (this.local !== null && !this.stopped && !lost && !this.notesTimer) this.saveSoon(); // typed meanwhile, or try again
    })();
    return this.flushing;
  }

  /** Typed text that would be lost if the page closed now (see leave). */
  unsaved() {
    if (this.local === null || !this.state.teamNotes.editable) return false;
    if (this.flushing) return this.local !== this.unsure; // the save on its way lands anyway
    return this.baseStale || !this.base || this.unsure !== null;
  }

  /** Who is here: the doc's presence, with this person as they last said (they know best). */
  peopleIn(presence) {
    const list = presence.filter((p) => p.id !== this.me.id);
    if (this.hereAt) list.push({ id: this.me.id, name: this.me.name, role: this.role, at: this.hereAt });
    const { seen, people } = trackPresence(this.seen, list, { now: this.now(), freshMs: this.t.freshMs, me: this.me.id });
    this.seen = seen;
    return people;
  }

  hereText(left) {
    const asks = left || !this.myAsks?.length ? {} : { asks: this.myAsks };
    return encodeRegion({ v: 1, kind: HERE_KIND, name: this.me.name, role: this.role, at: this.now(), ...asks, ...(left ? { left: true } : {}) });
  }

  /**
   * Ask the host's map something (a follower): the request goes in this
   * person's presence, which the host's page reads every few seconds and
   * passes to its map. Needs edit access to the workspace doc, like presence.
   * @returns {Promise<{ok: boolean, id?: string, error?: string}>}
   */
  async ask(text) {
    const t = clean(text, MAX_ASK_CHARS);
    if (!t) return { ok: false, error: 'Type what the map should do.' };
    if (this.role === 'host') return { ok: false, error: 'The host asks its own map.' };
    if (!this.workspaceId || !this.lastRead) return { ok: false, error: 'Still connecting to the call. Try again in a moment.' };
    if (!this.lastRead.canEdit) return { ok: false, error: 'Asking the map needs edit access to this call. Ask the host to share it with you as an editor.' };
    const id = `${this.me.id}:${this.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    this.myAsks = [...(this.myAsks || []), { id, text: t, at: this.now() }].slice(-10);
    if (!(await this.here())) {
      this.myAsks = this.myAsks.filter((a) => a.id !== id);
      return { ok: false, id, error: "Couldn't send that to the call. Try again." };
    }
    return { ok: true, id };
  }

  /** Renew this person's presence (when they may edit the workspace doc). */
  async here({ left = false } = {}) {
    if ((this.stopped && !left) || this.off.has('here')) return false;
    const ws = this.lastRead;
    if (!ws?.canEdit || !this.workspaceId) return false;
    const name = `${HERE_PREFIX}${this.me.id}`;
    const at = this.now();
    const text = this.hereText(left);
    try {
      if (this.regions.has(name)) {
        await this.client.batchUpdate(this.workspaceId, [{ replaceNamedRangeContent: { namedRangeName: name, text } }]);
      } else {
        await this.client.batchUpdate(this.workspaceId, appendRegionRequests(ws.endIndex, name, text), ws.revisionId);
        this.regions.add(name);
      }
      this.hereAt = left ? 0 : at;
      if (!left) this.set({ people: this.peopleIn(ws.presence) });
      return true;
    } catch (e) {
      if (e?.status === 400) this.regions.delete(name); // its range is gone: made again next time
      /* presence is best effort; the next read shows how things stand */
      return false;
    }
  }

  /**
   * The host's page keeps the workspace doc shared like the call notes doc,
   * so a change made with Share in Google Docs after the call reaches it too.
   */
  async mirror() {
    if (this.role !== 'host' || !this.workspaceId || this.stopped || this.off.has('mirror')) return;
    try {
      await mirrorSharing(this.client, this.notesId, this.workspaceId);
    } catch (e) {
      if (lostAccess(e)) this.drop('mirror'); // not the owner: only the owner can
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
      this.quiet = 0;
      return r;
    } catch (e) {
      if (lostAccess(e)) {
        this.set({ canComment: false });
        throw new Error(NO_COMMENTING);
      }
      throw e;
    }
  }

  /** A new comment thread, about the call or about one map element ({ type, name }). */
  async comment({ text, target = null }) {
    const body = String(text || '').trim();
    if (!body) throw new Error('Write a comment first.');
    const content = commentContent(`${target ? elementTag(target) : ''}${body}`);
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
    await this.commentRequest([{ addCommentReply: { commentId, post: { content: commentContent(body) } } }]);
    await this.readNotes();
  }

  async resolve(commentId, { reopen = false } = {}) {
    await this.commentRequest([{ addCommentReply: { commentId, post: { commentAction: reopen ? 'REOPEN' : 'RESOLVE' } } }]);
    await this.readNotes();
  }

  stopJobs() {
    clearTimeout(this.notesTimer);
    this.notesTimer = null;
    for (const t of this.jobs.values()) clearTimeout(t);
    this.jobs.clear();
  }

  /** Stop: save what was typed, say this person left (best effort). */
  async stop() {
    if (this.stopped) return;
    for (let i = 0; i < 3 && (this.local !== null || this.flushing) && !this.stopped; i += 1) {
      await this.flushNotes({ urgent: true }).catch(() => {});
    }
    this.stopped = true;
    this.stopJobs();
    await this.here({ left: true });
  }

  /**
   * The page is closing: what was typed and "left" go out at once, in requests
   * the browser finishes after the page is gone (client.sendNow). Best effort:
   * a save already on its way can't be followed up, so unsaved() says so first.
   */
  leave() {
    if (this.stopped) return;
    this.stopped = true;
    this.stopJobs();
    const send = typeof this.client.sendNow === 'function' ? (id, requests, rev) => this.client.sendNow(id, requests, rev) : null;
    if (!send) return;
    if (this.local !== null && this.base && !this.baseStale && !this.flushing && this.unsure === null && this.state.teamNotes.editable) {
      const requests = teamNotesRequests(this.base.start, this.base.text, this.local);
      if (requests.length) send(this.notesId, requests, this.base.revisionId);
    }
    const name = `${HERE_PREFIX}${this.me.id}`;
    if (this.hereAt && this.workspaceId && this.regions.has(name)) {
      send(this.workspaceId, [{ replaceNamedRangeContent: { namedRangeName: name, text: this.hereText(true) } }]);
    }
  }
}
