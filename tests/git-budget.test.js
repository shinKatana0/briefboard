'use strict';

// T-0312: what GET /api/git/:id may spend answering, and why that is one number
// rather than `GIT_TIMEOUT_MS` however many times `inspect()` calls git.
//
// `inspectNow` asks git once and then, knowing the branch, up to three times
// more — a SEQUENTIAL pair — so a per-call bound of 10s let the endpoint spend
// 20s, which is exactly the fetch budget this suite gives a request. Two equal
// budgets mean the client gives up at the instant the board would have
// answered, and the answer that is lost is the useful one: it names which git
// call did not come back.
//
// The `git` here is node itself. git's first argument is its verb and node's
// first argument is the script it runs, so a file named `rev-parse` in the
// directory git would have run in IS this fixture's `git rev-parse`: an
// executable that answers, or one that never does. That is what lets these
// tests reach the deadline in a fraction of a second instead of spending the
// real budget they are about — a test that spends a budget is the family of
// problem this card belongs to (T-0311).
// Run with: npm test

require('./helpers/env.js');
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createGitOps,
  runGit,
  GIT_TIMEOUT_MS,
  INSPECT_BUDGET_MS,
  REMOVE_WORKTREE_BUDGET_MS,
  WORKTREE_DIR_PARTS,
} = require('../server/git.js');
const { DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { tempDir } = require('./helpers/tmp.js');
// The measured, already-established bound for "how long a spawned process may
// take under a loaded machine" (T-0177: idle max 3.0s, four concurrent suites
// max 15.7s; 30s is a little over twice that worst case). Reused here rather
// than invented, for the NO_DEADLINE sites below whose "git" is a real node
// start and whose only remaining bound is GIT_TIMEOUT_MS unless given one sized
// for what they actually spawn (T-0501). GIT_TIMEOUT_MS itself does not move.
const { SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');

const TASK = 'T-0014';
const BRANCH = `task/${TASK}`;

// Never answers and never exits: the git call the board is waiting on when a
// person is looking at a board that will not fill in.
const HANGS = 'setInterval(() => {}, 1000);\n';
const answers = (line) => `console.log(${JSON.stringify(line)});\n`;
const exits = (code) => `process.exit(${code});\n`;

// As short as a deadline can be, for the one test where the very first git call
// is the one that never answers, so nothing has to finish inside it.
const TINY_BUDGET_MS = 50;

// No operation ceiling at all, for the tests whose subject is NOT a deadline
// (T-0464).
//
// What stood here was `NOT_A_DEADLINE_MS = 4 * GIT_TIMEOUT_MS`, and it was
// derived — not picked — from an argument written out at the constant:
// `remaining()` caps EVERY call at GIT_TIMEOUT_MS whatever the operation has
// left, the longest fixture here is three sequential calls, so a ceiling above
// 3 x GIT_TIMEOUT_MS can never be what ends a call, the per-call backstop always
// getting there first. Every clause of that is true and the conclusion does not
// follow. It steps from a call BOUNDED at 10000ms to a call that ELAPSES within
// 10000ms, and that is not a step: the bound is a `setTimeout` inside `runGit`,
// which a starved event loop fires late, while the operation's deadline is a
// wall clock that runs the whole time.
//
// Measured here 2026-08-27 (Windows 11, node v24.18.0, 24 cores), with the
// calling process starting node processes of its own — which is what this
// suite's own thirteen concurrent files (T-0335) do to it. Of 96 calls bounded
// at GIT_TIMEOUT_MS = 10000ms over a fixture that answers at once:
//
//   - 85 elapsed past that bound, the worst of them at 74601ms;
//   - one came back `ok: true, timedOut: false` after 10247ms — a call that
//     REPORTED SUCCESS having spent more than its own backstop, which is exactly
//     the step the argument needed and does not have. It consumed 10247ms of
//     whatever operation deadline it was under while doing so;
//   - the other 84 reported `did not answer in 10000ms` for calls that in fact
//     had up to 74601ms of wall clock — see `worstBoundIn` below;
//   - and in a second shape, `inspect` under a 40000ms ceiling (4 x
//     GIT_TIMEOUT_MS, this very constant) elapsed 112012ms, 146676ms and
//     256040ms: the ceiling that "can never be what ends a call" outlived by
//     2.8x to 6.4x.
//
// An operation already past its deadline hands every later phase `remaining()`
// = 1ms, so the ceiling does not merely become reachable, it becomes the
// ending — which is how the card's own sample got `git rev-parse did not answer
// in 1ms`. A multiple of GIT_TIMEOUT_MS raises the load at which that
// starts happening; only the absence of a ceiling removes it, because
// `remaining(Infinity)` is GIT_TIMEOUT_MS for every call whatever earlier phases
// spent and there is no arithmetic left to violate. T-0429 reached the same
// answer for tests/merge-check.test.js and its reasoning is committed there.
//
// It is deliberately NOT applied to every test in this file, which is the
// distinction this card turns on: this is the file whose subject IS deadlines. A
// test that means to REACH a deadline keeps a ceiling and has to — TINY_BUDGET_MS,
// the two `budgetMs` sized from this run, and LOOSER_BUDGET_MS below. What runs
// with no ceiling is only the three cases whose subject is the shape and the
// values a healthy git produces, plus the two `before` blocks that MEASURE what a
// healthy operation costs on this machine: a cost a ceiling can truncate is not a
// cost, and every budget sized from it would then be one this machine imposed
// rather than one it measured (T-0372).
//
// One bound is left in those tests and it is the shipped per-call backstop: a
// single call over GIT_TIMEOUT_MS. That one is not this file's to move, and a
// machine on which one node start-up costs ten seconds is worth being told
// about — so it is NAMED wherever it can arrive (`aMachineNotThisModule` below)
// rather than surfacing as a mismatch on the value under test.
//
// No budget constant moves for any of this (T-0138): GIT_TIMEOUT_MS,
// INSPECT_BUDGET_MS and REMOVE_WORKTREE_BUDGET_MS are what they were, and what
// they have to be is still asserted, load-immune, by the two "gives up before
// its client does" suites below.
const NO_DEADLINE = Infinity;

// The wording `runGit` writes for a call it gave up on (server/git.js:139), and
// the one a refusal is built out of — one of these for a removal that lost its
// own call, several joined with '; ' for an inspect phase that lost more than
// one (server/git.js:273).
const REFUSAL_RE = /^git (\S+) did not answer in (\d+)ms$/;

/**
 * The calls a refusal names, in order, as `{ verb, boundMs }` — and only the
 * parts that really are refusals, so a caller can tell whether the whole string
 * was accounted for.
 */
const callsNamedIn = (detail) =>
  String(detail)
    .split('; ')
    .map((part) => REFUSAL_RE.exec(part))
    .filter(Boolean)
    .map(([, verb, boundMs]) => ({ verb, boundMs: Number(boundMs) }));

/** The same calls back as the string they were read from. */
const asRefusal = (calls) =>
  calls.map(({ verb, boundMs }) => `git ${verb} did not answer in ${boundMs}ms`).join('; ');

/**
 * The largest bound the CODE chose among the calls a refusal names.
 *
 * This is the load-immune half of every deadline assertion in this file
 * (T-0318). A wall clock measures the machine as much as the code — under four
 * concurrent suites a node start-up grows x4.5 (T-0271) — while this number is
 * what the deadline arithmetic produced and is the same on a busy box as on an
 * idle one. A call bounded by what its operation has left can never exceed that
 * operation's budget; a call left on its own GIT_TIMEOUT_MS says 10000.
 *
 * The LARGEST rather than the first (T-0458). A joined refusal names several
 * calls of one phase and each bound in it is `remaining()` of the same deadline,
 * so "no call was given more than the operation had" is a claim about all of
 * them; reading only the first left the others unchecked, and which one comes
 * first is decided by the order they finished in.
 *
 * READ THESE NUMBERS AS SETTINGS, NOT AS MEASUREMENTS (T-0464). `runGit` reports
 * the `timeoutMs` it configured, never the time that passed, so `git rev-parse
 * did not answer in 10000ms` can describe a call that had 74601ms of wall clock —
 * measured on this machine on the day this was written, in 84 calls of 96. That
 * is exactly what makes every assertion below load-immune, and exactly why a
 * failure here is never evidence about how long anything actually took. Nothing
 * in this file may derive an elapsed time from one of these; server/git.js is
 * where the message is written and this file does not change it.
 */
function worstBoundIn(detail) {
  const named = callsNamedIn(detail);
  // Without this, an empty or reshaped detail would read as `Math.max()` of
  // nothing — `-Infinity`, which is under every budget in this file and would
  // make each bound relation below pass while checking nothing (T-0182).
  assert.ok(
    named.length > 0,
    `no git call is named in ${JSON.stringify(String(detail))}, so there is no bound to ` +
      `compare against anything: a refusal that names no call is the message T-0312 replaced`
  );
  return Math.max(...named.map(({ boundMs }) => boundMs));
}

/**
 * Why a fixture whose git was meant to ANSWER can still come back `timeout`, for
 * the tests that run with no operation ceiling (T-0464).
 *
 * Removing the ceiling leaves exactly one bound that can end a call there:
 * GIT_TIMEOUT_MS, the shipped per-call backstop. It is not this file's to move
 * and it is worth being told about — but it must not arrive as a mismatch on the
 * state or the result under test, which reads as server/git.js being wrong when
 * what happened is that this machine could not start node inside ten seconds.
 * The same shape T-0429 settled on in tests/merge-check.test.js.
 */
// `backstop` defaults to GIT_TIMEOUT_MS — the shipped per-call bound a fixture
// left on it falls back to — but a site that passed its own `callTimeoutMs`
// (T-0501) is bounded by that value instead, and the message has to name the
// bound actually in force or it would send a reader looking for the wrong
// number.
const aMachineNotThisModule = (what, detail, backstop = GIT_TIMEOUT_MS) =>
  `${what} did not come back inside the ${backstop}ms per-call backstop, which is the ` +
  `only bound left once the operation ceiling is gone, so nothing this test asserts was ` +
  `measured: these fixtures are node START-UPS, and a start-up that outlives that backstop is ` +
  `this machine rather than server/git.js. Read the bound below before believing that, ` +
  `though — if it is not ${backstop}ms then something gave this call less than a call ` +
  `under no ceiling gets, and that is not the machine. The call, and the bound it was given: ` +
  `${detail || '(none reported)'}`;

/** A project directory whose `git <verb>` is the node script named `<verb>`. */
function fakeGit(verbs) {
  const project = tempDir('briefboard-git-budget-');
  for (const [verb, body] of Object.entries(verbs)) {
    fs.writeFileSync(path.join(project, verb), body);
  }
  return project;
}

// `callTimeoutMs` is threaded through only where a caller asks for it (T-0501):
// the timed tests below (TINY_BUDGET_MS, budgetMs) mean to reach an OPERATION
// deadline that is already far under GIT_TIMEOUT_MS, so the per-call backstop
// never decides them either way and they are left on the shipped default.
const ops = (project, inspectBudgetMs, callTimeoutMs) =>
  createGitOps({
    project,
    git: process.execPath,
    ...(inspectBudgetMs ? { inspectBudgetMs } : {}),
    ...(callTimeoutMs ? { callTimeoutMs } : {}),
  });

/**
 * The same fixture with a worktree `removeWorktree()` will agree to remove: a
 * directory holding a `.git`, which is what `existingWorktree()` looks for, and
 * its own `status` — `git status --porcelain` is the one call this module makes
 * INSIDE the worktree, so its verb has to be a script there rather than in the
 * project.
 */
function fakeGitWithWorktree(verbs, worktreeVerbs) {
  const project = fakeGit(verbs);
  const worktree = path.join(project, ...WORKTREE_DIR_PARTS, TASK);
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: elsewhere\n');
  for (const [verb, body] of Object.entries(worktreeVerbs)) {
    fs.writeFileSync(path.join(worktree, verb), body);
  }
  return { project, worktree };
}

// Everything `removeWorktree` checks before it removes anything, all answering:
// one branch, merged, and a clean tree.
const REMOVABLE = { 'for-each-ref': answers(BRANCH), 'rev-parse': answers('main'), 'merge-base': exits(0) };
const CLEAN = { status: answers('') };

// Every git subcommand `removeWorktree` can still be waiting on when it gives
// up, read off server/git.js rather than off a run: `for-each-ref` in
// `branchesFor`, then the parallel `rev-parse` / `merge-base` / `status` of the
// inspect phase, then the `worktree` of the removal itself. Which of them a
// refusal names is decided by how fast this machine started node; that it names
// one of THESE is decided by the code (T-0458).
const REMOVAL_CALLS = ['for-each-ref', 'rev-parse', 'merge-base', 'status', 'worktree'];

describe('inspect() answers within a budget of its own (T-0312)', () => {
  // A budget the second test can only reach in its SECOND phase, sized from
  // what this machine costs rather than from a number picked here: the deadline
  // these tests reach has to be the deadline and never a machine that was busy.
  // A healthy inspect is two node start-ups in a row and only the first has to
  // finish inside the budget, so three times one start-up is the margin — and
  // start-up is measured here, in the same run and under the same load as the
  // test, which is what makes it hold when the machine is loaded (it grows
  // x4.5 there, measured 2026-08-23). Still two orders of magnitude under the
  // real INSPECT_BUDGET_MS, which no test here spends.
  //
  // It has a CEILING as well as that floor, because the budget decides whether
  // the second test can discriminate at all (T-0452). Phase 2 is given
  // `remaining(deadline)` — min(GIT_TIMEOUT_MS, budget MINUS what phase 1
  // spent) — so a budget at or above the backstop lets CORRECT code report
  // exactly 10000, which is the number the defect reports, and the assertion
  // then passes whatever the code does. Sized alone this budget crosses that
  // line at a healthy inspect of 6667ms, and that is an everyday number here
  // rather than a hypothetical one: measured 2026-08-27 (Windows 11, node
  // v24.18.0, 24 cores) with one other worker's suite on the machine, a healthy
  // inspect cost 4859-8954ms over five samples and the sized budget was at or
  // over 10000ms in one of them. And the vacuous state says nothing when it
  // arrives, which is what makes it worse than the skip T-0430 removed: with
  // `inspectNow` mutated to hand phase 2 a fresh GIT_TIMEOUT_MS, this file at its
  // previous assertion reported 13 pass / 0 fail under that same load, and with
  // the ceiling it fails there — `phase 2 was given 10000ms of a 9999ms budget`.
  //
  // The ceiling costs nothing until the machine is far slower than that: what
  // still has to fit inside the budget is phase 1, ONE start-up, so the margin
  // is 2x at a healthy inspect of 10s and only runs out at 20s — where the
  // uncapped sizing had already stopped asserting anything at 6.7s.
  //
  // The largest budget that keeps phase 2's bound strictly under the backstop
  // whatever phase 1 cost, and derived from the code's own constant rather than
  // picked (T-0372). No budget constant moves for it (T-0138): GIT_TIMEOUT_MS,
  // INSPECT_BUDGET_MS and REMOVE_WORKTREE_BUDGET_MS are what they were.
  const DISCRIMINATING_BUDGET_MS = GIT_TIMEOUT_MS - 1;
  let budgetMs = 0;
  let healthyMs = 0;
  let healthy;

  before(async () => {
    healthy = fakeGit({
      'for-each-ref': answers(BRANCH),
      'rev-parse': answers('main'),
      'merge-base': exits(0),
    });
    const at = Date.now();
    // No ceiling, because this is the measurement every budget below is derived
    // from (T-0464). Two node start-ups in a row, on this machine, in this run
    // and under this run's load: that is the only cost these tests share with
    // the thing they measure (T-0318), which is why it has to be a COST and not
    // a deadline reading. Under any ceiling it could be the latter — and a
    // ceiling of 4 x GIT_TIMEOUT_MS was no protection against that, having been
    // outlived by 6.4x here on 2026-08-27 — and then every number derived from
    // it is one this machine imposed rather than one it measured (T-0372).
    //
    // The per-call backstop this measurement is left on is SPAWN_WAIT_BUDGET_MS,
    // not GIT_TIMEOUT_MS (T-0501): this "git" is two real node start-ups, and
    // GIT_TIMEOUT_MS is sized for a real git subprocess, not for that. Left on
    // the shipped 10s backstop, the very measurement this suite's budgets are
    // derived from could read `timeout` on a machine slow enough to start node
    // in more than ten seconds but well inside SPAWN_WAIT_BUDGET_MS's 30s.
    const state = await ops(healthy, NO_DEADLINE, SPAWN_WAIT_BUDGET_MS).inspect(TASK);
    healthyMs = Date.now() - at;
    assert.notStrictEqual(
      state.git,
      'timeout',
      aMachineNotThisModule(`a healthy inspect, which cost ${healthyMs}ms here,`, state.detail, SPAWN_WAIT_BUDGET_MS)
    );
    assert.strictEqual(state.git, 'ok', `a healthy inspect answered ${JSON.stringify(state)}`);
    budgetMs = Math.min(Math.max(400, Math.round((healthyMs / 2) * 3)), DISCRIMINATING_BUDGET_MS);
    // What makes the vacuous state impossible rather than merely unlikely, said
    // where the sizing is: a tautology while the line above stands, and the
    // tripwire that catches the next edit to it (T-0452).
    assert.ok(
      budgetMs < GIT_TIMEOUT_MS,
      `a ${budgetMs}ms budget at or above the ${GIT_TIMEOUT_MS}ms backstop lets correct code ` +
        `hand phase 2 exactly ${GIT_TIMEOUT_MS}ms, which is what a phase given a fresh backstop ` +
        `of its own reports: the test below would pass while discriminating nothing`
    );
  });

  it('a git that never answers is refused, and the refusal names the call', async () => {
    const project = fakeGit({ 'for-each-ref': HANGS });
    // Nothing has to finish before this one: the very first call is the one
    // that never answers, so the budget may be as short as a deadline can be.
    const at = Date.now();
    const state = await ops(project, TINY_BUDGET_MS).inspect(TASK);
    const spent = Date.now() - at;

    assert.strictEqual(state.git, 'timeout', JSON.stringify(state));
    assert.match(state.detail, /git for-each-ref did not answer in \d+ms/);
    // What "reaching the budget must not cost 10s" really asserts, and the form
    // of it that a busy machine cannot break: the bound the code CHOSE for that
    // call. It is the endpoint's remaining deadline, so it can never exceed the
    // budget handed in; a call left on its own GIT_TIMEOUT_MS says 10000 here
    // whatever the machine is doing. The fixture is a script that never answers
    // and cannot produce this number (T-0182).
    assert.ok(
      worstBoundIn(state.detail) <= TINY_BUDGET_MS,
      `the call was given ${worstBoundIn(state.detail)}ms of a ${TINY_BUDGET_MS}ms budget`
    );
    // And the wall clock, against what this run costs rather than a constant.
    // `spent` is one node start-up plus the budget: judged against a fixed 5000ms
    // it failed on a loaded box in 3 of 12 iterations with nothing wrong in the
    // code, which is the whole of T-0318.
    assert.ok(
      spent < TINY_BUDGET_MS + healthyMs,
      `inspect spent ${spent}ms on a ${TINY_BUDGET_MS}ms budget, where two start-ups ` +
        `cost ${healthyMs}ms in this run`
    );
  });

  it('the budget covers the second phase too, which is where the pair adds up', async () => {
    // Phase 1 answers, so phase 2 runs — and it is the two together that used
    // to be able to reach 10s + 10s.
    const project = fakeGit({
      'for-each-ref': answers(BRANCH),
      'rev-parse': HANGS,
      'merge-base': HANGS,
    });
    const at = Date.now();
    const state = await ops(project, budgetMs).inspect(TASK);
    const spent = Date.now() - at;

    assert.strictEqual(state.git, 'timeout', JSON.stringify(state));
    // On a machine slow enough that one start-up no longer fits in the capped
    // budget, phase 1 is the ending and phase 2 never runs — nothing below was
    // measured. That is the one way this test can stop exercising its subject,
    // and it says so with both numbers rather than leaving a bare match failure
    // to be read as the code's (T-0452).
    assert.ok(
      !/for-each-ref/.test(state.detail || ''),
      `phase 1 was the call that timed out, so phase 2 never ran and nothing here was ` +
        `measured: a healthy inspect cost ${healthyMs}ms in this run and one start-up of it ` +
        `has to fit inside the ${budgetMs}ms budget, which is capped at ` +
        `${DISCRIMINATING_BUDGET_MS}ms so the bound below can be told from a fresh ` +
        `${GIT_TIMEOUT_MS}ms backstop. ${state.detail}`
    );
    assert.match(state.detail, /git rev-parse did not answer in \d+ms/);
    assert.match(state.detail, /git merge-base did not answer in \d+ms/);
    // What phase 1 did learn is still in the answer: the refusal reports a
    // branch it has, it does not throw away the half that worked.
    assert.deepStrictEqual(state.branches, [BRANCH]);
    // The pair adding up is what this test exists to catch, and the bound the
    // code chose for the SECOND phase is where that would show: on one deadline
    // over both phases it is what the first phase left, always under the budget,
    // while a phase given a fresh backstop of its own says 10000 (T-0318).
    // Both calls of the phase are named here, so this is the largest of the two
    // bounds and not whichever finished first (T-0458).
    const bound = worstBoundIn(state.detail);
    assert.ok(
      bound <= budgetMs,
      `phase 2 was given ${bound}ms of a ${budgetMs}ms budget: a phase ` +
        `that starts a budget of its own is how inspect could spend 10s + 10s`
    );
    // The same comparison against the constant that actually bounds the call,
    // the one T-0430 landed one describe below. It is not independent of the
    // line above while the budget is capped under the backstop — that line is
    // the stronger of the two and this one cannot fail alone — and it is written
    // anyway because it names what the reading has to be told apart from: 10000,
    // and nothing else, is what a phase handed a fresh GIT_TIMEOUT_MS reports,
    // on a busy machine exactly as on an idle one.
    assert.ok(
      bound < GIT_TIMEOUT_MS,
      `phase 2 was given a full ${bound}ms with ${budgetMs - (spent - bound)}ms left of a ` +
        `${budgetMs}ms budget, where a healthy inspect cost ${healthyMs}ms: a phase given a ` +
        `fresh backstop of its own is how inspect could spend 10s + 10s`
    );
    // The wall clock, sized from this run. `spent` is approximately `budgetMs`
    // by construction — the test exists to REACH that deadline — and `budgetMs`
    // is itself sized from what this machine costs, so the fixed 5000ms that
    // stood here reduced to `healthy_inspect < 3333ms` and failed on a loaded
    // box in 3 of 12 iterations with nothing wrong in the code. That is T-0318,
    // and it is T-0314's shape inside T-0312's own test.
    assert.ok(
      spent < budgetMs + healthyMs,
      `inspect spent ${spent}ms on a ${budgetMs}ms budget, where a healthy one ` +
        `costs ${healthyMs}ms in this run`
    );
  });

  it('a git that answers is unaffected: same shape, same values', async () => {
    // No ceiling: on the per-call backstop alone, and neither on the shipped
    // budget (T-0372) nor on a multiple of that backstop (T-0464). What this
    // test asserts is the shape and the values, and a stopwatch is no part of
    // that; standing it on INSPECT_BUDGET_MS made a run of it a reading of how
    // fast this machine starts node, which is what turned it red under load. The
    // deadline arithmetic is the subject of the two tests above, which reach a
    // deadline sized from this run and read back the bound the CODE chose.
    //
    // The per-call backstop left standing here is SPAWN_WAIT_BUDGET_MS, not
    // GIT_TIMEOUT_MS (T-0501): a real git answers in well under ten seconds, but
    // this fixture's "git" is a real node start-up, which is a different
    // population — measured up to 6.73s under four concurrent suites (T-0271) —
    // and GIT_TIMEOUT_MS was never sized for it. This is the third failure of
    // that shape this campaign closes (T-0500 is the other two).
    const state = await ops(healthy, NO_DEADLINE, SPAWN_WAIT_BUDGET_MS).inspect(TASK);
    // The one ending that is this machine's, ruled out before the shape is read:
    // a mismatch on `git` and `head` says server/git.js answered wrongly, and
    // what happened is that a node start-up outlived the backstop.
    assert.notStrictEqual(
      state.git,
      'timeout',
      aMachineNotThisModule('this inspect', state.detail, SPAWN_WAIT_BUDGET_MS)
    );
    assert.deepStrictEqual(state, {
      git: 'ok',
      head: 'main',
      branch: BRANCH,
      branches: [BRANCH],
      merged: true,
      worktree: null,
      worktreeClean: null,
    });
  });
});

describe('the endpoint gives up before its client does (T-0312)', () => {
  // The relation, not the numbers: what this card exists to stop is the two
  // becoming equal again, whichever of them someone moves next.
  it('the whole of inspect() is bounded under the fetch budget of a request', () => {
    assert.ok(
      INSPECT_BUDGET_MS < DEFAULT_FETCH_TIMEOUT_MS,
      `the board answers in ${INSPECT_BUDGET_MS}ms and its client waits ` +
        `${DEFAULT_FETCH_TIMEOUT_MS}ms: equal budgets are how the useful message ` +
        `was lost, and a longer one is how it would be lost again`
    );
  });

  it('and not before one git call has had the backstop it always had', () => {
    assert.ok(
      INSPECT_BUDGET_MS > GIT_TIMEOUT_MS,
      `a total of ${INSPECT_BUDGET_MS}ms under the ${GIT_TIMEOUT_MS}ms a single ` +
        `call is given would refuse healthy work: it would cut short the very ` +
        `first call rather than bound the pair`
    );
  });
});

describe('a refusal names the call that did not answer, off the clock (T-0458)', () => {
  // The claim "a refusal names the call" is the one T-0312 was filed for, and
  // the timed tests below cannot make it safely: WHICH call a timed refusal
  // names is decided by which call this machine let run out of time first, so
  // an assertion on a particular name is a reading of the box. That is what
  // went red under load with the module doing exactly the right thing.
  //
  // So the naming claim is made here, where no deadline is reached, nothing has
  // to finish inside anything, and the strings are the whole subject. Below,
  // the timed tests keep only what a clock can honestly support: the RELATION
  // between the names and the calls the operation makes, and the bounds.
  //
  // What is deliberately not here is that `inspectNow` JOINS several refusals
  // (server/git.js:273): that needs a real phase to lose two real calls, which
  // needs a real budget and a start-up that fits inside it. It is asserted in
  // 'the budget covers the second phase too' above, which reads both
  // `rev-parse` and `merge-base` out of one detail and says with a tripwire
  // when phase 1 was the ending instead.

  it('runGit names its own verb and the bound it was given, and nothing else', async () => {
    // One call with its own timeout: no operation, no deadline arithmetic, no
    // remainder — this is server/git.js:139 and nothing else, and it costs
    // TINY_BUDGET_MS on any machine.
    const project = fakeGit({ 'for-each-ref': HANGS });
    const result = await runGit(process.execPath, ['for-each-ref'], project, {
      timeoutMs: TINY_BUDGET_MS,
    });

    assert.strictEqual(result.timedOut, true, JSON.stringify(result));
    assert.deepStrictEqual(callsNamedIn(result.stderr), [
      { verb: 'for-each-ref', boundMs: TINY_BUDGET_MS },
    ]);
  });

  it('and a refusal built from several of them is read as all of them, not as the first', async () => {
    // What a two-call detail means, settled where it can be (T-0458): the pair
    // of helpers every bound assertion in this file goes through reads BOTH
    // calls out, and answers with the LARGER bound rather than with whichever
    // call happened to finish first. The SMALLER bound is named first here on
    // purpose: with the larger one first, "the largest" and "the first" agree
    // and the assertion would discriminate nothing.
    //
    // The parts are what `runGit` wrote, not a string spelled out here: a detail
    // this test composed itself would confirm the fixture and say nothing about
    // the wording the code produces (T-0182). Only the '; ' between them is
    // this test's, and it is server/git.js:273's own expression.
    const project = fakeGit({ status: HANGS, 'merge-base': HANGS });
    const [first, second] = await Promise.all([
      runGit(process.execPath, ['status'], project, { timeoutMs: TINY_BUDGET_MS }),
      runGit(process.execPath, ['merge-base'], project, { timeoutMs: 2 * TINY_BUDGET_MS }),
    ]);
    const detail = [first.stderr, second.stderr].join('; ');

    assert.deepStrictEqual(callsNamedIn(detail), [
      { verb: 'status', boundMs: TINY_BUDGET_MS },
      { verb: 'merge-base', boundMs: 2 * TINY_BUDGET_MS },
    ]);
    assert.strictEqual(worstBoundIn(detail), 2 * TINY_BUDGET_MS);
  });

  it('and a refusal naming no call is not read as a bound of any size', () => {
    // The hole that closes: `Math.max()` of nothing is `-Infinity`, which is
    // under every budget in this file, so a detail that had lost its naming
    // would have satisfied every bound relation below while checking nothing
    // (T-0182). It is the reader that refuses, so no assertion can inherit it.
    assert.throws(() => worstBoundIn('timed out'), /no git call is named/);
    assert.throws(() => worstBoundIn(''), /no git call is named/);
  });
});

describe('createGitOps({ callTimeoutMs }) reaches the per-call backstop (T-0501)', () => {
  // The other half of the invariant this campaign repairs: not only that a
  // bound stays under a threshold (T-0500's own test in decision-record.test.js
  // does that), but that the bound actually in force is the one the caller
  // asked for — read back from the code's behaviour via `worstBoundIn`, which
  // reads the CONFIGURED bound out of the refusal message rather than a wall
  // clock (T-0318's shape), so this is load-immune like the rest of this file.
  // Distinctive so it cannot be confused with GIT_TIMEOUT_MS or any other
  // budget this file uses.
  const CUSTOM_CALL_TIMEOUT_MS = 4321;

  it('a hung call is refused at callTimeoutMs, not at the shipped GIT_TIMEOUT_MS', async () => {
    const project = fakeGit({ 'for-each-ref': HANGS });
    // No inspectBudgetMs, so INSPECT_BUDGET_MS (14000ms) is the operation
    // ceiling — wider than CUSTOM_CALL_TIMEOUT_MS, so the per-call backstop is
    // what actually ends this call, not the ceiling.
    const state = await ops(project, undefined, CUSTOM_CALL_TIMEOUT_MS).inspect(TASK);

    assert.strictEqual(state.git, 'timeout', JSON.stringify(state));
    assert.strictEqual(
      worstBoundIn(state.detail),
      CUSTOM_CALL_TIMEOUT_MS,
      `the call was bounded at ${worstBoundIn(state.detail)}ms: createGitOps() was given ` +
        `callTimeoutMs: ${CUSTOM_CALL_TIMEOUT_MS}, and that value never reached runGit()`
    );
  });

  it('with no callTimeoutMs given, the shipped GIT_TIMEOUT_MS default is unchanged', async () => {
    const project = fakeGit({ 'for-each-ref': HANGS });
    const state = await ops(project, NO_DEADLINE).inspect(TASK);

    assert.strictEqual(state.git, 'timeout', JSON.stringify(state));
    assert.strictEqual(
      worstBoundIn(state.detail),
      GIT_TIMEOUT_MS,
      `the shipped default changed: with no callTimeoutMs and no operation ceiling, the call ` +
        `was bounded at ${worstBoundIn(state.detail)}ms instead of GIT_TIMEOUT_MS`
    );
  });
});

describe('removeWorktree() answers within a budget over BOTH its phases (T-0316)', () => {
  // Sized from what this machine costs, in this run and under this run's load,
  // as the suite above is: a healthy removal is three node start-ups in a row
  // and the first two — the inspect phase — have to finish inside the budget, so
  // a fifth again as long as all three leaves that phase almost double what it
  // needs. Two orders of magnitude under the real REMOVE_WORKTREE_BUDGET_MS,
  // which no test here spends.
  //
  // And CAPPED, which is what T-0476 added and what the test below now stands
  // on. Every call of this operation is given `remaining(deadline)` —
  // min(GIT_TIMEOUT_MS, what is left of the ceiling) (server/git.js:155) — so a
  // ceiling at or above the backstop lets CORRECT code hand a call exactly
  // 10000, which is the number a call given a fresh backstop of its own
  // reports, and no test can tell the two apart. Capping the ceiling one
  // millisecond under the backstop makes that regime unreachable at any machine
  // speed rather than merely reported: `remaining()` can never exceed the
  // ceiling it is measured against.
  //
  // The same move T-0452 made on the inspect suite one describe up, on the same
  // arithmetic and derived from the code's own constant rather than picked
  // (T-0372). The two are deliberately separate constants — they cap different
  // operations and each carries its own argument — and neither is a budget
  // constant moving (T-0138): GIT_TIMEOUT_MS, INSPECT_BUDGET_MS and
  // REMOVE_WORKTREE_BUDGET_MS are what they were.
  const DISCRIMINATING_CEILING_MS = GIT_TIMEOUT_MS - 1;

  /**
   * The operation ceiling this suite derives from what a healthy removal cost,
   * as one function so that the property it has to have — strictly under the
   * backstop, whatever the machine — is testable without waiting for a slow
   * machine to produce it (T-0476).
   */
  const sizedCeiling = (healthyRemovalMs) =>
    Math.min(Math.max(600, Math.round(healthyRemovalMs * 1.2)), DISCRIMINATING_CEILING_MS);

  let healthyMs = 0;
  let budgetMs = 0;

  before(async () => {
    const { project } = fakeGitWithWorktree({ ...REMOVABLE, worktree: exits(0) }, CLEAN);
    const at = Date.now();
    // BOTH budgets, because `removeWorktree` bounds its inspect phase by the
    // TIGHTER of the removal deadline and `inspectBudgetMs` (T-0316): lifting
    // only the outer one leaves that phase standing on the shipped 14000ms.
    //
    // And `callTimeoutMs: SPAWN_WAIT_BUDGET_MS` (T-0501): a healthy removal here
    // is three node start-ups in a row, not three real git calls, and
    // GIT_TIMEOUT_MS is sized for the latter. Left on the shipped 10s backstop,
    // this measurement — which every budget in this suite is derived from — can
    // read `timeout` on a machine slow enough to start node in over ten seconds.
    const result = await createGitOps({
      project,
      git: process.execPath,
      inspectBudgetMs: NO_DEADLINE,
      removeBudgetMs: NO_DEADLINE,
      callTimeoutMs: SPAWN_WAIT_BUDGET_MS,
    }).removeWorktree(TASK);
    healthyMs = Date.now() - at;
    // `budgetMs` below is derived from this number, so it has to be what a
    // healthy removal COST and never what a ceiling allowed it (T-0372, T-0464) —
    // the same reason as the suite above.
    assert.notStrictEqual(
      result.reason,
      'timeout',
      aMachineNotThisModule(`a healthy removal, which cost ${healthyMs}ms here,`, result.detail, SPAWN_WAIT_BUDGET_MS)
    );
    assert.strictEqual(result.ok, true, `a healthy removal answered ${JSON.stringify(result)}`);
    budgetMs = sizedCeiling(healthyMs);
    // What makes the ambiguous regime impossible rather than merely reported,
    // said where the sizing is: a tautology while the cap above stands, and the
    // tripwire that catches the next edit to it (T-0452, T-0476).
    assert.ok(
      budgetMs < GIT_TIMEOUT_MS,
      `a ${budgetMs}ms ceiling at or above the ${GIT_TIMEOUT_MS}ms backstop lets correct code ` +
        `hand a call exactly ${GIT_TIMEOUT_MS}ms, which is what a call given a fresh backstop ` +
        `of its own reports: the test below could then go red on code doing exactly the right ` +
        `thing, and nothing could tell that from the defect`
    );
  });

  it('a removal that never answers is refused, and the refusal names the call', async (t) => {
    const { project } = fakeGitWithWorktree({ ...REMOVABLE, worktree: HANGS }, CLEAN);
    const at = Date.now();
    const result = await createGitOps({
      project,
      git: process.execPath,
      removeBudgetMs: budgetMs,
    }).removeWorktree(TASK);
    const spent = Date.now() - at;

    assert.strictEqual(result.ok, false, JSON.stringify(result));
    // The same ending `inspect` reports when a call of its own never comes back:
    // one reason for it wherever in the operation it happened, and not the
    // `remove-failed` that means git looked and said no.
    assert.strictEqual(result.reason, 'timeout', JSON.stringify(result));
    // The refusal has to NAME a call that did not answer — a bare 'timeout' is
    // the useless message T-0312 replaced — but WHICH call it names is a fact
    // about how fast this machine started node, not about the code (T-0458).
    // `git.js:385` hands back the inspect phase's own refusal whenever that
    // phase did not come back `ok`, and `git.js:273` joins EVERY call of that
    // phase that ran out of time. Unloaded, phase 1 finishes and the hanging
    // `worktree` of the fixture is the call that reaches the budget; under load
    // phase 1's calls reach theirs first and are named, truthfully. Hard-coding
    // `worktree` here went red with the module doing exactly what this test
    // exists to check — reproduced 2026-08-27 on cycled load, `git status did
    // not answer in 4540ms`, and recorded by T-0453 as `git merge-base did not
    // answer in 7372ms; git status did not answer in 5976ms`.
    //
    // So the relation, and it is a strict one: every part of the detail is a
    // refusal naming a call and the bound that call was given, at least one call
    // is named, and every name is a subcommand this operation actually issues. A
    // refusal that named `fetch`, or that lost the naming, or that lost the
    // bound, or that carried anything else alongside them, still fails here.
    const named = callsNamedIn(result.detail);
    assert.strictEqual(
      asRefusal(named),
      result.detail,
      `every part of a refusal has to name the call that did not answer and the bound it was ` +
        `given, and this one is ${JSON.stringify(result.detail)}`
    );
    assert.ok(
      named.length > 0 && named.every(({ verb }) => REMOVAL_CALLS.includes(verb)),
      `a refusal has to name at least one call, and only calls this removal makes ` +
        `(${REMOVAL_CALLS.join(', ')}): ${JSON.stringify(result.detail)}`
    );
    // Which phase this run actually reached, said out loud instead of left to
    // be inferred from a green tick (T-0476). The capped ceiling below stops
    // growing with the machine while phase 1 does not, so on a slow enough box
    // phase 1 becomes the ending and the remainder handed to phase 2 is not
    // what got measured. Everything below still holds and still discriminates —
    // a call handed a fresh backstop says 10000 in either phase — but WHICH
    // reading a run made is a fact about the machine, and a diagnostic is how
    // that is reported without a red on correct code.
    t.diagnostic(
      named.some(({ verb }) => verb === 'worktree')
        ? `phase 2 was reached on a ${budgetMs}ms ceiling, where a healthy removal cost ` +
            `${healthyMs}ms in this run: ${result.detail}`
        : `phase 1 was the ending on a ${budgetMs}ms ceiling, where a healthy removal cost ` +
            `${healthyMs}ms in this run, so the remainder left for phase 2 was not exercised ` +
            `here — the ceiling is capped at ${DISCRIMINATING_CEILING_MS}ms and this machine ` +
            `outgrew it: ${result.detail}`
    );
    // The heart of this card. The removal is bounded by what is LEFT of the
    // operation's deadline, not by a fresh GIT_TIMEOUT_MS of its own — which is
    // what let inspect's 14s and the removal's 10s add up to 24s. The number in
    // the message is the bound the code chose, so the fixture — a script that
    // simply never answers — cannot be what makes this true. The LARGEST of the
    // bounds named, since a refusal from phase 1 names one call per late call
    // and the relation has to hold for every one of them (T-0458).
    const bound = worstBoundIn(result.detail);
    assert.ok(
      bound <= budgetMs,
      `a call of this removal was given ${bound}ms of a ${budgetMs}ms operation ` +
        `(${result.detail}): a phase that starts a budget of its own is how the pair reached ` +
        `INSPECT_BUDGET_MS + GIT_TIMEOUT_MS`
    );
    // The load-immune half, and the one that survives a machine of any speed
    // (T-0430). Phase 2 is given `remaining(deadline)` — min(GIT_TIMEOUT_MS,
    // budgetMs MINUS what phase 1 already spent) — so what a fresh call of its
    // own would look like is GIT_TIMEOUT_MS on the nose, and anything under it
    // is the remainder arithmetic having happened. The line above compares
    // against the WHOLE ceiling, which is the comparison a slow box can make
    // vacuous; this one compares against the backstop, which no amount of load
    // moves.
    //
    // A `t.skip()` stood here until this card, on `budgetMs >= GIT_TIMEOUT_MS`.
    // It stood the whole ceiling against the backstop while phase 2 only ever
    // receives the remainder, so it fired far too early: at a healthy removal
    // over 8333ms, which the everyday full-suite run reaches — measured 5 of 6
    // loaded iterations and the real run, i.e. the test had stopped existing
    // exactly where the behaviour is under pressure.
    //
    // Measured 2026-08-27 (Windows 11, node v24.18.0, 24 cores), 15 runs from an
    // idle box to 192 concurrent node start-ups: a healthy removal cost
    // 1237-8848ms, phase 1 cost 0.59-1.17x that, and the remainder left for
    // phase 2 was 142-3867ms — 0.11-0.73x the healthy removal, never within 6s
    // of the backstop.
    //
    // WHAT USED TO BRING THE SKIP BACK, and what closed it (T-0476).
    // `budgetMs - phase 1` reaching GIT_TIMEOUT_MS makes correct code hand a
    // call exactly 10000 — the number the defect reports — and nothing can tell
    // the two apart. T-0458 chose to let that arrive as a red run naming both
    // numbers rather than as a silent pass; it arrived in the very first full
    // run after that shipped, on 2026-08-27: a healthy removal of 17998ms, a
    // 21598ms ceiling, phase 1 at 11598ms, and `git worktree did not answer in
    // 10000ms` against production code doing exactly the right thing.
    //
    // The ceiling is now capped at GIT_TIMEOUT_MS - 1, so that regime is
    // UNREACHABLE at any machine speed rather than reported when it arrives:
    // `remaining()` is min(GIT_TIMEOUT_MS, what is left of the ceiling), which
    // can never exceed the ceiling. The invariant is asserted in `before` as a
    // tripwire and checked over the measured population by the test below, so
    // it does not depend on a slow machine to be caught.
    //
    // WHAT THE CAP COSTS, plainly. It binds at a healthy removal over 8332ms,
    // which the everyday full-suite run reaches, and from there the ceiling
    // stops growing with the machine while phase 1 goes on growing. Past that
    // point phase 1 becomes the ending, phase 2 never runs, and the remainder
    // handed to the SECOND phase is not what this run measured — `t.diagnostic`
    // above says which of the two happened. What is NOT lost is the
    // discrimination: both relations here are checked against every bound the
    // refusal names, in whichever phase produced it, and a call given a fresh
    // GIT_TIMEOUT_MS of its own reports 10000 and fails both. The remainder
    // also does not climb with load the way a linear reading of the ratio
    // suggests, because phase 1 is what the load stretches: measured on the
    // same box at a healthy removal of 13509ms, the remainder was still 2622ms.
    //
    // NOT the old `t.skip()` wearing the same numbers. That stood the WHOLE
    // ceiling against the backstop while phase 2 only ever receives the
    // remainder, so it fired at a healthy removal over 8333ms and deleted the
    // test exactly where the behaviour is under pressure. The cap keeps the
    // test running there and narrows what one run of it can read.
    assert.ok(
      bound < GIT_TIMEOUT_MS,
      `a call of this removal was given a full ${bound}ms (${result.detail}) with ` +
        `${budgetMs - (spent - bound)}ms left of a ` +
        `${budgetMs}ms operation: a phase given a fresh GIT_TIMEOUT_MS is how inspect's 14s and ` +
        `the removal's 10s added up to 24s. If a healthy removal here cost ${healthyMs}ms, check ` +
        `whether the operation simply had ${GIT_TIMEOUT_MS}ms or more left, which no test can ` +
        `tell from the defect`
    );
    // And the ceiling was the ending, so this test costs the ceiling and not the
    // real budget it is about. Against the operation's own measured cost rather
    // than a constant: an honest run of this grows x4.5 under load (T-0271), so
    // a fixed number here would fail on a busy machine instead of on the code.
    assert.ok(
      spent < budgetMs + healthyMs,
      `removeWorktree spent ${spent}ms on a ${budgetMs}ms ceiling, where a healthy one ` +
        `costs ${healthyMs}ms: a phase given a fresh ${GIT_TIMEOUT_MS}ms is what that looks like`
    );
  });

  it('the ceiling this suite derives is under the backstop at every machine speed (T-0476)', () => {
    // The subject here is this file's own sizing, not server/git.js: what the
    // test above can READ depends on the ceiling it hands the operation, and
    // for one run that ceiling is whatever this machine happened to cost. So
    // the property is checked over the population instead of over one sample,
    // and the population is the healthy removals this file has actually
    // measured on this machine rather than numbers invented here — 1237ms and
    // 8848ms are the ends of the 15-run range recorded above, 13509ms is the
    // loaded sample beside it, and 17998ms is the run that went red on `main`
    // and is the whole of T-0476.
    //
    // What this can and cannot say. It cannot fail for a defect in
    // server/git.js — that is the test above's job — and it is not made true by
    // its own inputs: uncapped, `Math.round(h * 1.2)` returns 10617, 16211 and
    // 21598 for the last three, and this fails on every one of them (verified
    // by reverting the cap, 2026-08-27). What it does say is that no machine,
    // however slow, can put this suite back in the regime where correct code
    // and the defect report the same number.
    for (const healthy of [0, 500, 1237, 5000, 8332, 8333, 8848, 13509, 17998, 120000]) {
      const ceiling = sizedCeiling(healthy);
      assert.ok(
        ceiling < GIT_TIMEOUT_MS,
        `a healthy removal of ${healthy}ms sizes a ${ceiling}ms ceiling, at or above the ` +
          `${GIT_TIMEOUT_MS}ms backstop: correct code then hands a call exactly ` +
          `${GIT_TIMEOUT_MS}ms and the assertion telling that from a fresh backstop cannot`
      );
    }
    // And the cap is a cap, not a replacement for the sizing. Capping is one
    // way to satisfy the loop above and collapsing the whole function to a
    // constant is another, and the second would hand a fast machine a ceiling
    // 16x what a healthy removal costs — a test that no longer reaches its
    // deadline in the ordinary case. Below the cap the sizing is untouched, and
    // the floor T-0316 put under it still stands.
    assert.strictEqual(sizedCeiling(0), 600, 'the floor under the sizing is gone');
    assert.strictEqual(sizedCeiling(5000), 6000, 'the sizing below the cap is no longer 1.2x');
    assert.strictEqual(
      sizedCeiling(17998),
      DISCRIMINATING_CEILING_MS,
      'the cap is not the largest ceiling that keeps every bound under the backstop'
    );
  });

  // The two below do not mean to reach a deadline — what they assert is that a
  // git which answers is unaffected — so they run on the per-call backstop
  // alone, with no operation ceiling: neither the sized one above, nor the
  // shipped REMOVE_WORKTREE_BUDGET_MS, nor a multiple of the backstop (T-0464).
  // A ceiling is only ever needed by a test that means to REACH a deadline, and
  // handing them the sized one made their outcome depend on this run being no
  // slower than the run that sized it: one of them failed exactly that way
  // (measured: 1 of 12 loaded iterations) before this was split off. The shipped
  // ceiling is the same mistake more slowly — three node start-ups under a
  // number derived for three git calls, which is what went red one suite up on
  // 2026-08-25 (T-0372). And 4 x GIT_TIMEOUT_MS was that mistake more slowly
  // still, on an argument that a ceiling so far above the backstop is out of
  // reach: it was outlived by 6.4x on this machine (T-0464). Neither test spends
  // anything: git answers at once.
  //
  // And the per-call backstop itself is `callTimeoutMs: SPAWN_WAIT_BUDGET_MS`,
  // not the shipped GIT_TIMEOUT_MS (T-0501): three node start-ups in a row is
  // not the population GIT_TIMEOUT_MS was sized for, which is a real git
  // subprocess, and it is exactly this shape that failed once under a full
  // suite's load (this card's own report).
  it('a git that answers is unaffected: same result, no budget spent', async () => {
    const { project, worktree } = fakeGitWithWorktree({ ...REMOVABLE, worktree: exits(0) }, CLEAN);
    const result = await createGitOps({
      project,
      git: process.execPath,
      inspectBudgetMs: NO_DEADLINE,
      removeBudgetMs: NO_DEADLINE,
      callTimeoutMs: SPAWN_WAIT_BUDGET_MS,
    }).removeWorktree(TASK);

    // Also the timing assertion, and a stronger one than a clock reading: an
    // operation that had waited on its deadline would be `timeout`, not `ok`.
    // Nothing is asserted about how many milliseconds it took, which on a
    // machine under load says nothing about this code (T-0314). Said first and
    // by itself, because with no ceiling left the backstop is what can still end
    // a call here, and it must not read as a wrong `worktree` (T-0464).
    assert.notStrictEqual(
      result.reason,
      'timeout',
      aMachineNotThisModule('this removal', result.detail, SPAWN_WAIT_BUDGET_MS)
    );
    assert.deepStrictEqual(result, { ok: true, worktree });
  });

  it('a refusal git can answer still names its own reason, not the deadline', async () => {
    // The ceiling must not have turned the rules of T-0099 into timeouts: an
    // unmerged branch is refused as `not-merged`, as it always was. Same
    // per-call backstop as the test above and for the same reason (T-0501).
    const { project } = fakeGitWithWorktree(
      { ...REMOVABLE, 'merge-base': exits(1), worktree: exits(0) },
      CLEAN
    );
    const result = await createGitOps({
      project,
      git: process.execPath,
      inspectBudgetMs: NO_DEADLINE,
      removeBudgetMs: NO_DEADLINE,
      callTimeoutMs: SPAWN_WAIT_BUDGET_MS,
    }).removeWorktree(TASK);

    // On the backstop alone for the same reason as the test above: a deadline
    // reached here would answer `timeout`, and this test would then be reporting
    // the machine's scheduler in place of T-0099's rule (T-0372) — which is
    // precisely what the `detail` of that ending would say, so it is read out
    // rather than diffed against `BRANCH` (T-0464).
    assert.notStrictEqual(
      result.reason,
      'timeout',
      aMachineNotThisModule('this removal', result.detail, SPAWN_WAIT_BUDGET_MS)
    );
    assert.deepStrictEqual(result, { ok: false, reason: 'not-merged', detail: BRANCH });
  });
});

describe('the inspect phase is given the TIGHTER of the two budgets (T-0426)', () => {
  // The line under test is one `Math.min` in `inspectNow`: the inspect phase's
  // deadline is the smaller of its own budget and the ceiling `removeWorktree`
  // passes down. With the shipped constants that `min` can only ever pick
  // inspect's own — REMOVE_WORKTREE_BUDGET_MS is the larger by design, and the
  // suite below asserts it stays that way — and inspect is the FIRST thing
  // `removeWorktree` does, so the two moments are milliseconds apart. That is
  // how the whole composition could be undone — `inspect(taskId)` in place of
  // `inspect(taskId, deadline)` — with this file still at 11 pass / 0 fail
  // (measured on T-0372, filed as T-0426).
  //
  // The line is not dead, and the reason is not hypothetical: both budgets are
  // injectable, and a `removeBudgetMs` BELOW `inspectBudgetMs` makes the ceiling
  // the tighter of the two. tests/close-loop-api.test.js already calls this
  // module that way — `removeBudgetMs: 50` against the shipped 14000ms inspect
  // budget — and its refusal arrives in 50ms rather than on the 10s backstop
  // precisely because this line is here. So the direction `removeWorktree`'s own
  // comment claims to hold "however either per-phase budget moves next" is one
  // the module is already used in, with nothing asserting it.
  //
  // Both halves of the `min` are exercised, because either can be dropped on its
  // own and each drop is a different fault:
  //
  //   ceiling the tighter   — dropping it lets the composed operation outlive the
  //                           ceiling that is its whole reason for existing;
  //   inspect's own tighter — dropping it lends inspect more time than it was
  //                           derived for, which is what a composition that
  //                           handed its ceiling straight down would do.
  //
  // No budget constant moves for either (T-0138): what is injected here is what
  // these parameters exist for. Nor is a stopwatch read — the subject is which
  // number the arithmetic produced, and that is the same on a busy machine as on
  // an idle one (T-0318), while a wall clock here would be one node start-up
  // plus a budget, which measures the box (T-0314).

  // The two, as a relation rather than as two numbers: all that matters is which
  // is strictly the smaller, and that the smaller is what ends the call.
  // TINY_BUDGET_MS is the smaller for the same reason it is above — the very
  // first git call is the one that never answers, so nothing has to finish
  // inside it — and the looser one is a multiple of it: far enough above to be
  // unmistakable in the message, and low enough that a run gone red costs a
  // second rather than the 10s backstop. Neither arrangement ever spends it,
  // since the tiny one is the ending in both.
  const LOOSER_BUDGET_MS = 20 * TINY_BUDGET_MS;

  // A removal that would otherwise go through, whose FIRST git call never
  // answers: nothing past phase 1 runs, so what comes back is the bound that
  // phase was given.
  const removalStuckInPhaseOne = (budgets) => {
    const { project } = fakeGitWithWorktree(
      { ...REMOVABLE, 'for-each-ref': HANGS, worktree: exits(0) },
      CLEAN
    );
    return createGitOps({ project, git: process.execPath, ...budgets }).removeWorktree(TASK);
  };

  it('the ceiling wins when the operation has less left than inspect would take', async () => {
    const result = await removalStuckInPhaseOne({
      inspectBudgetMs: LOOSER_BUDGET_MS,
      removeBudgetMs: TINY_BUDGET_MS,
    });

    assert.strictEqual(result.reason, 'timeout', JSON.stringify(result));
    assert.match(result.detail, /git for-each-ref did not answer in \d+ms/);
    // The bound the CODE chose, read out of `runGit`'s own message: the fixture
    // is a script that never answers and cannot produce a number (T-0182). An
    // inspect that kept its own budget here says LOOSER_BUDGET_MS, and the
    // composed operation then outlives the ceiling `removeWorktree` computed for
    // it — which is T-0316's subject, one level down.
    const bound = worstBoundIn(result.detail);
    assert.ok(
      bound <= TINY_BUDGET_MS,
      `the inspect phase was given ${bound}ms inside a ${TINY_BUDGET_MS}ms operation, out of ` +
        `an inspect budget of ${LOOSER_BUDGET_MS}ms: a phase that keeps its own budget when ` +
        `the composition has less left is how removeWorktree outlives its own ceiling`
    );
  });

  it('and inspect keeps its own when the operation leaves it more room than that', async () => {
    const result = await removalStuckInPhaseOne({
      inspectBudgetMs: TINY_BUDGET_MS,
      removeBudgetMs: LOOSER_BUDGET_MS,
    });

    assert.strictEqual(result.reason, 'timeout', JSON.stringify(result));
    assert.match(result.detail, /git for-each-ref did not answer in \d+ms/);
    // The direction the shipped constants are in, and the half of the `min` the
    // test above cannot see: a composition handing its ceiling straight down
    // would give inspect LOOSER_BUDGET_MS here — more than the budget it was
    // derived for, lent to it by a caller. No caller may do that, and that is
    // the second thing this one line says.
    const bound = worstBoundIn(result.detail);
    assert.ok(
      bound <= TINY_BUDGET_MS,
      `inspect was given ${bound}ms of its own ${TINY_BUDGET_MS}ms budget inside a ` +
        `${LOOSER_BUDGET_MS}ms operation: a composition that lends its inspect phase more ` +
        `time than the phase was measured for bounds the pair by loosening one of them`
    );
  });
});

describe('the composed operation gives up before its client does (T-0316)', () => {
  // The relation, not the numbers — the same guard T-0312 wrote one level down,
  // and the reason this card could be found at all: what must never come back is
  // two budgets adding up past what a client waits.
  it('the whole of removeWorktree is bounded under the fetch budget of a request', () => {
    assert.ok(
      REMOVE_WORKTREE_BUDGET_MS < DEFAULT_FETCH_TIMEOUT_MS,
      `the board answers in ${REMOVE_WORKTREE_BUDGET_MS}ms and its client waits ` +
        `${DEFAULT_FETCH_TIMEOUT_MS}ms: this endpoint's refusal is the one naming which ` +
        `rule stopped the removal, and a client that has given up never reads it`
    );
  });

  it('and the two phases can no longer add up past that ceiling', () => {
    assert.ok(
      REMOVE_WORKTREE_BUDGET_MS < INSPECT_BUDGET_MS + GIT_TIMEOUT_MS,
      `a ceiling of ${REMOVE_WORKTREE_BUDGET_MS}ms over phases free to spend ` +
        `${INSPECT_BUDGET_MS}ms and ${GIT_TIMEOUT_MS}ms bounds nothing: that sum is the ` +
        `24s this card was filed for, and a ceiling at or above it composes nothing`
    );
  });

  it('while leaving inspect the whole budget it was derived for', () => {
    assert.ok(
      REMOVE_WORKTREE_BUDGET_MS > INSPECT_BUDGET_MS,
      `${REMOVE_WORKTREE_BUDGET_MS}ms for both phases would cut inspect short of the ` +
        `${INSPECT_BUDGET_MS}ms it was measured for, refusing healthy work here to bound ` +
        `a pair — which is the one fix this card ruled out`
    );
  });
});
