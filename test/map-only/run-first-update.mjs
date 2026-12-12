// How soon the map starts, at the pace of a real call (the other suites run the app fast,
// SAW_FAST_MAP), and what Claude is told with it. The real app off-screen, offline, playing
// nothing; one line at a time, from the call's side only:
// - a lone first line goes to Claude about 3 seconds after it is heard;
// - talk about the meeting maps nothing (Claude answers {}), and the next line goes at the next chance;
// - once the call has something on the map, a lone line waits up to 10 seconds again;
// - the requests carry 1.6.15's rules, and your companies' mail domains as the installed Smile & Wave
//   has them (here a stand-in: signed in with Gmail, a company account approved for Google Meet):
//   the domain only, never an address, and none once that account is off Smile & Wave’s list.
//
// Run: node test/map-only/run-first-update.mjs      (about a minute; SAW_APP_BIN=<exe> for a build)
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { callHelpers, check, contentOf, finish, launch, part, say, setUp, tagOf, unsayAll, waitFor } from './harness.mjs';
import { LISTEN_SCRIPT } from '../e2e/mock-server.mjs';

const env = await setUp('saw-first-');
const { claude } = env;
LISTEN_SCRIPT.length = 0; // nobody speaks until a check says so

// The stand-in Smile & Wave's accounts, as it saves them (the sign-in itself sealed).
const mainFile = path.join(env.mainDir, 'smile-and-wave.json');
const mainAccounts = (google, meet) => writeFileSync(mainFile, JSON.stringify({ ...JSON.parse(readFileSync(mainFile, 'utf8')), google, meet }, null, 2));
const GOOGLE = { client: null, account: { email: 'sam.harbour@gmail.com', refreshToken: { enc: 'c2VhbGVk' }, scope: 'openid email' } };
const meet = (...accounts) => ({ owner: 'sam.harbour@gmail.com', accounts });
mainAccounts(GOOGLE, meet('sam@peakharbour.com'));
const BLOCK = '<org_domains>\nEmail domains of the organizations whose people use Smile & Wave: peakharbour.com\n</org_domains>\n\n';

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const between = (ms, lo, hi, what) => assert.ok(ms >= lo && ms <= hi, `${what}: ${secs(ms)}, expected ${secs(lo)} to ${secs(hi)}`);
const request = (n, what) => waitFor(() => claude.log.length >= n && claude.log[n - 1], { what, every: 40 });
const noAddress = (r) => assert.ok(!/sam|gmail|@/i.test(JSON.stringify(r.body)), 'no address in the request');

let a;
let h;
/** Says one line; resolves with the moment the app has it. */
const hear = async (text) => {
  const n = await h.heard();
  say(text);
  await waitFor(async () => (await h.heard()) === n + 1, { what: `“${text}” to be heard`, every: 40 });
  return Date.now();
};
const mapText = () => a.control.locator('#mapText').textContent();

await part('The first update of a call, at the pace of a real one', async () => {
  a = await check('the app starts, with both keys', async () => {
    const x = await launch(env, { userData: path.join(env.tmp, 'profile-f'), fast: false });
    await x.control.locator('#importBtn').click();
    await x.control.locator('#keys').waitFor({ state: 'hidden', timeout: 20000 });
    return x;
  }, { must: true });
  h = callHelpers(a, claude);

  await check('a call starts, only its own side written down', async () => {
    await waitFor(async () => (await a.control.locator('#micDevice option').count()) > 0, { what: 'the microphones' });
    await a.control.locator('#micDevice').selectOption('');
    await h.startCall();
    assert.equal(claude.log.length, 0, 'nothing is sent before anyone speaks');
  }, { must: true });

  let first;
  await check('a lone first line goes to Claude about 3 seconds after it is heard', async () => {
    claude.ctl.answer = () => ({}); // what the rules ask for when the talk is about the meeting
    const at = await hear('Hello, can you hear me?');
    first = await request(1, 'the first update');
    between(first.at - at, 2300, 4200, 'sent after');
    console.log(`      (${secs(first.at - at)})`);
  }, { must: true });

  await check('it carries 1.6.15’s rules', async () => {
    const system = first.body.system[0].text;
    assert.match(system, /Remarks about running the meeting and the tools it runs on are not about any enterprise/);
    assert.match(system, /even in one sentence, add the value stream that implies/);
    assert.match(system, /questions: 2 to 4 short, neutral questions/);
    assert.match(system, /sounds like one of those organizations is that organization, misheard: write it the way its domain spells it/);
    assert.match(tagOf(first, 'new_lines'), /can you hear me\?/);
  });

  await check('it names the company’s domain, from the account approved in Smile & Wave; no address, no Gmail', async () => {
    assert.ok(contentOf(first).startsWith(`${BLOCK}<sketch>\n`), contentOf(first).slice(0, 160));
    noAddress(first);
  });

  await check('talk about the meeting maps nothing, and the window says so', async () => {
    await waitFor(async () => /^Nothing to map yet/.test(await mapText()), { what: 'the map line to say nothing is mapped' });
  });

  let second;
  await check('the line that describes the business goes at the next chance: 8 seconds after the last update', async () => {
    claude.ctl.answer = null;
    await hear('We move containers for retailers.');
    second = await request(2, 'the second update');
    between(second.at - first.at, 7800, 9800, 'sent after the first');
    assert.match(tagOf(second, 'new_lines'), /We move containers for retailers\./);
    assert.ok(contentOf(second).startsWith(BLOCK), 'the domain goes with every update');
    await waitFor(async () => /^Mapped: 1 value stream/.test(await mapText()), { what: 'the map to fill in' });
  }, { must: true });

  await check('with something on the map, a lone line waits 10 seconds again', async () => {
    const at = await hear('Then they book a slot.');
    const third = await request(3, 'the third update');
    between(third.at - at, 9200, 11500, 'sent after');
    console.log(`      (${secs(third.at - at)})`);
  });

  await check('the call stops, and what it mapped stays', async () => {
    await h.stopCall();
    assert.match(await mapText(), /^Last call: 1 value stream/);
  });
});

await part('The company’s domain between calls, and once the account is off Smile & Wave’s list', async () => {
  if (!a) return;
  const { active } = await a.maps.list();
  const ask = async (id, text) => {
    const n = claude.log.length;
    const before = (await a.maps.session('enterpriseMapAsks')) || [];
    await a.maps.setSession({ enterpriseMapAsks: [...before, { id, who: 'Tester', text, at: Date.now(), mapId: active, discussionId: '' }] });
    const r = await request(n + 1, 'the request to reach Claude');
    assert.ok(tagOf(r, 'requests').includes(text), 'it is this request');
    await waitFor(() => r.done, { what: 'the answer' });
    return r;
  };

  await check('“Ask the map” between calls carries it too', async () => {
    const r = await ask('h:domain-1', 'Add Peek Harbor as a partner');
    assert.ok(contentOf(r).startsWith(BLOCK), contentOf(r).slice(0, 160));
    noAddress(r);
  });

  await check('the account taken off the list: no domain in a request', async () => {
    mainAccounts(GOOGLE, meet());
    const r = await ask('h:domain-2', 'Add a supplier');
    assert.ok(contentOf(r).startsWith('<sketch>\n'), contentOf(r).slice(0, 160));
  });

  await check('nor in the next call, which starts as soon', async () => {
    unsayAll(); // a new connection hears only what is said from here on
    const n = claude.log.length;
    await h.startCall();
    const at = await hear('We repair ships.');
    const r = await request(n + 1, 'the first update of the next call');
    between(r.at - at, 2300, 4200, 'sent after');
    assert.ok(contentOf(r).startsWith('<sketch>\n'), contentOf(r).slice(0, 160));
    await h.stopCall();
  });
});
await a?.app.close().catch(() => {});
await env.tearDown();
finish(env);
