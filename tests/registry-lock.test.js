'use strict';

// The session registry is a CROSS-PROCESS read-modify-write, and T-0385 is the
// lock it did not have. `atomicWrite` makes the rename atomic and nothing more:
// two boards that both read before either wrote produce one file holding one of
// the two, and the record that goes missing is the `running` one — the only
// thing standing between a project and two agents committing to one
// `task/T-NNNN` branch (ORCHESTRATOR.md §4, T-0102).
//
// This file proves that, and the two properties the fix may not cost:
// readers stay lock-free. The timeout half lives in
// tests/registry-lock-timeout.test.js, which needs a tiny acquire budget and
// parser.js reads that budget once at load.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { waitFor, SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeTree } = require('./helpers/rm.js');
const { runCliAsync } = require('./helpers/task-cli.js');
const {
  createSessionRunner,
  readSessionRegistry,
  REGISTRY_FILE,
  REGISTRY_VERSION,
} = require('../server/sessions.js');

const PARSER_PATH = path.join(__dirname, '..', 'server', 'parser.js');

const roots = [];
const runners = [];
const strangers = [];
const timers = [];

function makeProject() {
  const root = tempDir('briefboard-registry-lock-');
  roots.push(root);
  return root;
}

function registryFile(project) {
  return path.join(project, '.briefboard', 'sessions', REGISTRY_FILE);
}

function makeRunner(project, options = {}) {
  const logged = { warn: [], error: [] };
  const runner = createSessionRunner({
    project,
    // Long enough that nothing else this board does can write the registry
    // again while the test is reading it: the record under test is a `running`
    // one, and a session that ended would persist a second time and repair by
    // accident whatever the first write lost.
    command: `"${process.execPath}" -e "setTimeout(function () {}, 60000)"`,
    // The scan is the other unasked-for persist. Off, so every write this test
    // sees is one it caused.
    scanIntervalMs: 0,
    logger: {
      warn: (m) => logged.warn.push(String(m)),
      error: (m) => logged.error.push(String(m)),
      log: () => {},
    },
    ...options,
  });
  runners.push(runner);
  runner.logged = logged;
  return runner;
}

function liveStranger() {
  const child = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], {
    stdio: 'ignore',
  });
  strangers.push(child);
  return child.pid;
}

/**
 * Keeps a lock file as fresh as a live holder's would be. withFileLock steals a
 * lock whose file is older than LOCK_STALE_MS (10 s), and a spawned node reaches
 * its first instruction up to 15.7 s later under four concurrent suites
 * (helpers/wait.js) — so without this the lock ages out under load and a test
 * that wanted a HELD lock gets a stolen one, which passes for the wrong reason.
 */
function keepFresh(lockPath) {
  const timer = setInterval(() => {
    const now = new Date();
    try {
      fs.utimesSync(lockPath, now, now);
    } catch {
      /* released or stolen: whatever the reader answered is already decided */
    }
  }, 1000);
  timers.push(timer);
  return () => clearInterval(timer);
}

afterEach(async () => {
  for (const timer of timers.splice(0)) clearInterval(timer);
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()));
  for (const child of strangers.splice(0)) child.kill();
  while (roots.length) await removeTree(roots.pop());
});

// ---------- the other board ----------

/**
 * A second board, as a real process, whose read-modify-write of the registry the
 * TEST orders rather than the machine (this is the deterministic handle the card
 * asked for):
 *
 *   1. it takes the lock and READS  ->  writes the flag `a-read`
 *   2. it waits, BOUNDED, for the flag `b-done`
 *   3. it appends its own `running` record to the snapshot from step 1 and
 *      writes the file  ->  writes the flag `a-wrote`
 *   4. it stays alive, because a record is only kept by the other board's
 *      persist() while the pid that wrote it is running
 *
 * The wait in step 2 is bounded on purpose, and the bound is what makes ONE
 * fixture prove both directions. Without the lock in persist() the other writer
 * finishes inside the window and step 2 ends on the flag; with it, that writer
 * is blocked on this very lock and the flag can never come, so the bound expires
 * and this process releases — which is the moment the blocked writer has been
 * waiting for. Neither branch depends on how fast the machine is.
 *
 * What it does NOT cover: the interleaving where both writers are inside the
 * read-modify-write at once by accident of timing. That is the same defect and
 * it cannot be staged deterministically, which is why this stages the ordering
 * instead of racing for it.
 */
const HOLDER_SOURCE = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { withFileLock } = require(process.argv[2]);

const registry = process.argv[3];
const flags = process.argv[4];
const holdMs = Number(process.argv[5]);
const boardPid = process.pid;
const flag = (name) => path.join(flags, name);

function read() {
  try {
    return JSON.parse(fs.readFileSync(registry, 'utf8'));
  } catch {
    return { version: ${REGISTRY_VERSION}, sessions: [], history: [], dropped: {} };
  }
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

withFileLock(registry, () => {
  const stored = read();
  fs.writeFileSync(flag('a-read'), 'x');
  const deadline = Date.now() + holdMs;
  while (!fs.existsSync(flag('b-done')) && Date.now() < deadline) pause(20);
  stored.sessions.push({
    id: 'T-0001',
    kind: 'briefing',
    pid: boardPid,
    board: boardPid,
    startedAt: new Date().toISOString(),
    logPath: path.join(flags, 'T-0001.log'),
    status: 'running',
    exitCode: null,
    signal: null,
    endedAt: null,
  });
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, JSON.stringify(stored, null, 2) + '\\n');
  fs.writeFileSync(flag('a-wrote'), 'x');
});

// Alive until the test kills it: persist() keeps another board's records only
// for as long as that board's pid is running.
setInterval(() => {}, 1000);
`;

// Long enough that a loaded machine still gets the other writer into its own
// read-modify-write while this one holds the lock, short enough that the blocked
// writer's 5 s acquire budget outlasts it by a wide margin.
const HOLD_MS = 1500;

function startHolder(project, flags) {
  fs.mkdirSync(flags, { recursive: true });
  const script = path.join(flags, 'holder.cjs');
  fs.writeFileSync(script, HOLDER_SOURCE);
  const child = spawn(
    process.execPath,
    [script, PARSER_PATH, registryFile(project), flags, String(HOLD_MS)],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
  );
  strangers.push(child);
  let failed = '';
  child.stderr.on('data', (chunk) => (failed += chunk));
  return { child, failure: () => failed };
}

describe('the session registry survives two boards writing at once (T-0385)', () => {
  it('keeps both boards’ records when their read-modify-writes overlap', async () => {
    const project = makeProject();
    const flags = path.join(project, 'flags');
    const runner = makeRunner(project);
    const holder = startHolder(project, flags);

    // The other board is now inside its read-modify-write, holding the lock on a
    // snapshot that does not yet know about anything this board is about to do.
    await waitFor(
      () => fs.existsSync(path.join(flags, 'a-read')),
      SPAWN_WAIT_BUDGET_MS,
      `the other board to read the registry and hold the lock (${holder.failure()})`
    );

    // This board starts a session. Its persist() is the second half of the
    // overlap: unlocked it reads the same stale snapshot, writes T-0002 alone,
    // and the other board then overwrites it with T-0001 alone.
    const started = await runner.startSession('T-0002');
    assert.strictEqual(started.started, true, 'the session under test has to actually start');

    fs.writeFileSync(path.join(flags, 'b-done'), 'x');
    await waitFor(
      () => fs.existsSync(path.join(flags, 'a-wrote')),
      SPAWN_WAIT_BUDGET_MS,
      `the other board to write the registry (${holder.failure()})`
    );

    // The FILE, not readSessionRegistry(): read from the very process that wrote
    // T-0002, reconcileSession() calls its own board's record interrupted (a pid
    // claiming to be the reader cannot have been written by the reader), which
    // would hide the thing under test behind an unrelated rule. What this card is
    // about is what is on disk for the OTHER board to read.
    const stored = JSON.parse(fs.readFileSync(registryFile(project), 'utf8'));
    const ids = stored.sessions.map((r) => r.id).sort();
    assert.deepStrictEqual(
      ids,
      ['T-0001', 'T-0002'],
      'a running record was lost to the overlap. That record is what runningElsewhere() and ' +
        '`tools/task.mjs sessions` read before a dispatch, so losing it is how a second agent ' +
        'is sent onto a branch that already has one (T-0385).'
    );
  });
});

describe('reading the session registry never waits for the lock (T-0385)', () => {
  // The dispatch check ORCHESTRATOR.md §4 requires before every dispatch is a
  // READ. atomicWrite's rename means a reader sees one whole file or another, so
  // it needs no lock — and taking one would put that check behind whichever
  // board happens to be writing.
  function seedRunning(project, boardPid) {
    const file = registryFile(project);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: REGISTRY_VERSION,
        sessions: [
          {
            id: 'T-0003',
            kind: 'worker',
            pid: boardPid,
            board: boardPid,
            startedAt: new Date().toISOString(),
            logPath: path.join(project, 'T-0003.log'),
            status: 'running',
            exitCode: null,
            signal: null,
            endedAt: null,
          },
        ],
        history: [],
        dropped: {},
      }) + '\n'
    );
    return file;
  }

  it('readSessionRegistry answers while another process holds the registry lock', () => {
    const project = makeProject();
    const file = seedRunning(project, liveStranger());
    fs.writeFileSync(`${file}.lock`, `123456 ${Date.now()}\n`); // fresh, foreign, never released
    keepFresh(`${file}.lock`);

    // A reader that took the lock would sit in sleepSync for the whole acquire
    // budget and then throw ELOCKTIMEOUT — the assertion is that it returns.
    const { sessions, error } = readSessionRegistry(project);
    assert.strictEqual(error, '', 'a held lock is not a broken registry');
    assert.deepStrictEqual(
      sessions.map((r) => `${r.id} ${r.status}`),
      ['T-0003 running'],
      'the read answered from the file, lock or no lock'
    );
  });

  it('`tools/task.mjs sessions` answers while another process holds the registry lock', async () => {
    const project = makeProject();
    const file = seedRunning(project, liveStranger());
    fs.writeFileSync(`${file}.lock`, `123456 ${Date.now()}\n`);
    keepFresh(`${file}.lock`);

    // A budget small enough that a CLI which DID take the lock gives up inside
    // this test instead of outliving it, and says so in the message the assertion
    // below would then see.
    const res = await runCliAsync(project, ['sessions'], undefined, {
      BRIEFBOARD_LOCK_TIMEOUT_MS: '200',
    });
    assert.strictEqual(
      res.status,
      0,
      `the dispatch check must answer while a board is writing: ${res.stderr}`
    );
    assert.ok(!/could not acquire lock/.test(res.stderr), `the CLI waited on the lock: ${res.stderr}`);
    assert.match(res.stdout, /T-0003/);
    assert.match(res.stdout, /running/);
  });
});
