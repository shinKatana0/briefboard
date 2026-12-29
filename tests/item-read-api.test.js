'use strict';

// GET /api/item — the read side of the external item boundary (Track B, B-05,
// T-0489, refinement decision 1). There was no read route at all before this
// card; POST /api/item (tests/item-api.test.js) is the write side and is not
// duplicated here.
//
// What is asserted here is everything true only of the GET route: that it
// reuses the loopback guard rather than an exemption from it, that it is
// read-only (writes nothing, ever, whatever the request looks like), that it
// answers what readItems() reads (class already derived, revisions marked), and
// that a caller cannot write through it — there is no body it reads and no
// action it performs beyond a read.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { fetch, DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { readJson, answerOf } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
const { SCHEMA_VERSION, itemsPathFor, acceptItem, readItems } = require('../server/items.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

const activeServers = [];
const activeRoots = [];

function makeRoot() {
  const root = tempDir('briefboard-item-read-api-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), BACKLOG_FIXTURE);
  return root;
}

async function setup(env) {
  const root = makeRoot();
  const server = await startBoard(root, env);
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

function getItems(server, { headers = {} } = {}) {
  return fetch(server.baseUrl + '/api/item', { method: 'GET', headers });
}

/** A non-loopback IPv4 address of this machine, or null when it has none. */
function externalIPv4() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return null;
}

describe('GET /api/item answers what readItems() reads (T-0489)', () => {
  it('answers an empty list against a store that does not exist yet', async () => {
    const { server, backlog } = await setup();
    assert.ok(!fs.existsSync(itemsPathFor(backlog)), 'the fixture already has a store; nothing was proved');
    const res = await getItems(server);
    assert.strictEqual(res.status, 200, answerOf(res));
    const body = await readJson(res);
    assert.deepStrictEqual(body, { items: [], unreadable: 0 });
  });

  it('answers an item accepted directly against the store, class derived', async () => {
    const { server, backlog } = await setup();
    acceptItem(backlog, validItem({ evidence: [{ type: 'git', ref: 'a1b2c3d' }, { type: 'ai', ref: 'a hunch' }] }));

    const res = await getItems(server);
    assert.strictEqual(res.status, 200, answerOf(res));
    const body = await readJson(res);
    assert.strictEqual(body.unreadable, 0);
    assert.strictEqual(body.items.length, 1);
    const [item] = body.items;
    assert.strictEqual(item.producer, 'nightly-checks');
    assert.strictEqual(item.item_id, 'run-2026-08-28-0001');
    assert.deepStrictEqual(item.evidence.map((e) => e.class), ['OBSERVED', 'AI_INFERRED']);
    assert.strictEqual(item.current, true);
  });

  it('marks an earlier revision of the same pair superseded, and the latest current (T-0490)', async () => {
    const { server, backlog } = await setup();
    acceptItem(backlog, validItem({ statement: 'v1' }));
    acceptItem(backlog, validItem({ statement: 'v2' }));

    const res = await getItems(server);
    const body = await readJson(res);
    assert.strictEqual(body.items.length, 2);
    assert.deepStrictEqual(
      body.items.map((it) => [it.statement, it.current]),
      [
        ['v1', false],
        ['v2', true],
      ]
    );
  });

  it('preserves an unknown field, readable in `raw`, exactly as readItems() reads it directly', async () => {
    const { server, backlog } = await setup();
    acceptItem(backlog, validItem({ souvenir: { keep: 'me' } }));

    const res = await getItems(server);
    const body = await readJson(res);
    assert.deepStrictEqual(body.items[0].foreign, ['souvenir']);
    assert.deepStrictEqual(body.items[0].raw.souvenir, { keep: 'me' });
    // Same shape the store itself hands back — the route adds no transform.
    assert.deepStrictEqual(body.items, readItems(backlog).items);
  });

  it('carries the residual-context reading, and the two cases apart (T-0518)', async () => {
    const { server, backlog } = await setup();
    // Declared: the envelope's own keys were consumed, the producer's were not.
    acceptItem(
      backlog,
      validItem({
        item_id: 'declared',
        context: { kind: 'attention-item', category: 'informational', why: 'a reason', runner: 'somewhere else' },
      })
    );
    // Undeclared: nothing was read out of it, so nothing is subtracted — and
    // `category` here is the producer's own field, not the convention's.
    acceptItem(backlog, validItem({ item_id: 'undeclared', context: { category: 'a producer word', runner: 'elsewhere' } }));

    const body = await readJson(await getItems(server));
    const byId = Object.fromEntries(body.items.map((it) => [it.item_id, it]));
    assert.deepStrictEqual(byId.declared.context_residual, ['runner']);
    assert.deepStrictEqual(byId.undeclared.context_residual, ['category', 'runner']);
    // A reading beside the context, never instead of it: both records still
    // carry every key they arrived with, in `context` and in `raw`.
    assert.deepStrictEqual(Object.keys(byId.declared.context), ['kind', 'category', 'why', 'runner']);
    assert.deepStrictEqual(Object.keys(byId.declared.raw.context), ['kind', 'category', 'why', 'runner']);
    // And it is derived, not stored: the file the route read holds no such key.
    assert.ok(!fs.readFileSync(itemsPathFor(backlog), 'utf8').includes('context_residual'));
  });
});

describe('GET /api/item is read-only (T-0489)', () => {
  it('writes nothing: doc/items.md and doc/backlog.md are untouched by any number of reads', async () => {
    const { server, backlog } = await setup();
    acceptItem(backlog, validItem());
    const itemsPath = itemsPathFor(backlog);
    const before = fs.readFileSync(itemsPath);
    const backlogBefore = fs.readFileSync(backlog);

    for (let i = 0; i < 3; i++) {
      const res = await getItems(server);
      assert.strictEqual(res.status, 200, answerOf(res));
    }

    assert.ok(fs.readFileSync(itemsPath).equals(before), 'a GET rewrote doc/items.md');
    assert.ok(fs.readFileSync(backlog).equals(backlogBefore), 'a GET rewrote doc/backlog.md');
  });

  it('takes no body: a request that sends one is answered exactly like one that does not', async () => {
    const { server, backlog } = await setup();
    acceptItem(backlog, validItem());
    const res = await fetch(server.baseUrl + '/api/item', {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.strictEqual(res.status, 200, answerOf(res));
    const body = await readJson(res);
    assert.strictEqual(body.items.length, 1);
  });

  it('answers 405 for a method neither GET nor POST', async () => {
    const { server } = await setup();
    const res = await fetch(server.baseUrl + '/api/item', { method: 'DELETE' });
    assert.strictEqual(res.status, 405, answerOf(res));
  });

  it('a cross-origin GET is still answered — a browser\'s own same-origin policy is what keeps a page from reading it, not this route', async () => {
    // Unlike POST /api/item, sameOrigin() is deliberately not enforced on the
    // read side (see the comment in server/server.js above this route): a GET
    // changes nothing, so there is nothing here for a CSRF guard to protect
    // against. This test pins that decision so a future "harden the read route"
    // patch has to change it on purpose rather than by accident.
    const { server, backlog } = await setup();
    acceptItem(backlog, validItem());
    const res = await getItems(server, { headers: { Origin: 'http://evil.example' } });
    assert.strictEqual(res.status, 200, answerOf(res));
  });
});

describe('GET /api/item is loopback-only, the same guard the write side carries (T-0489)', () => {
  it('refuses a request that did not come from a loopback address', async (t) => {
    const external = externalIPv4();
    if (!external) {
      t.skip('no non-loopback IPv4 interface on this machine');
      return;
    }
    const { server, backlog } = await setup({ AGENTBOARD_HOST: '0.0.0.0' });
    acceptItem(backlog, validItem());
    const res = await fetch(`http://${external}:${server.port}/api/item`, { method: 'GET' });
    assert.strictEqual(res.status, 403, answerOf(res));
    assert.match((await readJson(res)).error, /loopback/, 'refused, but not as a non-loopback caller');
  });

  it('still answers over loopback on that same public bind', async (t) => {
    if (!externalIPv4()) {
      t.skip('no non-loopback IPv4 interface on this machine');
      return;
    }
    const { server, backlog } = await setup({ AGENTBOARD_HOST: '0.0.0.0' });
    acceptItem(backlog, validItem());
    const res = await getItems(server);
    assert.strictEqual(res.status, 200, answerOf(res));
  });
});
