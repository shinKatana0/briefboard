'use strict';

// T-0389: the three answers git can give about a task's branch, and which of
// them lets a human's verdict be recorded.
//
// The rule under test is server/closing.js — the one server/server.js applies
// before it writes `done`. It is asserted here rather than through the endpoint
// because a `timeout` staged against a real board costs the real
// INSPECT_BUDGET_MS: 14 s of the 20 s a client in this suite waits, which is a
// test that spends the budget it is about (T-0311) and is flaky under the load
// four concurrent suites make. tests/close-loop-api.test.js covers the wiring
// against a real repository, for every state a real repository can reach.
//
// Every state below comes out of a real `inspect()` rather than being written by
// hand: the `git` here is node itself, so a file named `for-each-ref` in the
// directory git would have run in IS this fixture's `git for-each-ref` — the
// trick tests/git-budget.test.js introduced. A state hand-written to match what
// `inspect()` is believed to return would assert this file's belief and not the
// module's behaviour (T-0182). The one exception is marked where it stands: a
// git failure no version of server/git.js can produce today.
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createGitOps } = require('../server/git.js');
const { mergeCheck } = require('../server/closing.js');
const { tempDir } = require('./helpers/tmp.js');
// The measured, already-established bound for "how long a spawned process may
// take under a loaded machine" (tests/helpers/wait.js, T-0177): 30s, a little
// over twice the worst case measured there (15.7s under four concurrent
// suites). Used below as `stateOf()`'s per-call backstop (T-0501) in place of
// the shipped GIT_TIMEOUT_MS, which is sized for a real git subprocess and not
// for what these fixtures actually spawn: a real node start-up each call.
const { SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');

const TASK = 'T-0014';
const BRANCH = `task/${TASK}`;

// Never answers and never exits: the git call the board is waiting on when an
// index lock or a credential helper has stopped it.
const HANGS = 'setInterval(() => {}, 1000);\n';
const answers = (line) => `console.log(${JSON.stringify(line)});\n`;
const exits = (code) => `process.exit(${code});\n`;

// As short as a deadline can be: the first git call is the one that never
// answers, so nothing has to finish inside it.
const TINY_BUDGET_MS = 50;

// What every test here whose subject is NOT a deadline gives `inspect()`: no
// operation ceiling at all (T-0429).
//
// The shipped INSPECT_BUDGET_MS used to stand here by default, and it is a
// constant derived for git calls against a real repository — ~40ms, 4.75s at the
// p99 of four concurrent suites (server/git.js). What these fixtures spend is
// node START-UPS. Standing one population's operation under the other
// population's constant is the defect T-0372 was filed for.
//
// How far it is from biting HERE was measured on 2026-08-27 (Windows 11, node
// v24.18.0, 24 cores), and the honest answer has two halves. Driving `inspect`
// directly from a process that was itself spawning 24 concurrent start-ups, the
// two-call fixtures went red with `git rev-parse did not answer in 1ms` —
// inspect's 14000ms with the whole of it already spent by phase 1, nothing wrong
// in the code. Running this FILE, which is the arrangement the suite uses, no
// red was reproduced on the pre-change version at any external load tried,
// including a full sibling suite on the machine. So the shape is real and latent
// here rather than something this file was observed to suffer from; what it
// costs to remove is one argument, so it is removed rather than tracked.
//
// It is `Infinity` rather than a multiple of GIT_TIMEOUT_MS, and the difference
// is the whole point. A multiple is what tests/git-budget.test.js derives, from
// the argument that `remaining()` caps every call at GIT_TIMEOUT_MS so a ceiling
// above the sum of the backstops can never be what ends a call. That argument
// assumes a call BOUNDED at 10000ms also ELAPSES in 10000ms, and it does not:
// the bound is a `setTimeout`, and a starved event loop fires it late. Measured
// in the same run, one such call returned ok=true, timedOut=false after
// 13672ms — and at a 20000ms ceiling phase 2 was then handed 384ms and timed out.
// A multiple raises the load a ceiling needs before it bites; only the absence
// of a ceiling removes it. `remaining(Infinity)` is `GIT_TIMEOUT_MS` for every
// call whatever earlier phases spent, so there is no arithmetic left to violate.
//
// No budget constant moves for this (T-0138): GIT_TIMEOUT_MS, INSPECT_BUDGET_MS
// and REMOVE_WORKTREE_BUDGET_MS are what they were, and what they have to be is
// asserted where it belongs, in tests/git-budget.test.js.
const NO_DEADLINE = Infinity;

/** A project directory whose `git <verb>` is the node script named `<verb>`. */
function fakeGit(verbs) {
  const project = tempDir('briefboard-merge-check-');
  for (const [verb, body] of Object.entries(verbs)) {
    fs.writeFileSync(path.join(project, verb), body);
  }
  return project;
}

/**
 * The state a real `inspect()` reaches over that fixture.
 *
 * `callTimeoutMs: SPAWN_WAIT_BUDGET_MS` is the T-0501 half of this file's own
 * argument above: with no operation ceiling, GIT_TIMEOUT_MS is the one bound
 * left, and it is sized for a real git subprocess rather than for what this
 * fixture spawns each call, a real node start-up. `options` can still override
 * it (or the ceiling) for the handful of callers below that mean to reach a
 * deadline on purpose.
 */
const stateOf = (verbs, options = {}) =>
  createGitOps({
    project: fakeGit(verbs),
    git: process.execPath,
    inspectBudgetMs: NO_DEADLINE,
    callTimeoutMs: SPAWN_WAIT_BUDGET_MS,
    ...options,
  }).inspect(TASK);

/**
 * The same state, for a fixture whose git is meant to ANSWER, with the one
 * ending that belongs to this MACHINE ruled out before anything is read off it.
 *
 * Removing the operation ceiling leaves exactly one bound that can still end a
 * call here: `callTimeoutMs` above, `SPAWN_WAIT_BUDGET_MS` for every caller that
 * does not override it (T-0501). That one is not this file's to move — it is
 * reused from tests/helpers/wait.js, not invented — and a machine on which a
 * node start-up costs even that long is worth being told about — but it must
 * not arrive as a mismatch on `merged` or on `mergeCheck`'s answer, which reads
 * as server/closing.js being wrong when what happened is that the machine was
 * busy. It is the likeliest red these tests will ever show: driving `inspect`
 * under 24 concurrent start-ups on 24 cores, the backstop was the ending in 3
 * rounds of 4 (measured against the shipped GIT_TIMEOUT_MS, before this card) —
 * and it was the ending whatever the operation ceiling was, `Infinity`
 * included, which is precisely why it is reported rather than budgeted away.
 *
 * `options` exists only so the check itself can be tested without waiting the
 * real backstop; the six callers below pass nothing, and for them the bound
 * named in `detail` is always `SPAWN_WAIT_BUDGET_MS`.
 */
async function answeredState(verbs, options) {
  const state = await stateOf(verbs, options);
  assert.notStrictEqual(
    state.git,
    'timeout',
    `no git call in this fixture came back inside its bound, so nothing this test asserts was ` +
      `measured: these fixtures are node start-ups, and a start-up that outlives its bound is ` +
      `this machine rather than server/closing.js. Which call it was, and the bound it was ` +
      `given: ${state.detail || '(none reported)'}`
  );
  return state;
}

const HEAD_IS_MAIN = { 'rev-parse': answers('main') };

describe('git said yes, and the card is accepted on it (T-0389)', () => {
  it('a branch HEAD contains is the one answer that reports a verified merge', async () => {
    const state = await answeredState({
      'for-each-ref': answers(BRANCH),
      ...HEAD_IS_MAIN,
      'merge-base': exits(0),
    });
    assert.strictEqual(state.merged, true, JSON.stringify(state));
    assert.deepStrictEqual(mergeCheck(state), { accept: true, check: 'merged' });
  });
});

describe('git said no, and the card is refused on it (T-0389)', () => {
  it('a branch HEAD does not contain refuses as `not-merged`, as it always did', async () => {
    const state = await answeredState({
      'for-each-ref': answers(BRANCH),
      ...HEAD_IS_MAIN,
      'merge-base': exits(1),
    });
    assert.strictEqual(state.merged, false, JSON.stringify(state));
    assert.deepStrictEqual(mergeCheck(state), { accept: false, reason: 'not-merged', detail: '' });
  });
});

// The half of the split that is not "refuse everything": git answered, and the
// answer is that there is nothing about this task to check. Both of these
// accepted before this card and go on accepting — what is new is that the answer
// no longer calls either of them a verified merge.
describe('git answered and there was nothing to check (T-0389)', () => {
  it('a task nobody branched for is accepted, and not as a merge', async () => {
    const state = await answeredState({ 'for-each-ref': answers('') });
    // `branch: null` on its own is what a git that could not be asked reports
    // too, so it is read only once `answeredState` has ruled that out: git ran,
    // and named no branch.
    assert.strictEqual(state.git, 'ok', JSON.stringify(state));
    assert.strictEqual(state.branch, null, JSON.stringify(state));
    assert.deepStrictEqual(mergeCheck(state), { accept: true, check: 'no-branch' });
  });

  it('two branches for one task is the board\'s own doubt: accepted, and named', async () => {
    const state = await answeredState({ 'for-each-ref': answers(`${BRANCH}\n${BRANCH}-v2`) });
    assert.strictEqual(state.git, 'ok', JSON.stringify(state));
    assert.strictEqual(state.branch, null, JSON.stringify(state));
    assert.deepStrictEqual(state.branches, [BRANCH, `${BRANCH}-v2`]);
    assert.deepStrictEqual(mergeCheck(state), { accept: true, check: 'ambiguous-branch' });
  });
});

// The branch this card is about: `inspect()` reports `branch: null, merged: null`
// for all of these, which is exactly what a task nobody branched for reports —
// so the old gate `state.branch && state.merged === false` could not be reached
// and every one of them was accepted as if a merge had been verified.
describe('git could not be asked at all (T-0389)', () => {
  it('no git on this machine accepts, and says the acceptance carries no merge check', async () => {
    const state = await createGitOps({
      project: tempDir('briefboard-merge-check-'),
      git: 'briefboard-no-such-git-xyz',
    }).inspect(TASK);
    assert.strictEqual(state.git, 'no-git', JSON.stringify(state));
    // A briefboard project with no git is legitimate, and `done` has to stay
    // reachable there: refusing would make the board unusable for it.
    assert.deepStrictEqual(mergeCheck(state), { accept: true, check: 'no-git' });
  });

  it('a project that is not a git working tree accepts the same way', async () => {
    const state = await answeredState({ 'for-each-ref': exits(128) });
    assert.strictEqual(state.git, 'not-a-repo', JSON.stringify(state));
    assert.deepStrictEqual(mergeCheck(state), { accept: true, check: 'not-a-repo' });
  });

  it('a git call that never came back refuses, and NOT as `not-merged`', async () => {
    const state = await stateOf({ 'for-each-ref': HANGS }, { inspectBudgetMs: TINY_BUDGET_MS });
    assert.strictEqual(state.git, 'timeout', JSON.stringify(state));

    const check = mergeCheck(state);
    assert.strictEqual(check.accept, false, 'a check that did not happen is not a check that passed');
    // The two must be told apart by a caller that reads only `reason`: sent
    // `not-merged`, it would go looking for a branch to merge, and there is no
    // branch — nobody managed to ask (PROTOCOL §3.6).
    assert.strictEqual(check.reason, 'timeout');
    assert.notStrictEqual(check.reason, 'not-merged');
    // And the refusal carries which git call is outstanding, which is the only
    // thing that says what to fix. The fixture cannot write this text: it comes
    // from runGit's own killer (T-0182).
    assert.match(check.detail, /git for-each-ref did not answer in \d+ms/);
  });

  it('a merge question git left unanswered refuses too, and it is not a timeout', async () => {
    // The branch is there and `merge-base --is-ancestor` fails with something
    // other than "HEAD does not contain it" — an unborn HEAD does exactly this
    // against a real git (tests/close-loop-api.test.js stages one). `merged`
    // stays null, so the old gate accepted it as verified.
    const state = await answeredState({
      'for-each-ref': answers(BRANCH),
      ...HEAD_IS_MAIN,
      'merge-base': exits(128),
    });
    assert.strictEqual(state.git, 'ok', JSON.stringify(state));
    assert.strictEqual(state.branch, BRANCH);
    assert.strictEqual(state.merged, null, 'git answered, and said nothing about the merge');

    const check = mergeCheck(state);
    assert.strictEqual(check.accept, false);
    assert.strictEqual(check.reason, 'check-failed');
    assert.notStrictEqual(check.reason, 'not-merged');
  });

  // The guard the five tests above lean on, fired on purpose (T-0130). Without
  // this, a later edit could stop it catching anything — `state.git` renamed,
  // the spelling of `timeout` changed — and every test here would go back to
  // reporting a busy machine as a fault in server/closing.js, silently.
  //
  // It reaches the ending on a budget of its own rather than on the real
  // backstop, because the honest version of this test waits GIT_TIMEOUT_MS for
  // a node process to be killed, which is a test that spends the thing it is
  // about (T-0311). That was run once as a probe and did reject, after 10165ms,
  // on `git for-each-ref did not answer in 10000ms`; what runs here is the same
  // path reached in 50ms.
  it('the machine check fires, and names the machine rather than the module', async () => {
    await assert.rejects(
      () => answeredState({ 'for-each-ref': HANGS }, { inspectBudgetMs: TINY_BUDGET_MS }),
      (e) => {
        assert.match(e.message, /this machine rather than server\/closing\.js/);
        // The fixture is a script that never answers and cannot write this
        // text: it comes from runGit's own killer (T-0182).
        assert.match(e.message, /git for-each-ref did not answer in \d+ms/);
        return true;
      }
    );
  });

  it('a git failure this module has never heard of refuses under its own name', () => {
    // The one hand-written state in this file, and it is hand-written because no
    // version of server/git.js produces it: it is the answer of a git.js that has
    // learned a fourth way to fail. Fail-closed means the DEFAULT is a refusal,
    // so a new failure is refused by a server nobody has updated yet — the list
    // that is enumerated is the one of the two answers that accept.
    const check = mergeCheck({ git: 'gone-strange', branch: null, merged: null, detail: 'what git said' });
    assert.deepStrictEqual(check, { accept: false, reason: 'gone-strange', detail: 'what git said' });
  });
});
