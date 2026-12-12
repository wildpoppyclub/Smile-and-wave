// Preload for every Smile & Wave window. Exposes:
//   window.sawChrome  a small chrome.* stand-in so the extension's own pages
//                     (settings, caption overlay) run unchanged in the app
//                     (chrome-bridge.js installs it as window.chrome)
//   window.sawApp     desktop-only calls for the main window
// Runs sandboxed with context isolation: pages never get Node or ipcRenderer.

const { contextBridge, ipcRenderer } = require('electron');

const VERSION = (process.argv.find((a) => a.startsWith('--saw-version=')) || '').split('=')[1] || '';

const storageListeners = new Set();
const runtimeListeners = new Set();
ipcRenderer.on('storage:changed', (_e, changes, area) => {
  for (const fn of storageListeners) {
    try {
      fn(changes, area);
    } catch (err) {
      console.error(err);
    }
  }
});
ipcRenderer.on('runtime:message', (_e, msg) => {
  for (const fn of runtimeListeners) {
    try {
      fn(msg, { id: 'smile-and-wave-app' }, () => {});
    } catch (err) {
      console.error(err);
    }
  }
});

function area(name) {
  return {
    get: (keys) => ipcRenderer.invoke('storage:get', name, keys ?? null),
    set: (items) => ipcRenderer.invoke('storage:set', name, items),
    remove: (keys) => ipcRenderer.invoke('storage:remove', name, keys),
    setAccessLevel: async () => {},
  };
}

// chrome.tts on top of the Web Speech API (plays on the system default output).
function voices() {
  return new Promise((resolve) => {
    const now = speechSynthesis.getVoices();
    if (now.length) return resolve(now);
    const done = () => resolve(speechSynthesis.getVoices());
    speechSynthesis.addEventListener('voiceschanged', done, { once: true });
    setTimeout(done, 1500);
  });
}

const tts = {
  async getVoices() {
    return (await voices()).map((v) => ({ voiceName: v.name, lang: v.lang, remote: !v.localService }));
  },
  speak(text, opts = {}, callback) {
    voices().then((list) => {
      const u = new SpeechSynthesisUtterance(String(text));
      if (opts.rate) u.rate = opts.rate;
      if (opts.pitch) u.pitch = opts.pitch;
      if (opts.lang) u.lang = opts.lang;
      if (opts.voiceName) u.voice = list.find((v) => v.name === opts.voiceName) || null;
      u.onend = () => opts.onEvent?.({ type: 'end' });
      u.onerror = (e) => opts.onEvent?.({ type: e.error === 'interrupted' || e.error === 'canceled' ? 'interrupted' : 'error', errorMessage: e.error });
      if (!opts.enqueue) speechSynthesis.cancel();
      speechSynthesis.speak(u);
      callback?.();
    });
  },
  stop() {
    speechSynthesis.cancel();
  },
};

contextBridge.exposeInMainWorld('sawChrome', {
  runtime: {
    id: 'smile-and-wave-app',
    lastError: undefined,
    getURL: (p) => `app://smile/extension/${String(p).replace(/^\/+/, '')}`,
    getManifest: () => ({ name: 'Smile & Wave', version: VERSION }),
    sendMessage: (msg) => ipcRenderer.invoke('runtime:send', msg),
    openOptionsPage: () => ipcRenderer.invoke('app:open-settings'),
    // Return nothing: a Set can't cross the context bridge.
    onMessage: {
      addListener: (fn) => {
        runtimeListeners.add(fn);
      },
      removeListener: (fn) => {
        runtimeListeners.delete(fn);
      },
    },
  },
  storage: {
    local: area('local'),
    session: area('session'),
    onChanged: {
      addListener: (fn) => {
        storageListeners.add(fn);
      },
      removeListener: (fn) => {
        storageListeners.delete(fn);
      },
    },
  },
  tabs: {
    create: ({ url } = {}) => ipcRenderer.invoke('tabs:create', url),
    query: async () => [],
  },
  tts,
});

contextBridge.exposeInMainWorld('sawApp', {
  platform: process.platform,
  setTheme: (dark) => ipcRenderer.invoke('app:theme', Boolean(dark)),
  info: () => ipcRenderer.invoke('app:info'),
  relay: (msg) => ipcRenderer.invoke('app:relay', msg),
  sessionState: (state) => ipcRenderer.invoke('app:session-state', state),
  showCaptions: (show) => ipcRenderer.invoke('app:show-captions', Boolean(show)),
  openSettings: (hash) => ipcRenderer.invoke('app:open-settings', hash),
  openMap: (opts) => ipcRenderer.invoke('app:open-map', opts || {}),
  saveFile: (filename, data) => ipcRenderer.invoke('app:save-file', { filename, data }),
  mediaAccess: () => ipcRenderer.invoke('app:media-access'),
  reply: (id, value) => ipcRenderer.invoke('app:reply', id, value),
  onCommand: (fn) => {
    ipcRenderer.on('app:command', (_e, cmd) => fn(cmd));
  },
  onRequest: (fn) => {
    ipcRenderer.on('app:request', (_e, req) => fn(req));
  },
  openSoundSettings: () => ipcRenderer.invoke('app:sound-settings'),
  openUrl: (url) => ipcRenderer.invoke('tabs:create', String(url)),
  // Bring the main window forward (a link started a call and something there needs your eye).
  show: () => ipcRenderer.invoke('app:show'),
  // Google sign-in for live notes. Pages only ever get short-lived access tokens.
  google: {
    status: () => ipcRenderer.invoke('google:status'),
    connect: () => ipcRenderer.invoke('google:connect'),
    cancel: () => ipcRenderer.invoke('google:cancel'),
    disconnect: () => ipcRenderer.invoke('google:disconnect'),
    token: (opts) => ipcRenderer.invoke('google:token', { force: Boolean(opts?.force) }),
    setClient: (clientId, clientSecret) => ipcRenderer.invoke('google:set-client', { clientId: String(clientId || ''), clientSecret: String(clientSecret || '') }),
    onChange: (fn) => {
      ipcRenderer.on('google:changed', (_e, s) => fn(s));
    },
  },
  // The Google accounts calls are also shared with for the Google Meet add-on. They are approved
  // in a system dialog only the main process can raise: a page reads the list and can take an
  // account off it, and has no call that adds one.
  meet: {
    accounts: () => ipcRenderer.invoke('meet:accounts'),
    forget: (email) => ipcRenderer.invoke('meet:forget', String(email || '')),
    onChange: (fn) => {
      ipcRenderer.on('meet:changed', (_e, list) => fn(list));
    },
  },
  // Smile & Wave Map: the keys of the installed Smile & Wave. A page learns only whether they are
  // there, and can ask for a one-click copy into this app's own encrypted settings, never their values.
  keys: {
    mainApp: () => ipcRenderer.invoke('keys:main-app'),
    importFromMainApp: () => ipcRenderer.invoke('keys:import'),
  },
  // Whether the installed Smile & Wave is open too (two apps playing the call: you hear it twice).
  mainAppRunning: () => ipcRenderer.invoke('main-app:running'),
  // Your companies' mail domains, from the accounts in the installed Smile & Wave ("peakharbour.com",
  // never an address): how the map spells a name that was misheard.
  mainAppDomains: () => ipcRenderer.invoke('main-app:domains'),
  // Smile & Wave Map's library: many named maps, one file each (app/map-library.js).
  maps: {
    list: () => ipcRenderer.invoke('maps:list'),
    get: (id) => ipcRenderer.invoke('maps:get', String(id || '')),
    save: (id, map) => ipcRenderer.invoke('maps:save', String(id || ''), map),
    create: (o) => ipcRenderer.invoke('maps:create', o || {}),
    duplicate: (id, name) => ipcRenderer.invoke('maps:duplicate', String(id || ''), String(name || '')),
    update: (id, patch) => ipcRenderer.invoke('maps:update', String(id || ''), patch || {}),
    remove: (id) => ipcRenderer.invoke('maps:remove', String(id || '')),
    setActive: (id) => ipcRenderer.invoke('maps:set-active', String(id || '')),
    importFromMainApp: () => ipcRenderer.invoke('maps:import-main-app'),
    // A change made in the main process to the newest copy: { kind: new-session|rename-session|delete-session|rename-element|delete-element, ... }
    edit: (id, op) => ipcRenderer.invoke('maps:edit', String(id || ''), op || {}),
    onChanged: (fn) => {
      ipcRenderer.on('maps:changed', (_e, c) => fn(c));
    },
    onIndex: (fn) => {
      ipcRenderer.on('maps:index', (_e, i) => fn(i));
    },
  },
  // Smile & Wave Map's calls: one file each (app/call-library.js), shown in the Calls window.
  calls: {
    list: () => ipcRenderer.invoke('calls:list'),
    get: (id) => ipcRenderer.invoke('calls:get', String(id || '')),
    forSession: (mapId, sessionId) => ipcRenderer.invoke('calls:for', String(mapId || ''), String(sessionId || '')),
    create: (o) => ipcRenderer.invoke('calls:create', o || {}),
    appendLines: (id, lines) => ipcRenderer.invoke('calls:append', String(id || ''), Array.isArray(lines) ? lines : []),
    addFeed: (id, feed) => ipcRenderer.invoke('calls:add-feed', String(id || ''), feed || {}),
    end: (id, at) => ipcRenderer.invoke('calls:end', String(id || ''), Number(at) || 0),
    update: (id, patch) => ipcRenderer.invoke('calls:update', String(id || ''), patch || {}),
    remove: (id) => ipcRenderer.invoke('calls:remove', String(id || '')),
    onChanged: (fn) => {
      ipcRenderer.on('calls:changed', (_e, c) => fn(c));
    },
    // The window was open already and is asked to show one call.
    onShow: (fn) => {
      ipcRenderer.on('calls:show', (_e, s) => fn(s));
    },
  },
  openCalls: (opts) => ipcRenderer.invoke('app:open-calls', opts || {}),
  // The map window: commands from the app (the switcher shortcut).
  onMapCommand: (fn) => {
    ipcRenderer.on('map:command', (_e, c) => fn(c));
  },
  // The optional Chrome extension.
  chrome: {
    add: () => ipcRenderer.invoke('chrome:add'),
    showFolder: () => ipcRenderer.invoke('chrome:show-folder'),
    status: () => ipcRenderer.invoke('chrome:status'),
    copyFolder: () => ipcRenderer.invoke('chrome:copy-folder'),
    setup: () => ipcRenderer.invoke('chrome:setup'),
  },
  // Updates from GitHub releases (Windows).
  updates: {
    state: () => ipcRenderer.invoke('update:state'),
    check: () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
    onChange: (fn) => {
      ipcRenderer.on('update:state', (_e, s) => fn(s));
    },
  },
  // VB-CABLE on Windows (see app/cable.js).
  cable: {
    info: () => ipcRenderer.invoke('cable:info'),
    check: () => ipcRenderer.invoke('cable:check'),
    install: () => ipcRenderer.invoke('cable:install'),
    remember: (patch) => ipcRenderer.invoke('cable:remember', patch),
    onProgress: (fn) => {
      ipcRenderer.on('cable:progress', (_e, p) => fn(p));
    },
  },
});
