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

test('the Google Meet add-on pages: the same page, the Meet module last, the SDK allowed, the project number', async () => {
  const { MEET_CSP, MEET_SDK_URL, projectNumberOf } = await import('../../scripts/build-web.mjs');
  const map = await readFile(new URL('../../extension/map/map.html', import.meta.url), 'utf8');
  for (const frame of ['side-panel', 'main-stage']) {
    const html = joinPageHtml(map, { clientId: '1021267606448-x.apps.googleusercontent.com', meet: { frame, projectNumber: '1021267606448' } });
    assert.match(html, new RegExp(`<meta name="saw-meet-frame" content="${frame}" />`));
    assert.match(html, /<meta name="saw-meet-project" content="1021267606448" \/>/);
    assert.ok(html.indexOf('../map/map.js') < html.indexOf('../web/meet-addon.js'), 'the Meet module runs after the page');
    assert.match(html, /href="\.\.\/web\/meet\.css"/);
    assert.ok(html.includes(MEET_SDK_URL.replace(/&/g, '&amp;')), 'the CSP allows the SDK');
  }
  assert.ok(!CSP.includes('gstatic'), 'the join page does not allow the Meet SDK');
  assert.ok(MEET_CSP.includes(`script-src 'self' https://accounts.google.com/gsi/client ${MEET_SDK_URL}`));
  assert.ok(!MEET_CSP.includes('frame-ancestors'), 'frame-ancestors is ignored in a meta tag (and would log an error)');
  assert.equal(projectNumberOf('1021267606448-uefpd00i50383g7aoq9bqivtg8m5vr7b.apps.googleusercontent.com'), '1021267606448');
  assert.equal(projectNumberOf('test-client-id.apps.googleusercontent.com'), '');
  // One SDK version, in the build and in the module that loads it.
  const mod = await readFile(new URL('../../web/meet-addon.js', import.meta.url), 'utf8');
  const version = MEET_SDK_URL.match(/addons\/([\d.]+)\//)[1];
  assert.match(mod, new RegExp(`MEET_SDK_VERSION = '${version.replace(/\./g, '\\.')}'`));
  assert.ok((await moduleGraph()).includes('web/meet-addon.js'));
});
