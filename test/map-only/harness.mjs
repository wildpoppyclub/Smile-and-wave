// Shared parts of the Smile & Wave Map library tests (run-library.mjs, run-map-window.mjs): the
// real app (Electron, from source, or a packaged copy via SAW_APP_BIN) off-screen, playing nothing,
// with its own test profiles; test/e2e/mock-server.mjs as Deepgram; a Claude stand-in of our own
// that answers map requests exactly as the mock server does (mapUpdateFor) and can stream them
// slowly on demand; and a stand-in for the installed Smile & Wave's folder (test keys sealed by
// seal-keys.cjs, test/map/sample-map.json as its map). Key values are never printed.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { statsOf } from '../../app/map-library.js';
import { writeSpeechWav } from '../e2e/helpers.mjs';
import { compactReply, KEYS, LISTEN_SCRIPT, mapUpdateFor, startMockServer } from '../e2e/mock-server.mjs';
import { messageEvents, sse } from '../mocks/anthropic-mock.mjs';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core');
export const electronPath = require('electron');

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const KEEP = process.env.KEEP === '1';
export const SAMPLE = JSON.parse(readFileSync(path.join(root, 'test', 'map', 'sample-map.json'), 'utf8'));
export const SAMPLE_NAME = 'Northline Freight, Harvest Foods'; // named from its two enterprises
export { KEYS };
const packaged = process.env.SAW_APP_BIN ? path.resolve(process.env.SAW_APP_BIN) : null;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Checks: each one is reported; a failed "must" ends its part of the run.

export const results = [];
export class Abort extends Error {}

export async function check(name, fn, { must = false } = {}) {
  try {
    const v = await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
    return v;
  } catch (e) {
    results.push({ name, ok: false, error: e });
    console.log(`  ✗ ${name}\n      ${String(e?.message || e).split('\n').filter(Boolean).slice(0, 10).join('\n      ')}`);
    if (must) throw new Abort(name);
    return undefined;
  }
}

export async function part(title, fn) {
  console.log(`\n${title}`);
  try {
    await fn();
  } catch (e) {
    if (e instanceof Abort) console.log(`  … the rest of this part is skipped (it needs: ${e.message})`);
    else {
      results.push({ name: `${title}: ran to the end`, ok: false, error: e });
      console.log(`  ✗ ${title}: stopped by an error\n      ${String(e?.stack || e).split('\n').slice(0, 8).join('\n      ')}`);
    }
  }
}

/** Resolves with fn()'s first truthy value; on time-out, says what it waited for and the last error. */
export async function waitFor(fn, { timeout = 20000, what = 'condition', every = 150 } = {}) {
  const end = Date.now() + timeout;
  let last = null;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}${last ? ` (last: ${last.message})` : ''}`);
    await sleep(every);
  }
}

/** The error message an IPC call rejected with, without Electron's prefix. */
export const ipcMessage = (e) => String(e?.message || e).replace(/^[\s\S]*Error invoking remote method '[^']+': (Error: )?/, '');

// ---------------------------------------------------------------------------
// Files on disk

/** JSON on disk. A file that is there but does not parse is an error at once (writes are atomic). */
export async function readJson(file) {
  for (let i = 0; ; i += 1) {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      // Windows may hold a file for a moment while another takes its place.
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code) || i >= 10) throw new Error(`${path.basename(file)}: ${e.message}`);
      await sleep(50);
    }
  }
}

export const mapsDir = (userData) => path.join(userData, 'maps');

/**
 * The library on disk is whole: index.json and every map file parse, each listed map has its file
 * with the same id and name, the index's stats are the file's, nothing is left half-written (*.tmp),
 * no map file is off the list, and the active map is one of them. `except`: ids whose files are
 * left unreadable on purpose (in the maps folder or the trash).
 */
export async function libraryOnDisk(userData, { except = [] } = {}) {
  const dir = mapsDir(userData);
  const index = await readJson(path.join(dir, 'index.json'));
  assert.equal(index.version, 1, 'index version');
  assert.ok(Array.isArray(index.maps), 'index.maps is a list');
  assert.equal(typeof index.importedFromMainApp, 'boolean', 'index.importedFromMainApp');
  const names = readdirSync(dir);
  const trash = existsSync(path.join(dir, 'trash')) ? readdirSync(path.join(dir, 'trash')) : [];
  assert.deepEqual([...names, ...trash].filter((n) => n.endsWith('.tmp')), [], 'no half-written *.tmp files');
  const files = {};
  for (const e of index.maps) {
    if (except.includes(e.id)) continue;
    const rec = await readJson(path.join(dir, `${e.id}.json`));
    assert.equal(rec.version, 1, `${e.id}: version`);
    assert.equal(rec.id, e.id, `${e.id}: id in the file`);
    assert.equal(rec.name, e.name, `${e.id}: name in the file and in the index`);
    assert.deepEqual(e.stats, statsOf(rec.map), `index stats of “${e.name}” match its file`);
    files[e.id] = rec;
  }
  const listed = new Set(index.maps.map((e) => `${e.id}.json`));
  assert.deepEqual(names.filter((n) => /^m-.*\.json$/.test(n) && !listed.has(n)), [], 'map files the index does not list');
  if (index.maps.length) assert.ok(index.maps.some((e) => e.id === index.active), 'the active map is on the list');
  for (const n of trash) if (!except.includes(n.replace(/\.json$/, ''))) await readJson(path.join(dir, 'trash', n));
  return { index, files, trash };
}

/** The library on disk once the delayed index write is done (it follows a save by 0.6 s). */
export const settledOnDisk = (userData, opts = {}) => waitFor(() => libraryOnDisk(userData, opts), { timeout: 8000, what: 'the library on disk to be whole and consistent' });

// ---------------------------------------------------------------------------
// Claude, for these tests: map requests answered as test/e2e/mock-server.mjs answers them
// (mapUpdateFor), streamed in 400-character parts, ctl.delayMs between parts (raise it to keep a
// reply streaming for a few seconds; ctl.answer(body) gives another reply, or nothing for the usual
// one). log: { body, at, keyIn, done } per map request.

export async function startClaude({ cert, key }) {
  const log = [];
  const ctl = { delayMs: 2, answer: null };
  const server = https.createServer({ cert, key }, (req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const url = new URL(req.url, 'https://api.anthropic.com');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': req.headers['access-control-request-headers'] || '*' });
        return res.end();
      }
      if (url.pathname.startsWith('/v1/models/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: url.pathname.split('/').pop(), type: 'model', display_name: 'Mock', created_at: '2026-01-01T00:00:00Z' }));
      }
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      if (url.pathname === '/v1/messages' && req.method === 'POST' && /You keep a live business architecture sketch/.test(body?.system?.[0]?.text || '')) {
        // Which headers carried the test key (names only: key values are never printed).
        const keyIn = Object.keys(req.headers).filter((k) => String(req.headers[k]).includes(KEYS.anthropic));
        const entry = { body, at: Date.now(), keyIn, done: false };
        log.push(entry);
        res.on('finish', () => {
          entry.done = true;
        });
        res.on('close', () => {
          entry.done = true;
        });
        return sse(res, messageEvents({ model: body.model, text: JSON.stringify(ctl.answer?.(body) ?? compactReply(mapUpdateFor(body))), chunk: 400 }), { delayMs: ctl.delayMs });
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end(`test Claude: no route for ${req.method} ${url.pathname}`);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    log,
    ctl,
    close: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

// The parts of a map request (see buildMapUserMessage in extension/lib/enterprise-mapper.js).
export const contentOf = (r) => String(r?.body?.messages?.[0]?.content || '');
export const tagOf = (r, tag) => contentOf(r).match(new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`))?.[1] || '';

// ---------------------------------------------------------------------------
// The stand-ins, and a folder for everything

/** `mainApp: false`: no stand-in for the installed Smile & Wave (its sealed keys are a Windows matter). */
export async function setUp(prefix, { mainApp = true } = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), prefix));
  mkdirSync(path.join(tmp, 'fixtures'), { recursive: true });
  const wav = path.join(tmp, 'fixtures', 'speech.wav');
  writeSpeechWav(wav);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem'),
    '-subj', '/CN=smile-and-wave-map-test', '-addext', 'subjectAltName=DNS:api.anthropic.com,DNS:api.deepgram.com',
  ], { stdio: 'ignore' });
  const tls = { cert: readFileSync(path.join(tmp, 'cert.pem')), key: readFileSync(path.join(tmp, 'key.pem')) };
  const mock = await startMockServer({ ...tls, fixturesDir: path.join(tmp, 'fixtures') });
  const claude = await startClaude(tls);
  console.log(`  Deepgram stand-in on 127.0.0.1:${mock.port}, Claude stand-in on 127.0.0.1:${claude.port}`);
  // The installed Smile & Wave, as this app sees it: its folder, its keys sealed the same way, and a map.
  const mainDir = path.join(tmp, 'Smile & Wave');
  mkdirSync(mainDir, { recursive: true });
  if (mainApp) {
    execFileSync(electronPath, [path.join(root, 'test', 'map-only', 'seal-keys.cjs')], {
      env: { ...process.env, SEAL_DIR: mainDir, SEAL_VALUES: JSON.stringify({ deepgramApiKey: KEYS.deepgram, anthropicApiKey: KEYS.anthropic }) },
      stdio: 'ignore',
      timeout: 60000,
    });
    const mainSettingsFile = path.join(mainDir, 'smile-and-wave.json');
    const mainSettings = JSON.parse(readFileSync(mainSettingsFile, 'utf8'));
    mainSettings.local.enterpriseMap = SAMPLE;
    writeFileSync(mainSettingsFile, JSON.stringify(mainSettings, null, 2));
    console.log('  a stand-in Smile & Wave folder holds sealed test keys and test/map/sample-map.json as its map');
  }
  const noMainApp = path.join(tmp, 'no-smile-and-wave');
  mkdirSync(noMainApp, { recursive: true });
  return {
    tmp, wav, mock, claude, mainDir, noMainApp,
    ports: { deepgram: mock.port, anthropic: claude.port },
    async tearDown() {
      await mock.close().catch(() => {});
      await claude.close().catch(() => {});
    },
  };
}

/** The summary, the temp folder kept or removed, and the exit code. */
export function finish(env) {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
  for (const f of failed) console.log(`  ✗ ${f.name}`);
  if (failed.length && logTail.length) console.log(`\nLast app messages:\n  ${logTail.slice(-25).join('\n  ')}`);
  if (KEEP) console.log(`\nKept: ${env.tmp}`);
  else rmSync(env.tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

// ---------------------------------------------------------------------------
// The app

export let logTail = [];
function keep(src) {
  return (d) => {
    logTail.push(...String(d).split('\n').filter((l) => l.trim() && !/deprecated|Debugger|nodejs\.org/.test(l)).map((l) => `[${src}] ${l}`));
    if (logTail.length > 80) logTail = logTail.slice(-80);
  };
}

export function watchPage(page, name) {
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') keep(name)(m.text());
  });
  page.on('pageerror', (e) => keep(name)(`pageerror: ${e.message}`));
}

/**
 * The app. `fast`: map updates come quickly (SAW_FAST_MAP); without it, at the pace of a real call.
 * `cable`: the name of the fake input that stands in for a virtual cable, '' for a computer without one.
 */
export async function launch(env, { userData, mainDir = env.mainDir, fast = true, cable = 'fake' }) {
  const app = await _electron.launch({
    executablePath: packaged || electronPath,
    args: [
      // Not --use-fake-ui-for-media-stream: it refuses “This PC’s sound”. The app grants what it needs itself.
      '--use-fake-device-for-media-stream',
      '--mute-audio',
      // A Mac would ask for its keychain, and its sandbox keeps the fake sound's file from being read.
      ...(process.platform === 'darwin' ? ['--use-mock-keychain', '--no-sandbox'] : []),
      `--use-file-for-fake-audio-capture=${env.wav}`,
      `--host-resolver-rules=MAP api.anthropic.com 127.0.0.1:${env.ports.anthropic}, MAP api.deepgram.com 127.0.0.1:${env.ports.deepgram}`,
      '--no-proxy-server',
      '--ignore-certificate-errors',
      '--autoplay-policy=no-user-gesture-required',
      ...(packaged ? [] : [root]),
    ],
    env: {
      ...process.env,
      SAW_USER_DATA: userData,
      SAW_OFFSCREEN: '1',
      SAW_MAIN_APP_DIR: mainDir,
      SAW_TEST_CABLE_LABEL: cable,
      SAW_FAST_MAP: fast ? '1' : '',
    },
    timeout: 60000,
  });
  app.process().stdout?.on('data', keep('main'));
  app.process().stderr?.on('data', keep('main'));
  const control = await app.firstWindow();
  watchPage(control, 'control');
  await control.waitForLoadState('domcontentloaded');
  await waitFor(() => control.evaluate(() => Boolean(window.sawApp?.maps && window.chrome?.storage?.session)), { what: 'the control window' });
  return { app, control, maps: api(control) };
}

/** sawApp.maps and chrome.storage.session, from a window. */
export function api(page) {
  return {
    list: () => page.evaluate(() => sawApp.maps.list()),
    get: (id) => page.evaluate((i) => sawApp.maps.get(i), id),
    save: (id, map) => page.evaluate(([i, m]) => sawApp.maps.save(i, m), [id, map]),
    create: (o) => page.evaluate((x) => sawApp.maps.create(x), o),
    duplicate: (id, name) => page.evaluate(([i, n]) => sawApp.maps.duplicate(i, n), [id, name]),
    update: (id, patch) => page.evaluate(([i, p]) => sawApp.maps.update(i, p), [id, patch]),
    remove: (id) => page.evaluate((i) => sawApp.maps.remove(i), id),
    setActive: (id) => page.evaluate((i) => sawApp.maps.setActive(i), id),
    edit: (id, op) => page.evaluate(([i, o]) => sawApp.maps.edit(i, o), [id, op]),
    importMap: () => page.evaluate(() => sawApp.maps.importFromMainApp()),
    importKeys: () => page.evaluate(() => sawApp.keys.importFromMainApp()),
    session: async (key) => (await page.evaluate((k) => chrome.storage.session.get(k), key))?.[key],
    setSession: (items) => page.evaluate((it) => chrome.storage.session.set(it), items),
  };
}

/** Every window but the control window, closed (the map window opens on Start). */
export async function closeMapWindow(app) {
  await app.evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed() && !w.webContents.getURL().includes('/app/renderer/map-only.html')) w.close();
    }
  });
}

export const disc = (rec, id) => rec?.map?.discussions?.find((d) => d.id === id) || null;

/** The call as the control window shows it, and its live state. */
export function callHelpers({ app, control, maps }, claude) {
  const heard = async () => Number((await control.locator('#statusText').textContent()).match(/(\d+) lines? heard/)?.[1] || 0);
  const live = () => maps.session('enterpriseMapLive');
  const view = () => maps.session('callView');
  /** No new line and no new map request for a while, and no update on its way: resolves with the lines heard. */
  const quiet = (what) => {
    let n = -1;
    let r = -1;
    let since = 0;
    return waitFor(async () => {
      const [h, l] = [await heard(), await live()];
      if (h !== n || claude.log.length !== r) {
        [n, r, since] = [h, claude.log.length, Date.now()];
        return false;
      }
      return Date.now() - since > 3500 && l?.state !== 'updating' && claude.log.every((x) => x.done) ? h || 0.5 : false;
    }, { timeout: 45000, what });
  };
  /** Start in the control window. The map window opens (or comes forward); closeMap closes it again. */
  const startCall = async ({ closeMap = true } = {}) => {
    await waitFor(async () => (await control.locator('#inputDevice option').count()) > 0, { what: 'the inputs' });
    // “This PC’s sound”, with the call coming through the (fake) cable: then this choice shows.
    await control.locator('#outputDevice').selectOption('none');
    const opened = closeMap ? app.waitForEvent('window', { timeout: 20000 }).catch(() => null) : null;
    await control.locator('#startBtn').click();
    await control.locator('#stopBtn').waitFor({ state: 'visible', timeout: 20000 });
    if (closeMap) {
      await opened;
      await closeMapWindow(app);
    }
    return waitFor(async () => {
      const x = await view();
      return x?.state === 'live' && x.discussionId ? x : null;
    }, { what: 'callView to say live' });
  };
  const stopCall = async () => {
    if (await control.locator('#stopBtn').isVisible()) await control.locator('#stopBtn').click();
    await control.locator('#statusText', { hasText: 'Ready' }).waitFor({ timeout: 30000 });
    await waitFor(async () => (await view())?.state === 'ended', { what: 'callView to say ended' });
    await waitFor(async () => !/Finishing/.test(await control.locator('#mapText').textContent()), { timeout: 30000, what: 'the last update' });
  };
  return { heard, live, view, quiet, startCall, stopCall };
}

// ---------------------------------------------------------------------------
// More lines from the fake Deepgram, on demand. It sends LISTEN_SCRIPT once per connection, keyed
// by seconds of audio received: say() appends a final line to it (at: 0), so every open connection
// (the call's and the microphone's) sends it with its next audio chunk.

const said = [];
let sayAt = 30;
export function say(text, speaker = 0) {
  const words = text.split(/\s+/);
  const start = sayAt;
  const end = +(start + 0.3 * words.length).toFixed(3);
  sayAt = end + 1;
  const step = (end - start) / words.length;
  const msg = {
    type: 'Results', channel_index: [0, 1], duration: +(end - start).toFixed(3), start, is_final: true, speech_final: true, from_finalize: false,
    channel: {
      alternatives: [{
        transcript: text,
        confidence: 0.97,
        words: words.map((w, i) => ({
          word: w.toLowerCase().replace(/[^a-z0-9']/g, ''), punctuated_word: w,
          start: +(start + i * step).toFixed(3), end: +(start + (i + 1) * step).toFixed(3), confidence: 0.97, speaker,
        })),
      }],
    },
    metadata: { request_id: 'mock', model_info: { name: 'nova-3' } },
  };
  const entry = { at: 0, msg };
  LISTEN_SCRIPT.push(entry);
  said.push(entry);
}

/** The script as it was (lines said are sent again on every new connection otherwise). */
export function unsayAll() {
  for (const e of said) {
    const i = LISTEN_SCRIPT.indexOf(e);
    if (i >= 0) LISTEN_SCRIPT.splice(i, 1);
  }
  said.length = 0;
}
