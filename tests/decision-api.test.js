'use strict';

// POST and GET /api/decision — the route to the durable human decision (T-0509).
//
// server/decisions.js and `tools/task.mjs decision-record` are already covered
// by tests/decision-record.test.js and are not duplicated here. What is asserted
// here is everything true only of the ROUTE: that it reuses /api/item's guards
// rather than an exemption from them, that it validates nothing of its own, that
// it writes through appendDecision() and touches doc/backlog.md never, and above
// all that THE ACTOR IS GIVEN — a call naming nobody is refused for that even
// when it is also wrong in some other way, and there is nothing on this route
// for an actor to fall back to.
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
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { stripProse } = require('./helpers/js-source.js');
const { decisionsPathFor, readDecisions, buildDecisionRecord } = require('../server/decisions.js');
const { SCHEMA_VERSION, acceptItem, readItems } = require('../server/items.js');

const ROOT = path.join(__dirname, '..');
const SERVER_SOURCE = fs.readFileSync(path.join(ROOT, 'server', 'server.js'), 'utf8');

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

const activeServers = [];
const activeRoots = [];

function makeRoot() {
  const root = tempDir('briefboard-decision-api-');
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

function post(server, body, { headers = {}, raw = false, method = 'POST' } = {}) {
  return fetch(server.baseUrl + '/api/decision', {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: raw ? body : JSON.stringify(body),
    timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
  });
}

function get(server, { headers = {} } = {}) {
  return fetch(server.baseUrl + '/api/decision', { method: 'GET', headers });
}

function decision(over = {}) {
  return {
    actor: 'a person, named on the call',
    subject: { kind: 'item', id: 'ny-0001' },
    type: 'approve',
    reason: 'looked at it and said so',
    ...over,
  };
}

/** How many fenced blocks the store holds. */
function blockCount(file) {
  if (!fs.existsSync(file)) return 0;
  return (fs.readFileSync(file, 'utf8').match(/^```json$/gm) || []).length;
}

function externalIPv4() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return null;
}

describe('POST /api/decision records through appendDecision() (T-0509)', () => {
  it('answers 201 with the record as written, and the store grows by exactly one block', async () => {
    const { server, backlog } = await setup();
    const file = decisionsPathFor(backlog);
    const backlogBefore = fs.readFileSync(backlog);

    const res = await post(server, decision({ context: 'the item, as the board read it' }));
    assert.strictEqual(res.status, 201, answerOf(res));
    const body = await readJson(res);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.file, 'decisions.md');
    assert.deepStrictEqual(body.decision.subject, { kind: 'item', id: 'ny-0001' });
    assert.strictEqual(body.decision.actor, 'a person, named on the call');
    assert.strictEqual(body.decision.type, 'approve');
    assert.match(body.decision.recorded, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    assert.strictEqual(blockCount(file), 1);
    // What the route answered is what the store holds, field for field.
    const [stored] = readDecisions(backlog).decisions;
    assert.deepStrictEqual(stored.raw, body.decision);
    // Recording a decision is not a lifecycle transition and never writes the
    // backlog — the property TRACK-B.md §6 calls "no second lifecycle authority".
    assert.ok(fs.readFileSync(backlog).equals(backlogBefore), 'recording a decision rewrote doc/backlog.md');
  });

  it('accepts the CLI\'s string form of a subject, through the same parseSubject()', async () => {
    const { server, backlog } = await setup();
    const res = await post(server, decision({ subject: 'item:ny-0001' }));
    assert.strictEqual(res.status, 201, answerOf(res));
    assert.deepStrictEqual(readDecisions(backlog).decisions[0].subject, { kind: 'item', id: 'ny-0001' });
  });

  it('records a decision about the very id the read shape names', async () => {
    // The end this card exists for: what server/items.js puts on `subject_id` is
    // what this route accepts, with nothing in between reshaping it.
    const { server, backlog } = await setup();
    acceptItem(backlog, {
      schema_version: SCHEMA_VERSION,
      producer: 'north-yard-relay',
      item_id: 'ny-0001',
      statement: 'something happened somewhere else',
      context: { kind: 'attention-item', category: 'needs-decision' },
    });
    const [read] = readItems(backlog).items;
    const res = await post(server, decision({ subject: { kind: 'item', id: read.subject_id } }));
    assert.strictEqual(res.status, 201, answerOf(res));
    assert.strictEqual(readDecisions(backlog).decisions[0].subject.id, read.subject_id);
  });

  it('a second decision on the same subject appends, and both stay readable in order', async () => {
    const { server, backlog } = await setup();
    const file = decisionsPathFor(backlog);
    assert.strictEqual((await post(server, decision({ type: 'note', reason: 'first' }))).status, 201);
    const afterFirst = fs.readFileSync(file, 'utf8');
    assert.strictEqual((await post(server, decision({ type: 'reject', reason: 'second' }))).status, 201);

    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.startsWith(afterFirst.replace(/\s+$/, '')), 'the first record was rewritten by the second');
    assert.strictEqual(blockCount(file), 2);
    const { decisions } = readDecisions(backlog);
    assert.deepStrictEqual(decisions.map((d) => [d.type, d.reason]), [
      ['note', 'first'],
      ['reject', 'second'],
    ]);
  });

  it('an item id is opaque: one that looks like anything at all is accepted', async () => {
    const { server, backlog } = await setup();
    const res = await post(server, decision({ subject: 'item:anything:at:all' }));
    assert.strictEqual(res.status, 201, answerOf(res));
    // parseSubject splits on the FIRST colon, so the colons inside survive.
    assert.deepStrictEqual(readDecisions(backlog).decisions[0].subject, { kind: 'item', id: 'anything:at:all' });
  });
});

describe('POST /api/decision refuses an unnamed actor, and refuses it FIRST (T-0509)', () => {
  for (const [name, actor] of [
    ['no actor at all', undefined],
    ['an empty actor', ''],
    ['a whitespace-only actor', '   \t  '],
  ]) {
    it(`${name}: 400 / invalid-decision, and nothing is written`, async () => {
      const { server, backlog } = await setup();
      const res = await post(server, decision({ actor }));
      assert.strictEqual(res.status, 400, answerOf(res));
      const body = await readJson(res);
      assert.strictEqual(body.reason, 'invalid-decision');
      // The message is the one buildDecisionRecord() already gives, not a second
      // wording invented on the route.
      const expected = (() => {
        try {
          buildDecisionRecord(decision({ actor }));
        } catch (e) {
          return e.message;
        }
        throw new Error('buildDecisionRecord() accepted an unnamed actor');
      })();
      assert.strictEqual(body.error, expected);
      assert.ok(!fs.existsSync(decisionsPathFor(backlog)), 'a refused call created the store');
    });
  }

  it('a call wrong in two ways — no actor AND an unknown task — is refused for the actor', async () => {
    const { server, backlog } = await setup();
    const res = await post(server, decision({ actor: '', subject: 'task:T-9999' }));
    assert.strictEqual(res.status, 400, answerOf(res));
    const body = await readJson(res);
    assert.strictEqual(body.reason, 'invalid-decision');
    assert.match(body.error, /actor/, 'refused, but for the subject rather than for the actor');
    assert.ok(!fs.existsSync(decisionsPathFor(backlog)));
  });

  it('a type outside the three, and a subject kind that is not one, are refused the same way', async () => {
    const { server, backlog } = await setup();
    assert.strictEqual((await post(server, decision({ type: 'defer' }))).status, 400);
    assert.strictEqual((await post(server, decision({ subject: 'brief:T-0509-01' }))).status, 400);
    assert.strictEqual((await post(server, decision({ subject: 'item:' }))).status, 400);
    assert.ok(!fs.existsSync(decisionsPathFor(backlog)));
  });

  it('the route has no actor to fall back to: no environment, no user name, no git', () => {
    // The scan reads the route's own two regions rather than the whole file: a
    // 3000-line server naturally mentions process.env and git elsewhere, and a
    // check over all of it would be either vacuous or permanently red.
    const source = stripProse(SERVER_SOURCE);
    const handler = between(source, 'function handleRecordDecision', '\nfunction ');
    const route = between(source, "url.pathname === '/api/decision'", 'const actionMatch');
    for (const [label, region] of [['the handler', handler], ['the route', route]]) {
      assert.ok(region.length > 200, `${label} region was not extracted (${region.length} chars)`);
      for (const forbidden of [/process\.env/, /userInfo/, /\bos\./, /execSync/, /spawnSync/, /\bgit\b/, /USERNAME/]) {
        assert.ok(!forbidden.test(region), `${label} reaches for ${forbidden} to name an actor`);
      }
      // No default of any kind on the way in: the actor is read from the body
      // and from nothing else.
      assert.ok(!/actor[^,;)\n]*(\|\||\?\?)/.test(region), `${label} carries a default actor`);
    }
    assert.match(handler, /actor: body\.actor/, 'the handler no longer takes the actor from the body alone');
  });
});

/** The slice of `text` from the first marker up to the next one after it. */
function between(text, from, to) {
  const start = text.indexOf(from);
  assert.notStrictEqual(start, -1, `server/server.js no longer contains ${JSON.stringify(from)}`);
  const rest = text.slice(start);
  const end = rest.indexOf(to, from.length);
  return end === -1 ? rest : rest.slice(0, end);
}

describe('POST /api/decision on a subject this board owns (T-0509)', () => {
  it('a task the board does not have is 404 / no-task, and writes nothing', async () => {
    const { server, backlog } = await setup();
    const res = await post(server, decision({ subject: 'task:T-9999' }));
    assert.strictEqual(res.status, 404, answerOf(res));
    const body = await readJson(res);
    assert.strictEqual(body.reason, 'no-task');
    assert.ok(!fs.existsSync(decisionsPathFor(backlog)), 'a refused call created the store');
  });

  it('a task it does have is recorded', async () => {
    const { server, backlog } = await setup();
    const res = await post(server, decision({ subject: 'task:T-0001' }));
    assert.strictEqual(res.status, 201, answerOf(res));
    assert.deepStrictEqual(readDecisions(backlog).decisions[0].subject, { kind: 'task', id: 'T-0001' });
  });
});

describe('/api/decision carries /api/item\'s guards, asserted by driving it (T-0509)', () => {
  it('accepts a POST carrying neither Origin nor Referer — a producer is a script', async () => {
    const { server } = await setup();
    const res = await post(server, decision());
    assert.strictEqual(res.status, 201, answerOf(res));
  });

  it('refuses a foreign Origin with 403 and writes nothing', async () => {
    const { server, backlog } = await setup();
    const res = await post(server, decision(), { headers: { Origin: 'http://evil.example' } });
    assert.strictEqual(res.status, 403, answerOf(res));
    assert.ok(!fs.existsSync(decisionsPathFor(backlog)), 'a cross-origin post reached the store');
  });

  it('refuses a foreign Referer with 403', async () => {
    const { server } = await setup();
    const res = await post(server, decision(), { headers: { Referer: 'http://evil.example/page' } });
    assert.strictEqual(res.status, 403, answerOf(res));
  });

  it('refuses a declared Content-Type that is not application/json with 415', async () => {
    const { server, backlog } = await setup();
    const res = await post(server, JSON.stringify(decision()), {
      raw: true,
      headers: { 'Content-Type': 'text/plain' },
    });
    assert.strictEqual(res.status, 415, answerOf(res));
    assert.ok(!fs.existsSync(decisionsPathFor(backlog)));
  });

  it('refuses a body that is not JSON, and one that is not an object', async () => {
    const { server, backlog } = await setup();
    assert.strictEqual((await post(server, '{ not json', { raw: true })).status, 400);
    assert.strictEqual((await post(server, '[1, 2, 3]', { raw: true })).status, 400);
    assert.ok(!fs.existsSync(decisionsPathFor(backlog)));
  });

  it('refuses a method that is neither POST nor GET with 405', async () => {
    const { server } = await setup();
    const res = await post(server, null, { method: 'DELETE', raw: true });
    assert.strictEqual(res.status, 405, answerOf(res));
  });
});

describe('GET /api/decision reads the store and creates nothing (T-0509)', () => {
  it('answers an empty list for a project that has no store, without making one', async () => {
    const { server, backlog } = await setup();
    assert.ok(!fs.existsSync(decisionsPathFor(backlog)), 'the fixture already has a store; nothing was proved');
    const res = await get(server);
    assert.strictEqual(res.status, 200, answerOf(res));
    assert.deepStrictEqual(await readJson(res), { decisions: [], unreadable: 0 });
    assert.ok(!fs.existsSync(decisionsPathFor(backlog)), 'a read created doc/decisions.md');
  });

  it('answers both records of a subject in record order, as readDecisions() reads them', async () => {
    const { server, backlog } = await setup();
    await post(server, decision({ type: 'note', reason: 'first' }));
    await post(server, decision({ type: 'reject', reason: 'second' }));
    const res = await get(server);
    assert.strictEqual(res.status, 200, answerOf(res));
    const body = await readJson(res);
    assert.strictEqual(body.unreadable, 0);
    assert.deepStrictEqual(body.decisions.map((d) => d.reason), ['first', 'second']);
    // The route adds no transform of its own.
    assert.deepStrictEqual(body.decisions, readDecisions(backlog).decisions);
  });

  it('answers no-store, so a board tab cannot show a decision that has been superseded', async () => {
    const { server } = await setup();
    const res = await get(server);
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  });

  it('is still answered cross-origin: a GET changes nothing, exactly as GET /api/item', async () => {
    const { server } = await setup();
    const res = await get(server, { headers: { Origin: 'http://evil.example' } });
    assert.strictEqual(res.status, 200, answerOf(res));
  });
});

describe('/api/decision is loopback-only, both ways (T-0509)', () => {
  it('refuses a POST that did not come from a loopback address', async (t) => {
    const external = externalIPv4();
    if (!external) {
      t.skip('no non-loopback IPv4 interface on this machine');
      return;
    }
    const { server, backlog } = await setup({ AGENTBOARD_HOST: '0.0.0.0' });
    const res = await fetch(`http://${external}:${server.port}/api/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(decision()),
    });
    assert.strictEqual(res.status, 403, answerOf(res));
    assert.match((await readJson(res)).error, /loopback/, 'refused, but not as a non-loopback caller');
    assert.ok(!fs.existsSync(decisionsPathFor(backlog)), 'a non-loopback post reached the store');
  });

  it('refuses a GET that did not come from a loopback address', async (t) => {
    const external = externalIPv4();
    if (!external) {
      t.skip('no non-loopback IPv4 interface on this machine');
      return;
    }
    const { server } = await setup({ AGENTBOARD_HOST: '0.0.0.0' });
    const res = await fetch(`http://${external}:${server.port}/api/decision`, { method: 'GET' });
    assert.strictEqual(res.status, 403, answerOf(res));
    assert.match((await readJson(res)).error, /loopback/);
  });
});
