'use strict';

// T-0359. The board must not stop answering while it asks the OS about a pid.
//
// `isProcessAlive()` used to spawn `ps -o state= -p <pid>` per pid, and every
// expensive caller of it asks about a LIST: persist() about every record of
// every other board, on every write of the registry — which is every dispatch,
// every session end, every scan that found a new process. T-0202 built that
// query and reasoned it was affordable because isProcessAlive is "never per HTTP
// request". Opening a session is one, and the reasoning is what this file
// replaces with measurements.
//
// Measured in a Linux container (node:22-bookworm, procps-ng 4.0.2), because
// NONE of it can be observed on Windows: readProcessStates() returns null there
// before it spawns anything, there is no `ps` and no zombie state. That is why
// the defect survived — the machine this project is developed on cannot see it.
// So the cases below that need a real `ps` say so and skip with a reason, and
// the two that do not (the parser, and the table's shape) run everywhere.
//
//   one `ps -o state= -p PID`      16 ms at 62 processes, 173 ms at 2002
//   one `ps -eo pid=,state=`       16 ms at 62 processes, 173 ms at 2002
//   20 pids, one `ps` each        316 ms          50 pids, one each   749 ms
//   20 pids, one table            14 ms          50 pids, one table    15 ms
//
// The fork and the /proc walk are what a `ps` costs; the rows are not. So there
// is no size of machine on which asking per pid wins.
//
// Run with: npm test

require('./helpers/env.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  aliveChecker,
  isProcessAlive,
  parseProcessStates,
  processStartTimes,
  processTableCommand,
  readSessionRegistry,
  REGISTRY_VERSION,
} = require('../server/sessions.js');
const { waitForExit } = require('./helpers/bounded.js');
const { tempDir } = require('./helpers/tmp.js');
// The zombie and the freed pid come from one place for the whole suite, which is
// also the only file allowed to write `kill(pid, 0)` by hand (T-0209).
const { stoppedPid, exitedPid } = require('./helpers/zombie.js');

const WIN = process.platform === 'win32';
// Named once so every skipped case says the same thing, and says why it is not
// a gap in the coverage but the shape of the defect.
const NEEDS_PS =
  'needs a real `ps`: on Windows readProcessStates() returns null before it spawns anything, ' +
  'so there is nothing here to measure — which is exactly how this defect survived (T-0359)';

// How many other boards' records persist() plausibly sees, and the N the stall
// was measured at: a handful of boards holding a few sessions each. It is also
// the N the defect multiplies by, so it sets the margin the assertion has.
const N = 20;

const fixtures = tempDir('briefboard-process-states-');
const spawned = [];
let seq = 0;

after(async () => {
  for (const proc of spawned.splice(0)) {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGKILL');
      await waitForExit(proc).catch(() => {});
    }
  }
});

/** N live processes of no interest to anybody, killed again by after(). */
function livePids(count) {
  const pids = [];
  for (let i = 0; i < count; i++) {
    const proc = spawn('sleep', ['600'], { stdio: 'ignore' });
    spawned.push(proc);
    pids.push(proc.pid);
  }
  return pids;
}

/** A `ps` of our own, first on PATH, that writes down every call it is given. */
function countingPs(body) {
  const dir = path.join(fixtures, `bin-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  const calls = path.join(dir, 'calls');
  fs.writeFileSync(calls, '');
  fs.writeFileSync(path.join(dir, 'ps'), body(calls), { mode: 0o755 });
  return {
    dir,
    calls: () => fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length,
    path: `${dir}${path.delimiter}${process.env.PATH}`,
  };
}

const REAL_PS = ['/bin/ps', '/usr/bin/ps'].find((p) => fs.existsSync(p));

/** Runs a `node -e` child to completion and hands back what it wrote. */
async function child(script, args, env, nodeArgs = []) {
  const proc = spawn(process.execPath, [...nodeArgs, '-e', script, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawned.push(proc);
  let out = '';
  let err = '';
  proc.stdout.on('data', (c) => (out += c));
  proc.stderr.on('data', (c) => (err += c));
  const code = await waitForExit(proc);
  assert.equal(code, 0, `the child failed:\n${err}`);
  return JSON.parse(out);
}

const SESSIONS = path.join(__dirname, '..', 'server', 'sessions.js');
const TRACE = path.join(__dirname, '..', 'server', 'trace.js');
const REPO_ROOT = path.join(__dirname, '..');

// ---------- the parser, which needs no `ps` at all ----------

describe('reading a state out of the table (T-0359)', () => {
  it('takes a pid and its state, and nothing that is not a process line', () => {
    const states = parseProcessStates(
      ['      1 S', '     14 Ss', '   4321 Z+', 'error: unknown option -- e', '', '   99'].join('\n')
    );
    assert.deepStrictEqual(
      [...states],
      [
        [1, 'S'],
        [14, 'Ss'],
        [4321, 'Z+'],
      ]
    );
  });

  it('carries no answer for a pid the table does not list', () => {
    assert.equal(parseProcessStates('1 S').get(4321), undefined);
  });
});

// ---------- what it answers, which must not have changed ----------

describe('the batched answer is the same answer (T-0202, T-0359)', () => {
  it('confirms disappearance when a successful process snapshot omits a previously seen PID', async () => {
    const observed = await child([
      'const assert = require("node:assert/strict");',
      'const cp = require("node:child_process");',
      'let scenario; let signals; let snapshots;',
      'cp.execFileSync = (file, args) => {',
      '  assert.equal(file, "ps");',
      '  assert.deepEqual(args, ["-eo", "pid=,state="]);',
      '  snapshots += 1;',
      '  if (scenario.state === "unavailable") throw Object.assign(new Error("ps unavailable"), { status: 1 });',
      '  return scenario.state ? `${process.pid} ${scenario.state}\\n` : "1 S\\n";',
      '};',
      'const { isProcessAlive } = require(process.argv[1]);',
      'process.kill = (pid, signal) => {',
      '  assert.equal(pid, process.pid);',
      '  assert.equal(signal, 0);',
      '  signals += 1;',
      '  if (signals > 1 && scenario.error) throw Object.assign(new Error(scenario.error), { code: scenario.error });',
      '  return true;',
      '};',
      'const cases = [',
      '  { error: "ESRCH" }, { error: "EPERM" }, { error: "EIO" }, {},',
      '  { state: "S" }, { state: "Z" }, { state: "unavailable" },',
      '];',
      'const answers = cases.map(input => {',
      '  scenario = input; signals = 0; snapshots = 0;',
      '  const alive = isProcessAlive(process.pid);',
      '  return [alive, signals, snapshots];',
      '});',
      'process.stdout.write(JSON.stringify(answers));',
    ].join('\n'), [SESSIONS]);

    assert.deepEqual(observed, WIN ? Array.from({ length: 7 }, () => [true, 1, 0]) : [
      [false, 2, 1], [true, 2, 1], [true, 2, 1], [true, 2, 1],
      [true, 1, 1], [false, 1, 1], [true, 1, 1],
    ]);
  });

  it('reads a zombie as dead, a live process as alive, and a freed pid as gone', {
    skip: WIN ? NEEDS_PS : false,
  }, async () => {
    const zombie = await stoppedPid();
    const [live] = livePids(1);
    const gone = await exitedPid();

    // One checker over the whole list, which is how the product asks now.
    const alive = aliveChecker();
    assert.equal(alive(zombie), false, 'a process that will never run another instruction was read as live');
    assert.equal(alive(live), true, 'a running process was read as dead — the expensive mistake (T-0202)');
    assert.equal(alive(gone), false);

    // And asked one at a time, which is the other way in. Same three answers:
    // isProcessAlive() is now this checker asked about a single pid.
    assert.equal(isProcessAlive(zombie), false);
    assert.equal(isProcessAlive(live), true);
    assert.equal(isProcessAlive(gone), false);

    // Nothing about a pid that is not one reaches the OS.
    for (const junk of [0, -1, 1.5, NaN, null, undefined, '123']) {
      assert.equal(aliveChecker()(junk), false, `${JSON.stringify(junk)} is not a pid`);
    }
  });
});

// ---------- what it costs, which is the card ----------

describe('a list of pids costs one `ps`, not one each (T-0359)', () => {
  it('asks the OS once for a list of every kind of pid at once', {
    skip: WIN ? NEEDS_PS : !REAL_PS ? 'no `ps` on this machine' : false,
  }, async () => {
    const zombie = await stoppedPid();
    const live = livePids(N);
    const gone = await exitedPid();
    const pids = [...live, zombie, gone];

    const ps = countingPs((calls) => `#!/bin/sh\necho call >> '${calls}'\nexec ${REAL_PS} "$@"\n`);
    const listFile = path.join(ps.dir, 'pids.json');
    fs.writeFileSync(listFile, JSON.stringify(pids));

    const answers = await child(
      [
        'const [sessions, listFile] = process.argv.slice(1);',
        'const { aliveChecker } = require(sessions);',
        'const pids = JSON.parse(require("fs").readFileSync(listFile, "utf8"));',
        'const alive = aliveChecker();',
        'process.stdout.write(JSON.stringify(pids.map((pid) => alive(pid))));',
      ].join('\n'),
      [SESSIONS, listFile],
      { PATH: ps.path }
    );

    // The fixture cannot make this true by itself: the answers below are the
    // real states of real processes, read through the fake `ps` that counted.
    assert.equal(ps.calls(), 1, `${pids.length} pids were asked about in ${ps.calls()} spawns`);
    assert.deepStrictEqual(
      answers,
      [...live.map(() => true), false, false],
      'the batched answers are not the ones every caller of this believes'
    );
  });
});

describe('the board goes on answering while it reconciles (T-0359)', () => {
  /** How long an in-flight request goes unanswered while `work` runs. */
  async function heldOpen(work) {
    const server = http.createServer((req, res) => res.end('answered'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const sock = net.connect(port, '127.0.0.1');
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    try {
      // The socket is already open, so these bytes reach the kernel without this
      // process taking another turn: what is measured after them is the board's
      // own silence and not a connect.
      const answered = new Promise((resolve) => sock.once('data', () => resolve(performance.now())));
      const sent = performance.now();
      sock.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      const out = work();
      return { ms: (await answered) - sent, out };
    } finally {
      sock.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  /** A project whose registry holds `pids.length` running sessions of other boards. */
  function projectWithForeignSessions(pids) {
    const root = path.join(fixtures, `project-${++seq}`);
    const dir = path.join(root, '.briefboard', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'registry.json'),
      JSON.stringify({
        version: REGISTRY_VERSION,
        sessions: pids.map((pid, i) => ({
          id: `T-1${String(i).padStart(3, '0')}`,
          board: pid,
          pid,
          status: 'running',
          startedAt: new Date(Date.now() - 60_000 + i).toISOString(),
          logPath: path.join(dir, `T-1${String(i).padStart(3, '0')}.log`),
        })),
        history: [],
        dropped: {},
      })
    );
    return root;
  }

  it(`answers across a reconcile of ${N} foreign records in about what ONE costs`, {
    skip: WIN ? NEEDS_PS : false,
  }, async () => {
    // Every record belongs to a board that is genuinely running, which is the
    // case that costs: a record whose board is gone is answered by kill(pid, 0)
    // and reaches no `ps` at all (50 of those cost 0.5 ms).
    const many = livePids(N);
    const one = projectWithForeignSessions(many.slice(0, 1));
    const all = projectWithForeignSessions(many);

    const idle = await heldOpen(() => null);

    // The budget is measured here rather than written down: what settles this is
    // the RATIO between one liveness check and N of them, and a wall-clock
    // threshold means different things on different machines and under load.
    // Three samples and the worst of them, so a single unlucky spawn does not
    // fail a correct build.
    let budget = 0;
    let single;
    for (let i = 0; i < 3; i++) {
      single = await heldOpen(() => readSessionRegistry(one));
      budget = Math.max(budget, single.ms);
    }
    const together = await heldOpen(() => readSessionRegistry(all));

    // Vacuity guards. The reconcile has to have had something to reconcile, and
    // the records have to have survived it: a record read as dead would be
    // marked interrupted and would prove nothing about the cost of asking.
    assert.equal(together.out.sessions.length, N);
    for (const record of together.out.sessions) {
      assert.equal(record.status, 'running', 'a live board was reconciled away');
    }
    assert.ok(budget > 0, 'one liveness check cost nothing measurable, so there is nothing to compare');

    assert.ok(
      together.ms <= budget * 5,
      `the board was silent for ${together.ms.toFixed(1)}ms across ${N} records while ONE costs ` +
        `${budget.toFixed(1)}ms (idle: ${idle.ms.toFixed(1)}ms). A cost that follows the number of ` +
        'records is one `ps` per record, which is the defect (T-0359).'
    );
  });
});

// ---------- the latch, which is a defect of its own ----------

describe('a `ps` that will not answer is not paid for twice (T-0359)', () => {
  it('latches on a timeout, and lets go of it again', {
    skip: WIN ? NEEDS_PS : false,
  }, async () => {
    // `exec`, so the fake `ps` IS the sleep: execFileSync kills the child it
    // started, and a shell that had forked would leave the sleep behind.
    const ps = countingPs((calls) => `#!/bin/sh\necho call >> '${calls}'\nexec sleep 30\n`);

    const steps = await child(
      [
        'const [sessions, calls] = process.argv.slice(1);',
        'const fs = require("fs");',
        'const { readProcessStates } = require(sessions);',
        'const spawns = () => fs.readFileSync(calls, "utf8").split("\\n").filter(Boolean).length;',
        // Its own budget and its own window: 2 s and a minute are the product's
        // numbers, and a test that waited them out would be the slowest in the
        // suite for no extra assurance.
        'const budget = { timeoutMs: 400, retryMs: 700 };',
        'const out = [];',
        'const step = (label) => {',
        '  const at = Date.now();',
        '  const table = readProcessStates(undefined, budget);',
        '  out.push({ label, table, ms: Date.now() - at, spawns: spawns() });',
        '};',
        'step("first");',
        'step("inside the window");',
        'setTimeout(() => {',
        '  step("after the window");',
        '  process.stdout.write(JSON.stringify(out));',
        '}, 900);',
      ].join('\n'),
      [SESSIONS, path.join(ps.dir, 'calls')],
      { PATH: ps.path }
    );

    const [first, inside, after_] = steps;
    // Nothing here reads a clock to make its point: a call that did not spawn
    // cannot have appended a line, so the counts alone say what was paid for.
    assert.equal(first.spawns, 1, 'the first call did not reach the fake `ps`');
    assert.equal(inside.spawns, 1, 'a `ps` that timed out was spawned again straight away — the latch missed it');
    assert.equal(after_.spawns, 2, 'the latch never let go: a machine that was briefly busy is not a machine without `ps`');

    // And the answer none of the three changed: no table, so every caller keeps
    // what kill(pid, 0) told it.
    for (const step of steps) assert.equal(step.table, null, `${step.label} invented a table`);

    assert.ok(first.ms >= 300, `the first call cost ${first.ms}ms, so it never waited for the fixture`);
    assert.ok(
      inside.ms < first.ms,
      `a latched call cost ${inside.ms}ms against the first call's ${first.ms}ms`
    );
  });
});

// ---------- the sibling reader, and this one Windows CAN see ----------

// Two stand-in process table queries, because `node -e` is the only one every
// platform this suite runs on has — no `ps`, no shell script, no PATH of its own.
// One hangs, and is what a machine past its budget looks like. The other records
// having been asked and exits, and is how the calls after it are counted.
//
// Deliberately not one command doing both: a command that must APPEND before it
// is killed at the budget is a test of how fast node starts (480-1183 ms
// measured here, against budgets in the hundreds), which is the class of test
// T-0270/T-0271/T-0272 spent a night removing.
const NEVER_ANSWERS = 'setTimeout(() => {}, 30000);';
const ANSWERS_NOTHING = 'require("fs").appendFileSync(process.argv[1], "call\\n");';

describe('the start-time table that will not answer either (T-0467)', () => {
  // readProcessStartTimes() is readProcessStates()'s sibling — same shape, same
  // three failures, same latch — and the difference that matters to this file is
  // that it RUNS ON WINDOWS, where every case above skips.
  //
  // Until this one it had no test at all. T-0457, T-0467 and T-0468 each argue
  // from its 60 s latch — "the file that lost the table loses it for the rest of
  // its run" is the whole of T-0467's cost — and not a line asserted that the
  // latch exists or that it ever lets go.
  it('latches on a timeout, and lets go of it again — the read a board pays for at start-up', async () => {
    const calls = path.join(fixtures, `start-times-calls-${++seq}`);
    fs.writeFileSync(calls, '');

    const steps = await child(
      [
        'const [sessions, calls, neverAnswers, answersNothing] = process.argv.slice(1);',
        'const fs = require("fs");',
        'const { readProcessStartTimes } = require(sessions);',
        'const spawns = () => fs.readFileSync(calls, "utf8").split("\\n").filter(Boolean).length;',
        // execFileSync kills the hanging one at the budget, so no sleeper is
        // left behind.
        'const hangs = [process.execPath, ["-e", neverAnswers]];',
        'const answers = [process.execPath, ["-e", answersNothing, calls]];',
        // Its own budget and its own window: ten seconds and a minute are the
        // product's numbers, and a test that waited them out would be the
        // slowest in the suite for no extra assurance. The second budget is
        // wide because that call is meant to SUCCEED wherever it is allowed to
        // run at all.
        'const out = [];',
        'const step = (label, command, timeoutMs) => {',
        '  const at = Date.now();',
        '  const table = readProcessStartTimes(command, { timeoutMs, retryMs: 700 });',
        '  out.push({ label, ran: table !== null, ms: Date.now() - at, spawns: spawns() });',
        '};',
        'step("first", hangs, 400);',
        'step("inside the window", answers, 20000);',
        'setTimeout(() => {',
        '  step("after the window", answers, 20000);',
        '  process.stdout.write(JSON.stringify(out));',
        '}, 1500);',
      ].join('\n'),
      [SESSIONS, calls, NEVER_ANSWERS, ANSWERS_NOTHING]
    );

    const [first, inside, after_] = steps;
    // Nothing here reads a clock to make its point: a call that did not spawn
    // cannot have appended a line, so the counts alone say what was paid for.
    assert.equal(first.ran, false, 'a read that timed out must answer null, never an invented table');
    assert.equal(first.spawns, 0, 'the hanging fixture appends nothing; only the counted one does');

    assert.equal(
      inside.spawns,
      0,
      'a read made straight after one that timed out reached the machine anyway. The latch is what ' +
        'stops one slow read becoming one per caller on a machine already too busy to answer, and ' +
        'it is why a test file that loses this table loses it for the rest of its run (T-0467).'
    );
    assert.equal(inside.ran, false, 'and a latched call answers null without asking anything');

    assert.equal(
      after_.spawns,
      1,
      'the latch never let go. A machine that was briefly busy is not a machine without a process ' +
        'table, and a board that gave up on it for good would answer unknown for the whole of its life'
    );
    assert.equal(after_.ran, true, 'once the window is over the reader really does ask the machine again');

    assert.ok(first.ms >= 300, `the first call cost ${first.ms}ms, so it never waited for the fixture`);
    assert.ok(inside.ms < first.ms, `a latched call cost ${inside.ms}ms against the first call's ${first.ms}ms`);
  });
});

// ---------- one spawn that did not happen is not a machine without the command ----------

// The failure this section is about cannot be waited for: it was seen once in
// 481 reads. So it is INJECTED, at the one boundary that matters — the spawn —
// and everything else in the child is the product's own code reading this
// machine's real process table.
//
// A `--require` preload is what makes that possible: server/sessions.js takes
// `execFileSync` out of node:child_process at load, so a module that replaces it
// on the builtin BEFORE that require is the last thing between the reader and
// the OS. It writes down every synchronous spawn — which is how the calls that
// never reached a program are counted at all — and fails the first `enoent` of
// them exactly as a spawn that did not happen fails.
//
// It cannot make any assertion below true by itself (T-0182): what it can do is
// refuse to spawn. Every table these cases get back is the real one, read
// through the real command, by the attempt the preload let past.
// The two refusals are a SEQUENCE and not a choice: `enoent` spawns first, then
// `etimedout` ones. That is the order the read meets them — a spawn that did not
// happen is retried at once, and what the retry then runs into is the case the
// budget decides — so a fixture asking for both stages the two-step failure the
// instrumented run actually recorded, rather than two unrelated ones.
function flakySpawn({ enoent = 0, etimedout = 0 } = {}) {
  const dir = path.join(fixtures, `flaky-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'spawns');
  fs.writeFileSync(log, '');
  const file = path.join(dir, 'preload.js');
  fs.writeFileSync(
    file,
    [
      "'use strict';",
      "const fs = require('node:fs');",
      "const childProcess = require('node:child_process');",
      `const LOG = ${JSON.stringify(log)};`,
      `let failures = ${enoent};`,
      `let killed = ${etimedout};`,
      'const real = childProcess.execFileSync;',
      'childProcess.execFileSync = function (file, args, options) {',
      "  fs.appendFileSync(LOG, file + '\\n');",
      '  if (failures > 0) {',
      '    failures -= 1;',
      // The error node itself throws when a program is not there, field by
      // field. Measured rather than imagined (node v24.18.0, Windows 11):
      //
      //   message 'spawnSync <file> ENOENT', code 'ENOENT',
      //   syscall 'spawnSync <file>', path <file>, status null, stderr null
      //
      // `stderr` is the one that must not be guessed: the reader's last test is
      // whether the command SAID anything, and a spawn that never happened
      // cannot have. `errno` is left off because its number is per-platform and
      // nothing reads it.
      "    const e = new Error('spawnSync ' + file + ' ENOENT');",
      "    e.code = 'ENOENT';",
      "    e.syscall = 'spawnSync ' + file;",
      '    e.path = file;',
      '    e.spawnargs = args;',
      '    e.status = null;',
      '    e.stderr = null;',
      '    throw e;',
      '  }',
      '  if (killed > 0) {',
      '    killed -= 1;',
      // What node throws when its own timer fires and it kills the child, field
      // by field. Measured, not imagined — one instrumented full suite on this
      // machine (node v24.18.0, Windows 11, 2026-08-28) killed nine of these,
      // every one of them:
      //
      //   message 'spawnSync <file> ETIMEDOUT', code 'ETIMEDOUT',
      //   signal 'SIGTERM', status null, stdout '', stderr ''
      //
      // `stdout` is empty on eight of the nine and held the whole table on the
      // ninth; empty is the shape used here because it is the common one and
      // because a partial table is a different case with a card of its own.
      // `errno` is left off for the reason the ENOENT branch leaves it off.
      "    const e = new Error('spawnSync ' + file + ' ETIMEDOUT');",
      "    e.code = 'ETIMEDOUT';",
      "    e.syscall = 'spawnSync ' + file;",
      '    e.path = file;',
      '    e.spawnargs = args;',
      '    e.status = null;',
      "    e.signal = 'SIGTERM';",
      "    e.stdout = '';",
      "    e.stderr = '';",
      '    throw e;',
      '  }',
      '  return real.call(this, file, args, options);',
      '};',
      '',
    ].join('\n')
  );
  return {
    file,
    spawns: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

// A name no machine has a program for, which is where the real ENOENT comes
// from once the injected one has been spent.
const NO_SUCH_COMMAND = 'a-command-this-machine-does-not-have';
// A command that RAN and complained — the other half of the branch this card
// separates, and evidence about the command rather than about a moment.
const COMPLAINS = "process.stderr.write('no such option'); process.exit(1);";

// Every case here compares what the reader did against what this machine can
// really answer, so a machine that cannot answer at all has nothing to compare.
function tableOrReason() {
  const snapshot = processStartTimes();
  if (snapshot && snapshot.times.get(process.pid)) return false;
  return (
    "needs this machine's own process table: what these cases assert is that a real read happens " +
    'after a failed spawn, and there is no real read to be had here'
  );
}

describe('a spawn that flaked is not a platform without a process table (T-0471)', () => {
  const needsTable = tableOrReason();

  // The one case here with no `skip: needsTable`, and the reason is the whole of
  // what changed (T-0495). The other three need this machine to answer, because
  // what they compare is a real table against a real table. This one no longer
  // does: after the retry the board either knows when it started or knows why it
  // does not, and both of those are true on a machine that answers instantly and
  // on one that will not answer at all. Skipping it where the table refuses used
  // to remove the case exactly where its obligation matters most.
  it('spawns again at once, and the entry then says either when the board started or why it does not know', async () => {
    const flaky = flakySpawn({ enoent: 1 });
    const project = path.join(fixtures, `project-trace-${++seq}`);
    fs.mkdirSync(project, { recursive: true });

    // The whole cost of this defect in one value: a board writes its own
    // registry entry once, at start-up, and the start time in it is the table's
    // answer about this process. One failed spawn used to make that `''`, which
    // every later reader reads as 'unknown' — T-0404's mechanism switched off
    // for a board that is running right now.
    const out = await child(
      [
        'const [trace, project, installRoot] = process.argv.slice(1);',
        'const { writeBoardTrace } = require(trace);',
        // The port is never bound: nothing here starts a board, and the entry is
        // written for its `since` alone.
        'const written = writeBoardTrace(project, { port: 65535, host: "127.0.0.1", installRoot });',
        'const { since, sinceUnknown } = written.trace;',
        'process.stdout.write(JSON.stringify({ since, sinceUnknown, keys: Object.keys(written.trace) }));',
      ].join('\n'),
      [TRACE, project, REPO_ROOT],
      {},
      ['--require', flaky.file]
    );

    const spawns = flaky.spawns();
    assert.deepStrictEqual(
      spawns,
      [processTableCommand()[0], processTableCommand()[0]],
      'the read gave up on the first failed spawn. A board asks this table ONCE, at start-up, so a ' +
        'window that lets go a minute later arrives after the entry has been written and recovers ' +
        'nothing — the second spawn has to be inside the same read (T-0471)'
    );
    // What the board OWES after a flaked spawn, which is not what this line used
    // to demand (T-0495).
    //
    // It demanded `since !== ''` — that the genuine second read then SUCCEEDED.
    // That is a fact about the machine at that moment, not about the retry above
    // it, and this project has a name for a check justified by one population and
    // met by another. Measured, one instrumented full suite on this machine
    // (Windows 11, node v24.18.0, 2026-08-28): answered reads p50 3697 ms, p99
    // 9600 ms against a 10 000 ms budget, ten boards of 501 left with no start
    // time at all — and THIS case's own read taken at 7875 ms of that budget in a
    // run where it passed. It was a coin flip with 21% of margin, and the product
    // never guaranteed the property it was reading as a guarantee.
    //
    // The obligation that IS the product's, and that a board can always meet: it
    // either knows when it started or knows why it does not. The failure this
    // guards is the one that actually costs something — an entry both empty and
    // silent, which every reader is obliged to treat as an entry written before
    // the field existed, so a board refused the table five seconds ago is
    // reported as one too old to ask.
    assert.ok(
      out.since !== '' || (typeof out.sinceUnknown === 'string' && out.sinceUnknown !== ''),
      "the board wrote `since: ''` into its own registry entry and said nothing about why. Empty " +
        'AND silent is the one answer no reader can work with: it is what a board from before ' +
        'T-0404 writes, so a board refused the table five seconds ago is reported as one too old to ' +
        'carry the field at all — and that sentence is printed to whoever is deciding whether to ' +
        'release a session (T-0404, T-0471, T-0495)'
    );

    if (out.since) {
      // And it is the machine's answer, not a shape the fixture could have made:
      // the preload can only refuse to spawn, and this string came back from the
      // real table through the attempt it let past.
      assert.ok(
        Number.isFinite(Date.parse(out.since.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T'))),
        `the entry carries ${JSON.stringify(out.since)}, which is not a time any reader can compare`
      );
      assert.ok(
        !out.keys.includes('sinceUnknown'),
        'an entry that knows when its board started also carries a reason it does not know'
      );
    }
  });

  it('gives a missing command a second spawn and a window, and then stops asking for good', {
    skip: needsTable,
  }, async () => {
    // Nothing injected: the command really is not there, which is the case the
    // permanent latch exists for.
    const flaky = flakySpawn();

    const steps = await child(
      [
        'const [sessions, missing] = process.argv.slice(1);',
        'const { readProcessStartTimes, processTableCommand } = require(sessions);',
        'const gone = [missing, []];',
        'const real = processTableCommand();',
        // A minute is the product's window and would be the slowest test in the
        // suite; the budget stays wide because the calls with the real command
        // are meant to succeed wherever they are allowed to run at all.
        'const budget = { timeoutMs: 20000, retryMs: 600 };',
        'const out = [];',
        'const step = (label, command) => {',
        '  out.push({ label, ran: readProcessStartTimes(command, budget) !== null });',
        '};',
        'step("first", gone);',
        'step("straight after", real);',
        'setTimeout(() => {',
        // The missing command again, deliberately: a REAL table here would
        // answer, and an answer forgives the failed spawns before it.
        '  step("after the window", gone);',
        '  step("straight after that", real);',
        '  setTimeout(() => {',
        '    step("a window later still", real);',
        '    process.stdout.write(JSON.stringify(out));',
        '  }, 900);',
        '}, 900);',
      ].join('\n'),
      [SESSIONS, NO_SUCH_COMMAND],
      {},
      ['--require', flaky.file]
    );

    const spawns = flaky.spawns();
    assert.deepStrictEqual(
      steps.map((s) => s.ran),
      [false, false, false, false, false],
      'a read of a table nothing could give up answered something'
    );
    // Counted, not timed: a call that did not spawn cannot have appended a line,
    // so these three lines are the whole price of the retry.
    assert.deepStrictEqual(
      spawns,
      [NO_SUCH_COMMAND, NO_SUCH_COMMAND, NO_SUCH_COMMAND],
      `the reader spawned ${spawns.length} time(s) (${spawns.join(', ')}). Two at once and one more ` +
        'after the window is the budget; anything less never retried the flake, and anything more ' +
        "put a failed spawn back on the registry's hot path (T-0359, T-0471)"
    );
  });

  it('and a read that answered forgives the spawn that failed before it', {
    skip: needsTable,
  }, async () => {
    // What the budget counts is CONSECUTIVE failures. A board can run for a day,
    // and three unrelated flakes in that day are still three moments — treating
    // them as a platform without the command would switch the check off on a
    // machine that has answered a hundred times in between.
    const flaky = flakySpawn({ enoent: 1 });

    const steps = await child(
      [
        'const [sessions, missing] = process.argv.slice(1);',
        'const { readProcessStartTimes, processTableCommand } = require(sessions);',
        'const budget = { timeoutMs: 20000, retryMs: 600 };',
        'const out = [];',
        'const step = (label, command) => {',
        '  out.push({ label, ran: readProcessStartTimes(command, budget) !== null });',
        '};',
        'step("flaked, then answered", processTableCommand());',
        'step("and a later failure", [missing, []]);',
        'process.stdout.write(JSON.stringify(out));',
      ].join('\n'),
      [SESSIONS, NO_SUCH_COMMAND],
      {},
      ['--require', flaky.file]
    );

    assert.deepStrictEqual(steps.map((s) => s.ran), [true, false]);
    const table = processTableCommand()[0];
    assert.deepStrictEqual(
      flaky.spawns(),
      [table, table, NO_SUCH_COMMAND, NO_SUCH_COMMAND],
      'the later failure was given only what was left of the first one\'s budget, so a board that ' +
        'flaked once in the morning has less of a retry in the afternoon than one that never did'
    );
  });

  it('and a command that ran and complained is held against it straight away', {
    skip: needsTable,
  }, async () => {
    const flaky = flakySpawn();

    const steps = await child(
      [
        'const [sessions, complains] = process.argv.slice(1);',
        'const { readProcessStartTimes, processTableCommand } = require(sessions);',
        'const budget = { timeoutMs: 20000, retryMs: 600 };',
        'const out = [];',
        'const step = (label, command) => {',
        '  out.push({ label, ran: readProcessStartTimes(command, budget) !== null });',
        '};',
        'step("complains", [process.execPath, ["-e", complains]]);',
        'step("straight after", processTableCommand());',
        // A window later the real command would answer, and this reader must
        // still not be asking: that is the difference between a moment and a
        // command this machine cannot be asked with.
        'setTimeout(() => {',
        '  step("a window later", processTableCommand());',
        '  process.stdout.write(JSON.stringify(out));',
        '}, 900);',
      ].join('\n'),
      [SESSIONS, COMPLAINS],
      {},
      ['--require', flaky.file]
    );

    assert.deepStrictEqual(steps.map((s) => s.ran), [false, false, false]);
    assert.deepStrictEqual(
      flaky.spawns(),
      [process.execPath],
      'a command that ran and wrote to stderr was spawned again. That is not the same evidence as a ' +
        'spawn that did not happen: it is a fact about the COMMAND, and asking it twice only has it ' +
        'say the same thing twice (T-0471)'
    );
  });

  it('gives `ps` the same second spawn, and the same eventual silence', {
    skip: WIN ? NEEDS_PS : false,
  }, async () => {
    // readProcessStates() is the sibling reader and shares the rule; on Windows
    // it answers null before it spawns anything, which is why this case is the
    // one here that cannot run on the machine the card was measured on.
    const flaky = flakySpawn();

    const steps = await child(
      [
        'const [sessions, missing] = process.argv.slice(1);',
        'const { readProcessStates, processStatesCommand } = require(sessions);',
        'const gone = [missing, []];',
        'const budget = { timeoutMs: 5000, retryMs: 600 };',
        'const out = [];',
        'const step = (label, command) => {',
        '  out.push({ label, ran: readProcessStates(command, budget) !== null });',
        '};',
        'step("first", gone);',
        'step("straight after", processStatesCommand());',
        'setTimeout(() => {',
        '  step("after the window", gone);',
        '  step("a window later still", processStatesCommand());',
        '  process.stdout.write(JSON.stringify(out));',
        '}, 900);',
      ].join('\n'),
      [SESSIONS, NO_SUCH_COMMAND],
      {},
      ['--require', flaky.file]
    );

    assert.deepStrictEqual(
      steps.map((s) => s.ran),
      [false, false, false, false],
      'a `ps` nothing could run answered something'
    );
    assert.deepStrictEqual(
      flaky.spawns(),
      [NO_SUCH_COMMAND, NO_SUCH_COMMAND, NO_SUCH_COMMAND],
      'the zombie check follows the same rule as the table above it, and by the same three spawns'
    );
  });
});

// ---------- a board that could not read its own start time says which ----------

// The read above is the one a board pays for at start-up, and it is not always
// won. One instrumented full suite on this machine (Windows 11, node v24.18.0,
// 2026-08-28, 542 synchronous reads by 501 processes) left ten boards with no
// start time of their own: nine because PowerShell was killed at
// TABLE_SYNC_TIMEOUT_MS — ETIMEDOUT/SIGTERM at 10.0-10.3 s, against answered
// reads whose p99 was 9.6 s — and one because the spawn did not happen twice
// running. All ten wrote the same empty field a board from before T-0404 writes,
// and the reader of that field could then only report the older possibility: an
// entry too old to carry a start time. For those ten boards that sentence was
// false, and it is printed to whoever is deciding whether to release a session
// (T-0495).
//
// These cases need no process table at all, which is the point of injecting the
// failure rather than waiting for it: a machine that answers instantly reaches
// this branch exactly as one that is choking.
describe('a board that could not read its own start time records why (T-0495)', () => {
  it('writes the empty field and the refusal that produced it', async () => {
    const flaky = flakySpawn({ etimedout: 1 });
    const project = path.join(fixtures, `project-unread-${++seq}`);
    fs.mkdirSync(project, { recursive: true });

    const out = await child(
      [
        'const [trace, project, installRoot] = process.argv.slice(1);',
        'const { writeBoardTrace } = require(trace);',
        'const written = writeBoardTrace(project, { port: 65535, host: "127.0.0.1", installRoot });',
        'process.stdout.write(JSON.stringify(written.trace));',
      ].join('\n'),
      [TRACE, project, REPO_ROOT],
      {},
      ['--require', flaky.file]
    );

    assert.deepStrictEqual(
      flaky.spawns(),
      [processTableCommand()[0]],
      'a read killed at its budget was spawned again. A timeout is a fact about a MOMENT and ' +
        'already has a window; giving it a second spawn here would double the stall every board ' +
        'pays at start-up before giving up, which is the cost T-0138 refuses for the budget itself'
    );
    assert.equal(out.since, '', 'the machine was refused, so there is no start time to write');
    assert.equal(
      out.sinceUnknown,
      'table-timeout',
      'and the entry says WHICH refusal it was. Without it this entry is indistinguishable from ' +
        'one written before the field existed, and a reader shown the wrong one of those is told ' +
        'that a board running right now is an entry too old to check'
    );
  });

  it('says nothing at all when the field was filled, and nothing to invent when it was staged', async () => {
    // No injected failure: the real table answers, and an entry that HAS a start
    // time carries no reason, because there is nothing a reason could add. This
    // is also what keeps the field from becoming decoration on every entry.
    const flaky = flakySpawn();
    const project = path.join(fixtures, `project-unread-${++seq}`);
    fs.mkdirSync(project, { recursive: true });

    const out = await child(
      [
        'const [trace, project, installRoot] = process.argv.slice(1);',
        'const { writeBoardTrace } = require(trace);',
        'const own = writeBoardTrace(project, { port: 65535, host: "127.0.0.1", installRoot });',
        // The two shapes a fixture stages, neither of which asked anything: an
        // entry for a pid this process does not hold, and one deliberately empty
        // to stand in for a board from before the field existed.
        'const other = writeBoardTrace(project, { port: 65535, host: "127.0.0.1", installRoot, pid: 4242 });',
        'const staged = writeBoardTrace(project, { port: 65535, host: "127.0.0.1", installRoot, pid: 4243, since: "" });',
        'process.stdout.write(JSON.stringify({ own: own.trace, other: other.trace, staged: staged.trace }));',
      ].join('\n'),
      [TRACE, project, REPO_ROOT],
      {},
      ['--require', flaky.file]
    );

    if (out.own.since) {
      assert.ok(
        !('sinceUnknown' in out.own),
        `an entry that carries ${JSON.stringify(out.own.since)} also carries a reason it is missing`
      );
    } else {
      // This machine really would not answer. Then the case above is what this
      // one would repeat, and the claim worth making here is only that the two
      // staged shapes below stay silent.
      assert.equal(typeof out.own.sinceUnknown, 'string');
    }
    for (const [what, trace] of [
      ['an entry written for another pid', out.other],
      ['an entry staged empty on purpose', out.staged],
    ]) {
      // Both halves, and the second is the one that matters most: an entry for
      // a pid this process does not hold must carry NO start time, never this
      // process's. Writing ours there would file a start time under a stranger's
      // pid — a token that agrees with nothing and would read as 'differs' the
      // moment anybody compared it.
      assert.equal(trace.since, '', `${what} carries a start time that was never read for it`);
      assert.ok(
        !('sinceUnknown' in trace),
        `${what} claims a refusal. Nothing was asked for it — Node reads its own start time and no ` +
          "other's — and a reason there would tell a reader this entry is NOT one from before the " +
          'field existed, which is exactly what it is standing in for'
      );
    }
  });
});
