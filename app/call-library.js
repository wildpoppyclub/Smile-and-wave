// Smile & Wave Map: the calls. Every call is a file of its own, with an index for
// the list (kept the way the maps are, see map-library.js):
//
//   <userData>/calls/index.json       { version, calls: [entry] }
//   <userData>/calls/<id>.json        { version, id, title, startedAt, endedAt, host, speakers, lines, feeds }
//   <userData>/calls/trash/<id>.json  a deleted call, kept in case it was a mistake
//
// entry: { id, title, startedAt, endedAt, host, lines, feeds, speakers, targets, names }:
// how many lines, feeds and voices (speaker labels heard) it has, which map ▸
// session pairs it fed (targets: [{ mapId, sessionId }]) and the names given to
// its voices, so the list, its search and "which calls fed this session" need no
// call file.
//
// lines: [{ at, speaker, text, mine }], each with the voice as it was heard
// ("Speaker 1", or your own name on your microphone, mine: true). The names given
// to voices are kept apart, speakers: { "Speaker 1": "Andrew, Volt" }, so a name
// given later shows on every line (displaySpeaker, namedLines). feeds: [{ mapId,
// sessionId, title, from, to }], where the call's lines went and when (to: 0 while
// they still go there). title '' means "Call · <date>, <time>" (the page words it).
//
// Lines come one at a time all through a call: they are kept in memory and the
// file is written at most every 2 seconds (flush() writes at once). Other changes
// are written at once. Writes go to a temporary file first, then take the old
// file's place, so a crash never leaves half a call. A call still on when the app
// went away (endedAt 0 at the next start) is ended at its last line. Every change
// is reported to onChange (the main process passes it on to the windows). Plain
// Node, no Electron, so it can be tested on its own.

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const VERSION = 1;
const ID_RE = /^c-[a-z0-9]{6,40}$/;
// A map's or a session's id, as the maps have them (m-…, d-…, s-…).
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
export const LIMITS = Object.freeze({ title: 120, host: 120, label: 60, name: 60, text: 4000, lines: 20000, feeds: 500, speakers: 100 });
const BATCH_MS = 2000;
const KEEP_CACHED = 8; // finished calls kept in memory (the ones still on always are)

// Control characters, and the ones that make text read in another direction than it is written.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

/** Plain text on one line: no control characters, spaces collapsed, at most `max` long. */
function clean(v, max, { angles = true } = {}) {
  let s = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
  s = s.replace(CONTROLS, ' ');
  if (angles) s = s.replace(/[<>]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > max) s = s.slice(0, /[\ud800-\udbff]/.test(s[max - 1]) ? max - 1 : max).trim(); // never half an emoji
  return s;
}

export const cleanTitle = (v) => clean(v, LIMITS.title);
const cleanLabel = (v) => clean(v, LIMITS.label) || 'Speaker';
const cleanName = (v) => clean(v, LIMITS.name);
const time = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};
const count = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);
const ref = (v) => (typeof v === 'string' && REF_RE.test(v) ? v : '');

function cleanLine(l, fallbackAt) {
  if (!l || typeof l !== 'object') return null;
  const text = clean(l.text, LIMITS.text, { angles: false });
  if (!text) return null;
  return { at: time(l.at) || fallbackAt, speaker: cleanLabel(l.speaker), text, mine: l.mine === true };
}

function cleanFeed(f) {
  if (!f || typeof f !== 'object' || !ref(f.mapId)) return null;
  const from = time(f.from);
  const to = time(f.to);
  return { mapId: f.mapId, sessionId: ref(f.sessionId), title: cleanTitle(f.title), from, to: to && to < from ? from : to };
}

function cleanSpeakers(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, name] of Object.entries(v)) {
    const label = clean(k, LIMITS.label);
    const n = cleanName(name);
    if (!label || !n || label === '__proto__' || Object.hasOwn(out, label)) continue;
    out[label] = n;
    if (Object.keys(out).length >= LIMITS.speakers) break;
  }
  return out;
}

/** A call as stored, from whatever a file or a caller holds. */
export function normalizeCall(raw, id = raw?.id) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const startedAt = time(r.startedAt);
  const endedAt = time(r.endedAt);
  const lines = (Array.isArray(r.lines) ? r.lines : []).slice(0, LIMITS.lines).map((l) => cleanLine(l, startedAt)).filter(Boolean);
  const feeds = (Array.isArray(r.feeds) ? r.feeds : []).slice(-LIMITS.feeds).map(cleanFeed).filter(Boolean);
  // Only the last feed can still be open.
  feeds.forEach((f, i) => {
    if (!f.to && i < feeds.length - 1) f.to = Math.max(f.from, feeds[i + 1].from);
  });
  return {
    version: VERSION,
    id: String(id || ''),
    title: cleanTitle(r.title),
    startedAt,
    endedAt: endedAt && endedAt < startedAt ? startedAt : endedAt,
    host: clean(r.host, LIMITS.host),
    speakers: cleanSpeakers(r.speakers),
    lines,
    feeds,
  };
}

/** What the list shows of a call. */
export function entryOf(call) {
  const targets = [];
  for (const f of call.feeds) {
    if (!targets.some((t) => t.mapId === f.mapId && t.sessionId === f.sessionId)) targets.push({ mapId: f.mapId, sessionId: f.sessionId });
  }
  return {
    id: call.id,
    title: call.title,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    host: call.host,
    lines: call.lines.length,
    feeds: call.feeds.length,
    speakers: new Set(call.lines.map((l) => l.speaker)).size,
    targets,
    names: [...new Set(Object.values(call.speakers))],
  };
}

function cleanEntry(e) {
  if (!e || typeof e !== 'object' || !ID_RE.test(String(e.id || ''))) return null;
  const targets = (Array.isArray(e.targets) ? e.targets : [])
    .filter((t) => t && ref(t.mapId))
    .map((t) => ({ mapId: t.mapId, sessionId: ref(t.sessionId) }))
    .slice(0, LIMITS.feeds);
  return {
    id: e.id,
    title: cleanTitle(e.title),
    startedAt: time(e.startedAt),
    endedAt: time(e.endedAt),
    host: clean(e.host, LIMITS.host),
    lines: count(e.lines),
    feeds: count(e.feeds),
    speakers: count(e.speakers),
    targets,
    names: (Array.isArray(e.names) ? e.names : []).map(cleanName).filter(Boolean).slice(0, LIMITS.speakers),
  };
}

const openFeed = (call) => {
  const f = call.feeds[call.feeds.length - 1];
  return f && !f.to ? f : null;
};

function closeFeed(call, at) {
  const f = openFeed(call);
  if (f) f.to = Math.max(f.from, at);
  return Boolean(f);
}

/** When anything last happened in a call: its last line, or the last time it switched maps. */
function lastActivity(call) {
  let at = call.startedAt;
  for (const l of call.lines) if (l.at > at) at = l.at;
  for (const f of call.feeds) if (f.from > at) at = f.from;
  return at;
}

/** The name given to a voice on this call, or the voice as it was heard ("Speaker 1"). */
export function displaySpeaker(call, label) {
  const l = typeof label === 'string' ? label : '';
  const s = call?.speakers;
  const name = s && typeof s === 'object' && Object.hasOwn(s, l) ? s[l] : '';
  return typeof name === 'string' && name.trim() ? name : l || 'Speaker';
}

/**
 * The call's lines in the order they were said (by `at`; lines from both sides
 * can arrive out of order), each with its speaker's name applied and the voice
 * as heard kept in `label`.
 */
export function namedLines(call) {
  const lines = Array.isArray(call?.lines) ? call.lines : [];
  return [...lines]
    .sort((a, b) => (a.at || 0) - (b.at || 0))
    .map((l) => ({ at: l.at, speaker: displaySpeaker(call, l.speaker), label: l.speaker, text: l.text, mine: Boolean(l.mine) }));
}

export class CallLibrary {
  /**
   * @param {object} o
   * @param {string} o.dir  the calls folder (<userData>/calls)
   * @param {() => number} [o.now]
   * @param {number} [o.batchMs]  how long new lines wait before their file is written
   * @param {(change: {id: string, entry: object|null, removed?: true, lines?: object[], total?: number, speakers?: object, feeds?: object[], call?: object}) => void} [o.onChange]
   *   every change: `lines` and `total` when lines came in (only the new ones), `speakers`
   *   and `feeds` (all of them) for any other change, `call` for a new call, `removed` when deleted.
   */
  constructor({ dir, now = () => Date.now(), batchMs = BATCH_MS, onChange = null } = {}) {
    if (!dir) throw new Error('No folder for the calls');
    this.dir = dir;
    this.now = now;
    this.batchMs = batchMs;
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    this.index = { version: VERSION, calls: [] };
    this.cache = new Map(); // id -> call, as in its file
    this.loading = new Map(); // id -> Promise of a call being read
    this.timers = new Map(); // id -> a write of new lines, waiting
    this.queue = new Map(); // id -> { writing: Promise|null, again: boolean, waiters: [] }
    this.dirty = new Set(); // calls changed since their file was last written
    this.busy = new Map(); // id -> how many changes to it are under way (it stays in memory meanwhile)
    this.voices = new WeakMap(); // call -> the speaker labels in its lines (kept up as lines come in)
    this.indexTimer = null;
    this.indexWrite = Promise.resolve();
    this.quiet = false;
  }

  file(id) {
    if (!ID_RE.test(String(id))) throw new Error('Not a call id');
    return path.join(this.dir, `${id}.json`);
  }

  async writeAtomic(file, data) {
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, data, { mode: 0o600, flush: true });
      for (let i = 0; ; i += 1) {
        try {
          await rename(tmp, file);
          return;
        } catch (e) {
          // Windows: a virus scanner or a reader can hold the old file for a moment.
          if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) throw e;
          await new Promise((r) => setTimeout(r, 25 * (i + 1)));
        }
      }
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  /**
   * Read the index, or build it again from the call files when it is missing or broken.
   * Calls still on from the last time the app ran are ended at their last line.
   */
  async init() {
    await mkdir(this.dir, { recursive: true });
    let names = [];
    try {
      names = await readdir(this.dir);
    } catch {
      names = [];
    }
    // Left by a write the app didn't finish (it closed or crashed halfway).
    for (const n of names.filter((x) => x.endsWith('.tmp'))) await rm(path.join(this.dir, n), { force: true }).catch(() => {});
    const present = new Set(names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter((id) => ID_RE.test(id)));
    let idx = null;
    try {
      idx = JSON.parse(await readFile(path.join(this.dir, 'index.json'), 'utf8'));
    } catch {
      idx = null;
    }
    const calls = [];
    const listed = new Set();
    for (const raw of Array.isArray(idx?.calls) ? idx.calls : []) {
      const e = cleanEntry(raw);
      // Entries whose file is gone are dropped.
      if (!e || !present.has(e.id) || listed.has(e.id)) continue;
      listed.add(e.id);
      calls.push(e);
    }
    // Call files the index does not list (no index, or a crash between writes): back on the list.
    for (const id of present) {
      if (listed.has(id)) continue;
      const call = await this.readCall(id);
      if (!call) continue;
      listed.add(id);
      calls.push(entryOf(call));
    }
    this.index = { version: VERSION, calls };
    // A call still on when the app went away: it ended with the last thing heard.
    this.quiet = true;
    try {
      await this.endLive();
    } finally {
      this.quiet = false;
    }
    await this.writeIndexNow();
    return this;
  }

  /**
   * Calls still on when none is running (the app went away mid-call, or the window running
   * it was reloaded): each ends at the last thing heard in it. Resolves with how many.
   */
  async endLive() {
    let n = 0;
    for (const e of this.index.calls.filter((x) => !x.endedAt)) {
      const call = await this.load(e.id);
      if (!call || call.endedAt) continue;
      await this.end(e.id, lastActivity(call)).then(() => (n += 1), () => {});
    }
    return n;
  }

  async readCall(id) {
    try {
      return normalizeCall(JSON.parse(await readFile(this.file(id), 'utf8')), id);
    } catch {
      return null;
    }
  }

  /** The calls, newest first. */
  list() {
    return [...this.index.calls].sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? 1 : -1)).map((e) => structuredClone(e));
  }

  /** The calls that fed a map (and that session in it, when given), newest first. */
  callsFor(mapId, sessionId = '') {
    return this.list().filter((e) => e.targets.some((t) => t.mapId === mapId && (!sessionId || t.sessionId === sessionId)));
  }

  entry(id) {
    return this.index.calls.find((e) => e.id === id) || null;
  }

  /** The call itself, from memory or its file (read once however many ask at the same time). */
  load(id) {
    if (!this.entry(id)) return Promise.resolve(null);
    if (this.cache.has(id)) return Promise.resolve(this.cache.get(id));
    let p = this.loading.get(id);
    if (!p) {
      p = this.readCall(id).then((call) => {
        this.loading.delete(id);
        if (call && this.entry(id) && !this.cache.has(id)) {
          this.cache.set(id, call);
          this.trimCache();
        }
        return this.cache.get(id) || null;
      });
      this.loading.set(id, p);
    }
    return p;
  }

  /** Finished calls nobody is changing or writing leave memory, oldest read first. */
  trimCache() {
    const idle = [...this.cache.keys()].filter((id) => this.cache.get(id).endedAt && !this.busy.has(id) && !this.dirty.has(id) && !this.timers.has(id) && !this.queue.has(id));
    for (const id of idle.slice(0, Math.max(0, idle.length - KEEP_CACHED))) this.cache.delete(id);
  }

  /** Change one call: `fn(call)` gets it from memory, where it stays until `fn` is done. */
  async use(id, fn) {
    this.busy.set(id, (this.busy.get(id) || 0) + 1);
    try {
      const call = await this.load(id);
      if (!call || !this.entry(id)) throw new Error('No such call'); // deleted, or deleted while it was read
      return await fn(call);
    } finally {
      const n = (this.busy.get(id) || 1) - 1;
      if (n > 0) this.busy.set(id, n);
      else this.busy.delete(id);
    }
  }

  /** One whole call: { version, id, title, startedAt, endedAt, host, speakers, lines, feeds }, or null. */
  async get(id) {
    const call = await this.load(id);
    return call ? structuredClone(call) : null;
  }

  newId(at) {
    return `c-${at.toString(36)}${randomBytes(3).toString('hex')}`;
  }

  /** A new call, on from `startedAt`. Resolves with its entry once its file is written. */
  async create({ startedAt, host = '', title = '' } = {}) {
    const at = time(startedAt) || this.now();
    const id = this.newId(at);
    const call = normalizeCall({ id, title, startedAt: at, host }, id);
    this.cache.set(id, call);
    const entry = entryOf(call);
    this.index.calls.push(entry);
    this.dirty.add(id);
    try {
      await this.writeCall(id);
    } catch (e) {
      this.cache.delete(id);
      this.dirty.delete(id);
      this.index.calls = this.index.calls.filter((x) => x.id !== id);
      throw e;
    }
    await this.writeIndexNow();
    this.emit(id, { call: structuredClone(call) });
    return structuredClone(entry);
  }

  /**
   * Lines heard in the call, at its end: [{ at, speaker, text, mine }]. Cheap to call for
   * every line: the file is written at most every `batchMs` (flush() writes now).
   * Resolves with the lines as kept (empty ones are dropped).
   */
  appendLines(id, lines) {
    return this.use(id, (call) => {
      const room = Math.max(0, LIMITS.lines - call.lines.length);
      const at = this.now();
      const added = (Array.isArray(lines) ? lines : [lines]).slice(0, room).map((l) => cleanLine(l, at)).filter(Boolean);
      if (!added.length) return [];
      let voices = this.voices.get(call);
      if (!voices) this.voices.set(call, (voices = new Set(call.lines.map((l) => l.speaker))));
      for (const l of added) {
        call.lines.push(l);
        voices.add(l.speaker);
      }
      // The list's numbers, without going over every line again (this runs for every line).
      const e = this.entry(id);
      e.lines = call.lines.length;
      e.speakers = voices.size;
      this.dirty.add(id);
      this.scheduleWrite(id);
      this.scheduleIndex(this.batchMs);
      this.emit(id, { lines: structuredClone(added), total: call.lines.length });
      return structuredClone(added);
    });
  }

  /**
   * From `from` on, the call feeds { mapId, sessionId } (its title as it is now). The feed
   * before it ends there. The place it already feeds again: only its title is updated.
   */
  addFeed(id, { mapId, sessionId = '', title = '', from } = {}) {
    return this.use(id, (call) => {
      const f = cleanFeed({ mapId, sessionId, title, from: Math.max(call.startedAt, time(from) || this.now()), to: 0 });
      if (!f) throw new Error('Not a map id');
      const open = openFeed(call);
      if (open && open.mapId === f.mapId && open.sessionId === f.sessionId) {
        if (f.title) open.title = f.title;
      } else {
        closeFeed(call, f.from);
        if (call.endedAt) f.to = Math.max(f.from, call.endedAt);
        call.feeds.push(f);
        if (call.feeds.length > LIMITS.feeds) call.feeds.splice(0, call.feeds.length - LIMITS.feeds);
      }
      return this.changed(call);
    });
  }

  /** The call stops feeding the map it feeds (at `at`). */
  endFeed(id, at) {
    return this.use(id, (call) => (closeFeed(call, time(at) || this.now()) ? this.changed(call) : structuredClone(this.entry(id))));
  }

  /** The call is over (at `at`): its feed ends too. */
  end(id, at) {
    return this.use(id, (call) => {
      const t = Math.max(call.startedAt, time(at) || this.now());
      closeFeed(call, t);
      call.endedAt = t;
      return this.changed(call);
    });
  }

  /**
   * Rename, or name voices: { title?, speakers? }. A title of '' goes back to the date.
   * `speakers` changes only the voices it names: { "Speaker 1": "Andrew, Volt" } sets a
   * name, { "Speaker 1": "" } takes it away. Resolves with the entry once written.
   */
  update(id, patch = {}) {
    return this.use(id, (call) => {
      const p = patch && typeof patch === 'object' ? patch : {};
      if (typeof p.title === 'string') call.title = cleanTitle(p.title);
      if (p.speakers && typeof p.speakers === 'object' && !Array.isArray(p.speakers)) {
        for (const [k, v] of Object.entries(p.speakers)) {
          const label = clean(k, LIMITS.label);
          if (!label || label === '__proto__') continue;
          const name = cleanName(v);
          if (!name) delete call.speakers[label];
          else if (Object.hasOwn(call.speakers, label) || Object.keys(call.speakers).length < LIMITS.speakers) call.speakers[label] = name;
        }
      }
      return this.changed(call);
    });
  }

  /** Written at once, on the list, and reported. */
  async changed(call) {
    const entry = this.refresh(call);
    if (!entry) throw new Error('No such call');
    this.dirty.add(call.id);
    await this.writeCall(call.id);
    await this.writeIndexNow();
    if (!this.entry(call.id)) throw new Error('No such call'); // deleted while it was written
    this.emit(call.id, { speakers: { ...call.speakers }, feeds: structuredClone(call.feeds) });
    return structuredClone(entry);
  }

  refresh(call) {
    const e = this.entry(call.id);
    if (e) Object.assign(e, entryOf(call));
    return e;
  }

  /** Delete: the file goes to the trash folder, out of the list. */
  async remove(id) {
    if (!this.entry(id)) return false;
    // Out of the list and out of memory first: no write after this point brings it back.
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.index.calls = this.index.calls.filter((x) => x.id !== id);
    this.cache.delete(id);
    this.dirty.delete(id);
    // A write on its way finishes before the file moves.
    while (this.queue.get(id)?.writing) await this.queue.get(id).writing;
    await mkdir(path.join(this.dir, 'trash'), { recursive: true });
    // Into the trash, never deleted for good. If Windows holds the file, it stays where it is
    // (the next start lists it again): a transcript is never lost to a busy file.
    for (let i = 0; i < 10; i += 1) {
      try {
        await rename(this.file(id), path.join(this.dir, 'trash', `${id}.json`));
        break;
      } catch (e) {
        if (e?.code === 'ENOENT' || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) break;
        await new Promise((r) => setTimeout(r, 40 * 2 ** Math.min(i, 5)));
      }
    }
    await this.writeIndexNow();
    this.emit(id, { removed: true });
    return true;
  }

  emit(id, extra) {
    if (this.quiet) return;
    try {
      const e = this.entry(id);
      this.onChange({ id, entry: e ? structuredClone(e) : null, ...extra });
    } catch {
      /* a listener's trouble is not the library's */
    }
  }

  scheduleWrite(id) {
    if (this.timers.has(id)) return;
    this.timers.set(id, setTimeout(() => {
      this.timers.delete(id);
      this.writeCall(id).catch(() => {});
    }, this.batchMs));
  }

  /** Write a call's file now. Resolves once what it holds now is on disk. */
  writeCall(id) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    let q = this.queue.get(id);
    if (!q) {
      q = { writing: null, again: false, waiters: [] };
      this.queue.set(id, q);
    }
    q.again = true;
    const done = new Promise((resolve, reject) => q.waiters.push({ resolve, reject }));
    if (!q.writing) this.drain(id, q);
    return done;
  }

  // One write at a time per call; while one is on its way, the next takes whatever is newest then.
  drain(id, q) {
    const waiters = q.waiters;
    q.waiters = [];
    q.again = false;
    const call = this.cache.get(id);
    if (!call || !this.entry(id)) {
      // Deleted meanwhile: nothing more is written, or the call would come back.
      waiters.forEach((w) => w.resolve());
      q.writing = null;
      this.queue.delete(id);
      return;
    }
    const data = JSON.stringify(call);
    this.dirty.delete(id);
    q.writing = this.writeAtomic(this.file(id), data)
      .then(
        () => waiters.forEach((w) => w.resolve()),
        (err) => {
          if (this.entry(id)) this.dirty.add(id);
          waiters.forEach((w) => w.reject(err));
        },
      )
      .finally(() => {
        q.writing = null;
        if (q.again) this.drain(id, q);
        else {
          this.queue.delete(id);
          this.trimCache();
        }
      });
  }

  scheduleIndex(ms = 600) {
    if (this.indexTimer) return;
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null;
      this.writeIndexNow().catch(() => {});
    }, ms);
  }

  writeIndexNow() {
    clearTimeout(this.indexTimer);
    this.indexTimer = null;
    const data = JSON.stringify(this.index, null, 2);
    this.indexWrite = this.indexWrite.catch(() => {}).then(() => this.writeAtomic(path.join(this.dir, 'index.json'), data));
    return this.indexWrite;
  }

  /** Everything written (tests, and before the app quits). */
  async flush() {
    const ids = new Set([...this.timers.keys(), ...this.dirty]);
    await Promise.all([...ids].filter((id) => this.entry(id)).map((id) => this.writeCall(id).catch(() => {})));
    await Promise.all([...this.queue.values()].map((q) => q.writing));
    await this.writeIndexNow();
  }
}
