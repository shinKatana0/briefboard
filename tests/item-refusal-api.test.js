'use strict';

// The HTTP half of the refusal surface (Track B, B-02, T-0486). What
// tests/item-refusal.test.js proves against acceptItem() directly, this file
// proves against a real `node server/server.js`, for the two things that only
// exist at the transport: the 16 KB body cap (readJsonBody(), server/server.js)
// and the shape a refusal takes once it has crossed HTTP — a status code, a
// stable `reason`, a sentence, and `Connection: close` on a 413 because the
// client may still be sending.
//
// The validation vocabulary itself — every category, every code, every
// sentence — is exhaustively covered without a server in the way; this file
// does not repeat that table, only spot-checks that the boundary forwards it
// unchanged.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fetch } = require('./helpers/bounded.js');
const { readJson, answerOf } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
const { SCHEMA_VERSION, REFUSAL_REASONS, itemsPathFor, readItems } = require('../server/items.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

const activeServers = [];
const activeRoots = [];

function makeRoot(backlog = BACKLOG_FIXTURE) {
  const root = tempDir('briefboard-item-refusal-api-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), backlog);
  return root;
}

async function setup(backlog) {
  const root = makeRoot(backlog);
  const server = await startBoard(root);
  activeServers.push(server);
  return { root, server, backlog: path.join(root, 'doc', 'backlog.md') };
}

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

function validItem(over = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: 'nightly-checks',
    item_id: 'run-2026-08-28-0001',
    statement: 'the nightly check finished',
    evidence: [{ type: 'report', ref: 'the runner says so' }],
    context: { runner: 'somewhere else' },
    ...over,
  };
}

function postRaw(server, raw) {
  return fetch(server.baseUrl + '/api/item', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw,
  });
}

function postItem(server, body) {
  return postRaw(server, JSON.stringify(body));
}

function snapshot(backlogPath) {
  const store = itemsPathFor(backlogPath);
  return {
    store: fs.existsSync(store) ? fs.readFileSync(store) : null,
    backlog: fs.readFileSync(backlogPath),
  };
}

function assertNoTrace(backlogPath, before, what) {
  const after = snapshot(backlogPath);
  if (before.store === null) {
    assert.strictEqual(after.store, null, `${what} created doc/items.md`);
  } else {
    assert.ok(before.store.equals(after.store), `${what} changed doc/items.md`);
  }
  assert.ok(before.backlog.equals(after.backlog), `${what} changed doc/backlog.md`);
}

describe('POST /api/item inherits the board\'s one body cap, in both dimensions (T-0486)', () => {
  // No second cap is introduced anywhere in this diff (see the refinement note
  // on T-0486): both cases below go through the same MAX_BODY_BYTES check in
  // readJsonBody(), which counts raw bytes on the wire before anything is
  // parsed, so it cannot tell one enormous field from many small ones. What is
  // being proved is that this route really sits behind it, not a new number.
  it('refuses one field past 16 KB as too-large, with no partial write', async () => {
    const { server, backlog } = await setup();
    const before = snapshot(backlog);
    const huge = JSON.stringify(validItem({ statement: 'x'.repeat(64 * 1024) }));

    const res = await postRaw(server, huge);
    assert.strictEqual(res.status, 413, answerOf(res));
    assert.strictEqual(res.headers.get('connection'), 'close');
    const body = await readJson(res);
    assert.strictEqual(body.reason, REFUSAL_REASONS.TOO_LARGE);
    assert.ok(body.error.length > 0);

    assertNoTrace(backlog, before, 'an oversized single field');
  });

  it('refuses many small fields summing past 16 KB, the same way', async () => {
    const { server, backlog } = await setup();
    const before = snapshot(backlog);
    const context = {};
    for (let i = 0; i < 2000; i += 1) context[`k${i}`] = `field number ${i} carries a little text of its own`;
    const many = JSON.stringify(validItem({ context }));
    assert.ok(many.length > 16 * 1024, 'the fixture body is not actually oversized');

    const res = await postRaw(server, many);
    assert.strictEqual(res.status, 413, answerOf(res));
    assert.strictEqual(res.headers.get('connection'), 'close');
    const body = await readJson(res);
    assert.strictEqual(body.reason, REFUSAL_REASONS.TOO_LARGE);

    assertNoTrace(backlog, before, 'many small oversized fields');
  });

  it('accepts a body just under the cap, so the cap is on size and not on content', async () => {
    const { server } = await setup();
    const res = await postItem(server, validItem({ statement: 'x'.repeat(4000) }));
    assert.strictEqual(res.status, 201, answerOf(res));
  });
});

describe('POST /api/item names a refusal the same way whether the transport or the contract raised it (T-0486)', () => {
  it('answers malformed-payload for a body that is not parseable JSON', async () => {
    const { server, backlog } = await setup();
    const before = snapshot(backlog);
    const res = await postRaw(server, '{ this is not json');
    assert.strictEqual(res.status, 400, answerOf(res));
    const body = await readJson(res);
    assert.strictEqual(body.reason, REFUSAL_REASONS.MALFORMED_PAYLOAD);
    assertNoTrace(backlog, before, 'unparseable JSON');
  });

  it('answers malformed-payload for a body that parses but is not an object', async () => {
    const { server } = await setup();
    const res = await postRaw(server, '[1, 2, 3]');
    assert.strictEqual(res.status, 400, answerOf(res));
    assert.strictEqual((await readJson(res)).reason, REFUSAL_REASONS.MALFORMED_PAYLOAD);
  });

  // One representative each for the three codes the contract itself raises
  // (unknown-schema-version already has HTTP coverage in item-api.test.js); the
  // full table of cases lives in item-refusal.test.js and is not repeated here.
  for (const c of [
    { what: 'a missing field', reason: 'missing-field', item: () => { const i = validItem(); delete i.producer; return i; } },
    { what: 'an empty field', reason: 'empty-field', item: () => validItem({ producer: '   ' }) },
    { what: 'a wrongly typed field', reason: 'wrong-type', item: () => validItem({ producer: 7 }) },
  ]) {
    it(`forwards ${c.reason} for ${c.what}, unchanged, and stores nothing`, async () => {
      const { server, backlog } = await setup();
      const before = snapshot(backlog);
      const res = await postItem(server, c.item());
      assert.strictEqual(res.status, 400, answerOf(res));
      const body = await readJson(res);
      assert.strictEqual(body.reason, c.reason);
      assert.match(body.error, /producer/);
      assertNoTrace(backlog, before, c.what);
    });
  }
});

describe('a hostile string crosses the boundary and comes back exactly as sent (T-0486)', () => {
  it('stores a script-tag statement verbatim, over real HTTP', async () => {
    const { server, backlog } = await setup();
    const hostile = '<script>alert(document.domain)</script> and a "quote" and a \'quote\'';
    const res = await postItem(server, validItem({ statement: hostile }));
    assert.strictEqual(res.status, 201, answerOf(res));

    const [stored] = readItems(backlog).items;
    assert.strictEqual(stored.statement, hostile);
  });
});
