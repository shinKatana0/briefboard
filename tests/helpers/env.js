'use strict';

// The suite brings its own environment (T-0119). The board spawns a worker
// session with the environment inherited, so BRIEFBOARD_SESSION_CMD and the
// rest are set inside it — and ten tests that assert the shipped defaults
// ("sessions are off") failed there while the same tree was green outside. The
// worker reported a broken tree.
//
// Requiring this module removes every variable the product reads, so a test
// observes the defaults and nothing else. Requiring it FIRST is what makes that
// true: server/parser.js reads BRIEFBOARD_LOCK_TIMEOUT_MS once at load (T-0081),
// so a neutralisation that comes after that require has already lost.
//
// A test that needs a value sets it itself, after this. Child processes spawned
// from a test inherit the cleaned environment along with everything else.
//
// The deadlock guard is installed from here for the same reason (T-0356): it has
// to be in place before any fixture starts listening and before any child is
// spawned, and this is the one module every test file requires first. Nothing
// else about a test file changes — no rule to remember, no import to add, which
// is what makes the guard hold for files nobody thinks to check.
require('./sync-spawn.js');

const fs = require('node:fs');

const { tempDir } = require('./tmp.js');

const PRODUCT_ENV_VARS = [
  'AGENTBOARD_HOST',
  'AGENTBOARD_ROOT',
  'BRIEFBOARD_ALLOWED_HOSTS',
  'BRIEFBOARD_HOME',
  'BRIEFBOARD_INSIGHTS_ATTRIBUTION',
  'BRIEFBOARD_LOCK_TIMEOUT_MS',
  'BRIEFBOARD_MODEL_NAME',
  'BRIEFBOARD_MODEL_TIMEOUT_MS',
  'BRIEFBOARD_MODEL_URL',
  'BRIEFBOARD_NAME',
  'BRIEFBOARD_ORCHESTRATOR_CMD',
  'BRIEFBOARD_PROFILES',
  'BRIEFBOARD_REVIEW_CMD',
  'BRIEFBOARD_SESSION_CMD',
  'BRIEFBOARD_SESSION_MAX',
  'BRIEFBOARD_ORDINARY_SESSION_OUTPUT',
  'BRIEFBOARD_MANAGED_DISPOSABLE',
  'BRIEFBOARD_CLEANUP_PREVIEW_LABELS',
  'BRIEFBOARD_SETUP_CMD',
  'BRIEFBOARD_SETUP_UI',
  'BRIEFBOARD_SETUP_TIMEOUT_MS',
  'BRIEFBOARD_SILENCE_MS',
  'BRIEFBOARD_STARTUP_MS',
  'BRIEFBOARD_STORAGE_ALERTS',
  'BRIEFBOARD_STORAGE_ROOTS',
  'BRIEFBOARD_TEST_LOCK_MS',
  'BRIEFBOARD_TEST_LOCK_NOTICE_MS',
  'BRIEFBOARD_TEST_TIMEOUT_MS',
  'BRIEFBOARD_TMP_SWEEP_MS',
  'BRIEFBOARD_TOKENS_MODE',
  'BRIEFBOARD_TOKENS_RE',
  'BRIEFBOARD_WATCHDOG_MS',
  'BRIEFBOARD_WORKER_CMD',
  'HOST',
  'MAX_SSE_CLIENTS',
  'PORT',
];

for (const name of PRODUCT_ENV_VARS) delete process.env[name];

/**
 * The variables the suite neutralises by REDIRECTION rather than by deletion,
 * because their default is a place outside the repository (T-0375).
 *
 * BRIEFBOARD_HOME is briefboard's own directory, and unset it is
 * `~/.briefboard` — the real home of whoever is running the suite. Deleting the
 * variable would therefore not restore a harmless default: every board a test
 * starts would file its registry entry among that person's own boards, and a
 * test that kills a board hard (several do, on purpose) would leave the entry
 * there for good. So the variable is set, to a directory of this test file's
 * own, and the check in tests/hermetic-env.test.js that no product variable
 * survives applies to the deleted list rather than to this one.
 *
 * One directory per test FILE: node --test runs the files in parallel, and a
 * registry shared between them would make one file's sweep another file's
 * missing board. tempDir() writes it down so the run removes it again (T-0261);
 * the directory itself is created lazily by whatever writes into it, so a file
 * that starts no board leaves nothing at all.
 *
 * WHAT THIS DIRECTORY IS NOT, and why nothing here checks it (T-0374). Because
 * the entries in it are exactly the boards this file started, it looks like the
 * place to answer "did this file leave one running". It is not, and the reasons
 * are measured rather than argued (Windows 11, node v24.18.0, 2026-08-26):
 *
 *   - IT IS ALREADY GONE. tmp.js's root `after()` is registered above every hook
 *     a test file adds, so it removes this directory BEFORE the file's own
 *     `after()` stops its boards. Probed at three moments: present during a
 *     test, absent in the file's own `after()`, absent at process exit.
 *   - THE PROCESS NEVER REACHES EXIT ANYWAY. A board from helpers/board.js is an
 *     attached child with piped stdio, so a file that forgets to stop one cannot
 *     exit at all: a fixture that leaked one passed its test in 0.63 s and was
 *     still alive five minutes later under `--test-timeout=20000`, which bounds
 *     a running test and not a file that has finished its tests and is holding
 *     the event loop open. That shape is what tools/test-run.mjs's silence limit
 *     is for, and its `taskkill /t` reaches the board as a grandchild.
 *   - THE ONE FILE A CHECK HERE COULD SEE ALREADY GUARDS ITSELF.
 *     tests/board-detach.test.js is the only file that starts a DETACHED board —
 *     the only one that can exit with a board alive — and it stops each one in
 *     `afterEach`, from the repository root with `--all-projects`, failing the
 *     test if it had to kill it.
 *
 * Cost was not the objection: readAllBoardTraces() measured 46 us per file with
 * no entries and 1.07 ms with three, some 31 ms over the whole suite. A check
 * that cheap, permanently green, and blind in exactly the place the boards would
 * be would be read as proof that the suite cannot leak one.
 *
 * What DID leak — seven boards for over a day — was started by an agent by hand,
 * outside the suite and outside anything briefboard runs. Nothing in this file
 * can see such a process; agents/WORKER.md and ORCHESTRATOR.md §7 carry it.
 */
const REDIRECTED_ENV_VARS = { BRIEFBOARD_HOME: tempDir('briefboard-home-') };

for (const [name, value] of Object.entries(REDIRECTED_ENV_VARS)) process.env[name] = value;

// tmp.js removes the directory at the end of the file, and its `after()` was
// registered above every hook a test file adds — so it runs FIRST among them,
// while a board this file is about to stop may still be holding an entry there.
// Removing what is left again on the way out costs four lines and keeps the
// %TEMP% this repository measures its budgets in clean (T-0261).
process.on('exit', () => {
  for (const dir of Object.values(REDIRECTED_ENV_VARS)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* the process is on its way out; there is nobody left to tell */
    }
  }
});

module.exports = { PRODUCT_ENV_VARS, REDIRECTED_ENV_VARS };
