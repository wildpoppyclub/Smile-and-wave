// Smile & Wave desktop app (Electron). The same engine as the Chrome
// extension, listening to an audio input you choose: normally a virtual cable
// (BlackHole on macOS, VB-CABLE on Windows) that your call app plays into, so
// it works with the Zoom, Teams, Slack or Webex desktop apps.
//
// Windows: the control window (runs the engine), an always-on-top captions
// window (the extension's overlay) and the settings window (the extension's
// settings page). Extension pages get a small chrome.* bridge from preload.cjs.

import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, net, protocol, safeStorage, screen, session, shell, systemPreferences, Tray } from 'electron';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUNDLED, CableInstaller, compareVersions } from './cable.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'app://smile';
const SERVED = ['app/', 'extension/'];
const API_HOSTS = new Set(['api.anthropic.com', 'api.deepgram.com', 'api.elevenlabs.io']);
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
let tray = null;
let quitting = false;
let sessionState = null; // what the control window reports: running, paused, mood...
const sessionStore = {}; // chrome.storage.session stand-in (memory only)
let localStore = {}; // chrome.storage.local stand-in, persisted with API keys encrypted
let storePath = '';
let saving = Promise.resolve();

// ---------------------------------------------------------------------------
// Storage (API keys encrypted with the OS keychain via safeStorage)

function canEncrypt() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

async function loadStore() {
  storePath = path.join(app.getPath('userData'), 'smile-and-wave.json');
  try {
    const raw = JSON.parse(await readFile(storePath, 'utf8'));
    const s = raw.local?.settings;
    if (s) {
      for (const f of SECRET_FIELDS) {
        const v = s[f];
        if (v && typeof v === 'object' && v.enc) {
          try {
            s[f] = safeStorage.decryptString(Buffer.from(v.enc, 'base64'));
          } catch {
            s[f] = '';
          }
        }
      }
    }
    localStore = raw.local || {};
  } catch {
    localStore = {};
  }
}

function persistStore() {
  const copy = JSON.parse(JSON.stringify(localStore));
  const s = copy.settings;
  if (s && canEncrypt()) {
    for (const f of SECRET_FIELDS) {
      if (typeof s[f] === 'string' && s[f]) s[f] = { enc: safeStorage.encryptString(s[f]).toString('base64') };
    }
  }
  saving = saving
    .then(() => mkdir(path.dirname(storePath), { recursive: true }))
    .then(() => writeFile(storePath, JSON.stringify({ version: 1, local: copy }, null, 2), { mode: 0o600 }))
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
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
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
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(ORIGIN)) {
      e.preventDefault();
      if (/^https:\/\//.test(url)) shell.openExternal(url);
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

function showControl() {
  if (!controlWin || controlWin.isDestroyed()) createControlWindow();
  controlWin.show();
  controlWin.focus();
}

function sendCommand(type) {
  if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send('app:command', { type });
}

function updateTray() {
  if (!tray) return;
  const running = Boolean(sessionState?.running);
  tray.setToolTip(running ? `Smile & Wave: ${sessionState.paused ? 'paused' : 'listening'}` : 'Smile & Wave');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: running ? 'Stop' : 'Start', accelerator: SHORTCUT, click: () => sendCommand('toggle') },
      ...(running ? [{ label: sessionState.paused ? 'Resume' : 'Pause', click: () => sendCommand(sessionState.paused ? 'resume' : 'pause') }] : []),
      { type: 'separator' },
      { label: 'Show Smile & Wave', click: showControl },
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
// IPC

function registerIpc() {
  ipcMain.handle('storage:get', (_e, name, keys) => pick(areaOf(name), keys));
  ipcMain.handle('storage:set', (_e, name, items) => storageSet(name, items));
  ipcMain.handle('storage:remove', (_e, name, keys) => storageRemove(name, keys));
  ipcMain.handle('runtime:send', (_e, msg) => handleRuntime(msg));
  ipcMain.handle('tabs:create', (_e, url) => {
    if (/^https:\/\//.test(String(url))) shell.openExternal(url);
    return { ok: true };
  });
  ipcMain.handle('app:open-settings', (_e, hash) => openSettings(hash || ''));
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
      const r = await dialog.showSaveDialog(controlWin, { defaultPath: path.join(app.getPath('documents'), path.basename(filename)) });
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
  }));
}

// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showControl);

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
    if (!globalShortcut.register(SHORTCUT, () => sendCommand('toggle'))) console.warn(`Shortcut ${SHORTCUT} is taken by another app.`);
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
