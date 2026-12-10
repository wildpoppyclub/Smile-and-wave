// The Google Meet pointer: one Google Doc per desktop Google account, titled
// "Smile & Wave · Google Meet calls", that says which call is on now.
//
// Why it exists: the Meet add-on finds a call by searching Google Drive for its
// workspace doc, and Drive's search lists a doc made or shared a moment ago
// only after a minute or two (seen in a real call: about 1.5 to 2 minutes).
// Every new call is a new doc, so every new call waited that long. Instead the
// desktop app makes this one doc once, shares it once with each Google account
// it shares calls with (reader, no email), and writes the call that is on into
// it as soon as that call's docs are shared. The add-on finds this doc once by
// its name, remembers its id, and from then on reads it by id, which is never
// late: a new call opens in seconds.
//
// The doc holds a short note and one part (a named range) with one line of
// JSON: { v: 1, kind: 'saw-meet-pointer', at, owner, call }, where `call` is
// null or { workspaceId, notesId, title, startedAt, state } and `state` is
// 'live', 'paused' or 'ended'. It tells an account nothing beyond the call's
// own docs, which that account can read anyway.
//
// Only names that every published copy of workspace-share.js and gdocs.js
// already exports are imported here: browsers keep each module for ten
// minutes, so a page can pair this new file with an older copy of those.

import { docIdFromLink } from './gdocs.js';
import { appendRegionRequests, decodeRegion, encodeRegion, endOf, regionsOf } from './workspace-share.js';

export const POINTER_TITLE = 'Smile & Wave · Google Meet calls';
export const POINTER_RANGE = 'saw-meet-pointer';
export const POINTER_KIND = 'saw-meet-pointer';
export const POINTER_FIELDS = 'title,revisionId,namedRanges,body(content(startIndex,endIndex,paragraph(elements(startIndex,endIndex,textRun(content)))))';
/** Drive's search for pointer docs (the add-on runs it until it knows one; Drive lists a new one late). */
export const POINTER_QUERY = `mimeType = 'application/vnd.google-apps.document' and name = '${POINTER_TITLE}' and trashed = false`;
export const POINTER_NOTE = 'Smile & Wave writes here which of your calls is on now, so the Smile & Wave add-on in Google Meet can open it at once. Please leave this doc as it is: without it, a new call takes a minute or two to open in Meet.';

const STATES = ['live', 'paused', 'ended'];
const GRAY = { color: { rgbColor: { red: 0.55, green: 0.55, blue: 0.55 } } };
const HINT = { italic: true, foregroundColor: GRAY, fontSize: { magnitude: 9, unit: 'PT' } };
const DATA = { foregroundColor: GRAY, fontSize: { magnitude: 6, unit: 'PT' } };
// Bidi controls could make a title read as something else; control characters have no place in one.
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const idOf = (v) => docIdFromLink(String(v ?? '').trim()) || '';

/**
 * A pointer value as it may be trusted: anyone who can edit the doc could have
 * written it (only its owner, the desktop app's account, can). Returns
 * { v, kind, at, owner, call } with `call` null or a clean call, or null.
 */
export function cleanPointer(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const c = v.call && typeof v.call === 'object' && !Array.isArray(v.call) ? v.call : null;
  const workspaceId = c ? idOf(c.workspaceId) : '';
  return {
    v: 1,
    kind: POINTER_KIND,
    at: Math.max(0, Number(v.at) || 0),
    owner: text(v.owner, 254).toLowerCase(),
    call: workspaceId
      ? {
          workspaceId,
          notesId: idOf(c.notesId),
          title: text(c.title, 200),
          startedAt: Math.max(0, Number(c.startedAt) || 0),
          state: STATES.includes(c.state) ? c.state : 'live',
        }
      : null,
  };
}

/** What a pointer doc (read with POINTER_FIELDS) says: the newest part's value, or null when it holds none. */
export function readPointer(doc) {
  let best = null;
  for (const r of regionsOf(doc)) {
    if (r.name !== POINTER_RANGE) continue;
    const v = cleanPointer(decodeRegion(r.text, POINTER_KIND));
    if (v && (!best || v.at > best.at)) best = v;
  }
  return best;
}

/** The call a pointer says is on, or null (none written, or it has ended). */
export function pointedCall(pointer) {
  const c = pointer?.call;
  return c && c.workspaceId && c.state !== 'ended' ? c : null;
}

/** Requests that fill a new, empty pointer doc: the note, then the part (no call yet). */
export function pointerTemplateRequests(owner) {
  const data = encodeRegion(cleanPointer({ at: 0, owner, call: null }));
  const start = 2 + POINTER_NOTE.length; // index 1, the note, its newline
  const range = { startIndex: start, endIndex: start + data.length };
  return [
    { insertText: { location: { index: 1 }, text: `${POINTER_NOTE}\n${data}` } },
    { updateTextStyle: { range: { startIndex: 1, endIndex: 1 + POINTER_NOTE.length }, textStyle: HINT, fields: 'italic,foregroundColor,fontSize' } },
    { updateTextStyle: { range, textStyle: DATA, fields: 'foregroundColor,fontSize' } },
    { createNamedRange: { name: POINTER_RANGE, range } },
  ];
}

/**
 * Requests that put `value` in place of the pointer part(s) of `doc` (read
 * with POINTER_FIELDS): one part, where the first one was. When the doc has
 * no part left (someone deleted it), the part is added at the end.
 */
export function writePointerRequests(doc, value) {
  const data = encodeRegion(cleanPointer(value));
  const parts = Object.entries(doc?.namedRanges || {})
    .filter(([name]) => name === POINTER_RANGE)
    .flatMap(([, group]) => group?.namedRanges || [])
    .flatMap((n) => n.ranges || [])
    .filter((r) => !r.segmentId && !r.tabId && Number.isInteger(r.startIndex) && Number.isInteger(r.endIndex) && r.endIndex >= r.startIndex)
    .sort((a, b) => b.startIndex - a.startIndex); // from the end, so the earlier indexes stay put
  if (!parts.length) return appendRegionRequests(endOf(doc?.body), POINTER_RANGE, data);
  const first = parts[parts.length - 1];
  const requests = [{ deleteNamedRange: { name: POINTER_RANGE } }];
  for (const r of parts) if (r.endIndex > r.startIndex) requests.push({ deleteContentRange: { range: { startIndex: r.startIndex, endIndex: r.endIndex } } });
  const range = { startIndex: first.startIndex, endIndex: first.startIndex + data.length };
  requests.push(
    { insertText: { location: { index: first.startIndex }, text: data } },
    { updateTextStyle: { range, textStyle: DATA, fields: 'foregroundColor,fontSize' } },
    { createNamedRange: { name: POINTER_RANGE, range } },
  );
  return requests;
}

/** Make the pointer doc of `owner` (the desktop app's Google account). Returns its id. */
export async function createPointer(client, owner) {
  const { documentId } = await client.createDoc(POINTER_TITLE);
  await client.batchUpdate(documentId, pointerTemplateRequests(owner));
  return documentId;
}

/**
 * Write which call is on: `call` is null (none) or { workspaceId, notesId,
 * title, startedAt, state }. Throws Google's error (with .status): a 404 means
 * the doc is gone and the caller makes a new one.
 */
export async function writePointer(client, pointerId, { owner, call, now = Date.now() }) {
  const doc = await client.getDoc(pointerId, { fields: POINTER_FIELDS });
  await client.batchUpdate(pointerId, writePointerRequests(doc, { at: now, owner, call }), doc.revisionId);
}

/** Read a pointer doc by id: its value, or null when it holds none. Throws Google's error (with .status). */
export async function fetchPointer(client, pointerId) {
  return readPointer(await client.getDoc(pointerId, { fields: POINTER_FIELDS }));
}

/**
 * Let one account read the pointer (no email). Returns 'owner' when that
 * account owns it, 'had' when it can already open it, else 'shared'.
 */
export async function sharePointer(client, pointerId, email) {
  const address = String(email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new Error('Enter a valid email address.');
  const shares = await client.listShares(pointerId);
  const theirs = shares.find((p) => p.type === 'user' && String(p.emailAddress || '').toLowerCase() === address);
  if (theirs) return theirs.role === 'owner' ? 'owner' : 'had';
  await client.addPermission(pointerId, { type: 'user', role: 'reader', emailAddress: address });
  return 'shared';
}
