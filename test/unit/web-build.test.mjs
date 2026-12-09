import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CSP, buildWeb, joinPageHtml, moduleGraph } from '../../scripts/build-web.mjs';
import { LISTEN_LINK, LISTEN_SCHEME } from '../../extension/lib/listen-link.js';

// The Start listening window's whole policy: nothing but this site's own script, styles, fonts and images.
const LISTEN_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";
const RELEASES = 'https://github.com/wildpoppyclub/Smile-and-wave/releases/latest';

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
  // Switch account asks Google to end the token: Google's script posts it there, and nowhere else is added.
  assert.match(CSP, /connect-src 'self' https:\/\/docs\.googleapis\.com https:\/\/www\.googleapis\.com https:\/\/accounts\.google\.com\/gsi\/ https:\/\/oauth2\.googleapis\.com\/revoke;/);
  // What makes a page a Meet page stays out of the join page: its <html> tag, the Meet module, the launch window.
  assert.ok(html.includes('<html lang="en">'), 'the join page’s <html> tag is as it was');
  for (const not of ['saw-meet', 'meet-addon.js', 'meet.css', 'listen.html', 'listen.js', 'gstatic', LISTEN_SCHEME]) assert.ok(!html.includes(not), `the join page has no ${not}`);
  assert.ok(html.includes(`content="${CSP.replace(/&/g, '&amp;')}"`), 'the join page carries the join page’s policy');
  assert.equal((html.match(/<script /g) || []).length, 2, 'two scripts: the stand-ins and the page');
});

test('the web build publishes only what the page imports, all of it relative', async () => {
  const mods = await moduleGraph();
  for (const m of ['map/map.js', 'map/collab.js', 'lib/workspace-share.js', 'lib/workspace-page.js', 'web/web-shim.js', 'web/listen.js', 'lib/listen-link.js']) assert.ok(mods.includes(m), m);
  for (const m of ['lib/pipeline.js', 'lib/google-auth.js', 'lib/stt-deepgram.js']) assert.ok(!mods.includes(m), `${m} is not needed`);
});

test('the Start listening window is a static page with a strict policy, and its link works without its script', async () => {
  const html = await readFile(new URL('../../web/listen.html', import.meta.url), 'utf8');
  const metas = [...html.matchAll(/<meta\s[^>]*>/g)].map((m) => m[0]);
  const csp = metas.filter((m) => /http-equiv="Content-Security-Policy"/.test(m));
  assert.equal(csp.length, 1, 'one policy');
  assert.equal(csp[0].match(/content="([^"]*)"/)[1], LISTEN_CSP);
  assert.ok(html.indexOf(csp[0]) < html.indexOf('<link') && html.indexOf(csp[0]) < html.indexOf('<script'), 'the policy comes before anything is loaded');
  assert.ok(metas.some((m) => /name="referrer"/.test(m) && /content="no-referrer"/.test(m)), 'no referrer');
  // No script, style or handler in the page itself (the policy would refuse them anyway).
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, 'one script');
  assert.match(scripts[0][1], /type="module"/);
  assert.match(scripts[0][1], /src="listen\.js"/);
  assert.equal(scripts[0][2].trim(), '', 'nothing inline');
  assert.ok(!/<style\b/i.test(html), 'no <style>');
  assert.ok(!/\sstyle\s*=/i.test(html), 'no style attribute');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline handler');
  assert.ok(!/javascript:/i.test(html), 'no javascript: link');
  assert.ok(!/<(iframe|frame|object|embed|form|base)\b/i.test(html), 'no frame, form or base');
  // Everything it loads is this site's own, by a relative path.
  const loaded = [...html.matchAll(/<(?:link|script|img)\b[^>]*?\s(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(loaded.sort(), ['../icons/icon.svg', '../ui/base.css', 'listen.css', 'listen.js', 'web.css']);
  // The button is a real link to the app before any script runs, and the download link is there.
  assert.match(html, new RegExp(`<a class="btn btn-primary" id="listenOpen" href="${LISTEN_LINK}">Open Smile &amp; Wave</a>`));
  assert.match(html, new RegExp(`<a id="listenGet" href="${RELEASES}" target="_blank" rel="noopener noreferrer">`));
  const links = [...html.matchAll(/<a\b[^>]*?\shref="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(links, [LISTEN_LINK, RELEASES], 'its only links: the app and the download');
  for (const id of ['listenSay', 'listenOpen', 'listenAllow', 'listenFor', 'listenGetLine', 'listenGet', 'listenClose']) assert.ok(html.includes(`id="${id}"`), id);

  // Its script: the link comes from the shared module, the page listens to no messages and writes no markup.
  const js = await readFile(new URL('../../web/listen.js', import.meta.url), 'utf8');
  assert.match(js, /import \{ buildListenLink, cleanAccount, cleanMeeting \} from '\.\.\/lib\/listen-link\.js';/);
  const code = js.replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!code.includes(LISTEN_SCHEME), 'the scheme is not spelled out in it');
  assert.ok(!/addEventListener\(\s*['"]message['"]/.test(code) && !/onmessage/.test(code), 'no message listener');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/.test(code), 'text only through textContent');
  assert.ok(!/location\.search|document\.referrer|window\.name|localStorage/.test(code), 'it reads its fragment and nothing else');
  assert.match(code, /postMessage\(\{ type: 'saw-listen-here' \}, location\.origin\)/);
  assert.match(code, /sessionStorage\.removeItem\(SESSION_KEY\)/);
  assert.equal((code.match(/location\.assign\(/g) || []).length, 1, 'one place hands the link to the browser');
});

test('the Meet side panel never links to the desktop app: Start listening opens our own page', async () => {
  const mod = await readFile(new URL('../../web/meet-addon.js', import.meta.url), 'utf8');
  assert.ok(!new RegExp(LISTEN_SCHEME, 'i').test(mod), 'no scheme, not even in a comment');
  assert.ok(!/LISTEN_LINK|listen-link\.js|join-link\.js/.test(mod), 'it does not import the link');
  // Nothing takes the frame anywhere: no location but its own #<doc id>, no frame, no form.
  assert.ok(!/\blocation\s*=[^=]/.test(mod) && !/\blocation\.href\s*=[^=]/.test(mod) && !/\blocation\.(assign|replace)\s*\(/.test(mod), 'it never sets location');
  assert.deepEqual([...mod.matchAll(/\blocation\.(\w+)\s*=[^=]/g)].map((m) => m[1]), ['hash'], 'but for its own fragment');
  assert.ok(!/['"`](iframe|frame|form|object|embed)['"`]/.test(mod), 'it makes no frame or form');
  // Every link it makes is to an https page or to a page of this site.
  const hrefs = [...mod.matchAll(/\bhref:\s*([^,}]+)/g)].map((m) => m[1].trim());
  assert.deepEqual(hrefs.sort(), ["'../join/'", 'GET_APP', 'LISTEN_PAGE']);
  assert.match(mod, /const LISTEN_PAGE = '\.\.\/web\/listen\.html';/);
  assert.match(mod, new RegExp(`const GET_APP = '${RELEASES}';`));
  // The button, and the window opened in its click (kept in hand to close it: no noopener).
  assert.match(mod, /h\('button', \{ type: 'button', class: 'btn btn-primary btn-small', id: 'meetListen', hidden: '' \}, 'Start listening'\)/);
  assert.match(mod, /window\.open\(url, '_blank', LISTEN_WINDOW\)/);
  assert.match(mod, /const LISTEN_WINDOW = 'popup,width=560,height=660';/);
});

test('the built site: the Start listening window is published, and the Meet pages are Meet’s from their <html> tag', async () => {
  const out = await mkdtemp(path.join(tmpdir(), 'saw-web-build-'));
  try {
    const built = await buildWeb(out, { clientId: '1021267606448-x.apps.googleusercontent.com' });
    assert.ok(built.modules.includes('web/listen.js') && built.modules.includes('lib/listen-link.js'));
    // As they are in the repository, beside what they load.
    for (const f of ['web/listen.html', 'web/listen.js', 'web/listen.css']) {
      assert.deepEqual(await readFile(path.join(out, f)), await readFile(new URL(`../../${f}`, import.meta.url)), `${f} is copied as it is`);
    }
    assert.deepEqual(await readFile(path.join(out, 'lib/listen-link.js')), await readFile(new URL('../../extension/lib/listen-link.js', import.meta.url)));
    for (const f of ['web/web.css', 'ui/base.css', 'icons/icon.svg']) assert.ok((await readFile(path.join(out, f))).length > 0, `${f} is there for it`);
    assert.ok((await readFile(path.join(out, 'web/listen.html'), 'utf8')).includes(`content="${LISTEN_CSP}"`), 'published with its policy');
    // The Meet pages say what they are before any script runs; the join page is no Meet page.
    const side = await readFile(path.join(out, 'meet/side-panel.html'), 'utf8');
    const stage = await readFile(path.join(out, 'meet/main-stage.html'), 'utf8');
    const join = await readFile(path.join(out, 'join/index.html'), 'utf8');
    assert.ok(side.includes('<html lang="en" class="saw-meet saw-meet-side">'));
    assert.ok(stage.includes('<html lang="en" class="saw-meet saw-meet-stage">'));
    assert.ok(join.includes('<html lang="en">') && !join.includes('saw-meet'));
    // No page of the add-on carries the app's link: only the launch window does.
    for (const [name, html] of [['side-panel.html', side], ['main-stage.html', stage], ['join/index.html', join]]) assert.ok(!html.includes(LISTEN_SCHEME), `${name} has no link to the app`);
    assert.ok(!(await readFile(path.join(out, 'web/meet-addon.js'), 'utf8')).includes(LISTEN_SCHEME));
  } finally {
    await rm(out, { recursive: true, force: true });
  }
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
    // Meet's wording and layout from the first render: the classes are in the page, not added by a later script.
    assert.ok(html.includes(`<html lang="en" class="saw-meet saw-meet-${frame === 'main-stage' ? 'stage' : 'side'}">`), 'the Meet classes are on <html>');
    assert.ok(html.indexOf('class="saw-meet ') < html.indexOf('<script'), 'before any script');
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
