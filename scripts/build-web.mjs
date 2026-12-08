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

import { readFile, writeFile, mkdir, rm, copyFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const WEB = path.join(ROOT, 'web');

// Entry modules, as published.
const ENTRIES = ['web/web-shim.js', 'map/map.js'];

export const CSP = [
  "default-src 'self'",
  "script-src 'self' https://accounts.google.com/gsi/client",
  "style-src 'self' https://accounts.google.com/gsi/style",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' https://docs.googleapis.com https://www.googleapis.com https://accounts.google.com/gsi/",
  'frame-src https://accounts.google.com/gsi/',
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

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

/** join/index.html from the workspace page (extension/map/map.html). */
export function joinPageHtml(mapHtml, { clientId = '' } = {}) {
  let html = String(mapHtml);
  const swap = (from, to) => {
    if (!html.includes(from)) throw new Error(`map.html no longer has ${from}`);
    html = html.replace(from, to);
  };
  swap('<meta charset="utf-8" />', [
    '<meta charset="utf-8" />',
    `    <meta http-equiv="Content-Security-Policy" content="${escapeAttr(CSP)}" />`,
    '    <meta name="referrer" content="no-referrer" />',
    `    <meta name="saw-web-client-id" content="${escapeAttr(clientId)}" />`,
    '    <meta name="description" content="Follow a shared Smile &amp; Wave call in your browser: its live AI notes, transcript, comments, team notes and enterprise map." />',
  ].join('\n'));
  swap('<title>Smile &amp; Wave workspace</title>', '<title>Smile &amp; Wave · Join a call</title>\n    <link rel="icon" href="../icons/icon.svg" type="image/svg+xml" />');
  swap('<link rel="stylesheet" href="map.css" />', '<link rel="stylesheet" href="../map/map.css" />\n    <link rel="stylesheet" href="../web/web.css" />');
  // Module scripts run in order: the stand-ins are in place before the page starts.
  swap('<script type="module" src="map.js"></script>', '<script type="module" src="../web/web-shim.js"></script>\n    <script type="module" src="../map/map.js"></script>');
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

async function readConfig() {
  const env = String(process.env.SAW_WEB_CLIENT_ID || '').trim();
  if (env) return { clientId: env };
  try {
    const c = JSON.parse(await readFile(path.join(WEB, 'config.json'), 'utf8'));
    return { clientId: String(c?.clientId || '').trim() };
  } catch {
    return { clientId: '' };
  }
}

async function copyTo(out, rel, from = sourceOf(rel)) {
  const to = path.join(out, rel);
  await mkdir(path.dirname(to), { recursive: true });
  await copyFile(from, to);
}

export async function buildWeb(out = path.join(ROOT, 'dist-web'), { clientId } = {}) {
  const config = clientId === undefined ? await readConfig() : { clientId };
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const modules = await moduleGraph();
  for (const rel of modules) await copyTo(out, rel);
  for (const rel of ['map/map.css', 'ui/base.css', 'web/web.css', 'icons/icon.svg', 'icons/icon128.png', 'icons/icon32.png']) await copyTo(out, rel);
  for (const f of await readdir(path.join(EXT, 'ui', 'fonts'))) await copyTo(out, `ui/fonts/${f}`);
  const page = joinPageHtml(await readFile(path.join(EXT, 'map', 'map.html'), 'utf8'), config);
  await mkdir(path.join(out, 'join'), { recursive: true });
  await writeFile(path.join(out, 'join', 'index.html'), page);
  await writeFile(path.join(out, 'index.html'), LANDING);
  await writeFile(path.join(out, '.nojekyll'), '');
  return { out, modules, clientId: config.clientId };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const out = path.resolve(process.argv[2] || path.join(ROOT, 'dist-web'));
  buildWeb(out).then((r) => {
    console.log(`Built ${path.relative(ROOT, r.out) || r.out}: join/index.html and ${r.modules.length} modules.`);
    if (!r.clientId) console.warn('No OAuth client ID (SAW_WEB_CLIENT_ID or web/config.json): the page will say sign-in isn’t set up.');
  }).catch((e) => { console.error(e); process.exit(1); });
}
