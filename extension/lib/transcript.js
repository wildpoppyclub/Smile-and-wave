// Plain-text export of a session: what was said, and how it was re-voiced.

function pad(n) {
  return String(n).padStart(2, '0');
}

function clock(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * @param {Array<{at:number, speakerLabel:string, original:string, polite:string, heat:number|null, temperature?:number, self?:boolean}>} entries
 * @param {{host?:string, startedAt?:number}} meta
 */
export function formatTranscript(entries, { host = '', startedAt = Date.now() } = {}) {
  const lines = [
    'Smile & Wave transcript',
    `Call: ${host || 'unknown tab'}`,
    `Started: ${new Date(startedAt).toLocaleString()}`,
    '',
    'Each entry shows what you heard (polite) and what was actually said (original).',
    'Heat is a 0-10 rating of how hostile the original was.',
    '',
  ];
  for (const e of entries) {
    if (e.self) {
      // Your own microphone: written as said.
      lines.push(`[${clock(e.at)}] ${e.speakerLabel}`, `  Said:     ${e.original}`, '');
      continue;
    }
    const heat = Number.isFinite(e.heat) ? ` · heat ${e.heat}/10` : '';
    lines.push(`[${clock(e.at)}] ${e.speakerLabel}${heat}`);
    lines.push(`  Heard:    ${e.polite || '(nothing)'}`);
    lines.push(`  Original: ${e.original}`);
    lines.push('');
  }
  if (!entries.length) lines.push('(No speech was captured.)');
  return lines.join('\n');
}

export function transcriptFilename(host, startedAt = Date.now()) {
  const d = new Date(startedAt);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const safeHost = String(host || 'call').replace(/[^a-z0-9.-]+/gi, '-').slice(0, 40);
  return `smile-and-wave_${safeHost}_${stamp}.txt`;
}
