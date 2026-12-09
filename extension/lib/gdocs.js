// Google Docs + Drive client for the live call document.
//
// The doc is a normal Google Doc that people edit together in real time.
// Smile & Wave only ever:
//   - appends transcript lines at the very end, and
//   - rewrites the "AI notes" block, which is tracked with a named range.
// Every write reads the current revision first and sends it as
// writeControl.targetRevisionId, so Google merges our change with whatever
// collaborators typed in the meantime instead of clobbering it.
//
// Indexes are UTF-16 code units, which is what JavaScript string lengths count.

export const NOTES_RANGE = 'saw-ai-notes';
export const DOCS_BASE = 'https://docs.googleapis.com';
export const DRIVE_BASE = 'https://www.googleapis.com';

const GRAY = { color: { rgbColor: { red: 0.42, green: 0.47, blue: 0.47 } } };
const HINT_STYLE = { italic: true, foregroundColor: GRAY, fontSize: { magnitude: 9, unit: 'PT' } };

export const ROLES = {
  writer: 'Can edit',
  commenter: 'Can comment',
  reader: 'Can view',
};

/** Accepts a Google Docs link or a bare document id. */
export function docIdFromLink(input) {
  const s = String(input || '').trim();
  const m = s.match(/\/document\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{20,})/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s;
  return null;
}

export function docUrl(documentId) {
  return `https://docs.google.com/document/d/${documentId}/edit`;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

export function clockTime(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function textRange(start, length) {
  return { startIndex: start, endIndex: start + length };
}

/**
 * Requests that turn a brand-new, empty document into the call template.
 * A new doc's body is one empty paragraph starting at index 1.
 */
export function templateRequests({ title, subtitle }) {
  const blocks = [
    { text: title, para: 'TITLE' },
    { text: subtitle, para: 'SUBTITLE' },
    { text: 'AI notes', para: 'HEADING_2' },
    { text: 'Kept up to date by Smile & Wave while the call goes on. Anything typed here is overwritten, so use “Your notes” below.', hint: true },
    { text: 'Notes will appear here once the conversation gets going.', range: NOTES_RANGE },
    { text: 'Your notes', para: 'HEADING_2' },
    { text: 'Everyone on the doc can type here. Smile & Wave never changes this section.', hint: true },
    { text: '', para: 'NORMAL_TEXT' },
    { text: 'Live transcript', para: 'HEADING_2' },
    { text: 'What the other side said, in the calm form you heard it. New lines are added at the end.', hint: true },
  ];
  // No trailing newline: the last block becomes the doc's final paragraph, so
  // appended lines (which start with "\n") always land after it.
  const text = blocks.map((b) => b.text).join('\n');
  const requests = [{ insertText: { location: { index: 1 }, text } }];
  let at = 1;
  for (const b of blocks) {
    const len = b.text.length;
    const para = { startIndex: at, endIndex: at + len + 1 };
    if (b.para) {
      requests.push({ updateParagraphStyle: { range: para, paragraphStyle: { namedStyleType: b.para }, fields: 'namedStyleType' } });
    }
    if (b.hint && len) {
      requests.push({ updateTextStyle: { range: textRange(at, len), textStyle: HINT_STYLE, fields: 'italic,foregroundColor,fontSize' } });
    }
    if (b.range) {
      requests.push({ createNamedRange: { name: b.range, range: textRange(at, len) } });
    }
    at += len + 1;
  }
  return requests;
}

/**
 * Format transcript lines and the requests that append them after `endIndex`.
 * @param {Array<{at:number, speaker:string, text:string, original?:string}>} lines
 */
export function appendRequests(endIndex, lines) {
  const insertAt = endIndex - 1; // before the body's final newline
  let text = '';
  const styles = [];
  for (const line of lines) {
    const time = clockTime(line.at);
    const prefix = `${time}  ${line.speaker}  `;
    const start = insertAt + text.length + 1; // +1 for the leading "\n"
    text += `\n${prefix}${line.text}`;
    styles.push({ updateTextStyle: { range: textRange(start, time.length), textStyle: { foregroundColor: GRAY }, fields: 'foregroundColor' } });
    styles.push({ updateTextStyle: { range: textRange(start + time.length + 2, line.speaker.length), textStyle: { bold: true }, fields: 'bold' } });
    if (line.original && line.original !== line.text) {
      const oStart = insertAt + text.length + 1;
      const o = `Original: ${line.original}`;
      text += `\n${o}`;
      styles.push({ updateTextStyle: { range: textRange(oStart, o.length), textStyle: HINT_STYLE, fields: 'italic,foregroundColor,fontSize' } });
      styles.push({ updateParagraphStyle: { range: textRange(oStart, o.length), paragraphStyle: { indentStart: { magnitude: 36, unit: 'PT' } }, fields: 'indentStart' } });
    }
  }
  return [
    { insertText: { location: { index: insertAt }, text } },
    // New text inherits the style of whatever it was typed after; reset it first.
    {
      updateTextStyle: {
        range: textRange(insertAt, text.length),
        textStyle: { bold: false, italic: false },
        fields: 'bold,italic,foregroundColor,fontSize',
      },
    },
    { updateParagraphStyle: { range: textRange(insertAt + 1, text.length - 1), paragraphStyle: { namedStyleType: 'NORMAL_TEXT', indentStart: { magnitude: 0, unit: 'PT' } }, fields: 'namedStyleType,indentStart' } },
    ...styles,
  ];
}

// Bold lines in the AI notes block: the notes' headings, then the enterprise map's (enterprise-map.js docText).
const NOTE_HEADINGS = /^(Summary|Decisions|Action items|Open questions|Mood|Enterprise map|Boundary|Value streams|Business capabilities|Organization|Outside the boundary|Ask next)$/;

/**
 * Requests that replace the AI notes block. `ranges` are the current ranges of
 * the named range (from documents.get). Returns null if the block is gone.
 */
export function replaceNotesRequests(ranges, notes) {
  if (!ranges?.length) return null;
  const sorted = [...ranges].sort((a, b) => b.startIndex - a.startIndex);
  const target = sorted[sorted.length - 1]; // the first occurrence in the doc
  const text = String(notes || '').trim() || 'Nothing to note yet.';
  const requests = [{ deleteNamedRange: { name: NOTES_RANGE } }];
  // Delete every occurrence (normally one), last first so indexes stay valid.
  for (const r of sorted) {
    if (r.endIndex > r.startIndex) requests.push({ deleteContentRange: { range: { startIndex: r.startIndex, endIndex: r.endIndex } } });
  }
  const start = target.startIndex;
  requests.push({ insertText: { location: { index: start }, text } });
  requests.push({
    updateTextStyle: { range: textRange(start, text.length), textStyle: { bold: false, italic: false }, fields: 'bold,italic,foregroundColor,fontSize' },
  });
  let at = start;
  for (const line of text.split('\n')) {
    if (NOTE_HEADINGS.test(line.trim())) {
      requests.push({ updateTextStyle: { range: textRange(at, line.length), textStyle: { bold: true }, fields: 'bold' } });
    }
    at += line.length + 1;
  }
  requests.push({ createNamedRange: { name: NOTES_RANGE, range: textRange(start, text.length) } });
  return requests;
}

export class GoogleApiError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'GoogleApiError';
    this.status = status;
    this.body = body;
  }
}

export class GoogleDocsClient {
  /**
   * @param {{getToken:(opts?:{force?:boolean})=>Promise<string>, docsBase?:string, driveBase?:string}} o
   */
  /**
   * @param {{getToken:(opts?:{force?:boolean})=>Promise<string>, docsBase?:string, driveBase?:string,
   *   grant?:(documentId:string)=>Promise<boolean>}} o
   *   grant: with the drive.file scope, a doc the app neither made nor was handed
   *   is "not found" (or forbidden) until the person hands it over in Google's
   *   file picker. Called once per doc the first time that happens (never for a
   *   doc this client has already opened); true: try the request again.
   */
  constructor({ getToken, docsBase = DOCS_BASE, driveBase = DRIVE_BASE, grant = null }) {
    this.getToken = getToken;
    this.docsBase = docsBase.replace(/\/+$/, '');
    this.driveBase = driveBase.replace(/\/+$/, '');
    this.grant = typeof grant === 'function' ? grant : null;
    this.opened = new Set(); // docs a request has succeeded on: a 403 there is about the person's role, not the grant
  }

  /** The doc a Docs or Drive API URL is about, or ''. */
  docOf(url) {
    const m = String(url).match(/\/(?:v1\/documents|drive\/v3\/files)\/([^/:?]+)/);
    try { return m ? decodeURIComponent(m[1]) : ''; } catch { return ''; }
  }

  async request(method, url, body, { retried = false, keepalive = false, granted = false } = {}) {
    const token = await this.getToken({ force: retried });
    this.lastToken = token; // for sendNow
    const json = body ? JSON.stringify(body) : undefined;
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: json,
      // The browser finishes a keepalive request even if the page closes; it takes up to 64 KB.
      ...(keepalive && (json?.length || 0) < 60000 ? { keepalive: true } : {}),
    });
    if (res.status === 401 && !retried) return this.request(method, url, body, { retried: true, keepalive, granted });
    const doc = this.docOf(url);
    if ((res.status === 403 || res.status === 404) && this.grant && !granted && doc && !this.opened.has(doc) && !keepalive) {
      let ok = false;
      try { ok = await this.grant(doc); } catch { ok = false; }
      if (ok) return this.request(method, url, body, { retried, keepalive, granted: true });
    }
    if (res.ok && doc) this.opened.add(doc);
    const raw = await res.text();
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const msg = data?.error?.message || raw.slice(0, 200) || `HTTP ${res.status}`;
      throw new GoogleApiError(res.status, msg, data);
    }
    return data;
  }

  docUrl(id) {
    return `${this.docsBase}/v1/documents/${encodeURIComponent(id)}`;
  }

  async batchUpdate(documentId, requests, revisionId, { keepalive = false } = {}) {
    const body = { requests };
    if (revisionId) body.writeControl = { targetRevisionId: revisionId };
    return this.request('POST', `${this.docUrl(documentId)}:batchUpdate`, body, { keepalive });
  }

  /**
   * A last batchUpdate while the page closes: sent at once, with the token the
   * client last used, as a keepalive request the browser finishes after the
   * page is gone. Nobody hears how it went. Returns whether it was sent.
   */
  sendNow(documentId, requests, revisionId) {
    if (!this.lastToken || !requests?.length) return false;
    const body = { requests };
    if (revisionId) body.writeControl = { targetRevisionId: revisionId };
    const json = JSON.stringify(body);
    if (json.length >= 60000) return false;
    try {
      fetch(`${this.docUrl(documentId)}:batchUpdate`, {
        method: 'POST',
        keepalive: true,
        headers: { Authorization: `Bearer ${this.lastToken}`, 'Content-Type': 'application/json' },
        body: json,
      }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  /** documents.get with query parameters (a fields mask, tabs, comments modes). */
  async getDoc(documentId, params = {}) {
    const q = new URLSearchParams(params).toString();
    return this.request('GET', `${this.docUrl(documentId)}${q ? `?${q}` : ''}`);
  }

  /** An empty doc. Returns { documentId, title }. */
  async createDoc(title) {
    const doc = await this.request('POST', `${this.docsBase}/v1/documents`, { title });
    return { documentId: doc.documentId, title: doc.title || title };
  }

  /** Create the call doc from the template. Returns { documentId, title }. */
  async createCallDoc({ title, subtitle }) {
    const doc = await this.request('POST', `${this.docsBase}/v1/documents`, { title });
    await this.batchUpdate(doc.documentId, templateRequests({ title, subtitle }));
    return { documentId: doc.documentId, title: doc.title || title };
  }

  async getTitle(documentId) {
    const doc = await this.request('GET', `${this.docUrl(documentId)}?fields=documentId,title`);
    return doc.title;
  }

  async appendLines(documentId, lines) {
    if (!lines.length) return;
    const doc = await this.request('GET', `${this.docUrl(documentId)}?fields=revisionId,body.content(endIndex)`);
    const content = doc.body?.content || [];
    const endIndex = content.length ? content[content.length - 1].endIndex : 2;
    await this.batchUpdate(documentId, appendRequests(endIndex, lines), doc.revisionId);
  }

  /** Replace the AI notes block. Returns false if someone removed it. */
  async replaceNotes(documentId, notes) {
    const doc = await this.request('GET', `${this.docUrl(documentId)}?fields=revisionId,namedRanges`);
    const ranges = (doc.namedRanges?.[NOTES_RANGE]?.namedRanges || [])
      .flatMap((n) => n.ranges || [])
      .filter((r) => !r.segmentId && !r.tabId && Number.isInteger(r.startIndex));
    const requests = replaceNotesRequests(ranges, notes);
    if (!requests) return false;
    await this.batchUpdate(documentId, requests, doc.revisionId);
    return true;
  }

  permissionsUrl(documentId) {
    return `${this.driveBase}/drive/v3/files/${encodeURIComponent(documentId)}/permissions`;
  }

  /** Share with one person. role: writer | commenter | reader. */
  async share(documentId, { email, role = 'writer', notify = true, message = '' }) {
    if (!ROLES[role]) throw new Error(`Unknown role ${role}`);
    const q = new URLSearchParams({ sendNotificationEmail: String(Boolean(notify)), fields: 'id,emailAddress,role,type,displayName' });
    if (notify && message) q.set('emailMessage', message.slice(0, 1000));
    return this.request('POST', `${this.permissionsUrl(documentId)}?${q}`, { type: 'user', role, emailAddress: email });
  }

  async listShares(documentId) {
    const q = new URLSearchParams({ fields: 'permissions(id,emailAddress,domain,role,type,displayName)' });
    const r = await this.request('GET', `${this.permissionsUrl(documentId)}?${q}`);
    return r?.permissions || [];
  }

  async unshare(documentId, permissionId) {
    await this.request('DELETE', `${this.permissionsUrl(documentId)}/${encodeURIComponent(permissionId)}`);
  }

  /** Give a file the same kind of access another file has (no email is sent). */
  async addPermission(documentId, { type, role, emailAddress, domain }) {
    const q = new URLSearchParams({ fields: 'id,emailAddress,domain,role,type' });
    if (type === 'user' || type === 'group') q.set('sendNotificationEmail', 'false');
    const body = { type, role };
    if (emailAddress) body.emailAddress = emailAddress;
    if (domain) body.domain = domain;
    return this.request('POST', `${this.permissionsUrl(documentId)}?${q}`, body);
  }

  async updatePermission(documentId, permissionId, role) {
    const q = new URLSearchParams({ fields: 'id,role' });
    return this.request('PATCH', `${this.permissionsUrl(documentId)}/${encodeURIComponent(permissionId)}?${q}`, { role });
  }
}
