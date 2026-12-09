// The desktop app's main window, checked as text (no Electron, so it runs everywhere): the rows
// whose switch must not be turned off by a stray click, and that the page, its script, the preload
// and the main process still name the same things. A missing id or preload call would stop the
// main window's script half way through its start.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_ASKED } from '../../app/listen-accounts.js';

const read = (file) => readFileSync(new URL(`../../app/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const html = read('renderer/index.html');
const script = read('renderer/app.js');
const css = read('renderer/app.css');
const preload = read('preload.cjs');
const main = read('main.js');

/** The body of a top-level function in app.js (up to its closing brace at the start of a line). */
function body(name) {
  const m = new RegExp(`\\n(?:async )?function ${name}\\([^)]*\\) \\{\\n([\\s\\S]*?)\\n\\}\\n`).exec(script);
  assert.ok(m, `function ${name} in app.js`);
  return m[1];
}

/** The declarations of a rule in app.css, by its exact selector. */
function rule(selector) {
  const found = css.split('\n').filter((line) => line.startsWith(`${selector} {`));
  assert.equal(found.length, 1, `one "${selector}" rule in app.css`);
  return found[0];
}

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

test('a Start listening link starts or resumes a call only when it may, and the window shows what it did', () => {
  const take = body('takeListen');
  assert.match(script, /\nasync function takeListen\(\{ trusted = false, dropped = false, answered = false, unasked = '' \}\) \{\n/);
  // The answer to the Share question can come long after its link: with no call on, it starts nothing.
  const waited = take.indexOf('while (busy) await sleep(100);');
  const late = take.indexOf('if (answered === true && !pipeline) return;');
  assert.ok(waited > 0 && late > waited && late < take.indexOf('linkBlocked(') && late < take.indexOf('start({ fromLink: true })'), 'after the wait for a start on its way, before anything is refused or started');
  // A paused call is resumed by a link from an account of yours, and by nothing else (any page's link, the answer to the question).
  assert.equal(take.split('pipeline.resume()').length - 1, 1, 'one place resumes');
  assert.match(take, /\n\s*if \(trusted === true && answered !== true\) \{\n\s*pipeline\.resume\(\);\n\s*said\.push\('Listening again: a Start listening link resumed this call\.'\);\n\s*\} else \{\n\s*said\.push\(answered === true \? 'This call is paused: press Resume to go on\.' : 'A Start listening link came in while the call is paused: press Resume to go on\.'\);/);
  // Why the link's account was not asked about: a word from main.js, said without the address, and said for longer.
  const unasked = /\nconst UNASKED = \{\n {2}open: "([^"]+)",\n {2}many: "([^"]+)",\n\};\n/.exec(script);
  assert.ok(unasked, 'the two reasons main.js gives');
  for (const words of unasked.slice(1)) {
    assert.match(words, /^Smile & Wave did not ask about this link's account: /);
    assert.match(words, /then press Start listening in Meet again\.$/);
    assert.doesNotMatch(words, /@|\$\{|—/, 'no address, nothing filled in, no em dash');
  }
  assert.match(unasked[1], /another question is open\. Answer that one first \(Share only if that account is yours\)/);
  assert.match(unasked[2], /five other accounts since it was opened\. Quit Smile & Wave and reopen it/);
  assert.equal(MAX_ASKED, 5, 'the sentence names the number main.js stops at');
  assert.match(take, /const notAsked = Object\.hasOwn\(UNASKED, unasked\) \? UNASKED\[unasked\] : '';\n\s*if \(notAsked\) said\.push\(notAsked\);/);
  assert.match(take, /showNotice\(said\.join\(' '\), notAsked \? 60000 : 20000\);/);
  // Setup open over the window steps aside before the link says or refuses anything.
  const uncover = body('uncoverForLink');
  assert.match(uncover, /^ {2}if \(!wz\.open \|\| !keyReady\(\) \|\| !cableLabel\) return;\n {2}wz\.open = false;\n {2}render\(\);$/, 'only with a key and a cable, and never saved as closed');
  for (const said of ['showError(`Not started from the link: ${blocked}`);', 'if (turnedOn) showNotice(`A Start listening link turned on ${turnedOn}.`, 20000);', "showNotice(said.join(' '), notAsked ? 60000 : 20000);"]) {
    const at = take.indexOf(said);
    assert.ok(at > 0, said);
    const before = take.slice(0, at).split('\n').slice(-4).join('\n'); // the three lines above it
    assert.match(before, /(^|\n)\s*uncoverForLink\(\);\n/, `setup steps aside just before: ${said}`);
  }
  assert.equal(take.split('uncoverForLink();').length - 1, 3);
});

test('the Google Meet add-on row says when calls are not shared, and who Google refused', () => {
  const row = body('renderMeet');
  // What keeps a call from being shared: Google, live notes (no doc) or following (no workspace doc).
  // While a call is on, the row speaks of that call: following off is not said against a call that has
  // its workspace doc, and a call with none that isn't getting one (Google could not make it) is not shared.
  assert.match(row, /let off = '';\n\s*if \(!google\.connected\) off = 'Not shared while Google is not connected:';\n\s*else if \(!prefs\.liveNotes\) off = 'Not shared while live notes are off:';\n\s*else if \(settings\?\.liveNotesWorkspace === false && !\(session && docState\?\.workspaceId\)\) off = 'Not shared while following is off in Settings:';\n\s*else if \(session && docState\?\.documentId && !docState\.workspaceId && !docState\.makingWorkspace\) off = "This call isn't shared: press Start listening in Meet to share it with:";\n\s*const refused = meetRefused\(\);/);
  // Drawn again when any of them changes, or when Google refuses an account the call that is on.
  assert.match(row, /const refused = meetRefused\(\);\n\s*const drawn = JSON\.stringify\(\[off, meetAccounts, \[\.\.\.refused\]\]\);/);
  assert.match(row, /if \(n\) text = off \|\| "Each call's docs are also shared with:";/);
  assert.match(row, /\$\('connMeet'\)\.className = `row conn \$\{n && !off && !refused\.size \? 'ok' : ''\}`;/, 'green only when calls really go to everyone listed');
  assert.match(row, /why\.textContent = message \? `Couldn't share this call with it: \$\{message\}` : "Couldn't share this call with it\.";/);
  assert.match(body('meetRefused'), /if \(!session \|\| !d\?\.documentId \|\| meetShared\.key !== `\$\{d\.documentId\} \$\{d\.workspaceId\}`\) return new Map\(\);/, 'only for the call that is on');
  assert.match(body('meetRefused'), /\n\s*return new Map\(\[\.\.\.meetShared\.failed\]\.filter\(\(\[account\]\) => meetAccounts\.includes\(account\)\)\);$/, 'and only for accounts still on the list: Stop sharing for the one refused lets the row go green');
  // A refusal is said where it is seen: the window comes forward, as when the workspace doc fails.
  const run = body('shareRun');
  assert.match(run, /s\.failed\.set\(account, String\(e\?\.message \|\| ''\)\);\n\s*showNotice\(`Couldn't share this call with \$\{account\}, so Google Meet can't open it as that account: \$\{e\.message\}`, 20000\);\n\s*sawApp\.show\(\);/);
  assert.match(run, /\n {2}render\(\);$/, 'and the row is drawn again after each run');
});

test('following turned on during a call gives that call its workspace doc, and the row is drawn at once', () => {
  // The storage listener: following from off to on (the Settings window writes it) during a call whose doc
  // has no workspace doc. ensureWorkspace looks at the call and its doc itself.
  const from = script.indexOf('chrome.storage.onChanged.addListener');
  const listener = script.slice(from, script.indexOf('\n  });\n', from));
  assert.match(listener, /\n\s*const wasFollowing = settings\?\.liveNotesWorkspace !== false;\n\s*settings = normalizeSettings\(changes\.settings\.newValue\);\n\s*pipeline\?\.updateSettings\(settings\);\n(?:\s*\/\/.*\n)*\s*if \(!wasFollowing && settings\.liveNotesWorkspace !== false\) ensureWorkspace\(\);\n/);
  // Being made is drawn at once: the row stops saying to press Start listening.
  assert.match(body('ensureWorkspace'), /if \(!client \|\| !run \|\| !d\?\.documentId \|\| d\.workspaceId \|\| d\.makingWorkspace\) return;\n\s*docState = \{ \.\.\.d, makingWorkspace: true \};\n\s*render\(\);/);
});

test('a share Google never answers counts as refused, so the shares after it still go', () => {
  // Google's client has no timeout, and shares go one run at a time: each account's share is bounded.
  const run = body('shareRun');
  assert.match(run, /\n\s*await Promise\.race\(\[\n\s*shareWithAccount\(client, \{ notesId: d\.documentId, workspaceId: d\.workspaceId \}, account\),\n\s*sleep\(60000\)\.then\(\(\) => \{ throw new Error\('Google did not answer in time\.'\); \}\),\n\s*\]\);\n\s*s\.done\.add\(account\);\n/);
  assert.equal(run.split('shareWithAccount(').length - 1, 1, 'no share outside the bound');
  assert.equal(script.split('\nconst sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));\n').length - 1, 1, "the module's own timer");
  // Said as a refusal is (under the account, in a notice, the window forward); a new link tries it again.
  assert.match(run, /\} catch \(e\) \{\n(?:\s*\/\/.*\n)*\s*s\.failed\.set\(account, String\(e\?\.message \|\| ''\)\);/);
  assert.match(body('openInMeet'), /\n\s*await shareWithMeet\(\{ again: true \}\);\n/);
});

test('the docs of a call are shared one run at a time', () => {
  // Two runs at once would write permissions to one doc together, and Drive keeps only the last.
  assert.match(body('shareWithMeet'), /^ {2}shareChain = shareChain\.then\(\(\) => shareRun\(o\)\)\.catch\(/);
  assert.match(script, /\nlet shareChain = Promise\.resolve\(\);/);
  assert.doesNotMatch(script, /\bbusy: new Set\(\)|\bs\.busy\b/, 'no accounts marked busy: nothing runs beside another run');
  assert.equal(script.split('shareRun(').length - 1, 2, 'shareRun is only ever run through the chain');
});

test('a call still finishing its map does not speak for the next call', () => {
  // One stored live state: once a later call's map is the one shown, the earlier one's last words are dropped.
  assert.match(body('startMap'), /store: \{ \.\.\.mapStore, live: \(state\) => \{ if \(!mapShown \|\| mapShown === m\) mapStore\.live\(state\); \} \},/);
  assert.equal(script.split('store: mapStore').length - 1, 0);
});

test('the accounts your calls are shared with are never cut short', () => {
  const span = rule('.meet-accounts span');
  assert.match(span, /white-space: normal;/);
  assert.match(span, /overflow-wrap: anywhere;/);
  assert.doesNotMatch(span, /ellipsis|nowrap|overflow: hidden/, 'the end of an address says whose it is');
  assert.match(rule('.meet-accounts li'), /align-items: baseline;/, 'Stop sharing stays by the first line of a long address');
  assert.match(rule('.meet-accounts .meet-refused'), /flex-basis: 100%;/, 'a refusal goes on a line of its own');
  // The row's own line says in full whether calls are shared (and what to turn on), at 360 px too.
  assert.match(rule('#connMeetState'), /white-space: normal;/);
});
