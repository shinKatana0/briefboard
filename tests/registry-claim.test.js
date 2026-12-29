'use strict';

// T-0405: which record in the session registry CLAIMS a task.
//
// Two boards on one project is a supported state (T-0102), so every write of the
// registry merges this board's records with the ones it finds in the file. The
// merge used to treat every id another LIVE board had a record for as taken —
// whatever that record's status. A board holding an `exited` record for T-0001
// therefore evicted a `running` record for T-0001 written here, on every save,
// for as long as it stayed up. And `runningElsewhere()` had let that session
// start, precisely because their record was finished.
//
// What goes missing is a `running` record, and the file is what
// `tools/task.mjs sessions` and the check ORCHESTRATOR.md §4 requires before a
// dispatch both read. A running session invisible there is how a second agent is
// sent onto a branch that already has one — T-0385 arriving through the merge
// instead of through the lock.
//
// So: a claim is a RUNNING record of theirs and nothing else. These tests stage
// the other board as a real process with a bounded lifetime, and every write
// this board makes is one the test asked for — the command is a sleeper and the
// scan is off, so `startSession` persists exactly once and nothing else does.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { tempDir } = require('./helpers/tmp.js');
const { stopProcess } = require('./helpers/bounded.js');
const { createSessionRunner, REGISTRY_VERSION } = require('../server/sessions.js');

// Long enough that the other board cannot die of old age inside a test: a pid
// that went by itself would make "the record was passed through" true whether
// the merge read its status or not (T-0182).
const STRANGER_LIFETIME_MS = 300000;

const runners = [];
const strangers = [];

function makeProject() {
  const dir = tempDir('briefboard-registry-claim-');
  fs.mkdirSync(path.join(dir, 'doc'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'doc', 'backlog.md'), '# Backlog\n');
  return dir;
}

function registryFile(project) {
  return path.join(project, '.briefboard', 'sessions', 'registry.json');
}

function readRegistry(project) {
  return JSON.parse(fs.readFileSync(registryFile(project), 'utf8'));
}

function writeRegistry(project, sessions) {
  const file = registryFile(project);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ version: REGISTRY_VERSION, sessions, history: [], dropped: {} }, null, 2) + '\n'
  );
}

/**
 * The other board, as a real process. Its records carry no identity token, which
 * is the 'unknown' verdict and the one that changes nothing (T-0386): what these
 * tests vary is the record's STATUS, so the token must not be a second variable
 * deciding the same outcome.
 */
function otherBoard() {
  const child = spawn(process.execPath, ['-e', `setTimeout(function () {}, ${STRANGER_LIFETIME_MS})`], {
    stdio: 'ignore',
    windowsHide: true,
  });
  strangers.push(child);
  return child.pid;
}

function theirRecord(project, board, overrides = {}) {
  return {
    id: 'T-0001',
    kind: 'worker',
    pid: board + 1,
    board,
    startedAt: '2026-08-26T08:00:00.000Z',
    logPath: path.join(project, '.briefboard', 'sessions', 'T-0001.log'),
    status: 'exited',
    exitCode: 0,
    signal: null,
    endedAt: '2026-08-26T08:30:00.000Z',
    ...overrides,
  };
}

// A session that outlives the test, so the record under test stays `running` and
// nothing this board does writes the registry except the starts the test makes.
function makeRunner(project) {
  const logged = { warn: [], error: [] };
  const runner = createSessionRunner({
    project,
    command: `"${process.execPath}" -e "setTimeout(function () {}, 60000)"`,
    scanIntervalMs: 0,
    // A start here is how a test asks for a write, so the concurrency cap must
    // not be what a test runs into instead of its assertion.
    maxSessions: 16,
    listProcesses: () => ({ rows: [] }),
    logger: {
      log: () => {},
      warn: (m) => logged.warn.push(String(m)),
      error: (m) => logged.error.push(String(m)),
    },
  });
  runner.logged = logged;
  runners.push(runner);
  return runner;
}

// One start, one write of the registry.
async function forceWrite(runner, taskId) {
  const started = await runner.startSession(taskId);
  assert.strictEqual(started.started, true, `the fixture needs ${taskId} to start: ${JSON.stringify(started)}`);
}

function recordsFor(stored, id) {
  return stored.sessions.filter((r) => r.id === id);
}

afterEach(async () => {
  while (runners.length) await runners.pop().shutdown();
  while (strangers.length) await stopProcess(strangers.pop());
});

describe('a finished record of another live board does not claim the task (T-0405)', () => {
  it("keeps this board's running record while another board holds a finished one", async () => {
    const project = makeProject();
    const board = otherBoard();
    writeRegistry(project, [theirRecord(project, board)]);

    const runner = makeRunner(project);
    // Permitted, and that is the point: their record is finished, so
    // runningElsewhere() does not refuse.
    await forceWrite(runner, 'T-0001');

    const ours = recordsFor(readRegistry(project), 'T-0001').filter((r) => r.board === process.pid);
    assert.deepStrictEqual(
      ours.map((r) => r.status),
      ['running'],
      'the running record of a session this board is running now was dropped from the file because ' +
        'another live board holds a FINISHED record for the same task. That file is what ' +
        'runningElsewhere() and `tools/task.mjs sessions` read before an agent is dispatched ' +
        '(ORCHESTRATOR.md §4), so a session missing from it is how a second agent is sent onto a ' +
        'branch that already has one (T-0405).'
    );
  });

  it('passes their finished record through unchanged, and never beside a copy of itself', async () => {
    const project = makeProject();
    const board = otherBoard();
    const seeded = theirRecord(project, board);
    writeRegistry(project, [seeded]);

    // restore() adopts the finished records it finds, this one among them, so
    // from here on this board holds a copy of a record whose original is in the
    // file. Three writes: one duplicate per save would show as three copies.
    const runner = makeRunner(project);
    await forceWrite(runner, 'T-0002');
    await forceWrite(runner, 'T-0003');
    await forceWrite(runner, 'T-0004');

    const stored = readRegistry(project);
    // The writes really happened: a persist that quietly did nothing at all
    // would satisfy the assertion below out of the fixture alone (T-0182).
    assert.deepStrictEqual(
      stored.sessions.filter((r) => r.board === process.pid).map((r) => r.id).sort(),
      ['T-0002', 'T-0003', 'T-0004']
    );
    assert.deepStrictEqual(
      recordsFor(stored, 'T-0001'),
      [seeded],
      "another board's finished record is theirs: it is passed through exactly as it stands, and " +
        'this board never writes its own copy of it beside the original (T-0103).'
    );
  });
});

describe("another live board's session is still not this board's to write back (T-0103)", () => {
  it('leaves an ending only that board knew about standing', async () => {
    const project = makeProject();
    const board = otherBoard();
    writeRegistry(project, [theirRecord(project, board, { status: 'running', exitCode: null, endedAt: null })]);

    const runner = makeRunner(project);
    // Their session ends while this board is up. Only their board learns that,
    // and it writes the ending into the file itself.
    const ended = theirRecord(project, board, { endedAt: '2026-08-26T09:15:00.000Z' });
    writeRegistry(project, [ended]);
    await forceWrite(runner, 'T-0002');

    const stored = readRegistry(project);
    // As above: the board did write, so what stands below is what it wrote and
    // not what the fixture left (T-0182).
    assert.deepStrictEqual(
      stored.sessions.filter((r) => r.board === process.pid).map((r) => r.id),
      ['T-0002']
    );
    assert.deepStrictEqual(
      recordsFor(stored, 'T-0001'),
      [ended],
      'a session that has long finished was resurrected: their records are re-read and passed ' +
        'through on every write for exactly this reason, and a snapshot of them written back ' +
        'would pin the task out of every later dispatch (T-0103).'
    );
    // And the ending is on record, so the task can be started here.
    assert.strictEqual((await runner.startSession('T-0001')).started, true);
  });
});

describe('two boards running one task is loud, and neither record is hidden (T-0405)', () => {
  // The state runningElsewhere() exists to prevent: it should not be reachable,
  // and the write is where it would show. Staged by writing their record
  // straight into the file, which is what a board that never saw ours would do.
  function collide(project, runner, board) {
    const stored = readRegistry(project);
    stored.sessions.push(theirRecord(project, board, { status: 'running', exitCode: null, endedAt: null }));
    fs.writeFileSync(registryFile(project), JSON.stringify(stored, null, 2) + '\n');
    return runner;
  }

  function collisionLines(runner) {
    return runner.logged.error.filter((line) => /T-0001 is running here AND on board/.test(line));
  }

  it('writes both records rather than choosing one, and says so', async () => {
    const project = makeProject();
    const runner = makeRunner(project);
    await forceWrite(runner, 'T-0001');
    const board = otherBoard();
    collide(project, runner, board);

    await forceWrite(runner, 'T-0002');

    const running = recordsFor(readRegistry(project), 'T-0001').filter((r) => r.status === 'running');
    assert.deepStrictEqual(
      running.map((r) => r.board).sort((a, b) => a - b),
      [process.pid, board].sort((a, b) => a - b),
      'one of two running sessions was dropped from the file. Whichever is dropped is a session ' +
        'nobody reading the registry can see, which is the defect this card is about — both are ' +
        'written, and the collision is reported instead.'
    );
    assert.strictEqual(collisionLines(runner).length, 1, 'the collision is named in the log');
    assert.match(collisionLines(runner)[0], /task\/T-0001/, 'and names the branch two agents are on');
  });

  it('says it once while it lasts, and again when it happens afresh', async () => {
    const project = makeProject();
    const runner = makeRunner(project);
    await forceWrite(runner, 'T-0001');
    const board = otherBoard();
    collide(project, runner, board);

    await forceWrite(runner, 'T-0002');
    await forceWrite(runner, 'T-0003');
    assert.strictEqual(
      collisionLines(runner).length,
      1,
      'persist() runs on every session event and every scan: a line repeated on each of them is ' +
        'how the one that mattered scrolls away'
    );

    // Their session ends, and starts again.
    writeRegistry(project, readRegistry(project).sessions.filter((r) => r.board !== board));
    await forceWrite(runner, 'T-0004');
    assert.strictEqual(collisionLines(runner).length, 1, 'nothing to report once it has cleared');

    collide(project, runner, board);
    await forceWrite(runner, 'T-0005');
    assert.strictEqual(
      collisionLines(runner).length,
      2,
      'a second collision is a second piece of news, so the report must not be muted for good'
    );
  });
});
