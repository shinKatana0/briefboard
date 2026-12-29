'use strict';

// T-0488 (Track B, B-04). BriefBoard could say that a criterion was found
// satisfied, on what evidence, and when — and not by whom; and "a person looked
// at this and approved it" had no durable representation at all. This file is
// about the record that fixes both, and about the four things it must not
// quietly become.
//
// The assertions that matter are not the round trip:
//   - an unnamed actor is REFUSED and nothing is written, because a decision
//     attributed to a person who did not make it is worse than an unattributed
//     one — and the source is scanned for the fallbacks that would infer one;
//   - a decision, a review row and an evidence entry are told apart by what the
//     READERS return, both ways round, not by how the files look;
//   - recording a decision leaves doc/backlog.md byte-identical, so it is not a
//     second route by which a status could move;
//   - nothing model-driven can write one, asserted by scanning for the path —
//     with a positive control, because a scanner that finds nothing anywhere is
//     not a guard (T-0182).
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DECISION_TYPES,
  SUBJECT_KINDS,
  DECISION_KEYS,
  DECISIONS_BASENAME,
  decisionsPathFor,
  buildDecisionRecord,
  appendDecision,
  readDecisions,
} = require('../server/decisions.js');
const {
  REVIEW_ROW_KEYS,
  buildReviewRow,
  appendReviewRow,
  parseReviewRecords,
  parseBacklog,
} = require('../server/parser.js');
const { stripProse } = require('./helpers/js-source.js');
const { tempDir } = require('./helpers/tmp.js');
// Requiring this registers the pacing hook every file of blocking spawnSync
// tests needs (CONTRIBUTING.md, T-0311).
const { runCli, runCliAsync, makeTmpRoot, backlogPath, readTasks, add } = require('./helpers/task-cli.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Keeps a lock file as fresh as a live holder's would be. withFileLock (T-0488)
 * steals a lock whose file is older than LOCK_STALE_MS (10 s), and a spawned
 * node reaches its first instruction up to 6.73 s later under a loaded machine
 * (T-0271) — a full suite runs about twenty files at once. Without this, a
 * stamp-then-spawn test's lock can age out from under it before the child even
 * looks, and a case that wanted a refusal gets a steal instead (T-0207, T-0500).
 */
function keepFresh(lockPath) {
  const timer = setInterval(() => {
    const now = new Date();
    try {
      fs.utimesSync(lockPath, now, now);
    } catch {
      /* released or stolen: whatever the reader answered is already decided */
    }
  }, 1000);
  return () => clearInterval(timer);
}

const ROOT = path.join(__dirname, '..');

const decisionsOf = (root) => decisionsPathFor(backlogPath(root));

/** A root with one task in it, which is what a `task:` subject needs to exist. */
function rootWithTask() {
  const root = makeTmpRoot();
  const id = add(root, ['--title', 'A thing somebody decides about']);
  return { root, id };
}

function record(root, args) {
  return runCli(root, ['decision-record', ...args]);
}

function decide(root, args) {
  const res = record(root, args);
  assert.strictEqual(res.status, 0, `decision-record failed: ${res.stderr}`);
  return res.stdout.trim();
}

// ---------------------------------------------------------------------------

describe('the gap this card fills is still the gap (T-0488)', () => {
  // The premise, checked rather than quoted. If either of these ever fails, the
  // card's specification is what is wrong, and that is worth knowing before any
  // of the tests below are believed.
  it('a review row carries no actor — not in the keys, and not in a written row', () => {
    assert.ok(!REVIEW_ROW_KEYS.includes('actor'), 'a review row has an actor field now');
    const row = buildReviewRow({
      brief: 'T-0007-01',
      criterion: 1,
      hash: 'deadbeef',
      verdict: 'satisfied',
      reasoning: 'because',
      evidence: [{ type: 'session', ref: 's-1' }],
      reviewed: '2026-08-28 10:00:00',
    });
    assert.ok(!('actor' in row), 'buildReviewRow writes an actor');
    // And no key of it is one a person could put a name in: the row says what
    // was found and when, and nothing about who found it.
    assert.deepStrictEqual(Object.keys(row).sort(), [...REVIEW_ROW_KEYS].sort());
  });

  it('nothing else in the tree writes a human decision', () => {
    // The store this card adds is the only one. The scan is over the shipped
    // source, and its positive control is the file it does find below.
    // server/server.js joined the list with T-0509's `POST /api/decision`, which
    // calls this very function rather than writing a record of its own.
    const found = [];
    for (const dir of ['server', 'tools', 'ui', 'bin']) {
      const at = path.join(ROOT, dir);
      if (!fs.existsSync(at)) continue;
      for (const name of fs.readdirSync(at)) {
        if (!/\.(js|mjs|html)$/.test(name)) continue;
        const rel = `${dir}/${name}`;
        const text = stripProse(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { emptyStrings: true });
        if (text.includes('appendDecision')) found.push(rel);
      }
    }
    assert.deepStrictEqual(found.sort(), ['server/decisions.js', 'server/server.js', 'tools/task.mjs']);
  });
});

describe('a decision is written and read back whole (T-0488)', () => {
  it('actor, timestamp, subject kind and id, type, reason and context all survive', () => {
    const { root, id } = rootWithTask();
    decide(root, [
      '--subject',
      `task:${id}`,
      '--actor',
      'Vlad K',
      '--type',
      'approve',
      '--reason',
      'read the diff myself',
      '--context',
      'doc/brief/T-0001-01-thing.md',
    ]);

    const { decisions, unreadable } = readDecisions(backlogPath(root));
    assert.strictEqual(unreadable, 0);
    assert.strictEqual(decisions.length, 1);
    const d = decisions[0];
    assert.strictEqual(d.actor, 'Vlad K');
    assert.deepStrictEqual(d.subject, { kind: 'task', id });
    assert.strictEqual(d.type, 'approve');
    assert.strictEqual(d.reason, 'read the diff myself');
    assert.strictEqual(d.context, 'doc/brief/T-0001-01-thing.md');
    assert.match(d.recorded, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.deepStrictEqual(d.foreign, []);
  });

  it('the store is a sibling of the backlog, like the archive and the item store', () => {
    const root = makeTmpRoot();
    assert.strictEqual(path.basename(decisionsOf(root)), DECISIONS_BASENAME);
    assert.strictEqual(path.dirname(decisionsOf(root)), path.dirname(backlogPath(root)));
  });

  it('an optional field that was not given is absent rather than empty', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Vlad K', '--type', 'note']);
    const stored = JSON.parse(
      /```json\n([\s\S]*?)\n```/.exec(fs.readFileSync(decisionsOf(root), 'utf8'))[1]
    );
    assert.ok(!('reason' in stored), 'an absent reason was written as an empty one');
    assert.ok(!('context' in stored), 'an absent context was written as an empty one');
    // ...and the reader still answers about it, as '' rather than undefined.
    assert.strictEqual(readDecisions(backlogPath(root)).decisions[0].reason, '');
  });

  it('the subject can be a task OR an item, and an item id stays the producer\'s', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Vlad K', '--type', 'approve']);
    // Colons and all: an item id is opaque here, and splitting on the LAST one
    // would quietly rename the thing being decided about.
    decide(root, ['--subject', 'item:acme:incident-9', '--actor', 'Vlad K', '--type', 'reject']);

    const kinds = readDecisions(backlogPath(root)).decisions.map((d) => d.subject);
    assert.deepStrictEqual(kinds, [
      { kind: 'task', id },
      { kind: 'item', id: 'acme:incident-9' },
    ]);
    // Nothing about the item had to exist in this board for the decision to be
    // recorded — which is the point: B-07 decides about a producer's item.
    assert.ok(!fs.existsSync(path.join(root, 'doc', 'items.md')));
  });

  it('all three types are writable and nothing else is', () => {
    const { root, id } = rootWithTask();
    for (const type of DECISION_TYPES) {
      decide(root, ['--subject', `task:${id}`, '--actor', 'Vlad K', '--type', type]);
    }
    assert.deepStrictEqual(
      readDecisions(backlogPath(root)).decisions.map((d) => d.type),
      [...DECISION_TYPES]
    );
    for (const type of ['defer', 'dismiss', 'done', 'APPROVE', '']) {
      const before = fs.readFileSync(decisionsOf(root), 'utf8');
      const res = record(root, ['--subject', `task:${id}`, '--actor', 'Vlad K', '--type', type]);
      assert.strictEqual(res.status, 1, `--type ${JSON.stringify(type)} was accepted`);
      assert.match(res.stderr, /--type must be one of: approve, reject, note/);
      assert.strictEqual(fs.readFileSync(decisionsOf(root), 'utf8'), before, 'a refused type still wrote');
    }
  });
});

describe('the actor is given and never inferred (T-0488)', () => {
  it('a call that names nobody is refused, and nothing is written at all', () => {
    const { root, id } = rootWithTask();
    const backlogBefore = fs.readFileSync(backlogPath(root), 'utf8');

    const res = record(root, ['--subject', `task:${id}`, '--type', 'approve']);

    assert.strictEqual(res.status, 1, `an anonymous decision was accepted: ${res.stdout}`);
    assert.match(res.stderr, /--actor is required/);
    // The reason is NAMED, not just the flag: the message has to say why there
    // is no fallback, or the next reader adds one.
    assert.match(res.stderr, /never inferred/);
    assert.match(res.stderr, /usage: node tools\/task\.mjs decision-record/);
    assert.ok(!fs.existsSync(decisionsOf(root)), 'a refused decision created the store');
    assert.strictEqual(fs.readFileSync(backlogPath(root), 'utf8'), backlogBefore);
  });

  it('an empty or whitespace-only actor is not a name either', () => {
    const { root, id } = rootWithTask();
    for (const actor of ['', '   ']) {
      const res = record(root, ['--subject', `task:${id}`, '--actor', actor, '--type', 'approve']);
      assert.strictEqual(res.status, 1, `--actor ${JSON.stringify(actor)} was accepted`);
      assert.match(res.stderr, /--actor is required/);
      assert.ok(!fs.existsSync(decisionsOf(root)), 'a refused decision created the store');
    }
  });

  it('the refusal comes before every other complaint about the call', () => {
    // A call that is wrong in three ways is refused for the actor, because that
    // is the field this record exists for — a message about --type would send
    // the reader off to fix the wrong thing and leave the anonymity.
    const { root } = rootWithTask();
    const res = record(root, ['--subject', 'task:T-9999', '--type', 'defer', '--reason', 'x']);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /--actor is required/);
    assert.doesNotMatch(res.stderr, /--type must be one of/);
  });

  it('the writer has no way to look one up: no user name, no git, no environment', () => {
    // The claim is about an ABSENCE, so it is asserted over the source rather
    // than by running with a cleared environment — a fallback added tomorrow
    // would pass that run on a machine where the variable happens to be unset.
    const source = stripProse(fs.readFileSync(path.join(ROOT, 'server', 'decisions.js'), 'utf8'), {
      emptyStrings: true,
    });
    for (const needle of ['userInfo', 'process.env', 'hostname', 'execSync', 'spawnSync', 'execFileSync']) {
      assert.ok(!source.includes(needle), `server/decisions.js reaches ${needle}: an actor could be inferred`);
    }
    // emptyStrings is deliberately OFF here, unlike the scan above: the search
    // string itself is a string literal ("case 'decision-record'"), and blanking
    // string contents would blank that too, leaving indexOf nothing to find —
    // review-record.test.js's equivalent scan uses the same plain form.
    const cli = stripProse(fs.readFileSync(path.join(ROOT, 'tools', 'task.mjs'), 'utf8'));
    const start = cli.indexOf("case 'decision-record'");
    const end = cli.indexOf("case 'archive'", start);
    assert.ok(start !== -1 && end > start, 'the decision-record case block moved; this scan reads nothing');
    const block = cli.slice(start, end);
    for (const needle of ['userInfo', 'process.env', 'hostname', 'execSync']) {
      assert.ok(!block.includes(needle), `the decision-record case reaches ${needle}`);
    }
    // The positive control for the scan above: the same needle IS findable in
    // this CLI, so its absence from the block means something.
    assert.ok(cli.includes('process.env'), 'the scanner cannot see a needle the file plainly has');
  });
});

describe('the record is append-only (T-0488)', () => {
  it('a second decision on the same subject leaves the first readable, in order', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve', '--reason', 'first look']);
    const afterFirst = fs.readFileSync(decisionsOf(root), 'utf8');

    decide(root, [
      '--subject',
      `task:${id}`,
      '--actor',
      'Bob',
      '--type',
      'reject',
      '--reason',
      'supersedes the approval above',
    ]);
    const afterSecond = fs.readFileSync(decisionsOf(root), 'utf8');

    // The bytes of the first are still there, untouched, and the second was
    // added after them: superseding is a later record, never a rewrite.
    assert.ok(afterSecond.startsWith(afterFirst.replace(/\s+$/, '')), 'the first record was rewritten');
    const { decisions } = readDecisions(backlogPath(root));
    assert.deepStrictEqual(
      decisions.map((d) => [d.actor, d.type, d.reason]),
      [
        ['Ann', 'approve', 'first look'],
        ['Bob', 'reject', 'supersedes the approval above'],
      ]
    );
  });

  it('a field written by a version that knows more survives a read and a write', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve']);
    // A record from a briefboard that has one more field than this one.
    fs.appendFileSync(
      decisionsOf(root),
      '\n```json\n' +
        JSON.stringify(
          { actor: 'Cleo', subject: { kind: 'item', id: 'x' }, type: 'note', recorded: '2026-01-01 00:00:00', weather: 'rain' },
          null,
          2
        ) +
        '\n```\n'
    );

    const before = readDecisions(backlogPath(root)).decisions[1];
    assert.deepStrictEqual(before.foreign, ['weather'], 'the unknown key is not reported');
    assert.strictEqual(before.raw.weather, 'rain', 'the unknown VALUE is not readable');

    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'note']);

    const after = readDecisions(backlogPath(root)).decisions[1];
    assert.strictEqual(after.raw.weather, 'rain', 'a later write dropped a field it could not read');
    assert.strictEqual(readDecisions(backlogPath(root)).decisions.length, 3);
  });

  it('a block this version cannot parse is counted, never silently skipped', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve']);
    fs.appendFileSync(decisionsOf(root), '\n```json\n{ not json at all\n```\n');
    const { decisions, unreadable } = readDecisions(backlogPath(root));
    assert.strictEqual(decisions.length, 1);
    assert.strictEqual(unreadable, 1);
  });
});

// T-0505: the identical defect as server/items.js's parseFencedRecords() lived
// in this file's own scanner (now readDecisions() calling the shared
// parseFencedBlocks() in server/parser.js). A block truncated mid-write had no
// closing fence of its own, so the old scan ran past it and consumed a LATER,
// valid decision's closing fence instead — merging the two into one
// unreadable span and losing the later decision without a trace, even though
// appendDecision() had already returned it as recorded. This is the more
// severe half of the finding: it reaches the human decision record B-04 exists
// to make durable, including a named actor's `reject`.
describe('a block truncated mid-write does not swallow a later valid decision (T-0505)', () => {
  it('a decision recorded after a mid-write crash is readable, and the truncated remnant alone is counted unreadable', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve']);

    // Simulate the crash: cut the file inside the record's own JSON body,
    // before any closing fence line exists. The store is then appended to
    // again, exactly as an append-only store must keep working after a crash.
    const file = decisionsOf(root);
    const beforeCrash = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, beforeCrash.slice(0, beforeCrash.lastIndexOf('```json') + 20));

    decide(root, ['--subject', `task:${id}`, '--actor', 'Bob', '--type', 'reject']);
    assert.ok(fs.readFileSync(file, 'utf8').includes('Bob'), 'the post-crash decision was never written to disk');

    const { decisions, unreadable } = readDecisions(backlogPath(root));
    assert.deepStrictEqual(
      decisions.map((d) => [d.actor, d.type]),
      [['Bob', 'reject']],
      "Bob's reject was not read back after the truncation"
    );
    assert.strictEqual(unreadable, 1, 'the truncated remnant was not the only thing counted unreadable');
  });

  it('every decision recorded after the crash is readable, not just the one immediately following it', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve']);
    const file = decisionsOf(root);
    const beforeCrash = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, beforeCrash.slice(0, beforeCrash.lastIndexOf('```json') + 20));

    decide(root, ['--subject', `task:${id}`, '--actor', 'Bob', '--type', 'reject']);
    decide(root, ['--subject', `task:${id}`, '--actor', 'Cleo', '--type', 'note']);

    const { decisions, unreadable } = readDecisions(backlogPath(root));
    assert.deepStrictEqual(decisions.map((d) => d.actor), ['Bob', 'Cleo']);
    assert.strictEqual(unreadable, 1);
  });
});

describe('the unreadable count is honest: decisions.length + unreadable equals the fence-opens in the file (T-0505)', () => {
  const FENCE_OPEN = '```json';
  const FENCE_CLOSE = '```';

  function validBlock(actor) {
    const record = { actor, subject: { kind: 'item', id: 'x' }, type: 'note', recorded: '2026-01-01 00:00:00' };
    return `${FENCE_OPEN}\n${JSON.stringify(record, null, 2)}\n${FENCE_CLOSE}`;
  }

  // No closing fence anywhere in the block: the shape a crash mid-write
  // leaves, whichever point inside the JSON body it happened to hit.
  function truncatedBlock(actor) {
    const full = validBlock(actor);
    const closeAt = full.lastIndexOf(`\n${FENCE_CLOSE}`);
    return full.slice(0, closeAt - 10);
  }

  // Fences intact, JSON invalid — a hand-edit that broke the record without
  // touching either fence line a scanner keys off.
  function corruptJsonBlock() {
    return `${FENCE_OPEN}\n{ "not": "valid" json here\n${FENCE_CLOSE}`;
  }

  function countFenceOpens(text) {
    return text.split('\n').filter((line) => line.trim() === FENCE_OPEN).length;
  }

  const shapes = {
    'truncated at the head, followed by valid records': () =>
      [truncatedBlock('head'), validBlock('a'), validBlock('b')].join('\n\n'),
    'truncated in the middle, valid records on both sides': () =>
      [validBlock('a'), truncatedBlock('mid'), validBlock('b')].join('\n\n'),
    'truncated at the tail, nothing after it': () =>
      [validBlock('a'), validBlock('b'), truncatedBlock('tail')].join('\n\n'),
    'two truncated blocks, valid records around and between them': () =>
      [validBlock('a'), truncatedBlock('t1'), validBlock('b'), truncatedBlock('t2'), validBlock('c')].join('\n\n'),
    'fences intact, JSON corrupt': () => [validBlock('a'), corruptJsonBlock(), validBlock('b')].join('\n\n'),
    'a file with no fences at all': () => '# Decisions\n\nnothing fenced here.\n',
    'an empty file': () => '',
  };

  for (const [name, build] of Object.entries(shapes)) {
    it(`holds for: ${name}`, () => {
      const root = makeTmpRoot();
      const file = decisionsOf(root);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, build());

      const before = fs.readFileSync(file);
      const fenceOpens = countFenceOpens(before.toString('utf8'));

      const { decisions, unreadable } = readDecisions(backlogPath(root));
      const after = fs.readFileSync(file);

      assert.strictEqual(
        decisions.length + unreadable,
        fenceOpens,
        `decisions.length + unreadable did not equal the fence-opens in the file for: ${name}`
      );
      assert.ok(before.equals(after), `reading a damaged store rewrote it, for: ${name}`);
    });
  }
});

describe('writing a decision moves no status (T-0488)', () => {
  it('doc/backlog.md is byte-identical afterwards, and every status is where it was', () => {
    const { root, id } = rootWithTask();
    const other = add(root, ['--title', 'A second thing']);
    assert.strictEqual(runCli(root, ['status', id, 'open']).status, 0);

    const bytesBefore = fs.readFileSync(backlogPath(root), 'utf8');
    const statusesBefore = readTasks(root).map((t) => [t.id, t.status]);

    for (const type of DECISION_TYPES) {
      decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', type]);
    }
    decide(root, ['--subject', `task:${other}`, '--actor', 'Ann', '--type', 'approve']);

    assert.strictEqual(fs.readFileSync(backlogPath(root), 'utf8'), bytesBefore, 'the backlog was written to');
    assert.deepStrictEqual(readTasks(root).map((t) => [t.id, t.status]), statusesBefore);
    // The fixture has to have had statuses worth comparing, or the assertion
    // above is true of an empty list (T-0182).
    assert.deepStrictEqual(statusesBefore, [[id, 'open'], [other, 'backlog']]);
    assert.strictEqual(readDecisions(backlogPath(root)).decisions.length, 4);
  });

  it('the command has no route to a status: it never opens the backlog for writing', () => {
    // emptyStrings OFF for the same reason as the scan above: the case-block
    // marker is itself a string literal and must survive the strip.
    const cli = stripProse(fs.readFileSync(path.join(ROOT, 'tools', 'task.mjs'), 'utf8'));
    const start = cli.indexOf("case 'decision-record'");
    const end = cli.indexOf("case 'archive'", start);
    assert.ok(start !== -1 && end > start, 'the decision-record case block moved; this scan reads nothing');
    const block = cli.slice(start, end);
    for (const needle of ['withUpdate', 'updateBacklog', 'recordReviewExit', 'reworkRound']) {
      assert.ok(!block.includes(needle), `the decision-record case reaches ${needle}: it could move a status`);
    }
    // Positive control: the writers it must not have are plainly findable in the
    // same file, so their absence from the block is a fact about the block.
    assert.ok(cli.includes('withUpdate'), 'the scanner cannot see a needle the file plainly has');
    // And the module behind it never names the backlog writer either.
    const store = stripProse(fs.readFileSync(path.join(ROOT, 'server', 'decisions.js'), 'utf8'), {
      emptyStrings: true,
    });
    assert.ok(!store.includes('updateBacklog'), 'server/decisions.js can rewrite doc/backlog.md');
  });

  it('a decision about a task this board does not have is refused, not recorded', () => {
    const { root } = rootWithTask();
    const res = record(root, ['--subject', 'task:T-9999', '--actor', 'Ann', '--type', 'approve']);
    assert.strictEqual(res.status, 1, `a decision about nothing was recorded: ${res.stdout}`);
    assert.match(res.stderr, /task T-9999 not found/);
    // The call was well formed; the repository is not in that state, so no usage
    // line — the split every other refusal in this CLI follows.
    assert.doesNotMatch(res.stderr, /^usage:/m);
    assert.ok(!fs.existsSync(decisionsOf(root)));
  });

  it('but a decision about an ARCHIVED task is recorded: that is when they are made', () => {
    const { root, id } = rootWithTask();
    for (const to of ['open', 'cancelled']) assert.strictEqual(runCli(root, ['status', id, to]).status, 0);
    assert.strictEqual(runCli(root, ['archive']).status, 0);
    assert.strictEqual(readTasks(root).length, 0, 'the fixture did not archive anything');

    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'note', '--reason', 'closed without doing it']);
    assert.strictEqual(readDecisions(backlogPath(root)).decisions.length, 1);
  });
});

describe('a decision, a review row and an evidence entry are different things (T-0488)', () => {
  // The test is that the READERS return different shapes — not that the files
  // look different to a person.
  const decisionShape = () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve', '--context', 'a sentence']);
    return readDecisions(backlogPath(root)).decisions[0];
  };
  const reviewShape = () => {
    const row = buildReviewRow({
      brief: 'T-0007-01',
      criterion: 2,
      hash: 'deadbeef',
      verdict: 'satisfied',
      reasoning: 'because',
      evidence: [{ type: 'session', ref: 's-1' }],
      reviewed: '2026-08-28 10:00:00',
    });
    return parseReviewRecords(appendReviewRow('', 1, row)).flatMap((r) => r.rows)[0];
  };

  it('what each reader returns identifies which of the three it read', () => {
    const decision = decisionShape();
    const review = reviewShape();
    const evidence = review.evidence[0];

    // A decision is the only one with an actor and a typed subject.
    assert.ok('actor' in decision && 'subject' in decision);
    assert.ok(!('actor' in review) && !('subject' in review));
    assert.ok(!('actor' in evidence) && !('subject' in evidence));

    // A review row is the only one with a verdict against a criterion.
    for (const key of ['verdict', 'criterion', 'hash']) {
      assert.ok(key in review, `a review row lost ${key}`);
      assert.ok(!(key in decision), `a decision reads as a review row: it has ${key}`);
    }

    // An evidence entry is the only one with an epistemic class — and that is
    // the load-bearing half. A decision has no class because it is not an
    // observation: recording an approval must not manufacture one.
    assert.ok('class' in evidence && evidence.class === 'OBSERVED');
    assert.ok(!('class' in decision), 'a decision carries a trust class');
    assert.ok(!('class' in review));
  });

  it('a review row stored as a decision does not read as a decision', () => {
    const { root } = rootWithTask();
    fs.mkdirSync(path.dirname(decisionsOf(root)), { recursive: true });
    fs.writeFileSync(
      decisionsOf(root),
      '# Decisions\n\n```json\n' + JSON.stringify(reviewShape(), null, 2) + '\n```\n'
    );
    const d = readDecisions(backlogPath(root)).decisions[0];
    assert.strictEqual(d.type, null, 'a review verdict read as a decision type');
    assert.strictEqual(d.subject, null);
    assert.strictEqual(d.actor, '');
    // Nothing was dropped: the row is entirely foreign to this reader, which is
    // what "the reader returns a different thing" means here.
    for (const key of ['verdict', 'criterion', 'hash', 'reviewed']) {
      assert.ok(d.foreign.includes(key), `${key} was silently absorbed`);
    }
  });

  it('a decision stored as a review row does not read as a review row', () => {
    const decision = buildDecisionRecord({
      actor: 'Ann',
      subject: 'task:T-0007',
      type: 'approve',
      reason: 'looks right',
    });
    const description = '### Review record 1\n\n```json\n' + JSON.stringify(decision, null, 2) + '\n```';
    const row = parseReviewRecords(description).flatMap((r) => r.rows)[0];
    assert.strictEqual(row.verdict, null, 'a decision type read as a verdict');
    assert.strictEqual(row.criterion, null);
    assert.strictEqual(row.brief, '');
    assert.deepStrictEqual(row.evidence, [], 'a decision manufactured an evidence entry');
    for (const key of ['actor', 'subject', 'type', 'reason']) {
      assert.ok(row.foreign.includes(key), `${key} was silently absorbed`);
    }
  });

  it('a "class" planted in a stored decision is foreign and inert', () => {
    const { root } = rootWithTask();
    fs.mkdirSync(path.dirname(decisionsOf(root)), { recursive: true });
    fs.writeFileSync(
      decisionsOf(root),
      '# Decisions\n\n```json\n' +
        JSON.stringify(
          {
            actor: 'Ann',
            subject: { kind: 'item', id: 'x' },
            type: 'approve',
            recorded: '2026-01-01 00:00:00',
            class: 'OBSERVED',
          },
          null,
          2
        ) +
        '\n```\n'
    );
    const d = readDecisions(backlogPath(root)).decisions[0];
    assert.ok(!('class' in d), 'a planted class reached the read shape');
    assert.deepStrictEqual(d.foreign, ['class']);
    assert.strictEqual(d.raw.class, 'OBSERVED', 'and it is still visible where it was planted');
  });

  it('the two stores are two files: a decision never lands in doc/backlog.md', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve']);
    const backlog = fs.readFileSync(backlogPath(root), 'utf8');
    for (const needle of ['Ann', 'approve', 'decision']) {
      assert.ok(!backlog.includes(needle), `doc/backlog.md carries ${needle}`);
    }
    // ...and the backlog still parses to exactly the task it held.
    assert.deepStrictEqual(parseBacklog(backlog).map((t) => t.id), [id]);
  });
});

describe('nothing model-driven can write a decision (T-0488)', () => {
  const WRITERS = ['appendDecision', 'buildDecisionRecord'];
  const sourceFiles = () => {
    const files = [];
    for (const dir of ['server', 'tools', 'ui', 'bin']) {
      const at = path.join(ROOT, dir);
      if (!fs.existsSync(at)) continue;
      for (const name of fs.readdirSync(at)) {
        if (/\.(js|mjs|html)$/.test(name)) files.push(path.join(dir, name).replace(/\\/g, '/'));
      }
    }
    return files;
  };
  const mentions = (file, needle) =>
    stripProse(fs.readFileSync(path.join(ROOT, file), 'utf8'), { emptyStrings: true }).includes(needle);

  it('the scan finds a planted call, so its silence elsewhere means something', () => {
    const dir = tempDir('briefboard-decision-scan-');
    const planted = path.join(dir, 'planted.js');
    fs.writeFileSync(planted, 'appendDecision(backlog, fields);\n');
    assert.ok(
      stripProse(fs.readFileSync(planted, 'utf8'), { emptyStrings: true }).includes('appendDecision'),
      'the scanner cannot see a call it is pointed straight at'
    );
    const prose = path.join(dir, 'prose.js');
    fs.writeFileSync(prose, '// nothing here calls appendDecision\nconst m = "appendDecision";\n');
    assert.ok(!stripProse(fs.readFileSync(prose, 'utf8'), { emptyStrings: true }).includes('appendDecision'));
  });

  it('the writer is defined in one place, and reached from exactly two', () => {
    // T-0488 had one caller, the CLI, because there was no route at all. T-0509
    // added `POST /api/decision`, so there are two — and this list is what keeps
    // it at two: a third file appearing here is a second way to write the
    // record, which is what the original assertion was really about.
    const callers = sourceFiles().filter((file) => WRITERS.some((w) => mentions(file, w)));
    assert.deepStrictEqual(
      callers.sort(),
      ['server/decisions.js', 'server/server.js', 'tools/task.mjs'],
      'a decision is written somewhere other than the CLI subcommand and the one route'
    );
  });

  it('no AI module reaches the record at all — not to write it, not to read it', () => {
    // Reading included, for the review record's reason: a model that can read a
    // decision is one edit away from writing one, and neither file has any
    // reason to know the record exists.
    for (const file of ['server/acceptance-review.js', 'server/model.js']) {
      const text = stripProse(fs.readFileSync(path.join(ROOT, file), 'utf8'), { emptyStrings: true });
      for (const needle of [...WRITERS, 'readDecisions', 'decisions.js', 'decision-record']) {
        assert.ok(!text.includes(needle), `${file} names ${needle}: the record has a path it must not have`);
      }
    }
  });

  it('the page holds no piece of the store: whatever it does, it does through the route', () => {
    // T-0488 asserted this of the server too, because it had no route. T-0509
    // gave it one (`POST /api/decision`, tests/decision-api.test.js), and that
    // route is checked there for reaching appendDecision() and nothing else.
    // What is still worth holding closed is the PAGE: a browser that named the
    // store would be a second reader of doc/decisions.md with its own idea of
    // what a record is.
    const page = stripProse(fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8'), { emptyStrings: true });
    for (const needle of [...WRITERS, 'readDecisions', 'decisions.js', 'decision-record']) {
      assert.ok(!page.includes(needle), `ui/index.html names ${needle}`);
    }
  });

  it('the route is the server\'s only way in: it calls the store and never rewrites the backlog', () => {
    const board = stripProse(fs.readFileSync(path.join(ROOT, 'server', 'server.js'), 'utf8'), { emptyStrings: true });
    const calls = (board.match(/appendDecision\(/g) || []).length;
    assert.strictEqual(calls, 1, `server/server.js calls appendDecision() ${calls} times; the route is meant to be the only one`);
    const start = board.indexOf('function handleRecordDecision');
    assert.notStrictEqual(start, -1, 'server/server.js no longer defines handleRecordDecision');
    const handler = board.slice(start, board.indexOf('\nfunction ', start + 1));
    assert.ok(handler.length > 200, 'the handler was not extracted');
    assert.ok(!/updateBacklog|addTask/.test(handler), 'the decision route writes doc/backlog.md');
  });

  it('the file the record lives in does not require the model layer at all', () => {
    const store = stripProse(fs.readFileSync(path.join(ROOT, 'server', 'decisions.js'), 'utf8'));
    for (const module of ['model.js', 'acceptance-review.js']) {
      assert.ok(!store.includes(module), `server/decisions.js requires ${module}`);
    }
  });
});

describe('the write goes through the backlog\'s own lock (T-0488)', () => {
  it('a foreign lock refuses the write and leaves nothing behind', async () => {
    const { root, id } = rootWithTask();
    // Held, not simulated: this file IS the mutex updateBacklog() takes, so a
    // write going through a lock of its own would not have waited for it.
    const lock = backlogPath(root) + '.lock';
    fs.writeFileSync(lock, `123456 ${Date.now()}\n`); // fresh and foreign: not stale, not ours
    // Kept fresh for as long as the CLI child needs to spawn, start up and
    // reach its own lock check (T-0500) — this test spends the default 5s
    // acquire budget proving the refusal, and without a touch the lock's own
    // 10s staleness window is not a comfortable margin against that (T-0271).
    // Async (runCliAsync, not the synchronous record()) so this process's
    // event loop keeps turning and the touch actually runs while we wait.
    const stopTouch = keepFresh(lock);
    try {
      const res = await runCliAsync(root, [
        'decision-record',
        '--subject',
        `task:${id}`,
        '--actor',
        'Ann',
        '--type',
        'approve',
      ]);
      assert.strictEqual(res.status, 1, `the write went through a held lock: ${res.stdout}`);
      assert.match(res.stderr, /could not acquire lock for .*backlog\.md/, 'refused, but not on the backlog lock');
      assert.ok(!fs.existsSync(decisionsOf(root)), 'a write happened without the lock');
    } finally {
      stopTouch();
      fs.rmSync(lock, { force: true });
    }
  });

  it('and goes through the moment the lock is free, leaving none behind', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve']);
    assert.ok(!fs.existsSync(backlogPath(root) + '.lock'), 'the decision write left the backlog lock behind');
    assert.ok(!fs.existsSync(decisionsOf(root) + '.lock'), 'a second lock of its own was taken');
  });
});

describe('a touched lock never reaches LOCK_STALE_MS (T-0500)', () => {
  // This does not depend on the machine being slow or fast, unlike the sites
  // above: it holds the lock past LOCK_STALE_MS itself (10s, server/parser.js)
  // ON PURPOSE, and demonstrates the invariant directly rather than hoping a
  // spawn or a request stays fast enough not to expose it. Revert the touch in
  // any of the three T-0500 sites and this is what fails, deterministically.
  it('the age of a touched lock stays under 10s and its mtime keeps advancing, held well past that mark', async () => {
    const root = makeTmpRoot();
    const lock = backlogPath(root) + '.lock';
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, `123456 ${Date.now()}\n`);
    const stopTouch = keepFresh(lock);
    const ages = [];
    const mtimes = [];
    try {
      const HOLD_MS = 11000; // > LOCK_STALE_MS (10000): the whole point is to outlast it
      const SAMPLE_MS = 250;
      const start = Date.now();
      while (Date.now() - start < HOLD_MS) {
        await sleep(SAMPLE_MS);
        const stat = fs.statSync(lock);
        mtimes.push(stat.mtimeMs);
        ages.push(Date.now() - stat.mtimeMs);
      }
    } finally {
      stopTouch();
      fs.rmSync(lock, { force: true });
    }
    assert.ok(ages.length > 30, `too few samples to prove anything: ${ages.length}`);
    assert.ok(
      Math.max(...ages) < 10000,
      `a touched lock aged past LOCK_STALE_MS: max observed age ${Math.max(...ages)}ms`
    );
    assert.ok(new Set(mtimes).size > 1, "the lock's mtime never advanced — the touch did nothing");
  });
});

describe('the store does not disturb what already reads doc/backlog.md (T-0488)', () => {
  it('validate still passes and says nothing about decisions', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve']);
    const res = runCli(root, ['validate']);
    assert.strictEqual(res.status, 0, `validate failed after a decision: ${res.stderr}${res.stdout}`);
    assert.strictEqual(res.stdout.trim(), 'OK');
  });

  it('a hostile reason cannot forge a task, a heading or a fence', () => {
    const { root, id } = rootWithTask();
    const hostile = '```\n## T-9999 · Blocker · A task nobody filed\n- status: done\n### Review record 1\n';
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'note', '--reason', hostile]);

    // One block, one decision, and the text is back verbatim.
    const { decisions, unreadable } = readDecisions(backlogPath(root));
    assert.strictEqual(unreadable, 0);
    assert.strictEqual(decisions.length, 1);
    assert.strictEqual(decisions[0].reason, hostile.trim());
    // The forged card is nowhere: not in the backlog, and not as a task.
    assert.deepStrictEqual(parseBacklog(fs.readFileSync(backlogPath(root), 'utf8')).map((t) => t.id), [id]);
    assert.strictEqual(runCli(root, ['validate']).status, 0);
  });

  it('an escape sequence read out of the store never reaches the terminal raw', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', '\x1b[31mAnn\x1b[0m', '--type', 'approve']);
    const listing = record(root, []);
    assert.strictEqual(listing.status, 0, listing.stderr);
    assert.ok(listing.stdout.includes('Ann'), 'the actor is not shown at all');
    assert.ok(!listing.stdout.includes('\x1b'), 'a control sequence out of the store reached the terminal');
  });
});

describe('reading the store back (T-0488)', () => {
  it('an empty store is said to be empty rather than answered with nothing', () => {
    const { root } = rootWithTask();
    const res = record(root, []);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /no decision is recorded/);
    assert.ok(!fs.existsSync(decisionsOf(root)), 'reading the store created it');
  });

  it('--subject narrows the listing to one subject and says which', () => {
    const { root, id } = rootWithTask();
    decide(root, ['--subject', `task:${id}`, '--actor', 'Ann', '--type', 'approve']);
    decide(root, ['--subject', 'item:acme:incident-9', '--actor', 'Bob', '--type', 'reject']);

    const all = JSON.parse(record(root, ['--json']).stdout);
    assert.strictEqual(all.decisions.length, 2);
    assert.strictEqual(all.subject, null);

    const one = JSON.parse(record(root, ['--subject', 'item:acme:incident-9', '--json']).stdout);
    assert.deepStrictEqual(one.subject, { kind: 'item', id: 'acme:incident-9' });
    assert.deepStrictEqual(one.decisions.map((d) => d.actor), ['Bob']);
  });

  it('a subject kind this board does not have is refused on the read too', () => {
    const { root } = rootWithTask();
    for (const subject of ['card:T-0001', 'T-0001', 'task:']) {
      const res = record(root, ['--subject', subject]);
      assert.strictEqual(res.status, 1, `--subject ${JSON.stringify(subject)} was accepted`);
      assert.match(res.stderr, new RegExp(`usage: node tools/task\\.mjs decision-record`));
    }
    // The kinds are named in the refusal, so the reader does not have to guess.
    assert.match(record(root, ['--subject', 'card:T-0001']).stderr, /task or item/);
    assert.deepStrictEqual([...SUBJECT_KINDS], ['task', 'item']);
  });

  it('the keys this version writes are the keys it documents', () => {
    const written = buildDecisionRecord({
      actor: 'Ann',
      subject: 'item:x',
      type: 'note',
      reason: 'r',
      context: 'c',
    });
    assert.deepStrictEqual(Object.keys(written), [...DECISION_KEYS]);
  });
});
