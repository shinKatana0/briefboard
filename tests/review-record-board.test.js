'use strict';

// The board's half of the review record (T-0419): /api/board carries, for a
// card in Review, what its record (T-0384) covers — so the marker on the card
// can be drawn without the page reading doc/brief/*.md, which it cannot do, and
// without hashing a criterion's text, which it has no synchronous way to do.
//
// The assertion that matters is not that the numbers are some particular
// numbers: it is that they are THE SAME numbers `node tools/task.mjs
// review-record` prints. Two readings of one record that disagree would be
// worse than one reading, so the two are held against each other here rather
// than each against a count written out by hand (T-0401's rule, applied to a
// reading instead of to a rule).
//
// The second half is the cache. The board's payload used to depend on
// doc/backlog.md alone; the coverage in it depends on the brief files too, and
// a brief edited under a written row is exactly the change that makes a row
// stale while moving nothing in the backlog at all.
//
// Runs against a real server process pointed at a throwaway AGENTBOARD_ROOT.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fetch } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { waitFor, SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
// Requiring this registers the pacing hook every file of blocking spawnSync
// tests needs (CONTRIBUTING.md, T-0311).
const { runCli, runCliAsync, makeTmpRoot, briefDir, add, addBrief } = require('./helpers/task-cli.js');

const CRITERIA = [
  'the marker says how much of the criteria the record covers',
  'a stale row cannot be read as a verdict',
  'nothing in the UI writes a row',
];

// How many control edits the watcher test times before it dares put a deadline
// on the edit it is actually about. Three, because one measurement cannot show
// its own spread and the whole point is to find out what this machine is doing
// right now; more would only lengthen the one test in this file that waits.
const CONTROL_EDITS = 3;
// What the measured control is multiplied by to bound the real edit, and the
// smallest budget that multiplication may produce.
//
// Measured on 2026-08-27 against a real board, timing the moment the brief
// epoch in its ETag moved after a brief file changed: idle, n=20, min 10.9 ms,
// p50 20.8 ms, max 22.7 ms; under 192 concurrent node start-ups, n=20, min
// 9.0 ms, p50 20.0 ms, max 26.5 ms; the same again over an atomic rename, n=15,
// max 27.1 ms. Not one event was missed in 55 edits.
//
// The number those runs establish is not any of those milliseconds — it is the
// SPREAD: within a single run the slowest notice was under 3x the fastest, and
// heavy load moved the whole distribution by about a fifth. So a control edit
// taken seconds earlier on the same board is a fair predictor of the next one,
// and 50x it is roughly seventeen times the worst spread ever observed here.
// The floor covers the case where the controls come back at the polling
// granularity and the multiplication would otherwise produce a budget smaller
// than a single HTTP round trip.
const WATCH_BUDGET_FACTOR = 50;
const WATCH_BUDGET_FLOOR_MS = 2000;

const activeServers = [];

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
});

function briefText(criteria, note = '') {
  // The note sits above the heading, where extractCriteria() never looks, so an
  // edit that changes only this line changes the file and no criterion.
  return `# a brief\n\n${note}\n\n## Acceptance criteria\n${criteria.map((c) => `- [ ] ${c}\n`).join('')}`;
}

function writeCriteria(root, file, criteria, note = '') {
  fs.writeFileSync(file, briefText(criteria, note));
}

/**
 * The same edit, arriving at doc/brief/ as one atomic rename.
 *
 * fs.writeFileSync truncates and then writes, so a watcher can be told about
 * the file while it is empty and a board that reads it in that window sees a
 * brief with no criteria — a real state, and the wrong subject for a test about
 * whether a change is noticed at all. The temporary file is written OUTSIDE the
 * watched directory, so the only event doc/brief/ ever sees is the finished
 * file arriving.
 */
function replaceBrief(root, file, criteria, note = '') {
  const tmp = path.join(root, 'brief.tmp');
  fs.writeFileSync(tmp, briefText(criteria, note));
  fs.renameSync(tmp, file);
}

/** A card sitting in `review` with one brief, in a throwaway root. */
function cardInReview(criteria = CRITERIA) {
  const root = makeTmpRoot();
  const id = add(root, ['--type', 'feature', '--priority', 'Major', '--title', 'A card to review']);
  addBrief(root, id, 'the-slug');
  // The template the CLI wrote is replaced by criteria this test can edit; the
  // file keeps the name the card links it under.
  writeCriteria(root, path.join(briefDir(root), `${id}-01-the-slug.md`), criteria);
  for (const status of ['open', 'ready', 'in_progress', 'review']) {
    const res = runCli(root, ['status', id, status]);
    assert.strictEqual(res.status, 0, `status ${status} failed: ${res.stderr}`);
  }
  return { root, id, brief: `${id}-01`, briefFile: path.join(briefDir(root), `${id}-01-the-slug.md`) };
}

function row(root, id, criterion, verdict, reasoning, ...evidence) {
  const res = runCli(root, [
    'review-record', id,
    '--criterion', String(criterion),
    '--verdict', verdict,
    '--reasoning', reasoning,
    ...evidence.flatMap((e) => ['--evidence', e]),
  ]);
  assert.strictEqual(res.status, 0, `review-record failed: ${res.stderr}`);
}

async function boardCard(server, id) {
  const res = await fetch(`${server.baseUrl}/api/board`);
  const body = await res.json();
  return body.tasks.find((t) => t.id === id);
}

/** What the CLI's own JSON says, totalled over the card's briefs. */
async function cliTotals(root, id) {
  const res = await runCliAsync(root, ['review-record', id, '--json']);
  assert.strictEqual(res.status, 0, `review-record --json failed: ${res.stderr}`);
  const out = JSON.parse(res.stdout);
  const readable = out.briefs.filter((b) => !b.unreadable);
  const sum = (fn) => readable.reduce((n, b) => n + fn(b), 0);
  return {
    records: out.records,
    rows: out.rows,
    unreadable: out.unreadable,
    criteria: sum((b) => b.criteria),
    covered: sum((b) => b.covered),
    stale: sum((b) => b.stale.length),
    uncovered: sum((b) => b.uncovered.length),
    unevidenced: sum((b) => b.unevidenced.length),
    briefsUnread: out.briefs.length - readable.length,
    unattached: sum((b) => b.unattached) + out.foreign.length,
  };
}

describe('the board reads the review record the CLI reads (T-0419)', () => {
  it('a card with no record says so, and says how many criteria are waiting', async () => {
    const { root, id } = cardInReview();
    const server = await startBoard(root);
    activeServers.push(server);
    const card = await boardCard(server, id);
    assert.deepStrictEqual(card.review, await cliTotals(root, id));
    // The one number a reviewer needs before anything else: nothing recorded,
    // three criteria that carry no row.
    assert.strictEqual(card.review.records, 0);
    assert.strictEqual(card.review.criteria, 3);
    assert.strictEqual(card.review.uncovered, 3);
  });

  it('a partly written record, a verdict on nothing and a stale row all agree with the CLI', async () => {
    const { root, id, briefFile } = cardInReview();
    row(root, id, 1, 'satisfied', 'the run is named in the session log', 'session:s-1');
    row(root, id, 2, 'satisfied', 'the report says so');
    // No evidence at all: allowed, and recorded AS SUCH rather than as a
    // verdict like the one above it.
    row(root, id, 3, 'not-satisfied', 'the endpoint is still there');
    // ...and now criterion 2's text changes, so that row judged text that is gone.
    writeCriteria(root, briefFile, [CRITERIA[0], CRITERIA[1] + ', at any width', CRITERIA[2]]);

    const server = await startBoard(root);
    activeServers.push(server);
    const card = await boardCard(server, id);
    assert.deepStrictEqual(card.review, await cliTotals(root, id));
    // Spelled out as well, so a change that moved BOTH readings the same wrong
    // way would still be caught here.
    assert.strictEqual(card.review.covered, 2, 'the stale row must not count as coverage');
    assert.strictEqual(card.review.stale, 1);
    assert.strictEqual(card.review.uncovered, 0);
    assert.strictEqual(card.review.unevidenced, 1, 'a verdict resting on nothing is reported as such');
  });

  it('a brief with no file is counted, never folded in as zero criteria', async () => {
    const { root, id, briefFile } = cardInReview();
    row(root, id, 1, 'satisfied', 'read in the diff', 'git:task/T-0001');
    fs.rmSync(briefFile);
    const server = await startBoard(root);
    activeServers.push(server);
    const card = await boardCard(server, id);
    assert.deepStrictEqual(card.review, await cliTotals(root, id));
    assert.strictEqual(card.review.briefsUnread, 1);
    // The trap: 0 of 0 covered reads as a fully reviewed card.
    assert.strictEqual(card.review.criteria, 0);
    assert.strictEqual(card.review.covered, 0);
  });

  it('only a card in review carries the summary at all', async () => {
    const { root, id } = cardInReview();
    const other = add(root, ['--type', 'feature', '--priority', 'Major', '--title', 'Not in review']);
    const server = await startBoard(root);
    activeServers.push(server);
    assert.ok((await boardCard(server, id)).review, 'the card in review has no summary');
    assert.strictEqual((await boardCard(server, other)).review, undefined);
  });
});

describe('an edited brief reaches the board that is already open (T-0419)', () => {
  // The cache this has to defeat: /api/board is served out of a cache keyed on
  // doc/backlog.md's mtime+size, and answers a matching If-None-Match with 304
  // without reading anything. Editing a criterion changes neither — and it is
  // the edit that makes a written row stale, which is the one state the marker
  // must not get wrong.
  //
  // Two claims live in that sentence and only one of them needs a clock
  // (T-0453). That a board which has already answered reports the NEW reading
  // is a property of the code, with nothing about time in it: the first test
  // forces the rebuild through the input /api/board stats on the request
  // itself — the backlog — and so waits for nothing at all. That the board
  // notices the brief file BY ITSELF is a property of the operating system's
  // watcher; it is asserted in the second test, which is the only one here with
  // a deadline in it.
  //
  // They used to be one test, and it made the staleness assertion only after
  // waiting for the watcher. Under the suite's own concurrency that wait is
  // where it died — the assertion about the code was never reached, and a run
  // that should have said "the watcher stopped noticing" said nothing at all.

  it('a criterion edited under a written row turns the row stale on the board that already answered', async () => {
    const { root, id, briefFile } = cardInReview();
    row(root, id, 1, 'satisfied', 'read in the diff', 'git:task/T-0001');
    const server = await startBoard(root);
    activeServers.push(server);

    const before = await fetch(`${server.baseUrl}/api/board`);
    const etag = before.headers.get('etag');
    assert.strictEqual((await before.json()).tasks.find((t) => t.id === id).review.covered, 1);
    // That reading is now cached, which is what makes the next one evidence: a
    // summary computed once and kept would still say `covered: 1` below.
    //
    // And the ETag carries a component no change to doc/backlog.md can move.
    // Asserted here because it is the seam the watcher test drives; take it out
    // of boardEtag() and a brief edit can invalidate nothing at all.
    assert.match(etag, /-b\d+"$/, `the board ETag carries no brief component: ${etag}`);

    // The row now judges text that is gone.
    writeCriteria(root, briefFile, [CRITERIA[0] + ', at any width', CRITERIA[1], CRITERIA[2]]);

    // ...and the rebuild is forced through the backlog, which /api/board stats
    // on every request. Nothing here waits: when the CLI has exited the file has
    // moved, so the next response is computed instead of served from the cache.
    const unrelated = await runCliAsync(root, [
      'add', '--type', 'feature', '--priority', 'Major', '--title', 'An unrelated card',
    ]);
    assert.strictEqual(unrelated.status, 0, `add failed: ${unrelated.stderr}`);

    const card = await boardCard(server, id);
    assert.strictEqual(card.review.stale, 1, 'the rebuild reused the criteria it had already read instead of the ones on disk');
    assert.strictEqual(card.review.covered, 0, 'the row still counts as coverage of text that is gone');
    assert.deepStrictEqual(card.review, await cliTotals(root, id));

    // And the pre-edit ETag is not answered 304 with the reading the edit
    // invalidated.
    const conditional = await fetch(`${server.baseUrl}/api/board`, { headers: { 'If-None-Match': etag } });
    assert.strictEqual(conditional.status, 200);
    assert.strictEqual((await conditional.json()).tasks.find((t) => t.id === id).review.stale, 1);
  });

  it('the board notices a brief file changing under it, and that alone moves its ETag', async () => {
    const { root, id, briefFile } = cardInReview();
    row(root, id, 1, 'satisfied', 'read in the diff', 'git:task/T-0001');
    const server = await startBoard(root);
    activeServers.push(server);

    const backlog = path.join(root, 'doc', 'backlog.md');
    const stamp = fs.statSync(backlog);

    /** One reading of the open board: its brief epoch, its ETag and this card. */
    const read = async () => {
      const res = await fetch(`${server.baseUrl}/api/board`);
      const body = await res.json();
      const etag = res.headers.get('etag');
      const m = /-b(\d+)"$/.exec(etag);
      assert.ok(m, `the board ETag carries no brief component: ${etag}`);
      return { epoch: Number(m[1]), etag, card: body.tasks.find((t) => t.id === id) };
    };

    const first = await read();
    assert.strictEqual(first.card.review.covered, 1);

    // The control. Each of these edits the brief file and nothing else, leaving
    // every criterion exactly as it was, and times how long this board — on this
    // machine, at this moment, under whatever else the suite is running — takes
    // to notice.
    //
    // It is what the deadline below is made of, and it is also the one thing
    // that tells the two failures apart. Controls that time out say no directory
    // event reached this board at all — the machine, or a watcher that is not
    // attached; controls noticed in milliseconds followed by a real edit that is
    // not say the watcher stopped noticing THIS change, which is the subject.
    // Both readings have been produced on purpose: dropping the watcher gives
    // the first, caching a brief's criteria gives the second.
    const noticedMs = [];
    for (let i = 0; i < CONTROL_EDITS; i++) {
      const seen = (await read()).epoch;
      const started = Date.now();
      replaceBrief(root, briefFile, CRITERIA, `control edit ${i + 1}`);
      const after = await waitFor(
        async () => {
          const now = await read();
          return now.epoch !== seen ? now : null;
        },
        SPAWN_WAIT_BUDGET_MS,
        `the board to notice control edit ${i + 1} in doc/brief/ — a control that times out means ` +
          'no directory event reached this board at all, either because the machine delivered none ' +
          'or because the board is no longer watching'
      );
      noticedMs.push(Date.now() - started);
      // The epoch moving must not move the reading: these edits changed no
      // criterion, so a `stale` here would be the counter talking, not the text.
      assert.strictEqual(after.card.review.covered, 1, 'an edit that left every criterion alone changed the reading');
      assert.strictEqual(after.card.review.stale, 0);
    }

    // Sized from the three lines above and from nothing typed today (T-0372,
    // T-0430). A board starved by thirteen concurrent test files is slow at the
    // controls too and is given a larger budget for it; an idle one gets a small
    // budget and still passes, because what is being waited for takes about
    // twenty milliseconds. Capped at the budget every other wait in this suite
    // already runs under, so this can never become the longest wait in the file.
    const budgetMs = Math.min(
      SPAWN_WAIT_BUDGET_MS,
      Math.max(WATCH_BUDGET_FLOOR_MS, Math.max(...noticedMs) * WATCH_BUDGET_FACTOR)
    );

    // The subject: one criterion's text changes under a row already written
    // against it, and nothing else in the project moves.
    replaceBrief(root, briefFile, [CRITERIA[0] + ', at any width', CRITERIA[1], CRITERIA[2]], 'the real edit');

    const card = await waitFor(
      async () => {
        const now = await read();
        return now.card && now.card.review.stale === 1 ? now.card : null;
      },
      budgetMs,
      'the board to notice the edited criterion — the control edits before it were noticed in ' +
        `${noticedMs.join(', ')} ms on this machine in this run`
    );
    assert.strictEqual(card.review.covered, 0, 'the row still counts as coverage of text that is gone');

    // The backlog did not move, so nothing about the file the cache is keyed on
    // explains the new answer.
    const after = fs.statSync(backlog);
    assert.strictEqual(after.mtimeMs, stamp.mtimeMs);
    assert.strictEqual(after.size, stamp.size);

    // And the conditional request is answered, not short-circuited to 304 with
    // the reading the edit invalidated.
    const conditional = await fetch(`${server.baseUrl}/api/board`, { headers: { 'If-None-Match': first.etag } });
    assert.strictEqual(conditional.status, 200);
    assert.strictEqual((await conditional.json()).tasks.find((t) => t.id === id).review.stale, 1);
  });

  it('and an unchanged board still answers a conditional request with 304', async () => {
    // The other half: the ETag must not become a value that changes on its own,
    // which would turn every conditional request into a full board.
    const { root, id } = cardInReview();
    const server = await startBoard(root);
    activeServers.push(server);
    const first = await fetch(`${server.baseUrl}/api/board`);
    await first.json();
    const etag = first.headers.get('etag');
    for (let i = 0; i < 3; i++) {
      const again = await fetch(`${server.baseUrl}/api/board`, { headers: { 'If-None-Match': etag } });
      assert.strictEqual(again.status, 304, `request ${i + 1} was not answered 304`);
    }
    assert.ok(id);
  });
});
