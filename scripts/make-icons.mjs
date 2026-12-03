// Renders the Smile & Wave mark: a rough, jagged line (what they said) that
// turns into a smooth wave (what you hear).
//   npm run icons
// Writes extension/icons/*.png + icon.svg, app/build/icon.png (macOS and
// Linux), app/build/icon.ico (Windows, with heavier strokes at small sizes)
// and the tray icons in app/assets.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Playwright is resolved like `require('playwright')` so a globally installed copy works too.
const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const extIcons = path.join(root, 'extension/icons');
const buildDir = path.join(root, 'app/build');
mkdirSync(extIcons, { recursive: true });
mkdirSync(buildDir, { recursive: true });

const MARK = {
  jag: 'M17 64 L27 38 L37 90 L47 46 L56 78 L63 60',
  smooth: 'M63 60 C69 49 76 49 82 64 C88 79 95 79 101 64 C104 57 108 56 111 60',
};
// At 16-20 px three spikes blur into one; two read better.
const SMALL_JAG = 'M17 66 L31 36 L46 92 L63 60';
const TILE = '#111113';
const JAG = '#5a5a63';
const WAVE = '#3ddc97';

// Small renders get heavier strokes so the mark survives at 16 px.
function strokeFor(px) {
  if (px <= 16) return 11;
  if (px <= 24) return 10;
  if (px <= 32) return 9;
  if (px <= 48) return 8.25;
  return 7.5;
}

// `inset` leaves the transparent margin macOS expects around a Dock icon.
function svg(px, { inset = 0, radius = 30 } = {}) {
  const sw = strokeFor(px);
  const scale = (128 - inset * 2) / 128;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${px}" height="${px}">
  <g transform="translate(${inset} ${inset}) scale(${scale})">
    <rect width="128" height="128" rx="${radius}" fill="${TILE}"/>
    <path d="${px <= 20 ? SMALL_JAG : MARK.jag}" fill="none" stroke="${JAG}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${MARK.smooth}" fill="none" stroke="${WAVE}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
</svg>`;
}

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });

async function png(px, opts) {
  await page.setViewportSize({ width: px, height: px });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg(px, opts)}</body></html>`);
  return page.locator('svg').screenshot({ omitBackground: true });
}

// Raw RGBA pixels, for the classic (BMP) entries of the .ico.
async function rgba(px, opts) {
  await page.setContent('<html><body style="margin:0"></body></html>');
  const data = await page.evaluate(
    async ({ markup, px }) => {
      const img = new Image();
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = px;
      c.height = px;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, px, px);
      return Array.from(ctx.getImageData(0, 0, px, px).data);
    },
    { markup: svg(px, opts), px },
  );
  return Uint8Array.from(data);
}

// A 32-bit BMP icon entry: BITMAPINFOHEADER, bottom-up BGRA rows, AND mask.
function bmpEntry(px, pixels) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(px, 4);
  header.writeInt32LE(px * 2, 8); // colour + mask
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(px * px * 4, 20);
  const color = Buffer.alloc(px * px * 4);
  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      const src = ((px - 1 - y) * px + x) * 4;
      const dst = (y * px + x) * 4;
      color[dst] = pixels[src + 2];
      color[dst + 1] = pixels[src + 1];
      color[dst + 2] = pixels[src];
      color[dst + 3] = pixels[src + 3];
    }
  }
  const maskRow = Math.ceil(px / 32) * 4;
  const mask = Buffer.alloc(maskRow * px); // all zero: alpha decides
  return Buffer.concat([header, color, mask]);
}

function ico(entries) {
  const head = Buffer.alloc(6 + entries.length * 16);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  let offset = head.length;
  entries.forEach(({ px, data }, i) => {
    const o = 6 + i * 16;
    head.writeUInt8(px >= 256 ? 0 : px, o);
    head.writeUInt8(px >= 256 ? 0 : px, o + 1);
    head.writeUInt8(0, o + 2);
    head.writeUInt8(0, o + 3);
    head.writeUInt16LE(1, o + 4);
    head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(data.length, o + 8);
    head.writeUInt32LE(offset, o + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...entries.map((e) => e.data)]);
}

// Chrome extension icons: full tile.
for (const px of [16, 32, 48, 128]) {
  writeFileSync(path.join(extIcons, `icon${px}.png`), await png(px, { radius: px <= 16 ? 26 : 30 }));
  console.log('wrote', `extension/icons/icon${px}.png`);
}
writeFileSync(path.join(extIcons, 'icon.svg'), svg(128));

// macOS / Linux app icon: the 824 px tile inside a 1024 px canvas (Big Sur grid).
writeFileSync(path.join(buildDir, 'icon.png'), await png(1024, { inset: 12.5, radius: 29 }));
console.log('wrote app/build/icon.png');

// Windows: classic entries for the small sizes Explorer and the taskbar use, PNG for 256.
const entries = [];
for (const px of [16, 20, 24, 32, 40, 48, 64]) {
  entries.push({ px, data: bmpEntry(px, await rgba(px, { radius: px <= 16 ? 26 : 30 })) });
}
entries.push({ px: 256, data: await png(256) });
writeFileSync(path.join(buildDir, 'icon.ico'), ico(entries));
console.log('wrote app/build/icon.ico');

// Tray icons: the bare mark, no tile. Windows and Linux get 16, 24 and 32 px (Electron picks
// the @1.5x and @2x files on scaled displays); macOS gets a template image it tints itself.
const assets = path.join(root, 'app/assets');
mkdirSync(assets, { recursive: true });
for (const [name, px, jag, wave] of [
  ['tray.png', 16, '#8a8a93', '#3ddc97'],
  ['tray@1.5x.png', 24, '#8a8a93', '#3ddc97'],
  ['tray@2x.png', 32, '#8a8a93', '#3ddc97'],
  ['trayTemplate.png', 18, '#000000', '#000000'],
  ['trayTemplate@2x.png', 36, '#000000', '#000000'],
]) {
  await page.setViewportSize({ width: px, height: px });
  const sw = strokeFor(px) + 1;
  await page.setContent(`<html><body style="margin:0;background:transparent"><svg xmlns="http://www.w3.org/2000/svg" viewBox="12 24 104 80" width="${px}" height="${px}">
    <path d="${px <= 20 ? SMALL_JAG : MARK.jag}" fill="none" stroke="${jag}" stroke-opacity="${name.includes('Template') ? 0.55 : 1}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${MARK.smooth}" fill="none" stroke="${wave}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/></svg></body></html>`);
  writeFileSync(path.join(assets, name), await page.locator('svg').screenshot({ omitBackground: true }));
  console.log('wrote', `app/assets/${name}`);
}
await browser.close();
