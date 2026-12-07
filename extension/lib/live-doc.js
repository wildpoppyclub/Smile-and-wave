// Keeps one Google Doc in step with the call: batches transcript lines into
// appends every ~1.2 s (at most one every 3 s while people keep talking) and,
// if this instance owns the notes, refreshes the AI notes block every few lines
// or ~40 s (at most one write every 10 s). Google allows 60 writes a minute per
// person for everything Smile & Wave does, so each writer keeps to its share.
// Runs in the offscreen document.

const FLUSH_DELAY_MS = 1200;
const APPEND_GAP_MS = 3000;
const BLOCK_GAP_MS = 10000;
const COMPOSE_MIN_LINES = 3;
const COMPOSE_MAX_WAIT_MS = 40000;
const MAX_BATCH = 30;

export class LiveDoc {
  /**
   * @param {object} o
   * @param {import('./gdocs.js').GoogleDocsClient} o.client
   * @param {string} o.documentId
   * @param {'owner'|'contributor'} o.role owner = created the doc and keeps the AI notes
   * @param {{compose:Function}|null} o.composer
   * @param {(event:object)=>void} o.emit
   */
  constructor({ client, documentId, url, title, role, composer, emit, keepNotes = true, gaps = {} }) {
    this.client = client;
    this.documentId = documentId;
    this.url = url;
    this.title = title;
    this.role = role;
    this.composer = composer;
    this.keepNotes = Boolean(composer) && keepNotes;
    this.emit = emit;
    this.pending = [];
    this.lines = [];
    this.written = 0;
    this.notes = '';
    this.appendix = ''; // written under the AI notes (the enterprise map)
    this.blockWritten = null;
    this.blockWriting = null;
    this.blockDirty = false;
    this.blockGone = false;
    this.linesAtCompose = 0;
    this.lastComposeAt = Date.now();
    this.failures = 0;
    this.flushing = null;
    this.composing = null;
    this.stopped = false;
    this.abort = new AbortController();
    this.timer = null;
    this.gap = { appendMs: APPEND_GAP_MS, blockMs: BLOCK_GAP_MS, ...gaps };
    this.appendAt = 0; // when the last append and block write went out
    this.blockAt = 0;
    this.finishing = false;
    this.wake = null; // ends a wait between block writes (finish)
    this.composeTimer = setInterval(() => this.maybeCompose(), 10000);
  }

  status(state, extra = {}) {
    this.emit({
      kind: 'doc',
      state,
      documentId: this.documentId,
      url: this.url,
      title: this.title,
      role: this.role,
      lines: this.written,
      notes: this.keepNotes,
      at: Date.now(),
      ...extra,
    });
  }

  start(backfill = []) {
    for (const l of backfill) this.addLine(l);
    this.status('ready');
    if (this.pending.length) this.scheduleFlush(0);
  }

  addLine(line) {
    if (this.stopped || !line?.text?.trim()) return;
    this.pending.push(line);
    this.lines.push(line);
    if (this.lines.length > 2000) this.lines.splice(0, this.lines.length - 2000);
    this.scheduleFlush();
  }

  scheduleFlush(delay = FLUSH_DELAY_MS) {
    if (this.timer || this.stopped) return;
    if (!this.finishing) delay = Math.max(delay, this.appendAt + this.gap.appendMs - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, delay);
  }

  flush() {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      while (this.pending.length && !this.stopped) {
        const wait = this.finishing ? 0 : this.appendAt + this.gap.appendMs - Date.now();
        if (wait > 0) {
          this.scheduleFlush(wait);
          return;
        }
        const batch = this.pending.slice(0, MAX_BATCH);
        try {
          this.appendAt = Date.now();
          await this.client.appendLines(this.documentId, batch);
          this.pending.splice(0, batch.length);
          this.written += batch.length;
          this.failures = 0;
          this.status('synced', { lastSyncAt: Date.now() });
        } catch (e) {
          this.failures += 1;
          const lost = e?.status === 403 || e?.status === 404;
          this.status('error', { message: lost ? 'Lost access to the doc. Was it deleted or unshared?' : `Could not update the doc: ${e.message}` });
          if (lost) {
            this.stop();
            return;
          }
          const wait = Math.min(30000, 1000 * 2 ** Math.min(this.failures, 5));
          setTimeout(() => this.scheduleFlush(0), wait);
          return;
        }
      }
    })().finally(() => {
      this.flushing = null;
      this.maybeCompose();
    });
    return this.flushing;
  }

  maybeCompose(force = false) {
    if (!this.keepNotes || this.stopped) return null;
    if (this.composing) return this.composing;
    const fresh = this.lines.length - this.linesAtCompose;
    if (!fresh) return null;
    const waited = Date.now() - this.lastComposeAt;
    if (!force && fresh < COMPOSE_MIN_LINES && waited < COMPOSE_MAX_WAIT_MS) return null;
    const lines = [...this.lines];
    this.composing = (async () => {
      try {
        const r = await this.composer.compose({ previousNotes: this.notes, lines, signal: this.abort.signal });
        if (r.refusal || !r.text) return;
        this.notes = r.text;
        if (!(await this.writeBlock())) return;
        this.linesAtCompose = lines.length;
        this.lastComposeAt = Date.now();
        this.emit({ kind: 'notes', text: r.text, documentId: this.documentId, at: Date.now() });
      } catch (e) {
        if (e?.name === 'AbortError' || /abort/i.test(e?.message || '')) return;
        this.lastComposeAt = Date.now(); // back off until the next window
        this.status('notes-error', { message: `Could not refresh the AI notes: ${e.message}` });
      }
    })().finally(() => {
      this.composing = null;
    });
    return this.composing;
  }

  /**
   * Text kept under the AI notes, such as the enterprise map. Only the doc's
   * owner writes the block, so contributors ignore it.
   */
  setAppendix(text) {
    if (this.role !== 'owner' || this.stopped || this.blockGone) return;
    const t = String(text || '').trim();
    if (t === this.appendix) return;
    this.appendix = t;
    this.writeBlock().catch((e) => {
      if (e?.name === 'AbortError' || /abort/i.test(e?.message || '')) return;
      this.status('notes-error', { message: `Could not update the AI notes: ${e.message}` });
    });
  }

  blockText() {
    const notes = this.notes || (this.keepNotes ? 'Notes will appear here once the conversation gets going.' : '');
    return [notes, this.appendix].filter(Boolean).join('\n\n');
  }

  /**
   * Write the AI notes block (notes, then the appendix), one write at a time;
   * changes made during a write are written straight after it. Resolves false
   * if someone removed the block from the doc.
   */
  writeBlock() {
    if (this.blockGone) return Promise.resolve(false);
    if (this.blockWriting) {
      this.blockDirty = true;
      return this.blockWriting;
    }
    this.blockWriting = (async () => {
      do {
        this.blockDirty = false;
        if (!this.blockText() || this.blockText() === this.blockWritten) continue;
        const wait = this.finishing || this.stopped ? 0 : this.blockAt + this.gap.blockMs - Date.now();
        if (wait > 0) {
          await new Promise((r) => {
            this.wake = r;
            setTimeout(r, wait);
          });
          this.wake = null;
        }
        const text = this.blockText(); // the latest, with what changed while waiting
        if (!text || text === this.blockWritten) continue;
        this.blockAt = Date.now();
        const ok = await this.client.replaceNotes(this.documentId, text);
        if (!ok) {
          this.blockGone = true;
          this.keepNotes = false;
          this.status('notes-removed', { message: 'The AI notes section was removed from the doc, so notes updates stopped.' });
          return false;
        }
        this.blockWritten = text;
      } while (this.blockDirty && !this.stopped);
      return true;
    })().finally(() => {
      this.blockWriting = null;
    });
    return this.blockWriting;
  }

  /** Write everything that is left and do a last notes pass. */
  async finish(timeoutMs = 15000) {
    this.finishing = true; // no more waiting between writes
    this.wake?.();
    clearTimeout(this.timer);
    this.timer = null;
    const work = (async () => {
      await this.flush();
      await this.composing;
      await this.maybeCompose(true);
      if (this.appendix) await this.writeBlock().catch(() => {});
    })();
    await Promise.race([work, new Promise((r) => setTimeout(r, timeoutMs))]);
    this.stop();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.composeTimer);
    this.abort.abort();
    this.status('stopped');
  }
}
