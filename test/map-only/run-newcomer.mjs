// Smile & Wave Map as someone who was sent it has it, on Windows or a Mac: no Smile & Wave on the
// computer, no virtual cable and no keys yet. Off-screen, offline, playing nothing. The first screen
// asks for the two keys; with them, Start alone hears what the computer plays and the microphone,
// and the map fills in; closing the window ends the app.
//
// On a Mac the app hears the Mac's real sound even here (the fake devices don't stand in for it), so
// the test plays a voice with afplay, aloud; and whatever runs the test must be allowed to record the
// system audio, or macOS asks and everything waits.
//
// Run: node test/map-only/run-newcomer.mjs      (SAW_APP_BIN=<exe, or the program inside the .app>)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { callHelpers, check, finish, KEYS, launch, part, setUp, sleep, waitFor } from './harness.mjs';

const env = await setUp('saw-new-', { mainApp: false });
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const here = process.platform === 'darwin' ? 'Mac' : 'PC';
const userData = path.join(env.tmp, 'profile-n');
let voice = null;
const play = () => {
  if (here !== 'Mac') return;
  voice = spawn('afplay', [env.wav], { stdio: 'ignore' });
  voice.once('exit', (code) => code === 0 && play());
};

await part(`A new person's first call, on a ${here}`, async () => {
  const a = await check('the app opens and asks for two keys; no Smile & Wave to copy them from', async () => {
    const x = await launch(env, { userData, mainDir: env.noMainApp, cable: '' });
    await x.control.locator('#keys').waitFor({ state: 'visible', timeout: 20000 });
    assert.equal(await x.control.locator('#importBtn').isVisible(), false);
    assert.equal(await x.control.locator('#startBtn').isDisabled(), true, 'Start waits for the keys');
    return x;
  }, { must: true });
  const { app, control } = a;
  const text = async (sel) => (await control.locator(sel).innerText()).replace(/\s+/g, ' ').trim();

  await check('it listens to what the computer plays, by itself', async () => {
    await waitFor(async () => (await control.locator('#inputDevice option').count()) > 0, { what: 'the sound choices' });
    assert.equal(await control.locator('#inputDevice').evaluate((s) => s.selectedOptions[0].textContent), `This ${here}’s sound (nothing to set up)`);
    assert.match(await text('#routeHint'), new RegExp(`^Join the call as you always do\\. The map hears everything this ${here} plays`));
    play();
    await waitFor(async () => parseInt(await control.locator('#callLevel').evaluate((x) => x.style.width), 10) > 10, { what: 'its sound on the meter' });
    assert.equal(await control.locator('#error').isVisible(), false, await control.locator('#error').textContent());
  });

  await check('the shortcuts are named as this computer names them', async () => {
    assert.match(await text('.mapcard .hint'), here === 'Mac' ? /⌘ ?\+ ?K \(from anywhere: ⌥ ?\+ ?⌘ ?\+ ?K\)/ : /Ctrl ?\+ ?K \(from anywhere: Ctrl ?\+ ?Alt ?\+ ?K\)/);
  });

  await check('two pasted keys are kept encrypted, and Start is ready', async () => {
    await control.locator('#dgKey').fill(KEYS.deepgram);
    await control.locator('#anKey').fill(KEYS.anthropic);
    if (SHOTS) await control.screenshot({ path: path.join(SHOTS, 'first-screen.png'), mask: [control.locator('#dgKey'), control.locator('#anKey')] });
    await control.locator('#keyForm button[type=submit]').click();
    await control.locator('#keys').waitFor({ state: 'hidden', timeout: 10000 });
    const saved = readFileSync(path.join(userData, 'smile-and-wave-map.json'), 'utf8');
    assert.ok(!saved.includes(KEYS.deepgram) && !saved.includes(KEYS.anthropic));
    assert.equal(await control.locator('#startBtn').isDisabled(), false);
  }, { must: true });

  await check('Start: both sides are written down and the map fills in', async () => {
    const opened = app.waitForEvent('window', { timeout: 20000 });
    await control.locator('#startBtn').click();
    const map = await opened;
    await control.locator('#stopBtn').waitFor({ state: 'visible', timeout: 20000 });
    await waitFor(async () => {
      const said = await control.locator('#lines li').allInnerTexts();
      return said.some((l) => l.startsWith('You:')) && said.some((l) => /^Speaker \d/.test(l));
    }, { timeout: 30000, what: 'both sides' });
    await map.locator('.view', { hasText: 'Bill Customer' }).waitFor({ timeout: 30000 });
    assert.equal((await map.locator('#openSwitcher kbd').innerText()).trim(), here === 'Mac' ? '⌘K' : 'Ctrl K');
    if (SHOTS) {
      await control.screenshot({ path: path.join(SHOTS, 'on-a-call.png') });
      await map.screenshot({ path: path.join(SHOTS, 'map.png') });
    }
  });

  await check('Stop, and the map stays', async () => {
    const { stopCall } = callHelpers(a, env.claude);
    await stopCall();
    assert.match(await text('#mapText'), /^Last call: 1 value stream/);
  });

  await check('closing the window ends the app', async () => {
    const gone = new Promise((r) => app.process().once('exit', () => r(true)));
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('map-only.html')).close();
    }).catch(() => {});
    assert.equal(await Promise.race([gone, sleep(15000).then(() => false)]), true);
  });
});
voice?.kill();
await env.tearDown();
finish(env);
