import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Rewriter, buildRequest, classifyError, FALLBACK_BETA } from '../../extension/lib/rewriter.js';
import { buildSystemPrompt } from '../../extension/lib/prompt.js';
import { messageEvents, sse, utteranceFrom, cannedReply } from '../mocks/anthropic-mock.mjs';

let server;
let baseURL;
const requests = [];
let mode = 'ok';

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (mode === 'auth') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
        return;
      }
      if (mode === 'refusal') {
        sse(res, messageEvents({ model: body.model, text: '', stopReason: 'refusal' }));
        return;
      }
      sse(res, messageEvents({ model: body.model, text: cannedReply(utteranceFrom(body)), thinking: body.model === 'claude-opus-5-5' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseURL = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const LINE = "Are you guys completely incompetent? I told you three times the invoice was wrong. Fix it by Friday or I'm calling my lawyer.";

test('request shape per model', () => {
  const opus = buildRequest({ model: 'claude-opus-5-5', systemPrompt: 'S', userContent: 'U' });
  assert.equal(opus.useBeta, true);
  assert.deepEqual(opus.params.betas, [FALLBACK_BETA]);
  assert.equal(opus.params.fallbacks, 'default');
  assert.equal(opus.params.thinking, undefined);
  assert.deepEqual(opus.params.output_config, { effort: 'low' });
  assert.deepEqual(opus.params.system, [{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }]);
  assert.ok(!('temperature' in opus.params));

  const sonnet = buildRequest({ model: 'claude-sonnet-5-5', systemPrompt: 'S', userContent: 'U' });
  assert.deepEqual(sonnet.params.thinking, { type: 'between_tools' });
  assert.equal(sonnet.params.fallbacks, 'default');

  const haiku = buildRequest({ model: 'claude-haiku-5-5', systemPrompt: 'S', userContent: 'U' });
  assert.equal(haiku.useBeta, false);
  assert.deepEqual(haiku.params.thinking, { type: 'disabled' });
  assert.ok(!('fallbacks' in haiku.params));
  assert.ok(!('betas' in haiku.params));
});

for (const model of ['claude-opus-5-5', 'claude-haiku-5-5']) {
  test(`streams a rewrite over the wire (${model})`, async () => {
    requests.length = 0;
    mode = 'ok';
    const rw = new Rewriter({ apiKey: 'sk-test', baseURL, model, systemPrompt: buildSystemPrompt({}) });
    const heats = [];
    let snapshot = '';
    const r = await rw.rewrite({
      text: LINE,
      speakerLabel: 'Speaker 1',
      context: [{ speakerLabel: 'Speaker 2', text: 'Hi all.' }],
      delivery: 'Vocal delivery: loud.',
      onHeat: (h) => heats.push(h),
      onText: (_d, snap) => (snapshot = snap),
    });
    assert.equal(r.refusal, false);
    assert.equal(r.heat, 8);
    assert.deepEqual(heats, [8]);
    assert.match(r.text, /^I've mentioned three times now/);
    assert.equal(snapshot, r.text);
    assert.equal(r.model, model);

    const req = requests.find((x) => x.url.startsWith('/v1/messages'));
    assert.ok(req, 'request was made');
    assert.equal(req.method, 'POST');
    assert.equal(req.body.model, model);
    assert.equal(req.body.stream, true);
    assert.equal(req.body.output_config.effort, 'low');
    assert.ok(!('temperature' in req.body));
    assert.match(req.body.messages[0].content, /<utterance speaker="Speaker 1">/);
    assert.match(req.body.messages[0].content, /Speaker 2: Hi all\./);
    assert.equal(req.headers['anthropic-version'], '2026-10-21');
    assert.ok(req.headers.authorization === 'Bearer sk-test' || req.headers['x-api-key'] === 'sk-test');
    if (model === 'claude-opus-5-5') {
      assert.match(req.headers['anthropic-beta'] || '', /server-side-fallback-2026-07-01/);
      assert.equal(req.body.fallbacks, 'default');
      assert.ok(!('betas' in req.body), 'betas go in a header, not the body');
    } else {
      assert.equal(req.headers['anthropic-beta'], undefined);
      assert.deepEqual(req.body.thinking, { type: 'disabled' });
    }
  });
}

test('refusal is reported, not treated as a rewrite', async () => {
  mode = 'refusal';
  const rw = new Rewriter({ apiKey: 'sk-test', baseURL, model: 'claude-opus-5-5', systemPrompt: 'S' });
  const r = await rw.rewrite({ text: 'x', speakerLabel: 'Speaker 1' });
  assert.equal(r.refusal, true);
  assert.equal(r.text, '');
});

test('auth errors are classified as fatal', async () => {
  mode = 'auth';
  const rw = new Rewriter({ apiKey: 'bad', baseURL, model: 'claude-haiku-5-5', systemPrompt: 'S' });
  await assert.rejects(
    () => rw.rewrite({ text: 'x', speakerLabel: 'Speaker 1' }),
    (err) => {
      const info = classifyError(err);
      assert.equal(info.kind, 'auth');
      assert.equal(info.fatal, true);
      return true;
    },
  );
  mode = 'ok';
});
