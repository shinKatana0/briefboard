'use strict';

/**
 * What the merge check concluded, and whether a verdict may be recorded on it
 * (T-0389).
 *
 * `inspect()` in server/git.js answers three different things and the accept
 * endpoint used to read two of them: `state.branch && state.merged === false`
 * refused, and everything else accepted. A git that could not be asked at all —
 * no git on the machine, a project that is not a working tree, a call that never
 * came back — comes back as `branch: null, merged: null`, so it fell straight
 * through that gate and `done` was written with an answer indistinguishable from
 * a verified acceptance. `done` is terminal and there is no undo.
 *
 * The split below is the one `removeWorktree()` already makes for the other
 * terminal act, with one difference: a project with no git is not a doubt, it is
 * an answer. `no-git` and `not-a-repo` are stable facts about the project — a
 * briefboard project without git is legitimate and `done` must stay reachable
 * there — while a failure of the check itself may read differently a second
 * later, and a terminal write does not take that chance.
 *
 * It lives in a module of its own because the endpoint cannot be required:
 * server/server.js starts listening as it loads, so every assertion about it
 * costs a spawned board and a staged project, and the `timeout` branch staged
 * that way would spend the real INSPECT_BUDGET_MS — 14 s of the 20 s a client
 * here waits (tests/helpers/bounded.js), which is a test that spends the budget
 * it is about (T-0311) and is flaky under the load the suite makes for itself.
 * Here the same rule is one call, against a state a real `inspect()` produced.
 */

// The git answers that are facts about the project rather than failures of the
// check. Neither will read differently in a second's time, and refusing on them
// would make the board unusable for a project that has no git at all.
const NO_MERGE_CHECK = ['no-git', 'not-a-repo'];

/**
 * `{ accept: true, check }` — the acceptance may be recorded, and `check` says
 * what the merge check concluded; `merged` is the only value of it that means a
 * branch was verified.
 *
 * `{ accept: false, reason, detail }` — the class of the refusal, in the
 * vocabulary of PROTOCOL §3.6. Never a second spelling of `not-merged`: a merge
 * check that did not happen must not be reported as one that failed, because a
 * caller reading only `reason` would then go looking for a branch to merge.
 */
function mergeCheck(state) {
  const detail = state.detail || '';
  if (state.git !== 'ok') {
    return NO_MERGE_CHECK.includes(state.git)
      ? { accept: true, check: state.git }
      : { accept: false, reason: state.git, detail };
  }
  if (!state.branch) {
    // Both of these are the board's own doubt and not the human's: a task nobody
    // branched for has nothing to check, and two branches matching one task is an
    // ambiguity the board created. Refusing a verdict over either would be worse
    // than recording it (T-0148) — but which of them it was still goes into the
    // answer, because neither is a verified merge.
    return {
      accept: true,
      check: (state.branches || []).length > 1 ? 'ambiguous-branch' : 'no-branch',
    };
  }
  if (state.merged === true) return { accept: true, check: 'merged' };
  if (state.merged === false) return { accept: false, reason: 'not-merged', detail };
  // git answered, the branch is there, and the merge question got no answer:
  // `merge-base --is-ancestor` failed with something other than "HEAD does not
  // contain it" — an unborn HEAD does this. It is a failure of the check, so it
  // refuses like one, and it is not `timeout`: nothing timed out.
  return { accept: false, reason: 'check-failed', detail };
}

module.exports = { mergeCheck, NO_MERGE_CHECK };
