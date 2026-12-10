// Keeps the "AI notes" block of the live doc up to date with Claude:
// a short summary, decisions, action items, open questions and the mood.
//
// The system prompt is cached, so it depends only on settings (your name); what
// differs per call (who uses Smile & Wave) goes in the user turn (contextBlock).

import { Anthropic } from '../vendor/anthropic-sdk.mjs';
import { contextBlock } from './enterprise-mapper.js';
import { buildRequest } from './rewriter.js';

const MAX_TRANSCRIPT_CHARS = 24000;

export function buildNotesSystemPrompt({ myName = '' } = {}) {
  const me = myName.trim();
  return `You keep the shared notes for a live work call, in a document the people on the call edit together. You get the notes so far and the transcript so far, and you return the updated notes.

Rules:
- Report substance only: requests, facts, numbers, amounts, dates, names, decisions, commitments, deadlines, and any consequences or threats (escalation, cancelling, legal action), stated plainly and calmly.
- Never repeat insults, swearing or sarcasm. Describe frustration neutrally if it matters ("frustrated about the invoice").
- Only include what was actually said. Do not invent owners, dates or decisions; leave them out if unknown.
- Keep it short: the summary is 2 to 4 sentences, bullets are one line each.
- Keep earlier points unless the conversation changed them.
- The transcript comes from speech recognition, which mishears names. When the user turn has <org_domains>, it lists the email domains of the organizations whose people use Smile & Wave, the app that keeps these notes. A name in the transcript that sounds like one of those organizations is that organization, misheard: write it the way its domain spells it, in the notes so far too. For example, with peakharbour.com, "Peek Harbor" and "Apeak Harbour" are both "Peak Harbour".${me ? `\n- ${me} is the person keeping these notes; lines labelled "${me}" are their own words.` : ''}

Reply with the notes only, in exactly this plain-text format (no markdown, no extra headings):
Summary
<2 to 4 sentences>

Decisions
• <decision>

Action items
• <who>: <what> (<when, if said>)

Open questions
• <question>

Mood
<one short line on how the other side seems and whether it is improving>

Write "• None yet" under any heading with nothing to report.`;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** The user turn: who uses Smile & Wave when the caller knows (contextBlock), the notes so far and the transcript. */
export function buildNotesUserMessage({ previousNotes = '', lines = [], context = null }) {
  let body = lines
    .map((l) => {
      const d = new Date(l.at);
      return `[${pad(d.getHours())}:${pad(d.getMinutes())}] ${String(l.speaker).replace(/[<>]/g, '')}: ${String(l.text).replace(/[<>]/g, '')}`;
    })
    .join('\n');
  let note = '';
  if (body.length > MAX_TRANSCRIPT_CHARS) {
    body = body.slice(body.length - MAX_TRANSCRIPT_CHARS);
    body = body.slice(body.indexOf('\n') + 1);
    note = 'The start of the call is cut off below; rely on the current notes for it.\n';
  }
  return `${contextBlock(context)}<current_notes>
${previousNotes.trim() || '(none yet)'}
</current_notes>

<transcript>
${note}${body}
</transcript>

Update the notes so they cover the whole call so far.`;
}

/** Light clean-up of the model's reply: strip markdown symbols and stray tags. */
export function cleanNotes(text) {
  return String(text || '')
    .replace(/<\/?[a-z_]+>/gi, '')
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export class NotesComposer {
  /**
   * `context`: { orgDomains } of the people using Smile & Wave, for spelling names
   * (see contextBlock in enterprise-mapper.js). Read at every compose, so it can be
   * replaced during the call. None by default: the requests are as they were.
   */
  constructor({ apiKey, baseURL, model, myName = '', timeoutMs = 30000, context = null }) {
    this.model = model;
    this.system = buildNotesSystemPrompt({ myName });
    this.context = context;
    this.client = new Anthropic({ apiKey, baseURL: baseURL || undefined, dangerouslyAllowBrowser: true, maxRetries: 1, timeout: timeoutMs });
  }

  /** @returns {Promise<{text:string, refusal:boolean}>} */
  async compose({ previousNotes, lines, signal }) {
    const { params, useBeta } = buildRequest({
      model: this.model,
      systemPrompt: this.system,
      userContent: buildNotesUserMessage({ previousNotes, lines, context: this.context }),
    });
    const res = useBeta
      ? await this.client.beta.messages.create(params, { signal })
      : await this.client.messages.create(params, { signal });
    if (res.stop_reason === 'refusal') return { text: '', refusal: true };
    const text = (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    return { text: cleanNotes(text), refusal: false };
  }
}
