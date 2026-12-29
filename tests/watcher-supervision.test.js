'use strict';

// What happens to a board when one of its directory watchers stops working
// (T-0454).
//
// The board watches doc/ for the backlog and doc/brief/ for the criteria the
// review marker is computed from. Neither watcher used to survive its
// directory being replaced under it, and neither said so: the board went on
// answering requests while its answers stopped changing, which is the one
// failure a board cannot be trusted through.
//
// The fault is produced here, never simulated. Every test below breaks a real
// watcher with a real filesystem operation against a real board process, and
// the operation is the one that does it in practice — `rm -rf doc && git
// checkout doc`, an archive unpacked over the directory, an rsync with
// --delete. What that looks like to fs.watch was measured before any of this
// was written; the measurements are in server/server.js above watchFault().
//
// Runs against a real server process pointed at a throwaway AGENTBOARD_ROOT.

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fetch } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { SPAWN_WAIT_BUDGET_MS, waitFor } = require('./helpers/wait.js');
const { tempDir } = require('./helpers/tmp.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The retry schedule in server/server.js is six attempts over 6.3 s. A test
// that waits for the giving-up line has to outlast that, and the shared budget
// (30 s) is already 4.7x it — so the schedule is quoted here only to make the
// arithmetic in the assertions readable, and nothing here re-derives it.
const RETRY_ATTEMPTS = 6;
const RETRY_TOTAL_MS = 6300;

// `note` becomes the task's description, which the board sends inside the
// `changed` frame it pushes. One test below needs to tell the frame carrying a
// particular edit from every other frame the same board pushed, and a status can
// only take a handful of values; a note can be different every time.
const backlogText = (status = 'ready', note = 'Description.') =>
  [
    '# Backlog',
    '',
    '## T-0001 · Major · A task',
    '- type: feature',
    `- status: ${status}`,
    '- created: 2026-01-01 00:00:00',
    '- closed: —',
    '- briefs: T-0001-01',
    '',
    note,
    '',
  ].join('\n');

const briefText = (note) =>
  `# T-0001-01 · a brief\n\n${note}\n\n## Acceptance criteria\n- [ ] it works\n`;

const activeServers = [];

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
});

/** A throwaway project with a backlog, one brief, and a board serving it. */
async function boardOnProject() {
  const root = tempDir('briefboard-watcher-test-');
  const docDir = path.join(root, 'doc');
  const briefDir = path.join(docDir, 'brief');
  fs.mkdirSync(briefDir, { recursive: true });
  fs.writeFileSync(path.join(docDir, 'backlog.md'), backlogText());
  fs.writeFileSync(path.join(briefDir, 'T-0001-01-a-brief.md'), briefText('first'));
  const server = await startBoard(root);
  activeServers.push(server);
  return {
    root,
    docDir,
    briefDir,
    backlog: path.join(docDir, 'backlog.md'),
    brief: path.join(briefDir, 'T-0001-01-a-brief.md'),
    server,
  };
}

/**
 * The three things the board can say about ONE watched directory, built from
 * the directory rather than written out at each call site.
 *
 * Anchored on the directory the line names, not merely on the word: the
 * throwaway project root is itself called briefboard-watcher-test-*, so a
 * pattern of the shape `.` `*` brief `.` `*` matched the doc/ watcher's lines
 * just as happily and a test could have passed on the wrong watcher
 * entirely. `doc` does not match a doc/brief
 * line either, because every pattern here carries the literal text that follows
 * the directory on the line.
 */
function watcherLines(...parts) {
  const dir = `[^\\n]*${parts.map((part) => `[\\\\/]${part}`).join('')}`;
  const line = (tail) => new RegExp(`[^\\n]*${tail.replace('<dir>', dir)}[^\\n]*`);
  return {
    stopped: line('the watcher on <dir> stopped working'),
    attached: line('the watcher on <dir> is attached again'),
    gaveUp: line('gave up re-attaching the watcher on <dir> after'),
  };
}

/**
 * The board's own report of what it is doing, which is where a watcher failing
 * has to be visible at all.
 */
function waitForStderr(server, re, timeoutMs = SPAWN_WAIT_BUDGET_MS) {
  return waitFor(() => server.getStderr().match(re), timeoutMs, `${re} on the board's stderr`);
}

/**
 * Waits for the board to say a watcher is attached again — and stops at once if
 * the board has said the opposite instead (T-0475).
 *
 * WHY THIS IS NOT A BUDGET. The card that produced this reads as a budget
 * problem — a 30 s wait spent under load — and it is not. Measured 2026-08-27
 * (Windows 11, node v24.18.0, 24 cores) with the recorder of
 * tests/helpers/timing.js: this wait costs 92-95 ms on a quiet machine, and
 * 92-95 ms with four copies of this file running at once, while a board
 * start-up in the same samples grows from 1254-2175 ms to 6119-13333 ms. The
 * undisputed operation grows x4.9-x6.1 and this one grows x1.0, because what it
 * waits on is a `setTimeout` inside a process that is already running
 * (WATCH_RETRY_MS[0] = 100 ms), not a process the operating system has to get
 * round to starting. No load multiplier takes 92 ms to 30000 ms; that is 326x.
 *
 * WHAT DOES. The line can become IMPOSSIBLE, and then any budget is spent in
 * full and reports a timeout that names none of it:
 *
 *   - the board gave up. Six attempts over 6.3 s and it says so, loudly and
 *     once — and from that moment `is attached again` is never printed for that
 *     directory, which the giving-up test below asserts as the product fact this
 *     rests on;
 *   - for doc/brief only, the board never entered the fault path or has left it
 *     SILENTLY. ensureBriefWatch() runs on every doc/ event: it closes that
 *     watcher outright when the directory is gone, and builds a fresh
 *     supervisor when it is back — and a supervisor that attaches on
 *     construction prints nothing, because only retry() prints that line.
 *     Measured while writing this: doc/brief removed on its own produces no
 *     `stopped working`, no schedule and no giving-up line at all. The board is
 *     right and the wait still cannot end.
 *
 * So the fix is a detector, not a number: the budget stays at
 * SPAWN_WAIT_BUDGET_MS, where it costs nothing now that the case it was being
 * spent on ends immediately and says which case it was.
 */
function waitForReattach(server, lines, timeoutMs = SPAWN_WAIT_BUDGET_MS) {
  return waitFor(
    () => {
      const stderr = server.getStderr();
      const attached = stderr.match(lines.attached);
      if (attached) return attached;
      const gaveUp = stderr.match(lines.gaveUp);
      if (gaveUp) {
        throw new Error(
          `the board gave up re-attaching this watcher, so it will never say it is attached ` +
            `again and waiting ${timeoutMs}ms for that would report a timeout instead of this ` +
            `line: ${gaveUp[0]}`
        );
      }
      return null;
    },
    timeoutMs,
    `${lines.attached} on the board's stderr`
  );
}

/** One reading of the open board: its ETag and the brief epoch inside it. */
async function read(server) {
  const res = await fetch(`${server.baseUrl}/api/board`);
  await res.json();
  const etag = res.headers.get('etag');
  const m = /-b(\d+)"$/.exec(etag);
  assert.ok(m, `the board ETag carries no brief component: ${etag}`);
  return { etag, epoch: Number(m[1]) };
}

/**
 * An SSE connection that keeps the `changed` frames the board pushes.
 *
 * The bodies are kept and not only counted, because one test below has to tell
 * a frame carrying a particular edit from a frame the same board pushed a
 * moment earlier for something else — and a count cannot tell those apart.
 * Split on the frame terminator rather than per read, so a frame that arrives
 * in two chunks is one frame here too.
 */
async function openSse(baseUrl) {
  const res = await fetch(`${baseUrl}/events`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const changed = [];
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop();
        for (const part of parts) {
          const frame = /^data: changed (.*)$/m.exec(part);
          if (frame) changed.push(frame[1]);
        }
      }
    } catch {
      /* the connection was cancelled by close() below */
    }
  })();
  return {
    count: () => changed.length,
    /** Resolves once the board has pushed another frame; rejects on the budget. */
    async next(timeoutMs = SPAWN_WAIT_BUDGET_MS, what = 'a board frame') {
      const from = changed.length;
      await waitFor(() => (changed.length > from ? true : null), timeoutMs, what);
    },
    /** Resolves once the board has PUSHED a frame whose delta matches `re`. */
    async nextMatching(re, timeoutMs = SPAWN_WAIT_BUDGET_MS, what = 'a matching board frame') {
      const from = changed.length;
      await waitFor(
        () => (changed.slice(from).some((frame) => re.test(frame)) ? true : null),
        timeoutMs,
        what
      );
    },
    close: () => reader.cancel().catch(() => {}),
  };
}

/**
 * The fault, as the filesystem delivers it: the directory is removed and put
 * straight back, in one tick, with its contents.
 *
 * The two halves being in one tick is the whole of it. Removing the directory
 * and putting it back a second later is survivable without any of this — the
 * parent's watcher reports both, and the board reconciles on each. A checkout
 * does not give it that second: by the time any handler looks, the directory is
 * there again, its watcher is bound to the one that is gone, and nothing about
 * the state on disk says anything is wrong.
 */
function replaceDirectory(dir, contents) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(contents)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
}

// =====================================================================
describe('a watcher that stops working is re-attached (T-0454)', () => {
  it('doc/brief/ is replaced under the board, and brief edits are noticed again', async () => {
    const { briefDir, brief, server } = await boardOnProject();
    const sse = await openSse(server.baseUrl);
    try {
      // The control, and it is what tells the two failures apart: a board that
      // never pushed a frame in the first place would fail every wait below
      // without any of them being about a broken watcher.
      fs.writeFileSync(brief, briefText('a healthy edit'));
      await sse.next(SPAWN_WAIT_BUDGET_MS, 'the board to push a frame for an ordinary brief edit');
      const before = await read(server);

      replaceDirectory(briefDir, { 'T-0001-01-a-brief.md': briefText('after the checkout') });

      const lines = watcherLines('doc', 'brief');
      await waitForStderr(server, lines.stopped);
      // Not a plain wait: the two endings in which that line can never arrive
      // are what spent the whole budget and reported a bare timeout (T-0475).
      await waitForReattach(server, lines);

      // The blind window between the fault and the re-attach was blind: the
      // board must assume everything in there changed, so the epoch moves on
      // the re-attach itself and the pre-fault ETag is no longer answerable.
      const recovered = await read(server);
      assert.ok(
        recovered.epoch > before.epoch,
        `the brief epoch did not move over the re-attach: ${before.epoch} -> ${recovered.epoch}`
      );

      // And the board is QUIET again, not spinning. Without this the test
      // passes on a board whose dead handle fires sixty thousand times a
      // second: that moves the epoch on its own, so "the epoch moved" alone
      // proves nothing at all.
      const conditional = await fetch(`${server.baseUrl}/api/board`, {
        headers: { 'If-None-Match': recovered.etag },
      });
      assert.strictEqual(
        conditional.status,
        304,
        'the board answered a conditional request in full, so its ETag is still moving on its own'
      );

      // The subject: an edit made after all that is still noticed.
      fs.writeFileSync(brief, briefText('an edit after the re-attach'));
      await sse.next(SPAWN_WAIT_BUDGET_MS, 'the board to notice a brief edit after the re-attach');
      const after = await read(server);
      assert.ok(
        after.epoch > recovered.epoch,
        `the edit after the re-attach moved nothing: ${recovered.epoch} -> ${after.epoch}`
      );
    } finally {
      await sse.close();
    }
  });

  it('doc/brief/ is gone long enough to be noticed, and the board says it has it back', async () => {
    // The same loss as above, with the window OBSERVED instead of timed, and
    // that is the whole difference (T-0480).
    //
    // replaceDirectory() does both halves in one tick, so the window it
    // presents is however long a removal and a recreation take in the OTHER
    // process — a width that belongs to the operating system. Measured on
    // unchanged main with a probe that varied it: Windows announced the
    // re-attach at a 0 ms gap and never at 25 ms or 150 ms, Linux never at any
    // of the three. That is not two behaviours, it is one bug seen through a
    // window whose width nobody controls, and it is why the test above is
    // deterministic on one platform and a 1-in-12 race on the other.
    //
    // Here the two halves are separated by a line the BOARD printed, so every
    // platform and every load gets the identical case: the watcher is known to
    // be gone before the directory comes back. A wait on evidence, not on a
    // duration — there is no sleep, no retry and no budget of its own below.
    const { briefDir, brief, server } = await boardOnProject();
    const sse = await openSse(server.baseUrl);
    try {
      // The control, as above: a board that never pushed a frame at all would
      // fail every wait below without any of them being about a watcher.
      fs.writeFileSync(brief, briefText('a healthy edit'));
      await sse.next(SPAWN_WAIT_BUDGET_MS, 'the board to push a frame for an ordinary brief edit');

      const lines = watcherLines('doc', 'brief');
      fs.rmSync(briefDir, { recursive: true, force: true });
      await waitForStderr(server, lines.stopped);

      // Only now. The board has already told the reader it lost this watcher,
      // so what follows is the recovery it owes them and nothing else can be
      // mistaken for one.
      fs.mkdirSync(briefDir, { recursive: true });
      fs.writeFileSync(brief, briefText('after the directory came back'));
      await waitForReattach(server, lines);

      // Quiet, not spinning: a board whose dead handle fires sixty thousand
      // times a second moves the epoch on its own, which would satisfy the
      // assertion below while proving nothing.
      const recovered = await read(server);
      const conditional = await fetch(`${server.baseUrl}/api/board`, {
        headers: { 'If-None-Match': recovered.etag },
      });
      assert.strictEqual(
        conditional.status,
        304,
        'the board answered a conditional request in full, so its ETag is still moving on its own'
      );

      // The product fact under the narration. The announcement is worth nothing
      // if the watch it announces does not work.
      fs.writeFileSync(brief, briefText('an edit after the recovery'));
      await sse.next(SPAWN_WAIT_BUDGET_MS, 'the board to notice a brief edit after the recovery');
      const after = await read(server);
      assert.ok(
        after.epoch > recovered.epoch,
        `the edit after the recovery moved nothing: ${recovered.epoch} -> ${after.epoch}`
      );
    } finally {
      await sse.close();
    }
  });

  it('doc/ is replaced under the board, and backlog changes are noticed again', async () => {
    // The older watcher, and the half of this card that mattered more: doc/ has
    // been watched since T-0160 with no error handler at all and its handle
    // thrown away on the line that made it, so a doc/ watcher that broke could
    // not even be closed. It also takes doc/brief/ with it — ensureBriefWatch()
    // runs on doc/ events, so a dead doc/ watcher means no reconciliation of
    // the other one either.
    const { docDir, backlog, server } = await boardOnProject();
    const sse = await openSse(server.baseUrl);
    try {
      fs.writeFileSync(backlog, backlogText('open'));
      await sse.next(SPAWN_WAIT_BUDGET_MS, 'the board to push a frame for an ordinary backlog edit');

      fs.rmSync(docDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(docDir, 'brief'), { recursive: true });
      fs.writeFileSync(path.join(docDir, 'brief', 'T-0001-01-a-brief.md'), briefText('restored'));
      fs.writeFileSync(backlog, backlogText('ready'));

      // doc/ itself, not doc/brief/: removing doc/ takes the brief watcher
      // with it, so a pattern matching either would be satisfied by the one
      // this test is not about.
      const lines = watcherLines('doc');
      await waitForStderr(server, lines.stopped);
      await waitForReattach(server, lines);

      const quiet = await read(server);
      const conditional = await fetch(`${server.baseUrl}/api/board`, {
        headers: { 'If-None-Match': quiet.etag },
      });
      assert.strictEqual(
        conditional.status,
        304,
        'the board answered a conditional request in full, so its ETag is still moving on its own'
      );

      const framesBefore = sse.count();
      fs.writeFileSync(backlog, backlogText('in_progress'));
      await sse.next(SPAWN_WAIT_BUDGET_MS, 'the board to notice a backlog edit after the re-attach');
      assert.ok(sse.count() > framesBefore);

      const res = await fetch(`${server.baseUrl}/api/board`);
      const body = await res.json();
      assert.strictEqual(
        body.tasks.find((t) => t.id === 'T-0001').status,
        'in_progress',
        'the board is still serving the status from before the directory was replaced'
      );
    } finally {
      await sse.close();
    }
  });

  it('doc/ is replaced under the board, and a later backlog edit still reaches an SSE client', async () => {
    // The same fault as the test above and a different question, because the
    // test above under-detects it by about ten times: measured on Linux node 22
    // at 3f5b587, it was red 4 times in 50 while the board pushed nothing after
    // 18 of 24 replacements on the same machine. What it waits on first is a
    // LINE, and the whole of this bug is that the board says nothing — so the
    // narration is the thing most likely to be missing, and a wait for it is
    // spent as a timeout rather than read as the fault it is.
    //
    // This one never reads stderr. A board is a thing people leave open, and
    // what it owes them is a pushed frame; that is asserted here directly, over
    // /events, and nothing else counts as recovery. Deliberately NOT over
    // /api/board: that handler re-reads the backlog whenever its mtime and size
    // have moved, so a POLLING client is served correctly by a board whose
    // watcher is dead, and an assertion there passes while the product fact is
    // false (T-0483).
    const { docDir, backlog, server } = await boardOnProject();
    const sse = await openSse(server.baseUrl);
    try {
      // NOTHING between the board starting and the replacement, and that is
      // measured rather than saved for brevity. Every other test in this block
      // makes one ordinary edit first and waits for the frame it produces; that
      // wait is what hides this bug. Three shapes of this same test, run
      // against the code before the fix on Linux node v22.23.2, interleaved,
      // 15 rounds each:
      //
      //   warm-up edit to doc/backlog.md, then the replacement   red  1/15
      //   warm-up edit to the brief, then the replacement        red  0/15
      //   no warm-up at all, replaced as soon as the board is up red 15/15
      //
      // What the first two buy the board is a debounce and a broadcast — about
      // 150 ms in which it finishes starting up. The fault escapes notice only
      // while the board is still busy: the inotify callback then runs late
      // enough that doc/ is back by the time it looks, `existsSync` is true
      // again and every rule reads healthy. Which is not an artificial case at
      // all — `rm -rf doc && git checkout doc` on a board somebody has just
      // started is the ordinary one, and a busy board is the same thing.
      //
      // So there is no warm-up here. The board's ability to push at all is
      // proved by the wait that follows the replacement rather than by one
      // before it.
      fs.rmSync(docDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(docDir, 'brief'), { recursive: true });
      fs.writeFileSync(path.join(docDir, 'brief', 'T-0001-01-a-brief.md'), briefText('restored'));
      fs.writeFileSync(backlog, backlogText('ready', 'doc/ replaced'));

      // Both boards get this far, and that is why it is here rather than being
      // the assertion: the broken one pushes a frame for the event it misread
      // as ordinary, the recovered one pushes the frame its re-attach owes. It
      // is therefore also the control this test has instead of a warm-up — a
      // board that could not push a frame at all fails here, saying so — and it
      // separates the replacement's own frames from the edit that follows, so
      // the assertion below cannot be answered by a frame that predates it.
      await sse.next(SPAWN_WAIT_BUDGET_MS, 'the board to push a frame for the replacement itself');

      // The subject, matched on what the frame CARRIES rather than on a count:
      // this note is in no other frame this board will ever push, so nothing
      // earlier can be mistaken for the answer to this edit.
      const marker = 'the edit after the replacement';
      fs.writeFileSync(backlog, backlogText('in_progress', marker));
      await sse.nextMatching(
        new RegExp(marker),
        SPAWN_WAIT_BUDGET_MS,
        'the board to PUSH the backlog edit made after doc/ was replaced under it'
      );

      // No conditional-request check for a board spinning on a dead handle
      // here, deliberately, and the test above keeps that one. Removing doc/
      // takes doc/brief/ with it, so its watcher is recovering at the same time
      // and bumps the brief epoch when it lands — which moves this board's ETag
      // between the read and the conditional request that quotes it, for a
      // reason that has nothing to do with what is being asserted. A guard that
      // fails on the recovery it is meant to permit is a flake, and this file
      // has one flaky test too many already.
    } finally {
      await sse.close();
    }
  });
});

// =====================================================================
describe('the re-attach is bounded, and giving up is announced (T-0454)', () => {
  it('says it has stopped watching, after a fixed number of attempts and no more', async () => {
    const { docDir, server } = await boardOnProject();

    // Gone and staying gone: every re-attach fails, so the schedule runs to its
    // end instead of being cut short by a directory that came back.
    fs.rmSync(docDir, { recursive: true, force: true });

    const gaveUp = await waitForStderr(
      server,
      /WARNING: briefboard gave up re-attaching the watcher on (.*doc) after (\d+) attempts over ([\d.]+)s/
    );
    assert.ok(gaveUp[1].endsWith(`${path.sep}doc`), `the line names ${gaveUp[1]}, not the doc directory`);
    assert.strictEqual(Number(gaveUp[2]), RETRY_ATTEMPTS);
    assert.strictEqual(Number(gaveUp[3]) * 1000, RETRY_TOTAL_MS);

    // The reader has to be told what it now means, not only that something
    // happened: from here the board answers from a state it can no longer see
    // change.
    assert.match(server.getStderr(), /answers stop changing\. Restart it\./);

    // Bounded means bounded: the doc/ watcher reported exactly the schedule's
    // worth of attempts, and nothing follows the warning. A full schedule's
    // worth of extra time is waited out here, so a loop that never gives up
    // cannot pass by being slower than the assertion.
    //
    // Counted for doc/ alone. Removing doc/ takes doc/brief/ with it, so that
    // watcher runs a schedule of its own at the same time — and a count that
    // matched both directories reported 14 where the line said 6, which is a
    // check that could not have failed for the right reason.
    const docAttempts = () =>
      (server.getStderr().match(/the watcher on [^\n]*[\\/]doc stopped working/g) || []).length;
    const atWarning = docAttempts();
    assert.strictEqual(
      atWarning,
      RETRY_ATTEMPTS,
      `the line says ${RETRY_ATTEMPTS} attempts, but ${atWarning} were reported for doc/`
    );
    await sleep(RETRY_TOTAL_MS);
    assert.strictEqual(
      docAttempts(),
      atWarning,
      'the board kept re-attaching after it said it had given up'
    );
    // And it never takes the announcement back. This is the product fact
    // `waitForReattach` rests on (T-0475): once this line has been printed for
    // a directory, the one a re-attach would print can no longer arrive, so a
    // wait for it is a spent budget and not a slow machine. Asserted here, in
    // the test that produces the state, rather than assumed in the helper.
    assert.doesNotMatch(
      server.getStderr(),
      watcherLines('doc').attached,
      'the board said it had given up and then said it was attached again'
    );

    // And it is still a board: a watcher it has given up on must not be the
    // thing that takes the process down with it.
    assert.ok(server.alive(), 'the board died instead of reporting that it had stopped watching');
  });
});

// =====================================================================
describe('a re-attach that can never be announced is answered, not waited out (T-0475)', () => {
  it('the board gave up, and the wait says so instead of spending its budget', async () => {
    // The state reached deliberately rather than waited for. doc/ is removed
    // and kept gone, so every one of the six attempts fails and the board
    // announces at 6.3 s that it has stopped trying — after which
    // `is attached again` is impossible for that directory, which the giving-up
    // test above asserts.
    //
    // doc/ and not doc/brief/, and the difference is worth the sentence: a
    // doc/brief/ removed on its own never reaches this state at all, because
    // the doc/ event it produces runs ensureBriefWatch(), which finds the
    // directory gone and closes that watcher outright — no fault, no schedule,
    // no announcement of any kind. Measured while writing this: a wait for the
    // giving-up line on doc/brief/ spends its whole budget because the line is
    // never printed. That is the second impossible ending named at
    // `waitForReattach`, and it is a card of its own (the recovery is silent
    // too), not something a test file can fix.
    //
    // This is the case that cost 30 s and a paragraph on `main`: the answer was
    // on stderr 24 s before the budget ran out, and the message named a regex
    // rather than the line that made it unreachable. It is not a slow machine —
    // the same wait costs 92-95 ms both quiet and under four concurrent copies
    // of this file, measured at `waitForReattach`.
    const { docDir, server } = await boardOnProject();
    const lines = watcherLines('doc');

    fs.rmSync(docDir, { recursive: true, force: true });
    await waitForStderr(server, lines.gaveUp);

    // What the assertion turns on is the MESSAGE, not a stopwatch: a wait that
    // spent its budget says `timed out after 30000ms waiting for /.../` and
    // names nothing about why, which is what this rejects. Reading a duration
    // instead would be reading this machine (T-0314), and the two endings are
    // told apart by what they say rather than by how long they took.
    await assert.rejects(
      () => waitForReattach(server, lines),
      /gave up re-attaching the watcher on [^\n]*[\\/]doc after/,
      'the wait for a re-attach that can never be announced did not name what made it impossible'
    );

    // And the board is still a board, so nothing above was produced by a
    // process that had died — which would fail the same way and mean something
    // else entirely.
    assert.ok(server.alive(), 'the board died, so the stderr above is not a board giving up');
  });
});

// =====================================================================
describe('a directory that was never there is not a broken watcher (T-0454)', () => {
  it('says once that it cannot watch it, and spends no retries on it', async () => {
    // Running the board from the wrong directory is the ordinary way to arrive
    // here, and the retry schedule is the wrong answer to it: six attempts over
    // 6.3 s neither create the directory nor say anything the first line did
    // not. Measured before this was written — a board on a root with no doc/
    // printed six lines claiming a watcher had "stopped working" about a
    // directory that had never existed.
    const root = tempDir('briefboard-watcher-nodoc-');
    const server = await startBoard(root);
    activeServers.push(server);

    await waitForStderr(server, /WARNING: briefboard cannot watch [^\n]*[\\/]doc \(/);

    // The board is still a board: this is a project it cannot follow, not a
    // process that should die, and the existing missing-backlog answer is what
    // the reader sees in the UI.
    const res = await fetch(`${server.baseUrl}/api/board`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual((await res.json()).error, 'doc/backlog.md not found');

    // A full schedule's worth of time, so a retry loop cannot hide behind being
    // slower than the assertion.
    await sleep(RETRY_TOTAL_MS);
    await activeServers.pop().stop();
    await server.drained();

    assert.doesNotMatch(
      server.getStderr(),
      /re-attaching in/,
      'the board spent its retry schedule on a directory that was never there'
    );
    assert.doesNotMatch(
      server.getStderr(),
      /stopped working/,
      'a watcher that never attached was reported as one that stopped working'
    );
    assert.strictEqual(
      (server.getStderr().match(/cannot watch/g) || []).length,
      1,
      'the board said it more than once'
    );
  });
});

// =====================================================================
describe('an ordinary edit is never mistaken for a broken watcher (T-0454)', () => {
  it('a busy, healthy board never reports a fault', async () => {
    // The guard on the fault detector itself. It reads the `filename` of every
    // event, and a rule that called an ordinary one broken would close and
    // re-attach the watcher constantly — losing exactly the events this card is
    // about, while the board looked busier than ever.
    //
    // A negative assertion cannot be settled by waiting for a line, so the
    // board is stopped and its stream drained first (tests/helpers/board.js).
    const { docDir, briefDir, brief, backlog, server } = await boardOnProject();
    const sse = await openSse(server.baseUrl);
    try {
      for (let i = 0; i < 20; i++) {
        fs.writeFileSync(brief, briefText(`edit ${i}`));
        fs.writeFileSync(backlog, backlogText(i % 2 ? 'open' : 'ready'));
        const extra = path.join(briefDir, `T-0002-0${i % 10}-another.md`);
        fs.writeFileSync(extra, briefText('another brief'));
        fs.renameSync(extra, `${extra}.renamed`);
        fs.unlinkSync(`${extra}.renamed`);
        fs.mkdirSync(path.join(docDir, `sub-${i}`));
        fs.rmSync(path.join(docDir, `sub-${i}`), { recursive: true, force: true });
      }
      await sse.next(SPAWN_WAIT_BUDGET_MS, 'the board to notice any of that at all');
    } finally {
      await sse.close();
    }

    await activeServers.pop().stop();
    await server.drained();

    assert.doesNotMatch(
      server.getStderr(),
      /stopped working/,
      'an ordinary edit was read as a broken watcher'
    );
    assert.doesNotMatch(server.getStderr(), /gave up re-attaching/);
  });
});
