import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { GoogleDocsClient, GoogleApiError } from '../../extension/lib/gdocs.js';
import { joinPageHtml } from '../../scripts/build-web.mjs';

// fetch stand-in: a doc opens only once it has been "handed over".
function fakeFetch({ granted = new Set(), forbidWrite = new Set() } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const id = decodeURIComponent(String(url).match(/documents\/([^/:?]+)/)?.[1] || '');
    calls.push({ id, method: init.method || 'GET' });
    const body = (status, data) => ({ ok: status < 300, status, text: async () => JSON.stringify(data) });
    if (!granted.has(id)) return body(404, { error: { message: 'Requested entity was not found.' } });
    if (init.method === 'POST' && forbidWrite.has(id)) return body(403, { error: { message: 'The caller does not have permission' } });
    return body(200, { documentId: id, title: 'Call notes' });
  };
  return { fn, calls, granted };
}

async function withFetch(f, run) {
  const was = globalThis.fetch;
  globalThis.fetch = f;
  try { return await run(); } finally { globalThis.fetch = was; }
}

test('a doc not handed over yet: the client asks for it once, then tries again', async () => {
  const f = fakeFetch();
  const asked = [];
  const client = new GoogleDocsClient({ getToken: async () => 't', grant: async (id) => { asked.push(id); f.granted.add(id); return true; } });
  await withFetch(f.fn, async () => {
    assert.equal(await client.getTitle('doc1'), 'Call notes');
    assert.deepEqual(asked, ['doc1']);
    assert.deepEqual(f.calls.map((c) => c.id), ['doc1', 'doc1']);
  });
});

test('the person does not hand it over: the original error, and no second try', async () => {
  const f = fakeFetch();
  let asked = 0;
  const client = new GoogleDocsClient({ getToken: async () => 't', grant: async () => { asked += 1; return false; } });
  await withFetch(f.fn, async () => {
    await assert.rejects(client.getTitle('doc1'), (e) => e instanceof GoogleApiError && e.status === 404);
    assert.equal(asked, 1);
    assert.equal(f.calls.length, 1);
  });
});

test('handed over but still refused: one retry only, never a loop', async () => {
  const f = fakeFetch();
  let asked = 0;
  const client = new GoogleDocsClient({ getToken: async () => 't', grant: async () => { asked += 1; return true; } });
  await withFetch(f.fn, async () => {
    await assert.rejects(client.getTitle('doc1'), (e) => e.status === 404);
    assert.equal(asked, 1);
    assert.equal(f.calls.length, 2);
  });
});

test('a doc that already opened: a 403 on writing is about the person’s role, not the picker', async () => {
  const f = fakeFetch({ granted: new Set(['doc1']), forbidWrite: new Set(['doc1']) });
  let asked = 0;
  const client = new GoogleDocsClient({ getToken: async () => 't', grant: async () => { asked += 1; return true; } });
  await withFetch(f.fn, async () => {
    await client.getTitle('doc1');
    await assert.rejects(client.batchUpdate('doc1', [{}]), (e) => e.status === 403);
    assert.equal(asked, 0);
  });
});

test('without a grant hook (the extension, the desktop app) nothing changes', async () => {
  const f = fakeFetch();
  const client = new GoogleDocsClient({ getToken: async () => 't' });
  await withFetch(f.fn, async () => {
    await assert.rejects(client.getTitle('doc1'), (e) => e.status === 404);
    assert.equal(f.calls.length, 1);
  });
});

test('the web pages ask only for per-file access, and carry the picker’s API key', async () => {
  const shim = await readFile(new URL('../../web/web-shim.js', import.meta.url), 'utf8');
  assert.match(shim, /DOCS_SCOPE = 'https:\/\/www\.googleapis\.com\/auth\/drive\.file'/);
  assert.doesNotMatch(shim, /auth\/documents'/, 'not all of the person’s Google Docs');
  const map = await readFile(new URL('../../extension/map/map.html', import.meta.url), 'utf8');
  const html = joinPageHtml(map, { clientId: '123456-abc.apps.googleusercontent.com', pickerApiKey: 'AIza"x' });
  assert.match(html, /<meta name="saw-web-picker-key" content="AIza&quot;x" \/>/);
  const grant = await readFile(new URL('../../web/grant.html', import.meta.url), 'utf8');
  assert.match(grant, /script-src 'self' https:\/\/apis\.google\.com;/);
  assert.match(grant, /frame-src https:\/\/docs\.google\.com/);
});
