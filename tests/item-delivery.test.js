'use strict';

// Delivery semantics for the external item store (Track B, B-06, T-0490):
// replay, duplicate, stale and conflicting deliveries, decided at
// doc/track/TRACK-B.md §8 B-06 and this card's `### Refinement 2026-09-02`,
// which this file implements and tests.
//
// What is asserted here, case by case:
//   - identity is the pair (producer, item_id), never item_id alone
//     (decision 1);
//   - an identical redelivery is idempotent and writes nothing, and the
//     answer names the FIRST delivery it repeats (decision 2);
//   - content equality is structural — key order is not content, an unknown
//     field is — never `JSON.stringify` comparison;
//   - the same pair with different content is appended as a new revision,
//     never rewriting the earlier one, which stays byte-for-byte and
//     readable (decision 3);
//   - readItems() derives which revision of a pair is current and which are
//     superseded, from file order alone, with nothing about it written to the
//     file (decision 3);
//   - a redelivery matching an OLD, superseded revision is still a duplicate
//     of THAT revision, not a "stale update" — the refinement's own example;
//   - the board orders by `received` (file order) only, and never treats a
//     producer-claimed order as authoritative (decision 4);
//   - no delivery of any kind destroys a previously recorded item;
//   - a refusal — B-02's, or a duplicate answer that could have been mistaken
//     for one — leaves the store byte-identical;
//   - concurrent deliveries from REAL separate processes go through the
//     store's one lock (server/parser.js withFileLock, T-0046), not a second
//     scheme of this card's own.
//
// Without a server in the way for everything but the concurrency cases: the
// HTTP status this card changes (200 for a duplicate, 201 for a fresh
// revision) is asserted in tests/item-api.test.js, alongside B-01's other
// boundary-shaped assertions.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { SCHEMA_VERSION, itemsPathFor, acceptItem, readItems } = require('../server/items.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';
const FIXTURE = path.join(__dirname, 'fixtures', 'item-accept-once.js');

// Reused rather than freshly measured: withFileLock()'s capacity under real
// concurrent processes was already established by tests/lock.test.js (12
// processes, contention safety measured for T-0081) against the very same
// lock this card reuses. This is that number, not a new one to justify.
const N = 12;
const STRESS_LOCK_TIMEOUT_MS = '60000';

const roots = [];

function makeRoot(backlog = BACKLOG_FIXTURE) {
  const root = tempDir('briefboard-item-delivery-');
  roots.push(root);
  fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
  const backlogPath = path.join(root, 'doc', 'backlog.md');
  fs.writeFileSync(backlogPath, backlog);
  return backlogPath;
}

afterEach(() => {
  while (roots.length) removeOrReport(roots.pop());
});

function validItem(over = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: 'nightly-checks',
    item_id: 'run-2026-08-28-0001',
    statement: 'the nightly check finished',
    evidence: [{ type: 'git', ref: 'a1b2c3d' }],
    context: { runner: 'somewhere else' },
    ...over,
  };
}

/**
 * One acceptItem() call, run as a REAL, separate OS process against the same
 * backlog path — never a call inside this process, which a single-threaded
 * event loop would serialise for free and prove nothing about the lock.
 * Mirrors runCliAsync() in tests/lock.test.js, the T-0046 precedent. Never
 * rejects: a child that produced no parseable line is reported as ok:false so
 * a Promise.all([...]) cannot leave the caller hanging on one bad process.
 */
function acceptAsync(backlogPath, item, lockTimeoutMs = STRESS_LOCK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [FIXTURE, backlogPath, JSON.stringify(item)], {
      env: { ...process.env, BRIEFBOARD_LOCK_TIMEOUT_MS: lockTimeoutMs },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', () => {
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch {
        resolve({ ok: false, message: `no parseable answer from the child; stdout=${stdout} stderr=${stderr}` });
      }
    });
  });
}

describe('identity is the pair (producer, item_id), never item_id alone (T-0490 decision 1)', () => {
  it('the same item_id from a different producer is a different item and never merges with it', () => {
    const backlog = makeRoot();
    const a = acceptItem(backlog, validItem({ producer: 'producer-a' }));
    const b = acceptItem(backlog, validItem({ producer: 'producer-b' }));

    assert.strictEqual(a.duplicate, false);
    assert.strictEqual(b.duplicate, false, 'a second producer colliding on item_id was read as a duplicate');
    // `received` is not asserted distinct here: nowStamp() has one-second
    // resolution, so two accepts moments apart can legitimately share it —
    // that is a fact about the clock, not evidence the two records merged.
    // Two records existing, not one, is what actually proves they did not.

    const { items } = readItems(backlog);
    assert.strictEqual(items.length, 2, 'two producers on the same item_id collapsed into one record');
    assert.deepStrictEqual(items.map((i) => i.producer).sort(), ['producer-a', 'producer-b']);
    // Different pairs, so each is the only — and therefore current — revision
    // of its own pair, not one superseding the other.
    assert.ok(items.every((i) => i.current === true), 'unrelated producers were read as revisions of one another');
  });
});

describe('an identical redelivery is idempotent and writes nothing (T-0490 decision 2)', () => {
  it('the second identical delivery leaves the store equal to what the first left, byte-for-byte', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem());
    const afterFirst = fs.readFileSync(itemsPathFor(backlog));

    acceptItem(backlog, validItem());
    const afterSecond = fs.readFileSync(itemsPathFor(backlog));

    assert.ok(afterFirst.equals(afterSecond), 'an identical redelivery changed the store');
    assert.strictEqual(readItems(backlog).items.length, 1, 'a duplicate created a second record');
  });

  it("names the FIRST delivery's `received` and says it was a duplicate", () => {
    const backlog = makeRoot();
    const first = acceptItem(backlog, validItem());
    const second = acceptItem(backlog, validItem());

    assert.strictEqual(first.duplicate, false, 'the very first delivery was answered as a duplicate');
    assert.strictEqual(second.duplicate, true);
    assert.strictEqual(second.received, first.received, "the duplicate answer did not name the first delivery's received");
  });

  it('stays idempotent across three repeats, not just two, all naming the same first delivery', () => {
    const backlog = makeRoot();
    const first = acceptItem(backlog, validItem());
    const second = acceptItem(backlog, validItem());
    const third = acceptItem(backlog, validItem());

    assert.strictEqual(second.duplicate, true);
    assert.strictEqual(third.duplicate, true);
    assert.strictEqual(second.received, first.received);
    assert.strictEqual(third.received, first.received);
    assert.strictEqual(readItems(backlog).items.length, 1);
  });

  it('gives a producer retrying after an ambiguous failure a way to know the first attempt landed', () => {
    // The property the card exists for: the producer cannot tell whether its
    // first POST landed before the connection died, so it retries with the
    // exact same payload. The board's answer must let it conclude "yes, this
    // is the same one" rather than needing a second read.
    const backlog = makeRoot();
    const originalAttempt = acceptItem(backlog, validItem());
    const retryAfterTimeout = acceptItem(backlog, validItem());

    assert.strictEqual(retryAfterTimeout.duplicate, true);
    assert.strictEqual(retryAfterTimeout.item_id, originalAttempt.item_id);
    assert.strictEqual(retryAfterTimeout.received, originalAttempt.received);
    assert.strictEqual(readItems(backlog).items.length, 1, 'the retry was not recognised as the same delivery');
  });
});

describe('content equality is structural, not JSON.stringify equality (T-0490 decision 2)', () => {
  it('a redelivery differing only in key order is a duplicate', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem());
    // Parsed from a literal with the keys in a different order — not the same
    // object with its keys re-inserted, which V8 might still enumerate the
    // same way. This is a genuinely different serialisation of equal content.
    const reordered = JSON.parse(
      '{"statement":"the nightly check finished","item_id":"run-2026-08-28-0001",' +
        `"schema_version":${SCHEMA_VERSION},"context":{"runner":"somewhere else"},` +
        '"evidence":[{"ref":"a1b2c3d","type":"git"}],"producer":"nightly-checks"}'
    );
    const answer = acceptItem(backlog, reordered);
    assert.strictEqual(answer.duplicate, true, 'key order alone was read as different content');
    assert.strictEqual(readItems(backlog).items.length, 1);
  });

  it('a redelivery differing only in an unknown field is a new revision, not a duplicate', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem());
    const answer = acceptItem(backlog, validItem({ souvenir: 'new' }));
    assert.strictEqual(answer.duplicate, false, 'an unknown field was ignored by the content comparison');
    assert.strictEqual(readItems(backlog).items.length, 2);
  });

  it('a redelivery with its evidence list reordered is a new revision: arrays stay order-sensitive', () => {
    const backlog = makeRoot();
    acceptItem(
      backlog,
      validItem({
        evidence: [
          { type: 'git', ref: 'a1b2c3d' },
          { type: 'report', ref: 'the runner says so' },
        ],
      })
    );
    const answer = acceptItem(
      backlog,
      validItem({
        evidence: [
          { type: 'report', ref: 'the runner says so' },
          { type: 'git', ref: 'a1b2c3d' },
        ],
      })
    );
    assert.strictEqual(answer.duplicate, false, 'a reordered evidence list was read as the same content');
    assert.strictEqual(readItems(backlog).items.length, 2);
  });
});

describe('the same pair with different content is appended as a new revision (T-0490 decision 3)', () => {
  it('the earlier record stays byte-for-byte unchanged, and both are readable afterwards', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ statement: 'first version of the statement' }));
    const afterFirst = fs.readFileSync(itemsPathFor(backlog), 'utf8');

    acceptItem(backlog, validItem({ statement: 'corrected version of the statement' }));
    const afterSecond = fs.readFileSync(itemsPathFor(backlog), 'utf8');

    assert.ok(afterSecond.startsWith(afterFirst), 'the second write rewrote the first record');

    const { items } = readItems(backlog);
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[0].statement, 'first version of the statement');
    assert.strictEqual(items[1].statement, 'corrected version of the statement');
  });

  it('readItems() marks only the latest revision current, and earlier ones readable as superseded', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ statement: 'v1' }));
    acceptItem(backlog, validItem({ statement: 'v2' }));
    acceptItem(backlog, validItem({ statement: 'v3' }));

    const { items } = readItems(backlog);
    assert.strictEqual(items.length, 3);
    assert.deepStrictEqual(
      items.map((i) => [i.statement, i.current]),
      [
        ['v1', false],
        ['v2', false],
        ['v3', true],
      ]
    );
  });

  it('never writes a `superseded` (or `current`) field into the stored record itself', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ statement: 'v1' }));
    acceptItem(backlog, validItem({ statement: 'v2' }));

    const raw = fs.readFileSync(itemsPathFor(backlog), 'utf8');
    assert.ok(!/"superseded"/.test(raw), 'a superseded flag was persisted to the file');
    assert.ok(!/"current"/.test(raw), 'a current flag was persisted to the file');
  });

  it('a redelivery matching an OLD, superseded revision is a duplicate of THAT revision, not a stale update', () => {
    // The refinement's own example: content X, then content Y supersedes it,
    // then X arrives again. X is not new — it is a duplicate of the FIRST
    // record, and must write nothing and name the first record's `received`.
    const backlog = makeRoot();
    const first = acceptItem(backlog, validItem({ statement: 'X' }));
    acceptItem(backlog, validItem({ statement: 'Y' }));
    const afterY = fs.readFileSync(itemsPathFor(backlog));

    const redeliveredX = acceptItem(backlog, validItem({ statement: 'X' }));

    assert.strictEqual(redeliveredX.duplicate, true, 'a redelivery of an old revision was appended as new');
    assert.strictEqual(redeliveredX.received, first.received, 'the duplicate did not name the original delivery of X');
    assert.ok(fs.readFileSync(itemsPathFor(backlog)).equals(afterY), 'the store changed on a duplicate of an old revision');
    assert.strictEqual(readItems(backlog).items.length, 2, 'a duplicate of an old revision created a third record');
  });
});

describe('the board orders by what it observed and never claims the producer\'s order (T-0490 decision 4)', () => {
  it('current is decided by file/received order, not by a producer-supplied field that claims otherwise', () => {
    // A producer plants a field suggesting it has its own notion of sequence,
    // claiming this (earlier-received) revision is the later one. The board
    // must not act on it: it has no such field in the contract, and the
    // refinement is explicit that concluding one is needed is escalated, not
    // decided here by reading a foreign field as if it were authoritative.
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ statement: 'v1', producer_seq: 99 }));
    acceptItem(backlog, validItem({ statement: 'v2', producer_seq: 1 }));

    const { items } = readItems(backlog);
    assert.deepStrictEqual(
      items.map((i) => [i.statement, i.current]),
      [
        ['v1', false],
        ['v2', true],
      ],
      'a producer-claimed sequence overrode the board\'s own received order'
    );
  });
});

describe('no delivery of any kind destroys previously recorded evidence (T-0490)', () => {
  it('every revision\'s own evidence is still readable after later duplicates and revisions arrive', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ statement: 'v1', evidence: [{ type: 'git', ref: 'v1-evidence' }] }));
    acceptItem(backlog, validItem({ statement: 'v1', evidence: [{ type: 'git', ref: 'v1-evidence' }] })); // duplicate
    acceptItem(backlog, validItem({ statement: 'v2', evidence: [{ type: 'report', ref: 'v2-evidence' }] }));
    acceptItem(backlog, validItem({ statement: 'v2', evidence: [{ type: 'report', ref: 'v2-evidence' }] })); // duplicate

    const { items, unreadable } = readItems(backlog);
    assert.strictEqual(unreadable, 0);
    assert.strictEqual(items.length, 2, 'a duplicate delivery was appended as if it were new evidence');
    assert.strictEqual(items[0].evidence[0].ref, 'v1-evidence', 'the first revision\'s evidence did not survive');
    assert.strictEqual(items[1].evidence[0].ref, 'v2-evidence', 'the second revision\'s evidence did not survive');
  });
});

describe('a refusal leaves the store byte-identical, including around a duplicate-eligible pair (T-0490)', () => {
  // B-02 already proved this for its own refusals; what is new here is that a
  // pair already on file — one a naive implementation might treat specially —
  // still gets refused, by name, before ever reaching the duplicate/revision
  // logic, and still leaves the store untouched.
  it('a malformed redelivery of an EXISTING pair is refused, not treated as a duplicate or a revision', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem());
    const before = fs.readFileSync(itemsPathFor(backlog));

    assert.throws(
      () => acceptItem(backlog, validItem({ statement: '' })), // present but empty
      (e) => e.reason === 'empty-field'
    );

    const after = fs.readFileSync(itemsPathFor(backlog));
    assert.ok(before.equals(after), 'a refused redelivery of an existing pair changed the store');
    assert.strictEqual(readItems(backlog).items.length, 1);
  });
});

describe('concurrent deliveries go through the existing lock, proved with real processes (T-0490)', () => {
  it('N real processes delivering the SAME item at once: exactly one write, the rest answered as duplicates of it', async () => {
    const backlog = makeRoot();
    const item = validItem();
    const results = await Promise.all(Array.from({ length: N }, () => acceptAsync(backlog, item)));

    for (const r of results) assert.strictEqual(r.ok, true, JSON.stringify(r));
    const fresh = results.filter((r) => r.duplicate === false);
    const duplicates = results.filter((r) => r.duplicate === true);
    assert.strictEqual(fresh.length, 1, `expected exactly one non-duplicate write among ${N}: ${JSON.stringify(results)}`);
    assert.strictEqual(duplicates.length, N - 1);
    assert.ok(
      duplicates.every((r) => r.received === fresh[0].received),
      'a duplicate named a `received` other than the one write that actually happened'
    );

    const { items, unreadable } = readItems(backlog);
    assert.strictEqual(unreadable, 0, 'concurrent access corrupted the store');
    assert.strictEqual(items.length, 1, 'more than one record was written for one item delivered N times at once');

    // No second locking scheme left an artifact of its own: the only files
    // beside the backlog are the store and (transiently) nothing else.
    assert.deepStrictEqual(fs.readdirSync(path.dirname(backlog)).sort(), ['backlog.md', 'items.md']);
  });

  it('N real processes delivering N DIFFERENT revisions of the same pair at once: none lost, none corrupted', async () => {
    const backlog = makeRoot();
    const items = Array.from({ length: N }, (_, i) => validItem({ statement: `revision ${i}` }));
    const results = await Promise.all(items.map((item) => acceptAsync(backlog, item)));

    for (const r of results) assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.ok(
      results.every((r) => r.duplicate === false),
      'a distinct concurrent revision was answered as a duplicate of another'
    );

    const { items: stored, unreadable } = readItems(backlog);
    assert.strictEqual(unreadable, 0, 'concurrent access corrupted the store');
    assert.strictEqual(stored.length, N, 'a concurrent revision was lost');
    assert.deepStrictEqual(
      new Set(stored.map((i) => i.statement)),
      new Set(items.map((i) => i.statement)),
      'the set of revisions actually stored does not match what was sent'
    );
    // Exactly one revision of the pair is current, whichever happened to be
    // last through the lock — the lock decides the order, not this test.
    assert.strictEqual(stored.filter((i) => i.current).length, 1);

    assert.deepStrictEqual(fs.readdirSync(path.dirname(backlog)).sort(), ['backlog.md', 'items.md']);
  });
});

// T-0505: parseFencedRecords() used to scan forward from a fence-open for the
// next FENCE_CLOSE line without regard for a fence-open in between. A block
// truncated mid-write (a crash mid-append — the store keeps operating
// afterwards, which is the whole premise a truncation can happen at all) has
// no close of its own, so the old scan ran on and consumed a LATER, perfectly
// valid record's closing fence instead: the merged span failed to parse as
// one, `unreadable` counted exactly ONE — as if only the truncated remnant
// were lost — and the record in between was gone from `items`, gone from the
// count, with acceptItem() having already answered it `ok: true`.
describe('a block truncated mid-write does not swallow a later valid record (T-0505)', () => {
  it('a record accepted after a mid-write crash is readable, and the truncated remnant alone is counted unreadable', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ item_id: 'first' }));

    // Simulate the crash: cut the file inside the record's own JSON body,
    // before any closing fence line exists. The store is then appended to
    // again, exactly as an append-only store must keep working after a crash.
    const storePath = itemsPathFor(backlog);
    const beforeCrash = fs.readFileSync(storePath, 'utf8');
    fs.writeFileSync(storePath, beforeCrash.slice(0, beforeCrash.lastIndexOf('```json') + 30));

    const accepted = acceptItem(backlog, validItem({ item_id: 'second-after-crash' }));
    assert.strictEqual(accepted.ok, true, 'the post-crash delivery was not accepted');
    assert.ok(
      fs.readFileSync(storePath, 'utf8').includes('second-after-crash'),
      'the post-crash delivery was never written to disk'
    );

    const { items, unreadable } = readItems(backlog);
    assert.deepStrictEqual(
      items.map((i) => i.item_id),
      ['second-after-crash'],
      'the record accepted after the truncation was not read back'
    );
    assert.strictEqual(unreadable, 1, 'the truncated remnant was not the only thing counted unreadable');
  });

  it('every record accepted after the crash is readable, not just the one immediately following it', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ item_id: 'first' }));
    const storePath = itemsPathFor(backlog);
    const beforeCrash = fs.readFileSync(storePath, 'utf8');
    fs.writeFileSync(storePath, beforeCrash.slice(0, beforeCrash.lastIndexOf('```json') + 30));

    acceptItem(backlog, validItem({ item_id: 'second-after-crash' }));
    acceptItem(backlog, validItem({ item_id: 'third-after-crash' }));
    acceptItem(backlog, validItem({ item_id: 'fourth-after-crash' }));

    const { items, unreadable } = readItems(backlog);
    assert.deepStrictEqual(items.map((i) => i.item_id), [
      'second-after-crash',
      'third-after-crash',
      'fourth-after-crash',
    ]);
    assert.strictEqual(unreadable, 1);
  });
});

describe('the unreadable count is honest: items.length + unreadable equals the fence-opens in the file (T-0505)', () => {
  const FENCE_OPEN = '```json';
  const FENCE_CLOSE = '```';

  function validBlock(id) {
    const record = { received: '2026-01-01 00:00:00', item: validItem({ item_id: id }) };
    return `${FENCE_OPEN}\n${JSON.stringify(record, null, 2)}\n${FENCE_CLOSE}`;
  }

  // No closing fence anywhere in the block: the shape a crash mid-write
  // leaves, whichever point inside the JSON body it happened to hit.
  function truncatedBlock(id) {
    const full = validBlock(id);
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
    'a file with no fences at all': () => '# Items\n\nnothing fenced here.\n',
    'an empty file': () => '',
  };

  for (const [name, build] of Object.entries(shapes)) {
    it(`holds for: ${name}`, () => {
      const backlog = makeRoot();
      const storePath = itemsPathFor(backlog);
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, build());

      const before = fs.readFileSync(storePath);
      const fenceOpens = countFenceOpens(before.toString('utf8'));

      const { items, unreadable } = readItems(backlog);
      const after = fs.readFileSync(storePath);

      assert.strictEqual(
        items.length + unreadable,
        fenceOpens,
        `items.length + unreadable did not equal the fence-opens in the file for: ${name}`
      );
      assert.ok(before.equals(after), `reading a damaged store rewrote it, for: ${name}`);
    });
  }
});
