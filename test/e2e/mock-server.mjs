// HTTPS + WebSocket server that impersonates every service the extension
// talks to, so the real, unmodified extension can be driven end to end.
// Chromium is pointed at it with --host-resolver-rules.
//
//   meet.google.com     -> a fake meeting page that plays speech-like audio
//   api.deepgram.com    -> /v1/listen (WebSocket STT), /v1/speak (TTS), /v1/projects
//   api.anthropic.com   -> /v1/messages (streaming), /v1/models/:id
//   api.elevenlabs.io   -> /v1/voices, /v1/text-to-speech/:voice/stream

import https from 'node:https';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { cannedReply, messageEvents, sse, utteranceFrom } from '../mocks/anthropic-mock.mjs';
import crypto from 'node:crypto';
import { MockDoc } from '../mocks/gdocs-model.mjs';

const require = createRequire(import.meta.url);
const { WebSocketServer } = require('ws');

export const KEYS = {
  deepgram: 'test-deepgram-key',
  anthropic: 'sk-ant-test-key',
  elevenlabs: 'test-eleven-key',
};

export const U1 = "Are you guys completely incompetent? I told you three times the invoice was wrong. Fix it by Friday or I'm calling my lawyer.";
export const U2 = 'Yeah, okay.';
// Deepgram's final segments can end mid-sentence: these two make one line.
export const U3a = "This is the worst work I've ever seen, so redo";
export const U3b = 'the whole deck by tomorrow morning.';

function results({ text, start, end, isFinal, speechFinal, speaker = 0 }) {
  const words = text.split(/\s+/);
  const step = (end - start) / words.length;
  return {
    type: 'Results',
    channel_index: [0, 1],
    duration: +(end - start).toFixed(3),
    start,
    is_final: isFinal,
    speech_final: speechFinal,
    from_finalize: false,
    channel: {
      alternatives: [
        {
          transcript: text,
          confidence: 0.97,
          words: words.map((w, i) => ({
            word: w.toLowerCase().replace(/[^a-z0-9']/g, ''),
            punctuated_word: w,
            start: +(start + i * step).toFixed(3),
            end: +(start + (i + 1) * step).toFixed(3),
            confidence: 0.97,
            speaker,
          })),
        },
      ],
    },
    metadata: { request_id: 'mock', model_info: { name: 'nova-3' } },
  };
}

/** What the fake Deepgram "hears", keyed by seconds of audio received. */
export const LISTEN_SCRIPT = [
  { at: 0.8, msg: results({ text: 'Are you guys completely', start: 0.2, end: 1.0, isFinal: false, speechFinal: false }) },
  { at: 1.6, msg: results({ text: U1, start: 0.2, end: 2.4, isFinal: true, speechFinal: true }) },
  { at: 2.0, msg: { type: 'UtteranceEnd', channel: [0, 1], last_word_end: 2.4 } },
  { at: 2.9, msg: results({ text: U2, start: 2.45, end: 2.85, isFinal: true, speechFinal: true, speaker: 1 }) },
  { at: 3.6, msg: results({ text: U3a, start: 3.0, end: 3.5, isFinal: true, speechFinal: false }) },
  { at: 4.4, msg: results({ text: U3b, start: 3.6, end: 4.3, isFinal: true, speechFinal: true }) },
];

function tonePcm(seconds, rate = 24000, freq = 220) {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / 600, (n - i) / 600);
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 9000 * env), i * 2);
  }
  return buf;
}

function streamPcm(res, buf) {
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'access-control-allow-origin': '*' });
  const parts = 3;
  const size = Math.ceil(buf.length / parts);
  let i = 0;
  const next = () => {
    if (i >= parts) return res.end();
    res.write(buf.subarray(i * size, (i + 1) * size));
    i += 1;
    setTimeout(next, 25);
  };
  next();
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw));
  });
}

function notesFor(body) {
  const transcript = (body.messages?.[0]?.content || '').match(/<transcript>\n([\s\S]*?)\n<\/transcript>/)?.[1] || '';
  const count = transcript.split('\n').filter((l) => /^\[\d\d:\d\d\]/.test(l)).length;
  return `Summary
The client says the invoice is still wrong after three reminders and wants it fixed by Friday (${count} lines so far).

Decisions
• None yet

Action items
• Fix the invoice (Friday)

Open questions
• None yet

Mood
Frustrated; mentioned involving a lawyer.`;
}

// A canned enterprise map update, in full (the keys of MAP_REPLY_SHAPE in extension/lib/enterprise-mapper.js).
export function mapUpdateFor(body) {
  const fresh = (body.messages?.[0]?.content || '').match(/<new_lines>\n([\s\S]*?)\n<\/new_lines>/)?.[1] || '';
  const count = fresh.split('\n').filter((l) => /^\[\d\d:\d\d\]/.test(l)).length;
  const none = { concern_level: 'none', concern_note: '' };
  return {
    enterprises: [{ id: 'ent-client', name: 'The client', description: 'The company disputing the invoice' }],
    org_units: [
      { id: 'org-billing', name: 'Billing', enterprise: 'ent-client', kind: 'team', parent: '', description: 'Raises and corrects invoices', status: 'stated' },
      { id: 'org-customer', name: 'Customer', enterprise: 'ent-client', kind: 'customer', parent: '', description: '', status: 'stated' },
      { id: 'org-legal', name: 'Legal counsel', enterprise: 'ent-client', kind: 'other_external', parent: '', description: '', status: 'stated' },
    ],
    relationships: [{ from: 'org-billing', to: 'org-customer', kind: 'serves', label: 'sends invoices' }],
    capabilities: [
      { id: 'cap-financial-management', name: 'Financial Management', enterprise: 'ent-client', level: 1, parent: '', tier: 'supporting', description: '', org_units: [], ...none, status: 'inferred' },
      { id: 'cap-invoicing', name: 'Invoicing', enterprise: 'ent-client', level: 2, parent: 'cap-financial-management', tier: 'supporting', description: 'Producing correct invoices', org_units: ['org-billing'], concern_level: 'high', concern_note: 'Invoice still wrong after three reminders', status: 'stated' },
    ],
    value_streams: [{
      id: 'vs-bill-customer', name: 'Bill Customer', enterprise: 'ent-client', trigger: 'Work is delivered', trigger_stakeholder: 'org-customer',
      value_proposition: 'The customer pays a correct invoice', status: 'inferred',
      stages: [
        { id: 'stg-raise-invoice', name: 'Raise Invoice', description: '', entrance: 'Work delivered', exit: 'Invoice sent', value_item: 'Invoice', stakeholders: ['org-billing'], capabilities: ['cap-invoicing'], concern_level: 'high', concern_note: 'Errors', status: 'stated' },
        { id: 'stg-correct-invoice', name: 'Correct Invoice', description: '', entrance: 'Error reported', exit: 'Corrected invoice sent', value_item: 'Correct invoice', stakeholders: ['org-billing', 'org-customer'], capabilities: ['cap-invoicing'], ...none, status: 'stated' },
        { id: 'stg-collect-payment', name: 'Collect Payment', description: '', entrance: '', exit: '', value_item: '', stakeholders: [], capabilities: [], ...none, status: 'inferred' },
      ],
    }],
    remove: [],
    boundary: {
      scope: `Fixing a disputed invoice before Friday (${count} new lines).`, enterprises: ['ent-client'], inside: ['vs-bill-customer'],
      outside: [{ id: 'org-legal', name: 'Legal counsel', reason: 'Only a threat so far' }], depth: 'level_2', horizon: 'current',
    },
    questions: ['Who signs off a corrected invoice?'],
  };
}

// The reply as Claude is asked to send it: only what it has (no empty fields,
// no "stated", which is the default, no concern of none without a reason).
export function compactReply(v) {
  if (Array.isArray(v)) return v.map(compactReply);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === '' || (Array.isArray(x) && !x.length)) continue;
    if (k === 'status' && x === 'stated') continue;
    if (k === 'concern_level' && x === 'none' && !v.concern_note) continue;
    out[k] = compactReply(x);
  }
  return out;
}

export async function startMockServer({ cert, key, fixturesDir, port = 0 }) {
  const log = { anthropic: [], notes: [], map: [], models: 0, speak: [], eleven: [], listen: [], projects: [], pages: 0, auth: [], docsCalls: [] };
  // Fake Google: one token per sign-in, mapped to whichever email the test chose next.
  // The desktop app signs in with a code (PKCE) and gets a refresh token: codes, refresh and tokenCalls.
  // refuseShare: address → the message Drive refuses to share a file with it with (as an
  // organisation that keeps its files in does).
  // onWrite: (doc, email) => void, called after each batchUpdate a doc took, so a test can follow
  // what a doc said over time (a doc the app rewrites in place, like the Google Meet pointer).
  const google = { nextEmail: 'sam@example.com', tokens: new Map(), docs: new Map(), redirectUri: null, codes: new Map(), refresh: new Map(), tokenCalls: [], revoked: [], refuseShare: new Map(), onWrite: null };
  const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');
  const googleUser = (req) => google.tokens.get(bearer(req)) || null;
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  async function route(req, res) {
    const host = (req.headers.host || '').split(':')[0];
    const url = new URL(req.url, `https://${host}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
        'access-control-max-age': '600',
      });
      return res.end();
    }

    if (host === 'meet.google.com') {
      if (url.pathname === '/fixtures/speech.wav') {
        res.writeHead(200, { 'content-type': 'audio/wav' });
        return res.end(readFileSync(path.join(fixturesDir, 'speech.wav')));
      }
      log.pages += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(path.join(fixturesDir, 'call.html')));
    }

    if (host === 'api.anthropic.com') {
      if (url.pathname.startsWith('/v1/models/')) {
        log.models += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: url.pathname.split('/').pop(), type: 'model', display_name: 'Mock', created_at: '2026-01-01T00:00:00Z' }));
      }
      if (url.pathname === '/v1/messages' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        if (/You keep a live business architecture sketch/.test(body.system?.[0]?.text || '')) {
          log.map.push({ headers: req.headers, body });
          return sse(res, messageEvents({ model: body.model, text: JSON.stringify(compactReply(mapUpdateFor(body))), chunk: 400 }), { delayMs: 2 });
        }
        if (/You keep the shared notes/.test(body.system?.[0]?.text || '')) {
          log.notes.push({ headers: req.headers, body });
          return json(res, 200, {
            id: 'msg_notes', type: 'message', role: 'assistant', model: body.model,
            content: [{ type: 'text', text: notesFor(body) }],
            stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 500, output_tokens: 80 },
          });
        }
        const utterance = utteranceFrom(body);
        log.anthropic.push({ url: req.url, headers: req.headers, body, utterance });
        return sse(res, messageEvents({ model: body.model, text: cannedReply(utterance), thinking: true }), { delayMs: 8 });
      }
    }

    if (host === 'api.deepgram.com') {
      const auth = req.headers.authorization || '';
      if (url.pathname === '/v1/projects') {
        log.projects.push(auth);
        const ok = auth === `Token ${KEYS.deepgram}`;
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(ok ? { projects: [] } : { err_code: 'INVALID_AUTH' }));
      }
      if (url.pathname === '/v1/speak' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        log.speak.push({ query: Object.fromEntries(url.searchParams), text: body.text, auth });
        return streamPcm(res, tonePcm(0.3));
      }
    }

    if (host === 'api.elevenlabs.io') {
      if (url.pathname === '/v1/voices') {
        log.elevenVoices = (log.elevenVoices || 0) + 1;
        if (req.headers['xi-api-key'] !== KEYS.elevenlabs) return json(res, 401, { detail: { status: 'invalid_api_key' } });
        return json(res, 200, {
          voices: [
            { voice_id: 'voice-hype', name: 'Blaze', labels: { description: 'energetic', use_case: 'advertisement' } },
            { voice_id: 'voice-calm', name: 'Clara', labels: { description: 'calm, soft', gender: 'female', use_case: 'narration' } },
            { voice_id: 'voice-news', name: 'Newsy', labels: { description: 'crisp', use_case: 'news' } },
          ],
        });
      }
      const m = url.pathname.match(/^\/v1\/text-to-speech\/([^/]+)\/stream$/);
      if (m && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        log.eleven.push({ voice: m[1], query: Object.fromEntries(url.searchParams), body, key: req.headers['xi-api-key'] });
        return streamPcm(res, tonePcm(0.3));
      }
    }

    // --- Google sign-in for the desktop app (code + PKCE, loopback redirect) ---
    if (host === 'accounts.google.com' && url.pathname === '/o/oauth2/v2/auth' && url.searchParams.get('response_type') === 'code') {
      const q = url.searchParams;
      log.auth.push(Object.fromEntries(q));
      const redirect = q.get('redirect_uri') || '';
      const scopes = (q.get('scope') || '').split(' ');
      if (!q.get('client_id') || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(redirect) || !scopes.includes('https://www.googleapis.com/auth/drive.file')) {
        res.writeHead(400, { 'content-type': 'text/plain' });
        return res.end('bad auth request');
      }
      const code = `4/mock-code-${google.codes.size + 1}`;
      google.codes.set(code, { email: google.nextEmail, challenge: q.get('code_challenge'), redirect, clientId: q.get('client_id'), scope: q.get('scope') });
      res.writeHead(302, { location: `${redirect}?${new URLSearchParams({ code, state: q.get('state') || '', scope: q.get('scope') })}` });
      return res.end();
    }
    if (host === 'oauth2.googleapis.com' && url.pathname === '/token') {
      const p = new URLSearchParams(await readBody(req));
      google.tokenCalls.push(Object.fromEntries(p));
      const issue = (email, scope, extra = {}) => {
        const token = `ya29.mock-${google.tokens.size + 1}`;
        google.tokens.set(token, email);
        return json(res, 200, { access_token: token, expires_in: 3599, token_type: 'Bearer', scope, ...extra });
      };
      if (!p.get('client_id') || !p.get('client_secret')) return json(res, 401, { error: 'invalid_client' });
      if (p.get('grant_type') === 'authorization_code') {
        const c = google.codes.get(p.get('code'));
        google.codes.delete(p.get('code'));
        const verified = c && crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url') === c.challenge;
        if (!c || !verified || c.redirect !== p.get('redirect_uri') || c.clientId !== p.get('client_id')) return json(res, 400, { error: 'invalid_grant' });
        const refresh = `1//mock-refresh-${google.refresh.size + 1}`;
        google.refresh.set(refresh, { email: c.email, scope: c.scope });
        const idToken = `e30.${Buffer.from(JSON.stringify({ email: c.email })).toString('base64url')}.sig`;
        return issue(c.email, c.scope, { refresh_token: refresh, id_token: idToken });
      }
      if (p.get('grant_type') === 'refresh_token') {
        const r = google.refresh.get(p.get('refresh_token'));
        return r ? issue(r.email, r.scope) : json(res, 400, { error: 'invalid_grant' });
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }

    // --- Google sign-in (implicit OAuth) ------------------------------------
    if (host === 'accounts.google.com' && url.pathname === '/o/oauth2/v2/auth') {
      const q = url.searchParams;
      log.auth.push(Object.fromEntries(q));
      const redirect = q.get('redirect_uri');
      const okScopes = ['https://www.googleapis.com/auth/documents', 'https://www.googleapis.com/auth/drive.file'].every((sc) => (q.get('scope') || '').split(' ').includes(sc));
      if (!q.get('client_id') || q.get('response_type') !== 'token' || !okScopes || !/^https:\/\/[a-p]{32}\.chromiumapp\.org\/$/.test(redirect || '')) {
        res.writeHead(400, { 'content-type': 'text/plain' });
        return res.end('bad auth request');
      }
      google.redirectUri = redirect;
      const token = `ya29.mock-${google.tokens.size + 1}`;
      google.tokens.set(token, google.nextEmail);
      const frag = new URLSearchParams({ access_token: token, token_type: 'Bearer', expires_in: '3599', scope: q.get('scope'), state: q.get('state') || '' });
      res.writeHead(302, { location: `${redirect}#${frag}` });
      return res.end();
    }
    if (host === 'oauth2.googleapis.com' && url.pathname === '/revoke') {
      const token = url.searchParams.get('token') || new URLSearchParams(await readBody(req)).get('token');
      google.revoked.push(token);
      google.tokens.delete(token);
      google.refresh.delete(token);
      return json(res, 200, {});
    }
    if (host === 'www.googleapis.com' && url.pathname === '/oauth2/v3/userinfo') {
      const email = googleUser(req);
      return email ? json(res, 200, { email, name: email.split('@')[0] }) : json(res, 401, { error: 'invalid_token' });
    }

    // --- Google Docs ---------------------------------------------------------
    if (host === 'docs.googleapis.com') {
      const email = googleUser(req);
      if (!email) return json(res, 401, { error: { code: 401, message: 'Request had invalid authentication credentials.' } });
      if (url.pathname === '/v1/documents' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        const doc = new MockDoc(body.title, email);
        google.docs.set(doc.documentId, doc);
        log.docsCalls.push({ op: 'create', email, id: doc.documentId });
        return json(res, 200, { documentId: doc.documentId, title: doc.title, revisionId: `rev${doc.revision}` });
      }
      const m = url.pathname.match(/^\/v1\/documents\/([^/:]+)(:batchUpdate)?$/);
      const doc = m && google.docs.get(decodeURIComponent(m[1]));
      const role = doc?.roleOf(email) || '';
      if (!doc || !role) return json(res, 404, { error: { code: 404, message: 'Requested entity was not found.' } });
      if (m[2] && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        // Editors write; people who may comment can add comments and replies only.
        const commentsOnly = body.requests.length > 0 && body.requests.every((r) => r.insertComment || r.addCommentReply);
        if (!(role === 'owner' || role === 'writer' || (commentsOnly && role === 'commenter'))) {
          return json(res, 403, { error: { code: 403, message: 'The caller does not have permission' } });
        }
        log.docsCalls.push({ op: 'batchUpdate', email, id: doc.documentId, n: body.requests.length, writeControl: body.writeControl || null, kinds: body.requests.map((r) => Object.keys(r)[0]) });
        let replies;
        try {
          replies = doc.apply(body.requests, { author: email, targetRevisionId: body.writeControl?.targetRevisionId || '', requiredRevisionId: body.writeControl?.requiredRevisionId || '' });
        } catch (e) {
          return json(res, 400, { error: { code: 400, message: String(e.message) } });
        }
        google.onWrite?.(doc, email);
        return json(res, 200, { documentId: doc.documentId, replies, writeControl: { requiredRevisionId: `rev${doc.revision}` } });
      }
      const q = url.searchParams;
      const mode = q.get('commentsViewMode');
      if (mode && !['COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS', 'COMMENTS_VIEW_MODE_INCLUDED'].includes(mode)) {
        return json(res, 400, { error: { code: 400, message: `Invalid value at 'comments_view_mode' (${mode})` } });
      }
      if (mode === 'COMMENTS_VIEW_MODE_INCLUDED' && q.get('suggestionsViewMode') !== 'SUGGESTIONS_INLINE') {
        return json(res, 400, { error: { code: 400, message: 'Comments can only be included with suggestionsViewMode SUGGESTIONS_INLINE.' } });
      }
      // As documented: refused to people who may not see comments or suggestions.
      if (doc.roleOf(email) === 'reader' && (mode === 'COMMENTS_VIEW_MODE_INCLUDED' || q.get('suggestionsViewMode') === 'SUGGESTIONS_INLINE')) {
        return json(res, 403, { error: { code: 403, message: 'The caller does not have permission to view comments.' } });
      }
      log.docsCalls.push({ op: 'get', email, id: doc.documentId, fields: q.get('fields') });
      return json(res, 200, doc.toJSON({ viewer: email, tabs: q.get('includeTabsContent') === 'true', comments: Boolean(mode) }));
    }

    // --- Google Drive sharing -----------------------------------------------
    if (host === 'www.googleapis.com' && url.pathname.startsWith('/drive/v3/files/')) {
      const email = googleUser(req);
      if (!email) return json(res, 401, { error: { code: 401, message: 'Invalid Credentials' } });
      const m = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)\/permissions(?:\/([^/]+))?$/);
      const doc = m && google.docs.get(decodeURIComponent(m[1]));
      const role = doc?.roleOf(email) || '';
      if (!doc || !role) return json(res, 404, { error: { code: 404, message: 'File not found.' } });
      const may = req.method === 'GET' ? ['owner', 'writer'].includes(role) : role === 'owner';
      if (!may) return json(res, 403, { error: { code: 403, message: 'The user does not have sufficient permissions for this file.' } });
      if (req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        const refused = body.emailAddress && google.refuseShare.get(String(body.emailAddress).toLowerCase());
        if (refused) {
          log.docsCalls.push({ op: 'share-refused', email, id: doc.documentId, to: body.emailAddress, role: body.role });
          return json(res, 403, { error: { code: 403, message: refused } });
        }
        google.permSeq = (google.permSeq || 0) + 1;
        const p = {
          id: `perm-${google.permSeq}`, type: body.type, role: body.role,
          ...(body.emailAddress ? { emailAddress: body.emailAddress } : {}), ...(body.domain ? { domain: body.domain } : {}),
          notified: url.searchParams.get('sendNotificationEmail') === 'true', message: url.searchParams.get('emailMessage') || '',
        };
        doc.permissions.push(p);
        // sendNotificationEmail as the request had it: null when it was left out, and Drive then sends an email.
        log.docsCalls.push({ op: 'share', email, id: doc.documentId, to: p.emailAddress || p.domain || p.type, role: p.role, notified: p.notified, sendNotificationEmail: url.searchParams.get('sendNotificationEmail') });
        return json(res, 200, p);
      }
      const perm = m[2] && doc.permissions.find((p) => p.id === decodeURIComponent(m[2]));
      if (req.method === 'PATCH' && perm) {
        const body = JSON.parse(await readBody(req));
        if (perm.role === 'owner') return json(res, 403, { error: { code: 403, message: 'The owner keeps the owner role.' } });
        perm.role = body.role;
        return json(res, 200, { id: perm.id, role: perm.role });
      }
      if (req.method === 'DELETE' && perm) {
        if (perm.role === 'owner') return json(res, 403, { error: { code: 403, message: 'The owner of a file cannot be removed.' } });
        doc.permissions = doc.permissions.filter((p) => p !== perm);
        res.writeHead(204);
        return res.end();
      }
      if (req.method !== 'GET') return json(res, 404, { error: { code: 404, message: 'Permission not found.' } });
      return json(res, 200, { permissions: doc.permissions });
    }
    if (host === 'docs.google.com') {
      const m = url.pathname.match(/^\/document\/d\/([^/]+)/);
      const doc = m && google.docs.get(m[1]);
      res.writeHead(doc ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><title>${doc ? doc.title : 'Not found'} - Google Docs</title><pre>${doc ? doc.text.replace(/</g, '&lt;') : ''}</pre>`);
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end(`mock: no route for ${host}${url.pathname}`);
  }

  const server = https.createServer({ cert, key }, (req, res) => {
    route(req, res).catch((e) => {
      res.writeHead(500);
      res.end(String(e));
    });
  });

  const wss = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => (protocols.has('token') ? 'token' : false) });
  server.on('upgrade', (req, socket, head) => {
    const host = (req.headers.host || '').split(':')[0];
    if (host === 'api.deepgram.com' && req.url.startsWith('/v1/listen')) {
      wss.handleUpgrade(req, socket, head, (ws) => onListen(ws, req));
    } else {
      socket.destroy();
    }
  });

  function onListen(ws, req) {
    const conn = {
      url: new URL(req.url, 'wss://api.deepgram.com'),
      protocols: req.headers['sec-websocket-protocol'] || '',
      bytes: 0,
      sent: [],
      keepAlives: 0,
      closeStream: false,
    };
    log.listen.push(conn);
    let cursor = 0;
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        conn.bytes += data.length;
        const secs = conn.bytes / 2 / 16000;
        while (cursor < LISTEN_SCRIPT.length && LISTEN_SCRIPT[cursor].at <= secs) {
          const step = LISTEN_SCRIPT[cursor++];
          ws.send(JSON.stringify(step.msg));
          conn.sent.push(step.msg.type);
        }
        return;
      }
      const msg = JSON.parse(data.toString());
      if (msg.type === 'KeepAlive') conn.keepAlives += 1;
      if (msg.type === 'CloseStream') {
        conn.closeStream = true;
        ws.send(JSON.stringify({ type: 'Metadata', request_id: 'mock', duration: conn.bytes / 32000 }));
        ws.close(1000);
      }
    });
  }

  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    port: server.address().port,
    log,
    google,
    close: () => new Promise((r) => {
      for (const c of wss.clients) c.terminate();
      server.close(() => r());
    }),
  };
}
