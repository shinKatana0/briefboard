'use strict';

// Tests for tools/task.mjs -- the CLI agents use to edit doc/backlog.md / doc/brief/.
// summary: the counts an external supervisor acts on.
// Run with: npm test
//
// Each test runs the CLI as a real child process (node tools/task.mjs ...) against a
// throwaway AGENTBOARD_ROOT, so the project doc/backlog.md and doc/brief/ are never
// touched. Assertions check both what the CLI does (stdout, exit code) and the
// resulting doc/backlog.md (via parseBacklog).
//
// One of several files, because one file for the whole CLI reached 651.5s of a 706s
// run here while every test in this suite runs under a 120s bound -- which node 22
// applies to the FILE and node 24 does not, so CI cancelled it and nothing here said
// a word (T-0335). What these files share -- runCli, the throwaway root, the pacing
// hook -- is in tests/helpers/task-cli.js.

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { STATUSES } = require('../server/parser.js');
const {
  runCli,
  makeTmpRoot,
  scopedBacklog: buildScopedBacklog,
} = require('./helpers/task-cli.js');

describe('task.mjs summary (T-0304)', () => {
  let fixture;

  function scopedBacklog() {
    // Build the fixture through the real CLI once. Each case still gets an
    // independent copy, including cases that change task status or review history.
    fixture ??= buildScopedBacklog();
    const root = makeTmpRoot();
    fs.cpSync(path.join(fixture, 'doc'), path.join(root, 'doc'), { recursive: true });
    return root;
  }

  function doc(root, args = []) {
    const res = runCli(root, ['summary', '--json', ...args]);
    assert.strictEqual(res.status, 0, `summary failed: ${res.stderr}`);
    return JSON.parse(res.stdout);
  }

  it('counts every status, and they sum to total — cancelled included', () => {
    const root = scopedBacklog();
    const d = doc(root);
    assert.strictEqual(d.total, 8);
    const sum = STATUSES.reduce((n, s) => n + d[s], 0);
    assert.strictEqual(sum, d.total, `the status counts sum to ${sum}, not to ${d.total}`);
    assert.strictEqual(d.cancelled, 1, 'the cancelled task fell out of the counts');
    assert.strictEqual(d.done, 1);
    assert.strictEqual(d.ready, 4);
    assert.strictEqual(d.in_progress, 1);
  });

  // Taken from STATUSES rather than from seven literals, so a status added to
  // the lifecycle later cannot silently vanish from the document.
  it('carries one key per status in STATUSES, plus the cross-cutting fields', () => {
    const root = scopedBacklog();
    assert.deepStrictEqual(
      Object.keys(doc(root)),
      // `reworked` joined the cross-cutting fields in T-0343, beside `blocked`
      // and for the same reason: it is a fact ABOUT the tasks counted by status,
      // not an eighth status.
      ['scope', 'total', ...STATUSES, 'blocked', 'runnable', 'reworked', 'complete']
    );
  });

  it('blocked is the same call runnable makes, and crosses the status counts', () => {
    const root = scopedBacklog();
    const d = doc(root);
    // T-0003 (open prerequisite) and T-0006 (an id nobody carries) — both also
    // counted under `ready`, which is not double-counting: the status counts
    // alone sum to total, and this is a fact about them.
    assert.strictEqual(d.blocked, 2);
    const blockedByList = JSON.parse(runCli(root, ['list', '--json']).stdout).tasks.filter(
      (t) => t.blockedBy.length > 0
    );
    assert.deepStrictEqual(blockedByList.map((t) => t.id), ['T-0003', 'T-0006']);
    assert.strictEqual(d.blocked, blockedByList.length, 'summary and list disagree about what is blocked');
  });

  it('runnable is the ids runnable prints, in the backlog order', () => {
    const root = scopedBacklog();
    const fromCommand = JSON.parse(runCli(root, ['runnable', '--json']).stdout).tasks.map((t) => t.id);
    assert.deepStrictEqual(doc(root).runnable, fromCommand);
    assert.deepStrictEqual(doc(root).runnable, ['T-0001', 'T-0004']);
  });

  // The shape changed in T-0310 (a flat list could not tell an AND query from an
  // OR one); what this test holds is T-0304's own claim, that the document says
  // what it was an answer to. The distinction itself is tested in that block.
  it('scope echoes the query the answer belongs to', () => {
    const root = scopedBacklog();
    assert.deepStrictEqual(doc(root).scope, { labels: [], labelQuery: 'every task' });
    assert.deepStrictEqual(doc(root, ['--label', 'p']).scope, { labels: [['p']], labelQuery: 'p' });
  });

  // The decision that looks like a bug until you have thought about a typo'd
  // label: vacuous truth would let `--label phase4` read as "phase 4 is done".
  it('an empty scope is total 0 and NOT complete', () => {
    const root = scopedBacklog();
    const d = doc(root, ['--label', 'nobody-carries-this']);
    assert.strictEqual(d.total, 0);
    assert.strictEqual(d.complete, false, 'an empty scope was reported as a finished one');
    assert.strictEqual(STATUSES.reduce((n, s) => n + d[s], 0), 0);
  });

  it('a scope whose tasks are all done or cancelled is complete', () => {
    const root = scopedBacklog();
    assert.strictEqual(runCli(root, ['labels', 'T-0007', 'closed-scope']).status, 0);
    assert.strictEqual(doc(root, ['--label', 'closed-scope']).complete, true);
    assert.strictEqual(runCli(root, ['labels', 'T-0005', 'closed-scope']).status, 0);
    const both = doc(root, ['--label', 'closed-scope']);
    assert.strictEqual(both.total, 2);
    assert.strictEqual(both.complete, true, 'a cancelled task is closed and does not hold a scope open');
    // One task that is not closed is enough to take it back.
    assert.strictEqual(runCli(root, ['labels', 'T-0001', 'closed-scope']).status, 0);
    assert.strictEqual(doc(root, ['--label', 'closed-scope']).complete, false);
  });

  it('refuses --status with the usage line and a non-zero exit', () => {
    const root = scopedBacklog();
    const res = runCli(root, ['summary', '--status', 'ready']);
    assert.strictEqual(res.status, 1, `summary accepted --status: ${res.stdout}`);
    assert.match(res.stderr, /ERROR: summary has no flag --status/);
    assert.match(res.stderr, /usage: node tools\/task\.mjs summary/);
    assert.strictEqual(res.stdout, '', 'a refused summary printed a document anyway');
  });

  // ---------- cards that went back after review (T-0343) ----------
  //
  // Reported the way `blocked` is: cross-cutting, counted beside the statuses
  // rather than as one of them. The round itself is derived in parser.js and
  // asserted there; what these check is that `summary` surfaces it, and that it
  // does so WITHOUT a threshold — "went back at least once" is definitional, and
  // a number like 3 chosen here would bound one population and be justified by
  // another.
  describe('reworked (T-0343)', () => {
    // The one way a round is recorded: the review session appends this section.
    function verdict(root, id, text = 'Sent back.') {
      const res = runCli(root, ['note', id, '--section', 'Review verdict', '--text', text]);
      assert.strictEqual(res.status, 0, `note failed: ${res.stderr}`);
    }

    // A status change that must land, for the fixtures below that move a card
    // through a real review round rather than only writing headings on it.
    function cliOk(root, args) {
      const res = runCli(root, args);
      assert.strictEqual(res.status, 0, `${args.join(' ')} failed: ${res.stderr}`);
    }

    it('a backlog where nothing was ever reviewed reports none', () => {
      const root = scopedBacklog();
      assert.deepStrictEqual(doc(root).reworked, []);
    });

    // The case the naive `verdicts + 1` gets wrong, and the reason it is worth a
    // test of its own: T-0007 in this fixture is `done`, and one verdict on a
    // closed card is the verdict that ACCEPTED it. It ended a round; it did not
    // begin one, and a report that named it would name every card ever accepted.
    it('a task accepted on its first review is not reworked', () => {
      const root = scopedBacklog();
      verdict(root, 'T-0007', 'Accepted and merged.');
      assert.deepStrictEqual(doc(root).reworked, []);
    });

    it('a task still in work after a verdict is reworked', () => {
      const root = scopedBacklog();
      verdict(root, 'T-0008'); // in_progress
      assert.deepStrictEqual(doc(root).reworked, ['T-0008']);
    });

    // T-0348 rewrote this fixture, and the rewrite is the point. Writing two
    // verdict HEADINGS on a card is not sending it back — it is what a reviewer
    // does when amending a verdict in place, and calling that a rework is the
    // over-count T-0348 exists to end. So the card is now really sent back: a
    // `status ... in_progress` out of review, then back to review, then accepted.
    // T-0008 rather than the fixture's `done` card, and with no --force: forcing
    // a closed task back open skips the `review -> in_progress` edge entirely,
    // which is the edge that IS the rework. T-0008 is `in_progress`, so it walks
    // the real round — submitted, sent back, submitted again, accepted.
    it('a task sent back once and then accepted stays reworked', () => {
      const root = scopedBacklog();
      cliOk(root, ['status', 'T-0008', 'review']);
      verdict(root, 'T-0008', 'Back it goes.');
      cliOk(root, ['status', 'T-0008', 'in_progress']); // the round this counts
      cliOk(root, ['status', 'T-0008', 'review']);
      verdict(root, 'T-0008', 'Accepted this time.');
      cliOk(root, ['status', 'T-0008', 'done']);
      assert.deepStrictEqual(doc(root).reworked, ['T-0008']);
    });

    // The other half of the same fixture, and the case the card was filed for:
    // the same two verdict headings, with the card never leaving review for a
    // worker, is NOT a rework (T-0348).
    it('a verdict amended in place is not a rework', () => {
      const root = scopedBacklog();
      verdict(root, 'T-0007', 'Accepted and merged.');
      verdict(root, 'T-0007', 'Correction: the branch was already in main.');
      assert.deepStrictEqual(doc(root).reworked, []);
    });

    // No threshold, asserted rather than asserted-about: a card on its SECOND
    // round is reported exactly like one on its fifth. If somebody adds a
    // minimum, the first of these goes red.
    it('one round back is enough, and more rounds do not change that', () => {
      const root = scopedBacklog();
      verdict(root, 'T-0008', 'Round one.');
      assert.deepStrictEqual(doc(root).reworked, ['T-0008'], 'a threshold above 1 has been invented');
      verdict(root, 'T-0008', 'Round two.');
      verdict(root, 'T-0008', 'Round three.');
      assert.deepStrictEqual(doc(root).reworked, ['T-0008']);
    });

    // The human-readable half. It is printed only when there is something to
    // print, so a project where nothing was reworked reads as it always did.
    it('the text output names them, and stays silent when there are none', () => {
      const root = scopedBacklog();
      const quiet = runCli(root, ['summary']);
      assert.strictEqual(quiet.status, 0, quiet.stderr);
      assert.doesNotMatch(quiet.stdout, /reworked/);

      verdict(root, 'T-0008');
      const loud = runCli(root, ['summary']);
      assert.strictEqual(loud.status, 0, loud.stderr);
      assert.match(loud.stdout, /reworked 1: T-0008/);
    });
  });

  // T-0304 had --all decide whether the archive was in scope here, and printed
  // the archived-tasks note when it was not. T-0310 took the flag away and made
  // the archive unconditional: a finished scope was printing the document a
  // mistyped label prints. The counting rules above are untouched by that; the
  // archive half lives in the T-0310 block below.
});
