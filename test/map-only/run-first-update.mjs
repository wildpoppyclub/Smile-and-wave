// How soon the map starts, at the pace of a real call (the other suites run the app fast,
// SAW_FAST_MAP). The real app off-screen, offline, playing nothing; one line at a time, from the
// call's side only:
// - a lone first line goes to Claude about 3 seconds after it is heard;
// - talk about the meeting maps nothing (Claude answers {}), and the next line goes at the next chance;
// - once the call has something on the map, a lone line waits up to 10 seconds again;
// - the requests carry 1.6.15's rules, and no <org_domains> (this app has no Google account).
//
// Run: node test/map-only/run-first-update.mjs      (about a minute; SAW_APP_BIN=<exe> for a build)
import assert from 'node:assert/strict';
import path from 'node:path';
import { callHelpers, check, contentOf, finish, launch, part, say, setUp, tagOf, waitFor } from './harness.mjs';
import { LISTEN_SCRIPT } from '../e2e/mock-server.mjs';

const env = await setUp('saw-first-');
const { claude } = env;
LISTEN_SCRIPT.length = 0; // nobody speaks until a check says so

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const between = (ms, lo, hi, what) => assert.ok(ms >= lo && ms <= hi, `${what}: ${secs(ms)}, expected ${secs(lo)} to ${secs(hi)}`);

let a;
await part('The first update of a call, at the pace of a real one', async () => {
  a = await check('the app starts, with both keys', async () => {
    const x = await launch(env, { userData: path.join(env.tmp, 'profile-f'), fast: false });
    await x.control.locator('#importBtn').click();
    await x.control.locator('#keys').waitFor({ state: 'hidden', timeout: 20000 });
    return x;
  }, { must: true });
  const { control } = a;
  const { heard, startCall, stopCall } = callHelpers(a, claude);
  const mapText = () => control.locator('#mapText').textContent();
  /** Says one line; resolves with the moment the app has it. */
  const hear = async (text) => {
    const n = await heard();
    say(text);
    await waitFor(async () => (await heard()) === n + 1, { what: `“${text}” to be heard`, every: 40 });
    return Date.now();
  };
  const request = (n, what) => waitFor(() => claude.log.length >= n && claude.log[n - 1], { what, every: 40 });

  await check('a call starts, only its own side written down', async () => {
    await waitFor(async () => (await control.locator('#micDevice option').count()) > 0, { what: 'the microphones' });
    await control.locator('#micDevice').selectOption('');
    await startCall();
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

  await check('it carries 1.6.15’s rules, and no email domains', async () => {
    const system = first.body.system[0].text;
    assert.match(system, /Remarks about running the meeting and the tools it runs on are not about any enterprise/);
    assert.match(system, /even in one sentence, add the value stream that implies/);
    assert.match(system, /questions: 2 to 4 short, neutral questions/);
    assert.match(tagOf(first, 'new_lines'), /can you hear me\?/);
    assert.ok(contentOf(first).startsWith('<sketch>\n'), contentOf(first).slice(0, 80));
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
    await waitFor(async () => /^Mapped: 1 value stream/.test(await mapText()), { what: 'the map to fill in' });
  }, { must: true });

  await check('with something on the map, a lone line waits 10 seconds again', async () => {
    const at = await hear('Then they book a slot.');
    const third = await request(3, 'the third update');
    between(third.at - at, 9200, 11500, 'sent after');
    console.log(`      (${secs(third.at - at)})`);
  });

  await check('the call stops, and what it mapped stays', async () => {
    await stopCall();
    assert.match(await mapText(), /^Last call: 1 value stream/);
  });
});
await a?.app.close().catch(() => {});
await env.tearDown();
finish(env);
