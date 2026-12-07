// A small in-memory model of a Google Doc body, enough to check the index
// arithmetic of every request Smile & Wave sends. It enforces the same basic
// rules as the Docs API (no writes past the final newline, valid ranges).
// Index i in the API maps to this.text[i - 1]; index 0 is the section break.
// It also keeps comment threads and paragraph styles, answers documents.get
// the way the API does for the tabs and comments modes Smile & Wave asks for,
// and merges a write made against an older revision (writeControl
// targetRevisionId) the way Google does: its indexes are moved past what was
// inserted or deleted since.

let nextId = 1;

export class MockDoc {
  constructor(title = 'Untitled document', owner = 'owner@example.com') {
    this.documentId = `doc${String(nextId++).padStart(3, '0')}_${'x'.repeat(30)}`;
    this.title = title;
    this.owner = owner;
    this.text = '\n';
    this.named = []; // { id, name, start, end }
    this.styles = []; // { type, start, end, text, style }
    this.revision = 1;
    this.writeControls = [];
    this.permissions = [{ id: 'perm-owner', type: 'user', role: 'owner', emailAddress: owner }];
    this.comments = []; // CommentThread, as the API returns them
    this.nextComment = 1;
    this.pstyles = []; // { start, end, namedStyleType }: paragraph styles, moved like named ranges
    this.log = []; // { revision, ops }: what each write inserted and deleted, for targetRevisionId
    this.ops = null; // the ops of the write being applied
  }

  /** The role `email` has on the doc ('' when none). */
  roleOf(email) {
    const ranks = { owner: 4, writer: 3, commenter: 2, reader: 1 };
    let best = '';
    for (const p of this.permissions) {
      const hit = p.type === 'anyone' || (p.type === 'domain' && String(email).endsWith(`@${p.domain}`)) || p.emailAddress === email;
      if (hit && (ranks[p.role] || 0) > (ranks[best] || 0)) best = p.role;
    }
    return best;
  }

  get endIndex() {
    return 1 + this.text.length;
  }

  slice(start, end) {
    return this.text.slice(start - 1, end - 1);
  }

  check(start, end, what) {
    if (!(Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start && end <= this.endIndex)) {
      throw new Error(`${what}: bad range ${start}-${end} (doc end ${this.endIndex})`);
    }
  }

  insert(index, t) {
    if (!(index >= 1 && index <= this.endIndex - 1)) throw new Error(`insertText: index ${index} outside 1..${this.endIndex - 1}`);
    this.text = this.text.slice(0, index - 1) + t + this.text.slice(index - 1);
    for (const r of [...this.named, ...this.pstyles]) {
      if (index <= r.start) {
        r.start += t.length;
        r.end += t.length;
      } else if (index < r.end) r.end += t.length;
    }
    this.ops?.push({ type: 'insert', at: index, len: t.length });
  }

  delete(start, end) {
    this.check(start, end, 'deleteContentRange');
    if (end > this.endIndex - 1) throw new Error('deleteContentRange: cannot delete the final newline');
    const len = end - start;
    if (!len) return;
    this.text = this.text.slice(0, start - 1) + this.text.slice(end - 1);
    const gone = (r) => r.start >= start && r.end <= end && r.end > r.start;
    this.named = this.named.filter((r) => !gone(r));
    this.pstyles = this.pstyles.filter((r) => !gone(r));
    for (const r of [...this.named, ...this.pstyles]) {
      if (r.start >= end) {
        r.start -= len;
        r.end -= len;
      } else if (r.end > start) {
        if (r.start > start) r.start = start;
        r.end = Math.max(start, r.end - Math.min(len, r.end - start));
      }
    }
    this.ops?.push({ type: 'delete', start, end });
  }

  /**
   * Applies one batchUpdate; returns its replies. `author` is who sends it.
   * With `targetRevisionId` (an older revision) its indexes are first moved
   * past every later write; with `requiredRevisionId` it fails unless current.
   */
  apply(requests, { author = this.owner, targetRevisionId = '', requiredRevisionId = '' } = {}) {
    const rev = (r) => Number(String(r).replace(/^rev/, '')) || 0;
    if (requiredRevisionId && rev(requiredRevisionId) !== this.revision) throw new Error(`requiredRevisionId ${requiredRevisionId} is not the current revision rev${this.revision}`);
    let todo = requests;
    if (targetRevisionId) {
      const target = rev(targetRevisionId);
      if (!target || target > this.revision) throw new Error(`targetRevisionId ${targetRevisionId} is not a revision of this doc`);
      const later = this.log.filter((e) => e.revision > target).flatMap((e) => e.ops);
      if (later.length) todo = requests.map((r) => moveRequest(r, later));
    }
    const replies = [];
    // Check everything first, as the API does: a bad request changes nothing.
    const before = {
      text: this.text, named: structuredClone(this.named), pstyles: structuredClone(this.pstyles), styles: this.styles.length,
      comments: structuredClone(this.comments), nextComment: this.nextComment,
    };
    const ops = [];
    this.ops = ops;
    try {
      for (const req of todo) replies.push(this.applyOne(req, author));
    } catch (e) {
      this.text = before.text;
      this.named = before.named;
      this.pstyles = before.pstyles;
      this.styles.length = before.styles;
      this.comments = before.comments;
      this.nextComment = before.nextComment;
      throw e;
    } finally {
      this.ops = null;
    }
    this.revision += 1;
    this.log.push({ revision: this.revision, ops });
    return replies;
  }

  post(author, content, extra = {}) {
    const name = String(author).split('@')[0];
    return { postId: `p${this.nextComment++}`, author: { displayName: name.charAt(0).toUpperCase() + name.slice(1), me: false, user: `users/${name}` }, content, createTime: new Date(Date.now() + this.nextComment).toISOString(), ...extra, by: author };
  }

  applyOne(req, author) {
    {
      const [type, body] = Object.entries(req)[0];
      switch (type) {
        case 'insertText': {
          const idx = body.endOfSegmentLocation ? this.endIndex - 1 : body.location.index;
          this.insert(idx, body.text);
          break;
        }
        case 'deleteContentRange':
          this.delete(body.range.startIndex, body.range.endIndex);
          break;
        case 'createNamedRange':
          this.check(body.range.startIndex, body.range.endIndex, 'createNamedRange');
          this.named.push({ id: `nr${this.named.length + 1}`, name: body.name, start: body.range.startIndex, end: body.range.endIndex });
          break;
        case 'deleteNamedRange':
          this.named = this.named.filter((r) => r.name !== body.name && r.id !== body.namedRangeId);
          break;
        case 'replaceNamedRangeContent': {
          if (typeof body.text !== 'string') throw new Error('replaceNamedRangeContent: text is required');
          if (/[\n\u2028\u2029]/.test(body.text)) throw new Error('replaceNamedRangeContent: this model only takes one line');
          const hits = this.named.filter((r) => (body.namedRangeName && r.name === body.namedRangeName) || (body.namedRangeId && r.id === body.namedRangeId));
          if (!hits.length && body.namedRangeId) throw new Error(`replaceNamedRangeContent: no named range ${body.namedRangeId}`);
          // Last first, so earlier ranges keep their indexes.
          for (const r of hits.sort((a, b) => b.start - a.start)) {
            const { start, end } = r;
            this.named = this.named.filter((x) => x !== r);
            if (end > start) this.delete(start, end);
            this.insert(start, body.text);
            r.start = start;
            r.end = start + body.text.length;
            this.named.push(r);
          }
          break;
        }
        case 'insertComment': {
          const { startIndex, endIndex } = body.range || {};
          this.check(startIndex, endIndex, 'insertComment');
          if (!String(body.content || '').trim()) throw new Error('insertComment: content is required');
          const thread = { commentId: `c${this.nextComment++}`, status: 'OPEN', plainTextQuote: this.slice(startIndex, endIndex), headPost: this.post(author, body.content), replies: [] };
          this.comments.push(thread);
          return { insertComment: { commentThread: thread } };
        }
        case 'addCommentReply': {
          const thread = this.comments.find((t) => t.commentId === body.commentId);
          if (!thread) throw new Error(`addCommentReply: no comment ${body.commentId}`);
          const action = body.post?.commentAction;
          if (!action && !String(body.post?.content || '').trim()) throw new Error('addCommentReply: content is required');
          const post = this.post(author, body.post?.content || '', action ? { commentAction: action } : {});
          thread.replies.push(post);
          if (action === 'RESOLVE') thread.status = 'RESOLVED';
          if (action === 'REOPEN') thread.status = 'OPEN';
          return { addCommentReply: { post } };
        }
        case 'updateParagraphStyle':
        case 'updateTextStyle': {
          const { startIndex, endIndex } = body.range;
          this.check(startIndex, endIndex, type);
          if (!body.fields) throw new Error(`${type}: fields mask is required`);
          this.styles.push({ type, start: startIndex, end: endIndex, text: this.slice(startIndex, endIndex), style: body.textStyle || body.paragraphStyle });
          const named = body.paragraphStyle?.namedStyleType;
          if (type === 'updateParagraphStyle' && named) this.pstyles.push({ start: startIndex, end: endIndex, namedStyleType: named });
          break;
        }
        default:
          throw new Error(`MockDoc: unsupported request ${type}`);
      }
      return {};
    }
  }

  namedText(name) {
    return this.named.filter((r) => r.name === name).map((r) => this.slice(r.start, r.end));
  }

  /**
   * documents.get as the API answers it: `viewer` is who asks (revisionId only
   * for editors, comments for people who may see them); `tabs` and `comments`
   * follow includeTabsContent and commentsViewMode.
   */
  toJSON({ viewer = this.owner, tabs = false, comments = false } = {}) {
    const content = [{ endIndex: 1, sectionBreak: {} }];
    let at = 1;
    for (const para of this.text.split('\n').slice(0, -1)) {
      const start = at;
      at += para.length + 1;
      const end = at;
      const style = this.pstyles.findLast((r) => r.start < end && r.end > start)?.namedStyleType || 'NORMAL_TEXT';
      content.push({
        startIndex: start, endIndex: end,
        paragraph: { paragraphStyle: { namedStyleType: style }, elements: [{ startIndex: start, endIndex: end, textRun: { content: `${para}\n` } }] },
      });
    }
    const namedRanges = {};
    for (const r of this.named) {
      namedRanges[r.name] ??= { name: r.name, namedRanges: [] };
      namedRanges[r.name].namedRanges.push({ namedRangeId: r.id, name: r.name, ranges: [{ startIndex: r.start, endIndex: r.end }] });
    }
    const role = this.roleOf(viewer);
    const out = { documentId: this.documentId, title: this.title };
    if (role === 'owner' || role === 'writer') out.revisionId = `rev${this.revision}`;
    if (tabs) out.tabs = [{ tabProperties: { tabId: 't.0', title: 'Tab 1', index: 0 }, documentTab: { body: { content }, namedRanges } }];
    else Object.assign(out, { body: { content }, namedRanges });
    if (comments && role !== 'reader' && this.comments.length) { // the API leaves empty lists out
      out.comments = this.comments.map((t) => ({
        ...t,
        headPost: { ...t.headPost, author: { ...t.headPost.author, me: t.headPost.by === viewer } },
        replies: t.replies.map((r) => ({ ...r, author: { ...r.author, me: r.by === viewer } })),
      }));
    }
    return JSON.parse(JSON.stringify(out, (k, v) => (k === 'by' ? undefined : v)));
  }
}

// Where index `i` is after an insert or delete; `start` says whether it opens
// a range (so text inserted right there lands inside nothing of ours).
function moveIndex(i, ops, { start = true } = {}) {
  let x = i;
  for (const op of ops) {
    if (op.type === 'insert') {
      if (op.at < x || (start && op.at === x)) x += op.len;
    } else if (x >= op.end) x -= op.end - op.start;
    else if (x > op.start) x = op.start;
  }
  return x;
}

function moveRequest(req, ops) {
  const [type, body] = Object.entries(req)[0];
  const next = structuredClone(body);
  if (Number.isInteger(next.location?.index)) next.location.index = moveIndex(next.location.index, ops);
  if (next.range && Number.isInteger(next.range.startIndex)) {
    const startIndex = moveIndex(next.range.startIndex, ops);
    next.range.endIndex = Math.max(startIndex, moveIndex(next.range.endIndex, ops, { start: false }));
    next.range.startIndex = startIndex;
  }
  return { [type]: next };
}
