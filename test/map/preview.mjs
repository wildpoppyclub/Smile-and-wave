// Preview and check the enterprise map window without the extension or the app.
//
//   node test/map/preview.mjs [outDir]
//
// Serves extension/ over a local http server, opens map/map.html in Playwright
// Chromium with a chrome.storage stand-in seeded from test/map/sample-map.json and a
// live state, screenshots every tab in light and dark (1280x860 and 760 wide),
// then changes the stored map and checks the page follows while selection,
// scroll and organization map positions hold. Fails on any console error.
// Screenshots go to screenshots-tmp/map/ (ignored by git) unless outDir is given.

import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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
// session areas, get/set and onChanged.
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
  const chrome = {
    runtime: { id: 'preview' },
    storage: { local: area('local'), session: area('session'), onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) } },
  };
  Object.defineProperty(window, 'chrome', { value: chrome, configurable: true, writable: true });
  window.__store = { data, local: chrome.storage.local, session: chrome.storage.session };
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const sample = JSON.parse(await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'sample-map.json'), 'utf8'));
  const LIVE_ID = [...sample.discussions].sort((a, b) => b.startedAt - a.startedAt)[0].id;
  const live = (now) => ({
    discussionId: LIVE_ID, state: 'updated', message: '', at: now - 20000,
    lastChanges: { added: ['cap-collections'], touched: ['vs-resolve-claim'], removed: [], at: now - 20000 },
  });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/map/map.html`;
  const browser = await chromium.launch();
  const errors = [];
  const failures = [];
  const check = (ok, what) => { if (!ok) failures.push(what); console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };

  async function open({ scheme, width, height = 860 }) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: scheme });
    const now = Date.now();
    await context.addInitScript(installChromeStub, { local: { enterpriseMap: sample }, session: { enterpriseMapLive: live(now) } });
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

  // 1. Every tab, light and dark, wide and narrow.
  for (const scheme of ['light', 'dark']) {
    for (const width of [1280, 760]) {
      const { context, page } = await open({ scheme, width });
      for (const name of TABS) {
        await tab(page, name);
        if (name === 'capabilities') await page.click('[data-id="cap-claim-settlement"]');
        await page.screenshot({ path: path.join(OUT, `${name}-${scheme}-${width}.png`) });
      }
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
    await page.screenshot({ path: path.join(OUT, 'empty-light-1280.png') });
    await context.close();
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
