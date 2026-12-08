// Content script in Google Meet (isolated world): the bridge between Smile &
// Wave and voice-main.js in Meet's page, for "Soften my voice for others".
//
//  - Tells voice-main.js whether to take over Meet's microphone (the setting),
//    before Meet asks for it.
//  - While a session runs on this tab, keeps a port to Smile & Wave's offscreen
//    document: the softened voice comes in as PCM and goes to voice-main.js;
//    Meet's mute state goes back, so nothing is voiced while you're muted.

(() => {
  if (window.__sawVoiceBridge) return;
  window.__sawVoiceBridge = true;
  const PORT = 'saw-voice-out';
  let port = null;
  let wanted = false;
  let wrap = false;
  let page = { wrapped: false, softened: false, muted: false };

  const toMain = (m, transfer) => window.postMessage({ saw: 'voice', ...m }, location.origin, transfer || []);

  function fromBase64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }

  chrome.storage.local.get('settings').then(({ settings }) => {
    wrap = Boolean(settings?.voiceOut);
    toMain({ type: 'config', wrap });
  }, () => toMain({ type: 'config', wrap: false }));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const next = Boolean(changes.settings.newValue?.voiceOut);
    if (next === wrap) return;
    wrap = next;
    toMain({ type: 'config', wrap }); // takes effect the next time Meet asks for the microphone
    if (!wrap) toMain({ type: 'mode', on: false });
  });

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.saw !== 'voice-main') return;
    const m = e.data;
    if (m.type === 'state') page = { ...page, wrapped: Boolean(m.wrapped), softened: Boolean(m.softened) };
    if (m.type === 'muted') page.muted = Boolean(m.muted);
    try {
      port?.postMessage({ type: 'page', ...page });
    } catch { /* reconnects below */ }
  });

  function connect() {
    if (port || !wanted) return;
    try {
      port = chrome.runtime.connect({ name: PORT });
    } catch {
      return; // the extension was reloaded: this page needs a reload
    }
    port.onMessage.addListener((m) => {
      if (m?.type === 'pcm' && typeof m.data === 'string') {
        const buf = fromBase64(m.data);
        toMain({ type: 'pcm', data: buf }, [buf]);
      } else if (m?.type === 'mode') {
        toMain({ type: 'mode', on: Boolean(m.on) });
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      toMain({ type: 'mode', on: false }); // never leave Meet with a silent microphone
      if (wanted) setTimeout(connect, 1000);
    });
    toMain({ type: 'ask' });
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'saw:voice-connect') {
      wanted = true;
      connect();
    } else if (msg?.type === 'saw:ended') {
      wanted = false;
      toMain({ type: 'mode', on: false });
      try { port?.disconnect(); } catch { /* gone */ }
      port = null;
    }
  });
})();
