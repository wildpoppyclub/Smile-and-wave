// The "This call" column of the workspace: pure helpers for the AI notes, the
// live transcript and the call's status line. No DOM here, so they can be
// tested in Node; call-column.js draws what these return.

export const NOTE_HEADINGS = ['Summary', 'Decisions', 'Action items', 'Open questions', 'Mood'];
export const MAX_TRANSCRIPT_ROWS = 400;
// A line from the same speaker this soon after their last one continues it.
export const CONTINUE_MS = 90 * 1000;

const HEADING_BY_KEY = new Map(NOTE_HEADINGS.map((t) => [t.toLowerCase(), t]));
const BULLET = /^(?:[•·▪◦‣]\s*|[-*–]\s+|\d{1,2}[.)]\s+)/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const HEAT_LABEL = { tense: 'A bit tense', heated: 'Heated', hot: 'Very heated' };

// Bidi controls (right-to-left overrides) could make someone's text read as something else.
const clean = (v) => String(v ?? '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
const pad = (n) => String(n).padStart(2, '0');

/** One of the five note headings, as written in NOTE_HEADINGS, or ''. */
export function noteHeading(line) {
  const key = clean(line).replace(/^#+\s*/, '').replace(/\*\*/g, '').replace(/\s*:$/, '').trim().toLowerCase();
  return HEADING_BY_KEY.get(key) || '';
}

/** "None yet", "None", "(none)": a heading with nothing to report. */
export function isNoneText(text) {
  return /^\(?\s*none(?:\s+yet)?\s*\.?\s*\)?$/i.test(clean(text));
}

/**
 * The notes-composer's plain text as sections, in order. Each section has its
 * heading ('' for text before the first heading) and its items in order
 * ({ kind: 'p' | 'li', text }), plus the paragraphs and bullets on their own.
 * Lines of one paragraph are joined; a blank line starts a new one.
 */
export function parseNotes(text) {
  const sections = [];
  let cur = null;
  let para = [];
  const open = (heading) => {
    cur = { heading, items: [], paragraphs: [], bullets: [] };
    sections.push(cur);
  };
  const add = (kind, t) => {
    if (!cur) open('');
    cur.items.push({ kind, text: t });
    (kind === 'p' ? cur.paragraphs : cur.bullets).push(t);
  };
  const flush = () => {
    if (para.length) add('p', para.join(' '));
    para = [];
  };
  for (const raw of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = clean(raw);
    if (!line) { flush(); continue; }
    const heading = noteHeading(line);
    if (heading) { flush(); open(heading); continue; }
    if (BULLET.test(line)) {
      flush();
      const t = line.replace(BULLET, '').trim();
      if (t) add('li', t);
      continue;
    }
    para.push(line);
  }
  flush();
  return sections.filter((sec) => sec.heading || sec.items.length);
}

/** "Priya (Claims Desk): send the photos" → owner and the rest, for action items. */
export function splitOwner(text) {
  const t = clean(text);
  const m = /^([^:]{1,48}):\s+(\S.*)$/.exec(t);
  if (!m || /[.!?]/.test(m[1])) return { owner: '', rest: t };
  return { owner: m[1].trim(), rest: m[2] };
}

/** Do two lines say the same words (ignoring case, punctuation and spacing)? */
export function sameWords(a, b) {
  const norm = (s) => String(s ?? '').toLowerCase().replace(/[‘’`´]/g, "'").replace(/[^\p{L}\p{N}']+/gu, ' ').replace(/'/g, '').trim();
  return norm(a) === norm(b);
}

/** Heat (0-10) as a band for colour: '', 'tense', 'heated' or 'hot'. */
export function heatBand(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '';
  if (v >= 7.5) return 'hot';
  if (v >= 5) return 'heated';
  if (v >= 2.5) return 'tense';
  return '';
}

export function heatLabel(band) {
  return HEAT_LABEL[band] || '';
}

/** Local HH:MM, or '' without a time. */
export function clockTime(ms) {
  const n = Number(ms);
  if (!n) return '';
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? '' : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function dayLabel(ms) {
  const d = new Date(Number(ms));
  return Number.isNaN(d.getTime()) ? '' : `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

export function formatCount(n) {
  return Math.max(0, Math.round(Number(n) || 0)).toLocaleString('en-US');
}

/**
 * The last `max` transcript entries as rows to draw, oldest first.
 * For other people the row's text is what you heard (polite) and `said` is
 * what was actually said, only when the words differ. Your own lines (self)
 * are written as said. `cont` marks a line that continues the same speaker's
 * previous one (drawn without its own heading). `key` is stable across
 * updates (the entry's id when it has one). `cut` is how many earlier entries
 * were left out.
 */
export function transcriptRows(entries, max = MAX_TRANSCRIPT_ROWS) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && typeof e === 'object') : [];
  const total = list.length;
  const cut = Math.max(0, total - Math.max(0, Math.floor(max)));
  const rows = [];
  const seen = new Map();
  let prev = null;
  for (let i = cut; i < total; i++) {
    const e = list[i];
    const self = Boolean(e.self);
    const original = clean(e.original);
    const polite = clean(e.polite);
    const text = self ? original || polite : polite || original;
    if (!text) continue;
    const speaker = clean(e.speakerLabel) || (self ? 'You' : 'Someone');
    const at = Number(e.at) || 0;
    const said = !self && polite && original && !sameWords(polite, original) ? original : '';
    const heat = typeof e.heat === 'number' && Number.isFinite(e.heat) ? e.heat : null;
    const band = self ? '' : heatBand(heat);
    const gap = prev ? at - prev.at : -1;
    // A heated line always gets its own heading, with its heat.
    const cont = Boolean(prev && !band && prev.speaker === speaker && prev.self === self && gap >= 0 && gap <= CONTINUE_MS);
    let key = clean(e.id) || `${at}|${speaker}|${original.slice(0, 40)}`;
    const n = seen.get(key) || 0;
    seen.set(key, n + 1);
    if (n) key = `${key}#${n}`;
    prev = { key, at, time: clockTime(at), speaker, self, text, said, heat, band, cont };
    rows.push(prev);
  }
  return { rows, total, cut };
}

/**
 * The call's status line: "Live · since 14:05 · meet.google.com",
 * "Ended · 14:05–14:52 · meet.google.com", or "No call yet".
 */
export function callSummary(callView, now = Date.now()) {
  if (!callView || typeof callView !== 'object') return { state: 'none', text: 'No call yet', title: '' };
  const state = ['live', 'paused', 'ended'].includes(callView.state) ? callView.state : 'ended';
  const start = Number(callView.startedAt) || 0;
  const end = state === 'ended' ? Number(callView.endedAt) || 0 : 0;
  const today = (ms) => new Date(ms).toDateString() === new Date(now).toDateString();
  let when = '';
  if (start) {
    const day = today(start) ? '' : `${dayLabel(start)}, `;
    if (state !== 'ended') when = `since ${day}${clockTime(start)}`;
    else when = end ? `${day}${clockTime(start)}–${clockTime(end)}` : `${day}${clockTime(start)}`;
  }
  const label = { live: 'Live', paused: 'Paused', ended: 'Ended' }[state];
  return { state, text: [label, when, clean(callView.host)].filter(Boolean).join(' · '), title: clean(callView.title) };
}

/**
 * When the map shows a different discussion from the call the notes and
 * transcript belong to: that call's discussion id, and whether it is still on.
 * null when they match, or when the call has no discussion the map knows.
 */
export function callMismatch(callView, shownId, knownIds) {
  const id = clean(callView?.discussionId);
  if (!id || !shownId || id === shownId) return null;
  const known = knownIds instanceof Set ? knownIds.has(id) : Array.isArray(knownIds) && knownIds.includes(id);
  if (!known) return null;
  return { id, live: callView.state === 'live' || callView.state === 'paused' };
}

/** The call's Google Doc, when its link is one (only Google Docs links are opened). */
export function docLink(callView) {
  const url = clean(callView?.doc?.url);
  if (!/^https:\/\/docs\.google\.com\/\S*$/.test(url)) return null;
  return { url, title: clean(callView.doc.title) || 'Google Doc' };
}
