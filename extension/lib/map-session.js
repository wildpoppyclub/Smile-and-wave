// Runs the enterprise map for one live call: collects the call's final lines,
// sends Claude the new ones every so often (one request at a time), merges each
// reply into the stored map and reports what it is doing. Used by the desktop
// app and by the extension's offscreen document; storage is up to the caller.

import { applyUpdate, docText, endDiscussion, mapStats, normalizeMap, removeDiscussion, startDiscussion } from './enterprise-map.js';
import { buildMapUserMessage } from './enterprise-mapper.js';

export const MAP_TIMING = {
  minLines: 6, // new lines that make an update worth sending
  minIntervalMs: 15000, // at most one update this often
  maxWaitMs: 40000, // a line never waits longer than this while people talk
  retryMs: 30000, // after a passing error
  maxBatch: 80, // lines per request
  earlier: 12, // lines already mapped, sent again for context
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
    this.map = normalizeMap(null);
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
    return docText(this.map, this.id);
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
    const { update, refusal, error } = await this.mapper.update({ userContent, signal: this.abort.signal, effort: final ? 'medium' : 'low' });
    this.abort = null;
    if (this.stopped) return;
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
    let current = normalizeMap(await this.store.load());
    if (!current.discussions.some((d) => d.id === this.id)) {
      current = startDiscussion(current, this.discussion);
    }
    const at = this.now();
    const { map, changes } = applyUpdate(current, update, { discussionId: this.id, at });
    const d = map.discussions.find((x) => x.id === this.id);
    if (d) d.lines = this.lineCount;
    this.map = map;
    await this.store.save(map);
    if (this.stopped) return;
    this.lastChanges = { ...changes, at };
    this.report('updated');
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
