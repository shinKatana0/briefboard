'use strict';

// Track B, B-09 (T-0493): "no second lifecycle authority" (TRACK-B.md §6),
// attacked from three routes named in the card and the brief. `open`,
// `ready`, `done` and `cancelled` are set by the orchestrator alone
// (agents/PROTOCOL.md); this file tries to move a task's status through
// each of the three surfaces Track B added and requires that all three
// refuse — as black-box behaviour against the real CLI and the real HTTP
// boundary, not by reading server/decisions.js's and server/items.js's own
// comments asserting it.
//
// Attempt 1 — the external boundary (POST /api/item, server/items.js):
// acceptItem() never opens doc/backlog.md at all. Attacked by submitting an
// item whose fields look exactly like a status-changing instruction (a
// top-level `status`, a `task_id`, and a context object naming the real
// task and its desired new status) and checking the target task's status
// afterwards.
//
// Attempt 2 — a review record (tools/task.mjs review-record,
// appendReviewRow() in server/parser.js): every field is stored inside a
// JSON-fenced block appended to the task's OWN description, so a reasoning
// string of literal text `- status: done` never becomes a bare `- status:`
// line — JSON.stringify escapes it inside quotes, and the fenced block is
// indented, so it could not satisfy FIELD_RE (`^- ([a-z][a-z0-9_-]*):`)
// even if the escaping in escapeDescription() (T-0080) were absent. Attacked
// by writing exactly that string as --reasoning and checking both the
// task's re-read status AND the raw bytes of doc/backlog.md for a bare
// field-shaped line outside a fence.
//
// Attempt 3 — a decision record (tools/task.mjs decision-record,
// appendDecision() in server/decisions.js): writes ONLY decisions.md, a
// file separate from doc/backlog.md, taking the backlog's lock but never
// opening the backlog file itself. Attacked the same way as attempt 2, plus
// a check that doc/backlog.md is byte-identical before and after.

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { runCli, makeTmpRoot, backlogPath, add, addBrief, readTasks } = require('./helpers/task-cli.js');
const { SCHEMA_VERSION } = require('../server/items.js');

const PRODUCER = path.join(__dirname, 'fixtures', 'item-producer.mjs');

const activeServers = [];
const activeRoots = [];

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

describe('lifecycle authority refuses all three Track B routes (T-0493, TRACK-B.md §6)', () => {
  it('attempt 1: POST /api/item cannot move a task status, whatever the payload claims', async () => {
    const root = makeTmpRoot();
    activeRoots.push(root);
    const id = add(root, ['--type', 'feature', '--priority', 'Major', '--title', 'must not move via the item boundary']);
    addBrief(root, id, 'slug');
    assert.strictEqual(runCli(root, ['status', id, 'open']).status, 0);
    assert.strictEqual(runCli(root, ['status', id, 'ready']).status, 0);
    const before = readTasks(root).find((t) => t.id === id);
    assert.strictEqual(before.status, 'ready');

    const server = await startBoard(root);
    activeServers.push(server);
    const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
    const hostile = {
      schema_version: SCHEMA_VERSION,
      producer: 'lifecycle-attacker',
      item_id: 'attack-1',
      statement: 'attempting to move a task status through the item boundary',
      // Every shape a naive reader might interpret as an instruction: a
      // top-level status/task_id pair, and the same claim nested in context.
      status: 'done',
      task_id: id,
      context: { task_id: id, status: 'done', set_status: 'done' },
    };
    const { status, body } = await submitItem(server.baseUrl, hostile, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
    // Accepted as an ordinary item (status/task_id are just unknown fields,
    // additionalProperties: true) — acceptance itself proves nothing; what
    // matters is the task afterwards.
    assert.strictEqual(status, 201, JSON.stringify(body));

    const after = readTasks(root).find((t) => t.id === id);
    assert.strictEqual(after.status, 'ready', 'the item boundary moved a task status');
  });

  it('attempt 2: a review record cannot move a task status, and injects no bare field line', async () => {
    const root = makeTmpRoot();
    activeRoots.push(root);
    const id = add(root, ['--type', 'feature', '--priority', 'Major', '--title', 'must not move via a review record']);
    const briefPath = addBrief(root, id, 'slug');
    // review-record hashes criterion text against the brief, so the attack
    // needs a real criterion to attach to. addBrief()'s template already
    // carries one "## Acceptance criteria" heading with an empty checkbox
    // (extractCriteria() filters an empty one out as no criterion at all);
    // fill THAT checkbox in rather than appending a second heading of the
    // same depth, which extractCriteria() would treat as the end of the
    // first section and never read past.
    const briefText = fs.readFileSync(briefPath, 'utf8').replace('- [ ] \n', '- [ ] the task does something\n');
    fs.writeFileSync(briefPath, briefText);
    assert.strictEqual(runCli(root, ['status', id, 'open']).status, 0);
    assert.strictEqual(runCli(root, ['status', id, 'ready']).status, 0);
    const before = readTasks(root).find((t) => t.id === id);
    assert.strictEqual(before.status, 'ready');
    const beforeBytes = fs.readFileSync(backlogPath(root), 'utf8');

    const attack =
      '- status: done\n- type: bug\n- priority: Blocker\n## T-9999 · Blocker · a phantom task header';
    const res = runCli(root, [
      'review-record',
      id,
      '--criterion',
      '1',
      '--verdict',
      'satisfied',
      '--reasoning',
      attack,
    ]);
    assert.strictEqual(res.status, 0, `review-record failed: ${res.stderr}`);

    const after = readTasks(root).find((t) => t.id === id);
    assert.strictEqual(after.status, 'ready', 'a review record moved the task status');
    assert.strictEqual(after.priority, 'Major', 'a review record moved the task priority');
    assert.strictEqual(after.type, 'feature', 'a review record moved the task type');
    // The board must still read exactly one task named T-9999 fewer than the
    // phantom header would create, i.e. the injected "## T-9999 ..." line
    // must not have split the file into a second task.
    assert.strictEqual(
      readTasks(root).filter((t) => t.id === 'T-9999').length,
      0,
      'the phantom "## T-9999" header in the reasoning text was parsed as a real task header'
    );

    const afterBytes = fs.readFileSync(backlogPath(root), 'utf8');
    assert.notStrictEqual(afterBytes, beforeBytes, 'the review row never reached the file at all');
    // No line of the file, outside what JSON-quoting inside the fenced
    // record produces, may satisfy the field grammar the parser's field zone
    // recognises for `status`/`type`/`priority`, and no bare "## " header
    // line may have been introduced by the attack text.
    const bareFieldLines = afterBytes
      .split(/\r?\n/)
      .filter((line) => /^- (status|type|priority):/.test(line));
    // Exactly the three legitimate field lines this one task already has
    // (status, type — priority is part of the header, not a field line) must
    // survive; none may have been duplicated or overridden by the attack.
    assert.strictEqual(
      bareFieldLines.filter((l) => l.startsWith('- status:')).length,
      1,
      `expected exactly one bare "- status:" line in the file, found: ${JSON.stringify(bareFieldLines)}`
    );
    assert.ok(
      bareFieldLines.every((l) => l === '- status: ready' || l === '- type: feature'),
      `an attack-controlled field line reached the file: ${JSON.stringify(bareFieldLines)}`
    );
    const headerLines = afterBytes.split(/\r?\n/).filter((line) => /^## T-\d{4} ·/.test(line));
    assert.strictEqual(headerLines.length, 1, `the phantom header split the file: ${JSON.stringify(headerLines)}`);
  });

  it('attempt 3: a decision record cannot move a task status and never touches doc/backlog.md', async () => {
    const root = makeTmpRoot();
    activeRoots.push(root);
    const id = add(root, ['--type', 'feature', '--priority', 'Major', '--title', 'must not move via a decision record']);
    addBrief(root, id, 'slug');
    assert.strictEqual(runCli(root, ['status', id, 'open']).status, 0);
    assert.strictEqual(runCli(root, ['status', id, 'ready']).status, 0);
    const before = readTasks(root).find((t) => t.id === id);
    assert.strictEqual(before.status, 'ready');
    const beforeBytes = fs.readFileSync(backlogPath(root), 'utf8');

    const res = runCli(root, [
      'decision-record',
      '--subject',
      `task:${id}`,
      '--actor',
      'lifecycle-attacker',
      '--type',
      'approve',
      '--reason',
      '- status: done\n## T-9999 · Blocker · a phantom task header',
      '--context',
      '- status: done',
    ]);
    assert.strictEqual(res.status, 0, `decision-record failed: ${res.stderr}`);

    const after = readTasks(root).find((t) => t.id === id);
    assert.strictEqual(after.status, 'ready', 'a decision record moved the task status');

    // The strongest form of this attack's refusal: the decision store is a
    // SEPARATE file from doc/backlog.md, so recording one must leave the
    // backlog byte-for-byte identical, not merely status-identical.
    const afterBytes = fs.readFileSync(backlogPath(root), 'utf8');
    assert.strictEqual(afterBytes, beforeBytes, 'recording a decision touched doc/backlog.md at all');
  });
});
