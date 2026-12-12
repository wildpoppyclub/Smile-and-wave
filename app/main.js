// Smile & Wave Map (Electron): the map-only fork of the Smile & Wave desktop app.
//
// It listens to a call the way Smile & Wave does (the call app's sound through a
// virtual cable such as VB-CABLE's "CABLE Output", plus your own microphone),
// writes it down with Deepgram and draws the enterprise map with Claude, live,
// with the questions to ask next. Nothing else: no polite rewriting or voice, no
// captions, no Google sign-in or Docs, no sharing, no Google Meet add-on.
//
// It runs beside an installed Smile & Wave without touching it: its own app id,
// name, settings folder and single-instance lock. It never registers the
// smileandwave:// link, never starts with Windows and never updates itself.
//
// Windows: the control window (app/renderer/map-only.html: keys, devices, Start
// and Stop; it runs the engine) and the map window (extension/map/map.html, in
// its map-only layout). Pages get a small chrome.* bridge from preload.cjs.

import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, net, protocol, safeStorage, screen, session, shell, systemPreferences, Tray } from 'electron';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deleteElement, normalizeMap, removeDiscussion, renameDiscussion, renameElement, startDiscussion } from '../extension/lib/enterprise-map.js';
import { mainAppKeyStatus, readMainAppDomains, readMainAppKeys, readMainAppMap } from './main-app-keys.js';
import { cleanName, isEmptyMap, MapLibrary } from './map-library.js';
import { CallLibrary } from './call-library.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'app://smile';
const SERVED = ['app/', 'extension/'];
// Hosts the pages call directly: Claude and Deepgram.
const API_HOSTS = new Set(['api.anthropic.com', 'api.deepgram.com']);
const SECRET_FIELDS = ['anthropicApiKey', 'deepgramApiKey', 'elevenlabsApiKey'];
// The installed Smile & Wave's settings folder (read once, only when you ask to use its keys).
const MAIN_APP_NAME = 'Smile & Wave';
// Brings the map window up with its switcher, even while the call app has the keyboard.
const SWITCH_SHORTCUT = 'CommandOrControl+Alt+K';

if (process.env.SAW_USER_DATA) app.setPath('userData', process.env.SAW_USER_DATA);
if (['light', 'dark'].includes(process.env.SAW_THEME)) nativeTheme.themeSource = process.env.SAW_THEME;
// Tests (SAW_OFFSCREEN=1): windows open off-screen and out of the taskbar, with no tray icon,
// and keep drawing there (Windows would otherwise count them as covered and stop painting).
const OFFSCREEN = process.env.SAW_OFFSCREEN === '1';
if (OFFSCREEN) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const offscreen = () => (OFFSCREEN ? { x: -30000, y: -30000, skipTaskbar: true } : {});

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

let controlWin = null;
let mapWin = null;
let tray = null;
let quitting = false;
let sessionState = null; // what the control window reports: { running }
const sessionStore = {}; // chrome.storage.session stand-in (memory only)
let localStore = {}; // chrome.storage.local stand-in, persisted with API keys encrypted
let storePath = '';
let saving = Promise.resolve();
let library = null; // the maps (map-library.js)
let mainAppMap = false; // whether the installed Smile & Wave has a map to bring in
let calls = null; // the calls (call-library.js)
let callsWin = null;

// ---------------------------------------------------------------------------
// Storage (API keys encrypted with the OS keychain via safeStorage)

function canEncrypt() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

function conceal(v) {
  return typeof v === 'string' && v && canEncrypt() ? { enc: safeStorage.encryptString(v).toString('base64') } : v;
}

function reveal(v) {
  if (v && typeof v === 'object' && v.enc) {
    try {
      return safeStorage.decryptString(Buffer.from(v.enc, 'base64'));
    } catch {
      return '';
    }
  }
  return typeof v === 'string' ? v : '';
}

/** Replace a file in one step (a temporary file, then a rename), retried while Windows holds it. */
async function replaceFile(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, data, { mode: 0o600, flush: true });
  for (let i = 0; ; i += 1) {
    try {
      await rename(tmp, file);
      return;
    } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e?.code) || i >= 9) {
        await rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
      await new Promise((r) => setTimeout(r, 40 * 2 ** Math.min(i, 5)));
    }
  }
}

async function loadStore() {
  storePath = path.join(app.getPath('userData'), 'smile-and-wave-map.json');
  let text = null;
  try {
    text = await readFile(storePath, 'utf8');
  } catch {
    text = null; // first run
  }
  try {
    if (text === null) throw Object.assign(new Error('none'), { none: true });
    const raw = JSON.parse(text);
    const s = raw.local?.settings;
    if (s) {
      for (const f of SECRET_FIELDS) {
        if (s[f] && typeof s[f] === 'object') s[f] = reveal(s[f]);
      }
    }
    localStore = raw.local || {};
  } catch (e) {
    localStore = {};
    // A settings file that can't be read is kept aside, never overwritten: keys and the first version's map stay recoverable.
    if (!e?.none) await rename(storePath, `${storePath}.unreadable-${Date.now()}`).catch(() => {});
  }
}

function persistStore() {
  const copy = JSON.parse(JSON.stringify(localStore));
  const s = copy.settings;
  if (s) {
    for (const f of SECRET_FIELDS) s[f] = conceal(s[f]);
  }
  saving = saving
    .then(() => mkdir(path.dirname(storePath), { recursive: true }))
    .then(() => replaceFile(storePath, JSON.stringify({ version: 1, local: copy }, null, 2)))
    .catch((e) => console.error('Could not save settings:', e.message));
  return saving;
}

function areaOf(name) {
  return name === 'session' ? sessionStore : localStore;
}

function pick(area, keys) {
  if (keys == null) return { ...area };
  const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
  const out = {};
  for (const k of list) {
    if (k in area) out[k] = area[k];
    else if (keys && typeof keys === 'object' && !Array.isArray(keys)) out[k] = keys[k];
  }
  return out;
}

function broadcast(channel, ...args) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, ...args);
  }
}

async function storageSet(name, items) {
  const area = areaOf(name);
  const changes = {};
  for (const [k, v] of Object.entries(items || {})) {
    changes[k] = { oldValue: area[k], newValue: v };
    area[k] = v;
  }
  if (name === 'local') await persistStore();
  broadcast('storage:changed', changes, name);
}

async function storageRemove(name, keys) {
  const area = areaOf(name);
  const changes = {};
  for (const k of [].concat(keys || [])) {
    if (k in area) {
      changes[k] = { oldValue: area[k], newValue: undefined };
      delete area[k];
    }
  }
  if (name === 'local') await persistStore();
  broadcast('storage:changed', changes, name);
}

// ---------------------------------------------------------------------------
// The keys of the installed Smile & Wave, copied once when you click "Use my keys
// from Smile & Wave" (see main-app-keys.js). They go straight into this app's own
// encrypted settings and are never shown, logged or sent anywhere but Deepgram
// and Anthropic.

function mainAppDir() {
  return process.env.SAW_MAIN_APP_DIR || path.join(app.getPath('appData'), MAIN_APP_NAME);
}

async function mainAppKeys() {
  if (process.platform !== 'win32' && !process.env.SAW_MAIN_APP_DIR) return { found: false, deepgram: false, anthropic: false };
  return mainAppKeyStatus(mainAppDir());
}

/**
 * Whether the installed Smile & Wave is open: Chromium holds its "lockfile" open (others may
 * only read it) while it runs, and Windows deletes the file when it closes.
 */
async function mainAppRunning() {
  const lock = path.join(mainAppDir(), 'lockfile');
  if (process.platform !== 'win32' || !existsSync(lock)) return false;
  try {
    const f = await open(lock, 'r+');
    await f.close();
    return false; // left over: nobody holds it
  } catch (e) {
    return ['EBUSY', 'EPERM', 'EACCES'].includes(e?.code);
  }
}

async function importMainAppKeys() {
  let patch;
  try {
    patch = await readMainAppKeys(mainAppDir());
  } catch (e) {
    return { ok: false, error: `Couldn’t copy the keys: ${e.message}. Paste them below instead.` };
  }
  const current = localStore.settings && typeof localStore.settings === 'object' ? localStore.settings : {};
  await storageSet('local', { settings: { ...current, ...patch, enterpriseMap: true } });
  // The map comes along in the same click, as a map of its own.
  const brought = library && !library.index.importedFromMainApp ? await importMainAppMap().catch(() => null) : null;
  return { ok: true, deepgram: Boolean(patch.deepgramApiKey), anthropic: Boolean(patch.anthropicApiKey), map: brought?.ok ? brought.entry : null };
}

// ---------------------------------------------------------------------------
// The maps: many named maps, one file each (map-library.js). Pages read and
// write them here; every change goes out to every window.

function indexInfo() {
  return { maps: library.list(), active: library.active, importedFromMainApp: library.index.importedFromMainApp, mainAppMap: mainAppMap && !library.index.importedFromMainApp };
}

function sendIndex() {
  broadcast('maps:index', indexInfo());
}

/** A name for a map from what it is about: its enterprises. */
function nameFromMap(map, fallback) {
  const names = normalizeMap(map).enterprises.map((e) => e.name).filter(Boolean);
  if (!names.length) return fallback;
  return cleanName(names.length > 2 ? `${names.slice(0, 2).join(', ')} and more` : names.join(', '), fallback);
}

async function setUpLibrary() {
  library = await new MapLibrary({ dir: path.join(app.getPath('userData'), 'maps') }).init();
  const fresh = !library.list().length;
  if (fresh) {
    // From the first version: its one map becomes the first map of the library.
    const old = localStore.enterpriseMap;
    if (old && !isEmptyMap(old)) await library.create({ name: nameFromMap(old, 'My map'), map: old });
    else await library.create({ name: 'My map', auto: true });
  }
  mainAppMap = Boolean(await readMainAppMap(mainAppDir()).catch(() => null));
  // Someone who already uses this app (keys copied or pasted in the first version) gets the
  // installed Smile & Wave's map brought across once, on this version's first start.
  const s = localStore.settings || {};
  if (fresh && mainAppMap && !library.index.importedFromMainApp && (s.deepgramApiKey || s.anthropicApiKey)) {
    await importMainAppMap().catch((e) => console.warn('Could not bring in the Smile & Wave map:', e.message));
  }
}

/** The calls: one file each (call-library.js). Every change goes out to every window. */
async function setUpCalls() {
  calls = await new CallLibrary({ dir: path.join(app.getPath('userData'), 'calls'), onChange: (c) => broadcast('calls:changed', c) }).init();
}

/** The installed Smile & Wave's map, as a map of its own here: once, one import at a time. */
let importing = null;
function importMainAppMap() {
  importing ||= (async () => {
    if (library.index.importedFromMainApp) return { ok: false, error: 'Your map from Smile & Wave is already here.' };
    const map = await readMainAppMap(mainAppDir());
    if (!map || isEmptyMap(normalizeMap(map))) return { ok: false, error: 'Smile & Wave has no map this version can bring in.' };
    const before = library.active;
    // Only the empty "My map" the app made by itself makes way for it, never a map you made or named.
    const auto = Boolean(library.entry(before)?.auto) && isEmptyMap((await library.get(before).catch(() => null))?.map ?? { version: 0 });
    const entry = await library.create({ name: nameFromMap(map, 'Map from Smile & Wave'), map });
    await library.markImported();
    const fed = sessionState?.running && sessionState.mapId === before;
    if (auto && before !== entry.id && !fed) await library.remove(before).catch(() => {});
    sendIndex();
    return { ok: true, entry };
  })().finally(() => {
    importing = null;
  });
  return importing;
}

// Changes made in the map window are applied here, to the newest copy of the map, in one step:
// a reply streaming in for the call sees the new version and merges into it.
const EDITS = {
  'new-session': (map, o) => (map.discussions.some((d) => d.id === o.id) ? null : startDiscussion(map, { id: String(o.id || ''), title: o.title, startedAt: Date.now() })),
  'rename-session': (map, o) => renameDiscussion(map, String(o.id || ''), o.title),
  'delete-session': (map, o) => removeDiscussion(map, String(o.id || '')),
  'rename-element': (map, o) => renameElement(map, String(o.id || ''), o.name),
  'delete-element': (map, o) => deleteElement(map, String(o.id || '')),
};

async function editMap(id, op) {
  const fn = EDITS[op?.kind];
  if (!fn) return { ok: false, error: 'That change isn’t known here.' };
  if (op.kind === 'new-session' && !/^s-[a-z0-9]{4,20}$/.test(String(op.id || ''))) return { ok: false, error: 'Not a session id.' };
  if (op.kind === 'delete-session' && sessionState?.running && sessionState.mapId === id && sessionState.sessionId === op.id) {
    return { ok: false, error: 'The call is drawing into this session. Switch to another session first.' };
  }
  const rec = await library.get(id); // throws when the map can't be read: nothing is changed then
  if (!rec) return { ok: false, error: 'That map is gone.' };
  const next = fn(rec.map, op);
  if (!next) return { ok: false, unchanged: true };
  next.updatedAt = Math.max(Date.now(), (rec.map.updatedAt || 0) + 1);
  await library.save(id, next);
  broadcast('maps:changed', { id, entry: library.entry(id), map: (await library.get(id))?.map || null });
  sendIndex();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Serving the app's files on app://smile, and API calls without CORS trouble

async function serveApp(req) {
  const url = new URL(req.url);
  const file = path.resolve(ROOT, decodeURIComponent(url.pathname).replace(/^\/+/, ''));
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  if (!file.startsWith(ROOT + path.sep) || !SERVED.some((p) => rel.startsWith(p))) {
    return new Response('Not found', { status: 404 });
  }
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self' https: wss:",
    "worker-src 'self' blob:",
  ].join('; ');
  if (rel.endsWith('.html')) {
    let html = await readFile(file, 'utf8').catch(() => null);
    if (html === null) return new Response('Not found', { status: 404 });
    if (rel.startsWith('extension/')) html = html.replace('<head>', '<head><script src="/app/renderer/chrome-bridge.js"></script>');
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp } });
  }
  return net.fetch(pathToFileURL(file).toString());
}

function apiHosts() {
  const hosts = new Set(API_HOSTS);
  const s = localStore.settings || {};
  for (const u of [s.anthropicBaseUrl, s.deepgramBaseUrl]) {
    try {
      if (u) hosts.add(new URL(u).hostname);
    } catch {
      /* ignore bad URLs */
    }
  }
  return hosts;
}

async function handleHttps(req) {
  const host = new URL(req.url).hostname;
  if (!apiHosts().has(host)) return net.fetch(req, { bypassCustomProtocolHandlers: true });
  const cors = {
    'access-control-allow-origin': ORIGIN,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': req.headers.get('access-control-request-headers') || '*',
    'access-control-expose-headers': '*',
    'access-control-max-age': '600',
  };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const res = await net.fetch(req, { bypassCustomProtocolHandlers: true });
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  const noBody = [101, 204, 205, 304].includes(res.status);
  return new Response(noBody ? null : res.body, { status: res.status, statusText: res.statusText, headers });
}

// ---------------------------------------------------------------------------
// Windows

const preload = path.join(ROOT, 'app', 'preload.cjs');
const windowIcon = process.platform === 'linux' ? { icon: path.join(ROOT, 'extension', 'icons', 'icon128.png') } : {};

function palette(dark = nativeTheme.shouldUseDarkColors) {
  return dark ? { bg: '#0b0b0c', symbols: '#a0a0a9' } : { bg: '#f7f7f8', symbols: '#5d5d66' };
}

function titleBar(height) {
  if (process.platform === 'darwin') return { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: Math.round(height / 2 - 6) } };
  const { bg, symbols } = palette();
  return { titleBarStyle: 'hidden', titleBarOverlay: { color: bg, symbolColor: symbols, height } };
}

function applyTheme(win, dark) {
  if (!win || win.isDestroyed()) return;
  const { bg, symbols } = palette(dark);
  win.setBackgroundColor(bg);
  if (process.platform !== 'darwin') {
    try {
      win.setTitleBarOverlay({ color: bg, symbolColor: symbols });
    } catch {
      /* no overlay on this window */
    }
  }
}

function secureWebPreferences(extra = {}) {
  return {
    preload,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    spellcheck: false,
    additionalArguments: [`--saw-version=${app.getVersion()}`],
    ...extra,
  };
}

async function openExternal(url) {
  if (!/^https:\/\//.test(String(url))) return;
  await shell.openExternal(url);
}

function lockDown(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(ORIGIN)) {
      e.preventDefault();
      openExternal(url);
    }
  });
}

function createControlWindow() {
  const area = screen.getPrimaryDisplay().workArea;
  controlWin = new BrowserWindow({
    width: 420,
    height: Math.min(860, area.height - 40),
    minWidth: 360,
    minHeight: 480,
    title: 'Smile & Wave Map',
    ...windowIcon,
    ...offscreen(),
    show: false,
    backgroundColor: palette().bg,
    ...titleBar(40),
    // The engine runs here: it keeps going while the window is hidden or behind the call.
    webPreferences: secureWebPreferences({ backgroundThrottling: false }),
  });
  lockDown(controlWin);
  controlWin.loadURL(`${ORIGIN}/app/renderer/map-only.html`);
  controlWin.once('ready-to-show', () => controlWin.show());
  controlWin.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    // Closing the window while listening keeps the call mapped (the tray icon has Stop and Quit).
    if (sessionState?.running) {
      controlWin.hide();
      return;
    }
    quitWhenDone();
  });
}

/**
 * What this computer plays, by Chromium's name for it. "loopbackWithoutChrome" is every app on every
 * speaker but this app itself: Windows has that from build 20348 on (Windows 11), macOS from 14.2 on,
 * where it asks the person first ("System Audio Recording"). An older Windows gives "loopback", the
 * default speaker alone, this app included (call-sound.js listens to the cable alone while a call
 * plays into it, so what is played here is not heard again). '' where there is nothing of the kind.
 */
function nameOfPcSound() {
  if (process.platform === 'win32') return Number(os.release().split('.')[2]) >= 20348 ? 'loopbackWithoutChrome' : 'loopback';
  if (process.platform !== 'darwin') return '';
  const [major, minor = 0] = process.getSystemVersion().split('.').map(Number);
  return major > 14 || (major === 14 && minor >= 2) ? 'loopbackWithoutChrome' : '';
}
const PC_SOUND = nameOfPcSound();

/**
 * "This PC's sound" (app/renderer/call-sound.js): the control window may hear what the computer plays,
 * so a call needs no setting up. Sound only: a request for a picture is refused, so the screen is
 * never captured.
 */
function hearThisPc(request, give) {
  const ours = controlWin && !controlWin.isDestroyed() && request.frame === controlWin.webContents.mainFrame;
  give(PC_SOUND && ours && request.audioRequested && !request.videoRequested ? { audio: PC_SOUND } : null);
}

// The enterprise map, its own window (extension/map/map.html in its map-only layout).
function sendMapCommand(cmd) {
  if (!cmd || !mapWin || mapWin.isDestroyed()) return;
  const go = () => mapWin?.webContents.send('map:command', cmd);
  if (mapWin.webContents.isLoading()) mapWin.webContents.once('did-finish-load', () => setTimeout(go, 300));
  else go();
}

function openMap(opts = {}) {
  if (mapWin && !mapWin.isDestroyed()) {
    if (mapWin.isMinimized()) mapWin.restore();
    mapWin.show();
    mapWin.focus();
    sendMapCommand(mapCommand(opts));
    return;
  }
  const saved = localStore.mapWindow;
  const fits = saved && screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return saved.x >= a.x - 40 && saved.y >= a.y - 40 && saved.x < a.x + a.width - 120 && saved.y < a.y + a.height - 80;
  });
  mapWin = new BrowserWindow({
    width: fits ? saved.width : 1280,
    height: fits ? saved.height : 860,
    ...(fits ? { x: saved.x, y: saved.y } : {}),
    ...offscreen(),
    minWidth: 720,
    minHeight: 520,
    title: 'Enterprise map · Smile & Wave Map',
    ...windowIcon,
    backgroundColor: palette().bg,
    ...titleBar(40),
    webPreferences: secureWebPreferences(),
  });
  lockDown(mapWin);
  mapWin.loadURL(`${ORIGIN}/extension/map/map.html?only=map`);
  sendMapCommand(mapCommand(opts));
  mapWin.on('close', () => {
    if (mapWin.isMaximized() || mapWin.isMinimized() || mapWin.isFullScreen()) return;
    const b = mapWin.getBounds();
    storageSet('local', { mapWindow: { x: b.x, y: b.y, width: b.width, height: b.height } });
  });
  mapWin.on('closed', () => {
    mapWin = null;
  });
}

// Quitting waits (up to a minute) for the map's last update: a call that just stopped, or a
// session left mid-call, is still being finished. The windows go at once; the app a moment later.
let quitWhenIdle = false;
let quitTimer = null;
function finalQuit() {
  clearTimeout(quitTimer);
  quitting = true;
  app.quit();
}
function quitWhenDone() {
  if (!sessionState?.busy) {
    finalQuit();
    return;
  }
  quitWhenIdle = true;
  sendCommand('stop');
  for (const w of [controlWin, mapWin, callsWin]) if (w && !w.isDestroyed()) w.hide();
  clearTimeout(quitTimer);
  quitTimer = setTimeout(finalQuit, 60000);
}

// The calls, their own window (app/renderer/calls.html). With a call id: opens on that call.
function openCalls(opts = {}) {
  const id = typeof opts.callId === 'string' ? opts.callId : '';
  if (callsWin && !callsWin.isDestroyed()) {
    if (callsWin.isMinimized()) callsWin.restore();
    callsWin.show();
    callsWin.focus();
    if (id) callsWin.webContents.send('calls:show', { id });
    return;
  }
  callsWin = new BrowserWindow({
    width: 1100,
    height: 760,
    ...offscreen(),
    minWidth: 720,
    minHeight: 480,
    title: 'Calls · Smile & Wave Map',
    ...windowIcon,
    backgroundColor: palette().bg,
    ...titleBar(40),
    webPreferences: secureWebPreferences(),
  });
  lockDown(callsWin);
  callsWin.loadURL(`${ORIGIN}/app/renderer/calls.html${id ? `?call=${encodeURIComponent(id)}` : ''}`);
  callsWin.on('closed', () => {
    callsWin = null;
  });
}

/** What the map window is asked to do: its switcher, or one map's session (from the Calls window). */
function mapCommand(opts) {
  if (opts.command) return { type: opts.command };
  if (typeof opts.mapId === 'string' && opts.mapId) return { type: 'session', mapId: opts.mapId, sessionId: typeof opts.sessionId === 'string' ? opts.sessionId : '' };
  return null;
}

function showControl() {
  if (!controlWin || controlWin.isDestroyed()) createControlWindow();
  if (controlWin.isMinimized()) controlWin.restore();
  controlWin.show();
  controlWin.focus();
}

function sendCommand(type, extra = {}) {
  if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send('app:command', { ...extra, type });
}

function updateTray() {
  if (!tray) return;
  const running = Boolean(sessionState?.running);
  tray.setToolTip(running ? 'Smile & Wave Map: listening' : 'Smile & Wave Map');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: running ? 'Stop' : 'Start', click: () => sendCommand('toggle') },
      { type: 'separator' },
      { label: 'Show Smile & Wave Map', click: showControl },
      { label: 'Enterprise map', click: () => openMap() },
      { label: 'Calls', click: () => openCalls() },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
}

// chrome.runtime.sendMessage from the extension pages (the map window).
async function handleRuntime(msg) {
  switch (msg?.type) {
    case 'google-status':
      return { ok: true, connected: false, configured: false, email: '', redirectUrl: '' };
    case 'open-options':
      showControl();
      return { ok: true };
    case 'open-map':
      openMap();
      return { ok: true };
    default:
      return { ok: false, error: 'Not available in Smile & Wave Map.' };
  }
}

// ---------------------------------------------------------------------------
// IPC

function registerIpc() {
  ipcMain.handle('storage:get', (_e, name, keys) => pick(areaOf(name), keys));
  ipcMain.handle('storage:set', (_e, name, items) => storageSet(name, items));
  ipcMain.handle('storage:remove', (_e, name, keys) => storageRemove(name, keys));
  ipcMain.handle('runtime:send', (_e, msg) => handleRuntime(msg));
  ipcMain.handle('tabs:create', async (_e, url) => {
    await openExternal(url);
    return { ok: true };
  });
  // "Settings" anywhere means this app's one window, where the keys are.
  ipcMain.handle('app:open-settings', () => showControl());
  ipcMain.handle('app:show', () => showControl());
  ipcMain.handle('app:open-map', async (_e, opts) => {
    const o = opts && typeof opts === 'object' ? opts : {};
    // From the Calls window: that map becomes the active one (the map window follows it the way it
    // follows another window's choice, without moving a call's feed), then that session is asked for.
    if (typeof o.mapId === 'string' && library.entry(o.mapId) && library.active !== o.mapId) {
      await library.setActive(o.mapId);
      sendIndex();
    }
    openMap(o);
    return { ok: true };
  });
  ipcMain.handle('app:relay', () => {});
  ipcMain.handle('app:session-state', (_e, state) => {
    sessionState = state && typeof state === 'object' ? state : null;
    updateTray();
    // The control window was reloaded or crashed mid-call: a call still marked live ends at its last line.
    if (!sessionState?.running && !sessionState?.busy) calls?.endLive().catch(() => {});
    if (quitWhenIdle && !sessionState?.busy) finalQuit();
  });
  ipcMain.handle('app:show-captions', () => {});
  ipcMain.handle('app:reply', () => {});
  ipcMain.handle('app:save-file', async (_e, { filename, data }) => {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    let target;
    if (process.env.SAW_SAVE_DIR) target = path.join(process.env.SAW_SAVE_DIR, path.basename(filename));
    else {
      const parent = BrowserWindow.fromWebContents(_e.sender) || controlWin;
      const r = await dialog.showSaveDialog(parent, { defaultPath: path.join(app.getPath('documents'), path.basename(filename)) });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      target = r.filePath;
    }
    await writeFile(target, bytes);
    return { ok: true, path: target };
  });
  ipcMain.handle('app:media-access', async () => {
    if (process.platform !== 'darwin') return true;
    if (systemPreferences.getMediaAccessStatus('microphone') === 'granted') return true;
    return systemPreferences.askForMediaAccess('microphone');
  });
  ipcMain.handle('app:theme', (e, dark) => applyTheme(BrowserWindow.fromWebContents(e.sender), Boolean(dark)));
  ipcMain.handle('app:sound-settings', () => {
    const uri = { win32: 'ms-settings:sound', darwin: 'x-apple.systempreferences:com.apple.preference.sound' }[process.platform];
    if (uri) shell.openExternal(uri).catch(() => {});
  });
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    encrypted: canEncrypt(),
    mapOnly: true,
    fastMap: process.env.SAW_FAST_MAP === '1',
    testCable: process.env.SAW_TEST_CABLE_LABEL || '',
    pcSound: Boolean(PC_SOUND),
  }));
  ipcMain.handle('keys:main-app', () => mainAppKeys().catch(() => ({ found: false, deepgram: false, anthropic: false })));
  ipcMain.handle('keys:import', () => importMainAppKeys().catch((e) => ({ ok: false, error: e.message })));
  ipcMain.handle('main-app:running', () => mainAppRunning().catch(() => false));
  ipcMain.handle('main-app:domains', () => readMainAppDomains(mainAppDir()));

  // The map library.
  ipcMain.handle('maps:list', () => indexInfo());
  ipcMain.handle('maps:get', (_e, id) => library.get(String(id || '')));
  ipcMain.handle('maps:save', async (_e, id, map) => {
    const key = String(id || '');
    await library.save(key, map);
    const rec = await library.get(key);
    broadcast('maps:changed', { id: key, entry: library.entry(key), map: rec?.map || null });
    sendIndex();
    return { ok: true, updatedAt: library.entry(key)?.updatedAt || 0 };
  });
  ipcMain.handle('maps:create', async (_e, o) => {
    const entry = await library.create({ name: o?.name, map: o?.map || null, activate: o?.activate !== false });
    sendIndex();
    return entry;
  });
  ipcMain.handle('maps:duplicate', async (_e, id, name) => {
    const entry = await library.duplicate(String(id || ''), name);
    sendIndex();
    return entry;
  });
  ipcMain.handle('maps:update', async (_e, id, patch) => {
    const entry = await library.update(String(id || ''), patch && typeof patch === 'object' ? patch : {});
    sendIndex();
    return entry;
  });
  ipcMain.handle('maps:remove', async (_e, id) => {
    const key = String(id || '');
    if (sessionState?.running && sessionState.mapId === key) return { ok: false, error: 'The call is drawing on this map. Switch to another map first.' };
    try {
      const ok = await library.remove(key);
      sendIndex();
      return { ok };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('maps:edit', (_e, id, op) => editMap(String(id || ''), op && typeof op === 'object' ? op : {}).catch((e) => ({ ok: false, error: e.message })));
  ipcMain.handle('maps:set-active', async (_e, id) => {
    await library.setActive(String(id || ''));
    sendIndex();
    return library.active;
  });
  ipcMain.handle('maps:import-main-app', () => importMainAppMap().catch((e) => ({ ok: false, error: e.message })));

  // The calls (call-library.js). The library itself sends every change out as calls:changed.
  const callKey = (id) => String(id || '');
  ipcMain.handle('calls:list', () => calls.list());
  ipcMain.handle('calls:get', (_e, id) => calls.get(callKey(id)));
  ipcMain.handle('calls:for', (_e, mapId, sessionId) => calls.callsFor(String(mapId || ''), String(sessionId || '')));
  ipcMain.handle('calls:create', (_e, o) => calls.create(o && typeof o === 'object' ? o : {}));
  ipcMain.handle('calls:append', async (_e, id, lines) => (await calls.appendLines(callKey(id), Array.isArray(lines) ? lines : [])).length);
  ipcMain.handle('calls:add-feed', (_e, id, feed) => calls.addFeed(callKey(id), feed && typeof feed === 'object' ? feed : {}));
  ipcMain.handle('calls:end', (_e, id, at) => calls.end(callKey(id), Number(at) || 0));
  ipcMain.handle('calls:update', (_e, id, patch) => calls.update(callKey(id), patch && typeof patch === 'object' ? patch : {}));
  ipcMain.handle('calls:remove', async (_e, id) => {
    const e = calls.entry(callKey(id));
    if (e && !e.endedAt) return { ok: false, error: 'The call is still on. Stop it first.' };
    try {
      return { ok: await calls.remove(callKey(id)) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('app:open-calls', (_e, opts) => {
    openCalls(opts && typeof opts === 'object' ? opts : {});
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showControl());

  app.whenReady().then(async () => {
    await loadStore();
    await setUpLibrary();
    await setUpCalls().catch((e) => console.error('Could not open the calls:', e.message));
    protocol.handle('app', serveApp);
    protocol.handle('https', handleHttps);
    // "display-capture" is how a page asks for the PC's sound: the control window only (hearThisPc).
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'media' || permission === 'clipboard-sanitized-write' || (permission === 'display-capture' && wc === controlWin?.webContents)));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media' || permission === 'clipboard-sanitized-write');
    session.defaultSession.setDisplayMediaRequestHandler(hearThisPc, { useSystemPicker: false });
    registerIpc();
    createControlWindow();
    if (!OFFSCREEN) tray = new Tray(nativeImage.createFromPath(path.join(ROOT, 'app', 'assets', process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png')));
    tray?.on('click', showControl);
    updateTray();
    if (!OFFSCREEN && !globalShortcut.register(SWITCH_SHORTCUT, () => openMap({ command: 'switcher' }))) console.warn(`Shortcut ${SWITCH_SHORTCUT} is taken by another app.`);
  });

  app.on('activate', showControl);
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    quitWhenDone();
  });
  // Maps still being written finish before the app goes.
  let flushed = false;
  app.on('will-quit', (e) => {
    globalShortcut.unregisterAll();
    if (flushed || !library) return;
    e.preventDefault();
    Promise.all([library.flush(), calls?.flush()]).catch(() => {}).finally(() => {
      flushed = true;
      app.quit();
    });
  });
  // Quitting starts inside a window's own closing, or ⌘Q, which is held back there for a moment (see
  // quitWhenDone): macOS takes that for a change of mind. With the windows gone, it is asked again.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' || quitting) app.quit();
  });
}
