// Renders the Smile & Wave mark: a classic round yellow smiley face on top of a
// gray office worker (suit, white shirt, green tie).
//   npm run icons
// Writes extension/icons/*.png + icon.svg, app/build/icon.png (macOS and
// Linux), app/build/icon.ico (Windows, simpler drawings at small sizes so the
// face still reads at 16 px), the tray icons in app/assets, and the small
// inline mark in the app's and the extension's pages.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Playwright is resolved like `require('playwright')` so a globally installed copy works too.
const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const extIcons = path.join(root, 'extension/icons');
const buildDir = path.join(root, 'app/build');
mkdirSync(extIcons, { recursive: true });
mkdirSync(buildDir, { recursive: true });

const C = {
  tile: '#111113',
  face: '#ffd23f', // classic smiley yellow
  ink: '#18181b', // eyes and smile
  suit: '#8e929b',
  lapel: '#6a6e77',
  shirt: '#f4f4f6',
  tie: '#3ddc97', // the app's green
};

// Three levels of detail on a 128-unit grid: small renders get a bigger face,
// heavier features and no tie, so the smiley survives at 16 px.
function levelFor(px) {
  if (px <= 20) return 'small';
  if (px <= 36) return 'mid';
  return 'full';
}

const GEO = {
  full: {
    head: { cx: 64, cy: 49, r: 29 },
    eyes: { dx: 10.5, cy: 42, rx: 3.7, ry: 6.3 },
    smile: { d: 'M45.5 54 Q64 77 82.5 54', w: 4.8 },
    top: 86,
  },
  mid: {
    head: { cx: 64, cy: 48, r: 31 },
    eyes: { dx: 11, cy: 41, rx: 4.6, ry: 7.4 },
    smile: { d: 'M44 54 Q64 79 84 54', w: 6.4 },
    top: 87,
  },
  small: {
    head: { cx: 64, cy: 46, r: 34 },
    eyes: { dx: 12.5, cy: 38, rx: 5.6, ry: 9 },
    smile: { d: 'M41.5 53 Q64 84 86.5 53', w: 8.6 },
    top: 88,
  },
};

// The shoulders: a dome from `top` down to `bottom`.
function bodyPath(top, bottom) {
  return `M14 ${bottom} V${top + 32} C14 ${top + 11} 36 ${top} 64 ${top} C92 ${top} 114 ${top + 11} 114 ${top + 32} V${bottom} Z`;
}

/**
 * The figure on a 128-unit grid. `bottom` is where the body is cut off (the
 * tile clips it; a bare mark ends flat). `id` keeps clip-path ids unique.
 */
function figure(level, { bottom = 128, id = 'f', silhouette = false } = {}) {
  const g = GEO[level];
  const body = bodyPath(g.top, bottom);
  const { head, eyes, smile } = g;
  if (silhouette) {
    // One colour, features cut out (macOS template images use only the alpha).
    return `<defs><mask id="${id}-m" maskUnits="userSpaceOnUse" x="0" y="0" width="128" height="128">
      <circle cx="${head.cx}" cy="${head.cy}" r="${head.r}" fill="#fff"/>
      <ellipse cx="${head.cx - eyes.dx}" cy="${eyes.cy}" rx="${eyes.rx}" ry="${eyes.ry}" fill="#000"/>
      <ellipse cx="${head.cx + eyes.dx}" cy="${eyes.cy}" rx="${eyes.rx}" ry="${eyes.ry}" fill="#000"/>
      <path d="${smile.d}" fill="none" stroke="#000" stroke-width="${smile.w}" stroke-linecap="round"/>
      <path d="${body}" fill="#fff"/>
      <path d="M52 ${g.top} L64 ${g.top + 22} L76 ${g.top} Z" fill="#000"/>
    </mask></defs>
    <rect width="128" height="128" fill="#000" mask="url(#${id}-m)"/>`;
  }
  const shirtV = level === 'small' ? `M53 ${g.top} L64 ${g.top + 17} L75 ${g.top} Z` : `M50.5 ${g.top} L64 ${g.top + 28} L77.5 ${g.top} Z`;
  const tie = level === 'full'
    ? `<path d="M60 ${g.top + 1.5} H68 L66.6 ${g.top + 7.5} H61.4 Z" fill="${C.tie}"/>
       <path d="M61.4 ${g.top + 7.5} H66.6 L68.8 ${g.top + 20} L64 ${g.top + 26} L59.2 ${g.top + 20} Z" fill="${C.tie}"/>`
    : level === 'mid'
      ? `<path d="M60.2 ${g.top + 1} H67.8 L69.4 ${g.top + 19} L64 ${g.top + 25} L58.6 ${g.top + 19} Z" fill="${C.tie}"/>`
      : '';
  const lapels = level === 'full'
    ? `<path d="M48 ${g.top - 1} L64 ${g.top + 31} M80 ${g.top - 1} L64 ${g.top + 31}" stroke="${C.lapel}" stroke-width="3.2" fill="none"/>`
    : '';
  return `<defs><clipPath id="${id}-b"><path d="${body}"/></clipPath></defs>
    <path d="${body}" fill="${C.suit}"/>
    <g clip-path="url(#${id}-b)">
      <path d="${shirtV}" fill="${C.shirt}"/>
      ${lapels}
      ${tie}
    </g>
    <circle cx="${head.cx}" cy="${head.cy}" r="${head.r}" fill="${C.face}"/>
    <ellipse cx="${head.cx - eyes.dx}" cy="${eyes.cy}" rx="${eyes.rx}" ry="${eyes.ry}" fill="${C.ink}"/>
    <ellipse cx="${head.cx + eyes.dx}" cy="${eyes.cy}" rx="${eyes.rx}" ry="${eyes.ry}" fill="${C.ink}"/>
    <path d="${smile.d}" fill="none" stroke="${C.ink}" stroke-width="${smile.w}" stroke-linecap="round"/>`;
}

// `inset` leaves the transparent margin macOS expects around a Dock icon.
function svg(px, { inset = 0, radius = 30, level = levelFor(px) } = {}) {
  const scale = (128 - inset * 2) / 128;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="${px}" height="${px}">
  <defs><clipPath id="tile"><rect width="128" height="128" rx="${radius}"/></clipPath></defs>
  <g transform="translate(${inset} ${inset}) scale(${scale})">
    <rect width="128" height="128" rx="${radius}" fill="${C.tile}"/>
    <g clip-path="url(#tile)">${figure(level)}</g>
  </g>
</svg>`;
}

// The bare figure (no tile), for tray icons and the small mark in the app's windows.
// The body ends flat at y=120; the view box is square around the figure.
const BARE_VIEW = '10 12 108 108';
function bareSvg(px, { level = levelFor(px), silhouette = false } = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${BARE_VIEW}" width="${px}" height="${px}">${figure(level, { bottom: 120, silhouette })}</svg>`;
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

// Tray icons: the bare figure, no tile. Windows and Linux get 16, 24 and 32 px (Electron picks
// the @1.5x and @2x files on scaled displays); macOS gets a template image it tints itself.
const assets = path.join(root, 'app/assets');
mkdirSync(assets, { recursive: true });
for (const [name, px, silhouette] of [
  ['tray.png', 16, false],
  ['tray@1.5x.png', 24, false],
  ['tray@2x.png', 32, false],
  ['trayTemplate.png', 18, true],
  ['trayTemplate@2x.png', 36, true],
]) {
  await page.setViewportSize({ width: px, height: px });
  // The template image draws at 18 pt, so both of its files use the small drawing.
  const level = silhouette ? 'small' : levelFor(px);
  await page.setContent(`<html><body style="margin:0;background:transparent">${bareSvg(px, { level, silhouette })}</body></html>`);
  writeFileSync(path.join(assets, name), await page.locator('svg').screenshot({ omitBackground: true }));
  console.log('wrote', `app/assets/${name}`);
}

// The small mark the app's windows, settings page, popup and captions bar draw inline.
function inlineMark(cls, id) {
  const inner = figure('mid', { bottom: 120, id }).replace(/\s*\n\s*/g, ' ').trim();
  return `<svg${cls ? ` class="${cls}"` : ''} viewBox="${BARE_VIEW}" aria-hidden="true">${inner}</svg>`;
}
for (const [file, pattern, markup] of [
  ['app/renderer/index.html', /<svg class="mark"[\s\S]*?<\/svg>/, inlineMark('mark', 'saw-mark')],
  ['extension/options/options.html', /<svg class="mark"[\s\S]*?<\/svg>/, inlineMark('mark', 'saw-mark')],
  ['extension/popup/popup.html', /<svg class="mark"[\s\S]*?<\/svg>/, inlineMark('mark', 'saw-mark')],
  ['extension/content/overlay.js', /(logo: ')<svg[\s\S]*?<\/svg>(')/, null],
]) {
  const full = path.join(root, file);
  const text = readFileSync(full, 'utf8');
  if (!pattern.test(text)) throw new Error(`no inline mark found in ${file}`);
  const next = markup ? text.replace(pattern, () => markup) : text.replace(pattern, (_m, a, b) => `${a}${inlineMark('', 'saw-logo')}${b}`);
  writeFileSync(full, next);
  console.log('updated the inline mark in', file);
}
await browser.close();
