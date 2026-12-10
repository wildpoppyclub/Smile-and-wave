// Test helper, run with Electron: writes a stand-in for the installed Smile & Wave's settings
// folder, with the given (test) keys sealed by safeStorage exactly as that app seals them.
//   SEAL_DIR=<folder> SEAL_VALUES='{"deepgramApiKey":"…"}' electron test/map-only/seal-keys.cjs
const { app, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const dir = process.env.SEAL_DIR;
app.setPath('userData', dir);
app.whenReady().then(() => {
  const settings = {};
  for (const [k, v] of Object.entries(JSON.parse(process.env.SEAL_VALUES || '{}'))) {
    settings[k] = { enc: safeStorage.encryptString(String(v)).toString('base64') };
  }
  fs.writeFileSync(path.join(dir, 'smile-and-wave.json'), JSON.stringify({ version: 1, local: { settings } }, null, 2));
  setTimeout(() => app.quit(), 300); // "Local State" (with the sealed AES key) is written on the way out
});
