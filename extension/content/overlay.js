// Caption overlay shown on the call page while Smile & Wave is running.
// Classic script (content scripts cannot be ES modules). It never reads
// extension storage directly: everything arrives by message from the service
// worker, so API keys never touch the web page's process.

(() => {
  if (window.__smileAndWaveOverlay) return;
  window.__smileAndWaveOverlay = true;
  // In the desktop app the overlay fills its own always-on-top window.
  const APP_MODE = Boolean(window.__sawAppMode);

  const ICONS = {
    logo: '<svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="sawg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2dd4bf"/><stop offset="1" stop-color="#22c55e"/></linearGradient></defs><circle cx="16" cy="16" r="15" fill="url(#sawg)"/><circle cx="11.2" cy="13" r="1.9" fill="#053b36"/><circle cx="20.8" cy="13" r="1.9" fill="#053b36"/><path d="M9.5 18.2c1.6 3 4 4.5 6.5 4.5s4.9-1.5 6.5-4.5" fill="none" stroke="#053b36" stroke-width="2.3" stroke-linecap="round"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="5" width="3.6" height="14" rx="1.2"/><rect x="13.9" y="5" width="3.6" height="14" rx="1.2"/></svg>',
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>',
    smaller: '<svg viewBox="0 0 24 24" aria-hidden="true"><text x="3" y="17" font-size="12" font-weight="700" font-family="system-ui,sans-serif">A</text><rect x="14" y="11" width="7" height="2" rx="1"/></svg>',
    bigger: '<svg viewBox="0 0 24 24" aria-hidden="true"><text x="2" y="18" font-size="15" font-weight="700" font-family="system-ui,sans-serif">A</text><rect x="14" y="11" width="7" height="2" rx="1"/><rect x="16.5" y="8.5" width="2" height="7" rx="1"/></svg>',
    collapse: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    expand: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
    doc: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M14 3v5h5M9 13h6M9 17h4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
  };

  const STYLES = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .root {
      --bg: rgba(12, 20, 33, 0.88); --line: rgba(255,255,255,0.09); --text: #f1f5f9; --muted: #94a3b8;
      --accent: #2dd4bf; --calm: #2dd4bf; --tense: #fbbf24; --heated: #fb923c; --hot: #f87171;
      position: fixed; z-index: 2147483647; left: 50%; bottom: 96px; transform: translateX(-50%);
      width: min(720px, calc(100vw - 32px)); color: var(--text);
      font: 500 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: var(--bg); border: 1px solid var(--line); border-radius: 16px;
      box-shadow: 0 18px 50px rgba(0,0,0,0.38), 0 2px 8px rgba(0,0,0,0.25);
      backdrop-filter: blur(14px) saturate(1.2); -webkit-backdrop-filter: blur(14px) saturate(1.2);
      overflow: hidden; transition: opacity .35s ease, transform .35s ease;
      user-select: none;
    }
    .root.positioned { transform: none; }
    .root.app { left: 0; top: 0; bottom: auto; transform: none; width: 100vw; }
    .root.app .bar { -webkit-app-region: drag; cursor: default; }
    .root.app .btn, .root.app .reveal, .root.app .polite, .root.app .orig { -webkit-app-region: no-drag; }
    .root.leaving { opacity: 0; }
    .bar { display: flex; align-items: center; gap: 10px; padding: 8px 10px 8px 12px; cursor: grab; border-bottom: 1px solid var(--line); }
    .root.minimized .bar { border-bottom: 0; }
    .bar:active { cursor: grabbing; }
    .logo { width: 20px; height: 20px; flex: none; }
    .logo svg { width: 20px; height: 20px; display: block; }
    .title { font-weight: 650; font-size: 13px; letter-spacing: .01em; white-space: nowrap; }
    .status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); white-space: nowrap; }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--calm); box-shadow: 0 0 0 0 rgba(45,212,191,.6); animation: pulse 1.8s infinite; }
    .status[data-s="paused"] .dot { background: #94a3b8; animation: none; }
    .status[data-s="reconnecting"] .dot { background: var(--tense); }
    .status[data-s="error"] .dot { background: var(--hot); animation: none; }
    @keyframes pulse { 0% { box-shadow: 0 0 0 0 rgba(45,212,191,.55); } 70% { box-shadow: 0 0 0 7px rgba(45,212,191,0); } 100% { box-shadow: 0 0 0 0 rgba(45,212,191,0); } }
    .voice { display: none; align-items: flex-end; gap: 2px; height: 12px; }
    .root.speaking .voice { display: inline-flex; }
    .voice i { width: 3px; background: var(--accent); border-radius: 2px; animation: eq 0.9s ease-in-out infinite; }
    .voice i:nth-child(1) { height: 5px; animation-delay: -.2s; } .voice i:nth-child(2) { height: 11px; } .voice i:nth-child(3) { height: 7px; animation-delay: -.45s; }
    @keyframes eq { 0%, 100% { transform: scaleY(.45); } 50% { transform: scaleY(1); } }
    .mood { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; color: var(--muted); white-space: nowrap; }
    .mood[hidden] { display: none; }
    .meter { width: 56px; height: 6px; border-radius: 99px; background: rgba(255,255,255,.1); overflow: hidden; }
    .meter i { display: block; height: 100%; width: 4%; border-radius: inherit; background: var(--calm); transition: width .6s ease, background-color .6s ease; }
    .spacer { flex: 1; }
    .btn { all: unset; width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; color: #cbd5e1; cursor: pointer; flex: none; }
    .btn svg { width: 16px; height: 16px; fill: currentColor; }
    .btn:hover { background: rgba(255,255,255,.08); color: #fff; }
    .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    .btn.stop:hover { background: rgba(248,113,113,.18); color: #fecaca; }
    .btn.doc { width: auto; padding: 0 9px; gap: 6px; display: inline-flex; align-items: center; font-size: 12px; font-weight: 600; color: var(--accent); }
    .btn.doc i { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
    .btn.doc[data-state="error"] { color: var(--tense); }
    .btn.doc[data-state="error"] i { background: var(--tense); }
    .body { padding: 10px 14px 12px; display: grid; gap: 10px; }
    .root.minimized .body { display: none; }
    .empty { color: var(--muted); font-size: 13px; }
    .cap { display: grid; gap: 3px; transition: opacity .4s ease; }
    .cap.old { opacity: .5; }
    .meta { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--muted); }
    .who { color: var(--accent); font-weight: 650; letter-spacing: .02em; text-transform: uppercase; font-size: 11px; }
    .heat { font-weight: 700; font-size: 10.5px; padding: 1px 7px; border-radius: 99px; color: #0b1220; background: var(--calm); }
    .heat[data-h="tense"] { background: var(--tense); } .heat[data-h="heated"] { background: var(--heated); } .heat[data-h="hot"] { background: var(--hot); }
    .tag { font-size: 11px; color: var(--muted); }
    .reveal { all: unset; cursor: pointer; font-size: 11px; color: var(--muted); text-decoration: underline; text-underline-offset: 2px; margin-left: auto; }
    .reveal:hover { color: var(--text); }
    .polite { font-size: var(--size, 18px); line-height: 1.38; font-weight: 520; color: var(--text); user-select: text; overflow-wrap: anywhere; }
    .polite.pending { color: var(--muted); }
    .orig { font-size: 12.5px; color: var(--muted); border-left: 2px solid rgba(255,255,255,.18); padding: 2px 0 2px 9px; font-style: italic; user-select: text; }
    .typing { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--muted); }
    .typing[hidden] { display: none; }
    .dots { display: inline-flex; gap: 3px; }
    .dots i { width: 5px; height: 5px; border-radius: 50%; background: var(--muted); animation: blink 1.2s infinite; }
    .dots i:nth-child(2) { animation-delay: .2s; } .dots i:nth-child(3) { animation-delay: .4s; }
    @keyframes blink { 0%, 80%, 100% { opacity: .25; } 40% { opacity: 1; } }
    .notice { font-size: 12.5px; padding: 7px 10px; border-radius: 10px; background: rgba(251,191,36,.12); color: #fde68a; }
    .notice[data-level="error"] { background: rgba(248,113,113,.14); color: #fecaca; }
    .notice[hidden] { display: none; }
    @media (prefers-reduced-motion: reduce) { .dot, .voice i, .dots i { animation: none; } .root, .cap, .meter i { transition: none; } }
  `;

  const state = {
    root: null,
    shadow: null,
    host: null,
    prefs: { showCaptions: true, captionSize: 18, captionCount: 3, showMood: true, allowReveal: true, softenVideo: 'off' },
    captions: new Map(),
    order: [],
    mood: 0,
    status: 'listening',
    minimized: false,
    typingTimer: null,
    noticeTimer: null,
    leaveTimer: null,
  };

  function send(type, extra = {}) {
    return chrome.runtime.sendMessage({ target: 'background', type, ...extra }).catch(() => null);
  }

  function heatBand(v) {
    if (!Number.isFinite(v)) return 'calm';
    if (v >= 7.5) return 'hot';
    if (v >= 5) return 'heated';
    if (v >= 2.5) return 'tense';
    return 'calm';
  }

  const BAND_COLOR = { calm: 'var(--calm)', tense: 'var(--tense)', heated: 'var(--heated)', hot: 'var(--hot)' };

  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html !== undefined) e.innerHTML = html;
    return e;
  }

  function build() {
    if (state.root) return;
    clearTimeout(state.leaveTimer);
    const host = document.createElement('smile-and-wave-overlay');
    host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; inset: auto;';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = STYLES;
    const root = el('div', 'root');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Smile & Wave captions');
    root.innerHTML = `
      <div class="bar">
        <span class="logo">${ICONS.logo}</span>
        <span class="title">Smile &amp; Wave</span>
        <span class="status" data-s="listening"><i class="dot"></i><span class="status-text">Listening</span></span>
        <span class="voice" title="Speaking the polite version"><i></i><i></i><i></i></span>
        <span class="mood" title="How heated the conversation is"><span class="meter"><i></i></span><span class="mood-label">Calm</span></span>
        <span class="spacer"></span>
        <button class="btn doc" title="Open the live notes doc" hidden>${ICONS.doc}<span>Notes</span><i></i></button>
        <button class="btn pause" title="Pause: hear the call as-is">${ICONS.pause}</button>
        <button class="btn smaller" title="Smaller text">${ICONS.smaller}</button>
        <button class="btn bigger" title="Bigger text">${ICONS.bigger}</button>
        <button class="btn collapse" title="Minimise">${ICONS.collapse}</button>
        <button class="btn stop" title="Stop Smile &amp; Wave">${ICONS.close}</button>
      </div>
      <div class="body">
        <div class="list" style="display:grid;gap:10px"><div class="empty">Listening. Polite captions will appear here.</div></div>
        <div class="typing" hidden><span class="typing-who">Someone</span> is talking<span class="dots"><i></i><i></i><i></i></span></div>
        <div class="notice" hidden></div>
      </div>`;
    shadow.append(style, root);
    (document.body || document.documentElement).appendChild(host);
    state.host = host;
    state.shadow = shadow;
    state.root = root;
    wire();
    applyPrefs(state.prefs);
    if (APP_MODE) {
      root.classList.add('app');
      // Keep the window exactly as tall as the panel.
      let frame = 0;
      new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => send('app-captions-size', { height: root.getBoundingClientRect().height + 2 }));
      }).observe(root);
    } else {
      send('overlay-get-pos').then((r) => r?.pos && placeAt(r.pos.x, r.pos.y));
    }
  }

  function q(sel) {
    return state.root.querySelector(sel);
  }

  function wire() {
    q('.pause').addEventListener('click', () => send(state.status === 'paused' ? 'resume' : 'pause'));
    q('.smaller').addEventListener('click', () => setSize(state.prefs.captionSize - 2));
    q('.bigger').addEventListener('click', () => setSize(state.prefs.captionSize + 2));
    q('.collapse').addEventListener('click', () => {
      state.minimized = !state.minimized;
      state.root.classList.toggle('minimized', state.minimized);
      q('.collapse').innerHTML = state.minimized ? ICONS.expand : ICONS.collapse;
      q('.collapse').title = state.minimized ? 'Show captions' : 'Minimise';
    });
    q('.stop').addEventListener('click', () => send('stop'));
    q('.doc').addEventListener('click', () => send('open-doc'));
    if (APP_MODE) return; // the app window itself is dragged by the bar
    enableDrag(q('.bar'));
    window.addEventListener('resize', () => {
      if (!state.root.classList.contains('positioned')) return;
      const r = state.root.getBoundingClientRect();
      placeAt(r.left, r.top);
    });
  }

  function setSize(px) {
    const size = Math.max(12, Math.min(40, px));
    state.prefs.captionSize = size;
    state.root.style.setProperty('--size', `${size}px`);
    send('set-caption-size', { captionSize: size });
  }

  function placeAt(x, y) {
    const r = state.root;
    const w = r.offsetWidth || 600;
    const h = r.offsetHeight || 120;
    const nx = Math.max(8, Math.min(window.innerWidth - w - 8, x));
    const ny = Math.max(8, Math.min(window.innerHeight - h - 8, y));
    r.classList.add('positioned');
    r.style.left = `${nx}px`;
    r.style.top = `${ny}px`;
    r.style.bottom = 'auto';
    return { x: nx, y: ny };
  }

  function enableDrag(handle) {
    let start = null;
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.btn')) return;
      const r = state.root.getBoundingClientRect();
      start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
      if (!start) return;
      placeAt(start.left + e.clientX - start.x, start.top + e.clientY - start.y);
    });
    const end = (e) => {
      if (!start) return;
      start = null;
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const r = state.root.getBoundingClientRect();
      send('save-overlay-pos', { pos: { x: Math.round(r.left), y: Math.round(r.top) } });
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  function applyPrefs(prefs) {
    state.prefs = { ...state.prefs, ...(prefs || {}) };
    if (!state.root) return;
    state.root.style.setProperty('--size', `${state.prefs.captionSize}px`);
    q('.mood').hidden = !state.prefs.showMood;
    q('.list').style.display = state.prefs.showCaptions ? 'grid' : 'none';
    renderList();
    applyVideoSoftening();
  }

  function setStatus(status) {
    state.status = status;
    if (!state.root) return;
    const s = q('.status');
    s.dataset.s = status;
    q('.status-text').textContent = { listening: 'Listening', paused: 'Paused', reconnecting: 'Reconnecting…', error: 'Stopped' }[status] || status;
    const pause = q('.pause');
    pause.innerHTML = status === 'paused' ? ICONS.play : ICONS.pause;
    pause.title = status === 'paused' ? 'Resume filtering' : 'Pause: hear the call as-is';
  }

  function setMood(value, label) {
    state.mood = value;
    if (!state.root) return;
    const band = heatBand(value);
    const fill = q('.meter i');
    fill.style.width = `${Math.max(4, Math.min(100, value * 10))}%`;
    fill.style.background = BAND_COLOR[band];
    q('.mood-label').textContent = label || '';
    applyVideoSoftening();
  }

  function applyVideoSoftening() {
    const mode = state.prefs.softenVideo;
    const on = Boolean(state.root) && (mode === 'always' || (mode === 'heated' && state.mood >= 5));
    if (on && !document.getElementById('saw-soften-style')) {
      const st = document.createElement('style');
      st.id = 'saw-soften-style';
      st.textContent = 'html.saw-soften video { filter: blur(7px) saturate(.5) brightness(1.06) !important; transition: filter .8s ease !important; }';
      (document.head || document.documentElement).appendChild(st);
    }
    document.documentElement.classList.toggle('saw-soften', on);
  }

  function upsertCaption(c) {
    const existing = state.captions.get(c.id);
    state.captions.set(c.id, { ...(existing || {}), ...c });
    if (!existing) {
      state.order.push(c.id);
      while (state.order.length > 12) state.captions.delete(state.order.shift());
    }
    renderList();
  }

  function renderList() {
    if (!state.root) return;
    const list = q('.list');
    const ids = state.order.slice(-state.prefs.captionCount);
    if (!ids.length) return;
    const keep = new Set(ids);
    for (const node of [...list.children]) {
      if (!keep.has(node.dataset.id)) node.remove();
    }
    ids.forEach((id, i) => {
      const c = state.captions.get(id);
      let node = list.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (!node) {
        node = el('div', 'cap');
        node.dataset.id = id;
        node.innerHTML = '<div class="meta"><span class="who"></span><span class="heat" hidden></span><span class="tag"></span><button class="reveal" hidden>Original</button></div><div class="polite"></div><div class="orig" hidden></div>';
        node.querySelector('.reveal').addEventListener('click', () => {
          const o = node.querySelector('.orig');
          o.hidden = !o.hidden;
          node.querySelector('.reveal').textContent = o.hidden ? 'Original' : 'Hide original';
        });
        list.appendChild(node);
      }
      node.classList.toggle('old', i < ids.length - 1);
      node.querySelector('.who').textContent = c.speakerLabel || 'Speaker';
      const heat = node.querySelector('.heat');
      const shown = Number.isFinite(c.temperature) ? c.temperature : c.heat;
      heat.hidden = !Number.isFinite(shown);
      if (Number.isFinite(shown)) {
        heat.textContent = `${Math.round(shown)}/10`;
        heat.dataset.h = heatBand(shown);
        heat.title = 'How hostile the original was';
      }
      const tags = [];
      if (c.source === 'fallback' || c.source === 'basic') tags.push('basic softening');
      if (c.skipped) tags.push('not voiced, catching up');
      node.querySelector('.tag').textContent = tags.join(' · ');
      const polite = node.querySelector('.polite');
      const text = c.polite || (c.status === 'rewriting' ? 'Rewriting…' : '');
      if (polite.textContent !== text) polite.textContent = text;
      polite.classList.toggle('pending', !c.polite);
      const reveal = node.querySelector('.reveal');
      reveal.hidden = !state.prefs.allowReveal || !c.original || c.original === c.polite;
      const orig = node.querySelector('.orig');
      if (orig.textContent !== c.original) orig.textContent = c.original || '';
      if (!state.prefs.allowReveal) orig.hidden = true;
    });
    list.querySelector('.empty')?.remove();
  }

  function showTyping(label) {
    if (!state.root) return;
    const t = q('.typing');
    q('.typing-who').textContent = label || 'Someone';
    t.hidden = false;
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => {
      t.hidden = true;
    }, 1600);
  }

  function showNotice(level, message, ms = 9000) {
    if (!state.root) return;
    const n = q('.notice');
    n.dataset.level = level;
    n.textContent = message;
    n.hidden = false;
    clearTimeout(state.noticeTimer);
    state.noticeTimer = setTimeout(() => {
      n.hidden = true;
    }, ms);
  }

  function setDoc(doc, docState) {
    if (!state.root) return;
    const b = q('.doc');
    b.hidden = !doc;
    if (!doc) return;
    const bad = docState === 'error' || docState === 'notes-removed' || docState === 'notes-error';
    b.dataset.state = bad ? 'error' : 'ok';
    b.title = bad ? `Live notes: ${doc.message || 'problem updating the doc'}` : `Open the live notes: ${doc.title || 'Google Doc'}`;
  }

  function onEvent(ev) {
    switch (ev.kind) {
      case 'doc':
        if (ev.state === 'stopped') setDoc(null);
        else setDoc({ title: ev.title, message: ev.message }, ev.state);
        if (ev.state === 'error' && ev.message) showNotice('warn', ev.message);
        break;
      case 'caption':
        upsertCaption(ev.caption);
        if (ev.final) q('.typing').hidden = true;
        break;
      case 'caption-skipped': {
        const c = state.captions.get(ev.id);
        if (c) upsertCaption({ ...c, skipped: true });
        break;
      }
      case 'interim':
        showTyping(ev.speakerLabel);
        break;
      case 'speaking':
        state.root.classList.toggle('speaking', Boolean(ev.on));
        break;
      case 'mood':
        setMood(ev.value, ev.label);
        break;
      case 'status':
        setStatus(ev.status);
        break;
      case 'notice':
        showNotice(ev.level, ev.message);
        break;
      default:
        break;
    }
  }

  function startSession(msg) {
    build();
    applyPrefs(msg.prefs);
    setStatus(msg.session?.paused ? 'paused' : msg.session?.status || 'listening');
    setMood(msg.session?.mood || 0, msg.session?.moodLabel || 'Calm');
    for (const r of msg.recent || []) {
      if (!state.captions.has(r.id)) upsertCaption({ ...r, status: 'done' });
    }
    if (msg.session?.doc) setDoc(msg.session.doc, msg.session.doc.state);
    if (msg.session?.basicMode) {
      showNotice('warn', 'No Claude API key, so only basic softening is used. Add a key in Settings for natural rewrites.', 12000);
    }
  }

  function teardown(reason, message) {
    if (!state.root) return;
    if (reason === 'error' && message) {
      setStatus('error');
      showNotice('error', message, 6000);
    } else {
      setStatus(reason === 'switch' ? 'paused' : 'error');
      q('.status-text').textContent = 'Stopped';
    }
    document.documentElement.classList.remove('saw-soften');
    const root = state.root;
    const host = state.host;
    state.leaveTimer = setTimeout(
      () => {
        root.classList.add('leaving');
        setTimeout(() => host.remove(), 400);
      },
      reason === 'error' ? 6000 : 1200,
    );
    state.root = null;
    state.shadow = null;
    state.host = null;
    state.captions.clear();
    state.order = [];
  }

  chrome.runtime.onMessage.addListener((msg) => {
    switch (msg?.type) {
      case 'saw:session':
        startSession(msg);
        break;
      case 'saw:event':
        if (state.root) onEvent(msg.event);
        break;
      case 'saw:prefs':
        applyPrefs(msg.prefs);
        break;
      case 'saw:ended':
        teardown(msg.reason, msg.message);
        break;
      default:
        break;
    }
    return undefined;
  });

  // After a reload, ask whether this tab is the one being filtered.
  send('overlay-hello').then((r) => {
    if (r?.active) startSession(r);
  });
})();
