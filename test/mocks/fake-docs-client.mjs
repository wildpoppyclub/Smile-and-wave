// A stand-in for GoogleDocsClient over in-memory MockDocs, one client per
// signed-in person, sharing one "Drive". Same methods, same kinds of errors
// (status 400 for a bad request, 403 for no permission, 404 for no access),
// and each doc's sharing decides what each person may read and write.

import { ROLES, templateRequests } from '../../extension/lib/gdocs.js';
import { MockDoc } from './gdocs-model.mjs';

export class FakeApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'GoogleApiError';
    this.status = status;
  }
}

const COMMENT_MODES = ['COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS', 'COMMENTS_VIEW_MODE_INCLUDED'];

export class FakeDrive {
  constructor() {
    this.docs = new Map();
    this.calls = []; // { who, what, id }
    this.nextPerm = 1;
    this.fail = null; // (what, who, params) => Error|null: make a call fail
  }

  client(email, opts = {}) {
    return new FakeDocsClient(this, email, opts);
  }

  create(title, owner) {
    const d = new MockDoc(title, owner);
    this.docs.set(d.documentId, d);
    return d;
  }

  /** Share a doc directly (as if in Google Docs). */
  grant(id, email, role) {
    const d = this.docs.get(id);
    const p = { id: `perm-${this.nextPerm++}`, type: 'user', role, emailAddress: email };
    d.permissions.push(p);
    return p;
  }

  count(what, who) {
    return this.calls.filter((c) => c.what === what && (!who || c.who === who)).length;
  }
}

export class FakeDocsClient {
  constructor(drive, email, { delay = 0 } = {}) {
    this.drive = drive;
    this.email = email;
    this.delay = delay;
  }

  async call(what, id, fn, params) {
    this.drive.calls.push({ who: this.email, what, id });
    if (this.delay) await new Promise((r) => setTimeout(r, this.delay));
    const injected = this.drive.fail?.(what, this.email, params, id);
    if (injected) throw injected;
    return fn();
  }

  open(id) {
    const d = this.drive.docs.get(id);
    const role = d?.roleOf(this.email) || '';
    if (!d || !role) throw new FakeApiError(404, 'Requested entity was not found.');
    return { d, role };
  }

  getDoc(id, params = {}) {
    return this.call('get', id, () => {
      const { d, role } = this.open(id);
      const mode = params.commentsViewMode;
      if (mode && !COMMENT_MODES.includes(mode)) throw new FakeApiError(400, `Invalid value at 'comments_view_mode' (${mode})`);
      if (mode === 'COMMENTS_VIEW_MODE_INCLUDED' && params.suggestionsViewMode !== 'SUGGESTIONS_INLINE') {
        throw new FakeApiError(400, 'COMMENTS_VIEW_MODE_INCLUDED needs suggestionsViewMode SUGGESTIONS_INLINE');
      }
      // As documented: these modes are refused to people who may not see comments or suggestions.
      if (role === 'reader' && (mode === 'COMMENTS_VIEW_MODE_INCLUDED' || params.suggestionsViewMode === 'SUGGESTIONS_INLINE')) {
        throw new FakeApiError(403, 'The caller does not have permission to view comments.');
      }
      return d.toJSON({ viewer: this.email, tabs: params.includeTabsContent === 'true', comments: Boolean(mode) });
    }, params);
  }

  batchUpdate(id, requests, revisionId) {
    return this.call('update', id, () => {
      const { d, role } = this.open(id);
      const commentsOnly = requests.length > 0 && requests.every((r) => r.insertComment || r.addCommentReply);
      if (!(role === 'owner' || role === 'writer' || (commentsOnly && role === 'commenter'))) {
        throw new FakeApiError(403, 'The caller does not have permission');
      }
      try {
        const replies = d.apply(requests, { author: this.email, targetRevisionId: revisionId || '' });
        return { documentId: id, replies, writeControl: { requiredRevisionId: `rev${d.revision}` } };
      } catch (e) {
        throw new FakeApiError(400, e.message);
      }
    }, requests);
  }

  // A write sent while a page closes: it lands as any write would, and nobody hears back.
  sendNow(id, requests, revisionId) {
    this.batchUpdate(id, requests, revisionId).catch(() => {});
    return true;
  }

  createDoc(title) {
    return this.call('create', '', () => {
      const d = this.drive.create(title, this.email);
      return { documentId: d.documentId, title };
    });
  }

  async createCallDoc({ title, subtitle }) {
    const { documentId } = await this.createDoc(title);
    await this.batchUpdate(documentId, templateRequests({ title, subtitle }));
    return { documentId, title };
  }

  // Drive permissions: editors may look, only the owner changes them.
  editorOf(id) {
    const r = this.open(id);
    if (r.role !== 'owner' && r.role !== 'writer') throw new FakeApiError(403, 'The user does not have sufficient permissions for this file.');
    return r;
  }

  ownerOf(id) {
    const r = this.open(id);
    if (r.role !== 'owner') throw new FakeApiError(403, 'The user does not have sufficient permissions for this file.');
    return r;
  }

  listShares(id) {
    return this.call('listShares', id, () => this.editorOf(id).d.permissions.map((p) => ({ ...p })));
  }

  share(id, { email, role = 'writer' }) {
    return this.call('share', id, () => {
      if (!ROLES[role]) throw new Error(`Unknown role ${role}`);
      const { d } = this.ownerOf(id);
      const had = d.permissions.find((p) => p.type === 'user' && p.emailAddress === email);
      if (had) {
        had.role = role;
        return { ...had };
      }
      const p = { id: `perm-${this.drive.nextPerm++}`, type: 'user', role, emailAddress: email };
      d.permissions.push(p);
      return { ...p };
    });
  }

  addPermission(id, { type, role, emailAddress, domain }) {
    return this.call('addPermission', id, () => {
      const { d } = this.ownerOf(id);
      const p = { id: `perm-${this.drive.nextPerm++}`, type, role, ...(emailAddress ? { emailAddress } : {}), ...(domain ? { domain } : {}) };
      d.permissions.push(p);
      return { ...p };
    });
  }

  updatePermission(id, permissionId, role) {
    return this.call('updatePermission', id, () => {
      const { d } = this.ownerOf(id);
      const p = d.permissions.find((x) => x.id === permissionId);
      if (!p) throw new FakeApiError(404, 'Permission not found.');
      p.role = role;
      return { id: p.id, role };
    });
  }

  unshare(id, permissionId) {
    return this.call('unshare', id, () => {
      const { d } = this.ownerOf(id);
      const p = d.permissions.find((x) => x.id === permissionId);
      if (!p) throw new FakeApiError(404, 'Permission not found.');
      if (p.role === 'owner') throw new FakeApiError(403, 'The owner of a file cannot be removed.');
      d.permissions = d.permissions.filter((x) => x !== p);
    });
  }
}
