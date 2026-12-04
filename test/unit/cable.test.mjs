import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  BUNDLED,
  CableInstaller,
  compareVersions,
  driverVersionFromInf,
  latestPackFrom,
  packUrl,
  readZip,
  sha256,
  SETUP_EXE,
} from '../../app/cable.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUNDLED_ZIP = path.join(ROOT, 'app', 'vendor', 'vbcable', BUNDLED.file);

/** A minimal zip writer (deflate), so tests can make "newer" packages. */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const packed = deflateRawSync(data);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, packed);
    centrals.push(central, n);
    offset += local.length + n.length + packed.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

function fakeFetch(routes, log = []) {
  return async (url) => {
    log.push(url);
    const r = routes[url];
    if (r instanceof Error) throw r;
    if (r === undefined) return new Response('not found', { status: 404 });
    return new Response(r, { status: 200 });
  };
}

function fakePowerShell({ signature = 'Valid', subject = 'CN=BUREL VINCENT Entrepreneur individuel', exit = 0 } = {}, log = []) {
  return async (script, env) => {
    const kind = script.includes('RunAs') ? 'install' : script.includes('Authenticode') ? 'signature' : 'driver';
    log.push({ kind, env });
    if (kind === 'install') return { code: exit, stdout: '' };
    if (kind === 'signature') return { code: 0, stdout: JSON.stringify({ status: signature, subject }) };
    return { code: 0, stdout: JSON.stringify({ version: '3.3.1.7' }) };
  };
}

const page = (...packs) => packs.map((n) => `<a href="${packUrl(n)}">VBCABLE_Driver_Pack${n}.zip</a>`).join('\n');

test('finds the newest VB-CABLE package on the download page', () => {
  assert.equal(latestPackFrom(page(43, 46)), 46);
  assert.equal(latestPackFrom(page(46, 43, 47)), 47);
  assert.equal(latestPackFrom('<a href="VBCable_MACDriver_Pack108.zip">mac</a>'), null);
  assert.equal(latestPackFrom(''), null);
});

test('reads driver versions and compares them', () => {
  assert.equal(driverVersionFromInf('[Version]\r\nProvider=%ManufacturerName%\r\nDriverVer = 10/31/2026,3.5.2.0\r\n'), '3.5.2.0');
  assert.equal(compareVersions('3.3.1.7', '3.5.2.0'), -1);
  assert.equal(compareVersions('3.10.0.0', '3.9.9.9'), 1);
  assert.equal(compareVersions('3.5.2.0', '3.5.2'), 0);
});

test('the package inside the app is the official Pack46, unchanged', async () => {
  const zip = await readFile(BUNDLED_ZIP);
  assert.equal(sha256(zip), BUNDLED.sha256);
  const files = readZip(zip);
  assert.equal(files.size, 31);
  assert.ok(files.has(SETUP_EXE));
  assert.equal(files.get(SETUP_EXE).length, 937728);
  assert.equal(driverVersionFromInf(files.get('vbMmeCable64_win10.inf').toString('latin1')), BUNDLED.driverVersion);
  assert.match(files.get('readme.txt').toString('latin1'), /www\.vb-cable\.com/);
});

test('refuses zip entries that would escape the folder', () => {
  assert.throws(() => readZip(makeZip({ '../evil.exe': 'x' })), /unsafe/);
  assert.throws(() => readZip(makeZip({ 'C:/Windows/evil.exe': 'x' })), /unsafe/);
});

async function withInstaller(options, fn) {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'saw-cable-'));
  try {
    await fn(new CableInstaller({ bundledZip: BUNDLED_ZIP, workDir, ...options }), workDir);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

test('installs the bundled package when it is the newest', async () => {
  const fetches = [];
  const ps = [];
  const stages = [];
  await withInstaller({ fetch: fakeFetch({ 'https://vb-audio.com/Cable/': page(43, 46) }, fetches), powershell: fakePowerShell({}, ps) }, async (c, workDir) => {
    const r = await c.install({ onProgress: (stage) => stages.push(stage) });
    assert.equal(r.ok, true);
    assert.equal(r.pack, 46);
    assert.equal(r.source, 'bundled');
    assert.equal(r.driverVersion, '3.5.2.0');
    assert.deepEqual(stages, ['checking', 'installing']);
    assert.deepEqual(fetches, ['https://vb-audio.com/Cable/']); // nothing downloaded
    const install = ps.find((x) => x.kind === 'install');
    assert.equal(install.env.SAW_FILE, path.join(workDir, 'VBCABLE_Driver_Pack46', SETUP_EXE));
    assert.equal(install.env.SAW_ARGS, '-i -h');
    const setup = await readFile(install.env.SAW_FILE);
    assert.equal(setup.length, 937728); // unpacked exactly
  });
});

test('downloads, verifies and installs a newer package', async () => {
  const newer = makeZip({ [SETUP_EXE]: 'MZ new setup', 'vbMmeCable64_win10.inf': 'DriverVer = 01/15/2027,3.6.0.0\n' });
  const ps = [];
  const stages = [];
  const routes = { 'https://vb-audio.com/Cable/': page(46, 47), [packUrl(47)]: newer };
  await withInstaller({ fetch: fakeFetch(routes), powershell: fakePowerShell({}, ps) }, async (c) => {
    const r = await c.install({ onProgress: (stage) => stages.push(stage) });
    assert.equal(r.ok, true);
    assert.equal(r.pack, 47);
    assert.equal(r.source, 'download');
    assert.equal(r.driverVersion, '3.6.0.0');
    assert.deepEqual(stages, ['checking', 'downloading', 'verifying', 'installing']);
    assert.deepEqual(ps.map((x) => x.kind), ['signature', 'install']);
  });
});

test('a download without VB-Audio’s signature falls back to the bundled package', async () => {
  const newer = makeZip({ [SETUP_EXE]: 'MZ tampered' });
  const routes = { 'https://vb-audio.com/Cable/': page(47), [packUrl(47)]: newer };
  for (const sig of [{ signature: 'HashMismatch' }, { subject: 'CN=Someone Else' }]) {
    await withInstaller({ fetch: fakeFetch(routes), powershell: fakePowerShell(sig) }, async (c) => {
      const r = await c.install();
      assert.equal(r.ok, true);
      assert.equal(r.pack, 46);
      assert.equal(r.source, 'bundled');
    });
  }
});

test('works offline from the bundled package', async () => {
  await withInstaller({ fetch: fakeFetch({ 'https://vb-audio.com/Cable/': new Error('offline') }), powershell: fakePowerShell() }, async (c) => {
    const r = await c.install();
    assert.equal(r.ok, true);
    assert.equal(r.pack, 46);
    assert.equal(r.latest, null);
  });
});

test('reports when the Windows permission prompt is declined', async () => {
  await withInstaller({ fetch: fakeFetch({}), powershell: fakePowerShell({ exit: 1223 }) }, async (c) => {
    const r = await c.install();
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'declined');
  });
});

test('one install at a time', async () => {
  const ps = [];
  await withInstaller({ fetch: fakeFetch({}), powershell: fakePowerShell({}, ps) }, async (c) => {
    const [a, b] = await Promise.all([c.install(), c.install()]);
    assert.equal(a, b);
    assert.equal(ps.filter((x) => x.kind === 'install').length, 1);
  });
});
