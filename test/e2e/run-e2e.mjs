// End-to-end test: loads the unpacked extension in Chromium, captures a fake
// meeting tab and checks the whole loop: tab audio -> Deepgram (mock) ->
// Claude (mock) -> polite captions in the overlay + Deepgram voice (mock),
// then live notes: Google sign-in, a live Google Doc with AI notes, sharing,
// a second Smile & Wave instance joining the same doc, the .odt export, and
// the enterprise map (stored discussion, map page from the popup, doc section).
//
//   npm run test:e2e            (headless)
//   HEADED=1 npm run test:e2e   (watch it, needs a display)
//   SHOTS=dir npm run test:e2e  (also save screenshots to dir)

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSpeechWav } from './helpers.mjs';
import { KEYS, startMockServer, U1, U2, U3a, U3b } from './mock-server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { boundaryOf, mapStats, normalizeMap, MAP_KEY } = await import(path.join(root, 'extension/lib/enterprise-map.js'));
const { readWorkspace } = await import(path.join(root, 'extension/lib/workspace-share.js'));
const EXT = path.join(root, 'extension');
const FIXTURES = path.join(root, 'test/e2e/fixtures');
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'saw-e2e-'));
const HOSTS = [
  'meet.google.com', 'api.anthropic.com', 'api.deepgram.com', 'api.elevenlabs.io',
  'accounts.google.com', 'docs.googleapis.com', 'www.googleapis.com', 'oauth2.googleapis.com', 'docs.google.com',
];

let step = 0;
function log(msg) {
  step += 1;
  console.log(`  ${String(step).padStart(2)}. ${msg}`);
}

// The manifest's "key" fixes the extension id: sha256 of the public key, as letters a-p.
function extensionIdFromManifest(dir) {
  const { key } = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const hex = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

const GOOGLE_CLIENT_ID = '123456789-smileandwave.apps.googleusercontent.com';

async function waitFor(fn, { timeout = 15000, interval = 100, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

// Reload an extension page that may still be finishing its first load.
async function freshLoad(page) {
  await page.waitForLoadState('load').catch(() => {});
  for (let attempt = 0; ; attempt++) {
    try {
      await page.goto(page.url(), { waitUntil: 'domcontentloaded', timeout: 15000 });
      return;
    } catch (e) {
      if (attempt >= 2) throw e;
    }
  }
}

async function shot(page, name, opts = {}) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), ...opts });
}

async function main() {
  console.log('Smile & Wave end-to-end test');

  // Certificates for the impersonated hosts, and the audio the fake call plays.
  const fixtures = path.join(tmp, 'fixtures');
  mkdirSync(fixtures, { recursive: true });
  writeFileSync(path.join(fixtures, 'call.html'), readFileSync(path.join(FIXTURES, 'call.html')));
  writeSpeechWav(path.join(fixtures, 'speech.wav'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem'),
    '-subj', '/CN=smile-and-wave-test',
    '-addext', `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(',')}`,
  ], { stdio: 'ignore' });
  const mock = await startMockServer({
    cert: readFileSync(path.join(tmp, 'cert.pem')),
    key: readFileSync(path.join(tmp, 'key.pem')),
    fixturesDir: fixtures,
  });
  log(`mock services on 127.0.0.1:${mock.port}`);

  const extId = extensionIdFromManifest(EXT);
  const launch = (profile, extraArgs = []) =>
    chromium.launchPersistentContext(path.join(tmp, profile), {
      channel: 'chromium',
      headless: !process.env.HEADED,
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: SHOTS ? 2 : 1,
      args: [
        `--disable-extensions-except=${EXT}`,
        `--load-extension=${EXT}`,
        `--allowlisted-extension-id=${extId}`, // lets the test call tabCapture without clicking the toolbar
        `--host-resolver-rules=${HOSTS.map((h) => `MAP ${h} 127.0.0.1:${mock.port}`).join(', ')}`,
        '--ignore-certificate-errors',
        '--no-proxy-server',
        '--autoplay-policy=no-user-gesture-required',
        ...extraArgs,
      ],
    });
  // Note: --use-fake-device-for-media-stream breaks tab capture ("Requested device
  // not found"), so the microphone test runs in a second browser further down.
  let context = await launch('profile');

  try {
    const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 15000 }));
    const actualId = new URL(sw.url()).host;
    assert.equal(actualId, extId, 'extension id matches the allowlisted id');
    log(`extension loaded (${extId})`);

    // First install opens the settings page.
    const options = await waitFor(() => context.pages().find((p) => p.url().includes('/options/options.html')), { what: 'settings page on install' });
    await options.waitForLoadState('domcontentloaded');
    log('settings page opened on install');

    await sw.evaluate(async ({ keys, clientId }) => {
      await chrome.storage.local.set({
        settings: {
          deepgramApiKey: keys.deepgram,
          anthropicApiKey: keys.anthropic,
          ttsProvider: 'deepgram',
          softenVideo: 'off',
          googleClientId: clientId,
          liveNotesAuto: true,
          liveNotesOriginals: true,
          myName: 'Sam',
        },
      });
    }, { keys: KEYS, clientId: GOOGLE_CLIENT_ID });
    log('test keys saved (all API hosts are mocked)');

    // Connect Google from the settings page (the mock signs in sam@example.com).
    await freshLoad(options);
    // The page fills in the redirect address after it loads (it asks the service worker).
    await options.locator('#redirectUrl', { hasText: 'chromiumapp.org' }).waitFor({ state: 'attached', timeout: 10000 });
    assert.equal(await options.locator('#redirectUrl').textContent(), `https://${extId}.chromiumapp.org/`);
    await options.locator('#googleConnect').click();
    await options.locator('#googleState', { hasText: 'Connected as sam@example.com' }).waitFor({ timeout: 15000 });
    const auth = mock.log.auth.at(-1);
    assert.equal(auth.client_id, GOOGLE_CLIENT_ID);
    assert.equal(auth.redirect_uri, `https://${extId}.chromiumapp.org/`);
    log('Google connected through chrome.identity (OAuth token flow, redirect to chromiumapp.org)');

    const call = await context.newPage();
    await call.goto('https://meet.google.com/abc-defg-hij');
    await call.waitForFunction(() => document.getElementById('call').currentTime > 0.3, null, { timeout: 15000 });
    await call.bringToFront();
    log('fake Meet call is playing audio');

    // The extension has no "tabs" permission, so find the call tab as the active one.
    const tabId = await sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tabs.length === 1 ? tabs[0].id : null;
    });
    assert.ok(Number.isInteger(tabId), 'found the call tab');

    // Same message the popup sends after chrome.tabCapture.getMediaStreamId().
    const startResp = await options.evaluate(async (id) => {
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: id });
      return chrome.runtime.sendMessage({ target: 'background', type: 'start', tabId: id, streamId, host: 'meet.google.com' });
    }, tabId);
    assert.equal(startResp?.ok, true, `start failed: ${JSON.stringify(startResp)}`);
    log('session started on the call tab');

    const overlay = call.locator('smile-and-wave-overlay');
    await overlay.locator('.root').waitFor({ timeout: 10000 });
    log('caption overlay appeared');

    const firstPolite = "I've mentioned three times now that the invoice is wrong";
    await overlay.locator('.polite', { hasText: firstPolite }).waitFor({ timeout: 20000 });
    log('first rude line arrived as a polite caption');

    await overlay.locator('.polite', { hasText: "I'm not happy with this version" }).waitFor({ timeout: 20000 });
    log('second rude line (spoken across two segments) arrived as one polite caption');

    // Speech-to-text connection
    const conn = mock.log.listen[0];
    assert.ok(conn, 'Deepgram streaming connection opened');
    assert.equal(conn.protocols, `token, ${KEYS.deepgram}`, 'key sent via the token subprotocol');
    assert.equal(conn.url.searchParams.get('encoding'), 'linear16');
    assert.equal(conn.url.searchParams.get('sample_rate'), '16000');
    assert.equal(conn.url.searchParams.get('model'), 'nova-3');
    assert.equal(conn.url.searchParams.get('diarize'), 'true');
    assert.ok(conn.bytes / 32000 > 4, `streamed ${(conn.bytes / 32000).toFixed(1)} s of tab audio`);
    log(`tab audio streamed to Deepgram (${(conn.bytes / 32000).toFixed(1)} s of 16 kHz PCM)`);

    // Claude requests
    const sentToClaude = mock.log.anthropic.map((r) => r.utterance);
    assert.ok(sentToClaude.includes(U1), 'first line sent to Claude');
    assert.ok(sentToClaude.includes(`${U3a} ${U3b}`), 'second line sent to Claude as one utterance');
    assert.ok(!sentToClaude.includes(U2), '"Yeah, okay." is passed through without an API call');
    const req = mock.log.anthropic.find((r) => r.utterance === U1);
    assert.equal(req.body.model, 'claude-haiku-5-5', 'the fast model by default');
    assert.equal(req.body.stream, true);
    assert.deepEqual(req.body.thinking, { type: 'disabled' }, 'no thinking before the reply');
    assert.ok(!('fallbacks' in req.body) && !/server-side-fallback/.test(req.headers['anthropic-beta'] || ''));
    assert.equal(req.headers['anthropic-version'], '2026-10-21');
    assert.equal(req.headers.authorization, `Bearer ${KEYS.anthropic}`);
    assert.equal(req.body.output_config.effort, 'low');
    assert.equal(req.body.system[0].cache_control.type, 'ephemeral');
    assert.ok(!('temperature' in req.body));
    const second = mock.log.anthropic.find((r) => r.utterance === `${U3a} ${U3b}`);
    assert.match(second.body.messages[0].content, /<context>[\s\S]*Speaker 2: Yeah, okay\./, 'earlier lines are sent as context');
    log(`Claude got ${mock.log.anthropic.length} rewrite requests with the expected parameters`);

    // Live doc: created automatically, transcript written, AI notes refreshed.
    const doc = await waitFor(() => [...mock.google.docs.values()][0], { what: 'live doc to be created' });
    assert.match(doc.title, /^Call notes · meet\.google\.com · /);
    await waitFor(() => doc.text.includes(`Speaker 1  ${"I've mentioned three times now"}`) && doc.text.includes("I'm not happy with this version"), { what: 'transcript lines in the doc', timeout: 20000 });
    assert.match(doc.text, /Original: Are you guys completely incompetent\?/);
    assert.match(doc.text, /Speaker 2  Yeah, okay\./);
    assert.ok(doc.text.indexOf('Live transcript') < doc.text.indexOf("I've mentioned three times now"), 'lines go under the transcript heading');
    await waitFor(() => doc.namedText('saw-ai-notes')[0]?.includes('Action items'), { what: 'AI notes in the doc', timeout: 20000 });
    const notesReq = mock.log.notes[0];
    assert.equal(notesReq.body.model, 'claude-haiku-5-5');
    assert.match(notesReq.body.system[0].text, /"Sam" are their own words/);
    const writes = mock.log.docsCalls.filter((c) => c.op === 'batchUpdate' && c.id === doc.documentId);
    assert.ok(writes.slice(1).every((w) => w.writeControl?.targetRevisionId), 'every write after the template merges with collaborators');
    log(`live Google Doc created and filled as people speak (${writes.length} writes, AI notes refreshed ${mock.log.notes.length}x)`);

    // The shared workspace: a second doc, which the people the notes are shared with follow the call from.
    const wsDoc = await waitFor(() => [...mock.google.docs.values()].find((d) => d.title === `${doc.title} · Smile & Wave workspace`), { what: 'workspace doc to be created' });
    assert.equal(wsDoc.owner, 'sam@example.com');
    assert.deepEqual(doc.namedText(`saw-workspace:${wsDoc.documentId}`), [doc.title], 'the call notes point to it');
    const snapshotOf = () => readWorkspace(wsDoc.toJSON()).snapshot;
    await waitFor(() => snapshotOf()?.lines?.some((l) => l.polite.includes("I've mentioned three times now")), { what: 'the call in the workspace doc', timeout: 20000 });
    const snap = snapshotOf();
    assert.equal(snap.call.state, 'live');
    assert.equal(snap.doc.id, doc.documentId);
    assert.equal(snap.host.name, 'Sam');
    assert.match(snap.lines.find((l) => l.polite.includes("I've mentioned three times now")).original, /incompetent/, 'originals too, as the doc shows them');
    const wsWrites = mock.log.docsCalls.filter((c) => c.op === 'batchUpdate' && c.id === wsDoc.documentId);
    assert.ok(wsWrites.slice(1).some((w) => w.kinds.includes('replaceNamedRangeContent')), 'the snapshot is replaced in place');
    log(`shared workspace doc made with the notes; the host publishes the live call to it (${snap.lines.length} lines so far)`);

    const passthrough = overlay.locator('.cap', { hasText: 'Yeah, okay.' });
    await passthrough.waitFor({ timeout: 5000 });
    assert.equal(await passthrough.locator('.who').textContent(), 'Speaker 2');
    assert.equal(await passthrough.locator('.reveal').isVisible(), false, 'no "Original" link when nothing was changed');
    log('backchannel from a second speaker shown as-is, labelled Speaker 2');

    // Voice
    await waitFor(() => mock.log.speak.some((s) => /involve my lawyer/.test(s.text)), { what: 'TTS of the first rewrite' });
    const spoken = mock.log.speak.map((s) => s.text);
    assert.ok(spoken.some((t) => t.startsWith("I've mentioned three times now")), 'first sentence voiced');
    assert.ok(!spoken.some((t) => /incompetent|worst work/i.test(t)), 'nothing rude is voiced');
    const s0 = mock.log.speak.find((s) => s.text.startsWith("I've mentioned"));
    assert.equal(s0.query.model, 'aura-2-thalia-en');
    assert.equal(s0.query.encoding, 'linear16');
    assert.equal(s0.query.container, 'none');
    assert.equal(s0.auth, `Token ${KEYS.deepgram}`);
    const s1 = mock.log.speak.find((s) => s.text === 'Yeah, okay.');
    assert.ok(s1 && s1.query.model !== 'aura-2-thalia-en', 'second speaker gets a different voice');
    log(`polite version voiced sentence by sentence (${mock.log.speak.length} TTS requests)`);

    // Mood + heat chips
    const heatChip = overlay.locator('.cap', { hasText: firstPolite }).locator('.heat');
    assert.match(await heatChip.textContent(), /^\d+\/10$/);
    const moodLabel = await overlay.locator('.mood-label').textContent();
    assert.notEqual(moodLabel, 'Calm', 'mood meter moved');
    log(`heat shown per line; mood meter reads "${moodLabel}"`);

    // Reveal original
    const cap1 = overlay.locator('.cap', { hasText: firstPolite });
    assert.equal(await cap1.locator('.orig').isVisible(), false, 'original hidden by default');
    await cap1.locator('.reveal').click();
    assert.match(await cap1.locator('.orig').textContent(), /incompetent/);
    assert.equal(await cap1.locator('.orig').isVisible(), true);
    await cap1.locator('.reveal').click();
    log('original wording is hidden until "Original" is clicked');

    await call.waitForTimeout(500);
    await shot(call, 'call-overlay');

    // Popup, opened in a tab and pointed at the call tab
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 360, height: 640 });
    await popup.goto(`chrome-extension://${extId}/popup/popup.html?tab=${tabId}`);
    await popup.locator('#statusText', { hasText: 'Listening on meet.google.com' }).waitFor({ timeout: 5000 });
    assert.equal(await popup.locator('#stopBtn').isVisible(), true);
    await popup.locator('#mapState', { hasText: 'Live' }).waitFor({ timeout: 5000 });
    log('popup shows the live session, with the enterprise map live');

    // Live notes card and per-person sharing
    await popup.locator('#docState', { hasText: 'Live' }).waitFor({ timeout: 5000 });
    assert.match(await popup.locator('#docLink').textContent(), /^Call notes · meet\.google\.com/);
    assert.equal(await popup.locator('#docLink').getAttribute('href'), `https://docs.google.com/document/d/${doc.documentId}/edit`);
    await popup.locator('#docShareToggle').click();
    await popup.locator('#shareEmail').fill('marco@example.com');
    await popup.locator('#shareRole').selectOption('writer');
    await popup.locator('#shareBtn').click();
    await popup.locator('#shareList li', { hasText: 'marco@example.com' }).waitFor({ timeout: 5000 });
    const perm = doc.permissions.find((p) => p.emailAddress === 'marco@example.com');
    assert.equal(perm.role, 'writer');
    assert.equal(perm.notified, true);
    assert.match(perm.message, /Sam shared the live notes/);
    await popup.locator('#shareEmail').fill('client@example.org');
    await popup.locator('#shareRole').selectOption('reader');
    await popup.locator('#shareNotify').uncheck();
    await popup.locator('#shareBtn').click();
    const clientRow = popup.locator('#shareList li', { hasText: 'client@example.org' });
    await clientRow.waitFor({ timeout: 5000 });
    assert.match(await clientRow.textContent(), /Can view/);
    await clientRow.locator('.rm').click();
    await waitFor(() => !doc.permissions.some((p) => p.emailAddress === 'client@example.org'), { what: 'unshare' });
    await waitFor(async () => (await popup.locator('#shareList li', { hasText: 'client@example.org' }).count()) === 0, { what: 'share list refresh' });
    log('doc shared per person: Marco can edit, the client could view until removed');
    assert.equal(wsDoc.roleOf('marco@example.com'), 'writer', 'the workspace doc is shared alike');
    assert.equal(wsDoc.permissions.find((p) => p.emailAddress === 'marco@example.com').notified, false, 'without a second email');
    assert.ok(!wsDoc.permissions.some((p) => p.emailAddress === 'client@example.org'), 'and unshared alike');
    assert.match(perm.message, /Follow a shared call/, 'the invitation says how to follow the call');
    log('the workspace doc is shared and unshared with the notes, quietly');
    await shot(popup, 'popup', { fullPage: true });

    // Overlay "Notes" button opens the doc
    const noteBtn = overlay.locator('.btn.doc');
    await noteBtn.waitFor({ state: 'visible', timeout: 5000 });
    const [docPage] = await Promise.all([context.waitForEvent('page'), noteBtn.click()]);
    await docPage.waitForLoadState('domcontentloaded');
    assert.equal(docPage.url(), `https://docs.google.com/document/d/${doc.documentId}/edit`);
    await docPage.close();
    log('overlay "Notes" button opens the live doc');

    // The workspace, together. Sam opens it during the call: the call shows next to the map, and
    // comments (on the call, and on a capability) and team notes land in the call's Google Doc.
    const yourNotes = (d) => {
      const t = d.text;
      const a = t.indexOf('Your notes\n');
      const b = t.indexOf('\nLive transcript');
      return a >= 0 && b > a ? t.slice(a, b) : '';
    };
    const wsPage = await context.newPage();
    await wsPage.setViewportSize({ width: 1280, height: 860 });
    await wsPage.goto(`chrome-extension://${extId}/map/map.html`);
    await wsPage.locator('#calltab-transcript').click();
    await wsPage.locator('#callTranscript', { hasText: "I've mentioned three times now" }).waitFor({ timeout: 15000 });
    await waitFor(() => readWorkspace(wsDoc.toJSON()).presence.length >= 1, { what: "Sam's presence in the workspace doc", timeout: 15000 });
    await wsPage.locator('#calltab-comments').click();
    await wsPage.locator('#commentText').fill('Can we confirm Friday for the corrected invoice?');
    await wsPage.locator('#commentSend').click();
    await wsPage.locator('#callComments .comment-thread', { hasText: 'Can we confirm Friday' }).waitFor({ timeout: 10000 });
    const callComment = doc.comments.find((t) => t.headPost.content === 'Can we confirm Friday for the corrected invoice?');
    assert.ok(callComment, 'the comment is a Google Docs comment on the call notes');
    assert.equal(callComment.headPost.by, 'sam@example.com');
    assert.equal(callComment.plainTextQuote, doc.title, 'anchored on the title');
    await wsPage.locator('#tab-capabilities').click();
    const invoicing = wsPage.locator('#view [data-id="cap-invoicing"]').first();
    await invoicing.waitFor({ timeout: 20000 });
    await invoicing.click();
    await wsPage.locator('#sideComments').waitFor({ state: 'visible', timeout: 5000 });
    await wsPage.locator('#sideCommentText').fill('Who checks invoices before they go out?');
    await wsPage.locator('#sideCommentSend').click();
    await wsPage.locator('#sideComments .comment-thread', { hasText: 'Who checks invoices' }).waitFor({ timeout: 10000 });
    assert.ok(doc.comments.some((t) => t.headPost.content === '[Capability: Invoicing] Who checks invoices before they go out?'), 'an element comment says what it is about, in Google Docs too');
    await wsPage.locator('#tab-streams').click(); // the page remembers its tab: leave it as it was
    await wsPage.locator('#calltab-notes').click();
    await wsPage.locator('#teamNotes').fill('Agenda: the disputed invoice');
    await waitFor(() => yourNotes(doc).includes('Agenda: the disputed invoice'), { what: 'team notes under "Your notes" in the doc', timeout: 10000 });
    const commentKinds = new Set(['insertComment', 'addCommentReply']);
    const edits = mock.log.docsCalls.filter((c) => c.op === 'batchUpdate' && c.id === doc.documentId).slice(1).filter((c) => !c.kinds.every((k) => commentKinds.has(k)));
    assert.ok(edits.every((w) => w.writeControl?.targetRevisionId), 'every edit, team notes included, merges with what others type');
    await shot(wsPage, 'workspace');
    log('workspace: the call next to the map; comments on the call and on a capability, and team notes, land in the call\'s doc');

    // A second Smile & Wave instance (Marco) joins the same doc and adds his side.
    mock.google.nextEmail = 'marco@example.com';
    const marco = await launch('profile-marco');
    try {
      const swB = marco.serviceWorkers()[0] || (await marco.waitForEvent('serviceworker', { timeout: 15000 }));
      await swB.evaluate(async ({ keys, clientId }) => {
        await chrome.storage.local.set({ settings: { deepgramApiKey: keys.deepgram, anthropicApiKey: keys.anthropic, ttsProvider: 'deepgram', googleClientId: clientId, myName: 'Marco' } });
      }, { keys: KEYS, clientId: GOOGLE_CLIENT_ID });
      const optsB = await waitFor(() => marco.pages().find((p) => p.url().includes('/options/options.html')), { what: "Marco's settings page" });
      await freshLoad(optsB);
      await optsB.locator('#googleConnect').click();
      await optsB.locator('#googleState', { hasText: 'Connected as marco@example.com' }).waitFor({ timeout: 15000 });
      const callB = await marco.newPage();
      await callB.goto('https://meet.google.com/abc-defg-hij');
      await callB.waitForFunction(() => document.getElementById('call').currentTime > 0.3, null, { timeout: 15000 });
      await callB.bringToFront();
      const tabB = await swB.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
      const startB = await optsB.evaluate(async (id) => {
        const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: id });
        return chrome.runtime.sendMessage({ target: 'background', type: 'start', tabId: id, streamId, host: 'meet.google.com' });
      }, tabB);
      assert.equal(startB?.ok, true, `Marco's start failed: ${JSON.stringify(startB)}`);
      const popupB = await marco.newPage();
      await popupB.goto(`chrome-extension://${extId}/popup/popup.html?tab=${tabB}`);
      await popupB.locator('#docJoinToggle').click();
      await popupB.locator('#joinLink').fill(`https://docs.google.com/document/d/${doc.documentId}/edit?usp=sharing`);
      await popupB.locator('#docJoin').click();
      await popupB.locator('#docState', { hasText: 'Live' }).waitFor({ timeout: 10000 });
      assert.equal(await popupB.locator('#docShareToggle').isVisible(), false, 'only the owner shares from Smile & Wave');
      await waitFor(() => doc.text.includes('Marco · Speaker 1'), { what: "Marco's lines in the shared doc", timeout: 25000 });
      const marcoWrites = mock.log.docsCalls.filter((c) => c.op === 'batchUpdate' && c.email === 'marco@example.com');
      assert.ok(marcoWrites.length > 0 && marcoWrites.every((w) => w.writeControl?.targetRevisionId));
      await popupB.locator('#stopBtn').click();
      await waitFor(async () => (await callB.locator('smile-and-wave-overlay').count()) === 0, { what: "Marco's overlay to close" });

      // Marco follows Sam's call in his own workspace: he sees it live with this call's part of
      // Sam's map, sees that Sam is there, reads the comments and adds to the team notes, which
      // Sam's workspace shows.
      const wsB = await marco.newPage();
      await wsB.setViewportSize({ width: 1280, height: 860 });
      await wsB.goto(`chrome-extension://${extId}/map/map.html`);
      await wsB.locator('#follow').click();
      await wsB.locator('#followLink').fill(`https://docs.google.com/document/d/${doc.documentId}/edit?usp=sharing`);
      await wsB.locator('#followGo').click();
      await wsB.locator('#followBanner', { hasText: 'Sam' }).waitFor({ timeout: 15000 });
      await wsB.locator('#calltab-transcript').click();
      await wsB.locator('#callTranscript', { hasText: "I've mentioned three times now" }).waitFor({ timeout: 15000 });
      await wsB.locator('#tab-streams').click();
      await wsB.locator('#view', { hasText: 'Bill Customer' }).waitFor({ timeout: 15000 });
      await waitFor(async () => (await wsB.locator('#presence .face').count()) >= 2, { what: 'Sam and Marco both shown as here', timeout: 25000 });
      await wsB.locator('#calltab-comments').click();
      await wsB.locator('#callComments .comment-thread', { hasText: 'Can we confirm Friday' }).waitFor({ timeout: 10000 });
      await wsB.locator('#callComments .comment-thread', { hasText: 'Who checks invoices' }).waitFor({ timeout: 10000 });
      await wsB.locator('#calltab-notes').click();
      const notesB = wsB.locator('#teamNotes');
      await waitFor(async () => (await notesB.inputValue()).includes('Agenda: the disputed invoice'), { what: "Sam's team notes in Marco's workspace", timeout: 15000 });
      await notesB.click();
      await wsB.keyboard.press('Control+End');
      await wsB.keyboard.type('\nMarco: send the corrected invoice by Friday');
      await waitFor(() => yourNotes(doc).includes('Agenda: the disputed invoice\nMarco: send the corrected invoice by Friday'), { what: "Marco's team notes in the doc", timeout: 15000 });
      await waitFor(async () => (await wsPage.locator('#teamNotes').inputValue()).includes('Marco: send the corrected invoice by Friday'), { what: "Marco's team notes in Sam's workspace", timeout: 20000 });
      await waitFor(async () => (await wsPage.locator('#presence .face').count()) >= 2, { what: "Marco shown in Sam's workspace", timeout: 25000 });
      await shot(wsB, 'workspace-follow');
    } finally {
      await marco.close().catch(() => {});
      mock.google.nextEmail = 'sam@example.com';
    }
    log('a second Smile & Wave (Marco, signed in separately) joined the same doc and wrote his side');
    log('Marco followed the call in his workspace: live lines and map, both shown as here, the comments, and team notes typed together');
    await wsPage.close();

    // Pause / resume from the popup
    await popup.locator('#pauseBtn').click();
    await overlay.locator('.status-text', { hasText: 'Paused' }).waitFor({ timeout: 5000 });
    await popup.locator('#pauseBtn', { hasText: 'Resume' }).waitFor({ timeout: 5000 });
    await popup.locator('#pauseBtn').click();
    await overlay.locator('.status-text', { hasText: 'Listening' }).waitFor({ timeout: 5000 });
    log('pause and resume work from the popup');

    // Live settings: soften video
    await sw.evaluate(async () => {
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, softenVideo: 'always' } });
    });
    await call.waitForFunction(() => document.documentElement.classList.contains('saw-soften'), null, { timeout: 5000 });
    log('changing a setting mid-call applies immediately (video softening on)');

    // Transcript export
    const exported = await popup.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'export-transcript' }));
    assert.ok(exported.count >= 3, `transcript entries: ${exported.count}`);
    assert.match(exported.text, /Heard: {4}I've mentioned three times now/);
    assert.match(exported.text, /Original: Are you guys completely incompetent/);
    assert.match(exported.filename, /^smile-and-wave_meet\.google\.com_.*\.txt$/);
    log(`transcript export has ${exported.count} entries (heard vs. original)`);

    // Stop
    await popup.locator('#stopBtn').click();
    await waitFor(async () => (await overlay.count()) === 0, { what: 'overlay to close' });
    // The offscreen document closes once the map's and the notes' last updates are written.
    await waitFor(async () => (await sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length)) === 0, { what: 'offscreen document to close', timeout: 30000 });
    await waitFor(() => conn.closeStream, { what: 'CloseStream to Deepgram' });
    assert.equal(await call.evaluate(() => document.documentElement.classList.contains('saw-soften')), false);
    log('stop closes the overlay, the audio engine and the Deepgram stream');
    assert.equal(snapshotOf().call.state, 'ended', 'followers see the call end');
    assert.match(snapshotOf().notes, /Action items/, 'with the final notes');

    // Stopping writes the last lines and refreshes the AI notes one final time.
    const notesNow = doc.namedText('saw-ai-notes')[0];
    assert.match(notesNow, /Summary[\s\S]*Action items[\s\S]*Mood/);
    await freshLoad(popup);
    await popup.locator('#docState', { hasText: 'Ended' }).waitFor({ timeout: 5000 });
    const [download] = await Promise.all([popup.waitForEvent('download'), popup.locator('#odtBtn').click()]);
    const odtPath = path.join(tmp, download.suggestedFilename());
    await download.saveAs(odtPath);
    assert.match(download.suggestedFilename(), /^smile-and-wave_meet\.google\.com_.*\.odt$/);
    const odt = JSON.parse(execFileSync('python3', ['-I', '-c', `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
first = z.infolist()[0]
print(json.dumps({"first": first.filename, "stored": first.compress_type == 0, "mime": z.read("mimetype").decode(), "content": z.read("content.xml").decode()}))
`, odtPath], { encoding: 'utf8' }));
    assert.equal(odt.first, 'mimetype');
    assert.equal(odt.stored, true);
    assert.equal(odt.mime, 'application/vnd.oasis.opendocument.text');
    assert.match(odt.content, /I've mentioned three times now that the invoice is wrong/);
    assert.match(odt.content, /Action items/);
    assert.match(odt.content, /Original: Are you guys completely incompetent/);
    log('LibreOffice export: a valid .odt with the AI notes and the transcript');

    // Enterprise map: stopping ran the map's last update and closed the discussion.
    const stored = await sw.evaluate(async (key) => (await chrome.storage.local.get(key))[key], MAP_KEY);
    const map = normalizeMap(stored);
    const discussion = map.discussions.find((d) => d.host === 'meet.google.com');
    assert.ok(discussion, `a discussion for the call: ${JSON.stringify(map.discussions)}`);
    assert.match(discussion.id, /^d-\d+$/);
    assert.match(discussion.title, /^Call · .+, \d\d:\d\d$/);
    assert.ok(discussion.endedAt > 0, 'the discussion was closed when the call stopped');
    assert.ok(mock.log.map.length > 0, 'Claude got map requests');
    assert.equal(mock.log.map[0].body.model, 'claude-sonnet-5-5', 'Sonnet 5.5 maps by default');
    assert.ok(mock.log.map.some((r) => JSON.stringify(r.body.messages).includes('completely incompetent')), 'the map reads the original wording');
    assert.ok(map.valueStreams.some((v) => v.id === 'vs-bill-customer'), 'the mapped value stream is stored');
    assert.match(discussion.boundary.scope, /disputed invoice/);
    const stats = mapStats(map, discussion.id);
    const mapped = stats.valueStreams + stats.capabilities + stats.orgUnits;
    assert.ok(mapped > 0, `elements inside the boundary: ${JSON.stringify(stats)}`);
    const inside = boundaryOf(map, discussion.id).inside;
    const named = [...map.valueStreams, ...map.capabilities, ...map.orgUnits].filter((e) => inside.has(e.id));
    assert.ok(named.length > 0, 'named elements inside the boundary');
    const live = await sw.evaluate(async () => (await chrome.storage.session.get('enterpriseMapLive')).enterpriseMapLive);
    assert.equal(live?.state, 'ended', `live state after the call: ${JSON.stringify(live)}`);
    log(`enterprise map stored the call as ${discussion.id}: ${stats.valueStreams} value streams, ${stats.capabilities} capabilities, ${stats.orgUnits} units`);

    // The map's last update reached the Google Doc before it was finished.
    await waitFor(() => /Enterprise map/.test(doc.text), { what: 'enterprise map section in the doc', timeout: 10000 });
    const mapPart = doc.text.slice(doc.text.indexOf('Enterprise map'));
    assert.ok(named.some((e) => mapPart.includes(e.name)), `the doc names what was mapped:\n${mapPart.slice(0, 600)}`);
    assert.ok(doc.text.indexOf('Enterprise map') < doc.text.indexOf('Live transcript'), 'the map section sits above the transcript');
    log('the call\'s Google Doc has the enterprise map section');

    // The popup's Workspace button opens the workspace, which shows the call's elements, its
    // AI notes and its comments.
    const [mapPage] = await Promise.all([context.waitForEvent('page'), popup.locator('#mapOpen').click()]);
    await mapPage.waitForURL(`chrome-extension://${extId}/map/map.html`, { timeout: 10000 });
    await mapPage.waitForLoadState('domcontentloaded');
    await mapPage.setViewportSize({ width: 1280, height: 860 });
    for (const e of named.slice(0, 3)) {
      await waitFor(async () => (await mapPage.getByText(e.name, { exact: false }).count()) > 0, { what: `"${e.name}" on the map page`, timeout: 10000 });
    }
    await mapPage.locator('#calltab-notes').click();
    await mapPage.locator('#callNotes', { hasText: 'Action items' }).waitFor({ timeout: 10000 });
    await mapPage.locator('#teamNotes').waitFor({ timeout: 10000 });
    assert.match(await mapPage.locator('#teamNotes').inputValue(), /Agenda: the disputed invoice\nMarco: send the corrected invoice by Friday/);
    assert.match(await mapPage.locator('#calltab-comments').textContent(), /2/, 'the Comments tab counts the open threads');
    log(`popup ▸ Workspace opens the workspace: ${named.slice(0, 3).map((e) => e.name).join(', ')} on the map, the AI notes, team notes and comments beside it`);
    await shot(mapPage, 'enterprise-map');
    // A second click focuses the same tab instead of opening another.
    const again = await popup.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'open-map' }));
    assert.equal(again?.reused, true, `open-map reuses the open tab: ${JSON.stringify(again)}`);
    assert.equal(context.pages().filter((p) => p.url().includes('/map/map.html')).length, 1);
    log('opening the workspace again focuses the open tab');
    await mapPage.close();
    await popup.close();

    // Settings page: key test and "Try it"
    await options.bringToFront();
    await freshLoad(options);
    await options.locator('#testDeepgram').click();
    await options.locator('#deepgramStatus', { hasText: 'Key works' }).waitFor({ timeout: 5000 });
    await options.locator('#tryBtn').click();
    await options.locator('#tryResult', { hasText: firstPolite }).waitFor({ timeout: 10000 });
    await options.locator('#tryMeta .chip.heat', { hasText: 'Hostility 8/10' }).waitFor({ timeout: 5000 });
    await options.locator('#tryMeta .chip', { hasText: /^done \d+ ms$/ }).waitFor({ timeout: 10000 });
    assert.match(await options.locator('#tryResult').textContent(), /involve my lawyer\.$/);
    log('settings page: Deepgram key test and "Try it" rewrite work');
    assert.equal(await options.locator('#mapModel').inputValue(), 'claude-sonnet-5-5', 'the map uses Sonnet 5.5 by default');
    assert.equal(await options.locator('#mapModel option').count(), 3);
    assert.equal(await options.locator('input[data-setting="enterpriseMap"]').isChecked(), true);
    assert.equal(await options.locator('.nav a[href="#map"]').textContent(), 'Enterprise map');
    log('settings page: Enterprise map section (on, Sonnet 5.5 by default)');

    // ElevenLabs: saving a key switches the voice over and picks the calmest voice.
    await options.locator('#ttsProvider').selectOption('browser');
    await options.locator('#elevenlabsApiKey').fill(KEYS.elevenlabs);
    await options.locator('#elevenlabsApiKey').dispatchEvent('change');
    await options.locator('#elevenStatus', { hasText: 'the calmest is selected' }).waitFor({ timeout: 10000 });
    await waitFor(async () => (await options.locator('#ttsProvider').inputValue()) === 'elevenlabs', { what: 'switch to ElevenLabs' });
    await waitFor(async () => (await options.locator('#elevenVoiceSelect').inputValue()) === 'voice-calm', { what: 'calm voice selected' });
    assert.match(await options.locator('#elevenVoiceSelect option[value="voice-calm"]').textContent(), /recommended/);
    assert.equal(await options.locator('.segmented[data-setting="voiceCharacter"] button[aria-checked="true"]').textContent(), 'Mellow');
    const elevenBefore = mock.log.eleven.length;
    await options.locator('#previewVoice').click();
    await waitFor(() => mock.log.eleven.length > elevenBefore, { what: 'ElevenLabs preview request' });
    const tts = mock.log.eleven.at(-1);
    assert.equal(tts.voice, 'voice-calm');
    assert.equal(tts.key, KEYS.elevenlabs);
    assert.equal(tts.query.output_format, 'pcm_24000');
    assert.equal(tts.body.model_id, 'eleven_flash_v2_5');
    assert.deepEqual(tts.body.voice_settings, { stability: 0.82, similarity_boost: 0.7, style: 0, use_speaker_boost: true, speed: 0.93 });
    log('ElevenLabs key: voice switches to ElevenLabs, the calmest voice is picked, mellow settings are sent');
    await options.setViewportSize({ width: 1280, height: 860 });
    await options.evaluate(() => {
      document.getElementById('content').style.scrollBehavior = 'auto';
      document.getElementById('content').scrollTop = 0;
      document.getElementById('toast').hidden = true;
    });
    await options.mouse.move(640, 4);
    await options.waitForTimeout(300); // let the sidebar highlight settle on the top section
    await shot(options, 'settings');
    if (SHOTS) await options.locator('#notes').screenshot({ path: path.join(SHOTS, 'live-notes-settings.png') });

    // Microphone test, in a fresh browser with Chrome's fake microphone.
    await context.close();
    context = await launch('profile-mic', ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']);
    const sw2 = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 15000 }));
    await sw2.evaluate(async (keys) => {
      await chrome.storage.local.set({ settings: { deepgramApiKey: keys.deepgram, anthropicApiKey: keys.anthropic, ttsProvider: 'deepgram' } });
    }, KEYS);
    const opts2 = await waitFor(() => context.pages().find((p) => p.url().includes('/options/options.html')), { what: 'settings page' });
    await freshLoad(opts2);
    const listenBefore = mock.log.listen.length;
    await opts2.locator('#micBtn').click();
    await opts2.locator('.mic-line', { hasText: firstPolite }).waitFor({ timeout: 20000 });
    await opts2.locator('#micBtn', { hasText: 'Stop microphone test' }).click();
    await waitFor(() => mock.log.listen.length > listenBefore && mock.log.listen.at(-1).closeStream, { what: 'mic test to close its stream' });
    log('microphone test runs the full pipeline in the settings page');

    // The live-notes microphone scribe on the fake microphone
    const micLines = await opts2.evaluate(async (key) => {
      const { MicScribe } = await import(chrome.runtime.getURL('lib/mic-scribe.js'));
      const lines = [];
      const m = new MicScribe({
        settings: { deepgramApiKey: key, sttModel: 'nova-3', sttLanguage: 'en', endpointingMs: 300 },
        workletUrl: chrome.runtime.getURL('lib/pcm-worklet.js'),
        onLine: (l) => lines.push(l.text),
      });
      await m.start();
      await new Promise((r) => setTimeout(r, 5500));
      await m.stop();
      return lines;
    }, KEYS.deepgram);
    assert.ok(micLines.some((t) => t.startsWith('Are you guys completely incompetent')), JSON.stringify(micLines));
    log('microphone scribe transcribes your own voice for the notes (written as said, not rewritten)');

    // "Soften my voice for others": your microphone through the pipeline, spoken
    // by Deepgram's voice, into Meet's page in place of your microphone. The
    // settings page stands in for the offscreen document (tab capture doesn't
    // work in a browser with the fake microphone).
    await sw2.evaluate(async (keys) => {
      await chrome.storage.local.set({ settings: { deepgramApiKey: keys.deepgram, anthropicApiKey: keys.anthropic, ttsProvider: 'browser', voiceOut: true } });
    }, KEYS);
    const meet2 = await context.newPage();
    await meet2.goto('https://meet.google.com/abc-defg-hij');
    const wrapped = await meet2.evaluate(async () => {
      window.__meetStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      return window.__meetStream.getAudioTracks().length;
    });
    assert.equal(wrapped, 1);
    await meet2.mouse.click(5, 5); // like "Join now": Chrome starts page audio after a click
    const meetLevel = () => meet2.evaluate(() => new Promise((resolve) => {
      const a = new AudioContext();
      const an = a.createAnalyser();
      a.createMediaStreamSource(window.__meetStream).connect(an);
      const buf = new Float32Array(an.fftSize);
      let peak = 0;
      const t0 = performance.now();
      (function tick() {
        an.getFloatTimeDomainData(buf);
        for (const v of buf) peak = Math.max(peak, Math.abs(v));
        if (performance.now() - t0 < 500) setTimeout(tick, 25);
        else { a.close(); resolve(peak); }
      })();
    }));
    await meet2.waitForTimeout(300);
    const lv = await meetLevel();
    assert.ok(lv > 0.01, 'before a session, Meet hears the real microphone');
    const speakBefore = mock.log.speak.length;
    await meet2.bringToFront();
    const meetTab = await opts2.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
    const voiceRun = opts2.evaluate(async ({ key, anthropic, tabId }) => {
      const { Pipeline } = await import(chrome.runtime.getURL('lib/pipeline.js'));
      const vo = await import(chrome.runtime.getURL('lib/voice-out.js'));
      const ports = [];
      chrome.runtime.onConnect.addListener((p) => {
        if (p.name !== vo.VOICE_OUT_PORT) return;
        ports.push(p);
        p.postMessage({ type: 'mode', on: true });
      });
      await chrome.tabs.sendMessage(tabId, { type: 'saw:voice-connect' });
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const lines = [];
      let chunks = 0;
      let loud = 0;
      const settings = vo.voiceOutSettings({ deepgramApiKey: key, anthropicApiKey: anthropic, ttsProvider: 'browser', voiceOut: true, sttModel: 'nova-3', sttLanguage: 'en', endpointingMs: 300, softening: 'polite' });
      const p = new Pipeline({
        stream,
        settings,
        monitorOriginal: false,
        host: { emit: (e) => { if (e.kind === 'caption' && e.final) lines.push(e.caption.polite); }, workletUrl: chrome.runtime.getURL('lib/pcm-worklet.js') },
        onVoice: (pcm) => {
          chunks += 1;
          const v = new Int16Array(pcm);
          for (const x of v) if (Math.abs(x) > 2000) { loud += 1; break; }
          for (const port of ports) port.postMessage({ type: 'pcm', data: vo.pcmToBase64(pcm) });
        },
      });
      await p.start();
      await new Promise((r) => setTimeout(r, 9000));
      await p.stop();
      for (const t of stream.getTracks()) t.stop();
      for (const port of ports) port.postMessage({ type: 'mode', on: false });
      return { lines, chunks, loud, ports: ports.length };
    }, { key: KEYS.deepgram, anthropic: KEYS.anthropic, tabId: meetTab });
    // While it runs, Meet hears the softened voice (the mock's TTS is a tone), not the microphone.
    await waitFor(() => mock.log.speak.length > speakBefore, { what: 'the softened voice to be spoken', timeout: 15000 });
    let heard = 0;
    for (let i = 0; i < 8 && heard < 0.05; i++) heard = Math.max(heard, await meetLevel());
    const vr = await voiceRun;
    assert.equal(vr.ports, 1, 'Meet’s page linked up');
    assert.ok(vr.lines.some((t) => t.startsWith("I've mentioned three times")), JSON.stringify(vr.lines));
    assert.ok(vr.loud > 0, `the spoken voice came out as audio (${vr.chunks} chunks)`);
    // (mock.log.speak only holds Deepgram's TTS: Chrome's own voice, set above, was replaced by it, since only real audio can go into the call)
    assert.ok(heard > 0.05, `Meet heard the softened voice (peak ${heard})`);
    await meet2.waitForTimeout(300);
    assert.ok(await meetLevel() > 0.01, 'afterwards Meet hears the real microphone again');
    log('your own voice, rewritten and spoken, goes into Meet in place of your microphone, and back');

    console.log(`\nAll checks passed (${step} steps).`);
  } finally {
    await context.close().catch(() => {});
    await mock.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error('\nE2E FAILED:', e);
  process.exitCode = 1;
});
