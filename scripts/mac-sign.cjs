// electron-builder "afterSign" hook: checks the signed macOS app before it goes into the .dmg.
//
// Without an Apple Developer ID the app is ad-hoc signed ("identity": "-"), after the x64
// and arm64 builds are merged into one universal app. Apple Silicon Macs refuse to run a
// binary whose signature is missing or broken ("is damaged and can't be opened"), so this
// fails the build if any nested binary, helper or framework doesn't verify, instead of
// shipping a .dmg that can't open. Gatekeeper's verdict (spctl) is only logged: an app that
// isn't notarized is always rejected there until it's signed with a Developer ID.
//
// Runs on macOS only (the CI macOS job, or a Mac); elsewhere there is no codesign to run.

const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  try {
    run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);
  } catch (e) {
    throw new Error(`The signed app doesn't verify, so it would not open on a Mac:\n${e.stderr || e.message}`);
  }
  for (const arch of ['x86_64', 'arm64']) {
    try {
      run('codesign', ['--verify', '--strict', '--arch', arch, app]);
    } catch (e) {
      throw new Error(`The ${arch} part of the universal app has no valid signature:\n${e.stderr || e.message}`);
    }
  }
  console.log(`  • verified signature  app=${path.basename(app)} (codesign --verify --deep --strict, x86_64 and arm64)`);

  try {
    run('spctl', ['--assess', '--type', 'execute', '-vv', app]);
    console.log('  • Gatekeeper accepts the app');
  } catch (e) {
    const why = String(e.stderr || e.message).trim().split('\n').pop();
    console.log(`  • Gatekeeper rejects the app until it is notarized (expected without a Developer ID): ${why}`);
  }
};
