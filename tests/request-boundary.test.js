'use strict';

// The request boundary: a route that throws is answered, or nothing is written
// at all (T-0552).
//
// What was wrong. A synchronous throw out of the routing in server/server.js
// wrote NO response. `process.on('uncaughtException')` only logged it, and the
// socket then sat until Node gave up on the request — requestTimeout (20 s) on
// connectionsCheckingInterval's 30 s sweep, so 20–50 s — at which point the
// clientError handler wrote `400 Bad Request` with a zero-length body.
// Rebuilt against a stock http.Server carrying server.js's two settings, sweep
// shortened to 250 ms: `status 400 | body 0 bytes | waited 20079 ms`. A real
// board with an unreadable doc/items.md: 28533 ms (T-0548), of which the failing
// read was under a millisecond.
//
// T-0548 made two routes total one at a time; this is the mechanism under all of
// them, so there is no route left in the shipped board that throws on purpose.
// The fault is therefore injected — tests/fixtures/throw-in-request.js — and
// injected at the last call before the throw, so the route, the socket, the
// boundary and the answer are all the shipped ones.
//
// Four claims, and they are different claims:
//
//   1. a throw before any header is written is answered 500 PROMPTLY. "Promptly"
//      is not a speed measurement: the defect could not answer before
//      requestTimeout, so any bound under 20 s tells an answer from a timeout on
//      mechanism;
//   2. NOTHING internal crosses the boundary. Asserted against a planted secret,
//      so it is a fact and not an opinion about whether a body looks generic;
//   3. the response is written EXACTLY ONCE. A throw after writeHead() must not
//      produce a second status line and must not raise ERR_HTTP_HEADERS_SENT
//      inside the error handler — which is why it is exercised on /events, the
//      real streaming route, and not on a stand-in;
//   4. no healthy route moves. Same board, same file, no fault.
//
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fetch } = require('./helpers/bounded.js');
const { answerOf } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');

// Forward slashes: NODE_OPTIONS is re-parsed by node with shell-like escaping,
// and a Windows path handed to it verbatim comes out with every backslash eaten
// ("Cannot find module 'C:repoagentboard...'"). Node accepts / on Windows.
const FAULT_PRELOAD = path.join(__dirname, 'fixtures', 'throw-in-request.js').replace(/\\/g, '/');

// The string the fixture plants in the thrown error's message AND its stack. It
// has to appear in the server's log and nowhere in the response.
const SECRET = 'sk-live-PLANTED-DO-NOT-LEAK';

// What separates "answered" from "the request timed out", and why it is this
// number rather than a sample of how fast the fix is (the reasoning is
// tests/store-unreadable.test.js's, and the mechanism is the same one).
//
// Nothing wrote a response before the fix, so the earliest anything could reach
// the client was Node giving up on the request — server.requestTimeout, 20 s.
// Any bound at or under 20 s therefore separates the two on mechanism and not on
// speed. 10 s is half of it and leaves room for a loaded machine; the boundary
// answers in ~0.1 s on an idle one.
//
// It is also this file's fetch budget, so the positive control fails in ten
// seconds instead of the 20–50 s the defect takes to produce its empty 400.
const ANSWERED_NOT_TIMED_OUT_MS = 10_000;

const BRIEF_ID = 'T-0001-01';
const BRIEF_FILE = 'T-0001-01-a-brief-the-board-can-read.md';
const BRIEF_TEXT = '# T-0001-01\n\nA brief with nothing remarkable in it.\n';
const BACKLOG_FIXTURE = [
  '# Backlog\n',
  '## T-0001 · Major · a task that must go on being served',
  '- type: feature',
  '- status: ready',
  '- created: 2026-01-01 00:00:00',
  '- closed: —',
  `- briefs: ${BRIEF_ID}`,
  '',
  'Some description.',
  '',
].join('\n');

const activeServers = [];
const activeRoots = [];

function makeRoot() {
  const root = tempDir('briefboard-request-boundary-');
  activeRoots.push(root);
  const briefDir = path.join(root, 'doc', 'brief');
  fs.mkdirSync(briefDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), BACKLOG_FIXTURE);
  fs.writeFileSync(path.join(briefDir, BRIEF_FILE), BRIEF_TEXT);
  return root;
}

/** A board with one call in its request path replaced by a throw, or none. */
async function boardOn(root, fault) {
  const env = fault
    ? { NODE_OPTIONS: `--require "${FAULT_PRELOAD}"`, BRIEFBOARD_FAULT_SECRET: SECRET, ...fault }
    : {};
  const server = await startBoard(root, env);
  activeServers.push(server);
  return server;
}

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

/**
 * Everything the board ever wrote to stderr, with no more of it coming.
 * A negative assertion ("this line was never printed") cannot be settled by
 * waiting for a line, so it waits for the stream to end instead.
 */
async function allStderr(server) {
  await server.stop();
  await server.drained();
  return server.out().stderr;
}

/**
 * A request, its raw answer and how long it took — with the whole point of the
 * card reported as itself. Before the fix nothing wrote a response, so the
 * budget elapsing IS the defect, and it must not be reported as "fetch failed".
 */
async function timedGet(server, route) {
  const started = Date.now();
  let res;
  try {
    res = await fetch(server.baseUrl + route, { timeoutMs: ANSWERED_NOT_TIMED_OUT_MS });
  } catch (err) {
    throw new Error(
      `GET ${route} was never answered within ${Date.now() - started} ms — nothing wrote a response ` +
        `(the request is left for Node's requestTimeout to close): ${err.message}`,
      { cause: err }
    );
  }
  const text = await res.text();
  return { res, text, ms: Date.now() - started };
}

/** Every byte a caller can see: the status line, the headers and the body. */
function everythingTheClientSaw({ res, text }) {
  return [`${res.status}`, ...[...res.headers].map(([k, v]) => `${k}: ${v}`), text].join('\n');
}

function assertNothingLeaked(answer) {
  const seen = everythingTheClientSaw(answer);
  for (const forbidden of [SECRET, 'planted', 'plantedFrame', '/srv/briefboard/private', 'secret-module.js']) {
    assert.ok(
      !seen.includes(forbidden),
      `the response carried "${forbidden}" across the boundary — status, headers and body were:\n${seen}`
    );
  }
  // A stack frame is the shape, not any one file: `at somewhere (file:line:col)`.
  assert.doesNotMatch(seen, /\n\s+at .+:\d+:\d+/, `the response carried a stack frame:\n${seen}`);
}

// -----------------------------------------------------------------------
// 1 + 2. Nothing has been written yet: the boundary owns the whole answer.
// -----------------------------------------------------------------------

describe('a route that throws before any header is written (T-0552)', () => {
  // GET /api/brief/<id> reads its file with readFileSync and no try/catch around
  // it — a real route with a real unguarded read, so the throw leaves routing
  // exactly as an unanticipated one would.
  const FAULT = { BRIEFBOARD_FAULT: 'brief-read', BRIEFBOARD_FAULT_BASENAME: BRIEF_FILE };

  it('answers 500 with a sentence, promptly, instead of leaving the request for the timeout', async () => {
    const server = await boardOn(makeRoot(), FAULT);

    const answer = await timedGet(server, `/api/brief/${BRIEF_ID}`);
    assert.strictEqual(answer.res.status, 500, answer.text);
    assert.ok(
      answer.ms < ANSWERED_NOT_TIMED_OUT_MS,
      `answered after ${answer.ms} ms — that is a request timeout, not an answer`
    );

    const body = JSON.parse(answer.text);
    // Exactly one field: a body that grew a second one grew somewhere for
    // internal text to ride out on.
    assert.deepStrictEqual(Object.keys(body), ['error'], answerOf(body));
    assert.ok(body.error.length > 20, `the body must be a sentence a person can act on: ${answerOf(body)}`);
  });

  it('lets nothing of the exception across — not the message, the stack or the path', async () => {
    const server = await boardOn(makeRoot(), FAULT);

    assertNothingLeaked(await timedGet(server, `/api/brief/${BRIEF_ID}`));
  });

  it('keeps the whole diagnostic in the server log, and logs no uncaughtException', async () => {
    const server = await boardOn(makeRoot(), FAULT);

    await timedGet(server, `/api/brief/${BRIEF_ID}`);

    const stderr = await allStderr(server);
    assert.match(stderr, /unhandled throw while answering GET \/api\/brief\//, stderr);
    assert.ok(stderr.includes(SECRET), `the log must keep what the client was not given:\n${stderr}`);
    assert.match(stderr, /plantedFrame/, `the log must keep the stack:\n${stderr}`);
    // The boundary answered it, so nothing is left over for the process-level
    // handler — which is the difference between an answered request and the
    // defect this card is about.
    assert.doesNotMatch(stderr, /uncaughtException/, `the throw escaped the boundary:\n${stderr}`);
  });

  it('goes on serving the board after it', async () => {
    const server = await boardOn(makeRoot(), FAULT);

    await timedGet(server, `/api/brief/${BRIEF_ID}`);
    const after = await timedGet(server, '/api/board');
    assert.strictEqual(after.res.status, 200, after.text);
    assert.strictEqual(JSON.parse(after.text).tasks.length, 1, after.text);
  });
});

// -----------------------------------------------------------------------
// 3. The status line is already spent. The real streaming route, because a
//    stand-in would not have written headers for the real reason.
// -----------------------------------------------------------------------

describe('a throw after the headers are on the wire (T-0552)', () => {
  // /events calls writeHead() and then writes its greeting. The fixture throws
  // on that write, so res.headersSent is true when the boundary is reached.
  const FAULT = { BRIEFBOARD_FAULT: 'sse-write' };

  it('writes no second status line and does not raise ERR_HTTP_HEADERS_SENT in the handler', async () => {
    const server = await boardOn(makeRoot(), FAULT);

    const answer = await timedGet(server, '/events');
    // The status the ROUTE chose, unchanged and uncorrected: 200 with the SSE
    // headers, and the stream ended rather than a 500 written over it.
    assert.strictEqual(answer.res.status, 200, answer.text);
    assert.match(answer.res.headers.get('content-type'), /text\/event-stream/);
    assert.strictEqual(answer.text, '', `the stream must end, not carry a second answer: ${answer.text}`);
    assertNothingLeaked(answer);

    const stderr = await allStderr(server);
    assert.match(stderr, /unhandled throw while answering GET \/events/, stderr);
    assert.doesNotMatch(
      stderr,
      /ERR_HTTP_HEADERS_SENT/,
      `the error handler threw an error of its own — the one failure worse than the one it was handling:\n${stderr}`
    );
    assert.doesNotMatch(stderr, /uncaughtException/, `the throw escaped the boundary:\n${stderr}`);
  });

  it('leaves /events streaming on a board with no fault in it', async () => {
    const server = await boardOn(makeRoot());

    const res = await fetch(server.baseUrl + '/events');
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const reader = res.body.getReader();
    try {
      const { value } = await reader.read();
      assert.match(new TextDecoder().decode(value), /data: connected/);
    } finally {
      await reader.cancel().catch(() => {});
    }
  });
});

// -----------------------------------------------------------------------
// 4. The response is complete. The boundary's job is to do nothing.
// -----------------------------------------------------------------------

describe('a throw after the response has ended (T-0552)', () => {
  const FAULT = { BRIEFBOARD_FAULT: 'after-end' };

  it('writes nothing further, and the completed answer reaches the client whole', async () => {
    const server = await boardOn(makeRoot(), FAULT);

    const answer = await timedGet(server, '/api/board');
    assert.strictEqual(answer.res.status, 200, answer.text);
    const body = JSON.parse(answer.text);
    assert.strictEqual(body.tasks.length, 1, answerOf(body));
    assertNothingLeaked(answer);

    // The board is still there: a boundary that had written onto a finished
    // response would have broken this connection, not this assertion.
    const again = await timedGet(server, '/api/board');
    assert.strictEqual(again.res.status, 200, again.text);

    const stderr = await allStderr(server);
    assert.match(stderr, /unhandled throw while answering GET \/api\/board/, stderr);
    assert.doesNotMatch(stderr, /uncaughtException/, `the throw escaped the boundary:\n${stderr}`);
    assert.doesNotMatch(
      stderr,
      /ERR_STREAM_(WRITE_AFTER_END|ALREADY_FINISHED)/,
      `something was written onto a finished response:\n${stderr}`
    );
  });
});

// -----------------------------------------------------------------------
// 5. The boundary is under every route and changes none of them.
// -----------------------------------------------------------------------

describe('no healthy route moves because the boundary is there (T-0552)', () => {
  // Named, so a reviewer can see the spread rather than take "a representative
  // success path" on trust: a static file with its own headers, the board JSON,
  // a brief, both shapes of 404, and a method refusal.
  const ROUTES = [
    {
      route: '/',
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      present: ['etag', 'content-security-policy'],
      body: (text) => assert.match(text, /^<!/),
    },
    {
      route: '/api/board',
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      present: ['etag'],
      body: (text) => assert.strictEqual(JSON.parse(text).tasks.length, 1, text),
    },
    {
      route: `/api/brief/${BRIEF_ID}`,
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      present: [],
      body: (text) =>
        assert.deepStrictEqual(JSON.parse(text), { id: BRIEF_ID, file: BRIEF_FILE, markdown: BRIEF_TEXT }, text),
    },
    {
      route: '/api/brief/T-9999-01',
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      present: [],
      body: (text) => assert.deepStrictEqual(JSON.parse(text), { error: 'Brief T-9999-01 not found in doc/brief/' }, text),
    },
    {
      route: '/no-such-path',
      status: 404,
      headers: {},
      present: [],
      body: (text) => assert.strictEqual(text, 'not found'),
    },
    {
      route: '/api/task',
      status: 405,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      present: [],
      body: (text) => assert.deepStrictEqual(JSON.parse(text), { error: 'method not allowed' }, text),
    },
  ];

  it('answers each of them with the same status, headers and body as before', async () => {
    const server = await boardOn(makeRoot());

    for (const { route, status, headers, present, body } of ROUTES) {
      const answer = await timedGet(server, route);
      assert.strictEqual(answer.res.status, status, `${route}: ${answer.text}`);
      for (const [name, value] of Object.entries(headers)) {
        assert.strictEqual(answer.res.headers.get(name), value, `${route} ${name}`);
      }
      for (const name of present) {
        assert.ok(answer.res.headers.get(name), `${route} lost its ${name} header`);
      }
      // The boundary sets these two on ITS answer and on no other, so a healthy
      // route carrying them would mean the boundary had reached a route it must
      // never touch.
      assert.strictEqual(answer.res.headers.get('cache-control'), null, `${route} carried the boundary's headers`);
      body(answer.text);
    }
  });
});
