// Groups final transcript segments into utterances worth rewriting.
//
// Deepgram sends `is_final` segments every few seconds and marks natural pauses
// with `speech_final`. We flush an utterance on a pause, on an UtteranceEnd
// event, when the speaker changes, as soon as a finished sentence is long enough
// to rewrite on its own, or when a run-on sentence hits a length limit. So the
// polite voice follows a long speech sentence by sentence instead of waiting
// for the speaker to stop.

export function groupBySpeaker(segment, fallbackSpeaker = 0) {
  const words = segment.words || [];
  if (!words.length) {
    return segment.text?.trim()
      ? [{ speaker: fallbackSpeaker, words: [], text: segment.text.trim(), start: segment.start, end: segment.end }]
      : [];
  }
  const groups = [];
  for (const w of words) {
    const speaker = Number.isInteger(w.speaker) ? w.speaker : fallbackSpeaker;
    let g = groups[groups.length - 1];
    if (!g || g.speaker !== speaker) {
      g = { speaker, words: [], text: '', start: w.start, end: w.end };
      groups.push(g);
    }
    g.words.push(w);
    g.end = w.end;
  }
  if (groups.length === 1 && segment.text?.trim()) {
    groups[0].text = segment.text.trim(); // smart-formatted transcript
  } else {
    for (const g of groups) g.text = g.words.map((w) => w.word).join(' ').trim();
  }
  return groups;
}

export class Segmenter {
  constructor({ onUtterance, softMaxWords = 8, hardMaxWords = 30, idleFlushMs = 1200 } = {}) {
    this.onUtterance = onUtterance;
    this.softMaxWords = softMaxWords;
    this.hardMaxWords = hardMaxWords;
    this.idleFlushMs = idleFlushMs;
    this.timer = null;
    this.reset();
  }

  reset() {
    this.buf = { text: '', words: [], speaker: null, start: null, end: null, wordCount: 0 };
  }

  /** @param {{text:string, words:Array, start:number, end:number, speechFinal:boolean}} seg */
  pushFinal(seg) {
    const groups = groupBySpeaker(seg, this.buf.speaker ?? 0);
    for (const g of groups) {
      if (this.buf.text && g.speaker !== this.buf.speaker) this.flush('speaker-change');
      this.append(g);
      if (this.buf.wordCount >= this.hardMaxWords) this.flush('max-words');
    }
    if (seg.speechFinal) this.flush('pause');
    else if (this.buf.wordCount >= this.softMaxWords && /[.!?]["')\]]*$/.test(this.buf.text)) this.flush('sentence');
    this.armIdleTimer();
  }

  append(g) {
    const b = this.buf;
    if (b.speaker === null) b.speaker = g.speaker;
    if (b.start === null) b.start = g.start;
    b.end = g.end ?? b.end;
    b.text = `${b.text} ${g.text}`.trim();
    b.words.push(...g.words);
    b.wordCount = b.words.length || b.text.split(/\s+/).filter(Boolean).length;
  }

  utteranceEnd() {
    this.flush('utterance-end');
  }

  armIdleTimer() {
    clearTimeout(this.timer);
    if (this.buf.text) this.timer = setTimeout(() => this.flush('idle'), this.idleFlushMs);
  }

  flush(reason) {
    clearTimeout(this.timer);
    const b = this.buf;
    this.reset();
    if (!b.text.trim()) return;
    this.onUtterance?.({
      text: b.text.trim(),
      words: b.words,
      speaker: b.speaker ?? 0,
      start: b.start ?? 0,
      end: b.end ?? b.start ?? 0,
      wordCount: b.wordCount,
      reason,
    });
  }

  dispose() {
    clearTimeout(this.timer);
    this.reset();
  }
}
