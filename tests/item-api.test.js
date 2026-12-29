'use strict';

// The external item boundary: POST /api/item (Track B, B-01, T-0485). Each test
// spawns a real `node server/server.js` against a throwaway AGENTBOARD_ROOT, so
// the real project's doc/ files are never touched.
//
// The contract and the store are tests/item-contract.test.js; what is asserted
// here is everything that is true only of the boundary — that it reuses the two
// CSRF guards rather than asking for an exemption from them, that it is
// loopback-only, that it takes the backlog's own lock, and that a producer
// holding none of briefboard's code can reach it.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// `fetch` shadows the global one on purpose: bounded, so no request here can
// hang the run (T-0124).
const { fetch, DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { readJson, answerOf } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
const { parseBacklog } = require('../server/parser.js');
const { SCHEMA_VERSION, itemsPathFor, readItems } = require('../server/items.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');

const CLI_PATH = path.join(__dirname, '..', 'tools', 'task.mjs');
const PRODUCER = path.join(__dirname, 'fixtures', 'item-producer.mjs');

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

const activeServers = [];
const activeRoots = [];

function makeRoot(backlog = BACKLOG_FIXTURE) {
  const root = tempDir('briefboard-item-api-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), backlog);
  return root;
}

async function setup(backlog, env) {
  const root = makeRoot(backlog);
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

function postItem(server, body, { raw = false, headers = {}, method = 'POST' } = {}) {
  return fetch(server.baseUrl + '/api/item', {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: method === 'POST' ? (raw ? body : JSON.stringify(body)) : undefined,
  });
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

describe('POST /api/item accepts an item from a producer that is not this board (T-0485)', () => {
  it('persists what a fixture holding none of briefboard\'s code submits', async () => {
    const { server, backlog } = await setup();
    const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);

    const item = validItem({ statement: 'a producer that imports nothing was here' });
    const { status, body } = await submitItem(server.baseUrl, item, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });

    assert.strictEqual(status, 201, JSON.stringify(body));
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.producer, item.producer);
    assert.strictEqual(body.item_id, item.item_id);

    const stored = readItems(backlog);
    assert.strictEqual(stored.unreadable, 0);
    assert.strictEqual(stored.items.length, 1);
    assert.strictEqual(stored.items[0].statement, item.statement);
    assert.match(fs.readFileSync(itemsPathFor(backlog), 'utf8'), /a producer that imports nothing was here/);
  });

  // The fixture is only a producer if it is one: a require of the board's own
  // modules would let it persist an item and prove nothing about whether
  // something outside briefboard could.
  it('and that fixture imports nothing from server/ or tools/', () => {
    const source = fs.readFileSync(PRODUCER, 'utf8');
    for (const m of source.matchAll(/(?:^|[^\w.])(?:import|require)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      assert.ok(
        m[1].startsWith('node:'),
        `the producer fixture reaches for ${m[1]}; it may hold nothing but the standard library`
      );
    }
    assert.ok(/from 'node:http'/.test(source), 'the producer must still speak HTTP; this scan reads its imports');
  });

  it('answers the derived class of every evidence entry, never the one it was handed', async () => {
    const { server } = await setup();
    const res = await postItem(
      server,
      validItem({
        evidence: [
          { type: 'report', ref: 'a claim', class: 'OBSERVED' },
          { type: 'git', ref: 'a1b2c3d' },
          { type: 'telepathy', ref: 'a hunch' },
        ],
      })
    );
    assert.strictEqual(res.status, 201, answerOf(res));
    const body = await readJson(res);
    assert.deepStrictEqual(
      body.evidence.map((e) => e.class),
      ['REPORTED', 'OBSERVED', 'UNKNOWN']
    );
  });

  it('refuses a version it does not understand, naming both, and stores nothing', async () => {
    const { server, backlog } = await setup();
    const res = await postItem(server, validItem({ schema_version: 99 }));
    assert.strictEqual(res.status, 400, answerOf(res));
    const body = await readJson(res);
    assert.strictEqual(body.reason, 'unknown-schema-version');
    assert.match(body.error, /99/);
    assert.match(body.error, new RegExp(`understands .*${SCHEMA_VERSION}`));
    assert.ok(!fs.existsSync(itemsPathFor(backlog)), 'a refused item created the store');
  });

  it('preserves an unknown field through the boundary, readable afterwards', async () => {
    const { server, backlog } = await setup();
    const res = await postItem(server, validItem({ souvenir: { keep: 'me' } }));
    assert.strictEqual(res.status, 201, answerOf(res));

    const [stored] = readItems(backlog).items;
    assert.deepStrictEqual(stored.foreign, ['souvenir']);
    assert.deepStrictEqual(stored.raw.souvenir, { keep: 'me' });
  });
});

describe('POST /api/item answers 200 for a duplicate and 201 for a fresh revision (T-0490)', () => {
  it('answers 201 for the first delivery of an item and 200 for an identical redelivery', async () => {
    const { server, backlog } = await setup();
    const item = validItem();

    const first = await postItem(server, item);
    assert.strictEqual(first.status, 201, answerOf(first));
    const firstBody = await readJson(first);
    assert.strictEqual(firstBody.duplicate, false);

    const second = await postItem(server, item);
    assert.strictEqual(second.status, 200, answerOf(second));
    const secondBody = await readJson(second);
    assert.strictEqual(secondBody.duplicate, true);
    assert.strictEqual(secondBody.received, firstBody.received);
    assert.strictEqual(readItems(backlog).items.length, 1, 'a redelivery over HTTP created a second record');
  });

  it('still answers 201 for a same-pair delivery whose content differs — a new revision, not a duplicate', async () => {
    const { server, backlog } = await setup();
    await postItem(server, validItem({ statement: 'v1' }));

    const res = await postItem(server, validItem({ statement: 'v2' }));
    assert.strictEqual(res.status, 201, answerOf(res));
    const body = await readJson(res);
    assert.strictEqual(body.duplicate, false);
    assert.strictEqual(readItems(backlog).items.length, 2);
  });
});

describe('POST /api/item creates no task and moves none (T-0485)', () => {
  it('leaves doc/backlog.md byte-identical, compared before and after', async () => {
    const { server, backlog } = await setup();
    const before = fs.readFileSync(backlog);
    const tasksBefore = parseBacklog(before.toString('utf8')).map((t) => [t.id, t.status]);

    for (const n of [1, 2, 3]) {
      const res = await postItem(server, validItem({ item_id: `run-${n}` }));
      assert.strictEqual(res.status, 201, answerOf(res));
    }

    const after = fs.readFileSync(backlog);
    assert.ok(before.equals(after), 'accepting an item rewrote doc/backlog.md');
    assert.deepStrictEqual(parseBacklog(after.toString('utf8')).map((t) => [t.id, t.status]), tasksBefore);
    assert.strictEqual(readItems(backlog).items.length, 3);
  });

  it('leaves `task.mjs validate` passing, with no item read as a broken task', async () => {
    const { root, server, backlog } = await setup();
    const res = await postItem(server, validItem());
    assert.strictEqual(res.status, 201, answerOf(res));

    const out = spawnSync(process.execPath, [CLI_PATH, 'validate'], {
      cwd: root,
      env: { ...process.env, AGENTBOARD_ROOT: root },
      encoding: 'utf8',
      windowsHide: true,
      timeout: DEFAULT_FETCH_TIMEOUT_MS,
    });
    const said = `${out.stdout}${out.stderr}`;
    assert.strictEqual(out.status, 0, said);
    assert.ok(!/item/i.test(said), `validate reported something about the items: ${said}`);
    assert.ok(fs.existsSync(itemsPathFor(backlog)), 'the fixture stored no item, so validate proved nothing');
  });
});

describe('POST /api/item reuses the guards rather than an exemption from them (T-0485)', () => {
  // The measured premise this card rests on: a producer that is a script sends
  // neither header and is allowed through, while a page in the user's browser
  // always sends Origin and is not. Neither guard was modified to make that so.
  it('accepts a request carrying neither Origin nor Referer', async () => {
    const { server } = await setup();
    const res = await postItem(server, validItem());
    assert.strictEqual(res.status, 201, answerOf(res));
  });

  it('refuses a foreign Origin with 403 and stores nothing', async () => {
    const { server, backlog } = await setup();
    const res = await postItem(server, validItem(), { headers: { Origin: 'http://evil.example' } });
    assert.strictEqual(res.status, 403, answerOf(res));
    assert.ok(!fs.existsSync(itemsPathFor(backlog)), 'a cross-origin post reached the store');
  });

  it('refuses a foreign Referer with 403', async () => {
    const { server } = await setup();
    const res = await postItem(server, validItem(), { headers: { Referer: 'http://evil.example/page' } });
    assert.strictEqual(res.status, 403, answerOf(res));
  });

  it('refuses a declared Content-Type that is not application/json with 415', async () => {
    const { server } = await setup();
    const res = await postItem(server, JSON.stringify(validItem()), {
      raw: true,
      headers: { 'Content-Type': 'text/plain' },
    });
    assert.strictEqual(res.status, 415, answerOf(res));
  });

  it('refuses a method that is neither POST nor GET with 405', async () => {
    // GET is no longer refused here (T-0489: it is the read side, tested in
    // tests/item-read-api.test.js) - this pins the method this route still
    // has no case for at all.
    const { server } = await setup();
    const res = await postItem(server, null, { method: 'DELETE' });
    assert.strictEqual(res.status, 405, answerOf(res));
  });

  it('refuses a body that is not JSON, and one that is not an object', async () => {
    const { server, backlog } = await setup();
    assert.strictEqual((await postItem(server, '{ not json', { raw: true })).status, 400);
    assert.strictEqual((await postItem(server, '[1, 2, 3]', { raw: true })).status, 400);
    assert.ok(!fs.existsSync(itemsPathFor(backlog)));
  });
});

describe('POST /api/item is loopback-only (T-0485)', () => {
  // The only way to produce a non-loopback peer address is to reach the board
  // over a real interface, so this needs a machine that has one. Where there is
  // none (a CI container with loopback only) the guard itself is still covered
  // by tests/loopback.test.js — the same split /api/shutdown's test makes.
  it('refuses a request that did not come from a loopback address', async (t) => {
    const external = externalIPv4();
    if (!external) {
      t.skip('no non-loopback IPv4 interface on this machine');
      return;
    }
    const { server, backlog } = await setup(undefined, { AGENTBOARD_HOST: '0.0.0.0' });
    const res = await fetch(`http://${external}:${server.port}/api/item`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validItem()),
    });
    assert.strictEqual(res.status, 403, answerOf(res));
    assert.match((await readJson(res)).error, /loopback/, 'refused, but not as a non-loopback caller');
    assert.ok(!fs.existsSync(itemsPathFor(backlog)), 'a request from the network reached the store');
  });

  it('still accepts the same item over loopback on that same public bind', async (t) => {
    if (!externalIPv4()) {
      t.skip('no non-loopback IPv4 interface on this machine');
      return;
    }
    const { server } = await setup(undefined, { AGENTBOARD_HOST: '0.0.0.0' });
    const res = await postItem(server, validItem());
    assert.strictEqual(res.status, 201, answerOf(res));
  });
});

describe('POST /api/item writes under the backlog\'s own lock (T-0485)', () => {
  // Held, not simulated: the file below IS the mutex updateBacklog() takes, and
  // the board's answer names doc/backlog.md as the thing it could not get. A
  // write going through a lock of its own would not have waited for this one.
  it('waits on doc/backlog.md.lock and answers 503 when it cannot have it', async () => {
    const { server, backlog } = await setup();
    const lock = backlog + '.lock';
    fs.writeFileSync(lock, `123456 ${Date.now()}\n`); // fresh and foreign: not stale, not ours
    // The same 1 s touch tests/lock.test.js uses, for the same measured reason
    // (T-0207): withFileLock steals a lock whose file is older than
    // LOCK_STALE_MS (10 s), so under load an untouched lock ages out and the
    // write goes through where the test wanted it refused.
    const keepFresh = setInterval(() => {
      const now = new Date();
      try {
        fs.utimesSync(lock, now, now);
      } catch {
        /* the test is over and the lock is gone */
      }
    }, 1000);
    try {
      const res = await postItem(server, validItem());
      assert.strictEqual(res.status, 503, answerOf(res));
      assert.match((await readJson(res)).error, /doc[/\\]backlog\.md is busy/, 'refused, but not on the backlog lock');
      assert.ok(!fs.existsSync(itemsPathFor(backlog)), 'a write happened without the lock');
    } finally {
      clearInterval(keepFresh);
      fs.rmSync(lock, { force: true });
    }
  });

  it('and goes through the moment the lock is free', async () => {
    const { server, backlog } = await setup();
    const res = await postItem(server, validItem());
    assert.strictEqual(res.status, 201, answerOf(res));
    assert.ok(!fs.existsSync(backlog + '.lock'), 'the item write left the backlog lock behind');
  });
});
