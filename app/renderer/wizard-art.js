// Inline SVG pictures for the onboarding wizard.
//
// Each function returns an SVG string that shows a non-technical person exactly
// where to click. Everything is drawn from scratch: generic mock windows titled
// with the app's name in plain text, never real logos or screenshots.
//
// Colours come from CSS variables so the host page can theme them (light/dark):
//   --art-bg       picture background            (default #f6f7f9)
//   --art-fg       main text / strong lines      (default #1d2733)
//   --art-line     borders, placeholder shapes   (default #d5dae1)
//   --art-surface  window / dialog surfaces      (default #ffffff)
//   --art-chrome   title bars, toolbars          (default #eceef2)
//   --art-muted    secondary text                (default #6b7683)
//   --accent       the one highlighted target    (default #3b5bdb)
// Animations are pure CSS inside the SVG and stop under prefers-reduced-motion.

const W = 400;
const H = 260;
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function trunc(value, max) {
  const s = String(value ?? '');
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

const STYLE = `
.swa-bg{fill:var(--art-bg,#f6f7f9)}
.swa-s{fill:var(--art-surface,#ffffff)}
.swa-c{fill:var(--art-chrome,#eceef2)}
.swa-ph{fill:var(--art-line,#d5dae1)}
.swa-sel{fill:var(--art-line,#d5dae1)}
.swa-ln{fill:none;stroke:var(--art-line,#d5dae1);stroke-width:1.2}
.swa-lnf{stroke:var(--art-line,#d5dae1);stroke-width:1.2}
.swa-fgs{fill:none;stroke:var(--art-fg,#1d2733);stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.swa-ms{fill:none;stroke:var(--art-muted,#6b7683);stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.swa-t{fill:var(--art-fg,#1d2733)}
.swa-m{fill:var(--art-muted,#6b7683)}
.swa-a{fill:var(--accent,#3b5bdb)}
.swa-as{fill:var(--accent,#3b5bdb);fill-opacity:.13}
.swa-ast{fill:none;stroke:var(--accent,#3b5bdb);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.swa-on{fill:#fff}
.swa-ons{fill:none;stroke:#fff;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.swa-shadow{fill:#000;fill-opacity:.1}
.swa-cur{fill:#fff;stroke:#1d2733;stroke-width:1.3;stroke-linejoin:round}
.swa-ring{fill:none;stroke:var(--accent,#3b5bdb);stroke-width:2}
.swa-pulse,.swa-pulse-w{fill:none;stroke:var(--accent,#3b5bdb);stroke-width:2.5;transform-box:fill-box;transform-origin:center}
.swa-pulse{animation:swa-pulse 1.8s ease-out infinite}
.swa-pulse-w{animation:swa-pulse-w 1.8s ease-out infinite}
.swa-bob{animation:swa-bob 1.1s ease-in-out infinite alternate}
.swa-blink{animation:swa-blink 1.2s ease-in-out infinite alternate}
@keyframes swa-pulse{0%{transform:scale(1);opacity:.85}100%{transform:scale(1.45);opacity:0}}
@keyframes swa-pulse-w{0%{transform:scale(1,1);opacity:.85}100%{transform:scale(1.06,1.45);opacity:0}}
@keyframes swa-bob{0%{transform:translate(0,0)}100%{transform:translate(-4px,-4px)}}
@keyframes swa-blink{0%{opacity:.35}100%{opacity:1}}
@media (prefers-reduced-motion: reduce){
  .swa-pulse,.swa-pulse-w,.swa-bob,.swa-blink{animation:none}
  .swa-pulse,.swa-pulse-w{opacity:0}
}`;

function wrap(label, body, extraStyle = '') {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}" font-family='${FONT}'>`
    + `<style>${STYLE}${extraStyle}</style>`
    + `<rect class="swa-bg" x="0" y="0" width="${W}" height="${H}" rx="14"/>`
    + body
    + `</svg>`;
}

function text(x, y, str, { cls = 'swa-t', size = 12, weight = 400, anchor = 'start' } = {}) {
  return `<text class="${cls}" x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${esc(str)}</text>`;
}

// Mouse pointer whose tip sits at (x, y), gently bobbing toward the target.
function cursor(x, y) {
  return `<g transform="translate(${x} ${y})"><g class="swa-bob">`
    + `<path class="swa-cur" d="M0 0 L0 18 L4.6 13.8 L7.8 21 L11 19.6 L7.9 12.6 L13.8 12.6 Z"/>`
    + `</g></g>`;
}

// Static ring plus an expanding pulse, around a rounded rectangle target.
function ringRect(x, y, w, h, r = 8) {
  return `<rect class="swa-ring" x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/>`
    + `<rect class="swa-pulse-w" x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/>`;
}

function ringCircle(cx, cy, r) {
  return `<circle class="swa-ring" cx="${cx}" cy="${cy}" r="${r}"/>`
    + `<circle class="swa-pulse" cx="${cx}" cy="${cy}" r="${r}"/>`;
}

function badge(cx, cy, n) {
  return `<circle class="swa-a" cx="${cx}" cy="${cy}" r="8"/>`
    + `<circle cx="${cx}" cy="${cy}" r="8" fill="none" stroke="var(--art-bg,#f6f7f9)" stroke-width="1.5"/>`
    + text(cx, cy + 3.6, String(n), { cls: 'swa-on', size: 10, weight: 700, anchor: 'middle' });
}

function chevron(x, y, cls = 'swa-ms') {
  return `<path class="${cls}" d="M${x - 4} ${y - 2} L${x} ${y + 2} L${x + 4} ${y - 2}"/>`;
}

// Desktop-app window with a title bar. Content starts at y + 30.
function windowFrame(x, y, w, h, title) {
  return `<rect class="swa-shadow" x="${x + 1}" y="${y + 3}" width="${w}" height="${h}" rx="10"/>`
    + `<rect class="swa-s" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>`
    + `<path class="swa-c" d="M${x} ${y + 30} V${y + 10} a10 10 0 0 1 10 -10 H${x + w - 10} a10 10 0 0 1 10 10 V${y + 30} Z"/>`
    + `<line class="swa-lnf" x1="${x}" y1="${y + 30}" x2="${x + w}" y2="${y + 30}"/>`
    + text(x + 14, y + 19.5, title, { size: 11.5, weight: 600 })
    + `<path class="swa-ms" d="M${x + w - 58} ${y + 15} h8 M${x + w - 38} ${y + 11} h8 v8 h-8 z M${x + w - 18} ${y + 11} l8 8 M${x + w - 10} ${y + 11} l-8 8"/>`;
}

function windowBorder(x, y, w, h) {
  return `<rect class="swa-ln" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>`;
}

// Browser window with one tab and an address bar. Content starts at y + 58.
function browserFrame(x, y, w, h, tab, url, { urlWidth } = {}) {
  const tabW = Math.min(150, w - 60);
  const uw = urlWidth ?? w - 96;
  return `<rect class="swa-shadow" x="${x + 1}" y="${y + 3}" width="${w}" height="${h}" rx="10"/>`
    + `<rect class="swa-s" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>`
    + `<path class="swa-c" d="M${x} ${y + 58} V${y + 10} a10 10 0 0 1 10 -10 H${x + w - 10} a10 10 0 0 1 10 10 V${y + 58} Z"/>`
    // tab
    + `<path class="swa-s" d="M${x + 10} ${y + 28} V${y + 13} a6 6 0 0 1 6 -6 H${x + 10 + tabW - 6} a6 6 0 0 1 6 6 V${y + 28} Z"/>`
    + `<rect class="swa-ph" x="${x + 18}" y="${y + 12}" width="10" height="10" rx="3"/>`
    + text(x + 34, y + 21, trunc(tab, 20), { size: 11, weight: 600 })
    + `<path class="swa-ms" d="M${x + 10 + tabW - 16} ${y + 14} l6 6 m0 -6 l-6 6"/>`
    // toolbar
    + `<rect class="swa-s" x="${x}" y="${y + 28}" width="${w}" height="30"/>`
    + `<path class="swa-ms" d="M${x + 20} ${y + 43} h-7 m3 -3.5 l-3.5 3.5 l3.5 3.5 M${x + 30} ${y + 43} h7 m-3 -3.5 l3.5 3.5 l-3.5 3.5"/>`
    + `<rect class="swa-c" x="${x + 48}" y="${y + 33}" width="${uw}" height="20" rx="10"/>`
    + text(x + 60, y + 47, url, { cls: 'swa-m', size: 11 })
    + `<line class="swa-lnf" x1="${x}" y1="${y + 58}" x2="${x + w}" y2="${y + 58}"/>`;
}

function selectBox(x, y, w, value, { h = 28, focused = false, muted = false } = {}) {
  return `<rect class="swa-s" x="${x}" y="${y}" width="${w}" height="${h}" rx="6"/>`
    + `<rect class="${focused ? 'swa-ast' : 'swa-ln'}" x="${x}" y="${y}" width="${w}" height="${h}" rx="6" ${focused ? 'stroke-width="1.6"' : ''}/>`
    + text(x + 10, y + h / 2 + 4.2, trunc(value, Math.floor((w - 34) / 6.4)), { cls: muted ? 'swa-m' : 'swa-t', size: 12 })
    + chevron(x + w - 14, y + h / 2);
}

// Open dropdown list; returns markup and the y of the highlighted row.
function dropdownList(x, y, w, items, hi) {
  const rowH = 26;
  const h = items.length * rowH + 8;
  let out = `<rect class="swa-shadow" x="${x + 1}" y="${y + 3}" width="${w}" height="${h}" rx="8"/>`
    + `<rect class="swa-s" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>`
    + `<rect class="swa-ln" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>`;
  const maxChars = Math.floor((w - 40) / 6.4);
  items.forEach((item, i) => {
    const ry = y + 4 + i * rowH;
    if (i === hi) {
      out += `<rect class="swa-a" x="${x + 4}" y="${ry}" width="${w - 8}" height="${rowH}" rx="5"/>`
        + text(x + 12, ry + 17, trunc(item, maxChars), { cls: 'swa-on', size: 12, weight: 600 })
        + `<path class="swa-ons" d="M${x + w - 24} ${ry + 13} l3.5 3.5 l6.5 -7"/>`;
    } else {
      out += text(x + 12, ry + 17, trunc(item, maxChars), { cls: 'swa-m', size: 12 });
    }
  });
  return { svg: out, hiY: y + 4 + hi * rowH, rowH, bottom: y + h };
}

// "Speaker" label, open dropdown with `device` highlighted, optional microphone row.
function audioPanel(px, py, pw, device, { mic = true, label = 'Speaker' } = {}) {
  let out = text(px, py + 12, label, { size: 12.5, weight: 600 });
  const list = dropdownList(px, py + 52, pw, ['Speakers (built-in)', device, 'Headphones'], 1);
  if (mic) {
    out += text(px, py + 160, 'Microphone', { size: 12.5, weight: 600 })
      + selectBox(px, py + 168, pw, 'Your microphone');
  }
  out += selectBox(px, py + 20, pw, 'Speakers (built-in)', { focused: true })
    + list.svg
    + ringRect(px + 1, list.hiY - 3, pw - 2, list.rowH + 6, 7)
    + cursor(px + pw - 54, list.hiY + 17);
  return out;
}

function navList(x, y, w, items, selected) {
  let out = '';
  items.forEach((item, i) => {
    const iy = y + i * 28;
    if (i === selected) {
      out += `<rect class="swa-sel" x="${x}" y="${iy}" width="${w}" height="24" rx="6"/>`
        + text(x + 10, iy + 16, item, { size: 12, weight: 700 });
    } else {
      out += text(x + 10, iy + 16, item, { cls: 'swa-m', size: 12 });
    }
  });
  return out;
}

function settingsWindow(title, nav, sel, device) {
  const x = 12, y = 12, w = 376, h = 236;
  return windowFrame(x, y, w, h, title)
    + `<rect class="swa-bg" x="${x}" y="${y + 30.6}" width="110" height="${h - 41}"/>`
    + `<path class="swa-bg" d="M${x} ${y + h - 11} V${y + h - 10} a10 10 0 0 0 10 10 H${x + 110} V${y + h - 11} Z"/>`
    + `<line class="swa-lnf" x1="${x + 110}" y1="${y + 30}" x2="${x + 110}" y2="${y + h}"/>`
    + navList(x + 8, y + 40, 94, nav, sel)
    + audioPanel(x + 126, y + 36, w - 142, device)
    + windowBorder(x, y, w, h);
}

/**
 * Settings picture showing where to pick the speaker.
 * @param {{app?: 'zoom'|'teams'|'meet'|'other', device?: string}} [opts]
 */
export function speakerArt({ app = 'zoom', device = 'CABLE Input' } = {}) {
  const dev = String(device || 'CABLE Input');
  const label = `Speaker menu open with "${dev}" highlighted`;

  if (app === 'teams') {
    return wrap(`Teams settings, Devices page. ${label}`,
      settingsWindow('Teams · Settings', ['General', 'Privacy', 'Notifications', 'Devices', 'Calls'], 3, dev));
  }

  if (app === 'meet') {
    const x = 12, y = 12, w = 376, h = 236;
    const dx = 40, dy = 78, dw = 320, dh = 162;
    const body = browserFrame(x, y, w, h, 'Meet', 'meet.google.com')
      // meeting tiles behind a dimmed backdrop
      + `<rect class="swa-c" x="${x + 10}" y="${y + 68}" width="174" height="158" rx="8"/>`
      + `<rect class="swa-c" x="${x + 192}" y="${y + 68}" width="174" height="158" rx="8"/>`
      + `<circle class="swa-ph" cx="${x + 97}" cy="${y + 140}" r="22"/>`
      + `<circle class="swa-ph" cx="${x + 279}" cy="${y + 140}" r="22"/>`
      + `<rect x="${x}" y="${y + 58.6}" width="${w}" height="${h - 68}" fill="#000" fill-opacity=".28"/>`
      + `<path d="M${x} ${y + h - 10} a10 10 0 0 0 10 10 H${x + w - 10} a10 10 0 0 0 10 -10 Z" fill="#000" fill-opacity=".28"/>`
      // settings dialog
      + `<rect class="swa-shadow" x="${dx + 1}" y="${dy + 4}" width="${dw}" height="${dh}" rx="12"/>`
      + `<rect class="swa-s" x="${dx}" y="${dy}" width="${dw}" height="${dh}" rx="12"/>`
      + text(dx + 16, dy + 24, 'Settings', { size: 14, weight: 700 })
      + `<path class="swa-ms" d="M${dx + dw - 24} ${dy + 13} l9 9 m0 -9 l-9 9"/>`
      + navList(dx + 8, dy + 36, 76, ['Audio', 'Video', 'General'], 0)
      + `<line class="swa-lnf" x1="${dx + 92}" y1="${dy + 34}" x2="${dx + 92}" y2="${dy + dh - 12}"/>`
      + text(dx + 104, dy + 48, 'Speaker', { size: 12.5, weight: 600 })
      + (() => {
        const px = dx + 104, pw = dw - 118;
        const list = dropdownList(px, dy + 88, pw, ['Speakers (built-in)', dev], 1);
        return selectBox(px, dy + 56, pw, 'Speakers (built-in)', { focused: true })
          + list.svg
          + ringRect(px + 1, list.hiY - 3, pw - 2, list.rowH + 6, 7)
          + cursor(px + pw - 50, list.hiY + 17);
      })()
      + windowBorder(x, y, w, h);
    return wrap(`Meet in a browser, Settings dialog, Audio tab. ${label}`, body);
  }

  if (app === 'other') {
    const x = 12, y = 12, w = 376, h = 236;
    const body = windowFrame(x, y, w, h, 'Your call app · Settings')
      + `<path class="swa-ms" d="M${x + 22} ${y + 52} h3 l4 -3 v10 l-4 -3 h-3 z"/>`
      + text(x + 36, y + 56, 'Audio settings', { cls: 'swa-m', size: 12.5 })
      + text(x + 124, y + 56, '▸', { cls: 'swa-m', size: 12 })
      + text(x + 138, y + 56, 'Speaker', { size: 12.5, weight: 700 })
      + `<line class="swa-lnf" x1="${x + 16}" y1="${y + 68}" x2="${x + w - 16}" y2="${y + 68}"/>`
      + audioPanel(x + 40, y + 78, w - 80, dev, { mic: false })
      + windowBorder(x, y, w, h);
    return wrap(`Audio settings, Speaker. ${label}`, body);
  }

  return wrap(`Zoom settings, Audio page. ${label}`,
    settingsWindow('Zoom · Settings', ['General', 'Video', 'Audio', 'Share screen', 'Background'], 2, dev));
}

/** Windows-style "allow this app to make changes" prompt with "Yes" highlighted. */
export function cableInstallArt() {
  const x = 40, y = 14, w = 320, h = 232;
  const body = `<rect class="swa-shadow" x="${x + 1}" y="${y + 4}" width="${w}" height="${h}" rx="10"/>`
    + `<rect class="swa-s" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>`
    + `<path class="swa-c" d="M${x} ${y + 32} V${y + 10} a10 10 0 0 1 10 -10 H${x + w - 10} a10 10 0 0 1 10 10 V${y + 32} Z"/>`
    + `<line class="swa-lnf" x1="${x}" y1="${y + 32}" x2="${x + w}" y2="${y + 32}"/>`
    // generic shield outline
    + `<path class="swa-ms" d="M${x + 22} ${y + 9} l6 2.5 v5 c0 4 -3 6.5 -6 7.5 c-3 -1 -6 -3.5 -6 -7.5 v-5 z"/>`
    + text(x + 36, y + 21, 'User Account Control', { cls: 'swa-m', size: 11.5 })
    + `<path class="swa-ms" d="M${x + w - 24} ${y + 12} l8 8 m0 -8 l-8 8"/>`
    + text(x + 20, y + 62, 'Do you want to allow this app', { size: 15, weight: 700 })
    + text(x + 20, y + 81, 'to make changes to your device?', { size: 15, weight: 700 })
    // app row
    + `<rect class="swa-c" x="${x + 20}" y="${y + 100}" width="36" height="36" rx="8"/>`
    + `<path class="swa-fgs" d="M${x + 29} ${y + 114} h4 l5 -4 v16 l-5 -4 h-4 z M${x + 42} ${y + 113} q3 5 0 10 M${x + 45} ${y + 110} q5.5 8 0 16"/>`
    + text(x + 66, y + 114, 'VB-Audio Virtual Cable', { size: 13.5, weight: 700 })
    + text(x + 66, y + 131, 'Verified publisher: VB-Audio Software', { cls: 'swa-m', size: 11 })
    + text(x + 20, y + 164, 'Show more details', { cls: 'swa-m', size: 11.5 })
    // buttons
    + `<rect class="swa-a" x="${x + 20}" y="${y + 182}" width="134" height="34" rx="7"/>`
    + text(x + 87, y + 203.5, 'Yes', { cls: 'swa-on', size: 13.5, weight: 700, anchor: 'middle' })
    + `<rect class="swa-c" x="${x + 166}" y="${y + 182}" width="134" height="34" rx="7"/>`
    + `<rect class="swa-ln" x="${x + 166}" y="${y + 182}" width="134" height="34" rx="7"/>`
    + text(x + 233, y + 203.5, 'No', { size: 13.5, weight: 600, anchor: 'middle' })
    + ringRect(x + 16, y + 178, 142, 42, 10)
    + cursor(x + 118, y + 206)
    + `<rect class="swa-ln" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>`;
  return wrap('Windows permission prompt for VB-Audio Virtual Cable with the Yes button highlighted', body);
}

function puzzleIcon(x, y, cls = 'swa-t', s = 1) {
  return `<path class="${cls}" transform="translate(${x} ${y}) scale(${s})" d="M2 5 H5.5 A2.5 2.5 0 0 1 10.5 5 H14 V8.5 A2.5 2.5 0 0 1 14 13.5 V17 H2 Z"/>`;
}

function extensionCard(x, y, w, h) {
  return `<rect class="swa-s" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>`
    + `<rect class="swa-ln" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>`
    + `<rect class="swa-c" x="${x + 12}" y="${y + 12}" width="26" height="26" rx="6"/>`
    + `<rect class="swa-ph" x="${x + 46}" y="${y + 15}" width="${w - 80}" height="8" rx="4"/>`
    + `<rect class="swa-c" x="${x + 46}" y="${y + 29}" width="${w - 64}" height="6" rx="3"/>`
    + `<rect class="swa-c" x="${x + 12}" y="${y + h - 24}" width="46" height="14" rx="7"/>`
    + `<rect class="swa-ph" x="${x + w - 40}" y="${y + h - 24}" width="28" height="14" rx="7"/>`;
}

/** Browser "Extensions" page with the "Developer mode" switch highlighted (on). */
export function devModeArt() {
  const x = 12, y = 12, w = 376, h = 236;
  const ty = y + 70; // toggle top
  const tx = x + w - 56;
  const body = browserFrame(x, y, w, h, 'Extensions', 'chrome://extensions')
    + `<rect class="swa-bg" x="${x}" y="${y + 104}" width="${w}" height="${h - 114}"/>`
    + `<path class="swa-bg" d="M${x} ${y + h - 10} a10 10 0 0 0 10 10 H${x + w - 10} a10 10 0 0 0 10 -10 Z"/>`
    + `<line class="swa-lnf" x1="${x}" y1="${y + 104}" x2="${x + w}" y2="${y + 104}"/>`
    + puzzleIcon(x + 16, y + 69, 'swa-m')
    + text(x + 40, y + 86, 'Extensions', { size: 15, weight: 700 })
    + text(tx - 12, y + 85, 'Developer mode', { size: 12.5, weight: 600, anchor: 'end' })
    + `<rect class="swa-a" x="${tx}" y="${ty}" width="38" height="22" rx="11"/>`
    + `<circle class="swa-on" cx="${tx + 27}" cy="${ty + 11}" r="8"/>`
    + ringRect(tx - 5, ty - 5, 48, 32, 16)
    + cursor(tx + 24, ty + 18)
    + extensionCard(x + 16, y + 116, 166, 100)
    + extensionCard(x + 194, y + 116, 166, 100)
    + windowBorder(x, y, w, h);
  return wrap('Browser Extensions page with the Developer mode switch at the top right turned on', body);
}

function folderIcon(x, y, cls) {
  return `<path class="${cls}" transform="translate(${x} ${y})" d="M0 2.5 a2 2 0 0 1 2 -2 h4.5 l2 2.2 h7.5 a2 2 0 0 1 2 2 v8.3 a2 2 0 0 1 -2 2 H2 a2 2 0 0 1 -2 -2 z"/>`;
}

function fileIcon(x, y) {
  return `<path class="swa-ms" transform="translate(${x} ${y})" d="M2 0 h7 l4 4 v11 h-11 z M9 0 v4 h4"/>`;
}

/** File explorer with the "Chrome extension" folder dragged onto a browser Extensions page. */
export function dragFolderArt() {
  // Explorer window
  const ex = 10, ey = 30, ew = 176, eh = 200;
  // Browser window
  const bx = 200, by = 30, bw = 190, bh = 200;
  const rowY = ey + 44;
  const drag = `
.swa-drag{animation:swa-drag 2.6s ease-in-out infinite}
@keyframes swa-drag{
  0%{transform:translate(16px,10px);opacity:0}
  15%{transform:translate(16px,10px);opacity:1}
  50%{transform:translate(56px,34px);opacity:1}
  85%{transform:translate(122px,66px);opacity:1}
  100%{transform:translate(122px,66px);opacity:0}
}
@media (prefers-reduced-motion: reduce){.swa-drag{animation:none;transform:translate(122px,66px)}}`;
  const body = windowFrame(ex, ey, ew, eh, 'Smile & Wave')
    // explorer rows
    + `<rect class="swa-a" x="${ex + 8}" y="${rowY}" width="${ew - 16}" height="26" rx="6"/>`
    + folderIcon(ex + 16, rowY + 6, 'swa-on')
    + text(ex + 42, rowY + 17.5, 'Chrome extension', { cls: 'swa-on', size: 12, weight: 700 })
    + folderIcon(ex + 16, rowY + 38, 'swa-ph')
    + text(ex + 42, rowY + 49.5, 'App', { cls: 'swa-m', size: 12 })
    + fileIcon(ex + 18, rowY + 66)
    + text(ex + 42, rowY + 78, 'Read me.txt', { cls: 'swa-m', size: 12 })
    + fileIcon(ex + 18, rowY + 94)
    + text(ex + 42, rowY + 106, 'Licence.txt', { cls: 'swa-m', size: 12 })
    + windowBorder(ex, ey, ew, eh)
    // browser
    + browserFrame(bx, by, bw, bh, 'Extensions', 'chrome://extensions', { urlWidth: bw - 60 })
    + text(bx + 14, by + 80, 'Extensions', { size: 13, weight: 700 })
    + `<rect class="swa-as" x="${bx + 12}" y="${by + 92}" width="${bw - 24}" height="94" rx="10"/>`
    + `<rect class="swa-ast" x="${bx + 12}" y="${by + 92}" width="${bw - 24}" height="94" rx="10" stroke-dasharray="6 5"/>`
    + `<path class="swa-ast" d="M${bx + bw / 2} ${by + 102} v18 m-7 -7 l7 7 l7 -7"/>`
    + text(bx + bw / 2, by + 176, 'Drop the folder here', { cls: 'swa-a', size: 12, weight: 700, anchor: 'middle' })
    + windowBorder(bx, by, bw, bh)
    // curved arrow from folder to drop zone
    + `<path class="swa-ast" stroke-width="2.5" stroke-dasharray="6 5" d="M${ex + ew + 2} ${rowY + 13} C ${ex + ew + 26} ${rowY + 13}, ${bx + 4} ${by + 150}, ${bx + 28} ${by + 150}"/>`
    + `<path class="swa-a" d="M${bx + 38} ${by + 150} l-11 -6 v12 z"/>`
    // dragged ghost folder + pointer
    + `<g class="swa-drag"><g transform="translate(${ex + 152} ${rowY + 14})">`
    + `<rect class="swa-a" x="-8" y="-6" width="34" height="28" rx="6" fill-opacity=".9"/>`
    + folderIcon(0, 0, 'swa-on')
    + `<path class="swa-cur" transform="translate(14 10)" d="M0 0 L0 18 L4.6 13.8 L7.8 21 L11 19.6 L7.9 12.6 L13.8 12.6 Z"/>`
    + `</g></g>`;
  return wrap('Drag the "Chrome extension" folder from the Smile & Wave folder onto the browser Extensions page', body, drag);
}

function pinIcon(x, y, cls) {
  return `<path class="${cls}" transform="translate(${x} ${y})" d="M5.5 1 H10.5 L9.6 6 L12.2 8.6 V10.2 H8.7 V15 H7.3 V10.2 H3.8 V8.6 L6.4 6 Z"/>`;
}

/** Browser toolbar: puzzle-piece button, then the pin next to "Smile & Wave". */
export function pinArt() {
  const x = 12, y = 12, w = 376, h = 236;
  const pzx = x + w - 66, pzy = y + 43; // puzzle button centre
  const mx = x + 132, my = y + 66, mw = 236, mh = 150;
  const pinY = my + 72;
  const pinX = mx + mw - 26;
  const body = browserFrame(x, y, w, h, 'New tab', 'Search or type a web address', { urlWidth: w - 140 })
    + `<rect class="swa-bg" x="${x}" y="${y + 58.6}" width="${w}" height="${h - 69}"/>`
    + `<path class="swa-bg" d="M${x} ${y + h - 10} a10 10 0 0 0 10 10 H${x + w - 10} a10 10 0 0 0 10 -10 Z"/>`
    // toolbar buttons
    + `<circle class="swa-a" cx="${pzx}" cy="${pzy}" r="12"/>`
    + puzzleIcon(pzx - 7.2, pzy - 9.5, 'swa-on', 0.9)
    + badge(pzx - 12, pzy - 11, 1)
    + `<circle class="swa-ph" cx="${pzx + 26}" cy="${pzy}" r="9"/>`
    + `<circle class="swa-ms" cx="${pzx + 26}" cy="${pzy - 2}" r="3"/>`
    + `<path class="swa-ms" d="M${pzx + 47} ${pzy - 6} v0.1 M${pzx + 47} ${pzy} v0.1 M${pzx + 47} ${pzy + 6} v0.1" stroke-width="2.6"/>`
    // menu
    + `<rect class="swa-shadow" x="${mx + 1}" y="${my + 4}" width="${mw}" height="${mh}" rx="10"/>`
    + `<rect class="swa-s" x="${mx}" y="${my}" width="${mw}" height="${mh}" rx="10"/>`
    + `<rect class="swa-ln" x="${mx}" y="${my}" width="${mw}" height="${mh}" rx="10"/>`
    + text(mx + 14, my + 24, 'Extensions', { size: 13.5, weight: 700 })
    + `<path class="swa-ms" d="M${mx + mw - 22} ${my + 14} l8 8 m0 -8 l-8 8"/>`
    + text(mx + 14, my + 46, 'Full access', { cls: 'swa-m', size: 11 })
    // Smile & Wave row
    + `<rect class="swa-c" x="${mx + 6}" y="${pinY - 14}" width="${mw - 12}" height="30" rx="6"/>`
    + `<circle class="swa-ph" cx="${mx + 24}" cy="${pinY + 1}" r="9"/>`
    + `<path class="swa-fgs" d="M${mx + 19} ${pinY + 1} q2.5 -4 5 0 t5 0" stroke-width="1.4"/>`
    + text(mx + 40, pinY + 5.5, 'Smile & Wave', { size: 12.5, weight: 700 })
    + `<circle class="swa-a" cx="${pinX}" cy="${pinY + 1}" r="11"/>`
    + pinIcon(pinX - 8, pinY - 7, 'swa-on')
    + ringCircle(pinX, pinY + 1, 15)
    + badge(pinX - 15, pinY - 12, 2)
    // other row
    + `<rect class="swa-ph" x="${mx + 15}" y="${pinY + 27}" width="18" height="18" rx="5"/>`
    + text(mx + 40, pinY + 40, 'Another extension', { cls: 'swa-m', size: 12 })
    + pinIcon(pinX - 8, pinY + 28, 'swa-ph')
    + `<line class="swa-lnf" x1="${mx}" y1="${my + mh - 30}" x2="${mx + mw}" y2="${my + mh - 30}"/>`
    + text(mx + 14, my + mh - 11, 'Manage extensions', { cls: 'swa-m', size: 11.5 })
    + cursor(pinX + 4, pinY + 7)
    + windowBorder(x, y, w, h);
  return wrap('Click the puzzle-piece button in the browser toolbar, then the pin next to Smile & Wave', body);
}

/** A call app's "Test speaker" button highlighted next to a level meter. */
export function testSoundArt() {
  const x = 12, y = 12, w = 376, h = 236;
  const bx = x + 28, by = y + 108, bw = 140, bh = 38;
  const meterX = bx + bw + 20;
  const bars = 11;
  let meter = '';
  for (let i = 0; i < bars; i++) {
    const mx = meterX + i * 14;
    meter += `<rect class="swa-ph" x="${mx}" y="${by + 9}" width="9" height="20" rx="3"/>`;
    if (i < 7) {
      meter += `<rect class="swa-a swa-blink" x="${mx}" y="${by + 9}" width="9" height="20" rx="3" style="animation-delay:${(i * 0.09).toFixed(2)}s"/>`;
    }
  }
  const body = windowFrame(x, y, w, h, 'Your call app · Audio settings')
    + text(x + 28, y + 60, 'Speaker', { size: 12.5, weight: 600 })
    + selectBox(x + 28, y + 68, w - 56, 'Headphones')
    + `<rect class="swa-a" x="${bx}" y="${by}" width="${bw}" height="${bh}" rx="8"/>`
    + `<path class="swa-ons" d="M${bx + 16} ${by + 15} h4 l5 -4 v16 l-5 -4 h-4 z M${bx + 29} ${by + 15} q3 4 0 8 M${bx + 32} ${by + 12} q5 7 0 14"/>`
    + text(bx + 44, by + 24, 'Test speaker', { cls: 'swa-on', size: 13, weight: 700 })
    + ringRect(bx - 4, by - 4, bw + 8, bh + 8, 11)
    + meter
    + text(meterX, by + 46, 'Output level', { cls: 'swa-m', size: 11 })
    + text(x + 28, y + 192, 'Microphone', { cls: 'swa-m', size: 12.5, weight: 600 })
    + `<rect class="swa-c" x="${x + 28}" y="${y + 200}" width="${w - 56}" height="22" rx="6"/>`
    + cursor(bx + 108, by + 28)
    + windowBorder(x, y, w, h);
  return wrap('The "Test speaker" button in your call app, next to the output level meter', body);
}

/** Headphones with a "Play to: Headphones" select highlighted. */
export function headphonesArt() {
  const cx = 106, cy = 128;
  const sx = 196, sy = 116, sw = 180, sh = 40;
  const body = `<circle class="swa-s" cx="${cx}" cy="${cy}" r="76"/>`
    + `<circle class="swa-ln" cx="${cx}" cy="${cy}" r="76"/>`
    + `<path d="M${cx - 42} ${cy + 14} V${cy + 2} a42 42 0 0 1 84 0 V${cy + 14}" fill="none" stroke="var(--art-fg,#1d2733)" stroke-width="8" stroke-linecap="round"/>`
    + `<rect x="${cx - 54}" y="${cy + 4}" width="22" height="40" rx="9" fill="var(--art-fg,#1d2733)"/>`
    + `<rect x="${cx + 32}" y="${cy + 4}" width="22" height="40" rx="9" fill="var(--art-fg,#1d2733)"/>`
    + text(sx, sy - 12, 'Play to:', { cls: 'swa-m', size: 12.5, weight: 600 })
    + `<rect class="swa-s" x="${sx}" y="${sy}" width="${sw}" height="${sh}" rx="8"/>`
    + `<rect class="swa-ast" x="${sx}" y="${sy}" width="${sw}" height="${sh}" rx="8"/>`
    + `<path class="swa-ast" stroke-width="1.8" d="M${sx + 14} ${sy + 25} v-4 a8 8 0 0 1 16 0 v4"/>`
    + `<rect class="swa-a" x="${sx + 12}" y="${sy + 22}" width="5" height="8" rx="2"/>`
    + `<rect class="swa-a" x="${sx + 27}" y="${sy + 22}" width="5" height="8" rx="2"/>`
    + text(sx + 42, sy + 25, 'Headphones', { size: 13.5, weight: 700 })
    + chevron(sx + sw - 16, sy + sh / 2, 'swa-ast')
    + ringRect(sx - 4, sy - 4, sw + 8, sh + 8, 11)
    + cursor(sx + sw - 34, sy + 28);
  return wrap('Headphones, with "Play to: Headphones" selected', body);
}

/** Small CSS the wizard can add so pictures scale nicely. */
export const ART_CSS = `.wiz-art{display:flex;justify-content:center}
.wiz-art svg{display:block;width:100%;max-width:420px;height:auto}`;
