// Tiny DOM builders shared by the workspace's map and call column.
// Everything shown was written by a model or transcribed from other people's
// words, so text only ever goes in through textContent/text nodes.

export const SVG_NS = 'http://www.w3.org/2000/svg';

// Right-to-left overrides and isolates make text read as something it isn't
// ("evil.exe" shown as "exe.live"), so they never reach the page.
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;

/** `v` as text, without bidi controls. */
export function plain(v) {
  return String(v).replace(BIDI_CONTROLS, '');
}

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  append(el, children);
  return el;
}

export function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  setAttrs(el, attrs);
  append(el, children);
  return el;
}

export function setAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.setAttribute('class', Array.isArray(v) ? v.filter(Boolean).join(' ') : v);
    else if (k === 'text') el.textContent = plain(v);
    else el.setAttribute(k, v === true ? '' : plain(v));
  }
}

export function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(plain(c)) : c);
  }
}
