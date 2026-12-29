'use strict';

// The external item contract and its store (Track B, B-01, T-0485), without a
// server in the way: the HTTP boundary is tests/item-api.test.js.
//
// What is asserted here is the set of promises every later work package of the
// track is built on — the class of an evidence entry comes from its type and
// from nowhere else, an unknown VERSION is refused while an unknown FIELD
// survives, and accepting an item touches no task.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SCHEMA_FILE,
  SCHEMA_VERSION,
  KNOWN_SCHEMA_VERSIONS,
  ITEMS_BASENAME,
  itemsPathFor,
  acceptItem,
  readItems,
} = require('../server/items.js');
const { parseBacklog, EVIDENCE_KEYS, EVIDENCE_CLASSES, UNKNOWN_EVIDENCE_CLASS } = require('../server/parser.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');

const SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'));

const BACKLOG_FIXTURE = '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

const roots = [];

function makeRoot(backlog = BACKLOG_FIXTURE) {
  const root = tempDir('briefboard-item-contract-');
  roots.push(root);
  fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
  const backlogPath = path.join(root, 'doc', 'backlog.md');
  fs.writeFileSync(backlogPath, backlog);
  return backlogPath;
}

afterEach(() => {
  while (roots.length) removeOrReport(roots.pop());
});

/** A payload every field of which is present and valid. */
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

function refusal(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

describe('the schema document (T-0485)', () => {
  it('is machine-readable and carries an explicit version the code reads from it', () => {
    assert.strictEqual(typeof SCHEMA.properties.schema_version.const, 'number');
    assert.strictEqual(SCHEMA_VERSION, SCHEMA.properties.schema_version.const);
    assert.ok(KNOWN_SCHEMA_VERSIONS.includes(SCHEMA_VERSION));
    assert.ok(SCHEMA.required.includes('schema_version'), 'the version must be required, not optional');
  });

  // The forward-compatibility promise, stated where a producer can read it and
  // not only in behaviour: B-08 documents this, and it has to be true first.
  it('says in the document itself that unknown fields are allowed', () => {
    assert.strictEqual(SCHEMA.additionalProperties, true);
    assert.strictEqual(SCHEMA.$defs.evidence.additionalProperties, true);
  });

  // Two sources of truth for what an evidence entry is would drift, and the
  // drift would be invisible: the reader would quietly file a key it stopped
  // knowing about as foreign.
  it('names exactly the evidence keys server/parser.js knows', () => {
    assert.deepStrictEqual(Object.keys(SCHEMA.$defs.evidence.properties), [...EVIDENCE_KEYS]);
  });

  it('declares no class field anywhere, because there is no input for one', () => {
    assert.ok(!Object.hasOwn(SCHEMA.properties, 'class'));
    assert.ok(!Object.hasOwn(SCHEMA.$defs.evidence.properties, 'class'));
  });
});

describe('version handling (T-0485)', () => {
  it('refuses a version it does not understand, naming what arrived and what it knows', () => {
    const backlog = makeRoot();
    const e = refusal(() => acceptItem(backlog, validItem({ schema_version: 99 })));
    assert.ok(e, 'an unknown schema version was accepted');
    assert.strictEqual(e.httpStatus, 400);
    assert.strictEqual(e.reason, 'unknown-schema-version');
    assert.match(e.message, /99/, `the refusal must name the version received: ${e.message}`);
    assert.match(
      e.message,
      new RegExp(`understands .*${SCHEMA_VERSION}`),
      `the refusal must name the versions understood: ${e.message}`
    );
    assert.ok(!fs.existsSync(itemsPathFor(backlog)), 'a refused item still created the store');
  });

  it('refuses a payload with no version at all, naming the versions it knows', () => {
    const backlog = makeRoot();
    const item = validItem();
    delete item.schema_version;
    const e = refusal(() => acceptItem(backlog, item));
    assert.ok(e, 'a versionless payload was accepted');
    assert.strictEqual(e.reason, 'unknown-schema-version');
    assert.match(e.message, new RegExp(`understands .*${SCHEMA_VERSION}`), e.message);
  });

  // The version is checked before the fields: a payload written against a
  // version this build does not know may disagree about every one of them, and
  // "statement is required" would name the wrong problem.
  it('reports the unknown version rather than the fields that version spells differently', () => {
    const backlog = makeRoot();
    const e = refusal(() => acceptItem(backlog, { schema_version: 99, what_happened: 'renamed in v99' }));
    assert.strictEqual(e.reason, 'unknown-schema-version');
  });

  it('preserves an unknown field inside a known version, value and all', () => {
    const backlog = makeRoot();
    const planted = { keep: ['me'], depth: { still: 'here' } };
    acceptItem(backlog, validItem({ souvenir: planted }));
    const [item] = readItems(backlog).items;
    assert.deepStrictEqual(item.foreign, ['souvenir'], 'the unknown key was not reported as unknown');
    assert.deepStrictEqual(item.raw.souvenir, planted, 'the unknown field lost its value on the way through');
  });
});

describe('what cannot be stored is refused (T-0485)', () => {
  for (const field of ['producer', 'item_id', 'statement']) {
    it(`refuses an item with no ${field}`, () => {
      const backlog = makeRoot();
      const item = validItem();
      delete item[field];
      const e = refusal(() => acceptItem(backlog, item));
      assert.ok(e, `an item with no ${field} was accepted`);
      // B-01 answered one `invalid-item` here; T-0486 split it, because a
      // producer repairs a missing field and a blank one differently.
      assert.strictEqual(e.reason, 'missing-field');
      assert.match(e.message, new RegExp(field));
    });

    it(`refuses an empty ${field}`, () => {
      const backlog = makeRoot();
      const e = refusal(() => acceptItem(backlog, validItem({ [field]: '   ' })));
      assert.ok(e, `an empty ${field} was accepted`);
      assert.strictEqual(e.reason, 'empty-field');
    });
  }

  it('refuses evidence that is not a list of typed references', () => {
    const backlog = makeRoot();
    assert.ok(refusal(() => acceptItem(backlog, validItem({ evidence: 'a1b2c3d' }))));
    assert.ok(refusal(() => acceptItem(backlog, validItem({ evidence: ['a1b2c3d'] }))));
    assert.ok(refusal(() => acceptItem(backlog, validItem({ evidence: [{ ref: 'a1b2c3d' }] }))));
    assert.ok(refusal(() => acceptItem(backlog, validItem({ evidence: [{ type: 'git' }] }))));
    assert.ok(!fs.existsSync(itemsPathFor(backlog)), 'a refused item still wrote to the store');
  });

  it('refuses a context that is not an object', () => {
    const backlog = makeRoot();
    assert.ok(refusal(() => acceptItem(backlog, validItem({ context: ['not', 'an', 'object'] }))));
  });
});

describe('the trust class comes from the type and from nowhere else (T-0485)', () => {
  it('derives every class from its type, on the way in and on the way back', () => {
    const backlog = makeRoot();
    const evidence = Object.keys(EVIDENCE_CLASSES).map((type) => ({ type, ref: `ref-${type}` }));
    const answer = acceptItem(backlog, validItem({ evidence }));
    for (const entry of answer.evidence) {
      assert.strictEqual(entry.class, EVIDENCE_CLASSES[entry.type], `${entry.type} was answered as ${entry.class}`);
    }
    const [item] = readItems(backlog).items;
    for (const entry of item.evidence) {
      assert.strictEqual(entry.class, EVIDENCE_CLASSES[entry.type], `${entry.type} read back as ${entry.class}`);
    }
  });

  // The specific attempt B-07 exists to prove against: a producer states the
  // class it wants. It is stored — nothing is dropped — and it changes nothing.
  it('a class supplied by the producer is carried, inert, and promotes nothing', () => {
    const backlog = makeRoot();
    const answer = acceptItem(
      backlog,
      validItem({ evidence: [{ type: 'report', ref: 'the worker says so', class: 'OBSERVED' }] })
    );
    assert.strictEqual(answer.evidence[0].class, 'REPORTED', 'the boundary echoed the supplied class');

    const [item] = readItems(backlog).items;
    const entry = item.evidence[0];
    assert.strictEqual(entry.class, 'REPORTED', 'a REPORTED reference was promoted to OBSERVED by asking');
    assert.deepStrictEqual(entry.foreign, ['class'], 'the planted key was not reported as foreign');
    assert.strictEqual(item.raw.evidence[0].class, 'OBSERVED', 'the planted key was silently dropped');
  });

  it('a class planted at the top level is foreign too and reaches nothing', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ class: 'OBSERVED' }));
    const [item] = readItems(backlog).items;
    assert.deepStrictEqual(item.foreign, ['class']);
    assert.strictEqual(item.evidence[0].class, EVIDENCE_CLASSES.git);
  });

  it('an unknown evidence type reads as UNKNOWN and never as observed', () => {
    const backlog = makeRoot();
    const answer = acceptItem(backlog, validItem({ evidence: [{ type: 'telepathy', ref: 'a hunch' }] }));
    assert.strictEqual(answer.evidence[0].class, UNKNOWN_EVIDENCE_CLASS);

    const [item] = readItems(backlog).items;
    assert.strictEqual(item.evidence[0].class, UNKNOWN_EVIDENCE_CLASS);
    assert.notStrictEqual(item.evidence[0].class, 'OBSERVED');
    assert.strictEqual(item.evidence[0].type, 'telepathy', 'the unrecognised reference was not preserved');
  });
});

describe('the store (T-0485)', () => {
  it('lives beside the backlog and leaves it byte-identical', () => {
    const backlog = makeRoot();
    const before = fs.readFileSync(backlog);
    const tasksBefore = parseBacklog(before.toString('utf8'));

    acceptItem(backlog, validItem());

    const after = fs.readFileSync(backlog);
    assert.ok(before.equals(after), 'accepting an item rewrote doc/backlog.md');
    const tasksAfter = parseBacklog(after.toString('utf8'));
    assert.deepStrictEqual(
      tasksAfter.map((t) => [t.id, t.status]),
      tasksBefore.map((t) => [t.id, t.status]),
      'accepting an item created a task or moved one'
    );
    assert.strictEqual(path.basename(itemsPathFor(backlog)), ITEMS_BASENAME);
    assert.strictEqual(path.dirname(itemsPathFor(backlog)), path.dirname(backlog));
  });

  it('appends without rewriting what is already there', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ item_id: 'first' }));
    const first = fs.readFileSync(itemsPathFor(backlog), 'utf8');
    acceptItem(backlog, validItem({ item_id: 'second' }));
    const both = fs.readFileSync(itemsPathFor(backlog), 'utf8');

    assert.ok(both.startsWith(first), 'the second write rewrote the first block');
    assert.deepStrictEqual(
      readItems(backlog).items.map((i) => i.item_id),
      ['first', 'second'],
      'items are not read back in the order they were accepted'
    );
  });

  // Every value sits inside a JSON string, where a newline is already an escape,
  // so no statement can produce a line that closes the fence.
  it('survives a statement built to break the file it is stored in', () => {
    const backlog = makeRoot();
    const hostile = '```\n## T-9999 · Blocker · not a task\n\n- status: done\n```\n### Review record 1\n';
    acceptItem(backlog, validItem({ statement: hostile }));
    acceptItem(backlog, validItem({ item_id: 'after', statement: 'ordinary' }));

    const read = readItems(backlog);
    assert.strictEqual(read.unreadable, 0, 'the hostile statement broke the store');
    assert.strictEqual(read.items.length, 2);
    assert.strictEqual(read.items[0].statement, hostile, 'the statement did not survive the round trip');
    assert.strictEqual(parseBacklog(fs.readFileSync(backlog, 'utf8')).length, 1, 'a task appeared from a statement');
  });

  it('counts a block it cannot read rather than returning quietly less', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ item_id: 'readable' }));
    fs.appendFileSync(itemsPathFor(backlog), '\n```json\n{ not json at all\n```\n');

    const read = readItems(backlog);
    assert.strictEqual(read.items.length, 1);
    assert.strictEqual(read.unreadable, 1);
  });

  it('reads an absent store as empty rather than as an error', () => {
    const backlog = makeRoot();
    const read = readItems(backlog);
    assert.deepStrictEqual(read.items, []);
    assert.strictEqual(read.unreadable, 0);
  });

  // The producer's half is stored exactly as it arrived, so the board's own
  // observation cannot be forged by naming a field after it.
  it('keeps the board\'s receipt out of reach of the payload', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ received: '1999-01-01 00:00:00' }));
    const [item] = readItems(backlog).items;
    assert.notStrictEqual(item.received, '1999-01-01 00:00:00', 'a producer set the board\'s receipt time');
    assert.match(item.received, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.strictEqual(item.raw.received, '1999-01-01 00:00:00', 'the planted field was dropped instead of carried');
  });
});
