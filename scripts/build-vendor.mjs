// Bundles the official Anthropic TypeScript SDK into a single ES module that the
// extension can import directly (MV3 extensions cannot load remote code, and we
// want "Load unpacked" to work without a build step for end users).
//
//   npm run vendor
//
import { build } from 'esbuild';
import { copyFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sdkPkg = JSON.parse(readFileSync(path.join(root, 'node_modules/@anthropic-ai/sdk/package.json'), 'utf8'));

await build({
  stdin: {
    contents: "export { default as Anthropic } from '@anthropic-ai/sdk';\n",
    resolveDir: root,
    sourcefile: 'anthropic-entry.mjs',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome116'],
  minify: true,
  legalComments: 'eof',
  banner: { js: `// @anthropic-ai/sdk ${sdkPkg.version} (Apache-2.0) bundled by scripts/build-vendor.mjs. Do not edit.` },
  outfile: path.join(root, 'extension/vendor/anthropic-sdk.mjs'),
  logLevel: 'info',
});

// Apache-2.0 requires the licence to travel with redistributed copies.
copyFileSync(path.join(root, 'node_modules/@anthropic-ai/sdk/LICENSE'), path.join(root, 'extension/vendor/LICENSE-anthropic-sdk.txt'));
