'use strict';

// Tests for tools/task.mjs -- the CLI agents use to edit doc/backlog.md / doc/brief/.
// Moving a task through the statuses, and what may not move.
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
const { parseBacklog, STATUSES, REVIEW_VERDICT_HEADING } = require('../server/parser.js');
const {
  CLI_PATH,
  runCli,
  makeTmpRoot,
  backlogPath,
  readTasks,
  add,
  addBrief,
} = require('./helpers/task-cli.js');

describe('task.mjs status', () => {
  // Walk a task through the full lifecycle graph (server/parser.js TRANSITIONS) and
  // assert each legal step lands and sets `closed` correctly. The old test iterated
  // STATUSES in array order, which is no longer a legal path (done -> cancelled is
  // not a transition); this follows the actual graph instead.
  it('supports the full legal lifecycle path and sets closed accordingly', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Lifecycle task']);
    addBrief(root, id, 'some-brief'); // needed before it can ever go to ready

    const path = ['open', 'ready', 'in_progress', 'review', 'done'];
    for (const status of path) {
      const res = runCli(root, ['status', id, status]);
      assert.strictEqual(res.status, 0, `transition to ${status} failed: ${res.stderr}`);
      assert.match(res.stdout, new RegExp(`${id} -> ${status}`));

      const [t] = readTasks(root);
      assert.strictEqual(t.status, status);
      if (status === 'done') {
        assert.match(t.closed, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      } else {
        assert.strictEqual(t.closed, '');
      }
    }
  });

  it('sets closed when a task is cancelled from a non-terminal status', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'To be cancelled']);
    const res = runCli(root, ['status', id, 'cancelled']); // backlog -> cancelled is legal
    assert.strictEqual(res.status, 0, res.stderr);
    const [t] = readTasks(root);
    assert.strictEqual(t.status, 'cancelled');
    assert.match(t.closed, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('clears closed again after force-reopening a done task', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Reopen me']);
    addBrief(root, id, 'brief');
    for (const s of ['open', 'ready', 'in_progress', 'review', 'done']) runCli(root, ['status', id, s]);
    assert.notStrictEqual(readTasks(root)[0].closed, '');

    // done is terminal in the graph, so reopening requires --force.
    const res = runCli(root, ['status', id, 'in_progress', '--force']);
    assert.strictEqual(res.status, 0, res.stderr);
    const [t] = readTasks(root);
    assert.strictEqual(t.status, 'in_progress');
    assert.strictEqual(t.closed, '');
  });

  it('rejects an illegal transition, exits non-zero, and leaves backlog.md unchanged', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'No skipping']);
    const before = fs.readFileSync(backlogPath(root), 'utf8');
    // backlog -> ready is not a legal transition (must go through open first).
    const res = runCli(root, ['status', id, 'ready']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /ERROR/);
    assert.match(res.stderr, /backlog -> ready/);
    assert.strictEqual(readTasks(root)[0].status, 'backlog'); // unchanged
    assert.strictEqual(fs.readFileSync(backlogPath(root), 'utf8'), before); // file untouched
  });

  // T-0141. The path a person actually walks: a card is pulled into Open, the
  // answer turns out to be "not now", it goes back down, and later comes up
  // again — none of which may cost anything already written.
  it('open -> backlog puts a card back, and the trip loses neither brief nor description', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Pulled in by mistake', '--desc', 'What was decided so far.']);
    addBrief(root, id, 'the-brief');
    assert.strictEqual(runCli(root, ['status', id, 'open']).status, 0);

    const back = runCli(root, ['status', id, 'backlog']);
    assert.strictEqual(back.status, 0, back.stderr);
    assert.match(back.stdout, new RegExp(`${id} -> backlog`));

    let [t] = readTasks(root);
    assert.strictEqual(t.status, 'backlog');
    assert.strictEqual(t.closed, '', 'backlog is not a closing status');
    assert.deepStrictEqual(t.briefs, [`${id}-01`]);
    assert.strictEqual(t.description, 'What was decided so far.');

    // ...and it is a card in the backlog again, not a special one: the ordinary
    // way out still works.
    assert.strictEqual(runCli(root, ['status', id, 'open']).status, 0);
    [t] = readTasks(root);
    assert.strictEqual(t.status, 'open');
  });

  it('there is no way back out of ready — that step was deliberately left alone', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Already briefed']);
    addBrief(root, id, 'brief');
    for (const s of ['open', 'ready']) assert.strictEqual(runCli(root, ['status', id, s]).status, 0);
    const before = fs.readFileSync(backlogPath(root), 'utf8');

    for (const target of ['backlog', 'open']) {
      const res = runCli(root, ['status', id, target]);
      assert.notStrictEqual(res.status, 0, `ready -> ${target} must stay illegal`);
      assert.match(res.stderr, new RegExp(`ready -> ${target}`));
    }
    assert.strictEqual(fs.readFileSync(backlogPath(root), 'utf8'), before);
  });

  // T-0391. A same-status write must touch nothing. What used to stand here was
  // `backlog -> backlog`, the one status where `closed` is '' on both sides - so
  // it asserted the no-op in the only case where the bug could not show, and
  // could not fail. These cover the statuses where `closed` is written.
  //
  // Why the stamp is doctored to an older date instead of running `done` twice
  // and comparing: today() has second granularity, so two calls in the same
  // second write the same string and an overwrite is invisible. A card closed on
  // an earlier day is what actually loses information, and it is what a retry
  // after a lock timeout meets.
  const OLD_STAMP = '2020-01-02 03:04:05';

  // Rewrite the one task's closing stamp in place, in the shape the CLI writes
  // it, so that re-serializing the file cannot change a byte by itself.
  function setClosed(root, stamp) {
    const file = backlogPath(root);
    const text = fs.readFileSync(file, 'utf8');
    const patched = text.replace(/^- closed: .*$/m, `- closed: ${stamp}`);
    assert.notStrictEqual(patched, text, 'fixture found no closed stamp to rewrite');
    fs.writeFileSync(file, patched);
    assert.strictEqual(readTasks(root)[0].closed, stamp);
  }

  function walkTo(root, id, target) {
    for (const s of ['open', 'ready', 'in_progress', 'review', 'done']) {
      const res = runCli(root, ['status', id, s]);
      assert.strictEqual(res.status, 0, `transition to ${s} failed: ${res.stderr}`);
      if (s === target) return;
    }
  }

  // The whole file, not just the one field: a no-op that leaves `closed` alone
  // but bumps `reworked`, or rewrites anything else on the card, is still a
  // write nobody asked for.
  function assertNoOp(root, id, status, res, before) {
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`${id} already ${status} \\(unchanged\\)`));
    assert.doesNotMatch(res.stdout, new RegExp(`${id} -> ${status}`), 'a no-op must not announce a transition');
    assert.strictEqual(readTasks(root)[0].status, status);
    assert.strictEqual(fs.readFileSync(backlogPath(root), 'utf8'), before, 'backlog.md was rewritten by a no-op');
  }

  it('re-issuing done on a done card keeps the closing stamp it already had', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Closed last week']);
    addBrief(root, id, 'brief');
    walkTo(root, id, 'done');
    setClosed(root, OLD_STAMP);
    const before = fs.readFileSync(backlogPath(root), 'utf8');

    const res = runCli(root, ['status', id, 'done']); // the retry after a lock timeout
    assertNoOp(root, id, 'done', res, before);
    assert.strictEqual(readTasks(root)[0].closed, OLD_STAMP, 'the closing date was overwritten with today');
  });

  it('re-issuing cancelled on a cancelled card keeps the closing stamp it already had', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Dropped last week']);
    assert.strictEqual(runCli(root, ['status', id, 'cancelled']).status, 0); // backlog -> cancelled is legal
    setClosed(root, OLD_STAMP);
    const before = fs.readFileSync(backlogPath(root), 'utf8');

    const res = runCli(root, ['status', id, 'cancelled']);
    assertNoOp(root, id, 'cancelled', res, before);
    assert.strictEqual(readTasks(root)[0].closed, OLD_STAMP, 'the closing date was overwritten with today');
  });

  it('a same-status write in an open status touches nothing and says so', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Idempotent']);
    addBrief(root, id, 'brief');

    for (const status of ['backlog', 'in_progress']) {
      if (status !== 'backlog') walkTo(root, id, status);
      const before = fs.readFileSync(backlogPath(root), 'utf8');
      const res = runCli(root, ['status', id, status]);
      assertNoOp(root, id, status, res, before);
      assert.strictEqual(readTasks(root)[0].closed, '', `${status} is not a closing status`);
    }
  });

  // The card's third question, answered in tools/task.mjs: --force means "bypass
  // the lifecycle graph", a same-status write crosses no edge of that graph, and
  // the only date --force could write is today's - which is not the date anybody
  // correcting a wrong stamp has in mind. A wrong `- closed:` line is edited
  // where it lives.
  it('--force does not re-close an already-closed card', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Forced retry']);
    addBrief(root, id, 'brief');
    walkTo(root, id, 'done');
    setClosed(root, OLD_STAMP);
    const before = fs.readFileSync(backlogPath(root), 'utf8');

    const res = runCli(root, ['status', id, 'done', '--force']);
    assertNoOp(root, id, 'done', res, before);
    assert.strictEqual(readTasks(root)[0].closed, OLD_STAMP);
    assert.doesNotMatch(res.stderr, /WARNING/, 'nothing was forced: there is no transition here');
  });

  it('--force allows an illegal transition and prints a WARNING to stderr', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Force me']);
    // backlog -> review is illegal; --force permits it but shouts.
    const res = runCli(root, ['status', id, 'review', '--force']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stderr, /WARNING: forced transition backlog -> review \(bypasses lifecycle graph\)/);
    assert.strictEqual(readTasks(root)[0].status, 'review');
  });

  it('refuses to move a task to ready when it has no briefs (via a legal open -> ready path)', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'No briefs yet']);
    runCli(root, ['status', id, 'open']); // legal, so the ready check is what fires next
    const res = runCli(root, ['status', id, 'ready']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /ERROR/);
    assert.match(res.stderr, /brief/);
    assert.strictEqual(readTasks(root)[0].status, 'open'); // unchanged
  });

  it('refuses to move a task to ready without a brief even with --force', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'No brief, forced']);
    // --force bypasses the transition graph but NOT the "ready requires a brief" invariant.
    const res = runCli(root, ['status', id, 'ready', '--force']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /ERROR/);
    assert.match(res.stderr, /brief/);
    assert.strictEqual(readTasks(root)[0].status, 'backlog'); // unchanged
  });

  it('allows moving to ready once a brief is attached (via open)', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Has a brief']);
    addBrief(root, id, 'the-brief');
    runCli(root, ['status', id, 'open']);
    const res = runCli(root, ['status', id, 'ready']);
    assert.strictEqual(res.status, 0);
    assert.strictEqual(readTasks(root)[0].status, 'ready');
  });

  it('fails with a non-zero exit code for a non-existent task id', () => {
    const root = makeTmpRoot();
    add(root, ['--title', 'Only task']); // creates T-0001, so T-0099 does not exist
    const res = runCli(root, ['status', 'T-0099', 'open']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /ERROR/);
  });

  it('fails with a non-zero exit code for a status not in STATUSES', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Task']);
    const res = runCli(root, ['status', id, 'not_a_real_status']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /ERROR/);
    assert.strictEqual(readTasks(root)[0].status, 'backlog'); // unchanged
  });
});

// T-0302. Priority used to be settable only on `add` — the moment the least is
// known about a task — so re-triaging one meant hand-editing the task header,
// the line parseBacklog is strictest about.
describe('task.mjs priority (T-0302)', () => {
  const STAMP = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}`;

  /** The task as the CLI itself reads it back — i.e. through parseBacklog, not through a grep. */
  function showTask(root, id) {
    const res = runCli(root, ['show', id, '--full']);
    assert.strictEqual(res.status, 0, `show failed: ${res.stderr}`);
    return JSON.parse(res.stdout);
  }

  it('changes the priority, and the new value survives the round-trip through the file', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Filed in a hurry', '--priority', 'Minor']);

    const res = runCli(root, ['priority', id, 'Critical']);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`${id} priority: Minor -> Critical`));
    assert.strictEqual(showTask(root, id).priority, 'Critical');
  });

  it('accepts every one of the five, in both directions', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Up and down', '--priority', 'Medium']);
    for (const p of ['Blocker', 'Critical', 'Major', 'Medium', 'Minor']) {
      const res = runCli(root, ['priority', id, p]);
      assert.strictEqual(res.status, 0, `${p} refused: ${res.stderr}`);
      assert.strictEqual(showTask(root, id).priority, p);
    }
  });

  // The trace is the half of this task that was actually argued about: a card
  // that silently becomes Critical reads, a week later, as though it always was.
  it('records the change in the description, naming both values and the date', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Re-triaged', '--priority', 'Minor', '--desc', 'What the card says.']);

    assert.strictEqual(runCli(root, ['priority', id, 'Major']).status, 0);

    const { description } = showTask(root, id);
    assert.match(description, /^### Priority changes$/m);
    assert.match(description, new RegExp(String.raw`^Minor -> Major \(${STAMP}\)$`, 'm'));
    // The fixture must not be able to prove this on its own: the text the task
    // was filed with is still there, so what the assertion above found was
    // appended rather than written over the description (T-0098).
    assert.match(description, /^What the card says\.$/m);
  });

  it('appends a second change under the same heading instead of replacing the first', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Twice re-triaged', '--priority', 'Minor']);

    assert.strictEqual(runCli(root, ['priority', id, 'Major']).status, 0);
    assert.strictEqual(runCli(root, ['priority', id, 'Blocker']).status, 0);

    const { description } = showTask(root, id);
    const headings = description.split('\n').filter((l) => l.trim() === '### Priority changes');
    assert.strictEqual(headings.length, 1, 'one section, as `note` keeps one Worker report');
    assert.match(description, new RegExp(String.raw`^Minor -> Major \(${STAMP}\)$`, 'm'));
    assert.match(description, new RegExp(String.raw`^Major -> Blocker \(${STAMP}\)$`, 'm'));
  });

  // Setting what is already set changed nothing, so it records nothing: a line
  // reading `Major -> Major` is noise in the one place that has to stay readable.
  it('setting the value it already has is not an error and writes nothing at all', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Already there', '--priority', 'Major']);
    const before = fs.readFileSync(backlogPath(root), 'utf8');

    const res = runCli(root, ['priority', id, 'Major']);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`${id} priority: Major \\(unchanged\\)`));
    assert.strictEqual(fs.readFileSync(backlogPath(root), 'utf8'), before, 'the file is untouched');
    assert.doesNotMatch(showTask(root, id).description, /Priority changes/);
  });

  it('refuses a value outside the five, names them, and leaves the file byte-identical', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Untouched', '--priority', 'Minor']);
    const before = fs.readFileSync(backlogPath(root), 'utf8');

    const res = runCli(root, ['priority', id, 'Extreme']);

    assert.strictEqual(res.status, 1, `accepted: ${res.stdout}`);
    assert.match(res.stderr, /ERROR: priority must be one of: Blocker, Critical, Major, Medium, Minor/);
    assert.match(res.stderr, /usage: node tools\/task\.mjs priority T-0007 </);
    assert.strictEqual(fs.readFileSync(backlogPath(root), 'utf8'), before);
  });

  // A bare `priority` and a `priority T-0001` are two different mistakes, and
  // used to be one message about a value the reader never reached (T-0273).
  it('a missing value and a missing task are answered separately', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Untouched']);

    const noArgs = runCli(root, ['priority']);
    const noValue = runCli(root, ['priority', id]);

    assert.strictEqual(noArgs.status, 1, noArgs.stdout);
    assert.strictEqual(noValue.status, 1, noValue.stdout);
    assert.match(noArgs.stderr, /ERROR: priority needs the task/);
    assert.match(noValue.stderr, /ERROR: priority must be one of/);
    assert.notStrictEqual(noArgs.stderr, noValue.stderr);
  });

  // There is no transition graph here, so there is nothing to force — and a
  // flag that silently does nothing is worse than one that is refused (T-0220).
  it('takes no flags: --force is refused rather than quietly ignored', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'No forcing', '--priority', 'Minor']);
    const before = fs.readFileSync(backlogPath(root), 'utf8');

    const res = runCli(root, ['priority', id, 'Blocker', '--force']);

    assert.strictEqual(res.status, 1, `accepted: ${res.stdout}`);
    assert.match(res.stderr, /priority has no flag --force/);
    assert.match(res.stderr, /priority takes no flags/);
    assert.strictEqual(fs.readFileSync(backlogPath(root), 'utf8'), before);
  });

  it('refuses a task id that does not exist, the way status refuses one', () => {
    const root = makeTmpRoot();
    add(root, ['--title', 'Only task']); // T-0001, so T-0099 does not exist
    const res = runCli(root, ['priority', 'T-0099', 'Major']);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /ERROR: task T-0099 not found/);
  });

  it('is listed in the CLI header usage block, where the others are documented', () => {
    const header = fs.readFileSync(CLI_PATH, 'utf8').split('*/')[0];
    assert.match(header, /node tools\/task\.mjs priority T-0007 </);
  });
});

describe('task.mjs status — dependency gate (T-0087)', () => {
  // Walks a task to `ready` (brief attached, open first) so the only thing left
  // in the way of in_progress is its dependency list.
  function readyTask(root, title) {
    const id = add(root, ['--title', title]);
    addBrief(root, id, 'brief');
    runCli(root, ['status', id, 'open']);
    runCli(root, ['status', id, 'ready']);
    return id;
  }

  it('refuses ready -> in_progress while a prerequisite is unfinished, listing it with its status', () => {
    const root = makeTmpRoot();
    const dep = add(root, ['--title', 'Prerequisite']);
    const id = readyTask(root, 'Dependent');
    runCli(root, ['depends', id, dep]);
    const before = fs.readFileSync(backlogPath(root), 'utf8');

    const res = runCli(root, ['status', id, 'in_progress']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /ERROR/);
    assert.match(res.stderr, new RegExp(`${dep} \\(backlog\\)`));
    assert.match(res.stderr, /--force/);
    assert.strictEqual(readTasks(root).find((t) => t.id === id).status, 'ready');
    assert.strictEqual(fs.readFileSync(backlogPath(root), 'utf8'), before); // file untouched
  });

  it('lists every unfinished prerequisite, each with its own status', () => {
    const root = makeTmpRoot();
    const depA = add(root, ['--title', 'Prereq A']);
    const depB = add(root, ['--title', 'Prereq B']);
    runCli(root, ['status', depB, 'open']);
    const id = readyTask(root, 'Dependent');
    runCli(root, ['depends', id, `${depA},${depB}`]);

    const res = runCli(root, ['status', id, 'in_progress']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, new RegExp(`${depA} \\(backlog\\)`));
    assert.match(res.stderr, new RegExp(`${depB} \\(open\\)`));
  });

  it('lets the transition through once the prerequisite is done', () => {
    const root = makeTmpRoot();
    const dep = readyTask(root, 'Prerequisite');
    for (const s of ['in_progress', 'review', 'done']) runCli(root, ['status', dep, s]);
    const id = readyTask(root, 'Dependent');
    runCli(root, ['depends', id, dep]);

    const res = runCli(root, ['status', id, 'in_progress']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(readTasks(root).find((t) => t.id === id).status, 'in_progress');
  });

  it('a cancelled prerequisite does not block either', () => {
    const root = makeTmpRoot();
    const dep = add(root, ['--title', 'Prerequisite']);
    runCli(root, ['status', dep, 'cancelled']);
    const id = readyTask(root, 'Dependent');
    runCli(root, ['depends', id, dep]);

    const res = runCli(root, ['status', id, 'in_progress']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(readTasks(root).find((t) => t.id === id).status, 'in_progress');
  });

  it('--force performs the transition but shouts about the unfinished dependencies', () => {
    const root = makeTmpRoot();
    const dep = add(root, ['--title', 'Prerequisite']);
    const id = readyTask(root, 'Dependent');
    runCli(root, ['depends', id, dep]);

    const res = runCli(root, ['status', id, 'in_progress', '--force']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stderr, new RegExp(`WARNING: forced start of ${id} with unfinished dependencies: ${dep} \\(backlog\\)`));
    assert.strictEqual(readTasks(root).find((t) => t.id === id).status, 'in_progress');
  });

  it('does not gate anything but ready -> in_progress: briefing and rework stay open', () => {
    const root = makeTmpRoot();
    const dep = add(root, ['--title', 'Prerequisite']);
    // ready itself is reachable with the prerequisite still open - understanding
    // the dependency is what refinement is for.
    const id = add(root, ['--title', 'Dependent']);
    addBrief(root, id, 'brief');
    runCli(root, ['depends', id, dep]);
    runCli(root, ['status', id, 'open']);
    assert.strictEqual(runCli(root, ['status', id, 'ready']).status, 0);

    // review -> in_progress is rework of a task already started, not a start.
    runCli(root, ['status', id, 'in_progress', '--force']);
    runCli(root, ['status', id, 'review']);
    const res = runCli(root, ['status', id, 'in_progress']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(!/unfinished dependencies/.test(res.stderr));
  });

  it('a task with no dependencies starts exactly as before', () => {
    const root = makeTmpRoot();
    const id = readyTask(root, 'Independent');
    assert.strictEqual(runCli(root, ['status', id, 'in_progress']).status, 0);
  });
});

// T-0348. `status` is the OTHER way a card leaves review — the board's /rework
// and /done are covered in tests/server.test.js — and a record kept by only one
// of the two paths is a record nobody can read. These run the real CLI against a
// real backlog file, so what is asserted is the line on disk.
describe('task.mjs status — the review exit is recorded (T-0348)', () => {
  // A card walked as far as `review`, with a verdict written on it the way a
  // reviewer would.
  function reviewedTask(root, title) {
    const id = add(root, ['--title', title]);
    addBrief(root, id, 'brief');
    for (const s of ['open', 'ready', 'in_progress', 'review']) runCli(root, ['status', id, s]);
    runCli(root, ['note', id, '--section', 'Review verdict', '--text', 'Back it goes.']);
    return id;
  }

  it('review -> in_progress writes the round down', () => {
    const root = makeTmpRoot();
    const id = reviewedTask(root, 'Sent back');
    assert.strictEqual(readTasks(root)[0].reworked, null, 'nothing recorded before it moves');

    assert.strictEqual(runCli(root, ['status', id, 'in_progress']).status, 0);
    assert.strictEqual(readTasks(root)[0].reworked, 1);
    assert.match(
      fs.readFileSync(backlogPath(root), 'utf8'),
      /^- reworked: 1$/m,
      'and the line is really in the file'
    );

    // Round two, back to review and back out again.
    runCli(root, ['status', id, 'review']);
    runCli(root, ['status', id, 'in_progress']);
    assert.strictEqual(readTasks(root)[0].reworked, 2);
  });

  // The half that makes the record readable: without it, a card accepted first
  // time is indistinguishable from a card in a backlog written before T-0348.
  it('review -> done stamps the count it leaves with, so 0 is a statement', () => {
    const root = makeTmpRoot();
    const id = reviewedTask(root, 'Accepted first time');
    assert.strictEqual(runCli(root, ['status', id, 'done']).status, 0);

    const [t] = readTasks(root);
    assert.strictEqual(t.reworked, 0);
    assert.match(fs.readFileSync(backlogPath(root), 'utf8'), /^- reworked: 0$/m);
  });

  it('review -> cancelled stamps it too', () => {
    const root = makeTmpRoot();
    const id = reviewedTask(root, 'Dropped');
    runCli(root, ['status', id, 'cancelled']);
    assert.strictEqual(readTasks(root)[0].reworked, 0);
  });

  // The whole point, end to end and through the real file: a verdict amended in
  // place — the shape of T-0285 and T-0296 — is not a second round.
  it('a verdict amended after acceptance does not turn into a rework round', () => {
    const root = makeTmpRoot();
    const id = reviewedTask(root, 'Amended in place');
    runCli(root, ['status', id, 'done']);
    // The reviewer comes back and appends a correction under a SECOND heading of
    // the same name, without the card ever going back to a worker.
    runCli(root, ['note', id, '--section', 'Review verdict', '--text', 'Correction: already merged.']);

    const [t] = readTasks(root);
    const headings = t.description
      .split('\n')
      .filter((line) => line.trim() === REVIEW_VERDICT_HEADING).length;
    assert.strictEqual(headings, 2, 'the fixture must really carry two verdict headings');
    assert.strictEqual(t.reworked, 0, 'and the record still says it was never sent back');

    // `show` is where a human reads it, and the round must be absent there:
    // it is only reported above 1.
    const shown = JSON.parse(runCli(root, ['show', id]).stdout);
    assert.ok(!('round' in shown), `no round should be reported: ${JSON.stringify(shown.round)}`);
  });

  // A card that never reached review has nothing to record, and must not gain a
  // line — that is what keeps an existing backlog from being rewritten.
  it('a transition that is not an exit from review records nothing', () => {
    const root = makeTmpRoot();
    const id = add(root, ['--title', 'Never reviewed']);
    addBrief(root, id, 'brief');
    for (const s of ['open', 'ready', 'in_progress']) runCli(root, ['status', id, s]);
    assert.strictEqual(readTasks(root)[0].reworked, null);
    assert.ok(!/- reworked/.test(fs.readFileSync(backlogPath(root), 'utf8')));
  });
});
