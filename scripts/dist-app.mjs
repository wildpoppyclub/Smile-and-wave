// Builds the desktop app installer into dist-app/.
//
//   npm run app:dist              installer for this computer
//   npm run app:dist -- --win     Windows installer (.exe), from Windows, macOS or Linux
//   npm run app:dist -- --mac     macOS disk image (.dmg), on a Mac
//   npm run app:dist -- --linux   Linux AppImage
//   add --dir                     for an unpacked app you can run in place, no installer
//
// Output: Smile-and-Wave-Setup-<version>.exe, Smile-and-Wave-<version>-mac-universal.dmg,
// Smile-and-Wave-<version>-linux-x86_64.AppImage

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arch, build, Platform } from 'electron-builder';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dirOnly = args.includes('--dir');
const os =
  (args.includes('--win') && 'win') ||
  (args.includes('--mac') && 'mac') ||
  (args.includes('--linux') && 'linux') ||
  { win32: 'win', darwin: 'mac' }[process.platform] ||
  'linux';

if (os === 'win' && process.platform !== 'win32') {
  // NSIS makes its uninstaller by running a special build of the installer, which off
  // Windows needs Wine. electron-builder can instead read the uninstaller straight out
  // of that build (its route on recent macOS); take that route on Linux too.
  const require = createRequire(import.meta.url);
  require(path.join(root, 'node_modules/app-builder-lib/out/util/macosVersion.js')).isMacOsCatalina = () => true;
}

const targets = {
  win: () => Platform.WINDOWS.createTarget(dirOnly ? ['dir'] : ['nsis'], Arch.x64),
  mac: () => Platform.MAC.createTarget(dirOnly ? ['dir'] : ['dmg'], Arch.universal),
  linux: () => Platform.LINUX.createTarget(dirOnly ? ['dir'] : ['AppImage'], Arch.x64),
}[os]();

try {
  await build({
    targets,
    publish: 'never',
    // The AppImage launcher only accepts letters, digits and a few symbols in the
    // app name, so Linux builds are called "Smile and Wave". On macOS, scripts/mac-sign.cjs
    // checks the signed universal app before it goes into the .dmg.
    config:
      os === 'linux' ? { productName: 'Smile and Wave' } : os === 'mac' ? { afterSign: path.join(root, 'scripts/mac-sign.cjs') } : undefined,
  });
} catch (e) {
  console.error(e.message || e);
  process.exitCode = 1;
}
