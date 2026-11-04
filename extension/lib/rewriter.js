// Streams a polite rewrite of one utterance from Claude, using the official
// Anthropic SDK (bundled into vendor/ by `npm run vendor`).
//
// The SDK refuses to run in a browser unless `dangerouslyAllowBrowser` is set,
// because a key in a public web page can be stolen. Here the key is the user's
// own, typed into this extension's settings and kept in chrome.storage.local;
// it is only used from extension pages (never injected into websites).

import { Anthropic } from '../vendor/anthropic-sdk.mjs';
import { MODEL_PROFILES } from './constants.js';
import { buildUserMessage } from './prompt.js';
import { RewriteParser } from './rewrite-parser.js';

export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Request parameters for one rewrite. Exported for tests. */
export function buildRequest({ model, systemPrompt, userContent }) {
  const profile = MODEL_PROFILES[model] || { effort: 'low', thinking: null, fallbacks: false };
  const params = {
    model,
    // Room for a short reply plus any (low-effort) thinking, which also counts here.
    max_tokens: 4096,
    system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: userContent }],
    output_config: { effort: profile.effort },
  };
  if (profile.thinking) params.thinking = profile.thinking;
  if (profile.fallbacks) {
    // Opt in to server-side retries when a safety classifier declines a request.
    params.betas = [FALLBACK_BETA];
    params.fallbacks = 'default';
  }
  return { params, useBeta: Boolean(profile.fallbacks) };
}

/** Map SDK errors to a short reason the UI can act on. */
export function classifyError(err) {
  if (err instanceof Anthropic.APIUserAbortError || err?.name === 'AbortError') return { kind: 'aborted', fatal: false };
  if (err instanceof Anthropic.AuthenticationError) return { kind: 'auth', fatal: true, message: 'Claude rejected the API key.' };
  if (err instanceof Anthropic.PermissionDeniedError) return { kind: 'permission', fatal: true, message: 'This Claude API key is not allowed to use that model.' };
  if (err instanceof Anthropic.NotFoundError) return { kind: 'not-found', fatal: true, message: 'Claude model not found for this API key. Pick another model in Settings.' };
  if (err instanceof Anthropic.RateLimitError) return { kind: 'rate-limit', fatal: false, message: 'Claude rate limit reached; using basic softening for now.' };
  if (err instanceof Anthropic.BadRequestError) return { kind: 'bad-request', fatal: false, message: `Claude request rejected: ${err.message}` };
  if (err instanceof Anthropic.InternalServerError) return { kind: 'server', fatal: false, message: 'Claude is temporarily unavailable; using basic softening.' };
  if (err instanceof Anthropic.APIConnectionError) return { kind: 'network', fatal: false, message: 'Could not reach Claude; using basic softening.' };
  if (err instanceof Anthropic.APIError) return { kind: 'api', fatal: false, message: `Claude error ${err.status ?? ''}: ${err.message}` };
  return { kind: 'unknown', fatal: false, message: String(err?.message || err) };
}

export class Rewriter {
  constructor({ apiKey, baseURL, model, systemPrompt, timeoutMs = 15000 }) {
    this.model = model;
    this.systemPrompt = systemPrompt;
    this.timeoutMs = timeoutMs;
    this.client = new Anthropic({
      apiKey,
      baseURL: baseURL || undefined,
      dangerouslyAllowBrowser: true,
      maxRetries: 1, // real time: one quick retry, then fall back locally
      timeout: timeoutMs,
    });
  }

  /**
   * Rewrite one utterance, streaming.
   * @returns {Promise<{text:string, heat:number|null, model:string, refusal:boolean, firstTokenMs:number|null, totalMs:number}>}
   */
  async rewrite({ text, speakerLabel, context, delivery, signal, onHeat, onText }) {
    const t0 = performance.now();
    let firstTokenMs = null;
    const parser = new RewriteParser({
      onHeat,
      onText: (delta, snapshot) => {
        if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - t0);
        onText?.(delta, snapshot);
      },
    });
    const userContent = buildUserMessage({ text, speakerLabel, context, delivery });
    const { params, useBeta } = buildRequest({ model: this.model, systemPrompt: this.systemPrompt, userContent });
    const stream = useBeta
      ? this.client.beta.messages.stream(params, { signal })
      : this.client.messages.stream(params, { signal });
    stream.on('text', (delta) => parser.push(delta));
    const final = await stream.finalMessage();
    const totalMs = Math.round(performance.now() - t0);
    const result = parser.end();
    if (final.stop_reason === 'refusal') {
      // The whole chain declined; partial output must not be treated as complete.
      return { text: '', heat: result.heat, model: final.model, refusal: true, firstTokenMs, totalMs };
    }
    return { text: result.text, heat: result.heat, model: final.model, refusal: false, firstTokenMs, totalMs };
  }

  /** Opens the TLS/HTTP2 connection early so the first rewrite is faster. Free endpoint. */
  async warmUp() {
    try {
      await this.client.models.retrieve(this.model);
    } catch {
      /* best effort */
    }
  }
}
