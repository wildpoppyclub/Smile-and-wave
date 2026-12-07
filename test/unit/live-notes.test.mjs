import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { appendRequests, docIdFromLink, docUrl, NOTES_RANGE, replaceNotesRequests, templateRequests } from '../../extension/lib/gdocs.js';
import { buildAuthUrl, parseAuthResponse, GOOGLE_SCOPES } from '../../extension/lib/google-auth.js';
import { buildOdt, crc32, odtContentXml } from '../../extension/lib/odt.js';
import { LiveDoc } from '../../extension/lib/live-doc.js';
import { NotesComposer, buildNotesUserMessage, cleanNotes } from '../../extension/lib/notes-composer.js';
import { MockDoc } from '../mocks/gdocs-model.mjs';

function freshDoc() {
  const doc = new MockDoc('Call notes');
  doc.apply(templateRequests({ title: 'Call notes · meet.google.com', subtitle: 'Written live by Smile & Wave.' }));
  return doc;
}

function rangesOf(doc) {
  return doc.toJSON().namedRanges[NOTES_RANGE].namedRanges.flatMap((n) => n.ranges);
}

test('doc links and ids', () => {
  const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-ab';
  assert.equal(docIdFromLink(`https://docs.google.com/document/d/${id}/edit?tab=t.0`), id);
  assert.equal(docIdFromLink(`https://docs.google.com/document/u/1/d/${id}/edit`), id);
  assert.equal(docIdFromLink(id), id);
  assert.equal(docIdFromLink('https://example.com/nope'), null);
  assert.equal(docUrl(id), `https://docs.google.com/document/d/${id}/edit`);
});

test('template builds the sections and a notes range over the placeholder', () => {
  const doc = freshDoc();
  assert.match(doc.text, /^Call notes · meet\.google\.com\nWritten live by Smile & Wave\.\nAI notes\n/);
  assert.match(doc.text, /\nYour notes\n/);
  assert.match(doc.text, /\nLive transcript\n.*\n$/);
  assert.deepEqual(doc.namedText(NOTES_RANGE), ['Notes will appear here once the conversation gets going.']);
  const headings = doc.styles.filter((s) => s.style?.namedStyleType === 'HEADING_2').map((s) => s.text.trim());
  assert.deepEqual(headings, ['AI notes', 'Your notes', 'Live transcript']);
});

test('appended lines land at the end with the right styling ranges', () => {
  const doc = freshDoc();
  const at = new Date(2026, 11, 1, 10, 32).getTime();
  doc.apply(appendRequests(doc.endIndex, [
    { at, speaker: 'Speaker 1', text: 'Please fix the invoice by Friday.', original: 'Fix the damn invoice by Friday.' },
    { at, speaker: 'Sam', text: 'Will do.' },
  ]));
  assert.match(doc.text, /New lines are added at the end\.\n10:32 {2}Speaker 1 {2}Please fix the invoice by Friday\.\nOriginal: Fix the damn invoice by Friday\.\n10:32 {2}Sam {2}Will do\.\n$/);
  const bold = doc.styles.filter((s) => s.style?.bold === true).map((s) => s.text);
  assert.deepEqual(bold, ['Speaker 1', 'Sam']);
  const gray = doc.styles.filter((s) => s.type === 'updateTextStyle' && s.style?.foregroundColor && !s.style.italic).map((s) => s.text);
  assert.deepEqual(gray, ['10:32', '10:32']);
  const orig = doc.styles.find((s) => s.style?.italic === true && s.text.startsWith('Original:'));
  assert.equal(orig.text, 'Original: Fix the damn invoice by Friday.');
  // Appending again keeps working and never touches the notes range
  doc.apply(appendRequests(doc.endIndex, [{ at, speaker: 'Speaker 1', text: 'Thanks.' }]));
  assert.match(doc.text, /Will do\.\n10:32 {2}Speaker 1 {2}Thanks\.\n$/);
  assert.deepEqual(doc.namedText(NOTES_RANGE), ['Notes will appear here once the conversation gets going.']);
});

test('notes block can be replaced repeatedly, around human edits', () => {
  const doc = freshDoc();
  const at = Date.now();
  doc.apply(appendRequests(doc.endIndex, [{ at, speaker: 'Speaker 1', text: 'Hello.' }]));
  const notes1 = 'Summary\nThe client wants the invoice fixed.\n\nAction items\n• Sam: fix the invoice (Friday)';
  doc.apply(replaceNotesRequests(rangesOf(doc), notes1));
  assert.deepEqual(doc.namedText(NOTES_RANGE), [notes1]);
  const bold = doc.styles.filter((s) => s.style?.bold === true).map((s) => s.text);
  assert.ok(bold.includes('Summary') && bold.includes('Action items'));
  // someone types in "Your notes"
  const yourNotes = doc.text.indexOf('Your notes\n') + 1;
  doc.apply([{ insertText: { location: { index: yourNotes }, text: 'Remember to loop in finance. ' } }]);
  const notes2 = 'Summary\nInvoice to be fixed by Friday; finance looped in.';
  doc.apply(replaceNotesRequests(rangesOf(doc), notes2));
  assert.deepEqual(doc.namedText(NOTES_RANGE), [notes2]);
  assert.match(doc.text, /Remember to loop in finance\./);
  assert.match(doc.text, /Speaker 1 {2}Hello\.\n$/);
  assert.equal(replaceNotesRequests([], 'x'), null);
});

test('Google auth URL and response parsing', () => {
  const url = new URL(buildAuthUrl({ clientId: 'cid', redirectUri: 'https://abc.chromiumapp.org/', interactive: false, loginHint: 'a@b.c', state: 's1' }));
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('response_type'), 'token');
  assert.equal(url.searchParams.get('prompt'), 'none');
  assert.equal(url.searchParams.get('scope'), GOOGLE_SCOPES.join(' '));
  assert.ok(GOOGLE_SCOPES.includes('https://www.googleapis.com/auth/documents'));
  assert.ok(GOOGLE_SCOPES.includes('https://www.googleapis.com/auth/drive.file'));
  assert.equal(new URL(buildAuthUrl({ clientId: 'cid', redirectUri: 'x:', interactive: true, state: 's' })).searchParams.get('prompt'), null);
  assert.deepEqual(parseAuthResponse('https://abc.chromiumapp.org/#access_token=t1&expires_in=3599&scope=a%20b&state=s1', 's1'), { accessToken: 't1', expiresIn: 3599, scope: 'a b' });
  assert.equal(parseAuthResponse('https://abc.chromiumapp.org/#access_token=t1&state=evil', 's1').error, 'state_mismatch');
  assert.equal(parseAuthResponse('https://abc.chromiumapp.org/#error=access_denied&state=s1', 's1').error, 'access_denied');
});

function readZip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = bytes.length - 22;
  assert.equal(v.getUint32(eocd, true), 0x06054b50);
  const count = v.getUint16(eocd + 10, true);
  let at = v.getUint32(eocd + 16, true);
  const files = [];
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    assert.equal(v.getUint32(at, true), 0x02014b50);
    const crc = v.getUint32(at + 16, true);
    const size = v.getUint32(at + 20, true);
    const nameLen = v.getUint16(at + 28, true);
    const local = v.getUint32(at + 42, true);
    const name = dec.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    const lNameLen = v.getUint16(local + 26, true);
    const lExtra = v.getUint16(local + 28, true);
    const data = bytes.subarray(local + 30 + lNameLen + lExtra, local + 30 + lNameLen + lExtra + size);
    assert.equal(crc32(data), crc, `crc of ${name}`);
    files.push({ name, text: dec.decode(data), extra: lExtra, method: v.getUint16(local + 8, true) });
    at += 46 + nameLen;
  }
  return files;
}

test('.odt export is a valid OpenDocument package', () => {
  const at = new Date(2026, 11, 1, 10, 32).getTime();
  const bytes = buildOdt({
    title: 'Call notes · meet.google.com',
    subtitle: 'Smile & Wave',
    notes: 'Summary\nInvoice <fix> & deadline.',
    entries: [{ at, speakerLabel: 'Speaker 1', polite: 'Please fix it.', original: 'Fix it, idiots.' }],
    includeOriginals: true,
  });
  const files = readZip(bytes);
  assert.equal(files[0].name, 'mimetype');
  assert.equal(files[0].text, 'application/vnd.oasis.opendocument.text');
  assert.equal(files[0].method, 0);
  assert.equal(files[0].extra, 0);
  assert.deepEqual(files.map((f) => f.name), ['mimetype', 'content.xml', 'styles.xml', 'meta.xml', 'META-INF/manifest.xml']);
  const content = files.find((f) => f.name === 'content.xml').text;
  assert.match(content, /Invoice &lt;fix&gt; &amp; deadline\./);
  assert.match(content, /10:32<\/text:span><text:tab\/><text:span text:style-name="T_bold">Speaker 1<\/text:span><text:tab\/>Please fix it\./);
  assert.match(content, /Original: Fix it, idiots\./);
  assert.doesNotMatch(odtContentXml({ title: 't', entries: [{ at, speakerLabel: 'S', polite: 'a', original: 'b' }], includeOriginals: false }), /Original:/);
});

// ---------------------------------------------------------------------------
// Notes composer over the wire

let server;
let baseURL;
const seen = [];
let refuse = false;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      seen.push({ headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: body.model,
        content: refuse ? [] : [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: '## Summary\n**Invoice** issue.\n- item one' }],
        stop_reason: refuse ? 'refusal' : 'end_turn', stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseURL = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('notes composer sends the right request and cleans the reply', async () => {
  const lines = [{ at: Date.now(), speaker: 'Speaker 1', text: 'Fix the invoice by Friday.' }];
  for (const model of ['claude-opus-5-5', 'claude-haiku-5-5']) {
    seen.length = 0;
    refuse = false;
    const c = new NotesComposer({ apiKey: 'k', baseURL, model, myName: 'Sam' });
    const r = await c.compose({ previousNotes: '', lines });
    assert.equal(r.refusal, false);
    assert.equal(r.text, 'Summary\nInvoice issue.\n• item one');
    const { body, headers } = seen[0];
    assert.equal(body.model, model);
    assert.ok(!body.stream);
    assert.equal(body.output_config.effort, 'low');
    assert.match(body.system[0].text, /You keep the shared notes/);
    assert.match(body.system[0].text, /"Sam" are their own words/);
    assert.match(body.messages[0].content, /Speaker 1: Fix the invoice by Friday\./);
    if (model === 'claude-opus-5-5') {
      assert.equal(body.fallbacks, 'default');
      assert.match(headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
    } else {
      assert.ok(!('fallbacks' in body));
    }
  }
  refuse = true;
  const r = await new NotesComposer({ apiKey: 'k', baseURL, model: 'claude-opus-5-5' }).compose({ previousNotes: 'x', lines });
  assert.equal(r.refusal, true);
});

test('notes prompt keeps the newest part of very long calls', () => {
  const lines = Array.from({ length: 3000 }, (_, i) => ({ at: 0, speaker: 'S', text: `line ${i} ${'x'.repeat(20)}` }));
  const m = buildNotesUserMessage({ previousNotes: 'old', lines });
  assert.match(m, /cut off/);
  assert.match(m, /line 2999/);
  assert.doesNotMatch(m, /line 0 /);
  assert.equal(cleanNotes('<notes>\n# Summary\n* a\n</notes>'), 'Summary\n• a');
});

// ---------------------------------------------------------------------------
// LiveDoc batching and notes cadence with a fake Docs client

function fakeClient({ failTimes = 0, status = 500 } = {}) {
  const calls = { append: [], notes: [] };
  let failures = failTimes;
  return {
    calls,
    async appendLines(_id, lines) {
      if (failures > 0) {
        failures -= 1;
        const e = new Error('boom');
        e.status = status;
        throw e;
      }
      calls.append.push(lines.map((l) => l.text));
    },
    async replaceNotes(_id, text) {
      calls.notes.push(text);
      return true;
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('LiveDoc batches lines, refreshes notes every few lines and on finish', async () => {
  const client = fakeClient();
  const events = [];
  let composed = 0;
  const composer = { compose: async ({ lines }) => ({ text: `notes after ${lines.length} lines (${++composed})`, refusal: false }) };
  const doc = new LiveDoc({ client, documentId: 'd', url: 'u', title: 't', role: 'owner', composer, emit: (e) => events.push(e) });
  doc.start([{ at: 1, speaker: 'S', text: 'backfilled' }]);
  doc.addLine({ at: 2, speaker: 'S', text: 'one' });
  doc.addLine({ at: 3, speaker: 'S', text: 'two' });
  await sleep(1500);
  assert.deepEqual(client.calls.append, [['backfilled', 'one', 'two']]);
  await sleep(50);
  assert.deepEqual(client.calls.notes, ['notes after 3 lines (1)']);
  doc.addLine({ at: 4, speaker: 'S', text: 'three' });
  doc.addLine({ at: 5, speaker: 'S', text: '   ' }); // ignored
  await doc.finish();
  assert.deepEqual(client.calls.append, [['backfilled', 'one', 'two'], ['three']]);
  assert.equal(client.calls.notes.at(-1), 'notes after 4 lines (2)');
  assert.ok(events.some((e) => e.kind === 'doc' && e.state === 'synced' && e.lines === 4));
  assert.ok(events.some((e) => e.kind === 'notes'));
  assert.equal(events.at(-1).state, 'stopped');
});

test('LiveDoc keeps to its share of Google writes while people keep talking', async () => {
  const client = fakeClient();
  const composer = { compose: async ({ lines }) => ({ text: `notes after ${lines.length} lines`, refusal: false }) };
  const doc = new LiveDoc({ client, documentId: 'd', role: 'owner', composer, emit: () => {}, gaps: { appendMs: 400, blockMs: 900 } });
  doc.start();
  const t0 = Date.now();
  for (let i = 0; i < 24; i += 1) {
    doc.addLine({ at: i, speaker: 'S', text: `line ${i}` });
    await sleep(50); // a new line every 50 ms for 1.2 s
  }
  const took = Date.now() - t0;
  assert.ok(client.calls.append.length <= Math.ceil(took / 400) + 1, `${client.calls.append.length} appends in ${took} ms`);
  assert.ok(client.calls.notes.length <= Math.ceil(took / 900) + 1, `${client.calls.notes.length} notes writes in ${took} ms`);
  await doc.finish();
  assert.equal(client.calls.append.flat().length, 24, 'every line is written in the end');
  assert.equal(client.calls.notes.at(-1), 'notes after 24 lines');
});

test('LiveDoc retries after errors and stops when access is lost', async () => {
  const flaky = fakeClient({ failTimes: 1, status: 503 });
  const events = [];
  const doc = new LiveDoc({ client: flaky, documentId: 'd', role: 'contributor', composer: null, emit: (e) => events.push(e) });
  doc.start();
  doc.addLine({ at: 1, speaker: 'S', text: 'hello' });
  await sleep(1400);
  assert.ok(events.some((e) => e.state === 'error'));
  await sleep(3300); // backoff, then a retry no sooner than 3 s after the last try
  assert.deepEqual(flaky.calls.append, [['hello']]);
  doc.stop();

  const gone = fakeClient({ failTimes: 5, status: 404 });
  const ev2 = [];
  const doc2 = new LiveDoc({ client: gone, documentId: 'd', role: 'owner', composer: null, emit: (e) => ev2.push(e) });
  doc2.start();
  doc2.addLine({ at: 1, speaker: 'S', text: 'hello' });
  await sleep(1400);
  assert.ok(ev2.some((e) => e.state === 'error' && /Lost access/.test(e.message)));
  assert.equal(ev2.at(-1).state, 'stopped');
});
