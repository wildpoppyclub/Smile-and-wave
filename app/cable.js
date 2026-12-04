// VB-CABLE for Windows: the free virtual audio cable that carries Zoom or Teams
// sound into Smile & Wave. A copy of the official package ships with the app
// (VB-Audio allows bundling it as is; see app/vendor/vbcable/README.md), and the
// first time the app opens it checks vb-audio.com for a newer package.
//
// Installing runs VB-Audio's own signed setup program, silently (-i -h), after
// Windows asks the user for permission (UAC). Windows may then ask once more
// whether to install VB-Audio's device software.
//
// VB-CABLE is donationware by VB-Audio Software, www.vb-cable.com. All
// participations are welcome.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const CABLE_PAGE = 'https://vb-audio.com/Cable/';
export const ORIGIN = 'www.vb-cable.com';
export const SETUP_EXE = 'VBCABLE_Setup_x64.exe'; // 64-bit Windows, Intel and ARM
export const SETUP_ARGS = ['-i', '-h']; // install, hidden
// The package that ships inside the app, byte for byte as VB-Audio publishes it.
export const BUNDLED = {
  pack: 46,
  file: 'VBCABLE_Driver_Pack46.zip',
  sha256: 'bc44e8974191a5a2427d6c979e2dab08dbb09925f3f435dfa2f0ba3e45b6eb90',
  driverVersion: '3.5.2.0',
};
// Who signs VB-Audio's setup programs (checked before running a downloaded one).
const SIGNER = /BUREL VINCENT|VB-Audio/i;
const ERROR_CANCELLED = 1223; // the user said no to the Windows permission prompt

export function packUrl(pack) {
  return `https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack${pack}.zip`;
}

/** The newest Windows driver package linked from the VB-CABLE page, or null. */
export function latestPackFrom(html) {
  let best = null;
  for (const m of String(html || '').matchAll(/VBCABLE_Driver_Pack(\d{2,4})\.zip/gi)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && (best === null || n > best)) best = n;
  }
  return best;
}

/** "DriverVer = 10/31/2026,3.5.2.0" -> "3.5.2.0" */
export function driverVersionFromInf(text) {
  const m = String(text || '').match(/^\s*DriverVer\s*=\s*[^,\r\n]*,\s*([\d.]+)/im);
  return m ? m[1] : null;
}

/** -1, 0 or 1, comparing dotted versions numerically ("3.10" > "3.9"). */
export function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map(Number);
  const pb = String(b || '0').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Reads a .zip into a Map of file name -> Buffer (stored and deflated entries;
 * enough for VB-Audio's packages). Names that could escape the target folder are refused.
 */
export function readZip(buf) {
  const u32 = (o) => buf.readUInt32LE(o);
  const u16 = (o) => buf.readUInt16LE(o);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (u32(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = u16(eocd + 10);
  let p = u32(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (u32(p) !== 0x02014b50) throw new Error('bad zip directory');
    const method = u16(p + 10);
    const compressed = u32(p + 20);
    const size = u32(p + 24);
    const nameLen = u16(p + 28);
    const extraLen = u16(p + 30);
    const commentLen = u16(p + 32);
    const local = u32(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue; // folder
    if (/(^|[\\/])\.\.([\\/]|$)/.test(name) || /^[\\/]|^[a-z]:/i.test(name)) throw new Error(`unsafe name in zip: ${name}`);
    if (u32(local) !== 0x04034b50) throw new Error('bad zip entry');
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    const raw = buf.subarray(start, start + compressed);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`unsupported zip method ${method}`);
    if (data.length !== size) throw new Error(`size mismatch for ${name}`);
    files.set(name.replace(/\\/g, '/'), data);
  }
  return files;
}

// ---------------------------------------------------------------------------
// Windows plumbing (PowerShell), kept small and passed paths through the
// environment so nothing needs quoting.

const PS_SIGNATURE = `
$s = Get-AuthenticodeSignature -LiteralPath $env:SAW_FILE
[pscustomobject]@{ status = [string]$s.Status; subject = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress
`;

const PS_RUN_ELEVATED = `
try {
  $p = Start-Process -FilePath $env:SAW_FILE -ArgumentList $env:SAW_ARGS.Split(' ') -WorkingDirectory $env:SAW_DIR -Verb RunAs -PassThru -ErrorAction Stop
} catch { exit ${ERROR_CANCELLED} }
$null = $p.Handle
$p.WaitForExit()
exit $p.ExitCode
`;

const PS_DRIVER_VERSION = `
$d = Get-CimInstance Win32_PnPSignedDriver -Filter "DeviceName LIKE '%VB-Audio Virtual Cable%'" -ErrorAction SilentlyContinue | Select-Object -First 1
if ($d) { [pscustomobject]@{ version = [string]$d.DriverVersion } | ConvertTo-Json -Compress } else { '{}' }
`;

function powershellPath() {
  const root = process.env.SystemRoot || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Runs a PowerShell script; resolves { code, stdout }. */
export function runPowerShell(script, env = {}, timeoutMs = 60000) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      powershellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { env: { ...process.env, ...env }, windowsHide: true, timeout: timeoutMs, maxBuffer: 1 << 20 },
      (err, stdout) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || '').trim() }),
    );
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------

export class CableInstaller {
  /**
   * @param {object} o
   * @param {string} o.bundledZip  path of the package shipped with the app
   * @param {string} o.workDir     where packages are unpacked (a temp folder)
   * @param {(url:string, init?:object)=>Promise<Response>} o.fetch
   * @param {typeof runPowerShell} [o.powershell]
   */
  constructor({ bundledZip, workDir, fetch, powershell = runPowerShell }) {
    this.bundledZip = bundledZip;
    this.workDir = workDir;
    this.fetch = fetch;
    this.powershell = powershell;
    this.busy = null;
  }

  /** Newest pack number on vb-audio.com, or null when offline. */
  async checkLatest(timeoutMs = 6000) {
    try {
      const res = await this.fetch(CABLE_PAGE, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      return latestPackFrom(await res.text());
    } catch {
      return null;
    }
  }

  /** The installed VB-CABLE driver version ("3.5.2.0"), or null. */
  async installedDriverVersion() {
    const r = await this.powershell(PS_DRIVER_VERSION, {}, 30000);
    return parseJson(r.stdout)?.version || null;
  }

  async bundled() {
    const zip = await readFile(this.bundledZip);
    if (sha256(zip) !== BUNDLED.sha256) throw new Error('the VB-CABLE package inside the app is damaged; reinstall Smile & Wave');
    return { pack: BUNDLED.pack, zip, source: 'bundled' };
  }

  async download(pack, timeoutMs = 90000) {
    const res = await this.fetch(packUrl(pack), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
    const zip = Buffer.from(await res.arrayBuffer());
    return { pack, zip, source: 'download' };
  }

  async unpack({ pack, zip }) {
    const files = readZip(zip);
    if (!files.has(SETUP_EXE)) throw new Error(`${SETUP_EXE} is missing from the package`);
    const dir = path.join(this.workDir, `VBCABLE_Driver_Pack${pack}`);
    await rm(dir, { recursive: true, force: true });
    for (const [name, data] of files) {
      const target = path.join(dir, name);
      if (!target.startsWith(dir + path.sep)) throw new Error(`unsafe name in zip: ${name}`);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, data);
    }
    const inf = files.get('vbMmeCable64_win10.inf');
    return { dir, setup: path.join(dir, SETUP_EXE), driverVersion: inf ? driverVersionFromInf(inf.toString('latin1')) : null };
  }

  /** True when Windows says the setup program carries VB-Audio's valid signature. */
  async verifySignature(file) {
    const r = await this.powershell(PS_SIGNATURE, { SAW_FILE: file }, 30000);
    const sig = parseJson(r.stdout);
    return Boolean(sig && sig.status === 'Valid' && SIGNER.test(sig.subject || ''));
  }

  /**
   * Installs the newest VB-CABLE: a newer package from vb-audio.com when there
   * is one (signature checked), otherwise the copy inside the app.
   * @returns {Promise<{ok:boolean, pack?:number, driverVersion?:string, source?:string, reason?:string, message?:string, latest?:number|null}>}
   */
  install({ onProgress = () => {} } = {}) {
    this.busy ??= this.doInstall(onProgress).finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  async doInstall(onProgress) {
    try {
      onProgress('checking');
      const latest = await this.checkLatest();
      let prepared = null;
      if (latest && latest > BUNDLED.pack) {
        try {
          onProgress('downloading', { pack: latest });
          const pkg = await this.download(latest);
          onProgress('verifying', { pack: latest });
          const unpacked = await this.unpack(pkg);
          if (await this.verifySignature(unpacked.setup)) prepared = { ...pkg, ...unpacked };
        } catch {
          prepared = null; // fall back to the copy inside the app
        }
      }
      if (!prepared) {
        const pkg = await this.bundled();
        prepared = { ...pkg, ...(await this.unpack(pkg)) };
      }
      onProgress('installing', { pack: prepared.pack });
      const r = await this.powershell(PS_RUN_ELEVATED, { SAW_FILE: prepared.setup, SAW_DIR: prepared.dir, SAW_ARGS: SETUP_ARGS.join(' ') }, 10 * 60000);
      if (r.code === ERROR_CANCELLED) return { ok: false, reason: 'declined', latest };
      if (r.code === -1) return { ok: false, reason: 'error', message: 'Could not start the VB-CABLE setup program.', latest };
      // VB-Audio doesn't document its exit codes, so success is judged by the
      // CABLE devices appearing (straight away, or after a restart).
      return { ok: true, pack: prepared.pack, driverVersion: prepared.driverVersion, source: prepared.source, exitCode: r.code, latest };
    } catch (e) {
      return { ok: false, reason: 'error', message: e.message };
    }
  }
}
