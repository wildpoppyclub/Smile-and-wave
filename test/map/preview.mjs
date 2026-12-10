// Preview and check the workspace window (the call's notes and transcript
// beside the enterprise map) without the extension or the app.
//
//   node test/map/preview.mjs [outDir]
//
// Serves extension/ over a local http server, opens map/map.html in Playwright
// Chromium with a chrome.storage stand-in seeded from test/map/sample-map.json,
// a live state and the call in test/map/sample-call.json, screenshots every tab
// in light and dark (1280x860 and 760 wide), then changes the stored map and
// the call and checks the page follows while selection, scroll, the
// transcript's place and organization map positions hold. Section 6 works
// together through a stand-in for Google (test/map/fake-collab.mjs): who is
// here, comments, team notes, Share, and following someone else's call built
// with the real buildSnapshot; 6g is the same at phone width (390 and 360),
// one pane at a time, the call's scope and questions to ask next above the
// map (PHONE_OUT=dir puts its screenshots there). Fails on any console error. Screenshots go to
// screenshots-tmp/map/ (ignored by git) unless outDir is given.

import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { sameWords } from '../../extension/map/call-panel.js';
import { shareMessage } from '../../extension/map/collab-view.js';
import { buildSnapshot } from '../../extension/lib/workspace-share.js';
import { docUrl } from '../../extension/lib/gdocs.js';
import { joinLink } from '../../extension/lib/join-link.js';
import { installFakeCollab } from './fake-collab.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const EXT = path.join(ROOT, 'extension');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'screenshots-tmp', 'map'));
const TABS = ['streams', 'capabilities', 'organization', 'crossmaps', 'boundary'];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

function serve() {
  const server = http.createServer(async (req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(EXT, rel);
    if (!file.startsWith(EXT + path.sep)) { res.writeHead(403).end(); return; }
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-security-policy': "script-src 'self'" });
      res.end(body);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Runs in the page before its own scripts: a chrome.storage with local and
// session areas, get/set and onChanged, and a chrome.tabs.create that records
// what the page asked to open (window.__opened).
function installChromeStub(seed) {
  const data = { local: structuredClone(seed.local), session: structuredClone(seed.session) };
  const listeners = new Set();
  const area = (name) => ({
    async get(keys) {
      const all = data[name];
      if (keys == null) return structuredClone(all);
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const out = {};
      for (const k of list) if (k in all) out[k] = structuredClone(all[k]);
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: data[name][k], newValue: structuredClone(v) };
        data[name][k] = structuredClone(v);
      }
      setTimeout(() => { for (const fn of listeners) fn(structuredClone(changes), name); }, 0);
    },
    async remove(keys) {
      const changes = {};
      for (const k of [].concat(keys)) { changes[k] = { oldValue: data[name][k] }; delete data[name][k]; }
      setTimeout(() => { for (const fn of listeners) fn(changes, name); }, 0);
    },
  });
  window.__opened = [];
  const chrome = {
    runtime: { id: 'preview', getURL: (p) => `chrome-extension://preview/${String(p).replace(/^\//, '')}` },
    tabs: { create: async ({ url } = {}) => { window.__opened.push(url); return { id: window.__opened.length }; } },
    storage: { local: area('local'), session: area('session'), onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) } },
  };
  Object.defineProperty(window, 'chrome', { value: chrome, configurable: true, writable: true });
  window.__store = { data, local: chrome.storage.local, session: chrome.storage.session };
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const sample = JSON.parse(await readFile(path.join(HERE, 'sample-map.json'), 'utf8'));
  const callFix = JSON.parse(await readFile(path.join(HERE, 'sample-call.json'), 'utf8'));
  const LIVE = [...sample.discussions].sort((a, b) => b.startedAt - a.startedAt)[0];
  const LIVE_ID = LIVE.id;
  const live = (now) => ({
    discussionId: LIVE_ID, state: 'updated', message: '', at: now - 20000,
    lastChanges: { added: ['cap-collections'], touched: ['vs-resolve-claim'], removed: [], at: now - 20000 },
  });
  // A transcript entry as background.js and the desktop app store them.
  const entry = (l, i, start) => (l.self
    ? { at: start + l.t * 1000, id: `mic-${i + 1}`, speakerLabel: l.speaker, original: l.original, polite: l.original, heat: null, source: 'mic', self: true }
    : { at: start + l.t * 1000, id: `cap-${i + 1}`, speakerLabel: l.speaker, original: l.original, polite: l.polite, heat: l.heat, temperature: l.heat, source: 'claude' });
  const callSession = () => ({
    callView: { ...callFix.callView, startedAt: LIVE.startedAt, discussionId: LIVE_ID },
    lastNotes: callFix.lastNotes,
    transcript: callFix.lines.map((l, i) => entry(l, i, LIVE.startedAt)),
  });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/map/map.html`;
  const browser = await chromium.launch();
  const errors = [];
  const failures = [];
  const check = (ok, what) => { if (!ok) failures.push(what); console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };

  async function open({ scheme, width, height = 860, session = null }) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: scheme });
    const now = Date.now();
    await context.addInitScript(installChromeStub, { local: { enterpriseMap: sample }, session: session || { enterpriseMapLive: live(now), ...callSession() } });
    const page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${scheme} ${width}] ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`[${scheme} ${width}] ${e.message}`));
    await page.goto(base);
    await page.waitForSelector('#view > *');
    await page.evaluate(() => document.fonts.ready);
    return { context, page };
  }

  const tab = async (page, name) => {
    await page.click(`[role="tab"][data-tab="${name}"]`);
    await page.waitForSelector(`#view.view-${name}`);
    await page.waitForTimeout(120);
  };

  // 1. Every tab, light and dark, wide and narrow, with the call's notes; then its transcript.
  for (const scheme of ['light', 'dark']) {
    for (const width of [1280, 760]) {
      const { context, page } = await open({ scheme, width });
      await page.waitForSelector('#callNotes .notes-sec h3');
      // Wider than a phone the right column has the scope and what to ask next: nothing goes above the map.
      check(await page.evaluate(() => { const el = document.getElementById('askNext'); return !el || el.hidden || getComputedStyle(el).display === 'none'; }), `${scheme} ${width}: no scope and questions above the map (the right column has them)`);
      await page.screenshot({ path: path.join(OUT, `workspace-${scheme}-${width}.png`) });
      for (const name of TABS) {
        await tab(page, name);
        if (name === 'capabilities') await page.click('[data-id="cap-claim-settlement"]');
        await page.screenshot({ path: path.join(OUT, `${name}-${scheme}-${width}.png`) });
      }
      await tab(page, 'streams');
      await page.click('#calltab-transcript');
      await page.waitForSelector('#callTranscript .tl-row');
      await page.waitForTimeout(80);
      await page.screenshot({ path: path.join(OUT, `workspace-transcript-${scheme}-${width}.png`) });
      // The whole map in the wide light/dark views.
      if (width === 1280) {
        await page.click('[data-scope="whole"]');
        for (const name of ['organization', 'capabilities', 'streams']) {
          await tab(page, name);
          await page.screenshot({ path: path.join(OUT, `${name}-whole-${scheme}-${width}.png`) });
        }
      }
      await context.close();
    }
  }

  // 2. Live updates keep selection, scroll and positions.
  {
    const { context, page } = await open({ scheme: 'light', width: 1280 });
    await page.click('[data-scope="whole"]');
    await tab(page, 'organization');
    const nodePos = () => page.$$eval('.node', (els) => Object.fromEntries(els.map((e) => [e.dataset.id, e.getAttribute('transform')])));
    const viewport = () => page.$eval('.viewport', (e) => e.getAttribute('transform'));
    await page.click('[data-zoom="in"]');
    const before = await nodePos();
    const vpBefore = await viewport();

    await tab(page, 'streams');
    await page.click('[data-id="stg-line-haul"] .chev');
    await page.$eval('#view', (v) => { v.scrollTop = 420; });
    const scrollBefore = await page.$eval('#view', (v) => v.scrollTop);

    await page.evaluate(async (LIVE_ID) => {
      const { data, local, session } = window.__store;
      const map = structuredClone(data.local.enterpriseMap);
      const now = Date.now();
      const vs = map.valueStreams.find((v) => v.id === 'vs-deliver-shipment');
      vs.stages.push({ id: 'stg-invoice-shipment', name: 'Invoice Shipment', description: '', entrance: 'POD sent', exit: 'Invoice sent', valueItem: 'Invoice',
        stakeholders: ['org-finance', 'org-hf-logistics'], capabilities: ['cap-invoicing'], concern: { level: 'high', note: 'Two weeks late' }, status: 'stated', discussions: [LIVE_ID], firstSeen: now, lastSeen: now });
      map.orgUnits.push({ id: 'org-customer-service', name: 'Customer Service', enterprise: 'ent-northline', kind: 'team', parent: 'org-operations', description: 'Answers “where is my freight” calls', status: 'stated', discussions: [LIVE_ID], firstSeen: now, lastSeen: now });
      map.relationships.push({ id: 'rel-org-customer-service--serves--org-shippers', from: 'org-customer-service', to: 'org-shippers', kind: 'serves', label: 'status calls', discussions: [LIVE_ID], firstSeen: now, lastSeen: now });
      map.discussions.find((d) => d.id === LIVE_ID).boundary.inside.push('org-customer-service');
      await local.set({ enterpriseMap: map });
      await session.set({ enterpriseMapLive: { discussionId: LIVE_ID, state: 'updated', message: '', at: now, lastChanges: { added: ['stg-invoice-shipment', 'org-customer-service'], touched: [], removed: [], at: now } } });
    }, LIVE_ID);
    await page.waitForSelector('[data-id="stg-invoice-shipment"]');
    await page.waitForTimeout(150);
    check(await page.$eval('[data-id="stg-invoice-shipment"]', (e) => e.classList.contains('is-fresh')), 'new stage is highlighted');
    check(await page.$eval('[data-id="stg-line-haul"]', (e) => e.classList.contains('is-selected')), 'selection holds after an update');
    check((await page.$eval('.details .det-name', (e) => e.textContent)) === 'Line Haul', 'details still show the selected stage');
    const scrollAfter = await page.$eval('#view', (v) => v.scrollTop);
    check(Math.abs(scrollAfter - scrollBefore) <= 2, `scroll holds after an update (${scrollBefore} → ${scrollAfter})`);
    await page.screenshot({ path: path.join(OUT, 'update-streams-light-1280.png') });

    await tab(page, 'organization');
    const after = await nodePos();
    const moved = Object.keys(before).filter((id) => after[id] !== before[id]);
    check(moved.length === 0, `existing units keep their positions (${moved.join(', ') || 'none moved'})`);
    check(!!after['org-customer-service'], 'new unit is drawn');
    check((await viewport()) === vpBefore, 'zoom and pan hold after an update');

    // A second update while the organization map is showing.
    await page.evaluate(async (LIVE_ID) => {
      const { data, local } = window.__store;
      const map = structuredClone(data.local.enterpriseMap);
      const now = Date.now();
      map.orgUnits.push({ id: 'org-port-authority', name: 'Port Authority', enterprise: 'ent-northline', kind: 'regulator', parent: '', description: '', status: 'inferred', discussions: [LIVE_ID], firstSeen: now, lastSeen: now });
      await local.set({ enterpriseMap: map });
    }, LIVE_ID);
    await page.waitForSelector('[data-id="org-port-authority"]');
    const after2 = await nodePos();
    const moved2 = Object.keys(after).filter((id) => after2[id] !== after[id]);
    check(moved2.length === 0, `positions hold while the organization map is open (${moved2.join(', ') || 'none moved'})`);
    check((await viewport()) === vpBefore, 'zoom holds while the organization map is open');
    await page.screenshot({ path: path.join(OUT, 'update-organization-light-1280.png') });

    // Deleting an older discussion asks first, then removes it from storage.
    const oldest = [...sample.discussions].sort((a, b) => a.startedAt - b.startedAt)[0].id;
    await tab(page, 'boundary');
    check(!(await page.$(`[data-delete="${LIVE_ID}"]`)), 'the live discussion cannot be deleted');
    await page.click(`[data-delete="${oldest}"]`);
    await page.click(`[data-delete-confirm="${oldest}"]`);
    await page.waitForFunction((id) => !window.__store.data.local.enterpriseMap.discussions.some((d) => d.id === id), oldest);
    check(!(await page.$(`[data-pick="${oldest}"], [data-delete="${oldest}"]`)), 'deleted discussion is gone from the list');

    // Keyboard: tabs move with the arrow keys.
    await tab(page, 'organization');
    await page.focus('[role="tab"][data-tab="organization"]');
    await page.keyboard.press('ArrowRight');
    check(await page.$eval('#view', (v) => v.classList.contains('view-crossmaps')), 'arrow keys move between tabs');
    await context.close();
  }

  // 2b. The call column: notes and transcript beside the map, the Google Doc, show and hide.
  {
    const { context, page } = await open({ scheme: 'light', width: 1280 });
    const calls = callSession();
    const text = (sel) => page.$eval(sel, (e) => e.textContent);
    const headings = await page.$$eval('#callNotes .notes-sec h3', (els) => els.map((e) => e.textContent));
    check(headings.join('|') === 'Summary|Decisions|Action items|Open questions|Mood', `notes headings render (${headings.join(', ')})`);
    check((await text('#callNotes .notes-action-items li strong')) === 'Claims desk', 'action items lead with who');
    check(/^Live · since (?:[^·]+, )?\d\d:\d\d · meet\.google\.com$/.test(await text('#callMetaText')), `the call shows as live (${await text('#callMetaText')})`);
    check((await text('#liveText')).startsWith('Updated'), 'the live pill still follows the map');

    // Transcript: the last line is in view, and the column follows new lines.
    await page.click('#calltab-transcript');
    await page.waitForSelector('#callTranscript .tl-row');
    const trInfo = () => page.$eval('#callTranscript', (p) => ({
      top: p.scrollTop, gap: p.scrollHeight - p.scrollTop - p.clientHeight,
      rows: p.querySelectorAll('.tl-row').length, last: p.querySelector('.tl-row:last-child .tl-text')?.textContent || '',
    }));
    let tr = await trInfo();
    check(tr.rows === calls.transcript.length, `every transcript line is drawn (${tr.rows} of ${calls.transcript.length})`);
    check(tr.last === calls.transcript.at(-1).polite && tr.gap <= 2, `the transcript shows the last line (${tr.gap}px from the bottom)`);
    check((await text('#calltab-transcript .tab-count')) === String(calls.transcript.length), 'the transcript tab counts the lines');
    const saidWanted = calls.transcript.filter((e) => !e.self && !sameWords(e.polite, e.original)).length;
    const saidShown = await page.$$eval('#callTranscript .tl-said', (els) => els.length);
    check(saidShown === saidWanted && saidWanted > 0, `what was actually said shows only under rewritten lines (${saidShown} of ${calls.transcript.length})`);
    check((await text('#callTranscript .tl-row.heat-hot .tl-heat')) === 'Very heated', 'the heated line is marked');
    check((await page.$$eval('#callTranscript .tl-row.is-self .tl-who', (els) => els.map((e) => e.textContent))).every((t) => t === 'You'), 'your own lines show as you');
    const addLine = (line, extra = {}) => page.evaluate(async ({ line, extra }) => {
      const { data, session } = window.__store;
      const t = structuredClone(data.session.transcript);
      t.push({ at: t.at(-1).at + 9000, id: `cap-x${t.length}`, speakerLabel: 'Speaker 1', original: line, polite: line, heat: 0.4, ...extra });
      await session.set({ transcript: t });
    }, { line, extra });
    const lastIs = (line) => page.waitForFunction((l) => document.querySelector('#callTranscript .tl-row:last-child .tl-text')?.textContent === l, line);
    await addLine('One more question about the Sydney deliveries.');
    await lastIs('One more question about the Sydney deliveries.');
    await page.waitForTimeout(60);
    tr = await trInfo();
    check(tr.gap <= 2, `a new line keeps the transcript at the bottom (${tr.gap}px)`);
    check(await page.$eval('#newLines', (b) => b.hidden), 'no "New lines" button while following');

    // Reading back: new lines don't move you, and say they're there.
    await page.$eval('#callTranscript', (p) => { p.scrollTop = 140; });
    await page.waitForTimeout(80);
    const back = await trInfo();
    await addLine('A line that comes in while you read back.');
    await lastIs('A line that comes in while you read back.');
    await page.waitForTimeout(60);
    tr = await trInfo();
    check(Math.abs(tr.top - back.top) <= 2, `reading back keeps your place when a line comes in (${back.top} → ${tr.top})`);
    const nl = await page.$eval('#newLines', (b) => ({ hidden: b.hidden, text: b.textContent }));
    check(!nl.hidden && nl.text === 'New lines ↓', `"New lines ↓" shows while reading back (${nl.hidden ? 'hidden' : nl.text})`);
    await page.screenshot({ path: path.join(OUT, 'workspace-new-lines-light-1280.png') });

    // The map streams in (a save every 60 ms): few renders, and the transcript doesn't move.
    await tab(page, 'organization');
    await page.evaluate(() => {
      window.__viewRenders = 0;
      new MutationObserver((records) => { window.__viewRenders += records.length; }).observe(document.getElementById('view'), { childList: true });
    });
    await page.evaluate(async (LIVE_ID) => {
      const { data, local, session } = window.__store;
      for (let i = 0; i < 10; i++) {
        const now = Date.now();
        const map = structuredClone(data.local.enterpriseMap);
        map.orgUnits.push({ id: `org-stream-${i}`, name: `Streamed Unit ${i}`, enterprise: 'ent-northline', kind: 'team', parent: 'org-operations', description: '', status: 'stated', discussions: [LIVE_ID], firstSeen: now, lastSeen: now });
        map.discussions.find((d) => d.id === LIVE_ID).boundary.inside.push(`org-stream-${i}`);
        await local.set({ enterpriseMap: map });
        await session.set({ enterpriseMapLive: { discussionId: LIVE_ID, state: 'updating', message: '', at: now, lastChanges: { added: [`org-stream-${i}`], touched: [], removed: [], at: now } } });
        await new Promise((r) => setTimeout(r, 60));
      }
    }, LIVE_ID);
    await page.waitForSelector('[data-id="org-stream-9"]');
    const renders = await page.evaluate(() => window.__viewRenders);
    check(renders >= 1 && renders <= 5, `ten streamed saves in 0.6 s cost ${renders} map renders`);
    tr = await trInfo();
    check(Math.abs(tr.top - back.top) <= 2, `map updates leave the transcript where it was (${back.top} → ${tr.top})`);
    await page.screenshot({ path: path.join(OUT, 'workspace-streaming-light-1280.png') });

    await page.click('#newLines');
    await page.waitForTimeout(60);
    tr = await trInfo();
    check(tr.gap <= 2 && (await page.$eval('#newLines', (b) => b.hidden)), '"New lines ↓" jumps to the latest line and goes away');

    // Switching to the notes and back keeps the transcript's place.
    await page.$eval('#callTranscript', (p) => { p.scrollTop = 200; });
    await page.waitForTimeout(80);
    const placed = await trInfo();
    await page.click('#calltab-notes');
    await page.click('#calltab-transcript');
    tr = await trInfo();
    check(Math.abs(tr.top - placed.top) <= 2, `the transcript keeps its place across tabs (${placed.top} → ${tr.top})`);

    // New notes while the transcript shows: the Notes tab gets a dot.
    await page.evaluate(async (notes) => { await window.__store.session.set({ lastNotes: notes.replace('Mood\n', 'Mood\nCalm and practical. ') }); }, calls.lastNotes);
    await page.waitForSelector('#calltab-notes .tab-dot:not([hidden])');
    await page.focus('#calltab-transcript');
    await page.keyboard.press('ArrowLeft');
    check(await page.$eval('#calltab-notes', (t) => t.getAttribute('aria-selected') === 'true' && document.activeElement === t), 'arrow keys move between Notes and Transcript');
    check(await page.$eval('#calltab-notes .tab-dot', (d) => d.hidden), 'opening the notes clears the dot');
    check(/^Calm and practical\./.test(await text('#callNotes .notes-mood .notes-p')), 'the notes follow updates');

    // The call's Google Doc, one click away.
    check(!(await page.$eval('#openDoc', (b) => b.hidden)), 'the Google Doc button shows during the call');
    await page.click('#openDoc');
    const opened = await page.evaluate(() => window.__opened.slice());
    check(opened.includes(calls.callView.doc.url), `Google Doc opens the call's doc (${opened.join(', ') || 'nothing opened'})`);

    // The map shows an earlier discussion: the call column says so and leads back.
    const older = [...sample.discussions].sort((a, b) => b.startedAt - a.startedAt)[1].id;
    await page.selectOption('#discussion', older);
    await page.waitForSelector('#callNote:not([hidden])');
    check(/earlier discussion/.test(await text('#callNote')), 'the call column says when the map shows another discussion');
    await page.screenshot({ path: path.join(OUT, 'workspace-earlier-light-1280.png') });
    await page.click('#callNote [data-pick]');
    await page.waitForSelector('#callNote[hidden]', { state: 'attached' });
    check((await page.$eval('#discussion', (sel) => sel.value)) === LIVE_ID, 'Show this call’s map goes back to the live discussion');

    // Show and hide the column; the choice is remembered.
    await page.click('#calltab-transcript');
    const mapWidth = () => page.$eval('#view', (v) => Math.round(v.getBoundingClientRect().width));
    const w1 = await mapWidth();
    await page.click('#toggleCall');
    check(await page.$eval('#call', (c) => c.hidden && getComputedStyle(c).display === 'none'), 'This call hides the column');
    check((await page.getAttribute('#toggleCall', 'aria-pressed')) === 'false' && (await page.getAttribute('#toggleCall', 'aria-expanded')) === 'false', 'the toggle says the column is hidden');
    const w2 = await mapWidth();
    check(w2 >= w1 + 250, `the map takes the room (${w1} → ${w2} px)`);
    await page.reload();
    await page.waitForSelector('#view > *');
    check(await page.$eval('#call', (c) => c.hidden), 'a hidden column stays hidden next time');
    await page.click('#toggleCall');
    check(await page.$eval('#call', (c) => !c.hidden && c.getBoundingClientRect().width > 250), 'This call shows the column again');
    check((await page.getAttribute('#toggleCall', 'aria-pressed')) === 'true', 'the toggle says the column is shown');
    check(await page.$eval('#calltab-transcript', (t) => t.getAttribute('aria-selected') === 'true'), 'the chosen call tab is remembered');

    // The call ends.
    await page.evaluate(async ({ LIVE_ID, cv }) => {
      const now = Date.now();
      await window.__store.session.set({
        callView: { ...cv, state: 'ended', endedAt: cv.startedAt + 412000 },
        enterpriseMapLive: { discussionId: LIVE_ID, state: 'ended', message: '', at: now, lastChanges: { added: [], touched: [], removed: [], at: now - 60000 } },
      });
    }, { LIVE_ID, cv: calls.callView });
    await page.waitForFunction(() => document.getElementById('callMetaText').textContent.startsWith('Ended'));
    check(/^Ended · (?:[^·]+, )?\d\d:\d\d–\d\d:\d\d · meet\.google\.com$/.test(await text('#callMetaText')), `an ended call shows its times (${await text('#callMetaText')})`);
    check((await text('#liveText')) === 'Call ended', 'the live pill says the call ended');
    check(!(await page.$eval('#openDoc', (b) => b.hidden)), 'the Google Doc stays one click away after the call');
    await context.close();
  }

  // 3. About 300 elements: every tab renders quickly.
  {
    const big = structuredClone(sample);
    for (let k = 1; k <= 3; k++) {
      const sfx = (id) => (id ? `${id}-x${k}` : id);
      const copy = structuredClone(sample);
      big.orgUnits.push(...copy.orgUnits.map((u) => ({ ...u, id: sfx(u.id), parent: sfx(u.parent), name: `${u.name} ${k}` })));
      big.relationships.push(...copy.relationships.map((r) => ({ ...r, id: sfx(r.id), from: sfx(r.from), to: sfx(r.to) })));
      big.capabilities.push(...copy.capabilities.map((c) => ({ ...c, id: sfx(c.id), parent: sfx(c.parent), orgUnits: c.orgUnits.map(sfx), name: `${c.name} ${k}` })));
      big.valueStreams.push(...copy.valueStreams.map((v) => ({ ...v, id: sfx(v.id), triggerStakeholder: sfx(v.triggerStakeholder), name: `${v.name} ${k}`,
        stages: v.stages.map((st) => ({ ...st, id: sfx(st.id), capabilities: st.capabilities.map(sfx), stakeholders: st.stakeholders.map(sfx) })) })));
    }
    const count = big.orgUnits.length + big.relationships.length + big.capabilities.length + big.valueStreams.reduce((n, v) => n + 1 + v.stages.length, 0);
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1, colorScheme: 'light' });
    await context.addInitScript(installChromeStub, { local: { enterpriseMap: big }, session: { enterpriseMapLive: live(Date.now()) } });
    const page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`[big] ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`[big] ${e.message}`));
    await page.goto(base);
    await page.waitForSelector('#view > *');
    await page.click('[data-scope="whole"]');
    for (const name of [...TABS.slice(1), TABS[0]]) {
      const ms = await page.evaluate(async (n) => {
        const t = performance.now();
        document.querySelector(`[role="tab"][data-tab="${n}"]`).click();
        await new Promise((r) => requestAnimationFrame(() => r()));
        return performance.now() - t;
      }, name);
      check(ms < 400, `${count} elements: ${name} renders in ${ms.toFixed(0)} ms`);
    }
    await tab(page, 'organization');
    await page.screenshot({ path: path.join(OUT, 'big-organization-light-1280.png') });
    await context.close();
  }

  // 4. Empty map.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1, colorScheme: 'light' });
    await context.addInitScript(installChromeStub, { local: {}, session: {} });
    const page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`[empty] ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`[empty] ${e.message}`));
    await page.goto(base);
    await page.waitForSelector('#view .empty');
    for (const name of TABS) {
      await tab(page, name);
      check(!!(await page.$('#view .empty')), `empty state on ${name}`);
    }
    await tab(page, 'streams');
    check((await page.$eval('#callNotes .call-empty h3', (e) => e.textContent)) === 'No call yet', 'no call yet: the notes say so');
    await page.click('#calltab-transcript');
    check((await page.$eval('#callTranscript .call-empty h3', (e) => e.textContent)) === 'No call yet', 'no call yet: the transcript says so');
    check(await page.$eval('#openDoc', (b) => b.hidden), 'no call yet: no Google Doc button');
    check((await page.$eval('#liveText', (e) => e.textContent)) === 'Not listening', 'no call yet: not listening');
    await page.click('#calltab-notes');
    await page.screenshot({ path: path.join(OUT, 'empty-light-1280.png') });
    await context.close();
  }

  // 5. A call without AI notes or a kept transcript, then a long transcript.
  {
    const cv = { ...callFix.callView, startedAt: LIVE.startedAt, discussionId: LIVE_ID, doc: null, notes: false, transcript: false };
    const { context, page } = await open({ scheme: 'dark', width: 1280, session: { enterpriseMapLive: live(Date.now()), callView: cv } });
    await page.waitForSelector('#callNotes .call-empty');
    check(/live notes/.test(await page.$eval('#callNotes .call-empty', (e) => e.textContent)), 'AI notes off: the column says how to turn them on');
    await page.click('#callNotes [data-settings="notes"]');
    check((await page.evaluate(() => window.__opened)).some((u) => /options\/options\.html#notes$/.test(u)), 'AI notes off: the button opens the live notes settings');
    check(await page.$eval('#openDoc', (b) => b.hidden), 'no doc: no Google Doc button');
    await page.click('#calltab-transcript');
    check((await page.$eval('#callTranscript .call-empty h3', (e) => e.textContent)) === 'The transcript is off', 'transcript off: the column says so');
    await page.screenshot({ path: path.join(OUT, 'workspace-off-dark-1280.png') });

    // 2,000 lines (the most that is kept): the last 400 are drawn, and a new one shows quickly.
    await page.evaluate(async (cv) => {
      const lines = [];
      for (let i = 0; i < 2000; i++) {
        const self = i % 5 === 0;
        const text = `Line ${i + 1}: ${self ? 'what I said' : 'what they said, re-voiced'} about the claim and the invoice run.`;
        lines.push({ at: cv.startedAt + i * 4000, id: `cap-${i + 1}`, speakerLabel: self ? 'You' : `Speaker ${1 + (i % 2)}`, original: text, polite: text, heat: self ? null : (i % 37 === 0 ? 8 : 0.5), ...(self ? { self: true } : {}) });
      }
      await window.__store.session.set({ callView: { ...cv, transcript: true }, transcript: lines });
    }, cv);
    await page.waitForSelector('#callTranscript .tl-row');
    const rows = await page.$$eval('#callTranscript .tl-row', (els) => els.length);
    check(rows === 400, `a long transcript draws the last 400 lines (${rows})`);
    check((await page.$eval('#callTranscript .tl-cut', (e) => e.textContent)) === 'Showing the last 400 of 2,000 lines.', 'a long transcript says it is cut');
    check((await page.$eval('#calltab-transcript .tab-count', (e) => e.textContent)) === '2,000', 'the tab counts every line');
    const ms = await page.evaluate(async () => {
      const { data, session } = window.__store;
      const t = structuredClone(data.session.transcript);
      t.push({ at: t.at(-1).at + 4000, id: 'timing-line', speakerLabel: 'Speaker 2', original: 'Timing line', polite: 'Timing line', heat: 0 });
      t.shift();
      const start = performance.now();
      await session.set({ transcript: t });
      await new Promise((resolve) => { const look = () => (document.querySelector('[data-key="timing-line"]') ? resolve() : requestAnimationFrame(look)); look(); });
      return performance.now() - start;
    });
    check(ms < 250, `a new line in a 2,000-line transcript shows in ${ms.toFixed(0)} ms`);
    const gap = await page.$eval('#callTranscript', (p) => p.scrollHeight - p.scrollTop - p.clientHeight);
    check(gap <= 2, `a long transcript follows new lines (${gap}px)`);
    await context.close();
  }

  // 6. Together: who is here, comments, team notes, Share, and following
  // someone else's call, through the stand-in for Google (fake-collab.mjs).
  {
    const NOTES_ID = '1sAwNotesDocPreview0000000000000000000000ab';
    const WS_ID = '1sAwWorkspaceDocPreview00000000000000000000';
    const FOLLOW_ID = '1sAwFollowedCallNotes000000000000000000000x';
    const FOLLOW_WS_ID = '1sAwFollowedWorkspace0000000000000000000x';
    const MIN = 60000;
    const DOC_TITLE = callFix.callView.doc.title;
    const SAM = { id: 'here-sam', name: 'Sam Lee' };
    const TEAM_NOTES = 'Agenda\n• Twelve damaged pallets on the Melbourne line haul\n• The invoice for the full load\n\nWho does what\n• Claims desk: photos to the insurer today\n• Finance: hold the invoice run';
    const READ_ONLY_WHY = 'You can comment on this call’s doc but not edit it, so you can read the team notes but not type in them.';
    const T = (id) => `#callComments .comment-thread[data-id="${id}"]`;
    const text = (page, sel) => page.$eval(sel, (e) => e.textContent);
    const texts = (page, sel) => page.$$eval(sel, (els) => els.map((e) => e.textContent));
    const hidden = (page, sel) => page.$eval(sel, (e) => e.hidden || getComputedStyle(e).display === 'none');
    const waitText = (page, sel, want) => page.waitForFunction(([s, w]) => document.querySelector(s)?.textContent === w, [sel, want]);
    const settles = (p) => p.then(() => true, () => false);
    const collabCalls = (page) => page.evaluate(() => window.__collab.calls);
    const lines = () => callFix.lines.map((l, i) => entry(l, i, LIVE.startedAt));

    // Comment threads as WorkspaceLink reads them from the call notes doc.
    const post = (now, author, mins, o = {}) => ({ author, me: author === SAM.name, at: now - mins * MIN, text: '', action: '', ...o });
    const thread = (now, id, author, mins, o = {}) => ({ id, postId: `${id}-p`, ...post(now, author, mins), status: 'open', quote: '', target: null, replies: [], ...o });
    const ownThreads = (now) => [
      thread(now, 'c4', 'Alex Kim', 50, {
        text: 'The summary says Monday; the pallets came in on Tuesday.', status: 'resolved',
        replies: [
          { id: 'c4-r1', ...post(now, 'Sam Lee', 45, { text: 'Fixed.', action: 'resolve' }) },
          { id: 'c4-r2', ...post(now, 'Alex Kim', 40, { text: 'Decisions still says Monday.', action: 'reopen' }) },
          { id: 'c4-r3', ...post(now, 'Sam Lee', 38, { action: 'resolve' }) },
        ],
      }),
      thread(now, 'c5', 'Sam Lee', 30, {
        text: 'This stage needs an exit condition.', status: 'resolved', target: { type: 'stage', name: 'Settle Claim' },
        replies: [
          { id: 'c5-r1', ...post(now, 'Priya Shah', 25, { text: 'Exit: the shipper confirms the payment.' }) },
          { id: 'c5-r2', ...post(now, 'Priya Shah', 24, { action: 'resolve' }) },
        ],
      }),
      thread(now, 'c1', 'Priya Shah', 12, {
        text: 'Who signs off claims over $5,000? Settlement stalls without it.', target: { type: 'capability', name: 'Claim Settlement' },
        replies: [{ id: 'c1-r1', ...post(now, 'Sam Lee', 9, { text: 'The claims lead, from what was said. I’ll confirm with finance.' }) }],
      }),
      thread(now, 'c2', 'Alex Kim', 6, { text: 'Can we credit the damaged pallets before the invoice run?', quote: 'billed for the full load' }),
      thread(now, 'c3', 'Priya Shah', 2, { text: 'Returns Desk handles the damaged pallets. Should they be on the map?', target: { type: 'orgUnit', name: 'Returns Desk' } }),
    ];
    const ownState = (now) => ({
      notes: { id: NOTES_ID, url: docUrl(NOTES_ID), title: DOC_TITLE },
      workspace: { id: WS_ID, url: docUrl(WS_ID) },
      snapshot: null,
      people: [{ id: 'here-sam', name: 'Sam Lee', role: 'host', me: true }, { id: 'here-alex', name: 'Alex Kim', role: 'guest', me: false }, { id: 'here-priya', name: 'Priya Shah', role: 'guest', me: false }],
      comments: ownThreads(now),
      canEdit: true, canComment: true, commentsOn: true,
      teamNotes: { text: TEAM_NOTES, found: true, editable: true, why: '', saving: false, savedAt: 0, error: '' },
      error: '',
    });
    const SHARES = {
      [NOTES_ID]: [
        { id: 'perm-priya', type: 'user', role: 'writer', emailAddress: 'priya.shah@example.com', displayName: 'Priya Shah' },
        { id: 'perm-owner', type: 'user', role: 'owner', emailAddress: 'sam.lee@example.com', displayName: 'Sam Lee' },
        { id: 'perm-alex', type: 'user', role: 'commenter', emailAddress: 'alex.kim@example.com', displayName: 'Alex Kim' },
      ],
      [WS_ID]: [{ id: 'perm-ws-owner', type: 'user', role: 'owner', emailAddress: 'sam.lee@example.com', displayName: 'Sam Lee' }],
    };
    // This device's call, with live notes in a Google Doc it owns.
    const ownSession = (o = {}) => {
      const s = callSession();
      return {
        enterpriseMapLive: live(Date.now()),
        ...s,
        callView: { ...s.callView, doc: { url: docUrl(NOTES_ID), title: DOC_TITLE, documentId: NOTES_ID, workspaceId: WS_ID, role: 'owner' }, ...o },
      };
    };
    // Priya's call, as her Smile & Wave shares it (the real buildSnapshot).
    const followSnap = (now, ls = lines()) => buildSnapshot({
      doc: { id: FOLLOW_ID, url: docUrl(FOLLOW_ID), title: DOC_TITLE },
      host: { name: 'Priya Shah' },
      call: { ...callFix.callView, startedAt: LIVE.startedAt, discussionId: LIVE_ID },
      notes: callFix.lastNotes, lines: ls, map: sample, live: live(now), includeOriginals: true, now,
    });
    const followState = (now, o = {}) => ({
      notes: { id: FOLLOW_ID, url: docUrl(FOLLOW_ID), title: DOC_TITLE },
      workspace: { id: FOLLOW_WS_ID, url: docUrl(FOLLOW_WS_ID) },
      snapshot: followSnap(now),
      people: [{ id: 'here-priya', name: 'Priya Shah', role: 'host', me: false }, { id: 'here-sam', name: 'Sam Lee', role: 'guest', me: true }, { id: 'here-alex', name: 'Alex Kim', role: 'guest', me: false }],
      comments: [
        thread(now, 'f1', 'Priya Shah', 8, { text: 'Can someone own the $5,000 sign-off?', target: { type: 'capability', name: 'Claim Settlement' } }),
        thread(now, 'f2', 'Alex Kim', 3, { text: 'Is this the same insurer as last quarter?', quote: 'cargo insurer' }),
      ],
      canEdit: false, canComment: true, commentsOn: true,
      teamNotes: { text: TEAM_NOTES, found: true, editable: false, why: READ_ONLY_WHY, saving: false, savedAt: 0, error: '' },
      error: '',
      ...o,
    });
    const followLocal = (title = '') => ({ enterpriseMap: sample, workspaceFollow: { link: docUrl(FOLLOW_ID), title, at: Date.now() } });

    async function openCollab({ scheme = 'light', width = 1280, height = 860, local = { enterpriseMap: sample }, session = {}, seed = {}, clipboard = false }) {
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: scheme });
      if (clipboard) await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(base).origin });
      await context.addInitScript(installChromeStub, { local, session });
      await context.addInitScript(installFakeCollab, { me: SAM, google: 'ok', ...seed });
      const page = await context.newPage();
      const tag = `[together ${scheme} ${width}]`;
      page.on('console', (m) => { if (m.type() === 'error') errors.push(`${tag} ${m.text()}`); });
      page.on('pageerror', (e) => errors.push(`${tag} ${e.message}`));
      await page.goto(base);
      // At phone width the map waits behind its pane, drawn but not showing.
      await page.waitForSelector('#view > *', { state: width <= 640 ? 'attached' : 'visible' });
      await page.evaluate(() => document.fonts.ready);
      return { context, page };
    }
    const commentsReady = (page, n) => page.waitForFunction((n) => document.querySelector('#calltab-comments .tab-count')?.textContent === String(n), n);
    // The followed call is in: its notes, its banner, and its map.
    const followReady = async (page) => {
      await page.waitForSelector('#callNotes .notes-sec h3');
      await page.waitForFunction(() => document.getElementById('followWho').textContent.includes('Priya') && document.querySelector('#discussion option')?.value);
    };

    // 6a. Light and dark, wide and narrow: your own call with others on it, then following Priya's.
    for (const scheme of ['light', 'dark']) {
      for (const width of [1280, 760]) {
        const shot = (name) => path.join(OUT, `together-${name}-${scheme}-${width}.png`);
        {
          const { context, page } = await openCollab({ scheme, width, session: ownSession(), seed: { states: { [NOTES_ID]: ownState(Date.now()) }, shares: SHARES } });
          await commentsReady(page, 3);
          await page.screenshot({ path: shot('call') });
          await page.click('#calltab-comments');
          await page.click('#resolvedThreads > summary');
          await page.$eval('#callComments', (p) => { p.scrollTop = 0; });
          await page.waitForTimeout(80);
          await page.screenshot({ path: shot('comments') });
          await page.$eval('#callComments', (p) => { p.scrollTop = p.scrollHeight; });
          await page.waitForTimeout(60);
          await page.screenshot({ path: shot('comments-resolved') });
          await page.click(`${T('c1')} .c-target`);
          await page.waitForSelector('#sideComments:not([hidden]) .comment-thread[data-id="c1"]');
          await page.$eval('#sideComments', (e) => e.scrollIntoView({ block: 'end' }));
          await page.waitForTimeout(60);
          await page.screenshot({ path: shot('side') });
          await page.click('#calltab-notes');
          await page.$eval('#teamNotesSec', (e) => e.scrollIntoView({ block: 'center' }));
          await page.waitForTimeout(60);
          await page.screenshot({ path: shot('team-notes') });
          await page.click('#share');
          await page.waitForFunction(() => document.querySelectorAll('#shareList .share-row').length === 3);
          await page.screenshot({ path: shot('share') });
          await context.close();
        }
        {
          const { context, page } = await openCollab({ scheme, width, local: followLocal(), seed: { states: { [FOLLOW_ID]: followState(Date.now()) } } });
          await followReady(page);
          await page.waitForTimeout(80);
          await page.screenshot({ path: shot('following') });
          await context.close();
        }
      }
    }

    // 6b. Your own call: who is here, comments, the side panel, team notes, Share.
    {
      const { context, page } = await openCollab({ session: ownSession(), seed: { states: { [NOTES_ID]: ownState(Date.now()) }, shares: SHARES }, clipboard: true });
      await commentsReady(page, 3);
      const made = (await collabCalls(page)).find((c) => c[0] === 'createLink')?.[1];
      check(made?.notesId === NOTES_ID && made?.workspaceId === WS_ID && made?.role === 'host' && made?.me?.name === 'Sam Lee', `own call: the link is its doc, as the host (${JSON.stringify(made)})`);

      // Who is here.
      const facesNow = await page.$$eval('#presence .face', (els) => els.map((e) => ({
        id: e.dataset.person, initials: e.querySelector('.face-i')?.textContent, title: e.title,
        host: e.classList.contains('is-host'), me: e.classList.contains('is-me'), mark: Boolean(e.querySelector('.host-mark')),
      })));
      check(facesNow.length === 3 && facesNow.map((f) => f.initials).join(' ') === 'SL AK PS', `three people here, by initials (${facesNow.map((f) => f.initials).join(' ')})`);
      check(facesNow[0].host && facesNow[0].mark && facesNow[0].me && facesNow[0].title === 'Sam Lee · host (you)', `the host is marked, and you are you (${facesNow[0].title})`);
      check(facesNow.slice(1).every((f) => !f.host && !f.mark && !f.me) && facesNow[2].title === 'Priya Shah', 'guests by name');
      check(/^3 people here: Sam Lee · host \(you\), /.test(await page.getAttribute('#presence', 'aria-label')), 'who is here, for screen readers');
      check((await text(page, '#presence')) === 'SLAKPS', `faces hold initials only (${await text(page, '#presence')})`);
      check(!(await hidden(page, '#share')) && (await hidden(page, '#follow')), 'own call: Share shows for its owner, Follow waits until the call is over');

      // Comments: the count, the dot, what is new.
      check((await texts(page, '#calltab-comments')).join().startsWith('Comments'), 'a Comments tab beside Notes and Transcript');
      check(!(await page.$eval('#calltab-comments .tab-dot', (d) => d.hidden)), 'comments you haven’t seen put a dot on Comments');
      await page.click('#calltab-comments');
      check(await page.$eval('#calltab-comments .tab-dot', (d) => d.hidden), 'opening Comments clears the dot');
      check((await page.$$eval('#commentThreads > .comment-thread', (els) => els.map((e) => e.dataset.id))).join() === 'c3,c2,c1', 'open threads, newest first');
      check(await page.$$eval('#commentThreads > .comment-thread', (els) => els.every((e) => e.classList.contains('is-new') && e.querySelector('.c-new'))), 'other people’s comments are new the first time');
      const box = await page.$eval('#resolvedThreads', (d) => ({ hidden: d.hidden, open: d.open, sum: d.querySelector('summary').textContent }));
      check(!box.hidden && !box.open && box.sum === 'Resolved (2)', `resolved threads are tucked away (${box.sum})`);
      await page.click('#resolvedThreads > summary');
      check((await page.$$eval('#resolvedThreads .comment-thread', (els) => els.map((e) => e.dataset.id))).join() === 'c5,c4', 'resolved threads, latest activity first');
      check((await texts(page, `${T('c4')} .c-act`)).join('|') === 'marked resolved|reopened|marked resolved', 'resolving and reopening show in the thread');
      check(await page.$eval(`${T('c4')} .c-reply`, (r) => r.hidden), 'no reply box on a resolved thread');
      check((await text(page, `${T('c2')} .c-quote`)) === 'billed for the full load', 'the text a comment is on shows as a quote');
      check((await text(page, `${T('c1')} > .c-body > .c-head .c-time`)) === '12 min ago', `relative times (${await text(page, `${T('c1')} > .c-body > .c-head .c-time`)})`);

      // A comment's map element.
      const chip1 = await page.$eval(`${T('c1')} .c-target`, (b) => ({ tag: b.tagName, sel: b.dataset.select, text: b.textContent }));
      check(chip1.tag === 'BUTTON' && chip1.sel === 'cap-claim-settlement' && chip1.text === 'Capability · Claim Settlement', `a comment about a capability links to it (${chip1.text})`);
      const chip3 = await page.$eval(`${T('c3')} .c-target`, (b) => ({ tag: b.tagName, missing: b.classList.contains('is-missing'), text: b.textContent }));
      check(chip3.tag === 'SPAN' && chip3.missing && chip3.text === 'Unit · Returns Desk', 'an element that isn’t on the map is named, not linked');
      check((await page.$eval(`${T('c5')} .c-target`, (b) => b.dataset.select)) === 'stg-settle-claim', 'a resolved thread about a stage links to it');
      await page.click(`${T('c1')} .c-target`);
      check(await settles(page.waitForFunction(() => document.querySelector('.details .det-name')?.textContent === 'Claim Settlement', null, { timeout: 2000 })), 'its link selects the capability on the map');
      await page.waitForSelector('#sideComments:not([hidden]) .comment-thread[data-id="c1"]');
      check((await page.$$eval('#sideComments .comment-thread', (els) => els.map((e) => e.dataset.id))).join() === 'c1', 'the side panel shows the comments on what is selected');
      check((await page.getAttribute('#sideCommentText', 'placeholder')) === 'Comment on Claim Settlement…', 'its comment box names it');

      // Commenting on the selected element, and a draft per element.
      await page.fill('#sideCommentText', 'Settlement needs the insurer’s reference number.');
      await page.click('#sideCommentSend');
      await page.waitForFunction(() => document.querySelectorAll('#sideComments .comment-thread').length === 2);
      const sideCall = (await collabCalls(page)).filter((c) => c[0] === 'comment').at(-1);
      check(sideCall?.[1] === 'Settlement needs the insurer’s reference number.' && sideCall?.[2]?.type === 'capability' && sideCall?.[2]?.name === 'Claim Settlement', `a comment from the side panel is about the element (${JSON.stringify(sideCall?.[2])})`);
      check((await page.$eval('#sideCommentText', (t) => t.value)) === '', 'the side comment box empties once sent');
      check((await page.$$eval('#commentThreads [data-select="cap-claim-settlement"]', (els) => els.length)) === 2 && (await text(page, '#calltab-comments .tab-count')) === '4', 'and it shows in Comments with its element');
      await page.fill('#sideCommentText', 'A draft about Claim Settlement');
      await page.click(`${T('c5')} .c-target`);
      await page.waitForFunction(() => document.querySelector('.details .det-name')?.textContent === 'Settle Claim');
      check((await page.$eval('#sideCommentText', (t) => t.value)) === '' && (await page.getAttribute('#sideCommentText', 'placeholder')) === 'Comment on Settle Claim…', 'another element has its own comment box');
      check((await page.$$eval('#sideComments .comment-thread', (els) => els.map((e) => e.dataset.id))).join() === 'c5', 'with its own threads, resolved ones too');
      await page.click(`${T('c1')} .c-target`);
      await page.waitForFunction(() => document.querySelector('.details .det-name')?.textContent === 'Claim Settlement');
      check((await page.$eval('#sideCommentText', (t) => t.value)) === 'A draft about Claim Settlement', 'going back brings the draft back');
      await page.fill('#sideCommentText', '');

      // Reply, resolve, reopen, comment.
      await page.fill(`${T('c2')} .c-reply-text`, 'Yes: finance can raise the credit today.');
      await page.click(`${T('c2')} [data-reply-send]`);
      await page.waitForFunction((sel) => document.querySelectorAll(`${sel} .c-reply-item`).length === 1, T('c2'));
      check((await text(page, `${T('c2')} .c-reply-item .c-who`)) === 'Sam Lee' && (await page.$eval(`${T('c2')} .c-reply-text`, (t) => t.value)) === '', 'a reply shows under its comment, and its box empties');
      await page.click(`${T('c2')} [data-resolve]`);
      await page.waitForSelector(`#resolvedThreads ${T('c2').replace('#callComments ', '')}`);
      check((await text(page, '#resolvedThreads > summary')) === 'Resolved (3)' && (await text(page, '#calltab-comments .tab-count')) === '3', 'Resolve moves a thread to Resolved');
      await page.click(`${T('c4')} [data-reopen]`);
      await page.waitForSelector('#commentThreads > .comment-thread[data-id="c4"]');
      check((await texts(page, `${T('c4')} .c-act`)).at(-1) === 'reopened' && !(await page.$eval(`${T('c4')} .c-reply`, (r) => r.hidden)), 'Reopen brings it back, with a reply box');
      const NEW_COMMENT = 'Next step: Priya confirms the $5,000 limit with finance.';
      await page.fill('#commentText', NEW_COMMENT);
      await page.press('#commentText', 'Control+Enter');
      await page.waitForFunction((t) => document.querySelector('#commentThreads > .comment-thread:first-child .c-text')?.textContent === t, NEW_COMMENT);
      const mine = await page.$eval('#commentThreads > .comment-thread:first-child', (e) => ({ who: e.querySelector('.c-who').textContent, you: Boolean(e.querySelector('.c-you')), isNew: e.classList.contains('is-new') }));
      check(mine.who === 'Sam Lee' && mine.you && !mine.isNew && (await page.$eval('#commentText', (t) => t.value)) === '', 'Ctrl+Enter comments; yours shows first, as yours');
      const FAIL = 'Smile & Wave can’t add comments to this doc. Ask its owner for comment access.';
      await page.evaluate((m) => { window.__collab.failNext = m; }, FAIL);
      await page.fill('#commentText', 'This one does not go through.');
      await page.click('#commentSend');
      await page.waitForSelector('#commentError:not([hidden])');
      check((await text(page, '#commentError')) === FAIL && (await page.$eval('#commentText', (t) => t.value)) === 'This one does not go through.', 'a comment that fails says why and keeps its text');
      await page.fill('#commentText', '');

      // Typing a reply while others write: focus and text hold.
      await page.click(`${T('c1')} .c-reply-text`);
      await page.keyboard.type('Draft re');
      await page.evaluate(() => {
        const link = window.__collab.last;
        const comments = structuredClone(link.state.comments);
        comments.find((c) => c.id === 'c1').replies.push({ id: 'c1-r9', author: 'Priya Shah', me: false, at: Date.now(), text: 'Over $5,000 it goes to the claims lead; under it, the desk signs.', action: '' });
        link.remote({ comments, people: [...link.state.people, { id: 'here-jordan', name: 'Jordan Wu', role: 'guest', me: false }] });
      });
      await page.waitForFunction((sel) => document.querySelectorAll(`${sel} .c-reply-item`).length === 2 && document.querySelectorAll('#presence .face').length === 4, T('c1'));
      const held = await page.evaluate((sel) => ({ focused: document.activeElement === document.querySelector(`${sel} .c-reply-text`), value: document.activeElement?.value, pos: document.activeElement?.selectionStart }), T('c1'));
      check(held.focused && held.value === 'Draft re' && held.pos === 8, `a reply being typed keeps its focus and text while others write (${JSON.stringify(held)})`);
      await page.keyboard.type('ad, thanks');
      check((await page.$eval(`${T('c1')} .c-reply-text`, (t) => t.value)) === 'Draft read, thanks', 'and typing carries on where it was');
      await page.fill(`${T('c1')} .c-reply-text`, '');

      // More than five people: four faces and "+n".
      await page.evaluate(() => {
        const link = window.__collab.last;
        const more = ['Morgan Lee', 'Casey Tran', 'Riley Fox'].map((name, i) => ({ id: `here-x${i}`, name, role: 'guest', me: false }));
        link.remote({ people: [...link.state.people, ...more] });
      });
      await page.waitForFunction(() => document.querySelector('#presence .face-more')?.textContent === '+3');
      check((await page.$$eval('#presence .face:not(.face-more)', (els) => els.length)) === 4 && /Riley Fox/.test(await page.getAttribute('#presence .face-more', 'title')), 'past five people: four faces, then “+3” naming the rest');
      await page.screenshot({ path: path.join(OUT, 'together-crowd-light-1280.png') });

      // What comes out of the docs is text, never markup.
      await page.evaluate(() => {
        const link = window.__collab.last;
        link.remote({ comments: [...link.state.comments, {
          id: 'cx', postId: 'cx-p', author: '<img src=x onerror="window.__xss=1">', me: false, at: Date.now() - 1000,
          text: '<img src=x onerror="window.__xss=2"><b>bold</b>', action: '', status: 'open', quote: '<script>window.__xss=3</script>',
          target: { type: 'capability', name: '<i>Claim</i>' }, replies: [],
        }] });
      });
      await page.waitForSelector(T('cx'));
      await page.waitForTimeout(100);
      const safe = await page.evaluate((sel) => ({ xss: window.__xss, tags: document.querySelectorAll(`${sel} img, ${sel} b, ${sel} i, ${sel} script`).length, text: document.querySelector(`${sel} .c-text`).textContent }), T('cx'));
      check(!safe.xss && safe.tags === 0 && safe.text === '<img src=x onerror="window.__xss=2"><b>bold</b>', `comments show as text, never as markup (${safe.tags} tags)`);
      await page.evaluate(() => { const link = window.__collab.last; link.remote({ comments: link.state.comments.filter((c) => c.id !== 'cx') }); });
      await page.waitForSelector(T('cx'), { state: 'detached' });

      // A comment that comes in while Notes shows.
      await page.click('#calltab-notes');
      await page.evaluate(() => {
        const link = window.__collab.last;
        link.remote({ comments: [...link.state.comments, { id: 'c6', postId: 'c6-p', author: 'Alex Kim', me: false, at: Date.now(), text: 'The insurer wants the photos by Friday.', action: '', status: 'open', quote: '', target: null, replies: [] }] });
      });
      check(await settles(page.waitForSelector('#calltab-comments .tab-dot:not([hidden])', { timeout: 2000 })), 'a comment that comes in while Notes shows puts a dot on Comments');
      await page.click('#calltab-comments');
      const marks = await page.$$eval('#commentThreads > .comment-thread', (els) => els.filter((e) => e.classList.contains('is-new')).map((e) => e.dataset.id));
      check(marks.join() === 'c6', `only what came in since you last looked is new (${marks.join(', ')})`);
      check(Number(await page.evaluate((id) => localStorage.getItem(`sawCommentsSeen:${id}`), NOTES_ID)) > 0, 'what you have seen is remembered for this doc');

      // Team notes: type while someone else edits.
      await page.click('#calltab-notes');
      await page.$eval('#teamNotesSec', (e) => e.scrollIntoView({ block: 'center' }));
      const tn = await page.evaluate(() => {
        const ta = document.getElementById('teamNotes');
        const hint = document.getElementById('teamNotesHint');
        return { hint: hint.textContent, hintShown: !hint.hidden, ro: ta.readOnly, value: ta.value, below: Boolean(document.querySelector('#callNotes .notes-ai ~ #teamNotesSec')) };
      });
      check(tn.hint === 'Everyone on the doc can type here' && tn.hintShown && !tn.ro && tn.value === TEAM_NOTES && tn.below, 'team notes, below the AI notes, for everyone on the doc');
      await page.focus('#teamNotes');
      await page.$eval('#teamNotes', (t) => t.setSelectionRange(t.value.length, t.value.length));
      await page.keyboard.type('\n• Sam: call the insurer');
      check((await text(page, '#teamNotesState')) === 'Saving…', 'typing shows Saving…');
      const typed = await page.$eval('#teamNotes', (t) => ({ value: t.value, pos: t.selectionStart }));
      const PREFIX = 'Monday 7 Dec\n';
      await page.evaluate((p) => { const link = window.__collab.last; link.remoteNotes(p + link.state.teamNotes.text); }, PREFIX);
      await page.waitForFunction((p) => document.getElementById('teamNotes').value.startsWith(p), PREFIX);
      const moved = await page.evaluate(() => { const ta = document.getElementById('teamNotes'); return { focused: document.activeElement === ta, start: ta.selectionStart, end: ta.selectionEnd }; });
      check(moved.focused && moved.start === typed.pos + PREFIX.length && moved.end === moved.start, `someone else’s edit above keeps your caret where you were (${typed.pos} → ${moved.start})`);
      await page.keyboard.type(' by Friday');
      const final = await page.$eval('#teamNotes', (t) => t.value);
      check(final === `${PREFIX}${TEAM_NOTES}\n• Sam: call the insurer by Friday`, 'and your typing carries on there');
      check(await settles(page.waitForFunction(() => document.getElementById('teamNotesState').textContent === 'Saved', null, { timeout: 4000 })), 'Saving… turns to Saved');
      check((await collabCalls(page)).filter((c) => c[0] === 'editNotes').at(-1)?.[1] === final, 'each edit goes to the doc');
      await page.keyboard.type('!');
      await page.$eval('#teamNotes', (t) => t.blur());
      check(await settles(page.waitForFunction(() => window.__collab.calls.some((c) => c[0] === 'flushNotes' && String(c[1]).endsWith('Friday!')), null, { timeout: 400 })), 'leaving team notes saves them at once');
      await page.screenshot({ path: path.join(OUT, 'together-team-notes-typed-light-1280.png') });

      // Share.
      await page.click('#share');
      await page.waitForFunction(() => document.querySelectorAll('#shareList .share-row').length === 3);
      const rows = await page.$$eval('#shareList .share-row', (els) => els.map((e) => ({ who: e.querySelector('.share-name').textContent, role: e.querySelector('.share-role').textContent, remove: Boolean(e.querySelector('[data-unshare]')) })));
      check(rows.map((r) => r.who).join('|') === 'Sam Lee|Alex Kim|Priya Shah', `Share lists the owner first, then by name (${rows.map((r) => r.who).join(', ')})`);
      check(rows.map((r) => r.role).join('|') === 'Owner|Can comment|Can edit', 'with what each can do');
      check(rows.map((r) => r.remove).join() === 'false,true,true', 'everyone but the owner can be removed');
      check(await page.$eval('#shareNotify', (c) => c.checked), 'emailing a note is on by default');
      check((await page.$$eval('#shareRole option', (o) => o.map((x) => x.value))).join() === 'writer,commenter,reader', 'three kinds of access');
      check(await page.evaluate(() => document.activeElement?.id === 'shareEmail'), 'the email box has the focus');
      check(!(await hidden(page, '#shareJoin')) && (await text(page, '#shareJoinUrl')) === joinLink(NOTES_ID), `Share shows the Join in the browser link (${await text(page, '#shareJoinUrl')})`);
      check(/any browser, on a phone too: no install/.test(await text(page, '#shareJoin')), 'and says who can use it');
      await page.fill('#shareEmail', 'jordan');
      await page.click('#shareSend');
      check((await text(page, '#shareStatus')) === 'Enter an email address.' && (await page.$eval('#shareStatus', (e) => e.classList.contains('is-error'))), 'a bad address is caught before Google');
      await page.fill('#shareEmail', 'jordan.wu@example.com');
      await page.selectOption('#shareRole', 'commenter');
      await page.click('#shareSend');
      await page.waitForFunction(() => document.querySelectorAll('#shareList .share-row').length === 4);
      const shared = (await collabCalls(page)).find((c) => c[0] === 'share');
      check(shared?.[1] === NOTES_ID && shared?.[2]?.email === 'jordan.wu@example.com' && shared?.[2]?.role === 'commenter' && shared?.[2]?.notify === true && shared?.[2]?.message === shareMessage('Sam Lee', { join: joinLink(NOTES_ID) }) && shared[2].message.includes(joinLink(NOTES_ID)), `sharing shares the call notes doc, with the note (${JSON.stringify(shared?.[2])})`);
      check((await collabCalls(page)).some((c) => c[0] === 'addPermission' && c[1] === WS_ID && c[2] === 'jordan.wu@example.com'), 'and the workspace doc alike');
      check((await text(page, '#shareStatus')) === 'Shared with jordan.wu@example.com (can comment).', 'and says so');
      await page.screenshot({ path: path.join(OUT, 'together-share-added-light-1280.png') });
      await page.click('#shareList [data-unshare="perm-alex"]');
      await page.waitForFunction(() => document.querySelectorAll('#shareList .share-row').length === 3);
      check((await collabCalls(page)).some((c) => c[0] === 'unshare' && c[1] === NOTES_ID && c[2] === 'perm-alex') && (await text(page, '#shareStatus')) === 'Alex Kim no longer has access.', 'removing someone stops sharing with them');
      await page.click('#copyLink');
      await waitText(page, '#shareStatus', 'Link copied. Send it to the people you shared the call with.');
      check((await page.evaluate(() => navigator.clipboard.readText())) === docUrl(NOTES_ID), 'Copy link copies the call notes doc’s link');
      await page.click('#copyJoin');
      await waitText(page, '#shareStatus', 'Join link copied. Anyone you shared the call with can open it in a browser.');
      check((await page.evaluate(() => navigator.clipboard.readText())) === joinLink(NOTES_ID), 'Copy copies the join link');
      await page.click('#shareDialog .dialog-foot [data-close]');
      check(!(await page.$eval('#shareDialog', (d) => d.open)), 'Done closes Share');
      await page.keyboard.press('Escape');
      check((await page.$eval('.details .det-name', (e) => e.textContent).catch(() => '')) === '', 'Escape outside a text box still clears the selection');

      // The call ends: Follow comes back, comments stay.
      await page.evaluate(async () => {
        const { data, session } = window.__store;
        await session.set({ callView: { ...data.session.callView, state: 'ended', endedAt: data.session.callView.startedAt + 412000 } });
      });
      await page.waitForFunction(() => !document.getElementById('follow').hidden);
      check(!(await hidden(page, '#share')) && (await collabCalls(page)).filter((c) => c[0] === 'createLink').length === 1, 'after the call: Follow shows, and the same doc stays linked');
      await context.close();
    }

    // 6c. Following Priya's call.
    {
      const { context, page } = await openCollab({ local: followLocal(), seed: { states: { [FOLLOW_ID]: followState(Date.now()) } } });
      await followReady(page);
      check(!(await hidden(page, '#followBanner')) && (await text(page, '#followWho')) === 'Following Priya Shah’s call' && (await text(page, '#followTitle')) === DOC_TITLE, `following: the banner says whose call (${await text(page, '#followWho')} · ${await text(page, '#followTitle')})`);
      check(await page.$eval('#followState', (e) => e.hidden), 'following: no trouble to report');
      const made = (await collabCalls(page)).find((c) => c[0] === 'createLink')?.[1];
      check(made?.notesId === FOLLOW_ID && made?.role === 'guest' && !made?.workspaceId, 'following: the link reads the shared doc, as a guest');
      check((await texts(page, '#callNotes .notes-sec h3')).join('|') === 'Summary|Decisions|Action items|Open questions|Mood', 'following: the host’s AI notes show');
      check(/^Live · since (?:[^·]+, )?\d\d:\d\d · meet\.google\.com$/.test(await text(page, '#callMetaText')), 'following: the host’s call shows as live');
      const opts = await page.$$eval('#discussion option', (o) => o.map((x) => x.value));
      check(opts.length === 1 && opts[0] === LIVE_ID, `following: the map is the followed call’s part only (${opts.length} discussion)`);
      check((await page.$$eval('#presence .face', (els) => els.length)) === 3 && (await page.$eval('#presence .face.is-host', (e) => e.dataset.person)) === 'here-priya', 'following: who is here, the host marked');
      check((await hidden(page, '#share')) && (await hidden(page, '#follow')), 'following: no Share or Follow');
      await tab(page, 'boundary');
      check(!(await page.$('[data-delete]')), 'following: nothing on the map can be deleted');
      await tab(page, 'streams');

      await page.click('#calltab-transcript');
      await page.waitForSelector('#callTranscript .tl-row');
      const rows = await page.$$eval('#callTranscript .tl-row', (els) => els.map((e) => ({ self: e.classList.contains('is-self'), who: e.querySelector('.tl-who')?.textContent || '' })));
      check(rows.length === callFix.lines.length, `following: every shared line is drawn (${rows.length})`);
      check(!rows.some((r) => r.self) && rows.some((r) => r.who === 'Priya Shah') && !rows.some((r) => r.who === 'You'), 'following: the host’s own lines show under their name, not as yours');
      check((await page.$$('#callTranscript .tl-said')).length > 0, 'following: what was actually said shows, as in the host’s doc');
      const more = [...lines(), { at: LIVE.startedAt + 400000, id: 'cap-99', speakerLabel: 'Speaker 2', original: 'And the photos go to the insurer today.', polite: 'And the photos go to the insurer today.', heat: 0.4 }];
      await page.evaluate((snap) => window.__collab.last.remote({ snapshot: snap }), followSnap(Date.now(), more));
      check(await settles(page.waitForFunction(() => document.querySelector('#callTranscript .tl-row:last-child .tl-text')?.textContent === 'And the photos go to the insurer today.', null, { timeout: 2000 })), 'following: the host’s new lines come in');
      check((await text(page, '#calltab-transcript .tab-count')) === String(more.length), 'following: the transcript tab counts them');

      await page.click('#openDoc');
      await page.click('#followOpenDoc');
      const opened = await page.evaluate(() => window.__opened.slice());
      check(opened.length === 2 && opened.every((u) => u === docUrl(FOLLOW_ID)), `following: both Google Doc buttons open the followed doc (${opened.join(', ')})`);
      check((await page.evaluate(() => window.__store.data.local.workspaceFollow?.title)) === DOC_TITLE, 'following: the doc’s title is remembered');

      await page.click('#calltab-notes');
      const tn = await page.evaluate(() => {
        const st = document.getElementById('teamNotesState');
        return { ro: document.getElementById('teamNotes').readOnly, text: st.textContent, kind: st.dataset.kind, hintHidden: document.getElementById('teamNotesHint').hidden };
      });
      check(tn.ro && tn.kind === 'readonly' && tn.text === READ_ONLY_WHY && tn.hintHidden, `following: read-only team notes say why (${tn.text})`);
      await page.focus('#teamNotes');
      await page.keyboard.type('x');
      check(!(await collabCalls(page)).some((c) => c[0] === 'editNotes') && (await page.$eval('#teamNotes', (t) => t.value)) === TEAM_NOTES, 'following: read-only team notes stay as they are');
      await page.$eval('#teamNotesSec', (e) => e.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: path.join(OUT, 'together-following-team-notes-light-1280.png') });

      await page.click('#calltab-comments');
      await commentsReady(page, 2);
      await page.fill('#commentText', 'Following along. Can we see the photos?');
      await page.click('#commentSend');
      check(await settles(page.waitForFunction(() => [...document.querySelectorAll('#commentThreads .c-text')].some((p) => p.textContent === 'Following along. Can we see the photos?'), null, { timeout: 2000 })), 'following: you can comment');
      await page.click(`${T('f1')} .c-target`);
      check(await settles(page.waitForFunction(() => document.querySelector('.details .det-name')?.textContent === 'Claim Settlement', null, { timeout: 2000 })), 'following: a comment’s element link works on the followed map');
      await page.screenshot({ path: path.join(OUT, 'together-following-comments-light-1280.png') });

      await page.click('#stopFollowing');
      await page.waitForFunction(() => document.getElementById('followBanner').hidden);
      await page.click('#calltab-notes');
      await page.waitForSelector('#callNotes .call-empty');
      await page.waitForFunction((n) => document.querySelectorAll('#discussion option').length === n, sample.discussions.length);
      const stopped = await page.evaluate(() => ({
        key: 'workspaceFollow' in window.__store.data.local,
        discussions: document.querySelectorAll('#discussion option').length,
        empty: document.querySelector('#callNotes .call-empty h3')?.textContent,
        follow: !document.getElementById('follow').hidden,
        presence: document.getElementById('presence').hidden,
        following: document.body.classList.contains('is-following'),
      }));
      check(!stopped.key && !stopped.following, 'Stop following forgets the call');
      check(stopped.discussions === sample.discussions.length && stopped.empty === 'No call yet' && stopped.follow && stopped.presence, `and the workspace is your own again (${JSON.stringify(stopped)})`);
      check((await collabCalls(page)).some((c) => c[0] === 'stop' && c[1] === FOLLOW_ID), 'and the followed doc is let go');
      await tab(page, 'boundary');
      check(Boolean(await page.$('[data-delete]')), 'and your own map can be changed again');
      await page.screenshot({ path: path.join(OUT, 'together-stopped-light-1280.png') });
      await context.close();
    }

    // 6d. Following before the host has shared anything, then a doc with nothing to follow.
    {
      const { context, page } = await openCollab({ local: followLocal(DOC_TITLE), seed: { states: { [FOLLOW_ID]: followState(Date.now(), { snapshot: { v: 1, kind: 'saw-workspace', at: 0 } }) } } });
      await waitText(page, '#followState', 'Waiting for Priya Shah to share the call…');
      check((await text(page, '#callNotes .call-empty h3')) === 'Waiting for Priya Shah to share the call…', 'waiting: the call column waits for the host');
      await page.screenshot({ path: path.join(OUT, 'together-waiting-light-1280.png') });
      await page.evaluate((snap) => window.__collab.last.remote({ snapshot: snap }), followSnap(Date.now()));
      await page.waitForSelector('#callNotes .notes-sec h3');
      check(await page.$eval('#followState', (e) => e.hidden), 'waiting: once shared, the call shows and the banner settles');
      await context.close();
    }
    {
      const MISSING = "This call can't be followed: the host turned following off for it, or started it before Smile & Wave 1.6. Its comments and team notes still work here.";
      const { context, page } = await openCollab({ scheme: 'dark', local: followLocal(), seed: { states: { [FOLLOW_ID]: followState(Date.now(), { status: 'missing', snapshot: null, workspace: null, people: [], error: MISSING }) } } });
      await waitText(page, '#followState', MISSING);
      check((await page.$eval('#followState', (e) => e.dataset.kind)) === 'error', 'missing: the banner says why there is nothing to follow');
      check((await text(page, '#callNotes .call-empty h3')) === 'This call can’t be followed live', 'missing: so does the call column');
      await page.click('#calltab-comments');
      await commentsReady(page, 2);
      check(!(await page.$eval('#commentText', (t) => t.disabled)), 'missing: comments on its doc still work');
      await page.screenshot({ path: path.join(OUT, 'together-missing-dark-1280.png') });
      await context.close();
    }

    // 6d2. What the audit of 1.6.0 found. The host hears when followers stop getting updates.
    {
      const TROUBLE = "People following the call aren't getting updates: Google Docs asked Smile & Wave to slow down. Trying again shortly.";
      const s = ownSession();
      const session = { ...s, callView: { ...s.callView, doc: { ...s.callView.doc, trouble: TROUBLE } } };
      const { context, page } = await openCollab({ session, seed: { states: { [NOTES_ID]: ownState(Date.now()) }, shares: SHARES } });
      await page.waitForSelector('#share.has-trouble');
      check((await page.$eval('#share', (b) => b.title)) === TROUBLE, 'host trouble: the Share button says followers aren’t getting updates');
      check(await settles(waitText(page, '#toast', TROUBLE)), 'host trouble: a toast says so');
      await page.click('#share');
      await page.waitForSelector('#shareDialog[open] #shareTrouble:not([hidden])');
      check((await text(page, '#shareTrouble')) === TROUBLE, 'host trouble: so does Share');
      await page.screenshot({ path: path.join(OUT, 'together-host-trouble-light-1280.png') });
      await page.evaluate(async () => {
        const { data, session } = window.__store;
        await session.set({ callView: { ...data.session.callView, doc: { ...data.session.callView.doc, trouble: '' } } });
      });
      await page.waitForFunction(() => !document.getElementById('share').classList.contains('has-trouble'));
      check(await hidden(page, '#shareTrouble'), 'host trouble: gone once followers get updates again');
      await context.close();
    }
    // A call nobody can follow live: Share promises only the doc.
    {
      const s = ownSession();
      const session = { ...s, callView: { ...s.callView, doc: { ...s.callView.doc, workspaceId: '' } } };
      const { context, page } = await openCollab({ session, seed: { states: { [NOTES_ID]: { ...ownState(Date.now()), workspace: null } }, shares: SHARES } });
      await commentsReady(page, 3);
      await page.click('#share');
      await page.waitForFunction(() => document.querySelectorAll('#shareList .share-row').length === 3);
      const lede = await text(page, '#shareLede');
      check(/can’t be followed live/.test(lede) && !/can follow/.test(lede) && !/Follow a shared call/.test(await text(page, '#shareHint')), `no workspace: Share promises no following (${lede})`);
      check(await hidden(page, '#shareJoin'), 'no workspace: no Join in the browser link');
      await page.fill('#shareEmail', 'jordan.wu@example.com');
      await page.click('#shareSend');
      await page.waitForFunction(() => document.querySelectorAll('#shareList .share-row').length === 4);
      const shared = (await collabCalls(page)).find((c) => c[0] === 'share');
      check(shared?.[2]?.message === shareMessage('Sam Lee', { follow: false }), `no workspace: nor does its email (${shared?.[2]?.message})`);
      check(!(await collabCalls(page)).some((c) => c[0] === 'addPermission'), 'no workspace: only the notes doc is shared');
      check(await page.evaluate(() => document.activeElement?.id === 'shareEmail'), 'Share: ready for the next person');
      await page.screenshot({ path: path.join(OUT, 'together-share-no-follow-light-1280.png') });
      await context.close();
    }
    // A host gone quiet mid-call, then access taken away.
    {
      const { context, page } = await openCollab({ local: followLocal(), seed: { states: { [FOLLOW_ID]: followState(Date.now(), { seenAt: Date.now() - 5 * 60000 }) } } });
      await followReady(page);
      await page.waitForFunction(() => /^Nothing new from Priya Shah’s Smile & Wave for 5 minutes/.test(document.getElementById('followState').textContent));
      check((await page.$eval('#followState', (e) => e.dataset.kind)) === 'warn', 'quiet host: followers are told the call may have stopped updating');
      await page.screenshot({ path: path.join(OUT, 'together-host-quiet-light-1280.png') });
      await page.click('#calltab-comments');
      await commentsReady(page, 2);
      await page.fill('#commentText', 'Is anyone still there?');
      await page.focus('#commentText');
      await page.keyboard.press('Control+Enter');
      await page.waitForFunction(() => document.getElementById('commentText').value === '' && !document.getElementById('commentText').disabled);
      check(await page.evaluate(() => document.activeElement?.id === 'commentText'), 'after sending a comment the focus stays in the box');
      const GONE = 'You no longer have access to this call: the host stopped sharing it with you, or deleted it.';
      await page.evaluate((error) => window.__collab.last.remote({ status: 'lost', snapshot: null, comments: [], commentsOn: false, canComment: false, error }), GONE);
      await waitText(page, '#followState', GONE);
      check((await page.$eval('#followState', (e) => e.dataset.kind)) === 'error', 'access gone: the banner says so');
      check((await text(page, '#commentWhy')) === GONE && (await page.$eval('#commentText', (t) => t.disabled)), 'access gone: so does Comments, and nothing can be sent');
      await context.close();
    }
    // Someone who may only view the doc: told why there are no comments.
    {
      const VIEW_ONLY = "You can only view this call's doc, so Google doesn't show you its comments. Ask the host for comment access.";
      const { context, page } = await openCollab({ local: followLocal(), seed: { states: { [FOLLOW_ID]: followState(Date.now(), { comments: [], commentsOn: false, commentsWhy: VIEW_ONLY, canComment: false }) } } });
      await followReady(page);
      await page.click('#calltab-comments');
      await waitText(page, '#commentWhy', VIEW_ONLY);
      check(await page.$eval('#commentText', (t) => t.disabled), 'view only: Comments says why, and can’t be sent');
      await context.close();
    }

    // 6e. Following from the empty workspace: a bad link, then a good one.
    {
      const { context, page } = await openCollab({ seed: { states: { [FOLLOW_ID]: followState(Date.now()) } } });
      await page.waitForSelector('#callNotes .call-empty [data-follow]');
      check(!(await hidden(page, '#follow')) && /watch someone else’s call/.test(await text(page, '#callNotes .call-empty')), 'no call: Follow is offered in the toolbar and where the call would be');
      await page.click('#callNotes [data-follow]');
      await page.waitForSelector('#followDialog[open] #followForm:not([hidden])');
      check(await page.evaluate(() => document.activeElement?.id === 'followLink'), 'Follow: the link box has the focus');
      await page.screenshot({ path: path.join(OUT, 'together-follow-dialog-light-1280.png') });
      await page.fill('#followLink', 'https://example.com/not-a-doc');
      await page.click('#followGo');
      check(/doesn’t look like a Google Docs link/.test(await text(page, '#followError')) && (await page.$eval('#followDialog', (d) => d.open)), 'Follow: a link that isn’t a Google Doc is caught');
      await page.fill('#followLink', docUrl(FOLLOW_ID));
      await page.press('#followLink', 'Enter');
      await page.waitForFunction(() => !document.getElementById('followDialog').open);
      await followReady(page);
      check((await page.evaluate(() => window.__store.data.local.workspaceFollow?.link)) === docUrl(FOLLOW_ID), 'Follow: the link is saved');
      check(await page.evaluate(() => document.activeElement?.id === 'followBanner'), 'Follow: the focus goes to the banner, not the page');
      check(!(await hidden(page, '#followBanner')) && (await page.$$eval('#discussion option', (o) => o.length)) === 1, 'Follow: the call shows, with its banner and its map');
      await context.close();
    }

    // 6f. Not connected to Google; the desktop app; no Google Doc.
    {
      const session = { ...ownSession({ state: 'ended', endedAt: LIVE.startedAt + 412000 }), enterpriseMapLive: { ...live(Date.now()), state: 'ended' } };
      const { context, page } = await openCollab({ session, seed: { google: 'not-connected' } });
      await page.click('#calltab-comments');
      await page.waitForSelector('#commentWhy [data-settings="notes"]');
      const c = await page.evaluate(() => ({ ta: document.getElementById('commentText').disabled, send: document.getElementById('commentSend').disabled, why: document.getElementById('commentWhy').textContent }));
      check(c.ta && c.send && /Connect your Google account/.test(c.why) && !/null/.test(c.why), `not connected: Comments says how to connect (${c.why})`);
      await page.click('#commentWhy [data-settings="notes"]');
      check((await page.evaluate(() => window.__opened)).some((u) => /options\/options\.html#notes$/.test(u)), 'not connected: its button opens the live notes settings');
      check(await hidden(page, '#teamNotesSec'), 'not connected: no team notes');
      await page.screenshot({ path: path.join(OUT, 'together-not-connected-light-1280.png') });
      await page.click('#share');
      await page.waitForSelector('#shareDialog[open] #shareConnect:not([hidden]) [data-settings="notes"]');
      check((await hidden(page, '#shareBody')) && /^Connect your Google account.*Open settings$/.test(await text(page, '#shareConnect')), `not connected: Share says how to connect (${await text(page, '#shareConnect')})`);
      await page.screenshot({ path: path.join(OUT, 'together-share-not-connected-light-1280.png') });
      await page.click('#shareDialog .dialog-head [data-close]');
      await page.click('#follow');
      await page.waitForSelector('#followDialog[open] #followWhy:not([hidden]) [data-settings="notes"]');
      check((await hidden(page, '#followForm')) && /^Connect your Google account.*Open settings$/.test(await text(page, '#followWhy')), `not connected: Follow says how to connect (${await text(page, '#followWhy')})`);
      await context.close();
    }
    {
      const { context, page } = await openCollab({ seed: { google: 'desktop' } });
      await page.click('#follow');
      await page.waitForSelector('#followDialog[open] #followWhy:not([hidden])');
      await settles(page.waitForFunction(() => !/Checking/.test(document.getElementById('followWhy').textContent), null, { timeout: 2000 }));
      const why = await text(page, '#followWhy');
      check((await hidden(page, '#followForm')) && /needs the Smile & Wave Chrome extension/.test(why) && /desktop app can only open Google Docs it made\.$/.test(why), `desktop: Follow says why it can’t (${why})`);
      await page.screenshot({ path: path.join(OUT, 'together-desktop-follow-light-1280.png') });
      await page.click('#followDialog .dialog-head [data-close]');
      await page.evaluate((link) => window.__store.local.set({ workspaceFollow: { link, title: '', at: Date.now() } }), docUrl(FOLLOW_ID));
      await page.waitForFunction(() => /Chrome extension/.test(document.getElementById('followState').textContent));
      check((await text(page, '#callNotes .call-empty h3')) === 'Can’t follow this call' && !(await collabCalls(page)).some((c) => c[0] === 'createLink'), 'desktop: a followed call says it can’t show here, and nothing is read');
      await context.close();
    }
    {
      const s = callSession();
      const { context, page } = await openCollab({ session: { enterpriseMapLive: live(Date.now()), ...s, callView: { ...s.callView, doc: null } } });
      await page.click('#calltab-comments');
      await page.waitForSelector('#commentWhy [data-settings="notes"]');
      check(/Comments live in the call’s Google Doc/.test(await text(page, '#commentWhy')) && (await page.$eval('#commentText', (t) => t.disabled)), 'no doc: Comments says where comments live and how to turn them on');
      check((await hidden(page, '#share')) && !(await collabCalls(page)).some((c) => c[0] === 'pageGoogle'), 'no doc: no Share, and Google isn’t asked');
      await page.screenshot({ path: path.join(OUT, 'together-no-doc-light-1280.png') });
      await context.close();
    }

    // 6g. A phone (guests open the link there): one pane at a time, picked in
    // the bar at the bottom; nothing scrolls the page sideways.
    {
      const PHONE = process.env.PHONE_OUT ? path.resolve(process.env.PHONE_OUT) : OUT;
      await mkdir(PHONE, { recursive: true });
      const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.body.scrollWidth <= innerWidth);
      const showing = (page, sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 0.5; });
      // Visible controls smaller than 40px either way.
      const small = (page, sel) => page.$$eval(sel, (els) => els.filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && (r.height < 40 || r.width < 40);
      }).map((e) => `${e.id || e.dataset.pane || e.dataset.tab || e.className || e.tagName}:${Math.round(e.getBoundingClientRect().width)}x${Math.round(e.getBoundingClientRect().height)}`));
      const pane = async (page, name) => { await page.click(`#panes [data-pane="${name}"]`); await page.waitForTimeout(100); };
      for (const [width, height] of [[390, 844], [360, 740]]) {
        const tag = `phone ${width}x${height}`;
        const shot = (name) => path.join(PHONE, `phone-${name}-${width}.png`);
        const { context, page } = await openCollab({ width, height, session: ownSession(), seed: { states: { [NOTES_ID]: ownState(Date.now()) }, shares: SHARES } });
        await commentsReady(page, 3);
        await page.waitForSelector('#callNotes .notes-sec h3');
        await page.waitForTimeout(80);
        check(await showing(page, '#panes') && await showing(page, '#callNotes') && !(await showing(page, '#view').catch(() => false)), `${tag}: the bar at the bottom, and the notes alone`);
        check(await noSideways(page), `${tag}: no sideways scroll (notes)`);
        check((await small(page, '#panes button, .head .btn, .head select, .head .segmented button')).length === 0, `${tag}: header and bar controls are at least 40px (${await small(page, '#panes button, .head .btn, .head select, .head .segmented button')})`);
        check((await text(page, '#panes [data-pane="comments"] .pane-count')) === '3', `${tag}: the bar counts open comments`);
        await page.screenshot({ path: shot('notes') });
        await page.$eval('#teamNotesSec', (e) => e.scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(60);
        await page.screenshot({ path: shot('team-notes') });

        await pane(page, 'transcript');
        await page.waitForSelector('#callTranscript .tl-row');
        check(await showing(page, '#callTranscript') && await noSideways(page), `${tag}: Transcript shows, no sideways scroll`);
        check((await page.getAttribute('#panes [data-pane="transcript"]', 'aria-pressed')) === 'true', `${tag}: the bar marks Transcript`);
        await page.screenshot({ path: shot('transcript') });

        await pane(page, 'comments');
        check(await showing(page, '#callComments') && await noSideways(page), `${tag}: Comments shows, no sideways scroll`);
        check((await small(page, '#callComments .c-target, #callComments .c-actions .link')).length === 0, `${tag}: comment controls are at least 40px (${await small(page, '#callComments .c-target, #callComments .c-actions .link')})`);
        await page.screenshot({ path: shot('comments') });
        // A comment's element opens the map with it selected.
        await page.click(`${T('c1')} .c-target`);
        await page.waitForTimeout(150);
        check((await page.evaluate(() => document.body.dataset.pane)) === 'map' && await showing(page, '#view'), `${tag}: a comment’s element opens the map`);
        // The right column is the Details pane here: the call's scope and its questions to ask next go above the map.
        const above = await page.evaluate(() => {
          const el = document.getElementById('askNext');
          const shown = Boolean(el) && !el.hidden && el.getBoundingClientRect().height > 0;
          return { shown, above: shown && el.getBoundingClientRect().bottom <= document.getElementById('tabs').getBoundingClientRect().top + 0.5, scope: el?.querySelector('.an-scope-text')?.textContent || '', questions: el ? el.querySelectorAll('.an-q').length : 0 };
        });
        check(above.shown && above.above && above.scope === LIVE.boundary.scope && above.questions === Math.min(3, LIVE.questions.length) && await noSideways(page), `${tag}: the call’s scope and its questions to ask next show above the map (${JSON.stringify(above)})`);

        for (const name of TABS) {
          if (!(await page.evaluate(() => document.body.dataset.pane === 'map'))) await pane(page, 'map');
          await page.click(`[role="tab"][data-tab="${name}"]`);
          await page.waitForSelector(`#view.view-${name}`);
          await page.waitForTimeout(150);
          check(await showing(page, '#view') && await noSideways(page), `${tag}: ${name} shows, no sideways scroll`);
          check((await small(page, '#tabs [role="tab"]')).length === 0, `${tag}: map tabs are at least 40px tall`);
          await page.screenshot({ path: shot(`map-${name}`) });
        }
        // The cross-maps scroll inside their own box (the whole map's are wide).
        await page.click('[data-scope="whole"]');
        await page.click('[role="tab"][data-tab="crossmaps"]');
        await page.waitForSelector('#view.view-crossmaps .matrix-wrap');
        const wrap = await page.$eval('.matrix-wrap', (w) => ({ fits: w.getBoundingClientRect().right <= innerWidth, scrolls: w.scrollWidth > w.clientWidth }));
        check(wrap.fits && wrap.scrolls && await noSideways(page), `${tag}: a cross-map scrolls inside its own box, not the page (${JSON.stringify(wrap)})`);
        await page.screenshot({ path: shot('map-crossmaps-whole') });
        await page.click('[data-scope="inside"]');
        await page.click('[role="tab"][data-tab="streams"]');
        await page.waitForSelector('#view.view-streams');

        await pane(page, 'side');
        check(await showing(page, '#side') && await noSideways(page), `${tag}: Details shows, no sideways scroll`);
        await page.screenshot({ path: shot('details') });

        await pane(page, 'notes');
        check(await showing(page, '#callNotes'), `${tag}: back to Notes`);
        await page.click('#share');
        await page.waitForFunction(() => document.querySelectorAll('#shareList .share-row').length === 3);
        const dlg = await page.$eval('#shareDialog', (d) => { const r = d.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; });
        check(dlg && await noSideways(page), `${tag}: Share fits the screen`);
        check((await small(page, '#shareDialog .btn, #shareDialog .icon-btn, #shareDialog input[type="email"], #shareDialog select')).length === 0, `${tag}: Share’s controls are at least 40px (${await small(page, '#shareDialog .btn, #shareDialog .icon-btn, #shareDialog input[type="email"], #shareDialog select')})`);
        await page.screenshot({ path: shot('share') });
        await page.click('#shareDialog .dialog-head [data-close]');
        await context.close();
      }
      {
        const { context, page } = await openCollab({ width: 390, height: 844, local: followLocal(), seed: { states: { [FOLLOW_ID]: followState(Date.now()) } } });
        await followReady(page);
        await page.waitForTimeout(80);
        check(await noSideways(page) && await showing(page, '#followBanner'), 'phone 390: following a call, the banner fits');
        await page.screenshot({ path: path.join(PHONE, 'phone-following-390.png') });
        await context.close();
      }
    }
  }

  await browser.close();
  server.close();
  for (const e of errors) console.log(`console error: ${e}`);
  console.log(`Screenshots in ${OUT}`);
  if (errors.length || failures.length) {
    console.log(`${failures.length} check(s) failed, ${errors.length} console error(s)`);
    process.exit(1);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
