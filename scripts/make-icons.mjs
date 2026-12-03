// Renders the extension icon SVG to PNGs with the pre-installed Chromium.
//   npm run icons
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Playwright is resolved like `require('playwright')` so a globally installed copy works too.
const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, 'extension/icons');
mkdirSync(out, { recursive: true });

function svg(size) {
  const arcs = size >= 48
    ? `<path d="M100 18c6 3 10 8 12 14" fill="none" stroke="#0f766e" stroke-width="6" stroke-linecap="round" opacity=".9"/>
       <path d="M108 6c9 4 16 12 19 22" fill="none" stroke="#0f766e" stroke-width="6" stroke-linecap="round" opacity=".55"/>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${size}" height="${size}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2dd4bf"/><stop offset="1" stop-color="#22c55e"/>
    </linearGradient>
  </defs>
  <circle cx="62" cy="66" r="${size >= 48 ? 54 : 60}" fill="url(#g)"/>
  <circle cx="44" cy="54" r="${size >= 32 ? 7.5 : 9}" fill="#053b36"/>
  <circle cx="80" cy="54" r="${size >= 32 ? 7.5 : 9}" fill="#053b36"/>
  <path d="M36 76c7 14 16 21 26 21s19-7 26-21" fill="none" stroke="#053b36" stroke-width="${size >= 32 ? 9 : 12}" stroke-linecap="round"/>
  ${arcs}
</svg>`;
}

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
for (const size of [16, 32, 48, 128]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg(size)}</body></html>`);
  const buf = await page.locator('svg').screenshot({ omitBackground: true });
  writeFileSync(path.join(out, `icon${size}.png`), buf);
  console.log('wrote', `icon${size}.png`);
}
writeFileSync(path.join(out, 'icon.svg'), svg(128));

// Desktop app icon for the installers (electron-builder makes .icns/.ico from it).
const buildDir = path.join(root, 'app/build');
mkdirSync(buildDir, { recursive: true });
await page.setViewportSize({ width: 1024, height: 1024 });
await page.setContent(`<html><body style="margin:0;background:transparent">${svg(1024)}</body></html>`);
writeFileSync(path.join(buildDir, 'icon.png'), await page.locator('svg').screenshot({ omitBackground: true }));
console.log('wrote app/build/icon.png');
await browser.close();
