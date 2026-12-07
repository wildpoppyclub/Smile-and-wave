// "Your notes" in the call notes doc, edited together: in Google Docs and in
// every open workspace. An edit goes to Google as the smallest change, made
// against the revision it was based on (writeControl.targetRevisionId), so
// Google merges it with whatever others typed meanwhile, the way it merges
// people typing in the doc. Edits made while one is on its way are replayed
// on top of what the doc holds once it lands.

export const YOUR_NOTES = 'Your notes';
const HINT_START = 'Everyone on the doc can type here';
const OBJECT = '￼'; // stands for anything that isn't text (a chip, an image), one index each

/** The body's structural elements as { start, end, kind, style, text }. */
export function blocksOf(body) {
  const out = [];
  let prev = 0;
  for (const el of body?.content || []) {
    const start = el.startIndex ?? prev;
    const end = el.endIndex ?? start;
    prev = end;
    if (el.paragraph) {
      let text = '';
      let at = start;
      for (const pe of el.paragraph.elements || []) {
        const s = pe.startIndex ?? at;
        const e = pe.endIndex ?? s;
        if (s > at) text += OBJECT.repeat(s - at);
        const t = pe.textRun?.content;
        text += typeof t === 'string' && t.length === e - s ? t : OBJECT.repeat(Math.max(0, e - s));
        at = e;
      }
      if (end > at) text += OBJECT.repeat(end - at);
      out.push({ start, end, kind: 'paragraph', style: el.paragraph.paragraphStyle?.namedStyleType || '', text });
    } else {
      out.push({ start, end, kind: el.table ? 'table' : start === 0 ? 'start' : 'other', style: '', text: '' });
    }
  }
  return out;
}

const isHeading = (b) => b.kind === 'paragraph' && (/^HEADING_\d$/.test(b.style) || b.style === 'TITLE' || b.style === 'SUBTITLE');

/**
 * The editable part of "Your notes": the paragraphs between its heading (and
 * the hint under it) and the next heading. `text` has no final newline: the
 * last paragraph's newline stays, so the next heading is never touched.
 * @returns {{start:number, text:string, editable:boolean, why:string}|null} null when the doc has no "Your notes"
 */
export function findTeamNotes(body) {
  const blocks = blocksOf(body);
  const h = blocks.findIndex((b) => isHeading(b) && b.text.trim() === YOUR_NOTES);
  if (h < 0) return null;
  let i = h + 1;
  if (blocks[i]?.kind === 'paragraph' && !isHeading(blocks[i]) && blocks[i].text.startsWith(HINT_START)) i += 1;
  const section = [];
  for (; i < blocks.length && !isHeading(blocks[i]); i += 1) section.push(blocks[i]);
  if (!section.length) return { start: blocks[h].end, text: '', editable: false, why: 'Type your notes in the Google Doc, under “Your notes”.' };
  if (section.some((b) => b.kind !== 'paragraph')) {
    return { start: section[0].start, text: section.map((b) => b.text).join('').replace(/\n$/, ''), editable: false, why: 'These notes have a table or other layout: edit them in the Google Doc.' };
  }
  return { start: section[0].start, text: section.map((b) => b.text).join('').replace(/\n$/, ''), editable: true, why: '' };
}

const high = (c) => c >= 0xd800 && c <= 0xdbff;
const low = (c) => c >= 0xdc00 && c <= 0xdfff;

/** The one region where two texts differ: `remove` characters at `at` became `insert`. */
export function diffText(a, b) {
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a.charCodeAt(p) === b.charCodeAt(p)) p += 1;
  if (p > 0 && high(a.charCodeAt(p - 1))) p -= 1; // never split a character in two
  let s = 0;
  while (s < max - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s += 1;
  if (s > 0 && low(a.charCodeAt(a.length - s))) s -= 1;
  return { at: p, remove: a.length - p - s, insert: b.slice(p, b.length - s) };
}

/** Requests that turn the doc's notes from `base` (read at `start`) into `next`. */
export function teamNotesRequests(start, base, next) {
  const d = diffText(base, String(next).replace(/\r\n?/g, '\n'));
  const insert = d.insert.replace(/[￼\r]/g, '');
  const at = start + d.at;
  const requests = [];
  if (d.remove) requests.push({ deleteContentRange: { range: { startIndex: at, endIndex: at + d.remove } } });
  if (insert) requests.push({ insertText: { location: { index: at }, text: insert } });
  return requests;
}

/** Where position `pos` of text `a` is in `b` (b is a with one region changed). */
export function movePos(pos, a, b) {
  const d = diffText(a, b);
  if (pos <= d.at) return pos;
  if (pos >= d.at + d.remove) return pos + d.insert.length - d.remove;
  return d.at + d.insert.length;
}

/** The edits that turned `sent` into `local`, made again on `merged` (what the doc holds now). */
export function rebase(sent, local, merged) {
  const d = diffText(sent, local);
  if (!d.remove && !d.insert) return merged;
  const from = movePos(d.at, sent, merged);
  const to = Math.max(from, movePos(d.at + d.remove, sent, merged));
  return merged.slice(0, from) + d.insert + merged.slice(to);
}
