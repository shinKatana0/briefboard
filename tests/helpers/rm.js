'use strict';

// Removing a directory the suite created, once the operating system lets go of
// it (T-0195, T-0197).
//
// Both cards were one-off EPERM failures in TEARDOWN — never in the subject of a
// test — on a directory a session had run in. What follows was measured here on
// 2026-08-16 (Windows 11, node v24.18.0), not assumed.
//
// WHO HOLDS IT. A live process whose CWD is the directory: `rm` then fails with
// EPERM on the directory itself. An open file handle INSIDE it holds nothing —
// libuv opens with share-delete, so the file goes to pending-delete and the
// directory still goes. The holder of a session's project directory is therefore
// the session's own process, through its cwd, and never the log it writes.
//
// AND ONE HOLDER THAT IS NOT OURS (T-0410, remeasured here 2026-08-27, same
// machine). "An open file handle inside it holds nothing" is true of handles
// LIBUV opened, which is every handle this project has. A reader that is not
// node — a scanner following a new file — opens without FILE_SHARE_DELETE, and
// then the file cannot go, so the directory cannot either: the removal fails
// EPERM naming the DIRECTORY, indistinguishable from the cwd case above. Probed
// on home/boards/1.json, `fs.rmSync(boards, {recursive:true, force:true})`:
//   node fd open on the file inside                    REMOVED
//   another node process with an fd open on it         REMOVED
//   fs.opendirSync / fs.watch on the directory         REMOVED
//   a live process whose cwd is the PARENT             REMOVED
//   a live process whose cwd IS the directory          EPERM on the directory
//   a non-libuv reader of the file, share=read only    EPERM on the directory
// So a removal failing this way says nothing about a handle leaked by us, and
// the two rows that reproduce it are the two this project never does.
//
// FOR HOW LONG. The cwd outlives the process. Timing kill-then-remove cycles,
// with the clock started the moment `process.kill(pid, 0)` first answers ESRCH:
//   idle:                    n=60, held in 60 of 60, p50 16 ms, p95 28 ms, max 39 ms
//   four concurrent suites:  n=22, held in 21 of 22, p50  1 ms, p95 206 ms, max 1.0 s
// So "the process is gone" is never the moment the directory can be removed, and
// a teardown that removes it then is racing the OS every single time. The race is
// merely usually won.
//
// WHY THE OLD GUARD LOST IT. It was not a guard. `fs.rmSync(dir, { recursive:
// true, force: true, maxRetries: 20, retryDelay: 100 })` reads as two seconds of
// waiting; measured, it throws EPERM after 1 ms and spends none of it — the same
// for a child file locked without share-delete, and the same as the call with no
// options at all. A window of tens of milliseconds was lost because nothing was
// waiting out any part of it. T-0200 carries that measurement to the call sites
// that still believe in the option.
//
// Hence: the retrying is done here, where it is real, and what is waited for is
// what is actually needed — that the directory is gone — rather than a process
// dying or a log closing, neither of which implies it.

const fs = require('node:fs');

// Raised while something still holds the directory or an entry in it, and all
// transient on the way out of a process. ENOTEMPTY is what a fixture still
// writing inside the tree produces — that is how this file's own after() died in
// one of the runs T-0182 was filed on. ENOENT is absent because force:true
// already counts "already gone" as success.
const TRANSIENT_RM_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

// WHAT THIS BUDGET REALLY BOUNDS — remeasured 2026-08-17 (T-0238), and it is not
// the lag above.
//
// The 10 s here was ten times the 1.0 s worst case of the cwd lag. Four
// concurrent full suites of the grown suite then failed four teardowns a run on
// it, so every removeTree call was instrumented — its elapsed time, its first
// errno, and, at the moment of that first EPERM, whether a session process the
// product had started INSIDE that very directory was still alive. Windows 11,
// node v24.18.0, 24 cores, four concurrent full suites, 95 blocked removals:
//
//   a session process of that directory still ALIVE at the first EPERM
//                            n=32 of 44 probed, p50 13.3 s, p95 20.7 s, max 21.1 s
//   all of them already gone — the pure cwd lag measured above
//                            n=12 of 44,        p50 1.5 s,  p95 2.4 s,  max 2.4 s
//
// So the case that dominates is not a directory waiting on the operating system
// but a process tree still being killed, and against it 10 s was under the p50:
// it never had a chance. The pure lag, meanwhile, has grown 1.0 s → 2.4 s on the
// same machine, which alone would not have justified moving anything.
//
// WHY A PROCESS IS STILL ALIVE THERE, given that the teardowns await
// `runner.shutdown()` first: because that promise is bounded at
// SHUTDOWN_RELEASE_MS = 5 s on purpose (server/sessions.js) and stops waiting for
// a tree that has not finished dying — under this load a `taskkill /t /f` and its
// reaping do not fit in 5 s. The board is behaving as designed; the teardown is
// simply removing while the kill is still in flight.
//
// WHY THE WAIT IS STILL FOR THE DIRECTORY and not for those processes, which is
// the other fix T-0238 offered: the cwd outlives the process (the measurement at
// the top of this file), so "the process is gone" would be a wait that ends too
// early and would have to be followed by this one anyway. Waiting for what is
// actually needed costs no more and cannot be short.
//
// 45 s is a little over twice the 21.1 s worst case, and still leaves 75 s of the
// 120 s per-test backstop (tools/test-run.mjs) — a directory genuinely held by
// something that will never let go still fails the teardown with the message
// below rather than eating the run's timeout and reporting a hang. Nothing stops
// being noticed that was noticed at 10 s: the same failure, later.
// Raise it only against a fresh measurement.
const RM_BUDGET_MS = 45000;
const RM_POLL_MS = 25;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const rmOnce = (dir) => fs.rmSync(dir, { recursive: true, force: true });

/**
 * Removes `dir` and everything under it, waiting out the transient codes above
 * and no others. Bounded: a directory that will not go throws once the budget is
 * spent, so a teardown can fail but can never hang.
 *
 * `rm` is injectable because the failure this waits out only happens on Windows,
 * and the retrying has to be testable where it does not (tests/rm-helper.test.js).
 */
async function removeTree(dir, { budgetMs = RM_BUDGET_MS, rm = rmOnce } = {}) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      rm(dir);
      return;
    } catch (e) {
      if (!TRANSIENT_RM_CODES.has(e.code)) throw e;
      if (Date.now() >= deadline) {
        throw new Error(
          `${dir} was still held ${budgetMs}ms after the test ended (${e.code}): ` +
            'something the test started is still running in it',
          { cause: e }
        );
      }
      await sleep(RM_POLL_MS);
    }
  }
}

/**
 * Removes `dir` if the operating system lets it go now, and REPORTS rather than
 * throws when it does not. For a hook that resets the ground between tests,
 * where a throw fails a test whose assertions all passed (T-0410).
 *
 * ONE ATTEMPT, and that is the difference from removeTree above. removeTree runs
 * at the end of a file, where the directory really has to be gone and where
 * there is time to wait a holder out; this one runs BETWEEN tests, where the
 * directory does not have to be gone at all — only empty enough for the next
 * test — and where waiting would put a holder's whole lifetime inside the run.
 *
 * WHY THIS DOES NOT FORGIVE A LEAK. The directory a hook like this gives up on
 * is still removed by removeTree at the end of the file, on its budget, and that
 * one still throws. So something genuinely holding a directory fails the file
 * exactly as before; what stops failing it is a holder that was gone a moment
 * later, which is the only kind this ever saw.
 *
 * The line on stderr is NOT that guard and must not be read as one — a green
 * file's stderr is not printed, so nobody sees it on the run where it happens.
 * It is there for the run where something else went wrong in the same file: the
 * runner prints a failing file's own stderr, and a removal that had already been
 * blocked is worth knowing about at that moment.
 */
function removeOrReport(dir, { rm = rmOnce, warn = (m) => process.stderr.write(`${m}\n`) } = {}) {
  try {
    rm(dir);
    return true;
  } catch (e) {
    warn(
      `cleanup: ${dir} could not be removed between tests (${e.code}); ` +
        'the end of this file has to remove it and will fail if it still cannot'
    );
    return false;
  }
}

module.exports = { removeTree, removeOrReport, RM_BUDGET_MS, RM_POLL_MS, TRANSIENT_RM_CODES };
