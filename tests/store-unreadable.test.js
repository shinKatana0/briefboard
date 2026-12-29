'use strict';

// A store that exists and cannot be READ (T-0548).
//
// Both fenced stores — doc/items.md and doc/decisions.md — used to handle
// exactly one read failure: ENOENT, a file that was never written, which is an
// empty store and success. Every other failure threw straight out of the
// request handler, so nothing wrote a response at all. Measured on a real board
// with doc/items.md made a directory: GET /api/item answered 400 with a
// ZERO-LENGTH body after 28533 ms.
//
// None of those 28.5 s were filesystem work. readFileSync failed in under a
// millisecond; what took the half-minute was Node closing a request nobody
// answered — server.requestTimeout (20 s, server/server.js createBoardServer)
// enforced on connectionsCheckingInterval's 30 s sweep — after which the
// clientError handler wrote the bodyless 400 that reached the client.
//
// What the delay cost is the point of the third nav state (T-0526): a mark that
// says the board could not read the store, so "nothing needs you" and "I could
// not find out" stop drawing the same picture. The client half was already
// correct; it had nothing to draw for half a minute.
//
// Two things are asserted here and they are different claims:
//
//   1. the read STATES its failure — a body naming a reason a program can
//      branch on — instead of throwing;
//   2. it states it PROMPTLY. A card that fixed the throw and left the delay
//      would pass (1) and leave the marker as useless as it was.
//
// And ENOENT is asserted unchanged throughout: a project with no doc/items.md
// answers 200 with an empty list, which is acceptance gate U2 (a Kanban-only
// user upgrades and sees nothing new anywhere). That is the criterion this fix
// is most at risk of breaking, so it is checked at both levels too.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fetch } = require('./helpers/bounded.js');
const { readJson, answerOf } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { itemsPathFor, readItems } = require('../server/items.js');
const { decisionsPathFor, readDecisions } = require('../server/decisions.js');
const { STORE_READ_REASONS } = require('../server/parser.js');

// Forward slashes: NODE_OPTIONS is re-parsed by node with shell-like escaping,
// and a Windows path handed to it verbatim comes out with every backslash eaten
// ("Cannot find module 'C:repoagentboard...'"). Node accepts / on Windows.
const DENY_PRELOAD = path.join(__dirname, 'fixtures', 'deny-store-read.js').replace(/\\/g, '/');

/** The error a call threw. assert.throws() checks one; it does not hand it back. */
function caught(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('the call was expected to throw and did not');
}

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must go on being read\n\n- type: feature\n- status: ready\n\n';

// What separates "answered" from "the request timed out", and why it is this
// number rather than a sample of how fast the fix is.
//
// The defect could not answer before server.requestTimeout, which server.js
// sets to 20 s: nothing wrote a response, so the earliest anything could reach
// the client was Node giving up on the request. Any bound at or under 20 s
// therefore tells the two apart on mechanism and not on speed. 10 s is half of
// it, and leaves room for a loaded machine — the fix answers in ~0.1 s on an
// idle one, so this is not measuring how quick the answer is, only that it is
// an answer and not a timeout.
const ANSWERED_NOT_TIMED_OUT_MS = 10_000;

const activeServers = [];
const activeRoots = [];

function makeRoot() {
  const root = tempDir('briefboard-store-unreadable-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), BACKLOG_FIXTURE);
  return root;
}

const backlogOf = (root) => path.join(root, 'doc', 'backlog.md');

async function boardOn(root, env) {
  const server = await startBoard(root, env);
  activeServers.push(server);
  return server;
}

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

/** A store file that is there and cannot be read, arranged with mkdir. */
function makeUnreadable(file) {
  fs.mkdirSync(file);
  assert.ok(fs.existsSync(file), 'the store file must EXIST — an absent one is the other case entirely');
  return file;
}

async function timedGet(server, route) {
  const started = Date.now();
  const res = await fetch(server.baseUrl + route);
  return { res, body: await readJson(res), ms: Date.now() - started };
}

/**
 * Everything the board ever wrote to stderr, with no more of it coming.
 * A negative assertion ("this line was never printed") cannot be settled by
 * waiting for a line, so it waits for the stream to end instead — the pattern
 * helpers/board.js's drained() exists for.
 */
async function allStderr(server) {
  await server.stop();
  await server.drained();
  return server.out().stderr;
}

// -----------------------------------------------------------------------
// The readers. Both stores, because doc/decisions.md is read on the TASKS path
// too since T-0536 and carried the same defect in the same shape.
// -----------------------------------------------------------------------

describe('a reader states an unreadable store instead of throwing an errno (T-0548)', () => {
  const READERS = [
    { what: 'readItems', read: readItems, pathFor: itemsPathFor, basename: 'items.md', empty: 'items' },
    { what: 'readDecisions', read: readDecisions, pathFor: decisionsPathFor, basename: 'decisions.md', empty: 'decisions' },
  ];

  for (const reader of READERS) {
    it(`${reader.what}() turns a store it cannot read into a stated refusal`, () => {
      const backlog = backlogOf(makeRoot());
      makeUnreadable(reader.pathFor(backlog));
      const e = caught(() => reader.read(backlog));
      assert.strictEqual(e.reason, STORE_READ_REASONS.STORE_UNREADABLE, `reason was ${e.reason}: ${e.message}`);
      assert.strictEqual(e.httpStatus, 500);
      // The sentence names the file and the errno, because that is the one fact
      // that says WHICH failure happened — and the errno is not the code, so
      // nothing branches per operating system.
      assert.match(e.message, new RegExp(reader.basename.replace('.', '\\.')));
      assert.match(e.message, /EISDIR/);
      assert.strictEqual(e.cause && e.cause.code, 'EISDIR', 'the original error is kept, for the log');
    });

    it(`${reader.what}() still reads an ABSENT store as an empty one (gate U2)`, () => {
      const backlog = backlogOf(makeRoot());
      assert.ok(!fs.existsSync(reader.pathFor(backlog)), 'the fixture must have no store file at all');
      const read = reader.read(backlog);
      assert.deepStrictEqual(read[reader.empty], []);
      assert.strictEqual(read.unreadable, 0);
    });
  }
});

// The class, not the errno. EISDIR above is the one a test can arrange on any
// platform; these are the ones a real machine produces and a test cannot ask
// for — a permission error, a file another process holds, a device error, a
// path component that is not a directory. The failure is injected at
// fs.readFileSync and NOTHING above it is simulated: the reader, its branch and
// its error are the shipped ones.
//
// ENOENT is injected through the same stub on purpose. If the stub alone could
// make these assertions true, it would make that one true as well — and it must
// not: the same injected shape has to come back as an empty store, which is the
// branch that separates "never written" from "cannot be read".
describe('any read failure that is not ENOENT is the same stated refusal (T-0548)', () => {
  const CODES = ['EACCES', 'EPERM', 'EBUSY', 'EIO', 'ENOTDIR'];

  function withReadFileSyncFailing(code, fn) {
    const real = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => {
      if (typeof file === 'string' && file.endsWith('items.md')) {
        throw Object.assign(new Error(`${code}: injected, read`), { code, syscall: 'read' });
      }
      return real.call(fs, file, ...rest);
    };
    try {
      return fn();
    } finally {
      fs.readFileSync = real;
    }
  }

  for (const code of CODES) {
    it(`${code} is refused as ${STORE_READ_REASONS.STORE_UNREADABLE}, with the errno in the sentence`, () => {
      const backlog = backlogOf(makeRoot());
      fs.writeFileSync(itemsPathFor(backlog), '');
      const e = withReadFileSyncFailing(code, () => caught(() => readItems(backlog)));
      assert.strictEqual(e.reason, STORE_READ_REASONS.STORE_UNREADABLE, `${code} came back as ${e.reason}`);
      assert.strictEqual(e.httpStatus, 500);
      assert.match(e.message, new RegExp(code));
      assert.strictEqual(e.cause.code, code);
    });
  }

  it('and ENOENT through the very same injection is still an empty store, not a refusal', () => {
    const backlog = backlogOf(makeRoot());
    fs.writeFileSync(itemsPathFor(backlog), '');
    const read = withReadFileSyncFailing('ENOENT', () => readItems(backlog));
    assert.deepStrictEqual(read.items, []);
    assert.strictEqual(read.unreadable, 0);
  });
});

// -----------------------------------------------------------------------
// The routes, over a real socket against a real board.
// -----------------------------------------------------------------------

describe('GET /api/item answers an unreadable item store, promptly (T-0548)', () => {
  it('states the reason in a non-empty body instead of timing out with an empty 400', async () => {
    const root = makeRoot();
    makeUnreadable(itemsPathFor(backlogOf(root)));
    const server = await boardOn(root);

    const { res, body, ms } = await timedGet(server, '/api/item');
    assert.strictEqual(res.status, 500, answerOf(body));
    assert.strictEqual(body.reason, STORE_READ_REASONS.STORE_UNREADABLE, answerOf(body));
    assert.ok(body.error && body.error.length > 0, `the body must NAME the reason: ${answerOf(body)}`);
    assert.match(body.error, /EISDIR/, answerOf(body));
    assert.ok(ms < ANSWERED_NOT_TIMED_OUT_MS, `answered after ${ms} ms — that is a request timeout, not an answer`);

    // The task surface is untouched by an unreadable item store, and stays so.
    const board = await timedGet(server, '/api/board');
    assert.strictEqual(board.res.status, 200, answerOf(board.body));
    assert.strictEqual(board.body.tasks.length, 1, answerOf(board.body));

    const stderr = await allStderr(server);
    assert.doesNotMatch(stderr, /uncaughtException/, `the handler threw instead of answering:\n${stderr}`);
    // It is still REPORTED — a store the board cannot read is a fact a
    // maintainer needs, and the answer alone reaches only whoever asked.
    assert.match(stderr, /could not be read/);
  });

  it('reaches the same answer for a failure that is not EISDIR, injected into a real board', async () => {
    const root = makeRoot();
    fs.writeFileSync(itemsPathFor(backlogOf(root)), '');
    const server = await boardOn(root, {
      NODE_OPTIONS: `--require "${DENY_PRELOAD}"`,
      BRIEFBOARD_DENY_READ_BASENAME: 'items.md',
      BRIEFBOARD_DENY_READ_CODE: 'EACCES',
    });

    const { res, body, ms } = await timedGet(server, '/api/item');
    assert.strictEqual(res.status, 500, answerOf(body));
    assert.strictEqual(body.reason, STORE_READ_REASONS.STORE_UNREADABLE, answerOf(body));
    assert.match(body.error, /EACCES/, answerOf(body));
    assert.ok(ms < ANSWERED_NOT_TIMED_OUT_MS, `answered after ${ms} ms — that is a request timeout, not an answer`);

    const stderr = await allStderr(server);
    assert.doesNotMatch(stderr, /uncaughtException/, `the handler threw instead of answering:\n${stderr}`);
  });
});

describe('GET /api/decision answers an unreadable decision store, promptly (T-0548)', () => {
  it('states the reason rather than throwing out of the handler', async () => {
    const root = makeRoot();
    makeUnreadable(decisionsPathFor(backlogOf(root)));
    const server = await boardOn(root);

    const { res, body, ms } = await timedGet(server, '/api/decision');
    assert.strictEqual(res.status, 500, answerOf(body));
    assert.strictEqual(body.reason, STORE_READ_REASONS.STORE_UNREADABLE, answerOf(body));
    assert.match(body.error, /decisions\.md/, answerOf(body));
    assert.ok(ms < ANSWERED_NOT_TIMED_OUT_MS, `answered after ${ms} ms — that is a request timeout, not an answer`);

    // An unreadable decision store leaves the item store answering normally:
    // the two are read separately and one failure does not take the other down.
    const items = await timedGet(server, '/api/item');
    assert.strictEqual(items.res.status, 200, answerOf(items.body));
    assert.deepStrictEqual(items.body.items, [], answerOf(items.body));

    const stderr = await allStderr(server);
    assert.doesNotMatch(stderr, /uncaughtException/, `the handler threw instead of answering:\n${stderr}`);
  });
});

// -----------------------------------------------------------------------
// Gate U2, at the boundary the gate is actually read at. The adversarial pass
// that found this defect tried six routes to make a project with no
// doc/items.md show a marker and could not; this is here so a later change to
// the read path cannot become the seventh.
// -----------------------------------------------------------------------

describe('an ABSENT store still answers 200 with an empty list, promptly (gate U2, T-0548)', () => {
  it('a project that has never received an item reports nothing wrong on either route', async () => {
    const root = makeRoot();
    assert.ok(!fs.existsSync(itemsPathFor(backlogOf(root))), 'the fixture must have no doc/items.md');
    assert.ok(!fs.existsSync(decisionsPathFor(backlogOf(root))), 'nor a doc/decisions.md');
    const server = await boardOn(root);

    const items = await timedGet(server, '/api/item');
    assert.strictEqual(items.res.status, 200, answerOf(items.body));
    assert.deepStrictEqual(items.body, { items: [], unreadable: 0 }, answerOf(items.body));
    assert.ok(items.ms < ANSWERED_NOT_TIMED_OUT_MS, `answered after ${items.ms} ms`);

    const decisions = await timedGet(server, '/api/decision');
    assert.strictEqual(decisions.res.status, 200, answerOf(decisions.body));
    assert.deepStrictEqual(decisions.body, { decisions: [], unreadable: 0 }, answerOf(decisions.body));

    // Reading an absent store must not CREATE one — the empty answer is a read
    // of nothing, not a file quietly written on first sight.
    assert.ok(!fs.existsSync(itemsPathFor(backlogOf(root))), 'the read created doc/items.md');
    assert.ok(!fs.existsSync(decisionsPathFor(backlogOf(root))), 'the read created doc/decisions.md');

    const stderr = await allStderr(server);
    assert.doesNotMatch(stderr, /could not be read/, `an absent store was reported as a failure:\n${stderr}`);
    assert.doesNotMatch(stderr, /uncaughtException/, stderr);
  });
});
