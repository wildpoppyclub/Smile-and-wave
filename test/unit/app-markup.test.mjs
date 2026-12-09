// The desktop app's main window, checked as text (no Electron, so it runs everywhere): the rows
// whose switch must not be turned off by a stray click, and that the page, its script, the preload
// and the main process still name the same things. A missing id or preload call would stop the
// main window's script half way through its start.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (file) => readFileSync(new URL(`../../app/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const html = read('renderer/index.html');
const script = read('renderer/app.js');
const preload = read('preload.cjs');
const main = read('main.js');

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

/** Every element of the page: its tag, attributes, the elements around it and the ones inside it. */
function elementsOf(page) {
  const all = [];
  const open = [];
  const text = page.replace(/<!--[\s\S]*?-->/g, '').replace(/<!doctype[^>]*>/i, '');
  const tags = /<(\/?)([a-zA-Z][\w-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/g;
  for (let m; (m = tags.exec(text));) {
    const tag = m[2].toLowerCase();
    if (m[1]) {
      assert.equal(open.at(-1)?.tag, tag, `</${tag}> closes <${open.at(-1)?.tag}>`);
      const el = open.pop();
      // The words inside it, up to its own closing tag.
      el.words = text.slice(el.from, m.index).replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    const el = { tag, attrs, parents: [...open], inside: [], from: tags.lastIndex, words: '' };
    for (const p of open) p.inside.push(el);
    all.push(el);
    if (!VOID.has(tag) && !/\/\s*$/.test(m[3])) open.push(el);
  }
  assert.deepEqual(open.map((e) => e.tag), [], 'every element is closed');
  return all;
}

const page = elementsOf(html);
const withId = page.filter((e) => e.attrs.id);
const byId = (id) => {
  const found = withId.filter((e) => e.attrs.id === id);
  assert.equal(found.length, 1, `one element with id="${id}"`);
  return found[0];
};
const CLICKABLE = (e) => ['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(e.tag) || 'tabindex' in e.attrs || 'onclick' in e.attrs || ['button', 'link', 'tab', 'switch', 'checkbox'].includes(e.attrs.role);

test('ids in the main window are not used twice', () => {
  const seen = new Set();
  for (const e of withId) {
    assert.equal(seen.has(e.attrs.id), false, `id="${e.attrs.id}" is used twice`);
    seen.add(e.attrs.id);
  }
  assert.ok(seen.size > 100, 'the page was read');
});

test('only the switch turns the map, or live notes, on or off', () => {
  for (const [id, row] of [['mapOn', 'mapRow'], ['liveNotes', 'notesRow']]) {
    const sw = byId(id);
    assert.equal(sw.tag, 'input');
    assert.equal(sw.attrs.type, 'checkbox');
    assert.match(sw.attrs.class, /\bswitch\b/);
    // A <label> round the row makes every click on its words (and the gaps between) a click on the switch.
    assert.deepEqual(sw.parents.filter((p) => p.tag === 'label').map((p) => p.attrs.id || 'label'), [], `#${id} is not inside a <label>`);
    assert.equal(page.some((e) => e.tag === 'label' && e.attrs.for === id), false, `no <label for="${id}"> either`);
    const r = byId(row);
    assert.notEqual(r.tag, 'label');
    assert.ok(sw.parents.includes(r), `#${id} is in #${row}`);
    assert.match(r.attrs.class, /\brow\b/);
  }
  // The line under the map's title is a button of its own (it opens the workspace), not part of the switch.
  const summary = byId('mapSummary');
  assert.equal(summary.tag, 'button');
  assert.equal(summary.attrs.type, 'button');
  assert.ok(summary.parents.includes(byId('mapRow')));
  assert.equal(summary.parents.some((p) => p.tag === 'label'), false);
  assert.equal(byId('mapRow').inside.filter(CLICKABLE).length, 2, 'the map row holds the switch and that button, nothing else to click');
  assert.deepEqual(byId('notesRow').inside.filter(CLICKABLE).map((e) => e.attrs.id), ['liveNotes'], 'the notes row holds only its switch');
});

test('no switch shares a <label> with something else to click', () => {
  const labels = page.filter((e) => e.tag === 'label');
  assert.ok(labels.length >= 4, 'the other rows are still labels');
  for (const label of labels) {
    const clickable = label.inside.filter(CLICKABLE);
    // A button or link inside a label becomes what the label's words click.
    assert.ok(clickable.length <= 1, `a <label> holds ${clickable.map((e) => `<${e.tag}${e.attrs.id ? ` id="${e.attrs.id}"` : ''}>`).join(' and ')}`);
    assert.equal(label.inside.some((e) => e.tag === 'button' || e.tag === 'a'), false, 'no button or link inside a <label>');
  }
});

test('the two switches keep a name for screen readers', () => {
  for (const [id, labelId, words] of [['mapOn', 'mapLabel', 'Map the business as people talk'], ['liveNotes', 'notesLabel', 'Write each call into a Google Doc']]) {
    const sw = byId(id);
    assert.equal(sw.attrs['aria-labelledby'], labelId, `#${id} is named by #${labelId}`);
    const label = byId(labelId);
    assert.equal(label.words, words);
    assert.ok(!CLICKABLE(label), 'the name itself is not something to click');
  }
});

test('every element the script looks up by id is in the page', () => {
  const ids = new Set([...script.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
  assert.ok(ids.size > 80, 'the script was read');
  // Ids put together in the script: the two key screens of setup, and the two "Open workspace" buttons.
  for (const m of script.matchAll(/\$\(`wz\$\{[^}]+\}(\w+)`\)/g)) for (const key of ['Deepgram', 'Claude']) ids.add(`wz${key}${m[1]}`);
  for (const id of ['mapOpen', 'mapOpenAll']) ids.add(id);
  // The ones this change relies on.
  for (const id of ['mapRow', 'mapLabel', 'mapSummary', 'mapOn', 'notesRow', 'notesLabel', 'liveNotes', 'connMeet', 'connMeetState', 'meetAccounts', 'meetAddonBtn', 'noticeBox', 'errorBox', 'statusText']) ids.add(id);
  const have = new Set(withId.map((e) => e.attrs.id));
  const missing = [...ids].filter((id) => !have.has(id));
  assert.deepEqual(missing, [], 'ids the script uses that the page does not have');
});

/** The keys of the object the preload exposes as window.sawApp: { name: true } or { group: Set of names }. */
function exposed() {
  const start = preload.indexOf("contextBridge.exposeInMainWorld('sawApp', {");
  assert.ok(start >= 0);
  const out = {};
  let group = null;
  for (const line of preload.slice(start).split('\n').slice(1)) {
    if (line.startsWith('});')) break;
    const top = /^ {2}(\w+):\s*(.*)$/.exec(line);
    const inner = /^ {4}(\w+):/.exec(line);
    if (top) {
      group = top[2].trim() === '{' ? top[1] : null;
      out[top[1]] = group ? new Set() : true;
    } else if (inner && group) out[group].add(inner[1]);
  }
  return out;
}

test('every desktop call the script makes is one the preload offers', () => {
  const api = exposed();
  assert.equal(api.show, true, 'sawApp.show brings the main window forward');
  assert.deepEqual([...api.meet].sort(), ['accounts', 'forget', 'onChange'], 'the page can read the approved accounts and take one off: nothing adds one');
  const used = [...script.matchAll(/\bsawApp\.(\w+)(?:\.(\w+))?\(/g)];
  assert.ok(used.length > 30, 'the script was read');
  for (const [, a, b] of used) {
    if (b) assert.ok(api[a] instanceof Set && api[a].has(b), `sawApp.${a}.${b}() is not in preload.cjs`);
    else assert.equal(api[a], true, `sawApp.${a}() is not in preload.cjs`);
  }
});

test('every channel the preload uses is answered by the main process', () => {
  const handled = new Set([...main.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1]));
  const sent = new Set([...main.matchAll(/(?:broadcast|\.send)\('([^']+)'/g)].map((m) => m[1]));
  const invoked = [...preload.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((m) => m[1]);
  const heard = [...preload.matchAll(/ipcRenderer\.on\('([^']+)'/g)].map((m) => m[1]);
  assert.ok(invoked.length > 30 && heard.length >= 6);
  assert.deepEqual(invoked.filter((c) => !handled.has(c)), [], 'calls with no ipcMain.handle');
  assert.deepEqual(heard.filter((c) => !sent.has(c)), [], 'events the main process never sends');
  for (const channel of ['app:show', 'meet:accounts', 'meet:forget']) assert.ok(invoked.includes(channel), channel);
  assert.ok(heard.includes('meet:changed'));
  // Only a question the main process raises itself adds an account: no channel does.
  assert.deepEqual([...handled].filter((c) => c.startsWith('meet:')).sort(), ['meet:accounts', 'meet:forget']);
  assert.deepEqual([...new Set(invoked.filter((c) => c.startsWith('meet:')))].sort(), ['meet:accounts', 'meet:forget']);
});

test('the words the main window says about the map and the cable', () => {
  // Said in the branch that stops the map, so the Settings window's switch says it too.
  const off = script.indexOf("'The map is off: this call is no longer mapped. Turn it on again to carry on.'");
  assert.ok(off > 0);
  const branch = script.lastIndexOf('stopMap({ abandon: true });', off);
  assert.ok(branch > 0 && off - branch < 700, 'the notice is in the branch that abandons the map');
  assert.ok(script.lastIndexOf('chrome.storage.onChanged.addListener', off) > 0 && script.lastIndexOf('chrome.storage.onChanged.addListener', off) < branch, 'which is the storage listener');
  // The cable warning says only what is true, and the status line keeps the instruction.
  assert.equal(script.includes('nothing can be rewritten or mapped'), false, 'your own words are still written down and mapped');
  assert.ok(script.includes('No sound from the other side yet, so there is nothing to rewrite.'));
  assert.ok(script.includes("No sound from the other side yet: is the call's speaker ${cableHelp().speaker}?"));
  assert.doesNotMatch([...script.matchAll(/show(?:Notice|Error)\((?:[^;]|\n)*?\);/g)].map((m) => m[0]).join('\n'), /—/, 'no em dashes in what the window says');
});
