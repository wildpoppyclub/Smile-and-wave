// The file picker's window (grant.html): the join page and the Meet add-on ask
// only for per-file access (drive.file), so a call's Google Docs are handed
// over here, in Google's file picker, the first time they are opened. It runs
// in a window of its own because the picker needs more room than Meet's side
// panel has.
//
// The page that opened it (web-shim.js) is asked for what to show:
//   → opener  { type: 'saw-grant-ready' }
//   ← opener  { type: 'saw-grant-start', doc, token, appId, key }
//   → opener  { type: 'saw-grant-done', picked: [doc ids] }   then it closes
// Both are the same origin; nothing is stored here.
//
// It shows the call's doc (setFileIds: nothing else of the person's Drive). A
// call notes doc points at its workspace doc (a named range): once the notes
// doc is picked, the workspace doc is asked for straight after, in the same
// window, so following needs one trip here.
//
// Test seam: globalThis.__sawGrantTest = { picker(o) → Promise<{ picked: [ids] }> }
// stands in for Google's picker; test/web/run-web.mjs routes the script URL instead.

import { WORKSPACE_LINK } from '../lib/workspace-share.js';

const PICKER_JS = 'https://apis.google.com/js/api.js';
const DOCS_API = 'https://docs.googleapis.com/v1/documents/';
const $ = (id) => document.getElementById(id);
const say = (text) => { $('grantSay').textContent = text; };
const opener = window.opener;

function send(m) {
  try { opener?.postMessage(m, location.origin); } catch { /* the page is gone */ }
}

let loading = null;
function loadPicker() {
  loading ||= new Promise((resolve, reject) => {
    const ready = () => globalThis.gapi.load('picker', { callback: () => resolve(globalThis.google.picker), onerror: () => reject(new Error('Google’s file picker didn’t load.')) });
    if (globalThis.gapi?.load) { ready(); return; }
    const el = document.createElement('script');
    el.src = PICKER_JS;
    el.async = true;
    el.addEventListener('load', () => (globalThis.gapi?.load ? ready() : reject(new Error('Google’s file picker didn’t load.'))));
    el.addEventListener('error', () => reject(new Error('Couldn’t reach Google’s file picker. Check your connection, then try again.')));
    document.head.append(el);
  });
  return loading;
}

/** Show the picker with just these docs; the ids the person picked ([] if they cancelled). */
async function pick({ ids, title, token, appId, key }) {
  if (globalThis.__sawGrantTest?.picker) return (await globalThis.__sawGrantTest.picker({ ids, title, appId })).picked || [];
  const picker = await loadPicker();
  return new Promise((resolve) => {
    const view = new picker.DocsView(picker.ViewId.DOCUMENTS).setFileIds(ids.join(',')).setMode(picker.DocsViewMode.LIST);
    const b = new picker.PickerBuilder()
      .addView(view)
      .enableFeature(picker.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(token)
      .setTitle(title)
      .setSize(Math.max(566, window.innerWidth - 24), Math.max(350, window.innerHeight - 24))
      .setCallback((data) => {
        const action = data?.[picker.Response.ACTION];
        if (action === picker.Action.PICKED) resolve((data[picker.Response.DOCUMENTS] || []).map((d) => String(d[picker.Document.ID] || '')).filter(Boolean));
        else if (action === picker.Action.CANCEL) resolve([]);
      });
    if (appId) b.setAppId(appId);
    if (key) b.setDeveloperKey(key);
    b.build().setVisible(true);
  });
}

/** The workspace doc a call notes doc points at, or '' (it may not have one). */
async function workspaceOf(doc, token) {
  try {
    const res = await fetch(`${DOCS_API}${encodeURIComponent(doc)}?fields=namedRanges`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return '';
    const names = Object.keys((await res.json())?.namedRanges || {});
    return names.find((n) => n.startsWith(WORKSPACE_LINK) && n.length > WORKSPACE_LINK.length)?.slice(WORKSPACE_LINK.length) || '';
  } catch {
    return '';
  }
}

async function run({ doc, token, appId, key }) {
  try {
    say('Select the call’s doc, then press Select.');
    const picked = await pick({ ids: [doc], title: 'Choose the call’s Google Doc', token, appId, key });
    if (picked.includes(doc)) {
      const ws = await workspaceOf(doc, token);
      if (ws && ws !== doc) {
        say('One more: the call’s workspace doc, which carries its live map.');
        picked.push(...(await pick({ ids: [ws], title: 'And the call’s workspace doc', token, appId, key })));
      }
    }
    send({ type: 'saw-grant-done', picked });
    window.close();
  } catch (e) {
    say(String(e?.message || e));
    send({ type: 'saw-grant-done', picked: [] });
  }
}

window.addEventListener('message', (e) => {
  if (e.origin !== location.origin || e.source !== opener) return;
  if (e.data?.type === 'saw-grant-start') run(e.data);
});

if (!opener) say('Open this from Smile & Wave: it hands a call’s Google Doc over to it.');
else send({ type: 'saw-grant-ready' });
