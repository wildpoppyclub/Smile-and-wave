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

const require = createRequire(import.meta.url);
const { WebSocketServer } = require('ws');

export const KEYS = {
  deepgram: 'test-deepgram-key',
  anthropic: 'sk-ant-test-key',
  elevenlabs: 'test-eleven-key',
};

export const U1 = "Are you guys completely incompetent? I told you three times the invoice was wrong. Fix it by Friday or I'm calling my lawyer.";
export const U2 = 'Yeah, okay.';
export const U3a = "This is the worst work I've ever seen.";
export const U3b = 'Redo the whole deck by tomorrow morning.';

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

export async function startMockServer({ cert, key, fixturesDir, port = 0 }) {
  const log = { anthropic: [], models: 0, speak: [], eleven: [], listen: [], projects: [], pages: 0 };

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
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ voices: [{ voice_id: 'voice-calm', name: 'Calm Clara' }] }));
      }
      const m = url.pathname.match(/^\/v1\/text-to-speech\/([^/]+)\/stream$/);
      if (m && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        log.eleven.push({ voice: m[1], query: Object.fromEntries(url.searchParams), body, key: req.headers['xi-api-key'] });
        return streamPcm(res, tonePcm(0.3));
      }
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
    close: () => new Promise((r) => {
      for (const c of wss.clients) c.terminate();
      server.close(() => r());
    }),
  };
}
