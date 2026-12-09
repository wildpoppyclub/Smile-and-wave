// Builds the browser join page: the workspace page from the extension, for
// following a shared call from any browser, phones too, with nothing installed.
//
//   node scripts/build-web.mjs [outDir]       (default: dist-web/)
//
// The page's own files are copied as they are: extension/map/ to map/, the
// extension/lib/ modules it imports to lib/, extension/ui/base.css and its
// fonts to ui/. web/ adds the stand-ins for the extension (web-shim.js: chrome.*
// and Google sign-in) and its styles. join/index.html is extension/map/map.html
// with those added, a Content-Security-Policy for Google Identity Services and
// the Google APIs, and the OAuth client ID:
//
//   SAW_WEB_CLIENT_ID (environment), else "clientId" in web/config.json.
//
// An OAuth client ID is public (the token model has no secret). Every path is
// relative, so the site works at any address (GitHub Pages serves it under
// /Smile-and-wave/). Links: <site>/join/#<doc id or Google Docs link>.
//
// The Google Meet add-on is the same page twice more, meet/side-panel.html and
// meet/main-stage.html, with web/meet-addon.js (and web/meet.css) after it,
// Google's Meet add-ons SDK allowed by the CSP, and the Google Cloud project
// number the add-on is deployed from:
//
//   SAW_MEET_PROJECT_NUMBER (environment), else "meetProjectNumber" in
//   web/config.json, else the number the OAuth client ID starts with.
//
// meet/deployment.json and scripts/deploy-meet-addon.mjs register it with Meet.
// Both Meet pages carry their classes on <html> from the start (saw-meet, and
// saw-meet-side or saw-meet-stage): the page words and lays itself out by them
// at its first render, before web/meet-addon.js has run.
//
// web/listen.html (with web/listen.js and web/listen.css, copied as they are) is
// the window the side panel's Start listening opens: a page of this site, on its
// own, that hands the desktop app's link to the browser. Meet lets the add-on's
// frame show nothing but https pages of this site, so the frame can't.

import { readFile, writeFile, mkdir, rm, copyFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const WEB = path.join(ROOT, 'web');

// Entry modules, as published.
const ENTRIES = ['web/web-shim.js', 'map/map.js', 'web/meet-addon.js', 'web/listen.js'];

// Google's Meet add-ons SDK, pinned (web/meet-addon.js loads it).
export const MEET_SDK_URL = 'https://www.gstatic.com/meetjs/addons/1.2.0/meet.addons.js';

const csp = (scripts = '') => [
  "default-src 'self'",
  `script-src 'self' https://accounts.google.com/gsi/client${scripts ? ` ${scripts}` : ''}`,
  "style-src 'self' https://accounts.google.com/gsi/style",
  "font-src 'self'",
  "img-src 'self' data:",
  // Not https://oauth2.googleapis.com/revoke: Switch account doesn't revoke at Google (web/web-shim.js
  // says why), so nothing on these pages may post a token there.
  "connect-src 'self' https://docs.googleapis.com https://www.googleapis.com https://accounts.google.com/gsi/",
  'frame-src https://accounts.google.com/gsi/',
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export const CSP = csp();
// In Meet: the SDK too. (frame-ancestors can't be set from a meta tag, and GitHub
// Pages sends no header that stops Meet framing the page.)
export const MEET_CSP = csp(MEET_SDK_URL);

const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A published path's source file: web/ from the repository's web/, the rest from extension/. */
function sourceOf(rel) {
  return rel.startsWith('web/') ? path.join(WEB, rel.slice(4)) : path.join(EXT, rel);
}

/** Every module the page loads (static and dynamic imports), as published paths. */
export async function moduleGraph(entries = ENTRIES) {
  const seen = new Set();
  const todo = [...entries];
  while (todo.length) {
    const rel = todo.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const code = await readFile(sourceOf(rel), 'utf8');
    const specs = [...code.matchAll(/(?:\bimport|\bexport)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] || m[2]);
    for (const spec of specs) {
      if (!spec.startsWith('.')) throw new Error(`${rel}: only relative imports can be published (${spec})`);
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      if (next.startsWith('..')) throw new Error(`${rel}: ${spec} is outside the site`);
      todo.push(next);
    }
  }
  return [...seen].sort();
}

/**
 * join/index.html from the workspace page (extension/map/map.html); with
 * `meet` ({ frame: 'side-panel' | 'main-stage', projectNumber }), a page of the
 * Google Meet add-on.
 */
export function joinPageHtml(mapHtml, { clientId = '', meet = null } = {}) {
  let html = String(mapHtml);
  const swap = (from, to) => {
    if (!html.includes(from)) throw new Error(`map.html no longer has ${from}`);
    html = html.replace(from, to);
  };
  swap('<meta charset="utf-8" />', [
    '<meta charset="utf-8" />',
    `    <meta http-equiv="Content-Security-Policy" content="${escapeAttr(meet ? MEET_CSP : CSP)}" />`,
    '    <meta name="referrer" content="no-referrer" />',
    `    <meta name="saw-web-client-id" content="${escapeAttr(clientId)}" />`,
    ...(meet ? [
      `    <meta name="saw-meet-frame" content="${meet.frame === 'main-stage' ? 'main-stage' : 'side-panel'}" />`,
      `    <meta name="saw-meet-project" content="${escapeAttr(meet.projectNumber || '')}" />`,
    ] : []),
    '    <meta name="description" content="Follow a shared Smile &amp; Wave call in your browser: its live AI notes, transcript, comments, team notes and enterprise map." />',
  ].join('\n'));
  // In Meet the page is worded and laid out by these classes, from its first render. (web/web-shim.js
  // adds them as well, from the meta tag above: a browser may still hold a page built without them.)
  if (meet) swap('<html lang="en">', `<html lang="en" class="saw-meet ${meet.frame === 'main-stage' ? 'saw-meet-stage' : 'saw-meet-side'}">`);
  const title = meet ? (meet.frame === 'main-stage' ? 'Smile &amp; Wave · Map' : 'Smile &amp; Wave') : 'Smile &amp; Wave · Join a call';
  swap('<title>Smile &amp; Wave workspace</title>', `<title>${title}</title>\n    <link rel="icon" href="../icons/icon.svg" type="image/svg+xml" />`);
  swap('<link rel="stylesheet" href="map.css" />', `<link rel="stylesheet" href="../map/map.css" />\n    <link rel="stylesheet" href="../web/web.css" />${meet ? '\n    <link rel="stylesheet" href="../web/meet.css" />' : ''}`);
  // Module scripts run in order: the stand-ins are in place before the page starts, the Meet add-on after it.
  swap('<script type="module" src="map.js"></script>', `<script type="module" src="../web/web-shim.js"></script>\n    <script type="module" src="../map/map.js"></script>${meet ? '\n    <script type="module" src="../web/meet-addon.js"></script>' : ''}`);
  return html;
}

const LANDING = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:" />
    <title>Smile &amp; Wave · Join a call</title>
    <link rel="icon" href="icons/icon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="ui/base.css" />
    <link rel="stylesheet" href="web/web.css" />
  </head>
  <body class="landing">
    <main>
      <h1>Smile &amp; Wave</h1>
      <p>Someone shared a call with you? Open the join link they sent: it looks like <code>…/join/#…</code>.</p>
      <p><a class="btn btn-primary" href="join/">Follow a shared call</a></p>
      <p><a href="https://github.com/wildpoppyclub/Smile-and-wave#join-from-a-browser-guests-phones">How it works</a></p>
    </main>
  </body>
</html>
`;

/** The Google Cloud project number an OAuth client ID belongs to (its leading digits), or ''. */
export function projectNumberOf(clientId) {
  return String(clientId || '').trim().match(/^(\d{6,})-/)?.[1] || '';
}

async function readConfig() {
  let file = {};
  try { file = JSON.parse(await readFile(path.join(WEB, 'config.json'), 'utf8')) || {}; } catch { /* none */ }
  const clientId = String(process.env.SAW_WEB_CLIENT_ID || '').trim() || String(file.clientId || '').trim();
  const meetProjectNumber = String(process.env.SAW_MEET_PROJECT_NUMBER || '').trim() || String(file.meetProjectNumber || '').trim() || projectNumberOf(clientId);
  return { clientId, meetProjectNumber };
}

async function copyTo(out, rel, from = sourceOf(rel)) {
  const to = path.join(out, rel);
  await mkdir(path.dirname(to), { recursive: true });
  await copyFile(from, to);
}

export async function buildWeb(out = path.join(ROOT, 'dist-web'), { clientId, meetProjectNumber } = {}) {
  const config = clientId === undefined ? await readConfig() : { clientId, meetProjectNumber: meetProjectNumber ?? projectNumberOf(clientId) };
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const modules = await moduleGraph();
  for (const rel of modules) await copyTo(out, rel);
  for (const rel of ['map/map.css', 'ui/base.css', 'web/web.css', 'web/meet.css', 'web/listen.html', 'web/listen.css', 'icons/icon.svg', 'icons/icon128.png', 'icons/icon48.png', 'icons/icon32.png']) await copyTo(out, rel);
  for (const f of await readdir(path.join(EXT, 'ui', 'fonts'))) await copyTo(out, `ui/fonts/${f}`);
  const mapHtml = await readFile(path.join(EXT, 'map', 'map.html'), 'utf8');
  await mkdir(path.join(out, 'join'), { recursive: true });
  await writeFile(path.join(out, 'join', 'index.html'), joinPageHtml(mapHtml, config));
  await mkdir(path.join(out, 'meet'), { recursive: true });
  for (const frame of ['side-panel', 'main-stage']) {
    await writeFile(path.join(out, 'meet', `${frame}.html`), joinPageHtml(mapHtml, { clientId: config.clientId, meet: { frame, projectNumber: config.meetProjectNumber } }));
  }
  await writeFile(path.join(out, 'index.html'), LANDING);
  await writeFile(path.join(out, '.nojekyll'), '');
  return { out, modules, clientId: config.clientId, meetProjectNumber: config.meetProjectNumber };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const out = path.resolve(process.argv[2] || path.join(ROOT, 'dist-web'));
  buildWeb(out).then((r) => {
    console.log(`Built ${path.relative(ROOT, r.out) || r.out}: join/index.html, meet/side-panel.html, meet/main-stage.html, web/listen.html and ${r.modules.length} modules.`);
    if (!r.meetProjectNumber) console.warn('No Google Cloud project number for the Meet add-on (SAW_MEET_PROJECT_NUMBER, web/config.json or the client ID).');
    if (!r.clientId) console.warn('No OAuth client ID (SAW_WEB_CLIENT_ID or web/config.json): the page will say sign-in isn’t set up.');
  }).catch((e) => { console.error(e); process.exit(1); });
}
