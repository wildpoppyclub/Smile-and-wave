// The workspace together: who else has it open, sharing the call, comments,
// team notes and following someone else's call. Pure helpers, no DOM, so they
// can be tested in Node; collab.js draws what these return. What they read
// came out of Google Docs other people can write to, so it is cleaned here and
// only ever shown as text.

import { ROLES, docIdFromLink } from '../lib/gdocs.js';
import { ELEMENT_LABELS } from '../lib/workspace-share.js';
import { posMap } from '../lib/team-notes.js';

export const MAX_FACES = 5;
export const FOLLOW_KEY = 'workspaceFollow';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Bidi controls (right-to-left overrides) could make someone's text read as something else.
const clean = (v, max = 200) => String(v ?? '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const pad = (n) => String(n).padStart(2, '0');

// ---------- people ----------

/** "Priya Shah" → "PS", "priya" → "P", "sam.lee" → "SL". */
export function initials(name) {
  const words = clean(name).replace(/[._@]+/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = [...words[0]][0];
  const last = words.length > 1 ? [...words[words.length - 1]][0] : '';
  return `${first}${last}`.toUpperCase();
}

/** A hue (0-359) from a presence id, the same on every page. */
export function avatarHue(id) {
  let x = 0x811c9dc5;
  for (const ch of String(id || '')) {
    x ^= ch.codePointAt(0);
    x = Math.imul(x, 0x01000193) >>> 0;
  }
  return x % 360;
}

/**
 * A person's colour, from their name: the name is the one thing the toolbar,
 * comments and Share all know, so the same person looks the same in each.
 */
export function personHue(name) {
  return avatarHue(clean(name, 80).toLowerCase() || '?');
}

/** "Priya Shah · host", "Sam Lee (you)". */
export function personTitle(p) {
  return `${clean(p?.name, 60) || 'Someone'}${p?.role === 'host' ? ' · host' : ''}${p?.me ? ' (you)' : ''}`;
}

/**
 * Who to draw in the toolbar: at most `max` faces in all, the last one "+n"
 * when there are more. `label` says it all, for screen readers.
 */
export function faces(people, max = MAX_FACES) {
  const list = Array.isArray(people) ? people.filter((p) => p && p.id) : [];
  const room = list.length > max ? Math.max(1, max - 1) : list.length;
  const shown = list.slice(0, room).map((p) => ({
    id: String(p.id), initials: initials(p.name), hue: personHue(p.name), title: personTitle(p), host: p.role === 'host', me: Boolean(p.me),
  }));
  const rest = list.slice(room);
  const label = list.length
    ? `${list.length === 1 ? '1 person' : `${list.length} people`} here: ${list.map(personTitle).join(', ')}`
    : '';
  return { shown, more: rest.length, moreTitle: rest.map(personTitle).join(', '), label };
}

// ---------- times ----------

/** "just now", "4 min ago", "2 h ago", "yesterday", "7 Dec", "7 Dec 2025". */
export function relTime(ms, now = Date.now()) {
  const t = Number(ms);
  if (!t) return '';
  const s = (now - t) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  const d = new Date(t);
  const n = new Date(now);
  if (s < 86400 && d.getDate() === n.getDate()) return `${Math.floor(s / 3600)} h ago`;
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'yesterday';
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === n.getFullYear() ? '' : ` ${d.getFullYear()}`}`;
}

/** "7 Dec 2026, 14:05", for tooltips. */
export function fullTime(ms) {
  const d = new Date(Number(ms));
  if (!Number(ms) || Number.isNaN(d.getTime())) return '';
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---------- comments ----------

/** The latest time anything happened in a thread. */
export function lastActivity(t) {
  return Math.max(Number(t?.at) || 0, ...(Array.isArray(t?.replies) ? t.replies : []).map((r) => Number(r?.at) || 0));
}

/** Open threads newest first; resolved ones by their latest activity, newest first. */
export function threadGroups(threads) {
  const list = Array.isArray(threads) ? threads.filter((t) => t && t.id) : [];
  const open = list.filter((t) => t.status !== 'resolved').sort((a, b) => (b.at || 0) - (a.at || 0));
  const resolved = list.filter((t) => t.status === 'resolved').sort((a, b) => lastActivity(b) - lastActivity(a));
  return { open, resolved };
}

/** Did someone else write in this thread after `since`? */
export function isNewTo(t, since) {
  const s = Number(since) || 0;
  if (!t.me && (Number(t.at) || 0) > s) return true;
  return (Array.isArray(t.replies) ? t.replies : []).some((r) => !r.me && (Number(r.at) || 0) > s);
}

/** How many threads have something new from someone else since `since`. */
export function unseenCount(threads, since) {
  return (Array.isArray(threads) ? threads : []).filter((t) => t && isNewTo(t, since)).length;
}

/** The latest time anything happened in any thread. */
export function newestActivity(threads) {
  return Math.max(0, ...(Array.isArray(threads) ? threads : []).map(lastActivity));
}

/** What a reply did: resolved or reopened the thread (Google Docs keeps those as replies). */
export function replyAction(r) {
  return r?.action === 'resolve' ? 'marked resolved' : r?.action === 'reopen' ? 'reopened' : '';
}

/** A comment's map element as a comment target, when it can be one. */
export function commentTarget(type, name) {
  const n = clean(name, 120);
  return ELEMENT_LABELS[type] && n ? { type, name: n } : null;
}

/** "Capability · Claim Settlement". */
export function targetLabel(target) {
  if (!target) return '';
  return `${ELEMENT_LABELS[target.type] || 'Map'} · ${clean(target.name, 120)}`;
}

// ---------- sharing ----------

/**
 * The people a call's notes are shared with, for the Share dialog: the owner
 * first, then by name. Only the owner's row can't be removed.
 */
export function shareRows(shares) {
  const rows = (Array.isArray(shares) ? shares : []).filter((p) => p && p.id).map((p) => {
    const owner = p.role === 'owner';
    const email = clean(p.emailAddress, 200);
    let who = clean(p.displayName, 80) || email;
    if (p.type === 'anyone') who = 'Anyone with the link';
    else if (p.type === 'domain') who = `Anyone at ${clean(p.domain, 120) || 'your organization'}`;
    return {
      id: String(p.id), who: who || 'Someone', email: email && email !== who ? email : '',
      role: String(p.role || ''), roleLabel: owner ? 'Owner' : ROLES[p.role] || clean(p.role, 40) || 'Has access', owner, removable: !owner,
    };
  });
  return rows.sort((a, b) => Number(b.owner) - Number(a.owner) || a.who.localeCompare(b.who));
}

/**
 * The note Google sends with the invitation; `follow` when the call can be
 * followed live, `join` its "Join in the browser" link (see ../lib/join-link.js).
 * Well under Drive's limit for the note (gdocs.js cuts it at 1,000 characters).
 */
export function shareMessage(name, { follow = true, join = '' } = {}) {
  const who = clean(name, 60) || 'Someone';
  const link = /^https:\/\/\S+$/.test(String(join || '')) && String(join).length <= 400 ? String(join) : '';
  if (follow && link) {
    return `${who} shared the live notes for this call with you. Join in the browser to follow it live, on a phone too, with nothing to install: ${link}\n\nOr in Smile & Wave, choose "Follow a shared call" and paste this doc's link.`;
  }
  return follow
    ? `${who} shared the live notes for this call with you. To follow it live in Smile & Wave, open the workspace, choose "Follow a shared call" and paste this doc's link.`
    : `${who} shared the live notes for this call with you (Smile & Wave).`;
}

/** What the Share dialog says, for a call people can follow live and for one they can't. */
export function shareCopy(follow) {
  return follow
    ? {
      lede: 'The people you add can follow this call live in the Smile & Wave Chrome extension, comment on it, and type in Team notes if they can edit. They get the call notes doc in Google Docs too.',
      hint: 'People follow the call by pasting this link into “Follow a shared call”.',
    }
    : {
      lede: 'The people you add get the call notes doc in Google Docs: they can read it, comment, and type in Team notes if they can edit. This call can’t be followed live, so they won’t see its transcript or map in Smile & Wave. To let people follow your next call, turn on “Let the people I share the notes with follow the call” in Settings ▸ Live notes.',
      hint: 'Send this link to the people you shared the call with.',
    };
}

export function isEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || '').trim());
}

// ---------- team notes ----------

/** The line beside "Team notes": Saving…, Saved, the trouble, or why it can't be edited. */
export function notesStatus(tn, { typedAt = 0 } = {}) {
  if (!tn) return { kind: '', text: '' };
  if (tn.error) return { kind: 'error', text: String(tn.error) };
  if (!tn.found || !tn.editable) return { kind: 'readonly', text: String(tn.why || 'You can read these notes but not change them.') };
  if (tn.saving || typedAt > (Number(tn.savedAt) || 0)) return { kind: 'saving', text: 'Saving…' };
  if (tn.savedAt) return { kind: 'saved', text: 'Saved' };
  return { kind: '', text: '' };
}

/** Where a selection goes when someone else's edit turns `oldText` into `newText`. */
export function keepSelection(sel, oldText, newText) {
  const a = String(oldText ?? '');
  const b = String(newText ?? '');
  const clamp = (n) => Math.max(0, Math.min(a.length, Number(n) || 0));
  const move = posMap(a, b);
  return { start: move(clamp(sel?.start)), end: move(clamp(sel?.end)) };
}

// ---------- which call, and which link ----------

/** Only Google Docs links are opened from what the docs say. */
export function isDocsUrl(url) {
  return /^https:\/\/docs\.google\.com\/\S*$/.test(String(url || ''));
}

/** A pasted link to follow: its doc id, or why it won't do. */
export function parseFollowLink(input) {
  const link = String(input || '').trim();
  if (!link) return { error: 'Paste the link to the call’s Google Doc.' };
  const id = docIdFromLink(link);
  if (!id) return { error: 'That doesn’t look like a Google Docs link. Copy it from the address bar of the call’s doc, or ask the host for it.' };
  return { id, link };
}

/** The workspaceFollow value, when it is one. */
export function followOf(v) {
  if (!v || typeof v !== 'object' || !docIdFromLink(v.link)) return null;
  return { link: String(v.link), title: clean(v.title, 200), at: Number(v.at) || 0 };
}

/**
 * The WorkspaceLink this page should have, or null: the followed call's
 * (as a guest), else this device's own call when it has a Google Doc. `key`
 * changes whenever the link must be made again.
 */
export function linkPlan({ follow = null, callView = null } = {}) {
  if (follow) {
    const notesId = docIdFromLink(follow.link);
    return notesId ? { key: `follow|${notesId}`, notesId, workspaceId: '', role: 'guest', following: true } : null;
  }
  const doc = callView?.doc;
  const notesId = docIdFromLink(doc?.documentId || '');
  if (!notesId) return null;
  const workspaceId = docIdFromLink(doc.workspaceId || '') || '';
  const role = doc.role === 'owner' ? 'host' : 'guest';
  return { key: `${role}|${notesId}|${workspaceId}`, notesId, workspaceId, role, following: false };
}

/** The host's name: from their snapshot, else from who is here. */
export function hostName(state) {
  return clean(state?.snapshot?.host?.name, 60)
    || clean((Array.isArray(state?.people) ? state.people : []).find((p) => p.role === 'host' && !p.me)?.name, 60);
}

/** Has the host shared anything yet? */
export function hasSnapshot(state) {
  return Boolean(state?.snapshot && Number(state.snapshot.at) > 0);
}

/** How long a live call may go without a word from the host before followers are told (the host writes at least once a minute). */
export const STALE_MS = 150000;

/** The host's Smile & Wave has gone quiet mid-call: how long ago it last wrote, in ms, or 0. */
export function hostQuiet(state, now = Date.now()) {
  if (!hasSnapshot(state) || !['live', 'paused'].includes(state.snapshot?.call?.state)) return 0;
  const seen = Number(state.seenAt) || 0;
  return seen && now - seen > STALE_MS ? now - seen : 0;
}

/**
 * The "Following …" banner: who and which call, and how it is going.
 * `google` is { ok, canFollow, followWhy, error } once known.
 */
export function followBanner({ follow, state, google, now = Date.now() }) {
  const host = hostName(state);
  const title = clean(state?.snapshot?.doc?.title || state?.notes?.title || follow?.title, 150);
  const who = host ? `Following ${host}’s call` : 'Following a shared call';
  let note = '';
  let kind = '';
  if (google && !google.ok) { note = google.error || 'Google isn’t connected.'; kind = 'error'; }
  else if (google && !google.canFollow) { note = google.followWhy || 'Following isn’t possible here.'; kind = 'error'; }
  else if (!state || state.status === 'connecting') note = 'Connecting…';
  else if (['missing', 'error', 'lost'].includes(state.status)) { note = state.error || 'Could not open the shared call.'; kind = 'error'; }
  else if (!hasSnapshot(state)) note = `Waiting for ${host || 'the host'} to share the call…`;
  else if (state.error) { note = state.error; kind = 'warn'; }
  else if (hostQuiet(state, now)) {
    const min = Math.max(2, Math.round(hostQuiet(state, now) / 60000));
    note = `Nothing new from ${host || 'the host'}’s Smile & Wave for ${min} minutes: their computer may be asleep or offline. This shows the call as it was.`;
    kind = 'warn';
  }
  return { who, title, note, kind };
}

// ---------- a call nothing is mapping ----------

/** A call's map starts a moment after the call does, and says so on its own: this long into a call, "not running yet" isn't "off". */
export const MAP_START_MS = 10000;

/**
 * What to say while the call that is on isn't being mapped, or null when it is
 * (or no call is on). Nothing more is shared for this than there was: a call
 * that is live or paused, whose map state is missing, ended or another call's,
 * has no map running. A desktop host shares no map state then, the extension
 * host the one that ended; the Ask bar tests the same (ask-bar.js).
 * `own` is this device's map setting once it is read, { on, keyed }: it says
 * why on the host's own page. Someone following can't know why.
 * @returns {{pill: string, title: string, text: string, settings: {hash: string, text: string}|null}|null}
 *   `pill` for the title bar while the call is live, `title` and `text` for a
 *   map view with nothing in it, `settings` the Settings section that helps.
 */
export function mapOffView({ callView = null, live = null, following = false, own = null, now = Date.now() } = {}) {
  if (!callView || !['live', 'paused'].includes(callView.state)) return null;
  const thisCall = !callView.discussionId || !live?.discussionId || live.discussionId === callView.discussionId;
  if (live?.state && live.state !== 'ended' && thisCall) return null;
  const pill = 'Listening · map off';
  if (following) {
    // The host's AI notes can be off too (no Claude key runs neither): then only the transcript moves.
    const still = callView.notes === false ? 'The transcript still updates.' : 'The notes and the transcript still update.';
    return { pill, title: 'The host’s map is off', text: `The host’s enterprise map isn’t on for this call, so nothing is being mapped. ${still}`, settings: null };
  }
  if (now - (Number(callView.startedAt) || 0) < MAP_START_MS) return null;
  if (own && !own.on) {
    return { pill, title: 'The map is off', text: 'The enterprise map is off, so this call isn’t being mapped. Turn it on in Settings ▸ Enterprise map.', settings: { hash: 'map', text: 'Open enterprise map settings' } };
  }
  if (own && !own.keyed) {
    return { pill, title: 'The map needs a Claude key', text: 'This call isn’t being mapped: the enterprise map needs a Claude key. Add one in Settings ▸ API keys.', settings: { hash: 'setup', text: 'Open API key settings' } };
  }
  return {
    pill,
    title: 'This call isn’t being mapped',
    text: 'The enterprise map isn’t running for this call. It is turned on in Settings ▸ Enterprise map, and it needs a Claude key (Settings ▸ API keys).',
    settings: { hash: 'map', text: 'Open enterprise map settings' },
  };
}
