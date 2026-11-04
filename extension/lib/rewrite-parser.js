// Parses the streamed reply format "[7] The rewritten text..." incrementally:
// the hostility rating is reported as soon as it arrives and the rest is
// passed through as text deltas.

const LEADINS = ['reply:', 'rewrite:', 'rewritten:', 'polite version:'];

export function cleanRewrite(text) {
  let s = String(text || '')
    .replace(/<\/?[a-z][^>]{0,40}>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Unwrap a reply that was put in quotes as a whole.
  const q = s.match(/^["“](.*)["”]$/s);
  if (q && !/["“”]/.test(q[1])) s = q[1].trim();
  return s;
}

export class RewriteParser {
  constructor({ onHeat, onText } = {}) {
    this.onHeat = onHeat;
    this.onText = onText;
    this.buf = '';
    this.headerDone = false;
    this.heat = null;
    this.text = '';
  }

  push(delta) {
    if (!delta) return;
    if (this.headerDone) {
      this.emitText(delta);
      return;
    }
    this.buf += delta;
    let t = this.buf.replace(/^\s+/, '');
    const lower = t.toLowerCase();
    const lead = LEADINS.find((l) => lower.startsWith(l));
    if (lead) t = t.slice(lead.length).replace(/^\s+/, '');
    else if (t.length < 16 && LEADINS.some((l) => l.startsWith(lower))) return; // may still become a lead-in
    if (!t) return;

    if (t[0] !== '[') {
      this.finishHeader(null, t);
      return;
    }
    const m = t.match(/^\[\s*(\d{1,2})\s*(?:\/\s*10\s*)?\]/);
    if (m) {
      this.finishHeader(Math.max(0, Math.min(10, Number(m[1]))), t.slice(m[0].length));
      return;
    }
    if (t.length < 9 && /^\[\s*\d{0,2}\s*(?:\/\s*1?0?\s*)?$/.test(t)) return; // header still streaming
    this.finishHeader(null, t); // not a rating after all
  }

  finishHeader(heat, rest) {
    this.headerDone = true;
    this.buf = '';
    if (heat !== null) {
      this.heat = heat;
      this.onHeat?.(heat);
    }
    if (rest) this.emitText(rest);
  }

  emitText(delta) {
    const d = this.text ? delta : delta.replace(/^\s+/, '');
    if (!d) return;
    this.text += d;
    this.onText?.(d, this.text);
  }

  /** Call when the stream ends. Returns the final { heat, text }. */
  end() {
    if (!this.headerDone && this.buf) {
      const t = this.buf.trim();
      const m = t.match(/^\[\s*(\d{1,2})\s*\]\s*(.*)$/s);
      if (m) this.finishHeader(Math.max(0, Math.min(10, Number(m[1]))), m[2]);
      else this.finishHeader(null, t);
    }
    return { heat: this.heat, text: cleanRewrite(this.text) };
  }
}
