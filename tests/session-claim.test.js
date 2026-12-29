'use strict';

// T-0411: a task is CLAIMED before anything is spawned, and the claim is written
// under the registry lock.
//
// startSession() used to read the registry with runningElsewhere(), spawn — `git
// worktree add`, and BRIEFBOARD_SETUP_CMD when one is declared — and only then
// write its own `running` record. The window between the check and the record
// was therefore the whole spawn, which tests/helpers/bounded.js bounds at up to
// 29.1 s for exactly that reason, and two boards reading anywhere inside it both
// found nothing and both started an agent on one `task/T-NNNN` branch. That is
// check-then-act; the fix is claim-then-act.
//
// The race is the point, so calling the functions in order proves nothing. Both
// halves of this file stage the other board as a REAL SECOND PROCESS and hand
// the test a BOUNDED handle on the moment under examination:
//
//   * the spawn window is held open by a setup command that waits for a flag
//     file, or gives up on its own deadline, so neither branch depends on how
//     fast the machine is;
//   * the registry lock is held open by a keeper process, which the test
//     releases on its word and which lets go on its own deadline anyway — so a
//     board waiting on it waits exactly as long as the test says.
//
// The one thing that cannot be staged deterministically is two writers inside
// the read-modify-write at once by accident of timing, and this file does not
// pretend to: it stages the ORDERING instead, exactly as tests/registry-lock.js
// does and for the same reason.
//
// WHAT AN OLDER BRIEFBOARD MAKES OF A CLAIM (asserted below, not argued):
// REGISTRY_VERSION is 1 and installed copies read each other's registries, so
// the claim is not a new status. It is a `running` record with `pid: null` and a
// `claimed` flag a reader may never have heard of, and a reader that ignores the
// flag sees a session that is running — it refuses to start the task, and it
// reconciles the record against the board pid like any other, so a board that
// dies mid-spawn leaves a claim that heals itself. `tools/task.mjs sessions`,
// the reader ORCHESTRATOR.md §4 requires before a dispatch, is run here as that
// reader.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { waitFor, SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
const { stopProcess, waitForExit, SPAWNED_LIFETIME_BUDGET_MS } = require('./helpers/bounded.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeTree } = require('./helpers/rm.js');
const { runCliAsync } = require('./helpers/task-cli.js');
const {
  createSessionRunner,
  readSessionRegistry,
  REGISTRY_FILE,
  REGISTRY_VERSION,
} = require('../server/sessions.js');

const SESSIONS_PATH = path.join(__dirname, '..', 'server', 'sessions.js');

// How long the stalled setup command — what holds the spawn window open — waits
// for the test's word before going on without it. Long enough that a loaded
// machine gets the other party into position first, short enough that a test
// which never gives the word ends in its own assertion rather than in a
// suite-level timeout. It must outlast a `git worktree add` on a loaded machine
// and stay well inside the setup budget passed to the runner below.
const SETUP_HOLD_MS = 20000;

const roots = [];
const runners = [];
const strangers = [];

function q(value) {
  return `"${value}"`;
}

// A session that outlives the test: the record under examination has to stay
// `running`, and a session that ended would write the registry again by itself.
const SLEEPER = `${q(process.execPath)} -e ${q('setTimeout(function () {}, 60000)')}`;

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function makeProject() {
  const root = tempDir('briefboard-session-claim-');
  roots.push(root);
  fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), '# Backlog\n');
  fs.mkdirSync(flagsDir(root), { recursive: true });
  return root;
}

// The same project as a repository with one commit, for the tests that need a
// real `git worktree add` — which is the expensive half of the very window this
// card is about.
function makeRepo() {
  const root = makeProject();
  git(['init'], root);
  git(['config', 'user.email', 'test@briefboard.invalid'], root);
  git(['config', 'user.name', 'briefboard test'], root);
  git(['config', 'commit.gpgsign', 'false'], root);
  fs.writeFileSync(path.join(root, '.gitignore'), '.briefboard/\n');
  git(['add', '.gitignore', 'doc/backlog.md'], root);
  git(['commit', '-m', 'init'], root);
  return root;
}

function flagsDir(project) {
  return path.join(project, 'flags');
}

function flag(project, name) {
  return path.join(flagsDir(project), name);
}

function raise(project, name) {
  fs.writeFileSync(flag(project, name), 'x');
}

function raised(project, name) {
  return fs.existsSync(flag(project, name));
}

function registryFile(project) {
  return path.join(project, '.briefboard', 'sessions', REGISTRY_FILE);
}

// The FILE, never readSessionRegistry() from this process: a record whose board
// is the reader's own pid is reconciled to `interrupted` (a pid claiming to be
// the reader cannot have been written by the reader), which would hide a claim
// left behind behind an unrelated rule. What this card is about is what is on
// disk for the OTHER board to read.
function storedRecords(project, id) {
  const file = registryFile(project);
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, 'utf8')).sessions.filter((r) => r.id === id);
}

function logFiles(project) {
  const dir = path.join(project, '.briefboard', 'sessions');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.log')) : [];
}

function makeRunner(project, options = {}) {
  const logged = { warn: [], error: [] };
  const runner = createSessionRunner({
    project,
    command: SLEEPER,
    workerCommand: SLEEPER,
    // The scan is a persist nobody asked for: off, so every write these tests
    // see is one they caused.
    scanIntervalMs: 0,
    logger: {
      log: () => {},
      warn: (m) => logged.warn.push(String(m)),
      error: (m) => logged.error.push(String(m)),
    },
    ...options,
  });
  runner.logged = logged;
  runners.push(runner);
  return runner;
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()));
  while (strangers.length) await stopProcess(strangers.pop());
  while (roots.length) await removeTree(roots.pop());
});

// ---------- the spawn window, held open ----------

// BRIEFBOARD_SETUP_CMD, stalled. It announces that the board is inside the spawn
// — past the claim, before the agent — and then waits for the test's word or its
// own deadline, whichever comes first.
const SETUP_SOURCE = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const flags = process.argv[2];
const holdMs = Number(process.argv[3]);
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
fs.writeFileSync(path.join(flags, 'in-setup'), 'x');
const deadline = Date.now() + holdMs;
while (!fs.existsSync(path.join(flags, 'go')) && Date.now() < deadline) pause(20);
`;

function stallingSetup(project) {
  const script = path.join(flagsDir(project), 'setup.cjs');
  fs.writeFileSync(script, SETUP_SOURCE);
  return `${q(process.execPath)} ${q(script)} ${q(flagsDir(project))} ${SETUP_HOLD_MS}`;
}

/**
 * Starts an isolated session and returns once the board is INSIDE the window
 * this card is about: the worktree is made, the setup command is running, and no
 * agent exists yet. The returned promise is the start itself — release the
 * window with go() and await it.
 */
async function startAndStall(project, taskId = 'T-0001') {
  const runner = makeRunner(project, {
    setupCommand: stallingSetup(project),
    // Bounded well above SETUP_HOLD_MS: what ends the stall is the test or the
    // stall's own deadline, never the runner's killer.
    setupTimeoutMs: 60000,
  });
  const starting = runner.startSession(taskId, { isolate: true, kind: 'worker' });
  // A start that fails resolves instead of ever raising the flag; racing the two
  // turns that into its own message rather than a bare timeout.
  await Promise.race([
    waitFor(() => raised(project, 'in-setup'), SPAWN_WAIT_BUDGET_MS, 'the board to reach the spawn'),
    starting.then((result) => {
      assert.ok(raised(project, 'in-setup'), `the start ended before the window: ${JSON.stringify(result)}`);
    }),
  ]);
  return { runner, starting, go: () => raise(project, 'go') };
}

describe('the task is claimed before anything is spawned (T-0411)', () => {
  it('writes a running record for the task while the agent is still being prepared', async () => {
    const project = makeRepo();
    const { starting, go } = await startAndStall(project);

    // The window: the worktree exists, the setup command is running in it, and
    // there is no agent. Before this card the registry held NOTHING for the task
    // here, which is what let a second board start one.
    const claim = storedRecords(project, 'T-0001');
    assert.strictEqual(
      claim.length,
      1,
      'the task has no record in the registry while its session is being spawned. That file is ' +
        'what runningElsewhere() and `tools/task.mjs sessions` read before a dispatch ' +
        '(ORCHESTRATOR.md §4), so a task with nothing in it is a task a second board will start ' +
        'an agent on — for the whole of a spawn measured at up to 29.1 s (T-0411).'
    );
    assert.strictEqual(claim[0].status, 'running', 'a claim is a running record, not a new status');
    assert.strictEqual(claim[0].pid, null, 'a claim names no process: nothing has been started yet');
    assert.strictEqual(claim[0].claimed, true, 'and says so, for a reader that knows the field');
    assert.strictEqual(claim[0].board, process.pid, 'whose claim it is, so it can be reconciled');

    go();
    const started = await starting;
    assert.strictEqual(started.started, true, `the session must still start: ${JSON.stringify(started)}`);

    // The claim BECAME the record. Two records for one task would be the file
    // growing a duplicate per save, and the second of them a session that never
    // existed.
    const after = storedRecords(project, 'T-0001');
    assert.strictEqual(after.length, 1, 'the claim is replaced by the session, never written beside it');
    assert.strictEqual(after[0].status, 'running');
    assert.strictEqual(after[0].pid, started.pid, 'and it is the agent that is now on record');
    assert.strictEqual(after[0].claimed, undefined, 'a started session is no longer a claim');
  });

  it('reads to an older briefboard as a session that is running', async () => {
    const project = makeRepo();
    const { starting, go } = await startAndStall(project);

    // `tools/task.mjs sessions` is the reader ORCHESTRATOR.md §4 requires before
    // a dispatch, and it knows nothing about `claimed`: it reads the status. A
    // briefboard too old to have this card reads the same field the same way, so
    // what this prints is what such a copy would conclude — the safe misreading.
    const res = await runCliAsync(project, ['sessions']);
    assert.strictEqual(res.status, 0, `the reader failed: ${res.stderr}`);
    assert.match(
      res.stdout,
      /T-0001\s+running/,
      'a claim must read as a running session to anybody who does not know the field, because the ' +
        'alternative misreading — "no session here" — is the one that sends a second agent onto ' +
        'the branch (T-0411)'
    );

    go();
    await starting;
  });
});

// ---------- the second board ----------

// A whole other board, in a process of its own, asked to start the same task.
// It has to be a separate process: reconcileSession() calls a record whose board
// is the READER'S own pid interrupted, so a second runner inside this process
// would be refused — or not — by an unrelated rule.
//
// It announces itself before it starts, which is what lets a test place it in
// the window it is meant to arrive in, and it puts what the runner logs on
// stderr, which is what lets a test tell WHICH refusal it met.
const OTHER_BOARD_SOURCE = `'use strict';
const { createSessionRunner } = require(process.argv[2]);
const say = (m) => process.stderr.write(String(m) + '\\n');
const runner = createSessionRunner({
  project: process.argv[3],
  command: process.argv[4] + ' -e "setTimeout(function () {}, 15000)"',
  scanIntervalMs: 0,
  logger: { log() {}, warn: say, error: say },
});
process.stdout.write('ready\\n');
runner.startSession('T-0001').then(async (result) => {
  process.stdout.write(JSON.stringify(result) + '\\n');
  await runner.shutdown();
  process.exit(0);
});
`;

function spawnOtherBoard(project, env = {}) {
  const script = path.join(flagsDir(project), 'other-board.cjs');
  fs.writeFileSync(script, OTHER_BOARD_SOURCE);
  const child = spawn(process.execPath, [script, SESSIONS_PATH, project, q(process.execPath)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  strangers.push(child);
  let out = '';
  let err = '';
  // Both pipes are read: an unread one fills and the child blocks on writing to
  // it (tests/suite-hygiene.test.js).
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  return {
    ready: () => out.startsWith('ready'),
    stderr: () => err,
    async answer() {
      await waitForExit(child, SPAWNED_LIFETIME_BUDGET_MS, 'the other board to answer');
      const lines = out.trim().split('\n');
      assert.strictEqual(lines.length, 2, `the other board printed no result: ${out} ${err}`);
      return JSON.parse(lines[1]);
    },
  };
}

function otherBoardStarts(project) {
  return spawnOtherBoard(project).answer();
}

describe('a second board that arrives inside the spawn window is refused (T-0411)', () => {
  it('starts nothing, and says already-running', async () => {
    const project = makeRepo();
    const { starting, go } = await startAndStall(project);

    const theirs = await otherBoardStarts(project);
    assert.deepStrictEqual(
      theirs,
      // `elsewhere: true` — the claim it lost to is this board's, which from
      // the refused board's side is another live board's (T-0390). A caller that
      // wrote something before dispatching gives it back on that.
      { started: false, reason: 'already-running', elsewhere: true },
      'a second board started an agent on a task this board is already spawning one for. Both are ' +
        'then on task/T-0001, which is the failure this card exists to end (T-0411).'
    );

    // Not just refused: nothing of theirs was created. A refusal that had still
    // opened a log would be a second session by another name — and the one log
    // in that directory is this board's, opened for the session it is spawning.
    assert.strictEqual(
      logFiles(project).length,
      1,
      'the refused board opened a session log of its own, so it got past the refusal'
    );

    go();
    const started = await starting;
    assert.strictEqual(started.started, true, `the board that claimed it must be the one that runs it`);
    const running = storedRecords(project, 'T-0001').filter((r) => r.status === 'running');
    assert.strictEqual(running.length, 1, 'exactly one session for the task, and it is this board’s');
    assert.strictEqual(running[0].board, process.pid);
  });
});

// ---------- the lock decides, not who read first ----------

/**
 * A held registry lock, kept as fresh as a live holder's — withFileLock steals a
 * lock whose file is older than LOCK_STALE_MS (10 s), and a test that wanted a
 * HELD lock and got a stolen one passes for the wrong reason.
 *
 * IT HAS TO BE A PROCESS OF ITS OWN, and that is measured rather than felt: a
 * board waiting on this lock spends the whole acquire budget in sleepSync, in
 * ITS event loop — and when that board is the test process, a setInterval here
 * cannot run to touch the file. Written that way the lock aged past 10 s while
 * the test sat in its own start, the very call under test stole it, and the
 * assertion failed on a record the fixture had allowed to be written.
 *
 * It gives up on its own after `lifetimeMs` whatever the test does, so a test
 * that fails before releasing leaves no lock behind for the next one.
 */
const LOCK_KEEPER_SOURCE = `'use strict';
const fs = require('node:fs');
const lock = process.argv[2];
const release = process.argv[3];
const lifetimeMs = Number(process.argv[4]);
fs.writeFileSync(lock, process.pid + ' ' + Date.now() + '\\n');
process.stdout.write('held\\n');
const until = Date.now() + lifetimeMs;
const timer = setInterval(() => {
  const now = new Date();
  try {
    fs.utimesSync(lock, now, now);
  } catch {
    /* gone already */
  }
  if (fs.existsSync(release) || Date.now() > until) {
    clearInterval(timer);
    try {
      fs.rmSync(lock, { force: true });
    } catch {
      /* gone already */
    }
    process.exit(0);
  }
}, 200);
`;

// Long enough for the longest wait any test here makes it outlive (two acquire
// budgets, one after the other), short enough to end by itself.
const LOCK_LIFETIME_MS = 25000;

async function holdLock(project) {
  const file = registryFile(project);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const script = path.join(flagsDir(project), 'lock-keeper.cjs');
  fs.writeFileSync(script, LOCK_KEEPER_SOURCE);
  const child = spawn(
    process.execPath,
    [script, `${file}.lock`, flag(project, 'unlock'), String(LOCK_LIFETIME_MS)],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  );
  strangers.push(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  await waitFor(() => out.startsWith('held') || err, SPAWN_WAIT_BUDGET_MS, 'the lock to be taken');
  assert.ok(out.startsWith('held'), `the lock keeper failed instead: ${err}`);
  return async () => {
    raise(project, 'unlock');
    await waitForExit(child, SPAWNED_LIFETIME_BUDGET_MS, 'the lock keeper to let go');
  };
}

// A claim exactly as another board writes one, for a file staged by hand.
function claimFile(board) {
  return (
    JSON.stringify(
      {
        version: REGISTRY_VERSION,
        sessions: [
          {
            id: 'T-0001',
            kind: 'worker',
            pid: null,
            board,
            startedAt: new Date().toISOString(),
            logPath: 'T-0001.log',
            status: 'running',
            exitCode: null,
            signal: null,
            endedAt: null,
            claimed: true,
          },
        ],
        history: [],
        dropped: {},
      },
      null,
      2
    ) + '\n'
  );
}

// The width of the window the other board is dropped into. It is not a wait for
// a condition and it bounds nothing: the board announces itself, calls
// startSession in the very next statement and blocks on the lock this test
// holds, so this is slack around a step measured in microseconds. If a machine
// ever were slow enough to miss it, the board's own lock-free check would refuse
// first and the assertion on the log line below FAILS — this cannot quietly
// prove less than it says.
const WINDOW_MS = 3000;
// So that the board waits the window out with room to spare rather than giving
// up on the lock, which is a different refusal (the second test here).
const BOARD_LOCK_BUDGET_MS = '30000';

const openWindow = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the claim is decided under the lock, not by who read first (T-0411)', () => {
  it('re-reads inside the lock, so the board that claimed it first wins', async () => {
    const project = makeProject();
    // This test IS the other board: it holds the registry lock, and the claim it
    // is about to write is not on disk yet.
    const release = await holdLock(project);
    const board = spawnOtherBoard(project, { BRIEFBOARD_LOCK_TIMEOUT_MS: BOARD_LOCK_BUDGET_MS });
    await waitFor(() => board.ready(), SPAWN_WAIT_BUDGET_MS, 'the other board to reach its start');
    await openWindow(WINDOW_MS);

    // It has made its lock-free check by now — the one that must never wait on a
    // writer (T-0385) — and found nothing, and it is waiting for this lock. What
    // goes into the window is the claim that check could not have seen.
    assert.deepStrictEqual(
      storedRecords(project, 'T-0001'),
      [],
      'the fixture: the file said nothing about the task while the other board read it'
    );
    fs.writeFileSync(registryFile(project), claimFile(process.pid));
    await release();

    const result = await board.answer();
    assert.deepStrictEqual(
      result,
      { started: false, reason: 'already-running', elsewhere: true },
      'a board started an agent on a task another board had claimed under the lock. Reading the ' +
        'registry and acting on that reading a spawn later is the defect: the answer is only true ' +
        'until the next writer commits, and the claim is what makes one of two racing boards the ' +
        'winner by construction rather than by timing (T-0411).'
    );
    assert.match(
      board.stderr(),
      /another board claimed this task while this board was starting it/,
      'the task was refused, but by the lock-free check made BEFORE the window rather than by the ' +
        'read inside the lock — so this run proved nothing about the claim. Either the decision ' +
        'has moved out of the lock, or this machine was slow enough to miss a window of ' +
        `${WINDOW_MS}ms (T-0411).`
    );
    assert.deepStrictEqual(logFiles(project), [], 'and the board that lost spawned nothing');
    // Their claim is untouched: a board never writes over another live board's
    // record (T-0103).
    assert.strictEqual(storedRecords(project, 'T-0001').length, 1, 'the standing claim stands');
  });

  it('starts the session unclaimed, and says so, when the lock cannot be had at all', async () => {
    const project = makeProject();
    // Held for the whole of the acquire budget: this board cannot find out
    // whether the task is taken, and cannot write that it has taken it.
    const release = await holdLock(project);
    const runner = makeRunner(project);

    // The property the claim may not cost, asserted rather than assumed: a READ
    // of the registry answers while that lock is outstanding. A reader that took
    // the lock would sit in sleepSync for the whole acquire budget and then throw
    // (T-0385), and it is the check ORCHESTRATOR.md §4 makes before a dispatch.
    const { error, sessions } = readSessionRegistry(project);
    assert.strictEqual(error, '', 'a held lock is not a broken registry');
    assert.deepStrictEqual(sessions, [], 'the reader answered from the file, lock or no lock');

    const result = await runner.startSession('T-0001');
    // Read before the lock goes: persist()'s own retry ladder writes the record
    // as soon as it can (T-0385), and what is under test here is what reached
    // the file while the lock was held.
    const whileLocked = storedRecords(project, 'T-0001');
    await release();

    // T-0385's decision, which this card does not reverse: a board that cannot
    // write its bookkeeping does not stop working. Refusing here would answer
    // "already running" about a task nothing is running — a card left
    // in_progress with no session — and it would do it whenever another board
    // held the lock, which every save passes through.
    assert.strictEqual(
      result.started,
      true,
      `a session was refused because the registry was busy: ${JSON.stringify(result)}`
    );
    const said = runner.logged.error.join('\n');
    assert.match(said, /could not be claimed/, 'the reason is named');
    assert.match(
      said,
      /task\/T-0001/,
      'and the consequence with it: this session is unclaimed, so a second agent can still reach ' +
        'the branch and the log is the only place that says why (T-0411)'
    );
    assert.deepStrictEqual(
      whileLocked,
      [],
      'the claim was written outside the lock, which is the lost update the lock exists to stop ' +
        '(T-0385)'
    );
  });
});

// ---------- a failed spawn gives the claim back ----------

describe('a spawn that fails after the claim leaves the task startable (T-0411)', () => {
  it('releases it when the worktree cannot be prepared', async () => {
    const project = makeProject();
    const runner = makeRunner(project, { gitBin: 'briefboard-no-such-git-xyz' });

    const failed = await runner.startSession('T-0001', { isolate: true });
    assert.strictEqual(failed.started, false, 'the fixture needs this start to fail');
    assert.strictEqual(failed.reason, 'no-git', `and to fail for the reason staged: ${failed.reason}`);

    assert.deepStrictEqual(
      storedRecords(project, 'T-0001'),
      [],
      'the claim outlived the failure it was made for. It is a running record, so every other ' +
        'board and `tools/task.mjs sessions` now read the task as having an agent on it — a task ' +
        'pinned by the fix, which is the defect T-0386 removed arriving from a new direction ' +
        '(T-0411).'
    );

    // The task is startable, which is the whole of "released": this is the same
    // board being allowed to do what it was refused a moment ago.
    const again = await runner.startSession('T-0001');
    assert.strictEqual(
      again.started,
      true,
      `a task whose spawn failed must be startable again: ${JSON.stringify(again)}`
    );
  });

  it('releases it when the preparation command fails', async () => {
    const project = makeRepo();
    const runner = makeRunner(project, {
      setupCommand: `${q(process.execPath)} -e ${q('process.exit(3)')}`,
      setupTimeoutMs: 60000,
    });

    const failed = await runner.startSession('T-0001', { isolate: true });
    assert.strictEqual(failed.started, false, 'the fixture needs this start to fail');
    assert.strictEqual(failed.reason, 'setup-failed', `for the reason staged: ${failed.reason}`);

    assert.deepStrictEqual(
      storedRecords(project, 'T-0001'),
      [],
      'a worktree that was prepared and a command that failed in it leave the task claimed. ' +
        'Every later dispatch then reads an agent that does not exist (T-0411).'
    );
    const again = await runner.startSession('T-0001');
    assert.strictEqual(again.started, true, `the task must be startable again: ${JSON.stringify(again)}`);
  });

  it('releases it when the command cannot be spawned at all', async () => {
    const project = makeProject();
    const runner = makeRunner(project, { command: 'briefboard-no-such-binary-xyz {id}' });

    const failed = await runner.startSession('T-0001');
    assert.deepStrictEqual(failed, { started: false, reason: 'error' });

    assert.deepStrictEqual(
      storedRecords(project, 'T-0001'),
      [],
      'a command the OS refused to run left the task claimed (T-0411)'
    );
    // The same board asked again gets the same honest failure, and not the
    // "already-running" a claim left behind would produce.
    const again = await runner.startSession('T-0001');
    assert.strictEqual(
      again.reason,
      'error',
      `a claim survived the failure and now refuses the task as taken: ${JSON.stringify(again)}`
    );
  });
});

// ---------- and the collision T-0405 built stays loud ----------

describe('two claims that do coexist are both written, and said (T-0405, T-0411)', () => {
  it('keeps a claim beside another board’s running record and reports it', async () => {
    const project = makeRepo();
    const { runner, starting, go } = await startAndStall(project);

    // A board too old to claim anything starts the same task and writes its
    // record straight into the file, which is exactly what it would do. This
    // board is mid-spawn and cannot be told.
    const stranger = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    strangers.push(stranger);
    const stored = JSON.parse(fs.readFileSync(registryFile(project), 'utf8'));
    stored.sessions.push({
      id: 'T-0001',
      kind: 'worker',
      pid: stranger.pid,
      board: stranger.pid,
      startedAt: new Date().toISOString(),
      logPath: path.join(flagsDir(project), 'T-0001.log'),
      status: 'running',
      exitCode: null,
      signal: null,
      endedAt: null,
    });
    fs.writeFileSync(registryFile(project), JSON.stringify(stored, null, 2) + '\n');

    go();
    await starting;

    const running = storedRecords(project, 'T-0001').filter((r) => r.status === 'running');
    assert.deepStrictEqual(
      running.map((r) => r.board).sort((a, b) => a - b),
      [process.pid, stranger.pid].sort((a, b) => a - b),
      'one of two running sessions was dropped from the file. Whichever is dropped is a session ' +
        'nobody reading the registry can see, which is what T-0405 stopped: both are written and ' +
        'the collision is reported instead.'
    );
    assert.strictEqual(
      runner.logged.error.filter((line) => /T-0001 is running here AND on board/.test(line)).length,
      1,
      'the collision is named in the log'
    );
  });
});
