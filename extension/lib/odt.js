// Builds an OpenDocument Text file (.odt, LibreOffice's native format) of the
// call: AI notes, then the transcript. Pure JavaScript, no dependencies: an
// .odt is a zip (stored, uncompressed here) of a few XML files.

const ODT_MIME = 'application/vnd.oasis.opendocument.text';

// ---------------------------------------------------------------------------
// Minimal zip writer (store only)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/** @param {Array<{name:string, data:Uint8Array}>} files */
export function zipStore(files, when = new Date()) {
  const enc = new TextEncoder();
  const { time, date } = dosDateTime(when);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, f.data.length, true);
    lv.setUint32(22, f.data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, f.data.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);

    locals.push(local, f.data);
    centrals.push(central);
    offset += local.length + f.data.length;
  }
  const cdSize = centrals.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + cdSize + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// ODF content

export function xmlEscape(s) {
  return String(s ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
].join(' ');

function pad(n) {
  return String(n).padStart(2, '0');
}

const HEADINGS = /^(Summary|Decisions|Action items|Open questions|Mood)$/;

/**
 * @param {{title:string, subtitle?:string, notes?:string, entries:Array<{at:number, speakerLabel:string, polite:string, original?:string}>, includeOriginals?:boolean}} o
 */
export function odtContentXml({ title, subtitle = '', notes = '', entries = [], includeOriginals = false }) {
  const p = (text, style) => `<text:p${style ? ` text:style-name="${style}"` : ''}>${text}</text:p>`;
  const parts = [];
  parts.push(`<text:p text:style-name="Title">${xmlEscape(title)}</text:p>`);
  if (subtitle) parts.push(p(xmlEscape(subtitle), 'P_hint'));
  parts.push('<text:h text:style-name="Heading_20_2" text:outline-level="2">AI notes</text:h>');
  const noteLines = String(notes || '').trim().split('\n');
  if (!notes.trim()) parts.push(p('No notes were generated for this call.', 'P_hint'));
  else {
    for (const line of noteLines) {
      parts.push(HEADINGS.test(line.trim()) ? p(`<text:span text:style-name="T_bold">${xmlEscape(line)}</text:span>`) : p(xmlEscape(line)));
    }
  }
  parts.push('<text:h text:style-name="Heading_20_2" text:outline-level="2">Transcript</text:h>');
  if (!entries.length) parts.push(p('No speech was captured.', 'P_hint'));
  for (const e of entries) {
    const d = new Date(e.at);
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    parts.push(
      p(
        `<text:span text:style-name="T_gray">${time}</text:span><text:tab/><text:span text:style-name="T_bold">${xmlEscape(e.speakerLabel)}</text:span><text:tab/>${xmlEscape(e.polite)}`,
      ),
    );
    if (includeOriginals && e.original && e.original !== e.polite) parts.push(p(`Original: ${xmlEscape(e.original)}`, 'P_orig'));
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content ${NS} office:version="1.3">
<office:automatic-styles>
<style:style style:name="P_hint" style:family="paragraph"><style:text-properties fo:font-style="italic" fo:color="#6b7878" fo:font-size="9pt"/></style:style>
<style:style style:name="P_orig" style:family="paragraph"><style:paragraph-properties fo:margin-left="0.5in"/><style:text-properties fo:font-style="italic" fo:color="#6b7878" fo:font-size="9pt"/></style:style>
<style:style style:name="T_bold" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
<style:style style:name="T_gray" style:family="text"><style:text-properties fo:color="#6b7878"/></style:style>
</office:automatic-styles>
<office:body><office:text>
${parts.join('\n')}
</office:text></office:body>
</office:document-content>`;
}

function stylesXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles ${NS} office:version="1.3">
<office:styles>
<style:default-style style:family="paragraph"><style:paragraph-properties fo:margin-bottom="0.06in"/><style:text-properties fo:font-size="11pt"/></style:default-style>
<style:style style:name="Standard" style:family="paragraph"/>
<style:style style:name="Title" style:family="paragraph"><style:paragraph-properties fo:margin-bottom="0.08in"/><style:text-properties fo:font-size="22pt" fo:font-weight="bold"/></style:style>
<style:style style:name="Heading_20_2" style:display-name="Heading 2" style:family="paragraph" style:default-outline-level="2"><style:paragraph-properties fo:margin-top="0.2in" fo:margin-bottom="0.08in"/><style:text-properties fo:font-size="14pt" fo:font-weight="bold"/></style:style>
</office:styles>
</office:document-styles>`;
}

function metaXml(title, when) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-meta ${NS} office:version="1.3">
<office:meta><dc:title>${xmlEscape(title)}</dc:title><meta:generator>Smile &amp; Wave</meta:generator><meta:creation-date>${when.toISOString().replace(/\.\d+Z$/, '')}</meta:creation-date></office:meta>
</office:document-meta>`;
}

const MANIFEST = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">
<manifest:file-entry manifest:full-path="/" manifest:version="1.3" manifest:media-type="${ODT_MIME}"/>
<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>
<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`;

/** @returns {Uint8Array} the .odt file */
export function buildOdt(o, when = new Date()) {
  const enc = new TextEncoder();
  return zipStore(
    [
      { name: 'mimetype', data: enc.encode(ODT_MIME) }, // must be first and uncompressed
      { name: 'content.xml', data: enc.encode(odtContentXml(o)) },
      { name: 'styles.xml', data: enc.encode(stylesXml()) },
      { name: 'meta.xml', data: enc.encode(metaXml(o.title, when)) },
      { name: 'META-INF/manifest.xml', data: enc.encode(MANIFEST) },
    ],
    when,
  );
}

export function odtFilename(host, startedAt = Date.now()) {
  const d = new Date(startedAt);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `smile-and-wave_${String(host || 'call').replace(/[^a-z0-9.-]+/gi, '-').slice(0, 40)}_${stamp}.odt`;
}
