'use strict';

// Tests for tools/test-run.mjs — the `npm test` wrapper that fails a run which
// left the working copy dirty (T-0111). Each case is a throwaway git repository
// with one fixture test file, so what is asserted is the guard's own behaviour.

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const { tempDir } = require('./helpers/tmp.js');
const { waitFor, SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
const { waitForExit } = require('./helpers/bounded.js');
const { isProcessAlive } = require('../server/sessions.js');

const TEST_RUN = path.join(__dirname, '..', 'tools', 'test-run.mjs');
const WIN = process.platform === 'win32';

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return res.stdout;
}

// A repository holding one tracked file and one fixture test.
//
// Three git processes and not six: the identity goes on the commit with `-c`
// rather than into three `git config` runs of its own. What a spawn costs is
// the machine's and not git's — measured under four concurrent full suites
// (Windows 11, node v24.18.0, 24 cores, 2026-08-17), building this repository
// cost 18.5-29.9s the old way against 7.5-13.8s this way, inside a test whose
// own limit is two minutes and which then spends most of the rest on the run.
// The commit stays: without it the fixture files are untracked before the run as
// well as after, and the guard, which compares the two, would have nothing to
// notice (T-0263).
function makeRepo(fixtureSource, alongside = {}) {
  const root = fs.realpathSync(tempDir('briefboard-test-run-'));
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'original\n');
  fs.writeFileSync(path.join(root, 'fixture.test.js'), fixtureSource);
  for (const [name, source] of Object.entries(alongside)) {
    // A name may carry a directory (doc/backlog.md), because the licensed path
    // the guard knows about is spelled that way and has to exist as that path.
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  git(['init'], root);
  git(['add', '.'], root);
  git(
    ['-c', 'user.email=test@briefboard.invalid', '-c', 'user.name=briefboard test',
      '-c', 'commit.gpgsign=false', 'commit', '-m', 'init'],
    root
  );
  return root;
}

// The per-test limit the whole suite runs under, read off the wrapper that sets
// it so the two cannot drift apart.
const WRAPPER_SOURCE = fs.readFileSync(TEST_RUN, 'utf8');
const PER_TEST_LIMIT = WRAPPER_SOURCE.match(/TEST_TIMEOUT_MS = [^|]*\|\| '(\d+)'/);
if (!PER_TEST_LIMIT) throw new Error(`the per-test limit can no longer be read out of ${TEST_RUN}`);
const PER_TEST_LIMIT_MS = Number(PER_TEST_LIMIT[1]);

// The longest an honest, GREEN run of one trivial test has been measured to
// take here: four concurrent full suites, 2026-08-17. None of it was the guard
// working — 13.3s of node booting the wrapper, 30.3s of the inner `node --test`
// and 5.8s of `git status --porcelain` twice, which is the whole of what the
// wrapper spends on git and a tenth of the flat 60s that used to bound this
// call (T-0263).
const SLOWEST_LOADED_GUARD_MS = 49333;

// A bound between two things it must not cross: above what a loaded machine
// makes an honest run cost, and below the per-test limit, which otherwise ends
// the test first and leaves this one bounding nothing. It cannot simply be
// dropped in favour of that limit — spawnSync is synchronous, so --test-timeout
// cannot interrupt it, and that is why the bound is here at all.
const GUARD_TIMEOUT_MS = PER_TEST_LIMIT_MS * 0.75;

// `wrapper` is the wrapper to run, which is the real one everywhere except in
// the mutation cases below (see mutantWrapper).
function runGuard(
  root,
  extraEnv = {},
  extraArgs = [],
  target = 'fixture.test.js',
  nodeArgs = [],
  wrapper = TEST_RUN
) {
  // node:test sets NODE_TEST_CONTEXT in this process; inherited, it makes the
  // nested runner serialize to its parent instead of reporting.
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, [...nodeArgs, wrapper, ...extraArgs, target], {
    cwd: root,
    encoding: 'utf8',
    env,
    // The guard under test is what stops runs from hanging; if it ever fails to,
    // this test has to say so rather than join the hang.
    timeout: GUARD_TIMEOUT_MS,
  });
  return {
    status: res.status,
    out: `${res.stdout}${res.stderr}`,
    killed: res.signal !== null,
    signal: res.signal,
    errorCode: res.error?.code,
  };
}

function guardFailureContext({ status, signal, errorCode, out }) {
  return `nested runner status=${status ?? 'none'}, signal=${signal ?? 'none'}, spawn error=${errorCode ?? 'none'}\n${out}`;
}

const CLEAN_TEST = `'use strict';
const { it } = require('node:test');
it('writes nothing', () => {});
`;

const DIRTYING_TEST = `'use strict';
const { it } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
it('writes into a tracked repository file', () => {
  fs.writeFileSync(path.join(process.cwd(), 'tracked.txt'), 'polluted\\n');
});
`;

const UNTRACKED_TEST = `'use strict';
const { it } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
it('leaves a new file behind in the repository', () => {
  fs.writeFileSync(path.join(process.cwd(), 'leftover.txt'), 'stray\\n');
});
`;

const FAILING_TEST = `'use strict';
const { it } = require('node:test');
const assert = require('node:assert/strict');
it('fails', () => assert.strictEqual(1, 2));
`;

// The write the licence exists for (T-0383): a worker's status transition into
// the shared checkout's doc/backlog.md, which agents/WORKER.md instructs and
// which lands while a run is in flight. It is made from a test here only because
// a test is the only writer this harness has — and that is exactly the card's
// difficulty, since what git shows the guard is the same line either way.
const LICENSED_WRITE_TEST = `'use strict';
const { it } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
it('writes the one path another process is licensed to write', () => {
  fs.writeFileSync(path.join(process.cwd(), 'doc', 'backlog.md'), '- T-0001 in_progress\\n');
});
`;

// The licence is one file, not the directory it sits in. This neighbour is what
// says so: same directory, no licence, and the run must still fail.
const DOC_SIBLING_TEST = `'use strict';
const { it } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
it('writes a repository file that happens to live under doc/', () => {
  fs.writeFileSync(path.join(process.cwd(), 'doc', 'notes.md'), 'polluted\\n');
});
`;

// Both at once, so a licensed change cannot launder an unlicensed one it
// arrives with.
const LICENSED_AND_NOT_TEST = `'use strict';
const { it } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
it('writes the licensed path and one other', () => {
  fs.writeFileSync(path.join(process.cwd(), 'doc', 'backlog.md'), '- T-0001 in_progress\\n');
  fs.writeFileSync(path.join(process.cwd(), 'tracked.txt'), 'polluted\\n');
});
`;

const BACKLOG_BEFORE = '- T-0001 ready\n';

// A copy of the wrapper with one thing taken out of it, run against the same
// fixture as the real one, so each case below is proved against the mistake it
// guards rather than against the tree as it happens to stand (T-0130). Both
// halves need it: without the mutant, "a licensed change passes" is also what a
// broken guard, a guard that never ran, and a run that changed nothing all look
// like.
//
// The copy lives outside the repository, so its two references to the counting
// reporter — an import and the reporter flag — are rewritten to that file's real
// URL. Nothing else in the wrapper is resolved relatively at run time: the
// compact reporter is named only in the argument list a bare run falls back to,
// and every run here names its own target.
const COUNT_REPORTER_SPEC = "'./test-count-reporter.mjs'";
const COUNT_REPORTER_URL = pathToFileURL(
  path.join(__dirname, '..', 'tools', 'test-count-reporter.mjs')
).href;

function mutantWrapper(what, find, replace) {
  assert.ok(
    WRAPPER_SOURCE.includes(find),
    `${what}: ${TEST_RUN} no longer contains ${find}, so this mutation proves nothing`
  );
  const source = WRAPPER_SOURCE.split(find)
    .join(replace)
    .split(COUNT_REPORTER_SPEC)
    .join(JSON.stringify(COUNT_REPORTER_URL));
  const file = path.join(fs.realpathSync(tempDir('briefboard-test-run-mutant-')), 'test-run.mjs');
  fs.writeFileSync(file, source);
  return file;
}

describe('tools/test-run.mjs — the working copy must survive a run (T-0111)', () => {
  it('passes a green run that touched no repository file', () => {
    const { status, out } = runGuard(makeRepo(CLEAN_TEST));
    assert.strictEqual(status, 0, out);
    assert.ok(!/dirty/.test(out), out);
  });

  it('fails a green run that modified a tracked file, and names it', () => {
    const root = makeRepo(DIRTYING_TEST);
    const { status, out } = runGuard(root);
    assert.notStrictEqual(status, 0, 'a run that dirtied the working copy must not pass');
    assert.match(out, /left the working copy dirty/);
    assert.match(out, /tracked\.txt/);
    // The guard reports the pollution; it does not undo it.
    assert.strictEqual(fs.readFileSync(path.join(root, 'tracked.txt'), 'utf8'), 'polluted\n');
  });

  it('fails a run that left a new untracked file in the repository', () => {
    const { status, out } = runGuard(makeRepo(UNTRACKED_TEST));
    assert.notStrictEqual(status, 0);
    assert.match(out, /leftover\.txt/);
  });

  it('ignores changes that were already there before the run', () => {
    const root = makeRepo(CLEAN_TEST);
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'edited by the developer\n');
    const { status, out } = runGuard(root);
    assert.strictEqual(status, 0, out);
  });

  // T-0383. The guard sees that the tree changed and cannot see who changed it,
  // and this project deliberately runs processes that write doc/backlog.md while
  // a suite runs. So that one path is licensed, everything else is not, and both
  // halves are proved against a wrapper with the relevant piece removed.
  it('does not fail a run whose only change is the licensed path, and says why', () => {
    const root = makeRepo(LICENSED_WRITE_TEST, { 'doc/backlog.md': BACKLOG_BEFORE });
    const { status, out } = runGuard(root);
    assert.strictEqual(status, 0, out);
    // Nothing becomes silent: the change is printed, and named as licensed.
    assert.match(out, /doc\/backlog\.md/);
    assert.match(out, /licensed/);
    assert.ok(!/left the working copy dirty/.test(out), out);
  });

  it('passes that run because of the licence and not for some other reason', () => {
    const withoutLicence = mutantWrapper(
      'the licensed set',
      "new Set(['doc/backlog.md'])",
      'new Set()'
    );
    const root = makeRepo(LICENSED_WRITE_TEST, { 'doc/backlog.md': BACKLOG_BEFORE });
    const { status, out } = runGuard(root, {}, [], 'fixture.test.js', [], withoutLicence);
    assert.notStrictEqual(status, 0, `without the licence this run must fail: ${out}`);
    assert.match(out, /left the working copy dirty/);
    assert.match(out, /doc\/backlog\.md/);
  });

  it('fails a change to another path under doc/: the licence is one file, not a directory', () => {
    const root = makeRepo(DOC_SIBLING_TEST, { 'doc/notes.md': 'original\n' });
    const { status, out } = runGuard(root);
    assert.notStrictEqual(status, 0, out);
    assert.match(out, /left the working copy dirty/);
    assert.match(out, /doc\/notes\.md/);
  });

  it('fails that run because of the guard and not for some other reason', () => {
    const withoutGuard = mutantWrapper(
      'the working-copy snapshot',
      'const before = workingCopy();',
      'const before = null;'
    );
    const root = makeRepo(DOC_SIBLING_TEST, { 'doc/notes.md': 'original\n' });
    const { status, out } = runGuard(root, {}, [], 'fixture.test.js', [], withoutGuard);
    assert.strictEqual(status, 0, `with the guard gone this run must pass: ${out}`);
    assert.ok(!/left the working copy dirty/.test(out), out);
  });

  it('fails a run that changed the licensed path and one other, and names both', () => {
    const root = makeRepo(LICENSED_AND_NOT_TEST, { 'doc/backlog.md': BACKLOG_BEFORE });
    const result = runGuard(root);
    const context = guardFailureContext(result);
    assert.notStrictEqual(result.status, 0, context);
    assert.match(result.out, /left the working copy dirty/, context);
    assert.match(result.out, /tracked\.txt/, context);
    assert.match(result.out, /doc\/backlog\.md/, context);
  });

  it('reports the nested runner status, signal and spawn error when output is empty', () => {
    const outcome = { status: null, signal: 'SIGTERM', errorCode: 'ETIMEDOUT', out: '' };
    assert.equal(guardFailureContext(outcome), 'nested runner status=none, signal=SIGTERM, spawn error=ETIMEDOUT\n');
    assert.equal(outcome.out, '');
    assert.equal(
      guardFailureContext({ status: 1, signal: null, out: 'guard output' }),
      'nested runner status=1, signal=none, spawn error=none\nguard output'
    );
  });

  it('still propagates a test failure', () => {
    const { status } = runGuard(makeRepo(FAILING_TEST));
    assert.notStrictEqual(status, 0);
  });
});

// T-0124: the suite hung forever three times in ~30 runs — a worker at 0% CPU,
// its server alive, no test ever failing. Whatever else is bounded, this is the
// backstop that makes "hangs forever" impossible: every test runs under a limit,
// and hitting it ends that test, fails the run, and lets the process leave.

// Reports the exec args the runner really started the test file with, so the
// limit is read off a live run rather than off the source that sets it. It goes
// to a file, not to stdout: the compact reporter prints a passing file's output
// nowhere, and writing inside the repository is what the guard above forbids.
const EXEC_ARGS_TEST = `'use strict';
const { it } = require('node:test');
const fs = require('node:fs');
it('reports how it was started', () => {
  fs.writeFileSync(process.env.EXEC_ARGS_OUT, process.execArgv.join(' '));
});
`;

// A hang is a wait that never comes WHILE something keeps the process alive —
// T-0124's own incident was a worker at 0% CPU with its server still listening.
// A bare `new Promise(() => {})` is not that: it holds no handle, so the event
// loop empties, and Node ends the test as `cancelledByParent` ("Promise
// resolution is still pending but the event loop has already resolved") without
// the limit ever being reached. That is what this fixture used to be, and it
// left the guard proving nothing on either platform (T-0244, T-0245): on Linux
// the limit was never reached, and on Windows, where it was, nothing ever ended
// the run. The timer is what makes this a hang, and nothing here helps the
// runner recover from it — that is the runner's job, and the point.
const HANGING_TEST = `'use strict';
const { it } = require('node:test');
it('runs before the hanging one', () => {});
it('never finishes', () => new Promise(() => { setInterval(() => {}, 50); }));
it('runs after the hanging one', () => {});
`;

// The same hang, except that the run is allowed to end once the limit has dealt
// with it: the timer is reachable from the test AFTER the hanging one, which
// Node runs only once the limit has ended that test (measured: `not ok 2 ...
// testTimeoutFailure` at 2053ms, `ok 3` at 2057ms, exit 1 at 2115ms).
//
// It cannot make its own assertion true (T-0182). While the hanging test runs
// the timer is live and unreachable, so the event loop cannot empty and Node
// cannot end that test any way but on the limit; if the limit never fires, the
// third test never runs, the release never happens, and the run hangs exactly as
// the fixture above does.
// The hang of T-0245 in its second shape: every test passes and the RUN cannot
// leave, because a test left a live timer behind. The runner reports the file
// complete and then sits there — so at the kill there is genuinely nothing
// running, and the message has to say that rather than name the last test to
// finish.
const LEAKED_TIMER_TEST = `'use strict';
const { it } = require('node:test');
it('leaves a timer behind and passes', () => { setInterval(() => {}, 50); });
`;

const RELEASING_HANG_TEST = `'use strict';
const { it } = require('node:test');
let held;
it('runs before the hanging one', () => {});
it('never finishes', () => new Promise(() => { held = setInterval(() => {}, 50); }));
it('runs after the hanging one', () => { clearInterval(held); });
`;

// Far out of the way of a per-test limit of 1500ms, and not a budget anything is
// expected to reach: in the run below it is the backstop for the limit failing
// to fire at all, and reaching it is a failure with its own message.
const SILENCE_OUT_OF_REACH_MS = '30000';

// How long the fixture below refuses to say anything. Synchronous and
// unconditional, so nothing but time passes and nothing about the machine
// decides whether it happens: on a quiet machine this run is slow to start
// because the fixture makes it slow, and the assertions do not depend on the
// machine ever being busy (T-0182).
const SLOW_START_MS = 5000;

// A loaded machine's start-up, staged: the run says nothing for SLOW_START_MS,
// then reports a passing test, then hangs. It is the situation the wrapper met
// in 2 of 4 concurrent suites — killed at a 2000ms budget before `node --test`
// had printed a line, so the message relayed a run that had reported nothing
// and the assertion on what it printed had nothing to match (T-0266).
//
// Measured, spawn to first byte of HANGING_TEST above: 0.6s idle, and 6.5s to
// 29.1s over eight reads under four concurrent full suites. Charged to the
// silence budget, that span is what spends it.
const SLOW_STARTING_HANG_TEST = `'use strict';
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${SLOW_START_MS});
const { it } = require('node:test');
it('runs before the hanging one', () => {});
it('never finishes', () => new Promise(() => { setInterval(() => {}, 50); }));
`;

// Under the fixture's own delay, so a wrapper that charges start-up to it kills
// the run before a line is printed.
const SILENCE_UNDER_STARTUP_MS = String(SLOW_START_MS / 2);

// Over the delay AND over the worst start-up measured under four concurrent
// suites (29.1s), by the 2.5x this repository sizes such a margin at elsewhere
// (SCAN_MAX_TIMEOUT_MS, server/sessions.js). Reaching it is a failure about the
// machine and says so in its own message.
const STARTUP_OUT_OF_REACH_MS = '75000';

// The slowest honest test in this suite, measured across the whole run
// ("keeps at most 20 finished sessions", T-0124): the limit has to stay far
// above it, or a slow machine turns the backstop into a trap. A run under heavy
// load took 2.2x as long overall and still passed.
const SLOWEST_HONEST_TEST_MS = 17536;

describe('no test can run forever (T-0124)', () => {
  it('npm test gives every test file a per-test time limit, well above the slowest honest test', () => {
    const argsFile = path.join(tempDir('briefboard-args-'), 'args');
    const { status, out } = runGuard(makeRepo(EXEC_ARGS_TEST), { EXEC_ARGS_OUT: argsFile });
    assert.strictEqual(status, 0, out);

    const execArgs = fs.readFileSync(argsFile, 'utf8');
    const limit = execArgs.match(/--test-timeout=(\d+)/);
    assert.ok(limit, `node --test must run with a per-test timeout; exec args: ${execArgs}`);
    assert.ok(
      Number(limit[1]) > SLOWEST_HONEST_TEST_MS * 3,
      `the limit (${limit[1]}ms) must leave room for the slowest honest test (${SLOWEST_HONEST_TEST_MS}ms)`
    );
  });

  // Two bounds, two runs, and in each one only the bound under test can fire.
  //
  // They used to share a run, and shared they raced (T-0259): the fixture that
  // never releases can only be ended by the watchdog, so the limit had to report
  // BEFORE the watchdog killed — 1500ms of limit plus the loaded machine's lag
  // against a 4500ms budget, i.e. 3s of margin. A loaded run spent it, the
  // watchdog killed first, and 'a test that hangs fails on the limit' asserted
  // against the watchdog's message. A raised budget would only have made that
  // margin bigger; what it needed was for the two not to be in the same run.

  // The per-test limit is far away (60s) and the silence budget is short, so
  // nothing inside `node --test` can end this run and what ends it is
  // unambiguous. Left equal, the runner's file-level timeout gets there first on
  // Node 22 and the test would be proving that instead (T-0245).
  it('a run that goes silent is killed by the wrapper rather than left forever', () => {
    const { status, out, killed } = runGuard(makeRepo(HANGING_TEST), {
      BRIEFBOARD_TEST_TIMEOUT_MS: '60000',
      BRIEFBOARD_SILENCE_MS: '2000',
    });
    assert.strictEqual(killed, false, 'the wrapper had to end it, not this test`s own timeout');
    assert.notStrictEqual(status, 0, 'a run that had to be killed must fail');
    assert.match(out, /printed nothing for 2000ms and was killed/);
    // A message that only says "killed" turns a hang into a mystery: the report
    // of the run dies with the run, so what is left has to name the way to find
    // which test it was.
    assert.match(out, /test:verbose/, 'and where to look next');
    // The run is not thrown away wholesale either: the wrapper relays what the
    // run printed before the kill, which is the only report a killed run leaves
    // and the reason the message points at `test:verbose` rather than nowhere.
    assert.match(out, /runs before the hanging one/, 'what the run printed before the kill');
  });

  // T-0272/T-0278: the kill used to relay a count with no name — "273 marks,
  // then nothing" — and send the reader to `test:verbose`, which only helps for a
  // failure that reproduces on demand. This one does not: it needs a loaded
  // machine and turned up twice in a month.
  //
  // What makes it nameable is which node:test event is listened to. `test:start`
  // is a REPORTING event and arrives with the test's result, so a test that never
  // finishes is never announced by it (measured: a four-second test's start
  // reached a reporter at 4319ms, a hanging test's start never in six seconds).
  // `test:dequeue` arrives when the test really begins. The fixture is the same
  // hang as above, so a wrapper reading the wrong event prints the same message
  // as before and fails here alone.
  it('the kill names what was still running, not just how many marks were printed', () => {
    const { out } = runGuard(makeRepo(HANGING_TEST), {
      BRIEFBOARD_TEST_TIMEOUT_MS: '60000',
      BRIEFBOARD_SILENCE_MS: '2000',
    });
    assert.match(out, /Still running when it was killed/, out);
    assert.match(out, /never finishes/, `the hanging test has to be named: ${out}`);
    // The one that finished before it is not still running, and a list that
    // carries it is a list that names everything the file ever started.
    assert.doesNotMatch(
      out.slice(out.indexOf('Still running when it was killed')),
      /runs before the hanging one/,
      'a finished test must leave the list'
    );
  });

  // The other kind of hang, and what keeps the list honest: every test PASSED
  // and the RUN still could not leave, because a test left a live timer behind
  // (T-0245). No test is running then — the file is, and never completes — so
  // the file is what the list has to name. Naming the last test to finish
  // instead would send the reader to a test that passed.
  it('names the file, not a finished test, when the hang outlives every test', () => {
    const { status, out } = runGuard(makeRepo(LEAKED_TIMER_TEST), {
      BRIEFBOARD_TEST_TIMEOUT_MS: '60000',
      BRIEFBOARD_SILENCE_MS: '2000',
    });
    assert.notStrictEqual(status, 0, out);
    assert.match(out, /printed nothing for 2000ms and was killed/, out);
    const list = out.slice(out.indexOf('Still running when it was killed'));
    assert.match(list, /fixture\.test\.js \(the file itself\)/, out);
    assert.doesNotMatch(list, /leaves a timer behind/, `a finished test must leave the list: ${out}`);
    assert.doesNotMatch(out, /undefined/, `a name nobody knew must not be printed: ${out}`);
  });

  // The same kill, on a run that was slow to START. A budget spent before the
  // run has spoken bounds how fast this machine can get a process going, which
  // is nothing the wrapper decides; what it is named for is a run that went
  // quiet after speaking, and only the second of those is a hang.
  it('a run slow to start is given its silence budget only once it has spoken', () => {
    const { status, out, killed } = runGuard(makeRepo(SLOW_STARTING_HANG_TEST), {
      BRIEFBOARD_TEST_TIMEOUT_MS: '60000',
      BRIEFBOARD_SILENCE_MS: SILENCE_UNDER_STARTUP_MS,
      BRIEFBOARD_STARTUP_MS: STARTUP_OUT_OF_REACH_MS,
    });
    assert.strictEqual(killed, false, 'the wrapper had to end it, not this test`s own timeout');
    assert.notStrictEqual(status, 0, 'the hang still has to fail the run');
    assert.match(out, new RegExp(`printed nothing for ${SILENCE_UNDER_STARTUP_MS}ms and was killed`));
    // The point of the whole change: the run got far enough to report a test,
    // and the kill relayed it. Charged the start-up, the budget was spent before
    // this line could exist.
    assert.match(out, /runs before the hanging one/, 'what the run printed before the kill');
  });

  // And the start-up span is bounded too, by the budget that says so. Without
  // this the test above would hold just as well for a wrapper that stopped
  // bounding start-up at all, and the fixture's delay could be no delay (T-0182).
  it('a run that never speaks at all is killed on the start-up budget, and says which it was', () => {
    const { status, out } = runGuard(makeRepo(SLOW_STARTING_HANG_TEST), {
      BRIEFBOARD_TEST_TIMEOUT_MS: '60000',
      BRIEFBOARD_SILENCE_MS: STARTUP_OUT_OF_REACH_MS,
      BRIEFBOARD_STARTUP_MS: SILENCE_UNDER_STARTUP_MS,
    });
    assert.notStrictEqual(status, 0, 'a run that had to be killed must fail');
    assert.match(out, new RegExp(`said nothing at all in the ${SILENCE_UNDER_STARTUP_MS}ms it had to start`));
    // A run killed before it spoke has no last line, so the message must not
    // send the reader looking for one.
    assert.doesNotMatch(out, /runs before the hanging one/);
    assert.doesNotMatch(out, /printed nothing for/, 'and it is not reported as silence');
  });

  it('a test that hangs fails on the limit, and the limit is what ends it', () => {
    // A small limit here on purpose: the real one is minutes away, and this is
    // about the mechanism, not the number.
    //
    // TAP, because a run ended over a hang is not one to trust with a summary:
    // it says WHY each test failed under the test, as it happens, rather than
    // keeping it for an end the run may not reach (T-0245).
    // BOTH of the wrapper's budgets are put out of reach, not just the silence
    // one. They derive from the per-test limit, and this test shrinks that limit
    // to 1500ms — which took the start-up budget down to 4500ms with it, under
    // the 6.5-29.1s this machine spends starting a run. Measured: the watchdog
    // killed the run before `node --test` had spoken, in 2 of 4 concurrent
    // suites, and the assertion below then failed on "the input did not match"
    // (T-0266, and the same trap T-0259 named).
    const { status, out, killed } = runGuard(
      makeRepo(RELEASING_HANG_TEST),
      {
        BRIEFBOARD_TEST_TIMEOUT_MS: '1500',
        BRIEFBOARD_SILENCE_MS: SILENCE_OUT_OF_REACH_MS,
        BRIEFBOARD_STARTUP_MS: STARTUP_OUT_OF_REACH_MS,
      },
      ['--test-reporter=tap']
    );
    assert.strictEqual(killed, false, 'the run had to end by itself, not by being killed');
    assert.notStrictEqual(status, 0, 'a run with a hanging test must fail');
    // Checked before the timeout itself, because it is the reason the timeout
    // would be missing: when the watchdog gets there first, /timed out/i fails
    // against a run that was killed for going quiet, and that is a diagnosis
    // nobody reads off "the input did not match" — it cost T-0259 a card.
    assert.doesNotMatch(
      out,
      /printed nothing for|said nothing at all in/,
      `a watchdog of the wrapper's fired inside the limit's own test; neither ` +
        `${SILENCE_OUT_OF_REACH_MS}ms of silence nor ${STARTUP_OUT_OF_REACH_MS}ms of start-up is ` +
        'out of reach of a 1500ms limit on this machine (T-0259, T-0266)'
    );
    // The limit is what ended the TEST. Anything else here — a cancellation, an
    // empty event loop — means the hang never reached the limit, and the guard
    // would then be reporting on a fixture that ends itself (T-0244).
    assert.match(out, /timed out/i);
    // The run is not thrown away wholesale: a test that finished before the hang
    // is still reported.
    assert.match(out, /^ok \d+ - runs before the hanging one$/m, out);
  });

  // The wrapper's budget is derived from the per-test limit rather than picked,
  // and the two live in different expressions — so what keeps them in step is
  // written down. A budget that drifted to twice the limit or below would start
  // killing honest runs: a `before` hook and the first test under it are each
  // bounded by the limit, so a healthy file can be quiet for two of them.
  // Both budgets, because both cover a span in which a healthy run may say
  // nothing: a `before` hook and the first test under it before the run has
  // spoken at all, and a hook between files after it has.
  for (const name of ['BRIEFBOARD_SILENCE_MS', 'BRIEFBOARD_STARTUP_MS']) {
    it(`the quiet the wrapper allows before ${name} fires is longer than a hook and a test together`, () => {
      const budget = WRAPPER_SOURCE.match(
        new RegExp(`${name} \\|\\| Number\\(TEST_TIMEOUT_MS\\) \\* (\\d+)`)
      );
      assert.ok(budget, `${name} must come from the per-test limit`);
      assert.ok(
        Number(budget[1]) > 2,
        `a hook and a test may each take the whole limit (${PER_TEST_LIMIT_MS}ms) with nothing to print`
      );
    });
  }

  // What bounds the calls above, written down: the number moved once already
  // because a loaded run did not fit in it, and the point of these two ends is
  // that the next such run is answered by a measurement rather than by another
  // raise (T-0259, T-0263).
  it('the timeout on the guard itself clears a loaded run and stays under the per-test limit', () => {
    assert.ok(
      GUARD_TIMEOUT_MS > SLOWEST_LOADED_GUARD_MS,
      `an honest green run has been measured at ${SLOWEST_LOADED_GUARD_MS}ms under four concurrent ` +
        `suites; a bound of ${GUARD_TIMEOUT_MS}ms kills it and reports only "status null"`
    );
    assert.ok(
      GUARD_TIMEOUT_MS < PER_TEST_LIMIT_MS,
      `at ${GUARD_TIMEOUT_MS}ms this bound never fires: the per-test limit (${PER_TEST_LIMIT_MS}ms) ` +
        'ends the test first, and a synchronous spawnSync is exactly what that limit cannot interrupt'
    );
  });
});

// T-0250: measured on an unpacked tarball of 0.2.0, `npm run test:verbose`
// printed "tests 0 / pass 0" and exited 0 — the package ships no tests/, the
// glob matched nothing, and node's runner calls a run of zero tests a success.
// A pattern that matched nothing is the way in here; what is asserted is the
// rule, which is that a run nothing came out of cannot end green.

const EMPTY_PATTERN = 'nothing-here/**/*.test.js';

function nodeTestEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

describe('a run that executed nothing is not a pass (T-0250)', () => {
  it('fails a run that executed no test, and names the pattern that found none', () => {
    const { status, out } = runGuard(makeRepo(CLEAN_TEST), {}, [], EMPTY_PATTERN);
    assert.notStrictEqual(status, 0, 'a run of zero tests must not exit 0');
    assert.match(out, /executed no tests/);
    assert.match(out, /nothing-here/, 'and must name what matched nothing');
    // The runner underneath reported success — the totals it printed are still
    // in the output, and they are what the wrapper had to overrule.
    assert.match(out, /pass 0/);
  });

  // The fixture cannot fail by itself (T-0182): the very same pattern, run the
  // way package.json ran `test:verbose` until now, exits 0 and says so.
  it('and node on its own calls that same run a success', () => {
    const root = makeRepo(CLEAN_TEST);
    const res = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=spec', EMPTY_PATTERN],
      { cwd: root, encoding: 'utf8', env: nodeTestEnv(), timeout: 60000 }
    );
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /pass 0/);
  });

  // The count is taken off the run's own events rather than off its printed
  // totals, which every reporter formats its own way — so the guard cannot be
  // one that only holds for the reporter it was written against.
  for (const reporter of ['spec', 'tap']) {
    it(`holds under --test-reporter=${reporter}`, () => {
      const { status, out } = runGuard(
        makeRepo(CLEAN_TEST),
        {},
        [`--test-reporter=${reporter}`],
        EMPTY_PATTERN
      );
      assert.notStrictEqual(status, 0);
      assert.match(out, /executed no tests/);
    });
  }

  // Counting means attaching a reporter of the wrapper's own, and naming any
  // reporter is what suppresses the rest: a guard that swallowed the output
  // asked for would have bought the count with the run's report.
  it('leaves the reporter it was asked for printing', () => {
    const { status, out } = runGuard(makeRepo(CLEAN_TEST), {}, ['--test-reporter=spec']);
    assert.strictEqual(status, 0, out);
    assert.match(out, /writes nothing/, 'the requested reporter must still reach stdout');
  });

  it('and prints a report when no reporter was asked for at all', () => {
    const { status, out } = runGuard(makeRepo(CLEAN_TEST));
    assert.strictEqual(status, 0, out);
    assert.match(out, /writes nothing/);
  });

  // What makes the rule reach `npm run test:verbose`, which is where it was
  // broken. It is also what keeps the per-test limit defined once: the verbose
  // script used to carry its own copy of the literal, and now inherits the one
  // the test above reads off a live run.
  it('every npm script that runs tests goes through the wrapper', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const direct = Object.entries(pkg.scripts).filter(([, command]) => /--test(\s|$)/.test(command));
    assert.deepStrictEqual(direct, [], 'node --test straight from a script gets none of these guards');
    assert.match(pkg.scripts.test, /tools\/test-run\.mjs/);
    assert.match(pkg.scripts['test:verbose'], /tools\/test-run\.mjs/);
  });
});

// T-0276. The wrapper used to be told the count through a file, in a
// `briefboard-run-` directory it made at load and removed on the way out.
// T-0265 got that removal onto every path the process can act on and that is
// where the shape ran out: a hard kill runs no handler at all — measured
// 2026-08-17 (Windows 11, node v24.18.0), a process killed with
// `process.kill(pid,'SIGINT')`, with 'SIGTERM' or with `taskkill /t /f` ran none
// of its handlers in all three cases — so an agent session or a CI runner that
// timed a run out still left one standing. The count comes over an IPC channel
// now and the directory is not made at all, which is what these cases assert.
//
// Every one of them hands the wrapper a temp root of its own, so what is checked
// is what THIS run made rather than what the machine has lying around.
//
// An empty root is a weak thing to assert on its own — a wrapper that made no
// directory AND lost the count would pass it (T-0182). Three things keep it an
// answer: the count still decides the exit code, which every case here pins;
// 'the count travels on the channel and nowhere else' shows the reporter writing
// nothing to a destination, so there is no file left for anything to read; and
// the cases below watch the root for the whole run rather than only after it, so
// a directory made and tidied away in time would still fail them.

const COUNT_DIR_PREFIX = 'briefboard-run-';
const COUNT_REPORTER = path.join(__dirname, '..', 'tools', 'test-count-reporter.mjs');

// node reads the temporary directory from TMPDIR on POSIX and from TEMP/TMP on
// Windows, so all three are set and the child cannot fall back to the real one.
//
// A queue of its own goes with it (T-0465): on POSIX a wrapper killed here
// leaves its runner behind, and that run now holds its place in the queue until
// it ends — in a queue of this run's own, where it cannot make the next case in
// this file wait for something the previous one orphaned.
function privateTemp() {
  const root = fs.realpathSync(tempDir('briefboard-tmproot-'));
  return { root, env: { TMPDIR: root, TEMP: root, TMP: root, BRIEFBOARD_HOME: root } };
}

function countDirsIn(root) {
  return fs.readdirSync(root).filter((name) => name.startsWith(COUNT_DIR_PREFIX));
}

// Loaded with --import, so it patches child_process BEFORE the wrapper's own
// `import { spawnSync }` binds to it: a builtin's ESM facade is built out of the
// CJS object the first time the builtin is imported, and that is after --import
// has run (measured, node v24.18.0).
//
// The wrapper reads the working copy twice, before the run and after it, so
// throwing on the second read puts the exception exactly where it is wanted —
// after the run has finished, before the wrapper's own end, with the child
// already gone.
const THROW_AFTER_RUN_SHIM = `import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';

const cp = createRequire(import.meta.url)('node:child_process');
const real = cp.spawnSync;
let statusReads = 0;
cp.spawnSync = (file, args, options) => {
  if (file === 'git' && Array.isArray(args) && args[0] === 'status' && (statusReads += 1) === 2) {
    fs.writeFileSync(
      process.env.THROW_SNAPSHOT_OUT,
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('${COUNT_DIR_PREFIX}')).join('\\n')
    );
    throw new Error('injected: the wrapper threw with the run behind it');
  }
  return real(file, args, options);
};
`;

// How long the fixture below holds the run open after it has spoken. Bounded on
// purpose: on POSIX the wrapper spawns the runner into a process group of its
// own, so a kill aimed at the wrapper leaves the runner behind, and a run this
// test orphaned must not outlive the test that started it.
const HELD_RUN_MS = 10000;

// Reports a test at once, then keeps the run alive. The first half is what makes
// the kill below land at a meaningful moment: under the mechanism this card
// removed, the directory was made at module load, before the runner was ever
// spawned — so a run that has printed a line is a run well past the point where
// one used to exist.
const SPEAKS_THEN_WAITS_TEST = `'use strict';
const { it } = require('node:test');
it('says something at once', () => {});
it('then holds the run open', () => new Promise((resolve) => setTimeout(resolve, ${HELD_RUN_MS})));
`;

// Neither watchdog may fire while this test does its own waiting: the runs below
// are ended by the test, and a wrapper that killed them first would be answering
// a question nobody asked here.
const NO_WATCHDOG = {
  BRIEFBOARD_TEST_TIMEOUT_MS: '60000',
  BRIEFBOARD_SILENCE_MS: STARTUP_OUT_OF_REACH_MS,
  BRIEFBOARD_STARTUP_MS: STARTUP_OUT_OF_REACH_MS,
};

function startWrapper(repo, env) {
  const childEnv = { ...process.env, ...env, ...NO_WATCHDOG };
  delete childEnv.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [TEST_RUN, 'fixture.test.js'], {
    cwd: repo,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { child, out: '' };
  const heard = (chunk) => {
    run.out += chunk;
  };
  child.stdout.on('data', heard);
  child.stderr.on('data', heard);
  return run;
}

// Every name of the forbidden shape that was ever visible in the root, not only
// the ones still there at the end. Checked after the fact only, the assertion
// would also pass against a wrapper that made a directory and got rid of it in
// time — which is the mechanism this card replaced, not the one it wants.
function watchRoot(root, seen) {
  const timer = setInterval(() => {
    for (const name of countDirsIn(root)) seen.add(name);
  }, 25);
  timer.unref();
  return () => clearInterval(timer);
}

// The hardest reach each platform has. `taskkill /t` takes the runner with the
// wrapper; on POSIX the runner leads a group of its own, so SIGKILL here reaches
// the wrapper alone and the fixture's own bound is what ends the rest.
function killOutright(child) {
  if (WIN) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  child.kill('SIGKILL');
}

// Whether a process is still there, asked of the product and not of
// `process.kill(pid, 0)`: on POSIX that call succeeds for a process that was
// killed and never reaped, so a zombie reads as alive (T-0209, and
// tests/suite-hygiene.test.js holds every file to it). Measured here on the way
// in: a run this file orphaned and then killed, under a pid 1 that does not reap,
// answered the raw call as alive 30s later.
const alive = (pid) => Number.isInteger(pid) && pid > 0 && isProcessAlive(pid);

// The suite itself, which on POSIX is what killOutright leaves standing: the
// runner leads a process group of its own there, so it takes a signal of its
// own. A no-op where the platform has already taken it (T-0465).
function endRunner(pid) {
  if (!alive(pid)) return;
  if (WIN) {
    spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

describe('the run has no temporary directory to leave behind (T-0276)', () => {
  // Watched throughout rather than read afterwards. Measured against the old
  // mechanism put back on purpose: the after-the-fact check passes, because that
  // wrapper removed its directory on a green run — which is the whole difference
  // between "cleaned up" and "never made", and this card is about the second.
  it('a green run makes none, at any moment while it runs', async () => {
    const { root, env } = privateTemp();
    const seen = new Set();
    const stopWatching = watchRoot(root, seen);
    let run;
    try {
      run = startWrapper(makeRepo(CLEAN_TEST), env);
      const code = await waitForExit(run.child, GUARD_TIMEOUT_MS);
      assert.strictEqual(code, 0, run.out);
    } finally {
      stopWatching();
    }
    assert.deepStrictEqual([...seen], [], 'the wrapper made a temporary directory of its own');
    assert.deepStrictEqual(countDirsIn(root), [], run.out);
  });

  // What replaced the file, shown to be the only thing that replaced it. Run
  // without a channel — spawnSync gives the child none — the reporter has
  // nowhere to send its number and writes not one byte to the destination it
  // was paired with. So there is no file to fall back to, which is the property
  // the brief asked for: two mechanisms for one number is how a guard rots.
  it('the count travels on the channel and nowhere else', () => {
    const destination = path.join(tempDir('briefboard-count-dest-'), 'executed');
    const res = spawnSync(
      process.execPath,
      [
        '--test',
        `--test-reporter=${pathToFileURL(COUNT_REPORTER).href}`,
        `--test-reporter-destination=${destination}`,
        'fixture.test.js',
      ],
      { cwd: makeRepo(CLEAN_TEST), encoding: 'utf8', env: nodeTestEnv(), timeout: GUARD_TIMEOUT_MS }
    );
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.strictEqual(
      fs.readFileSync(destination, 'utf8'),
      '',
      'the counting reporter wrote to a file: the mechanism T-0276 removed is back'
    );
  });

  // The wrapper kills the CHILD tree and then leaves by itself, so this path ends
  // in `process.exit`. The kill message is matched first: without it an empty
  // root could be a run that ended some other way entirely.
  it('a run killed by the silence watchdog leaves none behind', () => {
    const { root, env } = privateTemp();
    const { status, out } = runGuard(makeRepo(HANGING_TEST), {
      ...env,
      BRIEFBOARD_TEST_TIMEOUT_MS: '60000',
      BRIEFBOARD_SILENCE_MS: '2000',
      BRIEFBOARD_STARTUP_MS: STARTUP_OUT_OF_REACH_MS,
    });
    assert.match(out, /printed nothing for 2000ms and was killed/, 'the path under test');
    assert.notStrictEqual(status, 0);
    assert.deepStrictEqual(countDirsIn(root), [], out);
  });

  // T-0272: the budgets above were each set from a measurement and then argued
  // about for months, because nothing in the repository could take the
  // measurement again. `--timing-dir` is what re-derives them, and the thing it
  // must never do is change the run it is measuring.
  describe('--timing-dir writes down what the run cost (T-0272)', () => {
    it('records the run, and is not passed on to node as a test pattern', () => {
      const dir = path.join(tempDir('briefboard-timing-'), 'round');
      const { status, out } = runGuard(makeRepo(CLEAN_TEST), {}, [`--timing-dir=${dir}`]);
      assert.strictEqual(status, 0, out);
      // Taken for a pattern it would match no file, and the wrapper's own
      // "the run executed no tests" guard would fire instead of a green run.
      assert.doesNotMatch(out, /executed no tests|Nothing matched/, out);
      const written = fs.readdirSync(dir).filter((name) => name.startsWith('run-'));
      assert.strictEqual(written.length, 1, `expected one summary, got ${written.join(', ')}`);
      const summary = JSON.parse(fs.readFileSync(path.join(dir, written[0]), 'utf8'));
      assert.strictEqual(summary.executed, 1, JSON.stringify(summary));
      assert.strictEqual(summary.silenceBudgetMs, 360000);
      assert.ok(summary.wallMs > 0, 'a run that took no time was not measured');
      // The names come from the same ipc channel as the count, so a summary
      // with no test in it means the relay is broken, not that nothing ran.
      assert.ok(
        summary.tests.some((t) => t.name === 'writes nothing'),
        `the run's own test is missing from ${JSON.stringify(summary.tests)}`
      );
    });

    it('writes nothing at all when it is not asked to', () => {
      const dir = path.join(tempDir('briefboard-timing-off-'), 'round');
      const { status } = runGuard(makeRepo(CLEAN_TEST));
      assert.strictEqual(status, 0);
      assert.strictEqual(fs.existsSync(dir), false, 'a run nobody measured left a directory');
    });
  });

  // The second watchdog. There are two of them since T-0266, and a directory
  // absent on one path is absent on neither by accident.
  it('a run killed by the start-up watchdog leaves none behind', () => {
    const { root, env } = privateTemp();
    const { status, out } = runGuard(makeRepo(SLOW_STARTING_HANG_TEST), {
      ...env,
      BRIEFBOARD_TEST_TIMEOUT_MS: '60000',
      BRIEFBOARD_SILENCE_MS: STARTUP_OUT_OF_REACH_MS,
      BRIEFBOARD_STARTUP_MS: SILENCE_UNDER_STARTUP_MS,
    });
    assert.match(
      out,
      new RegExp(`said nothing at all in the ${SILENCE_UNDER_STARTUP_MS}ms it had to start`),
      'the path under test'
    );
    assert.notStrictEqual(status, 0);
    assert.deepStrictEqual(countDirsIn(root), [], out);
  });

  // The path T-0265 built the `exit` hook for. There is no hook any more, and
  // the snapshot is what says why there does not need to be: at the moment the
  // wrapper crashes, with a whole run behind it, the shape does not exist.
  it('a wrapper that throws with the run behind it has nothing to leave', () => {
    const { root, env } = privateTemp();
    const shim = path.join(tempDir('briefboard-shim-'), 'throw-after-run.mjs');
    fs.writeFileSync(shim, THROW_AFTER_RUN_SHIM);
    const snapshot = path.join(tempDir('briefboard-snapshot-'), 'dirs');

    const { status, out } = runGuard(
      makeRepo(CLEAN_TEST),
      { ...env, THROW_SNAPSHOT_OUT: snapshot },
      [],
      'fixture.test.js',
      ['--import', pathToFileURL(shim).href]
    );
    assert.notStrictEqual(status, 0, 'a wrapper that crashed cannot report a pass');
    assert.match(out, /injected: the wrapper threw/, 'the crash has to be the injected one');
    const held = fs.readFileSync(snapshot, 'utf8').split('\n').filter(Boolean);
    assert.deepStrictEqual(held, [], 'the wrapper still makes a directory while it runs');
    assert.deepStrictEqual(countDirsIn(root), [], out);
  });

  // The ending no code inside the process can reach, and the reason this card
  // exists: `taskkill /t /f` on Windows and SIGKILL on POSIX run no handler
  // anywhere, so what is left behind after one is what the SHAPE leaves and
  // never what a handler tidied away.
  //
  // A second half stood here and has moved (T-0474). It sent a plain SIGTERM and
  // asserted `signalCode === 'SIGTERM'` — that no handler ran — as a second
  // witness to the same property. It was never the same event: SIGTERM is
  // catchable, so it can only testify about a wrapper that chooses not to catch
  // it, and by the time T-0428 and T-0465 were done the wrapper had two
  // obligations on that signal and a handler to meet them with. The claim this
  // case makes needs an ending no choice can affect, which is the one above, and
  // it is asserted on both platforms rather than on one. What a SIGNALLED run
  // owes — including that it still leaves no directory behind — is the case at
  // the end of this file, where the obligations it is in tension with are
  // asserted beside it.
  it('a run killed outright leaves none behind, which is what no handler could ever manage', async () => {
    const { root, env } = privateTemp();
    const repo = makeRepo(SPEAKS_THEN_WAITS_TEST);
    const seen = new Set();
    const stopWatching = watchRoot(root, seen);
    try {
      const killed = startWrapper(repo, env);
      await waitFor(() => killed.out.length > 0, 30000, 'the run to print its first line');
      killOutright(killed.child);
      await waitForExit(killed.child);
      assert.deepStrictEqual([...seen], [], 'the wrapper made a temporary directory of its own');
      assert.deepStrictEqual(countDirsIn(root), [], killed.out);
    } finally {
      stopWatching();
    }
  });
});

// `--test-timeout` carries a bound on a TEST, and node's runner makes each FILE
// a test of its own — so it bounds the file too, on the versions that apply it
// to that entry. CI's Node 22 does and the maintainer's v24.18.0 does not, which
// is how tests/task-cli.test.js reached 4.1x the bound with every local run
// green and the release commit red (T-0335).
//
// The wrapper measures the same thing and PRINTS it; node on CI is what enforces
// it. That division is the point of these tests: a machine with 24 cores runs
// enough files at once that a file's wall time stops being a property of the
// file (27.9s alone against over 130s beside its siblings, measured), so a local
// kill would fire on files CI is perfectly happy with, and did — splitting the
// one file CI cancelled took the count over the bound from one to eight.
const FILE_BOUND_MS = 3000;

// Long enough that the FILE is over that bound and no single test in it is
// anywhere near — the file is what has to show up in the table, not a test.
// Awaited rather than blocking: a blocking fixture prints nothing until it ends
// and would put the SILENCE budget into the experiment as well.
const FILE_SLEEP_MS = 1000;
const FILE_SLEEPS = 4;

const SLOW_FILE_TEST = `'use strict';
const { it } = require('node:test');
for (let n = 1; n <= ${FILE_SLEEPS}; n++) {
  it('sleeps ' + n, async () => {
    await new Promise((resolve) => setTimeout(resolve, ${FILE_SLEEP_MS}));
  });
}
`;

// One row of the wrapper's table: `  150%      4.6s  fixture.test.js`.
const tableRow = (out, name) =>
  out.match(new RegExp(`^\\s*(\\d+)%\\s+([\\d.]+)s\\s+${name}$`, 'm'));

describe('what every test FILE cost is measured and printed (T-0335)', () => {
  // node takes the LAST --test-timeout on its command line, so the one passed
  // through here is what the runner enforces while the wrapper goes on measuring
  // against its own BRIEFBOARD_TEST_TIMEOUT_MS. That is not a shape production
  // ever has: it is here to take node's per-file behaviour out of the experiment,
  // so that on EVERY version this is a run node itself leaves alone — and what
  // the table says is then the wrapper's own measurement and nothing else. Which
  // is the whole point: the Node this code is written on is the one that says
  // nothing about a file over the bound.
  it('names a file over the bound on a Node whose own runner would not have', () => {
    const { status, out } = runGuard(
      makeRepo(SLOW_FILE_TEST),
      { BRIEFBOARD_TEST_TIMEOUT_MS: String(FILE_BOUND_MS) },
      ['--test-timeout=600000']
    );
    assert.match(
      out,
      /cancelled 0/,
      `node itself had to leave the file alone, or this proves nothing: ${out}`
    );
    const row = tableRow(out, 'fixture\\.test\\.js');
    assert.ok(row, `the table has to name the file and what it cost: ${out}`);
    assert.ok(
      Number(row[2]) * 1000 >= FILE_SLEEP_MS * FILE_SLEEPS,
      `the total reported (${row[2]}s) is below what the fixture sleeps: ${out}`
    );
    assert.ok(Number(row[1]) > 100, `and over 100% of the bound: ${out}`);
  });

  // The other half of the same decision, and the one a future reader is most
  // likely to undo. A file over the bound is as much a fact about how many files
  // the runner had open as about the file, so the run is not failed for it: the
  // bound is enforced by node on CI, where the concurrency is the concurrency
  // that matters (T-0336). Splitting the file CI cancelled took this suite from
  // one file over the bound to eight while making the work 3.1x faster — a gate
  // a correct fix makes worse is not a gate.
  it('and does not fail the run for it', () => {
    const { status, out } = runGuard(
      makeRepo(SLOW_FILE_TEST),
      { BRIEFBOARD_TEST_TIMEOUT_MS: String(FILE_BOUND_MS) },
      ['--test-timeout=600000']
    );
    assert.ok(tableRow(out, 'fixture\\.test\\.js'), `the fixture must be over the bound: ${out}`);
    assert.strictEqual(status, 0, `a file over the bound is reported, not refused: ${out}`);
  });

  // A margin nobody can see is a margin that gets spent: the file this card is
  // about crossed four releases growing towards the bound with every run green
  // and nothing ever printing how close it had come.
  it('prints the slowest files against the bound on a green run too', () => {
    const { status, out } = runGuard(makeRepo(CLEAN_TEST));
    assert.strictEqual(status, 0, out);
    assert.match(
      out,
      new RegExp(`Slowest test files, against the ${PER_TEST_LIMIT_MS}ms`),
      out
    );
    assert.ok(tableRow(out, 'fixture\\.test\\.js'), `with the file's own total: ${out}`);
  });

  // Without this number the first row reads as what a file costs, and it is not.
  // That misreading is the entire reason the table is not a gate, so the table
  // may not be printed without it.
  it('prints how many files were open at once, so the totals can be read', () => {
    // Two files that sleep for the same seconds, so they really do overlap and
    // the honest answer is close to two. It is the denominator this catches: the
    // wrapper's own wall clock carries node starting and two `git status` runs,
    // and over a run this short that alone put the mean at 0.90 for two files
    // that plainly both ran (measured while writing this).
    const { out } = runGuard(
      makeRepo(SLOW_FILE_TEST, { 'other.test.js': SLOW_FILE_TEST }),
      {},
      [],
      '*.test.js'
    );
    const open = out.match(/([\d.]+) files open at once on average/);
    assert.ok(open, `the table has to say what load its totals were paid under: ${out}`);
    assert.ok(
      Number(open[1]) > 1,
      `both files slept through the same seconds, so the mean cannot be ${open[1]}: ${out}`
    );
  });

  // Two files, and the slow one sleeps for seconds the other does not — so a
  // wrapper that reported the RUN's wall time under every file's name would
  // print two equal totals, and would fail here and nowhere else in this file.
  it('times each file on its own and not on how long the run took', () => {
    const { status, out } = runGuard(
      makeRepo(SLOW_FILE_TEST, { 'quick.test.js': CLEAN_TEST }),
      {},
      [],
      '*.test.js'
    );
    assert.strictEqual(status, 0, out);
    const slow = tableRow(out, 'fixture\\.test\\.js');
    const quick = tableRow(out, 'quick\\.test\\.js');
    assert.ok(slow && quick, `both files belong in the table: ${out}`);
    assert.ok(
      Number(slow[2]) > Number(quick[2]),
      `the sleeping file must cost more than the empty one (${slow[2]}s vs ${quick[2]}s): ${out}`
    );
  });
});

// ---------------------------------------------------------------------------
// One full suite at a time on this machine (T-0428).
//
// What is asserted here is an ORDER between two real operating-system processes,
// so every case below drives real wrapper runs and waits for a condition rather
// than for a duration. The one thing a sleep would prove is that the machine was
// slow.
//
// Each case gets a BRIEFBOARD_HOME of its own, which is where the queue lives —
// so these runs queue among themselves and never among the boards, or the runs,
// of whoever is running the suite.

// How long the gated fixture below will hold a run open if nothing releases it.
// Bounded on purpose: on POSIX the wrapper spawns the runner into a process
// group of its own, so a kill aimed at the wrapper leaves the runner behind
// (see killOutright), and a run a test orphaned must end by itself.
const GATE_LIMIT_MS = 30000;

// Speaks at once, then holds the machine's turn until the test hands it back.
// The first test matters: it is what makes "the run is really in flight" an
// observation and not an assumption.
const GATED_TEST = `'use strict';
const { it } = require('node:test');
const fs = require('node:fs');
it('takes the machine', () => {});
it('holds it until released', async () => {
  const gate = process.env.GATE_FILE;
  const deadline = Date.now() + ${GATE_LIMIT_MS};
  while (!fs.existsSync(gate) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
});
`;

// GATED_TEST, plus the one fact the queue entry cannot be trusted to report
// about itself: who is executing this. node's runner gives every test FILE a
// process of its own, so the parent of this fixture IS the runner — asked of the
// operating system, in the process the answer is about (T-0465).
const RUNNER_PID_TEST = `'use strict';
const { it } = require('node:test');
const fs = require('node:fs');
it('says which process is running it', () => {
  fs.writeFileSync(process.env.PPID_FILE, String(process.ppid));
});
it('holds the machine until released', async () => {
  const gate = process.env.GATE_FILE;
  const deadline = Date.now() + ${GATE_LIMIT_MS};
  while (!fs.existsSync(gate) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
});
`;

const QUEUE_DIR_NAME = 'test-runs';
const queueDirIn = (home) => path.join(home, QUEUE_DIR_NAME);
// An entry is named for the run's two processes: `<wrapper>.json` until the
// runner exists and `<wrapper>-<runner>.json` after it, so that a reader can
// judge a run without opening anything (T-0465). `queueEntry` spells the first
// form — which is what a test writes by hand and what a run files on arrival —
// and `entryNamed` finds whichever form is on disk.
const queueEntry = (home, pid) => path.join(queueDirIn(home), `${pid}.json`);
const ENTRY_RE = /^(\d+)(?:-(\d+))?\.json$/;
const entryNames = (home) => {
  try {
    return fs.readdirSync(queueDirIn(home)).filter((name) => ENTRY_RE.test(name));
  } catch {
    return [];
  }
};
const entryNamed = (home, pid) =>
  entryNames(home).find((name) => Number(ENTRY_RE.exec(name)[1]) === pid) || '';
const entryPath = (home, pid) => {
  const name = entryNamed(home, pid);
  return name ? path.join(queueDirIn(home), name) : '';
};
// The runner an entry names, or 0 where it names none.
const entryRunner = (home, pid) => {
  const name = entryNamed(home, pid);
  return name ? Number(ENTRY_RE.exec(name)[2]) || 0 : 0;
};
function queuedPids(home) {
  return entryNames(home).map((name) => Number(ENTRY_RE.exec(name)[1]));
}

// A BRIEFBOARD_HOME nobody else queues in.
const queueHome = () => fs.realpathSync(tempDir('briefboard-queue-'));

// Counted by splitting rather than by a global regular expression: a /g/ one
// carries lastIndex between calls, so the same pattern used both to count and
// to assert would answer differently on alternate reads.
const WAITING_TEXT = 'waiting for the full test run already in flight';
const WAITING_RE = new RegExp(WAITING_TEXT);
const occurrences = (text) => text.split(WAITING_TEXT).length - 1;
// The name of the test inside CLEAN_TEST: its appearance in a run's output is
// that run having actually executed, which is the fact these cases turn on.
const RAN_RE = /writes nothing/;

// A live process holding a place in the queue, without the cost of a second
// full wrapper run. Used only where what is under test is the WAIT — the wait
// limit, the notices — and not the handover between two runs, which the first
// case below drives with two real wrappers.
//
// `startedAt` is put in the past so this entry sorts ahead of the run under
// test whatever order the two are written in: a queue ordered by the moment an
// entry was written is exactly what would otherwise decide this by a race.
const HOLDER_LIFETIME_MS = 120000;
function holdTheQueue(home, cwd = 'a run that is not this one') {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${HOLDER_LIFETIME_MS})`], {
    stdio: 'ignore',
  });
  fs.mkdirSync(queueDirIn(home), { recursive: true });
  fs.writeFileSync(
    queueEntry(home, child.pid),
    JSON.stringify({ pid: child.pid, startedAt: Date.now() - 60000, cwd })
  );
  return child;
}

async function stopHolder(child) {
  killOutright(child);
  await waitForExit(child, GUARD_TIMEOUT_MS);
}

describe('one full suite at a time on this machine (T-0428)', () => {
  it('a second run waits for the first, keeps saying so, and starts when it ends', async () => {
    const home = queueHome();
    const gate = path.join(home, 'release');
    const first = startWrapper(makeRepo(GATED_TEST), { BRIEFBOARD_HOME: home, GATE_FILE: gate });
    let second;
    try {
      // Not "the process exists": the run is in flight once its own first test
      // has reported, which is well past the point where the turn was taken.
      await waitFor(
        () => first.out.includes('takes the machine'),
        SPAWN_WAIT_BUDGET_MS,
        'the first run to report a test'
      );

      second = startWrapper(makeRepo(CLEAN_TEST), {
        BRIEFBOARD_HOME: home,
        GATE_FILE: gate,
        BRIEFBOARD_TEST_LOCK_NOTICE_MS: '250',
      });
      await waitFor(
        () => occurrences(second.out) >= 1,
        SPAWN_WAIT_BUDGET_MS,
        'the second run to report that it is waiting'
      );
      // Whose turn it is waiting for, by pid. A message that only said "waiting"
      // would leave the reader with nothing to look for (T-0311).
      assert.match(
        second.out,
        new RegExp(`pid ${first.child.pid}, running [\\d.]+s`),
        `the wait has to name the run it is waiting for: ${second.out}`
      );
      // More than once, because a line printed a single time scrolls away and a
      // wait that has gone quiet is indistinguishable from a hang.
      await waitFor(
        () => occurrences(second.out) >= 2,
        SPAWN_WAIT_BUDGET_MS,
        'the waiting run to say so again'
      );

      // The order, asserted at the one moment it can be: the gate is still shut,
      // so the first run cannot have finished, and the second has run nothing.
      assert.ok(!fs.existsSync(gate), 'the gate is what holds the first run open');
      assert.doesNotMatch(
        second.out,
        RAN_RE,
        `the second run executed its test while the first was still in flight: ${second.out}`
      );

      fs.writeFileSync(gate, '');
      assert.strictEqual(await waitForExit(first.child, GUARD_TIMEOUT_MS), 0, first.out);
      assert.strictEqual(await waitForExit(second.child, GUARD_TIMEOUT_MS), 0, second.out);
      // And only then did it run.
      assert.match(second.out, RAN_RE, second.out);
      assert.match(second.out, /the machine is clear after [\d.]+s of waiting/, second.out);
    } finally {
      fs.writeFileSync(gate, '');
      killOutright(first.child);
      if (second) killOutright(second.child);
    }
    // Both turns handed back: a queue that filled up would wedge the machine on
    // the next run rather than on this test.
    assert.deepStrictEqual(queuedPids(home), [], 'neither run left its entry behind');
  });

  // The next run judges by what the kill LEFT RUNNING, and the two platforms
  // leave different things — so this case asserts the platform it is on rather
  // than one story told twice (T-0465). Windows: `taskkill /t` takes the runner
  // with the wrapper, and libuv's job object would have taken it even without
  // the /t, so the run is over and its entry is cleared. POSIX: SIGKILL reaches
  // the wrapper alone, because the runner leads a process group of its own for
  // killTree's sake, and the suite is still executing — the machine is not
  // clear, and the entry is the only thing that can say so.
  //
  // Neither half waits for the operating system to REAP anything, which is not
  // this machine's to promise: measured 2026-08-27 in node:22-bookworm, a killed
  // orphan under a pid 1 that does not reap is a zombie 30s later and answers
  // process.kill(pid, 0) as alive (isRunAlive says a zombie counts as alive, in
  // as many words), while the same run under `docker run --init` is gone at
  // once. A case resting on that difference would be red in a bare container and
  // green in CI.
  it('a run killed hard leaves its entry, and the next run judges it by what still runs', async () => {
    const home = queueHome();
    // Never created: this first run is ended by a kill, not by the gate.
    const gate = path.join(home, 'release');
    const first = startWrapper(makeRepo(GATED_TEST), { BRIEFBOARD_HOME: home, GATE_FILE: gate });
    await waitFor(
      () => first.out.includes('takes the machine'),
      SPAWN_WAIT_BUDGET_MS,
      'the first run to report a test'
    );
    const pid = first.child.pid;
    await waitFor(
      () => queuedPids(home).includes(pid),
      SPAWN_WAIT_BUDGET_MS,
      "the first run's entry to appear in the queue"
    );

    // Killed, not released and not deleted. A hard kill runs no handler, which
    // is the whole case: what is left behind is a real entry of a real run that
    // will never come back for it.
    const runner = entryRunner(home, pid);
    assert.ok(alive(runner), `the entry has to name a live runner: ${runner}`);
    killOutright(first.child);
    await waitForExit(first.child, GUARD_TIMEOUT_MS);
    assert.ok(
      entryNamed(home, pid),
      'the killed run was expected to leave its entry behind — without that this proves nothing'
    );
    if (WIN) {
      await waitFor(
        () => !alive(runner),
        SPAWN_WAIT_BUDGET_MS,
        'the runner to go with the wrapper, which is what this platform does'
      );
    } else {
      assert.ok(alive(runner), 'the kill took the runner too; there is no orphan here to judge');
    }

    try {
      // A budget far below what a wedged machine would spend, so "it waited" and
      // "it did not" are told apart by what it printed and not by the clock.
      const { status, out } = runGuard(makeRepo(CLEAN_TEST), {
        BRIEFBOARD_HOME: home,
        BRIEFBOARD_TEST_LOCK_MS: '5000',
        BRIEFBOARD_TEST_LOCK_NOTICE_MS: '250',
      });
      assert.strictEqual(status, 0, out);
      assert.match(out, RAN_RE, out);
      if (WIN) {
        assert.doesNotMatch(
          out,
          /gave up after/,
          `it took the machine because the run was over, not by giving up: ${out}`
        );
        assert.deepStrictEqual(
          queuedPids(home),
          [],
          'the dead entry was cleared by the run that found it'
        );
      } else {
        // The card's own state, from a real kill: the wrapper is gone, the suite
        // is not, and the next run neither took the machine silently nor lost
        // the entry that is the only record of what has it.
        assert.match(out, new RegExp(`still running as pid ${runner}`), out);
        assert.match(out, /gave up after/, out);
        assert.ok(
          entryNamed(home, pid),
          'the entry of a run that is still executing was swept as if it were over'
        );
      }
    } finally {
      endRunner(runner);
    }
  });

  it('a waiter that spends its limit starts anyway, loudly, and says why', async () => {
    const home = queueHome();
    const holder = holdTheQueue(home, 'C:\\a-worktree-that-is-not-this-one');
    try {
      const { status, out } = runGuard(makeRepo(CLEAN_TEST), {
        BRIEFBOARD_HOME: home,
        BRIEFBOARD_TEST_LOCK_MS: '2000',
        BRIEFBOARD_TEST_LOCK_NOTICE_MS: '250',
      });
      // Never running the suite again would cost more than running it loudly:
      // the run happens, and the exit code stays the run's own.
      assert.strictEqual(status, 0, out);
      assert.match(out, RAN_RE, out);
      assert.match(out, new RegExp(`gave up after [\\d.]+s waiting for pid ${holder.pid}`), out);
      assert.match(out, /Starting ANYWAY/, out);
      // The budget it spent is named, because it comes from the environment and
      // is invisible everywhere else (the lesson withFileLock's message carries).
      assert.match(out, /BRIEFBOARD_TEST_LOCK_MS/, out);
      // It said so throughout, not only at the end.
      assert.ok(
        occurrences(out) >= 2,
        `a two-second wait at a quarter-second notice printed ${occurrences(out)} lines: ${out}`
      );
      // And it named where the other run is, which on this machine is the one
      // thing that tells a worker whose run it is.
      assert.match(out, /in C:\\a-worktree-that-is-not-this-one/, out);
    } finally {
      await stopHolder(holder);
    }
  });

  it('a limit of zero does not wait at all, which is what the load rig needs', async () => {
    const home = queueHome();
    const holder = holdTheQueue(home);
    try {
      const { status, out } = runGuard(makeRepo(CLEAN_TEST), {
        BRIEFBOARD_HOME: home,
        BRIEFBOARD_TEST_LOCK_MS: '0',
      });
      assert.strictEqual(status, 0, out);
      assert.match(out, RAN_RE, out);
      // Loud even here: CONTRIBUTING.md's four-concurrent-runs rig wants the
      // load, and a reader of one of those logs still has to know the run was
      // not alone.
      assert.match(out, /gave up after [\d.]+s waiting for pid \d+/, out);
      assert.doesNotMatch(out, WAITING_RE, `nothing to wait through at a limit of zero: ${out}`);
    } finally {
      await stopHolder(holder);
    }
  });

  // Where the queue lives, pinned against the module that owns the rule. The
  // wrapper spells BRIEFBOARD_HOME out itself rather than importing server/, so
  // the two spellings can drift; nothing but this would notice.
  it('queues in briefboard own directory, the one server/trace.js resolves', async () => {
    const { briefboardHome } = require('../server/trace.js');
    const home = fs.realpathSync(briefboardHome());
    const gate = path.join(tempDir('briefboard-gate-'), 'release');
    // No BRIEFBOARD_HOME of its own: this run inherits the suite's, which is
    // the value briefboardHome() answers with in this process too.
    const run = startWrapper(makeRepo(GATED_TEST), { GATE_FILE: gate });
    try {
      await waitFor(
        () => entryNamed(home, run.child.pid),
        SPAWN_WAIT_BUDGET_MS,
        `the run to file itself in ${queueDirIn(home)}`
      );
      const entry = JSON.parse(fs.readFileSync(entryPath(home, run.child.pid), 'utf8'));
      assert.strictEqual(entry.pid, run.child.pid, 'the entry names the run that wrote it');
      assert.ok(Number.isFinite(entry.startedAt) && entry.startedAt > 0, JSON.stringify(entry));
    } finally {
      fs.writeFileSync(gate, '');
      assert.strictEqual(await waitForExit(run.child, GUARD_TIMEOUT_MS), 0, run.out);
    }
    assert.strictEqual(entryNamed(home, run.child.pid), '', 'a finished run hands its turn back');
  });
});

// Each case above, put back against the mistake it guards. Without these the
// five are equally green over a wrapper that queues nothing at all: a run that
// never waits passes every assertion about what a run that waited printed by
// simply never being in that state.
describe('one suite at a time — every guard against the mistake it guards (T-0428)', () => {
  it('a wrapper that never takes a turn runs straight through a busy machine', async () => {
    const home = queueHome();
    const holder = holdTheQueue(home);
    const wrapper = mutantWrapper(
      'the turn is never taken',
      'await takeMachineTurn();',
      'await Promise.resolve();'
    );
    try {
      const { status, out } = runGuard(
        makeRepo(CLEAN_TEST),
        { BRIEFBOARD_HOME: home, BRIEFBOARD_TEST_LOCK_NOTICE_MS: '250' },
        [],
        'fixture.test.js',
        [],
        wrapper
      );
      assert.strictEqual(status, 0, out);
      assert.match(out, RAN_RE, out);
      // It ran beside a live holder and said nothing about it. That is the
      // behaviour every case above is written to exclude.
      assert.doesNotMatch(out, WAITING_RE, out);
      assert.doesNotMatch(out, /gave up after/, out);
      assert.deepStrictEqual(
        queuedPids(home),
        [holder.pid],
        'a wrapper that takes no turn also files no entry'
      );
    } finally {
      await stopHolder(holder);
    }
  });

  it('a wrapper that believes every pid is alive waits out a run that is gone', async () => {
    const home = queueHome();
    const wrapper = mutantWrapper(
      'liveness is what clears a dead holder',
      '  if (!Number.isInteger(pid) || pid <= 0) return false;',
      '  if (!Number.isInteger(pid) || pid <= 0) return false;\n  if (pid > 0) return true;'
    );
    // A pid that is genuinely gone: spawned, killed, waited for.
    const gone = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    const gonePid = gone.pid;
    await stopHolder(gone);
    fs.mkdirSync(queueDirIn(home), { recursive: true });
    fs.writeFileSync(
      queueEntry(home, gonePid),
      JSON.stringify({ pid: gonePid, startedAt: Date.now() - 60000, cwd: 'a run that has ended' })
    );

    const { status, out } = runGuard(
      makeRepo(CLEAN_TEST),
      { BRIEFBOARD_HOME: home, BRIEFBOARD_TEST_LOCK_MS: '2000', BRIEFBOARD_TEST_LOCK_NOTICE_MS: '250' },
      [],
      'fixture.test.js',
      [],
      wrapper
    );
    // It still runs — the give-up is what stops a wedge from being permanent —
    // but it has spent the whole budget waiting for a process that ended before
    // it started, which is exactly what the real wrapper must not do.
    assert.strictEqual(status, 0, out);
    assert.match(out, new RegExp(`gave up after [\\d.]+s waiting for pid ${gonePid}`), out);
    assert.ok(occurrences(out) >= 2, out);
  });

  it('a wrapper that waits without saying so is a wrapper that looks hung', async () => {
    const home = queueHome();
    const holder = holdTheQueue(home);
    const wrapper = mutantWrapper(
      'the wait is announced',
      'console.log(holderLine(first, ahead, waitedMs));',
      'void holderLine(first, ahead, waitedMs);'
    );
    try {
      const { status, out } = runGuard(
        makeRepo(CLEAN_TEST),
        { BRIEFBOARD_HOME: home, BRIEFBOARD_TEST_LOCK_MS: '2000', BRIEFBOARD_TEST_LOCK_NOTICE_MS: '250' },
        [],
        'fixture.test.js',
        [],
        wrapper
      );
      assert.strictEqual(status, 0, out);
      // It waited the whole budget and reported none of it: two seconds in which
      // `npm test` printed nothing and no reader could tell why.
      assert.match(out, /gave up after/, out);
      assert.strictEqual(occurrences(out), 0, out);
    } finally {
      await stopHolder(holder);
    }
  });

  it('a wrapper with no give-up waits past its own limit and never starts', async () => {
    const home = queueHome();
    const holder = holdTheQueue(home);
    const wrapper = mutantWrapper(
      'the wait has an end',
      'if (waitedMs >= waitLimitMs) {',
      'if (false && waitedMs >= waitLimitMs) {'
    );
    const childEnv = {
      ...process.env,
      BRIEFBOARD_HOME: home,
      BRIEFBOARD_TEST_LOCK_MS: '200',
      BRIEFBOARD_TEST_LOCK_NOTICE_MS: '100',
    };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [wrapper, 'fixture.test.js'], {
      cwd: makeRepo(CLEAN_TEST),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      out += chunk;
    });
    try {
      // Four notices at a tenth of a second each is well past a limit of 200ms,
      // and it is a condition rather than a duration: what is asserted is that
      // the wrapper is STILL waiting, not that some time went by.
      await waitFor(
        () => occurrences(out) >= 4,
        SPAWN_WAIT_BUDGET_MS,
        'the mutant to still be waiting long past its limit'
      );
      assert.doesNotMatch(out, /gave up after/, out);
      assert.doesNotMatch(out, RAN_RE, `it never got to run its test: ${out}`);
    } finally {
      killOutright(child);
      await waitForExit(child, GUARD_TIMEOUT_MS);
      await stopHolder(holder);
    }
  });
});

// A variable exported with no value is the one shape that turns the whole queue
// off silently: `Number('')` is 0, and 0 is a legitimate setting here meaning
// "do not wait at all". So an empty value has to read as unset, and both cases
// below are the real wrapper and its mutant on that one line.
describe('an empty limit is unset, not zero (T-0428)', () => {
  // Killed rather than waited out: with the variable read as unset this run
  // holds the default half-hour, which is the fact being asserted.
  function waitingWrapper(home, lockMs) {
    const childEnv = {
      ...process.env,
      BRIEFBOARD_HOME: home,
      BRIEFBOARD_TEST_LOCK_MS: lockMs,
      BRIEFBOARD_TEST_LOCK_NOTICE_MS: '100',
    };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [TEST_RUN, 'fixture.test.js'], {
      cwd: makeRepo(CLEAN_TEST),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const run = { child, out: '' };
    const heard = (chunk) => {
      run.out += chunk;
    };
    child.stdout.on('data', heard);
    child.stderr.on('data', heard);
    return run;
  }

  it('an empty BRIEFBOARD_TEST_LOCK_MS keeps the default wait, it does not disable it', async () => {
    const home = queueHome();
    const holder = holdTheQueue(home);
    const run = waitingWrapper(home, '');
    try {
      await waitFor(
        () => occurrences(run.out) >= 3,
        SPAWN_WAIT_BUDGET_MS,
        'the run to keep waiting on an empty limit'
      );
      assert.doesNotMatch(
        run.out,
        /gave up after/,
        `an empty value read as zero would have started at once: ${run.out}`
      );
      assert.doesNotMatch(run.out, RAN_RE, run.out);
    } finally {
      killOutright(run.child);
      await waitForExit(run.child, GUARD_TIMEOUT_MS);
      await stopHolder(holder);
    }
  });

  it('and without the guard the same empty value turns the queue off', async () => {
    const home = queueHome();
    const holder = holdTheQueue(home);
    const wrapper = mutantWrapper(
      'an empty environment variable is not a limit of zero',
      "  if (typeof raw !== 'string' || raw.trim() === '') return fallback;",
      "  if (typeof raw !== 'string') return fallback;"
    );
    try {
      const { status, out } = runGuard(
        makeRepo(CLEAN_TEST),
        { BRIEFBOARD_HOME: home, BRIEFBOARD_TEST_LOCK_MS: '', BRIEFBOARD_TEST_LOCK_NOTICE_MS: '100' },
        [],
        'fixture.test.js',
        [],
        wrapper
      );
      assert.strictEqual(status, 0, out);
      // Number('') is 0, so it gave up before it had waited at all and ran
      // beside the holder — the queue off, and nothing said it was a setting.
      //
      // Read here is the limit the wrapper NAMED, not how long this machine
      // took to reach it. The one line carries both: `gave up after
      // ${secs(waitedMs)}s ... (limit ${secs(waitLimitMs)}s)`, and only the
      // second is the mutant's decision. Pinning the first is what made this
      // case red under a full suite while the mutant was doing exactly what
      // this test says it does — elapsed 0.1s beside a limit of 0.0s (T-0435).
      // Measured since: with 4000 entries left in the queue directory by runs
      // that were killed, the same mutant printed `gave up after 10.8s
      // (limit 0.0s)`. The elapsed is the machine; the limit is the bug.
      assert.match(
        out,
        new RegExp(
          `gave up after [\\d.]+s waiting for pid ${holder.pid} ` +
            '\\(limit 0\\.0s, BRIEFBOARD_TEST_LOCK_MS\\)'
        ),
        out
      );
      // And it never entered the wait at all — the other half of "read as zero",
      // said without a clock: a limit of 0 is spent before the first poll, so
      // the give-up comes ahead of any notice however slow the machine is.
      assert.doesNotMatch(out, WAITING_RE, out);
      assert.match(out, RAN_RE, out);
    } finally {
      await stopHolder(holder);
    }
  });
});

// ---------------------------------------------------------------------------
// The entry names the RUN and not the wrapper (T-0465).
//
// The process that executes the suite is the wrapper's `node --test` child, and
// an entry that named only the wrapper let a hard kill declare the machine clear
// with that child still running. Reproduced on 2026-08-27 in node:22-bookworm
// with the real wrapper: wrapper SIGKILLed, runner alive 5s later with ppid 1
// and its own test-file child, entry still on disk, and the next run started at
// once, printed no wait and no `Starting ANYWAY`, and ran beside it.
//
// THAT STATE CANNOT BE BUILT BY KILLING A RUN ON WINDOWS, which is why the
// cases below build it out of a queue entry instead. Measured the same day on
// Windows 11 / node v24.18.0, with process.kill(pid, 0) and Win32_Process
// agreeing and with a control whose parent was itself spawned detached: a child
// spawned WITHOUT `detached` dies with its parent (libuv's job object), while a
// detached one goes on running. The wrapper spawns the runner
// `detached: process.platform !== 'win32'`, so the flag killTree needs on POSIX
// is exactly what opts POSIX out of that guarantee. An entry is the one half of
// this the two platforms share.

// A pid that is certainly nobody's: a process this test started and waited for.
// Not a number picked out of the air, which is a pid the machine is free to be
// using — and the whole judgement here is about what a pid answers.
async function deadPid() {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await waitForExit(child, GUARD_TIMEOUT_MS);
  assert.ok(!alive(child.pid), `pid ${child.pid} was handed on before this test could use it`);
  return child.pid;
}

// The state above, written down: a wrapper that is gone and a runner that is
// still executing. `startedAt` is in the past so it sorts ahead of the run under
// test whatever order the two are written in.
async function orphanedRun(home, cwd = 'a worktree whose wrapper was killed') {
  const wrapper = await deadPid();
  const runner = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${HOLDER_LIFETIME_MS})`], {
    stdio: 'ignore',
  });
  fs.mkdirSync(queueDirIn(home), { recursive: true });
  fs.writeFileSync(
    path.join(queueDirIn(home), `${wrapper}-${runner.pid}.json`),
    JSON.stringify({ pid: wrapper, startedAt: Date.now() - 60000, cwd })
  );
  return { wrapper, runner };
}

const endsTheRun = (pid) => (WIN ? `taskkill /pid ${pid} /t /f` : `kill -9 -${pid}`);

describe('the entry names the run, not the wrapper (T-0465)', () => {
  it('records the runner as well, and the runner is the process running the tests', async () => {
    const home = queueHome();
    const gate = path.join(home, 'release');
    const ppidFile = path.join(home, 'runner-pid');
    const run = startWrapper(makeRepo(RUNNER_PID_TEST), {
      BRIEFBOARD_HOME: home,
      GATE_FILE: gate,
      PPID_FILE: ppidFile,
    });
    try {
      await waitFor(
        () => fs.existsSync(ppidFile) && entryRunner(home, run.child.pid),
        SPAWN_WAIT_BUDGET_MS,
        'the run to report its own parent and to file itself in the queue'
      );
      // The fixture runs in a process of its own — node's runner gives each test
      // FILE one — so its parent is the runner, read off the operating system
      // rather than off the thing under test.
      const runner = Number(fs.readFileSync(ppidFile, 'utf8').trim());
      assert.notStrictEqual(
        runner,
        run.child.pid,
        'the test file ran inside the wrapper itself; there is no runner to name'
      );
      assert.strictEqual(
        entryNamed(home, run.child.pid),
        `${run.child.pid}-${runner}.json`,
        `the entry has to name the process executing the suite: ${entryNamed(home, run.child.pid)}`
      );
      // And the name is enough: nothing had to be opened to learn it, which is
      // what a machine with a drawer full of leftovers pays for (T-0465).
      const entry = JSON.parse(fs.readFileSync(entryPath(home, run.child.pid), 'utf8'));
      assert.strictEqual(entry.pid, run.child.pid, JSON.stringify(entry));
    } finally {
      fs.writeFileSync(gate, '');
      assert.strictEqual(await waitForExit(run.child, GUARD_TIMEOUT_MS), 0, run.out);
    }
    // And it is given back all the same: an entry that outlived a finished run
    // would wedge the machine for the length of a wait limit.
    assert.deepStrictEqual(queuedPids(home), [], run.out);
  });

  it('waits for a run whose wrapper is gone and whose suite is still executing', async () => {
    const home = queueHome();
    const { wrapper, runner } = await orphanedRun(home);
    try {
      const { status, out } = runGuard(makeRepo(CLEAN_TEST), {
        BRIEFBOARD_HOME: home,
        BRIEFBOARD_TEST_LOCK_MS: '2000',
        BRIEFBOARD_TEST_LOCK_NOTICE_MS: '250',
      });
      assert.strictEqual(status, 0, out);
      // It waited, and it waited for the ORPHAN: the wrapper it names is a pid
      // that answers nothing at all.
      assert.match(out, WAITING_RE, `it took a machine that was not clear: ${out}`);
      assert.match(out, new RegExp(`waiting for the full test run[^]*pid ${wrapper},`), out);
      // Said, because this state has no other symptom. Nothing else on the
      // machine would tell a reader that the run holding it has no wrapper.
      assert.match(out, new RegExp(`still running as pid ${runner.pid}`), out);
      assert.ok(
        out.includes(endsTheRun(runner.pid)),
        `the reader is left with no way to take the machine back: ${out}`
      );
      // And the entry stayed: the run it describes is still on the machine, so
      // clearing it is exactly the mistake this card is about.
      assert.ok(
        entryNamed(home, wrapper),
        `the orphan's entry was swept while its suite was still running: ${out}`
      );
      assert.match(out, /gave up after [\d.]+s/, out);
      assert.match(out, RAN_RE, out);
    } finally {
      await stopHolder(runner);
    }
  });

  it('and sweeps that same entry once the runner has gone too', async () => {
    const home = queueHome();
    const { wrapper, runner } = await orphanedRun(home);
    await stopHolder(runner);
    // The counterpart, and what stops the case above from passing over a
    // wrapper that simply never sweeps anything: the same entry, the same dead
    // wrapper, and now a runner that answers nothing either.
    const { status, out } = runGuard(makeRepo(CLEAN_TEST), {
      BRIEFBOARD_HOME: home,
      BRIEFBOARD_TEST_LOCK_MS: '5000',
      BRIEFBOARD_TEST_LOCK_NOTICE_MS: '250',
    });
    assert.strictEqual(status, 0, out);
    assert.doesNotMatch(out, WAITING_RE, `nothing was running on this machine: ${out}`);
    assert.doesNotMatch(out, /gave up after/, out);
    assert.match(out, RAN_RE, out);
    assert.strictEqual(entryNamed(home, wrapper), '', 'a run that is really over lets go');
  });

  it('reports the entries it removed apart from the time it spent waiting', async () => {
    const home = queueHome();
    const holder = holdTheQueue(home);
    const gone = [await deadPid(), await deadPid(), await deadPid()];
    fs.mkdirSync(queueDirIn(home), { recursive: true });
    for (const pid of gone) {
      fs.writeFileSync(
        queueEntry(home, pid),
        JSON.stringify({ pid, startedAt: Date.now() - 60000, cwd: 'a run that was killed' })
      );
    }
    try {
      const { status, out } = runGuard(makeRepo(CLEAN_TEST), {
        BRIEFBOARD_HOME: home,
        BRIEFBOARD_TEST_LOCK_MS: '0',
      });
      assert.strictEqual(status, 0, out);
      // The distinction T-0435 pinned, kept: the elapsed is this machine's, the
      // limit is the setting. What is added is the third number — how much of
      // that elapsed was not waiting for anybody at all.
      assert.match(
        out,
        new RegExp(
          `gave up after [\\d.]+s waiting for pid ${holder.pid} ` +
            '\\(limit 0\\.0s, BRIEFBOARD_TEST_LOCK_MS\\)'
        ),
        out
      );
      assert.match(
        out,
        /[\d.]+s of that was removing 3 queue entries left by runs that are gone, not waiting/,
        `the removing is reported as waiting, which is what misled T-0435: ${out}`
      );
      for (const pid of gone) {
        assert.strictEqual(entryNamed(home, pid), '', `entry ${pid} was left behind`);
      }
    } finally {
      await stopHolder(holder);
    }
  });
});

// Each case above against the mistake it guards. Without these they are equally
// green over a wrapper that never records a runner and never asks about one:
// "the machine was clear" and "the machine was declared clear" look identical
// from outside, which is the whole reason this state went unnoticed.
describe('the entry names the run — every guard against the mistake it guards (T-0465)', () => {
  it('a wrapper that never records its runner leaves an entry naming nothing that runs', async () => {
    const home = queueHome();
    const gate = path.join(home, 'release');
    const ppidFile = path.join(home, 'runner-pid');
    const wrapper = mutantWrapper(
      'the runner is written into the entry',
      'noteRunner(child.pid);',
      'void child.pid;'
    );
    const childEnv = {
      ...process.env,
      BRIEFBOARD_HOME: home,
      GATE_FILE: gate,
      PPID_FILE: ppidFile,
      ...NO_WATCHDOG,
    };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [wrapper, 'fixture.test.js'], {
      cwd: makeRepo(RUNNER_PID_TEST),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await waitFor(
        () => fs.existsSync(ppidFile) && entryNamed(home, child.pid),
        SPAWN_WAIT_BUDGET_MS,
        'the mutant to report its parent and file itself in the queue'
      );
      // Its entry names the wrapper and stops there, while the suite runs in a
      // process nothing in the queue has ever heard of.
      assert.strictEqual(
        entryNamed(home, child.pid),
        `${child.pid}.json`,
        'the mutation did not take: the entry names a runner'
      );
      assert.strictEqual(entryRunner(home, child.pid), 0, 'the mutation did not take');
    } finally {
      fs.writeFileSync(gate, '');
      await waitForExit(child, GUARD_TIMEOUT_MS);
    }
  });

  it('a wrapper that asks only about the wrapper declares the machine clear', async () => {
    // The rule before this card, put back exactly: the entry is judged by the
    // process that wrote it and by nothing else. Built before anything is
    // started, so a mutation that no longer applies cannot leave a process
    // behind on its way out.
    const judgesTheWrapperOnly = mutantWrapper(
      'a run is alive while either of its two processes is',
      '  pid === process.pid || isRunAlive(pid) || (runner > 0 && runner !== pid && isRunAlive(runner));',
      '  pid === process.pid || isRunAlive(pid);'
    );
    const home = queueHome();
    const { wrapper, runner } = await orphanedRun(home);
    try {
      const { status, out } = runGuard(
        makeRepo(CLEAN_TEST),
        { BRIEFBOARD_HOME: home, BRIEFBOARD_TEST_LOCK_MS: '2000', BRIEFBOARD_TEST_LOCK_NOTICE_MS: '250' },
        [],
        'fixture.test.js',
        [],
        judgesTheWrapperOnly
      );
      assert.strictEqual(status, 0, out);
      // The defect, reproduced: it ran at once, said nothing about the run that
      // is still executing, and cleared the entry on its way past — leaving two
      // suites on a machine whose queue reports none.
      assert.doesNotMatch(out, WAITING_RE, out);
      assert.doesNotMatch(out, /Starting ANYWAY/, out);
      assert.match(out, RAN_RE, out);
      assert.strictEqual(
        entryNamed(home, wrapper),
        '',
        'the mutation did not take: the entry survived'
      );
      assert.ok(alive(runner.pid), 'the runner had to still be executing for this to prove anything');
    } finally {
      await stopHolder(runner);
    }
  });

  it('a wrapper that counts its sweeping as waiting says so with the same number', async () => {
    const countsNothing = mutantWrapper(
      'the removing is counted',
      'cleared.entries += 1;',
      'cleared.entries += 0;'
    );
    const home = queueHome();
    const holder = holdTheQueue(home);
    const gone = [await deadPid(), await deadPid(), await deadPid()];
    fs.mkdirSync(queueDirIn(home), { recursive: true });
    for (const pid of gone) {
      fs.writeFileSync(
        queueEntry(home, pid),
        JSON.stringify({ pid, startedAt: Date.now() - 60000, cwd: 'a run that was killed' })
      );
    }
    try {
      const { status, out } = runGuard(
        makeRepo(CLEAN_TEST),
        { BRIEFBOARD_HOME: home, BRIEFBOARD_TEST_LOCK_MS: '0' },
        [],
        'fixture.test.js',
        [],
        countsNothing
      );
      assert.strictEqual(status, 0, out);
      // The elapsed is still printed and still includes the removing; what is
      // gone is any way to tell the two apart, which is the state T-0435 read.
      assert.match(out, /gave up after [\d.]+s waiting for pid/, out);
      assert.doesNotMatch(out, /left by runs that are gone/, `the mutation did not take: ${out}`);
    } finally {
      await stopHolder(holder);
    }
  });
});

// T-0451: the temporary directories of a run that was KILLED. tests/helpers/tmp.js
// removes what a test file made in a root after() and again on process exit, and
// its header names the one case neither reaches — and both of this wrapper's
// watchdogs, plus a caller's timeout, end runs exactly that way. 1944 directories
// stood in %TEMP% on this machine on 2026-08-27, 953 of them from one day of
// parallel work.
//
// Every case below uses REAL processes for both halves of the judgement: the
// directory is made by a process through the suite's own helper, and that process
// is then either killed or left running. A fabricated name would prove that the
// pattern matches; it would not prove that the pattern matches what tmp.js
// WRITES, which is the half that rots silently when either side is edited.
const TMP_HELPER = path.join(__dirname, 'helpers', 'tmp.js');

// Long enough to outlive a wrapper run under load. Every case kills it in a
// finally; this bounds a fixture some other failure orphaned.
const HOLDS_TEMP_DIR_MS = 300000;

// Deliberately NOT a `node --test` run. What is under test is a directory
// outliving the process whose pid is in its name, and on POSIX a kill aimed at a
// runner leaves the per-file child it spawned — the process that actually made
// the directory — alive, which would make the two halves disagree for a reason
// that has nothing to do with the sweep.
const HOLDS_A_TEMP_DIR = `'use strict';
const fs = require('node:fs');
const { tempDir } = require(${JSON.stringify(TMP_HELPER)});
fs.writeFileSync(process.env.MADE_DIR, tempDir('briefboard-killed-run-'));
setTimeout(() => {}, ${HOLDS_TEMP_DIR_MS});
`;

// A live process holding a temporary directory of its own inside `root`.
async function holdATempDir(root) {
  const own = fs.realpathSync(tempDir('briefboard-sweep-fixture-'));
  const script = path.join(own, 'holder.js');
  fs.writeFileSync(script, HOLDS_A_TEMP_DIR);
  const made = path.join(own, 'made');
  const env = { ...process.env, MADE_DIR: made, TMPDIR: root, TEMP: root, TMP: root };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [script], { env, stdio: 'ignore' });
  // The path AND the directory it names: a file that exists may still be
  // half-written, and what every assertion below needs is the directory.
  const reported = () => {
    try {
      return fs.readFileSync(made, 'utf8');
    } catch {
      return '';
    }
  };
  await waitFor(
    () => reported() !== '' && fs.existsSync(reported()),
    SPAWN_WAIT_BUDGET_MS,
    'the fixture to report the temporary directory it made'
  );
  return { child, dir: reported() };
}

async function stopHolding(held) {
  killOutright(held.child);
  await waitForExit(held.child, GUARD_TIMEOUT_MS);
}

// What a killed run leaves: the directory, with the process that made it gone.
// The `existsSync` here is not decoration — it is this card's whole subject,
// reproduced, and without it the sweep could be asserted against a directory
// that had already tidied itself away (T-0182).
async function debrisOfAKilledRun(root) {
  const held = await holdATempDir(root);
  await stopHolding(held);
  assert.strictEqual(
    fs.existsSync(held.dir),
    true,
    `a killed process was supposed to leave ${held.dir} behind — there is nothing to sweep`
  );
  return held.dir;
}

// A name of the shape every one of those 1944 has: no pid in it, so there is
// nothing to ask the operating system about.
function pidlessDirIn(root, name = 'briefboard-before-the-pid-aB3xY9') {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'fixture.txt'), 'x');
  return dir;
}

const SWEPT_TEXT = 'briefboard: swept';
const sweeps = (text) => text.split(SWEPT_TEXT).length - 1;

describe('a run sweeps the temporary directories of runs that are gone (T-0451)', () => {
  // The two spellings pinned against each other directly, in the same shape
  // tests/test-run.test.js already pins BRIEFBOARD_HOME with: the helper is CJS
  // under tests/ and the wrapper is ESM under tools/, so neither can import the
  // other and the rule is written twice. The cases below would still pass with
  // an odd prefix left unsweepable — nothing fails, the directories simply stay
  // for ever, which is the state this card was filed about.
  it('the wrapper’s pattern sees the pid in every name the helper writes', () => {
    const spelled = WRAPPER_SOURCE.match(/const TMP_PID_RE = \/(.+)\/;/);
    assert.ok(spelled, `the wrapper's pattern can no longer be read out of ${TEST_RUN}`);
    const pattern = new RegExp(spelled[1]);
    for (const prefix of ['briefboard-', 'briefboard-with-a-pid9-inside-', 'no-project-prefix-']) {
      const name = path.basename(tempDir(prefix));
      const match = pattern.exec(name);
      assert.ok(match, `${prefix}: the wrapper can see no pid in ${name}, so it can never sweep it`);
      assert.strictEqual(
        Number(match[1]),
        process.pid,
        `${prefix}: the wrapper reads ${match[1]} out of ${name}, and this process is ${process.pid}`
      );
    }
  });

  it('takes a killed run’s, keeps a live run’s, and leaves a name with no pid', async () => {
    const { root, env } = privateTemp();
    const dead = await debrisOfAKilledRun(root);
    const live = await holdATempDir(root);
    const pidless = pidlessDirIn(root);
    // The same dead pid under a prefix that is not this project's: what a %TEMP%
    // shared with every other program on the machine holds, and what the sweep
    // must not touch however dead the pid.
    const stranger = path.join(root, path.basename(dead).replace('briefboard-', 'stranger-'));
    fs.mkdirSync(stranger);

    try {
      const { status, out } = runGuard(makeRepo(CLEAN_TEST), env);
      assert.strictEqual(status, 0, out);
      assert.strictEqual(fs.existsSync(dead), false, `${dead} outlived the run that swept: ${out}`);
      assert.strictEqual(
        fs.existsSync(live.dir),
        true,
        `${live.dir} belongs to a process that is still running and was deleted: ${out}`
      );
      assert.strictEqual(fs.existsSync(pidless), true, `${pidless} has no pid to judge it by: ${out}`);
      assert.strictEqual(fs.existsSync(stranger), true, `${stranger} is not this project's: ${out}`);
      // Once per run, and saying what it did rather than only that it did
      // something: a sweep nobody can see is a sweep nobody can check.
      assert.strictEqual(sweeps(out), 1, `the sweep must run once per run: ${out}`);
      assert.match(out, /swept 1 temporary directory/, out);
      assert.match(out, /1 belongs to a run that is still alive/, out);
      assert.match(out, /1 carries no pid/, out);
    } finally {
      await stopHolding(live);
    }
  });

  it('keeps the live one because its pid answers, and not for some other reason', async () => {
    const blind = mutantWrapper(
      'the liveness check',
      'if (isRunAlive(Number(match[1]))) {',
      'if (false && isRunAlive(Number(match[1]))) {'
    );
    const { root, env } = privateTemp();
    const live = await holdATempDir(root);
    try {
      const { status, out } = runGuard(makeRepo(CLEAN_TEST), env, [], 'fixture.test.js', [], blind);
      assert.strictEqual(status, 0, out);
      assert.strictEqual(
        fs.existsSync(live.dir),
        false,
        `with the liveness check gone this run must delete ${live.dir}, so the case above proves nothing`
      );
    } finally {
      await stopHolding(live);
    }
  });

  it('leaves the pid-less one because unknown is not dead, and not for some other reason', () => {
    const sweepsEverything = mutantWrapper(
      'the unknown-is-not-dead rule',
      'if (!legacy) continue;',
      ''
    );
    const { root, env } = privateTemp();
    const pidless = pidlessDirIn(root);
    const { status, out } = runGuard(
      makeRepo(CLEAN_TEST),
      env,
      [],
      'fixture.test.js',
      [],
      sweepsEverything
    );
    assert.strictEqual(status, 0, out);
    assert.strictEqual(
      fs.existsSync(pidless),
      false,
      `with the rule gone this run must delete ${pidless}, so the case above proves nothing`
    );
  });

  it('sweeps nothing at all when the budget is zero', async () => {
    const { root, env } = privateTemp();
    const dead = await debrisOfAKilledRun(root);
    const { status, out } = runGuard(makeRepo(CLEAN_TEST), { ...env, BRIEFBOARD_TMP_SWEEP_MS: '0' });
    assert.strictEqual(status, 0, out);
    assert.strictEqual(fs.existsSync(dead), true, `the sweep was off and still removed ${dead}: ${out}`);
    assert.strictEqual(sweeps(out), 0, out);
  });
});

// The population with no liveness of its own — everything made before the pid
// went into the name. It goes only where a person types the flag, and only where
// nothing else on this machine could be using it.
describe('--sweep-legacy is a decision a person types (T-0451)', () => {
  function sweepLegacy(root, home) {
    const env = { ...process.env, TMPDIR: root, TEMP: root, TMP: root, BRIEFBOARD_HOME: home };
    delete env.NODE_TEST_CONTEXT;
    const res = spawnSync(process.execPath, [TEST_RUN, '--sweep-legacy'], {
      cwd: root,
      encoding: 'utf8',
      env,
      timeout: GUARD_TIMEOUT_MS,
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }

  it('removes the pid-less ones, keeps a live run’s, and runs no tests', async () => {
    const { root } = privateTemp();
    const dead = await debrisOfAKilledRun(root);
    const live = await holdATempDir(root);
    const pidless = pidlessDirIn(root);
    try {
      const { status, out } = sweepLegacy(root, queueHome());
      assert.strictEqual(status, 0, out);
      assert.strictEqual(fs.existsSync(pidless), false, `${pidless} is what the flag is for: ${out}`);
      assert.strictEqual(fs.existsSync(dead), false, out);
      assert.strictEqual(
        fs.existsSync(live.dir),
        true,
        `the flag is about names with no pid; ${live.dir} has one and it is alive: ${out}`
      );
      assert.match(out, /carried no pid and went because --sweep-legacy was typed/, out);
      // A sweep and nothing else. Without this the flag could fall through into
      // a full run of whatever `tests/**` matched in the directory it was typed
      // in, which is not what anybody asking for a clean-up asked for.
      assert.doesNotMatch(out, /executed no tests|Could not find|left the working copy/, out);
    } finally {
      await stopHolding(live);
    }
  });

  it('refuses while another run is in flight, and removes nothing', async () => {
    const { root } = privateTemp();
    const home = queueHome();
    const holder = holdTheQueue(home);
    const pidless = pidlessDirIn(root);
    try {
      const { status, out } = sweepLegacy(root, home);
      assert.notStrictEqual(status, 0, `a sweep it cannot make safely must not report success: ${out}`);
      assert.match(out, new RegExp(`pid ${holder.pid}`), out);
      assert.strictEqual(
        fs.existsSync(pidless),
        true,
        `${pidless} could be a fixture of the run that is in flight: ${out}`
      );
    } finally {
      await stopHolder(holder);
    }
  });
});

// How long the handler has to reach the runner, and why it is not the 30s
// budget every other wait in this file uses. Measured 2026-08-27 in
// node:22-bookworm: with the handler deleted — the losing reading, implemented —
// the runner was left alive and a 30s budget was satisfied ALL THE SAME, by
// GATED_TEST's own deadline expiring rather than by anything the wrapper did.
// That is a fixture making an assertion true by itself (T-0182), and the fix is
// a bound the fixture cannot reach. Against it, an honest kill is not close: the
// case below, unmutated, ran end to end in 470ms there.
const SIGNAL_REACH_MS = 10000;

// T-0474. Two correct intentions met on one line of the wrapper, and this is
// where the meeting is asserted.
//
// T-0276 established that leaving nothing behind must not DEPEND on a handler,
// and encoded it as `signalCode === 'SIGTERM'` — no handler ran. T-0428 then
// gave a signalled run a turn to hand back, and T-0465 gave the same handler a
// second job, ending the runner: on POSIX the runner leads a process group of
// its own, so a signal aimed at the wrapper never reaches it, and a wrapper that
// released the queue entry and left would hand the machine to the next run while
// this suite was still executing on it.
//
// The reading that lost is T-0276's ENCODING, not its concern. "No leftovers
// without a handler" and "no handler" are not the same claim, and only the first
// was ever the point; it is carried, on both platforms and by an ending nothing
// in the process can catch, by the SIGKILL / `taskkill /f` case above. Read as
// "there must be no handler", the assertion forbade obligations T-0276 had no
// way to weigh, and two later cards proved they exist.
//
// What replaces it is the same word about the same event, meaning something
// stronger: FATAL as an observable fact about the wrapper's death, not a fact
// about its source. The wrapper may do what it owes, and must still die OF the
// signal — because the alternative it used to reach, `process.exit(1)`, is the
// code a red suite exits with, and a caller cannot tell a killed run from a
// failing one by it.
//
// One case rather than three, deliberately: it is red against BOTH losing
// answers. Delete the handler and the entry stays behind with an orphaned suite
// still running; swallow the signal and `signalCode` is null. Neither mistake
// can be made green by the other.
describe('what a signalled wrapper owes (T-0474)', () => {
  it('a signalled run ends the suite, hands its turn back, and still dies of its signal', async () => {
    // TMPDIR and BRIEFBOARD_HOME in one place: the queue lives under the same
    // root the temporary directories are watched in, so all of it is asked of
    // one run rather than of three that each saw part of the event.
    const { root, env } = privateTemp();
    const seen = new Set();
    const stopWatching = watchRoot(root, seen);
    const gate = path.join(root, 'release');
    const run = startWrapper(makeRepo(GATED_TEST), { ...env, GATE_FILE: gate });
    let runner = 0;
    try {
      await waitFor(
        () => run.out.includes('takes the machine'),
        SPAWN_WAIT_BUDGET_MS,
        'the run to report a test'
      );
      // Not the wrapper's own pid: what has to survive or not survive the signal
      // is the process executing the suite, and the entry's name is where that
      // pid is written down (T-0465).
      await waitFor(
        () => entryRunner(root, run.child.pid) > 0,
        SPAWN_WAIT_BUDGET_MS,
        "the run's entry to name its runner"
      );
      runner = entryRunner(root, run.child.pid);
      assert.ok(alive(runner), `the entry has to name a live runner: ${runner}`);

      run.child.kill('SIGTERM');
      await waitForExit(run.child, GUARD_TIMEOUT_MS);

      // The death is the signal's on both platforms, for different reasons —
      // POSIX re-raises it after doing the work, Windows never delivered one at
      // all. What must never appear here is an exit code: 1 is what a red suite
      // reports, and telling those two apart is what this assertion is for.
      assert.strictEqual(
        run.child.signalCode,
        'SIGTERM',
        'a signalled wrapper must die of its signal, not report a failure of its own ' +
          `(exit code ${run.child.exitCode}): ${run.out}`
      );

      if (WIN) {
        // The premise of the per-platform reasoning, pinned rather than assumed:
        // on Windows a signal from another process is not a signal. Measured
        // 2026-08-27, node v24.18.0 — `child.kill('SIGTERM')` is a
        // TerminateProcess, no handler runs, and node reports the signal name to
        // the parent out of its own bookkeeping. So the two obligations cannot
        // be met here at all, and what covers the entry left behind is the next
        // run judging it by liveness (T-0465). The runner needs no killing
        // either: it is not detached on this platform and dies inside libuv's
        // job object.
        assert.ok(
          entryNamed(root, run.child.pid),
          'a handler ran on Windows: process.kill now delivers a signal here, so the ' +
            'per-platform reasoning in tools/test-run.mjs is stale and so is this case'
        );
        await waitFor(
          () => !alive(runner),
          SIGNAL_REACH_MS,
          'the runner to go with the wrapper, which is what this platform does'
        );
      } else {
        // The suite is ended, asked of the operating system rather than of the
        // wrapper's own report (T-0209). Without this the handler could lose its
        // killTree and only the queue would notice.
        await waitFor(
          () => !alive(runner),
          SIGNAL_REACH_MS,
          `the suite (pid ${runner}) to be ended by the wrapper it would otherwise outlive`
        );
        // And only then the turn: an entry removed while the suite still ran
        // would hand the machine to the next run on top of this one.
        assert.deepStrictEqual(
          queuedPids(root),
          [],
          `a signalled run kept the machine's turn: ${run.out}`
        );
      }

      // T-0276's property, on the path its own case can no longer speak for: a
      // handler that runs is still not allowed to have a directory to tidy away.
      assert.deepStrictEqual([...seen], [], 'the wrapper made a temporary directory of its own');
      assert.deepStrictEqual(countDirsIn(root), [], run.out);
    } finally {
      // Releases a runner that outlived a failure above; a no-op for one the
      // wrapper already ended.
      fs.writeFileSync(gate, '');
      stopWatching();
      endRunner(runner);
    }
  });
});
