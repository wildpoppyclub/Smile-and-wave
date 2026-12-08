// Where the workspace's map, live state and call come from.
//
// A source hands the page snapshots: plain objects with any of
//   map         the enterprise map (MAP_KEY in chrome.storage.local)
//   live        the map's live state (MAP_LIVE_KEY in chrome.storage.session)
//   callView    the call's status: { state, startedAt, endedAt, title, host,
//               discussionId, doc: { url, title, documentId, ... } | null,
//               notes, transcript }
//   lastNotes   the call's AI notes, as plain text
//   transcript  the call's transcript entries, newest last
// A key that is present has changed (its value may be null); a missing key
// has not. start(onUpdate) sends every key once with { initial: true }, then
// each change as it happens; stop() ends that. saveMap(map), when present,
// lets the page change the map (deleting a discussion); a read-only source
// leaves it out and the page hides what would write.
//
// callSource() is the one place that decides which source the workspace
// shows: this device's own storage, or (while following someone else's call)
// the host's snapshot of it, read from Google Docs by a WorkspaceLink.

import { MAP_ASKS_KEY, MAP_KEY, MAP_LIVE_KEY } from '../lib/enterprise-map.js';
import { snapshotMap } from '../lib/workspace-share.js';
import { docIdFromLink, docUrl } from '../lib/gdocs.js';

export const SNAPSHOT_KEYS = ['map', 'live', 'callView', 'lastNotes', 'transcript'];

// chrome.storage.session key → snapshot key.
const SESSION_KEYS = { [MAP_LIVE_KEY]: 'live', callView: 'callView', lastNotes: 'lastNotes', transcript: 'transcript' };

/** This device's own call and map, from chrome.storage (the extension, or the desktop app's stand-in). */
export function localSource(storage = globalThis.chrome?.storage) {
  let listener = null;
  // Each start() and stop() begins a new run, and a run that is no longer the
  // current one ignores whatever still reaches it. In the desktop app the
  // listener crosses the context bridge as a proxy, so removeListener may not
  // find it; this keeps a stopped source quiet all the same.
  let run = 0;
  const unlisten = () => {
    if (listener) storage?.onChanged?.removeListener?.(listener);
    listener = null;
  };
  return {
    kind: 'local',
    async start(onUpdate) {
      unlisten();
      const mine = ++run;
      if (!storage?.local) {
        onUpdate({}, { initial: true });
        return;
      }
      const [local, session] = await Promise.all([
        storage.local.get(MAP_KEY).catch(() => ({})),
        storage.session?.get ? storage.session.get(Object.keys(SESSION_KEYS)).catch(() => ({})) : Promise.resolve({}),
      ]);
      if (mine !== run) return;
      const first = { map: local?.[MAP_KEY] ?? null };
      for (const [key, name] of Object.entries(SESSION_KEYS)) first[name] = session?.[key] ?? null;
      onUpdate(first, { initial: true });
      listener = (changes, area) => {
        if (mine !== run) return;
        const u = {};
        if (area === 'local' && changes[MAP_KEY]) u.map = changes[MAP_KEY].newValue ?? null;
        if (area === 'session') {
          for (const [key, name] of Object.entries(SESSION_KEYS)) if (changes[key]) u[name] = changes[key].newValue ?? null;
        }
        if (Object.keys(u).length) onUpdate(u, { initial: false });
      };
      storage.onChanged?.addListener(listener);
    },
    stop() {
      run++;
      unlisten();
    },
    async saveMap(map) {
      if (!storage?.local) throw new Error('No storage here');
      await storage.local.set({ [MAP_KEY]: map });
    },
    /** A request for the live map: whoever runs it (offscreen, or the app's main window) picks it up. */
    async ask(a) {
      await postAsks(storage, [a]);
    },
  };
}

/** Adds requests for the live map (MAP_ASKS_KEY), skipping ids already there; keeps the last 30. */
export async function postAsks(storage, asks) {
  if (!storage?.session?.set) throw new Error('No storage here');
  const got = await storage.session.get(MAP_ASKS_KEY).catch(() => ({}));
  const list = Array.isArray(got?.[MAP_ASKS_KEY]) ? got[MAP_ASKS_KEY] : [];
  const have = new Set(list.map((a) => a?.id));
  const fresh = asks.filter((a) => a?.id && !have.has(a.id));
  if (!fresh.length) return false;
  await storage.session.set({ [MAP_ASKS_KEY]: [...list, ...fresh].slice(-30) });
  return true;
}

const EMPTY_PARTS = () => ({ map: null, live: null, callView: null, lastNotes: '', transcript: [] });

// The host's own lines (self) are the host's, not the follower's: they show
// under the host's name, like everyone else's. "You" and "Me" are how the
// host's own Smile & Wave labels them when no name is set.
const GENERIC_SELF = /^(you|me)?$/i;
function hostLine(line, hostName) {
  if (!line.self) return line;
  const { self, ...rest } = line;
  const label = String(line.speakerLabel || '').trim();
  return { ...rest, speakerLabel: GENERIC_SELF.test(label) ? hostName : label };
}

/**
 * A followed call as snapshot keys, from a WorkspaceLink's state: the host's
 * snapshot (buildSnapshot in ../lib/workspace-share.js) of the call, its notes
 * and lines, and its part of the map. The Google Doc is the one being
 * followed; the snapshot's own link to it is not trusted.
 */
export function snapshotParts(state) {
  const snap = state?.snapshot;
  if (!snap || typeof snap !== 'object' || !(Number(snap.at) > 0)) return EMPTY_PARTS();
  const call = snap.call && typeof snap.call === 'object' ? snap.call : {};
  const discussionId = String(call.discussionId || '');
  const notesId = docIdFromLink(state.notes?.id || '') || docIdFromLink(snap.doc?.id || '');
  const hostName = String(snap.host?.name || '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'The host';
  const lines = Array.isArray(snap.lines) ? snap.lines.filter((l) => l && typeof l === 'object').map((l) => hostLine(l, hostName)) : [];
  return {
    map: snapshotMap(snap),
    live: snap.live && typeof snap.live === 'object' ? { ...snap.live, discussionId } : null,
    callView: {
      state: ['live', 'paused', 'ended'].includes(call.state) ? call.state : 'live',
      startedAt: Number(call.startedAt) || 0,
      endedAt: Number(call.endedAt) || 0,
      title: String(call.title || ''),
      host: String(call.host || ''),
      discussionId,
      notes: call.notes !== false,
      transcript: call.transcript !== false,
      linesTotal: Math.max(lines.length, Number(snap.linesTotal) || 0),
      doc: notesId ? { url: docUrl(notesId), title: String(snap.doc?.title || state.notes?.title || ''), documentId: notesId } : null,
    },
    lastNotes: String(snap.notes || ''),
    transcript: lines,
  };
}

/**
 * Someone else's call, as its host shares it. `subscribe(fn)` calls fn with
 * the WorkspaceLink's state now and on every change, and returns how to stop.
 * Read-only: no saveMap.
 */
export function sharedSource(subscribe) {
  let off = null;
  let run = 0;
  return {
    kind: 'shared',
    async start(onUpdate) {
      off?.();
      const mine = ++run;
      let sig = null;
      let quick = '';
      off = subscribe((state) => {
        if (mine !== run) return;
        // States come every few seconds; the snapshot changes far less often.
        const q = JSON.stringify([state?.snapshot?.at || 0, state?.notes?.id || '', state?.notes?.title || '']);
        if (sig && q === quick) return;
        quick = q;
        const parts = snapshotParts(state);
        const next = Object.fromEntries(SNAPSHOT_KEYS.map((k) => [k, JSON.stringify(parts[k] ?? null)]));
        if (!sig) {
          sig = next;
          onUpdate(parts, { initial: true });
          return;
        }
        const u = {};
        for (const k of SNAPSHOT_KEYS) if (next[k] !== sig[k]) u[k] = parts[k];
        sig = next;
        if (Object.keys(u).length) onUpdate(u, { initial: false });
      });
    },
    stop() {
      run++;
      off?.();
      off = null;
    },
  };
}

/**
 * The source the workspace shows: the followed call's while following one
 * (`follow` is the workspaceFollow value, `subscribe` the link's states),
 * else this device's own.
 */
export function callSource({ follow = null, subscribe = null } = {}) {
  return follow && subscribe ? sharedSource(subscribe) : localSource();
}
