// Minimal stand-in for the Anthropic Messages API streaming endpoint.
// Records each request and streams back a scripted reply as SSE.

export function sse(res, events, { delayMs = 5 } = {}) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    'access-control-allow-origin': '*',
  });
  let i = 0;
  const next = () => {
    if (i >= events.length) return res.end();
    const e = events[i++];
    res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    setTimeout(next, delayMs);
  };
  next();
}

export function messageEvents({ model, text, stopReason = 'end_turn', chunk = 6, thinking = false }) {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_mock', type: 'message', role: 'assistant', model, content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 900, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
  ];
  let index = 0;
  if (thinking) {
    events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
    events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig' } });
    events.push({ type: 'content_block_stop', index });
    index += 1;
  }
  if (text) {
    events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    for (let p = 0; p < text.length; p += chunk) {
      events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: text.slice(p, p + chunk) } });
    }
    events.push({ type: 'content_block_stop', index });
  }
  events.push({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 42 } });
  events.push({ type: 'message_stop' });
  return events;
}

/** Deterministic "politeness" for tests: known lines get canned rewrites. */
export const CANNED = new Map([
  [
    "Are you guys completely incompetent? I told you three times the invoice was wrong. Fix it by Friday or I'm calling my lawyer.",
    "[8] I've mentioned three times now that the invoice is wrong, and I'm really frustrated. Please fix it by Friday; otherwise I'll have to involve my lawyer.",
  ],
  [
    "This is the worst work I've ever seen, so redo the whole deck by tomorrow morning.",
    "[7] I'm not happy with this version. Please redo the whole deck by tomorrow morning.",
  ],
]);

export function utteranceFrom(body) {
  const content = body?.messages?.[0]?.content;
  const text = typeof content === 'string' ? content : '';
  const m = text.match(/<utterance[^>]*>\n([\s\S]*?)\n<\/utterance>/);
  return m ? m[1] : text;
}

export function cannedReply(utterance) {
  return CANNED.get(utterance) || `[2] (polite) ${utterance}`;
}
