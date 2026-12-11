// Smile & Wave Map: the map library. Many named maps, each in its own file,
// with an index for the list:
//
//   <userData>/maps/index.json      { version, active, importedFromMainApp, maps: [entry] }
//   <userData>/maps/<id>.json       { version, id, name, createdAt, map }
//   <userData>/maps/trash/<id>.json a deleted map, kept in case it was a mistake
//
// entry: { id, name, createdAt, updatedAt, archived, stats: { sessions, enterprises,
// units, capabilities, streams } }. Writes go to a temporary file first, then take
// the old file's place, so a crash never leaves half a map. Saves of one map are
// queued and only the newest waits (a reply streaming in saves several times a
// second). Plain Node, no Electron, so it can be tested on its own.

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { emptyMap, MAP_VERSION, normalizeMap } from '../extension/lib/enterprise-map.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Windows: an antivirus scan, the search indexer or a backup tool can hold a file for a moment.
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

const VERSION = 1;
const NAME_MAX = 120;
const ID_RE = /^m-[a-z0-9]{6,40}$/;

export const cleanName = (v, fallback = 'Untitled map') => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) || fallback;

/** What a map holds, for the list. */
export function statsOf(map) {
  const m = normalizeMap(map);
  return {
    sessions: m.discussions.length,
    enterprises: m.enterprises.length,
    units: m.orgUnits.length,
    capabilities: m.capabilities.length,
    streams: m.valueStreams.length,
  };
}

/** True when a map has nothing in it yet. */
export function isEmptyMap(map) {
  const s = statsOf(map);
  return !s.sessions && !s.enterprises && !s.units && !s.capabilities && !s.streams;
}

export class MapLibrary {
  /**
   * @param {object} o
   * @param {string} o.dir  the library folder (<userData>/maps)
   * @param {() => number} [o.now]
   */
  constructor({ dir, now = () => Date.now() }) {
    this.dir = dir;
    this.now = now;
    this.index = { version: VERSION, active: '', importedFromMainApp: false, maps: [] };
    this.cache = new Map(); // id -> { id, name, createdAt, map }
    this.queue = new Map(); // id -> { writing: Promise, next: object|null }
    this.indexTimer = null;
    this.indexWrite = Promise.resolve();
    this.deleted = new Set(); // ids deleted while saves of them were still queued: those saves are dropped
    this.dirty = new Map(); // id -> map whose last write failed: written again by the next save or flush()
  }

  file(id) {
    if (!ID_RE.test(id)) throw new Error('Not a map id');
    return path.join(this.dir, `${id}.json`);
  }

  /** Write to a temporary file, on disk, then put it in place: retried while Windows holds the file. */
  async writeAtomic(file, data) {
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, data, { mode: 0o600, flush: true });
      for (let i = 0; ; i += 1) {
        try {
          await rename(tmp, file);
          return;
        } catch (e) {
          if (!BUSY.has(e?.code) || i >= 9) throw e;
          await sleep(40 * 2 ** Math.min(i, 5));
        }
      }
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  /** Read the index, or build it again from the map files when it is missing or broken. */
  async init() {
    await mkdir(this.dir, { recursive: true });
    let idx = null;
    try {
      idx = JSON.parse(await readFile(path.join(this.dir, 'index.json'), 'utf8'));
    } catch {
      idx = null;
    }
    if (idx && Array.isArray(idx.maps)) {
      this.index = {
        version: VERSION,
        active: String(idx.active || ''),
        importedFromMainApp: Boolean(idx.importedFromMainApp),
        maps: idx.maps.filter((e) => e && ID_RE.test(e.id)).map((e) => ({
          id: e.id, name: cleanName(e.name), createdAt: Number(e.createdAt) || 0, updatedAt: Number(e.updatedAt) || 0,
          archived: Boolean(e.archived), stats: e.stats && typeof e.stats === 'object' ? e.stats : statsOf(null),
          ...(e.auto ? { auto: true } : {}),
        })),
      };
    }
    // Map files the index does not list (a crash between writes): put them back on the list.
    let names = null;
    try {
      names = await readdir(this.dir);
    } catch {
      names = null; // unreadable folder: the index is kept as it is
    }
    const listed = new Set(this.index.maps.map((e) => e.id));
    for (const n of names || []) {
      const id = n.replace(/\.json$/, '');
      if (!n.endsWith('.json') || n === 'index.json' || !ID_RE.test(id) || listed.has(id)) continue;
      const rec = await this.readFile(id).catch(() => null);
      if (rec) this.index.maps.push({ id, name: rec.name, createdAt: rec.createdAt, updatedAt: normalizeMap(rec.map).updatedAt || rec.createdAt, archived: false, stats: statsOf(rec.map) });
    }
    // Entries whose file is gone.
    if (names) {
      const present = new Set(names.map((n) => n.replace(/\.json$/, '')));
      this.index.maps = this.index.maps.filter((e) => present.has(e.id));
    }
    if (!this.index.maps.some((e) => e.id === this.index.active)) this.index.active = this.list()[0]?.id || '';
    await this.writeIndexNow();
    return this;
  }

  /**
   * A map file: { id, name, createdAt, map }, or null when there is no such file. A file that
   * can't be read (held by another program, or not a map this version understands) throws:
   * it is never taken for an empty map, which a save would then write over it.
   */
  async readFile(id) {
    for (let i = 0; ; i += 1) {
      try {
        const raw = JSON.parse(await readFile(this.file(id), 'utf8'));
        if (!raw || typeof raw !== 'object' || !raw.map || raw.map.version !== MAP_VERSION) {
          throw Object.assign(new Error('this map file is not one this version can read'), { code: 'EBADMAP' });
        }
        return { id, name: cleanName(raw.name), createdAt: Number(raw.createdAt) || 0, map: normalizeMap(raw.map) };
      } catch (e) {
        if (e?.code === 'ENOENT') return null;
        if (!BUSY.has(e?.code) || i >= 5) throw Object.assign(new Error(`Couldn’t read this map (${e?.message || e}). Nothing was changed.`), { code: e?.code || 'EREAD' });
        await sleep(100 * 2 ** i);
      }
    }
  }

  /** The maps, most recently changed first (archived ones too: the caller filters). */
  list() {
    return [...this.index.maps].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  entry(id) {
    return this.index.maps.find((e) => e.id === id) || null;
  }

  get active() {
    return this.index.active;
  }

  async setActive(id) {
    if (!this.entry(id)) throw new Error('No such map');
    this.index.active = id;
    await this.writeIndexNow();
    return id;
  }

  /** One map: { id, name, createdAt, map }, or null. Throws when its file can't be read. */
  async get(id) {
    if (!this.entry(id)) return null;
    if (this.cache.has(id)) return this.cache.get(id);
    const rec = await this.readFile(id);
    if (this.cache.has(id)) return this.cache.get(id); // a save landed while the file was read
    if (rec) this.cache.set(id, rec);
    return rec;
  }

  newId() {
    return `m-${this.now().toString(36)}${randomBytes(3).toString('hex')}`;
  }

  /** A new map, empty or a copy of `map`. Becomes the active one when `activate`. */
  async create({ name, map = null, activate = true, auto = false } = {}) {
    const id = this.newId();
    const at = this.now();
    const m = map ? normalizeMap(map) : emptyMap(at);
    const rec = { id, name: cleanName(name), createdAt: at, map: m };
    await this.writeAtomic(this.file(id), JSON.stringify({ version: VERSION, id, name: rec.name, createdAt: at, map: m }));
    this.cache.set(id, rec);
    // auto: made by the app itself ("My map"), so it may make way for a map brought in later while still empty.
    const entry = { id, name: rec.name, createdAt: at, updatedAt: at, archived: false, stats: statsOf(m), ...(auto ? { auto: true } : {}) };
    this.index.maps.push(entry);
    if (activate || !this.index.active) this.index.active = id;
    await this.writeIndexNow();
    return entry;
  }

  /** A copy of a map under a new name (a fork to take somewhere else). */
  async duplicate(id, name) {
    const rec = await this.get(id);
    if (!rec) throw new Error('No such map');
    return this.create({ name: cleanName(name, `${rec.name} (copy)`), map: structuredClone(rec.map) });
  }

  /** Save a map's content. Resolves once it is on disk. */
  save(id, map) {
    const e = this.entry(id);
    if (!e || this.deleted.has(id)) return Promise.reject(new Error('No such map'));
    const m = normalizeMap(map);
    const rec = this.cache.get(id);
    this.cache.set(id, { id, name: e.name, createdAt: e.createdAt, map: m, ...(rec ? { createdAt: rec.createdAt } : {}) });
    e.updatedAt = this.now();
    e.stats = statsOf(m);
    this.scheduleIndex();
    // One write at a time per map; while one is on its way only the newest waits.
    let q = this.queue.get(id);
    if (!q) {
      q = { writing: null, next: null, waiters: [] };
      this.queue.set(id, q);
    }
    q.next = m;
    const done = new Promise((resolve, reject) => q.waiters.push({ resolve, reject }));
    if (!q.writing) this.drain(id, q);
    return done;
  }

  drain(id, q) {
    const m = q.next;
    const waiters = q.waiters;
    q.next = null;
    q.waiters = [];
    if (this.deleted.has(id)) {
      // Deleted meanwhile: nothing more is written, or the map would come back.
      waiters.forEach((w) => w.reject(new Error('No such map')));
      q.writing = null;
      this.queue.delete(id);
      return;
    }
    const e = this.entry(id);
    q.writing = this.writeAtomic(this.file(id), JSON.stringify({ version: VERSION, id, name: e?.name || 'Untitled map', createdAt: e?.createdAt || 0, map: m }))
      .then(() => {
        this.dirty.delete(id);
        waiters.forEach((w) => w.resolve());
      }, (err) => {
        this.dirty.set(id, m); // written again by the next save, or by flush() before the app quits
        waiters.forEach((w) => w.reject(err));
      })
      .finally(() => {
        q.writing = null;
        if (q.next) this.drain(id, q);
        else this.queue.delete(id);
      });
  }

  /** Rename or archive: { name?, archived? }. */
  async update(id, patch = {}) {
    const e = this.entry(id);
    if (!e) throw new Error('No such map');
    const rec = await this.get(id); // a map that can't be read: refused before anything changes
    if (typeof patch.name === 'string') {
      e.name = cleanName(patch.name, e.name);
      delete e.auto; // named by you: yours to keep
    }
    if (typeof patch.archived === 'boolean') e.archived = patch.archived;
    if (rec) {
      rec.name = e.name;
      await this.save(id, rec.map); // the file carries the name too
    }
    await this.writeIndexNow();
    return e;
  }

  /** Delete: the file goes to the trash folder, out of the list. */
  async remove(id) {
    const e = this.entry(id);
    if (!e) return false;
    this.deleted.add(id);
    // Let a write on its way finish (queued ones are dropped), then move the file.
    while (this.queue.get(id)?.writing) await this.queue.get(id).writing.catch(() => {});
    await mkdir(path.join(this.dir, 'trash'), { recursive: true });
    // Into the trash, never deleted for good. If Windows won't let go of the file, nothing changes.
    for (let i = 0; ; i += 1) {
      try {
        await rename(this.file(id), path.join(this.dir, 'trash', `${id}.json`));
        break;
      } catch (err) {
        if (err?.code === 'ENOENT') break;
        if (!BUSY.has(err?.code) || i >= 9) {
          this.deleted.delete(id);
          throw new Error(`Couldn’t delete the map: ${err?.message || err}`);
        }
        await sleep(40 * 2 ** Math.min(i, 5));
      }
    }
    this.dirty.delete(id);
    this.cache.delete(id);
    this.index.maps = this.index.maps.filter((x) => x.id !== id);
    if (this.index.active === id) this.index.active = this.list().find((x) => !x.archived)?.id || this.list()[0]?.id || '';
    await this.writeIndexNow();
    return true;
  }

  async markImported() {
    this.index.importedFromMainApp = true;
    await this.writeIndexNow();
  }

  scheduleIndex() {
    if (this.indexTimer) return;
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null;
      this.writeIndexNow().catch(() => {});
    }, 600);
  }

  writeIndexNow() {
    clearTimeout(this.indexTimer);
    this.indexTimer = null;
    const data = JSON.stringify(this.index, null, 2);
    this.indexWrite = this.indexWrite.catch(() => {}).then(() => this.writeAtomic(path.join(this.dir, 'index.json'), data));
    return this.indexWrite;
  }

  /** Everything written (tests, and before the app quits), saves that failed included. */
  async flush() {
    for (const [id, m] of [...this.dirty]) if (!this.queue.has(id) && this.entry(id)) this.save(id, m).catch(() => {});
    while (this.queue.size) await Promise.all([...this.queue.values()].map((q) => q.writing?.catch(() => {})));
    await this.writeIndexNow().catch(() => {});
  }
}
