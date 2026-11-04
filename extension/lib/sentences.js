// Splits streamed text into speakable chunks so text-to-speech can start on
// the first sentence while Claude is still writing the rest.

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'inc', 'ltd', 'co', 'corp',
  'e.g', 'i.e', 'a.m', 'p.m', 'approx', 'dept', 'est', 'no', 'fig', 'jan', 'feb', 'mar', 'apr',
  'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'mon', 'tue', 'wed', 'thu', 'fri',
]);

function endsWithAbbreviation(textBeforeDot) {
  const m = textBeforeDot.match(/([A-Za-z.]+)$/);
  if (!m) return false;
  const token = m[1].toLowerCase().replace(/\.$/, '');
  return ABBREVIATIONS.has(token) || /^[a-z]$/i.test(token); // single initials like "J."
}

/** Index just past the first sentence boundary at or after minLength, or -1. */
export function findSentenceEnd(text, minLength = 1) {
  const re = /[.!?…]+["'”’)\]]*(?=\s)/g;
  let m;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].length;
    if (text[m.index] === '.' && endsWithAbbreviation(text.slice(0, m.index))) continue;
    if (text.slice(0, end).trim().length < minLength) continue;
    return end;
  }
  return -1;
}

/** Index just past a clause boundary (comma, semicolon, dash) before maxLength, or -1. */
export function findClauseEnd(text, maxLength) {
  const window = text.slice(0, maxLength);
  const re = /[,;:—–](?=\s)|\s-\s/g;
  let last = -1;
  let m;
  while ((m = re.exec(window))) last = m.index + m[0].length;
  return last;
}

/** Strip anything that should not be read aloud. */
export function cleanForSpeech(text) {
  return String(text || '')
    .replace(/<[^>]{1,40}>/g, ' ')
    .replace(/[*_#`~|]+/g, '')
    .replace(/\[(?:\d{1,2})\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export class SentenceStream {
  constructor(onSentence, { minLength = 6, maxLength = 180 } = {}) {
    this.onSentence = onSentence;
    this.minLength = minLength;
    this.maxLength = maxLength;
    this.buf = '';
  }

  push(text) {
    if (!text) return;
    this.buf += text;
    this.drain(false);
  }

  end() {
    this.drain(true);
  }

  emit(chunk) {
    const s = cleanForSpeech(chunk);
    if (s && /[\p{L}\p{N}]/u.test(s)) this.onSentence(s);
  }

  drain(final) {
    for (;;) {
      const idx = findSentenceEnd(this.buf, this.minLength);
      if (idx > 0) {
        this.emit(this.buf.slice(0, idx));
        this.buf = this.buf.slice(idx);
        continue;
      }
      if (this.buf.length > this.maxLength) {
        const c = findClauseEnd(this.buf, this.maxLength);
        const cut = c > 20 ? c : this.buf.lastIndexOf(' ', this.maxLength);
        if (cut > 0) {
          this.emit(this.buf.slice(0, cut));
          this.buf = this.buf.slice(cut);
          continue;
        }
      }
      break;
    }
    if (final) {
      this.emit(this.buf);
      this.buf = '';
    }
  }
}
