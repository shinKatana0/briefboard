'use strict';

require('./helpers/env.js');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, it } = require('node:test');

const { parseBacklog } = require('../server/parser');
const { startBoard } = require('./helpers/board.js');
const { fetch } = require('./helpers/bounded.js');
const { tempDir } = require('./helpers/tmp.js');

const preload = path.join(__dirname, 'fixtures', 'throw-in-request.js').replace(/\\/g, '/');
const secret = 'sk-live-PLANTED-DO-NOT-LEAK';
// Same client-side witness budget as request-boundary.test.js.
const answerBudgetMs = 10_000;
const fallbackMessage =
  'the board hit an unexpected error while handling this request; the server log says what it was';
let server;
let backlog;

before(async () => {
  const root = tempDir('async-request-boundary');
  const doc = path.join(root, 'doc');
  fs.mkdirSync(doc);
  backlog = path.join(doc, 'backlog.md');
  const fixture = ['ready', 'ready', 'ready', 'in_progress', 'backlog', 'backlog', 'ready', 'ready']
    .map((status, i) => [
      '## T-000' + (i + 1) + ' · Major · Request boundary fixture',
      '- type: bug',
      '- status: ' + status,
      '- created: 2026-01-01 00:00:00',
      '- closed: —',
      '- briefs: ',
    ].join('\n')).join('\n\n');
  fs.writeFileSync(backlog, '# Backlog\n\n' + fixture + '\n');
  server = await startBoard(root, { NODE_OPTIONS: `--require "${preload}"`, BRIEFBOARD_FAULT: 'async-continuations' });
});

after(async () => {
  if (server) {
    await server.stop();
    await server.drained();
  }
});

async function request(route, method = 'GET') {
  const start = Date.now();
  try {
    const res = await fetch(server.baseUrl + route, { method, timeoutMs: answerBudgetMs });
    return { res, text: await res.text(), elapsedMs: Date.now() - start };
  } catch (error) {
    throw new Error(`${method} ${route} did not settle after ${Date.now() - start} ms: ${error.message}`, { cause: error });
  }
}

function assertNoDetails({ res, text }) {
  const response = [res.status, ...res.headers, text].join('\n');
  for (const internal of [secret, 'planted', '/srv/briefboard/private', 'secret-module.js']) {
    assert.ok(!response.includes(internal), response);
  }
}

function assertUnexpected(answer) {
  assert.equal(answer.res.status, 500, answer.text);
  assert.equal(answer.res.headers.get('cache-control'), 'no-store');
  assert.equal(answer.res.headers.get('connection'), 'close');
  assert.deepEqual(JSON.parse(answer.text), { error: fallbackMessage });
  assertNoDetails(answer);
}

function storedStatus(id) {
  return parseBacklog(fs.readFileSync(backlog, 'utf8')).find((task) => task.id === id).status;
}

it('settles a throw in the Git success continuation and still serves the board (T-0553)', async (t) => {
  const answer = await request('/api/git/T-0001');
  assertUnexpected(answer);
  const healthy = await request('/api/board');
  assert.equal(healthy.res.status, 200, healthy.text);
  assert.equal(JSON.parse(healthy.text).tasks.length, 8);
  t.diagnostic(`failed continuation settled in ${answer.elapsedMs} ms, healthy board in ${healthy.elapsedMs} ms`);
});

it('ends an async response whose headers were sent without adding a body (T-0553)', async () => {
  const answer = await request('/api/git/T-0002');
  assert.equal(answer.res.status, 200);
  assert.equal(answer.res.headers.get('cache-control'), 'no-store');
  assert.equal(answer.text, '');
  assertNoDetails(answer);
});

it('leaves a completed async response whole (T-0553)', async () => {
  const answer = await request('/api/git/T-0003');
  assert.equal(answer.res.status, 200);
  assert.equal(answer.res.headers.get('cache-control'), 'no-store');
  assert.equal(JSON.parse(answer.text).id, 'T-0003');
  assertNoDetails(answer);
});

it('settles the nested resume response without changing the task (T-0553)', async () => {
  const beforeResume = fs.readFileSync(backlog, 'utf8');
  assertUnexpected(await request('/api/task/T-0004/resume', 'POST'));
  assert.equal(fs.readFileSync(backlog, 'utf8'), beforeResume);
});

it('keeps the established base response if the post-write reply fails before headers (T-0553)', async () => {
  const answer = await request('/api/task/T-0005/open', 'POST');
  assert.equal(answer.res.status, 200, answer.text);
  const body = JSON.parse(answer.text);
  assert.equal(body.ok, true);
  assert.equal(body.id, 'T-0005');
  assert.equal(body.status, 'open');
  assert.ok(!Object.hasOwn(body, 'session'));
  assert.equal(storedStatus('T-0005'), 'open');
});

it('settles a failing post-write fallback and keeps the committed change (T-0553)', async () => {
  assertUnexpected(await request('/api/task/T-0006/open', 'POST'));
  assert.equal(storedStatus('T-0006'), 'open');
});

it('preserves Git GET and HEAD and the tagged source rejection (T-0553)', async () => {
  const get = await request('/api/git/T-0007');
  const head = await request('/api/git/T-0007', 'HEAD');
  assert.equal(get.res.status, 200);
  assert.equal(head.res.status, 200);
  assert.equal(JSON.parse(get.text).id, 'T-0007');
  assert.equal(head.text, '');
  for (const answer of [get, head]) assert.equal(answer.res.headers.get('cache-control'), 'no-store');

  const rejection = await request('/api/git/T-0008');
  assert.equal(rejection.res.status, 409, rejection.text);
  assert.deepEqual(JSON.parse(rejection.text), { error: 'fixture lookup refused', reason: 'fixture-refusal' });
  assert.equal(rejection.res.headers.get('cache-control'), null);
});

it('keeps the diagnostic on the server and no promise failure reaches the process handler (T-0553)', async () => {
  await server.stop();
  await server.drained();
  const stderr = server.out().stderr;
  assert.match(stderr, /unhandled throw while answering GET \/api\/git\/T-0001/);
  assert.match(stderr, /unhandled throw while answering POST \/api\/task\/T-0004\/resume/);
  assert.match(stderr, /unhandled throw while answering POST \/api\/task\/T-0006\/open/);
  assert.ok(stderr.includes(secret));
  assert.match(stderr, /plantedFrame/);
  assert.doesNotMatch(stderr, /uncaughtException|ERR_HTTP_HEADERS_SENT|ERR_STREAM_(WRITE_AFTER_END|ALREADY_FINISHED)/);
});
