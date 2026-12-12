// Runs the enterprise map for one live call: collects the call's final lines,
// sends Claude the new ones every so often (one request at a time), merges each
// reply into the stored map and reports what it is doing. The first update of a
// call goes soon after the first line, so people see the map start. Used by the
// desktop app and by the extension's offscreen document; storage is up to the caller.

import { applyUpdate, docText, endDiscussion, mapStats, normalizeMap, removeDiscussion, startDiscussion } from './enterprise-map.js';
import { buildMapUserMessage, MAX_REQUEST_CHARS } from './enterprise-mapper.js';

export const MAP_TIMING = {
  minLines: 3, // new lines that make an update worth sending
  minIntervalMs: 8000, // at most one update this often
  maxWaitMs: 15000, // a line never waits longer than this while people talk
  // Until the call has something on the map, a line waits at most this long: people
  // are watching for the map to start. minIntervalMs still holds, so Claude is never
  // asked more often than in a busy call.
  firstWaitMs: 3000,
  retryMs: 20000, // after a passing error
  maxBatch: 80, // lines per request
  earlier: 12, // lines already mapped, sent again for context
  partialGapMs: 300, // while a reply streams in, the map is saved at most this often
  maxAsks: 20, // requests kept (with how they went) for the workspace to show
};

const quote = (t, max = 80) => {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  return `“${s.length > max ? `${s.slice(0, max - 1)}…` : s}”`;
};

export class MapSession {
  /**
   * @param {object} o
   * @param {{update: Function}} o.mapper  an EnterpriseMapper
   * @param {{load: () => Promise<object>, save: (map: object) => Promise<void>, live: (state: object) => void}} o.store
   * @param {{id: string, title?: string, host?: string}} o.discussion
   * @param {(event: object) => void} [o.emit]
   * @param {{orgDomains?: string[]}|null} [o.context]  who uses Smile & Wave, for spelling
   *   names (see contextBlock in enterprise-mapper.js). Read at every update, so it can
   *   be replaced during the call. None by default: the requests are as they were.
   */
  constructor({ mapper, store, discussion, emit = () => {}, timing = {}, now = () => Date.now(), context = null }) {
    this.mapper = mapper;
    this.store = store;
    this.context = context;
    this.discussion = { title: '', host: '', ...discussion };
    this.id = discussion.id;
    // A session someone named and started on purpose stays, even with nothing mapped in it.
    this.keep = Boolean(discussion.keep);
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
    this.hasMapped = false; // this call has something of its own on the map (see mapped())
    this.stopped = false;
    this.fatal = false;
    this.state = 'listening';
    this.message = '';
    this.lastChanges = { added: [], touched: [], removed: [], at: 0 };
    // Requests people typed to the map ("Ask the map"), newest last:
    // { id, who, text, at, status: queued|working|done|failed, note, tries }
    this.asks = [];
  }

  /**
   * A request someone typed to the map. It goes to Claude with the next update,
   * which starts at once (or right after the one in flight), lines or not.
   * @returns {boolean} false when it was already asked (same id) or is empty
   */
  ask({ id, who, text, at } = {}) {
    const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_REQUEST_CHARS);
    const key = String(id || '').slice(0, 80) || `a${this.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    if (!t || this.asks.some((a) => a.id === key)) return false;
    // Left over from before this map started (passed on again after a reload, or the map was switched off and on).
    if (Number(at) && (this.openedAt || this.discussion.startedAt) && Number(at) < (this.openedAt || this.discussion.startedAt) - 5000) return false;
    const a = { id: key, who: String(who || 'Someone').slice(0, 60), text: t, at: Number(at) || this.now(), status: 'queued', note: '', tries: 0 };
    this.asks.push(a);
    if (this.asks.length > this.t.maxAsks) this.asks.splice(0, this.asks.length - this.t.maxAsks);
    if (this.stopped || this.fatal) {
      this.settle([a], 'failed', this.fatal ? this.message || 'The map stopped.' : 'The call has ended.');
      this.report(this.state, this.message);
      return true;
    }
    this.report(this.state, this.message);
    this.schedule();
    return true;
  }

  /** The requests and how they went, for the workspace (newest last). */
  asksState() {
    return this.asks.map(({ id, who, text, at, status, note }) => ({ id, who, text, at, status, note }));
  }

  pendingAsks() {
    return this.asks.filter((a) => a.status === 'queued');
  }

  settle(asks, status, note = '') {
    for (const a of asks) {
      a.status = status;
      a.note = note;
    }
  }

  async start() {
    const stored = normalizeMap(await this.store.load());
    // Going back to a session that is already on the map keeps when it began.
    const before = stored.discussions.find((d) => d.id === this.id);
    this.discussion.startedAt = before?.startedAt || this.now();
    this.openedAt = this.now();
    this.baseLines = before?.lines || 0; // lines it already had: this run's are counted on top
    // Its title stays as it is (it may have been renamed since).
    this.map = startDiscussion(stored, before ? { ...this.discussion, title: '' } : this.discussion);
    this.docMap = this.map;
    await this.store.save(this.map);
    this.report('listening');
  }

  /** Lines said just before this session took over: context for its first update, not mapped again. */
  addContext(lines = []) {
    for (const l of lines.slice(-this.t.earlier)) {
      const t = String(l?.text || '').trim();
      if (t) this.seen.push({ at: l.at || this.now(), speaker: l.speaker || 'Speaker', text: t, receivedAt: this.now(), tries: 0 });
    }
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
    const asked = this.pendingAsks().length > 0;
    if (this.stopped || this.finishing || this.fatal || this.running || (!this.fresh.length && !asked)) return;
    clearTimeout(this.timer);
    this.timer = null;
    if (asked) {
      this.run();
      return;
    }
    const wait = this.dueAt() - this.now();
    if (wait <= 0) this.run();
    else this.timer = setTimeout(() => this.run(), wait);
  }

  /**
   * When the lines waiting now go to Claude: once there are enough of them, or
   * once the oldest has waited long enough, and never sooner than the gap after
   * the last update. Until this call has something on the map, one line is
   * enough after a short wait (firstWaitMs), so the map starts soon after the
   * first words about the business; the gap still holds.
   */
  dueAt() {
    const gap = this.failures ? Math.max(this.t.retryMs, this.t.minIntervalMs) : this.t.minIntervalMs;
    if (this.fresh.length >= this.t.minLines) return this.lastRun + gap;
    const hold = this.mapped() ? this.t.maxWaitMs : Math.min(this.t.firstWaitMs, this.t.maxWaitMs);
    return Math.max(this.fresh[0].receivedAt + hold, this.lastRun + gap);
  }

  /** True once this call has a value stream, capability or unit of its own on the map; it stays true. */
  mapped() {
    // Without this call's record, mapStats would count the whole map.
    if (!this.hasMapped && this.map.discussions.some((d) => d.id === this.id)) {
      const s = this.stats();
      this.hasMapped = Boolean(s.valueStreams || s.capabilities || s.orgUnits);
    }
    return this.hasMapped;
  }

  /** Send the waiting lines to Claude and merge the reply. */
  run({ final = false } = {}) {
    if (this.running) return this.running;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || this.fatal || (!this.fresh.length && !this.pendingAsks().length)) return Promise.resolve();
    this.running = this.update(final).finally(() => {
      this.running = null;
      if (!final) this.schedule();
    });
    return this.running;
  }

  async update(final) {
    const batch = this.fresh.splice(0, this.t.maxBatch);
    const firstNew = batch.length ? this.seen.indexOf(batch[0]) : this.seen.length;
    const earlier = this.seen.slice(Math.max(0, firstNew - this.t.earlier), Math.max(0, firstNew));
    const asks = this.pendingAsks().slice(0, 10);
    this.settle(asks, 'working');
    this.lastRun = this.now();
    this.working = asks.length ? `Working on: ${asks.map((a) => quote(a.text)).join(', ')}` : '';
    this.report('updating', this.working);
    this.abort = new AbortController();
    const userContent = buildMapUserMessage({ map: this.map, discussionId: this.id, earlier, lines: batch, requests: asks, final, context: this.context });
    const streaming = this.streamIn();
    const { update, refusal, error } = await this.mapper.update({
      userContent, signal: this.abort.signal, effort: final ? 'medium' : 'low', onPartial: streaming.take,
    });
    this.abort = null;
    const part = await streaming.close();
    this.working = '';
    if (this.stopped) {
      this.settle(asks.filter((a) => a.status === 'working'), 'failed', 'The call ended first.');
      return;
    }
    // What streamed in before an error or a refusal stays: each element in it was complete.
    if (error) {
      if (error.kind === 'aborted') {
        this.settle(asks, 'failed', 'Stopped.');
        return;
      }
      if (error.fatal) {
        this.fatal = true;
        this.settle(asks, 'failed', error.message);
        this.report('error', error.message);
        return;
      }
      this.failures += 1;
      // Passing trouble: try these lines once more, then let them go. The same for requests.
      const again = error.kind === 'too-long' ? [] : batch.filter((l) => (l.tries += 1) < 2);
      this.fresh.unshift(...again);
      for (const a of asks) {
        a.tries += 1;
        if (a.tries < 2 && error.kind !== 'too-long') this.settle([a], 'queued');
        else this.settle([a], 'failed', error.message);
      }
      this.report('error', error.message);
      return;
    }
    this.failures = 0;
    if (refusal) {
      this.settle(asks, 'failed', 'Claude declined this request.');
      this.report('error', asks.length ? 'Claude declined the last request.' : 'Claude declined to map the last few lines.');
      return;
    }
    // Merge into the stored map, not our copy: the map window may have changed it.
    const at = this.now();
    let map;
    let changes;
    try {
      const current = this.withCall(normalizeMap(await this.store.load()));
      // Merged from the map as it was before the reply, the whole reply lands exactly
      // as if nothing had streamed in, unless something else wrote the map meanwhile.
      const untouched = part.base && part.savedAt && current.updatedAt === part.savedAt;
      const fromBase = part.base ? applyUpdate(part.base, update, { discussionId: this.id, at }) : null;
      const merged = untouched ? fromBase : applyUpdate(current, update, { discussionId: this.id, at });
      map = merged.map;
      changes = (fromBase || merged).changes; // what the reply added, even when parts of it were shown already
      const d = map.discussions.find((x) => x.id === this.id);
      if (d) {
        d.lines = (this.baseLines || 0) + this.lineCount;
        if (part.savedAt && !untouched) d.updates = Math.min(d.updates, part.baseUpdates + 1); // one reply, one update
      }
      await this.store.save(map);
    } catch (err) {
      // The map couldn't be read or saved (another program held its file): nothing is merged,
      // and these lines and requests are tried once more with the next update.
      this.failures += 1;
      this.fresh.unshift(...batch.filter((l) => (l.tries += 1) < 2));
      for (const a of asks) {
        a.tries += 1;
        if (a.tries < 2) this.settle([a], 'queued');
        else this.settle([a], 'failed', 'The map couldn’t be saved.');
      }
      if (!this.stopped) this.report('error', `Couldn’t save the map: ${err?.message || err}`);
      return;
    }
    this.map = map;
    this.docMap = map;
    if (this.stopped) return;
    this.lastChanges = { ...changes, at };
    const changed = (changes.added?.length || 0) + (changes.touched?.length || 0) + (changes.removed?.length || 0);
    this.settle(asks, 'done', changed ? '' : 'Nothing on the map changed.');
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
          if (d) d.lines = (this.baseLines || 0) + this.lineCount;
          await this.store.save(map);
          s.savedAt = map.updatedAt;
          s.lastSave = this.now();
          this.map = map;
          if (this.stopped) return;
          this.lastChanges = { ...changes, at };
          this.report('updating', this.working || '');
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
    // From here no update starts by itself (one in flight ending would start the next with the
    // newest lines, and its reply would come back after the end): the final update takes them all.
    this.finishing = true;
    clearTimeout(this.timer);
    this.timer = null;
    try {
      while (this.running) await this.running.catch(() => {});
      if ((this.fresh.length || this.pendingAsks().length) && !this.fatal) await this.run({ final: true });
      const current = normalizeMap(await this.store.load());
      let ended;
      if (this.emptyIn(current)) ended = removeDiscussion(current, this.id); // a call with nothing mapped leaves no trace
      else {
        ended = endDiscussion(current, this.id, this.now());
        const d = ended.discussions.find((x) => x.id === this.id);
        if (d) d.lines = (this.baseLines || 0) + this.lineCount;
      }
      this.map = ended;
      this.docMap = ended;
      await this.store.save(ended);
    } finally {
      this.stopped = true;
      this.settle(this.asks.filter((a) => a.status === 'queued' || a.status === 'working'), 'failed', 'The call ended first.');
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
    this.settle(this.asks.filter((a) => a.status === 'queued' || a.status === 'working'), 'failed', 'The call ended first.');
    this.report('ended');
    (async () => {
      const current = normalizeMap(await this.store.load());
      if (this.emptyIn(current)) await this.store.save(removeDiscussion(current, this.id));
    })().catch(() => {});
  }

  /** True when the stored map has this call's record and nothing was ever mapped in it. */
  emptyIn(map) {
    if (this.keep) return false;
    const d = map.discussions.find((x) => x.id === this.id);
    return Boolean(d) && d.updates === 0;
  }

  report(state, message = '') {
    this.state = state;
    this.message = message;
    const at = this.now();
    try {
      this.store.live({ discussionId: this.id, state, message, at, lastChanges: this.lastChanges, asks: this.asksState() });
    } catch {
      /* storage is best effort */
    }
    this.emitFn({ kind: 'map', state, message, stats: this.stats(), discussionId: this.id, at, asks: this.asksState() });
  }
}
