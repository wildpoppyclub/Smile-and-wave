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

// The code points of `s`, and where each starts in UTF-16 units (with the end last).
function codePoints(s) {
  const cps = [];
  const at = [];
  for (let i = 0; i < s.length; ) {
    const c = s.codePointAt(i);
    cps.push(c);
    at.push(i);
    i += c > 0xffff ? 2 : 1;
  }
  at.push(s.length);
  return { cps, at };
}

const MAX_EDITS = 1000; // past this many, one region (diffText) is close enough

// Myers' diff of two arrays: the runs that changed as [aStart, aEnd, bStart, bEnd],
// in order; null when they differ by more than `limit` insertions and deletions.
function changedRuns(A, B, limit = MAX_EDITS) {
  const n = A.length;
  const m = B.length;
  if (!n || !m) return n || m ? [[0, n, 0, m]] : [];
  const max = Math.min(n + m, limit);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;
  search: for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice(off - d - 1, off + d + 2)); // k from -d-1 to d+1, as round d starts
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) {
        x += 1;
        y += 1;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break search;
      }
    }
  }
  if (found < 0) return null;
  // Walk back from the end: each step is one insertion or deletion, after some equal items.
  const edits = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d -= 1) {
    const t = trace[d];
    const at = (k) => t[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const px = at(prevK);
    const py = px - prevK;
    while (x > px && y > py) {
      x -= 1;
      y -= 1;
    }
    edits.push([px, py, x === px]); // [where, where, inserted (else deleted)]
    x = px;
    y = py;
  }
  const runs = [];
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const [ex, ey, inserted] = edits[i];
    let run = runs[runs.length - 1];
    if (!run || run[1] !== ex || run[3] !== ey) {
      run = [ex, ex, ey, ey];
      runs.push(run);
    }
    if (inserted) run[3] += 1;
    else run[1] += 1;
  }
  return runs;
}

/**
 * Every region where two texts differ, in order: [{ at, remove, insert }], with
 * `at` and `remove` in UTF-16 units of `a`. Characters are never split in two.
 */
export function diffRegions(a, b) {
  if (a === b) return [];
  const A = codePoints(a);
  const B = codePoints(b);
  const n = A.cps.length;
  const m = B.cps.length;
  let p = 0;
  while (p < n && p < m && A.cps[p] === B.cps[p]) p += 1;
  let s = 0;
  while (s < n - p && s < m - p && A.cps[n - 1 - s] === B.cps[m - 1 - s]) s += 1;
  const runs = changedRuns(A.cps.slice(p, n - s), B.cps.slice(p, m - s));
  if (!runs) return [diffText(a, b)];
  return runs.map(([a0, a1, b0, b1]) => ({
    at: A.at[p + a0],
    remove: A.at[p + a1] - A.at[p + a0],
    insert: b.slice(B.at[p + b0], B.at[p + b1]),
  }));
}

/** How much changed between two texts (characters removed plus inserted). */
export function diffSize(a, b) {
  return diffRegions(a, b).reduce((n, r) => n + r.remove + r.insert.length, 0);
}

/** Requests that turn the doc's notes from `base` (read at `start`) into `next`, one change per region. */
export function teamNotesRequests(start, base, next) {
  const regions = diffRegions(base, String(next).replace(/\r\n?/g, '\n'));
  const requests = [];
  for (let i = regions.length - 1; i >= 0; i -= 1) { // last first: earlier indexes stay put
    const d = regions[i];
    const insert = d.insert.replace(/[￼\r]/g, '');
    const at = start + d.at;
    if (d.remove) requests.push({ deleteContentRange: { range: { startIndex: at, endIndex: at + d.remove } } });
    if (insert) requests.push({ insertText: { location: { index: at }, text: insert } });
  }
  return requests;
}

// Where a position moves to, given the regions that changed.
function through(pos, regions) {
  let shift = 0;
  for (const r of regions) {
    if (pos <= r.at) break;
    if (pos >= r.at + r.remove) shift += r.insert.length - r.remove;
    else return r.at + shift + r.insert.length; // inside text that was replaced: after the new text
  }
  return pos + shift;
}

/** A function that says where a position of text `a` is in `b`. */
export function posMap(a, b) {
  const regions = diffRegions(a, b);
  return (pos) => through(pos, regions);
}

/** Where position `pos` of text `a` is in `b`. */
export function movePos(pos, a, b) {
  return posMap(a, b)(pos);
}

/** The edits that turned `sent` into `local`, made again on `merged` (what the doc holds now). */
export function rebase(sent, local, merged) {
  const mine = diffRegions(sent, local);
  if (!mine.length) return merged;
  const theirs = diffRegions(sent, merged);
  let out = merged;
  for (let i = mine.length - 1; i >= 0; i -= 1) { // last first: earlier positions stay put
    const r = mine[i];
    const from = through(r.at, theirs);
    const to = Math.max(from, through(r.at + r.remove, theirs));
    out = out.slice(0, from) + r.insert + out.slice(to);
  }
  return out;
}
