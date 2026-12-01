// A small in-memory model of a Google Doc body, enough to check the index
// arithmetic of every request Smile & Wave sends. It enforces the same basic
// rules as the Docs API (no writes past the final newline, valid ranges).
// Index i in the API maps to this.text[i - 1]; index 0 is the section break.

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
    for (const r of this.named) {
      if (index <= r.start) {
        r.start += t.length;
        r.end += t.length;
      } else if (index < r.end) r.end += t.length;
    }
  }

  delete(start, end) {
    this.check(start, end, 'deleteContentRange');
    if (end > this.endIndex - 1) throw new Error('deleteContentRange: cannot delete the final newline');
    const len = end - start;
    this.text = this.text.slice(0, start - 1) + this.text.slice(end - 1);
    this.named = this.named.filter((r) => !(r.start >= start && r.end <= end && r.end > r.start));
    for (const r of this.named) {
      if (r.start >= end) {
        r.start -= len;
        r.end -= len;
      } else if (r.end > start) {
        r.end = Math.max(start, r.end - Math.min(len, r.end - start));
      }
    }
  }

  apply(requests) {
    for (const req of requests) {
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
        case 'updateParagraphStyle':
        case 'updateTextStyle': {
          const { startIndex, endIndex } = body.range;
          this.check(startIndex, endIndex, type);
          if (!body.fields) throw new Error(`${type}: fields mask is required`);
          this.styles.push({ type, start: startIndex, end: endIndex, text: this.slice(startIndex, endIndex), style: body.textStyle || body.paragraphStyle });
          break;
        }
        default:
          throw new Error(`MockDoc: unsupported request ${type}`);
      }
    }
    this.revision += 1;
  }

  namedText(name) {
    return this.named.filter((r) => r.name === name).map((r) => this.slice(r.start, r.end));
  }

  /** documents.get, honouring the fields this extension asks for. */
  toJSON() {
    const content = [{ endIndex: 1, sectionBreak: {} }];
    let at = 1;
    for (const para of this.text.split('\n').slice(0, -1)) {
      at += para.length + 1;
      content.push({ endIndex: at, paragraph: {} });
    }
    const namedRanges = {};
    for (const r of this.named) {
      namedRanges[r.name] ??= { name: r.name, namedRanges: [] };
      namedRanges[r.name].namedRanges.push({ namedRangeId: r.id, name: r.name, ranges: [{ startIndex: r.start, endIndex: r.end }] });
    }
    return { documentId: this.documentId, title: this.title, revisionId: `rev${this.revision}`, body: { content }, namedRanges };
  }
}
