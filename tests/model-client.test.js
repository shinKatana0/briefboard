'use strict';

// The model client (T-0347, slice A): one OpenAI-compatible chat call, a health
// check, configuration by environment variable, and every way a remote endpoint
// can misbehave ending as "unavailable" instead of as an exception.
//
// **Nothing here touches a real model server.** CI has no Ollama and never will,
// so every case runs against an in-process http fixture on a kernel-assigned
// port, and no case skips itself because a service is missing — a skip that
// depends on the machine is how a suite ends up green only on the machine that
// wrote it (T-0335, with a Node version in place of a service). The two rules
// are asserted over the suite's own sources in tests/suite-hygiene.test.js
// rather than trusted to this comment.
//
// The measurement against a real Ollama that this slice also owes is on the card,
// not here, for exactly that reason.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { fetch } = require('./helpers/bounded.js');
const { readJson, answerOf } = require('./helpers/response.js');
const { startBoard, freePort } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const {
  URL_ENV,
  MODEL_ENV,
  TIMEOUT_ENV,
  DEFAULT_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  NOT_CONFIGURED,
  AVAILABLE,
  UNAVAILABLE,
  REASONS,
  readModelSettings,
  createModelClient,
} = require('../server/model.js');

const MODEL = 'test-model';
const ASK = [{ role: 'user', content: 'name the criteria nothing addresses' }];

const fixtures = [];
const boards = [];
const roots = [];

afterEach(async () => {
  while (fixtures.length) await fixtures.pop().close();
  while (boards.length) await boards.pop().stop();
  while (roots.length) removeOrReport(roots.pop());
});

/**
 * An OpenAI-compatible endpoint the test controls, on a port the kernel hands
 * out. `mode` is a mutable box: a test switches the fixture's behaviour and
 * calls the SAME client again, which is what proves a failure left nothing
 * latched behind it.
 *
 * Every socket is destroyed on close, because the cases below deliberately leave
 * requests hanging and a server with an open connection never finishes closing.
 */
async function startFixture(handler) {
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const port = await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  const fixture = {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: [],
    close: () =>
      new Promise((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(done);
      }),
  };
  fixtures.push(fixture);
  return fixture;
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** The completion a healthy endpoint sends, built from what was actually asked. */
const completionFor = (body) => ({
  id: 'chatcmpl-1',
  model: body.model,
  choices: [
    {
      index: 0,
      // Derived from the request, so the assertion downstream cannot pass on a
      // fixture that ignored what the client sent (T-0182).
      message: { role: 'assistant', content: `heard: ${body.messages[body.messages.length - 1].content}` },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
});

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : null;
}

function clientFor(baseUrl, extraEnv = {}) {
  return createModelClient(
    readModelSettings({ [URL_ENV]: baseUrl, [MODEL_ENV]: MODEL, ...extraEnv })
  );
}

// ---------- unset means the feature does not exist ----------

describe('with nothing configured the model layer is absent, not disabled', () => {
  it('reads as not configured, and names the variable that would turn it on', () => {
    const settings = readModelSettings({});
    assert.strictEqual(settings.configured, false);
    assert.match(settings.reason, new RegExp(URL_ENV));
    // A board that never asked for a model must not be told about one.
    assert.deepStrictEqual(settings.warnings, []);
  });

  it('makes no request at all — there is no default URL for it to fall back to', async () => {
    // The teeth: a `fetch` that fails the test if it is called. A client with a
    // hardcoded default — 127.0.0.1:11434 being the obvious one — would reach it
    // here and nowhere else, because nothing else in this file would notice.
    const dialled = [];
    const client = createModelClient(readModelSettings({}), {
      fetchImpl: (url) => {
        dialled.push(String(url));
        throw new Error('the unconfigured client opened a connection');
      },
    });

    const health = await client.health();
    const chat = await client.chat({ messages: ASK });

    assert.deepStrictEqual(dialled, [], `an unconfigured client dialled ${dialled.join(', ')}`);
    assert.strictEqual(client.configured, false);
    assert.strictEqual(chat.ok, false);
    assert.strictEqual(chat.state, NOT_CONFIGURED);
    // The third state is not a failure and must not read like one.
    assert.strictEqual(health.state, NOT_CONFIGURED);
    assert.notStrictEqual(health.state, UNAVAILABLE, 'a board with no model is not a broken board');
  });

  it('a half-configuration is off, and says so rather than waiting for the first call', () => {
    const noModel = readModelSettings({ [URL_ENV]: 'http://127.0.0.1:9/v1' });
    assert.strictEqual(noModel.configured, false);
    assert.ok(
      noModel.warnings.some((w) => w.includes(MODEL_ENV)),
      `the warning must name ${MODEL_ENV}: ${noModel.warnings.join(' | ')}`
    );

    const noUrl = readModelSettings({ [MODEL_ENV]: MODEL });
    assert.strictEqual(noUrl.configured, false);
    assert.ok(
      noUrl.warnings.some((w) => w.includes(URL_ENV)),
      `the warning must name ${URL_ENV}: ${noUrl.warnings.join(' | ')}`
    );

    const notAUrl = readModelSettings({ [URL_ENV]: 'model-host:8080', [MODEL_ENV]: MODEL });
    assert.strictEqual(notAUrl.configured, false, 'a bare host:port is not an http(s) base URL');
    assert.ok(notAUrl.warnings.some((w) => w.includes(URL_ENV)));
  });

  it('an unusable bound falls back to the default instead of removing the bound', () => {
    const settings = readModelSettings({ [URL_ENV]: 'http://127.0.0.1:9/v1', [MODEL_ENV]: MODEL, [TIMEOUT_ENV]: '0' });
    assert.strictEqual(settings.configured, true);
    assert.strictEqual(settings.timeoutMs, DEFAULT_TIMEOUT_MS);
    assert.ok(settings.warnings.some((w) => w.includes(TIMEOUT_ENV)));
  });

  it('a trailing slash on the base URL is not a second path separator', () => {
    const settings = readModelSettings({ [URL_ENV]: 'http://127.0.0.1:9/v1///', [MODEL_ENV]: MODEL });
    assert.strictEqual(settings.baseUrl, 'http://127.0.0.1:9/v1');
  });
});

// ---------- the same, seen from a running board ----------

async function boardWith(env) {
  const root = tempDir('briefboard-model-');
  roots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), '# Backlog\n');
  const board = await startBoard(root, env);
  boards.push(board);
  return board;
}

describe('a board that configures no model is unaffected by this layer', () => {
  it('says nothing about a model, and answers /api/board exactly as before', async () => {
    const board = await boardWith({});

    const body = await readJson(await fetch(`${board.baseUrl}/api/board`));

    assert.strictEqual(body.model, undefined, answerOf(body));
    assert.strictEqual(typeof body.sessions, 'object', answerOf(body));

    // This was the one test in the suite living off the accident T-0352 names.
    // `model:` is printed after every other banner line, and startBoard() used
    // to resolve at `sessions:` — four lines earlier — so an absent `model:`
    // and a `model:` that had simply not arrived yet were the same observation,
    // and this assertion would have gone on passing had the board started
    // printing one. A negative claim cannot be anchored by waiting for a line,
    // because the claim is that no line is coming; it needs the end of the
    // stream, and the board's exit is that end.
    await board.stop();
    await board.drained();
    assert.doesNotMatch(board.getStdout(), /^model:/m, 'a board with no model must not mention one');
  });

  it('and a configured board does say so — without calling anything to find out', async () => {
    // Without this case the one above passes just as well on a board that could
    // never print the line at all.
    const fixture = await startFixture((req, res) => {
      fixture.requests.push(req.url);
      json(res, 200, { data: [] });
    });

    const board = await boardWith({ [URL_ENV]: fixture.baseUrl, [MODEL_ENV]: MODEL });
    // T-0347 wrote this wait out by hand, because startBoard() promised a banner
    // that was complete and was not. The promise is gone (T-0352) and the wait
    // is the helper's now, but the shape is the same one: wait for the line you
    // are about to read.
    const banner = await board.waitForStdout(/^model:.*$/m);

    assert.match(banner[0], new RegExp(MODEL));
    assert.match(banner[0], new RegExp(fixture.port.toString()));
    // No probe at start-up: the board has no caller for the model yet, and a
    // board that reached out anyway would be making a request on nobody's behalf.
    assert.deepStrictEqual(fixture.requests, [], 'the board called the model server unbidden');
  });
});

// ---------- the chat call ----------

describe('a configured client completes a chat', () => {
  it('returns the text the endpoint produced, and sends the call OpenAI-compatibly', async () => {
    let seen = null;
    const fixture = await startFixture(async (req, res) => {
      const body = await readBody(req);
      seen = { url: req.url, type: req.headers['content-type'], body };
      json(res, 200, completionFor(body));
    });

    const answer = await clientFor(fixture.baseUrl).chat({ messages: ASK, temperature: 0 });

    assert.strictEqual(answer.ok, true, JSON.stringify(answer));
    assert.strictEqual(answer.text, `heard: ${ASK[0].content}`);
    assert.strictEqual(answer.model, MODEL);
    assert.strictEqual(answer.finishReason, 'stop');
    assert.deepStrictEqual(answer.usage, { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
    assert.strictEqual(seen.url, '/v1/chat/completions');
    assert.strictEqual(seen.type, 'application/json');
    assert.strictEqual(seen.body.model, MODEL);
    assert.deepStrictEqual(seen.body.messages, ASK);
    assert.strictEqual(seen.body.temperature, 0);
    // Streaming is not built (nothing calls it), so it is asked for off rather
    // than left to whatever the server's default happens to be.
    assert.strictEqual(seen.body.stream, false);
  });

  it('passes a requested response format through untouched and interprets nothing', async () => {
    // Whether an endpoint honours a schema is a question about the endpoint, and
    // the answer is a measurement on the card. All this file asserts is that the
    // field arrives — assembling one and reading the answer back is T-0350.
    let seen = null;
    const fixture = await startFixture(async (req, res) => {
      const body = await readBody(req);
      seen = body;
      json(res, 200, completionFor(body));
    });
    const format = { type: 'json_schema', json_schema: { name: 'v', schema: { type: 'object' } } };

    const answer = await clientFor(fixture.baseUrl).chat({ messages: ASK, responseFormat: format });

    assert.strictEqual(answer.ok, true, JSON.stringify(answer));
    assert.deepStrictEqual(seen.response_format, format);
    // The text is handed over as text. Nothing here parsed it.
    assert.strictEqual(typeof answer.text, 'string');
  });

  it('a call with no messages is the caller\'s bug and is not dressed up as a dead service', async () => {
    const fixture = await startFixture((req, res) => json(res, 200, { choices: [] }));
    await assert.rejects(() => clientFor(fixture.baseUrl).chat({}), TypeError);
  });
});

// ---------- health, three states, each proved on its own ----------

describe('health reports three states', () => {
  it('available: the endpoint lists its models, and says whether ours is among them', async () => {
    const fixture = await startFixture((req, res) => {
      assert.strictEqual(req.url, '/v1/models');
      json(res, 200, { object: 'list', data: [{ id: 'another-model' }, { id: MODEL }] });
    });

    const state = await clientFor(fixture.baseUrl).health();

    assert.strictEqual(state.state, AVAILABLE, JSON.stringify(state));
    assert.deepStrictEqual(state.models, ['another-model', MODEL]);
    assert.strictEqual(state.modelListed, true);
  });

  it('available is still available when the configured model is not in the list', async () => {
    const fixture = await startFixture((req, res) => json(res, 200, { data: [{ id: 'someone-else' }] }));

    const state = await clientFor(fixture.baseUrl).health();

    // Three states, not four: a server that answers and does not list this model
    // is reachable, and the caller is told the fact rather than a new verdict.
    assert.strictEqual(state.state, AVAILABLE, JSON.stringify(state));
    assert.strictEqual(state.modelListed, false);
  });

  it('unavailable: the endpoint is there and broken', async () => {
    const fixture = await startFixture((req, res) => json(res, 503, { error: 'model is loading' }));

    const state = await clientFor(fixture.baseUrl).health();

    assert.strictEqual(state.state, UNAVAILABLE, JSON.stringify(state));
    assert.strictEqual(state.reason, REASONS.http);
    assert.strictEqual(state.status, 503);
  });

  it('not configured: the third state, and it is not the second one', async () => {
    const state = await createModelClient(readModelSettings({})).health();

    assert.strictEqual(state.state, NOT_CONFIGURED, JSON.stringify(state));
    assert.notStrictEqual(state.state, UNAVAILABLE);
  });
});

// ---------- every way it can go wrong ----------

/**
 * One fixture whose behaviour a test switches, and ONE client in front of it.
 * That is what lets each case below end with the same client succeeding again:
 * a failure that latched something — a poisoned agent, a half-read socket, a
 * flag nobody resets — would show up there and nowhere else.
 */
async function switchableFixture() {
  const box = { mode: 'ok' };
  const fixture = await startFixture(async (req, res) => {
    const body = req.method === 'POST' ? await readBody(req) : null;
    if (box.mode === 'hang') return; // headers and body both, forever
    if (box.mode === 'stall-body') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"choices":');
      return;
    }
    if (box.mode === 'error') return json(res, 500, { error: 'internal' });
    if (box.mode === 'html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><html><body>502 Bad Gateway</body></html>');
    }
    if (box.mode === 'wrong-shape') return json(res, 200, { object: 'chat.completion', choices: [] });
    if (box.mode === 'huge') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(`{"padding":"${'x'.repeat(MAX_RESPONSE_BYTES + 1024)}"}`);
    }
    return json(res, 200, completionFor(body));
  });
  return { box, fixture };
}

describe('nothing an endpoint does breaks the board', () => {
  // Each case awaits the call, so "it did not throw into its caller" is not a
  // separate assertion — a rejection fails the test on the spot.
  const cases = [
    ['a 500', 'error', REASONS.http],
    ['HTML instead of JSON', 'html', REASONS.notJson],
    ['well-formed JSON of the wrong shape', 'wrong-shape', REASONS.badShape],
    ['more body than anyone should send', 'huge', REASONS.tooLarge],
  ];

  for (const [what, mode, reason] of cases) {
    it(`${what} degrades to unavailable, and the next call still works`, async () => {
      const { box, fixture } = await switchableFixture();
      const client = clientFor(fixture.baseUrl);
      box.mode = mode;

      const failed = await client.chat({ messages: ASK, timeoutMs: 5000 });

      assert.strictEqual(failed.ok, false, JSON.stringify(failed));
      assert.strictEqual(failed.state, UNAVAILABLE);
      assert.strictEqual(failed.reason, reason, JSON.stringify(failed));

      box.mode = 'ok';
      const recovered = await client.chat({ messages: ASK, timeoutMs: 5000 });
      assert.strictEqual(recovered.ok, true, JSON.stringify(recovered));
      assert.strictEqual(recovered.text, `heard: ${ASK[0].content}`);
    });
  }

  it('a refused connection degrades to unavailable', async () => {
    // A port that was really bound and really released, rather than a number
    // picked in the hope that nothing is on it.
    const port = await freePort();

    const answer = await clientFor(`http://127.0.0.1:${port}/v1`).chat({ messages: ASK, timeoutMs: 5000 });

    assert.strictEqual(answer.ok, false, JSON.stringify(answer));
    assert.strictEqual(answer.state, UNAVAILABLE);
    assert.strictEqual(answer.reason, REASONS.unreachable, JSON.stringify(answer));
  });

  it('a hang degrades to unavailable, and the next call still works', async () => {
    const { box, fixture } = await switchableFixture();
    const client = clientFor(fixture.baseUrl, { [TIMEOUT_ENV]: '500' });
    box.mode = 'hang';

    const failed = await client.chat({ messages: ASK });

    assert.strictEqual(failed.ok, false, JSON.stringify(failed));
    assert.strictEqual(failed.state, UNAVAILABLE);
    assert.strictEqual(failed.reason, REASONS.timeout, JSON.stringify(failed));

    box.mode = 'ok';
    const recovered = await client.chat({ messages: ASK });
    assert.strictEqual(recovered.ok, true, JSON.stringify(recovered));
  });

  it('an answer that starts and stops is a hang one layer down, and is bounded too', async () => {
    // The mistake this guards: bounding the request and then reading the body
    // with no deadline on it. The headers arrive, the client is satisfied, and
    // the wait moves to a place the bound does not cover.
    const { box, fixture } = await switchableFixture();
    const client = clientFor(fixture.baseUrl, { [TIMEOUT_ENV]: '500' });
    box.mode = 'stall-body';

    const failed = await client.chat({ messages: ASK });

    assert.strictEqual(failed.ok, false, JSON.stringify(failed));
    assert.strictEqual(failed.reason, REASONS.timeout, JSON.stringify(failed));
  });
});

// ---------- the bound belongs to the client ----------

describe('the call is bounded by the client, not by the caller\'s patience', () => {
  it('returns near its own bound against an endpoint that never answers', async () => {
    const { box, fixture } = await switchableFixture();
    box.mode = 'hang';
    const bound = 600;
    const client = clientFor(fixture.baseUrl, { [TIMEOUT_ENV]: String(bound) });

    const started = Date.now();
    const answer = await client.chat({ messages: ASK });
    const elapsed = Date.now() - started;

    assert.strictEqual(client.timeoutMs, bound);
    assert.strictEqual(answer.reason, REASONS.timeout, JSON.stringify(answer));
    // Both ends are said in terms of the bound rather than in wall-clock numbers
    // this machine happened to produce: at least it, because a call that came
    // back sooner did not spend its budget; and a small multiple of it, because
    // the fixture would otherwise never have answered at all.
    assert.ok(elapsed >= bound * 0.8, `came back in ${elapsed}ms, well inside a ${bound}ms bound`);
    assert.ok(elapsed < bound * 10, `${elapsed}ms is not "bounded at ${bound}ms"`);
  });

  it('and the bound it honours is the configured one, not a constant of its own', async () => {
    // A client that ignored the setting and used some internal number would pass
    // the case above whatever was configured. Two bounds, one fixture: the short
    // call has to be finished before the long one's budget has even run out.
    const { box, fixture } = await switchableFixture();
    box.mode = 'hang';
    const short = 500;
    const long = 4000;

    const started = Date.now();
    const quick = await clientFor(fixture.baseUrl, { [TIMEOUT_ENV]: String(short) }).chat({ messages: ASK });
    const quickMs = Date.now() - started;
    const then = Date.now();
    const slow = await clientFor(fixture.baseUrl, { [TIMEOUT_ENV]: String(long) }).chat({ messages: ASK });
    const slowMs = Date.now() - then;

    assert.strictEqual(quick.reason, REASONS.timeout, JSON.stringify(quick));
    assert.strictEqual(slow.reason, REASONS.timeout, JSON.stringify(slow));
    assert.ok(quickMs < long * 0.8, `a ${short}ms bound took ${quickMs}ms, past a ${long}ms one's floor`);
    assert.ok(slowMs >= long * 0.8, `a ${long}ms bound gave up after ${slowMs}ms`);
  });
});
