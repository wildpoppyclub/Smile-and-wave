// Smile & Wave desktop app (Electron). The same engine as the Chrome
// extension, listening to an audio input you choose: normally a virtual cable
// (BlackHole on macOS, VB-CABLE on Windows) that your call app plays into, so
// it works with the Zoom, Teams, Slack or Webex desktop apps.
//
// Windows: the control window (runs the engine), an always-on-top captions
// window (the extension's overlay) and the settings window (the extension's
// settings page). Extension pages get a small chrome.* bridge from preload.cjs.

import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, protocol, safeStorage, screen, session, shell, systemPreferences, Tray } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LISTEN_SCHEME, listenLinkFromArgv, parseListenLink } from '../extension/lib/listen-link.js';
import { BUNDLED, CableInstaller, compareVersions } from './cable.js';
import { GoogleSignIn } from './google-signin.js';
import { claimsLink, cleanMeetStore, confirmSeam, MeetAccounts, shareQuestion } from './listen-accounts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'app://smile';
const SERVED = ['app/', 'extension/'];
// Hosts the pages call directly: the AI and voice APIs, and Google Docs/Drive for live notes.
const API_HOSTS = new Set(['api.anthropic.com', 'api.deepgram.com', 'api.elevenlabs.io', 'docs.googleapis.com', 'www.googleapis.com']);
const SECRET_FIELDS = ['anthropicApiKey', 'deepgramApiKey', 'elevenlabsApiKey'];
const SHORTCUT = 'Alt+Shift+S';

if (process.env.SAW_USER_DATA) app.setPath('userData', process.env.SAW_USER_DATA);
// Follows the system's light or dark mode; SAW_THEME=light|dark forces one (screenshots).
if (['light', 'dark'].includes(process.env.SAW_THEME)) nativeTheme.themeSource = process.env.SAW_THEME;

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

let controlWin = null;
let captionsWin = null;
let settingsWin = null;
let mapWin = null;
let tray = null;
let quitting = false;
let sessionState = null; // what the control window reports: running, paused, mood...
const sessionStore = {}; // chrome.storage.session stand-in (memory only)
let localStore = {}; // chrome.storage.local stand-in, persisted with API keys encrypted
let storePath = '';
let saving = Promise.resolve();
// Google sign-in, kept out of the pages' storage: { client, account } (secrets encrypted on disk).
let googleStore = { client: null, account: null };
// The Google accounts every call is also shared with, so the Google Meet add-on can open your
// calls when it is signed in as another of your accounts: { owner, accounts } (listen-accounts.js).
// Kept out of the pages' storage like the sign-in: a page can read it and shorten it, never add to it.
let meetStore = { owner: '', accounts: [] };
let bundledGoogle = null; // app/google-client.json, written into release builds (see README)
// Tests: never open a real browser or program; "visit" Google's sign-in page instead.
const FAKE_BROWSER = process.env.SAW_FAKE_BROWSER === '1';

// ---------------------------------------------------------------------------
// Storage (API keys encrypted with the OS keychain via safeStorage)

function canEncrypt() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

/** A secret as stored: encrypted with the OS keychain when there is one. */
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

async function loadStore() {
  storePath = path.join(app.getPath('userData'), 'smile-and-wave.json');
  try {
    const raw = JSON.parse(await readFile(storePath, 'utf8'));
    const s = raw.local?.settings;
    if (s) {
      for (const f of SECRET_FIELDS) {
        if (s[f] && typeof s[f] === 'object') s[f] = reveal(s[f]);
      }
    }
    localStore = raw.local || {};
    const g = raw.google || {};
    const client = g.client?.clientId ? { clientId: String(g.client.clientId), clientSecret: reveal(g.client.clientSecret) } : null;
    const account = g.account ? { ...g.account, refreshToken: reveal(g.account.refreshToken) } : null;
    googleStore = { client: client?.clientSecret ? client : null, account: account?.refreshToken ? account : null };
    meetStore = cleanMeetStore(raw.meet);
  } catch {
    localStore = {};
  }
  try {
    const b = JSON.parse(await readFile(path.join(ROOT, 'app', 'google-client.json'), 'utf8'));
    if (b.clientId && b.clientSecret) bundledGoogle = { clientId: String(b.clientId), clientSecret: String(b.clientSecret) };
  } catch {
    /* this build has no Google client built in */
  }
}

function persistStore() {
  const copy = JSON.parse(JSON.stringify(localStore));
  const s = copy.settings;
  if (s) {
    for (const f of SECRET_FIELDS) s[f] = conceal(s[f]);
  }
  const { client, account } = googleStore;
  const google = {
    client: client ? { clientId: client.clientId, clientSecret: conceal(client.clientSecret) } : null,
    account: account ? { ...account, refreshToken: conceal(account.refreshToken) } : null,
  };
  saving = saving
    .then(() => mkdir(path.dirname(storePath), { recursive: true }))
    .then(() => writeFile(storePath, JSON.stringify({ version: 1, local: copy, google, meet: meetStore }, null, 2), { mode: 0o600 }))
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
  if (changes.settings) onSettingsChanged();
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

function onSettingsChanged() {
  const s = localStore.settings || {};
  if (captionsWin && !captionsWin.isDestroyed()) {
    captionsWin.webContents.send('runtime:message', { type: 'saw:prefs', prefs: overlayPrefs(s) });
  }
}

function overlayPrefs(s) {
  return {
    showCaptions: s.showCaptions ?? true,
    captionSize: s.captionSize ?? 18,
    captionCount: s.captionCount ?? 3,
    showMood: s.showMood ?? true,
    allowReveal: s.allowReveal ?? true,
    softenVideo: 'off',
  };
}

// ---------------------------------------------------------------------------
// Serving the app's files on app://smile, and API calls without CORS trouble

async function serveApp(req) {
  const url = new URL(req.url);
  const file = path.resolve(ROOT, decodeURIComponent(url.pathname).replace(/^\/+/, ''));
  // Check the resolved path, so "app/../" can't reach anything outside app/ and extension/.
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
    // Extension pages get the chrome.* bridge before any of their own scripts.
    if (rel.startsWith('extension/')) html = html.replace('<head>', '<head><script src="/app/renderer/chrome-bridge.js"></script>');
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp } });
  }
  return net.fetch(pathToFileURL(file).toString());
}

function apiHosts() {
  const hosts = new Set(API_HOSTS);
  const s = localStore.settings || {};
  for (const u of [s.anthropicBaseUrl, s.deepgramBaseUrl, s.elevenlabsBaseUrl]) {
    try {
      if (u) hosts.add(new URL(u).hostname);
    } catch {
      /* ignore bad URLs */
    }
  }
  return hosts;
}

// The app's pages live on app://smile, so calls to the AI and voice APIs are
// cross-origin. Answer CORS for those hosts here; everything else passes through.
async function handleHttps(req) {
  const host = new URL(req.url).hostname;
  if (!apiHosts().has(host)) return net.fetch(req, { bypassCustomProtocolHandlers: true });
  const cors = {
    'access-control-allow-origin': ORIGIN,
    // PATCH: Drive changes a share's role with it (keeping a workspace doc's sharing in step with its notes).
    'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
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
// Linux windows need an icon. Windows and macOS take the app's own icon (on Windows the
// .ico baked into the .exe, which has sharp hand-drawn sizes for the taskbar).
const windowIcon = process.platform === 'linux' ? { icon: path.join(ROOT, 'extension', 'icons', 'icon128.png') } : {};

// Window colours, matching --bg and --text-2 in extension/ui/base.css. Pages
// report the scheme they actually render in, so the window frame always matches.
function palette(dark = nativeTheme.shouldUseDarkColors) {
  return dark ? { bg: '#0b0b0c', symbols: '#a0a0a9' } : { bg: '#f7f7f8', symbols: '#5d5d66' };
}

// The pages draw their own title bar. macOS keeps its traffic lights (inset to
// line up with it); Windows and Linux draw their window buttons over its right end.
function titleBar(height) {
  if (process.platform === 'darwin') return { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: Math.round(height / 2 - 6) } };
  const { bg, symbols } = palette();
  return { titleBarStyle: 'hidden', titleBarOverlay: { color: bg, symbolColor: symbols, height } };
}

function applyTheme(win, dark) {
  if (!win || win.isDestroyed() || win === captionsWin) return;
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
  controlWin = new BrowserWindow({
    width: 400,
    height: 780,
    minWidth: 360,
    minHeight: 520,
    title: 'Smile & Wave',
    ...windowIcon,
    show: false,
    backgroundColor: palette().bg,
    ...titleBar(40),
    webPreferences: secureWebPreferences({ backgroundThrottling: false }),
  });
  lockDown(controlWin);
  controlWin.loadURL(`${ORIGIN}/app/renderer/index.html`);
  controlWin.once('ready-to-show', () => controlWin.show());
  controlWin.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      controlWin.hide();
    }
  });
}

function captionsBounds(height = 150) {
  const saved = localStore.captionsWindow;
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(760, area.width - 40);
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) return { x: saved.x, y: saved.y, width, height };
  return { x: Math.round(area.x + (area.width - width) / 2), y: Math.round(area.y + area.height - height - 90), width, height };
}

function createCaptionsWindow() {
  captionsWin = new BrowserWindow({
    ...captionsBounds(),
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: 'Smile & Wave captions',
    webPreferences: secureWebPreferences({ backgroundThrottling: false }),
  });
  captionsWin.setAlwaysOnTop(true, 'screen-saver');
  captionsWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  lockDown(captionsWin);
  captionsWin.loadURL(`${ORIGIN}/app/renderer/captions.html`);
  let moveTimer = null;
  captionsWin.on('moved', () => {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      const b = captionsWin.getBounds();
      storageSet('local', { captionsWindow: { x: b.x, y: b.y } });
    }, 400);
  });
  captionsWin.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      captionsWin.hide();
    }
  });
}

function openSettings(hash = '') {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 1080,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    title: 'Smile & Wave settings',
    ...windowIcon,
    backgroundColor: palette().bg,
    ...titleBar(40),
    webPreferences: secureWebPreferences(),
  });
  lockDown(settingsWin);
  settingsWin.loadURL(`${ORIGIN}/extension/options/options.html${hash}`);
  settingsWin.on('closed', () => {
    settingsWin = null;
  });
}

// The enterprise map (extension/map/map.html), its own window. It reads the
// map from storage and follows the live call while one runs.
function openMap() {
  if (mapWin && !mapWin.isDestroyed()) {
    if (mapWin.isMinimized()) mapWin.restore();
    mapWin.show();
    mapWin.focus();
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
    minWidth: 720,
    minHeight: 520,
    title: 'Smile & Wave workspace',
    ...windowIcon,
    backgroundColor: palette().bg,
    ...titleBar(40),
    webPreferences: secureWebPreferences(),
  });
  lockDown(mapWin);
  mapWin.loadURL(`${ORIGIN}/extension/map/map.html`);
  mapWin.on('close', () => {
    if (mapWin.isMaximized() || mapWin.isMinimized() || mapWin.isFullScreen()) return;
    const b = mapWin.getBounds();
    storageSet('local', { mapWindow: { x: b.x, y: b.y, width: b.width, height: b.height } });
  });
  mapWin.on('closed', () => {
    mapWin = null;
  });
}

function showControl() {
  if (!controlWin || controlWin.isDestroyed()) createControlWindow();
  if (controlWin.isMinimized()) controlWin.restore(); // a question on a minimized window would stay out of sight
  controlWin.show();
  controlWin.focus();
}

// A link that starts the app listening: smileandwave://listen, with the Google account the Meet
// add-on is signed in as when it comes from there (extension/lib/listen-link.js). The add-on's
// Start listening opens it, so a call is started from inside the call. Windows and Linux pass it
// as an argument (to this copy when it is the first, else through second-instance); macOS sends
// open-url. Any web page can open such a link, so only what the strict reader keeps of it is
// used: { as, m, dropped }, or null when it is not a listen link at all.
let listenWanted = listenLinkFromArgv(process.argv); // asked for before the main window exists
let listenSeq = 0;

/**
 * Start listening for a link the operating system delivered. The main window is only told the
 * link's account when that is the connected account or an approved one. Any other is asked about
 * here, at once, in a system dialog that no page can raise or answer; listening does not wait
 * for the answer.
 */
function listenNow(link) {
  listenWanted = null;
  if (!controlWin || controlWin.isDestroyed()) createControlWindow();
  const { as, m } = link;
  const trusted = meet.trusts(as);
  // A start that a web page caused is never out of sight: a hidden window comes up, without taking
  // the keyboard from the call. (A window that is still loading shows itself when it is ready.)
  if ((!controlWin.isVisible() || controlWin.isMinimized()) && !controlWin.webContents.isLoading()) controlWin.showInactive();
  // An account that needs the question but is not asked about now: the window says why, never which account.
  const unasked = meet.unasked(as);
  sendListen({ as: trusted ? as : '', m, trusted, dropped: Boolean(link.dropped), ...(unasked ? { unasked } : {}) });
  // This account's question is already open, perhaps behind the call: it comes forward, it is not asked
  // twice. Only this account's: a press for another account never pulls someone else's question up.
  if (as && meet.asking === as) showControl();
  meet.ask(as)?.then((share) => {
    // Share: the account is approved now, so the call that is on goes to it, as every later one will. The
    // answer can come long after the link (the call stopped or paused since): answered shares, it never
    // starts or resumes a call.
    if (share) sendListen({ as, m, trusted: true, dropped: false, answered: true });
  });
}

/** Each request has a number: it is sent again while the window loads, and the window takes each number once. */
function sendListen(request) {
  if (!controlWin || controlWin.isDestroyed()) return;
  const cmd = { ...request, id: ++listenSeq };
  const go = () => sendCommand('listen', cmd);
  if (controlWin.webContents.isLoading()) controlWin.webContents.once('did-finish-load', go);
  else go();
  for (const ms of [1500, 4000]) setTimeout(go, ms);
}

function sendCommand(type, extra = {}) {
  if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send('app:command', { ...extra, type });
}

function updateTray() {
  if (!tray) return;
  const running = Boolean(sessionState?.running);
  tray.setToolTip(running ? `Smile & Wave: ${sessionState.paused ? 'paused' : 'listening'}` : updates.state === 'ready' ? 'Smile & Wave: update ready' : 'Smile & Wave');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: running ? 'Stop' : 'Start', accelerator: SHORTCUT, click: () => sendCommand('toggle') },
      ...(running ? [{ label: sessionState.paused ? 'Resume' : 'Pause', click: () => sendCommand(sessionState.paused ? 'resume' : 'pause') }] : []),
      { type: 'separator' },
      ...(updates.state === 'ready' ? [{ label: `Restart to update${updates.version ? ` to ${updates.version}` : ''}`, click: () => installUpdate() }, { type: 'separator' }] : []),
      { label: 'Show Smile & Wave', click: showControl },
      { label: 'Workspace', click: openMap },
      { label: 'Settings…', click: () => openSettings() },
      { type: 'separator' },
      { label: 'Quit', role: 'quit' },
    ]),
  );
}

// ---------------------------------------------------------------------------
// Requests to the control window (it holds the engine and the transcript)

let requestSeq = 0;
const pending = new Map();

function askControl(msg, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (!controlWin || controlWin.isDestroyed()) return resolve({ ok: false, error: 'The main window is closed.' });
    const id = ++requestSeq;
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: 'No answer from the main window.' });
    }, timeoutMs);
    pending.set(id, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
    controlWin.webContents.send('app:request', { id, msg });
  });
}

// chrome.runtime.sendMessage from the extension pages (overlay, settings).
async function handleRuntime(msg) {
  switch (msg?.type) {
    case 'overlay-hello':
      if (!sessionState?.running) return { active: false };
      return { active: true, session: sessionState.session, prefs: overlayPrefs(localStore.settings || {}), recent: sessionState.recent || [] };
    case 'overlay-get-pos':
      return { ok: true, pos: null };
    case 'save-overlay-pos':
      return { ok: true };
    case 'set-caption-size':
      await storageSet('local', { settings: { ...(localStore.settings || {}), captionSize: msg.captionSize } });
      return { ok: true };
    case 'app-captions-size':
      if (captionsWin && !captionsWin.isDestroyed() && Number.isFinite(msg.height)) {
        const b = captionsWin.getBounds();
        const h = Math.max(48, Math.min(700, Math.ceil(msg.height)));
        if (h !== b.height) captionsWin.setBounds({ ...b, height: h });
      }
      return { ok: true };
    case 'pause':
    case 'resume':
    case 'stop':
      sendCommand(msg.type);
      return { ok: true };
    case 'export-transcript':
    case 'export-data':
    case 'clear-transcript':
    case 'get-state':
      return askControl(msg);
    case 'google-status':
      return { ok: true, connected: false, configured: false, email: '', redirectUrl: '' };
    case 'open-options':
      openSettings();
      return { ok: true };
    case 'open-map':
      openMap();
      return { ok: true };
    default:
      return { ok: false, error: 'Not available in the desktop app.' };
  }
}

// ---------------------------------------------------------------------------
// VB-CABLE (Windows). SAW_CABLE_FAKE=1 runs the whole flow with stand-ins for
// the network and PowerShell, so the tests can drive it on any OS.

let cable = null;

function fakeCable() {
  const calls = [];
  globalThis.__sawCableCalls = calls;
  return {
    fetch: async (url) => {
      calls.push(['fetch', url]);
      return new Response('<a href="https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip">Pack46</a>', { status: 200 });
    },
    powershell: async (script, env) => {
      calls.push(['powershell', script.includes('RunAs') ? 'install' : script.includes('Authenticode') ? 'signature' : 'driver-version', env.SAW_FILE ? path.basename(env.SAW_FILE) : '']);
      await new Promise((r) => setTimeout(r, 300));
      if (script.includes('RunAs')) return { code: Number(process.env.SAW_CABLE_FAKE_EXIT || 0), stdout: '' };
      if (script.includes('Authenticode')) return { code: 0, stdout: '{"status":"Valid","subject":"CN=BUREL VINCENT"}' };
      return { code: 0, stdout: process.env.SAW_CABLE_FAKE_DRIVER ? JSON.stringify({ version: process.env.SAW_CABLE_FAKE_DRIVER }) : '{}' };
    },
  };
}

function cableInstaller() {
  if (cable) return cable;
  const fake = process.env.SAW_CABLE_FAKE === '1' ? fakeCable() : null;
  cable = new CableInstaller({
    bundledZip: path.join(ROOT, 'app', 'vendor', 'vbcable', BUNDLED.file),
    workDir: path.join(app.getPath('temp'), 'Smile and Wave', 'VB-CABLE'),
    fetch: fake?.fetch || ((url, init) => net.fetch(url, init)),
    ...(fake ? { powershell: fake.powershell } : {}),
  });
  return cable;
}

function cableSupported() {
  return process.platform === 'win32' || process.env.SAW_CABLE_FAKE === '1';
}

async function rememberCable(patch) {
  await storageSet('local', { cable: { ...(localStore.cable || {}), ...patch } });
  return localStore.cable;
}

/** Newest VB-CABLE vs the installed driver. Runs once per app version. */
async function checkCable() {
  const c = cableInstaller();
  const [latest, installedVersion] = await Promise.all([c.checkLatest(), c.installedDriverVersion().catch(() => null)]);
  const rec = localStore.cable || {};
  let updateAvailable = false;
  if (installedVersion) {
    const olderThanBundled = compareVersions(installedVersion, BUNDLED.driverVersion) < 0;
    const newerPackOut = Boolean(latest && latest > BUNDLED.pack && (rec.installedPack || 0) < latest && compareVersions(installedVersion, BUNDLED.driverVersion) <= 0);
    updateAvailable = olderThanBundled || newerPackOut;
  }
  const result = { latest, installedVersion, updateAvailable };
  await rememberCable({ checkedFor: app.getVersion(), latest, update: updateAvailable ? { latest, installedVersion } : null });
  return result;
}

// ---------------------------------------------------------------------------
// Google sign-in for live notes (see google-signin.js). The client comes from,
// in order: one pasted into the app, the environment (tests), or the one built
// into release builds (app/google-client.json).

function googleClient() {
  if (googleStore.client) return googleStore.client;
  const { SAW_GOOGLE_CLIENT_ID: id, SAW_GOOGLE_CLIENT_SECRET: secret } = process.env;
  if (id && secret) return { clientId: id, clientSecret: secret };
  return bundledGoogle;
}

/** Open a web page in the user's browser (tests only note it down). */
async function openExternal(url) {
  if (!/^https:\/\//.test(String(url))) return;
  if (FAKE_BROWSER) {
    (globalThis.__sawOpened ||= []).push(String(url));
    return;
  }
  await shell.openExternal(url);
}

const google = new GoogleSignIn({
  fetch: (url, init) => net.fetch(url, { ...init, bypassCustomProtocolHandlers: true }),
  openBrowser: async (url) => {
    // Tests: a browser that is already signed in follows Google's redirect straight back.
    if (FAKE_BROWSER) return void net.fetch(url, { bypassCustomProtocolHandlers: true }).catch(() => {});
    await shell.openExternal(url);
  },
  getClient: googleClient,
  load: () => googleStore.account,
  save: async (account) => {
    googleStore.account = account;
    // Another Google account: the accounts approved for the last one's calls go (Disconnect keeps them).
    await meet.ownerChanged().catch((e) => console.error('Could not clear the Google Meet accounts:', e.message));
    await persistStore();
    broadcast('google:changed', google.status());
  },
});

function googleResult(e) {
  return { ok: false, reason: e?.reason || 'failed', error: e?.message || String(e), ...google.status() };
}

// ---------------------------------------------------------------------------
// The accounts calls are also shared with for the Google Meet add-on (see listen-accounts.js,
// which holds the rules). Only the question below, raised for a link the operating system
// delivered (listenNow), can add one.

/** Ask whether to share calls with the account a link named. True only for Share. */
async function askToShare({ as, owner }) {
  // Tests, in a test profile only: every question is noted, and SAW_MEET_CONFIRM answers it with no dialog.
  if (process.env.SAW_USER_DATA) (globalThis.__sawMeetAsked ||= []).push({ as, owner });
  const answer = confirmSeam(process.env);
  if (answer) return answer(as);
  showControl(); // in front: never behind the browser, or on a window hidden in the tray
  const r = await dialog.showMessageBox(controlWin, shareQuestion({ as, owner }));
  return r.response === 0;
}

const meet = new MeetAccounts({
  load: () => meetStore,
  save: (value) => {
    meetStore = value;
    return persistStore();
  },
  confirm: askToShare,
  // Connected means signed in with a known address: the question names it, and the list belongs to it.
  owner: () => (googleStore.account?.refreshToken ? String(googleStore.account.email || '') : ''),
  onChange: (accounts) => broadcast('meet:changed', accounts),
});

// ---------------------------------------------------------------------------
// The Chrome extension (optional): Chrome only loads extensions from the Web
// Store or from a folder you pick, so the app copies its own copy to a folder
// and opens Chrome's extensions page.

const EXTENSION_ID = 'ogphehlipkpolmfblokopjiandnojggf'; // fixed by the "key" in manifest.json

async function copyTree(from, to) {
  await mkdir(to, { recursive: true });
  for (const name of await readdir(from)) {
    const src = path.join(from, name);
    const dst = path.join(to, name);
    if ((await stat(src)).isDirectory()) await copyTree(src, dst);
    else await writeFile(dst, await readFile(src));
  }
}

async function prepareExtension() {
  const folder = path.join(app.getPath('userData'), 'Chrome extension');
  // Copied over the old one, so Chrome picks up the version that matches this app.
  await copyTree(path.join(ROOT, 'extension'), folder);
  return folder;
}

function findChrome() {
  const env = process.env;
  const candidates = {
    win32: [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean).map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
  }[process.platform] || [];
  return candidates.find((p) => existsSync(p)) || null;
}

/** Chrome's user-data folder on this computer (null when there is none). */
function chromeUserData() {
  const home = os.homedir();
  const dir = {
    win32: path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data'),
    darwin: path.join(home, 'Library', 'Application Support', 'Google', 'Chrome'),
    linux: path.join(home, '.config', 'google-chrome'),
  }[process.platform];
  return dir && existsSync(dir) ? dir : null;
}

/**
 * Whether any Chrome profile has the Smile & Wave extension (its ID is fixed by
 * the manifest's key, the same for the unpacked copy and the store's). Chrome
 * keeps its extensions in each profile's Preferences / Secure Preferences.
 */
async function chromeHasExtension() {
  if (process.env.SAW_CHROME_HAS_EXTENSION) return process.env.SAW_CHROME_HAS_EXTENSION === '1'; // tests
  const root = chromeUserData();
  if (!root) return false;
  let profiles = [];
  try {
    profiles = (await readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && (d.name === 'Default' || /^Profile \d+$/.test(d.name)))
      .map((d) => d.name);
  } catch {
    return false;
  }
  for (const profile of profiles) {
    for (const file of ['Secure Preferences', 'Preferences']) {
      try {
        const prefs = JSON.parse(await readFile(path.join(root, profile, file), 'utf8'));
        const ext = prefs?.extensions?.settings?.[EXTENSION_ID];
        if (ext && ext.state !== 0 && !ext.uninstall_time) return true;
      } catch {
        /* no such file, or Chrome is writing it */
      }
    }
  }
  return false;
}

async function addToChrome() {
  const folder = await prepareExtension();
  // Chrome won't open its own pages from a link outside it, so the address is
  // also on the clipboard: if the page doesn't come up, paste it into Chrome.
  clipboard.writeText('chrome://extensions/');
  const chrome = findChrome();
  let opened = false;
  if (FAKE_BROWSER) (globalThis.__sawOpened ||= []).push('chrome://extensions/');
  else if (chrome && process.platform === 'darwin') {
    // On a Mac, Chrome's binary would start a second copy; `open -a` hands the page to the running one.
    spawn('open', ['-a', 'Google Chrome', 'chrome://extensions/'], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    opened = true;
  } else if (chrome) {
    // A running Chrome opens the page in a new tab.
    spawn(chrome, ['chrome://extensions/'], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    opened = true;
  } else if (process.platform === 'win32') {
    // Chrome somewhere else: Windows finds it by name (its App Paths entry).
    spawn('cmd.exe', ['/d', '/c', 'start', '""', 'chrome', 'chrome://extensions/'], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
    opened = true;
  }
  return { ok: true, folder, opened, chrome: Boolean(chrome), id: EXTENSION_ID };
}

// ---------------------------------------------------------------------------
// Updates (Windows): new versions come from the GitHub releases, download in the
// background and install when you restart the app. Your keys and settings live
// in the user data folder, which updates never touch.

const updates = { state: 'idle', version: '', percent: 0, error: '' }; // idle|checking|downloading|ready|none|error
let updater = null;

function setUpdates(patch) {
  const before = updates.state;
  Object.assign(updates, patch);
  broadcast('update:state', { ...updates });
  if (updates.state === 'ready' && before !== 'ready') notifyUpdate();
}

function installUpdate() {
  if (updates.state !== 'ready' || !updater) return false;
  quitting = true;
  // Silent install, then Smile & Wave opens again on the new version.
  setImmediate(() => updater.quitAndInstall(true, true));
  return true;
}

let updateNote = null; // kept, or the click is lost when it's collected
/** A system notification once a new version is downloaded: clicking it restarts into it. */
function notifyUpdate() {
  const title = `Smile & Wave ${updates.version || ''} is ready`.replace(/\s+is/, ' is');
  const body = 'Click to restart and update. It takes a few seconds; your settings stay.';
  (globalThis.__sawNotified ||= []).push({ title, body }); // tests
  updateTray();
  if (!Notification.isSupported() || process.env.SAW_UPDATE_FAKE) return;
  try {
    updateNote = new Notification({ title, body, silent: false });
    updateNote.on('click', () => {
      if (sessionState?.running) showControl(); // mid-call: the banner, not a restart
      else installUpdate();
    });
    updateNote.show();
  } catch {
    /* the in-app banner still says so */
  }
}

async function setUpUpdates() {
  const fake = process.env.SAW_UPDATE_FAKE; // tests: "ready:9.9.9"
  if (fake) {
    const [state, version = ''] = fake.split(':');
    updater = {
      checkForUpdates: async () => setUpdates({ state, version, percent: 100 }),
      quitAndInstall: () => {
        globalThis.__sawInstalled = true;
      },
    };
    return;
  }
  if (!app.isPackaged || process.platform !== 'win32') return;
  const { default: pkg } = await import('electron-updater');
  updater = pkg.autoUpdater;
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true; // quitting from the tray installs it too
  // Every check reads the latest release only, so an update always goes straight to
  // the newest version. With one already downloaded, checks carry on: a newer one
  // downloads in the background while Restart to update keeps offering the one
  // that is ready, then takes its place.
  const ready = () => updates.state === 'ready';
  updater.on('checking-for-update', () => { if (!ready()) setUpdates({ state: 'checking', error: '' }); });
  updater.on('update-not-available', () => { if (!ready()) setUpdates({ state: 'none' }); });
  updater.on('update-available', (i) => { if (!ready()) setUpdates({ state: 'downloading', version: i.version, percent: 0 }); });
  updater.on('download-progress', (p) => { if (!ready()) setUpdates({ state: 'downloading', percent: Math.round(p.percent || 0) }); });
  updater.on('update-downloaded', (i) => setUpdates({ state: 'ready', version: i.version, percent: 100 }));
  // Offline, or no release to read: the next check tries again.
  updater.on('error', (e) => setUpdates({ state: updates.state === 'ready' ? 'ready' : 'error', error: updateError(e) }));
}

/** electron-updater's errors are long (URLs, headers); say what went wrong in a few words. */
function updateError(e) {
  const m = String(e?.message || e || '');
  if (/\b(401|403|404)\b/.test(m)) return "the releases on GitHub aren't public";
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK/i.test(m)) return 'no internet connection';
  return m.split('\n')[0].slice(0, 160) || 'unknown error';
}

let lastUpdateCheck = 0;
function checkForUpdates() {
  if (!updater || updates.state === 'downloading') return;
  lastUpdateCheck = Date.now();
  updater.checkForUpdates()?.catch?.(() => {});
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
  ipcMain.handle('app:open-settings', (_e, hash) => openSettings(hash || ''));
  // The main window asks to be seen: a link started a call and something there needs your eye.
  ipcMain.handle('app:show', () => showControl());
  ipcMain.handle('app:open-map', () => {
    openMap();
    return { ok: true };
  });
  ipcMain.handle('app:relay', (_e, msg) => {
    if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('runtime:message', msg);
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('runtime:message', { ...msg, target: 'ui' });
  });
  ipcMain.handle('app:session-state', (_e, state) => {
    sessionState = state;
    updateTray();
  });
  ipcMain.handle('app:show-captions', (_e, show) => {
    if (!captionsWin || captionsWin.isDestroyed()) return;
    if (show) captionsWin.showInactive();
    else captionsWin.hide();
  });
  ipcMain.handle('app:reply', (_e, id, value) => {
    pending.get(id)?.(value);
    pending.delete(id);
  });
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
  ipcMain.handle('cable:info', () => ({
    supported: cableSupported(),
    bundledPack: BUNDLED.pack,
    record: localStore.cable || {},
    bootedAt: Date.now() - os.uptime() * 1000,
    // How long to watch for the CABLE devices after installing (shorter in tests).
    waitMs: Number(process.env.SAW_CABLE_FAKE === '1' && process.env.SAW_CABLE_FAKE_WAIT_MS) || 30000,
  }));
  ipcMain.handle('cable:check', () => (cableSupported() ? checkCable() : null));
  ipcMain.handle('cable:remember', (_e, patch) => rememberCable(patch && typeof patch === 'object' ? patch : {}));
  ipcMain.handle('cable:install', async (e) => {
    if (!cableSupported()) return { ok: false, reason: 'unsupported' };
    const r = await cableInstaller().install({
      onProgress: (stage, extra = {}) => {
        if (!e.sender.isDestroyed()) e.sender.send('cable:progress', { stage, ...extra });
      },
    });
    if (r.ok) await rememberCable({ installedPack: r.pack, installedAt: Date.now(), driverVersion: r.driverVersion || null, update: null });
    return r;
  });
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    shortcut: SHORTCUT,
    encrypted: canEncrypt(),
    // Tests: treat this fake input as the virtual cable; update the enterprise map every couple of lines.
    testCable: process.env.SAW_TEST_CABLE_LABEL || '',
    fastMap: process.env.SAW_FAST_MAP === '1',
    // Whether this copy takes smileandwave:// links (tests check that theirs does not).
    link: claimsLink({ packaged: app.isPackaged, env: process.env }),
  }));

  // Google
  ipcMain.handle('google:status', () => google.status());
  ipcMain.handle('google:connect', async () => {
    try {
      const status = await google.signIn();
      showControl(); // back from the browser
      return { ok: true, ...status };
    } catch (e) {
      return googleResult(e);
    }
  });
  ipcMain.handle('google:cancel', () => {
    google.cancel();
    return google.status();
  });
  ipcMain.handle('google:disconnect', async () => ({ ok: true, ...(await google.signOut()) }));
  ipcMain.handle('google:token', async (_e, opts) => {
    try {
      return { ok: true, token: await google.accessToken({ force: Boolean(opts?.force) }) };
    } catch (e) {
      return googleResult(e);
    }
  });
  ipcMain.handle('google:set-client', async (_e, c) => {
    const clientId = String(c?.clientId || '').trim();
    const clientSecret = String(c?.clientSecret || '').trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) return { ok: false, error: 'The client ID ends in .apps.googleusercontent.com.' };
    if (!clientSecret || /\s/.test(clientSecret)) return { ok: false, error: 'Paste the client secret as well.' };
    if (googleClient()?.clientId !== clientId) {
      googleStore.account = null; // a sign-in belongs to one client
      google.forget();
    }
    googleStore.client = { clientId, clientSecret };
    await persistStore();
    return { ok: true, ...google.status() };
  });

  // The Google Meet add-on's accounts: a page can read the list and take an account off it.
  // There is no call that adds one (see askToShare).
  ipcMain.handle('meet:accounts', () => meet.accounts());
  ipcMain.handle('meet:forget', (_e, email) => meet.forget(email));

  // Chrome extension, updates
  ipcMain.handle('chrome:add', async () => {
    try {
      return await addToChrome();
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  // Shows the folder selected in its parent, ready to drag onto Chrome's extensions page.
  ipcMain.handle('chrome:status', async () => ({ chrome: Boolean(process.env.SAW_CHROME_HAS_EXTENSION) || Boolean(findChrome()) || Boolean(chromeUserData()), installed: await chromeHasExtension() }));
  // The workspace window's "Add the Chrome extension": the main window walks through it.
  ipcMain.handle('chrome:setup', () => {
    showControl();
    sendCommand('add-chrome');
  });
  ipcMain.handle('chrome:copy-folder', async () => { const f = await prepareExtension(); clipboard.writeText(f); return f; });
  ipcMain.handle('chrome:show-folder', async () => shell.showItemInFolder(await prepareExtension()));
  ipcMain.handle('update:state', () => ({ ...updates }));
  ipcMain.handle('update:check', () => {
    checkForUpdates();
    return { ...updates };
  });
  ipcMain.handle('update:install', () => ({ ok: installUpdate() }));
}

// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const link = listenLinkFromArgv(argv);
    // Still starting (the main window isn't made yet): a link is kept for when it is, and the window shows itself.
    if (!controlWin) listenWanted = link || listenWanted;
    else if (link) listenNow(link); // from the call: start, without taking the keyboard
    else showControl();
  });
  app.on('open-url', (e, url) => {
    const link = parseListenLink(url);
    if (!link) return;
    e.preventDefault();
    if (app.isReady() && controlWin) listenNow(link);
    else listenWanted = link;
  });

  app.whenReady().then(async () => {
    await loadStore();
    protocol.handle('app', serveApp);
    protocol.handle('https', handleHttps);
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media' || permission === 'clipboard-sanitized-write'));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media' || permission === 'clipboard-sanitized-write');
    registerIpc();
    createControlWindow();
    createCaptionsWindow();
    // macOS tints a template image to suit the menu bar; elsewhere the colour mark is used.
    // Both load their sharper @1.5x/@2x files by themselves on scaled displays.
    tray = new Tray(nativeImage.createFromPath(path.join(ROOT, 'app', 'assets', process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png')));
    tray.on('click', showControl);
    updateTray();
    // Only the installed app takes smileandwave:// links, and it says so again on every start:
    // Windows keeps the link per user (HKCU) and the installer does not write it. A copy run from
    // source or by a test never registers, or the link would open that copy from then on. On
    // Windows "--" goes between the program and the link ("…\Smile & Wave.exe" -- "%1"), so
    // nothing inside a link can be read as a switch.
    if (claimsLink({ packaged: app.isPackaged, env: process.env })) {
      app.setAsDefaultProtocolClient(LISTEN_SCHEME, ...(process.platform === 'win32' ? [process.execPath, ['--']] : []));
    }
    if (listenWanted) listenNow(listenWanted);
    if (!globalShortcut.register(SHORTCUT, () => sendCommand('toggle'))) console.warn(`Shortcut ${SHORTCUT} is taken by another app.`);
    await setUpUpdates().catch((e) => console.warn('Updates are off:', e.message));
    setTimeout(checkForUpdates, process.env.SAW_UPDATE_FAKE ? 1500 : 15000);
    // Every half hour, and when the window comes to the front after ten minutes without a look.
    setInterval(checkForUpdates, 30 * 60 * 1000);
    controlWin?.on('focus', () => {
      if (Date.now() - lastUpdateCheck > 10 * 60 * 1000) checkForUpdates();
    });
  });

  app.on('activate', showControl);
  app.on('before-quit', () => {
    quitting = true;
    sendCommand('stop');
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
