// The workspace's "This call" column: the call's AI notes and its live
// transcript beside the map, plus the toolbar's Google Doc button and the
// column's show/hide toggle. It is fed snapshots of callView, lastNotes and
// transcript (see workspace-source.js) and redraws only itself; the map never
// re-renders for them, and map re-renders never touch this column, so its
// scroll positions hold while the map streams in.
//
// The column's tabs come from one list (tabs below, plus any extraTabs, such
// as the comments from collab.js); a tab is its id, label, renderer, and
// optionally a count, an "updated" dot and how to keep the reader's place
// when it is hidden. Tab buttons are #calltab-<id>, panels #call<Id>
// (#callNotes, #callTranscript, #callComments).
//
// The transcript follows new lines while the reader is at the bottom. Once
// they scroll up it keeps their place (even as old lines drop off the top)
// and offers "New lines ↓" instead.

import { h } from './dom.js';
import {
  parseNotes, isNoneText, splitOwner, transcriptRows, callSummary, callMismatch, docLink,
  heatLabel, formatCount, MAX_TRANSCRIPT_ROWS,
} from './call-panel.js';

export const CALL_KEYS = ['callView', 'lastNotes', 'transcript'];

const TAB_KEY = 'sawCallTab';
const SHOWN_KEY = 'sawCallShown';
const STICK_PX = 24;

const $ = (id) => document.getElementById(id);
const pref = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
export const panelId = (tab) => `call${tab[0].toUpperCase()}${tab.slice(1)}`;

function isAtBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
}

// The first transcript line still in view and how far it sits from the top.
function anchorOf(panel) {
  const top = panel.getBoundingClientRect().top;
  for (const el of panel.querySelectorAll('.tl-row')) {
    const r = el.getBoundingClientRect();
    if (r.bottom > top + 1) return { key: el.dataset.key, offset: r.top - top };
  }
  return null;
}

function restoreAnchor(panel, anchor) {
  if (!anchor) return false;
  const el = panel.querySelector(`.tl-row[data-key="${CSS.escape(anchor.key)}"]`);
  if (!el) return false;
  panel.scrollTop += el.getBoundingClientRect().top - panel.getBoundingClientRect().top - anchor.offset;
  return true;
}

function rowSig(r) {
  return [r.time, r.speaker, r.self ? 1 : 0, r.cont ? 1 : 0, r.band, r.text, r.said].join('\u0001');
}

function buildRow(r) {
  const heat = r.band ? `${heatLabel(r.band)} (${r.heat}/10)` : null;
  const li = h('li', {
    class: ['tl-row', r.self ? 'is-self' : '', r.cont ? 'is-cont' : '', r.band ? `heat-${r.band}` : ''],
    'data-key': r.key,
    title: r.cont ? [r.time, r.speaker].filter(Boolean).join(' · ') : null,
  },
  r.cont ? null : h('div', { class: 'tl-head' },
    r.time ? h('time', { class: 'tl-time', datetime: new Date(r.at).toISOString() }, r.time) : null,
    h('span', { class: 'tl-who' }, r.speaker),
    r.band ? h('span', { class: `tl-heat heat-${r.band}`, title: heat }, heatLabel(r.band)) : null),
  h('p', { class: 'tl-text' }, r.text),
  r.said ? h('p', { class: 'tl-said' }, h('span', { class: 'tl-said-k' }, 'Said: '), r.said) : null);
  li.dataset.sig = rowSig(r);
  return li;
}

function settingsButton(hash, text) {
  return h('button', { type: 'button', class: 'link', 'data-settings': hash }, text);
}

function emptyBlock(title, text, action = null) {
  return h('div', { class: 'call-empty' }, h('h3', {}, title), h('p', {}, text), action);
}

/** Open Settings at a section (#notes, #privacy), in the app or the extension. */
export function openSettings(hash) {
  if (window.sawApp?.openSettings) { window.sawApp.openSettings(`#${hash}`); return; }
  const url = globalThis.chrome?.runtime?.getURL?.(`options/options.html#${hash}`);
  if (url) globalThis.chrome?.tabs?.create?.({ url });
}

/**
 * @param {object} opts
 * @param {() => string|null} opts.shownDiscussionId  the discussion the map shows
 * @param {() => string[]} opts.discussionIds          every discussion the map has
 * @param {() => void} [opts.onLiveChange]             the call's state changed
 * @param {object[]} [opts.extraTabs]                  more tabs, after Notes and Transcript
 * @param {() => Node|null} [opts.notesExtra]          kept below the AI notes (team notes); never rebuilt here
 * @param {() => Node|null} [opts.noCall]              what to say when there is no call
 * @param {() => string} [opts.noCallKey]              changes whenever noCall() would say something else
 */
export function createCallColumn({
  shownDiscussionId, discussionIds, onLiveChange = () => {},
  extraTabs = [], notesExtra = () => null, noCall: noCallHook = () => null, noCallKey = () => '',
}) {
  const st = {
    view: null,          // callView
    notes: '',           // lastNotes
    entries: [],         // transcript
    tab: 'notes',
    shown: pref.get(SHOWN_KEY) !== '0',
    active: null,        // the tab whose panel is showing and whose scroll position is real
    saved: new Map(),    // tab → where the reader was when it was hidden
    unseen: new Set(),   // tabs updated while hidden
    notesSig: null,
    stick: true,         // the transcript follows new lines
    unread: 0,           // lines that came in below while scrolled up
    raf: 0,
  };

  // ---------- notes ----------

  function noteItem(heading, text) {
    if (isNoneText(text)) return h('li', { class: 'is-none' }, 'None yet');
    if (heading === 'Action items') {
      const { owner, rest } = splitOwner(text);
      if (owner) return h('li', {}, h('strong', {}, owner), `: ${rest}`);
    }
    return h('li', {}, text);
  }

  function notesView(sections) {
    return h('div', { class: 'notes-body' }, sections.map((sec) => {
      const parts = [];
      let list = null;
      for (const it of sec.items) {
        if (it.kind === 'li') {
          if (!list) { list = h('ul', { class: 'notes-list' }); parts.push(list); }
          list.append(noteItem(sec.heading, it.text));
        } else {
          list = null;
          parts.push(isNoneText(it.text) ? h('p', { class: 'notes-p is-none' }, 'None yet') : h('p', { class: 'notes-p' }, it.text));
        }
      }
      if (!sec.items.length) parts.push(h('p', { class: 'notes-p is-none' }, 'None yet'));
      const slug = sec.heading.toLowerCase().replace(/[^a-z]+/g, '-');
      return h('section', { class: ['notes-sec', slug ? `notes-${slug}` : ''] }, sec.heading ? h('h3', {}, sec.heading) : null, parts);
    }));
  }

  function noCall() {
    return noCallHook() || emptyBlock('No call yet', 'Start Smile & Wave on a call. Its AI notes and transcript appear here, next to the map, as people talk.');
  }

  function renderNotes(panel) {
    // The AI notes are redrawn when they change; what notesExtra() gives
    // (the team notes) stays put below them, typing and all.
    let ai = panel.querySelector(':scope > .notes-ai');
    if (!ai) {
      ai = h('div', { class: 'notes-ai' });
      panel.prepend(ai);
    }
    const extra = notesExtra();
    if (extra && extra.parentNode !== panel) panel.append(extra);
    const sig = JSON.stringify([st.notes, st.view ? st.view.notes !== false : null, st.view ? '' : noCallKey()]);
    if (sig === st.notesSig) return;
    st.notesSig = sig;
    const top = panel.scrollTop;
    const sections = parseNotes(st.notes);
    let body;
    if (sections.length) body = notesView(sections);
    else if (!st.view) body = noCall();
    else if (st.view.notes === false) {
      body = emptyBlock('AI notes are off for this call',
        'They come with live notes: in Settings, connect Google and turn on live notes and “Keep the AI notes up to date”. Claude then keeps a summary, decisions, action items and open questions here as people talk.',
        settingsButton('notes', 'Open live notes settings'));
    } else body = emptyBlock('No notes yet', 'Notes appear once the conversation gets going.');
    ai.replaceChildren(body);
    if (st.active === 'notes') panel.scrollTop = top;
  }

  // ---------- transcript ----------

  function leaveTranscript(panel) {
    st.stick = isAtBottom(panel);
    return st.stick ? null : anchorOf(panel);
  }

  function enterTranscript(panel, anchor) {
    if (st.stick) panel.scrollTop = panel.scrollHeight;
    else restoreAnchor(panel, anchor);
    if (isAtBottom(panel)) { st.stick = true; st.unread = 0; }
  }

  // A shared call carries only its latest lines; callView.linesTotal says how many there were.
  const lineCount = () => Math.max(st.entries.length, Number(st.view?.linesTotal) || 0);

  function renderTranscript(panel) {
    const { rows } = transcriptRows(st.entries, MAX_TRANSCRIPT_ROWS);
    const total = lineCount();
    const cut = Math.max(0, total - rows.length);
    if (!rows.length) {
      st.stick = true;
      st.unread = 0;
      let body;
      if (!st.view) body = noCall();
      else if (st.view.transcript === false) {
        body = emptyBlock('The transcript is off',
          'Keeping a transcript of the current call is off in Settings. Turn it on to see every line here as people talk, with what was actually said under what you heard.',
          settingsButton('privacy', 'Open transcript settings'));
      } else body = emptyBlock('No lines yet', 'Lines appear here as people talk.');
      const sig = `empty|${body.textContent}`;
      if (panel.dataset.sig !== sig) { panel.dataset.sig = sig; panel.replaceChildren(body); }
      return;
    }

    // Where the reader is, before anything moves.
    const live = st.active === 'transcript';
    const atBottom = live ? isAtBottom(panel) : st.stick;
    const anchor = live && !atBottom ? anchorOf(panel) : null;

    let list = panel.querySelector(':scope > .tl-list');
    if (!list) {
      panel.dataset.sig = 'rows';
      list = h('ol', { class: 'tl-list', 'aria-label': 'Transcript lines' });
      panel.replaceChildren(h('p', { class: 'tl-cut', hidden: true }), list);
    }
    const cutNote = panel.querySelector(':scope > .tl-cut');
    cutNote.hidden = !cut;
    cutNote.textContent = cut ? `Showing the last ${formatCount(rows.length)} of ${formatCount(total)} lines.` : '';

    // Reuse the lines already drawn; only new or changed ones are built.
    const old = new Map();
    for (const el of list.children) old.set(el.dataset.key, el);
    const hadRows = old.size > 0;
    let added = 0;
    const want = rows.map((r) => {
      const el = old.get(r.key);
      if (el && el.dataset.sig === rowSig(r)) { old.delete(r.key); return el; }
      if (!el) added++;
      return buildRow(r);
    });
    for (const el of old.values()) el.remove();
    let cursor = list.firstElementChild;
    for (const el of want) {
      if (el === cursor) { cursor = cursor.nextElementSibling; continue; }
      list.insertBefore(el, cursor);
    }

    if (live) {
      if (atBottom) { panel.scrollTop = panel.scrollHeight; st.stick = true; st.unread = 0; }
      else { restoreAnchor(panel, anchor); st.stick = false; }
    }
    if (added && hadRows && !atBottom) st.unread += added;
  }

  function renderNewLines() {
    const btn = $('newLines');
    const show = st.active === 'transcript' && !st.stick && st.unread > 0;
    btn.hidden = !show;
  }

  // ---------- the tabs ----------
  // To add a tab: one entry here. leave(panel) returns what enter(panel, saved)
  // needs to put the reader back; both default to the scroll position.

  // dot: true marks the tab when take() sees it change while hidden; a
  // function decides for itself. seen() runs whenever the tab is showing.
  const tabs = [
    { id: 'notes', label: 'Notes', render: renderNotes, dot: true },
    { id: 'transcript', label: 'Transcript', render: renderTranscript, count: lineCount, leave: leaveTranscript, enter: enterTranscript },
    ...extraTabs,
  ];
  const tabById = (id) => tabs.find((t) => t.id === id) || null;
  {
    const saved = pref.get(TAB_KEY);
    if (tabById(saved)) st.tab = saved;
  }

  function buildTabs() {
    $('callTabs').replaceChildren(...tabs.map((t) => h('button', {
      type: 'button', role: 'tab', id: `calltab-${t.id}`, 'aria-controls': panelId(t.id), 'aria-selected': 'false', tabindex: '-1', 'data-calltab': t.id,
    }, t.label, t.count ? [' ', h('span', { class: 'tab-count' })] : null, t.dot ? h('span', { class: 'tab-dot', title: 'Updated', hidden: true }) : null)));
    $('callPanels').replaceChildren(...tabs.map((t) => h('div', {
      id: panelId(t.id), class: ['call-panel', `call-panel-${t.id}`], role: 'tabpanel', 'aria-labelledby': `calltab-${t.id}`, tabindex: '0', hidden: true,
    })));
  }

  // Before the showing panel is hidden: remember where the reader was.
  function leaving() {
    const t = tabById(st.active);
    if (!t) return;
    const panel = $(panelId(t.id));
    st.saved.set(t.id, t.leave ? t.leave(panel) : panel.scrollTop);
    st.active = null;
  }

  // After a panel shows: put the reader back.
  function entering() {
    const id = st.shown ? st.tab : null;
    if (!id || st.active === id) return;
    const t = tabById(id);
    const panel = $(panelId(id));
    const saved = st.saved.get(id);
    if (t.enter) t.enter(panel, saved);
    else panel.scrollTop = Number(saved) || 0;
    st.saved.delete(id);
    st.active = id;
  }

  // ---------- shell ----------

  function renderShell() {
    document.querySelector('.body')?.classList.toggle('no-call', !st.shown);
    $('call').hidden = !st.shown;
    const toggle = $('toggleCall');
    toggle.setAttribute('aria-pressed', String(st.shown));
    toggle.setAttribute('aria-expanded', String(st.shown));
    if (st.shown) {
      st.unseen.delete(st.tab);
      tabById(st.tab)?.seen?.();
    }
    for (const t of tabs) {
      const on = t.id === st.tab;
      const btn = $(`calltab-${t.id}`);
      btn.setAttribute('aria-selected', String(on));
      btn.tabIndex = on ? 0 : -1;
      $(panelId(t.id)).hidden = !on;
      if (t.count) {
        const n = t.count();
        btn.querySelector('.tab-count').textContent = n ? formatCount(n) : '';
      }
      if (t.dot) {
        const showing = st.shown && t.id === st.tab;
        btn.querySelector('.tab-dot').hidden = showing || !(typeof t.dot === 'function' ? t.dot() : st.unseen.has(t.id));
      }
    }

    const sum = callSummary(st.view);
    const meta = $('callMeta');
    meta.dataset.state = sum.state;
    meta.title = sum.title;
    $('callMetaText').textContent = sum.text;
    $('callDot').className = `dot ${sum.state === 'live' ? 'live' : sum.state === 'paused' ? 'paused' : ''}`;

    const doc = docLink(st.view);
    const btn = $('openDoc');
    btn.hidden = !doc;
    btn.title = doc ? `Open “${doc.title}” in Google Docs, to share or edit it` : '';
  }

  /** The note that the map shows another discussion than this call's. Cheap; the map calls it after each render. */
  function renderNote() {
    const m = callMismatch(st.view, shownDiscussionId(), new Set(discussionIds()));
    const el = $('callNote');
    const sig = m ? `${m.id}|${m.live}` : '';
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    el.hidden = !m;
    if (!m) { el.replaceChildren(); return; }
    el.replaceChildren(
      m.live
        ? 'The map is showing an earlier discussion. These notes and this transcript are from the call in progress. '
        : 'These notes and this transcript are from the latest call, not the discussion on the map; only the latest call’s are kept here. ',
      h('button', { type: 'button', class: 'link', 'data-pick': m.id }, m.live ? 'Show this call’s map' : 'Show its map'));
  }

  function render() {
    renderShell();
    for (const t of tabs) t.render($(panelId(t.id)));
    entering();
    renderNewLines();
    renderNote();
  }

  function schedule() {
    if (st.raf) return;
    st.raf = requestAnimationFrame(() => { st.raf = 0; render(); });
  }

  // Redraw some tabs (and the tab row's counts and dots) without the others.
  function refresh(ids = []) {
    renderShell();
    for (const id of ids) {
      const t = tabById(id);
      if (t) t.render($(panelId(id)));
    }
    entering();
    renderNewLines();
  }

  // ---------- actions ----------

  function setTab(id) {
    if (id === st.tab || !tabById(id)) return;
    leaving();
    st.tab = id;
    pref.set(TAB_KEY, id);
    render();
  }

  function setShown(shown) {
    if (shown === st.shown) return;
    leaving();
    st.shown = shown;
    pref.set(SHOWN_KEY, shown ? '1' : '0');
    render();
    // The map's width changed: let the organization map re-apply its view.
    window.dispatchEvent(new Event('resize'));
  }

  function openDoc() {
    const doc = docLink(st.view);
    if (!doc) return;
    if (window.sawApp?.openUrl) window.sawApp.openUrl(doc.url);
    else globalThis.chrome?.tabs?.create?.({ url: doc.url });
  }

  function install() {
    buildTabs();
    $('toggleCall').addEventListener('click', () => setShown(!st.shown));
    $('openDoc').addEventListener('click', openDoc);
    $('callTabs').addEventListener('click', (e) => {
      const b = e.target.closest('[role="tab"]');
      if (b) setTab(b.dataset.calltab);
    });
    $('callTabs').addEventListener('keydown', (e) => {
      const i = tabs.findIndex((t) => t.id === st.tab);
      let j = null;
      if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
      if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
      if (e.key === 'Home') j = 0;
      if (e.key === 'End') j = tabs.length - 1;
      if (j === null) return;
      e.preventDefault();
      setTab(tabs[j].id);
      $(`calltab-${tabs[j].id}`).focus();
    });
    const panel = $(panelId('transcript'));
    panel.addEventListener('scroll', () => {
      if (st.active !== 'transcript') return;
      st.stick = isAtBottom(panel);
      if (st.stick) st.unread = 0;
      renderNewLines();
    }, { passive: true });
    const follow = () => {
      if (st.active === 'transcript' && st.stick) panel.scrollTop = panel.scrollHeight;
    };
    new ResizeObserver(follow).observe(panel);
    document.fonts?.ready.then(follow);
    $('newLines').addEventListener('click', () => {
      panel.scrollTop = panel.scrollHeight;
      st.stick = true;
      st.unread = 0;
      renderNewLines();
      panel.focus({ preventScroll: true });
    });
    $('call').addEventListener('click', (e) => {
      const b = e.target instanceof Element && e.target.closest('[data-settings]');
      if (b) openSettings(b.dataset.settings);
    });
  }

  // A snapshot's call keys (see workspace-source.js); a missing key is unchanged.
  function take(u, initial) {
    let live = false;
    if ('callView' in u) {
      st.view = u.callView && typeof u.callView === 'object' ? u.callView : null;
      live = true;
    }
    if ('lastNotes' in u) {
      const t = typeof u.lastNotes === 'string' ? u.lastNotes : '';
      if (t !== st.notes) {
        st.notes = t;
        if (t && !initial && st.active !== 'notes') st.unseen.add('notes');
      }
    }
    if ('transcript' in u) st.entries = Array.isArray(u.transcript) ? u.transcript : [];
    return live;
  }

  return {
    install,
    render,
    renderNote,
    refresh,
    /** The tab that is showing, or null while the column is hidden. */
    get showing() { return st.shown ? st.tab : null; },
    get view() { return st.view; },
    /** The first snapshot: draws at once. */
    load(snapshot = {}) {
      take(snapshot, true);
      render();
    },
    /** A later snapshot: redraws on the next frame if it touched the call. */
    update(u = {}) {
      if (!CALL_KEYS.some((k) => k in u)) return;
      if (take(u, false)) onLiveChange();
      schedule();
    },
  };
}
