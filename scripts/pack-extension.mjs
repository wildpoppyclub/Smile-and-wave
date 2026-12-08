// Packs the Chrome extension for the Chrome Web Store:
//   dist-store/Smile-and-Wave-chrome-<version>.zip
//
// The same files as extension/, except that manifest.json loses its "key": the
// store refuses a package with one and gives the item its own ID. (The key
// only pins the ID of the unpacked copy that the desktop app adds to Chrome.)
//
//   node scripts/pack-extension.mjs [outDir]

import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.argv[2] || path.join(root, 'dist-store'));
const manifest = JSON.parse(readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'));
const zipName = `Smile-and-Wave-chrome-${manifest.version}.zip`;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'saw-pack-'));
try {
  const dir = path.join(tmp, 'extension');
  cpSync(path.join(root, 'extension'), dir, {
    recursive: true,
    filter: (src) => !/(^|[\\/])(\.DS_Store|Thumbs\.db)$/.test(src),
  });
  delete manifest.key;
  writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, zipName);
  if (existsSync(out)) rmSync(out);
  // manifest.json at the top of the zip, as the store wants.
  execFileSync('zip', ['-q', '-r', '-X', out, '.'], { cwd: dir, stdio: 'inherit' });
  console.log(out);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
