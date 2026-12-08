import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CSP, joinPageHtml, moduleGraph } from '../../scripts/build-web.mjs';

test('the join page is the workspace page with the web stand-ins, the client ID and a CSP', async () => {
  const map = await readFile(new URL('../../extension/map/map.html', import.meta.url), 'utf8');
  const html = joinPageHtml(map, { clientId: '123-abc.apps.googleusercontent.com' });
  assert.match(html, /<meta name="saw-web-client-id" content="123-abc\.apps\.googleusercontent\.com" \/>/);
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'), 'the CSP comes before any script');
  assert.ok(html.indexOf('../web/web-shim.js') < html.indexOf('../map/map.js'), 'the stand-ins load before the page');
  assert.match(html, /href="\.\.\/map\/map\.css"/);
  assert.equal(joinPageHtml(map, { clientId: '"><script>' }).includes('"><script>'), false, 'the client ID is escaped');
  for (const part of ["script-src 'self' https://accounts.google.com/gsi/client", 'https://docs.googleapis.com', 'frame-src https://accounts.google.com/gsi/', "object-src 'none'"]) {
    assert.ok(CSP.includes(part), part);
  }
});

test('the web build publishes only what the page imports, all of it relative', async () => {
  const mods = await moduleGraph();
  for (const m of ['map/map.js', 'map/collab.js', 'lib/workspace-share.js', 'lib/workspace-page.js', 'web/web-shim.js']) assert.ok(mods.includes(m), m);
  for (const m of ['lib/pipeline.js', 'lib/google-auth.js', 'lib/stt-deepgram.js']) assert.ok(!mods.includes(m), `${m} is not needed`);
});
