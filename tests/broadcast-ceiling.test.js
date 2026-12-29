'use strict';

// The board's push channel under a source that never stops (T-0461).
//
// scheduleBroadcast() coalesces watcher events into one SSE 'changed' frame.
// Written as a plain trailing debounce it had no ceiling: every event re-armed
// it, so a source arriving faster than every 150 ms meant broadcast() was never
// called at all. The channel went silent for as long as the source lasted while
// /api/board went on answering 200 — the board still up, still answering, and no
// longer telling any open tab anything.
//
// That such a source is ordinary, not exotic, is a Linux fact and was measured
// there rather than assumed (2026-08-27, node:20 on ext4, each operation run
// from its own process): 400 files written as fast as the fs would take them
// gave 800 events at 3180/s; a `git checkout` dropping 350 briefs gave 352
// events at 8781/s; an archive rotation of the same 350 gave 350 events at
// 4149/s. On Windows the first of those gives 2 events, because
// ReadDirectoryChangesW coalesces and inotify does not. The numbers and what
// they justify are in server/server.js above BROADCAST_MAX_DELAY_MS.
//
// So there are two properties here and a test for each, because a change that
// satisfied one by giving up the other would be no better than what it replaced:
// a sustained source must still get frames, and an ordinary burst must still
// collapse into one.
//
// The source is a child process, not a timer in this file. A writer sharing the
// test's event loop stutters when the machine is loaded, and a stutter over
// 150 ms is exactly the gap the old debounce needed to look healthy — the test
// would then pass against the bug it exists to catch.

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { fetch } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { SPAWN_WAIT_BUDGET_MS, waitFor } = require('./helpers/wait.js');
const { tempDir } = require('./helpers/tmp.js');

// server/server.js's own two constants, quoted so the arithmetic below reads.
// Nothing here re-derives them: the assertions are written as inequalities with
// room on both sides, so they say "a frame came out during the source" rather
// than "a frame came out at 1000 ms".
const DEBOUNCE_MS = 150;
const MAX_DELAY_MS = 1000;

// The sustained source outlasts the wait that watches it, and is killed as soon
// as the wait is satisfied — so on a healthy board this costs about two ceilings
// and on a broken one it costs the budget and fails.
//
// It is written that way round because the first draft was not, and the suite
// said so. That draft ran the source for a fixed 3.5 s and asserted the first
// frame arrived inside 2 s; run alone it passed on Windows and on Linux, and in
// the full suite it failed on `the first frame arrived 2670 ms in`. Nothing was
// wrong with the board: two frames DID arrive while the source ran, and the
// machine — 554 suites in parallel — had simply not run the board's process for
// the first 2.6 s of them. That assertion measured the scheduler, which is the
// mistake helpers/wait.js was written about, so it is gone and the count is the
// whole check.
const SOURCE_MS = 2 * SPAWN_WAIT_BUDGET_MS;
// Two, because one is what the old debounce ALSO delivers: it pushes a single
// trailing frame once the source stops. Two frames with the source still
// running is the property that separates the two versions, and it is the reason
// the frames are counted before the source is killed rather than after.
const FRAMES_WANTED = 2;
// Well under the debounce, so every gap re-arms it: a 10 ms writer is 100
// events/s against the ~6.7/s the old debounce needed to fall silent, and the
// margin is deliberately that wide. Measured against the old debounce at 20 ms
// this test still failed, but on 1 frame rather than 0 — one delivery gap in
// 3.5 s was enough for the old timer to slip a frame out, and a check whose
// margin is one frame is a flake waiting for a loaded machine.
const SOURCE_INTERVAL_MS = 10;

const backlogText = [
  '# Backlog',
  '',
  '## T-0001 · Major · A task',
  '- type: feature',
  '- status: ready',
  '- created: 2026-01-01 00:00:00',
  '- closed: —',
  '- briefs: T-0001-01',
  '',
  'Description.',
  '',
].join('\n');

const briefText = (note) => `# T-0001-01 · a brief\n\n${note}\n\n## Acceptance criteria\n- [ ] it works\n`;

const activeServers = [];
const activeSources = [];

afterEach(async () => {
  while (activeSources.length) activeSources.pop().stop();
  while (activeServers.length) await activeServers.pop().stop();
});

/** A throwaway project with a backlog, one brief, and a board serving it. */
async function boardOnProject() {
  const root = tempDir('briefboard-broadcast-test-');
  const briefDir = path.join(root, 'doc', 'brief');
  fs.mkdirSync(briefDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), backlogText);
  const brief = path.join(briefDir, 'T-0001-01-a-brief.md');
  fs.writeFileSync(brief, briefText('first'));
  const server = await startBoard(root);
  activeServers.push(server);
  return { root, briefDir, brief, server };
}

/**
 * An SSE connection that records WHEN each `changed` frame arrived, not only how
 * many there were. The timing is the subject here: a count alone cannot tell a
 * frame pushed during the source from the trailing one that arrives after it,
 * and the trailing frame is the one the old debounce also delivered.
 */
async function openSse(baseUrl) {
  const res = await fetch(`${baseUrl}/events`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const at = [];
  let pending = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) if (line.startsWith('data: changed ')) at.push(Date.now());
      }
    } catch {
      /* cancelled by close() below */
    }
  })();
  return {
    /** Frame arrival times, in order. */
    times: () => at.slice(),
    count: () => at.length,
    /** Resolves once one more frame has arrived; fails on the shared budget. */
    async next(what = 'a board frame') {
      const from = at.length;
      await waitFor(() => (at.length > from ? true : null), SPAWN_WAIT_BUDGET_MS, what);
    },
    close: () => reader.cancel().catch(() => {}),
  };
}

/**
 * A sustained event source in its own process: it rewrites one brief every
 * `intervalMs` for `durationMs`, sleeping with Atomics.wait so the spacing does
 * not depend on a loaded machine's timers.
 */
function startSource(file, { intervalMs = SOURCE_INTERVAL_MS, durationMs = SOURCE_MS } = {}) {
  const code = `
    const fs = require('node:fs');
    const [file, interval, duration] = process.argv.slice(1);
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const end = Date.now() + Number(duration);
    let n = 0;
    while (Date.now() < end) {
      fs.writeFileSync(file, '# T-0001-01 · a brief\\n\\nedit ' + n++ + '\\n\\n## Acceptance criteria\\n- [ ] it works\\n');
      Atomics.wait(wait, 0, 0, Number(interval));
    }
  `;
  const proc = spawn(process.execPath, ['-e', code, file, String(intervalMs), String(durationMs)], {
    stdio: 'ignore',
  });
  const source = {
    stop: () => {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    },
  };
  activeSources.push(source);
  return source;
}

// =====================================================================
describe('the broadcast debounce has a maximum delay (T-0461)', () => {
  it('a source that never pauses still gets frames pushed while it runs', async () => {
    const { brief, server } = await boardOnProject();
    const sse = await openSse(server.baseUrl);
    try {
      // The control. Without it, a board that never pushed a frame at all would
      // fail the assertion below for a reason that has nothing to do with the
      // ceiling — which is the shape of half the false reds in this suite.
      fs.writeFileSync(brief, briefText('a healthy edit'));
      await sse.next('the board to push a frame for an ordinary brief edit');

      // Let the control's own frame land before the count is taken, so a late
      // one cannot be mistaken below for a frame the source earned.
      await new Promise((resolve) => setTimeout(resolve, MAX_DELAY_MS + DEBOUNCE_MS));
      const before = sse.count();

      const source = startSource(brief);
      let during;
      try {
        // What the old code did here, and it did not depend on the machine:
        // every write re-armed a 150 ms timer that never fired, so nothing at
        // all came out until the source stopped — and the source outlasts this
        // wait, so against that version the wait spends its budget and the test
        // fails with the message below.
        await waitFor(
          () => (sse.count() - before >= FRAMES_WANTED ? true : null),
          SPAWN_WAIT_BUDGET_MS,
          `${FRAMES_WANTED} frames from a board under a source that writes every ${SOURCE_INTERVAL_MS} ms ` +
            `and never pauses (the ceiling is ${MAX_DELAY_MS} ms)`,
        );
      } finally {
        during = sse.times().slice(before);
        source.stop();
      }

      // Every frame counted arrived before the source was told to stop, which is
      // the whole claim: the channel is not silent for as long as the source
      // lasts. How SOON each came is the machine's business, not the board's.
      assert.ok(
        during.length >= FRAMES_WANTED,
        `a continuous source got ${during.length} frames out of the board while it ran`,
      );
    } finally {
      sse.close();
    }
  });

  it('an ordinary burst still collapses into a single frame', async () => {
    const { briefDir, brief, server } = await boardOnProject();
    const sse = await openSse(server.baseUrl);
    try {
      fs.writeFileSync(brief, briefText('a healthy edit'));
      await sse.next('the board to push a frame for an ordinary brief edit');
      const before = sse.count();

      // The burst the ceiling must NOT split: 40 briefs written as fast as this
      // process can write them, which is the shape of a checkout or an archive
      // rotation and is over in single-digit milliseconds — three orders of
      // magnitude inside the ceiling.
      for (let i = 0; i < 40; i++) {
        fs.writeFileSync(path.join(briefDir, `T-00${20 + i}-01-b.md`), briefText(`burst ${i}`));
      }
      await sse.next('the board to push a frame for the burst');

      // Long enough that a second frame would have arrived if the burst had been
      // split: the debounce is 150 ms and the ceiling 1000 ms.
      await new Promise((resolve) => setTimeout(resolve, MAX_DELAY_MS + 4 * DEBOUNCE_MS));
      assert.strictEqual(
        sse.count() - before,
        1,
        'a burst that fits inside the ceiling must still coalesce into exactly one frame',
      );
    } finally {
      sse.close();
    }
  });
});
