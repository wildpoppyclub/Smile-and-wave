// The workspace together: who else has it open, sharing the call, comments,
// team notes, and following someone else's call. Google Docs carries all of
// it (see ../lib/workspace-share.js): this module keeps one WorkspaceLink, to
// the followed call's notes doc or to this device's own call's, and draws what
// its state says in place. States come every few seconds, so each part redraws
// only what changed, and nobody loses their place, their focus or what they
// were typing.
//
// Everything that comes out of the docs (comments, names, the host's snapshot)
// was written by other people: it only ever goes in as text, and only Google
// Docs links are opened.
//
// Test seam: globalThis.__sawCollab = { pageGoogle, createLink }, set before
// this module loads, stands in for Google (see test/map/fake-collab.mjs).

import { h, s, append } from './dom.js';
import { openSettings } from './call-column.js';
import { callSource, postAsks } from './workspace-source.js';
import {
  FOLLOW_KEY, faces, relTime, fullTime, initials, personHue, threadGroups, isNewTo, unseenCount, newestActivity,
  replyAction, targetLabel, shareRows, shareMessage, shareCopy, isEmail, notesStatus, keepSelection, isDocsUrl,
  parseFollowLink, followOf, linkPlan, followBanner,
} from './collab-view.js';
import { WorkspaceLink, commentsAbout, shareWorkspace, workspaceShares, unshareWorkspace, NO_COMMENTING } from '../lib/workspace-share.js';
import { pageGoogle } from '../lib/workspace-page.js';
import { ROLES, docUrl } from '../lib/gdocs.js';
import { loadSettings } from '../lib/settings.js';
import { joinLink, DEFAULT_JOIN_BASE_URL } from '../lib/join-link.js';

const $ = (id) => document.getElementById(id);
const SEEN_PREFIX = 'sawCommentsSeen:';
const GOOGLE_RETRY_MS = 4000;
const pref = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const errorText = (e) => String(e?.message || e || 'Something went wrong.');
// replaceChildren() would show a null child as the text "null": this skips them.
const fill = (el, ...kids) => { el.replaceChildren(); append(el, kids); };
const seam = () => globalThis.__sawCollab || {};
const localArea = () => globalThis.chrome?.storage?.local || null;

/** Open a Google Docs link (nothing else) in the browser. */
export function openDocsUrl(url) {
  if (!isDocsUrl(url)) return false;
  if (window.sawApp?.openUrl) window.sawApp.openUrl(url);
  else globalThis.chrome?.tabs?.create?.({ url });
  return true;
}

function avatar(name, small = false) {
  const el = h('span', { class: ['c-avatar', small ? 'is-small' : ''], 'aria-hidden': 'true' }, initials(name));
  el.style.setProperty('--hue', String(personHue(name)));
  return el;
}

function timeEl(at) {
  const t = Number(at) || 0;
  return t ? h('time', { class: 'c-time', 'data-at': String(t), datetime: new Date(t).toISOString(), title: fullTime(t) }, relTime(t)) : null;
}

// Keep the focused field (and its selection) focused while threads move about.
function keepFocus(fn) {
  const a = document.activeElement;
  const field = a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT');
  const sel = field ? [a.selectionStart, a.selectionEnd, a.selectionDirection] : null;
  fn();
  if (a && a !== document.body && a.isConnected && document.activeElement !== a && !a.disabled) {
    a.focus({ preventScroll: true });
    if (sel) { try { a.setSelectionRange(...sel); } catch { /* not a text field */ } }
  }
}

/**
 * @param {object} o
 * @param {(source: object) => Promise<void>} o.onSource      show another source (see workspace-source.js)
 * @param {(type: string, name: string) => string|null} o.findElement  a map element's id, by kind and name
 * @param {(id: string) => void} o.selectElement            select it on the map
 * @param {(tabs: string[]) => void} o.refreshCall          redraw these call-column tabs, and its tab row
 * @param {(text: string) => void} [o.toast]
 */
export function createCollab({ onSource, findElement, selectElement, refreshCall, toast = () => {} }) {
  const st = {
    follow: null,          // { link, title, at }: the call being followed (chrome.storage.local)
    callView: null,        // this device's own call
    google: null,          // once asked: { ok, client, me, canFollow, followWhy } or { ok: false, notConnected, error }
    asking: null,          // pageGoogle() on its way
    askedAt: 0,
    plan: null,            // linkPlan(): which link this page should have
    planKey: '',
    link: null,
    ls: null,              // the link's latest state
    subs: new Set(),       // the shared source's listeners
    // comments
    seen: 0,               // the newest activity seen in the Comments tab (kept per doc)
    seenAtOpen: 0,
    highlight: 0,          // activity after this is marked new while the tab shows
    tabOpen: false,
    busy: new Set(),       // thread ids, 'new' and 'side', with a request on its way
    errs: new Map(),       // the same → what went wrong
    target: null,          // the side panel's element { type, name }
    drafts: new Map(),     // the side composer's text, by element
    // team notes
    typedAt: 0,
    composing: false,
    raf: 0,
    noCallSig: '',
    troubleSaid: new Set(), // the host's follower trouble already shown as a toast
  };

  // ---------- Google, and the link ----------

  function ensureGoogle() {
    if (st.google) return Promise.resolve(st.google);
    if (st.asking) return st.asking;
    st.askedAt = Date.now();
    st.asking = (async () => {
      let g;
      try {
        const v = await (seam().pageGoogle || pageGoogle)();
        g = {
          ok: true, client: v.client, me: { id: String(v.me?.id || ''), name: String(v.me?.name || 'Someone') },
          canFollow: v.canFollow !== false, followWhy: String(v.followWhy || ''), followFix: typeof v.followFix?.run === 'function' ? v.followFix : null, platform: String(v.platform || ''),
        };
      } catch (e) {
        g = { ok: false, notConnected: e?.code === 'not-connected', error: errorText(e) };
      }
      st.google = g;
      st.asking = null;
      schedule();
      return g;
    })();
    schedule();
    return st.asking;
  }

  // Not connected yet: ask again when the person comes back (from Settings, say).
  function retryGoogle() {
    if (!st.google || st.google.ok || st.asking || Date.now() - st.askedAt < GOOGLE_RETRY_MS) return;
    if (!st.plan && !$('followDialog').open && !$('shareDialog').open) return;
    st.google = null;
    ensureGoogle().then(() => syncLink());
  }

  function notify(state) {
    for (const fn of st.subs) fn(state);
  }

  function loadSeen(notesId) {
    st.seen = Number(pref.get(`${SEEN_PREFIX}${notesId}`)) || 0;
    st.seenAtOpen = st.seen;
    st.highlight = st.seen;
  }

  /** Make the link this page should have now, and drop the one it shouldn't. */
  async function syncLink() {
    const plan = linkPlan({ follow: st.follow, callView: st.callView });
    const key = plan?.key || '';
    if (key !== st.planKey) {
      const old = st.link;
      st.link = null;
      st.ls = null;
      st.plan = plan;
      st.planKey = key;
      st.busy.clear();
      st.errs.clear();
      st.typedAt = 0; // "Saving…" was about the old doc
      if (plan) loadSeen(plan.notesId);
      // What was typed into the old doc's team notes goes there before it is let go.
      if (old) Promise.resolve().then(() => old.flushNotes?.()).catch(() => {}).then(() => old.stop?.()).catch(() => { /* best effort */ });
      notify(null);
      schedule();
    }
    if (!plan || st.link) return;
    const g = await ensureGoogle();
    if (st.planKey !== key || st.link || !g.ok || (plan.following && !g.canFollow)) { schedule(); return; }
    const make = seam().createLink || ((o) => new WorkspaceLink(o));
    const link = make({
      client: g.client, notesId: plan.notesId, workspaceId: plan.workspaceId, me: g.me, role: plan.role,
      emit: (state) => { if (st.link === link) onLinkState(state); },
    });
    st.link = link;
    if (document.hidden) link.setVisible?.(false);
    Promise.resolve().then(() => link.start()).catch((e) => {
      if (st.link === link) onLinkState({ ...(st.ls || {}), status: 'error', error: `Could not open the call’s doc: ${errorText(e)}` });
    });
    schedule();
  }

  function onLinkState(state) {
    st.ls = state && typeof state === 'object' ? state : null;
    notify(st.ls);
    forwardAsks(st.ls);
    const title = st.ls?.notes?.title;
    if (st.follow && title && title !== st.follow.title) {
      st.follow = { ...st.follow, title };
      localArea()?.set({ [FOLLOW_KEY]: st.follow }).catch?.(() => {});
    }
    renderTeamNotes(); // at once, so typing never races a redraw
    schedule();
  }

  // The host's page passes on what the people following ask the map: whoever
  // runs this device's map (offscreen, or the app's main window) picks it up.
  const forwarded = new Set();
  function forwardAsks(ls) {
    if (st.plan?.role !== 'host' || st.follow || !Array.isArray(ls?.asks)) return;
    const fresh = ls.asks.filter((a) => !forwarded.has(a.id));
    if (!fresh.length) return;
    for (const a of fresh) forwarded.add(a.id);
    const discussionId = st.callView?.discussionId || '';
    postAsks(globalThis.chrome?.storage, fresh.map((a) => ({ ...a, discussionId }))).catch(() => {
      for (const a of fresh) forwarded.delete(a.id); // tried again with the next read
    });
  }

  /**
   * "Ask the map": to this device's own map, or to the host's map of the call
   * being followed (through the shared call).
   * @returns {Promise<{ok: boolean, id?: string, who?: string, error?: string}>}
   */
  async function ask(text) {
    if (st.follow) {
      if (!st.link?.ask) return { ok: false, error: 'Still connecting to the call. Try again in a moment.' };
      const r = await st.link.ask(text);
      return { ...r, who: st.google?.me?.name || 'You' };
    }
    let who = st.google?.ok ? st.google.me?.name : '';
    if (!who) {
      try { who = String((await loadSettings()).myName || '').trim(); } catch { /* settings unavailable */ }
    }
    who = who || 'The host';
    const id = `h:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await postAsks(globalThis.chrome?.storage, [{ id, who, text: String(text).slice(0, 500), at: Date.now(), discussionId: st.callView?.discussionId || '' }]);
    return { ok: true, id, who };
  }

  // The shared source listens here (see sharedSource in workspace-source.js).
  function subscribe(fn) {
    st.subs.add(fn);
    fn(st.ls);
    return () => st.subs.delete(fn);
  }

  async function switchSource() {
    st.callView = null; // the local source sends this device's call again
    await onSource(callSource({ follow: st.follow, subscribe: st.follow ? subscribe : null }));
  }

  async function setFollow(next) {
    const before = st.follow?.link || '';
    st.follow = next;
    if ((next?.link || '') !== before) {
      syncLink(); // drops the old call at once, so nothing of it shows under the new one
      await switchSource();
    }
    schedule();
  }

  async function startFollowing(link) {
    const value = { link, title: '', at: Date.now() };
    try { await localArea()?.set({ [FOLLOW_KEY]: value }); } catch { /* shown below anyway */ }
    await setFollow(value);
  }

  async function stopFollowing() {
    try { await localArea()?.remove(FOLLOW_KEY); } catch { /* the page still stops */ }
    await setFollow(null);
  }

  // ---------- what can be done here ----------

  // Whether comments (and the side panel's) can be read and written, and why not.
  function gate() {
    if (!st.plan) {
      if (st.follow) return { kind: 'error', why: 'That isn’t a Google Docs link.' };
      return { kind: 'nodoc', why: 'Comments live in the call’s Google Doc. Start live notes on a call, and everyone on its doc can comment here and in Google Docs.', settings: 'notes', settingsText: 'Open live notes settings' };
    }
    const g = st.google;
    if (!g) return { kind: 'wait', why: 'Connecting to Google…' };
    if (!g.ok) {
      return g.notConnected
        ? { kind: 'connect', why: g.error, settings: 'notes', settingsText: 'Open settings' }
        : { kind: 'error', why: `Could not reach Google: ${g.error}` };
    }
    if (st.plan.following && !g.canFollow) return { kind: 'error', why: g.followWhy };
    const ls = st.ls;
    if (!ls || (ls.status === 'connecting' && !ls.comments?.length)) return { kind: 'wait', why: 'Loading comments…' };
    if (ls.status === 'error' || ls.status === 'lost') return { kind: 'error', why: ls.error || 'Could not open the call’s doc.' };
    if (!ls.commentsOn) return { kind: 'off', why: ls.commentsWhy || 'You can’t see this doc’s comments. Ask the host for comment access.' };
    if (!ls.canComment) return { kind: 'readonly', why: NO_COMMENTING, threads: true };
    return { kind: 'ok', why: '', threads: true };
  }

  const comments = () => (gate().threads ? st.ls?.comments || [] : []);
  const notesUrl = () => (isDocsUrl(st.ls?.notes?.url) ? st.ls.notes.url : st.plan ? docUrl(st.plan.notesId) : '');

  // ---------- threads (the Comments tab and the side panel draw them alike) ----------

  function replyItem(r) {
    const act = replyAction(r);
    return h('li', { class: ['c-reply-item', act ? 'is-action' : ''] },
      h('div', { class: 'c-head' },
        avatar(r.author, true),
        h('span', { class: 'c-who' }, r.author),
        r.me ? h('span', { class: 'c-you' }, '(you)') : null,
        act ? h('span', { class: 'c-act' }, act) : null,
        timeEl(r.at)),
      r.text ? h('p', { class: 'c-text' }, r.text) : null);
  }

  function threadBody(t, o) {
    const resolved = t.status === 'resolved';
    let chip = null;
    if (o.withTarget && t.target) {
      chip = o.targetId
        ? h('button', { type: 'button', class: 'c-target', 'data-select': o.targetId, title: 'Show it on the map' }, targetLabel(t.target))
        : h('span', { class: 'c-target is-missing', title: 'Not on this map' }, targetLabel(t.target));
    }
    return [
      h('div', { class: 'c-head' },
        avatar(t.author),
        h('span', { class: 'c-who' }, t.author),
        t.me ? h('span', { class: 'c-you' }, '(you)') : null,
        timeEl(t.at),
        o.isNew ? h('span', { class: 'c-new' }, 'New') : null),
      chip,
      t.quote ? h('blockquote', { class: 'c-quote' }, t.quote) : null,
      t.text ? h('p', { class: 'c-text' }, t.text) : null,
      t.replies?.length ? h('ol', { class: 'c-replies', 'aria-label': 'Replies' }, t.replies.map(replyItem)) : null,
      o.canAct ? h('div', { class: 'c-actions' },
        h('button', { type: 'button', class: 'link', [resolved ? 'data-reopen' : 'data-resolve']: '', disabled: o.busy }, resolved ? 'Reopen' : 'Resolve')) : null,
    ];
  }

  function newThreadEl(id) {
    const reply = h('div', { class: 'c-reply' },
      h('textarea', { class: 'c-reply-text', rows: '1', placeholder: 'Reply…', 'aria-label': 'Reply' }),
      h('div', { class: 'c-reply-foot' }, h('button', { type: 'button', class: 'btn btn-primary btn-small', 'data-reply-send': '' }, 'Reply')),
      h('p', { class: 'c-err', role: 'alert', hidden: true }));
    return h('li', { class: 'comment-thread', 'data-id': id }, h('div', { class: 'c-body' }), reply);
  }

  function fillThread(el, t, o) {
    const sig = JSON.stringify([t.author, t.me, t.at, t.text, t.quote, t.status, t.target, o, (t.replies || []).map((r) => [r.id, r.author, r.me, r.at, r.text, r.action])]);
    el.classList.toggle('is-resolved', t.status === 'resolved');
    el.classList.toggle('is-new', Boolean(o.isNew));
    if (el.dataset.sig !== sig) {
      el.dataset.sig = sig;
      el.querySelector(':scope > .c-body').replaceChildren(...threadBody(t, o).filter(Boolean));
    }
    const reply = el.querySelector(':scope > .c-reply');
    reply.hidden = !o.canAct || t.status === 'resolved';
    const busy = st.busy.has(t.id);
    reply.querySelector('.c-reply-text').disabled = busy;
    const send = reply.querySelector('[data-reply-send]');
    send.disabled = busy;
    send.textContent = busy ? 'Sending…' : 'Reply';
    const err = reply.querySelector('.c-err');
    const msg = st.errs.get(t.id) || '';
    if (err.textContent !== msg) err.textContent = msg;
    err.hidden = !msg;
  }

  // Keyed: a thread keeps its element (and its reply box) wherever it moves.
  function syncThreads(list, threads, store, optsOf) {
    const want = threads.map((t) => {
      let el = store.get(t.id);
      if (!el) { el = newThreadEl(t.id); store.set(t.id, el); }
      fillThread(el, t, optsOf(t));
      return el;
    });
    const keep = new Set(want);
    for (const el of [...list.children]) if (!keep.has(el)) el.remove();
    let cursor = list.firstElementChild;
    for (const el of want) {
      if (el === cursor) { cursor = cursor.nextElementSibling; continue; }
      list.insertBefore(el, cursor);
    }
  }

  function prune(store, threads) {
    const ids = new Set(threads.map((t) => t.id));
    for (const id of [...store.keys()]) if (!ids.has(id)) store.delete(id);
  }

  function threadOpts(t, g, { withTarget, highlight }) {
    return {
      withTarget,
      targetId: withTarget && t.target ? findElement(t.target.type, t.target.name) : null,
      isNew: Boolean(highlight && st.tabOpen && isNewTo(t, st.highlight)),
      canAct: g.kind === 'ok',
      busy: st.busy.has(t.id),
    };
  }

  // A composer: its field, why it is off, and what went wrong.
  function paintCompose(c, g, where) {
    const ok = g.kind === 'ok';
    const busy = st.busy.has(where);
    c.ta.disabled = !ok || busy;
    c.send.disabled = !ok || busy || !c.ta.value.trim();
    c.send.textContent = busy ? 'Sending…' : 'Comment';
    const whySig = JSON.stringify([ok, g.why, g.settings || '']);
    if (c.why.dataset.sig !== whySig) {
      c.why.dataset.sig = whySig;
      c.why.replaceChildren(...(ok ? [] : [
        h('span', {}, g.why),
        g.settings ? h('button', { type: 'button', class: 'link', 'data-settings': g.settings }, g.settingsText) : null,
      ].filter(Boolean)));
    }
    c.why.hidden = ok;
    const err = st.errs.get(where) || '';
    const msg = err === g.why ? '' : err; // the gate says it already
    if (c.err.textContent !== msg) c.err.textContent = msg;
    c.err.hidden = !msg;
  }

  function composer(ids) {
    const c = {
      ta: h('textarea', { id: ids.ta, rows: '2', placeholder: ids.placeholder, 'aria-label': ids.label }),
      send: h('button', { type: 'button', id: ids.send, class: 'btn btn-primary btn-small' }, 'Comment'),
      why: h('div', { class: 'compose-why', id: ids.why || null }),
      err: h('p', { class: 'compose-err', id: ids.err || null, role: 'alert', hidden: true }),
    };
    c.el = h('div', { class: ['compose', ids.class || ''], id: ids.id || null }, c.ta, h('div', { class: 'compose-foot' }, c.why, c.send), c.err);
    return c;
  }

  // ---------- the Comments tab ----------

  const tab = { root: null, store: new Map() };

  function buildTab(panel) {
    tab.c = composer({ id: 'commentCompose', ta: 'commentText', send: 'commentSend', why: 'commentWhy', err: 'commentError', placeholder: 'Comment on this call…', label: 'New comment' });
    tab.note = h('div', { class: 'comments-note', hidden: true });
    tab.open = h('ol', { class: 'thread-list', id: 'commentThreads', 'aria-label': 'Open comments' });
    tab.resolvedSum = h('summary', {}, 'Resolved');
    tab.resolved = h('ol', { class: 'thread-list', 'aria-label': 'Resolved comments' });
    tab.resolvedBox = h('details', { class: 'resolved-box', id: 'resolvedThreads', hidden: true }, tab.resolvedSum, tab.resolved);
    tab.root = h('div', { class: 'comments' }, tab.c.el, tab.note, tab.open, tab.resolvedBox);
    panel.replaceChildren(tab.root);
    wireThreads(tab.root);
    wireComposer(tab.c, 'new');
  }

  function renderCommentsPanel(panel) {
    if (!tab.root || tab.root.parentNode !== panel) buildTab(panel);
    const g = gate();
    paintCompose(tab.c, g, 'new');
    const threads = comments();
    const { open, resolved } = threadGroups(threads);
    const empty = g.threads && !threads.length;
    tab.note.hidden = !empty;
    if (empty && !tab.note.childElementCount) {
      tab.note.replaceChildren(h('h3', {}, 'No comments yet'), h('p', {}, 'Comments left here or in the call’s Google Doc show up for everyone on the call.'));
    }
    keepFocus(() => {
      const o = (t) => threadOpts(t, g, { withTarget: true, highlight: true });
      syncThreads(tab.open, open, tab.store, o);
      syncThreads(tab.resolved, resolved, tab.store, o);
    });
    prune(tab.store, threads);
    tab.resolvedBox.hidden = !resolved.length;
    tab.resolvedSum.textContent = `Resolved (${resolved.length})`;
  }

  function markSeen() {
    if (!st.tabOpen) {
      st.tabOpen = true;
      st.seenAtOpen = st.seen;
    }
    const newest = newestActivity(comments());
    if (newest > st.seen && st.plan) {
      st.seen = newest;
      pref.set(`${SEEN_PREFIX}${st.plan.notesId}`, String(newest));
    }
  }

  /** The Comments tab, for the call column's tab list. */
  const commentsTab = {
    id: 'comments',
    label: 'Comments',
    render: renderCommentsPanel,
    count: () => threadGroups(comments()).open.length,
    dot: () => st.ls != null && unseenCount(comments(), st.seen) > 0,
    seen: markSeen,
    leave: (panel) => { st.tabOpen = false; return panel.scrollTop; },
    enter: (panel, saved) => {
      st.highlight = st.seenAtOpen;
      renderCommentsPanel(panel);
      panel.scrollTop = Number(saved) || 0;
    },
  };

  // ---------- the side panel: comments on the selected element ----------

  const side = { store: new Map() };
  side.c = composer({ class: 'compose-side', ta: 'sideCommentText', send: 'sideCommentSend', placeholder: 'Comment on this…', label: 'Comment on this element' });
  side.note = h('p', { class: 'side-c-note', hidden: true }, 'No comments on this yet.');
  side.list = h('ol', { class: 'thread-list', 'aria-label': 'Comments on this element' });
  side.el = h('section', { class: 'side-sec side-comments', id: 'sideComments', hidden: true, 'aria-labelledby': 'sideCommentsTitle' },
    h('h2', { id: 'sideCommentsTitle' }, 'Comments'), side.note, side.list, side.c.el);

  function renderSide() {
    const target = st.target;
    const g = gate();
    const show = Boolean(target) && g.kind !== 'nodoc';
    side.el.hidden = !show;
    if (!show) return;
    side.c.ta.placeholder = `Comment on ${target.name}…`;
    paintCompose(side.c, g, 'side');
    const about = g.threads ? commentsAbout(st.ls?.comments || [], target) : [];
    const { open, resolved } = threadGroups(about);
    const all = [...open, ...resolved];
    side.note.hidden = !g.threads || all.length > 0;
    keepFocus(() => syncThreads(side.list, all, side.store, (t) => threadOpts(t, g, { withTarget: false, highlight: false })));
    prune(side.store, all);
  }

  /** The selected map element ({ type, name }), or null. The map calls this after each render. */
  function showTarget(target) {
    const key = target ? `${target.type}|${target.name}` : '';
    const before = st.target ? `${st.target.type}|${st.target.name}` : '';
    if (key !== before) {
      if (before) st.drafts.set(before, side.c.ta.value);
      side.c.ta.value = (key && st.drafts.get(key)) || '';
      st.errs.delete('side');
      st.target = target || null;
    }
    renderSide();
  }

  // ---------- team notes, below the AI notes ----------

  const tn = {};
  tn.state = h('span', { id: 'teamNotesState', class: 'tn-state', role: 'status', 'aria-live': 'polite' });
  tn.hint = h('p', { class: 'tn-hint', id: 'teamNotesHint' }, 'Everyone on the doc can type here');
  tn.ta = h('textarea', { id: 'teamNotes', rows: '6', spellcheck: 'true', 'aria-labelledby': 'teamNotesTitle', 'aria-describedby': 'teamNotesHint teamNotesState', placeholder: 'Agenda, links, who does what…' });
  tn.why = h('p', { class: 'tn-why', hidden: true });
  tn.el = h('section', { class: 'team-notes', id: 'teamNotesSec', hidden: true },
    h('div', { class: 'tn-head' }, h('h3', { id: 'teamNotesTitle' }, 'Team notes'), tn.state), tn.hint, tn.ta, tn.why);

  function setNotesText(text) {
    const ta = tn.ta;
    if (text === ta.value) return;
    if (st.composing) return; // after the IME is done (compositionend asks again)
    if (document.activeElement === ta) {
      // Someone else's edit: keep the caret (and selection) where it was in the text.
      const dir = ta.selectionDirection;
      const sel = keepSelection({ start: ta.selectionStart, end: ta.selectionEnd }, ta.value, text);
      const top = ta.scrollTop;
      ta.value = text;
      ta.setSelectionRange(sel.start, sel.end, dir);
      ta.scrollTop = top;
    } else {
      ta.value = text;
    }
  }

  function renderTeamNotes() {
    const notes = st.link && st.ls?.teamNotes;
    const show = Boolean(notes && (notes.found || st.ls.status !== 'connecting'));
    tn.el.hidden = !show;
    if (!show) return;
    tn.ta.hidden = !notes.found;
    tn.hint.hidden = !notes.found || !notes.editable;
    tn.why.hidden = notes.found;
    if (!notes.found) tn.why.textContent = notes.why || 'This doc has no team notes.';
    tn.ta.readOnly = !notes.editable;
    const status = notesStatus(notes, { typedAt: st.typedAt });
    if (tn.state.textContent !== (notes.found ? status.text : '')) tn.state.textContent = notes.found ? status.text : '';
    tn.state.dataset.kind = status.kind;
    if (notes.found) setNotesText(String(notes.text ?? ''));
  }

  tn.ta.addEventListener('input', () => {
    if (tn.ta.readOnly || !st.link) return;
    st.typedAt = Date.now();
    st.link.editNotes(tn.ta.value);
    renderTeamNotes();
  });
  tn.ta.addEventListener('compositionstart', () => { st.composing = true; });
  tn.ta.addEventListener('compositionend', () => {
    st.composing = false;
    if (tn.ta.readOnly || !st.link) return;
    st.typedAt = Date.now();
    st.link.editNotes(tn.ta.value);
    renderTeamNotes();
  });
  tn.ta.addEventListener('blur', () => { st.link?.flushNotes?.()?.catch?.(() => {}); });

  // ---------- who is here, the toolbar and the banner ----------

  function renderPresence() {
    const el = $('presence');
    const people = st.link && Array.isArray(st.ls?.people) ? st.ls.people : [];
    // Only once someone else is here: your own face alone says nothing.
    const f = people.some((p) => !p.me) ? faces(people) : faces([]);
    const sig = JSON.stringify(f);
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    el.hidden = !f.shown.length;
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', f.label || 'Who is here');
    fill(el, f.shown.map((p) => {
      const face = h('span', { class: ['face', p.host ? 'is-host' : '', p.me ? 'is-me' : ''], title: p.title, 'data-person': p.id },
        h('span', { class: 'face-i', 'aria-hidden': 'true' }, p.initials),
        p.host ? h('span', { class: 'host-mark', 'aria-hidden': 'true' }, s('svg', { viewBox: '0 0 10 10' }, s('path', { d: 'M5 .9l1.2 2.5 2.8.4-2 2 .5 2.7L5 7.2 2.5 8.5 3 5.8 1 3.8l2.8-.4z' }))) : null);
      face.style.setProperty('--hue', String(p.hue));
      return face;
    }), f.more ? h('span', { class: 'face face-more', title: f.moreTitle }, `+${f.more}`) : null);
  }

  // Why the people following this device's call aren't getting updates, or ''.
  const hostTrouble = () => (st.follow ? '' : String(st.callView?.doc?.trouble || ''));

  function renderTools() {
    const doc = st.callView?.doc;
    const btn = $('share');
    btn.hidden = Boolean(st.follow) || doc?.role !== 'owner' || !st.plan || st.plan.following;
    const trouble = hostTrouble();
    btn.classList.toggle('has-trouble', Boolean(trouble));
    btn.title = trouble || 'Share this call’s notes, comments and live workspace';
    if (trouble && !st.troubleSaid.has(trouble)) {
      st.troubleSaid.add(trouble); // once each: the Share button keeps showing it
      toast(trouble);
    }
    if ($('shareDialog').open) paintShareWords();
    const ownCallOn = !st.follow && ['live', 'paused'].includes(st.callView?.state);
    $('follow').hidden = Boolean(st.follow) || ownCallOn;
  }

  function googleSummary() {
    const g = st.google;
    if (!g) return null;
    return g.ok ? { ok: true, canFollow: g.canFollow, followWhy: g.followWhy } : { ok: false, error: g.error };
  }

  function renderBanner() {
    const el = $('followBanner');
    el.hidden = !st.follow;
    document.body.classList.toggle('is-following', Boolean(st.follow));
    if (!st.follow) return;
    const b = followBanner({ follow: st.follow, state: st.ls, google: googleSummary() });
    $('followWho').textContent = b.who;
    $('followTitle').textContent = b.title;
    const note = $('followState');
    if (note.textContent !== b.note) note.textContent = b.note;
    note.hidden = !b.note;
    note.dataset.kind = b.kind;
    $('followOpenDoc').hidden = !notesUrl();
  }

  /** What the call column says while there is no call to show. */
  function noCall() {
    if (st.follow) {
      const b = followBanner({ follow: st.follow, state: st.ls, google: googleSummary() });
      if (b.kind === 'error') {
        const missing = st.ls?.status === 'missing'; // its comments and team notes still work
        return h('div', { class: 'call-empty' }, h('h3', {}, missing ? 'This call can’t be followed live' : 'Can’t follow this call'), h('p', {}, b.note));
      }
      const waiting = /^Waiting/.test(b.note);
      return h('div', { class: 'call-empty' },
        h('h3', {}, waiting ? b.note : 'Connecting to the shared call…'),
        h('p', {}, waiting ? 'Its AI notes, transcript and map appear here as soon as the host’s Smile & Wave shares them.' : 'Its AI notes, transcript and map appear here in a moment.'));
    }
    if (document.documentElement.classList.contains('saw-meet-side')) {
      // In Meet the call is found for you (meet-addon.js); a link is the way round.
      return h('div', { class: 'call-empty' },
        h('h3', {}, 'Your call opens here'),
        h('p', {}, 'Sign in with Google and the call Smile & Wave is listening to, yours or one shared with you, opens by itself.'),
        h('button', { type: 'button', class: 'btn btn-secondary btn-small', 'data-follow': '' }, 'Open by link'));
    }
    if (globalThis.sawWeb) {
      // The browser join page only follows other people's calls.
      return h('div', { class: 'call-empty' },
        h('h3', {}, 'No call to follow yet'),
        h('p', {}, 'Open the join link the host sent you, or paste the link to the call’s Google Doc.'),
        h('button', { type: 'button', class: 'btn btn-secondary btn-small', 'data-follow': '' }, 'Follow a shared call'));
    }
    return h('div', { class: 'call-empty' },
      h('h3', {}, 'No call yet'),
      h('p', {}, 'Start Smile & Wave on a call. Its AI notes and transcript appear here, next to the map, as people talk.'),
      h('p', { class: 'call-empty-or' }, 'Or watch someone else’s call as it happens:'),
      h('button', { type: 'button', class: 'btn btn-secondary btn-small', 'data-follow': '' }, 'Follow a shared call'));
  }

  // What noCall() draws depends on: only this (the banner's "for n minutes" isn't).
  function noCallKey() {
    if (!st.follow) return 'own';
    const b = followBanner({ follow: st.follow, state: st.ls, google: googleSummary() });
    const error = b.kind === 'error';
    return JSON.stringify([error, error || /^Waiting/.test(b.note) ? b.note : '', st.ls?.status === 'missing']);
  }

  // ---------- drawing ----------

  function renderAll() {
    st.raf = 0;
    renderPresence();
    renderTools();
    renderBanner();
    renderTeamNotes();
    renderSide();
    const tabs = ['comments'];
    const key = noCallKey();
    if (key !== st.noCallSig) {
      st.noCallSig = key;
      tabs.push('notes', 'transcript');
    }
    refreshCall(tabs);
  }

  function schedule() {
    if (!st.raf) st.raf = requestAnimationFrame(renderAll);
  }

  // ---------- comment actions ----------

  async function act(key, fn) {
    if (!st.link || st.busy.has(key)) return false;
    st.busy.add(key);
    st.errs.delete(key);
    renderAll();
    let ok = false;
    try {
      await fn(st.link);
      ok = true;
    } catch (e) {
      st.errs.set(key, errorText(e));
    } finally {
      st.busy.delete(key);
      renderAll();
    }
    return ok;
  }

  // Back to the field the person was typing in: it was disabled while it sent, which dropped focus.
  function refocus(ta, wasIn) {
    const a = document.activeElement;
    if (wasIn && ta?.isConnected && !ta.disabled && (!a || a === document.body)) ta.focus({ preventScroll: true });
  }

  async function sendComment(where) {
    const c = where === 'side' ? side.c : tab.c;
    const text = c.ta.value.trim();
    const target = where === 'side' ? st.target : null;
    if (!text) return;
    const wasIn = c.el.contains(document.activeElement);
    const ok = await act(where, (link) => link.comment({ text, ...(target ? { target } : {}) }));
    if (ok) {
      c.ta.value = '';
      if (target) st.drafts.delete(`${target.type}|${target.name}`);
      renderAll();
    }
    refocus(c.ta, wasIn);
  }

  async function sendReply(el) {
    const id = el.dataset.id;
    const ta = el.querySelector('.c-reply-text');
    const text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    const wasIn = el.contains(document.activeElement);
    if (await act(id, (link) => link.reply(id, text))) ta.value = '';
    refocus(ta, wasIn);
  }

  function wireComposer(c, where) {
    c.ta.addEventListener('input', () => { c.send.disabled = c.ta.disabled || !c.ta.value.trim(); });
    c.ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendComment(where); }
    });
    c.send.addEventListener('click', () => sendComment(where));
  }

  function wireThreads(root) {
    root.addEventListener('click', (e) => {
      const t = e.target instanceof Element ? e.target : null;
      const thread = t?.closest('.comment-thread');
      const pick = t?.closest('[data-select]');
      if (pick) { selectElement(pick.dataset.select); return; }
      if (!thread) return;
      const id = thread.dataset.id;
      if (t.closest('[data-resolve]')) act(id, (link) => link.resolve(id));
      else if (t.closest('[data-reopen]')) act(id, (link) => link.resolve(id, { reopen: true }));
      else if (t.closest('[data-reply-send]')) sendReply(thread);
    });
    root.addEventListener('keydown', (e) => {
      const ta = e.target instanceof Element ? e.target.closest('.c-reply-text') : null;
      if (!ta) return;
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendReply(ta.closest('.comment-thread')); }
      if (e.key === 'Escape' && !ta.value) ta.blur();
    });
  }
  wireThreads(side.el);
  wireComposer(side.c, 'side');
  side.el.addEventListener('click', (e) => {
    const b = e.target instanceof Element && e.target.closest('[data-settings]');
    if (b) openSettings(b.dataset.settings);
  });

  // Relative times ("4 min ago") move on by themselves.
  function tickTimes() {
    const now = Date.now();
    if (st.follow) renderBanner(); // "nothing new from the host for n minutes" grows
    for (const el of document.querySelectorAll('time.c-time[data-at]')) {
      const text = relTime(Number(el.dataset.at), now);
      if (el.textContent !== text) el.textContent = text;
    }
  }

  // ---------- Share ----------

  const share = { rows: [], busy: false, joinBase: DEFAULT_JOIN_BASE_URL };

  function shareIds() {
    return { notesId: st.plan?.notesId || '', workspaceId: st.ls?.workspace?.id || st.plan?.workspaceId || '' };
  }

  // Can the people this call is shared with follow it live (does it have a workspace doc)?
  const followable = () => Boolean(shareIds().workspaceId);

  // "Join in the browser": only for a call people can follow (it has a workspace doc).
  const joinUrl = () => (followable() ? joinLink(shareIds().notesId, share.joinBase) : '');

  async function loadJoinBase() {
    try {
      share.joinBase = (await loadSettings()).joinBaseUrl || DEFAULT_JOIN_BASE_URL;
    } catch {
      share.joinBase = DEFAULT_JOIN_BASE_URL; // no settings here (the browser join page)
    }
  }

  function shareStatus(text, error = false) {
    const el = $('shareStatus');
    el.textContent = text;
    el.classList.toggle('is-error', error);
  }

  function paintShareList() {
    $('shareList').replaceChildren(...share.rows.map((r) => h('li', { class: 'share-row', 'data-perm': r.id },
      avatar(r.who),
      h('div', { class: 'share-who' },
        h('span', { class: 'share-name' }, r.who),
        r.email ? h('span', { class: 'share-email' }, r.email) : null),
      h('span', { class: 'share-role' }, r.roleLabel),
      r.removable ? h('button', { type: 'button', class: 'icon-btn share-remove', 'data-unshare': r.id, title: `Stop sharing with ${r.who}`, 'aria-label': `Stop sharing with ${r.who}`, disabled: share.busy },
        s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('path', { d: 'M6 6l12 12M18 6 6 18' }))) : null)));
  }

  async function loadShares() {
    const g = st.google;
    if (!g?.ok || !st.plan) return;
    try {
      share.rows = shareRows(await workspaceShares(g.client, st.plan.notesId, shareIds().workspaceId));
      paintShareList();
    } catch (e) {
      shareStatus(errorText(e), true);
    }
  }

  // What the dialog promises (following or the doc only), and the host's trouble: these change with the call.
  function paintShareWords() {
    const copy = shareCopy(followable());
    if ($('shareLede').textContent !== copy.lede) $('shareLede').textContent = copy.lede;
    if ($('shareHint').textContent !== copy.hint) $('shareHint').textContent = copy.hint;
    const trouble = hostTrouble();
    if ($('shareTrouble').textContent !== trouble) $('shareTrouble').textContent = trouble;
    $('shareTrouble').hidden = !trouble;
  }

  function paintShareDialog() {
    const g = st.google;
    const ready = Boolean(g?.ok);
    paintShareWords();
    $('shareBody').hidden = !ready;
    const msg = $('shareConnect');
    msg.hidden = ready;
    if (!ready) {
      fill(msg,
        h('p', {}, !g ? 'Checking your Google account…' : g.error),
        g && g.notConnected ? h('button', { type: 'button', class: 'btn btn-secondary btn-small', 'data-settings': 'notes' }, 'Open settings') : null);
    }
    $('copyLink').disabled = !notesUrl();
    $('shareSend').disabled = share.busy;
    const join = joinUrl();
    const joinRow = $('shareJoin');
    if (joinRow) {
      joinRow.hidden = !join;
      if ($('shareJoinUrl').textContent !== join) $('shareJoinUrl').textContent = join;
    }
  }

  // While a change is on its way, nothing else in the dialog can be sent.
  function paintShare() {
    paintShareList();
    paintShareDialog();
  }

  async function openShare() {
    shareStatus('');
    share.rows = [];
    paintShareList();
    paintShareDialog();
    $('shareDialog').showModal();
    if (st.google && !st.google.ok) st.google = null; // ask again: they may have connected since
    await loadJoinBase();
    await ensureGoogle();
    syncLink();
    paintShareDialog();
    if (st.google?.ok) {
      $('shareEmail').focus();
      await loadShares();
    }
  }

  async function sendShare() {
    const g = st.google;
    const email = $('shareEmail').value.trim();
    if (!g?.ok || share.busy) return;
    if (!isEmail(email)) { shareStatus('Enter an email address.', true); $('shareEmail').focus(); return; }
    const role = $('shareRole').value;
    const notify = $('shareNotify').checked;
    share.busy = true;
    paintShare();
    shareStatus('Sharing…');
    try {
      await shareWorkspace(g.client, shareIds(), { email, role, notify, message: notify ? shareMessage(g.me.name, { follow: followable(), join: joinUrl() }) : '' });
      $('shareEmail').value = '';
      $('shareEmail').focus(); // ready for the next person
      shareStatus(`Shared with ${email} (${(ROLES[role] || role).toLowerCase()}).`);
      await loadShares();
    } catch (e) {
      shareStatus(errorText(e), true);
    } finally {
      share.busy = false;
      paintShare();
    }
  }

  async function removeShare(id) {
    const g = st.google;
    const row = share.rows.find((r) => r.id === id);
    if (!g?.ok || !row || share.busy) return;
    share.busy = true;
    paintShare();
    shareStatus(`Removing ${row.who}…`);
    try {
      await unshareWorkspace(g.client, shareIds(), id);
      shareStatus(`${row.who} no longer has access.`);
      await loadShares();
    } catch (e) {
      shareStatus(errorText(e), true);
    } finally {
      share.busy = false;
      paintShare();
    }
  }

  async function copyLink() {
    const url = notesUrl();
    if (url) await copyText(url, 'Link copied. Send it to the people you shared the call with.');
  }

  async function copyJoin() {
    const url = joinUrl();
    if (url) await copyText(url, 'Join link copied. Anyone you shared the call with can open it in a browser.');
  }

  async function copyText(url, done) {
    let ok = false;
    try {
      await navigator.clipboard.writeText(url);
      ok = true;
    } catch {
      const ta = h('textarea', { class: 'visually-hidden', readonly: true });
      ta.value = url;
      $('shareDialog').append(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
    }
    shareStatus(ok ? done : `Copy this link: ${url}`, !ok);
  }

  // ---------- Follow ----------

  function paintFollowDialog() {
    const g = st.google;
    const ready = Boolean(g?.ok && g.canFollow);
    $('followForm').hidden = !ready;
    $('followLede').hidden = Boolean(g?.ok && !g.canFollow); // it would offer what can't be done here
    const why = $('followWhy');
    why.hidden = ready;
    if (!ready) {
      let text = 'Checking your Google account…';
      if (g && !g.ok) text = g.error;
      else if (g && !g.canFollow) text = g.followWhy;
      const fix = g?.ok && !g.canFollow && g.followFix;
      fill(why, h('p', {}, text),
        g && !g.ok && g.notConnected ? h('button', { type: 'button', class: 'btn btn-secondary btn-small', 'data-settings': 'notes' }, 'Open settings') : null,
        fix ? h('button', { type: 'button', class: 'btn btn-primary btn-small', 'data-follow-fix': '' }, fix.label) : null);
    }
  }

  async function openFollow() {
    $('followError').textContent = '';
    if (st.google && !st.google.ok) st.google = null; // ask again: they may have connected since
    paintFollowDialog();
    $('followDialog').showModal();
    await ensureGoogle();
    paintFollowDialog();
    if (!$('followForm').hidden) $('followLink').focus();
  }

  async function goFollow() {
    const r = parseFollowLink($('followLink').value);
    if (r.error) {
      $('followError').textContent = r.error;
      $('followLink').focus();
      return;
    }
    $('followDialog').close();
    $('followLink').value = '';
    await startFollowing(r.link);
    // The Follow button that had focus is gone: the banner saying what is followed takes it.
    renderBanner();
    const a = document.activeElement;
    if (!$('followBanner').hidden && (!a || a === document.body)) $('followBanner').focus({ preventScroll: true });
  }

  // ---------- events ----------

  function install() {
    const role = $('shareRole');
    role.replaceChildren(...Object.entries(ROLES).map(([value, text]) => h('option', { value }, text)));
    role.value = 'writer';
    $('share').addEventListener('click', openShare);
    $('shareSend').addEventListener('click', sendShare);
    $('shareEmail').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendShare(); } });
    $('shareList').addEventListener('click', (e) => {
      const b = e.target instanceof Element && e.target.closest('[data-unshare]');
      if (b) removeShare(b.dataset.unshare);
    });
    $('copyLink').addEventListener('click', copyLink);
    $('copyJoin')?.addEventListener('click', copyJoin);
    $('follow').addEventListener('click', openFollow);
    $('followGo').addEventListener('click', goFollow);
    $('followLink').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); goFollow(); } });
    $('stopFollowing').addEventListener('click', stopFollowing);
    $('followOpenDoc').addEventListener('click', () => openDocsUrl(notesUrl()));
    for (const d of [$('shareDialog'), $('followDialog')]) {
      d.addEventListener('click', (e) => {
        const t = e.target instanceof Element ? e.target : null;
        if (t === d || t?.closest('[data-close]')) d.close(); // the backdrop, or Close
        const b = t?.closest('[data-settings]');
        if (b) openSettings(b.dataset.settings);
        if (t?.closest('[data-follow-fix]') && st.google?.followFix) {
          d.close();
          Promise.resolve(st.google.followFix.run()).catch(() => {});
        }
      });
    }
    // "Follow a shared call" in the call column's empty state.
    document.addEventListener('click', (e) => {
      if (e.target instanceof Element && e.target.closest('[data-follow]')) openFollow();
    });
    document.addEventListener('visibilitychange', () => {
      st.link?.setVisible?.(!document.hidden);
      if (!document.hidden) retryGoogle();
    });
    window.addEventListener('focus', retryGoogle);
    // Closing the page: what was typed in Team notes goes out with it, and the
    // others see this person leave. A browser tab first asks whether to leave
    // while a save is still on its way; the desktop app has no such question
    // (Electron would quietly keep the window open), so it only sends.
    window.addEventListener('beforeunload', (e) => {
      const link = st.link;
      if (!link?.unsaved?.() || globalThis.sawApp) return;
      link.flushNotes?.({ urgent: true })?.catch?.(() => {});
      e.preventDefault();
      e.returnValue = '';
    });
    window.addEventListener('pagehide', () => {
      const link = st.link;
      if (!link) return;
      try {
        if (link.leave) link.leave();
        else { link.flushNotes?.(); link.stop?.(); }
      } catch { /* the page is going */ }
    });
    // Back from the browser's back/forward cache: the link said goodbye as the page went, so make it again.
    window.addEventListener('pageshow', (e) => {
      if (!e.persisted || !st.link) return;
      st.link = null;
      st.planKey = '';
      syncLink();
    });
    setInterval(tickTimes, 30000);
  }

  /** Read which call to show, listen for changes, and show it. */
  async function start() {
    let v = null;
    try { v = (await localArea()?.get(FOLLOW_KEY))?.[FOLLOW_KEY]; } catch { /* nothing followed */ }
    st.follow = followOf(v);
    globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
      if (area !== 'local' || !changes[FOLLOW_KEY]) return;
      const next = followOf(changes[FOLLOW_KEY].newValue);
      if ((next?.link || '') !== (st.follow?.link || '')) setFollow(next);
    });
    syncLink(); // Google may take a moment; the map and the call don't wait for it
    await switchSource();
  }

  return {
    install,
    start,
    commentsTab,
    sideNode: side.el,
    showTarget,
    teamNotesNode: () => tn.el,
    noCall,
    noCallKey,
    /** This device's call changed (the local source only). */
    setCallView(view) {
      st.callView = view && typeof view === 'object' ? view : null;
      syncLink();
      schedule();
    },
    /** The map changed: comments' element links may have come or gone. */
    mapChanged: schedule,
    get following() { return Boolean(st.follow); },
    ask,
  };
}
