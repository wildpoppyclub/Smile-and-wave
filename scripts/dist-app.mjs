// Builds the desktop app installer for this computer's platform, into dist-app/:
//   macOS   → Smile-and-Wave-<version>-mac-universal.dmg
//   Windows → Smile-and-Wave-<version>-win-x64.exe
//   Linux   → Smile-and-Wave-<version>-linux-x86_64.AppImage
// Extra arguments are passed on to electron-builder, e.g. `npm run app:dist -- --dir`
// for an unpacked app you can run in place.

import { build } from 'electron-builder';

const args = process.argv.slice(2);
const dirOnly = args.includes('--dir');
const linux = process.platform === 'linux';

try {
  await build({
    publish: 'never',
    ...(dirOnly ? { dir: true } : {}),
    // The AppImage launcher only accepts letters, digits and a few symbols in the
    // app name, so Linux builds are called "Smile and Wave".
    config: linux ? { productName: 'Smile and Wave' } : undefined,
  });
} catch (e) {
  console.error(e.message || e);
  process.exitCode = 1;
}
