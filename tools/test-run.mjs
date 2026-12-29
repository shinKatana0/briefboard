// `npm test` and `npm run test:verbose`: runs the suite under a watchdog, fails
// a run that executed no tests (T-0250), then fails if the run left the working
// copy dirtier than it found it (T-0111). A test that writes into the repository
// instead of a temporary directory is a bug in the test, and one the run cannot
// clean up after itself: a killed process never reaches its restoring `finally`,
// and the next run then reads the polluted file as the "original".

import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { COUNT_MESSAGE, RUNNING_MESSAGE } from './test-count-reporter.mjs';

// An upper bound on a single test, so a wait nobody bounded ends the test
// instead of the run: without it the suite hung forever three times in ~30 runs
// (T-0124). `BRIEFBOARD_TEST_TIMEOUT_MS` overrides it, which is how the
// mechanism itself is tested.
//
// It governs two populations and used to be justified by one of them, which is
// what cost v0.7.0 its green tick (T-0335). A TEST: the slowest honest one
// measured in this suite is 17.5s, so this is some seven times it — the claim
// that stood here, "far above the slowest honest test here (16 s)", was stale
// even read that way. And a FILE: node's runner makes each file a test of its
// own and Node 22 applies this same number to it, so tests/task-cli.test.js at
// 4.1x the bound was cancelled on CI while node v24.18.0 here ran it to the end
// and exited 0.
//
// The file half is not something this machine can check on CI's behalf, and the
// table below says so rather than pretending. Measured 2026-08-24 (Windows 11,
// node v24.18.0, 24 cores): this suite costs 706.0s here against 169s on CI, a
// factor of 4.2, because it is spawnSync-bound and a Windows process spawn costs
// what a Linux one does not. No single value means the same thing on both
// machines.
const TEST_TIMEOUT_MS = process.env.BRIEFBOARD_TEST_TIMEOUT_MS || '120000';
const TIMEOUT_ARG = `--test-timeout=${TEST_TIMEOUT_MS}`;

// The limit above ends the hanging TEST and stops there. It does not end the RUN
// when the hang holds the event loop open — a live timer, a server still
// listening, which is exactly what T-0124's incident was: measured on Windows 11
// / node v24.18.0, the test was reported failed at the limit and the process then
// stayed alive with no summary and no exit code, still running after 30s
// (T-0245). So the run gets a bound of its own, here, outside it.
//
// Not Node's own --test-force-exit, which does the same job and cannot be used:
// on Windows it aborts any test file that leaves keep-alive sockets behind —
// `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c` —
// reproduced 5 runs of 5 on tests/response-helper.test.js and 3 of 3 on a
// three-`fetch` fixture written to check whether that file was special. It is
// not, and most of this suite talks to a board over HTTP. It also does not exist
// before Node 22 (node:21-bookworm, v21.7.3: "bad option", exit 9) while
// briefboard supports Node 21.
//
// The budget is silence, not total time: a whole-run budget would have to clear
// the slowest honest run (343s here quiet and 828s under four concurrent
// suites, measured 2026-08-23 at 2502 tests) and would still be a guess, while
// every finished test prints a mark.
//
// Three times the per-test limit. The reasoning that number was chosen by — a
// `before` hook and the first test under it, each bounded by the limit, so
// twice the limit is the theoretical worst and the budget must be above it —
// is arithmetically fine and describes the wrong thing, which T-0272 measured.
//
// What it describes wrongly is which run holds the budget. It is not a slow
// test: node:test reports a file's results from that file's own process, so a
// test that blocks its event loop cannot report, and neither can the tests
// before it in the same uninterrupted stretch — measured on three 2s tests,
// three `await`ed ones print their marks at 2.3s / 4.3s / 6.3s and three
// blocking ones print all four at 6.4s. A file whose tests drive the CLI with
// spawnSync therefore prints nothing for the length of a whole describe, with no
// test in it anywhere near the per-test limit. No per-test limit can bound that,
// and this budget is the only thing that does.
//
// What it costs, re-measured after T-0311 (`--timing-dir`, 2026-08-23, quiet,
// Windows 11 / node v24.18.0 / 24 cores, 2514 tests):
//
//   longest stretch with no mark printed   quiet 8.1s   loaded: not measured, see below
//
// 2.3% of the 360s budget, a margin of about 44x. T-0272 read 168.3s here and
// tests/task-cli.test.js owned it — `task.mjs list --json` alone was that whole
// stretch. T-0311 gave that file one `await` of a macrotask in a root
// `beforeEach`, its marks come out as they happen, and the pressure went with
// them: the ten longest stretches now sit within 7.0-8.1s of each other and no
// one file owns them.
//
// THE LOADED FIGURE HAS NOT BEEN RE-MEASURED SINCE T-0311, and the 249-260s the
// old round read under four concurrent suites is deliberately not carried here:
// it described the file T-0311 fixed, so quoting it would argue this budget from
// a pressure that no longer exists — which is the whole reason this block was
// rewritten (T-0315). The rig is four concurrent
// `node tools/test-run.mjs --timing-dir=<a directory outside the repository>`,
// documented in CONTRIBUTING.md; whoever next runs it fills the figure in.
//
// None of that is a reason to raise the number (T-0259, and what would stop
// being caught is in the message below). A 44x quiet margin says the suite is
// far from this budget today, not that the budget is idle: it is the only guard
// against a test that holds the event loop open past its own end, and no
// per-test limit can see one. What spends it is a file gaining synchronous
// tests, since an uninterrupted run of those is what a stretch is made of — so
// the answer to a stretch that has grown is the hook above, or a fresh
// measurement, and not this constant.
const SILENCE_LIMIT_MS = Number(process.env.BRIEFBOARD_SILENCE_MS || Number(TEST_TIMEOUT_MS) * 3);

// Silence begins when the run first speaks. Before that the run is not silent,
// it is starting — node booting, the runner finding the files, the first hook —
// and none of that is a cost this wrapper decides. Measured on Windows 11 /
// node v24.18.0 / 24 cores, spawn to first byte of a three-test fixture: 0.6s
// on an idle machine, 1.3-1.6s with it nearly quiet, and 6.5s to 29.1s over
// eight reads under four concurrent full suites. One budget over both spans is a
// budget on process start-up wearing the name of silence: at 2000ms it killed a
// healthy run before it had printed a line, in 2 of 4 concurrent suites, and
// what the kill relayed was a run that had reported nothing (T-0266).
const STARTUP_LIMIT_MS = Number(process.env.BRIEFBOARD_STARTUP_MS || Number(TEST_TIMEOUT_MS) * 3);

// What was still running when the trigger was pulled, longest first — and the
// first line is the answer, because anything healthy that started alongside it
// has since completed and left the set. The names come from the counting
// reporter over the same ipc channel as the count (see test-count-reporter.mjs
// for which node:test events carry a name in time to be of any use).
//
// Capped: a run of this suite has 24 files open at once, and a wall of them
// would bury the one line that matters. The cap is on what is PRINTED — the set
// itself is complete, and the count says how much of it was left out.
const RUNNING_SHOWN = 8;

// The runner dequeues each FILE as a test of its own, named by its path. That
// entry is what the per-file totals are measured from (see fileTotalLines),
// and in `runningLines` it is always older than anything inside it — so left in
// there it would take the first line, which is the one line that has to carry
// the answer.
//
// A file is named by the pattern the runner was given, so that name is its path
// spelled either absolutely or relatively to the cwd; both are the file.
const isFile = (e) =>
  e.nesting === 0 && (e.name === e.file || path.resolve(e.name) === path.resolve(e.file));

function runningLines(inFlight, at) {
  const all = [...inFlight.values()];
  // The file's own entry is kept only for a file with nothing else open, where
  // it is all there is to say: the file is in a `before` hook, in its own
  // top-level body, or finished holding the event loop open.
  const detailed = new Set(all.filter((e) => !isFile(e)).map((e) => e.file));
  const open = all
    .filter((entry) => !isFile(entry) || !detailed.has(entry.file))
    .sort((a, b) => a.since - b.since);
  if (open.length === 0) {
    return ['', 'Nothing was running when it was killed: every test that started had finished.'];
  }
  const name = (entry) => {
    const file = path.relative(process.cwd(), entry.file) || entry.file;
    // A file is dequeued as a test of its own, named by its path; printing that
    // path twice would say nothing.
    return isFile(entry) ? `${file} (the file itself)` : `${file} > ${entry.name}`;
  };
  const shown = open.slice(0, RUNNING_SHOWN);
  return [
    '',
    `Still running when it was killed (${open.length}), longest first:`,
    ...shown.map((entry) => `  ${((at - entry.since) / 1000).toFixed(1)}s  ${name(entry)}`),
    ...(open.length > shown.length ? [`  ... and ${open.length - shown.length} more, all younger`] : []),
    'The first line is where to look: the runner runs many files at once, and',
    'everything healthy that started alongside it has finished by now.',
  ];
}

const silenceKilled = (inFlight, at) => [
  '',
  `briefboard: the test run printed nothing for ${SILENCE_LIMIT_MS}ms and was killed.`,
  `Every test is bounded (${TIMEOUT_ARG}), so silence this long is not a slow test:`,
  'it is a test that hung while holding the event loop open. The run had already',
  'ended that test and could not leave (T-0124, T-0245).',
  ...runningLines(inFlight, at),
  'The report of the run dies with it. `npm run test:verbose` names every test as it',
  'finishes, so its last line before the silence is where to look.',
].join('\n');

// Two spans, two messages, because they are two different diagnoses. A run
// killed once it had spoken has a last line to look at, and now a list of what
// was open when it stopped speaking; a run killed before it ever spoke has
// neither, and pointing at one would send the reader looking for a test that
// never ran.
const STARTUP_KILLED = [
  '',
  `briefboard: the test run said nothing at all in the ${STARTUP_LIMIT_MS}ms it had to start, and was killed.`,
  'No test had reported yet, so there is no last line to look at: what spent the',
  'time was node starting, the runner finding the files, or the first hook.',
  'This budget bounds how fast this machine can get a process going and nothing',
  'the suite decides — BRIEFBOARD_STARTUP_MS is what moves it (T-0266).',
].join('\n');

// What each test FILE cost, printed on every run and never failing one.
//
// node's runner makes each file a test of its own, so `--test-timeout` bounds
// the file as well as the tests in it — but only where the runner applies it to
// that entry, which CI's Node 22 does and node v24.18.0 does not. That is where
// the bound is enforced and where it stays: on CI, by node. Reading that
// enforcement back out of a CI run is T-0336, not this file.
//
// This table's job is to make growth visible BEFORE CI kills it, and it cannot
// honestly do more, because A FILE'S WALL TIME IS NOT A PROPERTY OF THE FILE.
// Measured 2026-08-24 (Windows 11, node v24.18.0, 24 cores) on
// tests/task-cli.test.js: 27.9s run alone, over 130s with its eight sibling CLI
// files open beside it — same tests, same machine, same day. Splitting the file
// CI cancelled showed it from the other side: the work got 3.1x faster (651.5s
// to 212.7s) while the number of files over the bound went from one to eight,
// because the nine pieces now wait on each other. A gate that a correct fix
// makes worse is not a gate, so this one was built, measured and demoted to a
// report (T-0335).
//
// The totals come from the dequeue/complete pair the counting reporter already
// relays for every entry, the file's own included — the same event stream the
// silence watchdog reads, whatever node then decides to do about the file's own
// entry.
//
// This comment used to add "on every Node version", and T-0335's report said the
// same. Measured on node:21 (Linux, Docker, 2026-08-24): tests/test-run.test.js
// is 27 pass / 8 fail / 0 cancelled, and FIVE of those eight are this table's
// own cases. The claim was true of the design and false of the tree — which is
// why 22, not 21, is the suite's floor (T-0338).
// How many of the slowest files the table prints. Presentational, like
// RUNNING_SHOWN above: every file is measured, only the head is shown.
const FILES_SHOWN = 5;

const fileTotal = ({ file, ms }) =>
  `${String(Math.round((ms / Number(TEST_TIMEOUT_MS)) * 100)).padStart(4)}%  ${(ms / 1000).toFixed(1).padStart(7)}s  ${file}`;

function fileTotalLines(totals) {
  const all = [...totals.entries()]
    .map(([file, { ms }]) => ({ file: path.relative(process.cwd(), file) || file, ms }))
    .sort((a, b) => b.ms - a.ms);
  const spans = [...totals.values()];
  const span = Math.max(...spans.map((s) => s.to)) - Math.min(...spans.map((s) => s.from));
  const shown = all.slice(0, FILES_SHOWN);
  // Printed with the totals and not left to the reader, because without it the
  // first line reads as what a file costs. It is not: the baseline run measured
  // here held 5.10 files open at once on 24 cores, and every total above is a
  // wall time under that load.
  //
  // Over the SPAN the files occupied, not over the run's wall clock. The wall
  // clock carries node starting and two `git status` runs, which on a short run
  // is most of it: dividing by it reported 0.90 files open at once for a
  // two-file fixture where both files plainly ran, and a concurrency below one
  // for two is the same wrong-denominator arithmetic this whole table exists to
  // report on. tests/test-run.test.js pins it with two overlapping fixtures.
  const open = (all.reduce((sum, entry) => sum + entry.ms, 0) / span).toFixed(2);
  return {
    all,
    lines: [
      '',
      `Slowest test files, against the ${TEST_TIMEOUT_MS}ms node applies to a FILE on Node 22:`,
      ...shown.map((entry) => `  ${fileTotal(entry)}`),
      ...(all.length > shown.length
        ? [`  ... and ${all.length - shown.length} more, all faster`]
        : []),
      `  ${open} files open at once on average, so these are wall times under that`,
      '  load and not what a file costs alone (T-0335). CI enforces the bound; this',
      '  table only makes a file approaching it visible first.',
    ],
  };
}

// Measurement scaffolding: `--timing-dir=PATH` writes what the run cost into
// that directory, and does nothing at all without it. What it keeps is the
// run's silent stretches — the ten longest, each with what was running while
// nothing was printed — and how long every test took.
//
// This is how the two budgets above are re-derived rather than argued about.
// Both were set from a measurement (T-0177, T-0266) and the machine has moved
// since: on 2026-08-23 a QUIET run of this suite went 166.9s without printing a
// mark, against a budget of 360s whose own comment justifies it with "17.5s for
// the slowest test". A number nobody can re-measure goes stale in silence.
//
// A flag and not an environment variable, which is not a matter of taste:
// tests/hermetic-env.test.js collects every environment variable named in
// server/, tools/ and bin/ (prose included — it reads the bytes, so do not
// spell one in a comment) and requires it to be listed in
// tests/helpers/env.js — which DELETES it
// from every test process, so a variable declared there could never reach the
// suite's own half of the same measurement (tests/helpers/timing.js). The
// directory is handed down to the runner from here instead, spelled once.
const TIMING_FLAG = '--timing-dir=';
const timingArg = process.argv.slice(2).find((arg) => arg.startsWith(TIMING_FLAG));
const TIMING_DIR = timingArg ? timingArg.slice(TIMING_FLAG.length) : '';

const silence = (() => {
  const dir = TIMING_DIR;
  if (!dir) return { on: false, gap: () => {}, done: () => {}, write: () => {} };
  const worst = [];
  // The item that finished most recently. A gap is noticed only when output
  // arrives, i.e. just after something completed — so by then the thing that
  // spent the silence has usually left the in-flight set, and without this the
  // longest gaps would all be attributed to the enclosing suite.
  let lastDone = null;
  const tests = [];
  return {
    on: true,
    done(entry) {
      lastDone = { name: `${entry.file} > ${entry.name}`, at: Date.now() };
      tests.push({ file: entry.file, name: entry.name, ms: Date.now() - entry.since });
    },
    gap(ms, inFlight) {
      const startedAt = Date.now() - ms;
      worst.push({
        ms,
        finishedIt: lastDone && lastDone.at >= startedAt ? lastDone.name : null,
        running: [...inFlight.values()]
          .sort((a, b) => a.since - b.since)
          .slice(0, 4)
          .map((entry) => `${entry.file} > ${entry.name}`),
      });
      worst.sort((a, b) => b.ms - a.ms);
      worst.length = Math.min(worst.length, 10);
    },
    write(extra) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `run-${process.pid}.json`),
        JSON.stringify(
          { silenceBudgetMs: SILENCE_LIMIT_MS, worstSilenceMs: worst, ...extra, tests },
          null,
          1
        )
      );
    },
  };
})();

// ---------- one full suite at a time on this machine (T-0428) ----------
//
// Two runs on one machine do not merely take longer, they MANUFACTURE FAILURES
// indistinguishable from regressions. Measured over one day of waves
// (2026-08-26): a run cut off at a caller's ten-minute ceiling after 598762ms; a
// run that came back EXIT=127 with no summary; two tests/git-budget.test.js
// failures that were load; and, on T-0422, `fail 2` in tests/task-cli-summary
// and tests/worker-session-api — two files that branch does not touch — green on
// a re-run once the other suite had cleared. Every one of those cost somebody a
// re-run and a paragraph. The expensive case is the one that has not happened
// yet: a worker who has learnt to discount failures in files it did not touch is
// how a real regression gets waved through.
//
// The convention this replaces — "check `Get-Process node` for a test-run.mjs
// and wait" — is in every dispatch prompt and cannot work. It answers about the
// PAST: nothing in it stops a second run from starting a minute later, and
// nothing else did either.
//
// WHY NOT withFileLock (server/parser.js). That lock steals any holder older
// than LOCK_STALE_MS — ten seconds, a seventieth of a run here — so it would be
// stolen mid-run and both suites would proceed, which is today's behaviour with
// extra steps. Nor is the answer a lock kept fresh by a timer: that is the trap
// the T-0411 worker measured, since a process blocked in synchronous work
// cannot refresh anything, and this wrapper spends whole minutes that way.
//
// So liveness, not age, and in the shape server/trace.js already uses for
// boards: ONE FILE PER RUN, named for the pids that run is made of, and a reader
// judges an entry by asking the OS whether they are alive (T-0465 is why that is
// plural — see QUEUE_ENTRY_RE). Nobody ever deletes a LIVE run's file, so there
// is no steal and no race over one; a run killed hard leaves its file, and the
// next reader removes it. A crashed run cannot wedge the machine.
//
// Per-run files also make this a QUEUE and not a mutex. The entries carry the
// moment they were written, so runs start in the order they arrived — no run is
// starved by a stream of newer ones — and a waiter can say how many are ahead of
// it rather than only that it is blocked.
const QUEUE_DIR_NAME = 'test-runs';
// `<wrapper>.json` until the runner exists, `<wrapper>-<runner>.json` after
// (T-0465). Both pids are in the NAME, and that is not tidiness: an entry a
// reader has to OPEN costs what the machine's antivirus charges for the first
// read of a file another process wrote. Measured 2026-08-27 over 4000 leftovers
// (Windows 11, node v24.18.0), per entry: 0.02ms to ask the OS whether a pid is
// alive, 0.35ms to unlink, 0.11ms to read one this process had written — and
// 3.60ms to read one written by another process, which is what every leftover
// is. Opening each to find out whether a runner outlived its wrapper cost 14.4s
// of a 26.7s pass; taking it from the name costs nothing, and the file is opened
// only for the entries that stay.
const QUEUE_ENTRY_RE = /^(\d+)(?:-(\d+))?\.json$/;

// Briefboard's own directory, by the same rule server/trace.js resolves it with
// (BRIEFBOARD_HOME, else ~/.briefboard, else the temp directory for an account
// with no home). Spelled here rather than imported: this wrapper's only import
// is a constant from a sibling file, and pulling server/parser.js and
// server/sessions.js into it would mean a load-time fault anywhere in those two
// stops `npm test` from starting at all — while looking like the test runner.
// tests/test-run.test.js pins the two spellings against each other by requiring
// server/trace.js and comparing the directory this actually locks in.
//
// That the suite's own helpers redirect BRIEFBOARD_HOME per test FILE is what
// makes this safe to run under itself: a wrapper spawned by a test queues in
// that file's temporary directory, never in the queue the outer `npm test`
// holds, so the suite cannot deadlock on its own guard.
function briefboardHomeDir() {
  const configured = process.env.BRIEFBOARD_HOME;
  if (configured && configured.trim()) return path.resolve(configured.trim());
  const home = os.homedir();
  return path.join(home || os.tmpdir(), '.briefboard');
}

const QUEUE_DIR = path.join(briefboardHomeDir(), QUEUE_DIR_NAME);

// How long a waiter waits before it starts ANYWAY, and why it starts at all.
//
// Waiting for ever is not defensible: a holder this cannot see through — a
// process stopped at a debugger, a POSIX zombie whose parent never reaped it,
// both of which answer `kill(pid, 0)` as alive — would take the machine's test
// suite away with no way back that does not involve deleting files by hand. A
// run that starts late and says so is recoverable; a run that never starts is
// somebody's afternoon.
//
// 30 minutes is 2.2x the slowest full run ever measured on this machine (828s
// under four concurrent suites, 2026-08-23; 706.0s quiet, 2026-08-24), so it
// clears the run ahead and a whole second one before it gives up. A queue deeper
// than that here means something is wedged rather than busy.
//
// On CI it never applies: runs are one per machine, the queue is empty, and the
// wait is zero — nothing to go stale, nothing to configure, no red build for a
// lock. BRIEFBOARD_TEST_LOCK_MS moves it, and 0 means "do not wait at all",
// which is what the four-concurrent-runs measurement rig in CONTRIBUTING.md
// needs: that rig exists to measure the suite UNDER load, so the queue is the
// one thing it must not have.
const DEFAULT_WAIT_LIMIT_MS = 1800000;
// Anything unusable falls back to the default rather than throwing: a typo in an
// environment variable must not stop the suite from running. An EMPTY variable
// is unusable and not zero — Number('') is 0, and a variable exported without a
// value would otherwise turn the whole queue off without a word.
function msFromEnv(raw, fallback) {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : fallback;
}
const waitLimitMs = msFromEnv(process.env.BRIEFBOARD_TEST_LOCK_MS, DEFAULT_WAIT_LIMIT_MS);

// A silent wait is indistinguishable from a hang, which is the whole class
// T-0311's silence budget exists for — and this one is worse than most, because
// what it looks like is `npm test` printing nothing at all. So a waiting run
// keeps saying so. BRIEFBOARD_TEST_LOCK_NOTICE_MS is how the tests see a repeat
// without waiting a quarter of a minute for it.
const noticeEveryMs = msFromEnv(process.env.BRIEFBOARD_TEST_LOCK_NOTICE_MS, 15000);
const QUEUE_POLL_MS = 250;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secs = (ms) => (ms / 1000).toFixed(1);

// The same limit server/trace.js works under and for the same reason: a pid the
// OS has since handed to a stranger cannot be told from the original, because
// node cannot read another process's start time portably (T-0102). EPERM is a
// live process owned by somebody else, so it counts as alive.
//
// It does NOT go on to ask whether the pid is a zombie, which sessions.js does
// with a `ps` table: a `ps` per poll for the length of a run is a cost this
// wrapper has no reason to pay, and the one thing a zombie holder can do here is
// spend the wait limit above, loudly, instead of being skipped.
function isRunAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// ---------- the entry names the RUN, not the wrapper (T-0465) ----------
//
// The process that executes the suite is not this one: it is the `node --test`
// child spawned in runSuite(), with a process per test file under it. An entry
// that named only the wrapper answered a question nobody was asking — measured
// on 2026-08-27 in node:22-bookworm, with the real wrapper and a fixture that
// holds the run open:
//
//   wrapper 15 SIGKILLed; runner 23 alive 1s and 5s later, ppid now 1, its own
//   test-file child 29 still with it; entry 15.json still on disk; the next run
//   started AT ONCE, printed no wait and no `Starting ANYWAY`, executed its
//   test beside the orphan, and removed the entry on its way past.
//
// That is the two-suites-at-once state T-0428 exists to prevent, reached
// THROUGH the queue: the sweep was right that the wrapper was dead and the
// machine was not clear.
//
// WINDOWS DOES NOT HAVE IT, and the card's premise that it does is wrong.
// Measured the same day on Windows 11 / node v24.18.0, two instruments
// (process.kill(pid, 0) and Win32_Process) agreeing, with a control whose parent
// was itself spawned detached so no job object of this agent session could be
// the cause: a child spawned WITHOUT `detached` dies with its parent — beats
// stop within the kill — while a child spawned `detached: true` goes on beating.
// That is libuv's global job object, and the wrapper spawns the runner
// `detached: process.platform !== 'win32'` — so the very flag killTree needs on
// POSIX is what opts that platform out of the guarantee Windows gets free.
//
// So the fix is on the READING side, where it holds on both platforms: an entry
// names the runner as well as the wrapper, and a run is alive while EITHER
// process is. Nothing kills another run's orphan: a pid the OS has handed to a
// stranger cannot be told from the original (T-0102, isRunAlive above), killing
// on that reading is unrecoverable, and waiting on it costs the wait limit and
// says so — the same trade the queue already makes for a wedged holder.
const isEntryAlive = (pid, runner) =>
  pid === process.pid || isRunAlive(pid) || (runner > 0 && runner !== pid && isRunAlive(runner));

// Every run queued on this machine, oldest first, with the dead ones removed as
// they are found — and what that removing cost, which is NOT waiting for
// anybody and is reported apart from it (T-0435 read the elapsed of a wait that
// was 10.8s of this over 4000 leftovers).
//
// `startedAt` orders the queue and the pid breaks a tie, so two runs that joined
// in the same millisecond still agree on which of them is first — every reader
// sorts the same set by the same key.
//
// An entry that cannot be parsed is kept and sorted first. Its pids are in its
// name and they answered, so it is a real run — one joining right now, mid-write
// — and the safe reading of "I cannot tell when it started" is "before me".

// What the removing has cost this run so far, accumulated across every pass
// rather than returned, so that the one line which reports a wait can name it
// without every caller of readQueue having to carry it. Reported and not
// bounded: a budget here would leave entries behind for the next reader to
// probe again, which is the same work moved, while what misled T-0435 was
// calling it waiting.
const cleared = { entries: 0, ms: 0 };

function readQueue() {
  const startedAt = Date.now();
  let names;
  try {
    names = fs.readdirSync(QUEUE_DIR);
  } catch {
    return [];
  }
  const entries = [];
  // Judged in this pass and removed after it, because unlinking a file JUST
  // after opening it is what costs. Measured 2026-08-27 over 4000 entries
  // (Windows 11, node v24.18.0): unlink alone 0.557ms each, read alone 0.084ms,
  // the two interleaved 2.453ms — and the two batched into passes 0.528ms each,
  // which is unlink alone again.
  const over = [];
  for (const name of names) {
    const match = QUEUE_ENTRY_RE.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    const runner = Number(match[2]) || 0;
    const file = path.join(QUEUE_DIR, name);
    // Both pids came off the name, so a run that is over is judged and removed
    // without the file ever being opened (see QUEUE_ENTRY_RE for what that is
    // worth). What is inside is read only for the entries that stay, which is
    // the queue itself: one or two files, not the leftovers of a bad week.
    if (!isEntryAlive(pid, runner)) {
      over.push(file);
      continue;
    }
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* joining right now, or written by a briefboard that spells this differently */
    }
    entries.push({
      pid,
      startedAt: Number(data?.startedAt) || 0,
      cwd: typeof data?.cwd === 'string' ? data.cwd : '',
      runner,
      // The state this card is about: the wrapper is gone and the suite it
      // started is still executing. Nobody is watching that run, its output goes
      // into a pipe with no reader, and it is holding the machine all the same.
      orphaned: pid !== process.pid && !isRunAlive(pid) && runner > 0 && isRunAlive(runner),
    });
  }
  for (const file of over) {
    try {
      fs.unlinkSync(file);
      cleared.entries += 1;
    } catch {
      /* a file we cannot remove is one the next reader judges by its pid again */
    }
  }
  // The whole pass and not the unlink loop alone: a pass that finds nothing to
  // remove costs microseconds and is not counted at all, so what this adds up to
  // is the cost of the leftovers, which is the number the wait line owes its
  // reader.
  if (over.length) cleared.ms += Date.now() - startedAt;
  entries.sort((a, b) => a.startedAt - b.startedAt || a.pid - b.pid);
  return entries;
}

// The pid of the process actually executing the suite — 0 before it is spawned
// and again once it has closed, so that a wrapper killed between the two can
// never leave an entry pointing at a pid the OS may since have reused.
let runnerPid = 0;
// When this run joined the queue, kept so the entry can be rewritten without
// sending the run to the back of it.
let queuedAt = 0;

// This run's entry, named for whichever of its two processes exist right now.
const entryFile = (runner) =>
  path.join(QUEUE_DIR, runner ? `${process.pid}-${runner}.json` : `${process.pid}.json`);

// Written under a temporary name and renamed into place, so no reader ever sees
// half of it. A rename within one directory is atomic on both POSIX and NTFS —
// the same property atomicWrite() in server/parser.js is built on.
//
// The runner is deliberately NOT in the JSON: it is in the name, and one fact
// recorded twice is one fact that can disagree with itself.
function writeQueueEntry(startedAt) {
  const file = entryFile(runnerPid);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, startedAt, cwd: process.cwd() }));
  fs.renameSync(tmp, file);
  return file;
}

// Called the moment the runner is spawned, and again with 0 when it has closed.
// A rename and not a rewrite: within one directory it is atomic on both POSIX
// and NTFS, so a reader sees one name or the other and never both, never
// neither. The window between the spawn and this call is the one moment a hard
// kill could still leave an unnamed orphan; it is the length of one call,
// against the length of a run.
function noteRunner(pid) {
  const from = entryFile(runnerPid);
  runnerPid = pid;
  const to = entryFile(runnerPid);
  if (!queuedAt || from === to) return; // never joined the queue, or nothing changed
  try {
    fs.renameSync(from, to);
  } catch {
    // Somebody judged our entry dead and removed it, or the rename lost a race
    // with our own re-join. Writing it again under the right name keeps our
    // place: the original startedAt is what orders the queue.
    try {
      writeQueueEntry(queuedAt);
    } catch {
      /* read again on the next turn; the wrapper is alive and holds its own place */
    }
  }
}

// How a person ends a run this one is not going to end for them. On POSIX the
// runner leads a process group of its own, which is what makes the whole subtree
// reachable by one signal; on Windows `taskkill /t` is the same reach.
const endRunCommand = (pid) =>
  process.platform === 'win32' ? `taskkill /pid ${pid} /t /f` : `kill -9 -${pid}`;

// The state that used to be invisible by construction, said out loud (T-0465).
// Two lines and not five: it is printed again on every notice for as long as the
// wait lasts, and the wait is the whole length of somebody's suite.
const orphanLines = (first) =>
  '\n' +
  `  Its wrapper is gone and the suite it started is still running as pid ${first.runner}: a run\n` +
  '  stopped from outside stops the process you can see, not the one doing the work (T-0465).\n' +
  `  It has the machine until it ends by itself. To end it now: ${endRunCommand(first.runner)}`;

// The removing readQueue() did on the way here, which is not time spent waiting
// for anybody. Left unsaid, it is read as the wait — 4000 entries left by killed
// runs turned a limit of 0.0s into `gave up after 10.8s` (T-0435).
const clearedClause = () =>
  cleared.entries
    ? `\n  ${secs(cleared.ms)}s of that was removing ${cleared.entries} queue ` +
      `entr${cleared.entries === 1 ? 'y' : 'ies'} left by runs that are gone, not waiting (T-0465).`
    : '';

const holderLine = (first, ahead, waitedMs) =>
  `briefboard: waiting for the full test run already in flight on this machine — ` +
  `pid ${first.pid}, running ${secs(Date.now() - first.startedAt)}s` +
  `${first.cwd ? ` in ${first.cwd}` : ''}. ` +
  `${ahead} run${ahead === 1 ? '' : 's'} ahead of this one; ` +
  `waited ${secs(waitedMs)}s of at most ${secs(waitLimitMs)}s (T-0428).` +
  clearedClause() +
  (first.orphaned ? orphanLines(first) : '');

const GAVE_UP_LINES = [
  'Starting ANYWAY. Two suites at once is what this queue exists to prevent, so',
  'treat a failure in a file this branch does not touch as suspect and re-run it',
  'alone before reporting it. A holder that outlives this limit is wedged rather',
  'than busy — stopped at a debugger, or a zombie its parent never reaped — and',
  'never running the suite again would cost more than running it loudly.',
].join('\n');

/**
 * Takes this machine's turn to run the suite, and hands back a release. Waits
 * rather than refuses: refusing puts the decision back on the worker, which is
 * exactly where it already fails.
 */
async function takeMachineTurn() {
  const startedAt = Date.now();
  try {
    writeQueueEntry(startedAt);
  } catch (e) {
    // A queue that cannot be written is not a reason to refuse to test. It is,
    // though, a reason to say so: everything below is off, and the reader has to
    // know that the protection they are counting on is not there.
    console.error(
      `\nbriefboard: could not join the test-run queue in ${QUEUE_DIR} (${e.code || e.message}).\n` +
        'Running unqueued — nothing is stopping a second suite from starting alongside\n' +
        'this one, so a failure in a file this branch does not touch is suspect (T-0428).'
    );
    return { release: () => {}, waitedMs: 0, queued: false };
  }

  // Whatever the entry is called at the moment it is given back: the name
  // follows the runner, so it is not a path this can hold on to.
  const release = () => {
    try {
      fs.unlinkSync(entryFile(runnerPid));
    } catch {
      /* already gone, or the next reader will judge it by its pids */
    }
  };
  queuedAt = startedAt;
  // A hard kill runs no handler at all, and what covers it is liveness — of the
  // RUN, not of this process (isEntryAlive above). The comment that stood here
  // said "that is the case liveness covers" and stopped one process short: the
  // wrapper's death was covered, the runner's survival of it was not.
  //
  // These two are the endings a handler can still reach, and they end the RUN
  // and not merely its bookkeeping. Ctrl-C is the reason that matters: on POSIX
  // the console sends it to the foreground process group, and the runner is in a
  // group of its own — so a handler that gave the turn back and left would hand
  // the machine to the next run while this suite was still executing on it,
  // which is this card's state reached down the one path a handler does run.
  //
  // One loop for both signals, and T-0474 argued it rather than inheriting it.
  // What the wrapper owes does not depend on who sent the signal, because it has
  // nothing to drain: a suite killed half way through has no partial result
  // worth keeping, and the queue entry exists only to stop a second suite
  // starting. Both obligations are the same under either signal, and the cost of
  // splitting them the wrong way is not symmetric — a SIGTERM that kept the turn
  // wedges every later run on this machine for the whole wait limit, and one
  // that left the runner leaves a full suite executing with nobody watching it.
  // The supervisor's SIGTERM is if anything the case that needs the handler
  // most: `docker stop` signals pid 1 alone, and the runner is in a group of its
  // own, so nothing but killTree here reaches it.
  //
  // The order is the obligation: the run is ended FIRST and the turn handed back
  // after, never the other way round.
  process.on('exit', release);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (runnerPid) killTree(runnerPid);
      release();
      endBySignal(signal);
    });
  }

  let noticedAt = 0;
  let waited = false;
  for (;;) {
    const queue = readQueue();
    const mine = queue.findIndex((e) => e.pid === process.pid);
    // Our own entry judged dead and removed by somebody else — a pid this
    // machine reused, or a filesystem that lost it. Written again with the
    // ORIGINAL startedAt, which keeps our place instead of sending us to the
    // back of the queue.
    //
    // Deliberately not a retry that loops straight back: a re-join that keeps
    // failing would spin a core with nothing printed, which is a worse hang than
    // the one this whole block exists to prevent. It falls through to the same
    // wait as any other turn, and the limit below is what ends it.
    if (mine === -1) {
      try {
        writeQueueEntry(startedAt);
      } catch {
        /* read again on the next turn */
      }
    }
    const first = queue[0];
    // Nothing ahead of us, or nothing queued at all — the second being the case
    // where our own entry could not be written and no other run is here either,
    // and there is then nothing to wait for.
    if (mine === 0 || !first) {
      if (waited) {
        console.log(
          `briefboard: the machine is clear after ${secs(Date.now() - startedAt)}s of waiting — starting now.`
        );
      }
      return { release, waitedMs: Date.now() - startedAt, queued: true };
    }

    const ahead = mine === -1 ? queue.length : mine;
    const waitedMs = Date.now() - startedAt;
    if (waitedMs >= waitLimitMs) {
      console.error(
        `\nbriefboard: gave up after ${secs(waitedMs)}s waiting for pid ${first.pid}` +
          ` (limit ${secs(waitLimitMs)}s, BRIEFBOARD_TEST_LOCK_MS).` +
          clearedClause() +
          (first.orphaned ? orphanLines(first) : '') +
          `\n${GAVE_UP_LINES}`
      );
      return { release, waitedMs, queued: true };
    }
    if (!waited || Date.now() - noticedAt >= noticeEveryMs) {
      console.log(holderLine(first, ahead, waitedMs));
      noticedAt = Date.now();
    }
    waited = true;
    // An awaited timer and not Atomics.wait: a blocked event loop cannot flush a
    // console.log to a pipe on POSIX, and every line above would then arrive in
    // one burst at the end — which is the silent wait this is here to avoid.
    await sleep(QUEUE_POLL_MS);
  }
}

// ---------- the temporary directories of runs that were killed (T-0451) ----------
//
// tests/helpers/tmp.js removes what a test file made, in a root `after()` and
// again on process exit, and its header names the one case neither reaches: a
// process that is KILLED. Both watchdogs above kill the process TREE, and a run
// cut off at a caller's timeout takes its children the same way — so every
// temporary directory those children had open is left behind for good, and until
// this nothing ever removed one afterwards. Measured on this machine on
// 2026-08-27: 1944 `briefboard-*` directories in %TEMP%, 953 of them made in ONE
// day of three workers running suites, in the same %TEMP% this suite measures
// teardown and process-spawn latency in and moves its budgets on (T-0238,
// T-0258). T-0261 was filed when that population reached 118766; the mechanism
// behind those is fixed and this is what is left.
//
// BY LIVENESS, NEVER BY AGE — the rule the queue above already runs on, for the
// same reason: no age threshold can tell a directory a LIVE run is using from
// one a killed run abandoned, and the wrong guess deletes a running suite's
// fixtures while it works. tests/helpers/tmp.js puts the creating pid in the
// name; this asks the operating system whether that pid is still there.
//
// AND UNKNOWN IS NOT DEAD. A name with no pid in it was made before that change,
// or by something that is not this suite at all, and there is nothing to ask
// about it — so it is left alone and only counted, until a person types
// `--sweep-legacy` on the command line.
const TMP_PREFIX = 'briefboard-';
// The LAST `pid<digits>-` in the name is the one tmp.js appended, so the group
// before it is greedy: a prefix that happened to carry the same shape cannot
// shadow it. That prefix is OPTIONAL because `tempDir('briefboard-')` is a legal
// call, and with `.*-` required this could never see a pid in what it produces —
// a sweep that silently stops sweeping is the expensive kind of wrong here, and
// tests/test-run.test.js holds this pattern against the names the helper really
// writes for exactly that reason.
const TMP_PID_RE = /^briefboard-(?:.*-)?pid(\d+)-.+$/;

// One attempt per directory and no retrying, which is what separates this from
// tests/helpers/rm.js. That helper waits out a holder because a test file's own
// teardown has one chance and a failure there fails a green file; here a failure
// costs nothing — the pid is still dead on the next run, so the next sweep tries
// again. Waiting would also be waiting for nothing: the measurement in
// tests/helpers/rm.js is that `maxRetries`/`retryDelay` spend no time at all.
//
// `budgetMs` bounds the REMOVING and not the scan. A machine with a backlog of
// thousands must not turn the start of every run into a chore of unknown length
// — a wait nobody can tell from a hang is the T-0311 lesson — so what is left
// over goes to the next run, and the sweep says it stopped early.
function sweepTempDirs({ dir, legacy = false, budgetMs = Infinity }) {
  const startedAt = Date.now();
  const swept = { removed: 0, live: 0, legacy: 0, failed: 0, stopped: false, ms: 0, error: null };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    swept.error = e;
    swept.ms = Date.now() - startedAt;
    return swept;
  }
  for (const entry of entries) {
    // A symlink pointing at a directory is not a directory this suite made, and
    // removing it would be removing whatever it points at.
    if (!entry.isDirectory() || !entry.name.startsWith(TMP_PREFIX)) continue;
    const match = TMP_PID_RE.exec(entry.name);
    if (match) {
      if (isRunAlive(Number(match[1]))) {
        swept.live += 1;
        continue;
      }
    } else {
      swept.legacy += 1;
      if (!legacy) continue;
    }
    if (Date.now() - startedAt >= budgetMs) {
      swept.stopped = true;
      break;
    }
    try {
      fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
      swept.removed += 1;
    } catch {
      swept.failed += 1;
    }
  }
  swept.ms = Date.now() - startedAt;
  return swept;
}

// WHAT THIS BUDGET BOUNDS, and what it does not. Measured on this machine on
// 2026-08-27 (Windows 11, node v24.18.0, 24 cores, quiet):
//
//   the scan       17.6-28.0ms over a %TEMP% of 24583 entries, 1898 of them ours
//   one removal    n=100 real leftovers, p50 5.4ms, p95 35.2ms, max 43.3ms,
//                  1550ms for all 100
//
// So the scan is not worth bounding, and 10s of REMOVING is some 645 directories
// at that mean — against the tens a killed run leaves, which is bounded by the
// test files open at the moment of the kill (node runs one process per core
// here). It is not a limit the ordinary run is expected to meet; it is there so
// that a machine which has somehow accumulated thousands does not turn the start
// of every run into a chore of unknown length, which is a wait nobody can tell
// from a hang (T-0311). Nothing is skipped by it — the budget is checked before
// each removal, so the overshoot is one removal (43.3ms measured) and the rest
// goes to the next run, which says so.
//
// 0 turns the sweep off altogether, the same spelling BRIEFBOARD_TEST_LOCK_MS
// uses for the queue: the four-concurrent-suites rig in CONTRIBUTING.md measures
// this %TEMP%, and a rig has to be able to leave it exactly as it found it.
const SWEEP_BUDGET_MS = msFromEnv(process.env.BRIEFBOARD_TMP_SWEEP_MS, 10000);

function sweptLine(swept, dir, legacy = false) {
  const parts = [
    `briefboard: swept ${swept.removed} temporary director${swept.removed === 1 ? 'y' : 'ies'}` +
      ` from ${dir} in ${secs(swept.ms)}s (T-0451).`,
  ];
  if (swept.live) {
    parts.push(
      `  ${swept.live} ${swept.live === 1 ? 'belongs' : 'belong'} to a run that is still alive` +
        ` and ${swept.live === 1 ? 'was' : 'were'} left alone.`
    );
  }
  if (swept.legacy) {
    parts.push(
      legacy
        ? `  ${swept.legacy} of them carried no pid and went because ${SWEEP_LEGACY_FLAG} was typed.`
        : `  ${swept.legacy} ${swept.legacy === 1 ? 'carries' : 'carry'} no pid, so there is` +
            ' nothing to ask about them: they stay' +
            ` until \`node tools/test-run.mjs ${SWEEP_LEGACY_FLAG}\`.`
    );
  }
  if (swept.failed) {
    parts.push(`  ${swept.failed} could not be removed; the next sweep tries them again.`);
  }
  if (swept.stopped) {
    parts.push(
      `  Stopped at the ${secs(SWEEP_BUDGET_MS)}s budget with more still to go` +
        ' (BRIEFBOARD_TMP_SWEEP_MS); the rest goes to the next run.'
    );
  }
  return parts.join('\n');
}

// A flag and not an environment variable, and it runs NOTHING else: removing
// directories nobody can prove are dead is a person's decision, taken once,
// where the count it printed on an ordinary run is in front of them.
const SWEEP_LEGACY_FLAG = '--sweep-legacy';
if (process.argv.slice(2).includes(SWEEP_LEGACY_FLAG)) {
  // The one check that can be made for a population with no liveness of its own:
  // a suite running on this machine right now may have made these under a
  // checkout that predates the pid in the name, and its live fixtures look
  // exactly like debris. The queue knows who is running.
  const others = readQueue().filter((e) => e.pid !== process.pid);
  if (others.length) {
    console.error(
      `\nbriefboard: ${others.length} test run${others.length === 1 ? ' is' : 's are'} in flight on this machine` +
        ` (pid ${others.map((e) => e.pid).join(', ')}).\n` +
        'A directory with no pid in its name cannot be told from a fixture one of those runs is\n' +
        'using right now, so this refuses rather than guess. Run it when the machine is quiet.'
    );
    process.exit(1);
  }
  const swept = sweepTempDirs({ dir: os.tmpdir(), legacy: true });
  console.log(sweptLine(swept, os.tmpdir(), true));
  process.exit(swept.error ? 1 : 0);
}

const DEFAULT_TEST_ARGS = [
  '--test',
  TIMEOUT_ARG,
  '--test-reporter=./tools/test-reporter-compact.mjs',
  'tests/**/*.test.js',
];

const argv = process.argv
  .slice(2)
  .filter((arg) => arg !== timingArg && arg !== SWEEP_LEGACY_FLAG);
const testArgs = argv.length ? ['--test', TIMEOUT_ARG, ...argv] : DEFAULT_TEST_ARGS;

// A run that executed nothing is not a pass (T-0250). Measured on an unpacked
// tarball of 0.2.0: `tests/` is not in the published package, the glob matched
// no file, and node's runner printed "pass 0" and exited 0 — a green run that
// ran nothing, which is the failure mode this suite is otherwise built against.
// The count arrives on a reporter of our own, out of the way of whichever
// reporter is printing the run.
//
// It used to arrive in a file, inside a `briefboard-run-` directory this process
// made and removed. T-0265 got that directory removed on every path the process
// can act on, and there the shape ran out: a hard kill runs no handler at all,
// so a run an agent session or a CI runner timed out still left one behind. What
// this wrapper has instead is no artifact to leave (T-0276) — the reporter runs
// inside the runner process, the runner is spawned with an `ipc` slot below, and
// the number is a message. Nothing is created, so no kill can leave anything.
//
// Measured 2026-08-17 (Windows 11, node v24.18.0), with the runner spawned this
// way: `message` arrives before `disconnect`, `exit` and `close`, in that order,
// on a green run and on a run of zero tests alike; the per-file test children do
// not inherit the channel (fd 3 is EBADF in them), so nothing but the runner can
// hold `close` open. A run killed mid-flight — either watchdog — delivers no
// message, which is exactly what the file did too: the reporter only knows the
// total once the event stream has ended, so the file was there and empty. The
// count is read only where the run claims success, and a killed run does not.
const COUNT_REPORTER = new URL('./test-count-reporter.mjs', import.meta.url).href;

// Node zips --test-reporter with --test-reporter-destination positionally and
// refuses a run whose two counts differ, so attaching one of ours means
// spelling out a destination for every reporter already on the line. Ours goes
// first in both lists, which pairs it with its own destination whatever follows
// — stdout, like the rest, and it writes not a byte there.
//
// In front of everything, not appended: node stops reading its own options at
// the first positional argument, and the test patterns are positionals. Placed
// after them the counter is silently taken for another pattern — the run looks
// normal and the count never appears (measured, and the whole guard was dead).
function withCounter(args) {
  const given = (flag) => args.filter((arg) => arg === flag || arg.startsWith(`${flag}=`)).length;
  const reporters = given('--test-reporter');
  const spelled = [];
  if (reporters === 0) {
    // Naming a reporter suppresses the default one, so where there was none the
    // default has to be named too — and it cannot simply be asked for. Which
    // one it is has changed: the documented rule is spec on a TTY and tap
    // otherwise, while node v24.18.0 measured here prints spec through a pipe.
    // Pinning it makes this wrapper's output the same on every version.
    spelled.push('--test-reporter=spec', '--test-reporter-destination=stdout');
  } else if (given('--test-reporter-destination') === 0) {
    for (let i = 0; i < reporters; i += 1) spelled.push('--test-reporter-destination=stdout');
  }
  return [
    `--test-reporter=${COUNT_REPORTER}`,
    '--test-reporter-destination=stdout',
    ...spelled,
    ...args,
  ];
}

// null when git is missing or this is not a repository — then there is nothing
// to compare and the check simply does not apply.
function workingCopy() {
  const res = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8', windowsHide: true });
  if (res.status !== 0 || typeof res.stdout !== 'string') return null;
  return new Set(res.stdout.split('\n').filter((line) => line.trim() !== ''));
}

// The paths ANOTHER PROCESS is licensed to write while a run is in flight, so a
// change confined to them is not attributable to a test and does not fail the
// run (T-0383).
//
// One path, and it is not a convenience. `agents/WORKER.md` instructs every
// worker to write its status transitions into the SHARED checkout's backlog
// while it works, and `agents/ORCHESTRATOR.md` §4 calls the dirty file that
// results "the normal, intended state — not a sign that something broke". The
// snapshot below is right that the tree changed and cannot know who changed it,
// so it used to contradict the protocol and lose: three review runs in one
// session (2026-08-26) exited 1 on `M doc/backlog.md` with 0 tests failed,
// costing two full re-runs and one card closed on a hand-read log. An exit code
// that is red for a reason the reader learns to dismiss is worth less than no
// exit code, and this one was red exactly when the most was happening.
//
// WHAT THIS CAN NO LONGER SEE, written here because it is a real loss and not a
// free one: a test that writes to THIS repository's own doc/backlog.md is now
// reported and not refused. That is the very class the guard was built for
// (T-0111) — tests have written outside their temporary directory before. The
// loss is bounded to this single file: every other path fails the run, `doc/`
// included, and nothing here is silenced — a licensed change is printed on
// every run, named as licensed, with the reason beside it.
const LICENSED_PATHS = new Set(['doc/backlog.md']);

// `git status --porcelain` prints `XY <path>`, always relative to the repository
// root whatever the cwd, always with forward slashes — which is how the set
// above is spelled. Two shapes deliberately fall outside it: a rename arrives as
// `orig -> new`, and a path with a special character arrives C-quoted. Neither
// can equal a licensed path, so both stay unlicensed and fail the run. That is
// the safe direction — the licence is for a status line rewritten in place,
// which is the only thing a worker mid-run does to this file.
const licensed = (entry) => LICENSED_PATHS.has(entry.slice(3));

// The runner runs each test file in a child of its own, and the one that hangs
// is that grandchild — killing the runner alone would leave it running and
// costing (T-0193 is the same lesson about agent sessions). `taskkill /t` is the
// hardest reach Windows has; on POSIX the run leads its own process group, so
// one signal to the group ends all of it.
function killTree(pid) {
  if (process.platform === 'win32') {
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

// The last thing a signalled wrapper does, once the run is dead and the turn is
// back: end by that signal rather than by a failure of its own (T-0474).
//
// `process.exit(1)` stood here and was indistinguishable from the suite failing,
// which is the one thing this process's exit code is for. A caller that has to
// tell "the tests are red" from "somebody killed the run" — a shell, a `for`
// loop over `npm test`, a CI step deciding whether a cancel was a failure — had
// nothing to tell them apart by.
//
// POSIX: the listener is removed first, which restores the default disposition,
// and the signal is then re-raised on this process, so it really dies of it and
// the parent reads `signalCode`. Measured 2026-08-27, node v22.23.2 in
// node:22-bookworm: the handler runs exactly once, the re-raise terminates, and
// the parent reports signal 'SIGTERM' / 'SIGINT' with code null. There is no
// fallback below it because a re-raise that did not kill has never been
// observed; what would catch a Node that changed this is the case in
// tests/test-run.test.js that reads `signalCode` back.
//
// Windows: it cannot be done there and is deliberately not attempted. Measured
// the same day, node v24.18.0: `process.kill(self, 'SIGTERM')` is a
// TerminateProcess, and the parent reads code 1 with no signal at all — the very
// code this is here to stop meaning two things. 128+n is the shell convention
// instead: not the operating system's own answer, which Windows does not have,
// but a number no run of this wrapper produces for any other reason.
function endBySignal(signal) {
  process.removeAllListeners(signal);
  if (process.platform !== 'win32') {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(128 + (os.constants.signals[signal] || 0));
}

function runSuite() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, withCounter(testArgs), {
      stdio: ['inherit', 'pipe', 'pipe', 'ipc'],
      detached: process.platform !== 'win32',
      // Left alone without the flag, so an ordinary run spawns exactly as before.
      ...(TIMING_DIR ? { env: { ...process.env, BRIEFBOARD_TIMING_DIR: TIMING_DIR } } : {}),
    });
    // The queue entry stops naming only this process here: from now until the
    // runner closes, the run is alive while either of the two is (T-0465).
    noteRunner(child.pid);

    // null until the counting reporter speaks, and still null if it never does:
    // a run that cannot account for a single test is no more green than one that
    // ran none. There is no second way to learn this number, deliberately.
    let executed = null;
    // What is running right now: key -> { file, name, nesting, since }, one entry
    // per test, suite and file the runner has dequeued and not yet completed.
    // Keyed by all three because a file and the tests directly inside it are all
    // at nesting 0 — the file's own entry is the one whose name is its path, and
    // it is what tells the reader which file to open.
    const inFlight = new Map();
    // file path -> how long that file's own entry was open, which is what a Node
    // honouring --test-timeout for the file compares against, and when it opened
    // and closed. The span between the first open and the last close is the only
    // honest denominator for how many files ran at once: the wrapper's own wall
    // clock includes node starting and two `git status` runs, and over a short
    // run that drags the mean below one file (measured on a two-file fixture).
    const fileMs = new Map();
    child.on('message', (message) => {
      if (message?.type === COUNT_MESSAGE && Number.isInteger(message.executed)) {
        executed = message.executed;
      } else if (message?.type === RUNNING_MESSAGE) {
        const key = `${message.file}\u0000${message.nesting}\u0000${message.name}`;
        if (message.open) {
          inFlight.set(key, {
            file: message.file,
            name: message.name,
            nesting: message.nesting,
            since: Date.now(),
          });
        } else {
          const entry = inFlight.get(key);
          if (entry && silence.on) silence.done(entry);
          if (entry && isFile(entry)) {
            fileMs.set(entry.file, { ms: Date.now() - entry.since, from: entry.since, to: Date.now() });
          }
          inFlight.delete(key);
        }
      }
    });

    let hung = false;
    let timer;
    // One timer, whichever span the run is in: the budget always REPLACES the
    // one before it. Arming a second without clearing the first would leave a
    // spent budget live to kill a run that had since started talking.
    const bound = (ms, message) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        hung = true;
        console.error(typeof message === 'function' ? message(inFlight, Date.now()) : message);
        killTree(child.pid);
      }, ms);
    };

    // The longest the run actually went without printing, against the budget
    // that bounds it. A budget is only worth what it is compared with, and this
    // one had never been compared with anything but itself (T-0272).
    let spokeAt = 0;
    const heard = (chunk, out) => {
      const at = Date.now();
      if (spokeAt !== 0) silence.gap(at - spokeAt, inFlight);
      spokeAt = at;
      out.write(chunk);
      bound(SILENCE_LIMIT_MS, silenceKilled);
    };

    child.stdout.on('data', (chunk) => heard(chunk, process.stdout));
    child.stderr.on('data', (chunk) => heard(chunk, process.stderr));
    child.on('error', (error) => {
      clearTimeout(timer);
      noteRunner(0);
      resolve({ status: 1, hung, error, executed, fileMs });
    });
    // `close` and not `exit`: it is the one that waits for the channel the count
    // came over, along with the two pipes.
    child.on('close', (code) => {
      clearTimeout(timer);
      // The runner is gone, so the entry stops naming it: a wrapper killed
      // during the two `git status` runs that follow would otherwise leave an
      // entry pointing at a pid the OS is free to hand to a stranger, and the
      // next run would wait out its whole limit on somebody else's process.
      noteRunner(0);
      resolve({ status: code, hung, executed, fileMs });
    });
    bound(STARTUP_LIMIT_MS, STARTUP_KILLED);
  });
}

// Before the first `git status` and not after it: the snapshot the dirty-copy
// guard compares against is only worth what the machine was doing while it was
// taken. Held until this process exits — the release is on `exit`, so every path
// out of here that runs a handler at all gives the turn back (T-0428).
await takeMachineTurn();

// Once per run and with the turn already taken (T-0451): a killed run's leftovers
// are swept here rather than per test file, and never while another suite could
// be making the very directories being judged. Silent when there was nothing to
// remove — a line on every run is a line nobody reads by the third one.
if (SWEEP_BUDGET_MS > 0) {
  const swept = sweepTempDirs({ dir: os.tmpdir(), budgetMs: SWEEP_BUDGET_MS });
  if (swept.removed || swept.failed || swept.stopped) console.log(sweptLine(swept, os.tmpdir()));
}

const before = workingCopy();
const startedAt = Date.now();
const run = await runSuite();
const wallMs = Date.now() - startedAt;
const after = workingCopy();
const executed = run.executed;

let dirty = false;
if (before && after) {
  const added = [...after].filter((entry) => !before.has(entry));
  if (added.length) {
    const unlicensed = added.filter((entry) => !licensed(entry));
    dirty = unlicensed.length > 0;
    // Printed either way, licensed or not. A guard that quietly forgives one
    // path is how the next class of write gets forgiven too, so the run always
    // says what changed and always says which of the two it was.
    const line = (entry) => `  ${entry}${licensed(entry) ? '   <- licensed, see below' : ''}`;
    (dirty ? console.error : console.log)(
      ['',
        dirty
          ? 'The test run left the working copy dirty:'
          : 'The working copy changed during the run, in licensed paths only:',
        ...added.map(line),
        ...(dirty ? ['A test must write only inside a temporary directory (CONTRIBUTING.md).'] : []),
        ...(added.length > unlicensed.length
          ? ['A licensed path is one another process may write while a run is in flight:',
             'agents/WORKER.md has every worker write its status transitions into the shared',
             "checkout's doc/backlog.md, and ORCHESTRATOR.md §4 calls that the normal state.",
             'Such a change is not attributable to a test, so it does not fail the run — and',
             'a test that wrote it would not be caught here either (T-0383).']
          : []),
      ].join('\n')
    );
  }
}

const failed = run.status !== 0 || run.hung || run.error !== undefined;

// Only where the run claims success: a run that already failed was ended from
// outside as often as not, and its count says nothing about anything.
let ranNothing = false;
if (!failed && !(executed > 0)) {
  ranNothing = true;
  console.error(
    ['',
      executed === null
        ? 'briefboard: the run left no count of what it executed — that is a failure, not a pass.'
        : 'briefboard: the run executed no tests — that is a failure, not a pass.',
      `Nothing matched: ${testArgs.filter((arg) => !arg.startsWith('--')).join(' ')}`,
      'In an installed copy of the package this is expected: tests/ is not published.',
      'The suite runs from a clone of the repository (CONTRIBUTING.md).'].join('\n')
  );
}

// Empty only where no file ever completed — a run killed by either watchdog.
// There the silence message is the diagnosis and a table of the files that did
// finish would point away from it.
const totals = run.fileMs.size ? fileTotalLines(run.fileMs) : null;
if (totals) console.log(totals.lines.join('\n'));

silence.write({
  wallMs,
  executed,
  status: run.status,
  hung: run.hung,
  files: totals ? totals.all : [],
});

// A file over the bound is deliberately not part of this. It is a fact about
// this machine's concurrency as much as about the file, so it is reported and
// not refused; what refuses it is node on CI (T-0335, T-0336).
process.exit(failed || dirty || ranNothing ? run.status || 1 : 0);
