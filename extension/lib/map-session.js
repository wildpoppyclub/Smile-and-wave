// Runs the enterprise map for one live call: collects the call's final lines,
// sends Claude the new ones every so often (one request at a time), merges each
// reply into the stored map and reports what it is doing. Used by the desktop
// app and by the extension's offscreen document; storage is up to the caller.

import { applyUpdate, docText, endDiscussion, mapStats, normalizeMap, removeDiscussion, startDiscussion } from './enterprise-map.js';
import { buildMapUserMessage } from './enterprise-mapper.js';

export const MAP_TIMING = {
  minLines: 3, // new lines that make an update worth sending
  minIntervalMs: 8000, // at most one update this often
  maxWaitMs: 15000, // a line never waits longer than this while people talk
  retryMs: 20000, // after a passing error
  maxBatch: 80, // lines per request
  earlier: 12, // lines already mapped, sent again for context
  partialGapMs: 300, // while a reply streams in, the map is saved at most this often
};

export class MapSession {
  /**
   * @param {object} o
   * @param {{update: Function}} o.mapper  an EnterpriseMapper
   * @param {{load: () => Promise<object>, save: (map: object) => Promise<void>, live: (state: object) => void}} o.store
   * @param {{id: string, title?: string, host?: string}} o.discussion
   * @param {(event: object) => void} [o.emit]
   */
  constructor({ mapper, store, discussion, emit = () => {}, timing = {}, now = () => Date.now() }) {
    this.mapper = mapper;
    this.store = store;
    this.discussion = { title: '', host: '', ...discussion };
    this.id = discussion.id;
    this.emitFn = emit;
    this.t = { ...MAP_TIMING, ...timing };
    this.now = now;
    this.map = normalizeMap(null); // the stored map as we last wrote it, part replies included
    this.docMap = this.map; // the same after the last whole reply: the doc never shows half a reply
    this.seen = []; // every line, in order
    this.fresh = []; // lines not mapped yet
    this.lineCount = 0;
    this.lastRun = 0;
    this.timer = null;
    this.running = null; // the update in flight
    this.abort = null;
    this.failures = 0;
    this.stopped = false;
    this.fatal = false;
    this.state = 'listening';
    this.message = '';
    this.lastChanges = { added: [], touched: [], removed: [], at: 0 };
  }

  async start() {
    this.discussion.startedAt = this.now();
    this.map = startDiscussion(normalizeMap(await this.store.load()), this.discussion);
    this.docMap = this.map;
    await this.store.save(this.map);
    this.report('listening');
  }

  /** One final line of the call, either side, in the speaker's own words. */
  addLine({ at, speaker, text }) {
    const t = String(text || '').trim();
    if (!t || this.stopped) return;
    const line = { at: at || this.now(), speaker: speaker || 'Speaker', text: t, receivedAt: this.now(), tries: 0 };
    this.seen.push(line);
    if (this.seen.length > 400) this.seen.splice(0, this.seen.length - 400);
    this.fresh.push(line);
    this.lineCount += 1;
    this.schedule();
  }

  /** The call's map as plain text for the Google Doc ('' until there is something). */
  docText() {
    return docText(this.docMap, this.id);
  }

  stats() {
    return mapStats(this.map, this.id);
  }

  schedule() {
    if (this.stopped || this.fatal || this.running || !this.fresh.length) return;
    clearTimeout(this.timer);
    this.timer = null;
    const gap = this.failures ? Math.max(this.t.retryMs, this.t.minIntervalMs) : this.t.minIntervalMs;
    const due = this.fresh.length >= this.t.minLines
      ? this.lastRun + gap
      : Math.max(this.fresh[0].receivedAt + this.t.maxWaitMs, this.lastRun + gap);
    const wait = due - this.now();
    if (wait <= 0) this.run();
    else this.timer = setTimeout(() => this.run(), wait);
  }

  /** Send the waiting lines to Claude and merge the reply. */
  run({ final = false } = {}) {
    if (this.running) return this.running;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || this.fatal || !this.fresh.length) return Promise.resolve();
    this.running = this.update(final).finally(() => {
      this.running = null;
      if (!final) this.schedule();
    });
    return this.running;
  }

  async update(final) {
    const batch = this.fresh.splice(0, this.t.maxBatch);
    const firstNew = this.seen.indexOf(batch[0]);
    const earlier = this.seen.slice(Math.max(0, firstNew - this.t.earlier), Math.max(0, firstNew));
    this.lastRun = this.now();
    this.report('updating');
    this.abort = new AbortController();
    const userContent = buildMapUserMessage({ map: this.map, discussionId: this.id, earlier, lines: batch, final });
    const streaming = this.streamIn();
    const { update, refusal, error } = await this.mapper.update({
      userContent, signal: this.abort.signal, effort: final ? 'medium' : 'low', onPartial: streaming.take,
    });
    this.abort = null;
    const part = await streaming.close();
    if (this.stopped) return;
    // What streamed in before an error or a refusal stays: each element in it was complete.
    if (error) {
      if (error.kind === 'aborted') return;
      if (error.fatal) {
        this.fatal = true;
        this.report('error', error.message);
        return;
      }
      this.failures += 1;
      // Passing trouble: try these lines once more, then let them go.
      const again = error.kind === 'too-long' ? [] : batch.filter((l) => (l.tries += 1) < 2);
      this.fresh.unshift(...again);
      this.report('error', error.message);
      return;
    }
    this.failures = 0;
    if (refusal) {
      this.report('error', 'Claude declined to map the last few lines.');
      return;
    }
    // Merge into the stored map, not our copy: the map window may have changed it.
    const current = this.withCall(normalizeMap(await this.store.load()));
    const at = this.now();
    // Merged from the map as it was before the reply, the whole reply lands exactly
    // as if nothing had streamed in, unless something else wrote the map meanwhile.
    const untouched = part.base && part.savedAt && current.updatedAt === part.savedAt;
    const fromBase = part.base ? applyUpdate(part.base, update, { discussionId: this.id, at }) : null;
    const merged = untouched ? fromBase : applyUpdate(current, update, { discussionId: this.id, at });
    const { map } = merged;
    const { changes } = fromBase || merged; // what the reply added, even when parts of it were shown already
    const d = map.discussions.find((x) => x.id === this.id);
    if (d) {
      d.lines = this.lineCount;
      if (part.savedAt && !untouched) d.updates = Math.min(d.updates, part.baseUpdates + 1); // one reply, one update
    }
    this.map = map;
    this.docMap = map;
    await this.store.save(map);
    if (this.stopped) return;
    this.lastChanges = { ...changes, at };
    this.report('updated');
  }

  /** The stored map with this call's record in it (the map window may have deleted it). */
  withCall(map) {
    return map.discussions.some((d) => d.id === this.id) ? map : startDiscussion(map, this.discussion);
  }

  /**
   * Shows a reply on the map while it streams in. Each part is merged from the
   * map as it was before the reply (`base`), so the last part shown is the whole
   * reply so far and nothing is merged twice. Saves are spaced out; parts that
   * arrive meanwhile are skipped for the newest. Stops as soon as something else
   * writes the map. `close()` resolves once the last save is done.
   */
  streamIn() {
    const s = { base: null, baseUpdates: 0, savedAt: 0, next: null, chain: null, closed: false, lastSave: 0, foreign: false };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const show = async () => {
      try {
        while (s.next && !s.closed && !this.stopped) {
          const wait = s.lastSave + this.t.partialGapMs - this.now();
          if (wait > 0) {
            await sleep(wait);
            continue;
          }
          const update = s.next;
          s.next = null;
          const current = normalizeMap(await this.store.load());
          if (!s.base) {
            s.base = this.withCall(current);
            s.baseUpdates = s.base.discussions.find((d) => d.id === this.id)?.updates || 0;
          } else if (current.updatedAt !== s.savedAt) {
            s.foreign = true; // the map window changed the map: the whole reply merges into that
            return;
          }
          if (s.closed || this.stopped) return;
          const at = this.now();
          const { map, changes } = applyUpdate(s.base, update, { discussionId: this.id, at });
          const d = map.discussions.find((x) => x.id === this.id);
          if (d) d.lines = this.lineCount;
          await this.store.save(map);
          s.savedAt = map.updatedAt;
          s.lastSave = this.now();
          this.map = map;
          if (this.stopped) return;
          this.lastChanges = { ...changes, at };
          this.report('updating');
        }
      } catch {
        /* showing part of a reply is best effort: the whole reply still lands */
      } finally {
        s.chain = null;
      }
    };
    return {
      take: (update) => {
        if (s.closed || s.foreign || this.stopped) return;
        s.next = update;
        if (!s.chain) s.chain = show();
      },
      close: async () => {
        s.closed = true;
        s.next = null;
        if (s.chain) await s.chain;
        return s;
      },
    };
  }

  /** The last update, then mark the call ended. */
  async finish() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = null;
    try {
      if (this.running) await this.running;
      if (this.fresh.length && !this.fatal) await this.run({ final: true });
      const current = normalizeMap(await this.store.load());
      let ended;
      if (this.emptyIn(current)) ended = removeDiscussion(current, this.id); // a call with nothing mapped leaves no trace
      else {
        ended = endDiscussion(current, this.id, this.now());
        const d = ended.discussions.find((x) => x.id === this.id);
        if (d) d.lines = this.lineCount;
      }
      this.map = ended;
      this.docMap = ended;
      await this.store.save(ended);
    } finally {
      this.stopped = true;
      this.report('ended', this.fatal ? this.message : '');
    }
  }

  /** Abandon without a last update (the stored map keeps what was mapped so far). */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.abort?.abort();
    this.report('ended');
    (async () => {
      const current = normalizeMap(await this.store.load());
      if (this.emptyIn(current)) await this.store.save(removeDiscussion(current, this.id));
    })().catch(() => {});
  }

  /** True when the stored map has this call's record and nothing was ever mapped in it. */
  emptyIn(map) {
    const d = map.discussions.find((x) => x.id === this.id);
    return Boolean(d) && d.updates === 0;
  }

  report(state, message = '') {
    this.state = state;
    this.message = message;
    const at = this.now();
    try {
      this.store.live({ discussionId: this.id, state, message, at, lastChanges: this.lastChanges });
    } catch {
      /* storage is best effort */
    }
    this.emitFn({ kind: 'map', state, message, stats: this.stats(), discussionId: this.id, at });
  }
}
