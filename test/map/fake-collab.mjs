// A stand-in for Google in the workspace preview (test/map/preview.mjs).
//
// installFakeCollab runs in the page before its own scripts (Playwright's
// addInitScript), so it must be self-contained. It sets the test seam
// globalThis.__sawCollab = { pageGoogle, createLink } that collab.js uses
// instead of the real Google: pageGoogle answers as the extension, the desktop
// app or "not connected" would, with a client that keeps who each doc is
// shared with in memory; createLink makes links with WorkspaceLink's state
// shape and methods (start, setVisible, stop, comment, reply, resolve,
// editNotes, flushNotes) that change their state and emit it as the real one
// does. The test drives them through window.__collab:
//   links, last        the links the page made
//   calls              every client and link call, in order
//   shares             doc id → its permissions
//   failNext           the next comment/reply/resolve throws this message
//   link.remote(patch) someone else changed something (people, comments, snapshot…)
//   link.remoteNotes(text)  someone else's edit to the team notes

export function installFakeCollab(seed) {
  const clone = (v) => (v === undefined ? v : structuredClone(v));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const delay = seed.delayMs ?? 20;
  const calls = [];
  const links = [];
  const shares = new Map(Object.entries(clone(seed.shares || {})));
  const collab = { links, calls, shares, seed, failNext: '' };
  Object.defineProperty(collab, 'last', { get: () => links[links.length - 1] || null });
  window.__collab = collab;
  const failIfAsked = () => {
    const msg = collab.failNext;
    if (!msg) return;
    collab.failNext = '';
    throw new Error(msg);
  };

  let perm = 100;
  const client = {
    async listShares(id) {
      calls.push(['listShares', id]);
      await wait(delay);
      return clone(shares.get(id) || []);
    },
    async share(id, { email, role, notify, message }) {
      calls.push(['share', id, { email, role, notify, message }]);
      await wait(delay);
      const list = shares.get(id) || [];
      const p = { id: `perm-${perm++}`, type: 'user', role, emailAddress: email, displayName: '' };
      shares.set(id, [...list, p]);
      return clone(p);
    },
    async unshare(id, permissionId) {
      calls.push(['unshare', id, permissionId]);
      await wait(delay);
      shares.set(id, (shares.get(id) || []).filter((p) => p.id !== permissionId));
    },
    async addPermission(id, p) {
      calls.push(['addPermission', id, p.emailAddress || p.domain || '']);
      shares.set(id, [...(shares.get(id) || []), { ...clone(p), id: `perm-${perm++}` }]);
    },
    async updatePermission(id, permissionId, role) {
      calls.push(['updatePermission', id, permissionId, role]);
      shares.set(id, (shares.get(id) || []).map((p) => (p.id === permissionId ? { ...p, role } : p)));
    },
  };

  class FakeLink {
    constructor(o) {
      this.o = o;
      this.stopped = false;
      this.local = null;
      this.timer = 0;
      this.n = 0;
      const url = `https://docs.google.com/document/d/${o.notesId}/edit`;
      this.state = {
        status: 'connecting',
        notes: { id: o.notesId, url, title: '' },
        workspace: o.workspaceId ? { id: o.workspaceId, url: `https://docs.google.com/document/d/${o.workspaceId}/edit` } : null,
        snapshot: null,
        people: [],
        comments: [],
        canEdit: false,
        canComment: true,
        commentsOn: true,
        teamNotes: { text: '', found: false, editable: false, why: '', saving: false, savedAt: 0, error: '' },
        error: '',
        at: 0,
      };
      calls.push(['createLink', { notesId: o.notesId, workspaceId: o.workspaceId, role: o.role, me: clone(o.me) }]);
      links.push(this);
    }

    emit() {
      if (!this.stopped) this.o.emit({ ...this.state });
    }

    set(patch) {
      Object.assign(this.state, clone(patch));
      this.emit();
    }

    setNotes(patch) {
      this.state.teamNotes = { ...this.state.teamNotes, ...clone(patch) };
      this.emit();
    }

    async start() {
      calls.push(['start', this.o.notesId]);
      await wait(delay);
      const states = seed.states || {};
      this.set({ status: 'live', ...(states[this.o.notesId] || states['*'] || {}), at: Date.now() });
    }

    setVisible(visible) {
      calls.push(['setVisible', this.o.notesId, Boolean(visible)]);
    }

    // The page is closing: no waiting (see WorkspaceLink.leave).
    leave() {
      calls.push(['leave', this.o.notesId, this.local]);
      this.stopped = true;
      clearTimeout(this.timer);
    }

    unsaved() {
      return this.local !== null;
    }

    async stop() {
      calls.push(['stop', this.o.notesId]);
      if (this.local !== null) await this.flushNotes();
      this.stopped = true;
      clearTimeout(this.timer);
    }

    editNotes(text) {
      if (!this.state.teamNotes.editable || this.stopped) return;
      const next = String(text ?? '');
      if (next === (this.local ?? this.state.teamNotes.text)) return;
      calls.push(['editNotes', next]);
      this.local = next;
      this.setNotes({ text: next });
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.flushNotes(), seed.notesIdleMs ?? 700);
    }

    async flushNotes() {
      clearTimeout(this.timer);
      if (this.local === null || this.flushing) return this.flushing;
      calls.push(['flushNotes', this.local]);
      this.flushing = (async () => {
        this.setNotes({ saving: true });
        await wait(delay * 2);
        this.local = null;
        this.setNotes({ saving: false, savedAt: Date.now(), error: '' });
        this.flushing = null;
      })();
      return this.flushing;
    }

    thread(id) {
      const t = this.state.comments.find((c) => c.id === id);
      if (!t) throw new Error('That comment is gone.');
      return t;
    }

    async comment({ text, target = null }) {
      calls.push(['comment', text, clone(target)]);
      await wait(delay);
      failIfAsked();
      const id = `c-new-${++this.n}`;
      const me = this.o.me;
      this.state.comments = [...this.state.comments, {
        id, postId: `${id}-p`, author: me.name, me: true, at: Date.now(), text, action: '', status: 'open', quote: '', target: clone(target), replies: [],
      }];
      this.emit();
    }

    async reply(commentId, text) {
      calls.push(['reply', commentId, text]);
      await wait(delay);
      failIfAsked();
      const t = this.thread(commentId);
      t.replies = [...t.replies, { id: `${commentId}-r${++this.n}`, author: this.o.me.name, me: true, at: Date.now(), text, action: '' }];
      this.state.comments = [...this.state.comments];
      this.emit();
    }

    async resolve(commentId, { reopen = false } = {}) {
      calls.push(['resolve', commentId, Boolean(reopen)]);
      await wait(delay);
      failIfAsked();
      const t = this.thread(commentId);
      t.status = reopen ? 'open' : 'resolved';
      t.replies = [...t.replies, { id: `${commentId}-r${++this.n}`, author: this.o.me.name, me: true, at: Date.now(), text: '', action: reopen ? 'reopen' : 'resolve' }];
      this.state.comments = [...this.state.comments];
      this.emit();
    }

    // What other people do.
    remote(patch) {
      this.set(patch);
    }

    remoteNotes(text) {
      this.setNotes({ text });
    }
  }

  globalThis.__sawCollab = {
    async pageGoogle() {
      calls.push(['pageGoogle']);
      await wait(delay);
      if (seed.google === 'not-connected') {
        const e = new Error('Connect your Google account in Settings ▸ Live notes to share calls and comment together.');
        e.name = 'NotConnectedError';
        e.code = 'not-connected';
        throw e;
      }
      const desktop = seed.google === 'desktop';
      return {
        client,
        me: clone(seed.me),
        email: seed.email || '',
        canFollow: !desktop,
        followWhy: desktop ? "Following someone else's call needs the Smile & Wave Chrome extension: the desktop app can only open Google Docs it made." : '',
        platform: desktop ? 'desktop' : 'extension',
      };
    },
    createLink(o) {
      return new FakeLink(o);
    },
  };
}
